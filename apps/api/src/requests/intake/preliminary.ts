/**
 * P07-03b · the self-call code (А1.2) and the phone request (А3)
 * (docs/P07-03-CONTRACT.md §3, §4).
 *
 * The module is a set of functions over the caller's already-open transaction, in the
 * same style as `channel-link.ts`: the SERVICE owns the transactions, the F anchor, the
 * live re-basis and the replay window; this module owns the state machines of a draft,
 * a code, a queue match and a phone invitation.
 *
 * Six rules shape the code:
 *
 *   1. **A draft is not a request.** Before conversion a preliminary has no
 *      `request_id`, so its command receipt is AGGREGATE (`intake_call_operations`) and
 *      its only link to a request is the conversion edge.
 *   2. **The queue is one list per city** (D71/D72). Every OPEN draft of the city is
 *      visible to every manager of that city through `requests.preliminary.read`,
 *      which is derived from the live role and the current assignment.
 *   3. **The list is a minimal projection** — no code, no personal data — and the full
 *      draft is disclosed only by a match under a live code, which is audited and
 *      spends a quota attempt BEFORE the disclosure (§3, O3).
 *   4. **A code converts once.** The transition `ISSUED → CONSUMED` is conditional and
 *      the conversion edge is unique per draft and per request.
 *   5. **An invitation is a request, not a permission.** Issuing it grants nothing;
 *      only `BindPhoneRequestEndpoint` writes the origin, the consent and the
 *      attestation, and only for the CURRENT contact revision (§4).
 *   6. **The phone intake marks itself.** A STAFF `CreateRepair` of this slice carries
 *      the `p07_03: PHONE_INTAKE` marker in its event details, which is what makes
 *      `MANAGER_ENTERED_UNVERIFIED` provable later without a new command name.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import { decodeP07ChannelForm } from '@fixlevelup/p03-contracts/p07';
import type { P07ChannelContext, P07ChannelProof, P07Environment } from '@fixlevelup/p03-contracts/p07';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import { enqueuePreliminaryQueueNotification } from '../../staff-notifications/preliminary-queue.js';
import { activeKey, keyById, ringKeys } from '../crypto/keyring.js';
import type { KeyringConfig } from '../crypto/keyring.js';
import {
  codeDigestFor, codeMatches, isWellFormedCode, issuePreliminaryCode, normalizeCode, openPreliminaryDraft,
  PreliminaryEnvelopeError, sealPreliminaryDraft,
} from '../crypto/preliminary-envelope.js';
import type { PreliminaryDraft } from '../crypto/preliminary-envelope.js';
import type { PayloadKeySlots } from '../crypto/payload-key-directory.js';
import type { RequestStatus } from '../workflow/registry.js';
import { decide } from '../workflow/registry.js';
import { decideContinuation } from '../identity/continuation.js';
import type { ActivityPolicyPort, ContinuationState, OwnershipBasisPort } from '../identity/continuation.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import { deny, RequestFailure } from './errors.js';
import { lockConnection, lockNumber, recordChannelConsent, requireProof } from './channel.js';
import type { ChannelConnection, ResolvedNumber } from './channel.js';
import { dbClock, lockConsent, lockLiveConsentDocument, readConsent } from './basis.js';
import { checkedReceipt, findEvent, lockStaffCommandKey, replayReceipt, requestRepresentation,
  writeEffect } from './effects.js';
import type { CommandIdentity, EffectReceipt } from './effects.js';
import { readContactMode, requestRow, updateRequestRow } from './store.js';
import type { RequestRow } from './store.js';
import { savePendingIntakeState } from './channel-link.js';
import type { PendingIntakeEnvelope } from './channel-link.js';

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

export type PreliminaryState = 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';

/** What the queue shows: no code, no personal data, no draft content (§3). */
export interface PreliminaryQueueItem {
  readonly preliminaryId: string;
  readonly cityId: string;
  readonly createdAt: string;
  /** The draft retention deadline, NOT the code window: they are different facts. */
  readonly purgeAfter: string;
  readonly state: 'OPEN';
  /** The strong validator the cancel and the conversion take as `If-Match`. */
  readonly version: number;
}

/** What a match discloses, and only under a live code. */
export interface PreliminaryMatch {
  readonly preliminaryId: string;
  readonly cityId: string;
  readonly draft: PreliminaryDraft;
  readonly version: number;
  /** The staff-visible service number, so the manager can call the customer back. */
  readonly serviceNumber: string;
}

export interface PreliminaryConversion {
  readonly preliminaryId: string;
  readonly requestId: string;
  readonly publicNumber: string;
  readonly status: RequestStatus;
  readonly version: number;
  readonly eventId: string;
  readonly contactRevisionId: string;
  readonly commandEtag: string;
  readonly replayed: boolean;
}

export interface PhoneInvitation {
  readonly invitationId: string;
  readonly requestId: string;
  readonly state: 'ISSUED';
  readonly token: string;
  readonly expiresAt: string;
}

export interface PhoneBindingResult {
  readonly requestId: string;
  readonly endpointId: string;
  readonly version: number;
  readonly status: RequestStatus;
}

/* -------------------------------------------------------------------------- */
/* Ports                                                                       */
/* -------------------------------------------------------------------------- */

export interface PreliminaryPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly revocationGate?: RevocationRuntimeGate;
  /**
   * ENVELOPE namespace: the environment the keyring and the sealed drafts belong to.
   * It is the AAD of `sealPreliminaryDraft`/`openPreliminaryDraft` and the namespace of
   * the payload key slots — a composition label, not a platform fact.
   */
  readonly environment: string;
  /**
   * CHANNEL namespace: the VERIFIED platform environment of this composition
   * (`foundation.channel_connections.environment`, `P07Environment`). Only this value
   * may be presented as `P07ChannelContext['environment']`: it namespaces the number
   * digest and is compared with the connection row. It is separate from `environment`
   * so an envelope label can never be read as a platform fact.
   */
  readonly channelEnvironment: P07Environment;
  readonly activityPolicy: ActivityPolicyPort;
  readonly ownership?: OwnershipBasisPort;
  readonly policyId: string;
  readonly workflow: (client: PoolClient, policyId: string) => Promise<string>;
  /** Wall-clock lifetime of a code and of an invitation (the composition sets them). */
  readonly codeTtlMs: number;
  readonly invitationTtlMs: number;
  /** How long an unconverted draft is kept before the purge may erase it. */
  readonly draftTtlMs: number;
  /** The service number a manager's call is expected on, per city. */
  readonly serviceNumber: (client: PoolClient, cityId: string) => Promise<string>;
  /**
   * The quota limits of §3. A `null` limit disables enforcement for that bucket.
   */
  readonly limits: {
    readonly issueSource: number | null;
    readonly issueGlobal: number | null;
    readonly matchStaff: number | null;
    readonly matchCity: number | null;
    /** §4 п.3: an А3 invitation has its own issuance and presentation budgets. */
    readonly invitationIssue: number | null;
    readonly invitationRedeem: number | null;
  };
  /**
   * Who owns the invitation budget boundary (T_quota, §3).
   *
   * The counter must survive a rollback of the command that spends it: a refunded
   * attempt would let one account walk the whole token space and let a manager issue
   * invitations without a budget. Two arrangements satisfy that, and the difference
   * matters operationally:
   *
   * - `'COMPOSITION'`: the composition spent the attempt in its OWN transaction
   *   BEFORE opening this command, so this module must not charge again.
   * - `'COMMAND'`: this module charges inside the caller's transaction, where a
   *   rollback refunds it. Only direct module tests use this, and they say so.
   *
   * It is deliberately NOT a callback that opens a second transaction: the pool is
   * small (`max: 2`), so a nested transaction taken while the command still holds its
   * own client can starve or deadlock the pool under concurrency.
   */
  readonly quotaBoundary?: 'COMPOSITION' | 'COMMAND';
  /** The document version of the consent text the customer saw for this draft. */
  readonly consentDocumentVersion: (client: PoolClient) => Promise<string>;
  /**
   * The trusted source label a draft is created under (§3): resolved by the
   * composition from the reviewed `REQUEST_SOURCE` catalogue of the F anchor's city,
   * never guessed from an ORDER BY in this module.
   */
  readonly draftSource?: (client: PoolClient, city: { readonly cityId: string;
    readonly cityVersionId: string }) => Promise<{ readonly entryId: string;
    readonly versionId: string }>;
  /**
   * The digest of the CURRENT contact number of a revision, resolved by the composition
   * from the P05 sealed contact cell. Absent means "cannot prove the number", and the
   * binding then refuses rather than skipping the comparison (§4 п.5).
   */
  readonly contactNumberDigest?: (client: PoolClient, input: { readonly requestId: string;
    readonly contactRevisionId: string }) => Promise<Buffer | undefined>;
  /**
   * The READY publications the draft fixed at F time, moved onto the converted request
   * (§3, «Файлы»).
   *
   * The composition owns it because the file perimeter is P05's: it locks the intents,
   * publications and privacy controls, re-proves that every publication is still READY,
   * belongs to the draft's own F session and was not deleted, and only then writes the
   * `request_files` rows through the SECOND edge. Absent means "no files were ever
   * fixed", so a draft with publications cannot be converted without it.
   */
  readonly captureDraftFiles?: (client: PoolClient, input: {
    readonly sessionId: string; readonly consentEvidenceId: string;
    readonly consentDocumentVersionId: string; readonly fileIds: readonly string[];
  }) => Promise<number>;
  readonly transferDraftFiles?: (client: PoolClient, input: {
    readonly preliminaryId: string; readonly requestId: string;
    readonly ownerSessionId: string }) => Promise<number>;
}

/* -------------------------------------------------------------------------- */
/* Journal                                                                     */
/* -------------------------------------------------------------------------- */

export type PreliminaryOperation = 'CREATE' | 'ISSUE_CODE' | 'MATCH' | 'CANCEL' | 'REDEEM'
  | 'PURGE' | 'ISSUE_INVITATION' | 'CANCEL_INVITATION' | 'CONFIRM_CALLBACK';

export interface PreliminaryJournalInput {
  readonly preliminaryId: string | null;
  readonly requestId?: string | null;
  readonly invitationId?: string;
  readonly operation: PreliminaryOperation;
  readonly actorScope: string;
  readonly actorId: string;
  readonly key: string;
  readonly body: unknown;
  readonly outcome: string;
  readonly reason?: string | null;
}

/** The two ids a fingerprint is taken over, when they differ from the stored row. */
interface IntentIds {
  readonly preliminaryId?: string | null;
  readonly requestId?: string | null;
}

function fingerprintOf(ring: KeyringConfig, input: PreliminaryJournalInput,
  intent: IntentIds = {}): { keyId: string; digest: Buffer } {
  const key = activeKey(ring, 'IDEMPOTENCY_HMAC');
  const preliminaryId = 'preliminaryId' in intent ? intent.preliminaryId : input.preliminaryId;
  const requestId = 'requestId' in intent ? intent.requestId : input.requestId ?? null;
  return { keyId: key.keyId, digest: createHmac('sha256', key.material)
    .update(Buffer.from(`p07/preliminary/op/v1:${input.operation}:${canonicalJson({
      preliminaryId: preliminaryId ?? null, requestId: requestId ?? null, body: input.body,
    })}`, 'utf8')).digest() };
}

/**
 * The one aggregate receipt of a draft command (§3, O3).
 *
 * `intent` exists because two operations name an id that did not exist when their intent
 * was formed: CREATE has no draft yet, and REDEEM has no request yet. The ROW must still
 * carry the id it produced, while the FINGERPRINT must be the one of the original
 * intent — otherwise every replay looks like a different intent and is refused as a
 * reused key.
 */
