/**
 * P07-06a · ownership of results and runs (D54, D67; docs/P07-06-CONTRACT.md §5.3, §8).
 *
 * A result inherits the whole ownership of its run through composite foreign keys: a
 * foreign connection, environment, any of the three versions, a foreign
 * `capability_evidence_id` or a configuration version that does not exist is refused
 * with 23503. A revocation of C-live from another run and a D revocation of another
 * scope are 23503 as well. A live run on AUTH, revoked, superseded-by-DENIED or
 * non-VERIFIED evidence D is refused by the guard with 23514.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createConnection, p07DatabaseIntegration, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import {
  insertLiveAcceptance, insertReadiness, revokeEvidence, seedCheckRun, seedEvidence, seedLiveRun, seedRevision,
} from './p07-06-test-helpers.js';
import type { RunVersion } from './p07-06-test-helpers.js';

p07DatabaseIntegration('P07-06a result ownership (042 composite FKs and live-run guard)', () => {
  let fixture: P07Fixture;

  /** A fresh SYNTHETIC TG connection with revisions 1 (key-v1/proto-v1) and 2 (key-v2/proto-v2). */
  async function versioned(): Promise<RunVersion> {
    const db = fixture.migrator;
    const connection = await createConnection(db);
    await seedRevision(db, connection.id, fixture.staffId);
    await seedRevision(db, connection.id, fixture.staffId, { revision: 2, key: 'key-v2', protocol: 'proto-v2' });
    return { connectionId: connection.id, environment: 'SYNTHETIC', revision: 1, key: 'key-v1', protocol: 'proto-v1' };
  }

  beforeAll(async () => { fixture = await startP07Database(); }, 60_000);
  afterAll(async () => { await fixture.close(); });

  it('refuses a readiness result that does not inherit its run ownership (23503)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    const other = await versioned();
    const run = await seedCheckRun(db, version);
    const cases: [string, Parameters<typeof insertReadiness>[2]][] = [
      ['foreign connection', { connection_id: other.connectionId }],
      ['foreign environment', { environment: 'LIVE' }],
      ['foreign check kind', { check_kind: 'TLS' }],
      ['foreign configuration revision', { configuration_revision: 2 }],
      ['foreign credential key version', { credential_key_version: 'key-v2' }],
      ['foreign protocol', { protocol_ref: 'proto-v2' }],
    ];
    for (const [name, override] of cases) {
      expect(await sqlStateOf(() => insertReadiness(db, run, override)), name).toBe('23503');
    }
    expect(await sqlStateOf(() => insertReadiness(db, run))).toBe('NO_ERROR');
  });

  it('refuses a run for a configuration version that does not exist (23503)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    for (const [name, broken] of [
      ['missing revision', { ...version, revision: 99 }],
      ['mixed key of another revision', { ...version, key: 'key-v2' }],
      ['mixed protocol of another revision', { ...version, protocol: 'proto-v2' }],
    ] as const) {
      expect(await sqlStateOf(() => seedCheckRun(db, broken)), name).toBe('23503');
    }
    const evidence = await seedEvidence(db, { connectionId: version.connectionId, staffId: fixture.staffId });
    expect(await sqlStateOf(() => seedLiveRun(db, { ...version, revision: 99 }, evidence, fixture.staffId))).toBe('23503');
  });

  it('refuses a live acceptance result that does not inherit its run ownership (23503)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    const other = await versioned();
    const evidence = await seedEvidence(db, { connectionId: version.connectionId, staffId: fixture.staffId });
    const unrelatedEvidence = await seedEvidence(db, {
      connectionId: version.connectionId, capability: 'SERVICE', staffId: fixture.staffId });
    const run = await seedLiveRun(db, version, evidence, fixture.staffId);
    const cases: [string, Parameters<typeof insertLiveAcceptance>[3]][] = [
      ['foreign connection', { connection_id: other.connectionId }],
      ['foreign environment', { environment: 'LIVE' }],
      ['foreign configuration revision', { configuration_revision: 2 }],
      ['foreign credential key version', { credential_key_version: 'key-v2' }],
      ['foreign protocol', { protocol_ref: 'proto-v2' }],
      ['foreign capability evidence', { capability_evidence_id: unrelatedEvidence }],
    ];
    for (const [name, override] of cases) {
      expect(await sqlStateOf(() => insertLiveAcceptance(db, run, fixture.staffId, override)), name).toBe('23503');
    }
    expect(await sqlStateOf(() => insertLiveAcceptance(db, run, fixture.staffId))).toBe('NO_ERROR');
  });

  it('refuses a C-live revocation that targets the result of another run (23503)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    const evidence = await seedEvidence(db, { connectionId: version.connectionId, staffId: fixture.staffId });
    const firstRun = await seedLiveRun(db, version, evidence, fixture.staffId);
    const first = await insertLiveAcceptance(db, firstRun, fixture.staffId);
    await db.query(`UPDATE foundation.channel_live_acceptance_runs SET state='DONE',
      completed_at=(SELECT completed_at FROM foundation.channel_live_acceptances WHERE id=$2) WHERE id=$1`, [firstRun, first]);
    const secondRun = await seedLiveRun(db, version, evidence, fixture.staffId);
    const second = await insertLiveAcceptance(db, secondRun, fixture.staffId);
    await db.query(`UPDATE foundation.channel_live_acceptance_runs SET state='DONE',
      completed_at=(SELECT completed_at FROM foundation.channel_live_acceptances WHERE id=$2) WHERE id=$1`, [secondRun, second]);
    const { rows: [target] } = await db.query<{ completed_at: Date; valid_until: Date }>(
      'SELECT completed_at, valid_until FROM foundation.channel_live_acceptances WHERE id=$1', [first]);
    if (!target) { throw new Error('Missing C-live target row'); }
    // Mismatched copied windows (completed_at / valid_until) are refused with 23514.
    expect(await sqlStateOf(() => insertLiveAcceptance(db, firstRun, fixture.staffId, {
      status: 'REVOKED', revokes_id: first, revoke_reason: 'MANUAL',
      completed_at: new Date(target.completed_at.getTime() + 10_000), valid_until: target.valid_until,
    }))).toBe('23514');
    expect(await sqlStateOf(() => insertLiveAcceptance(db, firstRun, fixture.staffId, {
      status: 'REVOKED', revokes_id: first, revoke_reason: 'MANUAL',
      completed_at: target.completed_at, valid_until: new Date(target.valid_until.getTime() + 10_000),
    }))).toBe('23514');

    const revoke = (runId: string, revokesId = first) => insertLiveAcceptance(db, runId, fixture.staffId, {
      status: 'REVOKED', revokes_id: revokesId, revoke_reason: 'MANUAL',
      completed_at: target.completed_at, valid_until: target.valid_until,
    });
    expect(await sqlStateOf(() => revoke(secondRun))).toBe('23503');
    const revocationId = await revoke(firstRun);
    // A second revocation of the same row is refused (23505), and revoking an already-REVOKED row is refused (23514).
    expect(await sqlStateOf(() => revoke(firstRun))).toBe('23505');
    expect(await sqlStateOf(() => revoke(firstRun, revocationId))).toBe('23514');
  });

  it('refuses a D revocation of another scope (23503)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    const target = await seedEvidence(db, { connectionId: version.connectionId, staffId: fixture.staffId });
    const foreignScope = (column: string, value: string) => db.query(`INSERT INTO foundation.channel_capability_evidence
      (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
       status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
      SELECT $1,connection_id,environment,platform,purpose,
        CASE WHEN $3='capability' THEN $4 ELSE capability END,
        CASE WHEN $3='protocol_ref' THEN $4 ELSE protocol_ref END,
        source_type,source_ref,source_checksum,'REVOKED',effective_from,valid_until,$5,'synthetic revocation',id
      FROM foundation.channel_capability_evidence WHERE id=$2`, [randomUUID(), target, column, value, fixture.staffId]);
    expect(await sqlStateOf(() => foreignScope('capability', 'SERVICE'))).toBe('23503');
    expect(await sqlStateOf(() => foreignScope('protocol_ref', 'proto-v2'))).toBe('23503');
    // Mismatched copied windows (effective_from / valid_until) are refused with 23514.
    expect(await sqlStateOf(() => db.query(`INSERT INTO foundation.channel_capability_evidence
      (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
       status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
      SELECT $1,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
        'REVOKED',effective_from - interval '10 seconds',valid_until,$3,'synthetic revocation',id
      FROM foundation.channel_capability_evidence WHERE id=$2`, [randomUUID(), target, fixture.staffId]))).toBe('23514');
    expect(await sqlStateOf(() => db.query(`INSERT INTO foundation.channel_capability_evidence
      (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
       status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
      SELECT $1,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
        'REVOKED',effective_from,valid_until + interval '10 seconds',$3,'synthetic revocation',id
      FROM foundation.channel_capability_evidence WHERE id=$2`, [randomUUID(), target, fixture.staffId]))).toBe('23514');
    const other = await versioned();
    expect(await sqlStateOf(() => db.query(`INSERT INTO foundation.channel_capability_evidence
      (id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
       status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
      SELECT $1,$3,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,source_checksum,
        'REVOKED',effective_from,valid_until,$4,'synthetic revocation',id
      FROM foundation.channel_capability_evidence WHERE id=$2`, [randomUUID(), target, other.connectionId, fixture.staffId])))
      .toBe('23503');
    const revocation = await revokeEvidence(db, target, fixture.staffId);
    // A REVOKED row is never revoked again.
    expect(await sqlStateOf(() => revokeEvidence(db, revocation, fixture.staffId))).toBe('23514');
  });

  it('refuses a live run on AUTH, revoked, DENIED-superseded or non-VERIFIED evidence D (23514)', async () => {
    const db = fixture.migrator;
    const run = (version: RunVersion, evidence: string) => seedLiveRun(db, version, evidence, fixture.staffId);

    const auth = await versioned();
    const authEvidence = await seedEvidence(db, { connectionId: auth.connectionId, capability: 'AUTH', staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(auth, authEvidence)), 'AUTH').toBe('23514');

    const revoked = await versioned();
    const revokedEvidence = await seedEvidence(db, { connectionId: revoked.connectionId, staffId: fixture.staffId });
    await revokeEvidence(db, revokedEvidence, fixture.staffId);
    expect(await sqlStateOf(() => run(revoked, revokedEvidence)), 'revoked').toBe('23514');

    const denied = await versioned();
    const older = await seedEvidence(db, { connectionId: denied.connectionId, fromOffset: -7200, staffId: fixture.staffId });
    await seedEvidence(db, { connectionId: denied.connectionId, status: 'DENIED', fromOffset: -3600, staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(denied, older)), 'superseded by DENIED').toBe('23514');

    const pending = await versioned();
    const pendingEvidence = await seedEvidence(db, { connectionId: pending.connectionId, status: 'PENDING', staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(pending, pendingEvidence)), 'PENDING').toBe('23514');

    const assumption = await versioned();
    const assumed = await seedEvidence(db, {
      connectionId: assumption.connectionId, status: 'PENDING', sourceType: 'OWNER_ASSUMPTION', staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(assumption, assumed)), 'owner assumption').toBe('23514');

    const expired = await versioned();
    const expiredEvidence = await seedEvidence(db, {
      connectionId: expired.connectionId, fromOffset: -7200, untilOffset: -60, staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(expired, expiredEvidence)), 'expired').toBe('23514');

    const foreign = await versioned();
    const elsewhere = await versioned();
    const elsewhereEvidence = await seedEvidence(db, { connectionId: elsewhere.connectionId, staffId: fixture.staffId });
    expect(await sqlStateOf(() => run(foreign, elsewhereEvidence)), 'evidence of another connection').toBe('23514');

    // Positive control: the effective latest VERIFIED BINDING row admits the run, and a
    // newer revoked DENIED row does not hide it.
    const ok = await versioned();
    const verified = await seedEvidence(db, { connectionId: ok.connectionId, fromOffset: -7200, staffId: fixture.staffId });
    const deniedLater = await seedEvidence(db, {
      connectionId: ok.connectionId, status: 'DENIED', fromOffset: -3600, staffId: fixture.staffId });
    await revokeEvidence(db, deniedLater, fixture.staffId);
    expect(await sqlStateOf(() => run(ok, verified)), 'effective latest VERIFIED').toBe('NO_ERROR');
  });

  it('keeps the live run environment equal to the connection environment (23514)', async () => {
    const db = fixture.migrator;
    const version = await versioned();
    const evidence = await seedEvidence(db, { connectionId: version.connectionId, staffId: fixture.staffId });
    expect(await sqlStateOf(() => seedLiveRun(db, { ...version, environment: 'LIVE' }, evidence, fixture.staffId)))
      .toBe('23514');
    expect(await sqlStateOf(() => seedCheckRun(db, { ...version, environment: 'LIVE' }))).toBe('23514');
    expect(await sqlStateOf(() => seedEvidence(db, {
      connectionId: version.connectionId, environment: 'LIVE', staffId: fixture.staffId }))).toBe('23514');
    expect(await sqlStateOf(() => seedEvidence(db, {
      connectionId: version.connectionId, platform: 'VK', staffId: fixture.staffId }))).toBe('23514');
  });
});
