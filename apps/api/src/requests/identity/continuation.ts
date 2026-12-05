/**
 * P07-02a · continuation rules Б1/Б2/Б3/Б4 and the command journal
 * (docs/P07-02-CONTRACT.md §3, §7).
 *
 * The module answers ONE question and writes ONE decision:
 *
 *   "does the platform endpoint that just proved this number continue an existing
 *    history, or does it get a separate one?"
 *
 * Everything it needs is already authenticated by P07-01 before it is called: the
 * trusted `P07ChannelContext`, the `P07ChannelProof` and its admission verdict. This
 * module therefore never derives an identity from a request body, never trusts a
 * caller-supplied threshold and never reports WHY a foreign history was refused.
 *
 * Four rules shape the code, and each one is a defect the contract names explicitly:
 *
 *   1. **One lock order.** connection → number → endpoint → rows (§3.6). Every P07
 *      slice walks it, so a continuation and an intake of the same number serialise
 *      instead of deadlocking in opposite directions. The consent document is a global
 *      external fence and is taken here BEFORE any request row, so no caller can invert
 *      the `document ↔ request` pair on its own.
 *   2. **A reissue is checked BEFORE the open period** (§3.4, D57). After a reissue the
 *      open period belongs to somebody else; reading it first would hand a stranger's
 *      history to the new holder. The signal is the CLOSED period with
 *      `ended_reason='REISSUED'`, not the audit table.
 *   3. **Isolation is not a permission.** An isolated decision creates a NEW identity
 *      with NO ownership period — the number still belongs to the other person — and a
 *      binding that carries no cross-channel basis. The effect guard (032) reads that
 *      decision as the additional ground for creating a request, and nothing else.
 *   4. **A replay is not a permission either.** The journal stores the outcome, but the
 *      replayed answer is only returned after the CURRENT binding is re-checked and the
 *      intent fingerprint matches, so a revoked account cannot read its old answer back
 *      and a reused key with different content is `IDEMPOTENCY_KEY_REUSED` (§3.7).
 *
 * Two entry points, and the difference is the idempotency owner, not the rules:
 *
 *   * `decideContinuation` — the rules only. It writes the decision, the identity, the
 *     binding and the proof row, and returns the state a caller needs. The request
 *     creation path (А2) calls THIS one: А2 keeps its own P07-01 journal and command
 *     key, and the resolver runs inside the request's transaction (§3.7).
 *   * `continueHistory` — the standalone command with its own key and journal, for the
 *     bot's "continue my history" operation.
 *
 * The activity threshold is read from a versioned server setting and never from the
 * caller: `B3` compares `foundation.p07_add_calendar_months(A(I), N)` with the server
 * clock taken AFTER the locks (`T0`), and equality means "stale" (§3.3).
 */
import { randomUUID, createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import type { KeyringConfig } from '../crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../crypto/payload-cipher.js';
import { bindingSuccessorCtes } from './binding-successors.js';
import type { PayloadKeySlots } from '../crypto/payload-key-directory.js';
import { NUMBER_LOCK_SPACE } from './number.js';
import { deny, RequestFailure } from '../intake/errors.js';
import { lockConsent } from '../intake/basis.js';
import { allocateBindingVersion, lockChannelEndpoint, lockConnection, recordProof, requireProof, resolveBinding,
  resolveIdentity, touchChannelEndpoint, touchIdentityActivity } from '../intake/channel.js';
import type { ResolvedNumber } from '../intake/channel.js';
import type {
  RevocationFenceKind,
  RevocationJournalPort,
  RevocationScopeKind,
} from '../../history/revocation/port.js';
import { prepareRevocationFence } from '../../history/revocation/port.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import { recordAuditInTx } from '../../history/access/audit.js';

/* -------------------------------------------------------------------------- */
/* Vocabulary (contract §7)                                                    */
/* -------------------------------------------------------------------------- */

export type ContinuationRule = 'B1' | 'NEW' | 'B2' | 'B3' | 'B4' | 'B31' | 'G3';
export type ContinuationOutcome = 'EXISTING' | 'CREATED' | 'CONTINUED' | 'ISOLATED';
export type ContinuationReason = 'CURRENT_BINDING' | 'NEW_HISTORY' | 'OPEN_REQUEST' | 'WITHIN_THRESHOLD'
  | 'STALE_ACTIVITY' | 'UNKNOWN_ACTIVITY' | 'AMBIGUOUS' | 'CONFLICT' | 'REISSUED'
  | 'PRIOR_ACCOUNT_CONFIRMED' | 'NUMBER_CHANGED';

/** Types of the internal port. Context and proof are attested by P07-01. */
export interface ChannelClaim {
  readonly context: P07ChannelContext;
  readonly proof: P07ChannelProof;
}

export interface ContinueHistoryInput {
  readonly claim: ChannelClaim;
  readonly key: string;
}

export interface ContinueHistoryResult {
  readonly outcome: ContinuationOutcome;
  readonly rule: ContinuationRule;
  readonly reason: ContinuationReason;
  readonly identityId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly replayed: boolean;
}

/**
 * The activity threshold of Б3 (§3.3).
 *
 * `revision` is stored with every decision, so a later change of the setting stays
 * explainable: "this isolation was decided under `default-v1` with 6 months". A caller
 * cannot pass a threshold — the policy is a server fact.
 */
export interface ActivityPolicy {
  readonly months: number;
  readonly revision: string;
}

/**
 * P07-06 §4.5: the policy is read IN the decision's transaction (`channel_policy_current`),
 * so the port receives the client and may be async. A legacy `() => ActivityPolicy` still fits.
 */
export type ActivityPolicyPort = (client: PoolClient) => ActivityPolicy | Promise<ActivityPolicy>;

/** The reviewed default, used when the composition has no configured value. */
export const DEFAULT_ACTIVITY_POLICY: ActivityPolicy = Object.freeze({
  months: 6, revision: 'default-v1',
});

/** The one validation both the composition and the test port go through. */
export function activityPolicyOf(months: number, revision: string): ActivityPolicy {
  if (!Number.isSafeInteger(months) || months < 1 || months > 60) {
    throw new Error('Activity policy threshold must be an integer from 1 to 60 months');
  }
  if (typeof revision !== 'string' || revision.length < 1 || revision.length > 96) {
    throw new Error('Activity policy revision must be 1-96 characters');
  }
  return Object.freeze({ months, revision });
}

/**
 * The lock spaces of the global order (§3.6).
 *
 * The number space is imported from `identity/number.ts` — the same constant the intake
 * path uses — because two constants for one lock is exactly how a serialisation defect
 * appears. The endpoint and command spaces are mirrored by the SQL helper
 * `foundation.p07_endpoint_lock_key` and by `CONTINUATION_COMMAND_LOCK_SPACE`.
 */
export const ENDPOINT_LOCK_SPACE = 734309;
export const CONTINUATION_COMMAND_LOCK_SPACE = 705025;

/** §3.6 step 1: the shared connection lock, then the number, then the endpoint. */
export async function lockContinuationConnection(client: PoolClient,
  context: P07ChannelContext): Promise<{ readonly id: string; readonly provider: 'TG' | 'VK' | 'MAX' }> {
  const connection = await lockConnection(client, context);
  return { id: connection.id, provider: connection.provider };
}

/** §3.6: the number lock, taken AFTER the connection and BEFORE the endpoint. */
export async function lockContinuationNumber(client: PoolClient, number: ResolvedNumber): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($1::bytea))', [number.digest]);
}

/**
 * §3.6: the endpoint lock, by canonical key.
 *
 * Deliberately keyed by (connection, subject) rather than by the endpoint row id: the
 * very first contact has no row yet, and two simultaneous first contacts must still
 * serialise. The key is built by the SQL function so a later slice computes the same
 * value.
 */
export async function lockContinuationEndpoint(client: PoolClient, input: {
  readonly connectionId: string; readonly subject: string;
}): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid,$2::text))',
    [input.connectionId, input.subject]);
}

