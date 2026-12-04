/**
 * P07-05a · Batch 4C · Reserve notification settings (D78)
 * (docs/P07-05-CONTRACT.md §3.5, §7, §8, §10).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorkerNotificationPort,
  getNotificationSettings,
  setReserveNotifications,
  type Adapter,
} from '../src/notifications/index.js';
import { changeCrossChannelConsent } from '../src/requests/identity/number-change.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createSyntheticTemplates,
  createTestOutboxWorker,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

async function attachEndpoint(
  fixture: P07Fixture,
  ring: ReturnType<typeof createP0705Keyring>,
  identityId: string,
  phone: string,
  provider: P07Provider,
  connectionId: string,
  mode: 'ALLOWED' | 'LOCAL_ONLY' = 'ALLOWED',
  ready?: Pick<Awaited<ReturnType<typeof initReadyGate>>, 'gate' | 'journal'>,
): Promise<{ readonly context: P07ChannelContext; readonly endpointId: string; readonly bindingId: string }> {
  const subject = `${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider,
    connectionId,
    subject,
    displayName: 'Test Client',
    environment: 'SYNTHETIC',
  };
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);

  await fixture.asRuntime(async (client) => {
    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
       VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    const initialMode = provider === 'MAX' ? 'LOCAL_ONLY' : mode;
    await client.query(
      `INSERT INTO foundation.endpoint_bindings
         (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', $4, $5, NULL)`,
      [bindingId, endpointId, identityId, initialMode, initialMode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null],
    );
    await client.query(
      `INSERT INTO foundation.channel_proofs
         (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [
        randomUUID(),
        connectionId,
        endpointId,
        provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
        dig.digest,
        createHash('sha256').update(`settings-attach-${endpointId}`).digest('hex'),
        provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC',
      ],
    );
  });

  if (provider === 'MAX' && mode === 'ALLOWED') {
    const { gate, journal } = ready ?? await initReadyGate(fixture);
    const { rows: [doc] } = await fixture.runtime.query<{ current_version_id: string }>(
      `SELECT current_version_id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'`,
    );
    if (!doc?.current_version_id) {
      throw new Error('Missing CROSS_CHANNEL_IDENTITY document');
    }
    await fixture.asRuntime((client) =>
      changeCrossChannelConsent(client, { ring, revocationGate: gate, revocationJournal: journal }, {
        action: 'GIVEN',
        expectedBindingVersion: 1,
        documentVersionId: doc.current_version_id,
        evidenceRef: randomUUID(),
        key: randomUUID(),
        claim: {
          context,
          proof: makeProof(context, phone, {
            issuedAt: new Date(Date.now() + 1_000),
            receivedAt: new Date(Date.now() + 2_000),
          }),
        },
      }),
    );
  }

  return { context, endpointId, bindingId };
}

async function seedCrossChannelDocument(fixture: P07Fixture): Promise<void> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.legal_documents (id, purpose, kind)
       VALUES ($1::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
      [documentId],
    );
    const body = 'Synthetic cross-channel consent v1';
    await client.query(
      `INSERT INTO foundation.legal_document_versions
         (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
       VALUES ($1::uuid, $2::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-channel', $3,
         encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'consent', 'synthetic:p07-05', $4::uuid)`,
      [versionId, documentId, body, fixture.staffId],
    );
    await client.query(
      `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
      [documentId, versionId],
    );
  });
}

const HANDLED_EVENT_TYPES = [
  'REQUEST_EFFECT_RECORDED',
  'REQUEST_READY_FOR_ASSIGNMENT',
  'REQUEST_CALLBACK_INTENT',
  'P07_NOTIFICATION_RESERVE',
  'P07_NOTIFICATION_RECONCILE',
];

async function drainDueOutbox(
  worker: ReturnType<typeof createTestOutboxWorker>,
  fixture: P07Fixture,
  maxSteps = 20,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    const { rows: [due] } = await fixture.runtime.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM foundation.outbox_events
        WHERE status = 'PENDING'
          AND event_type = ANY($1::text[])
          AND next_attempt_at <= clock_timestamp()`,
      [HANDLED_EVENT_TYPES],
    );
    if (Number(due?.count ?? '0') === 0) {
      return;
    }
    await worker.runOnce();
  }
}

p07DatabaseIntegration('P07-05a · Reserve notification settings (D78)', () => {
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  let fixture: P07Fixture;
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    basics = await seedCatalogBasics(fixture);
    await seedCrossChannelDocument(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  describe('D78 single setting per identity', () => {
    it('shares one setting across providers and applies immediately to old and new requests', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79003330001';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, 'ALLOWED', { gate, journal });

      // Submit request 1 BEFORE enabling reserve_opt_in
      const oldReq = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Enable via TG (expectedVersion = 0)
      const updated = await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });
      expect(updated).toEqual({
        reserveOptIn: true,
        available: true,
        effective: true,
        version: 1,
      });

      // Reading via MAX sees the same setting
      const fromMax = await fixture.asRuntime((client) =>
        getNotificationSettings(client, gate, maxEp.context),
      );
      expect(fromMax).toEqual({
        reserveOptIn: true,
        available: true,
        effective: true,
        version: 1,
      });

      // Submit request 2 AFTER enabling reserve_opt_in
      const newReq = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      const tgAdapter = createControllableAdapter({
        provider: 'TG',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'BLOCKED',
        }),
      });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const notifications = createWorkerNotificationPort({
        adapters: createAdapterRegistry(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]])),
        templates: createSyntheticTemplates(),
        notificationsSince: new Date(0).toISOString(),
        audit,
        gate,
      });
      const worker = createTestOutboxWorker(fixture.runtime, { notifications });
      await drainDueOutbox(worker, fixture);

      // Both old and new requests receive reserve delivery in MAX
      expect(maxAdapter.sendCalls).toHaveLength(2);
      for (const reqId of [oldReq.receipt.requestId, newReq.receipt.requestId]) {
        const { rows } = await fixture.runtime.query<{ attempt_kind: string; state: string }>(
          `SELECT attempt_kind, state
             FROM foundation.notification_attempts
            WHERE request_id = $1::uuid
            ORDER BY attempt_kind`,
          [reqId],
        );
        expect(rows).toEqual([
          { attempt_kind: 'PRIMARY', state: 'FAILED' },
          { attempt_kind: 'RESERVE', state: 'SENT' },
        ]);
      }
    });
  });

  describe('RESERVE_UNAVAILABLE when fewer than 2 providers have communication right', () => {
    it('rejects enabling with RESERVE_UNAVAILABLE (409) when identity has only 1 provider', async () => {
      const { gate, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const phone = '+79003330002';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });

      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: true,
          expectedVersion: 0,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'RESERVE_UNAVAILABLE' && err.getStatus() === 409,
      );
    });

    it('rejects enabling with RESERVE_UNAVAILABLE (409) when identity has 2 endpoints on the SAME provider or second provider is LOCAL_ONLY', async () => {
      const { gate, audit } = await initReadyGate(fixture);
      const tgConn1 = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const tgConn2 = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79003330003';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn1 });
      await attachEndpoint(fixture, ring, tg.identityId, phone, 'TG', tgConn2, 'ALLOWED');
      await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, 'LOCAL_ONLY');

      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: true,
          expectedVersion: 0,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'RESERVE_UNAVAILABLE' && err.getStatus() === 409,
      );
    });
  });

  describe('versioning, no-op disable, and optimistic concurrency', () => {
    it('disabling when no row exists creates NO row and returns { reserveOptIn: false, version: 0 }', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79003330004';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, 'ALLOWED', { gate, journal });

      const res = await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: false,
        expectedVersion: 0,
      });
      expect(res).toEqual({
        reserveOptIn: false,
        available: true,
        effective: false,
        version: 0,
      });

      const { rows } = await fixture.runtime.query(
        `SELECT identity_id FROM foundation.identity_notification_settings WHERE identity_id = $1::uuid`,
        [tg.identityId],
      );
      expect(rows).toHaveLength(0);
    });

    it('rejects stale expectedVersion with PRECONDITION_FAILED (412) under sequential and concurrent updates', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79003330005';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, 'ALLOWED', { gate, journal });

      // Concurrent initial enable from TG and MAX both with expectedVersion = 0:
      // one succeeds (version -> 1), the other gets PRECONDITION_FAILED (412).
      const results = await Promise.allSettled([
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: true,
          expectedVersion: 0,
        }),
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: maxEp.context,
          enabled: true,
          expectedVersion: 0,
        }),
      ]);

      const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof setReserveNotifications>>> => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0]?.value.version).toBe(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(RequestFailure);
      expect((rejected[0]?.reason as RequestFailure).code).toBe('PRECONDITION_FAILED');
      expect((rejected[0]?.reason as RequestFailure).getStatus()).toBe(412);

      // Sequential stale update with expectedVersion = 0 also fails with 412
      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: false,
          expectedVersion: 0,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'PRECONDITION_FAILED' && err.getStatus() === 412,
      );

      // [NIT-R3-01] Valid mismatched expectedVersion + invalidBody still returns 412 BEFORE 400
      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: false,
          expectedVersion: 99,
          invalidBody: true,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'PRECONDITION_FAILED' && err.getStatus() === 412,
      );
    });

    it('[MUST-03] restore_unresolved_scopes for BINDING (NOT_FOUND) and SETTINGS / NUMBER (NOT_READY) block setReserveNotifications and getNotificationSettings', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79003330006';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, 'ALLOWED', { gate, journal });

      // Enable reserve first so we can verify getNotificationSettings fails closed
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      // 1. BINDING unresolved -> NOT_FOUND (404) on both setReserveNotifications and getNotificationSettings
      await fixture.migrator.query(
        `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
         VALUES ('BINDING', $1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [tg.bindingId, randomUUID()],
      );
      await expect(
        fixture.asRuntime((client) => getNotificationSettings(client, gate, tg.context)),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'NOT_FOUND' && err.getStatus() === 404,
      );
      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: false,
          expectedVersion: 1,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'NOT_FOUND' && err.getStatus() === 404,
      );
      await fixture.migrator.query(
        `DELETE FROM foundation.restore_unresolved_scopes WHERE scope_kind = 'BINDING' AND scope_id = $1::uuid`,
        [tg.bindingId],
      );

      // 2. SETTINGS unresolved -> NOT_READY (503) on setReserveNotifications, fail-closed false on getNotificationSettings
      await fixture.migrator.query(
        `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
         VALUES ('SETTINGS', $1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [tg.identityId, randomUUID()],
      );
      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: false,
          expectedVersion: 1,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'NOT_READY' && err.getStatus() === 503,
      );
      const settingsBlocked = await fixture.asRuntime((client) => getNotificationSettings(client, gate, tg.context));
      expect(settingsBlocked).toEqual({
        reserveOptIn: false,
        available: false,
        effective: false,
        version: 1,
      });
      await fixture.migrator.query(
        `DELETE FROM foundation.restore_unresolved_scopes WHERE scope_kind = 'SETTINGS' AND scope_id = $1::uuid`,
        [tg.identityId],
      );

      // 3. NUMBER unresolved -> NOT_READY (503) on setReserveNotifications, available/effective false on getNotificationSettings
      const { rows: [pin] } = await fixture.runtime.query<{ id: string }>(
        `SELECT id FROM foundation.phone_identity_numbers WHERE identity_id = $1::uuid AND valid_to IS NULL`,
        [tg.identityId],
      );
      if (!pin) {
        throw new Error('Expected active phone_identity_numbers row');
      }
      await fixture.migrator.query(
        `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
         VALUES ('NUMBER', $1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [pin.id, randomUUID()],
      );
      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: false,
          expectedVersion: 1,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'NOT_READY' && err.getStatus() === 503,
      );
      const numberBlocked = await fixture.asRuntime((client) => getNotificationSettings(client, gate, tg.context));
      expect(numberBlocked).toEqual({
        reserveOptIn: true,
        available: false,
        effective: false,
        version: 1,
      });
    });
  });
});
