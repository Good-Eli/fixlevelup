/**
 * Versioned keyring for the P05-01 crypto module (docs/P05-PLAN.md §3).
 *
 * Keys live outside the database and Git, one set per environment, and are
 * identified by an immutable `keyId`. New writes always use the active key of
 * a purpose; historical reads resolve the exact saved `keyId`. A missing key
 * refuses the operation — there is no fallback to another key or purpose, and
 * key material is never logged or included in errors.
 */

/**
 * Key purposes are disjoint: a KEK never verifies an HMAC and vice versa.
 *
 * `NUMBER_DIGEST` (P07-01) is a third, separate purpose: the phone-number digest
 * is a lookup key, not an idempotency fingerprint, and it must never share
 * material with either of the other two — a number digest leaked through one
 * domain would make every stored number guessable in the other.
 *
 * `PRELIMINARY_CODE_HMAC` (P07-03b) is a fourth: the short self-call code is
 * guessable by construction (it is read aloud on the phone), so its digest must not
 * share material with the idempotency fingerprint of a command. A leaked code digest
 * then reveals nothing about any other HMAC domain.
 */
/**
 * `CLIENT_HANDLE_AEAD` (P07-04b) is a fifth, separate purpose for opaque client
 * request handles (`v1.<keyId>.<nonce>.<ciphertext+tag>`). Retired keys carry
 * `retiredAt` so rotation enforces the 72-hour acceptance window (Q04-7).
 */
export type KeyPurpose = 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST' | 'PRELIMINARY_CODE_HMAC'
  | 'CLIENT_HANDLE_AEAD';

export interface VersionedKey {
  readonly keyId: string;
  readonly purpose: KeyPurpose;
  readonly material: Buffer;
  readonly retiredAt?: Date;
}

export type KeyringErrorCode = 'MISSING_KEY' | 'UNKNOWN_KEY' | 'INVALID_KEY_MATERIAL' | 'DOMAIN_MISMATCH';

export class KeyringError extends Error {
  constructor(readonly code: KeyringErrorCode) {
    super(`Keyring error: ${code}`);
    this.name = 'KeyringError';
  }
}

export interface KeyringConfig {
  readonly keys: readonly VersionedKey[];
  /** Active key of the PAYLOAD_KEK purpose; new wraps use this key. */
  readonly activeKeyId: string;
  /** Active key of the IDEMPOTENCY_HMAC purpose; new digests use this key. */
  readonly activeHmacKeyId: string;
  /**
   * Active key of the NUMBER_DIGEST purpose. Absent until a P07 composition
   * supplies it, so every existing keyring keeps working unchanged; a number
   * digest is then simply unavailable rather than silently derived from an
   * unrelated purpose.
   */
  readonly activeNumberDigestKeyId?: string;
  /**
   * Active key of the PRELIMINARY_CODE_HMAC purpose. Absent until a P07-03b
   * composition supplies it, so every existing keyring keeps working unchanged; the
   * self-call code is then unavailable rather than silently derived from another
   * purpose.
   */
  readonly activePreliminaryCodeKeyId?: string;
  /** Active key of the CLIENT_HANDLE_AEAD purpose (P07-04b). */
  readonly activeClientHandleKeyId?: string;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/;
const SECRET_HEX_PATTERN = /^[0-9a-f]{64}$/;

interface KeyInput { readonly keyId: string; readonly secretHex: string; readonly retiredAt?: Date | string }

function parseRetiredAt(value: Date | string | undefined): Date | undefined {
  if (value === undefined) { return undefined; }
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) { throw new KeyringError('INVALID_KEY_MATERIAL'); }
  return date;
}

function parseKeys(purpose: KeyPurpose, inputs: readonly KeyInput[]): VersionedKey[] {
  const seen = new Set<string>();
  const keys: VersionedKey[] = [];
  for (const input of inputs) {
    if (typeof input.keyId !== 'string' || !KEY_ID_PATTERN.test(input.keyId)
      || typeof input.secretHex !== 'string' || !SECRET_HEX_PATTERN.test(input.secretHex)) {
      throw new KeyringError('INVALID_KEY_MATERIAL');
    }
    if (seen.has(input.keyId)) { throw new KeyringError('INVALID_KEY_MATERIAL'); }
    seen.add(input.keyId);
    const retiredAt = parseRetiredAt(input.retiredAt);
    keys.push({
      keyId: input.keyId,
      purpose,
      material: Buffer.from(input.secretHex, 'hex'),
      ...(retiredAt === undefined ? {} : { retiredAt }),
    });
  }
  return keys;
}

/**
 * Build a keyring from raw configuration. Every secret must be a 64-character
 * lowercase hex string (32 bytes), keyIds must be unique within a purpose,
 * no secret material may appear in more than one key entry across purposes,
 * and both active ids must resolve inside their own purpose list. Partial or
 * ambiguous configuration fails closed.
 */
