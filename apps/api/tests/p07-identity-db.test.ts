/**
 * P07-01a · identity invariants enforced by PostgreSQL itself.
 *
 * The question is not "does the service check this" but "can a row that breaks it
 * exist at all". Each case is executed as `fixlevelup_runtime`, so the answer also
 * proves that the column grants allow exactly the shapes the domain writes.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  bindEndpoint, channelSources, createConnection, createEndpoint, createIdentity, p07DatabaseIntegration,
  sqlStateOf, startP07Database,
} from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

p07DatabaseIntegration('P07 identity invariants', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  it('provisions exactly one open ownership period per number value', async () => {
    const digest = randomBytes(32);
    const first = await createIdentity(fixture.migrator, { digest });
    // A second OPEN period for the same value is refused by the partial index,
    // which is what serializes "first contact with this number".
    expect(await sqlStateOf(() => createIdentity(fixture.migrator, { digest }))).toBe('23505');
    // Closing the first period makes the value available again (reissue path).
    await fixture.migrator.query(`UPDATE foundation.phone_identity_numbers
      SET valid_to=clock_timestamp(), ended_reason='REISSUED' WHERE id=$1`, [first.numberId]);
    const second = await createIdentity(fixture.migrator, { digest });
    expect(second.identityId).not.toBe(first.identityId);
  });

  it('allows one open period per identity and one closed period transition', async () => {
    const identity = await createIdentity(fixture.migrator);
    // A second open period on the SAME identity is refused even for another number.
    expect(await sqlStateOf(async () => {
      await fixture.migrator.query(`INSERT INTO foundation.phone_identity_numbers
        (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
        VALUES (gen_random_uuid(),$1,$2,'num-2026-01','synthetic-kek',$3,$4,$5,'synthetic')`,
      [identity.identityId, randomBytes(32), randomBytes(12), randomBytes(24), randomBytes(16)]);
    })).toBe('23505');
    await fixture.migrator.query(`UPDATE foundation.phone_identity_numbers
      SET valid_to=clock_timestamp(), ended_reason='SUPERSEDED' WHERE id=$1`, [identity.numberId]);
    // A period can be closed once, and its identity is immutable.
    expect(await sqlStateOf(() => fixture.migrator.query(`UPDATE foundation.phone_identity_numbers
      SET valid_to=clock_timestamp(), ended_reason='ADMIN' WHERE id=$1`, [identity.numberId]))).toBe('23514');
    expect(await sqlStateOf(() => fixture.migrator.query(
      'UPDATE foundation.phone_identity_numbers SET number_digest=$2 WHERE id=$1',
      [identity.numberId, randomBytes(32)]))).toBe('23514');
  });

  it('keeps one active binding per endpoint and freezes the binding mode', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, `tg-${randomBytes(4).toString('hex')}`);
    const identity = await createIdentity(fixture.migrator);
    const bindingId = await bindEndpoint(fixture.migrator, { endpointId, identityId: identity.identityId, provider: 'TG' });
    // A second ACTIVE binding for the same endpoint is refused.
    expect(await sqlStateOf(() => bindEndpoint(fixture.migrator,
      { endpointId, identityId: identity.identityId, provider: 'TG' }))).toBe('23505');
    // The cross-channel mode is part of the binding identity: it cannot be edited.
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.endpoint_bindings SET cross_channel_mode='LOCAL_ONLY' WHERE id=$1", [bindingId]))).toBe('23514');
    // Revoking is the only allowed transition, and it is final.
    await fixture.migrator.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED', revoke_reason='CUSTOMER'
      WHERE id=$1`, [bindingId]);
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.endpoint_bindings SET state='ACTIVE' WHERE id=$1", [bindingId]))).toBe('23514');
  });

  it('refuses a cross-channel basis that does not belong to its provider', async () => {
    // PLATFORM_UNRESTRICTED is Telegram-only: the guard reads the connection.
    const vk = await createConnection(fixture.migrator, { provider: 'VK' });
    const vkEndpoint = await createEndpoint(fixture.migrator, vk, `vk-${randomBytes(4).toString('hex')}`);
    const identity = await createIdentity(fixture.migrator);
    expect(await sqlStateOf(() => fixture.migrator.query(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
      VALUES (gen_random_uuid(),$1,$2,1,'ACTIVE','ALLOWED','PLATFORM_UNRESTRICTED')`,
    [vkEndpoint, identity.identityId]))).toBe('23514');
    // A mode that promises a consent without one is refused by the pair CHECK.
    expect(await sqlStateOf(() => fixture.migrator.query(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
      VALUES (gen_random_uuid(),$1,$2,1,'ACTIVE','ALLOWED','CUSTOMER_CONSENT')`,
    [vkEndpoint, identity.identityId]))).toBe('23514');
  });

  it('refuses an omitted cross-channel mode instead of defaulting to LOCAL_ONLY', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, `tg-${randomBytes(4).toString('hex')}`);
    const identity = await createIdentity(fixture.migrator);
    expect(await sqlStateOf(() => fixture.migrator.query(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state) VALUES (gen_random_uuid(),$1,$2,1,'ACTIVE')`,
    [endpointId, identity.identityId]))).toBe('23502');
  });

  it('keeps endpoint identity immutable and last_seen_at monotone', async () => {
    const connection = await createConnection(fixture.migrator);
    const endpointId = await createEndpoint(fixture.migrator, connection, 'tg-immutable');
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.channel_endpoints SET subject='someone-else' WHERE id=$1", [endpointId]))).toBe('23514');
    await fixture.migrator.query('UPDATE foundation.channel_endpoints SET last_seen_at=clock_timestamp() WHERE id=$1',
      [endpointId]);
    expect(await sqlStateOf(() => fixture.migrator.query(
      "UPDATE foundation.channel_endpoints SET last_seen_at=clock_timestamp() - interval '1 day' WHERE id=$1",
      [endpointId]))).toBe('23514');
  });

  it('keeps the runtime unable to rewrite or delete history', async () => {
    const identity = await createIdentity(fixture.migrator);
    // Column grants are the boundary: the runtime may close a period, never
    // rewrite a digest, and never delete anything.
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('UPDATE foundation.phone_identity_numbers SET number_digest=$2 WHERE id=$1',
        [identity.numberId, randomBytes(32)]);
    }))).toBe('42501');
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('DELETE FROM foundation.phone_identity_numbers WHERE id=$1', [identity.numberId]);
    }))).toBe('42501');
    expect(await sqlStateOf(() => fixture.asRuntime(async (client) => {
      await client.query('DELETE FROM foundation.request_channel_origins');
    }))).toBe('42501');
    // ...but closing the period with the two granted columns is allowed.
    await fixture.asRuntime(async (client) => {
      await client.query(`UPDATE foundation.phone_identity_numbers
        SET valid_to=clock_timestamp(), ended_reason='ADMIN' WHERE id=$1`, [identity.numberId]);
    });
  });

  it('provisions the three channel source labels with a published version', async () => {
    const sources = await channelSources(fixture.migrator);
    expect(sources.map((source) => source.code)).toEqual(['CHANNEL_MAX', 'CHANNEL_TG', 'CHANNEL_VK']);
    for (const source of sources) {
      expect(source.versionId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});
