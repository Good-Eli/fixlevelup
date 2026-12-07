/**
 * P07-06a · migrations 040–042, backfill, seeded catalog/policy, ACLs & pins
 * (docs/P07-06-CONTRACT.md §5.0, §5.3, §8).
 */
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { verifyP07OperatorProfile } from '../src/infrastructure/admission/physical-profile.js';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';
import {
  p07HistoryHeadMatches, P07_EXPECTED_MIGRATION_COUNT, P07_HEAD, P07_MIGRATIONS,
  probeP07Catalog, probeP07Family, readP07Metadata,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { p07FixtureMigrations, verifyOperatorMigrationHistory } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';
import { createConnection, p07DatabaseIntegration, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { P07Fixture, Sql } from './p07-fixture.js';
import {
  hex64, insertLiveAcceptance, insertReadiness, P07_06_INITIAL_CATALOG_ID, P07_06_INITIAL_POLICY_ID,
  P07_06_OPTION_IDS, revokeEvidence, seedCheckRun, seedEvidence, seedLiveRun, seedRevision,
} from './p07-06-test-helpers.js';

function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl === -1 ? sql.length : nl + 1;
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === '\'' || ch === '"') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === ch && sql[i + 1] === ch) { i += 2; continue; }
        if (sql[i] === ch) { i += 1; break; }
        i += 1;
      }
    } else if (ch === '$') {
      const tag = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u);
      if (tag) {
        const delim = tag[0];
        const end = sql.indexOf(delim, i + delim.length);
        i = end === -1 ? sql.length : end + delim.length;
      } else {
        i += 1;
      }
    } else if (ch === ';') {
      const stmt = sql.slice(start, i).trim();
      if (stmt) { out.push(stmt); }
      start = i + 1;
      i += 1;
    } else {
      i += 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) { out.push(tail); }
  return out;
}

function extractParenthesized(sql: string, start: number): string {
  let depth = 0;
  let quote = '';
  for (let i = start; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote && sql[i + 1] === quote) { i += 1; } else if (ch === quote) { quote = ''; }
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { return sql.slice(start, i + 1); }
    }
  }
  throw new Error('Unclosed SQL expression while normalizing restored constraints');
}

/**
 * PostgreSQL 18.7 logical dump/restore normalizes AST spellings of `IN (...)`
 * CHECK constraints and generated column expressions (`pg_get_constraintdef`).
 * Reapply only affected reviewed migration expressions (same pattern as
 * `infra/file-restore/reviewed-expressions.mjs`) so exact profile pins match.
 */
