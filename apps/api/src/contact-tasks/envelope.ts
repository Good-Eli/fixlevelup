/**
 * P07-05b · AEAD envelopes for request messages, general inquiries, and inquiry replies
 * (docs/P07-05-CONTRACT.md §5.1, §5.2, §5.5).
 *
 * Each payload is sealed with a fresh 32-byte random DEK under AES-256-GCM (12-byte
 * nonce, 16-byte tag), and the DEK is wrapped under `PAYLOAD_KEK` from `KeyringConfig`
 * in a distinct wrap AAD domain. Plaintext and DEK buffers are zeroed in `finally`.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { EnvelopeDecryptorPort } from '../notifications/ports.js';
import { KeyringError, activeKey, keyById } from '../requests/crypto/keyring.js';
import type { KeyringConfig, VersionedKey } from '../requests/crypto/keyring.js';

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_PLAINTEXT_BYTES = 60_000;
const MAX_AAD_CHARS = 128;
const MAX_ENV_CHARS = 24;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export type ContactEnvelopeErrorCode = 'TAMPERED' | 'MISSING_KEY' | 'UNKNOWN_KEY' | 'MALFORMED' | 'DOMAIN_MISMATCH';

export class ContactEnvelopeError extends Error {
  constructor(readonly code: ContactEnvelopeErrorCode) {
    super(`Contact envelope error: ${code}`);
    this.name = 'ContactEnvelopeError';
  }
}

export interface SealedContactPayload {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
}

export interface MessagePayloadRef {
  readonly environment: string;
  readonly requestId: string;
  readonly messageId: string;
}

export interface InquiryPayloadRef {
  readonly environment: string;
  readonly taskId: string;
}

export interface InquiryReplyRef {
  readonly environment: string;
  readonly taskId: string;
  readonly replyId: string;
}

function assertEnvironment(environment: string): string {
  if (
    typeof environment !== 'string'
    || environment.length < 1
    || environment.length > MAX_ENV_CHARS
    || environment.includes('/')
  ) {
    throw new ContactEnvelopeError('MALFORMED');
  }
  return environment;
}

function assertUuid(value: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ContactEnvelopeError('MALFORMED');
  }
  return value;
}

function assertAadLength(aad: string): string {
  if (aad.length < 1 || aad.length > MAX_AAD_CHARS) {
    throw new ContactEnvelopeError('MALFORMED');
  }
  return aad;
}

function messageAad(ref: MessagePayloadRef): string {
  const env = assertEnvironment(ref.environment);
  const requestId = assertUuid(ref.requestId);
  const messageId = assertUuid(ref.messageId);
  return assertAadLength(`p07/msg/v1/${env}/${requestId}/${messageId}`);
}

function messageWrapAad(ref: MessagePayloadRef, keyId: string): string {
  return `p07/msg-wrap/v1/${assertEnvironment(ref.environment)}/${assertUuid(ref.requestId)}/${assertUuid(ref.messageId)}/${keyId}`;
}

function inquiryAad(ref: InquiryPayloadRef): string {
  const env = assertEnvironment(ref.environment);
  const taskId = assertUuid(ref.taskId);
  return assertAadLength(`p07/inq/v1/${env}/${taskId}`);
}

function inquiryWrapAad(ref: InquiryPayloadRef, keyId: string): string {
  return `p07/inq-wrap/v1/${assertEnvironment(ref.environment)}/${assertUuid(ref.taskId)}/${keyId}`;
}

function replyAad(ref: InquiryReplyRef): string {
  const env = assertEnvironment(ref.environment);
  const taskId = assertUuid(ref.taskId);
  const replyId = assertUuid(ref.replyId);
  return assertAadLength(`p07/rep/v1/${env}/${taskId}/${replyId}`);
}

function replyWrapAad(ref: InquiryReplyRef, keyId: string): string {
  return `p07/rep-wrap/v1/${assertEnvironment(ref.environment)}/${assertUuid(ref.taskId)}/${assertUuid(ref.replyId)}/${keyId}`;
}

function encryptAead(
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

function decryptAead(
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
    throw new ContactEnvelopeError('TAMPERED');
  }
}

function resolveKekById(ring: KeyringConfig, keyId: string): VersionedKey {
  try {
    return keyById(ring, 'PAYLOAD_KEK', keyId);
  } catch (error) {
    if (error instanceof KeyringError) {
      throw new ContactEnvelopeError(error.code === 'MISSING_KEY' ? 'MISSING_KEY' : 'UNKNOWN_KEY');
    }
    throw error;
  }
}

function sealText(
  ring: KeyringConfig,
  text: string,
  aadContext: string,
  wrapAadForKey: (keyId: string) => string,
): SealedContactPayload {
  if (typeof text !== 'string') {
    throw new ContactEnvelopeError('MALFORMED');
  }
  const plaintext = Buffer.from(text, 'utf8');
  if (plaintext.length < 1 || plaintext.length > MAX_PLAINTEXT_BYTES) {
    plaintext.fill(0);
    throw new ContactEnvelopeError('MALFORMED');
  }
  const key = activeKey(ring, 'PAYLOAD_KEK');
  const dek = randomBytes(DEK_BYTES);
  try {
    const wrapNonce = randomBytes(NONCE_BYTES);
    const wrapped = encryptAead(key.material, wrapNonce, dek, wrapAadForKey(key.keyId));
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = encryptAead(dek, nonce, plaintext, aadContext);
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
    plaintext.fill(0);
  }
}

function openText(
  ring: KeyringConfig,
  sealed: SealedContactPayload,
  expectedAad: string,
  wrapAadForKey: (keyId: string) => string,
): string {
  if (sealed.aadContext !== expectedAad) {
    throw new ContactEnvelopeError('DOMAIN_MISMATCH');
  }
  if (
    !Buffer.isBuffer(sealed.nonce)
    || !Buffer.isBuffer(sealed.ciphertext)
    || !Buffer.isBuffer(sealed.authTag)
    || !Buffer.isBuffer(sealed.wrappedDek)
    || sealed.nonce.length !== NONCE_BYTES
    || sealed.authTag.length !== AUTH_TAG_BYTES
    || sealed.ciphertext.length < 1
    || sealed.ciphertext.length > MAX_PLAINTEXT_BYTES
    || sealed.wrappedDek.length !== NONCE_BYTES + DEK_BYTES + AUTH_TAG_BYTES
  ) {
    throw new ContactEnvelopeError('MALFORMED');
  }

  const key = resolveKekById(ring, sealed.keyId);
  const wrapped = sealed.wrappedDek;
  const dek = decryptAead(
    key.material,
    wrapped.subarray(0, NONCE_BYTES),
    wrapped.subarray(NONCE_BYTES, NONCE_BYTES + DEK_BYTES),
    wrapped.subarray(NONCE_BYTES + DEK_BYTES),
    wrapAadForKey(key.keyId),
  );
  try {
    const plaintext = decryptAead(dek, sealed.nonce, sealed.ciphertext, sealed.authTag, expectedAad);
    try {
      return UTF8_DECODER.decode(plaintext);
    } catch {
      throw new ContactEnvelopeError('MALFORMED');
    } finally {
      plaintext.fill(0);
    }
  } finally {
    dek.fill(0);
  }
}

/** Seals a request message payload under `p07/msg/v1/${environment}/${requestId}/${messageId}`. */
export function sealMessagePayload(
  ring: KeyringConfig,
  ref: MessagePayloadRef,
  text: string,
): SealedContactPayload {
  return sealText(ring, text, messageAad(ref), (keyId) => messageWrapAad(ref, keyId));
}

