/**
 * P07-02a · the known reissue, Б4 (docs/P07-02-CONTRACT.md §10, row `p07-reissue-db`; §3.4).
 *
 * A reissue is the one place where the system deliberately ENDS somebody's access. Three
 * facts must therefore hold together, and each is asserted separately here:
 *
 *   1. the previous ownership period is closed EXACTLY once, with `REISSUED`, and its
 *      original attribution never changes;
 *   2. the previous holder's access is revoked, and re-presenting the old proof does not
 *      restore it (`BINDING_REVOKED`, neutral at the history boundary);
 *   3. the new holder is served separately — with the identity the resolver would have
 *      given them anyway, so requests they created before the review survive.
 *
 * The manual verdict is a TRUSTED PORT (`ReissueEvidencePort`), exactly as §3.4 requires:
 * no setting, no request body and no customer statement provides one. The fixture port
 * below is a stand-in for the reviewed manual procedure, and every test that must refuse
 * gives it a verdict bound to a DIFFERENT tuple — the shape a real replay would have.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { bindEndpoint, createChannelConsent, createEndpoint, createRequestWithEvent, p07DatabaseIntegration,
  startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { identityContinuationApi } from '../src/requests/identity/api.js';
import {
  activeBindingOf, decideContinuation, isolatedHistoryOf, lockContinuationNumber, openPeriodOf, recordReissue, reissueRecorded,
} from '../src/requests/identity/continuation.js';
import type { ContinuationPorts, ReissueEvidencePort, ReissueVerdict } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

function keySlots(): PayloadKeySlots {
  return { environment: 'SYNTHETIC', create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

const ENVIRONMENT = 'SYNTHETIC';
const KEYS = ring();

function proofFor(input: { connectionId: string; subject: string; number: string }): P07ChannelProof {
  const now = Date.now();
  return { provider: 'TG', connectionId: input.connectionId, subject: input.subject,
    method: 'TG_CONTACT_REQUEST', number: input.number,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: new Date(now - 60_000).toISOString(),
    admission: { receivedAt: new Date(now - 30_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(), fresh: true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
}

async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

/**
 * The reviewed manual procedure, as a stand-in for the T composition's port.
 *
 * `verdicts` maps an `evidenceRef` to the tuple the reviewer actually approved. A test
 * that must refuse hands the resolver an `evidenceRef` whose recorded tuple differs from
 * the state under the locks — exactly what a replayed verdict looks like.
 */
function evidencePort(verdicts: Map<string, ReissueVerdict>, cities: Map<string, string>): ReissueEvidencePort {
  return {
    verify: (_client, input) => {
      const stored = verdicts.get(input.evidenceRef);
      if (!stored) { return Promise.resolve(undefined); }
      // A real port compares the tuple; returning the stored verdict lets the CALLER's
      // comparison be the thing under test, which is what §3.4 requires.
      return Promise.resolve({ ...stored, numberDigest: input.numberDigest });
    },
    permitsCity: (_client, staffId, cityId) => Promise.resolve(cities.get(staffId) === cityId),
  };
}

