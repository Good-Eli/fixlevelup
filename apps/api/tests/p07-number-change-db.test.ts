import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint, createIdentity, createProof,
  createRequestWithEvent, p07DatabaseIntegration, startP07Database,
} from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { readChannelPage, readCursor } from '../src/requests/history/store.js';
import { activeBindingOf, channelActorScope, decideContinuation, DEFAULT_ACTIVITY_POLICY } from '../src/requests/identity/continuation.js';
import type { ChannelClaim, ContinuationPorts } from '../src/requests/identity/continuation.js';
import { completeLinkConfirmation, issueLinkConfirmation, prepareLinkHandoff, presentLinkProof } from '../src/requests/identity/link-confirmation.js';
import { numberDigest } from '../src/requests/identity/number.js';
import { changeCrossChannelConsent, replaceNumber } from '../src/requests/identity/number-change.js';
import type { ReplaceNumberInput } from '../src/requests/identity/number-change.js';

const environment = 'SYNTHETIC';
const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
  ({ keyId, purpose, material: randomBytes(32) });
const ring: KeyringConfig = { keys: [key('payload', 'PAYLOAD_KEK'), key('hmac', 'IDEMPOTENCY_HMAC'),
  key('number', 'NUMBER_DIGEST')], activeKeyId: 'payload', activeHmacKeyId: 'hmac', activeNumberDigestKeyId: 'number' };
const ports: ContinuationPorts = { ring, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
  keySlots: { environment, create: () => Promise.resolve(), read: () => Promise.reject(new Error('Unexpected slot read')) } };

let sequence = 0;
const rawNumber = () => `+7900${String(++sequence).padStart(7, '0')}`;
const digestOf = (raw: string) => numberDigest(ring, environment, raw);

function claim(context: P07ChannelContext, number: string, issued = Date.now()): ChannelClaim {
  const evidence = context.provider === 'MAX'
    ? { method: 'MAX_BOT_CONTACT' as const, senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const } }
    : { method: 'SYNTHETIC_TEST' as const, senderLink: { kind: 'SYNTHETIC' as const, synthetic: true as const } };
  return { context, proof: { provider: context.provider, connectionId: context.connectionId, subject: context.subject,
    ...evidence, number, payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(issued).toISOString(),
    admission: { fresh: true, receivedAt: new Date(issued).toISOString(), validUntil: new Date(issued + 60_000).toISOString() } } };
}

interface Account {
  readonly context: P07ChannelContext;
  readonly connection: ConnectionRow;
  readonly endpointId: string;
  readonly identityId: string;
  readonly bindingId: string;
  readonly raw: string;
}

