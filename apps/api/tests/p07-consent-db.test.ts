/**
 * P07-01a · channel consent (§3, D4).
 *
 * One table, two owner branches. The FORM branch must behave exactly as before
 * (the P05 regressions prove that separately); here the CHANNEL branch is proved:
 * it needs a live binding to an active endpoint of an active connection, its
 * uniqueness is scoped to its own account, and a revoke can only name its own
 * GIVEN — the previous `session_id`-only comparison let any channel account revoke
 * another account's consent because `NULL = NULL`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint, createIdentity, p07DatabaseIntegration,
  sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07 channel consent invariants', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  async function boundEndpoint() {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, `tg-${randomBytes(4).toString('hex')}`);
    const identity = await createIdentity(fixture.migrator);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId, identityId: identity.identityId, provider: 'TG' });
    return { connection, endpointId, identity, bindingId };
  }

  it('accepts a channel GIVEN on the current document version', async () => {
    const { endpointId } = await boundEndpoint();
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId });
    const row = (await fixture.migrator.query<{ source: string; session_id: string | null; occurred_at: Date }>(
      'SELECT source,session_id,occurred_at FROM foundation.consent_records WHERE id=$1', [consentId])).rows[0];
    expect(row?.source).toBe('CHANNEL');
    expect(row?.session_id).toBeNull();
    // occurred_at is the database clock, never a caller value.
    expect(row?.occurred_at).toBeInstanceOf(Date);
  });

  it('refuses a channel GIVEN without an active binding', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-unbound');
    expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture, { endpointId }))).toBe('23514');
  });

  it('refuses a channel GIVEN for a revoked binding or a suspended connection', async () => {
    const first = await boundEndpoint();
    await fixture.migrator.query("UPDATE foundation.endpoint_bindings SET state='REVOKED', revoke_reason='CUSTOMER' WHERE id=$1",
      [first.bindingId]);
    expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture, { endpointId: first.endpointId }))).toBe('23514');

    const second = await boundEndpoint();
    // A connection state change needs the exclusive connection lock (025), which a
    // real suspension path takes; here the lock is taken explicitly.
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(foundation.p07_connection_lock_key($1))', [second.connection.id]);
      await client.query("UPDATE foundation.channel_connections SET state='SUSPENDED' WHERE id=$1", [second.connection.id]);
      await client.query('COMMIT');
    } finally { client.release(); }
    expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture, { endpointId: second.endpointId }))).toBe('23514');
  });

  it('refuses a GIVEN on a superseded document version', async () => {
    const { endpointId } = await boundEndpoint();
    // A version that is not the document's current one is refused, exactly as in
    // the form branch: the client must have seen the text it agreed to. One
    // document per (purpose, kind) exists, so a second version is published and the
    // pointer is restored afterwards — the fixture stays usable for later cases.
    const staleVersion = fixture.consentDocumentVersionId;
    const currentVersion = randomUUID();
    const body = 'Synthetic REQUEST_PROCESSING consent text, revision 2.';
    await fixture.basis(async (client) => {
      await client.query(`INSERT INTO foundation.legal_document_versions
        (id,document_id,purpose,kind,version,title,body,checksum,legal_basis,source_ref,reviewed_by)
        VALUES ($1,$2,'REQUEST_PROCESSING','CONSENT_FORM',2,'Synthetic P07 consent v2',$3,
          encode(sha256(convert_to($3,'UTF8')),'hex'),'synthetic basis','synthetic:p07',$4)`,
      [currentVersion, fixture.consentDocumentId, body, fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
        [fixture.consentDocumentId, currentVersion]);
    });
    try {
      expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture,
        { endpointId, documentVersionId: staleVersion }))).toBe('23514');
      // The current version is accepted, so the refusal above was about staleness.
      await createChannelConsent(fixture.migrator, fixture, { endpointId, documentVersionId: currentVersion });
    } finally {
      await fixture.basis(async (client) => {
        await client.query('UPDATE foundation.legal_documents SET current_version_id=$2 WHERE id=$1',
          [fixture.consentDocumentId, staleVersion]);
      });
    }
  });

  it('keeps channel evidence uniqueness inside its own account', async () => {
    const first = await boundEndpoint();
    const evidenceRef = randomBytes(16).toString('hex');
    await createChannelConsent(fixture.migrator, fixture, { endpointId: first.endpointId, evidenceRef });
    // The same act replayed for the same account conflicts...
    expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture,
      { endpointId: first.endpointId, evidenceRef }))).toBe('23505');
    // ...but the same reference for another account is a different act.
    const second = await boundEndpoint();
    await createChannelConsent(fixture.migrator, fixture, { endpointId: second.endpointId, evidenceRef });
  });

  it('refuses a second active GIVEN for the same account, purpose and version', async () => {
    const { endpointId } = await boundEndpoint();
    await createChannelConsent(fixture.migrator, fixture, { endpointId });
    expect(await sqlStateOf(() => createChannelConsent(fixture.migrator, fixture, { endpointId }))).toBe('23505');
  });

  it('lets an account revoke only its own GIVEN', async () => {
    const own = await boundEndpoint();
    const other = await boundEndpoint();
    const givenId = await createChannelConsent(fixture.migrator, fixture, { endpointId: own.endpointId });
    const basis = (await fixture.migrator.query<{ legal_basis: string }>(
      'SELECT legal_basis FROM foundation.consent_records WHERE id=$1', [givenId])).rows[0]?.legal_basis;
    // Another channel account naming this GIVEN is refused: the owner is compared
    // by the channel column, not by the (NULL) session id.
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
        VALUES (gen_random_uuid(),NULL,$1,$2,$3,'REQUEST_PROCESSING','REVOKED',$4,'CHANNEL',$5,$6)`,
      [other.endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis,
        randomBytes(16).toString('hex'), givenId]);
    })).toBe('23514');
    // The owner itself may revoke, once.
    const revokeId = randomBytes(16).toString('hex');
    await fixture.migrator.query(`INSERT INTO foundation.consent_records
      (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
      VALUES ($1,NULL,$2,$3,$4,'REQUEST_PROCESSING','REVOKED',$5,'CHANNEL',$6,$7)`,
    [revokeId, own.endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis,
      randomBytes(16).toString('hex'), givenId]);
    // A GIVEN is not accepted after its own revoke, and one GIVEN has one revoke.
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
        VALUES (gen_random_uuid(),NULL,$1,$2,$3,'REQUEST_PROCESSING','REVOKED',$4,'CHANNEL',$5,$6)`,
      [own.endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis,
        randomBytes(16).toString('hex'), givenId]);
    })).toBe('23505');
  });

  it('refuses a row that names both owners or neither', async () => {
    const { endpointId } = await boundEndpoint();
    const basis = (await fixture.migrator.query<{ legal_basis: string }>(
      'SELECT legal_basis FROM foundation.legal_document_versions WHERE id=$1',
      [fixture.consentDocumentVersionId])).rows[0]?.legal_basis;
    // Both owners set.
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        VALUES (gen_random_uuid(),gen_random_uuid(),$1,$2,$3,'REQUEST_PROCESSING','GIVEN',$4,'CHANNEL',$5)`,
      [endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomBytes(16).toString('hex')]);
    })).toBe('23514');
    // A channel row without an account.
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        VALUES (gen_random_uuid(),NULL,NULL,$1,$2,'REQUEST_PROCESSING','GIVEN',$3,'CHANNEL',$4)`,
      [fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomBytes(16).toString('hex')]);
    })).toBe('23514');
  });

  it('lets the runtime append a channel consent with the granted columns only', async () => {
    const { endpointId } = await boundEndpoint();
    const basis = (await fixture.migrator.query<{ legal_basis: string }>(
      'SELECT legal_basis FROM foundation.legal_document_versions WHERE id=$1',
      [fixture.consentDocumentVersionId])).rows[0]?.legal_basis;
    await fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        VALUES (gen_random_uuid(),NULL,$1,$2,$3,'REQUEST_PROCESSING','GIVEN',$4,'CHANNEL',$5)`,
      [endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomBytes(16).toString('hex')]);
    });
    // occurred_at is database-owned and cannot be written by the runtime.
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query(`INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,occurred_at)
        VALUES (gen_random_uuid(),NULL,$1,$2,$3,'REQUEST_PROCESSING','GIVEN',$4,'CHANNEL',$5,now())`,
      [endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomBytes(16).toString('hex')]);
    }))).toBe('42501');
  });
});
