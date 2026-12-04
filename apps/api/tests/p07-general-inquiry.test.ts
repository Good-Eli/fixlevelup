import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  closeContactTask,
  createGeneralInquiry,
  requestCallback,
  takeContactTask,
  withdrawContactTask,
} from '../src/contact-tasks/index.js';
import {
  dispatchClientHttpRequest,
  sendClientProblem,
  type ClientContactTasksHttpPort,
  type ClientHistoryHttpDeps,
} from '../src/history/http/client-routes.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  seedConnection,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

async function callClientHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  reqSpec: {
    readonly method: string;
    readonly url: string;
    readonly context: P07ChannelContext;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ status: number; body: unknown }> {
  const headersMap = new Map<string, string>();
  let statusCode = 200;
  let rawBody = '';
  let headersSent = false;
  const req = {
    method: reqSpec.method,
    url: reqSpec.url,
    headers: reqSpec.headers ?? {},
    ...(reqSpec.body !== undefined ? { body: reqSpec.body } : {}),
  } as unknown as IncomingMessage & { body?: unknown };
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v: number) { statusCode = v; },
    get headersSent() { return headersSent; },
    destroyed: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headersMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    },
    end(chunk?: string | Buffer) {
      headersSent = true;
      if (chunk !== undefined) {
        rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      }
    },
  } as unknown as ServerResponse;

  try {
    await dispatchClientHttpRequest({ ...deps, resolveChannelContext: () => reqSpec.context }, req, res);
  } catch (error) {
    sendClientProblem(res, error);
  }
  return {
    status: statusCode,
    body: rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null,
  };
}