export async function recordPreliminaryOperation(client: PoolClient, ring: KeyringConfig,
  input: PreliminaryJournalInput, intent?: IntentIds): Promise<void> {
  const { keyId, digest } = fingerprintOf(ring, input, intent);
  await client.query(`INSERT INTO foundation.intake_call_operations
      (id,preliminary_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,outcome,
       request_id,reason,invitation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [randomUUID(), input.preliminaryId, input.operation, input.actorScope, input.actorId, input.key,
    keyId, digest, input.outcome, input.requestId ?? null, input.reason ?? null, input.invitationId ?? null]);
}

interface JournalRow { readonly preliminary_id: string | null; readonly request_id: string | null;
  readonly invitation_id: string | null; readonly key_id: string; readonly fingerprint: Buffer }

async function findPreliminaryOperation(client: PoolClient, input: {
  readonly operation: PreliminaryOperation; readonly actorScope: string | readonly string[]; readonly key: string;
}): Promise<JournalRow | undefined> {
  const scopes = typeof input.actorScope === 'string' ? [input.actorScope] : input.actorScope;
  const { rows: [row] } = await client.query<JournalRow>(`SELECT preliminary_id,request_id,invitation_id,key_id,fingerprint
    FROM foundation.intake_call_operations
    WHERE actor_scope=ANY($1::varchar[]) AND operation=$2 AND idempotency_key=$3
    ORDER BY array_position($1::varchar[],actor_scope) LIMIT 1`,
  [scopes, input.operation, input.key]);
  return row;
}

function requireSameIntent(ring: KeyringConfig, stored: JournalRow, input: PreliminaryJournalInput): void {
  let material: Buffer;
  try { material = keyById(ring, 'IDEMPOTENCY_HMAC', stored.key_id).material; }
  catch { return deny('NOT_READY'); }
  const digest = createHmac('sha256', material).update(Buffer.from(
    `p07/preliminary/op/v1:${input.operation}:${canonicalJson({
      preliminaryId: input.preliminaryId, requestId: input.requestId ?? null, body: input.body,
    })}`, 'utf8')).digest();
  if (stored.fingerprint.length !== digest.length || !timingSafeEqual(stored.fingerprint, digest)) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
}

/* -------------------------------------------------------------------------- */
/* Throttle buckets (§3, O3)                                                   */
/* -------------------------------------------------------------------------- */

export type BucketType = 'ISSUE_SOURCE' | 'ISSUE_GLOBAL' | 'MATCH_STAFF' | 'MATCH_CITY'
  | 'INVITE_ISSUE' | 'INVITE_REDEEM';

const BUCKET_WINDOW_MS = 60 * 60 * 1000;

/**
 * Spend one attempt of a bucket and report whether the limit is still respected.
 *
 * The counter is incremented FIRST and the verdict is read from the incremented value,
 * so a refused attempt is still counted: the limit cannot be probed by retrying. The
 * bucket row is locked for the statement, which serialises concurrent attempts of the
 * same key without ever locking a request or a draft.
 */
export async function spendBucket(client: PoolClient, input: {
  readonly type: BucketType; readonly key: string; readonly limit: number | null;
  readonly previousKeys?: readonly string[];
}): Promise<boolean> {
  if (input.limit === null) { return true; }
  const now = await dbClock(client);
  const windowStart = new Date(Math.floor(now.getTime() / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS);
  const { rows: [row] } = await client.query<{ counter: number }>(`INSERT INTO foundation.intake_call_throttle_buckets
      (bucket_type,bucket_key,window_start,window_length,counter)
    VALUES ($1::varchar(16),COALESCE((SELECT b.bucket_key FROM foundation.intake_call_throttle_buckets b
      WHERE b.bucket_type=$1::varchar(16) AND b.window_start=$3::timestamptz
        AND b.bucket_key=ANY($4::varchar[])
      ORDER BY array_position($4::varchar[],b.bucket_key) LIMIT 1),$2::varchar(160)),$3::timestamptz,
      interval '1 hour',1)
    ON CONFLICT (bucket_type,bucket_key,window_start) DO UPDATE
      SET counter = foundation.intake_call_throttle_buckets.counter + 1
    RETURNING counter`, [input.type, input.key, windowStart, input.previousKeys ?? []]);
  const counter = row?.counter ?? Number.MAX_SAFE_INTEGER;
  return counter <= input.limit;
}

/** Run in T_quota and commit the counters before acting on the returned verdict. */
export async function spendMatchQuota(client: PoolClient, ports: PreliminaryPorts,
  input: Pick<MatchInput, 'staffId' | 'cityId'>): Promise<boolean> {
  const now = await dbClock(client);
  const windowStart = new Date(Math.floor(now.getTime() / BUCKET_WINDOW_MS) * BUCKET_WINDOW_MS);
  const { rows } = await client.query<{ bucket_type: 'MATCH_STAFF' | 'MATCH_CITY'; counter: number }>(
    `INSERT INTO foundation.intake_call_throttle_buckets
      (bucket_type,bucket_key,window_start,window_length,counter)
    VALUES ('MATCH_STAFF',$1,$3,interval '1 hour',1), ('MATCH_CITY',$2,$3,interval '1 hour',1)
    ON CONFLICT (bucket_type,bucket_key,window_start) DO UPDATE
      SET counter = foundation.intake_call_throttle_buckets.counter + 1
    RETURNING bucket_type,counter`, [input.staffId.toLowerCase(), input.cityId.toLowerCase(), windowStart]);
  if (rows.length !== 2) { return deny('NOT_READY'); }
  return rows.every((row) => {
    const limit = row.bucket_type === 'MATCH_STAFF' ? ports.limits.matchStaff : ports.limits.matchCity;
    return limit === null || row.counter <= limit;
  });
}

/**
 * §4 п.3 — spend one invitation attempt the way `spendMatchQuota` spends a match one.
 *
 * When the composition owns the boundary it has ALREADY charged the attempt in its own
 * committed transaction, so charging here as well would count one presentation twice.
 * Otherwise the counter is charged in the caller's transaction, which is all this
 * module can do on its own client.
 */
async function spendInvitation(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly type: 'INVITE_ISSUE' | 'INVITE_REDEEM'; readonly key: string; readonly limit: number | null;
}): Promise<boolean> {
  if (ports.quotaBoundary === 'COMPOSITION') { return true; }
  return await spendBucket(client, input);
}

/**
 * The stable `INVITE_REDEEM` bucket key of one presenting account (§4 п.3).
 *
 * Exported because BOTH sides need the identical value: the composition spends the
 * attempt in its own committed transaction before the command, and the module reads the
 * same bucket when it runs without a composition boundary. It is derived from the
 * platform subject, never from a row id: an endpoint UUID is recreated after every
 * rollback, so an id-keyed bucket would hand out a fresh allowance each time and the
 * limit would bound nothing.
 */
export function invitationBucketKey(ports: Pick<PreliminaryPorts, 'ring' | 'environment'>,
  channel: { readonly provider: string; readonly connectionId: string; readonly subject: string }): string | undefined {
  return ringKeys(ports.ring, 'IDEMPOTENCY_HMAC').map((key) => createHmac('sha256', key.material)
    .update(`p07/preliminary/invite-bucket/v1:${ports.environment}:${channel.provider}:` +
      `${channel.connectionId}:${channel.subject}`, 'utf8').digest('hex'))[0];
}

/**
 * The T_quota half of §4 п.3, for the composition.
 *
 * It is exported for exactly the reason `spendMatchQuota` is: the counter must be
 * committed BEFORE the command transaction opens, so the attempt is charged even when
 * that transaction rolls back. The composition calls it in its own transaction and
 * then passes `quotaBoundary: 'COMPOSITION'`.
 */
export async function spendPreliminaryIssueQuota(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly sessionId: string; readonly cityId: string; readonly key: string;
}): Promise<boolean> {
  const formScopes = ringKeys(ports.ring, 'IDEMPOTENCY_HMAC').map((key) => 'F:' +
    createHmac('sha256', key.material).update(`p07/preliminary/form-scope/v1:${ports.environment}:${input.sessionId}`).digest('hex'));
  const [actorScope] = formScopes;
  if (actorScope === undefined) { return deny('NOT_READY'); }
  const previous = await findPreliminaryOperation(client, { operation: 'CREATE', actorScope: formScopes, key: input.key });
  if (previous) { return true; }
  if (!await spendBucket(client, { type: 'ISSUE_SOURCE', key: `${input.cityId}:${actorScope}`,
    previousKeys: formScopes.map((scope) => `${input.cityId}:${scope}`),
    limit: ports.limits.issueSource })) { return false; }
  if (!await spendBucket(client, { type: 'ISSUE_GLOBAL', key: 'F',
    limit: ports.limits.issueGlobal })) { return false; }
  return true;
}

export async function isPhoneBindRecorded(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly invitationId: string; readonly token: string;
  readonly channel: Pick<P07ChannelContext, 'connectionId' | 'subject'>; readonly key: string;
}): Promise<boolean> {
  const probe = await invitationById(client, input.invitationId);
  if (!probe || !invitationTokenMatches(ports.ring, probe, input.token)) { return false; }
  const { rows: [ep] } = await client.query<{ id: string }>(
    'SELECT id FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2',
    [input.channel.connectionId, input.channel.subject]);
  if (!ep) { return false; }
  const { rows } = await client.query(
    `SELECT 1 FROM foundation.request_events
      WHERE request_id=$1 AND command='BindPhoneRequestEndpoint' AND actor_type='C'
        AND actor_channel_endpoint_id=$2 AND idempotency_key=$3`,
    [probe.request_id, ep.id, input.key]);
  return rows.length > 0;
}

export async function spendInvitationQuota(client: PoolClient, _ports: PreliminaryPorts, input: {
  readonly type: 'INVITE_ISSUE' | 'INVITE_REDEEM'; readonly key: string; readonly limit: number | null;
}): Promise<boolean> {
  return await spendBucket(client, { type: input.type, key: input.key, limit: input.limit });
}

/* -------------------------------------------------------------------------- */
/* Create (А1.2)                                                               */
/* -------------------------------------------------------------------------- */

export interface CreatePreliminaryInput {
  readonly key: string;
  /** The F session that owns the draft; the service has already locked it. */
  readonly sessionId: string;
  readonly sessionRecheck: () => Promise<Date>;
  readonly draft: PreliminaryDraft;
  readonly publicationIds?: readonly string[];
  readonly quotaCharged?: boolean;
}

const DRAFT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Inspect only the legal reference before opening the rest of the draft DTO. */
function preliminaryConsent(input: unknown): PreliminaryDraft['consent'] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) { return deny('INVALID_REQUEST'); }
  const consent: unknown = Object.getOwnPropertyDescriptor(input, 'consent')?.value;
  if (typeof consent !== 'object' || consent === null || Array.isArray(consent)
    || Reflect.ownKeys(consent).length !== 2) { return deny('INVALID_REQUEST'); }
  const evidenceId: unknown = Object.getOwnPropertyDescriptor(consent, 'evidenceId')?.value;
  const documentVersionId: unknown = Object.getOwnPropertyDescriptor(consent, 'documentVersionId')?.value;
  if (typeof evidenceId !== 'string' || typeof documentVersionId !== 'string'
    || !DRAFT_UUID.test(evidenceId) || !DRAFT_UUID.test(documentVersionId)) { return deny('INVALID_REQUEST'); }
  return { evidenceId: evidenceId.toLowerCase(), documentVersionId: documentVersionId.toLowerCase() };
}

/**
 * D69: the dedicated personal-data scan of an А1.2 draft.
 *
 * The P05 `rejectPersonalFields` is deliberately NOT reused: it also forbids
 * `address`, which a repair draft legitimately carries, so borrowing it would either
 * weaken P05 or reject a lawful draft. This scan therefore has its own narrow list —
 * name, phone and any `contact`-shaped key — and it walks the WHOLE tree, because a
 * phone number nested under `appliance.meta.owner` is the same leak as a top-level one.
 *
 * It runs BEFORE the draft is sealed, so a rejected field never reaches the cipher.
 */
const CONTACT_FIELD_KEYS: ReadonlySet<string> = new Set([
  'name', 'firstname', 'lastname', 'surname', 'patronymic', 'middlename', 'fullname',
  'phone', 'phonenumber', 'mobile', 'msisdn', 'contact', 'contactinfo', 'contactdata',
  'email', 'customer', 'clientname',
]);

function rejectContactFields(value: unknown, depth = 0): void {
  if (depth > 8) { return deny('INVALID_REQUEST'); }
  if (Array.isArray(value)) {
    for (const entry of value) { rejectContactFields(entry, depth + 1); }
    return;
  }
  if (typeof value !== 'object' || value === null) { return; }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') { continue; }
    // Normalise before comparing: `Phone Number` and `phone_number` are the same leak.
    if (CONTACT_FIELD_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/gu, ''))) {
      return deny('UNPROCESSABLE');
    }
    rejectContactFields(Object.getOwnPropertyDescriptor(value, key)?.value, depth + 1);
  }
}

function decodePreliminaryDraft(input: PreliminaryDraft, consent: PreliminaryDraft['consent']): PreliminaryDraft {
  try {
    // D69 first: the scan sees the raw body, so a field the decoder would ignore is
    // still refused rather than silently dropped.
    rejectContactFields(input);
    // The closed P07 form delegates to the existing address, appliance, fault and
    // visit-window decoders. Contact fields are rejected even inside those objects.
    const form = decodeP07ChannelForm({ ...input, consent: { documentVersionId: consent.documentVersionId,
      evidenceRef: consent.evidenceId } });
    const { consent: { evidenceRef, documentVersionId }, ...decoded } = form;
    return { ...decoded, preferredWindows: decoded.preferredWindows ?? [],
      consent: { evidenceId: evidenceRef, documentVersionId } };
  } catch (error) {
    if (error instanceof P05DecodeError) { return deny(error.kind === 'SEMANTIC' ? 'UNPROCESSABLE' : 'INVALID_REQUEST'); }
    throw error;
  }
}

export function preliminaryPublicationIds(input: unknown): readonly string[] {
  if (input === undefined) { return []; }
  if (!Array.isArray(input) || input.length > 16) { return deny('INVALID_REQUEST'); }
  const ids = [...input as unknown[]].map((id) =>
    typeof id === 'string' && DRAFT_UUID.test(id) ? id.toLowerCase() : deny('INVALID_REQUEST'));
  if (new Set(ids).size !== ids.length) { return deny('INVALID_REQUEST'); }
  return ids;
}

/**
 * §3 — Create.
 *
 * The draft is saved, the code is issued and the F session is recorded as its owner in
 * ONE transaction: the code is never shown before the row exists, and a failure leaves
 * neither a draft nor a code. The draft carries no name and no phone; the consent act
 * it names is the F one, re-read here.
 */
export async function createPreliminary(client: PoolClient, ports: PreliminaryPorts,
  input: CreatePreliminaryInput): Promise<{ preliminaryId: string; code: string; expiresAt: string;
    version: number; replayed: boolean }> {
  const now = await input.sessionRecheck();
  const city = await cityOfSession(client, input.sessionId);
  const evidence = preliminaryConsent(input.draft);
  const documentVersionId = await ports.consentDocumentVersion(client);
  if (evidence.documentVersionId !== documentVersionId) { return deny('CONSENT_REQUIRED'); }
  await lockPreliminaryCodes(client, 'issue');
  const consent = await lockLiveFormConsent(client, { sessionId: input.sessionId,
    documentVersionId, evidenceRef: evidence.evidenceId });
  if (!consent) { return deny('CONSENT_REQUIRED'); }
  const draft = decodePreliminaryDraft(input.draft, evidence);
  const publicationIds = preliminaryPublicationIds(input.publicationIds);
  // The permanent journal and throttle buckets do not carry the F anchor. Recompute
  // accepted aliases to find replays and a current quota window through rotation.
  const formScopes = ringKeys(ports.ring, 'IDEMPOTENCY_HMAC').map((key) => 'F:' +
    createHmac('sha256', key.material).update(`p07/preliminary/form-scope/v1:${ports.environment}:${input.sessionId}`).digest('hex'));
  const [actorScope] = formScopes;
  if (actorScope === undefined) { return deny('NOT_READY'); }
  // The canonical intent covers EVERY caller-controlled field of the draft, so the same
  // key with a different draft is a reused key rather than a silent overwrite.
  const intent: PreliminaryJournalInput = { preliminaryId: null, operation: 'CREATE',
    actorScope, actorId: actorScope, key: input.key,
    body: publicationIds.length === 0 ? { draft } : { draft, publicationIds },
    outcome: 'CREATED' };
  const previous = await findPreliminaryOperation(client, { operation: 'CREATE', actorScope: formScopes, key: input.key });
  if (previous) {
    requireSameIntent(ports.ring, previous, intent);
    const replay = await preliminaryRow(client, previous.preliminary_id ?? '');
    if (!replay) { return deny('NOT_READY'); }
    await input.sessionRecheck();
    // The plaintext code is not recoverable and must not be: a replay answers identity,
    // version and the CODE window (not the draft retention, which is a different fact).
    const { rows: [code] } = await client.query<{ expires_at: Date }>(
      `SELECT expires_at FROM foundation.intake_call_codes
       WHERE preliminary_id=$1`, [replay.id]);
    if (!code) { return deny('NOT_READY'); }
    return { preliminaryId: replay.id, code: '', expiresAt: code.expires_at.toISOString(),
      version: replay.version, replayed: true };
  }

  if (input.quotaCharged !== true) {
    if (!await spendBucket(client, { type: 'ISSUE_SOURCE', key: `${city.cityId}:${actorScope}`,
      previousKeys: formScopes.map((scope) => `${city.cityId}:${scope}`),
      limit: ports.limits.issueSource })) { return deny('QUOTA'); }
    if (!await spendBucket(client, { type: 'ISSUE_GLOBAL', key: 'F',
      limit: ports.limits.issueGlobal })) { return deny('QUOTA'); }
  }

  const source = await resolveDraftSource(client, ports, city);
  let fileDeadline: number | undefined;
  if (publicationIds.length > 0) {
    if (ports.captureDraftFiles === undefined) { return deny('NOT_READY'); }
    fileDeadline = await ports.captureDraftFiles(client, { sessionId: input.sessionId,
      consentEvidenceId: consent.id, consentDocumentVersionId: consent.document_version_id, fileIds: publicationIds });
  }
  const preliminaryId = randomUUID();
  const purgeAfter = new Date(now.getTime() + ports.draftTtlMs);
  await client.query(`INSERT INTO foundation.intake_preliminary_requests
      (id,city_id,city_version_id,source_entry_id,source_version_id,purge_after)
    VALUES ($1,$2,$3,$4,$5,$6)`,
  [preliminaryId, city.cityId, city.cityVersionId, source.entryId, source.versionId, purgeAfter]);
  const sealed = sealPreliminaryDraft(ports.ring,
    { preliminaryId, cityId: city.cityId, environment: ports.environment }, draft);
  await client.query(`INSERT INTO foundation.intake_preliminary_payloads
      (preliminary_id,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,format_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [preliminaryId, sealed.keyId, sealed.wrappedDek, sealed.nonce, sealed.ciphertext, sealed.authTag,
    sealed.aadContext, sealed.formatVersion]);
  await client.query(`INSERT INTO foundation.intake_preliminary_contexts
      (preliminary_id,session_id,consent_id,consent_document_version_id,publication_ids)
    VALUES ($1,$2,$3,$4,$5::uuid[])`,
  [preliminaryId, input.sessionId, consent.id, consent.document_version_id, publicationIds]);
  const { rows: [context] } = await client.query<{ present: boolean }>(
    'SELECT true AS present FROM foundation.intake_preliminary_contexts WHERE preliminary_id=$1',
  [preliminaryId]);
  if (!context) { return deny('CONSENT_REQUIRED'); }

  const issued = await issueUniqueCode(client, ports, preliminaryId);
  if (!issued) { return deny('QUOTA'); }
  await recordPreliminaryOperation(client, ports.ring, { ...intent, preliminaryId }, { preliminaryId: null });
  await enqueuePreliminaryQueueNotification(client, city.cityId, preliminaryId);
  await input.sessionRecheck();
  if (fileDeadline !== undefined && (await dbClock(client)).getTime() >= fileDeadline) { return deny('NOT_FOUND'); }
  return { preliminaryId, code: issued.code, expiresAt: issued.expiresAt.toISOString(), version: 1,
    replayed: false };
}

/**
 * Serialize cross-key reservations and retry if the index still reserves a digest
 * whose code expired but has yet to reach its terminal state.
 */
const CODE_ATTEMPTS = 8;

/**
 * The code fence: EXCLUSIVE for issuance, SHARED for lookup.
 *
 * It is taken AFTER the draft's F anchor on every path and BEFORE the consent document,
 * which is the one order that lets a rotation see every accepted key without deadlocking
 * (MUST 6): Create holds the F anchor, then the fence; Match and Redeem lock the same
 * anchor first, so the fence is never the outer lock of one path and the inner lock of
 * another.
 */
async function lockPreliminaryCodes(client: PoolClient, operation: 'issue' | 'match'): Promise<void> {
  await client.query(operation === 'issue'
    ? "SELECT pg_catalog.pg_advisory_xact_lock(705024,hashtext('p07:preliminary-codes'))"
    : "SELECT pg_catalog.pg_advisory_xact_lock_shared(705024,hashtext('p07:preliminary-codes'))");
}

async function issueUniqueCode(client: PoolClient,
  ports: PreliminaryPorts, preliminaryId: string): Promise<{ code: string; expiresAt: Date } | undefined> {
  const acceptedKeys = ringKeys(ports.ring, 'PRELIMINARY_CODE_HMAC');
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const candidate = issuePreliminaryCode(ports.ring);
    const digests = acceptedKeys.map((key) => codeDigestFor(ports.ring, key.keyId, candidate.code));
    const { rows: [taken] } = await client.query<{ present: boolean }>(
      `SELECT true AS present FROM foundation.intake_call_codes
       WHERE state='ISSUED' AND expires_at > clock_timestamp()
         AND (code_key_id,code_hash) IN (SELECT * FROM unnest($1::text[],$2::bytea[]))`,
    [acceptedKeys.map((key) => key.keyId), digests]);
    if (taken) { continue; }
    const now = await dbClock(client);
    const expiresAt = new Date(now.getTime() + ports.codeTtlMs);
    const inserted = await client.query(`INSERT INTO foundation.intake_call_codes
        (id,preliminary_id,code_hash,code_key_id,issued_at,expires_at,state)
      VALUES ($1,$2,$3,$4,$5,$6,'ISSUED')
      ON CONFLICT (code_hash) WHERE state='ISSUED' DO NOTHING`,
    [randomUUID(), preliminaryId, candidate.digest, candidate.keyId, now, expiresAt]);
    if (inserted.rowCount === 1) { return { code: candidate.code, expiresAt }; }
  }
  return undefined;
}

