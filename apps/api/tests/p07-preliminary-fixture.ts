/**
 * Shared scaffolding of the P07-03b tests (docs/P07-03-CONTRACT.md §3, §4).
 *
 * The slice has four boundaries worth proving separately — the code, the queue, the
 * match and the phone intake — and they share one database fixture, one keyring and one
 * set of stand-ins. Those shared pieces live here so each test file states only what it
 * measures.
 *
 * The manual request writer is supplied by the test:
 *
 *   * `writePhoneRequest` — `RequestIntake.submitStaffInTransaction` needs a live P05
 *     authorization context, so the tests write the manual aggregate directly. It is a
 *     REAL aggregate, complete enough for the deferred `request_effect_guard`, so the
 *     conversion edge, the invitation and the binding are exercised against genuine
 *     foreign keys and genuine guards.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import type { PreliminaryDraft } from '../src/requests/crypto/preliminary-envelope.js';
import type { ConvertedRequestWriter, PreliminaryPorts } from
  '../src/requests/intake/preliminary.js';
import { spendBucket } from '../src/requests/intake/preliminary.js';
import type { EffectReceipt } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';

export const ENVIRONMENT = 'SYNTHETIC';
export const CODE_TTL_MS = 30 * 60 * 1000;
export const INVITATION_TTL_MS = 60 * 60 * 1000;
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function testRing(activeCodeKeyId = 'code-2026-01'): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST'
    | 'PRELIMINARY_CODE_HMAC') => ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST'), key('code-2026-01', 'PRELIMINARY_CODE_HMAC'),
    key('code-2025-12', 'PRELIMINARY_CODE_HMAC')],
  activeKeyId: 'payload-2026-01', activeHmacKeyId: 'hmac-2026-01',
  activeNumberDigestKeyId: 'digest-2026-01', activePreliminaryCodeKeyId: activeCodeKeyId };
}

export function keySlots(): PayloadKeySlots {
  return { environment: ENVIRONMENT, create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

/** A refusal code, or `'NONE'` when the call unexpectedly succeeded. */
export async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'NONE'; } catch (error) {
    return error instanceof RequestFailure ? error.code : 'OTHER';
  }
}

export interface Outcome<T> { readonly value?: T; readonly code: string }

/** Runs `run` and reports either its value or its refusal code — never both. */
export async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try { return { value: await run(), code: 'OK' }; } catch (error) {
    return { code: error instanceof RequestFailure ? error.code : 'OTHER' };
  }
}

/**
 * One fresh F session with a live FORM consent act of the current document version.
 *
 * `consentId` is what the draft names as its `evidenceId`: the contract's
 * "ссылка на действие согласия" is the consent ROW, and the P05 form path compares the
 * body's evidence with `consent.id` for exactly that reason.
 */
export async function createFormSession(fixture: P07Fixture, options: {
  readonly ttlMs?: number;
} = {}): Promise<{ sessionId: string;
  consentId: string; evidenceRef: string }> {
  const sessionId = randomUUID();
  const consentId = randomUUID();
  const evidenceRef = randomUUID();
  const ttlSeconds = (options.ttlMs ?? 3_600_000) / 1000;
  await fixture.basis(async (client) => {
    await client.query(`INSERT INTO foundation.request_sessions
        (id,secret_hash,intake_city_id,intake_city_version_id,expires_at)
      VALUES ($1,$2,$3,$4,clock_timestamp()+make_interval(secs => $5))`,
    [sessionId, createHash('sha256').update(sessionId, 'utf8').digest('hex'),
      fixture.cityId, fixture.cityVersionId, ttlSeconds]);
    await client.query(`INSERT INTO foundation.consent_records
        (id,session_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
      SELECT $1,$2,v.document_id,v.id,'REQUEST_PROCESSING','GIVEN',v.legal_basis,'FORM',$3
      FROM foundation.legal_document_versions v WHERE v.id=$4 AND v.document_id=$5`,
    [consentId, sessionId, evidenceRef, fixture.consentDocumentVersionId,
      fixture.consentDocumentId]);
  });
  return { sessionId, consentId, evidenceRef };
}