p07DatabaseIntegration('P07-05b · general inquiry confirmation, concurrency, replay & revoked binding', () => {
  let fixture: P07Fixture;
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  const environment = 'SYNTHETIC';
  let gate: RevocationRuntimeGate;
  let audit: ReturnType<typeof import('../src/history/access/audit.js').createHistoryAudit>;
  const staffCapability = createStaffCapabilityAllowAll();

  beforeAll(async () => {
    fixture = await startP07Database();
    ({ gate, audit } = await initReadyGate(fixture));
  });

  afterAll(async () => {
    await fixture.close();
  });

  function ports() {
    return { ring, keySlots, environment, gate, audit, staffCapability };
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

  it('refuses with 403 CHANNEL_PROOF_REQUIRED and writes nothing when p07_endpoint_number_current is false', async () => {
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995040001', { withProof: false });

    const { rows: [currentCheck] } = await fixture.migrator.query<{ ok: boolean }>(
      `SELECT foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS ok`,
      [acc.endpointId, acc.identityId],
    );
    expect(currentCheck?.ok).toBe(false);

    await expectFailure(
      createGeneralInquiry(fixture.runtime, ports(), {
        context: acc.context,
        text: 'Unconfirmed inquiry text',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
      'CHANNEL_PROOF_REQUIRED',
    );

    const { rows: tasks } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.callback_requests WHERE identity_id = $1::uuid`,
      [acc.identityId],
    );
    expect(tasks).toHaveLength(0);

    const { rows: payloads } = await fixture.migrator.query<{ callback_request_id: string }>(
      `SELECT p.callback_request_id
         FROM foundation.inquiry_payloads p
         JOIN foundation.callback_requests c ON c.id = p.callback_request_id
        WHERE c.identity_id = $1::uuid`,
      [acc.identityId],
    );
    expect(payloads).toHaveLength(0);
  });

  it('enforces one open GENERAL_INQUIRY (409 INQUIRY_ALREADY_OPEN), allows new inquiry after close, and refuses revoked binding', async () => {
    const p = ports();
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995040002');
    const idem1 = randomUUID();

    const first = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'First inquiry',
      cityId: fixture.cityId,
      idempotencyKey: idem1,
    });
    expect(first.replayed).toBe(false);

    // Same idempotencyKey replays
    const replay = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'First inquiry',
      cityId: fixture.cityId,
      idempotencyKey: idem1,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.task.id).toBe(first.task.id);

    // Different key while open -> 409 INQUIRY_ALREADY_OPEN
    await expectFailure(
      createGeneralInquiry(fixture.runtime, p, {
        context: acc.context,
        text: 'Second open inquiry',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
      'INQUIRY_ALREADY_OPEN',
    );

    // Close first -> new inquiry succeeds
    const taken = await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: first.task.id,
      expectedVersion: 1,
    });
    await closeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: first.task.id,
      expectedVersion: taken.version,
      outcome: 'ANSWERED',
    });

    const second = await createGeneralInquiry(fixture.runtime, p, {
      context: acc.context,
      text: 'After close',
      cityId: fixture.cityId,
      idempotencyKey: randomUUID(),
    });
    expect(second.task.id).not.toBe(first.task.id);

    // Close second, revoke binding -> refuses with CHANNEL_PROOF_REQUIRED
    const taken2 = await takeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: second.task.id,
      expectedVersion: 1,
    });
    await closeContactTask(fixture.runtime, p, {
      staffId: fixture.staffId,
      taskId: second.task.id,
      expectedVersion: taken2.version,
      outcome: 'DUPLICATE',
    });
    await fixture.migrator.query(
      `UPDATE foundation.endpoint_bindings SET state = 'REVOKED', revoke_reason = 'TEST' WHERE id = $1::uuid`,
      [acc.bindingId],
    );
    await expectFailure(
      createGeneralInquiry(fixture.runtime, p, {
        context: acc.context,
        text: 'After revoke',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
      'CHANNEL_PROOF_REQUIRED',
    );
  });

  it('converges concurrent GENERAL_INQUIRY from two endpoints of same identity to one open task', async () => {
    const p = ports();
    const phone = '+79995040003';
    const acc = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG' });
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
      createGeneralInquiry(fixture.runtime, p, {
        context: acc.context,
        text: 'From TG1',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
      createGeneralInquiry(fixture.runtime, p, {
        context: bot2Context,
        text: 'From TG2',
        cityId: fixture.cityId,
        idempotencyKey: randomUUID(),
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(RequestFailure);
    expect((rejected[0]?.reason as RequestFailure).code).toBe('INQUIRY_ALREADY_OPEN');
  });

  function httpDeps(override?: Partial<ClientContactTasksHttpPort>): Omit<ClientHistoryHttpDeps, 'resolveChannelContext'> {
    const p = ports();
    const clientContactTasks: ClientContactTasksHttpPort = {
      createGeneralInquiry: (input) => createGeneralInquiry(fixture.runtime, p, input),
      requestCallback: (input) => requestCallback(fixture.runtime, p, input),
      withdrawContactTask: (input) => withdrawContactTask(fixture.runtime, p, input),
      ...override,
    };
    return {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment,
      gate,
      audit,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
      clientContactTasks,
    };
  }

  it('[MUST-08] HTTP inquiries & callbacks preserve 403 CHANNEL_PROOF_REQUIRED, CHANNEL_PROOF_STALE, and IDENTITY_CONFLICT', async () => {
    const accNoProof = await seedBoundAccount(fixture, ring, keySlots, '+79995040004', { withProof: false });
    const deps = httpDeps();

    const inqRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/inquiries',
      context: accNoProof.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { text: 'Need help', cityId: fixture.cityId },
    });
    expect(inqRes.status).toBe(403);
    expect(inqRes.body).toMatchObject({ status: 403, code: 'CHANNEL_PROOF_REQUIRED' });

    const cbRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: accNoProof.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        cityId: fixture.cityId,
        numberPeriodId: accNoProof.numberPeriodId,
        confirmCallToOwnNumber: true,
      },
    });
    expect(cbRes.status).toBe(403);
    expect(cbRes.body).toMatchObject({ status: 403, code: 'CHANNEL_PROOF_REQUIRED' });

    const staleRes = await callClientHttp(
      httpDeps({
        createGeneralInquiry: () => Promise.reject(new RequestFailure('CHANNEL_PROOF_STALE')),
      }),
      {
        method: 'POST',
        url: '/api/v1/client/inquiries',
        context: accNoProof.context,
        headers: { 'idempotency-key': randomUUID() },
        body: { text: 'Need help', cityId: fixture.cityId },
      },
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.body).toMatchObject({ status: 409, code: 'CHANNEL_PROOF_STALE' });

    const conflictRes = await callClientHttp(
      httpDeps({
        requestCallback: () => Promise.reject(new RequestFailure('IDENTITY_CONFLICT')),
      }),
      {
        method: 'POST',
        url: '/api/v1/client/callbacks',
        context: accNoProof.context,
        headers: { 'idempotency-key': randomUUID() },
        body: {
          cityId: fixture.cityId,
          numberPeriodId: accNoProof.numberPeriodId,
          confirmCallToOwnNumber: true,
        },
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ status: 409, code: 'IDENTITY_CONFLICT' });
  });

  it('[SHOULD-03] HTTP POST /api/v1/client/callbacks rejects empty or non-string requestHandle with 400 MALFORMED', async () => {
    const acc = await seedBoundAccount(fixture, ring, keySlots, '+79995040005');
    const deps = httpDeps();

    const emptyHandle = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: acc.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        requestHandle: '',
        cityId: fixture.cityId,
        numberPeriodId: acc.numberPeriodId,
        confirmCallToOwnNumber: true,
      },
    });
    expect(emptyHandle.status).toBe(400);
    expect(emptyHandle.body).toMatchObject({ status: 400, code: 'MALFORMED' });

    const numericHandle = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: acc.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        requestHandle: 123,
        cityId: fixture.cityId,
        numberPeriodId: acc.numberPeriodId,
        confirmCallToOwnNumber: true,
      },
    });
    expect(numericHandle.status).toBe(400);
    expect(numericHandle.body).toMatchObject({ status: 400, code: 'MALFORMED' });

    const { rows: tasks } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.callback_requests WHERE identity_id = $1::uuid`,
      [acc.identityId],
    );
    expect(tasks).toHaveLength(0);
  });

  it('[MUST-09] requestCallback with foreign requestHandle and invalid numberPeriodId returns 404 NOT_FOUND (not 400)', async () => {
    const basics = await seedCatalogBasics(fixture);
    const ownerPhone = '+79995040006';
    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const stranger = await seedBoundAccount(fixture, ring, keySlots, '+79995040007');
    const sub = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    const history = await fixture.asRuntime((tx) =>
      readGroupHistory(tx, { ring, gate }, { context: owner.context, cursor: null }),
    );
    const ownerHandle = history.items.find((i) => i.publicNumber === sub.receipt.publicNumber)?.requestHandle;
    if (!ownerHandle) { throw new Error('Expected ownerHandle'); }

    await expectFailure(
      requestCallback(fixture.runtime, ports(), {
        context: stranger.context,
        requestHandle: ownerHandle,
        numberPeriodId: 'not-a-uuid',
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      }),
      'NOT_FOUND',
    );

    const httpRes = await callClientHttp(httpDeps(), {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: stranger.context,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        requestHandle: ownerHandle,
        numberPeriodId: 'not-a-uuid',
        confirmCallToOwnNumber: true,
      },
    });
    expect(httpRes.status).toBe(404);
    expect(httpRes.body).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});
