/**
 * P07-01 · phone number identity primitives (docs/P07-CORE-CONTRACT.md §1.2).
 *
 * Two facts are kept apart on purpose:
 *   * the DIGEST is the lookup key: HMAC-SHA256 over the normalized E.164 value in
 *     its own purpose and namespace, so a stolen database cannot be brute-forced
 *     into numbers without the key;
 *   * the CIPHERTEXT is the recoverable value, readable only with a separately
 *     granted right (`IDENTITY_PHONE` payload cells).
 *
 * Normalization is strict rather than forgiving: a number that does not reduce to
 * a single unambiguous E.164 value is refused, because guessing a country code
 * would silently merge two different people into one identity.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { activeKey, KeyringError } from '../crypto/keyring.js';
import type { KeyringConfig, VersionedKey } from '../crypto/keyring.js';

/** Namespace of the number digest; changing it invalidates every stored digest. */
export const NUMBER_DIGEST_NAMESPACE = 'p07-number-v1';

export type NumberIdentityErrorCode = 'INVALID_NUMBER' | 'MISSING_KEY' | 'MALFORMED_DIGEST';

export class NumberIdentityError extends Error {
  constructor(readonly code: NumberIdentityErrorCode) {
    super(`Number identity error: ${code}`);
    this.name = 'NumberIdentityError';
  }
}

const E164 = /^\+[1-9][0-9]{9,14}$/u;

/**
 * Normalizes a number to E.164, or refuses.
 *
 * Accepted input is deliberately narrow: an optional `+`, digits, and the usual
 * separators (space, hyphen, dot, parentheses). Anything else — an extension, a
 * letter, a second `+` — is refused instead of being partially parsed, because a
 * partial parse is how one number becomes another.
 */
export function normalizeE164(input: string): string {
  if (typeof input !== 'string') { throw new NumberIdentityError('INVALID_NUMBER'); }
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 32) { throw new NumberIdentityError('INVALID_NUMBER'); }
  let digits = '';
  let plus = 0;
  for (const character of trimmed) {
    if (character === '+') { plus += 1; continue; }
    if (character >= '0' && character <= '9') { digits += character; continue; }
    if (character === ' ' || character === '-' || character === '.' || character === '(' || character === ')') { continue; }
    throw new NumberIdentityError('INVALID_NUMBER');
  }
  if (plus > 1 || (plus === 1 && !trimmed.startsWith('+'))) { throw new NumberIdentityError('INVALID_NUMBER'); }
  // Without an explicit international prefix the value is ambiguous: it could be
  // any country's national format, so it is refused rather than guessed.
  if (plus === 0) { throw new NumberIdentityError('INVALID_NUMBER'); }
  if (digits.startsWith('0')) { throw new NumberIdentityError('INVALID_NUMBER'); }
  const e164 = `+${digits}`;
  if (!E164.test(e164)) { throw new NumberIdentityError('INVALID_NUMBER'); }
  return e164;
}

/** True when the value is already canonical E.164 (no normalization needed). */
export function isE164(value: string): boolean {
  return typeof value === 'string' && E164.test(value);
}

export interface NumberDigest {
  /** 32-byte HMAC value stored in `phone_identity_numbers.number_digest`. */
  readonly digest: Buffer;
  /** The key that produced it, stored in `digest_key_id`. */
  readonly keyId: string;
}

/**
 * Digest of the normalized number. The environment is part of the message, so a
 * synthetic number can never collide with a live one, and the namespace keeps the
 * value out of every other HMAC domain of the project.
 */
export function numberDigest(ring: KeyringConfig, environment: string, number: string): NumberDigest {
  if (!isE164(number)) { throw new NumberIdentityError('INVALID_NUMBER'); }
  if (typeof environment !== 'string' || environment.length === 0 || environment.length > 24) {
    throw new NumberIdentityError('INVALID_NUMBER');
  }
  let key: VersionedKey;
  try { key = activeKey(ring, 'NUMBER_DIGEST'); }
  catch (error) { throw new NumberIdentityError(error instanceof KeyringError ? 'MISSING_KEY' : 'MISSING_KEY'); }
  const message = [NUMBER_DIGEST_NAMESPACE, environment, number].join('|');
  return { digest: createHmac('sha256', key.material).update(message, 'utf8').digest(), keyId: key.keyId };
}

/**
 * Recomputes the digest with the key named by the row, for a verification path
 * that already knows the plaintext. Constant-time comparison: a caller must not
 * learn how many leading bytes matched.
 */
export function digestMatches(ring: KeyringConfig, keyId: string, environment: string, number: string, digest: Buffer): boolean {
  if (!Buffer.isBuffer(digest) || digest.length !== 32) { throw new NumberIdentityError('MALFORMED_DIGEST'); }
  const key = ring.keys.find((entry) => entry.purpose === 'NUMBER_DIGEST' && entry.keyId === keyId);
  if (key === undefined) { throw new NumberIdentityError('MISSING_KEY'); }
  const message = [NUMBER_DIGEST_NAMESPACE, environment, number].join('|');
  const candidate = createHmac('sha256', key.material).update(message, 'utf8').digest();
  return timingSafeEqual(candidate, digest);
}

/**
 * The advisory lock key of a number. This is the ONE expression every P07 slice
 * uses (issue, continue, reissue, link), so two different entry points can never
 * proceed concurrently on the same number.
 *
 * The SQL side computes the same value with `hashtextextended(hex, 734307)`; the
 * space constant is repeated here so a reader sees both halves together.
 */
export const NUMBER_LOCK_SPACE = 734307;
