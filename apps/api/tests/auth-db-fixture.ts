import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Client } from 'pg';
import { hashPassword } from '../src/staff/password.js';

const migrationRoot = resolve(import.meta.dirname, '../../../prisma/migrations');
// The numerical sequence restarts for each migration day. Keep the expected names independent of discovery.
function migrationDay(day: string, steps: readonly string[]): string[] {
  return steps.map((step, index) => `${day}${String(index + 1).padStart(4, '0')}00_${step}`);
}
const expectedSteps = [
  ...migrationDay('20261120', [
    'technical_audit_outbox', 'technical_outbox_attempts', 'technical_outbox_leases',
    'staff_identity', 'web_auth', 'authorization', 'staff_telegram_auth', 'staff_deactivation_grant', 'rbac',
  ]),
  ...migrationDay('20261121', ['city_foundation', 'service_areas', 'geography_access', 'settings_legal_references',
    'file_upload_reservations']),
  '20261122000100_file_upload_attempts',
  '20261122000200_file_processing_access',
  '20261122000300_file_privacy_deletion',
  '20261122000400_settings_management',
  '20261122000500_catalog_fixed_prices',
  '20261122000600_pricing_rules_ranges',
  '20261122000700_catalog_management',
  '20261123000100_request_intake_foundation',
  '20261124000100_form_session_foundation',
  '20261125000100_request_intake_effects',
];
/**
 * P07-01a: the channel identity chain that continues the P05 snapshot. It is kept
 * as a separate list on purpose. `authFixtureMigrations` is the historical P05
 * chain that every P05/P06 fixture and every S0–S3 profile cap addresses; folding
 * the P07 migrations into it would silently move those boundaries and turn an S3
 * proof into a P07 one.
 */
const expectedP07Steps = [
  '20261201000100_p07_channel_identity',
  '20261201000200_p07_channel_consent',
  '20261201000300_p07_request_origin',
  '20261201000400_p07_actor_channel',
  '20261201000500_p07_channel_sources',
  '20261201000600_p07_acl',
  '20261201000700_p07_request_effect_actor_guard',
  // P07-02a: continuation decisions, reissue record, command journal and the widened
  // number-match predicate of the request effect guard.
  '20261202000100_p07_identity_continuations',
  // P07-02b: one-time previous-account confirmation, number replacement, the versioned
  // MAX consent and the one-time use of the proofs of these operations.
  '20261202000200_p07_link_confirmations_number_change',
  // P07-03a: the one-time web channel link, its single completion, the temporary
  // candidate snapshot and the append-only link journal.
  '20261203000100_p07_channel_link',
  // P07-03b: the self-call code, the city queue, the phone invitation and the
  // attestations of a phone request.
  '20261203000200_p07_preliminary_phone_intake',
  // P07-04a/b: history groups, invitations, visibility settings, revocation journal.
  '20261204000100_p07_history_groups',
  // P07-04c: client intake drafts, client files, dual-branch grants and detachments.
  '20261204000200_p07_client_files',
  // P07-05a: notifications, delivery attempts, reserve settings and D80 number prompts.
  '20261205000100_p07_notifications',
  // P07-05b: request messages, general inquiries, callbacks and reply deliveries.
  '20261205000200_p07_messages_callback',
  // P07-06a: connection revisions and controls, customer channel options, the offer
  // catalog and the channel policy with their current pointers, the admin journal and
  // the proof admission verdicts.
  '20261206000100_p07_channel_admin_catalog',
  // P07-06a: D capability evidence, C-tech check runs/results, C-live runs/results.
  '20261206000200_p07_channel_evidence',
  // P07-06a: append-only and guard triggers, ownership FKs, channels.* catalogue codes
  // for SYSTEM ADMIN and the per-column runtime ACL.
  '20261206000300_p07_channel_admin_acl',
  // P07-STORE: the off-site cloud witness tables, the cloud.witness.* catalogue codes
  // for SYSTEM ADMIN, the generation-1 bootstrap seed and the per-column runtime ACL.
  '20261207000100_p07_cloud_event_witness',
  // P07-ADAPTER-CORE: the six channel-adapter runtime tables (inbox with retention/scrub,
  // permission events and their projection, Living Card, UI tokens, A2 builder state),
  // the MAX `DECLINED` consent action, the isolated-lineage guard of `request_effect_guard`
  // and the D114 estimate-fault / express-threshold deltas with their pricing guards.
  '20261208000100_p07_channel_adapter_runtime',
  // STAFF-PWA-CORE: STAFF_PWA web session channel, device metadata, must_change_password,
  // 5 staff notification/throttle tables, cleanup_web_sessions update and 3 RBAC permissions.
  '20261209000100_staff_pwa_core',
  // P04-EXT: catalog item warranty/complexity, discount showcase buttons, policy warranty
  // corridor, master markup cap, item rounding step and two-mode referral settings.
  '20261210000100_p04_ext_warranty_markup_referral',
];
function discoverAllMigrations(): readonly string[] {
  return readdirSync(migrationRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^\d{14}_/.test(entry.name)).map(entry => entry.name).sort();
}
/** The exact P05 prefix; every S0–S3 cap and every P05/P06 fixture addresses it. */
function discoverMigrations(): readonly string[] {
  const dirs = discoverAllMigrations();
  if (dirs.length < expectedSteps.length || !expectedSteps.every((step, i) => dirs[i] === step)) {
    throw new Error('Unexpected auth fixture migration chain');
  }
  return Object.freeze(dirs.slice(0, expectedSteps.length));
}
export const authFixtureMigrations = discoverMigrations();
/** The same historical P05 snapshot, under its profile name (S3 = 24 migrations). */
export const p05FixtureMigrations: readonly string[] = authFixtureMigrations;
/**
 * The full chain including the P07 family; the P07 profile is admitted on it.
 *
 * The reviewed chain is asserted as an exact PREFIX and then sliced, exactly like
 * `discoverMigrations` above slices the P05 prefix. A later slice that adds its own
 * migration to `prisma/migrations` must not be applied by THIS fixture: the P07 physical
 * pins were measured through `P07_HEAD`, so appending a newer migration would move the
 * profile under the fixture and make every P07 assertion answer about a different
 * schema. That slice owns its own head and its own fixture.
 */
