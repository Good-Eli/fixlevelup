/**
 * P07-VK · приёмочный тест исходящего адаптера `VkChannelAdapter` (`P07-05`),
 * прав связи `message_allow` / `message_deny` с микросекундной защитой от
 * позднего повтора поверх `channels/shared/endpoints.ts`, реактивных `901`/`902`/`7`,
 * `CHANNEL_MAINTENANCE` -> `'DEFER'` в Phase A `notifications/handler.ts`,
 * детерминированного `random_id`, `format_data` и `verifyVkLaunchParams`
 * (docs/P07-VK-CONTRACT.md §6–§8, §10).
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutboundMessage, SendRoute } from '@fixlevelup/p03-contracts/p07';
import { bold, plain, userText } from '../src/channels/shared/typography.js';
import {
  VK_CHANNEL_ADAPTER,
  VK_D105_ADAPTER_CAPABILITIES,
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  VK_WEBHOOK_HTTP_DEPS,
  VkApiError,
  VkBotApiClient,
  VkChannelAdapter,
  VkChannelModule,
  VkCodecError,
  VkInboxRepository,
  VkLivingCardService,
  computeVkRandomId,
  createVkAdapterCapabilities,
  createVkReadinessProbe,
  createVkTCompositionModule,
  decodeVkCallbackEnvelope,
  formatVkOutboundBody,
  verifyVkLaunchParams,
  type VkConnectionConfig,
  type VkFetchRequestInit,
  type VkFormatData,
  type VkWebhookHttpDeps,
} from '../src/channels/vk/index.js';
import type { ConnectionSecretProviderPort } from '../src/channels/live/secret-provider.js';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { routeFamilyPolicyFor } from '../src/runtime/route-family.js';
import { SafeLogger, type TechnicalEvent } from '../src/runtime/safe-logger.js';
import { checkPrimaryCommunicationRight } from '../src/notifications/routing.js';
import { createTestKeyring, seedChannelConnection } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-vk-adapter-webhook-secret';
const SYNTHETIC_ACCESS_TOKEN = 'synthetic-vk-adapter-access-token';
const SYNTHETIC_APP_SECRET = 'synthetic-vk-app-secret-v1';
const EXPECTED_APP_ID = '51900001';
const GROUP_ID = '444555666';

function signVkLaunchParams(
  pairs: readonly [string, string][],
  appSecret: string,
): string {
  const encodeRfc3986 = (v: string): string =>
    encodeURIComponent(v).replace(/[!'()*]/gu, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  const vkPairs = pairs.filter(([k]) => k.startsWith('vk_')).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonical = vkPairs.map(([k, v]) => `${k}=${encodeRfc3986(v)}`).join('&');
  const sign = createHmac('sha256', appSecret).update(canonical, 'utf8').digest('base64url');
  return [...pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeRfc3986(v)}`), `sign=${sign}`].join('&');
}

function makeConfig(connectionId: string, overrides?: Partial<VkConnectionConfig>): VkConnectionConfig {
  return {
    connectionId,
    environment: 'SYNTHETIC',
    groupId: GROUP_ID,
    activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
    confirmationToken: 'syn-confirm-tok',
    apiVersion: '5.199',
    accessToken: SYNTHETIC_ACCESS_TOKEN,
    webPublicOrigin: 'https://fixlevelup.example',
    miniappOrigin: 'https://app.fixlevelup.example',
    expectedAppId: EXPECTED_APP_ID,
    appSecret: SYNTHETIC_APP_SECRET,
    vkContactProofEnabled: false,
    ...overrides,
  };
}

function makeRoute(connectionId: string, userId = '900100200'): SendRoute {
  return {
    provider: 'VK',
    connectionId,
    endpointId: '44444444-4444-4444-8444-444444444444',
    address: userId,
    purpose: 'SERVICE',
    routingGeneration: 1,
    idempotencyRef: 'notif-vk-1',
  };
}

function makeMessage(bodyText: string): OutboundMessage {
  return {
    templateCode: 'STATUS_CHANGED',
    templateVersion: 1,
    body: new TextEncoder().encode(bodyText),
    actionTokens: [],
    reconciliationKey: 'rec-vk-1',
  };
}

describe('P07-VK · OutboundChannelAdapter, random_id, format_data, ошибки VK и verifyVkLaunchParams', () => {
  it('объявляет VK_D105_ADAPTER_CAPABILITIES и переключает contactProof через createVkAdapterCapabilities', () => {
    expect(VK_D105_ADAPTER_CAPABILITIES.provider).toBe('VK');
    expect(VK_D105_ADAPTER_CAPABILITIES.contactProof.available).toBe(false);
    expect(VK_D105_ADAPTER_CAPABILITIES.contactProof.methods).toEqual([]);
    expect(VK_D105_ADAPTER_CAPABILITIES.deliveryStatusQuery).toBe(false);
    expect(VK_D105_ADAPTER_CAPABILITIES.send).toEqual({ maxBytes: 4096, idempotency: 'PLATFORM_ID' });

    const activeCaps = createVkAdapterCapabilities({ vkContactProofEnabled: true });
    expect(activeCaps.contactProof.available).toBe(true);
    expect(activeCaps.contactProof.methods).toEqual(['VK_MINIAPP_CONTACT']);
  });

  it('вычисляет детерминированный ненулевой int32 random_id и стабильно заполняет format_data', async () => {
    const connectionId = '33333333-3333-4333-8333-333333333333';
    const r1 = computeVkRandomId(connectionId, 'notif-vk-1');
    const r2 = computeVkRandomId(connectionId, 'notif-vk-1');
    expect(r1).toBe(r2);
    expect(r1).not.toBe(0);
    expect(Number.isSafeInteger(r1)).toBe(true);
    expect(r1).toBeGreaterThanOrEqual(-2_147_483_648);
    expect(r1).toBeLessThanOrEqual(2_147_483_647);

    const calls: { url: string; params: Record<string, string>; init: VkFetchRequestInit }[] = [];
    const client = new VkBotApiClient({
      fetchImpl: (url, init) => {
        const params = Object.fromEntries(new URLSearchParams(init.body).entries());
        calls.push({ url, params, init });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({
            response: [{ peer_id: Number(params['peer_ids']), message_id: 77701, conversation_message_id: 1 }],
          })),
        });
      },
    });
    const adapter = new VkChannelAdapter({ config: makeConfig(connectionId), client });

    // 1. Микро-AST FormattedText JSON
    const astBody = JSON.stringify([bold('Заявка #12'), plain(': '), userText('Samsung **test** `code`')]);
    const astResult = await adapter.send(makeRoute(connectionId, '123456'), makeMessage(astBody));
    expect(astResult).toEqual({
      outcome: 'SENT',
      externalMessageId: '77701',
      retryAfterMs: null,
      failureKind: null,
    });
    expect(calls[0]?.url).toBe('https://api.vk.com/method/messages.send');
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.params['peer_ids']).toBe('123456');
    expect(calls[0]?.params['random_id']).toBe(String(computeVkRandomId(connectionId, 'notif-vk-1')));
    const astFormat = JSON.parse(calls[0]?.params['format_data'] ?? '{}') as VkFormatData;
    expect(astFormat).toEqual({ version: 1, items: [{ type: 'bold', offset: 0, length: 10 }] });

    // 2. Plain текст (даже с сырым Markdown от пользователя) -> [bold('FixLevelUp'), userText('\n' + boundedPlainText)]
    const longPlain = `**текст** _курсив_ ${'Я'.repeat(5000)}`;
    const plainResult = await adapter.send(makeRoute(connectionId, '123456'), makeMessage(longPlain));
    expect(plainResult.outcome).toBe('SENT');
    const plainMsg = calls[1]?.params['message'] ?? '';
    expect(plainMsg.startsWith('FixLevelUp\n')).toBe(true);
    expect(plainMsg.length).toBe(4096);
    expect(plainMsg.endsWith('…')).toBe(true);
    const plainFormat = JSON.parse(calls[1]?.params['format_data'] ?? '{}') as VkFormatData;
    expect(plainFormat).toEqual({ version: 1, items: [{ type: 'bold', offset: 0, length: 10 }] });

    // 3. Пустое тело -> PERMANENT без вызова сети
    const beforeEmpty = calls.length;
    const emptyRes = await adapter.send(makeRoute(connectionId, '123456'), makeMessage('   '));
    expect(emptyRes).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'PERMANENT',
    });
    expect(calls).toHaveLength(beforeEmpty);

    // 4. queryDelivery всегда 'UNKNOWN'
    await expect(adapter.queryDelivery()).resolves.toBe('UNKNOWN');
  });

  it('не раскрывает сырой JSON при отказе TOO_LONG или UNSAFE_LINK у FormattedText AST и возвращает PERMANENT', async () => {
    const connectionId = '33333333-3333-4333-8333-333333333333';
    const oversizedAst = JSON.stringify([bold('A'.repeat(2000)), plain('B'.repeat(2097))]);
    expect(formatVkOutboundBody(new TextEncoder().encode(oversizedAst))).toBeNull();

    const unsafeLinkAst = JSON.stringify([{ kind: 'link', text: 'Открыть', url: 'http://insecure.example' }]);
    expect(formatVkOutboundBody(new TextEncoder().encode(unsafeLinkAst))).toBeNull();

    const calls: string[] = [];
    const client = new VkBotApiClient({
      fetchImpl: (url) => {
        calls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({
            response: [{ peer_id: 123456, message_id: 77702, conversation_message_id: 2 }],
          })),
        });
      },
    });
    const adapter = new VkChannelAdapter({ config: makeConfig(connectionId), client });
    const resTooLong = await adapter.send(makeRoute(connectionId, '123456'), makeMessage(oversizedAst));
    expect(resTooLong).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'PERMANENT',
    });
    const resUnsafeLink = await adapter.send(makeRoute(connectionId, '123456'), makeMessage(unsafeLinkAst));
    expect(resUnsafeLink).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'PERMANENT',
    });
    expect(calls).toHaveLength(0);
  });

  it('verifyWebhook отклоняет > 256 KiB (PAYLOAD_TOO_LARGE), а parseEnvelope + answerCallback согласованы по actionToken (вкл. двоеточия в event_id)', async () => {
    const connectionId = '33333333-3333-4333-8333-333333333333';
    const answerCalls: Record<string, string>[] = [];
    const client = new VkBotApiClient({
      fetchImpl: (_url, init) => {
        answerCalls.push(Object.fromEntries(new URLSearchParams(init.body).entries()));
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ response: 1 })),
        });
      },
    });
    const adapter = new VkChannelAdapter({ config: makeConfig(connectionId), client });
    const material: ConnectionSecretMaterial = {
      connectionId,
      provider: 'VK',
      environment: 'SYNTHETIC',
      activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      groupId: GROUP_ID,
      confirmationToken: 'syn-confirm-tok',
      accessToken: SYNTHETIC_ACCESS_TOKEN,
    };

    const oversized = Buffer.alloc(VK_WEBHOOK_BODY_LIMIT_BYTES + 1, 0x20);
    await expect(
      adapter.verifyWebhook({ connectionId, headers: {}, body: oversized, sourceAddress: '127.0.0.1' }, material),
    ).rejects.toThrow(VkCodecError);
    await expect(
      adapter.verifyWebhook({ connectionId, headers: {}, body: oversized, sourceAddress: '127.0.0.1' }, material),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });

    const cbBody = Buffer.from(JSON.stringify({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'evt-cb-colons-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: 777001,
        peer_id: 777001,
        event_id: 'vk:cb:1',
        payload: { v: 1, a: 'HELP', t: 'ui-tok-1234567890123456' },
      },
    }), 'utf8');
    const parsedEvent = await adapter.parseEnvelope(
      { connectionId, headers: {}, body: cbBody, sourceAddress: '127.0.0.1' },
      material,
      '2026-12-06T12:00:00.000Z',
    );
    expect(parsedEvent.actionToken).toBe('vk:cb:1');
    await adapter.answerCallback(material, parsedEvent.actionToken ?? '', { text: 'Готово' });
    expect(answerCalls[0]).toMatchObject({
      event_id: 'vk:cb:1',
      user_id: '777001',
      peer_id: '777001',
    });

    await adapter.answerCallback(material, 'vk:cb:2:777002:777002', { text: 'Ок' });
    expect(answerCalls[1]).toMatchObject({
      event_id: 'vk:cb:2',
      user_id: '777002',
      peer_id: '777002',
    });

    await expect(
      adapter.answerCallback(material, 'unknown-bare-token', { text: 'Ок' }),
    ).rejects.toThrow(VkApiError);
    await expect(
      adapter.answerCallback(material, 'unknown-bare-token', { text: 'Ок' }),
    ).rejects.toMatchObject({ code: 'PERMANENT', apiCode: 'VK_ANSWER_REQUIRES_EVENT_USER_PEER' });
  });

  it('разрешает secretRef из env и secretProvider, а также fail-closed требует FIXLEVELUP_CHANNEL_ENVIRONMENT', async () => {
    const connId = randomUUID();
    const mockClient = {
      query: (sql: string) => {
        if (sql.includes('FROM foundation.channel_connections')) {
          return Promise.resolve({
            rows: [{ state: 'ACTIVE', environment: 'SYNTHETIC', maintenance: false, latest_secret_ref: 'env:vk_test_conn_secret' }],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const mockPool: Pick<Pool, 'connect'> = {
      connect: () => Promise.resolve(mockClient),
    };
    const logger = new SafeLogger('api');

    const secretPayload = JSON.stringify({
      groupId: GROUP_ID,
      confirmationToken: 'secret-ref-confirm-1',
      accessToken: 'secret-ref-access-1',
      activeWebhookSecrets: ['secret-ref-wh-1'],
      appSecret: SYNTHETIC_APP_SECRET,
    });
    const envKeyringSpec = {
      kek: [{ keyId: 'vk-test-kek', secretHex: 'a'.repeat(64) }],
      hmac: [{ keyId: 'vk-test-hmac', secretHex: 'b'.repeat(64) }],
      activeKekId: 'vk-test-kek',
      activeHmacKeyId: 'vk-test-hmac',
    };
    const envWithSecretRef: NodeJS.ProcessEnv = {
      FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC',
      FIXLEVELUP_VK_KEYRING_JSON: JSON.stringify(envKeyringSpec),
      FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
        connectionId: connId,
        environment: 'SYNTHETIC',
        secretRef: 'env:vk_test_conn_secret',
        expectedAppId: EXPECTED_APP_ID,
      }]),
      VK_TEST_CONN_SECRET: secretPayload,
    };

    const makeCustomMaterial = (input: {
      readonly connectionId: string;
      readonly environment: 'SYNTHETIC' | 'LIVE';
    }) => ({
      connectionId: input.connectionId,
      provider: 'VK' as const,
      environment: input.environment,
      groupId: GROUP_ID,
      confirmationToken: 'runtime-rotated-confirm',
      accessToken: 'runtime-rotated-access',
      activeWebhookSecrets: ['runtime-rotated-wh'] as const,
    });
    const customProvider: ConnectionSecretProviderPort = {
      resolve: (input) => Promise.resolve(makeCustomMaterial(input)),
      resolveSync: (input) => makeCustomMaterial(input),
    };

    VkChannelModule.unregister();
    try {
      const mod = createVkTCompositionModule({
        pool: mockPool,
        env: envWithSecretRef,
        logger,
        secretProvider: customProvider,
      });
      const ref = await Test.createTestingModule({ imports: [mod] }).compile();
      const app = ref.createNestApplication();
      await app.init();
      try {
        const webhookDeps = app.get<VkWebhookHttpDeps>(VK_WEBHOOK_HTTP_DEPS);
        const resolved = await webhookDeps.resolveConnection(connId);
        expect(resolved?.config.groupId).toBe(GROUP_ID);
        expect(resolved?.config.confirmationToken).toBe('runtime-rotated-confirm');
        expect(resolved?.config.activeWebhookSecrets).toEqual(['runtime-rotated-wh']);
      } finally {
        await app.close();
      }
    } finally {
      VkChannelModule.unregister();
    }

    // Default env secretRef resolution (without custom secretProvider) and uppercase connectionId normalization
    VkChannelModule.unregister();
    try {
      const upperConnId = connId.toUpperCase();
      const modDefault = createVkTCompositionModule({
        pool: mockPool,
        env: {
          ...envWithSecretRef,
          FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
            connectionId: upperConnId,
            environment: 'SYNTHETIC',
            secretRef: 'env:vk_test_conn_secret',
          }]),
        },
        logger,
      });
      const refDefault = await Test.createTestingModule({ imports: [modDefault] }).compile();
      const appDefault = refDefault.createNestApplication();
      await appDefault.init();
      try {
        const webhookDeps = appDefault.get<VkWebhookHttpDeps>(VK_WEBHOOK_HTTP_DEPS);
        const resolved = await webhookDeps.resolveConnection(upperConnId);
        expect(resolved?.config.connectionId).toBe(connId.toLowerCase());
        expect(resolved?.config.confirmationToken).toBe('secret-ref-confirm-1');
      } finally {
        await appDefault.close();
      }
    } finally {
      VkChannelModule.unregister();
    }

    // Fail-closed: custom secretProvider without resolveSync -> error
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: envWithSecretRef,
        logger,
        secretProvider: {
          resolve: (input) => Promise.resolve(makeCustomMaterial(input)),
        },
      }),
    ).toThrow(/resolveSync/);

    // Fail-closed: NODE_ENV=production без FIXLEVELUP_CHANNEL_ENVIRONMENT -> ошибка
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: { NODE_ENV: 'production' },
        logger,
      }),
    ).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT is required when NODE_ENV=production/);

    // Fail-closed: LIVE-подключение без FIXLEVELUP_CHANNEL_ENVIRONMENT -> ошибка (без молчаливого вывода LIVE)
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: {
          FIXLEVELUP_VK_KEYRING_JSON: JSON.stringify(envKeyringSpec),
          FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
            connectionId: connId,
            environment: 'LIVE',
            groupId: GROUP_ID,
            webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
            confirmationToken: 'live-confirm',
            accessToken: SYNTHETIC_ACCESS_TOKEN,
          }]),
        },
        logger,
      }),
    ).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT=LIVE is required for LIVE VK connections/);

    // Fail-closed: невалидное значение FIXLEVELUP_CHANNEL_ENVIRONMENT
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'STAGING' },
        logger,
      }),
    ).toThrow(/Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT/);

    // Fail-closed: ни secretRef, ни inline credentials
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: {
          FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC',
          FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
            connectionId: connId,
            environment: 'SYNTHETIC',
          }]),
        },
        logger,
      }),
    ).toThrow(/missing secretRef or credentials/);

    // Fail-closed: невалидный secretRef по SECRET_REF_PATTERN
    expect(() =>
      createVkTCompositionModule({
        pool: mockPool,
        env: {
          FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC',
          FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
            connectionId: connId,
            environment: 'SYNTHETIC',
            secretRef: 'bad ref with spaces',
          }]),
        },
        logger,
      }),
    ).toThrow(/\.secretRef/);
  });

  it('VkChannelModule отслеживает живые инстансы (activeModuleInstances), триммит FIXLEVELUP_CHANNEL_ENVIRONMENT и фолбэчит пустые origin', async () => {
    const connId = randomUUID();
    const mockClient = {
      query: (sql: string) => {
        if (sql.includes('FROM foundation.channel_connections')) {
          return Promise.resolve({
            rows: [{ state: 'ACTIVE', environment: 'SYNTHETIC', maintenance: false, latest_secret_ref: null }],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const mockPool: Pick<Pool, 'connect'> = {
      connect: () => Promise.resolve(mockClient),
    };
    const logger = new SafeLogger('api');
    const env = {
      FIXLEVELUP_CHANNEL_ENVIRONMENT: '  SYNTHETIC  ',
      FIXLEVELUP_WEB_ORIGIN: '   ',
      FIXLEVELUP_MINIAPP_ORIGIN: '',
    };
    const overrides = {
      keyring: createTestKeyring(),
      connections: [{
        connectionId: connId,
        environment: 'SYNTHETIC' as const,
        groupId: GROUP_ID,
        webhookSecret: SYNTHETIC_WEBHOOK_SECRET,
        confirmationToken: 'syn-confirm',
        accessToken: SYNTHETIC_ACCESS_TOKEN,
      }],
    };

    VkChannelModule.unregister();
    try {
      const mod1 = createVkTCompositionModule({ pool: mockPool, env, logger, overrides });
      const mod2 = createVkTCompositionModule({ pool: mockPool, env, logger, overrides });
      const ref1 = await Test.createTestingModule({ imports: [mod1] }).compile();
      const ref2 = await Test.createTestingModule({ imports: [mod2] }).compile();
      const app1 = ref1.createNestApplication();
      const app2 = ref2.createNestApplication();
      await app1.init();
      await app2.init();

      const webhookDeps = app1.get<VkWebhookHttpDeps>(VK_WEBHOOK_HTTP_DEPS);
      const resolved = await webhookDeps.resolveConnection(connId);
      expect(resolved?.config.webPublicOrigin).toBe('https://fixlevelup.ru');
      expect(resolved?.config.miniappOrigin).toBe('https://app.fixlevelup.ru');
      expect(app1.get(VK_CHANNEL_ADAPTER)).toBeDefined();

      expect(routeFamilyPolicyFor('/channels/vk/callback')).toBeDefined();
      await app1.close();
      expect(routeFamilyPolicyFor('/channels/vk/callback')).toBeDefined();
      await app2.close();
      expect(routeFamilyPolicyFor('/channels/vk/callback')).toBeUndefined();
      expect(routeFamilyPolicyFor('/api/v1/channels/vk/miniapp/files')).toBeUndefined();
    } finally {
      VkChannelModule.unregister();
    }
  });

  it('классифицирует ошибки VK API (6/9/429 -> RATE_LIMIT, 1/10/5xx -> TEMPORARY, 5/100/917 -> PERMANENT, timeout -> UNKNOWN)', async () => {
    const connectionId = '33333333-3333-4333-8333-333333333333';
    let mode: 'vk6' | 'vk9' | 'http429' | 'vk1' | 'vk10' | 'http502' | 'vk5' | 'vk100' | 'vk917' | 'network' = 'vk6';

    const client = new VkBotApiClient({
      fetchImpl: () => {
        if (mode === 'network') {
          return Promise.reject(new DOMException('The operation was aborted', 'AbortError'));
        }
        if (mode === 'http429') {
          return Promise.resolve({
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '7' }),
            text: () => Promise.resolve('Too Many Requests'),
          });
        }
        if (mode === 'http502') {
          return Promise.resolve({
            ok: false,
            status: 502,
            text: () => Promise.resolve('<html>502 Bad Gateway</html>'),
          });
        }
        const vkCode = mode === 'vk6'
          ? 6
          : mode === 'vk9'
            ? 9
            : mode === 'vk1'
              ? 1
              : mode === 'vk10'
                ? 10
                : mode === 'vk5'
                  ? 5
                  : mode === 'vk100'
                    ? 100
                    : 917;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ error: { error_code: vkCode, error_msg: 'err' } })),
        });
      },
    });
    const adapter = new VkChannelAdapter({ config: makeConfig(connectionId), client });

    mode = 'vk6';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'RATE_LIMIT', retryAfterMs: 2000,
    });
    mode = 'vk9';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'RATE_LIMIT',
    });
    mode = 'http429';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'RATE_LIMIT', retryAfterMs: 7000,
    });
    mode = 'vk1';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'TEMPORARY', retryAfterMs: 5000,
    });
    mode = 'vk10';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'TEMPORARY', retryAfterMs: 5000,
    });
    mode = 'http502';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
      outcome: 'FAILED', failureKind: 'TEMPORARY', retryAfterMs: 5000,
    });
    for (const perm of ['vk5', 'vk100', 'vk917'] as const) {
      mode = perm;
      expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toMatchObject({
        outcome: 'FAILED', failureKind: 'PERMANENT', retryAfterMs: null,
      });
    }
    mode = 'network';
    expect(await adapter.send(makeRoute(connectionId), makeMessage('hi'))).toEqual({
      outcome: 'UNKNOWN', externalMessageId: null, retryAfterMs: null, failureKind: 'UNKNOWN_OUTCOME',
    });
  });

  it('verifyVkLaunchParams: RFC 3986 (! \' ( ) * и %20), запрет дублей, проверка vk_app_id и vk_ts', () => {
    const now = new Date('2026-12-06T12:00:00.000Z');
    const nowSec = Math.floor(now.getTime() / 1000);

    const validQuery = signVkLaunchParams([
      ['vk_app_id', EXPECTED_APP_ID],
      ['vk_user_id', '991122'],
      ['vk_ts', String(nowSec - 120)],
      ['vk_platform', "desktop web !'()*"],
      ['ref', 'ignored-by-vk-sign'],
    ], SYNTHETIC_APP_SECRET);

    const verified = verifyVkLaunchParams({
      rawQuery: `?${validQuery}`,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    });
    expect(verified).not.toBeNull();
    expect(verified?.vkUserId).toBe('991122');
    expect(verified?.vkAppId).toBe(EXPECTED_APP_ID);
    expect(verified?.params['vk_platform']).toBe("desktop web !'()*");

    // Дубль vk_* или sign -> null
    expect(verifyVkLaunchParams({
      rawQuery: `${validQuery}&vk_user_id=1`,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();
    expect(verifyVkLaunchParams({
      rawQuery: `${validQuery}&sign=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();

    // Чужой vk_app_id -> null
    const wrongAppQuery = signVkLaunchParams([
      ['vk_app_id', '99999999'],
      ['vk_user_id', '991122'],
      ['vk_ts', String(nowSec)],
    ], SYNTHETIC_APP_SECRET);
    expect(verifyVkLaunchParams({
      rawQuery: wrongAppQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();

    // Протухший (> 3600 с) и будущий (> 60 с) vk_ts -> null
    const expiredQuery = signVkLaunchParams([
      ['vk_app_id', EXPECTED_APP_ID],
      ['vk_user_id', '991122'],
      ['vk_ts', String(nowSec - 3601)],
    ], SYNTHETIC_APP_SECRET);
    expect(verifyVkLaunchParams({
      rawQuery: expiredQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();

    const futureQuery = signVkLaunchParams([
      ['vk_app_id', EXPECTED_APP_ID],
      ['vk_user_id', '991122'],
      ['vk_ts', String(nowSec + 61)],
    ], SYNTHETIC_APP_SECRET);
    expect(verifyVkLaunchParams({
      rawQuery: futureQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();

    // Подмена vk_user_id в query -> null
    expect(verifyVkLaunchParams({
      rawQuery: validQuery.replace('vk_user_id=991122', 'vk_user_id=991123'),
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
    })).toBeNull();

    // Невалидный ключ vk_* (верхний регистр / пробел / пустой суффикс) -> null
    for (const badKey of ['vk_BadKey', 'vk_bad key', 'vk_']) {
      const badKeyQuery = signVkLaunchParams([
        ['vk_app_id', EXPECTED_APP_ID],
        ['vk_user_id', '991122'],
        ['vk_ts', String(nowSec)],
        [badKey, '1'],
      ], SYNTHETIC_APP_SECRET);
      expect(verifyVkLaunchParams({
        rawQuery: badKeyQuery,
        appSecret: SYNTHETIC_APP_SECRET,
        expectedAppId: EXPECTED_APP_ID,
        now,
      })).toBeNull();
    }

    // Fail-closed на невалидной дате и отрицательных / NaN окнах свежести
    expect(verifyVkLaunchParams({
      rawQuery: validQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now: new Date('invalid'),
    })).toBeNull();
    expect(verifyVkLaunchParams({
      rawQuery: validQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
      maxAgeSeconds: Number.NaN,
    })).toBeNull();
    expect(verifyVkLaunchParams({
      rawQuery: validQuery,
      appSecret: SYNTHETIC_APP_SECRET,
      expectedAppId: EXPECTED_APP_ID,
      now,
      futureSkewSeconds: -1,
    })).toBeNull();
  });

  it('нормализует uppercase route.connectionId / config.connectionId в lowercase при вызове recordVkSendBlocked (BLOCKED 901)', async () => {
    const lowerConnId = '33333333-3333-4333-8333-333333333333';
    const upperConnId = lowerConnId.toUpperCase();
    const endpointId = randomUUID();
    const eventId = randomUUID();
    const now = new Date('2026-12-06T12:00:00.000Z');
    const capturedQueries: { readonly sql: string; readonly params: readonly unknown[] | undefined }[] = [];
    let committed = false;

    const mockClient = {
      query: (sql: string, params?: readonly unknown[]) => {
        capturedQueries.push({ sql, params });
        if (sql === 'COMMIT') {
          committed = true;
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('INSERT INTO foundation.channel_endpoints')) {
          return Promise.resolve({ rows: [{ id: endpointId }] });
        }
        if (sql.includes('SELECT id FROM foundation.channel_endpoints')) {
          return Promise.resolve({ rows: [{ id: endpointId }] });
        }
        if (sql.includes('SELECT t.now_ts AS occurred_at')) {
          return Promise.resolve({ rows: [{ occurred_at: now, epoch_ms: String(now.getTime()) }] });
        }
        if (sql.includes('INSERT INTO foundation.channel_permission_events')) {
          return Promise.resolve({ rows: [{ id: eventId, source_epoch: String(now.getTime()), occurred_at: now }] });
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const mockPool: Pick<Pool, 'connect'> = {
      connect: () => Promise.resolve(mockClient),
    };

    const blockedClient = new VkBotApiClient({
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          response: [{ peer_id: 900100201, error: { code: 901, description: 'blocked' } }],
        })),
      }),
    });
    const adapter = new VkChannelAdapter({
      config: makeConfig(upperConnId),
      client: blockedClient,
      pool: mockPool,
    });
    const sendRes = await adapter.send(makeRoute(upperConnId, '900100201'), makeMessage('Привет'));
    expect(sendRes).toEqual({
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'BLOCKED',
    });
    expect(committed).toBe(true);
    const lockCalls = capturedQueries.filter((q) => q.sql.includes('p07_endpoint_lock_key'));
    expect(lockCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of lockCalls) {
      expect(call.params?.[0]).toBe(lowerConnId);
    }
    const permInsert = capturedQueries.find((q) => q.sql.includes('INSERT INTO foundation.channel_permission_events'));
    expect(permInsert?.params?.[1]).toBe(lowerConnId);
  });

  it('VkBotApiClient.groupsGetById поддерживает формат VK 5.199 ({ groups }) и legacy-массив, и отклоняет пустой/чужой ответ', async () => {
    let responseBody: unknown = { response: { groups: [{ id: Number(GROUP_ID), name: 'FixLevelUp VK' }] } };
    const calls: { url: string; params: Record<string, string>; init: VkFetchRequestInit }[] = [];
    const client = new VkBotApiClient({
      fetchImpl: (url, init) => {
        calls.push({ url, params: Object.fromEntries(new URLSearchParams(init.body).entries()), init });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify(responseBody)),
        });
      },
    });

    const v5199 = await client.groupsGetById({ accessToken: SYNTHETIC_ACCESS_TOKEN, groupId: GROUP_ID });
    expect(v5199).toEqual({ id: Number(GROUP_ID), name: 'FixLevelUp VK' });
    expect(calls[0]?.url).toBe('https://api.vk.com/method/groups.getById');
    expect(calls[0]?.init.redirect).toBe('error');
    expect(calls[0]?.params).toEqual({ group_id: GROUP_ID, v: '5.199' });

    responseBody = { response: [{ id: Number(GROUP_ID), name: 'Legacy Group' }] };
    const legacy = await client.groupsGetById({ accessToken: SYNTHETIC_ACCESS_TOKEN, groupId: GROUP_ID });
    expect(legacy).toEqual({ id: Number(GROUP_ID), name: 'Legacy Group' });

    responseBody = { response: { groups: [] } };
    await expect(
      client.groupsGetById({ accessToken: SYNTHETIC_ACCESS_TOKEN, groupId: GROUP_ID }),
    ).rejects.toMatchObject({ code: 'PERMANENT', apiCode: 'GROUP_NOT_FOUND' });

    responseBody = { response: { groups: [{ id: 999888777, name: 'Foreign' }] } };
    await expect(
      client.groupsGetById({ accessToken: SYNTHETIC_ACCESS_TOKEN, groupId: GROUP_ID }),
    ).rejects.toMatchObject({ code: 'PERMANENT', apiCode: 'VK_GROUP_ID_MISMATCH' });
  });

  it('createVkReadinessProbe выполняет getGroupById (pass/mismatch/transient) и reconcileCallbackServer (add/edit/settings/status)', async () => {
    const targetUrl = 'https://fixlevelup.example/channels/vk/callback/33333333-3333-4333-8333-333333333333';
    const recordedCalls: { method: string; params: Record<string, string> }[] = [];
    let handler: (method: string, params: Record<string, string>) => { ok: boolean; status: number; body: unknown } =
      () => ({ ok: true, status: 200, body: { response: { groups: [{ id: Number(GROUP_ID) }] } } });

    const client = new VkBotApiClient({
      fetchImpl: (url, init) => {
        const method = url.split('/').pop() ?? '';
        const params = Object.fromEntries(new URLSearchParams(init.body).entries());
        recordedCalls.push({ method, params });
        const out = handler(method, params);
        return Promise.resolve({
          ok: out.ok,
          status: out.status,
          text: () => Promise.resolve(JSON.stringify(out.body)),
        });
      },
    });
    const probe = createVkReadinessProbe(client);

    // 1. getGroupById: pass / mismatch / permanent / transient
    await expect(probe.getGroupById({ groupId: GROUP_ID, accessToken: SYNTHETIC_ACCESS_TOKEN })).resolves.toEqual({
      ok: true,
    });

    handler = () => ({ ok: true, status: 200, body: { response: { groups: [{ id: 123456 }] } } });
    await expect(probe.getGroupById({ groupId: GROUP_ID, accessToken: SYNTHETIC_ACCESS_TOKEN })).resolves.toEqual({
      ok: false,
      reasonCode: 'VK_GROUP_ID_MISMATCH',
    });

    handler = () => ({ ok: true, status: 200, body: { error: { error_code: 5, error_msg: 'invalid token' } } });
    await expect(probe.getGroupById({ groupId: GROUP_ID, accessToken: SYNTHETIC_ACCESS_TOKEN })).resolves.toEqual({
      ok: false,
      reasonCode: 'VK_CREDENTIAL_INVALID',
    });

    handler = () => ({ ok: true, status: 200, body: { error: { error_code: 6, error_msg: 'rate limit' } } });
    await expect(probe.getGroupById({ groupId: GROUP_ID, accessToken: SYNTHETIC_ACCESS_TOKEN })).resolves.toEqual({
      ok: false,
      reasonCode: 'VK_CREDENTIAL_PROBE_INDETERMINATE',
      indeterminate: true,
    });

    // 2. reconcileCallbackServer: пустой confirmationToken -> fail-closed без сетевых вызовов
    recordedCalls.length = 0;
    await expect(probe.reconcileCallbackServer({
      groupId: GROUP_ID,
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      confirmationToken: '',
      targetUrl,
      secret: SYNTHETIC_WEBHOOK_SECRET,
    })).resolves.toEqual({ ok: false, reasonCode: 'VK_CONFIRMATION_TOKEN_MISSING' });
    expect(recordedCalls).toHaveLength(0);

    // 3. reconcileCallbackServer: add -> setCallbackSettings (только 4 события, v=5.199) -> confirm ok
    let getServersCall = 0;
    handler = (method) => {
      if (method === 'groups.getCallbackServers') {
        getServersCall += 1;
        return {
          ok: true,
          status: 200,
          body: getServersCall === 1
            ? { response: { count: 0, items: [] } }
            : {
                response: {
                  count: 1,
                  items: [{ id: 77, title: 'FixLevelUp', url: targetUrl, status: 'ok', secret_key: SYNTHETIC_WEBHOOK_SECRET }],
                },
              },
        };
      }
      if (method === 'groups.addCallbackServer') {
        return { ok: true, status: 200, body: { response: { server_id: 77 } } };
      }
      return { ok: true, status: 200, body: { response: 1 } };
    };
    recordedCalls.length = 0;
    await expect(probe.reconcileCallbackServer({
      groupId: GROUP_ID,
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      confirmationToken: 'confirm-tok',
      targetUrl,
      secret: SYNTHETIC_WEBHOOK_SECRET,
    })).resolves.toEqual({ ok: true });
    expect(recordedCalls.map((c) => c.method)).toEqual([
      'groups.getCallbackServers',
      'groups.addCallbackServer',
      'groups.setCallbackSettings',
      'groups.getCallbackServers',
    ]);
    const settingsCall = recordedCalls[2]?.params;
    expect(settingsCall).toEqual({
      group_id: GROUP_ID,
      server_id: '77',
      api_version: '5.199',
      message_new: '1',
      message_event: '1',
      message_allow: '1',
      message_deny: '1',
      v: '5.199',
    });

    // 4. reconcileCallbackServer: существующий сервер с устаревшим secret_key / status -> groups.editCallbackServer
    getServersCall = 0;
    recordedCalls.length = 0;
    handler = (method) => {
      if (method === 'groups.getCallbackServers') {
        getServersCall += 1;
        return {
          ok: true,
          status: 200,
          body: getServersCall === 1
            ? {
                response: {
                  count: 1,
                  items: [{ id: 88, title: 'FixLevelUp', url: targetUrl, status: 'wait', secret_key: 'old-secret' }],
                },
              }
            : {
                response: {
                  count: 1,
                  items: [{ id: 88, title: 'FixLevelUp', url: targetUrl, status: 'ok', secret_key: SYNTHETIC_WEBHOOK_SECRET }],
                },
              },
        };
      }
      return { ok: true, status: 200, body: { response: 1 } };
    };
    await expect(probe.reconcileCallbackServer({
      groupId: GROUP_ID,
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      confirmationToken: 'confirm-tok',
      targetUrl,
      secret: SYNTHETIC_WEBHOOK_SECRET,
    })).resolves.toEqual({ ok: true });
    expect(recordedCalls.map((c) => c.method)).toEqual([
      'groups.getCallbackServers',
      'groups.editCallbackServer',
      'groups.setCallbackSettings',
      'groups.getCallbackServers',
    ]);

    // 5. reconcileCallbackServer: post-reconcile status !== 'ok' -> VK_CALLBACK_NOT_CONFIRMED
    recordedCalls.length = 0;
    handler = (method) => {
      if (method === 'groups.getCallbackServers') {
        return {
          ok: true,
          status: 200,
          body: {
            response: {
              count: 1,
              items: [{ id: 88, title: 'FixLevelUp', url: targetUrl, status: 'failed', secret_key: SYNTHETIC_WEBHOOK_SECRET }],
            },
          },
        };
      }
      return { ok: true, status: 200, body: { response: 1 } };
    };
    await expect(probe.reconcileCallbackServer({
      groupId: GROUP_ID,
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      confirmationToken: 'confirm-tok',
      targetUrl,
      secret: SYNTHETIC_WEBHOOK_SECRET,
    })).resolves.toEqual({ ok: false, reasonCode: 'VK_CALLBACK_NOT_CONFIRMED' });

    // 6. reconcileCallbackServer: transient/network error -> VK_WEBHOOK_PROBE_INDETERMINATE
    handler = () => ({ ok: false, status: 503, body: { error: { error_code: 10, error_msg: 'internal' } } });
    await expect(probe.reconcileCallbackServer({
      groupId: GROUP_ID,
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      confirmationToken: 'confirm-tok',
      targetUrl,
      secret: SYNTHETIC_WEBHOOK_SECRET,
    })).resolves.toEqual({ ok: false, reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE', indeterminate: true });
  });
});

p07DatabaseIntegration('P07-VK · права связи (message_allow/deny, 901/902/7, защита от позднего повтора) и Phase A maintenance DEFER', () => {
  let fixture: P07Fixture | undefined;
  let connectionId = '';
  const ring = createTestKeyring();

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
  }, 120_000);

  afterAll(async () => {
    await fixture?.close();
  }, 30_000);

  it('обрабатывает message_allow / message_deny (вкл. одну миллисекунду), защищает от позднего allow(t1) после deny(t2) и фиксирует 901/902/7 без REVOKED', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const pool = fixture.runtime;
    const cfg = makeConfig(connectionId);
    const service = new VkLivingCardService({
      pool,
      config: cfg,
      client: new VkBotApiClient({
        fetchImpl: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{"response":1}') }),
      }),
      uiActions: createPgUiActionStore(pool),
      inboxRepo: new VkInboxRepository(createChannelInlineCipher(ring)),
      logger: new SafeLogger('api'),
    });

    const dispatchPerm = async (type: 'message_allow' | 'message_deny', eventId: string, userId: number) => {
      const body = Buffer.from(JSON.stringify({
        type,
        group_id: Number(GROUP_ID),
        event_id: eventId,
        secret: SYNTHETIC_WEBHOOK_SECRET,
        v: '5.199',
        object: type === 'message_allow' ? { user_id: userId, key: 'k' } : { user_id: userId },
      }), 'utf8');
      const decoded = decodeVkCallbackEnvelope(
        { connectionId, headers: {}, body, sourceAddress: '127.0.0.1' },
        cfg,
        new Date().toISOString(),
      );
      if (decoded.kind !== 'EVENT') { throw new Error('expected event'); }
      return service.handleVerifiedEvent(decoded.event, decoded.metadata);
    };

    const user1 = 600101;
    // 1. allow -> deny -> allow (в т. ч. внутри одной миллисекунды) без STALE_OR_DUPLICATE_EVENT и 23514
    await dispatchPerm('message_allow', 'perm-allow-1', user1);
    await dispatchPerm('message_deny', 'perm-deny-1', user1);
    await dispatchPerm('message_allow', 'perm-allow-2', user1);

    const permAfterSeq = await pool.query<{
      permission_state: string;
      row_version: string;
      endpoint_state: string;
      chat_address: string;
    }>(
      `SELECT cep.permission_state, cep.row_version::text AS row_version, ce.state AS endpoint_state,
              (SELECT i.chat_address FROM foundation.channel_inbox i
                WHERE i.connection_id = $1::uuid AND i.external_event_id = 'perm-deny-1') AS chat_address
         FROM foundation.channel_endpoints ce
         JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2::varchar`,
      [connectionId, String(user1)],
    );
    expect(permAfterSeq.rows[0]?.permission_state).toBe('ALLOWED');
    expect(Number(permAfterSeq.rows[0]?.row_version)).toBe(3);
    expect(permAfterSeq.rows[0]?.endpoint_state).toBe('ACTIVE');
    expect(permAfterSeq.rows[0]?.chat_address).toBe(String(user1));

    // 2. Поздний повтор: allow(t1) застрял в RECEIVED -> deny(t2 > t1, строго в той же миллисекунде!) зафиксирован -> повтор allow(t1) сохраняет DENIED и закрывает inbox
    const user2 = 600202;
    const allowOldBody = JSON.stringify({
      type: 'message_allow',
      group_id: Number(GROUP_ID),
      event_id: 'perm-stale-allow-t1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: { user_id: user2 },
    });
    const allowSha = createHash('sha256').update(allowOldBody, 'utf8').digest('hex');

    // Сначала фиксируем deny(t2) и убеждаемся, что у него есть суб-миллисекундные микросекунды (> date_trunc('milliseconds', received_at))
    let latestDenyEventId = 'perm-newer-deny-t2';
    await dispatchPerm('message_deny', latestDenyEventId, user2);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { rows: [subMsCheck] } = await pool.query<{ has_sub_ms: boolean }>(
        `SELECT (received_at > date_trunc('milliseconds', received_at)) AS has_sub_ms
           FROM foundation.channel_inbox
          WHERE connection_id = $1::uuid AND external_event_id = $2::varchar`,
        [connectionId, latestDenyEventId],
      );
      if (subMsCheck?.has_sub_ms === true) {
        break;
      }
      latestDenyEventId = `perm-newer-deny-t2-${String(attempt + 1)}`;
      await dispatchPerm('message_deny', latestDenyEventId, user2);
    }

    // Вставляем allow(t1) в RECEIVED ровно на границе той же миллисекунды (date_trunc('milliseconds', t2) < t2)
    await pool.query(
      `INSERT INTO foundation.channel_inbox (
         id, connection_id, environment, subject, chat_address, external_event_id,
         event_kind, dedupe_key, payload_sha256, received_at, state
       )
       SELECT $1::uuid, $2::uuid, 'SYNTHETIC', $3::varchar, $3::varchar, 'perm-stale-allow-t1',
              'PERMISSION', 'vk:perm-stale-allow-t1', $4::varchar,
              date_trunc('milliseconds', deny_i.received_at), 'RECEIVED'
         FROM foundation.channel_inbox deny_i
        WHERE deny_i.connection_id = $2::uuid
          AND deny_i.external_event_id = $5::varchar`,
      [randomUUID(), connectionId, String(user2), allowSha, latestDenyEventId],
    );

    const sameMsCheck = await pool.query<{ same_ms: boolean; strictly_earlier: boolean }>(
      `SELECT (date_trunc('milliseconds', a.received_at) = date_trunc('milliseconds', d.received_at)) AS same_ms,
              (a.received_at < d.received_at) AS strictly_earlier
         FROM foundation.channel_inbox a
         JOIN foundation.channel_inbox d
           ON d.connection_id = a.connection_id AND d.external_event_id = $2::varchar
        WHERE a.connection_id = $1::uuid AND a.external_event_id = 'perm-stale-allow-t1'`,
      [connectionId, latestDenyEventId],
    );
    expect(sameMsCheck.rows[0]).toEqual({ same_ms: true, strictly_earlier: true });

    // Повторная доставка allow(t1) -> НЕ перетирает DENIED, но переводит channel_inbox в PROCESSED
    const decodedRetry = decodeVkCallbackEnvelope(
      { connectionId, headers: {}, body: Buffer.from(allowOldBody, 'utf8'), sourceAddress: '127.0.0.1' },
      cfg,
      new Date().toISOString(),
    );
    if (decodedRetry.kind !== 'EVENT') { throw new Error('expected event'); }
    const retryRes = await service.handleVerifiedEvent(decodedRetry.event, decodedRetry.metadata);
    expect(retryRes.httpStatus).toBe(200);

    const user2State = await pool.query<{
      permission_state: string;
      inbox_state: string;
      pii_scrubbed_at: Date | null;
    }>(
      `SELECT cep.permission_state,
              i.state AS inbox_state,
              i.pii_scrubbed_at
         FROM foundation.channel_endpoints ce
         JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id
         JOIN foundation.channel_inbox i ON i.connection_id = ce.connection_id AND i.external_event_id = 'perm-stale-allow-t1'
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2::varchar`,
      [connectionId, String(user2)],
    );
    expect(user2State.rows[0]?.permission_state).toBe('DENIED');
    expect(user2State.rows[0]?.inbox_state).toBe('PROCESSED');
    expect(user2State.rows[0]?.pii_scrubbed_at).not.toBeNull();

    // 3. Реактивная блокировка 901/902/7 в VkChannelAdapter.send -> ensureChannelEndpoint + SEND_BLOCKED_403 (DENIED, endpoint ACTIVE)
    const user3 = 600303;
    for (const vkCode of [901, 902, 7] as const) {
      const targetUser = String(user3 + vkCode);
      const logged: TechnicalEvent[] = [];
      const blockedClient = new VkBotApiClient({
        fetchImpl: () => Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({
            response: [{ peer_id: Number(targetUser), error: { code: vkCode, description: 'blocked' } }],
          })),
        }),
      });
      const adapter = new VkChannelAdapter({
        config: cfg,
        client: blockedClient,
        pool,
        logger: { event: (ev) => { logged.push(ev); } },
      });
      const sendRes = await adapter.send(makeRoute(vkCode === 901 ? connectionId.toUpperCase() : connectionId, targetUser), makeMessage('Привет'));
      expect(sendRes).toEqual({
        outcome: 'FAILED',
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'BLOCKED',
      });
      expect(logged).toEqual(['channel_outbound_blocked']);

      const reactiveRow = await pool.query<{ permission_state: string; endpoint_state: string; source_kind: string }>(
        `SELECT cep.permission_state, ce.state AS endpoint_state, ev.source_kind
           FROM foundation.channel_endpoints ce
           JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id
           JOIN foundation.channel_permission_events ev ON ev.id = cep.last_event_id
          WHERE ce.connection_id = $1::uuid AND ce.subject = $2::varchar`,
        [connectionId, targetUser],
      );
      expect(reactiveRow.rows[0]).toEqual({
        permission_state: 'DENIED',
        endpoint_state: 'ACTIVE',
        source_kind: 'SEND_BLOCKED_403',
      });
    }
  });

  it('включает maintenance -> Phase A возвращает CHANNEL_MAINTENANCE (DEFER), а VkAdapter.send не проверяет maintenance повторно', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const pool = fixture.runtime;
    const maintConnId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
    const endpointId = randomUUID();

    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = true,
                maintenance_reason = 'test maintenance',
                row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [maintConnId],
      );
    });
    await pool.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
       VALUES ($1::uuid, $2::uuid, '700404', 'ACTIVE')`,
      [endpointId, maintConnId],
    );

    const client = await pool.connect();
    try {
      const { rows: [dbRow] } = await client.query<{
        endpoint_state: 'ACTIVE' | 'REVOKED';
        connection_state: 'ACTIVE' | 'SUSPENDED';
        maintenance: boolean;
      }>(
        `SELECT ce.state AS endpoint_state,
                cc.state AS connection_state,
                coalesce(ctl.maintenance, false) AS maintenance
           FROM foundation.channel_endpoints ce
           JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
           LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
          WHERE ce.id = $1::uuid`,
        [endpointId],
      );
      if (!dbRow) { throw new Error('expected endpoint row'); }
      const right = await checkPrimaryCommunicationRight(
        client,
        {
          bindingState: 'ACTIVE',
          endpointState: dbRow.endpoint_state,
          connectionState: dbRow.connection_state,
          provider: 'VK',
          permissionState: 'ALLOWED',
          connectionMaintenance: dbRow.maintenance,
        },
        null,
      );
      expect(right).toBe('CHANNEL_MAINTENANCE');
    } finally {
      client.release();
    }

    // Сам VkChannelAdapter.send повторно maintenance не проверяет
    const vkClient = new VkBotApiClient({
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({
          response: [{ peer_id: 700404, message_id: 8801, conversation_message_id: 1 }],
        })),
      }),
    });
    const adapter = new VkChannelAdapter({ config: makeConfig(maintConnId), client: vkClient });
    const res = await adapter.send(makeRoute(maintConnId, '700404'), makeMessage('Уведомление'));
    expect(res.outcome).toBe('SENT');
  });
});
