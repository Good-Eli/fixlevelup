/**
 * P07-VK · строгие DTO VK Callback API `v = "5.199"`, `format_data`, клавиатуры,
 * методы `messages.*` и конфигурация изолированного адаптера
 * (docs/P07-VK-SPEC.md, docs/P07-VK-CONTRACT.md §1–§4, §7–§8; D105, D107, D110–D118).
 */
import type { P07Provider } from '@fixlevelup/p03-contracts/p07';
import type { VkFormatData, VkFormatItem, VkFormatItemType } from '../shared/typography.js';

export type { VkFormatData, VkFormatItem, VkFormatItemType };

export const VK_PROVIDER: P07Provider = 'VK';
export const VK_API_VERSION = '5.199' as const;
export const VK_DEFAULT_API_BASE_URL = 'https://api.vk.com/method';
export const VK_WEBHOOK_BODY_LIMIT_BYTES = 262_144;
export const VK_MAX_MESSAGE_TEXT_LENGTH = 4096;
export const VK_CALLBACK_ACK_BUDGET_MS = 4_500;
export const VK_EXTERNAL_CALL_TIMEOUT_MS = 3_200;
export const VK_OUTBOUND_TIMEOUT_MS = 8_000;

export type VkButtonColor = 'primary' | 'positive' | 'negative' | 'secondary';

export interface VkInlineCallbackButton {
  readonly action: {
    readonly type: 'callback';
    readonly label: string;
    readonly payload: string;
  };
  readonly color: VkButtonColor;
}

export interface VkInlineLinkButton {
  readonly action: {
    readonly type: 'open_link';
    readonly label: string;
    readonly link: string;
  };
}

export interface VkInlineOpenAppButton {
  readonly action: {
    readonly type: 'open_app';
    readonly app_id: number;
    readonly owner_id?: number | undefined;
    readonly label: string;
    readonly hash?: string | undefined;
  };
}

export type VkInlineButton =
  | VkInlineCallbackButton
  | VkInlineLinkButton
  | VkInlineOpenAppButton;

export interface VkInlineKeyboard {
  readonly inline: true;
  readonly buttons: ReadonlyArray<ReadonlyArray<VkInlineButton>>;
}

export interface VkCallbackEnvelope {
  readonly type: string;
  readonly group_id: number;
  readonly event_id?: string | undefined;
  readonly secret?: string | undefined;
  readonly v?: string | undefined;
  readonly object?: unknown;
}

export interface VkMessageObject {
  readonly date: number;
  readonly from_id: number;
  readonly id: number;
  readonly conversation_message_id?: number | undefined;
  readonly peer_id: number;
  readonly text: string;
  readonly payload?: string | undefined;
  readonly ref?: string | undefined;
  readonly attachments?: readonly unknown[] | undefined;
}

export interface VkMessageNewObject {
  readonly message: VkMessageObject;
  readonly client_info?: Readonly<Record<string, unknown>> | undefined;
}

export interface VkMessageEventObject {
  readonly user_id: number;
  readonly peer_id: number;
  readonly event_id: string;
  readonly conversation_message_id?: number | undefined;
  readonly payload?: Readonly<Record<string, unknown>> | string | undefined;
}

export interface VkMessageAllowObject {
  readonly user_id: number;
  readonly key?: string | undefined;
}

export interface VkMessageDenyObject {
  readonly user_id: number;
}

export interface VkSendMessageRequest {
  readonly peer_ids: readonly string[];
  readonly random_id: number;
  readonly message: string;
  readonly format_data?: string | undefined;
  readonly keyboard?: string | undefined;
  readonly dont_parse_links?: 0 | 1 | undefined;
}

export interface VkSendMessageResponseItem {
  readonly peer_id: number;
  readonly message_id: number;
  readonly conversation_message_id: number;
  readonly error?: {
    readonly code: number;
    readonly description: string;
  } | undefined;
}

export interface VkEditMessageRequest {
  readonly peer_id: string;
  readonly conversation_message_id: number;
  readonly message: string;
  readonly format_data?: string | undefined;
  readonly keyboard?: string | undefined;
  readonly dont_parse_links?: 0 | 1 | undefined;
}

export interface VkSendMessageEventAnswerRequest {
  readonly event_id: string;
  readonly user_id: string;
  readonly peer_id: string;
  readonly event_data: string;
}

export interface VkIsMessagesFromGroupAllowedRequest {
  readonly group_id: string;
  readonly user_id: string;
}

export interface VkIsMessagesFromGroupAllowedResponse {
  readonly is_allowed: 0 | 1;
}

export interface VkApiErrorBody {
  readonly error_code: number;
  readonly error_msg: string;
  readonly request_params?: readonly unknown[] | undefined;
}

export interface VkConnectionConfig {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly groupId?: string | undefined;
  readonly activeWebhookSecrets: readonly string[];
  readonly confirmationToken: string;
  readonly apiVersion: '5.199';
  readonly accessToken: string;
  readonly webPublicOrigin: string;
  readonly miniappOrigin: string;
  readonly expectedAppId?: string | undefined;
  readonly appSecret?: string | undefined;
  readonly vkContactProofEnabled?: boolean | undefined;
  readonly vkPhoneVerifiedField?: 'is_verified' | 'isValid' | undefined;
}

export interface VkEnvelopeMetadata {
  readonly callbackType: string;
  readonly groupId: string;
  readonly isPrivateDialog: boolean;
  readonly isSystemFallback: boolean;
  readonly ref: string | null;
  readonly conversationMessageId: number | null;
  readonly callbackPayload: Readonly<Record<string, unknown>> | null;
  readonly messageDateSec: number | null;
}

export interface VkGroupByIdItem {
  readonly id: number;
  readonly name?: string | undefined;
}

export interface VkCallbackServerItem {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly status: string;
  readonly secret_key?: string | undefined;
}

export interface VkGetCallbackServersResponse {
  readonly count: number;
  readonly items: readonly VkCallbackServerItem[];
}

export interface VkAddCallbackServerResponse {
  readonly server_id: number;
}

export interface VkReadinessProbeResult {
  readonly ok: boolean;
  readonly reasonCode?: string | undefined;
  readonly indeterminate?: boolean | undefined;
}

export interface VkReadinessProbe {
  getGroupById(input: {
    readonly groupId: string;
    readonly accessToken: string;
  }): Promise<VkReadinessProbeResult>;
  reconcileCallbackServer(input: {
    readonly groupId: string;
    readonly accessToken: string;
    readonly confirmationToken: string;
    readonly targetUrl: string;
    readonly secret: string;
  }): Promise<VkReadinessProbeResult>;
}