/** §3.6: take T0 after locking and carry the PostgreSQL instant without truncation. */
export async function decisionClock(client: PoolClient): Promise<string> {
  const { rows: [row] } = await client.query<{ now: string }>(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`);
  return row?.now ?? deny('NOT_READY');
}

/* -------------------------------------------------------------------------- */
/* The journal (§3.7)                                                         */
/* -------------------------------------------------------------------------- */

export type CommandOperation = 'CONTINUE_HISTORY' | 'RECORD_REISSUE' | 'ISSUE_CONFIRMATION'
  | 'COMPLETE_CONFIRMATION' | 'CANCEL_CONFIRMATION' | 'CHANGE_CONSENT' | 'REPLACE_NUMBER';

export type CommandOutcome = 'EXISTING' | 'CREATED' | 'CONTINUED' | 'ISOLATED' | 'RECORDED'
  | 'ISSUED' | 'REVOKED' | 'CONSENT_CHANGED' | 'REPLACED';

/**
 * The actor scope of a CHANNEL command (§3.7: "для канала используется серверный endpoint").
 *
 * The scope is a STABLE, BOUNDED value derived from the trusted pair — not the raw subject,
 * for two reasons. The column is `varchar(96)` while a platform subject alone may be 160
 * characters, so a literal `C:<uuid>:<subject>` would fail with `22001` for a long subject
 * and turn a legitimate account into a permanent error. And the subject is a platform
 * account identifier: hashing it keeps the journal from storing one more copy of it.
 *
 * The connection id is part of the hashed input, so it is covered even though it is not
 * printed: the value is `C:<64 hex>` — 66 characters, inside the column — and the SAME
 * expression is used by every caller, so a replay recomputes the same scope.
 */
export function channelActorScope(connectionId: string, subject: string): string {
  const digest = createHash('sha256')
    .update(canonicalJson(['p07-actor-v1', connectionId, subject]), 'utf8').digest('hex');
  return `C:${digest}`;
}

/** The actor scope of a STAFF command: the member AND the city of the operation (§3.7). */
export function staffActorScope(staffId: string, cityId: string): string {
  return `STAFF:${staffId}:${cityId}`;
}

/** Namespaces of the two SEPARATE HMAC spaces of the journal (§3.7). */
export const KEY_DIGEST_NAMESPACE = 'p07-command-key-v1';
export const INTENT_FINGERPRINT_NAMESPACE = 'p07-command-intent-v1';

export interface JournalKey {
  /** Stable digest of the operation key in the actor's scope. */
  readonly keyDigest: Buffer;
  /** Key id that produced `keyDigest`, so a key rotation stays explainable. */
  readonly keyId: string;
}

/**
 * The key digest of one operation.
 *
 * The scope is `operation + actor`, so the same key value under two operations is two
 * independent keys — a client cannot reuse an intake key as a confirmation key. The
 * digest uses the `IDEMPOTENCY_HMAC` purpose with its own namespace, which keeps it out
 * of every other HMAC domain of the project.
 */
export function journalKey(ring: KeyringConfig, operation: CommandOperation, actorScope: string,
  key: string): JournalKey {
  const { keyId, digest } = idempotencyHmac({ ring, namespace: `${KEY_DIGEST_NAMESPACE}|${operation}|${actorScope}`,
    canonicalIntent: key });
  return { keyDigest: digest, keyId };
}

/** The intent fingerprint: a DIFFERENT HMAC space from the key digest (§3.7). */
export function journalFingerprint(ring: KeyringConfig, operation: CommandOperation, actorScope: string,
  intent: Readonly<Record<string, unknown>>): { readonly keyId: string; readonly fingerprint: Buffer } {
  const { keyId, digest } = idempotencyHmac({ ring,
    namespace: `${INTENT_FINGERPRINT_NAMESPACE}|${operation}|${actorScope}`,
    canonicalIntent: canonicalJson(intent) });
  return { keyId, fingerprint: digest };
}

/** True when the stored fingerprint is the one this intent produces. */
export function fingerprintMatches(ring: KeyringConfig, operation: CommandOperation, actorScope: string,
  keyId: string, intent: Readonly<Record<string, unknown>>, fingerprint: Buffer): boolean {
  if (!Buffer.isBuffer(fingerprint) || fingerprint.length !== 32) { return false; }
  try {
    return verifyIdempotencyHmac({ ring, keyId,
      namespace: `${INTENT_FINGERPRINT_NAMESPACE}|${operation}|${actorScope}`,
      canonicalIntent: canonicalJson(intent), digest: fingerprint });
  } catch { return false; }
}

export interface StoredCommandResult {
  readonly outcome: CommandOutcome;
  readonly resultId: string;
  readonly resultBindingId: string | null;
  readonly fingerprintKeyId: string;
  readonly fingerprint: Buffer;
}

/** The stored result of one operation, or nothing. */
export async function findCommandResult(client: PoolClient, operation: CommandOperation,
  actorScope: string, keyDigest: Buffer): Promise<StoredCommandResult | undefined> {
  const { rows: [row] } = await client.query<{ outcome: CommandOutcome; result_id: string;
    result_binding_id: string | null; fingerprint_key_id: string; fingerprint: Buffer }>(
    `SELECT outcome,result_id,result_binding_id,fingerprint_key_id,fingerprint
      FROM foundation.identity_command_results
      WHERE operation=$1 AND actor_scope=$2 AND key_digest=$3`, [operation, actorScope, keyDigest]);
  return row && { outcome: row.outcome, resultId: row.result_id, resultBindingId: row.result_binding_id,
    fingerprintKeyId: row.fingerprint_key_id, fingerprint: row.fingerprint };
}

/**
 * §3.7: the command lock of one key.
 *
 * Taken AFTER the domain locks and BEFORE reading or inserting the result, so two
 * simultaneous commands with the same key resolve to one row instead of racing into a
 * unique violation. The key is the canonical `[operation, scope, key]` triple — the
 * same shape `effects.ts` uses — so a future slice computes the same value.
 */
export async function lockCommandKey(client: PoolClient, operation: CommandOperation, actorScope: string,
  key: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1::integer,hashtext($2))',
    [CONTINUATION_COMMAND_LOCK_SPACE, canonicalJson(['P07-02', operation, actorScope, key])]);
}

/**
 * §3.7: record the result in the SAME transaction as the domain action.
 *
 * The unique key is `(operation, actor_scope, key_digest)`. A conflict means another
 * transaction recorded the same key first; the caller must roll back and re-read, so
 * this function refuses instead of silently overwriting. Only internal identifiers and
 * closed codes are stored — never a raw number, a platform event or a token.
 */
export async function recordCommandResult(client: PoolClient, input: {
  readonly operation: CommandOperation; readonly actorScope: string; readonly keyDigest: Buffer;
  readonly keyId: string; readonly fingerprint: Buffer; readonly outcome: CommandOutcome;
  readonly resultId: string; readonly resultBindingId: string | null;
}): Promise<void> {
  const { rowCount } = await client.query(`INSERT INTO foundation.identity_command_results
      (operation,actor_scope,key_digest,fingerprint_key_id,fingerprint,outcome,result_id,result_binding_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [input.operation, input.actorScope, input.keyDigest, input.keyId, input.fingerprint, input.outcome,
    input.resultId, input.resultBindingId]);
  // Losing the insert is a concurrent duplicate, never a success: the caller re-reads.
  if (rowCount !== 1) { return deny('NOT_READY'); }
}

/* -------------------------------------------------------------------------- */
/* Reading the decision inputs                                                */
/* -------------------------------------------------------------------------- */

export interface OpenPeriod {
  readonly id: string;
  readonly identityId: string;
  readonly digest: Buffer;
  readonly digestKeyId: string;
}

/**
 * The ONE open ownership period of a number value, or nothing (§3.1).
 *
 * The lookup is by digest AND digest key. A rotation leaves older periods findable by their own
 * key id, so matching on the digest alone could return a period that belongs to a DIFFERENT key
 * space — and then B2/B3 would judge an owner the presented number never had. Every caller that
 * compares a period with a number uses this function, so the comparison cannot be relaxed in
 * one place and tightened in another.
 */
export async function openPeriodOf(client: PoolClient, number: ResolvedNumber): Promise<OpenPeriod | undefined> {
  /*
   * The key id is part of the match WHEN the caller knows it. A caller that only holds the
   * digest (the confirmation path resolves its number from a stored row) passes an empty key id
   * and MUST compare `period.digestKeyId` itself — every such caller does, and the returned row
   * carries the value for exactly that comparison.
   */
  const { rows: [row] } = await client.query<{ id: string; identity_id: string; number_digest: Buffer;
    digest_key_id: string }>(`SELECT id,identity_id,number_digest,digest_key_id
      FROM foundation.phone_identity_numbers
      WHERE number_digest=$1 AND ($2::text='' OR digest_key_id=$2) AND valid_to IS NULL FOR UPDATE`,
  [number.digest, number.keyId]);
  return row && { id: row.id, identityId: row.identity_id, digest: row.number_digest, digestKeyId: row.digest_key_id };
}

/**
 * D57: whether this number value has EVER been reissued.
 *
 * The signal is a CLOSED period with `ended_reason='REISSUED'`. The audit table
 * `number_reissue_events` is deliberately not read here: it is a record of the staff
 * decision, and one fact must have one source.
 */
export async function reissueRecorded(client: PoolClient, number: ResolvedNumber): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM foundation.phone_identity_numbers
    WHERE number_digest=$1 AND digest_key_id=$2 AND ended_reason='REISSUED' LIMIT 1`,
  [number.digest, number.keyId]);
  return rows.length !== 0;
}

export interface ActiveBinding {
  readonly id: string;
  readonly identityId: string;
  readonly version: number;
  readonly mode: 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';
}

/** The endpoint's ACTIVE binding, locked for the whole decision. */
export async function activeBindingOf(client: PoolClient, endpointId: string): Promise<ActiveBinding | undefined> {
  return (await lockActiveBindings(client, [endpointId])).get(endpointId);
}

/** Lock the active bindings of already locked endpoint rows in stable binding ID order. */
export async function lockActiveBindings(client: PoolClient,
  endpointIds: readonly string[]): Promise<ReadonlyMap<string, ActiveBinding>> {
  const { rows } = await client.query<{ id: string; endpoint_id: string; identity_id: string; binding_version: number;
    cross_channel_mode: string }>(`SELECT id,endpoint_id,identity_id,binding_version,cross_channel_mode
      FROM foundation.endpoint_bindings
      WHERE endpoint_id=ANY($1::uuid[]) AND state='ACTIVE' ORDER BY id FOR UPDATE`, [endpointIds]);
  return new Map(rows.map((row) => [row.endpoint_id, { id: row.id, identityId: row.identity_id,
    version: row.binding_version, mode: row.cross_channel_mode as ActiveBinding['mode'] }]));
}

/** Step 5 of the global P07 lock order (04 §3.3–§3.4): serialize identity mutations & group reads. */
export async function lockIdentityKeys(client: PoolClient, identityIds: readonly string[]): Promise<void> {
  const uniqueSorted = [...new Set(identityIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const id of uniqueSorted) {
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_identity_lock_key($1::uuid))', [id]);
  }
}

/** Whether this endpoint has EVER been bound (excluding 04c PRESUBMIT_EXPIRED cleanup). */
export async function everBound(client: PoolClient, endpointId: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM foundation.endpoint_bindings
      WHERE endpoint_id=$1 AND revoke_reason IS DISTINCT FROM 'PRESUBMIT_EXPIRED' LIMIT 1`,
    [endpointId],
  );
  return rows.length !== 0;
}

/** True when an identity's only past bindings were cleaned up by PRESUBMIT_EXPIRED and it has no history. */
async function isCleanPresubmitExpiredIdentity(client: PoolClient, identityId: string): Promise<boolean> {
  const { rows: [row] } = await client.query<{ ok: boolean }>(`
    SELECT (
      EXISTS (SELECT 1 FROM foundation.endpoint_bindings b
               WHERE b.identity_id=$1 AND b.revoke_reason='PRESUBMIT_EXPIRED')
      AND NOT EXISTS (SELECT 1 FROM foundation.endpoint_bindings b
                       WHERE b.identity_id=$1 AND (b.state='ACTIVE' OR b.revoke_reason IS DISTINCT FROM 'PRESUBMIT_EXPIRED'))
      AND NOT EXISTS (SELECT 1 FROM foundation.request_channel_origins o WHERE o.identity_id=$1)
      AND NOT EXISTS (SELECT 1 FROM foundation.history_group_memberships m WHERE m.identity_id=$1)
      AND NOT EXISTS (SELECT 1 FROM foundation.number_reissue_events r
                       WHERE r.old_identity_id=$1 OR r.new_identity_id=$1)
    ) AS ok`, [identityId]);
  return row?.ok === true;
}

