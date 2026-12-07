/**
 * P07-STORE · migration 043 on a POPULATED 042 schema and through a real
 * `pg_dump --format=custom` → `pg_restore` round trip
 * (docs/P07-STORE-CONTRACT.md §6, §7.4; audit F-30).
 *
 * `p07-store-migrations-db.test.ts` proves the shape of 043 on a FRESH database. This
 * suite proves the two integration facts a fresh schema cannot:
 *
 *  1. `001..042` is applied first, real rows are written on THAT schema (a bootstrapped
 *     staff row, a CUSTOM role, its `role_permissions` grant, an `audit_logs` row and an
 *     extra `foundation.permissions` marker row), and only then 043 is applied — proving
 *     the upgrade preserves every pre-existing row and adds exactly the five tables, the
 *     six functions, the two catalogue rows and the generation-1 seed.
 *  2. The schema survives a custom-format archive: `pg_dump` of the upgraded database is
 *     restored into a second fresh database and the restored copy must carry the same
 *     tables, functions, catalogue rows, seed rows AND triggers — in particular the
 *     POST-DATA row and TRUNCATE triggers, which a data-first restore is most likely to
 *     lose.
 *
 * The archive tools are the PostgreSQL 18.7 client. The LOCAL/lab client is preferred:
 * inside the lab image the reviewed tools live at `/opt/p05-lab/bin` with their libraries
 * at `/opt/p05-lab/lib`, and a host `pg_dump` on `PATH` is equally acceptable — both are
 * probed first, and the client MAJOR version is required to be 18 (a client of another
 * major against the 18.7 server is not the transport this proof claims). Only when no
 * local client exists at all does the suite fall back to `docker exec
 * fixlevelup-dev-postgres`, which is a DEV-only convenience and never the primary path.
 *
 * The tools are used verbatim — nothing here re-creates a trigger or a function by hand —
 * and if no client is found the test FAILS with an explicit message instead of being
 * replaced by a weaker assertion. `pg_restore` runs with `--no-owner` because the archive
 * is restored by `fixlevelup_migrator`, which owns every object in the source database;
 * without it the restore would try to reassign ownership and could silently skip objects.
 * Diagnostics are sanitized: the closed status plus one redacted line, never up to 800
 * bytes of raw driver output that can carry a DSN, a role name or a credential.
 */
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { P07_FUNCTIONS, P07_TABLES } from '../src/infrastructure/database/p07-profile-catalog.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { p07DatabaseIntegration, startP07Upgrade } from './p07-fixture.js';
import type { P07UpgradeFixture } from './p07-fixture.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';

const HEAD = '20261207000100_p07_cloud_event_witness';
/**
 * The chain head that follows `043`. `startP07Upgrade(HEAD)` stops BEFORE `043`, so
 * `continueChain()` applies `043` and then this slice's `044` on the same populated 042
 * schema; the `043` artifacts are still proved absent before the upgrade.
 */
const ADAPTER_HEAD = '20261208000100_p07_channel_adapter_runtime';
const STAFF_PWA_HEAD = '20261209000100_staff_pwa_core';
const P04_EXT_HEAD = '20261210000100_p04_ext_warranty_markup_referral';
const SEED_REVISION = '00000000-0000-4000-8000-000000000431';
/** The second revision the round trip must carry, so `active_generation > 1`. */
const SECOND_REVISION = '00000000-0000-4000-8000-000000000432';
const SECOND_PROBE = '00000000-0000-4000-8000-000000000433';
const FAILED_PROBE = '00000000-0000-4000-8000-000000000434';
const SWITCH_RECEIPT = '00000000-0000-4000-8000-000000000435';
const CONTAINER = 'fixlevelup-dev-postgres';
const CONNECTION = { host: '127.0.0.1' as const, port: 55432 };
const DISPOSABLE = /^fixlevelup_configuration_test_[a-f0-9]{24}$/;
/** The only PostgreSQL major the reviewed archive proof is defined on. */
const REQUIRED_PG_MAJOR = 18;

/** The five tables migration 043 creates (also pinned by the P07 profile catalogue). */
const TABLES = [
  'cloud_witness_profile_revisions', 'cloud_witness_generations', 'cloud_witness_probes',
  'cloud_witness_state', 'cloud_witness_command_results',
] as const;
/** The six functions migration 043 creates (also pinned by the P07 profile catalogue). */
const FUNCTIONS = [
  'cloud_witness_immutable', 'cloud_witness_no_truncate',
  'cloud_witness_profile_revisions_seq_guard', 'cloud_witness_generations_seq_guard',
  'cloud_witness_state_guard', 'cloud_witness_role_permissions_admin_only_guard',
] as const;

type Sql = Pick<PoolClient, 'query'>;

// ---------------------------------------------------------------------------
// Inventory reads shared by the source and the restored database
// ---------------------------------------------------------------------------

interface CatalogueRow { code: string; module: string; description: string; protected: boolean; active: boolean }
interface GrantRow { code: string; scope_type: string; role_code: string; role_type: string; enabled: boolean }
interface TriggerRow { table: string; trigger: string; tgtype: number; function: string }

