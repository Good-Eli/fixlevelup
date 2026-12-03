/**
 * P07-03a · the web channel link, proven against a real P07 database
 * (docs/P07-03-CONTRACT.md §2, §6 «03a»).
 *
 * The tests drive `intake/channel-link.ts` under the RUNTIME role inside real
 * transactions. That is the only honest way to prove this slice: the interesting
 * failures are "does the schema, under the runtime's column grants, let this step
 * happen" and "does the deferred effect guard refuse this half-aggregate", and both
 * are invisible to a mocked test.
 *
 * The F authority is a `LinkSession` built by the test the way the service builds
 * it: the anchor id plus the live recheck. The service itself (which mints the real
 * anchor through `prepareRequestProof`) and the HTTP transport are named as an
 * explicit gap in the slice report rather than pretended.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { createConnection, createEndpoint, createIdentity, createProof, bindEndpoint, p07DatabaseIntegration,
  seedWaitingRequest, sqlStateOf, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture, WaitingRequestSeed } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import {
  claimChannelLink, confirmChannelLink, issueChannelLink, maskNumber, pairingChallenge, publicLinkState,
  readChannelLink, spendClaimAttempt, tokenMatches,
} from '../src/requests/intake/channel-link.js';
import type { ChannelLinkPorts, ClaimAttempt, LinkSession } from '../src/requests/intake/channel-link.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { requestRow } from '../src/requests/intake/store.js';
import { numberDigest } from '../src/requests/identity/number.js';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { RequestFailure } from '../src/requests/intake/errors.js';

const ENVIRONMENT = 'SYNTHETIC';
const TTL_MS = 30 * 60 * 1000;
const ZERO_ETAG = `"p05-r1-${'0'.repeat(64)}"`;

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

const KEYS = ring();

/** In-memory key-slot directory: the link path never touches a managed slot. */
function keySlots(): PayloadKeySlots {
  return { environment: ENVIRONMENT,
    create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

/** The ports a composition supplies; only `permits`/`readiness` vary per test. */
function ports(fixture: P07Fixture, overrides: Partial<ChannelLinkPorts> = {}): ChannelLinkPorts {
  return {
    ring: KEYS, keySlots: keySlots(), environment: ENVIRONMENT, channelEnvironment: ENVIRONMENT,
    linkTtlMs: TTL_MS,
    claimAttempts: 5,
    activityPolicy: () => ({ months: 6, revision: 'p07-03-fixture' }),
    policyId: fixture.policyId,
    workflow: async (client: PoolClient, policyId: string) => {
      const { rows: [row] } = await client.query<{ workflow_version: string }>(
        'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [policyId]);
      return row?.workflow_version ?? 'wf-r2-p05-v1';
    },
    readiness: async (client: PoolClient) => {
      // The saved choice names its provider/versions; the fixture resolves them to the
      // single ACTIVE connection of this environment, exactly as the composition does.
      const { rows: [row] } = await client.query<{ id: string }>(`SELECT id
        FROM foundation.channel_connections WHERE environment=$1 AND state='ACTIVE'
        ORDER BY created_at, id LIMIT 1`, [ENVIRONMENT]);
      return row === undefined ? undefined : { connectionId: row.id };
    },
    permits: () => Promise.resolve({ platform: true, optIn: true }),
    consentDocumentVersion: async (client: PoolClient) => {
      const { rows: [row] } = await client.query<{ current_version_id: string }>(
        'SELECT current_version_id FROM foundation.legal_documents WHERE id=$1', [fixture.consentDocumentId]);
      return row?.current_version_id ?? '';
    },
    syntheticChannel: (channel) => channel.environment === 'SYNTHETIC',
    ...overrides,
  };
}

/** The locked F authority of the original session, as the service builds it. */
function session(seed: WaitingRequestSeed): LinkSession {
  return { sessionId: seed.sessionId, recheck: () => Promise.resolve(new Date()) };
}

/**
 * The document version the customer actually accepted at CLAIM.
 *
 * CONFIRM compares the snapshot's version against the CURRENT one and refuses when
 * they differ, so a fixture that claimed under an arbitrary UUID would (correctly)
 * fail its own confirm.
 */
async function acceptedConsentVersion(fixture: Pick<P07Fixture, 'basis' | 'consentDocumentId'>): Promise<string> {
  const rows = await fixture.basis(async (client: PoolClient) =>
    (await client.query<{ current_version_id: string }>(
      'SELECT current_version_id FROM foundation.legal_documents WHERE id=$1',
      [fixture.consentDocumentId])).rows);
  const current = rows[0]?.current_version_id;
  if (!current) { throw new Error('Fixture consent document has no current version'); }
  return current;
}

function context(connectionId: string, subject: string,
  provider: P07ChannelContext['provider'] = 'TG'): P07ChannelContext {
  return { provider, connectionId, subject, displayName: 'Клиент', environment: ENVIRONMENT };
}

function proofFor(input: { connectionId: string; subject: string; number: string;
  provider?: P07ChannelContext['provider']; fresh?: boolean; receivedAt?: Date;
  validUntil?: Date; issuedAt?: Date }): P07ChannelProof {
  const now = Date.now();
  const issuedAt = input.issuedAt ?? new Date(now - 60_000);
  const receivedAt = input.receivedAt ?? new Date(now - 30_000);
  const validUntil = input.validUntil ?? new Date(now + 600_000);
  const provider = input.provider ?? 'TG';
  return { provider, connectionId: input.connectionId, subject: input.subject,
    method: provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT', number: input.number,
    payloadSha256: randomBytes(32).toString('hex'), issuedAt: issuedAt.toISOString(),
    admission: { receivedAt: receivedAt.toISOString(), validUntil: validUntil.toISOString(),
      fresh: input.fresh ?? true },
    senderLink: provider === 'TG'
      ? { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' }
      : { kind: 'MAX_BOT_HMAC', hmacVerified: true } };
}

async function refusalOf(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

/** A fresh synthetic number per call, so identities never collide by accident. */
const number = (): string => `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

p07DatabaseIntegration('P07-03a web channel link', () => {
  let fixture: P07Fixture;
  let tg: ConnectionRow;
  let vk: ConnectionRow;

  beforeAll(async () => {
    fixture = await startP07Database();
    tg = await createConnection(fixture.migrator, { provider: 'TG', environment: ENVIRONMENT });
    vk = await createConnection(fixture.migrator, { provider: 'VK', environment: ENVIRONMENT });
  });
  afterAll(async () => { await fixture.close(); });

  /** The ETag the form holds for a request, read the way the service reads it. */
  async function etagOf(client: PoolClient, requestId: string): Promise<string> {
    const row = await requestRow(client, requestId, false);
    if (!row) { throw new Error('Missing request'); }
    return requestRepresentation('F', row, true).etag;
  }

  async function issue(seed: WaitingRequestSeed, overrides: Partial<ChannelLinkPorts> = {},
    options: { readonly key?: string; readonly sessionId?: string; readonly ifMatch?: string;
      readonly requestId?: string } = {}) {
    return await fixture.asRuntime(async (client) => issueChannelLink(client, ports(fixture, overrides), {
      requestId: options.requestId ?? seed.requestId,
      session: { ...session(seed), sessionId: options.sessionId ?? seed.sessionId },
      key: options.key ?? randomUUID(),
      ifMatch: options.ifMatch ?? await etagOf(client, options.requestId ?? seed.requestId) }));
  }

  async function issueRefusal(seed: WaitingRequestSeed, overrides: Partial<ChannelLinkPorts> = {},
    options: { readonly key?: string; readonly sessionId?: string; readonly ifMatch?: string } = {}) {
    return await fixture.asRuntime(async (client) => {
      const ifMatch = options.ifMatch ?? await etagOf(client, seed.requestId);
      return await refusalOf(() => issueChannelLink(client, ports(fixture, overrides), {
        requestId: seed.requestId,
        session: { ...session(seed), sessionId: options.sessionId ?? seed.sessionId },
        key: options.key ?? randomUUID(), ifMatch }));
    });
  }

  async function read(seed: WaitingRequestSeed, linkId: string,
    overrides: Partial<ChannelLinkPorts> = {}) {
    return await fixture.asRuntime((client) => readChannelLink(client, ports(fixture, overrides),
      { session: session(seed), requestId: seed.requestId, linkId }));
  }

  /** How many attempts the link has already absorbed, read with the owner's privileges. */
  async function attemptsOf(linkId: string): Promise<number> {
    const { rows: [row] } = await fixture.migrator.query<{ claim_attempts: number }>(
      'SELECT claim_attempts FROM foundation.channel_link_challenges WHERE id=$1', [linkId]);
    if (!row) { throw new Error('Missing link'); }
    return row.claim_attempts;
  }

  /**
   * Withdraw the F consent that authorised the original submission.
   *
   * The row is written exactly as the legal port writes a revocation: a `REVOKED` event
   * that supersedes the `GIVEN` of the submit edge. The consent guard refuses anything
   * else, so this cannot quietly produce a state the production path could not.
   */
  async function revokeFormConsent(seed: WaitingRequestSeed): Promise<void> {
    const { rows: [edge] } = await fixture.basis((client) => client.query<{ consent_id: string }>(
      'SELECT consent_id FROM foundation.request_session_submits WHERE request_id=$1', [seed.requestId]));
    if (!edge) { throw new Error('Missing submit edge'); }
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.consent_records
          (id,session_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
        SELECT gen_random_uuid(),g.session_id,g.document_id,g.document_version_id,'REQUEST_PROCESSING','REVOKED',
          v.legal_basis,'FORM',gen_random_uuid(),g.id
        FROM foundation.consent_records g
        JOIN foundation.legal_document_versions v ON v.id=g.document_version_id
        WHERE g.id=$1`, [edge.consent_id]);
    });
  }

  async function confirm(seed: WaitingRequestSeed, linkId: string, input: {
    readonly candidateVersion: number; readonly pairing: string; readonly confirmed: boolean;
    readonly key?: string; readonly ifMatch?: string; readonly sessionId?: string;
  }, overrides: Partial<ChannelLinkPorts> = {}) {
    return await fixture.asRuntime(async (client) => confirmChannelLink(client, ports(fixture, overrides), {
      linkId, session: { ...session(seed), sessionId: input.sessionId ?? seed.sessionId },
      candidateVersion: input.candidateVersion, pairing: input.pairing, confirmed: input.confirmed,
      key: input.key ?? randomUUID(),
      ifMatch: input.ifMatch ?? await etagOf(client, seed.requestId) }));
  }

  async function confirmRefusal(seed: WaitingRequestSeed, linkId: string, input: {
    readonly candidateVersion: number; readonly pairing: string; readonly confirmed: boolean;
    readonly key?: string; readonly ifMatch?: string; readonly sessionId?: string;
  }, overrides: Partial<ChannelLinkPorts> = {}) {
    return await fixture.asRuntime(async (client) => {
      const ifMatch = input.ifMatch ?? await etagOf(client, seed.requestId);
      return await refusalOf(() => confirmChannelLink(client, ports(fixture, overrides), {
        linkId, session: { ...session(seed), sessionId: input.sessionId ?? seed.sessionId },
        candidateVersion: input.candidateVersion, pairing: input.pairing, confirmed: input.confirmed,
        key: input.key ?? randomUUID(), ifMatch }));
    });
  }

  /**
   * A claim as the SERVICE runs it: the attempt is spent in its own committed
   * transaction (`T_quota`), then the claim itself runs in a second one.
   *
   * That split is not a test convenience — it is the production shape, and the whole
   * point of the durable counter: a refusal inside the second transaction rolls it
   * back, while the attempt stays spent.
   */
  async function claim(_seed: WaitingRequestSeed, linkId: string, token: string, rawNumber: string,
    options: { readonly subject?: string; readonly accepted?: boolean; readonly fresh?: boolean;
      readonly provider?: P07ChannelContext['provider']; readonly proof?: P07ChannelProof;
      readonly ports?: Partial<ChannelLinkPorts> } = {}) {
    const subject = options.subject ?? `tg-${randomBytes(6).toString('hex')}`;
    const acceptedVersion = await acceptedConsentVersion(fixture);
    const overrides = options.ports ?? {};
    const attempt = await fixture.asRuntime((client) =>
      spendClaimAttempt(client, ports(fixture, overrides), { linkId, token }));
    expect(attempt.admitted).toBe(true);
    return await fixture.asRuntime((client) => claimChannelLink(client, ports(fixture, overrides), {
      linkId, token, channel: context(tg.id, subject, options.provider ?? 'TG'),
      proof: options.proof ?? proofFor({ connectionId: tg.id, subject, number: rawNumber,
        provider: options.provider ?? 'TG', fresh: options.fresh ?? true }),
      key: randomUUID(), acceptedTerms: options.accepted ?? true,
      consentEvidenceRef: randomUUID(), consentDocumentVersionId: acceptedVersion, attempt }));
  }

  /** The service's claim: the durable spend first, then the claim in a second transaction. */
  async function claimRefusal(linkId: string, token: string, rawNumber: string,
    options: { readonly subject?: string; readonly accepted?: boolean; readonly fresh?: boolean;
      readonly channel?: P07ChannelContext; readonly ports?: Partial<ChannelLinkPorts> } = {}) {
    const subject = options.subject ?? `tg-${randomBytes(6).toString('hex')}`;
    const acceptedVersion = await acceptedConsentVersion(fixture);
    const overrides = options.ports ?? {};
    return await fixture.asRuntime(async (client) => {
      let spent: ClaimAttempt;
      try {
        spent = await spendClaimAttempt(client, ports(fixture, overrides), { linkId, token });
      } catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
      if (!spent.admitted) { return 'NOT_FOUND'; }
      return await refusalOf(() => claimChannelLink(client, ports(fixture, overrides), {
        linkId, token, channel: options.channel ?? context(tg.id, subject),
        proof: proofFor({ connectionId: tg.id, subject, number: rawNumber,
          fresh: options.fresh ?? true }),
        key: randomUUID(), acceptedTerms: options.accepted ?? true,
        consentEvidenceRef: randomUUID(), consentDocumentVersionId: acceptedVersion, attempt: spent }));
    });
  }

  /**
   * The claim WITHOUT the durable spend, so the test can prove what each half does.
   *
   * The service never calls it this way; it exists to show that the claim re-reads the
   * bound from the locked row and that a plain in-transaction increment would have been
   * rolled back by the very refusal it counted.
   */
  /**
   * The claim with a reservation the CALLER invented.
   *
   * The service never calls it this way. It exists to prove that a reservation is only
   * accepted when the server sealed it: a record that merely looks like one must not let
   * a caller skip the spend, or the bound would bound nothing. The claim itself never
   * writes `claim_attempts` — that is the durable half's job.
   */
  async function claimInOneTransaction(linkId: string, token: string, rawNumber: string,
    options: { readonly subject?: string; readonly accepted?: boolean;
      readonly ports?: Partial<ChannelLinkPorts> } = {}) {
    const subject = options.subject ?? `tg-${randomBytes(6).toString('hex')}`;
    const acceptedVersion = await acceptedConsentVersion(fixture);
    const forged = { linkId, sequence: 1, admitted: true, seal: 'not-a-real-seal' } as ClaimAttempt;
    return await fixture.asRuntime((client) => refusalOf(() => claimChannelLink(client,
      ports(fixture, options.ports ?? {}), { linkId, token, channel: context(tg.id, subject),
        proof: proofFor({ connectionId: tg.id, subject, number: rawNumber }),
        key: randomUUID(), acceptedTerms: options.accepted ?? true,
        consentEvidenceRef: randomUUID(), consentDocumentVersionId: acceptedVersion, attempt: forged })));
  }

  /** Issue + claim, returning the link and its fixed candidate projection. */
  async function claimed(seed: WaitingRequestSeed, rawNumber: string) {
    const link = await issue(seed);
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const answer = await claim(seed, link.linkId, link.token, rawNumber, { subject });
    const view = await read(seed, link.linkId);
    return { link, answer, subject, view };
  }

  it('issues one link for a waiting request and never stores the raw token', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect(link.state).toBe('PENDING');
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(link.candidateVersion).toBeNull();
    expect(link.candidateMask).toBeNull();
    expect(link.pairing).toBeNull();
    const { rows: [row] } = await fixture.migrator.query<{ token_hash: Buffer; state: string }>(
      'SELECT token_hash,state FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    expect(row?.state).toBe('ISSUED');
    expect(row?.token_hash).toHaveLength(32);
    expect(row?.token_hash.toString('base64url')).not.toContain(link.token);
    expect(publicLinkState('ISSUED')).toBe('PENDING');
    expect(publicLinkState('CANDIDATE')).toBe('CLAIMED');
  });

  it('replays the same key without handing out the token again', async () => {
    const seed = await seedWaitingRequest(fixture);
    const key = randomUUID();
    const first = await issue(seed, {}, { key });
    const second = await issue(seed, {}, { key });
    expect(second.replayed).toBe(true);
    expect(second.linkId).toBe(first.linkId);
    expect(second.token).toBe('');
    expect(second.state).toBe('PENDING');
  });

  it('refuses the same key under a foreign session with the neutral answer', async () => {
    const a = await seedWaitingRequest(fixture);
    const b = await seedWaitingRequest(fixture);
    const key = randomUUID();
    await issue(a, {}, { key });
    // Another request under another session is not a reuse of THIS intent: the submit
    // edge is checked first, so the answer is the neutral NOT_FOUND and never a hint
    // that the key exists somewhere else.
    const code = await fixture.asRuntime(async (client) => {
      const ifMatch = await etagOf(client, b.requestId);
      return await refusalOf(() => issueChannelLink(client, ports(fixture), { requestId: b.requestId,
        session: { ...session(b), sessionId: a.sessionId }, key, ifMatch }));
    });
    expect(code).toBe('NOT_FOUND');
  });

  it('refuses Issue on a stale If-Match before any effect', async () => {
    const seed = await seedWaitingRequest(fixture);
    const code = await issueRefusal(seed, {}, { ifMatch: ZERO_ETAG });
    expect(code).toBe('PRECONDITION_FAILED');
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.channel_link_challenges WHERE request_id=$1', [seed.requestId]);
    expect(rows).toHaveLength(0);
  });

  it('revokes the previous open link when a new key issues another one', async () => {
    const seed = await seedWaitingRequest(fixture);
    const first = await issue(seed);
    const second = await issue(seed);
    expect(second.linkId).not.toBe(first.linkId);
    const { rows } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_link_challenges WHERE request_id=$1 ORDER BY issued_at',
      [seed.requestId]);
    expect(rows.map((row) => row.state).sort()).toEqual(['ISSUED', 'REVOKED']);
    // The original F sees the REVOKED state of its own replaced link — and can never
    // confirm it, because only an ISSUED/CANDIDATE link reaches CLAIM.
    expect((await read(seed, first.linkId)).state).toBe('REVOKED');
    expect((await read(seed, second.linkId)).linkId).toBe(second.linkId);
  });

  it('refuses a link for a request that is not waiting, and for a foreign session', async () => {
    const seed = await seedWaitingRequest(fixture);
    expect(await issueRefusal(seed, {}, { sessionId: randomUUID() })).toBe('NOT_FOUND');
    const { link, view } = await claimed(seed, number());
    await confirm(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true });
    expect(await issueRefusal(seed)).toBe('LINK_ALREADY_USED');
  });

  it('refuses a VK link while D21 keeps VK proof closed, even for a legacy wait', async () => {
    const seed = await seedWaitingRequest(fixture, { provider: 'VK' });
    expect(vk.provider).toBe('VK');
    expect(await issueRefusal(seed)).toBe('CHANNEL_NOT_READY');
  });

  it('refuses Issue when the composition says the connection is not ready', async () => {
    const seed = await seedWaitingRequest(fixture);
    expect(await issueRefusal(seed, { readiness: () => Promise.resolve(undefined) }))
      .toBe('CHANNEL_NOT_READY');
  });

  it('claims the link once and fixes the candidate with a server-built mask', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const { link, answer, view, subject } = await claimed(seed, raw);
    // The platform answer is NEUTRAL: it names no state, version, mask or request.
    expect(answer).toEqual({ accepted: true });
    expect(view.state).toBe('CLAIMED');
    expect(view.candidateVersion).toBe(1);
    expect(view.candidateMask).toBe(maskNumber(raw));
    expect(view.candidateMask).not.toBe(raw);
    expect(JSON.stringify(view)).not.toContain(raw);
    const { rows: [candidate] } = await fixture.migrator.query<{ candidate_proof_id: string }>(
      'SELECT candidate_proof_id FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    expect(view.pairing).toBe(pairingChallenge(KEYS, link.linkId, 1, candidate?.candidate_proof_id ?? ''));
    // A second claim by the SAME account is the same neutral answer.
    const again = await claim(seed, link.linkId, link.token, raw, { subject });
    expect(again).toEqual({ accepted: true });
  });

  it('answers NOT_FOUND when another endpoint tries to take a fixed candidate', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const { link } = await claimed(seed, raw);
    const other = `tg-${randomBytes(6).toString('hex')}`;
    // Neutrality (§2.2): a second platform account learns nothing — not even that the
    // link was already claimed by somebody else.
    expect(await claimRefusal(link.linkId, link.token, raw, { subject: other }))
      .toBe('NOT_FOUND');
  });

  it('answers NOT_FOUND for a wrong token, an expired link and a revoked one', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect(await claimRefusal(link.linkId, mintOther(), number())).toBe('NOT_FOUND');
    expect(await claimRefusal(link.linkId, link.token, number(), { fresh: false }))
      .toBe('CHANNEL_PROOF_STALE');
    // A one-millisecond link is a REAL expiry: `expires_at` is immutable by design,
    // so the window is shortened at issue time instead of being rewritten later.
    const shortLived = await issue(seed, { linkTtlMs: 1 });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    expect(await claimRefusal(shortLived.linkId, shortLived.token, number())).toBe('NOT_FOUND');
    expect((await read(seed, shortLived.linkId)).state).toBe('EXPIRED');
    // A second Issue revokes an open link; CLAIM answers NOT_FOUND and CONFIRM answers LINK_ALREADY_USED.
    const toRevoke = await issue(seed);
    await issue(seed);
    expect(await claimRefusal(toRevoke.linkId, toRevoke.token, number())).toBe('NOT_FOUND');
    expect((await read(seed, toRevoke.linkId)).state).toBe('REVOKED');
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    expect(await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture), {
      linkId: toRevoke.linkId, session: session(seed), candidateVersion: 1,
      pairing: 'stale', confirmed: true, key: randomUUID(), ifMatch,
    }))).toBe('LINK_ALREADY_USED');
  });

  it('requires an explicit acceptance of the terms before a claim', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect(await claimRefusal(link.linkId, link.token, number(), { accepted: false }))
      .toBe('LINK_CONFIRMATION_REQUIRED');
  });

  it('confirms once: one transition, one consumed proof, one origin and one consent', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const { link, view } = await claimed(seed, raw);
    const confirmed = await confirm(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true });
    expect(confirmed.state).toBe('CONFIRMED');
    expect(confirmed.status).toBe('MANAGER_REVIEW');
    expect(confirmed.version).toBe(2);
    const { rows: [request] } = await fixture.migrator.query<{ status: string; row_version: number }>(
      'SELECT status,row_version FROM foundation.requests WHERE id=$1', [seed.requestId]);
    expect(request).toMatchObject({ status: 'MANAGER_REVIEW', row_version: 2 });
    const { rows: [origin] } = await fixture.migrator.query<{ consent_id: string; proof_id: string }>(
      'SELECT consent_id,proof_id FROM foundation.request_channel_origins WHERE request_id=$1',
      [seed.requestId]);
    expect(origin?.proof_id).toBeTruthy();
    const { rows: [proof] } = await fixture.migrator.query<{ state: string;
      consumed_by_request_id: string }>(`SELECT state,consumed_by_request_id
      FROM foundation.channel_proofs WHERE id=$1`, [origin?.proof_id]);
    expect(proof).toMatchObject({ state: 'CONSUMED', consumed_by_request_id: seed.requestId });
    const { rows: [consent] } = await fixture.migrator.query<{ source: string; action: string }>(
      'SELECT source,action FROM foundation.consent_records WHERE id=$1', [origin?.consent_id]);
    expect(consent).toMatchObject({ source: 'CHANNEL', action: 'GIVEN' });
    const { rows: snapshots } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.channel_link_candidate_payloads WHERE challenge_id=$1', [link.linkId]);
    expect(snapshots).toHaveLength(0);
    // The link now reads as CONFIRMED for its own session and never reopens.
    expect((await read(seed, link.linkId)).state).toBe('CONFIRMED');
  });

  it('returns the ORIGINAL receipt when the same confirmation key is replayed', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    const key = randomUUID();
    // The validator is read ONCE, before the first command. A helper that recomputed
    // it per call would make this test pass even if the replay ignored the validator
    // entirely, because the second call would always present a fresh matching one.
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const input = { candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '',
      confirmed: true, key, ifMatch };
    const first = await confirm(seed, link.linkId, input);
    const second = await confirm(seed, link.linkId, input);
    expect(second.replayed).toBe(true);
    expect(second.version).toBe(first.version);
    expect(second.publicNumber).toBe(first.publicNumber);
    expect(second.status).toBe(first.status);
    // §2.6: the SAME key with a DIFFERENT validator is a different command, not a replay.
    const changed = await confirmRefusal(seed, link.linkId, { ...input, ifMatch: `${ifMatch}-other` });
    expect(changed).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('refuses confirmation before a claim and without an explicit confirmation', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect(await confirmRefusal(seed, link.linkId, { candidateVersion: 1, pairing: 'x',
      confirmed: true })).toBe('LINK_CLAIM_REQUIRED');
    const { link: claimedLink, view } = await claimed(seed, number());
    expect(await confirmRefusal(seed, claimedLink.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '', confirmed: false }))
      .toBe('LINK_CONFIRMATION_REQUIRED');
  });

  it('refuses a changed candidate version or pairing, and a stale If-Match', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: (view.candidateVersion ?? 0) + 1, pairing: view.pairing ?? '',
      confirmed: true })).toBe('LINK_CANDIDATE_CHANGED');
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: 'not-the-challenge',
      confirmed: true })).toBe('LINK_CANDIDATE_CHANGED');
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '', confirmed: true,
      ifMatch: ZERO_ETAG })).toBe('PRECONDITION_FAILED');
  });

  it('refuses a confirmation from a session that is not the link owner', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '', confirmed: true,
      sessionId: randomUUID() })).toBe('NOT_FOUND');
  });

  it('refuses a proof that was consumed by another request before the confirmation', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    const otherRequest = await seedWaitingRequest(fixture);
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.channel_proofs SET state='CONSUMED',consumed_by_request_id=$2
        WHERE id=(SELECT candidate_proof_id FROM foundation.channel_link_challenges WHERE id=$1)`,
      [link.linkId, otherRequest.requestId]);
    });
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '', confirmed: true }))
      .toBe('CHANNEL_PROOF_REQUIRED');
  });

  it('refuses a confirmation whose E permits are not live and leaves the request waiting', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    expect(await confirmRefusal(seed, link.linkId, {
      candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '', confirmed: true },
    { permits: () => Promise.resolve({ platform: false, optIn: true }) })).toBe('CHANNEL_NOT_READY');
    const { rows: [request] } = await fixture.migrator.query<{ status: string }>(
      'SELECT status FROM foundation.requests WHERE id=$1', [seed.requestId]);
    expect(request?.status).toBe('WAITING_TELEGRAM_LINK');
  });

  it('keeps one proof usable by exactly one request even across two waiting requests', async () => {
    const first = await seedWaitingRequest(fixture);
    const second = await seedWaitingRequest(fixture);
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const proof = proofFor({ connectionId: tg.id, subject, number: raw });
    const linkA = await issue(first);
    await claim(first, linkA.linkId, linkA.token, raw, { subject, proof });
    const viewA = await read(first, linkA.linkId);
    expect((await confirm(first, linkA.linkId, { candidateVersion: viewA.candidateVersion ?? 0,
      pairing: viewA.pairing ?? '', confirmed: true })).state).toBe('CONFIRMED');
    const linkB = await issue(second);
    const bVersion = await acceptedConsentVersion(fixture);
    const bAttempt = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture),
      { linkId: linkB.linkId, token: linkB.token }));
    expect(bAttempt.admitted).toBe(true);
    const bCode = await fixture.asRuntime((client) => refusalOf(() => claimChannelLink(client,
      ports(fixture), { linkId: linkB.linkId, token: linkB.token, channel: context(tg.id, subject),
        proof, key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: bVersion, attempt: bAttempt })));
    // The stored proof is spent, and on this surface a spent context is the SAME neutral
    // answer as a terminal link: the token holder must not learn that the evidence behind
    // this link was already used for another request.
    expect(bCode).toBe('NOT_FOUND');
  });

  it('keeps two drafts of one customer in independent link contexts', async () => {
    const a = await seedWaitingRequest(fixture);
    const b = await seedWaitingRequest(fixture);
    const linkA = await issue(a);
    const linkB = await issue(b);
    expect(linkA.linkId).not.toBe(linkB.linkId);
    expect((await read(a, linkA.linkId)).linkId).toBe(linkA.linkId);
    // A link of another request of the same customer is not readable through this one.
    expect(await fixture.asRuntime((client) => refusalOf(() => readChannelLink(client, ports(fixture),
      { session: session(a), requestId: b.requestId, linkId: linkB.linkId })))).toBe('NOT_FOUND');
  });

  it('never lets the runtime insert a completion without the effect chain', async () => {
    const { link } = await claimed(await seedWaitingRequest(fixture), number());
    const state = await fixture.asRuntimeTrial(async (client) => {
      await client.query(`INSERT INTO foundation.channel_link_completions
          (request_id,challenge_id,event_id,endpoint_id,binding_id,proof_id,consent_id)
        VALUES ($1,$2,$3,$4,$4,$4,$4)`,
      [randomUUID(), link.linkId, randomUUID(), randomUUID()]);
    });
    expect(state).toMatch(/^(23503|23514|23502)$/u);
  });

  it('keeps the link history append-only and the snapshot un-rewritable for the runtime', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query('DELETE FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    })).toBe('42501');
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query('DELETE FROM foundation.channel_link_candidate_payloads WHERE challenge_id=$1',
        [link.linkId]);
    })).toBe('42501');
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(`UPDATE foundation.channel_link_candidate_payloads SET format_version=2
        WHERE challenge_id=$1`, [link.linkId]);
    })).toBe('42501');
  });

  it('binds the candidate snapshot to the link, its version, its endpoint and the environment', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link } = await claimed(seed, number());
    const { rows: [row] } = await fixture.migrator.query<{ aad_context: string;
      format_version: number; candidate_endpoint_id: string }>(`SELECT p.aad_context,p.format_version,
      c.candidate_endpoint_id FROM foundation.channel_link_candidate_payloads p
      JOIN foundation.channel_link_challenges c ON c.id=p.challenge_id WHERE p.challenge_id=$1`,
    [link.linkId]);
    if (!row) { throw new Error('Missing snapshot'); }
    expect(row.aad_context).toContain('p07/link-candidate/v1');
    expect(row.aad_context).toContain(link.linkId);
    expect(row.aad_context).toContain(row.candidate_endpoint_id);
    expect(row.format_version).toBe(1);
    const { openCandidateSnapshot } = await import('../src/requests/crypto/channel-link-envelope.js');
    const stored = await fixture.migrator.query(`SELECT key_id AS "keyId",wrapped_dek AS "wrappedDek",
        nonce,ciphertext,auth_tag AS "authTag",aad_context AS "aadContext",
        format_version AS "formatVersion" FROM foundation.channel_link_candidate_payloads
        WHERE challenge_id=$1`, [link.linkId]);
    const sealed = stored.rows[0] as Parameters<typeof openCandidateSnapshot>[2];
    const endpointId = row.candidate_endpoint_id;
    expect(() => openCandidateSnapshot(KEYS, { linkId: link.linkId, candidateVersion: 1,
      endpointId, environment: 'LIVE' }, sealed)).toThrow();
    expect(openCandidateSnapshot(KEYS, { linkId: link.linkId, candidateVersion: 1,
      endpointId, environment: ENVIRONMENT }, sealed).number).toMatch(/^\+79/u);
  });

  it('keeps the token digest bound to its key, so a rotated key refuses the old token', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    const { rows: [row] } = await fixture.migrator.query<{ token_key_id: string;
      token_hash: Buffer }>('SELECT token_key_id,token_hash FROM foundation.channel_link_challenges WHERE id=$1',
    [link.linkId]);
    expect(row && tokenMatches(KEYS, { token_key_id: row.token_key_id, token_hash: row.token_hash },
      link.token)).toBe(true);
    const rotated: KeyringConfig = { ...KEYS,
      keys: KEYS.keys.map((key) => key.keyId === 'hmac-2026-01'
        ? { ...key, material: randomBytes(32) } : key) };
    expect(row && tokenMatches(rotated, { token_key_id: row.token_key_id, token_hash: row.token_hash },
      link.token)).toBe(false);
  });

  it('creates the claiming endpoint on first contact and names it in the candidate', async () => {
    const seed = await seedWaitingRequest(fixture);
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    const link = await issue(seed);
    await claim(seed, link.linkId, link.token, number(), { subject });
    const { rows: [candidate] } = await fixture.migrator.query<{ candidate_endpoint_id: string }>(
      'SELECT candidate_endpoint_id FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    expect(candidate?.candidate_endpoint_id).toBe(endpointId);
  });

  it('expires open links through the bounded worker and journals the expiry', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { linkTtlMs: 1 });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    const affected = await fixture.asRuntime(async (client) => {
      const { rows: [row] } = await client.query<{ expired: number }>(
        'SELECT foundation.channel_link_expire(100) AS expired');
      return row?.expired ?? 0;
    });
    expect(affected).toBeGreaterThanOrEqual(1);
    const { rows: [row] } = await fixture.migrator.query<{ state: string;
      candidate_mask: string | null }>(
      'SELECT state,candidate_mask FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    expect(row).toMatchObject({ state: 'EXPIRED', candidate_mask: null });
    const { rows: journal } = await fixture.migrator.query<{ operation: string }>(
      "SELECT operation FROM foundation.channel_link_operations WHERE link_id=$1 AND operation='EXPIRE'",
      [link.linkId]);
    expect(journal).toHaveLength(1);
  });

  /**
   * Run one command and ALWAYS roll it back, returning its refusal code.
   *
   * The production service rolls the transaction back when a command refuses, so a test
   * that observes a refusal which happens AFTER some writes — the final E recheck, the F
   * recheck — must do the same. Swallowing the error and committing would leave a
   * half-written aggregate for the deferred guard to refuse at COMMIT, and the refusal
   * under test would never be reported.
   */
  async function refusalRolledBack(run: (client: PoolClient) => Promise<unknown>): Promise<string> {
    const client = await fixture.runtime.connect();
    try {
      await client.query('BEGIN');
      try {
        await run(client);
        return 'NONE';
      } catch (error) {
        return error instanceof RequestFailure ? error.code : 'OTHER';
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    } finally { client.release(); }
  }

  /* ------------------------------------------------------------------------ */
  /* §2.6 · the attempt budget is DURABLE                                      */
  /* ------------------------------------------------------------------------ */

  /**
   * The bound is judged ONCE, when the attempt is reserved.
   *
   * Re-reading the shared counter inside the claim let a concurrent later attempt push it
   * past the limit and cancel an attempt that had already been admitted — the budget then
   * rejected lawful claims instead of bounding the caller. The reservation carries the
   * verdict, and a caller that never reserved cannot claim at all.
   */
  it('keeps an admitted attempt valid when a concurrent one overspends the budget', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { claimAttempts: 1 });
    const budget = { ports: { claimAttempts: 1 } };
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const acceptedVersion = await acceptedConsentVersion(fixture);
    // The first caller reserves its one allowed attempt and is admitted.
    const first = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture, budget.ports),
      { linkId: link.linkId, token: link.token }));
    expect(first.admitted).toBe(true);
    // A second caller reserves afterwards: the counter passes the limit and IT is refused.
    const second = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture, budget.ports),
      { linkId: link.linkId, token: link.token }));
    expect(second.admitted).toBe(false);
    // The first reservation must still be honoured: its verdict was already decided.
    await fixture.asRuntime((client) => claimChannelLink(client, ports(fixture, budget.ports), {
      linkId: link.linkId, token: link.token, channel: context(tg.id, subject),
      proof: proofFor({ connectionId: tg.id, subject, number: raw }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: acceptedVersion, attempt: first }));
    expect((await read(seed, link.linkId)).state).toBe('CLAIMED');
  });

  /**
   * A link that has already expired must not consume the caller's budget.
   *
   * Its row is still `ISSUED` until a writer marks it `EXPIRED`, but no claim on it can
   * ever succeed — charging for it would let an abandoned link exhaust the allowance
   * without a single real attempt.
   */
  it('does not spend the budget on a link that has already expired', async () => {
    const seed = await seedWaitingRequest(fixture);
    // A short positive TTL, then a real wait: the schema requires `expires_at > issued_at`
    // and the guard makes both immutable, so the window has to be lived through, not
    // patched. No claim on an expired link can ever succeed, so charging it would let an
    // abandoned link exhaust the caller's allowance without a single real attempt.
    const link = await issue(seed, { linkTtlMs: 250, claimAttempts: 2 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const attempt = await fixture.asRuntime((client) => spendClaimAttempt(client,
      ports(fixture, { claimAttempts: 2 }), { linkId: link.linkId, token: link.token }));
    expect(attempt.admitted).toBe(false);
    expect(await attemptsOf(link.linkId)).toBe(0);
  });

  /**
   * A reservation must be SEALED by the server (§2.6).
   *
   * After a real spend the counter is non-zero, so a forged record with `sequence: 1`
   * satisfies every numeric comparison — only the seal distinguishes a real reservation
   * from one a caller invented. Without it the bound would bound nothing, because any
   * writer could mint an admitted attempt.
   */
  it('refuses a reservation that the server did not seal', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { claimAttempts: 5 });
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const raw = number();
    const acceptedVersion = await acceptedConsentVersion(fixture);
    // A real spend, so `claim_attempts` is 1 and a forged `sequence: 1` looks plausible.
    const real = await fixture.asRuntime((client) => spendClaimAttempt(client,
      ports(fixture), { linkId: link.linkId, token: link.token }));
    expect(real.admitted).toBe(true);
    expect(await attemptsOf(link.linkId)).toBe(1);
    for (const forged of [
      { linkId: link.linkId, sequence: 1, admitted: true, seal: 'deadbeef' },
      { linkId: link.linkId, sequence: 1, admitted: true, seal: '' },
      // `NaN` passes every `>`/`<` comparison; `Number.isSafeInteger` is what stops it.
      { linkId: link.linkId, sequence: Number.NaN, admitted: true, seal: real.seal },
    ] as ClaimAttempt[]) {
      expect(await fixture.asRuntime((client) => refusalOf(() => claimChannelLink(client,
        ports(fixture), { linkId: link.linkId, token: link.token,
          channel: context(tg.id, subject),
          proof: proofFor({ connectionId: tg.id, subject, number: raw }),
          key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
          consentDocumentVersionId: acceptedVersion, attempt: forged })))).toBe('NOT_FOUND');
    }
    // The real reservation still works, so the seal rejects forgeries, not the mechanism.
    await fixture.asRuntime((client) => claimChannelLink(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: context(tg.id, subject),
      proof: proofFor({ connectionId: tg.id, subject, number: raw }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: acceptedVersion, attempt: real }));
    expect((await read(seed, link.linkId)).state).toBe('CLAIMED');
  });

  it('counts a refused claim durably, so the attempt budget really runs out', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { claimAttempts: 2 });
    const budget = { ports: { claimAttempts: 2 } };
    // Both refusals happen INSIDE the claim transaction, which rolls back — that is
    // exactly the case the old counter could not survive.
    expect(await claimRefusal(link.linkId, link.token, number(), { accepted: false, ...budget }))
      .toBe('LINK_CONFIRMATION_REQUIRED');
    expect(await claimRefusal(link.linkId, link.token, number(), { accepted: false, ...budget }))
      .toBe('LINK_CONFIRMATION_REQUIRED');
    expect(await attemptsOf(link.linkId)).toBe(2);
    // A third, otherwise perfectly valid claim must now be refused: the budget is spent.
    expect(await claimRefusal(link.linkId, link.token, number(), budget)).toBe('NOT_FOUND');
    expect(await attemptsOf(link.linkId)).toBe(3);
    // Nothing was fixed by any of the three.
    expect((await read(seed, link.linkId)).state).toBe('PENDING');
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.channel_link_candidate_payloads WHERE challenge_id=$1', [link.linkId]);
    expect(rows).toHaveLength(0);
  });

  it('spends the attempt before any other claim check, so early refusals are counted', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { claimAttempts: 1 });
    const budget = { ports: { claimAttempts: 1 } };
    // The claim itself NEVER writes the counter — that is the whole point: an increment
    // inside its transaction is rolled back by the very refusal it counts.
    expect(await claimInOneTransaction(link.linkId, link.token, number(),
      { accepted: false, ...budget })).toBe('LINK_CONFIRMATION_REQUIRED');
    expect(await attemptsOf(link.linkId)).toBe(0);
    // The durable spend is not conditioned on the terms/proof/connection checks: it runs
    // BEFORE them, which is the only way this refusal can be counted at all. The old code
    // incremented after `acceptedTerms`, `requireProof` and `lockConnection`, so every one
    // of those refusals was invisible to the limit.
    expect(await claimRefusal(link.linkId, link.token, number(), { accepted: false, ...budget }))
      .toBe('LINK_CONFIRMATION_REQUIRED');
    expect(await attemptsOf(link.linkId)).toBe(1);
    // The single lawful attempt is gone, and the form is told the neutral answer.
    expect(await claimRefusal(link.linkId, link.token, number(), budget)).toBe('NOT_FOUND');
    expect((await read(seed, link.linkId)).state).toBe('PENDING');
  });

  it('never spends the budget of a link on a wrong token', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { claimAttempts: 1 });
    // Token-first: a stranger holding the linkId cannot burn the customer's budget.
    expect(await claimRefusal(link.linkId, mintOther(), number())).toBe('NOT_FOUND');
    expect(await attemptsOf(link.linkId)).toBe(0);
    // The lawful claim still succeeds.
    expect(await claim(seed, link.linkId, link.token, number())).toEqual({ accepted: true });
  });

  it('freezes the attempt counter on a terminal link instead of failing the guard', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    await confirm(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true });
    const frozen = await attemptsOf(link.linkId);
    // Migration 034 freezes `claim_attempts` once the link is terminal. A late claim must
    // answer the neutral refusal WITHOUT touching the column, or the guard would abort it.
    expect(await claimRefusal(link.linkId, link.token, number())).toBe('NOT_FOUND');
    expect(await attemptsOf(link.linkId)).toBe(frozen);
    const { rows: [row] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    expect(row?.state).toBe('CONFIRMED');
  });

  it('judges the claim expiry on the clock read AFTER the challenge lock', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { linkTtlMs: 400 });
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const blocker = await fixture.migrator.connect();
    let claimPid: number | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM foundation.channel_link_challenges WHERE id=$1 FOR UPDATE',
        [link.linkId]);
      const pending = fixture.asRuntime(async (client) => {
        claimPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        const version = await acceptedConsentVersion(fixture);
        const attempt = await spendClaimAttempt(client, ports(fixture),
          { linkId: link.linkId, token: link.token });
        return await refusalOf(() => claimChannelLink(client, ports(fixture), {
          linkId: link.linkId, token: link.token, channel: context(tg.id, subject),
          proof: proofFor({ connectionId: tg.id, subject, number: number() }),
          key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
          consentDocumentVersionId: version, attempt }));
      });
      await vi.waitFor(async () => {
        const { rows: [wait] } = await blocker.query<{ blocked: boolean }>(
          'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked', [claimPid]);
        expect(wait?.blocked).toBe(true);
      }, { timeout: 5_000 });
      // The link expires while the claim waits for the challenge row. A T0 read before
      // the lock would have judged the link alive and fixed a candidate on a dead link.
      await new Promise((resolve) => { setTimeout(resolve, 600); });
      await blocker.query('COMMIT');
      expect(await pending).toBe('NOT_FOUND');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    expect((await read(seed, link.linkId)).state).toBe('EXPIRED');
  });

  /* ------------------------------------------------------------------------ */
  /* §2.2 · the admission rules of P07-02 apply to CLAIM as well               */
  /* ------------------------------------------------------------------------ */

  /**
   * §2.2/§4.5: the trusted context must name the CONFIGURED platform environment.
   *
   * The stored connection agrees with itself, so `lockClaimConnection` cannot catch this:
   * a caller that presents a different environment than the composition was provisioned
   * for would otherwise fix a candidate whose number was digested under the wrong
   * namespace — a candidate CONFIRM could never honour.
   */
  it('refuses a claim whose context environment is not the configured one', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const link = await issue(seed);
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    await createEndpoint(fixture.migrator, tg, subject);
    // The connection row is SYNTHETIC and the caller's context says SYNTHETIC too, so
    // `lockClaimConnection` is satisfied. Only the CONFIGURED namespace disagrees — the
    // case the stored-row comparison cannot see, and the one that would fix a candidate
    // whose number was digested under a namespace Confirm will never use.
    // Even the exported command boundary must authenticate the link before it
    // discloses a configuration mismatch; the composition's durable spend normally
    // performs this check one transaction earlier.
    const attempt = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture),
      { linkId: link.linkId, token: link.token }));
    expect(attempt.admitted).toBe(true);
    const acceptedVersion = await acceptedConsentVersion(fixture);
    const wrongToken = await fixture.asRuntime((client) => refusalOf(() => claimChannelLink(client,
      ports(fixture, { channelEnvironment: 'LIVE' }), {
        linkId: link.linkId, token: mintOther(), channel: context(tg.id, subject),
        proof: proofFor({ connectionId: tg.id, subject, number: raw }), key: randomUUID(),
        acceptedTerms: true, consentEvidenceRef: randomUUID(),
        consentDocumentVersionId: acceptedVersion, attempt,
      })));
    expect(wrongToken).toBe('NOT_FOUND');
    expect(await claimRefusal(link.linkId, link.token, raw, { subject,
      ports: { channelEnvironment: 'LIVE' } })).toBe('CHANNEL_NOT_READY');
    expect((await read(seed, link.linkId)).state).toBe('PENDING');
  });

  it('refuses a claim whose evidence contradicts an overlapping proof of the endpoint', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const link = await issue(seed);
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    // A FRESH proof of ANOTHER number whose admission window overlaps the one presented
    // below: §3.5 calls this a contradiction, and CLAIM must refuse it before it fixes a
    // candidate that CONFIRM would then have to reject.
    await createProof(fixture.migrator, { connection: tg, endpointId,
      digest: numberDigest(KEYS, ENVIRONMENT, number()).digest });
    expect(await claimRefusal(link.linkId, link.token, raw, { subject })).toBe('NOT_FOUND');
    expect((await read(seed, link.linkId)).state).toBe('PENDING');
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.channel_link_candidate_payloads WHERE challenge_id=$1', [link.linkId]);
    expect(rows).toHaveLength(0);
  });

  /* ------------------------------------------------------------------------ */
  /* §2.3 · the E next action                                                  */
  /* ------------------------------------------------------------------------ */

  it('tells the original form the E next action of its own link', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    expect((await read(seed, link.linkId)).nextAction).toBe('AWAIT_CLAIM');
    await claim(seed, link.linkId, link.token, number());
    expect((await read(seed, link.linkId)).nextAction).toBe('CONFIRM');
    // The permits are a server fact: without them the form is told to WAIT, not to press
    // a button the decision boundary would refuse.
    expect((await read(seed, link.linkId, { permits: () => Promise.resolve({ platform: true, optIn: false }) })).nextAction)
      .toBe('WAIT_FOR_PERMITS');
    const view = await read(seed, link.linkId);
    await confirm(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true });
    expect((await read(seed, link.linkId)).nextAction).toBe('NONE');
    const shortLived = await issue(await seedWaitingRequest(fixture), { linkTtlMs: 1 });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    const expiredSeed = await seedWaitingRequest(fixture);
    const expired = await issue(expiredSeed, { linkTtlMs: 1 });
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    expect((await read(expiredSeed, expired.linkId)).nextAction).toBe('REISSUE');
    expect(shortLived.linkId).not.toBe(expired.linkId);
  });

  /* ------------------------------------------------------------------------ */
  /* §2.6 · Issue replay answers the ORIGINAL safe projection                   */
  /* ------------------------------------------------------------------------ */

  it('replays Issue with the ORIGINAL safe projection, not the current link state', async () => {
    const seed = await seedWaitingRequest(fixture);
    const key = randomUUID();
    const first = await issue(seed, {}, { key });
    await claim(seed, first.linkId, first.token, number());
    expect((await read(seed, first.linkId)).state).toBe('CLAIMED');
    const replay = await issue(seed, {}, { key });
    // The link has moved on, but the receipt describes the command that was replayed:
    // a form that lost its token must not learn that the link was claimed meanwhile.
    expect(replay.replayed).toBe(true);
    expect(replay.state).toBe('PENDING');
    expect(replay.candidateVersion).toBeNull();
    expect(replay.candidateMask).toBeNull();
    expect(replay.pairing).toBeNull();
    expect(replay.token).toBe('');
    expect(replay.issuedAt).toBe(first.issuedAt);
    expect(replay.expiresAt).toBe(first.expiresAt);
  });

  it('refuses an Issue replay once the original consent is withdrawn', async () => {
    const seed = await seedWaitingRequest(fixture);
    const key = randomUUID();
    await issue(seed, {}, { key });
    await revokeFormConsent(seed);
    // A replay is an answer given under LIVE access, never a way to re-read a link whose
    // legal basis is gone.
    expect(await issueRefusal(seed, {}, { key })).toBe('CONSENT_REQUIRED');
    // Fresh key with withdrawn consent + stale If-Match must also fail on CONSENT_REQUIRED, not PRECONDITION_FAILED.
    expect(await issueRefusal(seed, {}, { key: randomUUID(), ifMatch: 'W/"stale"' })).toBe('CONSENT_REQUIRED');
  });

  /* ------------------------------------------------------------------------ */
  /* §2.4 · the live consent of the original submission                        */
  /* ------------------------------------------------------------------------ */

  it('refuses a confirmation once the original consent is withdrawn', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    await revokeFormConsent(seed);
    expect(await confirmRefusal(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true })).toBe('CONSENT_REQUIRED');
    const { rows: origins } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.request_channel_origins WHERE request_id=$1', [seed.requestId]);
    expect(origins).toHaveLength(0);
    const { rows: [request] } = await fixture.migrator.query<{ status: string }>(
      'SELECT status FROM foundation.requests WHERE id=$1', [seed.requestId]);
    expect(request?.status).toBe('WAITING_TELEGRAM_LINK');
  });

  it('refuses a CONFIRM replay once the original consent is withdrawn', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    const key = randomUUID();
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const input = { candidateVersion: view.candidateVersion ?? 0, pairing: view.pairing ?? '',
      confirmed: true, key, ifMatch };
    expect((await confirm(seed, link.linkId, input)).replayed).toBe(false);
    await revokeFormConsent(seed);
    // The replay path is a read of a stored receipt, but it is still an answer about a
    // request, so it is gated by the same live basis as the original command.
    expect(await confirmRefusal(seed, link.linkId, input)).toBe('CONSENT_REQUIRED');
  });

  /* ------------------------------------------------------------------------ */
  /* §5.1.2 · one lock order for every path                                    */
  /* ------------------------------------------------------------------------ */

  /**
   * The document fence must come AFTER connection → number → endpoint.
   *
   * The C-submit path reaches the same consent document late, through
   * `recordChannelConsent`, so taking it first on CONFIRM was the classic
   * document → number vs number → document ABBA cycle with a concurrent submit of the
   * very request being confirmed. Here the blocker holds the DOCUMENT; CONFIRM must be
   * waiting for it while ALREADY holding the number advisory lock.
   */
  it('takes the consent document fence AFTER the number lock on CONFIRM', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    await createIdentity(fixture.migrator, {
      digest: numberDigest(KEYS, ENVIRONMENT, raw).digest, digestKeyId: 'digest-2026-01' });
    await createEndpoint(fixture.migrator, tg, subject);
    const link = await issue(seed);
    await claim(seed, link.linkId, link.token, raw, { subject });
    const view = await read(seed, link.linkId);
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));

    const blocker = await fixture.migrator.connect();
    let confirmPid: number | undefined;
    try {
      await blocker.query('BEGIN');
      // The document row is held by THIS transaction, so CONFIRM can only reach it after
      // everything the canonical order puts before it.
      await blocker.query(`SELECT id FROM foundation.legal_documents
        WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM' FOR UPDATE`);
      const pending = fixture.asRuntime(async (client) => {
        confirmPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        return await confirmChannelLink(client, ports(fixture), { linkId: link.linkId,
          session: session(seed), candidateVersion: view.candidateVersion ?? 0,
          pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch });
      });
      await vi.waitFor(async () => {
        const { rows: [wait] } = await blocker.query<{ blocked: boolean }>(
          'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked', [confirmPid]);
        expect(wait?.blocked).toBe(true);
      }, { timeout: 5_000 });
      // While CONFIRM waits for the document it must ALREADY hold the number lock. Under
      // the old order it took the document first, so no advisory lock would be held yet
      // and the cycle with `recordChannelConsent` was reachable. `pg_locks` is read, not
      // probed: taking the same advisory lock here would simply block this session.
      const { rows: [held] } = await blocker.query<{ held: boolean }>(`SELECT EXISTS (
          SELECT FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE a.pid=$1 AND l.locktype='advisory' AND l.granted) AS held`, [confirmPid]);
      expect(held?.held).toBe(true);
      await blocker.query('ROLLBACK');
      expect((await pending).state).toBe('CONFIRMED');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  it('locks the resolver rows BEFORE the challenge on CONFIRM', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const identity = await createIdentity(fixture.migrator, {
      digest: numberDigest(KEYS, ENVIRONMENT, raw).digest, digestKeyId: 'digest-2026-01' });
    const endpointId = await createEndpoint(fixture.migrator, tg, subject);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId,
      identityId: identity.identityId, provider: 'TG' });
    const link = await issue(seed);
    await claim(seed, link.linkId, link.token, raw, { subject });
    const view = await read(seed, link.linkId);
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));

    const blocker = await fixture.migrator.connect();
    let confirmPid: number | undefined;
    try {
      await blocker.query('BEGIN');
      // The challenge row is held by THIS transaction, so CONFIRM can only reach it last.
      await blocker.query('SELECT id FROM foundation.channel_link_challenges WHERE id=$1 FOR UPDATE',
        [link.linkId]);
      const pending = fixture.asRuntime(async (client) => {
        confirmPid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
        return await confirmChannelLink(client, ports(fixture), { linkId: link.linkId,
          session: session(seed), candidateVersion: view.candidateVersion ?? 0,
          pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch });
      });
      await vi.waitFor(async () => {
        const { rows: [wait] } = await blocker.query<{ blocked: boolean }>(
          'SELECT pg_backend_pid()=ANY(pg_blocking_pids($1::integer)) AS blocked', [confirmPid]);
        expect(wait?.blocked).toBe(true);
      }, { timeout: 5_000 });
      // While CONFIRM waits for the challenge it must ALREADY hold the binding row: that
      // is the canonical order of §5.1.2. The old order took the challenge first, and this
      // probe would have succeeded — the ABBA cycle with a parallel Claim.
      expect(await sqlStateOf(() => blocker.query(
        'SELECT id FROM foundation.endpoint_bindings WHERE id=$1 FOR UPDATE NOWAIT', [bindingId])))
        .toBe('55P03');
      await blocker.query('ROLLBACK');
      expect((await pending).state).toBe('CONFIRMED');
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  /* ------------------------------------------------------------------------ */
  /* §2.5 · E is a fenced decision, not a single boolean                       */
  /* ------------------------------------------------------------------------ */

  /**
   * The two E permits are INDEPENDENT facts (§2.5).
   *
   * A single boolean cannot express "the platform layer is fine but the customer's
   * opt-in lapsed". Each one alone must block the confirmation, and neither may stand in
   * for the other.
   */
  it('refuses a confirmation when either E permit alone is absent', async () => {
    for (const absent of ['platform', 'optIn'] as const) {
      const seed = await seedWaitingRequest(fixture);
      const { link, view } = await claimed(seed, number());
      const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
      const permits = absent === 'platform'
        ? { platform: false, optIn: true } : { platform: true, optIn: false };
      expect(await refusalRolledBack((client) => confirmChannelLink(client,
        ports(fixture, { permits: () => Promise.resolve(permits) }), {
          linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
          pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch })))
        .toBe('CHANNEL_NOT_READY');
    }
  });

  it('asks the E permits at the final boundary and again before the commit', async () => {
    const seed = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    let calls = 0;
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const code = await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture,
      { permits: () => { calls += 1; return Promise.resolve({ platform: calls === 1, optIn: true }); } }), {
      linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch }));
    // The first answer was "permitted"; the recheck before the transition said otherwise.
    expect(calls).toBe(2);
    expect(code).toBe('CHANNEL_NOT_READY');
    const { rows: [request] } = await fixture.migrator.query<{ status: string }>(
      'SELECT status FROM foundation.requests WHERE id=$1', [seed.requestId]);
    expect(request?.status).toBe('WAITING_TELEGRAM_LINK');
    const { rows: origins } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.request_channel_origins WHERE request_id=$1', [seed.requestId]);
    expect(origins).toHaveLength(0);
  });

  it('rejects stale or malformed consentDocumentVersionId at CLAIM without fixing a candidate', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    const raw = number();
    const attempt1 = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture),
      { linkId: link.linkId, token: link.token }));
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const staleCode = await refusalRolledBack((client) => claimChannelLink(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: context(tg.id, subject),
      proof: proofFor({ connectionId: tg.id, subject, number: raw }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: randomUUID(), attempt: attempt1,
    }));
    expect(staleCode).toBe('CONSENT_REQUIRED');
    expect((await read(seed, link.linkId)).state).toBe('PENDING');
  });

  it('updates identity_activity on CompleteChannelLink for an EXISTING identity', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const { link, view } = await claimed(seed, raw);
    const { rows: [ep] } = await fixture.migrator.query<{ candidate_endpoint_id: string }>(
      'SELECT candidate_endpoint_id FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    if (!ep) { throw new Error('Missing candidate endpoint'); }
    const digest = numberDigest(KEYS, 'SYNTHETIC', raw).digest;
    const existing = await createIdentity(fixture.migrator, { digest });
    await bindEndpoint(fixture.migrator, { endpointId: ep.candidate_endpoint_id,
      identityId: existing.identityId, provider: 'TG' });
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.identity_activity (identity_id,last_qualified_at)
        VALUES ($1,clock_timestamp() - interval '10 days')`, [existing.identityId]);
    });
    const before = (await fixture.migrator.query<{ ts: Date }>(
      'SELECT last_qualified_at AS ts FROM foundation.identity_activity WHERE identity_id=$1',
      [existing.identityId])).rows[0]?.ts;
    await confirm(seed, link.linkId, { candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true });
    const after = (await fixture.migrator.query<{ ts: Date }>(
      'SELECT last_qualified_at AS ts FROM foundation.identity_activity WHERE identity_id=$1',
      [existing.identityId])).rows[0]?.ts;
    expect(after && before && after.getTime() > before.getTime()).toBe(true);
  });

  it('checks pairing and candidateVersion before decideContinuation so keySlots are not orphaned', async () => {
    const seed = await seedWaitingRequest(fixture);
    const raw = number();
    const { link, view } = await claimed(seed, raw);
    const slotsBefore = await fixture.migrator.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM foundation.identity_activity');
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const code = await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture), {
      linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
      pairing: 'wrong-pairing-challenge', confirmed: true, key: randomUUID(), ifMatch,
    }));
    expect(code).toBe('LINK_CANDIDATE_CHANGED');
    const slotsAfter = await fixture.migrator.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM foundation.identity_activity');
    expect(slotsAfter.rows[0]?.count).toBe(slotsBefore.rows[0]?.count);
  });

  it('rejects mutated replay payload in spendClaimAttempt, fail-closed syntheticChannel, and AMBIGUOUS with active binding', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed);
    // 034 guard: unclaimed ISSUED link cannot forge candidate fields on ISSUED -> EXPIRED/REVOKED
    const forgedLink = await issue(await seedWaitingRequest(fixture));
    const forgedCode = await fixture.asRuntimeTrial(async (client) => {
      await client.query(`UPDATE foundation.channel_link_challenges
        SET state='EXPIRED',candidate_version=1,claimed_at=clock_timestamp() WHERE id=$1`, [forgedLink.linkId]);
    });
    expect(forgedCode).toBe('23514');
    const claimKey = randomUUID();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const ctx = context(tg.id, subject);
    const raw1 = number();
    const raw2 = number();
    const synthProof1: P07ChannelProof = {
      ...proofFor({ connectionId: tg.id, subject, number: raw1 }),
      method: 'SYNTHETIC_TEST',
      senderLink: { kind: 'SYNTHETIC', synthetic: true },
    };
    const proof1 = proofFor({ connectionId: tg.id, subject, number: raw1 });
    const proof2 = proofFor({ connectionId: tg.id, subject, number: raw2 });

    // 1. Fail closed when syntheticChannel is omitted
    const portsWithoutSynthetic = Object.fromEntries(
      Object.entries(ports(fixture)).filter(([k]) => k !== 'syntheticChannel'),
    ) as unknown as ChannelLinkPorts;
    const attemptNoSynth = await fixture.asRuntime((client) => spendClaimAttempt(client, portsWithoutSynthetic, {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: synthProof1,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(),
    }));
    expect(attemptNoSynth.admitted).toBe(true);
    expect(await refusalRolledBack((client) => claimChannelLink(client, portsWithoutSynthetic, {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: synthProof1,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(), attempt: attemptNoSynth,
    }))).toBe('CHANNEL_PROOF_REQUIRED');

    // 2. Claim cleanly, then send mutated replay under same key — MUST spend another attempt, not bypass
    const attempt1 = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: proof1,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(),
    }));
    await fixture.asRuntime((client) => claimChannelLink(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: proof1,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(), attempt: attempt1,
    }));
    const countBefore = (await fixture.migrator.query<{ claim_attempts: number }>(
      'SELECT claim_attempts FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId])).rows[0]?.claim_attempts;
    // Exact replay does NOT increment
    await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: proof1,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(),
    }));
    const countAfterSame = (await fixture.migrator.query<{ claim_attempts: number }>(
      'SELECT claim_attempts FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId])).rows[0]?.claim_attempts;
    expect(countAfterSame).toBe(countBefore);
    // Mutated number under same key DOES increment
    await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: ctx, key: claimKey, proof: proof2,
      acceptedTerms: true, consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(),
    }));
    const countAfterMutated = (await fixture.migrator.query<{ claim_attempts: number }>(
      'SELECT claim_attempts FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId])).rows[0]?.claim_attempts;
    expect(countAfterMutated).toBe((countBefore ?? 0) + 1);

    // 3. AMBIGUOUS ownership verdict with an active binding refuses with IDENTITY_CONFLICT
    const { rows: [ep] } = await fixture.migrator.query<{ candidate_endpoint_id: string }>(
      'SELECT candidate_endpoint_id FROM foundation.channel_link_challenges WHERE id=$1', [link.linkId]);
    if (!ep) { throw new Error('Missing candidate endpoint'); }
    const existing = await createIdentity(fixture.migrator, { digest: numberDigest(KEYS, 'SYNTHETIC', raw1).digest });
    await bindEndpoint(fixture.migrator, { endpointId: ep.candidate_endpoint_id,
      identityId: existing.identityId, provider: 'TG' });
    const view = await fixture.asRuntime((client) => readChannelLink(client, ports(fixture), {
      linkId: link.linkId, requestId: seed.requestId, session: session(seed),
    }));
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const ambCode = await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture, {
      ownership: { resolve: () => Promise.resolve({ kind: 'AMBIGUOUS' }) },
    }), {
      linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
    }));
    expect(ambCode).toBe('IDENTITY_CONFLICT');
  });

  it('does not publish an orphan key slot when confirmChannelLink refuses on E permits (CHANNEL_NOT_READY)', async () => {
    const seed = await seedWaitingRequest(fixture);
    const freshNumber = number();
    const { link, view } = await claimed(seed, freshNumber);
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const createSlot = vi.fn(() => Promise.resolve());
    const trackedSlots: PayloadKeySlots = {
      environment: ENVIRONMENT,
      create: createSlot,
      read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }),
    };

    // 1. Refusal on 1st E-permit check + retry must leave 0 published slots.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture, {
        keySlots: trackedSlots,
        permits: () => Promise.resolve({ platform: false, optIn: true }),
      }), {
        linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
        pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
      }))).toBe('CHANNEL_NOT_READY');
    }
    expect(createSlot).not.toHaveBeenCalled();

    // 2. Refusal on 2nd (pre-commit) E-permit check must also leave 0 published slots.
    let permitCalls = 0;
    expect(await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture, {
      keySlots: trackedSlots,
      permits: () => { permitCalls += 1; return Promise.resolve({ platform: permitCalls === 1, optIn: true }); },
    }), {
      linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
    }))).toBe('CHANNEL_NOT_READY');
    expect(createSlot).not.toHaveBeenCalled();

    // 3. Successful confirm publishes exactly 1 slot.
    const confirmed = await fixture.asRuntime((client) => confirmChannelLink(client, ports(fixture, {
      keySlots: trackedSlots,
    }), {
      linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
    }));
    expect(confirmed.state).toBe('CONFIRMED');
    expect(createSlot).toHaveBeenCalledTimes(1);
  });

  it('returns LINK_EXPIRED when candidate snapshot is cleared by concurrent expiry before confirm', async () => {
    const seed = await seedWaitingRequest(fixture);
    const link = await issue(seed, { linkTtlMs: 600 });
    const raw = number();
    const subject = `tg-${randomBytes(6).toString('hex')}`;
    const ctx = context(tg.id, subject);
    const attempt = await fixture.asRuntime((client) => spendClaimAttempt(client, ports(fixture),
      { linkId: link.linkId, token: link.token }));
    await fixture.asRuntime((client) => claimChannelLink(client, ports(fixture), {
      linkId: link.linkId, token: link.token, channel: ctx,
      proof: proofFor({ connectionId: tg.id, subject, number: raw }),
      key: randomUUID(), acceptedTerms: true, consentEvidenceRef: randomUUID(),
      consentDocumentVersionId: fixture.consentDocumentVersionId, attempt,
    }));
    const view = await fixture.asRuntime((client) => readChannelLink(client, ports(fixture),
      { linkId: link.linkId, requestId: seed.requestId, session: session(seed) }));
    expect(view.state).toBe('CLAIMED');
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));

    let injected = false;
    const refusal = await refusalRolledBack(async (client) => {
      const originalQuery = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { query: (...args: unknown[]) => Promise<unknown> }).query = async (...args: unknown[]) => {
        const sql = typeof args[0] === 'string' ? args[0] : '';
        if (!injected && sql.includes('FROM foundation.channel_link_candidate_payloads')) {
          injected = true;
          await new Promise((resolve) => setTimeout(resolve, 700));
          await fixture.runtime.query('SELECT foundation.channel_link_expire(10)');
        }
        return await originalQuery(...args);
      };
      return await confirmChannelLink(client, ports(fixture), {
        linkId: link.linkId, session: session(seed), candidateVersion: view.candidateVersion ?? 0,
        pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
      });
    });
    expect(injected).toBe(true);
    expect(refusal).toBe('LINK_EXPIRED');
  });

  it('logs LINK_SESSION_MISMATCH internally on foreign Read/Confirm while keeping public 404 NOT_FOUND', async () => {
    const seed = await seedWaitingRequest(fixture);
    const foreign = await seedWaitingRequest(fixture);
    const { link, view } = await claimed(seed, number());
    const ifMatch = await fixture.asRuntime((client) => etagOf(client, seed.requestId));
    const attempts: unknown[] = [];

    expect(await refusalRolledBack((client) => readChannelLink(client, ports(fixture, {
      recordInternalAttempt: (attempt) => { attempts.push(attempt); },
    }), { linkId: link.linkId, requestId: seed.requestId, session: session(foreign) }))).toBe('NOT_FOUND');

    expect(await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture, {
      recordInternalAttempt: (attempt) => { attempts.push(attempt); },
    }), {
      linkId: link.linkId, session: session(foreign), candidateVersion: view.candidateVersion ?? 0,
      pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
    }))).toBe('NOT_FOUND');

    expect(attempts).toEqual([
      { operation: 'READ', linkId: link.linkId, actorSessionId: foreign.sessionId, reason: 'LINK_SESSION_MISMATCH' },
      { operation: 'CONFIRM', linkId: link.linkId, actorSessionId: foreign.sessionId, reason: 'LINK_SESSION_MISMATCH' },
    ]);

    // Missing linkId must NOT emit LINK_SESSION_MISMATCH.
    const missingAttempts: unknown[] = [];
    expect(await refusalRolledBack((client) => readChannelLink(client, ports(fixture, {
      recordInternalAttempt: (attempt) => { missingAttempts.push(attempt); },
    }), { linkId: randomUUID(), requestId: seed.requestId, session: session(foreign) }))).toBe('NOT_FOUND');
    expect(missingAttempts).toHaveLength(0);

    // Sink errors (sync or async) must NEVER turn foreign 404 NOT_FOUND into 503 NOT_READY.
    for (const failingSink of [
      () => { throw new Error('sync sink down'); },
      () => Promise.reject(new Error('async sink down')),
    ]) {
      expect(await refusalRolledBack((client) => readChannelLink(client, ports(fixture, {
        recordInternalAttempt: failingSink,
      }), { linkId: link.linkId, requestId: seed.requestId, session: session(foreign) }))).toBe('NOT_FOUND');
      expect(await refusalRolledBack((client) => confirmChannelLink(client, ports(fixture, {
        recordInternalAttempt: failingSink,
      }), {
        linkId: link.linkId, session: session(foreign), candidateVersion: view.candidateVersion ?? 0,
        pairing: view.pairing ?? '', confirmed: true, key: randomUUID(), ifMatch,
      }))).toBe('NOT_FOUND');
    }
  });
});

/** A token-shaped value that is not the issued one. */
function mintOther(): string {
  return randomBytes(32).toString('base64url');
}