/** §3.2 step 2 and §3.5: whether the identity owns a number rather than being isolated. */
export async function identityHoldsOpenPeriod(client: PoolClient, identityId: string): Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM foundation.phone_identity_numbers
    WHERE identity_id=$1 AND valid_to IS NULL LIMIT 1`, [identityId]);
  return rows.length !== 0;
}

/**
 * §3.2 step 4: the identity's OWN open requests.
 *
 * `own(I)` is the set of requests whose PROVENANCE identity is `I`. A request of
 * another number of the same group, or a phone that merely appears in a contact
 * revision, is deliberately not part of it (§3.2). `OPEN` is the P05 status vocabulary
 * minus `CLOSED`/`CANCELLED` (§3.1).
 */
export const OPEN_REQUEST_STATUSES = Object.freeze([
  'NEW', 'CALLBACK_REQUIRED', 'WAITING_TELEGRAM_LINK', 'WAITING_CHANNEL_LINK',
  'MANAGER_REVIEW', 'WAITING_ASSIGNMENT', 'ASSIGNED', 'TECHNICIAN_ACCEPTED',
  'ON_THE_WAY', 'ARRIVED', 'DIAGNOSTICS', 'WAITING_ESTIMATE_APPROVAL',
  'IN_PROGRESS', 'WAITING_PARTS', 'PAUSED', 'TECHNICIAN_COMPLETED', 'REVISIT_REQUIRED',
] as const);

/**
 * §3.2 step 4: the identity's own open request, LOCKED for the rest of the decision.
 *
 * The row is locked `FOR UPDATE` and the lock is kept until the transaction ends, because
 * §3.3 makes the Б2 decision depend on the request still being open: a concurrent
 * `CancelRequest` or `CloseRequest` must either finish BEFORE this decision reads the row
 * or wait for it. A plain read would let a request be closed between the check and the
 * binding write, and the slice would then grant Б2 on a request that no longer exists —
 * exactly the race the contract requires to be serialised.
 *
 * Among several open requests the SMALLEST id is chosen, so two concurrent decisions walk
 * the same row first and cannot deadlock against each other (§3.6: "внутри множества
 * однотипных строк применяется стабильный порядок ключей").
 */
export async function lockOwnOpenRequest(client: PoolClient, identityId: string): Promise<string | undefined> {
  const { rows: [row] } = await client.query<{ id: string }>(`SELECT request.id
      FROM foundation.request_channel_origins origin
      JOIN foundation.requests request ON request.id=origin.request_id
    WHERE origin.identity_id=$1 AND request.status=ANY($2::text[])
    ORDER BY request.id
    LIMIT 1
    FOR UPDATE OF request`, [identityId, [...OPEN_REQUEST_STATUSES]]);
  return row?.id;
}

/** The boolean question of §3.2 step 4, on top of the locking form. */
export async function hasOwnOpenRequest(client: PoolClient, identityId: string): Promise<boolean> {
  return await lockOwnOpenRequest(client, identityId) !== undefined;
}

export interface ActivityFacts {
  /** `A(I)` as a `Date` — convenient for callers, millisecond precision. */
  readonly activityAt: Date | null;
  /**
   * The SAME instant as UTC text with MICROSECONDS. A `Date` cannot hold them, and Б3's
   * comparison is a boundary comparison: the text form is what the decision and its audit
   * row carry, so no precision is lost between the read and the write.
   */
  readonly activityAtText: string | null;
}

/**
 * `A(I)` — the identity's last qualified activity, or nothing (§3.3).
 *
 * `forUpdate` is not decoration: Б3 compares this value with `T0`, and §3.3 requires the
 * activity read to happen BEFORE the current action's own touch. Taking the row lock makes
 * the read stable until the transaction ends, so a concurrent qualified action of the same
 * identity cannot move the value between the comparison and the decision.
 */
export async function activityOf(client: PoolClient, identityId: string,
  options: { readonly forUpdate?: boolean } = {}): Promise<ActivityFacts> {
  const { rows: [row] } = await client.query<{ last_qualified_at: Date; activity_text: string | null }>(
    `SELECT last_qualified_at,
        to_char(last_qualified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity_text
      FROM foundation.identity_activity WHERE identity_id=$1${options.forUpdate === true ? ' FOR UPDATE' : ''}`,
    [identityId]);
  return { activityAt: row?.last_qualified_at ?? null, activityAtText: row?.activity_text ?? null };
}

/**
 * §3.3: the Б3 threshold of `A(I)`, and whether `T0` has reached it — computed IN SQL.
 *
 * The comparison uses the same server instant that is written to the audit row.
 */
export async function thresholdDecision(client: PoolClient, identityId: string,
  policy: ActivityPolicy, t0: string): Promise<{ readonly activityAtText: string; readonly thresholdAtText: string;
    readonly stale: boolean } | null> {
  const { rows: [row] } = await client.query<{ activity_text: string; threshold_text: string;
    stale: boolean }>(`SELECT
        to_char(activity.last_qualified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity_text,
        to_char(foundation.p07_add_calendar_months(activity.last_qualified_at,$2::integer)
          AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS threshold_text,
        $3::timestamptz >= foundation.p07_add_calendar_months(activity.last_qualified_at,$2::integer) AS stale
      FROM foundation.identity_activity activity
      WHERE activity.identity_id=$1`, [identityId, policy.months, t0]);
  if (!row) { return null; }
  return { activityAtText: row.activity_text, thresholdAtText: row.threshold_text, stale: row.stale };
}

/**
 * §3.5: whether this endpoint has presented a CONTRADICTORY proof of another number in an
 * OVERLAPPING admission window.
 *
 * The contract puts this fact on the server: "Противоречивые доказательства сервер
 * определяет по одному endpoint и действующему окну предъявлений". Two properties follow,
 * and both are deliberate:
 *   * the overlap is measured between the two ADMISSION windows (`received_at`..`valid_until`),
 *     not against the wall clock at processing time. D61 fixes the verdict at receipt, so a
 *     queued event must not turn two contradictory presentations into an unambiguous one
 *     merely because the second arrived late;
 *   * only a DIFFERENT digest contradicts: two proofs of the same number are the customer
 *     confirming the same thing twice.
 */
export async function hasContradictoryProof(client: PoolClient, endpointId: string,
  number: ResolvedNumber, admission: { readonly receivedAt: string; readonly validUntil: string }):
  Promise<boolean> {
  const { rows } = await client.query(`SELECT 1 FROM foundation.channel_proofs other
    WHERE other.endpoint_id=$1 AND other.number_digest<>$2
      AND other.state IN ('FRESH','CONSUMED')
      AND other.received_at < $4::timestamptz
      AND other.valid_until > $3::timestamptz
    LIMIT 1`, [endpointId, number.digest, admission.receivedAt, admission.validUntil]);
  return rows.length !== 0;
}

/* -------------------------------------------------------------------------- */
/* Writing the decision                                                       */
/* -------------------------------------------------------------------------- */

export interface ActivityEvidence {
  /**
   * `A(I)` as an ISO instant WITH MICROSECONDS.
   *
   * A string rather than a `Date` on purpose: the column is `timestamptz`, whose precision
   * is microseconds, while a `Date` holds milliseconds. Passing a `Date` would silently
   * truncate the value that decided the outcome, and the audit row would then show a
   * boundary the server never used.
   */
  readonly activityAt: string | null;
  readonly thresholdAt: string | null;
  readonly policy: ActivityPolicy;
}

export interface DecisionInput {
  readonly endpointId: string;
  readonly proofId: string;
  readonly number: ResolvedNumber;
  readonly rule: 'B2' | 'B3' | 'B4' | 'B31' | 'G3';
  readonly outcome: 'CONTINUED' | 'ISOLATED';
  readonly reason: ContinuationReason;
  readonly identityId: string | null;
  readonly createdIdentityId: string | null;
  readonly priorIdentityId: string | null;
  readonly isolatedBindingId: string | null;
  readonly continuationBindingId: string | null;
  readonly decidedAt: string;
  readonly activity?: ActivityEvidence | undefined;
}

/**
 * The decision row (§3.3, §6).
 *
 * The database checks the rule/outcome/reason combinations and the shape of the
 * activity triple, so this function cannot write a decision the contract does not
 * name. The decision carries the timestamp read from PostgreSQL under the operation's locks.
 */
export async function recordContinuation(client: PoolClient, input: DecisionInput): Promise<string> {
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.identity_continuations
      (id,endpoint_id,identity_id,created_identity_id,prior_identity_id,rule,outcome,reason,number_digest,
        proof_id,isolated_binding_id,continuation_binding_id,activity_at,threshold_at,threshold_months,
        activity_policy_revision,decided_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
  [id, input.endpointId, input.identityId, input.createdIdentityId, input.priorIdentityId, input.rule,
    input.outcome, input.reason, input.number.digest, input.proofId, input.isolatedBindingId,
    input.continuationBindingId, input.activity?.activityAt ?? null, input.activity?.thresholdAt ?? null,
    input.activity?.policy.months ?? null, input.activity?.policy.revision ?? null, input.decidedAt]);
  return id;
}

export interface IsolationInput {
  readonly endpointId: string;
  readonly proofId: string;
  readonly number: ResolvedNumber;
  readonly rule: 'B3' | 'B4';
  readonly reason: 'STALE_ACTIVITY' | 'UNKNOWN_ACTIVITY' | 'AMBIGUOUS' | 'CONFLICT' | 'REISSUED';
  readonly activity?: ActivityEvidence | undefined;
  readonly decidedAt?: string | undefined;
}

/**
 * §3.6: an isolated history.
 *
 * Three rows, and each is load-bearing:
 *   * a NEW identity — not the one that owns the number, which is the whole point;
 *   * an ACTIVE binding with `LOCAL_ONLY` and NO cross-channel basis: an isolated
 *     account cannot read another account's history through a mode it never earned;
 *   * the `ISOLATED` decision naming both, which the 032 effect guard reads as the
 *     additional ground for creating a request.
 *
 * NO ownership period is opened: the number belongs to somebody else, and opening a
 * second open period for one value is exactly what the unique index forbids.
 */
export async function createIsolation(client: PoolClient, input: IsolationInput): Promise<{
  readonly identityId: string; readonly bindingId: string; readonly bindingVersion: number; readonly decisionId: string;
}> {
  const decidedAt = input.decidedAt ?? await decisionClock(client);
  const identityId = randomUUID();
  const bindingId = randomUUID();
  const bindingVersion = await allocateBindingVersion(client, input.endpointId);
  await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
  await client.query(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
      VALUES ($1,$2,$3,$4,'ACTIVE','LOCAL_ONLY',NULL,NULL)`, [bindingId, input.endpointId, identityId, bindingVersion]);
  const decisionId = await recordContinuation(client, {
    endpointId: input.endpointId, proofId: input.proofId, number: input.number,
    rule: input.rule, outcome: 'ISOLATED', reason: input.reason,
    identityId: null, createdIdentityId: identityId, priorIdentityId: null,
    isolatedBindingId: bindingId, continuationBindingId: null, decidedAt,
    ...(input.activity === undefined ? {} : { activity: input.activity }),
  });
  // The isolated identity starts its own activity line: the customer IS active on this
  // account, but the previous identity's clock must not move (§3.3, core §10).
  await touchIdentityActivity(client, identityId);
  return { identityId, bindingId, bindingVersion, decisionId };
}

/* -------------------------------------------------------------------------- */
/* The resolver                                                               */
/* -------------------------------------------------------------------------- */

export interface ContinuationPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  /** The versioned server setting of Б3; the adapter and the client never pass it. */
  readonly activityPolicy: ActivityPolicyPort;
  /**
   * §3.5: the trusted ownership basis of this number, if the composition has one.
   *
   * The contract is explicit that the source of an ownership CONFLICT is only a
   * server-verified basis — "источником конфликта принадлежности служит только
   * проверенное сервером основание". An adapter flag, a client claim or a number typed
   * by a member of staff is not a basis, so the resolver accepts the fact from a PORT
   * and never from its caller. The A1 source of P07-03 plugs into the same port later.
   */
  readonly ownership?: OwnershipBasisPort;
  readonly revocationJournal?: RevocationJournalPort;
  readonly revocationGate?: RevocationRuntimeGate;
  readonly onRevocationPrepared?: (correlationId: string) => void;
}

export interface PreparedRevocationFence {
  readonly correlationId: string;
  readonly scopeKind: RevocationScopeKind;
  readonly scopeId: string;
  readonly fenceKind: RevocationFenceKind;
  readonly fenceValue: string;
}

export class RevocationScopeChangedError extends RequestFailure {
  constructor() { super('PRECONDITION_FAILED'); }
}

/**
 * Closes any OPEN pre-submit intake drafts bound to a revoked binding (§11.3 / 04c MAJOR #7).
 */
export async function revokeOpenIntakeDrafts(client: PoolClient, bindingId: string): Promise<void> {
  const { rows: [reg] } = await client.query<{ exists: boolean }>(
    `SELECT pg_catalog.to_regclass('foundation.client_intake_draft') IS NOT NULL AS exists`,
  );
  if (!reg?.exists) { return; }

  const { rows: drafts } = await client.query<{ id: string; identity_id: string }>(`
    SELECT id, identity_id
      FROM foundation.client_intake_draft
     WHERE binding_id = $1::uuid
       AND state = 'OPEN'
     ORDER BY id ASC
     FOR UPDATE`,
  [bindingId]);
  if (drafts.length === 0) { return; }

  const draftIds = drafts.map((d) => d.id);
  const { rows: intents } = await client.query<{ id: string }>(`
    SELECT id
      FROM foundation.client_file_intents
     WHERE draft_id = ANY($1::uuid[])
       AND state IN ('REGISTERED', 'QUARANTINED', 'SANITIZING')
     ORDER BY id ASC
     FOR UPDATE`,
  [draftIds]);

  await client.query(`
    UPDATE foundation.client_intake_draft
       SET state = 'REVOKED',
           close_reason = 'BINDING_REVOKED',
           closed_at = clock_timestamp()
     WHERE id = ANY($1::uuid[])
       AND state = 'OPEN'`,
  [draftIds]);

  if (intents.length > 0) {
    const intentIds = intents.map((i) => i.id);
    await client.query(`
      UPDATE foundation.client_file_intents
         SET state = 'CANCELLED',
             closed_at = clock_timestamp()
       WHERE id = ANY($1::uuid[])
         AND state IN ('REGISTERED', 'QUARANTINED', 'SANITIZING')`,
    [intentIds]);
  }

  for (const draft of drafts) {
    await recordAuditInTx(client, 'P07_CLIENT_INTAKE_DRAFT_REVOKED', randomUUID(), {
      draftId: draft.id,
      identityId: draft.identity_id,
      bindingId,
      reason: 'BINDING_REVOKED',
    });
  }
}

/**
 * Uses a pre-prepared fence receipt if supplied by a Pool orchestrator, or prepares inline
 * via `revocationJournal`, and records the applied fence in `foundation.restore_fence_applied`.
 */
export async function recordRevocationFence(
  client: PoolClient,
  ports: Pick<ContinuationPorts, 'revocationJournal' | 'onRevocationPrepared'>,
  preparedFences: readonly PreparedRevocationFence[] | undefined,
  input: {
    readonly scopeKind: RevocationScopeKind;
    readonly scopeId: string;
    readonly fenceKind: RevocationFenceKind;
    readonly fenceValue: string;
  },
): Promise<void> {
  if (!ports.revocationJournal) { return; }
  let correlationId: string;
  let fenceValue = input.fenceValue;
  if (preparedFences) {
    const match = preparedFences.find(
      (f) => f.scopeKind === input.scopeKind && f.scopeId === input.scopeId && f.fenceKind === input.fenceKind,
    );
    if (!match) {
      throw new RevocationScopeChangedError();
    }
    correlationId = match.correlationId;
    fenceValue = match.fenceValue;
  } else {
    correlationId = randomUUID();
    await prepareRevocationFence(ports.revocationJournal, {
      correlationId,
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      fenceKind: input.fenceKind,
      fenceValue: input.fenceValue,
    });
    ports.onRevocationPrepared?.(correlationId);
  }

  await client.query(`
    INSERT INTO foundation.restore_fence_applied
      (correlation_id, scope_kind, scope_id, fence_kind, fence_value)
    VALUES ($1::uuid, $2, $3::uuid, $4, $5)`,
  [correlationId, input.scopeKind, input.scopeId, input.fenceKind, fenceValue]);
}

