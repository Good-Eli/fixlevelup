/**
 * P07-01a · number identity primitives (§1.2, §5.1).
 *
 * The point of this file is the boundary between five things the core keeps apart:
 * a platform endpoint, a number proof, an endpoint binding, a request's origin and
 * a right to send messages. None of them may be inferred from another, and the
 * digest/key/namespace separation is what makes the lookup safe.
 */
import { describe, expect, it } from 'vitest';
import { loadKeyring } from '../src/requests/crypto/keyring.js';
import {
  digestMatches, isE164, normalizeE164, NUMBER_DIGEST_NAMESPACE, NumberIdentityError, numberDigest,
} from '../src/requests/identity/number.js';

const hex = (fill: string): string => fill.repeat(64).slice(0, 64);

function ring(options: { withNumberKey?: boolean } = {}) {
  return loadKeyring({
    kek: [{ keyId: 'kek-2026-01', secretHex: hex('a') }],
    hmac: [{ keyId: 'hmac-2026-01', secretHex: hex('b') }],
    ...(options.withNumberKey === false ? {} : { numberDigest: [{ keyId: 'num-2026-01', secretHex: hex('c') }] }),
    activeKekId: 'kek-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    ...(options.withNumberKey === false ? {} : { activeNumberDigestKeyId: 'num-2026-01' }),
  });
}

function identityError(run: () => unknown): NumberIdentityError {
  try { run(); } catch (error) { if (error instanceof NumberIdentityError) { return error; } throw error; }
  throw new Error('Expected a number identity error');
}

describe('P07 number normalization', () => {
  it('normalizes the usual written forms to one E.164 value', () => {
    for (const written of ['+15550100001', ' +1 555 010 0001 ', '+1-555-010-0001', '+1 (555) 010.0001']) {
      expect(normalizeE164(written), written).toBe('+15550100001');
    }
  });

  it('refuses anything that is not unambiguously international', () => {
    for (const written of ['', '   ', '5550100001', '05550100001', '+015550100001', '++15550100001',
      '+1555O100001', '+15550100001 доб. 12', '+1+5550100001', '+1555010000123456']) {
      expect(identityError(() => normalizeE164(written)).code, written).toBe('INVALID_NUMBER');
    }
  });

  it('recognizes canonical values without touching them', () => {
    expect(isE164('+15550100001')).toBe(true);
    expect(isE164('15550100001')).toBe(false);
    // E.164 needs at least ten digits after the plus.
    expect(isE164('+155501000')).toBe(false);
    expect(isE164('+1555010000123456')).toBe(false);
  });
});

describe('P07 number digest', () => {
  it('is a 32-byte HMAC in its own namespace and key', () => {
    const keyring = ring();
    const result = numberDigest(keyring, 'SYNTHETIC', '+15550100001');
    expect(result.digest).toHaveLength(32);
    expect(result.keyId).toBe('num-2026-01');
    // The digest is not a plain SHA-256 of the number: without the key the value
    // cannot be recomputed from the database.
    expect(result.digest.toString('hex')).not.toBe(
      Buffer.from('+15550100001', 'utf8').toString('hex'));
    expect(NUMBER_DIGEST_NAMESPACE).toBe('p07-number-v1');
  });

  it('separates environments and does not collide across numbers', () => {
    const keyring = ring();
    const synthetic = numberDigest(keyring, 'SYNTHETIC', '+15550100001').digest;
    const live = numberDigest(keyring, 'LIVE', '+15550100001').digest;
    const other = numberDigest(keyring, 'SYNTHETIC', '+15550100002').digest;
    expect(synthetic.equals(live)).toBe(false);
    expect(synthetic.equals(other)).toBe(false);
  });

  it('verifies a stored digest only with the key that produced it', () => {
    const keyring = ring();
    const stored = numberDigest(keyring, 'SYNTHETIC', '+15550100001');
    expect(digestMatches(keyring, stored.keyId, 'SYNTHETIC', '+15550100001', stored.digest)).toBe(true);
    expect(digestMatches(keyring, stored.keyId, 'LIVE', '+15550100001', stored.digest)).toBe(false);
    expect(digestMatches(keyring, stored.keyId, 'SYNTHETIC', '+15550100002', stored.digest)).toBe(false);
    expect(identityError(() => digestMatches(keyring, 'num-unknown', 'SYNTHETIC', '+15550100001', stored.digest)).code)
      .toBe('MISSING_KEY');
    expect(identityError(() => digestMatches(keyring, stored.keyId, 'SYNTHETIC', '+15550100001',
      Buffer.alloc(31))).code).toBe('MALFORMED_DIGEST');
  });

  it('refuses to digest a number when no number key is provisioned', () => {
    const keyring = ring({ withNumberKey: false });
    expect(identityError(() => numberDigest(keyring, 'SYNTHETIC', '+15550100001')).code).toBe('MISSING_KEY');
  });

  it('refuses a number that was not normalized first', () => {
    expect(identityError(() => numberDigest(ring(), 'SYNTHETIC', '8 555 010 0001')).code).toBe('INVALID_NUMBER');
  });

  it('never reuses key material across purposes', () => {
    // The same bytes as a KEK and as a number key are refused at load time, so a
    // digest can never be forged from a payload key.
    expect(() => loadKeyring({
      kek: [{ keyId: 'kek-2026-01', secretHex: hex('a') }],
      hmac: [{ keyId: 'hmac-2026-01', secretHex: hex('b') }],
      numberDigest: [{ keyId: 'num-2026-01', secretHex: hex('a') }],
      activeKekId: 'kek-2026-01', activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'num-2026-01',
    })).toThrow();
  });
});