export const p07FixtureMigrations: readonly string[] = (() => {
  const dirs = discoverAllMigrations();
  const expected = [...expectedSteps, ...expectedP07Steps];
  if (dirs.length < expected.length || !expected.every((step, i) => dirs[i] === step)) {
    throw new Error('Unexpected P07 fixture migration chain');
  }
  return Object.freeze(dirs.slice(0, expected.length));
})();

export async function migrateAuthFixture(db: Client, database: string, capBefore?: string): Promise<void> {
  // Isolation guard: only an allowlisted disposable database may be migrated by a fixture.
  if (process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] !== '1'
    || !/^fixlevelup_(bootstrap|recovery|web_auth|auth_e2e|legal|configuration)_test_[a-f0-9]{24}$/.test(database)
    || (await db.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db !== database) {
    throw new Error('Refusing non-isolated auth fixture');
  }
  const end = capBefore === undefined ? authFixtureMigrations.length : authFixtureMigrations.indexOf(capBefore);
  if (end < 1) { throw new Error('Unknown auth fixture cap'); }
  for (const migration of authFixtureMigrations.slice(0,end)) {
    await db.query(readFileSync(resolve(migrationRoot, migration, 'migration.sql'), 'utf8'));
  }
}

/**
 * Applies the whole chain including the P07 family. Same isolation guard as
 * `migrateAuthFixture`: only an allowlisted disposable database is migrated, and
 * the caller has already proved its own connection identity.
 */
export async function migrateP07Fixture(db: Client, database: string): Promise<void> {
  if (process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] !== '1'
    || !/^fixlevelup_(bootstrap|recovery|web_auth|auth_e2e|legal|configuration)_test_[a-f0-9]{24}$/.test(database)
    || (await db.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db !== database) {
    throw new Error('Refusing non-isolated P07 fixture');
  }
  for (const migration of p07FixtureMigrations) {
    await db.query(readFileSync(resolve(migrationRoot, migration, 'migration.sql'), 'utf8'));
  }
}

