/**
 * P07-ADAPTER-CORE · контрактные инварианты общего пакета адаптеров
 * (docs/P07-ADAPTER-CONTRACT.md §2.1–§2.3, §2.5, §7, §8.1).
 *
 * Здесь проверяется именно КОНТРАКТ, а не платформа: `OutboundChannelAdapter`
 * остаётся алиасом `Adapter` из `notifications/ports.ts`, `VerifiedEvent`
 * несёт `readonly attachments: readonly PlatformAttachmentRef[]`, рендерер
 * пульта укладывается в лимиты `maxRows` / `maxTotalButtons` /
 * `maxCallbackDataBytes` (`64`/`255`/`1024`), кнопки `OPEN_LINK` и
 * `MINI_APP_FILES` передают только `#ui=…&c=…`, `FormattedText` не пропускает
 * сырые Markdown-маркеры, а `SendResult` соблюдает соотношения §2.1.
 *
 * Тест полностью детерминирован: без сети, без БД, без времени хоста.
 */
import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { createConnection, p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import {
  createIntakeBuilderDraftState,
  advanceIntakeWizard,
  createIntakeBuilderStore,
} from '../src/channels/shared/intake-wizard.js';
import { createPgLivingCardStateStore } from '../src/channels/shared/living-card-runner.js';
import { describe, expect, it } from 'vitest';
import type {
  AdapterCapabilities,
  P07ChannelProof,
  P07ProofAdmission,
  SenderLinkEvidence,
} from '@fixlevelup/p03-contracts/p07';
import type { Adapter } from '../src/notifications/ports.js';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { savePendingIntakeState, readPendingIntakeState } from '../src/requests/intake/channel-link.js';
import {
  LIVING_CARD_SCREEN_KINDS,
  MAX_CAPABILITIES,
  TELEGRAM_CAPABILITIES,
  TRANSPORT_REJECTION_STATUS,
  VK_CAPABILITIES,
  expectedProofMethods,
  sendResultViolations,
} from '../src/channels/shared/ports.js';
import type {
  ChannelInlineCipher,
  ChannelInlineEnvelope,
} from '../src/channels/shared/inline-cipher.js';
import {
  ChannelInlineCipherError,
  channelInlineJsonBuffer,
  createChannelInlineCipher,
  openChannelInlinePayload,
  sealChannelInlinePayload,
} from '../src/channels/shared/inline-cipher.js';
import type {
  DownloadedAttachment,
  ExtractedProof,
  InboundChannelAdapter,
  InboundRequest,
  LivingCardCapabilities,
  LivingCardRendererPort,
  LivingCardScreen,
  OutboundChannelAdapter,
  PlatformAttachmentRef,
  RenderedLivingCard,
  VerifiedEvent,
} from '../src/channels/shared/ports.js';
import { bold, link, plain } from '../src/channels/shared/typography.js';
import { TypographyError } from '../src/channels/shared/typography.js';
import {
  ChannelEndpointError,
  ENDPOINT_LOCK_SQL,
  ensureChannelEndpoint,
  recordEndpointPermissionEvent,
  SEND_BLOCKED_SOURCE_EPOCH_SQL,
  isStaleOrDuplicatePermissionEvent,
  sendBlockedSourceEpoch,
} from '../src/channels/shared/endpoints.js';

// Тип-уровневое доказательство: исходящий порт — ровно `Adapter`, без копии
// (алиас взаимно присваиваем, поэтому компилятор доказывает эквивалентность).
type Assert<T extends true> = T;
type IsAdapterAlias = OutboundChannelAdapter extends Adapter
  ? (Adapter extends OutboundChannelAdapter ? true : false)
  : false;
export type OutboundChannelAdapterIsAdapter = Assert<IsAdapterAlias>;

const NOW = new Date('2026-12-05T09:00:00.000Z');

const secret = (): string => randomBytes(32).toString('hex');

function ring(): KeyringConfig {
  return loadKeyring({
    kek: [{ keyId: 'kek-channel.v1', secretHex: secret() }],
    hmac: [{ keyId: 'hmac-channel.v1', secretHex: secret() }],
    activeKekId: 'kek-channel.v1',
    activeHmacKeyId: 'hmac-channel.v1',
  });
}

const RING: KeyringConfig = ring();

const ATTACHMENTS: readonly PlatformAttachmentRef[] = Object.freeze([
  Object.freeze({ fileId: 'file-1', declaredMime: 'image/jpeg', declaredSizeBytes: 1024 }),
  Object.freeze({ fileId: 'file-2', declaredMime: 'image/webp', declaredSizeBytes: null }),
]);

function verifiedEvent(overrides?: Partial<VerifiedEvent>): VerifiedEvent {
  return {
    provider: 'TG',
    connectionId: '018f0000-0000-7000-8000-000000000001',
    environment: 'SYNTHETIC',
    subject: '9000000001',
    chatAddress: '9000000001',
    externalEventId: '100500',
    kind: 'MESSAGE',
    receivedAt: '2026-12-05T09:00:00.000Z',
    payloadSha256: 'a'.repeat(64),
    proof: null,
    textBody: 'Bos',
    actionToken: null,
    callbackData: null,
    permissionChange: null,
    attachments: ATTACHMENTS,
    ...overrides,
  };
}

const SENDER_LINK: SenderLinkEvidence = Object.freeze({
  kind: 'TG_USER_ID_MATCH',
  contactUserId: '9000000001',
  fromId: '9000000001',
});

const ADMISSION: P07ProofAdmission = Object.freeze({
  receivedAt: '2026-12-05T09:00:01.000Z',
  validUntil: '2026-12-05T09:05:00.000Z',
  fresh: true,
});

function extractedProof(): ExtractedProof {
  return {
    method: 'TG_CONTACT_REQUEST',
    numberE164: '+79990000001',
    issuedAt: '2026-12-05T09:00:00.000Z',
    senderLink: SENDER_LINK,
    platformExpiresAt: null,
  };
}

function channelProof(): P07ChannelProof {
  return {
    provider: 'TG',
    connectionId: '018f0000-0000-7000-8000-000000000001',
    subject: '9000000001',
    method: 'TG_CONTACT_REQUEST',
    number: '+79990000001',
    payloadSha256: 'a'.repeat(64),
    issuedAt: '2026-12-05T09:00:00.000Z',
    admission: ADMISSION,
    senderLink: SENDER_LINK,
  };
}

/** Синтетический входящий адаптер: контракт, а не сеть. */
const syntheticInbound: InboundChannelAdapter = {
  verifyWebhook(raw: InboundRequest): Promise<void> {
    return raw.connectionId.length < 1
      ? Promise.reject(new Error('SIGNATURE_INVALID'))
      : Promise.resolve();
  },
  parseEnvelope(_raw: InboundRequest, material, receivedAt: string): Promise<VerifiedEvent> {
    return Promise.resolve(verifiedEvent({ connectionId: material.connectionId, receivedAt }));
  },
  extractProof(event: VerifiedEvent, admission: P07ProofAdmission): P07ChannelProof | null {
    if (event.proof === null) { return null; }
    return { ...channelProof(), admission };
  },
  dedupeKey(event: VerifiedEvent): string {
    return `tg:${event.externalEventId}`;
  },
  downloadAttachment(
    _material,
    ref: PlatformAttachmentRef,
    limits,
  ): Promise<DownloadedAttachment> {
    const bytes = Buffer.from('jpeg', 'utf8');
    if (bytes.length > limits.maxBytes) { return Promise.reject(new Error('PAYLOAD_TOO_LARGE')); }
    return Promise.resolve({ bytes, declaredMime: ref.declaredMime, byteSize: bytes.length });
  },
  answerCallback(_material, _actionToken, toast): Promise<void> {
    return toast !== undefined && toast.text.length < 1
      ? Promise.reject(new Error('MALFORMED'))
      : Promise.resolve();
  },
};

/**
 * Канонические лимиты берутся из ПРОДАКШН-модуля, а не объявляются здесь.
 *
 * Раньше тест держал собственные копии `TG_CAPS`/`VK_CAPS`/`MAX_CAPS` и проверял
 * ими же себя: `expect(VK_CAPS.maxRows).toBe(6)` не мог упасть, даже если бы
 * продакшн-константы разошлись с §2.3. Теперь источник один — `ports.ts`, и
 * ассерты ниже пиннят именно его.
 */
const TG_CAPS: LivingCardCapabilities = TELEGRAM_CAPABILITIES;
const VK_CAPS: LivingCardCapabilities = VK_CAPABILITIES;
const MAX_CAPS: LivingCardCapabilities = MAX_CAPABILITIES;

function mainMenuScreen(): LivingCardScreen {
  return {
    kind: 'MAIN_MENU',
    title: [bold('FixLevelUp'), plain(' — сервис ремонта техники')],
    summaryRows: [{ label: 'Город', value: 'Москва' }],
    sections: [],
    buttons: [[
      { kind: 'CALLBACK', label: 'Оформить заявку', actionToken: 'tok-main-000000000001', style: 'primary' },
      { kind: 'OPEN_LINK', label: 'Выбрать канал', url: 'https://fixlevelup.example/channels' },
    ]],
    stateVersion: 7,
  };
}

/** Минимальный рендерер: соблюдает лимиты платформы и правила кнопок §2.3. */
function renderer(caps: LivingCardCapabilities): LivingCardRendererPort {
  return {
    livingCapabilities(): LivingCardCapabilities { return caps; },
    renderCard(screen, capabilities, existingCard, now, options): RenderedLivingCard {
      const flat = screen.buttons.flat();
      if (capabilities.maxRows !== null && screen.buttons.length > capabilities.maxRows) {
        throw new Error('TOO_MANY_ROWS');
      }
      if (capabilities.maxTotalButtons !== null && flat.length > capabilities.maxTotalButtons) {
        throw new Error('TOO_MANY_BUTTONS');
      }
      for (const row of screen.buttons) {
        if (row.length > capabilities.maxButtonsPerRow) { throw new Error('TOO_MANY_BUTTONS_PER_ROW'); }
      }
      for (const button of flat) {
        if (button.kind === 'CALLBACK'
          && Buffer.byteLength(button.actionToken, 'utf8') > capabilities.maxCallbackDataBytes) {
          throw new Error('CALLBACK_DATA_TOO_LONG');
        }
        if (button.kind === 'MINI_APP_FILES') {
          const parsed = new URL(button.sheetUrl);
          if (parsed.search.length > 0) { throw new Error('SHEET_URL_QUERY_FORBIDDEN'); }
          if (parsed.hash.length >= 80) { throw new Error('SHEET_URL_TOO_LONG'); }
        }
      }
      const mode = options?.forceAnchorDown === true ? 'REISSUE_WITH_CLEANUP'
        : existingCard === null ? 'SEND' : 'EDIT';
      return { mode, payload: { screen: screen.kind, caps: capabilities.maxRows, now: now.toISOString() } };
    },
  };
}

describe('P07-ADAPTER-CORE §8.1 · порты и типы адаптеров', () => {
  it('держит исходящий порт алиасом Adapter и не создаёт второй контракт', () => {
    // Тип-уровень уже доказан `OutboundChannelAdapterIsAdapter`; здесь —
    // поведенческая проверка, что объект Adapter принимается как порт.
    const adapter: OutboundChannelAdapter = {
      send: () => Promise.resolve({ outcome: 'SENT', externalMessageId: 'm-1', retryAfterMs: null, failureKind: null }),
      queryDelivery: () => Promise.resolve('DELIVERED'),
      capabilities: (): AdapterCapabilities => ({
        provider: 'TG',
        contactProof: {
          available: true,
          methods: ['TG_CONTACT_REQUEST'],
          requiresPrivateChat: true,
          requiresUserAction: true,
          requiresSignedLaunchParams: false,
        },
        dedupe: { key: ['connectionId', 'update_id'], monotonic: false, scope: 'CONNECTION' },
        answer: { supported: true, tokenTtlSeconds: 86_400 },
        send: { maxBytes: 4096, idempotency: 'PLATFORM_ID' },
        deliveryStatusQuery: false,
        reconciliationKeySupport: true,
        rateLimitHints: true,
      }),
    };
    expect(adapter.capabilities().contactProof.methods).toEqual(['TG_CONTACT_REQUEST']);
  });

  it('несёт вложения пакетом readonly-ссылок и поддерживает серию фото D110', async () => {
    const event = await syntheticInbound.parseEnvelope(
      { connectionId: '018f0000-0000-7000-8000-000000000001', headers: {}, body: new Uint8Array(), sourceAddress: '127.0.0.1' },
      {
        connectionId: '018f0000-0000-7000-8000-000000000001',
        provider: 'TG',
        environment: 'SYNTHETIC',
        activeWebhookSecrets: ['synthetic-webhook-secret'],
      },
      '2026-12-05T09:00:00.000Z',
    );
    expect(event.attachments).toHaveLength(2);
    expect(event.attachments[0]?.fileId).toBe('file-1');
    // Пустой массив, а не undefined, когда вложений нет.
    expect(verifiedEvent({ attachments: [] }).attachments).toEqual([]);
    // Массив не мутируется через ссылку: контракт только для чтения.
    expect(Object.isFrozen(ATTACHMENTS)).toBe(true);
  });

  it('отдаёт null-доказательство, когда платформа его не предъявила', () => {
    expect(syntheticInbound.extractProof(verifiedEvent({ proof: null }), ADMISSION)).toBeNull();
    const proof = syntheticInbound.extractProof(verifiedEvent({ proof: extractedProof() }), ADMISSION);
    expect(proof?.admission).toEqual(ADMISSION);
    expect(proof?.method).toBe('TG_CONTACT_REQUEST');
  });

  it('строит dedupe-ключ по провайдеру и внешнему ID', () => {
    expect(syntheticInbound.dedupeKey(verifiedEvent())).toBe('tg:100500');
  });

  it('скачивает вложение только в пределах лимита байт', async () => {
    const material = {
      connectionId: '018f0000-0000-7000-8000-000000000001',
      provider: 'TG' as const,
      environment: 'SYNTHETIC' as const,
      activeWebhookSecrets: ['synthetic-webhook-secret'],
    };
    const downloaded = await syntheticInbound.downloadAttachment(
      material,
      ATTACHMENTS[0] as PlatformAttachmentRef,
      { maxBytes: 10, timeoutMs: 1000 },
    );
    expect(downloaded.byteSize).toBe(4);
    await expect(syntheticInbound.downloadAttachment(
      material,
      ATTACHMENTS[0] as PlatformAttachmentRef,
      { maxBytes: 1, timeoutMs: 1000 },
    )).rejects.toThrow('PAYLOAD_TOO_LARGE');
  });

  it('объявляет ровно 10 экранов, совпадающих с CHECK таблицы 044', () => {
    expect(LIVING_CARD_SCREEN_KINDS).toHaveLength(10);
    expect(new Set(LIVING_CARD_SCREEN_KINDS).size).toBe(10);
    expect(LIVING_CARD_SCREEN_KINDS).toEqual([
      'MAIN_MENU', 'REQUEST_LIST', 'REQUEST_DETAIL', 'INTAKE_BUILDER', 'INQUIRY_FORM',
      'NUMBER_PROMPT', 'MAINTENANCE_STUB', 'CROSS_CHANNEL_CONSENT', 'D105_NOTICE', 'HELP',
    ]);
  });

  it('держит канонические лимиты платформ 64/255/1024 и maxRows/maxTotalButtons', () => {
    expect(TG_CAPS.maxCallbackDataBytes).toBe(64);
    expect(VK_CAPS.maxCallbackDataBytes).toBe(255);
    expect(MAX_CAPS.maxCallbackDataBytes).toBe(1024);
    expect(VK_CAPS.maxRows).toBe(6);
    expect(VK_CAPS.maxTotalButtons).toBe(10);
    expect(MAX_CAPS.maxRows).toBe(30);
    expect(MAX_CAPS.maxTotalButtons).toBeNull();
    expect(TG_CAPS.maxRows).toBeNull();
    expect(TG_CAPS.editWindowSeconds).toBeNull();
    expect(VK_CAPS.editWindowSeconds).toBe(86_400);
    expect(TG_CAPS.maxButtonsPerRow).toBe(8);
    expect(VK_CAPS.maxButtonsPerRow).toBe(5);
    expect(MAX_CAPS.maxButtonsPerRow).toBe(7);
  });

  it('рендерит экран в лимитах платформы и уважает существующую карточку', () => {
    const screen = mainMenuScreen();
    const sent = renderer(TG_CAPS).renderCard(screen, TG_CAPS, null, NOW);
    expect(sent.mode).toBe('SEND');
    const edited = renderer(TG_CAPS).renderCard(
      screen, TG_CAPS, { platformMsgId: '42', stateVersion: 7, editableUntil: null }, NOW,
    );
    expect(edited.mode).toBe('EDIT');
    const reissued = renderer(TG_CAPS).renderCard(
      screen, TG_CAPS, { platformMsgId: '42', stateVersion: 7, editableUntil: null }, NOW, { forceAnchorDown: true },
    );
    expect(reissued.mode).toBe('REISSUE_WITH_CLEANUP');
  });

  it('передаёт sheetUrl шторки только фрагментом #ui=<actionToken>&c=<connectionId>', () => {
    const actionToken = 'A'.repeat(24);
    const connectionId = '018f0000-0000-7000-8000-000000000001';
    const sheetUrl = `https://miniapp.example/tg/files#ui=${actionToken}&c=${connectionId}`;
    const parsed = new URL(sheetUrl);
    // Фрагмент (< 80 символов) несёт только токен и подключение; query пуст,
    // поэтому requestHandle/requestId физически не попадают в HTTP-запрос.
    expect(parsed.search).toBe('');
    expect(parsed.hash).toBe(`#ui=${actionToken}&c=${connectionId}`);
    expect(parsed.hash.length).toBeLessThan(80);
    const screen: LivingCardScreen = {
      ...mainMenuScreen(),
      kind: 'REQUEST_DETAIL',
      buttons: [[{ kind: 'MINI_APP_FILES', label: 'Фото', sheetUrl }]],
    };
    expect(() => renderer(TG_CAPS).renderCard(screen, TG_CAPS, null, NOW)).not.toThrow();
  });

  it('разрешает OPEN_LINK только на абсолютный https-адрес /channels', () => {
    expect(link('Каналы', 'https://fixlevelup.example/channels').kind).toBe('link');
    expect(() => link('Каналы', 'http://fixlevelup.example/channels')).toThrow(TypographyError);
    expect(() => link('Каналы', '/channels')).toThrow(TypographyError);
  });

  it('запрещает сырые Markdown-маркеры в общих строках', () => {
    expect(() => plain('**жирный**')).toThrow(TypographyError);
    expect(() => plain('`код`')).toThrow(TypographyError);
    expect(() => plain('[текст](https://evil.example)')).toThrow(TypographyError);
    expect(plain('Обычная строка без разметки')).toEqual({ kind: 'plain', text: 'Обычная строка без разметки' });
  });

  it('соблюдает соотношения SendResult §2.1', () => {
    expect(sendResultViolations({ outcome: 'SENT', externalMessageId: 'm-1', failureKind: null })).toEqual([]);
    expect(sendResultViolations({ outcome: 'FAILED', externalMessageId: null, failureKind: 'BLOCKED' })).toEqual([]);
    expect(sendResultViolations({ outcome: 'UNKNOWN', externalMessageId: null, failureKind: 'UNKNOWN_OUTCOME' })).toEqual([]);
    expect(sendResultViolations({ outcome: 'SENT', externalMessageId: null, failureKind: null }))
      .toContain('SENT_REQUIRES_EXTERNAL_MESSAGE_ID');
    expect(sendResultViolations({ outcome: 'FAILED', externalMessageId: null, failureKind: 'UNKNOWN_OUTCOME' }))
      .toContain('FAILED_REQUIRES_CONCRETE_FAILURE_KIND');
    expect(sendResultViolations({ outcome: 'UNKNOWN', externalMessageId: 'm-1', failureKind: null }))
      .toContain('UNKNOWN_REQUIRES_UNKNOWN_OUTCOME');
  });

  it('сопоставляет коды отказа §7 их HTTP-статусам', () => {
    expect(TRANSPORT_REJECTION_STATUS.SIGNATURE_INVALID).toBe(401);
    expect(TRANSPORT_REJECTION_STATUS.PAYLOAD_TOO_LARGE).toBe(413);
    expect(TRANSPORT_REJECTION_STATUS.CONNECTION_UNKNOWN).toBe(403);
    expect(TRANSPORT_REJECTION_STATUS.SCHEMA_UNSUPPORTED).toBe(400);
    expect(TRANSPORT_REJECTION_STATUS.INBOX_UNAVAILABLE).toBe(503);
    expect(TRANSPORT_REJECTION_STATUS.DUPLICATE).toBe(200);
  });

  it('объявляет методы доказательства по провайдерам без VK', () => {
    expect(expectedProofMethods('TG')).toEqual(['TG_CONTACT_REQUEST']);
    expect(expectedProofMethods('MAX')).toEqual(['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT']);
    expect(expectedProofMethods('VK')).toEqual([]);
  });
});

describe('P07-ADAPTER-CORE §2.5 · inline-AEAD каналов', () => {
  function cipher(): ChannelInlineCipher { return createChannelInlineCipher(RING); }

  it('шифрует полезные нагрузки короче 16 байт (порог MIN_PLAINTEXT_BYTES не применяется)', () => {
    const instance = cipher();
    const short = Buffer.from('+7999', 'utf8');
    expect(short.length).toBeLessThan(16);
    const envelope = instance.seal('p07/channel-inbox/text/v1', 'conn-1', short);
    expect(envelope.nonce).toHaveLength(12);
    expect(envelope.authTag).toHaveLength(16);
    expect(envelope.wrappedDek).toHaveLength(12 + 32 + 16);
    expect(envelope.aadContext.startsWith('p07/channel-inbox/text/v1/')).toBe(true);
    expect(instance.open('p07/channel-inbox/text/v1', 'conn-1', envelope).toString('utf8')).toBe('+7999');
  });

  it('шифрует канонический JSON ровно в 1 байт и E.164 полностью', () => {
    const instance = cipher();
    const oneByte = channelInlineJsonBuffer(1);
    expect(oneByte).toHaveLength(1);
    const sealed = sealChannelInlinePayload({
      ring: RING, domain: 'p07/channel-builder/v1', context: 'conn-1', plaintext: oneByte,
    });
    // Ключ тот же: конверт открывается только тем keyring, что и запечатал.
    expect(sealed.keyId).toBe('kek-channel.v1');
    const opened = openChannelInlinePayload({
      ring: RING, domain: 'p07/channel-builder/v1', context: 'conn-1', envelope: sealed,
    });
    expect(opened.toString('utf8')).toBe('1');
    const phone = '+79990000001';
    const proofEnvelope = instance.sealJson('p07/channel-inbox/proof/v1', 'conn-1', { number: phone });
    expect(instance.openJson('p07/channel-inbox/proof/v1', 'conn-1', proofEnvelope)).toEqual({ number: phone });
  });

  it('не открывает полезную нагрузку в чужом домене AAD', () => {
    const instance = cipher();
    const envelope = instance.seal('p07/channel-inbox/proof/v1', 'conn-1', Buffer.from('+79990000001'));
    expect(() => instance.open('p07/channel-inbox/text/v1', 'conn-1', envelope))
      .toThrow(expect.objectContaining({ code: 'DOMAIN_MISMATCH' }));
    expect(() => instance.open('p07/channel-inbox/proof/v1', 'conn-2', envelope))
      .toThrow(expect.objectContaining({ code: 'DOMAIN_MISMATCH' }));
  });

  it('не открывает подменённый ciphertext, tag или обёртку DEK', () => {
    const instance = cipher();
    const envelope = instance.seal('p07/channel-inbox/text/v1', 'conn-1', Buffer.from('секрет'));
    const tamperedCiphertext: ChannelInlineEnvelope = { ...envelope, ciphertext: Buffer.from('xxxxxx') };
    expect(() => instance.open('p07/channel-inbox/text/v1', 'conn-1', tamperedCiphertext))
      .toThrow(expect.objectContaining({ code: 'TAMPERED' }));
    const tamperedTag: ChannelInlineEnvelope = { ...envelope, authTag: Buffer.alloc(16) };
    expect(() => instance.open('p07/channel-inbox/text/v1', 'conn-1', tamperedTag))
      .toThrow(expect.objectContaining({ code: 'TAMPERED' }));
    const other = instance.seal('p07/channel-inbox/text/v1', 'conn-1', Buffer.from('другой'));
    const swapped: ChannelInlineEnvelope = { ...envelope, wrappedDek: other.wrappedDek };
    expect(() => instance.open('p07/channel-inbox/text/v1', 'conn-1', swapped))
      .toThrow(expect.objectContaining({ code: 'TAMPERED' }));
  });

  it('отказывает неизвестному keyId и не подменяет его активным ключом', () => {
    const instance = cipher();
    const envelope = instance.seal('p07/channel-builder/v1', 'conn-1', Buffer.from('state'));
    expect(() => openChannelInlinePayload({
      ring: RING, domain: 'p07/channel-builder/v1', context: 'conn-1',
      envelope: { ...envelope, keyId: 'kek-channel.v9' },
    })).toThrow(expect.objectContaining({ code: 'UNKNOWN_KEY' }));
  });

  it('отказывает негодному контексту и пустому plaintext без утечки данных', () => {
    const instance = cipher();
    expect(() => instance.seal('p07/channel-builder/v1', 'with space', Buffer.from('x')))
      .toThrow(ChannelInlineCipherError);
    expect(() => instance.seal('p07/channel-builder/v1', 'conn-1', Buffer.alloc(0)))
      .toThrow(ChannelInlineCipherError);
    try {
      instance.seal('p07/channel-builder/v1', 'with space', Buffer.from('super-secret-plaintext'));
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).not.toContain('super-secret-plaintext');
    }
  });
});

