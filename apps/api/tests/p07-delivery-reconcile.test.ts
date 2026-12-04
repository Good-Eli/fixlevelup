/**
 * P07-05a · Delivery reconciliation (docs/P07-05-CONTRACT.md §4.2, §10).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { OUTBOX_MAX_ATTEMPTS } from '../src/infrastructure/outbox/outbox-store.js';
import { createNotificationHandlers, createWorkerNotificationPort } from '../src/notifications/index.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createSyntheticTemplates,
  createTestOutboxStore,
  createTestOutboxWorker,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05a · delivery reconciliation', () => {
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

  it('enqueues P07_NOTIFICATION_RECONCILE once and ONLY when both deliveryStatusQuery and reconciliationKeySupport are true', async () => {
    const combos = [
      { deliveryStatusQuery: true, reconciliationKeySupport: true, expectReconcile: true },
      { deliveryStatusQuery: true, reconciliationKeySupport: false, expectReconcile: false },
      { deliveryStatusQuery: false, reconciliationKeySupport: true, expectReconcile: false },
      { deliveryStatusQuery: false, reconciliationKeySupport: false, expectReconcile: false },
    ] as const;

    for (let i = 0; i < combos.length; i += 1) {
      const combo = combos[i];
      if (!combo) {
        continue;
      }
      const phone = `+7999705020${String(i)}`;
      const account = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
      const adapter = createControllableAdapter({
        provider: 'TG',
        deliveryStatusQuery: combo.deliveryStatusQuery,
        reconciliationKeySupport: combo.reconciliationKeySupport,
        onSend: () =>
          Promise.resolve({
            outcome: 'UNKNOWN',
            externalMessageId: null,
            retryAfterMs: null,
            failureKind: 'UNKNOWN_OUTCOME',
          }),
      });

      const submitRes = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, phone);

      const port = createWorkerNotificationPort({
        adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
      try {
        await worker.runOnce();
      } finally {
        await worker.stop();
      }

      const { rows: attempts } = await fixture.runtime.query<{ id: string; state: string }>(
        `SELECT id, state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [submitRes.receipt.requestId],
      );
      expect(attempts).toHaveLength(1);
      const attempt = attempts[0];
      expect(attempt?.state).toBe('UNKNOWN');

      const { rows: reconcileRows } = await fixture.runtime.query<{ id: string }>(
        `SELECT id
           FROM foundation.outbox_events
          WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
            AND payload->>'attemptId' = $1`,
        [attempt?.id],
      );
      expect(reconcileRows).toHaveLength(combo.expectReconcile ? 1 : 0);
    }
  });

  it('settles DELIVERED -> SENT (settled_by = RECONCILE), NOT_DELIVERED -> FAILED/NOT_DELIVERED + reserve, and keeps UNKNOWN without calling adapter.send', async () => {
    const cases = [
      { queryOutcome: 'DELIVERED' as const, expectedState: 'SENT', expectedFailure: null, expectReserve: false },
      {
        queryOutcome: 'NOT_DELIVERED' as const,
        expectedState: 'FAILED',
        expectedFailure: 'NOT_DELIVERED',
        expectReserve: true,
      },
      { queryOutcome: 'UNKNOWN' as const, expectedState: 'UNKNOWN', expectedFailure: null, expectReserve: false },
    ] as const;

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i];
      if (!testCase) {
        continue;
      }
      const phone = `+7999705021${String(i)}`;
      const account = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
      const adapter = createControllableAdapter({
        provider: 'TG',
        deliveryStatusQuery: true,
        reconciliationKeySupport: true,
        onSend: () =>
          Promise.resolve({
            outcome: 'UNKNOWN',
            externalMessageId: null,
            retryAfterMs: null,
            failureKind: 'UNKNOWN_OUTCOME',
          }),
        onQueryDelivery: () => Promise.resolve(testCase.queryOutcome),
      });

      const submitRes = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, phone);

      const port = createWorkerNotificationPort({
        adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
      try {
        await worker.runOnce();
        expect(adapter.sendCalls).toHaveLength(1);
        adapter.sendCalls.length = 0;

        const { rows: [attemptBefore] } = await fixture.runtime.query<{ id: string }>(
          `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
          [submitRes.receipt.requestId],
        );
        expect(attemptBefore).toBeDefined();

        // Advance reconcile window so worker can claim P07_NOTIFICATION_RECONCILE immediately.
        await fixture.migrator.query(
          `UPDATE foundation.outbox_events
              SET next_attempt_at = clock_timestamp()
            WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
              AND payload->>'attemptId' = $1`,
          [attemptBefore?.id],
        );

        await worker.runOnce();
      } finally {
        await worker.stop();
      }

      // Reconcile NEVER calls adapter.send.
      expect(adapter.sendCalls).toHaveLength(0);
      expect(adapter.queryCalls).toHaveLength(1);

      const { rows: [attemptAfter] } = await fixture.runtime.query<{
        id: string;
        state: string;
        failure_code: string | null;
        settled_by: string | null;
      }>(
        `SELECT id, state, failure_code, settled_by
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid`,
        [submitRes.receipt.requestId],
      );
      expect(attemptAfter?.state).toBe(testCase.expectedState);
      expect(attemptAfter?.failure_code).toBe(testCase.expectedFailure);
      if (testCase.queryOutcome === 'UNKNOWN') {
        expect(attemptAfter?.settled_by).toBe('SEND');
      } else {
        expect(attemptAfter?.settled_by).toBe('RECONCILE');
      }

      const { rows: reserveRows } = await fixture.runtime.query<{ id: string }>(
        `SELECT id
           FROM foundation.outbox_events
          WHERE event_type = 'P07_NOTIFICATION_RESERVE'
            AND payload->>'attemptId' = $1`,
        [attemptAfter?.id],
      );
      expect(reserveRows).toHaveLength(testCase.expectReserve ? 1 : 0);

      // Clean up any P07_NOTIFICATION_RESERVE left in PENDING so the next loop iteration claims its own row.
      if (testCase.expectReserve) {
        await fixture.migrator.query(
          `UPDATE foundation.outbox_events
              SET status = 'EXPANDED'
            WHERE event_type = 'P07_NOTIFICATION_RESERVE'
              AND payload->>'attemptId' = $1`,
          [attemptAfter?.id],
        );
      }
    }
  });

  it('[MUST-05] retries P07_NOTIFICATION_RECONCILE up to OUTBOX_MAX_ATTEMPTS when queryDelivery rejects, then completes leaving UNKNOWN', async () => {
    expect(OUTBOX_MAX_ATTEMPTS).toBe(3);
    const phone = '+79997050221';
    const account = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
    const adapter = createControllableAdapter({
      provider: 'TG',
      deliveryStatusQuery: true,
      reconciliationKeySupport: true,
      onSend: () =>
        Promise.resolve({
          outcome: 'UNKNOWN',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'UNKNOWN_OUTCOME',
        }),
      onQueryDelivery: () => Promise.reject(new Error('Synthetic queryDelivery failure')),
    });

    const submitRes = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, phone);

    const port = createWorkerNotificationPort({
      adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(Date.now() - 60_000),
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
    try {
      await worker.runOnce();
      const { rows: [attempt] } = await fixture.runtime.query<{ id: string; state: string }>(
        `SELECT id, state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [submitRes.receipt.requestId],
      );
      expect(attempt?.state).toBe('UNKNOWN');

      for (let attemptIdx = 1; attemptIdx <= OUTBOX_MAX_ATTEMPTS; attemptIdx += 1) {
        await fixture.migrator.query(
          `UPDATE foundation.outbox_events
              SET next_attempt_at = clock_timestamp()
            WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
              AND payload->>'attemptId' = $1`,
          [attempt?.id],
        );
        await worker.runOnce();

        const { rows: [reconcileRow] } = await fixture.runtime.query<{ status: string; attempt_count: number }>(
          `SELECT status, attempt_count
             FROM foundation.outbox_events
            WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
              AND payload->>'attemptId' = $1`,
          [attempt?.id],
        );
        expect(reconcileRow?.attempt_count).toBe(attemptIdx);
        expect(reconcileRow?.status).toBe(attemptIdx < OUTBOX_MAX_ATTEMPTS ? 'PENDING' : 'EXPANDED');
      }

      expect(adapter.queryCalls).toHaveLength(OUTBOX_MAX_ATTEMPTS);

      const { rows: [attemptAfter] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts WHERE id = $1::uuid`,
        [attempt?.id],
      );
      expect(attemptAfter?.state).toBe('UNKNOWN');
    } finally {
      await worker.stop();
    }
  });

  it('[MUST-05] keeps P07_NOTIFICATION_RECONCILE outbox_events in PENDING when signal is aborted before or during queryDelivery', async () => {
    const phone = '+79997050222';
    const account = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
    const abortDuringCtrl = new AbortController();
    const adapter = createControllableAdapter({
      provider: 'TG',
      deliveryStatusQuery: true,
      reconciliationKeySupport: true,
      onSend: () =>
        Promise.resolve({
          outcome: 'UNKNOWN',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'UNKNOWN_OUTCOME',
        }),
      onQueryDelivery: () => {
        abortDuringCtrl.abort();
        return Promise.reject(new Error('Aborted during queryDelivery'));
      },
    });

    const submitRes = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, phone);

    const config = {
      adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(Date.now() - 60_000),
    };
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: createWorkerNotificationPort(config) });
    try {
      await worker.runOnce();
    } finally {
      await worker.stop();
    }

    const { rows: [attempt] } = await fixture.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [submitRes.receipt.requestId],
    );
    expect(attempt).toBeDefined();

    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET next_attempt_at = clock_timestamp()
        WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
          AND payload->>'attemptId' = $1`,
      [attempt?.id],
    );

    const store = createTestOutboxStore(fixture.runtime);
    const handlers = createNotificationHandlers(store, config);
    const reconcileHandler = handlers.get('P07_NOTIFICATION_RECONCILE');
    expect(reconcileHandler).toBeDefined();
    if (!reconcileHandler) {
      throw new Error('Expected P07_NOTIFICATION_RECONCILE handler');
    }

    // Case A: signal already aborted before queryDelivery.
    const preAbortedCtrl = new AbortController();
    preAbortedCtrl.abort();
    const leaseBefore = await store.claim(randomUUID(), ['P07_NOTIFICATION_RECONCILE'], 30_000);
    expect(leaseBefore).toBeDefined();
    if (!leaseBefore) {
      throw new Error('Expected reconcile lease before');
    }
    const resBefore = await reconcileHandler(leaseBefore, preAbortedCtrl.signal);
    expect(resBefore).toBe('SETTLED');
    expect(adapter.queryCalls).toHaveLength(0);

    const { rows: [rowAfterPreAbort] } = await fixture.runtime.query<{ status: string }>(
      `SELECT status FROM foundation.outbox_events WHERE id = $1::uuid`,
      [leaseBefore.id],
    );
    expect(rowAfterPreAbort?.status).toBe('PENDING');

    // Case B: signal aborted during queryDelivery.
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = clock_timestamp()
        WHERE id = $1::uuid`,
      [leaseBefore.id],
    );
    const leaseDuring = await store.claim(randomUUID(), ['P07_NOTIFICATION_RECONCILE'], 30_000);
    expect(leaseDuring).toBeDefined();
    if (!leaseDuring) {
      throw new Error('Expected reconcile lease during');
    }
    const resDuring = await reconcileHandler(leaseDuring, abortDuringCtrl.signal);
    expect(resDuring).toBe('SETTLED');
    expect(adapter.queryCalls).toHaveLength(1);

    const { rows: [rowAfterDuringAbort] } = await fixture.runtime.query<{ status: string }>(
      `SELECT status FROM foundation.outbox_events WHERE id = $1::uuid`,
      [leaseDuring.id],
    );
    expect(rowAfterDuringAbort?.status).toBe('PENDING');

    // Clean up reconcile row so it does not linger in PENDING.
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET status = 'EXPANDED', lease_owner = NULL, lease_expires_at = NULL
        WHERE id = $1::uuid`,
      [leaseDuring.id],
    );
  });
});
