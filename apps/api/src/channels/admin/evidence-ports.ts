import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { parseRecordLive, parseRecordReadiness, uuidValue } from './dto.js';
import { refuse } from './errors.js';
import { currentPolicy, writeAudit } from './journal.js';
import type {
  AppliedOutcome, ChannelCheckerPrincipal, ChannelRecorderPrincipal, RecordChannelReadinessCheck, RecordLiveAcceptance,
} from './types.js';

/**
 * Internal application ports of the trusted checker and recorder (docs/P07-06-CONTRACT.md
 * §4.1 п.3, §4.2). They have no HTTP transport: a staff session cannot reach them, and a
 * call without the matching service principal is `403 CHANNEL_EVIDENCE_FORBIDDEN`.
 */
const IDENTITY = /^[^\s].{0,158}[^\s]$|^[^\s]$/u;

function requireChecker(principal: unknown): ChannelCheckerPrincipal {
  const p = principal as Partial<ChannelCheckerPrincipal> | null;
  if (!p || typeof p !== 'object' || (p.kind !== 'SCHEDULED_CHECKER' && p.kind !== 'SERVICE')
    || typeof p.identity !== 'string' || !IDENTITY.test(p.identity)) { return refuse('CHANNEL_EVIDENCE_FORBIDDEN'); }
  return { kind: p.kind, identity: p.identity };
}

function requireRecorder(principal: unknown): ChannelRecorderPrincipal {
  const p = principal as Partial<ChannelRecorderPrincipal> | null;
  if (!p || typeof p !== 'object' || p.kind !== 'RECORDER' || typeof p.identity !== 'string' || !IDENTITY.test(p.identity)) {
    return refuse('CHANNEL_EVIDENCE_FORBIDDEN');
  }
  return { kind: p.kind, identity: p.identity };
}

function applied(entityId: string, replayed: boolean): AppliedOutcome {
  return Object.freeze({ applied: true, entityId, replayed });
}

interface CheckRunRow {
  id: string; connection_id: string; environment: string; check_kind: string; configuration_revision: string;
  credential_key_version: string; protocol_ref: string; state: string;
}

async function lockCheckRun(client: PoolClient, runId: string): Promise<CheckRunRow> {
  const run = (await client.query<CheckRunRow>(`SELECT id, connection_id, environment, check_kind,
      configuration_revision::text, credential_key_version, protocol_ref, state
    FROM foundation.channel_check_runs WHERE id = $1 FOR UPDATE`, [runId])).rows[0];
  return run ?? refuse('CHANNEL_EVIDENCE_NOT_FOUND');
}

/** `ClaimChannelCheckRun`: `PENDING → RUNNING`, `attempt_count + 1`. */
export async function claimChannelCheckRun(client: PoolClient, principal: unknown, input: { readonly runId: string }): Promise<AppliedOutcome> {
  const checker = requireChecker(principal);
  const runId = uuidValue(input.runId);
  const run = await lockCheckRun(client, runId);
  if (run.state === 'RUNNING') { return applied(runId, true); }
  if (run.state === 'OBSOLETE') { return refuse('CHANNEL_EVIDENCE_STALE'); }
  if (run.state !== 'PENDING') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  await client.query(`UPDATE foundation.channel_check_runs SET state = 'RUNNING', attempt_count = attempt_count + 1
    WHERE id = $1`, [runId]);
  await writeAudit(client, 'ClaimChannelCheckRun', { actor: checker, runId, connectionId: run.connection_id,
    checkKind: run.check_kind, configurationRevision: Number(run.configuration_revision) });
  return applied(runId, false);
}

interface ReadinessRow {
  id: string; check_kind: string; result: string; same_instant: boolean; evidence_ref: string; algorithm_version: string;
  reason_code: string | null;
}

