/**
 * STAFF-PWA-CORE · migration `045` physical contract on an isolated PostgreSQL 18.7 database
 * (docs/STAFF-PWA-CORE-CONTRACT.md §1, §8).
 *
 * Covers:
 * - Clean install (`001..046`) objects, RBAC catalog codes, and default role grants
 * - `web_sessions_channel_pair_check` (`CRM`/`STAFF_PWA` vs `STAFF_TELEGRAM`) & `web_sessions_device_label_check`
 * - `cleanup_web_sessions()` security attributes (`prosecdef`, `search_path=pg_catalog`, `pronargs=0`,
 *   `EXECUTE` granted to `fixlevelup_runtime` and revoked from `PUBLIC`) and deletion of 30d+ expired/revoked
 *   sessions that own child `staff_push_subscriptions` rows without hitting `23503`
 * - Triggers & 3VL-safe CHECKs of all 5 new tables (`staff_push_subscriptions`,
 *   `staff_channel_alert_link_tokens`, `staff_channel_alert_links`, `staff_notification_deliveries`,
 *   `staff_notification_throttle_buckets`)
 * - `staff_credentials_role_permissions_admin_only_guard` refusing non-ADMIN or non-GLOBAL grants
 * - Strictly per-column runtime ACL with `has_table_privilege = false` (including `MAINTAIN`) on all 5 tables
 * - `legacy-readiness.ts` `authReady()` (pre-045 vs `>= 045`) and `measureCatalogManagement()`
 *   (`P07_044_CATALOG_PIN` vs `P07_045_CATALOG_PIN` vs `P07_CATALOG_PIN`)
 * - Upgrade `044 -> 045` (`startP07Upgrade('20261209000100_staff_pwa_core')`) and `pg_dump --format=custom` -> `pg_restore`
 */
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';
import {
  P07_045_CATALOG_CODES, P07_045_FUNCTIONS, P07_045_TABLES, P07_FUNCTIONS, P07_TABLES,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { hashPassword } from '../src/staff/password.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';
import { p07DatabaseIntegration, sqlStateOf, startP07Database, startP07Upgrade } from './p07-fixture.js';
import type { P07Fixture, P07UpgradeFixture } from './p07-fixture.js';

const MIGRATION_045 = '20261209000100_staff_pwa_core';
const MIGRATION_046 = '20261210000100_p04_ext_warranty_markup_referral';
const TABLE_PRIVILEGES = 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN';
const DISPOSABLE = /^fixlevelup_configuration_test_[a-f0-9]{24}$/;
const CONNECTION = { host: '127.0.0.1' as const, port: 55432 };
const CONTAINER = 'fixlevelup-dev-postgres';
const REQUIRED_PG_MAJOR = 18;

const P07_044_CATALOG_PIN = '5682cbec61fe2446c39071ed71efa8e9d90396852c0185ebf0c8fd9af9413bae';
const P07_045_CATALOG_PIN = '8a73641812d01716343ac464eaf64f42f0b1a4fbaa187afff521c898b0d40faa';
const P07_CATALOG_PIN = '2eadd230d1edf11fd2e7c91fc571e0d87aaeaaa2d17055224234da7174194a7a';

const TABLES = [...P07_045_TABLES];
const FUNCTIONS = [...P07_045_FUNCTIONS];

const CHECKS = [
  ['web_sessions', 'web_sessions_channel_check'],
  ['web_sessions', 'web_sessions_channel_pair_check'],
  ['web_sessions', 'web_sessions_device_label_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_endpoint_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_endpoint_sha256_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_p256dh_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_auth_secret_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_device_label_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_state_check'],
  ['staff_push_subscriptions', 'staff_push_subscriptions_revocation_check'],
  ['staff_channel_alert_link_tokens', 'staff_channel_alert_link_tokens_provider_check'],
  ['staff_channel_alert_link_tokens', 'staff_channel_alert_link_tokens_code_hash_check'],
  ['staff_channel_alert_link_tokens', 'staff_channel_alert_link_tokens_state_check'],
  ['staff_channel_alert_link_tokens', 'staff_channel_alert_link_tokens_expiry_check'],
  ['staff_channel_alert_link_tokens', 'staff_channel_alert_link_tokens_consumed_check'],
  ['staff_channel_alert_links', 'staff_channel_alert_links_provider_check'],
  ['staff_channel_alert_links', 'staff_channel_alert_links_subject_check'],
  ['staff_channel_alert_links', 'staff_channel_alert_links_state_check'],
  ['staff_channel_alert_links', 'staff_channel_alert_links_revocation_check'],
  ['staff_notification_deliveries', 'staff_notification_deliveries_transport_check'],
  ['staff_notification_deliveries', 'staff_notification_deliveries_event_type_check'],
  ['staff_notification_deliveries', 'staff_notification_deliveries_status_check'],
  ['staff_notification_deliveries', 'staff_notification_deliveries_http_status_check'],
  ['staff_notification_deliveries', 'staff_notification_deliveries_error_code_check'],
  ['staff_notification_throttle_buckets', 'staff_notification_throttle_buckets_type_check'],
  ['staff_notification_throttle_buckets', 'staff_notification_throttle_buckets_key_check'],
  ['staff_notification_throttle_buckets', 'staff_notification_throttle_buckets_window_check'],
  ['staff_notification_throttle_buckets', 'staff_notification_throttle_buckets_counter_check'],
] as const;

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const validP256dh = (): string => Buffer.concat([Buffer.from([0x04]), randomBytes(64)]).toString('base64url');
const validAuthSecret = (): string => randomBytes(16).toString('base64url');

// ---------------------------------------------------------------------------
// pg_dump / pg_restore transport (matches p07-store-upgrade-db.test.ts)
// ---------------------------------------------------------------------------

type PgTool = 'pg_dump' | 'pg_restore';
interface ArchiveTransport {
  readonly label: string;
  readonly version: string;
  run(tool: PgTool, args: readonly string[], input?: Buffer): Buffer;
}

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
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`${command} ${args[0] ?? ''} failed with status ${String(result.status)}: ${sanitizeDiagnostic(result.stderr)}`);
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout, 'utf8');
}

function clientMajor(versionOutput: string): number | undefined {
  const match = /\(PostgreSQL\)\s+(\d+)/u.exec(versionOutput);
  return match === null ? undefined : Number(match[1]);
}

function versionLine(value: string | Buffer | undefined): string {
  return (Buffer.isBuffer(value) ? value.toString('utf8') : (value ?? '')).trim().split(/\r?\n/u)[0] ?? '';
}

