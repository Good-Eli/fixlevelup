/**
 * P07-MAX · строгие DTO MAX Bot API и конфигурация изолированного адаптера
 * (docs/P07-MAX-CONTRACT.md §1, §5.1, §7.2; AS-MAX-01, D107, D110–D114).
 */
import type { ExtractedProof, P07Provider } from '../shared/ports.js';

export const MAX_PROVIDER: P07Provider = 'MAX';

/** Базовый хост Bot API MAX по умолчанию (§7.2). */
export const MAX_DEFAULT_API_BASE_URL = 'https://platform-api2.max.ru';

/** Лимит тела входящего webhook: 256 KiB (§3.1). */
export const MAX_WEBHOOK_BODY_LIMIT_BYTES = 262_144;

/** Лимит скачиваемого вложения с CDN MAX: 10 MiB (§6.1). */
export const MAX_DOWNLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

/** Лимиты исходящего транспорта MAX (§7.2). */
export const MAX_GLOBAL_RPS = 30;
export const MAX_PER_DIALOG_MSG_PER_SEC = 2;

export type MaxButtonIntent = 'positive' | 'negative' | 'default';

export type MaxInlineButton =
  | {
      readonly type: 'callback';
      readonly text: string;
      readonly payload: string;
      readonly intent?: MaxButtonIntent | undefined;
    }
  | { readonly type: 'request_contact'; readonly text: string }
  | {
      readonly type: 'open_app';
      readonly text: string;
      readonly web_app?: string | undefined;
      readonly contact_id?: number | undefined;
      readonly payload?: string | undefined;
    }
  | { readonly type: 'link'; readonly text: string; readonly url: string };

export interface MaxInlineKeyboardAttachment {
  readonly type: 'inline_keyboard';
  readonly payload: {
    readonly buttons: readonly (readonly MaxInlineButton[])[];
  };
}

export interface MaxUserRef {
  readonly user_id: string;
  readonly name?: string | undefined;
  readonly username?: string | undefined;
  readonly is_bot?: boolean | undefined;
}

export interface MaxRecipient {
  readonly chat_id?: string | undefined;
  readonly chat_type?: string | undefined;
  readonly user_id?: string | undefined;
}

export interface MaxContactAttachment {
  readonly type: 'contact';
  readonly payload: {
    readonly vcf_info?: string | undefined;
    readonly hash?: string | undefined;
    readonly max_info?: {
      readonly user_id?: string | undefined;
      readonly name?: string | undefined;
      readonly username?: string | undefined;
    } | undefined;
  };
}

export interface MaxMediaAttachment {
  readonly type: 'image' | 'file' | 'video' | 'audio';
  readonly payload: {
    readonly url?: string | undefined;
    readonly token?: string | undefined;
    readonly file_id?: string | undefined;
    readonly filename?: string | undefined;
    readonly mime_type?: string | undefined;
    readonly size?: number | undefined;
  };
}

export type MaxAttachment =
  | MaxContactAttachment
  | MaxMediaAttachment
  | MaxInlineKeyboardAttachment
  | { readonly type: string; readonly payload?: unknown };

export interface MaxMessageBody {
  readonly mid: string;
  readonly seq?: number | undefined;
  readonly text?: string | null | undefined;
  readonly attachments?: readonly MaxAttachment[] | undefined;
}

export interface MaxMessage {
  readonly sender?: MaxUserRef | undefined;
  readonly recipient?: MaxRecipient | undefined;
  readonly timestamp: number;
  readonly body?: MaxMessageBody | undefined;
}

export interface MaxCallback {
  readonly timestamp?: number | undefined;
  readonly callback_id: string;
  readonly payload?: string | undefined;
  readonly user: MaxUserRef;
}

export type MaxUpdateType =
  | 'message_created'
  | 'message_callback'
  | 'bot_started'
  | 'bot_stopped'
  | 'dialog_removed'
  | 'dialog_cleared';

export const MAX_SUPPORTED_UPDATE_TYPES: readonly MaxUpdateType[] = Object.freeze([
  'message_created',
  'message_callback',
  'bot_started',
  'bot_stopped',
  'dialog_removed',
  'dialog_cleared',
]);

