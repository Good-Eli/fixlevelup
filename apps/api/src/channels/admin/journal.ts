import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalJson, parseIdempotencyKey, parseIfMatch, requestDigest } from './dto.js';
import { refuse } from './errors.js';
import type { AppliedOutcome, ChannelEnvironment, ChannelProvider } from './types.js';

/** Administrative command names stored in `channel_admin_command_results.command`. */
export type AdminCommand =
  | 'CreateChannelConnection' | 'ReviseChannelConnectionConfiguration' | 'RequestChannelReadinessChecks'
  | 'RecordChannelCapabilityEvidence' | 'RevokeChannelCapabilityEvidence' | 'StartChannelLiveAcceptance'
  | 'AbortChannelLiveAcceptanceRun' | 'RevokeLiveAcceptance' | 'CreateChannelOptionDraft' | 'UpdateChannelOptionDraft'
  | 'PublishChannelCatalog' | 'SetChannelMaintenance' | 'SuspendChannelConnection' | 'ResumeChannelConnection'
  | 'UpdateChannelPolicy';

export interface AdminActor { readonly staffId: string }

/** Composition facts of the P07-ADM contour. */
export interface ChannelAdminConfig {
  /** The verified platform environment of this composition (T: `SYNTHETIC`, R: `LIVE`). */
  readonly environment: ChannelEnvironment;
  /** `R` applies the last-offer guard (§4.4 п.3); `T` does not. */
  readonly composition: 'T' | 'R';
  /** R only: an explicitly enabled and accepted callback-only profile (Q24). */
  readonly callbackOnlyProfileAccepted?: boolean;
}

/** One HTTP command after header/body syntax checks (§4.2 step 1). */
export interface CommandRequest<B> {
  readonly command: AdminCommand;
  readonly targetRef: string;
  readonly idempotencyKey: string;
  /** Parsed `If-Match` for commands that require it; `undefined` for commands without it. */
  readonly ifMatch: number | undefined;
  readonly digest: string;
  readonly body: B;
}

/**
 * Builds the request envelope: `Idempotency-Key` (400), `If-Match` (428 when required,
 * 400 when supplied to a command without it), and the canonical digest of
 * `{ targetRef, ifMatch, body }`.
 */
export function commandRequest<B>(command: AdminCommand, targetRef: string, headers: {
  readonly idempotencyKey: string | undefined; readonly ifMatch: string | undefined;
}, body: B, requiresIfMatch: boolean): CommandRequest<B> {
  const idempotencyKey = parseIdempotencyKey(headers.idempotencyKey);
  let ifMatch: number | undefined;
  if (requiresIfMatch) { ifMatch = parseIfMatch(headers.ifMatch); } else if (headers.ifMatch !== undefined) {
    return refuse('CHANNEL_EVIDENCE_INVALID');
  }
  return Object.freeze({ command, targetRef, idempotencyKey, ifMatch,
    digest: requestDigest(targetRef, requiresIfMatch ? headers.ifMatch : undefined, body), body });
}

interface JournalRow { target_ref: string; request_digest: string; outcome: AppliedOutcome }

/**
 * Journal check BEFORE `If-Match` (§4.2 step 3). Same target and digest → the stored safe
 * outcome with `replayed: true` (even after the first success moved `row_version`);
 * otherwise `409 CHANNEL_EVIDENCE_CONFLICT`. A per-key advisory lock is taken first so two
 * concurrent first executions of one key serialize instead of racing to a raw `23505`.
 */
export async function replayed(client: PoolClient, actor: AdminActor, request: CommandRequest<unknown>): Promise<AppliedOutcome | undefined> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`p07-adm:idem:${actor.staffId}:${request.command}:${request.idempotencyKey}`]);
  const row = (await client.query<JournalRow>(`SELECT target_ref, request_digest, outcome
    FROM foundation.channel_admin_command_results
    WHERE actor_staff_id = $1 AND command = $2 AND idempotency_key = $3`,
  [actor.staffId, request.command, request.idempotencyKey])).rows[0];
  if (!row) { return undefined; }
  if (row.target_ref !== request.targetRef || row.request_digest !== request.digest) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  return Object.freeze({ ...row.outcome, replayed: true });
}

/** `If-Match` against the current `row_version` of the target aggregate (412 without side effects). */
export function expectVersion(request: CommandRequest<unknown>, rowVersion: number): void {
  if (request.ifMatch === undefined || request.ifMatch !== rowVersion) { refuse('PRECONDITION_FAILED'); }
}

