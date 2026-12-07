/**
 * P07-MAX · кодек входящих webhook-событий и унифицированные ключи дедупликации `044`
 * (docs/P07-MAX-CONTRACT.md §3; D55, D60, D106).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  ConnectionSecretMaterial,
  InboundKind,
  InboundRequest,
  PlatformAttachmentRef,
  VerifiedEvent,
} from '../shared/ports.js';
import { MaxJsonError, MaxTimestampError, parseMaxBotTimestampMs, parseMaxJsonLossless } from './max.int64-json.js';
import {
  MAX_PROVIDER,
  MAX_SUPPORTED_UPDATE_TYPES,
  MAX_WEBHOOK_BODY_LIMIT_BYTES,
  type MaxContactAttachment,
  type MaxEnvelopeMetadata,
  type MaxMediaAttachment,
  type MaxUpdate,
  type MaxUpdateType,
} from './max.types.js';
import { MaxProofError, verifyMaxBotContact } from './max.proof.js';

export type MaxCodecRejection =
  | 'SIGNATURE_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'CONNECTION_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED';

export class MaxCodecError extends Error {
  constructor(readonly code: MaxCodecRejection) {
    super(`MAX codec error: ${code}`);
    this.name = 'MaxCodecError';
  }
}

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

function readSingleHeader(
  headers: Readonly<Record<string, string | undefined>>,
  targetName: string,
): string | undefined {
  const lower = targetName.toLowerCase();
  let found: string | undefined;
  let matches = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      matches += 1;
      if (typeof value === 'string' && value.length > 0) {
        found = value;
      } else {
        found = undefined;
      }
    }
  }
  return matches === 1 ? found : undefined;
}

/** Проверка `X-Max-Bot-Api-Secret` по всем активным ревизиям секрета через `timingSafeEqual`. */
export function verifyMaxWebhookSecret(
  headers: Readonly<Record<string, string | undefined>>,
  activeWebhookSecrets: readonly string[],
): void {
  const provided = readSingleHeader(headers, 'x-max-bot-api-secret');
  if (provided === undefined || activeWebhookSecrets.length === 0) {
    throw new MaxCodecError('SIGNATURE_INVALID');
  }
  let matched = false;
  for (const secret of activeWebhookSecrets) {
    if (timingSafeEqualUtf8(provided, secret)) {
      matched = true;
    }
  }
  if (!matched) {
    throw new MaxCodecError('SIGNATURE_INVALID');
  }
}

/**
 * Единая таблица ключей дедупликации для `foundation.channel_inbox` (§3.2):
 *   * `message_created` → `max:msg:${chatId}:${messageId}`
 *   * `message_callback` → `max:cb:${callbackId}`
 *   * `bot_started` / `bot_stopped` / `dialog_removed` / `dialog_cleared` → `max:life:${updateType}:${chatId}:${timestampMs}`
 */
export function maxDedupeKey(input: {
  readonly updateType: MaxUpdateType;
  readonly chatId: string;
  readonly externalEventId: string;
  readonly timestampMs: number;
}): string {
  switch (input.updateType) {
    case 'message_created':
      return `max:msg:${input.chatId}:${input.externalEventId}`;
    case 'message_callback':
      return `max:cb:${input.externalEventId}`;
    case 'bot_started':
    case 'bot_stopped':
    case 'dialog_removed':
    case 'dialog_cleared':
      return `max:life:${input.updateType}:${input.chatId}:${String(input.timestampMs)}`;
  }
}

export function dedupeKeyForMaxEvent(
  event: Pick<VerifiedEvent, 'kind' | 'chatAddress' | 'externalEventId'>,
  meta?: Pick<MaxEnvelopeMetadata, 'updateType' | 'timestampMs'>,
): string {
  if (meta !== undefined) {
    return maxDedupeKey({
      updateType: meta.updateType,
      chatId: event.chatAddress,
      externalEventId: event.externalEventId,
      timestampMs: meta.timestampMs,
    });
  }
  if (event.kind === 'CALLBACK') {
    return `max:cb:${event.externalEventId}`;
  }
  if (event.kind === 'MESSAGE' || event.kind === 'CONTACT') {
    return `max:msg:${event.chatAddress}:${event.externalEventId}`;
  }
  return event.externalEventId;
}

