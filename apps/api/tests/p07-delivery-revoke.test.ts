/**
 * P07-05a · Batch 4C · Revocation, consent, legal-doc rotation, and UNKNOWN handling
 * (docs/P07-05-CONTRACT.md §3.3, §3.4, §3.8, §4.4, §10).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorkerNotificationPort,
  setReserveNotifications,
  type Adapter,
} from '../src/notifications/index.js';
import { changeCrossChannelConsent } from '../src/requests/identity/number-change.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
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

async function attachEndpointToIdentity(
  fixture: P07Fixture,
  ring: ReturnType<typeof createP0705Keyring>,
  identityId: string,
  phone: string,
  provider: P07Provider,
  connectionId: string,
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
    const initialMode = provider === 'MAX' ? 'LOCAL_ONLY' : 'ALLOWED';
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
        createHash('sha256').update(`revoke-attach-${endpointId}`).digest('hex'),
        provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC',
      ],
    );
  });

  if (provider === 'MAX') {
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

async function revokeOriginConsent(fixture: P07Fixture, requestId: string): Promise<string> {
  const { rows: [origin] } = await fixture.runtime.query<{ consent_id: string }>(
    `SELECT consent_id
       FROM foundation.request_channel_origins
      WHERE request_id = $1::uuid`,
    [requestId],
  );
  if (!origin?.consent_id) {
    throw new Error(`Missing origin consent_id for request ${requestId}`);
  }
  await fixture.asRuntime(async (client) => {
    await client.query(
      `INSERT INTO foundation.consent_records
         (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, supersedes_id, evidence_ref)
       SELECT $1::uuid, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose, 'REVOKED', c.legal_basis, 'CHANNEL', c.id, $3
         FROM foundation.consent_records c
        WHERE c.id = $2::uuid`,
      [randomUUID(), origin.consent_id, randomUUID()],
    );
  });
  return origin.consent_id;
}

const HANDLED_EVENT_TYPES = [
  'REQUEST_EFFECT_RECORDED',
  'REQUEST_READY_FOR_ASSIGNMENT',
  'REQUEST_CALLBACK_INTENT',
  'P07_NOTIFICATION_RESERVE',
  'P07_NOTIFICATION_RECONCILE',
];

async function makeOutboxDueNow(fixture: P07Fixture): Promise<void> {
  await fixture.basis(async (client) => {
    await client.query(
      `UPDATE foundation.outbox_events
          SET next_attempt_at = clock_timestamp() - interval '1 second'
        WHERE status = 'PENDING'`,
    );
  });
}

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

p07DatabaseIntegration('P07-05a · Delivery revocation, consent, doc rotation, and UNKNOWN', () => {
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

  function buildWorker(
    adapterMap: ReadonlyMap<string, Adapter>,
    audit: Awaited<ReturnType<typeof initReadyGate>>['audit'],
    gate: Awaited<ReturnType<typeof initReadyGate>>['gate'],
  ) {
    const notifications = createWorkerNotificationPort({
      adapters: createAdapterRegistry(adapterMap),
      templates: createSyntheticTemplates(),
      notificationsSince: new Date(0).toISOString(),
      audit,
      gate,
    });
    return createTestOutboxWorker(fixture.runtime, { notifications });
  }

  describe('revoking binding or suspending connection between retries', () => {
    it('fails with NO_ENDPOINT and triggers reserve when binding is revoked between retries', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79002220001';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, 'MAX', maxConn, { gate, journal });
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const tgAdapter = createControllableAdapter({
        provider: 'TG',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 1_000,
          failureKind: 'TEMPORARY',
        }),
      });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      // Retry 1 -> TG returns RETRY
      await drainDueOutbox(worker, fixture);
      expect(tgAdapter.sendCalls).toHaveLength(1);

      // Revoke TG binding before retry 2
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.endpoint_bindings
              SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'MANUAL_TEST'
            WHERE id = $1::uuid`,
          [tg.bindingId],
        );
      });
      await makeOutboxDueNow(fixture);

      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls[0]?.route.endpointId).toBe(maxEp.endpointId);

      const { rows: attempts } = await fixture.runtime.query<{ attempt_kind: string; state: string; failure_code: string | null }>(
        `SELECT attempt_kind, state, failure_code
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid
          ORDER BY attempt_kind`,
        [submitted.receipt.requestId],
      );
      expect(attempts).toEqual([
        { attempt_kind: 'PRIMARY', state: 'FAILED', failure_code: 'NO_ENDPOINT' },
        { attempt_kind: 'RESERVE', state: 'SENT', failure_code: null },
      ]);
    });

    it('fails with CHANNEL_NOT_READY and triggers reserve when connection is suspended between retries', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79002220002';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, 'MAX', maxConn, { gate, journal });
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const tgAdapter = createControllableAdapter({
        provider: 'TG',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: 1_000,
          failureKind: 'TEMPORARY',
        }),
      });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      await drainDueOutbox(worker, fixture);
      expect(tgAdapter.sendCalls).toHaveLength(1);

      // Suspend TG connection before retry 2
      await fixture.basis(async (client) => {
        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`,
          [tgConn],
        );
        await client.query(`UPDATE foundation.channel_connections SET state = 'SUSPENDED' WHERE id = $1::uuid`, [tgConn]);
      });
      await makeOutboxDueNow(fixture);

      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls[0]?.route.endpointId).toBe(maxEp.endpointId);

      const { rows: attempts } = await fixture.runtime.query<{ attempt_kind: string; state: string; failure_code: string | null }>(
        `SELECT attempt_kind, state, failure_code
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid
          ORDER BY attempt_kind`,
        [submitted.receipt.requestId],
      );
      expect(attempts).toEqual([
        { attempt_kind: 'PRIMARY', state: 'FAILED', failure_code: 'CHANNEL_NOT_READY' },
        { attempt_kind: 'RESERVE', state: 'SENT', failure_code: null },
      ]);
    });
  });

  describe('origin consent revocation', () => {
    it('fails primary with CONSENT_REVOKED and does NOT trigger reserve when origin.consent_id is revoked before primary', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79002220003';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, 'MAX', maxConn, { gate, journal });
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      await revokeOriginConsent(fixture, submitted.receipt.requestId);

      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(0);
      expect(maxAdapter.sendCalls).toHaveLength(0);

      const { rows: attempts } = await fixture.runtime.query<{ attempt_kind: string; state: string; failure_code: string | null }>(
        `SELECT attempt_kind, state, failure_code
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid`,
        [submitted.receipt.requestId],
      );
      expect(attempts).toEqual([
        { attempt_kind: 'PRIMARY', state: 'FAILED', failure_code: 'CONSENT_REVOKED' },
      ]);
    });

    it('cancels reserve with P07_NOTIFICATION_RESERVE_CANCELLED when origin.consent_id is revoked between PRIMARY=FAILED (BLOCKED) and reserve Phase A', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79002220004';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, 'MAX', maxConn, { gate, journal });
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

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
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Run primary attempt -> FAILED (BLOCKED), enqueues P07_NOTIFICATION_RESERVE (stop before P07_NOTIFICATION_RESERVE)
      for (let i = 0; i < 10; i += 1) {
        const { rows: [pending] } = await fixture.runtime.query<{ count: string }>(
          `SELECT count(*)::text AS count
             FROM foundation.outbox_events
            WHERE status = 'PENDING'
              AND event_type = ANY($1::text[])
              AND event_type <> 'P07_NOTIFICATION_RESERVE'
              AND next_attempt_at <= clock_timestamp()`,
          [HANDLED_EVENT_TYPES],
        );
        if (Number(pending?.count ?? '0') === 0) {
          break;
        }
        await worker.runOnce();
      }
      const { rows: [primary] } = await fixture.runtime.query<{ state: string; failure_code: string | null; correlation_id: string }>(
        `SELECT state, failure_code, correlation_id
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'PRIMARY'`,
        [submitted.receipt.requestId],
      );
      expect(primary?.state).toBe('FAILED');
      expect(primary?.failure_code).toBe('BLOCKED');

      // Revoke origin.consent_id before Phase A of P07_NOTIFICATION_RESERVE
      await revokeOriginConsent(fixture, submitted.receipt.requestId);
      await drainDueOutbox(worker, fixture);

      expect(maxAdapter.sendCalls).toHaveLength(0);
      const { rows: reserves } = await fixture.runtime.query(
        `SELECT id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [submitted.receipt.requestId],
      );
      expect(reserves).toHaveLength(0);

      const { rows: audits } = await fixture.runtime.query<{ operation: string }>(
        `SELECT operation FROM foundation.audit_logs
          WHERE correlation_id = $1::uuid AND operation = 'P07_NOTIFICATION_RESERVE_CANCELLED'`,
        [primary?.correlation_id],
      );
      expect(audits).toHaveLength(1);
    });
  });

  describe('legal document version rotation & UNKNOWN handling', () => {
    it('does NOT stop delivery when legal document current_version_id is rotated', async () => {
      const { gate, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const phone = '+79002220005';
      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Rotate REQUEST_PROCESSING legal document to version 2
      const newVersionId = randomUUID();
      await fixture.basis(async (client) => {
        const body = 'Updated REQUEST_PROCESSING consent v2';
        await client.query(
          `INSERT INTO foundation.legal_document_versions
             (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
           VALUES ($1::uuid, $2::uuid, 'REQUEST_PROCESSING', 'CONSENT_FORM', 2, 'Consent v2', $3,
             encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'consent', 'synthetic:p07-05-v2', $4::uuid)`,
          [newVersionId, fixture.consentDocumentId, body, fixture.staffId],
        );
        await client.query(
          `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
          [fixture.consentDocumentId, newVersionId],
        );
      });

      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter]]), audit, gate);
      await drainDueOutbox(worker, fixture);

      // Restore original version so subsequent tests using fixture.consentDocumentVersionId succeed
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
          [fixture.consentDocumentId, fixture.consentDocumentVersionId],
        );
      });

      expect(tgAdapter.sendCalls).toHaveLength(1);
      const { rows: [attempt] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [submitted.receipt.requestId],
      );
      expect(attempt?.state).toBe('SENT');
    });

    it('never automatically retries UNKNOWN outcome', async () => {
      const { gate, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const phone = '+79002220006';
      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });

      const tgAdapter = createControllableAdapter({
        provider: 'TG',
        deliveryStatusQuery: false,
        onSend: () => Promise.resolve({
          outcome: 'UNKNOWN',
          externalMessageId: `ext-unk-${randomUUID().slice(0, 8)}`,
          retryAfterMs: null,
          failureKind: 'UNKNOWN_OUTCOME',
        }),
      });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      await drainDueOutbox(worker, fixture);
      await makeOutboxDueNow(fixture);
      await drainDueOutbox(worker, fixture);

      // send() was called exactly once; never retried
      expect(tgAdapter.sendCalls).toHaveLength(1);
      const { rows: [attempt] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [submitted.receipt.requestId],
      );
      expect(attempt?.state).toBe('UNKNOWN');
    });

    it('[MUST-03] restore_unresolved_scopes for BINDING and CONSENT fail closed without sending', async () => {
      const { gate, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');

      // 1. BINDING unresolved scope
      const phone1 = '+79002220011';
      const tg1 = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const sub1 = await submitChannelRequest(fixture, ring, keySlots, basics, tg1.context, phone1);

      await fixture.migrator.query(
        `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
         VALUES ('BINDING', $1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [tg1.bindingId, randomUUID()],
      );

      const adapter1 = createControllableAdapter({ provider: 'TG' });
      const worker1 = buildWorker(new Map<string, Adapter>([[tgConn, adapter1]]), audit, gate);
      await drainDueOutbox(worker1, fixture);
      await worker1.stop();

      expect(adapter1.sendCalls).toHaveLength(0);
      const { rows: [att1] } = await fixture.runtime.query<{ state: string; failure_code: string | null }>(
        `SELECT state, failure_code FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [sub1.receipt.requestId],
      );
      expect(att1).toEqual({ state: 'FAILED', failure_code: 'NO_ENDPOINT' });

      // 2. CONSENT unresolved scope
      const phone2 = '+79002220012';
      const tg2 = await seedBoundAccount(fixture, ring, keySlots, phone2, { provider: 'TG', connectionId: tgConn });
      const sub2 = await submitChannelRequest(fixture, ring, keySlots, basics, tg2.context, phone2);

      const { rows: [originRow] } = await fixture.runtime.query<{ consent_id: string }>(
        `SELECT consent_id FROM foundation.request_channel_origins WHERE request_id = $1::uuid`,
        [sub2.receipt.requestId],
      );
      if (!originRow) {
        throw new Error('Expected origin row');
      }

      await fixture.migrator.query(
        `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
         VALUES ('CONSENT', $1::uuid, $2::uuid)
         ON CONFLICT DO NOTHING`,
        [originRow.consent_id, randomUUID()],
      );

      const adapter2 = createControllableAdapter({ provider: 'TG' });
      const worker2 = buildWorker(new Map<string, Adapter>([[tgConn, adapter2]]), audit, gate);
      await drainDueOutbox(worker2, fixture);
      await worker2.stop();

      expect(adapter2.sendCalls).toHaveLength(0);
      const { rows: [att2] } = await fixture.runtime.query<{ state: string; failure_code: string | null }>(
        `SELECT state, failure_code FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
        [sub2.receipt.requestId],
      );
      expect(att2).toEqual({ state: 'FAILED', failure_code: 'CONSENT_REVOKED' });
    });
  });
});
