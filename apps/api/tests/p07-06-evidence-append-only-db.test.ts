/**
 * P07-06a · append-only evidence and version tables (docs/P07-06-CONTRACT.md §5.0, §5.3, §8).
 *
 * Every append-only table of 040–041 refuses UPDATE, DELETE and TRUNCATE with 23514 —
 * even for the migration owner, who holds every table privilege, so the refusal comes
 * from the triggers and not from the ACL. The mutable state tables refuse DELETE and
 * TRUNCATE. Published catalogs are sealed against new entries, and the NULL traps of
 * `maintenance_reason` and `reason_code` are CHECK refusals.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createConnection, p07DatabaseIntegration, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import {
  hex64, insertLiveAcceptance, insertReadiness, P07_06_INITIAL_CATALOG_ID, P07_06_INITIAL_POLICY_ID,
  P07_06_OPTION_IDS, seedCheckRun, seedEvidence, seedLiveRun, seedRevision,
} from './p07-06-test-helpers.js';
import type { RunVersion } from './p07-06-test-helpers.js';

const APPEND_ONLY = [
  'customer_channel_options', 'channel_readiness_checks', 'channel_live_acceptances',
  'channel_capability_evidence', 'channel_connection_revisions', 'channel_offer_catalog_versions',
  'channel_offer_catalog_entries', 'channel_policy_versions', 'channel_admin_command_results',
  'channel_proof_admission_records',
] as const;
const STATEFUL = [
  'channel_check_runs', 'channel_live_acceptance_runs', 'channel_connection_controls',
  'customer_channel_option_versions', 'channel_offer_catalog_current', 'channel_policy_current',
] as const;

p07DatabaseIntegration('P07-06a append-only evidence (040–042)', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let version: RunVersion;
  let draftId: string;
  let catalogV2: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    const db = fixture.migrator;
    connection = await createConnection(db);
    const revision = await seedRevision(db, connection.id, fixture.staffId);
    version = { connectionId: connection.id, environment: 'SYNTHETIC', revision: revision.revision,
      key: revision.key, protocol: revision.protocol };
    await db.query('UPDATE foundation.channel_connection_controls SET current_revision=1, row_version=row_version+1 WHERE connection_id=$1',
      [connection.id]);
    // One row in every append-only table, so the row triggers have something to refuse.
    const runId = await seedCheckRun(db, version);
    await insertReadiness(db, runId);
    await db.query("UPDATE foundation.channel_check_runs SET state='DONE' WHERE id=$1", [runId]);
    const evidenceId = await seedEvidence(db, { connectionId: connection.id, staffId: fixture.staffId });
    const liveRun = await seedLiveRun(db, version, evidenceId, fixture.staffId);
    await insertLiveAcceptance(db, liveRun, fixture.staffId);
    await db.query(`INSERT INTO foundation.channel_admin_command_results
      (actor_staff_id,command,idempotency_key,target_ref,request_digest,outcome)
      VALUES ($1,'CreateChannelConnection',$2,'connections',$3,'{"ok":true}'::jsonb)`,
    [fixture.staffId, randomUUID(), hex64('digest')]);
    await db.query(`INSERT INTO foundation.channel_proof_admission_records
      (id,connection_id,external_event_id,policy_version_id,policy_revision,proof_issued_at,received_at,valid_until,fresh)
      VALUES ($1,$2,'evt-1',$3,1,clock_timestamp()-interval '1 minute',clock_timestamp(),clock_timestamp()+interval '14 minutes',true)`,
    [randomUUID(), connection.id, P07_06_INITIAL_POLICY_ID]);
    // A finalized option version and an unpublished catalog version with one entry.
    draftId = randomUUID();
    await db.query(`INSERT INTO foundation.customer_channel_option_versions
      (id,option_id,provider,revision,offer_enabled,connection_id,display_label,display_order,admin_reason,created_by)
      VALUES ($1,$2,'TG',1,true,$3,'Telegram',0,'synthetic draft',$4)`,
    [draftId, P07_06_OPTION_IDS.TG, connection.id, fixture.staffId]);
    await db.query(`UPDATE foundation.customer_channel_option_versions
      SET lifecycle='FINALIZED', finalized_at=clock_timestamp(), row_version=row_version+1 WHERE id=$1`, [draftId]);
    catalogV2 = randomUUID();
    await db.query(`INSERT INTO foundation.channel_offer_catalog_versions (id,revision,previous_id,reason,created_by)
      VALUES ($1,2,$2,'synthetic publish',$3)`, [catalogV2, P07_06_INITIAL_CATALOG_ID, fixture.staffId]);
    await db.query(`INSERT INTO foundation.channel_offer_catalog_entries (catalog_id,option_version_id,option_id,provider)
      VALUES ($1,$2,$3,'TG')`, [catalogV2, draftId, P07_06_OPTION_IDS.TG]);
  }, 60_000);
  afterAll(async () => { await fixture.close(); });

  it('refuses UPDATE, DELETE and TRUNCATE on every append-only table with 23514', async () => {
    for (const table of APPEND_ONLY) {
      const { rows } = await fixture.migrator.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM foundation.${table}`);
      expect(rows[0]?.count, table).toBeGreaterThan(0);
      const { rows: [column] } = await fixture.migrator.query<{ name: string }>(`SELECT attname AS name
        FROM pg_attribute WHERE attrelid=('foundation.' || $1)::regclass AND attnum=1`, [table]);
      expect(await sqlStateOf(() => fixture.migrator.query(
        `UPDATE foundation.${table} SET ${column?.name ?? 'id'}=${column?.name ?? 'id'}`)), `${table} UPDATE`).toBe('23514');
      expect(await sqlStateOf(() => fixture.migrator.query(`DELETE FROM foundation.${table}`)), `${table} DELETE`)
        .toBe('23514');
      // CASCADE gets past the referencing-FK refusal (0A000) so the statement trigger
      // itself is what answers.
      expect(await sqlStateOf(() => fixture.migrator.query(`TRUNCATE foundation.${table} CASCADE`)),
        `${table} TRUNCATE`).toBe('23514');
    }
  });

  it('refuses DELETE and TRUNCATE on the mutable state tables', async () => {
    for (const table of STATEFUL) {
      const { rows } = await fixture.migrator.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM foundation.${table}`);
      expect(rows[0]?.count, table).toBeGreaterThan(0);
      expect(await sqlStateOf(() => fixture.migrator.query(`DELETE FROM foundation.${table}`)), `${table} DELETE`)
        .toBe('23514');
      expect(await sqlStateOf(() => fixture.migrator.query(`TRUNCATE foundation.${table} CASCADE`)),
        `${table} TRUNCATE`).toBe('23514');
    }
  });

  it('every one of the 16 tables carries its own enabled TRUNCATE statement trigger', async () => {
    const { rows } = await fixture.migrator.query<{ table: string }>(`SELECT c.relname AS table
      FROM pg_trigger g JOIN pg_class c ON c.oid=g.tgrelid
      WHERE c.relnamespace='foundation'::regnamespace AND NOT g.tgisinternal AND g.tgenabled='O'
        AND g.tgname = c.relname || '_no_truncate' AND (g.tgtype & 32) <> 0
        AND g.tgfoid='foundation.channel_evidence_no_truncate()'::regprocedure`);
    expect(rows.map((row) => row.table).sort()).toEqual([...APPEND_ONLY, ...STATEFUL].sort());
  });

  it('seals the current and every historical published catalog against new entries', async () => {
    const db = fixture.migrator;
    const entry = (catalogId: string) => db.query(`INSERT INTO foundation.channel_offer_catalog_entries
      (catalog_id,option_version_id,option_id,provider) VALUES ($1,$2,$3,'TG')`,
    [catalogId, draftId, P07_06_OPTION_IDS.TG]);
    // The current (initial, empty) catalog.
    expect(await sqlStateOf(() => entry(P07_06_INITIAL_CATALOG_ID))).toBe('23514');
    // Publish v2, then v2 is current and sealed as well.
    await db.query('UPDATE foundation.channel_offer_catalog_current SET catalog_id=$1, row_version=row_version+1',
      [catalogV2]);
    const vk = await createConnection(db, { provider: 'VK' });
    const vkVersion = randomUUID();
    await db.query(`INSERT INTO foundation.customer_channel_option_versions
      (id,option_id,provider,revision,offer_enabled,connection_id,display_label,display_order,admin_reason,created_by)
      VALUES ($1,$2,'VK',1,true,$3,'VK',1,'synthetic draft',$4)`, [vkVersion, P07_06_OPTION_IDS.VK, vk.id, fixture.staffId]);
    const vkEntry = (catalogId: string) => db.query(`INSERT INTO foundation.channel_offer_catalog_entries
      (catalog_id,option_version_id,option_id,provider) VALUES ($1,$2,$3,'VK')`, [catalogId, vkVersion, P07_06_OPTION_IDS.VK]);
    // A DRAFT option version never enters any catalog.
    const catalogV3 = randomUUID();
    await db.query(`INSERT INTO foundation.channel_offer_catalog_versions (id,revision,previous_id,reason,created_by)
      VALUES ($1,3,$2,'synthetic publish',$3)`, [catalogV3, catalogV2, fixture.staffId]);
    expect(await sqlStateOf(() => vkEntry(catalogV3))).toBe('23514');
    await db.query(`UPDATE foundation.customer_channel_option_versions
      SET lifecycle='FINALIZED', finalized_at=clock_timestamp(), row_version=row_version+1 WHERE id=$1`, [vkVersion]);
    // v2 is current; v1 has a successor; both are sealed.
    expect(await sqlStateOf(() => vkEntry(catalogV2))).toBe('23514');
    expect(await sqlStateOf(() => vkEntry(P07_06_INITIAL_CATALOG_ID))).toBe('23514');
    // The unpublished v3 still accepts the FINALIZED version.
    expect(await sqlStateOf(() => vkEntry(catalogV3))).toBe('NO_ERROR');
    // The pointer only moves forward to the direct successor, by exactly one row_version.
    expect(await sqlStateOf(() => db.query(
      'UPDATE foundation.channel_offer_catalog_current SET catalog_id=$1, row_version=row_version+1',
      [P07_06_INITIAL_CATALOG_ID]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(
      'UPDATE foundation.channel_offer_catalog_current SET catalog_id=$1', [catalogV3]))).toBe('23514');
    await db.query('UPDATE foundation.channel_offer_catalog_current SET catalog_id=$1, row_version=row_version+1',
      [catalogV3]);
    expect(await sqlStateOf(() => vkEntry(catalogV3))).toBe('23514');
  });

  it('refuses the NULL traps of maintenance_reason and reason_code with 23514', async () => {
    const db = fixture.migrator;
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=true, maintenance_reason=NULL, row_version=row_version+1 WHERE connection_id=$1`,
    [connection.id]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=true, maintenance_reason='   ', row_version=row_version+1 WHERE connection_id=$1`,
    [connection.id]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=false, maintenance_reason='stale reason', row_version=row_version+1 WHERE connection_id=$1`,
    [connection.id]))).toBe('23514');
    const failRun = await seedCheckRun(db, version);
    expect(await sqlStateOf(() => insertReadiness(db, failRun, { result: 'FAIL', reason_code: null }))).toBe('23514');
    expect(await sqlStateOf(() => insertReadiness(db, failRun, { result: 'UNKNOWN', reason_code: null }))).toBe('23514');
    expect(await sqlStateOf(() => insertReadiness(db, failRun, { result: 'PASS', reason_code: 'SHOULD_BE_NULL' })))
      .toBe('23514');
    expect(await sqlStateOf(() => insertReadiness(db, failRun, { result: 'FAIL', reason_code: 'SYNTHETIC_FAIL' })))
      .toBe('NO_ERROR');
  });

  it('keeps the state guards: row_version +1, monotone revision, DRAFT-only insert, frozen FINALIZED', async () => {
    const db = fixture.migrator;
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=true, maintenance_reason='planned' WHERE connection_id=$1`, [connection.id]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.channel_connection_controls
      SET current_revision=NULL, row_version=row_version+1 WHERE connection_id=$1`, [connection.id]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`INSERT INTO foundation.customer_channel_option_versions
      (id,option_id,provider,revision,lifecycle,offer_enabled,display_label,display_order,admin_reason,created_by,finalized_at)
      VALUES ($1,$2,'MAX',1,'FINALIZED',false,'MAX',2,'synthetic',$3,clock_timestamp())`,
    [randomUUID(), P07_06_OPTION_IDS.MAX, fixture.staffId]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`UPDATE foundation.customer_channel_option_versions
      SET display_label='Renamed', row_version=row_version+1 WHERE id=$1`, [draftId]))).toBe('23514');
    // A connection of another provider never backs an option.
    const vk = await createConnection(db, { provider: 'VK' });
    expect(await sqlStateOf(() => db.query(`INSERT INTO foundation.customer_channel_option_versions
      (id,option_id,provider,revision,offer_enabled,connection_id,display_label,display_order,admin_reason,created_by)
      VALUES ($1,$2,'MAX',1,true,$3,'MAX',2,'synthetic',$4)`,
    [randomUUID(), P07_06_OPTION_IDS.MAX, vk.id, fixture.staffId]))).toBe('23514');
    // Terminal runs are frozen; only the reviewed edges exist.
    const pending = await seedCheckRun(db, version, { state: 'PENDING' });
    expect(await sqlStateOf(() => db.query("UPDATE foundation.channel_check_runs SET state='DONE' WHERE id=$1", [pending])))
      .toBe('23514');
    await db.query("UPDATE foundation.channel_check_runs SET state='OBSOLETE' WHERE id=$1", [pending]);
    expect(await sqlStateOf(() => db.query("UPDATE foundation.channel_check_runs SET attempt_count=5 WHERE id=$1", [pending])))
      .toBe('23514');
    // A result needs a RUNNING run.
    expect(await sqlStateOf(() => insertReadiness(db, pending))).toBe('23514');
    // Policy pointer moves only to a newer version.
    const policyV2 = randomUUID();
    await db.query(`INSERT INTO foundation.channel_policy_versions (id,revision,inactivity_months,proof_ttl_minutes,
      callback_daily_limit,ctech_ttl_hours,clive_ttl_days,d_ttl_days,reason,created_by)
      VALUES ($1,2,12,15,3,24,90,365,'synthetic policy',$2)`, [policyV2, fixture.staffId]);
    expect(await sqlStateOf(() => db.query('UPDATE foundation.channel_policy_current SET version_id=$1', [policyV2])))
      .toBe('23514');
    await db.query('UPDATE foundation.channel_policy_current SET version_id=$1, row_version=row_version+1', [policyV2]);
    expect(await sqlStateOf(() => db.query(
      'UPDATE foundation.channel_policy_current SET version_id=$1, row_version=row_version+1',
      [P07_06_INITIAL_POLICY_ID]))).toBe('23514');
  });

  it('enforces all 4 CHECK state invariants and transition guards on channel_live_acceptance_runs (23514)', async () => {
    const db = fixture.migrator;
    const bindingEvidenceId = await seedEvidence(db, {
      connectionId: connection.id,
      capability: 'BINDING',
      fromOffset: -60,
      staffId: fixture.staffId,
    });

    const insertRun = (state: string, startedExpr: string, completedExpr: string) =>
      db.query(
        `INSERT INTO foundation.channel_live_acceptance_runs
           (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref,
            capability_evidence_id, purpose, participant_ref, authorization_ref, requested_by, state, started_at, completed_at)
         VALUES ($1, $2, 'SYNTHETIC', $3, $4, $5, $6, 'REQUEST_CONFIRMATION', 'p', 'a', $7, $8, ${startedExpr}, ${completedExpr})`,
        [randomUUID(), connection.id, version.revision, version.key, version.protocol, bindingEvidenceId, fixture.staffId, state],
      );

    // 1. state_check: unknown state rejected
    expect(await sqlStateOf(() => insertRun('CANCELLED', 'NULL', 'NULL')), 'state_check').toBe('23514');
    // 2. pending_check: PENDING cannot have started_at or completed_at
    expect(await sqlStateOf(() => insertRun('PENDING', 'clock_timestamp()', 'NULL')), 'pending_check started').toBe('23514');
    expect(await sqlStateOf(() => insertRun('PENDING', 'NULL', 'clock_timestamp()')), 'pending_check completed').toBe('23514');
    // 3. started_req_check: RUNNING, DONE, FAILED require started_at IS NOT NULL
    expect(await sqlStateOf(() => insertRun('RUNNING', 'NULL', 'NULL')), 'started_req RUNNING').toBe('23514');
    expect(await sqlStateOf(() => insertRun('DONE', 'NULL', 'clock_timestamp()')), 'started_req DONE').toBe('23514');
    expect(await sqlStateOf(() => insertRun('FAILED', 'NULL', 'clock_timestamp()')), 'started_req FAILED').toBe('23514');
    // 4. completed_check + order_check: DONE/FAILED/ABORTED require completed_at; RUNNING cannot have completed_at; started_at <= completed_at
    expect(await sqlStateOf(() => insertRun('DONE', 'clock_timestamp()', 'NULL')), 'completed_check DONE').toBe('23514');
    expect(await sqlStateOf(() => insertRun('ABORTED', 'NULL', 'NULL')), 'completed_check ABORTED').toBe('23514');
    expect(await sqlStateOf(() => insertRun('RUNNING', 'clock_timestamp()', 'clock_timestamp()')), 'completed_check RUNNING').toBe('23514');
    expect(await sqlStateOf(() => insertRun('DONE', 'clock_timestamp()', "clock_timestamp() - interval '1 minute'")), 'order_check').toBe('23514');

    // Valid PENDING run: forbidden direct edges PENDING -> DONE / FAILED, result insert requires RUNNING
    const pendingRun = await seedLiveRun(db, version, bindingEvidenceId, fixture.staffId, { state: 'PENDING' });
    expect(await sqlStateOf(() => insertLiveAcceptance(db, pendingRun, fixture.staffId))).toBe('23514');
    expect(await sqlStateOf(() => db.query(
      "UPDATE foundation.channel_live_acceptance_runs SET state = 'DONE', started_at = clock_timestamp(), completed_at = clock_timestamp() WHERE id = $1",
      [pendingRun],
    ))).toBe('23514');
    expect(await sqlStateOf(() => db.query(
      "UPDATE foundation.channel_live_acceptance_runs SET state = 'FAILED', started_at = clock_timestamp(), completed_at = clock_timestamp() WHERE id = $1",
      [pendingRun],
    ))).toBe('23514');

    // Valid ABORTED terminal state is frozen against any further update or result insert
    await db.query(
      "UPDATE foundation.channel_live_acceptance_runs SET state = 'ABORTED', completed_at = clock_timestamp() WHERE id = $1",
      [pendingRun],
    );
    expect(await sqlStateOf(() => db.query(
      "UPDATE foundation.channel_live_acceptance_runs SET state = 'RUNNING', started_at = clock_timestamp() WHERE id = $1",
      [pendingRun],
    ))).toBe('23514');
    expect(await sqlStateOf(() => insertLiveAcceptance(db, pendingRun, fixture.staffId))).toBe('23514');
  });
});
