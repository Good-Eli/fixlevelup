/**
 * P07-ADAPTER-CORE · выделенный inline-AEAD домен для `channel_inbox` и
 * `channel_intake_builder_states` (docs/P07-ADAPTER-CONTRACT.md §2.5, §2.7).
 *
 * Штатный `sealManagedPayload` не подходит: он требует `PayloadKeySlots`
 * (UUID-привязку к ячейкам заявок) и `MIN_PLAINTEXT_BYTES = 16`, а канальные
 * полезные нагрузки — это короткий E.164, короткий текст и канонический JSON
 * любого размера ≥ 1 байта. Поэтому здесь свой, САМОДОСТАТОЧНЫЙ конверт:
 *
 *   * AES-256-GCM со случайным 32-байтным DEK;
 *   * DEK обёрнут под `PAYLOAD_KEK` из общего `KeyringConfig` (12B nonce,
 *     16B tag), обёртка живёт в отдельном домене `p07/channel-wrap/v1`;
 *   * AAD доменно-разделён доменами `ChannelInlineAadDomain` + контекст;
 *   * ограничения — только те, что диктует схема `044`
 *     (`wrapped_dek` 32..128 B, `nonce` = 12 B, `auth_tag` = 16 B,
 *     `ciphertext` 1..65536 B, `aad_context` 8..128 символов без пробелов).
 *
 * Зависимости от `PayloadKeySlots` нет. Ни ключи, ни DEK, ни plaintext никогда
 * не попадают в текст ошибки.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { KeyringError, activeKey, keyById } from '../../requests/crypto/keyring.js';
import type { KeyringConfig, VersionedKey } from '../../requests/crypto/keyring.js';

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const WRAPPED_DEK_BYTES = NONCE_BYTES + DEK_BYTES + AUTH_TAG_BYTES;
/** Схема `044`: `octet_length(ciphertext) BETWEEN 1 AND 65536`. */
const MAX_CIPHERTEXT_BYTES = 65_536;
/** Схема `044`: `length(aad_context) BETWEEN 8 AND 128`. */
const MIN_AAD_CHARS = 8;
const MAX_AAD_CHARS = 128;
/** Максимум самого контекста, чтобы AAD вместе с доменом уложился в 128 символов. */
const MAX_CONTEXT_CHARS = 96;

/** Домены AAD: полезные нагрузки разных таблиц не могут быть подменены друг другом. */
export type ChannelInlineAadDomain =
  | 'p07/channel-inbox/proof/v1'
  | 'p07/channel-inbox/text/v1'
  | 'p07/channel-builder/v1';

export const CHANNEL_INLINE_AAD_DOMAINS: readonly ChannelInlineAadDomain[] = Object.freeze([
  'p07/channel-inbox/proof/v1',
  'p07/channel-inbox/text/v1',
  'p07/channel-builder/v1',
]);

/** Домен обёртки DEK; отличается от любого payload-домена. */
const WRAP_DOMAIN = 'p07/channel-wrap/v1';

export type ChannelInlineCipherErrorCode =
  | 'MALFORMED'
  | 'TAMPERED'
  | 'MISSING_KEY'
  | 'UNKNOWN_KEY'
  | 'DOMAIN_MISMATCH';

export class ChannelInlineCipherError extends Error {
  constructor(readonly code: ChannelInlineCipherErrorCode) {
    // Никакого plaintext/ключа/контекста в сообщении: только код.
    super(`Channel inline cipher error: ${code}`);
    this.name = 'ChannelInlineCipherError';
  }
}

/** Конверт, колонки которого ровно совпадают с DDL `044`. */
export interface ChannelInlineEnvelope {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
}

