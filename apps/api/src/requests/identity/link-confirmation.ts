/** P07-02b §4: one-time confirmation between an isolated and a previous account.
 * The caller supplies an authenticated channel context and owns the transaction.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import { activeKey, keyById } from '../crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../crypto/payload-cipher.js';
import { recordProof, requireProof, touchIdentityActivity } from '../intake/channel.js';
import type { ResolvedNumber } from '../intake/channel.js';
import { deny, RequestFailure } from '../intake/errors.js';
import {
  activityOf, bindingModeOf, channelActorScope, decisionClock, findCommandResult, fingerprintMatches,
  isolatedHistoryOf, journalFingerprint, journalKey, lockActiveBindings, lockCommandKey, lockContinuationConnection,
  lockContinuationEndpoint, lockContinuationNumber, lockIdentityKeys, openPeriodOf, recordCommandResult,
  recordContinuation, recordRevocationFence, revokeOpenIntakeDrafts,
} from './continuation.js';
import type {
  ActiveBinding, ChannelClaim, CommandOperation, CommandOutcome, ContinuationPorts, OpenPeriod,
  PreparedRevocationFence,
} from './continuation.js';

const HANDOFF_PURPOSE = 'p07-b31-handoff-v1';
const HANDOFF_TTL_MS = 10 * 60_000;
const CONFIRMATION_TTL_MINUTES = 15;
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const DIGEST = /^[\da-f]{64}$/;
const KEY_ID = /^[\da-zA-Z][\da-zA-Z._-]{3,63}$/;
const BASE64URL = /^[\da-zA-Z_-]+$/;

type Handoff = {
  readonly purpose: typeof HANDOFF_PURPOSE;
  readonly id: string;
  readonly expiresAt: number;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly numberDigest: string;
  readonly numberKeyId: string;
};

type Endpoint = {
  readonly id: string;
  readonly connection_id: string;
  readonly subject: string;
  readonly state: string;
};
type Participant = Endpoint & {
  readonly provider: P07ChannelContext['provider'];
  readonly environment: P07ChannelContext['environment'];
};
type Confirmation = {
  readonly id: string;
  readonly new_endpoint_id: string;
  readonly old_endpoint_id: string;
  readonly new_binding_id: string;
  readonly old_binding_id: string;
  readonly new_binding_version: number;
  readonly old_binding_version: number;
  readonly number_period_id: string;
  readonly number_digest: Buffer;
  readonly handoff_digest: Buffer;
  readonly expires_at: string;
  readonly state: 'ISSUED' | 'REVOKED' | 'EXPIRED' | 'CONSUMED';
  readonly result_binding_id: string | null;
};

export interface LinkConfirmationIssueInput {
  readonly context: P07ChannelContext;
  readonly pairHandle: string;
  readonly key: string;
}
export interface LinkConfirmationIssueResult {
  readonly confirmationId: string;
  readonly expiresAt: string;
  readonly windowEnd: string;
}
export interface LinkConfirmationCommandInput {
  readonly context: P07ChannelContext;
  readonly confirmationId: string;
  readonly key: string;
  readonly preparedFences?: readonly PreparedRevocationFence[];
}
export interface LinkProofPresentationInput {
  readonly confirmationId: string;
  readonly claim: ChannelClaim;
}
export interface LinkConfirmationCompleteResult {
  readonly outcome: 'CONTINUED';
  readonly rule: 'B31';
  readonly reason: 'PRIOR_ACCOUNT_CONFIRMED';
  readonly identityId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly replayed: boolean;
}

/** Marker, not permission to commit arbitrary work. Raised when the terminal UPDATE is the
 * command's only mutation. With a dedicated transaction containing no other writes, the owner
 * may commit just that transition and then report the neutral refusal. Any rollback leaves the
 * request unchanged and grants no access; ordinary failures always require rollback. */
export class LinkConfirmationTerminalFailure extends RequestFailure {}

function makeHandle(ports: ContinuationPorts, handoff: Handoff): string {
  const canonicalIntent = canonicalJson(handoff);
  const key = activeKey(ports.ring, 'IDEMPOTENCY_HMAC');
  const { digest } = idempotencyHmac({ ring: ports.ring, namespace: HANDOFF_PURPOSE, canonicalIntent });
  const encryptionKey = handoffEncryptionKey(key.material);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(Buffer.from(key.keyId, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(canonicalIntent, 'utf8'), cipher.final()]);
    return `${Buffer.from(key.keyId).toString('base64url')}.${Buffer.concat([
      iv, cipher.getAuthTag(), digest, ciphertext,
    ]).toString('base64url')}`;
  } finally { encryptionKey.fill(0); }
}

