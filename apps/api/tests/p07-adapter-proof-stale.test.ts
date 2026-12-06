/**
 * P07-ADAPTER-CORE §8.2 — the proof-staleness, primary-consent, `DECLINED`, isolated
 * lineage, MAX `Г3` and single-token-resolver deltas
 * (docs/P07-ADAPTER-CONTRACT.md §1.4 п.2, §5.1 чек-лист п.3, §8.2).
 *
 * Four groups, and each one proves a separate contract statement:
 *
 *   1. `requireProof` refuses a well-formed but stale proof with `409 CHANNEL_PROOF_STALE`
 *      (`fresh: false`), and the six `isolated_binding_id` queries use the INLINE
 *      `WITH RECURSIVE` walk instead of the `044` SQL function — that is what keeps the
 *      pre-`044` fixtures (`stopBefore: 037 / 040`) green.
 *   2. The FIRST cross-channel consent of a MAX binding (`binding.version === 1`,
 *      `mode === 'CONSENT_REQUIRED'`) succeeds even though `continueHistory` stamped
 *      `period.valid_from = clock_timestamp()` AFTER the proof was issued — no false
 *      `409`; and the exemption is scoped to version 1, so a delayed proof on a later
 *      version is still stale.
 *   3. `'DECLINED'` versions the MAX binding into `LOCAL_ONLY` without a consent, records
 *      the immutable change edge (or the binding id for the idempotent no-op) as the
 *      command result and replays it; on a pre-`044` database it is refused as
 *      `NOT_READY` and writes nothing.
 *   4. `replaceNumber` refuses `provider === 'MAX'`, and `confirmNumberPrompt` turns a
 *      DIFFERENT number on a MAX endpoint into a dismissed prompt with the mandatory
 *      `replayed: boolean` and `maxNewProfileHint: true`, never running Step B.
 *   5. `resolveChannelLinkIdByToken` (`А1`) and `resolvePhoneLinkByToken` (`А3`) find the
 *      row through the accepted `IDEMPOTENCY_HMAC` keys and answer `NOT_FOUND` on a miss.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmNumberPrompt, evaluateNumberPrompt } from '../src/notifications/number-prompts.js';
import type { EvaluateNumberPromptPorts } from '../src/notifications/number-prompts.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { decideContinuation, DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import type { ChannelClaim, ContinuationPorts } from '../src/requests/identity/continuation.js';
import { changeCrossChannelConsent, replaceNumber } from '../src/requests/identity/number-change.js';
import { requireProof } from '../src/requests/intake/channel.js';
import { resolveChannelLinkIdByToken, linkTokenHash, channelLinkPermits, hasChannelEndpointPermissions,
  hasChannelIntakeBuilderStates, savePendingIntakeState } from '../src/requests/intake/channel-link.js';
import { resolvePhoneLinkByToken } from '../src/requests/intake/preliminary.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { requestRow } from '../src/requests/intake/store.js';
import {
  createMemoryKeySlots, initReadyGate, makeProof, seedBoundAccount, seedConnection,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, seedWaitingRequest, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';

/* -------------------------------------------------------------------------- */
/* 1. The proof staleness of `requireProof` (no database)                      */
/* -------------------------------------------------------------------------- */

const hmacKey = (keyId: string) => ({ keyId, purpose: 'IDEMPOTENCY_HMAC' as const, material: randomBytes(32) });
const numberKey = { keyId: 'num-a', purpose: 'NUMBER_DIGEST' as const, material: randomBytes(32) };
const payloadKey = { keyId: 'kek-a', purpose: 'PAYLOAD_KEK' as const, material: randomBytes(32) };
/** Active HMAC key is the SECOND one: the resolver must also accept the first (rotation). */
const rotatedRing: KeyringConfig = {
  keys: [hmacKey('hmac-old'), payloadKey, numberKey, hmacKey('hmac-new')],
  activeKeyId: 'kek-a', activeHmacKeyId: 'hmac-new', activeNumberDigestKeyId: 'num-a',
};

const context: P07ChannelContext = { provider: 'MAX', connectionId: randomUUID(),
  subject: `max-${randomUUID().slice(0, 8)}`, displayName: 'P07', environment: 'SYNTHETIC' };

