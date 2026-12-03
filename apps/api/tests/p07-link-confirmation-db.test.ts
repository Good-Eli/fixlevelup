import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { activeBindingOf, decideContinuation, recordReissue } from '../src/requests/identity/continuation.js';
import type { ChannelClaim, ContinuationPorts, ReissueVerdict } from '../src/requests/identity/continuation.js';
import {
  cancelLinkConfirmation, completeLinkConfirmation, issueLinkConfirmation, LinkConfirmationTerminalFailure,
  prepareLinkHandoff, presentLinkProof,
} from '../src/requests/identity/link-confirmation.js';
import { actorOf, linkCommands } from '../src/requests/identity/api.js';
import { numberDigest } from '../src/requests/identity/number.js';
import { readChannelPage } from '../src/requests/history/store.js';
import { recordProof, requireProof, resolveBinding, resolveIdentity } from '../src/requests/intake/channel.js';
import {
  createChannelConsent, createChannelRequest, createConnection, createEndpoint, createRequestWithEvent,
  p07DatabaseIntegration, startP07Database,
} from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';

const key = <T extends 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST'>(keyId: string, purpose: T) =>
  ({ keyId, purpose, material: randomBytes(32) });
const ports: ContinuationPorts = {
  ring: {
    keys: [key('b31-data', 'PAYLOAD_KEK'), key('b31-hmac', 'IDEMPOTENCY_HMAC'), key('b31-digest', 'NUMBER_DIGEST')],
    activeKeyId: 'b31-data', activeHmacKeyId: 'b31-hmac', activeNumberDigestKeyId: 'b31-digest',
  },
  keySlots: { environment: 'SYNTHETIC', create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'b31-data', wrappedDek: Buffer.alloc(60) }) },
  activityPolicy: () => ({ months: 6, revision: 'b31-test-v1' }),
};

