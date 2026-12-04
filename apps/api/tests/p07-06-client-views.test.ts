import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ClientProjection, GroupHistoryPage, P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { listClientMessages, sendClientMessage, sendStaffMessage } from '../src/contact-tasks/messages.js';
import { createGeneralInquiry, requestCallback, withdrawContactTask } from '../src/contact-tasks/tasks.js';
import { createClientFilesHttpPort, processAndPublishClientFile } from '../src/files/client-files/index.js';
import type { ClientFilesServicePorts } from '../src/files/client-files/types.js';
import {
  dispatchClientHttpRequest,
  sendClientProblem,
  type ClientHistoryHttpDeps,
  type ClientMessagesHttpPort,
} from '../src/history/http/client-routes.js';
import type { HistoryAuditPort } from '../src/history/access/audit.js';
import { acceptInvitation, inviteToGroup, previewInvitation } from '../src/history/invitations/service.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { confirmNumberPrompt, dismissNumberPrompt, evaluateNumberPrompt } from '../src/notifications/number-prompts.js';
import { getNotificationSettings, setReserveNotifications } from '../src/notifications/settings.js';
import { loadKeyring, type KeyringConfig } from '../src/requests/crypto/keyring.js';
import { actorOf, replaceNumberWithPool } from '../src/requests/identity/api.js';
import { normalizeE164 } from '../src/requests/identity/number.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileSanitizer,
  createTestClientFileStorage,
  createTestRevocationJournal,
  DEFAULT_ACTIVITY_POLICY,
  initReadyGate,
  seedChannelConnection,
} from './p07-04-test-helpers.js';

function must<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return value;
}

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function createKeyring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: secretHex('p07-06c-views-kek') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: secretHex('p07-06c-views-hmac') }],
    numberDigest: [{ keyId: 'num-2026-01', secretHex: secretHex('p07-06c-views-num') }],
    preliminaryCode: [{ keyId: 'code-2026-01', secretHex: secretHex('p07-06c-views-code') }],
    clientHandle: [{ keyId: 'handle-2026-02', secretHex: secretHex('p07-06c-views-handle') }],
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'num-2026-01',
    activePreliminaryCodeKeyId: 'code-2026-01',
    activeClientHandleKeyId: 'handle-2026-02',
  });
}

function makeChannelProof(
  context: P07ChannelContext,
  phone: string,
  options?: { readonly issuedAt?: Date; readonly receivedAt?: Date },
): P07ChannelProof {
  const issuedAt = options?.issuedAt ?? new Date(Date.now() - 1_000);
  const receivedAt = options?.receivedAt ?? new Date();
  const validUntil = new Date(receivedAt.getTime() + 600_000);
  return {
    provider: context.provider,
    connectionId: context.connectionId,
    subject: context.subject,
    method: context.provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
    number: phone,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: issuedAt.toISOString(),
    admission: {
      receivedAt: receivedAt.toISOString(),
      validUntil: validUntil.toISOString(),
      fresh: true,
    },
    senderLink: context.provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: context.subject, fromId: context.subject }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true },
  };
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
): Promise<{ status: number; headers: Record<string, string>; body: unknown; rawBytes: Buffer }> {
  const headersMap = new Map<string, string>();
  const chunks: Buffer[] = [];
  const req = {
    method: reqSpec.method,
    url: reqSpec.url,
    headers: reqSpec.headers ?? {},
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        next: () => {
          if (!sent && reqSpec.body !== undefined) {
            sent = true;
            return Promise.resolve({
              value: Buffer.isBuffer(reqSpec.body)
                ? reqSpec.body
                : Buffer.from(JSON.stringify(reqSpec.body), 'utf8'),
              done: false as const,
            });
          }
          return Promise.resolve({ value: undefined, done: true as const });
        },
      };
    },
  } as unknown as IncomingMessage;

  const resObj = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headersMap.set(name.toLowerCase(), value);
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      resObj.statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headersMap.set(k.toLowerCase(), v);
        }
      }
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) {
        chunks.push(
          Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(typeof chunk === 'string' ? chunk : JSON.stringify(chunk), 'utf8'),
        );
      }
      return this;
    },
  };
  const res = resObj as unknown as ServerResponse;

  try {
    await dispatchClientHttpRequest(
      { ...deps, resolveChannelContext: () => Promise.resolve(reqSpec.context) },
      req,
      res,
    );
  } catch (err) {
    sendClientProblem(res, err);
  }

  const rawBytes = Buffer.concat(chunks);
  const contentType = headersMap.get('content-type') ?? '';
  const isJson = contentType.includes('application/json') || contentType.includes('application/problem+json');
  const parsed = isJson && rawBytes.length > 0 ? (JSON.parse(rawBytes.toString('utf8')) as unknown) : null;
  const unwrapped = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'data' in parsed
    ? (parsed as Record<string, unknown>)['data']
    : parsed;
  return {
    status: resObj.statusCode,
    headers: Object.fromEntries(headersMap.entries()),
    body: unwrapped,
    rawBytes,
  };
}