describe('P07-ADAPTER-CORE §8.2 · requireProof staleness', () => {
  it('refuses a well-formed proof whose admission is not fresh with CHANNEL_PROOF_STALE', () => {
    const stale = makeProof(context, '+79001234567', { fresh: false });
    expect(() => requireProof(rotatedRing, context, stale)).toThrow(
      expect.objectContaining({ code: 'CHANNEL_PROOF_STALE' }));
  });

  it('accepts a fresh proof of the same context and derives its number digest', () => {
    const fresh = makeProof(context, '+79001234567');
    const resolved = requireProof(rotatedRing, context, fresh);
    expect(resolved.e164).toBe('+79001234567');
    expect(resolved.keyId).toBe('num-a');
    expect(resolved.digest).toHaveLength(32);
  });

  it('refuses a proof of another connection or subject as CHANNEL_PROOF_REQUIRED', () => {
    const foreign = makeProof({ ...context, subject: 'max-other' }, '+79001234567');
    expect(() => requireProof(rotatedRing, context, foreign)).toThrow(
      expect.objectContaining({ code: 'CHANNEL_PROOF_REQUIRED' }));
  });
});

/* -------------------------------------------------------------------------- */
/* 2. The inline `WITH RECURSIVE` of the six `isolated_binding_id` queries     */
/* -------------------------------------------------------------------------- */