/** `RecordChannelReadinessCheck`: append-only result + run transition in one transaction. */
export async function recordChannelReadinessCheck(client: PoolClient, principal: unknown, input: RecordChannelReadinessCheck): Promise<AppliedOutcome> {
  const checker = requireChecker(principal);
  const body = parseRecordReadiness(input);
  const run = await lockCheckRun(client, body.runId);
  if (run.state === 'OBSOLETE') { return refuse('CHANNEL_EVIDENCE_STALE'); }
  if (run.state === 'PENDING') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  if (run.state === 'DONE' || run.state === 'FAILED') {
    const existing = (await client.query<ReadinessRow>(`SELECT id, check_kind, result,
        checked_at = $2::timestamptz AS same_instant, evidence_ref::text, algorithm_version, reason_code
      FROM foundation.channel_readiness_checks WHERE run_id = $1`, [body.runId, body.checkedAt])).rows[0];
    if (existing && existing.same_instant && existing.check_kind === body.kind && existing.result === body.result
      && existing.evidence_ref === body.evidenceRef && existing.algorithm_version === body.algorithmVersion
      && existing.reason_code === (body.reasonCode ?? null)) { return applied(existing.id, true); }
    return refuse('CHANNEL_EVIDENCE_CONFLICT');
  }
  if (body.kind !== run.check_kind) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const policy = await currentPolicy(client);
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_readiness_checks
      (id, run_id, connection_id, environment, check_kind, result, configuration_revision, credential_key_version,
       protocol_ref, checked_at, valid_until, reason_code, evidence_ref, checker_kind, checker_identity, algorithm_version)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $10::timestamptz + make_interval(hours => $11::int),
       $12, $13, $14, $15, $16)`,
  [id, run.id, run.connection_id, run.environment, run.check_kind, body.result, run.configuration_revision,
    run.credential_key_version, run.protocol_ref, body.checkedAt, policy.ctechTtlHours, body.reasonCode ?? null,
    body.evidenceRef, checker.kind, checker.identity, body.algorithmVersion]);
  await client.query('UPDATE foundation.channel_check_runs SET state = $2 WHERE id = $1',
    [run.id, body.result === 'PASS' ? 'DONE' : 'FAILED']);
  await writeAudit(client, 'RecordChannelReadinessCheck', { actor: checker, runId: run.id, resultId: id,
    connectionId: run.connection_id, checkKind: run.check_kind, result: body.result,
    configurationRevision: Number(run.configuration_revision), credentialKeyVersion: run.credential_key_version,
    protocolRef: run.protocol_ref, policyRevision: policy.revision });
  return applied(id, false);
}

interface LiveRunRow { id: string; connection_id: string; state: string; started_at_text: string | null }

async function lockLiveRun(client: PoolClient, runId: string): Promise<LiveRunRow> {
  const run = (await client.query<LiveRunRow>(`SELECT id, connection_id, state, started_at::text AS started_at_text
    FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE`, [runId])).rows[0];
  return run ?? refuse('CHANNEL_EVIDENCE_NOT_FOUND');
}

/** `BeginChannelLiveAcceptanceRun`: `PENDING → RUNNING`, `started_at = clock_timestamp()`. */
export async function beginChannelLiveAcceptanceRun(client: PoolClient, principal: unknown, input: { readonly runId: string }): Promise<AppliedOutcome> {
  const recorder = requireRecorder(principal);
  const runId = uuidValue(input.runId);
  const run = await lockLiveRun(client, runId);
  if (run.state === 'RUNNING') { return applied(runId, true); }
  if (run.state === 'ABORTED') { return refuse('CHANNEL_EVIDENCE_STALE'); }
  if (run.state !== 'PENDING') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  await client.query(`UPDATE foundation.channel_live_acceptance_runs SET state = 'RUNNING', started_at = clock_timestamp()
    WHERE id = $1`, [runId]);
  await writeAudit(client, 'BeginChannelLiveAcceptanceRun', { actor: recorder, runId, connectionId: run.connection_id });
  return applied(runId, false);
}

interface LiveRow { id: string; status: string; report_ref: string; report_checksum: string; reviewer_staff_id: string; same_instant: boolean }

/** `RecordLiveAcceptance`: append-only result; versions and anchor come from the run, never from the input. */
export async function recordLiveAcceptance(client: PoolClient, principal: unknown, input: RecordLiveAcceptance): Promise<AppliedOutcome> {
  const recorder = requireRecorder(principal);
  const body = parseRecordLive(input);
  const run = await lockLiveRun(client, body.runId);
  if (run.state === 'ABORTED') { return refuse('CHANNEL_EVIDENCE_STALE'); }
  if (run.state === 'PENDING') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  if (run.state === 'DONE' || run.state === 'FAILED') {
    const existing = (await client.query<LiveRow>(`SELECT id, status, report_ref, report_checksum, reviewer_staff_id::text,
        completed_at = $2::timestamptz AS same_instant
      FROM foundation.channel_live_acceptances WHERE run_id = $1 AND status IN ('PASS', 'FAIL')`, [body.runId, body.completedAt])).rows[0];
    if (existing && existing.same_instant && existing.status === body.outcome && existing.report_ref === body.reportRef
      && existing.report_checksum === body.reportChecksum && existing.reviewer_staff_id === body.reviewerStaffId) {
      return applied(existing.id, true);
    }
    return refuse('CHANNEL_EVIDENCE_CONFLICT');
  }
  const order = (await client.query<{ ok: boolean }>('SELECT $1::timestamptz >= $2::timestamptz AS ok',
    [body.completedAt, run.started_at_text])).rows[0];
  if (order?.ok !== true) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const reviewer = await client.query('SELECT 1 FROM foundation.staff WHERE id = $1', [body.reviewerStaffId]);
  if (reviewer.rowCount !== 1) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const policy = await currentPolicy(client);
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_live_acceptances
      (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
       capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id,
       revokes_id, revoke_reason)
    SELECT $1, r.id, r.connection_id, r.environment, $2, r.configuration_revision, r.credential_key_version, r.protocol_ref,
       r.capability_evidence_id, $3, $4, $5::timestamptz, $5::timestamptz + make_interval(days => $6::int), $7, NULL, NULL
    FROM foundation.channel_live_acceptance_runs r WHERE r.id = $8`,
  [id, body.outcome, body.reportRef, body.reportChecksum, body.completedAt, policy.cliveTtlDays, body.reviewerStaffId, body.runId]);
  await client.query(`UPDATE foundation.channel_live_acceptance_runs SET state = $2, completed_at = $3::timestamptz
    WHERE id = $1`, [body.runId, body.outcome === 'PASS' ? 'DONE' : 'FAILED', body.completedAt]);
  await writeAudit(client, 'RecordLiveAcceptance', { actor: recorder, runId: body.runId, resultId: id,
    connectionId: run.connection_id, outcome: body.outcome, reviewerStaffId: body.reviewerStaffId, policyRevision: policy.revision });
  return applied(id, false);
}

/**
 * Pool-backed facade of the four service ports, for compositions: one READ COMMITTED
 * transaction per call. There is deliberately no HTTP route for any of them.
 */
export class ChannelEvidenceServicePorts {
  constructor(private readonly pool: Pick<Pool, 'connect'>) {}

  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  claimChannelCheckRun(principal: ChannelCheckerPrincipal, input: { readonly runId: string }): Promise<AppliedOutcome> {
    return this.tx(client => claimChannelCheckRun(client, principal, input));
  }
  recordChannelReadinessCheck(principal: ChannelCheckerPrincipal, input: RecordChannelReadinessCheck): Promise<AppliedOutcome> {
    return this.tx(client => recordChannelReadinessCheck(client, principal, input));
  }
  beginChannelLiveAcceptanceRun(principal: ChannelRecorderPrincipal, input: { readonly runId: string }): Promise<AppliedOutcome> {
    return this.tx(client => beginChannelLiveAcceptanceRun(client, principal, input));
  }
  recordLiveAcceptance(principal: ChannelRecorderPrincipal, input: RecordLiveAcceptance): Promise<AppliedOutcome> {
    return this.tx(client => recordLiveAcceptance(client, principal, input));
  }
}