interface CloudWitnessInventory {
  readonly tableCount: number;
  readonly functionCount: number;
  readonly tables: readonly string[];
  readonly functions: readonly string[];
  readonly catalogue: readonly CatalogueRow[];
  readonly grants: readonly GrantRow[];
  /** The three seed rows as one JSON value; `null` while 043 is not installed. */
  readonly seed: unknown;
  /** Every probe row, so a restored archive must carry PASS and FAIL alike. */
  readonly probes: unknown;
  /** Every idempotency-journal row, the fourth populated 043 table of the round trip. */
  readonly commands: unknown;
  readonly triggers: readonly TriggerRow[];
}

/**
 * Everything the archive proof compares, read with the same statements on both sides.
 * `tgtype` is the raw `pg_trigger.tgtype` bitmask (1 = ROW, 2 = BEFORE, 4 = INSERT,
 * 8 = DELETE, 16 = UPDATE, 32 = TRUNCATE), so the comparison also proves the LEVEL of
 * every trigger: a statement TRUNCATE trigger must have bit 32 and NOT bit 1.
 */
async function inventory(db: Sql): Promise<CloudWitnessInventory> {
  const tables = [...TABLES];
  const functions = [...FUNCTIONS];
  const tableCount = (await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'foundation' AND c.relkind = 'r'`)).rows[0]?.count ?? '0';
  const functionCount = (await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'foundation'`)).rows[0]?.count ?? '0';
  const presentTables = (await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'foundation' AND c.relkind = 'r' AND c.relname = ANY($1::text[])
      ORDER BY c.relname`, [tables])).rows.map((row) => row.relname);
  const presentFunctions = (await db.query<{ signature: string }>(
    `SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'foundation' AND p.proname = ANY($1::text[])
      ORDER BY 1`, [functions])).rows.map((row) => row.signature);
  const catalogue = (await db.query<CatalogueRow>(
    `SELECT code, module, description, protected, active FROM foundation.permissions
      WHERE code LIKE 'cloud.witness.%' ORDER BY code`)).rows;
  const grants = (await db.query<GrantRow>(
    `SELECT p.code, rp.scope_type, r.code AS role_code, r.role_type, rp.enabled
       FROM foundation.role_permissions rp
       JOIN foundation.permissions p ON p.code = rp.permission_code
       JOIN foundation.roles r ON r.id = rp.role_id
      WHERE p.code LIKE 'cloud.witness.%' ORDER BY p.code`)).rows;
  const triggers = (await db.query<TriggerRow>(
    `SELECT c.relname AS "table", t.tgname AS trigger, t.tgtype::int AS tgtype, p.proname AS function
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = 'foundation' AND c.relname = ANY($1::text[]) AND NOT t.tgisinternal
      ORDER BY c.relname, t.tgname`, [tables])).rows;
  const installed = (await db.query<{ present: boolean }>(
    "SELECT to_regclass('foundation.cloud_witness_state') IS NOT NULL AS present")).rows[0]?.present === true;
  const seed = installed ? (await db.query<{ snapshot: unknown }>(
    `SELECT json_build_object(
       'revisions', (SELECT json_agg(json_build_object(
           'id', id, 'profile_code', profile_code, 'revision', revision, 'bucket', bucket,
           'secret_ref', secret_ref, 'configuration_digest', configuration_digest,
           'created_by', created_by) ORDER BY revision, id)
         FROM foundation.cloud_witness_profile_revisions),
       'generations', (SELECT json_agg(json_build_object(
           'generation', generation, 'profile_revision_id', profile_revision_id,
           'activated_by', activated_by) ORDER BY generation)
         FROM foundation.cloud_witness_generations),
       'state', (SELECT json_agg(json_build_object(
           'singleton', singleton, 'active_generation', active_generation,
           'active_profile_revision_id', active_profile_revision_id,
           'row_version', row_version, 'updated_by', updated_by) ORDER BY singleton)
         FROM foundation.cloud_witness_state)) AS snapshot`)).rows[0]?.snapshot : null;
  // The probe and journal tables are populated too, so the archive proof compares them as
  // well: a data-first restore that lost a non-seed row would otherwise pass unnoticed.
  const probes = installed ? (await db.query<{ snapshot: unknown }>(
    `SELECT json_agg(json_build_object(
       'id', id, 'profile_revision_id', profile_revision_id,
       'configuration_digest', configuration_digest, 'status', status,
       'reason_code', reason_code, 'probed_by', probed_by,
       'valid', valid_until IS NOT NULL AND valid_until > probed_at) ORDER BY id) AS snapshot
       FROM foundation.cloud_witness_probes`)).rows[0]?.snapshot : null;
  const commands = installed ? (await db.query<{ snapshot: unknown }>(
    `SELECT json_agg(json_build_object(
       'actor_staff_id', actor_staff_id, 'command', command,
       'idempotency_key', idempotency_key, 'target_ref', target_ref,
       'request_digest', request_digest, 'outcome', outcome) ORDER BY command, idempotency_key)
       AS snapshot FROM foundation.cloud_witness_command_results`)).rows[0]?.snapshot : null;
  return { tableCount: Number(tableCount), functionCount: Number(functionCount),
    tables: presentTables, functions: presentFunctions, catalogue, grants, seed, probes, commands, triggers };
}

// ---------------------------------------------------------------------------
// Pre-existing rows of the 042 schema
// ---------------------------------------------------------------------------

interface StaffRowSnapshot { id: string; role: string; employment_state: string; auth_version: number; display_name: string | null }
interface RoleRowSnapshot { id: string; code: string; role_type: string; status: string; version: number }
interface PermissionRowSnapshot { code: string; module: string; description: string; protected: boolean; active: boolean }
interface RolePermissionRowSnapshot { role_id: string; permission_code: string; scope_type: string; enabled: boolean }
interface AuditRowSnapshot { id: string; operation: string; correlation_id: string; details: unknown }

interface RowsSnapshot {
  readonly staff: readonly StaffRowSnapshot[];
  readonly roles: readonly RoleRowSnapshot[];
  readonly permissions: readonly PermissionRowSnapshot[];
  readonly rolePermissions: readonly RolePermissionRowSnapshot[];
  readonly auditLogs: readonly AuditRowSnapshot[];
}

async function snapshotRows(db: Sql): Promise<RowsSnapshot> {
  return {
    staff: (await db.query<StaffRowSnapshot>(
      `SELECT id, role, employment_state, auth_version, display_name FROM foundation.staff ORDER BY id`)).rows,
    roles: (await db.query<RoleRowSnapshot>(
      `SELECT id, code, role_type, status, version FROM foundation.roles ORDER BY id`)).rows,
    permissions: (await db.query<PermissionRowSnapshot>(
      `SELECT code, module, description, protected, active FROM foundation.permissions ORDER BY code`)).rows,
    rolePermissions: (await db.query<RolePermissionRowSnapshot>(
      `SELECT role_id, permission_code, scope_type, enabled FROM foundation.role_permissions
        ORDER BY role_id, permission_code`)).rows,
    auditLogs: (await db.query<AuditRowSnapshot>(
      `SELECT id, operation, correlation_id, details FROM foundation.audit_logs ORDER BY id`)).rows,
  };
}

// ---------------------------------------------------------------------------
// pg_dump / pg_restore transport
// ---------------------------------------------------------------------------

type PgTool = 'pg_dump' | 'pg_restore';

interface ArchiveTransport {
  /** Where the client was found, for the failure message. */
  readonly label: string;
  /** The exact `--version` line the client answered with. */
  readonly version: string;
  run(tool: PgTool, args: readonly string[], input?: Buffer): Buffer;
}

/**
 * One sanitized line for an error message.
 *
 * The previous version pasted up to 800 bytes of raw stderr, which can contain a DSN, a
 * role name, a password (libpq prints the whole connection attempt) or a server path. Only
 * the FIRST non-empty line is kept, after the closed redactions, and it is capped: the
 * failure still names the tool and the status, but never leaks connection material.
 */
function sanitizeDiagnostic(value: string | Buffer | undefined): string {
  const raw = Buffer.isBuffer(value) ? value.toString('utf8') : (value ?? '');
  const line = raw.split(/\r?\n/u).map((entry) => entry.trim()).find((entry) => entry.length > 0) ?? '';
  return line
    .replace(/postgres(?:ql)?:\/\/\S+/giu, '[dsn]')
    .replace(/\bPGPASSWORD=\S+/gu, 'PGPASSWORD=[redacted]')
    .replace(/\bpassword=\S+/giu, 'password=[redacted]')
    .replace(/\b[A-Za-z0-9._%+-]+:[^@\s/]+@/gu, '[credentials]@')
    .slice(0, 160);
}

function captured(command: string, args: readonly string[], options: SpawnSyncOptions): Buffer {
  const result = spawnSync(command, [...args], options);
  const stdout = result.stdout;
  const stderr = result.stderr;
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ''} failed with status ${String(result.status)}`
      + `: ${sanitizeDiagnostic(stderr)}`);
  }
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, 'utf8');
}

