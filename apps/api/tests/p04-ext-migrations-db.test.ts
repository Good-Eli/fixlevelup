/**
 * P04-EXT · migration `046` physical contract on an isolated PostgreSQL database
 * (docs/P04-EXT-CONTRACT.md §1, §6).
 *
 * Covers:
 *  - Clean install `001..046` and upgrade `045 -> 046` with default backfill on existing rows
 *  - 3VL-safe CHECK constraint tests for all 9 new CHECKs on `catalog_item_versions`,
 *    `price_rule_versions`, and `pricing_policy_versions` (both rejections with SQLSTATE
 *    `23514` + exact constraint name and accepted boundary cases)
 *  - Per-column `INSERT` grants for `fixlevelup_runtime` on all 14 new columns with
 *    table-level `INSERT`/`UPDATE`/`DELETE` remaining `false` and table `SELECT` preserved
 *  - `pg_dump --format=custom` -> `pg_restore` round-trip proof (columns, defaults,
 *    validated CHECKs, column grants, and populated rows)
 */
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { p046Columns } from '../src/catalog/columns.js';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';
import {
  p07HistoryHeadMatches, P07_EXPECTED_MIGRATION_COUNT, P07_HEAD, P07_MIGRATIONS,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { p07FixtureMigrations } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database, startP07Upgrade } from './p07-fixture.js';
import type { P07Fixture, P07UpgradeFixture } from './p07-fixture.js';

const MIGRATION_046 = '20261210000100_p04_ext_warranty_markup_referral';
const CONTAINER = 'fixlevelup-dev-postgres';
const CONNECTION = { host: '127.0.0.1' as const, port: 55432 };
const DISPOSABLE = /^fixlevelup_configuration_test_[a-f0-9]{24}$/;
const REQUIRED_PG_MAJOR = 18;
const GEO_CFG_FENCE = 'SELECT pg_catalog.pg_advisory_xact_lock(734305,1)';
const TABLE_MUTATIONS = 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN';

const NEW_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ['catalog_item_versions', 'complexity_tier'],
  ['catalog_item_versions', 'warranty_mode'],
  ['catalog_item_versions', 'warranty_months'],
  ['price_rule_versions', 'showcase_button_enabled'],
  ['price_rule_versions', 'showcase_button_order'],
  ['pricing_policy_versions', 'warranty_min_months'],
  ['pricing_policy_versions', 'warranty_max_months'],
  ['pricing_policy_versions', 'max_master_markup_bps'],
  ['pricing_policy_versions', 'item_rounding_step_minor'],
  ['pricing_policy_versions', 'referral_enabled'],
  ['pricing_policy_versions', 'referral_reward_mode'],
  ['pricing_policy_versions', 'referral_friend_discount_minor'],
  ['pricing_policy_versions', 'referral_referrer_reward_minor'],
  ['pricing_policy_versions', 'referral_same_address_policy'],
];

const NEW_CHECKS: readonly (readonly [table: string, name: string])[] = [
  ['catalog_item_versions', 'catalog_item_versions_complexity_tier_check'],
  ['catalog_item_versions', 'catalog_item_versions_warranty_check'],
  ['price_rule_versions', 'price_rule_versions_showcase_button_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_warranty_corridor_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_master_markup_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_item_rounding_step_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_referral_mode_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_referral_amounts_check'],
  ['pricing_policy_versions', 'pricing_policy_versions_referral_address_policy_check'],
];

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
    throw new Error(`${command} ${args[0] ?? ''} failed with status ${String(result.status)}`
      + `: ${sanitizeDiagnostic(result.stderr)}`);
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
    const probe = spawnSync(`${candidate.bin}pg_dump`, ['--version'], {
      windowsHide: true, timeout: 20_000, env: { ...process.env, ...candidate.env },
    });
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
      PGAPPNAME: 'fixlevelup-p04-ext-migrations',
    };
    return {
      label: `local:${candidate.bin === '' ? 'PATH' : candidate.bin}pg_dump`,
      version,
      run: (tool, args, input) => captured(`${candidate.bin}${tool}`, ['--no-password', ...args], {
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024,
        env,
        ...(input === undefined ? {} : { input }),
      }),
    };
  }
  return undefined;
}

function dockerTransport(): ArchiveTransport | undefined {
  const probe = spawnSync('docker', ['exec', CONTAINER, 'pg_dump', '--version'], {
    windowsHide: true, timeout: 20_000,
  });
  if (probe.error !== undefined || probe.status !== 0) { return undefined; }
  const version = versionLine(probe.stdout);
  if (clientMajor(version) !== REQUIRED_PG_MAJOR) { return undefined; }
  const socket = ['--host=/var/run/postgresql', '--port=5432', '-U', 'fixlevelup_migrator', '--no-password'];
  return {
    label: `docker:${CONTAINER}`,
    version,
    run: (tool, args, input) => captured('docker', ['exec', '-i', CONTAINER, tool, ...socket, ...args], {
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
      ...(input === undefined ? {} : { input }),
    }),
  };
}

