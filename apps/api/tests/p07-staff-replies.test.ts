import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  createGeneralInquiry,
  createPayloadDecryptor,
  readContactTask,
  replyToInquiry,
  sendStaffMessage,
  takeContactTask,
} from '../src/contact-tasks/index.js';
import type { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import {
  createWorkerNotificationPort,
  setReserveNotifications,
} from '../src/notifications/index.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import { changeCrossChannelConsent } from '../src/requests/identity/number-change.js';
import {
  createAdapterRegistry,
  createControllableAdapter,
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  createSyntheticTemplates,
  createTestOutboxWorker,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b · staff replies (ReplyToInquiry & SendStaffMessage) & E4 deliveryState', () => {
  let fixture: P07Fixture;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  const environment = 'SYNTHETIC';
  let gate: RevocationRuntimeGate;
  let journal: LocalDurableRevocationJournal;
  let audit: ReturnType<typeof import('../src/history/access/audit.js').createHistoryAudit>;
  let basics: { readonly districtId: string; readonly categoryId: string; readonly faultId: string };
  const staffCapability = createStaffCapabilityAllowAll();

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate, journal, audit } = await initReadyGate(fixture));
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  function taskPorts() {
    return { ring, keySlots, environment, gate, audit, staffCapability };
  }

  function makeWorker(adapterMap: ReadonlyMap<string, ReturnType<typeof createControllableAdapter>>) {
    const notifications = createWorkerNotificationPort({
      adapters: createAdapterRegistry(adapterMap),
      templates: createSyntheticTemplates(),
      notificationsSince: new Date(0),
      gate,
      payloadDecryptor: createPayloadDecryptor(ring, environment),
      audit,
    });
    if (!notifications) { throw new Error('Expected notifications port'); }
    return createTestOutboxWorker(fixture.runtime, { notifications });
  }

  it('delivers ReplyToInquiry strictly to callback_requests.endpoint_id (purpose = INQUIRY_REPLY) and handles SENT/UNKNOWN', async () => {
    const p = taskPorts();
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995050001', { provider: 'TG' });
    const adapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([[acc.context.connectionId, adapter]]));

    const inq = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'Hello support',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      expectedVersion: 1,
    });

    // 1. SENT outcome
    const r1 = await replyToInquiry(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      text: 'Reply 1 text',
      idempotencyKey: randomUUID(),
    });
    await worker.runOnce();
    expect(adapter.sendCalls).toHaveLength(1);
    expect(adapter.sendCalls[0]?.route.address).toBe(acc.context.subject);
    expect(Buffer.from(adapter.sendCalls[0]?.message.body ?? []).toString('utf8')).toContain('Reply 1 text');

    const { rows: [att1] } = await fixture.migrator.query<{ purpose: string; state: string; endpoint_id: string | null }>(
      `SELECT purpose, state, endpoint_id
         FROM foundation.notification_attempts
        WHERE purpose = 'INQUIRY_REPLY'
        ORDER BY created_at DESC
        LIMIT 1`,
    );
    expect(att1?.purpose).toBe('INQUIRY_REPLY');
    expect(att1?.state).toBe('SENT');
    expect(att1?.endpoint_id).toBe(acc.endpointId);

    // 2. UNKNOWN outcome
    adapter.setOnSend(() => Promise.resolve({
      outcome: 'UNKNOWN',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: null,
    }));
    const r2 = await replyToInquiry(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      text: 'Reply 2 unknown',
      idempotencyKey: randomUUID(),
    });
    await worker.runOnce();

    const detail = await readContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
    });
    const view1 = detail.replies.find((x) => x.id === r1.replyId);
    const view2 = detail.replies.find((x) => x.id === r2.replyId);
    expect(view1?.deliveryState).toBe('SENT');
    expect(view2?.deliveryState).toBe('UNKNOWN');
  });

  it('delivers SendStaffMessage (CLIENT) along request route (purpose = STAFF_MESSAGE)', async () => {
    const phone = '+79995050002';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
    const adapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([[acc.context.connectionId, adapter]]));

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, phone);
    // Drain REQUEST_EFFECT_RECORDED first
    await worker.runOnce();
    const initialCalls = adapter.sendCalls.length;

    const msg = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Master assigned for tomorrow',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce();

    expect(adapter.sendCalls.length).toBe(initialCalls + 1);
    const lastCall = adapter.sendCalls[adapter.sendCalls.length - 1];
    expect(lastCall?.route.address).toBe(acc.context.subject);
    expect(Buffer.from(lastCall?.message.body ?? []).toString('utf8')).toContain('Master assigned for tomorrow');

    const { rows: [att] } = await fixture.migrator.query<{ purpose: string; state: string }>(
      `SELECT purpose, state
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND purpose = 'STAFF_MESSAGE'
        ORDER BY created_at DESC
        LIMIT 1`,
      [sub.receipt.requestId],
    );
    expect(msg.messageId).toBeDefined();
    expect(att?.purpose).toBe('STAFF_MESSAGE');
    expect(att?.state).toBe('SENT');
  });

  it('marks PRIMARY=FAILED/REVOKED on revoked binding, triggers RESERVE when opted-in and ALLOWED, and ReadContactTask shows deliveryState=SENT (E4)', async () => {
    const p = taskPorts();
    const phone = '+79995050003';
    const tgAcc = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', mode: 'ALLOWED' });
    const maxConnId = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
    const maxEndpointId = randomUUID();
    const maxBindingId = randomUUID();
    const maxContext: P07ChannelContext = {
      provider: 'MAX',
      connectionId: maxConnId,
      subject: `max-${randomUUID().slice(0, 8)}`,
      displayName: 'Test Client MAX',
      environment: 'SYNTHETIC',
    };
    const maxDocId = randomUUID();
    const maxDocVerId = randomUUID();
    const maxConsentId = randomUUID();
    await fixture.basis(async (tx) => {
      const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent';
      await tx.query(
        `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
        [maxDocId],
      );
      await tx.query(
        `INSERT INTO foundation.legal_document_versions
           (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
         VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-channel', $3,
           encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'consent', 'synthetic:p07', $4)`,
        [maxDocVerId, maxDocId, body, fixture.staffId],
      );
      await tx.query(`UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`, [maxDocId, maxDocVerId]);
    });
    await fixture.asRuntime(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [maxEndpointId, maxConnId, maxContext.subject],
      );
      await tx.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
         VALUES ($1, $2, $3, 1, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
        [maxBindingId, maxEndpointId, tgAcc.identityId],
      );
    });
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow = clk?.now ?? new Date();
    await fixture.asRuntime((tx) =>
      changeCrossChannelConsent(
        tx,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'GIVEN',
          expectedBindingVersion: 1,
          claim: { context: maxContext, proof: makeProof(maxContext, phone, { issuedAt: proofNow, receivedAt: proofNow }) },
          documentVersionId: maxDocVerId,
          evidenceRef: maxConsentId,
          key: randomUUID(),
        },
      ),
    );

    await setReserveNotifications(fixture.runtime, { gate, audit }, {
      context: tgAcc.context,
      enabled: true,
      expectedVersion: 0,
    });

    const tgAdapter = createControllableAdapter({ provider: 'TG' });
    const maxAdapter = createControllableAdapter({ provider: 'MAX' });
    const worker = makeWorker(new Map([
      [tgAcc.context.connectionId, tgAdapter],
      [maxConnId, maxAdapter],
    ]));

    const inq = await createGeneralInquiry(fixture.runtime, p, {
      context: tgAcc.context,
      text: 'Reserve test inquiry',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      expectedVersion: 1,
    });

    const reply = await replyToInquiry(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      text: 'Reserve reply text',
      idempotencyKey: randomUUID(),
    });

    // Revoke TG binding before worker runs -> PRIMARY fails REVOKED and enqueues RESERVE to MAX
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [tgAcc.bindingId],
    );

    await worker.runOnce(); // processes P07_INQUIRY_REPLY -> PRIMARY FAILED/REVOKED + enqueues RESERVE
    await worker.runOnce(); // processes P07_NOTIFICATION_RESERVE -> RESERVE SENT to MAX

    expect(tgAdapter.sendCalls).toHaveLength(0);
    expect(maxAdapter.sendCalls).toHaveLength(1);
    expect(maxAdapter.sendCalls[0]?.route.address).toBe(maxContext.subject);

    const { rows: attempts } = await fixture.migrator.query<{
      attempt_kind: string;
      state: string;
      failure_code: string | null;
    }>(
      `SELECT attempt_kind, state, failure_code
         FROM foundation.notification_attempts
        WHERE purpose = 'INQUIRY_REPLY' AND recipient_identity_id = $1::uuid
        ORDER BY created_at ASC`,
      [tgAcc.identityId],
    );
    expect(reply.replyId).toBeDefined();
    expect(attempts).toEqual([
      { attempt_kind: 'PRIMARY', state: 'FAILED', failure_code: 'REVOKED' },
      { attempt_kind: 'RESERVE', state: 'SENT', failure_code: null },
    ]);

    // E4: ReadContactTask projects deliveryState = 'SENT' when PRIMARY=FAILED and RESERVE=SENT
    const detail = await readContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
    });
    expect(detail.replies[0]?.deliveryState).toBe('SENT');
  });

  it('[MUST-06 & SHOULD-07b] P07_CLIENT_MESSAGE with unbound endpoint (!selected) AND revoked origin consent (!consentOk) settles cleanly as FAILED/CONSENT_REVOKED (PRECHECK) on initial claim and re-claim with zero 23514 and zero RESERVE rows', async () => {
    // 1. Initial claim with !selected && !consentOk
    const phone1 = '+79995050011';
    const acc1 = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', mode: 'ALLOWED' });
    const adapter1 = createControllableAdapter({ provider: 'TG' });
    const worker1 = makeWorker(new Map([[acc1.context.connectionId, adapter1]]));

    const sub1 = await submitChannelRequest(fixture, ring, keySlots, basics, acc1.context, phone1);
    await worker1.runOnce(); // drain REQUEST_ACCEPTED

    const msg1 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub1.receipt.requestId,
        text: 'Initial claim revoked consent',
        visibility: 'CLIENT',
        expectedVersion: sub1.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );

    // Revoke origin consent (!consentOk) while binding is still active, then unbind endpoint (!selected)
    await fixture.migrator.query(
      `INSERT INTO foundation.consent_records
         (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
       SELECT $1::uuid, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose,
              'REVOKED', c.legal_basis, c.source, $2::uuid, c.id
         FROM foundation.request_channel_origins o
         JOIN foundation.consent_records c ON c.id = o.consent_id
        WHERE o.request_id = $3::uuid`,
      [randomUUID(), randomUUID(), sub1.receipt.requestId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [acc1.bindingId],
    );

    await worker1.runOnce();

    const { rows: [att1] } = await fixture.migrator.query<{
      id: string;
      state: string;
      failure_code: string | null;
      settled_by: string | null;
    }>(
      `SELECT id, state, failure_code, settled_by
         FROM foundation.notification_attempts
        WHERE source_id = $1::uuid AND purpose = 'STAFF_MESSAGE' AND attempt_kind = 'PRIMARY'`,
      [msg1.messageId],
    );
    expect(att1?.state).toBe('FAILED');
    expect(att1?.failure_code).toBe('CONSENT_REVOKED');
    expect(att1?.settled_by).toBe('PRECHECK');

    const { rows: res1 } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_RESERVE' AND event_id = $1::uuid`,
      [att1?.id],
    );
    expect(res1).toHaveLength(0);

    // 2. Re-claim of an existing PENDING attempt with !selected && !consentOk
    const phone2 = '+79995050012';
    const acc2 = await seedBoundAccount(fixture, ring, keySlots, phone2, { provider: 'TG', mode: 'ALLOWED' });
    const adapter2 = createControllableAdapter({ provider: 'TG' });
    const worker2 = makeWorker(new Map([[acc2.context.connectionId, adapter2]]));

    const sub2 = await submitChannelRequest(fixture, ring, keySlots, basics, acc2.context, phone2);
    await worker2.runOnce(); // drain REQUEST_ACCEPTED

    adapter2.setOnSend(() => Promise.resolve({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: 1,
      failureKind: 'RATE_LIMIT',
    }));

    const msg2 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub2.receipt.requestId,
        text: 'Re-claim revoked consent',
        visibility: 'CLIENT',
        expectedVersion: sub2.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker2.runOnce(); // creates PENDING attempt + schedules retry

    // Revoke origin consent (!consentOk) while binding is active, then unbind endpoint (!selected) before re-claim
    await fixture.migrator.query(
      `INSERT INTO foundation.consent_records
         (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
       SELECT $1::uuid, c.channel_endpoint_id, c.document_id, c.document_version_id, c.purpose,
              'REVOKED', c.legal_basis, c.source, $2::uuid, c.id
         FROM foundation.request_channel_origins o
         JOIN foundation.consent_records c ON c.id = o.consent_id
        WHERE o.request_id = $3::uuid`,
      [randomUUID(), randomUUID(), sub2.receipt.requestId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [acc2.bindingId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET next_attempt_at = clock_timestamp() - interval '1 second'
        WHERE event_type = 'P07_CLIENT_MESSAGE' AND event_id = $1::uuid`,
      [msg2.messageId],
    );

    const callsBeforeReclaim = adapter2.sendCalls.length;
    await worker2.runOnce();
    expect(adapter2.sendCalls.length).toBe(callsBeforeReclaim);

    const { rows: [att2] } = await fixture.migrator.query<{
      id: string;
      state: string;
      failure_code: string | null;
      settled_by: string | null;
    }>(
      `SELECT id, state, failure_code, settled_by
         FROM foundation.notification_attempts
        WHERE source_id = $1::uuid AND purpose = 'STAFF_MESSAGE' AND attempt_kind = 'PRIMARY'`,
      [msg2.messageId],
    );
    expect(att2?.state).toBe('FAILED');
    expect(att2?.failure_code).toBe('CONSENT_REVOKED');
    expect(att2?.settled_by).toBe('PRECHECK');

    const { rows: res2 } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_RESERVE' AND event_id = $1::uuid`,
      [att2?.id],
    );
    expect(res2).toHaveLength(0);
  });
});
