/**
 * P07-01a · the two schema families the SAME writer must serve.
 *
 * `writeEffect` is shared by every intake path. The P07 slice added a column to
 * `request_events` (028), but the S3 profile (24 migrations) stays admitted and is
 * the shape every existing deployment has. A single statement naming the new column
 * would fail there with `42703` on every F and STAFF creation — and no P07 test
 * would notice, because they all run on the full chain.
 *
 * This suite runs the real writer against BOTH families and proves the chosen
 * statement fits each one. It is the regression that the lab-gated `p05-intake-http`
 * cannot provide in this sandbox.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Client, PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import { createConfigurationFixture } from './configuration-fixture.js';
import type { ConfigurationFixture } from './configuration-fixture.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import type { Actor, CommandIdentity } from '../src/requests/intake/effects.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { requestRow } from '../src/requests/intake/store.js';
import type { RequestRow } from '../src/requests/intake/store.js';

/** A keyring the writer accepts; the HMAC is computed but never verified here. */
function ring(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return {
    keys: [
      key('payload-2026-01', 'PAYLOAD_KEK'),
      key('hmac-2026-01', 'IDEMPOTENCY_HMAC'),
      key('digest-2026-01', 'NUMBER_DIGEST'),
    ],
    activeKeyId: 'payload-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'digest-2026-01',
  };
}

/** The command identity writeEffect expects; the fields it does not use are inert. */
function command(actor: Actor): CommandIdentity {
  return { actor, command: 'ChangeDetails', key: randomUUID(), target: null, match: null, body: null };
}

/** One request with its own city, policy package and live form-session anchor. */
interface Seeded {
  readonly row: RequestRow;
  readonly sessionId: string;
}

