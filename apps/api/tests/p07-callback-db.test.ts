import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  closeContactTask,
  readCallbackNumber,
  requestCallback,
  sendClientMessage,
  takeContactTask,
} from '../src/contact-tasks/index.js';
import { inviteToGroup, acceptInvitation } from '../src/history/invitations/service.js';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { replaceNumber } from '../src/requests/identity/number-change.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b · callback requests DB invariants, quota, DO_NOT_CALL & guards', () => {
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

  function taskPorts(callbackDailyLimit = 3) {
    return {
      ring,
      keySlots,
      environment,
      gate,
      audit,
      staffCapability,
      contactTaskPolicy: () => ({ callbackDailyLimit, revision: 'test-policy' }),
    };
  }

  async function expectFailure(promise: Promise<unknown>, code: string): Promise<void> {
    try {
      await promise;
      throw new Error(`Expected RequestFailure(${code}), but succeeded`);
    } catch (error) {
      expect(error).toBeInstanceOf(RequestFailure);
      expect((error as RequestFailure).code).toBe(code);
    }
  }

  it('creates callback without request (D81) and with requestHandle (including group request using initiator number)', async () => {
    const ports = taskPorts();
    const ownerPhone = '+79995010001';
    const memberPhone = '+79995010002';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const member = await seedBoundAccount(fixture, ring, keySlots, memberPhone);

    // 1. Callback without request (D81, CLIENT_CHOICE)
    const standalone = await requestCallback(fixture.runtime, ports, {
      context: owner.context,
      cityId: fixture.cityId,
      numberPeriodId: owner.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    expect(standalone.replayed).toBe(false);
    expect(standalone.task.kind).toBe('CALLBACK');
    expect(standalone.task.requestId).toBeNull();
    expect(standalone.task.citySource).toBe('CLIENT_CHOICE');
    expect(standalone.task.identityId).toBe(owner.identityId);

    const takenStandalone = await takeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: standalone.task.id,
      expectedVersion: 1,
    });
    await closeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: standalone.task.id,
      expectedVersion: takenStandalone.version,
      outcome: 'REACHED',
    });

    // 2. Group request: owner submits request, member joins group and requests callback via requestHandle
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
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
    const { rows: [accClk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const accNow = accClk?.now ?? new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: { context: member.context, proof: makeProof(member.context, memberPhone, { issuedAt: accNow, receivedAt: accNow }) },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const memberHistory = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: member.context, cursor: null }),
    );
    const sharedItem = memberHistory.items.find((item) => item.publicNumber === sub.receipt.publicNumber);
    expect(sharedItem).toBeDefined();
    if (!sharedItem) { throw new Error('Expected shared request in member history'); }

    const memberCb = await requestCallback(fixture.runtime, ports, {
      context: member.context,
      requestHandle: sharedItem.requestHandle,
      numberPeriodId: member.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    expect(memberCb.task.kind).toBe('CALLBACK');
    expect(memberCb.task.citySource).toBe('REQUEST');
    expect(memberCb.task.identityId).toBe(member.identityId);

    const takenMemberCb = await takeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: memberCb.task.id,
      expectedVersion: 1,
    });
    const revealed = await readCallbackNumber(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: memberCb.task.id,
    });
    // Must reveal initiator's (member's) own number, NOT owner's number.
    expect(revealed.number).toBe(memberPhone);
    await closeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: memberCb.task.id,
      expectedVersion: takenMemberCb.version,
      outcome: 'REACHED',
    });
  });

  it('converges concurrent callback requests from two bots of same identity to one open task (409 CALLBACK_ALREADY_OPEN)', async () => {
    const ports = taskPorts();
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995010003', { provider: 'TG' });
    const bot2ConnId = await seedConnection(fixture, 'TG', 'SYNTHETIC');
    const bot2EndpointId = randomUUID();
    const bot2BindingId = randomUUID();
    const bot2Context: P07ChannelContext = {
      provider: 'TG',
      connectionId: bot2ConnId,
      subject: `tg2-${randomUUID().slice(0, 8)}`,
      displayName: 'Test Client TG2',
      environment: 'SYNTHETIC',
    };
    await fixture.asRuntime(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1, $2, $3, 'ACTIVE')`,
        [bot2EndpointId, bot2ConnId, bot2Context.subject],
      );
      await tx.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
         VALUES ($1, $2, $3, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
        [bot2BindingId, bot2EndpointId, acc.identityId],
      );
      await tx.query(
        `INSERT INTO foundation.channel_proofs
           (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
         SELECT $1, $2, $3, 'TG_CONTACT_REQUEST', p.number_digest, $4, 'TG_USER_ID_MATCH',
                clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH'
           FROM foundation.channel_proofs p
          WHERE p.endpoint_id = $5::uuid
          LIMIT 1`,
        [randomUUID(), bot2ConnId, bot2EndpointId, createHash('sha256').update(bot2EndpointId).digest('hex'), acc.endpointId],
      );
    });

    const results = await Promise.allSettled([
      requestCallback(fixture.runtime, ports, {
        context: acc.context,
        cityId: fixture.cityId,
        numberPeriodId: acc.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
      requestCallback(fixture.runtime, ports, {
        context: bot2Context,
        cityId: fixture.cityId,
        numberPeriodId: acc.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof requestCallback>>> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(RequestFailure);
    expect((rejected[0]?.reason as RequestFailure).code).toBe('CALLBACK_ALREADY_OPEN');
  });

  it('enforces rolling 24h quota via contactTaskPolicy port, persists count across Г3 replaceNumber, and allows new request within quota after closing', async () => {
    const ports = taskPorts(2);
    const phone1 = '+79995010004';
    const phone2 = '+79995010005';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone1);

    // 1st callback -> close
    const cb1 = await requestCallback(fixture.runtime, ports, {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    const t1 = await takeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: cb1.task.id,
      expectedVersion: 1,
    });
    await closeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: cb1.task.id,
      expectedVersion: t1.version,
      outcome: 'REACHED',
    });

    // 2nd callback succeeds within quota after closing 1st -> close
    const cb2 = await requestCallback(fixture.runtime, ports, {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    const t2 = await takeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: cb2.task.id,
      expectedVersion: 1,
    });
    await closeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: cb2.task.id,
      expectedVersion: t2.version,
      outcome: 'NOT_REACHED',
    });

    // Г3 replaceNumber -> new numberPeriodId
    const { rows: [clk] } = await fixture.migrator.query<{ now: Date }>(
      `SELECT clock_timestamp() AS now FROM pg_sleep(0.02)`,
    );
    const proofNow = clk?.now ?? new Date();
    const rep = await fixture.asRuntime((tx) =>
      replaceNumber(
        tx,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        {
          expectedBindingVersion: 1,
          newClaim: { context: acc.context, proof: makeProof(acc.context, phone2, { issuedAt: proofNow, receivedAt: proofNow }) },
          key: randomUUID(),
        },
      ),
    );

    // 3rd callback within 24h still hits QUOTA across Г3 replaceNumber
    await expectFailure(
      requestCallback(fixture.runtime, ports, {
        context: acc.context,
        cityId: fixture.cityId,
        numberPeriodId: rep.newNumberId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
      'QUOTA',
    );
  });

  it('sets call_policy_override = true on DO_NOT_CALL request without refusing or mutating request_call_policies (D84)', async () => {
    const ports = taskPorts();
    const phone = '+79995010006';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone);
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, phone, { noCall: true });

    const history = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: acc.context, cursor: null }),
    );
    const item = history.items.find((i) => i.publicNumber === sub.receipt.publicNumber);
    if (!item) { throw new Error('Expected request in history'); }

    const cb = await requestCallback(fixture.runtime, ports, {
      context: acc.context,
      requestHandle: item.requestHandle,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    expect(cb.task.kind).toBe('CALLBACK');
    if (cb.task.kind !== 'CALLBACK') { throw new Error('Expected CALLBACK'); }
    expect(cb.task.callPolicyOverride).toBe(true);

    const { rows: [policy] } = await fixture.migrator.query<{ mode: string }>(
      `SELECT mode FROM foundation.request_call_policies WHERE request_id = $1::uuid`,
      [cb.task.requestId],
    );
    expect(policy?.mode).toBe('DO_NOT_CALL');
  });

  it('allows cross-request reuse of key K for REQUEST_INQUIRY without 23505 collision (R3-M6)', async () => {
    const phone = '+79995010007';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone);
    const sub1 = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, phone);
    const sub2 = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, phone);

    const history = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: acc.context, cursor: null }),
    );
    const item1 = history.items.find((i) => i.publicNumber === sub1.receipt.publicNumber);
    const item2 = history.items.find((i) => i.publicNumber === sub2.receipt.publicNumber);
    if (!item1 || !item2) { throw new Error('Expected both requests in history'); }

    const card1 = await fixture.asRuntime((tx) =>
      readClientCard(tx, { ring, keySlots, environment, gate, audit }, {
        context: acc.context,
        requestHandle: item1.requestHandle,
      }),
    );
    const card2 = await fixture.asRuntime((tx) =>
      readClientCard(tx, { ring, keySlots, environment, gate, audit }, {
        context: acc.context,
        requestHandle: item2.requestHandle,
      }),
    );

    const sharedKey = randomUUID();
    const msgPorts = { ring, environment, gate, audit };
    const r1 = await sendClientMessage(fixture.runtime, msgPorts, {
      context: acc.context,
      requestHandle: item1.requestHandle,
      ifMatch: card1.etag,
      text: 'Question about request 1',
      idempotencyKey: sharedKey,
    });
    const r2 = await sendClientMessage(fixture.runtime, msgPorts, {
      context: acc.context,
      requestHandle: item2.requestHandle,
      ifMatch: card2.etag,
      text: 'Question about request 2',
      idempotencyKey: sharedKey,
    });
    expect(r1.taskId).not.toBe(r2.taskId);
    expect(r1.messageId).not.toBe(r2.messageId);
  });

  it('rejects hijacking ASSIGNED -> CLOSED by another staff and GENERAL_INQUIRY without inquiry_payloads at DB guard level', async () => {
    const ports = taskPorts();
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995010008');
    const cb = await requestCallback(fixture.runtime, ports, {
      context: acc.context,
      cityId: fixture.cityId,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, ports, {
      staffId: fixture.staffId,
      taskId: cb.task.id,
      expectedVersion: 1,
    });

    const otherStaffId = randomUUID();
    const hijackCode = await fixture.asRuntimeTrial(async (tx) => {
      await tx.query(
        `UPDATE foundation.callback_requests
            SET state = 'CLOSED',
                close_reason = 'REACHED',
                closed_by_staff_id = $2::uuid,
                task_version = task_version + 1
          WHERE id = $1::uuid`,
        [cb.task.id, otherStaffId],
      );
    });
    expect(hijackCode).not.toBe('ALLOWED');

    const missingPayloadCode = await fixture.asRuntimeTrial(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.callback_requests
           (id, kind, identity_id, endpoint_id, binding_id, city_id, city_source, state, task_version)
         VALUES ($1::uuid, 'GENERAL_INQUIRY', $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'CLIENT_CHOICE', 'OPEN', 1)`,
        [randomUUID(), acc.identityId, acc.endpointId, acc.bindingId, fixture.cityId],
      );
      await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
    });
    expect(missingPayloadCode).not.toBe('ALLOWED');
  });
});