function handoffEncryptionKey(material: Buffer): Buffer {
  // Independent subkey and namespace from the MAC over the canonical intent.
  return Buffer.from(hkdfSync('sha256', material, Buffer.alloc(0), `${HANDOFF_PURPOSE}:encryption`, 32));
}

function parseHandle(ports: ContinuationPorts, handle: string): Handoff {
  if (typeof handle !== 'string' || handle.length > 1024) { return deny('HISTORY_NOT_AVAILABLE'); }
  const [kid, body, extra] = handle.split('.');
  if (!kid || !body || extra !== undefined || !BASE64URL.test(kid) || !BASE64URL.test(body)) {
    return deny('HISTORY_NOT_AVAILABLE');
  }
  const keyId = Buffer.from(kid, 'base64url').toString('utf8');
  const bytes = Buffer.from(body, 'base64url');
  if (!KEY_ID.test(keyId) || bytes.length <= 60 || bytes.toString('base64url') !== body
    || Buffer.from(keyId).toString('base64url') !== kid) { return deny('HISTORY_NOT_AVAILABLE'); }
  let value: unknown;
  try {
    const key = keyById(ports.ring, 'IDEMPOTENCY_HMAC', keyId);
    const encryptionKey = handoffEncryptionKey(key.material);
    try {
      const cipher = createDecipheriv('aes-256-gcm', encryptionKey, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(keyId, 'utf8'));
      cipher.setAuthTag(bytes.subarray(12, 28));
      const canonicalIntent = Buffer.concat([cipher.update(bytes.subarray(60)), cipher.final()]).toString('utf8');
      if (!verifyIdempotencyHmac({ ring: ports.ring, keyId, namespace: HANDOFF_PURPOSE, canonicalIntent,
        digest: bytes.subarray(28, 60) })) { return deny('HISTORY_NOT_AVAILABLE'); }
      value = JSON.parse(canonicalIntent);
    } finally { encryptionKey.fill(0); }
  } catch { return deny('HISTORY_NOT_AVAILABLE'); }
  if (!isHandoff(value)) { return deny('HISTORY_NOT_AVAILABLE'); }
  return value;
}

function isHandoff(value: unknown): value is Handoff {
  return typeof value === 'object' && value !== null
    && 'purpose' in value && value.purpose === HANDOFF_PURPOSE
    && 'id' in value && typeof value.id === 'string' && UUID.test(value.id)
    && 'endpointId' in value && typeof value.endpointId === 'string' && UUID.test(value.endpointId)
    && 'bindingId' in value && typeof value.bindingId === 'string' && UUID.test(value.bindingId)
    && 'bindingVersion' in value && typeof value.bindingVersion === 'number'
    && Number.isSafeInteger(value.bindingVersion) && value.bindingVersion > 0
    && 'expiresAt' in value && typeof value.expiresAt === 'number' && Number.isSafeInteger(value.expiresAt)
    && 'numberDigest' in value && typeof value.numberDigest === 'string' && DIGEST.test(value.numberDigest)
    && 'numberKeyId' in value && typeof value.numberKeyId === 'string' && KEY_ID.test(value.numberKeyId);
}

const CONFIRMATION_COLUMNS = `id,new_endpoint_id,old_endpoint_id,new_binding_id,old_binding_id,
  new_binding_version,old_binding_version,number_period_id,number_digest,handoff_digest,state,result_binding_id,
  to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at`;

function sameAccount(a: P07ChannelContext, b: Participant): boolean {
  return a.connectionId === b.connection_id && a.subject === b.subject
    && a.provider === b.provider && a.environment === b.environment;
}

