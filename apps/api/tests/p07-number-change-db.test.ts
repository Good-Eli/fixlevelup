import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import {
  bindEndpoint, createChannelConsent, createChannelRequest, createConnection, createEndpoint, createIdentity,
  p07DatabaseIntegration, startP07Database,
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

  /** The one ACTIVE `REQUEST_PROCESSING` consent of the account (schema: one per endpoint). */
  async function channelConsent(account: Account): Promise<string> {
    return await fixture.basis(async (client) => {
      const { rows: [existing] } = await client.query<{ id: string }>(`
        SELECT id FROM foundation.consent_records WHERE channel_endpoint_id=$1 AND purpose='REQUEST_PROCESSING'`,
      [account.endpointId]);
      if (existing) { return existing.id; }
      return await createChannelConsent(client, fixture, { endpointId: account.endpointId });
    });
  }

  async function writeRequest(account: Account): Promise<{ id: string; publicNumber: string }> {
    // An origin is admitted only inside one of the three reviewed chains, so the request
    // comes from the fixture's complete C `CreateRepair` aggregate instead of a bare row
    // plus an origin. The helper reuses the ownership period the account already holds.
    const id = await createChannelRequest(fixture, { connectionId: account.connection.id,
      endpointId: account.endpointId, identityId: account.identityId, bindingId: account.bindingId,
      proofId: randomUUID(), consentId: await channelConsent(account),
      numberDigest: digestOf(account.raw).digest, provider: account.connection.provider });
    const { rows: [row] } = await fixture.migrator.query<{ public_number: string }>(`
      SELECT public_number::text FROM foundation.requests WHERE id=$1`, [id]);
    if (!row) { throw new Error('Missing request'); }
    return { id, publicNumber: row.public_number };
  }

  /**
   * The same aggregate for an ISOLATED history.
   *
   * The origin guard admits exactly three reviewed chains, and the effect guard admits a
   * `C`/`CreateRepair` either through an ownership period of the origin identity or through
   * the `ISOLATED` decision that created it. An isolated history owns no number, so the
   * fixture's `createChannelRequest` — which always opens a period — cannot be used here;
   * this builder writes the same chain and names the isolation decision instead.
   */
  async function writeIsolatedRequest(account: Account): Promise<{ id: string; publicNumber: string }> {
    const requestId = randomUUID();
    const customerId = randomUUID();
    const eventId = randomUUID();
    const correlationId = randomUUID();
    const auditId = randomUUID();
    const outboxId = randomUUID();
    const categoryId = randomUUID();
    const categoryVersionId = randomUUID();
    const sourceEntryId = randomUUID();
    const sourceVersionId = randomUUID();
    const contactRevisionId = randomUUID();
    const preferenceRevisionId = randomUUID();
    const addressRevisionId = randomUUID();
    const applianceRevisionId = randomUUID();
    const proofId = randomUUID();
    const details = JSON.stringify({ requestId, status: 'NEW', version: 1 });
    const consentId = await channelConsent(account);
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.catalog_directory_entries (id,kind,code)
        VALUES ($1,'CATEGORY',$2)`, [categoryId, `p07-isolated-category-${categoryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.catalog_directory_versions (id,entry_id,version,title,reviewed_by)
        VALUES ($1,$2,1,'Синтетическая категория',$3)`, [categoryVersionId, categoryId, fixture.staffId]);
      await client.query('UPDATE foundation.catalog_directory_entries SET current_version_id=$2 WHERE id=$1',
        [categoryId, categoryVersionId]);
      await client.query(`INSERT INTO foundation.reference_entries (id,type,scope,city_id,code)
        VALUES ($1,'REQUEST_SOURCE','COMPANY',NULL,$2)`, [sourceEntryId, `CHANNEL_${sourceEntryId.slice(0, 8)}`]);
      await client.query(`INSERT INTO foundation.reference_entry_versions
          (id,entry_id,type,city_id,version,label,valid_from,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_SOURCE',NULL,1,'Синтетический канал',clock_timestamp(),'system:p07-isolated',NULL)`,
      [sourceVersionId, sourceEntryId]);
      await client.query('UPDATE foundation.reference_entries SET current_version_id=$2 WHERE id=$1',
        [sourceEntryId, sourceVersionId]);
      await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
      await client.query(`INSERT INTO foundation.requests
          (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status,
            current_contact_revision_id,current_address_revision_id,current_appliance_revision_id,
            current_preference_revision_id)
        VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW',$6,$7,$8,$9)`,
      [requestId, customerId, fixture.cityId, fixture.cityVersionId, fixture.policyId,
        contactRevisionId, addressRevisionId, applianceRevisionId, preferenceRevisionId]);
      for (const [id, kind] of [[contactRevisionId, 'CONTACT'], [addressRevisionId, 'ADDRESS'],
        [applianceRevisionId, 'DETAILS']] as const) {
        await client.query(`INSERT INTO foundation.request_payload_cells
            (id,request_id,kind,revision,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context)
          VALUES ($1,$2,$3,1,'payload-2026-01',$4,$5,$6,$7,$8)`,
        [id, requestId, kind, Buffer.alloc(0), randomBytes(12), randomBytes(32), randomBytes(16),
          'p05/payload/v1/synthetic']);
      }
      await client.query(`INSERT INTO foundation.request_contact_revisions
          (id,request_id,revision,mode,payload_cell_id) VALUES ($1,$2,1,'MESSENGER',$1)`,
      [contactRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_address_revisions
          (id,request_id,revision,payload_cell_id) VALUES ($1,$2,1,$1)`, [addressRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_appliance_revisions
          (id,request_id,revision,category_id,category_version_id,payload_cell_id)
        VALUES ($1,$2,1,$3,$4,$1)`, [applianceRevisionId, requestId, categoryId, categoryVersionId]);
      await client.query(`INSERT INTO foundation.request_preference_revisions
          (id,request_id,revision,preferred_windows,contact_mode) VALUES ($1,$2,1,'[]'::jsonb,'MESSENGER')`,
      [preferenceRevisionId, requestId]);
      await client.query(`INSERT INTO foundation.request_intake_provenance
          (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
      [requestId, sourceEntryId, sourceVersionId]);
      await client.query(`INSERT INTO foundation.request_events
          (id,request_id,command,principal,operation,idempotency_key,actor_type,actor_channel_endpoint_id,
            resulting_version,correlation_id,details)
        VALUES ($1,$2,'CreateRepair',$3,'CreateRepair',$4,'C',$5,1,$6,$7::jsonb)`,
      [eventId, requestId, `C:${account.endpointId}`, randomUUID(), account.endpointId, correlationId, details]);
      await client.query(`INSERT INTO foundation.audit_logs(id,operation,correlation_id,details)
        VALUES ($1,'CreateRepair',$2,$3::jsonb)`, [auditId, correlationId, details]);
      await client.query(`INSERT INTO foundation.outbox_events(id,event_id,event_type,payload)
        VALUES ($1,$2,'REQUEST_EFFECT_RECORDED',$3::jsonb)`,
      [outboxId, eventId, JSON.stringify({ requestId, version: 1 })]);
      await client.query(`INSERT INTO foundation.request_command_receipts
          (event_id,request_id,version,correlation_id,command,key_id,fingerprint,resulting_status,audit_id,outbox_id)
        VALUES ($1,$2,1,$3,'CreateRepair','hmac-2026-01',$4,'NEW',$5,$6)`,
      [eventId, requestId, correlationId, randomBytes(32), auditId, outboxId]);
      await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,
            valid_until,state)
        VALUES ($1,$2,$3,'TG_CONTACT_REQUEST',$4,$5,'TG_USER_ID_MATCH',clock_timestamp()-interval '60 seconds',
          clock_timestamp()-interval '30 seconds',clock_timestamp()+interval '10 minutes','FRESH')`,
      [proofId, account.connection.id, account.endpointId, digestOf(account.raw).digest,
        randomBytes(32).toString('hex')]);
      // A proof is born FRESH and only a transition may consume it.
      await client.query(`UPDATE foundation.channel_proofs
        SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`, [proofId, requestId]);
      await client.query(`INSERT INTO foundation.request_channel_origins
          (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [requestId, account.connection.provider, account.connection.id, account.endpointId, account.identityId,
        proofId, consentId, account.bindingId]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
    });
    const { rows: [row] } = await fixture.migrator.query<{ public_number: string }>(`
      SELECT public_number::text FROM foundation.requests WHERE id=$1`, [requestId]);
    if (!row) { throw new Error('Missing request'); }
    return { id: requestId, publicNumber: row.public_number };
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

  /** A `GIVEN` that names an EXPLICIT document version, so a stale text can be presented. */
  async function changeConsentOf(account: Account, expectedBindingVersion: number, versionId: string) {
    const input = { action: 'GIVEN' as const, claim: claim(account.context, account.raw, await dbIssuedAt()),
      expectedBindingVersion, documentVersionId: versionId, evidenceRef: randomUUID(), key: randomUUID() };
    return await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, input));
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
    const request = await writeIsolatedRequest(account);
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

  /**
   * The rows a refused Г3 must leave untouched: the identity's periods, the endpoint's
   * bindings and number changes, and the command journal of this actor. A refusal that
   * wrote any of them would be a partial replacement, not a refusal.
   */
  async function replacementFootprint(account: Account): Promise<{
    readonly periods: string; readonly bindings: string; readonly changes: string; readonly commands: string;
  }> {
    const { rows: [row] } = await fixture.migrator.query<{ periods: string; bindings: string;
      changes: string; commands: string }>(`
      SELECT (SELECT count(*)::text FROM foundation.phone_identity_numbers WHERE identity_id=$1) AS periods,
             (SELECT count(*)::text FROM foundation.endpoint_bindings WHERE endpoint_id=$2) AS bindings,
             (SELECT count(*)::text FROM foundation.identity_number_changes WHERE endpoint_id=$2) AS changes,
             (SELECT count(*)::text FROM foundation.identity_command_results WHERE actor_scope=$3) AS commands`,
      [account.identityId, account.endpointId,
        channelActorScope(account.context.connectionId, account.context.subject)]);
    if (!row) { throw new Error('Missing replacement footprint'); }
    return row;
  }

  it('refuses Г3 on a MAX endpoint without writing anything (MAX-02)', async () => {
    const account = await owner(max);
    const before = await replacementFootprint(account);
    // `MAX` cannot change the phone of an existing account (§4.3 MAX-02): the command is
    // refused as a DOMAIN rule, with the neutral conflict code the resolver uses.
    await expect(replace(await replacement(account, rawNumber())))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    // ...and the refusal is total: no period closed/opened, no successor binding, no
    // number-change row and no journal entry.
    expect(await replacementFootprint(account)).toEqual(before);
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([]);
  });

  it('follows consent successors of a D25 edge and restores visibility only after a new GIVEN', async () => {
    const prior = await owner();
    const context = contextOf(max);
    const start = claim(context, prior.raw, await dbIssuedAt());
    const isolated = await fixture.asRuntime((client) => decideContinuation(client, ports, { claim: start }));
    expect(isolated.result.outcome).toBe('ISOLATED');
    const newcomer = { context, connection: max, endpointId: isolated.endpointId, bindingId: isolated.bindingId,
      identityId: isolated.result.identityId, raw: prior.raw };
    // The newcomer is an ISOLATED history: it holds no period for this number, so the
    // chain of its request names the isolation decision rather than an ownership period.
    const local = await writeIsolatedRequest(newcomer);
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
    /*
     * MAX-02 (§4.3): Г3 is forbidden on a MAX endpoint, and the refusal is asserted HERE —
     * in the middle of the live D25 chain — so it is proven not to disturb a linked
     * history: the same footprint (periods, bindings, changes, journal) must survive.
     */
    const footprint = await replacementFootprint(newcomer);
    await expect(replace(await replacement(newcomer, rawNumber(), 2)))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    expect(await replacementFootprint(newcomer)).toEqual(footprint);
    const given = await give(newcomer, 2);
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given));
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber, local.publicNumber]);
    const cursor = (await read(prior, 1)).nextCursor;
    expect(cursor).not.toBeNull();
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, { action: 'REVOKED',
      context, expectedBindingVersion: 3, evidenceRef: randomUUID(), key: randomUUID() }));
    expect((await read(newcomer)).items.map((item) => item.publicNumber)).toEqual([local.publicNumber]);
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber]);
    // The prior endpoint's own binding has not changed; only the effective D25 edge has.
    await expect(read(prior, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    const changeConsent = (input: Awaited<ReturnType<typeof give>>) =>
      fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, input));
    await expect(changeConsent(given)).rejects.toMatchObject({ code: 'BINDING_REVOKED' });
    expect((await read(prior)).items.map((item) => item.publicNumber)).toEqual([root.publicNumber]);

    const newGiven = await give(newcomer, 4);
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
      { action: 'REVOKED', binding_version: 4 },
      { action: 'GIVEN', binding_version: 5 },
    ]);
  });

  it('disables stale consent without a binding rewrite and never carries it through Г3', async () => {
    const account = await owner(max);
    const foreign = await bind(tg, account.identityId, account.raw);
    const own = await writeRequest(account);
    await writeRequest(foreign);
    const staleVersionId = documentVersionId;
    const given = await give(account);
    await fixture.asRuntime((client) => changeCrossChannelConsent(client, ports, given));
    const cursor = (await read(account, 1)).nextCursor;
    expect(cursor).not.toBeNull();
    documentVersionId = await publishVersion(2);
    // The stale text stops authorising the cross-channel read immediately, while the
    // binding row itself is NOT rewritten: the consent is merely no longer live.
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
    await expect(read(account, 1, cursor)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    // MAX-02: Г3 is refused on the MAX endpoint and leaves the binding as it was.
    const { rows: [maxBinding] } = await fixture.migrator.query<{ id: string; binding_version: number;
      cross_channel_mode: string; cross_channel_basis: string | null;
      cross_channel_consent_id: string | null }>(`
      SELECT id,binding_version,cross_channel_mode,cross_channel_basis,cross_channel_consent_id
        FROM foundation.endpoint_bindings WHERE endpoint_id=$1 AND state='ACTIVE'`, [account.endpointId]);
    const maxFootprint = await replacementFootprint(account);
    await expect(replace(await replacement(account, rawNumber(), 2)))
      .rejects.toMatchObject({ code: 'IDENTITY_CONFLICT' });
    expect(await replacementFootprint(account)).toEqual(maxFootprint);
    // The stale text cannot be re-affirmed either: a `GIVEN` naming the OLD document
    // version is `CONSENT_REQUIRED`, so no path turns it back into a live grant.
    await expect(changeConsentOf(account, 2, staleVersionId))
      .rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
    // Г3 of the SAME identity on its TG endpoint is lawful, and it proves that the MAX
    // consent is not inherited by another endpoint's replacement: the TG successor is
    // platform-unrestricted and the MAX row keeps exactly its own (stale) consent.
    const changed = await replace(await replacement(foreign, rawNumber(), 1));
    expect(changed.bindingVersion).toBe(2);
    const { rows: [tgBinding] } = await fixture.migrator.query<{ cross_channel_mode: string;
      cross_channel_basis: string | null; cross_channel_consent_id: string | null }>(`
      SELECT cross_channel_mode,cross_channel_basis,cross_channel_consent_id
        FROM foundation.endpoint_bindings WHERE id=$1`, [changed.bindingId]);
    expect(tgBinding).toEqual({ cross_channel_mode: 'ALLOWED',
      cross_channel_basis: 'PLATFORM_UNRESTRICTED', cross_channel_consent_id: null });
    const { rows: [maxAfter] } = await fixture.migrator.query<{ id: string; binding_version: number;
      cross_channel_mode: string; cross_channel_basis: string | null;
      cross_channel_consent_id: string | null }>(`
      SELECT id,binding_version,cross_channel_mode,cross_channel_basis,cross_channel_consent_id
        FROM foundation.endpoint_bindings WHERE endpoint_id=$1 AND state='ACTIVE'`, [account.endpointId]);
    expect(maxAfter).toEqual(maxBinding);
    expect(maxAfter?.cross_channel_mode).toBe('ALLOWED');
    expect(maxAfter?.cross_channel_consent_id).not.toBeNull();
    expect((await read(account)).items.map((item) => item.publicNumber)).toEqual([own.publicNumber]);
  });
});