interface CityOfSession {
  readonly cityId: string; readonly cityVersionId: string;
}

interface DraftSource {
  readonly entryId: string; readonly versionId: string;
}

/**
 * The city of a draft: the F anchor's intake city and its immutable version.
 *
 * Never from a body, so a draft cannot name another city's queue.
 */
async function cityOfSession(client: PoolClient, sessionId: string): Promise<CityOfSession> {
  const { rows: [session] } = await client.query<{ intake_city_id: string; intake_city_version_id: string }>(
    `SELECT intake_city_id,intake_city_version_id FROM foundation.request_sessions
     WHERE id=$1 AND expires_at > clock_timestamp() FOR UPDATE`, [sessionId]);
  if (!session) { return deny('NOT_FOUND'); }
  return { cityId: session.intake_city_id, cityVersionId: session.intake_city_version_id };
}

/**
 * The published `REQUEST_SOURCE` label a draft is created under (§3).
 *
 * The composition supplies it from the reviewed catalogue of THIS city; this module
 * never guesses. The port exists because "the first label in the table" is an accident
 * of collation, not a decision: on a pristine installation it would pick a CHANNEL_*
 * root and record a phone draft as a messenger one.
 */
async function resolveDraftSource(client: PoolClient, ports: PreliminaryPorts,
  city: CityOfSession): Promise<DraftSource> {
  const port = ports.draftSource;
  if (!port) { return deny('NOT_READY'); }
  const source = await port(client, city);
  const { rows: [live] } = await client.query<{ present: boolean }>(`SELECT true AS present
    FROM foundation.reference_entries e
    JOIN foundation.reference_entry_versions v ON v.id=e.current_version_id
    WHERE e.id=$1 AND e.type='REQUEST_SOURCE' AND e.archived_at IS NULL
      AND v.id=$2 AND v.valid_from <= clock_timestamp()
      AND (v.valid_until IS NULL OR v.valid_until > clock_timestamp())`,
  [source.entryId, source.versionId]);
  if (!live) { return deny('CONFLICT'); }
  return source;
}

/**
 * The LIVE F consent act of the draft.
 *
 * It must be the exact act the caller named as its evidence, of the current document
 * version, for request processing, given by this very session, and not superseded. Any
 * other row is not a basis, so the draft is refused rather than sealed.
 *
 * The lock is taken on the DOCUMENT, exactly as the canonical form path does: the
 * runtime has column-level SELECT on `consent_records` and no UPDATE privilege, so a
 * `FOR UPDATE` on the act itself would be a privilege escalation dressed as a fence.
 */
async function lockLiveFormConsent(client: PoolClient, input: { readonly sessionId: string;
  readonly documentVersionId: string; readonly evidenceRef: string }): Promise<{ id: string;
  document_version_id: string } | undefined> {
  const { rows: [document] } = await client.query<{ document_id: string }>(`SELECT d.id AS document_id
    FROM foundation.legal_documents d
    WHERE d.current_version_id=$1 AND d.purpose='REQUEST_PROCESSING' AND d.kind='CONSENT_FORM'`,
  [input.documentVersionId]);
  if (!document) { return undefined; }
  await lockConsent(client, { id: '', document_id: document.document_id,
    document_version_id: input.documentVersionId });
  const consent = await readConsent(client, { sessionId: input.sessionId,
    documentId: document.document_id, evidenceId: input.evidenceRef,
    documentVersionId: input.documentVersionId });
  // `current` is the document's current version and `granted` the absence of a
  // successor: both must hold, and both are re-read under the document lock.
  if (!consent?.current || !consent.granted) { return undefined; }
  return { id: consent.id, document_version_id: consent.document_version_id };
}

interface PreliminaryRow {
  readonly id: string; readonly city_id: string; readonly version: number;
  readonly city_version_id: string; readonly source_entry_id: string; readonly source_version_id: string;
  readonly state: PreliminaryState; readonly created_at: Date; readonly purge_after: Date;
  readonly request_id: string | null;
}

const PRELIMINARY_COLUMNS = 'id,city_id,city_version_id,source_entry_id,source_version_id,version,state,created_at,purge_after,request_id';

async function preliminaryRow(client: PoolClient, id: string,
  lock = false): Promise<PreliminaryRow | undefined> {
  const { rows: [row] } = await client.query<PreliminaryRow>(
    `SELECT ${PRELIMINARY_COLUMNS} FROM foundation.intake_preliminary_requests WHERE id=$1${lock
      ? ' FOR UPDATE' : ''}`, [id]);
  return row;
}

/* -------------------------------------------------------------------------- */
/* List (А1.2)                                                                 */
/* -------------------------------------------------------------------------- */

export const PRELIMINARY_QUEUE_LIMIT = 100;

/* -------------------------------------------------------------------------- */
/* Queue cursor (§3)                                                           */
/* -------------------------------------------------------------------------- */

const CURSOR_NAMESPACE = 'p07-preliminary-queue-v1';
const CURSOR_SEPARATOR = '~';
/** `to_char` emits microseconds and an explicit `Z`, so the cast back is unambiguous. */
const CURSOR_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;
const CURSOR_DIGEST = /^[a-f0-9]{32}$/u;

export interface PreliminaryQueuePosition {
  readonly createdAt: string;
  readonly preliminaryId: string;
}

/** Everything that changes the set of rows a cursor may resume in. */
export interface PreliminaryQueueScope {
  readonly cityId: string;
  readonly limit: number;
}

/**
 * The digest that binds a cursor to ONE queue.
 *
 * The cursor is opaque to the client and is not a signature: it is compared with a
 * value recomputed from the CURRENT scope, so a forged or reused cursor cannot widen
 * it — it simply fails to match and the caller is told to start over. The city is the
 * whole authorization of this queue, and the page size is part of the scope because a
 * different size resumes at a position of a different page.
 */
function queueScopeDigest(scope: PreliminaryQueueScope): string {
  const hash = createHash('sha256');
  for (const part of [CURSOR_NAMESPACE, scope.cityId.toLowerCase(), String(scope.limit)]) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex').slice(0, 32);
}

/**
 * Parse a cursor and check its scope BEFORE any SQL runs.
 *
 * A malformed cursor, or one issued for another city or page size, is a client error
 * (`INVALID_REQUEST`), never an empty page and never a database cast error.
 */
export function readPreliminaryCursor(cursor: string, scope: PreliminaryQueueScope): PreliminaryQueuePosition {
  const parts = cursor.split(CURSOR_SEPARATOR);
  if (parts.length !== 3) { return deny('INVALID_REQUEST'); }
  const [createdAt, preliminaryId, digest] = parts;
  if (createdAt === undefined || preliminaryId === undefined || digest === undefined) {
    return deny('INVALID_REQUEST');
  }
  if (!CURSOR_INSTANT.test(createdAt) || !DRAFT_UUID.test(preliminaryId)
    || !CURSOR_DIGEST.test(digest) || digest !== queueScopeDigest(scope)) {
    return deny('INVALID_REQUEST');
  }
  return { createdAt, preliminaryId: preliminaryId.toLowerCase() };
}

export function writePreliminaryCursor(position: PreliminaryQueuePosition, scope: PreliminaryQueueScope): string {
  return [position.createdAt, position.preliminaryId, queueScopeDigest(scope)].join(CURSOR_SEPARATOR);
}

/**
 * §3 — List: the city queue.
 *
 * Every OPEN draft of the city, oldest first, as the MINIMAL projection the contract
 * names: `preliminaryId`, `cityId`, `createdAt`, `state`, `version`, `purgeAfter`. No
 * code, no name, no phone, no address, no draft and no attachments. `version` is the
 * strong validator the cancel and the conversion take as `If-Match`, so it has to be
 * here; `purgeAfter` is the retention the manager sees, which is NOT the code window.
 *
 * The order is `(created_at, id)` and the cursor resumes after that exact pair, so a
 * page is stable while new drafts arrive. The cursor also carries the digest of the
 * queue scope, so a cursor of another city or page size is refused instead of
 * silently resuming at a position that means something else.
 */
