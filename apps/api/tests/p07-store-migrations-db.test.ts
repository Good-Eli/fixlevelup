/**
 * P07-STORE · migration 043 physical contract on an isolated database
 * (docs/P07-STORE-CONTRACT.md §6, §7.4).
 *
 * The five tables, their 3VL-safe CHECKs, the gapless sequence guards, the append-only
 * triggers (row AND statement, because a row trigger never sees TRUNCATE), the
 * `cloud.witness.*` catalogue rows restricted to SYSTEM ADMIN at GLOBAL, the generation-1
 * bootstrap seed and the strictly per-column runtime ACL with NO table-level privilege.
 */
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { CLOUD_WITNESS_CAPABILITIES, CLOUD_WITNESS_MODULE } from '../src/authz/capability.js';
import { LegacyReadinessProbes } from '../src/infrastructure/database/legacy-readiness.js';
import { P07_CLOUD_WITNESS_CATALOG_CODES, P07_EXPECTED_MIGRATION_COUNT, P07_HEAD,
  P07_MIGRATIONS, P07_PROFILE_PINS, P07_TABLES, probeP07Family, readP07Metadata }
  from '../src/infrastructure/database/p07-profile-catalog.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

/** The five tables migration 043 creates. */
const TABLES = [
  'cloud_witness_profile_revisions', 'cloud_witness_generations', 'cloud_witness_probes',
  'cloud_witness_state', 'cloud_witness_command_results',
] as const;
const SEED_REVISION = '00000000-0000-4000-8000-000000000431';
/** The reviewed 043 migration directory, which is what the profile registry must pin. */
const MIGRATION_043 = '20261207000100_p07_cloud_event_witness';
/** The chain stop that leaves the schema at migration 035 (before the whole 038..044 range). */
const STOP_AT_035 = '20261204000100_p07_history_groups';