/**
 * What the trusted basis says about who owns the presented number.
 *
 * `SINGLE` names the one identity the basis recognises; `FOREIGN` names a DIFFERENT
 * identity than the open period's owner; `AMBIGUOUS` means the basis cannot decide.
 */
export type OwnershipVerdict =
  | { readonly kind: 'SINGLE'; readonly identityId: string }
  | { readonly kind: 'FOREIGN'; readonly identityId: string }
  | { readonly kind: 'AMBIGUOUS' };

export interface OwnershipBasisPort {
  resolve(client: PoolClient, input: { readonly number: ResolvedNumber;
    readonly endpointId: string }): Promise<OwnershipVerdict | undefined>;
}

/**
 * §2.4: the trusted ownership basis А1 hands to the P07-02 resolver.
 *
 * The basis is built ONLY from evidence that was already recorded and confirmed. It is
 * deliberately NOT restricted to open requests: §2.4 says "ранее зафиксированных
 * подтверждённых origin и актуального binding" — a confirmed history whose request has
 * since closed is still evidence of who owned the number, and dropping it would hand a
 * number back to whoever presents it next.
 *
 * The evidence must still be ALIVE, though, because a stale edge is not a basis:
 *
 *   * the binding named by the origin (or its lawful Б3.1 `binding_chain` successor)
 *     must reach the ACTIVE binding of that very endpoint and identity, so a revoked or
 *     re-bound account contributes nothing;
 *   * the proof must belong to that endpoint and carry the presented number's digest;
 *   * an А3 origin (one that names its creating event) must still hold its
 *     `CLIENT_CONFIRMED` attestation ON THE CURRENT contact revision and must not have
 *     been superseded by a revoked consent — otherwise the customer withdrew exactly the
 *     confirmation that edge was built on.
 *
 * The CURRENT candidate and the number typed into F are never part of the basis: they are
 * what is being decided, so admitting them would let a claim vouch for itself. The port is
 * READ-ONLY and takes no lock of its own; the caller already holds the §5.1.2 fences for
 * the rows this reads.
 *
 * The verdict distinguishes the three outcomes the resolver needs:
 *   * `undefined` — no confirmed basis, so the ordinary P07-02 decision stands;
 *   * `FOREIGN` — the basis names an identity OTHER than the endpoint's current binding,
 *     which is the conflict §3.5 refuses;
 *   * `SINGLE` — the basis agrees with the endpoint's own binding;
 *   * `AMBIGUOUS` — the confirmed evidence contradicts itself, and the caller must refuse
 *     rather than pick one of two identities that both claim the number.
 */
export function confirmedOriginOwnership(): OwnershipBasisPort {
  return {
    resolve: async (client, input) => {
      const { rows } = await client.query<{ identity_id: string }>(`
        SELECT DISTINCT origin.identity_id
          FROM foundation.request_channel_origins origin
          JOIN foundation.requests request ON request.id=origin.request_id
         WHERE origin.endpoint_id=$1
           AND origin.proof_id IS NOT NULL
           AND origin.binding_id IS NOT NULL
           AND EXISTS (SELECT FROM foundation.channel_proofs proof
                 WHERE proof.id=origin.proof_id AND proof.endpoint_id=origin.endpoint_id
                   AND proof.number_digest=$2::bytea)
           AND (origin.created_event_id IS NULL OR (
                 EXISTS (SELECT FROM foundation.request_contact_attestations attestation
                   WHERE attestation.request_id=origin.request_id
                     AND attestation.event_id=origin.created_event_id
                     AND attestation.proof_id=origin.proof_id
                     AND attestation.contact_revision_id=request.current_contact_revision_id
                     AND attestation.state='CLIENT_CONFIRMED' AND attestation.source='CHANNEL')
                 -- The withdrawal must be the withdrawal of THIS origin's consent. Joining
                 -- on the endpoint alone would discard every А3 whose endpoint ever had a
                 -- consent revoked, including one confirmed again afterwards.
                 AND NOT EXISTS (SELECT FROM foundation.consent_records revoked
                   WHERE revoked.supersedes_id=origin.consent_id
                     AND revoked.purpose='REQUEST_PROCESSING')))`,
      [input.endpointId, input.number.digest]);
      const identities = [...new Set(rows.map((row) => row.identity_id))];
      // No confirmed evidence: the ordinary decision of P07-02 applies.
      if (identities.length === 0) { return undefined; }
      const { rows: [own] } = await client.query<{ id: string; identity_id: string }>(
        `SELECT id,identity_id FROM foundation.endpoint_bindings
          WHERE endpoint_id=$1 AND state='ACTIVE'`, [input.endpointId]);
      // Conflicting confirmed evidence is not a basis unless every prior identity
      // lawfully supersedes into this endpoint's current ACTIVE binding via Б3.1.
      if (identities.length > 1) {
        if (!own) { return { kind: 'AMBIGUOUS' }; }
        const { rows: chainRows } = await client.query<{ prior_identity_id: string }>(
          `WITH RECURSIVE ${bindingSuccessorCtes('endpoint')}
           SELECT DISTINCT chain.prior_identity_id FROM binding_chain chain
            WHERE chain.binding_id=$1`, [own.id, input.endpointId]);
        const reachable = new Set(chainRows.map((r) => r.prior_identity_id));
        if (identities.every((id) => id === own.identity_id || reachable.has(id))) {
          return { kind: 'SINGLE', identityId: own.identity_id };
        }
        return { kind: 'AMBIGUOUS' };
      }
      const [identityId] = identities;
      if (identityId === undefined) { return undefined; }
      // No live binding: nothing contradicts the confirmed evidence.
      if (!own) { return { kind: 'SINGLE', identityId }; }
      if (own.identity_id === identityId) { return { kind: 'SINGLE', identityId }; }
      /*
       * The endpoint is now bound to a DIFFERENT identity. That is either the conflict
       * §3.5 refuses, or a LAWFUL Б3.1 continuation: the customer proved they own the
       * prior account, so the old binding was revoked `CONTINUATION` and replaced by one
       * for the confirmed identity. In the second case the confirmed evidence has not
       * been contradicted — it has been superseded by the very confirmation it led to,
       * and answering FOREIGN would block the lawful path it created.
       *
       * `binding_chain` is the reviewed graph of those lawful same-endpoint successors
       * (D25), so an edge whose prior identity is the one this origin names, landing on
       * the binding that is ACTIVE now, is exactly that supersession.
       */
      // NOTE the parameter order: `bindingSuccessorCtes('endpoint')` binds the endpoint as
      // `$2`, so the endpoint must be the SECOND parameter here. The graph is RECURSIVE
      // (`binding_chain` walks the replacement edges), which is why the keyword is
      // `WITH RECURSIVE` — the same shape `history/store.ts` uses.
      const { rows: [superseded] } = await client.query<{ prior_identity_id: string }>(
        `WITH RECURSIVE ${bindingSuccessorCtes('endpoint')}
         SELECT chain.prior_identity_id FROM binding_chain chain
          WHERE chain.binding_id=$3 AND chain.prior_identity_id=$1`,
      [identityId, input.endpointId, own.id]);
      if (superseded) { return { kind: 'SINGLE', identityId: own.identity_id }; }
      return { kind: 'FOREIGN', identityId };
    },
  };
}

/**
 * The number a binding currently stands for (§3.2 step 2).
 *
 * Two shapes, and they are different facts:
 *   * an OWNED binding — the identity's open ownership period names the number;
 *   * an ISOLATED binding — there is no period, so the number comes from the immutable
 *     `ISOLATED` decision that created this very binding (§3.6).
 *
 * `undefined` means neither exists, which is an inconsistent profile: a binding that
 * proves nothing about a number cannot be compared with anything.
 */
export async function bindingNumberDigest(client: PoolClient, binding: {
  readonly id: string; readonly identityId: string }): Promise<Buffer | undefined> {
  const { rows: [period] } = await client.query<{ number_digest: Buffer }>(`SELECT number_digest
      FROM foundation.phone_identity_numbers WHERE identity_id=$1 AND valid_to IS NULL`, [binding.identityId]);
  if (period) { return period.number_digest; }
  /*
   * The isolated anchor of THIS binding is the root of its `CONSENT_CHANGED` lineage: a
   * `'GIVEN'`/`'DECLINED'` consent versions the binding, and the successor still stands
   * for the immutable `ISOLATED` decision that created the root. Walking the edge inline
   * keeps the pre-`044` databases (`stopBefore: 037 / 040`) working — the `044` helper
   * `foundation.p07_is_isolated_binding_lineage` does not exist there.
   */
  const { rows: [decision] } = await client.query<{ number_digest: Buffer }>(`
      WITH RECURSIVE binding_lineage(binding_id, depth) AS (
        SELECT $1::uuid, 0
        UNION ALL
        SELECT change.old_binding_id, lineage.depth + 1
          FROM foundation.channel_binding_consent_changes change
          JOIN binding_lineage lineage ON lineage.binding_id=change.new_binding_id
          JOIN foundation.endpoint_bindings previous
            ON previous.id=change.old_binding_id
           AND previous.endpoint_id=change.endpoint_id
           AND previous.identity_id=change.identity_id
           AND previous.state='REVOKED'
           AND previous.revoke_reason='CONSENT_CHANGED'
         WHERE lineage.depth < 32
      )
      SELECT number_digest FROM foundation.identity_continuations
      WHERE isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage)
        AND outcome='ISOLATED'
      ORDER BY decided_at DESC LIMIT 1`, [binding.id]);
  return decision?.number_digest;
}

/**
 * The state the resolver produced for the caller that creates the request.
 *
 * `identityCreated` tells the intake path whether the identity and its open period were
 * just written here (ordinary first contact or isolation) or already existed. The
 * isolated decision id is the ground the effect guard checks.
 */
export interface ContinuationState {
  readonly result: ContinueHistoryResult;
  readonly identityCreated: boolean;
  readonly numberId: string | null;
  readonly isolatedDecisionId: string | null;
  readonly decisionId: string | null;
  readonly number: ResolvedNumber;
  readonly proofId: string;
  readonly endpointId: string;
  readonly bindingId: string;
}

export interface DecideInput {
  readonly claim: ChannelClaim;
  /** A committed request is qualified even when it consumes a previously registered proof. */
  readonly creatingRequest?: boolean;
  /** §3.5: two contradictory fresh proofs of the same endpoint. */
  readonly conflictingEvidence?: boolean;
  /** 04 §3.4 Step 5: additional identity IDs to lock monotonically with the reader's own identity. */
  readonly extraIdentityIds?: readonly string[];
}

/**
 * §3.2–§3.5 as ONE function, on the caller's transaction.
 *
 * The caller owns its own outer fences (city, workflow) and its own idempotency if it
 * has one; this function takes exactly the P07 locks it needs, in the global order, and
 * writes the decision. The consent DOCUMENT fence belongs to that global order, so this
 * function takes it too — before any request row — and a caller that needs the accepted
 * text re-locks the row it already holds. It never writes a request: the intake path
 * does that with the state returned here, so the same rules serve both «create a
 * request» and «decide the history».
 *
 * `conflictingEvidence` is a fact the SERVER established before the call (contract §3.5:
 * "Противоречивые доказательства сервер определяет по одному endpoint и действующему окну
 * предъявлений"). A client claim or an adapter flag never reaches this function. The
 * ownership verdict arrives through `ports.ownership`, which is the trusted basis port.
 */