export async function listPreliminary(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly cityId: string; readonly limit: number; readonly cursor?: string;
}): Promise<{ readonly items: readonly PreliminaryQueueItem[]; readonly nextCursor: string | undefined }> {
  const limit = Math.max(1, Math.min(input.limit, PRELIMINARY_QUEUE_LIMIT));
  const scope: PreliminaryQueueScope = { cityId: input.cityId, limit };
  const cursor = input.cursor === undefined ? undefined : readPreliminaryCursor(input.cursor, scope);
  const payloadKeys = ringKeys(ports.ring, 'PAYLOAD_KEK').map((key) => key.keyId);
  const { rows } = await client.query<{ id: string; city_id: string; version: number;
    created_at: Date; cursor_at: string; purge_after: Date }>(`SELECT id,city_id,version,created_at,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,purge_after
    FROM foundation.intake_preliminary_requests p
    WHERE city_id=$1 AND state='OPEN' AND purge_after > clock_timestamp()
      AND EXISTS (SELECT FROM foundation.intake_call_codes c
        WHERE c.preliminary_id=p.id AND c.state='ISSUED' AND c.expires_at > clock_timestamp())
      AND EXISTS (SELECT FROM foundation.intake_preliminary_payloads y
        WHERE y.preliminary_id=p.id AND y.key_id=ANY($3::varchar[]))
      ${cursor === undefined ? '' : 'AND (created_at,id) > ($4::timestamptz,$5::uuid)'}
    ORDER BY created_at, id LIMIT $2`, cursor === undefined
    ? [input.cityId, limit + 1, payloadKeys]
    : [input.cityId, limit + 1, payloadKeys, cursor.createdAt, cursor.preliminaryId]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => Object.freeze({ preliminaryId: row.id, cityId: row.city_id,
      createdAt: row.created_at.toISOString(), state: 'OPEN' as const, version: row.version,
      purgeAfter: row.purge_after.toISOString() })),
    // The cursor keeps the DB's MICROSECOND precision. A millisecond ISO string would
    // make the next page repeat every row of the same millisecond.
    nextCursor: rows.length > limit && last
      ? writePreliminaryCursor({ createdAt: last.cursor_at, preliminaryId: last.id }, scope) : undefined,
  };
}

/* -------------------------------------------------------------------------- */
/* Match (А1.2)                                                                */
/* -------------------------------------------------------------------------- */

export interface MatchInput {
  readonly staffId: string;
  /** The AUTHORIZED CRM city of the attempt; the draft's city is checked separately. */
  readonly cityId: string;
  readonly code: string;
}

/**
 * §3 — Match: disclose one draft by a live code.
 *
 * The caller has committed T_quota and holds the authorized city/policy fences in
 * T_match. A neutral miss is a value so its audit can commit. The caller publishes
 * the result only after T_match commits.
 */
export async function matchPreliminary(client: PoolClient, ports: PreliminaryPorts,
  input: MatchInput): Promise<PreliminaryMatch | undefined> {
  const cityId = input.cityId.toLowerCase();
  const projection = isWellFormedCode(input.code)
    ? await matchProjection(client, ports, { ...input, cityId }) : undefined;
  await auditMatch(client, { id: randomUUID(), staffId: input.staffId, cityId,
    preliminaryId: projection?.preliminaryId ?? null, outcome: projection ? 'FOUND' : 'NOT_FOUND' });
  return projection;
}

/**
 * The digests of the presented code under EVERY key the ring still accepts.
 *
 * This is what makes a rotation safe: an old code keeps verifying under the old key
 * id, a new one under the new, and one index probe per key replaces one HMAC per open
 * draft. The accepted set is read here, not once at composition time, so a key that
 * was retired a second ago is already excluded (§3).
 */
function presentedCodeDigests(ports: PreliminaryPorts, code: string): {
  readonly keyIds: string[]; readonly digests: Buffer[];
} {
  const keyIds: string[] = [];
  const digests: Buffer[] = [];
  for (const key of ringKeys(ports.ring, 'PRELIMINARY_CODE_HMAC')) {
    const digest = codeDigestFor(ports.ring, key.keyId, code);
    if (digest) { keyIds.push(key.keyId); digests.push(digest); }
  }
  return { keyIds, digests };
}

interface CodeHint {
  readonly preliminary_id: string;
  readonly session_id: string;
}

/**
 * The F anchor a presented code belongs to, found WITHOUT the code fence.
 *
 * This is a HINT, never a permission. `CreatePreliminary` runs with the service's F
 * row lock already held and only then takes the EXCLUSIVE code fence, so a Match that
 * took the shared fence first and the F anchor second would close the cycle
 * F → codes / codes → F (MUST 6). The hint lets Match lock the anchor in the SAME
 * order; every disclosure decision is re-made below under the shared fence.
 *
 * The hint still honours the two rotation facts of §3: every accepted key is probed,
 * and an expired row is excluded by the DB clock, never by the application's.
 */
async function codeAnchorHint(client: PoolClient, ports: PreliminaryPorts,
  input: MatchInput): Promise<CodeHint | undefined> {
  const { keyIds, digests } = presentedCodeDigests(ports, input.code);
  if (keyIds.length === 0) { return deny('NOT_READY'); }
  const { rows } = await client.query<CodeHint>(`SELECT c.preliminary_id,x.session_id
    FROM foundation.intake_call_codes c
    JOIN foundation.intake_preliminary_requests p ON p.id=c.preliminary_id
    JOIN foundation.intake_preliminary_contexts x ON x.preliminary_id=p.id
    WHERE c.state='ISSUED' AND c.expires_at > clock_timestamp()
      AND p.state='OPEN' AND p.purge_after > clock_timestamp() AND p.city_id=$3
      AND (c.code_key_id,c.code_hash) IN (SELECT * FROM unnest($1::text[],$2::bytea[]))
    LIMIT 2`, [keyIds, digests, input.cityId]);
  // Two matching rows are the ambiguity the authoritative lookup refuses; never pick
  // one of them just to have an anchor to lock.
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * Take the F anchor of a draft before its rows.
 *
 * The service holds it on the Create path, and `lockLiveDraftConsent` verifies its
 * liveness under the same lock; here the lock is only taken EARLY so Match and Redeem
 * walk F → draft → code exactly like Create and cannot deadlock against it (MUST 6).
 */
async function lockDraftAnchor(client: PoolClient, sessionId: string): Promise<boolean> {
  const { rows: [row] } = await client.query<{ present: boolean }>(
    'SELECT true AS present FROM foundation.request_sessions WHERE id=$1 FOR UPDATE', [sessionId]);
  return row?.present === true;
}

/** The F session that owns a draft; its context row is immutable while the draft is OPEN. */
async function draftAnchorSession(client: PoolClient, preliminaryId: string): Promise<string | undefined> {
  const { rows: [row] } = await client.query<{ session_id: string }>(
    'SELECT session_id FROM foundation.intake_preliminary_contexts WHERE preliminary_id=$1', [preliminaryId]);
  return row?.session_id;
}

async function matchProjection(client: PoolClient, ports: PreliminaryPorts,
  input: MatchInput): Promise<PreliminaryMatch | undefined> {
  // MUST 6: the F anchor comes BEFORE the shared code fence, because Create holds it
  // first. The unlocked lookup that names the anchor is a hint; the candidate, its
  // city and its code are all re-read under the fence below.
  const hint = await codeAnchorHint(client, ports, input);
  if (!hint) { return undefined; }
  if (!await lockDraftAnchor(client, hint.session_id)) { return undefined; }
  await lockPreliminaryCodes(client, 'match');
  const { keyIds, digests } = presentedCodeDigests(ports, input.code);
  if (keyIds.length === 0) { return deny('NOT_READY'); }
  const { rows: [candidate, duplicate] } = await client.query<{ preliminary_id: string; city_id: string }>(
    `SELECT c.preliminary_id,p.city_id
    FROM foundation.intake_call_codes c JOIN foundation.intake_preliminary_requests p ON p.id=c.preliminary_id
    WHERE c.state='ISSUED' AND c.expires_at > clock_timestamp()
      AND p.state='OPEN' AND p.purge_after > clock_timestamp()
      AND (c.code_key_id,c.code_hash) IN (SELECT * FROM unnest($1::text[],$2::bytea[]))
    LIMIT 2`,
  [keyIds, digests]);
  // An older issuer could have reserved the same plaintext under two keys. Refuse
  // the ambiguity even when one of the drafts belongs to another city.
  if (!candidate || duplicate || candidate.city_id !== input.cityId
    || candidate.preliminary_id !== hint.preliminary_id) { return undefined; }
  const draft = await preliminaryRow(client, candidate.preliminary_id, true);
  if (!draft || draft.state !== 'OPEN' || draft.city_id !== input.cityId) { return undefined; }
  const code = await lockedIssuedCode(client, draft.id);
  const context = await lockLiveDraftConsent(client, draft.id);
  if (!code || !context || !codeMatches(ports.ring, code, input.code)
    || !await withinDraftWindow(client, draft, code)) { return undefined; }
  const opened = await readPreliminaryPayload(client, ports, draft);
  if (!opened) { return undefined; }
  const serviceNumber = await ports.serviceNumber(client, draft.city_id);
  // §3: the F deadline is judged at T0, after EVERY wait — including the ones inside
  // the composition ports above. The earlier checks saw an anchor that may have
  // expired while this transaction queued for a lock or a port.
  if (!await withinDraftWindow(client, draft, code)
    || !await anchorLive(client, context.session_id)) { return undefined; }
  return { preliminaryId: draft.id, cityId: draft.city_id, draft: opened, version: draft.version,
    serviceNumber };
}

async function readPreliminaryPayload(client: PoolClient, ports: PreliminaryPorts,
  draft: PreliminaryRow): Promise<PreliminaryDraft | undefined> {
  const { rows: [payload] } = await client.query<{ key_id: string; wrapped_dek: Buffer;
    nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer; aad_context: string;
    format_version: number }>(`SELECT key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,
      format_version FROM foundation.intake_preliminary_payloads WHERE preliminary_id=$1`,
  [draft.id]);
  if (!payload) { return undefined; }
  try {
    return openPreliminaryDraft(ports.ring, { preliminaryId: draft.id, cityId: draft.city_id,
      environment: ports.environment }, { keyId: payload.key_id, wrappedDek: payload.wrapped_dek,
      nonce: payload.nonce, ciphertext: payload.ciphertext, authTag: payload.auth_tag,
      aadContext: payload.aad_context, formatVersion: payload.format_version });
  } catch (error) {
    if (error instanceof PreliminaryEnvelopeError && (error.code === 'UNKNOWN_KEY' || error.code === 'MISSING_KEY')) {
      return undefined;
    }
    throw error;
  }
}

interface IssuedCode {
  readonly id: string;
  readonly code_key_id: string;
  readonly code_hash: Buffer;
  readonly expires_at: Date;
}

async function lockedIssuedCode(client: PoolClient, preliminaryId: string): Promise<IssuedCode | undefined> {
  const { rows: [code] } = await client.query<IssuedCode>(`SELECT id,code_key_id,code_hash,expires_at
    FROM foundation.intake_call_codes WHERE preliminary_id=$1 AND state='ISSUED' FOR UPDATE`, [preliminaryId]);
  return code;
}

/**
 * The two deadlines of a draft — the code window and the retention — judged at ONE
 * explicit instant, so a caller that already holds a final T0 can ask again after its
 * last wait instead of sampling a second clock of its own.
 */
function withinDraftWindowAt(at: Date, row: PreliminaryRow, code: IssuedCode): boolean {
  return at < row.purge_after && at < code.expires_at;
}

async function withinDraftWindow(client: PoolClient, row: PreliminaryRow, code: IssuedCode): Promise<boolean> {
  return withinDraftWindowAt(await dbClock(client), row, code);
}

/**
 * The live deadline of an F anchor, sampled at the CALL.
 *
 * It is a separate read on purpose: the anchor's `expires_at` is an instant, not a
 * flag, so every gate that must be judged at T0 asks again after its last wait instead
 * of trusting a verdict taken before a lock or a composition port.
 */
async function anchorLive(client: PoolClient, sessionId: string): Promise<boolean> {
  const now = await dbClock(client);
  const { rows: [anchor] } = await client.query<{ revoked_at: Date | null; expires_at: Date }>(
    'SELECT revoked_at,expires_at FROM foundation.request_sessions WHERE id=$1', [sessionId]);
  return anchor !== undefined && anchor.revoked_at === null && anchor.expires_at.getTime() > now.getTime();
}

/** Re-read the exact F act after taking the document lock shared with consent writers. */
async function lockLiveDraftConsent(client: PoolClient, preliminaryId: string): Promise<
  { readonly session_id: string; readonly publication_ids: readonly string[] } | undefined> {
  const { rows: [context] } = await client.query<{ session_id: string; consent_id: string;
    document_id: string; consent_document_version_id: string; publication_ids: string[] }>(
    `SELECT x.session_id,x.consent_id,c.document_id,x.consent_document_version_id,x.publication_ids
    FROM foundation.intake_preliminary_contexts x JOIN foundation.consent_records c ON c.id=x.consent_id
    WHERE x.preliminary_id=$1 AND c.session_id=x.session_id`, [preliminaryId]);
  if (!context) { return undefined; }
  // Attachment transfer and legal mutations acquire the F anchor before the document.
  const { rows: [anchor] } = await client.query<{ revoked_at: Date | null; expires_at: Date }>(
    `SELECT revoked_at,expires_at FROM foundation.request_sessions WHERE id=$1 FOR UPDATE`,
  [context.session_id]);
  if (!anchor) { return undefined; }
  // The F basis itself must still be live: a revoked or expired anchor is not a
  // basis for disclosure, and `readConsent` alone checks only the act and the
  // document. This first read only avoids waiting for a fence on a dead anchor.
  const now = await dbClock(client);
  if (anchor.revoked_at !== null || anchor.expires_at.getTime() <= now.getTime()) { return undefined; }
  if (!await lockConsent(client, { id: context.consent_id, document_id: context.document_id,
    document_version_id: context.consent_document_version_id }, 'shared')) { return undefined; }
  const consent = await readConsent(client, { sessionId: context.session_id, documentId: context.document_id,
    evidenceId: context.consent_id, documentVersionId: context.consent_document_version_id });
  if (!consent?.current || !consent.granted) { return undefined; }
  // MUST 6: the deadline is judged AGAIN after the document wait. An anchor that
  // expired while this transaction queued for the legal fence is not a basis, and the
  // clock sampled before that wait cannot see it.
  return await anchorLive(client, context.session_id) ? context : undefined;
}

async function auditMatch(client: PoolClient, input: { readonly id: string; readonly staffId: string;
  readonly cityId: string; readonly preliminaryId: string | null;
  readonly outcome: 'FOUND' | 'NOT_FOUND' }): Promise<void> {
  await client.query(`INSERT INTO foundation.intake_preliminary_match_attempts
      (id,staff_id,city_id,preliminary_id,outcome) VALUES ($1,$2,$3,$4,$5)`,
  [input.id, input.staffId, input.cityId, input.preliminaryId, input.outcome]);
}

/* -------------------------------------------------------------------------- */
/* Cancel (А1.2)                                                               */
/* -------------------------------------------------------------------------- */

export const PRELIMINARY_CANCEL_REASONS = [
  'CLIENT_DECLINED', 'DUPLICATE', 'UNREACHABLE', 'OUT_OF_SCOPE', 'SPAM', 'OTHER',
] as const;
export type PreliminaryCancelReason = (typeof PRELIMINARY_CANCEL_REASONS)[number];
const PRELIMINARY_CANCEL_REASON_SET: ReadonlySet<string> = new Set(PRELIMINARY_CANCEL_REASONS);

export function isPreliminaryCancelReason(value: unknown): value is PreliminaryCancelReason {
  return typeof value === 'string' && PRELIMINARY_CANCEL_REASON_SET.has(value);
}

/**
 * §3 — Cancel. Only an OPEN draft, only by a manager of its city, and the aggregate
 * receipt is written because the draft has no `request_id`.
 */
export async function cancelPreliminary(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly preliminaryId: string; readonly staffId: string; readonly key: string;
  readonly reason: string; readonly ifMatch: number;
}): Promise<{ preliminaryId: string; state: PreliminaryState; version: number; replayed: boolean }> {
  if (!isPreliminaryCancelReason(input.reason)) { return deny('INVALID_REQUEST'); }
  const actorScope = `STAFF:${input.staffId}`;
  const preliminaryId = input.preliminaryId.toLowerCase();
  const intent: PreliminaryJournalInput = { preliminaryId, operation: 'CANCEL',
    actorScope, actorId: input.staffId, key: input.key, body: { reason: input.reason, ifMatch: input.ifMatch },
    outcome: 'CANCELLED' };
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock(705024,hashtext($1))',
    [canonicalJson([actorScope, intent.operation, input.key.toLowerCase()])]);
  const previous = await findPreliminaryOperation(client, { operation: 'CANCEL', actorScope, key: input.key });
  if (previous) {
    requireSameIntent(ports.ring, previous, intent);
    const replay = await preliminaryRow(client, preliminaryId);
    if (!replay) { return deny('NOT_FOUND'); }
    return { preliminaryId: replay.id, state: replay.state, version: replay.version, replayed: true };
  }
  const row = await preliminaryRow(client, preliminaryId, true);
  if (!row) { return deny('NOT_FOUND'); }
  if (row.version !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
  if (row.state !== 'OPEN') { return deny('CONFLICT'); }
  const updated = await client.query(`UPDATE foundation.intake_preliminary_requests
    SET state='CANCELLED',cancelled_at=clock_timestamp(),cancelled_reason=$2
    WHERE id=$1 AND state='OPEN'`, [row.id, input.reason]);
  if (updated.rowCount !== 1) { return deny('CONFLICT'); }
  // The code of a cancelled draft dies with it: it can never convert anything.
  await client.query(`UPDATE foundation.intake_call_codes SET state='CANCELLED'
    WHERE preliminary_id=$1 AND state='ISSUED'`, [row.id]);
  await recordPreliminaryOperation(client, ports.ring, intent);
  const next = await preliminaryRow(client, row.id);
  return { preliminaryId: row.id, state: next?.state ?? 'CANCELLED', version: next?.version ?? 0,
    replayed: false };
}