p07DatabaseIntegration('P07-02b number replacement and cross-channel consent', () => {
  let fixture: P07Fixture;
  let closeFixture: (() => Promise<void>) | undefined;
  let tg: ConnectionRow;
  let max: ConnectionRow;
  let documentId: string;
  let documentVersionId: string;

  async function publishVersion(version: number): Promise<string> {
    const id = randomUUID();
    await fixture.basis(async (client) => {
      const body = `Synthetic cross-channel consent fixture revision ${String(version)}`;
      await client.query(`INSERT INTO foundation.legal_document_versions
        (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        VALUES ($1,$2,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM',$3,'Synthetic consent',$4,
          encode(sha256(convert_to($4,'UTF8')),'hex'),'synthetic basis','synthetic:p07',$5)`,
      [id, documentId, version, body, fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1', [documentId, id]);
    });
    return id;
  }

  beforeAll(async () => {
    fixture = await startP07Database();
    closeFixture = () => fixture.close();
    tg = await createConnection(fixture.migrator, { provider: 'TG' });
    max = await createConnection(fixture.migrator, { provider: 'MAX' });
    documentId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.legal_documents(id,purpose,kind)
        VALUES ($1,'CROSS_CHANNEL_IDENTITY','CONSENT_FORM')`, [documentId]);
    });
    documentVersionId = await publishVersion(1);
  });
  afterAll(async () => { await closeFixture?.(); });

  const contextOf = (connection: ConnectionRow): P07ChannelContext => ({ provider: connection.provider,
    connectionId: connection.id, subject: `${connection.provider}-${randomUUID()}`, displayName: 'P07', environment });

  async function bind(connection: ConnectionRow, identityId: string, raw: string): Promise<Account> {
    const context = contextOf(connection);
    const endpointId = await createEndpoint(fixture.migrator, connection, context.subject);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId, identityId, provider: connection.provider });
    return { context, connection, endpointId, identityId, bindingId, raw };
  }

  async function owner(connection = tg, raw = rawNumber()) {
    const digest = digestOf(raw);
    const { identityId, numberId } = await createIdentity(fixture.migrator, { digest: digest.digest, digestKeyId: digest.keyId });
    return { ...await bind(connection, identityId, raw), numberId };
  }

  async function writeRequest(account: Account): Promise<{ id: string; publicNumber: string }> {
    const id = await createRequestWithEvent(fixture);
    await fixture.basis(async (client) => {
      const proofId = await createProof(client, { connection: account.connection, endpointId: account.endpointId,
        digest: digestOf(account.raw).digest });
      const { rows: [consent] } = await client.query<{ id: string }>(`
        SELECT id FROM foundation.consent_records WHERE channel_endpoint_id=$1 AND purpose='REQUEST_PROCESSING'`,
      [account.endpointId]);
      const consentId = consent?.id ?? await createChannelConsent(client, fixture, account);
      await client.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, account.connection.provider, account.connection.id,
        account.endpointId, account.identityId, proofId, consentId, account.bindingId]);
    });
    const { rows: [row] } = await fixture.migrator.query<{ public_number: string }>(`
      SELECT public_number::text FROM foundation.requests WHERE id=$1`, [id]);
    if (!row) { throw new Error('Missing request'); }
    return { id, publicNumber: row.public_number };
  }

  async function dbIssuedAt(): Promise<number> {
    // Wait at the database for precision lost going through a JS Date so that this
    // proof is strictly newer than setup/previous mutation, even on a fast local DB.
    const { rows: [row] } = await fixture.migrator.query<{ now: Date }>(
      'SELECT clock_timestamp() AS now FROM pg_sleep(0.003)');
    if (!row) { throw new Error('Missing database clock'); }
    return row.now.getTime();
  }

  async function replacement(account: Account, next: string, expectedBindingVersion = 1): Promise<ReplaceNumberInput> {
    return { newClaim: claim(account.context, next, await dbIssuedAt()), expectedBindingVersion, key: randomUUID() };
  }
  const replace = (input: ReplaceNumberInput) => fixture.asRuntime((client) => replaceNumber(client, ports, input));

  function periods(identityId: string) {
    return fixture.migrator.query<{ id: string; valid_from: Date; valid_to: Date | null; ended_reason: string | null }>(`
      SELECT id,valid_from,valid_to,ended_reason FROM foundation.phone_identity_numbers
      WHERE identity_id=$1 ORDER BY valid_from`, [identityId]).then(({ rows }) => rows);
  }
  function read(account: Account, limit = 20, cursor: string | null = null) {
    return fixture.asRuntime(async (client) => {
      const active = await activeBindingOf(client, account.endpointId);
      if (!active) { throw new Error('Missing active binding'); }
      const scope = { identityId: active.identityId, bindingId: active.id, mode: active.mode, limit };
      return readChannelPage(client, { ...scope, endpointId: account.endpointId, position: readCursor(cursor, scope) });
    });
  }
  async function give(account: Account, expectedBindingVersion = 1) {
    return { action: 'GIVEN' as const, claim: claim(account.context, account.raw, await dbIssuedAt()),
      expectedBindingVersion, documentVersionId, evidenceRef: randomUUID(), key: randomUUID() };
  }

  it('replaces the number atomically, preserves the request origin, and replays the same result', async () => {
    const account = await owner();
    const before = await writeRequest(account);
    const input = await replacement(account, rawNumber());
    const result = await replace(input);
    expect(result).toMatchObject({ identityId: account.identityId, oldNumberId: account.numberId, bindingVersion: 2 });
    const at = new Date(result.changedAt);
    expect(await periods(account.identityId)).toMatchObject([
      { id: account.numberId, valid_to: at, ended_reason: 'SUPERSEDED' },
      { id: result.newNumberId, valid_from: at, valid_to: null, ended_reason: null },
    ]);
    const { rows: bindings } = await fixture.migrator.query(`SELECT id,binding_version,state,revoke_reason
      FROM foundation.endpoint_bindings WHERE endpoint_id=$1 ORDER BY binding_version`, [account.endpointId]);
    expect(bindings).toEqual([
      { id: account.bindingId, binding_version: 1, state: 'REVOKED', revoke_reason: 'NUMBER_CHANGED' },
      { id: result.bindingId, binding_version: 2, state: 'ACTIVE', revoke_reason: null },
    ]);
    const { rows: changes } = await fixture.migrator.query(`SELECT nc.new_number_id,
        nc.changed_at=old_period.valid_to AND nc.changed_at=new_period.valid_from
          AND nc.changed_at=$2::timestamptz AS same_instant
      FROM foundation.identity_number_changes nc JOIN foundation.number_action_proof_uses used
        ON used.number_change_id=nc.id AND used.proof_id=nc.proof_id
      JOIN foundation.phone_identity_numbers old_period ON old_period.id=nc.old_number_id
      JOIN foundation.phone_identity_numbers new_period ON new_period.id=nc.new_number_id
      WHERE nc.identity_id=$1`, [account.identityId, result.changedAt]);
    expect(changes).toEqual([{ new_number_id: result.newNumberId, same_instant: true }]);
    const { rows: origins } = await fixture.migrator.query(`SELECT identity_id,binding_id
      FROM foundation.request_channel_origins WHERE request_id=$1`, [before.id]);
    expect(origins).toEqual([{ identity_id: account.identityId, binding_id: account.bindingId }]);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([before.publicNumber]);
    expect(await replace(input)).toEqual(result);
    await expect(replace({ ...input, newClaim: claim(account.context, rawNumber(), await dbIssuedAt()) }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('Г3 rolls back the closed period and the proof when opening the new number fails', async () => {
    const account = await owner();
    const request = await writeRequest(account);
    const raw = rawNumber();
    const input = await replacement(account, raw);
    const fault = new Error('Synthetic key-slot write failure');
    await expect(fixture.asRuntime((client) => replaceNumber(client, { ...ports, keySlots: {
      ...ports.keySlots,
      create: async () => {
        const { rows } = await client.query(`SELECT valid_to IS NOT NULL AS closed,ended_reason
          FROM foundation.phone_identity_numbers WHERE id=$1`, [account.numberId]);
        expect(rows).toEqual([{ closed: true, ended_reason: 'SUPERSEDED' }]);
        throw fault;
      },
    } }, input))).rejects.toBe(fault);

    expect(await periods(account.identityId)).toMatchObject([
      { id: account.numberId, valid_to: null, ended_reason: null },
    ]);
    expect(await fixture.asRuntime((client) => activeBindingOf(client, account.endpointId)))
      .toMatchObject({ id: account.bindingId, version: 1 });
    const { rows } = await fixture.migrator.query(`SELECT
      (SELECT count(*)::int FROM foundation.channel_proofs WHERE endpoint_id=$1 AND payload_sha256=$2) AS proofs,
      (SELECT count(*)::int FROM foundation.identity_number_changes WHERE endpoint_id=$1) AS changes,
      (SELECT count(*)::int FROM foundation.identity_continuations WHERE endpoint_id=$1 AND rule='G3') AS decisions,
      (SELECT count(*)::int FROM foundation.identity_command_results
        WHERE operation='REPLACE_NUMBER' AND actor_scope=$3) AS commands`,
    [account.endpointId, input.newClaim.proof.payloadSha256, channelActorScope(account.context.connectionId, account.context.subject)]);
    expect(rows).toEqual([{ proofs: 0, changes: 0, decisions: 0, commands: 0 }]);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([request.publicNumber]);
    expect(await replace(input)).toMatchObject({ oldNumberId: account.numberId, bindingVersion: 2 });
  });

  it('awards one free number to exactly one contender and preserves both histories', async () => {
    const left = await owner();
    const right = await owner();
    const leftRequest = await writeRequest(left);
    const rightRequest = await writeRequest(right);
    const shared = rawNumber();
    const a = await replacement(left, shared);
    const b = await replacement(right, shared);
    const outcomes = await Promise.allSettled([replace(a), replace(b)]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toMatchObject([{ reason: { code: 'IDENTITY_CONFLICT' } }]);
    const winner = outcomes[0].status === 'fulfilled' ? left : right;
    const loser = winner === left ? right : left;
    expect(await periods(winner.identityId)).toHaveLength(2);
    expect(await periods(loser.identityId)).toMatchObject([{ id: loser.numberId, valid_to: null }]);
    expect((await read(left)).items.map((item) => item.publicNumber)).toEqual([leftRequest.publicNumber]);
    expect((await read(right)).items.map((item) => item.publicNumber)).toEqual([rightRequest.publicNumber]);
  });

  it('rejects an obsolete version without creating a period', async () => {
    const account = await owner();
    const result = await replace(await replacement(account, rawNumber()));
    await expect(replace(await replacement(account, rawNumber()))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(await periods(account.identityId)).toMatchObject([{ id: account.numberId }, { id: result.newNumberId, valid_to: null }]);
  });

  it('rejects an occupied number without changing either period or binding', async () => {
    const account = await owner();
    const occupant = await owner();
    await expect(replace(await replacement(account, occupant.raw))).rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    expect(await periods(account.identityId)).toMatchObject([{ id: account.numberId, valid_to: null }]);
    expect(await periods(occupant.identityId)).toMatchObject([{ id: occupant.numberId, valid_to: null }]);
    expect(await fixture.asRuntime((client) => activeBindingOf(client, account.endpointId))).toMatchObject({ id: account.bindingId, version: 1 });
  });

  it('rejects a number whose closed period was REISSUED even without an open period', async () => {
    const account = await owner();
    const reissued = await owner();
    await fixture.migrator.query(`UPDATE foundation.phone_identity_numbers SET valid_to=clock_timestamp(),ended_reason='REISSUED'
      WHERE id=$1`, [reissued.numberId]);
    await expect(replace(await replacement(account, reissued.raw))).rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    expect(await periods(account.identityId)).toMatchObject([{ id: account.numberId, valid_to: null }]);
  });

  it('rejects a delayed proof authored before the current binding and period, including at another endpoint', async () => {
    const account = await owner();
    const linked = await bind(tg, account.identityId, account.raw);
    const delayed = await replacement(linked, rawNumber());
    const newer = await replace(await replacement(account, rawNumber()));
    await expect(replace(delayed)).rejects.toMatchObject({ code: 'CHANNEL_PROOF_STALE' });
    const staleClaim = { ...delayed, newClaim: claim(account.context, rawNumber(), Date.parse(delayed.newClaim.proof.issuedAt)),
      expectedBindingVersion: 2 };
    await expect(replace(staleClaim)).rejects.toMatchObject({ code: 'CHANNEL_PROOF_STALE' });
    expect(await periods(account.identityId)).toMatchObject([{ id: account.numberId }, { id: newer.newNumberId, valid_to: null }]);
  });

  it('uses the isolation decision without touching the other owner period', async () => {
    const occupied = await owner();
    const context = contextOf(tg);
    const state = await fixture.asRuntime((client) => decideContinuation(client, ports,
      { claim: claim(context, occupied.raw, Date.now() - 100) }));
    expect(state.result.outcome).toBe('ISOLATED');
    const account = { context, connection: tg, endpointId: state.endpointId, bindingId: state.bindingId,
      identityId: state.result.identityId, raw: occupied.raw };
    const request = await writeRequest(account);
    const changed = await replace(await replacement(account, rawNumber()));
    expect(changed).toMatchObject({ identityId: state.result.identityId, oldNumberId: null, bindingVersion: 2 });
    expect(await periods(occupied.identityId)).toMatchObject([{ id: occupied.numberId, valid_to: null }]);
    const { rows } = await fixture.migrator.query(`SELECT old_isolation_decision_id FROM foundation.identity_number_changes
      WHERE new_number_id=$1`, [changed.newNumberId]);
    expect(rows).toEqual([{ old_isolation_decision_id: state.isolatedDecisionId }]);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([request.publicNumber]);
  });

  it('versions MAX grants and revocations, binds immutable consent edges, and invalidates the cursor', async () => {
    const account = await owner(max);
    const foreign = await bind(tg, account.identityId, account.raw);
    const own = await writeRequest(account);
    const other = await writeRequest(foreign);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
    const given = await give(account);
    expect(await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given))).toEqual({ replayed: false });
    expect(await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given))).toEqual({ replayed: true });
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([other.publicNumber, own.publicNumber]);
    const cursor = (await read(account, 1)).nextCursor;
    expect(cursor).not.toBeNull();
    const revoke = { action: 'REVOKED' as const, context: account.context, expectedBindingVersion: 2,
      evidenceRef: randomUUID(), key: randomUUID() };
    expect(await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, revoke))).toEqual({ replayed: false });
    expect(await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, revoke))).toEqual({ replayed: true });
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
    await expect(read(account, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given)))
      .rejects.toMatchObject({ code: 'BINDING_REVOKED' });
    const { rows } = await fixture.migrator.query(`SELECT previous.binding_version AS old_version,next.binding_version AS version,
        previous.revoke_reason,next.cross_channel_mode AS mode,next.cross_channel_basis AS basis,
        next.cross_channel_consent_id=consent.id AS basis_matches,consent.action
      FROM foundation.channel_binding_consent_changes change
      JOIN foundation.endpoint_bindings previous ON previous.id=change.old_binding_id
      JOIN foundation.endpoint_bindings next ON next.id=change.new_binding_id
      JOIN foundation.consent_records consent ON consent.id=change.consent_id
      WHERE change.endpoint_id=$1 ORDER BY next.binding_version`, [account.endpointId]);
    expect(rows).toEqual([
      { old_version: 1, version: 2, revoke_reason: 'CONSENT_CHANGED', mode: 'ALLOWED', basis: 'CUSTOMER_CONSENT', basis_matches: true, action: 'GIVEN' },
      { old_version: 2, version: 3, revoke_reason: 'CONSENT_CHANGED', mode: 'CONSENT_REQUIRED', basis: null, basis_matches: null, action: 'REVOKED' },
    ]);
  });

  it('follows Г3 and consent successors of a D25 edge and restores visibility only after a new GIVEN', async () => {
    const prior = await owner();
    const context = contextOf(max);
    const start = claim(context, prior.raw, await dbIssuedAt());
    const isolated = await fixture.asRuntime((client) => decideContinuation(client, ports, { claim: start }));
    expect(isolated.result.outcome).toBe('ISOLATED');
    const newcomer = { context, connection: max, endpointId: isolated.endpointId, bindingId: isolated.bindingId,
      identityId: isolated.result.identityId, raw: prior.raw };
    const local = await writeRequest(newcomer);
    const root = await writeRequest(prior);
    const proofFor = async (account: Account) => claim(account.context, account.raw, await dbIssuedAt());
    const prepare = await proofFor(newcomer);
    const { pairHandle } = await fixture.asRuntime((client) => prepareLinkHandoff(client, ports, prepare));
    const { confirmationId } = await fixture.asRuntime((client) => issueLinkConfirmation(client, ports,
      { context: prior.context, pairHandle, key: randomUUID() }));
    for (const account of [newcomer, prior]) {
      const proof = await proofFor(account);
      await fixture.asRuntime((client) => presentLinkProof(client, ports, { confirmationId, claim: proof }));
    }
    const linked = await fixture.asRuntime((client) => completeLinkConfirmation(client, ports,
      { context: prior.context, confirmationId, key: randomUUID() }));
    expect(linked.bindingVersion).toBe(2);
    expect((await read(newcomer)).items.map((item) => item.publicNumber)).toEqual([local.publicNumber]);
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber]);
    const given = await give(newcomer, 2);
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given));
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber, local.publicNumber]);
    const newRaw = rawNumber();
    const change = await replacement(newcomer, newRaw, 3);
    await replace(change);
    const cursor = (await read(prior, 1)).nextCursor;
    expect(cursor).not.toBeNull();
    expect((await read(newcomer)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber, local.publicNumber]);
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, { action: 'REVOKED',
      context, expectedBindingVersion: 4, evidenceRef: randomUUID(), key: randomUUID() }));
    expect((await read(newcomer)).items.map((item) => item.publicNumber)).toEqual([local.publicNumber]);
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber]);
    // The prior endpoint's own binding has not changed; only the effective D25 edge has.
    await expect(read(prior, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const changeConsent = (input: Awaited<ReturnType<typeof give>>) =>
      fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, input));
    await expect(changeConsent(given)).rejects.toMatchObject({ code: 'BINDING_REVOKED' });
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber]);

    const newGiven = await give({ ...newcomer, raw: newRaw }, 5);
    expect(await changeConsent(newGiven)).toEqual({ replayed: false });
    expect(await changeConsent(newGiven)).toEqual({ replayed: true });
    expect((await read(newcomer)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber, local.publicNumber]);
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber, local.publicNumber]);
    await expect(read(prior, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const { rows } = await fixture.migrator.query(`SELECT consent.action,next.binding_version
      FROM foundation.channel_binding_consent_changes change
      JOIN foundation.endpoint_bindings next ON next.id=change.new_binding_id
      JOIN foundation.consent_records consent ON consent.id=change.consent_id
      WHERE change.endpoint_id=$1 ORDER BY next.binding_version`, [newcomer.endpointId]);
    expect(rows).toEqual([
      { action: 'GIVEN', binding_version: 3 },
      { action: 'REVOKED', binding_version: 5 },
      { action: 'GIVEN', binding_version: 6 },
    ]);
  });

  it('disables stale consent without a binding rewrite and does not carry it through Г3', async () => {
    const account = await owner(max);
    const foreign = await bind(tg, account.identityId, account.raw);
    const own = await writeRequest(account);
    await writeRequest(foreign);
    const given = await give(account);
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given));
    const cursor = (await read(account, 1)).nextCursor;
    expect(cursor).not.toBeNull();
    documentVersionId = await publishVersion(2);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
    await expect(read(account, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const changed = await replace(await replacement(account, rawNumber(), 2));
    const { rows } = await fixture.migrator.query(`SELECT cross_channel_mode,cross_channel_basis,cross_channel_consent_id
      FROM foundation.endpoint_bindings WHERE id=$1`, [changed.bindingId]);
    expect(rows).toEqual([{ cross_channel_mode: 'LOCAL_ONLY', cross_channel_basis: null, cross_channel_consent_id: null }]);
  });
});