p07DatabaseIntegration('P07-STORE migration 043', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); }, 60_000);
  afterAll(async () => { await fixture.close(); });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixture.runtime.connect();
    try { return await run(client); } finally { client.release(); }
  }

  it('creates the five append-only tables and pins them in the profile table list', () => {
    for (const table of TABLES) { expect(P07_TABLES).toContain(table); }
    expect(P07_CLOUD_WITNESS_CATALOG_CODES).toEqual(['cloud.witness.read', 'cloud.witness.manage']);
    expect([...CLOUD_WITNESS_CAPABILITIES]).toEqual([...P07_CLOUD_WITNESS_CATALOG_CODES]);
    expect(CLOUD_WITNESS_MODULE).toBe('cloud_witness');
  });

  it('pins the 043 migration, the derived count and the physical profile pins', async () => {
    // The registry is the oracle of "the chain head implies this schema": 043 must be a
    // member, the head must be its successor and the count must be DERIVED, not written
    // twice. 043 alone made the count 43; this tree continues to 044, so the honest value
    // for the current chain is 44 — the derivation is what the test pins, not a literal.
    expect(P07_MIGRATIONS).toContain(MIGRATION_043);
    expect(P07_MIGRATIONS.at(-1)).toBe(P07_HEAD);
    expect(P07_EXPECTED_MIGRATION_COUNT).toBe(24 + P07_MIGRATIONS.length);
    expect(P07_EXPECTED_MIGRATION_COUNT).toBe(44);
    // 043 immediately precedes the head, so the slice owns exactly one migration between
    // the P07-06 head (042) and `P07_HEAD`.
    expect(P07_MIGRATIONS.indexOf(MIGRATION_043) + 1).toBe(P07_MIGRATIONS.length - 1);
    const measured = await asRuntime((client) => readP07Metadata(client));
    expect(measured).toEqual({ compatible: true, ...P07_PROFILE_PINS });
    expect(P07_PROFILE_PINS.metadata).toMatch(/^[0-9a-f]{64}$/);
    expect(P07_PROFILE_PINS.enforcement).toMatch(/^[0-9a-f]{64}$/);
    // The composed family probe — not only the P07 delta — must admit this schema.
    expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
  });

  it('seeds generation 1 with the placeholder revision and a single active state row', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const { rows: [revision] } = await operator.query<{
        id: string; profile_code: string; revision: string; bucket: string; secret_ref: string;
        configuration_digest: string; created_by: string | null;
      }>(`SELECT id, profile_code, revision::text AS revision, bucket, secret_ref, configuration_digest, created_by
            FROM foundation.cloud_witness_profile_revisions WHERE id = $1`, [SEED_REVISION]);
      expect(revision).toEqual({ id: SEED_REVISION, profile_code: 'YANDEX_CLOUD', revision: '1',
        bucket: 'unconfigured-bootstrap-placeholder', secret_ref: 'env:cw_bootstrap_unconfigured',
        configuration_digest: '0'.repeat(64), created_by: null });
      const { rows: [generation] } = await operator.query<{ generation: string; profile_revision_id: string;
        activated_by: string | null }>(
        `SELECT generation::text AS generation, profile_revision_id, activated_by
           FROM foundation.cloud_witness_generations`);
      expect(generation).toEqual({ generation: '1', profile_revision_id: SEED_REVISION, activated_by: null });
      const { rows: state } = await operator.query<{ singleton: boolean; active_generation: string;
        row_version: string; updated_by: string | null }>(
        `SELECT singleton, active_generation::text AS active_generation, row_version::text AS row_version, updated_by
           FROM foundation.cloud_witness_state`);
      expect(state).toHaveLength(1);
      expect(state[0]).toEqual({ singleton: true, active_generation: '1', row_version: '1', updated_by: null });
    } finally { operator.release(); }
  });

  it('seeds the cloud.witness.* catalogue rows only on SYSTEM ADMIN at GLOBAL', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const { rows: permissions } = await operator.query<{ code: string; module: string; protected: boolean;
        active: boolean }>(
        `SELECT code, module, protected, active FROM foundation.permissions
          WHERE code LIKE 'cloud.witness.%' ORDER BY code`);
      expect(permissions).toEqual([
        { code: 'cloud.witness.manage', module: 'cloud_witness', protected: false, active: true },
        { code: 'cloud.witness.read', module: 'cloud_witness', protected: false, active: true },
      ]);
      const { rows: grants } = await operator.query<{ code: string; scope_type: string; role_type: string;
        role_code: string }>(
        `SELECT p.code, rp.scope_type, r.role_type, r.code AS role_code
           FROM foundation.role_permissions rp
           JOIN foundation.permissions p ON p.code = rp.permission_code
           JOIN foundation.roles r ON r.id = rp.role_id
          WHERE p.code LIKE 'cloud.witness.%' ORDER BY p.code`);
      expect(grants).toEqual([
        { code: 'cloud.witness.manage', scope_type: 'GLOBAL', role_type: 'SYSTEM', role_code: 'ADMIN' },
        { code: 'cloud.witness.read', scope_type: 'GLOBAL', role_type: 'SYSTEM', role_code: 'ADMIN' },
      ]);
    } finally { operator.release(); }
  });

  it('refuses a cloud.witness.* grant on a non-ADMIN role, at a non-GLOBAL scope, or as a key rewrite', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const { rows: [manager] } = await operator.query<{ id: string }>(
        `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'MANAGER'`);
      const { rows: [admin] } = await operator.query<{ id: string }>(
        `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'ADMIN'`);
      if (!manager || !admin) { throw new Error('Missing seeded system roles'); }
      // A manager may never hold the code.
      await expect(operator.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         VALUES ($1, 'cloud.witness.read', 'GLOBAL', true)`, [manager.id]))
        .rejects.toMatchObject({ code: '23514' });
      // The ADMIN role may not hold it at any scope other than GLOBAL (the base CHECK also refuses).
      await expect(operator.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         VALUES ($1, 'cloud.witness.manage', 'CITY', true)`, [admin.id]))
        .rejects.toMatchObject({ code: '23514' });
      // The key fields of an existing cloud.witness.* grant are immutable.
      await expect(operator.query(
        `UPDATE foundation.role_permissions SET permission_code = 'cloud.witness.manage'
          WHERE role_id = $1 AND permission_code = 'cloud.witness.read'`, [admin.id]))
        .rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('enforces the gapless revision and generation sequences', async () => {
    const operator = await fixture.migrator.connect();
    try {
      // A second YANDEX_CLOUD revision must be exactly 2.
      await expect(operator.query(
        `INSERT INTO foundation.cloud_witness_profile_revisions
           (id, profile_code, revision, endpoint, region, bucket, key_prefix, secret_ref,
            configuration_digest, reason, created_by)
         VALUES (gen_random_uuid(), 'YANDEX_CLOUD', 3, 'https://storage.yandexcloud.net', 'ru-central1',
           'fixlevelup-witness', 'witness', 'env:cw_yc_main', repeat('a', 64), 'gap', $1)`,
        [fixture.staffId])).rejects.toMatchObject({ code: '23514' });
      // Generation 3 may not be activated before 2.
      await expect(operator.query(
        `INSERT INTO foundation.cloud_witness_generations (generation, profile_revision_id, activated_by, reason)
         VALUES (3, $1, $2, 'gap')`, [SEED_REVISION, fixture.staffId]))
        .rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('refuses every UPDATE/DELETE/TRUNCATE on the append-only tables', async () => {
    const operator = await fixture.migrator.connect();
    try {
      // A row trigger only fires for real rows, so the DELETE/UPDATE proof needs one. The
      // probe row is the one table a legitimate write can reach, and it is insertable.
      await operator.query(
        `INSERT INTO foundation.cloud_witness_probes
           (id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
         VALUES (gen_random_uuid(), $1, repeat('0', 64), 'FAIL', 'CONNECT_FAILED', $2,
           clock_timestamp(), NULL)`, [SEED_REVISION, fixture.staffId]);
      for (const table of TABLES) {
        // CASCADE reaches the statement trigger instead of stopping at the FK refusal: the
        // TRUNCATE ban must be its own guard (D66), not an accident of a foreign key.
        await expect(operator.query(`TRUNCATE foundation.${table} CASCADE`))
          .rejects.toMatchObject({ code: '23514' });
      }
      await expect(operator.query(
        `DELETE FROM foundation.cloud_witness_probes WHERE profile_revision_id = $1`, [SEED_REVISION]))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_probes SET reason_code = 'TIMEOUT' WHERE profile_revision_id = $1`,
        [SEED_REVISION])).rejects.toMatchObject({ code: '23514' });
      // `cloud_witness_state` additionally refuses an UPDATE that skips a version.
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_state SET row_version = 5`)).rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_profile_revisions SET bucket = 'other' WHERE id = $1`, [SEED_REVISION]))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_generations SET reason = 'other' WHERE generation = 1`))
        .rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('refuses a probe whose status, validity window or reason code violates the 3VL CHECKs', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const digest = '0'.repeat(64);
      const insert = `INSERT INTO foundation.cloud_witness_probes
          (id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)`;
      // PASS must carry a future valid_until inside the 30-day window: null is refused,
      // and so is a window LONGER than 30 days (exactly 30 is the boundary and is allowed).
      await expect(operator.query(insert, [SEED_REVISION, digest, 'PASS', null, fixture.staffId,
        '2026-12-01T00:00:00Z', null])).rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(insert, [SEED_REVISION, digest, 'PASS', null, fixture.staffId,
        '2026-12-01T00:00:00Z', '2027-01-15T00:00:00Z'])).rejects.toMatchObject({ code: '23514' });
      // A PASS with a reason code is refused: the code is the FAIL-only field.
      await expect(operator.query(insert, [SEED_REVISION, digest, 'PASS', 'TIMEOUT', fixture.staffId,
        '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'])).rejects.toMatchObject({ code: '23514' });
      // FAIL must carry a reason code and no valid_until.
      await expect(operator.query(insert, [SEED_REVISION, digest, 'FAIL', null, fixture.staffId,
        '2026-12-01T00:00:00Z', null])).rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(insert, [SEED_REVISION, digest, 'FAIL', 'lowercase', fixture.staffId,
        '2026-12-01T00:00:00Z', null])).rejects.toMatchObject({ code: '23514' });
      // An unknown status is refused outright.
      await expect(operator.query(insert, [SEED_REVISION, digest, 'MAYBE', null, fixture.staffId,
        '2026-12-01T00:00:00Z', null])).rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('refuses a command journal row with an unknown command, a malformed digest or a non-object outcome', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const insert = `INSERT INTO foundation.cloud_witness_command_results
          (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
        VALUES ($1, $2, gen_random_uuid(), 'YANDEX_CLOUD', $3, $4::jsonb)`;
      await expect(operator.query(insert, [fixture.staffId, 'UNKNOWN_COMMAND', 'a'.repeat(64), '{}']))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(insert, [fixture.staffId, 'REGISTER_CLOUD_WITNESS_PROFILE', 'short', '{}']))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(insert, [fixture.staffId, 'REGISTER_CLOUD_WITNESS_PROFILE',
        'a'.repeat(64), '[]'])).rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('holds column grants only: no table-level privilege for the runtime', async () => {
    const operator = await fixture.migrator.connect();
    try {
      for (const table of TABLES) {
        const { rows: [row] } = await operator.query<{ elevated: boolean }>(
          `SELECT has_table_privilege('fixlevelup_runtime', $1, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
             AS elevated`, [`foundation.${table}`]);
        expect(row?.elevated).toBe(false);
      }
      // The runtime may read the state and advance it, but may never INSERT it.
      await asRuntime(async (client) => {
        const { rows: [row] } = await client.query<{ can_insert: boolean; can_update: boolean }>(
          `SELECT has_column_privilege('fixlevelup_runtime', 'foundation.cloud_witness_state', 'singleton', 'INSERT')
             AS can_insert,
             has_column_privilege('fixlevelup_runtime', 'foundation.cloud_witness_state', 'row_version', 'UPDATE')
             AS can_update`);
        expect(row).toEqual({ can_insert: false, can_update: true });
      });
      // A direct INSERT as the runtime is refused by the guard trigger (42501).
      await asRuntime(async (client) => {
        await expect(client.query(
          `INSERT INTO foundation.cloud_witness_state (singleton, active_profile_revision_id, active_generation)
           VALUES (false, $1, 1)`, [SEED_REVISION])).rejects.toMatchObject({ code: '42501' });
      });
    } finally { operator.release(); }
  });

  it('lets the runtime read the profile revisions but never the S3 secret in the clear', async () => {
    await asRuntime(async (client) => {
      const { rows } = await client.query<{ secret_ref: string; configuration_digest: string }>(
        `SELECT secret_ref, configuration_digest FROM foundation.cloud_witness_profile_revisions`);
      expect(rows).toHaveLength(1);
      // The stored value is an external REFERENCE, never a key.
      expect(rows[0]?.secret_ref).toBe('env:cw_bootstrap_unconfigured');
      expect(rows[0]?.configuration_digest).toBe('0'.repeat(64));
      // The runtime may not write a revision's secret-bearing columns.
      await expect(client.query(
        `UPDATE foundation.cloud_witness_profile_revisions SET secret_ref = 'env:other' WHERE id = $1`,
        [SEED_REVISION])).rejects.toMatchObject({ code: '42501' });
    });
  });

  /**
   * §7.1: the historical `P07_035_CATALOG_PIN` branch (`p07_04_only`) is admitted ONLY while
   * EVERY `038..044` artifact is absent. A PARTIALLY applied `043` must never pass through
   * that branch — it predates `043` entirely — which is why the predicate enumerates the
   * whole object set from the same registries instead of probing a couple of sentinels.
   */
  it('refuses the historical p07_04_only branch as soon as one 043 artifact exists', async () => {
    const capped = await startP07Database({ stopBefore: STOP_AT_035 });
    const readiness = (client: PoolClient): Promise<boolean> =>
      new LegacyReadinessProbes(client, capped.database, true, 'fixlevelup_runtime', 'P07')
        .catalogManagementReady();
    try {
      // A complete 035 schema carries no `038..044` artifact: the historical branch admits it.
      expect(await capped.asRuntime(readiness)).toBe(true);
      // ONE `043` table is enough for the refusal: the guard is not a sentinel pair.
      await capped.migrator.query('CREATE TABLE foundation.cloud_witness_state (singleton boolean)');
      expect(await capped.asRuntime(readiness)).toBe(false);
      // ONE `043` function is refused the same way, so the predicate really covers both
      // registries and not only the table list.
      await capped.migrator.query(`CREATE FUNCTION foundation.cloud_witness_immutable() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
      expect(await capped.asRuntime(readiness)).toBe(false);
      // Removing both artifacts restores the answer, so the refusal above was caused by the
      // partial `043` and not by an unrelated drift the fixture already had.
      await capped.migrator.query('DROP FUNCTION foundation.cloud_witness_immutable()');
      await capped.migrator.query('DROP TABLE foundation.cloud_witness_state');
      expect(await capped.asRuntime(readiness)).toBe(true);
    } finally { await capped.close(); }
  }, 180_000);
});
