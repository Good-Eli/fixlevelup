/**
 * P07-05b · Atomicity, concurrent convergence, composite FKs, and D99 close/replay
 * for `REQUEST_INQUIRY` tasks linked to `request_messages`
 * (docs/P07-05-CONTRACT.md §5.1.1, §10).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sendClientMessage } from '../src/contact-tasks/messages.js';
import { closeContactTask, requestCallback, takeContactTask } from '../src/contact-tasks/tasks.js';
import { recordAuditInTx } from '../src/history/access/audit.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { readClientCard } from '../src/history/projection/card.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { idempotencyHmac } from '../src/requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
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

p07DatabaseIntegration('P07-05b request message tasks & composite FKs', () => {
  let fixture: P07Fixture;
  let ring: KeyringConfig;
  let keySlots: PayloadKeySlots;
  let gate: RevocationRuntimeGate;
  let audit: Awaited<ReturnType<typeof initReadyGate>>['audit'];
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    const ready = await initReadyGate(fixture);
    gate = ready.gate;
    audit = ready.audit;
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('enforces atomicity of request_messages + request_message_payloads via deferred guard', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79993334455');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79993334455');
    const requestId = submitted.receipt.requestId;
    const messageId = randomUUID();
    const hmac = idempotencyHmac({
      ring,
      namespace: `Atomicity:${account.endpointId}:${requestId}`,
      canonicalIntent: 'atomicity-test',
    });

    await expect(
      fixture.asRuntime(async (client) => {
        const correlationId = randomUUID();
        const auditId = await recordAuditInTx(client, 'P07_SEND_CLIENT_MESSAGE', correlationId, { test: true });
        await client.query(
          `INSERT INTO foundation.request_messages (
             id, request_id, visibility, author_kind, principal,
             author_identity_id, author_endpoint_id, author_staff_id,
             request_version, correlation_id, idempotency_key, key_id, fingerprint, audit_id
           ) VALUES (
             $1::uuid, $2::uuid, 'CLIENT', 'C', $3,
             $4::uuid, $5::uuid, NULL,
             1, $6::uuid, $7::uuid, $8, $9, $10::uuid
           )`,
          [
            messageId,
            requestId,
            `C:${account.endpointId}`,
            account.identityId,
            account.endpointId,
            correlationId,
            randomUUID(),
            hmac.keyId,
            hmac.digest,
            auditId,
          ],
        );
      }),
    ).rejects.toMatchObject({ code: '23514' });

    const { rows: [countRow] } = await fixture.migrator.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM foundation.request_messages WHERE id = $1::uuid',
      [messageId],
    );
    expect(countRow?.count).toBe('0');
  });

  it('converges concurrent SendClientMessage calls into one open REQUEST_INQUIRY task (CREATED_TASK + ATTACHED_TO_OPEN_TASK)', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79993334456');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79993334456');
    const requestId = submitted.receipt.requestId;

    const page = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: account.context, cursor: null, limit: 20 }),
    );
    const requestHandle = page.items.find((i) => i.publicNumber === submitted.receipt.publicNumber)?.requestHandle;
    if (!requestHandle) {
      throw new Error('Missing requestHandle');
    }
    const clientPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const card = await fixture.asRuntime((client) =>
      readClientCard(client, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: account.context, requestHandle }),
    );

    const [r1, r2] = await Promise.all([
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: card.etag,
        text: 'Concurrent message A',
        idempotencyKey: randomUUID(),
      }),
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: card.etag,
        text: 'Concurrent message B',
        idempotencyKey: randomUUID(),
      }),
    ]);

    expect(r1.taskId).toBe(r2.taskId);

    const { rows: tasks } = await fixture.migrator.query<{ id: string; kind: string; state: string }>(
      `SELECT id, kind, state FROM foundation.callback_requests
        WHERE request_id = $1::uuid AND kind = 'REQUEST_INQUIRY'`,
      [requestId],
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe(r1.taskId);
    expect(tasks[0]?.state).toBe('OPEN');

    const { rows: links } = await fixture.migrator.query<{ message_id: string; link_kind: string }>(
      `SELECT message_id, link_kind FROM foundation.request_message_tasks
        WHERE callback_request_id = $1::uuid ORDER BY created_at ASC`,
      [r1.taskId],
    );
    expect(links).toHaveLength(2);
    expect(links.map((l) => l.link_kind).sort()).toEqual(['ATTACHED_TO_OPEN_TASK', 'CREATED_TASK']);
  });

  it('rejects foreign request_id, foreign identity_id, and non-REQUEST_INQUIRY kind via composite FKs on request_message_tasks', async () => {
    const accountA = await seedBoundAccount(fixture, ring, keySlots, '+79993334457');
    const accountB = await seedBoundAccount(fixture, ring, keySlots, '+79993334458');
    const reqA1 = await submitChannelRequest(fixture, ring, keySlots, basics, accountA.context, '+79993334457');
    const reqA2 = await submitChannelRequest(fixture, ring, keySlots, basics, accountA.context, '+79993334457');
    const reqB = await submitChannelRequest(fixture, ring, keySlots, basics, accountB.context, '+79993334458');

    const clientPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const [pageA, pageB] = await Promise.all([
      fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: accountA.context, cursor: null, limit: 20 })),
      fixture.asRuntime((c) => readGroupHistory(c, { ring, gate }, { context: accountB.context, cursor: null, limit: 20 })),
    ]);
    const handleA1 = pageA.items.find((i) => i.publicNumber === reqA1.receipt.publicNumber)?.requestHandle;
    const handleA2 = pageA.items.find((i) => i.publicNumber === reqA2.receipt.publicNumber)?.requestHandle;
    const handleB = pageB.items.find((i) => i.publicNumber === reqB.receipt.publicNumber)?.requestHandle;
    if (!handleA1 || !handleA2 || !handleB) {
      throw new Error('Missing requestHandle');
    }

    const [cardA1, cardA2, cardB] = await Promise.all([
      fixture.asRuntime((c) => readClientCard(c, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: accountA.context, requestHandle: handleA1 })),
      fixture.asRuntime((c) => readClientCard(c, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: accountA.context, requestHandle: handleA2 })),
      fixture.asRuntime((c) => readClientCard(c, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: accountB.context, requestHandle: handleB })),
    ]);

    const msgA1 = await sendClientMessage(fixture.runtime, clientPorts, {
      context: accountA.context,
      requestHandle: handleA1,
      ifMatch: cardA1.etag,
      text: 'Msg on A1',
      idempotencyKey: randomUUID(),
    });
    const msgA2 = await sendClientMessage(fixture.runtime, clientPorts, {
      context: accountA.context,
      requestHandle: handleA2,
      ifMatch: cardA2.etag,
      text: 'Msg on A2',
      idempotencyKey: randomUUID(),
    });
    const msgB = await sendClientMessage(fixture.runtime, clientPorts, {
      context: accountB.context,
      requestHandle: handleB,
      ifMatch: cardB.etag,
      text: 'Msg on B',
      idempotencyKey: randomUUID(),
    });

    // 1. Foreign request_id (task from reqA2 linked to msg from reqA1)
    const foreignReqCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.request_message_tasks
           (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'REQUEST_INQUIRY', 'ATTACHED_TO_OPEN_TASK')`,
        [randomUUID(), msgA1.messageId, msgA2.taskId, reqA1.receipt.requestId, accountA.identityId],
      );
    });
    expect(foreignReqCode).toBe('23503');

    // 2. Foreign identity_id (task from accountB linked to msg from accountA)
    const foreignIdentityCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.request_message_tasks
           (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'REQUEST_INQUIRY', 'ATTACHED_TO_OPEN_TASK')`,
        [randomUUID(), msgA1.messageId, msgB.taskId, reqA1.receipt.requestId, accountA.identityId],
      );
    });
    expect(foreignIdentityCode).toBe('23503');

    // 3. Non-REQUEST_INQUIRY kind (CALLBACK task)
    const cbRes = await requestCallback(
      fixture.runtime,
      {
        ring,
        gate,
      },
      {
        context: accountA.context,
        requestHandle: handleA1,
        numberPeriodId: accountA.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      },
    );
    const nonInquiryFkCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.request_message_tasks
           (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'REQUEST_INQUIRY', 'ATTACHED_TO_OPEN_TASK')`,
        [randomUUID(), msgA1.messageId, cbRes.task.id, reqA1.receipt.requestId, accountA.identityId],
      );
    });
    expect(nonInquiryFkCode).toBe('23503');

    const nonInquiryCheckCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(
        `INSERT INTO foundation.request_message_tasks
           (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'CALLBACK', 'ATTACHED_TO_OPEN_TASK')`,
        [randomUUID(), msgA1.messageId, cbRes.task.id, reqA1.receipt.requestId, accountA.identityId],
      );
    });
    expect(nonInquiryCheckCode).toBe('23514');
  });

  it('D99: replay after closing REQUEST_INQUIRY returns original link/taskId, while new message creates a new task', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79993334459');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79993334459');

    const page = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: account.context, cursor: null, limit: 20 }),
    );
    const requestHandle = page.items.find((i) => i.publicNumber === submitted.receipt.publicNumber)?.requestHandle;
    if (!requestHandle) {
      throw new Error('Missing requestHandle');
    }
    const clientPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const staffPorts = {
      staffCapability: createStaffCapabilityAllowAll(new Set([fixture.cityId])),
      gate,
    };

    const card = await fixture.asRuntime((client) =>
      readClientCard(client, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: account.context, requestHandle }),
    );

    const key1 = randomUUID();
    const text1 = 'Initial inquiry message';
    const first = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: card.etag,
      text: text1,
      idempotencyKey: key1,
    });

    const taken = await takeContactTask(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      taskId: first.taskId,
      expectedVersion: 1,
    });
    const closed = await closeContactTask(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      taskId: first.taskId,
      expectedVersion: taken.version,
      outcome: 'ANSWERED',
    });
    expect(closed.state).toBe('CLOSED');

    // Replay with original key returns original messageId and original (now CLOSED) taskId
    const replay = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: card.etag,
      text: text1,
      idempotencyKey: key1,
    });
    expect(replay).toEqual({
      messageId: first.messageId,
      taskId: first.taskId,
      replayed: true,
      requestVersion: first.requestVersion,
    });

    // New message after close creates a new REQUEST_INQUIRY task
    const second = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: card.etag,
      text: 'Follow-up after task closed',
      idempotencyKey: randomUUID(),
    });
    expect(second.replayed).toBe(false);
    expect(second.taskId).not.toBe(first.taskId);

    const { rows: [link] } = await fixture.migrator.query<{ link_kind: string }>(
      `SELECT link_kind FROM foundation.request_message_tasks WHERE message_id = $1::uuid`,
      [second.messageId],
    );
    expect(link?.link_kind).toBe('CREATED_TASK');
  });
});
