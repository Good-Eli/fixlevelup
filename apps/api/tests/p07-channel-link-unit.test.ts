/**
 * P07-03a · the pure parts of the web channel link
 * (docs/P07-03-CONTRACT.md §2).
 *
 * These tests touch no database: they pin the vocabulary projection, the token
 * digest, the derived pairing challenge, the server-built mask and the envelope of
 * the temporary candidate snapshot. Each one is a property the DB tests rely on, so
 * a regression here is a regression of the whole slice.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  linkTokenHash, maskNumber, mintLinkToken, nextActionOf, pairingChallenge, publicLinkState, tokenMatches,
} from '../src/requests/intake/channel-link.js';
import {
  CANDIDATE_AAD_DOMAIN, CANDIDATE_FORMAT_VERSION, CandidateEnvelopeError,
  openCandidateSnapshot, sealCandidateSnapshot,
} from '../src/requests/crypto/channel-link-envelope.js';
import type { CandidateSnapshot } from '../src/requests/crypto/channel-link-envelope.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { RequestFailure } from '../src/requests/intake/errors.js';

const LINK_ID = '0b8f5f1e-6a1b-4c56-9f8e-3c2d1a4b5c6d';

function ring(overrides: { hmacKeyId?: string } = {}): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key(overrides.hmacKeyId ?? 'hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: overrides.hmacKeyId ?? 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

const SNAPSHOT: CandidateSnapshot = { method: 'TG_CONTACT_REQUEST',
  senderLink: JSON.stringify({ kind: 'TG_USER_ID_MATCH', contactUserId: '555', fromId: '555' }),
  payloadSha256: 'a'.repeat(64), issuedAt: '2026-12-02T00:00:00.000Z',
  receivedAt: '2026-12-02T00:00:01.000Z', validUntil: '2026-12-02T00:10:00.000Z', fresh: true,
  consentEvidenceRef: 'evidence-1', consentDocumentVersionId: 'version-1', number: '+79990000001' };

describe('P07-03a link vocabulary and token', () => {
  it('projects the internal states into the external ones', () => {
    expect(publicLinkState('ISSUED')).toBe('PENDING');
    expect(publicLinkState('CANDIDATE')).toBe('CLAIMED');
    expect(publicLinkState('CONFIRMED')).toBe('CONFIRMED');
    expect(publicLinkState('EXPIRED')).toBe('EXPIRED');
    expect(publicLinkState('REVOKED')).toBe('REVOKED');
  });

  it('mints a 43-character URL-safe token and stores only its keyed digest', () => {
    const token = mintLinkToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const keys = ring();
    const { keyId, digest } = linkTokenHash(keys, token);
    expect(keyId).toBe('hmac-2026-01');
    expect(digest).toHaveLength(32);
    expect(digest.toString('base64url')).not.toContain(token);
    expect(tokenMatches(keys, { token_key_id: keyId, token_hash: digest }, token)).toBe(true);
    expect(tokenMatches(keys, { token_key_id: keyId, token_hash: digest }, mintLinkToken())).toBe(false);
  });

  it('refuses a token whose stored key id is not in the ring', () => {
    const token = mintLinkToken();
    const { digest } = linkTokenHash(ring(), token);
    expect(tokenMatches(ring(), { token_key_id: 'hmac-retired', token_hash: digest }, token)).toBe(false);
  });

  it('derives the pairing challenge from the fixed candidate, not from either side', () => {
    const keys = ring();
    const first = pairingChallenge(keys, LINK_ID, 1, 'proof-1');
    expect(pairingChallenge(keys, LINK_ID, 1, 'proof-1')).toBe(first);
    expect(pairingChallenge(keys, LINK_ID, 2, 'proof-1')).not.toBe(first);
    expect(pairingChallenge(keys, LINK_ID, 1, 'proof-2')).not.toBe(first);
    expect(pairingChallenge(keys, '1f8f5f1e-6a1b-4c56-9f8e-3c2d1a4b5c6e', 1, 'proof-1')).not.toBe(first);
  });

  it('masks the number on the server and refuses a too-short value', () => {
    // Eleven digits: the leading digit, six hidden and the last four shown.
    expect(maskNumber('+79991234567')).toBe('+7******4567');
    expect(maskNumber('+442071234567')).toBe('+4*******4567');
    expect(() => maskNumber('+7999')).toThrow(RequestFailure);
  });

  /**
   * §2.3: the E next action is a projection of the LINK's state and the SERVER's permits.
   *
   * The distinction the mapping must keep is between "there is no candidate to judge"
   * (`null`) and "the permits are gone" (`false`): the first is a link that has not been
   * claimed, the second a claim the server no longer accepts, and only the second may be
   * reported as waiting.
   */
  it('projects the E next action from the link state and the live permits', () => {
    expect(nextActionOf('ISSUED', null)).toBe('AWAIT_CLAIM');
    expect(nextActionOf('EXPIRED', null)).toBe('REISSUE');
    expect(nextActionOf('CANDIDATE', true)).toBe('CONFIRM');
    expect(nextActionOf('CANDIDATE', false)).toBe('WAIT_FOR_PERMITS');
    // A candidate without an E answer is not a confirmation invitation either.
    expect(nextActionOf('CANDIDATE', null)).toBe('NONE');
    expect(nextActionOf('CONFIRMED', true)).toBe('NONE');
    expect(nextActionOf('REVOKED', null)).toBe('NONE');
  });
});