/* -------------------------------------------------------------------------- */
/* Redeem (А1.2 → request)                                                     */
/* -------------------------------------------------------------------------- */

export interface RedeemInput {
  readonly preliminaryId: string;
  readonly code: string;
  readonly staffId: string;
  readonly cityId: string;
  readonly key: string;
  readonly ifMatch: number;
  /** The request fields the manager reviewed; the draft supplies the rest. */
  readonly contact: { readonly name: string; readonly phone: string };
  readonly source: 'PHONE';
  /** Validated manager edits and evidence selectors supplied by the composition. */
  readonly commandIntent?: Readonly<Record<string, unknown>>;
}

/**
 * §3 — the conversion, in ONE transaction.
 *
 * The manager's code is re-verified, the draft and its code are locked, the STAFF
 * request is created through the ordinary P05 writer (so every existing invariant of a
 * manual intake still applies), the conversion edge is written and the code is spent
 * conditionally. A second redemption of the same code finds it CONSUMED and refuses.
 */
export async function redeemPreliminary(client: PoolClient, ports: PreliminaryPorts,
  input: RedeemInput, write: ConvertedRequestWriter,
  finalize?: () => Promise<Date | undefined>): Promise<PreliminaryConversion> {
  const actorScope = `STAFF:${input.staffId}`;
  const cityId = input.cityId.toLowerCase();
  const preliminaryId = input.preliminaryId.toLowerCase();
  // The intent covers every caller-controlled field EXCEPT the request the conversion
  // will create: that id does not exist when the intent is formed. The journal row is
  // still written with it, so the fingerprint is taken over the SAME null-intent shape
  // in both directions — otherwise every replay would look like a different intent and
  // be refused as a reused key.
  const intent: PreliminaryJournalInput = { preliminaryId, operation: 'REDEEM',
    actorScope, actorId: input.staffId, key: input.key,
    body: { cityId, code: normalizeCode(input.code), source: input.source, contact: input.contact,
      ifMatch: input.ifMatch, manager: input.commandIntent ?? null },
    outcome: 'CONSUMED' };
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))',
    [`p07:redeem:${actorScope}:${input.key.toLowerCase()}`]);
  const previous = await findPreliminaryOperation(client, { operation: 'REDEEM', actorScope, key: input.key });
  if (previous) {
    requireSameIntent(ports.ring, previous, intent);
    if (!previous.request_id) { return deny('NOT_READY'); }
    const converted = await requestRow(client, previous.request_id, false);
    if (!converted) { return deny('NOT_READY'); }
    if (converted.city_id !== cityId) { return deny('NOT_FOUND'); }
    const { rows: [edge] } = await client.query<{ event_id: string }>(
      `SELECT event_id FROM foundation.intake_preliminary_conversions
       WHERE preliminary_id=$1 AND request_id=$2 AND staff_id=$3`,
    [preliminaryId, converted.id, input.staffId]);
    if (!edge) { return deny('NOT_READY'); }
    if (!converted.current_contact_revision_id) { return deny('NOT_READY'); }
    const receipt = await checkedReceipt(client, converted, edge.event_id);
    return { preliminaryId, requestId: receipt.request_id,
      publicNumber: receipt.public_number, status: receipt.status, version: receipt.version,
      eventId: receipt.event_id,
      contactRevisionId: converted.current_contact_revision_id,
      commandEtag: requestRepresentation('STAFF', converted, true).etag,
      replayed: true };
  }
  if (!isWellFormedCode(input.code)) { return deny('NOT_FOUND'); }

  // MUST 6: the draft's F anchor is taken BEFORE the draft row. Create and Match hold
  // the anchor first, so `lockLiveDraftConsent` alone would invert the order here and
  // deadlock against a concurrent Create of the same F session.
  const ownerSessionId = await draftAnchorSession(client, preliminaryId);
  if (!ownerSessionId || !await lockDraftAnchor(client, ownerSessionId)) { return deny('NOT_FOUND'); }
  const row = await preliminaryRow(client, preliminaryId, true);
  if (!row || row.city_id !== cityId || row.state !== 'OPEN') { return deny('NOT_FOUND'); }
  const code = await lockedIssuedCode(client, row.id);
  if (!code || !codeMatches(ports.ring, code, input.code)) { return deny('NOT_FOUND'); }

  const context = await lockLiveDraftConsent(client, row.id);
  if (!context || !await withinDraftWindow(client, row, code)) { return deny('NOT_FOUND'); }
  if (row.version !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
  if (context.publication_ids.length > 0 && ports.transferDraftFiles === undefined) { return deny('NOT_READY'); }
  const draft = await readPreliminaryPayload(client, ports, row);
  if (!draft) { return deny('NOT_FOUND'); }
  await auditMatch(client, { id: randomUUID(), staffId: input.staffId, cityId,
    preliminaryId: row.id, outcome: 'FOUND' });

  const receipt = await write(client, { draft, contact: input.contact, cityId: row.city_id,
    basis: { cityVersionId: row.city_version_id, sourceEntryId: row.source_entry_id,
      sourceVersionId: row.source_version_id },
    sessionId: context.session_id, staffId: input.staffId, key: input.key,
    extraDetails: { p07_03: 'PRELIMINARY_CONVERSION', preliminaryId: row.id } });
  const request = await requestRow(client, receipt.requestId, true);
  if (!request?.current_contact_revision_id) { return deny('NOT_READY'); }
  await recordInitialPhoneAttestation(client, { requestId: request.id, eventId: receipt.eventId,
    contactRevisionId: request.current_contact_revision_id, staffId: input.staffId });

  const consumed = await client.query(`WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS at)
    UPDATE foundation.intake_call_codes c
    SET state='CONSUMED',consumed_at=decision.at,consumed_by_request_id=$2,consumed_by_staff_id=$3
    FROM decision
    WHERE c.id=$1 AND c.state='ISSUED' AND decision.at < c.expires_at AND decision.at < $4`,
  [code.id, receipt.requestId, input.staffId, row.purge_after]);
  if (consumed.rowCount !== 1) { return deny('NOT_FOUND'); }
  const closed = await client.query(`UPDATE foundation.intake_preliminary_requests
    SET state='CONSUMED',consumed_at=clock_timestamp(),request_id=$2
    WHERE id=$1 AND state='OPEN'`, [row.id, receipt.requestId]);
  if (closed.rowCount !== 1) { return deny('CONFLICT'); }
  await client.query(`INSERT INTO foundation.intake_preliminary_conversions
      (preliminary_id,request_id,owner_session_id,event_id,staff_id)
    VALUES ($1,$2,$3,$4,$5)`,
  [row.id, receipt.requestId, context.session_id, receipt.eventId, input.staffId]);
  // §3 «Файлы»: the READY publications the F draft fixed are moved onto the request
  // through the SECOND edge of `request_files`, after the conversion edge exists (the
  // guard and the composite FK both read it). A publication that is no longer READY, no
  // longer belongs to the draft's session or was deleted refuses the WHOLE conversion,
  // so a transfer is never partial.
  const fileDeadline = context.publication_ids.length > 0
    ? await ports.transferDraftFiles?.(client, { preliminaryId: row.id, requestId: receipt.requestId,
      ownerSessionId: context.session_id })
    : undefined;
  // The row records the request the conversion produced; the FINGERPRINT stays the
  // one of the intent, which cannot name a request that did not exist yet.
  await recordPreliminaryOperation(client, ports.ring, { ...intent, requestId: receipt.requestId }, { requestId: null });
  const decidedAt = await finalize?.();
  // MUST 6: ONE final T0 after EVERY wait — the request writer, the file transfer, the
  // caller's own finalize and any port inside them. The deadlines are judged by this
  // clock, not by the one the early check sampled: a code or a draft that expired while
  // the conversion was being written must not produce a request. The deny rolls the
  // whole transaction back, so no effect of the conversion survives.
  const finalT0 = await dbClock(client);
  if (fileDeadline !== undefined && (decidedAt ?? finalT0).getTime() >= fileDeadline) {
    return deny('NOT_FOUND');
  }
  if (!withinDraftWindowAt(finalT0, row, code)) { return deny('NOT_FOUND'); }
  // MUST 6: the F deadline is judged at the FINAL T0 — after the request writer, the
  // file transfer and the caller's own finalize — not at the moment the draft was
  // opened. An anchor that expired during those waits cannot produce a conversion.
  if (!await anchorLive(client, context.session_id)) { return deny('NOT_FOUND'); }
  return { preliminaryId: row.id, requestId: receipt.requestId,
    publicNumber: receipt.publicNumber, status: receipt.status,
    version: receipt.version, eventId: receipt.eventId,
    contactRevisionId: request.current_contact_revision_id,
    commandEtag: requestRepresentation('STAFF', request, true).etag,
    replayed: false };
}

/**
 * The STAFF request of a converted draft.
 *
 * The caller supplies the writer, because the request aggregate has exactly ONE writer
 * (`RequestIntake.submitStaffInTransaction`) and this module must not become a second
 * one. What the module owns is the part that is specific to a conversion: the sealed
 * draft, the contact the manager entered and the `p07_03` marker that later proves the
 * phone intake without a new command name.
 */
export type ConvertedRequestWriter = (client: PoolClient, input: {
  readonly draft: PreliminaryDraft;
  readonly contact: { readonly name: string; readonly phone: string };
  readonly cityId: string;
  readonly basis?: { readonly cityVersionId: string; readonly sourceEntryId: string;
    readonly sourceVersionId: string };
  readonly sessionId: string;
  readonly staffId: string;
  readonly key: string;
  readonly extraDetails: Readonly<Record<string, string>>;
}) => Promise<EffectReceipt>;

/* -------------------------------------------------------------------------- */
/* А3 — the phone request and its invitation                                   */
/* -------------------------------------------------------------------------- */

/**
 * §4 — CreatePhoneIntake.
 *
 * A STAFF `CreateRepair` in `NEW` with a PHONE preference, the one GIVEN phone
 * permission of P05, a `MANUAL_INTAKE` evidence row and — new in this slice — the
 * `p07_03: PHONE_INTAKE` marker in the event details and a
 * `MANAGER_ENTERED_UNVERIFIED` attestation on the created revision.
 *
 * The marker is what lets the later `ConfirmPhoneCallback` and the guard tell a phone
 * intake apart from a legacy manual repair without inventing a second command name:
 * `CreateRepair` is already executable for `F`/`STAFF`/`C`, and the difference is the
 * marker plus the presence or absence of the attestation (§4).
 */