/** Порт шифрования канальных полезных нагрузок (инъекция в адаптеры и мастер `А2`). */
export interface ChannelInlineCipher {
  seal(domain: ChannelInlineAadDomain, context: string, plaintext: Buffer): ChannelInlineEnvelope;
  open(domain: ChannelInlineAadDomain, context: string, envelope: ChannelInlineEnvelope): Buffer;
  /** Канонический JSON ≥ 1 байта (без порога 16 байт). */
  sealJson(domain: ChannelInlineAadDomain, context: string, value: unknown): ChannelInlineEnvelope;
  /** Возвращает `unknown`: вызывающий обязан декодировать строгим декодером. */
  openJson(domain: ChannelInlineAadDomain, context: string, envelope: ChannelInlineEnvelope): unknown;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/u;

/** Неоднозначное кодирование компонента AAD: длина в байтах + значение. */
function component(value: string): string {
  return `${String(Buffer.byteLength(value, 'utf8'))}:${value}`;
}

function assertDomain(domain: ChannelInlineAadDomain): ChannelInlineAadDomain {
  const value: string = domain;
  if (!CHANNEL_INLINE_AAD_DOMAINS.includes(value as ChannelInlineAadDomain)) {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  return domain;
}

function assertContext(context: string): string {
  if (typeof context !== 'string' || context.length < 1 || context.length > MAX_CONTEXT_CHARS
    || /\s/u.test(context)) {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  return context;
}

function payloadAad(domain: ChannelInlineAadDomain, context: string): string {
  const aad = `${assertDomain(domain)}/${component(assertContext(context))}`;
  if (aad.length < MIN_AAD_CHARS || aad.length > MAX_AAD_CHARS) {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  return aad;
}

function wrapAad(domain: ChannelInlineAadDomain, context: string, keyId: string): string {
  if (!KEY_ID_PATTERN.test(keyId)) { throw new ChannelInlineCipherError('MALFORMED'); }
  return `${WRAP_DOMAIN}/${assertDomain(domain)}/${component(assertContext(context))}/${component(keyId)}`;
}

function aeadEncrypt(
  key: Buffer,
  nonce: Buffer,
  plaintext: Buffer,
  aad: string,
): { ciphertext: Buffer; authTag: Buffer } {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, authTag: cipher.getAuthTag() };
}

function aeadDecrypt(
  key: Buffer,
  nonce: Buffer,
  ciphertext: Buffer,
  authTag: Buffer,
  aad: string,
): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(authTag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // GCM аутентифицирует всё до выдачи plaintext: сюда попадает только
    // подмена/чужой домен, но не частичная утечка.
    throw new ChannelInlineCipherError('TAMPERED');
  }
}

function assertPlaintext(plaintext: Buffer): Buffer {
  if (!Buffer.isBuffer(plaintext) || plaintext.length < 1 || plaintext.length > MAX_CIPHERTEXT_BYTES) {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  return plaintext;
}

function assertEnvelope(envelope: ChannelInlineEnvelope): ChannelInlineEnvelope {
  if (!Buffer.isBuffer(envelope.wrappedDek) || envelope.wrappedDek.length !== WRAPPED_DEK_BYTES
    || !Buffer.isBuffer(envelope.nonce) || envelope.nonce.length !== NONCE_BYTES
    || !Buffer.isBuffer(envelope.authTag) || envelope.authTag.length !== AUTH_TAG_BYTES
    || !Buffer.isBuffer(envelope.ciphertext) || envelope.ciphertext.length < 1
    || envelope.ciphertext.length > MAX_CIPHERTEXT_BYTES
    || typeof envelope.keyId !== 'string' || !KEY_ID_PATTERN.test(envelope.keyId)
    || typeof envelope.aadContext !== 'string') {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  return envelope;
}

/** Запечатать полезную нагрузку под активным `PAYLOAD_KEK`. */
export function sealChannelInlinePayload(input: {
  readonly ring: KeyringConfig;
  readonly domain: ChannelInlineAadDomain;
  readonly context: string;
  readonly plaintext: Buffer;
}): ChannelInlineEnvelope {
  const aadContext = payloadAad(input.domain, input.context);
  const plaintext = assertPlaintext(input.plaintext);
  let key: VersionedKey;
  try {
    key = activeKey(input.ring, 'PAYLOAD_KEK');
  } catch (error) {
    if (error instanceof KeyringError) { throw new ChannelInlineCipherError('MISSING_KEY'); }
    throw error;
  }
  const dek = randomBytes(DEK_BYTES);
  try {
    const wrapNonce = randomBytes(NONCE_BYTES);
    const wrapped = aeadEncrypt(key.material, wrapNonce, dek,
      wrapAad(input.domain, input.context, key.keyId));
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = aeadEncrypt(dek, nonce, plaintext, aadContext);
    return {
      keyId: key.keyId,
      wrappedDek: Buffer.concat([wrapNonce, wrapped.ciphertext, wrapped.authTag]),
      nonce,
      ciphertext: sealed.ciphertext,
      authTag: sealed.authTag,
      aadContext,
    };
  } finally {
    dek.fill(0);
  }
}

/**
 * Открыть полезную нагрузку. Историческая строка разрешается по сохранённому
 * `keyId`; отсутствующий ключ отказывает (`MISSING_KEY`/`UNKNOWN_KEY`) и
 * никогда не подменяется активным.
 */
export function openChannelInlinePayload(input: {
  readonly ring: KeyringConfig;
  readonly domain: ChannelInlineAadDomain;
  readonly context: string;
  readonly envelope: ChannelInlineEnvelope;
}): Buffer {
  const expectedAad = payloadAad(input.domain, input.context);
  const envelope = assertEnvelope(input.envelope);
  if (envelope.aadContext !== expectedAad) { throw new ChannelInlineCipherError('DOMAIN_MISMATCH'); }
  let key: VersionedKey;
  try {
    key = keyById(input.ring, 'PAYLOAD_KEK', envelope.keyId);
  } catch (error) {
    if (error instanceof KeyringError) {
      throw new ChannelInlineCipherError(error.code === 'MISSING_KEY' ? 'MISSING_KEY' : 'UNKNOWN_KEY');
    }
    throw error;
  }
  const wrapped = envelope.wrappedDek;
  const dek = aeadDecrypt(
    key.material,
    wrapped.subarray(0, NONCE_BYTES),
    wrapped.subarray(NONCE_BYTES, NONCE_BYTES + DEK_BYTES),
    wrapped.subarray(NONCE_BYTES + DEK_BYTES),
    wrapAad(input.domain, input.context, key.keyId),
  );
  try {
    return aeadDecrypt(dek, envelope.nonce, envelope.ciphertext, envelope.authTag, expectedAad);
  } finally {
    dek.fill(0);
  }
}

/** Канонический JSON-буфер полезной нагрузки. */
export function channelInlineJsonBuffer(value: unknown): Buffer {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new ChannelInlineCipherError('MALFORMED');
  }
  if (typeof text !== 'string' || text.length < 1) { throw new ChannelInlineCipherError('MALFORMED'); }
  return Buffer.from(text, 'utf8');
}

/** Строгий разбор JSON из расшифрованного буфера (буфер затирается). */
export function parseChannelInlineJson(plaintext: Buffer): unknown {
  try {
    return JSON.parse(plaintext.toString('utf8')) as unknown;
  } catch {
    throw new ChannelInlineCipherError('MALFORMED');
  } finally {
    plaintext.fill(0);
  }
}

/** Готовый порт поверх конкретного keyring (без `PayloadKeySlots`). */
export function createChannelInlineCipher(ring: KeyringConfig): ChannelInlineCipher {
  return {
    seal(domain, context, plaintext) {
      return sealChannelInlinePayload({ ring, domain, context, plaintext });
    },
    open(domain, context, envelope) {
      return openChannelInlinePayload({ ring, domain, context, envelope });
    },
    sealJson(domain, context, value) {
      const plaintext = channelInlineJsonBuffer(value);
      try {
        return sealChannelInlinePayload({ ring, domain, context, plaintext });
      } finally {
        plaintext.fill(0);
      }
    },
    openJson(domain, context, envelope) {
      return parseChannelInlineJson(openChannelInlinePayload({ ring, domain, context, envelope }));
    },
  };
}