describe('P07-03a candidate snapshot envelope', () => {
  const ENDPOINT_ID = '11111111-6a1b-4c56-9f8e-3c2d1a4b5c6d';
  const ref = { linkId: LINK_ID, candidateVersion: 1, endpointId: ENDPOINT_ID, environment: 'SYNTHETIC' };

  it('round-trips one snapshot under its own AAD domain', () => {
    const keys = ring();
    const sealed = sealCandidateSnapshot(keys, ref, SNAPSHOT);
    expect(sealed.aadContext.startsWith(CANDIDATE_AAD_DOMAIN)).toBe(true);
    expect(sealed.aadContext).toContain(LINK_ID);
    expect(sealed.formatVersion).toBe(CANDIDATE_FORMAT_VERSION);
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.authTag).toHaveLength(16);
    expect(sealed.wrappedDek).toHaveLength(60);
    expect(openCandidateSnapshot(keys, ref, sealed)).toEqual(SNAPSHOT);
  });

  it('refuses another link, another candidate version and another environment', () => {
    const keys = ring();
    const sealed = sealCandidateSnapshot(keys, ref, SNAPSHOT);
    const codeOf = (candidate: typeof ref): string => {
      try { openCandidateSnapshot(keys, candidate, sealed); return 'OPENED'; }
      catch (error) { return error instanceof CandidateEnvelopeError ? error.code : 'OTHER'; }
    };
    expect(codeOf({ ...ref, linkId: 'ffffffff-6a1b-4c56-9f8e-3c2d1a4b5c6d' })).toBe('DOMAIN_MISMATCH');
    expect(codeOf({ ...ref, candidateVersion: 2 })).toBe('DOMAIN_MISMATCH');
    expect(codeOf({ ...ref, endpointId: 'ffffffff-6a1b-4c56-9f8e-3c2d1a4b5c6d' })).toBe('DOMAIN_MISMATCH');
    expect(codeOf({ ...ref, environment: 'LIVE' })).toBe('DOMAIN_MISMATCH');
  });

  it('refuses a substituted AAD, a foreign format version and an unknown key', () => {
    const keys = ring();
    const sealed = sealCandidateSnapshot(keys, ref, SNAPSHOT);
    const codeOf = (mutate: (copy: Record<string, unknown>) => void): string => {
      const copy: Record<string, unknown> = { ...sealed };
      mutate(copy);
      try { openCandidateSnapshot(keys, ref, copy as unknown as typeof sealed); return 'OPENED'; }
      catch (error) { return error instanceof CandidateEnvelopeError ? error.code : 'OTHER'; }
    };
    expect(codeOf((copy) => { copy['aadContext'] = `${CANDIDATE_AAD_DOMAIN}/x`; })).toBe('DOMAIN_MISMATCH');
    expect(codeOf((copy) => { copy['formatVersion'] = 2; })).toBe('MALFORMED');
    expect(codeOf((copy) => { copy['keyId'] = 'payload-retired'; })).toBe('UNKNOWN_KEY');
    expect(codeOf((copy) => { copy['ciphertext'] = randomBytes(32); })).toBe('TAMPERED');
  });

  it('refuses a snapshot that lost a field or gained one', () => {
    const keys = ring();
    const sealed = sealCandidateSnapshot(keys, ref, SNAPSHOT);
    // Re-seal a WRONG shape under the same domain: the envelope authenticates, the
    // parser refuses. That is what stops a hand-built row from being trusted.
    const broken = sealCandidateSnapshot(keys, ref,
      { ...SNAPSHOT, extra: 'x' } as unknown as CandidateSnapshot);
    expect(() => openCandidateSnapshot(keys, ref, broken)).toThrow(CandidateEnvelopeError);
    expect(() => openCandidateSnapshot(keys, ref, sealed)).not.toThrow();
  });
});