function sourceOf(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${relative}`, import.meta.url)), 'utf8');
}

describe('P07-ADAPTER-CORE §8.2 · inline isolated-binding lineage', () => {
  const files = {
    'requests/identity/number-change.ts': 2,
    'requests/identity/continuation.ts': 3,
    'requests/identity/api.ts': 2,
  } as const;

  it('walks channel_binding_consent_changes inline in all six queries and never calls the 044 function', () => {
    let total = 0;
    for (const [file, expected] of Object.entries(files)) {
      const source = sourceOf(file);
      const recursive = source.match(/WITH RECURSIVE binding_lineage/gu) ?? [];
      expect(recursive, `${file} inline recursive walks`).toHaveLength(expected);
      // The `CONSENT_CHANGED` predecessor predicate of §1.4 п.2 is part of every walk.
      const predecessors = source.match(/revoke_reason\s*=\s*'CONSENT_CHANGED'/gu) ?? [];
      expect(predecessors.length, `${file} revoked-predecessor predicate`).toBe(expected);
      expect(source).not.toMatch(/p07_is_isolated_binding_lineage\s*\(/u);
      total += recursive.length;
    }
    // number-change.ts (2) + continuation.ts (3) + api.ts (2): the six contract queries,
    // with `recordReissueWithPool` contributing the pair on `api.ts`.
    expect(total).toBe(7);
  });

  it('keeps the depth bound below 32 in every walk', () => {
    for (const file of Object.keys(files)) {
      const depths = sourceOf(file).match(/depth\s*<\s*32/gu) ?? [];
      expect(depths.length, `${file} depth bound`).toBe(files[file as keyof typeof files]);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3–5. The database deltas                                                    */
/* -------------------------------------------------------------------------- */

/** The one claim builder of the DB suites: a fresh `P07ChannelProof` of the context. */
const claim = (channel: P07ChannelContext, number: string): ChannelClaim =>
  ({ context: channel, proof: makeProof(channel, number) });
const keySlots = createMemoryKeySlots('SYNTHETIC');
const ports: ContinuationPorts = { ring: rotatedRing, activityPolicy: () => DEFAULT_ACTIVITY_POLICY, keySlots };

p07DatabaseIntegration('P07-ADAPTER-CORE §8.2 · identity delta', () => {
  let fixture: P07Fixture;
  let ring: KeyringConfig;
  let sequence = 0;
  const rawNumber = () => `+7901${String(++sequence).padStart(7, '0')}`;

  /** A proof issued AFTER the setup wrote the binding/period it is compared with. */
  const freshClaim = (channel: P07ChannelContext, number: string): ChannelClaim => {
    const issuedAt = new Date(Date.now() + 1_000);
    return { context: channel, proof: makeProof(channel, number,
      { issuedAt, receivedAt: new Date(issuedAt.getTime() + 1_000) }) };
  };

  const contextOf = (connection: Pick<ConnectionRow, 'id' | 'provider'>,
    subject = `max-${randomUUID().slice(0, 8)}`): P07ChannelContext =>
    ({ provider: connection.provider, connectionId: connection.id, subject, displayName: 'P07',
      environment: 'SYNTHETIC' });

  async function consentActionColumn(): Promise<boolean> {
    const { rows: [row] } = await fixture.migrator.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute attribute
          JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
         WHERE namespace.nspname = 'foundation' AND relation.relname = 'channel_binding_consent_changes'
           AND attribute.attname = 'action' AND NOT attribute.attisdropped) AS present`);
    return row?.present === true;
  }

  async function bindingOf(endpointId: string) {
    const { rows: [row] } = await fixture.migrator.query<{ id: string; binding_version: number;
      cross_channel_mode: string; cross_channel_basis: string | null;
      cross_channel_consent_id: string | null }>(`
      SELECT id,binding_version,cross_channel_mode,cross_channel_basis,cross_channel_consent_id
        FROM foundation.endpoint_bindings WHERE endpoint_id=$1 AND state='ACTIVE'`, [endpointId]);
    return row;
  }

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = rotatedRing;
  });
  afterAll(async () => { await fixture.close(); });

  it('accepts the FIRST cross-channel consent on binding.version 1 after continueHistory stamped valid_from', async () => {
    const max = await seedConnection(fixture, 'MAX');
    const channel = contextOf({ id: max, provider: 'MAX' });
    const raw = rawNumber();
    const state = await fixture.asRuntime((client) =>
      decideContinuation(client, ports, { claim: claim(channel, raw) }));
    expect(state.result).toMatchObject({ outcome: 'CREATED', rule: 'NEW', reason: 'NEW_HISTORY' });
    expect(state.result.bindingVersion).toBe(1);
    // The premise of the defect: PostgreSQL stamped `valid_from`/`bound_at` AFTER the
    // platform proof was issued, so the naive `issuedAt >= valid_from` would be FALSE.
    const { rows: [timing] } = await fixture.migrator.query<{ period_after_proof: boolean }>(`
      SELECT period.valid_from > proof.issued_at AS period_after_proof
        FROM foundation.phone_identity_numbers period
        JOIN foundation.channel_proofs proof ON proof.id=$2
       WHERE period.identity_id=$1 AND period.valid_to IS NULL`,
    [state.result.identityId, state.proofId]);
    expect(timing?.period_after_proof).toBe(true);
    const document = await fixture.basis(async (client) => {
      const documentId = randomUUID();
      await client.query(`INSERT INTO foundation.legal_documents(id,purpose,kind)
        VALUES ($1,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM')`, [documentId]);
      const versionId = randomUUID();
      const body = 'Synthetic cross-channel consent for the P07-ADAPTER-CORE proof suite';
      await client.query(`INSERT INTO foundation.legal_document_versions
          (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        VALUES ($1,$2,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM',1,'Synthetic consent',$3,
          encode(sha256(convert_to($3,'UTF8')),'hex'),'synthetic basis','synthetic:p07-adapter',$4)`,
      [versionId, documentId, body, fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
        [documentId, versionId]);
      return { documentId, versionId };
    });
    // The very proof that established the binding: issued BEFORE the period stamp.
    const given = { action: 'GIVEN' as const, claim: claim(channel, raw),
      expectedBindingVersion: 1, documentVersionId: document.versionId,
      evidenceRef: randomUUID(), key: randomUUID() };
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given)))
      .resolves.toEqual({ replayed: false });
    expect(await bindingOf(state.endpointId)).toMatchObject({
      binding_version: 2, cross_channel_mode: 'ALLOWED', cross_channel_basis: 'CUSTOMER_CONSENT' });
    // `'DECLINED'` cannot bypass `'REVOKED'` fences while an `ALLOWED` binding / unrevoked `GIVEN` consent is live.
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, { action: 'DECLINED',
      context: channel, expectedBindingVersion: 2, evidenceRef: randomUUID(), key: randomUUID() })))
      .rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(await bindingOf(state.endpointId)).toMatchObject({
      binding_version: 2, cross_channel_mode: 'ALLOWED', cross_channel_basis: 'CUSTOMER_CONSENT' });
    // The exemption is scoped to version 1: on the NEXT version a delayed proof (issued
    // before that binding was created) is a genuine stale proof again.
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, { action: 'REVOKED',
      context: channel, expectedBindingVersion: 2, evidenceRef: randomUUID(), key: randomUUID() }));
    expect(await bindingOf(state.endpointId)).toMatchObject({ binding_version: 3,
      cross_channel_mode: 'CONSENT_REQUIRED' });
    const delayed = claim(channel, raw);
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports,
      { action: 'GIVEN' as const, claim: delayed, expectedBindingVersion: 3,
        documentVersionId: document.versionId, evidenceRef: randomUUID(), key: randomUUID() })))
      .rejects.toMatchObject({ code: 'CHANNEL_PROOF_STALE' });
  });

  it('records DECLINED as the change edge (or the binding on the LOCAL_ONLY no-op) and replays it', async () => {
    const max = await seedConnection(fixture, 'MAX');
    const channel = contextOf({ id: max, provider: 'MAX' });
    const raw = rawNumber();
    const state = await fixture.asRuntime((client) =>
      decideContinuation(client, ports, { claim: claim(channel, raw) }));
    const hasAction = await consentActionColumn();
    expect(hasAction, 'migration 044 adds channel_binding_consent_changes.action').toBe(true);
    const changeRows = async (): Promise<readonly { id: string; consent_id: string | null; action: string | null;
      new_binding_id: string }[]> => (await fixture.migrator.query<{ id: string; consent_id: string | null;
        action: string | null; new_binding_id: string }>(`
        SELECT id,consent_id,action,new_binding_id FROM foundation.channel_binding_consent_changes
         WHERE endpoint_id=$1`, [state.endpointId])).rows;
    const decline = { action: 'DECLINED' as const, context: channel, expectedBindingVersion: 1,
      evidenceRef: randomUUID(), key: randomUUID() };
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, decline)))
      .resolves.toEqual({ replayed: false });
    const declined = await changeRows();
    expect(declined).toHaveLength(1);
    expect(declined[0]).toMatchObject({ action: 'DECLINED', consent_id: null });
    expect(await bindingOf(state.endpointId)).toMatchObject({ binding_version: 2,
      cross_channel_mode: 'LOCAL_ONLY', cross_channel_basis: null, cross_channel_consent_id: null });
    // §3.7: the command result names the CHANGE ROW, and the replay re-reads it.
    const { rows: [stored] } = await fixture.migrator.query<{ result_id: string; result_binding_id: string }>(`
      SELECT result_id,result_binding_id FROM foundation.identity_command_results
       WHERE operation='CHANGE_CONSENT' AND result_id=$1`, [declined[0]?.id]);
    expect(stored).toMatchObject({ result_id: declined[0]?.id, result_binding_id: declined[0]?.new_binding_id });
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, decline)))
      .resolves.toEqual({ replayed: true });
    // The idempotent no-op: the binding is already LOCAL_ONLY, so no edge is written and
    // the result names the BINDING it left untouched.
    const current = await bindingOf(state.endpointId);
    if (!current) { throw new Error('Missing declined binding'); }
    const noop = { ...decline, expectedBindingVersion: current.binding_version, key: randomUUID() };
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, noop)))
      .resolves.toEqual({ replayed: false });
    expect(await changeRows()).toHaveLength(1);
    const { rows: [noopResult] } = await fixture.migrator.query<{ result_id: string }>(`
      SELECT result_id FROM foundation.identity_command_results WHERE result_id=$1`, [current.id]);
    expect(noopResult).toMatchObject({ result_id: current.id });
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, noop)))
      .resolves.toEqual({ replayed: true });
  });

  it('refuses Г3 on MAX and dismisses a DIFFERENT_NUMBER prompt with replayed: boolean and no Step B', async () => {
    const { gate, journal } = await initReadyGate(fixture);
    const maxConnection = await seedConnection(fixture, 'MAX');
    const tgConnection = await seedConnection(fixture, 'TG');
    const oldPhone = rawNumber();
    const newPhone = rawNumber();
    const otherPhone = rawNumber();
    const tg = await seedBoundAccount(fixture, ring, keySlots, oldPhone, { provider: 'TG',
      connectionId: tgConnection });
    // A MAX endpoint of the same identity that still shows the OLD number.
    const maxChannel = contextOf({ id: maxConnection, provider: 'MAX' });
    const maxEndpointId = randomUUID();
    const maxBindingId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [maxEndpointId, maxConnection, maxChannel.subject]);
      await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
        VALUES ($1,$2,$3,1,'ACTIVE','LOCAL_ONLY',NULL,NULL)`, [maxBindingId, maxEndpointId, tg.identityId]);
    });
    // Г3 on the MAX endpoint is refused as a domain rule and writes nothing.
    const { rows: [maxBefore] } = await fixture.migrator.query<{ periods: string; bindings: string;
      changes: string }>(`
      SELECT (SELECT count(*)::text FROM foundation.phone_identity_numbers WHERE identity_id=$1) AS periods,
             (SELECT count(*)::text FROM foundation.endpoint_bindings WHERE endpoint_id=$2) AS bindings,
             (SELECT count(*)::text FROM foundation.identity_number_changes WHERE endpoint_id=$2) AS changes`,
    [tg.identityId, maxEndpointId]);
    await expect(fixture.asRuntime((client) => replaceNumber(client,
      { ring, keySlots, revocationGate: gate, revocationJournal: journal },
      { expectedBindingVersion: 1, newClaim: freshClaim(maxChannel, otherPhone), key: randomUUID() })))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    const { rows: [maxAfter] } = await fixture.migrator.query<{ periods: string; bindings: string;
      changes: string }>(`
      SELECT (SELECT count(*)::text FROM foundation.phone_identity_numbers WHERE identity_id=$1) AS periods,
             (SELECT count(*)::text FROM foundation.endpoint_bindings WHERE endpoint_id=$2) AS bindings,
             (SELECT count(*)::text FROM foundation.identity_number_changes WHERE endpoint_id=$2) AS changes`,
    [tg.identityId, maxEndpointId]);
    expect(maxAfter).toEqual(maxBefore);
    // Г3 on the TG endpoint makes the MAX endpoint's number stale → a D80 prompt appears.
    await fixture.asRuntime((client) => replaceNumber(client,
      { ring, keySlots, revocationGate: gate, revocationJournal: journal },
      { expectedBindingVersion: 1, newClaim: freshClaim(tg.context, newPhone), key: randomUUID() }));
    const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
    const prompt = await fixture.asRuntime((client) =>
      evaluateNumberPrompt(client, evalPorts, maxEndpointId));
    if (!prompt) { throw new Error('Expected a stale-number prompt'); }
    const dismissed = await confirmNumberPrompt(fixture.runtime,
      { ...evalPorts, revocationJournal: journal }, {
        context: maxChannel, promptId: prompt.promptId, proof: makeProof(maxChannel, otherPhone, { issuedAt: new Date(Date.now() + 1_000) }),
      });
    expect(dismissed).toEqual({ promptId: prompt.promptId, state: 'DISMISSED', replaced: false,
      replayed: false, maxNewProfileHint: true });
    // Step B never ran: the prompt is DISMISSED, no number change was written for MAX, and
    // the audit names the DIFFERENT_NUMBER reason.
    const { rows: [promptRow] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.endpoint_number_prompts WHERE id=$1', [prompt.promptId]);
    expect(promptRow?.state).toBe('DISMISSED');
    const { rows: [maxChanges] } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM foundation.identity_number_changes WHERE endpoint_id=$1`,
      [maxEndpointId]);
    expect(maxChanges?.count).toBe('0');
    const { rows: audits } = await fixture.migrator.query<{ reason: string | null }>(`
      SELECT details->>'reason' AS reason FROM foundation.audit_logs
       WHERE operation='P07_NUMBER_PROMPT_DISMISSED' AND details->>'promptId'=$1`, [prompt.promptId]);
    expect(audits).toEqual([{ reason: 'DIFFERENT_NUMBER' }]);
    // The retry is the same calm answer with the mandatory `replayed: true`.
    await expect(confirmNumberPrompt(fixture.runtime, { ...evalPorts, revocationJournal: journal }, {
      context: maxChannel, promptId: prompt.promptId, proof: makeProof(maxChannel, otherPhone, { issuedAt: new Date(Date.now() + 1_000) }),
    })).resolves.toEqual({ promptId: prompt.promptId, state: 'DISMISSED', replaced: false,
      replayed: true, maxNewProfileHint: true });
  });

  it('resolves the А1 link token and the А3 invitation token through the accepted HMAC keys', async () => {
    const waiting = await seedWaitingRequest(fixture, { provider: 'MAX' });
    const connection = await fixture.basis(async (client) => {
      const connectionId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_connections
          (id,provider,external_connection_id,environment,state)
        VALUES ($1,'MAX',$2,'SYNTHETIC','ACTIVE')`, [connectionId, `ext-${connectionId.slice(0, 8)}`]);
      return connectionId;
    });
    const linkId = randomUUID();
    // The token is stored under the OLD key id, so only the `ringKeys` walk can find it.
    const token = randomBytes(32).toString('base64url');
    const oldKey = rotatedRing.keys.find((entry) => entry.keyId === 'hmac-old');
    if (!oldKey) { throw new Error('Missing rotated HMAC key'); }
    const linkDigest = (await import('node:crypto')).createHmac('sha256', oldKey.material)
      .update(Buffer.from(`p07/link/v1:${token}`, 'utf8')).digest();
    expect(linkTokenHash(rotatedRing, token).keyId).toBe('hmac-new');
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.channel_link_challenges
          (id,request_id,session_id,provider,connection_id,catalog_version_id,option_version_id,
           token_hash,token_key_id,expires_at,state)
        VALUES ($1,$2,$3,'MAX',$4,$5,$6,$7,'hmac-old',clock_timestamp()+interval '15 minutes','ISSUED')`,
      [linkId, waiting.requestId, waiting.sessionId, connection, waiting.catalogVersionId,
        waiting.optionVersionId, linkDigest]);
    });
    await expect(fixture.asRuntime((client) => resolveChannelLinkIdByToken(client, rotatedRing, token)))
      .resolves.toEqual({ linkId });
    await expect(fixture.asRuntime((client) =>
      resolveChannelLinkIdByToken(client, rotatedRing, randomBytes(32).toString('base64url'))))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });

    const invitationId = randomUUID();
    const phoneToken = randomBytes(32).toString('base64url');
    const phoneDigest = (await import('node:crypto')).createHmac('sha256', oldKey.material)
      .update(Buffer.from(`p07/phone-link/v1:${phoneToken}`, 'utf8')).digest();
    const { rows: [contact] } = await fixture.migrator.query<{ current_contact_revision_id: string }>(
      'SELECT current_contact_revision_id FROM foundation.requests WHERE id=$1', [waiting.requestId]);
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.request_phone_link_challenges
          (id,request_id,contact_revision_id,staff_id,call_ref,token_hash,token_key_id,expires_at,state)
        VALUES ($1,$2,$3,$4,'synthetic-call-ref',$5,'hmac-old',
          clock_timestamp()+interval '15 minutes','ISSUED')`,
      [invitationId, waiting.requestId, contact?.current_contact_revision_id, fixture.staffId, phoneDigest]);
    });
    const resolved = await fixture.asRuntime((client) =>
      resolvePhoneLinkByToken(client, rotatedRing, phoneToken));
    expect(resolved.invitationId).toBe(invitationId);
    // `ifMatch` is the CURRENT `C` representation of the target request — the exact value
    // the binding form must present, not a fresh guess.
    const expected = await fixture.asRuntime(async (client) => {
      const request = await requestRow(client, waiting.requestId, false);
      if (!request) { throw new Error('Missing waiting request'); }
      return requestRepresentation('C', request, true).etag;
    });
    expect(resolved.ifMatch).toBe(expected);
    await expect(fixture.asRuntime((client) =>
      resolvePhoneLinkByToken(client, rotatedRing, randomBytes(32).toString('base64url'))))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

/* -------------------------------------------------------------------------- */
/* 6. The pre-`044` compatibility of the same code (§5.2 п.1)                  */
/* -------------------------------------------------------------------------- */

p07DatabaseIntegration('P07-ADAPTER-CORE §8.2 · pre-044 compatibility', () => {
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database({ stopBefore: '20261208000100_p07_channel_adapter_runtime' });
  });
  afterAll(async () => { await fixture.close(); });

  it('keeps the pre-044 permit behaviour and fails a DECLINED consent closed', async () => {
    // The `044` tables really are absent on this chain, so the fallbacks below are the
    // ones a database at `stopBefore: 037 / 040` would take.
    const { rows: [tables] } = await fixture.migrator.query<{ permissions: boolean; builder: boolean }>(`
      SELECT pg_catalog.to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL AS permissions,
             pg_catalog.to_regclass('foundation.channel_intake_builder_states') IS NOT NULL AS builder`);
    expect(tables).toEqual({ permissions: false, builder: false });

    const connection = await seedConnection(fixture, 'MAX');
    const endpointId = randomUUID();
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connection, `max-${randomUUID().slice(0, 8)}`]);
    });
    // §5.2 п.1: without the `044` table the pre-`044` answer is kept — the technical
    // permit follows the connection gate and the customer opt-in is `true`.
    await expect(fixture.asRuntime((client) => channelLinkPermits(client, { provider: 'MAX',
      connectionId: connection, endpointId, requestId: randomUUID() })))
      .resolves.toEqual({ platform: true, optIn: true });
    // The pending-context helpers report "not stored" instead of touching a missing table.
    expect(await fixture.asRuntime((client) => hasChannelEndpointPermissions(client))).toBe(false);
    expect(await fixture.asRuntime((client) => hasChannelIntakeBuilderStates(client))).toBe(false);
    await expect(fixture.asRuntime((client) => savePendingIntakeState(client, {
      context: { provider: 'MAX', connectionId: connection, subject: 'max-pre-044',
        displayName: 'P07', environment: 'SYNTHETIC' },
      stepCode: 'A1_CLAIM',
      envelope: { keyId: 'kek-a', wrappedDek: randomBytes(32), nonce: randomBytes(12),
        ciphertext: randomBytes(16), authTag: randomBytes(16), aadContext: 'p07/channel-builder/v1' },
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    }))).resolves.toBe(false);

    // `DECLINED` needs the `044` `action` column: on this chain it fails closed and
    // writes nothing, while `GIVEN`/`REVOKED` keep the original three-value insert.
    const channel: P07ChannelContext = { provider: 'MAX', connectionId: connection,
      subject: `max-${randomUUID().slice(0, 8)}`, displayName: 'P07', environment: 'SYNTHETIC' };
    const state = await fixture.asRuntime((client) => decideContinuation(client, ports,
      { claim: claim(channel, '+79019990001') }));
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports,
      { action: 'DECLINED', context: channel, expectedBindingVersion: 1,
        evidenceRef: randomUUID(), key: randomUUID() })))
      .rejects.toMatchObject({ code: 'NOT_READY' });
    const { rows: [binding] } = await fixture.migrator.query<{ binding_version: number;
      cross_channel_mode: string }>(`
      SELECT binding_version,cross_channel_mode FROM foundation.endpoint_bindings
       WHERE endpoint_id=$1 AND state='ACTIVE'`, [state.endpointId]);
    expect(binding).toEqual({ binding_version: 1, cross_channel_mode: 'CONSENT_REQUIRED' });
    const { rows: [changes] } = await fixture.migrator.query<{ count: string }>(`
      SELECT count(*)::text AS count FROM foundation.channel_binding_consent_changes WHERE endpoint_id=$1`,
    [state.endpointId]);
    expect(changes?.count).toBe('0');
  });
});
