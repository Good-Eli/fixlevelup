/**
 * P07-01a · number proof invariants (§2.2, D55, D61).
 *
 * A proof is one platform event, not one row: re-delivery must not produce a second
 * usable proof, consumption is a single transition, and the stored acceptance dates
 * must be internally consistent. Everything here runs against the real guards.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  createConnection, createEndpoint, createIdentity, createProof, p07DatabaseIntegration,
  createRequestWithEvent, sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07 number proof invariants', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  async function endpointOf(subject = `tg-${randomBytes(4).toString('hex')}`) {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, subject);
    const identity = await createIdentity(fixture.migrator);
    return { connection, endpointId, identity };
  }

  it('stores one proof per platform event, so a re-delivered event cannot be reused', async () => {
    const { connection, endpointId, identity } = await endpointOf();
    const payloadSha256 = randomBytes(32).toString('hex');
    const first = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest, payloadSha256 });
    // The same event delivered twice conflicts on (connection, endpoint, payload):
    // the handler must read the existing row instead of opening a second request.
    expect(await sqlStateOf(() => createProof(fixture.migrator,
      { connection, endpointId, digest: identity.digest, payloadSha256 }))).toBe('23505');
    // A different event with the same number is a legitimate second proof.
    const second = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest });
    expect(second).not.toBe(first);
  });

  it('refuses a proof whose acceptance dates are inconsistent', async () => {
    const { connection, endpointId, identity } = await endpointOf();
    const now = Date.now();
    // received before issued
    expect(await sqlStateOf(() => createProof(fixture.migrator, { connection, endpointId, digest: identity.digest,
      issuedAt: new Date(now), receivedAt: new Date(now - 60_000) }))).toBe('23514');
    // accepted after it had already expired
    expect(await sqlStateOf(() => createProof(fixture.migrator, { connection, endpointId, digest: identity.digest,
      issuedAt: new Date(now - 600_000), receivedAt: new Date(now), validUntil: new Date(now - 60_000) }))).toBe('23514');
  });

  it('refuses a synthetic proof outside a synthetic connection', async () => {
    const live = await createConnection(fixture.migrator, { environment: 'LIVE' });
    const endpointId = await createEndpoint(fixture.migrator, live, 'tg-live-synthetic');
    const identity = await createIdentity(fixture.migrator);
    expect(await sqlStateOf(() => createProof(fixture.migrator,
      { connection: live, endpointId, digest: identity.digest, method: 'SYNTHETIC_TEST' }))).toBe('23514');
    // A real Telegram proof is accepted on a live connection.
    await createProof(fixture.migrator, { connection: live, endpointId, digest: identity.digest, method: 'TG_CONTACT_REQUEST' });
  });

  it('refuses a proof whose endpoint belongs to another connection', async () => {
    const own = await createConnection(fixture.migrator);
    const foreign = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, foreign, 'tg-foreign');
    const identity = await createIdentity(fixture.migrator);
    expect(await sqlStateOf(() => createProof(fixture.migrator,
      { connection: own, endpointId, digest: identity.digest }))).toBe('23514');
  });

  it('refuses the reserved VK method at the schema level', async () => {
    const vk = await createConnection(fixture.migrator, { provider: 'VK' });
    const endpointId = await createEndpoint(fixture.migrator, vk, 'vk-reserved');
    const identity = await createIdentity(fixture.migrator);
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.channel_proofs
        (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
          issued_at,received_at,valid_until,state)
        VALUES (gen_random_uuid(),$1,$2,'VK_MINIAPP_CONTACT',$3,$4,'SYNTHETIC',
          clock_timestamp() - interval '1 minute',clock_timestamp(),clock_timestamp() + interval '10 minutes','FRESH')`,
      [vk.id, endpointId, identity.digest, randomBytes(32).toString('hex')]);
    })).toBe('23514');
  });

  it('consumes a proof once and only from FRESH', async () => {
    const { connection, endpointId, identity } = await endpointOf();
    const proofId = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest });
    // A proof cannot be inserted already consumed: the runtime cannot even name the
    // column on INSERT, and the guard refuses a non-FRESH row.
    expect(await sqlStateOf(() => fixture.migrator.query(`INSERT INTO foundation.channel_proofs
      (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state,consumed_by_request_id)
      VALUES (gen_random_uuid(),$1,$2,'SYNTHETIC_TEST',$3,$4,'SYNTHETIC',
        clock_timestamp() - interval '1 minute',clock_timestamp(),clock_timestamp() + interval '10 minutes',
        'CONSUMED',gen_random_uuid())`,
    [connection.id, endpointId, identity.digest, randomBytes(32).toString('hex')]))).toBe('23514');
    // Consumed without naming the request is refused.
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.channel_proofs SET state='CONSUMED' WHERE id=$1", [proofId]))).toBe('23514');
    // The successful transition needs a real request, because the column is an FK.
    const requestId = await createRequestWithEvent(fixture);
    await fixture.migrator.query(`UPDATE foundation.channel_proofs
      SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`, [proofId, requestId]);
    const consumed = (await fixture.migrator.query<{ state: string; consumed_by_request_id: string }>(
      'SELECT state,consumed_by_request_id FROM foundation.channel_proofs WHERE id=$1', [proofId])).rows[0];
    expect(consumed).toMatchObject({ state: 'CONSUMED', consumed_by_request_id: requestId });
    // A proof has exactly one transition: a second consumption, and a later
    // EXPIRED, are both refused.
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.channel_proofs SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1",
      [proofId, requestId]))).toBe('23514');
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.channel_proofs SET state='EXPIRED' WHERE id=$1", [proofId]))).toBe('23514');
  });

  it('keeps the proof facts immutable', async () => {
    const { connection, endpointId, identity } = await endpointOf();
    const proofId = await createProof(fixture.migrator, { connection, endpointId, digest: identity.digest });
    for (const column of ['number_digest', 'payload_sha256', 'method', 'valid_until']) {
      const value = column === 'number_digest' ? randomBytes(32)
        : column === 'valid_until' ? new Date(Date.now() + 900_000)
          : column === 'method' ? 'TG_CONTACT_REQUEST' : randomBytes(32).toString('hex');
      expect(await sqlStateOf(() => fixture.migrator.query(
        `UPDATE foundation.channel_proofs SET ${column}=$2 WHERE id=$1`, [proofId, value])), column).toBe('23514');
    }
  });
});