function localTransport(): ArchiveTransport | undefined {
  const candidates: readonly { readonly bin: string; readonly env: NodeJS.ProcessEnv }[] = [
    { bin: '/opt/p05-lab/bin/', env: { LD_LIBRARY_PATH: '/opt/p05-lab/lib' } },
    { bin: '', env: {} },
  ];
  const { migrator } = fixtureCredentials();
  for (const candidate of candidates) {
    const probe = spawnSync(`${candidate.bin}pg_dump`, ['--version'],
      { windowsHide: true, timeout: 20_000, env: { ...process.env, ...candidate.env } });
    if (probe.error !== undefined || probe.status !== 0) { continue; }
    const version = versionLine(probe.stdout);
    if (clientMajor(version) !== REQUIRED_PG_MAJOR) { continue; }
    const env = {
      ...process.env,
      ...candidate.env,
      PGHOST: CONNECTION.host,
      PGPORT: String(CONNECTION.port),
      PGUSER: 'fixlevelup_migrator',
      PGPASSWORD: migrator,
      PGCONNECT_TIMEOUT: '5',
      PGTZ: 'UTC',
      PGAPPNAME: 'fixlevelup-staff-pwa-migrations',
    };
    return {
      label: `local:${candidate.bin === '' ? 'PATH' : candidate.bin}pg_dump`,
      version,
      run: (tool, args, input) => captured(`${candidate.bin}${tool}`, ['--no-password', ...args],
        { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env, ...(input === undefined ? {} : { input }) }),
    };
  }
  return undefined;
}

function dockerTransport(): ArchiveTransport | undefined {
  const probe = spawnSync('docker', ['exec', CONTAINER, 'pg_dump', '--version'], { windowsHide: true, timeout: 20_000 });
  if (probe.error !== undefined || probe.status !== 0) { return undefined; }
  const version = versionLine(probe.stdout);
  if (clientMajor(version) !== REQUIRED_PG_MAJOR) { return undefined; }
  const socket = ['--host=/var/run/postgresql', '--port=5432', '-U', 'fixlevelup_migrator', '--no-password'];
  return {
    label: `docker:${CONTAINER}`,
    version,
    run: (tool, args, input) => captured('docker', ['exec', '-i', CONTAINER, tool, ...socket, ...args],
      { windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024, ...(input === undefined ? {} : { input }) }),
  };
}

function archiveTransport(): ArchiveTransport | undefined {
  return localTransport() ?? dockerTransport();
}

