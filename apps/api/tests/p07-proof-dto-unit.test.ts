/**
 * P07-01a · proof binding and submit DTO (§2.2, §3).
 *
 * Three separate questions, deliberately tested apart:
 *   * does `DO_NOT_CALL` really block a call, and does the ABSENCE of a refusal
 *     fail to create a right (a request from a channel never gets a phone
 *     permission by default);
 *   * is a proof rejected when it was issued for another connection or account,
 *     and is `SYNTHETIC_TEST` refused outside a synthetic environment;
 *   * does the DTO refuse a phone number, a city or a source label in the body.
 */
import { describe, expect, it } from 'vitest';
import { P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import {
  checkP07ProofBinding, decodeP07ChannelProof, decodeP07ChannelSubmit, proofMethodAdmitted,
  P07_CONTACT_NAME_FALLBACK, p07ContactName, p07SourceCode,
} from '@fixlevelup/p03-contracts/p07';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';

const CONNECTION = '11111111-1111-4111-8111-111111111111';
const OTHER_CONNECTION = '22222222-2222-4222-8222-222222222222';
const DOCUMENT_VERSION = '33333333-3333-4333-8333-333333333333';
const EVIDENCE = '44444444-4444-4444-8444-444444444444';
const KEY = '55555555-5555-4555-8555-555555555555';

const context: P07ChannelContext = Object.freeze({
  provider: 'TG', connectionId: CONNECTION, subject: '700000001', environment: 'SYNTHETIC',
});

function proof(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    provider: 'TG', connectionId: CONNECTION, subject: '700000001', method: 'SYNTHETIC_TEST',
    number: '+15550100001', payloadSha256: 'a'.repeat(64),
    issuedAt: '2026-12-01T09:00:00.000Z',
    admission: { receivedAt: '2026-12-01T09:05:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: true },
    senderLink: { kind: 'SYNTHETIC', synthetic: true },
    ...overrides,
  };
}

function form(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appliance: { categoryId: '66666666-6666-4666-8666-666666666666' },
    fault: { faultIds: [], otherDescription: 'Synthetic fault' },
    address: { street: 'Synthetic street', building: '1' },
    noCall: true,
    consent: { documentVersionId: DOCUMENT_VERSION, evidenceRef: EVIDENCE },
    ...overrides,
  };
}

function submit(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { channel: context, proof: proof(), idempotencyKey: KEY, form: form(), ...overrides };
}

function decodeError(run: () => unknown): P05DecodeError {
  try { run(); } catch (error) { if (error instanceof P05DecodeError) { return error; } throw error; }
  throw new Error('Expected a decode error');
}