async function participants(client: PoolClient, newId: string,
  old: string | P07ChannelContext): Promise<{ newParty: Participant; oldParty: Participant }> {
  const { rows } = await client.query<Participant>(`SELECT e.id,e.connection_id,e.subject,e.state,c.provider,c.environment
    FROM foundation.channel_endpoints e JOIN foundation.channel_connections c ON c.id=e.connection_id
    WHERE e.id=$1 OR e.id=$2 OR (e.connection_id=$3 AND e.subject=$4)`,
  [newId, typeof old === 'string' ? old : null,
    typeof old === 'string' ? null : old.connectionId, typeof old === 'string' ? null : old.subject]);
  const newParty = rows.find((row) => row.id === newId);
  const oldParty = rows.find((row) => typeof old === 'string' ? row.id === old : sameAccount(old, row));
  if (!newParty || !oldParty || newParty.id === oldParty.id) { return deny('HISTORY_NOT_AVAILABLE'); }
  return { newParty, oldParty };
}

/** Continuation lock and open-period helpers use the digest alone, not plaintext. */
function digestOnly(digest: Buffer, keyId = ''): ResolvedNumber { return { digest, keyId, e164: '' }; }

async function lockPair(client: PoolClient, pair: Awaited<ReturnType<typeof participants>>,
  context: P07ChannelContext, number: ResolvedNumber): Promise<{
  readonly period: OpenPeriod | undefined;
  readonly newBinding: ActiveBinding | undefined;
  readonly oldBinding: ActiveBinding | undefined;
  readonly endpointsActive: boolean;
}> {
  const { newParty, oldParty } = pair;
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const ordered = [newParty, oldParty].sort((a, b) => compare(a.connection_id, b.connection_id)
    || compare(a.subject, b.subject) || compare(a.id, b.id));
  const connections = new Set<string>();
  for (const party of ordered) {
    if (connections.has(party.connection_id)) { continue; }
    connections.add(party.connection_id);
    const ownConnection = party.connection_id === context.connectionId;
    try {
      await lockContinuationConnection(client, ownConnection ? context : {
        connectionId: party.connection_id, provider: party.provider, subject: party.subject, environment: party.environment,
      });
    } catch (error) {
      if (!ownConnection && error instanceof RequestFailure && error.code === 'CHANNEL_NOT_READY') {
        return deny('HISTORY_NOT_AVAILABLE');
      }
      throw error;
    }
  }
  await lockContinuationNumber(client, number);
  for (const party of ordered) {
    await lockContinuationEndpoint(client, { connectionId: party.connection_id, subject: party.subject });
  }
  const { rows } = await client.query<Endpoint>(`SELECT id,connection_id,subject,state
    FROM foundation.channel_endpoints WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`,
  [[newParty.id, oldParty.id]]);
  if (rows.length !== 2 || ![newParty, oldParty].every((party) => rows.some((row) => row.id === party.id
    && row.connection_id === party.connection_id && row.subject === party.subject))) { return deny('NOT_READY'); }
  const period = await openPeriodOf(client, number);
  const bindings = await lockActiveBindings(client, [newParty.id, oldParty.id]);
  return { period, newBinding: bindings.get(newParty.id), oldBinding: bindings.get(oldParty.id),
    endpointsActive: rows.every((row) => row.state === 'ACTIVE') };
}

type PairState = Awaited<ReturnType<typeof lockPair>>;

function bindingsMatch(row: Confirmation, state: PairState): boolean {
  return state.endpointsActive && state.newBinding?.id === row.new_binding_id
    && state.newBinding.version === row.new_binding_version && state.oldBinding?.id === row.old_binding_id
    && state.oldBinding.version === row.old_binding_version;
}

function periodMatches(row: Confirmation, state: PairState): boolean {
  return state.period?.id === row.number_period_id && state.period.identityId === state.oldBinding?.identityId
    && state.period.digest.equals(row.number_digest);
}

async function lockIssuedCommand(client: PoolClient, ports: ContinuationPorts,
  operation: CommandOperation, context: P07ChannelContext, keyValue: string,
  intent: Readonly<Record<string, unknown>>) {
  const scope = channelActorScope(context.connectionId, context.subject);
  const key = journalKey(ports.ring, operation, scope, keyValue);
  await lockCommandKey(client, operation, scope, keyValue);
  const stored = await findCommandResult(client, operation, scope, key.keyDigest);
  if (stored && !fingerprintMatches(ports.ring, operation, scope, stored.fingerprintKeyId, intent, stored.fingerprint)) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
  return { stored, async record(outcome: CommandOutcome, resultId: string, resultBindingId: string | null = null) {
    const fingerprint = journalFingerprint(ports.ring, operation, scope, intent);
    await recordCommandResult(client, { operation, actorScope: scope, keyDigest: key.keyDigest,
      keyId: fingerprint.keyId, fingerprint: fingerprint.fingerprint, outcome, resultId, resultBindingId });
  } };
}

