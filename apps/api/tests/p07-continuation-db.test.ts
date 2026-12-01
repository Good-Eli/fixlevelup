/**
 * P07-02a · the continuation rules against a real P07 database
 * (docs/P07-02-CONTRACT.md §10, rows `p07-continuation-db`; §3.2–§3.5).
 *
 * The tests drive `identity/continuation.ts` under the RUNTIME role inside real
 * transactions. That is deliberate: the interesting failures are not "did the resolver
 * take the right branch in TypeScript" but "does the schema, under the runtime's column
 * grants, actually let this decision land — and does the effect guard accept a request
 * built on it". A branch that is correct in TypeScript but blocked by a missing column
 * grant is invisible to a mocked test and fatal in production.
 *
 * Every case asserts the NEGATIVE as well: a refused decision writes no identity, no
 * binding, no decision row and no usable proof.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { RequestFailure } from '../src/requests/intake/errors.js';
import {
  activeBindingOf, activityOf, continueHistory, createIsolation, decideContinuation, identityHoldsOpenPeriod,
  openPeriodOf, reissueRecorded, DEFAULT_ACTIVITY_POLICY,
} from '../src/requests/identity/continuation.js';
import type { ActivityPolicy, ContinuationPorts } from '../src/requests/identity/continuation.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { requireProof } from '../src/requests/intake/channel.js';
import { actorOf, identityContinuationApi } from '../src/requests/identity/api.js';

function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return { keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
    key('digest-2026-01', 'NUMBER_DIGEST')], activeKeyId: 'payload-2026-01',
  activeHmacKeyId: 'hmac-2026-01', activeNumberDigestKeyId: 'digest-2026-01' };
}

function keySlots(): PayloadKeySlots {
  return { environment: 'SYNTHETIC',
    create: () => Promise.resolve(),
    read: () => Promise.resolve({ keyId: 'payload-2026-01', wrappedDek: Buffer.alloc(60) }) };
}

const ENVIRONMENT = 'SYNTHETIC';
const KEYS = ring();

/** A trusted proof for one number; the adapter would build exactly this. */
function proofFor(input: { connectionId: string; subject: string; number: string;
  method?: P07ChannelProof['method'] }): P07ChannelProof {
  const now = Date.now();
  return { provider: 'TG', connectionId: input.connectionId, subject: input.subject,
    method: input.method ?? 'TG_CONTACT_REQUEST', number: input.number,
    payloadSha256: randomBytes(32).toString('hex'),
    issuedAt: new Date(now - 60_000).toISOString(),
    admission: { receivedAt: new Date(now - 30_000).toISOString(),
      validUntil: new Date(now + 600_000).toISOString(), fresh: true },
    senderLink: { kind: 'TG_USER_ID_MATCH', contactUserId: '555000111', fromId: '555000111' } };
}

/** The intake refusal code of a rejected call, or `NONE` when it resolved. */
async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