describe('P07-ADAPTER-CORE §5.1 п.2b · монотонность (source_epoch, occurred_at)', () => {
  it('вытесняет старый WEBHOOK_ALLOW строго возрастающим SEND_BLOCKED_403', () => {
    // current.source_epoch выше часов → +1, иначе — миллисекунды часов.
    expect(sendBlockedSourceEpoch(1_000n, 2_000n)).toBe(2_000n);
    expect(sendBlockedSourceEpoch(2_000n, 2_000n)).toBe(2_001n);
    expect(sendBlockedSourceEpoch(5_000n, 2_000n)).toBe(5_001n);
    expect(sendBlockedSourceEpoch(null, 2_000n)).toBe(2_000n);
    // Обратное восстановление: последующий WEBHOOK_ALLOW с более новым epoch побеждает.
    const blocked = sendBlockedSourceEpoch(2_000n, 2_000n);
    expect(2_001n > blocked - 1n).toBe(true);
  });

  it('отклоняет устаревшее или дублирующее событие и принимает строго новое', () => {
    const current = { sourceEpochMs: 2_000n, occurredAtMs: 1_000 };
    expect(isStaleOrDuplicatePermissionEvent(current, { sourceEpochMs: 1_999n, occurredAtMs: 2_000 })).toBe(true);
    expect(isStaleOrDuplicatePermissionEvent(current, { sourceEpochMs: 2_000n, occurredAtMs: 1_000 })).toBe(true);
    expect(isStaleOrDuplicatePermissionEvent(current, { sourceEpochMs: 2_000n, occurredAtMs: 999 })).toBe(true);
    expect(isStaleOrDuplicatePermissionEvent(current, { sourceEpochMs: 2_000n, occurredAtMs: 1_001 })).toBe(false);
    expect(isStaleOrDuplicatePermissionEvent(current, { sourceEpochMs: 2_001n, occurredAtMs: 1_000 })).toBe(false);
    expect(isStaleOrDuplicatePermissionEvent(null, { sourceEpochMs: 0n, occurredAtMs: 0 })).toBe(false);
  });

  it('закрепляет формулу SEND_BLOCKED_403 и seed блокировки endpoint', () => {
    expect(SEND_BLOCKED_SOURCE_EPOCH_SQL).toContain('GREATEST(COALESCE($1::bigint, 0) + 1');
    expect(SEND_BLOCKED_SOURCE_EPOCH_SQL).toContain("floor(extract(epoch from clock_timestamp()) * 1000)::bigint");
    expect(ENDPOINT_LOCK_SQL).toContain('foundation.p07_endpoint_lock_key');
    expect(ENDPOINT_LOCK_SQL).toContain('pg_advisory_xact_lock');
  });
});