async function windowClock(client: PoolClient, endpointId: string, expiresAt: string | null = null) {
  const now = await decisionClock(client);
  const { rows: [row] } = await client.query<{ window_end: string; expires_at: string;
    expired: boolean; window_closed: boolean }>(`
    SELECT to_char(w.boundary AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS window_end,
      to_char(least(w.boundary,$4::timestamptz+make_interval(mins=>$3::integer)) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
      $4::timestamptz >= least(w.boundary,$2::timestamptz) AS expired,
      $4::timestamptz >= w.boundary AS window_closed
    FROM foundation.channel_endpoints e
    CROSS JOIN LATERAL (SELECT foundation.p07_add_calendar_months(e.first_seen_at,6) AS boundary) w
    WHERE e.id=$1`, [endpointId, expiresAt, CONFIRMATION_TTL_MINUTES, now]);
  return row ? { ...row, now } : deny('NOT_READY');
}

async function markTerminal(client: PoolClient, row: Confirmation, state: 'REVOKED' | 'EXPIRED'): Promise<void> {
  const result = await client.query(`UPDATE foundation.channel_link_confirmations SET state=$2
    WHERE id=$1 AND state='ISSUED'`, [row.id, state]);
  if (result.rowCount !== 1) { return deny('NOT_READY'); }
}

async function rejectTerminal(client: PoolClient, row: Confirmation, state: 'REVOKED' | 'EXPIRED'): Promise<never> {
  await markTerminal(client, row, state);
  throw new LinkConfirmationTerminalFailure(state === 'EXPIRED' ? 'HISTORY_NOT_AVAILABLE' : 'BINDING_REVOKED');
}

/** No historical owner lookup, proof registration, or journal write is done here. */
export async function prepareLinkHandoff(client: PoolClient, ports: ContinuationPorts,
  claim: ChannelClaim): Promise<{ readonly pairHandle: string }> {
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const { context, proof } = claim;
  const connection = await lockContinuationConnection(client, context);
  const number = requireProof(ports.ring, context, proof);
  await lockContinuationNumber(client, number);
  await lockContinuationEndpoint(client, { connectionId: connection.id, subject: context.subject });
  // The intake endpoint helper upserts; preparing a handle must not create or touch an endpoint.
  const { rows: [endpoint] } = await client.query<Endpoint>(`SELECT id,state FROM foundation.channel_endpoints
    WHERE connection_id=$1 AND subject=$2 FOR UPDATE`, [connection.id, context.subject]);
  if (endpoint?.state !== 'ACTIVE') { return deny('HISTORY_NOT_AVAILABLE'); }
  const binding = await isolatedHistoryOf(client, endpoint.id, number.digest);
  if (!binding) { return deny('HISTORY_NOT_AVAILABLE'); }
  if (ports.revocationGate) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', binding.bindingId, 'HISTORY_NOT_AVAILABLE');
  }
  const now = await decisionClock(client);
  return { pairHandle: makeHandle(ports, { purpose: HANDOFF_PURPOSE, id: randomUUID(),
    expiresAt: Date.parse(now) + HANDOFF_TTL_MS, endpointId: endpoint.id, bindingId: binding.bindingId,
    bindingVersion: binding.version, numberDigest: number.digest.toString('hex'), numberKeyId: number.keyId }) };
}