/**
 * Applies the P07 chain UP TO (exclusive) `stopBefore`, and returns the remaining
 * migrations so a caller can continue the very same chain later. This is what makes
 * an upgrade provable: a row written on the old schema is then judged by the new
 * constraints of the next migration, instead of the test asserting on a schema that
 * never saw the row.
 */
export async function migrateP07FixtureUntil(db: Client, database: string,
  stopBefore: string): Promise<readonly string[]> {
  if (process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] !== '1'
    || !/^fixlevelup_(bootstrap|recovery|web_auth|auth_e2e|legal|configuration)_test_[a-f0-9]{24}$/.test(database)
    || (await db.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db !== database) {
    throw new Error('Refusing non-isolated P07 upgrade fixture');
  }
  const stop = p07FixtureMigrations.indexOf(stopBefore);
  if (stop < 1) { throw new Error(`Unknown P07 chain stop: ${stopBefore}`); }
  for (const migration of p07FixtureMigrations.slice(0, stop)) {
    await db.query(readFileSync(resolve(migrationRoot, migration, 'migration.sql'), 'utf8'));
  }
  return Object.freeze(p07FixtureMigrations.slice(stop));
}

/** Applies the named remainder of the chain, in order. */
export async function migrateP07FixtureRest(db: Client, migrations: readonly string[]): Promise<void> {
  for (const migration of migrations) {
    await db.query(readFileSync(resolve(migrationRoot, migration, 'migration.sql'), 'utf8'));
  }
}