export async function decideContinuation(client: PoolClient, ports: ContinuationPorts,
  input: DecideInput): Promise<ContinuationState> {
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const { context, proof } = input.claim;
  const connection = await lockContinuationConnection(client, context);
  const number = requireProof(ports.ring, context, proof);
  await lockContinuationNumber(client, number);
  await lockContinuationEndpoint(client, { connectionId: connection.id, subject: context.subject });

  const endpoint = await lockChannelEndpoint(client, { id: randomUUID(), connectionId: connection.id,
    subject: context.subject });
  /*
   * The consent DOCUMENT is a GLOBAL external fence, not a property of any request, so it
   * is taken HERE — after the advisory fences and the endpoint row, before the first
   * request row of ANY caller (§3.6: advisory fences, then rows).
   *
   * Why here and not in the callers: C-submit, CONFIRM and Bind each reach the document
   * later through `recordChannelConsent` / `lockLiveConsentDocument`, while the F paths
   * fence the document before their request. Locking it after Б2's request row therefore
   * produced the `request → document` vs `document → request` ABBA cycle, and taking it
   * before the number lock would produce the mirror cycle with Bind, which locks the
   * number first. One position for every resolver caller removes both. The row lock is
   * reentrant within a transaction, so those later calls re-lock what is already held.
   *
   * The result is deliberately ignored: this is a FENCE, not a consent requirement. A
   * caller that must prove the accepted text still refuses on its own.
   */
  await lockConsent(client);
  /*
   * §3.5: two contradictory fresh proofs of this endpoint. The refusal is taken BEFORE the
   * proof row and before every decision, so nothing at all is written — not even a proof
   * that a rollback would have discarded. The contract puts this outcome above the rules:
   * a contradiction is not a reason to apply Б1, Б2 or Б3 to either side.
   */
  // The contradiction is the SERVER's finding, read from the stored proofs of this endpoint
  // and judged by the OVERLAP of the two admission windows (D61), not by the wall clock.
  if (input.conflictingEvidence === true
    || await hasContradictoryProof(client, endpoint.id, number, proof.admission)) {
    return deny('CHANNEL_PROOF_STALE');
  }
  const proposedProofId = randomUUID();
  const proofRow = await recordProof(client, { id: proposedProofId, connectionId: connection.id,
    endpointId: endpoint.id, method: proof.method, senderLinkKind: proof.senderLink.kind, number,
    payloadSha256: proof.payloadSha256, issuedAt: proof.issuedAt,
    receivedAt: proof.admission.receivedAt, validUntil: proof.admission.validUntil });
  const qualified = proofRow.id === proposedProofId || input.creatingRequest === true;
  if (qualified) { await touchChannelEndpoint(client, endpoint.id); }
  /*
   * The row locks of the decision. Each of these is a LOCK, not a read, and the contract
   * requires them before `T0`: the binding (Б1/Б2 write it), the ownership period (Б2/Б3
   * judge it), the open request (Б2 depends on it still being open) and the activity row
   * (Б3 compares it with the clock). `T0` is taken after ALL of them, so the boundary a
   * decision is judged against cannot move while the decision is being made.
   */
  let period = await openPeriodOf(client, number);
  let binding = await activeBindingOf(client, endpoint.id);
  const identityIdsToLock: string[] = [...(input.extraIdentityIds ?? [])];
  if (binding) { identityIdsToLock.push(binding.identityId); }
  if (period) { identityIdsToLock.push(period.identityId); }
  if (identityIdsToLock.length > 0) {
    // 04 §3.3 step 5: serialize with group membership, settings & consent mutations, then re-read.
    await lockIdentityKeys(client, identityIdsToLock);
    period = await openPeriodOf(client, number);
    binding = await activeBindingOf(client, endpoint.id);
  }
  if (period) {
    await ports.revocationGate?.assertScopeResolved(client, 'NUMBER', period.id, 'NOT_FOUND');
  }
  // §3.5: the ownership verdict of the TRUSTED basis, read after the locks so it judges
  // the state the decision will write against.
  const verdict = await ports.ownership?.resolve(client, { number, endpointId: endpoint.id });

  /*
   * §3.5: an incompatible ACTIVE binding — the endpoint is bound to one identity while
   * the verified basis names another. The existing binding is preserved and the caller
   * is sent to Г3 or to evidentiary recovery; nothing is written. This is checked BEFORE
   * Б1, because Б1 would otherwise answer for the identity the basis contradicts.
   */
  if (binding && (verdict?.kind === 'AMBIGUOUS' || (verdict !== undefined && verdict.identityId !== binding.identityId))) {
    return deny('IDENTITY_CONFLICT');
  }

  /* Б1 — the endpoint already holds an ACTIVE binding (§3.2 step 2). */
  if (binding) {
    await ports.revocationGate?.assertScopeResolved(client, 'BINDING', binding.id, 'NOT_FOUND');
    /*
     * Б1 is not "the endpoint has a binding", it is "the endpoint has a binding FOR THE
     * NUMBER IT JUST PRESENTED". §3.2 step 2 says the number of the open period is compared
     * for an owned binding, and the immutable ISOLATED decision is compared for a binding
     * without a period. A mismatch keeps the binding and hands the caller to the conflict
     * or number-change rules — it must never silently answer for the other number.
     */
    const boundDigest = await bindingNumberDigest(client, binding);
    if (boundDigest === undefined || !boundDigest.equals(number.digest)) {
      return deny('IDENTITY_CONFLICT');
    }
    // A qualified action of this identity: the customer is here, on this number. The
    // touch happens strictly after any threshold read, and Б1 reads none.
    if (qualified) { await touchIdentityActivity(client, binding.identityId); }
    return { result: { outcome: 'EXISTING', rule: 'B1', reason: 'CURRENT_BINDING',
      identityId: binding.identityId, bindingId: binding.id, bindingVersion: binding.version, replayed: false },
    identityCreated: false, numberId: null, isolatedDecisionId: null, decisionId: null, number,
    proofId: proofRow.id, endpointId: endpoint.id, bindingId: binding.id };
  }

  /*
   * §3.2 step 3, first half: the endpoint was bound before and is now unbound. An
   * automatic restoration is forbidden (§3.5) — `BINDING_REVOKED` inside the service,
   * which the history boundary maps to a neutral 404.
   */
  if (await everBound(client, endpoint.id)) { return deny('BINDING_REVOKED'); }

  /* §3.4: a known reissue blocks every automatic continuation, even with an open request. */
  if (await reissueRecorded(client, number)) {
    return await isolated(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      rule: 'B4', reason: 'REISSUED' });
  }

  /* §3.2 step 3, second half: no owner at all — an ordinary new history. */
  if (!period) {
    return await newHistory(client, ports, { endpointId: endpoint.id, proofId: proofRow.id, number,
      provider: connection.provider });
  }


  /*
   * §3.5 row 1: an open period exists but the owner cannot be determined. A new,
   * never-bound endpoint with one unambiguous proof is served in a SEPARATE history;
   * the previous owner's rows are not touched and the other party is not disclosed.
   */
  if (verdict?.kind === 'AMBIGUOUS') {
    return await isolated(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      rule: 'B3', reason: 'AMBIGUOUS' });
  }

  /*
   * §3.5 row 2: the verified basis explicitly names a DIFFERENT identity than the open
   * period's owner. Same outcome — a separate history — and the same silence about the
   * other side. A `SINGLE` verdict that contradicts the open period is the same fact
   * from the other direction, so it takes the same branch.
   */
  if (verdict !== undefined && verdict.identityId !== period.identityId) {
    return await isolated(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      rule: 'B3', reason: 'CONFLICT' });
  }

  /*
   * Б2 — the single suitable identity has an OPEN request of its own (§3.2 step 4).
   *
   * The request row is LOCKED here and the lock is held to the end of the transaction, so a
   * concurrent close either finishes before this read or waits for the binding write. That
   * is the serialisation §3.3 requires between Б2 and the closing workflow: a request cannot
   * be closed between "it is open" and "the binding is written".
   */
  if (await hasOwnOpenRequest(client, period.identityId)) {
    return await continuation(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      identityId: period.identityId, provider: connection.provider, rule: 'B2', reason: 'OPEN_REQUEST',
      activity: undefined });
  }
  if (await isCleanPresubmitExpiredIdentity(client, period.identityId)) {
    return await continuation(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      identityId: period.identityId, provider: connection.provider, rule: 'B3', reason: 'WITHIN_THRESHOLD',
      activity: undefined });
  }

  /* Б3 — the inactivity threshold (§3.3). */
  // The policy comes from the composition, and it is VALIDATED here: a composition that
  // publishes 0, 61 or a fractional value must fail closed instead of silently disabling
  // the threshold (the same rule the test port is held to).
  const configured = await ports.activityPolicy(client);
  const policy = activityPolicyOf(configured.months, configured.revision);
  // The activity row is locked for the rest of the decision, so the value compared with T0
  // cannot be moved by a concurrent qualified action of the same identity.
  const activity = await activityOf(client, period.identityId, { forUpdate: true });
  // `T0` is taken HERE — after every lock of this decision (connection, number, endpoint,
  // binding, period, request, activity) and immediately before the comparison §3.3 defines.
  const decidedAt = await decisionClock(client);
  if (activity.activityAt === null) {
    // Unknown activity closes the previous history (§3.3, spec §Совместимость).
    return await isolated(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      rule: 'B3', reason: 'UNKNOWN_ACTIVITY', decidedAt,
      activity: { activityAt: null, thresholdAt: null, policy } });
  }
  /*
   * The comparison is made by PostgreSQL, on the same clock that stamped the activity, and
   * both instants are carried as UTC text with MICROSECONDS. A `Date` holds milliseconds
   * only, so comparing two `Date`s would isolate a decision taken inside the last
   * microsecond of the window — and the audit row would then record a boundary it never
   * actually had.
   */
  const decision = await thresholdDecision(client, period.identityId, policy, decidedAt);
  if (decision === null) {
    // A locked activity row that vanished is an inconsistent profile, never "no activity".
    return deny('NOT_READY');
  }
  const evidence: ActivityEvidence = { activityAt: decision.activityAtText,
    thresholdAt: decision.thresholdAtText, policy };
  if (decision.stale) {
    // Equality belongs to the long absence: "ровно на пороге" is already stale (§3.3).
    return await isolated(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
      rule: 'B3', reason: 'STALE_ACTIVITY', decidedAt, activity: evidence });
  }
  return await continuation(client, { endpointId: endpoint.id, proofId: proofRow.id, number,
    identityId: period.identityId, provider: connection.provider, rule: 'B3', reason: 'WITHIN_THRESHOLD', decidedAt,
    activity: evidence });
}

interface DecideBase {
  readonly endpointId: string; readonly proofId: string; readonly number: ResolvedNumber;
  readonly decidedAt?: string;
}

/** Б3/Б4: a separate history, with the decision the effect guard reads (§3.6). */
async function isolated(client: PoolClient,
  input: DecideBase & { readonly rule: 'B3' | 'B4';
    readonly reason: IsolationInput['reason']; readonly activity?: ActivityEvidence | undefined;
  }): Promise<ContinuationState> {
  const isolation = await createIsolation(client, { endpointId: input.endpointId, proofId: input.proofId,
    number: input.number, rule: input.rule, reason: input.reason, decidedAt: input.decidedAt,
    ...(input.activity === undefined ? {} : { activity: input.activity }) });
  return { result: { outcome: 'ISOLATED', rule: input.rule, reason: input.reason,
    identityId: isolation.identityId, bindingId: isolation.bindingId, bindingVersion: isolation.bindingVersion, replayed: false },
  identityCreated: true, numberId: null, isolatedDecisionId: isolation.decisionId,
  decisionId: isolation.decisionId, number: input.number, proofId: input.proofId,
  endpointId: input.endpointId, bindingId: isolation.bindingId };
}

/** Б2/Б3: continue the existing identity with a NEW binding (§3.2, §3.3). */
async function continuation(client: PoolClient,
  input: DecideBase & { readonly identityId: string; readonly provider: 'TG' | 'VK' | 'MAX';
    readonly rule: 'B2' | 'B3'; readonly reason: 'OPEN_REQUEST' | 'WITHIN_THRESHOLD';
    readonly activity?: ActivityEvidence | undefined }): Promise<ContinuationState> {
  const decidedAt = input.decidedAt ?? await decisionClock(client);
  const binding = await resolveBinding(client, { id: randomUUID(), endpointId: input.endpointId,
    identityId: input.identityId, provider: input.provider });
  const decisionId = await recordContinuation(client, { endpointId: input.endpointId, proofId: input.proofId,
    number: input.number, rule: input.rule, outcome: 'CONTINUED', reason: input.reason,
    identityId: input.identityId, createdIdentityId: null, priorIdentityId: null,
    isolatedBindingId: null, continuationBindingId: null, decidedAt,
    ...(input.activity === undefined ? {} : { activity: input.activity }) });
  // The continuing account IS the customer acting on this number, so the identity's
  // activity moves — strictly after the threshold was read (§3.3).
  await touchIdentityActivity(client, input.identityId);
  return { result: { outcome: 'CONTINUED', rule: input.rule, reason: input.reason,
    identityId: input.identityId, bindingId: binding.id, bindingVersion: binding.version, replayed: false },
  identityCreated: false, numberId: null, isolatedDecisionId: null, decisionId,
  number: input.number, proofId: input.proofId, endpointId: input.endpointId, bindingId: binding.id };
}

