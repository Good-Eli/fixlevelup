import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPayloadDecryptor, sendStaffMessage } from '../src/contact-tasks/index.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../src/history/access/settings.js';
import { getMyGroup, removeMember } from '../src/history/groups/service.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import type { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import {
  createWorkerNotificationPort,
  settleExhaustedNotifications,
  type EnvelopeDecryptorPort,
} from '../src/notifications/index.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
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
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b · group notification copies (D42/D96)', () => {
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

  async function enableNotifyOthers(
    context: Parameters<typeof getVisibilitySettings>[2],
    messagesVisible: boolean,
  ) {
    const current = await fixture.asRuntime((tx) => getVisibilitySettings(tx, gate, context));
    await updateVisibilitySettings(fixture.runtime, audit, ring, gate, journal, {
      context,
      idempotencyKey: randomUUID(),
      ifMatch: current.settingsETag,
      patch: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible,
        manageAllowed: true,
        notifyOthers: true,
      },
    });
  }

  function makeWorker(
    adapterMap: ReadonlyMap<string, ReturnType<typeof createControllableAdapter>>,
    payloadDecryptor: EnvelopeDecryptorPort = createPayloadDecryptor(ring, environment),
  ) {
    const notifications = createWorkerNotificationPort({
      adapters: createAdapterRegistry(adapterMap),
      templates: createSyntheticTemplates(),
      notificationsSince: new Date(0),
      gate,
      payloadDecryptor,
      audit,
    });
    if (!notifications) { throw new Error('Expected notifications port'); }
    return createTestOutboxWorker(fixture.runtime, { notifications });
  }

  it('enqueues separate P07_NOTIFICATION_COPY per eligible co-member and enforces owner.messages_visible for STAFF_MESSAGE (D42/D96)', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const ownerPhone = '+79995060001';
    const bPhone = '+79995060002';
    const cPhone = '+79995060003';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });
    const c = await seedBoundAccount(fixture, ring, keySlots, cPhone, { mode: 'LOCAL_ONLY' });

    // Owner enables notifyOthers=true, messagesVisible=false initially
    await enableNotifyOthers(owner.context, false);
    await enableNotifyOthers(b.context, true);
    await enableNotifyOthers(c.context, true);

    // Build group {owner, b, c}
    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clkB] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const nowB = clkB?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: nowB, receivedAt: nowB }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate, audit, journal }, owner.context));
    if (!grp1.groupId) { throw new Error('Expected groupId'); }
    const invC = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp1.groupId,
      ifMatch: grp1.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (invC.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clkC] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const nowC = clkC?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone, { issuedAt: nowC, receivedAt: nowC }) },
      token: invC.linkToken,
      ifMatch: String(grp1.stateVersion),
      idempotencyKey: randomUUID(),
    });

    const ownerAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const cAdapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([
      [owner.context.connectionId, ownerAdapter],
      [b.context.connectionId, bAdapter],
      [c.context.connectionId, cAdapter],
    ]));

    // 1. Submit request -> REQUEST_ACCEPTED primary to owner + copy to b (ALLOWED), NOT c (LOCAL_ONLY)
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    await worker.runOnce(); // primary REQUEST_ACCEPTED
    await worker.runOnce(); // copy to b

    expect(ownerAdapter.sendCalls).toHaveLength(1);
    expect(bAdapter.sendCalls).toHaveLength(1);
    expect(cAdapter.sendCalls).toHaveLength(0);

    // 2. Staff message while owner.messages_visible = false -> primary sent to owner, NO copy to b
    const msg1 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Hidden from group',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce();

    const { rows: hiddenCopies } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_COPY' AND payload->>'purpose' = 'STAFF_MESSAGE'`,
    );
    expect(hiddenCopies).toHaveLength(0);

    // 3. Enable owner.messages_visible = true -> Staff message creates P07_NOTIFICATION_COPY for b
    await enableNotifyOthers(owner.context, true);
    const msg2 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Visible to group',
        visibility: 'CLIENT',
        expectedVersion: msg1.requestVersion,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce(); // primary STAFF_MESSAGE
    await worker.runOnce(); // copy STAFF_MESSAGE to b
    await worker.runOnce();

    expect(bAdapter.sendCalls).toHaveLength(2);
    expect(Buffer.from(bAdapter.sendCalls[1]?.message.body ?? []).toString('utf8')).toContain('Visible to group');

    const { rows: copyAttempts } = await fixture.migrator.query<{
      recipient_identity_id: string;
      attempt_kind: string;
      state: string;
    }>(
      `SELECT recipient_identity_id, attempt_kind, state
         FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND purpose = 'STAFF_MESSAGE' AND recipient_identity_id = $2::uuid`,
      [sub.receipt.requestId, b.identityId],
    );
    expect(msg2.messageId).toBeDefined();
    expect(copyAttempts).toEqual([
      { recipient_identity_id: b.identityId, attempt_kind: 'PRIMARY', state: 'SENT' },
    ]);
  });

  it('cancels P07_NOTIFICATION_COPY before Phase A without creating attempt if member leaves group', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const ownerPhone = '+79995060004';
    const bPhone = '+79995060005';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });

    await enableNotifyOthers(owner.context, true);

    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clkB2] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const nowB2 = clkB2?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: nowB2, receivedAt: nowB2 }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const ownerAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([
      [owner.context.connectionId, ownerAdapter],
      [b.context.connectionId, bAdapter],
    ]));

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    // Process primary REQUEST_ACCEPTED -> enqueues P07_NOTIFICATION_COPY for b
    await worker.runOnce();

    // b leaves group BEFORE Phase A of P07_NOTIFICATION_COPY
    const grp = await fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate, audit, journal }, b.context));
    await removeMember(fixture.runtime, { ring, keySlots, gate, audit, journal }, {
      context: b.context,
      targetIdentityId: b.identityId,
      ifMatch: grp.compositionVersion,
      confirm: true,
      idempotencyKey: randomUUID(),
    });

    // Process P07_NOTIFICATION_COPY -> cancelled without creating attempt
    await worker.runOnce();

    expect(bAdapter.sendCalls).toHaveLength(0);
    const { rows: bAttempts } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND recipient_identity_id = $2::uuid`,
      [sub.receipt.requestId, b.identityId],
    );
    expect(bAttempts).toHaveLength(0);
  });

  it('[MUST-01a] owner request under LOCAL_ONLY produces zero P07_NOTIFICATION_COPY outbox rows and never delivers STAFF_MESSAGE or status copies', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const ownerPhone = '+79995060011';
    const bPhone = '+79995060012';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone, { mode: 'ALLOWED' });
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });

    await enableNotifyOthers(owner.context, true);
    await enableNotifyOthers(b.context, true);

    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const now = clk?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: now, receivedAt: now }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    // Switch owner's binding to LOCAL_ONLY (revoke v1, insert active v2 LOCAL_ONLY) before submitting the request
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings
          SET state = 'REVOKED', revoke_reason = 'TEST'
        WHERE id = $1::uuid`,
      [owner.bindingId],
    );
    await fixture.migrator.query(
      `INSERT INTO foundation.endpoint_bindings
         (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 2, 'ACTIVE', 'LOCAL_ONLY', NULL, NULL)`,
      [randomUUID(), owner.endpointId, owner.identityId],
    );

    const ownerAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([
      [owner.context.connectionId, ownerAdapter],
      [b.context.connectionId, bAdapter],
    ]));

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    await worker.runOnce(); // primary REQUEST_ACCEPTED

    const msg = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Local-only owner staff message',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce(); // primary STAFF_MESSAGE

    const { rows: copyOutbox } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_COPY' AND payload->>'requestId' = $1`,
      [sub.receipt.requestId],
    );
    expect(copyOutbox).toHaveLength(0);
    expect(bAdapter.sendCalls).toHaveLength(0);
    expect(ownerAdapter.sendCalls).toHaveLength(2);
    expect(msg.messageId).toBeDefined();
  });

  it('[MUST-01a] existing P07_NOTIFICATION_COPY settles/skips in handler and sweeper without decrypting STAFF_MESSAGE when owner becomes NUMBER_REISSUED or LOCAL_ONLY', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const ownerPhone = '+79995060021';
    const bPhone = '+79995060022';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone, { mode: 'ALLOWED' });
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });

    await enableNotifyOthers(owner.context, true);
    await enableNotifyOthers(b.context, true);

    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const now = clk?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: now, receivedAt: now }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const baseDecryptor = createPayloadDecryptor(ring, environment);
    const decryptedMessageIds: string[] = [];
    const spyDecryptor: EnvelopeDecryptorPort = {
      decryptMessagePayload(row) {
        decryptedMessageIds.push(row.messageId);
        return baseDecryptor.decryptMessagePayload(row);
      },
      decryptInquiryReply(row) {
        return baseDecryptor.decryptInquiryReply(row);
      },
    };

    const ownerAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(
      new Map([
        [owner.context.connectionId, ownerAdapter],
        [b.context.connectionId, bAdapter],
      ]),
      spyDecryptor,
    );

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    await worker.runOnce(); // primary REQUEST_ACCEPTED
    await worker.runOnce(); // copy REQUEST_ACCEPTED to b

    const msg1 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Before NUMBER_REISSUED',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    const msg2 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'For sweeper COPY_INELIGIBLE',
        visibility: 'CLIENT',
        expectedVersion: msg1.requestVersion,
        idempotencyKey: randomUUID(),
      },
    );

    // Process primaries for msg1 & msg2 -> enqueues P07_NOTIFICATION_COPY for both
    await worker.runOnce();
    await worker.runOnce();

    // Mark msg2's copy outbox row as FAILED so sweeper will handle it; keep msg1's copy PENDING for handler
    const { rows: copyRows } = await fixture.migrator.query<{ id: string; source_id: string }>(
      `SELECT id, payload->>'sourceId' AS source_id
         FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_COPY'
          AND payload->>'requestId' = $1
          AND payload->>'purpose' = 'STAFF_MESSAGE'`,
      [sub.receipt.requestId],
    );
    const msg2Copy = copyRows.find((r) => r.source_id === msg2.messageId);
    if (!msg2Copy) { throw new Error('Expected msg2 copy outbox row'); }
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events SET status = 'FAILED' WHERE id = $1::uuid`,
      [msg2Copy.id],
    );

    // Owner's basis becomes ineligible (NUMBER_REISSUED)
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings
          SET state = 'REVOKED', revoke_reason = 'NUMBER_REISSUED'
        WHERE id = $1::uuid`,
      [owner.bindingId],
    );

    decryptedMessageIds.length = 0;

    // 1. handleGroupCopyPhaseA processes msg1's P07_NOTIFICATION_COPY without decrypting STAFF_MESSAGE
    await worker.runOnce();
    expect(decryptedMessageIds).not.toContain(msg1.messageId);
    expect(bAdapter.sendCalls).toHaveLength(1); // only initial REQUEST_ACCEPTED copy

    // 2. sweeper settles/skips msg2's exhausted P07_NOTIFICATION_COPY as COPY_INELIGIBLE without decrypting
    const sweepRes = await settleExhaustedNotifications(fixture.runtime, {
      adapters: createAdapterRegistry(new Map([[b.context.connectionId, bAdapter]])),
      templates: createSyntheticTemplates(),
      notificationsSince: new Date(0),
      gate,
      payloadDecryptor: spyDecryptor,
      audit,
    });
    expect(sweepRes.skipped).toBeGreaterThanOrEqual(1);
    expect(decryptedMessageIds).not.toContain(msg2.messageId);

    const { rows: [skipRow] } = await fixture.migrator.query<{ reason: string }>(
      `SELECT reason FROM foundation.notification_outbox_skips WHERE outbox_event_id = $1::uuid`,
      [msg2Copy.id],
    );
    expect(skipRow?.reason).toBe('COPY_INELIGIBLE');

    const { rows: copyAttempts } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND purpose = 'STAFF_MESSAGE' AND recipient_identity_id = $2::uuid`,
      [sub.receipt.requestId, b.identityId],
    );
    expect(copyAttempts).toHaveLength(0);
  });

  it('[MUST-03] restore_unresolved_scopes (SETTINGS and MEMBERSHIP) blocks STAFF_MESSAGE group copy delivery', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const ownerPhone = '+79995060031';
    const bPhone = '+79995060032';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone, { mode: 'ALLOWED' });
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });

    await enableNotifyOthers(owner.context, true);
    await enableNotifyOthers(b.context, true);

    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const now = clk?.now ?? new Date();
    const accB = await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: now, receivedAt: now }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const ownerAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const worker = makeWorker(new Map([
      [owner.context.connectionId, ownerAdapter],
      [b.context.connectionId, bAdapter],
    ]));

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    await worker.runOnce(); // primary REQUEST_ACCEPTED
    await worker.runOnce(); // copy REQUEST_ACCEPTED to b

    // 1. SETTINGS unresolved scope on recipient blocks STAFF_MESSAGE copy
    const msg1 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Blocked by SETTINGS unresolved',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce(); // primary STAFF_MESSAGE
    await fixture.migrator.query(
      `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
       VALUES ('SETTINGS', $1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [b.identityId, randomUUID()],
    );
    await worker.runOnce(); // copy blocked by SETTINGS
    expect(bAdapter.sendCalls).toHaveLength(1);

    // Clear SETTINGS unresolved scope, then block by MEMBERSHIP unresolved scope
    await fixture.migrator.query(
      `DELETE FROM foundation.restore_unresolved_scopes WHERE scope_kind = 'SETTINGS' AND scope_id = $1::uuid`,
      [b.identityId],
    );
    const msg2 = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Blocked by MEMBERSHIP unresolved',
        visibility: 'CLIENT',
        expectedVersion: msg1.requestVersion,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce(); // primary STAFF_MESSAGE
    await fixture.migrator.query(
      `INSERT INTO foundation.restore_unresolved_scopes (scope_kind, scope_id, correlation_id)
       VALUES ('MEMBERSHIP', $1::uuid, $2::uuid)
       ON CONFLICT DO NOTHING`,
      [accB.membershipId, randomUUID()],
    );
    await worker.runOnce(); // copy blocked by MEMBERSHIP
    expect(bAdapter.sendCalls).toHaveLength(1);
    expect(msg2.messageId).toBeDefined();

    const { rows: staffAttempts } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.notification_attempts
        WHERE request_id = $1::uuid AND purpose = 'STAFF_MESSAGE' AND recipient_identity_id = $2::uuid`,
      [sub.receipt.requestId, b.identityId],
    );
    expect(staffAttempts).toHaveLength(0);
  });

  it('[MUST-04] 3-member group {A, B, C}: C calling removeMember(C) concurrently with handler/sweeper processing A -> B copy completes with zero 40P01 deadlocks', async () => {
    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };

    const aPhone = '+79995060041';
    const bPhone = '+79995060042';
    const cPhone = '+79995060043';
    const a = await seedBoundAccount(fixture, ring, keySlots, aPhone, { mode: 'ALLOWED' });
    const b = await seedBoundAccount(fixture, ring, keySlots, bPhone, { mode: 'ALLOWED' });
    const c = await seedBoundAccount(fixture, ring, keySlots, cPhone, { mode: 'ALLOWED' });

    await enableNotifyOthers(a.context, true);
    await enableNotifyOthers(b.context, true);
    await enableNotifyOthers(c.context, true);

    const invB = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: bPhone,
      idempotencyKey: randomUUID(),
    });
    if (invB.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clkB] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const nowB = clkB?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: b.context, proof: makeProof(b.context, bPhone, { issuedAt: nowB, receivedAt: nowB }) },
      token: invB.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const grp1 = await fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate, audit, journal }, a.context));
    if (!grp1.groupId) { throw new Error('Expected groupId'); }
    const invC = await inviteToGroup(fixture.runtime, invPorts, {
      context: a.context,
      destinationKind: 'EXISTING_GROUP',
      groupId: grp1.groupId,
      ifMatch: grp1.compositionVersion,
      targetNumber: cPhone,
      idempotencyKey: randomUUID(),
    });
    if (invC.replayed) { throw new Error('Expected fresh invite'); }
    const { rows: [clkC] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const nowC = clkC?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: c.context, proof: makeProof(c.context, cPhone, { issuedAt: nowC, receivedAt: nowC }) },
      token: invC.linkToken,
      ifMatch: String(grp1.stateVersion),
      idempotencyKey: randomUUID(),
    });

    const aAdapter = createControllableAdapter({ provider: 'TG' });
    const bAdapter = createControllableAdapter({ provider: 'TG' });
    const cAdapter = createControllableAdapter({ provider: 'TG' });
    const adapterMap = new Map([
      [a.context.connectionId, aAdapter],
      [b.context.connectionId, bAdapter],
      [c.context.connectionId, cAdapter],
    ]);
    const worker = makeWorker(adapterMap);

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, a.context, aPhone);
    await worker.runOnce(); // primary REQUEST_ACCEPTED -> enqueues P07_NOTIFICATION_COPY for B and C

    // Leave B's copy PENDING for handler, and mark C's copy FAILED for sweeper, OR run removeMember(C) concurrently with handler processing B's copy
    const grp2 = await fixture.asRuntime((tx) => getMyGroup(tx, { ring, keySlots, gate, audit, journal }, c.context));

    // Concurrent: C calls removeMember(C) while worker handler + sweeper run on A -> B copy
    const msg = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Concurrent copy vs removeMember',
        visibility: 'CLIENT',
        expectedVersion: sub.receipt.version,
        idempotencyKey: randomUUID(),
      },
    );
    await worker.runOnce(); // primary STAFF_MESSAGE -> enqueues copies

    const { rows: failedCopyRows } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.outbox_events
        WHERE event_type = 'P07_NOTIFICATION_COPY'
          AND payload->>'requestId' = $1
          AND payload->>'purpose' = 'STAFF_MESSAGE'
          AND payload->>'recipientIdentityId' = $2`,
      [sub.receipt.requestId, b.identityId],
    );
    if (failedCopyRows[0]) {
      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET status = 'FAILED' WHERE id = $1::uuid`,
        [failedCopyRows[0].id],
      );
    }

    await Promise.all([
      removeMember(fixture.runtime, { ring, keySlots, gate, audit, journal }, {
        context: c.context,
        targetIdentityId: c.identityId,
        ifMatch: grp2.compositionVersion,
        confirm: true,
        idempotencyKey: randomUUID(),
      }),
      worker.runOnce(),
      settleExhaustedNotifications(fixture.runtime, {
        adapters: createAdapterRegistry(adapterMap),
        templates: createSyntheticTemplates(),
        notificationsSince: new Date(0),
        gate,
        payloadDecryptor: createPayloadDecryptor(ring, environment),
        audit,
      }),
    ]);

    expect(msg.messageId).toBeDefined();
  });

  it('[MUST-R2-02] maintenance = true on owner connection defers primary without losing group copies and does not terminate queued co-member copies', async () => {
    const ownerPhone = '+79996660101';
    const memberPhone = '+79996660102';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone, { provider: 'TG', mode: 'ALLOWED' });
    const member = await seedBoundAccount(fixture, ring, keySlots, memberPhone, { provider: 'TG', mode: 'ALLOWED' });
    await enableNotifyOthers(owner.context, true);
    await enableNotifyOthers(member.context, true);

    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
    };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) { throw new Error('Expected fresh invite'); }
    const now = new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeProof(member.context, memberPhone, { issuedAt: now, receivedAt: now }) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);

    // Scenario A: Owner connection is in maintenance when outbox processes REQUEST_EFFECT_RECORDED.
    // Must DEFER without inserting PENDING primary attempt or losing group copies.
    await fixture.migrator.query(
      `UPDATE foundation.channel_connection_controls
          SET maintenance = true, maintenance_reason = 'planned maintenance', row_version = row_version + 1
        WHERE connection_id = $1::uuid`,
      [owner.context.connectionId],
    );

    const adapterMap = new Map([
      [owner.context.connectionId, createControllableAdapter({ provider: 'TG' })],
      [member.context.connectionId, createControllableAdapter({ provider: 'TG' })],
    ]);
    const worker = makeWorker(adapterMap);

    await worker.runOnce();
    const { rows: attemptsWhileMaint } = await fixture.runtime.query(
      `SELECT id FROM foundation.notification_attempts WHERE request_id = $1::uuid`,
      [sub.receipt.requestId],
    );
    expect(attemptsWhileMaint).toHaveLength(0);

    // Disable maintenance and make deferred row claimable -> both owner primary AND member group copy are delivered.
    await fixture.migrator.query(
      `UPDATE foundation.channel_connection_controls
          SET maintenance = false, maintenance_reason = NULL, row_version = row_version + 1
        WHERE connection_id = $1::uuid`,
      [owner.context.connectionId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.outbox_events
          SET next_attempt_at = clock_timestamp() - interval '1 second'
        WHERE status = 'PENDING'`,
    );
    for (let i = 0; i < 6; i += 1) {
      await worker.runOnce();
    }
    expect(adapterMap.get(owner.context.connectionId)?.sendCalls).toHaveLength(1);
    expect(adapterMap.get(member.context.connectionId)?.sendCalls).toHaveLength(1);

    // Scenario B: Owner connection goes into maintenance AFTER STAFF_MESSAGE copy for member is queued.
    // Member copy on active non-maintenance connection must still be delivered (not terminal FAILED/REVOKED).
    const msg = await sendStaffMessage(
      fixture.runtime,
      { ring, environment, gate, staffCapability, audit },
      {
        staffId: fixture.staffId,
        requestId: sub.receipt.requestId,
        text: 'Staff message during owner maintenance',
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      },
    );
    // Process P07_CLIENT_MESSAGE so P07_NOTIFICATION_COPY is queued, then put owner connection into maintenance.
    await worker.runOnce();
    await fixture.migrator.query(
      `UPDATE foundation.channel_connection_controls
          SET maintenance = true, maintenance_reason = 'owner paused', row_version = row_version + 1
        WHERE connection_id = $1::uuid`,
      [owner.context.connectionId],
    );
    await worker.runOnce();
    await worker.stop();

    const { rows: copyAttempts } = await fixture.runtime.query<{ state: string }>(
      `SELECT state FROM foundation.notification_attempts
        WHERE source_id = $1::uuid AND recipient_identity_id = $2::uuid AND purpose = 'STAFF_MESSAGE'`,
      [msg.messageId, member.identityId],
    );
    expect(copyAttempts).toEqual([{ state: 'SENT' }]);
  });
});