const CLIENT_CARD_19_KEYS = [
  'requestHandle',
  'publicNumber',
  'clientStatus',
  'createdAt',
  'updatedAt',
  'type',
  'facts',
  'equipment',
  'problemDescription',
  'desiredTime',
  'channel',
  'address',
  'contact',
  'files',
  'messages',
  'timeline',
  'allowedCommands',
  'compositionVersion',
  'visibilityVersion',
].sort();

p07DatabaseIntegration('P07-06c client views on synthetic client-routes transport', () => {
  let db: P07Fixture;
  let gate: RevocationRuntimeGate;
  let cityId: string;
  let categoryId: string;
  let modelId: string;
  let faultId: string;
  let districtId: string;
  let consentVerId: string;
  let tgConnId: string;

  const ring = createKeyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  let audit: HistoryAuditPort;
  const journal = createTestRevocationJournal();
  const activityPolicy = () => DEFAULT_ACTIVITY_POLICY;

  beforeAll(async () => {
    db = await startP07Database();
    gate = await initReadyGate(db);
    audit = createHistoryAudit(db.runtime);
    cityId = db.cityId;
    consentVerId = db.consentDocumentVersionId;

    await db.basis(async (client) => {
      const catId = randomUUID();
      const catVerId = randomUUID();
      const brdId = randomUUID();
      const brdVerId = randomUUID();
      const modId = randomUUID();
      const modVerId = randomUUID();
      const fltId = randomUUID();
      const fltVerId = randomUUID();

      await client.query(
        `INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
        [catId, `cat-${catId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Техника', $3)`,
        [catVerId, catId, db.staffId],
      );
      await client.query(
        `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
        [catId, catVerId],
      );
      categoryId = catId;

      await client.query(
        `INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'BRAND', $2)`,
        [brdId, `brd-${brdId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'TestBrand', $3)`,
        [brdVerId, brdId, db.staffId],
      );
      await client.query(
        `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
        [brdId, brdVerId],
      );

      await client.query(
        `INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id, brand_id) VALUES ($1, 'MODEL', $2, $3, $4)`,
        [modId, `mod-${modId.slice(0, 8)}`, catId, brdId],
      );
      await client.query(
        `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'M-1', $3)`,
        [modVerId, modId, db.staffId],
      );
      await client.query(
        `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
        [modId, modVerId],
      );
      modelId = modId;

      await client.query(
        `INSERT INTO foundation.catalog_directory_entries (id, kind, code, category_id) VALUES ($1, 'FAULT', $2, $3)`,
        [fltId, `flt-${fltId.slice(0, 8)}`, catId],
      );
      await client.query(
        `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'Шум', $3)`,
        [fltVerId, fltId, db.staffId],
      );
      await client.query(
        `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
        [fltId, fltVerId],
      );
      faultId = fltId;

      const distId = randomUUID();
      await client.query(
        `INSERT INTO foundation.administrative_districts (id, city_id, code, name, row_version) VALUES ($1, $2, $3, 'Центральный', 1)`,
        [distId, cityId, `dist-${distId.slice(0, 8)}`],
      );
      districtId = distId;
    });

    tgConnId = await seedChannelConnection(db, 'TG', 'SYNTHETIC');
    await db.migrator.query(
      `INSERT INTO foundation.file_runtime_epochs(singleton, namespace_id, epoch, mode)
       VALUES (true, $1::uuid, 1, 'ACTIVE')
       ON CONFLICT (singleton) DO NOTHING`,
      [randomUUID()],
    );
  }, 120_000);

  afterAll(async () => {
    await db.close();
  });

  function makeDeps(): {
    deps: Omit<ClientHistoryHttpDeps, 'resolveChannelContext'>;
    clientFilesPorts: ClientFilesServicePorts;
  } {
    const taskPorts = {
      pool: db.runtime,
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      staffCapability: { permits: () => Promise.resolve(true) },
    };
    const clientFilesPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit,
      journal,
      activityPolicy,
      storage: createTestClientFileStorage(),
      ledger: createTestClientFileLedger(),
      sanitizer: createTestClientFileSanitizer(),
      quarantineBucket: 'q-bucket',
      sanitizedBucket: 's-bucket',
    };
    const msgPorts = { ring, environment: 'SYNTHETIC', gate, audit };
    const clientMessages: ClientMessagesHttpPort = {
      listVisibleMessages: (client, input) => listClientMessages(client, msgPorts, input),
      listClientMessages: (client, input) => listClientMessages(client, msgPorts, input),
      sendClientMessage: (input) => sendClientMessage(db.runtime, msgPorts, input),
    };
    return {
      clientFilesPorts,
      deps: {
        pool: db.runtime,
        ring,
        keySlots,
        environment: 'SYNTHETIC',
        gate,
        audit,
        journal,
        activityPolicy,
        clientFiles: createClientFilesHttpPort(db.runtime, clientFilesPorts),
        clientMessages,
        clientNotifications: {
          getNotificationSettings: (client, ctx) => getNotificationSettings(client, gate, ctx),
          setReserveNotifications: (input) =>
            setReserveNotifications(db.runtime, { gate, audit }, input),
          confirmNumberPrompt: (input) =>
            confirmNumberPrompt(
              db.runtime,
              {
                ring,
                keySlots,
                environment: 'SYNTHETIC',
                gate,
                activityPolicy,
                revocationJournal: journal,
              },
              input,
            ),
          dismissNumberPrompt: (input) => dismissNumberPrompt(db.runtime, { gate }, input),
        },
        clientContactTasks: {
          createGeneralInquiry: (input) => createGeneralInquiry(db.runtime, taskPorts, input),
          requestCallback: (input) => requestCallback(db.runtime, taskPorts, input),
          withdrawContactTask: (input) => withdrawContactTask(db.runtime, taskPorts, input),
        },
      },
    };
  }

  it('enforces 19-key card, D80 readCurrentNumberPrompt, E3 read routes, E4 settings, 04c files, and manage_allowed=false', async () => {
    const { deps, clientFilesPorts } = makeDeps();
    const ownerCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: tgConnId,
      environment: 'SYNTHETIC',
      subject: `tg-owner-${randomUUID()}`,
    };
    const memberCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: tgConnId,
      environment: 'SYNTHETIC',
      subject: `tg-member-${randomUUID()}`,
    };
    const ownerPhone = normalizeE164('+79001112233');
    const memberPhone = normalizeE164('+79004445566');

    async function submitFor(ctx: P07ChannelContext, phone: string, name: string) {
      const out = await db.asRuntime((client) =>
        applyChannelSubmit(
          client,
          {
            ring,
            keySlots,
            policyId: db.policyId,
            activityPolicy,
            city: () => Promise.resolve({ cityId, cityVersionId: db.cityVersionId, timezone: 'Europe/Moscow' }),
            workflow: () => Promise.resolve('wf-r2-p05-v1'),
            target: () => 'NEW',
            aggregate: async (tx, input) => {
              const cfg = { ring, keySlots, environment: 'SYNTHETIC' };
              await writeContact(tx, cfg, input.row.id, must(input.row.current_contact_revision_id, 'contactRev'), 1, 'MESSENGER', {
                name,
                phone,
              });
              await writeChannelPreference(tx, input.row.id, must(input.row.current_preference_revision_id, 'prefRev'), 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
              await writeAddress(tx, cfg, input.row, must(input.row.current_address_revision_id, 'addrRev'), 1, input.form.address);
              await writeAppliance(tx, cfg, input.row.id, must(input.row.current_appliance_revision_id, 'appRev'), 1, input.form.appliance, input.form.fault);
            },
          },
          {
            channel: ctx,
            proof: makeChannelProof(ctx, phone),
            idempotencyKey: randomUUID(),
            form: {
              appliance: { categoryId, modelId, modelText: 'Model-1' },
              fault: { faultIds: [faultId], description: 'Noise' },
              address: { districtId, street: 'ул. Ленина', building: '10', apartment: '5' },
              preferredWindows: [{ from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
              noCall: false,
              consent: { documentVersionId: consentVerId, evidenceRef: randomUUID() },
            },
          },
        ),
      );
      expect(out.receipt.publicNumber).toBeTruthy();
    }

    await submitFor(ownerCtx, ownerPhone, 'Ivan');
    await submitFor(memberCtx, memberPhone, 'Petr');

    const invPorts = { ring, keySlots, environment: 'SYNTHETIC', gate, audit, activityPolicy };
    const invite = await inviteToGroup(
      db.runtime,
      invPorts,
      { context: ownerCtx, destinationKind: 'NEW_GROUP', targetNumber: memberPhone, idempotencyKey: randomUUID() },
    );
    const memberProof = makeChannelProof(memberCtx, memberPhone);
    const preview = await db.asRuntime((client) =>
      previewInvitation(
        client,
        invPorts,
        { token: must(invite.linkToken, 'invite linkToken'), claim: { context: memberCtx, proof: memberProof } },
      ),
    );
    await acceptInvitation(
      db.runtime,
      invPorts,
      {
        token: must(invite.linkToken, 'invite linkToken'),
        claim: { context: memberCtx, proof: memberProof },
        idempotencyKey: randomUUID(),
        ifMatch: String(preview.destinationVersion),
      },
    );

    const visGet = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/visibility-settings',
      context: ownerCtx,
    });
    expect(visGet.status).toBe(200);
    const visEtag = must(visGet.headers['etag'], 'visibility etag');

    const visPut = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/visibility-settings',
      context: ownerCtx,
      headers: { 'if-match': visEtag, 'idempotency-key': randomUUID() },
      body: {
        addressVisible: true,
        contactsVisible: true,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: true,
      },
    });
    expect(visPut.status).toBe(200);

    const histRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/history',
      context: memberCtx,
    });
    expect(histRes.status).toBe(200);
    const histPage = histRes.body as GroupHistoryPage;
    const ownerItem = must(histPage.items.find((i) => !i.isOwnRequest), 'owner item in group history');

    const cardRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerItem.requestHandle)}`,
      context: memberCtx,
    });
    expect(cardRes.status).toBe(200);
    const card = cardRes.body as ClientProjection;
    expect(Object.keys(card).sort()).toEqual(CLIENT_CARD_19_KEYS);
    expect(card.allowedCommands).not.toContain('CancelRequest');

    const cancelRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerItem.requestHandle)}/commands/CancelRequest`,
      context: memberCtx,
      headers: {
        'if-match': must(cardRes.headers['etag'], 'card etag'),
        'idempotency-key': randomUUID(),
      },
      body: {},
    });
    expect(cancelRes.status).toBe(403);

    const groupRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/group',
      context: memberCtx,
    });
    expect(groupRes.status).toBe(200);

    const notifGet = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/notification-settings',
      context: ownerCtx,
    });
    expect(notifGet.status).toBe(200);
    const notifBody = notifGet.body as { reserveOptIn: boolean; available: boolean; version: number };
    expect(notifBody.available).toBe(false);
    // With 1 messenger, SetReserveNotification rejects with 409 CONFLICT; with expectedVersion mismatch -> 412/409
    const notifBadVer = await callClientHttp(deps, {
      method: 'PUT',
      url: '/api/v1/client/notification-settings',
      context: ownerCtx,
      body: { enabled: !notifBody.reserveOptIn, expectedVersion: notifBody.version + 99 },
    });
    expect(notifBadVer.status).toBe(412);

    const cbCtxRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/callback-context',
      context: ownerCtx,
    });
    expect(cbCtxRes.status).toBe(200);
    const cbCtx = cbCtxRes.body as {
      numberPeriodId: string | null;
      maskedNumber: string | null;
      numberCurrent: boolean;
      citySelectionRequired: boolean;
      cities: { cityId: string; name: string }[];
    };
    expect(cbCtx.numberPeriodId).toBeTruthy();
    expect(cbCtx.maskedNumber).toMatch(/\*{4}33$/);
    expect(cbCtx.numberCurrent).toBe(true);
    expect(cbCtx.citySelectionRequired).toBe(false);
    expect(cbCtx.cities.length).toBeGreaterThan(0);

    const inqRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/inquiries',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: { text: 'Need help with my order' },
    });
    expect(inqRes.status).toBe(201);

    const openTasksRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/contact-tasks/open',
      context: ownerCtx,
    });
    expect(openTasksRes.status).toBe(200);
    const openTasks = openTasksRes.body as {
      items: { taskId: string; kind: string; state: string; requestHandle: string | null }[];
    };
    expect(openTasks.items.length).toBe(1);
    expect(openTasks.items[0]?.requestHandle).toBeNull();

    // Request-linked callback -> requestHandle !== null on POST /callbacks and GET /contact-tasks/open.
    const ownerHistRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/history',
      context: ownerCtx,
    });
    expect(ownerHistRes.status).toBe(200);
    const ownerOwnItem = must((ownerHistRes.body as GroupHistoryPage).items.find((i) => i.isOwnRequest), 'owner own item');
    const cbCreateRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/callbacks',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        requestHandle: ownerOwnItem.requestHandle,
        numberPeriodId: must(cbCtx.numberPeriodId, 'numberPeriodId'),
        confirmCallToOwnNumber: true,
      },
    });
    expect(cbCreateRes.status).toBe(201);
    const cbCreatedBody = cbCreateRes.body as { task: { requestHandle: string | null } };
    expect(typeof cbCreatedBody.task.requestHandle).toBe('string');
    expect(cbCreatedBody.task.requestHandle).not.toBeNull();

    const openTasksBothRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/contact-tasks/open',
      context: ownerCtx,
    });
    expect(openTasksBothRes.status).toBe(200);
    const bothItems = (openTasksBothRes.body as {
      items: { taskId: string; kind: string; requestHandle: string | null }[];
    }).items;
    expect(bothItems.some((item) => item.kind === 'GENERAL_INQUIRY' && item.requestHandle === null)).toBe(true);
    expect(bothItems.some((item) => item.kind === 'CALLBACK' && typeof item.requestHandle === 'string' && item.requestHandle.length > 0)).toBe(true);

    // Client & staff messages via real listClientMessages / ClientMessagesHttpPort -> GET /api/v1/client/requests/:handle/messages.
    const ownCardForMsg = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}`,
      context: ownerCtx,
    });
    expect(ownCardForMsg.status).toBe(200);
    const ownCardData = ownCardForMsg.body as ClientProjection;
    const clientMsgPost = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/messages`,
      context: ownerCtx,
      headers: {
        'if-match': must(ownCardForMsg.headers['etag'], 'own card etag'),
        'idempotency-key': randomUUID(),
      },
      body: { text: 'Client question about visit' },
    });
    expect(clientMsgPost.status).toBe(201);

    const clientCmdMsgPost = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/commands/SendClientMessage`,
      context: ownerCtx,
      headers: {
        'if-match': must(ownCardForMsg.headers['etag'], 'own card etag'),
        'idempotency-key': randomUUID(),
      },
      body: { text: 'Client follow-up via command alias' },
    });
    expect(clientCmdMsgPost.status).toBe(201);
    expect(clientCmdMsgPost.body).toMatchObject({
      replayed: false,
      requestVersion: 1,
    });
    const { rows: [ownReqRow] } = await db.runtime.query<{ id: string; row_version: number }>(
      `SELECT id, row_version FROM foundation.requests WHERE public_number::text = $1`,
      [ownCardData.publicNumber],
    );
    const ownReq = must(ownReqRow, 'owner request row');
    await sendStaffMessage(
      db.runtime,
      { ring, environment: 'SYNTHETIC', gate, staffCapability: { permits: () => Promise.resolve(true) }, audit },
      {
        staffId: db.staffId,
        requestId: ownReq.id,
        text: 'Staff reply for client',
        visibility: 'CLIENT',
        expectedVersion: ownReq.row_version,
        idempotencyKey: randomUUID(),
      },
    );
    await sendStaffMessage(
      db.runtime,
      { ring, environment: 'SYNTHETIC', gate, staffCapability: { permits: () => Promise.resolve(true) }, audit },
      {
        staffId: db.staffId,
        requestId: ownReq.id,
        text: 'Staff internal note',
        visibility: 'INTERNAL',
        expectedVersion: ownReq.row_version,
        idempotencyKey: randomUUID(),
      },
    );
    const clientMsgsRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/messages`,
      context: ownerCtx,
    });
    expect(clientMsgsRes.status).toBe(200);
    const clientMsgs = clientMsgsRes.body as Array<Record<string, unknown>>;
    expect(clientMsgs).toHaveLength(3);
    for (const m of clientMsgs) {
      expect(Object.keys(m).sort()).toEqual(['authorKind', 'body', 'createdAt', 'id', 'requestVersion']);
    }
    expect(clientMsgs.map((m) => ({ authorKind: m['authorKind'], body: m['body'] }))).toEqual([
      { authorKind: 'C', body: 'Client question about visit' },
      { authorKind: 'C', body: 'Client follow-up via command alias' },
      { authorKind: 'STAFF', body: 'Staff reply for client' },
    ]);

    const memberMsgsRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerItem.requestHandle)}/messages`,
      context: memberCtx,
    });
    expect(memberMsgsRes.status).toBe(200);
    expect((memberMsgsRes.body as Array<Record<string, unknown>>).map((m) => m['body'])).toEqual([
      'Client question about visit',
      'Client follow-up via command alias',
      'Staff reply for client',
    ]);

    // 04c routes through client-routes.ts: intake-drafts (requires proof), file-intents, metadata, claim, content, detach.
    const draftNoProof = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/intake-drafts',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: { documentVersionId: consentVerId, evidenceRef: randomUUID() },
    });
    expect(draftNoProof.status).toBe(400);

    const draftRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/intake-drafts',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        proof: makeChannelProof(ownerCtx, ownerPhone),
        documentVersionId: consentVerId,
        evidenceRef: randomUUID(),
      },
    });
    expect(draftRes.status).toBe(201);
    const draftBody = draftRes.body as { draftId: string; expiresAt: string; bindingVersion: number; replayed: boolean };
    expect(draftBody.replayed).toBe(false);
    expect(draftBody.draftId).toBeTruthy();

    const draftIntentRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/file-intents',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: { draftId: draftBody.draftId, declaredMime: 'image/jpeg', declaredBytes: 512 },
    });
    expect(draftIntentRes.status).toBe(201);
    expect((draftIntentRes.body as { state: string }).state).toBe('REGISTERED');

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const attachIntentRes = await callClientHttp(deps, {
      method: 'POST',
      url: '/api/v1/client/file-intents',
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        targetRequestHandle: ownerOwnItem.requestHandle,
        declaredMime: 'image/png',
        declaredBytes: pngBytes.byteLength,
        documentVersionId: consentVerId,
        evidenceRef: randomUUID(),
      },
    });
    expect(attachIntentRes.status).toBe(201);
    const attachIntentId = (attachIntentRes.body as { intentId: string }).intentId;

    const uploadRes = await callClientHttp(deps, {
      method: 'PUT',
      url: `/api/v1/client/file-intents/${encodeURIComponent(attachIntentId)}/content`,
      context: ownerCtx,
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(201);

    const published = await processAndPublishClientFile(db.runtime, clientFilesPorts, attachIntentId);
    expect(published.state).toBe('READY');
    const fileId = must(published.fileId, 'published fileId');

    const metaRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/files/${encodeURIComponent(fileId)}/metadata`,
      context: ownerCtx,
    });
    expect(metaRes.status).toBe(200);
    expect(metaRes.body).toEqual({ id: fileId, mime: 'image/png', bytes: pngBytes.byteLength });

    const claimRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/files/${encodeURIComponent(fileId)}/claim`,
      context: ownerCtx,
      body: {},
    });
    expect(claimRes.status).toBe(200);
    const claimBody = claimRes.body as { claimId: string; claimSecret: string; issueGeneration: number };

    const contentRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/files/${encodeURIComponent(fileId)}/content?claimId=${encodeURIComponent(claimBody.claimId)}`,
      context: ownerCtx,
      headers: { 'x-file-claim-secret': claimBody.claimSecret },
    });
    expect(contentRes.status).toBe(200);
    expect(contentRes.headers['cache-control']).toContain('no-store');
    expect(contentRes.headers['content-type']).toBe('image/png');
    expect(contentRes.rawBytes.equals(pngBytes)).toBe(true);

    const ownerCardRes = await callClientHttp(deps, {
      method: 'GET',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}`,
      context: ownerCtx,
    });
    expect(ownerCardRes.status).toBe(200);
    const detachRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/requests/${encodeURIComponent(ownerOwnItem.requestHandle)}/files/${encodeURIComponent(fileId)}/detach`,
      context: ownerCtx,
      headers: {
        'if-match': must(ownerCardRes.headers['etag'], 'owner card etag'),
        'idempotency-key': randomUUID(),
      },
      body: { confirm: true },
    });
    expect(detachRes.status).toBe(200);
    expect(detachRes.body).toEqual({ detached: true, fileId, replayed: false });

    // callback-context for an account without any requests or active phone number -> citySelectionRequired=true, nullable numberPeriodId/maskedNumber.
    const noNumCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: tgConnId,
      environment: 'SYNTHETIC',
      subject: `tg-nonum-${randomUUID()}`,
    };
    await db.asRuntime(async (client) => {
      const noNumIdentityId = randomUUID();
      const noNumEndpointId = randomUUID();
      await client.query(`INSERT INTO foundation.phone_identities (id) VALUES ($1::uuid)`, [noNumIdentityId]);
      await client.query(
        `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state) VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
        [noNumEndpointId, tgConnId, noNumCtx.subject],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
        [randomUUID(), noNumEndpointId, noNumIdentityId],
      );
    });
    const noNumCbCtxRes = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/callback-context',
      context: noNumCtx,
    });
    expect(noNumCbCtxRes.status).toBe(200);
    expect(noNumCbCtxRes.body).toMatchObject({
      numberPeriodId: null,
      maskedNumber: null,
      numberCurrent: false,
      citySelectionRequired: true,
    });
    expect((noNumCbCtxRes.body as { cities: unknown[] }).cities.length).toBeGreaterThan(0);

    const ownerSecondCtx: P07ChannelContext = {
      provider: 'TG',
      connectionId: tgConnId,
      environment: 'SYNTHETIC',
      subject: `tg-owner2-${randomUUID()}`,
    };
    await submitFor(ownerSecondCtx, ownerPhone, 'Ivan');

    const newPhone = normalizeE164('+79009998877');
    await replaceNumberWithPool(
      db.runtime,
      {
        ring,
        keySlots,
        revocationGate: gate,
        staffCapability: { permits: () => Promise.resolve(false) },
        activityPolicy,
        revocationJournal: journal,
      },
      actorOf(ownerSecondCtx),
      {
        expectedBindingVersion: 1,
        newClaim: {
          context: ownerSecondCtx,
          proof: {
            ...makeChannelProof(ownerSecondCtx, newPhone),
            issuedAt: new Date(Date.now() + 100).toISOString(),
            admission: {
              receivedAt: new Date(Date.now() + 200).toISOString(),
              validUntil: new Date(Date.now() + 600_000).toISOString(),
              fresh: true,
            },
          },
        },
        key: randomUUID(),
      },
    );

    const epRes = await db.runtime.query<{ id: string }>(
      `SELECT id FROM foundation.channel_endpoints WHERE connection_id = $1::uuid AND subject = $2`,
      [tgConnId, ownerCtx.subject],
    );
    const endpointId = must(epRes.rows[0], 'endpoint').id;

    await db.asRuntime(async (client) => {
      await evaluateNumberPrompt(client, { ring, keySlots, environment: 'SYNTHETIC', gate }, endpointId);
    });

    const beforeShown = await db.runtime.query<{ id: string; last_shown_at: Date | null }>(
      `SELECT id, last_shown_at FROM foundation.endpoint_number_prompts WHERE endpoint_id = $1::uuid AND state = 'OPEN'`,
      [endpointId],
    );
    const beforeRow = must(beforeShown.rows[0], 'open prompt');
    const promptId = beforeRow.id;
    const initialLastShown = beforeRow.last_shown_at?.toISOString();

    const cur1 = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/number-prompts/current',
      context: ownerCtx,
    });
    expect(cur1.status).toBe(200);
    expect((cur1.body as { prompt: { promptId: string; state: string; maskedNumber: string } }).prompt.state).toBe('OPEN');

    const afterShown = await db.runtime.query<{ last_shown_at: Date | null }>(
      `SELECT last_shown_at FROM foundation.endpoint_number_prompts WHERE id = $1::uuid`,
      [promptId],
    );
    expect(afterShown.rows[0]?.last_shown_at?.toISOString()).toBe(initialLastShown);

    const disRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${promptId}/dismiss`,
      context: ownerCtx,
      body: {},
    });
    expect(disRes.status).toBe(200);

    const cur2 = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/number-prompts/current',
      context: ownerCtx,
    });
    expect(cur2.status).toBe(200);
    expect((cur2.body as { prompt: { promptId: string; state: string } }).prompt.state).toBe('DISMISSED');

    // Confirm DISMISSED prompt via real confirmNumberPrompt -> CONFIRMED.
    const confirmDismissedRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${promptId}/confirm`,
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        proof: makeChannelProof(ownerCtx, newPhone, {
          issuedAt: new Date(Date.now() + 250),
          receivedAt: new Date(Date.now() + 300),
        }),
      },
    });
    expect(confirmDismissedRes.status).toBe(200);
    expect(confirmDismissedRes.body).toEqual({
      promptId,
      state: 'CONFIRMED',
      replayed: false,
    });

    const curAfterDismissedConfirm = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/number-prompts/current',
      context: ownerCtx,
    });
    expect(curAfterDismissedConfirm.status).toBe(200);
    expect(curAfterDismissedConfirm.body).toEqual({ prompt: null });

    // Trigger a fresh OPEN prompt and confirm it directly from OPEN -> CONFIRMED.
    const thirdPhone = normalizeE164('+79009997766');
    await replaceNumberWithPool(
      db.runtime,
      {
        ring,
        keySlots,
        revocationGate: gate,
        staffCapability: { permits: () => Promise.resolve(false) },
        activityPolicy,
        revocationJournal: journal,
      },
      actorOf(ownerSecondCtx),
      {
        expectedBindingVersion: 2,
        newClaim: {
          context: ownerSecondCtx,
          proof: {
            ...makeChannelProof(ownerSecondCtx, thirdPhone),
            issuedAt: new Date(Date.now() + 400).toISOString(),
            admission: {
              receivedAt: new Date(Date.now() + 500).toISOString(),
              validUntil: new Date(Date.now() + 600_000).toISOString(),
              fresh: true,
            },
          },
        },
        key: randomUUID(),
      },
    );

    await db.asRuntime(async (client) => {
      await evaluateNumberPrompt(client, { ring, keySlots, environment: 'SYNTHETIC', gate }, endpointId);
    });
    const curOpen = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/number-prompts/current',
      context: ownerCtx,
    });
    expect(curOpen.status).toBe(200);
    const openPrompt = must(
      (curOpen.body as { prompt: { promptId: string; state: string } | null }).prompt,
      'second open prompt',
    );
    expect(openPrompt.state).toBe('OPEN');

    const confirmOpenRes = await callClientHttp(deps, {
      method: 'POST',
      url: `/api/v1/client/number-prompts/${openPrompt.promptId}/confirm`,
      context: ownerCtx,
      headers: { 'idempotency-key': randomUUID() },
      body: {
        proof: makeChannelProof(ownerCtx, thirdPhone, {
          issuedAt: new Date(Date.now() + 600),
          receivedAt: new Date(Date.now() + 700),
        }),
      },
    });
    expect(confirmOpenRes.status).toBe(200);
    expect(confirmOpenRes.body).toEqual({
      promptId: openPrompt.promptId,
      state: 'CONFIRMED',
      replayed: false,
    });

    const curAfterOpenConfirm = await callClientHttp(deps, {
      method: 'GET',
      url: '/api/v1/client/number-prompts/current',
      context: ownerCtx,
    });
    expect(curAfterOpenConfirm.status).toBe(200);
    expect(curAfterOpenConfirm.body).toEqual({ prompt: null });
  });
});
