import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  captureReadyPreliminaryFiles, lockAttachmentRuntime, transferReadyPreliminaryFiles,
} from '../src/files/file-access/ready-attachment.js';
import type { ReadyAttachmentContext } from '../src/files/file-access/ready-attachment.js';
import { makeFilePrivacyGrant, planRetention } from '../src/files/file-privacy/index.js';
import { createPreliminary, redeemPreliminary } from '../src/requests/intake/preliminary.js';
import { runPreliminaryMaintenance } from '../src/infrastructure/database/preliminary-maintenance.js';
import { seedReadFixture, signal, wireStore, withQueryHook } from './file-lifecycle-fixture.js';
import { control, retentionPolicy } from './file-privacy-fixture.js';
import { newConsentedAnchor, proof } from './file-reservations-fixture.js';
import type { FileReservationsFixture } from './file-reservations-fixture.js';
import { settle } from './file-storage-fixture.js';
import { gate, pid, waitForBlockingPid } from './file-upload-fixture.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import { createDraftBasis, harness, phoneRequestWriter, sampleDraft } from './p07-preliminary-fixture.js';
import type { PreliminaryHarness } from './p07-preliminary-fixture.js';

p07DatabaseIntegration('P07-03b preliminary READY files and retention', () => {
  let fixture: P07Fixture;
  let files: FileReservationsFixture;
  let preliminary: PreliminaryHarness;
  let wire: Awaited<ReturnType<typeof wireStore>>;
  const resources: (() => Promise<void>)[] = [];
  const epoch = { namespace: randomUUID(), epoch: 1n };
  const scope = { namespace: epoch.namespace, writerEpoch: epoch.epoch, incarnation: randomUUID() };
  const grant = makeFilePrivacyGrant({ mode: 'local-synthetic', role: 'RETENTION',
    namespace: epoch.namespace, actorId: randomUUID() });

  beforeAll(async () => {
    fixture = await startP07Database();
    resources.push(() => fixture.close());
    preliminary = harness(fixture, await createDraftBasis(fixture));
    files = { ...fixture, reviewer: fixture.staffId,
      city: { cityId: fixture.cityId, cityVersionId: fixture.cityVersionId },
      inTransaction: (run) => fixture.asRuntime(run), drainPools: async () => {
        await Promise.all([fixture.runtime.end(), fixture.migrator.end()]);
      } };
    await fixture.migrator.query(`INSERT INTO foundation.file_runtime_epochs(singleton,namespace_id,epoch,mode)
      VALUES (true,$1,1,'ACTIVE')`, [epoch.namespace]);
    wire = await wireStore();
    resources.push(() => wire.close());
  });
  afterAll(async () => { await Promise.all(resources.map((close) => close())); });

  function lockRuntime(client: PoolClient) {
    const config: ReadyAttachmentContext = { epoch, policy: { mode: 'local-synthetic',
      expiresAt: new Date(Date.now() + 120_000), maxAccessAgeMs: 120_000, maxFiles: 4, maxBytes: 65_536 } };
    return lockAttachmentRuntime(client, config);
  }

  function create(owner: Awaited<ReturnType<typeof newConsentedAnchor>>, fileIds: readonly string[], key = randomUUID()) {
    return fixture.asRuntime(async (client) => {
      const runtime = await lockRuntime(client);
      return await createPreliminary(client, preliminary.ports({
        captureDraftFiles: (connection, input) => captureReadyPreliminaryFiles(connection, runtime,
          { ...input, session: proof(owner) }),
      }), { key, sessionId: owner.sessionId, sessionRecheck: () => Promise.resolve(new Date()),
        draft: sampleDraft(fixture, owner.evidenceId, preliminary.basis.categoryId), publicationIds: fileIds });
    });
  }

  function redeem(draft: Awaited<ReturnType<typeof create>>, observe?: (client: PoolClient) => Promise<void>) {
    return fixture.asRuntime(async (client) => {
      await observe?.(client);
      const runtime = await lockRuntime(client);
      return await redeemPreliminary(client, preliminary.ports({
        transferDraftFiles: (connection, input) => transferReadyPreliminaryFiles(connection, runtime, input),
      }), { cityId: fixture.cityId, staffId: fixture.staffId, preliminaryId: draft.preliminaryId,
        code: draft.code, key: randomUUID(), ifMatch: draft.version, source: 'PHONE',
        contact: { name: 'Синтетический клиент', phone: '+12025550006' } },
      phoneRequestWriter(fixture, preliminary.basis, preliminary.ring));
    });
  }

  async function sweep(readyMs: number, pool = fixture.runtime) {
    return await planRetention({ pool, epoch, scope, grant,
      policy: await retentionPolicy(files, { readyMs, rawBoundMs: readyMs, quarantinedMs: readyMs }) }, signal());
  }

  it('fixes the exact owner READY set in the create receipt and transfers it through the conversion edge', async () => {
    const ready = await seedReadFixture(files, wire);
    const foreign = await newConsentedAnchor(files);
    await expect(create(foreign, [ready.pub])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(create(ready.anchor, [ready.file.intentId])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const key = randomUUID();
    const draft = await create(ready.anchor, [ready.pub], key);
    await expect(create(ready.anchor, [], key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    const result = await redeem(draft);
    const { rows } = await fixture.migrator.query(`SELECT rf.preliminary_id,rf.file_id,rf.owner_session_id,
      rf.f_owner_session_id,EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=rf.request_id) AS f_edge
      FROM foundation.request_files rf WHERE rf.request_id=$1`, [result.requestId]);
    expect(rows).toEqual([{ preliminary_id: draft.preliminaryId, file_id: ready.pub,
      owner_session_id: ready.anchor.sessionId, f_owner_session_id: null, f_edge: false }]);
    expect((await sweep(1)).advanced).toBe(0);
    expect((await control(files, ready.file.intentId)).delete_state).toBe('OPEN');
  }, 30_000);

  it('purges a due draft once and hands off its unattached file to normal retention', async () => {
    const ready = await seedReadFixture(files, wire);
    const draft = await create(ready.anchor, [ready.pub]);
    expect((await fixture.runtime.query('SELECT foundation.intake_preliminary_purge($1) AS purged',
      [draft.preliminaryId])).rows).toEqual([{ purged: false }]);
    expect((await sweep(120_000)).advanced).toBe(0);
    await fixture.basis(async (client) => {
      await client.query('ALTER TABLE foundation.intake_preliminary_requests DISABLE TRIGGER intake_preliminary_requests_guard');
      await client.query(`UPDATE foundation.intake_preliminary_requests SET
        created_at=clock_timestamp()-interval '8 days',purge_after=clock_timestamp()-interval '1 day' WHERE id=$1`,
      [draft.preliminaryId]);
      await client.query('ALTER TABLE foundation.intake_preliminary_requests ENABLE TRIGGER intake_preliminary_requests_guard');
    });
    await runPreliminaryMaintenance(fixture.runtime);
    await runPreliminaryMaintenance(fixture.runtime);
    const { rows } = await fixture.migrator.query(`SELECT d.state,d.version,c.state AS code_state,
      EXISTS (SELECT FROM foundation.intake_preliminary_payloads p WHERE p.preliminary_id=d.id) AS payload,
      EXISTS (SELECT FROM foundation.intake_preliminary_contexts x WHERE x.preliminary_id=d.id) AS context,
      (SELECT count(*)::int FROM foundation.intake_call_operations o
        WHERE o.preliminary_id=d.id AND o.operation='PURGE' AND o.outcome='PURGED') AS audits
      FROM foundation.intake_preliminary_requests d JOIN foundation.intake_call_codes c ON c.preliminary_id=d.id
      WHERE d.id=$1`, [draft.preliminaryId]);
    expect(rows).toEqual([{ state: 'EXPIRED', version: 2, code_state: 'EXPIRED', payload: false, context: false, audits: 1 }]);
    expect((await sweep(120_000)).advanced).toBe(1);
    expect((await control(files, ready.file.intentId)).delete_state).toBe('PENDING_LEDGER');
  }, 30_000);

  it('rolls back the request and code when retention has won the file interlock', async () => {
    const ready = await seedReadFixture(files, wire);
    const draft = await create(ready.anchor, [ready.pub]);
    const waitingRetention = gate();
    const waitingRedeem = gate();
    let retentionBackend = 0;
    let redeemBackend = 0;
    const watched = withQueryHook(fixture.runtime, (sql) => sql.includes('SELECT id FROM foundation.file_upload_intents')
      && sql.includes('FOR UPDATE'), async (_sql, client, query) => {
      retentionBackend = await pid(client);
      waitingRetention.open();
      return await query();
    });
    const holder = await fixture.runtime.connect();
    const pending: Promise<unknown>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM foundation.file_upload_intents WHERE id=$1 FOR UPDATE', [ready.file.intentId]);
      const deletion = settle(sweep(1, watched));
      pending.push(deletion);
      const retentionPid = await Promise.race([waitingRetention.wait().then(() => retentionBackend), deletion.then(() => {
        throw new Error('Retention did not reach the intent lock');
      })]);
      await waitForBlockingPid(files, await pid(holder), retentionPid);
      const conversion = settle(redeem(draft, async (client) => {
        redeemBackend = await pid(client);
        waitingRedeem.open();
      }));
      pending.push(conversion);
      const redeemPid = await Promise.race([waitingRedeem.wait().then(() => redeemBackend), conversion.then(() => {
        throw new Error('Conversion did not start its transaction');
      })]);
      await waitForBlockingPid(files, retentionPid, redeemPid);
      await holder.query('COMMIT');
      expect(await deletion).toMatchObject({ ok: true, value: { advanced: 1 } });
      expect(await conversion).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    } finally {
      await holder.query('ROLLBACK').finally(() => { holder.release(); });
      await Promise.all(pending);
    }
    const { rows } = await fixture.migrator.query(`SELECT d.state,d.request_id,c.state AS code_state,
      EXISTS (SELECT FROM foundation.intake_preliminary_conversions e WHERE e.preliminary_id=d.id) AS conversion
      FROM foundation.intake_preliminary_requests d JOIN foundation.intake_call_codes c ON c.preliminary_id=d.id
      WHERE d.id=$1`, [draft.preliminaryId]);
    expect(rows).toEqual([{ state: 'OPEN', request_id: null, code_state: 'ISSUED', conversion: false }]);
  }, 30_000);

  it('defers cleanup-flagged retention while another open draft still references the READY publication', async () => {
    const ready = await seedReadFixture(files, wire);
    const draftA = await create(ready.anchor, [ready.pub]);
    // Purge draft A while no other open draft exists yet so intake_preliminary_file_cleanup naturally receives intent_id.
    await fixture.basis(async (client) => {
      await client.query('ALTER TABLE foundation.intake_preliminary_requests DISABLE TRIGGER intake_preliminary_requests_guard');
      await client.query(`UPDATE foundation.intake_preliminary_requests SET
        created_at=clock_timestamp()-interval '8 days',purge_after=clock_timestamp()-interval '1 day' WHERE id=$1`,
      [draftA.preliminaryId]);
      await client.query('ALTER TABLE foundation.intake_preliminary_requests ENABLE TRIGGER intake_preliminary_requests_guard');
    });
    await runPreliminaryMaintenance(fixture.runtime);

    // Simulate the exact TOCTOU race: retentionCandidateSql selects intent_id and commits, then Draft B commits
    // referencing the same READY publication right before decide() acquires the intent/control locks.
    let draftB: Awaited<ReturnType<typeof create>> | undefined;
    let runtimeLocks = 0;
    const watched = withQueryHook(fixture.runtime, (sql) => {
      if (!sql.includes('file_runtime_epochs')) { return false; }
      runtimeLocks += 1;
      return runtimeLocks === 2;
    }, async (_sql, _client, query) => {
      draftB = await create(ready.anchor, [ready.pub]);
      return await query();
    });
    expect((await sweep(120_000, watched)).advanced).toBe(0);
    expect(runtimeLocks).toBeGreaterThanOrEqual(2);
    expect((await control(files, ready.file.intentId)).delete_state).toBe('OPEN');
    if (draftB === undefined) { throw new Error('Draft B was not created'); }
    const converted = await redeem(draftB);
    const { rows: [attached] } = await fixture.migrator.query<{ preliminary_id: string; file_id: string }>(
      'SELECT preliminary_id,file_id FROM foundation.request_files WHERE request_id=$1', [converted.requestId]);
    expect(attached).toEqual({ preliminary_id: draftB.preliminaryId, file_id: ready.pub });
  }, 30_000);
});