/**
 * The ordinary P07-01 first contact: a new identity, an OPEN ownership period and a
 * binding, all through the P07-01 primitives so the sealing and the conflict rules stay
 * in one place.
 *
 * No `identity_continuations` row is written: the absence of a decision IS the fact
 * "there was nothing to continue", and inventing a row would make the journal claim a
 * decision that no rule produced.
 */
async function newHistory(client: PoolClient, ports: ContinuationPorts,
  input: DecideBase & { readonly provider: 'TG' | 'VK' | 'MAX' }): Promise<ContinuationState> {
  const identity = await resolveIdentity(client, { ring: ports.ring, keySlots: ports.keySlots,
    number: input.number, identityId: randomUUID(), numberId: randomUUID() });
  const binding = await resolveBinding(client, { id: randomUUID(), endpointId: input.endpointId,
    identityId: identity.identityId, provider: input.provider });
  await touchIdentityActivity(client, identity.identityId);
  return { result: { outcome: 'CREATED', rule: 'NEW', reason: 'NEW_HISTORY', identityId: identity.identityId,
    bindingId: binding.id, bindingVersion: binding.version, replayed: false },
  identityCreated: identity.created, numberId: null, isolatedDecisionId: null, decisionId: null,
  number: input.number, proofId: input.proofId, endpointId: input.endpointId, bindingId: binding.id };
}

/**
 * The standalone continuation command (§3.7): the rules plus a key and a journal.
 *
 * The intent of the key is the number digest. The endpoint, the connection and the
 * operation are already part of the key scope, so two calls with the same key but a
 * different number are a different intent — `IDEMPOTENCY_KEY_REUSED`, not a replay.
 */
export async function continueHistory(client: PoolClient, ports: ContinuationPorts,
  input: ContinueHistoryInput & { readonly conflictingEvidence?: boolean }):
  Promise<ContinuationState> {
  const { context } = input.claim;
  // §3.7: the durability guarantee of a state-changing command is part of its transaction
  // boundary, exactly as in А2 and in the 02b executor.
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const connection = await lockContinuationConnection(client, context);
  const number = requireProof(ports.ring, context, input.claim.proof);
  await lockContinuationNumber(client, number);
  await lockContinuationEndpoint(client, { connectionId: connection.id, subject: context.subject });

  const actorScope = channelActorScope(connection.id, context.subject);
  const key = journalKey(ports.ring, 'CONTINUE_HISTORY', actorScope, input.key);
  const intent = { numberDigest: number.digest.toString('hex') };
  const fingerprint = journalFingerprint(ports.ring, 'CONTINUE_HISTORY', actorScope, intent);
  await lockCommandKey(client, 'CONTINUE_HISTORY', actorScope, input.key);
  const stored = await findCommandResult(client, 'CONTINUE_HISTORY', actorScope, key.keyDigest);
  if (stored) {
    // §3.7: a different intent under the same key is a conflict, and it is reported
    // BEFORE the liveness re-check, because the conflict itself is not a fact about
    // somebody else's history.
    if (!fingerprintMatches(ports.ring, 'CONTINUE_HISTORY', actorScope, stored.fingerprintKeyId,
      intent, stored.fingerprint)) { return deny('IDEMPOTENCY_KEY_REUSED'); }
    if (ports.revocationGate && stored.resultBindingId) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', stored.resultBindingId, 'BINDING_REVOKED');
    }
    return await replay(client, ports, stored, number, { connectionId: connection.id, subject: context.subject });
  }

  const state = await decideContinuation(client, ports, { claim: input.claim,
    ...(input.conflictingEvidence === undefined ? {} : { conflictingEvidence: input.conflictingEvidence }) });
  await recordCommandResult(client, { operation: 'CONTINUE_HISTORY', actorScope,
    keyDigest: key.keyDigest, keyId: fingerprint.keyId, fingerprint: fingerprint.fingerprint,
    outcome: state.result.outcome,
    /*
     * §3.7: "`result_id` указывает на решение при продолжении или изоляции, на идентичность
     * при Б1 и обычном создании". The distinction matters: a decision row can be re-read to
     * recover the rule and the reason, while an identity has none, and conflating them would
     * make the replay guess.
     */
    resultId: state.result.outcome === 'CONTINUED' || state.result.outcome === 'ISOLATED'
      ? (state.decisionId ?? deny('NOT_READY'))
      : state.result.identityId,
    resultBindingId: state.bindingId });
  return state;
}

/**
 * §3.7: the replayed answer, after the CURRENT binding is re-checked.
 *
 * A stored outcome is not a permission, and a stored ROW is not an answer either. Before
 * replying the server re-reads what the contract requires:
 *   * the binding named by the outcome is still the endpoint's ACTIVE binding;
 *   * the identity it belongs to is the one the result names (`result_id` for Б1/NEW);
 *   * for a CONTINUED/ISOLATED outcome the DECISION row still exists — its rule and reason
 *     are copied back, never guessed. A missing decision row is an inconsistent journal, and
 *     `NOT_READY` is the honest answer: defaulting to "B1" or "NEW" would invent a decision
 *     the server never made.
 */
async function replay(client: PoolClient, ports: ContinuationPorts, stored: StoredCommandResult,
  number: ResolvedNumber, presented: { readonly connectionId: string; readonly subject: string }):
  Promise<ContinuationState> {
  if (stored.resultBindingId === null) { return deny('BINDING_REVOKED'); }
  /*
   * The endpoint is resolved from the PRESENTED account, not from the stored binding: a
   * replay answers the account that is calling NOW. If the stored result belongs to another
   * endpoint of the same connection, the caller is asking for somebody else's outcome.
   */
  const { rows: [presentedEndpoint] } = await client.query<{ id: string; state: string }>(
    'SELECT id,state FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR UPDATE',
    [presented.connectionId, presented.subject]);
  if (!presentedEndpoint || presentedEndpoint.state !== 'ACTIVE') { return deny('BINDING_REVOKED'); }
  let period = await openPeriodOf(client, number);
  let binding = await activeBindingOf(client, presentedEndpoint.id);
  const identityIdsToLock: string[] = [];
  if (binding) { identityIdsToLock.push(binding.identityId); }
  if (period) { identityIdsToLock.push(period.identityId); }
  if (identityIdsToLock.length > 0) {
    await lockIdentityKeys(client, identityIdsToLock);
    period = await openPeriodOf(client, number);
    binding = await activeBindingOf(client, presentedEndpoint.id);
  }
  if (ports.revocationGate) {
    if (binding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', binding.id, 'BINDING_REVOKED');
    }
    if (period) {
      await ports.revocationGate.assertScopeResolved(client, 'NUMBER', period.id, 'NOT_FOUND');
    }
  }
  const { rows: [bindingRow] } = await client.query<{ endpoint_id: string }>(
    'SELECT endpoint_id FROM foundation.endpoint_bindings WHERE id=$1', [stored.resultBindingId]);
  if (!bindingRow || bindingRow.endpoint_id !== presentedEndpoint.id) { return deny('BINDING_REVOKED'); }
  // A revoked or replaced binding ends the replay with the same neutral refusal an
  // unbound endpoint gets, so the answer is not an oracle (§3.5, D9).
  if (!binding || binding.id !== stored.resultBindingId) { return deny('BINDING_REVOKED'); }
  /*
   * §3.7: the replay answers only while the binding still stands for the SAME NUMBER. A number
   * change performed from ANOTHER endpoint of the same identity keeps this binding's id and
   * version (§5.3: "старое доказательство другого endpoint не проходит"), so a stored decision
   * could otherwise be handed back for a number the account no longer presents — while the very
   * same proof is refused by Б1.
   */
  const boundDigest = await bindingNumberDigest(client, binding);
  if (boundDigest === undefined || !boundDigest.equals(number.digest)) { return deny('BINDING_REVOKED'); }

  let rule: ContinuationRule;
  let reason: ContinuationReason;
  if (stored.outcome === 'CONTINUED' || stored.outcome === 'ISOLATED') {
    const { rows: [decision] } = await client.query<{ rule: ContinuationRule; reason: ContinuationReason;
      identity_id: string | null; created_identity_id: string | null; number_digest: Buffer }>(
      `SELECT rule,reason,identity_id,created_identity_id,number_digest
        FROM foundation.identity_continuations WHERE id=$1`, [stored.resultId]);
    // An inconsistent journal is refused, never repaired by a guess.
    if (!decision) { return deny('NOT_READY'); }
    // The decision must still be about THIS number and THIS identity: a journal row whose
    // referenced decision moved would otherwise answer for somebody else's history.
    if (!decision.number_digest.equals(number.digest)) { return deny('BINDING_REVOKED'); }
    const decidedIdentity = decision.identity_id ?? decision.created_identity_id;
    if (decidedIdentity !== binding.identityId) { return deny('BINDING_REVOKED'); }
    rule = decision.rule;
    reason = decision.reason;
  } else if (stored.outcome === 'EXISTING') {
    rule = 'B1';
    reason = 'CURRENT_BINDING';
  } else {
    rule = 'NEW';
    reason = 'NEW_HISTORY';
  }
  // For Б1/NEW the result names the IDENTITY; it must be the binding's identity.
  if (stored.outcome === 'EXISTING' || stored.outcome === 'CREATED') {
    if (stored.resultId !== binding.identityId) { return deny('BINDING_REVOKED'); }
  }
  return { result: { outcome: stored.outcome as ContinuationOutcome, rule, reason,
    identityId: binding.identityId, bindingId: binding.id, bindingVersion: binding.version, replayed: true },
  identityCreated: false, numberId: null, isolatedDecisionId: null, decisionId: null, number,
  proofId: '', endpointId: bindingRow.endpoint_id, bindingId: binding.id };
}

/** The number lock space, re-exported so a caller can assert the one constant. */
export const CONTINUATION_NUMBER_LOCK_SPACE = NUMBER_LOCK_SPACE;

/* -------------------------------------------------------------------------- */
/* Б4 · the staff-reviewed reissue record (§3.4)                              */
/* -------------------------------------------------------------------------- */

/**
 * The reviewed manual verdict of a reissue.
 *
 * §3.4: the manager of the request's own city records a reissue after the new owner's
 * contact and a manual check. The verdict is IMMUTABLE and bound to every element it
 * decided about — the staff member, the city, the request, the new endpoint, the number
 * digest, the key id and the SPECIFIC previous ownership period — so the same verdict
 * can never be applied to the next period or to another request.
 *
 * The contract names this as a trusted port ("В T вердикт выдаёт тестовый порт ручной
 * проверки"): no setting and no request body can provide a default implementation, and a
 * customer's statement plus a proof of control over the number is NOT a verdict.
 */
export interface ReissueVerdict {
  readonly staffId: string;
  readonly cityId: string;
  readonly requestId: string;
  readonly endpointId: string;
  readonly numberDigest: Buffer;
  readonly digestKeyId: string;
  /** The EXACT previous period the verdict is about. */
  readonly oldNumberId: string;
  readonly evidenceRef: string;
}

export interface ReissueEvidencePort {
  /** The verdict for this exact tuple, or nothing when no manual check authorises it. */
  verify(client: PoolClient, input: {
    readonly evidenceRef: string;
    readonly staffId: string;
    readonly requestId: string;
    readonly endpointId: string;
    readonly numberDigest: Buffer;
    readonly digestKeyId: string;
    readonly oldNumberId: string;
    readonly cityId: string;
  }): Promise<ReissueVerdict | undefined>;
  /** The one place that decides whether this staff member may act in this city. */
  permitsCity(client: PoolClient, staffId: string, cityId: string): Promise<boolean>;
}

export interface RecordReissueInput {
  readonly requestId: string;
  readonly newOwnerClaim: ChannelClaim;
  readonly evidenceRef: string;
  readonly key: string;
  readonly staffId: string;
  readonly preparedFences?: readonly PreparedRevocationFence[];
}

export interface RecordReissueResult {
  readonly replayed: boolean;
  readonly newIdentityId: string;
  readonly newNumberId: string;
  readonly oldNumberId: string;
}

/**
 * The binding mode of an endpoint on one platform (§2.7, §4.5).
 *
 * One rule for the whole slice: Telegram is unrestricted by the platform, MAX may be
 * `ALLOWED` only through a LIVE `CROSS_CHANNEL_IDENTITY` consent of THIS endpoint on the
 * CURRENT edition of the document, and everything else is local. `recordReissue` and the
 * number-change path both need it, so it lives here rather than being re-typed — a second
 * copy is how one path hands out an access the other refuses.
 */