export async function issueLinkConfirmation(client: PoolClient, ports: ContinuationPorts,
  input: LinkConfirmationIssueInput): Promise<LinkConfirmationIssueResult> {
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const handle = parseHandle(ports, input.pairHandle);
  const pair = await participants(client, handle.endpointId, input.context);
  if (pair.newParty.environment !== pair.oldParty.environment) { return deny('HISTORY_NOT_AVAILABLE'); }
  const number = digestOnly(Buffer.from(handle.numberDigest, 'hex'), handle.numberKeyId);
  const state = await lockPair(client, pair, input.context, number);
  const isolated = await isolatedHistoryOf(client, pair.newParty.id, number.digest);
  if (ports.revocationGate) {
    if (isolated) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', isolated.bindingId, 'HISTORY_NOT_AVAILABLE');
    }
    if (state.oldBinding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', state.oldBinding.id, 'HISTORY_NOT_AVAILABLE');
    }
    if (state.period) {
      await ports.revocationGate.assertScopeResolved(client, 'NUMBER', state.period.id, 'HISTORY_NOT_AVAILABLE');
    }
  }
  const { rows: [existing] } = await client.query<Confirmation>(`SELECT ${CONFIRMATION_COLUMNS}
    FROM foundation.channel_link_confirmations WHERE new_endpoint_id=$1 AND state='ISSUED' FOR UPDATE`,
  [pair.newParty.id]);
  if (existing && (existing.old_endpoint_id !== pair.oldParty.id || !existing.number_digest.equals(number.digest))) {
    return deny('HISTORY_NOT_AVAILABLE');
  }
  const command = await lockIssuedCommand(client, ports, 'ISSUE_CONFIRMATION', input.context, input.key,
    { handoffId: handle.id });
  const digest = handoffDigest(handle);
  const clock = await windowClock(client, pair.newParty.id, existing?.expires_at);
  const tokenExpired = Date.parse(clock.now) >= handle.expiresAt;
  const canIssue = !tokenExpired && !clock.window_closed && state.endpointsActive
    && isolated !== undefined && isolated.bindingId === handle.bindingId && isolated.version === handle.bindingVersion
    && state.oldBinding !== undefined && state.period !== undefined && state.period.digestKeyId === number.keyId
    && state.period.identityId === state.oldBinding.identityId && state.period.identityId !== isolated.identityId;
  if (command.stored && (!existing || command.stored.resultId !== existing.id || command.stored.outcome !== 'ISSUED')) {
    return deny('HISTORY_NOT_AVAILABLE');
  }
  if (existing) {
    if (clock.expired) {
      if (command.stored || existing.handoff_digest.equals(digest) || !canIssue) {
        return rejectTerminal(client, existing, 'EXPIRED');
      }
      await markTerminal(client, existing, 'EXPIRED');
    } else if (!bindingsMatch(existing, state) || !periodMatches(existing, state) || !isolated) {
      return rejectTerminal(client, existing, 'REVOKED');
    } else {
      if ((!command.stored && !canIssue) || !existing.handoff_digest.equals(digest)) {
        return deny('HISTORY_NOT_AVAILABLE');
      }
      if (!command.stored) { await command.record('ISSUED', existing.id); }
      return { confirmationId: existing.id, expiresAt: existing.expires_at, windowEnd: clock.window_end };
    }
  }
  if (!canIssue) { return deny('HISTORY_NOT_AVAILABLE'); }
  const confirmationId = randomUUID();
  // The SQL window and the inserted row use the same PostgreSQL instant.
  const inserted = await client.query(`INSERT INTO foundation.channel_link_confirmations
    (id,handoff_digest,new_endpoint_id,old_endpoint_id,new_binding_id,new_binding_version,old_binding_id,
      old_binding_version,number_period_id,number_digest,issued_at,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12::timestamptz)
    ON CONFLICT DO NOTHING`, [confirmationId, digest, pair.newParty.id, pair.oldParty.id,
    isolated.bindingId, isolated.version, state.oldBinding.id, state.oldBinding.version, state.period.id,
    number.digest, clock.now, clock.expires_at]);
  if (inserted.rowCount !== 1) { return deny('HISTORY_NOT_AVAILABLE'); }
  await command.record('ISSUED', confirmationId);
  return { confirmationId, expiresAt: clock.expires_at, windowEnd: clock.window_end };
}

function handoffDigest(handle: Handoff): Buffer {
  return createHash('sha256').update(`${HANDOFF_PURPOSE}:${handle.id}`).digest();
}

