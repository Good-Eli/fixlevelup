/**
 * P07-MAX · приёмочный тест кодека webhook, lossless `int64` JSON-ридера,
 * точных единиц времени (без эвристики `> 1e12`), `dedupe_key` (`044`) и D106
 * (docs/P07-MAX-CONTRACT.md §2, §3, §8).
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { createPgLivingCardStateStore, createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import {
  decodeMaxWebhookEnvelope,
  dedupeKeyForMaxEvent,
  handleMaxMiniAppContactHttpRequest,
  handleMaxWebhookHttpRequest,
  MAX_WEBHOOK_BODY_LIMIT_BYTES,
  MaxBotApiClient,
  MaxCodecError,
  MaxConversationService,
  MaxInboxRepository,
  MaxJsonError,
  MaxTimestampError,
  parseMaxBotTimestampMs,
  parseMaxJsonLossless,
  parseMaxMiniAppTimestamp,
  parseMaxMiniAppUnixSeconds,
  verifyMaxWebhookSecret,
  type MaxUpdateType,
  type MaxWebhookHttpDeps,
} from '../src/channels/max/index.js';
import { createTestKeyring } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CONNECTION_ID = '11111111-1111-4111-8111-111111111111';
const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-max-webhook-secret-v1';
const SYNTHETIC_ACCESS_KEY = 'synthetic-max-access-key-v1';

const TEST_MATERIAL: ConnectionSecretMaterial = {
  connectionId: CONNECTION_ID,
  provider: 'MAX',
  environment: 'SYNTHETIC',
  activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
  accessToken: SYNTHETIC_ACCESS_KEY,
};

function makeFakeReqRes(options: {
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array;
  readonly url?: string;
}): {
  readonly req: IncomingMessage & { rawBody?: Buffer };
  readonly res: ServerResponse;
  readonly result: { status: number; headers: Record<string, string>; text: string };
} {
  const stream = new PassThrough() as unknown as IncomingMessage & { rawBody?: Buffer };
  stream.headers = options.headers ?? {};
  stream.url = options.url ?? `/channels/max/webhook/${CONNECTION_ID}`;
  stream.method = 'POST';
  (stream as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' };
  if (options.body !== undefined) {
    stream.rawBody = Buffer.from(options.body);
  }

  const captured = {
    status: 200,
    headers: {} as Record<string, string>,
    text: '',
  };
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      captured.headers[name.toLowerCase()] = value;
    },
    end(chunk?: Buffer | string) {
      captured.status = res.statusCode;
      if (chunk !== undefined) {
        captured.text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
      }
    },
  } as unknown as ServerResponse;

  return { req: stream, res, result: captured };
}

describe('P07-MAX · int64 JSON-ридер, точные единицы времени и webhook HTTP', () => {
  it('сохраняет два int64 > 2^53-1 с разницей в младшем бите (1-LSB коллизия IEEE-754) и декодирует "\\u0075ser_id" до проверки', () => {
    // Истинная 1-LSB коллизия IEEE-754: 2^53 (9007199254740992) и 2^53+1 (9007199254740993) в JS Number неразличимы.
    expect(Number('9007199254740992')).toBe(Number('9007199254740993'));

    const raw = `{
      "update_type": "message_created",
      "timestamp": 1733500000123,
      "message": {
        "timestamp": 1733500000123,
        "sender": { "\\u0075ser_id": 9007199254740992, "id": 9007199254740992, "name": "Иван" },
        "recipient": { "chat_id": 9007199254740993, "chat_type": "dialog" },
        "body": { "mid": "mid-int64-1", "text": "Привет" }
      }
    }`;

    const parsed = parseMaxJsonLossless(raw) as {
      message: {
        sender: { user_id: string; id: string };
        recipient: { chat_id: string };
      };
    };
    expect(parsed.message.sender.user_id).toBe('9007199254740992');
    expect(parsed.message.sender.id).toBe('9007199254740992');
    expect(parsed.message.recipient.chat_id).toBe('9007199254740993');
    expect(parsed.message.sender.user_id).not.toBe(parsed.message.recipient.chat_id);

    const nextPair = parseMaxJsonLossless(
      '{"sender":{"user_id":9007199254740993},"recipient":{"chat_id":9007199254740995}}',
    ) as { sender: { user_id: string }; recipient: { chat_id: string } };
    expect(nextPair.sender.user_id).toBe('9007199254740993');
    expect(nextPair.recipient.chat_id).toBe('9007199254740995');

    const decoded = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(raw, 'utf8'),
        sourceAddress: '127.0.0.1',
      },
      TEST_MATERIAL,
      '2024-12-06T15:46:40.123Z',
    );
    expect(decoded.event.subject).toBe('9007199254740992');
    expect(decoded.event.chatAddress).toBe('9007199254740993');
    expect(dedupeKeyForMaxEvent(decoded.event, decoded.metadata)).toBe('max:msg:9007199254740993:mid-int64-1');
  });

  it('формирует унифицированные dedupe_key для message_callback (max:cb:<callbackId>) и всех lifecycle-событий (max:life:<type>:<chatId>:<ts>)', () => {
    const cbRaw = `{
      "update_type": "message_callback",
      "timestamp": 1733500001111,
      "chat_id": 9007199254740992,
      "callback": {
        "callback_id": "cb-int64-42",
        "payload": "ui-tok-1",
        "user": { "user_id": 9007199254740993, "name": "Иван" }
      },
      "message": {
        "timestamp": 1733500001000,
        "recipient": { "chat_id": 9007199254740992, "chat_type": "dialog" },
        "body": { "mid": "mid-cb-1" }
      }
    }`;
    const decodedCb = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(cbRaw, 'utf8'),
        sourceAddress: '127.0.0.1',
      },
      TEST_MATERIAL,
      '2024-12-06T15:46:41.111Z',
    );
    expect(decodedCb.event.kind).toBe('CALLBACK');
    expect(decodedCb.event.externalEventId).toBe('cb-int64-42');
    expect(dedupeKeyForMaxEvent(decodedCb.event, decodedCb.metadata)).toBe('max:cb:cb-int64-42');
    expect(dedupeKeyForMaxEvent(decodedCb.event)).toBe('max:cb:cb-int64-42');

    const lifecycleCases: readonly {
      readonly updateType: Extract<MaxUpdateType, 'bot_started' | 'bot_stopped' | 'dialog_removed' | 'dialog_cleared'>;
      readonly expectedPermission: 'ALLOWED' | 'DENIED' | null;
    }[] = [
      { updateType: 'bot_started', expectedPermission: 'ALLOWED' },
      { updateType: 'bot_stopped', expectedPermission: 'DENIED' },
      { updateType: 'dialog_removed', expectedPermission: 'DENIED' },
      { updateType: 'dialog_cleared', expectedPermission: null },
    ];

    for (const tc of lifecycleCases) {
      const lifeRaw = `{
        "update_type": "${tc.updateType}",
        "timestamp": 1733500001234,
        "chat_id": 9007199254740992,
        "user": { "user_id": 9007199254740993, "name": "Иван" }
      }`;
      const decodedLife = decodeMaxWebhookEnvelope(
        {
          connectionId: CONNECTION_ID,
          headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
          body: Buffer.from(lifeRaw, 'utf8'),
          sourceAddress: '127.0.0.1',
        },
        TEST_MATERIAL,
        '2024-12-06T15:46:41.234Z',
      );
      const expectedKey = `max:life:${tc.updateType}:9007199254740992:1733500001234`;
      expect(decodedLife.event.subject).toBe('9007199254740993');
      expect(decodedLife.event.chatAddress).toBe('9007199254740992');
      expect(decodedLife.event.permissionChange).toBe(tc.expectedPermission);
      expect(decodedLife.event.externalEventId).toBe(expectedKey);
      expect(dedupeKeyForMaxEvent(decodedLife.event, decodedLife.metadata)).toBe(expectedKey);
    }
  });

  it('отклоняет дублирующиеся ключи, дробные int64 ID и значения вне знакового int64', () => {
    expect(() => parseMaxJsonLossless('{"user_id":1,"user_id":2}')).toThrow(MaxJsonError);
    expect(() => parseMaxJsonLossless('{"user_id":12.5}')).toThrow(MaxJsonError);
    expect(() => parseMaxJsonLossless('{"sender":{"id":1e20}}')).toThrow(MaxJsonError);

    const maxInt64 = parseMaxJsonLossless('{"sender":{"user_id":9223372036854775807}}') as {
      sender: { user_id: string };
    };
    const minInt64 = parseMaxJsonLossless('{"sender":{"user_id":-9223372036854775808}}') as {
      sender: { user_id: string };
    };
    expect(maxInt64.sender.user_id).toBe('9223372036854775807');
    expect(minInt64.sender.user_id).toBe('-9223372036854775808');

    expect(() =>
      parseMaxJsonLossless('{"sender":{"user_id":9223372036854775808}}'),
    ).toThrow(expect.objectContaining({ code: 'MALFORMED_INT64_ID' }));
    expect(() =>
      parseMaxJsonLossless('{"sender":{"user_id":-9223372036854775809}}'),
    ).toThrow(expect.objectContaining({ code: 'MALFORMED_INT64_ID' }));

    const strMax = parseMaxJsonLossless('{"sender":{"user_id":"9223372036854775807"}}') as {
      sender: { user_id: string };
    };
    const strMin = parseMaxJsonLossless('{"sender":{"user_id":"-9223372036854775808"}}') as {
      sender: { user_id: string };
    };
    expect(strMax.sender.user_id).toBe('9223372036854775807');
    expect(strMin.sender.user_id).toBe('-9223372036854775808');

    expect(() =>
      parseMaxJsonLossless('{"sender":{"user_id":"9223372036854775808"}}'),
    ).toThrow(expect.objectContaining({ code: 'MALFORMED_INT64_ID' }));
    expect(() =>
      parseMaxJsonLossless('{"sender":{"user_id":"-9223372036854775809"}}'),
    ).toThrow(expect.objectContaining({ code: 'MALFORMED_INT64_ID' }));
  });

  it('жёстко разделяет мс Bot API и секунды Mini App без эвристики > 1e12', () => {
    expect(parseMaxBotTimestampMs(1_733_500_000_123)).toBe(1_733_500_000_123);
    expect(() => parseMaxBotTimestampMs(1_733_500_000)).toThrow(MaxTimestampError);

    expect(parseMaxMiniAppUnixSeconds('1733500000')).toBe(1_733_500_000);
    // `WebApp.requestContact()` в клиенте MAX присылает authDate в МИЛЛИСЕКУНДАХ
    // (13 цифр; живой прогон 09.12.2026, веб и Android) — нормализуем к секундам.
    expect(parseMaxMiniAppUnixSeconds('1733500000123')).toBe(1_733_500_000);
    expect(parseMaxMiniAppUnixSeconds(1_733_500_000_123)).toBe(1_733_500_000);
    // Сырое значение сохраняется для HMAC: подпись клиента считается над ним.
    expect(parseMaxMiniAppTimestamp('1733500000123')).toEqual({ raw: '1733500000123', seconds: 1_733_500_000 });
    // Прочие длины по-прежнему отклоняются.
    expect(() => parseMaxMiniAppUnixSeconds('173350000')).toThrow(MaxTimestampError);
    expect(() => parseMaxMiniAppUnixSeconds('173350000012')).toThrow(MaxTimestampError);
  });

  it('webhook HTTP: 401 на неверный секрет, 413 на тело > 256 KiB, 403 на SUSPENDED, 404 на неизвестный, 200 на валидный', async () => {
    const handled: string[] = [];
    let currentState: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE';
    const deps: MaxWebhookHttpDeps = {
      resolveConnection: (id) => (id === CONNECTION_ID ? { material: TEST_MATERIAL, state: currentState } : null),
      handleEvent: (ev) => { handled.push(ev.externalEventId); return Promise.resolve(); },
      miniAppContactVerifier: {
        verifyAndNormalizeContact: () => Promise.resolve({ kind: 'REFUSED', subject: '1' }),
      },
      expectedEnvironment: 'SYNTHETIC',
    };

    const validBody = Buffer.from(`{
      "update_type": "message_created",
      "timestamp": 1733500000500,
      "message": {
        "timestamp": 1733500000500,
        "sender": { "user_id": 9007199254740993 },
        "recipient": { "chat_id": 9007199254740995, "chat_type": "dialog" },
        "body": { "mid": "mid-http-1", "text": "Проверка" }
      }
    }`, 'utf8');

    // 401 на неверный X-Max-Bot-Api-Secret
    const badSecret = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': 'wrong-secret' },
      body: validBody,
    });
    await handleMaxWebhookHttpRequest(deps, { connectionId: CONNECTION_ID, req: badSecret.req, res: badSecret.res });
    expect(badSecret.result.status).toBe(401);

    // 413 на тело > 256 KiB до разбора JSON
    const hugeBody = Buffer.alloc(MAX_WEBHOOK_BODY_LIMIT_BYTES + 1, 0x20);
    const tooBig = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: hugeBody,
    });
    await handleMaxWebhookHttpRequest(deps, { connectionId: CONNECTION_ID, req: tooBig.req, res: tooBig.res });
    expect(tooBig.result.status).toBe(413);

    // 403 на SUSPENDED (никогда 503)
    currentState = 'SUSPENDED';
    const suspended = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: validBody,
    });
    await handleMaxWebhookHttpRequest(deps, { connectionId: CONNECTION_ID, req: suspended.req, res: suspended.res });
    expect(suspended.result.status).toBe(403);

    // 404 на неизвестный connectionId
    currentState = 'ACTIVE';
    const unknown = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: validBody,
    });
    await handleMaxWebhookHttpRequest(deps, {
      connectionId: '22222222-2222-4222-8222-222222222222',
      req: unknown.req,
      res: unknown.res,
    });
    expect(unknown.result.status).toBe(404);

    // 200 на валидный запрос
    const ok = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: validBody,
    });
    await handleMaxWebhookHttpRequest(deps, { connectionId: CONNECTION_ID, req: ok.req, res: ok.res });
    expect(ok.result.status).toBe(200);
    expect(JSON.parse(ok.result.text)).toEqual({ ok: true });
    expect(handled).toEqual(['mid-http-1']);
  });

  it('аудит-регрессия: строгий int64/null-proto JSON, SCHEMA_UNSUPPORTED вместо TypeError, дубликат заголовка секрета, 503 и ended-stream 400', async () => {
    for (const badInt64 of ['{"user_id":{}}', '{"user":{"id":[1]}}', '{"user_id":-0}', '{"user_id":"-0"}']) {
      expect(() => parseMaxJsonLossless(badInt64)).toThrow(
        expect.objectContaining({ code: 'MALFORMED_INT64_ID' }),
      );
    }
    expect(() => parseMaxJsonLossless('{"user_id":nul}')).toThrow(
      expect.objectContaining({ code: 'SYNTAX_ERROR' }),
    );
    expect(Object.getPrototypeOf(parseMaxJsonLossless('{}'))).toBeNull();

    const expectCodecUnsupported = (body: Buffer | string): void => {
      let caught: unknown;
      try {
        decodeMaxWebhookEnvelope(
          {
            connectionId: CONNECTION_ID,
            headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
            body: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
            sourceAddress: '127.0.0.1',
          },
          TEST_MATERIAL,
          '2024-12-06T15:46:41.000Z',
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MaxCodecError);
      expect((caught as MaxCodecError).code).toBe('SCHEMA_UNSUPPORTED');
    };

    const msgBase = (extraBody: string, recipientJson = '{"chat_id":9007199254740995,"chat_type":"dialog"}'): string =>
      `{"update_type":"message_created","timestamp":1733500000123,"message":{"timestamp":1733500000123,"sender":{"user_id":9007199254740993},"recipient":${recipientJson},"body":{"mid":"mid-reg-1",${extraBody}}}}`;

    expectCodecUnsupported(msgBase('"attachments":[null]'));
    expectCodecUnsupported(msgBase('"attachments":"bad"'));
    expectCodecUnsupported(msgBase('"attachments":[{"type":"contact","payload":null}]'));
    expectCodecUnsupported(
      msgBase('"attachments":[{"type":"contact","payload":{"vcf_info":"a"}},{"type":"contact","payload":{"vcf_info":"b"}}]'),
    );
    expectCodecUnsupported(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]));
    expectCodecUnsupported(msgBase('"text":"hi"', '123'));
    expectCodecUnsupported(
      '{"update_type":"message_callback","timestamp":1733500001111,"chat_id":9007199254740992,"callback":{"callback_id":"cb-sec","timestamp":1733500001,"user":{"user_id":9007199254740993}}}',
    );

    const cbWithoutMessage = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(
          '{"update_type":"message_callback","timestamp":1733500001111,"chat_id":9007199254740992,"callback":{"callback_id":"cb-priv","payload":"tok-1","user":{"user_id":9007199254740993}}}',
          'utf8',
        ),
        sourceAddress: '127.0.0.1',
      },
      TEST_MATERIAL,
      '2024-12-06T15:46:41.111Z',
    );
    expect(cbWithoutMessage.metadata.isPrivateChat).toBe(true);

    expect(() => {
      verifyMaxWebhookSecret(
        {
          'X-Max-Bot-Api-Secret': SYNTHETIC_WEBHOOK_SECRET,
          'x-max-bot-api-secret': 'conflicting-secret',
        },
        [SYNTHETIC_WEBHOOK_SECRET],
      );
    }).toThrow(expect.objectContaining({ code: 'SIGNATURE_INVALID' }));

    const failingDeps: MaxWebhookHttpDeps = {
      resolveConnection: () => Promise.reject(new Error('db unavailable')),
      handleEvent: () => Promise.resolve(),
      miniAppContactVerifier: {
        verifyAndNormalizeContact: () => Promise.resolve({ kind: 'REFUSED', subject: '1' }),
      },
      expectedEnvironment: 'SYNTHETIC',
    };
    const unavailable = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: Buffer.from('{"update_type":"bot_started"}', 'utf8'),
    });
    await handleMaxWebhookHttpRequest(failingDeps, {
      connectionId: CONNECTION_ID,
      req: unavailable.req,
      res: unavailable.res,
    });
    expect(unavailable.result.status).toBe(503);
    expect(JSON.parse(unavailable.result.text)).toEqual({ ok: false, code: 'INBOX_UNAVAILABLE' });

    const ended = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
    });
    Object.defineProperty(ended.req, 'readableEnded', { value: true, configurable: true });
    await handleMaxWebhookHttpRequest(failingDeps, {
      connectionId: CONNECTION_ID,
      req: ended.req,
      res: ended.res,
    });
    expect(ended.result.status).toBe(400);
    expect(JSON.parse(ended.result.text)).toEqual({ ok: false, code: 'BAD_REQUEST' });

    // Round 2: whitespace/oversized mid & callback_id, non-string chat_type, message:null/non-object в message_callback
    const r2MalformedBodies = [
      '{"update_type":"message_created","timestamp":1733500000000,"message":{"timestamp":1733500000000,"sender":{"user_id":1},"recipient":{"chat_id":1,"chat_type":"dialog"},"body":{"mid":"   "}}}',
      `{"update_type":"message_created","timestamp":1733500000000,"message":{"timestamp":1733500000000,"sender":{"user_id":1},"recipient":{"chat_id":1,"chat_type":"dialog"},"body":{"mid":"${'x'.repeat(161)}"}}}`,
      '{"update_type":"message_created","timestamp":1733500000000,"message":{"timestamp":1733500000000,"sender":{"user_id":1},"recipient":{"chat_id":1,"chat_type":999},"body":{"mid":"m-bad-ct"}}}',
      '{"update_type":"message_callback","timestamp":1733500000000,"chat_id":1,"callback":{"callback_id":"   ","user":{"user_id":1}}}',
      `{"update_type":"message_callback","timestamp":1733500000000,"chat_id":1,"callback":{"callback_id":"${'c'.repeat(161)}","user":{"user_id":1}}}`,
      '{"update_type":"message_callback","timestamp":1733500000000,"chat_id":1,"message":"bad","callback":{"callback_id":"cb-bad-msg","user":{"user_id":1}}}',
      '{"update_type":"message_callback","timestamp":1733500000000,"chat_id":1,"message":{"recipient":123},"callback":{"callback_id":"cb-bad-rec","user":{"user_id":1}}}',
    ];
    for (const badBody of r2MalformedBodies) {
      expect(() =>
        decodeMaxWebhookEnvelope(
          {
            connectionId: CONNECTION_ID,
            headers: {},
            body: Buffer.from(badBody, 'utf8'),
            sourceAddress: '127.0.0.1',
          },
          TEST_MATERIAL,
          '2026-12-06T00:00:00.000Z',
        ),
      ).toThrow(MaxCodecError);
    }
    const cbNullMsg = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: {},
        body: Buffer.from(
          '{"update_type":"message_callback","timestamp":1733500000000,"chat_id":777,"message":null,"callback":{"callback_id":"cb-null-msg","user":{"user_id":555}}}',
          'utf8',
        ),
        sourceAddress: '127.0.0.1',
      },
      TEST_MATERIAL,
      '2026-12-06T00:00:00.000Z',
    );
    expect(cbNullMsg.metadata.isPrivateChat).toBe(true);

    // Аудит P07-MAX: message_callback с update.message без recipient.chat_type считается приватным диалогом
    const cbNoChatType = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: {},
        body: Buffer.from(
          '{"update_type":"message_callback","timestamp":1733500000000,"message":{"recipient":{"chat_id":777}},"callback":{"callback_id":"cb-no-ct","user":{"user_id":555}}}',
          'utf8',
        ),
        sourceAddress: '127.0.0.1',
      },
      TEST_MATERIAL,
      '2026-12-06T00:00:00.000Z',
    );
    expect(cbNoChatType.metadata.isPrivateChat).toBe(true);

    // Дубликат X-Max-Bot-Api-Secret через headersDistinct отклоняется с 401 и Pragma: no-cache
    const dupSecret = makeFakeReqRes({
      headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
      body: Buffer.from('{"update_type":"bot_started","timestamp":1733500000000,"chat_id":1,"user":{"user_id":1}}', 'utf8'),
    });
    (dupSecret.req as unknown as { headersDistinct: Record<string, string[]> }).headersDistinct = {
      'x-max-bot-api-secret': [SYNTHETIC_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET],
    };
    await handleMaxWebhookHttpRequest(
      {
        resolveConnection: () => ({ material: TEST_MATERIAL, state: 'ACTIVE' }),
        handleEvent: () => Promise.resolve(),
        miniAppContactVerifier: {
          verifyAndNormalizeContact: () => Promise.reject(new Error('unused')),
        },
        expectedEnvironment: 'SYNTHETIC',
      },
      { connectionId: CONNECTION_ID, req: dupSecret.req, res: dupSecret.res },
    );
    expect(dupSecret.result.status).toBe(401);
    expect(dupSecret.result.headers['pragma']).toBe('no-cache');
  });

  it('аудит-регрессия R3: /miniapp/contact всегда парсит rawBody через parseMaxJsonLossless, undefined accessToken -> ACCESS_TOKEN_MISSING, mime_type нормализуется', async () => {
    // 1. Даже при наличии parsedBody от Express, /miniapp/contact парсит req.rawBody через parseMaxJsonLossless и отклоняет дубликаты ключей (400).
    const dupJsonRaw = '{"initData":"a","initData":"b","phone":"+79001112233","authDate":1733500000,"hash":"' + 'a'.repeat(64) + '"}';
    const contactReqRes = makeFakeReqRes({
      url: `/channels/max/miniapp/contact/${CONNECTION_ID}`,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(dupJsonRaw, 'utf8'),
    });
    await handleMaxMiniAppContactHttpRequest(
      {
        resolveConnection: () => ({ material: TEST_MATERIAL, state: 'ACTIVE' }),
        handleEvent: () => Promise.resolve(),
        miniAppContactVerifier: {
          verifyAndNormalizeContact: () => Promise.reject(new Error('must not be reached on duplicate keys')),
        },
        expectedEnvironment: 'SYNTHETIC',
      },
      {
        connectionId: CONNECTION_ID,
        req: contactReqRes.req,
        res: contactReqRes.res,
        parsedBody: JSON.parse(dupJsonRaw) as Record<string, unknown>,
      },
    );
    expect(contactReqRes.result.status).toBe(400);

    // 2. Отсутствующий (undefined) accessToken в material выставляет proofError = 'ACCESS_TOKEN_MISSING' на contact.
    const contactRaw = `{
      "update_type": "message_created",
      "timestamp": 1733500000000,
      "message": {
        "timestamp": 1733500000000,
        "sender": { "user_id": 9007199254740993 },
        "recipient": { "chat_id": 9007199254740994, "chat_type": "dialog" },
        "body": {
          "mid": "mid-no-token-contact",
          "attachments": [
            {
              "type": "contact",
              "payload": {
                "vcf_info": "BEGIN:VCARD\\r\\nVERSION:3.0\\r\\nTEL:+79001234567\\r\\nEND:VCARD\\r\\n",
                "hash": "${'0'.repeat(64)}"
              }
            },
            {
              "type": "image",
              "payload": {
                "url": "https://cdn.max.ru/photo.jpg",
                "mime_type": "IMAGE/JPEG; charset=binary"
              }
            }
          ]
        }
      }
    }`;
    const decoded = decodeMaxWebhookEnvelope(
      {
        connectionId: CONNECTION_ID,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(contactRaw, 'utf8'),
        sourceAddress: '127.0.0.1',
      },
      {
        connectionId: CONNECTION_ID,
        provider: 'MAX',
        environment: 'SYNTHETIC',
        activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      },
      '2024-12-06T15:46:40.000Z',
    );
    expect(decoded.event.kind).toBe('CONTACT');
    expect(decoded.event.proof).toBeNull();
    expect(decoded.metadata.proofError).toBe('ACCESS_TOKEN_MISSING');
    expect(decoded.event.attachments[0]?.declaredMime).toBe('image/jpeg');
  });
});

p07DatabaseIntegration('P07-MAX · БД channel_inbox (044) dedupe_key и немедленный D106 scrub', () => {
  let fixture: P07Fixture;
  let connectionId = '';

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
         VALUES ($1, 'MAX', $2, 'SYNTHETIC', 'ACTIVE')`,
        [id, `max-${id.slice(0, 8)}`],
      );
      await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)', [id]);
      return id;
    });
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 30_000);

  it('пишет dedupe_key max:msg:${chatId}:${mid} и затирает proof_*/sender_link_*/text_* в NULL при PROCESSED', async () => {
    const ring = createTestKeyring();
    const repo = new MaxInboxRepository(createChannelInlineCipher(ring));
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nTEL;TYPE=CELL:+79001234567\r\nEND:VCARD';
    const hash = createHmac('sha256', SYNTHETIC_ACCESS_KEY).update(vcf, 'utf8').digest('hex');

    const raw = `{
      "update_type": "message_created",
      "timestamp": 1733500000123,
      "message": {
        "timestamp": 1733500000123,
        "sender": { "user_id": 9007199254740993 },
        "recipient": { "chat_id": 9007199254740995, "chat_type": "dialog" },
        "body": {
          "mid": "mid-db-scrub-1",
          "text": "Секретный адрес",
          "attachments": [{ "type": "contact", "payload": { "vcf_info": ${JSON.stringify(vcf)}, "hash": ${JSON.stringify(hash)} } }]
        }
      }
    }`;
    const decoded = decodeMaxWebhookEnvelope(
      {
        connectionId,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(raw, 'utf8'),
        sourceAddress: '127.0.0.1',
      },
      { ...TEST_MATERIAL, connectionId },
      '2024-12-06T15:46:41.000Z',
    );

    const admissionId = randomUUID();
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.channel_proof_admission_records
         (id, connection_id, external_event_id, policy_version_id, policy_revision,
          proof_issued_at, received_at, valid_until, fresh)
       VALUES ($1, $2, $3, '7f0a0620-0000-4000-8000-000000000001', 1,
               '2024-12-06T15:46:40.123Z', '2024-12-06T15:46:41.000Z', '2024-12-06T16:01:40.123Z', true)`,
      [admissionId, connectionId, decoded.event.externalEventId],
    ));

    const inboxId = await fixture.asRuntime(async (client) => {
      const accepted = await repo.acceptEvent(client, {
        event: decoded.event,
        metadata: decoded.metadata,
        admission: {
          admissionRecordId: admissionId,
          admission: {
            receivedAt: '2024-12-06T15:46:41.000Z',
            validUntil: '2024-12-06T16:01:40.123Z',
            fresh: true,
          },
        },
      });
      expect(accepted.accepted).toBe(true);
      expect(accepted.dedupeKey).toBe('max:msg:9007199254740995:mid-db-scrub-1');
      await repo.markProcessedAndScrub(client, accepted.inboxId, 'PROCESSED');
      return accepted.inboxId;
    });

    const { rows: [row] } = await fixture.migrator.query<Record<string, unknown>>(
      `SELECT state, dedupe_key, pii_scrubbed_at, proof_method, proof_number_cipher,
              sender_link_kind, text_cipher
         FROM foundation.channel_inbox WHERE id = $1`,
      [inboxId],
    );
    expect(row?.['state']).toBe('PROCESSED');
    expect(row?.['dedupe_key']).toBe('max:msg:9007199254740995:mid-db-scrub-1');
    expect(row?.['pii_scrubbed_at']).not.toBeNull();
    expect(row?.['proof_method']).toBeNull();
    expect(row?.['proof_number_cipher']).toBeNull();
    expect(row?.['sender_link_kind']).toBeNull();
    expect(row?.['text_cipher']).toBeNull();
  });

  it('переводит dialog_cleared в channel_inbox.state = IGNORED с pii_scrubbed_at IS NOT NULL и нулём ответов бота', async () => {
    const ring = createTestKeyring();
    const repo = new MaxInboxRepository(createChannelInlineCipher(ring));
    let botApiCalls = 0;
    const client = new MaxBotApiClient({
      fetchImpl: () => {
        botApiCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: 'unexpected' } } })),
        });
      },
    });
    const unexpectedCall = (): Promise<never> => Promise.reject(new Error('unexpected call on dialog_cleared'));

    const service = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...TEST_MATERIAL, connectionId },
      client,
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo: repo,
      builderStore: {
        load: () => Promise.resolve(null),
        save: unexpectedCall,
        scrubOrDelete: () => Promise.resolve(false),
      },
      admitProof: unexpectedCall,
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: unexpectedCall,
        continueHistory: unexpectedCall,
        changeCrossChannelConsent: unexpectedCall,
        confirmNumberPrompt: unexpectedCall,
        submitRequest: unexpectedCall,
        listRequests: unexpectedCall,
        readRequestDetail: unexpectedCall,
        toggleVisibility: unexpectedCall,
        issueGroupInvite: unexpectedCall,
        sendInquiryMessage: unexpectedCall,
      },
    });

    const clearedRaw = `{
      "update_type": "dialog_cleared",
      "timestamp": 1733500009999,
      "chat_id": 9007199254740992,
      "user": { "user_id": 9007199254740993 }
    }`;
    const decoded = decodeMaxWebhookEnvelope(
      {
        connectionId,
        headers: { 'x-max-bot-api-secret': SYNTHETIC_WEBHOOK_SECRET },
        body: Buffer.from(clearedRaw, 'utf8'),
        sourceAddress: '127.0.0.1',
      },
      { ...TEST_MATERIAL, connectionId },
      '2024-12-06T15:46:49.999Z',
    );

    const dispatched = await service.acceptAndDispatch(decoded.event, decoded.metadata);
    await service.whenIdle();
    expect(dispatched.accepted).toBe(true);
    expect(dispatched.duplicate).toBe(false);
    expect(botApiCalls).toBe(0);

    const { rows: [row] } = await fixture.migrator.query<Record<string, unknown>>(
      `SELECT state, dedupe_key, processed_at, pii_scrubbed_at
         FROM foundation.channel_inbox
        WHERE id = $1`,
      [dispatched.inboxId],
    );
    expect(row?.['state']).toBe('IGNORED');
    expect(row?.['dedupe_key']).toBe('max:life:dialog_cleared:9007199254740992:1733500009999');
    expect(row?.['processed_at']).not.toBeNull();
    expect(row?.['pii_scrubbed_at']).not.toBeNull();

    // Повторная доставка того же dialog_cleared дедуплицируется без ответов бота.
    const dup = await service.acceptAndDispatch(decoded.event, decoded.metadata);
    await service.whenIdle();
    expect(dup.accepted).toBe(false);
    expect(dup.duplicate).toBe(true);
    expect(botApiCalls).toBe(0);
  });
});
