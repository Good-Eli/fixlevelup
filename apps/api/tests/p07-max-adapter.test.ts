/**
 * P07-MAX · приёмочный тест исходящего адаптера `MaxChannelAdapter` (`P07-05`),
 * транспорта `platform-api2.max.ru`, адресации `?user_id=`, двойной проверки ответа,
 * раздельных лимитов `30 rps` / `2 msg/s` и событий жизненного цикла `ALLOWED` / `DENIED`
 * (docs/P07-MAX-CONTRACT.md §7, §8).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboundMessage, SendRoute } from '@fixlevelup/p03-contracts/p07';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { bold, plain, userText } from '../src/channels/shared/typography.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import {
  createMaxTCompositionModule,
  MAX_ADAPTER_CAPABILITIES,
  MAX_MINIAPP_FILES_DEPS,
  MAX_WEBHOOK_HTTP_DEPS,
  MaxBotApiClient,
  MaxBotApiError,
  MaxChannelAdapter,
  MaxChannelModule,
  MaxInboxRepository,
  MaxRateLimiter,
  renderOutboundMaxBody,
  type MaxFetchRequestInit,
} from '../src/channels/max/index.js';
import { createTestClientFileLedger, createTestKeyring, createTestRevocationJournal } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CONNECTION_ID = '33333333-3333-4333-8333-333333333333';
const SYNTHETIC_ACCESS_KEY = 'synthetic-max-access-key-v1';
const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-max-webhook-secret-v1';

const MATERIAL: ConnectionSecretMaterial = {
  connectionId: CONNECTION_ID,
  provider: 'MAX',
  environment: 'SYNTHETIC',
  activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
  accessToken: SYNTHETIC_ACCESS_KEY,
};

function makeRoute(userId = '9007199254740993'): SendRoute {
  return {
    provider: 'MAX',
    connectionId: CONNECTION_ID,
    endpointId: '44444444-4444-4444-8444-444444444444',
    address: userId,
    purpose: 'SERVICE',
    routingGeneration: 1,
    idempotencyRef: 'notif-1',
  };
}

function makeMessage(bodyText: string): OutboundMessage {
  return {
    templateCode: 'STATUS_CHANGED',
    templateVersion: 1,
    body: new TextEncoder().encode(bodyText),
    actionTokens: [],
    reconciliationKey: 'rec-1',
  };
}

describe('P07-MAX · OutboundChannelAdapter и транспорт Bot API', () => {
  it('объявляет точные capabilities и доставляет через POST /messages?user_id=...&disable_link_preview=true', async () => {
    const calls: { url: string; init: MaxFetchRequestInit }[] = [];
    const client = new MaxBotApiClient({
      fetchImpl: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: 'mid-out-1' } } })),
        });
      },
    });
    const adapter = new MaxChannelAdapter({ material: MATERIAL, client });

    expect(adapter.capabilities()).toEqual(MAX_ADAPTER_CAPABILITIES);
    expect(adapter.capabilities().contactProof.methods).toEqual(['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT']);
    expect(adapter.capabilities().deliveryStatusQuery).toBe(false);

    // Декодирование микро-AST FormattedText JSON с экранированием пользовательского ввода.
    const astBody = JSON.stringify([bold('Заявка #12'), plain(': '), userText('Bosch [test](https://evil.invalid)')]);
    const res = await adapter.send(makeRoute('9007199254740993'), makeMessage(astBody));
    expect(res).toEqual({
      outcome: 'SENT',
      externalMessageId: 'mid-out-1',
      retryAfterMs: null,
      failureKind: null,
    });

    expect(calls).toHaveLength(1);
    const sent = calls[0];
    if (!sent) { throw new Error('expected call'); }
    expect(sent.url).toBe('https://platform-api2.max.ru/messages?user_id=9007199254740993&disable_link_preview=true');
    expect(sent.init.method).toBe('POST');
    expect(sent.init.redirect).toBe('error');
    expect(sent.init.headers['Authorization']).toBe(SYNTHETIC_ACCESS_KEY);
    // Токен никогда не попадает в URL.
    expect(sent.url).not.toContain(SYNTHETIC_ACCESS_KEY);
    const parsedBody = JSON.parse(sent.init.body ?? '{}') as { text: string; format: string };
    expect(parsedBody.format).toBe('markdown');
    expect(parsedBody.text).toContain('**Заявка #12**');
    expect(parsedBody.text).toContain('\\[test\\]\\(https://evil.invalid\\)');

    // Plain UTF-8 fallback для синтетических шаблонов T.
    const plainRes = await adapter.send(makeRoute('9007199254740999'), makeMessage('Заявка A-1: статус ACCEPTED'));
    expect(plainRes.outcome).toBe('SENT');
  });

  it('ловит HTTP 200 + body.success === false и классифицирует BLOCKED / RATE_LIMIT и не-JSON ошибки (502/429/403)', async () => {
    let mode: 'blocked' | 'rate' | 'html502' | 'text429' | 'text403' = 'blocked';
    const logged: string[] = [];
    const client = new MaxBotApiClient({
      fetchImpl: () => {
        if (mode === 'html502') {
          return Promise.resolve({
            ok: false,
            status: 502,
            text: () => Promise.resolve('<html><head><title>502 Bad Gateway</title></head><body>502 Bad Gateway</body></html>'),
          });
        }
        if (mode === 'text429') {
          return Promise.resolve({
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '5' }),
            text: () => Promise.resolve('Too Many Requests'),
          });
        }
        if (mode === 'text403') {
          return Promise.resolve({
            ok: false,
            status: 403,
            text: () => Promise.resolve('Forbidden'),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify(
            mode === 'blocked'
              ? { success: false, code: 'bot.blocked', message: 'User blocked the bot' }
              : { success: false, code: 'too.many.requests', message: 'Slow down' },
          )),
        });
      },
    });
    const adapter = new MaxChannelAdapter({
      material: MATERIAL,
      client,
      logger: { event: (e) => { logged.push(e); } },
    });

    const blocked = await adapter.send(makeRoute('1001'), makeMessage('hi'));
    expect(blocked).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'BLOCKED',
    });
    expect(logged).toEqual(['channel_outbound_blocked']);

    mode = 'rate';
    const rateLimited = await adapter.send(makeRoute('1002'), makeMessage('hi'));
    expect(rateLimited.outcome).toBe('FAILED');
    expect(rateLimited.failureKind).toBe('RATE_LIMIT');

    // Не-JSON тела ошибок (HTML 502, plain-text 429, plain-text 403) классифицируются по HTTP-статусу, а НЕ как UNKNOWN_OUTCOME
    mode = 'html502';
    const badGateway = await adapter.send(makeRoute('1003'), makeMessage('hi'));
    expect(badGateway.outcome).toBe('FAILED');
    expect(badGateway.failureKind).toBe('TEMPORARY');
    expect(badGateway.failureKind).not.toBe('UNKNOWN_OUTCOME');

    mode = 'text429';
    const plainRate = await adapter.send(makeRoute('1004'), makeMessage('hi'));
    expect(plainRate.outcome).toBe('FAILED');
    expect(plainRate.failureKind).toBe('RATE_LIMIT');
    expect(plainRate.retryAfterMs).toBe(5_000);
    expect(plainRate.failureKind).not.toBe('UNKNOWN_OUTCOME');

    mode = 'text403';
    const plainForbidden = await adapter.send(makeRoute('1005'), makeMessage('hi'));
    expect(plainForbidden.outcome).toBe('FAILED');
    expect(plainForbidden.failureKind).toBe('BLOCKED');
    expect(plainForbidden.failureKind).not.toBe('UNKNOWN_OUTCOME');
    expect(logged).toEqual(['channel_outbound_blocked', 'channel_outbound_blocked']);
  });

  it('отклоняет HTTP 200 + { success: false } в PUT /messages и POST /answers (P3-3)', async () => {
    const calls: { url: string; method: string }[] = [];
    let responseBody: Record<string, unknown> = { success: false, code: 'message.not.found', message: 'Not found' };
    const client = new MaxBotApiClient({
      fetchImpl: (url, init) => {
        calls.push({ url, method: init.method });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify(responseBody)),
        });
      },
    });
    const adapter = new MaxChannelAdapter({ material: MATERIAL, client });

    // PUT /messages?message_id=... при HTTP 200 + { success: false }
    await expect(
      client.editMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        messageId: 'mid-edit-1',
        payload: { text: 'Обновлено', format: 'markdown' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError
      && error.code === 'NOT_FOUND'
      && error.httpStatus === 200
      && error.apiCode === 'message.not.found',
    );

    responseBody = { success: false, code: 'bot.blocked', message: 'User blocked the bot' };
    await expect(
      client.editMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        messageId: 'mid-edit-2',
        payload: { text: 'Обновлено', format: 'markdown' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError && error.code === 'BLOCKED' && error.httpStatus === 200,
    );

    // POST /answers?callback_id=... (и через client.answerCallback, и через adapter.answerCallback)
    responseBody = { success: false, code: 'too.many.requests', message: 'Slow down' };
    await expect(
      client.answerCallback({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        callbackId: 'cb-ans-1',
        payload: { notification: 'Готово' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError
      && error.code === 'RATE_LIMIT'
      && error.httpStatus === 200
      && error.apiCode === 'too.many.requests',
    );

    responseBody = { success: false, message: 'Unhandled logical failure' };
    await expect(
      adapter.answerCallback(MATERIAL, 'cb-ans-2', { text: 'Ок' }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError && error.code === 'TEMPORARY' && error.httpStatus === 200,
    );

    expect(calls).toEqual([
      { method: 'PUT', url: 'https://platform-api2.max.ru/messages?message_id=mid-edit-1' },
      { method: 'PUT', url: 'https://platform-api2.max.ru/messages?message_id=mid-edit-2' },
      { method: 'POST', url: 'https://platform-api2.max.ru/answers?callback_id=cb-ans-1' },
      { method: 'POST', url: 'https://platform-api2.max.ru/answers?callback_id=cb-ans-2' },
    ]);
  });

  it('соблюдает раздельные лимиты 2 msg/s на получателя и 30 rps глобально на бота', async () => {
    let now = 1_700_000_000_000;
    const limiter = new MaxRateLimiter({ nowMs: () => now });
    const client = new MaxBotApiClient({
      rateLimiter: limiter,
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-${String(now)}` } } })),
      }),
    });
    const adapter = new MaxChannelAdapter({ material: MATERIAL, client });

    // На одного user_id разрешено ровно 2 msg/s, 3-й сразу даёт локальный RATE_LIMIT без сети.
    expect((await adapter.send(makeRoute('7001'), makeMessage('1'))).outcome).toBe('SENT');
    expect((await adapter.send(makeRoute('7001'), makeMessage('2'))).outcome).toBe('SENT');
    const thirdSameUser = await adapter.send(makeRoute('7001'), makeMessage('3'));
    expect(thirdSameUser.outcome).toBe('FAILED');
    expect(thirdSameUser.failureKind).toBe('RATE_LIMIT');
    expect(thirdSameUser.retryAfterMs).toBeGreaterThan(0);

    // Другие получатели продолжают отправлять до глобального порога 30 rps (2 уже потрачены, осталось 28).
    for (let i = 0; i < 28; i += 1) {
      const ok = await adapter.send(makeRoute(`800${String(i)}`), makeMessage('x'));
      expect(ok.outcome).toBe('SENT');
    }
    const overGlobal = await adapter.send(makeRoute('9999'), makeMessage('overflow'));
    expect(overGlobal.outcome).toBe('FAILED');
    expect(overGlobal.failureKind).toBe('RATE_LIMIT');

    // Через 1 секунду бакеты восполняются.
    now += 1_000;
    expect((await adapter.send(makeRoute('7001'), makeMessage('4'))).outcome).toBe('SENT');
  });

  it('возвращает TEMPORARY при maintenance = true без сетевых вызовов', async () => {
    let networkCalls = 0;
    const client = new MaxBotApiClient({
      fetchImpl: () => {
        networkCalls += 1;
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{}') });
      },
    });
    const adapter = new MaxChannelAdapter({
      material: MATERIAL,
      client,
      config: { maintenance: true },
    });
    const res = await adapter.send(makeRoute('7001'), makeMessage('test'));
    expect(res.outcome).toBe('FAILED');
    expect(res.failureKind).toBe('TEMPORARY');
    expect(networkCalls).toBe(0);
  });

  it('аудит-регрессия: UTF-8/surrogate-safe усечение <= 4000 байт, HTTP 200 message:null / user.blocked / too.many.requests и строгая среда в createMaxTCompositionModule', async () => {
    const cyrillicOut = renderOutboundMaxBody(new TextEncoder().encode('Ж'.repeat(2500)));
    expect(Buffer.byteLength(cyrillicOut, 'utf8')).toBeLessThanOrEqual(4000);

    const emojiOut = renderOutboundMaxBody(new TextEncoder().encode('🔧'.repeat(1200)));
    expect(Buffer.byteLength(emojiOut, 'utf8')).toBeLessThanOrEqual(4000);
    expect(Buffer.from(emojiOut, 'utf8').toString('utf8')).toBe(emojiOut);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiOut)).toBe(false);

    let mode: 'nullMsg' | 'userBlocked' | 'tooMany' = 'nullMsg';
    const client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: () => {
        const payload = mode === 'nullMsg'
          ? { success: true, message: null }
          : mode === 'userBlocked'
            ? { success: false, code: 'user.blocked' }
            : { success: false, message: 'too.many.requests' };
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify(payload)),
        });
      },
    });

    await expect(
      client.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        userId: '9007199254740993',
        payload: { text: 'hi', format: 'markdown' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError && error.code === 'UNKNOWN_OUTCOME',
    );

    mode = 'userBlocked';
    await expect(
      client.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        userId: '9007199254740993',
        payload: { text: 'hi', format: 'markdown' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError && error.code === 'BLOCKED',
    );

    mode = 'tooMany';
    await expect(
      client.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        userId: '9007199254740993',
        payload: { text: 'hi', format: 'markdown' },
      }),
    ).rejects.toSatisfy((error: unknown) =>
      error instanceof MaxBotApiError && error.code === 'RATE_LIMIT',
    );

    const baseCompInput = {
      pool: { connect: () => Promise.reject(new Error('unused')) },
      revocationGate: new RevocationRuntimeGate(),
      revocationJournal: createTestRevocationJournal(),
      clientFileLedger: createTestClientFileLedger(),
      logger: new SafeLogger('api'),
    };
    const syntheticConnectionsJson = JSON.stringify([
      {
        connectionId: CONNECTION_ID,
        environment: 'SYNTHETIC',
        accessToken: SYNTHETIC_ACCESS_KEY,
        activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      },
    ]);

    try {
      expect(() =>
        createMaxTCompositionModule({
          ...baseCompInput,
          env: {
            NODE_ENV: 'test',
            FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE',
            FIXLEVELUP_MAX_CONNECTIONS_JSON: syntheticConnectionsJson,
          },
        }),
      ).toThrow();

      expect(() =>
        createMaxTCompositionModule({
          ...baseCompInput,
          env: { NODE_ENV: 'production' },
        }),
      ).toThrow();

      const prodEmptyMod = createMaxTCompositionModule({
        ...baseCompInput,
        env: { NODE_ENV: 'production', FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      });
      const extractExpectedEnv = (token: symbol): unknown => {
        for (const p of prodEmptyMod.providers ?? []) {
          if (typeof p === 'object' && 'provide' in p && p.provide === token && 'useValue' in p) {
            const val: unknown = p.useValue;
            if (typeof val === 'object' && val !== null && 'expectedEnvironment' in val) {
              return (val as { readonly expectedEnvironment: unknown }).expectedEnvironment;
            }
          }
        }
        return undefined;
      };
      expect(extractExpectedEnv(MAX_WEBHOOK_HTTP_DEPS)).toBe('SYNTHETIC');
      expect(extractExpectedEnv(MAX_MINIAPP_FILES_DEPS)).toBe('SYNTHETIC');
    } finally {
      MaxChannelModule.unregister();
    }

    // Аудит P07-MAX: точная классификация rate_limit, отказ на CR/LF в токене, не-объектный JSON 200 и ремонт Markdown при усечении
    const moderateErrClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 100, dialogRps: 100 }),
      fetchImpl: () => Promise.resolve({
        ok: false,
        status: 400,
        text: () => Promise.resolve(JSON.stringify({ success: false, code: 'moderate.rejected' })),
      }),
    });
    await expect(
      moderateErrClient.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        userId: '1',
        payload: { text: 'test', format: 'markdown' },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MaxBotApiError && err.code === 'PERMANENT');

    await expect(
      moderateErrClient.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: `${SYNTHETIC_ACCESS_KEY}\r\nX-Injected: 1`,
        userId: '1',
        payload: { text: 'test', format: 'markdown' },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MaxBotApiError && err.code === 'PERMANENT');

    const array200Client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 100, dialogRps: 100 }),
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve('[]'),
      }),
    });
    await expect(
      array200Client.editMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        messageId: 'm-1',
        payload: { text: 'hi', format: 'markdown' },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MaxBotApiError && err.code === 'UNKNOWN_OUTCOME');

    const escapedOversize = renderOutboundMaxBody(Buffer.from('*'.repeat(3000), 'utf8'));
    expect(Buffer.byteLength(escapedOversize, 'utf8')).toBeLessThanOrEqual(4000);
    expect(escapedOversize.endsWith('…')).toBe(true);
    expect(escapedOversize.endsWith('\\…')).toBe(false);
  });

  it('аудит-регрессия R3: длинный FormattedText JSON не утекает сырым JSON, Markdown-закрыватели корректны, resolveMaterial подхватывает ротацию', async () => {
    // 1. Валидный FormattedText JSON > 4096 символов усекается без утечки сырого JSON.
    const hugeAstJson = JSON.stringify([{ kind: 'plain', text: 'А'.repeat(4200) }]);
    const renderedHuge = renderOutboundMaxBody(Buffer.from(hugeAstJson, 'utf8'));
    expect(renderedHuge.startsWith('[')).toBe(false);
    expect(renderedHuge.includes('"kind"')).toBe(false);
    expect(Buffer.byteLength(renderedHuge, 'utf8')).toBeLessThanOrEqual(4000);
    expect(renderedHuge.endsWith('…')).toBe(true);

    // 2. Экранирование FormattedText > 4096 символов усекается до 4000 байт без TOO_LONG.
    const starAstJson = JSON.stringify([{ kind: 'plain', text: '*'.repeat(2500) }]);
    const renderedStars = renderOutboundMaxBody(Buffer.from(starAstJson, 'utf8'));
    expect(Buffer.byteLength(renderedStars, 'utf8')).toBeLessThanOrEqual(4000);
    expect(renderedStars.endsWith('…')).toBe(true);

    // 3. Экранированная обратная кавычка внутри code-спана и ссылка со `*` не создают лишних закрывателей.
    const codeWithBacktickJson = JSON.stringify([
      { kind: 'code', text: 'a`b' },
      { kind: 'plain', text: ' ' },
      { kind: 'link', text: 'сайт', url: 'https://fixlevelup.ru/?q=*a' },
      { kind: 'plain', text: ' ' },
      { kind: 'bold', text: 'Б'.repeat(2100) },
    ]);
    const renderedCode = renderOutboundMaxBody(Buffer.from(codeWithBacktickJson, 'utf8'));
    expect(Buffer.byteLength(renderedCode, 'utf8')).toBeLessThanOrEqual(4000);
    expect(renderedCode.includes('***…')).toBe(false);
    expect(renderedCode.endsWith('**…')).toBe(true);

    // 4. Заранее отменённый AbortSignal не расходует квоту MaxRateLimiter.
    const limiter = new MaxRateLimiter({ globalRps: 1, dialogRps: 1, nowMs: () => 10_000 });
    let fetchCalls = 0;
    const abortClient = new MaxBotApiClient({
      rateLimiter: limiter,
      fetchImpl: () => {
        fetchCalls += 1;
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"success":true,"message":{"body":{"mid":"m-ok"}}}') });
      },
    });
    const ac = new AbortController();
    ac.abort();
    await expect(
      abortClient.sendUserMessage({
        connectionId: CONNECTION_ID,
        accessToken: SYNTHETIC_ACCESS_KEY,
        userId: 'u-abort',
        payload: { text: 'test', format: 'markdown' },
        signal: ac.signal,
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MaxBotApiError && err.code === 'UNKNOWN_OUTCOME');
    expect(fetchCalls).toBe(0);
    const afterAbort = await abortClient.sendUserMessage({
      connectionId: CONNECTION_ID,
      accessToken: SYNTHETIC_ACCESS_KEY,
      userId: 'u-abort',
      payload: { text: 'ok', format: 'markdown' },
    });
    expect(afterAbort.messageId).toBe('m-ok');

    // 5. resolveMaterial в MaxChannelAdapter подхватывает ротацию accessToken без пересоздания адаптера.
    const seenTokens: string[] = [];
    let currentToken = 'synthetic-max-token-rev1';
    const rotatingClient = new MaxBotApiClient({
      fetchImpl: (_url, init) => {
        seenTokens.push(init.headers['Authorization'] ?? '');
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"success":true,"message":{"body":{"mid":"m-rot"}}}') });
      },
    });
    const rotatingAdapter = new MaxChannelAdapter({
      material: { ...MATERIAL, accessToken: currentToken },
      resolveMaterial: () => ({ ...MATERIAL, accessToken: currentToken }),
      client: rotatingClient,
    });
    await rotatingAdapter.send(makeRoute('u-rot'), makeMessage('rev1'));
    currentToken = 'synthetic-max-token-rev2';
    await rotatingAdapter.send(makeRoute('u-rot'), makeMessage('rev2'));
    expect(seenTokens).toEqual(['synthetic-max-token-rev1', 'synthetic-max-token-rev2']);
  });
});

p07DatabaseIntegration('P07-MAX · БД жизненный цикл bot_stopped/bot_started под p07_endpoint_lock_key', () => {
  let fixture: P07Fixture;
  let connectionId = '';

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
         VALUES ($1, 'MAX', $2, 'SYNTHETIC', 'ACTIVE')`,
        [id, `max-perm-${id.slice(0, 8)}`],
      );
      await client.query('INSERT INTO foundation.channel_connection_controls (connection_id) VALUES ($1)', [id]);
      return id;
    });
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 30_000);

  it('переключает ALLOWED -> DENIED (bot_stopped) -> ALLOWED -> DENIED (dialog_removed) с row_version + 1 и не отзывает channel_endpoints', async () => {
    const repo = new MaxInboxRepository(createChannelInlineCipher(createTestKeyring()));
    const subject = '9007199254740997';

    const first = await fixture.asRuntime((client) =>
      repo.applyLifecyclePermission(client, {
        connectionId,
        subject,
        updateType: 'bot_started',
        timestampMs: 1_733_500_001_000,
      }),
    );
    expect(first.applied).toBe(true);
    expect(first.event?.permissionState).toBe('ALLOWED');
    expect(first.event?.rowVersion).toBe(1n);

    const second = await fixture.asRuntime((client) =>
      repo.applyLifecyclePermission(client, {
        connectionId,
        subject,
        updateType: 'bot_stopped',
        timestampMs: 1_733_500_002_000,
      }),
    );
    expect(second.applied).toBe(true);
    expect(second.event?.permissionState).toBe('DENIED');
    expect(second.event?.rowVersion).toBe(2n);

    const third = await fixture.asRuntime((client) =>
      repo.applyLifecyclePermission(client, {
        connectionId,
        subject,
        updateType: 'bot_started',
        timestampMs: 1_733_500_003_000,
      }),
    );
    expect(third.applied).toBe(true);
    expect(third.event?.permissionState).toBe('ALLOWED');
    expect(third.event?.rowVersion).toBe(3n);

    const fourth = await fixture.asRuntime((client) =>
      repo.applyLifecyclePermission(client, {
        connectionId,
        subject,
        updateType: 'dialog_removed',
        timestampMs: 1_733_500_004_000,
      }),
    );
    expect(fourth.applied).toBe(true);
    expect(fourth.event?.permissionState).toBe('DENIED');
    expect(fourth.event?.rowVersion).toBe(4n);

    const { rows: [perm] } = await fixture.migrator.query<{ permission_state: string; row_version: string }>(
      `SELECT permission_state, row_version::text AS row_version
         FROM foundation.channel_endpoint_permissions
        WHERE endpoint_id = $1`,
      [first.endpointId],
    );
    expect(perm).toEqual({ permission_state: 'DENIED', row_version: '4' });

    const { rows: [ep] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_endpoints WHERE id = $1',
      [first.endpointId],
    );
    expect(ep?.state).toBe('ACTIVE');
  });

  it('пишет DENIED (source_kind = SEND_BLOCKED_403) в БД при HTTP 200 + bot.blocked в adapter.send', async () => {
    const repo = new MaxInboxRepository(createChannelInlineCipher(createTestKeyring()));
    const subject = '9007199254740998';

    const started = await fixture.asRuntime((client) =>
      repo.applyLifecyclePermission(client, {
        connectionId,
        subject,
        updateType: 'bot_started',
        timestampMs: 1_733_500_010_000,
      }),
    );
    expect(started.applied).toBe(true);
    expect(started.event?.permissionState).toBe('ALLOWED');
    expect(started.event?.rowVersion).toBe(1n);

    const client = new MaxBotApiClient({
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          success: false,
          code: 'bot.blocked',
          message: 'User blocked the bot',
        })),
      }),
    });
    const adapter = new MaxChannelAdapter({
      material: { ...MATERIAL, connectionId },
      client,
      pool: fixture.runtime,
    });

    const route: SendRoute = {
      ...makeRoute(subject),
      connectionId,
      endpointId: started.endpointId,
    };
    const sendRes = await adapter.send(route, makeMessage('Проверка блокировки outbox'));
    expect(sendRes).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'BLOCKED',
    });

    const { rows: [perm] } = await fixture.migrator.query<{
      permission_state: string;
      row_version: string;
      last_event_id: string;
    }>(
      `SELECT permission_state, row_version::text AS row_version, last_event_id
         FROM foundation.channel_endpoint_permissions
        WHERE endpoint_id = $1`,
      [started.endpointId],
    );
    expect(perm?.permission_state).toBe('DENIED');
    expect(perm?.row_version).toBe('2');

    const { rows: [ev] } = await fixture.migrator.query<{
      permission_state: string;
      source_kind: string;
    }>(
      `SELECT permission_state, source_kind
         FROM foundation.channel_permission_events
        WHERE id = $1`,
      [perm?.last_event_id],
    );
    expect(ev).toEqual({ permission_state: 'DENIED', source_kind: 'SEND_BLOCKED_403' });

    const { rows: [ep] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_endpoints WHERE id = $1',
      [started.endpointId],
    );
    expect(ep?.state).toBe('ACTIVE');
  });
});