/**
 * The PostgreSQL MAJOR of a client `--version` line, or `undefined` when it is not the
 * reviewed major. `pg_dump (PostgreSQL) 18.7 (Debian 18.7-1.pgdg12+1)` → `18`.
 */
function clientMajor(versionOutput: string): number | undefined {
  const match = /\(PostgreSQL\)\s+(\d+)/u.exec(versionOutput);
  return match === null ? undefined : Number(match[1]);
}

function versionLine(value: string | Buffer | undefined): string {
  return (Buffer.isBuffer(value) ? value.toString('utf8') : (value ?? '')).trim().split(/\r?\n/u)[0] ?? '';
}

/** The pinned client-tool directories of the Linux lab image. */
const LAB_TOOL_BIN = '/opt/p05-lab/bin';
const LAB_TOOL_LIB = '/opt/p05-lab/lib';

/**
 * A LOCAL client, preferred over the container: first the lab image layout (tools off-PATH
 * with their libraries under `/opt/p05-lab/lib`), then a plain `pg_dump` on `PATH`. The
 * client must be PostgreSQL 18 — a different major is not the transport this proof claims,
 * so it is skipped rather than silently used.
 */
function localTransport(): ArchiveTransport | undefined {
  const candidates: readonly { readonly bin: string; readonly env: NodeJS.ProcessEnv }[] = [
    { bin: `${LAB_TOOL_BIN}/`, env: { LD_LIBRARY_PATH: LAB_TOOL_LIB } },
    { bin: '', env: {} },
  ];
  const { migrator } = fixtureCredentials();
  for (const candidate of candidates) {
    const probe = spawnSync(`${candidate.bin}pg_dump`, ['--version'],
      { windowsHide: true, timeout: 20_000, env: { ...process.env, ...candidate.env } });
    if (probe.error !== undefined || probe.status !== 0) { continue; }
    const version = versionLine(probe.stdout);
    if (clientMajor(version) !== REQUIRED_PG_MAJOR) { continue; }
    const env = { ...process.env, ...candidate.env, PGHOST: CONNECTION.host,
      PGPORT: String(CONNECTION.port), PGUSER: 'fixlevelup_migrator', PGPASSWORD: migrator,
      PGCONNECT_TIMEOUT: '5', PGTZ: 'UTC', PGAPPNAME: 'fixlevelup-p07-store-upgrade' };
    return {
      label: `local:${candidate.bin === '' ? 'PATH' : candidate.bin}pg_dump`,
      version,
      run: (tool, args, input) => captured(`${candidate.bin}${tool}`, ['--no-password', ...args],
        { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env,
          ...(input === undefined ? {} : { input }) }),
    };
  }
  return undefined;
}

