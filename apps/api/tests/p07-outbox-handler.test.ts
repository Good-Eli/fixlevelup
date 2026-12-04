/**
 * P07-05a · Outbox handler 3-phase protocol, two-worker recovery, E1 budget & retries
 * (docs/P07-05-CONTRACT.md §4.2, §10; docs/P07-05-AUDIT.md E1).
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { recordAuditInTx } from '../src/history/access/audit.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { OUTBOX_MAX_ATTEMPTS, OutboxStore } from '../src/infrastructure/outbox/outbox-store.js';
import {
  createNotificationHandlers,
  createWorkerNotificationPort,
  normalizeTimingConfig,
} from '../src/notifications/index.js';
import { numberDigest } from '../src/requests/identity/number.js';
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
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05a · outbox handler 3-phase protocol', () => {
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
  }, 20_000);

  it('handles failure before A, between A and B, between B and C, inside C, and lease lost in C without duplicate adapter.send', async () => {
    // 1) Failure before A (lease expired before withLease in Phase A)
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050401', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050401');

      const store = createTestOutboxStore(fixture.runtime);
      const handlers = createNotificationHandlers(store, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const lease = await store.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      expect(lease).toBeDefined();
      if (!lease) {
        throw new Error('Expected lease');
      }

      // Expire lease before Phase A runs.
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events
            SET lease_expires_at = clock_timestamp() - interval '1 second'
          WHERE id = $1::uuid`,
        [lease.id],
      );

      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      const outcome = await handler(lease, new AbortController().signal);
      expect(outcome).toBe('SETTLED');
      expect(adapter.sendCalls).toHaveLength(0);

      // Next worker claims and sends once.
      const worker = createTestOutboxWorker(fixture.runtime, {
        notifications: createWorkerNotificationPort({
          adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
          templates: createSyntheticTemplates(),
        gate,
          notificationsSince: new Date(Date.now() - 60_000),
        }),
      });
      try {
        await worker.runOnce();
      } finally {
        await worker.stop();
      }
      expect(adapter.sendCalls).toHaveLength(1);
      const { rows: [att] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('SENT');
    }

    // 2) Failure between A and B (signal aborted after Phase A commits in_flight = true)
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050402', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050402');

      const baseStore = createTestOutboxStore(fixture.runtime);
      const abortCtrl = new AbortController();
      let phaseACount = 0;
      const wrappedStore: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, baseStore, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          const res = await baseStore.withLease(lease, work, options);
          if (phaseACount === 0) {
            phaseACount += 1;
            abortCtrl.abort();
          }
          return res;
        },
      });

      const handlers = createNotificationHandlers(wrappedStore, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const lease = await baseStore.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error('Expected lease');
      }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      const outcome = await handler(lease, abortCtrl.signal);
      expect(outcome).toBe('SETTLED');
      expect(adapter.sendCalls).toHaveLength(0);

      // Reset in_flight = false verified; expire lease so second worker sends once.
      const { rows: [attMid] } = await fixture.runtime.query<{ state: string; in_flight: boolean }>(
        `SELECT state, in_flight FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(attMid?.state).toBe('PENDING');
      expect(attMid?.in_flight).toBe(false);

      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [lease.id],
      );
      const worker = createTestOutboxWorker(fixture.runtime, {
        notifications: createWorkerNotificationPort({
          adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
          templates: createSyntheticTemplates(),
        gate,
          notificationsSince: new Date(Date.now() - 60_000),
        }),
      });
      try {
        await worker.runOnce();
      } finally {
        await worker.stop();
      }
      expect(adapter.sendCalls).toHaveLength(1);
    }

    // 3) Failure between B and C (lease expires during send before Phase C)
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050403', { provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050403');
      const adapter = createControllableAdapter({
        provider: 'TG',
        onSend: async () => {
          await fixture.migrator.query(
            `UPDATE foundation.outbox_events
                SET lease_expires_at = clock_timestamp() - interval '1 second'
              WHERE payload->>'requestId' = $1`,
            [req.receipt.requestId],
          );
          return { outcome: 'SENT', externalMessageId: 'ext-bc', retryAfterMs: null, failureKind: null };
        },
      });
      const worker = createTestOutboxWorker(fixture.runtime, {
        notifications: createWorkerNotificationPort({
          adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
          templates: createSyntheticTemplates(),
        gate,
          notificationsSince: new Date(Date.now() - 60_000),
        }),
      });
      try {
        await worker.runOnce();
        expect(adapter.sendCalls).toHaveLength(1);
        // Second run recovers in_flight=true -> UNKNOWN (RECOVERY) without calling send again.
        await worker.runOnce();
      } finally {
        await worker.stop();
      }
      expect(adapter.sendCalls).toHaveLength(1);
      const { rows: [att] } = await fixture.runtime.query<{ state: string; settled_by: string | null }>(
        `SELECT state, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('UNKNOWN');
      expect(att?.settled_by).toBe('RECOVERY');
    }

    // 4) Failure inside C (Phase C throws)
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050404', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050404');

      const baseStore = createTestOutboxStore(fixture.runtime);
      let callIdx = 0;
      const wrappedStore: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, baseStore, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          callIdx += 1;
          if (callIdx === 2) {
            throw new Error('Synthetic Phase C failure');
          }
          return baseStore.withLease(lease, work, options);
        },
      });

      const worker = createTestOutboxWorker(fixture.runtime, {
        notifications: createWorkerNotificationPort({
          adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
          templates: createSyntheticTemplates(),
        gate,
          notificationsSince: new Date(Date.now() - 60_000),
        }),
      });
      const handlers = createNotificationHandlers(wrappedStore, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const lease = await baseStore.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error('Expected lease');
      }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      await expect(handler(lease, new AbortController().signal)).rejects.toThrow('Synthetic Phase C failure');
      expect(adapter.sendCalls).toHaveLength(1);

      // Expire lease & let worker recover without duplicate send.
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [lease.id],
      );
      try {
        await worker.runOnce();
      } finally {
        await worker.stop();
      }
      expect(adapter.sendCalls).toHaveLength(1);
      const { rows: [att] } = await fixture.runtime.query<{ state: string; settled_by: string | null }>(
        `SELECT state, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('UNKNOWN');
      expect(att?.settled_by).toBe('RECOVERY');
    }

    // 5) Lease lost in C (lease_generation changed inside Phase C before COMPLETE)
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050405', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050405');

      const baseStore = createTestOutboxStore(fixture.runtime);
      let callIdx = 0;
      const wrappedStore: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, baseStore, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          callIdx += 1;
          if (callIdx === 2) {
            return baseStore.withLease(
              lease,
              async (client) => {
                const res = await work(client);
                // Steal lease inside Phase C on the same tx client before COMPLETE check.
                await client.query(
                  `UPDATE foundation.outbox_events SET lease_generation = lease_generation + 1 WHERE id = $1::uuid`,
                  [lease.id],
                );
                return res;
              },
              options,
            );
          }
          return baseStore.withLease(lease, work, options);
        },
      });

      const handlers = createNotificationHandlers(wrappedStore, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      });
      const lease = await baseStore.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error('Expected lease');
      }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      await handler(lease, new AbortController().signal);
      expect(adapter.sendCalls).toHaveLength(1);

      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [lease.id],
      );
      const worker = createTestOutboxWorker(fixture.runtime, {
        notifications: createWorkerNotificationPort({
          adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
          templates: createSyntheticTemplates(),
        gate,
          notificationsSince: new Date(Date.now() - 60_000),
        }),
      });
      try {
        await worker.runOnce();
      } finally {
        await worker.stop();
      }
      expect(adapter.sendCalls).toHaveLength(1);
      const { rows: [att] } = await fixture.runtime.query<{ state: string; settled_by: string | null }>(
        `SELECT state, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('UNKNOWN');
      expect(att?.settled_by).toBe('RECOVERY');
    }
  }, 30_000);

  it('handles two-worker pause between A and B > leaseRemainingMs - sendGuardMarginMs: recovery -> reconcile NOT_DELIVERED -> single RESERVE', async () => {
    const phone = '+79997050410';
    // Primary on TG (ALLOWED), Reserve on MAX (ALLOWED / EXPLICIT_CONSENT).
    const tgAcc = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', mode: 'ALLOWED' });
    const maxConnId = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
    const maxEndpointId = randomUUID();
    const maxBindingId = randomUUID();
    const crossDocId = randomUUID();
    const crossDocVerId = randomUUID();
    const crossConsentId = randomUUID();
    const dig = numberDigest(ring, 'SYNTHETIC', phone);

    await fixture.basis(async (client) => {
      const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for P07-05 test.';
      await client.query(
        `INSERT INTO foundation.legal_documents (id, purpose, kind)
         VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
        [crossDocId],
      );
      await client.query(
        `INSERT INTO foundation.legal_document_versions
           (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
         VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Synthetic Cross-Channel Consent', $3,
                 encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:p07', $4)`,
        [crossDocVerId, crossDocId, body, fixture.staffId],
      );
      await client.query(
        `UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`,
        [crossDocId, crossDocVerId],
      );
    });

    // Bind second messenger (MAX) to the same identity and enable reserve.
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [maxEndpointId, maxConnId, `max-${randomUUID().slice(0, 8)}`],
      );
      const initialBindingId = randomUUID();
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1, $2, $3, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [initialBindingId, maxEndpointId, tgAcc.identityId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         SELECT $1, $2, v.document_id, v.id, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', v.legal_basis, 'CHANNEL', $4
           FROM foundation.legal_document_versions v WHERE v.id = $3`,
        [crossConsentId, maxEndpointId, crossDocVerId, randomUUID()],
      );
      await client.query(
        `UPDATE foundation.endpoint_bindings
            SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'CONSENT_CHANGED'
          WHERE id = $1::uuid`,
        [initialBindingId],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4)`,
        [maxBindingId, maxEndpointId, tgAcc.identityId, crossConsentId],
      );
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
         VALUES ($1, $2, $3, 'MAX_BOT_CONTACT', $4, $5, 'MAX_BOT_HMAC',
                 clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
        [randomUUID(), maxConnId, maxEndpointId, dig.digest, createHash('sha256').update(`max-proof-${maxEndpointId}`).digest('hex')],
      );
      const auditId = await recordAuditInTx(client, 'P07_NOTIFICATION_SETTINGS_UPDATED', randomUUID(), {
        reserveOptIn: true,
      });
      await client.query(
        `INSERT INTO foundation.identity_notification_settings
           (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id)
         VALUES ($1, true, 1, $2, $3)`,
        [tgAcc.identityId, maxEndpointId, auditId],
      );
    });

    const tgAdapter = createControllableAdapter({
      provider: 'TG',
      deliveryStatusQuery: true,
      reconciliationKeySupport: true,
      onQueryDelivery: () => Promise.resolve('NOT_DELIVERED'),
    });
    const maxAdapter = createControllableAdapter({ provider: 'MAX' });
    const timing = {
      leaseMs: 400,
      sendGuardMarginMs: 100,
      sendTimeoutMs: 250,
      reconcileDelayMs: 700,
    } as const;
    const config = {
      adapters: createAdapterRegistry(
        new Map([
          [tgAcc.context.connectionId, tgAdapter],
          [maxConnId, maxAdapter],
        ]),
      ),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(Date.now() - 60_000),
      timing,
    };

    const req = await submitChannelRequest(fixture, ring, keySlots, basics, tgAcc.context, phone);

    // Worker 1: pause 450ms between Phase A and Phase B (> leaseRemainingMs - sendGuardMarginMs and > leaseMs).
    const store1 = createTestOutboxStore(fixture.runtime);
    let paused = false;
    const wrappedStore1: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, store1, {
      withLease: async (
        lease: Parameters<OutboxStore['withLease']>[0],
        work: Parameters<OutboxStore['withLease']>[1],
        options?: Parameters<OutboxStore['withLease']>[2],
      ) => {
        const res = await store1.withLease(lease, work, options);
        if (!paused && res.owned && res.value !== undefined) {
          paused = true;
          await new Promise((resolve) => setTimeout(resolve, 450));
        }
        return res;
      },
    });
    const handlers1 = createNotificationHandlers(wrappedStore1, config);
    const lease1 = await store1.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], timing.leaseMs);
    if (!lease1) {
      throw new Error('Expected lease1');
    }
    const handler1 = handlers1.get('REQUEST_EFFECT_RECORDED');
    if (!handler1) {
      throw new Error('Expected handler1');
    }
    const res1 = await handler1(lease1, new AbortController().signal);
    expect(res1).toBe('SETTLED');
    expect(tgAdapter.sendCalls).toHaveLength(0);

    // Worker 2: claims expired row, recovers in_flight=true -> UNKNOWN (RECOVERY), schedules reconcile >= clock_timestamp() + reconcileDelayMs.
    const worker2 = createTestOutboxWorker(fixture.runtime, {
      notifications: createWorkerNotificationPort(config),
    });
    try {
      await worker2.runOnce();

      const { rows: [primaryAtt] } = await fixture.runtime.query<{
        id: string;
        state: string;
        settled_by: string | null;
      }>(
        `SELECT id, state, settled_by FROM foundation.notification_attempts WHERE request_id = $1::uuid AND attempt_kind = 'PRIMARY'`,
        [req.receipt.requestId],
      );
      expect(primaryAtt?.state).toBe('UNKNOWN');
      expect(primaryAtt?.settled_by).toBe('RECOVERY');

      const { rows: [reconcileRow] } = await fixture.runtime.query<{
        id: string;
        delay_ms: number;
      }>(
        `SELECT id, (extract(epoch FROM (next_attempt_at - created_at)) * 1000)::float8 AS delay_ms
           FROM foundation.outbox_events
          WHERE event_type = 'P07_NOTIFICATION_RECONCILE'
            AND payload->>'attemptId' = $1`,
        [primaryAtt?.id],
      );
      expect(reconcileRow).toBeDefined();
      expect(reconcileRow?.delay_ms).toBeGreaterThanOrEqual(timing.reconcileDelayMs - 50);

      // Wait past reconcile window.
      await new Promise((resolve) => setTimeout(resolve, timing.reconcileDelayMs + 100));

      // Worker 2 runs reconcile -> NOT_DELIVERED -> enqueues single RESERVE.
      await worker2.runOnce();
      expect(tgAdapter.queryCalls).toHaveLength(1);
      expect(tgAdapter.sendCalls).toHaveLength(0);

      // Worker 2 runs RESERVE -> sends once on MAX.
      await worker2.runOnce();
    } finally {
      await worker2.stop();
    }

    expect(tgAdapter.sendCalls).toHaveLength(0);
    expect(maxAdapter.sendCalls).toHaveLength(1);

    const { rows: reserveAttempts } = await fixture.runtime.query<{
      state: string;
      connection_id: string | null;
    }>(
      `SELECT state, connection_id
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
      [req.receipt.requestId],
    );
    expect(reserveAttempts).toHaveLength(1);
    expect(reserveAttempts[0]?.state).toBe('SENT');
    expect(reserveAttempts[0]?.connection_id).toBe(maxConnId);
  });

  it('handles fractional rawBudgetMs < sendTimeoutMs (E1): 12.7ms -> AbortSignal.timeout(12), 0.4ms -> cancels before send and resets in_flight', async () => {
    const timing = {
      leaseMs: 300,
      sendGuardMarginMs: 100,
      sendTimeoutMs: 200,
      reconcileDelayMs: 500,
    } as const;

    // 12.7ms remaining budget -> AbortSignal.timeout(12) without ERR_OUT_OF_RANGE
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050421', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050421');

      const baseStore = createTestOutboxStore(fixture.runtime);
      let firstCall = true;
      const wrappedStore: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, baseStore, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          const res = await baseStore.withLease(lease, work, options);
          if (firstCall && res.owned) {
            firstCall = false;
            return { ...res, leaseRemainingMs: 112.7, measuredAtMs: performance.now() };
          }
          return res;
        },
      });

      const handlers = createNotificationHandlers(wrappedStore, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
        timing,
      });
      const lease = await baseStore.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error('Expected lease');
      }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      const outcome = await handler(lease, new AbortController().signal);
      expect(outcome).toBe('SETTLED');
      expect(adapter.sendCalls).toHaveLength(1);
      expect(adapter.sendCalls[0]?.abortedAtExit).toBe(false);

      const { rows: [att] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('SENT');
    }

    // 0.4ms remaining budget (< 1ms) -> cancels before adapter.send, resets in_flight = false, returns 'SETTLED'
    {
      const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050422', { provider: 'TG' });
      const adapter = createControllableAdapter({ provider: 'TG' });
      const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050422');

      const baseStore = createTestOutboxStore(fixture.runtime);
      let firstCall = true;
      const wrappedStore: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, baseStore, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          const res = await baseStore.withLease(lease, work, options);
          if (firstCall && res.owned) {
            firstCall = false;
            return { ...res, leaseRemainingMs: 100.4, measuredAtMs: performance.now() };
          }
          return res;
        },
      });

      const handlers = createNotificationHandlers(wrappedStore, {
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
        timing,
      });
      const lease = await baseStore.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!lease) {
        throw new Error('Expected lease');
      }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) {
        throw new Error('Expected handler');
      }
      const outcome = await handler(lease, new AbortController().signal);
      expect(outcome).toBe('SETTLED');
      expect(adapter.sendCalls).toHaveLength(0);

      const { rows: [att] } = await fixture.runtime.query<{ state: string; in_flight: boolean }>(
        `SELECT state, in_flight FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('PENDING');
      expect(att?.in_flight).toBe(false);
    }
  });

  it('retries RATE_LIMIT and TEMPORARY up to OUTBOX_MAX_ATTEMPTS = 3 and settles as FAILED/RETRY_EXHAUSTED on 3rd attempt', async () => {
    expect(OUTBOX_MAX_ATTEMPTS).toBe(3);
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050431', { provider: 'TG' });
    let callNum = 0;
    const adapter = createControllableAdapter({
      provider: 'TG',
      onSend: () => {
        callNum += 1;
        return Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 100,
          failureKind: callNum === 1 ? 'RATE_LIMIT' : 'TEMPORARY',
        });
      },
    });
    const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050431');

    const worker = createTestOutboxWorker(fixture.runtime, {
      notifications: createWorkerNotificationPort({
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      }),
    });
    try {
      // Attempt 1 (RATE_LIMIT) -> RETRY
      await worker.runOnce();
      let { rows: [att] } = await fixture.runtime.query<{
        state: string;
        in_flight: boolean;
        failure_code: string | null;
      }>(
        `SELECT state, in_flight, failure_code FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      );
      expect(att?.state).toBe('PENDING');
      expect(att?.in_flight).toBe(false);

      // Attempt 2 (TEMPORARY) -> RETRY
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() WHERE payload->>'requestId' = $1`,
        [req.receipt.requestId],
      );
      await worker.runOnce();
      ({ rows: [att] } = await fixture.runtime.query(
        `SELECT state, in_flight, failure_code FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      ));
      expect(att?.state).toBe('PENDING');
      expect(att?.in_flight).toBe(false);

      // Attempt 3 -> FAILED / RETRY_EXHAUSTED
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() WHERE payload->>'requestId' = $1`,
        [req.receipt.requestId],
      );
      await worker.runOnce();
      ({ rows: [att] } = await fixture.runtime.query(
        `SELECT state, in_flight, failure_code FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [req.receipt.requestId],
      ));
      expect(att?.state).toBe('FAILED');
      expect(att?.in_flight).toBe(false);
      expect(att?.failure_code).toBe('RETRY_EXHAUSTED');
    } finally {
      await worker.stop();
    }
    expect(adapter.sendCalls).toHaveLength(3);

    // Clean up any P07_NOTIFICATION_RESERVE enqueued by RETRY_EXHAUSTED so test 5 claims its own row.
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET status = 'EXPANDED'
        WHERE event_type = 'P07_NOTIFICATION_RESERVE' AND status = 'PENDING'`,
    );
  });

  it('causes outbox retry and NEVER UNKNOWN when template rendering throws before in_flight = true', async () => {
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79997050441', { provider: 'TG' });
    const adapter = createControllableAdapter({ provider: 'TG' });
    const req = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, '+79997050441');

    const worker = createTestOutboxWorker(fixture.runtime, {
      notifications: createWorkerNotificationPort({
        adapters: createAdapterRegistry(new Map([[acc.context.connectionId, adapter]])),
        templates: {
          render() {
            throw new Error('Synthetic template render error');
          },
        },
        gate,
        notificationsSince: new Date(Date.now() - 60_000),
      }),
    });
    try {
      await worker.runOnce();
    } finally {
      await worker.stop();
    }

    expect(adapter.sendCalls).toHaveLength(0);

    const { rows: [outbox] } = await fixture.runtime.query<{
      status: string;
      attempt_count: number;
      last_error_code: string | null;
    }>(
      `SELECT status, attempt_count, last_error_code
         FROM foundation.outbox_events
        WHERE payload->>'requestId' = $1 AND event_type = 'REQUEST_EFFECT_RECORDED'`,
      [req.receipt.requestId],
    );
    expect(outbox?.status).toBe('PENDING');
    expect(outbox?.attempt_count).toBe(1);
    expect(outbox?.last_error_code).toBe('HANDLER_FAILED');

    const { rows: attempts } = await fixture.runtime.query<{ state: string }>(
      `SELECT state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [req.receipt.requestId],
    );
    expect(attempts).toHaveLength(0);
  });

  it('[SHOULD-08] normalizeTimingConfig rejects fractional and out-of-range leaseMs with RangeError', () => {
    expect(() => normalizeTimingConfig({ leaseMs: 1000.5 })).toThrow(RangeError);
    expect(() => normalizeTimingConfig({ leaseMs: 50 })).toThrow(RangeError);
    expect(() => normalizeTimingConfig({ leaseMs: 300_001 })).toThrow(RangeError);
  });
});
