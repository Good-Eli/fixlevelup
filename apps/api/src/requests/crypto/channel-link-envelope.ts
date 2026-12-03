/**
 * P07-03a · the temporary candidate snapshot of a web channel link
 * (docs/P07-03-CONTRACT.md §2.2, O7).
 *
 * The managed `PayloadCipher` cannot serve this row: it requires a `requestId`
 * that a link does not have yet, its AAD is hard-wired to `p05/payload/v1`, and
 * its `PAYLOAD_KINDS` set is closed. Rather than widen either, this module owns a
 * SMALL, SELF-CONTAINED envelope with its own domain: one KEK wrap, one AES-256-GCM
 * payload, and an AAD that names the link and the exact candidate version.
 *
 * The snapshot exists only between CLAIM and CONFIRM. It carries the admission
 * verdict the server took at claim time (D61) plus the consent reference the
 * confirmation will need, and nothing that would let a reader reconstruct the
 * platform message. A row that outlives its challenge is deleted, not decrypted.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { KeyringError, activeKey, keyById } from './keyring.js';
import type { KeyringConfig, VersionedKey } from './keyring.js';

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_PLAINTEXT_BYTES = 4096;

/** The AAD domain of this envelope; deliberately NOT `p05/payload/v1`. */
export const CANDIDATE_AAD_DOMAIN = 'p07/link-candidate/v1';
const CANDIDATE_WRAP_DOMAIN = 'p07/link-candidate-wrap/v1';
/** The format version of the envelope itself, persisted on the row. */
export const CANDIDATE_FORMAT_VERSION = 1;

export type CandidateEnvelopeErrorCode = 'TAMPERED' | 'MISSING_KEY' | 'UNKNOWN_KEY' | 'MALFORMED' | 'DOMAIN_MISMATCH';

export class CandidateEnvelopeError extends Error {
  constructor(readonly code: CandidateEnvelopeErrorCode) {
    super(`Candidate envelope error: ${code}`);
    this.name = 'CandidateEnvelopeError';
  }
}

/** What the server accepted at CLAIM and must still see at CONFIRM. */
export interface CandidateSnapshot {
  readonly method: string;
  /**
   * The sender-link evidence as the adapter presented it, JSON-encoded.
   *
   * The resolver re-checks method admission, and that check reads fields of the
   * evidence (`userId` for the MAX miniapp), so keeping only the discriminant would
   * turn a lawful MAX proof into a refused one at CONFIRM.
   */
  readonly senderLink: string;
  readonly payloadSha256: string;
  /**
   * The admission window EXACTLY as the platform proof presented it at CLAIM.
   *
   * `issuedAt` and `fresh` are stored rather than reconstructed: CONFIRM re-runs the
   * P07-02 resolver, which judges the admission of the proof it is given, and a
   * snapshot that re-invented `issuedAt = receivedAt` and asserted `fresh: true` would
   * ask the resolver to re-admit a window the server never actually accepted.
   */
  readonly issuedAt: string;
  readonly receivedAt: string;
  readonly validUntil: string;
  readonly fresh: boolean;
  /** The consent act the customer made when they claimed the link. */
  readonly consentEvidenceRef: string;
  /**
   * The document VERSION of the consent text the customer actually accepted.
   *
   * Without it, CONFIRM would pair the act with whatever text is current at that
   * moment: a customer who accepted an older revision would be recorded as having
   * accepted the newer one (§2.2/§2.5, D74). CONFIRM compares it against the current
   * document version and refuses when they differ.
   */
  readonly consentDocumentVersionId: string;
  /**
   * The normalized number, INSIDE the envelope only.
   *
   * CONFIRM must re-run the P07-02 resolver, which is defined over the number the
   * proof admitted. The plaintext is never persisted in a readable column, is never
   * returned to a caller and is wiped with the rest of the snapshot on confirm.
   */
  readonly number: string;
}

export interface SealedCandidate {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
  readonly formatVersion: number;
}

export interface CandidateEnvelopeRef {
  readonly linkId: string;
  readonly candidateVersion: number;
  /**
   * The endpoint the candidate was admitted for.
   *
   * Bound into the AAD so a snapshot cannot be opened for another platform
   * account: the resolver at CONFIRM judges ownership, and an envelope that could
   * be re-pointed at a second endpoint would let the wrong account inherit it.
   */
  readonly endpointId: string;
  readonly environment: string;
}

function component(value: string): string {
  return `${String(Buffer.byteLength(value, 'utf8'))}:${value}`;
}

const RFC4122_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** Length-prefixed components, so a `/` inside an environment cannot alias another pair. */
function aadOf(ref: CandidateEnvelopeRef): string {
  if (!RFC4122_UUID.test(ref.linkId) || !RFC4122_UUID.test(ref.endpointId)
    || !Number.isSafeInteger(ref.candidateVersion) || ref.candidateVersion < 1
    || ref.environment.length < 1 || ref.environment.length > 24) {
    throw new CandidateEnvelopeError('MALFORMED');
  }
  const aad = [CANDIDATE_AAD_DOMAIN, component(ref.environment), component(ref.linkId),
    component(ref.endpointId), component(String(ref.candidateVersion)),
    component(String(CANDIDATE_FORMAT_VERSION))].join('/');
  if (aad.length > 128 || Buffer.byteLength(aad, 'utf8') > 128) {
    throw new CandidateEnvelopeError('MALFORMED');
  }
  return aad;
}