describe('P07 proof binding', () => {
  it('accepts a proof issued for this connection and account', () => {
    const decoded = decodeP07ChannelProof(proof());
    expect(checkP07ProofBinding(context, decoded)).toBeNull();
    expect(proofMethodAdmitted(context, decoded)).toBe(true);
  });

  it('refuses a proof of another connection, account or provider', () => {
    expect(checkP07ProofBinding(context, decodeP07ChannelProof(proof({ connectionId: OTHER_CONNECTION }))))
      .toBe('CONNECTION_MISMATCH');
    expect(checkP07ProofBinding(context, decodeP07ChannelProof(proof({ subject: '700000002' }))))
      .toBe('SUBJECT_MISMATCH');
    // A provider mismatch is a BINDING refusal, not a decode error: the proof is
    // well-formed, it simply was not issued for this connection's platform.
    expect(checkP07ProofBinding(context, decodeP07ChannelProof(proof({ provider: 'MAX' }))))
      .toBe('PROVIDER_MISMATCH');
    // ...and a method that does not belong to the provider is refused outright.
    expect(decodeError(() => decodeP07ChannelProof(proof({ provider: 'MAX', method: 'TG_CONTACT_REQUEST',
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '700000001', fromId: '700000001' } }))).code)
      .toBe('BAD_VALUE');
  });

  it('admits SYNTHETIC_TEST only in a synthetic environment', () => {
    const decoded = decodeP07ChannelProof(proof());
    const live: P07ChannelContext = { ...context, environment: 'LIVE' };
    expect(proofMethodAdmitted(live, decoded)).toBe(false);
    expect(proofMethodAdmitted(context, decoded)).toBe(true);
  });

  it('requires MAX Mini App evidence to name the same account as the proof', () => {
    const max: P07ChannelContext = { ...context, provider:'MAX', environment:'LIVE' };
    const senderLink = { kind:'MAX_MINIAPP_HMAC', hmacVerified:true, userId:max.subject } as const;
    const input = proof({ provider:'MAX', method:'MAX_MINIAPP_CONTACT', senderLink });
    const decoded = decodeP07ChannelProof(input);
    expect(proofMethodAdmitted(max, decoded)).toBe(true);
    const differentAccount = { ...senderLink, userId:'700000002' };
    expect(decodeError(() => decodeP07ChannelProof({ ...input, senderLink:differentAccount })).code).toBe('BAD_VALUE');
    expect(proofMethodAdmitted(max, { ...decoded, senderLink:differentAccount })).toBe(false);
  });

  it('refuses a reserved VK method and a mismatched sender link', () => {
    expect(decodeError(() => decodeP07ChannelProof(proof({ method: 'VK_MINIAPP_CONTACT' }))).code).toBe('BAD_VALUE');
    expect(decodeError(() => decodeP07ChannelProof(proof({
      method: 'TG_CONTACT_REQUEST', senderLink: { kind: 'SYNTHETIC', synthetic: true },
    }))).code).toBe('BAD_VALUE');
    // An unverified HMAC flag is never treated as verified.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      method: 'MAX_BOT_CONTACT', senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: false },
    }))).code).toBe('BAD_VALUE');
  });

  it('refuses a proof whose number belongs to a forwarded contact card (D20)', () => {
    // The proof must be of the SENDER's number. A Telegram contact card carries two
    // ids: `fromId` (who sent it) and `contactUserId` (whose number it is). A
    // forwarded card would prove the forwarded person's number while the message
    // came from someone else, so the two must agree.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      method: 'TG_CONTACT_REQUEST',
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '700000002', fromId: '700000001' },
    }))).code).toBe('BAD_VALUE');
    // ...and the sender must be the subject the connection authenticated.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      method: 'TG_CONTACT_REQUEST',
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '700000009', fromId: '700000009' },
    }))).code).toBe('BAD_VALUE');
    // The honest case is still accepted, so the refusals above are about the rule.
    const honest = decodeP07ChannelProof(proof({
      method: 'TG_CONTACT_REQUEST',
      senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '700000001', fromId: '700000001' },
    }));
    expect(honest.senderLink.kind).toBe('TG_USER_ID_MATCH');
  });

  it('decodes a stale proof so the DOMAIN answers CHANNEL_PROOF_STALE (§2.4)', () => {
    // `receivedAt > validUntil` is a well-formed proof with `fresh: false`; the
    // decoder must hand it to `requireProof`, which returns `409 CHANNEL_PROOF_STALE`.
    // Refusing it here would surface a `422 BAD_VALUE` instead and hide the domain
    // verdict behind a decoder error.
    const expired = decodeP07ChannelProof(proof({
      admission: { receivedAt: '2026-12-01T09:30:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: false },
    }));
    expect(expired.admission.fresh).toBe(false);
    expect(expired.admission.receivedAt).toBe('2026-12-01T09:30:00.000Z');
    // A small negative clock skew (`received < issued`) is stale too, not malformed.
    const skewed = decodeP07ChannelProof(proof({
      admission: { receivedAt: '2026-12-01T08:55:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: false },
    }));
    expect(skewed.admission.fresh).toBe(false);
  });

  it('refuses an impossible admission window, a lying fresh flag and a non-E.164 number', () => {
    // `fresh` must agree with the window it describes (`040:239`): here it claims
    // freshness while `receivedAt` precedes `issuedAt`.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      admission: { receivedAt: '2026-12-01T08:00:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: true },
    }))).code).toBe('BAD_VALUE');
    // ...and a proof inside its window that calls itself stale is just as contradictory.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      admission: { receivedAt: '2026-12-01T09:05:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: false },
    }))).code).toBe('BAD_VALUE');
    // A window that cannot exist: `issuedAt` is not strictly before `validUntil`.
    expect(decodeError(() => decodeP07ChannelProof(proof({
      issuedAt: '2026-12-01T09:15:00.000Z',
      admission: { receivedAt: '2026-12-01T09:15:00.000Z', validUntil: '2026-12-01T09:15:00.000Z', fresh: false },
    }))).code).toBe('BAD_VALUE');
    for (const number of ['15550100001', '+1555010', '+0', 'tel:+15550100001']) {
      expect(decodeError(() => decodeP07ChannelProof(proof({ number }))).code, number).toBe('BAD_FORMAT');
    }
  });
});

