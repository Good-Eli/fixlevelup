/**
 * P07-03 · a client phone binding never replaces the phone-service basis
 * (docs/P07-03-CONTRACT.md §4.5, D73).
 *
 * `BindPhoneRequestEndpoint` writes `request_channel_origins` with `created_event_id`
 * set, so a request a manager entered by phone acquires an origin. The basis resolver
 * used to pick `CHANNEL` for ANY origin before looking at the manual evidence, which
 * meant a customer's messenger binding silently became the basis of the staff service
 * and the authoritative `manualEvidence` re-check was never reached. These tests pin the
 * order and both halves of the answer: the basis stays MANUAL, and the client access is
 * reported beside it as its own fact.
 *
 * The driver is scripted: each statement is matched by a marker, and an unexpected one
 * fails loudly, so the test also proves WHICH branch ran.
 */
import { describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { resolveStaffBasis } from '../src/requests/intake/basis.js';
import type { StaffEvidencePort } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';

const REQUEST_ID = '00000000-0000-4000-8000-0000000000a1';
const EVIDENCE_ID = '00000000-0000-4000-8000-0000000000e1';
const ENDPOINT_ID = '00000000-0000-4000-8000-0000000000c1';
const IDENTITY_ID = '00000000-0000-4000-8000-0000000000d1';
const CONSENT_ID = '00000000-0000-4000-8000-0000000000f1';
const EVENT_ID = '00000000-0000-4000-8000-0000000000a9';
const EVIDENCE_MS = Date.parse('2026-12-02T09:30:00.000Z');

interface Fake {
  readonly client: PoolClient;
  readonly statements: readonly string[];
}

/**
 * `manual` decides whether the request has a MANUAL_INTAKE row, `origin` whether it has
 * a channel origin (`createdEventId` null reproduces an A1/baseline chain), and `live`
 * is what the registry predicate answers for a channel request.
 */
function fakeClient(input: { readonly manual: boolean; readonly origin: 'A3' | 'A1' | 'NONE';
  readonly live?: boolean }): Fake {
  const statements: string[] = [];
  const query = (sql: string) => {
    statements.push(sql);
    if (sql.includes('SELECT true AS present') && sql.includes('foundation.request_staff_evidence')) {
      return Promise.resolve({ rowCount: input.manual ? 1 : 0, rows: input.manual ? [{ present: true }] : [] });
    }
    if (sql.includes('SELECT id,procedure_revision,valid_until')) {
      return Promise.resolve({ rowCount: 1, rows: [{ id: EVIDENCE_ID, procedure_revision: 'synthetic-procedure',
        valid_until: new Date(EVIDENCE_MS) }] });
    }
    // The registry predicate is asked first: its SQL embeds the channel branch too.
    if (sql.includes('AS live FROM foundation.requests')) {
      return Promise.resolve({ rowCount: 1, rows: [{ live: input.live ?? false }] });
    }
    if (sql.includes('FROM foundation.request_channel_origins')) {
      return Promise.resolve({ rowCount: input.origin === 'NONE' ? 0 : 1, rows: input.origin === 'NONE' ? []
        : [{ endpoint_id: ENDPOINT_ID, identity_id: IDENTITY_ID, consent_id: CONSENT_ID,
          created_event_id: input.origin === 'A3' ? EVENT_ID : null }] });
    }
    if (sql.includes('clock_timestamp() AS now')) {
      return Promise.resolve({ rowCount: 1, rows: [{ now: new Date(EVIDENCE_MS - 60_000) }] });
    }
    throw new Error(`Unexpected query: ${sql}`);
  };
  return { client: { query } as unknown as PoolClient, statements };
}

/** The reviewed procedure port: it confirms exactly the row the resolver read. */
const port: StaffEvidencePort = {
  verify: () => Promise.resolve(undefined),
  isCurrent: () => Promise.resolve(true),
};

async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

describe('P07-03 staff basis: a client binding is not a basis', () => {
  it('keeps MANUAL when A3 added an origin, and reports the client access beside it', async () => {
    const { client, statements } = fakeClient({ manual: true, origin: 'A3' });
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, port, true);
    // The manual basis survives the binding: live evidence, with its own expiry.
    expect(basis.historical).toBe(true);
    expect(basis.current).toBe(true);
    expect(basis.manualEvidence).toEqual({ id: EVIDENCE_ID, procedureRevision: 'synthetic-procedure',
      validUntil: new Date(EVIDENCE_MS) });
    // A CHANNEL answer would have said `null` here, which is the whole difference.
    expect(basis.expiresAtMs).toBe(EVIDENCE_MS);
    // The client door is a SEPARATE fact, not the basis (§4.5).
    expect(basis.clientAccess).toEqual({ endpointId: ENDPOINT_ID, identityId: IDENTITY_ID,
      consentId: CONSENT_ID, createdEventId: EVENT_ID });
    expect(Object.isFrozen(basis.clientAccess)).toBe(true);
    // Proof of the branch: the manual evidence row was read, the channel predicate was not.
    expect(statements.some((sql) => sql.includes('SELECT id,procedure_revision,valid_until'))).toBe(true);
    expect(statements.some((sql) => sql.includes('AS live FROM foundation.requests'))).toBe(false);
  });

  it('does not resurrect a stale manual basis as a live channel basis', async () => {
    // Without the trusted port the manual row is not a verdict. Before the fix the origin
    // branch answered `historical: true` here, because it never looked at the evidence.
    const { client, statements } = fakeClient({ manual: true, origin: 'A3', live: true });
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, undefined, true);
    expect(basis.historical).toBe(false);
    expect(basis.current).toBe(false);
    // Still restricted, never NOT_FOUND: the request keeps its reviewed basis.
    expect(basis.manualEvidence).toBeDefined();
    expect(basis.expiresAtMs).toBe(EVIDENCE_MS);
    expect(basis.clientAccess).toBeDefined();
    expect(statements.some((sql) => sql.includes('AS live FROM foundation.requests'))).toBe(false);
  });

  it('takes the MANUAL liveness verdict, not the channel one, when both exist', async () => {
    // The port says the reviewed procedure is no longer current while the channel
    // predicate says the origin is live. The basis must follow the MANUAL verdict: that
    // is the authoritative re-check `crmBasisAtDecision` performs on `manualEvidence`.
    const { client, statements } = fakeClient({ manual: true, origin: 'A3', live: true });
    const revoked: StaffEvidencePort = { verify: () => Promise.resolve(undefined),
      isCurrent: () => Promise.resolve(false) };
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, revoked, true);
    expect(basis.historical).toBe(false);
    expect(basis.current).toBe(false);
    expect(basis.manualEvidence).toBeDefined();
    expect(await basis.historicalLive()).toBe(false);
    expect(await basis.recheck()).toBe(false);
    expect(statements.some((sql) => sql.includes('AS live FROM foundation.requests'))).toBe(false);
  });

  it('resolves CHANNEL only where the origin IS the basis, and reports no manual evidence', async () => {
    const { client, statements } = fakeClient({ manual: false, origin: 'A1', live: true });
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, port, true);
    expect(basis.historical).toBe(true);
    expect(basis.manualEvidence).toBeUndefined();
    expect(basis.expiresAtMs).toBeNull();
    // An A1 origin names no creating event, so it opens no client access of its own.
    expect(basis.clientAccess).toBeUndefined();
    expect(statements.some((sql) => sql.includes('AS live FROM foundation.requests'))).toBe(true);
  });

  it('reports a client access without manual evidence when only A3 founded the request', async () => {
    // A phone request with a bound endpoint but no manual row is still readable: the
    // registry predicate decides, and the client door is reported beside it.
    const { client } = fakeClient({ manual: false, origin: 'A3', live: false });
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, port, true);
    expect(basis.historical).toBe(false);
    expect(basis.manualEvidence).toBeUndefined();
    expect(basis.clientAccess).toMatchObject({ createdEventId: EVENT_ID });
  });

  it('refuses a request with no reviewed basis at all', async () => {
    const { client } = fakeClient({ manual: false, origin: 'NONE' });
    expect(await refusalOf(() => resolveStaffBasis(client, { id: REQUEST_ID }, undefined, port, true)))
      .toBe('NOT_FOUND');
  });

  it('never asks a pre-P07 profile for the origin table', async () => {
    // The profile flag gates the query itself: an S3 schema has no such table.
    const { client, statements } = fakeClient({ manual: true, origin: 'NONE' });
    const basis = await resolveStaffBasis(client, { id: REQUEST_ID }, undefined, port, false);
    expect(basis.historical).toBe(true);
    expect(basis.clientAccess).toBeUndefined();
    expect(statements.some((sql) => sql.includes('FROM foundation.request_channel_origins'))).toBe(false);
  });
});
