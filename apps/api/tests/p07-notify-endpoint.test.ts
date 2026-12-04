import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createWorkerNotificationPort } from '../src/notifications/index.js';
import type { Adapter } from '../src/notifications/ports.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createSyntheticTemplates,
  createTestOutboxWorker,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07-05a endpoint selection & D77 reselection', () => {
  let fixture: P07Fixture;
  let close: (() => Promise<void>) | undefined;
  let ring: ReturnType<typeof createP0705Keyring>;
  let keySlots: ReturnType<typeof createMemoryKeySlots>;
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;
  let gate: Awaited<ReturnType<typeof initReadyGate>>['gate'];

  beforeAll(async () => {
    fixture = await startP07Database();
    close = () => fixture.close();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    basics = await seedCatalogBasics(fixture);
    ({ gate } = await initReadyGate(fixture));
  });

  afterAll(async () => {
    await close?.();
  });

  async function addEndpointBinding(input: {
    readonly endpointId?: string;
    readonly connectionId: string;
    readonly identityId: string;
    readonly subject: string;
    readonly mode: 'ALLOWED' | 'LOCAL_ONLY';
    readonly lastSeenAt: Date;
    readonly bindingVersion?: number;
  }): Promise<{ endpointId: string; bindingId: string }> {
    const endpointId = input.endpointId ?? randomUUID();
    const bindingId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state, last_seen_at)
         VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE', $4)`,
        [endpointId, input.connectionId, input.subject, input.lastSeenAt],
      );
    });
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'ACTIVE', $5, $6, NULL)`,
        [
          bindingId,
          endpointId,
          input.identityId,
          input.bindingVersion ?? 1,
          input.mode,
          input.mode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null,
        ],
      );
    });
    return { endpointId, bindingId };
  }

  async function revokeBinding(bindingId: string): Promise<void> {
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.endpoint_bindings
            SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'USER_UNLINKED'
          WHERE id = $1::uuid`,
        [bindingId],
      );
    });
  }

  async function drainPendingOutbox(runOnce: () => Promise<void>): Promise<void> {
    for (;;) {
      const { rows: [row] } = await fixture.runtime.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM foundation.outbox_events
          WHERE status = 'PENDING'
            AND next_attempt_at <= clock_timestamp()
            AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      );
      if (Number(row?.cnt ?? 0) === 0) {
        return;
      }
      await runOnce();
    }
  }

  it('D77: selects new ACTIVE ALLOWED endpoint on same connectionId by highest last_seen_at, tie-break id ASC', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79002220001');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79002220001');

    // Revoke original binding
    await revokeBinding(account.bindingId);

    // Add two ALLOWED endpoints with different last_seen_at
    const older = await addEndpointBinding({
      connectionId: account.context.connectionId,
      identityId: account.identityId,
      subject: `tg-older-${randomUUID().slice(0, 6)}`,
      mode: 'ALLOWED',
      lastSeenAt: new Date(Date.now() - 600_000),
    });
    const newer = await addEndpointBinding({
      connectionId: account.context.connectionId,
      identityId: account.identityId,
      subject: `tg-newer-${randomUUID().slice(0, 6)}`,
      mode: 'ALLOWED',
      lastSeenAt: new Date(Date.now() - 10_000),
      bindingVersion: 3,
    });
    expect(older.endpointId).not.toBe(newer.endpointId);

    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    expect(adapter.sendCalls).toHaveLength(1);
    expect(adapter.sendCalls[0]?.route.endpointId).toBe(newer.endpointId);

    // Verify tie-break id ASC when last_seen_at is identical
    const account2 = await seedBoundAccount(fixture, ring, keySlots, '+79002220002');
    const submitted2 = await submitChannelRequest(fixture, ring, keySlots, basics, account2.context, '+79002220002');
    await revokeBinding(account2.bindingId);

    const tieTime = new Date(Date.now() - 5_000);
    const idA = '00000000-0000-4000-8000-000000000001';
    const idB = '00000000-0000-4000-8000-000000000002';
    // Insert larger UUID first to ensure ORDER BY id ASC picks idA, not insertion order
    await addEndpointBinding({
      endpointId: idB,
      connectionId: account2.context.connectionId,
      identityId: account2.identityId,
      subject: 'tg-tie-b',
      mode: 'ALLOWED',
      lastSeenAt: tieTime,
    });
    await addEndpointBinding({
      endpointId: idA,
      connectionId: account2.context.connectionId,
      identityId: account2.identityId,
      subject: 'tg-tie-a',
      mode: 'ALLOWED',
      lastSeenAt: tieTime,
    });

    const adapter2 = createControllableAdapter({ provider: 'TG' });
    const port2 = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account2.context.connectionId, adapter2]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker2 = createTestOutboxWorker(fixture.runtime, { notifications: port2 });
    await drainPendingOutbox(worker2.runOnce);
    await worker2.stop();

    expect(adapter2.sendCalls).toHaveLength(1);
    expect(adapter2.sendCalls[0]?.route.endpointId).toBe(idA);
    expect(submitted.receipt.requestId).not.toBe(submitted2.receipt.requestId);
  });

  it('LOCAL_ONLY binding on new endpoint is NOT eligible -> NO_ENDPOINT', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79002220003');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79002220003');
    await revokeBinding(account.bindingId);

    await addEndpointBinding({
      connectionId: account.context.connectionId,
      identityId: account.identityId,
      subject: `tg-local-${randomUUID().slice(0, 6)}`,
      mode: 'LOCAL_ONLY',
      lastSeenAt: new Date(),
    });

    const adapter = createControllableAdapter({ provider: 'TG' });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    expect(adapter.sendCalls).toHaveLength(0);
    const { rows: [attempt] } = await fixture.runtime.query<{
      state: string;
      failure_code: string | null;
      settled_by: string | null;
      endpoint_id: string | null;
    }>(
      `SELECT state, failure_code, settled_by, endpoint_id
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid`,
      [submitted.receipt.requestId],
    );
    expect(attempt).toEqual({
      state: 'FAILED',
      failure_code: 'NO_ENDPOINT',
      settled_by: 'PRECHECK',
      endpoint_id: null,
    });
  });

  it('reuses same PRIMARY attempt and reconciliation_key when endpoint changes between RETRY claims, and populates SendRoute per §3.3', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79002220004');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79002220004');

    const adapter = createControllableAdapter({
      provider: 'TG',
      onSend: () => Promise.resolve({
        outcome: 'FAILED' as const,
        externalMessageId: null,
        retryAfterMs: 10,
        failureKind: 'TEMPORARY' as const,
      }),
    });
    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });

    // First attempt fails with TEMPORARY -> RETRY, attempt remains PENDING with in_flight=false
    await drainPendingOutbox(worker.runOnce);
    expect(adapter.sendCalls).toHaveLength(1);
    expect(adapter.sendCalls[0]?.route.endpointId).toBe(account.endpointId);

    const { rows: [firstAttempt] } = await fixture.runtime.query<{
      id: string;
      state: string;
      in_flight: boolean;
      endpoint_id: string | null;
      reconciliation_key: string;
    }>(
      `SELECT id, state, in_flight, endpoint_id, reconciliation_key
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid`,
      [submitted.receipt.requestId],
    );
    expect(firstAttempt?.state).toBe('PENDING');
    expect(firstAttempt?.in_flight).toBe(false);
    expect(firstAttempt?.endpoint_id).toBe(account.endpointId);

    // Revoke original endpoint and bind a new ALLOWED endpoint with binding_version = 4
    await revokeBinding(account.bindingId);
    const newSubject = `tg-reselect-${randomUUID().slice(0, 6)}`;
    const replacement = await addEndpointBinding({
      connectionId: account.context.connectionId,
      identityId: account.identityId,
      subject: newSubject,
      mode: 'ALLOWED',
      lastSeenAt: new Date(),
      bindingVersion: 4,
    });

    // Make outbox row immediately claimable and switch adapter to SENT
    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.outbox_events
            SET next_attempt_at = clock_timestamp() - interval '1 second'
          WHERE status = 'PENDING' AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      );
    });
    adapter.setOnSend(() => Promise.resolve({
      outcome: 'SENT',
      externalMessageId: 'ext-reselected-1',
      retryAfterMs: null,
      failureKind: null,
    }));

    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    const { rows: allAttempts } = await fixture.runtime.query<{
      id: string;
      attempt_kind: string;
      state: string;
      endpoint_id: string | null;
      binding_id: string | null;
      reconciliation_key: string;
    }>(
      `SELECT id, attempt_kind, state, endpoint_id, binding_id, reconciliation_key
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid`,
      [submitted.receipt.requestId],
    );
    expect(allAttempts).toHaveLength(1);
    expect(allAttempts[0]).toEqual({
      id: firstAttempt?.id,
      attempt_kind: 'PRIMARY',
      state: 'SENT',
      endpoint_id: replacement.endpointId,
      binding_id: replacement.bindingId,
      reconciliation_key: firstAttempt?.reconciliation_key,
    });

    expect(adapter.sendCalls).toHaveLength(2);
    expect(adapter.sendCalls[1]?.route).toEqual({
      provider: 'TG',
      connectionId: account.context.connectionId,
      endpointId: replacement.endpointId,
      address: newSubject,
      purpose: 'SERVICE',
      routingGeneration: 4,
      idempotencyRef: firstAttempt?.reconciliation_key,
    });
  });

  it('rejects endpoint change once in_flight = true', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79002220005');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79002220005');
    const alt = await addEndpointBinding({
      connectionId: account.context.connectionId,
      identityId: account.identityId,
      subject: `tg-alt-${randomUUID().slice(0, 6)}`,
      mode: 'ALLOWED',
      lastSeenAt: new Date(Date.now() - 10_000),
    });

    let attemptIdDuringSend: string | undefined;
    let updateSqlStateDuringSend: string | undefined;

    const adapter = createControllableAdapter({
      provider: 'TG',
      onSend: async () => {
        const { rows: [row] } = await fixture.runtime.query<{ id: string; in_flight: boolean }>(
          `SELECT id, in_flight
             FROM foundation.notification_attempts
            WHERE request_id = $1::uuid`,
          [submitted.receipt.requestId],
        );
        attemptIdDuringSend = row?.id;
        expect(row?.in_flight).toBe(true);

        updateSqlStateDuringSend = await fixture.asRuntimeTrial(async (client) => {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET endpoint_id = $2::uuid, binding_id = $3::uuid
              WHERE id = $1::uuid`,
            [row?.id, alt.endpointId, alt.bindingId],
          );
        });

        return {
          outcome: 'SENT',
          externalMessageId: 'ext-inflight-1',
          retryAfterMs: null,
          failureKind: null,
        };
      },
    });

    const port = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[account.context.connectionId, adapter]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const worker = createTestOutboxWorker(fixture.runtime, { notifications: port });
    await drainPendingOutbox(worker.runOnce);
    await worker.stop();

    expect(attemptIdDuringSend).toBeDefined();
    expect(updateSqlStateDuringSend).toBe('23514');
  });
});
