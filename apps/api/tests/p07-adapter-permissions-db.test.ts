/**
 * P07-ADAPTER-CORE · reversible endpoint permissions and their consumers
 * (docs/P07-ADAPTER-CONTRACT.md §5.2, §8.4).
 *
 * `foundation.channel_permission_events` is an append-only, strictly monotonic journal and
 * `foundation.channel_endpoint_permissions` its single-row projection. The suite proves the
 * three properties the contract names — reversibility `ALLOWED ↔ DENIED`, monotonicity of
 * `(source_epoch, occurred_at)` and the rule that blocking a bot NEVER revokes the endpoint —
 * plus the pre-`044` compatibility of every consumer (`to_regclass(...) IS NOT NULL`), the
 * `ChannelLinkPorts.permits` semantics of TG/MAX vs VK, the routing/settings integration and
 * the `sendResult.retryAfterMs` pass-through of `OutboxStore`.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestOutboxStore } from './p07-05-test-helpers.js';
import {
  channelLinkPermits, hasChannelEndpointPermissions as hasPermitsTable,
} from '../src/requests/intake/channel-link.js';
import {
  checkPrimaryCommunicationRight, endpointPermissionBlocks, hasChannelEndpointPermissions,
  listMessengersWithCommunicationRight, permissionFilterSql, selectPrimaryEndpoint,
} from '../src/notifications/routing.js';
import { listMessengersWithCommunicationRight as listSettingsMessengers } from '../src/notifications/settings.js';
import {
  bindEndpoint, createConnection, createEndpoint, createIdentity, createProof, sqlStateOf,
} from './p07-fixture.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';

const HEAD = '20261208000100_p07_channel_adapter_runtime';

p07DatabaseIntegration('P07-ADAPTER-CORE endpoint permissions', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); }, 120_000);
  afterAll(async () => { await fixture.close(); });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return fixture.asRuntime(run);
  }

  /** One append-only permission event plus its projection, exactly as the adapter writes them. */
  async function recordPermission(input: {
    connectionId: string; endpointId: string;
    state: 'ALLOWED' | 'DENIED';
    sourceKind: 'WEBHOOK_ALLOW' | 'WEBHOOK_DENY' | 'SEND_BLOCKED_403' | 'LIVE_PROBE';
    epoch: bigint; occurredAt?: string;
  }): Promise<{ eventId: string }> {
    return asRuntime(async (client) => {
      const eventId = await insertEvent(client, input);
      // The projection is written FROM the event row: the composite FK compares the exact
      // `occurred_at` tuple, and a JS `Date` would truncate its microseconds.
      await client.query(`INSERT INTO foundation.channel_endpoint_permissions
        (endpoint_id,connection_id,permission_state,source_epoch,occurred_at,row_version,last_event_id)
        SELECT $1,$2,e.permission_state,e.source_epoch,e.occurred_at,$3,e.id
          FROM foundation.channel_permission_events e WHERE e.id=$4
        ON CONFLICT (endpoint_id) DO UPDATE SET
          permission_state=EXCLUDED.permission_state,
          source_epoch=EXCLUDED.source_epoch,
          occurred_at=EXCLUDED.occurred_at,
          row_version=foundation.channel_endpoint_permissions.row_version+1,
          last_event_id=EXCLUDED.last_event_id`,
      [input.endpointId, input.connectionId, 1, eventId]);
      return { eventId };
    });
  }

  /** One journal row only; the caller projects it or uses it as the target of an UPDATE. */
  async function insertEvent(client: PoolClient, input: {
    connectionId: string; endpointId: string; state: 'ALLOWED' | 'DENIED';
    sourceKind: 'WEBHOOK_ALLOW' | 'WEBHOOK_DENY' | 'SEND_BLOCKED_403' | 'LIVE_PROBE';
    epoch: bigint; occurredAt?: string;
  }): Promise<string> {
    const eventId = randomUUID();
    await client.query(`INSERT INTO foundation.channel_permission_events
      (id,connection_id,endpoint_id,permission_state,source_kind,source_epoch,occurred_at)
      VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz,clock_timestamp()))`,
    [eventId, input.connectionId, input.endpointId, input.state, input.sourceKind, input.epoch,
      input.occurredAt ?? null]);
    return eventId;
  }

  /** One ACTIVE TG account with an open number period and a matching proof. */
  async function seedAccount(provider: ConnectionRow['provider']): Promise<{
    connection: ConnectionRow; endpointId: string; identityId: string; bindingId: string;
  }> {
    const connection = await createConnection(fixture.migrator, { provider });
    const endpointId = await createEndpoint(fixture.migrator, connection, `perm-${randomUUID().slice(0, 8)}`);
    const identity = await createIdentity(fixture.migrator);
    const bindingId = await bindEndpoint(fixture.migrator, {
      endpointId, identityId: identity.identityId, provider });
    await createProof(fixture.migrator, {
      connection, endpointId, digest: identity.digest, method: 'SYNTHETIC_TEST' });
    return { connection, endpointId, identityId: identity.identityId, bindingId };
  }

  it('reverses ALLOWED <-> DENIED without ever revoking the endpoint', async () => {
    const account = await seedAccount('TG');
    const stateOf = async (): Promise<{ endpoint_state: string; permission_state: string | null;
      source_epoch: string; row_version: string }> => {
      const { rows: [row] } = await fixture.migrator.query<{ endpoint_state: string;
        permission_state: string | null; source_epoch: string; row_version: string }>(`SELECT
        ce.state AS endpoint_state, cep.permission_state, cep.source_epoch::text, cep.row_version::text
        FROM foundation.channel_endpoints ce
        LEFT JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id=ce.id
        WHERE ce.id=$1`, [account.endpointId]);
      if (row === undefined) { throw new Error('Missing endpoint'); }
      return row;
    };
    expect(await stateOf()).toEqual({ endpoint_state: 'ACTIVE', permission_state: null,
      source_epoch: null, row_version: null });

    // ALLOWED -> DENIED -> ALLOWED, each with a strictly greater (source_epoch, occurred_at).
    await recordPermission({ ...account, connectionId: account.connection.id, state: 'ALLOWED',
      sourceKind: 'WEBHOOK_ALLOW', epoch: 1_000n });
    expect(await stateOf()).toMatchObject({ endpoint_state: 'ACTIVE', permission_state: 'ALLOWED',
      source_epoch: '1000', row_version: '1' });
    const denied = await recordPermission({ connectionId: account.connection.id,
      endpointId: account.endpointId, state: 'DENIED', sourceKind: 'WEBHOOK_DENY', epoch: 2_000n });
    expect(await stateOf()).toMatchObject({ endpoint_state: 'ACTIVE', permission_state: 'DENIED',
      source_epoch: '2000', row_version: '2' });
    // The bot block never touches `channel_endpoints.state`: it stays ACTIVE.
    const { rows: [endpoint] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_endpoints WHERE id=$1', [account.endpointId]);
    expect(endpoint?.state).toBe('ACTIVE');
    await recordPermission({ connectionId: account.connection.id, endpointId: account.endpointId,
      state: 'ALLOWED', sourceKind: 'WEBHOOK_ALLOW', epoch: 3_000n });
    expect(await stateOf()).toMatchObject({ endpoint_state: 'ACTIVE', permission_state: 'ALLOWED',
      source_epoch: '3000', row_version: '3' });

    // The journal kept all three events: reversibility is history, not an update in place.
    const { rows: events } = await fixture.migrator.query<{ permission_state: string;
      source_epoch: string }>(`SELECT permission_state, source_epoch::text FROM
      foundation.channel_permission_events WHERE endpoint_id=$1 ORDER BY source_epoch`,
    [account.endpointId]);
    expect(events).toEqual([
      { permission_state: 'ALLOWED', source_epoch: '1000' },
      { permission_state: 'DENIED', source_epoch: '2000' },
      { permission_state: 'ALLOWED', source_epoch: '3000' },
    ]);
    // The projection points at the last event and its (epoch, occurred_at).
    const { rows: [journalLast] } = await fixture.migrator.query<{ id: string; occurred_at: string;
      source_epoch: string }>(`SELECT id, occurred_at, source_epoch::text FROM
      foundation.channel_permission_events WHERE endpoint_id=$1
      ORDER BY source_epoch DESC LIMIT 1`, [account.endpointId]);
    const { rows: [projection] } = await fixture.migrator.query<{ last_event_id: string;
      occurred_at: string; source_epoch: string }>(`SELECT last_event_id, occurred_at, source_epoch::text
      FROM foundation.channel_endpoint_permissions WHERE endpoint_id=$1`, [account.endpointId]);
    expect(projection).toEqual({ last_event_id: journalLast?.id,
      occurred_at: journalLast?.occurred_at, source_epoch: journalLast?.source_epoch });
    // The last event of this endpoint is the ALLOWED one written above (epoch 3000).
    expect(journalLast?.source_epoch).toBe('3000');
    expect(denied.eventId).toBeTruthy();
  });

  it('enforces the strict monotonicity of (source_epoch, occurred_at)', async () => {
    const account = await seedAccount('TG');
    const base = Date.now();
    const at = (offsetSeconds: number): string => new Date(base + offsetSeconds * 1000).toISOString();
    await recordPermission({ connectionId: account.connection.id, endpointId: account.endpointId,
      state: 'ALLOWED', sourceKind: 'WEBHOOK_ALLOW', epoch: 5_000n, occurredAt: at(-60) });

    const update = `UPDATE foundation.channel_endpoint_permissions
      SET permission_state=$2, source_epoch=$3, occurred_at=$4, row_version=$5, last_event_id=$6
      WHERE endpoint_id=$1`;
    /** Inserts the journal row an attempted UPDATE will point at, so only the guard can reject it. */
    const targetEvent = (state: 'ALLOWED' | 'DENIED', epoch: bigint, occurredAt: string,
      sourceKind: 'WEBHOOK_ALLOW' | 'WEBHOOK_DENY' | 'SEND_BLOCKED_403' | 'LIVE_PROBE' = 'WEBHOOK_DENY'):
      Promise<string> => fixture.basis((client) => insertEvent(client, {
        connectionId: account.connection.id, endpointId: account.endpointId,
        state, sourceKind, epoch, occurredAt }));
    const attempt = async (label: string, state: 'ALLOWED' | 'DENIED', epoch: bigint,
      occurredAt: string, rowVersion: number, code = '23514'): Promise<void> => {
      const eventId = await targetEvent(state, epoch, occurredAt);
      expect(await sqlStateOf(() => fixture.basis((client) => client.query(update,
        [account.endpointId, state, epoch, occurredAt, rowVersion, eventId]))), label).toBe(code);
    };

    // Same epoch with a LATER `occurred_at` is a legal forward step (the tuple grows).
    const forward = await targetEvent('ALLOWED', 5_000n, at(60), 'WEBHOOK_ALLOW');
    await expect(fixture.basis((client) => client.query(update,
      [account.endpointId, 'ALLOWED', 5_000n, at(60), 2, forward]))).resolves.toBeDefined();
    // A later epoch with an EARLIER `occurred_at` is legal too: the epoch dominates the tuple.
    const laterEpoch = await targetEvent('DENIED', 6_000n, at(-600));
    await expect(fixture.basis((client) => client.query(update,
      [account.endpointId, 'DENIED', 6_000n, at(-600), 3, laterEpoch]))).resolves.toBeDefined();

    // The exact same tuple is refused (the comparison is `<=`).
    await attempt('same tuple', 'DENIED', 6_000n, at(-600), 4);
    // A lower epoch with a NEWER `occurred_at` is stale: the epoch dominates.
    await attempt('stale epoch', 'DENIED', 4_000n, at(600), 4);
    // A row_version jump is refused even when the tuple itself is newer.
    await attempt('row_version jump', 'ALLOWED', 7_000n, at(300), 6);
    // row_version must also not be reused.
    await attempt('row_version reuse', 'ALLOWED', 8_000n, at(360), 3);

    // Identity columns are immutable and the projection cannot be deleted.
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      'UPDATE foundation.channel_endpoint_permissions SET connection_id=$2 WHERE endpoint_id=$1',
      [account.endpointId, randomUUID()])))).toBe('23514');
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      'DELETE FROM foundation.channel_endpoint_permissions WHERE endpoint_id=$1', [account.endpointId]))))
      .toBe('23514');
    // The journal itself is append-only.
    const { rows: [firstEvent] } = await fixture.migrator.query<{ id: string }>(
      'SELECT id FROM foundation.channel_permission_events WHERE endpoint_id=$1 ORDER BY source_epoch LIMIT 1',
      [account.endpointId]);
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      `UPDATE foundation.channel_permission_events SET permission_state='DENIED' WHERE id=$1`,
      [firstEvent?.id])))).toBe('23514');
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(
      'DELETE FROM foundation.channel_permission_events WHERE id=$1', [firstEvent?.id])))).toBe('23514');
    // The projection is a single row per endpoint and must name an event of the same endpoint.
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(`INSERT INTO
      foundation.channel_endpoint_permissions
      (endpoint_id,connection_id,permission_state,source_epoch,occurred_at,row_version,last_event_id)
      VALUES ($1,$2,'ALLOWED',1,clock_timestamp(),1,$3)`,
    [account.endpointId, account.connection.id, firstEvent?.id])))).toBe('23505');
    expect(await sqlStateOf(() => fixture.basis((client) => client.query(`INSERT INTO
      foundation.channel_endpoint_permissions
      (endpoint_id,connection_id,permission_state,source_epoch,occurred_at,row_version,last_event_id)
      VALUES ($1,$2,'ALLOWED',1,clock_timestamp(),1,$3)`,
    [randomUUID(), account.connection.id, firstEvent?.id])))).toBe('23514');
  }, 60_000);

  it('keeps the ChannelLinkPorts.permits semantics of TG/MAX vs VK', async () => {
    const tg = await seedAccount('TG');
    const vk = await seedAccount('VK');
    const max = await seedAccount('MAX');
    const permits = (account: { connection: ConnectionRow; endpointId: string },
      provider: ConnectionRow['provider']): Promise<{ platform: boolean; optIn: boolean }> =>
      asRuntime((client) => channelLinkPermits(client, {
        provider, connectionId: account.connection.id, endpointId: account.endpointId,
        requestId: randomUUID(),
      }));

    // Absence of a row is `optIn = true` for TG/MAX (the client started the dialogue) and
    // `false` for VK (only an explicit ALLOWED row permits).
    expect(await permits(tg, 'TG')).toEqual({ platform: true, optIn: true });
    expect(await permits(max, 'MAX')).toEqual({ platform: true, optIn: true });
    expect(await permits(vk, 'VK')).toEqual({ platform: true, optIn: false });

    await recordPermission({ connectionId: vk.connection.id, endpointId: vk.endpointId,
      state: 'ALLOWED', sourceKind: 'LIVE_PROBE', epoch: 10n });
    expect(await permits(vk, 'VK')).toEqual({ platform: true, optIn: true });
    await recordPermission({ connectionId: vk.connection.id, endpointId: vk.endpointId,
      state: 'DENIED', sourceKind: 'SEND_BLOCKED_403', epoch: 20n });
    expect(await permits(vk, 'VK')).toEqual({ platform: true, optIn: false });

    await recordPermission({ connectionId: tg.connection.id, endpointId: tg.endpointId,
      state: 'DENIED', sourceKind: 'SEND_BLOCKED_403', epoch: 30n });
    expect(await permits(tg, 'TG')).toEqual({ platform: true, optIn: false });
    await recordPermission({ connectionId: tg.connection.id, endpointId: tg.endpointId,
      state: 'ALLOWED', sourceKind: 'WEBHOOK_ALLOW', epoch: 40n });
    expect(await permits(tg, 'TG')).toEqual({ platform: true, optIn: true });

    // A connection in maintenance is a non-terminal pause: `platform` is false, `optIn` unaffected.
    // The controls guard requires `row_version` to grow by exactly one on every update.
    await fixture.migrator.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=true, maintenance_reason='synthetic', row_version=row_version+1
      WHERE connection_id=$1`, [tg.connection.id]);
    expect(await permits(tg, 'TG')).toEqual({ platform: false, optIn: true });
    // Restore the reviewed state so later cases see an ACTIVE connection.
    await fixture.migrator.query(`UPDATE foundation.channel_connection_controls
      SET maintenance=false, maintenance_reason=NULL, row_version=row_version+1
      WHERE connection_id=$1`, [tg.connection.id]);
    expect(await permits(tg, 'TG')).toEqual({ platform: true, optIn: true });
  });

  it('routes and settings drop only the blocked endpoints, and blocking is terminal for the right', async () => {
    const tg = await seedAccount('TG');
    const vk = await seedAccount('VK');
    // The list consumers need an ACTIVE binding with `cross_channel_mode = 'ALLOWED'`; the
    // fixture binds TG that way, and VK is re-pointed to `CUSTOMER_CONSENT` only if needed.
    const listOf = async (identityId: string): Promise<readonly string[]> =>
      asRuntime(async (client) => (await listMessengersWithCommunicationRight(client, identityId))
        .map((row) => row.endpointId));
    const settingsListOf = async (identityId: string): Promise<readonly string[]> =>
      asRuntime(async (client) => (await listSettingsMessengers(client, identityId))
        .map((row) => row.endpointId));

    // A DENIED row removes the TG endpoint from both lists.
    expect(await listOf(tg.identityId)).toContain(tg.endpointId);
    expect(await settingsListOf(tg.identityId)).toContain(tg.endpointId);
    await recordPermission({ connectionId: tg.connection.id, endpointId: tg.endpointId,
      state: 'DENIED', sourceKind: 'SEND_BLOCKED_403', epoch: 100n });
    expect(await listOf(tg.identityId)).not.toContain(tg.endpointId);
    expect(await settingsListOf(tg.identityId)).not.toContain(tg.endpointId);
    // ... and an ALLOWED row brings it back (reversibility through the consumer).
    await recordPermission({ connectionId: tg.connection.id, endpointId: tg.endpointId,
      state: 'ALLOWED', sourceKind: 'WEBHOOK_ALLOW', epoch: 200n });
    expect(await listOf(tg.identityId)).toContain(tg.endpointId);

    // VK is blocked by the ABSENCE of an ALLOWED row.
    expect(await listOf(vk.identityId)).not.toContain(vk.endpointId);

    // `selectPrimaryEndpoint` Query 1 attaches the permission state, and the right check turns
    // it into `BLOCKED` without touching the endpoint.
    const selected = await asRuntime((client) => selectPrimaryEndpoint(client, {
      connectionId: tg.connection.id, endpointId: tg.endpointId, identityId: tg.identityId }));
    expect(selected?.permissionState).toBe('ALLOWED');
    await recordPermission({ connectionId: tg.connection.id, endpointId: tg.endpointId,
      state: 'DENIED', sourceKind: 'WEBHOOK_DENY', epoch: 300n });
    const blocked = await asRuntime((client) => selectPrimaryEndpoint(client, {
      connectionId: tg.connection.id, endpointId: tg.endpointId, identityId: tg.identityId }));
    expect(blocked?.permissionState).toBe('DENIED');
    expect(await asRuntime((client) => checkPrimaryCommunicationRight(client, blocked ?? {
      bindingState: 'ACTIVE', endpointState: 'ACTIVE', connectionState: 'ACTIVE', provider: 'TG',
      permissionState: null,
    }, null))).toBe('BLOCKED');
    const { rows: [endpoint] } = await fixture.migrator.query<{ state: string }>(
      'SELECT state FROM foundation.channel_endpoints WHERE id=$1', [tg.endpointId]);
    expect(endpoint?.state).toBe('ACTIVE');
    // The same endpoint without a permission row is not blocked for TG.
    expect(await asRuntime((client) => checkPrimaryCommunicationRight(client, {
      bindingState: 'ACTIVE', endpointState: 'ACTIVE', connectionState: 'ACTIVE', provider: 'TG',
      permissionState: null,
    }, null))).toBe('OK');
    // VK without an ALLOWED row is blocked even though nothing is DENIED.
    expect(endpointPermissionBlocks('VK', null)).toBe(true);
    expect(endpointPermissionBlocks('VK', 'ALLOWED')).toBe(false);
    expect(endpointPermissionBlocks('TG', null)).toBe(false);
    expect(endpointPermissionBlocks('MAX', 'DENIED')).toBe(true);
    // The SQL predicate names the same rule for the set-based consumers.
    expect(permissionFilterSql('ce.id')).toContain("cep.permission_state = 'ALLOWED'");
    expect(permissionFilterSql('ce.id')).toContain("cep.permission_state = 'DENIED'");
  }, 60_000);

  it('keeps the pre-044 behaviour when the permission table does not exist', async () => {
    const capped = await startP07Database({ stopBefore: HEAD });
    try {
      const { rows: [probe] } = await capped.migrator.query<{ present: boolean }>(
        "SELECT to_regclass('foundation.channel_endpoint_permissions') IS NULL AS present");
      expect(probe?.present).toBe(true);
      const connection = await createConnection(capped.migrator, { provider: 'VK' });
      const endpointId = await createEndpoint(capped.migrator, connection, `pre044-${randomUUID().slice(0, 8)}`);
      const identity = await createIdentity(capped.migrator);
      await bindEndpoint(capped.migrator, { endpointId, identityId: identity.identityId, provider: 'VK' });
      await createProof(capped.migrator, { connection, endpointId, digest: identity.digest });
      // Every consumer answers the historical value, so a pre-`044` database keeps working.
      expect(await capped.asRuntime((client) => hasChannelEndpointPermissions(client))).toBe(false);
      expect(await capped.asRuntime((client) => hasPermitsTable(client))).toBe(false);
      expect(await capped.asRuntime((client) => channelLinkPermits(client, {
        provider: 'VK', connectionId: connection.id, endpointId, requestId: randomUUID(),
      }))).toEqual({ platform: true, optIn: true });
      expect(await capped.asRuntime((client) => checkPrimaryCommunicationRight(client, {
        bindingState: 'ACTIVE', endpointState: 'ACTIVE', connectionState: 'ACTIVE', provider: 'VK',
        permissionState: null,
      }, null))).toBe('OK');
      expect(await capped.asRuntime(async (client) =>
        (await listMessengersWithCommunicationRight(client, identity.identityId)).length)).toBe(0);
    } finally { await capped.close(); }
  }, 60_000);

  it('passes the adapter 429 retry_after hint into the outbox schedule, clamped to 300s', async () => {
    const store = createTestOutboxStore(fixture.runtime);
    const eventType = `P07_RETRY_AFTER_${randomUUID().slice(0, 8)}`;
    const seed = async (): Promise<string> => {
      const id = randomUUID();
      await fixture.basis((client) => client.query(`INSERT INTO foundation.outbox_events
        (id,event_id,event_type,payload) VALUES ($1,$2,$3,$4::jsonb)`,
      [id, randomUUID(), eventType, JSON.stringify({ synthetic: true })]));
      return id;
    };
    const retriedDelay = async (hint: number | null): Promise<number> => {
      const id = await seed();
      const lease = await store.claim(randomUUID(), [eventType]);
      if (lease === undefined || lease.id !== id) {
        // Another seeded row may be claimed first: retry until this one is ours.
        throw new Error('Unexpected outbox claim');
      }
      expect(await store.retry(lease, hint)).toBe(true);
      const { rows: [row] } = await fixture.migrator.query<{ delay_ms: string }>(`SELECT
        round(extract(epoch FROM (next_attempt_at - clock_timestamp())) * 1000)::text AS delay_ms
        FROM foundation.outbox_events WHERE id=$1`, [id]);
      return Number(row?.delay_ms);
    };
    // A hint above the exponential default (1 s at the first attempt) wins.
    expect(await retriedDelay(120_000)).toBeGreaterThanOrEqual(119_000);
    // A hint above the ceiling is clamped to 300 s.
    const clamped = await retriedDelay(10_000_000);
    expect(clamped).toBeLessThanOrEqual(301_000);
    expect(clamped).toBeGreaterThanOrEqual(299_000);
    // A missing hint leaves the 1 s exponential default in place.
    expect(await retriedDelay(null)).toBeLessThanOrEqual(2_000);
  }, 60_000);
});