function archiveTransport(): ArchiveTransport | undefined {
  return localTransport() ?? dockerTransport();
}

async function expectCheckViolation(
  label: string,
  expectedConstraint: string,
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
    throw new Error(`Expected CHECK violation ${expectedConstraint} for ${label}, but query succeeded`);
  } catch (error) {
    const pgError = error as { code?: string; constraint?: string };
    expect(pgError.code, `${label} SQLSTATE`).toBe('23514');
    expect(pgError.constraint, `${label} constraint`).toBe(expectedConstraint);
  }
}

p07DatabaseIntegration('P04-EXT migration 046 physical contract', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  });

  async function seedCategory(client: PoolClient): Promise<string> {
    const categoryId = randomUUID();
    const versionId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
      VALUES ($1,'CATEGORY',$2)`, [categoryId, `p046-cat-${categoryId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
      VALUES ($1,$2,1,'Synthetic 046 category',$3)`, [versionId, categoryId, fixture.staffId]);
    await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
      [categoryId, versionId]);
    return categoryId;
  }

  async function seedItem(
    client: PoolClient,
    kind: 'WORK' | 'PART',
    categoryId: string | null,
  ): Promise<string> {
    const itemId = randomUUID();
    await client.query(`INSERT INTO foundation.catalog_items (id,kind,code,category_id,unit)
      VALUES ($1,$2,$3,$4,$5)`, [
      itemId, kind, `p046-item-${itemId.slice(0, 8)}`, categoryId, kind === 'WORK' ? 'visit' : 'piece',
    ]);
    return itemId;
  }

  async function seedActiveCity(client: PoolClient): Promise<{ cityId: string; cityVersionId: string }> {
    const cityId = randomUUID();
    const cityVersionId = randomUUID();
    await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
      [cityId, `p046-city-${cityId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.service_city_versions
      (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
      VALUES ($1,$2,1,'Synthetic 046 city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
    [cityVersionId, cityId, JSON.stringify(Array.from({ length: 7 }, () => [])), fixture.staffId]);
    await client.query(
      "UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
      [cityId, cityVersionId],
    );
    return { cityId, cityVersionId };
  }

  async function futureMs(client: PoolClient, offsetMs = 3_600_000): Promise<string> {
    const { rows } = await client.query<{ at: Date }>(
      `SELECT date_trunc('milliseconds', clock_timestamp()) + $1::integer * interval '1 millisecond' AS at`,
      [offsetMs],
    );
    const row = rows[0];
    if (row === undefined) { throw new Error('Missing DB clock'); }
    return row.at.toISOString();
  }

  it('pins 046 at P07_HEAD, creates all 14 columns & 9 validated CHECKs, and satisfies readiness', async () => {
    expect(P07_HEAD).toBe(MIGRATION_046);
    expect(P07_MIGRATIONS.at(-1)).toBe(P07_HEAD);
    expect(p07FixtureMigrations).toHaveLength(P07_EXPECTED_MIGRATION_COUNT);
    expect(p07FixtureMigrations.at(-1)).toBe(P07_HEAD);
    expect(await p07HistoryHeadMatches(fixture.migrator)).toBe(true);

    expect(await fixture.asRuntime((client) => p046Columns(client))).toEqual({
      itemWarranty: true, ruleShowcase: true, policyP04Ext: true,
    });

    const readiness = new LegacyReadinessProbes(fixture.runtime, fixture.database, true, 'fixlevelup_runtime', 'P07');
    expect(await readiness.catalogManagementReady()).toBe(true);
    const measured = await readiness.measureCatalogManagement();
    expect(measured?.compatible).toBe(true);
    expect(measured?.metadata).toMatch(/^[0-9a-f]{64}$/);

    const { rows: cols } = await fixture.migrator.query<{ table_name: string; column_name: string }>(`
      SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relnamespace = 'foundation'::regnamespace
         AND a.attnum > 0 AND NOT a.attisdropped
         AND (c.relname, a.attname) IN (
           ('catalog_item_versions','complexity_tier'),('catalog_item_versions','warranty_mode'),
           ('catalog_item_versions','warranty_months'),('price_rule_versions','showcase_button_enabled'),
           ('price_rule_versions','showcase_button_order'),('pricing_policy_versions','warranty_min_months'),
           ('pricing_policy_versions','warranty_max_months'),('pricing_policy_versions','max_master_markup_bps'),
           ('pricing_policy_versions','item_rounding_step_minor'),('pricing_policy_versions','referral_enabled'),
           ('pricing_policy_versions','referral_reward_mode'),('pricing_policy_versions','referral_friend_discount_minor'),
           ('pricing_policy_versions','referral_referrer_reward_minor'),
           ('pricing_policy_versions','referral_same_address_policy')
         )`);
    expect(cols).toHaveLength(NEW_COLUMNS.length);

    const { rows: checks } = await fixture.migrator.query<{ table_name: string; name: string; validated: boolean }>(`
      SELECT c.relname AS table_name, con.conname AS name, con.convalidated AS validated
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
       WHERE con.contype = 'c'
         AND c.relnamespace = 'foundation'::regnamespace
         AND c.relname = ANY($1::text[])`,
    [[...new Set(NEW_CHECKS.map(([table]) => table))]]);
    const checkMap = new Map(checks.map((row) => [`${row.table_name}.${row.name}`, row.validated]));
    for (const [table, name] of NEW_CHECKS) {
      expect(checkMap.get(`${table}.${name}`), `${table}.${name}`).toBe(true);
    }
  });

  it('enforces 3VL-safe CHECKs on catalog_item_versions (complexity_tier and warranty)', async () => {
    const { categoryId, workItemId, partItemId } = await fixture.basis(async (client) => {
      const cat = await seedCategory(client);
      const work = await seedItem(client, 'WORK', cat);
      const part = await seedItem(client, 'PART', cat);
      return { categoryId: cat, workItemId: work, partItemId: part };
    });

    const insertItemVersion = (
      itemId: string,
      kind: 'WORK' | 'PART',
      tier: string | null,
      warrantyMode: string,
      warrantyMonths: number | null,
    ): Promise<void> => fixture.basis(async (client) => {
      const versionId = randomUUID();
      await client.query(`INSERT INTO foundation.catalog_item_versions
        (id, item_id, kind, version, title, duration_minutes, technician_visible, public_visible,
         reviewed_by, complexity_tier, warranty_mode, warranty_months)
        VALUES ($1,$2,$3,1,'Synthetic item',$4,true,false,$5,$6,$7,$8)`,
      [versionId, itemId, kind, kind === 'WORK' ? 30 : null, fixture.staffId, tier, warrantyMode, warrantyMonths]);
      await client.query('UPDATE foundation.catalog_items SET current_version_id=$2 WHERE id=$1',
        [itemId, versionId]);
    });

    // catalog_item_versions_complexity_tier_check
    await expectCheckViolation('non-WORK with non-null complexity_tier', 'catalog_item_versions_complexity_tier_check',
      () => insertItemVersion(partItemId, 'PART', 'BASIC', 'NONE', null));
    await expectCheckViolation('WORK with invalid complexity_tier', 'catalog_item_versions_complexity_tier_check',
      () => insertItemVersion(workItemId, 'WORK', 'EXTREME', 'NONE', null));

    // catalog_item_versions_warranty_check
    await expectCheckViolation('3VL MONTHS + warranty_months IS NULL', 'catalog_item_versions_warranty_check',
      () => insertItemVersion(workItemId, 'WORK', null, 'MONTHS', null));
    await expectCheckViolation('NONE + non-null warranty_months', 'catalog_item_versions_warranty_check',
      () => insertItemVersion(workItemId, 'WORK', null, 'NONE', 6));
    await expectCheckViolation('non-WORK with MONTHS + 6', 'catalog_item_versions_warranty_check',
      () => insertItemVersion(partItemId, 'PART', null, 'MONTHS', 6));
    await expectCheckViolation('WORK + MONTHS + 0', 'catalog_item_versions_warranty_check',
      () => insertItemVersion(workItemId, 'WORK', null, 'MONTHS', 0));
    await expectCheckViolation('WORK + MONTHS + 61', 'catalog_item_versions_warranty_check',
      () => insertItemVersion(workItemId, 'WORK', null, 'MONTHS', 61));

    // Accepted WORK with MAJOR + MONTHS 12 (and boundary 1, 60) + PART with defaults
    await insertItemVersion(workItemId, 'WORK', 'MAJOR', 'MONTHS', 12);
    await insertItemVersion(partItemId, 'PART', null, 'NONE', null);
    for (const months of [1, 60]) {
      const wId = await fixture.basis((client) => seedItem(client, 'WORK', categoryId));
      await insertItemVersion(wId, 'WORK', 'BASIC', 'MONTHS', months);
    }
    const { rows: [saved] } = await fixture.migrator.query<{
      complexity_tier: string | null; warranty_mode: string; warranty_months: number | null;
    }>('SELECT complexity_tier, warranty_mode, warranty_months FROM foundation.catalog_item_versions WHERE item_id=$1',
    [workItemId]);
    expect(saved).toEqual({ complexity_tier: 'MAJOR', warranty_mode: 'MONTHS', warranty_months: 12 });
  }, 60_000);

  it('enforces 3VL-safe showcase button CHECK on price_rule_versions', async () => {
    const seedRule = async (kind: 'DISCOUNT' | 'EXPRESS'): Promise<{ ruleId: string; seriesId: string }> =>
      fixture.basis(async (client) => {
        const ruleId = randomUUID();
        const seriesId = randomUUID();
        await client.query('INSERT INTO foundation.price_rules (id,code,kind) VALUES ($1,$2,$3)',
          [ruleId, `p046-rule-${ruleId.slice(0, 8)}`, kind]);
        await client.query('INSERT INTO foundation.price_rule_series (id,city_id,rule_id) VALUES ($1,$2,$3)',
          [seriesId, fixture.cityId, ruleId]);
        return { ruleId, seriesId };
      });

    const discountRule = await seedRule('DISCOUNT');
    const expressRule = await seedRule('EXPRESS');

    const insertRuleVersion = (
      rule: { ruleId: string; seriesId: string },
      kind: 'DISCOUNT' | 'EXPRESS',
      enabled: boolean,
      order: number | null,
    ): Promise<void> => fixture.basis(async (client) => {
      const versionId = randomUUID();
      const validFrom = await futureMs(client);
      await client.query(`INSERT INTO foundation.price_rule_versions
        (id, series_id, city_id, city_version_id, version, source_ref, reviewed_by, valid_from,
         rule_id, kind, title, method, base, currency, fixed_minor, scope_count,
         showcase_button_enabled, showcase_button_order)
        VALUES ($1,$2,$3,$4,1,'review://synthetic/046',$5,$6,$7,$8,'Rule','FIXED','ORDER_BASE','RUB',100,0,$9,$10)`,
      [versionId, rule.seriesId, fixture.cityId, fixture.cityVersionId, fixture.staffId, validFrom,
        rule.ruleId, kind, enabled, order]);
      await client.query(`INSERT INTO foundation.price_rule_periods (version_id, series_id, city_id, valid_from)
        VALUES ($1,$2,$3,$4)`, [versionId, rule.seriesId, fixture.cityId, validFrom]);
    });

    await expectCheckViolation('3VL showcase=true + order IS NULL', 'price_rule_versions_showcase_button_check',
      () => insertRuleVersion(discountRule, 'DISCOUNT', true, null));
    await expectCheckViolation('showcase=false + order=1', 'price_rule_versions_showcase_button_check',
      () => insertRuleVersion(discountRule, 'DISCOUNT', false, 1));
    await expectCheckViolation('non-DISCOUNT + showcase=true + order=1', 'price_rule_versions_showcase_button_check',
      () => insertRuleVersion(expressRule, 'EXPRESS', true, 1));
    await expectCheckViolation('order=-1', 'price_rule_versions_showcase_button_check',
      () => insertRuleVersion(discountRule, 'DISCOUNT', true, -1));
    await expectCheckViolation('order=100', 'price_rule_versions_showcase_button_check',
      () => insertRuleVersion(discountRule, 'DISCOUNT', true, 100));

    // Accepted boundary values: DISCOUNT with 0, DISCOUNT with 99, EXPRESS with false/null
    await insertRuleVersion(await seedRule('DISCOUNT'), 'DISCOUNT', true, 0);
    await insertRuleVersion(await seedRule('DISCOUNT'), 'DISCOUNT', true, 99);
    await insertRuleVersion(expressRule, 'EXPRESS', false, null);
  }, 60_000);

  it('enforces all 6 3VL-safe CHECKs on pricing_policy_versions', async () => {
    interface PolicyExtFields {
      warrantyMin?: number | null;
      warrantyMax?: number | null;
      markupBps?: number;
      roundingStep?: string;
      referralEnabled?: boolean;
      rewardMode?: string;
      friendMinor?: string;
      referrerMinor?: string;
      addressPolicy?: string;
    }

    const insertPolicy = async (fields: PolicyExtFields = {}): Promise<string> => {
      const versionId = randomUUID();
      await fixture.basis(async (client) => {
        const { cityId, cityVersionId } = await seedActiveCity(client);
        const seriesId = randomUUID();
        const validFrom = await futureMs(client);
        await client.query('INSERT INTO foundation.pricing_policy_series (id,city_id) VALUES ($1,$2)',
          [seriesId, cityId]);
        await client.query(`INSERT INTO foundation.pricing_policy_versions
          (id, series_id, city_id, city_version_id, version, source_ref, reviewed_by, valid_from,
           currency, tax_display, rounding_mode, units, max_manual_delta_minor, priority_count, compatibility_count,
           warranty_min_months, warranty_max_months, max_master_markup_bps, item_rounding_step_minor,
           referral_enabled, referral_reward_mode, referral_friend_discount_minor,
           referral_referrer_reward_minor, referral_same_address_policy)
          VALUES ($1,$2,$3,$4,1,'review://synthetic/046',$5,$6,
           'RUB','Synthetic tax','HALF_UP','{"piece":2}'::jsonb,0,0,0,
           $7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          versionId, seriesId, cityId, cityVersionId, fixture.staffId, validFrom,
          fields.warrantyMin ?? null,
          fields.warrantyMax ?? null,
          fields.markupBps ?? 0,
          fields.roundingStep ?? '1',
          fields.referralEnabled ?? false,
          fields.rewardMode ?? 'BONUS_WALLET',
          fields.friendMinor ?? '0',
          fields.referrerMinor ?? '0',
          fields.addressPolicy ?? 'WALLET_FREE_CASHBACK_REVIEW',
        ]);
        await client.query(`INSERT INTO foundation.pricing_policy_periods
          (version_id, series_id, city_id, valid_from) VALUES ($1,$2,$3,$4)`,
        [versionId, seriesId, cityId, validFrom]);
      });
      return versionId;
    };

    // 1. pricing_policy_versions_warranty_corridor_check
    await expectCheckViolation('3VL min=6, max=NULL', 'pricing_policy_versions_warranty_corridor_check',
      () => insertPolicy({ warrantyMin: 6, warrantyMax: null }));
    await expectCheckViolation('3VL min=NULL, max=12', 'pricing_policy_versions_warranty_corridor_check',
      () => insertPolicy({ warrantyMin: null, warrantyMax: 12 }));
    await expectCheckViolation('min=12 > max=6', 'pricing_policy_versions_warranty_corridor_check',
      () => insertPolicy({ warrantyMin: 12, warrantyMax: 6 }));
    await expectCheckViolation('min=0 out of range', 'pricing_policy_versions_warranty_corridor_check',
      () => insertPolicy({ warrantyMin: 0, warrantyMax: 12 }));
    await expectCheckViolation('max=61 out of range', 'pricing_policy_versions_warranty_corridor_check',
      () => insertPolicy({ warrantyMin: 6, warrantyMax: 61 }));
    expect(await insertPolicy({ warrantyMin: 6, warrantyMax: 12 })).toBeTruthy();
    expect(await insertPolicy({ warrantyMin: null, warrantyMax: null })).toBeTruthy();

    // 2. pricing_policy_versions_master_markup_check
    await expectCheckViolation('markup=-1', 'pricing_policy_versions_master_markup_check',
      () => insertPolicy({ markupBps: -1 }));
    await expectCheckViolation('markup=10001', 'pricing_policy_versions_master_markup_check',
      () => insertPolicy({ markupBps: 10001 }));
    expect(await insertPolicy({ markupBps: 0 })).toBeTruthy();
    expect(await insertPolicy({ markupBps: 10000 })).toBeTruthy();

    // 3. pricing_policy_versions_item_rounding_step_check
    await expectCheckViolation('step=50', 'pricing_policy_versions_item_rounding_step_check',
      () => insertPolicy({ roundingStep: '50' }));
    await expectCheckViolation('step=200', 'pricing_policy_versions_item_rounding_step_check',
      () => insertPolicy({ roundingStep: '200' }));
    for (const step of ['1', '100', '500', '1000', '5000', '10000', '50000']) {
      expect(await insertPolicy({ roundingStep: step })).toBeTruthy();
    }

    // 4. pricing_policy_versions_referral_mode_check
    await expectCheckViolation('invalid referral_reward_mode', 'pricing_policy_versions_referral_mode_check',
      () => insertPolicy({ rewardMode: 'CRYPTO' }));
    expect(await insertPolicy({ rewardMode: 'BONUS_WALLET' })).toBeTruthy();
    expect(await insertPolicy({ rewardMode: 'CASHBACK_PAYOUT' })).toBeTruthy();

    // 5. pricing_policy_versions_referral_amounts_check
    await expectCheckViolation('negative friend discount', 'pricing_policy_versions_referral_amounts_check',
      () => insertPolicy({ friendMinor: '-1' }));
    await expectCheckViolation('negative referrer reward', 'pricing_policy_versions_referral_amounts_check',
      () => insertPolicy({ referrerMinor: '-1' }));
    await expectCheckViolation('referral_enabled=true with both 0', 'pricing_policy_versions_referral_amounts_check',
      () => insertPolicy({ referralEnabled: true, friendMinor: '0', referrerMinor: '0' }));
    expect(await insertPolicy({ referralEnabled: true, friendMinor: '100', referrerMinor: '0' })).toBeTruthy();
    expect(await insertPolicy({ referralEnabled: true, friendMinor: '0', referrerMinor: '100' })).toBeTruthy();

    // 6. pricing_policy_versions_referral_address_policy_check
    await expectCheckViolation('invalid same_address_policy', 'pricing_policy_versions_referral_address_policy_check',
      () => insertPolicy({ addressPolicy: 'DENY_ALL' }));
    for (const policy of ['WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH']) {
      expect(await insertPolicy({ addressPolicy: policy })).toBeTruthy();
    }
  }, 120_000);

  it('grants per-column INSERT to fixlevelup_runtime on all 14 columns without table INSERT/UPDATE/DELETE', async () => {
    for (const table of ['catalog_item_versions', 'price_rule_versions', 'pricing_policy_versions'] as const) {
      const { rows: [priv] } = await fixture.migrator.query<{
        can_select: boolean; elevated: boolean;
      }>(`SELECT
        has_table_privilege('fixlevelup_runtime', $1, 'SELECT') AS can_select,
        has_table_privilege('fixlevelup_runtime', $1, $2) AS elevated`,
      [`foundation.${table}`, TABLE_MUTATIONS]);
      expect(priv, `${table} table privileges`).toEqual({ can_select: true, elevated: false });
    }

    for (const [table, column] of NEW_COLUMNS) {
      const { rows: [grant] } = await fixture.migrator.query<{
        can_insert: boolean; can_update: boolean; column_select: number;
      }>(`SELECT
        has_column_privilege('fixlevelup_runtime', $1, $2, 'INSERT') AS can_insert,
        has_column_privilege('fixlevelup_runtime', $1, $2, 'UPDATE') AS can_update,
        (SELECT count(*)::int FROM aclexplode(a.attacl) x
          WHERE x.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'fixlevelup_runtime')
            AND x.privilege_type = 'SELECT') AS column_select
        FROM pg_attribute a
       WHERE a.attrelid = $1::regclass AND a.attname = $2 AND NOT a.attisdropped`,
      [`foundation.${table}`, column]);
      expect(grant, `${table}.${column}`).toEqual({
        can_insert: true, can_update: false, column_select: 0,
      });
    }
  });

  it('upgrades a populated 045 database to 046 and survives pg_dump --format=custom -> pg_restore', async () => {
    const transport = archiveTransport();
    if (transport === undefined) {
      throw new Error('No PostgreSQL 18 pg_dump/pg_restore is available: round-trip proof cannot run');
    }
    expect(clientMajor(transport.version)).toBe(REQUIRED_PG_MAJOR);

    const upgrade: P07UpgradeFixture = await startP07Upgrade(MIGRATION_046);
    try {
      expect(await p046Columns(upgrade.migrator)).toEqual({
        itemWarranty: false, ruleShowcase: false, policyP04Ext: false,
      });

      const staffId = (await bootstrapFirstAdmin(upgrade.migrator, {
        login: `p046-up-${randomUUID().slice(0, 8)}`,
        password: `Synthetic-P046-${randomUUID().slice(0, 8)}!`,
      })).staffId;

      const preSeeded = await (async () => {
        const client = await upgrade.migrator.connect();
        try {
          await client.query('BEGIN');
          await client.query(GEO_CFG_FENCE);
          const cityId = randomUUID();
          const cityVersionId = randomUUID();
          await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
            [cityId, `up046-city-${cityId.slice(0, 8)}`]);
          await client.query(`INSERT INTO foundation.service_city_versions
            (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
            VALUES ($1,$2,1,'Upgrade 046 city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
          [cityVersionId, cityId, JSON.stringify(Array.from({ length: 7 }, () => [])), staffId]);
          await client.query("UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
            [cityId, cityVersionId]);

          const categoryId = randomUUID();
          const categoryVersionId = randomUUID();
          await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
            VALUES ($1,'CATEGORY',$2)`, [categoryId, `up046-cat-${categoryId.slice(0, 8)}`]);
          await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
            VALUES ($1,$2,1,'Upgrade category',$3)`, [categoryVersionId, categoryId, staffId]);
          await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
            [categoryId, categoryVersionId]);

          const itemId = randomUUID();
          const itemVersionId = randomUUID();
          await client.query(`INSERT INTO foundation.catalog_items (id,kind,code,category_id,unit)
            VALUES ($1,'WORK',$2,$3,'visit')`, [itemId, `up046-work-${itemId.slice(0, 8)}`, categoryId]);
          await client.query(`INSERT INTO foundation.catalog_item_versions
            (id,item_id,kind,version,title,duration_minutes,technician_visible,public_visible,reviewed_by)
            VALUES ($1,$2,'WORK',1,'Pre-046 work',45,true,true,$3)`,
          [itemVersionId, itemId, staffId]);
          await client.query('UPDATE foundation.catalog_items SET current_version_id=$2 WHERE id=$1',
            [itemId, itemVersionId]);

          const validFrom = new Date(Math.ceil((Date.now() + 3_600_000) / 1000) * 1000).toISOString();
          const ruleId = randomUUID();
          const ruleSeriesId = randomUUID();
          const ruleVersionId = randomUUID();
          await client.query("INSERT INTO foundation.price_rules (id,code,kind) VALUES ($1,$2,'DISCOUNT')",
            [ruleId, `up046-disc-${ruleId.slice(0, 8)}`]);
          await client.query('INSERT INTO foundation.price_rule_series (id,city_id,rule_id) VALUES ($1,$2,$3)',
            [ruleSeriesId, cityId, ruleId]);
          await client.query(`INSERT INTO foundation.price_rule_versions
            (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,
             rule_id,kind,title,method,base,currency,fixed_minor,scope_count)
            VALUES ($1,$2,$3,$4,1,'review://synthetic/045',$5,$6,$7,'DISCOUNT','Pre-046 discount',
             'FIXED','ORDER_BASE','RUB',5000,0)`,
          [ruleVersionId, ruleSeriesId, cityId, cityVersionId, staffId, validFrom, ruleId]);
          await client.query(`INSERT INTO foundation.price_rule_periods (version_id,series_id,city_id,valid_from)
            VALUES ($1,$2,$3,$4)`, [ruleVersionId, ruleSeriesId, cityId, validFrom]);

          const policySeriesId = randomUUID();
          const policyVersionId = randomUUID();
          await client.query('INSERT INTO foundation.pricing_policy_series (id,city_id) VALUES ($1,$2)',
            [policySeriesId, cityId]);
          await client.query(`INSERT INTO foundation.pricing_policy_versions
            (id,series_id,city_id,city_version_id,version,source_ref,reviewed_by,valid_from,
             currency,tax_display,rounding_mode,units,max_manual_delta_minor,priority_count,compatibility_count,
             express_threshold_minutes)
            VALUES ($1,$2,$3,$4,1,'review://synthetic/045',$5,$6,'RUB','Synthetic tax','HALF_UP',
             '{"piece":2}'::jsonb,0,0,0,120)`,
          [policyVersionId, policySeriesId, cityId, cityVersionId, staffId, validFrom]);
          await client.query(`INSERT INTO foundation.pricing_policy_periods (version_id,series_id,city_id,valid_from)
            VALUES ($1,$2,$3,$4)`, [policyVersionId, policySeriesId, cityId, validFrom]);

          await client.query('COMMIT');
          return { cityId, cityVersionId, categoryId, itemId, itemVersionId, ruleId, ruleVersionId, policyVersionId };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      })();

      const applied = await upgrade.continueChain();
      expect(applied).toEqual([MIGRATION_046]);
      expect(await p046Columns(upgrade.migrator)).toEqual({
        itemWarranty: true, ruleShowcase: true, policyP04Ext: true,
      });

      const { rows: [backfilledItem] } = await upgrade.migrator.query<{
        complexity_tier: string | null; warranty_mode: string; warranty_months: number | null;
      }>('SELECT complexity_tier, warranty_mode, warranty_months FROM foundation.catalog_item_versions WHERE id=$1',
      [preSeeded.itemVersionId]);
      expect(backfilledItem).toEqual({ complexity_tier: null, warranty_mode: 'NONE', warranty_months: null });

      const { rows: [backfilledRule] } = await upgrade.migrator.query<{
        showcase_button_enabled: boolean; showcase_button_order: number | null;
      }>('SELECT showcase_button_enabled, showcase_button_order FROM foundation.price_rule_versions WHERE id=$1',
      [preSeeded.ruleVersionId]);
      expect(backfilledRule).toEqual({ showcase_button_enabled: false, showcase_button_order: null });

      const { rows: [backfilledPolicy] } = await upgrade.migrator.query<{
        warranty_min_months: number | null; warranty_max_months: number | null;
        max_master_markup_bps: number; item_rounding_step_minor: string;
        referral_enabled: boolean; referral_reward_mode: string;
        referral_friend_discount_minor: string; referral_referrer_reward_minor: string;
        referral_same_address_policy: string;
      }>(`SELECT warranty_min_months, warranty_max_months, max_master_markup_bps,
          item_rounding_step_minor::text AS item_rounding_step_minor, referral_enabled,
          referral_reward_mode, referral_friend_discount_minor::text AS referral_friend_discount_minor,
          referral_referrer_reward_minor::text AS referral_referrer_reward_minor,
          referral_same_address_policy
        FROM foundation.pricing_policy_versions WHERE id=$1`, [preSeeded.policyVersionId]);
      expect(backfilledPolicy).toEqual({
        warranty_min_months: null,
        warranty_max_months: null,
        max_master_markup_bps: 0,
        item_rounding_step_minor: '1',
        referral_enabled: false,
        referral_reward_mode: 'BONUS_WALLET',
        referral_friend_discount_minor: '0',
        referral_referrer_reward_minor: '0',
        referral_same_address_policy: 'WALLET_FREE_CASHBACK_REVIEW',
      });

      // Also write a post-046 item version with explicit non-default P04-EXT fields so the
      // pg_dump -> pg_restore archive carries both pre-046 defaults and post-046 values.
      const postItemVersionId = randomUUID();
      {
        const client = await upgrade.migrator.connect();
        try {
          await client.query('BEGIN');
          await client.query(GEO_CFG_FENCE);
          await client.query(`INSERT INTO foundation.catalog_item_versions
            (id, item_id, kind, version, title, duration_minutes, technician_visible, public_visible,
             reviewed_by, complexity_tier, warranty_mode, warranty_months)
            VALUES ($1,$2,'WORK',2,'Post-046 work',60,true,true,$3,'COMPLEX','MONTHS',12)`,
          [postItemVersionId, preSeeded.itemId, staffId]);
          await client.query('UPDATE foundation.catalog_items SET current_version_id=$2 WHERE id=$1',
            [preSeeded.itemId, postItemVersionId]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      }

      // Custom-format pg_dump -> pg_restore into a second fresh isolated database.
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
        transport.run('pg_restore', ['--no-owner', '--exit-on-error', `--dbname=${targetName}`], dump);

        restored = new Client({
          ...CONNECTION,
          user: 'fixlevelup_migrator',
          password: migratorPassword,
          database: targetName,
        });
        await restored.connect();

        expect(await p046Columns(restored)).toEqual({
          itemWarranty: true, ruleShowcase: true, policyP04Ext: true,
        });

        // Restored rows (pre-046 defaults + post-046 values) survived intact.
        const { rows: [restoredItem] } = await restored.query<{
          complexity_tier: string | null; warranty_mode: string; warranty_months: number | null;
        }>('SELECT complexity_tier, warranty_mode, warranty_months FROM foundation.catalog_item_versions WHERE id=$1',
        [postItemVersionId]);
        expect(restoredItem).toEqual({ complexity_tier: 'COMPLEX', warranty_mode: 'MONTHS', warranty_months: 12 });

        const { rows: [restoredPolicy] } = await restored.query<{
          max_master_markup_bps: number; item_rounding_step_minor: string; referral_same_address_policy: string;
        }>(`SELECT max_master_markup_bps, item_rounding_step_minor::text AS item_rounding_step_minor,
            referral_same_address_policy FROM foundation.pricing_policy_versions WHERE id=$1`,
        [preSeeded.policyVersionId]);
        expect(restoredPolicy).toEqual({
          max_master_markup_bps: 0,
          item_rounding_step_minor: '1',
          referral_same_address_policy: 'WALLET_FREE_CASHBACK_REVIEW',
        });

        // Restored per-column INSERT grants & no table-level mutation privilege.
        for (const [table, column] of NEW_COLUMNS) {
          const { rows: [grant] } = await restored.query<{ can_insert: boolean; elevated: boolean }>(`SELECT
            has_column_privilege('fixlevelup_runtime', $1, $2, 'INSERT') AS can_insert,
            has_table_privilege('fixlevelup_runtime', $1, $3) AS elevated`,
          [`foundation.${table}`, column, TABLE_MUTATIONS]);
          expect(grant, `restored ${table}.${column}`).toEqual({ can_insert: true, elevated: false });
        }

        // Restored CHECK constraints still fire on invalid rows.
        const restoredClient = restored;
        await expectCheckViolation('restored 3VL warranty CHECK', 'catalog_item_versions_warranty_check', () =>
          restoredClient.query(`INSERT INTO foundation.catalog_item_versions
            (id, item_id, kind, version, title, duration_minutes, technician_visible, public_visible,
             reviewed_by, warranty_mode, warranty_months)
            VALUES ($1,$2,'WORK',3,'Invalid',30,true,false,$3,'MONTHS',NULL)`,
          [randomUUID(), preSeeded.itemId, staffId]));
      } finally {
        await restored?.end().catch(() => undefined);
        await target.dispose();
      }
    } finally {
      await upgrade.close();
    }
  }, 240_000);
});