async function restoreP07ReviewedExpressions(sourceDb: Sql, targetPool: Pool): Promise<void> {
  const migrationsDir = fileURLToPath(new URL('../../../prisma/migrations/', import.meta.url));
  const files = readdirSync(migrationsDir)
    .filter((name) => /^\d{14}_[a-z0-9_]+$/u.test(name))
    .sort()
    .map((name) => readFileSync(resolve(migrationsDir, name, 'migration.sql'), 'utf8').replaceAll('\r\n', '\n'));

  const reviewedNamed = new Map<string, string>();
  const unnamedCandidates = new Map<string, string[]>();
  const reviewedIndexes = new Map<string, string>();
  const reviewedTriggers = new Map<string, string>();
  let waitingExpr = '';
  for (const sql of files) {
    for (const m of sql.matchAll(/\bCONSTRAINT\s+"?([a-z_][a-z0-9_]*)"?\s+CHECK\s*\(/giu)) {
      const name = m[1];
      if (name) { reviewedNamed.set(name, extractParenthesized(sql, m.index + m[0].length - 1)); }
    }
    const statements = [...sql.matchAll(/\b(?:CREATE|ALTER)\s+TABLE\s+(?:ONLY\s+)?foundation\.([a-z_][a-z0-9_]*)/giu)];
    for (const [idx, stmt] of statements.entries()) {
      const table = stmt[1];
      if (!table) { continue; }
      const from = stmt.index + stmt[0].length;
      const to = statements[idx + 1]?.index ?? sql.length;
      const body = sql.slice(from, to);
      for (const chk of body.matchAll(/\bCHECK\s*(\()/gu)) {
        try {
          const expr = extractParenthesized(body, chk.index + chk[0].length - 1);
          const list = unnamedCandidates.get(table) ?? [];
          if (!list.includes(expr)) { list.push(expr); }
          unnamedCandidates.set(table, list);
        } catch {
          // Ignore non-trivial matches
        }
      }
    }
    for (const rawStmt of splitSqlStatements(sql)) {
      const stmt = rawStmt.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/u, '');
      const idxMatch = stmt.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z_][a-z0-9_]*)"?\s+ON\s+foundation\./iu);
      if (idxMatch?.[1]) {
        reviewedIndexes.set(idxMatch[1], stmt.replace(/\bIF\s+NOT\s+EXISTS\s+/iu, ''));
        continue;
      }
      const trgMatch = stmt.match(/^CREATE\s+TRIGGER\s+"?([a-z_][a-z0-9_]*)"?\s+[\s\S]*?\bON\s+foundation\.([a-z_][a-z0-9_]*)\b/iu);
      if (trgMatch?.[1] && trgMatch[2]) {
        reviewedTriggers.set(`${trgMatch[2]}.${trgMatch[1]}`, stmt);
      }
    }
    const waitingMatch = sql.match(/is_waiting_link boolean GENERATED ALWAYS AS\s*(\()/u);
    if (waitingMatch?.index !== undefined) {
      waitingExpr = extractParenthesized(sql, waitingMatch.index + waitingMatch[0].length - 1);
    }
  }

  const checkSql = `SELECT c.relname AS table, k.conname AS name, pg_catalog.pg_get_constraintdef(k.oid) AS definition
    FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
    WHERE c.relnamespace = 'foundation'::regnamespace AND k.contype = 'c' ORDER BY c.relname, k.conname`;
  const indexSql = `SELECT c.relname AS name, pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    WHERE c.relnamespace = 'foundation'::regnamespace ORDER BY c.relname`;
  const triggerSql = `SELECT t.relname AS table, g.tgname AS name, pg_catalog.pg_get_triggerdef(g.oid) AS definition
    FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class t ON t.oid = g.tgrelid
    WHERE NOT g.tgisinternal AND t.relnamespace = 'foundation'::regnamespace ORDER BY t.relname, g.tgname`;
  const [srcChecks, dstChecks, srcIndexes, dstIndexes, srcTriggers, dstTriggers] = await Promise.all([
    sourceDb.query<{ table: string; name: string; definition: string }>(checkSql),
    targetPool.query<{ table: string; name: string; definition: string }>(checkSql),
    sourceDb.query<{ name: string; definition: string }>(indexSql),
    targetPool.query<{ name: string; definition: string }>(indexSql),
    sourceDb.query<{ table: string; name: string; definition: string }>(triggerSql),
    targetPool.query<{ table: string; name: string; definition: string }>(triggerSql),
  ]);
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');
    for (const [i, entry] of srcChecks.rows.entries()) {
      const peer = dstChecks.rows[i];
      if (!peer || peer.table !== entry.table || peer.name !== entry.name) {
        throw new Error(`Constraint mismatch on ${entry.table}.${entry.name}`);
      }
      if (peer.definition === entry.definition) { continue; }
      const known = reviewedNamed.get(entry.name);
      if (known !== undefined) {
        await client.query(`ALTER TABLE foundation."${entry.table}" DROP CONSTRAINT "${entry.name}", ADD CONSTRAINT "${entry.name}" CHECK ${known}`);
        continue;
      }
      const candidates = unnamedCandidates.get(entry.table) ?? [];
      let restored = false;
      for (const candidate of candidates) {
        await client.query('SAVEPOINT p07_restore_expr');
        try {
          await client.query(`ALTER TABLE foundation."${entry.table}" DROP CONSTRAINT "${entry.name}", ADD CONSTRAINT "${entry.name}" CHECK ${candidate}`);
          const { rows: [probe] } = await client.query<{ definition: string }>(
            `SELECT pg_catalog.pg_get_constraintdef(k.oid) AS definition
             FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
             WHERE c.relnamespace = 'foundation'::regnamespace AND c.relname = $1 AND k.conname = $2`,
            [entry.table, entry.name],
          );
          if (probe?.definition === entry.definition) {
            await client.query('RELEASE SAVEPOINT p07_restore_expr');
            restored = true;
            break;
          }
          await client.query('ROLLBACK TO SAVEPOINT p07_restore_expr');
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT p07_restore_expr');
        }
      }
      if (!restored) {
        throw new Error(`Failed to restore reviewed CHECK ${entry.table}.${entry.name}`);
      }
    }
    for (const [i, entry] of srcIndexes.rows.entries()) {
      const peer = dstIndexes.rows[i];
      if (!peer || peer.name !== entry.name) {
        throw new Error(`Index mismatch on ${entry.name}`);
      }
      if (peer.definition === entry.definition) { continue; }
      const known = reviewedIndexes.get(entry.name);
      if (!known) {
        throw new Error(`Failed to restore reviewed INDEX ${entry.name}`);
      }
      await client.query(`DROP INDEX foundation."${entry.name}"`);
      await client.query(known);
    }
    for (const [i, entry] of srcTriggers.rows.entries()) {
      const peer = dstTriggers.rows[i];
      if (!peer || peer.table !== entry.table || peer.name !== entry.name) {
        throw new Error(`Trigger mismatch on ${entry.table}.${entry.name}`);
      }
      if (peer.definition === entry.definition) { continue; }
      const known = reviewedTriggers.get(`${entry.table}.${entry.name}`);
      if (!known) {
        throw new Error(`Failed to restore reviewed TRIGGER ${entry.table}.${entry.name}`);
      }
      await client.query(`DROP TRIGGER "${entry.name}" ON foundation."${entry.table}"`);
      await client.query(known);
    }
    if (waitingExpr) {
      await client.query(`ALTER TABLE foundation.requests ALTER COLUMN is_waiting_link SET EXPRESSION AS ${waitingExpr}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const RFC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const SEVENTEEN_TABLES = [
  'channel_connections',
  'channel_connection_revisions', 'channel_connection_controls',
  'customer_channel_options', 'customer_channel_option_versions',
  'channel_offer_catalog_versions', 'channel_offer_catalog_entries', 'channel_offer_catalog_current',
  'channel_policy_versions', 'channel_policy_current',
  'channel_admin_command_results', 'channel_proof_admission_records',
  'channel_capability_evidence', 'channel_check_runs', 'channel_readiness_checks',
  'channel_live_acceptance_runs', 'channel_live_acceptances',
] as const;

const TABLE_PRIVILEGES = [
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN',
] as const;

p07DatabaseIntegration('P07-06a migrations (040–042)', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 60_000);

  afterAll(async () => {
    await fixture.close();
  });

  it('admits a clean install with P07_HEAD, physical profile, operator profile and catalog pin', async () => {
    // P04-EXT (046) is now the chain head; 040–045 stay its historical prefix.
    expect(P07_HEAD).toBe('20261210000100_p04_ext_warranty_markup_referral');
    expect(p07FixtureMigrations).toHaveLength(P07_EXPECTED_MIGRATION_COUNT);
    expect(p07FixtureMigrations.at(-1)).toBe(P07_HEAD);
    expect(P07_MIGRATIONS.at(-1)).toBe(P07_HEAD);

    expect(await p07HistoryHeadMatches(fixture.migrator)).toBe(true);
    expect((await verifyOperatorMigrationHistory(fixture.migrator, p07FixtureMigrations)).ok).toBe(true);

    const { rows: [target] } = await fixture.migrator.query<{ database: string; databaseOid: number }>(
      'SELECT datname AS database, oid AS "databaseOid" FROM pg_catalog.pg_database WHERE datname = current_database()',
    );
    if (!target) { throw new Error('Missing current_database row'); }
    expect(await verifyP07OperatorProfile(fixture.migrator, target)).toBe(true);

    const runtimeOk = await fixture.asRuntime(async (client) => {
      const familyOk = await probeP07Family(client, fixture.database);
      const catalogOk = await new LegacyReadinessProbes(client, fixture.database, true, 'fixlevelup_runtime', 'P07')
        .catalogManagementReady();
      return familyOk && catalogOk;
    });
    expect(runtimeOk).toBe(true);
  });

  it('upgrades cleanly from 039, backfills channel_connection_controls, and matches clean-install digests', async () => {
    const upgraded = await startP07Database({ stopBefore: '20261206000100_p07_channel_admin_catalog' });
    try {
      const { rows: [before040] } = await upgraded.migrator.query<{ controls: string | null; evidence: string | null }>(
        `SELECT to_regclass('foundation.channel_connection_controls') AS controls,
                to_regclass('foundation.channel_capability_evidence') AS evidence`,
      );
      expect(before040).toEqual({ controls: null, evidence: null });

      // Conditional seeding in p07-fixture.ts skips channel_connection_controls before 040.
      const preUpgradeConn = await createConnection(upgraded.migrator);
      const applied = await upgraded.continueChain();
      expect(applied).toEqual([
        '20261206000100_p07_channel_admin_catalog',
        '20261206000200_p07_channel_evidence',
        '20261206000300_p07_channel_admin_acl',
        '20261207000100_p07_cloud_event_witness',
        '20261208000100_p07_channel_adapter_runtime',
        '20261209000100_staff_pwa_core',
        '20261210000100_p04_ext_warranty_markup_referral',
      ]);

      const { rows: [control] } = await upgraded.migrator.query<{
        current_revision: string | null;
        maintenance: boolean;
        maintenance_reason: string | null;
        row_version: string;
      }>(
        `SELECT current_revision, maintenance, maintenance_reason, row_version::text AS row_version
           FROM foundation.channel_connection_controls
          WHERE connection_id = $1`,
        [preUpgradeConn.id],
      );
      expect(control).toEqual({
        current_revision: null,
        maintenance: false,
        maintenance_reason: null,
        row_version: '1',
      });

      expect(await p07HistoryHeadMatches(upgraded.migrator)).toBe(true);
      expect(await upgraded.asRuntime((client) => probeP07Family(client, upgraded.database))).toBe(true);

      // OID-independent metadata/enforcement/catalog digests match between clean install and upgraded DB.
      const cleanPins = await fixture.asRuntime((client) => readP07Metadata(client));
      const upgradedPins = await upgraded.asRuntime((client) => readP07Metadata(client));
      expect(upgradedPins).toEqual(cleanPins);
    } finally {
      await upgraded.close();
    }
  }, 60_000);

  it('seeds 3 customer_channel_options (RFC 4122/9562 UUIDs), initial empty catalog, policy v1 (6/15/3/24/90/365) and single_draft_key', async () => {
    const db = fixture.migrator;

    const { rows: options } = await db.query<{ id: string; provider: string }>(
      'SELECT id, provider FROM foundation.customer_channel_options ORDER BY provider',
    );
    expect(options).toEqual([
      { id: P07_06_OPTION_IDS.MAX, provider: 'MAX' },
      { id: P07_06_OPTION_IDS.TG, provider: 'TG' },
      { id: P07_06_OPTION_IDS.VK, provider: 'VK' },
    ]);
    for (const option of options) {
      expect(option.id).toMatch(RFC_UUID_RE);
    }

    const { rows: [catalog] } = await db.query<{
      id: string;
      revision: number;
      previous_id: string | null;
      current_id: string;
      row_version: number;
      entries: number;
    }>(
      `SELECT v.id, v.revision::int AS revision, v.previous_id, c.catalog_id AS current_id,
              c.row_version::int AS row_version,
              (SELECT count(*)::int FROM foundation.channel_offer_catalog_entries) AS entries
         FROM foundation.channel_offer_catalog_versions v
         JOIN foundation.channel_offer_catalog_current c ON c.catalog_id = v.id`,
    );
    expect(catalog).toEqual({
      id: P07_06_INITIAL_CATALOG_ID,
      revision: 1,
      previous_id: null,
      current_id: P07_06_INITIAL_CATALOG_ID,
      row_version: 1,
      entries: 0,
    });

    const { rows: [policy] } = await db.query<{
      id: string;
      revision: number;
      inactivity_months: number;
      proof_ttl_minutes: number;
      callback_daily_limit: number;
      ctech_ttl_hours: number;
      clive_ttl_days: number;
      d_ttl_days: number;
      current_id: string;
      row_version: number;
    }>(
      `SELECT v.id, v.revision::int AS revision, v.inactivity_months, v.proof_ttl_minutes,
              v.callback_daily_limit, v.ctech_ttl_hours, v.clive_ttl_days, v.d_ttl_days,
              c.version_id AS current_id, c.row_version::int AS row_version
         FROM foundation.channel_policy_versions v
         JOIN foundation.channel_policy_current c ON c.version_id = v.id`,
    );
    expect(policy).toEqual({
      id: P07_06_INITIAL_POLICY_ID,
      revision: 1,
      inactivity_months: 6,
      proof_ttl_minutes: 15,
      callback_daily_limit: 3,
      ctech_ttl_hours: 24,
      clive_ttl_days: 90,
      d_ttl_days: 365,
      current_id: P07_06_INITIAL_POLICY_ID,
      row_version: 1,
    });

    // single_draft_key: only one active DRAFT per option_id; after FINALIZED a new DRAFT is allowed.
    const draft1 = randomUUID();
    await db.query(
      `INSERT INTO foundation.customer_channel_option_versions
         (id, option_id, provider, revision, offer_enabled, display_label, display_order, admin_reason, created_by)
       VALUES ($1, $2, 'TG', 1, false, 'Telegram', 0, 'draft-1', $3)`,
      [draft1, P07_06_OPTION_IDS.TG, fixture.staffId],
    );
    expect(await sqlStateOf(() => db.query(
      `INSERT INTO foundation.customer_channel_option_versions
         (id, option_id, provider, revision, offer_enabled, display_label, display_order, admin_reason, created_by)
       VALUES ($1, $2, 'TG', 2, false, 'Telegram 2', 1, 'draft-2', $3)`,
      [randomUUID(), P07_06_OPTION_IDS.TG, fixture.staffId],
    ))).toBe('23505');

    await db.query(
      `UPDATE foundation.customer_channel_option_versions
          SET lifecycle = 'FINALIZED', finalized_at = clock_timestamp(), row_version = row_version + 1
        WHERE id = $1`,
      [draft1],
    );
    const draft2 = randomUUID();
    expect(await sqlStateOf(() => db.query(
      `INSERT INTO foundation.customer_channel_option_versions
         (id, option_id, provider, revision, offer_enabled, display_label, display_order, admin_reason, created_by)
       VALUES ($1, $2, 'TG', 2, false, 'Telegram 2', 1, 'draft-2', $3)`,
      [draft2, P07_06_OPTION_IDS.TG, fixture.staffId],
    ))).toBe('NO_ERROR');
  });

  it('orders migration 042 header (READ COMMITTED + advisory lock + LOCK TABLE) before any ALTER TABLE', () => {
    const sqlPath = resolve(import.meta.dirname, '../../../prisma/migrations/20261206000300_p07_channel_admin_acl/migration.sql');
    const sql = readFileSync(sqlPath, 'utf8');

    const isolationIdx = sql.indexOf('SET TRANSACTION ISOLATION LEVEL READ COMMITTED;');
    const advisoryIdx = sql.indexOf("SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));");
    const lockPermIdx = sql.indexOf('LOCK TABLE foundation.permissions');
    const lockRolePermIdx = sql.indexOf('LOCK TABLE foundation.role_permissions');
    const firstAlterIdx = sql.indexOf('ALTER TABLE foundation.');

    expect(isolationIdx).toBeGreaterThan(-1);
    expect(advisoryIdx).toBeGreaterThan(isolationIdx);
    expect(lockPermIdx).toBeGreaterThan(advisoryIdx);
    expect(lockRolePermIdx).toBeGreaterThan(lockPermIdx);
    expect(firstAlterIdx).toBeGreaterThan(lockRolePermIdx);
  });

  it('denies all table-level privileges (including MAINTAIN) to PUBLIC and fixlevelup_runtime across all 17 tables', async () => {
    const privs = TABLE_PRIVILEGES.join(',');
    const { rows } = await fixture.migrator.query<{
      table_name: string;
      public_has: boolean;
      runtime_has: boolean;
    }>(
      `SELECT t AS table_name,
              has_table_privilege('public', 'foundation.' || t, $2) AS public_has,
              has_table_privilege('fixlevelup_runtime', 'foundation.' || t, $2) AS runtime_has
         FROM unnest($1::text[]) AS t`,
      [SEVENTEEN_TABLES, privs],
    );
    expect(rows).toHaveLength(17);
    for (const row of rows) {
      expect(row.public_has, `${row.table_name} PUBLIC`).toBe(false);
      expect(row.runtime_has, `${row.table_name} fixlevelup_runtime`).toBe(false);
    }
  });

  it('keeps launch.mjs EXCLUDED_P07_MIGRATIONS synchronized with P07_MIGRATIONS', async () => {
    interface LaunchModule {
      readonly EXCLUDED_P07_MIGRATIONS: readonly string[];
      migrationInventory(): Promise<{ readonly chain: readonly string[] }>;
    }
    const launchUrl = pathToFileURL(resolve(import.meta.dirname, '../../../infra/p0305-browser-smoke/launch.mjs')).href;
    const launchModule = await import(launchUrl) as LaunchModule;
    expect(launchModule.EXCLUDED_P07_MIGRATIONS).toEqual(P07_MIGRATIONS);
    const inventory = await launchModule.migrationInventory();
    expect(inventory.chain).toHaveLength(P07_EXPECTED_MIGRATION_COUNT);
    expect(inventory.chain.at(-1)).toBe(P07_HEAD);
  });

  it('backs up and restores 040-042 evidence, versions, pointers, triggers, belonging FKs, ACLs, and profile pins', async () => {
    const DATABASE_PATTERN = /^fixlevelup_configuration_test_[a-f0-9]{24}$/u;
    const creds = fixtureCredentials();

    function pgArchiveError(
      sourceName: 'Lab' | 'PATH' | 'Docker',
      tool: 'pg_dump' | 'pg_restore',
      res: ReturnType<typeof spawnSync>,
    ): Error {
      const detail = res.error ? res.error.name : `exit ${String(res.status ?? 'null')}`;
      return new Error(`${sourceName} ${tool} failed (${detail})`);
    }

    function runPgArchive(tool: 'pg_dump' | 'pg_restore', database: string, args: readonly string[], input?: Buffer): Buffer {
      const labBin = `/opt/p05-lab/bin/${tool}`;
      if (process.platform === 'linux' && existsSync(labBin)) {
        const res = spawnSync(labBin, ['--no-password', `--dbname=${database}`, ...args], {
          env: {
            LANG: 'C.UTF-8',
            LD_LIBRARY_PATH: '/opt/p05-lab/lib',
            PGHOST: '127.0.0.1',
            PGPORT: '55432',
            PGUSER: 'fixlevelup_migrator',
            PGPASSWORD: creds.migrator,
            PGCONNECT_TIMEOUT: '5',
            PGTZ: 'UTC',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
          input,
        });
        if (res.status !== 0 || res.error !== undefined || !Buffer.isBuffer(res.stdout)) {
          throw pgArchiveError('Lab', tool, res);
        }
        return res.stdout;
      }

      const pathProbe = spawnSync(tool, ['--version'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 5_000,
      });
      if (pathProbe.status === 0 && typeof pathProbe.stdout === 'string' && /\b18\./.test(pathProbe.stdout)) {
        const res = spawnSync(tool, ['--no-password', `--dbname=${database}`, ...args], {
          env: {
            ...process.env,
            LANG: 'C.UTF-8',
            PGHOST: '127.0.0.1',
            PGPORT: '55432',
            PGUSER: 'fixlevelup_migrator',
            PGPASSWORD: creds.migrator,
            PGCONNECT_TIMEOUT: '5',
            PGTZ: 'UTC',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
          input,
        });
        if (res.status !== 0 || res.error !== undefined || !Buffer.isBuffer(res.stdout)) {
          throw pgArchiveError('PATH', tool, res);
        }
        return res.stdout;
      }

      const res = spawnSync('docker', [
        'exec', '-i',
        '-e', 'LANG=C.UTF-8',
        '-e', 'PGPORT=5432',
        '-e', 'PGUSER=fixlevelup_migrator',
        '-e', 'PGCONNECT_TIMEOUT=5',
        '-e', 'PGTZ=UTC',
        'fixlevelup-dev-postgres',
        tool,
        '--no-password',
        `--dbname=${database}`,
        ...args,
      ], {
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        input,
      });
      if (res.status !== 0 || res.error !== undefined || !Buffer.isBuffer(res.stdout)) {
        throw pgArchiveError('Docker', tool, res);
      }
      return res.stdout;
    }

    async function snapshot040To042(db: Sql) {
      const { rows: [snap] } = await db.query<{ data: Record<string, unknown> }>(`
        SELECT jsonb_build_object(
          'revisions', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.connection_id, r.revision), '[]'::jsonb) FROM foundation.channel_connection_revisions r),
          'controls', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.connection_id), '[]'::jsonb) FROM foundation.channel_connection_controls c),
          'options', (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.provider), '[]'::jsonb) FROM foundation.customer_channel_options o),
          'optionVersions', (SELECT coalesce(jsonb_agg(to_jsonb(ov) ORDER BY ov.id), '[]'::jsonb) FROM foundation.customer_channel_option_versions ov),
          'catalogVersions', (SELECT coalesce(jsonb_agg(to_jsonb(cv) ORDER BY cv.revision), '[]'::jsonb) FROM foundation.channel_offer_catalog_versions cv),
          'catalogEntries', (SELECT coalesce(jsonb_agg(to_jsonb(ce) ORDER BY ce.catalog_id, ce.provider), '[]'::jsonb) FROM foundation.channel_offer_catalog_entries ce),
          'catalogCurrent', (SELECT to_jsonb(cc) FROM foundation.channel_offer_catalog_current cc WHERE cc.singleton),
          'policyVersions', (SELECT coalesce(jsonb_agg(to_jsonb(pv) ORDER BY pv.revision), '[]'::jsonb) FROM foundation.channel_policy_versions pv),
          'policyCurrent', (SELECT to_jsonb(pc) FROM foundation.channel_policy_current pc WHERE pc.singleton),
          'commandResults', (SELECT coalesce(jsonb_agg(to_jsonb(cr) ORDER BY cr.idempotency_key), '[]'::jsonb) FROM foundation.channel_admin_command_results cr),
          'proofAdmissions', (SELECT coalesce(jsonb_agg(to_jsonb(pa) ORDER BY pa.id), '[]'::jsonb) FROM foundation.channel_proof_admission_records pa),
          'evidence', (SELECT coalesce(jsonb_agg(to_jsonb(ev) ORDER BY ev.id), '[]'::jsonb) FROM foundation.channel_capability_evidence ev),
          'checkRuns', (SELECT coalesce(jsonb_agg(to_jsonb(chk) ORDER BY chk.id), '[]'::jsonb) FROM foundation.channel_check_runs chk),
          'readinessChecks', (SELECT coalesce(jsonb_agg(to_jsonb(rc) ORDER BY rc.id), '[]'::jsonb) FROM foundation.channel_readiness_checks rc),
          'liveRuns', (SELECT coalesce(jsonb_agg(to_jsonb(lr) ORDER BY lr.id), '[]'::jsonb) FROM foundation.channel_live_acceptance_runs lr),
          'liveAcceptances', (SELECT coalesce(jsonb_agg(to_jsonb(la) ORDER BY la.id), '[]'::jsonb) FROM foundation.channel_live_acceptances la)
        ) AS data`);
      if (!snap) { throw new Error('Missing 040-042 snapshot'); }
      return snap.data;
    }

    const source = await startP07Database();
    try {
      const db = source.migrator;
      const conn = await createConnection(db, { provider: 'TG', environment: 'SYNTHETIC' });
      const otherConn = await createConnection(db, { provider: 'VK', environment: 'SYNTHETIC' });
      const rev = await seedRevision(db, conn.id, source.staffId);
      const version = {
        connectionId: conn.id,
        environment: 'SYNTHETIC' as const,
        revision: rev.revision,
        key: rev.key,
        protocol: rev.protocol,
      };
      await db.query(
        'UPDATE foundation.channel_connection_controls SET current_revision = $2, row_version = row_version + 1 WHERE connection_id = $1',
        [conn.id, rev.revision],
      );

      const optionVersionId = randomUUID();
      await db.query(
        `INSERT INTO foundation.customer_channel_option_versions
           (id, option_id, provider, revision, offer_enabled, connection_id, display_label, display_order, admin_reason, created_by)
         VALUES ($1, $2, 'TG', 1, true, $3, 'Telegram', 1, 'restore-test', $4)`,
        [optionVersionId, P07_06_OPTION_IDS.TG, conn.id, source.staffId],
      );
      await db.query(
        `UPDATE foundation.customer_channel_option_versions
            SET lifecycle = 'FINALIZED', finalized_at = clock_timestamp(), row_version = row_version + 1
          WHERE id = $1`,
        [optionVersionId],
      );
      const draftOptionVersionId = randomUUID();
      await db.query(
        `INSERT INTO foundation.customer_channel_option_versions
           (id, option_id, provider, revision, lifecycle, offer_enabled, connection_id, display_label, display_order, admin_reason, created_by)
         VALUES ($1, $2, 'TG', 2, 'DRAFT', false, NULL, 'Telegram Draft', 2, 'restore-draft', $3)`,
        [draftOptionVersionId, P07_06_OPTION_IDS.TG, source.staffId],
      );

      const catalogV2 = randomUUID();
      await db.query(
        `INSERT INTO foundation.channel_offer_catalog_versions (id, revision, previous_id, reason, created_by)
         VALUES ($1, 2, $2, 'restore-publish', $3)`,
        [catalogV2, P07_06_INITIAL_CATALOG_ID, source.staffId],
      );
      await db.query(
        `INSERT INTO foundation.channel_offer_catalog_entries (catalog_id, option_version_id, option_id, provider)
         VALUES ($1, $2, $3, 'TG')`,
        [catalogV2, optionVersionId, P07_06_OPTION_IDS.TG],
      );
      await db.query(
        'UPDATE foundation.channel_offer_catalog_current SET catalog_id = $1, row_version = row_version + 1',
        [catalogV2],
      );

      const policyV2 = randomUUID();
      await db.query(
        `INSERT INTO foundation.channel_policy_versions
           (id, revision, inactivity_months, proof_ttl_minutes, callback_daily_limit, ctech_ttl_hours, clive_ttl_days, d_ttl_days, reason, created_by)
         VALUES ($1, 2, 12, 20, 5, 48, 120, 400, 'restore-policy', $2)`,
        [policyV2, source.staffId],
      );
      await db.query(
        'UPDATE foundation.channel_policy_current SET version_id = $1, row_version = row_version + 1',
        [policyV2],
      );

      const evidenceId = await seedEvidence(db, { connectionId: conn.id, capability: 'BINDING', staffId: source.staffId });
      const serviceEvidenceId = await seedEvidence(db, { connectionId: conn.id, capability: 'SERVICE', staffId: source.staffId });
      const revokedEvidenceId = await revokeEvidence(db, serviceEvidenceId, source.staffId);
      const checkRunId = await seedCheckRun(db, version, { kind: 'CONFIG', state: 'RUNNING', staffId: source.staffId });
      await insertReadiness(db, checkRunId, { result: 'PASS' });
      await db.query("UPDATE foundation.channel_check_runs SET state = 'DONE' WHERE id = $1", [checkRunId]);

      const liveRunId = await seedLiveRun(db, version, evidenceId, source.staffId, { state: 'RUNNING' });
      const liveAccId = await insertLiveAcceptance(db, liveRunId, source.staffId, { status: 'PASS' });
      await db.query(
        `UPDATE foundation.channel_live_acceptance_runs
            SET state = 'DONE', completed_at = (SELECT completed_at FROM foundation.channel_live_acceptances WHERE id = $2)
          WHERE id = $1`,
        [liveRunId, liveAccId],
      );
      const revokedLiveAccId = randomUUID();
      await db.query(
        `INSERT INTO foundation.channel_live_acceptances
           (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
            capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id, revokes_id, revoke_reason)
         SELECT $1, run_id, connection_id, environment, 'REVOKED', configuration_revision, credential_key_version, protocol_ref,
                capability_evidence_id, 'synthetic:revoke-report', $2, completed_at, valid_until, $3, id, 'MANUAL'
           FROM foundation.channel_live_acceptances WHERE id = $4`,
        [revokedLiveAccId, hex64(revokedLiveAccId), source.staffId, liveAccId],
      );

      await db.query(
        `INSERT INTO foundation.channel_admin_command_results
           (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
         VALUES ($1, 'PublishChannelCatalog', $2, 'catalog:current', $3, '{"applied":true,"replayed":false}'::jsonb)`,
        [source.staffId, randomUUID(), hex64('restore-cmd')],
      );
      await db.query(
        `INSERT INTO foundation.channel_proof_admission_records
           (id, connection_id, external_event_id, policy_version_id, policy_revision, proof_issued_at, received_at, valid_until, fresh)
         VALUES ($1, $2, 'restore-evt-1', $3, 2, clock_timestamp() - interval '1 minute', clock_timestamp(), clock_timestamp() + interval '19 minutes', true)`,
        [randomUUID(), conn.id, policyV2],
      );

      const sourceSnap = await snapshot040To042(db);
      const sourceMeta = await source.asRuntime((client) => readP07Metadata(client));
      const dump = runPgArchive('pg_dump', source.database, ['--format=custom']);
      expect(dump.subarray(0, 5).toString('ascii')).toBe('PGDMP');

      const targetName = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
      const target = await OwnedTestDatabase.create({
        name: targetName,
        pattern: DATABASE_PATTERN,
        prepare: async (maintenance) => {
          await maintenance.query(`REVOKE ALL ON DATABASE "${targetName}" FROM PUBLIC`);
          await maintenance.query(`GRANT CONNECT ON DATABASE "${targetName}" TO fixlevelup_migrator, fixlevelup_runtime`);
        },
      });
      const restoredMigrator = new Pool({
        host: '127.0.0.1', port: 55432, database: target.name, user: 'fixlevelup_migrator', password: creds.migrator, max: 2,
      });
      const restoredRuntime = new Pool({
        host: '127.0.0.1', port: 55432, database: target.name, user: 'fixlevelup_runtime', password: creds.runtime, max: 2,
      });

      try {
        runPgArchive('pg_restore', target.name, ['--single-transaction', '--exit-on-error', '--no-owner'], dump);

        expect(await p07HistoryHeadMatches(restoredMigrator)).toBe(true);
        expect((await verifyOperatorMigrationHistory(restoredMigrator, p07FixtureMigrations)).ok).toBe(true);

        // 1. All seeded 040-042 evidence, versions, and current pointers match source DB
        expect(await snapshot040To042(restoredMigrator)).toEqual(sourceSnap);
        const { rows: [restoredDraft] } = await restoredMigrator.query<{ lifecycle: string }>(
          'SELECT lifecycle FROM foundation.customer_channel_option_versions WHERE id = $1',
          [draftOptionVersionId],
        );
        expect(restoredDraft?.lifecycle).toBe('DRAFT');
        const { rows: [restoredRevEv] } = await restoredMigrator.query<{ status: string; supersedes_id: string | null }>(
          'SELECT status, supersedes_id FROM foundation.channel_capability_evidence WHERE id = $1',
          [revokedEvidenceId],
        );
        expect(restoredRevEv).toEqual({ status: 'REVOKED', supersedes_id: serviceEvidenceId });
        const { rows: [restoredRevLive] } = await restoredMigrator.query<{ status: string; revokes_id: string | null }>(
          'SELECT status, revokes_id FROM foundation.channel_live_acceptances WHERE id = $1',
          [revokedLiveAccId],
        );
        expect(restoredRevLive).toEqual({ status: 'REVOKED', revokes_id: liveAccId });

        // 2. Append-only and state triggers (23514) and partial unique index (23505) still enforce constraints on restored DB
        expect(await sqlStateOf(() => restoredMigrator.query(
          `INSERT INTO foundation.customer_channel_option_versions
             (id, option_id, provider, revision, lifecycle, offer_enabled, connection_id, display_label, display_order, admin_reason, created_by)
           VALUES ($1, $2, 'TG', 3, 'DRAFT', false, NULL, 'Duplicate Draft', 3, 'dup-draft', $3)`,
          [randomUUID(), P07_06_OPTION_IDS.TG, source.staffId],
        ))).toBe('23505');
        expect(await sqlStateOf(() => revokeEvidence(restoredMigrator, revokedEvidenceId, source.staffId))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          `INSERT INTO foundation.channel_live_acceptances
             (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
              capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id, revokes_id, revoke_reason)
           SELECT $1, run_id, connection_id, environment, 'REVOKED', configuration_revision, credential_key_version, protocol_ref,
                  capability_evidence_id, 'synthetic:bad-revoke', $2, completed_at, valid_until, $3, id, 'MANUAL'
             FROM foundation.channel_live_acceptances WHERE id = $4`,
          [randomUUID(), hex64('bad-rev-live'), source.staffId, revokedLiveAccId],
        ))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          'UPDATE foundation.channel_capability_evidence SET reason = reason WHERE id = $1', [evidenceId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          'DELETE FROM foundation.channel_readiness_checks WHERE run_id = $1', [checkRunId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          'DELETE FROM foundation.channel_live_acceptances WHERE id = $1', [liveAccId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          `INSERT INTO foundation.channel_offer_catalog_entries (catalog_id, option_version_id, option_id, provider)
           VALUES ($1, $2, $3, 'TG')`, [catalogV2, optionVersionId, P07_06_OPTION_IDS.TG]))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          "UPDATE foundation.channel_check_runs SET state = 'RUNNING' WHERE id = $1", [checkRunId]))).toBe('23514');
        expect(await sqlStateOf(() => restoredMigrator.query(
          "UPDATE foundation.channel_live_acceptance_runs SET state = 'RUNNING' WHERE id = $1", [liveRunId]))).toBe('23514');

        // 3. Belonging FKs and self-FKs (23503) still enforce constraints on restored DB
        const checkRun2 = await seedCheckRun(restoredMigrator, version, { kind: 'TLS', state: 'RUNNING', staffId: source.staffId });
        expect(await sqlStateOf(() => insertReadiness(restoredMigrator, checkRun2, { connection_id: otherConn.id }))).toBe('23503');
        const liveRun2 = await seedLiveRun(restoredMigrator, version, evidenceId, source.staffId, { state: 'RUNNING' });
        expect(await sqlStateOf(() => insertLiveAcceptance(restoredMigrator, liveRun2, source.staffId, { connection_id: otherConn.id }))).toBe('23503');
        expect(await sqlStateOf(() => restoredMigrator.query(
          `INSERT INTO foundation.channel_capability_evidence
             (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref, source_checksum,
              status, effective_from, valid_until, reviewer_staff_id, reason, supersedes_id)
           SELECT $1, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
                  source_checksum, 'REVOKED', effective_from, valid_until, $2, 'dangling revoke', $3
             FROM foundation.channel_capability_evidence WHERE id = $4`,
          [randomUUID(), source.staffId, randomUUID(), serviceEvidenceId],
        ))).toBe('23503');
        expect(await sqlStateOf(() => restoredMigrator.query(
          `INSERT INTO foundation.channel_live_acceptances
             (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
              capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id, revokes_id, revoke_reason)
           SELECT $1, run_id, connection_id, environment, 'REVOKED', configuration_revision, credential_key_version, protocol_ref,
                  capability_evidence_id, 'synthetic:dangling-revoke', $2, completed_at, valid_until, $3, $4, 'MANUAL'
             FROM foundation.channel_live_acceptances WHERE id = $5`,
          [randomUUID(), hex64('dangling-rev-live'), source.staffId, randomUUID(), liveAccId],
        ))).toBe('23503');

        // 4. has_table_privilege for public and fixlevelup_runtime is false across all 17 tables
        const privs = TABLE_PRIVILEGES.join(',');
        const { rows: aclRows } = await restoredMigrator.query<{
          table_name: string;
          public_has: boolean;
          runtime_has: boolean;
        }>(
          `SELECT t AS table_name,
                  has_table_privilege('public', 'foundation.' || t, $2) AS public_has,
                  has_table_privilege('fixlevelup_runtime', 'foundation.' || t, $2) AS runtime_has
             FROM unnest($1::text[]) AS t`,
          [SEVENTEEN_TABLES, privs],
        );
        expect(aclRows).toHaveLength(17);
        for (const row of aclRows) {
          expect(row.public_has, `${row.table_name} PUBLIC`).toBe(false);
          expect(row.runtime_has, `${row.table_name} fixlevelup_runtime`).toBe(false);
        }

        // 5. Reapply PostgreSQL 18.7 reviewed expression spellings (same runbook step
        //    as `restoreReviewedExpressions`), then verify probeP07Family and readP07Metadata match.
        await restoreP07ReviewedExpressions(db, restoredMigrator);
        expect(await probeP07Catalog(restoredRuntime)).toBe(true);
        expect(await probeP07Family(restoredRuntime, target.name)).toBe(true);
        expect(await readP07Metadata(restoredRuntime)).toEqual(sourceMeta);
      } finally {
        await target.dispose(async () => {
          await Promise.all([restoredRuntime.end(), restoredMigrator.end()]);
        });
      }
    } finally {
      await source.close();
    }
  }, 120_000);
});