export async function createPhoneIntake(client: PoolClient, input: { readonly staffId: string },
  write: (extraDetails: Readonly<Record<string, string>>) => Promise<{
    receipt: EffectReceipt; replayed: boolean;
  }>): Promise<EffectReceipt & { contactRevisionId: string; commandEtag: string; replayed: boolean }> {
  const { receipt, replayed } = await write({ p07_03: PHONE_INTAKE_MARKER });
  const request = await requestRow(client, receipt.requestId, !replayed);
  if (!request?.current_contact_revision_id) { return deny('NOT_READY'); }
  if (!replayed) {
    if (await readContactMode(client, request) !== 'PHONE') { return deny('CONFLICT'); }
    await recordInitialPhoneAttestation(client, { requestId: request.id, eventId: receipt.eventId,
      contactRevisionId: request.current_contact_revision_id, staffId: input.staffId });
  }
  return {
    ...receipt,
    contactRevisionId: request.current_contact_revision_id,
    commandEtag: requestRepresentation('STAFF', request, true).etag,
    replayed,
  };
}

export async function recordInitialPhoneAttestation(client: PoolClient, input: {
  readonly requestId: string; readonly eventId: string; readonly contactRevisionId: string;
  readonly staffId: string;
}): Promise<void> {
  await client.query(`INSERT INTO foundation.request_contact_attestations
      (id,request_id,contact_revision_id,state,source,event_id,staff_id)
    VALUES ($1,$2,$3,'MANAGER_ENTERED_UNVERIFIED','STAFF',$4,$5)`,
  [randomUUID(), input.requestId, input.contactRevisionId, input.eventId, input.staffId]);
}

/* -------------------------------------------------------------------------- */
/* А3 — the invitation and its binding                                         */
/* -------------------------------------------------------------------------- */

const INVITATION_TOKEN_BYTES = 32;

export function mintInvitationToken(): string {
  return randomBytes(INVITATION_TOKEN_BYTES).toString('base64url');
}

/** A phone invitation is a DIFFERENT namespace from a web link and from a code. */
export function invitationTokenHash(ring: KeyringConfig, token: string): { keyId: string; digest: Buffer } {
  const key = activeKey(ring, 'IDEMPOTENCY_HMAC');
  return { keyId: key.keyId, digest: createHmac('sha256', key.material)
    .update(Buffer.from(`p07/phone-link/v1:${token}`, 'utf8')).digest() };
}

export function invitationTokenMatches(ring: KeyringConfig, stored: { readonly token_key_id: string;
  readonly token_hash: Buffer }, token: string): boolean {
  let expected: Buffer;
  try {
    expected = createHmac('sha256', keyById(ring, 'IDEMPOTENCY_HMAC', stored.token_key_id).material)
      .update(Buffer.from(`p07/phone-link/v1:${token}`, 'utf8')).digest();
  } catch { return false; }
  return expected.length === stored.token_hash.length && timingSafeEqual(expected, stored.token_hash);
}

/**
 * `AC-P1-2` (§4.2 of `P07-MAX-CONTRACT`): resolve a SINGLE phone-invitation token.
 *
 * The deep link (`phone_<token>`) carries only the opaque token, so the invitation is
 * found by trying every accepted `IDEMPOTENCY_HMAC` key against
 * `request_phone_link_challenges.token_hash`; a miss is the same neutral `NOT_FOUND` a
 * missing invitation gets. `ifMatch` is the CURRENT `C` representation of the target
 * request — exactly the value `bindPhoneEndpoint` checks — so the adapter can hand the
 * holder straight to the binding form without a second lookup.
 */
export async function resolvePhoneLinkByToken(client: PoolClient, ring: KeyringConfig,
  token: string): Promise<{ readonly invitationId: string; readonly ifMatch: string }> {
  if (token.length === 0) { return deny('NOT_FOUND'); }
  for (const key of ringKeys(ring, 'IDEMPOTENCY_HMAC')) {
    const digest = createHmac('sha256', key.material)
      .update(Buffer.from(`p07/phone-link/v1:${token}`, 'utf8')).digest();
    const { rows: [row] } = await client.query<{ id: string; request_id: string }>(
      `SELECT id, request_id FROM foundation.request_phone_link_challenges WHERE token_hash=$1`, [digest]);
    if (!row) { continue; }
    const request = await requestRow(client, row.request_id, false);
    if (!request) { continue; }
    return { invitationId: row.id, ifMatch: requestRepresentation('C', request, true).etag };
  }
  return deny('NOT_FOUND');
}

/**
 * Stores the `A3_BIND` waiting context (the resolved invitation plus the sealed
 * `P07ChannelProof`) in `foundation.channel_intake_builder_states`. Returns `false` on a
 * pre-`044` database where the table does not exist.
 */
export async function savePendingPhoneBindingState(client: PoolClient, input: {
  readonly context: P07ChannelContext;
  readonly envelope: PendingIntakeEnvelope;
  readonly expiresAt: string;
  readonly draftId?: string | null;
}): Promise<boolean> {
  return await savePendingIntakeState(client, { ...input, stepCode: 'A3_BIND' });
}

interface StaffPhoneTarget {
  readonly requestId: string;
  readonly contactRevisionId: string;
  readonly staffId: string;
  readonly key: string;
  readonly ifMatch: string;
}

async function lockStaffPhoneTarget(client: PoolClient, input: StaffPhoneTarget): Promise<RequestRow> {
  const request = await requestRow(client, input.requestId, true);
  if (!request) { return deny('NOT_FOUND'); }
  if (request.current_contact_revision_id !== input.contactRevisionId) {
    return deny('PRECONDITION_FAILED');
  }
  if (await readContactMode(client, request) !== 'PHONE') { return deny('CONFLICT'); }
  return request;
}

function requireStaffPhoneMatch(request: RequestRow, ifMatch: string): void {
  if (requestRepresentation('STAFF', request, true).etag !== ifMatch) {
    deny('PRECONDITION_FAILED');
  }
}

async function requirePhoneWorkflow(client: PoolClient, ports: PreliminaryPorts, request: RequestRow) {
  const workflow = await ports.workflow(client, request.intake_policy_revision_id);
  const decision = decide({ workflowVersion: workflow, command: 'ConfirmPhoneCallback', actor: 'S',
    status: request.status, type: request.type });
  if (decision.decision !== 'EXECUTABLE') { deny('CONFLICT'); }
}

function requireCallRef(callRef: string): void {
  if (callRef.trim().length === 0 || callRef.length > 160) { deny('NOT_READY'); }
}

async function lockInvitationCommandKey(client: PoolClient, input: PreliminaryJournalInput): Promise<void> {
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock(705024,hashtext($1))',
    [canonicalJson([input.actorScope, input.operation, input.key])]);
}

/**
 * §4 — IssuePhoneLink.
 *
 * Only after a real conversation and only for the CURRENT revision of a PHONE request
 * of the manager's city: the staff principal and the conversation reference are
 * journaled, the previous open invitation of the same request is revoked, and the new
 * token is stored as a keyed digest. A replay returns the same safe answer without the
 * raw token.
 */
export async function issuePhoneLink(client: PoolClient, ports: PreliminaryPorts,
  input: StaffPhoneTarget & { readonly callRef: string }): Promise<PhoneInvitation> {
  requireCallRef(input.callRef);
  const request = await lockStaffPhoneTarget(client, input);
  const actorScope = `STAFF:${input.staffId}`;
  const intent: PreliminaryJournalInput = { preliminaryId: null, requestId: input.requestId,
    operation: 'ISSUE_INVITATION', actorScope, actorId: input.staffId, key: input.key,
    body: { callRef: input.callRef, contactRevisionId: input.contactRevisionId, ifMatch: input.ifMatch },
    outcome: 'ISSUED' };
  await lockInvitationCommandKey(client, intent);
  const previous = await findPreliminaryOperation(client, intent);
  if (previous) {
    requireSameIntent(ports.ring, previous, intent);
    const row = previous.invitation_id && await invitationById(client, previous.invitation_id);
    if (!row || row.request_id !== request.id || row.contact_revision_id !== input.contactRevisionId) {
      return deny('NOT_READY');
    }
    return { invitationId: row.id, requestId: request.id, state: 'ISSUED',
      token: '', expiresAt: row.expires_at.toISOString() };
  }
  requireStaffPhoneMatch(request, input.ifMatch);
  await requirePhoneWorkflow(client, ports, request);
  const { rows: existingOrigin } = await client.query(
    'SELECT 1 FROM foundation.request_channel_origins WHERE request_id=$1', [request.id]);
  if (existingOrigin.length > 0) { return deny('LINK_ALREADY_USED'); }
  // §4 п.3: issuance has its own bucket, so a busy queue of phone requests cannot be
  // starved by, or starve, the code-issuance and matching budgets. The attempt is spent
  // in T_quota, so a rollback of this command cannot hand it back.
  if (!await spendInvitation(client, ports, { type: 'INVITE_ISSUE', key: input.staffId.toLowerCase(),
    limit: ports.limits.invitationIssue })) { return deny('QUOTA'); }
  const now = await dbClock(client);
  const expiresAt = new Date(now.getTime() + ports.invitationTtlMs);
  const token = mintInvitationToken();
  const { keyId, digest } = invitationTokenHash(ports.ring, token);
  const invitationId = randomUUID();
  await client.query(`UPDATE foundation.request_phone_link_challenges
    SET state=CASE WHEN expires_at <= $2 THEN 'EXPIRED' ELSE 'REVOKED' END
    WHERE request_id=$1 AND state='ISSUED'`, [request.id, now]);
  await client.query(`INSERT INTO foundation.request_phone_link_challenges
      (id,request_id,contact_revision_id,staff_id,call_ref,token_hash,token_key_id,issued_at,
       expires_at,state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'ISSUED')`,
  [invitationId, request.id, input.contactRevisionId, input.staffId, input.callRef,
    digest, keyId, now, expiresAt]);
  await recordPreliminaryOperation(client, ports.ring, { ...intent, invitationId });
  return { invitationId, requestId: request.id, state: 'ISSUED', token, expiresAt: expiresAt.toISOString() };
}

/**
 * §4 — BindPhoneRequestEndpoint (D73).
 *
 * The invitation is verified BEFORE any state is examined, exactly like the web link:
 * a foreign or missing token is one `NOT_FOUND`, and the platform answer carries no
 * state at all.
 *
 * The WAITS follow §5.1.2 / P07-02 §3.6 — connection → number → endpoint → the identity
 * decision (period, binding) → target request → challenge. The request is deliberately
 * not the first lock: it is the aggregate every other command of the slice touches, so
 * taking it first would close a cycle against the resolver.
 *
 * A replay is found AFTER the live C authorization and BEFORE any fresh If-Match/TTL
 * check, is scoped to the ENDPOINT (two accounts of one connection are two principals)
 * and returns the ORIGINAL receipt — but only while the EXACT access of the original
 * chain is still in force (§4 п.7).
 *
 * EVERY unavailable or contradictory invitation context answers the same neutral
 * `NOT_FOUND`, before the precondition and before any distinguishable identity verdict.
 * This includes a suspended, unavailable or contradictory connection, a disabled
 * endpoint, a foreign binding, a different number and stale or contradictory proof.
 * `lockBindingConnection` and `requireBindingProof` deliberately fold their internal
 * `CHANNEL_NOT_READY` / proof failures into `NOT_FOUND`; deployment diagnostics belong
 * in operator-side logs, never in the response to the token holder. The invitation token
 * itself is verified before consent/confirmation errors are returned, so a missing or
 * foreign invitation cannot be distinguished by omitting those fields.
 *
 * The invitation deadline is judged TWICE, both times as the same neutral `NOT_FOUND`:
 * early, under the row lock of the invitation and BEFORE the precondition and the legal
 * fence, and again at the FINAL boundary — after those waits — immediately before the
 * consumption it authorises, and that same instant dates `consumed_at`. The early
 * verdict is what keeps an invitation that expired on the clock but is still `ISSUED`
 * from answering `412` or `CONSENT_REQUIRED`; the final one covers a deadline that
 * passes during the waits.
 *
 * On success the SAME transaction produces the whole chain the deferred guard demands
 * of a C effect (§4 п.5): channel consent (D74) → proof consumed for THIS request →
 * `same → same` version bump → event/receipt/audit/outbox → invitation consumed by that
 * very event → origin → CLIENT_CONFIRMED attestation. The proof is the one the P07-02
 * resolver recorded in this very call, so the origin, the attestation and the consumed
 * invitation all name ONE proof row.
 *
 * The admitted number must be the contact number of the current revision, so a token
 * issued for one phone cannot bind another one.
 */
export interface BindPhoneInput {
  readonly invitationId: string;
  readonly token: string;
  readonly channel: P07ChannelContext;
  readonly proof: P07ChannelProof;
  readonly key: string;
  readonly acceptedTerms: boolean;
  readonly consentEvidenceRef: string;
  /**
   * The document VERSION whose text the customer actually accepted, as presented by the
   * trusted action (like А1's `ClaimInput`). The server compares it with the live version
   * under the legal fence and refuses when they differ: pairing the act with whatever
   * revision is current would record acceptance of a text nobody saw (§4 п.5, D74).
   */
  readonly consentDocumentVersionId?: string;
  readonly ifMatch: string;
}