/** Opens a sealed request message payload, failing closed on domain or key mismatch. */
export function openMessagePayload(
  ring: KeyringConfig,
  ref: MessagePayloadRef,
  sealed: SealedContactPayload,
): string {
  return openText(ring, sealed, messageAad(ref), (keyId) => messageWrapAad(ref, keyId));
}

/** Seals a general inquiry payload under `p07/inq/v1/${environment}/${taskId}`. */
export function sealInquiryPayload(
  ring: KeyringConfig,
  ref: InquiryPayloadRef,
  text: string,
): SealedContactPayload {
  return sealText(ring, text, inquiryAad(ref), (keyId) => inquiryWrapAad(ref, keyId));
}

/** Opens a sealed general inquiry payload, failing closed on domain or key mismatch. */
export function openInquiryPayload(
  ring: KeyringConfig,
  ref: InquiryPayloadRef,
  sealed: SealedContactPayload,
): string {
  return openText(ring, sealed, inquiryAad(ref), (keyId) => inquiryWrapAad(ref, keyId));
}

/** Seals an inquiry reply payload under `p07/rep/v1/${environment}/${taskId}/${replyId}`. */
export function sealInquiryReply(
  ring: KeyringConfig,
  ref: InquiryReplyRef,
  text: string,
): SealedContactPayload {
  return sealText(ring, text, replyAad(ref), (keyId) => replyWrapAad(ref, keyId));
}

/** Opens a sealed inquiry reply payload, failing closed on domain or key mismatch. */
export function openInquiryReply(
  ring: KeyringConfig,
  ref: InquiryReplyRef,
  sealed: SealedContactPayload,
): string {
  return openText(ring, sealed, replyAad(ref), (keyId) => replyWrapAad(ref, keyId));
}

/**
 * Creates the `EnvelopeDecryptorPort` used by the P07-05 notification worker to
 * decrypt `STAFF_MESSAGE` and `INQUIRY_REPLY` bodies.
 */
export function createPayloadDecryptor(ring: KeyringConfig, environment: string): EnvelopeDecryptorPort {
  const env = assertEnvironment(environment);

  return {
    decryptMessagePayload(row) {
      const requestId = assertUuid(row.expectedRequestId);
      return openMessagePayload(ring, { environment: env, requestId, messageId: row.messageId }, row);
    },
    decryptInquiryReply(row) {
      return openInquiryReply(
        ring,
        { environment: env, taskId: row.callbackRequestId, replyId: row.id },
        row,
      );
    },
  };
}