/**
 * LAST-RESORT dev client: `docker exec` into the dev PostgreSQL container.
 *
 * This is deliberately the fallback and not the primary path — the container is a DEV
 * convenience that does not exist in the lab, and the local socket it uses is not the
 * reviewed transport. It connects as the SAME `fixlevelup_migrator` identity as the local
 * client (the socket is trusted inside the container, so no credential is passed), because
 * the restore identity is part of the proof: `pg_restore --no-owner` is only correct when
 * the restoring role owns the source objects. A different identity would silently change
 * the ownership and ACL of every restored object. The version is checked the same way.
 */
function dockerTransport(): ArchiveTransport | undefined {
  const probe = spawnSync('docker', ['exec', CONTAINER, 'pg_dump', '--version'],
    { windowsHide: true, timeout: 20_000 });
  if (probe.error !== undefined || probe.status !== 0) { return undefined; }
  const version = versionLine(probe.stdout);
  if (clientMajor(version) !== REQUIRED_PG_MAJOR) { return undefined; }
  const socket = ['--host=/var/run/postgresql', '--port=5432', '-U', 'fixlevelup_migrator', '--no-password'];
  return {
    label: `docker:${CONTAINER}`,
    version,
    run: (tool, args, input) => captured('docker', ['exec', '-i', CONTAINER, tool, ...socket, ...args],
      { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
        ...(input === undefined ? {} : { input }) }),
  };
}

/**
 * The archive transport of this proof: the LOCAL/lab PostgreSQL 18 client first, the dev
 * container only as a last resort. `undefined` means neither exists, which the test turns
 * into an explicit failure instead of a weaker assertion.
 */
function archiveTransport(): ArchiveTransport | undefined {
  return localTransport() ?? dockerTransport();
}

// ---------------------------------------------------------------------------
// The populated 042 -> 043 upgrade
// ---------------------------------------------------------------------------

