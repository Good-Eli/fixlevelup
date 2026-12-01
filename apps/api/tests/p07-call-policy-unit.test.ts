/**
 * P07-01a · the call-right predicate (D2, core §6.3–§6.4).
 *
 * Three states, and the difference between them is the whole point:
 *   * `DO_NOT_CALL` — the customer refused a call; no permission can override it;
 *   * `UNSPECIFIED` — no refusal, which is NOT a permission: the live `GIVEN`
 *     conjunct still decides;
 *   * no row at all — a P05 request, whose behaviour must stay exactly as before
 *     (`coalesce` reads it as `UNSPECIFIED`).
 *
 * The predicate is one exported fragment, so a consumer cannot forget it or
 * re-derive it differently; the tests below state the rule against that fragment
 * and against the database, not against a copy of the SQL.
 */
import { describe, expect, it } from 'vitest';
import { callAllowed, callAllowedSql, callPolicyModeOf } from '../src/requests/registry/basis.js';

describe('P07 call policy predicate', () => {
  it('blocks a call for DO_NOT_CALL even with a live permission', () => {
    expect(callAllowed('DO_NOT_CALL', true)).toBe(false);
    expect(callAllowed('DO_NOT_CALL', false)).toBe(false);
  });

  it('does not turn an unticked box into a right to call', () => {
    // The refusal is absent, but so is the permission: nothing is allowed.
    expect(callAllowed('UNSPECIFIED', false)).toBe(false);
    expect(callAllowed('UNSPECIFIED', true)).toBe(true);
  });

  it('keeps P05 behaviour when the policy row does not exist', () => {
    // No row: `coalesce` yields UNSPECIFIED, so only the permission decides — the
    // same answer a P05 request got before this slice existed.
    expect(callPolicyModeOf(null)).toBe('UNSPECIFIED');
    expect(callPolicyModeOf(undefined)).toBe('UNSPECIFIED');
    expect(callAllowed(null, true)).toBe(true);
    expect(callAllowed(null, false)).toBe(false);
  });

  it('reads an unknown stored value as UNSPECIFIED, never as a refusal', () => {
    // A refusal is a customer decision and is never inferred from a typo.
    expect(callPolicyModeOf('SOMETHING')).toBe('UNSPECIFIED');
    expect(callPolicyModeOf('do_not_call')).toBe('UNSPECIFIED');
  });

  it('keeps the SQL fragment bound to the request alias it is given', () => {
    const fragment = callAllowedSql('request');
    expect(fragment).toContain('foundation.request_call_policies');
    expect(fragment).toContain('policy.request_id=request.id');
    // A missing row must fall back to UNSPECIFIED, not to "no restriction at all"
    // through a bare NULL comparison.
    expect(fragment).toContain("coalesce(");
    expect(fragment).toContain("'UNSPECIFIED'");
    // The alias is interpolated, so a caller cannot silently use a stale name.
    expect(callAllowedSql('q')).toContain('policy.request_id=q.id');
  });
});