/** One published CATEGORY and one published REQUEST_SOURCE, with the unified fence. */
export async function createDraftBasis(fixture: P07Fixture): Promise<{
  categoryId: string; categoryVersionId: string; sourceEntryId: string; sourceVersionId: string }> {
  const categoryId = randomUUID();
  const categoryVersionId = randomUUID();
  const sourceEntryId = randomUUID();
  const sourceVersionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-03b-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions
        (id,entry_id,version,title,reviewed_by) VALUES ($1,$2,1,'Синтетическая категория',$3)`,
    [categoryVersionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, categoryVersionId]);
    await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
      VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`,
    [sourceEntryId, `PHONE_${sourceEntryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
      VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Телефонный источник',clock_timestamp(),
        'system:p07-03-fixture',NULL)`, [sourceVersionId, sourceEntryId]);
    await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
      [sourceEntryId, sourceVersionId]);
  });
  return { categoryId, categoryVersionId, sourceEntryId, sourceVersionId };
}

/** The draft of a synthetic request, with no name and no phone (§3). */
export function sampleDraft(fixture: P07Fixture, consentId: string, categoryId: string): PreliminaryDraft {
  return { appliance: { categoryId, modelText: 'Test' },
    fault: { faultIds: [], otherDescription: 'Синтетическая неисправность' },
    address: { street: 'Синтетическая улица', building: '1' },
    preferredWindows: [{ from: '2026-12-10T09:00:00.000Z', to: '2026-12-10T12:00:00.000Z' }], noCall: false,
    consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceId: consentId } };
}

export interface DraftBasis {
  readonly categoryId: string; readonly categoryVersionId: string;
  readonly sourceEntryId: string; readonly sourceVersionId: string;
}

export interface PreliminaryHarness {
  readonly fixture: P07Fixture;
  readonly basis: DraftBasis;
  readonly ring: KeyringConfig;
  /** The number digest the composition would resolve for a contact revision. */
  readonly digests: Map<string, Buffer>;
  /** The ports a composition supplies; a test overrides only what it measures. */
  ports(overrides?: Partial<PreliminaryPorts>): PreliminaryPorts;
}

export function harness(fixture: P07Fixture, basis: DraftBasis, options: {
  readonly ring?: KeyringConfig;
} = {}): PreliminaryHarness {
  const ring = options.ring ?? testRing();
  const digests = new Map<string, Buffer>();
  const ports = (overrides: Partial<PreliminaryPorts> = {}): PreliminaryPorts => ({
    ring, keySlots: keySlots(), environment: ENVIRONMENT, channelEnvironment: ENVIRONMENT,
    codeTtlMs: CODE_TTL_MS,
    invitationTtlMs: INVITATION_TTL_MS, draftTtlMs: DRAFT_TTL_MS,
    activityPolicy: () => ({ months: 6, revision: 'p07-03-fixture' }),
    policyId: fixture.policyId,
    workflow: async (client: PoolClient, policyId: string) => {
      const { rows: [row] } = await client.query<{ workflow_version: string }>(
        'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [policyId]);
      return row?.workflow_version ?? 'wf-r2-p05-v1';
    },
    serviceNumber: () => Promise.resolve('+79000000000'),
    consentDocumentVersion: async (client: PoolClient) => {
      const { rows: [row] } = await client.query<{ current_version_id: string }>(
        'SELECT current_version_id FROM foundation.legal_documents WHERE id=$1',
      [fixture.consentDocumentId]);
      return row?.current_version_id ?? '';
    },
    limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null,
      invitationIssue: null, invitationRedeem: null },
    draftSource: () => Promise.resolve({ entryId: basis.sourceEntryId,
      versionId: basis.sourceVersionId }),
    contactNumberDigest: (_client, input) => Promise.resolve(digests.get(input.contactRevisionId)),
    ...overrides,
  });
  return { fixture, basis, ring, digests, ports };
}