export async function bindingModeOf(client: PoolClient, provider: 'TG' | 'VK' | 'MAX',
  endpointId: string): Promise<{ readonly mode: 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';
    readonly basis: 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT' | null;
    readonly consentId: string | null }> {
  if (provider === 'TG') {
    return { mode: 'ALLOWED', basis: 'PLATFORM_UNRESTRICTED', consentId: null };
  }
  if (provider === 'MAX') {
    const { rows: [consent] } = await client.query<{ id: string }>(`
      SELECT consent.id FROM foundation.consent_records consent
        JOIN foundation.legal_documents document ON document.id=consent.document_id
      WHERE consent.channel_endpoint_id=$1 AND consent.purpose='CROSS_CHANNEL_IDENTITY'
        AND consent.action='GIVEN' AND consent.source='CHANNEL'
        AND document.purpose=consent.purpose AND document.kind='CONSENT_FORM'
        AND document.current_version_id=consent.document_version_id
        AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id=consent.id)
      ORDER BY consent.occurred_at DESC, consent.id DESC LIMIT 1 FOR SHARE OF document`, [endpointId]);
    if (consent) { return { mode: 'ALLOWED', basis: 'CUSTOMER_CONSENT', consentId: consent.id }; }
    return { mode: 'CONSENT_REQUIRED', basis: null, consentId: null };
  }
  return { mode: 'LOCAL_ONLY', basis: null, consentId: null };
}
/**
 * §3.4: record that a number changed hands, atomically.
 *
 * The order of the writes is the contract's, and each step exists for a reason:
 *   1. the reviewed verdict is verified against the tuple read UNDER the locks, so a
 *      verdict for another period or another request cannot be replayed;
 *   2. the expected previous period is closed EXACTLY once with `REISSUED` (D57 — this
 *      is also the signal every later decision reads);
 *   3. the previous identity's bindings AND the isolated bindings created for this number
 *      are revoked, so a former holder's session stops working immediately;
 *   4. the new owner's identity gets an OPEN period, reusing an existing isolated history
 *      of the SAME endpoint when the new owner already created requests before the
 *      review — otherwise those requests would be orphaned;
 *   5. the audit row is written in the same transaction, with the basis and the reviewer.
 *
 * The source attribution of existing requests is NOT rewritten: provenance is immutable
 * (§1.1 rule 5).
 */
