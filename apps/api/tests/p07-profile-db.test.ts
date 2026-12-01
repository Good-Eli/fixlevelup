/**
 * P07-01a · the physical profile `P07` (core §12, 01-CONTRACT §1.1).
 *
 * The profile is the only thing that admits a P07 database, so it must be provable
 * in both directions: it says `true` on the exact chain and `false` on any drift.
 * A pin that is never exercised is a pin that silently rots.
 */
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  p07HistoryHeadMatches, P07_EXPECTED_MIGRATION_COUNT, probeP07Catalog, probeP07Family, readP07Metadata,
  P07_HEAD, P07_MIGRATIONS, P07_P05_DELTA, P07_PROFILE_PINS, P07_TABLES,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { verifyP07OperatorProfile, verifyPhysicalProfile } from '../src/infrastructure/admission/physical-profile.js';
import { PROOF_PROFILES } from '../src/infrastructure/admission/proof.js';
import { decideLaunch } from '../src/infrastructure/admission/launcher.js';
import type { ExpectedChild } from '../src/infrastructure/admission/launcher.js';
import { launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import { readRegistryState } from '../src/infrastructure/admission/registry.js';
import { witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { probeAttachmentInterlock } from '../src/files/file-lifecycle/authorization.js';
import { issueVerifiedLaunch, openVerifiedControl, verifiedControlConfig } from './admission-fixture.js';
import { fixtureCredentials, syntheticLabMode } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07 physical profile', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  /** One runtime-role client, the identity the production verifier runs as. */
  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixture.runtime.connect();
    try { return await run(client); } finally { client.release(); }
  }

  it('admits the exact chain head', async () => {
    // The history question belongs to the migrator connection: the runtime has no
    // privilege on `_prisma_migrations`, and that refusal is part of the contract.
    expect(await p07HistoryHeadMatches(fixture.migrator)).toBe(true);
    expect(P07_HEAD).toBe('20261202000200_p07_link_confirmations_number_change');
    // The expected count is derived from the chain list, not written twice.
    expect(P07_EXPECTED_MIGRATION_COUNT).toBe(24 + P07_MIGRATIONS.length);
    // The physical question is answered on the runtime connection.
    expect(await asRuntime((client) => probeP07Catalog(client))).toBe(true);
    // ...and the runtime really cannot read the history.
    await expect(fixture.runtime.query('SELECT count(*) FROM foundation._prisma_migrations'))
      .rejects.toMatchObject({ code: '42501' });
    const operator = await fixture.migrator.connect();
    try {
      const { rows: [target] } = await operator.query<{ database: string; databaseOid: number }>(`SELECT
        datname AS database, oid AS "databaseOid" FROM pg_catalog.pg_database WHERE datname=current_database()`);
      if (!target) { throw new Error('Missing fixture database'); }
      expect(await verifyP07OperatorProfile(operator, target)).toBe(true);
      expect(await verifyP07OperatorProfile(operator, { ...target, databaseOid: 0 })).toBe(false);
      expect(await asRuntime((client) => verifyP07OperatorProfile(client, target))).toBe(false);
    } finally { operator.release(); }
  });

  it('refuses malformed journal rows even while the exact physical profile stays intact', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const faults = [
        "checksum=repeat('0',64)",
        "migration_name='20261201000000_unreviewed'",
        'finished_at=NULL',
        "finished_at='infinity'",
        'rolled_back_at=finished_at',
        'applied_steps_count=0',
        "logs='synthetic migration diagnostic'",
      ];
      for (const fault of faults) {
        await operator.query('BEGIN');
        try {
          await operator.query(`UPDATE foundation._prisma_migrations SET ${fault} WHERE migration_name=$1`,
            [P07_MIGRATIONS[0]]);
          expect(await p07HistoryHeadMatches(operator), fault).toBe(false);
        } finally { await operator.query('ROLLBACK'); }
      }
      expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
      expect(await p07HistoryHeadMatches(operator)).toBe(true);
    } finally { operator.release(); }
  });

  it.runIf(syntheticLabMode())('rechecks the journal after proof issuance and before registry consumption', async () => {
    const isolated = await startP07Database();
    try {
      const { migrator, runtime } = fixtureCredentials();
      const address = { host: '127.0.0.1', port: 55432, database: isolated.database } as const;
      const runtimeTarget = { ...address, user: 'fixlevelup_runtime', password: runtime } as const;
      const handle = await issueVerifiedLaunch(isolated.migrator, runtimeTarget, { profile: 'P07' });
      try {
        const { binding, proofDigest } = handle.admission;
        const { issuerGeneration, launchNonce, instanceId, channelId } = binding.expected;
        const expected: ExpectedChild = {
          issuerGeneration, launchNonce, instanceId, channelId, proofDigest, consumerKind: 'TEST', profile: 'P07',
          database: binding.database, databaseOid: binding.databaseOid,
          role: binding.role, witnessHolderPid: binding.witnessHolderPid,
        };
        const control = verifiedControlConfig(address.database);
        const registry = await openVerifiedControl(control);
        try {
          expect((await readRegistryState(registry, issuerGeneration, launchNonce))?.state).toBe('ISSUED');
          await isolated.migrator.query("UPDATE foundation._prisma_migrations SET checksum=repeat('0',64) WHERE migration_name=$1",
            [P07_MIGRATIONS[0]]);
          expect(await isolated.asRuntime((client) => probeP07Family(client, isolated.database))).toBe(true);
          const handshake = { ...launchBindingOf({ ...expected, pid: process.pid }), type: 'p05/launch/handshake' };
          const result = await decideLaunch({
            app: { ...address, user: 'fixlevelup_migrator', password: migrator },
            control, witnessKeyOf: witnessKeyForInstance, ackTimeoutMs: 1000,
          }, expected, handshake, process.pid, {
            live: () => true,
            send: () => Promise.reject(new Error('Rejected proof reached approval')),
            ack: Promise.resolve(undefined),
            receipt: Promise.resolve(undefined),
          });
          expect(result).toEqual({ approved: false, reason: 'PROFILE' });
          expect((await readRegistryState(registry, issuerGeneration, launchNonce))?.state).toBe('ISSUED');
        } finally { await registry.end(); }
      } finally { await handle.release(); }
    } finally { await isolated.close(); }
  });

  it('keeps the pins equal to a fresh measurement, not to a stale constant', async () => {
    const measured = await asRuntime((client) => readP07Metadata(client));
    expect(measured).toEqual({ compatible: true, ...P07_PROFILE_PINS });
    expect(P07_PROFILE_PINS.metadata).toMatch(/^[0-9a-f]{64}$/);
    expect(P07_PROFILE_PINS.enforcement).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a schema whose guard body was replaced by a no-op', async () => {
    // Same signature, same owner, same grants — only the body differs. The
    // enforcement digest must move, otherwise a disabled guard would still be
    // "admitted".
    const before = await asRuntime((client) => readP07Metadata(client));
    await fixture.migrator.query(`CREATE OR REPLACE FUNCTION foundation.identity_activity_guard() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END $$`);
    try {
      const after = await asRuntime((client) => readP07Metadata(client));
      // Both digests move: the metadata digest already hashes the function body, and
      // the enforcement digest additionally covers the constraint/trigger graph, so
      // neither can be fooled by a same-signature replacement.
      expect(after.enforcement).not.toBe(before.enforcement);
      expect(after.metadata).not.toBe(before.metadata);
      expect(await asRuntime((client) => probeP07Catalog(client))).toBe(false);
    } finally {
      // Restore the reviewed body so later tests in this file see the real schema.
      await fixture.migrator.query(`CREATE OR REPLACE FUNCTION foundation.identity_activity_guard() RETURNS trigger
        LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Identity activity is monotone; it cannot be deleted' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.identity_id IS DISTINCT FROM OLD.identity_id THEN
            RAISE EXCEPTION 'Identity activity identity is stable' USING ERRCODE='23514';
        END IF;
        IF NEW.last_qualified_at < OLD.last_qualified_at THEN
            RAISE EXCEPTION 'Identity activity is monotone' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$`);
    }
    expect(await asRuntime((client) => probeP07Catalog(client))).toBe(true);
  });

  it('admits the previous P07 schema only after the requested migrations are applied', async () => {
    const capped = await startP07Database({ stopBefore: P07_HEAD });
    try {
      expect(await p07HistoryHeadMatches(capped.migrator)).toBe(false);
      expect(await capped.asRuntime((client) => probeP07Catalog(client))).toBe(false);
      // The cap stops before the HEAD of the chain, so the remainder is EXACTLY what the
      // chain declares after it — computed, never hand-listed.
      const tail = P07_MIGRATIONS.slice(P07_MIGRATIONS.indexOf(P07_HEAD));
      expect(await capped.continueChain()).toEqual([...tail]);
      expect(await p07HistoryHeadMatches(capped.migrator)).toBe(true);
      expect(await capped.asRuntime((client) => probeP07Catalog(client))).toBe(true);
    } finally { await capped.close(); }
  });

  it('admits P07 through the same verifier every other profile uses', async () => {
    // The one entry point: `verifyPhysicalProfile(..., 'P07')` must be reachable and
    // must refuse nothing else. A second hand-kept profile list is how a profile
    // becomes unreachable, so the list itself is asserted too.
    expect(PROOF_PROFILES).toContain('P07');
    expect(await asRuntime((client) =>
      verifyPhysicalProfile(client, { database: fixture.database }, 'P07'))).toBe(true);
    // The verifier and the readiness probes must answer through ONE composition, so
    // the composed probe is asserted directly as well.
    expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
    expect(await fixture.asRuntime(probeAttachmentInterlock)).toBe('S3');
    // The historical families keep their own answer on this schema: they are NOT
    // silently satisfied by a P07 database.
    expect(await asRuntime((client) =>
      verifyPhysicalProfile(client, { database: fixture.database }, 'S3'))).toBe(false);
  });

  it('refuses a schema whose 026 purpose CHECK was rolled back to its old text', async () => {
    // 026 dropped and re-created four CHECKs under the SAME names, adding
    // CROSS_CHANNEL_IDENTITY and the CHANNEL consent source. A rollback is therefore
    // invisible to a name-based check and invisible to the P05 substring needles
    // (they name only the values the old text already had) — only the exact
    // definition in the digest catches it.
    const before = await asRuntime((client) => readP07Metadata(client));
    const beforeFamily = await asRuntime((client) => probeP07Family(client, fixture.database));
    expect(beforeFamily).toBe(true);
    await fixture.migrator.query(`ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_source_check`);
    await fixture.migrator.query(`ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_source_check
      CHECK (source IN ('FORM'))`);
    try {
      const after = await asRuntime((client) => readP07Metadata(client));
      expect(after.metadata).not.toBe(before.metadata);
      expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(false);
    } finally {
      await fixture.migrator.query(`ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_source_check`);
      await fixture.migrator.query(`ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_source_check
        CHECK (source IN ('FORM','CHANNEL'))`);
    }
    expect(await asRuntime((client) => readP07Metadata(client))).toEqual(before);
    expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
  });

  it('covers the request aggregate, so P07 readiness is never weaker than S3', async () => {
    // The P07 migrations did not touch `foundation.requests`, and the P05 pins cannot
    // answer for it on a P07 schema. If the profile measured only the P07 delta, a
    // dropped aggregate guard would leave the database "ready" — strictly weaker than
    // the S3 answer it replaces. The guard body is replaced with a no-op here.
    expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
    const { rows: [original] } = await fixture.migrator.query<{ def: string }>(
      "SELECT pg_get_functiondef('foundation.request_aggregate_guard()'::regprocedure) AS def");
    if (!original) { throw new Error('Missing request_aggregate_guard'); }
    await fixture.migrator.query(`CREATE OR REPLACE FUNCTION foundation.request_aggregate_guard() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END $$`);
    try {
      // The readiness answer must fall: the request aggregate is part of "this is the
      // reviewed P07 database".
      expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(false);
      expect(await asRuntime((client) =>
        verifyPhysicalProfile(client, { database: fixture.database }, 'P07'))).toBe(false);
    } finally {
      await fixture.migrator.query(original.def);
    }
    expect(await asRuntime((client) => probeP07Family(client, fixture.database))).toBe(true);
  });

  it('pins the enforcement graph of the inherited request-file foreign keys', async () => {
    const isolated = await startP07Database();
    try {
      const before = await isolated.asRuntime(readP07Metadata);
      expect(before.enforcement).toBe(P07_PROFILE_PINS.enforcement);
      await isolated.migrator.query(`ALTER TABLE foundation.request_files
        ALTER CONSTRAINT request_files_intent_id_open_state_fkey NOT ENFORCED`);
      const after = await isolated.asRuntime(readP07Metadata);
      expect(after.enforcement).not.toBe(before.enforcement);
      expect(await isolated.asRuntime((client) => probeP07Family(client, isolated.database))).toBe(false);
      expect(await isolated.asRuntime(probeAttachmentInterlock)).toBe('DRIFTED');
    } finally { await isolated.close(); }
  });

  it('refuses a widened grant, a third-role column grant or an enabled RLS policy', async () => {
    // The P07 profile must not be weaker than the S3 one on the objects the chain is
    // built on. S3 rejects a table-wide runtime right on `foundation.requests`, a
    // column grant to a third role and an EXECUTE on a guard; if P07 measured only
    // the shape, each of those would still be admitted.
    //
    // Each drift gets its OWN database. A table-wide GRANT merges the existing
    // column grants into one table entry and a REVOKE removes that entry entirely,
    // so a revert does NOT restore the reviewed ACL — and the profile deliberately
    // treats "not the reviewed ACL" as drift. A revert would therefore leave the
    // database in a third state and prove nothing about the drift itself.
    const drifts = [
      { name: 'table-wide SELECT on requests',
        apply: 'GRANT SELECT ON foundation.requests TO fixlevelup_runtime' },
      { name: 'table-wide INSERT on requests',
        apply: 'GRANT INSERT ON foundation.requests TO fixlevelup_runtime' },
      { name: 'table-wide DELETE on request_events',
        apply: 'GRANT DELETE ON foundation.request_events TO fixlevelup_runtime' },
      { name: 'row level security on requests',
        apply: 'ALTER TABLE foundation.requests ENABLE ROW LEVEL SECURITY' },
      // A third role that could EXECUTE a guard, or read one column of the request
      // aggregate, is the same leak as a table grant: `relacl` does not show the
      // column ACL and `proacl` does not appear in any table ACL at all.
      { name: 'EXECUTE on the aggregate guard for the runtime',
        apply: 'GRANT EXECUTE ON FUNCTION foundation.request_aggregate_guard() TO fixlevelup_runtime' },
      { name: 'EXECUTE on a guard for PUBLIC',
        apply: 'GRANT EXECUTE ON FUNCTION foundation.channel_connections_guard() TO PUBLIC' },
      // The delta tables carry the channel consent owner and the reference fence, so
      // a third role's read there is a leak too.
      { name: 'column SELECT on reference_entry_versions for a third role',
        apply: 'GRANT SELECT(id) ON foundation.reference_entry_versions TO "%ROLE%"' },
      { name: 'column SELECT on consent_records for a third role',
        apply: 'GRANT SELECT(id) ON foundation.consent_records TO "%ROLE%"' },
      // A no-op replacement of an S1 guard, and a table-wide read on a table the
      // P07 migrations never touched, are both drifts S3 rejects. The core section
      // measures the SAME set as the P05 profiles, so they are rejected here too.
      { name: 'no-op request_history_payload_guard',
        apply: `CREATE OR REPLACE FUNCTION foundation.request_history_payload_guard() RETURNS trigger
          LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END $$` },
      { name: 'table-wide SELECT on customers',
        apply: 'GRANT SELECT ON foundation.customers TO fixlevelup_runtime' },
      // A DISABLED deferred trigger on a delta table is a capability change, not a
      // shape change: the incomplete effect chain would then commit. Only measuring
      // triggers by name would miss it, which is why every trigger is measured.
      { name: 'disabled request_effect_complete on request_events',
        apply: 'ALTER TABLE foundation.request_events DISABLE TRIGGER request_effect_complete' },
      // ...and a column grant on a delta table is an append-only violation that no
      // table-level flag shows.
      { name: 'runtime UPDATE(details) on request_events',
        apply: 'GRANT UPDATE(details) ON foundation.request_events TO fixlevelup_runtime' },
      // The public-number sequence is on the intake WRITE path: losing USAGE makes
      // every creation fail with 42501 while the schema still looks intact.
      { name: 'runtime loses USAGE on the public-number sequence',
        apply: 'REVOKE USAGE ON SEQUENCE foundation.request_public_numbers FROM fixlevelup_runtime' },
      // A row-security policy is inert until RLS is enabled, but the pair is the
      // reviewed state: a policy on a measured relation is drift.
      { name: 'extra row-security policy on request_sessions',
        apply: 'CREATE POLICY p07_drift_probe ON foundation.request_sessions USING (true)' },
      // A rewrite rule makes `INSERT ... RETURNING` fail with 0A000 — the intake write
      // path breaks while the schema still looks intact.
      { name: 'rewrite rule on requests',
        apply: 'CREATE RULE p07_drift_rule AS ON INSERT TO foundation.requests DO INSTEAD NOTHING' },
      // An inheritance child accepts rows into the aggregate without going through
      // `request_aggregate_complete`.
      { name: 'inheritance child of requests',
        apply: 'CREATE TABLE foundation.p07_drift_child () INHERITS (foundation.requests)' },
      // A sequence parameter change silently breaks the public-number series.
      { name: 'sequence CYCLE on the public-number sequence',
        apply: 'ALTER SEQUENCE foundation.request_public_numbers CYCLE' },
      // `formSessionReady()` falls back to the P07 family, so the form-session slice
      // must be measured too — otherwise a P07 database with a disabled form guard
      // would serve forms while reporting ready.
      { name: 'no-op form_browser_groups_guard',
        apply: `CREATE OR REPLACE FUNCTION foundation.form_browser_groups_guard() RETURNS trigger
          LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$ BEGIN RETURN NEW; END $$` },
      { name: 'dropped form_throttle_buckets',
        apply: 'DROP TABLE foundation.form_throttle_buckets' },
      { name: 'runtime SELECT(checksum) on the operator journal',
        apply: 'GRANT SELECT(checksum) ON foundation._prisma_migrations TO fixlevelup_runtime' },
      { name: 'runtime DELETE on the operator journal',
        apply: 'GRANT DELETE ON foundation._prisma_migrations TO fixlevelup_runtime' },
      // A deactivated permission code is not a physical drift, but the intake path
      // refuses on it, so it must not read as "ready".
      { name: 'deactivated requests.create permission',
        apply: "UPDATE foundation.permissions SET active=false WHERE code='requests.create'" },
    ] as const;
    // Both bootstrap contours already provision a third role. Each grant belongs
    // to the disposable database, so its teardown also removes the grant.
    const probeRole = syntheticLabMode() ? 'fixlevelup_lab_orchestrator' : 'fixlevelup_dev';
    for (const drift of drifts) {
      const statement = drift.apply.replaceAll('%ROLE%', probeRole);
      const isolated = await startP07Database();
      try {
        expect(await isolated.asRuntime((client) =>
          probeP07Family(client, isolated.database)), drift.name).toBe(true);
        await isolated.migrator.query(statement);
        expect(await isolated.asRuntime((client) =>
          probeP07Family(client, isolated.database)), drift.name).toBe(false);
        await expect(isolated.asRuntime((client) =>
          verifyPhysicalProfile(client, { database: isolated.database }, 'P07')), drift.name).resolves.toBe(false);
      } finally { await isolated.close(); }
    }
    // Twenty databases are provisioned and dropped inside this one case, so the
    // default per-test budget is not enough.
  }, 540_000);

  it('keeps the measured table lists disjoint, so no ACL fact is counted twice', () => {
    // `public_acl` and `other_acl` explode every list into the same `name` column.
    // An overlap emits a duplicate fact, and a duplicate changes the digest for a
    // reason that has nothing to do with the schema. request_events is the real
    // overlap here: it is both a delta table and part of the P05 chain.
    const measured = [...P07_TABLES, ...P07_P05_DELTA.tables, ...P07_P05_DELTA.coreTables];
    expect(measured.length).toBe(new Set(measured).size);
  });
});
