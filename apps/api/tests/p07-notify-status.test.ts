import { randomBytes, randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P05Context } from '../src/authz/authorization.service.js';
import { createWorkerNotificationPort } from '../src/notifications/index.js';
import type { Adapter } from '../src/notifications/ports.js';
import { readCard, readStaffUndeliveredNotifications } from '../src/requests/card/store.js';
import type { StaffEvidencePort } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { requestRow } from '../src/requests/intake/store.js';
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

p07DatabaseIntegration('P07-05a notification status transitions & out-of-order rules', () => {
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

  async function recordStaffStatusTransition(input: {
    readonly requestId: string;
    readonly version: number;
    readonly resultingStatus: string;
    readonly delayMs?: number;
  }): Promise<{ eventId: string; outboxId: string }> {
    const eventId = randomUUID();
    const correlationId = randomUUID();
    const auditId = randomUUID();
    const outboxId = randomUUID();
    const details = JSON.stringify({
      requestId: input.requestId,
      status: input.resultingStatus,
      version: input.version,
    });

    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.requests
            SET status = $2
          WHERE id = $1::uuid`,
        [input.requestId, input.resultingStatus],
      );
      await client.query(
        `INSERT INTO foundation.request_events
           (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_staff_id,
            resulting_version, correlation_id, details)
         VALUES ($1::uuid, $2::uuid, 'ChangeDetails', $3, 'ChangeDetails', $4, 'STAFF', $5::uuid, $6, $7::uuid, $8::jsonb)`,
        [
          eventId,
          input.requestId,
          `STAFF:${fixture.staffId}`,
          randomUUID(),
          fixture.staffId,
          input.version,
          correlationId,
          details,
        ],
      );
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1::uuid, 'ChangeDetails', $2::uuid, $3::jsonb)`,
        [auditId, correlationId, details],
      );
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, next_attempt_at)
         VALUES ($1::uuid, $2::uuid, 'REQUEST_EFFECT_RECORDED', $3::jsonb,
                 clock_timestamp() + ($4::int * interval '1 millisecond'))`,
        [
          outboxId,
          eventId,
          JSON.stringify({ requestId: input.requestId, version: input.version }),
          input.delayMs ?? 0,
        ],
      );
      await client.query(
        `INSERT INTO foundation.request_command_receipts
           (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid, 'ChangeDetails', 'hmac-2026-01', $5, $6, $7::uuid, $8::uuid)`,
        [
          eventId,
          input.requestId,
          input.version,
          correlationId,
          randomBytes(32),
          input.resultingStatus,
          auditId,
          outboxId,
        ],
      );
    });

    return { eventId, outboxId };
  }

  async function drainPendingOutbox(runOnce: () => Promise<void>): Promise<void> {
    for (;;) {
      const { rows: [row] } = await fixture.runtime.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM foundation.outbox_events
          WHERE status = 'PENDING'
            AND next_attempt_at <= clock_timestamp()
            AND event_type IN ('REQUEST_EFFECT_RECORDED', 'REQUEST_READY_FOR_ASSIGNMENT', 'REQUEST_CALLBACK_INTENT')`,
      );
      if (Number(row?.cnt ?? 0) === 0) {
        return;
      }
      await runOnce();
    }
  }

  async function getAttempts(requestId: string) {
    const { rows } = await fixture.runtime.query<{
      id: string;
      purpose: string;
      request_version: number | null;
      client_status: string | null;
      state: string;
    }>(
      `SELECT id, purpose, request_version, client_status, state
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid
        ORDER BY request_version ASC, created_at ASC`,
      [requestId],
    );
    return rows;
  }

  it('produces separate attempts for consecutive status transitions recorded before worker runs', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79003330001');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79003330001');

    await recordStaffStatusTransition({ requestId: submitted.receipt.requestId, version: 2, resultingStatus: 'MANAGER_REVIEW' });
    await recordStaffStatusTransition({ requestId: submitted.receipt.requestId, version: 3, resultingStatus: 'ASSIGNED' });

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

    const attempts = await getAttempts(submitted.receipt.requestId);
    expect(attempts.map(({ purpose, request_version, client_status, state }) => ({
      purpose,
      request_version,
      client_status,
      state,
    }))).toEqual([
      { purpose: 'REQUEST_ACCEPTED', request_version: 1, client_status: 'ACCEPTED', state: 'SENT' },
      { purpose: 'STATUS_CHANGED', request_version: 2, client_status: 'UNDER_REVIEW', state: 'SENT' },
      { purpose: 'STATUS_CHANGED', request_version: 3, client_status: 'IN_PROGRESS', state: 'SENT' },
    ]);
    expect(adapter.sendCalls).toHaveLength(3);
  });

  it('skips internal status transition with identical CLIENT_STATUS_MAP projection', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79003330002');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79003330002');

    // ASSIGNED -> IN_PROGRESS, ON_THE_WAY -> IN_PROGRESS (identical projection)
    await recordStaffStatusTransition({ requestId: submitted.receipt.requestId, version: 2, resultingStatus: 'ASSIGNED' });
    await recordStaffStatusTransition({ requestId: submitted.receipt.requestId, version: 3, resultingStatus: 'ON_THE_WAY' });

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

    const attempts = await getAttempts(submitted.receipt.requestId);
    expect(attempts.map(({ purpose, request_version, client_status, state }) => ({
      purpose,
      request_version,
      client_status,
      state,
    }))).toEqual([
      { purpose: 'REQUEST_ACCEPTED', request_version: 1, client_status: 'ACCEPTED', state: 'SENT' },
      { purpose: 'STATUS_CHANGED', request_version: 2, client_status: 'IN_PROGRESS', state: 'SENT' },
    ]);
    expect(adapter.sendCalls).toHaveLength(2);
  });

  it('reads status from request_command_receipts and ignores direct mutations to requests.status', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79003330003');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79003330003');
    await recordStaffStatusTransition({ requestId: submitted.receipt.requestId, version: 2, resultingStatus: 'MANAGER_REVIEW' });

    // Mutate requests.status directly to CLOSED before worker runs
    await fixture.basis(async (client) => {
      await client.query('ALTER TABLE foundation.requests DISABLE TRIGGER USER');
      await client.query(
        `UPDATE foundation.requests SET status = 'CLOSED' WHERE id = $1::uuid`,
        [submitted.receipt.requestId],
      );
      await client.query('ALTER TABLE foundation.requests ENABLE TRIGGER USER');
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

    const attempts = await getAttempts(submitted.receipt.requestId);
    expect(attempts.map(({ purpose, request_version, client_status, state }) => ({
      purpose,
      request_version,
      client_status,
      state,
    }))).toEqual([
      { purpose: 'REQUEST_ACCEPTED', request_version: 1, client_status: 'ACCEPTED', state: 'SENT' },
      { purpose: 'STATUS_CHANGED', request_version: 2, client_status: 'UNDER_REVIEW', state: 'SENT' },
    ]);
  });

  it('does not create older STATUS_CHANGED if higher request_version exists, but completes already-created PENDING attempt after RETRY', async () => {
    // Part A: older STATUS_CHANGED is NOT created when higher request_version STATUS_CHANGED already exists
    const accountA = await seedBoundAccount(fixture, ring, keySlots, '+79003330004');
    const submittedA = await submitChannelRequest(fixture, ring, keySlots, basics, accountA.context, '+79003330004');
    const v2 = await recordStaffStatusTransition({
      requestId: submittedA.receipt.requestId,
      version: 2,
      resultingStatus: 'MANAGER_REVIEW',
      delayMs: 3_600_000,
    });
    await recordStaffStatusTransition({
      requestId: submittedA.receipt.requestId,
      version: 3,
      resultingStatus: 'CLOSED',
    });

    const adapterA = createControllableAdapter({ provider: 'TG' });
    const portA = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[accountA.context.connectionId, adapterA]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const workerA = createTestOutboxWorker(fixture.runtime, { notifications: portA });

    // Process v1 and v3 first
    await drainPendingOutbox(workerA.runOnce);
    expect(adapterA.sendCalls).toHaveLength(2);

    // Make v2 claimable now -> should be skipped without creating an attempt
    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.outbox_events
            SET next_attempt_at = clock_timestamp() - interval '1 second'
          WHERE id = $1::uuid`,
        [v2.outboxId],
      );
    });
    await drainPendingOutbox(workerA.runOnce);
    await workerA.stop();

    const attemptsA = await getAttempts(submittedA.receipt.requestId);
    expect(attemptsA.map((a) => ({ version: a.request_version, status: a.client_status, state: a.state }))).toEqual([
      { version: 1, status: 'ACCEPTED', state: 'SENT' },
      { version: 3, status: 'CLOSED', state: 'SENT' },
    ]);

    // Part B: already-created PENDING attempt after RETRY still completes even after higher version STATUS_CHANGED is sent
    const accountB = await seedBoundAccount(fixture, ring, keySlots, '+79003330005');
    const submittedB = await submitChannelRequest(fixture, ring, keySlots, basics, accountB.context, '+79003330005');

    const adapterB = createControllableAdapter({ provider: 'TG' });
    const portB = createWorkerNotificationPort({
      notificationsSince: new Date(0),
      adapters: createAdapterRegistry(new Map<string, Adapter>([[accountB.context.connectionId, adapterB]])),
      templates: createSyntheticTemplates(),
      gate,
    });
    const workerB = createTestOutboxWorker(fixture.runtime, { notifications: portB });

    // Process v1 -> SENT
    await drainPendingOutbox(workerB.runOnce);

    // Record v2 and fail temporarily -> creates PENDING attempt (in_flight=false) and puts outbox in RETRY
    const v2b = await recordStaffStatusTransition({
      requestId: submittedB.receipt.requestId,
      version: 2,
      resultingStatus: 'MANAGER_REVIEW',
    });
    adapterB.setOnSend(() => Promise.resolve({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: 10,
      failureKind: 'TEMPORARY',
    }));
    await drainPendingOutbox(workerB.runOnce);

    // Record v3 and switch adapter to SENT -> v3 is sent
    await recordStaffStatusTransition({
      requestId: submittedB.receipt.requestId,
      version: 3,
      resultingStatus: 'CLOSED',
    });
    adapterB.setOnSend(() => Promise.resolve({
      outcome: 'SENT',
      externalMessageId: `ext-${randomUUID().slice(0, 8)}`,
      retryAfterMs: null,
      failureKind: null,
    }));
    await drainPendingOutbox(workerB.runOnce);

    // Now make v2b immediately claimable -> already-created PENDING attempt completes to SENT
    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.outbox_events
            SET next_attempt_at = clock_timestamp() - interval '1 second'
          WHERE id = $1::uuid`,
        [v2b.outboxId],
      );
    });
    await drainPendingOutbox(workerB.runOnce);
    await workerB.stop();

    const attemptsB = await getAttempts(submittedB.receipt.requestId);
    expect(attemptsB.map((a) => ({ version: a.request_version, status: a.client_status, state: a.state }))).toEqual([
      { version: 1, status: 'ACCEPTED', state: 'SENT' },
      { version: 2, status: 'UNDER_REVIEW', state: 'SENT' },
      { version: 3, status: 'CLOSED', state: 'SENT' },
    ]);
  });

  function makeStaffContext(
    client: PoolClient,
    options?: { readonly cityAuthorized?: boolean; readonly hasReadGrant?: boolean },
  ): P05Context {
    const cityAuthorized = options?.cityAuthorized ?? true;
    const hasReadGrant = options?.hasReadGrant ?? true;
    return {
      client,
      staffId: fixture.staffId,
      sessionId: randomUUID(),
      role: { id: randomUUID(), code: 'CITY_ADMIN', type: 'SYSTEM' },
      cityIds: [fixture.cityId],
      authorizeCity: () => (cityAuthorized ? Promise.resolve() : Promise.reject(new NotFoundException())),
      hasCityGrant: () => Promise.resolve(hasReadGrant),
      recheck: () => Promise.resolve(new Date()),
    };
  }

  it('[MUST-02] readStaffUndeliveredNotifications enforces authz, UUID validation, MANUAL openRegistry, strips recipientIdentityId, and readCard toggles undeliveredNotifications', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79003330099');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79003330099');
    const requestId = submitted.receipt.requestId;

    // Produce a FAILED attempt (NO_ENDPOINT / PRECHECK) so undeliveredNotifications is non-empty
    const adapter = createControllableAdapter({
      provider: 'TG',
      onSend: () => Promise.resolve({
        outcome: 'FAILED' as const,
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'PERMANENT' as const,
      }),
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

    // 1. Non-UUID requestId -> 400 INVALID_REQUEST
    await fixture.asRuntime(async (client) => {
      const staff = makeStaffContext(client);
      await expect(readStaffUndeliveredNotifications(staff, 'not-a-uuid')).rejects.toSatisfy(
        (err: unknown) => err instanceof RequestFailure && err.code === 'INVALID_REQUEST' && err.getStatus() === 400,
      );
    });

    // 2. Foreign-city staff -> 404 NOT_FOUND
    await fixture.asRuntime(async (client) => {
      const foreignStaff = makeStaffContext(client, { cityAuthorized: false });
      await expect(readStaffUndeliveredNotifications(foreignStaff, requestId)).rejects.toSatisfy(
        (err: unknown) => err instanceof RequestFailure && err.code === 'NOT_FOUND' && err.getStatus() === 404,
      );
    });

    // 3. Same-city staff -> returns items stripped of recipientIdentityId
    await fixture.asRuntime(async (client) => {
      const staff = makeStaffContext(client);
      const res = await readStaffUndeliveredNotifications(staff, requestId);
      expect(res.items).toHaveLength(1);
      expect('recipientIdentityId' in (res.items[0] as unknown as Record<string, unknown>)).toBe(false);
      expect(res.items[0]).toMatchObject({
        purpose: 'REQUEST_ACCEPTED',
        attemptKind: 'PRIMARY',
        state: 'FAILED',
      });
    });

    // 4. readCard default omits undeliveredNotifications; opt-in includes it
    await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, requestId, false);
      if (!row) {
        throw new Error(`Missing request ${requestId}`);
      }
      const defaultCard = await readCard(client, row, true);
      expect('undeliveredNotifications' in defaultCard).toBe(false);

      const cardWithUndelivered = await readCard(client, row, true, { includeUndeliveredNotifications: true });
      expect(cardWithUndelivered.undeliveredNotifications).toHaveLength(1);
      expect('recipientIdentityId' in (cardWithUndelivered.undeliveredNotifications?.[0] as unknown as Record<string, unknown>)).toBe(false);
    });

    // 5. MANUAL request enforces openRegistry
    const manualEvidenceId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.request_staff_evidence (id, request_id, purpose, staff_id, procedure_revision, valid_until)
         VALUES ($1::uuid, $2::uuid, 'MANUAL_INTAKE', $3::uuid, 'proc-v1', clock_timestamp() + interval '1 hour')`,
        [manualEvidenceId, requestId, fixture.staffId],
      );
    });

    await fixture.asRuntime(async (client) => {
      const staff = makeStaffContext(client);
      const portWithoutOpenRegistry: StaffEvidencePort = {
        verify: () => Promise.resolve(undefined),
        isCurrent: () => Promise.resolve(true),
      };
      await expect(
        readStaffUndeliveredNotifications(staff, requestId, true, portWithoutOpenRegistry),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RequestFailure && err.code === 'NOT_READY' && err.getStatus() === 503,
      );

      const portWithRevokedRegistry: StaffEvidencePort = {
        verify: () => Promise.resolve(undefined),
        isCurrent: () => Promise.resolve(true),
        openRegistry: () => Promise.resolve(() => false),
      };
      const revoked = await readStaffUndeliveredNotifications(staff, requestId, true, portWithRevokedRegistry);
      expect(revoked.items).toEqual([]);

      const portWithLiveRegistry: StaffEvidencePort = {
        verify: () => Promise.resolve(undefined),
        isCurrent: () => Promise.resolve(true),
        openRegistry: () => Promise.resolve(() => true),
      };
      const live = await readStaffUndeliveredNotifications(staff, requestId, true, portWithLiveRegistry);
      expect(live.items).toHaveLength(1);

      // [SHOULD-R2-03] Non-UUID requestId returns 400 INVALID_REQUEST (not 503 22P02)
      await expect(
        readStaffUndeliveredNotifications(staff, 'not-a-uuid', true, portWithLiveRegistry),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RequestFailure && err.code === 'INVALID_REQUEST' && err.getStatus() === 400,
      );
    });
  });
});
