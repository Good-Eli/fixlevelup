/**
 * P07-05a · Exhausted outbox notification sweeper (docs/P07-05-CONTRACT.md §4.3, §4.6, §10).
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHistoryAudit } from '../src/history/access/audit.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { createWorkerNotificationPort, settleExhaustedNotifications } from '../src/notifications/index.js';
import { listUndeliveredNotifications } from '../src/requests/card/notifications.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createSyntheticTemplates,
  createTestOutboxStore,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05a · outbox sweeper', () => {
  let fixture: P07Fixture;
  let gate: RevocationRuntimeGate;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots();
  let basics: { readonly districtId: string; readonly categoryId: string; readonly faultId: string };

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate } = await initReadyGate(fixture));
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('settles exhausted PENDING attempts: in_flight=true -> UNKNOWN/SWEEPER (+ reconcile if canReconcile) and in_flight=false -> FAILED/QUEUE_EXHAUSTED/SWEEPER (+ reserve)', async () => {
    // Case 1: in_flight = true, canReconcile = true -> UNKNOWN/SWEEPER + P07_NOTIFICATION_RECONCILE
    const accInFlightReconcile = await seedBoundAccount(fixture, ring, keySlots, '+79997050301', { provider: 'TG' });
    const req1 = await submitChannelRequest(fixture, ring, keySlots, basics, accInFlightReconcile.context, '+79997050301');

    // Case 2: in_flight = true, canReconcile = false -> UNKNOWN/SWEEPER, NO reconcile
    const accInFlightNoReconcile = await seedBoundAccount(fixture, ring, keySlots, '+79997050302', { provider: 'TG' });
    const req2 = await submitChannelRequest(fixture, ring, keySlots, basics, accInFlightNoReconcile.context, '+79997050302');

    // Case 3: in_flight = false -> FAILED/QUEUE_EXHAUSTED/SWEEPER + P07_NOTIFICATION_RESERVE
    const accNotInFlight = await seedBoundAccount(fixture, ring, keySlots, '+79997050303', { provider: 'TG' });
    const req3 = await submitChannelRequest(fixture, ring, keySlots, basics, accNotInFlight.context, '+79997050303');

    const adapterReconcile = createControllableAdapter({
      provider: 'TG',
      deliveryStatusQuery: true,
      reconciliationKeySupport: true,
      onSend: async () => {
        // Expire lease during send so Phase C fails to commit, leaving in_flight = true.
        await fixture.migrator.query(
          `UPDATE foundation.outbox_events
              SET lease_expires_at = clock_timestamp() - interval '1 second'
            WHERE payload->>'requestId' = $1`,
          [req1.receipt.requestId],
        );
        return { outcome: 'SENT', externalMessageId: 'ext-lost-1', retryAfterMs: null, failureKind: null };
      },
    });

    const adapterNoReconcile = createControllableAdapter({
      provider: 'TG',
      deliveryStatusQuery: false,
      reconciliationKeySupport: false,
      onSend: async () => {
        await fixture.migrator.query(
          `UPDATE foundation.outbox_events
              SET lease_expires_at = clock_timestamp() - interval '1 second'
            WHERE payload->>'requestId' = $1`,
          [req2.receipt.requestId],
        );
        return { outcome: 'SENT', externalMessageId: 'ext-lost-2', retryAfterMs: null, failureKind: null };
      },
    });

    const adapterTemporary = createControllableAdapter({
      provider: 'TG',
      onSend: () =>
        Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 1000,
          failureKind: 'TEMPORARY',
        }),
    });

    const adapters = createAdapterRegistry(
      new Map([
        [accInFlightReconcile.context.connectionId, adapterReconcile],
        [accInFlightNoReconcile.context.connectionId, adapterNoReconcile],
        [accNotInFlight.context.connectionId, adapterTemporary],
      ]),
    );
    const config = {
      adapters,
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(Date.now() - 60_000),
    };
    const store = createTestOutboxStore(fixture.runtime);
    const port = createWorkerNotificationPort(config);
    const handlers = port?.bind(store);
    const handler = handlers?.get('REQUEST_EFFECT_RECORDED');
    expect(handler).toBeDefined();
    if (!handler) {
      throw new Error('Expected REQUEST_EFFECT_RECORDED handler');
    }

    // Claim & execute each of the 3 outbox rows exactly once, marking each FAILED right after
    // so subsequent store.claim() calls cannot re-claim an expired lease (req1/req2).
    for (const reqId of [req1.receipt.requestId, req2.receipt.requestId, req3.receipt.requestId]) {
      const lease = await store.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      expect(lease).toBeDefined();
      if (!lease) {
        throw new Error(`Expected lease for ${reqId}`);
      }
      await handler(lease, new AbortController().signal);
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events
            SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL
          WHERE id = $1::uuid`,
        [lease.id],
      );
    }

    const sweepRes = await settleExhaustedNotifications(fixture.runtime, config);
    expect(sweepRes.settledAttempts).toBe(3);

    // No attempt remains PENDING for FAILED outbox rows.
    const { rows: pendingRows } = await fixture.runtime.query<{ id: string }>(
      `SELECT a.id
         FROM foundation.notification_attempts a
         JOIN foundation.outbox_events o ON o.id = a.outbox_event_id
        WHERE a.state = 'PENDING' AND o.status = 'FAILED'`,
    );
    expect(pendingRows).toHaveLength(0);

    // Verify req1: UNKNOWN / SWEEPER + reconcile
    const { rows: [a1] } = await fixture.runtime.query<{
      id: string;
      state: string;
      in_flight: boolean;
      settled_by: string | null;
    }>(
      `SELECT id, state, in_flight, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [req1.receipt.requestId],
    );
    expect(a1?.state).toBe('UNKNOWN');
    expect(a1?.in_flight).toBe(false);
    expect(a1?.settled_by).toBe('SWEEPER');
    const { rows: rec1 } = await fixture.runtime.query(
      `SELECT id FROM foundation.outbox_events WHERE event_type = 'P07_NOTIFICATION_RECONCILE' AND payload->>'attemptId' = $1`,
      [a1?.id],
    );
    expect(rec1).toHaveLength(1);

    // Verify req2: UNKNOWN / SWEEPER, NO reconcile
    const { rows: [a2] } = await fixture.runtime.query<{
      id: string;
      state: string;
      in_flight: boolean;
      settled_by: string | null;
    }>(
      `SELECT id, state, in_flight, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [req2.receipt.requestId],
    );
    expect(a2?.state).toBe('UNKNOWN');
    expect(a2?.in_flight).toBe(false);
    expect(a2?.settled_by).toBe('SWEEPER');
    const { rows: rec2 } = await fixture.runtime.query(
      `SELECT id FROM foundation.outbox_events WHERE event_type = 'P07_NOTIFICATION_RECONCILE' AND payload->>'attemptId' = $1`,
      [a2?.id],
    );
    expect(rec2).toHaveLength(0);

    // Verify req3: FAILED / QUEUE_EXHAUSTED / SWEEPER + reserve
    const { rows: [a3] } = await fixture.runtime.query<{
      id: string;
      state: string;
      failure_code: string | null;
      settled_by: string | null;
    }>(
      `SELECT id, state, failure_code, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [req3.receipt.requestId],
    );
    expect(a3?.state).toBe('FAILED');
    expect(a3?.failure_code).toBe('QUEUE_EXHAUSTED');
    expect(a3?.settled_by).toBe('SWEEPER');
    const { rows: res3 } = await fixture.runtime.query(
      `SELECT id FROM foundation.outbox_events WHERE event_type = 'P07_NOTIFICATION_RESERVE' AND payload->>'attemptId' = $1`,
      [a3?.id],
    );
    expect(res3).toHaveLength(1);
  });

  it('settles exhausted outbox row before attempt creation (endpoint_id = NULL, visible in listUndeliveredNotifications, no reserve) and records skips so LIMIT 50 never livelocks', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79997050304', { provider: 'TG' });
    const adapter = createControllableAdapter({ provider: 'TG' });
    const since = new Date(Date.now() - 30_000);

    // Insert 55 non-notifiable exhausted rows (BACKLOG, NO_STATUS_CHANGE, NO_ROUTE) older than the valid row.
    for (let i = 0; i < 53; i += 1) {
      await fixture.migrator.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, status, created_at)
         VALUES ($1::uuid, $2::uuid, 'REQUEST_EFFECT_RECORDED', '{}'::jsonb, 'FAILED', $3::timestamptz - interval '5 minutes')`,
        [randomUUID(), randomUUID(), since.toISOString()],
      );
    }
    const noStatusChangeId = randomUUID();
    await fixture.migrator.query(
      `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, status, created_at)
       VALUES ($1::uuid, $2::uuid, 'REQUEST_EFFECT_RECORDED', '{}'::jsonb, 'FAILED', $3::timestamptz + interval '1 second')`,
      [noStatusChangeId, randomUUID(), since.toISOString()],
    );
    const noRouteId = randomUUID();
    await fixture.migrator.query(
      `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, status, created_at)
       VALUES ($1::uuid, $2::uuid, 'P07_CLIENT_MESSAGE', $3::jsonb, 'FAILED', $4::timestamptz + interval '2 seconds')`,
      [noRouteId, randomUUID(), JSON.stringify({ messageId: randomUUID() }), since.toISOString()],
    );

    // Submit 1 real request AFTER the 55 skipped rows and mark its outbox row FAILED before any attempt is created.
    const req = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79997050304');
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET status = 'FAILED', created_at = $2::timestamptz + interval '10 seconds'
        WHERE payload->>'requestId' = $1
          AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      [req.receipt.requestId, since.toISOString()],
    );

    const config = {
      adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: since,
    };

    // Pass 1 (LIMIT 50): skips first 50 BACKLOG rows without touching the valid row.
    const pass1 = await settleExhaustedNotifications(fixture.runtime, config, 50);
    expect(pass1.skipped).toBe(50);
    expect(pass1.settledMissed).toBe(0);

    // Pass 2 (LIMIT 50): skips remaining 5 (3 BACKLOG + 1 NO_STATUS_CHANGE + 1 NO_ROUTE) and settles the valid row!
    const pass2 = await settleExhaustedNotifications(fixture.runtime, config, 50);
    expect(pass2.skipped).toBe(5);
    expect(pass2.settledMissed).toBe(1);

    // Pass 3 (idempotency): nothing left to sweep.
    const pass3 = await settleExhaustedNotifications(fixture.runtime, config, 50);
    expect(pass3).toEqual({ settledAttempts: 0, settledMissed: 0, skipped: 0 });

    const { rows: [skipNoStatus] } = await fixture.runtime.query<{ reason: string }>(
      `SELECT reason FROM foundation.notification_outbox_skips WHERE outbox_event_id = $1::uuid`,
      [noStatusChangeId],
    );
    expect(skipNoStatus?.reason).toBe('NO_STATUS_CHANGE');

    const { rows: [skipNoRoute] } = await fixture.runtime.query<{ reason: string }>(
      `SELECT reason FROM foundation.notification_outbox_skips WHERE outbox_event_id = $1::uuid`,
      [noRouteId],
    );
    expect(skipNoRoute?.reason).toBe('NO_ROUTE');

    // Verify missed attempt has endpoint_id = NULL, FAILED/QUEUE_EXHAUSTED/SWEEPER, visible in listUndeliveredNotifications, no reserve.
    const { rows: attempts } = await fixture.runtime.query<{
      id: string;
      endpoint_id: string | null;
      state: string;
      failure_code: string | null;
      settled_by: string | null;
    }>(
      `SELECT id, endpoint_id, state, failure_code, settled_by
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid`,
      [req.receipt.requestId],
    );
    expect(attempts).toHaveLength(1);
    const attempt = attempts[0];
    expect(attempt?.endpoint_id).toBeNull();
    expect(attempt?.state).toBe('FAILED');
    expect(attempt?.failure_code).toBe('QUEUE_EXHAUSTED');
    expect(attempt?.settled_by).toBe('SWEEPER');

    const undelivered = await fixture.asRuntime((client) => listUndeliveredNotifications(client, req.receipt.requestId));
    expect(undelivered).toHaveLength(1);
    expect(undelivered[0]?.id).toBe(attempt?.id);
    expect(undelivered[0]?.failureCode).toBe('QUEUE_EXHAUSTED');

    const { rows: reserveRows } = await fixture.runtime.query(
      `SELECT id FROM foundation.outbox_events WHERE event_type = 'P07_NOTIFICATION_RESERVE' AND payload->>'attemptId' = $1`,
      [attempt?.id],
    );
    expect(reserveRows).toHaveLength(0);
  });

  it('closes membership_notices in the same transaction for P07_MEMBERSHIP_REMOVED_NOTICE in Step 1', async () => {
    const gate = new RevocationRuntimeGate();
    const journal = new LocalDurableRevocationJournal();
    const audit = createHistoryAudit(fixture.runtime);
    const bootToken = randomUUID();
    await fixture.runtime.query(
      `UPDATE foundation.restore_reconciliation_state
          SET reconciled_watermark = 0,
              reconciled_at = clock_timestamp(),
              reconciled_db_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()),
              reconciled_postmaster_start = pg_catalog.pg_postmaster_start_time(),
              boot_token = $1::uuid,
              runtime_ready = true
        WHERE singleton = true`,
      [bootToken],
    );
    gate.markReady(bootToken);
    const owner = await seedBoundAccount(fixture, ring, keySlots, '+79997050311', { provider: 'TG' });
    const memberPhone = '+79997050312';
    const member = await seedBoundAccount(fixture, ring, keySlots, memberPhone, { provider: 'TG', withProof: false });

    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };
    const grpPorts = { ring, keySlots, gate, audit, journal };

    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) {
      throw new Error('Expected fresh invite');
    }
    const issuedAt = new Date(Date.now() - 2_000);
    const receivedAt = new Date(issuedAt.getTime() + 1_000);
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeProof(member.context, memberPhone, { issuedAt, receivedAt }) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, grpPorts, owner.context));
    await removeMember(fixture.runtime, grpPorts, {
      context: owner.context,
      targetIdentityId: member.identityId,
      idempotencyKey: randomUUID(),
      ifMatch: grp.compositionVersion,
      confirm: true,
    });

    const { rows: [notice] } = await fixture.runtime.query<{ id: string; outbox_event_id: string }>(
      `SELECT id, outbox_event_id FROM foundation.membership_notices WHERE target_endpoint_id = $1::uuid`,
      [member.endpointId],
    );
    expect(notice).toBeDefined();

    // Run handler once with TEMPORARY failure so Step 1 has a PENDING attempt (in_flight = false).
    const tempAdapter = createControllableAdapter({
      provider: 'TG',
      onSend: () =>
        Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 1000,
          failureKind: 'TEMPORARY',
        }),
    });
    const config = {
      adapters: createAdapterRegistry(new Map([[member.context.connectionId, tempAdapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(Date.now() - 60_000),
    };
    const store = createTestOutboxStore(fixture.runtime);
    const port = createWorkerNotificationPort(config);
    const handlers = port?.bind(store);
    const handler = handlers?.get('P07_MEMBERSHIP_REMOVED_NOTICE');
    expect(handler).toBeDefined();

    const lease = await store.claim(randomUUID(), ['P07_MEMBERSHIP_REMOVED_NOTICE'], 30_000);
    expect(lease?.id).toBe(notice?.outbox_event_id);
    if (!lease || !handler) {
      throw new Error('Expected lease and handler');
    }
    await handler(lease, new AbortController().signal);

    // Exhaust the outbox row.
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL
        WHERE id = $1::uuid`,
      [notice?.outbox_event_id],
    );

    const sweepRes = await settleExhaustedNotifications(fixture.runtime, config);
    expect(sweepRes.settledAttempts).toBe(1);

    const { rows: [attemptAfter] } = await fixture.runtime.query<{
      state: string;
      failure_code: string | null;
      settled_by: string | null;
    }>(
      `SELECT state, failure_code, settled_by
         FROM foundation.notification_attempts
        WHERE source_id = $1::uuid AND purpose = 'REMOVED_FROM_GROUP'`,
      [notice?.id],
    );
    expect(attemptAfter?.state).toBe('FAILED');
    expect(attemptAfter?.failure_code).toBe('QUEUE_EXHAUSTED');
    expect(attemptAfter?.settled_by).toBe('SWEEPER');

    const { rows: [noticeAfter] } = await fixture.runtime.query<{
      state: string;
      closed_at: Date | null;
    }>(
      `SELECT state, closed_at FROM foundation.membership_notices WHERE id = $1::uuid`,
      [notice?.id],
    );
    expect(noticeAfter?.state).toBe('FAILED');
    expect(noticeAfter?.closed_at).not.toBeNull();
  });

  it('[MUST-03] fails closed in settleExhaustedNotifications when gate is unready', async () => {
    const unreadyGate = new RevocationRuntimeGate();
    await expect(
      settleExhaustedNotifications(fixture.runtime, {
        adapters: createAdapterRegistry(new Map()),
        templates: createSyntheticTemplates(),
        gate: unreadyGate,
        notificationsSince: new Date(Date.now() - 60_000),
      }),
    ).rejects.toThrow();
  });

  it('[NIT-03] per-row lock timeout on one row does not abort remaining rows in step1Ids or step2Ids', async () => {
    const since = new Date(Date.now() - 30_000);
    const acc1 = await seedBoundAccount(fixture, ring, keySlots, '+79997050321', { provider: 'TG' });
    const req1 = await submitChannelRequest(fixture, ring, keySlots, basics, acc1.context, '+79997050321');
    const acc2 = await seedBoundAccount(fixture, ring, keySlots, '+79997050322', { provider: 'TG' });
    const req2 = await submitChannelRequest(fixture, ring, keySlots, basics, acc2.context, '+79997050322');

    // Step 2 rows (no attempts yet): req3 & req4.
    const acc3 = await seedBoundAccount(fixture, ring, keySlots, '+79997050323', { provider: 'TG' });
    const req3 = await submitChannelRequest(fixture, ring, keySlots, basics, acc3.context, '+79997050323');
    const acc4 = await seedBoundAccount(fixture, ring, keySlots, '+79997050324', { provider: 'TG' });
    const req4 = await submitChannelRequest(fixture, ring, keySlots, basics, acc4.context, '+79997050324');

    const tempAdapter = createControllableAdapter({
      provider: 'TG',
      onSend: () =>
        Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 1000,
          failureKind: 'TEMPORARY',
        }),
    });
    const { gate: localGate } = await initReadyGate(fixture);
    const config = {
      adapters: createAdapterRegistry(
        new Map([
          [acc1.context.connectionId, tempAdapter],
          [acc2.context.connectionId, tempAdapter],
        ]),
      ),
      templates: createSyntheticTemplates(),
      gate: localGate,
      notificationsSince: since,
    };

    const store = createTestOutboxStore(fixture.runtime);
    const port = createWorkerNotificationPort(config);
    const handler = port?.bind(store).get('REQUEST_EFFECT_RECORDED');
    if (!handler) {
      throw new Error('Expected REQUEST_EFFECT_RECORDED handler');
    }

    // Create PENDING attempts for req1 and req2, then mark their outbox rows FAILED (step1Ids).
    for (const reqId of [req1.receipt.requestId, req2.receipt.requestId]) {
      const lease = await store.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error(`Expected lease for ${reqId}`);
      }
      await handler(lease, new AbortController().signal);
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events
            SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL
          WHERE id = $1::uuid`,
        [lease.id],
      );
    }

    // Mark req3 and req4 outbox rows FAILED before attempt creation (step2Ids).
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET status = 'FAILED'
        WHERE payload->>'requestId' = ANY($1::text[])
          AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      [[req3.receipt.requestId, req4.receipt.requestId]],
    );

    const { rows: [att1] } = await fixture.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [req1.receipt.requestId],
    );
    const { rows: [outbox3] } = await fixture.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events WHERE payload->>'requestId' = $1 AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      [req3.receipt.requestId],
    );
    expect(att1).toBeDefined();
    expect(outbox3).toBeDefined();

    // Hold FOR UPDATE locks on att1 (step1) and outbox3 (step2) in a separate transaction.
    const locker = await fixture.runtime.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM foundation.notification_attempts WHERE id = $1::uuid FOR UPDATE', [att1?.id]);
      await locker.query('SELECT id FROM foundation.outbox_events WHERE id = $1::uuid FOR UPDATE', [outbox3?.id]);

      const poolWithLockTimeout: Pick<Pool, 'connect' | 'query'> = {
        query: ((text: string, values?: unknown[]) => fixture.runtime.query(text, values)) as Pool['query'],
        connect: async () => {
          const client = await fixture.runtime.connect();
          await client.query(`SET lock_timeout = '50ms'`);
          const origRelease = client.release.bind(client);
          client.release = (err?: Error | boolean) => {
            void client
              .query('RESET lock_timeout')
              .catch(() => undefined)
              .finally(() => {
                origRelease(err);
              });
          };
          return client;
        },
      };

      const resWhileLocked = await settleExhaustedNotifications(poolWithLockTimeout, config);
      expect(resWhileLocked.settledAttempts).toBe(1);
      expect(resWhileLocked.settledMissed).toBe(1);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }

    // After releasing locks, the previously blocked rows settle cleanly.
    const resAfterUnlock = await settleExhaustedNotifications(fixture.runtime, config);
    expect(resAfterUnlock.settledAttempts).toBe(1);
    expect(resAfterUnlock.settledMissed).toBe(1);
  });
});
