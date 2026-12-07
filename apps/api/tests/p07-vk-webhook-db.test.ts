/**
 * P07-VK · приёмочный DB/HTTP-тест Callback API `v = "5.199"`, дедупликации
 * `channel_inbox` (`044`), 10-секундного лизинга `LivingCard` вне транзакции,
 * досрочного сброса лизинга и очистки ПД по D106
 * (docs/P07-VK-CONTRACT.md §2, §3, §10).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  VK_CALLBACK_ACK_BUDGET_MS,
  VK_CHANNEL_ADAPTER,
  VK_CHANNEL_ADAPTERS,
  VK_CONVERSATION_DRAIN,
  VK_EXTERNAL_CALL_TIMEOUT_MS,
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  VkBotApiClient,
  VkInboxRepository,
  VkLivingCardService,
  computeVkRandomId,
  createVkTCompositionModule,
  decodeVkCallbackEnvelope,
  handleVkCallbackHttpRequest,
  timingSafeEqualUtf8,
  type VkConnectionConfig,
  type VkFetchRequestInit,
  type VkResolvedConnection,
  type VkWebhookHttpDeps,
} from '../src/channels/vk/index.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import { SafeLogger, type TechnicalEvent } from '../src/runtime/safe-logger.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { createTestKeyring, seedChannelConnection } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-vk-webhook-secret-v1';
const SYNTHETIC_CONFIRMATION = 'synthetic-vk-confirmation-tok-1';
const SYNTHETIC_ACCESS_TOKEN = 'synthetic-vk-access-token-v1';
const GROUP_ID = '222333444';

function makeHttpReqRes(options: {
  readonly method: string;
  readonly url: string;
  readonly body?: Buffer | string;
  readonly headers?: Record<string, string>;
}): {
  readonly req: IncomingMessage & { rawBody?: Buffer };
  readonly res: ServerResponse;
  readonly result: { status: number; headers: Record<string, string>; body: Buffer };
} {
  const req = new PassThrough() as unknown as IncomingMessage & { rawBody?: Buffer };
  req.method = options.method;
  req.url = options.url;
  req.headers = {};
  req.headersDistinct = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    const lower = k.toLowerCase();
    req.headers[lower] = v;
    req.headersDistinct[lower] = [v];
  }
  if (options.body !== undefined) {
    req.rawBody = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8');
  }
  const chunks: Buffer[] = [];
  const result = {
    status: 200,
    headers: {} as Record<string, string>,
    body: Buffer.alloc(0),
  };
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number) {
      result.headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: Buffer | string) {
      result.status = res.statusCode;
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      result.body = Buffer.concat(chunks);
    },
  } as unknown as ServerResponse;
  return { req, res, result };
}

function makeConfig(connectionId: string, overrides?: Partial<VkConnectionConfig>): VkConnectionConfig {
  return {
    connectionId,
    environment: 'SYNTHETIC',
    groupId: GROUP_ID,
    activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
    confirmationToken: SYNTHETIC_CONFIRMATION,
    apiVersion: '5.199',
    accessToken: SYNTHETIC_ACCESS_TOKEN,
    webPublicOrigin: 'https://fixlevelup.example',
    miniappOrigin: 'https://app.fixlevelup.example',
    vkContactProofEnabled: false,
    ...overrides,
  };
}

describe('P07-VK · строгий декодер Callback API v5.199 и constant-time secret', () => {
  it('сверяет secret через SHA-256 digest timingSafeEqualUtf8 даже при разных длинах', () => {
    expect(timingSafeEqualUtf8(SYNTHETIC_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET)).toBe(true);
    expect(timingSafeEqualUtf8('short', SYNTHETIC_WEBHOOK_SECRET)).toBe(false);
    expect(timingSafeEqualUtf8('', '')).toBe(false);
    expect(timingSafeEqualUtf8('synthetic-vk-webhook-secret-v2', SYNTHETIC_WEBHOOK_SECRET)).toBe(false);
  });

  it('принимает объектный и строковый message_event.object.payload и отклоняет невалидный event_id / v', () => {
    const connectionId = randomUUID();
    const cfg = makeConfig(connectionId);
    const receivedAt = '2026-12-06T12:00:00.000Z';

    const objectPayloadBody = Buffer.from(JSON.stringify({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'evt-obj-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: 777001,
        peer_id: 777001,
        event_id: 'cb-tok-1',
        conversation_message_id: 42,
        payload: { v: 1, a: 'HELP', t: 'ui-tok-1234567890123456' },
      },
    }), 'utf8');
    const decodedObj = decodeVkCallbackEnvelope(
      { connectionId, headers: {}, body: objectPayloadBody, sourceAddress: '127.0.0.1' },
      cfg,
      receivedAt,
    );
    expect(decodedObj.kind).toBe('EVENT');
    if (decodedObj.kind === 'EVENT') {
      expect(decodedObj.event.kind).toBe('CALLBACK');
      expect(decodedObj.metadata.callbackPayload).toEqual({ v: 1, a: 'HELP', t: 'ui-tok-1234567890123456' });
      expect(decodedObj.event.actionToken).toBe('cb-tok-1');
    }

    const stringPayloadBody = Buffer.from(JSON.stringify({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'evt-str-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: 777001,
        peer_id: 777001,
        event_id: 'cb-tok-2',
        payload: JSON.stringify({ v: 1, a: 'MAIN', t: 'ui-tok-abcdef0123456789' }),
      },
    }), 'utf8');
    const decodedStr = decodeVkCallbackEnvelope(
      { connectionId, headers: {}, body: stringPayloadBody, sourceAddress: '127.0.0.1' },
      cfg,
      receivedAt,
    );
    expect(decodedStr.kind).toBe('EVENT');
    if (decodedStr.kind === 'EVENT') {
      expect(decodedStr.metadata.callbackPayload).toEqual({ v: 1, a: 'MAIN', t: 'ui-tok-abcdef0123456789' });
    }

    // Неподдерживаемая версия API -> VERSION_UNSUPPORTED
    const badVersion = Buffer.from(JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-bad-v',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.131',
      object: {},
    }), 'utf8');
    expect(() => decodeVkCallbackEnvelope(
      { connectionId, headers: {}, body: badVersion, sourceAddress: '127.0.0.1' },
      cfg,
      receivedAt,
    )).toThrow(/VERSION_UNSUPPORTED/);

    // Пробельный или с ASCII control-символами event_id -> SCHEMA_UNSUPPORTED (400 до БД)
    for (const badEventId of ['', '   ', 'evt\u0007control', 'x'.repeat(129)]) {
      const badBody = Buffer.from(JSON.stringify({
        type: 'message_deny',
        group_id: Number(GROUP_ID),
        event_id: badEventId,
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: { user_id: 777001 },
      }), 'utf8');
      expect(() => decodeVkCallbackEnvelope(
        { connectionId, headers: {}, body: badBody, sourceAddress: '127.0.0.1' },
        cfg,
        receivedAt,
      )).toThrow(/SCHEMA_UNSUPPORTED/);
    }
  });
});

p07DatabaseIntegration('P07-VK · Callback API HTTP, channel_inbox (044), 10с лизинг и D106', () => {
  let fixture: P07Fixture | undefined;
  let activeConnectionId = '';
  let suspendedConnectionId = '';
  const ring = createTestKeyring();

  beforeAll(async () => {
    fixture = await startP07Database();
    activeConnectionId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
    suspendedConnectionId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
    await fixture.asRuntime(async (client) => {
      await client.query(`SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`, [
        suspendedConnectionId,
      ]);
      await client.query(`UPDATE foundation.channel_connections SET state = 'SUSPENDED' WHERE id = $1::uuid`, [
        suspendedConnectionId,
      ]);
    });
  }, 120_000);

  afterAll(async () => {
    await fixture?.close();
  }, 30_000);

  function buildHarness(options?: {
    readonly fetchImpl?: (url: string, init: VkFetchRequestInit) => Promise<{
      ok: boolean;
      status: number;
      text: () => Promise<string>;
    }>;
  }) {
    if (!fixture) { throw new Error('fixture not ready'); }
    const pool = fixture.runtime;
    const logged: TechnicalEvent[] = [];
    const logger: Pick<SafeLogger, 'event'> = { event: (ev) => { logged.push(ev); } };
    const cfgActive = makeConfig(activeConnectionId);
    const cfgSuspended = makeConfig(suspendedConnectionId);
    let seq = 0;
    const client = new VkBotApiClient({
      fetchImpl: options?.fetchImpl ?? ((url, init) => {
        seq += 1;
        if (url.endsWith('/messages.send')) {
          const p = new URLSearchParams(init.body);
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(p.get('peer_ids')), message_id: 500 + seq, conversation_message_id: seq }],
            })),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ response: 1 })),
        });
      }),
    });
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new VkInboxRepository(cipher);
    const uiActions = createPgUiActionStore(pool);
    const serviceActive = new VkLivingCardService({
      pool,
      config: cfgActive,
      client,
      uiActions,
      inboxRepo,
      logger,
    });
    const deps: VkWebhookHttpDeps = {
      expectedEnvironment: 'SYNTHETIC',
      logger,
      resolveConnection: (id): VkResolvedConnection | null => {
        if (id === activeConnectionId) { return { config: cfgActive, state: 'ACTIVE', maintenance: false }; }
        if (id === suspendedConnectionId) { return { config: cfgSuspended, state: 'SUSPENDED', maintenance: false }; }
        return null;
      },
      handleEvent: (event, metadata, opts) => serviceActive.handleVerifiedEvent(event, metadata, opts),
    };
    return { deps, logged, serviceActive, pool };
  }

  it('отдаёт confirmationToken только для ACTIVE + group_id + secret; 401/403/404/413/400 fail-closed и без записи в inbox', async () => {
    const { deps, pool } = buildHarness();
    const confirmationBody = JSON.stringify({
      type: 'confirmation',
      group_id: Number(GROUP_ID),
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
    });

    // 1. Валидный confirmation -> 200 text/plain, точный confirmationToken, 0 строк в channel_inbox
    const ok = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: confirmationBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: ok.req, res: ok.res });
    expect(ok.result.status).toBe(200);
    expect(ok.result.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(ok.result.body.toString('utf8')).toBe(SYNTHETIC_CONFIRMATION);

    const inboxAfterConfirm = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM foundation.channel_inbox WHERE connection_id = $1::uuid`,
      [activeConnectionId],
    );
    expect(inboxAfterConfirm.rows[0]?.cnt).toBe(0);

    // 2. SUSPENDED -> 403 (никогда 503 и никогда confirmationToken)
    const susp = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${suspendedConnectionId}`, body: confirmationBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: suspendedConnectionId, req: susp.req, res: susp.res });
    expect(susp.result.status).toBe(403);
    expect(susp.result.body.toString('utf8')).not.toContain(SYNTHETIC_CONFIRMATION);

    // 3. Чужой group_id -> 403
    const wrongGroup = makeHttpReqRes({
      method: 'POST',
      url: `/channels/vk/callback/${activeConnectionId}`,
      body: JSON.stringify({ type: 'confirmation', group_id: 999888777, secret: SYNTHETIC_WEBHOOK_SECRET, v: '5.199' }),
    });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: wrongGroup.req, res: wrongGroup.res });
    expect(wrongGroup.result.status).toBe(403);

    // 4. Неверный secret -> 401
    const wrongSecret = makeHttpReqRes({
      method: 'POST',
      url: `/channels/vk/callback/${activeConnectionId}`,
      body: JSON.stringify({ type: 'confirmation', group_id: Number(GROUP_ID), secret: 'wrong-secret', v: '5.199' }),
    });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: wrongSecret.req, res: wrongSecret.res });
    expect(wrongSecret.result.status).toBe(401);

    // 5. Неизвестный connectionId / невалидный UUID -> 404
    const badUuid = makeHttpReqRes({ method: 'POST', url: '/channels/vk/callback/not-a-uuid', body: confirmationBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: 'not-a-uuid', req: badUuid.req, res: badUuid.res });
    expect(badUuid.result.status).toBe(404);

    // 6. Тело > 256 KiB -> 413
    const oversized = Buffer.alloc(VK_WEBHOOK_BODY_LIMIT_BYTES + 1, 0x20);
    const tooLarge = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: oversized });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: tooLarge.req, res: tooLarge.res });
    expect(tooLarge.result.status).toBe(413);
  });

  it('отклоняет неподдерживаемую версию Callback API v = 5.131 в handleVkCallbackHttpRequest с HTTP 400 без записи в inbox', async () => {
    const { deps, pool } = buildHarness();
    const unsupportedVersionBody = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-http-unsupported-v-5131',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.131',
      object: {
        message: { date: 1765000050, from_id: 770099, peer_id: 770099, id: 1, conversation_message_id: 1, text: 'Привет' },
      },
    });

    const rr = makeHttpReqRes({
      method: 'POST',
      url: `/channels/vk/callback/${activeConnectionId}`,
      body: unsupportedVersionBody,
    });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: rr.req, res: rr.res });
    expect(rr.result.status).toBe(400);
    expect(rr.result.body.toString('utf8')).toBe('BAD_REQUEST');

    const inboxRows = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'vk:evt-http-unsupported-v-5131'`,
      [activeConnectionId],
    );
    expect(inboxRows.rows[0]?.cnt).toBe(0);
  });

  it('прерывает зависший VK fetch по VK_EXTERNAL_CALL_TIMEOUT_MS (3200 мс < 4500 мс ACK), возвращает 500 и досрочно освобождает лизинг', async () => {
    expect(VK_EXTERNAL_CALL_TIMEOUT_MS).toBe(3_200);
    expect(VK_CALLBACK_ACK_BUDGET_MS).toBe(4_500);
    expect(VK_EXTERNAL_CALL_TIMEOUT_MS).toBeLessThan(VK_CALLBACK_ACK_BUDGET_MS);

    let stallFetch = true;
    let abortedBySignal = false;
    const { deps, pool, logged } = buildHarness({
      fetchImpl: (url, init) => {
        if (stallFetch) {
          return new Promise((_resolve, reject) => {
            if (init.signal.aborted) {
              abortedBySignal = true;
              reject(new DOMException('The operation was aborted', 'AbortError'));
              return;
            }
            init.signal.addEventListener('abort', () => {
              abortedBySignal = true;
              reject(new DOMException('The operation was aborted', 'AbortError'));
            }, { once: true });
          });
        }
        if (url.endsWith('/messages.send')) {
          const p = new URLSearchParams(init.body);
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(p.get('peer_ids')), message_id: 9501, conversation_message_id: 95 }],
            })),
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ response: 1 })) });
      },
    });

    const userId = 810777;
    const body = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-stalled-fetch-timeout-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765000250, from_id: userId, peer_id: userId, id: 777, conversation_message_id: 777, text: 'Проверка таймаута' },
      },
    });

    const rr = makeHttpReqRes({
      method: 'POST',
      url: `/channels/vk/callback/${activeConnectionId}`,
      body,
    });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: rr.req, res: rr.res });
    expect(abortedBySignal).toBe(true);
    expect(rr.result.status).toBe(500);
    expect(rr.result.body.toString('utf8')).toBe('INTERNAL_ERROR');
    expect(logged).toContain('channel_inbox_failed');

    const leasedRow = await pool.query<{ state: string; lease_expired: boolean }>(
      `SELECT state, (processed_at <= pg_catalog.clock_timestamp()) AS lease_expired
         FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'vk:evt-stalled-fetch-timeout-1'`,
      [activeConnectionId],
    );
    expect(leasedRow.rows[0]).toEqual({ state: 'FAILED', lease_expired: true });

    // Немедленный ретрай после досрочного сброса лизинга проходит без 503 -> 200 "ok"
    stallFetch = false;
    const retry = makeHttpReqRes({
      method: 'POST',
      url: `/channels/vk/callback/${activeConnectionId}`,
      body,
    });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: retry.req, res: retry.res });
    expect(retry.result.status).toBe(200);
    expect(retry.result.body.toString('utf8')).toBe('ok');
  }, 15_000);

  it('пишет групповые/ботовые/неизвестные события с fallback subject=system, chat_address=group:<id>, LIFECYCLE/IGNORED и затирает ПД', async () => {
    const { deps, pool } = buildHarness();

    const payloads = [
      // Групповая беседа (peer_id >= 2000000000)
      {
        type: 'message_new',
        group_id: Number(GROUP_ID),
        event_id: 'evt-group-chat-1',
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: {
          message: { date: 1765000000, from_id: 50001, peer_id: 2000000001, id: 10, conversation_message_id: 10, text: 'привет в чате' },
        },
      },
      // Сообщение от имени сообщества (from_id < 0)
      {
        type: 'message_new',
        group_id: Number(GROUP_ID),
        event_id: 'evt-community-msg-1',
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: {
          message: { date: 1765000001, from_id: -Number(GROUP_ID), peer_id: 50001, id: 11, conversation_message_id: 11, text: 'автоответ' },
        },
      },
      // Групповой message_event
      {
        type: 'message_event',
        group_id: Number(GROUP_ID),
        event_id: 'evt-group-cb-1',
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: { user_id: 50001, peer_id: 2000000001, event_id: 'cb-grp-1', payload: { v: 1, a: 'HELP', t: 'tok' } },
      },
      // Неизвестный тип события
      {
        type: 'wall_reply_new',
        group_id: Number(GROUP_ID),
        event_id: 'evt-unknown-wall-1',
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: { id: 99 },
      },
    ];

    for (const p of payloads) {
      const rr = makeHttpReqRes({
        method: 'POST',
        url: `/channels/vk/callback/${activeConnectionId}`,
        body: JSON.stringify(p),
      });
      await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: rr.req, res: rr.res });
      expect(rr.result.status).toBe(200);
      expect(rr.result.body.toString('utf8')).toBe('ok');
    }

    const { rows } = await pool.query<{
      external_event_id: string;
      subject: string;
      chat_address: string;
      event_kind: string;
      state: string;
      processed_at: Date | null;
      pii_scrubbed_at: Date | null;
      text_key_id: string | null;
    }>(
      `SELECT external_event_id, subject, chat_address, event_kind, state, processed_at, pii_scrubbed_at, text_key_id
         FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid
          AND external_event_id = ANY($2::varchar[])
        ORDER BY external_event_id`,
      [activeConnectionId, ['evt-group-chat-1', 'evt-community-msg-1', 'evt-group-cb-1', 'evt-unknown-wall-1']],
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.subject).toBe('system');
      expect(row.chat_address).toBe(`group:${GROUP_ID}`);
      expect(row.event_kind).toBe('LIFECYCLE');
      expect(row.state).toBe('IGNORED');
      expect(row.processed_at).not.toBeNull();
      expect(row.pii_scrubbed_at).not.toBeNull();
      expect(row.text_key_id).toBeNull();
    }
  });

  it('дедуплицирует по vk:<event_id>, ловит конфликт payload_sha256, удерживает 10с лизинг (503/500) и повторяет с тем же random_id до PROCESSED + D106', async () => {
    const sentRandomIds: number[] = [];
    let failMode: 'none' | 'send-network-error' | 'after-send-before-tx2' | 'hold-in-flight' = 'none';
    let releaseHold: (() => void) | undefined;

    const { deps, pool, logged } = buildHarness({
      fetchImpl: async (url, init) => {
        if (failMode === 'hold-in-flight') {
          await new Promise<void>((resolve) => { releaseHold = resolve; });
        }
        if (url.endsWith('/messages.send')) {
          const p = new URLSearchParams(init.body);
          sentRandomIds.push(Number(p.get('random_id')));
          if (failMode === 'send-network-error') {
            throw new Error('ECONNRESET');
          }
          if (failMode === 'after-send-before-tx2') {
            // Имитируем сбой чтения/парсинга ответа ПОСЛЕ успешной доставки на стороне VK, до Tx 2
            return { ok: true, status: 200, text: () => Promise.resolve('not-json') };
          }
          return {
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(p.get('peer_ids')), message_id: 9011, conversation_message_id: 71 }],
            })),
          };
        }
        return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ response: 1 })) };
      },
    });

    const userId = 810001;
    const eventBody = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-lease-retry-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765000100, from_id: userId, peer_id: userId, id: 301, conversation_message_id: 301, text: 'Здравствуйте' },
      },
    });

    // 1. Внутрипроцессная гонка -> второй параллельный запрос получает 503
    failMode = 'hold-in-flight';
    const r1 = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: eventBody });
    const r2 = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: eventBody });
    const p1 = handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: r1.req, res: r1.res });
    // Даём p1 зайти до fetch
    await new Promise((r) => setTimeout(r, 30));
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: r2.req, res: r2.res });
    expect(r2.result.status).toBe(503);
    failMode = 'none';
    releaseHold?.();
    await p1;
    expect(r1.result.status).toBe(200);
    expect(r1.result.body.toString('utf8')).toBe('ok');

    // Проверяем D106 scrub на PROCESSED
    const checkProcessed = await pool.query<{
      state: string;
      processed_at: Date | null;
      pii_scrubbed_at: Date | null;
      text_key_id: string | null;
      text_cipher: Buffer | null;
      proof_method: string | null;
      sender_link_kind: string | null;
    }>(
      `SELECT state, processed_at, pii_scrubbed_at, text_key_id, text_cipher, proof_method, sender_link_kind
         FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'vk:evt-lease-retry-1'`,
      [activeConnectionId],
    );
    expect(checkProcessed.rows[0]?.state).toBe('PROCESSED');
    expect(checkProcessed.rows[0]?.processed_at).not.toBeNull();
    expect(checkProcessed.rows[0]?.pii_scrubbed_at).not.toBeNull();
    expect(checkProcessed.rows[0]?.text_key_id).toBeNull();
    expect(checkProcessed.rows[0]?.text_cipher).toBeNull();
    expect(checkProcessed.rows[0]?.proof_method).toBeNull();
    expect(checkProcessed.rows[0]?.sender_link_kind).toBeNull();

    // 2. Повтор терминальной записи с тем же payload_sha256 -> немедленный "ok" без повторной отправки
    const sendCountBeforeDup = sentRandomIds.length;
    const dup = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: eventBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: dup.req, res: dup.res });
    expect(dup.result.status).toBe(200);
    expect(dup.result.body.toString('utf8')).toBe('ok');
    expect(sentRandomIds).toHaveLength(sendCountBeforeDup);

    // 3. Конфликт payload_sha256 на тот же event_id -> SafeLogger channel_webhook_rejected + "ok"
    const conflictBody = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-lease-retry-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765000101, from_id: userId, peer_id: userId, id: 302, conversation_message_id: 302, text: 'Подмена' },
      },
    });
    const conflict = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: conflictBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: conflict.req, res: conflict.res });
    expect(conflict.result.status).toBe(200);
    expect(logged).toContain('channel_webhook_rejected');

    // 4. Сбой после messages.send до Tx 2 -> досрочный сброс лизинга + 500; повтор с тем же random_id доводит до PROCESSED
    const failEventBody = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-crash-after-send',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765000200, from_id: userId + 1, peer_id: userId + 1, id: 401, conversation_message_id: 401, text: 'Старт' },
      },
    });
    failMode = 'after-send-before-tx2';
    const crashed = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: failEventBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: crashed.req, res: crashed.res });
    expect(crashed.result.status).toBe(500);

    const rowAfterCrash = await pool.query<{ id: string; state: string; text_cipher: Buffer | null }>(
      `SELECT id, state, text_cipher FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'vk:evt-crash-after-send'`,
      [activeConnectionId],
    );
    expect(rowAfterCrash.rows[0]?.state).toBe('FAILED');
    expect(rowAfterCrash.rows[0]?.text_cipher).not.toBeNull();
    const expectedRandomId = computeVkRandomId(activeConnectionId, `vk:card:${rowAfterCrash.rows[0]?.id ?? ''}`);

    // Повтор сразу после 500 (до истечения 10 с, т. к. лизинг сброшен досрочно) -> 200 "ok" с тем же random_id
    failMode = 'none';
    const recovered = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: failEventBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: recovered.req, res: recovered.res });
    expect(recovered.result.status).toBe(200);
    expect(recovered.result.body.toString('utf8')).toBe('ok');
    expect(sentRandomIds.slice(-2)).toEqual([expectedRandomId, expectedRandomId]);

    // Следующая доставка -> no-op "ok"
    const countAfterRecover = sentRandomIds.length;
    const noopRetry = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: failEventBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: noopRetry.req, res: noopRetry.res });
    expect(noopRetry.result.status).toBe(200);
    expect(sentRandomIds).toHaveLength(countAfterRecover);

    // 5. Активный лизинг другого воркера (state = 'FAILED', processed_at > now) -> 503
    const busyInboxId = randomUUID();
    const busyEventBody = JSON.stringify({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'evt-other-worker-lease',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765000300, from_id: userId + 2, peer_id: userId + 2, id: 501, conversation_message_id: 501, text: 'Привет' },
      },
    });
    const busySha = createHash('sha256').update(busyEventBody, 'utf8').digest('hex');
    await pool.query(
      `INSERT INTO foundation.channel_inbox (
         id, connection_id, environment, subject, chat_address, external_event_id,
         event_kind, dedupe_key, payload_sha256, received_at, state, processed_at
       ) VALUES (
         $1::uuid, $2::uuid, 'SYNTHETIC', $3::varchar, $3::varchar, 'evt-other-worker-lease',
         'MESSAGE', 'vk:evt-other-worker-lease', $4::varchar, clock_timestamp(), 'FAILED',
         clock_timestamp() + interval '10 seconds'
       )`,
      [busyInboxId, activeConnectionId, String(userId + 2), busySha],
    );
    const busyRes = makeHttpReqRes({ method: 'POST', url: `/channels/vk/callback/${activeConnectionId}`, body: busyEventBody });
    await handleVkCallbackHttpRequest(deps, { connectionId: activeConnectionId, req: busyRes.req, res: busyRes.res });
    expect(busyRes.result.status).toBe(503);
  });

  it('монтирует VkChannelModule в композиции T (boundedJson 256 KiB text/plain problem, пустой specMap не роняет boot, mismatch env fail-closed)', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const logger = new SafeLogger('api');

    // Пустой specMap стартует чисто (fail-closed)
    const emptyMod = createVkTCompositionModule({
      pool: fixture.runtime,
      env: { NODE_ENV: 'test' },
      logger,
    });
    const emptyRef = await Test.createTestingModule({ imports: [emptyMod] }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const emptyApp = emptyRef.createNestApplication({ bodyParser: false });
    emptyApp.use(boundedJson);
    await emptyApp.listen(0, '127.0.0.1');
    try {
      const addr = (emptyApp.getHttpServer() as Server).address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'confirmation', group_id: 1, secret: 's' }),
      });
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(res.headers.get('content-type')).toContain('text/plain');
    } finally {
      await emptyApp.close();
    }

    // Несоответствие FIXLEVELUP_CHANNEL_ENVIRONMENT -> fail-closed ошибка при сборке
    const activePool = fixture.runtime;
    expect(() =>
      createVkTCompositionModule({
        pool: activePool,
        env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' },
        logger,
        overrides: {
          keyring: ring,
          connections: [{
            connectionId: activeConnectionId,
            environment: 'SYNTHETIC',
            groupId: GROUP_ID,
            webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
            confirmationToken: SYNTHETIC_CONFIRMATION,
            accessToken: SYNTHETIC_ACCESS_TOKEN,
          }],
        },
      }),
    ).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT/);

    // Отсутствие offerPorts в LIVE -> fail-closed ошибка при сборке
    expect(() =>
      createVkTCompositionModule({
        pool: activePool,
        env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' },
        logger,
        overrides: {
          keyring: ring,
          connections: [{
            connectionId: activeConnectionId,
            environment: 'LIVE',
            groupId: GROUP_ID,
            webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
            confirmationToken: SYNTHETIC_CONFIRMATION,
            accessToken: SYNTHETIC_ACCESS_TOKEN,
          }],
        },
      }),
    ).toThrow(/offerPorts/);

    // Полная сборка экспортирует VK_CHANNEL_ADAPTERS / VK_CHANNEL_ADAPTER / VK_CONVERSATION_DRAIN и пропускает >4 KiB через boundedJson
    const fullMod = createVkTCompositionModule({
      pool: fixture.runtime,
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      logger,
      overrides: {
        keyring: ring,
        connections: [{
          connectionId: activeConnectionId,
          environment: 'SYNTHETIC',
          groupId: GROUP_ID,
          webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
          confirmationToken: SYNTHETIC_CONFIRMATION,
          accessToken: SYNTHETIC_ACCESS_TOKEN,
        }],
      },
    });
    const fullRef = await Test.createTestingModule({ imports: [fullMod] }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const fullApp = fullRef.createNestApplication({ bodyParser: false });
    fullApp.use(boundedJson);
    await fullApp.listen(0, '127.0.0.1');
    try {
      expect(fullApp.get(VK_CHANNEL_ADAPTER)).toBeDefined();
      expect((fullApp.get<ReadonlyMap<string, unknown>>(VK_CHANNEL_ADAPTERS)).size).toBe(1);
      expect(typeof fullApp.get(VK_CONVERSATION_DRAIN)).toBe('function');

      const addr = (fullApp.getHttpServer() as Server).address() as AddressInfo;
      const bigBody = JSON.stringify({
        type: 'message_new',
        group_id: Number(GROUP_ID),
        event_id: 'evt-big-nest-1',
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: {
          message: {
            date: 1765000400,
            from_id: 819901,
            peer_id: 819901,
            id: 901,
            conversation_message_id: 901,
            text: 'А'.repeat(10_000),
          },
        },
      });
      const okBig = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bigBody,
      });
      expect(okBig.status).toBe(200);
      expect(await okBig.text()).toBe('ok');

      // Превышение 256 KiB -> boundedJson problem text/plain 413
      const over256 = JSON.stringify({ pad: 'x'.repeat(VK_WEBHOOK_BODY_LIMIT_BYTES + 100) });
      const res413 = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: over256,
      });
      expect(res413.status).toBe(413);
      expect(res413.headers.get('content-type')).toContain('text/plain');
      expect(res413.headers.get('cache-control')).toContain('no-store');

      // Неподдерживаемый Content-Type (415) и невалидный JSON (400) -> text/plain + Cache-Control: no-store
      const res415 = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=latin1' },
        body: JSON.stringify({ type: 'confirmation', group_id: Number(GROUP_ID), secret: SYNTHETIC_WEBHOOK_SECRET }),
      });
      expect(res415.status).toBe(415);
      expect(res415.headers.get('content-type')).toContain('text/plain');
      expect(res415.headers.get('cache-control')).toContain('no-store');

      const res400NonJson = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'plain-text-not-json',
      });
      expect(res400NonJson.status).toBe(400);
      expect(res400NonJson.headers.get('content-type')).toContain('text/plain');
      expect(res400NonJson.headers.get('cache-control')).toContain('no-store');

      const res400Malformed = await fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad-json',
      });
      expect(res400Malformed.status).toBe(400);
      expect(res400Malformed.headers.get('content-type')).toContain('text/plain');
      expect(res400Malformed.headers.get('cache-control')).toContain('no-store');
    } finally {
      await fullApp.close();
    }

    // onModuleDestroy дренирует активную обработку запроса (whenIdle) до завершения закрытия
    let enterFetch!: () => void;
    const fetchEntered = new Promise<void>((resolve) => { enterFetch = resolve; });
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });

    const drainMod = createVkTCompositionModule({
      pool: fixture.runtime,
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      logger,
      transport: async (url, init) => {
        if (url.endsWith('/messages.send')) {
          enterFetch();
          await fetchGate;
          const p = new URLSearchParams(init.body);
          return {
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(p.get('peer_ids')), message_id: 9901, conversation_message_id: 99 }],
            })),
          };
        }
        return { ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ response: 1 })) };
      },
      overrides: {
        keyring: ring,
        connections: [{
          connectionId: activeConnectionId,
          environment: 'SYNTHETIC',
          groupId: GROUP_ID,
          webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
          confirmationToken: SYNTHETIC_CONFIRMATION,
          accessToken: SYNTHETIC_ACCESS_TOKEN,
        }],
      },
    });
    const drainRef = await Test.createTestingModule({ imports: [drainMod] }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const drainApp = drainRef.createNestApplication({ bodyParser: false });
    drainApp.use(boundedJson);
    await drainApp.listen(0, '127.0.0.1');
    try {
      const addr = (drainApp.getHttpServer() as Server).address() as AddressInfo;
      const inFlightResPromise = fetch(`http://127.0.0.1:${String(addr.port)}/channels/vk/callback/${activeConnectionId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'message_new',
          group_id: Number(GROUP_ID),
          event_id: 'evt-drain-inflight-1',
          secret: SYNTHETIC_WEBHOOK_SECRET,
          v: '5.199',
          object: {
            message: { date: 1765000500, from_id: 819902, peer_id: 819902, id: 902, conversation_message_id: 902, text: 'Drain' },
          },
        }),
      });
      await fetchEntered;
      let closeSettled = false;
      const closePromise = drainApp.close().then(() => { closeSettled = true; });
      await new Promise((r) => setTimeout(r, 40));
      expect(closeSettled).toBe(false);
      releaseFetch();
      const inFlightRes = await inFlightResPromise;
      await closePromise;
      expect(closeSettled).toBe(true);
      expect(inFlightRes.status).toBe(200);
      expect(await inFlightRes.text()).toBe('ok');
    } finally {
      releaseFetch();
    }
  });
});
