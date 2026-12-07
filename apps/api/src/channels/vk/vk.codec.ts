/**
 * P07-VK · строгий декодер VK Callback API `v = "5.199"`, constant-time проверка
 * `secret` и строгий верификатор `verifyVkLaunchParams` (RFC 3986, запрет дублей,
 * `vk_app_id`, окно свежести `vk_ts`, `HMAC-SHA256`)
 * (docs/P07-VK-CONTRACT.md §2.2–§2.3, §3.1, §8.1).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { InboundRequest, VerifiedEvent } from '../shared/ports.js';
import {
  VK_API_VERSION,
  VK_PROVIDER,
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  type VkConnectionConfig,
  type VkEnvelopeMetadata,
} from './vk.types.js';

export type VkCodecRejection =
  | 'SIGNATURE_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'CONNECTION_UNKNOWN'
  | 'GROUP_MISMATCH'
  | 'VERSION_UNSUPPORTED'
  | 'SCHEMA_UNSUPPORTED';

export class VkCodecError extends Error {
  constructor(readonly code: VkCodecRejection) {
    super(`VK codec error: ${code}`);
    this.name = 'VkCodecError';
  }
}

const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });
const DECIMAL_GROUP_ID = /^[1-9][0-9]*$/u;
const SIGN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/u;
const LAUNCH_ID_PATTERN = /^[1-9][0-9]{0,19}$/u;
const LAUNCH_TS_PATTERN = /^[1-9][0-9]{9,10}$/u;
const LAUNCH_VK_KEY_PATTERN = /^vk_[a-z0-9_]+$/u;

/**
 * Constant-time сравнение UTF-8 строк через SHA-256 дайджесты + проверку длины,
 * чтобы не утекала длина секрета при несовпадении длин буферов.
 */
export function timingSafeEqualUtf8(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length === 0 || rightBuf.length === 0) {
    return false;
  }
  const leftHash = createHash('sha256').update(leftBuf).digest();
  const rightHash = createHash('sha256').update(rightBuf).digest();
  return timingSafeEqual(leftHash, rightHash) && leftBuf.length === rightBuf.length;
}

export function verifyVkWebhookSecret(
  provided: unknown,
  activeWebhookSecrets: readonly string[],
): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || activeWebhookSecrets.length === 0) {
    return false;
  }
  let matched = false;
  for (const secret of activeWebhookSecrets) {
    if (timingSafeEqualUtf8(provided, secret)) {
      matched = true;
    }
  }
  return matched;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isValidVkEventId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length >= 1
    && value.length <= 128
    && /\S/u.test(value)
    && !hasAsciiControlChars(value)
  );
}

