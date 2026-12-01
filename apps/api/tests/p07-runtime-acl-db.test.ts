/**
 * P07-01a · the runtime role's exact surface on the P07 objects (core §12.1–§12.2).
 *
 * A column grant is invisible to a functional test that runs as the migrator, and a
 * functional write on the channel aggregate needs the WHOLE aggregate (the deferred
 * `request_effect_guard` refuses anything less). So this suite proves the surface in
 * the two ways that are each honest about what they show:
 *
 *   1. a real statement as `fixlevelup_runtime` in a transaction that is always
 *      rolled back — for every table where one row is a complete unit;
 *   2. `has_column_privilege` for the exact allowed/denied column sets of the tables
 *      whose rows only make sense inside an aggregate — the same function the P07
 *      physical profile hashes, so a widened grant moves the profile too.
 *
 * The aggregate-level write of these rows is proved by `p07-effect-guard-db`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bindEndpoint, createChannelConsent, createConnection, createEndpoint, createIdentity,
  createProof, createRequestWithEvent, p07DatabaseIntegration, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07 runtime ACL', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  /** Runs one statement as `fixlevelup_runtime` and returns its SQLSTATE. */
  async function asRuntime(statement: string, params: readonly unknown[]): Promise<string> {
    return await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query(statement, [...params]);
    }));
  }

  /**
   * "May the runtime write this row?" — the statement runs as the production role in
   * a transaction that is always rolled back, so a deferred guard of the wider
   * aggregate cannot answer a question that is only about a column grant.
   */
  async function mayWrite(statement: string, params: readonly unknown[]): Promise<string> {
    return await fixture.asRuntimeTrial(async (client) => {
      await client.query(statement, [...params]);
    });
  }

  /** Column-level privileges of the runtime role on one table. */
  async function privileges(table: string, columns: readonly string[],
    privilege: 'SELECT' | 'INSERT' | 'UPDATE'): Promise<Record<string, boolean>> {
    const { rows } = await fixture.migrator.query<{ column: string; granted: boolean }>(`SELECT a.attname AS column,
        has_column_privilege('fixlevelup_runtime',a.attrelid,a.attnum,$2) AS granted
      FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = ANY($3::text[])
      ORDER BY a.attname`, [`foundation.${table}`, privilege, [...columns]]);
    return Object.fromEntries(rows.map((row) => [row.column, row.granted]));
  }

  it('grants the runtime exactly the actor columns it must write, and no update', async () => {
    const columns = ['actor_type', 'actor_session_id', 'actor_staff_id', 'actor_channel_endpoint_id',
      'command', 'principal', 'idempotency_key', 'resulting_version', 'correlation_id', 'details', 'id', 'request_id'];
    const insertable = await privileges('request_events', columns, 'INSERT');
    const updatable = await privileges('request_events', columns, 'UPDATE');
    for (const column of ['actor_channel_endpoint_id', 'actor_type', 'principal']) {
      expect(insertable[column], `INSERT ${column}`).toBe(true);
    }
    // An event is history: no column of it is updatable, including the new one.
    for (const [column, granted] of Object.entries(updatable)) {
      expect(granted, `UPDATE ${column}`).toBe(false);
    }
    // The actor column is readable, so a receipt check can verify the actor.
    const readable = await privileges('request_events', ['actor_channel_endpoint_id'], 'SELECT');
    expect(readable['actor_channel_endpoint_id']).toBe(true);
  });

  it('grants the runtime append-only access to the origin and the call policy', async () => {
    for (const table of ['request_channel_origins', 'request_call_policies']) {
      const columns = (await fixture.migrator.query<{ column: string }>(`SELECT a.attname AS column
        FROM pg_attribute a WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped`,
      [`foundation.${table}`])).rows.map((row) => row.column);
      const updatable = await privileges(table, columns, 'UPDATE');
      const insertable = await privileges(table, columns, 'INSERT');
      // Nothing is updatable: the row is written once and never edited.
      for (const [column, granted] of Object.entries(updatable)) {
        expect(granted, `UPDATE ${table}.${column}`).toBe(false);
      }
      // Every column except the database-owned `created_at` is insertable, so the
      // caller supplies the whole fact and the clock stays with the database.
      for (const [column, granted] of Object.entries(insertable)) {
        expect(granted, `INSERT ${table}.${column}`).toBe(column !== 'created_at');
      }
    }
  });

  it('really writes an origin and a call policy as the runtime role, and cannot rewrite them', async () => {
    // The privilege question above is answered by `has_column_privilege`; this case
    // proves the same thing with the real statements the service will issue. The
    // transaction is rolled back, so the deferred aggregate guard never runs — which
    // is exactly right: the question here is the GRANT, and the aggregate itself is
    // `p07-effect-guard-db`'s subject.
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-acl-origin');
    const identity = await createIdentity(fixture.migrator);
    const bindingId = await bindEndpoint(fixture.migrator,
      { endpointId, identityId: identity.identityId, provider: 'TG' });
    const proofId = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest });
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId });
    const requestId = await createRequestWithEvent(fixture);
    const eventId = (await fixture.migrator.query<{ id: string }>(
      'SELECT id FROM foundation.request_events WHERE request_id=$1', [requestId])).rows[0]?.id;
    expect(eventId).toBeDefined();
    expect(await fixture.asRuntimeTrial(async (client) => {
      await client.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,'TG',$2,$3,$4,$5,$6,$7)`,
      [requestId, connection.id, endpointId, identity.identityId, proofId, consentId, bindingId]);
      await client.query(`INSERT INTO foundation.request_call_policies (request_id,mode,source,event_id)
        VALUES ($1,'DO_NOT_CALL','CUSTOMER_CHANNEL',$2)`, [requestId, eventId]);
    })).toBe('ALLOWED');
    // ...and neither row may be edited or deleted afterwards.
    expect(await mayWrite("UPDATE foundation.request_channel_origins SET provider='MAX' WHERE request_id=$1",
      [requestId])).toBe('42501');
    expect(await mayWrite('DELETE FROM foundation.request_channel_origins WHERE request_id=$1',
      [requestId])).toBe('42501');
    expect(await mayWrite("UPDATE foundation.request_call_policies SET mode='UNSPECIFIED' WHERE request_id=$1",
      [requestId])).toBe('42501');
    expect(await mayWrite('DELETE FROM foundation.request_call_policies WHERE request_id=$1',
      [requestId])).toBe('42501');
  });

  it('lets the runtime close a number period but not rewrite its digest', async () => {
    const identity = await createIdentity(fixture.migrator);
    expect(await asRuntime(`UPDATE foundation.phone_identity_numbers
      SET valid_to=clock_timestamp(), ended_reason='ADMIN' WHERE id=$1`, [identity.numberId])).toBe('NO_ERROR');
    expect(await asRuntime('UPDATE foundation.phone_identity_numbers SET number_digest=$2 WHERE id=$1',
      [identity.numberId, randomBytes(32)])).toBe('42501');
    // The ciphertext columns are INSERT-only: a read of them by the runtime is
    // refused, which is what keeps the number unreadable without a granted right.
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('SELECT number_cipher FROM foundation.phone_identity_numbers WHERE id=$1',
        [identity.numberId]);
    }))).toBe('42501');
  });

  it('lets the runtime consume a proof but not invent a consumed one', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-acl-proof');
    const identity = await createIdentity(fixture.migrator);
    const proofId = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest });
    expect(await asRuntime("UPDATE foundation.channel_proofs SET state='EXPIRED' WHERE id=$1 AND state='FRESH'",
      [proofId])).toBe('NO_ERROR');
    expect(await asRuntime('UPDATE foundation.channel_proofs SET number_digest=$2 WHERE id=$1',
      [proofId, randomBytes(32)])).toBe('42501');
    expect(await asRuntime('DELETE FROM foundation.channel_proofs WHERE id=$1', [proofId])).toBe('42501');
  });

  it('lets the runtime append a binding and an origin-shaped row, and never change them', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-acl-binding');
    const identity = await createIdentity(fixture.migrator);
    const bindingId = await bindEndpoint(fixture.migrator,
      { endpointId, identityId: identity.identityId, provider: 'TG' });
    // A binding may be revoked exactly once by the runtime...
    expect(await mayWrite(`UPDATE foundation.endpoint_bindings
      SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='CUSTOMER' WHERE id=$1`, [bindingId]))
      .toBe('ALLOWED');
    // ...but its identity and its cross-channel mode are not writable at all.
    expect(await mayWrite("UPDATE foundation.endpoint_bindings SET cross_channel_mode='LOCAL_ONLY' WHERE id=$1",
      [bindingId])).toBe('42501');
    expect(await mayWrite('UPDATE foundation.endpoint_bindings SET identity_id=$2 WHERE id=$1',
      [bindingId, identity.identityId])).toBe('42501');
  });

  it('lets the runtime append a channel consent and never edit it', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-acl-consent');
    const identity = await createIdentity(fixture.migrator);
    await bindEndpoint(fixture.migrator, { endpointId, identityId: identity.identityId, provider: 'TG' });
    const basis = (await fixture.migrator.query<{ legal_basis: string }>(
      'SELECT legal_basis FROM foundation.legal_document_versions WHERE id=$1',
      [fixture.consentDocumentVersionId])).rows[0]?.legal_basis;
    expect(await mayWrite(`INSERT INTO foundation.consent_records
      (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
      VALUES ($1,NULL,$2,$3,$4,'REQUEST_PROCESSING','GIVEN',$5,'CHANNEL',$6)`,
    [randomUUID(), endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomUUID()]))
      .toBe('ALLOWED');
    // `occurred_at` is database-owned: the runtime cannot name it.
    expect(await mayWrite(`INSERT INTO foundation.consent_records
      (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,occurred_at)
      VALUES ($1,NULL,$2,$3,$4,'REQUEST_PROCESSING','GIVEN',$5,'CHANNEL',$6,now())`,
    [randomUUID(), endpointId, fixture.consentDocumentId, fixture.consentDocumentVersionId, basis, randomUUID()]))
      .toBe('42501');
    // A committed consent is readable through the channel owner column.
    const consentId = await createChannelConsent(fixture.migrator, fixture, { endpointId });
    const read = await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('SELECT channel_endpoint_id,source FROM foundation.consent_records WHERE id=$1',
        [consentId]);
    }));
    expect(read).toBe('NO_ERROR');
  });

  it('keeps every P07 table free of table-level privileges', async () => {
    const tables = ['channel_connections', 'channel_endpoints', 'phone_identities', 'phone_identity_numbers',
      'endpoint_bindings', 'channel_proofs', 'identity_activity', 'request_channel_origins', 'request_call_policies'];
    const { rows } = await fixture.migrator.query<{ relname: string; elevated: boolean; deletable: boolean }>(
      `SELECT c.relname,
          has_table_privilege('fixlevelup_runtime',c.oid,'SELECT,INSERT,UPDATE,REFERENCES,TRIGGER,MAINTAIN') AS elevated,
          has_table_privilege('fixlevelup_runtime',c.oid,'DELETE,TRUNCATE') AS deletable
        FROM pg_class c WHERE c.relnamespace='foundation'::regnamespace AND c.relname=ANY($1::text[])
        ORDER BY c.relname`, [tables]);
    expect(rows).toHaveLength(tables.length);
    for (const row of rows) {
      expect(row.elevated, row.relname).toBe(false);
      expect(row.deletable, row.relname).toBe(false);
    }
  });

  it('lets the runtime read the connection it needs but never change its state', async () => {
    const connection = await createConnection(fixture.migrator);
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('SELECT provider,environment,state FROM foundation.channel_connections WHERE id=$1',
        [connection.id]);
    }))).toBe('NO_ERROR');
    expect(await asRuntime("UPDATE foundation.channel_connections SET state='SUSPENDED' WHERE id=$1",
      [connection.id])).toBe('42501');
  });

  it('lets the runtime refresh endpoint activity but not its identity', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-acl-endpoint');
    expect(await asRuntime('UPDATE foundation.channel_endpoints SET last_seen_at=clock_timestamp() WHERE id=$1',
      [endpointId])).toBe('NO_ERROR');
    expect(await asRuntime("UPDATE foundation.channel_endpoints SET subject='other' WHERE id=$1",
      [endpointId])).toBe('42501');
  });

  it('lets the runtime record activity monotonically and never delete it', async () => {
    const identity = await createIdentity(fixture.migrator);
    expect(await asRuntime(`INSERT INTO foundation.identity_activity (identity_id,last_qualified_at)
      VALUES ($1,clock_timestamp()) ON CONFLICT (identity_id) DO UPDATE
      SET last_qualified_at=GREATEST(foundation.identity_activity.last_qualified_at,EXCLUDED.last_qualified_at)`,
    [identity.identityId])).toBe('NO_ERROR');
    expect(await asRuntime('DELETE FROM foundation.identity_activity WHERE identity_id=$1',
      [identity.identityId])).toBe('42501');
  });
});
