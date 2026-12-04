/**
 * P07-05a · Outbox backlog cutoff & disabled notification port (docs/P07-05-CONTRACT.md §3.7, §4.2, §10).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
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

p07DatabaseIntegration('P07-05a · outbox backlog & disabled notification port', () => {
  let fixture: P07Fixture;
  let gate: RevocationRuntimeGate;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots();

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate } = await initReadyGate(fixture));
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('returns undefined from createWorkerNotificationPort and empty map from createNotificationHandlers when notificationsSince is undefined', () => {
    const adapter = createControllableAdapter();
    const port = createWorkerNotificationPort({
      adapters: createAdapterRegistry(new Map()),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: undefined,
    });
    expect(port).toBeUndefined();

    const store = createTestOutboxStore(fixture.runtime);
    const handlers = createNotificationHandlers(store, {
      adapters: createAdapterRegistry(new Map([['unused', adapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: undefined,
    });
    expect(handlers.size).toBe(0);
  });

  it('completes outbox rows with created_at < notificationsSince without creating notification attempts', async () => {
    const basics = await seedCatalogBasics(fixture);
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79997050101', { provider: 'TG' });
    const adapter = createControllableAdapter({ provider: 'TG' });

    const submitRes = await submitChannelRequest(
      fixture,
      ring,
      keySlots,
      basics,
      account.context,
      '+79997050101',
    );

    // Move the outbox row's created_at into the past relative to notificationsSince.
    const cutoff = new Date();
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET created_at = $2::timestamptz - interval '10 minutes'
        WHERE payload->>'requestId' = $1`,
      [submitRes.receipt.requestId, cutoff.toISOString()],
    );

    const port = createWorkerNotificationPort({
      adapters: createAdapterRegistry(new Map([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: cutoff,
    });
    expect(port).toBeDefined();

    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
    try {
      await worker.runOnce();
      await worker.runOnce();
    } finally {
      await worker.stop();
    }

    expect(adapter.sendCalls).toHaveLength(0);

    const { rows: outboxRows } = await fixture.runtime.query<{ status: string }>(
      `SELECT status
         FROM foundation.outbox_events
        WHERE payload->>'requestId' = $1
          AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      [submitRes.receipt.requestId],
    );
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]?.status).toBe('EXPANDED');

    const { rows: attemptRows } = await fixture.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [submitRes.receipt.requestId],
    );
    expect(attemptRows).toHaveLength(0);
  });
});
