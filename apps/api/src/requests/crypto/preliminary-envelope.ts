/**
 * P07-03b · the self-call code and the preliminary draft envelope
 * (docs/P07-03-CONTRACT.md §3, O7).
 *
 * Two things live here and they are deliberately different:
 *
 *   1. **The code.** A short, human-readable code the customer reads to a manager on
 *      the phone. It is guessable by construction, so only its keyed digest is stored
 *      — under the SEPARATE `PRELIMINARY_CODE_HMAC` purpose, never the command
 *      fingerprint purpose. The code carries no information: the city, the draft and
 *      the window are all server-side facts keyed by the digest.
 *
 *   2. **The draft envelope.** The preliminary intake is encrypted with its own
 *      AAD domain (`p05/preliminary/v1`) and its own key wrap, because the managed
 *      `PayloadCipher` requires a `requestId` a draft does not have and its
 *      `PAYLOAD_KINDS` set is closed. There is no managed key slot for a draft, so
 *      nothing promises to delete an immutable slot: the wrapper lives in the row
 *      that the purge procedure deletes.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { activeKey, keyById } from './keyring.js';
import type { KeyringConfig, VersionedKey } from './keyring.js';

/* -------------------------------------------------------------------------- */
/* The code                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * D11: ONE uniform random letter and THREE digits.
 *
 * The alphabet omits I and O to avoid ambiguity when the code is read aloud. The
 * attempt quotas in §3 protect the resulting space of 24,000 codes.
 */
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const CODE_SUFFIX_SPACE = 1000;

export interface IssuedCode {
  readonly code: string;
  readonly keyId: string;
  readonly digest: Buffer;
}

/**
 * Mint one code and its keyed digest.
 *
 * The digest is computed over the NORMALIZED code (uppercase, separators removed), so
 * a customer who reads "a-1 2 3" and a customer who types "A123" present the same
 * value. The plaintext code exists only in this return value.
 */
export function issuePreliminaryCode(ring: KeyringConfig): IssuedCode {
  const key = activeKey(ring, 'PRELIMINARY_CODE_HMAC');
  const letter = CODE_LETTERS[randomInt(CODE_LETTERS.length)];
  if (letter === undefined) { throw new PreliminaryEnvelopeError('MALFORMED'); }
  const roll = randomInt(CODE_SUFFIX_SPACE);
  const digits = String(roll).padStart(3, '0');
  const code = `${letter}${digits}`;
  return { code, keyId: key.keyId, digest: codeDigest(key.material, code) };
}

function codeDigest(material: Buffer, code: string): Buffer {
  return createHmac('sha256', material).update(Buffer.from(`p07/preliminary/code/v1:${normalizeCode(code)}`, 'utf8'))
    .digest();
}

/**
 * The canonical form of a presented code: uppercase, no separators.
 *
 * A value that is not exactly one accepted letter followed by three digits is
 * malformed, and a malformed code is NOT an unknown code: the caller refuses it before
 * touching the database, so a wrong-shape guess costs no quota and reveals nothing.
 */
export function normalizeCode(value: string): string {
  return value.toUpperCase().replace(/[\s-]/gu, '');
}

export function isWellFormedCode(value: string): boolean {
  const normalized = normalizeCode(value);
  if (normalized.length !== 1 + 3) { return false; }
  const [letter] = normalized;
  if (letter === undefined || !CODE_LETTERS.includes(letter)) { return false; }
  for (const digit of normalized.slice(1)) {
    if (!'0123456789'.includes(digit)) { return false; }
  }
  return true;
}

/** The digest of a presented code under the key that stored the row. */
export function codeDigestFor(ring: KeyringConfig, keyId: string, value: string): Buffer | undefined {
  try { return codeDigest(keyById(ring, 'PRELIMINARY_CODE_HMAC', keyId).material, value); }
  catch { return undefined; }
}

/** Constant-time comparison of a presented code against a stored digest. */
export function codeMatches(ring: KeyringConfig, stored: { readonly code_key_id: string;
  readonly code_hash: Buffer }, presented: string): boolean {
  if (!isWellFormedCode(presented)) { return false; }
  const expected = codeDigestFor(ring, stored.code_key_id, presented);
  if (expected === undefined) { return false; }
  return expected.length === stored.code_hash.length && timingSafeEqual(expected, stored.code_hash);
}

/* -------------------------------------------------------------------------- */
/* The draft envelope                                                          */
/* -------------------------------------------------------------------------- */

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_PLAINTEXT_BYTES = 60000;