p07DatabaseIntegration('P07-02b previous-account confirmation (Б3.1)', () => {
  let fixture: P07Fixture;
  let oldConnection: ConnectionRow;
  let newConnection: ConnectionRow;
  let next = 0;
  beforeAll(async () => {
    fixture = await startP07Database();
    oldConnection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    newConnection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
  });
  afterAll(async () => { await fixture.close(); });

  const context = (connection: ConnectionRow): P07ChannelContext => ({
    provider: connection.provider, environment: 'SYNTHETIC', connectionId: connection.id,
    subject: String(100_000_000 + ++next),
  });

  async function claim(actor: P07ChannelContext, number: string): Promise<ChannelClaim> {
    // Ceil the DB clock to the next whole millisecond so the synthetic event is not
    // accidentally earlier than a sub-millisecond confirmation just issued by the DB.
    const { rows: [time] } = await fixture.migrator.query<{ now: string }>(
      'SELECT ceil(extract(epoch FROM clock_timestamp()) * 1000)::text AS now');
    const now = Number(time?.now);
    return { context: actor, proof: { ...actor, method: 'TG_CONTACT_REQUEST', number,
      payloadSha256: randomBytes(32).toString('hex'), issuedAt: new Date(now).toISOString(),
      admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(),
        fresh: true }, senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: actor.subject, fromId: actor.subject } } };
  }

  async function isolatedPair(firstSeenMonthsAgo?: number) {
    const raw = `+79000${String(++next).padStart(6, '0')}`;
    const oldContext = context(oldConnection);
    const newContext = context(newConnection);
    const oldClaim = await claim(oldContext, raw);
    const oldState = await fixture.basis(async (client) => {
      const endpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject) VALUES ($1,$2,$3)`,
        [endpointId, oldContext.connectionId, oldContext.subject]);
      const number = requireProof(ports.ring, oldContext, oldClaim.proof);
      const numberId = randomUUID();
      const identity = await resolveIdentity(client, { ring: ports.ring, keySlots: ports.keySlots, number,
        identityId: randomUUID(), numberId });
      const binding = await resolveBinding(client, { id: randomUUID(), endpointId, identityId: identity.identityId,
        provider: oldContext.provider });
      await client.query(`INSERT INTO foundation.identity_activity(identity_id,last_qualified_at)
        VALUES ($1,clock_timestamp()-interval '8 months')`, [identity.identityId]);
      const { proof } = oldClaim;
      const proofRow = await recordProof(client, { id: randomUUID(), connectionId: oldContext.connectionId,
        endpointId, method: proof.method, senderLinkKind: proof.senderLink.kind, number,
        payloadSha256: proof.payloadSha256, issuedAt: proof.issuedAt, receivedAt: proof.admission.receivedAt,
        validUntil: proof.admission.validUntil });
      return { result: { identityId: identity.identityId }, numberId, endpointId, bindingId: binding.id, proofId: proofRow.id };
    });
    if (firstSeenMonthsAgo !== undefined) {
      // The first appearance is immutable, so seed it backdated rather than disabling the real guard.
      await fixture.basis((client) => client.query(`INSERT INTO foundation.channel_endpoints
        (id,connection_id,subject,first_seen_at)
        VALUES ($1,$2,$3,date_trunc('second',clock_timestamp())-make_interval(months=>$4)+interval '123456 microseconds')`,
      [randomUUID(), newContext.connectionId, newContext.subject, firstSeenMonthsAgo]));
    }
    const newClaim = await claim(newContext, raw);
    const newState = await fixture.asRuntime((client) => decideContinuation(client, ports, { claim: newClaim }));
    expect(newState.result).toMatchObject({ rule: 'B3', outcome: 'ISOLATED', reason: 'STALE_ACTIVITY' });
    return { oldContext, newContext, newState, oldState, raw };
  }

  async function prepare(pair: Awaited<ReturnType<typeof isolatedPair>>) {
    const initial = await claim(pair.newContext, pair.raw);
    return fixture.asRuntime((client) => prepareLinkHandoff(client, ports, initial));
  }

  async function request() {
    const pair = await isolatedPair();
    const { pairHandle } = await prepare(pair);
    const issueInput = { pairHandle, context: pair.oldContext, key: randomUUID() };
    const issued = await fixture.asRuntime((client) => issueLinkConfirmation(client, ports, issueInput));
    expect(Date.parse(issued.expiresAt)).toBeLessThanOrEqual(Date.parse(issued.windowEnd));
    return { ...pair, issueInput, ...issued };
  }

  async function present(confirmationId: string, proof: ChannelClaim) {
    return fixture.asRuntime((client) => presentLinkProof(client, ports, { confirmationId, claim: proof }));
  }

  async function presentBoth(pair: Awaited<ReturnType<typeof request>>) {
    await present(pair.confirmationId, await claim(pair.newContext, pair.raw));
    await present(pair.confirmationId, await claim(pair.oldContext, pair.raw));
  }

  async function confirmation(confirmationId: string) {
    const { rows: [row] } = await fixture.migrator.query<{
      state: string; new_proof_id: string | null; old_proof_id: string | null; consumed_at: Date | null;
      result_binding_id: string | null;
    }>(`SELECT state,new_proof_id,old_proof_id,consumed_at,result_binding_id
      FROM foundation.channel_link_confirmations WHERE id=$1`, [confirmationId]);
    return row;
  }

  interface BindingRow { readonly id: string; readonly endpoint_id: string; readonly identity_id: string;
    readonly binding_version: number; readonly state: string; readonly revoke_reason: string | null }
  async function bindings(endpointIds: readonly string[]): Promise<readonly BindingRow[]> {
    const { rows } = await fixture.migrator.query<BindingRow>(`SELECT id,endpoint_id,identity_id,binding_version,state,
        revoke_reason FROM foundation.endpoint_bindings WHERE endpoint_id=ANY($1::uuid[]) ORDER BY id`,
    [[...endpointIds]]);
    return rows;
  }

  it('continues the old history after inactivity via two fresh proofs, without rewriting origins', async () => {
    const pair = await request();
    // The origin is admitted only inside a reviewed chain, so the request comes from the
    // fixture's complete C `CreateRepair` aggregate: the old holder owns the number, and
    // its proof/consent/binding all belong to the same endpoint.
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId: pair.oldState.endpointId });
    const requestId = await createChannelRequest(fixture, { connectionId: oldConnection.id,
      endpointId: pair.oldState.endpointId, identityId: pair.oldState.result.identityId,
      bindingId: pair.oldState.bindingId, proofId: randomUUID(), consentId,
      numberDigest: numberDigest(ports.ring, 'SYNTHETIC', pair.raw).digest, provider: 'TG' });
    const publicNumber = (await fixture.migrator.query<{ number: string }>(`SELECT public_number::text AS number
      FROM foundation.requests WHERE id=$1`, [requestId])).rows[0]?.number;
    expect(publicNumber).toBeDefined();
    const history = () => fixture.asRuntime(async (client) => {
      const binding = await activeBindingOf(client, pair.newState.endpointId);
      if (!binding) { throw new Error('Missing current binding'); }
      return readChannelPage(client, { identityId: binding.identityId, endpointId: pair.newState.endpointId,
        mode: binding.mode, bindingId: binding.id, position: null, limit: 10 });
    });
    expect((await history()).items).toEqual([]);
    expect(await fixture.asRuntime((client) => issueLinkConfirmation(client, ports, pair.issueInput)))
      .toEqual({ confirmationId: pair.confirmationId, expiresAt: pair.expiresAt, windowEnd: pair.windowEnd });
    await presentBoth(pair);
    const input = { confirmationId: pair.confirmationId, key: randomUUID(), context: pair.oldContext };
    const result = await fixture.asRuntime((client) => completeLinkConfirmation(client, ports, input));
    expect(result).toMatchObject({ outcome: 'CONTINUED', rule: 'B31', reason: 'PRIOR_ACCOUNT_CONFIRMED',
      identityId: pair.oldState.result.identityId, bindingVersion: pair.newState.result.bindingVersion + 1,
      replayed: false });
    const row = await confirmation(pair.confirmationId);
    expect(row?.state).toBe('CONSUMED');
    expect(row?.consumed_at).toBeInstanceOf(Date);
    expect(typeof row?.new_proof_id).toBe('string');
    expect(typeof row?.old_proof_id).toBe('string');
    expect(row?.result_binding_id).toBe(result.bindingId);
    expect(row?.new_proof_id).not.toBe(row?.old_proof_id);
    expect((await bindings([pair.newState.endpointId])).find((binding) => binding.id === pair.newState.bindingId))
      .toMatchObject({ state: 'REVOKED', revoke_reason: 'CONTINUATION' });
    expect((await history()).items).toEqual([expect.objectContaining({ publicNumber })]);
    const provenance = await fixture.migrator.query(`SELECT endpoint_id,identity_id,binding_id
      FROM foundation.request_channel_origins WHERE request_id=$1`, [requestId]);
    expect(provenance.rows).toEqual([{ endpoint_id: pair.oldState.endpointId,
      identity_id: pair.oldState.result.identityId, binding_id: pair.oldState.bindingId }]);
    const used = await fixture.migrator.query(`SELECT u.proof_id,p.state FROM foundation.number_action_proof_uses u
      JOIN foundation.channel_proofs p ON p.id=u.proof_id WHERE u.confirmation_id=$1`, [pair.confirmationId]);
    expect(used.rows).toHaveLength(2);
    expect(used.rows).toEqual(expect.arrayContaining([row?.new_proof_id, row?.old_proof_id]
      .map((proof_id) => ({ proof_id, state: 'FRESH' }))));
    const audit = await fixture.migrator.query(`SELECT rule,outcome,reason,endpoint_id,identity_id,prior_identity_id
      FROM foundation.identity_continuations WHERE continuation_binding_id=$1`, [result.bindingId]);
    expect(audit.rows).toEqual([{ rule: 'B31', outcome: 'CONTINUED', reason: 'PRIOR_ACCOUNT_CONFIRMED',
      endpoint_id: pair.newState.endpointId, identity_id: pair.oldState.result.identityId,
      prior_identity_id: pair.newState.result.identityId }]);
  });

  it('replays the same complete command without duplicates, but never replays revoked access', async () => {
    const pair = await request();
    await presentBoth(pair);
    const input = { confirmationId: pair.confirmationId, key: randomUUID(), context: pair.oldContext };
    const complete = () => fixture.asRuntime((client) => completeLinkConfirmation(client, ports, input));
    const [first, second] = await Promise.all([complete(), complete()]);
    expect(first.bindingId).toBe(second.bindingId);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    expect(await bindings([pair.newState.endpointId])).toHaveLength(2);
    const count = await fixture.migrator.query(`SELECT
      (SELECT count(*)::int FROM foundation.identity_continuations WHERE continuation_binding_id=$1) AS decisions,
      (SELECT count(*)::int FROM foundation.identity_command_results
        WHERE result_id=$2 AND operation='COMPLETE_CONFIRMATION') AS commands,
      (SELECT count(*)::int FROM foundation.number_action_proof_uses WHERE confirmation_id=$2) AS proofs`,
    [first.bindingId, pair.confirmationId]);
    expect(count.rows).toEqual([{ decisions: 1, commands: 1, proofs: 2 }]);
    await expect(fixture.asRuntime((client) => completeLinkConfirmation(client, ports, { ...input, key: randomUUID() })))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    await fixture.basis((client) => client.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED',revoke_reason='ADMIN' WHERE id=$1`, [first.bindingId]));
    await expect(complete()).rejects.toMatchObject({ code: 'BINDING_REVOKED' });
  });

  it('rejects issuance outside the original six-calendar-month window', async () => {
    const pair = await isolatedPair(7);
    const { pairHandle } = await prepare(pair);
    await expect(fixture.asRuntime((client) => issueLinkConfirmation(client, ports, {
      pairHandle, context: pair.oldContext, key: randomUUID(),
    }))).rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    const stored = await fixture.migrator.query(`SELECT id FROM foundation.channel_link_confirmations
      WHERE new_endpoint_id=$1`, [pair.newState.endpointId]);
    expect(stored.rows).toEqual([]);
    expect(await bindings([pair.newState.endpointId])).toEqual([expect.objectContaining({ id: pair.newState.bindingId,
      identity_id: pair.newState.result.identityId, state: 'ACTIVE' })]);
  });

  it('Б3.1 permits issuance one microsecond before the six-month boundary and rejects issuance and completion at equality', async () => {
    const pair = await isolatedPair(7);
    const { rows: [window] } = await fixture.migrator.query<{ edge: string; before: string }>(`
      SELECT to_char(edge AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS edge,
        to_char((edge-interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS before
      FROM (SELECT foundation.p07_add_calendar_months(first_seen_at,6) AS edge
        FROM foundation.channel_endpoints WHERE id=$1) bounds`, [pair.newState.endpointId]);
    if (!window) { throw new Error('Missing Б3.1 window'); }
    // Override the application query's clock in these runtime transactions. The guard's
    // explicit search_path and the persisted first_seen_at keep their normal semantics.
    await fixture.migrator.query(`CREATE SCHEMA p07_test_clock;
      CREATE FUNCTION p07_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
        AS $$ SELECT current_setting('p07.test_clock')::timestamptz $$;
      GRANT USAGE ON SCHEMA p07_test_clock TO fixlevelup_runtime`);
    const at = <T>(time: string, run: (client: PoolClient) => Promise<T>) => fixture.asRuntime(async (client) => {
      await client.query(`SELECT set_config('p07.test_clock',$1,true),
        set_config('search_path','p07_test_clock,pg_catalog',true)`, [time]);
      return run(client);
    });
    const initial = await claim(pair.newContext, pair.raw);
    const { pairHandle } = await at(window.before, (client) => prepareLinkHandoff(client, ports, initial));
    const input = { context: pair.oldContext, pairHandle, key: randomUUID() };
    await expect(at(window.edge, (client) => issueLinkConfirmation(client, ports, input)))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    const issued = await at(window.before, (client) => issueLinkConfirmation(client, ports, input));
    expect(issued).toMatchObject({ windowEnd: window.edge, expiresAt: window.edge });
    const { rows: [stamps] } = await fixture.migrator.query<{ exact: boolean }>(
      'SELECT issued_at=$2::timestamptz AND expires_at=$3::timestamptz AS exact FROM foundation.channel_link_confirmations WHERE id=$1',
      [issued.confirmationId, window.before, window.edge]);
    expect(stamps?.exact).toBe(true);
    for (const context of [pair.newContext, pair.oldContext]) {
      const { proof } = await claim(context, pair.raw);
      await at(window.before, (client) => presentLinkProof(client, ports, { confirmationId: issued.confirmationId,
        claim: { context, proof: { ...proof, issuedAt: window.before, admission: { fresh: true,
          receivedAt: window.before, validUntil: new Date(Date.parse(window.before) + 60_000).toISOString() } } } }));
    }
    await expect(at(window.edge, (client) => completeLinkConfirmation(client, ports, {
      confirmationId: issued.confirmationId, context: pair.oldContext, key: randomUUID(),
    }))).rejects.toBeInstanceOf(LinkConfirmationTerminalFailure);
  });

  it('Б3.1 completion waits for a concurrent Б4 reissue and cannot restore access', async () => {
    const pair = await request();
    await presentBoth(pair);
    const newOwner = context(newConnection);
    const endpointId = await fixture.basis((client) => createEndpoint(client, newConnection, newOwner.subject));
    const requestId = await createRequestWithEvent(fixture);
    const newOwnerClaim = await claim(newOwner, pair.raw);
    const { digest, keyId } = numberDigest(ports.ring, newOwner.environment, pair.raw);
    const verdict: ReissueVerdict = { cityId: fixture.cityId, staffId: fixture.staffId, endpointId, requestId,
      evidenceRef: randomUUID(), oldNumberId: pair.oldState.numberId, numberDigest: digest, digestKeyId: keyId };
    let releaseCommit = () => {};
    const mayCommit = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let reissueHasWritten: (pid: number) => void = () => {};
    const reissuePid = new Promise<number>((resolve) => { reissueHasWritten = resolve; });
    const reissue = fixture.asRuntime(async (client) => {
      const result = await recordReissue(client, { ...ports, reissueEvidence: {
        permitsCity: (_client, staffId, cityId) => Promise.resolve(staffId === verdict.staffId && cityId === verdict.cityId),
        verify: () => Promise.resolve(verdict),
      } }, { requestId, evidenceRef: verdict.evidenceRef, staffId: verdict.staffId, key: randomUUID(), newOwnerClaim });
      const { rows: [backend] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      if (!backend) { throw new Error('Missing Б4 connection'); }
      reissueHasWritten(backend.pid);
      await mayCommit;
      return result;
    });
    let complete: ReturnType<ReturnType<typeof linkCommands>['complete']> | undefined;
    try {
      const blocker = await Promise.race([reissuePid, reissue.then(() => { throw new Error('Unexpected early Б4 commit'); })]);
      let completionPid: number | undefined;
      const commands = linkCommands({ connect: async () => {
        const client = await fixture.runtime.connect();
        try {
          const { rows: [backend] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          if (!backend) { throw new Error('Missing Б3.1 connection'); }
          completionPid = backend.pid;
          return client;
        } catch (error) {
          client.release(true);
          throw error;
        }
      } }, { ...ports, staffCapability: { permits: () => Promise.resolve(false) } });
      complete = commands.complete({ actor: actorOf(pair.oldContext), confirmationId: pair.confirmationId, key: randomUUID() });
      const refusal = expect(complete).rejects.toMatchObject({ code: 'BINDING_REVOKED' });
      void refusal.catch(() => undefined);
      await vi.waitFor(async () => {
        const { rows: [wait] } = await fixture.migrator.query<{ blocked: boolean }>(
          'SELECT $1::integer=ANY(pg_blocking_pids($2::integer)) AS blocked', [blocker, completionPid]);
        expect(wait?.blocked).toBe(true);
      }, { timeout: 2_000 });
      releaseCommit();
      const result = await reissue;
      await refusal;
      expect(await fixture.asRuntime((client) => activeBindingOf(client, endpointId)))
        .toMatchObject({ identityId: result.newIdentityId });
    } finally {
      releaseCommit();
      await Promise.allSettled([reissue, complete]);
    }

    expect(await confirmation(pair.confirmationId)).toMatchObject({
      state: 'REVOKED', result_binding_id: null, consumed_at: null, old_proof_id: null, new_proof_id: null,
    });
    const sourceBindings = await bindings([pair.oldState.endpointId, pair.newState.endpointId]);
    expect(sourceBindings).toHaveLength(2);
    expect(sourceBindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: pair.oldState.bindingId, state: 'REVOKED', revoke_reason: 'NUMBER_REISSUED' }),
      expect.objectContaining({ id: pair.newState.bindingId, state: 'REVOKED', revoke_reason: 'NUMBER_REISSUED' }),
    ]));
    const { rows } = await fixture.migrator.query(`SELECT
      (SELECT count(*)::int FROM foundation.identity_continuations WHERE endpoint_id=$1 AND rule='B31') AS decisions,
      (SELECT count(*)::int FROM foundation.number_action_proof_uses WHERE confirmation_id=$2) AS proofs,
      (SELECT count(*)::int FROM foundation.identity_command_results
        WHERE result_id=$2 AND operation='COMPLETE_CONFIRMATION') AS completions`,
    [pair.newState.endpointId, pair.confirmationId]);
    expect(rows).toEqual([{ decisions: 0, proofs: 0, completions: 0 }]);
  });

  it.each(['oldState', 'newState'] as const)('rejects revocation of %s, with a commit-only terminal marker', async (side) => {
    const pair = await request();
    await presentBoth(pair);
    await fixture.basis((client) => client.query(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED',revoke_reason='ADMIN' WHERE id=$1`, [pair[side].bindingId]));
    const endpointIds = [pair.oldState.endpointId, pair.newState.endpointId];
    const before = await bindings(endpointIds);
    const complete = { confirmationId: pair.confirmationId, context: pair.oldContext, key: randomUUID() };
    await expect(fixture.asRuntime((client) => completeLinkConfirmation(client, ports, complete)))
      .rejects.toBeInstanceOf(LinkConfirmationTerminalFailure);
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'ISSUED', result_binding_id: null });
    expect(await bindings(endpointIds)).toEqual(before);
    // The PRODUCTION boundary owns the transaction: the CLOSED executor commits exactly the
    // terminal transition and then rethrows. The marker must escape the executor, so the
    // assertion is on `.rejects` — a catch inside the command would prove nothing.
    const commands = linkCommands(fixture.runtime, { ...ports,
      staffCapability: { permits: () => Promise.resolve(false) } });
    await expect(commands.complete({ actor: actorOf(pair.oldContext), confirmationId: pair.confirmationId,
      key: complete.key })).rejects.toMatchObject({ code: 'BINDING_REVOKED' });
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'REVOKED', result_binding_id: null });
    await expect(fixture.asRuntime((client) => completeLinkConfirmation(client, ports, complete)))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    expect(await bindings(endpointIds)).toEqual(before);
  });

  it('rejects a foreign digest, account and a proof admitted before issuance', async () => {
    const pair = await request();
    await expect(present(pair.confirmationId, await claim(pair.newContext, '+79111111111')))
      .rejects.toMatchObject({ code: 'CHANNEL_PROOF_REQUIRED' });
    await expect(present(pair.confirmationId, await claim(context(oldConnection), pair.raw)))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    const proof = await claim(pair.newContext, pair.raw);
    const earlier = new Date(Date.parse(proof.proof.issuedAt) - 60_000).toISOString();
    await expect(present(pair.confirmationId, { ...proof, proof: { ...proof.proof, issuedAt: earlier } }))
      .rejects.toMatchObject({ code: 'CHANNEL_PROOF_STALE' });
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'ISSUED', result_binding_id: null });
    const presentations = await fixture.migrator.query(`SELECT proof_id
      FROM foundation.channel_link_proof_presentations WHERE confirmation_id=$1`, [pair.confirmationId]);
    expect(presentations.rows).toEqual([]);
  });

  it('lets only the new account cancel, replays cancellation, and never reissues the cancelled handle', async () => {
    const pair = await request();
    const input = { confirmationId: pair.confirmationId, key: randomUUID(), context: pair.newContext };
    await expect(fixture.asRuntime((client) => cancelLinkConfirmation(client, ports, { ...input, context: pair.oldContext })))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'ISSUED' });
    expect(await fixture.asRuntime((client) => cancelLinkConfirmation(client, ports, input))).toEqual({ replayed: false });
    expect(await fixture.asRuntime((client) => cancelLinkConfirmation(client, ports, input))).toEqual({ replayed: true });
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'REVOKED' });
    await expect(fixture.asRuntime((client) => issueLinkConfirmation(client, ports, { ...pair.issueInput, key: randomUUID() })))
      .rejects.toMatchObject({ code: 'HISTORY_NOT_AVAILABLE' });
    const { pairHandle } = await prepare(pair);
    const replacement = await fixture.asRuntime((client) => issueLinkConfirmation(client, ports,
      { ...pair.issueInput, pairHandle, key: randomUUID() }));
    expect(replacement.confirmationId).not.toBe(pair.confirmationId);
    expect(replacement.windowEnd).toBe(pair.windowEnd);
  });

  it('does not spend a proof already used by another number action and rolls back the other proof use', async () => {
    const pair = await request();
    const other = await request();
    await presentBoth(pair);
    const { rows: [proof] } = await fixture.migrator.query<{ proof_id: string }>(`SELECT proof_id
      FROM foundation.channel_link_proof_presentations WHERE confirmation_id=$1 AND endpoint_id=$2`,
    [pair.confirmationId, pair.newState.endpointId]);
    // Model the competing use directly: both link and number-change consumers share this PK.
    await fixture.asRuntime((client) => client.query(`INSERT INTO foundation.number_action_proof_uses
      (proof_id,confirmation_id) VALUES ($1,$2)`, [proof?.proof_id, other.confirmationId]));
    await expect(fixture.asRuntime((client) => client.query(`INSERT INTO foundation.number_action_proof_uses
      (proof_id,confirmation_id) VALUES ($1,$2)`, [proof?.proof_id, pair.confirmationId])))
      .rejects.toMatchObject({ code: '23505', constraint: 'number_action_proof_uses_pkey' });
    const endpointIds = [pair.newState.endpointId, pair.oldState.endpointId];
    const before = await bindings(endpointIds);
    await expect(fixture.asRuntime((client) => completeLinkConfirmation(client, ports, {
      confirmationId: pair.confirmationId, context: pair.oldContext, key: randomUUID(),
    }))).rejects.toMatchObject({ code: 'CHANNEL_PROOF_REQUIRED' });
    expect(await bindings(endpointIds)).toEqual(before);
    expect(await confirmation(pair.confirmationId)).toMatchObject({ state: 'ISSUED', result_binding_id: null });
    const stored = await fixture.migrator.query(`SELECT proof_id
      FROM foundation.number_action_proof_uses WHERE confirmation_id=$1`, [pair.confirmationId]);
    expect(stored.rows).toEqual([]);
  });
});
