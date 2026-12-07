/**
 * P07-VK · `fetch`-клиент VK Method API (`https://api.vk.com/method/`, `v = "5.199"`),
 * `redirect: 'error'`, `AbortSignal.timeout`, без сторонних SDK (`D107`)
 * (docs/P07-VK-CONTRACT.md §4.3, §7.3, §8.3, §9).
 */
import type { SendFailureKind } from '../shared/ports.js';
import {
  VK_API_VERSION,
  VK_DEFAULT_API_BASE_URL,
  VK_OUTBOUND_TIMEOUT_MS,
  type VkAddCallbackServerResponse,
  type VkCallbackServerItem,
  type VkGetCallbackServersResponse,
  type VkGroupByIdItem,
  type VkIsMessagesFromGroupAllowedResponse,
  type VkReadinessProbe,
  type VkSendMessageResponseItem,
} from './vk.types.js';

export interface VkFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null } | undefined;
  text(): Promise<string>;
}

export interface VkFetchRequestInit {
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect: 'error';
  readonly signal: AbortSignal;
}

export type VkFetchLike = (url: string, init: VkFetchRequestInit) => Promise<VkFetchResponse>;

export type VkClientErrorCode =
  | 'RATE_LIMIT'
  | 'BLOCKED'
  | 'MESSAGE_NOT_FOUND'
  | 'TEMPORARY'
  | 'PERMANENT'
  | 'UNKNOWN_OUTCOME';

export class VkApiError extends Error {
  constructor(
    readonly code: VkClientErrorCode,
    readonly httpStatus: number | null,
    readonly retryAfterMs: number | null,
    readonly vkErrorCode: number | null = null,
    readonly apiCode: string | null = null,
  ) {
    super(`VK API error: ${code}${vkErrorCode !== null ? ` (${String(vkErrorCode)})` : ''}`);
    this.name = 'VkApiError';
  }

  toSendFailureKind(): SendFailureKind {
    switch (this.code) {
      case 'RATE_LIMIT':
        return 'RATE_LIMIT';
      case 'BLOCKED':
        return 'BLOCKED';
      case 'TEMPORARY':
        return 'TEMPORARY';
      case 'MESSAGE_NOT_FOUND':
      case 'PERMANENT':
        return 'PERMANENT';
      case 'UNKNOWN_OUTCOME':
        return 'UNKNOWN_OUTCOME';
    }
  }
}

function classifyVkErrorCode(
  vkCode: number,
  httpStatus: number,
  retryAfterMs: number | null,
): VkApiError {
  if (vkCode === 901 || vkCode === 902 || vkCode === 7) {
    return new VkApiError('BLOCKED', httpStatus, null, vkCode);
  }
  if (vkCode === 6 || vkCode === 9) {
    return new VkApiError('RATE_LIMIT', httpStatus, retryAfterMs ?? 2_000, vkCode);
  }
  if (vkCode === 909 || vkCode === 15) {
    return new VkApiError('MESSAGE_NOT_FOUND', httpStatus, null, vkCode);
  }
  if (vkCode === 1 || vkCode === 10) {
    return new VkApiError('TEMPORARY', httpStatus, 5_000, vkCode);
  }
  if (vkCode === 5 || vkCode === 100 || vkCode === 917) {
    return new VkApiError('PERMANENT', httpStatus, null, vkCode);
  }
  if (httpStatus >= 500 || httpStatus === 408) {
    return new VkApiError('TEMPORARY', httpStatus, 5_000, vkCode);
  }
  return new VkApiError('PERMANENT', httpStatus, null, vkCode);
}

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (headerVal === null) {
    return null;
  }
  const sec = Number(headerVal);
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null;
}