async function lockConfirmation(client: PoolClient, id: string, context: P07ChannelContext,
  side: 'old' | 'new' | 'either') {
  if (typeof id !== 'string' || !UUID.test(id)) { return deny('HISTORY_NOT_AVAILABLE'); }
  const { rows: [preliminary] } = await client.query<Confirmation>(`SELECT ${CONFIRMATION_COLUMNS}
    FROM foundation.channel_link_confirmations WHERE id=$1`, [id]);
  if (!preliminary) { return deny('HISTORY_NOT_AVAILABLE'); }
  const pair = await participants(client, preliminary.new_endpoint_id, preliminary.old_endpoint_id);
  const actor = side !== 'new' && sameAccount(context, pair.oldParty) ? pair.oldParty
    : side !== 'old' && sameAccount(context, pair.newParty) ? pair.newParty : undefined;
  if (!actor) { return deny('HISTORY_NOT_AVAILABLE'); }
  const number = digestOnly(preliminary.number_digest);
  const state = await lockPair(client, pair, context, number);
  // 04 §3.3 step 5: serialize with group membership/settings/consent after endpoint & binding locks.
  const identityIds = [
    ...(state.newBinding ? [state.newBinding.identityId] : []),
    ...(state.oldBinding ? [state.oldBinding.identityId] : []),
  ];
  if (identityIds.length > 0) {
    await lockIdentityKeys(client, identityIds);
  }
  // Only completion touches identity activity. Take its lock before the confirmation row.
  if (side === 'old' && state.oldBinding && state.period?.identityId === state.oldBinding.identityId) {
    await activityOf(client, state.oldBinding.identityId, { forUpdate: true });
  }
  const { rows: [row] } = await client.query<Confirmation>(`SELECT ${CONFIRMATION_COLUMNS}
    FROM foundation.channel_link_confirmations WHERE id=$1 FOR UPDATE`, [id]);
  // Participant ids, binding versions and digest are immutable in 033.
  if (!row) { return deny('NOT_READY'); }
  return { pair, actor, state, row, number };
}

export async function cancelLinkConfirmation(client: PoolClient, ports: ContinuationPorts,
  input: LinkConfirmationCommandInput): Promise<{ readonly replayed: boolean }> {
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const { row, state } = await lockConfirmation(client, input.confirmationId, input.context, 'new');
  if (ports.revocationGate) {
    if (state.newBinding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', state.newBinding.id, 'BINDING_REVOKED');
    }
    if (state.oldBinding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', state.oldBinding.id, 'BINDING_REVOKED');
    }
    if (state.period) {
      await ports.revocationGate.assertScopeResolved(client, 'NUMBER', state.period.id, 'NOT_FOUND');
    }
  }
  const command = await lockIssuedCommand(client, ports, 'CANCEL_CONFIRMATION', input.context, input.key,
    { confirmationId: row.id });
  if (command.stored) {
    if (!bindingsMatch(row, state) || !periodMatches(row, state) || row.state !== 'REVOKED'
      || command.stored.outcome !== 'REVOKED' || command.stored.resultId !== row.id) {
      return deny('BINDING_REVOKED');
    }
    return { replayed: true };
  }
  if (!state.endpointsActive || row.state !== 'ISSUED') { return deny('HISTORY_NOT_AVAILABLE'); }
  if ((await windowClock(client, row.new_endpoint_id, row.expires_at)).expired) {
    return rejectTerminal(client, row, 'EXPIRED');
  }
  await markTerminal(client, row, 'REVOKED');
  await command.record('REVOKED', row.id);
  return { replayed: false };
}

async function checkIssued(client: PoolClient, row: Confirmation, state: PairState): Promise<void> {
  if (row.state !== 'ISSUED') { return deny('HISTORY_NOT_AVAILABLE'); }
  if ((await windowClock(client, row.new_endpoint_id, row.expires_at)).expired) {
    return rejectTerminal(client, row, 'EXPIRED');
  }
  if (!bindingsMatch(row, state) || !periodMatches(row, state)
    || !await isolatedHistoryOf(client, row.new_endpoint_id, row.number_digest)) {
    return rejectTerminal(client, row, 'REVOKED');
  }
}

