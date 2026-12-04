/**
 * P07-05a · Batch 4C · Reserve delivery & CRM undelivered projection
 * (docs/P07-05-CONTRACT.md §3.3, §3.4, §3.9, §4.5, §10, D98).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorkerNotificationPort,
  setReserveNotifications,
  type Adapter,
} from '../src/notifications/index.js';
import { listUndeliveredNotifications } from '../src/requests/card/notifications.js';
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

interface AttachedEndpoint {
  readonly context: P07ChannelContext;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly consentId: string;
}

async function attachEndpointToIdentity(
  fixture: P07Fixture,
  ring: ReturnType<typeof createP0705Keyring>,
  identityId: string,
  phone: string,
  options: {
    readonly provider: P07Provider;
    readonly connectionId: string;
    readonly mode?: 'ALLOWED' | 'LOCAL_ONLY';
    readonly lastSeenAt?: Date;
    readonly gate?: Awaited<ReturnType<typeof initReadyGate>>['gate'];
    readonly journal?: Awaited<ReturnType<typeof initReadyGate>>['journal'];
  },
): Promise<AttachedEndpoint> {
  const subject = `${options.provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider: options.provider,
    connectionId: options.connectionId,
    subject,
    displayName: 'Test Client',
    environment: 'SYNTHETIC',
  };
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const consentId = randomUUID();
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);
  const mode = options.mode ?? 'ALLOWED';
  const lastSeenAt = options.lastSeenAt ?? new Date();

  await fixture.asRuntime(async (client) => {
    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
       VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
      [endpointId, options.connectionId, subject],
    );
    const initialMode = options.provider === 'MAX' ? 'LOCAL_ONLY' : mode;
    await client.query(
      `INSERT INTO foundation.endpoint_bindings
         (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', $4, $5, NULL)`,
      [
        bindingId,
        endpointId,
        identityId,
        initialMode,
        initialMode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null,
      ],
    );
    await client.query(
      `INSERT INTO foundation.consent_records
         (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
       SELECT $1::uuid, $2::uuid, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
         FROM foundation.legal_document_versions v WHERE v.id = $3::uuid`,
      [consentId, endpointId, fixture.consentDocumentVersionId, randomUUID()],
    );
    await client.query(
      `INSERT INTO foundation.channel_proofs
         (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [
        randomUUID(),
        options.connectionId,
        endpointId,
        options.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
        dig.digest,
        createHash('sha256').update(`attach-proof-${endpointId}`).digest('hex'),
        options.provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC',
      ],
    );
  });

  if (options.provider === 'MAX' && mode === 'ALLOWED') {
    const ready = options.gate && options.journal
      ? { gate: options.gate, journal: options.journal }
      : await initReadyGate(fixture);
    const { rows: [doc] } = await fixture.runtime.query<{ current_version_id: string }>(
      `SELECT current_version_id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'`,
    );
    if (!doc?.current_version_id) {
      throw new Error('Missing CROSS_CHANNEL_IDENTITY document');
    }
    await fixture.asRuntime((client) =>
      changeCrossChannelConsent(client, { ring, revocationGate: ready.gate, revocationJournal: ready.journal }, {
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

  if (options.lastSeenAt) {
    await fixture.basis(async (client) => {
      await client.query(
        `UPDATE foundation.channel_endpoints SET last_seen_at = $2::timestamptz WHERE id = $1::uuid`,
        [endpointId, lastSeenAt.toISOString()],
      );
    });
  }

  return { context, endpointId, bindingId, consentId };
}

async function seedCrossChannelDocument(fixture: P07Fixture): Promise<string> {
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
  return versionId;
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

p07DatabaseIntegration('P07-05a · Reserve delivery & CRM undelivered projection', () => {
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  let fixture: P07Fixture;
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;
  let crossDocVersionId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    basics = await seedCatalogBasics(fixture);
    crossDocVersionId = await seedCrossChannelDocument(fixture);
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

  describe('reserve eligibility, cardinality, and candidate ordering', () => {
    it('triggers reserve only after proven FAILED primary, creates at most one reserve, and picks different provider with highest last_seen_at', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110001';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const olderMax = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });
      const newerMax = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        lastSeenAt: new Date(Date.now() + 60_000),
        gate,
        journal,
      });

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
      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls[0]?.route.endpointId).toBe(newerMax.endpointId);
      expect(maxAdapter.sendCalls[0]?.route.endpointId).not.toBe(olderMax.endpointId);

      // Enqueue a duplicate P07_NOTIFICATION_RESERVE for the same primary attempt -> at most one reserve
      const { rows: [primary] } = await fixture.runtime.query<{ id: string }>(
        `SELECT id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'PRIMARY'`,
        [submitted.receipt.requestId],
      );
      if (!primary) { throw new Error('Expected primary attempt'); }
      await fixture.asRuntime(async (client) => {
        await client.query(
          `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
           VALUES ($1::uuid, $2::uuid, 'P07_NOTIFICATION_RESERVE', $3::jsonb)`,
          [randomUUID(), randomUUID(), JSON.stringify({ attemptId: primary.id })],
        );
      });
      await drainDueOutbox(worker, fixture);

      expect(maxAdapter.sendCalls).toHaveLength(1);
      const { rows: attempts } = await fixture.runtime.query<{ attempt_kind: string; state: string }>(
        `SELECT attempt_kind, state
           FROM foundation.notification_attempts
          WHERE request_id = $1::uuid
          ORDER BY attempt_kind`,
        [submitted.receipt.requestId],
      );
      expect(attempts).toEqual([
        { attempt_kind: 'PRIMARY', state: 'FAILED' },
        { attempt_kind: 'RESERVE', state: 'SENT' },
      ]);

      // List undelivered notifications: PRIMARY=FAILED + RESERVE=SENT -> empty
      const undelivered = await fixture.asRuntime((client) =>
        listUndeliveredNotifications(client, submitted.receipt.requestId),
      );
      expect(undelivered).toEqual([]);
    });

    it('does not trigger reserve when primary is SENT', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110002';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(1);
      expect(maxAdapter.sendCalls).toHaveLength(0);
      const { rows: reserves } = await fixture.runtime.query(
        `SELECT id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [submitted.receipt.requestId],
      );
      expect(reserves).toHaveLength(0);
    });
  });

  describe('D98: suspension or revocation of TG triggers reserve in MAX', () => {
    it('triggers reserve in MAX when TG connection is suspended (CHANNEL_NOT_READY)', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110003';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });

      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Suspend TG connection before primary delivery runs -> primary fails with CHANNEL_NOT_READY, live count = 1, reserve -> MAX
      await fixture.basis(async (client) => {
        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`,
          [tgConn],
        );
        await client.query(`UPDATE foundation.channel_connections SET state = 'SUSPENDED' WHERE id = $1::uuid`, [tgConn]);
      });

      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);
      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(0);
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

    it('triggers reserve in MAX when TG binding is revoked (NO_ENDPOINT / REVOKED)', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110004';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });

      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Revoke TG binding before primary runs
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.endpoint_bindings
              SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'MANUAL_TEST'
            WHERE id = $1::uuid`,
          [tg.bindingId],
        );
      });

      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);
      await drainDueOutbox(worker, fixture);

      expect(tgAdapter.sendCalls).toHaveLength(0);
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
  });

  describe('reserve opt-out & current binding version consent rules', () => {
    it('cancels reserve without sending when reserve_opt_in is turned off before Phase A of reserve', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110005';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });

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
          failureKind: 'PERMANENT',
        }),
      });
      const maxAdapter = createControllableAdapter({ provider: 'MAX' });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);

      // Process only until PRIMARY is FAILED and P07_NOTIFICATION_RESERVE is queued (do not run P07_NOTIFICATION_RESERVE yet)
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
      const { rows: [primaryAfter] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'PRIMARY'`,
        [submitted.receipt.requestId],
      );
      expect(primaryAfter?.state).toBe('FAILED');

      // Turn off reserve_opt_in before Phase A of P07_NOTIFICATION_RESERVE
      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: false,
        expectedVersion: 1,
      });

      await drainDueOutbox(worker, fixture);

      expect(maxAdapter.sendCalls).toHaveLength(0);
      const { rows: reserves } = await fixture.runtime.query(
        `SELECT id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [submitted.receipt.requestId],
      );
      expect(reserves).toHaveLength(0);
    });

    it('uses current binding version: revoking cross-channel consent (LOCAL_ONLY) blocks reserve; re-granting (ALLOWED) enables reserve', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const phone = '+79001110006';

      // Origin is MAX (initially LOCAL_ONLY) so we can toggle cross-channel consent via changeCrossChannelConsent
      const maxAccount = await seedBoundAccount(fixture, ring, keySlots, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        mode: 'LOCAL_ONLY',
      });
      await attachEndpointToIdentity(fixture, ring, maxAccount.identityId, phone, {
        provider: 'TG',
        connectionId: tgConn,
      });

      const ncPorts = {
        ring,
        revocationGate: gate,
        revocationJournal: journal,
      };

      // Grant explicit cross-channel consent (version 1 -> 2, ALLOWED) so we can revoke it cleanly
      await fixture.asRuntime((client) =>
        changeCrossChannelConsent(client, ncPorts, {
          action: 'GIVEN',
          expectedBindingVersion: 1,
          documentVersionId: crossDocVersionId,
          evidenceRef: randomUUID(),
          key: randomUUID(),
          claim: {
            context: maxAccount.context,
            proof: makeProof(maxAccount.context, phone, {
              issuedAt: new Date(Date.now() + 1_000),
              receivedAt: new Date(Date.now() + 2_000),
            }),
          },
        }),
      );

      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: maxAccount.context,
        enabled: true,
        expectedVersion: 0,
      });

      // Revoke cross-channel consent -> new binding version (3) with LOCAL_ONLY
      await fixture.asRuntime((client) =>
        changeCrossChannelConsent(client, ncPorts, {
          action: 'REVOKED',
          expectedBindingVersion: 2,
          evidenceRef: randomUUID(),
          context: maxAccount.context,
          key: randomUUID(),
        }),
      );

      const maxAdapter = createControllableAdapter({
        provider: 'MAX',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'BLOCKED',
        }),
      });
      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const worker = buildWorker(new Map<string, Adapter>([[maxConn, maxAdapter], [tgConn, tgAdapter]]), audit, gate);

      const req1 = await submitChannelRequest(fixture, ring, keySlots, basics, maxAccount.context, phone);
      await drainDueOutbox(worker, fixture);

      expect(maxAdapter.sendCalls).toHaveLength(1);
      expect(tgAdapter.sendCalls).toHaveLength(0);
      const { rows: reserves1 } = await fixture.runtime.query(
        `SELECT id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [req1.receipt.requestId],
      );
      expect(reserves1).toHaveLength(0);

      // Re-grant cross-channel consent -> new binding version (4) with ALLOWED
      await fixture.asRuntime((client) =>
        changeCrossChannelConsent(client, ncPorts, {
          action: 'GIVEN',
          expectedBindingVersion: 3,
          documentVersionId: crossDocVersionId,
          evidenceRef: randomUUID(),
          key: randomUUID(),
          claim: {
            context: maxAccount.context,
            proof: makeProof(maxAccount.context, phone, {
              issuedAt: new Date(Date.now() + 1_000),
              receivedAt: new Date(Date.now() + 2_000),
            }),
          },
        }),
      );

      const req2 = await submitChannelRequest(fixture, ring, keySlots, basics, maxAccount.context, phone);
      await drainDueOutbox(worker, fixture);

      expect(maxAdapter.sendCalls).toHaveLength(2);
      expect(tgAdapter.sendCalls).toHaveLength(1);
      const { rows: reserves2 } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [req2.receipt.requestId],
      );
      expect(reserves2).toEqual([{ state: 'SENT' }]);
    });
  });

  describe('listUndeliveredNotifications projection', () => {
    it('shows only RESERVE when PRIMARY=FAILED and RESERVE=FAILED', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79001110007';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      await attachEndpointToIdentity(fixture, ring, tg.identityId, phone, {
        provider: 'MAX',
        connectionId: maxConn,
        gate,
        journal,
      });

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
      const maxAdapter = createControllableAdapter({
        provider: 'MAX',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'PERMANENT',
        }),
      });
      const worker = buildWorker(new Map<string, Adapter>([[tgConn, tgAdapter], [maxConn, maxAdapter]]), audit, gate);

      const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, tg.context, phone);
      await drainDueOutbox(worker, fixture);

      const undelivered = await fixture.asRuntime((client) =>
        listUndeliveredNotifications(client, submitted.receipt.requestId),
      );
      expect(undelivered).toHaveLength(1);
      expect(undelivered[0]?.attemptKind).toBe('RESERVE');
      expect(undelivered[0]?.state).toBe('FAILED');
      expect(undelivered[0]?.failureCode).toBe('PERMANENT');
    });
  });
});
