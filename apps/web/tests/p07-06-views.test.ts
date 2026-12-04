/**
 * P07-06b / P07-06c · Web client & view tests (MUST-05, SHOULD-08):
 * - Client portal fetchers & decoders (`app/client/client.ts`)
 * - CRM request card / messages (`app/crm/requests/client.ts`)
 * - CRM preliminary & phone intake (`app/crm/preliminary/client.ts`)
 * - CRM contact tasks (`app/crm/contact-tasks/client.ts`)
 * - Component markup (`RequestTable`, `RequestMessages`, `ClientPortalViews`)
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import {
  ackGroupNotice,
  claimFileRead,
  ClientPortalHttpError,
  confirmNumberPrompt,
  createFileIntent,
  decodeClientCardProjection,
  detachFile,
  executeClientCommand,
  getMyGroup,
  getNotificationSettings,
  getVisibilitySettings,
  openIntakeDraft,
  readCallbackContext,
  readClientMessages,
  readCurrentNumberPrompt,
  readFileMetadata,
  readGroupHistory,
  readOpenContactTasks,
  setReserveNotifications,
  streamFileContent,
  updateVisibilitySettings,
} from '../app/client/client';
import ClientPortalViews from '../app/client/client-views';
import {
  readRequestCard,
  RequestCardError,
  sendRequestMessage,
} from '../app/crm/requests/client';
import RequestTable from '../app/crm/requests/table';
import { RequestMessages } from '../app/crm/requests/[id]/request-panels';
import {
  createPhoneIntake,
  PreliminaryError,
  redeemPreliminary,
} from '../app/crm/preliminary/client';
import {
  closeContactTask,
  ContactTasksHttpError,
  listContactTasks,
  readContactTask,
  replyToInquiry,
  returnContactTask,
  revealCallbackNumber,
  takeContactTask,
} from '../app/crm/contact-tasks/client';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REQUEST_ID = uuid(1);
const CITY_ID = uuid(2);
const PRELIM_ID = uuid(3);
const EVIDENCE_ID = uuid(4);
const PHONE_EVIDENCE_ID = uuid(5);
const SOURCE_ENTRY_ID = uuid(6);
const CATEGORY_ID = uuid(7);
const CONTACT_REV_ID = uuid(8);
const INVITATION_ID = uuid(9);
const TASK_ID = uuid(10);
const MESSAGE_ID = uuid(11);
const FILE_ID = uuid(12);
const INTENT_ID = uuid(13);
const DRAFT_ID = uuid(14);
const CLAIM_ID = uuid(15);
const NOTICE_ID = uuid(16);
const PROMPT_ID = uuid(17);
const DOC_VERSION_ID = uuid(18);
const STAFF_ID = uuid(19);
const CONNECTION_ID = uuid(20);
const IDENTITY_ID = uuid(21);

const CSRF = 'c'.repeat(43);
const ETAG = `"p05-r1-${'a'.repeat(64)}"`;
const TS = '2026-12-04T10:00:00.123456Z';
const TS_MS = '2026-12-04T10:00:00.000Z';

const signal = () => new AbortController().signal;
const jsonReply = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json({ data }, { status, headers });

function stubFetch(...responses: Response[]) {
  const fn = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) {
    fn.mockResolvedValueOnce(response);
  }
  vi.stubGlobal('fetch', fn);
  return fn;
}

function readSentJson(call: readonly [unknown, (RequestInit | undefined)?] | undefined): unknown {
  const body = call?.[1]?.body;
  if (typeof body !== 'string') {
    throw new Error('Expected string JSON request body');
  }
  return JSON.parse(body) as unknown;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const sampleProof: P07ChannelProof = {
  provider: 'TG',
  connectionId: CONNECTION_ID,
  subject: '123456789',
  method: 'TG_CONTACT_REQUEST',
  number: '+79991112233',
  payloadSha256: 'a'.repeat(64),
  issuedAt: '2026-12-04T09:59:00.000Z',
  admission: {
    receivedAt: '2026-12-04T09:59:01.000Z',
    validUntil: '2026-12-04T10:09:00.000Z',
    fresh: true,
  },
  senderLink: {
    kind: 'TG_USER_ID_MATCH',
    contactUserId: '123456789',
    fromId: '123456789',
  },
};

describe('app/client/client.ts', () => {
  it('readClientMessages unwraps array and enforces closed 5-key contract', async () => {
    const msg = {
      id: MESSAGE_ID,
      authorKind: 'STAFF',
      requestVersion: 2,
      createdAt: TS_MS,
      body: 'Здравствуйте',
    };
    stubFetch(
      jsonReply([msg]),
      jsonReply({ items: [msg] }),
      jsonReply([{ ...msg, authorStaffId: STAFF_ID }]),
      jsonReply([{ ...msg, requestVersion: 0 }]),
    );

    await expect(readClientMessages('h-1', signal())).resolves.toEqual([msg]);
    await expect(readClientMessages('h-1', signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readClientMessages('h-1', signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readClientMessages('h-1', signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
  });

  it('openIntakeDraft sends proof and Idempotency-Key', async () => {
    const draftResult = { draftId: DRAFT_ID, expiresAt: TS, bindingVersion: 1, replayed: false };
    const fetch = stubFetch(jsonReply(draftResult, 201));

    const res = await openIntakeDraft(
      { proof: sampleProof, documentVersionId: DOC_VERSION_ID, evidenceRef: EVIDENCE_ID },
      'idem-draft-1',
      signal(),
    );
    expect(res).toEqual(draftResult);
    const call = fetch.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/client/intake-drafts');
    const headers = new Headers(call?.[1]?.headers);
    expect(headers.get('idempotency-key')).toBe('idem-draft-1');
    expect(readSentJson(call)).toEqual({
      proof: sampleProof,
      documentVersionId: DOC_VERSION_ID,
      evidenceRef: EVIDENCE_ID,
    });
  });

  it('drives 04c file lifecycle: createFileIntent, readFileMetadata, claimFileRead, streamFileContent, detachFile', async () => {
    const intent = { intentId: INTENT_ID, state: 'REGISTERED', expiresAt: TS, fileId: null, replayed: false };
    const metadata = { id: FILE_ID, mime: 'image/png', bytes: 4 };
    const claim = {
      claimId: CLAIM_ID,
      claimSecret: 's'.repeat(32),
      issueGeneration: 1,
      expiresAt: TS,
      mime: 'image/png',
      bytes: 4,
    };
    const rawBytes = new Uint8Array([1, 2, 3, 4]);
    const detachResult = { detached: true, fileId: FILE_ID, replayed: false };

    const fetch = stubFetch(
      jsonReply(intent, 201),
      jsonReply(metadata),
      jsonReply(claim),
      new Response(rawBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
      jsonReply(detachResult),
    );

    expect(await createFileIntent({ draftId: DRAFT_ID, declaredMime: 'image/png', declaredBytes: 4 }, 'k1', signal())).toEqual(intent);
    expect(await readFileMetadata('h-1', FILE_ID, signal())).toEqual(metadata);
    expect(await claimFileRead('h-1', FILE_ID, signal())).toEqual(claim);

    const streamed = await streamFileContent('h-1', FILE_ID, CLAIM_ID, claim.claimSecret, signal());
    expect(streamed.mime).toBe('image/png');
    expect(Array.from(streamed.bytes)).toEqual([1, 2, 3, 4]);
    const streamHeaders = new Headers(fetch.mock.calls[3]?.[1]?.headers);
    expect(streamHeaders.get('x-file-claim-secret')).toBe(claim.claimSecret);

    expect(await detachFile('h-1', FILE_ID, '"v1"', 'k2', signal())).toEqual(detachResult);
    const detachCall = fetch.mock.calls[4];
    expect(readSentJson(detachCall)).toEqual({ confirm: true });
    expect(new Headers(detachCall?.[1]?.headers).get('if-match')).toBe('"v1"');
  });

  it('confirmNumberPrompt, getMyGroup, ackGroupNotice, executeClientCommand, and maps 409 CHANNEL_NOT_READY', async () => {
    const groupPayload = {
      groupId: uuid(30),
      compositionVersion: '1',
      stateVersion: 2,
      members: [{ targetIdentityId: IDENTITY_ID, maskedNumber: '+7999****33', joinedAt: TS_MS }],
      pendingInvitations: [],
      allowedCommands: ['InviteToGroup'],
      manageAllowed: true,
      notices: [{ noticeId: NOTICE_ID, kind: 'MEMBER_REMOVED', state: 'UNREAD', createdAt: TS_MS }],
    };
    const fetch = stubFetch(
      jsonReply({ promptId: PROMPT_ID, state: 'CONFIRMED', replayed: false }),
      jsonReply(groupPayload),
      jsonReply({ acknowledged: true }),
      jsonReply({ applied: true }),
      new Response(JSON.stringify({ code: 'CHANNEL_NOT_READY', detail: 'Канал на обслуживании.' }), {
        status: 409,
        headers: { 'content-type': 'application/problem+json' },
      }),
    );

    await confirmNumberPrompt(PROMPT_ID, sampleProof, 'k-prompt', signal());
    expect(readSentJson(fetch.mock.calls[0])).toEqual({ proof: sampleProof });

    const group = await getMyGroup(signal());
    expect(group.notices).toEqual([{ noticeId: NOTICE_ID, kind: 'MEMBER_REMOVED', state: 'UNREAD', createdAt: TS_MS }]);
    await expect(ackGroupNotice(NOTICE_ID, signal())).resolves.toEqual({ acknowledged: true });
    await executeClientCommand('h-1', 'SendClientMessage', { text: 'Hi' }, '"v1"', 'k-cmd', signal());

    const err: unknown = await executeClientCommand('h-1', 'CancelRequest', {}, '"v1"', 'k-err', signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClientPortalHttpError);
    expect(err).toMatchObject({ status: 409, code: 'CHANNEL_NOT_READY', message: 'Канал на обслуживании.' });
  });

  it('enforces closed-key decoders and rejects unexpected or forbidden internal fields across history, D80, E3, and E4 settings', async () => {
    const historyItem = {
      requestHandle: 'h-1',
      publicNumber: '1001',
      clientStatus: 'ACCEPTED',
      createdAt: TS,
      isOwnRequest: true,
    };
    const promptPayload = {
      prompt: {
        promptId: PROMPT_ID,
        state: 'OPEN',
        isDue: true,
        maskedNumber: '****33',
      },
    };
    const openTaskItem = {
      taskId: TASK_ID,
      kind: 'CALLBACK',
      state: 'OPEN',
      requestHandle: null,
      createdAt: TS_MS,
    };
    const callbackCtx = {
      numberPeriodId: uuid(31),
      maskedNumber: '****33',
      numberCurrent: true,
      citySelectionRequired: false,
      cities: [{ cityId: CITY_ID, name: 'Москва' }],
    };
    const visSettings = {
      addressVisible: true,
      contactsVisible: false,
      filesVisible: false,
      messagesVisible: true,
      manageAllowed: true,
      notifyOthers: false,
      version: 2,
    };
    const notifSettings = {
      reserveOptIn: true,
      available: true,
      effective: true,
      version: 1,
    };

    stubFetch(
      // readGroupHistory: valid (with nextCursor), valid (null), extra page key, forbidden item field, bad clientStatus
      jsonReply({ items: [historyItem], nextCursor: 'cursor-2' }),
      jsonReply({ items: [], nextCursor: null }),
      jsonReply({ items: [historyItem], nextCursor: null, hasMore: false }),
      jsonReply({ items: [{ ...historyItem, requestId: REQUEST_ID }], nextCursor: null }),
      jsonReply({ items: [{ ...historyItem, clientStatus: 'NEW' }], nextCursor: null }),
      // readCurrentNumberPrompt: valid null, valid prompt, extra key, forbidden identityId, bad state
      jsonReply({ prompt: null }),
      jsonReply(promptPayload),
      jsonReply({ ...promptPayload, extra: 1 }),
      jsonReply({ prompt: { ...promptPayload.prompt, identityId: IDENTITY_ID } }),
      jsonReply({ prompt: { ...promptPayload.prompt, state: 'STALE' } }),
      // readOpenContactTasks: valid, extra wrapper key, forbidden requestId on item, invalid state
      jsonReply({ items: [openTaskItem] }),
      jsonReply({ items: [openTaskItem], extra: true }),
      jsonReply({ items: [{ ...openTaskItem, requestId: REQUEST_ID }] }),
      jsonReply({ items: [{ ...openTaskItem, state: 'CLOSED' }] }),
      // readCallbackContext: valid, extra key, forbidden endpointId, extra key on city item
      jsonReply(callbackCtx),
      jsonReply({ ...callbackCtx, extra: 1 }),
      jsonReply({ ...callbackCtx, endpointId: uuid(32) }),
      jsonReply({ ...callbackCtx, cities: [{ cityId: CITY_ID, name: 'Москва', internalStatus: 'ACTIVE' }] }),
      // getVisibilitySettings & updateVisibilitySettings: valid, nested wrapper rejected, forbidden identityId, negative version
      jsonReply(visSettings, 200, { ETag: '"p07s-etag-1"' }),
      jsonReply(visSettings, 200, { ETag: '"p07s-etag-2"' }),
      jsonReply({ settings: visSettings, version: 2 }),
      jsonReply({ ...visSettings, identityId: IDENTITY_ID }),
      jsonReply({ ...visSettings, version: -1 }),
      // getNotificationSettings & setReserveNotifications: valid, legacy enabled key rejected, forbidden digest, non-bool available
      jsonReply(notifSettings),
      jsonReply({ ...notifSettings, reserveOptIn: false, effective: false, version: 2 }),
      jsonReply({ enabled: true, version: 1 }),
      jsonReply({ ...notifSettings, digest: 'abc' }),
      jsonReply({ ...notifSettings, available: 'yes' }),
    );

    await expect(readGroupHistory(null, signal())).resolves.toEqual({
      items: [historyItem],
      nextCursor: 'cursor-2',
      hasMore: true,
    });
    await expect(readGroupHistory('cursor-2', signal())).resolves.toEqual({
      items: [],
      nextCursor: null,
      hasMore: false,
    });
    await expect(readGroupHistory(null, signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readGroupHistory(null, signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readGroupHistory(null, signal())).rejects.toBeInstanceOf(ClientPortalHttpError);

    await expect(readCurrentNumberPrompt(signal())).resolves.toEqual({ prompt: null });
    await expect(readCurrentNumberPrompt(signal())).resolves.toEqual(promptPayload);
    await expect(readCurrentNumberPrompt(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readCurrentNumberPrompt(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readCurrentNumberPrompt(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);

    await expect(readOpenContactTasks(signal())).resolves.toEqual({ items: [openTaskItem] });
    await expect(readOpenContactTasks(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readOpenContactTasks(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readOpenContactTasks(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);

    await expect(readCallbackContext(signal())).resolves.toEqual(callbackCtx);
    await expect(readCallbackContext(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readCallbackContext(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(readCallbackContext(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);

    const visPayload = {
      addressVisible: visSettings.addressVisible,
      contactsVisible: visSettings.contactsVisible,
      filesVisible: visSettings.filesVisible,
      messagesVisible: visSettings.messagesVisible,
      manageAllowed: visSettings.manageAllowed,
      notifyOthers: visSettings.notifyOthers,
    };
    await expect(getVisibilitySettings(signal())).resolves.toEqual({
      settings: visPayload,
      version: 2,
      etag: '"p07s-etag-1"',
    });
    await expect(updateVisibilitySettings(visPayload, '"p07s-etag-1"', signal())).resolves.toEqual({
      settings: visPayload,
      version: 2,
      etag: '"p07s-etag-2"',
    });
    await expect(getVisibilitySettings(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(getVisibilitySettings(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(updateVisibilitySettings(visPayload, '"p07s-etag-2"', signal())).rejects.toBeInstanceOf(ClientPortalHttpError);

    await expect(getNotificationSettings(signal())).resolves.toEqual({ enabled: true, version: 1 });
    await expect(setReserveNotifications(false, 1, signal())).resolves.toEqual({ enabled: false, version: 2 });
    await expect(getNotificationSettings(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(getNotificationSettings(signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
    await expect(setReserveNotifications(true, 1, signal())).rejects.toBeInstanceOf(ClientPortalHttpError);
  });

  it('decodeClientCardProjection enforces recursive closed-key decoding and rejects unexpected or forbidden nested keys (SHOULD-04)', () => {
    const validCard = {
      requestHandle: 'h-1',
      publicNumber: '1001',
      clientStatus: 'ACCEPTED',
      createdAt: TS_MS,
      updatedAt: TS_MS,
      type: 'REPAIR',
      facts: { urgency: null, coverage: 'IN_ZONE' },
      equipment: { type: 'Холодильник', model: 'Bosch' },
      problemDescription: 'Не морозит',
      desiredTime: {
        windows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
        urgency: null,
      },
      channel: 'TG',
      address: { city: 'Москва', district: 'Центральный', line: 'ул. Ленина, 10' },
      contact: { name: 'Иван', phone: '+79991112233' },
      files: [{ id: FILE_ID, mime: 'image/png', bytes: 128 }],
      messages: [{ id: MESSAGE_ID, createdAt: TS_MS, body: 'Здравствуйте' }],
      timeline: [{ version: 1, command: 'CreateRepair', actorKind: 'C', actorChannel: 'TG', createdAt: TS_MS }],
      allowedCommands: ['SendClientMessage'],
      compositionVersion: 'comp-v1',
      visibilityVersion: 'vis-v1',
    };

    expect(decodeClientCardProjection(validCard, ETAG)).toEqual({ ...validCard, etag: ETAG });

    // Reject unexpected / forbidden keys inside contact, files[0], messages[0], timeline[0] (and nested metadata).
    const invalidPayloads: unknown[] = [
      { ...validCard, contact: { ...validCard.contact, identityId: IDENTITY_ID } },
      { ...validCard, contact: { ...validCard.contact, extra: true } },
      { ...validCard, files: [{ ...validCard.files[0], requestId: REQUEST_ID }] },
      { ...validCard, files: [{ ...validCard.files[0], storageKey: 'leak' }] },
      { ...validCard, messages: [{ ...validCard.messages[0], authorStaffId: STAFF_ID }] },
      { ...validCard, messages: [{ ...validCard.messages[0], identityId: IDENTITY_ID }] },
      { ...validCard, timeline: [{ ...validCard.timeline[0], endpointId: uuid(33) }] },
      { ...validCard, timeline: [{ ...validCard.timeline[0], actorStaffId: STAFF_ID }] },
      { ...validCard, facts: { ...validCard.facts, internalStatus: 'NEW' } },
      { ...validCard, equipment: { ...validCard.equipment, extra: 1 } },
      { ...validCard, desiredTime: { ...validCard.desiredTime, windows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z', extra: 1 }] } },
      { ...validCard, address: { ...validCard.address, notes: 'secret note' } },
    ];
    for (const payload of invalidPayloads) {
      expect(() => decodeClientCardProjection(payload, ETAG)).toThrow(ClientPortalHttpError);
    }
  });
});

describe('app/crm/requests/client.ts & table.tsx & request-panels.tsx', () => {
  const baseCard = {
    id: REQUEST_ID,
    publicNumber: '1001',
    type: 'REPAIR',
    status: 'NEW',
    version: 3,
    createdAt: TS,
    contactMode: 'PHONE',
    provider: 'TG',
    facts: { source: 'Telegram', category: 'Холодильники', district: 'Центральный', urgency: 'URGENT', coverage: 'IN_ZONE' },
    canStartReview: false,
    unavailable: {
      appointments: 'not_ready',
      quotes: 'not_ready',
      reports: 'not_ready',
      payments: 'not_ready',
      messages: 'available',
      attachments: 'not_ready',
      comments: 'available',
      contactDetails: 'available',
    },
    channel: {
      provider: 'TG',
      proofMethod: 'TG_CONTACT_REQUEST',
      proofAt: TS,
      bindingState: 'ACTIVE',
      consentState: 'GIVEN',
    },
    callPolicy: 'UNSPECIFIED',
    contactRevisionId: CONTACT_REV_ID,
    phoneLink: { activeInvitationId: INVITATION_ID, contactAttestation: 'MANAGER_CONFIRMED_CALLBACK' },
  };

  it('readRequestCard decodes p07-v1 fields and rejects extra branch field', async () => {
    stubFetch(
      jsonReply(baseCard, 200, { 'x-command-etag': ETAG, 'x-staff-csrf': CSRF }),
      jsonReply({ ...baseCard, branch: 'PHONE' }, 200, { 'x-command-etag': ETAG, 'x-staff-csrf': CSRF }),
    );

    const card = await readRequestCard(REQUEST_ID, signal());
    expect(card.kind).toBe('full');
    if (card.kind !== 'full') { throw new Error('Expected full card'); }
    expect(card.messagesAvailable).toBe(true);
    expect(card.staffCsrf).toBe(CSRF);
    expect(card.channel).toEqual(baseCard.channel);
    expect(card.callPolicy).toBe('UNSPECIFIED');
    expect(card.contactRevisionId).toBe(CONTACT_REV_ID);
    expect(card.phoneLink).toEqual(baseCard.phoneLink);

    await expect(readRequestCard(REQUEST_ID, signal())).rejects.toBeInstanceOf(RequestCardError);
  });

  it('sendRequestMessage sends "v<version>" If-Match and never sends outgoing X-Staff-CSRF', async () => {
    const receipt = { messageId: MESSAGE_ID, replayed: false, requestVersion: 3 };
    const fetch = stubFetch(jsonReply(receipt));

    await expect(
      sendRequestMessage(REQUEST_ID, { etag: '"v3"', csrf: CSRF }, 'idem-msg-1', { text: 'Ответ', visibility: 'CLIENT' }, signal()),
    ).resolves.toEqual(receipt);
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('if-match')).toBe('"v3"');
    expect(headers.get('x-csrf-token')).toBe(CSRF);
    expect(headers.get('x-auth-request')).toBe('1');
    expect(headers.get('idempotency-key')).toBe('idem-msg-1');
    expect(headers.has('x-staff-csrf')).toBe(false);
  });

  it('RequestTable renders Источник column when showSource=true and omits it when showSource=false (SHOULD-08)', () => {
    const items = [
      { id: REQUEST_ID, publicNumber: '1001', type: 'REPAIR' as const, status: 'NEW' as const, version: 1, createdAt: TS, source: { code: 'CHANNEL_TG', provider: 'TG' as const } },
      { id: uuid(41), publicNumber: '1002', type: 'REPAIR' as const, status: 'NEW' as const, version: 1, createdAt: TS, source: { code: 'CHANNEL_VK', provider: 'VK' as const } },
      { id: uuid(42), publicNumber: '1003', type: 'REPAIR' as const, status: 'NEW' as const, version: 1, createdAt: TS, source: { code: 'CHANNEL_MAX', provider: 'MAX' as const } },
    ];

    const withSource = renderToStaticMarkup(createElement(RequestTable, { items, showSource: true }));
    expect(withSource).toContain('<th scope="col">Источник</th>');
    expect(withSource).toContain('CHANNEL_TG (Telegram)');
    expect(withSource).toContain('CHANNEL_VK (ВКонтакте)');
    expect(withSource).toContain('CHANNEL_MAX (MAX)');

    const withoutSource = renderToStaticMarkup(createElement(RequestTable, { items, showSource: false }));
    expect(withoutSource).not.toContain('Источник');
  });

  it('RequestMessages and ClientPortalViews render cleanly without raw <pre> JSON dumps', () => {
    const msgsHtml = renderToStaticMarkup(
      createElement(RequestMessages, { id: REQUEST_ID, proof: { etag: '"v3"', csrf: CSRF }, refreshCard: () => undefined }),
    );
    expect(msgsHtml).toContain('Переписка по заявке');
    expect(msgsHtml).toContain('Отправить сообщение');

    const clientHtml = renderToStaticMarkup(createElement(ClientPortalViews));
    expect(clientHtml).toContain('Личный кабинет клиента');
    expect(clientHtml).not.toContain('<pre');
  });
});

describe('app/crm/preliminary/client.ts', () => {
  const receipt = {
    requestId: REQUEST_ID,
    publicNumber: '1001',
    status: 'NEW',
    version: 1,
    commandEtag: ETAG,
    contactRevisionId: CONTACT_REV_ID,
    replayed: false,
  };

  it('redeemPreliminary enforces UUIDs, sends phonePermission=true, and omits outgoing X-Staff-CSRF', async () => {
    await expect(
      redeemPreliminary(
        PRELIM_ID,
        { version: 1, csrf: CSRF, key: 'k-1' },
        {
          cityId: CITY_ID,
          code: '123456',
          evidenceId: 'bad-uuid',
          contact: { mode: 'PHONE', name: 'Иван', phone: '+79991112233', phonePermission: true, phoneEvidenceId: PHONE_EVIDENCE_ID },
        },
        signal(),
      ),
    ).rejects.toBeInstanceOf(PreliminaryError);

    await expect(
      redeemPreliminary(
        PRELIM_ID,
        { version: 1, csrf: CSRF, key: 'k-1' },
        {
          cityId: CITY_ID,
          code: '123456',
          evidenceId: EVIDENCE_ID,
          contact: { mode: 'PHONE', name: 'Иван', phone: '+79991112233', phonePermission: true, phoneEvidenceId: 'not-uuid' },
        },
        signal(),
      ),
    ).rejects.toBeInstanceOf(PreliminaryError);

    const fetch = stubFetch(jsonReply(receipt));
    await expect(
      redeemPreliminary(
        PRELIM_ID,
        { version: 1, csrf: CSRF, key: 'k-2' },
        {
          cityId: CITY_ID,
          code: '123456',
          evidenceId: EVIDENCE_ID,
          contact: { mode: 'PHONE', name: 'Иван', phone: '+79991112233', phonePermission: true, phoneEvidenceId: PHONE_EVIDENCE_ID },
        },
        signal(),
      ),
    ).resolves.toEqual(receipt);

    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('if-match')).toBe('"v1"');
    expect(headers.get('x-csrf-token')).toBe(CSRF);
    expect(headers.has('x-staff-csrf')).toBe(false);
    expect(readSentJson(fetch.mock.calls[0])).toMatchObject({
      contact: { mode: 'PHONE', phonePermission: true, phoneEvidenceId: PHONE_EVIDENCE_ID },
    });
  });

  it('createPhoneIntake validates UUIDs, sends structured P05Address/Appliance/Fault, and omits X-Staff-CSRF', async () => {
    const body = {
      cityId: CITY_ID,
      request: {
        type: 'REPAIR' as const,
        sourceEntryId: SOURCE_ENTRY_ID,
        evidenceId: EVIDENCE_ID,
        contact: { mode: 'PHONE' as const, name: 'Мария', phone: '+79992223344', phonePermission: true as const, phoneEvidenceId: PHONE_EVIDENCE_ID },
        address: { street: 'Ленина', building: '10' },
        appliance: { categoryId: CATEGORY_ID, modelText: 'Bosch' },
        fault: { faultIds: [], otherDescription: 'Не морозит' },
      },
    };

    await expect(
      createPhoneIntake(
        { csrf: CSRF, key: 'k-bad' },
        { ...body, request: { ...body.request, evidenceId: 'not-uuid' } },
        signal(),
      ),
    ).rejects.toBeInstanceOf(PreliminaryError);

    const fetch = stubFetch(jsonReply(receipt, 201));
    await expect(createPhoneIntake({ csrf: CSRF, key: 'k-phone' }, body, signal())).resolves.toEqual(receipt);
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-csrf-token')).toBe(CSRF);
    expect(headers.has('x-staff-csrf')).toBe(false);
    expect(readSentJson(fetch.mock.calls[0])).toEqual(body);
  });
});

describe('app/crm/contact-tasks/client.ts', () => {
  const taskWire = {
    id: TASK_ID,
    kind: 'CALLBACK',
    cityId: CITY_ID,
    citySource: 'REQUEST',
    requestId: REQUEST_ID,
    state: 'OPEN',
    assigneeStaffId: null,
    version: 1,
    createdAt: TS_MS,
    closedAt: null,
    callPolicyOverride: false,
  };

  it('enforces closed-key decoding, bounded response rejection, and omits outgoing X-Staff-CSRF', async () => {
    const detailPayload = { task: taskWire, body: null, replies: [], messages: [] };
    const fetch = stubFetch(
      jsonReply({ items: [taskWire] }, 200, { 'x-staff-csrf': CSRF }),
      jsonReply(detailPayload),
      jsonReply({ ...taskWire, state: 'ASSIGNED', assigneeStaffId: STAFF_ID, version: 2 }),
      jsonReply({ ...taskWire, state: 'OPEN', assigneeStaffId: null, version: 3 }),
      jsonReply({ ...taskWire, state: 'CLOSED', assigneeStaffId: STAFF_ID, version: 4, closedAt: TS_MS }),
      jsonReply({ number: '+79991112233', callPolicyOverride: false }),
      jsonReply({ replyId: uuid(50), taskId: TASK_ID, createdAt: TS_MS, replayed: false }),
      jsonReply({ items: [{ ...taskWire, identityId: IDENTITY_ID }] }),
      new Response('{"data":{"items":[]}}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(600 * 1024) },
      }),
    );

    const listed = await listContactTasks(CITY_ID, 'OPEN', signal());
    expect(listed).toEqual({ items: [taskWire], csrf: CSRF });
    expect((await readContactTask(TASK_ID, signal())).task).toEqual(taskWire);
    await takeContactTask(TASK_ID, 1, CSRF, signal());
    await returnContactTask(TASK_ID, 2, CSRF, signal());
    await closeContactTask(TASK_ID, 3, 'REACHED', CSRF, signal());
    await expect(revealCallbackNumber(TASK_ID, signal())).resolves.toEqual({ number: '+79991112233', callPolicyOverride: false });
    await replyToInquiry(TASK_ID, 'Готово', CSRF, 'idem-rep-1', signal());

    for (const call of fetch.mock.calls.slice(0, 7)) {
      expect(new Headers(call[1]?.headers).has('x-staff-csrf')).toBe(false);
    }

    await expect(listContactTasks(CITY_ID, 'OPEN', signal())).rejects.toBeInstanceOf(ContactTasksHttpError);
    await expect(listContactTasks(CITY_ID, 'OPEN', signal())).rejects.toThrow('Invalid response size');
  });

  it('rejects malformed X-Staff-CSRF response header values as null (NIT-03)', async () => {
    stubFetch(
      jsonReply({ items: [taskWire] }, 200, { 'x-staff-csrf': 'invalid-short-csrf' }),
      jsonReply({ items: [taskWire] }, 200, { 'x-staff-csrf': `${'a'.repeat(42)}!` }),
    );

    await expect(listContactTasks(CITY_ID, 'OPEN', signal())).resolves.toEqual({ items: [taskWire], csrf: null });
    await expect(listContactTasks(CITY_ID, 'OPEN', signal())).resolves.toEqual({ items: [taskWire], csrf: null });
  });
});