function classifyHttpFailure(httpStatus: number, retryAfterMs: number | null): VkApiError {
  if (httpStatus === 429) {
    return new VkApiError('RATE_LIMIT', httpStatus, retryAfterMs ?? 2_000, null, 'HTTP_429');
  }
  if (httpStatus === 403) {
    return new VkApiError('BLOCKED', httpStatus, null, null, 'HTTP_403');
  }
  if (httpStatus >= 500 || httpStatus === 408) {
    return new VkApiError('TEMPORARY', httpStatus, 5_000, null, `HTTP_${String(httpStatus)}`);
  }
  return new VkApiError('PERMANENT', httpStatus, null, null, `HTTP_${String(httpStatus)}`);
}

function assertHttpsApiBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new VkApiError('PERMANENT', null, null, null, 'INVALID_BASE_URL');
  }
  return parsed.toString().replace(/\/$/u, '');
}

function defaultFetchImpl(): VkFetchLike {
  return (url, init) => fetch(url, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface VkBotApiClientOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: VkFetchLike | undefined;
}

export class VkBotApiClient {
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: VkFetchLike;

  constructor(options?: VkBotApiClientOptions) {
    this.apiBaseUrl = assertHttpsApiBaseUrl(options?.apiBaseUrl ?? VK_DEFAULT_API_BASE_URL);
    this.timeoutMs = options?.timeoutMs ?? VK_OUTBOUND_TIMEOUT_MS;
    this.fetchImpl = options?.fetchImpl ?? defaultFetchImpl();
  }

  /**
   * `messages.send` (`v = "5.199"`): ВСЕГДА передаёт `peer_ids: [String(peerId)]`,
   * чтобы ответ содержал пару `{ message_id, conversation_message_id }`.
   */
  async messagesSend(input: {
    readonly accessToken: string;
    readonly peerId: string;
    readonly randomId: number;
    readonly message: string;
    readonly formatData?: string | undefined;
    readonly keyboard?: string | undefined;
    readonly dontParseLinks?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VkSendMessageResponseItem> {
    const peerIds = [input.peerId];
    const params: Record<string, string> = {
      peer_ids: peerIds.join(','),
      random_id: String(input.randomId),
      message: input.message,
      v: VK_API_VERSION,
    };
    if (input.formatData !== undefined) {
      params['format_data'] = input.formatData;
    }
    if (input.keyboard !== undefined) {
      params['keyboard'] = input.keyboard;
    }
    if (input.dontParseLinks === true) {
      params['dont_parse_links'] = '1';
    }

    const response = await this.callMethod('messages.send', input.accessToken, params, input.signal);
    if (!Array.isArray(response) || response.length < 1 || !isRecord(response[0])) {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_SEND_RESPONSE');
    }
    const item = response[0];
    if (isRecord(item['error'])) {
      const errCode = item['error']['code'];
      if (typeof errCode === 'number' && Number.isSafeInteger(errCode)) {
        throw classifyVkErrorCode(errCode, 200, null);
      }
      throw new VkApiError('TEMPORARY', 200, 5_000, null, 'ITEM_ERROR');
    }
    const messageId = item['message_id'];
    const cmid = item['conversation_message_id'];
    const respPeerId = item['peer_id'];
    if (
      typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId <= 0
      || typeof cmid !== 'number' || !Number.isSafeInteger(cmid) || cmid <= 0
    ) {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'MISSING_MESSAGE_IDS');
    }
    return {
      peer_id: typeof respPeerId === 'number' && Number.isSafeInteger(respPeerId) ? respPeerId : Number(input.peerId),
      message_id: messageId,
      conversation_message_id: cmid,
    };
  }

  /** `messages.edit` (`v = "5.199"`). */
  async messagesEdit(input: {
    readonly accessToken: string;
    readonly peerId: string;
    readonly conversationMessageId: number;
    readonly message: string;
    readonly formatData?: string | undefined;
    readonly keyboard?: string | undefined;
    readonly dontParseLinks?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const params: Record<string, string> = {
      peer_id: input.peerId,
      conversation_message_id: String(input.conversationMessageId),
      message: input.message,
      v: VK_API_VERSION,
    };
    if (input.formatData !== undefined) {
      params['format_data'] = input.formatData;
    }
    if (input.keyboard !== undefined) {
      params['keyboard'] = input.keyboard;
    }
    if (input.dontParseLinks === true) {
      params['dont_parse_links'] = '1';
    }
    await this.callMethod('messages.edit', input.accessToken, params, input.signal);
  }

  /** `messages.sendMessageEventAnswer` (`v = "5.199"`). */
  async messagesSendMessageEventAnswer(input: {
    readonly accessToken: string;
    readonly eventId: string;
    readonly userId: string;
    readonly peerId: string;
    readonly eventData: { readonly type: 'show_snackbar'; readonly text: string };
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.callMethod(
      'messages.sendMessageEventAnswer',
      input.accessToken,
      {
        event_id: input.eventId,
        user_id: input.userId,
        peer_id: input.peerId,
        event_data: JSON.stringify(input.eventData),
        v: VK_API_VERSION,
      },
      input.signal,
    );
  }

  /** `messages.isMessagesFromGroupAllowed` (`v = "5.199"`). */
  async messagesIsMessagesFromGroupAllowed(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly userId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VkIsMessagesFromGroupAllowedResponse> {
    const response = await this.callMethod(
      'messages.isMessagesFromGroupAllowed',
      input.accessToken,
      {
        group_id: input.groupId,
        user_id: input.userId,
        v: VK_API_VERSION,
      },
      input.signal,
    );
    if (!isRecord(response) || (response['is_allowed'] !== 0 && response['is_allowed'] !== 1)) {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_ALLOWED_RESPONSE');
    }
    return { is_allowed: response['is_allowed'] };
  }

  /** `groups.getById` (`v = "5.199"`): поддерживает `{ groups: [...] }` и legacy-массив. */
  async groupsGetById(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VkGroupByIdItem> {
    const response = await this.callMethod(
      'groups.getById',
      input.accessToken,
      {
        group_id: input.groupId,
        v: VK_API_VERSION,
      },
      input.signal,
    );
    let groups: unknown[];
    if (Array.isArray(response)) {
      groups = response;
    } else if (isRecord(response) && Array.isArray(response['groups'])) {
      groups = response['groups'];
    } else {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_GROUPS_RESPONSE');
    }
    if (groups.length < 1 || !isRecord(groups[0])) {
      throw new VkApiError('PERMANENT', 200, null, null, 'GROUP_NOT_FOUND');
    }
    const item = groups[0];
    const id = item['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new VkApiError('PERMANENT', 200, null, null, 'GROUP_NOT_FOUND');
    }
    if (String(id) !== input.groupId) {
      throw new VkApiError('PERMANENT', 200, null, null, 'VK_GROUP_ID_MISMATCH');
    }
    const name = item['name'];
    return typeof name === 'string' && name.length > 0 ? { id, name } : { id };
  }

  /** `groups.getCallbackServers` (`v = "5.199"`). */
  async groupsGetCallbackServers(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VkGetCallbackServersResponse> {
    const response = await this.callMethod(
      'groups.getCallbackServers',
      input.accessToken,
      {
        group_id: input.groupId,
        v: VK_API_VERSION,
      },
      input.signal,
    );
    if (!isRecord(response) || !Array.isArray(response['items'])) {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_CALLBACK_SERVERS_RESPONSE');
    }
    const items: VkCallbackServerItem[] = [];
    for (const rawItem of response['items']) {
      if (
        !isRecord(rawItem)
        || typeof rawItem['id'] !== 'number'
        || !Number.isSafeInteger(rawItem['id'])
        || typeof rawItem['url'] !== 'string'
        || typeof rawItem['status'] !== 'string'
      ) {
        throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_CALLBACK_SERVERS_RESPONSE');
      }
      const title = typeof rawItem['title'] === 'string' ? rawItem['title'] : '';
      const secretKey = typeof rawItem['secret_key'] === 'string' ? rawItem['secret_key'] : undefined;
      items.push({
        id: rawItem['id'],
        title,
        url: rawItem['url'],
        status: rawItem['status'],
        ...(secretKey !== undefined ? { secret_key: secretKey } : {}),
      });
    }
    const count = typeof response['count'] === 'number' && Number.isSafeInteger(response['count'])
      ? response['count']
      : items.length;
    return { count, items };
  }

  /** `groups.addCallbackServer` (`v = "5.199"`). */
  async groupsAddCallbackServer(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly url: string;
    readonly title: string;
    readonly secretKey: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<VkAddCallbackServerResponse> {
    const response = await this.callMethod(
      'groups.addCallbackServer',
      input.accessToken,
      {
        group_id: input.groupId,
        url: input.url,
        title: input.title,
        secret_key: input.secretKey,
        v: VK_API_VERSION,
      },
      input.signal,
    );
    if (
      !isRecord(response)
      || typeof response['server_id'] !== 'number'
      || !Number.isSafeInteger(response['server_id'])
      || response['server_id'] <= 0
    ) {
      throw new VkApiError('UNKNOWN_OUTCOME', 200, null, null, 'INVALID_ADD_CALLBACK_SERVER_RESPONSE');
    }
    return { server_id: response['server_id'] };
  }

  /** `groups.editCallbackServer` (`v = "5.199"`). */
  async groupsEditCallbackServer(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly serverId: number;
    readonly url: string;
    readonly title: string;
    readonly secretKey: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.callMethod(
      'groups.editCallbackServer',
      input.accessToken,
      {
        group_id: input.groupId,
        server_id: String(input.serverId),
        url: input.url,
        title: input.title,
        secret_key: input.secretKey,
        v: VK_API_VERSION,
      },
      input.signal,
    );
  }

  /** `groups.setCallbackSettings` (`v = "5.199"`): ровно 4 события контракта P07-VK. */
  async groupsSetCallbackSettings(input: {
    readonly accessToken: string;
    readonly groupId: string;
    readonly serverId: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.callMethod(
      'groups.setCallbackSettings',
      input.accessToken,
      {
        group_id: input.groupId,
        server_id: String(input.serverId),
        api_version: VK_API_VERSION,
        message_new: '1',
        message_event: '1',
        message_allow: '1',
        message_deny: '1',
        v: VK_API_VERSION,
      },
      input.signal,
    );
  }

  private async callMethod(
    method: string,
    accessToken: string,
    params: Readonly<Record<string, string>>,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    if (accessToken.length < 1) {
      throw new VkApiError('PERMANENT', null, null, null, 'MISSING_ACCESS_TOKEN');
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, callerSignal]);
    const url = `${this.apiBaseUrl}/${method}`;
    const body = new URLSearchParams(params).toString();

    let response: VkFetchResponse;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          Accept: 'application/json',
        },
        body,
        redirect: 'error',
        signal,
      });
    } catch {
      throw new VkApiError('UNKNOWN_OUTCOME', null, null, null, 'TRANSPORT_ERROR');
    }

    const retryAfterMs = parseRetryAfterMs(response.headers?.get('retry-after') ?? null);
    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      if (!response.ok) {
        throw classifyHttpFailure(response.status, retryAfterMs);
      }
      throw new VkApiError('UNKNOWN_OUTCOME', response.status, null, null, 'BODY_READ_ERROR');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (!response.ok) {
        throw classifyHttpFailure(response.status, retryAfterMs);
      }
      throw new VkApiError('UNKNOWN_OUTCOME', response.status, null, null, 'INVALID_JSON');
    }

    if (isRecord(parsed) && isRecord(parsed['error'])) {
      const errCode = parsed['error']['error_code'];
      if (typeof errCode === 'number' && Number.isSafeInteger(errCode)) {
        throw classifyVkErrorCode(errCode, response.status, retryAfterMs);
      }
    }

    if (!response.ok) {
      throw classifyHttpFailure(response.status, retryAfterMs);
    }

    if (!isRecord(parsed) || !('response' in parsed)) {
      throw new VkApiError('UNKNOWN_OUTCOME', response.status, null, null, 'MISSING_RESPONSE');
    }

    return parsed['response'];
  }
}

function isTransientVkError(error: VkApiError): boolean {
  return error.code === 'TEMPORARY' || error.code === 'RATE_LIMIT' || error.code === 'UNKNOWN_OUTCOME';
}

const DEFAULT_VK_CALLBACK_SERVER_TITLE = 'FixLevelUp';

/**
 * Фабрика readiness-проверки VK (`CREDENTIAL` + `WEBHOOK` reconciliation) без импортов
 * из `channels/live/`, структурно совместимая с `VkReadinessProbePort`.
 */
export function createVkReadinessProbe(client?: VkBotApiClient): VkReadinessProbe {
  const apiClient = client ?? new VkBotApiClient();
  return {
    async getGroupById(input) {
      try {
        const group = await apiClient.groupsGetById({
          accessToken: input.accessToken,
          groupId: input.groupId,
        });
        if (String(group.id) !== input.groupId) {
          return { ok: false, reasonCode: 'VK_GROUP_ID_MISMATCH' };
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof VkApiError) {
          if (isTransientVkError(error)) {
            return { ok: false, reasonCode: 'VK_CREDENTIAL_PROBE_INDETERMINATE', indeterminate: true };
          }
          if (error.apiCode === 'VK_GROUP_ID_MISMATCH') {
            return { ok: false, reasonCode: 'VK_GROUP_ID_MISMATCH' };
          }
          return { ok: false, reasonCode: 'VK_CREDENTIAL_INVALID' };
        }
        return { ok: false, reasonCode: 'VK_CREDENTIAL_PROBE_INDETERMINATE', indeterminate: true };
      }
    },

    async reconcileCallbackServer(input) {
      if (input.confirmationToken.length < 1) {
        return { ok: false, reasonCode: 'VK_CONFIRMATION_TOKEN_MISSING' };
      }
      try {
        const initial = await apiClient.groupsGetCallbackServers({
          accessToken: input.accessToken,
          groupId: input.groupId,
        });
        const existing = initial.items.find((item) => item.url === input.targetUrl);
        let serverId: number;
        if (existing !== undefined) {
          serverId = existing.id;
          if (existing.secret_key !== input.secret || existing.status !== 'ok') {
            await apiClient.groupsEditCallbackServer({
              accessToken: input.accessToken,
              groupId: input.groupId,
              serverId,
              url: input.targetUrl,
              title: existing.title.length > 0 ? existing.title : DEFAULT_VK_CALLBACK_SERVER_TITLE,
              secretKey: input.secret,
            });
          }
        } else {
          const added = await apiClient.groupsAddCallbackServer({
            accessToken: input.accessToken,
            groupId: input.groupId,
            url: input.targetUrl,
            title: DEFAULT_VK_CALLBACK_SERVER_TITLE,
            secretKey: input.secret,
          });
          serverId = added.server_id;
        }

        await apiClient.groupsSetCallbackSettings({
          accessToken: input.accessToken,
          groupId: input.groupId,
          serverId,
        });

        const verified = await apiClient.groupsGetCallbackServers({
          accessToken: input.accessToken,
          groupId: input.groupId,
        });
        const confirmed = verified.items.find(
          (item) => item.id === serverId && item.url === input.targetUrl && item.status === 'ok',
        );
        if (confirmed === undefined) {
          return { ok: false, reasonCode: 'VK_CALLBACK_NOT_CONFIRMED' };
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof VkApiError) {
          if (isTransientVkError(error)) {
            return { ok: false, reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE', indeterminate: true };
          }
          return { ok: false, reasonCode: 'VK_CALLBACK_RECONCILE_FAILED' };
        }
        return { ok: false, reasonCode: 'VK_WEBHOOK_PROBE_INDETERMINATE', indeterminate: true };
      }
    },
  };
}