function wrapAadOf(ref: CandidateEnvelopeRef, keyId: string): string {
  return [CANDIDATE_WRAP_DOMAIN, component(ref.environment), component(ref.linkId),
    component(ref.endpointId), component(String(ref.candidateVersion)),
    component(String(CANDIDATE_FORMAT_VERSION)), component(keyId)].join('/');
}

function encrypt(key: Buffer, nonce: Buffer, plaintext: Buffer, aad: string): { ciphertext: Buffer; authTag: Buffer } {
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
  catch { throw new CandidateEnvelopeError('TAMPERED'); }
}

/** Seal one snapshot under the active KEK. The plaintext buffer is wiped before returning. */
export function sealCandidateSnapshot(ring: KeyringConfig, ref: CandidateEnvelopeRef,
  snapshot: CandidateSnapshot): SealedCandidate {
  const aadContext = aadOf(ref);
  const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf8');
  if (plaintext.length < AUTH_TAG_BYTES || plaintext.length > MAX_PLAINTEXT_BYTES) {
    plaintext.fill(0);
    throw new CandidateEnvelopeError('MALFORMED');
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
      formatVersion: CANDIDATE_FORMAT_VERSION };
  } finally { dek.fill(0); plaintext.fill(0); }
}

/** Open a stored snapshot. A rotated or unknown key refuses; it never falls back. */
export function openCandidateSnapshot(ring: KeyringConfig, ref: CandidateEnvelopeRef,
  sealed: SealedCandidate): CandidateSnapshot {
  if (sealed.formatVersion !== CANDIDATE_FORMAT_VERSION) { throw new CandidateEnvelopeError('MALFORMED'); }
  const expected = aadOf(ref);
  if (sealed.aadContext !== expected) { throw new CandidateEnvelopeError('DOMAIN_MISMATCH'); }
  if (sealed.nonce.length !== NONCE_BYTES || sealed.authTag.length !== AUTH_TAG_BYTES
    || sealed.wrappedDek.length !== NONCE_BYTES + DEK_BYTES + AUTH_TAG_BYTES) {
    throw new CandidateEnvelopeError('MALFORMED');
  }
  let key: VersionedKey;
  try { key = keyById(ring, 'PAYLOAD_KEK', sealed.keyId); }
  catch (error) {
    if (error instanceof KeyringError) {
      // A retired or unknown key refuses the read; it never falls back to the
      // active key of the purpose, and it is not a tampering verdict either.
      throw new CandidateEnvelopeError(error.code === 'MISSING_KEY' ? 'MISSING_KEY' : 'UNKNOWN_KEY');
    }
    throw error;
  }
  const w = sealed.wrappedDek;
  const dek = decrypt(key.material, w.subarray(0, NONCE_BYTES), w.subarray(NONCE_BYTES, NONCE_BYTES + DEK_BYTES),
    w.subarray(NONCE_BYTES + DEK_BYTES), wrapAadOf(ref, key.keyId));
  try {
    const plaintext = decrypt(dek, sealed.nonce, sealed.ciphertext, sealed.authTag, expected);
    try { return parseSnapshot(plaintext); }
    finally { plaintext.fill(0); }
  } finally { dek.fill(0); }
}

function parseSnapshot(plaintext: Buffer): CandidateSnapshot {
  let value: unknown;
  try { value = JSON.parse(plaintext.toString('utf8')); }
  catch { throw new CandidateEnvelopeError('MALFORMED'); }
  if (!value || typeof value !== 'object') { throw new CandidateEnvelopeError('MALFORMED'); }
  const snapshot = value as Record<string, unknown>;
  const keys = ['method', 'senderLink', 'payloadSha256', 'issuedAt', 'receivedAt', 'validUntil',
    'fresh', 'consentEvidenceRef', 'consentDocumentVersionId', 'number'] as const;
  if (Object.keys(snapshot).length !== keys.length) { throw new CandidateEnvelopeError('MALFORMED'); }
  for (const key of keys) {
    const value = snapshot[key];
    if (key === 'fresh' ? typeof value !== 'boolean' : (typeof value !== 'string' || value.length === 0)) {
      throw new CandidateEnvelopeError('MALFORMED');
    }
  }
  return Object.freeze({
    method: snapshot['method'] as string, senderLink: snapshot['senderLink'] as string,
    payloadSha256: snapshot['payloadSha256'] as string, issuedAt: snapshot['issuedAt'] as string,
    receivedAt: snapshot['receivedAt'] as string, validUntil: snapshot['validUntil'] as string,
    fresh: snapshot['fresh'] as boolean,
    consentEvidenceRef: snapshot['consentEvidenceRef'] as string,
    consentDocumentVersionId: snapshot['consentDocumentVersionId'] as string,
    number: snapshot['number'] as string,
  });
}