/** The AAD domain of this envelope; deliberately NOT `p05/payload/v1`. */
export const PRELIMINARY_AAD_DOMAIN = 'p05/preliminary/v1';
const PRELIMINARY_WRAP_DOMAIN = 'p05/preliminary-wrap/v1';
export const PRELIMINARY_SCHEMA = 'foundation';
export const PRELIMINARY_KIND = 'PRELIMINARY';
/** The format version of the envelope itself, persisted on the row. */
export const PRELIMINARY_FORMAT_VERSION = 1;

export interface PreliminaryEnvelopePort {
  seal(ring: KeyringConfig, ref: PreliminaryEnvelopeRef, draft: PreliminaryDraft): SealedPreliminary;
  open(ring: KeyringConfig, ref: PreliminaryEnvelopeRef, sealed: SealedPreliminary): PreliminaryDraft;
}

export type PreliminaryEnvelopeErrorCode = 'TAMPERED' | 'MISSING_KEY' | 'UNKNOWN_KEY' | 'MALFORMED'
  | 'DOMAIN_MISMATCH';

export class PreliminaryEnvelopeError extends Error {
  constructor(readonly code: PreliminaryEnvelopeErrorCode) {
    super(`Preliminary envelope error: ${code}`);
    this.name = 'PreliminaryEnvelopeError';
  }
}

/**
 * The draft as it is sealed.
 *
 * It is the P05 draft WITHOUT the name and the phone: the contract keeps those out of
 * a preliminary on purpose (§3), so a leaked draft cannot become a contact record.
 */
export interface PreliminaryDraft {
  readonly appliance: unknown;
  readonly fault: unknown;
  readonly address: unknown;
  readonly preferredWindows: readonly unknown[];
  readonly noCall: boolean;
  readonly consent: { readonly documentVersionId: string; readonly evidenceId: string };
}

export interface SealedPreliminary {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
  readonly formatVersion: number;
}

export interface PreliminaryEnvelopeRef {
  readonly preliminaryId: string;
  readonly cityId: string;
  readonly environment: string;
  readonly schema?: string;
  readonly kind?: string;
}