p07DatabaseIntegration('P07 and S3 share one effect writer', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); });
  afterAll(async () => { await fixture.close(); });

  /**
   * A request that `writeEffect` can accept, written through the migrator. Each call
   * creates its own city, policy package and anchor so a test can seed once per
   * actor: an event is unique per (request, version), so two events for one request
   * would collide on that key instead of exercising the statement shape.
   */
  async function seed(client: Client | PoolClient, staffId: string): Promise<Seeded> {
    const cityId = randomUUID();
    const cityVersionId = randomUUID();
    const customerId = randomUUID();
    const requestId = randomUUID();
    const policyId = randomUUID();
    const sessionId = randomUUID();
    const officeHours = JSON.stringify(Array.from({ length: 7 }, () => [[540, 1080]]));
    await client.query('SELECT pg_advisory_xact_lock(734305,1)');
    await client.query('INSERT INTO foundation.service_cities (id,code) VALUES ($1,$2)',
      [cityId, `fx-${cityId.slice(0, 8)}`]);
    await client.query(`INSERT INTO foundation.service_city_versions
      (id,city_id,version,display_name,timezone,public_contact,office_hours,reviewed_by)
      VALUES ($1,$2,1,'Synthetic writer city','Europe/Moscow','+70000000000',$3::jsonb,$4)`,
    [cityVersionId, cityId, officeHours, staffId]);
    await client.query("UPDATE foundation.service_cities SET current_version_id=$2,lifecycle='ACTIVE' WHERE id=$1",
      [cityId, cityVersionId]);
    await client.query(`INSERT INTO foundation.request_policy_packages
      (id,workflow_version,policy_revision,metadata_sha256,metadata)
      VALUES ($1,'wf-r2-p05-v1',$2,encode(sha256(convert_to('{}'::jsonb::text,'UTF8')),'hex'),'{}'::jsonb)`,
    [policyId, `fx-${policyId.slice(0, 8)}`]);
    await client.query('INSERT INTO foundation.customers(id) VALUES ($1)', [customerId]);
    await client.query(`INSERT INTO foundation.requests
      (id,customer_id,city_id,intake_city_version_id,workflow_package_id,intake_policy_revision_id,type,status)
      VALUES ($1,$2,$3,$4,$5,$5,'REPAIR','NEW')`,
    [requestId, customerId, cityId, cityVersionId, policyId]);
    await client.query(`INSERT INTO foundation.request_sessions
      (id,secret_hash,intake_city_id,intake_city_version_id,expires_at)
      VALUES ($1,$2,$3,$4,clock_timestamp() + interval '1 hour')`,
    [sessionId, randomBytes(32).toString('hex'), cityId, cityVersionId]);
    // Read back through the production accessor so the fixture cannot drift from
    // the shape writeEffect actually receives.
    const row = await requestRow(client as PoolClient, requestId, false);
    if (!row) { throw new Error('Missing request row'); }
    return { row, sessionId };
  }

  it('writes an F and a STAFF event on the P07 chain, leaving the channel column NULL', async () => {
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      for (const kind of ['F', 'STAFF'] as const) {
        const seeded = await seed(client, fixture.staffId);
        const actor: Actor = { kind, id: kind === 'F' ? seeded.sessionId : fixture.staffId };
        const eventId = randomUUID();
        await writeEffect(client, ring(), seeded.row, command(actor), eventId, randomUUID());
        const { rows: [written] } = await client.query<{ actor_type: string; channel: string | null }>(
          'SELECT actor_type,actor_channel_endpoint_id AS channel FROM foundation.request_events WHERE id=$1',
          [eventId]);
        // A non-channel actor leaves the new column NULL, which is exactly what the
        // 028 `request_events_actor_exactly_one_check` requires.
        expect(written, kind).toMatchObject({ actor_type: kind, channel: null });
      }
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('targets the 028 column for a channel actor instead of silently ignoring it', async () => {
    // The `C` statement really names the column: a fabricated endpoint id is refused
    // by the foreign key (23503), not by a missing column (42703). That distinction
    // is what proves the statement points at the right shape.
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      const seeded = await seed(client, fixture.staffId);
      const error = await writeEffect(client, ring(), seeded.row,
        command({ kind: 'C', id: randomUUID() }), randomUUID(), randomUUID())
        .then(() => null, (thrown: unknown) => thrown as { code?: string });
      expect(error?.code).toBe('23503');
      await client.query('ROLLBACK');
    } finally { client.release(); }
  });

  it('writes an F and a STAFF event on the S3 snapshot, where the 028 column does not exist', async () => {
    // The point of the case: the S3 schema has no `actor_channel_endpoint_id`, so the
    // 13-column statement cannot be used there. The writer must pick the 12-column
    // form for a non-channel actor — otherwise every existing deployment breaks.
    let configuration: ConfigurationFixture | undefined;
    try {
      configuration = await createConfigurationFixture({ profile: 'P05' });
      const { rows: [column] } = await configuration.migrator.query<{ present: boolean }>(`SELECT EXISTS (
          SELECT FROM pg_attribute WHERE attrelid='foundation.request_events'::regclass
            AND attname='actor_channel_endpoint_id' AND NOT attisdropped) AS present`);
      expect(column?.present).toBe(false);
      const client = await configuration.migrator.connect();
      try {
        await client.query('BEGIN');
        for (const kind of ['F', 'STAFF'] as const) {
          const seeded = await seed(client, configuration.reviewer);
          const actor: Actor = { kind, id: kind === 'F' ? seeded.sessionId : configuration.reviewer };
          const eventId = randomUUID();
          await writeEffect(client, ring(), seeded.row, command(actor), eventId, randomUUID());
          const { rows: [written] } = await client.query<{ actor_type: string }>(
            'SELECT actor_type FROM foundation.request_events WHERE id=$1', [eventId]);
          expect(written?.actor_type, kind).toBe(kind);
        }
        await client.query('ROLLBACK');
      } finally { client.release(); }
    } finally { await configuration?.close(); }
  });
});