export async function bindPhoneEndpoint(client: PoolClient, ports: PreliminaryPorts,
  input: BindPhoneInput): Promise<{ requestId: string; version: number; status: RequestStatus;
    eventId: string; publicNumber: string; replayed: boolean }> {
  // The token is verified before any consent or invitation-state refusal: without it,
  // both a foreign ID and a missing ID have exactly the same NOT_FOUND answer.
  const probe = await invitationById(client, input.invitationId);
  if (!probe || !invitationTokenMatches(ports.ring, probe, input.token)) { return deny('NOT_FOUND'); }
  if (!input.acceptedTerms) { return deny('LINK_CONFIRMATION_REQUIRED'); }
  const presentedVersion = input.consentDocumentVersionId?.toLowerCase();
  // Fail closed: an acceptance that does not name the text it accepted is not evidence.
  if (presentedVersion === undefined) { return deny('CONSENT_REQUIRED'); }

  // The global order of §5.1.2 / P07-02 §3.6: connection → number → endpoint, then the
  // identity decision (period/binding), and only after it the target request and its
  // challenge. The request is never the first lock of this command.
  const connection = await lockBindingConnection(client, input.channel);
  // The proof is verified HERE, outside `decideBinding`, so its own refusals have to be
  // neutralised by the same rule the resolver applies: see `requireBindingProof`.
  const number = requireBindingProof(ports, input.channel, input.proof);
  await lockNumber(client, number);
  const endpoint = await lockPhoneEndpoint(client, { connectionId: connection.id,
    subject: input.channel.subject });

  // §2.6 / §4 п.7: an endpoint-scoped replay answers the ORIGINAL receipt, after the
  // live authorization above and before any fresh If-Match/TTL check.
  const replay = await replayBinding(client, ports, { requestId: probe.request_id,
    invitationId: probe.id, endpointId: endpoint.id, key: input.key, ifMatch: input.ifMatch,
    consentEvidenceRef: input.consentEvidenceRef, consentDocumentVersionId: presentedVersion });
  if (replay !== undefined) { return replay; }

  // A first presentation of this invitation spends its own bucket (§4 п.3), keyed by
  // the PRESENTING ACCOUNT: the attempt belongs to the caller, not to the invitation.
  // The key must be stable ACROSS transactions, so it is derived from the platform
  // subject — an endpoint ROW id would be a fresh UUID after every rollback, and each
  // new id would start an untouched bucket, making the limit unenforceable.
  const presentingKey = invitationBucketKey(ports, input.channel);
  if (presentingKey === undefined) { return deny('NOT_READY'); }
  // It is spent in T_quota, so a refusal below cannot refund the attempt.
  if (!await spendInvitation(client, ports, { type: 'INVITE_REDEEM', key: presentingKey,
    limit: ports.limits.invitationRedeem })) { return deny('QUOTA'); }

  // §4 п.6: the P07-02 decision in THIS transaction. It takes the period and binding
  // locks, so the target request below never precedes the identity it depends on.
  const decision = await decideBinding(client, ports, {
    context: { provider: connection.provider, connectionId: connection.id,
      subject: input.channel.subject,
      // The CHANNEL namespace, never the envelope one: `requireProof` has already
      // digested the number under `input.channel.environment`, and this verdict must be
      // made in that same namespace or a lawful binding would contradict itself.
      environment: ports.channelEnvironment },
    proof: { ...input.proof, number: number.e164 } });
  // D75/D76: CREATED, EXISTING, CONTINUED and ISOLATED with a live binding are all
  // legitimate first contacts; only a missing identity or binding is a refusal.
  if (!decision?.result.identityId || !decision.bindingId) { return deny('NOT_FOUND'); }

  // §2: the target request, then its challenge. Both are re-read under their locks.
  const request = await requestRow(client, probe.request_id, true);
  if (!request) { return deny('NOT_FOUND'); }
  const invitation = await lockInvitation(client, probe.id);
  if (!invitation || invitation.request_id !== request.id) { return deny('NOT_FOUND'); }
  // An unavailable invitation is ONE neutral answer, and it is decided BEFORE the
  // precondition: a stale If-Match must not tell the caller the token once existed.
  if (invitation.state !== 'ISSUED') { return deny('NOT_FOUND'); }
  // The deadline is judged HERE as well, under this row lock and before the precondition
  // and the legal fence: an invitation that expired on the clock but is still `ISSUED`
  // must not answer `412` or `CONSENT_REQUIRED`, or the form learns that it exists. The
  // final boundary re-judges it, because it can also expire during the waits below.
  const earlyT0 = await dbClock(client);
  if (invitation.expires_at.getTime() <= earlyT0.getTime()) { return deny('NOT_FOUND'); }
  // The invitation names a revision; a contact change since then invalidates it, and
  // the answer is the same neutral one as an unavailable invitation.
  if (request.current_contact_revision_id !== invitation.contact_revision_id) {
    return deny('NOT_FOUND');
  }
  // The proven number must be the phone of the revision the manager invited. A proof of
  // another number is not a different refusal: it is the same unavailable context.
  const admittedNumber = await contactNumberDigest(ports, client, request.id,
    invitation.contact_revision_id);
  if (admittedNumber === undefined || !admittedNumber.equals(number.digest)) {
    return deny('NOT_FOUND');
  }
  const wf = await ports.workflow(client, request.intake_policy_revision_id);
  if (decide({ workflowVersion: wf, command: 'BindPhoneRequestEndpoint', actor: 'C',
    status: request.status, type: request.type }).decision !== 'EXECUTABLE') {
    return deny('NOT_FOUND');
  }
  const proofId = decision.proofId;
  // The stored row is what gets consumed, so the presented snapshot must still BE that
  // row — including the admission window, not only the digest, method and sender. A row
  // that contradicts the snapshot is an unavailable context, not a diagnosable adapter
  // defect: it answers the same neutral `NOT_FOUND` as a missing invitation.
  if (!await presentedProofMatches(client, proofId, { channel: input.channel, proof: input.proof,
    endpointId: endpoint.id, digest: number.digest })) { return deny('NOT_FOUND'); }
  const { rows: existingOrigin } = await client.query(
    'SELECT 1 FROM foundation.request_channel_origins WHERE request_id=$1', [request.id]);
  if (existingOrigin.length > 0) { return deny('NOT_FOUND'); }
  // The request's own ETag must describe the row this command changes (§1). It is
  // checked AFTER the availability context above — never before it — so a 412 cannot
  // confirm that this invitation, revision or number ever matched.
  if (requestRepresentation('C', request, true).etag !== input.ifMatch) {
    return deny('PRECONDITION_FAILED');
  }

  // D74: the binding creates its own channel consent, with the LIVE document version and
  // under the legal fence, so the version compared here cannot move before it is written.
  const legal = await lockLiveConsentDocument(client);
  if (presentedVersion !== legal.documentVersionId) { return deny('CONSENT_REQUIRED'); }
  const consent = await recordChannelConsent(client, { id: randomUUID(), endpointId: endpoint.id,
    documentVersionId: legal.documentVersionId, evidenceRef: input.consentEvidenceRef });
  // 1. Consume the proof for THIS request: one proof, one request.
  const consumedProof = await client.query(`UPDATE foundation.channel_proofs
    SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`,
  [proofId, request.id]);
  if (consumedProof.rowCount !== 1) { return deny('NOT_FOUND'); }
  // 2. C, non-terminal → same: the status does not change, the version does.
  const next = await updateRequestRow(client, request, request.status, request.type,
    { contact: request.current_contact_revision_id, address: request.current_address_revision_id,
      appliance: request.current_appliance_revision_id, preference: request.current_preference_revision_id,
      assessment: request.current_assessment_id });
  // 3. The effect: event, receipt, audit and outbox in the one writer. Its guard is
  //    DEFERRED, so the origin and the attestation that prove it may be written after
  //    this row — and the invitation, which those rows in turn demand, after them.
  const eventId = randomUUID();
  const receipt: EffectReceipt = await writeEffect(client, ports.ring, next,
    { actor: { kind: 'C', id: endpoint.id }, command: 'BindPhoneRequestEndpoint',
      key: input.key, target: null, match: input.ifMatch,
      body: { invitationId: invitation.id,
        consentEvidenceRef: input.consentEvidenceRef.toLowerCase(),
        consentDocumentVersionId: presentedVersion } },
    eventId, randomUUID());
  // 4. The terminal transition of the invitation, bound to that very event. The
  //    deadline is judged a SECOND time at the FINAL T0 — after the legal fence and the
  //    effect writer, immediately before the consumption it authorises, because it can
  //    also pass during those waits — and the consumption is dated by that same instant,
  //    not by a clock read before them. A token that expired meanwhile refuses, and the
  //    deny rolls the whole chain back.
  const consumedAt = await dbClock(client);
  if (invitation.expires_at.getTime() <= consumedAt.getTime()) { return deny('NOT_FOUND'); }
  const consumed = await client.query(`UPDATE foundation.request_phone_link_challenges
    SET state='CONSUMED',consumed_at=$2,consumed_event_id=$3,consumed_endpoint_id=$4,
      consumed_proof_id=$5
    WHERE id=$1 AND state='ISSUED'`,
  [invitation.id, consumedAt, eventId, endpoint.id, proofId]);
  if (consumed.rowCount !== 1) { return deny('CONFLICT'); }
  // 5. The origin of the first binding, naming the event that recorded it. The proof
  //    and the invitation point at the SAME `decision.proofId`, so the guard can see
  //    one chain and not two spellings of it.
  await client.query(`INSERT INTO foundation.request_channel_origins
      (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id,
       created_event_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [request.id, connection.provider, connection.id, endpoint.id,
    decision.result.identityId, proofId, consent.id, decision.bindingId, eventId]);
  // 6. The CLIENT_CONFIRMED attestation of this exact revision, proof and invitation.
  await client.query(`INSERT INTO foundation.request_contact_attestations
      (id,request_id,contact_revision_id,state,source,event_id,invitation_id,proof_id)
    VALUES ($1,$2,$3,'CLIENT_CONFIRMED','CHANNEL',$4,$5,$6)`,
  [randomUUID(), request.id, invitation.contact_revision_id, eventId, invitation.id, proofId]);
  return { requestId: receipt.requestId, version: receipt.version, status: receipt.status,
    eventId: receipt.eventId, publicNumber: receipt.publicNumber, replayed: false };
}

/**
 * The CONNECTION fence of a binding, under the ONE neutral answer of §4 п.7.
 *
 * `lockConnection` refuses a suspended or unknown connection with `CHANNEL_NOT_READY`.
 * On this surface that is a fact about somebody's account, so it becomes the same
 * `NOT_FOUND` as an expired invitation. A row that EXISTS and contradicts the verified
 * context — another provider or environment — is a deployment defect rather than an
 * unavailability, but it is still reached only AFTER the token was verified: keeping a
 * distinct code would tell the token holder something a non-holder cannot learn, which is
 * exactly the oracle §4 п.7 forbids. It is therefore neutralised too; the defect is
 * visible to operators in the logs, not in the customer's answer.
 */
async function lockBindingConnection(client: PoolClient,
  channel: P07ChannelContext): Promise<ChannelConnection> {
  try { return await lockConnection(client, channel); }
  catch (error) {
    if (!(error instanceof RequestFailure) || error.code !== 'CHANNEL_NOT_READY') { throw error; }
    return deny('NOT_FOUND');
  }
}

/**
 * §4 п.7 — the caller's OWN evidence is judged without becoming an oracle.
 *
 * `requireProof` runs outside `decideBinding`, so before this wrapper its refusals left
 * the command raw: the holder of a valid invitation token was told `CHANNEL_PROOF_STALE`
 * while the very same evidence presented with a foreign token answered `NOT_FOUND`, and
 * the two spellings of one refusal made the answer a function of the token. Its verdicts
 * are therefore folded into the single neutral answer of an unavailable context, exactly
 * like the resolver's own verdicts in `decideBinding`.
 *
 * `INVALID_REQUEST` is folded for the same reason: a malformed number presented with a
 * valid token would otherwise be distinguishable from the identical number presented with
 * a foreign one. `CHANNEL_NOT_READY` is folded as well — the keyring case and the
 * contradictory connection row are deployment facts the caller can neither see nor fix,
 * and this path is reached only AFTER the token is verified, so leaving them raw would
 * still tell the token holder something a non-holder cannot learn.
 */
function requireBindingProof(ports: PreliminaryPorts, channel: P07ChannelContext,
  proof: P07ChannelProof): ResolvedNumber {
  try { return requireProof(ports.ring, channel, proof); }
  catch (error) {
    if (error instanceof RequestFailure && (error.code === 'CHANNEL_PROOF_REQUIRED'
      || error.code === 'CHANNEL_PROOF_STALE' || error.code === 'CHANNEL_NOT_READY'
      || error.code === 'INVALID_REQUEST')) {
      return deny('NOT_FOUND');
    }
    throw error;
  }
}

/**
 * §4 п.6 — the P07-02 decision, with its DISTINGUISHABLE refusals made neutral.
 *
 * `decideContinuation` refuses a foreign binding with `IDENTITY_CONFLICT` (409) and a
 * revoked one with `BINDING_REVOKED` (404). Both are correct inside the resolver, but
 * on this path they would let a caller tell "this endpoint belongs to somebody else"
 * from "this invitation is gone" — an oracle over somebody else's binding. The same
 * holds for the two proof verdicts: a contradictory or already spent proof of this
 * endpoint is a fact about the stored context, not about the evidence the caller just
 * presented. Every unavailable context therefore leaves this function as `undefined`,
 * which the caller answers with the same `NOT_FOUND` as an expired invitation.
 */
async function decideBinding(client: PoolClient, ports: PreliminaryPorts,
  claim: { readonly context: P07ChannelContext; readonly proof: P07ChannelProof }):
  Promise<ContinuationState | undefined> {
  try {
    return await decideContinuation(client, {
      ring: ports.ring, keySlots: ports.keySlots, activityPolicy: ports.activityPolicy,
      ...(ports.ownership === undefined ? {} : { ownership: ports.ownership }),
      ...(ports.revocationGate === undefined ? {} : { revocationGate: ports.revocationGate }),
    }, { claim, creatingRequest: false });
  } catch (error) {
    if (error instanceof RequestFailure
      && (error.code === 'IDENTITY_CONFLICT' || error.code === 'BINDING_REVOKED'
        || error.code === 'CHANNEL_PROOF_REQUIRED' || error.code === 'CHANNEL_PROOF_STALE')) {
      return undefined;
    }
    throw error;
  }
}

/**
 * §4 п.5 — the stored proof row must BE the snapshot that was presented.
 *
 * The digest, the method and the sender-link kind are not the whole admission: the
 * resolver stores `issued_at`, `received_at` and `valid_until` from the same verdict,
 * and the deferred guard reads them. Comparing only the three cheap fields would let a
 * snapshot whose admission window differs from the stored row pass as the same proof.
 */
async function presentedProofMatches(client: PoolClient, proofId: string, input: {
  readonly channel: P07ChannelContext; readonly proof: P07ChannelProof;
  readonly endpointId: string; readonly digest: Buffer;
}): Promise<boolean> {
  const { rows: [stored] } = await client.query<{ endpoint_id: string; connection_id: string;
    method: string; sender_link_kind: string; payload_sha256: string; number_digest: Buffer;
    issued_at: Date; received_at: Date; valid_until: Date; state: string; consumed_externally: boolean }>(
    `SELECT cp.endpoint_id,cp.connection_id,cp.method,cp.sender_link_kind,cp.payload_sha256,cp.number_digest,
      cp.issued_at,cp.received_at,cp.valid_until,cp.state,
      EXISTS (SELECT 1 FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id=cp.id) AS consumed_externally
     FROM foundation.channel_proofs cp WHERE cp.id=$1`, [proofId]);
  if (!stored || stored.state !== 'FRESH' || stored.consumed_externally) { return false; }
  const instant = (value: Date): number => value.getTime();
  return stored.endpoint_id === input.endpointId
    && stored.connection_id === input.channel.connectionId
    && stored.method === input.proof.method
    && stored.sender_link_kind === input.proof.senderLink.kind
    && stored.payload_sha256 === input.proof.payloadSha256
    && stored.number_digest.equals(input.digest)
    && instant(stored.issued_at) === Date.parse(input.proof.issuedAt)
    && instant(stored.received_at) === Date.parse(input.proof.admission.receivedAt)
    && instant(stored.valid_until) === Date.parse(input.proof.admission.validUntil);
}

interface BindingReplay {
  readonly requestId: string; readonly version: number; readonly status: RequestStatus;
  readonly eventId: string; readonly publicNumber: string; readonly replayed: true;
}

/**
 * §4 п.7 / §2.6: a replay answers the ORIGINAL receipt, not the current row.
 *
 * The scope is the ENDPOINT, not the connection: two accounts of one connection are
 * different principals, and a connection-scoped journal would hand one of them the
 * other's receipt. The stored receipt was written by `writeEffect` under the same key
 * and the same If-Match, so a changed precondition is a reused key (`IDEMPOTENCY_KEY_
 * REUSED`), never a fresh 412 on a command that already happened.
 *
 * The receipt is a fact, not a permission, so it is answered only while the EXACT
 * access of the original chain is still in force (§4 п.7): the same endpoint, the same
 * identity, the same ACTIVE binding, the same consumed invitation of that very event,
 * the same origin and the current contact revision. "Some ACTIVE binding exists on this
 * endpoint" is NOT that access — it would answer after the binding was revoked and
 * re-created for another identity.
 */
async function replayBinding(client: PoolClient, ports: PreliminaryPorts, input: {
  readonly requestId: string; readonly invitationId: string; readonly endpointId: string;
  readonly key: string; readonly ifMatch: string;
  readonly consentEvidenceRef: string; readonly consentDocumentVersionId: string;
}): Promise<BindingReplay | undefined> {
  const cmd: CommandIdentity = { actor: { kind: 'C', id: input.endpointId },
    command: 'BindPhoneRequestEndpoint', key: input.key, target: null, match: input.ifMatch,
    body: { invitationId: input.invitationId,
      consentEvidenceRef: input.consentEvidenceRef.toLowerCase(),
      consentDocumentVersionId: input.consentDocumentVersionId.toLowerCase() } };
  const previous = await findEvent(client, cmd);
  if (!previous) { return undefined; }
  // Another request's receipt is not this one's, and the chain below is read by the
  // event that wrote it, never by "the latest binding of this endpoint".
  if (previous.request_id !== input.requestId) { return deny('NOT_FOUND'); }
  const { rows: [chain] } = await client.query<{ invitation_id: string; contact_revision_id: string;
    endpoint_id: string; identity_id: string; binding_id: string; binding_state: string;
    binding_identity_id: string }>(`SELECT challenge.id AS invitation_id,
      challenge.contact_revision_id,origin.endpoint_id,origin.identity_id,origin.binding_id,
      binding.state AS binding_state,binding.identity_id AS binding_identity_id
    FROM foundation.request_phone_link_challenges challenge
    JOIN foundation.request_channel_origins origin
      ON origin.request_id=challenge.request_id
     AND origin.proof_id=challenge.consumed_proof_id
     AND origin.endpoint_id=challenge.consumed_endpoint_id
     AND origin.created_event_id=challenge.consumed_event_id
    JOIN foundation.endpoint_bindings binding ON binding.id=origin.binding_id
    WHERE challenge.id=$1 AND challenge.consumed_event_id=$2 AND challenge.request_id=$3`,
  [input.invitationId, previous.id, input.requestId]);
  // A chain that cannot be re-read in full is not the chain that produced the receipt.
  if (!chain) { return deny('NOT_FOUND'); }
  // The endpoint of the replay must be the endpoint of the ORIGINAL chain: a different
  // account of the same connection never receives another account's receipt.
  if (chain.endpoint_id !== input.endpointId) { return deny('NOT_FOUND'); }
  // The access must still be the SAME access: the original binding, still ACTIVE, and
  // still naming the identity the origin was written for.
  if (chain.binding_state !== 'ACTIVE' || chain.binding_identity_id !== chain.identity_id) {
    return deny('NOT_FOUND');
  }
  const request = await requestRow(client, previous.request_id, true);
  if (!request || request.current_contact_revision_id !== chain.contact_revision_id) {
    return deny('NOT_FOUND');
  }
  const receipt = replayReceipt(ports.ring, cmd,
    await checkedReceipt(client, request, previous.id, true));
  return { requestId: receipt.requestId, version: receipt.version, status: receipt.status,
    eventId: receipt.eventId, publicNumber: receipt.publicNumber, replayed: true };
}

interface InvitationRow {
  readonly id: string; readonly request_id: string; readonly contact_revision_id: string;
  readonly token_hash: Buffer; readonly token_key_id: string; readonly expires_at: Date;
  readonly state: string; readonly consumed_endpoint_id: string | null;
  readonly consumed_event_id: string | null;
}

async function invitationById(client: PoolClient, id: string): Promise<InvitationRow | undefined> {
  const { rows: [row] } = await client.query<InvitationRow>(`SELECT id,request_id,
      contact_revision_id,token_hash,token_key_id,expires_at,state,consumed_endpoint_id,
      consumed_event_id
    FROM foundation.request_phone_link_challenges WHERE id=$1`, [id]);
  return row;
}

async function lockInvitation(client: PoolClient, id: string): Promise<InvitationRow | undefined> {
  const { rows: [row] } = await client.query<InvitationRow>(`SELECT id,request_id,contact_revision_id,
      token_hash,token_key_id,expires_at,state,consumed_endpoint_id,consumed_event_id
    FROM foundation.request_phone_link_challenges WHERE id=$1 FOR UPDATE`, [id]);
  return row;
}

/**
 * The number digest of the revision's contact, resolved by the composition.
 *
 * The P05 contact payload lives in its own sealed cell under its own envelope, so this
 * module cannot read it. The port returns the digest of the CURRENT contact revision —
 * the same digest the intake computed when it accepted the phone — and a missing port
 * or a missing digest refuses the binding rather than skipping the comparison.
 */
async function contactNumberDigest(ports: PreliminaryPorts, client: PoolClient,
  requestId: string, revisionId: string): Promise<Buffer | undefined> {
  const port = ports.contactNumberDigest;
  if (!port) { return undefined; }
  return await port(client, { requestId, contactRevisionId: revisionId });
}

async function lockPhoneEndpoint(client: PoolClient, input: {
  readonly connectionId: string; readonly subject: string;
}): Promise<{ id: string }> {
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid,$2::text))',
    [input.connectionId, input.subject]);
  const { rows: [row] } = await client.query<{ id: string; state: string }>(`SELECT id,state
    FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR UPDATE`,
  [input.connectionId, input.subject]);
  if (row) {
    // A disabled account is an unavailable context for the token holder, not a proof
    // defect: it answers the same neutral `NOT_FOUND` as a missing invitation (§4 п.7).
    if (row.state !== 'ACTIVE') { return deny('NOT_FOUND'); }
    return { id: row.id };
  }
  const created = await client.query<{ id: string }>(`INSERT INTO foundation.channel_endpoints
      (id,connection_id,subject,state) VALUES ($1,$2,$3,'ACTIVE') RETURNING id`,
  [randomUUID(), input.connectionId, input.subject]);
  return created.rows[0] ?? deny('CHANNEL_NOT_READY');
}

/** §4 — CancelPhoneLink: the manager withdraws an invitation that was never presented. */
export async function cancelPhoneLink(client: PoolClient, ports: PreliminaryPorts,
  input: StaffPhoneTarget & { readonly invitationId: string }): Promise<{
    invitationId: string; state: 'REVOKED'; expiresAt: string;
  }> {
  const request = await lockStaffPhoneTarget(client, input);
  const actorScope = `STAFF:${input.staffId}`;
  const intent: PreliminaryJournalInput = { preliminaryId: null, requestId: request.id,
    operation: 'CANCEL_INVITATION', actorScope, actorId: input.staffId, key: input.key,
    body: { invitationId: input.invitationId, contactRevisionId: input.contactRevisionId,
      ifMatch: input.ifMatch }, outcome: 'REVOKED' };
  await lockInvitationCommandKey(client, intent);
  const previous = await findPreliminaryOperation(client, intent);
  if (previous) { requireSameIntent(ports.ring, previous, intent); }
  const invitation = await lockInvitation(client, input.invitationId);
  if (!invitation || invitation.request_id !== request.id) { return deny('NOT_FOUND'); }
  if (invitation.contact_revision_id !== input.contactRevisionId) { return deny('PRECONDITION_FAILED'); }
  const response = { invitationId: invitation.id, state: 'REVOKED' as const,
    expiresAt: invitation.expires_at.toISOString() };
  if (previous) {
    if (previous.invitation_id !== invitation.id || invitation.state !== 'REVOKED') {
      return deny('NOT_READY');
    }
    return response;
  }
  requireStaffPhoneMatch(request, input.ifMatch);
  if (invitation.state !== 'ISSUED' || invitation.expires_at <= await dbClock(client)) {
    return deny('CONFLICT');
  }
  await client.query(`UPDATE foundation.request_phone_link_challenges SET state='REVOKED' WHERE id=$1`,
    [invitation.id]);
  await recordPreliminaryOperation(client, ports.ring, { ...intent, invitationId: invitation.id });
  return response;
}

/**
 * §4 — ConfirmPhoneCallback: the manager's attestation of a real conversation.
 *
 * The ordinary P05 receipt and its exact-revision attestation commit together.
 */
export async function confirmPhoneCallback(client: PoolClient, ports: PreliminaryPorts,
  input: StaffPhoneTarget & { readonly callRef: string }): Promise<EffectReceipt & {
    contactRevisionId: string; commandEtag: string; replayed: boolean;
  }> {
  requireCallRef(input.callRef);
  const request = await lockStaffPhoneTarget(client, input);
  const body = { contactRevisionId: input.contactRevisionId, callRef: input.callRef };
  const cmd: CommandIdentity = { actor: { kind: 'STAFF', id: input.staffId },
    command: 'ConfirmPhoneCallback', key: input.key, target: request.id, match: input.ifMatch,
    body };
  await lockStaffCommandKey(client, cmd.actor, cmd.command, cmd.key);
  const previous = await findEvent(client, cmd);
  if (previous) {
    if (previous.request_id !== request.id) { return deny('IDEMPOTENCY_KEY_REUSED'); }
    const receipt = replayReceipt(ports.ring, cmd, await checkedReceipt(client, request, previous.id, true));
    return { ...receipt, contactRevisionId: input.contactRevisionId,
      commandEtag: requestRepresentation('STAFF', request, true).etag, replayed: true };
  }
  // A new key for the same conversation reserves its intent without a second effect.
  const replayIntent: PreliminaryJournalInput = { preliminaryId: null, requestId: request.id,
    operation: 'CONFIRM_CALLBACK', actorScope: `STAFF:${input.staffId}`, actorId: input.staffId,
    key: input.key, body: { ...body, ifMatch: input.ifMatch },
    outcome: 'REPLAYED' };
  const alias = await findPreliminaryOperation(client, replayIntent);
  if (alias) { requireSameIntent(ports.ring, alias, replayIntent); }
  else {
    requireStaffPhoneMatch(request, input.ifMatch);
    await requirePhoneWorkflow(client, ports, request);
  }
  const { rows: [attestation] } = await client.query<{ event_id: string; call_ref: string }>(`
    SELECT event_id,call_ref FROM foundation.request_contact_attestations
    WHERE request_id=$1 AND contact_revision_id=$2 AND state='MANAGER_CONFIRMED_CALLBACK'`,
  [request.id, input.contactRevisionId]);
  if (attestation) {
    if (attestation.call_ref !== input.callRef) { return deny('CONFLICT'); }
    const prior = await checkedReceipt(client, request, attestation.event_id, true);
    if (!alias) { await recordPreliminaryOperation(client, ports.ring, replayIntent); }
    return { eventId: prior.event_id, requestId: prior.request_id, version: prior.version,
      status: prior.status, publicNumber: prior.public_number, applied: true,
      contactRevisionId: input.contactRevisionId,
      commandEtag: requestRepresentation('STAFF', request, true).etag, replayed: true };
  }
  if (alias) { return deny('NOT_READY'); }
  const next = await updateRequestRow(client, request, request.status, request.type,
    { contact: request.current_contact_revision_id, address: request.current_address_revision_id,
      appliance: request.current_appliance_revision_id, preference: request.current_preference_revision_id,
      assessment: request.current_assessment_id });
  const receipt = await writeEffect(client, ports.ring, next, cmd, randomUUID(), randomUUID());
  await client.query(`INSERT INTO foundation.request_contact_attestations
      (id,request_id,contact_revision_id,state,source,event_id,staff_id,call_ref)
    VALUES ($1,$2,$3,'MANAGER_CONFIRMED_CALLBACK','STAFF',$4,$5,$6)`,
  [randomUUID(), request.id, input.contactRevisionId, receipt.eventId, input.staffId, input.callRef]);
  return { ...receipt, contactRevisionId: input.contactRevisionId,
    commandEtag: requestRepresentation('STAFF', next, true).etag, replayed: false };
}

/** A draft-derived address is needed by the request writer; kept here so the port stays narrow. */
export function draftOf(draft: PreliminaryDraft): PreliminaryDraft {
  return draft;
}

/** The `p07_03` marker of a phone intake, as it appears in the event details. */
export const PHONE_INTAKE_MARKER = 'PHONE_INTAKE';

export { updateRequestRow };
