/**
 * P07-MAX · HTTPS-клиент Bot API MAX (`https://platform-api2.max.ru`),
 * двухуровневый ограничитель скорости (`30 rps` глобально / `2 msg/s` на диалог)
 * и двойная проверка ответа (`res.ok && body.success !== false`)
 * (docs/P07-MAX-CONTRACT.md §5.2, §7.2; D107, MAX-P0-1, MAX-P2-4, P3-3).
 *
 * Опция `ca` категорически не переопределяется, чтобы процесс Node.js 24
 * сохранял доверие к сертификатам НУЦ Минцифры РФ (`NODE_EXTRA_CA_CERTS` /
 * `--use-system-ca`).
 */
import type { SendFailureKind } from '../shared/ports.js';
import { MaxJsonError, parseMaxJsonLossless } from './max.int64-json.js';
import {
  MAX_DEFAULT_API_BASE_URL,
  MAX_GLOBAL_RPS,
  MAX_PER_DIALOG_MSG_PER_SEC,
  MAX_SUPPORTED_UPDATE_TYPES,
  type MaxAnswerCallbackPayload,
  type MaxApiResponse,
  type MaxBotInfo,
  type MaxMessage,
  type MaxSendMessagePayload,
  type MaxSubscription,
  type MaxUpdateType,
} from './max.types.js';

export interface MaxFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null } | undefined;
  text(): Promise<string>;
}

export interface MaxFetchRequestInit {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly redirect: 'error';
  readonly signal: AbortSignal;
}

export type MaxFetchLike = (url: string, init: MaxFetchRequestInit) => Promise<MaxFetchResponse>;

interface TokenBucketState {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimitCheck {
  readonly allowed: boolean;
  readonly retryAfterMs: number | null;
}

const MAX_DIALOG_BUCKETS = 4096;
const DIALOG_BUCKET_IDLE_MS = 60_000;

/**
 * Двухуровневый token-bucket ограничитель MAX:
 *   * глобально на подключение (`connectionId`): `30 req/s` на все вызовы;
 *   * на конкретный диалог/получателя (`user_id` или `chat_id`): `2 msg/s`.
 */
export class MaxRateLimiter {
  private readonly globalBuckets = new Map<string, TokenBucketState>();
  private readonly dialogBuckets = new Map<string, TokenBucketState>();
  private readonly nowMs: () => number;
  private readonly globalRps: number;
  private readonly dialogRps: number;

  constructor(options?: {
    readonly nowMs?: (() => number) | undefined;
    readonly globalRps?: number | undefined;
    readonly dialogRps?: number | undefined;
  }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.globalRps = options?.globalRps ?? MAX_GLOBAL_RPS;
    this.dialogRps = options?.dialogRps ?? MAX_PER_DIALOG_MSG_PER_SEC;
  }

  private consume(
    map: Map<string, TokenBucketState>,
    key: string,
    capacity: number,
    refillPerSec: number,
    now: number,
  ): RateLimitCheck {
    let bucket = map.get(key);
    if (bucket === undefined) {
      bucket = { tokens: capacity, lastRefillMs: now };
      map.set(key, bucket);
    } else {
      if (now > bucket.lastRefillMs) {
        const elapsedSec = (now - bucket.lastRefillMs) / 1000;
        bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec);
        bucket.lastRefillMs = now;
      }
      // Обновляем порядок LRU при активном использовании бакета.
      map.delete(key);
      map.set(key, bucket);
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: null };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterMs = Math.max(1, Math.ceil((deficit / refillPerSec) * 1000));
    return { allowed: false, retryAfterMs };
  }