/**
 * A complete PHONE `CreateRepair` in `NEW`, written inside the caller's transaction.
 *
 * It returns the ids a test needs afterwards: the request, its contact revision and the
 * NUMBER_DIGEST of the phone that revision carries — the same keyed digest
 * `requireProof` computes, so the binding can be proven against a real number.
 */
export function phoneRequestWriter(fixture: P07Fixture, basis: DraftBasis,
  keyring: KeyringConfig,
  written: { revisionId?: string; digest?: Buffer } = {}): ConvertedRequestWriter {
  return async (client: PoolClient, input): Promise<EffectReceipt> => {
    const requestId = randomUUID();
    const customerId = randomUUID();
    const eventId = randomUUID();
    const correlationId = randomUUID();
    const auditId = randomUUID();
    const outboxId = randomUUID();
    const contactId = randomUUID();
    const preferenceId = randomUUID();
    const addressId = randomUUID();
    const applianceId = randomUUID();
    const digest = numberDigest(keyring, ENVIRONMENT, normalizeE164(input.contact.phone)).digest;
    const details = JSON.stringify({ requestId, status: 'NEW', version: 1, ...input.extraDetails });
    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    const { rows: [request] } = await client.query<{ public_number: string }>(`INSERT INTO foundation.requests
        (id,customer_id,city_id,intake_city_version_id,workflow_package_id,
          intake_policy_revision_id,type,status,current_contact_revision_id,
          current_address_revision_id,current_appliance_revision_id,current_preference_revision_id)
      SELECT $1,$2,$3,$4,$5,$5,'REPAIR','NEW',$6,$7,$8,$9
      RETURNING public_number::text`,
    [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId, contactId,
      addressId, applianceId, preferenceId]);
    if (!request) { throw new Error('Missing fixture request'); }
    for (const [id, kind] of [[contactId, 'CONTACT'], [addressId, 'ADDRESS'],
      [applianceId, 'DETAILS']] as const) {
      await client.query(`INSERT INTO foundation.request_payload_cells
          (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
        VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,$8)`,
      [id, requestId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16),
        'p05/payload/v1/synthetic']);
    }
    await client.query(`INSERT INTO foundation.request_contact_revisions
        (id,request_id,revision,mode,payload_cell_id) VALUES ($1,$2,1,'PHONE',$1)`,
    [contactId, requestId]);
    await client.query(`INSERT INTO foundation.request_address_revisions
        (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [addressId, requestId]);
    await client.query(`INSERT INTO foundation.request_appliance_revisions
        (id,request_id,revision,category_id,category_version_id,payload_cell_id)
      VALUES ($1,$2,1,$3,$4,$1)`,
    [applianceId, requestId, basis.categoryId, basis.categoryVersionId]);
    await client.query(`INSERT INTO foundation.request_preference_revisions
        (id,request_id,revision,preferred_windows,contact_mode)
      VALUES ($1,$2,1,'[]'::jsonb,'PHONE')`, [preferenceId, requestId]);
    await client.query(`INSERT INTO foundation.request_intake_provenance
        (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
    [requestId, basis.sourceEntryId, basis.sourceVersionId]);
    const evidenceId = randomUUID();
    const phoneEvidenceId = randomUUID();
    await client.query(`INSERT INTO foundation.request_staff_evidence
        (id,request_id,staff_id,purpose,procedure_revision,valid_until)
      VALUES ($1,$2,$3,'MANUAL_INTAKE','p05-manual-intake-r1',clock_timestamp()+interval '1 hour'),
             ($4,$2,$3,'PHONE_GIVE','p05-manual-intake-r1',clock_timestamp()+interval '1 hour')`,
    [evidenceId, requestId, input.staffId, phoneEvidenceId]);
    await client.query(`INSERT INTO foundation.request_events
        (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_staff_id,
          resulting_version,correlation_id,details)
      VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'STAFF',$5,1,$6,$7::jsonb)`,
    [eventId, requestId, `STAFF:${input.staffId}`, randomUUID(), input.staffId, correlationId,
      details]);
    await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
      VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [auditId, correlationId, details]);
    await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
      VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
    [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
    await client.query(`INSERT INTO foundation.request_command_receipts
        (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,
          audit_id,outbox_id)
      VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'NEW',$5,$6)`,
    [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
    await client.query(`INSERT INTO foundation.phone_permission_events
        (id,request_id,contact_revision_id,action,event_id,staff_evidence_id)
      VALUES ($1,$2,$3,'GIVEN',$4,$5)`,
    [randomUUID(), requestId, contactId, eventId, phoneEvidenceId]);
    written.revisionId = contactId;
    written.digest = digest;
    return { eventId, requestId, status: 'NEW', publicNumber: request.public_number, version: 1, applied: true };
  };
}

export const CHANNEL_ENVIRONMENT = ENVIRONMENT;

export function channelContext(connectionId: string, subject: string,
  provider: P07ChannelContext['provider'] = 'TG'): P07ChannelContext {
  return { provider, connectionId, subject, displayName: 'Клиент', environment: ENVIRONMENT };
}

export function channelProof(input: { connectionId: string; subject: string; number: string;
  provider?: P07ChannelContext['provider']; payloadSha256?: string;
  issuedAt?: string; receivedAt?: string; validUntil?: string }): P07ChannelProof {
  const provider = input.provider ?? 'TG';
  const now = Date.now();
  return { provider, connectionId: input.connectionId, subject: input.subject,
    method: provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT', number: input.number,
    payloadSha256: input.payloadSha256 ?? randomBytes(32).toString('hex'),
    issuedAt: input.issuedAt ?? new Date(now - 60_000).toISOString(),
    admission: { receivedAt: input.receivedAt ?? new Date(now - 30_000).toISOString(),
      validUntil: input.validUntil ?? new Date(now + 600_000).toISOString(), fresh: true },
    senderLink: provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true } };
}

/**
 * The T_quota boundary of §3/§4 п.3, as the composition supplies it.
 *
 * The counter is charged in its OWN transaction, so a rollback of the command that
 * follows cannot refund the attempt. This is the same shape as `spendMatchQuota`: the
 * spend commits before the command decides anything. The ports then declare
 * `quotaBoundary: 'COMPOSITION'` so the module does not charge a second time.
 */
export async function durableQuota(fixture: P07Fixture,
  input: { readonly type: 'INVITE_ISSUE' | 'INVITE_REDEEM'; readonly key: string;
    readonly limit: number | null }): Promise<boolean> {
  return await fixture.asRuntime(async (client) =>
    await spendBucket(client, { type: input.type, key: input.key, limit: input.limit }));
}

/** The current value of one invitation bucket, read outside any command transaction. */
export async function invitationCounterTotal(fixture: P07Fixture,
  type: 'INVITE_ISSUE' | 'INVITE_REDEEM'): Promise<number> {
  return await fixture.basis(async (client) => {
    const { rows: [row] } = await client.query<{ total: number | null }>(`SELECT sum(counter)::int AS total
      FROM foundation.intake_call_throttle_buckets WHERE bucket_type=$1`, [type]);
    return row?.total ?? 0;
  });
}

/** The current value of one invitation bucket, read outside any command transaction. */
export async function invitationCounter(fixture: P07Fixture, type: 'INVITE_ISSUE' | 'INVITE_REDEEM',
  key: string): Promise<number> {
  return await fixture.basis(async (client) => {
    const { rows: [row] } = await client.query<{ total: number | null }>(`SELECT sum(counter)::int AS total
      FROM foundation.intake_call_throttle_buckets WHERE bucket_type=$1 AND bucket_key=$2`, [type, key]);
    return row?.total ?? 0;
  });
}

/** A fresh synthetic number, so identities never collide by accident. */
export const syntheticNumber = (): string =>
  `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

export function requestPool(fixture: P07Fixture): Pool { return fixture.runtime; }