// ---------------------------------------------------------------------------
// §2.5/§2.7 · SQL-часть на изолированной БД (opt-in, `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`).
// Проверяет, что код модулей совпадает с реальной схемой `044`: advisory-локи,
// составной FK `channel_endpoint_permissions`, монотонность события, оптимистичную
// версию пульта, конверт inline-AEAD в `channel_intake_builder_states` и
// атомарную очистку `channel_intake_builder_scrub_or_delete`.
// ---------------------------------------------------------------------------

interface ContractDbFixture {
  readonly runtime: Pool;
  readonly asRuntime: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>;
  readonly close: () => Promise<void>;
}

p07DatabaseIntegration('P07-ADAPTER-CORE §2.5/§2.7 · SQL-часть на изолированной БД', () => {
  let fixture: ContractDbFixture | undefined;

  beforeAll(async () => {
    const started = await startP07Database();
    const asRuntime = started.asRuntime.bind(started);
    const close = started.close.bind(started);
    fixture = { runtime: started.runtime, asRuntime, close };
  }, 180_000);

  afterAll(async () => {
    await fixture?.close();
  });

  it('создаёт endpoint идемпотентно под advisory-блокировкой', async () => {
    const db = fixture;
    if (db === undefined) { throw new Error('fixture missing'); }
    const result = await db.asRuntime(async (client) => {
      const connection = await createConnection(client);
      const first = await ensureChannelEndpoint(client, { connectionId: connection.id, subject: '9000000001' });
      const second = await ensureChannelEndpoint(client, { connectionId: connection.id, subject: '9000000001' });
      return { connection, first, second };
    });
    expect(result.first.created).toBe(true);
    expect(result.second.created).toBe(false);
    expect(result.second.endpointId).toBe(result.first.endpointId);
    expect(result.second.state).toBe('ACTIVE');
  });

  it('пишет монотонное событие разрешения и отклоняет устаревшее', async () => {
    const db = fixture;
    if (db === undefined) { throw new Error('fixture missing'); }
    const result = await db.asRuntime(async (client) => {
      const connection = await createConnection(client);
      const endpoint = await ensureChannelEndpoint(client, { connectionId: connection.id, subject: '9000000002' });
      await expect(recordEndpointPermissionEvent(client, {
        connectionId: connection.id,
        endpointId: endpoint.endpointId,
        subject: 'other-subject',
        permissionState: 'ALLOWED',
        sourceKind: 'WEBHOOK_ALLOW',
      })).rejects.toMatchObject({ code: 'ENDPOINT_UNAVAILABLE' });
      const allowed = await recordEndpointPermissionEvent(client, {
        connectionId: connection.id,
        endpointId: endpoint.endpointId,
        subject: '9000000002',
        permissionState: 'ALLOWED',
        sourceKind: 'WEBHOOK_ALLOW',
      });
      const denied = await recordEndpointPermissionEvent(client, {
        connectionId: connection.id,
        endpointId: endpoint.endpointId,
        subject: '9000000002',
        permissionState: 'DENIED',
        sourceKind: 'SEND_BLOCKED_403',
        sourceEpochMs: 1n,
        occurredAt: new Date(1),
      });
      const stale = await recordEndpointPermissionEvent(client, {
        connectionId: connection.id,
        endpointId: endpoint.endpointId,
        subject: '9000000002',
        permissionState: 'ALLOWED',
        sourceKind: 'WEBHOOK_ALLOW',
        sourceEpochMs: allowed.sourceEpochMs,
        occurredAt: new Date(allowed.occurredAt),
      }).then(() => null, (error: unknown) => error);
      const projection = await client.query<{
        permission_state: string; source_epoch: string; row_version: string;
      }>(`SELECT permission_state, source_epoch::text AS source_epoch, row_version::text AS row_version
            FROM foundation.channel_endpoint_permissions WHERE endpoint_id = $1`, [endpoint.endpointId]);
      const endpointState = await client.query<{ state: string }>(
        'SELECT state FROM foundation.channel_endpoints WHERE id = $1', [endpoint.endpointId],
      );
      return { allowed, denied, stale, projection: projection.rows[0], endpointState: endpointState.rows[0] };
    });
    expect(result.allowed.rowVersion).toBe(1n);
    expect(result.denied.rowVersion).toBe(2n);
    // SEND_BLOCKED_403 строго вытесняет предыдущий WEBHOOK_ALLOW.
    expect(result.denied.sourceEpochMs > result.allowed.sourceEpochMs).toBe(true);
    expect(Date.parse(result.denied.occurredAt)).toBeGreaterThanOrEqual(Date.parse(result.allowed.occurredAt));
    expect(result.stale).toBeInstanceOf(ChannelEndpointError);
    expect((result.stale as ChannelEndpointError).code).toBe('STALE_OR_DUPLICATE_EVENT');
    expect(result.projection?.permission_state).toBe('DENIED');
    expect(result.projection?.row_version).toBe('2');
    // Блокировка бота НИКОГДА не переводит endpoint в REVOKED.
    expect(result.endpointState?.state).toBe('ACTIVE');
  });

  it('обновляет пульт оптимистично по state_version и перевыпускает при конфликте', async () => {
    const db = fixture;
    if (db === undefined) { throw new Error('fixture missing'); }
    // Подключение фиксируется отдельной транзакцией: каждый шаг протокола — своя
    // короткая транзакция на своём соединении пула (внешний вызов между ними).
    const connectionId = await db.asRuntime(async (client) => (await createConnection(client)).id);
    const store = createPgLivingCardStateStore(db.runtime, { readCommitted: true });
    const first = await store.commitCard({
      connectionId,
      chatAddress: '9000000003',
      endpointId: null,
      screenKind: 'MAIN_MENU',
      platformMsgId: 'msg-1',
      expectedStateVersion: null,
      editableUntil: null,
    });
    const second = await store.commitCard({
      connectionId,
      chatAddress: '9000000003',
      endpointId: null,
      screenKind: 'INTAKE_BUILDER',
      platformMsgId: 'msg-2',
      expectedStateVersion: 1,
      editableUntil: null,
    });
    const conflict = await store.commitCard({
      connectionId,
      chatAddress: '9000000003',
      endpointId: null,
      screenKind: 'HELP',
      platformMsgId: 'msg-3',
      expectedStateVersion: 1,
      editableUntil: null,
    });
    const read = await store.readCard(connectionId, '9000000003');
    expect(first).toEqual({ outcome: 'COMMITTED', stateVersion: 1 });
    expect(second).toEqual({ outcome: 'COMMITTED', stateVersion: 2 });
    expect(conflict).toEqual({ outcome: 'CONFLICT', stateVersion: 2 });
    expect(read?.platformMsgId).toBe('msg-2');
    expect(read?.stateVersion).toBe(2);
    expect(read?.screenKind).toBe('INTAKE_BUILDER');
  });

  it('хранит состояние мастера только в зашифрованном конверте и затирает его атомарно', async () => {
    const db = fixture;
    if (db === undefined) { throw new Error('fixture missing'); }
    const connectionId = await db.asRuntime(async (client) => (await createConnection(client)).id);
    const cipher = createChannelInlineCipher(RING);
    const store = createIntakeBuilderStore(db.runtime, cipher, {
      now: () => new Date('2020-01-01T00:00:00.000Z'),
    });
    const liveStore = createIntakeBuilderStore(db.runtime, cipher);
    let state = createIntakeBuilderDraftState({ connectionId, subject: '9000000004' });
    const categoryId = '018f0000-0000-7000-8000-0000000000c2';
    state = advanceIntakeWizard(state, { type: 'SELECT_CATEGORY', categoryId }).state;
    const version = await store.save(state);
    const loaded = await store.load(connectionId, '9000000004');
    if (loaded === null) { throw new Error('builder missing'); }
    expect(loaded.state.stateVersion).toBe(version);
    const edits = await Promise.allSettled([
      store.save(advanceIntakeWizard(loaded.state, { type: 'SET_MODEL_TEXT', modelText: 'model-a' }).state,
        { expected: loaded }),
      store.save(advanceIntakeWizard(loaded.state, { type: 'SET_MODEL_TEXT', modelText: 'model-b' }).state,
        { expected: loaded }),
    ]);
    expect(edits.filter((edit) => edit.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 2 }]);
    const rejected = edits.filter((edit) => edit.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: 'STALE_VERSION' });
    const raw = await db.asRuntime(async (client) => (await client.query<{
      key_id: string | null; ciphertext: Buffer | null;
    }>(`SELECT key_id, ciphertext FROM foundation.channel_intake_builder_states
         WHERE connection_id = $1 AND subject = '9000000004'`, [connectionId])).rows[0]);
    const scrubbed = await store.scrubOrDelete({
      connectionId, subject: '9000000004', expectedId: loaded.id, expectedVersion: 2, mode: 'SCRUB',
    });
    const after = await store.load(connectionId, '9000000004');
    expect(version).toBe(1);
    expect(loaded.state.appliance.categoryId).toBe(categoryId);
    expect(raw?.key_id).not.toBeNull();
    expect(raw?.ciphertext).not.toBeNull();
    expect(scrubbed).toBe(true);
    expect(after).toBeNull();
    await expect(store.save(state, { expected: loaded })).rejects.toMatchObject({ code: 'STALE_VERSION' });
    expect(await store.load(connectionId, '9000000004')).toBeNull();
    // Default PostgreSQL clock_timestamp() path without custom `now` option:
    const liveVersion = await liveStore.save(createIntakeBuilderDraftState({ connectionId, subject: '9000000005' }));
    const liveLoaded = await liveStore.load(connectionId, '9000000005');
    expect(liveVersion).toBe(1);
    expect(liveLoaded?.stateVersion).toBe(1);

    // Coexistence of A1_CLAIM (`savePendingIntakeState`) and A2 (`createIntakeBuilderStore`) on the shared table:
    const pendingSubject = '9000000006';
    const pendingEnvelope = cipher.sealJson('p07/channel-builder/v1', `${connectionId}:pending`, { flow: 'A1' });
    const savedPending = await db.asRuntime((client) => savePendingIntakeState(client, {
      context: { provider: 'TG', connectionId, subject: pendingSubject, environment: 'SYNTHETIC' },
      stepCode: 'A1_CLAIM',
      envelope: pendingEnvelope,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    expect(savedPending).toBe(true);
    // Starting A2 cannot overwrite a live pending flow without its version.
    expect(await liveStore.load(connectionId, pendingSubject)).toBeNull();
    const pendingContext = { provider: 'TG', connectionId,
      subject: pendingSubject, environment: 'SYNTHETIC' } as const;
    const pending = await db.asRuntime((client) => readPendingIntakeState(client, { context: pendingContext }));
    if (pending === undefined) { throw new Error('Pending flow missing'); }
    const newState = createIntakeBuilderDraftState({ connectionId, subject: pendingSubject });
    await expect(liveStore.save(newState)).rejects.toMatchObject({ code: 'STALE_VERSION' });
    const supersededVersion = await liveStore.save(newState, {
      expected: { id: pending.stateId, stateVersion: pending.stateVersion },
    });
    expect(supersededVersion).toBe(2);
    expect(await db.asRuntime((client) => readPendingIntakeState(client, { context: pendingContext }))).toBeUndefined();
  });
});