const INT64_DECIMAL_STR = /^(0|-?[1-9][0-9]*)$/u;
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNonEmptyId(value: unknown): string {
  if (typeof value !== 'string' || !INT64_DECIMAL_STR.test(value)) {
    throw new MaxCodecError('SCHEMA_UNSUPPORTED');
  }
  return value;
}

function assertExternalEventId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 160 || !/\S/u.test(value)) {
    throw new MaxCodecError('SCHEMA_UNSUPPORTED');
  }
  return value;
}

function optionalDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') { return null; }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : null;
}

function isContactAttachment(att: unknown): att is MaxContactAttachment {
  return isRecord(att) && att['type'] === 'contact' && isRecord(att['payload']);
}

function isAnyContactAttachment(att: unknown): boolean {
  return isRecord(att) && att['type'] === 'contact';
}

function isDownloadableMediaAttachment(att: unknown): att is MaxMediaAttachment {
  if (!isRecord(att)) {
    return false;
  }
  if ((att['type'] !== 'image' && att['type'] !== 'file') || !isRecord(att['payload'])) {
    return false;
  }
  return typeof att['payload']['url'] === 'string' && att['payload']['url'].length > 0;
}

function toPlatformAttachmentRef(att: MaxMediaAttachment): PlatformAttachmentRef {
  const url = att.payload.url ?? '';
  const rawMime = typeof att.payload.mime_type === 'string'
    ? (att.payload.mime_type.split(';')[0]?.trim().toLowerCase() ?? '')
    : '';
  const declaredMime = rawMime.length > 0
    ? rawMime
    : (att.type === 'image' ? 'image/jpeg' : null);
  const declaredSizeBytes = typeof att.payload.size === 'number' && Number.isSafeInteger(att.payload.size)
    && att.payload.size >= 0
    ? att.payload.size
    : null;
  return {
    fileId: url,
    declaredMime,
    declaredSizeBytes,
  };
}

export interface DecodedMaxWebhook {
  readonly event: VerifiedEvent;
  readonly metadata: MaxEnvelopeMetadata;
}

