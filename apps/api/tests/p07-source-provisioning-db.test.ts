/**
 * P07-01a · system provisioning of the three channel source labels (D70, §9.6).
 *
 * The labels are created by migration 029 itself: a manual provisioning step would
 * be required on every deployment, and without a label the first request from a bot
 * would fail with `CONFLICT`.
 *
 * Every claim here is proved on a database that ALREADY had a label before 029 ran,
 * or by executing the migration's own fill block again. Asserting on a fresh
 * database would pass even if the upgrade branch were missing, and re-reading a
 * counter that nothing wrote between the two reads proves nothing at all.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { activeReference } from '../src/requests/intake/basis.js';
import { channelSources, p07DatabaseIntegration, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const migrationRoot = resolve(import.meta.dirname, '../../../prisma/migrations');
const SOURCES_MIGRATION = '20261201000500_p07_channel_sources';

/**
 * The fill block of migration 029, extracted from the migration file itself and
 * executed as-is. Copying the SQL into the test would let the two drift apart; this
 * runs exactly what a repeated deployment runs.
 */
function channelSourceFillBlock(): string {
  const sql = readFileSync(resolve(migrationRoot, SOURCES_MIGRATION, 'migration.sql'), 'utf8');
  const start = sql.indexOf('DO $$');
  const end = sql.indexOf('END $$;', start);
  if (start < 0 || end < 0) { throw new Error('Migration 029 has no fill block'); }
  return sql.slice(start, end + 'END $$;'.length);
}

