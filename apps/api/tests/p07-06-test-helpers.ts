/**
 * P07-06a test helpers: minimal rows of the 040–041 tables, written by the migration
 * owner (reviewed setup) so a test can prove one DB invariant without the domain code.
 * Every helper takes the caller's handle, like the P07-01 building blocks.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Sql } from './p07-fixture.js';

export const P07_06_OPTION_IDS = Object.freeze({
  TG: '7f0a0601-0000-4000-8000-000000000001',
  VK: '7f0a0602-0000-4000-8000-000000000002',
  MAX: '7f0a0603-0000-4000-8000-000000000003',
} as const);
export const P07_06_INITIAL_CATALOG_ID = '7f0a0610-0000-4000-8000-000000000001';
export const P07_06_INITIAL_POLICY_ID = '7f0a0620-0000-4000-8000-000000000001';

export const hex64 = (seed: string): string => createHash('sha256').update(seed).digest('hex');

export interface RevisionRow {
  readonly connectionId: string;
  readonly revision: number;
  readonly key: string;
  readonly protocol: string;
}

/** One configuration revision of a connection (no secret, only a reference and a digest). */
export async function seedRevision(db: Sql, connectionId: string, staffId: string,
  options: { revision?: number; key?: string; protocol?: string } = {}): Promise<RevisionRow> {
  const revision = options.revision ?? 1;
  const key = options.key ?? 'key-v1';
  const protocol = options.protocol ?? 'proto-v1';
  await db.query(`INSERT INTO foundation.channel_connection_revisions
    (id,connection_id,revision,credential_key_version,protocol_ref,secret_ref,configuration_digest,reason,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'synthetic revision',$8)`,
  [randomUUID(), connectionId, revision, key, protocol, `vault:synthetic/${connectionId.slice(0, 8)}/${String(revision)}`,
    hex64(`${connectionId}:${String(revision)}`), staffId]);
  return { connectionId, revision, key, protocol };
}

export interface EvidenceOptions {
  readonly connectionId: string;
  readonly environment?: 'SYNTHETIC' | 'LIVE';
  readonly platform?: 'TG' | 'VK' | 'MAX';
  readonly capability?: 'SERVICE' | 'INTERACTIVE' | 'BINDING' | 'AUTH';
  readonly protocol?: string;
  readonly status?: 'PENDING' | 'VERIFIED' | 'DENIED' | 'REVOKED';
  readonly sourceType?: 'PLATFORM_CONFIG' | 'REVIEWED_SOURCE' | 'OWNER_ASSUMPTION';
  /** Offset of effective_from from now, in seconds (negative = in the past). */
  readonly fromOffset?: number;
  /** Offset of valid_until from now, in seconds. */
  readonly untilOffset?: number;
  readonly supersedesId?: string | null;
  readonly staffId: string;
}

/** One D evidence row; returns its id. */
export async function seedEvidence(db: Sql, options: EvidenceOptions): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_capability_evidence
    (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
     status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
    VALUES ($1,$2,$3,$4,'REQUEST_CONFIRMATION',$5,$6,$7,'synthetic:source',$8,$9,
      date_trunc('second', clock_timestamp()) + make_interval(secs => $10),
      date_trunc('second', clock_timestamp()) + make_interval(secs => $11),$12,'synthetic attestation',$13)`,
  [id, options.connectionId, options.environment ?? 'SYNTHETIC', options.platform ?? 'TG',
    options.capability ?? 'BINDING', options.protocol ?? 'proto-v1', options.sourceType ?? 'PLATFORM_CONFIG',
    hex64(id), options.status ?? 'VERIFIED', options.fromOffset ?? -3600, options.untilOffset ?? 86_400,
    options.staffId, options.supersedesId ?? null]);
  return id;
}

/** A revocation row of `targetId`: copies scope, source and window. */
export async function revokeEvidence(db: Sql, targetId: string, staffId: string): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_capability_evidence
    (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
     status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
    SELECT $1,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,
      source_checksum,'REVOKED',effective_from,valid_until,$2,'synthetic revocation',id
    FROM foundation.channel_capability_evidence WHERE id=$3`, [id, staffId, targetId]);
  return id;
}

export interface RunVersion {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly revision: number;
  readonly key: string;
  readonly protocol: string;
}