export function loadKeyring(input: {
  kek: readonly KeyInput[];
  hmac: readonly KeyInput[];
  numberDigest?: readonly KeyInput[];
  preliminaryCode?: readonly KeyInput[];
  clientHandle?: readonly KeyInput[];
  activeKekId: string;
  activeHmacKeyId: string;
  activeNumberDigestKeyId?: string;
  activePreliminaryCodeKeyId?: string;
  activeClientHandleKeyId?: string;
}): KeyringConfig {
  const keys = [
    ...parseKeys('PAYLOAD_KEK', input.kek),
    ...parseKeys('IDEMPOTENCY_HMAC', input.hmac),
    ...parseKeys('NUMBER_DIGEST', input.numberDigest ?? []),
    ...parseKeys('PRELIMINARY_CODE_HMAC', input.preliminaryCode ?? []),
    ...parseKeys('CLIENT_HANDLE_AEAD', input.clientHandle ?? []),
  ];
  // Cross-purpose material reuse is forbidden: the same bytes must never
  // appear as a KEK and as an HMAC key (or twice anywhere in the ring).
  const seenMaterials = new Set<string>();
  for (const key of keys) {
    const hex = key.material.toString('hex');
    if (seenMaterials.has(hex)) { throw new KeyringError('INVALID_KEY_MATERIAL'); }
    seenMaterials.add(hex);
  }
  const activeKek = keys.find((key) => key.purpose === 'PAYLOAD_KEK' && key.keyId === input.activeKekId);
  const activeHmac = keys.find((key) => key.purpose === 'IDEMPOTENCY_HMAC' && key.keyId === input.activeHmacKeyId);
  if (activeKek === undefined || activeHmac === undefined) { throw new KeyringError('MISSING_KEY'); }
  if (input.activeNumberDigestKeyId !== undefined
    && !keys.some((key) => key.purpose === 'NUMBER_DIGEST' && key.keyId === input.activeNumberDigestKeyId)) {
    throw new KeyringError('MISSING_KEY');
  }
  if (input.activePreliminaryCodeKeyId !== undefined
    && !keys.some((key) => key.purpose === 'PRELIMINARY_CODE_HMAC'
      && key.keyId === input.activePreliminaryCodeKeyId)) {
    throw new KeyringError('MISSING_KEY');
  }
  if (input.activeClientHandleKeyId !== undefined
    && !keys.some((key) => key.purpose === 'CLIENT_HANDLE_AEAD'
      && key.keyId === input.activeClientHandleKeyId)) {
    throw new KeyringError('MISSING_KEY');
  }
  return Object.freeze({
    keys,
    activeKeyId: activeKek.keyId,
    activeHmacKeyId: activeHmac.keyId,
    ...(input.activeNumberDigestKeyId === undefined ? {} : { activeNumberDigestKeyId: input.activeNumberDigestKeyId }),
    ...(input.activePreliminaryCodeKeyId === undefined
      ? {} : { activePreliminaryCodeKeyId: input.activePreliminaryCodeKeyId }),
    ...(input.activeClientHandleKeyId === undefined
      ? {} : { activeClientHandleKeyId: input.activeClientHandleKeyId }),
  });
}

/** The key new writes of `purpose` must use. */
export function activeKey(ring: KeyringConfig, purpose: KeyPurpose): VersionedKey {
  const target = purpose === 'PAYLOAD_KEK' ? ring.activeKeyId
    : purpose === 'IDEMPOTENCY_HMAC' ? ring.activeHmacKeyId
      : purpose === 'NUMBER_DIGEST' ? ring.activeNumberDigestKeyId
        : purpose === 'PRELIMINARY_CODE_HMAC' ? ring.activePreliminaryCodeKeyId
          : ring.activeClientHandleKeyId;
  const active = target === undefined ? undefined : ring.keys.find((key) => key.purpose === purpose && key.keyId === target);
  if (active === undefined) { throw new KeyringError('MISSING_KEY'); }
  return active;
}

/**
 * Resolve a historical key by its saved id. A retired or unknown id refuses
 * the read; it never falls back to the active key of the purpose.
 */
export function keyById(ring: KeyringConfig, purpose: KeyPurpose, keyId: string): VersionedKey {
  const key = ring.keys.find((entry) => entry.purpose === purpose && entry.keyId === keyId);
  if (key === undefined) { throw new KeyringError('UNKNOWN_KEY'); }
  return key;
}

/**
 * Every key the ring still ACCEPTS for a purpose, active one first.
 *
 * A value sealed or digested by an older key must keep verifying for as long as its
 * row may live, so the readers of a rotating domain ask for the whole accepted set
 * instead of the active key alone. The order is stable (active first, then by key id)
 * so a decision never depends on the array order of a configuration file.
 */
export function ringKeys(ring: KeyringConfig, purpose: KeyPurpose): readonly VersionedKey[] {
  const accepted = ring.keys.filter((entry) => entry.purpose === purpose)
    .sort((left, right) => (left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : 0));
  let activeId: string | undefined;
  try { activeId = activeKey(ring, purpose).keyId; } catch { activeId = undefined; }
  if (activeId === undefined) { return Object.freeze(accepted); }
  const active = accepted.filter((entry) => entry.keyId === activeId);
  return Object.freeze([...active, ...accepted.filter((entry) => entry.keyId !== activeId)]);
}