p07DatabaseIntegration('P07 channel source provisioning', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  it('publishes exactly one version of each label with the system source', async () => {
    const sources = await channelSources(fixture.migrator);
    expect(sources.map((source) => source.code)).toEqual(['CHANNEL_MAX', 'CHANNEL_TG', 'CHANNEL_VK']);
    for (const source of sources) {
      const versions = (await fixture.migrator.query<{
        version: number; label: string; source_ref: string; reviewed_by: string | null; is_current: boolean;
      }>(`SELECT v.version, v.label, v.source_ref, v.reviewed_by,
            v.id = e.current_version_id AS is_current
          FROM foundation.reference_entry_versions v
          JOIN foundation.reference_entries e ON e.id = v.entry_id
          WHERE e.id = $1 ORDER BY v.version`, [source.entryId])).rows;
      expect(versions, source.code).toHaveLength(1);
      expect(versions[0]).toMatchObject({
        version: 1, source_ref: 'system:p07-channel-source', reviewed_by: null, is_current: true,
      });
      expect(versions[0]?.label).toBe(source.code === 'CHANNEL_TG' ? 'Telegram'
        : source.code === 'CHANNEL_VK' ? 'VK' : 'MAX');
    }
  });

  it('makes every label resolvable by the real reviewed reference port', async () => {
    // The point is not "the row exists" but "intake step 13 succeeds": the port
    // resolves the entry, checks the type/scope and refuses a stale version.
    const sources = await channelSources(fixture.migrator);
    expect(sources).toHaveLength(3);
    await fixture.basis(async (client) => {
      for (const source of sources) {
        const resolved = await activeReference(client, 'REQUEST_SOURCE', source.entryId);
        expect(resolved.entryId, source.code).toBe(source.entryId);
        expect(resolved.versionId, source.code).toBe(source.versionId);
        expect(resolved.validUntil === null || Date.parse(resolved.validUntil) > Date.now(), source.code).toBe(true);
      }
    });
  });

  it('refuses a system-provisioned version outside the migrator role', async () => {
    const source = (await channelSources(fixture.migrator))[0];
    if (!source) { throw new Error('Missing source label'); }
    // The write goes through the basis fence: the reference book has a separate
    // fence trigger that would otherwise refuse first, and the test would pass for
    // the wrong reason. With the fence taken, the ONLY remaining reason to refuse
    // is the system guard.
    expect(await sqlStateOf(() => fixture.basis(async (client) => {
      await client.query('SET LOCAL ROLE fixlevelup_runtime');
      await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',7,'Synthetic forged','2026-12-01T00:00:00.000Z','system:p07-forged',NULL)`,
      [randomUUID(), source.entryId]);
    }))).toBe('42501');
    // Positive control: the same shape written by the migrator is accepted, so the
    // refusal above really came from the role rule and not from the CHECK.
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',7,'Synthetic system','2026-12-01T00:00:00.000Z','system:p07-synthetic',NULL)`,
      [randomUUID(), source.entryId]);
    });
  });

  it('refuses a human edit without a reviewer', async () => {
    const source = (await channelSources(fixture.migrator))[0];
    if (!source) { throw new Error('Missing source label'); }
    // A reviewed revision still needs its reviewer: only `system:` rows are exempt.
    expect(await sqlStateOf(() => fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',8,'Synthetic unreviewed','2026-12-01T00:00:00.000Z','review://none',NULL)`,
      [randomUUID(), source.entryId]);
    }))).toBe('23514');
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.reference_entry_versions
        (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',8,'Synthetic reviewed','2026-12-01T00:00:00.000Z','review://synthetic',$3)`,
      [randomUUID(), source.entryId, fixture.staffId]);
    });
  });

  it('re-runs the migration fill block without adding versions', async () => {
    const snapshot = async () => (await fixture.migrator.query<{ data: unknown }>(`SELECT jsonb_agg(jsonb_build_array(
        e.code, e.id, e.row_version, v.id, v.version, v.label, v.source_ref, v.reviewed_by)
        ORDER BY e.code) AS data
      FROM foundation.reference_entries e
      JOIN foundation.reference_entry_versions v ON v.id = e.current_version_id
      WHERE e.type='REQUEST_SOURCE' AND e.code IN ('CHANNEL_TG','CHANNEL_VK','CHANNEL_MAX')`)).rows[0]?.data;
    const before = await snapshot();
    // The block itself is executed — not a counter read — and twice, so a
    // non-idempotent branch would create a second version the second time.
    for (const run of [1, 2]) {
      await fixture.basis(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(734305, 1)');
        await client.query(channelSourceFillBlock());
      });
      expect(await snapshot(), `run ${String(run)}`).toEqual(before);
    }
  });

  it('publishes the first version without replacing an existing empty label', async () => {
    const upgrade = await startP07Database({ stopBefore: SOURCES_MIGRATION });
    try {
      const foreignEntry = randomUUID();
      await upgrade.basis(async (client) => {
        await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
          VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,'CHANNEL_TG')`, [foreignEntry]);
      });
      const applied = await upgrade.continueChain();
      expect(applied).toContain(SOURCES_MIGRATION);
      const kept = (await upgrade.migrator.query<{ id: string; version_id: string; label: string }>(
        `SELECT e.id, e.current_version_id AS version_id, v.label
           FROM foundation.reference_entries e
           JOIN foundation.reference_entry_versions v ON v.id = e.current_version_id
          WHERE e.type='REQUEST_SOURCE' AND e.code='CHANNEL_TG'`)).rows[0];
      // The pre-existing id is kept, and exactly one version is published for it.
      expect(kept?.id).toBe(foreignEntry);
      expect(kept?.label).toBe('Telegram');
      const versions = (await upgrade.migrator.query<{ n: number }>(`SELECT count(*)::int AS n
        FROM foundation.reference_entry_versions WHERE entry_id=$1`, [foreignEntry])).rows[0]?.n;
      expect(versions).toBe(1);
      // The other two labels are still created by the same migration.
      const all = await channelSources(upgrade.migrator);
      expect(all.map((source) => source.code)).toEqual(['CHANNEL_MAX', 'CHANNEL_TG', 'CHANNEL_VK']);
      // And the upgraded label is usable by the reviewed port, not just present.
      await upgrade.basis(async (client) => {
        const resolved = await activeReference(client, 'REQUEST_SOURCE', foreignEntry);
        expect(resolved.entryId).toBe(foreignEntry);
        expect(resolved.version).toBe(1);
      });
    } finally {
      await upgrade.close();
    }
  });

  it('rolls back provisioning and reviewer DDL when a published label is not yet valid', async () => {
    const upgrade = await startP07Database({ stopBefore: SOURCES_MIGRATION });
    try {
      const entryId = randomUUID();
      const versionId = randomUUID();
      await upgrade.basis(async (client) => {
        await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
          VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,'CHANNEL_VK')`, [entryId]);
        await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,version,label,valid_from,source_ref,reviewed_by)
          VALUES ($1,$2,'REQUEST_SOURCE',1,'Future VK',clock_timestamp() + interval '1 day','review://future',$3)`,
        [versionId, entryId, upgrade.staffId]);
        await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1', [entryId, versionId]);
      });

      await expect(upgrade.continueChain()).rejects.toMatchObject({
        code: '23514', message: 'Channel source label CHANNEL_VK has an unusable published version',
      });
      expect(await channelSources(upgrade.migrator)).toEqual([{ code: 'CHANNEL_VK', entryId, versionId }]);
      const { rows } = await upgrade.migrator.query(`SELECT attnotnull FROM pg_catalog.pg_attribute
        WHERE attrelid='foundation.reference_entry_versions'::regclass AND attname='reviewed_by'`);
      expect(rows).toEqual([{ attnotnull: true }]);
    } finally { await upgrade.close(); }
  });
});
