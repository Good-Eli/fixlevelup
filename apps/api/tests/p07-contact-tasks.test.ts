import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  closeContactTask,
  createGeneralInquiry,
  listContactTasks,
  readCallbackNumber,
  readContactTask,
  replyToInquiry,
  requestCallback,
  returnContactTask,
  takeContactTask,
  withdrawContactTask,
} from '../src/contact-tasks/index.js';
import { sendClientMessage } from '../src/contact-tasks/messages.js';
import { readClientCard } from '../src/history/projection/card.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

p07DatabaseIntegration('P07-05b · contact tasks D82 city routing, D86/P1 concurrency & lifecycle', () => {
  let fixture: P07Fixture;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  const environment = 'SYNTHETIC';
  let gate: RevocationRuntimeGate;
  let audit: ReturnType<typeof import('../src/history/access/audit.js').createHistoryAudit>;
  let basics: { readonly districtId: string; readonly categoryId: string; readonly faultId: string };
  let inactiveCityId: string;
  const staffCapability = createStaffCapabilityAllowAll();

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate, audit } = await initReadyGate(fixture));
    basics = await seedCatalogBasics(fixture);
    inactiveCityId = randomUUID();
    await fixture.basis(async (tx) => {
      const versionId = randomUUID();
      const officeHours = JSON.stringify(Array.from({ length: 7 }, () => [[540, 1080]]));
      await tx.query(
        `INSERT INTO foundation.service_cities (id, code) VALUES ($1, $2)`,
        [inactiveCityId, `p07-inactive-${inactiveCityId.slice(0, 8)}`],
      );
      await tx.query(
        `INSERT INTO foundation.service_city_versions
           (id, city_id, version, display_name, timezone, public_contact, office_hours, reviewed_by)
         VALUES ($1, $2, 1, 'Inactive City', 'Europe/Moscow', '+70000000001', $3::jsonb, $4)`,
        [versionId, inactiveCityId, officeHours, fixture.staffId],
      );
      await tx.query(
        `UPDATE foundation.service_cities SET current_version_id = $2, lifecycle = 'INACTIVE' WHERE id = $1`,
        [inactiveCityId, versionId],
      );
    });
  });

  afterAll(async () => {
    await fixture.close();
  });

  function ports(allowedCities?: ReadonlySet<string>) {
    return {
      ring,
      keySlots,
      environment,
      gate,
      audit,
      staffCapability: createStaffCapabilityAllowAll(allowedCities),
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

  it('routes city via REQUEST, LAST_REQUEST (rejecting cityId -> 400), and CLIENT_CHOICE (missing/inactive -> 400) per D82', async () => {
    const p = ports();

    // 1. CLIENT_CHOICE: missing or inactive cityId -> INVALID_REQUEST (400)
    const freshAcc = await seedBoundAccount(fixture, ring, keySlots, '+79995030001');
    await expectFailure(
      createGeneralInquiry(fixture.runtime, p, {
        context: freshAcc.context,
        text: 'Need help',
        idempotencyKey: randomUUID(),
      }),
      'INVALID_REQUEST',
    );
    await expectFailure(
      createGeneralInquiry(fixture.runtime, p, {
        context: freshAcc.context,
        text: 'Need help',
        cityId: inactiveCityId,
        idempotencyKey: randomUUID(),
      }),
      'INVALID_REQUEST',
    );
    const chosen = await createGeneralInquiry(fixture.runtime, p, {
      context: freshAcc.context,
      text: 'Active city choice',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    expect(chosen.task.citySource).toBe('CLIENT_CHOICE');
    expect(chosen.task.cityId).toBe(fixture.cityId);

    // 2. REQUEST & LAST_REQUEST
    const reqPhone = '+79995030002';
    const reqAcc = await seedBoundAccount(fixture, ring, keySlots, reqPhone);
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, reqAcc.context, reqPhone);
    const history = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: reqAcc.context, cursor: null }),
    );
    const item = history.items.find((i) => i.publicNumber === sub.receipt.publicNumber);
    if (!item) { throw new Error('Expected submitted request in history'); }

    const byRequest = await requestCallback(fixture.runtime, p, {
      context: reqAcc.context,
      requestHandle: item.requestHandle,
      numberPeriodId: reqAcc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    expect(byRequest.task.citySource).toBe('REQUEST');
    expect(byRequest.task.cityId).toBe(fixture.cityId);

    // Passing cityId when customer already has a request -> LAST_REQUEST rejects explicit cityId with 400 INVALID_REQUEST
    await expectFailure(
      createGeneralInquiry(fixture.runtime, p, {
        context: reqAcc.context,
        text: 'Should not pass cityId',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
      'INVALID_REQUEST',
    );

    const byLastRequest = await createGeneralInquiry(fixture.runtime, p, {
      context: reqAcc.context,
      text: 'Routed by last request',
      idempotencyKey: randomUUID(),
    });
    expect(byLastRequest.task.citySource).toBe('LAST_REQUEST');
    expect(byLastRequest.task.cityId).toBe(fixture.cityId);
  });

  it('enforces D86 & P1 priority (409 before 412), assignee-only Return/Close, valid outcomes, WithdrawContactTask & foreign city 404', async () => {
    const p = ports();
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995030003');
    const inq = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'Concurrency and lifecycle test',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });

    // Foreign city -> 404 NOT_FOUND
    const foreignPorts = ports(new Set([randomUUID()]));
    await expectFailure(
      readContactTask(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
      }),
      'NOT_FOUND',
    );
    await expectFailure(
      takeContactTask(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 1,
      }),
      'NOT_FOUND',
    );

    // Concurrent TakeContactTask with same expectedVersion=1 -> 1 winner ASSIGNED, 1 loser 409 CONFLICT
    const otherStaffId = randomUUID();
    const takeResults = await Promise.allSettled([
      takeContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 1,
      }),
      takeContactTask(fixture.runtime, p, {
        staffId: otherStaffId,
        taskId: inq.task.id,
        expectedVersion: 1,
      }),
    ]);
    const winners = takeResults.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof takeContactTask>>> => r.status === 'fulfilled');
    const losers = takeResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.reason).toBeInstanceOf(RequestFailure);
    expect((losers[0]?.reason as RequestFailure).code).toBe('CONFLICT');

    const winner = winners[0]?.value;
    if (!winner) { throw new Error('Expected winner'); }
    const winnerStaffId = winner.assigneeStaffId ?? fixture.staffId;
    const nonAssigneeStaffId = winnerStaffId === fixture.staffId ? otherStaffId : fixture.staffId;
    expect(winner.state).toBe('ASSIGNED');
    expect(winner.version).toBe(2);

    // Return & Close by non-assignee -> 403 FORBIDDEN
    await expectFailure(
      returnContactTask(fixture.runtime, p, {
        staffId: nonAssigneeStaffId,
        taskId: inq.task.id,
        expectedVersion: 2,
      }),
      'FORBIDDEN',
    );
    await expectFailure(
      closeContactTask(fixture.runtime, p, {
        staffId: nonAssigneeStaffId,
        taskId: inq.task.id,
        expectedVersion: 2,
        outcome: 'ANSWERED',
      }),
      'FORBIDDEN',
    );

    // Return by assignee: OPEN(v1) -> ASSIGNED(v2) -> OPEN(v3)
    const returned = await returnContactTask(fixture.runtime, p, {
      staffId: winnerStaffId,
      taskId: inq.task.id,
      expectedVersion: 2,
    });
    expect(returned.state).toBe('OPEN');
    expect(returned.version).toBe(3);

    // TakeContactTask with stale expectedVersion=1 on OPEN(v3) -> 412 PRECONDITION_FAILED
    await expectFailure(
      takeContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 1,
      }),
      'PRECONDITION_FAILED',
    );

    // Take with expectedVersion=3 -> ASSIGNED(v4), wrong outcome kind ('REACHED' on GENERAL_INQUIRY) -> 400 INVALID_REQUEST
    const reTaken = await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      expectedVersion: 3,
    });
    await expectFailure(
      closeContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: reTaken.version,
        outcome: 'REACHED',
      }),
      'INVALID_REQUEST',
    );

    // Valid close -> CLOSED
    const closed = await closeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      expectedVersion: reTaken.version,
      outcome: 'ANSWERED',
    });
    expect(closed.state).toBe('CLOSED');

    // WithdrawContactTask by client on a new OPEN task -> CANCELLED/WITHDRAWN (idempotent)
    const inq2 = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'Will withdraw this one',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    const w1 = await withdrawContactTask(fixture.runtime, p, {
      context: acc.context,
      taskId: inq2.task.id,
    });
    expect(w1.task.state).toBe('CANCELLED');
    expect(w1.replayed).toBe(false);
    const w2 = await withdrawContactTask(fixture.runtime, p, {
      context: acc.context,
      taskId: inq2.task.id,
    });
    expect(w2.replayed).toBe(true);
    expect(staffCapability).toBeDefined();
  });

  it('[SHOULD-01] listContactTasks hides REQUEST_INQUIRY and request-linked CALLBACK after processing consent revocation and fails closed when gate is not ready', async () => {
    const p = ports();
    const phone = '+79995030004';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone);
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, acc.context, phone);

    const history = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: acc.context, cursor: null }),
    );
    const item = history.items.find((i) => i.publicNumber === sub.receipt.publicNumber);
    if (!item) { throw new Error('Expected submitted request in history'); }

    const card = await fixture.asRuntime((tx) =>
      readClientCard(tx, { ring, keySlots, environment, gate, audit }, {
        context: acc.context,
        requestHandle: item.requestHandle,
      }),
    );

    const msgRes = await sendClientMessage(fixture.runtime, p, {
      context: acc.context,
      requestHandle: item.requestHandle,
      ifMatch: card.etag,
      text: 'Client question on request',
      idempotencyKey: randomUUID(),
    });
    const cbRes = await requestCallback(fixture.runtime, p, {
      context: acc.context,
      requestHandle: item.requestHandle,
      numberPeriodId: acc.numberPeriodId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });

    const beforeRevoke = await fixture.asRuntime((tx) =>
      listContactTasks(tx, { staffCapability: p.staffCapability, gate }, {
        staffId: fixture.staffId,
        cityId: fixture.cityId,
      }),
    );
    expect(beforeRevoke.some((t) => t.id === msgRes.taskId && t.kind === 'REQUEST_INQUIRY')).toBe(true);
    expect(beforeRevoke.some((t) => t.id === cbRes.task.id && t.kind === 'CALLBACK')).toBe(true);

    // Revoke REQUEST_PROCESSING consent for this request's origin
    await fixture.asRuntime(async (tx) => {
      await tx.query(
        `INSERT INTO foundation.consent_records
           (id, channel_endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
         SELECT $1::uuid, c.channel_endpoint_id, c.document_id, c.document_version_id,
                'REQUEST_PROCESSING', 'REVOKED', c.legal_basis, 'CHANNEL', $2, c.id
           FROM foundation.request_channel_origins o
           JOIN foundation.consent_records c ON c.id = o.consent_id
          WHERE o.request_id = $3::uuid`,
        [randomUUID(), randomUUID(), sub.receipt.requestId],
      );
    });

    const afterRevoke = await fixture.asRuntime((tx) =>
      listContactTasks(tx, { staffCapability: p.staffCapability, gate }, {
        staffId: fixture.staffId,
        cityId: fixture.cityId,
      }),
    );
    expect(afterRevoke.some((t) => t.id === msgRes.taskId)).toBe(false);
    expect(afterRevoke.some((t) => t.id === cbRes.task.id)).toBe(false);

    // Unready gate fails closed
    const unreadyGate = new RevocationRuntimeGate();
    await expectFailure(
      fixture.asRuntime((tx) =>
        listContactTasks(tx, { staffCapability: p.staffCapability, gate: unreadyGate }, {
          staffId: fixture.staffId,
          cityId: fixture.cityId,
        }),
      ),
      'NOT_FOUND',
    );

    // [SHOULD-R2-04b] Invalid state filter -> 400 INVALID_REQUEST
    await expectFailure(
      fixture.asRuntime((tx) =>
        listContactTasks(tx, { staffCapability: p.staffCapability, gate }, {
          staffId: fixture.staffId,
          cityId: fixture.cityId,
          state: 'BOGUS_STATE' as unknown as 'OPEN',
        }),
      ),
      'INVALID_REQUEST',
    );
  });

  it('[MUST-09] take/return/close/replyToInquiry return 404 (foreign city) or 403/409 BEFORE 400 INVALID_REQUEST on invalid inputs', async () => {
    const p = ports();
    const foreignPorts = ports(new Set([randomUUID()]));
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995030005');
    const inq = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'Order of checks test',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    const otherStaffId = randomUUID();

    // OPEN task: foreign city -> 404 before 400; return/close/reply on OPEN -> 409 CONFLICT before 400
    await expectFailure(
      takeContactTask(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
      }),
      'NOT_FOUND',
    );
    await expectFailure(
      returnContactTask(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
      }),
      'NOT_FOUND',
    );
    await expectFailure(
      closeContactTask(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
        outcome: 'INVALID_OUTCOME' as unknown as 'ANSWERED',
      }),
      'NOT_FOUND',
    );
    await expectFailure(
      replyToInquiry(fixture.runtime, foreignPorts, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        text: '',
        idempotencyKey: 'bad',
      }),
      'NOT_FOUND',
    );

    await expectFailure(
      returnContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
      }),
      'CONFLICT',
    );
    await expectFailure(
      closeContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
        outcome: 'INVALID_OUTCOME' as unknown as 'ANSWERED',
      }),
      'CONFLICT',
    );
    await expectFailure(
      replyToInquiry(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        text: '',
        idempotencyKey: 'bad',
      }),
      'CONFLICT',
    );

    // ASSIGNED task: take -> 409 CONFLICT before 400; non-assignee return/close/reply -> 403 FORBIDDEN before 400
    await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      expectedVersion: 1,
    });

    await expectFailure(
      takeContactTask(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        expectedVersion: 0,
      }),
      'CONFLICT',
    );
    await expectFailure(
      returnContactTask(fixture.runtime, p, {
        staffId: otherStaffId,
        taskId: inq.task.id,
        expectedVersion: 0,
      }),
      'FORBIDDEN',
    );
    await expectFailure(
      closeContactTask(fixture.runtime, p, {
        staffId: otherStaffId,
        taskId: inq.task.id,
        expectedVersion: 0,
        outcome: 'INVALID_OUTCOME' as unknown as 'ANSWERED',
      }),
      'FORBIDDEN',
    );
    await expectFailure(
      replyToInquiry(fixture.runtime, p, {
        staffId: otherStaffId,
        taskId: inq.task.id,
        text: '',
        idempotencyKey: 'bad',
      }),
      'FORBIDDEN',
    );

    // [SHOULD-R3-02] replyToInquiry: replay / key reuse in inquiry_replies takes precedence over invalid text (409 before 400)
    const replyKey = randomUUID();
    await replyToInquiry(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: inq.task.id,
      text: 'Original reply text',
      idempotencyKey: replyKey,
    });
    await expectFailure(
      replyToInquiry(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: inq.task.id,
        text: '',
        idempotencyKey: replyKey,
        invalidBody: true,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );

    // [SHOULD-R3-04] gate.assertRuntimeReady (503) precedes assertUuid (400) in withdrawContactTask / readCallbackNumber / readContactTask
    const notReadyGate = {
      assertRuntimeReady: () => Promise.reject(new RequestFailure('NOT_READY')),
      assertScopeResolved: gate.assertScopeResolved.bind(gate),
      hasUnresolvedScope: gate.hasUnresolvedScope.bind(gate),
    } as unknown as RevocationRuntimeGate;
    await expectFailure(
      withdrawContactTask(fixture.runtime, { gate: notReadyGate }, { context: acc.context, taskId: 'not-a-uuid' }),
      'NOT_READY',
    );
    await expectFailure(
      readCallbackNumber(fixture.runtime, { ...p, gate: notReadyGate }, { staffId: 'not-a-uuid', taskId: 'not-a-uuid' }),
      'NOT_READY',
    );
    await expectFailure(
      readContactTask(fixture.runtime, { ...p, gate: notReadyGate }, { staffId: 'not-a-uuid', taskId: 'not-a-uuid' }),
      'NOT_READY',
    );

    // [NIT] Non-UUID :taskId on withdrawContactTask/readCallbackNumber/readContactTask -> 404 NOT_FOUND,
    // and reusing a replyToInquiry idempotencyKey on a CALLBACK task returns 409 IDEMPOTENCY_KEY_REUSED before 400.
    await expectFailure(
      withdrawContactTask(fixture.runtime, { gate }, { context: acc.context, taskId: 'not-a-uuid' }),
      'NOT_FOUND',
    );
    await expectFailure(
      readCallbackNumber(fixture.runtime, p, { staffId: fixture.staffId, taskId: 'not-a-uuid' }),
      'NOT_FOUND',
    );
    await expectFailure(
      readContactTask(fixture.runtime, p, { staffId: fixture.staffId, taskId: 'not-a-uuid' }),
      'NOT_FOUND',
    );

    const cb = await requestCallback(fixture.runtime, p, {
      context: acc.context,
      numberPeriodId: acc.numberPeriodId,
      cityId: fixture.cityId,
      confirmCallToOwnNumber: true,
      idempotencyKey: randomUUID(),
    });
    await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: cb.task.id,
      expectedVersion: 1,
    });
    await expectFailure(
      replyToInquiry(fixture.runtime, p, {
        staffId: fixture.staffId,
        taskId: cb.task.id,
        text: 'Cross-task reuse',
        idempotencyKey: replyKey,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );
  });
});
