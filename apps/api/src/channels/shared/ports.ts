/**
 * P07-ADAPTER-CORE · порты канальных адаптеров
 * (docs/P07-ADAPTER-CONTRACT.md §2.1–§2.3, §2.7; D104, D107, D110–D114).
 *
 * Провайдеры и методы доказательств НЕ дублируются: они импортируются из
 * `@fixlevelup/p03-contracts/p07`. `OutboundChannelAdapter` — прямой алиас
 * существующего `Adapter` из `notifications/ports.ts` (`export type X = Adapter`),
 * поэтому исходящий контур P07-05 и адаптеры платформ говорят на одном языке.
 *
 * Здесь только типы: никакой сети, никаких платформенных SDK (`D107`).
 */
import type {
  AdapterCapabilities,
  ChannelProofMethod,
  P07ChannelProof,
  P07ProofAdmission,
  P07Provider,
  SenderLinkEvidence,
} from '@fixlevelup/p03-contracts/p07';
import type { Adapter } from '../../notifications/ports.js';
import type { FormattedText } from './typography.js';

/** Исходящий порт адаптера: канонический `Adapter` из `notifications/ports.ts`. */
export type OutboundChannelAdapter = Adapter;

/**
 * Реэкспорт контрактных типов исходящей доставки (`§2.1`): платформенный адаптер
 * импортирует их из общего пакета, а не собирает вторую копию поверхности
 * `SendResult`/`SendRoute`.
 */