/** Successful outcome: journal row + audit in the same transaction. */
export async function commit(client: PoolClient, actor: AdminActor, request: CommandRequest<unknown>,
  outcome: Omit<AppliedOutcome, 'applied' | 'replayed'>, audit: Readonly<Record<string, unknown>>): Promise<AppliedOutcome> {
  const stored: AppliedOutcome = Object.freeze({ applied: true, ...outcome, replayed: false });
  await client.query(`INSERT INTO foundation.channel_admin_command_results
      (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
  [actor.staffId, request.command, request.idempotencyKey, request.targetRef, request.digest, canonicalJson(stored)]);
  await writeAudit(client, request.command, { actor: { kind: 'STAFF', staffId: actor.staffId }, targetRef: request.targetRef,
    idempotencyKey: request.idempotencyKey, ...audit });
  return stored;
}

/** One audit row: actor, reason, versions and scope; no secrets, tokens or PII. */
export async function writeAudit(client: PoolClient, command: string, details: Readonly<Record<string, unknown>>): Promise<void> {
  await client.query(`INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
    VALUES ($1, $2, $3, $4::jsonb)`, [randomUUID(), `P07_ADM_${command}`.slice(0, 64), randomUUID(), canonicalJson(details)]);
}

// ---------------------------------------------------------------------------
// DAG lock helpers (§4.4). Callers take nodes strictly in DAG order:
// (1) catalog_current → (2) p07_connection_lock_key → (5) channel_connections → (6) controls → (7) policy_current.
// ---------------------------------------------------------------------------

export interface CatalogPointer { readonly catalogId: string; readonly rowVersion: number; readonly revision: number }

export async function lockCatalogPointer(client: PoolClient, mode: 'UPDATE' | 'SHARE'): Promise<CatalogPointer> {
  // Lock the singleton pointer alone first: under READ COMMITTED EPQ, joining
  // channel_offer_catalog_versions in the same FOR UPDATE/SHARE query would
  // match the newly committed catalog_id against the stale pre-lock snapshot.
  const cur = (await client.query<{ catalog_id: string; row_version: string }>(
    `SELECT catalog_id, row_version::text
     FROM foundation.channel_offer_catalog_current
     WHERE singleton FOR ${mode === 'UPDATE' ? 'UPDATE' : 'SHARE'}`)).rows[0];
  if (!cur) { throw new Error('Channel offer catalog pointer is missing'); }
  const ver = (await client.query<{ revision: string }>(
    `SELECT revision::text FROM foundation.channel_offer_catalog_versions WHERE id = $1`,
    [cur.catalog_id])).rows[0];
  if (!ver) { throw new Error('Channel offer catalog pointer version is missing'); }
  return { catalogId: cur.catalog_id, rowVersion: Number(cur.row_version), revision: Number(ver.revision) };
}

export async function lockConnectionKeys(client: PoolClient, ids: readonly string[], mode: 'shared' | 'exclusive'): Promise<void> {
  const fn = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  for (const id of [...new Set(ids)].sort()) {
    await client.query(`SELECT pg_catalog.${fn}(foundation.p07_connection_lock_key($1::uuid))`, [id]);
  }
}

export interface ConnectionState {
  readonly id: string;
  readonly provider: ChannelProvider;
  readonly externalConnectionId: string;
  readonly environment: ChannelEnvironment;
  readonly state: 'ACTIVE' | 'SUSPENDED';
}
export interface ControlsState {
  readonly connectionId: string;
  readonly currentRevision: number | null;
  readonly maintenance: boolean;
  readonly maintenanceReason: string | null;
  readonly rowVersion: number;
}

/** (5) explicit row lock by ascending id, separate statement from (6). */
export async function lockConnections(client: PoolClient, ids: readonly string[], mode: 'KEY SHARE' | 'SHARE' | 'NO KEY UPDATE'): Promise<ConnectionState[]> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) { return []; }
  const rows = (await client.query<{ id: string; provider: ChannelProvider; external_connection_id: string;
    environment: ChannelEnvironment; state: 'ACTIVE' | 'SUSPENDED' }>(
    `SELECT id, provider, external_connection_id, environment, state FROM foundation.channel_connections
     WHERE id = ANY($1::uuid[]) ORDER BY id FOR ${mode}`, [sorted])).rows;
  return rows.map(row => ({ id: row.id, provider: row.provider, externalConnectionId: row.external_connection_id,
    environment: row.environment, state: row.state }));
}

/** (6) controls row lock by ascending connection id. */
export async function lockControls(client: PoolClient, ids: readonly string[], mode: 'SHARE' | 'UPDATE'): Promise<ControlsState[]> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) { return []; }
  const rows = (await client.query<{ connection_id: string; current_revision: string | null; maintenance: boolean;
    maintenance_reason: string | null; row_version: string }>(
    `SELECT connection_id, current_revision::text, maintenance, maintenance_reason, row_version::text
     FROM foundation.channel_connection_controls
     WHERE connection_id = ANY($1::uuid[]) ORDER BY connection_id FOR ${mode}`, [sorted])).rows;
  return rows.map(row => ({ connectionId: row.connection_id,
    currentRevision: row.current_revision === null ? null : Number(row.current_revision),
    maintenance: row.maintenance, maintenanceReason: row.maintenance_reason, rowVersion: Number(row.row_version) }));
}

export interface LockedConnection { readonly connection: ConnectionState; readonly controls: ControlsState }

/**
 * Locks ONE connection aggregate if it exists: (2) advisory key → (5) row → (6) controls.
 * Returns `undefined` when the connection or controls row is missing so callers can check
 * the idempotency journal before refusing `404 CHANNEL_EVIDENCE_NOT_FOUND`.
 */
export async function tryLockConnectionAggregate(client: PoolClient, id: string, mode: {
  readonly key: 'shared' | 'exclusive'; readonly row: 'KEY SHARE' | 'NO KEY UPDATE'; readonly controls: 'SHARE' | 'UPDATE';
}): Promise<LockedConnection | undefined> {
  await lockConnectionKeys(client, [id], mode.key);
  const [connection] = await lockConnections(client, [id], mode.row);
  if (!connection) { return undefined; }
  const [controls] = await lockControls(client, [id], mode.controls);
  if (!controls) { return undefined; }
  return { connection, controls };
}

/**
 * Locks ONE connection aggregate: (2) advisory key → (5) row → (6) controls. Unknown
 * connection → `404 CHANNEL_EVIDENCE_NOT_FOUND` (the advisory lock on an unknown id is inert).
 */
export async function lockConnectionAggregate(client: PoolClient, id: string, mode: {
  readonly key: 'shared' | 'exclusive'; readonly row: 'KEY SHARE' | 'NO KEY UPDATE'; readonly controls: 'SHARE' | 'UPDATE';
}): Promise<LockedConnection> {
  const locked = await tryLockConnectionAggregate(client, id, mode);
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  return locked;
}

export interface PolicyValues {
  readonly versionId: string;
  readonly revision: number;
  readonly rowVersion: number;
  readonly inactivityMonths: number;
  readonly proofTtlMinutes: number;
  readonly callbackDailyLimit: number;
  readonly ctechTtlHours: number;
  readonly cliveTtlDays: number;
  readonly dTtlDays: number;
  readonly reason: string;
  readonly createdAt: Date;
}

/** `ChannelPolicy.current(client)`: plain MVCC read of (7) + its version, or locked read without EPQ join hazard. */
export async function currentPolicy(client: Pick<PoolClient, 'query'>, lock = false): Promise<PolicyValues> {
  if (lock) {
    const cur = (await client.query<{ version_id: string; row_version: string }>(
      `SELECT version_id, row_version::text FROM foundation.channel_policy_current WHERE singleton FOR UPDATE`)).rows[0];
    if (!cur) { throw new Error('Channel policy pointer is missing'); }
    const ver = (await client.query<{ id: string; revision: string; inactivity_months: number;
      proof_ttl_minutes: number; callback_daily_limit: number; ctech_ttl_hours: number; clive_ttl_days: number;
      d_ttl_days: number; reason: string; created_at: Date }>(
      `SELECT id, revision::text, inactivity_months, proof_ttl_minutes, callback_daily_limit,
          ctech_ttl_hours, clive_ttl_days, d_ttl_days, reason, created_at
       FROM foundation.channel_policy_versions WHERE id = $1`,
      [cur.version_id])).rows[0];
    if (!ver) { throw new Error('Channel policy version is missing'); }
    return { versionId: ver.id, revision: Number(ver.revision), rowVersion: Number(cur.row_version),
      inactivityMonths: ver.inactivity_months, proofTtlMinutes: ver.proof_ttl_minutes,
      callbackDailyLimit: ver.callback_daily_limit, ctechTtlHours: ver.ctech_ttl_hours, cliveTtlDays: ver.clive_ttl_days,
      dTtlDays: ver.d_ttl_days, reason: ver.reason, createdAt: ver.created_at };
  }
  const row = (await client.query<{ id: string; revision: string; row_version: string; inactivity_months: number;
    proof_ttl_minutes: number; callback_daily_limit: number; ctech_ttl_hours: number; clive_ttl_days: number;
    d_ttl_days: number; reason: string; created_at: Date }>(
    `SELECT v.id, v.revision::text, cur.row_version::text, v.inactivity_months, v.proof_ttl_minutes,
        v.callback_daily_limit, v.ctech_ttl_hours, v.clive_ttl_days, v.d_ttl_days, v.reason, v.created_at
     FROM foundation.channel_policy_current cur
     JOIN foundation.channel_policy_versions v ON v.id = cur.version_id
     WHERE cur.singleton`)).rows[0];
  if (!row) { throw new Error('Channel policy pointer is missing'); }
  return { versionId: row.id, revision: Number(row.revision), rowVersion: Number(row.row_version),
    inactivityMonths: row.inactivity_months, proofTtlMinutes: row.proof_ttl_minutes,
    callbackDailyLimit: row.callback_daily_limit, ctechTtlHours: row.ctech_ttl_hours, cliveTtlDays: row.clive_ttl_days,
    dTtlDays: row.d_ttl_days, reason: row.reason, createdAt: row.created_at };
}

/** A resource advisory lock (§4.2 step 2) — never keyed by the idempotency key. */
export async function resourceLock(client: PoolClient, key: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}