export function decodeMaxWebhookEnvelope(
  raw: InboundRequest,
  material: ConnectionSecretMaterial,
  receivedAt: string,
): DecodedMaxWebhook {
  if (material.provider !== MAX_PROVIDER || raw.connectionId !== material.connectionId) {
    throw new MaxCodecError('CONNECTION_UNKNOWN');
  }
  if (raw.body.byteLength > MAX_WEBHOOK_BODY_LIMIT_BYTES) {
    throw new MaxCodecError('PAYLOAD_TOO_LARGE');
  }

  let rawText: string;
  try {
    rawText = FATAL_UTF8.decode(raw.body);
  } catch {
    throw new MaxCodecError('SCHEMA_UNSUPPORTED');
  }
  let parsed: unknown;
  try {
    parsed = parseMaxJsonLossless(rawText);
  } catch (error) {
    if (error instanceof MaxJsonError) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    throw error;
  }

  if (!isRecord(parsed)) {
    throw new MaxCodecError('SCHEMA_UNSUPPORTED');
  }

  const updateType = parsed['update_type'];
  if (typeof updateType !== 'string' || !MAX_SUPPORTED_UPDATE_TYPES.includes(updateType as MaxUpdateType)) {
    throw new MaxCodecError('SCHEMA_UNSUPPORTED');
  }
  const typedUpdateType = updateType as MaxUpdateType;

  let timestampMs: number;
  try {
    timestampMs = parseMaxBotTimestampMs(parsed['timestamp']);
  } catch (error) {
    if (error instanceof MaxTimestampError) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    throw error;
  }

  const update = parsed as unknown as MaxUpdate;
  const payloadSha256 = createHash('sha256').update(raw.body).digest('hex');

  if (typedUpdateType === 'message_created') {
    const msg = update.message;
    if (!isRecord(msg) || !isRecord(msg.body)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const mid = assertExternalEventId(msg.body.mid);
    const msgTimestampMs = (() => {
      try { return parseMaxBotTimestampMs(msg.timestamp); } catch { throw new MaxCodecError('SCHEMA_UNSUPPORTED'); }
    })();
    const subject = assertNonEmptyId(msg.sender?.user_id);
    const rawRecipient: unknown = msg.recipient;
    if (rawRecipient !== undefined && rawRecipient !== null && !isRecord(rawRecipient)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const recipientChatId = isRecord(rawRecipient) ? rawRecipient['chat_id'] : undefined;
    const rawChatType = isRecord(rawRecipient) ? rawRecipient['chat_type'] : undefined;
    if (rawChatType !== undefined && rawChatType !== null && typeof rawChatType !== 'string') {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const recipientChatType = typeof rawChatType === 'string' ? rawChatType : undefined;
    const chatAddress = assertNonEmptyId(recipientChatId ?? msg.sender?.user_id);
    if (maxDedupeKey({ updateType: typedUpdateType, chatId: chatAddress, externalEventId: mid, timestampMs }).length > 200) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const isPrivateChat = recipientChatType === undefined || recipientChatType === 'dialog';
    const rawAttachmentsField: unknown = msg.body.attachments;
    if (rawAttachmentsField !== undefined && rawAttachmentsField !== null && !Array.isArray(rawAttachmentsField)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const rawAttachments: readonly unknown[] = Array.isArray(rawAttachmentsField) ? rawAttachmentsField : [];
    for (const att of rawAttachments) {
      if (!isRecord(att)) {
        throw new MaxCodecError('SCHEMA_UNSUPPORTED');
      }
    }
    const allContacts = rawAttachments.filter(isAnyContactAttachment);
    if (allContacts.length > 1) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const onlyContact = allContacts[0];
    if (onlyContact !== undefined && !isContactAttachment(onlyContact)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const contactAttachment = onlyContact !== undefined && isContactAttachment(onlyContact) ? onlyContact : null;
    const mediaRefs = rawAttachments.filter(isDownloadableMediaAttachment).map(toPlatformAttachmentRef);

    let kind: InboundKind = 'MESSAGE';
    let extractedProof = null;
    let proofError: string | null = null;
    if (contactAttachment !== null) {
      kind = 'CONTACT';
      try {
        extractedProof = verifyMaxBotContact({
          accessToken: material.accessToken ?? '',
          subject,
          chatType: recipientChatType,
          messageTimestampMs: msgTimestampMs,
          contact: contactAttachment.payload,
        });
      } catch (error) {
        if (error instanceof MaxProofError) {
          proofError = error.code;
        } else {
          throw error;
        }
      }
    }

    const textBody = typeof msg.body.text === 'string' && msg.body.text.length > 0 ? msg.body.text : null;

    return {
      event: {
        provider: MAX_PROVIDER,
        connectionId: material.connectionId,
        environment: material.environment,
        subject,
        chatAddress,
        externalEventId: msg.body.mid,
        kind,
        receivedAt,
        payloadSha256,
        proof: extractedProof,
        textBody,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: mediaRefs,
      },
      metadata: {
        updateType: typedUpdateType,
        timestampMs,
        startPayload: null,
        displayName: optionalDisplayName(msg.sender?.name),
        isPrivateChat,
        rawContact: contactAttachment?.payload ?? null,
        messageTimestampMs: msgTimestampMs,
        extractedProof,
        proofError,
      },
    };
  }

  if (typedUpdateType === 'message_callback') {
    const cb = update.callback;
    if (!isRecord(cb) || !isRecord(cb.user)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const callbackId = assertExternalEventId(cb.callback_id);
    const rawCbTimestamp: unknown = cb.timestamp;
    if (rawCbTimestamp !== undefined && rawCbTimestamp !== null) {
      try { parseMaxBotTimestampMs(rawCbTimestamp); } catch { throw new MaxCodecError('SCHEMA_UNSUPPORTED'); }
    }
    const rawMsg: unknown = update.message;
    if (rawMsg !== undefined && rawMsg !== null && !isRecord(rawMsg)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const rawCbRecipient: unknown = isRecord(rawMsg) ? rawMsg['recipient'] : undefined;
    if (rawCbRecipient !== undefined && rawCbRecipient !== null && !isRecord(rawCbRecipient)) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const rawCbChatType: unknown = isRecord(rawCbRecipient) ? rawCbRecipient['chat_type'] : undefined;
    if (rawCbChatType !== undefined && rawCbChatType !== null && typeof rawCbChatType !== 'string') {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const cbRecipientChatId = isRecord(rawCbRecipient) ? rawCbRecipient['chat_id'] : undefined;
    const subject = assertNonEmptyId(cb.user.user_id);
    const chatAddress = assertNonEmptyId(cbRecipientChatId ?? update.chat_id ?? subject);
    if (maxDedupeKey({ updateType: typedUpdateType, chatId: chatAddress, externalEventId: callbackId, timestampMs }).length > 200) {
      throw new MaxCodecError('SCHEMA_UNSUPPORTED');
    }
    const callbackData = typeof cb.payload === 'string' && cb.payload.length > 0 ? cb.payload : null;
    const callbackChatType = typeof rawCbChatType === 'string' ? rawCbChatType : undefined;
    const isPrivateChat = callbackChatType === undefined || callbackChatType === 'dialog';
    return {
      event: {
        provider: MAX_PROVIDER,
        connectionId: material.connectionId,
        environment: material.environment,
        subject,
        chatAddress,
        externalEventId: callbackId,
        kind: 'CALLBACK',
        receivedAt,
        payloadSha256,
        proof: null,
        textBody: null,
        actionToken: callbackId,
        callbackData,
        permissionChange: null,
        attachments: [],
      },
      metadata: {
        updateType: typedUpdateType,
        timestampMs,
        startPayload: null,
        displayName: optionalDisplayName(cb.user.name),
        isPrivateChat,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    };
  }

  // Lifecycle / Permission updates: bot_started, bot_stopped, dialog_removed, dialog_cleared
  const subject = assertNonEmptyId(update.user?.user_id ?? update.user_id);
  const chatAddress = assertNonEmptyId(update.chat_id ?? subject);
  const externalEventId = maxDedupeKey({
    updateType: typedUpdateType,
    chatId: chatAddress,
    externalEventId: '',
    timestampMs,
  });
  const kind: InboundKind = (typedUpdateType === 'bot_stopped' || typedUpdateType === 'dialog_removed')
    ? 'PERMISSION'
    : 'LIFECYCLE';
  const permissionChange = typedUpdateType === 'bot_started'
    ? 'ALLOWED'
    : (typedUpdateType === 'bot_stopped' || typedUpdateType === 'dialog_removed')
      ? 'DENIED'
      : null;
  const startPayload = typedUpdateType === 'bot_started' && typeof update.payload === 'string' && update.payload.length > 0
    ? update.payload
    : null;

  return {
    event: {
      provider: MAX_PROVIDER,
      connectionId: material.connectionId,
      environment: material.environment,
      subject,
      chatAddress,
      externalEventId,
      kind,
      receivedAt,
      payloadSha256,
      proof: null,
      textBody: null,
      actionToken: null,
      callbackData: null,
      permissionChange,
      attachments: [],
    },
    metadata: {
      updateType: typedUpdateType,
      timestampMs,
      startPayload,
      displayName: optionalDisplayName(update.user?.name),
      isPrivateChat: true,
      rawContact: null,
      messageTimestampMs: null,
      extractedProof: null,
      proofError: null,
    },
  };
}
