/**
 * P07-06a · Maintenance, non-terminal outbox DEFER, lock order (DAG), and
 * concurrency without deadlocks 40P01 (docs/P07-06-CONTRACT.md §4.4, §8 `p07-06-maintenance-order`).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  CHANNEL_CHECK_KINDS,
  ChannelAdminFailure,
  createChannelConnection,
  createChannelOptionDraft,
  MAINTENANCE_OFF_ACCELERATED_TYPES,
  parseIfMatch,
  publishChannelCatalog,
  REQUEST_CONFIRMATION_CAPABILITIES,
  requestChannelReadinessChecks,
  requestDigest,
  reviseChannelConnectionConfiguration,
  setChannelConnectionState,
  setChannelMaintenance,
  type AdminActor,
  type AdminCommand,
  type ChannelAdminConfig,
  type ChannelProvider,
  type CommandRequest,
} from '../src/channels/admin/index.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { OutboxStore } from '../src/infrastructure/outbox/outbox-store.js';
import { createNotificationHandlers } from '../src/notifications/handler.js';
import { selectReserveCandidate } from '../src/notifications/routing.js';
import { applyChannelSubmit, type ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { channelActivityPolicy } from '../src/requests/intake/channel-policy.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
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
import {
  insertLiveAcceptance,
  insertReadiness,
  seedCheckRun,
  seedEvidence,
  seedLiveRun,
  seedRevision,
} from './p07-06-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07-06a maintenance, outbox DEFER, and lock order (§4.4, §8)', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database({ runtimePoolMax: 8 });
  }, 180_000);

  afterAll(async () => {
    await fixture.close();
  });

  function actor(): AdminActor {
    return { staffId: fixture.staffId };
  }

  const adminConfig: ChannelAdminConfig = { composition: 'T', environment: 'SYNTHETIC' };

  function cmdReq<T>(
    command: AdminCommand,
    targetRef: string,
    body: T,
    expectedVersion?: number,
  ): CommandRequest<T> {
    const ifMatchHeader = expectedVersion === undefined ? undefined : `"v${String(expectedVersion)}"`;
    return {
      command,
      targetRef,
      ifMatch: expectedVersion,
      idempotencyKey: randomUUID(),
      digest: requestDigest(targetRef, ifMatchHeader, body),
      body,
    };
  }

  async function seedPublishableConnection(provider: ChannelProvider): Promise<{
    readonly connectionId: string;
    readonly controlVersion: number;
  }> {
    const connId = await fixture.asRuntime(async (client) => {
      const created = await createChannelConnection(client, actor(), cmdReq('CreateChannelConnection', 'connection:new', {
        provider,
        environment: 'SYNTHETIC' as const,
        externalConnectionId: `${provider.toLowerCase()}-maint-${randomUUID()}`,
        reason: 'maintenance order test',
      }));
      return created.entityId;
    });

    await fixture.basis(async (client) => {
      const rev = await seedRevision(client, connId, fixture.staffId);
      await client.query(
        'UPDATE foundation.channel_connection_controls SET current_revision = $2, row_version = row_version + 1 WHERE connection_id = $1',
        [connId, rev.revision],
      );
      for (const kind of CHANNEL_CHECK_KINDS) {
        const cTechRun = await seedCheckRun(client, {
          connectionId: connId,
          environment: 'SYNTHETIC',
          revision: rev.revision,
          key: rev.key,
          protocol: rev.protocol,
        }, { kind });
        await insertReadiness(client, cTechRun, { result: 'PASS' });
      }
      let bindingEvId = '';
      for (const capability of REQUEST_CONFIRMATION_CAPABILITIES) {
        const evId = await seedEvidence(client, {
          connectionId: connId,
          environment: 'SYNTHETIC',
          platform: provider,
          capability,
          protocol: rev.protocol,
          staffId: fixture.staffId,
        });
        if (capability === 'BINDING') {
          bindingEvId = evId;
        }
      }
      const liveRun = await seedLiveRun(client, {
        connectionId: connId,
        environment: 'SYNTHETIC',
        revision: rev.revision,
        key: rev.key,
        protocol: rev.protocol,
      }, bindingEvId, fixture.staffId);
      await insertLiveAcceptance(client, liveRun, fixture.staffId, { status: 'PASS' });
    });

    return { connectionId: connId, controlVersion: 2 };
  }

  it('rejects maintenance ON for published connection, rejects publish for maintenance connection, and enforces If-Match 412/428', async () => {
    const { connectionId: tgConnId } = await seedPublishableConnection('TG');

    const draftOutcome = await fixture.asRuntime((client) =>
      createChannelOptionDraft(client, actor(), 'TG', cmdReq('CreateChannelOptionDraft', 'option:TG', {
        offerEnabled: true,
        connectionId: tgConnId,
        purposeBundle: 'REQUEST_CONFIRMATION' as const,
        displayLabel: 'Telegram',
        displayOrder: 1,
        reason: 'publish tg',
      })),
    );

    const catRow = await fixture.asRuntime(async (client) =>
      (await client.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0],
    );
    const catVersion = Number(catRow?.row_version ?? '1');

    await fixture.asRuntime((client) =>
      publishChannelCatalog(client, actor(), adminConfig, cmdReq('PublishChannelCatalog', 'catalog:current', {
        draftIds: [draftOutcome.entityId],
        expectedDraftVersions: { [draftOutcome.entityId]: 1 },
        reason: 'publish tg',
      }, catVersion)),
    );

    // Maintenance ON on published connection -> 409 CHANNEL_MAINTENANCE_CONFLICT
    await expect(
      fixture.asRuntime((client) =>
        setChannelMaintenance(client, actor(), tgConnId, cmdReq('SetChannelMaintenance', `connection:${tgConnId}`, {
          mode: 'ON' as const,
          reason: 'should conflict',
        }, 2)),
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CHANNEL_MAINTENANCE_CONFLICT' });

    // Wrong If-Match -> 412, missing If-Match -> 428
    await expect(
      fixture.asRuntime((client) =>
        setChannelMaintenance(client, actor(), tgConnId, cmdReq('SetChannelMaintenance', `connection:${tgConnId}`, {
          mode: 'ON' as const,
          reason: 'bad etag',
        }, 99)),
      ),
    ).rejects.toMatchObject({ status: 412 });

    expect(() => parseIfMatch(undefined)).toThrow(ChannelAdminFailure);
    try {
      parseIfMatch(undefined);
    } catch (err) {
      expect(err).toMatchObject({ status: 428 });
    }

    // Second connection in maintenance=true cannot be published
    const { connectionId: vkConnId } = await seedPublishableConnection('VK');
    await fixture.asRuntime((client) =>
      setChannelMaintenance(client, actor(), vkConnId, cmdReq('SetChannelMaintenance', `connection:${vkConnId}`, {
        mode: 'ON' as const,
        reason: 'vk maintenance',
      }, 2)),
    );
    const vkDraft = await fixture.asRuntime((client) =>
      createChannelOptionDraft(client, actor(), 'VK', cmdReq('CreateChannelOptionDraft', 'option:VK', {
        offerEnabled: true,
        connectionId: vkConnId,
        purposeBundle: 'REQUEST_CONFIRMATION' as const,
        displayLabel: 'VK',
        displayOrder: 2,
        reason: 'vk draft',
      })),
    );

    await expect(
      fixture.asRuntime((client) =>
        publishChannelCatalog(client, actor(), adminConfig, cmdReq('PublishChannelCatalog', 'catalog:current', {
          draftIds: [vkDraft.entityId],
          expectedDraftVersions: { [vkDraft.entityId]: 1 },
          reason: 'should fail on maintenance',
        }, catVersion + 1)),
      ),
    ).rejects.toBeInstanceOf(ChannelAdminFailure);

    // Maintenance OFF leaves VK hidden until a separate publication
    await fixture.asRuntime((client) =>
      setChannelMaintenance(client, actor(), vkConnId, cmdReq('SetChannelMaintenance', `connection:${vkConnId}`, {
        mode: 'OFF' as const,
        reason: 'vk back',
      }, 3)),
    );
    const publishedVk = await fixture.asRuntime(async (client) =>
      (await client.query(
        `SELECT 1 FROM foundation.channel_offer_catalog_current cur
         JOIN foundation.channel_offer_catalog_entries e ON e.catalog_id = cur.catalog_id
         JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
         WHERE cur.singleton AND v.connection_id = $1 AND v.offer_enabled`,
        [vkConnId],
      )).rowCount,
    );
    expect(publishedVk).toBe(0);
  });

  it('concurrent Publish + SetChannelMaintenance(ON) leaves a valid state (never both published and maintenance=true)', async () => {
    const { connectionId: maxConnId } = await seedPublishableConnection('MAX');
    const draft = await fixture.asRuntime((client) =>
      createChannelOptionDraft(client, actor(), 'MAX', cmdReq('CreateChannelOptionDraft', 'option:MAX', {
        offerEnabled: true,
        connectionId: maxConnId,
        purposeBundle: 'REQUEST_CONFIRMATION' as const,
        displayLabel: 'MAX',
        displayOrder: 3,
        reason: 'race test',
      })),
    );

    const catRow = await fixture.asRuntime(async (client) =>
      (await client.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0],
    );
    const catVersion = Number(catRow?.row_version ?? '1');

    const [pubRes, maintRes] = await Promise.allSettled([
      fixture.asRuntime((client) =>
        publishChannelCatalog(client, actor(), adminConfig, cmdReq('PublishChannelCatalog', 'catalog:current', {
          draftIds: [draft.entityId],
          expectedDraftVersions: { [draft.entityId]: 1 },
          reason: 'concurrent publish',
        }, catVersion)),
      ),
      fixture.asRuntime((client) =>
        setChannelMaintenance(client, actor(), maxConnId, cmdReq('SetChannelMaintenance', `connection:${maxConnId}`, {
          mode: 'ON' as const,
          reason: 'concurrent maintenance',
        }, 2)),
      ),
    ]);

    // At least one succeeded, never both
    const raceOutcome = [pubRes, maintRes];
    const succeeded = raceOutcome.filter((r) => r.status === 'fulfilled').length;
    expect(succeeded).toBe(1);
    for (const r of raceOutcome) {
      if (r.status === 'rejected') {
        expect(r.reason).not.toBeInstanceOf(TypeError);
        expect((r.reason as { code?: string }).code).not.toBe('40P01');
        expect(
          r.reason instanceof ChannelAdminFailure || r.reason instanceof RequestFailure,
        ).toBe(true);
      }
    }

    const invariantViolated = await fixture.asRuntime(async (client) => {
      const { rows: [row] } = await client.query<{ bad: boolean }>(`
        SELECT EXISTS (
          SELECT 1
            FROM foundation.channel_offer_catalog_current cur
            JOIN foundation.channel_offer_catalog_entries e ON e.catalog_id = cur.catalog_id
            JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
            JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = v.connection_id
           WHERE cur.singleton AND v.offer_enabled AND ctl.maintenance
        ) AS bad`);
      return row?.bad ?? true;
    });
    expect(invariantViolated).toBe(false);
  });

  it('OutboxStore DEFER survives >3 defers without ATTEMPTS_EXHAUSTED, and maintenance OFF accelerates only 8 send types (excluding RECONCILE)', async () => {
    const store = createTestOutboxStore(fixture.runtime);
    const deferEventId = randomUUID();
    const reconcileEventId = randomUUID();
    const sendEventId = randomUUID();

    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, status, next_attempt_at)
         VALUES ($1::uuid, $2::uuid, 'P07_CLIENT_MESSAGE', '{}'::jsonb, 'PENDING', clock_timestamp())`,
        [randomUUID(), deferEventId],
      );
    });

    // Defer 5 times (> OUTBOX_MAX_ATTEMPTS = 3)
    const workerOwner = randomUUID();
    for (let i = 0; i < 5; i += 1) {
      await fixture.asRuntime((client) =>
        client.query(`UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE event_id = $1::uuid`, [deferEventId]),
      );
      const lease = await store.claim(workerOwner, ['P07_CLIENT_MESSAGE'], 30_000);
      if (!lease || lease.eventId !== deferEventId) { throw new Error('Expected claimed defer event'); }
      const res = await store.withLease(lease, () => Promise.resolve({ finish: 'DEFER' as const, value: undefined, deferDelayMs: 60_000 }));
      expect(res.owned).toBe(true);
      expect(res.deferred).toBe(true);
    }

    const { rows: [deferRow] } = await fixture.runtime.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
      `SELECT status, attempt_count, last_error_code FROM foundation.outbox_events WHERE event_id = $1::uuid`,
      [deferEventId],
    );
    expect(deferRow?.status).toBe('PENDING');
    expect(deferRow?.attempt_count).toBe(0);
    expect(deferRow?.last_error_code).toBeNull();

    // Test SetChannelMaintenance(OFF) accelerates 8 send types but NOT P07_NOTIFICATION_RECONCILE
    await fixture.asRuntime(async (client) => {
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, status, next_attempt_at)
         VALUES
           ($1::uuid, $2::uuid, 'P07_NOTIFICATION_RECONCILE', '{}'::jsonb, 'PENDING', clock_timestamp() + interval '10 minutes'),
           ($3::uuid, $4::uuid, 'P07_CLIENT_MESSAGE', '{}'::jsonb, 'PENDING', clock_timestamp() + interval '10 minutes')`,
        [randomUUID(), reconcileEventId, randomUUID(), sendEventId],
      );
    });

    const { connectionId: offConnId } = await seedPublishableConnection('TG');
    await fixture.asRuntime((client) =>
      setChannelMaintenance(client, actor(), offConnId, cmdReq('SetChannelMaintenance', `connection:${offConnId}`, {
        mode: 'ON' as const,
        reason: 'prep off test',
      }, 2)),
    );
    const offOutcome = await fixture.asRuntime((client) =>
      setChannelMaintenance(client, actor(), offConnId, cmdReq('SetChannelMaintenance', `connection:${offConnId}`, {
        mode: 'OFF' as const,
        reason: 'accelerate 8 types',
      }, 3)),
    );
    expect(MAINTENANCE_OFF_ACCELERATED_TYPES).not.toContain('P07_NOTIFICATION_RECONCILE');
    expect(MAINTENANCE_OFF_ACCELERATED_TYPES).toHaveLength(8);
    expect(offOutcome.applied).toBe(true);

    const { rows: [recRow] } = await fixture.runtime.query<{ future: boolean }>(
      `SELECT (next_attempt_at > clock_timestamp() + interval '5 minutes') AS future FROM foundation.outbox_events WHERE event_id = $1::uuid`,
      [reconcileEventId],
    );
    const { rows: [sndRow] } = await fixture.runtime.query<{ due: boolean }>(
      `SELECT (next_attempt_at <= clock_timestamp() + interval '5 seconds') AS due FROM foundation.outbox_events WHERE event_id = $1::uuid`,
      [sendEventId],
    );
    expect(recRow?.future).toBe(true);
    expect(sndRow?.due).toBe(true);
  });

  it('reserve failover skips maintenance reserve and returns DEFER when all eligible reserves are in maintenance', async () => {
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();

    const primary = await seedBoundAccount(fixture, keyring, keySlots, '+79992223344', { provider: 'TG', mode: 'ALLOWED', withProof: true });
    const { connectionId: maxConnId } = await seedPublishableConnection('MAX');

    const crossDocId = randomUUID();
    const crossDocVersionId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(
        `INSERT INTO foundation.legal_documents (id, purpose, kind, current_version_id)
         VALUES ($1::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', NULL)`,
        [crossDocId],
      );
      await client.query(
        `INSERT INTO foundation.legal_document_versions
           (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
         VALUES ($1::uuid, $2::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross Consent', 'body',
           encode(sha256(convert_to('body', 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:cross', $3::uuid)`,
        [crossDocVersionId, crossDocId, fixture.staffId],
      );
      await client.query(
        `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
        [crossDocId, crossDocVersionId],
      );
    });

    // Bind a second messenger (MAX, CUSTOMER_CONSENT) directly to primary.identityId, then put MAX in maintenance
    await fixture.asRuntime(async (client) => {
      const maxEndpointId = randomUUID();
      const maxBindingId = randomUUID();
      const crossConsentId = randomUUID();
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
        [maxEndpointId, maxConnId, `max-res-${randomUUID().slice(0, 8)}`],
      );
      const maxBindingV1 = randomUUID();
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [maxBindingV1, maxEndpointId, primary.identityId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', 'synthetic basis', 'CHANNEL', $5)`,
        [crossConsentId, maxEndpointId, crossDocId, crossDocVersionId, randomUUID()],
      );
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'CONSENT_CHANGED', revoked_at = clock_timestamp() WHERE id = $1::uuid`,
        [maxBindingV1],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4::uuid)`,
        [maxBindingId, maxEndpointId, primary.identityId, crossConsentId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         SELECT $1::uuid, $2::uuid, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
           FROM foundation.legal_document_versions v WHERE v.id = $3::uuid`,
        [randomUUID(), maxEndpointId, fixture.consentDocumentVersionId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, sender_link_kind, number_digest, payload_sha256,
            issued_at, received_at, valid_until, state)
         SELECT $1::uuid, $2::uuid, $3::uuid, 'MAX_BOT_CONTACT', 'MAX_BOT_HMAC', cp.number_digest, $4,
                clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '15 minutes', 'FRESH'
           FROM foundation.channel_proofs cp
          WHERE cp.endpoint_id = $5::uuid
          LIMIT 1`,
        [randomUUID(), maxConnId, maxEndpointId, 'c'.repeat(64), primary.endpointId],
      );
      const auditId = randomUUID();
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1::uuid, 'SetReserveNotification', $2::uuid, '{}'::jsonb)`,
        [auditId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.identity_notification_settings
           (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id)
         VALUES ($1::uuid, true, 1, $2::uuid, $3::uuid)`,
        [primary.identityId, primary.endpointId, auditId],
      );
    });
    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.channel_connection_controls SET maintenance = true, maintenance_reason = 'max maint', row_version = row_version + 1 WHERE connection_id = $1::uuid`,
        [maxConnId],
      );
    });

    const selected = await fixture.asRuntime((client) =>
      selectReserveCandidate(client, {
        recipientIdentityId: primary.identityId,
        primaryOrOriginEndpointId: primary.endpointId,
        excludedProvider: 'TG',
        originConsentId: null,
      }),
    );
    expect(selected.ok).toBe(false);
    if (!selected.ok) {
      expect(selected.reason).toBe('CHANNEL_MAINTENANCE');
    }

    // End-to-end execution of createNotificationHandlers:
    // 1) Primary in maintenance -> DEFER (no FAILED/CHANNEL_NOT_READY rows)
    // 2) Reserve failover with all reserves in maintenance (!reserveAttempt) -> DEFER
    // 3) Reserve failover skips maintenance reserve (maxConnId) and delivers on healthy reserve (maxConn2Id)
    // 4) handleGroupCopyPhaseA -> DEFER when co-member's connection is in maintenance
    const { gate, journal, audit } = await initReadyGate(fixture);
    const basics = await seedCatalogBasics(fixture);

    // Helper to wrap OutboxStore so we observe every DEFER returned by Phase A handlers.
    function makeDeferredSpyStore() {
      const base = createTestOutboxStore(fixture.runtime);
      const deferredEvents: string[] = [];
      const wrapped: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, base, {
        withLease: async (
          lease: Parameters<OutboxStore['withLease']>[0],
          work: Parameters<OutboxStore['withLease']>[1],
          options?: Parameters<OutboxStore['withLease']>[2],
        ) => {
          const res = await base.withLease(lease, work, options);
          if (res.deferred) {
            deferredEvents.push(lease.eventType);
          }
          return res;
        },
      });
      return { base, wrapped, deferredEvents };
    }

    // (1) Primary in maintenance -> DEFER on REQUEST_EFFECT_RECORDED with zero FAILED / CHANNEL_NOT_READY rows
    {
      const { connectionId: primMaintConnId } = await seedPublishableConnection('TG');
      const primMaintAcc = await seedBoundAccount(fixture, keyring, keySlots, '+79992223355', {
        provider: 'TG',
        connectionId: primMaintConnId,
      });
      const req = await submitChannelRequest(fixture, keyring, keySlots, basics, primMaintAcc.context, '+79992223355');
      await fixture.asRuntime((client) =>
        client.query(
          `UPDATE foundation.channel_connection_controls
              SET maintenance = true, maintenance_reason = 'primary maint', row_version = row_version + 1
            WHERE connection_id = $1::uuid`,
          [primMaintConnId],
        ),
      );
      const { base, wrapped, deferredEvents } = makeDeferredSpyStore();
      const tgAdapter = createControllableAdapter({ provider: 'TG' });
      const handlers = createNotificationHandlers(wrapped, {
        adapters: createAdapterRegistry(new Map([[primMaintConnId, tgAdapter]])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(0),
      });
      const { rows: [ev] } = await fixture.runtime.query<{ id: string }>(
        `SELECT id FROM foundation.outbox_events WHERE payload->>'requestId' = $1 AND event_type = 'REQUEST_EFFECT_RECORDED'`,
        [req.receipt.requestId],
      );
      if (!ev) { throw new Error('Expected REQUEST_EFFECT_RECORDED outbox row'); }
      await fixture.runtime.query(
        `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [ev.id],
      );
      let lease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      while (lease && (lease.payload as { requestId?: string } | null)?.requestId !== req.receipt.requestId) {
        await base.complete(lease);
        lease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      }
      if (!lease) { throw new Error('Expected claimed REQUEST_EFFECT_RECORDED lease'); }
      const handler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!handler) { throw new Error('Expected REQUEST_EFFECT_RECORDED handler'); }
      expect(await handler(lease, new AbortController().signal)).toBe('SETTLED');
      expect(deferredEvents).toEqual(['REQUEST_EFFECT_RECORDED']);
      expect(tgAdapter.sendCalls).toHaveLength(0);

      const { rows: [outboxAfter] } = await fixture.runtime.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
        `SELECT status, attempt_count, last_error_code FROM foundation.outbox_events WHERE id = $1::uuid`,
        [ev.id],
      );
      expect(outboxAfter).toEqual({ status: 'PENDING', attempt_count: 0, last_error_code: null });

      const { rows: failedAttempts } = await fixture.runtime.query<{ state: string; failure_code: string | null }>(
        `SELECT state, failure_code FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND (state = 'FAILED' OR failure_code = 'CHANNEL_NOT_READY')`,
        [req.receipt.requestId],
      );
      expect(failedAttempts).toHaveLength(0);
      await fixture.runtime.query(`UPDATE foundation.outbox_events SET status = 'EXPANDED' WHERE id = $1::uuid`, [ev.id]);
    }

    // (2) & (3) Reserve failover: DEFER on first pass (!reserveAttempt) when all reserves are in maintenance,
    // then skip maintenance reserve (maxConnId) and deliver on healthy reserve (maxConn2Id).
    {
      const { connectionId: maxConn2Id } = await seedPublishableConnection('MAX');
      const maxEndpoint2Id = randomUUID();
      const maxBinding2Id = randomUUID();
      const crossConsent2Id = randomUUID();
      await fixture.asRuntime(async (client) => {
        await client.query(
          `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
           VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
          [maxEndpoint2Id, maxConn2Id, `max-res2-${randomUUID().slice(0, 8)}`],
        );
        const maxBinding2V1 = randomUUID();
        await client.query(
          `INSERT INTO foundation.endpoint_bindings
             (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
          [maxBinding2V1, maxEndpoint2Id, primary.identityId],
        );
        await client.query(
          `INSERT INTO foundation.consent_records
             (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', 'synthetic basis', 'CHANNEL', $5)`,
          [crossConsent2Id, maxEndpoint2Id, crossDocId, crossDocVersionId, randomUUID()],
        );
        await client.query(
          `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'CONSENT_CHANGED', revoked_at = clock_timestamp() WHERE id = $1::uuid`,
          [maxBinding2V1],
        );
        await client.query(
          `INSERT INTO foundation.endpoint_bindings
             (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4::uuid)`,
          [maxBinding2Id, maxEndpoint2Id, primary.identityId, crossConsent2Id],
        );
        await client.query(
          `INSERT INTO foundation.consent_records
             (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
           SELECT $1::uuid, $2::uuid, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
             FROM foundation.legal_document_versions v WHERE v.id = $3::uuid`,
          [randomUUID(), maxEndpoint2Id, fixture.consentDocumentVersionId, randomUUID()],
        );
        await client.query(
          `INSERT INTO foundation.channel_proofs
             (id, connection_id, endpoint_id, method, sender_link_kind, number_digest, payload_sha256,
              issued_at, received_at, valid_until, state)
           SELECT $1::uuid, $2::uuid, $3::uuid, 'MAX_BOT_CONTACT', 'MAX_BOT_HMAC', cp.number_digest, $4,
                  clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '15 minutes', 'FRESH'
             FROM foundation.channel_proofs cp
            WHERE cp.endpoint_id = $5::uuid
            LIMIT 1`,
          [randomUUID(), maxConn2Id, maxEndpoint2Id, 'd'.repeat(64), primary.endpointId],
        );
        await client.query(
          `UPDATE foundation.channel_connection_controls SET maintenance = true, maintenance_reason = 'max2 maint', row_version = row_version + 1 WHERE connection_id = $1::uuid`,
          [maxConn2Id],
        );
      });
      await fixture.basis((client) =>
        client.query(
          `UPDATE foundation.channel_endpoints SET last_seen_at = clock_timestamp() + interval '5 minutes' WHERE id = $1::uuid`,
          [primary.endpointId],
        ),
      );
      // Advance maxEndpointId (created earlier at line 400) so maxConnId is preferred over maxConn2Id when both are healthy
      await fixture.basis((client) =>
        client.query(
          `UPDATE foundation.channel_endpoints SET last_seen_at = clock_timestamp() + interval '5 minutes' WHERE connection_id = $1::uuid`,
          [maxConnId],
        ),
      );

      const primaryReq = await submitChannelRequest(fixture, keyring, keySlots, basics, primary.context, '+79992223344');
      const tgFailAdapter = createControllableAdapter({
        provider: 'TG',
        onSend: () => Promise.resolve({
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: null,
          failureKind: 'BLOCKED',
        }),
      });
      const max1Adapter = createControllableAdapter({ provider: 'MAX' });
      const max2Adapter = createControllableAdapter({ provider: 'MAX' });

      const { base, wrapped, deferredEvents } = makeDeferredSpyStore();
      const handlers = createNotificationHandlers(wrapped, {
        adapters: createAdapterRegistry(new Map([
          [primary.context.connectionId, tgFailAdapter],
          [maxConnId, max1Adapter],
          [maxConn2Id, max2Adapter],
        ])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(0),
      });

      const primLease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!primLease) { throw new Error('Expected REQUEST_EFFECT_RECORDED lease'); }
      const primHandler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!primHandler) { throw new Error('Expected REQUEST_EFFECT_RECORDED handler'); }
      await primHandler(primLease, new AbortController().signal);
      expect(tgFailAdapter.sendCalls).toHaveLength(1);

      // Run reserve handler while BOTH reserves are in maintenance -> DEFER on first pass (!reserveAttempt)
      const resLease1 = await base.claim(randomUUID(), ['P07_NOTIFICATION_RESERVE'], 30_000);
      if (!resLease1) { throw new Error('Expected P07_NOTIFICATION_RESERVE lease'); }
      const resHandler = handlers.get('P07_NOTIFICATION_RESERVE');
      if (!resHandler) { throw new Error('Expected P07_NOTIFICATION_RESERVE handler'); }
      expect(await resHandler(resLease1, new AbortController().signal)).toBe('SETTLED');
      expect(deferredEvents).toContain('P07_NOTIFICATION_RESERVE');
      expect(max1Adapter.sendCalls).toHaveLength(0);
      expect(max2Adapter.sendCalls).toHaveLength(0);

      const { rows: reserveRowsAfterDefer } = await fixture.runtime.query(
        `SELECT state, failure_code FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [primaryReq.receipt.requestId],
      );
      expect(reserveRowsAfterDefer).toHaveLength(0);

      // Lift maintenance on maxConn2Id (keeping maxConnId in maintenance) -> failover delivers on maxConn2Id
      await fixture.asRuntime((client) =>
        client.query(
          `UPDATE foundation.channel_connection_controls SET maintenance = false, maintenance_reason = NULL, row_version = row_version + 1 WHERE connection_id = $1::uuid`,
          [maxConn2Id],
        ),
      );
      await fixture.runtime.query(
        `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
        [resLease1.id],
      );
      const resLease2 = await base.claim(randomUUID(), ['P07_NOTIFICATION_RESERVE'], 30_000);
      if (!resLease2) { throw new Error('Expected P07_NOTIFICATION_RESERVE lease after maintenance OFF'); }
      await resHandler(resLease2, new AbortController().signal);

      expect(max1Adapter.sendCalls).toHaveLength(0);
      expect(max2Adapter.sendCalls).toHaveLength(1);
      expect(max2Adapter.sendCalls[0]?.route.connectionId).toBe(maxConn2Id);

      const { rows: [reserveSent] } = await fixture.runtime.query<{ state: string; connection_id: string }>(
        `SELECT state, connection_id FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
        [primaryReq.receipt.requestId],
      );
      expect(reserveSent).toEqual({ state: 'SENT', connection_id: maxConn2Id });
    }

    // (4) handleGroupCopyPhaseA -> DEFER when co-member's connection is in maintenance
    {
      const ownerPhone = '+79992223361';
      const memberPhone = '+79992223362';
      const owner = await seedBoundAccount(fixture, keyring, keySlots, ownerPhone, { provider: 'TG', mode: 'ALLOWED' });
      const member = await seedBoundAccount(fixture, keyring, keySlots, memberPhone, { provider: 'TG', mode: 'ALLOWED' });

      for (const ctx of [owner.context, member.context]) {
        const cur = await fixture.asRuntime((tx) => getVisibilitySettings(tx, gate, ctx));
        await updateVisibilitySettings(fixture.runtime, audit, keyring, gate, journal, {
          context: ctx,
          idempotencyKey: randomUUID(),
          ifMatch: cur.settingsETag,
          patch: {
            addressVisible: true,
            contactsVisible: true,
            filesVisible: true,
            messagesVisible: true,
            manageAllowed: true,
            notifyOthers: true,
          },
        });
      }

      const invPorts = { ring: keyring, keySlots, gate, audit, journal, activityPolicy: channelActivityPolicy };
      const inv = await inviteToGroup(fixture.runtime, invPorts, {
        context: owner.context,
        destinationKind: 'NEW_GROUP',
        targetNumber: memberPhone,
        idempotencyKey: randomUUID(),
      });
      if (inv.replayed) { throw new Error('Expected fresh invitation'); }
      const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>('SELECT clock_timestamp() AS now FROM pg_sleep(0.02)');
      const now = clk?.now ?? new Date();
      await acceptInvitation(fixture.runtime, invPorts, {
        claim: { context: member.context, proof: makeProof(member.context, memberPhone, { issuedAt: now, receivedAt: now }) },
        token: inv.linkToken,
        ifMatch: '0',
        idempotencyKey: randomUUID(),
      });

      const groupReq = await submitChannelRequest(fixture, keyring, keySlots, basics, owner.context, ownerPhone);
      const ownerAdapter = createControllableAdapter({ provider: 'TG' });
      const memberAdapter = createControllableAdapter({ provider: 'TG' });
      const { base, wrapped, deferredEvents } = makeDeferredSpyStore();
      const handlers = createNotificationHandlers(wrapped, {
        adapters: createAdapterRegistry(new Map([
          [owner.context.connectionId, ownerAdapter],
          [member.context.connectionId, memberAdapter],
        ])),
        templates: createSyntheticTemplates(),
        gate,
        notificationsSince: new Date(0),
      });

      const ownerLease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
      if (!ownerLease) { throw new Error('Expected REQUEST_EFFECT_RECORDED lease for group owner'); }
      const ownerHandler = handlers.get('REQUEST_EFFECT_RECORDED');
      if (!ownerHandler) { throw new Error('Expected REQUEST_EFFECT_RECORDED handler'); }
      await ownerHandler(ownerLease, new AbortController().signal);
      expect(ownerAdapter.sendCalls).toHaveLength(1);

      await fixture.asRuntime((client) =>
        client.query(
          `UPDATE foundation.channel_connection_controls
              SET maintenance = true, maintenance_reason = 'copy maint', row_version = row_version + 1
            WHERE connection_id = $1::uuid`,
          [member.context.connectionId],
        ),
      );
      const copyLease = await base.claim(randomUUID(), ['P07_NOTIFICATION_COPY'], 30_000);
      if (!copyLease) { throw new Error('Expected P07_NOTIFICATION_COPY lease'); }
      const copyHandler = handlers.get('P07_NOTIFICATION_COPY');
      if (!copyHandler) { throw new Error('Expected P07_NOTIFICATION_COPY handler'); }
      expect(await copyHandler(copyLease, new AbortController().signal)).toBe('SETTLED');
      expect(deferredEvents).toContain('P07_NOTIFICATION_COPY');
      expect(memberAdapter.sendCalls).toHaveLength(0);

      const { rows: [copyOutbox] } = await fixture.runtime.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
        `SELECT status, attempt_count, last_error_code FROM foundation.outbox_events WHERE id = $1::uuid`,
        [copyLease.id],
      );
      expect(copyOutbox).toEqual({ status: 'PENDING', attempt_count: 0, last_error_code: null });

      const { rows: copyAttempts } = await fixture.runtime.query(
        `SELECT state, failure_code FROM foundation.notification_attempts
          WHERE request_id = $1::uuid AND recipient_identity_id = $2::uuid`,
        [groupReq.receipt.requestId, member.identityId],
      );
      expect(copyAttempts).toHaveLength(0);
    }
  });

  it('handleReservePhaseA returns DEFER when a PENDING in_flight=false RESERVE attempt already exists and reserve enters maintenance', async () => {
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const { connectionId: primConnId } = await seedPublishableConnection('TG');
    const { connectionId: resConnId } = await seedPublishableConnection('MAX');
    const primAcc = await seedBoundAccount(fixture, keyring, keySlots, '+79992223377', {
      provider: 'TG',
      connectionId: primConnId,
      mode: 'ALLOWED',
      withProof: true,
    });

    // Reuse or create CROSS_CHANNEL_IDENTITY legal document
    const existingDoc = await fixture.migrator.query<{ id: string; current_version_id: string | null }>(
      `SELECT id, current_version_id FROM foundation.legal_documents
        WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'`,
    );
    let crossDocId = existingDoc.rows[0]?.id ?? '';
    let crossDocVersionId = existingDoc.rows[0]?.current_version_id ?? '';
    if (!crossDocId || !crossDocVersionId) {
      crossDocId = randomUUID();
      crossDocVersionId = randomUUID();
      await fixture.basis(async (client) => {
        await client.query(
          `INSERT INTO foundation.legal_documents (id, purpose, kind, current_version_id)
           VALUES ($1::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', NULL)`,
          [crossDocId],
        );
        await client.query(
          `INSERT INTO foundation.legal_document_versions
             (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
           VALUES ($1::uuid, $2::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross Consent', 'body',
             encode(sha256(convert_to('body', 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:cross', $3::uuid)`,
          [crossDocVersionId, crossDocId, fixture.staffId],
        );
        await client.query(
          `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
          [crossDocId, crossDocVersionId],
        );
      });
    }

    await fixture.asRuntime(async (client) => {
      const resEndpointId = randomUUID();
      const resBindingV1 = randomUUID();
      const resBindingId = randomUUID();
      const crossConsentId = randomUUID();
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
         VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
        [resEndpointId, resConnId, `max-defer2-${randomUUID().slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [resBindingV1, resEndpointId, primAcc.identityId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CROSS_CHANNEL_IDENTITY', 'GIVEN', 'synthetic basis', 'CHANNEL', $5)`,
        [crossConsentId, resEndpointId, crossDocId, crossDocVersionId, randomUUID()],
      );
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'CONSENT_CHANGED', revoked_at = clock_timestamp() WHERE id = $1::uuid`,
        [resBindingV1],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 2, 'ACTIVE', 'ALLOWED', 'CUSTOMER_CONSENT', $4::uuid)`,
        [resBindingId, resEndpointId, primAcc.identityId, crossConsentId],
      );
      await client.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref)
         SELECT $1::uuid, $2::uuid, v.document_id, v.id, 'REQUEST_PROCESSING', 'GIVEN', v.legal_basis, 'CHANNEL', $4
           FROM foundation.legal_document_versions v WHERE v.id = $3::uuid`,
        [randomUUID(), resEndpointId, fixture.consentDocumentVersionId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, sender_link_kind, number_digest, payload_sha256,
            issued_at, received_at, valid_until, state)
         SELECT $1::uuid, $2::uuid, $3::uuid, 'MAX_BOT_CONTACT', 'MAX_BOT_HMAC', cp.number_digest, $4,
                clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '15 minutes', 'FRESH'
           FROM foundation.channel_proofs cp
          WHERE cp.endpoint_id = $5::uuid
          LIMIT 1`,
        [randomUUID(), resConnId, resEndpointId, 'e'.repeat(64), primAcc.endpointId],
      );
      const auditId = randomUUID();
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1::uuid, 'SetReserveNotification', $2::uuid, '{}'::jsonb)`,
        [auditId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.identity_notification_settings
           (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id)
         VALUES ($1::uuid, true, 1, $2::uuid, $3::uuid)`,
        [primAcc.identityId, primAcc.endpointId, auditId],
      );
    });

    const { gate } = await initReadyGate(fixture);
    const basics = await seedCatalogBasics(fixture);
    const req = await submitChannelRequest(fixture, keyring, keySlots, basics, primAcc.context, '+79992223377');

    const base = createTestOutboxStore(fixture.runtime);
    const deferredEvents: string[] = [];
    const wrapped: OutboxStore = Object.assign(Object.create(OutboxStore.prototype) as OutboxStore, base, {
      withLease: async (
        lease: Parameters<OutboxStore['withLease']>[0],
        work: Parameters<OutboxStore['withLease']>[1],
        options?: Parameters<OutboxStore['withLease']>[2],
      ) => {
        const res = await base.withLease(lease, work, options);
        if (res.deferred) {
          deferredEvents.push(lease.eventType);
        }
        return res;
      },
    });

    const tgFailAdapter = createControllableAdapter({
      provider: 'TG',
      onSend: () => Promise.resolve({
        outcome: 'FAILED',
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'BLOCKED',
      }),
    });
    let maxCalls = 0;
    const maxAdapter = createControllableAdapter({
      provider: 'MAX',
      onSend: () => {
        maxCalls += 1;
        return Promise.resolve(
          maxCalls === 1
            ? { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'TEMPORARY' }
            : { outcome: 'SENT', externalMessageId: 'max-ok-after-defer', retryAfterMs: null, failureKind: null },
        );
      },
    });
    const handlers = createNotificationHandlers(wrapped, {
      adapters: createAdapterRegistry(new Map([
        [primConnId, tgFailAdapter],
        [resConnId, maxAdapter],
      ])),
      templates: createSyntheticTemplates(),
      gate,
      notificationsSince: new Date(0),
    });

    // Step 1: Primary fails BLOCKED -> enqueues P07_NOTIFICATION_RESERVE
    let primLease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
    while (primLease && (primLease.payload as { requestId?: string } | null)?.requestId !== req.receipt.requestId) {
      await base.complete(primLease);
      primLease = await base.claim(randomUUID(), ['REQUEST_EFFECT_RECORDED'], 30_000);
    }
    if (!primLease) { throw new Error('Expected REQUEST_EFFECT_RECORDED lease'); }
    const primHandler = handlers.get('REQUEST_EFFECT_RECORDED');
    if (!primHandler) { throw new Error('Expected REQUEST_EFFECT_RECORDED handler'); }
    await primHandler(primLease, new AbortController().signal);
    expect(tgFailAdapter.sendCalls).toHaveLength(1);

    const { rows: [primaryAttempt] } = await fixture.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid AND attempt_kind = 'PRIMARY'`,
      [req.receipt.requestId],
    );
    if (!primaryAttempt) { throw new Error('Expected PRIMARY attempt row'); }

    // Step 2: First reserve execution creates RESERVE row and hits TEMPORARY failure -> state = PENDING, in_flight = false, RETRY
    let resLease1 = await base.claim(randomUUID(), ['P07_NOTIFICATION_RESERVE'], 30_000);
    while (resLease1 && (resLease1.payload as { attemptId?: string } | null)?.attemptId !== primaryAttempt.id) {
      await base.complete(resLease1);
      resLease1 = await base.claim(randomUUID(), ['P07_NOTIFICATION_RESERVE'], 30_000);
    }
    if (!resLease1) { throw new Error('Expected P07_NOTIFICATION_RESERVE lease (pass 1)'); }
    const resHandler = handlers.get('P07_NOTIFICATION_RESERVE');
    if (!resHandler) { throw new Error('Expected P07_NOTIFICATION_RESERVE handler'); }
    await resHandler(resLease1, new AbortController().signal);
    expect(maxAdapter.sendCalls).toHaveLength(1);

    const { rows: [reserveBeforeMaint] } = await fixture.runtime.query<{
      state: string;
      in_flight: boolean;
      failure_code: string | null;
    }>(
      `SELECT state, in_flight, failure_code FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
      [req.receipt.requestId],
    );
    expect(reserveBeforeMaint).toEqual({ state: 'PENDING', in_flight: false, failure_code: null });

    // Step 3: Reserve connection enters maintenance=true; second reserve pass hits existing-row DEFER branch
    await fixture.asRuntime((client) =>
      client.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = true, maintenance_reason = 'reserve maint after retry', row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [resConnId],
      ),
    );
    await fixture.runtime.query(
      `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1::uuid`,
      [resLease1.id],
    );
    const resLease2 = await base.claim(randomUUID(), ['P07_NOTIFICATION_RESERVE'], 30_000);
    if (!resLease2 || resLease2.id !== resLease1.id) { throw new Error('Expected P07_NOTIFICATION_RESERVE lease (pass 2)'); }
    expect(await resHandler(resLease2, new AbortController().signal)).toBe('SETTLED');
    expect(deferredEvents).toEqual(['P07_NOTIFICATION_RESERVE']);
    expect(maxAdapter.sendCalls).toHaveLength(1);

    // Outbox stays PENDING without consuming attempt_count; RESERVE attempt stays PENDING (no FAILED / CHANNEL_NOT_READY)
    const { rows: [outboxAfterDefer] } = await fixture.runtime.query<{ status: string; attempt_count: number }>(
      `SELECT status, attempt_count FROM foundation.outbox_events WHERE id = $1::uuid`,
      [resLease2.id],
    );
    expect(outboxAfterDefer).toEqual({ status: 'PENDING', attempt_count: 1 });

    const { rows: reserveAfterDefer } = await fixture.runtime.query<{
      state: string;
      in_flight: boolean;
      failure_code: string | null;
    }>(
      `SELECT state, in_flight, failure_code FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND attempt_kind = 'RESERVE'`,
      [req.receipt.requestId],
    );
    expect(reserveAfterDefer).toEqual([{ state: 'PENDING', in_flight: false, failure_code: null }]);
    await fixture.runtime.query(`UPDATE foundation.outbox_events SET status = 'EXPANDED' WHERE id = $1::uuid`, [resLease2.id]);
  });

  it('serializes SetChannelMaintenance(ON) with client write via (2) p07_connection_lock_key and runs admin race without 40P01 deadlock', async () => {
    const { connectionId } = await seedPublishableConnection('TG');
    const keyring = createP0705Keyring();
    const keySlots = createMemoryKeySlots();
    const acc = await seedBoundAccount(fixture, keyring, keySlots, '+79993334455', {
      provider: 'TG',
      connectionId,
    });
    const { gate } = await initReadyGate(fixture);
    const basics = await seedCatalogBasics(fixture);

    const submitPorts: ChannelSubmitPorts = {
      ring: keyring,
      keySlots,
      policyId: fixture.policyId,
      activityPolicy: channelActivityPolicy,
      revocationGate: gate,
      city: () => Promise.resolve({ cityId: fixture.cityId, cityVersionId: fixture.cityVersionId, timezone: 'Europe/Moscow' }),
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      target: () => 'NEW',
      aggregate: async (inner, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('Missing revision ids'); }
        const cfg = { ring: keyring, keySlots, environment: keySlots.environment };
        await writeContact(inner, cfg, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(inner, cfg, input.row, address, 1, input.form.address);
        await writeAppliance(inner, cfg, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(inner, input.row.id, preference, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
      },
    };

    // Concurrent SetChannelMaintenance(ON) vs client submit
    const [mRes, cRes] = await Promise.allSettled([
      fixture.asRuntime((client) =>
        setChannelMaintenance(client, actor(), connectionId, cmdReq('SetChannelMaintenance', `connection:${connectionId}`, {
          mode: 'ON' as const,
          reason: 'serialize test',
        }, 2)),
      ),
      fixture.asRuntime(async (client) => {
        const outcome = await applyChannelSubmit(
          client,
          submitPorts,
          {
            channel: acc.context,
            proof: makeProof(acc.context, '+79993334455'),
            idempotencyKey: randomUUID(),
            form: {
              appliance: { categoryId: basics.categoryId },
              fault: { faultIds: [basics.faultId], description: 'No spin' },
              address: { districtId: basics.districtId, street: 'Lenina', building: '1' },
              preferredWindows: [],
              noCall: false,
              consent: {
                documentVersionId: fixture.consentDocumentVersionId,
                evidenceRef: randomUUID(),
              },
            },
          },
        );
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        return outcome;
      }),
    ]);
    // Maintenance ON succeeds; neither throws TypeError or 40P01 deadlock;
    // client submit either committed before maintenance OR failed with CHANNEL_NOT_READY.
    expect(mRes.status).toBe('fulfilled');
    if (cRes.status === 'rejected') {
      expect(cRes.reason).not.toBeInstanceOf(TypeError);
      expect((cRes.reason as { code?: string }).code).not.toBe('40P01');
      expect(cRes.reason).toBeInstanceOf(RequestFailure);
      expect((cRes.reason as RequestFailure).code).toBe('CHANNEL_NOT_READY');
    }

    // Concurrent 5-family DAG race: Revise + Suspend + RequestReadinessChecks + Publish + SetChannelMaintenance without 40P01 deadlock
    const { connectionId: raceConnId } = await seedPublishableConnection('MAX');
    const raceDraft = await fixture.asRuntime((client) =>
      createChannelOptionDraft(client, actor(), 'MAX', cmdReq('CreateChannelOptionDraft', 'option:MAX', {
        offerEnabled: true,
        connectionId: raceConnId,
        purposeBundle: 'REQUEST_CONFIRMATION' as const,
        displayLabel: 'MAX Race',
        displayOrder: 4,
        reason: '5-family race draft',
      })),
    );
    const catPtrRow = await fixture.asRuntime(async (client) =>
      (await client.query<{ row_version: string }>('SELECT row_version::text FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0],
    );
    const raceCatVersion = Number(catPtrRow?.row_version ?? '1');

    const raceResults = await Promise.allSettled([
      fixture.asRuntime((client) =>
        reviseChannelConnectionConfiguration(client, actor(), raceConnId, cmdReq('ReviseChannelConnectionConfiguration', `connection:${raceConnId}`, {
          credentialKeyVersion: 'key-v2',
          protocolRef: 'proto-v2',
          secretRef: 'vault:synthetic/race/2',
          configurationDigest: 'b'.repeat(64),
          reason: 'revise race',
        }, 2)),
      ),
      fixture.asRuntime((client) =>
        setChannelConnectionState(client, actor(), raceConnId, 'SUSPENDED', cmdReq('SuspendChannelConnection', `connection:${raceConnId}`, {
          reason: 'suspend race',
        }, 2)),
      ),
      fixture.asRuntime((client) =>
        requestChannelReadinessChecks(client, actor(), raceConnId, cmdReq('RequestChannelReadinessChecks', `connection:${raceConnId}`, {
          kinds: ['CONFIG' as const],
        }, 2)),
      ),
      fixture.asRuntime((client) =>
        publishChannelCatalog(client, actor(), adminConfig, cmdReq('PublishChannelCatalog', 'catalog:current', {
          draftIds: [raceDraft.entityId],
          expectedDraftVersions: { [raceDraft.entityId]: 1 },
          reason: 'publish race',
        }, raceCatVersion)),
      ),
      fixture.asRuntime((client) =>
        setChannelMaintenance(client, actor(), raceConnId, cmdReq('SetChannelMaintenance', `connection:${raceConnId}`, {
          mode: 'ON' as const,
          reason: 'maintenance race',
        }, 2)),
      ),
    ]);
    for (const r of raceResults) {
      if (r.status === 'rejected') {
        expect(r.reason).not.toBeInstanceOf(TypeError);
        expect((r.reason as { code?: string }).code).not.toBe('40P01');
        expect(
          r.reason instanceof ChannelAdminFailure || r.reason instanceof RequestFailure,
        ).toBe(true);
      }
    }
    expect(raceResults.some((r) => r.status === 'fulfilled')).toBe(true);

    // Consistent final DB state: never both published with offer_enabled and maintenance = true
    const { rows: [finalRaceState] } = await fixture.runtime.query<{
      conn_state: string;
      row_version: string;
      bad_combo: boolean;
    }>(
      `SELECT cc.state AS conn_state,
              ctl.row_version::text AS row_version,
              EXISTS (
                SELECT 1
                  FROM foundation.channel_offer_catalog_current cur
                  JOIN foundation.channel_offer_catalog_entries e ON e.catalog_id = cur.catalog_id
                  JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
                 WHERE cur.singleton AND v.connection_id = cc.id AND v.offer_enabled AND ctl.maintenance
              ) AS bad_combo
         FROM foundation.channel_connections cc
         JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
        WHERE cc.id = $1::uuid`,
      [raceConnId],
    );
    expect(['ACTIVE', 'SUSPENDED']).toContain(finalRaceState?.conn_state);
    expect(Number(finalRaceState?.row_version)).toBeGreaterThanOrEqual(2);
    expect(finalRaceState?.bad_combo).toBe(false);
  });
});
