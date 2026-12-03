/**
 * P07-03b · the queue, the code, the conversion and the phone invitation, against a
 * real P07 database (docs/P07-03-CONTRACT.md §3, §4, §6 «03b»).
 *
 * The tests drive `intake/preliminary.ts` under the RUNTIME role inside real
 * transactions, because the failures worth proving here are "does the schema, under the
 * runtime's column grants, allow this step" and "does the deferred guard refuse this
 * half-aggregate" — both invisible to a mocked test.
 *
 * The tests open the real quota and disclosure transactions separately and use the
 * manual request writer fixture where a live P05 authorization context is unavailable.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createConnection, createEndpoint, createIdentity, createProof, createRequestWithEvent,
  p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import {
  channelContext, channelProof, createDraftBasis, createFormSession, durableQuota,
  harness, invitationCounter,  phoneRequestWriter, refusalOf, sampleDraft,
  syntheticNumber, ENVIRONMENT,
} from './p07-preliminary-fixture.js';
import type { DraftBasis, PreliminaryHarness } from './p07-preliminary-fixture.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import {
  bindPhoneEndpoint, cancelPhoneLink, cancelPreliminary, confirmPhoneCallback, createPreliminary, issuePhoneLink,
  listPreliminary, matchPreliminary, redeemPreliminary,
  spendMatchQuota,
} from '../src/requests/intake/preliminary.js';
import type { ConvertedRequestWriter, MatchInput, PreliminaryPorts, RedeemInput } from
  '../src/requests/intake/preliminary.js';
import { deny } from '../src/requests/intake/errors.js';
import { codeDigestFor } from '../src/requests/crypto/preliminary-envelope.js';
import { requestRepresentation, writeEffect } from '../src/requests/intake/effects.js';
import { requestRow, updateRequestRow } from '../src/requests/intake/store.js';
import { numberDigest } from '../src/requests/identity/number.js';
import { bindEndpoint } from './p07-fixture.js';

vi.mock('node:crypto', { spy: true });

p07DatabaseIntegration('P07-03b self-call code and phone request', () => {
  let fixture: P07Fixture;
  let basis: DraftBasis;
  let tg: ConnectionRow;
  let h: PreliminaryHarness;

  beforeAll(async () => {
    fixture = await startP07Database();
    basis = await createDraftBasis(fixture);
    tg = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    h = harness(fixture, basis);
  });
  afterAll(async () => { await fixture.close(); });

  async function create(options: {
    readonly key?: string; readonly sessionId?: string; readonly evidenceRef?: string;
    readonly draft?: ReturnType<typeof sampleDraft>;
    readonly ports?: PreliminaryPorts;
  } = {}) {
    const owner = await createFormSession(fixture);
    return await fixture.asRuntime((client) => createPreliminary(client, options.ports ?? h.ports(), {
      key: options.key ?? randomUUID(),
      sessionId: options.sessionId ?? owner.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      draft: options.draft ?? sampleDraft(fixture, options.evidenceRef ?? owner.consentId, basis.categoryId) }));
  }

  async function queue(cityId = fixture.cityId) {
    return await fixture.asRuntime((client) => listPreliminary(client, h.ports(),
      { cityId, limit: 50 }));
  }

  async function match(input: MatchInput, ports = h.ports()) {
    if (input.cityId.toLowerCase() !== fixture.cityId) { return deny('NOT_FOUND'); }
    if (!await fixture.asRuntime((client) => spendMatchQuota(client, ports, input))) { return deny('QUOTA'); }
    return await fixture.asRuntime((client) => matchPreliminary(client, ports, input)) ?? deny('NOT_FOUND');
  }

  /* ------------------------------------------------------------------ */
  /* Create                                                              */
  /* ------------------------------------------------------------------ */

  it('reserves one live plaintext code across accepted key IDs', async () => {
    vi.mocked(randomInt).mockImplementationOnce(() => 0).mockImplementationOnce(() => 123);
    const first = await create();
    expect(first.code).toBe('A123');
    const rotated = h.ports({ ring: { ...h.ring, activePreliminaryCodeKeyId: 'code-2025-12' } });
    vi.mocked(randomInt).mockImplementationOnce(() => 0).mockImplementationOnce(() => 123)
      .mockImplementationOnce(() => 0).mockImplementationOnce(() => 124);
    expect((await create({ ports: rotated })).code).toBe('A124');
  });

  it('retries a digest whose expired code still occupies the unique index', async () => {
    vi.mocked(randomInt).mockImplementationOnce(() => 0).mockImplementationOnce(() => 125);
    const first = await create({ ports: h.ports({ codeTtlMs: 1 }) });
    expect(first.code).toBe('A125');
    await fixture.runtime.query('SELECT pg_sleep(0.01)');
    vi.mocked(randomInt).mockImplementationOnce(() => 0).mockImplementationOnce(() => 125)
      .mockImplementationOnce(() => 0).mockImplementationOnce(() => 126);
    expect((await create()).code).toBe('A126');
  });

  it('saves the draft, seals it beyond recovery and issues one live D11 code', async () => {
    const created = await create();
    // D11: one letter and three digits, read aloud over the phone.
    expect(created.code).toMatch(/^[A-Z][0-9]{3}$/u);
    expect(created.replayed).toBe(false);
    expect(created.version).toBe(1);
    const state = await fixture.basis(async (client) => (await client.query<{ code_state: string;
      bytes: Buffer }>(`SELECT c.state AS code_state, p.ciphertext AS bytes
        FROM foundation.intake_call_codes c
        JOIN foundation.intake_preliminary_payloads p ON p.preliminary_id=c.preliminary_id
        WHERE c.preliminary_id=$1`, [created.preliminaryId])).rows[0]);
    expect(state?.code_state).toBe('ISSUED');
    // The plaintext never reaches the row: the sealed bytes contain neither the fault
    // text nor the address, which are the two markers of this synthetic draft.
    const bytes = state?.bytes ?? Buffer.alloc(0);
    expect(bytes.includes(Buffer.from('Синтетическая неисправность', 'utf8'))).toBe(false);
    expect(bytes.includes(Buffer.from('Синтетическая улица', 'utf8'))).toBe(false);
    expect(bytes.length).toBeGreaterThan(0);
  });

  it('replays the same key without a second draft, a second code or a plaintext code', async () => {
    const owner = await createFormSession(fixture);
    const key = randomUUID();
    const first = await create({ key, sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const again = await create({ key, sessionId: owner.sessionId, evidenceRef: owner.consentId });
    expect(again.preliminaryId).toBe(first.preliminaryId);
    expect(again.replayed).toBe(true);
    // The secret is shown once: a replay answers the code window, never the code.
    expect(again.code).toBe('');
    expect(again.expiresAt).toBe(first.expiresAt);
    const counts = await fixture.basis(async (client) => (await client.query<{ drafts: number;
      codes: number }>(`SELECT
        (SELECT count(*)::int FROM foundation.intake_preliminary_requests WHERE id=$1) AS drafts,
        (SELECT count(*)::int FROM foundation.intake_call_codes WHERE preliminary_id=$1) AS codes`,
    [first.preliminaryId])).rows[0]);
    expect(counts).toEqual({ drafts: 1, codes: 1 });
  });

  it('refuses a reused key with a different draft before any effect', async () => {
    const owner = await createFormSession(fixture);
    const key = randomUUID();
    const first = await create({ key, sessionId: owner.sessionId, evidenceRef: owner.consentId });
    // Same key, different fault text: a different intent, so a reused key.
    const code = await refusalOf(async () => await fixture.asRuntime((client) =>
      createPreliminary(client, h.ports(), { key, sessionId: owner.sessionId,
        sessionRecheck: () => Promise.resolve(new Date()),
        draft: { ...sampleDraft(fixture, owner.consentId, basis.categoryId), fault: { otherDescription: 'Другая поломка' } } })));
    expect(code).toBe('IDEMPOTENCY_KEY_REUSED');
    const drafts = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM foundation.intake_preliminary_requests WHERE id=$1',
      [first.preliminaryId])).rows[0]?.n);
    expect(drafts).toBe(1);
  });

  it('refuses a draft whose named consent act is not the live one', async () => {
    const owner = await createFormSession(fixture);
    const body = sampleDraft(fixture, owner.consentId, basis.categoryId);
    // A superseded document version is not a basis.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      createPreliminary(client, h.ports(), { key: randomUUID(), sessionId: owner.sessionId,
        sessionRecheck: () => Promise.resolve(new Date()),
        draft: { ...body, consent: { ...body.consent, documentVersionId: randomUUID() } } }))))
      .toBe('CONSENT_REQUIRED');
    // A consent act that does not exist under this session is not a basis either.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      createPreliminary(client, h.ports(), { key: randomUUID(), sessionId: owner.sessionId,
        sessionRecheck: () => Promise.resolve(new Date()),
        draft: { ...body, consent: { ...body.consent, evidenceId: randomUUID() } } }))))
      .toBe('CONSENT_REQUIRED');
  });

  it('refuses contact fields and invalid visit windows before writing a draft', async () => {
    const owner = await createFormSession(fixture);
    const draft = sampleDraft(fixture, owner.consentId, basis.categoryId);
    const tryDraft = (body: typeof draft) => refusalOf(() => create({
      sessionId: owner.sessionId, evidenceRef: owner.consentId, draft: body,
    }));
    const topLevel = { ...draft, phone: '+12025550006' };
    // D69: the dedicated scan refuses a contact field before the draft is sealed, and
    // it walks the whole tree — a nested one is the same leak as a top-level one.
    expect(await tryDraft(topLevel)).toBe('UNPROCESSABLE');
    expect(await tryDraft({ ...draft, address: { street: 'Тестовая улица', building: '1', name: 'Клиент' } }))
      .toBe('UNPROCESSABLE');
    // A nested contact key under a container the closed DTO does not know is refused by
    // the DTO first; the scan is defence in depth for containers it DOES accept. Either
    // way nothing is written, which is the property that matters here.
    const nested = { ...draft, fault: { faultIds: [], meta: { contactName: 'Клиент' } } };
    expect(await tryDraft(nested)).not.toBe('NONE');
    // Nothing above wrote a draft: every attempt was refused before the seal. This is
    // asserted BEFORE the lawful-draft attempt below, which is expected to succeed.
    expect((await fixture.migrator.query('SELECT 1 FROM foundation.intake_preliminary_contexts WHERE session_id=$1',
      [owner.sessionId])).rowCount).toBe(0);
    // A lawful address is NOT a contact field: D69's list is deliberately narrower than
    // P05's, because a repair draft must be able to carry the address.
    expect(await tryDraft({ ...draft, address: { street: 'Тестовая улица', building: '1' } }))
      .not.toBe('UNPROCESSABLE');
  });

  /* ------------------------------------------------------------------ */
  /* List                                                                */
  /* ------------------------------------------------------------------ */

  it('shows the minimal projection with its strong validator and retention', async () => {
    const created = await create();
    const page = await queue();
    const item = page.items.find((row) => row.preliminaryId === created.preliminaryId);
    expect(item).toBeDefined();
    // Exactly the contract's fields: no code, no name, no phone, no address, no draft.
    expect(Object.keys(item ?? {}).sort()).toEqual(['cityId', 'createdAt', 'preliminaryId',
      'purgeAfter', 'state', 'version']);
    expect(item?.version).toBe(1);
    // `purgeAfter` is the draft retention, NOT the much shorter code window.
    expect(Date.parse(item?.purgeAfter ?? '')).toBeGreaterThan(Date.parse(created.expiresAt));
  });

  it('never shows another city, a cancelled draft or a converted one', async () => {
    const created = await create();
    expect((await queue(randomUUID())).items).toHaveLength(0);
    await fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, staffId: fixture.staffId, key: randomUUID(),
      reason: 'CLIENT_DECLINED', ifMatch: 1 }));
    expect((await queue()).items.some((row) => row.preliminaryId === created.preliminaryId))
      .toBe(false);
  });

  it('pages with a stable cursor instead of an offset', async () => {
    for (let index = 0; index < 3; index += 1) { await create(); }
    const first = await fixture.asRuntime((client) => listPreliminary(client, h.ports(),
      { cityId: fixture.cityId, limit: 2 }));
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeDefined();
    const second = await fixture.asRuntime((client) => listPreliminary(client, h.ports(),
      first.nextCursor === undefined ? { cityId: fixture.cityId, limit: 2 }
        : { cityId: fixture.cityId, limit: 2, cursor: first.nextCursor }));
    const seen = new Set(first.items.map((row) => row.preliminaryId));
    for (const row of second.items) { expect(seen.has(row.preliminaryId)).toBe(false); }
  });

  it('refuses a cursor issued for another city or another page size', async () => {
    for (let index = 0; index < 3; index += 1) { await create(); }
    const first = await fixture.asRuntime((client) => listPreliminary(client, h.ports(),
      { cityId: fixture.cityId, limit: 2 }));
    const cursor = first.nextCursor ?? '';
    expect(cursor).not.toBe('');
    const page = async (input: { cityId: string; limit: number; cursor?: string }) =>
      await refusalOf(async () => await fixture.asRuntime((client) =>
        listPreliminary(client, h.ports(), input)));
    // The same queue and page size resumes the page.
    expect(await page({ cityId: fixture.cityId, limit: 2, cursor })).toBe('NONE');
    // A cursor of ANOTHER city must not be accepted: it would resume at a position of
    // a different, unauthorized volume.
    expect(await page({ cityId: randomUUID(), limit: 2, cursor })).toBe('INVALID_REQUEST');
    // The page size is part of the scope too: a different size means a different page.
    expect(await page({ cityId: fixture.cityId, limit: 3, cursor })).toBe('INVALID_REQUEST');
    // A tampered or truncated cursor is a client error, never a silent first page.
    const parts = cursor.split('~');
    const forged = [parts[0], parts[1], 'f'.repeat(32)].join('~');
    expect(await page({ cityId: fixture.cityId, limit: 2, cursor: forged })).toBe('INVALID_REQUEST');
    expect(await page({ cityId: fixture.cityId, limit: 2, cursor: cursor.slice(0, -1) }))
      .toBe('INVALID_REQUEST');
    expect(await page({ cityId: fixture.cityId, limit: 2, cursor: 'not-a-cursor' }))
      .toBe('INVALID_REQUEST');
  });

  /* ------------------------------------------------------------------ */
  /* Match                                                               */
  /* ------------------------------------------------------------------ */

  it('discloses the draft only to a live code, and audits before it does', async () => {
    const created = await create();
    const matched = await match({ staffId: fixture.staffId, cityId: fixture.cityId, code: created.code });
    expect(matched.preliminaryId).toBe(created.preliminaryId);
    expect(matched.draft.fault).toEqual({ faultIds: [], otherDescription: 'Синтетическая неисправность' });
    const attempts = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM foundation.intake_preliminary_match_attempts
       WHERE preliminary_id=$1 AND outcome='FOUND'`, [created.preliminaryId])).rows[0]?.n);
    expect(attempts).toBeGreaterThanOrEqual(1);
  });

  it('is repeatable: the same code matches again and each match is audited', async () => {
    const created = await create();
    const input = { staffId: fixture.staffId, cityId: fixture.cityId, code: created.code };
    const first = await match(input);
    const second = await match(input);
    expect(second.preliminaryId).toBe(first.preliminaryId);
    // The code is NOT consumed by a match: it stays claimable for the conversion.
    const state = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.intake_call_codes WHERE preliminary_id=$1',
      [created.preliminaryId])).rows[0]?.state);
    expect(state).toBe('ISSUED');
    const audited = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM foundation.intake_preliminary_match_attempts
       WHERE preliminary_id=$1`, [created.preliminaryId])).rows[0]?.n);
    expect(audited).toBeGreaterThanOrEqual(2);
  });

  it('answers one neutral NOT_FOUND for a wrong, malformed, unknown-city or spent code', async () => {
    const created = await create();
    const matchOf = async (code: string, cityId = fixture.cityId) =>
      await refusalOf(() => match({ staffId: fixture.staffId, cityId, code }));
    // A wrong code, a code of the wrong SHAPE and a code offered from an unknown city
    // are indistinguishable: none of them says whether the code exists.
    expect(await matchOf(created.code === 'Z999' ? 'Z998' : 'Z999')).toBe('NOT_FOUND');
    expect(await matchOf('ZZZZZZ')).toBe('NOT_FOUND');
    expect(await matchOf(created.code, randomUUID())).toBe('NOT_FOUND');
    // The draft's own city still answers the live code, so the refusals above were not
    // a broken lookup.
    expect(await matchOf(created.code)).toBe('NONE');
    // A cancelled draft's code is dead too.
    await fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, staffId: fixture.staffId, key: randomUUID(),
      reason: 'CLIENT_DECLINED', ifMatch: 1 }));
    expect(await matchOf(created.code)).toBe('NOT_FOUND');
  });

  it('commits both match buckets and keeps the neutral miss audit', async () => {
    const input = { staffId: fixture.staffId, cityId: fixture.cityId, code: 'invalid' };
    const quotaCounts = async (staffId = input.staffId) => await fixture.basis(async (client) =>
      (await client.query<{ total: number }>(`SELECT sum(counter)::int AS total
        FROM foundation.intake_call_throttle_buckets WHERE (bucket_type,bucket_key)
          IN (('MATCH_STAFF',$1),('MATCH_CITY',$2)) GROUP BY bucket_type ORDER BY bucket_type`,
      [staffId, input.cityId])).rows.map((entry) => entry.total));
    const misses = async () => await fixture.basis(async (client) =>
      (await client.query<{ count: number }>(`SELECT count(*)::int AS count
        FROM foundation.intake_preliminary_match_attempts
        WHERE staff_id=$1 AND city_id=$2 AND outcome='NOT_FOUND' AND preliminary_id IS NULL`,
      [input.staffId, input.cityId])).rows[0]?.count ?? 0);
    const before = await quotaCounts();
    const missedBefore = await misses();
    expect(await refusalOf(() => match(input))).toBe('NOT_FOUND');
    expect(await misses()).toBe(missedBefore + 1);
    const limited = h.ports({ limits: { issueSource: null, issueGlobal: null, matchStaff: 0,
      matchCity: null, invitationIssue: null, invitationRedeem: null } });
    expect(await refusalOf(() => match({ ...input, cityId: input.cityId.toUpperCase() }, limited))).toBe('QUOTA');
    expect(await misses()).toBe(missedBefore + 1);
    expect(await quotaCounts()).toEqual([0, 1].map((index) => (before[index] ?? 0) + 2));

    // A failing append-only audit rolls back T_match; its quota has committed already.
    const badStaff = randomUUID();
    await expect(match({ ...input, staffId: badStaff })).rejects.toMatchObject({ code: '23503' });
    expect(await quotaCounts(badStaff)).toEqual([(before[0] ?? 0) + 3, 1]);

    // A failure in the city bucket statement rolls back the staff bucket too.
    const unusedStaff = randomUUID();
    await expect(fixture.asRuntime((client) => spendMatchQuota(client, h.ports(),
      { staffId: unusedStaff, cityId: '' }))).rejects.toMatchObject({ code: '23514' });
    expect(await quotaCounts(unusedStaff)).toEqual([(before[0] ?? 0) + 3]);
  });

  it('finds a code written under a key the ring still accepts after a rotation', async () => {
    const created = await create();
    // The SAME ring, rotated: the old key stays in it, so the old digest still verifies.
    const rotated = h.ports({ ring: { ...h.ring, activePreliminaryCodeKeyId: 'code-2025-12' } });
    const matched = await match({ staffId: fixture.staffId, cityId: fixture.cityId, code: created.code }, rotated);
    expect(matched.preliminaryId).toBe(created.preliminaryId);
  });

  it('refuses to disclose either draft when historical keys reserved the same plaintext', async () => {
    const first = await create();
    const keyId = 'code-2025-12';
    const rotated = h.ports({ ring: { ...h.ring, activePreliminaryCodeKeyId: keyId } });
    const second = await create({ ports: rotated });
    const duplicate = codeDigestFor(h.ring, keyId, first.code);
    expect(duplicate).toBeDefined();
    await fixture.basis(async (client) => {
      await client.query('ALTER TABLE foundation.intake_call_codes DISABLE TRIGGER intake_call_codes_guard');
      await client.query('UPDATE foundation.intake_call_codes SET code_hash=$2 WHERE preliminary_id=$1',
        [second.preliminaryId, duplicate]);
      // The UPDATE queues the DEFERRED consumption guard, and PostgreSQL refuses DDL on a
      // table with pending trigger events. Resolving them first also validates the row,
      // which is fine: this test corrupts the hash, not the state.
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query('ALTER TABLE foundation.intake_call_codes ENABLE TRIGGER intake_call_codes_guard');
    });
    expect(await refusalOf(() => match({ staffId: fixture.staffId, cityId: fixture.cityId, code: first.code }, rotated)))
      .toBe('NOT_FOUND');
  });

  /* ------------------------------------------------------------------ */
  /* Cancel                                                              */
  /* ------------------------------------------------------------------ */

  it('cancels an OPEN draft, kills its code and refuses a stale If-Match', async () => {
    const created = await create();
    // A stale validator is refused before any effect.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      cancelPreliminary(client, h.ports(), { preliminaryId: created.preliminaryId,
        staffId: fixture.staffId, key: randomUUID(), reason: 'CLIENT_DECLINED', ifMatch: 7 }))))
      .toBe('PRECONDITION_FAILED');
    const cancelled = await fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, staffId: fixture.staffId, key: randomUUID(),
      reason: 'CLIENT_DECLINED', ifMatch: 1 }));
    expect(cancelled.state).toBe('CANCELLED');
    const code = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.intake_call_codes WHERE preliminary_id=$1',
      [created.preliminaryId])).rows[0]?.state);
    // The code dies with the draft in the same transaction.
    expect(code).toBe('CANCELLED');
    // A second cancel is a conflict, not a silent success.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      cancelPreliminary(client, h.ports(), { preliminaryId: created.preliminaryId,
        staffId: fixture.staffId, key: randomUUID(), reason: 'CLIENT_DECLINED', ifMatch: 2 }))))
      .toBe('CONFLICT');
  });

  it('serializes a cancelling retry and binds the original validator to its key', async () => {
    const created = await create();
    const key = randomUUID();
    const cancel = (ifMatch = 1) => fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, staffId: fixture.staffId, key, reason: 'CLIENT_DECLINED', ifMatch }));
    const results = await Promise.all([cancel(), cancel()]);
    expect(results.filter((result) => result.replayed)).toHaveLength(1);
    expect(results.every((result) => result.state === 'CANCELLED' && result.version === 2)).toBe(true);
    expect(await refusalOf(() => cancel(2))).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('restricts CancelPreliminary reason to fixed codes in both application and database', async () => {
    const created = await create();
    for (const badReason of ['', 'synthetic', 'client_declined', 'Иван +79990001122']) {
      expect(await refusalOf(() => fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
        preliminaryId: created.preliminaryId, staffId: fixture.staffId, key: randomUUID(),
        reason: badReason, ifMatch: 1 })))).toBe('INVALID_REQUEST');
    }
    const dbRefusal = await fixture.basis(async (client) => {
      try {
        await client.query(`UPDATE foundation.intake_preliminary_requests
          SET state='CANCELLED',cancelled_at=clock_timestamp(),cancelled_reason='Иван +7999'
          WHERE id=$1 AND state='OPEN'`, [created.preliminaryId]);
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    });
    expect(dbRefusal).toBe('23514');
    const ok = await fixture.asRuntime((client) => cancelPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, staffId: fixture.staffId, key: randomUUID(),
      reason: 'DUPLICATE', ifMatch: 1 }));
    expect(ok.state).toBe('CANCELLED');
  });

  /* ------------------------------------------------------------------ */
  /* Redeem                                                              */
  /* ------------------------------------------------------------------ */

  /** A converted draft: the writer records the contact digest of the number it used. */
  async function converted(): Promise<{ preliminaryId: string; requestId: string;
    contactRevisionId: string; number: string }> {
    const owner = await createFormSession(fixture);
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const number = syntheticNumber();
    const written: { revisionId?: string; digest?: Buffer } = {};
    const writer = phoneRequestWriter(fixture, basis, h.ring, written);
    const result = await fixture.asRuntime((client) => redeemPreliminary(client, h.ports(), {
      preliminaryId: created.preliminaryId, code: created.code, staffId: fixture.staffId,
      cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
      contact: { name: 'Синтетический клиент', phone: number }, source: 'PHONE' }, writer));
    const revisionId = written.revisionId ?? '';
    if (written.digest) { h.digests.set(revisionId, written.digest); }
    return { preliminaryId: created.preliminaryId, requestId: result.requestId,
      contactRevisionId: revisionId, number };
  }

  it('converts once, writing the request, the edge, the spent code and the closed draft', async () => {
    const owner = await createFormSession(fixture);
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const written: { revisionId?: string; digest?: Buffer } = {};
    const command: RedeemInput = {
      preliminaryId: created.preliminaryId, code: created.code, staffId: fixture.staffId,
      cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
      contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE',
      commandIntent: { evidenceId: randomUUID() },
    };
    const writer = phoneRequestWriter(fixture, basis, h.ring, written);
    const execute = (input: RedeemInput) => fixture.asRuntime((client) =>
      redeemPreliminary(client, h.ports(), input, writer));
    const results = await Promise.all([execute(command), execute(command)]);
    const [converted] = results.filter((result) => !result.replayed);
    expect(converted).toBeDefined();
    expect(results.filter((result) => result.replayed)).toEqual([{ ...converted, replayed: true }]);
    expect(await refusalOf(() => execute({ ...command, code: created.code === 'Z999' ? 'Z998' : 'Z999' })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await refusalOf(() => execute({ ...command, commandIntent: { evidenceId: randomUUID() } })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    expect(converted?.requestId).toBeTruthy();
    const edge = await fixture.basis(async (client) => (await client.query<{
      draft: string; code: string; request_id: string; owner: string; attested_contact: string;
      attestation: string; attested_staff: string }>(`SELECT p.state AS draft,
        c.state AS code, v.request_id, x.session_id AS owner, a.state AS attestation,
        a.contact_revision_id AS attested_contact, a.staff_id AS attested_staff
        FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id
        JOIN foundation.intake_preliminary_conversions v ON v.preliminary_id=p.id
        JOIN foundation.intake_preliminary_contexts x ON x.preliminary_id=p.id
        JOIN foundation.request_contact_attestations a
          ON a.request_id=v.request_id AND a.event_id=v.event_id
        WHERE p.id=$1`, [created.preliminaryId])).rows[0]);
    expect(edge?.draft).toBe('CONSUMED');
    expect(edge?.code).toBe('CONSUMED');
    expect(edge?.request_id).toBe(converted?.requestId);
    expect(edge?.attestation).toBe('MANAGER_ENTERED_UNVERIFIED');
    expect(edge?.attested_contact).toBe(written.revisionId);
    expect(edge?.attested_staff).toBe(fixture.staffId);
    // The edge names the F session that owned the draft, not the manager.
    expect(edge?.owner).toBe(owner.sessionId);
  });

  it('returns a neutral refusal for a consumed draft regardless of the validator', async () => {
    const first = await converted();
    const version = await fixture.basis(async (client) => (await client.query<{ version: number }>(
      'SELECT version FROM foundation.intake_preliminary_requests WHERE id=$1',
      [first.preliminaryId])).rows[0]?.version);
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      redeemPreliminary(client, h.ports(), { preliminaryId: first.preliminaryId,
        code: 'A000', staffId: fixture.staffId, cityId: fixture.cityId, key: randomUUID(),
        ifMatch: (version ?? 2) + 1,
        contact: { name: 'Другой', phone: syntheticNumber() }, source: 'PHONE' },
      phoneRequestWriter(fixture, basis, h.ring))))).toBe('NOT_FOUND');
  });

  it('refuses a wrong code, a stale validator and a foreign city without any effect', async () => {
    const owner = await createFormSession(fixture);
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const writer: ConvertedRequestWriter = () => Promise.reject(new Error('must not be called'));
    const redeem = async (input: { code?: string; cityId?: string; ifMatch?: number }) =>
      await refusalOf(async () => await fixture.asRuntime((client) =>
        redeemPreliminary(client, h.ports(), { preliminaryId: created.preliminaryId,
          code: input.code ?? created.code, staffId: fixture.staffId,
          cityId: input.cityId ?? fixture.cityId, key: randomUUID(), ifMatch: input.ifMatch ?? 1,
          contact: { name: 'Синтетический клиент', phone: syntheticNumber() },
          source: 'PHONE' }, writer)));
    expect(await redeem({ code: 'Z999' })).toBe('NOT_FOUND');
    expect(await redeem({ code: 'Z999', ifMatch: 5 })).toBe('NOT_FOUND');
    expect(await redeem({ cityId: randomUUID() })).toBe('NOT_FOUND');
    expect(await redeem({ ifMatch: 5 })).toBe('PRECONDITION_FAILED');
    // The draft is still OPEN and the code still live: a refusal leaves no trace.
    const state = await fixture.basis(async (client) => (await client.query<{
      draft: string; code: string }>(`SELECT p.state AS draft, c.state AS code
        FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id WHERE p.id=$1`,
    [created.preliminaryId])).rows[0]);
    expect(state).toEqual({ draft: 'OPEN', code: 'ISSUED' });
  });

  it.each(['withdrawn', 'foreign session'] as const)(
    'matches and redeems with the same neutral refusal when the consent is %s', async (condition) => {
      const owner = await createFormSession(fixture);
      const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
      if (condition === 'withdrawn') {
        await fixture.basis((client) => client.query(`INSERT INTO foundation.consent_records
            (id,session_id,document_id,document_version_id,purpose,legal_basis,action,source,
             evidence_ref,supersedes_id)
          SELECT $1,session_id,document_id,document_version_id,purpose,legal_basis,'REVOKED',
            source,$2,id FROM foundation.consent_records WHERE id=$3`,
        [randomUUID(), randomUUID(), owner.consentId]));
      } else {
        const foreign = await createFormSession(fixture);
        // Simulate restored data from before the context guard, on this isolated fixture.
        await fixture.basis(async (client) => {
          await client.query(`ALTER TABLE foundation.intake_preliminary_contexts
            DISABLE TRIGGER intake_preliminary_contexts_guard`);
          await client.query(`UPDATE foundation.intake_preliminary_contexts
            SET consent_id=$2 WHERE preliminary_id=$1`, [created.preliminaryId, foreign.consentId]);
          await client.query(`ALTER TABLE foundation.intake_preliminary_contexts
            ENABLE TRIGGER intake_preliminary_contexts_guard`);
        });
      }

      expect(await fixture.asRuntime((client) => matchPreliminary(client, h.ports(),
        { staffId: fixture.staffId, cityId: fixture.cityId, code: created.code }))).toBeUndefined();
      const write: ConvertedRequestWriter = () => Promise.reject(new Error('must not be called'));
      expect(await refusalOf(() => fixture.asRuntime((client) => redeemPreliminary(client, h.ports(), {
        preliminaryId: created.preliminaryId, code: created.code, staffId: fixture.staffId,
        cityId: fixture.cityId, key: randomUUID(), ifMatch: 5,
        contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE' }, write))))
        .toBe('NOT_FOUND');
    });

  it('holds the consent document fence while assembling the Match projection', async () => {
    const created = await create();
    const ports = h.ports({
      serviceNumber: async () => {
        await expect(fixture.basis(async (client) => {
          await client.query("SET LOCAL lock_timeout='100ms'");
          await client.query('SELECT id FROM foundation.legal_documents WHERE id=$1 FOR UPDATE',
            [fixture.consentDocumentId]);
        })).rejects.toMatchObject({ code: '55P03' });
        return '+79000000000';
      },
    });
    expect(await match({ staffId: fixture.staffId, cityId: fixture.cityId, code: created.code }, ports))
      .toMatchObject({ preliminaryId: created.preliminaryId });
  });

  it('rolls back the request if the code expires before its consumption', async () => {
    const ports = h.ports({ codeTtlMs: 2000 });
    const created = await create({ ports });
    const writer = phoneRequestWriter(fixture, basis, h.ring);
    let requestId: string | undefined;
    const outcome = await refusalOf(() => fixture.asRuntime((client) => redeemPreliminary(client, ports, {
      preliminaryId: created.preliminaryId, code: created.code, staffId: fixture.staffId,
      cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
      contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE',
    }, async (inner, input) => {
      const effect = await writer(inner, input);
      requestId = effect.requestId;
      await inner.query(`SELECT pg_sleep(greatest(0, extract(epoch FROM expires_at-clock_timestamp())) + 0.001)
        FROM foundation.intake_call_codes WHERE preliminary_id=$1`, [created.preliminaryId]);
      return effect;
    })));
    expect(outcome).toBe('NOT_FOUND');
    expect(requestId).toBeDefined();
    expect(await fixture.asRuntime((client) => requestRow(client, requestId ?? '', false))).toBeUndefined();
  });

  it('refuses to disclose a draft whose F anchor expired during the waits', async () => {
    // A short-lived anchor: it is live when the draft is created and dead by the time
    // the match reaches its last port.
    const owner = await createFormSession(fixture, { ttlMs: 1500 });
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const ports = h.ports({
      serviceNumber: async (client) => {
        // The wait that crosses the deadline: the F anchor is a row whose `expires_at`
        // is an instant, so it can die while this transaction holds its lock.
        await client.query('SELECT pg_sleep(1.7)');
        return '+79000000000';
      },
    });
    // MUST 6: the deadline is judged AFTER the waits. Sampling it before the document
    // lock and the composition ports would disclose a draft of a dead session.
    expect(await fixture.asRuntime((client) => matchPreliminary(client, ports,
      { staffId: fixture.staffId, cityId: fixture.cityId, code: created.code }))).toBeUndefined();
    const attempts = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM foundation.intake_preliminary_match_attempts
       WHERE preliminary_id=$1 AND outcome='FOUND'`, [created.preliminaryId])).rows[0]?.n);
    expect(attempts).toBe(0);
  });

  it('refuses to convert a draft whose F anchor expired during the conversion', async () => {
    const owner = await createFormSession(fixture, { ttlMs: 1500 });
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const writer = phoneRequestWriter(fixture, basis, h.ring);
    const outcome = await refusalOf(() => fixture.asRuntime((client) => redeemPreliminary(client,
      h.ports(), { preliminaryId: created.preliminaryId, code: created.code,
        staffId: fixture.staffId, cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
        contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE' },
      writer, async () => {
        // The caller's own finalize is the last wait before the conversion is published.
        await client.query('SELECT pg_sleep(1.7)');
        return undefined;
      })));
    expect(outcome).toBe('NOT_FOUND');
    // Nothing was converted: the draft is still OPEN and its code still live.
    const state = await fixture.basis(async (client) => (await client.query<{
      draft: string; code: string }>(`SELECT p.state AS draft, c.state AS code
        FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id WHERE p.id=$1`,
    [created.preliminaryId])).rows[0]);
    expect(state).toEqual({ draft: 'OPEN', code: 'ISSUED' });
  });

  it('refuses a conversion whose code expires during the final waits', async () => {
    // The code is still live when the conditional consumption runs and dies while the
    // caller's own finalize waits. Only a deadline judged at the FINAL T0 can see it:
    // the early check and the conditional UPDATE both ran before that wait.
    const ports = h.ports({ codeTtlMs: 1500 });
    const created = await create({ ports });
    const writer = phoneRequestWriter(fixture, basis, h.ring);
    let requestId: string | undefined;
    const outcome = await refusalOf(() => fixture.asRuntime((client) => redeemPreliminary(client,
      ports, { preliminaryId: created.preliminaryId, code: created.code,
        staffId: fixture.staffId, cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
        contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE' },
      async (inner, input) => {
        const effect = await writer(inner, input);
        requestId = effect.requestId;
        return effect;
      }, async () => {
        await client.query(`SELECT pg_sleep(greatest(0,
            extract(epoch FROM expires_at-clock_timestamp())) + 0.05)
          FROM foundation.intake_call_codes WHERE preliminary_id=$1`, [created.preliminaryId]);
        return undefined;
      })));
    expect(outcome).toBe('NOT_FOUND');
    // The whole effect is rolled back: the request the writer produced does not exist.
    expect(requestId).toBeDefined();
    expect(await fixture.asRuntime((client) => requestRow(client, requestId ?? '', false))).toBeUndefined();
    const state = await fixture.basis(async (client) => (await client.query<{
      draft: string; code: string }>(`SELECT p.state AS draft, c.state AS code
        FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id WHERE p.id=$1`,
    [created.preliminaryId])).rows[0]);
    expect(state).toEqual({ draft: 'OPEN', code: 'ISSUED' });
  });

  it('refuses a conversion whose draft retention expires during the final waits', async () => {
    // The same gap on the OTHER deadline of §3: the retention is checked by the early
    // gate and by the conditional consumption, both before the last wait.
    const ports = h.ports({ draftTtlMs: 1500 });
    const created = await create({ ports });
    const writer = phoneRequestWriter(fixture, basis, h.ring);
    let requestId: string | undefined;
    const outcome = await refusalOf(() => fixture.asRuntime((client) => redeemPreliminary(client,
      ports, { preliminaryId: created.preliminaryId, code: created.code,
        staffId: fixture.staffId, cityId: fixture.cityId, key: randomUUID(), ifMatch: 1,
        contact: { name: 'Синтетический клиент', phone: syntheticNumber() }, source: 'PHONE' },
      async (inner, input) => {
        const effect = await writer(inner, input);
        requestId = effect.requestId;
        return effect;
      }, async () => {
        await client.query(`SELECT pg_sleep(greatest(0,
            extract(epoch FROM purge_after-clock_timestamp())) + 0.05)
          FROM foundation.intake_preliminary_requests WHERE id=$1`, [created.preliminaryId]);
        return undefined;
      })));
    expect(outcome).toBe('NOT_FOUND');
    expect(requestId).toBeDefined();
    expect(await fixture.asRuntime((client) => requestRow(client, requestId ?? '', false))).toBeUndefined();
    const state = await fixture.basis(async (client) => (await client.query<{
      draft: string; code: string }>(`SELECT p.state AS draft, c.state AS code
        FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id WHERE p.id=$1`,
    [created.preliminaryId])).rows[0]);
    expect(state).toEqual({ draft: 'OPEN', code: 'ISSUED' });
  });

  /* ------------------------------------------------------------------ */
  /* А3 · the invitation                                                 */
  /* ------------------------------------------------------------------ */

  async function staffPhoneTarget(target: { requestId: string; contactRevisionId: string }) {
    const request = await fixture.basis((client) => requestRow(client, target.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    return { requestId: target.requestId, contactRevisionId: target.contactRevisionId,
      staffId: fixture.staffId, ifMatch: requestRepresentation('STAFF', request, true).etag };
  }

  async function invitation() {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    const issued = await fixture.asRuntime((client) => issuePhoneLink(client, h.ports(), {
      ...staffTarget, callRef: `call-${randomUUID()}`, key: randomUUID() }));
    return { ...staffTarget, invitationId: issued.invitationId,
      token: issued.token, number: target.number };
  }

  it('issues one live invitation per request, revoking the previous open one', async () => {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    const issue = async () => await fixture.asRuntime((client) => issuePhoneLink(client,
      h.ports(), { ...staffTarget, callRef: `call-${randomUUID()}`, key: randomUUID() }));
    const first = await issue();
    const second = await issue();
    expect(second.invitationId).not.toBe(first.invitationId);
    const states = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      `SELECT state FROM foundation.request_phone_link_challenges WHERE request_id=$1
       ORDER BY issued_at, id`, [target.requestId])).rows.map((row) => row.state));
    expect(states).toEqual(['REVOKED', 'ISSUED']);
    // Only the digest is stored: the raw token never reaches the row.
    const leaked = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM foundation.request_phone_link_challenges
       WHERE request_id=$1 AND encode(token_hash,'escape') LIKE $2`,
      [target.requestId, `%${second.token.slice(0, 12)}%`])).rows[0]?.n);
    expect(leaked).toBe(0);
  });

  it('replays an issue under the same key without the raw token', async () => {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    const key = randomUUID();
    const issue = async () => await fixture.asRuntime((client) => issuePhoneLink(client,
      h.ports(), { ...staffTarget, callRef: 'call-fixed', key }));
    const first = await issue();
    const again = await issue();
    expect(again.invitationId).toBe(first.invitationId);
    // The token is a secret shown once: a replay answers the window, never the secret.
    expect(again.token).toBe('');
  });

  it('revokes an invitation on demand and refuses a second revoke', async () => {
    const issued = await invitation();
    const cancelled = await fixture.asRuntime((client) => cancelPhoneLink(client, h.ports(), {
      ...issued, key: randomUUID() }));
    expect(cancelled.state).toBe('REVOKED');
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      cancelPhoneLink(client, h.ports(), { ...issued, key: randomUUID() })))).toBe('CONFLICT');
  });

  /**
   * §4.7: a binding event consumes ONE invitation, once.
   *
   * The bypass this closes: after a contact revision changed, a second invitation was
   * marked CONSUMED against the STILL LAWFUL old `BindPhoneRequestEndpoint` event, and
   * a fresh CLIENT_CONFIRMED of the new revision under that same event reopened
   * visibility — the origin never changed, so the deferred reverse guard never ran.
   */
  it('refuses a second invitation consumed by the same binding event', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const bound = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued.invitationId, token: issued.token,
      channel: channelContext(tg.id, subject),
      proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }));
    expect(bound.requestId).toBe(issued.requestId);
    // The chain the binding actually wrote, read back rather than guessed: the command
    // returns the receipt, not the endpoint/proof it consumed.
    const chain = await fixture.basis(async (client) => (await client.query<{
      event_id: string; proof_id: string; endpoint_id: string }>(`SELECT consumed_event_id AS event_id,
        consumed_proof_id AS proof_id, consumed_endpoint_id AS endpoint_id
      FROM foundation.request_phone_link_challenges WHERE id=$1`, [issued.invitationId])).rows[0]);
    if (!chain) { throw new Error('Missing consumed invitation'); }
    // A SECOND invitation of the same request, consumed by the event that already
    // closed the first one, must be refused.
    const second = await fixture.basis(async (client) => {
      const id = randomUUID();
      await client.query(`INSERT INTO foundation.request_phone_link_challenges
          (id,request_id,contact_revision_id,staff_id,call_ref,token_hash,token_key_id,issued_at,expires_at,state)
        SELECT $1,$2,r.current_contact_revision_id,$3,'second-binding',$4,'hmac-2026-01',
          clock_timestamp(),clock_timestamp()+interval '10 minutes','ISSUED'
        FROM foundation.requests r WHERE r.id=$2`,
      [id, issued.requestId, fixture.staffId, randomBytes(32)]);
      return id;
    });
    // Either the schema's one-event-one-invitation rule or the guard's chain check may
    // refuse it first; both are refusals, and the point is that neither lets the chain
    // be rebuilt on a stale event.
    await expect(fixture.basis(async (client) => client.query(`UPDATE foundation.request_phone_link_challenges
        SET state='CONSUMED',consumed_event_id=$2,consumed_proof_id=$3,consumed_endpoint_id=$4,
          consumed_at=clock_timestamp() WHERE id=$1`,
    [second, chain.event_id, chain.proof_id, chain.endpoint_id])))
      .rejects.toMatchObject({ code: /^2350[5]$|^23514$/u });
    // ...and the invitation is still unconsumed, so no second confirmation can be
    // recorded against the old event.
    const after = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.request_phone_link_challenges WHERE id=$1', [second])).rows[0]);
    expect(after?.state).toBe('ISSUED');
  });

  it('binds the endpoint with proof, consent, origin, attestation and one event', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const result = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued.invitationId, token: issued.token,
      channel: channelContext(tg.id, subject),
      proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }));
    expect(result.requestId).toBe(issued.requestId);
    expect(result.replayed).toBe(false);
    // The whole chain of §4 п.5 landed in one transaction.
    const chain = await fixture.basis(async (client) => (await client.query<{
      invitation: string; event: string; endpoint: string; attestations: number;
      origins: number; proofs: number }>(`SELECT c.state AS invitation,
        c.consumed_event_id AS event, c.consumed_endpoint_id AS endpoint,
        (SELECT count(*)::int FROM foundation.request_contact_attestations a
          WHERE a.request_id=$1 AND a.state='CLIENT_CONFIRMED' AND a.source='CHANNEL') AS attestations,
        (SELECT count(*)::int FROM foundation.request_channel_origins o
          WHERE o.request_id=$1 AND o.created_event_id IS NOT NULL) AS origins,
        (SELECT count(*)::int FROM foundation.channel_proofs p
          WHERE p.consumed_by_request_id=$1 AND p.state='CONSUMED') AS proofs
        FROM foundation.request_phone_link_challenges c
        WHERE c.id=$2`, [issued.requestId, issued.invitationId])).rows[0]);
    expect(chain?.invitation).toBe('CONSUMED');
    expect(chain?.event).toBe(result.eventId);
    expect(chain?.attestations).toBe(1);
    expect(chain?.origins).toBe(1);
    expect(chain?.proofs).toBe(1);

    // §4.7: the request the binding created is visible to the customer through the
    // А3 predicate — CLIENT_CONFIRMED on the CURRENT revision, the origin's endpoint
    // still bound, and the binding still ACTIVE. This is asserted HERE, on the real
    // chain, because the origin is append-only and cannot be faked afterwards.
    const visible = await fixture.basis(async (client) => (await client.query<{ visible: boolean }>(
      `SELECT EXISTS (SELECT FROM foundation.request_channel_origins origin
          JOIN foundation.requests request ON request.id=origin.request_id
        WHERE origin.request_id=$1 AND origin.created_event_id IS NOT NULL
          AND EXISTS (SELECT FROM foundation.request_contact_attestations attestation
            WHERE attestation.request_id=origin.request_id
              AND attestation.contact_revision_id=request.current_contact_revision_id
              AND attestation.state='CLIENT_CONFIRMED' AND attestation.source='CHANNEL')
          AND EXISTS (SELECT FROM foundation.endpoint_bindings bound
            WHERE bound.endpoint_id=origin.endpoint_id AND bound.identity_id=origin.identity_id
              AND bound.state='ACTIVE')) AS visible`, [issued.requestId])).rows[0]);
    expect(visible?.visible).toBe(true);
    // A superseded confirmation closes that access. The revision is not mutated here —
    // the request version is guarded by a durable command — so the predicate is asked
    // twice with the SAME stored chain, once against the real current revision and once
    // against another one. That is exactly the comparison the read path performs.
    const superseded = await fixture.basis(async (client) => (await client.query<{ visible: boolean }>(
      `SELECT EXISTS (SELECT FROM foundation.request_channel_origins origin
          JOIN foundation.requests request ON request.id=origin.request_id
        WHERE origin.request_id=$1 AND origin.created_event_id IS NOT NULL
          AND EXISTS (SELECT FROM foundation.request_contact_attestations attestation
            WHERE attestation.request_id=origin.request_id
              AND attestation.contact_revision_id=$2
              AND attestation.state='CLIENT_CONFIRMED' AND attestation.source='CHANNEL')
          AND EXISTS (SELECT FROM foundation.endpoint_bindings bound
            WHERE bound.endpoint_id=origin.endpoint_id AND bound.identity_id=origin.identity_id
              AND bound.state='ACTIVE')) AS visible`,
      [issued.requestId, randomUUID()])).rows[0]?.visible);
    expect(superseded).toBe(false);
  });

  it('refuses a wrong token, unaccepted terms and a revoked invitation neutrally', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const bind = async (input: { token?: string; accepted?: boolean; omitVersion?: boolean }) =>
      await refusalOf(async () => await fixture.asRuntime((client) =>
        bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
          token: input.token ?? issued.token, channel: channelContext(tg.id, subject),
          proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
          key: randomUUID(), acceptedTerms: input.accepted ?? true,
          consentEvidenceRef: randomUUID(),
          ...(input.omitVersion ? {} : { consentDocumentVersionId: fixture.consentDocumentVersionId }),
          ifMatch: etag })));
    expect(await bind({ token: `${issued.token}x` })).toBe('NOT_FOUND');
    // A foreign invitation stays indistinguishable even when consent/confirmation is
    // absent. Only a holder of the real token may receive these specific refusals.
    expect(await bind({ token: `${issued.token}x`, accepted: false })).toBe('NOT_FOUND');
    expect(await bind({ token: `${issued.token}x`, omitVersion: true })).toBe('NOT_FOUND');
    expect(await bind({ accepted: false })).toBe('LINK_CONFIRMATION_REQUIRED');
    // A proof of ANOTHER number is the same neutral answer as a missing invitation: the
    // platform must not learn which of the two facts failed (§4 п.7).
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: syntheticNumber() }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
    // A revoked invitation consumes nothing.
    await fixture.asRuntime((client) => cancelPhoneLink(client, h.ports(), {
      ...issued, key: randomUUID() }));
    expect(await bind({})).toBe('NOT_FOUND');
    const origins = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM foundation.request_channel_origins WHERE request_id=$1',
      [issued.requestId])).rows[0]?.n);
    expect(origins).toBe(0);
  });

  it('answers the same neutral refusal for a stale proof whatever the token', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    // The caller's OWN evidence, refused by `requireProof` itself: the adapter marked the
    // admission as not fresh. That verdict used to leave the command raw, so the answer
    // was a function of whether the token matched — an oracle over the invitation.
    const proof = channelProof({ connectionId: tg.id, subject, number: issued.number });
    const stale = { ...proof, admission: { ...proof.admission, fresh: false } };
    const bind = async (token: string) => await refusalOf(async () =>
      await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
        invitationId: issued.invitationId, token, channel: channelContext(tg.id, subject),
        proof: stale, key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag })));
    // A foreign token is the one neutral answer of an unavailable context...
    expect(await bind(`${issued.token}x`)).toBe('NOT_FOUND');
    // ...and the SAME answer must come back for the holder of the real token: a stale
    // proof is a fact about the caller's evidence, never a confirmation of the token.
    expect(await bind(issued.token)).toBe('NOT_FOUND');
    const state = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.request_phone_link_challenges WHERE id=$1',
      [issued.invitationId])).rows[0]);
    expect(state?.state).toBe('ISSUED');
    const origins = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM foundation.request_channel_origins WHERE request_id=$1',
      [issued.requestId])).rows[0]?.n);
    expect(origins).toBe(0);
  });

  it('records the consent only for the text the trusted action presented', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    // The endpoint of this subject, so the assertion sees only THIS binding's consent.
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    const bind = async (version: string | undefined) => await refusalOf(async () =>
      await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
        invitationId: issued.invitationId, token: issued.token,
        channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        ...(version === undefined ? {} : { consentDocumentVersionId: version }), ifMatch: etag })));
    const consentCount = async () => await fixture.basis(async (client) =>
      (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM foundation.consent_records
        WHERE channel_endpoint_id=$1 AND source='CHANNEL' AND action='GIVEN'`,
      [endpointId])).rows[0]?.n);
    // An acceptance that names no text is not evidence, and a superseded version is not
    // the text that is current now: both refuse before anything is written (D74).
    expect(await bind(undefined)).toBe('CONSENT_REQUIRED');
    expect(await bind(randomUUID())).toBe('CONSENT_REQUIRED');
    expect(await consentCount()).toBe(0);
    // The live version, presented by the action, is accepted.
    expect(await bind(fixture.consentDocumentVersionId)).toBe('NONE');
    expect(await consentCount()).toBe(1);
    const written = await fixture.basis(async (client) => (await client.query<{
      version: string }>(`SELECT document_version_id AS version FROM foundation.consent_records
        WHERE channel_endpoint_id=$1 AND source='CHANNEL' AND action='GIVEN'`,
    [endpointId])).rows[0]?.version);
    expect(written).toBe(fixture.consentDocumentVersionId);
  });

  it('answers one neutral refusal for a revoked binding and for a foreign identity', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    // A binding that was revoked is `BINDING_REVOKED` inside the resolver; here it must
    // be the same answer as a missing invitation, or the platform learns that this
    // endpoint once belonged to somebody.
    const revokedBinding = await bindEndpoint(fixture.migrator, { endpointId,
      identityId: (await createIdentity(fixture.migrator)).identityId, provider: 'TG' });
    await fixture.migrator.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED',binding_version=binding_version+1,revoke_reason='CUSTOMER' WHERE id=$1`,
    [revokedBinding]);
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
    // A live binding of ANOTHER identity is `IDENTITY_CONFLICT` inside the resolver; on
    // this path it is the same neutral answer as well.
    const bound = await createIdentity(fixture.migrator);
    const foreign = await createIdentity(fixture.migrator);
    await bindEndpoint(fixture.migrator, { endpointId, identityId: bound.identityId, provider: 'TG' });
    const ports = h.ports({ ownership: { resolve: () => Promise.resolve({ kind: 'FOREIGN',
      identityId: foreign.identityId }) } });
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, ports, { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
  });

  it('answers one neutral refusal for every unavailable or contradictory connection', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const bindWith = async (connectionId: string, provider: 'TG' | 'MAX') =>
      await refusalOf(async () => await fixture.asRuntime((client) =>
        bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
          token: issued.token, channel: channelContext(connectionId, subject, provider),
          proof: channelProof({ connectionId, subject, number: issued.number, provider }),
          key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
          consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag })));
    // A suspended connection is a fact about somebody's account: the token holder must
    // not learn it, so it answers exactly like a missing invitation.
    const suspended = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    // The guard requires the EXCLUSIVE connection lock in the SAME session as the write.
    await fixture.basis(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1::uuid))',
        [suspended.id]);
      await client.query(`UPDATE foundation.channel_connections
        SET state='SUSPENDED' WHERE id=$1`, [suspended.id]);
    });
    expect(await bindWith(suspended.id, 'TG')).toBe('NOT_FOUND');
    // A row that EXISTS but contradicts the verified provider is a deployment defect, but
    // this path is reached only AFTER the token was verified: a distinct code would still
    // tell the token holder something a non-holder cannot learn, so it is neutralised too.
    const contradictory = await createConnection(fixture.migrator,
      { provider: 'MAX', environment: 'SYNTHETIC' });
    expect(await bindWith(contradictory.id, 'TG')).toBe('NOT_FOUND');
    // Neither attempt bound anything or spent the invitation.
    const state = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.request_phone_link_challenges WHERE id=$1',
      [issued.invitationId])).rows[0]);
    expect(state?.state).toBe('ISSUED');
    const origins = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM foundation.request_channel_origins WHERE request_id=$1',
      [issued.requestId])).rows[0]?.n);
    expect(origins).toBe(0);
  });

  it('answers the neutral refusal for a disabled endpoint', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    await fixture.migrator.query(`UPDATE foundation.channel_endpoints
      SET state='REVOKED' WHERE id=$1`, [endpointId]);
    // A revoked platform account is an unavailable context, not a proof defect.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
  });

  it('answers the neutral refusal for a contradictory admitted proof', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    // A FRESH proof of the SAME endpoint for ANOTHER number with an overlapping
    // admission window: §3.5 makes the contradiction `CHANNEL_PROOF_STALE` inside the
    // resolver, and on this surface that must not be distinguishable either.
    await createProof(fixture.migrator, { connection: tg, endpointId, digest: randomBytes(32),
      method: 'TG_CONTACT_REQUEST', issuedAt: new Date(Date.now() - 120_000),
      receivedAt: new Date(Date.now() - 60_000), validUntil: new Date(Date.now() + 600_000) });
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
  });

  it('answers the neutral refusal for a proof that was already spent', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const proof = channelProof({ connectionId: tg.id, subject, number: issued.number });
    const first = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued.invitationId, token: issued.token,
      channel: channelContext(tg.id, subject), proof, key: randomUUID(), acceptedTerms: true,
      consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', request, true).etag }));
    expect(first.replayed).toBe(false);
    // Re-issuing on the already-bound request is refused with LINK_ALREADY_USED.
    const refreshed = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!refreshed) { throw new Error('Missing request'); }
    expect(await refusalOf(async () => await fixture.asRuntime((client) => issuePhoneLink(client, h.ports(), {
      requestId: issued.requestId, contactRevisionId: issued.contactRevisionId,
      staffId: fixture.staffId, ifMatch: requestRepresentation('STAFF', refreshed, true).etag,
      callRef: `call-${randomUUID()}`, key: randomUUID() }))))
      .toBe('LINK_ALREADY_USED');
    // A second phone request with the same number cannot consume the already-spent proof.
    const secondIssued = await invitation();
    const secondReq = await fixture.basis((client) => requestRow(client, secondIssued.requestId, false));
    if (!secondReq) { throw new Error('Missing second request'); }
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: secondIssued.invitationId,
        token: secondIssued.token, channel: channelContext(tg.id, subject), proof,
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId,
        ifMatch: requestRepresentation('C', secondReq, true).etag }))))
      .toBe('NOT_FOUND');
  });

  it('judges the invitation deadline at the final boundary, after the waits', async () => {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    const issued = await fixture.asRuntime((client) => issuePhoneLink(client,
      h.ports({ invitationTtlMs: 1500 }), { ...staffTarget, callRef: `call-${randomUUID()}`,
        key: randomUUID() }));
    const request = await fixture.basis((client) => requestRow(client, target.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    // The wait that crosses the deadline happens inside a port, AFTER the early TTL read:
    // the deadline must be judged again at the final boundary, because it can pass there.
    const ports = h.ports({ contactNumberDigest: async (client, input) => {
      await client.query(`SELECT pg_sleep(greatest(0,
          extract(epoch FROM expires_at-clock_timestamp())) + 0.05)
        FROM foundation.request_phone_link_challenges WHERE id=$1`, [issued.invitationId]);
      return h.digests.get(input.contactRevisionId);
    } });
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, ports, { invitationId: issued.invitationId, token: issued.token,
        channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: target.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
    const state = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.request_phone_link_challenges WHERE id=$1',
      [issued.invitationId])).rows[0]);
    expect(state?.state).toBe('ISSUED');
  });

  it('refuses an expired-but-ISSUED invitation before the validator and the consent', async () => {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    // `expires_at` is immutable once written and must stay after `issued_at`, so the
    // window is made to pass by WAITING, not by editing the row.
    const issued = await fixture.asRuntime((client) => issuePhoneLink(client,
      h.ports({ invitationTtlMs: 250 }), { ...staffTarget, callRef: `call-${randomUUID()}`,
        key: randomUUID() }));
    await new Promise((resolve) => { setTimeout(resolve, 400); });
    const request = await fixture.basis((client) => requestRow(client, target.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const bind = async (input: { ifMatch: string; version: string }) => await refusalOf(async () =>
      await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
        invitationId: issued.invitationId, token: issued.token,
        channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: target.number }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: input.version, ifMatch: input.ifMatch })));
    // The state is still ISSUED and only the clock passed the deadline: a stale `If-Match`
    // must answer the neutral refusal, never `412` — otherwise the form learns that this
    // invitation exists and merely expired later than its snapshot.
    expect(await bind({ ifMatch: 'W/"stale-validator"', version: fixture.consentDocumentVersionId }))
      .toBe('NOT_FOUND');
    // The same deadline is judged BEFORE the legal fence: an acceptance of a superseded
    // text must not surface `CONSENT_REQUIRED` on an invitation that is already gone.
    expect(await bind({ ifMatch: etag, version: randomUUID() })).toBe('NOT_FOUND');
    // The live validator on the same expired invitation is the same neutral answer.
    expect(await bind({ ifMatch: etag, version: fixture.consentDocumentVersionId }))
      .toBe('NOT_FOUND');
    const state = await fixture.basis(async (client) => (await client.query<{ state: string }>(
      'SELECT state FROM foundation.request_phone_link_challenges WHERE id=$1',
      [issued.invitationId])).rows[0]);
    expect(state?.state).toBe('ISSUED');
  });

  it('dates the consumed invitation by the clock of the final boundary', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const before = await fixture.basis(async (client) => (await client.query<{ at: Date }>(
      'SELECT clock_timestamp() AS at')).rows[0]?.at);
    // A wait inside a port, AFTER the early clock read the old code dated the row with.
    const ports = h.ports({ contactNumberDigest: async (client, input) => {
      await client.query('SELECT pg_sleep(1.2)');
      return h.digests.get(input.contactRevisionId);
    } });
    const result = await fixture.asRuntime((client) => bindPhoneEndpoint(client, ports, {
      invitationId: issued.invitationId, token: issued.token,
      channel: channelContext(tg.id, subject),
      proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }));
    expect(result.replayed).toBe(false);
    const consumedAt = await fixture.basis(async (client) => (await client.query<{ at: Date }>(
      'SELECT consumed_at AS at FROM foundation.request_phone_link_challenges WHERE id=$1',
      [issued.invitationId])).rows[0]?.at);
    // The consumption is dated by the instant the command actually reached it, not by a
    // clock read before the waits.
    expect((consumedAt?.getTime() ?? 0) - (before?.getTime() ?? 0)).toBeGreaterThanOrEqual(900);
  });

  it('refuses a stored proof whose admission window is not the presented one', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    // A proof row already exists for this (connection, endpoint, payload). The resolver
    // then re-reads THAT row instead of writing the presented snapshot, so the presented
    // admission window must be compared with the stored one, not silently accepted.
    const digest = numberDigest(h.ring, ENVIRONMENT, issued.number).digest;
    const payloadSha256 = randomBytes(32).toString('hex');
    await createProof(fixture.migrator, { connection: tg, endpointId, digest, payloadSha256,
      method: 'TG_CONTACT_REQUEST', issuedAt: new Date(Date.now() - 900_000),
      receivedAt: new Date(Date.now() - 800_000), validUntil: new Date(Date.now() + 60_000) });
    const presented = channelProof({ connectionId: tg.id, subject, number: issued.number,
      payloadSha256, issuedAt: new Date(Date.now() - 60_000).toISOString(),
      receivedAt: new Date(Date.now() - 30_000).toISOString(),
      validUntil: new Date(Date.now() + 600_000).toISOString() });
    // A stored proof that contradicts the presented snapshot is an UNAVAILABLE CONTEXT,
    // not a diagnosable adapter defect: it answers the same neutral `NOT_FOUND` as a
    // missing invitation, or the token holder learns which of the two facts failed.
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), { invitationId: issued.invitationId,
        token: issued.token, channel: channelContext(tg.id, subject), proof: presented,
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }))))
      .toBe('NOT_FOUND');
  });

  it('replays only while the EXACT access of the original chain is still in force', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const command = { invitationId: issued.invitationId, token: issued.token,
      channel: channelContext(tg.id, subject),
      proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
      key, acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag };
    const first = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), command));
    expect(first.replayed).toBe(false);
    // The same command answers the original receipt while the chain is intact.
    expect(await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), command)))
      .toEqual({ ...first, replayed: true });
    const endpointId = await fixture.basis(async (client) => (await client.query<{ id: string }>(
      `SELECT endpoint_id AS id FROM foundation.request_channel_origins
       WHERE request_id=$1 AND created_event_id IS NOT NULL`, [issued.requestId])).rows[0]?.id);
    if (endpointId === undefined) { throw new Error('Missing origin endpoint'); }
    // The original binding is revoked and the SAME endpoint gets a new ACTIVE binding of
    // ANOTHER identity. "Some ACTIVE binding exists" is no longer the access the receipt
    // was produced under, so the replay must be refused (§4 п.7).
    const foreign = await createIdentity(fixture.migrator);
    await fixture.migrator.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED',binding_version=binding_version+1,revoke_reason='CUSTOMER'
      WHERE endpoint_id=$1 AND state='ACTIVE'`, [endpointId]);
    await bindEndpoint(fixture.migrator, { endpointId, identityId: foreign.identityId, provider: 'TG' });
    expect(await refusalOf(async () => await fixture.asRuntime((client) =>
      bindPhoneEndpoint(client, h.ports(), command)))).toBe('NOT_FOUND');
  });

  /**
   * §4 п. 3/§4 п. 6: a REPLAY returns its receipt even with the budget exhausted.
   *
   * The attempt was already paid for by the call that wrote the event, so charging the
   * retry would answer `QUOTA` to a caller whose binding already exists — a successful
   * command would look like a refusal on its own retry.
   */
  it('returns the original binding receipt even when the presentation budget is spent', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const key = randomUUID();
    const ports = h.ports({ quotaBoundary: 'COMPOSITION',
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null,
        invitationIssue: null, invitationRedeem: 1 } });
    const consentEvidenceRef = randomUUID();
    const bind = async (attemptKey: string) => await fixture.asRuntime((client) => bindPhoneEndpoint(client,
      ports, { invitationId: issued.invitationId, token: issued.token,
        channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: issued.number }),
        key: attemptKey, acceptedTerms: true, consentEvidenceRef,
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }));
    // The composition spends BEFORE the command; the binding below is the one that call
    // paid for.
    expect(await durableQuota(fixture, { type: 'INVITE_REDEEM', key: subject, limit: 1 })).toBe(true);
    const first = await bind(key);
    expect(first.replayed).toBe(false);
    // The budget is now exhausted: a NEW key must be refused …
    expect(await durableQuota(fixture, { type: 'INVITE_REDEEM', key: subject, limit: 1 })).toBe(false);
    // … while the SAME key still answers with its original receipt, because the retry is
    // a replay of a command that was already paid for.
    const replay = await bind(key);
    expect(replay.replayed).toBe(true);
    expect(replay.requestId).toBe(first.requestId);
    expect(replay.eventId).toBe(first.eventId);
  });

  it('keeps an invitation attempt spent when the command that spent it rolls back', async () => {
    const issued = await invitation();
    const request = await fixture.basis((client) => requestRow(client, issued.requestId, false));
    if (!request) { throw new Error('Missing request'); }
    const etag = requestRepresentation('C', request, true).etag;
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const ports = h.ports({ quotaBoundary: 'COMPOSITION',
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null,
        invitationIssue: null, invitationRedeem: 2 } });
    // Every attempt below is refused AFTER the spend (the number is not the invited one),
    // so the command transaction always rolls back. The attempt is charged in its OWN
    // transaction first — exactly what the composition does — so the rollback cannot
    // refund it. An in-transaction counter would be refunded twice and the third call
    // would reach the number check again instead of the quota.
    const attempt = async () => await refusalOf(async () => {
      // The composition spends FIRST and refuses on an exhausted budget, before the
      // command opens — that ordering is what makes the counter survive a rollback.
      if (!await durableQuota(fixture, { type: 'INVITE_REDEEM', key: subject, limit: 2 })) {
        throw new RequestFailure('QUOTA');
      }
      await fixture.asRuntime((client) => bindPhoneEndpoint(client, ports, {
        invitationId: issued.invitationId, token: issued.token,
        channel: channelContext(tg.id, subject),
        proof: channelProof({ connectionId: tg.id, subject, number: syntheticNumber() }),
        key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: fixture.consentDocumentVersionId, ifMatch: etag }));
    });
    expect(await attempt()).toBe('NOT_FOUND');
    expect(await attempt()).toBe('NOT_FOUND');
    expect(await attempt()).toBe('QUOTA');
    // Three presentations were charged, and the third was refused: the bucket counts
    // the refused attempt too, so the counter is the number of attempts, not of grants.
    // The bucket is scoped to THIS presenting account, so the assertion does not depend on
    // what other tests in this file spent from their own buckets.
    expect(await invitationCounter(fixture, 'INVITE_REDEEM', subject)).toBe(3);
  });

  it('keeps an issuance attempt spent when the issuing command rolls back', async () => {
    const target = await converted();
    const staffTarget = await staffPhoneTarget(target);
    // A finite limit, so the counter is really charged: a `null` limit disables the
    // bucket entirely and would prove nothing.
    const ports = h.ports({ quotaBoundary: 'COMPOSITION',
      limits: { issueSource: null, issueGlobal: null, matchStaff: null, matchCity: null,
        invitationIssue: 1, invitationRedeem: null } });
    // The rollback is forced by the caller: the command itself would succeed, and the
    // attempt must still be charged (§4 п.3).
    await expect(fixture.asRuntime(async (client) => {
      await durableQuota(fixture, { type: 'INVITE_ISSUE', key: fixture.staffId, limit: 1 });
      await issuePhoneLink(client, ports, { ...staffTarget, callRef: `call-${randomUUID()}`,
        key: randomUUID() });
      throw new Error('forced rollback');
    })).rejects.toThrow('forced rollback');
    expect(await invitationCounter(fixture, 'INVITE_ISSUE', fixture.staffId)).toBe(1);
    const invitations = await fixture.basis(async (client) => (await client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM foundation.request_phone_link_challenges WHERE request_id=$1',
      [target.requestId])).rows[0]?.n);
    // The command really rolled back: no invitation row survived.
    expect(invitations).toBe(0);
  });

  /* ------------------------------------------------------------------ */
  /* The guards of the slice                                             */
  /* ------------------------------------------------------------------ */

  it('refuses a conversion edge that the draft and the code do not support', async () => {
    const owner = await createFormSession(fixture);
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    // An OPEN draft has no conversion edge, and the deferred guard says so at COMMIT.
    const state = await fixture.basis(async (client) => {
      try {
        await client.query(`INSERT INTO foundation.intake_preliminary_conversions
            (preliminary_id,request_id,owner_session_id,event_id,staff_id)
          VALUES ($1,$2,$3,$4,$5)`, [created.preliminaryId, randomUUID(), owner.sessionId,
          randomUUID(), fixture.staffId]);
        return 'INSERTED';
      } catch (error) { return (error as { code?: string }).code ?? 'OTHER'; }
    });
    expect(state).not.toBe('INSERTED');
  });

  /**
   * §3, D48: the edge is checked in BOTH directions.
   *
   * `intake_preliminary_conversions_guard` proves an edge names a consumed draft; it
   * fires only on INSERT into the edge. Without the reverse trigger, a draft and its
   * code could be driven to CONSUMED with no edge at all, and every reader would then
   * see a "converted" draft that never produced a request.
   */
  it('refuses a consumed draft and code with no conversion edge', async () => {
    const owner = await createFormSession(fixture);
    const created = await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId });
    const outcome = await fixture.basis(async (client) => {
      try {
        // The runtime holds these column UPDATE grants, so the only thing standing
        // between a caller and a request-less conversion is the deferred guard.
        await client.query(`UPDATE foundation.intake_preliminary_requests
          SET state='CONSUMED' WHERE id=$1`, [created.preliminaryId]);
        await client.query(`UPDATE foundation.intake_call_codes
          SET state='CONSUMED',consumed_by_request_id=$2,consumed_by_staff_id=$3,consumed_at=clock_timestamp()
          WHERE preliminary_id=$1`, [created.preliminaryId, randomUUID(), fixture.staffId]);
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        return 'CONSUMED';
      } catch (error) { return (error as { code?: string }).code ?? 'OTHER'; }
    });
    expect(outcome).toBe('23514');
  });

  it('keeps the invitation and the code append-only and single-transition', async () => {
    const issued = await invitation();
    const reopened = await fixture.basis(async (client) => {
      try {
        await client.query(`UPDATE foundation.request_phone_link_challenges
          SET state='ISSUED' WHERE id=$1`, [issued.invitationId]);
        return 'UPDATED';
      } catch (error) { return (error as { code?: string }).code ?? 'OTHER'; }
    });
    expect(reopened).not.toBe('UPDATED');
    const deleted = await fixture.basis(async (client) => {
      try {
        await client.query('DELETE FROM foundation.request_phone_link_challenges WHERE id=$1',
          [issued.invitationId]);
        return 'DELETED';
      } catch (error) { return (error as { code?: string }).code ?? 'OTHER'; }
    });
    expect(deleted).not.toBe('DELETED');
  });

  it('lets the runtime write a draft, a code and a journal row and isolates another city queue', async () => {
    const created = await create();
    const otherCityId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query('INSERT INTO foundation.service_cities(id,code) VALUES ($1,$2)',
        [otherCityId, `other-${otherCityId.slice(0, 8)}`]);
    });
    const otherQueue = await fixture.asRuntime((client) =>
      listPreliminary(client, h.ports(), { cityId: otherCityId, limit: 20 }));
    expect(otherQueue.items.some((item) => item.preliminaryId === created.preliminaryId)).toBe(false);
  });

  it('enforces ISSUE_SOURCE and ISSUE_GLOBAL quotas on preliminary creation', async () => {
    const owner = await createFormSession(fixture);
    const ports = h.ports({ limits: { issueSource: 1, issueGlobal: 2, matchStaff: null,
      matchCity: null, invitationIssue: null, invitationRedeem: null } });
    await create({ sessionId: owner.sessionId, evidenceRef: owner.consentId, ports });
    expect(await refusalOf(() => create({ sessionId: owner.sessionId, evidenceRef: owner.consentId, ports })))
      .toBe('QUOTA');
    const secondOwner = await createFormSession(fixture);
    await create({ sessionId: secondOwner.sessionId, evidenceRef: secondOwner.consentId, ports });
    const thirdOwner = await createFormSession(fixture);
    expect(await refusalOf(() => create({ sessionId: thirdOwner.sessionId, evidenceRef: thirdOwner.consentId, ports })))
      .toBe('QUOTA');
  });

  it('hides drafts whose code expired from listPreliminary and marks them EXPIRED in maintain', async () => {
    const shortPorts = h.ports({ codeTtlMs: 1 });
    const created = await create({ ports: shortPorts });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    const listed = await fixture.asRuntime((client) =>
      listPreliminary(client, h.ports(), { cityId: fixture.cityId, limit: 20 }));
    expect(listed.items.some((item) => item.preliminaryId === created.preliminaryId)).toBe(false);
    await fixture.asRuntime((client) => client.query('SELECT foundation.intake_preliminary_maintain(100)'));
    const { rows: [row] } = await fixture.migrator.query<{ draft_state: string; code_state: string }>(
      `SELECT p.state AS draft_state, c.state AS code_state
         FROM foundation.intake_preliminary_requests p
         JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id
        WHERE p.id=$1`, [created.preliminaryId]);
    expect(row).toEqual({ draft_state: 'EXPIRED', code_state: 'EXPIRED' });
  });

  it('excludes requests rows from listPreliminary (separate queue from requests)', async () => {
    const reqId = await createRequestWithEvent(fixture);
    const queue = await fixture.asRuntime((client) =>
      listPreliminary(client, h.ports(), { cityId: fixture.cityId, limit: 50 }));
    expect(queue.items.some((item) => item.preliminaryId === reqId)).toBe(false);
  });

  it('supports D76 EXISTING, CONTINUED and ISOLATED outcomes in bindPhoneEndpoint and blocks terminal/stale-revision', async () => {
    // 1. EXISTING (Б1): endpoint already bound to same number's identity
    const issued1 = await invitation();
    const req1 = await fixture.basis((client) => requestRow(client, issued1.requestId, false));
    if (!req1) { throw new Error('Missing req1'); }
    const subject1 = `tg-${randomBytes(6).toString('hex')}`;
    const ep1 = await createEndpoint(fixture.migrator, tg, subject1);
    const digest1 = h.digests.get(req1.current_contact_revision_id ?? '') ?? randomBytes(32);
    const id1 = (await createIdentity(fixture.migrator, {
      digest: digest1,
      ...(h.ring.activeNumberDigestKeyId === undefined ? {} : { digestKeyId: h.ring.activeNumberDigestKeyId }),
    })).identityId;
    await bindEndpoint(fixture.migrator, { endpointId: ep1, identityId: id1, provider: 'TG' });
    const bound1 = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued1.invitationId, token: issued1.token,
      channel: channelContext(tg.id, subject1),
      proof: channelProof({ connectionId: tg.id, subject: subject1, number: issued1.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', req1, true).etag,
    }));
    expect(bound1.replayed).toBe(false);
    const { rows: [orig1] } = await fixture.migrator.query<{ identity_id: string }>(
      'SELECT identity_id FROM foundation.request_channel_origins WHERE request_id=$1', [issued1.requestId]);
    expect(orig1?.identity_id).toBe(id1);

    // 2. ISOLATED (Б4): number has a known reissue marker (closed period + reissue)
    const issued2 = await invitation();
    const req2 = await fixture.basis((client) => requestRow(client, issued2.requestId, false));
    if (!req2) { throw new Error('Missing req2'); }
    const subject2 = `tg-${randomBytes(6).toString('hex')}`;
    const digest2 = h.digests.get(req2.current_contact_revision_id ?? '') ?? randomBytes(32);
    const old2 = await createIdentity(fixture.migrator, {
      digest: digest2,
      ...(h.ring.activeNumberDigestKeyId === undefined ? {} : { digestKeyId: h.ring.activeNumberDigestKeyId }),
    });
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.phone_identity_numbers
        SET valid_to=valid_from + interval '1 millisecond', ended_reason='REISSUED' WHERE id=$1`, [old2.numberId]);
    });
    const bound2 = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued2.invitationId, token: issued2.token,
      channel: channelContext(tg.id, subject2),
      proof: channelProof({ connectionId: tg.id, subject: subject2, number: issued2.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', req2, true).etag,
    }));
    expect(bound2.replayed).toBe(false);
    const { rows: [orig2] } = await fixture.migrator.query<{ identity_id: string }>(
      'SELECT identity_id FROM foundation.request_channel_origins WHERE request_id=$1', [issued2.requestId]);
    expect(orig2?.identity_id).toBeTruthy();
    expect(orig2?.identity_id).not.toBe(old2.identityId);
    const { rows: [iso2] } = await fixture.migrator.query<{ outcome: string; rule: string; reason: string }>(
      `SELECT outcome,rule,reason FROM foundation.identity_continuations
       WHERE created_identity_id=$1 ORDER BY decided_at DESC LIMIT 1`, [orig2?.identity_id]);
    expect(iso2).toEqual({ outcome: 'ISOLATED', rule: 'B4', reason: 'REISSUED' });

    // 2b. CONTINUED (Б3 within threshold): open period + recent identity activity without an active TG binding continues old2b
    const issued2b = await invitation();
    const req2b = await fixture.basis((client) => requestRow(client, issued2b.requestId, false));
    if (!req2b?.current_contact_revision_id) { throw new Error('Missing req2b'); }
    const digest2b = h.digests.get(req2b.current_contact_revision_id) ?? randomBytes(32);
    const old2b = await createIdentity(fixture.migrator, {
      digest: digest2b,
      ...(h.ring.activeNumberDigestKeyId === undefined ? {} : { digestKeyId: h.ring.activeNumberDigestKeyId }),
    });
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.identity_activity(identity_id,last_qualified_at)
        VALUES ($1,clock_timestamp() - interval '1 day')`, [old2b.identityId]);
    });
    const subject2b = `tg-${randomBytes(6).toString('hex')}`;
    const bound2b = await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued2b.invitationId, token: issued2b.token,
      channel: channelContext(tg.id, subject2b),
      proof: channelProof({ connectionId: tg.id, subject: subject2b, number: issued2b.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', req2b, true).etag,
    }));
    expect(bound2b.replayed).toBe(false);
    const { rows: [orig2b] } = await fixture.migrator.query<{ identity_id: string }>(
      'SELECT identity_id FROM foundation.request_channel_origins WHERE request_id=$1', [issued2b.requestId]);
    expect(orig2b?.identity_id).toBe(old2b.identityId);
    const { rows: [cont2b] } = await fixture.migrator.query<{ outcome: string }>(
      `SELECT outcome FROM foundation.identity_continuations
       WHERE identity_id=$1 ORDER BY decided_at DESC LIMIT 1`, [old2b.identityId]);
    expect(cont2b?.outcome).toBe('CONTINUED');

    // 3. Terminal request (CANCELLED) returns NOT_FOUND, not 412 or 503
    const issued3 = await invitation();
    const req3 = await fixture.basis((client) => requestRow(client, issued3.requestId, false));
    const contactRev = req3?.current_contact_revision_id;
    const addressRev = req3?.current_address_revision_id;
    const applianceRev = req3?.current_appliance_revision_id;
    const preferenceRev = req3?.current_preference_revision_id;
    if (!req3 || !contactRev || !addressRev || !applianceRev || !preferenceRev) {
      throw new Error('Missing req3');
    }
    await fixture.asRuntime(async (client) => {
      const next = await updateRequestRow(client, req3, 'CANCELLED', req3.type, {
        contact: contactRev, address: addressRev,
        appliance: applianceRev, preference: preferenceRev,
        assessment: req3.current_assessment_id,
      });
      await writeEffect(client, h.ring, next, {
        actor: { kind: 'STAFF', id: fixture.staffId }, command: 'CancelRequest',
        key: randomUUID(), target: null, match: requestRepresentation('STAFF', req3, true).etag,
        body: { reasonCode: 'TEST_CANCEL' },
      }, randomUUID(), randomUUID());
    });
    const closedReq3 = await fixture.basis((client) => requestRow(client, issued3.requestId, false));
    if (!closedReq3) { throw new Error('Missing closed req3'); }
    const subject3 = `tg-${randomBytes(6).toString('hex')}`;
    expect(await refusalOf(async () => await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued3.invitationId, token: issued3.token,
      channel: channelContext(tg.id, subject3),
      proof: channelProof({ connectionId: tg.id, subject: subject3, number: issued3.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', closedReq3, true).etag,
    })))).toBe('NOT_FOUND');

    // Also confirmPhoneCallback rejects a fresh key on a CANCELLED request with CONFLICT
    expect(await refusalOf(async () => await fixture.asRuntime((client) => confirmPhoneCallback(client, h.ports(), {
      requestId: issued3.requestId, contactRevisionId: contactRev, staffId: fixture.staffId,
      callRef: 'late-call', key: randomUUID(), ifMatch: requestRepresentation('STAFF', closedReq3, true).etag,
    })))).toBe('CONFLICT');

    // 3b. Stale contact revision returns NOT_FOUND
    const issued4 = await invitation();
    const req4 = await fixture.basis((client) => requestRow(client, issued4.requestId, false));
    if (!req4 || !req4.current_address_revision_id || !req4.current_appliance_revision_id || !req4.current_preference_revision_id) {
      throw new Error('Missing req4');
    }
    await fixture.basis(async (client) => {
      const cell2 = randomUUID();
      const rev2 = randomUUID();
      await client.query(`INSERT INTO foundation.request_payload_cells
        (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
        VALUES ($1,$2,'CONTACT',2,'payload-2026-01',$3,$4,$5,$6,'p05/payload/v1/synthetic')`,
      [cell2, issued4.requestId, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16)]);
      await client.query(`INSERT INTO foundation.request_contact_revisions(id,request_id,revision,mode,payload_cell_id)
        VALUES ($1,$2,2,'PHONE',$3)`, [rev2, issued4.requestId, cell2]);
      const next = await updateRequestRow(client, req4, req4.status, req4.type, {
        contact: rev2, address: req4.current_address_revision_id,
        appliance: req4.current_appliance_revision_id, preference: req4.current_preference_revision_id,
        assessment: req4.current_assessment_id,
      });
      await writeEffect(client, h.ring, next, {
        actor: { kind: 'STAFF', id: fixture.staffId }, command: 'ChangeDetails',
        key: randomUUID(), target: null, match: requestRepresentation('STAFF', req4, true).etag,
        body: {},
      }, randomUUID(), randomUUID());
    });
    const staleReq4 = await fixture.basis((client) => requestRow(client, issued4.requestId, false));
    if (!staleReq4) { throw new Error('Missing staleReq4'); }
    const subject4 = `tg-${randomBytes(6).toString('hex')}`;
    expect(await refusalOf(async () => await fixture.asRuntime((client) => bindPhoneEndpoint(client, h.ports(), {
      invitationId: issued4.invitationId, token: issued4.token,
      channel: channelContext(tg.id, subject4),
      proof: channelProof({ connectionId: tg.id, subject: subject4, number: issued4.number }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      ifMatch: requestRepresentation('C', staleReq4, true).etag,
    })))).toBe('NOT_FOUND');
  });
});