export interface MaxUpdate {
  readonly update_type: MaxUpdateType;
  readonly timestamp: number;
  readonly message?: MaxMessage | undefined;
  readonly callback?: MaxCallback | undefined;
  readonly chat_id?: string | undefined;
  readonly user?: MaxUserRef | undefined;
  readonly user_id?: string | undefined;
  readonly payload?: string | undefined;
}

export interface MaxSubscription {
  readonly url: string;
  readonly time?: number | undefined;
  readonly update_types?: readonly string[] | undefined;
  readonly version?: string | undefined;
}

export interface MaxCreateSubscriptionPayload {
  readonly url: string;
  readonly update_types: readonly MaxUpdateType[];
  readonly secret: string;
}

export interface MaxBotInfo {
  readonly user_id: string;
  readonly name?: string | undefined;
  readonly username?: string | undefined;
  readonly is_bot?: boolean | undefined;
}

export interface MaxApiResponse {
  readonly success?: boolean | undefined;
  readonly code?: string | undefined;
  readonly message?: string | MaxMessage | undefined;
  readonly user_id?: string | undefined;
  readonly name?: string | undefined;
  readonly username?: string | undefined;
  readonly is_bot?: boolean | undefined;
  readonly subscriptions?: readonly MaxSubscription[] | undefined;
}

export interface MaxSendMessagePayload {
  readonly text: string;
  readonly format: 'markdown';
  readonly notify?: boolean | undefined;
  readonly attachments?: readonly MaxInlineKeyboardAttachment[] | undefined;
}

export interface MaxAnswerCallbackPayload {
  readonly notification?: string | undefined;
  readonly message?: MaxSendMessagePayload | undefined;
}

export interface MaxAdapterConfig {
  readonly apiBaseUrl: string;
  readonly allowedCdnHostSuffixes: readonly string[];
  readonly webPublicOrigin: string;
  readonly miniappOrigin: string;
  /**
   * Username бота (`se15281630_bot`) для кнопок `open_app`.
   *
   * Живая проверка MAX Bot API 08.12.2026 (`Q21`): `web_app` принимает ТОЛЬКО
   * имя бота. URL вида `https://app.fixlevelup.ru/max/request` отвергается с
   * `404 not.found` (`Link not found with pk = LinkPK{name='…', space=TAMTAM}`),
   * числовой `contact_id` — тоже. При заданном `botUsername` кнопки уходят как
   * `web_app: <username>` + `payload`, который платформа отдаёт шторке как
   * `initData.start_param`. Без него сохраняется прежнее поведение с URL.
   */
  readonly botUsername?: string | undefined;
  readonly sendTimeoutMs: number;
  readonly downloadTimeoutMs: number;
  readonly maxDownloadBytes: number;
  readonly coalesceMs: number;
  readonly maintenance: boolean;
  readonly forceLocalOnly: boolean;
  readonly miniAppAuthMaxAgeSec: number;
  readonly miniAppAuthFutureSkewSec: number;
}

export const DEFAULT_MAX_ADAPTER_CONFIG: MaxAdapterConfig = Object.freeze({
  apiBaseUrl: MAX_DEFAULT_API_BASE_URL,
  allowedCdnHostSuffixes: Object.freeze(['.max.ru', '.mycdn.me', '.userapi.com']),
  webPublicOrigin: 'https://fixlevelup.local',
  miniappOrigin: 'https://miniapp.fixlevelup.local',
  sendTimeoutMs: 5_000,
  downloadTimeoutMs: 8_000,
  maxDownloadBytes: MAX_DOWNLOAD_LIMIT_BYTES,
  coalesceMs: 900,
  maintenance: false,
  forceLocalOnly: false,
  miniAppAuthMaxAgeSec: 900,
  miniAppAuthFutureSkewSec: 60,
});

export interface MaxEnvelopeMetadata {
  readonly updateType: MaxUpdateType;
  readonly timestampMs: number;
  readonly startPayload: string | null;
  readonly displayName: string | null;
  readonly isPrivateChat: boolean;
  readonly rawContact: MaxContactAttachment['payload'] | null;
  readonly messageTimestampMs: number | null;
  readonly extractedProof: ExtractedProof | null;
  readonly proofError: string | null;
}