function parseCallbackPayload(raw: unknown): Readonly<Record<string, unknown>> | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (isRecord(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    try {
      const decoded: unknown = JSON.parse(trimmed);
      return isRecord(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }
  return null;
}

function serializeCallbackData(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw === 'string') {
    return raw.length > 0 ? raw : null;
  }
  if (isRecord(raw)) {
    return JSON.stringify(raw);
  }
  return null;
}

function safePositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function safeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

export type VkDecodedWebhook =
  | {
      readonly kind: 'CONFIRMATION';
      readonly groupId: string;
      readonly payloadSha256: string;
    }
  | {
      readonly kind: 'EVENT';
      readonly event: VerifiedEvent;
      readonly metadata: VkEnvelopeMetadata;
    };

export function decodeVkCallbackEnvelope(
  raw: InboundRequest,
  config: VkConnectionConfig,
  receivedAt: string,
): VkDecodedWebhook {
  if (raw.connectionId.toLowerCase() !== config.connectionId.toLowerCase()) {
    throw new VkCodecError('CONNECTION_UNKNOWN');
  }
  if (raw.body.byteLength > VK_WEBHOOK_BODY_LIMIT_BYTES) {
    throw new VkCodecError('PAYLOAD_TOO_LARGE');
  }

  let rawText: string;
  try {
    rawText = FATAL_UTF8.decode(raw.body);
  } catch {
    throw new VkCodecError('SCHEMA_UNSUPPORTED');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new VkCodecError('SCHEMA_UNSUPPORTED');
  }

  if (!isRecord(parsed)) {
    throw new VkCodecError('SCHEMA_UNSUPPORTED');
  }

  const eventType = parsed['type'];
  if (typeof eventType !== 'string' || eventType.length < 1 || !/\S/u.test(eventType)) {
    throw new VkCodecError('SCHEMA_UNSUPPORTED');
  }

  if (!verifyVkWebhookSecret(parsed['secret'], config.activeWebhookSecrets)) {
    throw new VkCodecError('SIGNATURE_INVALID');
  }

  const rawGroupId = parsed['group_id'];
  const groupIdInt = safePositiveInt(rawGroupId);
  if (
    groupIdInt === null
    || config.groupId === undefined
    || !DECIMAL_GROUP_ID.test(config.groupId)
    || String(groupIdInt) !== config.groupId
  ) {
    throw new VkCodecError('GROUP_MISMATCH');
  }
  const groupId = config.groupId;

  const rawVersion = parsed['v'];
  if (rawVersion !== undefined && rawVersion !== VK_API_VERSION) {
    throw new VkCodecError('VERSION_UNSUPPORTED');
  }

  const payloadSha256 = createHash('sha256').update(raw.body).digest('hex');

  if (eventType === 'confirmation') {
    return {
      kind: 'CONFIRMATION',
      groupId,
      payloadSha256,
    };
  }

  const rawEventId = parsed['event_id'];
  if (!isValidVkEventId(rawEventId)) {
    throw new VkCodecError('SCHEMA_UNSUPPORTED');
  }
  const externalEventId = rawEventId;
  const obj = parsed['object'];
  const fallbackChatAddress = `group:${groupId}`;

  if (eventType === 'message_new') {
    if (!isRecord(obj) || !isRecord(obj['message'])) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    const msg = obj['message'];
    const fromId = safeInt(msg['from_id']);
    const peerId = safeInt(msg['peer_id']);
    const msgId = safeInt(msg['id']);
    const dateSec = safeInt(msg['date']);
    const cmid = msg['conversation_message_id'] === undefined ? null : safeInt(msg['conversation_message_id']);
    if (fromId === null || peerId === null || msgId === null || dateSec === null || typeof msg['text'] !== 'string') {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    if (msg['conversation_message_id'] !== undefined && cmid === null) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }

    const isPrivateDialog = fromId > 0 && peerId === fromId;
    if (!isPrivateDialog) {
      return {
        kind: 'EVENT',
        event: {
          provider: VK_PROVIDER,
          connectionId: config.connectionId,
          environment: config.environment,
          subject: 'system',
          chatAddress: fallbackChatAddress,
          externalEventId,
          kind: 'LIFECYCLE',
          receivedAt,
          payloadSha256,
          proof: null,
          textBody: null,
          actionToken: null,
          callbackData: null,
          permissionChange: null,
          attachments: [],
        },
        metadata: {
          callbackType: eventType,
          groupId,
          isPrivateDialog: false,
          isSystemFallback: true,
          ref: null,
          conversationMessageId: cmid,
          callbackPayload: null,
          messageDateSec: dateSec,
        },
      };
    }

    const ref = typeof msg['ref'] === 'string' && msg['ref'].length > 0 ? msg['ref'] : null;
    const textBody = msg['text'].length > 0 ? msg['text'] : null;
    const callbackData = typeof msg['payload'] === 'string' && msg['payload'].length > 0 ? msg['payload'] : null;
    const callbackPayload = parseCallbackPayload(msg['payload']);

    return {
      kind: 'EVENT',
      event: {
        provider: VK_PROVIDER,
        connectionId: config.connectionId,
        environment: config.environment,
        subject: String(fromId),
        chatAddress: String(peerId),
        externalEventId,
        kind: 'MESSAGE',
        receivedAt,
        payloadSha256,
        proof: null,
        textBody,
        actionToken: null,
        callbackData,
        permissionChange: null,
        attachments: [],
      },
      metadata: {
        callbackType: eventType,
        groupId,
        isPrivateDialog: true,
        isSystemFallback: false,
        ref,
        conversationMessageId: cmid,
        callbackPayload,
        messageDateSec: dateSec,
      },
    };
  }

  if (eventType === 'message_event') {
    if (!isRecord(obj)) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    const userId = safeInt(obj['user_id']);
    const peerId = safeInt(obj['peer_id']);
    const objEventId = obj['event_id'];
    const cmid = obj['conversation_message_id'] === undefined ? null : safeInt(obj['conversation_message_id']);
    if (userId === null || peerId === null || !isValidVkEventId(objEventId)) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    if (obj['conversation_message_id'] !== undefined && cmid === null) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }

    const isPrivateDialog = userId > 0 && peerId === userId;
    if (!isPrivateDialog) {
      return {
        kind: 'EVENT',
        event: {
          provider: VK_PROVIDER,
          connectionId: config.connectionId,
          environment: config.environment,
          subject: 'system',
          chatAddress: fallbackChatAddress,
          externalEventId,
          kind: 'LIFECYCLE',
          receivedAt,
          payloadSha256,
          proof: null,
          textBody: null,
          actionToken: null,
          callbackData: null,
          permissionChange: null,
          attachments: [],
        },
        metadata: {
          callbackType: eventType,
          groupId,
          isPrivateDialog: false,
          isSystemFallback: true,
          ref: null,
          conversationMessageId: cmid,
          callbackPayload: null,
          messageDateSec: null,
        },
      };
    }

    const callbackPayload = parseCallbackPayload(obj['payload']);
    const callbackData = serializeCallbackData(obj['payload']);

    return {
      kind: 'EVENT',
      event: {
        provider: VK_PROVIDER,
        connectionId: config.connectionId,
        environment: config.environment,
        subject: String(userId),
        chatAddress: String(peerId),
        externalEventId,
        kind: 'CALLBACK',
        receivedAt,
        payloadSha256,
        proof: null,
        textBody: null,
        actionToken: objEventId,
        callbackData,
        permissionChange: null,
        attachments: [],
      },
      metadata: {
        callbackType: eventType,
        groupId,
        isPrivateDialog: true,
        isSystemFallback: false,
        ref: null,
        conversationMessageId: cmid,
        callbackPayload,
        messageDateSec: null,
      },
    };
  }

  if (eventType === 'message_allow' || eventType === 'message_deny') {
    if (!isRecord(obj)) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    const userId = safePositiveInt(obj['user_id']);
    if (userId === null) {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    if (eventType === 'message_allow' && obj['key'] !== undefined && typeof obj['key'] !== 'string') {
      throw new VkCodecError('SCHEMA_UNSUPPORTED');
    }
    const subject = String(userId);
    return {
      kind: 'EVENT',
      event: {
        provider: VK_PROVIDER,
        connectionId: config.connectionId,
        environment: config.environment,
        subject,
        chatAddress: subject,
        externalEventId,
        kind: 'PERMISSION',
        receivedAt,
        payloadSha256,
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: eventType === 'message_allow' ? 'ALLOWED' : 'DENIED',
        attachments: [],
      },
      metadata: {
        callbackType: eventType,
        groupId,
        isPrivateDialog: true,
        isSystemFallback: false,
        ref: null,
        conversationMessageId: null,
        callbackPayload: null,
        messageDateSec: null,
      },
    };
  }

  // Любой иной тип события Callback API → LIFECYCLE / IGNORED с каноническими непустыми fallback-полями.
  return {
    kind: 'EVENT',
    event: {
      provider: VK_PROVIDER,
      connectionId: config.connectionId,
      environment: config.environment,
      subject: 'system',
      chatAddress: fallbackChatAddress,
      externalEventId,
      kind: 'LIFECYCLE',
      receivedAt,
      payloadSha256,
      proof: null,
      textBody: null,
      actionToken: null,
      callbackData: null,
      permissionChange: null,
      attachments: [],
    },
    metadata: {
      callbackType: eventType,
      groupId,
      isPrivateDialog: false,
      isSystemFallback: true,
      ref: null,
      conversationMessageId: null,
      callbackPayload: null,
      messageDateSec: null,
    },
  };
}

export interface VerifyVkLaunchParamsOptions {
  readonly rawQuery: string;
  readonly appSecret: string;
  readonly expectedAppId: string;
  readonly now: Date;
  readonly maxAgeSeconds?: number | undefined;
  readonly futureSkewSeconds?: number | undefined;
}

export interface VerifiedVkLaunchParams {
  readonly vkUserId: string;
  readonly vkAppId: string;
  readonly vkTs: number;
  readonly params: Readonly<Record<string, string>>;
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * Строгий верификатор `launch_params` VK Mini App (`§8.1`):
 *  - ручной разбор сырых пар (без `URLSearchParams`) и запрет дублей ключей `vk_*` / `sign`;
 *  - точное RFC 3986 кодирование (включая `! ' ( ) *` и `%20`);
 *  - проверка `vk_app_id === expectedAppId` и окна свежести `vk_ts`;
 *  - `HMAC-SHA256` base64url без padding и `timingSafeEqual`.
 */
export function verifyVkLaunchParams(options: VerifyVkLaunchParamsOptions): VerifiedVkLaunchParams | null {
  if (options.appSecret.length < 1 || !LAUNCH_ID_PATTERN.test(options.expectedAppId)) {
    return null;
  }
  const stripped = options.rawQuery.startsWith('?') ? options.rawQuery.slice(1) : options.rawQuery;
  if (stripped.length === 0 || stripped.length > 8192) {
    return null;
  }

  const seenKeys = new Set<string>();
  const vkPairs: [string, string][] = [];
  const vkParamsObj: Record<string, string> = {};
  let sign: string | undefined;

  for (const segment of stripped.split('&')) {
    if (segment.length === 0) {
      return null;
    }
    const eqIndex = segment.indexOf('=');
    const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
    const rawVal = eqIndex >= 0 ? segment.slice(eqIndex + 1) : '';
    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/gu, '%20'));
      val = decodeURIComponent(rawVal.replace(/\+/gu, '%20'));
    } catch {
      return null;
    }
    if (key.startsWith('vk_')) {
      if (!LAUNCH_VK_KEY_PATTERN.test(key) || seenKeys.has(key)) {
        return null;
      }
      seenKeys.add(key);
    } else if (key === 'sign') {
      if (seenKeys.has(key)) {
        return null;
      }
      seenKeys.add(key);
    }
    if (key === 'sign') {
      sign = val;
    } else if (key.startsWith('vk_')) {
      vkPairs.push([key, val]);
      vkParamsObj[key] = val;
    }
  }

  if (sign === undefined || !SIGN_PATTERN.test(sign)) {
    return null;
  }
  const vkUserId = vkParamsObj['vk_user_id'];
  const vkAppId = vkParamsObj['vk_app_id'];
  const vkTsRaw = vkParamsObj['vk_ts'];
  if (
    vkUserId === undefined || !LAUNCH_ID_PATTERN.test(vkUserId)
    || vkAppId === undefined || !LAUNCH_ID_PATTERN.test(vkAppId)
    || vkAppId !== options.expectedAppId
    || vkTsRaw === undefined || !LAUNCH_TS_PATTERN.test(vkTsRaw)
  ) {
    return null;
  }

  const tsSec = Number(vkTsRaw);
  if (!Number.isSafeInteger(tsSec)) {
    return null;
  }
  const maxAgeSeconds = options.maxAgeSeconds ?? 3600;
  const futureSkewSeconds = options.futureSkewSeconds ?? 60;
  const nowSec = Math.floor(options.now.getTime() / 1000);
  if (
    !Number.isFinite(nowSec)
    || !Number.isFinite(maxAgeSeconds)
    || maxAgeSeconds < 0
    || !Number.isFinite(futureSkewSeconds)
    || futureSkewSeconds < 0
  ) {
    return null;
  }
  if (tsSec > nowSec + futureSkewSeconds || nowSec - tsSec > maxAgeSeconds) {
    return null;
  }

  vkPairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonical = vkPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const expectedSign = createHmac('sha256', options.appSecret)
    .update(canonical, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualUtf8(sign, expectedSign)) {
    return null;
  }

  return {
    vkUserId,
    vkAppId,
    vkTs: tsSec,
    params: Object.freeze(vkParamsObj),
  };
}
