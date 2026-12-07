/**
 * P07-MAX-LIVE · Операционные ворота `Q18-2` / `Q18-3`, боевые шаблоны `FormattedText`,
 * вынос `createSyntheticTemplates`, расширение `LEGAL_PURPOSES` + сидинг `legal_documents`,
 * `t-worker.ts`, `max.module.ts` и неизменный Режим А
 * (docs/P07-MAX-LIVE-CONTRACT.md §2, §4.2, §5).
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { P03_LEGAL_PURPOSES } from '@fixlevelup/p03-contracts';
import type { ClientStatus } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attachWorkerRevocationGate,
  buildTWorkerAdapterRegistry,
  buildTWorkerNotificationPort,
  composeOutboxNotificationPorts,
} from '../src/bootstrap/t-worker.js';
import { createChannelOfferPorts } from '../src/channels/admin/ports.js';
import {
  DEFAULT_LIVE_LEGAL_DOCUMENTS,
  createConnectionSecretProvider,
  createLocalReportStore,
  loadLiveLegalDocumentsForDigest,
  seedLiveLegalDocuments,
  type LiveAcceptanceReport,
} from '../src/channels/live/index.js';
import { renderOutboundMaxBody } from '../src/channels/max/max.adapter.js';
import { MaxChannelModule, createMaxTCompositionModule } from '../src/channels/max/max.module.js';
import {
  MAX_RENDERED_TEXT_LENGTH,
  renderTgRichBlocks,
  renderVkFormattedText,
  textOf,
  type FormattedText,
} from '../src/channels/shared/typography.js';
import { createPayloadDecryptor, sealInquiryReply, sealMessagePayload } from '../src/contact-tasks/envelope.js';
import type { ClientFileLedgerPort } from '../src/files/client-files/index.js';
import { LocalDurableRevocationJournal } from '../src/history/revocation/port.js';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import type { GuardedPool } from '../src/infrastructure/admission/pool-guard.js';
import { OutboxStore } from '../src/infrastructure/outbox/outbox-store.js';
import type { OutboxNotificationPort } from '../src/infrastructure/outbox/outbox-worker.js';
import * as notificationsIndex from '../src/notifications/index.js';
import * as notificationsPorts from '../src/notifications/ports.js';
import {
  Q18GateError,
  Q18_3_PRODUCTION_POLICY,
  assertQ182TextsDigest,
  assertQ183PolicyDigest,
  computeQ182TextsDigest,
  computeQ183PolicyDigest,
  createProductionTemplates,
} from '../src/notifications/production-templates.js';
import { createSyntheticTemplates } from '../src/notifications/synthetic-templates.js';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { LEGAL_PURPOSES } from '../src/settings/legal/legal-contract.js';
import { purposeValue } from '../src/settings/legal/legal-input.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

function secretHex(seed: string): string {
  return createHash('sha256').update(seed, 'utf8').digest('hex');
}

function makeTestKeyring() {
  return loadKeyring({
    kek: [{ keyId: 'kek-q18-1', secretHex: secretHex('q18-kek-1') }],
    hmac: [{ keyId: 'hmac-q18-1', secretHex: secretHex('q18-hmac-1') }],
    numberDigest: [{ keyId: 'num-q18-1', secretHex: secretHex('q18-num-1') }],
    preliminaryCode: [{ keyId: 'code-q18-1', secretHex: secretHex('q18-code-1') }],
    clientHandle: [{ keyId: 'handle-q18-1', secretHex: secretHex('q18-handle-1') }],
    activeKekId: 'kek-q18-1',
    activeHmacKeyId: 'hmac-q18-1',
    activeNumberDigestKeyId: 'num-q18-1',
    activePreliminaryCodeKeyId: 'code-q18-1',
    activeClientHandleKeyId: 'handle-q18-1',
  });
}

function stubLedger(): ClientFileLedgerPort {
  return {
    appendDeletionEvent: () => Promise.resolve({
      seq: 1, hash: 'a'.repeat(64),
    }),
    verifyLineage: () => Promise.resolve({ continuous: true, headSeq: 0, headHash: '0'.repeat(64) }),
    readDeletionEvents: () => Promise.resolve([]),
    currentHead: () => Promise.resolve({
      confirmedGeneration: 0, headSeq: 0, headHash: '0'.repeat(64), attestedAfterRestore: true,
    }),
  };
}

function stubJournal() {
  return new LocalDurableRevocationJournal();
}

function defaultLegalDigests() {
  return DEFAULT_LIVE_LEGAL_DOCUMENTS.map((d) => ({
    purpose: d.purpose,
    kind: d.kind,
    checksum: createHash('sha256').update(d.body, 'utf8').digest('hex'),
  }));
}

function derLen(len: number): Buffer {
  if (len < 0x80) { return Buffer.from([len]); }
  const hex = len.toString(16);
  const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
  const bytes = Buffer.from(padded, 'hex');
  return Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function makeSyntheticRootPem(): string {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = Buffer.from('300a06082a8648ce3d040302', 'hex');
  const version = derTag(0xa0, derTag(0x02, Buffer.from([0x02])));
  const serial = derTag(0x02, Buffer.from([0x01]));
  const cnVal = derTag(0x0c, Buffer.from('Russian Trusted Root CA', 'utf8'));
  const rdn = derTag(0x31, derTag(0x30, Buffer.concat([Buffer.from('0603550403', 'hex'), cnVal])));
  const name = derTag(0x30, rdn);
  const validity = derTag(0x30, Buffer.concat([
    derUtcTime(new Date('2025-01-01T00:00:00Z')),
    derUtcTime(new Date('2035-01-01T00:00:00Z')),
  ]));
  const basicConstraints = derTag(0x30, Buffer.concat([
    Buffer.from('0603551d13', 'hex'),
    Buffer.from('0101ff', 'hex'),
    Buffer.from('040530030101ff', 'hex'),
  ]));
  const extensions = derTag(0xa3, derTag(0x30, basicConstraints));
  const tbs = derTag(0x30, Buffer.concat([version, serial, sigAlg, name, validity, name, spki, extensions]));
  const sig = sign('sha256', tbs, privateKey);
  const bitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derTag(0x30, Buffer.concat([tbs, sigAlg, bitString]));
  const b64 = certDer.toString('base64').match(/.{1,64}/gu)?.join('\n') ?? certDer.toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`;
}

describe('P07-MAX-LIVE · Q18-2, Q18-3, LEGAL_PURPOSES, t-worker.ts, max.module.ts и Режим А', () => {
  it('createProductionTemplates рендерит все 5 типов в FormattedText JSON без UUID/сырых enum-кодов и с кросс-платформенной изоляцией', () => {
    const prod = createProductionTemplates();
    const internalIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    ] as const;

    const statuses: readonly ClientStatus[] = ['ACCEPTED', 'UNDER_REVIEW', 'IN_PROGRESS', 'CLOSED', 'CANCELLED', 'UNKNOWN'];
    for (const status of statuses) {
      const rendered = prod.render({
        purpose: 'STATUS_CHANGED',
        publicNumber: 'FL-2026-0042',
        clientStatus: status,
        requestId: internalIds[0],
        requestVersion: 2,
        isGroupCopy: false,
      });
      const ast = JSON.parse(Buffer.from(rendered.body).toString('utf8')) as FormattedText;
      const flat = textOf(ast);
      expect(flat).not.toContain(internalIds[0]);
      expect(flat).not.toContain(status);
      expect(flat).toContain('FL-2026-0042');
    }

    const inputs = [
      {
        purpose: 'REQUEST_ACCEPTED' as const,
        publicNumber: 'FL-101',
        clientStatus: 'ACCEPTED' as const,
        requestId: internalIds[0],
        requestVersion: 1,
        isGroupCopy: false,
      },
      {
        purpose: 'STATUS_CHANGED' as const,
        publicNumber: 'FL-102',
        clientStatus: 'IN_PROGRESS' as const,
        requestId: internalIds[1],
        requestVersion: 3,
        isGroupCopy: true,
      },
      {
        purpose: 'STAFF_MESSAGE' as const,
        publicNumber: 'FL-103',
        requestId: internalIds[2],
        messageId: internalIds[3],
        body: 'Мастер **будет** [через 10 мин](https://evil.invalid) 😊',
        isGroupCopy: false,
      },
      {
        purpose: 'INQUIRY_REPLY' as const,
        taskId: internalIds[4],
        replyId: internalIds[5],
        body: 'Подскажите, пожалуйста, удобное время визита _сегодня_.',
      },
      {
        purpose: 'REMOVED_FROM_GROUP' as const,
        membershipId: internalIds[0],
        noticeId: internalIds[1],
      },
    ] as const;

    for (const input of inputs) {
      const out = prod.render(input);
      const utf8 = Buffer.from(out.body).toString('utf8');
      const ast = JSON.parse(utf8) as FormattedText;
      for (const uid of internalIds) {
        expect(utf8).not.toContain(uid);
      }

      // MAX escaped Markdown (экранирование пользовательских ** и [link](url))
      const maxText = renderOutboundMaxBody(out.body);
      expect(maxText.length).toBeGreaterThan(0);
      if (input.purpose === 'STAFF_MESSAGE') {
        expect(maxText).toContain('\\*\\*будет\\*\\*');
        expect(maxText).toContain('\\[через 10 мин\\]\\(https://evil.invalid\\)');
      }

      // VK UTF-16 format_data (без сырого Markdown)
      const vk = renderVkFormattedText(ast);
      expect(vk.formatData.version).toBe(1);
      expect(vk.formatData.items.some((item) => item.type === 'bold')).toBe(true);
      expect(vk.text).not.toContain('**Заявка');

      // Shared TG InputRichMessage blocks (typography.ts:313)
      const tgBlocks = renderTgRichBlocks(ast);
      expect(tgBlocks.length).toBeGreaterThan(0);
    }

    // Plain UTF-8 fallback для createSyntheticTemplates()
    const synOut = createSyntheticTemplates().render({
      purpose: 'REQUEST_ACCEPTED',
      publicNumber: 'FL-SYN-1',
      clientStatus: 'ACCEPTED',
      requestId: internalIds[0],
      requestVersion: 1,
      isGroupCopy: false,
    });
    expect(renderOutboundMaxBody(synOut.body)).toContain('FL-SYN-1');
  });

  it('createSyntheticTemplates вынесен в synthetic-templates.ts и отсутствует в ports.ts / index.ts', () => {
    expect('createSyntheticTemplates' in notificationsPorts).toBe(false);
    expect('createSyntheticTemplates' in notificationsIndex).toBe(false);
    const helpersSource = readFileSync(resolve(import.meta.dirname, 'p07-05-test-helpers.ts'), 'utf8');
    expect(helpersSource).toContain("from '../src/notifications/synthetic-templates.js'");
  });

  it('LEGAL_PURPOSES синхронизирован с CROSS_CHANNEL_IDENTITY в legal-contract.ts и legal-input.ts без изменения P03_LEGAL_PURPOSES', () => {
    expect(LEGAL_PURPOSES).toContain('CROSS_CHANNEL_IDENTITY');
    expect(purposeValue('CROSS_CHANNEL_IDENTITY')).toBe('CROSS_CHANNEL_IDENTITY');
    expect(P03_LEGAL_PURPOSES).toEqual(['REQUEST_PROCESSING', 'MARKETING']);
  });

  it('assertQ182TextsDigest и assertQ183PolicyDigest отказывают fail-closed при отсутствии, порче или расхождении', () => {
    const legalDocs = defaultLegalDigests();
    const validQ182 = computeQ182TextsDigest(legalDocs);
    const validQ183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);

    expect(assertQ182TextsDigest(validQ182, legalDocs)).toBe(validQ182);
    expect(assertQ183PolicyDigest(validQ183, Q18_3_PRODUCTION_POLICY)).toBe(validQ183);

    expect(() => assertQ182TextsDigest(undefined, legalDocs)).toThrow(Q18GateError);
    expect(() => assertQ182TextsDigest('bad', legalDocs)).toThrow(/Q18_2_DIGEST_INVALID/);
    expect(() => assertQ182TextsDigest('0'.repeat(64), legalDocs)).toThrow(/Q18_2_DIGEST_MISMATCH/);

    expect(() => assertQ183PolicyDigest(undefined)).toThrow(/Q18_3_DIGEST_MISSING/);
    expect(() => assertQ183PolicyDigest('xyz')).toThrow(/Q18_3_DIGEST_INVALID/);
    expect(() => assertQ183PolicyDigest('f'.repeat(64))).toThrow(/Q18_3_DIGEST_MISMATCH/);

    // Отсутствие REQUEST_PROCESSING или CROSS_CHANNEL_IDENTITY отклоняется fail-closed.
    const onlyReq = legalDocs.filter((d) => d.purpose === 'REQUEST_PROCESSING');
    expect(() => assertQ182TextsDigest(computeQ182TextsDigest(onlyReq), onlyReq)).toThrow(/Q18_2_LEGAL_DOCUMENTS_INCOMPLETE/);
    const onlyCross = legalDocs.filter((d) => d.purpose === 'CROSS_CHANNEL_IDENTITY');
    expect(() => assertQ182TextsDigest(computeQ182TextsDigest(onlyCross), onlyCross)).toThrow(/Q18_2_LEGAL_DOCUMENTS_INCOMPLETE/);
  });

  it('composeOutboxNotificationPorts запрещает коллизию eventType, делегирует sweep и сохраняет неуменьшаемый leaseMs', async () => {
    const sweeps: string[] = [];
    const p1: OutboxNotificationPort = {
      leaseMs: 15_000,
      bind: () => new Map([['EV_A', () => Promise.resolve()]]),
      sweep: () => { sweeps.push('p1'); return Promise.resolve(); },
    };
    const p2: OutboxNotificationPort = {
      leaseMs: 45_000,
      bind: () => new Map([['EV_B', () => Promise.resolve()]]),
      sweep: () => { sweeps.push('p2'); return Promise.resolve(); },
    };
    const dup: OutboxNotificationPort = {
      leaseMs: 20_000,
      bind: () => new Map([['EV_A', () => Promise.resolve()]]),
      sweep: () => Promise.resolve(),
    };

    const fakeStore = Object.create(OutboxStore.prototype) as OutboxStore;
    const fakePool = Object.create({}) as GuardedPool;
    const composed = composeOutboxNotificationPorts([p1, p2]);
    expect(composed).toBeDefined();
    expect(composed?.leaseMs).toBe(45_000);
    const bound = composed?.bind(fakeStore);
    expect([...(bound?.keys() ?? [])]).toEqual(['EV_A', 'EV_B']);
    await composed?.sweep(fakePool);
    expect(sweeps).toEqual(['p1', 'p2']);

    const conflicting = composeOutboxNotificationPorts([p1, dup]);
    expect(() => conflicting?.bind(fakeStore)).toThrow(/Duplicate outbox notification handler for eventType: EV_A/);
  });

  it('buildTWorkerNotificationPort подключает payloadDecryptor + gate и отказывает fail-closed при нарушении ворот LIVE', async () => {
    const ring = makeTestKeyring();
    const legalDocs = defaultLegalDigests();
    const q182 = computeQ182TextsDigest(legalDocs);
    const q183 = computeQ183PolicyDigest(Q18_3_PRODUCTION_POLICY);
    const rootPem = makeSyntheticRootPem();

    // Проверим createPayloadDecryptor на реальном конверте P07-05b
    const decryptor = createPayloadDecryptor(ring, 'LIVE');
    const reqId = randomUUID();
    const msgId = randomUUID();
    const sealedMsg = sealMessagePayload(ring, { environment: 'LIVE', requestId: reqId, messageId: msgId }, 'Привет от мастера');
    expect(decryptor.decryptMessagePayload({
      id: randomUUID(),
      messageId: msgId,
      expectedRequestId: reqId,
      ...sealedMsg,
    })).toBe('Привет от мастера');

    const taskId = randomUUID();
    const replyId = randomUUID();
    const sealedReply = sealInquiryReply(ring, { environment: 'LIVE', taskId, replyId }, 'Ответ по обращению');
    expect(decryptor.decryptInquiryReply({
      id: replyId,
      callbackRequestId: taskId,
      staffId: randomUUID(),
      ...sealedReply,
    })).toBe('Ответ по обращению');

    const mockPool = {
      connect: () => Promise.resolve({
        query: (_sql: string, params?: readonly unknown[]) => {
          const purpose = params?.[0];
          const found = legalDocs.find((d) => d.purpose === purpose);
          if (!found) { return Promise.resolve({ rows: [] }); }
          return Promise.resolve({
            rows: [{
              id: randomUUID(),
              document_id: randomUUID(),
              purpose: found.purpose,
              kind: found.kind,
              version: 1,
              title: 'Consent',
              body: 'Body',
              checksum: found.checksum,
              legal_basis: '152-ФЗ',
              source_ref: 'ref',
              reviewed_by: randomUUID(),
              published_at: new Date(),
            }],
          });
        },
        release: () => undefined,
      }),
    };

    // SYNTHETIC с корректным FIXLEVELUP_NOTIFICATIONS_SINCE собирается успешно
    const port = await buildTWorkerNotificationPort({
      env: {
        FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC',
        FIXLEVELUP_NOTIFICATIONS_SINCE: '2026-12-06T00:00:00.000Z',
        FIXLEVELUP_Q18_2_TEXTS_DIGEST: q182,
        FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
      },
      pool: mockPool as unknown as Parameters<typeof buildTWorkerNotificationPort>[0]['pool'],
      gate: new RevocationRuntimeGate(),
      logger: new SafeLogger('worker'),
      keyring: ring,
      adapters: { forConnection: () => undefined },
    });
    expect(port.leaseMs).toBe(Q18_3_PRODUCTION_POLICY.timing.leaseMs);

    // LIVE без FIXLEVELUP_Q18_2_TEXTS_DIGEST отказывает fail-closed (при валидном TLS пуле — проверим отказ на Q18)
    const tls = await import('node:tls');
    const originalCerts = tls.getCACertificates('default');
    tls.setDefaultCACertificates([rootPem]);
    try {
      await expect(buildTWorkerNotificationPort({
        env: {
          FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE',
          FIXLEVELUP_NOTIFICATIONS_SINCE: '2026-12-06T00:00:00.000Z',
          FIXLEVELUP_Q18_3_POLICY_DIGEST: q183,
        },
        pool: mockPool as unknown as Parameters<typeof buildTWorkerNotificationPort>[0]['pool'],
        gate: new RevocationRuntimeGate(),
        logger: new SafeLogger('worker'),
        keyring: ring,
        adapters: { forConnection: () => undefined },
      })).rejects.toThrow(/Q18_2_DIGEST_MISSING/);
    } finally {
      tls.setDefaultCACertificates(originalCerts);
    }
  });

  it('max.module.ts применяет fail-closed FIXLEVELUP_CHANNEL_ENVIRONMENT, secretRef и обязательный offerPorts в LIVE', () => {
    const ring = makeTestKeyring();
    const pool = { connect: () => Promise.reject(new Error('unused')) };
    const connId = randomUUID();
    const common = {
      pool,
      revocationGate: new RevocationRuntimeGate(),
      revocationJournal: stubJournal(),
      clientFileLedger: stubLedger(),
      logger: new SafeLogger('api'),
      overrides: { keyring: ring },
    };

    // Отказ при NODE_ENV=production без FIXLEVELUP_CHANNEL_ENVIRONMENT
    expect(() => createMaxTCompositionModule({
      ...common,
      env: { NODE_ENV: 'production' },
    })).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT/);

    // Отказ при невалидном FIXLEVELUP_CHANNEL_ENVIRONMENT
    expect(() => createMaxTCompositionModule({
      ...common,
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'STAGING' },
    })).toThrow(/Invalid FIXLEVELUP_CHANNEL_ENVIRONMENT/);

    // Отказ при расхождении FIXLEVELUP_CHANNEL_ENVIRONMENT и specs[].environment
    expect(() => createMaxTCompositionModule({
      ...common,
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      offerPorts: createChannelOfferPorts({ environment: 'SYNTHETIC' }),
      overrides: {
        keyring: ring,
        connections: [{
          connectionId: connId,
          environment: 'LIVE',
          accessToken: 'max_syn_tok_1',
          webhookSecret: 'max_syn_sec_1',
        }],
      },
    })).toThrow(/conflicts/);

    // Отказ в LIVE без offerPorts
    expect(() => createMaxTCompositionModule({
      ...common,
      env: {
        FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE',
        MAX_BOT_LIVE: JSON.stringify({
          accessToken: 'max_syn_tok_live',
          activeWebhookSecrets: ['max_syn_sec_live_1', 'max_syn_sec_live_2'],
        }),
      },
      overrides: {
        keyring: ring,
        connections: [{
          connectionId: connId,
          environment: 'LIVE',
          secretRef: 'env:max_bot_live',
        }],
      },
    })).toThrow(/offerPorts is required in LIVE/);

    // Успешный запуск в LIVE с offerPorts + secretRef (env:max_bot_live) и кастомным secretProvider
    try {
      const customProvider = createConnectionSecretProvider({
        env: {
          MAX_BOT_LIVE: JSON.stringify({
            accessToken: 'max_syn_tok_custom',
            activeWebhookSecrets: ['max_syn_sec_custom_1'],
          }),
        },
      });
      const mod = createMaxTCompositionModule({
        ...common,
        offerPorts: createChannelOfferPorts({ environment: 'LIVE' }),
        secretProvider: customProvider,
        env: {
          FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE',
          FIXLEVELUP_MAX_KEY_SLOTS_DIR: '/tmp/unused-slots',
        },
        overrides: {
          keyring: ring,
          connections: [{
            connectionId: connId,
            environment: 'LIVE',
            secretRef: 'env:max_bot_live',
          }],
        },
      });
      expect(mod.controllers).toHaveLength(2);
    } finally {
      MaxChannelModule.unregister();
    }

    // Кастомный secretProvider без resolveSync отклоняется fail-closed
    expect(() => createMaxTCompositionModule({
      ...common,
      offerPorts: createChannelOfferPorts({ environment: 'LIVE' }),
      secretProvider: { resolve: () => Promise.reject(new Error('unused')) },
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' },
      overrides: {
        keyring: ring,
        connections: [{
          connectionId: connId,
          environment: 'LIVE',
          secretRef: 'env:max_bot_live',
        }],
      },
    })).toThrow(/resolveSync/);
  });

  it('buildTWorkerAdapterRegistry регистрирует MAX и VK адаптеры с long-lived pool (inline и secretRef) и проверяет environment', () => {
    const maxConnId = randomUUID();
    const vkConnId = randomUUID();
    let poolConnectCalls = 0;
    const pool = {
      connect: () => {
        poolConnectCalls += 1;
        return Promise.reject(new Error('stub-pool'));
      },
    };
    const registry = buildTWorkerAdapterRegistry(
      {
        FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify([{
          connectionId: maxConnId,
          environment: 'LIVE',
          secretRef: 'env:max_bot_worker',
        }]),
        MAX_BOT_WORKER: JSON.stringify({
          accessToken: 'max_syn_tok_w',
          activeWebhookSecrets: ['max_syn_wh_w'],
        }),
        FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
          connectionId: vkConnId,
          environment: 'LIVE',
          groupId: '987654',
          confirmationToken: 'vk_conf_w',
          accessToken: 'vk_tok_w',
          webhookSecret: 'vk_wh_w',
        }]),
      },
      'LIVE',
      new SafeLogger('worker'),
      undefined,
      pool,
    );
    expect(registry.forConnection(maxConnId)?.capabilities().provider).toBe('MAX');
    expect(registry.forConnection(vkConnId)?.capabilities().provider).toBe('VK');
    expect(poolConnectCalls).toBe(0);

    // VK adapter resolved via secretRef in buildTWorkerAdapterRegistry
    const vkSecretConnId = randomUUID();
    const secretRefRegistry = buildTWorkerAdapterRegistry(
      {
        FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
          connectionId: vkSecretConnId,
          environment: 'LIVE',
          secretRef: 'env:vk_bot_worker',
        }]),
        VK_BOT_WORKER: JSON.stringify({
          groupId: '123456',
          confirmationToken: 'vk_conf_secret',
          accessToken: 'vk_tok_secret',
          activeWebhookSecrets: ['vk_wh_secret'],
        }),
      },
      'LIVE',
      new SafeLogger('worker'),
      undefined,
      pool,
    );
    expect(secretRefRegistry.forConnection(vkSecretConnId)?.capabilities().provider).toBe('VK');

    expect(() => buildTWorkerAdapterRegistry(
      {
        FIXLEVELUP_VK_CONNECTIONS_JSON: JSON.stringify([{
          connectionId: vkConnId,
          environment: 'SYNTHETIC',
          groupId: '987654',
          confirmationToken: 'vk_conf_w',
          accessToken: 'vk_tok_w',
          webhookSecret: 'vk_wh_w',
        }]),
      },
      'LIVE',
      new SafeLogger('worker'),
      undefined,
      pool,
    )).toThrow(/disagrees/);
  });

  it('attachWorkerRevocationGate читает boot_token без перезаписи БД и отказывает fail-closed при runtime_ready !== true', async () => {
    const existingBootToken = randomUUID();
    const executedSql: string[] = [];
    const gate = new RevocationRuntimeGate();

    const readyPool = {
      query: (sql: string) => {
        executedSql.push(sql);
        return Promise.resolve({
          rows: [{
            runtime_ready: true,
            boot_token: existingBootToken,
            reconciled_db_oid: '16384',
            reconciled_postmaster_start: '2026-12-06 10:00:00+00',
            db_oid: '16384',
            postmaster_start: '2026-12-06 10:00:00+00',
            db_matches: true,
          }],
        });
      },
    };

    const attachedToken = await attachWorkerRevocationGate(
      readyPool as unknown as Parameters<typeof attachWorkerRevocationGate>[0],
      gate,
    );
    expect(attachedToken).toBe(existingBootToken);
    expect(gate.bootToken).toBe(existingBootToken);
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).not.toMatch(/\b(?:UPDATE|INSERT|DELETE)\b/iu);

    // Отказ fail-closed при runtime_ready !== true
    const notReadyGate = new RevocationRuntimeGate();
    const notReadyPool = {
      query: () => Promise.resolve({
        rows: [{
          runtime_ready: false,
          boot_token: existingBootToken,
          reconciled_db_oid: '16384',
          reconciled_postmaster_start: '2026-12-06 10:00:00+00',
          db_oid: '16384',
          postmaster_start: '2026-12-06 10:00:00+00',
          db_matches: true,
        }],
      }),
    };
    await expect(
      attachWorkerRevocationGate(
        notReadyPool as unknown as Parameters<typeof attachWorkerRevocationGate>[0],
        notReadyGate,
      ),
    ).rejects.toThrow();
    expect(notReadyGate.bootToken).toBeNull();

    // Отказ fail-closed при несовпадении epoch (db_oid / postmaster_start)
    const mismatchedEpochPool = {
      query: () => Promise.resolve({
        rows: [{
          runtime_ready: true,
          boot_token: existingBootToken,
          reconciled_db_oid: '16384',
          reconciled_postmaster_start: '2026-12-06 10:00:00+00',
          db_oid: '99999',
          postmaster_start: '2026-12-06 10:00:00+00',
          db_matches: false,
        }],
      }),
    };
    await expect(
      attachWorkerRevocationGate(
        mismatchedEpochPool as unknown as Parameters<typeof attachWorkerRevocationGate>[0],
        notReadyGate,
      ),
    ).rejects.toThrow();
    expect(notReadyGate.bootToken).toBeNull();
  });

  it('createLocalReportStore допускает идемпотентный повтор с тем же SHA-256 и отвергает несовпадающий отчёт', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'p07-q18-report-idemp-'));
    try {
      const store = createLocalReportStore(dir);
      const runId = randomUUID();
      const baseReport: LiveAcceptanceReport = {
        schemaVersion: 1,
        provider: 'MAX',
        connectionId: randomUUID(),
        configurationRevision: 1,
        credentialKeyVersion: 'k1',
        protocolRef: 'max-bot-v1',
        gitSha: 'deadbeef',
        q18_2_texts_digest: 'a'.repeat(64),
        q18_3_policy_digest: 'b'.repeat(64),
        russianTrustedCaVerified: true,
        participantRef: 'participant-01',
        authorizationRef: 'auth-01',
        scenarios: [{ id: 'MAX-L1', status: 'PASS' }],
        notReadyBoundaries: ['P09B', 'P11A'],
        vkProofAutoEnable: false,
      };

      const first = await store.writeReport(runId, baseReport);
      const retrySame = await store.writeReport(runId, baseReport);
      expect(retrySame).toEqual(first);

      await expect(store.writeReport(runId, {
        ...baseReport,
        gitSha: 'different-sha',
      })).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('safeUserSpan в createProductionTemplates не разрывает суррогатную пару UTF-16 при обрезке', () => {
    const prod = createProductionTemplates();
    const prefixRendered = prod.render({
      purpose: 'INQUIRY_REPLY',
      taskId: randomUUID(),
      replyId: randomUUID(),
      body: '',
    });
    const prefixLen = textOf(JSON.parse(Buffer.from(prefixRendered.body).toString('utf8')) as FormattedText).length - 1;
    const remaining = Math.max(1, MAX_RENDERED_TEXT_LENGTH - prefixLen);
    // Ставим суррогатную пару ровно на границу обрезки (index = remaining - 2, remaining - 1).
    const body = `${'a'.repeat(remaining - 2)}😊tail`;
    const rendered = prod.render({
      purpose: 'INQUIRY_REPLY',
      taskId: randomUUID(),
      replyId: randomUUID(),
      body,
    });
    const fullText = textOf(JSON.parse(Buffer.from(rendered.body).toString('utf8')) as FormattedText);
    expect(fullText.endsWith('…')).toBe(true);
    // Убеждаемся, что перед '…' нет оторванного high surrogate (0xD800..0xDBFF).
    const codeBeforeEllipsis = fullText.charCodeAt(fullText.length - 2);
    expect(codeBeforeEllipsis >= 0xd800 && codeBeforeEllipsis <= 0xdbff).toBe(false);
  });

  it('сохраняет инварианты Режима А (tsconfig.build.json, build-release.mjs и 6 литералов channel_* в safe-logger.ts)', () => {
    const apiDir = resolve(import.meta.dirname, '..');
    const tsconfigBuild = JSON.parse(readFileSync(resolve(apiDir, 'tsconfig.build.json'), 'utf8')) as {
      exclude: readonly string[];
    };
    expect(tsconfigBuild.exclude).toContain('src/channels');
    expect(tsconfigBuild.exclude).toContain('src/notifications');
    expect(tsconfigBuild.exclude).toContain('src/bootstrap/t-main.ts');

    const buildRelease = readFileSync(resolve(apiDir, 'scripts/build-release.mjs'), 'utf8');
    expect(buildRelease).toContain("'channels'");
    expect(buildRelease).toContain("'notifications'");

    const safeLogger = readFileSync(resolve(apiDir, 'src/runtime/safe-logger.ts'), 'utf8');
    const channelLiterals = [...safeLogger.matchAll(/'channel_[a-z_]+'/g)].map((m) => m[0]);
    expect(channelLiterals).toHaveLength(6);
  });
});

p07DatabaseIntegration('P07-MAX-LIVE · БД сидинг REQUEST_PROCESSING и CROSS_CHANNEL_IDENTITY (legal_documents)', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 60_000);

  it('идемпотентно сидит REQUEST_PROCESSING и CROSS_CHANNEL_IDENTITY с SYSTEM ADMIN reviewed_by и SHA-256 checksum и проходит Q18-2', async () => {
    const first = await seedLiveLegalDocuments(fixture.runtime);
    expect(first).toHaveLength(2);
    for (const entry of first) {
      expect(entry.kind).toBe('CONSENT_FORM');
      expect(entry.reviewedBy).toBe(fixture.staffId);
      expect(entry.checksum).toMatch(/^[0-9a-f]{64}$/);
    }

    // Повторный вызов идемпотентен (UNCHANGED)
    const second = await seedLiveLegalDocuments(fixture.runtime);
    expect(second.every((e) => e.action === 'UNCHANGED')).toBe(true);

    const docsForDigest = await fixture.asRuntime((client) => loadLiveLegalDocumentsForDigest(client));
    expect(docsForDigest).toHaveLength(2);
    const digest = computeQ182TextsDigest(docsForDigest);
    expect(assertQ182TextsDigest(digest, docsForDigest)).toBe(digest);
  });
});