export async function presentLinkProof(client: PoolClient, ports: ContinuationPorts,
  input: LinkProofPresentationInput): Promise<void> {
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const { context, proof } = input.claim;
  const { row, state, actor } = await lockConfirmation(client, input.confirmationId, context, 'either');
  if (ports.revocationGate) {
    if (state.newBinding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', state.newBinding.id, 'BINDING_REVOKED');
    }
    if (state.oldBinding) {
      await ports.revocationGate.assertScopeResolved(client, 'BINDING', state.oldBinding.id, 'BINDING_REVOKED');
    }
    if (state.period) {
      await ports.revocationGate.assertScopeResolved(client, 'NUMBER', state.period.id, 'NOT_FOUND');
    }
  }
  const number = requireProof(ports.ring, context, proof);
  if (!row.number_digest.equals(number.digest) || (state.period && state.period.digestKeyId !== number.keyId)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  await checkIssued(client, row, state);
  const proofRow = await recordProof(client, { id: randomUUID(), connectionId: actor.connection_id,
    endpointId: actor.id, method: proof.method, senderLinkKind: proof.senderLink.kind, number,
    payloadSha256: proof.payloadSha256, issuedAt: proof.issuedAt,
    receivedAt: proof.admission.receivedAt, validUntil: proof.admission.validUntil });
  const { rows: [saved] } = await client.query<{ eligible: boolean; confirmation_id: string | null }>(`
    SELECT p.issued_at >= c.issued_at AND p.received_at < c.expires_at AS eligible, presented.confirmation_id
    FROM foundation.channel_proofs p
    JOIN foundation.channel_link_confirmations c ON c.id=$1
    LEFT JOIN foundation.channel_link_proof_presentations presented ON presented.proof_id=p.id
    WHERE p.id=$2 AND p.connection_id=$3 AND p.endpoint_id=$4 AND p.number_digest=c.number_digest
      AND p.state='FRESH'
      AND NOT EXISTS (SELECT 1 FROM foundation.number_action_proof_uses u WHERE u.proof_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id=p.id)
    FOR UPDATE OF p`, [row.id, proofRow.id, actor.connection_id, actor.id]);
  if (!saved || (saved.confirmation_id && saved.confirmation_id !== row.id)) { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (!saved.eligible) { return deny('CHANNEL_PROOF_STALE'); }
  if (saved.confirmation_id === row.id) { return; }
  const inserted = await client.query(`INSERT INTO foundation.channel_link_proof_presentations
    (confirmation_id,endpoint_id,proof_id) VALUES ($1,$2,$3) ON CONFLICT (proof_id) DO NOTHING`,
  [row.id, actor.id, proofRow.id]);
  if (inserted.rowCount !== 1) { return deny('CHANNEL_PROOF_REQUIRED'); }
}

async function confirmationProofs(client: PoolClient, row: Confirmation,
  pair: Awaited<ReturnType<typeof participants>>) {
  const { rows } = await client.query<{ id: string; endpoint_id: string }>(`
    SELECT p.id,p.endpoint_id FROM foundation.channel_link_proof_presentations presented
    JOIN foundation.channel_proofs p ON p.id=presented.proof_id AND p.endpoint_id=presented.endpoint_id
    JOIN foundation.channel_link_confirmations c ON c.id=presented.confirmation_id
    WHERE c.id=$1 AND p.number_digest=c.number_digest AND p.state='FRESH'
      AND NOT EXISTS (SELECT 1 FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id=p.id)
      AND p.issued_at >= c.issued_at AND p.received_at < c.expires_at
      AND ((p.endpoint_id=c.new_endpoint_id AND p.connection_id=$2)
        OR (p.endpoint_id=c.old_endpoint_id AND p.connection_id=$3))
    ORDER BY p.received_at DESC,p.id DESC FOR UPDATE OF p`, [row.id, pair.newParty.connection_id, pair.oldParty.connection_id]);
  const newProof = rows.find((proof) => proof.endpoint_id === row.new_endpoint_id);
  const oldProof = rows.find((proof) => proof.endpoint_id === row.old_endpoint_id);
  if (!newProof || !oldProof) { return deny('CHANNEL_PROOF_REQUIRED'); }
  return { newProof, oldProof };
}

async function lockContinuationGraph(client: PoolClient, target: string, isolated: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('p07-d25-continuation-graph-v1',0))`);
  const { rows: [cycle] } = await client.query<{ found: boolean }>(`WITH RECURSIVE reachable(id) AS (
      SELECT $2::uuid UNION SELECT d.prior_identity_id FROM foundation.identity_continuations d
      JOIN reachable r ON r.id=d.identity_id WHERE d.rule='B31'
    ) SELECT EXISTS (SELECT 1 FROM reachable WHERE id=$1) AS found`, [target, isolated]);
  if (cycle?.found) { return deny('IDENTITY_CONFLICT'); }
}

function completed(binding: Pick<ActiveBinding, 'id' | 'version' | 'identityId'>,
  replayed: boolean): LinkConfirmationCompleteResult {
  return { outcome: 'CONTINUED', rule: 'B31', reason: 'PRIOR_ACCOUNT_CONFIRMED', identityId: binding.identityId,
    bindingId: binding.id, bindingVersion: binding.version, replayed };
}

export async function completeLinkConfirmation(client: PoolClient, ports: ContinuationPorts,
  input: LinkConfirmationCommandInput): Promise<LinkConfirmationCompleteResult> {
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const { row, state, pair, number } = await lockConfirmation(client, input.confirmationId, input.context, 'old');
  const command = await lockIssuedCommand(client, ports, 'COMPLETE_CONFIRMATION', input.context, input.key,
    { confirmationId: row.id });
  const { newBinding, oldBinding, period } = state;
  if (ports.revocationGate && newBinding) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', newBinding.id, 'BINDING_REVOKED');
  }
  if (ports.revocationGate && oldBinding) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', oldBinding.id, 'BINDING_REVOKED');
  }
  if (ports.revocationGate && period) {
    await ports.revocationGate.assertScopeResolved(client, 'NUMBER', period.id, 'NOT_FOUND');
  }
  if (command.stored) {
    if (command.stored.resultId !== row.id || command.stored.outcome !== 'CONTINUED' || row.state !== 'CONSUMED'
      || !state.endpointsActive || !oldBinding || oldBinding.id !== row.old_binding_id
      || oldBinding.version !== row.old_binding_version || !periodMatches(row, state)
      || !newBinding || newBinding.id !== row.result_binding_id || newBinding.id !== command.stored.resultBindingId
      || newBinding.identityId !== oldBinding.identityId || newBinding.version !== row.new_binding_version + 1) {
      return deny('BINDING_REVOKED');
    }
    return completed(newBinding, true);
  }
  await checkIssued(client, row, state);
  if (!newBinding || !oldBinding || !period) { return deny('NOT_READY'); }
  const { newProof, oldProof } = await confirmationProofs(client, row, pair);
  await lockContinuationGraph(client, oldBinding.identityId, newBinding.identityId);
  const { mode, basis, consentId } = await bindingModeOf(client, pair.newParty.provider, pair.newParty.id);
  const clock = await windowClock(client, row.new_endpoint_id, row.expires_at);
  if (clock.expired) { return rejectTerminal(client, row, 'EXPIRED'); }

  // Claim both proof uses before changing either binding. The transaction rolls back if either is already spent.
  const used = await client.query(`INSERT INTO foundation.number_action_proof_uses(proof_id,confirmation_id)
    SELECT id,$2 FROM unnest($1::uuid[]) AS proof(id) ORDER BY id ON CONFLICT (proof_id) DO NOTHING`,
  [[newProof.id, oldProof.id], row.id]);
  if (used.rowCount !== 2) { return deny('CHANNEL_PROOF_REQUIRED'); }
  await recordRevocationFence(client, ports, input.preparedFences, {
    scopeKind: 'BINDING',
    scopeId: newBinding.id,
    fenceKind: 'REVOKED',
    fenceValue: 'CONTINUATION',
  });
  const revoked = await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',
      revoke_reason='CONTINUATION' WHERE id=$1 AND state='ACTIVE'`, [newBinding.id]);
  if (revoked.rowCount !== 1) { return deny('NOT_READY'); }
  await revokeOpenIntakeDrafts(client, newBinding.id);
  // resolveBinding implements first contact (version 1), not a versioned successor.
  const binding = { id: randomUUID(), identityId: oldBinding.identityId, version: newBinding.version + 1 };
  await client.query(`INSERT INTO foundation.endpoint_bindings
    (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
    VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7)`,
  [binding.id, row.new_endpoint_id, binding.identityId, binding.version, mode, basis, consentId]);
  const consumed = await client.query(`UPDATE foundation.channel_link_confirmations SET state='CONSUMED',
    consumed_at=$2,new_proof_id=$3,old_proof_id=$4,result_binding_id=$5 WHERE id=$1 AND state='ISSUED'`,
  [row.id, clock.now, newProof.id, oldProof.id, binding.id]);
  if (consumed.rowCount !== 1) { return deny('NOT_READY'); }
  await recordContinuation(client, { endpointId: row.new_endpoint_id, proofId: newProof.id,
    number: { ...number, keyId: period.digestKeyId }, rule: 'B31', outcome: 'CONTINUED',
    reason: 'PRIOR_ACCOUNT_CONFIRMED', identityId: binding.identityId, createdIdentityId: null,
    priorIdentityId: newBinding.identityId, isolatedBindingId: null, continuationBindingId: binding.id,
    decidedAt: clock.now });
  await touchIdentityActivity(client, binding.identityId);
  await command.record('CONTINUED', row.id, binding.id);
  return completed(binding, false);
}