function component(value: string): string {
  return `${String(Buffer.byteLength(value, 'utf8'))}:${value}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function aadOf(ref: PreliminaryEnvelopeRef): string {
  const schema = ref.schema ?? PRELIMINARY_SCHEMA;
  const kind = ref.kind ?? PRELIMINARY_KIND;
  if (!UUID.test(ref.preliminaryId) || !UUID.test(ref.cityId)
    || schema !== PRELIMINARY_SCHEMA || kind !== PRELIMINARY_KIND
    || ref.environment.length < 1 || ref.environment.length > 24) {
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  return [PRELIMINARY_AAD_DOMAIN, component(ref.environment), component(schema), component(kind),
    component(ref.preliminaryId), component(ref.cityId),
    component(String(PRELIMINARY_FORMAT_VERSION))].join('/');
}

function wrapAadOf(ref: PreliminaryEnvelopeRef, keyId: string): string {
  const schema = ref.schema ?? PRELIMINARY_SCHEMA;
  const kind = ref.kind ?? PRELIMINARY_KIND;
  return [PRELIMINARY_WRAP_DOMAIN, component(ref.environment), component(schema), component(kind),
    component(ref.preliminaryId), component(ref.cityId),
    component(String(PRELIMINARY_FORMAT_VERSION)), component(keyId)].join('/');
}

function encrypt(key: Buffer, nonce: Buffer, plaintext: Buffer, aad: string): { ciphertext: Buffer;
  authTag: Buffer } {
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, authTag: cipher.getAuthTag() };
}

function decrypt(key: Buffer, nonce: Buffer, ciphertext: Buffer, authTag: Buffer, aad: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(authTag);
  try { return Buffer.concat([decipher.update(ciphertext), decipher.final()]); }
  catch { throw new PreliminaryEnvelopeError('TAMPERED'); }
}

/** Seal one draft under the active KEK. The plaintext buffer is wiped before returning. */
export function sealPreliminaryDraft(ring: KeyringConfig, ref: PreliminaryEnvelopeRef,
  draft: PreliminaryDraft): SealedPreliminary {
  const aadContext = aadOf(ref);
  const plaintext = Buffer.from(JSON.stringify(draft), 'utf8');
  if (plaintext.length < AUTH_TAG_BYTES || plaintext.length > MAX_PLAINTEXT_BYTES) {
    plaintext.fill(0);
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  const key: VersionedKey = activeKey(ring, 'PAYLOAD_KEK');
  const dek = randomBytes(DEK_BYTES);
  try {
    const wrapNonce = randomBytes(NONCE_BYTES);
    const wrapped = encrypt(key.material, wrapNonce, dek, wrapAadOf(ref, key.keyId));
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = encrypt(dek, nonce, plaintext, aadContext);
    return { keyId: key.keyId, wrappedDek: Buffer.concat([wrapNonce, wrapped.ciphertext, wrapped.authTag]),
      nonce, ciphertext: sealed.ciphertext, authTag: sealed.authTag, aadContext,
      formatVersion: PRELIMINARY_FORMAT_VERSION };
  } finally { dek.fill(0); plaintext.fill(0); }
}

/** Open a stored draft. A rotated or unknown key refuses; it never falls back. */
export function openPreliminaryDraft(ring: KeyringConfig, ref: PreliminaryEnvelopeRef,
  sealed: SealedPreliminary): PreliminaryDraft {
  if (sealed.formatVersion !== PRELIMINARY_FORMAT_VERSION) { throw new PreliminaryEnvelopeError('MALFORMED'); }
  const expected = aadOf(ref);
  if (sealed.aadContext !== expected) { throw new PreliminaryEnvelopeError('DOMAIN_MISMATCH'); }
  if (sealed.nonce.length !== NONCE_BYTES || sealed.authTag.length !== AUTH_TAG_BYTES
    || sealed.wrappedDek.length !== NONCE_BYTES + DEK_BYTES + AUTH_TAG_BYTES) {
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  let key: VersionedKey;
  try { key = keyById(ring, 'PAYLOAD_KEK', sealed.keyId); }
  catch (error) {
    if (error instanceof Error && error.name === 'KeyringError') {
      throw new PreliminaryEnvelopeError((error as { code?: string }).code === 'MISSING_KEY'
        ? 'MISSING_KEY' : 'UNKNOWN_KEY');
    }
    throw error;
  }
  const wrapped = sealed.wrappedDek;
  const dek = decrypt(key.material, wrapped.subarray(0, NONCE_BYTES),
    wrapped.subarray(NONCE_BYTES, NONCE_BYTES + DEK_BYTES),
    wrapped.subarray(NONCE_BYTES + DEK_BYTES), wrapAadOf(ref, key.keyId));
  try {
    const plaintext = decrypt(dek, sealed.nonce, sealed.ciphertext, sealed.authTag, expected);
    try { return parseDraft(plaintext); }
    finally { plaintext.fill(0); }
  } finally { dek.fill(0); }
}

function parseDraft(plaintext: Buffer): PreliminaryDraft {
  let value: unknown;
  try { value = JSON.parse(plaintext.toString('utf8')); }
  catch { throw new PreliminaryEnvelopeError('MALFORMED'); }
  if (!value || typeof value !== 'object') { throw new PreliminaryEnvelopeError('MALFORMED'); }
  const draft = value as Record<string, unknown>;
  const keys = ['appliance', 'fault', 'address', 'preferredWindows', 'noCall', 'consent'] as const;
  if (Object.keys(draft).length !== keys.length || keys.some((key) => !Object.hasOwn(draft, key))) {
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  if (typeof draft['noCall'] !== 'boolean' || !Array.isArray(draft['preferredWindows'])) {
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  const windows: unknown[] = draft['preferredWindows'] as unknown[];
  const consent = draft['consent'];
  if (!consent || typeof consent !== 'object') { throw new PreliminaryEnvelopeError('MALFORMED'); }
  const consentRecord = consent as Record<string, unknown>;
  const consentKeys = ['documentVersionId', 'evidenceId'] as const;
  if (Object.keys(consentRecord).length !== consentKeys.length
    || consentKeys.some((key) => !Object.hasOwn(consentRecord, key))
    || typeof consentRecord['documentVersionId'] !== 'string'
    || typeof consentRecord['evidenceId'] !== 'string') {
    throw new PreliminaryEnvelopeError('MALFORMED');
  }
  return Object.freeze({
    appliance: draft['appliance'], fault: draft['fault'], address: draft['address'],
    preferredWindows: Object.freeze([...windows]),
    noCall: draft['noCall'],
    consent: Object.freeze({ documentVersionId: consentRecord['documentVersionId'],
      evidenceId: consentRecord['evidenceId'] }),
  });
}