export async function recordReissue(client: PoolClient, ports: ContinuationPorts & {
  readonly reissueEvidence?: ReissueEvidencePort;
}, input: RecordReissueInput): Promise<RecordReissueResult> {
  const { context, proof } = input.newOwnerClaim;
  // §3.7: same durability guarantee as every other state-changing command of the slice.
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const number = requireProof(ports.ring, context, proof);
  const before = await reissueParticipants(client, context, number);
  const connectionIds = [...new Set([context.connectionId, ...before.map((endpoint) => endpoint.connection_id)])].sort();
  for (const id of connectionIds) {
    await client.query('SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))', [id]);
  }
  const connection = await lockContinuationConnection(client, context);
  await lockContinuationNumber(client, number);
  const endpointKeys = new Map<string, { connectionId: string; subject: string }>();
  for (const endpoint of [...before, { connection_id: connection.id, subject: context.subject }]) {
    endpointKeys.set(`${endpoint.connection_id}|${endpoint.subject}`,
      { connectionId: endpoint.connection_id, subject: endpoint.subject });
  }
  const orderedEndpoints = [...endpointKeys].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [, endpoint] of orderedEndpoints) {
    await lockContinuationEndpoint(client, endpoint);
  }
  const current = await reissueParticipants(client, context, number);
  if (!sameReissueParticipants(before, current)) { throw new ReissueParticipantsChanged(); }
  const targetEndpointIds = current
    .filter((ep) => ep.connection_id === connection.id && ep.subject === context.subject)
    .map((ep) => ep.id);
  const otherEndpointIds = current
    .filter((ep) => !(ep.connection_id === connection.id && ep.subject === context.subject))
    .map((ep) => ep.id);
  if (otherEndpointIds.length > 0) {
    await client.query(`SELECT id FROM foundation.channel_endpoints WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`,
      [otherEndpointIds]);
  }
  if (targetEndpointIds.length > 0) {
    await client.query(`SELECT id FROM foundation.channel_endpoints WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`,
      [targetEndpointIds]);
  }
  let period = await openPeriodOf(client, number);
  const bindingIds = current.flatMap((endpoint) => endpoint.binding_id ? [endpoint.binding_id] : []);
  await client.query(`SELECT id FROM foundation.endpoint_bindings WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [bindingIds]);
  if (!sameReissueParticipants(current, await reissueParticipants(client, context, number))) {
    throw new ReissueParticipantsChanged();
  }
  if (targetEndpointIds.length === 0) {
    // First contact for target (connection, subject): insert/lock at Step 3 BEFORE Steps 5, 7!
    await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
      VALUES ($1,$2,$3,'ACTIVE')
      ON CONFLICT (connection_id,subject) DO NOTHING`,
    [randomUUID(), connection.id, context.subject]);
    await client.query(`SELECT id FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR NO KEY UPDATE`,
      [connection.id, context.subject]);
  }
  // 04 §3.3 step 5: serialize with group membership/settings/consent after endpoint & binding locks.
  const reissueIdentities = [
    ...(period ? [period.identityId] : []),
    ...current.flatMap((endpoint) => (endpoint.identity_id ? [endpoint.identity_id] : [])),
  ];
  if (reissueIdentities.length > 0) {
    await lockIdentityKeys(client, reissueIdentities);
    period = await openPeriodOf(client, number);
  }

  // The request supplies the operation's city and is locked before the command key.
  const { rows: [request] } = await client.query<{ id: string; city_id: string;
    origin_endpoint_id: string | null }>(`SELECT request.id,request.city_id,
      (SELECT origin.endpoint_id FROM foundation.request_channel_origins origin
        WHERE origin.request_id=request.id) AS origin_endpoint_id
      FROM foundation.requests request WHERE request.id=$1 FOR SHARE OF request`, [input.requestId]);
  if (!request) { return deny('NOT_FOUND'); }
  const actorScope = staffActorScope(input.staffId, request.city_id);
  const key = journalKey(ports.ring, 'RECORD_REISSUE', actorScope, input.key);
  /*
   * The intent names EVERY element the operation is about, including the trusted platform
   * account as the CANONICAL pair (connection, subject): the same subject on two different
   * connections is a different platform account, so it must be a different intention and
   * never a replay of this one.
   */
  const intent = { requestId: input.requestId, numberDigest: number.digest.toString('hex'),
    evidenceRef: input.evidenceRef, connectionId: context.connectionId, endpointSubject: context.subject };
  const fingerprint = journalFingerprint(ports.ring, 'RECORD_REISSUE', actorScope, intent);
  await lockCommandKey(client, 'RECORD_REISSUE', actorScope, input.key);
  const stored = await findCommandResult(client, 'RECORD_REISSUE', actorScope, key.keyDigest);
  if (stored) {
    if (!fingerprintMatches(ports.ring, 'RECORD_REISSUE', actorScope, stored.fingerprintKeyId,
      intent, stored.fingerprint)) { return deny('IDEMPOTENCY_KEY_REUSED'); }
    return await replayReissue(client, ports, { stored, staffId: input.staffId,
      cityId: request.city_id, subject: context.subject, connectionId: connection.id, period });
  }

  // The target endpoint row was already locked FOR NO KEY UPDATE (or created) at Step 3.
  const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(`SELECT id, state
    FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2`,
  [connection.id, context.subject]);
  if (!endpoint) { return deny('CHANNEL_NOT_READY'); }
  if (endpoint.state !== 'ACTIVE') { return deny('CHANNEL_PROOF_REQUIRED'); }
  // Channel requests already carry immutable provenance. Staff-created requests instead
  // acquire their association through the trusted verdict for this request and endpoint.
  if (request.origin_endpoint_id !== null && request.origin_endpoint_id !== endpoint.id) {
    return deny('FORBIDDEN');
  }
  // The presentation is recorded as a proof row even though no request consumes it: the
  // manual verdict must be anchored to a proof the SERVER accepted, not to a claim.
  await recordProof(client, { id: randomUUID(), connectionId: connection.id,
    endpointId: endpoint.id, method: proof.method, senderLinkKind: proof.senderLink.kind, number,
    payloadSha256: proof.payloadSha256, issuedAt: proof.issuedAt,
    receivedAt: proof.admission.receivedAt, validUntil: proof.admission.validUntil });

  // The period the verdict is about: the OPEN one, locked before the binding and request rows.
  if (!period) { return deny('IDENTITY_CONFLICT'); }
  if (ports.revocationGate) {
    await ports.revocationGate.assertScopeResolved(client, 'NUMBER', period.id, 'IDENTITY_CONFLICT');
  }
  /*
   * The period must be the one this DIGEST names under the SAME digest key. A key rotation
   * leaves older periods findable by their own key, so a period found by `number_digest`
   * alone could belong to a different key space and to a different number value.
   */
  if (!period.digest.equals(number.digest) || period.digestKeyId !== number.keyId) {
    return deny('IDENTITY_CONFLICT');
  }

  const evidence = ports.reissueEvidence;
  if (!evidence) { return deny('NOT_READY'); }
  if (!await evidence.permitsCity(client, input.staffId, request.city_id)) { return deny('FORBIDDEN'); }
  const verdict = await evidence.verify(client, { evidenceRef: input.evidenceRef,
    staffId: input.staffId, requestId: request.id, endpointId: endpoint.id,
    numberDigest: number.digest, digestKeyId: number.keyId, oldNumberId: period.id,
    cityId: request.city_id });
  // Every field is compared, not trusted: a verdict issued for another period, request,
  // endpoint, number or evidence reference must not close this one.
  if (!verdict || verdict.staffId !== input.staffId || verdict.cityId !== request.city_id
    || verdict.requestId !== request.id || verdict.endpointId !== endpoint.id
    || verdict.oldNumberId !== period.id || verdict.digestKeyId !== number.keyId
    || verdict.evidenceRef !== input.evidenceRef
    || !Buffer.isBuffer(verdict.numberDigest) || !verdict.numberDigest.equals(number.digest)) {
    return deny('FORBIDDEN');
  }

  const oldIdentityId = period.identityId;
  /*
   * The new owner may ALREADY have a separate history of this endpoint — the case §3.4
   * names explicitly: they presented the number before the review and were isolated.
   * It is detected BEFORE `T0` and before any revocation, because that very binding is the
   * one that must be REPLACED by a new version rather than revoked: revoking it first would
   * orphan the requests the new owner created in the meantime. `isolatedHistoryOf` locks
   * the row `FOR UPDATE`, so `T0` is taken after this lock, as §3.6 requires.
   */
  const isolated = await isolatedHistoryOf(client, endpoint.id, number.digest);
  const active = await activeBindingOf(client, endpoint.id);
  if (active && active.id !== isolated?.bindingId) { return deny('IDENTITY_CONFLICT'); }
  if (!isolated && await everBound(client, endpoint.id)) { return deny('BINDING_REVOKED'); }
  const revokedBindingIds = current.flatMap((participant) => participant.binding_id
    && participant.binding_id !== isolated?.bindingId ? [participant.binding_id] : []).sort();
  if (ports.revocationGate) {
    for (const bId of revokedBindingIds) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', bId, 'BINDING_REVOKED');
    }
  }
  const mode = await bindingModeOf(client, connection.provider, endpoint.id);
  // `T0` after EVERY lock of the operation, including the revocation set.
  const t0 = await decisionClock(client);
  // 2. Close the previous period exactly once. The guard of 025 refuses a second close,
  //    so a concurrent reissue of the same period cannot pass this line twice.
  await recordRevocationFence(client, ports, input.preparedFences, {
    scopeKind: 'NUMBER',
    scopeId: period.id,
    fenceKind: 'NUMBER_REISSUED',
    fenceValue: 'REISSUED',
  });
  const closed = await client.query(`UPDATE foundation.phone_identity_numbers
      SET valid_to=$2, ended_reason='REISSUED' WHERE id=$1 AND valid_to IS NULL`,
  [period.id, t0]);
  if (closed.rowCount !== 1) { return deny('IDENTITY_CONFLICT'); }

  // 3. Revoke the former holder's access, EXACTLY the rows locked above. The reused binding
  //    of the new owner is excluded by id — it is replaced, not revoked, so its identity
  //    keeps its history and its earlier requests keep their owner.
  for (const bindingId of revokedBindingIds) {
    await recordRevocationFence(client, ports, input.preparedFences, {
      scopeKind: 'BINDING',
      scopeId: bindingId,
      fenceKind: 'REVOKED',
      fenceValue: 'NUMBER_REISSUED',
    });
    const revoked = await client.query(`UPDATE foundation.endpoint_bindings
        SET state='REVOKED', revoke_reason='NUMBER_REISSUED' WHERE id=$1 AND state='ACTIVE'`,
    [bindingId]);
    if (revoked.rowCount !== 1) { return deny('IDENTITY_CONFLICT'); }
    await revokeOpenIntakeDrafts(client, bindingId);
  }

  // 4. The new owner's identity: the reused isolated one, or a fresh identity.
  let newIdentityId: string;
  if (isolated) {
    newIdentityId = isolated.identityId;
  } else {
    newIdentityId = randomUUID();
    await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [newIdentityId]);
  }

  // The new period opens at the SAME T0 the previous one closed at: ownership moved at one
  // instant, and `INSERT(valid_from)` is the one widened runtime write of 032.
  const newNumberId = randomUUID();
  const { e164 } = number;
  const plaintext = Buffer.from(JSON.stringify({ number: e164 }), 'utf8');
  try {
    const { sealManagedPayload } = await import('../crypto/payload-cipher.js');
    const ref = { environment: ports.keySlots.environment, requestId: newIdentityId, cellId: newNumberId,
      kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ports.ring, plaintext);
    await ports.keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    await client.query(`INSERT INTO foundation.phone_identity_numbers
        (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,
          aad_context,valid_from)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [newNumberId, newIdentityId, number.digest, number.keyId, sealed.keyId, sealed.nonce,
      sealed.ciphertext, sealed.authTag, sealed.aadContext, t0]);
  } finally { plaintext.fill(0); }

  const bindingId = randomUUID();
  // The reused isolated binding is replaced by the next VERSION of the same endpoint and
  // identity (§3.4). The old row is only REVOKED — `binding_version` is not updatable by the
  // runtime, and it does not need to be: the successor row carries `version + 1`, which is
  // what a reader compares. Revoking happens last, right before the insert, so the
  // one-ACTIVE-binding index is never violated.
  if (isolated) {
    await ports.revocationGate?.assertScopeResolved(client, 'BINDING', isolated.bindingId, 'BINDING_REVOKED');
    await recordRevocationFence(client, ports, input.preparedFences, {
      scopeKind: 'BINDING',
      scopeId: isolated.bindingId,
      fenceKind: 'REVOKED',
      fenceValue: 'NUMBER_REISSUED',
    });
    await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',
        revoke_reason='NUMBER_REISSUED' WHERE id=$1 AND state='ACTIVE'`, [isolated.bindingId]);
    await revokeOpenIntakeDrafts(client, isolated.bindingId);
  }
  const nextVersion = await allocateBindingVersion(client, endpoint.id);
  await client.query(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
      VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7)`,
  [bindingId, endpoint.id, newIdentityId, nextVersion,
    mode.mode, mode.basis, mode.consentId]);

  // 5. The audit row, with the reviewed basis and the reviewer, in the same transaction.
  const eventId = randomUUID();
  await client.query(`INSERT INTO foundation.number_reissue_events
      (id,number_digest,digest_key_id,old_identity_id,old_number_id,new_identity_id,new_number_id,basis,
        evidence_ref,staff_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'STAFF_EVIDENCE',$8,$9)`,
  [eventId, number.digest, number.keyId, oldIdentityId, period.id, newIdentityId, newNumberId,
    verdict.evidenceRef, input.staffId]);
  // No `identity_continuations` row is written here. That table records what a PRESENTED
  // endpoint was decided to be (§3.3–§3.5); this operation decided about OWNERSHIP, and its
  // record is the reissue event above plus the closed and opened periods. Writing a
  // `B4 / ISOLATED` row would also be wrong in shape: an isolated decision must name the
  // isolated binding, and here the new identity OWNS the number rather than being isolated
  // from it. The B4/ISOLATED row is written later, by the resolver, for a DIFFERENT
  // endpoint that presents the same reissued number (§3.4 last paragraph).
  //
  // The new identity's activity is deliberately NOT touched here: the reissue is a STAFF
  // action, and core §10 rule 3 excludes staff actions from a customer's activity. The
  // first qualified action of the new owner moves the clock, as it does for every account.

  await recordCommandResult(client, { operation: 'RECORD_REISSUE', actorScope, keyDigest: key.keyDigest,
    keyId: fingerprint.keyId, fingerprint: fingerprint.fingerprint, outcome: 'RECORDED',
    resultId: eventId, resultBindingId: bindingId });
  return { replayed: false, newIdentityId, newNumberId, oldNumberId: period.id };
}

/** The transaction owner can retry after releasing an obsolete set of locks. */
export class ReissueParticipantsChanged extends RequestFailure {
  constructor() { super('IDENTITY_CONFLICT'); }
}

interface ReissueParticipant {
  readonly id: string;
  readonly connection_id: string;
  readonly subject: string;
  readonly binding_id: string | null;
  readonly identity_id: string | null;
}

async function reissueParticipants(client: PoolClient, context: P07ChannelContext,
  number: ResolvedNumber): Promise<readonly ReissueParticipant[]> {
  /*
   * A `CONSENT_CHANGED` successor of an isolated binding is still that isolated history,
   * so the participant test walks the consent lineage inline (no `044` SQL function: the
   * pre-`044` fixtures must stay green).
   */
  const { rows } = await client.query<ReissueParticipant>(`SELECT e.id,e.connection_id,e.subject,b.id AS binding_id,b.identity_id
    FROM foundation.channel_endpoints e
    LEFT JOIN foundation.endpoint_bindings b ON b.endpoint_id=e.id AND b.state='ACTIVE'
    WHERE (e.connection_id=$1 AND e.subject=$2)
      OR EXISTS (SELECT FROM foundation.phone_identity_numbers p WHERE p.identity_id=b.identity_id
        AND p.valid_to IS NULL AND p.number_digest=$3 AND p.digest_key_id=$4)
      OR EXISTS (
        WITH RECURSIVE binding_lineage(binding_id, depth) AS (
          SELECT b.id, 0
          UNION ALL
          SELECT change.old_binding_id, lineage.depth + 1
            FROM foundation.channel_binding_consent_changes change
            JOIN binding_lineage lineage ON lineage.binding_id=change.new_binding_id
            JOIN foundation.endpoint_bindings previous
              ON previous.id=change.old_binding_id
             AND previous.endpoint_id=change.endpoint_id
             AND previous.identity_id=change.identity_id
             AND previous.state='REVOKED'
             AND previous.revoke_reason='CONSENT_CHANGED'
           WHERE lineage.depth < 32
        )
        SELECT FROM foundation.identity_continuations decision
         WHERE decision.outcome='ISOLATED' AND decision.number_digest=$3
           AND decision.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage))
    ORDER BY e.id`, [context.connectionId, context.subject, number.digest, number.keyId]);
  return rows;
}

function sameReissueParticipants(expected: readonly ReissueParticipant[], current: readonly ReissueParticipant[]): boolean {
  return expected.length === current.length && expected.every((endpoint, index) => {
    const actual = current[index];
    return actual?.id === endpoint.id && actual.binding_id === endpoint.binding_id
      && actual.connection_id === endpoint.connection_id && actual.subject === endpoint.subject;
  });
}

/**
 * §3.7: the replayed reissue, re-read against the CURRENT state.
 *
 * A stored outcome is not a permission. Before answering, the server re-checks what the
 * contract requires for THIS actor and THIS state:
 *   * the actor still holds the capability in the request's city;
 *   * the endpoint the operation was about still exists for this trusted account;
 *   * the binding the outcome produced is still the ACTIVE binding of that endpoint;
 *   * the period locked for the presented number is still the one it opened.
 *
 * Any mismatch ends the replay with a neutral refusal: a revoked or superseded outcome
 * must never be handed back as if it were still true.
 */
async function replayReissue(client: PoolClient, ports: ContinuationPorts & {
  readonly reissueEvidence?: ReissueEvidencePort;
}, input: { readonly stored: StoredCommandResult; readonly staffId: string; readonly cityId: string;
  readonly subject: string; readonly connectionId: string; readonly period: OpenPeriod | undefined }): Promise<RecordReissueResult> {
  const { rows: [event] } = await client.query<{ old_number_id: string; new_number_id: string;
    new_identity_id: string }>(`SELECT old_number_id,new_number_id,new_identity_id
      FROM foundation.number_reissue_events WHERE id=$1`, [input.stored.resultId]);
  if (!event) { return deny('BINDING_REVOKED'); }
  const evidence = ports.reissueEvidence;
  if (!evidence || !await evidence.permitsCity(client, input.staffId, input.cityId)) {
    return deny('FORBIDDEN');
  }
  // The endpoint must still be ACTIVE: a revoked platform account is not a live target, and
  // answering its stored outcome would hand access back to a closed account (§3.7).
  const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(
    'SELECT id,state FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR SHARE',
    [input.connectionId, input.subject]);
  if (!endpoint || endpoint.state !== 'ACTIVE') { return deny('BINDING_REVOKED'); }
  // The binding the outcome produced must still be the endpoint's ACTIVE binding.
  const binding = await activeBindingOf(client, endpoint.id);
  if (!binding || binding.id !== input.stored.resultBindingId || binding.identityId !== event.new_identity_id) {
    return deny('BINDING_REVOKED');
  }
  if (input.period?.id !== event.new_number_id || input.period.identityId !== event.new_identity_id) {
    return deny('BINDING_REVOKED');
  }
  if (ports.revocationGate) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', binding.id, 'BINDING_REVOKED');
    await ports.revocationGate.assertScopeResolved(client, 'NUMBER', input.period.id, 'BINDING_REVOKED');
  }
  return { replayed: true, newIdentityId: event.new_identity_id, newNumberId: event.new_number_id,
    oldNumberId: event.old_number_id };
}

/**
 * The endpoint's isolated history, if it has one: an ACTIVE binding whose identity holds NO
 * open period AND that was created by an `ISOLATED` decision for THIS number digest.
 *
 * The decision is required, not merely the absence of a period: a binding without a period
 * could also be a half-written state or a binding of another number, and §3.4 lets the
 * reissue reuse only a history that the rules themselves created for this very number.
 */
export async function isolatedHistoryOf(client: PoolClient, endpointId: string,
  numberDigest: Buffer): Promise<{
  readonly identityId: string; readonly bindingId: string; readonly version: number } | undefined> {
  /*
   * The binding must stand for an `ISOLATED` decision of THIS number, either directly or
   * through the `CONSENT_CHANGED` lineage its root created (a `'GIVEN'`/`'DECLINED'` edge
   * still preserves the isolated history). The recursive walk is inline so it also works
   * on a database that has not applied migration `044`.
   */
  const { rows: [row] } = await client.query<{ identity_id: string; id: string; binding_version: number }>(
    `SELECT b.identity_id,b.id,b.binding_version
      FROM foundation.endpoint_bindings b
      WHERE b.endpoint_id=$1 AND b.state='ACTIVE'
        AND NOT EXISTS (SELECT FROM foundation.phone_identity_numbers n
                        WHERE n.identity_id=b.identity_id AND n.valid_to IS NULL)
        AND EXISTS (
          WITH RECURSIVE binding_lineage(binding_id, depth) AS (
            SELECT b.id, 0
            UNION ALL
            SELECT change.old_binding_id, lineage.depth + 1
              FROM foundation.channel_binding_consent_changes change
              JOIN binding_lineage lineage ON lineage.binding_id=change.new_binding_id
              JOIN foundation.endpoint_bindings previous
                ON previous.id=change.old_binding_id
               AND previous.endpoint_id=change.endpoint_id
               AND previous.identity_id=change.identity_id
               AND previous.state='REVOKED'
               AND previous.revoke_reason='CONSENT_CHANGED'
             WHERE lineage.depth < 32
          )
          SELECT FROM foundation.identity_continuations decision
           WHERE decision.outcome='ISOLATED' AND decision.number_digest=$2
             AND decision.created_identity_id=b.identity_id
             AND decision.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage))
      FOR UPDATE OF b`, [endpointId, numberDigest]);
  return row && { identityId: row.identity_id, bindingId: row.id, version: row.binding_version };
}
