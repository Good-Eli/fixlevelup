/**
 * P07-02a · the calendar arithmetic and the closed vocabularies of the continuation
 * rules (docs/P07-02-CONTRACT.md §10, row `p07-continuation-unit`).
 *
 * WHY THIS FILE NEEDS A DATABASE. The contract requires ONE implementation of
 * "add N calendar months in UTC, clamping the day to the last day of the target month"
 * and names it explicitly: the application uses `foundation.p07_add_calendar_months`.
 * A TypeScript mirror of that rule would be a SECOND implementation of the exact rule
 * whose drift the contract warns about — `31 January + 1 month` must be the last day of
 * February in Б3, in Б3.1 and in Г3 alike. So the arithmetic is proved against the real
 * function on a real PostgreSQL, and the remaining cases here are the pure ones: the
 * policy validation, the two HMAC spaces of the journal, and the `OPEN` status set
 * against the workflow registry that owns it.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import {
  activityPolicyOf, DEFAULT_ACTIVITY_POLICY, fingerprintMatches, journalFingerprint, journalKey,
  OPEN_REQUEST_STATUSES,
} from '../src/requests/identity/continuation.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { ALL_STATUSES } from '../src/requests/workflow/registry.js';
import { randomBytes } from 'node:crypto';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}
const KEYS = ring();

p07DatabaseIntegration('P07-02 continuation unit', () => {
  let fixture: P07Fixture;
  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  /** `foundation.p07_add_calendar_months` on the caller's handle. */
  async function addMonths(client: PoolClient, source: string, months: number): Promise<string> {
    const { rows: [row] } = await client.query<{ at: Date }>(
      'SELECT foundation.p07_add_calendar_months($1::timestamptz,$2::integer) AS at', [source, months]);
    if (!row) { throw new Error('Missing calendar result'); }
    return row.at.toISOString();
  }

  it('clamps the day to the last day of the target month', async () => {
    await fixture.asRuntime(async (client) => {
      // 31 January + 1 month is the last day of February, never 3 March.
      expect(await addMonths(client, '2026-01-31T10:15:30.000Z', 1)).toBe('2026-02-28T10:15:30.000Z');
      // ...and in a leap year that is the 29th, without a special case.
      expect(await addMonths(client, '2028-01-31T10:15:30.000Z', 1)).toBe('2028-02-29T10:15:30.000Z');
      // 31 August + 6 months lands on the last day of February.
      expect(await addMonths(client, '2026-08-31T00:00:00.000Z', 6)).toBe('2027-02-28T00:00:00.000Z');
      // A month that is long enough keeps the day exactly.
      expect(await addMonths(client, '2026-01-15T08:00:00.000Z', 1)).toBe('2026-02-15T08:00:00.000Z');
      // 30 April + 1 month is 30 May: the clamp only applies when the day does not exist.
      expect(await addMonths(client, '2026-04-30T23:59:59.500Z', 1)).toBe('2026-05-30T23:59:59.500Z');
      // 29 February + 12 months is the last day of February in a non-leap year.
      expect(await addMonths(client, '2028-02-29T12:00:00.000Z', 12)).toBe('2029-02-28T12:00:00.000Z');
      // The sub-second part survives: the boundary is compared with T0 to the
      // microsecond. A `Date` keeps milliseconds only, so the exact value is read back
      // as text — truncating it in the test would hide a lost microsecond.
      const { rows: [exact] } = await client.query<{ at: string }>(`SELECT to_char(
          foundation.p07_add_calendar_months('2026-01-31T10:15:30.123456Z'::timestamptz,1)
            AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
      expect(exact?.at).toBe('2026-02-28T10:15:30.123456Z');
    });
  });

  it('computes in UTC, so a database timezone cannot move a boundary', async () => {
    await fixture.asRuntime(async (client) => {
      // A source instant near local midnight in a positive offset is the previous day in
      // UTC; the clamp must follow UTC, not the session zone.
      await client.query("SET LOCAL TimeZone='Europe/Moscow'");
      expect(await addMonths(client, '2026-01-31T21:30:00.000Z', 1)).toBe('2026-02-28T21:30:00.000Z');
      await client.query("SET LOCAL TimeZone='Pacific/Kiritimati'");
      expect(await addMonths(client, '2026-01-31T21:30:00.000Z', 1)).toBe('2026-02-28T21:30:00.000Z');
      await client.query("SET LOCAL TimeZone='America/Los_Angeles'");
      expect(await addMonths(client, '2026-01-31T21:30:00.000Z', 1)).toBe('2026-02-28T21:30:00.000Z');
    });
  });

  it('is monotone in the offset and returns NULL only for a NULL input', async () => {
    await fixture.asRuntime(async (client) => {
      let previous = '';
      for (const months of [1, 2, 6, 12, 60]) {
        const at = await addMonths(client, '2026-03-15T00:00:00.000Z', months);
        expect(at > previous).toBe(true);
        previous = at;
      }
      // STRICT: a NULL argument yields NULL rather than "now" — an unknown activity
      // must not silently become an immediate threshold.
      const { rows: [row] } = await client.query<{ at: Date | null }>(
        "SELECT foundation.p07_add_calendar_months(NULL::timestamptz, 6) AS at");
      expect(row?.at).toBeNull();
    });
  });

  it('validates the inactivity policy as an integer from 1 to 60 with a revision', () => {
    expect(activityPolicyOf(6, 'default-v1')).toEqual({ months: 6, revision: 'default-v1' });
    expect(DEFAULT_ACTIVITY_POLICY).toEqual({ months: 6, revision: 'default-v1' });
    for (const months of [0, -1, 61, 1.5, Number.NaN]) {
      expect(() => activityPolicyOf(months, 'default-v1')).toThrow();
    }
    for (const revision of ['', 'x'.repeat(97)]) {
      expect(() => activityPolicyOf(6, revision)).toThrow();
    }
    // The default is inside the accepted range, so a composition without a setting is
    // not a silent way to disable the threshold.
    expect(() => activityPolicyOf(DEFAULT_ACTIVITY_POLICY.months, DEFAULT_ACTIVITY_POLICY.revision)).not.toThrow();
  });

  it('keeps the key digest and the intent fingerprint in separate HMAC spaces', () => {
    const scope = 'C:connection:subject';
    const key = journalKey(KEYS, 'CONTINUE_HISTORY', scope, 'key-1');
    const fingerprint = journalFingerprint(KEYS, 'CONTINUE_HISTORY', scope, { numberDigest: 'aa' });
    expect(key.keyDigest).toHaveLength(32);
    expect(fingerprint.fingerprint).toHaveLength(32);
    // The two spaces must not collide: a leaked key digest cannot be replayed as an
    // intent fingerprint, which is why they are different namespaces of the same key.
    expect(key.keyDigest.equals(fingerprint.fingerprint)).toBe(false);
    // The digest is stable for the same triple and changes with the operation and scope.
    expect(journalKey(KEYS, 'CONTINUE_HISTORY', scope, 'key-1').keyDigest.equals(key.keyDigest)).toBe(true);
    expect(journalKey(KEYS, 'REPLACE_NUMBER', scope, 'key-1').keyDigest.equals(key.keyDigest)).toBe(false);
    expect(journalKey(KEYS, 'CONTINUE_HISTORY', 'C:other:subject', 'key-1').keyDigest.equals(key.keyDigest)).toBe(false);
  });

  it('verifies a fingerprint only for the same intent', () => {
    const scope = 'C:connection:subject';
    const intent = { numberDigest: 'aa' };
    const { keyId, fingerprint } = journalFingerprint(KEYS, 'CONTINUE_HISTORY', scope, intent);
    expect(fingerprintMatches(KEYS, 'CONTINUE_HISTORY', scope, keyId, intent, fingerprint)).toBe(true);
    // Different content under the same key is a conflict, not a replay (§3.7).
    expect(fingerprintMatches(KEYS, 'CONTINUE_HISTORY', scope, keyId, { numberDigest: 'bb' }, fingerprint))
      .toBe(false);
    // A malformed stored value is never accepted.
    expect(fingerprintMatches(KEYS, 'CONTINUE_HISTORY', scope, keyId, intent, Buffer.alloc(31))).toBe(false);
    // An unknown key id is a refusal, not a throw that would surface as 503.
    expect(fingerprintMatches(KEYS, 'CONTINUE_HISTORY', scope, 'missing-key', intent, fingerprint)).toBe(false);
  });

  it('derives the OPEN set from the workflow vocabulary, minus the two terminal statuses', () => {
    // §3.1: `OPEN` is `REQUEST_STATUSES` minus `CLOSED` and `CANCELLED`. A status added
    // to the registry without a decision here would silently change Б2, so the set is
    // asserted as a DIFFERENCE rather than as a hand-kept list.
    expect([...OPEN_REQUEST_STATUSES]).toEqual(ALL_STATUSES.filter((status) =>
      status !== 'CLOSED' && status !== 'CANCELLED'));
    expect(OPEN_REQUEST_STATUSES).not.toContain('CLOSED');
    expect(OPEN_REQUEST_STATUSES).not.toContain('CANCELLED');
    expect(OPEN_REQUEST_STATUSES.length).toBe(ALL_STATUSES.length - 2);
  });
});