/** SHA-256 of the migration script with the newline form normalized, so the
 * pinned manifest does not depend on the checkout's CRLF/LF representation. */function migrationChecksum(migration: string): string {
  const sql = readFileSync(resolve(migrationRoot, migration, 'migration.sql'), 'utf8').replaceAll('\r\n', '\n');
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

interface ManifestEntry {
  readonly name: string;
  readonly checksum: string;
}

/** Stable SHA-256 of the ordered `name:checksum` manifest. */
function manifestDigest(entries: readonly ManifestEntry[]): string {
  return createHash('sha256')
    .update(entries.map((entry) => `${entry.name}:${entry.checksum}`).join('\n'), 'utf8')
    .digest('hex');
}

/**
 * Writes the REAL Prisma migration history into `foundation._prisma_migrations`
 * (the exact table shape Prisma uses) for the pinned chain, with one completed,
 * non-rolled-back record per migration and the exact SHA-256 of the migration
 * script as the checksum. The table is (re)created and fully repopulated, so
 * the fixture history is exactly the manifest — never an accumulation of runs.
 * The returned digest is the same value `verifyOperatorMigrationHistory`
 * recomputes from the database rows.
 */
export async function installPinnedMigrationHistory(
  db: Pick<Client, 'query'>,
  migrations: readonly string[] = authFixtureMigrations,
): Promise<{ readonly historyManifestDigest: string }> {
  await db.query(`CREATE TABLE IF NOT EXISTS foundation._prisma_migrations (
    id text PRIMARY KEY,
    checksum varchar(64) NOT NULL,
    finished_at timestamptz,
    migration_name varchar(255) NOT NULL,
    logs text,
    rolled_back_at timestamptz,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    applied_steps_count integer NOT NULL DEFAULT 1
  )`);
  const entries = migrations.map((name) => ({ name, checksum: migrationChecksum(name) }));
  await db.query('DELETE FROM foundation._prisma_migrations');
  for (const entry of entries) {
    await db.query(`INSERT INTO foundation._prisma_migrations
      (id, checksum, finished_at, migration_name, rolled_back_at, applied_steps_count)
      VALUES ($1, $2, clock_timestamp(), $3, NULL, 1)`, [randomUUID(), entry.checksum, entry.name]);
  }
  return { historyManifestDigest: manifestDigest(entries) };
}

interface MigrationHistoryRow {
  readonly migration_name: string;
  readonly checksum: string;
  readonly finished_at: Date | null;
  readonly rolled_back_at: Date | null;
  readonly applied_steps_count: number;
}

/**
 * Operator-contour preflight (docs/P05-PLAN.md §7 item 1): reads the REAL
 * migration history and refuses on any deviation — a missing migration, an
 * extra/unknown row, a NULL `finished_at`, a rolled-back record, an applied
 * steps count other than 1, or a checksum that is not the exact SHA-256 of the
 * pinned migration script. Every failure returns `ok: false` with an empty
 * digest; the digest is only produced for a fully verified history.
 */
export async function verifyOperatorMigrationHistory(
  db: Pick<Client, 'query'>,
  expectedMigrations: readonly string[] = authFixtureMigrations,
): Promise<{ readonly ok: boolean; readonly historyManifestDigest: string }> {
  const failed = { ok: false, historyManifestDigest: '' } as const;
  let rows: readonly MigrationHistoryRow[];
  try {
    const result = await db.query<MigrationHistoryRow>(
      `SELECT migration_name, checksum, finished_at, rolled_back_at, applied_steps_count
         FROM foundation._prisma_migrations
         ORDER BY migration_name ASC`);
    rows = result.rows;
  } catch {
    // An absent/unreadable history table is a failed preflight, never a success.
    return failed;
  }
  if (rows.length !== expectedMigrations.length) { return failed; }
  const entries: ManifestEntry[] = [];
  for (const [index, expected] of expectedMigrations.entries()) {
    const row = rows[index];
    if (row === undefined
      || row.migration_name !== expected
      || !(row.finished_at instanceof Date)
      || row.rolled_back_at !== null
      || row.applied_steps_count !== 1) {
      return failed;
    }
    let checksum: string;
    try { checksum = migrationChecksum(expected); } catch { return failed; }
    if (row.checksum !== checksum) { return failed; }
    entries.push({ name: expected, checksum });
  }
  return { ok: true, historyManifestDigest: manifestDigest(entries) };
}

export async function inFixtureTransaction<T>(db: Client, run: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try { const result = await run(); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
}

type SystemRole = 'ADMIN' | 'MANAGER' | 'TECHNICIAN';
async function assign(db: Client, staffId: string, role: SystemRole, actor: string | null) {
  const result = await db.query(`INSERT INTO foundation.staff_role_assignments (id,staff_id,role_id,assigned_by)
    SELECT gen_random_uuid(),$1,r.id,$3 FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code=$2 AND r.status='ACTIVE'`, [staffId, role, actor]);
  if (result.rowCount !== 1) { throw new Error('Missing system role'); }
}

// Caller owns the transaction, including its commit point in the lock regression.
export async function insertWebStaff(db: Client, role: SystemRole = 'ADMIN', login: string = randomUUID(), password: string = randomUUID(), actor: string | null = null) {
  const id = randomUUID();
  await db.query("INSERT INTO foundation.staff (id,role,employment_state) VALUES ($1,$2,'ACTIVE')", [id, role]);
  await db.query('INSERT INTO foundation.staff_web_credentials (staff_id,login,password_hash) VALUES ($1,$2,$3)', [id, login, await hashPassword(password)]);
  await assign(db, id, role, actor);
  return id;
}

export function spareAdmin(db: Client, actor: string) {
  return inFixtureTransaction(db, () => insertWebStaff(db, 'ADMIN', undefined, undefined, actor));
}

export function reassignFixture(db: Client, staffId: string, role: SystemRole, actor: string) {
  return inFixtureTransaction(db, async () => {
    await db.query("UPDATE foundation.staff SET employment_state='ACTIVE', role=$2 WHERE id=$1", [staffId, role]);
    const revoked = await db.query(`UPDATE foundation.staff_role_assignments SET revoked_at=clock_timestamp(), revoked_by=$2
      WHERE staff_id=$1 AND revoked_at IS NULL`, [staffId, actor]);
    if (revoked.rowCount !== 1) { throw new Error('Missing current assignment'); }
    await assign(db, staffId, role, actor);
  });
}
