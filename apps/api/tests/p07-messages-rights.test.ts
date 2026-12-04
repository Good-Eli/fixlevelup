/**
 * P07-05b · Client HTTP boundary and staff D97 rights for request messages
 * (docs/P07-05-CONTRACT.md §5.1, §8, §10).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { GroupHistoryPage, P07ChannelContext, RequestMessage } from '@fixlevelup/p03-contracts/p07';
import { listClientMessages, listStaffMessages, sendClientMessage, sendStaffMessage } from '../src/contact-tasks/messages.js';
import {
  dispatchClientHttpRequest,
  sendClientProblem,
  type ClientHistoryHttpDeps,
  type ClientMessagesHttpPort,
} from '../src/history/http/client-routes.js';
import { acceptInvitation, inviteToGroup } from '../src/history/invitations/service.js';
import { readClientCard } from '../src/history/projection/card.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { requestRow, updateRequestRow } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

async function callClientHttp(
  deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>,
  reqSpec: {
    readonly method: string;
    readonly url: string;
    readonly context: P07ChannelContext;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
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
    headers: Object.fromEntries(headersMap.entries()),
    body: rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : null,
  };
}

p07DatabaseIntegration('P07-05b request messages HTTP & rights boundary', () => {
  let fixture: P07Fixture;
  let ring: KeyringConfig;
  let keySlots: PayloadKeySlots;
  let gate: RevocationRuntimeGate;
  let journal: Awaited<ReturnType<typeof initReadyGate>>['journal'];
  let audit: Awaited<ReturnType<typeof initReadyGate>>['audit'];
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;
  let deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>;

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    const ready = await initReadyGate(fixture);
    gate = ready.gate;
    journal = ready.journal;
    audit = ready.audit;
    basics = await seedCatalogBasics(fixture);

    const msgPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const clientMessages: ClientMessagesHttpPort = {
      listVisibleMessages: (client, input) => listClientMessages(client, msgPorts, input),
      listClientMessages: (client, input) => listClientMessages(client, msgPorts, input),
      sendClientMessage: (input) => sendClientMessage(fixture.runtime, msgPorts, input),
    };
    deps = {
      pool: fixture.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'test' }),
      clientMessages,
    };
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('enforces 404/403/428/412 and group visibility/manage_allowed rules on client HTTP boundary', async () => {
    const ownerPhone = '+79994445501';
    const memberPhone = '+79994445502';
    const strangerPhone = '+79994445503';

    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const member = await seedBoundAccount(fixture, ring, keySlots, memberPhone, { withProof: false });
    const stranger = await seedBoundAccount(fixture, ring, keySlots, strangerPhone);

    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) {
      throw new Error('Unexpected replay');
    }
    const now = new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: {
        context: member.context,
        proof: makeProof(member.context, memberPhone, {
          issuedAt: now,
          receivedAt: new Date(now.getTime() + 100),
        }),
      },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);

    // Stranger cannot see or write -> 404 NOT_FOUND (even with owner's handle)
    const ownerHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    const ownerHandle = must(
      (ownerHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'ownerHandle',
    ).requestHandle;

    const strangerGet = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerHandle)}/messages`,
      context: stranger.context,
    });
    expect(strangerGet.status).toBe(404);

    const strangerPost = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerHandle)}/messages`,
      context: stranger.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': '"p07-0"' },
      body: { text: 'Stranger attempt' },
    });
    expect(strangerPost.status).toBe(404);

    const strangerExtraField = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerHandle)}/messages`,
      context: stranger.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': '"p07-0"' },
      body: { text: 'Stranger attempt', extra: 1 },
    });
    expect(strangerExtraField.status).toBe(404);

    const strangerMalformedJson = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerHandle)}/messages`,
      context: stranger.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': '"p07-0"' },
      body: Buffer.from('{bad'),
    });
    expect(strangerMalformedJson.status).toBe(404);

    // Owner sets messagesVisible=false, manageAllowed=false -> member gets 404 (NEVER 403!)
    const vis0 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/visibility-settings', context: owner.context });
    const putHidden = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(vis0.headers['etag'], 'vis0.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: false, notifyOthers: false },
    });
    expect(putHidden.status).toBe(200);

    const memberHist1 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandle1 = must(
      (memberHist1.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandle1',
    ).requestHandle;
    const memberCard1 = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandle1)}`,
      context: member.context,
    });
    expect(memberCard1.status).toBe(200);
    const etagHidden = must(memberCard1.headers['etag'], 'etagHidden');

    expect(
      (await callClientHttp(deps, {
        method: 'GET',
        url: `/api/v1/client/requests/${encodeURIComponent(memberHandle1)}/messages`,
        context: member.context,
      })).status,
    ).toBe(404);

    expect(
      (await callClientHttp(deps, {
        method: 'POST',
        url: `/api/v1/client/requests/${encodeURIComponent(memberHandle1)}/messages`,
        context: member.context,
        headers: { 'idempotency-key': randomUUID(), 'if-match': etagHidden },
        body: { text: 'Hidden messages attempt' },
      })).status,
    ).toBe(404);

    // Owner sets messagesVisible=true, manageAllowed=false -> read works without If-Match, write returns 403 FORBIDDEN, stale handle returns 404
    const putReadOnly = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(putHidden.headers['etag'], 'putHidden.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: true, manageAllowed: false, notifyOthers: false },
    });
    expect(putReadOnly.status).toBe(200);

    const memberHistRo = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandleRo = must(
      (memberHistRo.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandleRo',
    ).requestHandle;

    const memberGetRo = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleRo)}/messages`,
      context: member.context,
    });
    expect(memberGetRo.status).toBe(200);
    expect((memberGetRo.body as { data: RequestMessage[] }).data).toEqual([]);

    const memberCardRo = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleRo)}`,
      context: member.context,
    });
    const etagRo = must(memberCardRo.headers['etag'], 'etagRo');

    const memberPostRo = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleRo)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagRo },
      body: { text: 'Read-only member write attempt' },
    });
    expect(memberPostRo.status).toBe(403);

    // Stale requestHandle even when messagesVisible=true and manageAllowed=false -> 404 NOT_FOUND (never 403)
    const stalePostRo = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandle1)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagRo },
      body: { text: 'Stale handle write attempt' },
    });
    expect(stalePostRo.status).toBe(404);

    // Owner sets messagesVisible=true, manageAllowed=true -> member can write, missing If-Match -> 428, stale If-Match -> 412
    const putManage = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(putReadOnly.headers['etag'], 'putReadOnly.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: true, manageAllowed: true, notifyOthers: false },
    });
    expect(putManage.status).toBe(200);

    const memberHistManage = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandleManage = must(
      (memberHistManage.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandleManage',
    ).requestHandle;

    const missingIfMatch = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID() },
      body: { text: 'Missing If-Match' },
    });
    expect(missingIfMatch.status).toBe(428);

    const staleIfMatch = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagRo },
      body: { text: 'Stale If-Match' },
    });
    expect(staleIfMatch.status).toBe(412);

    const memberCardManage = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}`,
      context: member.context,
    });
    const etagManage = must(memberCardManage.headers['etag'], 'etagManage');

    const memberExtraMessages = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagManage },
      body: { text: 'Valid text', extra: 1 },
    });
    expect(memberExtraMessages.status).toBe(400);

    const memberExtraCommand = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}/commands/SendClientMessage`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagManage },
      body: { text: 'Valid text', extra: 1 },
    });
    expect(memberExtraCommand.status).toBe(400);

    const memberWriteOk = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(memberHandleManage)}/messages`,
      context: member.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': etagManage },
      body: { text: 'Group member message' },
    });
    expect(memberWriteOk.status).toBe(201);
  });

  it('D97: staff with requests.read in request city can write, foreign city gets NOT_FOUND (404)', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79994445504');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79994445504');
    const requestId = submitted.receipt.requestId;

    const allowedStaffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([fixture.cityId])),
      audit,
    };
    const foreignStaffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([randomUUID()])),
      audit,
    };

    const ok = await sendStaffMessage(fixture.runtime, allowedStaffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: 'Staff with requests.read in city',
      visibility: 'CLIENT',
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(ok.replayed).toBe(false);

    await expect(
      sendStaffMessage(fixture.runtime, foreignStaffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: 'Foreign city staff',
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      fixture.asRuntime((client) =>
        listStaffMessages(client, foreignStaffPorts, {
          staffId: fixture.staffId,
          requestId,
        }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(RequestFailure).toBeDefined();
  });

  it('[MUST-09] & [SHOULD-03] SendClientMessage/SendStaffMessage enforce 404/403/428 before 400 on invalid inputs, and readClientCard omits SendClientMessage when messages_visible=false and manage_allowed=true', async () => {
    const ownerPhone = '+79994445505';
    const memberPhone = '+79994445506';
    const strangerPhone = '+79994445507';

    const owner = await seedBoundAccount(fixture, ring, keySlots, ownerPhone);
    const member = await seedBoundAccount(fixture, ring, keySlots, memberPhone, { withProof: false });
    const stranger = await seedBoundAccount(fixture, ring, keySlots, strangerPhone);

    const invPorts = {
      ring,
      keySlots,
      gate,
      audit,
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };
    const inv = await inviteToGroup(fixture.runtime, invPorts, {
      context: owner.context,
      destinationKind: 'NEW_GROUP',
      targetNumber: memberPhone,
      idempotencyKey: randomUUID(),
    });
    if (inv.replayed) {
      throw new Error('Unexpected replay');
    }
    const now = new Date();
    await acceptInvitation(fixture.runtime, invPorts, {
      claim: {
        context: member.context,
        proof: makeProof(member.context, memberPhone, {
          issuedAt: now,
          receivedAt: new Date(now.getTime() + 100),
        }),
      },
      token: inv.linkToken,
      ifMatch: '0',
      idempotencyKey: randomUUID(),
    });

    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, owner.context, ownerPhone);
    const requestId = submitted.receipt.requestId;
    const msgPorts = { ring, environment: 'SYNTHETIC', gate, audit };

    const ownerHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    const ownerHandle = must(
      (ownerHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'ownerHandle',
    ).requestHandle;

    // 1. Foreign request + invalid text & idempotencyKey -> 404 NOT_FOUND (never 400)
    await expect(
      sendClientMessage(fixture.runtime, msgPorts, {
        context: stranger.context,
        requestHandle: ownerHandle,
        ifMatch: '"p07-0"',
        text: '',
        idempotencyKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 2. Hidden request (messagesVisible=false, manageAllowed=true) -> readClientCard omits SendClientMessage, SendClientMessage returns 404 before 400
    const vis0 = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/visibility-settings', context: owner.context });
    const putHiddenManage = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(vis0.headers['etag'], 'vis0.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: false, manageAllowed: true, notifyOthers: false },
    });
    expect(putHiddenManage.status).toBe(200);

    const memberHistHidden = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandleHidden = must(
      (memberHistHidden.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandleHidden',
    ).requestHandle;

    const cardHidden = await fixture.asRuntime((client) =>
      readClientCard(
        client,
        {
          ring,
          keySlots,
          environment: 'SYNTHETIC',
          gate,
          audit,
          clientMessages: {
            listVisibleMessages: (c, input) => listClientMessages(c, msgPorts, input),
          },
        },
        { context: member.context, requestHandle: memberHandleHidden },
      ),
    );
    expect(cardHidden.projection.messages).toBeNull();
    expect(cardHidden.projection.allowedCommands).not.toContain('SendClientMessage');

    await expect(
      sendClientMessage(fixture.runtime, msgPorts, {
        context: member.context,
        requestHandle: memberHandleHidden,
        ifMatch: cardHidden.etag,
        text: '',
        idempotencyKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 3. messagesVisible=true, manageAllowed=false -> 403 FORBIDDEN before 400
    const putReadOnly = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(putHiddenManage.headers['etag'], 'putHiddenManage.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: true, manageAllowed: false, notifyOthers: false },
    });
    expect(putReadOnly.status).toBe(200);

    const memberHistRo = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandleRo = must(
      (memberHistRo.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandleRo',
    ).requestHandle;

    await expect(
      sendClientMessage(fixture.runtime, msgPorts, {
        context: member.context,
        requestHandle: memberHandleRo,
        ifMatch: '"p07-0"',
        text: '',
        idempotencyKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // 4. messagesVisible=true, manageAllowed=true, missing If-Match -> 428 PRECONDITION_REQUIRED before 400
    const putManage = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(putReadOnly.headers['etag'], 'putReadOnly.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: true, manageAllowed: true, notifyOthers: false },
    });
    expect(putManage.status).toBe(200);

    const memberHistManage = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: member.context });
    const memberHandleManage = must(
      (memberHistManage.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'memberHandleManage',
    ).requestHandle;

    await expect(
      sendClientMessage(fixture.runtime, msgPorts, {
        context: member.context,
        requestHandle: memberHandleManage,
        ifMatch: undefined,
        text: '',
        idempotencyKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_REQUIRED' });

    // 5. SendStaffMessage on foreign city with invalid text & idempotencyKey -> 404 NOT_FOUND before 400
    const foreignStaffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([randomUUID()])),
      audit,
    };
    await expect(
      sendStaffMessage(fixture.runtime, foreignStaffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: '',
        visibility: 'CLIENT',
        expectedVersion: 0,
        idempotencyKey: 'bad',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 6. [SHOULD-R2-04a] CANCELLED/CLOSED request still keeps SendClientMessage in allowedCommands when messagesVisible=true
    const visCur = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/visibility-settings', context: owner.context });
    const putVisible = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: owner.context,
      headers: { 'idempotency-key': randomUUID(), 'if-match': must(visCur.headers['etag'], 'visCur.etag') },
      body: { addressVisible: false, contactsVisible: false, filesVisible: false, messagesVisible: true, manageAllowed: true, notifyOthers: false },
    });
    expect(putVisible.status).toBe(200);

    await fixture.asRuntime(async (client) => {
      const cur = await requestRow(client, requestId, true);
      if (!cur) { throw new Error('Missing request'); }
      const cancelled = await updateRequestRow(client, cur, 'CANCELLED', cur.type, {
        contact: cur.current_contact_revision_id,
        address: cur.current_address_revision_id,
        appliance: cur.current_appliance_revision_id,
        preference: cur.current_preference_revision_id,
        assessment: cur.current_assessment_id,
      });
      await writeEffect(
        client,
        ring,
        cancelled,
        { actor: { kind: 'STAFF', id: fixture.staffId }, command: 'CancelRequest', key: randomUUID(), target: requestId, match: String(cur.row_version), body: {} },
        randomUUID(),
        randomUUID(),
      );
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });
    const freshOwnerHist = await callClientHttp(deps, { method: 'GET', url: '/api/v1/client/history', context: owner.context });
    const freshOwnerHandle = must(
      (freshOwnerHist.body as { data: GroupHistoryPage }).data.items.find((i) => i.publicNumber === submitted.receipt.publicNumber),
      'freshOwnerHandle',
    ).requestHandle;
    const cardClosed = await fixture.asRuntime((client) =>
      readClientCard(
        client,
        {
          ring,
          keySlots,
          environment: 'SYNTHETIC',
          gate,
          audit,
          clientMessages: {
            listVisibleMessages: () => Promise.resolve([]),
          },
        },
        { context: owner.context, requestHandle: freshOwnerHandle },
      ),
    );
    expect(cardClosed.projection.allowedCommands).toContain('SendClientMessage');
  });
});