p07DatabaseIntegration('P07-02 reissue (Б4)', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let portsWithReissue: ContinuationPorts & { readonly reissueEvidence: ReissueEvidencePort };
  let staffId: string;
  const verdicts = new Map<string, ReissueVerdict>();
  const cities = new Map<string, string>();

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    staffId = fixture.staffId;
    cities.set(staffId, fixture.cityId);
    portsWithReissue = { ring: KEYS, keySlots: keySlots(),
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      reissueEvidence: evidencePort(verdicts, cities) };
  });
  afterAll(async () => { await fixture.close(); });

  const number = (): string => `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const subject = (): string => `tg-${randomBytes(6).toString('hex')}`;

  function context(subjectValue: string): P07ChannelContext {
    return { provider: 'TG', connectionId: connection.id, subject: subjectValue, displayName: 'Иван',
      environment: ENVIRONMENT };
  }

  function claim(subjectValue: string, raw: string) {
    return { context: context(subjectValue), proof: proofFor({ connectionId: connection.id,
      subject: subjectValue, number: raw }) };
  }

  /** An identity that owns one number with one OPEN period — the previous holder. */
  async function ownedIdentity(raw: string): Promise<{ identityId: string; numberId: string;
    digest: Buffer; digestKeyId: string }> {
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    return await fixture.basis(async (client) => {
      const identityId = randomUUID();
      const numberId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
      await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
        VALUES ($1,$2,$3,$4,'synthetic-kek',$5,$6,$7,'synthetic')`,
      [numberId, identityId, digest.digest, digest.keyId, randomBytes(12), randomBytes(24), randomBytes(16)]);
      return { identityId, numberId, digest: digest.digest, digestKeyId: digest.keyId };
    });
  }

  /** A request the manager accepted — the operation the verdict is bound to. */
  async function acceptedRequest(): Promise<string> { return await createRequestWithEvent(fixture); }

  /**
   * A channel request belonging to an ISOLATED history.
   *
   * The origin guard admits exactly three reviewed chains, and the effect guard admits a
   * `C`/`CreateRepair` either through an ownership period of the origin identity or through
   * the `ISOLATED` decision that created it. A history isolated before the review holds no
   * number by definition, so the fixture's `createChannelRequest` — which always opens a
   * period — would seed a state the isolation itself denies. This builder writes the same
   * aggregate, naming the isolation decision instead of a period.
   */
  async function isolatedRequest(input: { readonly endpointId: string; readonly bindingId: string;
    readonly identityId: string; readonly digest: Buffer }): Promise<string> {
    const requestId = randomUUID();
    const customerId = randomUUID();
    const eventId = randomUUID();
    const correlationId = randomUUID();
    const auditId = randomUUID();
    const outboxId = randomUUID();
    const categoryId = randomUUID();
    const categoryVersionId = randomUUID();
    const sourceEntryId = randomUUID();
    const sourceVersionId = randomUUID();
    const contactRevisionId = randomUUID();
    const preferenceRevisionId = randomUUID();
    const addressRevisionId = randomUUID();
    const applianceRevisionId = randomUUID();
    const proofId = randomUUID();
    const details = JSON.stringify({ requestId, status: 'NEW', version: 1 });
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId: input.endpointId });
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
        VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-isolated-category-${categoryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Синтетическая категория',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [categoryId, categoryVersionId]);
      await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
        VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [sourceEntryId, `CHANNEL_${sourceEntryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Синтетический канал',clock_timestamp(),'system:p07-isolated',NULL)`,
      [sourceVersionId, sourceEntryId]);
      await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
        [sourceEntryId, sourceVersionId]);
      await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
      await client.query(`INSERT INTO foundation.requests
          (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,
            current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,
            current_preference_revision_id)
        VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW',$6,$7,$8,$9)`,
      [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId,
        contactRevisionId, addressRevisionId, applianceRevisionId, preferenceRevisionId]);
      for (const [id, kind] of [[contactRevisionId, 'CONTACT'], [addressRevisionId, 'ADDRESS'],
        [applianceRevisionId, 'DETAILS']] as const) {
        await client.query(`INSERT INTO foundation.request_payload_cells
            (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
          VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,$8)`,
        [id, requestId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16),
          'p05/payload/v1/synthetic']);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions
          (id,request_id,revision,mode,payload_cell_id) VALUES ($1,$2,1,'MESSENGER',$1)`,
      [contactRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_address_revisions
          (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [addressRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions
          (id,request_id,revision,category_id,category_version_id,payload_cell_id)
        VALUES ($1,$2,1,$3,$4,$1)`, [applianceRevisionId, requestId, categoryId, categoryVersionId]);
      await client.query(`INSERT INTO foundation.request_preference_revisions
          (id,request_id,revision,preferred_windows,contact_mode) VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`,
      [preferenceRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance
          (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
      [requestId, sourceEntryId, sourceVersionId]);
      await client.query(`INSERT INTO foundation.request_events
          (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_channel_endpoint_id,
            resulting_version,correlation_id,details)
        VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'C',$5,1,$6,$7::jsonb)`,
      [eventId, requestId, `C:${input.endpointId}`, randomUUID(), input.endpointId, correlationId, details]);
      await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
        VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [auditId, correlationId, details]);
      await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
        VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
      [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
      await client.query(`INSERT INTO foundation.request_command_receipts
          (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
        VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'NEW',$5,$6)`,
      [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
      await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,
            valid_until,state)
        VALUES ($1,$2,$3,'TG_CONTACT_REQUEST',$4,$5,'TG_USER_ID_MATCH',clock_timestamp()-interval '60 seconds',
          clock_timestamp()-interval '30 seconds',clock_timestamp()+interval '10 minutes','FRESH')`,
      [proofId, connection.id, input.endpointId, input.digest, randomBytes(32).toString('hex')]);
      // A proof is born FRESH and only a transition may consume it.
      await client.query(`UPDATE foundation.channel_proofs
        SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`, [proofId, requestId]);
      await client.query(`INSERT INTO foundation.request_channel_origins
          (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,'TG',$2,$3,$4,$5,$6,$7)`,
      [requestId, connection.id, input.endpointId, input.identityId, proofId, consentId, input.bindingId]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
    });
    return requestId;
  }

  /** The tuple a reviewer would have approved for this exact operation. */
  function approve(evidenceRef: string, overrides: Partial<ReissueVerdict> = {}): void {
    verdicts.set(evidenceRef, { staffId, cityId: fixture.cityId, requestId: randomUUID(),
      endpointId: randomUUID(), numberDigest: randomBytes(32), digestKeyId: 'digest-2026-01',
      oldNumberId: randomUUID(), evidenceRef, ...overrides });
  }

  it('closes the previous period once, isolates the old holder and serves the new one separately', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    // The previous holder is a real bound account, so its access can be revoked.
    const oldSubject = subject();
    const oldBinding = await fixture.basis(async (client) => {
      const endpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connection.id, oldSubject]);
      const bindingId = randomUUID();
      await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
        VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED')`,
      [bindingId, endpointId, previous.identityId]);
      return { endpointId, bindingId };
    });
    const requestId = await acceptedRequest();
    const newSubject = subject();
    const evidenceRef = randomUUID();
    // The verdict must name the OPEN period and the presented endpoint, which the test can
    // only learn after the resolver created the endpoint — so it is approved against the
    // state the fixture wrote, and the test asserts the comparison itself below.
    approve(evidenceRef, { requestId, oldNumberId: previous.numberId });
    // The presented endpoint does not exist yet; the port is re-pointed at it inside the
    // transaction by resolving it first, which is exactly what a real reviewer's record
    // would already contain.
    const outcome = await fixture.asRuntime(async (client) => {
      const endpointId = await ensureEndpoint(client, connection.id, newSubject);
      approve(evidenceRef, { requestId, oldNumberId: previous.numberId, endpointId });
      return await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key: randomUUID(),
        staffId, newOwnerClaim: claim(newSubject, raw) });
    });
    expect(outcome.replayed).toBe(false);
    // 1. The previous period is closed exactly once, with REISSUED, and its owner is intact.
    const { rows: [period] } = await fixture.migrator.query<{ identity_id: string; ended_reason: string;
      valid_to: Date | null }>('SELECT identity_id,ended_reason,valid_to FROM foundation.phone_identity_numbers WHERE id=$1',
    [previous.numberId]);
    expect(period?.identity_id).toBe(previous.identityId);
    expect(period?.ended_reason).toBe('REISSUED');
    expect(period?.valid_to).not.toBeNull();
    // A second close is refused by the guard, so "exactly once" is a schema fact.
    expect(await fixture.basis(async (client) => {
      try {
        await client.query(`UPDATE foundation.phone_identity_numbers SET valid_to=clock_timestamp(),
          ended_reason='ADMIN' WHERE id=$1`, [previous.numberId]);
        return 'CLOSED';
      } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
    })).toBe('23514');
    // 2. The old holder's access is revoked; re-presenting the old proof is a neutral refusal.
    expect(await fixture.asRuntime((client) => activeBindingOf(client, oldBinding.endpointId))).toBeUndefined();
    expect(await refusalOf(() => fixture.asRuntime((client) => decideContinuation(client, portsWithReissue,
      { claim: claim(oldSubject, raw) })))).toBe('BINDING_REVOKED');
    // 3. The new holder owns the number now, with ONE open period for the value.
    const open = await fixture.asRuntime((client) => openPeriodOf(client, {
      digest: previous.digest, keyId: previous.digestKeyId, e164: normalizeE164(raw) }));
    expect(open?.identityId).toBe(outcome.newIdentityId);
    expect(open?.identityId).not.toBe(previous.identityId);
    // ...and the audit row names the basis, the reviewer and both periods.
    const { rows: [event] } = await fixture.migrator.query<{ basis: string; staff_id: string;
      old_identity_id: string; new_identity_id: string; old_number_id: string; new_number_id: string }>(
      `SELECT basis,staff_id,old_identity_id,new_identity_id,old_number_id,new_number_id
        FROM foundation.number_reissue_events WHERE number_digest=$1`, [previous.digest]);
    expect(event).toEqual({ basis: 'STAFF_EVIDENCE', staff_id: staffId, old_identity_id: previous.identityId,
      new_identity_id: outcome.newIdentityId, old_number_id: previous.numberId, new_number_id: outcome.newNumberId });
    // D57: the closed period IS the signal every later decision reads.
    expect(await fixture.asRuntime((client) => reissueRecorded(client, {
      digest: previous.digest, keyId: previous.digestKeyId, e164: normalizeE164(raw) }))).toBe(true);
  });

  it('reuses the new owner\'s isolated history, so requests created before the review survive', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    // The new owner arrived FIRST and was served in a separate history (§3.4, last part).
    const newSubject = subject();
    const first = await fixture.asRuntime((client) => decideContinuation(client, portsWithReissue,
      { claim: claim(newSubject, raw) }));
    expect(first.result.outcome).toBe('ISOLATED');
    // The request they created before the review keeps its ORIGINAL attribution. The
    // origin is admitted only inside a reviewed chain, and an isolated history holds no
    // number period, so the aggregate names the isolation decision instead.
    const requestId = await isolatedRequest({ endpointId: first.endpointId, bindingId: first.bindingId,
      identityId: first.result.identityId, digest: numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw)).digest });
    const differentSubject = subject();
    const differentEndpoint = await createEndpoint(fixture.migrator, connection, differentSubject);
    const wrongEvidence = randomUUID();
    approve(wrongEvidence, { requestId, oldNumberId: previous.numberId, endpointId: differentEndpoint });
    await expect(fixture.asRuntime((client) => recordReissue(client, portsWithReissue, {
      requestId, evidenceRef: wrongEvidence, key: randomUUID(), staffId, newOwnerClaim: claim(differentSubject, raw),
    }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const evidenceRef = randomUUID();
    const outcome = await fixture.asRuntime(async (client) => {
      approve(evidenceRef, { requestId, oldNumberId: previous.numberId, endpointId: first.endpointId });
      return await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key: randomUUID(),
        staffId, newOwnerClaim: claim(newSubject, raw) });
    });
    // The SAME identity is reused, so the earlier request is still in the new owner's history.
    expect(outcome.newIdentityId).toBe(first.result.identityId);
    const { rows: [origin] } = await fixture.migrator.query<{ identity_id: string }>(
      'SELECT identity_id FROM foundation.request_channel_origins WHERE request_id=$1', [requestId]);
    expect(origin?.identity_id).toBe(first.result.identityId);
    // The isolated binding is replaced by a new version of the same endpoint/identity.
    expect(await fixture.asRuntime((client) => isolatedHistoryOf(client, first.endpointId,
      numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw)).digest))).toBeUndefined();
    const active = await fixture.asRuntime((client) => activeBindingOf(client, first.endpointId));
    expect(active?.identityId).toBe(first.result.identityId);
    expect(active?.id).not.toBe(first.bindingId);
  });

  it('refuses a verdict bound to another period, request, endpoint or number', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    const requestId = await acceptedRequest();
    const newSubject = subject();
    const cases: readonly { readonly name: string; readonly patch: Partial<ReissueVerdict> }[] = [
      { name: 'another period', patch: { oldNumberId: randomUUID() } },
      { name: 'another request', patch: { requestId: randomUUID() } },
      { name: 'another endpoint', patch: { endpointId: randomUUID() } },
      { name: 'another digest key', patch: { digestKeyId: 'other-key' } },
      { name: 'another staff member', patch: { staffId: randomUUID() } },
      { name: 'another city', patch: { cityId: randomUUID() } },
    ];
    for (const item of cases) {
      const evidenceRef = randomUUID();
      expect(await refusalOf(() => fixture.asRuntime(async (client) => {
        approve(evidenceRef, { requestId, oldNumberId: previous.numberId, ...item.patch });
        await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key: randomUUID(),
          staffId, newOwnerClaim: claim(newSubject, raw) });
      })), item.name).toBe('FORBIDDEN');
    }
    // Nothing was written by any of the refusals: the period is still open and unmarked.
    const { rows: [period] } = await fixture.migrator.query<{ valid_to: Date | null; ended_reason: string | null }>(
      'SELECT valid_to,ended_reason FROM foundation.phone_identity_numbers WHERE id=$1', [previous.numberId]);
    expect(period).toEqual({ valid_to: null, ended_reason: null });
    const { rows: events } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.number_reissue_events WHERE number_digest=$1', [previous.digest]);
    expect(events).toHaveLength(0);
  });

  it('Б4 retries in a fresh API transaction when the locked participant set has gained a binding', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    const requestId = await acceptedRequest();
    const newOwnerClaim = claim(subject(), raw);
    const newOwnerId = await createEndpoint(fixture.migrator, connection, newOwnerClaim.context.subject);
    const evidenceRef = randomUUID();
    approve(evidenceRef, { requestId, oldNumberId: previous.numberId, endpointId: newOwnerId });
    const attempts: string[] = [];
    let commandPid: number | undefined;
    const api = identityContinuationApi(fixture.runtime, { ...portsWithReissue, staffCapability: {
      permits: async (client, input) => {
        const { rows: [backend] } = await client.query<{ pid: number; tx: string }>(
          'SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS tx');
        if (!backend) { throw new Error('Missing Б4 connection'); }
        commandPid = backend.pid;
        attempts.push(backend.tx);
        return input.staffId === staffId && input.cityId === fixture.cityId && input.capability === 'requests.review';
      },
    } });
    let pending: ReturnType<typeof api.recordReissue> | undefined;
    try {
      const lateBinding = await fixture.basis(async (client) => {
        await lockContinuationNumber(client, { digest: previous.digest, keyId: previous.digestKeyId, e164: raw });
        pending = api.recordReissue({ kind: 'STAFF', staffId },
          { requestId, newOwnerClaim, evidenceRef, key: randomUUID() });
        void pending.catch(() => undefined);
        await vi.waitFor(async () => {
          const { rows: [wait] } = await client.query<{ blocked: boolean }>(
            'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked', [commandPid]);
          expect(wait?.blocked).toBe(true);
        }, { timeout: 2_000 });
        const endpointId = await createEndpoint(client, connection, subject());
        return bindEndpoint(client, { endpointId, identityId: previous.identityId, provider: connection.provider });
      });
      expect(await pending).toEqual({ replayed: false });
      expect(attempts).toHaveLength(2);
      expect(new Set(attempts).size).toBe(2);
      const { rows } = await fixture.migrator.query(`SELECT state,revoke_reason FROM foundation.endpoint_bindings
        WHERE id=$1`, [lateBinding]);
      expect(rows).toEqual([{ state: 'REVOKED', revoke_reason: 'NUMBER_REISSUED' }]);
      const events = await fixture.migrator.query(`SELECT old_number_id FROM foundation.number_reissue_events
        WHERE number_digest=$1`, [previous.digest]);
      expect(events.rows).toEqual([{ old_number_id: previous.numberId }]);
    } finally {
      await pending?.catch(() => undefined);
    }
  });

  it('refuses a reissue without a verdict, and without a city capability', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    const requestId = await acceptedRequest();
    const newSubject = subject();
    // No verdict at all: a customer's statement and a proof of control are not a verdict.
    expect(await refusalOf(() => fixture.asRuntime((client) => recordReissue(client, portsWithReissue,
      { requestId, evidenceRef: randomUUID(), key: randomUUID(), staffId,
        newOwnerClaim: claim(newSubject, raw) })))).toBe('FORBIDDEN');
    // A manager of another city cannot record it either (§3.4: «менеджер своего города»).
    const evidenceRef = randomUUID();
    const otherCity = randomUUID();
    expect(await refusalOf(() => fixture.asRuntime(async (client) => {
      approve(evidenceRef, { requestId, oldNumberId: previous.numberId, cityId: otherCity });
      await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key: randomUUID(),
        staffId, newOwnerClaim: claim(newSubject, raw) });
    }))).toBe('FORBIDDEN');
    // ...and a composition with no reviewed port refuses instead of assuming consent.
    const withoutEvidence: ContinuationPorts & { readonly reissueEvidence?: ReissueEvidencePort } =
      { ring: KEYS, keySlots: keySlots(), activityPolicy: () => ({ months: 6, revision: 'test-v1' }) };
    expect(await refusalOf(() => fixture.asRuntime((client) => recordReissue(client, withoutEvidence,
      { requestId, evidenceRef, key: randomUUID(), staffId, newOwnerClaim: claim(newSubject, raw) }))))
      .toBe('NOT_READY');
  });

  it('replays the recorded outcome for the same key and refuses a different intent', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    const requestId = await acceptedRequest();
    const newSubject = subject();
    const evidenceRef = randomUUID();
    const key = randomUUID();
    const first = await fixture.asRuntime(async (client) => {
      approve(evidenceRef, { requestId, oldNumberId: previous.numberId,
        endpointId: await ensureEndpoint(client, connection.id, newSubject) });
      return await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key, staffId,
        newOwnerClaim: claim(newSubject, raw) });
    });
    expect(first.replayed).toBe(false);
    const again = await fixture.asRuntime((client) => recordReissue(client, portsWithReissue,
      { requestId, evidenceRef, key, staffId, newOwnerClaim: claim(newSubject, raw) }));
    expect(again.replayed).toBe(true);
    expect(again.newIdentityId).toBe(first.newIdentityId);
    expect(again.oldNumberId).toBe(first.oldNumberId);
    // One period closed, one opened, one audit row: the replay wrote nothing.
    const { rows: [counts] } = await fixture.migrator.query<{ events: number; periods: number }>(`SELECT
        (SELECT count(*) FROM foundation.number_reissue_events WHERE number_digest=$1)::int AS events,
        (SELECT count(*) FROM foundation.phone_identity_numbers WHERE number_digest=$1)::int AS periods`,
    [previous.digest]);
    expect(counts).toEqual({ events: 1, periods: 2 });
    // The same key with another request is a different intent, never a replay. The request
    // must exist: the actor scope of a STAFF command contains the operation's CITY, so a
    // nonexistent request is refused as NOT_FOUND before the key can even be scoped.
    const otherRequest = await acceptedRequest();
    expect(await refusalOf(() => fixture.asRuntime((client) => recordReissue(client, portsWithReissue,
      { requestId: otherRequest, evidenceRef, key, staffId, newOwnerClaim: claim(newSubject, raw) }))))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    // ...and an unknown request is refused before the journal, with the neutral code.
    expect(await refusalOf(() => fixture.asRuntime((client) => recordReissue(client, portsWithReissue,
      { requestId: randomUUID(), evidenceRef, key, staffId, newOwnerClaim: claim(newSubject, raw) }))))
      .toBe('NOT_FOUND');
  });

  it('keeps the reissue record append-only and refuses to apply it to the next period', async () => {
    const raw = number();
    const previous = await ownedIdentity(raw);
    const requestId = await acceptedRequest();
    const newSubject = subject();
    const evidenceRef = randomUUID();
    const outcome = await fixture.asRuntime(async (client) => {
      approve(evidenceRef, { requestId, oldNumberId: previous.numberId,
        endpointId: await ensureEndpoint(client, connection.id, newSubject) });
      return await recordReissue(client, portsWithReissue, { requestId, evidenceRef, key: randomUUID(),
        staffId, newOwnerClaim: claim(newSubject, raw) });
    });
    // The audit row cannot be edited or deleted by the runtime.
    for (const statement of ['UPDATE foundation.number_reissue_events SET basis=\'ADMIN\' WHERE new_number_id=$1',
      'DELETE FROM foundation.number_reissue_events WHERE new_number_id=$1']) {
      expect(await fixture.asRuntimeTrial(async (client) => {
        await client.query(statement, [outcome.newNumberId]);
      })).toBe('42501');
    }
    // The verdict names ONE period: presenting it for the NEXT one is refused.
    const nextRequest = await acceptedRequest();
    const thirdSubject = subject();
    expect(await refusalOf(() => fixture.asRuntime(async (client) => {
      await recordReissue(client, portsWithReissue, { requestId: nextRequest, evidenceRef, key: randomUUID(),
        staffId, newOwnerClaim: claim(thirdSubject, raw) });
    }))).toBe('FORBIDDEN');
  });
});

/**
 * The endpoint row a presented account already has, created the way every P07 path creates
 * it. Used to approve a verdict against the endpoint the resolver will present.
 */
async function ensureEndpoint(client: PoolClient, connectionId: string, subjectValue: string): Promise<string> {
  await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
    VALUES (gen_random_uuid(),$1,$2,'ACTIVE') ON CONFLICT (connection_id,subject) DO NOTHING`,
  [connectionId, subjectValue]);
  const { rows: [row] } = await client.query<{ id: string }>(
    'SELECT id FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR UPDATE',
    [connectionId, subjectValue]);
  if (!row) { throw new Error('Missing endpoint'); }
  return row.id;
}
