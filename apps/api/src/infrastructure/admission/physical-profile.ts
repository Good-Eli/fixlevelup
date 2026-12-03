import { Client } from 'pg';
import type { DatabaseConfig } from '../database/runtime-database.js';
import { LegacyReadinessProbes } from '../database/legacy-readiness.js';
import { probeP05Catalog } from '../database/p05-profile-catalog.js';
import { p07HistoryHeadMatches, probeP07Family } from '../database/p07-profile-catalog.js';
import type { AdmissionConnection } from './admission.js';
import type { ProofProfile } from './proof.js';
import { matchesRuntimeTarget } from './runtime-admission.js';
import type { RuntimeAdmission } from './runtime-admission.js';

/** Exact legacy/P04 and P05/P07 checks on the caller's already pinned connection. */
export async function verifyPhysicalProfile(client: AdmissionConnection, target: Pick<DatabaseConfig, 'database'>,
  profile: ProofProfile): Promise<boolean> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    // P07 keeps its own legacy, catalog and request-chain expectations. The
    // runtime readiness probes use the same physical composition.
    return profile === 'P07'
      ? await probeP07Family(client, target.database)
      : await probeP05Family(client, target, profile);
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Launcher-only preflight on an operator session pinned to the target database. */
export async function verifyP07OperatorProfile(client: AdmissionConnection,
  target: { readonly database: string; readonly databaseOid: number }): Promise<boolean> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query('SET LOCAL search_path=pg_catalog,public');
    const { rows: [identity] } = await client.query<{ matches: boolean }>(`SELECT
      current_user='fixlevelup_migrator' AND session_user=current_user
      AND current_database()=$1 AND EXISTS (SELECT FROM pg_catalog.pg_database
        WHERE datname=current_database() AND oid=$2::oid) AS matches`, [target.database, target.databaseOid]);
    return identity?.matches === true && await p07HistoryHeadMatches(client)
      && await probeP07Family(client, target.database, 'fixlevelup_migrator');
  } finally {
    await client.query('ROLLBACK');
  }
}

/** The historical families: readiness with their own expectations, then the pin. */
async function probeP05Family(client: AdmissionConnection, target: Pick<DatabaseConfig, 'database'>,
  profile: Exclude<ProofProfile, 'P07'>): Promise<boolean> {
  const probes = new LegacyReadinessProbes(client, target.database, true, 'fixlevelup_runtime', 'S3');
  if (!await probes.ready() || !await probes.catalogManagementReady()) { return false; }
  return await probeP05Catalog(client, profile);
}

export type ProfileVerifier = (admission: RuntimeAdmission, pinned?: AdmissionConnection) => Promise<boolean>;

/** Preflight never constructs a business Pool or Prisma instance. */
export function physicalProfileVerifier(database: DatabaseConfig): ProfileVerifier {
  const target = Object.freeze({ ...database });
  return async (admission, pinned) => {
    if (!matchesRuntimeTarget(admission, target)) { return false; }
    const own = pinned === undefined ? new Client({ ...target, connectionTimeoutMillis: 1000,
      statement_timeout: 1000, query_timeout: 2000,
      options: '-c default_transaction_read_only=on -c lock_timeout=1000',
      application_name: 'fixlevelup-profile-metadata' }) : undefined;
    const client = pinned ?? own;
    if (!client) { return false; }
    try {
      if (own) { await own.connect(); }
      await admission.gate.verifyConnection(client, new Date());
      if (!await verifyPhysicalProfile(client, target, admission.binding.profile)) { return false; }
      await admission.gate.verifyConnection(client, new Date());
      return true;
    } catch { return false; }
    finally { await own?.end().catch(() => undefined); }
  };
}