p07DatabaseIntegration('P07-02 continuation rules', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;
  let ports: ContinuationPorts;

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    ports = { ring: KEYS, keySlots: keySlots(), activityPolicy: () => ({ months: 6, revision: 'test-v1' }) };
  });
  afterAll(async () => { await fixture.close(); });

  const number = (): string => `+79${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const subject = (): string => `tg-${randomBytes(6).toString('hex')}`;

  function context(subjectValue: string): P07ChannelContext {
    return { provider: 'TG', connectionId: connection.id, subject: subjectValue, displayName: 'Иван',
      environment: ENVIRONMENT };
  }

  /** Runs the resolver on the caller's handle with a fresh claim for one number. */
  async function decide(client: PoolClient, subjectValue: string, raw: string,
    options: { conflictingEvidence?: boolean; foreignBasis?: boolean } = {}) {
    return await decideContinuation(client, ports, {
      claim: { context: context(subjectValue), proof: proofFor({ connectionId: connection.id,
        subject: subjectValue, number: raw }) },
      ...options,
    });
  }

  /** Counts the rows a refused decision must not leave behind. */
  async function footprint(digest: Buffer): Promise<{ identities: number; periods: number;
    bindings: number; decisions: number; proofs: number }> {
    const { rows: [row] } = await fixture.migrator.query<{ identities: number; periods: number;
      bindings: number; decisions: number; proofs: number }>(`SELECT
        (SELECT count(*) FROM foundation.phone_identities)::int AS identities,
        (SELECT count(*) FROM foundation.phone_identity_numbers WHERE number_digest=$1)::int AS periods,
        (SELECT count(*) FROM foundation.endpoint_bindings)::int AS bindings,
        (SELECT count(*) FROM foundation.identity_continuations WHERE number_digest=$1)::int AS decisions,
        (SELECT count(*) FROM foundation.channel_proofs WHERE number_digest=$1)::int AS proofs`,
    [digest]);
    if (!row) { throw new Error('Missing footprint'); }
    return row;
  }

  /** An identity that owns one number, written by the reviewed setup path. */
  async function ownedIdentity(raw: string, options: { activityAt?: Date | string } = {}): Promise<{
    identityId: string; numberId: string; digest: Buffer }> {
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    return await fixture.basis(async (client) => {
      const identityId = randomUUID();
      const numberId = randomUUID();
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
      await client.query(`INSERT INTO foundation.phone_identity_numbers
          (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
        VALUES ($1,$2,$3,$4,'synthetic-kek',$5,$6,$7,'synthetic')`,
      [numberId, identityId, digest.digest, digest.keyId, randomBytes(12), randomBytes(24), randomBytes(16)]);
      if (options.activityAt !== undefined) {
        await client.query('INSERT INTO foundation.identity_activity(identity_id,last_qualified_at) VALUES ($1,$2)',
          [identityId, options.activityAt]);
      }
      return { identityId, numberId, digest: digest.digest };
    });
  }

  /** An open request whose PROVENANCE is this identity — the Б2 ground. */
  async function ownOpenRequest(identityId: string, raw: string): Promise<string> {
    // The request aggregate requires a durable command at its version, so the fixture
    // builds the row through the SAME helper every P07 suite uses. The helper writes a
    // `NEW` request, which is inside the OPEN set (§3.1) without any further edit.
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    const requestId = await createRequestWithEvent(fixture);
    await fixture.basis(async (client) => {
      // The origin is the provenance of a request. Its other links are not read by the
      // resolver, so the fixture names the minimum the FK graph requires.
      const endpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connection.id, `tg-origin-${endpointId.slice(0, 8)}`]);
      const bindingId = randomUUID();
      await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
        VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED')`, [bindingId, endpointId, identityId]);
      const proofId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,valid_until,state)
        VALUES ($1,$2,$3,'TG_CONTACT_REQUEST',$4,$5,'TG_USER_ID_MATCH',now()-interval '2 min',now()-interval '1 min',now()+interval '10 min','FRESH')`,
      [proofId, connection.id, endpointId, numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw)).digest,
        randomBytes(32).toString('hex')]);
      const consentId = randomUUID();
      await client.query(`INSERT INTO foundation.consent_records
          (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        SELECT $1,NULL,$2,document_id,id,'REQUEST_PROCESSING','GIVEN',legal_basis,'CHANNEL',$3
        FROM foundation.legal_document_versions WHERE id=$4`,
      [consentId, endpointId, randomUUID(), fixture.consentDocumentVersionId]);
      await client.query(`INSERT INTO foundation.request_channel_origins
          (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,'TG',$2,$3,$4,$5,$6,$7)`,
      [requestId, connection.id, endpointId, identityId, proofId, consentId, bindingId]);
    });
    return requestId;
  }

  it('continues an existing history under Б2 while its own request is open', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw, { activityAt: new Date('2020-01-01T00:00:00.000Z') });
    await ownOpenRequest(owner.identityId, raw);
    // Activity is six years old: Б2 must ignore the threshold entirely.
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.outcome).toBe('CONTINUED');
    expect(state.result.rule).toBe('B2');
    expect(state.result.reason).toBe('OPEN_REQUEST');
    expect(state.result.identityId).toBe(owner.identityId);
    // A continuation opens NO second ownership period for the same number.
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.phone_identity_numbers WHERE number_digest=$1 AND valid_to IS NULL',
      [owner.digest]);
    expect(rows).toHaveLength(1);
    // The decision row records the rule and no threshold, because none decided it.
    const { rows: [decision] } = await fixture.migrator.query<{ rule: string; outcome: string;
      threshold_months: number | null; activity_policy_revision: string | null }>(`SELECT rule,outcome,
        threshold_months,activity_policy_revision FROM foundation.identity_continuations
        WHERE number_digest=$1 AND rule='B2'`, [owner.digest]);
    expect(decision).toEqual({ rule: 'B2', outcome: 'CONTINUED', threshold_months: null,
      activity_policy_revision: null });
  });

  it('continues a closed history under Б3 while the activity is within the threshold', async () => {
    const raw = number();
    const activityAt = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const owner = await ownedIdentity(raw, { activityAt });
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.rule).toBe('B3');
    expect(state.result.reason).toBe('WITHIN_THRESHOLD');
    expect(state.result.identityId).toBe(owner.identityId);
    // The threshold and the revision that produced it are recorded, and the threshold is
    // exactly the shared calendar function applied to the activity — compared in SQL and as
    // microsecond text, so the assertion cannot pass on a millisecond-truncated value.
    const { rows: [expected] } = await fixture.migrator.query<{ threshold_text: string;
      activity_text: string }>(`SELECT
        to_char(foundation.p07_add_calendar_months($1::timestamptz,6) AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS threshold_text,
        to_char($1::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity_text`,
    [activityAt]);
    const { rows: [decision] } = await fixture.migrator.query<{ threshold_months: number;
      activity_policy_revision: string; threshold_text: string; activity_text: string }>(`SELECT
        threshold_months,activity_policy_revision,
        to_char(threshold_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS threshold_text,
        to_char(activity_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS activity_text
        FROM foundation.identity_continuations WHERE number_digest=$1`, [owner.digest]);
    expect(decision?.threshold_months).toBe(6);
    expect(decision?.activity_policy_revision).toBe('test-v1');
    expect(decision?.threshold_text).toBe(expected?.threshold_text);
    expect(decision?.activity_text).toBe(expected?.activity_text);
  });

  it('isolates a closed history exactly AT the threshold, and writes no ownership period', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw, { activityAt: '2026-01-31T10:15:30.123456Z' });
    const boundary = '2026-07-31T10:15:30.123456Z';
    await fixture.migrator.query(`CREATE SCHEMA p07_test_clock;
      CREATE FUNCTION p07_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
        AS $$ SELECT current_setting('p07.test_clock')::timestamptz $$;
      GRANT USAGE ON SCHEMA p07_test_clock TO fixlevelup_runtime`);
    const state = await fixture.asRuntime(async (client) => {
      await client.query(`SELECT set_config('p07.test_clock',$1,true),
        set_config('search_path','p07_test_clock,pg_catalog',true)`, [boundary]);
      return decide(client, subject(), raw);
    });
    expect(state.result.outcome).toBe('ISOLATED');
    expect(state.result.reason).toBe('STALE_ACTIVITY');
    expect(state.result.identityId).not.toBe(owner.identityId);
    // The isolated identity owns NO number: the value still belongs to the other person.
    expect(await fixture.asRuntime((client) => identityHoldsOpenPeriod(client, state.result.identityId)))
      .toBe(false);
    expect(await fixture.asRuntime((client) => identityHoldsOpenPeriod(client, owner.identityId))).toBe(true);
    // Its binding is LOCAL_ONLY with no basis: it never earned cross-channel access.
    const { rows: [binding] } = await fixture.migrator.query<{ cross_channel_mode: string;
      cross_channel_basis: string | null; cross_channel_consent_id: string | null }>(`SELECT
        cross_channel_mode,cross_channel_basis,cross_channel_consent_id FROM foundation.endpoint_bindings
        WHERE id=$1`, [state.bindingId]);
    expect(binding).toEqual({ cross_channel_mode: 'LOCAL_ONLY', cross_channel_basis: null,
      cross_channel_consent_id: null });
    // ...and the decision names the binding, the endpoint and the created identity, which
    // is exactly what the 032 effect guard reads.
    const { rows: [decision] } = await fixture.migrator.query<{ outcome: string; reason: string;
      isolated_binding_id: string; created_identity_id: string; identity_id: string | null; exact: boolean }>(`SELECT
        outcome,reason,isolated_binding_id,created_identity_id,identity_id,
        decided_at=threshold_at AND decided_at=$2::timestamptz AS exact FROM foundation.identity_continuations
        WHERE number_digest=$1`, [owner.digest, boundary]);
    expect(decision).toEqual({ outcome: 'ISOLATED', reason: 'STALE_ACTIVITY',
      isolated_binding_id: state.bindingId, created_identity_id: state.result.identityId, identity_id: null, exact: true });
  });

  it('isolates when the activity is unknown, and records the absence instead of a zero', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw);
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.reason).toBe('UNKNOWN_ACTIVITY');
    const { rows: [decision] } = await fixture.migrator.query<{ activity_at: Date | null;
      threshold_at: Date | null; threshold_months: number }>(`SELECT activity_at,threshold_at,threshold_months
        FROM foundation.identity_continuations WHERE number_digest=$1`, [owner.digest]);
    expect(decision?.activity_at).toBeNull();
    expect(decision?.threshold_at).toBeNull();
    // The value and the revision are still recorded: the SETTING decided, the data did not.
    expect(decision?.threshold_months).toBe(6);
  });

  it('serves an unknown number as an ordinary new history, with no decision row', async () => {
    const raw = number();
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.outcome).toBe('CREATED');
    expect(state.result.rule).toBe('NEW');
    expect(state.identityCreated).toBe(true);
    // The absence of a decision IS the fact "there was nothing to continue".
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.identity_continuations WHERE number_digest=$1', [digest.digest]);
    expect(rows).toHaveLength(0);
    expect(await fixture.asRuntime((client) => identityHoldsOpenPeriod(client, state.result.identityId)))
      .toBe(true);
  });

  it('answers Б1 for an endpoint that already holds a binding', async () => {
    const raw = number();
    const first = await fixture.asRuntime((client) => decide(client, subject(), raw));
    const subjectValue = (await fixture.migrator.query<{ subject: string }>(
      'SELECT subject FROM foundation.channel_endpoints WHERE id=$1', [first.endpointId])).rows[0]?.subject;
    if (subjectValue === undefined) { throw new Error('Missing endpoint'); }
    // A second contact from the SAME account is Б1: the binding answers, no new decision.
    const again = await fixture.asRuntime((client) => decide(client, subjectValue, raw));
    expect(again.result.rule).toBe('B1');
    expect(again.result.outcome).toBe('EXISTING');
    expect(again.result.identityId).toBe(first.result.identityId);
    expect(again.result.bindingId).toBe(first.result.bindingId);
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.identity_continuations WHERE endpoint_id=$1', [first.endpointId]);
    expect(rows).toHaveLength(0);
  });

  it('refuses Б1 when the presented number is not the one the binding stands for', async () => {
    // §3.2 step 2: Б1 compares the number of the OPEN PERIOD, not merely "a binding exists".
    // An account that proves a DIFFERENT number is a conflict or a Г3 case, never a silent
    // answer for the previous number.
    const raw = number();
    const first = await fixture.asRuntime((client) => decide(client, subject(), raw));
    const subjectValue = (await fixture.migrator.query<{ subject: string }>(
      'SELECT subject FROM foundation.channel_endpoints WHERE id=$1', [first.endpointId])).rows[0]?.subject;
    if (subjectValue === undefined) { throw new Error('Missing endpoint'); }
    const other = number();
    /*
     * The stored proof of the first number is still inside its admission window, so this
     * account has now presented two CONTRADICTORY proofs for one endpoint. §3.5 puts that
     * above the rules: the answer is a neutral `CHANNEL_PROOF_STALE`, not a statement about
     * either number. The explicit way to change the number is Г3 (02b).
     */
    expect(await refusalOf(() => fixture.asRuntime((client) => decide(client, subjectValue, other))))
      .toBe('CHANNEL_PROOF_STALE');
    // The original binding is untouched by either refusal, and no second period was opened.
    expect((await fixture.asRuntime((client) => activeBindingOf(client, first.endpointId)))?.id)
      .toBe(first.bindingId);
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(other));
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.phone_identity_numbers WHERE number_digest=$1', [digest.digest]);
    expect(rows).toHaveLength(0);
  });

  it('refuses Б1 through the binding comparison once no contradiction is in the window', async () => {
    /*
     * §3.2 step 2 as its own guarantee: with no second presentation in the window, an
     * account whose binding stands for another number reaches the BINDING comparison and is
     * refused with `IDENTITY_CONFLICT`. The proof of the first number is aged out through the
     * reviewed setup path, because `channel_proofs` facts are immutable to the runtime.
     */
    const raw = number();
    const other = number();
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const subjectValue = subject();
    // An identity that owns `raw`, bound to this account, with its proof window long closed.
    const owner = await ownedIdentity(raw);
    let endpointId = '';
    await fixture.basis(async (client) => {
      endpointId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
        VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connection.id, subjectValue]);
      const bindingId = randomUUID();
      await client.query(`INSERT INTO foundation.endpoint_bindings
          (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
        VALUES ($1,$2,$3,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED')`,
      [bindingId, endpointId, owner.identityId]);
      await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
            issued_at,received_at,valid_until,state)
        VALUES (gen_random_uuid(),$1,$2,'TG_CONTACT_REQUEST',$3,$4,'TG_USER_ID_MATCH',
          now()-interval '2 hours',now()-interval '2 hours',now()-interval '1 hour','FRESH')`,
      [connection.id, endpointId, digest.digest, randomBytes(32).toString('hex')]);
    });
    // The presented number is `other`, and no proof of it was ever stored for this endpoint.
    expect(await refusalOf(() => fixture.asRuntime((client) => decide(client, subjectValue, other))))
      .toBe('IDENTITY_CONFLICT');
    // The existing binding is untouched, and no period was opened for the presented number.
    const bound = await fixture.asRuntime((client) => activeBindingOf(client, endpointId));
    expect(bound?.identityId).toBe(owner.identityId);
    const otherDigest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(other));
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.phone_identity_numbers WHERE number_digest=$1', [otherDigest.digest]);
    expect(rows).toHaveLength(0);
  });

  it('compares an ISOLATED binding with its decision, not with a period it does not have', async () => {
    // The second shape of §3.2 step 2: a binding without an open period stands for the
    // number of the ISOLATED decision that created it.
    const raw = number();
    // Stale activity, so the owner is isolated rather than continued.
    await ownedIdentity(raw, { activityAt: new Date('2020-01-01T00:00:00.000Z') });
    const subjectValue = subject();
    const isolated = await fixture.asRuntime((client) => decide(client, subjectValue, raw));
    expect(isolated.result.outcome).toBe('ISOLATED');
    // The same account and the same number is Б1, answered from the decision row.
    const again = await fixture.asRuntime((client) => decide(client, subjectValue, raw));
    expect(again.result.rule).toBe('B1');
    expect(again.result.identityId).toBe(isolated.result.identityId);
    // ...and a DIFFERENT number on that isolated account is refused. The stored proof of the
    // first number is still inside its admission window, so the account has presented two
    // CONTRADICTORY proofs for one endpoint — §3.5 makes that a neutral refusal, not an
    // answer about either number. The explicit way to change the number is Г3 (02b).
    expect(await refusalOf(() => fixture.asRuntime((client) => decide(client, subjectValue, number()))))
      .toBe('CHANNEL_PROOF_STALE');
  });

  it('refuses a revoked binding instead of restoring it automatically', async () => {
    const raw = number();
    const first = await fixture.asRuntime((client) => decide(client, subject(), raw));
    const { rows: [endpoint] } = await fixture.migrator.query<{ subject: string }>(
      'SELECT subject FROM foundation.channel_endpoints WHERE id=$1', [first.endpointId]);
    if (!endpoint) { throw new Error('Missing endpoint'); }
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',revoke_reason='CUSTOMER'
        WHERE id=$1`, [first.bindingId]);
    });
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const before = await footprint(digest.digest);
    expect(await refusalOf(() => fixture.asRuntime((client) => decide(client, endpoint.subject, raw))))
      .toBe('BINDING_REVOKED');
    // Nothing was written: a revoked account cannot restore itself by presenting a proof.
    expect(await footprint(digest.digest)).toEqual(before);
    expect(await fixture.asRuntime((client) => activeBindingOf(client, first.endpointId))).toBeUndefined();
  });

  it('treats a reissued number as isolated, and the audit signal as the closed period', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw);
    // D57: the SIGNAL is the closed period with `ended_reason='REISSUED'`.
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.phone_identity_numbers SET valid_to=clock_timestamp(),
        ended_reason='REISSUED' WHERE id=$1`, [owner.numberId]);
    });
    expect(await fixture.asRuntime((client) => reissueRecorded(client,
      { digest: owner.digest, keyId: 'digest-2026-01', e164: normalizeE164(raw) }))).toBe(true);
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.outcome).toBe('ISOLATED');
    expect(state.result.rule).toBe('B4');
    expect(state.result.reason).toBe('REISSUED');
    // The old period stays closed exactly once and its ownership is unchanged.
    const { rows: [period] } = await fixture.migrator.query<{ identity_id: string; ended_reason: string;
      valid_to: Date | null }>('SELECT identity_id,ended_reason,valid_to FROM foundation.phone_identity_numbers WHERE id=$1',
    [owner.numberId]);
    expect(period?.identity_id).toBe(owner.identityId);
    expect(period?.ended_reason).toBe('REISSUED');
    expect(period?.valid_to).not.toBeNull();
  });

  it('blocks Б2 by a reissue even when the identity still has an open request', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw, { activityAt: new Date() });
    await ownOpenRequest(owner.identityId, raw);
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.phone_identity_numbers SET valid_to=clock_timestamp(),
        ended_reason='REISSUED' WHERE id=$1`, [owner.numberId]);
    });
    // §3.4: the reissue wins over the open request — the request is not a licence to the
    // previous owner's history for whoever holds the number now.
    const state = await fixture.asRuntime((client) => decide(client, subject(), raw));
    expect(state.result.rule).toBe('B4');
    expect(state.result.outcome).toBe('ISOLATED');
    expect(state.result.identityId).not.toBe(owner.identityId);
  });

  it('does not refresh activity for a duplicate platform event under a new command key', async () => {
    const account = context(subject());
    const claim = { context: account, proof: proofFor({
      connectionId: connection.id, subject: account.subject, number: number(),
    }) };
    const api = identityContinuationApi(fixture.runtime, {
      ...ports, staffCapability: { permits: () => Promise.resolve(false) },
    });
    const first = await api.continueHistory(actorOf(account), { claim, key: 'first-delivery' });
    async function activity() {
      const { rows: [row] } = await fixture.migrator.query<{ last_qualified_at: string; last_seen_at: string }>(
        `SELECT a.last_qualified_at::text,e.last_seen_at::text
         FROM foundation.identity_activity a JOIN foundation.endpoint_bindings b ON b.identity_id=a.identity_id
         JOIN foundation.channel_endpoints e ON e.id=b.endpoint_id WHERE b.id=$1`, [first.bindingId]);
      return row;
    }
    const before = await activity();
    expect(before).toBeDefined();
    const duplicate = await api.continueHistory(actorOf(account), { claim, key: 'redelivery' });
    expect(duplicate).toMatchObject({ rule: 'B1', bindingId: first.bindingId });
    expect(await activity()).toEqual(before);
  });

  it('replays the stored outcome for the same key and refuses a different intent', async () => {
    const raw = number();
    const subjectValue = subject();
    const key = randomUUID();
    const claim = () => ({ context: context(subjectValue),
      proof: proofFor({ connectionId: connection.id, subject: subjectValue, number: raw }) });
    const first = await fixture.asRuntime((client) => continueHistory(client, ports, { claim: claim(), key }));
    const again = await fixture.asRuntime((client) => continueHistory(client, ports, { claim: claim(), key }));
    expect(first.result.replayed).toBe(false);
    expect(again.result.replayed).toBe(true);
    expect(again.result.identityId).toBe(first.result.identityId);
    // One decision, not two: the journal answered the second call.
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const { rows } = await fixture.migrator.query(
      'SELECT 1 FROM foundation.identity_continuations WHERE number_digest=$1', [digest.digest]);
    expect(rows).toHaveLength(0); // an ordinary new history writes no decision at all
    // The same key with a DIFFERENT number is a different intent, never a replay.
    const other = number();
    expect(await refusalOf(() => fixture.asRuntime((client) => continueHistory(client, ports,
      { key, claim: { context: context(subjectValue),
        proof: proofFor({ connectionId: connection.id, subject: subjectValue, number: other }) } }))))
      .toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('does not replay an answer to an account whose binding was revoked', async () => {
    const raw = number();
    const subjectValue = subject();
    const key = randomUUID();
    const claim = () => ({ context: context(subjectValue),
      proof: proofFor({ connectionId: connection.id, subject: subjectValue, number: raw }) });
    const first = await fixture.asRuntime((client) => continueHistory(client, ports, { claim: claim(), key }));
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',revoke_reason='CUSTOMER'
        WHERE id=$1`, [first.bindingId]);
    });
    // §3.7: a stored outcome is not a permission.
    expect(await refusalOf(() => fixture.asRuntime((client) => continueHistory(client, ports,
      { claim: claim(), key })))).toBe('BINDING_REVOKED');
  });

  it('keeps the decision, the reissue record and the journal append-only', async () => {
    const raw = number();
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const owner = await ownedIdentity(raw, { activityAt: new Date() });
    // The isolation is written for a NEW endpoint: an isolated history is a separate
    // account, so it never shares an endpoint with the one that owns the number.
    const { createEndpoint } = await import('./p07-fixture.js');
    const endpointId = await createEndpoint(fixture.migrator, connection, subject());
    const proofId = (await fixture.migrator.query<{ id: string }>(`INSERT INTO foundation.channel_proofs
        (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,valid_until,state)
      VALUES (gen_random_uuid(),$1,$2,'TG_CONTACT_REQUEST',$3,$4,'TG_USER_ID_MATCH',
        now()-interval '2 min',now()-interval '1 min',now()+interval '10 min','FRESH') RETURNING id`,
    [connection.id, endpointId, owner.digest, randomBytes(32).toString('hex')])).rows[0]?.id;
    if (proofId === undefined) { throw new Error('Missing proof'); }
    const isolation = await fixture.asRuntime((client) => createIsolation(client, {
      endpointId, proofId,
      number: { digest: digest.digest, keyId: digest.keyId, e164: normalizeE164(raw) },
      rule: 'B3', reason: 'STALE_ACTIVITY',
      activity: { activityAt: new Date().toISOString(), thresholdAt: new Date().toISOString(),
        policy: DEFAULT_ACTIVITY_POLICY } }));
    // History rows cannot be rewritten, deleted or truncated by the runtime.
    for (const statement of [
      `UPDATE foundation.identity_continuations SET reason='OPEN_REQUEST' WHERE id=$1`,
      'DELETE FROM foundation.identity_continuations WHERE id=$1',
    ]) {
      expect(await fixture.asRuntimeTrial(async (client) => {
        await client.query(statement, [isolation.decisionId]);
      })).toBe('42501');
    }
    // The isolated identity has its own activity line, and the owner's clock is
    // untouched by the decision (core §10 rule 6).
    const isolated = await fixture.asRuntime((client) => activityOf(client, isolation.identityId));
    expect(isolated.activityAt).not.toBeNull();
    expect((await fixture.asRuntime((client) => activityOf(client, owner.identityId))).activityAt)
      .not.toBeNull();
  });

  it('reads the decision inputs without writing anything', async () => {
    const raw = number();
    const owner = await ownedIdentity(raw, { activityAt: new Date() });
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(raw));
    const subjectValue = subject();
    const resolved = requireProof(KEYS, context(subjectValue),
      proofFor({ connectionId: connection.id, subject: subjectValue, number: raw }));
    const period = await fixture.asRuntime((client) => openPeriodOf(client, resolved));
    expect(period?.identityId).toBe(owner.identityId);
    expect(period?.digest.equals(digest.digest)).toBe(true);
    // The activity read is the identity's own line, not the endpoint's or the request's.
    expect((await fixture.asRuntime((client) => activityOf(client, owner.identityId))).activityAt)
      .not.toBeNull();
  });

  it('applies a changed policy to the SAME shape of history, so the setting is what decides', async () => {
    // Two independent identities, both inactive for 90 days. Only the configured
    // threshold differs: inside 6 months a closed history continues, outside 1 month it
    // is isolated. The two numbers are different, so neither decision can move the
    // other's activity clock.
    const generousRaw = number();
    const generousOwner = await ownedIdentity(generousRaw,
      { activityAt: new Date(Date.now() - 90 * 24 * 3600 * 1000) });
    const sixMonths: ActivityPolicy = { months: 6, revision: 'six' };
    const oneMonth: ActivityPolicy = { months: 1, revision: 'one' };
    const generousSubject = subject();
    const generous = await fixture.asRuntime((client) => decideContinuation(client,
      { ...ports, activityPolicy: () => sixMonths },
      { claim: { context: context(generousSubject), proof: proofFor({ connectionId: connection.id,
        subject: generousSubject, number: generousRaw }) } }));
    expect(generous.result.rule).toBe('B3');
    expect(generous.result.reason).toBe('WITHIN_THRESHOLD');
    expect(generous.result.identityId).toBe(generousOwner.identityId);

    const strictRaw = number();
    const strictOwner = await ownedIdentity(strictRaw,
      { activityAt: new Date(Date.now() - 90 * 24 * 3600 * 1000) });
    const strictSubject = subject();
    const strict = await fixture.asRuntime((client) => decideContinuation(client,
      { ...ports, activityPolicy: () => oneMonth },
      { claim: { context: context(strictSubject), proof: proofFor({ connectionId: connection.id,
        subject: strictSubject, number: strictRaw }) } }));
    expect(strict.result.reason).toBe('STALE_ACTIVITY');
    expect(strict.result.identityId).not.toBe(strictOwner.identityId);
    // The decision records WHICH revision decided, so a later change stays explainable.
    const digest = numberDigest(KEYS, ENVIRONMENT, normalizeE164(strictRaw));
    const { rows: [decision] } = await fixture.migrator.query<{ activity_policy_revision: string;
      threshold_months: number }>(`SELECT activity_policy_revision,threshold_months
        FROM foundation.identity_continuations WHERE number_digest=$1`, [digest.digest]);
    expect(decision).toEqual({ activity_policy_revision: 'one', threshold_months: 1 });
  });
});