  /** Проверка и списание глобальной и (для сообщений) диалоговой квоты без двойного списания при отказе. */
  tryAcquire(connectionId: string, dialogScopeKey?: string): RateLimitCheck {
    const now = this.nowMs();
    const globalCheck = this.peekAndCheck(this.globalBuckets, connectionId, this.globalRps, this.globalRps, now);
    if (!globalCheck.allowed) {
      return globalCheck;
    }
    if (dialogScopeKey !== undefined) {
      const dialogKey = `${connectionId}:${dialogScopeKey}`;
      const dialogCheck = this.peekAndCheck(this.dialogBuckets, dialogKey, this.dialogRps, this.dialogRps, now);
      if (!dialogCheck.allowed) {
        return dialogCheck;
      }
      this.consume(this.dialogBuckets, dialogKey, this.dialogRps, this.dialogRps, now);
      this.evictStaleDialogBuckets(now);
    }
    this.consume(this.globalBuckets, connectionId, this.globalRps, this.globalRps, now);
    return { allowed: true, retryAfterMs: null };
  }

  private evictStaleDialogBuckets(now: number): void {
    if (this.dialogBuckets.size <= MAX_DIALOG_BUCKETS) {
      return;
    }
    for (const [key, bucket] of this.dialogBuckets) {
      const elapsedMs = now - bucket.lastRefillMs;
      const refilled = bucket.tokens + Math.max(0, elapsedMs / 1000) * this.dialogRps;
      if (elapsedMs >= DIALOG_BUCKET_IDLE_MS || refilled >= this.dialogRps) {
        this.dialogBuckets.delete(key);
      }
    }
    while (this.dialogBuckets.size > MAX_DIALOG_BUCKETS) {
      const oldest = this.dialogBuckets.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.dialogBuckets.delete(oldest);
    }
  }

  private peekAndCheck(
    map: Map<string, TokenBucketState>,
    key: string,
    capacity: number,
    refillPerSec: number,
    now: number,
  ): RateLimitCheck {
    const bucket = map.get(key);
    if (bucket === undefined) {
      return { allowed: true, retryAfterMs: null };
    }
    const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
    const available = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec);
    if (available >= 1) {
      return { allowed: true, retryAfterMs: null };
    }
    const deficit = 1 - available;
    return { allowed: false, retryAfterMs: Math.max(1, Math.ceil((deficit / refillPerSec) * 1000)) };
  }
}

export type MaxClientErrorCode =
  | 'RATE_LIMIT'
  | 'BLOCKED'
  | 'NOT_FOUND'
  | 'TEMPORARY'
  | 'PERMANENT'
  | 'UNKNOWN_OUTCOME';

export class MaxBotApiError extends Error {
  constructor(
    readonly code: MaxClientErrorCode,
    readonly httpStatus: number | null,
    readonly retryAfterMs: number | null,
    readonly apiCode: string | null = null,
  ) {
    super(`MAX Bot API error: ${code}`);
    this.name = 'MaxBotApiError';
  }

  toSendFailureKind(): SendFailureKind {
    switch (this.code) {
      case 'RATE_LIMIT': return 'RATE_LIMIT';
      case 'BLOCKED': return 'BLOCKED';
      case 'TEMPORARY': return 'TEMPORARY';
      case 'NOT_FOUND':
      case 'PERMANENT':
        return 'PERMANENT';
      case 'UNKNOWN_OUTCOME':
        return 'UNKNOWN_OUTCOME';
    }
  }
}