p07DatabaseIntegration('P07-STORE 043 upgrade from a populated 042 and archive round trip', () => {
  let upgrade: P07UpgradeFixture;
  let staffId = '';
  let adminRoleId = '';
  let customRoleId = '';
  let beforeInventory: CloudWitnessInventory;
  let afterInventory: CloudWitnessInventory;
  let beforeRows: RowsSnapshot;
  let afterRows: RowsSnapshot;
  let applied: readonly string[] = [];

  beforeAll(async () => {
    // The chain stops BEFORE 043: everything below is written on the real 042 schema.
    upgrade = await startP07Upgrade(HEAD);
    staffId = (await bootstrapFirstAdmin(upgrade.migrator, {
      login: `p07-store-upgrade-${randomBytes(8).toString('hex')}`,
      password: `Synthetic-P07-Store-${randomBytes(8).toString('hex')}!`,
    })).staffId;
    const admin = (await upgrade.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'ADMIN'`)).rows[0];
    if (admin === undefined) { throw new Error('Missing SYSTEM ADMIN role'); }
    adminRoleId = admin.id;
    // A representative CUSTOM role, one representative grant, one representative
    // permission-catalogue row and one representative audit row: all must be untouched.
    customRoleId = randomUUID();
    await upgrade.migrator.query(
      'INSERT INTO foundation.roles (id, code, name, description) VALUES ($1, $2, $3, $4)',
      [customRoleId, `CUSTOM_P07STORE_${customRoleId.slice(0, 8).toUpperCase()}`, 'P07-STORE upgrade role',
        'Representative pre-043 role']);
    await upgrade.migrator.query(
      `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
       VALUES ($1, 'roles.read', 'GLOBAL', true)`, [customRoleId]);
    await upgrade.migrator.query(
      `INSERT INTO foundation.permissions (code, module, description, protected, active)
       VALUES ('p07.upgrade.marker', 'upgrade', 'Representative pre-043 catalogue row', false, true)`);
    await upgrade.migrator.query(
      `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
       VALUES ($1, 'P07_STORE_UPGRADE_FIXTURE', $2, $3::jsonb)`,
      [randomUUID(), randomUUID(), JSON.stringify({ marker: 'pre-043', staffId })]);
    beforeInventory = await inventory(upgrade.migrator);
    beforeRows = await snapshotRows(upgrade.migrator);
    applied = await upgrade.continueChain();
    // Fill EVERY 043 table with real, non-seed data before the archive is taken. A dump of
    // the bootstrap seed alone would prove only that `generation = 1` survives; the switch
    // that a rolled-back database must be able to replay is `active_generation > 1` with an
    // advanced `row_version`, so the round trip below has to carry exactly that state.
    await upgrade.migrator.query(
      `INSERT INTO foundation.cloud_witness_profile_revisions
         (id, profile_code, revision, endpoint, region, bucket, key_prefix, secret_ref,
          configuration_digest, reason, created_by)
       VALUES ($1, 'YANDEX_CLOUD', 2, 'https://storage.yandexcloud.net', 'ru-central1',
         'fixlevelup-witness', 'witness', 'env:cw_yc_main', repeat('a', 64),
         'second revision of the cloud profile', $2)`, [SECOND_REVISION, staffId]);
    await upgrade.migrator.query(
      `INSERT INTO foundation.cloud_witness_probes
         (id, profile_revision_id, configuration_digest, status, reason_code, probed_by,
          probed_at, valid_until)
       VALUES ($1, $2, repeat('a', 64), 'PASS', NULL, $3, clock_timestamp(),
         clock_timestamp() + interval '1 hour')`, [SECOND_PROBE, SECOND_REVISION, staffId]);
    // A FAIL probe too: the archive must carry a closed failure row with no `valid_until`.
    await upgrade.migrator.query(
      `INSERT INTO foundation.cloud_witness_probes
         (id, profile_revision_id, configuration_digest, status, reason_code, probed_by,
          probed_at, valid_until)
       VALUES ($1, $2, repeat('0', 64), 'FAIL', 'CONNECT_FAILED', $3, clock_timestamp(), NULL)`,
      [FAILED_PROBE, SEED_REVISION, staffId]);
    await upgrade.migrator.query(
      `INSERT INTO foundation.cloud_witness_generations (generation, profile_revision_id, activated_by, reason)
       VALUES (2, $1, $2, 'switch to the second revision')`, [SECOND_REVISION, staffId]);
    await upgrade.migrator.query(
      `UPDATE foundation.cloud_witness_state
          SET active_profile_revision_id = $1, active_generation = 2, row_version = 2, updated_by = $2`,
      [SECOND_REVISION, staffId]);
    await upgrade.migrator.query(
      `INSERT INTO foundation.cloud_witness_command_results
         (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
       VALUES ($1, 'SWITCH_CLOUD_WITNESS_PROFILE', $2, $3, repeat('b', 64), $4::jsonb)`,
      [staffId, SWITCH_RECEIPT, SECOND_REVISION,
        JSON.stringify({ applied: true, replayed: false, activeGeneration: 2 })]);
    afterInventory = await inventory(upgrade.migrator);
    afterRows = await snapshotRows(upgrade.migrator);
  }, 240_000);

  afterAll(async () => { await upgrade.close(); }, 60_000);

  it('applies migrations 043..046 on top of the populated 042 schema', () => {
    expect(applied).toEqual([HEAD, ADAPTER_HEAD, STAFF_PWA_HEAD, P04_EXT_HEAD]);
    // 043 really was absent before the upgrade: no table, no function, no seed row.
    expect(beforeInventory.tables).toEqual([]);
    expect(beforeInventory.functions).toEqual([]);
    expect(beforeInventory.seed).toBeNull();
    expect(beforeInventory.probes).toBeNull();
    expect(beforeInventory.commands).toBeNull();
    expect(beforeInventory.catalogue).toEqual([]);
    expect(beforeInventory.grants).toEqual([]);
    expect(beforeInventory.triggers).toEqual([]);
  });

  it('creates the five tables and the six functions and pins them in the profile catalogue', () => {
    for (const table of TABLES) { expect(P07_TABLES).toContain(table); }
    for (const fn of FUNCTIONS) { expect(P07_FUNCTIONS).toContain(fn); }
    expect(afterInventory.tables).toEqual([...TABLES].sort());
    expect(afterInventory.functions).toEqual([...FUNCTIONS].map((name) => `foundation.${name}()`).sort());
    // Nothing else appeared in the 043 namespace: 043 owns exactly five relations and six
    // functions. The same `continueChain()` call also applies 044 (six relations and ten
    // functions), 045 (five relations and six new functions) and 046 (column deltas only),
    // so the TOTAL counts grow by the sum of the chain.
    expect(afterInventory.tableCount).toBe(beforeInventory.tableCount + 5 + 6 + 5);
    expect(afterInventory.functionCount).toBe(beforeInventory.functionCount + 6 + 10 + 6);
  });

  it('seeds the two cloud.witness.* catalogue rows on SYSTEM ADMIN at GLOBAL only', () => {
    expect(afterInventory.catalogue).toEqual([
      { code: 'cloud.witness.manage', module: 'cloud_witness',
        description: 'Probe and switch active cloud security witness profile', protected: false, active: true },
      { code: 'cloud.witness.read', module: 'cloud_witness',
        description: 'Read cloud security witness profiles and probes', protected: false, active: true },
    ]);
    expect(afterInventory.grants).toEqual([
      { code: 'cloud.witness.manage', scope_type: 'GLOBAL', role_code: 'ADMIN', role_type: 'SYSTEM', enabled: true },
      { code: 'cloud.witness.read', scope_type: 'GLOBAL', role_code: 'ADMIN', role_type: 'SYSTEM', enabled: true },
    ]);
  });

  it('seeds generation 1 and then carries the switched generation 2 with row_version 2', async () => {
    const { rows: [revision] } = await upgrade.migrator.query<{
      id: string; profile_code: string; revision: string; bucket: string; secret_ref: string;
      configuration_digest: string; created_by: string | null;
    }>(`SELECT id, profile_code, revision::text AS revision, bucket, secret_ref, configuration_digest, created_by
          FROM foundation.cloud_witness_profile_revisions WHERE id = $1`, [SEED_REVISION]);
    expect(revision).toEqual({ id: SEED_REVISION, profile_code: 'YANDEX_CLOUD', revision: '1',
      bucket: 'unconfigured-bootstrap-placeholder', secret_ref: 'env:cw_bootstrap_unconfigured',
      configuration_digest: '0'.repeat(64), created_by: null });
    // The bootstrap seed is the first generation and the FIRST revision, not the last.
    const { rows: generations } = await upgrade.migrator.query<{ generation: string;
      profile_revision_id: string; activated_by: string | null }>(
      `SELECT generation::text AS generation, profile_revision_id, activated_by
         FROM foundation.cloud_witness_generations ORDER BY generation`);
    expect(generations[0]).toEqual({ generation: '1', profile_revision_id: SEED_REVISION, activated_by: null });
    expect(generations).toHaveLength(2);
    expect(generations[1]).toEqual({ generation: '2', profile_revision_id: SECOND_REVISION,
      activated_by: staffId });
    // The populated singleton: a switched generation with an advanced version, which is the
    // state a rolled-back database has to be able to replay from the archive.
    const { rows: state } = await upgrade.migrator.query<{ singleton: boolean; active_generation: string;
      row_version: string; updated_by: string | null }>(
      `SELECT singleton, active_generation::text AS active_generation, row_version::text AS row_version, updated_by
         FROM foundation.cloud_witness_state`);
    expect(state).toHaveLength(1);
    expect(state[0]).toEqual({ singleton: true, active_generation: '2', row_version: '2', updated_by: staffId });
    expect(Number(state[0]?.active_generation)).toBeGreaterThan(1);
    expect(Number(state[0]?.row_version)).toBeGreaterThan(1);
    // Both probe shapes are present: a PASS with a validity window and a FAIL with a code.
    const { rows: probes } = await upgrade.migrator.query<{ status: string; reason_code: string | null;
      valid: boolean }>(`SELECT status, reason_code,
        valid_until IS NOT NULL AND valid_until > probed_at AS valid
        FROM foundation.cloud_witness_probes ORDER BY status`);
    expect(probes).toEqual([{ status: 'FAIL', reason_code: 'CONNECT_FAILED', valid: false },
      { status: 'PASS', reason_code: null, valid: true }]);
    // The idempotency journal is populated too, so the archive proof has a fourth filled table.
    const { rows: receipts } = await upgrade.migrator.query<{ command: string; target_ref: string }>(
      `SELECT command, target_ref FROM foundation.cloud_witness_command_results`);
    expect(receipts).toEqual([{ command: 'SWITCH_CLOUD_WITNESS_PROFILE', target_ref: SECOND_REVISION }]);
  });

  it('leaves every pre-existing row untouched and adds only the two catalogue grants', () => {
    // The rows written on the 042 schema are byte-identical after 043.
    expect(afterRows.staff).toEqual(beforeRows.staff);
    expect(afterRows.roles).toEqual(beforeRows.roles);
    expect(afterRows.auditLogs).toEqual(beforeRows.auditLogs);
    // The catalogue grows by 043 (`cloud.witness.*`) and 045 (`staff.*`); every old row survives.
    const beforeCodes = new Set(beforeRows.permissions.map((row) => row.code));
    const addedPermissions = afterRows.permissions.filter((row) => !beforeCodes.has(row.code));
    expect(addedPermissions.map((row) => row.code)).toEqual([
      'cloud.witness.manage',
      'cloud.witness.read',
      'staff.credentials.manage',
      'staff.self.alertchannels.manage',
      'staff.self.push.manage',
    ]);
    expect(afterRows.permissions.filter((row) => beforeCodes.has(row.code))).toEqual(beforeRows.permissions);
    // The grant table grows by the two SYSTEM ADMIN GLOBAL `cloud.witness.*` rows plus the
    // seven `045` (`staff.credentials.manage` on ADMIN + `staff.self.*` on system roles);
    // the representative CUSTOM-role grant and every other pre-existing grant survive.
    const grantKey = (row: RolePermissionRowSnapshot): string => `${row.role_id}:${row.permission_code}`;
    const beforeGrants = new Set(beforeRows.rolePermissions.map(grantKey));
    const addedGrants = afterRows.rolePermissions.filter((row) => !beforeGrants.has(grantKey(row)));
    expect(addedGrants).toHaveLength(9);
    const addedWitnessGrants = addedGrants.filter((row) => row.permission_code.startsWith('cloud.witness.'));
    expect(addedWitnessGrants.map((row) => row.permission_code).sort()).toEqual(['cloud.witness.manage', 'cloud.witness.read']);
    for (const row of addedWitnessGrants) {
      expect(row).toMatchObject({ role_id: adminRoleId, scope_type: 'GLOBAL', enabled: true });
    }
    expect(addedGrants.filter((row) => row.permission_code === 'staff.credentials.manage')).toEqual([
      { role_id: adminRoleId, permission_code: 'staff.credentials.manage', scope_type: 'GLOBAL', enabled: true },
    ]);
    const addedSelfGrants = addedGrants.filter((row) => row.permission_code.startsWith('staff.self.'));
    expect(addedSelfGrants).toHaveLength(6);
    expect(addedSelfGrants.every((row) => row.scope_type === 'SELF' && row.enabled && row.role_id !== customRoleId)).toBe(true);
    expect(afterRows.rolePermissions.filter((row) => beforeGrants.has(grantKey(row))))
      .toEqual(beforeRows.rolePermissions);
    expect(afterRows.rolePermissions.some((row) => row.role_id === customRoleId
      && row.permission_code === 'roles.read')).toBe(true);
    // The staff row 043 references by foreign key is still exactly the bootstrapped one.
    expect(afterRows.staff.some((row) => row.id === staffId && row.role === 'ADMIN')).toBe(true);
  });

  it('restores the same tables, functions, catalogue, populated 043 rows and triggers from pg_dump', async () => {
    const transport = archiveTransport();
    if (transport === undefined) {
      throw new Error('No PostgreSQL 18 pg_dump/pg_restore is available (neither a local/lab client '
        + 'nor the dev container client): the archive round-trip proof cannot be produced in this environment');
    }
    // The client major is part of the proof: a 17 (or 19) client is not the reviewed transport.
    expect(clientMajor(transport.version)).toBe(REQUIRED_PG_MAJOR);
    // The SERVER is PostgreSQL 18 too, so client and server share the reviewed major.
    const { rows: [server] } = await upgrade.migrator.query<{ version: string }>(
      "SELECT current_setting('server_version_num') AS version");
    expect(Number(server?.version.slice(0, 2))).toBe(REQUIRED_PG_MAJOR);
    const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
    const { migrator: migratorPassword } = fixtureCredentials();
    const target = await OwnedTestDatabase.create({
      name: targetName,
      pattern: DISPOSABLE,
      prepare: async (maintenance) => {
        await maintenance.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC`);
        await maintenance.query(
          `GRANT CONNECT ON DATABASE "${targetName}" TO fixlevelup_migrator, fixlevelup_runtime`);
      },
    });
    let restored: Client | undefined;
    try {
      const dump = transport.run('pg_dump', ['--format=custom', `--dbname=${upgrade.database}`]);
      expect(dump.byteLength).toBeGreaterThan(0);
      // `--no-owner`: the restore runs as `fixlevelup_migrator`, which owns every object in
      // the source database. Without it the restore tries to reassign ownership per object
      // and can skip/ignore what it cannot do, which would weaken the proof silently.
      transport.run('pg_restore',
        ['--no-owner', '--exit-on-error', `--dbname=${targetName}`], dump);
      restored = new Client({ ...CONNECTION, user: 'fixlevelup_migrator', password: migratorPassword,
        database: targetName });
      await restored.connect();
      // The archive is the ONLY source of the target schema: nothing is re-applied by hand.
      const source = await inventory(upgrade.migrator);
      const copy = await inventory(restored);
      expect(copy.tables).toEqual(source.tables);
      expect(copy.functions).toEqual(source.functions);
      expect(copy.catalogue).toEqual(source.catalogue);
      expect(copy.grants).toEqual(source.grants);
      expect(copy.seed).toEqual(source.seed);
      expect(copy.probes).toEqual(source.probes);
      expect(copy.commands).toEqual(source.commands);
      expect(copy.triggers).toEqual(source.triggers);
      expect(copy.tableCount).toBe(source.tableCount);
      expect(copy.functionCount).toBe(source.functionCount);
      // The restored copy carries the SWITCHED state, not the bootstrap seed: the archive
      // proof would be worthless if only generation 1 survived.
      const { rows: [restoredState] } = await restored.query<{ active_generation: string;
        row_version: string; active_profile_revision_id: string }>(
        `SELECT active_generation::text AS active_generation, row_version::text AS row_version,
                active_profile_revision_id FROM foundation.cloud_witness_state`);
      expect(restoredState).toEqual({ active_generation: '2', row_version: '2',
        active_profile_revision_id: SECOND_REVISION });
      // The row AND TRUNCATE triggers are POST-DATA objects: prove the LEVEL of each one.
      expect(copy.triggers).toHaveLength(12);
      const truncateTriggers = copy.triggers.filter((trigger) => (trigger.tgtype & 32) === 32);
      expect(truncateTriggers).toHaveLength(5);
      expect(truncateTriggers.every((trigger) => (trigger.tgtype & 1) === 0)).toBe(true);
      expect(copy.triggers.filter((trigger) => (trigger.tgtype & 1) === 1)).toHaveLength(7);
      // ... and prove they FIRE on the restored copy, not merely that they exist.
      await expect(restored.query('TRUNCATE foundation.cloud_witness_probes CASCADE'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(restored.query('TRUNCATE foundation.cloud_witness_state CASCADE'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(restored.query('UPDATE foundation.cloud_witness_state SET row_version = 5'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(restored.query('DELETE FROM foundation.cloud_witness_generations'))
        .rejects.toMatchObject({ code: '23514' });
      // A row trigger needs a real row: the probe insert is the one legitimate write.
      await restored.query(
        `INSERT INTO foundation.cloud_witness_probes
           (id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
         VALUES (gen_random_uuid(), $1, repeat('0', 64), 'FAIL', 'CONNECT_FAILED', $2, clock_timestamp(), NULL)`,
        [SEED_REVISION, staffId]);
      await expect(restored.query(
        `UPDATE foundation.cloud_witness_probes SET reason_code = 'TIMEOUT'`))
        .rejects.toMatchObject({ code: '23514' });
      await expect(restored.query('DELETE FROM foundation.cloud_witness_probes'))
        .rejects.toMatchObject({ code: '23514' });
      // The strictly per-column runtime ACL is part of the restored schema too.
      const { rows: [privilege] } = await restored.query<{ elevated: boolean; can_update: boolean }>(
        `SELECT has_table_privilege('fixlevelup_runtime', 'foundation.cloud_witness_probes',
           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS elevated,
           has_column_privilege('fixlevelup_runtime', 'foundation.cloud_witness_state', 'row_version', 'UPDATE')
             AS can_update`);
      expect(privilege).toEqual({ elevated: false, can_update: true });
    } finally {
      await restored?.end().catch(() => undefined);
      await target.dispose();
    }
  }, 180_000);

  /**
   * The transport failure message must never carry connection material.
   *
   * A deliberately bad target database makes the real client fail with its own diagnostic.
   * The thrown message must still name the tool and the status (so a failure is actionable),
   * while the migrator password, the DSN and the raw multi-line driver output stay out of it.
   */
  it('sanitizes the client diagnostic on a real failure and never leaks the credential', () => {
    const transport = archiveTransport();
    if (transport === undefined) {
      throw new Error('No PostgreSQL 18 pg_dump/pg_restore is available: '
        + 'the transport-failure proof cannot be produced in this environment');
    }
    const { migrator } = fixtureCredentials();
    const failure = (() => {
      try {
        transport.run('pg_dump', ['--format=custom',
          `--dbname=fixlevelup_configuration_test_${'0'.repeat(24)}`]);
        return undefined;
      } catch (error) { return error; }
    })();
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    // Actionable: the tool and the closed status, on ONE bounded line.
    expect(message).toMatch(/failed with status [1-9][0-9]*/u);
    expect(message).toContain('pg_dump');
    expect(message.split('\n')).toHaveLength(1);
    expect(message.length).toBeLessThanOrEqual(256);
    // No credential, no DSN, no raw libpq key dump.
    expect(message).not.toContain(migrator);
    expect(message).not.toMatch(/postgres(?:ql)?:\/\//iu);
    expect(message).not.toMatch(/password=/iu);
  }, 60_000);
});