/** One check run in the given state (written PENDING and moved along the allowed edges). */
export async function seedCheckRun(db: Sql, version: RunVersion,
  options: { kind?: string; state?: 'PENDING' | 'RUNNING'; staffId?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_check_runs
    (id,connection_id,environment,check_kind,configuration_revision,credential_key_version,protocol_ref,
     requested_by,correlation_id,due_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())`,
  [id, version.connectionId, version.environment, options.kind ?? 'CONFIG', version.revision, version.key,
    version.protocol, options.staffId ?? null, randomUUID()]);
  if ((options.state ?? 'RUNNING') === 'RUNNING') {
    await db.query("UPDATE foundation.channel_check_runs SET state='RUNNING', attempt_count=attempt_count+1 WHERE id=$1", [id]);
  }
  return id;
}

/** One readiness result of a RUNNING run; columns default to the run's own ownership. */
export async function insertReadiness(db: Sql, runId: string,
  override: Partial<Record<'connection_id' | 'environment' | 'check_kind' | 'configuration_revision'
    | 'credential_key_version' | 'protocol_ref' | 'result' | 'reason_code', unknown>> = {}): Promise<string> {
  const id = randomUUID();
  const { rows: [run] } = await db.query<Record<string, unknown>>(
    'SELECT * FROM foundation.channel_check_runs WHERE id=$1', [runId]);
  if (!run) { throw new Error('Unknown check run'); }
  const value = (name: string): unknown => (name in override ? override[name as keyof typeof override] : run[name]);
  const result = (override.result ?? 'PASS') as string;
  await db.query(`INSERT INTO foundation.channel_readiness_checks
    (id,run_id,connection_id,environment,check_kind,result,configuration_revision,credential_key_version,protocol_ref,
     checked_at,valid_until,reason_code,evidence_ref,checker_kind,checker_identity,algorithm_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),clock_timestamp()+interval '24 hours',$10,$11,
      'SCHEDULED_CHECKER','synthetic-checker','alg-v1')`,
  [id, runId, value('connection_id'), value('environment'), value('check_kind'), result,
    value('configuration_revision'), value('credential_key_version'), value('protocol_ref'),
    'reason_code' in override ? override.reason_code : (result === 'PASS' ? null : 'SYNTHETIC_FAIL'), randomUUID()]);
  return id;
}

/** One live acceptance run bound to evidence D; moved to RUNNING unless `state` says PENDING. */
export async function seedLiveRun(db: Sql, version: RunVersion, evidenceId: string, staffId: string,
  options: { state?: 'PENDING' | 'RUNNING' } = {}): Promise<string> {
  const id = randomUUID();
  await db.query(`INSERT INTO foundation.channel_live_acceptance_runs
    (id,connection_id,environment,configuration_revision,credential_key_version,protocol_ref,capability_evidence_id,
     purpose,participant_ref,authorization_ref,requested_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'REQUEST_CONFIRMATION','synthetic:participant','synthetic:authorization',$8)`,
  [id, version.connectionId, version.environment, version.revision, version.key, version.protocol, evidenceId, staffId]);
  if ((options.state ?? 'RUNNING') === 'RUNNING') {
    await db.query(`UPDATE foundation.channel_live_acceptance_runs
      SET state='RUNNING', started_at=date_trunc('second', clock_timestamp()) - interval '1 second' WHERE id=$1`, [id]);
  }
  return id;
}

/** One live acceptance result; columns default to the run's own ownership. */
export async function insertLiveAcceptance(db: Sql, runId: string, staffId: string,
  override: Partial<Record<'connection_id' | 'environment' | 'configuration_revision' | 'credential_key_version'
    | 'protocol_ref' | 'capability_evidence_id' | 'status' | 'revokes_id' | 'revoke_reason'
    | 'completed_at' | 'valid_until', unknown>> = {}): Promise<string> {
  const id = randomUUID();
  const { rows: [run] } = await db.query<Record<string, unknown>>(
    'SELECT * FROM foundation.channel_live_acceptance_runs WHERE id=$1', [runId]);
  if (!run) { throw new Error('Unknown live run'); }
  const value = (name: string): unknown => (name in override ? override[name as keyof typeof override] : run[name]);
  await db.query(`INSERT INTO foundation.channel_live_acceptances
    (id,run_id,connection_id,environment,status,configuration_revision,credential_key_version,protocol_ref,
     capability_evidence_id,report_ref,report_checksum,completed_at,valid_until,reviewer_staff_id,revokes_id,revoke_reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'synthetic:report',$10,
      COALESCE($11::timestamptz, date_trunc('second', clock_timestamp())),
      COALESCE($12::timestamptz, date_trunc('second', clock_timestamp()) + interval '90 days'),$13,$14,$15)`,
  [id, runId, value('connection_id'), value('environment'), override.status ?? 'PASS',
    value('configuration_revision'), value('credential_key_version'), value('protocol_ref'),
    value('capability_evidence_id'), hex64(id), override.completed_at ?? null, override.valid_until ?? null,
    staffId, override.revokes_id ?? null, override.revoke_reason ?? null]);
  return id;
}