export type {
  AdapterCapabilities,
  ChannelProofMethod,
  DeliveryQuery,
  DeliveryStatus,
  OutboundMessage,
  P07Provider,
  SendFailureKind,
  SendOutcome,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';

/** Вид входящего платформенного события (§2.2, §2.6). */
export type InboundKind = 'MESSAGE' | 'CALLBACK' | 'CONTACT' | 'PERMISSION' | 'LIFECYCLE' | 'HANDSHAKE';

/** Сырой HTTP-запрос webhook; `connectionId` берётся из пути, а не из тела. */
export interface InboundRequest {
  readonly connectionId: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
  /** Только для лимитов, никогда не для решения о доверии. */
  readonly sourceAddress: string;
}

/**
 * Материал секретов подключения. Живёт только в памяти и никогда не логируется.
 * `botToken` — Telegram Bot API token; `accessToken` — VK community `access_token`
 * либо MAX bot `access_token` (он же ключ `WebAppData` для `MAX_MINIAPP_CONTACT`);
 * `appSecret` — VK Mini App secret для `vk_*` launch params.
 */
export interface ConnectionSecretMaterial {
  readonly connectionId: string;
  readonly provider: P07Provider;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  /** Активная и ротируемая ревизии webhook-секрета. */
  readonly activeWebhookSecrets: readonly string[];
  readonly botToken?: string;
  /** VK `group_id` (десятичная строка). */
  readonly groupId?: string;
  /** VK Callback API `confirmation`. */
  readonly confirmationToken?: string;
  readonly accessToken?: string;
  readonly appSecret?: string;
  /** D105/fail-closed: принудительный `LOCAL_ONLY` для этого подключения. */
  readonly forceLocalOnly?: boolean;
}

/** Извлечённое доказательство номера до серверного допуска (D61). */
export interface ExtractedProof {
  readonly method: ChannelProofMethod;
  readonly numberE164: string;
  /** ISO-8601 UTC. */
  readonly issuedAt: string;
  readonly senderLink: SenderLinkEvidence;
  readonly platformExpiresAt: string | null;
}

/** Ссылка на платформенное вложение (файл ещё не скачан). */
export interface PlatformAttachmentRef {
  readonly fileId: string;
  readonly declaredMime: string | null;
  readonly declaredSizeBytes: number | null;
}

/** Скачанное вложение (карантинный конвейер `04c` решает судьбу байтов). */
export interface DownloadedAttachment {
  readonly bytes: Buffer;
  readonly declaredMime: string | null;
  readonly byteSize: number;
}

/** Проверенное и нормализованное входящее событие (§2.2, §2.6). */
export interface VerifiedEvent {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  /** Неизменяемый ID аккаунта платформы; для int64 — только десятичная строка. */
  readonly subject: string;
  /** Адрес чата доставки (`chat.id` / `peer_id` / `chat_id`). */
  readonly chatAddress: string;
  readonly externalEventId: string;
  readonly kind: InboundKind;
  /** ISO-8601 UTC. */
  readonly receivedAt: string;
  /** 64 lowercase hex по сырому телу. */
  readonly payloadSha256: string;
  readonly proof: ExtractedProof | null;
  /** Шифруется inline-AEAD и затирается в inbox после обработки (`D106`). */
  readonly textBody: string | null;
  /** `callback_query.id` / `event_id` / `callback_id`. */
  readonly actionToken: string | null;
  /** Короткий opaque токен для `channel_ui_actions`. */
  readonly callbackData: string | null;
  readonly permissionChange: 'ALLOWED' | 'DENIED' | null;
  /** Пустой массив, если вложений нет; пакет фото для `D110`. */
  readonly attachments: readonly PlatformAttachmentRef[];
}

/** Входящий порт адаптера: аутентификация, разбор, доказательство, файлы, ответы. */
export interface InboundChannelAdapter {
  verifyWebhook(raw: InboundRequest, material: ConnectionSecretMaterial): Promise<void>;
  parseEnvelope(
    raw: InboundRequest,
    material: ConnectionSecretMaterial,
    receivedAt: string,
  ): Promise<VerifiedEvent>;
  extractProof(event: VerifiedEvent, admission: P07ProofAdmission): P07ChannelProof | null;
  dedupeKey(event: VerifiedEvent): string;
  downloadAttachment(
    material: ConnectionSecretMaterial,
    ref: PlatformAttachmentRef,
    limits: { readonly maxBytes: number; readonly timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<DownloadedAttachment>;
  answerCallback(
    material: ConnectionSecretMaterial,
    actionToken: string,
    toast?: { readonly text: string; readonly showAlert?: boolean },
    signal?: AbortSignal,
  ): Promise<void>;
}

/**
 * Порт приёма подтверждённого контакта из Mini App (`MAX_MINIAPP_CONTACT` и др.):
 * чистый верификатор без вызова `ProofAdmissionService` внутри адаптера.
 * Контроллер/сервис сам вызывает `ProofAdmissionService.admitForEvent`, как и в
 * webhook-потоке.
 */
export interface MiniAppContactIntakePort {
  verifyAndNormalizeContact(
    material: ConnectionSecretMaterial,
    input: {
      readonly initData: string;
      readonly contact?: {
        readonly phone: string;
        readonly authDate: string | number;
        readonly hash: string;
      };
      /** `'user_refused_provide_phone_number'` — клиент отказался делиться номером. */
      readonly error?: string;
      readonly expectedSubject?: string;
      readonly rawBody: Uint8Array;
      readonly receivedAt: string;
    },
  ): Promise<
    | {
        readonly kind: 'PROOF';
        readonly extracted: ExtractedProof;
        readonly subject: string;
        readonly chatAddress?: string;
        readonly payloadSha256: string;
      }
    | {
        readonly kind: 'REFUSED';
        readonly subject: string;
      }
  >;
}

// Типографика — канонический дом в `typography.ts`; здесь реэкспорт для §2.3.
export type { TextSpan, FormattedText } from './typography.js';

/** Десять экранов `Single Living Card` (§2.3, §2.8.5). */
export type LivingCardScreenKind =
  | 'MAIN_MENU'
  | 'REQUEST_LIST'
  | 'REQUEST_DETAIL'
  | 'INTAKE_BUILDER'
  | 'INQUIRY_FORM'
  | 'NUMBER_PROMPT'
  | 'MAINTENANCE_STUB'
  | 'CROSS_CHANNEL_CONSENT'
  | 'D105_NOTICE'
  | 'HELP';

/** Все допустимые экраны в одном закрытом списке (совпадает с CHECK в `044`). */
export const LIVING_CARD_SCREEN_KINDS: readonly LivingCardScreenKind[] = Object.freeze([
  'MAIN_MENU',
  'REQUEST_LIST',
  'REQUEST_DETAIL',
  'INTAKE_BUILDER',
  'INQUIRY_FORM',
  'NUMBER_PROMPT',
  'MAINTENANCE_STUB',
  'CROSS_CHANNEL_CONSENT',
  'D105_NOTICE',
  'HELP',
]);

export type LivingButtonStyle = 'primary' | 'success' | 'danger' | 'secondary';

export type LivingCardButton =
  | {
      readonly kind: 'CALLBACK';
      readonly label: string;
      readonly actionToken: string;
      readonly style: LivingButtonStyle;
    }
  | { readonly kind: 'COPY_TEXT'; readonly label: string; readonly copyText: string }
  | { readonly kind: 'REQUEST_CONTACT'; readonly label: string }
  | {
      readonly kind: 'MINI_APP_FILES';
      readonly label: string;
      /** `<miniappOrigin>/<tg|max>/files#ui=<actionToken>&c=<connectionId>`: только фрагмент, `#ui=…&c=…` < 80 символов. */
      readonly sheetUrl: string;
    }
  | { readonly kind: 'OPEN_LINK'; readonly label: string; readonly url: string };

export interface LivingCardSection {
  readonly title: FormattedText;
  readonly expandable: boolean;
  readonly rows: readonly {
    readonly label: FormattedText;
    readonly value: FormattedText;
  }[];
  readonly bodyLines?: readonly FormattedText[];
}

export interface LivingCardScreen {
  readonly kind: LivingCardScreenKind;
  readonly title: FormattedText;
  readonly subtitle?: FormattedText;
  /** Вкладки «Обзор / Подробности» (`D111`). */
  readonly activeTab?: 'OVERVIEW' | 'DETAILS';
  readonly summaryRows: readonly {
    readonly label: FormattedText;
    readonly value: FormattedText;
  }[];
  readonly sections: readonly LivingCardSection[];
  readonly buttons: readonly (readonly LivingCardButton[])[];
  readonly stateVersion: number;
}

/** Ссылка на уже отправленную карточку (`channel_living_cards`). */
export interface ExistingLivingCardRef {
  readonly platformMsgId: string;
  readonly stateVersion: number;
  /** ISO-8601 UTC (например, 24-часовое окно VK); `null` — окно не ограничено. */
  readonly editableUntil: string | null;
}

/** Канонические лимиты платформы для раскладки пульта (§2.3). */
export interface LivingCardCapabilities {
  readonly supportsRichBlocks: boolean;
  readonly supportsCompactTable: boolean;
  readonly supportsExpandableBlocks: boolean;
  readonly supportsCopyButton: boolean;
  readonly supportsButtonStyles: boolean;
  readonly supportsInPlaceEdit: boolean;
  /** `86400` для VK; `null` для TG/MAX. */
  readonly editWindowSeconds: number | null;
  /** VK: 5, MAX: 7, TG: 8. */
  readonly maxButtonsPerRow: number;
  /** VK: 6, MAX: 30, TG: `null`. */
  readonly maxRows: number | null;
  /** VK: 10, MAX: `null`, TG: `null`. */
  readonly maxTotalButtons: number | null;
  /** TG: 64, VK: 255, MAX: 1024. */
  readonly maxCallbackDataBytes: number;
}

export interface RenderedLivingCard {
  readonly mode: 'SEND' | 'EDIT' | 'REISSUE_WITH_CLEANUP';
  /** Платформенный JSON (`InputRichMessage` / VK `format_data` + keyboard / MAX markdown + inline_keyboard). */
  readonly payload: unknown;
}

/**
 * Канонические лимиты платформ (§2.3, таблица «Канонические лимиты
 * `LivingCardCapabilities` по платформам»).
 *
 * Они живут в общем пакете, а не в каждом адаптере, ровно потому, что контракт
 * называет их КАНОНИЧЕСКИМИ: три канала обязаны раскладывать пульт по одним и
 * тем же числам. Адаптер, объявивший свою копию, разошёлся бы с контрактом
 * молча — а расхождение здесь означает кнопку, которую платформа отвергнет
 * уже в проде. `Object.freeze` защищает от мутации на месте.
 */
export const TELEGRAM_CAPABILITIES: LivingCardCapabilities = Object.freeze({
  supportsRichBlocks: true,
  supportsCompactTable: true,
  supportsExpandableBlocks: true,
  supportsCopyButton: true,
  supportsButtonStyles: true,
  supportsInPlaceEdit: true,
  editWindowSeconds: null,
  maxButtonsPerRow: 8,
  maxRows: null,
  maxTotalButtons: null,
  maxCallbackDataBytes: 64,
});

export const VK_CAPABILITIES: LivingCardCapabilities = Object.freeze({
  ...TELEGRAM_CAPABILITIES,
  supportsRichBlocks: false,
  supportsCompactTable: false,
  supportsExpandableBlocks: false,
  supportsCopyButton: false,
  editWindowSeconds: 86_400,
  maxButtonsPerRow: 5,
  maxRows: 6,
  maxTotalButtons: 10,
  maxCallbackDataBytes: 255,
});

export const MAX_CAPABILITIES: LivingCardCapabilities = Object.freeze({
  ...TELEGRAM_CAPABILITIES,
  supportsCopyButton: false,
  supportsButtonStyles: true,
  maxButtonsPerRow: 7,
  maxRows: 30,
  maxTotalButtons: null,
  maxCallbackDataBytes: 1024,
});

/** Порт рендерера `Single Living Card`: чистый, без сети (§2.3). */
export interface LivingCardRendererPort {
  renderCard(
    screen: LivingCardScreen,
    caps: LivingCardCapabilities,
    existingCard: ExistingLivingCardRef | null,
    now: Date,
    options?: { readonly forceAnchorDown?: boolean },
  ): RenderedLivingCard;
  livingCapabilities(): LivingCardCapabilities;
}

/** Коды отказа транспорта (§7): HTTP-ответ платформе выбирает адаптер. */
export type TransportRejection =
  | 'SIGNATURE_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'CONNECTION_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED'
  | 'INBOX_UNAVAILABLE'
  | 'DUPLICATE';

/** HTTP-коды платформе по §7 (единая таблица, чтобы адаптеры не изобретали свои). */
export const TRANSPORT_REJECTION_STATUS: Readonly<Record<TransportRejection, 200 | 400 | 401 | 403 | 404 | 413 | 503>> =
  Object.freeze({
    SIGNATURE_INVALID: 401,
    PAYLOAD_TOO_LARGE: 413,
    CONNECTION_UNKNOWN: 403,
    SCHEMA_UNSUPPORTED: 400,
    INBOX_UNAVAILABLE: 503,
    DUPLICATE: 200,
  });

/**
 * Проверка инвариантов `SendResult` (§2.1). Возвращает список нарушений, чтобы
 * вызывающий контур мог зафиксировать `channel_outbound_blocked` и не считать
 * недоставку доставкой.
 */
export function sendResultViolations(result: {
  readonly outcome: 'SENT' | 'FAILED' | 'UNKNOWN';
  readonly externalMessageId: string | null;
  readonly failureKind: 'RATE_LIMIT' | 'TEMPORARY' | 'PERMANENT' | 'BLOCKED' | 'UNKNOWN_OUTCOME' | null;
}): readonly string[] {
  const violations: string[] = [];
  if (result.outcome === 'SENT') {
    if (result.externalMessageId === null) { violations.push('SENT_REQUIRES_EXTERNAL_MESSAGE_ID'); }
    if (result.failureKind !== null) { violations.push('SENT_FORBIDS_FAILURE_KIND'); }
  }
  if (result.outcome === 'FAILED') {
    if (result.externalMessageId !== null) { violations.push('FAILED_FORBIDS_EXTERNAL_MESSAGE_ID'); }
    if (result.failureKind === null || result.failureKind === 'UNKNOWN_OUTCOME') {
      violations.push('FAILED_REQUIRES_CONCRETE_FAILURE_KIND');
    }
  }
  if (result.outcome === 'UNKNOWN' && result.failureKind !== 'UNKNOWN_OUTCOME') {
    violations.push('UNKNOWN_REQUIRES_UNKNOWN_OUTCOME');
  }
  return violations;
}

/** Провайдеры, чей `AdapterCapabilities.contactProof.methods` непуст (§2.1). */
export function expectedProofMethods(provider: P07Provider): readonly ChannelProofMethod[] {
  switch (provider) {
    case 'TG':
      return ['TG_CONTACT_REQUEST'];
    case 'MAX':
      return ['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT'];
    case 'VK':
      return [];
  }
}

/** Переиспользуемый тип для адаптеров, отдающих свои возможности в реестр P07-05. */
export type ChannelAdapterCapabilities = AdapterCapabilities;