function classifyMaxFailure(
  httpStatus: number,
  apiCode: string | null,
  apiMessage: string | null,
  retryAfterHeader: string | null,
): MaxBotApiError {
  const normalizedCode = (apiCode ?? '').toLowerCase();
  const normalizedMessage = (apiMessage ?? '').toLowerCase();
  const combined = `${normalizedCode} ${normalizedMessage}`;

  if (httpStatus === 429
    || combined.includes('too.many.requests')
    || normalizedCode.includes('rate_limit')
    || normalizedCode.includes('rate.limit')
    || normalizedCode === 'ratelimit'
    || normalizedMessage.includes('rate limit')
    || normalizedMessage.includes('rate_limit')) {
    const parsedSeconds = retryAfterHeader !== null ? Number(retryAfterHeader) : Number.NaN;
    const retryAfterMs = Number.isFinite(parsedSeconds) && parsedSeconds > 0
      ? Math.round(parsedSeconds * 1000)
      : 1_000;
    return new MaxBotApiError('RATE_LIMIT', httpStatus, retryAfterMs, apiCode);
  }

  if (httpStatus === 403
    || normalizedCode === 'blocked'
    || combined.includes('chat.denied')
    || combined.includes('bot.blocked')
    || combined.includes('user.blocked')
    || combined.includes('forbidden')
    || combined.includes('dialog.suspended')) {
    return new MaxBotApiError('BLOCKED', httpStatus, null, apiCode);
  }

  if (httpStatus === 404
    || combined.includes('message.not.found')
    || combined.includes('attachment.not.ready')) {
    return new MaxBotApiError('NOT_FOUND', httpStatus, null, apiCode);
  }

  if (httpStatus >= 500 || httpStatus === 408) {
    return new MaxBotApiError('TEMPORARY', httpStatus, 1_000, apiCode);
  }

  if (httpStatus >= 400) {
    return new MaxBotApiError('PERMANENT', httpStatus, null, apiCode);
  }

  // HTTP 200, но `body.success === false` без спецкода.
  return new MaxBotApiError('TEMPORARY', httpStatus, 1_000, apiCode);
}

function defaultFetchImpl(): MaxFetchLike {
  return (url, init) => fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    redirect: init.redirect,
    signal: init.signal,
  });
}

function assertHttpsApiBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new MaxBotApiError('PERMANENT', null, null, 'INVALID_BASE_URL');
  }
  return parsed.toString().replace(/\/$/u, '');
}

export interface MaxBotApiClientOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: MaxFetchLike | undefined;
  readonly rateLimiter?: MaxRateLimiter | undefined;
}

export class MaxBotApiClient {
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: MaxFetchLike;
  readonly rateLimiter: MaxRateLimiter;

  constructor(options?: MaxBotApiClientOptions) {
    this.apiBaseUrl = assertHttpsApiBaseUrl(options?.apiBaseUrl ?? MAX_DEFAULT_API_BASE_URL);
    this.timeoutMs = options?.timeoutMs ?? 5_000;
    this.fetchImpl = options?.fetchImpl ?? defaultFetchImpl();
    this.rateLimiter = options?.rateLimiter ?? new MaxRateLimiter();
  }

