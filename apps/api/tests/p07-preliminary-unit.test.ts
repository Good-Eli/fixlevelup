/**
 * P07-03b · the self-call code and the draft envelope, proven in memory
 * (docs/P07-03-CONTRACT.md §3, O7).
 *
 * These are the properties no database can show: that D11 is one letter and three
 * digits, that a code digest is bound to its own purpose key, that a rotated key refuses
 * rather than falls back, that the AAD of a draft binds the environment, the city, the
 * draft and the format version, and that a tampered ciphertext is an error rather than
 * a partial draft.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PRELIMINARY_AAD_DOMAIN, PRELIMINARY_KIND, PRELIMINARY_SCHEMA, PreliminaryEnvelopeError, codeDigestFor,
  codeMatches, isWellFormedCode, issuePreliminaryCode, normalizeCode, openPreliminaryDraft,
  sealPreliminaryDraft,
} from '../src/requests/crypto/preliminary-envelope.js';
import type { PreliminaryDraft, PreliminaryEnvelopePort } from '../src/requests/crypto/preliminary-envelope.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { ringKeys } from '../src/requests/crypto/keyring.js';
import { readPreliminaryCursor, writePreliminaryCursor } from '../src/requests/intake/preliminary.js';
import { RequestFailure } from '../src/requests/intake/errors.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

function ring(activeCodeKeyId = 'code-2026-01'): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST'
    | 'PRELIMINARY_CODE_HMAC') => ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST'), key('code-2026-01', 'PRELIMINARY_CODE_HMAC'),
    key('code-2025-12', 'PRELIMINARY_CODE_HMAC')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01',
  activePreliminaryCodeKeyId: activeCodeKeyId };
}

const DRAFT: PreliminaryDraft = {
  appliance: { category: 'fridge', brand: 'Synthetic' }, fault: { text: 'не морозит' },
  address: { street: 'Тестовая', building: '1' }, preferredWindows: ['09-12'], noCall: false,
  consent: { documentVersionId: UUID_B, evidenceId: UUID_A },
};

const REF = { preliminaryId: UUID_A, cityId: UUID_B, environment: 'SYNTHETIC' };

describe('P07-03b preliminary code (D11)', () => {
  it('issues exactly one uniform letter and three digits', () => {
    const keys = ring();
    const seen = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const issued = issuePreliminaryCode(keys);
      expect(issued.code).toHaveLength(4);
      // D11 says "a letter and three digits" — not a six-symbol alphabet string.
      expect(issued.code).toMatch(/^[A-Z][0-9]{3}$/u);
      expect(isWellFormedCode(issued.code)).toBe(true);
      expect(issued.keyId).toBe('code-2026-01');
      seen.add(issued.code);
    }
    // The space is 32 x 1000, so 200 draws are almost surely distinct.
    expect(seen.size).toBeGreaterThan(150);
  });

  it('accepts only the D11 shape and refuses a six-character code', () => {
    expect(normalizeCode(' a-123 ')).toBe('A123');
    expect(isWellFormedCode('A123')).toBe(true);
    // The old six-symbol shape and a two-letter prefix are NOT valid codes: D11 fixes
    // exactly one letter followed by exactly three digits.
    expect(isWellFormedCode('ABCD23')).toBe(false);
    expect(isWellFormedCode('AB123')).toBe(false);
    for (const malformed of ['1234', 'A12', 'A1234', 'I123', 'O123', 'A12B', '']) {
      expect(isWellFormedCode(malformed)).toBe(false);
    }
  });

  it('matches a code only under the key that stored it', () => {
    const keys = ring();
    const first = issuePreliminaryCode(keys);
    const second = issuePreliminaryCode(keys);
    expect(codeMatches(keys, { code_key_id: first.keyId, code_hash: first.digest }, first.code))
      .toBe(true);
    expect(codeMatches(keys, { code_key_id: first.keyId, code_hash: first.digest }, second.code))
      .toBe(false);
    // An unknown key is not a digest, and a ring without the key cannot verify.
    expect(codeDigestFor(keys, 'code-gone', 'A123')).toBeUndefined();
    const stripped: KeyringConfig = { ...keys,
      keys: keys.keys.filter((entry) => entry.keyId !== first.keyId) };
    expect(codeMatches(stripped, { code_key_id: first.keyId, code_hash: first.digest }, first.code))
      .toBe(false);
  });

  it('keeps the code purpose disjoint from the idempotency fingerprint', () => {
    const keys = ring();
    const issued = issuePreliminaryCode(keys);
    expect(codeDigestFor(keys, 'hmac-2026-01', issued.code))
      .not.toEqual(codeDigestFor(keys, 'code-2026-01', issued.code));
  });

  it('lists every accepted key of a rotating domain, active one first', () => {
    const keys = ring();
    const accepted = ringKeys(keys, 'PRELIMINARY_CODE_HMAC');
    expect(accepted.map((entry) => entry.keyId)).toEqual(['code-2026-01', 'code-2025-12']);
    // A code written while the OLDER key was active still verifies after the rotation,
    // because the same ring still carries that key.
    const rotated: KeyringConfig = { ...keys, activePreliminaryCodeKeyId: 'code-2025-12' };
    const issued = issuePreliminaryCode(rotated);
    expect(issued.keyId).toBe('code-2025-12');
    expect(codeMatches(keys, { code_key_id: issued.keyId, code_hash: issued.digest }, issued.code))
      .toBe(true);
    expect(ringKeys(rotated, 'PRELIMINARY_CODE_HMAC')[0]?.keyId).toBe('code-2025-12');
    expect(ringKeys(keys, 'PAYLOAD_KEK').map((entry) => entry.keyId)).toEqual(['payload-2026-01']);
  });
});

describe('P07-03b preliminary envelope', () => {
  it('seals and opens a draft, and never exposes the plaintext in the sealed value', () => {
    const keys = ring();
    const sealed = sealPreliminaryDraft(keys, REF, DRAFT);
    expect(sealed.aadContext).toContain(PRELIMINARY_AAD_DOMAIN);
    // The marker is present in the draft, so its absence from the ciphertext means the
    // bytes really were encrypted rather than prefixed with a header.
    expect(sealed.ciphertext.includes(Buffer.from('Synthetic', 'utf8'))).toBe(false);
    expect(sealed.ciphertext.includes(Buffer.from('не морозит', 'utf8'))).toBe(false);
    expect(openPreliminaryDraft(keys, REF, sealed)).toEqual(DRAFT);
  });

  it('binds the AAD to the environment, the city, the draft and the version', () => {
    const keys = ring();
    const sealed = sealPreliminaryDraft(keys, REF, DRAFT);
    for (const ref of [{ ...REF, environment: 'PRODUCTION' }, { ...REF, cityId: UUID_A },
      { ...REF, preliminaryId: UUID_B }]) {
      expect(() => openPreliminaryDraft(keys, ref, sealed)).toThrow(PreliminaryEnvelopeError);
    }
    expect(() => openPreliminaryDraft(keys, REF, { ...sealed, formatVersion: 2 }))
      .toThrow(PreliminaryEnvelopeError);
  });

  it('refuses a tampered ciphertext, a swapped tag and an unknown key', () => {
    const keys = ring();
    const sealed = sealPreliminaryDraft(keys, REF, DRAFT);
    const flipped = Buffer.from(sealed.ciphertext);
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    expect(() => openPreliminaryDraft(keys, REF, { ...sealed, ciphertext: flipped }))
      .toThrow(PreliminaryEnvelopeError);
    const tag = Buffer.from(sealed.authTag);
    tag[0] = (tag[0] ?? 0) ^ 0xff;
    expect(() => openPreliminaryDraft(keys, REF, { ...sealed, authTag: tag }))
      .toThrow(PreliminaryEnvelopeError);
    const without = { ...keys, keys: keys.keys.filter((entry) => entry.keyId !== 'payload-2026-01') };
    expect(() => openPreliminaryDraft(without, REF, sealed)).toThrow(PreliminaryEnvelopeError);
  });

  it('refuses a malformed reference before it produces an AAD', () => {
    const keys = ring();
    expect(() => sealPreliminaryDraft(keys, { ...REF, preliminaryId: 'not-a-uuid' }, DRAFT))
      .toThrow(PreliminaryEnvelopeError);
    expect(() => sealPreliminaryDraft(keys, { ...REF, schema: 'public' }, DRAFT))
      .toThrow(PreliminaryEnvelopeError);
    expect(() => sealPreliminaryDraft(keys, { ...REF, kind: 'OTHER' }, DRAFT))
      .toThrow(PreliminaryEnvelopeError);
  });

  it('binds schema and kind in AAD, supports 24-char environment and rejects partial drafts', () => {
    const keys = ring();
    const port: PreliminaryEnvelopePort = { seal: sealPreliminaryDraft, open: openPreliminaryDraft };
    const longEnvRef = { ...REF, environment: 'E'.repeat(24), schema: PRELIMINARY_SCHEMA, kind: PRELIMINARY_KIND };
    const sealed = port.seal(keys, longEnvRef, DRAFT);
    expect(sealed.aadContext).toContain(`:${PRELIMINARY_SCHEMA}/`);
    expect(sealed.aadContext).toContain(`:${PRELIMINARY_KIND}/`);
    expect(sealed.aadContext.length).toBeGreaterThan(128);
    expect(sealed.aadContext.length).toBeLessThanOrEqual(256);
    expect(port.open(keys, longEnvRef, sealed)).toEqual(DRAFT);
    expect(() => port.open(keys, { ...longEnvRef, schema: 'other' }, sealed)).toThrow(PreliminaryEnvelopeError);
    expect(() => port.open(keys, { ...longEnvRef, kind: 'OTHER' }, sealed)).toThrow(PreliminaryEnvelopeError);

    const missingKey = port.seal(keys, REF, {
      appliance: DRAFT.appliance, fault: DRAFT.fault, address: DRAFT.address,
      preferredWindows: DRAFT.preferredWindows, noCall: DRAFT.noCall, extra: true,
    } as unknown as PreliminaryDraft);
    expect(() => port.open(keys, REF, missingKey)).toThrow(PreliminaryEnvelopeError);
  });
});

describe('P07-03b queue cursor scope (§3)', () => {
  const SCOPE = { cityId: UUID_A, limit: 25 };
  const POSITION = { createdAt: '2026-12-02T09:00:00.123456Z', preliminaryId: UUID_B };

  const codeOf = (run: () => unknown): string => {
    try { run(); return 'NONE'; } catch (error) {
      return error instanceof RequestFailure ? error.code : 'OTHER';
    }
  };

  it('round-trips the ordering pair of one queue', () => {
    const cursor = writePreliminaryCursor(POSITION, SCOPE);
    // The cursor is opaque: it carries the position AND the scope digest, not the city.
    expect(cursor).not.toContain(UUID_A);
    expect(cursor.split('~')).toHaveLength(3);
    expect(readPreliminaryCursor(cursor, SCOPE)).toEqual(POSITION);
  });

  it('refuses a cursor of another city, page size, or a tampered one', () => {
    const cursor = writePreliminaryCursor(POSITION, SCOPE);
    // A cursor of ANOTHER city must not resume this queue: the city is the whole
    // authorization of the list, so a mismatch is a client error, not a first page.
    expect(codeOf(() => readPreliminaryCursor(cursor, { ...SCOPE, cityId: UUID_B })))
      .toBe('INVALID_REQUEST');
    expect(codeOf(() => readPreliminaryCursor(cursor, { ...SCOPE, limit: 26 })))
      .toBe('INVALID_REQUEST');
    const [createdAt, preliminaryId, digest] = cursor.split('~');
    const prefix = `${POSITION.createdAt}~${POSITION.preliminaryId}`;
    const scope = digest ?? '';
    expect(createdAt).toBe(POSITION.createdAt);
    expect(preliminaryId).toBe(POSITION.preliminaryId);
    for (const forged of [`${prefix}~${'0'.repeat(32)}`, prefix, `${prefix}~${scope}~x`,
      `${POSITION.createdAt}~not-a-uuid~${scope}`, `2026-12-02T09:00:00Z~${POSITION.preliminaryId}~${scope}`,
      '', 'not-a-cursor']) {
      expect(codeOf(() => readPreliminaryCursor(forged, SCOPE))).toBe('INVALID_REQUEST');
    }
  });

  it('binds the scope case-insensitively, like the city identifier it names', () => {
    const cursor = writePreliminaryCursor(POSITION, { ...SCOPE, cityId: UUID_A.toUpperCase() });
    expect(readPreliminaryCursor(cursor, SCOPE)).toEqual(POSITION);
  });
});