p07DatabaseIntegration('STAFF-PWA-CORE migration 045 physical contract', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  });

  async function seedStaff(role: 'MANAGER' | 'TECHNICIAN'): Promise<string> {
    const id = randomUUID();
    await fixture.basis(async (client) => {
      await client.query("INSERT INTO foundation.staff (id, role, employment_state, auth_version) VALUES ($1, $2, 'ACTIVE', 0)", [id, role]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, r.id, $3 FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code=$4 AND r.status='ACTIVE'`,
      [randomUUID(), id, fixture.staffId, role]);
    });
    return id;
  }

  async function seedWebSession(client: PoolClient, params: {
    staffId: string;
    channel: 'CRM' | 'STAFF_PWA' | 'STAFF_TELEGRAM';
    deviceLabel?: string | null;
    createdAtSql?: string;
    idleExpiresAtSql?: string;
    absoluteExpiresAtSql?: string;
    revokedAtSql?: string;
    telegramLinkId?: string | null;
    initdataDigest?: string | null;
    initdataExchangedAtSql?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    const tokenHash = sha256(randomUUID());
    await client.query(`INSERT INTO foundation.web_sessions
      (id, staff_id, token_hash, auth_version, channel, device_label, created_at, last_seen_at,
       idle_expires_at, absolute_expires_at, revoked_at, initdata_digest, initdata_exchanged_at, telegram_link_id)
      VALUES (
        $1, $2, $3, 0, $4, $5,
        ${params.createdAtSql ?? 'clock_timestamp()'},
        ${params.createdAtSql ?? 'clock_timestamp()'},
        ${params.idleExpiresAtSql ?? "clock_timestamp() + interval '1 day'"},
        ${params.absoluteExpiresAtSql ?? "clock_timestamp() + interval '30 days'"},
        ${params.revokedAtSql ?? 'NULL'},
        $6,
        ${params.initdataExchangedAtSql ?? 'NULL'},
        $7
      )`,
    [id, params.staffId, tokenHash, params.channel, params.deviceLabel ?? null,
      params.initdataDigest ?? null, params.telegramLinkId ?? null]);
    return id;
  }

  async function rejects(label: string, sql: string, params: readonly unknown[] = [], expectedCode = '23514'): Promise<void> {
    const run = async (): Promise<unknown> => fixture.basis((client) => client.query(sql, [...params]));
    expect(await sqlStateOf(run), label).toBe(expectedCode);
  }

  it('creates all 5 tables, 6 functions, 3 RBAC codes, default grants, and columns on clean 001..046', async () => {
    const { rows: [objects] } = await fixture.migrator.query<{ tables: number; functions: number }>(`SELECT
      (SELECT count(*)::int FROM pg_class WHERE relnamespace='foundation'::regnamespace AND relname = ANY($1::text[])) AS tables,
      (SELECT count(*)::int FROM pg_proc WHERE pronamespace='foundation'::regnamespace AND proname = ANY($2::text[])) AS functions`,
    [TABLES, FUNCTIONS]);
    expect(objects).toEqual({ tables: 5, functions: 6 });

    for (const table of TABLES) {
      expect(P07_TABLES).toContain(table);
    }
    for (const fn of FUNCTIONS) {
      expect(P07_FUNCTIONS).toContain(fn);
    }

    const { rows: perms } = await fixture.migrator.query<{ code: string; module: string; protected: boolean; active: boolean }>(
      'SELECT code, module, protected, active FROM foundation.permissions WHERE code = ANY($1::text[]) ORDER BY code',
      [[...P07_045_CATALOG_CODES]],
    );
    expect(perms).toEqual([
      { code: 'staff.credentials.manage', module: 'staff', protected: false, active: true },
      { code: 'staff.self.alertchannels.manage', module: 'staff', protected: false, active: true },
      { code: 'staff.self.push.manage', module: 'staff', protected: false, active: true },
    ]);

    const { rows: grants } = await fixture.migrator.query<{ code: string; role_code: string; scope_type: string }>(
      `SELECT rp.permission_code AS code, r.code AS role_code, rp.scope_type
       FROM foundation.role_permissions rp
       JOIN foundation.roles r ON r.id = rp.role_id
       WHERE rp.permission_code = ANY($1::text[]) AND rp.enabled AND r.role_type = 'SYSTEM'
       ORDER BY rp.permission_code, r.code`,
      [[...P07_045_CATALOG_CODES]],
    );
    expect(grants).toEqual([
      { code: 'staff.credentials.manage', role_code: 'ADMIN', scope_type: 'GLOBAL' },
      { code: 'staff.self.alertchannels.manage', role_code: 'ADMIN', scope_type: 'SELF' },
      { code: 'staff.self.alertchannels.manage', role_code: 'MANAGER', scope_type: 'SELF' },
      { code: 'staff.self.alertchannels.manage', role_code: 'TECHNICIAN', scope_type: 'SELF' },
      { code: 'staff.self.push.manage', role_code: 'ADMIN', scope_type: 'SELF' },
      { code: 'staff.self.push.manage', role_code: 'MANAGER', scope_type: 'SELF' },
      { code: 'staff.self.push.manage', role_code: 'TECHNICIAN', scope_type: 'SELF' },
    ]);

    const { rows: cols } = await fixture.migrator.query<{ table_name: string; column_name: string; is_nullable: string }>(
      `SELECT table_name, column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'foundation'
         AND ((table_name = 'web_sessions' AND column_name IN ('device_label', 'last_seen_at'))
           OR (table_name = 'staff_web_credentials' AND column_name IN ('must_change_password', 'updated_at')))
       ORDER BY table_name, column_name`,
    );
    expect(cols).toEqual([
      { table_name: 'staff_web_credentials', column_name: 'must_change_password', is_nullable: 'NO' },
      { table_name: 'staff_web_credentials', column_name: 'updated_at', is_nullable: 'NO' },
      { table_name: 'web_sessions', column_name: 'device_label', is_nullable: 'YES' },
      { table_name: 'web_sessions', column_name: 'last_seen_at', is_nullable: 'NO' },
    ]);
  });

  it('enforces web_sessions_channel_pair_check and web_sessions_device_label_check', async () => {
    const techId = await seedStaff('TECHNICIAN');
    const tgLinkId = randomUUID();
    await fixture.basis((client) => client.query(
      'INSERT INTO foundation.staff_telegram_links (id, staff_id, telegram_user_id) VALUES ($1, $2, $3)',
      [tgLinkId, techId, '7000123456'],
    ));

    // Valid CRM, STAFF_PWA, and STAFF_TELEGRAM sessions
    await fixture.basis(async (client) => {
      await seedWebSession(client, { staffId: fixture.staffId, channel: 'CRM', deviceLabel: 'Desk Chrome' });
      await seedWebSession(client, { staffId: techId, channel: 'STAFF_PWA', deviceLabel: 'a'.repeat(80) });
      await seedWebSession(client, {
        staffId: techId,
        channel: 'STAFF_TELEGRAM',
        telegramLinkId: tgLinkId,
        initdataDigest: sha256('initdata-1'),
        initdataExchangedAtSql: 'clock_timestamp()',
      });
    });

    // STAFF_PWA with non-null telegram_link_id / initdata_digest / initdata_exchanged_at rejected (23514)
    await rejects('STAFF_PWA with telegram_link_id',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at, telegram_link_id)
       VALUES ($1, $2, $3, 0, 'STAFF_PWA', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days', $4)`,
      [randomUUID(), techId, sha256(randomUUID()), tgLinkId]);
    await rejects('CRM with initdata_digest',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at, initdata_digest)
       VALUES ($1, $2, $3, 0, 'CRM', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days', $4)`,
      [randomUUID(), fixture.staffId, sha256(randomUUID()), sha256('digest')]);
    await rejects('STAFF_PWA with initdata_exchanged_at',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at, initdata_exchanged_at)
       VALUES ($1, $2, $3, 0, 'STAFF_PWA', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days', clock_timestamp())`,
      [randomUUID(), techId, sha256(randomUUID())]);

    // STAFF_TELEGRAM missing any of the 3 TG fields rejected (23514)
    await rejects('STAFF_TELEGRAM missing telegram_link_id',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at, initdata_digest, initdata_exchanged_at)
       VALUES ($1, $2, $3, 0, 'STAFF_TELEGRAM', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days', $4, clock_timestamp())`,
      [randomUUID(), techId, sha256(randomUUID()), sha256('digest2')]);

    // Invalid channel rejected (23514)
    await rejects('web_sessions_channel_check',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 0, 'BOGUS', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days')`,
      [randomUUID(), techId, sha256(randomUUID())]);

    // device_label CHECK: empty / whitespace rejected (23514); > 80 chars rejected (22001)
    await rejects('web_sessions_device_label_check empty',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, device_label, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 0, 'STAFF_PWA', '', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days')`,
      [randomUUID(), techId, sha256(randomUUID())]);
    await rejects('web_sessions_device_label_check whitespace',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, device_label, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 0, 'STAFF_PWA', '   ', clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days')`,
      [randomUUID(), techId, sha256(randomUUID())]);
    await rejects('web_sessions_device_label_check >80',
      `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, channel, device_label, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, 0, 'STAFF_PWA', $4, clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days')`,
      [randomUUID(), techId, sha256(randomUUID()), 'x'.repeat(81)], '22001');
  });

  it('hardens cleanup_web_sessions() and deletes 30d+ expired/revoked sessions with child push rows without 23503', async () => {
    const { rows: [meta] } = await fixture.migrator.query<{
      secdef: boolean;
      nargs: number;
      config: string[] | null;
      runtime_exec: boolean;
      public_exec: boolean;
      owner: string;
    }>(`SELECT
        p.prosecdef AS secdef,
        p.pronargs::int AS nargs,
        p.proconfig AS config,
        has_function_privilege('fixlevelup_runtime', p.oid, 'EXECUTE') AS runtime_exec,
        EXISTS (
          SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
        ) AS public_exec,
        pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'foundation' AND p.proname = 'cleanup_web_sessions'`);
    expect(meta).toBeDefined();
    expect(meta?.secdef).toBe(true);
    expect(meta?.nargs).toBe(0);
    expect(meta?.config).toContain('search_path=pg_catalog');
    expect(meta?.runtime_exec).toBe(true);
    expect(meta?.public_exec).toBe(false);
    expect(meta?.owner).toBe('fixlevelup_migrator');

    const techId = await seedStaff('TECHNICIAN');
    const seeded = await fixture.basis(async (client) => {
      const freshSession = await seedWebSession(client, {
        staffId: techId,
        channel: 'STAFF_PWA',
        deviceLabel: 'Active phone',
      });
      const expiredSession = await seedWebSession(client, {
        staffId: techId,
        channel: 'STAFF_PWA',
        deviceLabel: 'Expired phone',
        createdAtSql: "clock_timestamp() - interval '400 days'",
        idleExpiresAtSql: "clock_timestamp() - interval '35 days'",
        absoluteExpiresAtSql: "clock_timestamp() - interval '31 days'",
      });
      const revokedSession = await seedWebSession(client, {
        staffId: techId,
        channel: 'STAFF_PWA',
        deviceLabel: 'Revoked phone',
        createdAtSql: "clock_timestamp() - interval '40 days'",
        revokedAtSql: "clock_timestamp() - interval '31 days'",
        idleExpiresAtSql: "clock_timestamp() - interval '10 days'",
        absoluteExpiresAtSql: "clock_timestamp() + interval '100 days'",
      });

      const insertPush = async (sessionId: string, label: string): Promise<string> => {
        const pushId = randomUUID();
        const endpoint = `https://push.example.test/${pushId}`;
        await client.query(`INSERT INTO foundation.staff_push_subscriptions
          (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [pushId, techId, sessionId, endpoint, sha256(endpoint), validP256dh(), validAuthSecret(), label]);
        return pushId;
      };

      const freshPush = await insertPush(freshSession, 'fresh');
      const expiredPush = await insertPush(expiredSession, 'expired');
      const revokedPush = await insertPush(revokedSession, 'revoked');
      return { freshSession, expiredSession, revokedSession, freshPush, expiredPush, revokedPush };
    });

    // Direct DELETE still fails with 23001 (restrict_violation) because FK is ON DELETE RESTRICT.
    expect(await sqlStateOf(() => fixture.migrator.query(
      'DELETE FROM foundation.web_sessions WHERE id = $1', [seeded.expiredSession]))).toBe('23001');

    const { rows: [purged] } = await fixture.asRuntime((client) =>
      client.query<{ count: number }>('SELECT foundation.cleanup_web_sessions() AS count'));
    expect(purged?.count).toBe(2);

    const { rows: remainingSessions } = await fixture.migrator.query<{ id: string }>(
      'SELECT id FROM foundation.web_sessions WHERE id = ANY($1::uuid[])',
      [[seeded.freshSession, seeded.expiredSession, seeded.revokedSession]],
    );
    expect(remainingSessions.map((r) => r.id)).toEqual([seeded.freshSession]);

    const { rows: remainingPushes } = await fixture.migrator.query<{ id: string }>(
      'SELECT id FROM foundation.staff_push_subscriptions WHERE id = ANY($1::uuid[])',
      [[seeded.freshPush, seeded.expiredPush, seeded.revokedPush]],
    );
    expect(remainingPushes.map((r) => r.id)).toEqual([seeded.freshPush]);
  });

  it('enforces triggers and 3VL CHECKs on all 5 new tables', async () => {
    const { rows: constraintRows } = await fixture.migrator.query<{ rel: string; name: string }>(
      `SELECT conrelid::regclass::text AS rel, conname AS name FROM pg_constraint
       WHERE contype = 'c' AND conrelid::regclass::text = ANY($1::text[])`,
      [[...new Set(CHECKS.map(([table]) => `foundation.${table}`))]]);
    const presentChecks = new Set(constraintRows.map((row) => `${row.rel}.${row.name}`));
    for (const [table, name] of CHECKS) {
      expect(presentChecks, `${table}.${name}`).toContain(`foundation.${table}.${name}`);
    }

    const techId = await seedStaff('TECHNICIAN');
    const otherTechId = await seedStaff('TECHNICIAN');
    const tgLinkId = randomUUID();
    const maxConnId = randomUUID();
    const suspendedVkConnId = randomUUID();
    const tgConnId = randomUUID();

    const { pwaSessionId, tgSessionId } = await fixture.basis(async (client) => {
      await client.query('INSERT INTO foundation.staff_telegram_links (id, staff_id, telegram_user_id) VALUES ($1, $2, $3)',
        [tgLinkId, techId, '7000999888']);
      const pwa = await seedWebSession(client, { staffId: techId, channel: 'STAFF_PWA', deviceLabel: 'Test phone' });
      const tg = await seedWebSession(client, {
        staffId: techId,
        channel: 'STAFF_TELEGRAM',
        telegramLinkId: tgLinkId,
        initdataDigest: sha256('tg-init'),
        initdataExchangedAtSql: 'clock_timestamp()',
      });
      await client.query(`INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
        VALUES ($1, 'MAX', $2, 'SYNTHETIC', 'ACTIVE'),
               ($3, 'VK', $4, 'SYNTHETIC', 'SUSPENDED'),
               ($5, 'TG', $6, 'SYNTHETIC', 'ACTIVE')`,
      [maxConnId, `max-${maxConnId.slice(0, 8)}`, suspendedVkConnId, `vk-${suspendedVkConnId.slice(0, 8)}`, tgConnId, `tg-${tgConnId.slice(0, 8)}`]);
      return { pwaSessionId: pwa, tgSessionId: tg };
    });

    // 1. staff_push_subscriptions
    const endpoint = `https://push.example.test/${randomUUID()}`;
    const endpointHash = sha256(endpoint);
    const p256dh = validP256dh();
    const authSecret = validAuthSecret();

    await rejects('push http:// rejected',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, 'http://push.example.test/abc', $3, $4, $5)`,
      [techId, pwaSessionId, endpointHash, p256dh, authSecret]);
    await rejects('push bad sha256',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, 'XYZ', $4, $5)`,
      [techId, pwaSessionId, endpoint, p256dh, authSecret]);
    await rejects('push bad p256dh',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, 'short=', $5)`,
      [techId, pwaSessionId, endpoint, endpointHash, authSecret]);
    await rejects('push bad auth_secret',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, $5, 'bad')`,
      [techId, pwaSessionId, endpoint, endpointHash, p256dh]);
    await rejects('push 3VL ACTIVE with revoked_at',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, state, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', clock_timestamp())`,
      [techId, pwaSessionId, endpoint, endpointHash, p256dh, authSecret]);
    await rejects('push initial REVOKED guard',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, state, revoked_at, revoked_reason)
       VALUES ($1, $2, $3, $4, $5, $6, 'REVOKED', clock_timestamp(), 'USER_UNSUBSCRIBED')`,
      [techId, pwaSessionId, endpoint, endpointHash, p256dh, authSecret]);
    await rejects('push STAFF_TELEGRAM session guard',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [techId, tgSessionId, endpoint, endpointHash, p256dh, authSecret]);
    await rejects('push foreign staff session guard',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [otherTechId, pwaSessionId, endpoint, endpointHash, p256dh, authSecret]);

    const pushId = randomUUID();
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_push_subscriptions (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'Master device')`,
      [pushId, techId, pwaSessionId, endpoint, endpointHash, p256dh, authSecret],
    ));
    // Partial unique index rejects second ACTIVE for same (staff_id, endpoint_sha256)
    await rejects('push duplicate active endpoint',
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [techId, pwaSessionId, endpoint, endpointHash, validP256dh(), validAuthSecret()], '23505');
    await rejects('push immutable endpoint guard',
      `UPDATE foundation.staff_push_subscriptions SET endpoint = 'https://evil.example.test/x' WHERE id = $1`, [pushId]);
    await rejects('push 3VL REVOKED without reason',
      `UPDATE foundation.staff_push_subscriptions SET state = 'REVOKED', revoked_at = clock_timestamp() WHERE id = $1`, [pushId]);
    await rejects('push REVOKED invalid reason',
      `UPDATE foundation.staff_push_subscriptions SET state = 'REVOKED', revoked_at = clock_timestamp(), revoked_reason = 'BOGUS' WHERE id = $1`, [pushId]);
    await fixture.basis((client) => client.query(
      `UPDATE foundation.staff_push_subscriptions SET state = 'REVOKED', revoked_at = clock_timestamp(), revoked_reason = 'REPLACED' WHERE id = $1`,
      [pushId],
    ));
    await rejects('push terminal REVOKED -> ACTIVE guard',
      `UPDATE foundation.staff_push_subscriptions SET state = 'ACTIVE', revoked_at = NULL, revoked_reason = NULL WHERE id = $1`, [pushId]);

    // After REVOKED, same (staff_id, endpoint_sha256) can be re-inserted as ACTIVE
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_push_subscriptions (staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [techId, pwaSessionId, endpoint, endpointHash, validP256dh(), validAuthSecret()],
    ));

    // 2. staff_channel_alert_link_tokens
    const tokenHash = sha256(`FLS-ABCD-1234-${randomUUID()}`);
    await rejects('token provider check',
      `INSERT INTO foundation.staff_channel_alert_link_tokens (staff_id, provider, code_hash, expires_at)
       VALUES ($1, 'TG', $2, clock_timestamp() + interval '10 minutes')`,
      [techId, sha256(randomUUID())]);
    await rejects('token expiry > 30m check',
      `INSERT INTO foundation.staff_channel_alert_link_tokens (staff_id, provider, code_hash, expires_at)
       VALUES ($1, 'MAX', $2, clock_timestamp() + interval '31 minutes')`,
      [techId, sha256(randomUUID())]);
    await rejects('token expiry <= created_at check',
      `INSERT INTO foundation.staff_channel_alert_link_tokens (staff_id, provider, code_hash, expires_at)
       VALUES ($1, 'MAX', $2, clock_timestamp() - interval '1 minute')`,
      [techId, sha256(randomUUID())]);
    await rejects('token 3VL ISSUED with consumed_at check',
      `INSERT INTO foundation.staff_channel_alert_link_tokens (staff_id, provider, code_hash, state, expires_at, consumed_at)
       VALUES ($1, 'MAX', $2, 'ISSUED', clock_timestamp() + interval '10 minutes', clock_timestamp())`,
      [techId, sha256(randomUUID())]);
    await rejects('token initial CONSUMED guard',
      `INSERT INTO foundation.staff_channel_alert_link_tokens (staff_id, provider, code_hash, state, expires_at, consumed_at)
       VALUES ($1, 'MAX', $2, 'CONSUMED', clock_timestamp() + interval '10 minutes', clock_timestamp())`,
      [techId, sha256(randomUUID())]);

    const tokenId = randomUUID();
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_channel_alert_link_tokens (id, staff_id, provider, code_hash, expires_at)
       VALUES ($1, $2, 'MAX', $3, clock_timestamp() + interval '15 minutes')`,
      [tokenId, techId, tokenHash],
    ));
    await rejects('token immutable code_hash guard',
      `UPDATE foundation.staff_channel_alert_link_tokens SET code_hash = $2 WHERE id = $1`, [tokenId, sha256('other')]);
    await rejects('token 3VL CONSUMED without consumed_at',
      `UPDATE foundation.staff_channel_alert_link_tokens SET state = 'CONSUMED' WHERE id = $1`, [tokenId]);
    await fixture.basis((client) => client.query(
      `UPDATE foundation.staff_channel_alert_link_tokens SET state = 'CONSUMED', consumed_at = clock_timestamp() WHERE id = $1`,
      [tokenId],
    ));
    await rejects('token terminal CONSUMED -> REVOKED guard',
      `UPDATE foundation.staff_channel_alert_link_tokens SET state = 'REVOKED', consumed_at = NULL WHERE id = $1`, [tokenId]);

    // 3. staff_channel_alert_links
    await rejects('link provider TG check',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'TG', $2, 'sub-1')`, [techId, tgConnId]);
    await rejects('link mismatched provider connection guard',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'MAX', $2, 'sub-1')`, [techId, tgConnId]);
    await rejects('link SUSPENDED connection guard',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'VK', $2, 'sub-1')`, [techId, suspendedVkConnId]);
    await rejects('link blank subject check',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'MAX', $2, '   ')`, [techId, maxConnId]);
    await rejects('link initial REVOKED guard',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject, state, revoked_at)
       VALUES ($1, 'MAX', $2, 'sub-1', 'REVOKED', clock_timestamp())`, [techId, maxConnId]);

    const linkId = randomUUID();
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_channel_alert_links (id, staff_id, provider, connection_id, external_subject)
       VALUES ($1, $2, 'MAX', $3, 'max-subj-1')`,
      [linkId, techId, maxConnId],
    ));
    await rejects('link duplicate ACTIVE (staff_id, provider)',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'MAX', $2, 'max-subj-2')`, [techId, maxConnId], '23505');
    await rejects('link duplicate ACTIVE (connection_id, external_subject)',
      `INSERT INTO foundation.staff_channel_alert_links (staff_id, provider, connection_id, external_subject)
       VALUES ($1, 'MAX', $2, 'max-subj-1')`, [otherTechId, maxConnId], '23505');
    await rejects('link immutable external_subject guard',
      `UPDATE foundation.staff_channel_alert_links SET external_subject = 'other' WHERE id = $1`, [linkId]);
    await rejects('link 3VL REVOKED without revoked_at',
      `UPDATE foundation.staff_channel_alert_links SET state = 'REVOKED' WHERE id = $1`, [linkId]);
    await fixture.basis((client) => client.query(
      `UPDATE foundation.staff_channel_alert_links SET state = 'REVOKED', revoked_at = clock_timestamp() WHERE id = $1`, [linkId],
    ));
    await rejects('link terminal REVOKED guard',
      `UPDATE foundation.staff_channel_alert_links SET enabled = false WHERE id = $1`, [linkId]);

    // 4. staff_notification_deliveries
    const delivEventId = randomUUID();
    const delivId = randomUUID();
    await rejects('deliveries transport check',
      `INSERT INTO foundation.staff_notification_deliveries (event_id, staff_id, transport, target_id, event_type, status)
       VALUES ($1, $2, 'SMS', $3, 'REQUEST_CREATED', 'SENT')`, [delivEventId, techId, pushId]);
    await rejects('deliveries status check',
      `INSERT INTO foundation.staff_notification_deliveries (event_id, staff_id, transport, target_id, event_type, status)
       VALUES ($1, $2, 'WEB_PUSH', $3, 'REQUEST_CREATED', 'BOGUS')`, [delivEventId, techId, pushId]);
    await rejects('deliveries http_status bounds check',
      `INSERT INTO foundation.staff_notification_deliveries (event_id, staff_id, transport, target_id, event_type, status, http_status)
       VALUES ($1, $2, 'WEB_PUSH', $3, 'REQUEST_CREATED', 'SENT', 99)`, [delivEventId, techId, pushId]);
    await rejects('deliveries error_code blank check',
      `INSERT INTO foundation.staff_notification_deliveries (event_id, staff_id, transport, target_id, event_type, status, error_code)
       VALUES ($1, $2, 'WEB_PUSH', $3, 'REQUEST_CREATED', 'RETRYABLE_FAIL', '  ')`, [delivEventId, techId, pushId]);

    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_notification_deliveries (id, event_id, staff_id, transport, target_id, event_type, status, http_status)
       VALUES ($1, $2, $3, 'WEB_PUSH', $4, 'REQUEST_CREATED', 'SENT', 201)`,
      [delivId, delivEventId, techId, pushId],
    ));
    await rejects('deliveries idempotency unique (event_id, transport, target_id)',
      `INSERT INTO foundation.staff_notification_deliveries (event_id, staff_id, transport, target_id, event_type, status)
       VALUES ($1, $2, 'WEB_PUSH', $3, 'REQUEST_CREATED', 'SENT')`, [delivEventId, techId, pushId], '23505');
    await rejects('deliveries append-only UPDATE guard',
      `UPDATE foundation.staff_notification_deliveries SET status = 'PERMANENT_FAIL' WHERE id = $1`, [delivId]);
    await rejects('deliveries append-only DELETE guard',
      `DELETE FROM foundation.staff_notification_deliveries WHERE id = $1`, [delivId]);

    // 5. staff_notification_throttle_buckets
    const bucketKey = sha256(`${techId}:MAX`);
    await rejects('throttle bucket_type check',
      `INSERT INTO foundation.staff_notification_throttle_buckets (bucket_type, bucket_key, window_start, window_seconds)
       VALUES ('BOGUS', $1, date_trunc('minute', clock_timestamp()), 300)`, [bucketKey]);
    await rejects('throttle window_check mismatch',
      `INSERT INTO foundation.staff_notification_throttle_buckets (bucket_type, bucket_key, window_start, window_seconds)
       VALUES ('PUSH_TEST', $1, date_trunc('minute', clock_timestamp()), 900)`, [bucketKey]);
    await rejects('throttle counter >= 1 check',
      `INSERT INTO foundation.staff_notification_throttle_buckets (bucket_type, bucket_key, window_start, window_seconds, counter)
       VALUES ('PUSH_TEST', $1, date_trunc('minute', clock_timestamp()), 300, 0)`, [bucketKey]);

    const { rows: [bucket] } = await fixture.migrator.query<{ window_start: Date }>(
      `INSERT INTO foundation.staff_notification_throttle_buckets (bucket_type, bucket_key, window_start, window_seconds, counter)
       VALUES ('ALERT_LINK_TOKEN', $1, date_trunc('minute', clock_timestamp()), 900, 1)
       RETURNING window_start`, [bucketKey],
    );
    await rejects('throttle non-monotonic counter +2 guard',
      `UPDATE foundation.staff_notification_throttle_buckets SET counter = 3
       WHERE bucket_type = 'ALERT_LINK_TOKEN' AND bucket_key = $1 AND window_start = $2`,
      [bucketKey, bucket?.window_start]);
    await rejects('throttle immutable window_seconds guard',
      `UPDATE foundation.staff_notification_throttle_buckets SET window_seconds = 300, counter = 2
       WHERE bucket_type = 'ALERT_LINK_TOKEN' AND bucket_key = $1 AND window_start = $2`,
      [bucketKey, bucket?.window_start]);
    await expect(fixture.migrator.query(
      `UPDATE foundation.staff_notification_throttle_buckets SET counter = 2
       WHERE bucket_type = 'ALERT_LINK_TOKEN' AND bucket_key = $1 AND window_start = $2`,
      [bucketKey, bucket?.window_start],
    )).resolves.toBeDefined();
  });

  it('enforces staff_credentials_role_permissions_admin_only_guard and strictly per-column runtime ACL on all 5 tables', async () => {
    const customAdminRoleId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.roles (id, code, name, description, role_type, status)
        VALUES ($1, 'CUSTOM_ADMIN_LIKE', 'Custom admin-like', 'Synthetic custom role', 'CUSTOM', 'ACTIVE')`,
      [customAdminRoleId]);
    });

    // Rejects non-ADMIN roles (MANAGER, TECHNICIAN, CUSTOM)
    for (const roleFilter of [
      "role_type = 'SYSTEM' AND code = 'MANAGER'",
      "role_type = 'SYSTEM' AND code = 'TECHNICIAN'",
      `id = '${customAdminRoleId}'`,
    ]) {
      expect(await sqlStateOf(() => fixture.basis((client) => client.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         SELECT id, 'staff.credentials.manage', 'GLOBAL', true FROM foundation.roles WHERE ${roleFilter}`,
      ))), roleFilter).toBe('23514');
    }

    // Rejects non-GLOBAL scope even on SYSTEM ADMIN
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
       SELECT id, 'staff.credentials.manage', 'CITY', true FROM foundation.roles
       WHERE role_type = 'SYSTEM' AND code = 'ADMIN'
       ON CONFLICT (role_id, permission_code) DO UPDATE SET scope_type = 'CITY'`,
    )))).toBe('23514');

    // Rejects UPDATE changing role_id or permission_code on SYSTEM ADMIN's staff.credentials.manage row
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      `UPDATE foundation.role_permissions
       SET role_id = $1
       WHERE permission_code = 'staff.credentials.manage'`,
      [customAdminRoleId],
    )))).toBe('23514');

    // Zero table-level privileges (including MAINTAIN) for fixlevelup_runtime and PUBLIC on all 5 tables
    const { rows: runtimeTableAcl } = await fixture.migrator.query<{ table: string; elevated: boolean }>(
      `SELECT t AS "table", has_table_privilege('fixlevelup_runtime', 'foundation.' || t, $2) AS elevated
       FROM unnest($1::text[]) AS t`,
      [TABLES, TABLE_PRIVILEGES],
    );
    expect(runtimeTableAcl).toHaveLength(5);
    for (const row of runtimeTableAcl) {
      expect(row.elevated, `${row.table} runtime table privilege`).toBe(false);
    }

    const { rows: publicTableAcl } = await fixture.migrator.query<{ table: string; elevated: boolean }>(
      `SELECT t AS "table", has_table_privilege('public', 'foundation.' || t, $2) AS elevated
       FROM unnest($1::text[]) AS t`,
      [TABLES, TABLE_PRIVILEGES],
    );
    for (const row of publicTableAcl) {
      expect(row.elevated, `${row.table} PUBLIC table privilege`).toBe(false);
    }

    // Per-column ACL invariants: deliveries has no UPDATE on any column; throttle allows UPDATE only on counter
    const { rows: [deliveriesUpdate] } = await fixture.migrator.query<{ any_update: boolean }>(
      `SELECT has_any_column_privilege('fixlevelup_runtime', 'foundation.staff_notification_deliveries', 'UPDATE') AS any_update`,
    );
    expect(deliveriesUpdate?.any_update).toBe(false);

    const { rows: throttleCols } = await fixture.migrator.query<{ name: string; can_update: boolean }>(
      `SELECT a.attname AS name,
              has_column_privilege('fixlevelup_runtime', 'foundation.staff_notification_throttle_buckets', a.attnum, 'UPDATE') AS can_update
       FROM pg_attribute a
       WHERE a.attrelid = 'foundation.staff_notification_throttle_buckets'::regclass
         AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY a.attnum`,
    );
    expect(throttleCols).toEqual([
      { name: 'bucket_type', can_update: false },
      { name: 'bucket_key', can_update: false },
      { name: 'window_start', can_update: false },
      { name: 'window_seconds', can_update: false },
      { name: 'counter', can_update: true },
    ]);

    // Runtime cannot DELETE from any of the 5 tables (42501)
    for (const table of TABLES) {
      expect(await sqlStateOf(() => fixture.asRuntime((client) =>
        client.query(`DELETE FROM foundation.${table}`))), `DELETE ${table}`).toBe('42501');
    }
  });

  it('branches legacy-readiness.ts authReady() and measureCatalogManagement() across 044, 045, and 046', async () => {
    // 1. Clean 046 (fixture)
    expect(await fixture.asRuntime((client) =>
      new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07').ready())).toBe(true);
    const measured046 = await fixture.asRuntime((client) =>
      new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07').measureCatalogManagement());
    expect(measured046).toEqual({ compatible: true, metadata: P07_CATALOG_PIN });
    expect(await fixture.asRuntime((client) =>
      new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07').catalogManagementReady())).toBe(true);

    // Negative drift on >= 045 authReady(): granting table-level SELECT on a new 045 table fails authReady()
    await fixture.migrator.query('GRANT SELECT ON foundation.staff_push_subscriptions TO fixlevelup_runtime');
    try {
      expect(await fixture.asRuntime((client) =>
        new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07').ready())).toBe(false);
    } finally {
      await fixture.migrator.query('REVOKE SELECT ON foundation.staff_push_subscriptions FROM fixlevelup_runtime');
    }
    expect(await fixture.asRuntime((client) =>
      new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07').ready())).toBe(true);

    // 2. Historical 044 (stopBefore 045)
    const pre045 = await startP07Database({ stopBefore: MIGRATION_045 });
    try {
      expect(await pre045.asRuntime((client) =>
        new LegacyReadinessProbes(client, pre045.database, true, 'fixlevelup_runtime', 'P07').ready())).toBe(true);
      const measured044 = await pre045.asRuntime((client) =>
        new LegacyReadinessProbes(client, pre045.database, true, 'fixlevelup_runtime', 'P07').measureCatalogManagement());
      expect(measured044).toEqual({ compatible: true, metadata: P07_044_CATALOG_PIN });
      expect(await pre045.asRuntime((client) =>
        new LegacyReadinessProbes(client, pre045.database, true, 'fixlevelup_runtime', 'P07').catalogManagementReady())).toBe(true);
    } finally {
      await pre045.close();
    }

    // 3. Historical 045 (stopBefore 046)
    const at045 = await startP07Database({ stopBefore: MIGRATION_046 });
    try {
      expect(await at045.asRuntime((client) =>
        new LegacyReadinessProbes(client, at045.database, true, 'fixlevelup_runtime', 'P07').ready())).toBe(true);
      const measured045 = await at045.asRuntime((client) =>
        new LegacyReadinessProbes(client, at045.database, true, 'fixlevelup_runtime', 'P07').measureCatalogManagement());
      expect(measured045).toEqual({ compatible: true, metadata: P07_045_CATALOG_PIN });
      expect(await at045.asRuntime((client) =>
        new LegacyReadinessProbes(client, at045.database, true, 'fixlevelup_runtime', 'P07').catalogManagementReady())).toBe(true);
    } finally {
      await at045.close();
    }
  }, 180_000);

  it('upgrades a populated 044 schema via startP07Upgrade(045) and survives pg_dump --format=custom -> pg_restore', async () => {
    const upgrade: P07UpgradeFixture = await startP07Upgrade(MIGRATION_045);
    try {
      const { rows: [before] } = await upgrade.migrator.query<{ push_table: string | null; device_label_col: number }>(
        `SELECT
          to_regclass('foundation.staff_push_subscriptions')::text AS push_table,
          (SELECT count(*)::int FROM information_schema.columns
           WHERE table_schema='foundation' AND table_name='web_sessions' AND column_name='device_label') AS device_label_col`,
      );
      expect(before).toEqual({ push_table: null, device_label_col: 0 });

      const adminLogin = `pwa-upg-${randomBytes(6).toString('hex')}`;
      const adminPassword = `Synthetic-Pwa-${randomBytes(8).toString('hex')}!`;
      const adminId = (await bootstrapFirstAdmin(upgrade.migrator, { login: adminLogin, password: adminPassword })).staffId;

      // Seed historical 044 rows: technician + credentials + CRM session + custom role
      const techId = randomUUID();
      const techLogin = `tech-upg-${randomBytes(6).toString('hex')}`;
      const techHash = await hashPassword(`Synthetic-Tech-${randomBytes(8).toString('hex')}!`);
      const crmSessionId = randomUUID();
      const customRoleId = randomUUID();
      await (async () => {
        const client = await upgrade.migrator.connect();
        try {
          await client.query('BEGIN');
          await client.query("INSERT INTO foundation.staff (id, role, employment_state, auth_version) VALUES ($1, 'TECHNICIAN', 'ACTIVE', 0)", [techId]);
          await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
            SELECT $1, $2, id, $3 FROM foundation.roles WHERE role_type='SYSTEM' AND code='TECHNICIAN'`,
          [randomUUID(), techId, adminId]);
          await client.query('INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1, $2, $3)',
            [techId, techLogin, techHash]);
          await client.query(`INSERT INTO foundation.web_sessions
            (id, staff_id, token_hash, auth_version, channel, created_at, idle_expires_at, absolute_expires_at)
            VALUES ($1, $2, $3, 0, 'CRM', clock_timestamp() - interval '1 minute',
              clock_timestamp() + interval '29 minutes', clock_timestamp() + interval '11 hours')`,
          [crmSessionId, adminId, sha256(randomUUID())]);
          await client.query(`INSERT INTO foundation.roles (id, code, name, description, role_type, status)
            VALUES ($1, 'UPG_CUSTOM', 'Upgrade custom role', 'Pre-045 role', 'CUSTOM', 'ACTIVE')`,
          [customRoleId]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      })();

      const applied = await upgrade.continueChain();
      expect(applied).toEqual([MIGRATION_045, MIGRATION_046]);

      // Pre-existing 044 rows keep their identity and gain defaults
      const { rows: [upgradedSession] } = await upgrade.migrator.query<{
        channel: string; device_label: string | null; last_seen_at: Date | null;
      }>('SELECT channel, device_label, last_seen_at FROM foundation.web_sessions WHERE id = $1', [crmSessionId]);
      expect(upgradedSession?.channel).toBe('CRM');
      expect(upgradedSession?.device_label).toBeNull();
      expect(upgradedSession?.last_seen_at).toBeInstanceOf(Date);

      const { rows: [upgradedCred] } = await upgrade.migrator.query<{
        login: string; must_change_password: boolean; updated_at: Date | null;
      }>('SELECT login, must_change_password, updated_at FROM foundation.staff_web_credentials WHERE staff_id = $1', [techId]);
      expect(upgradedCred?.login).toBe(techLogin);
      expect(upgradedCred?.must_change_password).toBe(false);
      expect(upgradedCred?.updated_at).toBeInstanceOf(Date);

      // Populate rows in the new 045 tables to prove data + triggers survive pg_dump -> pg_restore
      const pwaSessionId = randomUUID();
      const pushId = randomUUID();
      const endpoint = `https://push.example.test/${pushId}`;
      const maxConnId = randomUUID();
      const linkTokenId = randomUUID();
      const alertLinkId = randomUUID();
      const deliveryId = randomUUID();
      const bucketKey = sha256(`${techId}:MAX`);
      await upgrade.migrator.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, channel, device_label, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
        VALUES ($1, $2, $3, 0, 'STAFF_PWA', 'Restore Phone', clock_timestamp(), clock_timestamp(),
          clock_timestamp() + interval '30 days', clock_timestamp() + interval '365 days')`,
      [pwaSessionId, techId, sha256(randomUUID())]);
      await upgrade.migrator.query(`INSERT INTO foundation.staff_push_subscriptions
        (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'Restore Phone')`,
      [pushId, techId, pwaSessionId, endpoint, sha256(endpoint), validP256dh(), validAuthSecret()]);
      await upgrade.migrator.query(`INSERT INTO foundation.channel_connections
        (id, provider, external_connection_id, environment, state) VALUES ($1, 'MAX', $2, 'SYNTHETIC', 'ACTIVE')`,
      [maxConnId, `max-restore-${maxConnId.slice(0, 8)}`]);
      await upgrade.migrator.query(`INSERT INTO foundation.staff_channel_alert_link_tokens
        (id, staff_id, provider, code_hash, expires_at) VALUES ($1, $2, 'MAX', $3, clock_timestamp() + interval '15 minutes')`,
      [linkTokenId, techId, sha256(randomUUID())]);
      await upgrade.migrator.query(`INSERT INTO foundation.staff_channel_alert_links
        (id, staff_id, provider, connection_id, external_subject) VALUES ($1, $2, 'MAX', $3, 'max-restore-user')`,
      [alertLinkId, techId, maxConnId]);
      await upgrade.migrator.query(`INSERT INTO foundation.staff_notification_deliveries
        (id, event_id, staff_id, transport, target_id, event_type, status, http_status)
        VALUES ($1, $2, $3, 'WEB_PUSH', $4, 'REQUEST_CREATED', 'SENT', 201)`,
      [deliveryId, randomUUID(), techId, pushId]);
      await upgrade.migrator.query(`INSERT INTO foundation.staff_notification_throttle_buckets
        (bucket_type, bucket_key, window_start, window_seconds, counter)
        VALUES ('ALERT_LINK_TOKEN', $1, date_trunc('minute', clock_timestamp()), 900, 1)`,
      [bucketKey]);

      const transport = archiveTransport();
      if (transport === undefined) {
        throw new Error('No PostgreSQL 18 pg_dump/pg_restore is available for archive round-trip proof');
      }
      expect(clientMajor(transport.version)).toBe(REQUIRED_PG_MAJOR);

      const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
      const { migrator: migratorPassword } = fixtureCredentials();
      const target = await OwnedTestDatabase.create({
        name: targetName,
        pattern: DISPOSABLE,
        prepare: async (maintenance) => {
          await maintenance.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC`);
          await maintenance.query(`GRANT CONNECT ON DATABASE "${targetName}" TO fixlevelup_migrator, fixlevelup_runtime`);
        },
      });
      let restored: Client | undefined;
      try {
        const dump = transport.run('pg_dump', ['--format=custom', `--dbname=${upgrade.database}`]);
        expect(dump.byteLength).toBeGreaterThan(0);
        transport.run('pg_restore', ['--no-owner', '--exit-on-error', `--dbname=${targetName}`], dump);

        restored = new Client({ ...CONNECTION, user: 'fixlevelup_migrator', password: migratorPassword, database: targetName });
        await restored.connect();
        const restoredClient = restored;

        // All 5 tables + 6 functions + cleanup_web_sessions() + populated rows survive restore
        const { rows: [counts] } = await restoredClient.query<{
          pushes: number; tokens: number; links: number; deliveries: number; buckets: number; functions: number;
        }>(`SELECT
          (SELECT count(*)::int FROM foundation.staff_push_subscriptions) AS pushes,
          (SELECT count(*)::int FROM foundation.staff_channel_alert_link_tokens) AS tokens,
          (SELECT count(*)::int FROM foundation.staff_channel_alert_links) AS links,
          (SELECT count(*)::int FROM foundation.staff_notification_deliveries) AS deliveries,
          (SELECT count(*)::int FROM foundation.staff_notification_throttle_buckets) AS buckets,
          (SELECT count(*)::int FROM pg_proc WHERE pronamespace='foundation'::regnamespace AND proname=ANY($1::text[])) AS functions`,
        [FUNCTIONS]);
        expect(counts).toEqual({ pushes: 1, tokens: 1, links: 1, deliveries: 1, buckets: 1, functions: 6 });

        // Triggers and guards fire on restored copy
        expect(await sqlStateOf(() => restoredClient.query(
          `UPDATE foundation.staff_notification_deliveries SET status = 'PERMANENT_FAIL' WHERE id = $1`, [deliveryId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredClient.query(
          `DELETE FROM foundation.staff_notification_deliveries WHERE id = $1`, [deliveryId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredClient.query(
          `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
           VALUES ($1, 'staff.credentials.manage', 'GLOBAL', true)`, [customRoleId]))).toBe('23514');

        // Runtime ACL (zero table-level privileges) survives restore
        const { rows: [acl] } = await restoredClient.query<{ elevated: boolean }>(
          `SELECT EXISTS (
            SELECT 1 FROM unnest($1::text[]) AS t
            WHERE has_table_privilege('fixlevelup_runtime', 'foundation.' || t, $2)
          ) AS elevated`,
          [TABLES, TABLE_PRIVILEGES],
        );
        expect(acl?.elevated).toBe(false);
      } finally {
        await restored?.end().catch(() => undefined);
        await target.dispose();
      }
    } finally {
      await upgrade.close();
    }
  }, 240_000);
});