describe('P07 submit DTO', () => {
  it('decodes a complete submission', () => {
    const decoded = decodeP07ChannelSubmit(submit());
    expect(decoded.idempotencyKey).toBe(KEY);
    expect(decoded.form.noCall).toBe(true);
    expect(decoded.form.preferredWindows).toBeUndefined();
  });

  it('refuses trusted facts inside the form', () => {
    for (const field of ['provider', 'connectionId', 'subject', 'displayName', 'phone', 'cityId', 'sourceEntryId',
      'noCallReason', 'requestId'] as const) {
      const error = decodeError(() => decodeP07ChannelSubmit(submit({ form: form({ [field]: 'x' }) })));
      expect(error.code, field).toBe('UNKNOWN_FIELD');
      expect(error.path).toBe(`$.form.${field}`);
    }
  });

  it('refuses a consent act that reuses the document version id', () => {
    const error = decodeError(() => decodeP07ChannelSubmit(submit({
      form: form({ consent: { documentVersionId: DOCUMENT_VERSION, evidenceRef: DOCUMENT_VERSION } }),
    })));
    expect(error.code).toBe('BAD_VALUE');
  });

  it('refuses more than seven or overlapping visit windows', () => {
    const window = (hour: number) => ({ from: `2026-12-0${String(1 + Math.floor(hour / 24))}T${String(hour % 24).padStart(2, '0')}:00:00.000Z`,
      to: `2026-12-0${String(1 + Math.floor(hour / 24))}T${String((hour % 24) + 1).padStart(2, '0')}:00:00.000Z` });
    expect(decodeError(() => decodeP07ChannelSubmit(submit({
      form: form({ preferredWindows: Array.from({ length: 8 }, (_, index) => window(index * 2)) }),
    }))).code).toBe('OUT_OF_RANGE');
    expect(decodeError(() => decodeP07ChannelSubmit(submit({
      form: form({ preferredWindows: [window(9), window(9)] }),
    }))).code).toBe('BAD_VALUE');
    // A window longer than eight hours is semantic, not malformed.
    expect(decodeError(() => decodeP07ChannelSubmit(submit({
      form: form({ preferredWindows: [{ from: '2026-12-01T09:00:00.000Z', to: '2026-12-01T18:00:00.000Z' }] }),
    }))).code).toBe('VISIT_WINDOW_TOO_WIDE');
  });

  it('refuses a missing "do not call" decision instead of assuming one', () => {
    const withoutNoCall = form();
    delete withoutNoCall['noCall'];
    const error = decodeError(() => decodeP07ChannelSubmit(submit({ form: withoutNoCall })));
    expect(error.code).toBe('MISSING_FIELD');
  });
});

describe('P07 presentation helpers', () => {
  it('derives the source label from the trusted provider only', () => {
    expect(p07SourceCode('TG')).toBe('CHANNEL_TG');
    expect(p07SourceCode('VK')).toBe('CHANNEL_VK');
    expect(p07SourceCode('MAX')).toBe('CHANNEL_MAX');
  });

  it('falls back to the documented contact name instead of inventing one', () => {
    expect(p07ContactName(undefined)).toBe(P07_CONTACT_NAME_FALLBACK);
    expect(p07ContactName('   ')).toBe(P07_CONTACT_NAME_FALLBACK);
    expect(p07ContactName('Иван\u0000')).toBe(P07_CONTACT_NAME_FALLBACK);
    expect(p07ContactName('  Иван  ')).toBe('Иван');
  });
});