  /** Отправка карточки пульта в диалог (`?chat_id=`, §5.2). */
  async sendChatMessage(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly chatId: string;
    readonly payload: MaxSendMessagePayload;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly messageId: string }> {
    const path = `/messages?chat_id=${encodeURIComponent(input.chatId)}&disable_link_preview=true`;
    const body = await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      dialogScopeKey: `chat:${input.chatId}`,
      method: 'POST',
      path,
      jsonBody: input.payload,
      signal: input.signal,
    });
    const messageId = extractMessageId(body);
    if (messageId === null) {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', 200, null, 'MISSING_MESSAGE_ID');
    }
    return { messageId };
  }

  /** Исходящая отправка уведомления outbox (`?user_id=`, §7.2, MAX-P0-1). */
  async sendUserMessage(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly userId: string;
    readonly payload: MaxSendMessagePayload;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly messageId: string }> {
    const path = `/messages?user_id=${encodeURIComponent(input.userId)}&disable_link_preview=true`;
    const body = await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      dialogScopeKey: `user:${input.userId}`,
      method: 'POST',
      path,
      jsonBody: input.payload,
      signal: input.signal,
    });
    const messageId = extractMessageId(body);
    if (messageId === null) {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', 200, null, 'MISSING_MESSAGE_ID');
    }
    return { messageId };
  }

  /** Редактирование карточки пульта на месте (`PUT /messages?message_id=`, §5.2). */
  async editMessage(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly messageId: string;
    readonly payload: MaxSendMessagePayload;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const path = `/messages?message_id=${encodeURIComponent(input.messageId)}`;
    await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'PUT',
      path,
      jsonBody: input.payload,
      signal: input.signal,
    });
  }

  /** Микро-тост ответа на нажатие кнопки (`POST /answers?callback_id=`, §5.2). */
  async answerCallback(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly callbackId: string;
    readonly payload: MaxAnswerCallbackPayload;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const path = `/answers?callback_id=${encodeURIComponent(input.callbackId)}`;
    await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'POST',
      path,
      jsonBody: input.payload,
      signal: input.signal,
    });
  }

  /**
   * Удаление сообщения бота (`DELETE /messages?message_id=`).
   *
   * Проверено на живом MAX Bot API 08.12.2026: своё сообщение удаляется с `200`
   * `{"success":true}`, а сообщение клиента — `403 access.denied`
   * («Insufficient permissions to delete message»). Поэтому вызывать только для
   * карточек, которые отправил сам бот.
   */
  async deleteMessage(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly messageId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const path = `/messages?message_id=${encodeURIComponent(input.messageId)}`;
    await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'DELETE',
      path,
      signal: input.signal,
    });
  }

  /** Проверка токена и профиля бота (`GET /me`, P07-MAX-LIVE §1.3). */
  async getMe(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MaxBotInfo> {
    const body = await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'GET',
      path: '/me',
      signal: input.signal,
    });
    if (typeof body.user_id !== 'string' || body.user_id.length === 0) {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', 200, null, 'MISSING_BOT_USER_ID');
    }
    return {
      user_id: body.user_id,
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.username === 'string' ? { username: body.username } : {}),
      ...(typeof body.is_bot === 'boolean' ? { is_bot: body.is_bot } : {}),
    };
  }

  /** Список активных webhook-подписок (`GET /subscriptions`, P07-MAX-LIVE §1.3). */
  async getSubscriptions(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly MaxSubscription[]> {
    const body = await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'GET',
      path: '/subscriptions',
      signal: input.signal,
    });
    if (body.subscriptions === undefined) {
      return [];
    }
    if (!Array.isArray(body.subscriptions)) {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', 200, null, 'MALFORMED_SUBSCRIPTIONS');
    }
    const out: MaxSubscription[] = [];
    for (const raw of body.subscriptions) {
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        if (typeof rec['url'] === 'string' && rec['url'].length > 0) {
          const updateTypes = Array.isArray(rec['update_types'])
            ? rec['update_types'].filter((item): item is string => typeof item === 'string')
            : undefined;
          out.push({
            url: rec['url'],
            ...(typeof rec['time'] === 'number' && Number.isFinite(rec['time']) ? { time: rec['time'] } : {}),
            ...(updateTypes !== undefined ? { update_types: updateTypes } : {}),
            ...(typeof rec['version'] === 'string' ? { version: rec['version'] } : {}),
          });
        }
      }
    }
    return out;
  }

  /** Удаление устаревшей/нецелевой webhook-подписки (`DELETE /subscriptions?url=`, P07-MAX-LIVE §1.3). */
  async deleteSubscription(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly url: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    if (input.url.length === 0) {
      throw new MaxBotApiError('PERMANENT', null, null, 'INVALID_SUBSCRIPTION_URL');
    }
    await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'DELETE',
      path: `/subscriptions?url=${encodeURIComponent(input.url)}`,
      signal: input.signal,
    });
  }

  /** Регистрация целевой HTTPS webhook-подписки на порту 443 (`POST /subscriptions`, P07-MAX-LIVE §1.3). */
  async createSubscription(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly url: string;
    readonly secret: string;
    readonly updateTypes?: readonly MaxUpdateType[] | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(input.url);
    } catch {
      throw new MaxBotApiError('PERMANENT', null, null, 'INVALID_SUBSCRIPTION_URL');
    }
    const isPort443 = parsedUrl.port === '' || parsedUrl.port === '443';
    if (parsedUrl.protocol !== 'https:' || !isPort443 || parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
      throw new MaxBotApiError('PERMANENT', null, null, 'INVALID_SUBSCRIPTION_URL');
    }
    if (input.secret.length < 1) {
      throw new MaxBotApiError('PERMANENT', null, null, 'MISSING_WEBHOOK_SECRET');
    }
    await this.execute({
      connectionId: input.connectionId,
      accessToken: input.accessToken,
      method: 'POST',
      path: '/subscriptions',
      jsonBody: {
        url: input.url,
        update_types: input.updateTypes ?? MAX_SUPPORTED_UPDATE_TYPES,
        secret: input.secret,
      },
      signal: input.signal,
    });
  }

  private async execute(input: {
    readonly connectionId: string;
    readonly accessToken: string;
    readonly dialogScopeKey?: string | undefined;
    readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    readonly path: string;
    readonly jsonBody?: unknown;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MaxApiResponse> {
    if (input.accessToken.length < 1) {
      throw new MaxBotApiError('PERMANENT', null, null, 'MISSING_ACCESS_TOKEN');
    }
    if (/[\r\n\0]/u.test(input.accessToken)) {
      throw new MaxBotApiError('PERMANENT', null, null, 'INVALID_ACCESS_TOKEN');
    }
    if (input.signal?.aborted) {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', null, null, 'REQUEST_ABORTED');
    }
    const quota = this.rateLimiter.tryAcquire(input.connectionId, input.dialogScopeKey);
    if (!quota.allowed) {
      throw new MaxBotApiError('RATE_LIMIT', 429, quota.retryAfterMs, 'LOCAL_RATE_LIMIT');
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, input.signal]);
    const url = `${this.apiBaseUrl}${input.path}`;
    const hasPayloadBody = input.method !== 'GET' && input.method !== 'DELETE' && input.jsonBody !== undefined;
    const headers: Record<string, string> = {
      Authorization: input.accessToken,
      Accept: 'application/json',
      ...(hasPayloadBody ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    };
    const requestInit: MaxFetchRequestInit = {
      method: input.method,
      headers,
      ...(hasPayloadBody ? { body: JSON.stringify(input.jsonBody) } : {}),
      redirect: 'error',
      signal,
    };

    let response: MaxFetchResponse;
    try {
      response = await this.fetchImpl(url, requestInit);
    } catch {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', null, null, 'TRANSPORT_ERROR');
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      throw new MaxBotApiError('UNKNOWN_OUTCOME', response.status, null, 'BODY_READ_ERROR');
    }

    let parsed: MaxApiResponse = {};
    if (rawText.trim().length > 0) {
      try {
        const value = parseMaxJsonLossless(rawText);
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value;
        } else if (response.ok) {
          throw new MaxBotApiError('UNKNOWN_OUTCOME', response.status, null, 'MALFORMED_RESPONSE');
        }
      } catch (error) {
        if (error instanceof MaxJsonError) {
          if (response.ok) {
            throw new MaxBotApiError('UNKNOWN_OUTCOME', response.status, null, 'MALFORMED_RESPONSE');
          }
        } else {
          throw error;
        }
      }
    }

    // P3-3: двойная проверка успеха — `res.ok && body.success !== false` на всех методах.
    if (!response.ok || parsed.success === false) {
      const apiCode = typeof parsed.code === 'string' ? parsed.code : null;
      const apiMessage = typeof parsed.message === 'string' ? parsed.message : null;
      const retryAfter = response.headers?.get('retry-after') ?? null;
      throw classifyMaxFailure(response.status, apiCode, apiMessage, retryAfter);
    }

    return parsed;
  }
}

function extractMessageId(response: MaxApiResponse): string | null {
  const msg: unknown = response.message;
  if (msg === undefined || msg === null || typeof msg !== 'object') {
    return null;
  }
  const typed = msg as Partial<MaxMessage>;
  const mid = typed.body?.mid;
  return typeof mid === 'string' && mid.length > 0 ? mid : null;
}
