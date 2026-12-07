/**
 * P07-MAX · сквозной HTTP E2E-тест композиции `T` (`createMaxTCompositionModule` +
 * `boundedJson` + `NestApplication` + реальный PostgreSQL + `sharp` + синтетический Bot API).
 *
 * Проверяет все критические стыки приёмки:
 *   1. `boundedJson` отдаёт сырые байты (rawBody) > 4 KiB с сохранением `int64 > 2^53-1`;
 *   2. БД-гейт `channel_connections` fail-closed (неизвестный ID, чужой environment, `SUSPENDED`);
 *   3. восстановление события в `channel_inbox.state = 'RECEIVED'` после сбоя Фазы 2;
 *   4. полный цикл `А2` (каталог из БД, расчёт сметы P04 на Превью, TTL proof = `valid_until`,
 *      атомарный submit + scrub `channel_intake_builder_states`);
 *   5. реальный состав группы `04a` (участники, выпуск приглашения, удаление по `compositionVersion`);
 *   6. 5 маршрутов `/api/v1/channels/max/miniapp/files/*` через HTTP с санитайзером `sharp`
 *      и `Cache-Control: no-store`.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createSharpClientFileSanitizer } from '../src/channels/max/max.module.js';
import {
  createMaxTCompositionModule,
  MAX_CHANNEL_ADAPTER,
  MAX_CHANNEL_ADAPTERS,
  MAX_CONVERSATION_DRAIN,
  MAX_WEBHOOK_HTTP_DEPS,
  MaxBotApiClient,
  MaxChannelAdapter,
  MaxRateLimiter,
  type MaxConfiguredConnectionSpec,
  type MaxWebhookHttpDeps,
} from '../src/channels/max/index.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { createIntakeBuilderDraftState, createIntakeBuilderStore } from '../src/channels/shared/intake-wizard.js';
import { createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import { openClientIntakeDraft } from '../src/files/client-files/draft.js';
import {
  createClientFileIntent,
  processAndPublishClientFile,
  uploadClientFileAttempt,
} from '../src/files/client-files/lifecycle.js';
import type { ClientFilesServicePorts } from '../src/files/client-files/types.js';
import { acceptInvitation } from '../src/history/invitations/service.js';
import { continueHistory, DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import { changeCrossChannelConsent } from '../src/requests/identity/number-change.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import { issueChannelLink, type ChannelLinkPorts } from '../src/requests/intake/channel-link.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { issuePhoneLink, type PreliminaryPorts } from '../src/requests/intake/preliminary.js';
import { requestRow, writeAddress, writeAppliance, writeContact, writePreference } from '../src/requests/intake/store.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import {
  createHistoryAudit,
  createMemoryKeySlots,
  createTestClientFileLedger,
  createTestClientFileStorage,
  createTestKeyring,
  createTestRevocationJournal,
  initReadyGate,
  makeProof,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { seedCatalogBasics } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, seedWaitingRequest, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const WEBHOOK_SECRET = 'synthetic-max-e2e-webhook-secret';
const ACCESS_TOKEN = 'synthetic-max-e2e-access-token';

interface RecordedBotCall {
  readonly method: string;
  readonly url: string;
  readonly payload: {
    readonly text?: string;
    readonly attachments?: readonly {
      readonly type?: string;
      readonly payload?: {
        readonly buttons?: readonly (readonly {
          readonly type?: string;
          readonly text?: string;
          readonly payload?: string;
          readonly url?: string;
        }[])[];
      };
    }[];
  };
}

function extractInlineButtons(call: RecordedBotCall): {
  readonly type: string;
  readonly text: string;
  readonly payload?: string;
}[] {
  const out: { type: string; text: string; payload?: string }[] = [];
  for (const att of call.payload.attachments ?? []) {
    for (const row of att.payload?.buttons ?? []) {
      for (const btn of row) {
        out.push({
          type: btn.type ?? '',
          text: btn.text ?? '',
          ...(btn.payload !== undefined ? { payload: btn.payload } : {}),
        });
      }
    }
  }
  return out;
}

function signInitData(accessToken: string, userId: string, authDateSec: number): string {
  const userJson = `{"id":${userId},"first_name":"Елена"}`;
  const pairs: [string, string][] = [
    ['auth_date', String(authDateSec)],
    ['query_id', 'qry-e2e-1'],
    ['user', userJson],
  ];
  const dataCheckString = pairs
    .slice()
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  return new URLSearchParams([...pairs, ['hash', hash]]).toString();
}

function signMiniAppContact(accessToken: string, userId: string, phoneDigits: string, authDateSec: number): string {
  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const checkString = `authDate=${String(authDateSec)}\nphone=${phoneDigits}\nuserId=${userId}`;
  return createHmac('sha256', secretKey).update(checkString, 'utf8').digest('hex');
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function buildKeyringEnv(ring: ReturnType<typeof createTestKeyring>): string {
  const byPurpose = (p: string) =>
    ring.keys
      .filter((k) => k.purpose === p)
      .map((k) => ({ keyId: k.keyId, secretHex: Buffer.from(k.material).toString('hex') }));
  return JSON.stringify({
    kek: byPurpose('PAYLOAD_KEK'),
    hmac: byPurpose('IDEMPOTENCY_HMAC'),
    numberDigest: byPurpose('NUMBER_DIGEST'),
    preliminaryCode: byPurpose('PRELIMINARY_CODE_HMAC'),
    clientHandle: byPurpose('CLIENT_HANDLE_AEAD'),
    activeKekId: ring.activeKeyId,
    activeHmacKeyId: ring.activeHmacKeyId,
    activeNumberDigestKeyId: ring.activeNumberDigestKeyId,
    activePreliminaryCodeKeyId: ring.activePreliminaryCodeKeyId,
    activeClientHandleKeyId: ring.activeClientHandleKeyId,
  });
}

p07DatabaseIntegration('P07-MAX · сквозной HTTP E2E композиции T', () => {
  let fixture: P07Fixture | undefined;
  let app: INestApplication | undefined;
  let baseUrl = '';
  let drain: () => Promise<void> = () => Promise.resolve();
  let webhookDeps: MaxWebhookHttpDeps | undefined;
  let adaptersMap: ReadonlyMap<string, MaxChannelAdapter> | undefined;
  let defaultAdapter: MaxChannelAdapter | null | undefined;
  let connectionId = '';
  let liveConnectionId = '';
  const botCalls: RecordedBotCall[] = [];
  let msgSeq = 0;

  let brandId = '';
  let categoryId = '';
  let faultId = '';
  let crossConsentVersionId = '';
  const ring = createTestKeyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  const journal = createTestRevocationJournal();
  const storage = createTestClientFileStorage();
  const ledger = createTestClientFileLedger();
  let gate: Awaited<ReturnType<typeof initReadyGate>>;
  let failOnConnectCount = 0;

  function makeSyntheticClient(): MaxBotApiClient {
    return new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        msgSeq += 1;
        const bodyStr = typeof init.body === 'string' ? init.body : '';
        const parsed = (bodyStr ? JSON.parse(bodyStr) : {}) as RecordedBotCall['payload'];
        botCalls.push({ method: init.method, url, payload: parsed });
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: () => Promise.resolve(JSON.stringify({ message: { body: { mid: `bot-msg-${String(msgSeq)}` } } })),
        });
      },
    });
  }

  beforeAll(async () => {
    const fx = await startP07Database();
    fixture = fx;
    gate = await initReadyGate(fx, journal);
    connectionId = await seedChannelConnection(fx, 'MAX', 'SYNTHETIC');
    liveConnectionId = await seedChannelConnection(fx, 'MAX', 'LIVE');

    const basics = await seedCatalogBasics(fx);
    categoryId = basics.categoryId;
    faultId = basics.faultId;

    await fx.basis(async (client) => {
      // CROSS_CHANNEL_IDENTITY CONSENT_FORM для A2 / MAX-01
      const crossDocId = randomUUID();
      crossConsentVersionId = randomUUID();
      await client.query(
        `INSERT INTO foundation.legal_documents (id, purpose, kind) VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
        [crossDocId],
      );
      const body = 'Synthetic CROSS_CHANNEL_IDENTITY consent text for MAX E2E.';
      await client.query(
        `INSERT INTO foundation.legal_document_versions
           (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
         VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'MAX Cross-Channel Consent', $3,
           encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:max-e2e', $4)`,
        [crossConsentVersionId, crossDocId, body, fx.staffId],
      );
      await client.query(
        `UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1`,
        [crossDocId, crossConsentVersionId],
      );

      // Бренд в каталоге
      brandId = randomUUID();
      const brandVersionId = randomUUID();
      await client.query(
        `INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'BRAND', $2)`,
        [brandId, `brd-${brandId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by)
         VALUES ($1, $2, 1, 'BOSCH', $3)`,
        [brandVersionId, brandId, fx.staffId],
      );
      await client.query(
        `UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
        [brandId, brandVersionId],
      );

      // Опубликованная вилка цены P04 для категории + неисправности
      const { rows: [startRow] } = await client.query<{ valid_from: Date }>(
        `SELECT date_trunc('milliseconds', clock_timestamp()) + interval '200 milliseconds' AS valid_from`,
      );
      const validFrom = must(startRow, 'valid_from').valid_from.toISOString();
      const seriesId = randomUUID();
      const estId = randomUUID();
      await client.query(
        `INSERT INTO foundation.public_price_estimate_series (id, city_id, category_id, code, fault_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [seriesId, fx.cityId, categoryId, `est-${seriesId.slice(0, 8)}`, faultId],
      );
      await client.query(
        `INSERT INTO foundation.public_price_estimates
           (id, series_id, city_id, city_version_id, version, source_ref, reviewed_by, valid_from, title, currency,
            min_minor, max_minor, disclaimer)
         VALUES ($1, $2, $3, $4, 1, 'review://synthetic/max-e2e', $5, $6, 'Ремонт течи', 'RUB',
                 150000, 250000, 'Предварительный ориентир')`,
        [estId, seriesId, fx.cityId, fx.cityVersionId, fx.staffId, validFrom],
      );
      await client.query(
        `INSERT INTO foundation.public_price_estimate_periods (version_id, series_id, city_id, valid_from)
         VALUES ($1, $2, $3, $4)`,
        [estId, seriesId, fx.cityId, validFrom],
      );
    });

    const syntheticClient = makeSyntheticClient();

    const connections: readonly MaxConfiguredConnectionSpec[] = [
      { connectionId, environment: 'SYNTHETIC', accessToken: ACCESS_TOKEN, webhookSecret: WEBHOOK_SECRET },
      { connectionId: liveConnectionId, environment: 'SYNTHETIC', accessToken: ACCESS_TOKEN, webhookSecret: WEBHOOK_SECRET },
    ];

    const poolProxy = {
      connect: () => {
        if (failOnConnectCount > 0) {
          failOnConnectCount -= 1;
          if (failOnConnectCount === 0) {
            return Promise.reject(new Error('simulated transient phase-2 failure'));
          }
        }
        return must(fixture, 'fixture').runtime.connect();
      },
    };

    const dynModule = createMaxTCompositionModule({
      pool: poolProxy,
      revocationGate: gate,
      revocationJournal: journal,
      clientFileLedger: ledger,
      logger: new SafeLogger('api'),
      env: {
        NODE_ENV: 'test',
        FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify(connections),
        FIXLEVELUP_MAX_KEYRING_JSON: buildKeyringEnv(ring),
      },
      overrides: {
        client: syntheticClient,
        keySlots,
        storage,
      },
    });

    const moduleRef = await Test.createTestingModule({
      imports: [dynModule],
    }).compile();

    drain = moduleRef.get<() => Promise<void>>(MAX_CONVERSATION_DRAIN);
    webhookDeps = moduleRef.get<MaxWebhookHttpDeps>(MAX_WEBHOOK_HTTP_DEPS);
    adaptersMap = moduleRef.get<ReadonlyMap<string, MaxChannelAdapter>>(MAX_CHANNEL_ADAPTERS);
    defaultAdapter = moduleRef.get<MaxChannelAdapter | null>(MAX_CHANNEL_ADAPTER);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(boundedJson);
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    // Ждём наступления опубликованного period.valid_from (200 мс) для расчёта сметы P04.
    await new Promise((resolve) => { setTimeout(resolve, 250); });
  }, 120_000);

  afterAll(async () => {
    await drain();
    if (app) {
      const server = app.getHttpServer() as Server;
      server.closeAllConnections();
      await app.close();
    }
    if (fixture) { await fixture.close(); }
  }, 30_000);

  async function postWebhookRaw(connectionId: string, rawBody: string, secret = WEBHOOK_SECRET) {
    return fetch(`${baseUrl}/channels/max/webhook/${connectionId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-max-bot-api-secret': secret,
      },
      body: rawBody,
    });
  }

  async function postWebhook(connectionId: string, rawBody: string, secret = WEBHOOK_SECRET) {
    const res = await postWebhookRaw(connectionId, rawBody, secret);
    await drain();
    return res;
  }

  it('сохраняет сырые байты > 4 KiB и точный int64 > 2^53-1 через boundedJson и отклоняет невалидный БД-гейт', async () => {
    const bigText = 'А'.repeat(9000);
    const body = `{
      "update_type": "message_created",
      "timestamp": 1733500001000,
      "message": {
        "timestamp": 1733500001000,
        "sender": { "user_id": 9007199254740993, "name": "Иван" },
        "recipient": { "chat_id": 9007199254740995, "chat_type": "dialog" },
        "body": { "mid": "mid-e2e-large-int64", "text": "${bigText}" }
      }
    }`;

    const fx = must(fixture, 'fixture');
    const res = await postWebhook(connectionId, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const { rows: [inbox] } = await fx.migrator.query<{ subject: string; chat_address: string; state: string }>(
      `SELECT subject, chat_address, state FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'max:msg:9007199254740995:mid-e2e-large-int64'`,
      [connectionId],
    );
    expect(inbox).toEqual({
      subject: '9007199254740993',
      chat_address: '9007199254740995',
      state: 'PROCESSED',
    });

    // Неизвестный connectionId -> 404
    const unknownRes = await postWebhook('99999999-9999-4999-8999-999999999999', body);
    expect(unknownRes.status).toBe(404);

    // Несоответствие environment (в БД LIVE, в композиции SYNTHETIC) -> 404
    const envMismatchRes = await postWebhook(liveConnectionId, body);
    expect(envMismatchRes.status).toBe(404);

    // SUSPENDED в БД -> 403
    await fx.basis(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`, [connectionId]);
      await c.query(`UPDATE foundation.channel_connections SET state = 'SUSPENDED' WHERE id = $1::uuid`, [connectionId]);
    });
    const suspendedRes = await postWebhook(connectionId, body);
    expect(suspendedRes.status).toBe(403);
    await fx.basis(async (c) => {
      await c.query(`SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))`, [connectionId]);
      await c.query(`UPDATE foundation.channel_connections SET state = 'ACTIVE' WHERE id = $1::uuid`, [connectionId]);
    });
  });

  it('восстанавливает событие в RECEIVED после сбоя Фазы 2 и проходит полный цикл А2 (каталог БД, смета P04, proof TTL, submit+scrub)', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254743331';
    const chatId = '9007199254743332';
    const lastBotCall = (): RecordedBotCall => must(botCalls.at(-1), 'botCall');
    const findPayload = (textPart: string): string =>
      must(extractInlineButtons(lastBotCall()).find((b) => b.text.includes(textPart))?.payload, textPart);

    const sendCb = async (cbPayload: string, midSuffix: string) => {
      const res = await postWebhook(connectionId, `{
        "update_type": "message_callback",
        "timestamp": ${String(Date.now())},
        "callback": {
          "timestamp": ${String(Date.now())},
          "callback_id": "cb-${midSuffix}",
          "payload": ${JSON.stringify(cbPayload)},
          "user": { "user_id": ${subject}, "name": "Ольга" }
        },
        "message": {
          "timestamp": ${String(Date.now())},
          "sender": { "user_id": ${subject}, "name": "Ольга" },
          "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
          "body": { "mid": "mid-cb-${midSuffix}", "text": "" }
        }
      }`);
      expect(res.status).toBe(200);
    };

    const sendText = async (text: string, midSuffix: string) => {
      const raw = `{
        "update_type": "message_created",
        "timestamp": ${String(Date.now())},
        "message": {
          "timestamp": ${String(Date.now())},
          "sender": { "user_id": ${subject}, "name": "Ольга" },
          "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
          "body": { "mid": "mid-txt-${midSuffix}", "text": ${JSON.stringify(text)} }
        }
      }`;
      const res = await postWebhook(connectionId, raw);
      expect(res.status).toBe(200);
    };

    // 1. bot_started -> Главное меню
    const startRaw = `{
      "update_type": "bot_started",
      "timestamp": ${String(Date.now())},
      "chat_id": ${chatId},
      "user": { "user_id": ${subject}, "name": "Ольга" }
    }`;
    expect((await postWebhook(connectionId, startRaw)).status).toBe(200);
    await sendCb(findPayload('Оформить заявку'), 'start-new');

    // 2. Сбой Фазы 2 на CONTACT -> ACK 200 после inbox, но channel_inbox остаётся RECEIVED; повтор дорабатывает событие
    const nowMs = Date.now();
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ольга\r\nTEL;TYPE=CELL:+79003334455\r\nEND:VCARD\r\n';
    const vcfHash = createHmac('sha256', ACCESS_TOKEN).update(vcf, 'utf8').digest('hex');
    const contactRaw = `{
      "update_type": "message_created",
      "timestamp": ${String(nowMs)},
      "message": {
        "timestamp": ${String(nowMs)},
        "sender": { "user_id": ${subject}, "name": "Ольга" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": {
          "mid": "mid-contact-retry-1",
          "text": "",
          "attachments": [{
            "type": "contact",
            "payload": {
              "vcf_info": ${JSON.stringify(vcf)},
              "hash": ${JSON.stringify(vcfHash)},
              "max_info": { "user_id": ${subject}, "name": "Ольга" }
            }
          }]
        }
      }
    }`;

    // 1-й connect (resolveConnection) и 2-й connect (Фаза 1: admitProof + acceptEvent -> RECEIVED) проходят -> HTTP 200 ACK;
    // 3-й connect (Фаза 2: continueHistory) падает с ошибкой -> inbox остаётся RECEIVED.
    failOnConnectCount = 3;
    const failRes = await postWebhook(connectionId, contactRaw);
    expect(failRes.status).toBe(200);

    const { rows: [stuckRow] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2`,
      [connectionId, `max:msg:${chatId}:mid-contact-retry-1`],
    );
    expect(stuckRow).toEqual({ state: 'RECEIVED', pii_scrubbed_at: null });

    // Повторная доставка того же webhook -> восстановление из RECEIVED -> PROCESSED
    const retryRes = await postWebhook(connectionId, contactRaw);
    expect(retryRes.status).toBe(200);
    const { rows: [recoveredRow] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2`,
      [connectionId, `max:msg:${chatId}:mid-contact-retry-1`],
    );
    expect(recoveredRow?.state).toBe('PROCESSED');
    expect(recoveredRow?.pii_scrubbed_at).not.toBeNull();

    // 3. Согласие CROSS_CHANNEL_CONSENT -> Карточка 1 с реальным каталогом из БД
    await sendCb(findPayload('Разрешить'), 'consent-allow');
    await sendCb(findPayload('Washer'), 'pick-cat');
    await sendCb(findPayload('BOSCH'), 'pick-brand');
    await sendCb(findPayload('Далее'), 'next-1');

    // Карточка 2: неисправность 'Leak' из БД
    await sendCb(findPayload('Leak'), 'pick-fault');
    await sendCb(findPayload('Далее'), 'next-2');

    // Карточка 3: адрес + срочный визит
    await sendText('Ленина, 10', 'address');
    await sendCb(findPayload('Как можно скорее'), 'pick-asap');
    await sendCb(findPayload('Проверить заявку'), 'next-3');

    // Карточка 4 (Превью): реальная вилка цены P04 (1 500–2 500 ₽) и TTL proof === admission.valid_until
    const previewCall = lastBotCall();
    expect(previewCall.payload.text).toContain('1');
    expect(previewCall.payload.text).toContain('500');
    expect(previewCall.payload.text).toContain('2');

    const { rows: [admissionRow] } = await fx.migrator.query<{ valid_until: Date }>(
      `SELECT valid_until FROM foundation.channel_proof_admission_records
        WHERE connection_id = $1::uuid AND external_event_id = 'mid-contact-retry-1'`,
      [connectionId],
    );
    const { rows: [builderBeforeSubmit] } = await fx.migrator.query<{ expires_at: Date; ciphertext: Buffer | null }>(
      `SELECT expires_at, ciphertext FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid AND subject = $2 AND submitted_at IS NULL`,
      [connectionId, subject],
    );
    expect(builderBeforeSubmit?.ciphertext).not.toBeNull();
    expect(builderBeforeSubmit?.expires_at.getTime()).toBe(must(admissionRow, 'admissionRow').valid_until.getTime());

    await sendCb(findPayload('Отправить заявку'), 'submit-a2');

    // Проверка создания заявки и атомарного scrub builder_states
    const { rows: [reqCreated] } = await fx.migrator.query<{ id: string; public_number: string }>(
      `SELECT r.id, r.public_number::text AS public_number
         FROM foundation.requests r
         JOIN foundation.request_channel_origins o ON o.request_id = r.id
         JOIN foundation.channel_endpoints e ON e.id = o.endpoint_id
        WHERE e.connection_id = $1::uuid AND e.subject = $2`,
      [connectionId, subject],
    );
    expect(reqCreated?.id).toBeTruthy();

    const { rows: [builderAfterSubmit] } = await fx.migrator.query<{ submitted_at: Date | null; ciphertext: Buffer | null }>(
      `SELECT submitted_at, ciphertext FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid AND subject = $2`,
      [connectionId, subject],
    );
    expect(builderAfterSubmit?.submitted_at).not.toBeNull();
    expect(builderAfterSubmit?.ciphertext).toBeNull();
    // После отправки открывается карточка созданной заявки
    expect(lastBotCall().payload.text).toContain(must(reqCreated, 'reqCreated').public_number);
  });

  it('управляет реальным составом группы 04a и обслуживает 5 маршрутов шторки /files через sharp и boundedJson', async () => {
    const ownerSubject = '9007199254746661';
    const ownerChat = '9007199254746662';
    const ownerPhone = '+79006667788';
    const guestSubject = '9007199254748888';
    const guestPhone = '+79008889900';
    const fx = must(fixture, 'fixture');
    const lastBotCall = (): RecordedBotCall => must(botCalls.at(-1), 'botCall');
    const findPayload = (textPart: string): string =>
      must(extractInlineButtons(lastBotCall()).find((b) => b.text.includes(textPart))?.payload, textPart);

    // Автономная заявка владельца (без зависимости от предыдущего теста)
    const ownerCtx: P07ChannelContext = { provider: 'MAX', connectionId, subject: ownerSubject, environment: 'SYNTHETIC' };
    const ownerProof = makeProof(ownerCtx, ownerPhone);
    const submitOwnerReq = async () => fx.asRuntime((client) =>
      applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId: fx.policyId,
          activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
          revocationGate: gate,
          city: () => Promise.resolve({ cityId: fx.cityId, cityVersionId: fx.cityVersionId, timezone: 'Europe/Moscow' }),
          workflow: () => Promise.resolve('wf-r2-p05-v1'),
          target: () => 'NEW',
          aggregate: async (c, inp) => {
            const cfg = { ring, keySlots, environment: 'SYNTHETIC' };
            if (!inp.row.current_contact_revision_id || !inp.row.current_preference_revision_id
              || !inp.row.current_address_revision_id || !inp.row.current_appliance_revision_id) {
              throw new Error('Missing revision ids');
            }
            await writeContact(c, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
            await writePreference(c, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, undefined, undefined, inp.form.preferredWindows);
            await writeAddress(c, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
            await writeAppliance(c, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
          },
        },
        {
          channel: ownerCtx,
          proof: ownerProof,
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId },
            fault: { faultIds: [faultId] },
            address: { street: 'Ленина', building: '10' },
            noCall: true,
            consent: { documentVersionId: fx.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );

    const ownerReqOut = await submitOwnerReq();
    const requestId = ownerReqOut.receipt.requestId;

    // 1. Второй участник регистрируется и даёт CROSS_CHANNEL_IDENTITY согласие
    const guestCtx: P07ChannelContext = { provider: 'MAX', connectionId, subject: guestSubject, environment: 'SYNTHETIC' };
    const guestProof = makeProof(guestCtx, guestPhone);
    await fx.asRuntime(async (client) => {
      await continueHistory(client, { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY }, {
        claim: { context: guestCtx, proof: guestProof },
        key: `guest-cont-${randomUUID()}`,
      });
      await changeCrossChannelConsent(client, { ring, revocationJournal: journal, revocationGate: gate }, {
        action: 'GIVEN',
        claim: { context: guestCtx, proof: guestProof },
        documentVersionId: crossConsentVersionId,
        expectedBindingVersion: 1,
        evidenceRef: randomUUID(),
        key: `guest-consent-${randomUUID()}`,
      });
    });

    // 2. Владелец открывает Доступ и группу -> Выпустить приглашение -> отправляет номер гостя
    const actionStore = createPgUiActionStore(fx.runtime);
    const { token: groupOpenTok } = await actionStore.issue({
      connectionId,
      subject: ownerSubject,
      actionKind: 'GROUP_ACTION',
      targetRef: `${requestId}:OPEN`,
      singleUse: false,
    });

    const fireCb = async (tok: string, suffix: string) => {
      const res = await postWebhook(connectionId, `{
        "update_type": "message_callback",
        "timestamp": ${String(Date.now())},
        "callback": { "timestamp": ${String(Date.now())}, "callback_id": "cb-${suffix}", "payload": ${JSON.stringify(tok)}, "user": { "user_id": ${ownerSubject} } },
        "message": { "timestamp": ${String(Date.now())}, "sender": { "user_id": ${ownerSubject} }, "recipient": { "chat_id": ${ownerChat}, "chat_type": "dialog" }, "body": { "mid": "mid-grp-${suffix}", "text": "" } }
      }`);
      expect(res.status).toBe(200);
    };

    await fireCb(groupOpenTok, 'open-1');
    await fireCb(findPayload('Выпустить приглашение'), 'issue-invite');

    // Отправка номера приглашаемого через чат -> реальный inviteCode в COPY_TEXT
    const phoneMsgRes = await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(Date.now())},
      "message": { "timestamp": ${String(Date.now())}, "sender": { "user_id": ${ownerSubject} }, "recipient": { "chat_id": ${ownerChat}, "chat_type": "dialog" }, "body": { "mid": "mid-grp-phone", "text": "${guestPhone}" } }
    }`);
    expect(phoneMsgRes.status).toBe(200);
    const afterInviteText = lastBotCall().payload.text ?? '';
    expect(afterInviteText).toContain('Код приглашения');
    const codeMatch = must(/`([^`]{20,})`/u.exec(afterInviteText), 'inviteCode match');
    const inviteToken = must(codeMatch[1], 'inviteCode').replace(/\\(.)/gu, '$1');

    // 3. Гость принимает приглашение
    await acceptInvitation(fx.runtime, { ring, keySlots, gate, audit: createHistoryAudit(fx.runtime), journal, activityPolicy: () => DEFAULT_ACTIVITY_POLICY }, {
      token: inviteToken,
      claim: { context: guestCtx, proof: guestProof },
      idempotencyKey: randomUUID(),
      ifMatch: '0',
    });

    // 4. Владелец снова открывает Доступ и группу -> видит гостя и кнопку удаления -> удаляет гостя (с реальным compositionVersion!)
    await fireCb(groupOpenTok, 'open-2');
    await fireCb(findPayload('Удалить'), 'rm-confirm');
    await fireCb(findPayload('Удалить из группы'), 'rm-exec');

    const { rows: [leftRow] } = await fx.migrator.query<{ left_at: Date | null }>(
      `SELECT m.left_at
         FROM foundation.history_group_memberships m
         JOIN foundation.endpoint_bindings b ON b.identity_id = m.identity_id
         JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id
        WHERE e.subject = $1
        ORDER BY m.joined_at DESC
        LIMIT 1`,
      [guestSubject],
    );
    expect(leftRow?.left_at).not.toBeNull();

    // 5. Фото через createSharpClientFileSanitizer(), attach при submit и все 5 HTTP-маршрутов /api/v1/channels/max/miniapp/files/*
    const pngRaw = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 220 } },
    }).png().toBuffer();

    const filesPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: createHistoryAudit(fx.runtime),
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      storage,
      ledger,
      sanitizer: createSharpClientFileSanitizer(),
      quarantineBucket: 'client-files-quarantine',
      sanitizedBucket: 'client-files-sanitized',
      runtimeEpoch: () => 1,
      fStorageReader: (bucket, key) => storage.getObject(bucket, key),
    };
    const ownerProofFiles = makeProof(ownerCtx, ownerPhone);
    const draft = await openClientIntakeDraft(fx.runtime, filesPorts, {
      context: ownerCtx,
      proof: ownerProofFiles,
      documentVersionId: fx.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const intent = await createClientFileIntent(fx.runtime, filesPorts, {
      context: ownerCtx,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: pngRaw.byteLength,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fx.runtime, filesPorts, {
      context: ownerCtx,
      intentId: intent.intentId,
      rawBytes: pngRaw,
    });
    const pub = await processAndPublishClientFile(fx.runtime, filesPorts, intent.intentId);
    expect(pub.state).toBe('READY');
    expect(pub.fileId).toBeTruthy();

    const photoReqOut = await fx.asRuntime((client) =>
      applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId: fx.policyId,
          activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
          revocationGate: gate,
          city: () => Promise.resolve({ cityId: fx.cityId, cityVersionId: fx.cityVersionId, timezone: 'Europe/Moscow' }),
          workflow: () => Promise.resolve('wf-r2-p05-v1'),
          target: () => 'NEW',
          aggregate: async (c, inp) => {
            const cfg = { ring, keySlots, environment: 'SYNTHETIC' };
            if (!inp.row.current_contact_revision_id || !inp.row.current_preference_revision_id
              || !inp.row.current_address_revision_id || !inp.row.current_appliance_revision_id) {
              throw new Error('Missing revision ids');
            }
            await writeContact(c, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
            await writePreference(c, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, undefined, undefined, inp.form.preferredWindows);
            await writeAddress(c, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
            await writeAppliance(c, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
          },
        },
        {
          channel: ownerCtx,
          proof: ownerProofFiles,
          draftId: draft.draftId,
          attachmentIntentIds: [intent.intentId],
          idempotencyKey: randomUUID(),
          form: {
            appliance: { categoryId },
            fault: { faultIds: [faultId] },
            address: { street: 'Ленина', building: '10' },
            noCall: true,
            consent: { documentVersionId: fx.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        },
      ),
    );
    const photoRequestId = photoReqOut.receipt.requestId;

    const { token: filesSheetTok } = await actionStore.issue({
      connectionId,
      subject: ownerSubject,
      actionKind: 'OPEN_FILES_SHEET',
      targetRef: photoRequestId,
      singleUse: false,
    });
    const initData = signInitData(ACCESS_TOKEN, ownerSubject, Math.floor(Date.now() / 1000));
    const miniHeaders = {
      'x-max-init-data': initData,
      'x-channel-connection-id': connectionId,
    };

    const bootRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/bootstrap`, {
      method: 'POST',
      headers: { ...miniHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ actionToken: filesSheetTok }),
    });
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get('cache-control')).toContain('no-store');
    const bootBody = await bootRes.json() as { requestHandle: string; files: { id: string; mime: string; bytes: number }[] };
    expect(bootBody.files.length).toBeGreaterThanOrEqual(1);
    for (const file of bootBody.files) {
      expect('sourceKind' in file).toBe(false);
    }
    const fileId = must(pub.fileId, 'pub.fileId');
    expect(bootBody.files.some((file) => file.id === fileId && file.mime === 'image/png' && file.bytes > 0)).toBe(true);

    const metaRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/metadata`, {
      method: 'GET',
      headers: { ...miniHeaders, 'x-request-handle': bootBody.requestHandle },
    });
    expect(metaRes.status).toBe(200);

    const claimRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/claims`, {
      method: 'POST',
      headers: { ...miniHeaders, 'x-request-handle': bootBody.requestHandle },
    });
    expect(claimRes.status).toBe(201);
    const claimBody = await claimRes.json() as { claimId: string; claimSecret: string; issueGeneration: number };

    const contentRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimBody.claimId}/content`, {
      method: 'GET',
      headers: {
        ...miniHeaders,
        'x-request-handle': bootBody.requestHandle,
        'x-file-claim-secret': claimBody.claimSecret,
      },
    });
    expect(contentRes.status).toBe(200);
    expect(contentRes.headers.get('content-type')).toBe('image/png');
    expect(contentRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(contentRes.headers.get('cache-control')).toContain('no-store');
    const servedBytes = Buffer.from(await contentRes.arrayBuffer());
    expect(servedBytes.subarray(0, 4).toString('hex')).toBe('89504e47');

    const releaseRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimBody.claimId}/release`, {
      method: 'POST',
      headers: {
        ...miniHeaders,
        'content-type': 'application/json',
        'x-request-handle': bootBody.requestHandle,
        'x-file-claim-secret': claimBody.claimSecret,
      },
      body: JSON.stringify({ issueGeneration: claimBody.issueGeneration, reason: 'CLOSED' }),
    });
    expect(releaseRes.status).toBe(200);
  });

  it('не исполняет параллельный дубль webhook дважды и возвращает ACK 200 сразу', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749101';
    const chatId = '9007199254749102';
    const beforeCalls = botCalls.length;
    const dupBody = `{
      "update_type": "message_created",
      "timestamp": ${String(Date.now())},
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Параллельный" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": { "mid": "mid-parallel-dup-1", "text": "Привет" }
      }
    }`;

    const [r1, r2] = await Promise.all([
      postWebhookRaw(connectionId, dupBody),
      postWebhookRaw(connectionId, dupBody),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    await drain();

    expect(botCalls.length - beforeCalls).toBe(1);
    const { rows } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2`,
      [connectionId, `max:msg:${chatId}:mid-parallel-dup-1`],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('PROCESSED');
    expect(rows[0]?.pii_scrubbed_at).not.toBeNull();
  });

  it('не сжигает одноразовый callback-токен при временном сбое и дорабатывает команду при повторе', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749201';
    const chatId = '9007199254749202';
    const nowMs = Date.now();
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Сергей\r\nTEL;TYPE=CELL:+79009200102\r\nEND:VCARD\r\n';
    const vcfHash = createHmac('sha256', ACCESS_TOKEN).update(vcf, 'utf8').digest('hex');

    await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(nowMs)},
      "message": {
        "timestamp": ${String(nowMs)},
        "sender": { "user_id": ${subject}, "name": "Сергей" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": {
          "mid": "mid-cb-single-contact",
          "text": "",
          "attachments": [{
            "type": "contact",
            "payload": {
              "vcf_info": ${JSON.stringify(vcf)},
              "hash": ${JSON.stringify(vcfHash)},
              "max_info": { "user_id": ${subject}, "name": "Сергей" }
            }
          }]
        }
      }
    }`);

    const consentCall = must(botCalls.at(-1), 'consentCall');
    const allowTok = must(
      extractInlineButtons(consentCall).find((b) => b.text.includes('Разрешить'))?.payload,
      'allowTok',
    );
    const cbBody = `{
      "update_type": "message_callback",
      "timestamp": ${String(Date.now())},
      "callback": {
        "timestamp": ${String(Date.now())},
        "callback_id": "cb-single-use-retry",
        "payload": ${JSON.stringify(allowTok)},
        "user": { "user_id": ${subject}, "name": "Сергей" }
      },
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Сергей" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": { "mid": "mid-cb-single-retry", "text": "" }
      }
    }`;

    // 1-й connect = resolveConnection, 2-й = Фаза 1 acceptEvent, 3-й = peek (RESOLVED), 4-й = loadAwaitCrossConsentState,
    // 5-й connect = changeCrossChannelConsent -> падает на транзакции!
    failOnConnectCount = 5;
    const firstTry = await postWebhook(connectionId, cbBody);
    expect(firstTry.status).toBe(200);

    const { rows: [tokenRowBefore] } = await fx.migrator.query<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM foundation.channel_ui_actions WHERE token = $1`,
      [allowTok],
    );
    expect(tokenRowBefore?.consumed_at).toBeNull();
    const { rows: [inboxBefore] } = await fx.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.channel_inbox WHERE connection_id = $1::uuid AND dedupe_key = 'max:cb:cb-single-use-retry'`,
      [connectionId],
    );
    expect(inboxBefore?.state).toBe('RECEIVED');

    // Повторный webhook с тем же callback_id без сбоя -> команда проходит и токен гасится.
    const retryRes = await postWebhook(connectionId, cbBody);
    expect(retryRes.status).toBe(200);

    const { rows: [tokenRowAfter] } = await fx.migrator.query<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM foundation.channel_ui_actions WHERE token = $1`,
      [allowTok],
    );
    expect(tokenRowAfter?.consumed_at).not.toBeNull();
    const { rows: [bindingRow] } = await fx.migrator.query<{ cross_channel_mode: string }>(
      `SELECT eb.cross_channel_mode
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
      [connectionId, subject],
    );
    expect(bindingRow?.cross_channel_mode).toBe('ALLOWED');
  });

  it('после рестарта процесса (пустой RAM) прикрепляет READY-фото из БД при submit заявки', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749301';
    const chatId = '9007199254749302';
    const phone = '+79009300102';
    const ctx: P07ChannelContext = { provider: 'MAX', connectionId, subject, environment: 'SYNTHETIC' };
    const proof = makeProof(ctx, phone);

    // Регистрируем привязку, открываем draft 04c, публикуем фото и сохраняем черновик в БД
    await fx.asRuntime(async (client) => {
      await continueHistory(client, { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY }, {
        claim: { context: ctx, proof },
        key: `restart-cont-${randomUUID()}`,
      });
      await changeCrossChannelConsent(client, { ring, revocationJournal: journal, revocationGate: gate }, {
        action: 'DECLINED',
        context: ctx,
        expectedBindingVersion: 1,
        evidenceRef: randomUUID(),
        key: `restart-consent-${randomUUID()}`,
      });
    });

    const pngRaw = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 220, g: 40, b: 40 } },
    }).png().toBuffer();
    const filesPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: createHistoryAudit(fx.runtime),
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      storage,
      ledger,
      sanitizer: createSharpClientFileSanitizer(),
      quarantineBucket: 'client-files-quarantine',
      sanitizedBucket: 'client-files-sanitized',
      runtimeEpoch: () => 1,
      fStorageReader: (bucket, key) => storage.getObject(bucket, key),
    };
    const draft = await openClientIntakeDraft(fx.runtime, filesPorts, {
      context: ctx,
      proof,
      documentVersionId: fx.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const intent = await createClientFileIntent(fx.runtime, filesPorts, {
      context: ctx,
      draftId: draft.draftId,
      declaredMime: 'image/png',
      declaredBytes: pngRaw.byteLength,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fx.runtime, filesPorts, {
      context: ctx,
      intentId: intent.intentId,
      rawBytes: pngRaw,
    });
    const pub = await processAndPublishClientFile(fx.runtime, filesPorts, intent.intentId);
    expect(pub.state).toBe('READY');

    const cipher = createChannelInlineCipher(ring);
    const builderStore = createIntakeBuilderStore(fx.runtime, cipher);
    const state = {
      ...createIntakeBuilderDraftState({ connectionId, subject, proof }),
      draftId: draft.draftId,
      stepCode: 'CARD_4_PREVIEW' as const,
      appliance: { categoryId, brandId: null, brandText: 'BOSCH', modelText: null, approximateAge: null },
      fault: { faultIds: [faultId], otherDescription: null, description: null, errorCode: null, photoCount: 1 },
      visit: {
        street: 'Тверская', building: '1', districtId: null, apartment: null, entrance: null,
        floor: null, intercom: null, accessNotes: null, displayName: null, noCall: true,
        asSoonAsPossible: true, windows: [],
      },
    };
    await builderStore.save(state, { draftId: draft.draftId, expiresAt: proof.admission.validUntil });

    const actionStore = createPgUiActionStore(fx.runtime);
    const { token: submitTok } = await actionStore.issue({
      connectionId,
      subject,
      actionKind: 'A2_SUBMIT',
      targetRef: 'SUBMIT',
      singleUse: true,
    });

    // Поднимаем НОВЫЙ экземпляр композиции T с пустой оперативной памятью (имитация рестарта)
    const connections: readonly MaxConfiguredConnectionSpec[] = [
      { connectionId, environment: 'SYNTHETIC', accessToken: ACCESS_TOKEN, webhookSecret: WEBHOOK_SECRET },
    ];
    const dynModule2 = createMaxTCompositionModule({
      pool: fx.runtime,
      revocationGate: gate,
      revocationJournal: journal,
      clientFileLedger: ledger,
      logger: new SafeLogger('api'),
      env: {
        NODE_ENV: 'test',
        FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify(connections),
        FIXLEVELUP_MAX_KEYRING_JSON: buildKeyringEnv(ring),
      },
      overrides: {
        client: makeSyntheticClient(),
        keySlots,
        storage,
      },
    });
    const modRef2 = await Test.createTestingModule({ imports: [dynModule2] }).compile();
    const drain2 = modRef2.get<() => Promise<void>>(MAX_CONVERSATION_DRAIN);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const app2 = modRef2.createNestApplication({ bodyParser: false });
    app2.use(boundedJson);
    await app2.init();
    await app2.listen(0, '127.0.0.1');
    try {
      const addr2 = (app2.getHttpServer() as Server).address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${String(addr2.port)}/channels/max/webhook/${connectionId}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-max-bot-api-secret': WEBHOOK_SECRET,
        },
        body: `{
          "update_type": "message_callback",
          "timestamp": ${String(Date.now())},
          "callback": {
            "timestamp": ${String(Date.now())},
            "callback_id": "cb-restart-submit-1",
            "payload": ${JSON.stringify(submitTok)},
            "user": { "user_id": ${subject}, "name": "Антон" }
          },
          "message": {
            "timestamp": ${String(Date.now())},
            "sender": { "user_id": ${subject}, "name": "Антон" },
            "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
            "body": { "mid": "mid-restart-submit-1", "text": "" }
          }
        }`,
      });
      expect(res.status).toBe(200);
      await drain2();

      const { rows: [attached] } = await fx.migrator.query<{ intent_id: string; file_id: string }>(
        `SELECT rcf.intent_id, rcf.file_id
           FROM foundation.request_client_files rcf
           JOIN foundation.request_channel_origins o ON o.request_id = rcf.request_id
           JOIN foundation.channel_endpoints e ON e.id = o.endpoint_id
          WHERE e.connection_id = $1::uuid AND e.subject = $2`,
        [connectionId, subject],
      );
      expect(attached?.intent_id).toBe(intent.intentId);
      expect(attached?.file_id).toBe(pub.fileId);
    } finally {
      await drain2();
      await app2.close();
    }
  });

  it('отказывается отвечать персональным пультом в групповом чате и не возвращает групповой чат из resolveChatAddress', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749401';
    const groupChatId = '9007199254749499';
    const callsBefore = botCalls.length;

    const msgRes = await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(Date.now())},
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Мария" },
        "recipient": { "chat_id": ${groupChatId}, "chat_type": "chat" },
        "body": { "mid": "mid-grp-privacy-1", "text": "Привет в группе" }
      }
    }`);
    expect(msgRes.status).toBe(200);

    const cbRes = await postWebhook(connectionId, `{
      "update_type": "message_callback",
      "timestamp": ${String(Date.now())},
      "callback": {
        "timestamp": ${String(Date.now())},
        "callback_id": "cb-grp-privacy-1",
        "payload": "nonexistent-token-in-group",
        "user": { "user_id": ${subject}, "name": "Мария" }
      },
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Мария" },
        "recipient": { "chat_id": ${groupChatId}, "chat_type": "chat" },
        "body": { "mid": "mid-grp-privacy-2", "text": "" }
      }
    }`);
    expect(cbRes.status).toBe(200);

    expect(botCalls.length).toBe(callsBefore);
    const { rows: inboxRows } = await fx.migrator.query<{ dedupe_key: string; state: string; pii_scrubbed_at: Date | null }>(
      `SELECT dedupe_key, state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND subject = $2
        ORDER BY dedupe_key ASC`,
      [connectionId, subject],
    );
    expect(inboxRows).toHaveLength(2);
    for (const r of inboxRows) {
      expect(r.state).toBe('IGNORED');
      expect(r.pii_scrubbed_at).not.toBeNull();
    }

    const resolvedAddr = await webhookDeps?.resolveChatAddress?.(connectionId, subject);
    expect(resolvedAddr).not.toBe(groupChatId);
    expect(resolvedAddr).toBeNull();
  });

  it('динамически реагирует на переключение maintenance в БД (channel_connection_controls)', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749501';
    const chatId = '9007199254749502';

    await fx.basis(async (c) => {
      await c.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = true,
                maintenance_reason = 'synthetic maintenance test',
                row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [connectionId],
      );
    });
    try {
      const maintRes = await postWebhook(connectionId, `{
        "update_type": "message_created",
        "timestamp": ${String(Date.now())},
        "message": {
          "timestamp": ${String(Date.now())},
          "sender": { "user_id": ${subject}, "name": "Виктор" },
          "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
          "body": { "mid": "mid-maint-on-1", "text": "Старт" }
        }
      }`);
      expect(maintRes.status).toBe(200);
      expect(must(botCalls.at(-1), 'maintCall').payload.text).toContain('Техническое обслуживание');
    } finally {
      await fx.basis(async (c) => {
        await c.query(
          `UPDATE foundation.channel_connection_controls
              SET maintenance = false,
                  maintenance_reason = NULL,
                  row_version = row_version + 1
            WHERE connection_id = $1::uuid`,
          [connectionId],
        );
      });
    }

    const okRes = await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(Date.now())},
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Виктор" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": { "mid": "mid-maint-off-1", "text": "Старт" }
      }
    }`);
    expect(okRes.status).toBe(200);
    expect(must(botCalls.at(-1), 'okCall').payload.text).not.toContain('Техническое обслуживание');
  });

  it('проверяет /miniapp/contact (query 400, maintenance 503, stale proof 409 + scrub, единый chat_id без split), bot_started link_badtoken, DI-токены адаптера и отклонение PDF в sharp', async () => {
    const fx = must(fixture, 'fixture');

    // (d) DI-токены MAX_CHANNEL_ADAPTERS / MAX_CHANNEL_ADAPTER резолвятся из Nest TestingModule
    expect(adaptersMap).toBeInstanceOf(Map);
    expect(adaptersMap?.get(connectionId.toLowerCase())).toBeInstanceOf(MaxChannelAdapter);
    expect(defaultAdapter).toBeInstanceOf(MaxChannelAdapter);

    // (e) createSharpClientFileSanitizer чисто отклоняет синтетический PDF-буфер (REJECTED)
    const sanitizer = createSharpClientFileSanitizer();
    const pdfBuf = Buffer.from('%PDF-1.4\n%synthetic-max-pdf-test\n%%EOF\n', 'utf8');
    const pdfRejectedByMime = await sanitizer.sanitize('application/pdf', pdfBuf);
    expect(pdfRejectedByMime).toEqual({ kind: 'REJECTED', reason: 'UNSUPPORTED_MIME' });
    const pdfRejectedByDecode = await sanitizer.sanitize('image/jpeg', pdfBuf);
    expect(pdfRejectedByDecode).toEqual({ kind: 'REJECTED', reason: 'DECODE_FAILED' });

    // (a.1) POST /channels/max/miniapp/contact/:connectionId с query-строкой -> 400 INVALID_REQUEST
    const queryRes = await fetch(`${baseUrl}/channels/max/miniapp/contact/${connectionId}?foo=bar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(queryRes.status).toBe(400);
    expect(await queryRes.json()).toEqual({ ok: false, code: 'INVALID_REQUEST' });

    // (a.2) POST /channels/max/miniapp/contact/:connectionId при maintenance: true -> 503 CHANNEL_NOT_READY (НЕ 200)
    await fx.basis(async (c) => {
      await c.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = true,
                maintenance_reason = 'synthetic miniapp contact maintenance',
                row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [connectionId],
      );
    });
    try {
      const nowSecMaint = Math.floor(Date.now() / 1000);
      const maintSubject = '9007199254749609';
      const maintInitData = signInitData(ACCESS_TOKEN, maintSubject, nowSecMaint);
      const maintHash = signMiniAppContact(ACCESS_TOKEN, maintSubject, '79009609999', nowSecMaint);
      const maintContactRes = await fetch(`${baseUrl}/channels/max/miniapp/contact/${connectionId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          initData: maintInitData,
          phone: '+79009609999',
          authDate: nowSecMaint,
          hash: maintHash,
        }),
      });
      expect(maintContactRes.status).toBe(503);
      expect(await maintContactRes.json()).toEqual({ ok: false, code: 'CHANNEL_NOT_READY' });
    } finally {
      await fx.basis(async (c) => {
        await c.query(
          `UPDATE foundation.channel_connection_controls
              SET maintenance = false,
                  maintenance_reason = NULL,
                  row_version = row_version + 1
            WHERE connection_id = $1::uuid`,
          [connectionId],
        );
      });
    }

    // (a.3) POST /channels/max/miniapp/contact/:connectionId с несвежим proof (CHANNEL_PROOF_STALE) -> 409 (НЕ 500) + channel_inbox scrubbed
    const staleSubject = '9007199254749611';
    const nowSec = Math.floor(Date.now() / 1000);
    // authDate +30с в будущем: проходит verifyAndNormalizeContact (допуск 60с), но ProofAdmissionService.admitForEvent фиксирует fresh=false -> CHANNEL_PROOF_STALE (409)
    const futureContactSec = nowSec + 30;
    const staleInitData = signInitData(ACCESS_TOKEN, staleSubject, nowSec);
    const staleContactHash = signMiniAppContact(ACCESS_TOKEN, staleSubject, '79009610101', futureContactSec);
    const staleRes = await fetch(`${baseUrl}/channels/max/miniapp/contact/${connectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        initData: staleInitData,
        phone: '+79009610101',
        authDate: futureContactSec,
        hash: staleContactHash,
      }),
    });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toEqual({ ok: false, code: 'CHANNEL_PROOF_STALE' });
    const { rows: [staleInbox] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND subject = $2
        ORDER BY received_at DESC LIMIT 1`,
      [connectionId, staleSubject],
    );
    expect(staleInbox?.state).not.toBe('RECEIVED');
    expect(staleInbox?.state).toBe('IGNORED');
    expect(staleInbox?.pii_scrubbed_at).not.toBeNull();

    // (b) POST /channels/max/miniapp/contact/:connectionId happy path после bot_started -> resolveChatAddress находит chat_id, channel_living_cards НЕ двоится
    const happySubject = '9007199254749601';
    const happyChatId = '9007199254749602';
    const startRes = await postWebhook(connectionId, `{
      "update_type": "bot_started",
      "timestamp": ${String(Date.now())},
      "chat_id": ${happyChatId},
      "user": { "user_id": ${happySubject}, "name": "Марина" }
    }`);
    expect(startRes.status).toBe(200);

    const happyAuthSec = Math.floor(Date.now() / 1000) - 5;
    const happyInitData = signInitData(ACCESS_TOKEN, happySubject, happyAuthSec);
    const happyHash = signMiniAppContact(ACCESS_TOKEN, happySubject, '79009600101', happyAuthSec);
    const happyContactRes = await fetch(`${baseUrl}/channels/max/miniapp/contact/${connectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        initData: happyInitData,
        phone: '+79009600101',
        authDate: happyAuthSec,
        hash: happyHash,
      }),
    });
    expect(happyContactRes.status).toBe(200);
    expect(await happyContactRes.json()).toEqual({ ok: true });

    const { rows: livingCards } = await fx.migrator.query<{
      chat_address: string;
      state_version: string;
      screen_kind: string;
    }>(
      `SELECT chat_address, state_version::text AS state_version, screen_kind
         FROM foundation.channel_living_cards
        WHERE connection_id = $1::uuid
          AND chat_address IN ($2, $3)`,
      [connectionId, happyChatId, `user:${happySubject}`],
    );
    expect(livingCards).toHaveLength(1);
    expect(livingCards[0]?.chat_address).toBe(happyChatId);
    expect(Number(livingCards[0]?.state_version)).toBeGreaterThanOrEqual(2);
    expect(livingCards[0]?.screen_kind).toBe('CROSS_CHANNEL_CONSENT');

    // (c) bot_started с невалидным/просроченным link_badtoken -> 200 { ok: true }, спокойное уведомление в MAIN_MENU, channel_inbox PROCESSED + scrubbed
    const badLinkSubject = '9007199254749621';
    const badLinkChatId = '9007199254749622';
    const badLinkRes = await postWebhook(connectionId, `{
      "update_type": "bot_started",
      "timestamp": ${String(Date.now())},
      "chat_id": ${badLinkChatId},
      "payload": "link_badtoken",
      "user": { "user_id": ${badLinkSubject}, "name": "Николай" }
    }`);
    expect(badLinkRes.status).toBe(200);
    expect(await badLinkRes.json()).toEqual({ ok: true });
    const badLinkBotCall = must(botCalls.at(-1), 'badLinkBotCall');
    expect(badLinkBotCall.payload.text).toContain('Ссылка устарела или не найдена');
    expect(extractInlineButtons(badLinkBotCall).some((b) => b.text.includes('Оформить заявку'))).toBe(true);

    const { rows: [badLinkInbox] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND subject = $2
        ORDER BY received_at DESC LIMIT 1`,
      [connectionId, badLinkSubject],
    );
    expect(badLinkInbox?.state).toBe('PROCESSED');
    expect(badLinkInbox?.pii_scrubbed_at).not.toBeNull();
  });

  it('проходит реальные А1 (link_<token> -> claimLinkWithPool) и А3 (phone_<token> -> bindPhoneLink с contactNumberDigest и quotaBoundary COMPOSITION) через HTTP webhook композиции T', async () => {
    const fx = must(fixture, 'fixture');

    // (a) Реальный A1 link_<token>: issueChannelLink -> bot_started(link_<token>) -> MAX_BOT_CONTACT -> claimLinkWithPool в БД
    const a1Subject = '9007199254749701';
    const a1ChatId = '9007199254749702';
    const a1Phone = '+79009700101';

    const linkPorts: ChannelLinkPorts = {
      ring,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      keySlots,
      revocationGate: gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fx.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      linkTtlMs: 900_000,
      claimAttempts: 5,
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      readiness: () => Promise.resolve({ connectionId }),
      consentDocumentVersion: () => Promise.resolve(fx.consentDocumentVersionId),
    };
    const waiting = await seedWaitingRequest(fx, { provider: 'MAX' });
    const issuedLink = await fx.asRuntime(async (client) => {
      const preview = await requestRow(client, waiting.requestId, false);
      if (!preview) { throw new Error('expected waiting request row'); }
      return issueChannelLink(client, linkPorts, {
        requestId: waiting.requestId,
        session: { sessionId: waiting.sessionId, recheck: () => Promise.resolve(new Date()) },
        key: randomUUID(),
        ifMatch: requestRepresentation('F', preview, true).etag,
      });
    });

    const a1StartRes = await postWebhook(connectionId, `{
      "update_type": "bot_started",
      "timestamp": ${String(Date.now())},
      "chat_id": ${a1ChatId},
      "payload": ${JSON.stringify(`link_${issuedLink.token}`)},
      "user": { "user_id": ${a1Subject}, "name": "Павел" }
    }`);
    expect(a1StartRes.status).toBe(200);
    expect(extractInlineButtons(must(botCalls.at(-1), 'a1StartCall')).some((b) => b.type === 'request_contact')).toBe(true);

    const a1NowMs = Date.now();
    const a1Vcf = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Павел\r\nTEL;TYPE=CELL:${a1Phone}\r\nEND:VCARD\r\n`;
    const a1VcfHash = createHmac('sha256', ACCESS_TOKEN).update(a1Vcf, 'utf8').digest('hex');
    const a1ContactRes = await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(a1NowMs)},
      "message": {
        "timestamp": ${String(a1NowMs)},
        "sender": { "user_id": ${a1Subject}, "name": "Павел" },
        "recipient": { "chat_id": ${a1ChatId}, "chat_type": "dialog" },
        "body": {
          "mid": "mid-a1-e2e-contact",
          "text": "",
          "attachments": [{
            "type": "contact",
            "payload": {
              "vcf_info": ${JSON.stringify(a1Vcf)},
              "hash": ${JSON.stringify(a1VcfHash)},
              "max_info": { "user_id": ${a1Subject}, "name": "Павел" }
            }
          }]
        }
      }
    }`);
    expect(a1ContactRes.status).toBe(200);

    const { rows: [a1LinkRow] } = await fx.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.channel_link_challenges WHERE id = $1::uuid`,
      [issuedLink.linkId],
    );
    expect(a1LinkRow?.state).toBe('CANDIDATE');

    const { rows: a1Ops } = await fx.migrator.query<{ operation: string; outcome: string }>(
      `SELECT operation, outcome FROM foundation.channel_link_operations
        WHERE link_id = $1::uuid AND operation = 'CLAIM'`,
      [issuedLink.linkId],
    );
    expect(a1Ops).toHaveLength(1);
    expect(a1Ops[0]?.outcome).toBe('CLAIMED');

    const { rows: [a1Inbox] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2`,
      [connectionId, `max:msg:${a1ChatId}:mid-a1-e2e-contact`],
    );
    expect(a1Inbox?.state).toBe('PROCESSED');
    expect(a1Inbox?.pii_scrubbed_at).not.toBeNull();

    // (b) Реальный A3 phone_<token>: PHONE-заявка с шифрованным контактом + issuePhoneLink -> bot_started(phone_<token>) -> MAX_BOT_CONTACT -> bindPhoneLink
    const a3Subject = '9007199254749801';
    const a3ChatId = '9007199254749802';
    const a3Phone = '+79009800202';
    const phoneReqId = randomUUID();
    const phoneContactId = randomUUID();

    await fx.basis(async (client) => {
      const customerId = randomUUID();
      const preferenceId = randomUUID();
      const addressId = randomUUID();
      const applianceId = randomUUID();
      const sourceEntryId = randomUUID();
      const sourceVersionId = randomUUID();
      const eventId = randomUUID();
      const correlationId = randomUUID();
      const auditId = randomUUID();
      const outboxId = randomUUID();
      const manualEvidenceId = randomUUID();
      const phoneEvidenceId = randomUUID();
      const cfg = { ring, keySlots, environment: 'SYNTHETIC' };
      const details = JSON.stringify({ requestId: phoneReqId, status: 'NEW', version: 1 });

      await client.query(
        `INSERT INTO foundation.reference_entries (id, type, scope, city_id, code)
         VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
        [sourceEntryId, `PHONE_MAX_E2E_${sourceEntryId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.reference_entry_versions
           (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
         VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'Телефон MAX E2E', clock_timestamp(), 'system:max-a3-e2e', NULL)`,
        [sourceVersionId, sourceEntryId],
      );
      await client.query(
        `UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`,
        [sourceEntryId, sourceVersionId],
      );

      await client.query('INSERT INTO foundation.customers (id) VALUES ($1)', [customerId]);
      await client.query(
        `INSERT INTO foundation.requests
           (id, customer_id, city_id, intake_city_version_id, workflow_package_id, intake_policy_revision_id,
            type, status, current_contact_revision_id, current_address_revision_id,
            current_appliance_revision_id, current_preference_revision_id)
         VALUES ($1, $2, $3, $4, $5, $5, 'REPAIR', 'NEW', $6, $7, $8, $9)`,
        [phoneReqId, customerId, fx.cityId, fx.cityVersionId, fx.policyId, phoneContactId, addressId, applianceId, preferenceId],
      );
      await writeContact(client, cfg, phoneReqId, phoneContactId, 1, 'PHONE', { name: 'Константин', phone: a3Phone });
      await writePreference(client, phoneReqId, preferenceId, 1, 'PHONE', 'Europe/Moscow');
      await writeAddress(client, cfg, { id: phoneReqId, city_id: fx.cityId }, addressId, 1, { street: 'Арбат', building: '5' });
      await writeAppliance(client, cfg, phoneReqId, applianceId, 1, { categoryId }, { faultIds: [faultId] });
      await client.query(
        `INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id)
         VALUES ($1, $2, $3)`,
        [phoneReqId, sourceEntryId, sourceVersionId],
      );
      await client.query(
        `INSERT INTO foundation.request_staff_evidence (id, request_id, staff_id, purpose, procedure_revision, valid_until)
         VALUES ($1, $2, $3, 'MANUAL_INTAKE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour'),
                ($4, $2, $3, 'PHONE_GIVE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour')`,
        [manualEvidenceId, phoneReqId, fx.staffId, phoneEvidenceId],
      );
      await client.query(
        `INSERT INTO foundation.request_events
           (id, request_id, command, principal, operation, idempotency_key, actor_type, actor_staff_id,
            resulting_version, correlation_id, details)
         VALUES ($1, $2, 'CreateRepair', $3, 'CreateRepair', $4, 'STAFF', $5, 1, $6, $7::jsonb)`,
        [eventId, phoneReqId, `STAFF:${fx.staffId}`, randomUUID(), fx.staffId, correlationId, details],
      );
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1, 'CreateRepair', $2, $3::jsonb)`,
        [auditId, correlationId, details],
      );
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1, $2, 'REQUEST_EFFECT_RECORDED', $3::jsonb)`,
        [outboxId, eventId, JSON.stringify({ requestId: phoneReqId, version: 1 })],
      );
      await client.query(
        `INSERT INTO foundation.request_command_receipts
           (event_id, request_id, version, correlation_id, command, key_id, fingerprint, resulting_status, audit_id, outbox_id)
         VALUES ($1, $2, 1, $3, 'CreateRepair', $4, $5, 'NEW', $6, $7)`,
        [eventId, phoneReqId, correlationId, ring.activeHmacKeyId, randomBytes(32), auditId, outboxId],
      );
      await client.query(
        `INSERT INTO foundation.phone_permission_events (id, request_id, contact_revision_id, action, event_id, staff_evidence_id)
         VALUES ($1, $2, $3, 'GIVEN', $4, $5)`,
        [randomUUID(), phoneReqId, phoneContactId, eventId, phoneEvidenceId],
      );
    });

    const preliminaryPorts: PreliminaryPorts = {
      ring,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      keySlots,
      revocationGate: gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fx.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      quotaBoundary: 'COMPOSITION',
      codeTtlMs: 900_000,
      invitationTtlMs: 900_000,
      draftTtlMs: 86_400_000,
      serviceNumber: () => Promise.resolve('+70000000000'),
      limits: {
        issueSource: null,
        issueGlobal: null,
        matchStaff: null,
        matchCity: null,
        invitationIssue: null,
        invitationRedeem: null,
      },
      consentDocumentVersion: () => Promise.resolve(fx.consentDocumentVersionId),
    };
    const issuedPhoneLink = await fx.asRuntime(async (client) => {
      const req = await requestRow(client, phoneReqId, false);
      if (!req) { throw new Error('expected phone request row'); }
      return issuePhoneLink(client, preliminaryPorts, {
        requestId: phoneReqId,
        contactRevisionId: phoneContactId,
        staffId: fx.staffId,
        ifMatch: requestRepresentation('STAFF', req, true).etag,
        callRef: `synthetic-max-call-${randomUUID()}`,
        key: randomUUID(),
      });
    });

    const a3StartRes = await postWebhook(connectionId, `{
      "update_type": "bot_started",
      "timestamp": ${String(Date.now())},
      "chat_id": ${a3ChatId},
      "payload": ${JSON.stringify(`phone_${issuedPhoneLink.token}`)},
      "user": { "user_id": ${a3Subject}, "name": "Константин" }
    }`);
    expect(a3StartRes.status).toBe(200);
    expect(extractInlineButtons(must(botCalls.at(-1), 'a3StartCall')).some((b) => b.type === 'request_contact')).toBe(true);

    const a3NowMs = Date.now();
    const a3Vcf = `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Константин\r\nTEL;TYPE=CELL:${a3Phone}\r\nEND:VCARD\r\n`;
    const a3VcfHash = createHmac('sha256', ACCESS_TOKEN).update(a3Vcf, 'utf8').digest('hex');
    const a3ContactRes = await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(a3NowMs)},
      "message": {
        "timestamp": ${String(a3NowMs)},
        "sender": { "user_id": ${a3Subject}, "name": "Константин" },
        "recipient": { "chat_id": ${a3ChatId}, "chat_type": "dialog" },
        "body": {
          "mid": "mid-a3-e2e-contact",
          "text": "",
          "attachments": [{
            "type": "contact",
            "payload": {
              "vcf_info": ${JSON.stringify(a3Vcf)},
              "hash": ${JSON.stringify(a3VcfHash)},
              "max_info": { "user_id": ${a3Subject}, "name": "Константин" }
            }
          }]
        }
      }
    }`);
    expect(a3ContactRes.status).toBe(200);

    const { rows: [a3Challenge] } = await fx.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.request_phone_link_challenges WHERE id = $1::uuid`,
      [issuedPhoneLink.invitationId],
    );
    expect(a3Challenge?.state).toBe('CONSUMED');

    const { rows: [a3Binding] } = await fx.migrator.query<{ binding_id: string; endpoint_id: string }>(
      `SELECT eb.id AS binding_id, ce.id AS endpoint_id
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
      [connectionId, a3Subject],
    );
    expect(a3Binding?.binding_id).toBeTruthy();

    const { rows: [a3Origin] } = await fx.migrator.query<{ endpoint_id: string }>(
      `SELECT endpoint_id FROM foundation.request_channel_origins WHERE request_id = $1::uuid`,
      [phoneReqId],
    );
    expect(a3Origin?.endpoint_id).toBe(a3Binding?.endpoint_id);

    const { rows: [a3Inbox] } = await fx.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2`,
      [connectionId, `max:msg:${a3ChatId}:mid-a3-e2e-contact`],
    );
    expect(a3Inbox?.state).toBe('PROCESSED');
    expect(a3Inbox?.pii_scrubbed_at).not.toBeNull();
  });

  it('аудит-регрессия R3: атомарное погашение single_use в транзакции домена и fencing по foundation.file_runtime_epochs в createMaxTCompositionModule', async () => {
    const fx = must(fixture, 'fixture');
    const subject = '9007199254749901';
    const chatId = '9007199254749902';

    // 1. Вставляем контакт -> попадаем на CROSS_CHANNEL_CONSENT с single_use кнопкой «Разрешить».
    const nowMs = Date.now();
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Дмитрий\r\nTEL;TYPE=CELL:+79009901122\r\nEND:VCARD\r\n';
    const vcfHash = createHmac('sha256', ACCESS_TOKEN).update(vcf, 'utf8').digest('hex');
    await postWebhook(connectionId, `{
      "update_type": "message_created",
      "timestamp": ${String(nowMs)},
      "message": {
        "timestamp": ${String(nowMs)},
        "sender": { "user_id": ${subject}, "name": "Дмитрий" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": {
          "mid": "mid-r3-single-use-contact",
          "text": "",
          "attachments": [{
            "type": "contact",
            "payload": {
              "vcf_info": ${JSON.stringify(vcf)},
              "hash": ${JSON.stringify(vcfHash)},
              "max_info": { "user_id": ${subject}, "name": "Дмитрий" }
            }
          }]
        }
      }
    }`);
    const consentCall = must(botCalls.at(-1), 'r3ConsentCall');
    const allowTok = must(
      extractInlineButtons(consentCall).find((b) => b.text.includes('Разрешить'))?.payload,
      'r3AllowTok',
    );

    // 2. Погашение single_use токена происходит атомарно внутри доменной транзакции consent -> consumed_at фиксируется в БД.
    const cbRes = await postWebhook(connectionId, `{
      "update_type": "message_callback",
      "timestamp": ${String(Date.now())},
      "callback": {
        "timestamp": ${String(Date.now())},
        "callback_id": "cb-r3-atomic-consent",
        "payload": ${JSON.stringify(allowTok)},
        "user": { "user_id": ${subject}, "name": "Дмитрий" }
      },
      "message": {
        "timestamp": ${String(Date.now())},
        "sender": { "user_id": ${subject}, "name": "Дмитрий" },
        "recipient": { "chat_id": ${chatId}, "chat_type": "dialog" },
        "body": { "mid": "mid-r3-cb", "text": "" }
      }
    }`);
    expect(cbRes.status).toBe(200);

    const { rows: [tokRow] } = await fx.migrator.query<{ consumed_at: Date | null }>(
      `SELECT consumed_at FROM foundation.channel_ui_actions WHERE token = $1`,
      [allowTok],
    );
    expect(tokRow?.consumed_at).not.toBeNull();

    // 3. Проверка отсутствия хардкода runtimeEpoch: () => 1: повышение foundation.file_runtime_epochs блокирует старый claim.
    const { rows: [epRow] } = await fx.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.channel_endpoints WHERE connection_id = $1::uuid AND subject = $2`,
      [connectionId, subject],
    );
    expect(epRow?.id).toBeTruthy();

    const ctx: P07ChannelContext = {
      provider: 'MAX',
      connectionId,
      environment: 'SYNTHETIC',
      subject,
    };
    const proof = makeProof(ctx, '+79009901122');
    const draftPorts: ClientFilesServicePorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
      audit: createHistoryAudit(fx.runtime),
      journal,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      storage,
      ledger,
      sanitizer: createSharpClientFileSanitizer(),
      quarantineBucket: 'client-files-quarantine',
      sanitizedBucket: 'client-files-sanitized',
      fStorageReader: (b, k) => storage.getObject(b, k),
    };
    const opened = await openClientIntakeDraft(fx.runtime, draftPorts, {
      context: ctx,
      proof,
      documentVersionId: fx.consentDocumentVersionId,
      evidenceRef: randomUUID(),
      idempotencyKey: randomUUID(),
    });
    const pngBytes = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 100, g: 150, b: 200 } },
    }).png().toBuffer();
    const intent = await createClientFileIntent(fx.runtime, draftPorts, {
      context: ctx,
      draftId: opened.draftId,
      declaredMime: 'image/png',
      declaredBytes: pngBytes.byteLength,
      idempotencyKey: randomUUID(),
    });
    await uploadClientFileAttempt(fx.runtime, draftPorts, {
      context: ctx,
      intentId: intent.intentId,
      rawBytes: pngBytes,
    });
    const published = await processAndPublishClientFile(fx.runtime, draftPorts, intent.intentId);
    expect(published.state).toBe('READY');

    const submitted = await fx.asRuntime((client) =>
      applyChannelSubmit(
        client,
        {
          ring,
          keySlots,
          policyId: fx.policyId,
          activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
          revocationGate: gate,
          city: () => Promise.resolve({ cityId: fx.cityId, cityVersionId: fx.cityVersionId, timezone: 'Europe/Moscow' }),
          workflow: () => Promise.resolve('wf-r2-p05-v1'),
          target: () => 'NEW',
          aggregate: async (c, inp) => {
            const cfg = { ring, keySlots, environment: 'SYNTHETIC' };
            if (!inp.row.current_contact_revision_id || !inp.row.current_preference_revision_id
              || !inp.row.current_address_revision_id || !inp.row.current_appliance_revision_id) {
              throw new Error('Missing revision ids');
            }
            await writeContact(c, cfg, inp.row.id, inp.row.current_contact_revision_id, 1, 'MESSENGER', inp.contact);
            await writePreference(c, inp.row.id, inp.row.current_preference_revision_id, 1, 'MESSENGER', inp.timezone, undefined, undefined, inp.form.preferredWindows);
            await writeAddress(c, cfg, inp.row, inp.row.current_address_revision_id, 1, inp.form.address);
            await writeAppliance(c, cfg, inp.row.id, inp.row.current_appliance_revision_id, 1, inp.form.appliance, inp.form.fault);
          },
        },
        {
          channel: ctx,
          proof,
          draftId: opened.draftId,
          attachmentIntentIds: [intent.intentId],
          form: {
            appliance: { categoryId, brandId },
            fault: { faultIds: [faultId] },
            address: { street: 'ул. Эпохи', building: '1' },
            noCall: true,
            consent: { documentVersionId: fx.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
          idempotencyKey: randomUUID(),
        },
      ),
    );
    const uiStore = createPgUiActionStore(fx.runtime);
    const sheetTok = await uiStore.issue({
      connectionId,
      subject,
      actionKind: 'OPEN_FILES_SHEET',
      targetRef: submitted.receipt.requestId,
      singleUse: false,
    });
    const initData = signInitData(ACCESS_TOKEN, subject, Math.floor(Date.now() / 1000));
    const authHeaders = {
      'x-channel-connection-id': connectionId,
      'x-max-init-data': initData,
    };
    const bootRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/bootstrap`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ actionToken: sheetTok.token }),
    });
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as { requestHandle: string; files: Array<{ id: string }> };
    const fileId = must(bootJson.files[0]?.id, 'r3FileId');

    const claimRes = await fetch(`${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/claims`, {
      method: 'POST',
      headers: { ...authHeaders, 'x-request-handle': bootJson.requestHandle },
    });
    expect(claimRes.status).toBe(201);
    const claimJson = (await claimRes.json()) as { claimId: string; claimSecret: string };

    // Повышаем foundation.file_runtime_epochs -> ранее выданный claim должен отбиться как STALE_CLAIM (409).
    await fx.migrator.query(
      `INSERT INTO foundation.file_runtime_epochs (singleton, namespace_id, epoch, mode, opened_at)
       VALUES (true, $1::uuid, 2, 'ACTIVE', clock_timestamp())
       ON CONFLICT (singleton) DO UPDATE SET epoch = foundation.file_runtime_epochs.epoch + 1`,
      [randomUUID()],
    );
    const contentAfterBump = await fetch(
      `${baseUrl}/api/v1/channels/max/miniapp/files/${fileId}/claims/${claimJson.claimId}/content`,
      {
        method: 'GET',
        headers: {
          ...authHeaders,
          'x-request-handle': bootJson.requestHandle,
          'x-file-claim-secret': claimJson.claimSecret,
        },
      },
    );
    expect(contentAfterBump.status).toBe(409);
    expect(contentAfterBump.headers.get('cache-control')).toContain('no-store');
    const errJson = (await contentAfterBump.json()) as { code?: string };
    expect(errJson.code).toBe('STALE_CLAIM');
  });
});
