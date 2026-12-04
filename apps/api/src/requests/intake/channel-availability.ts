import type { PoolClient } from 'pg';

/**
 * P07-06 §4.4 п.6 — the ONE availability barrier of a channel connection for client
 * operations (P07-01…P07-05 gates).
 *
 * `SetChannelMaintenance` and `Suspend`/`Resume` take the EXCLUSIVE
 * `pg_advisory_xact_lock(p07_connection_lock_key(id))`; every client operation takes the
 * SHARED one before reading the state, so a client read can never observe a stale
 * `maintenance = false` and commit after maintenance was switched on.
 *
 * Precedence: an unknown connection or `state = 'SUSPENDED'` → `SUSPENDED`; otherwise
 * `coalesce(ctl.maintenance, false) = true` → `MAINTENANCE`; otherwise `OPEN`. A missing
 * `channel_connection_controls` row is read as `maintenance = false` (legacy fixtures).
 */
export type ChannelAvailabilityState = 'OPEN' | 'MAINTENANCE' | 'SUSPENDED';

export interface ChannelAvailabilityPort {
  readonly read: (client: PoolClient, connectionId: string) => Promise<ChannelAvailabilityState>;
}

export interface ConnectionGateRow {
  readonly id: string;
  readonly provider: string;
  readonly environment: string;
  readonly state: string;
  readonly maintenance: boolean;
}

/**
 * The SQL fragment every gate uses for "the connection admits client operations":
 * `LEFT JOIN … ctl` + `coalesce(ctl.maintenance, false) = false`. Exported so the gates
 * of P07-01…05 cannot drift from one another.
 */
export const CONNECTION_OPEN_SQL = `coalesce(ctl.maintenance, false) = false`;

const controlsPresentCache = new WeakMap<object, true>();

/**
 * Returns whether `foundation.channel_connection_controls` (migration 040) exists in the
 * database backing `client`. Caches only `true` per `client` so a pool client created before
 * migration 040 is applied re-checks until the table appears.
 */
export async function hasChannelConnectionControls(
  client: Pick<PoolClient, 'query'>,
): Promise<boolean> {
  if (controlsPresentCache.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    `SELECT pg_catalog.to_regclass('foundation.channel_connection_controls') IS NOT NULL AS present`,
  );
  if (row?.present === true) {
    controlsPresentCache.set(client, true);
    return true;
  }
  return false;
}

/** Reads the connection row and its maintenance flag WITHOUT locking (caller holds (2)). */
export async function readConnectionGate(client: PoolClient,
  connectionId: string): Promise<ConnectionGateRow | undefined> {
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [row] } = await client.query<ConnectionGateRow>(
    hasControls
      ? `SELECT cc.id, cc.provider, cc.environment, cc.state, coalesce(ctl.maintenance, false) AS maintenance
           FROM foundation.channel_connections cc
           LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
          WHERE cc.id = $1::uuid`
      : `SELECT cc.id, cc.provider, cc.environment, cc.state, false AS maintenance
           FROM foundation.channel_connections cc
          WHERE cc.id = $1::uuid`,
    [connectionId],
  );
  return row;
}

/** Node (2) of the P07-06 DAG, SHARED. Re-entrant within one transaction. */
export async function lockConnectionShared(client: PoolClient, connectionId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
    [connectionId]);
}

/** Node (2) of the P07-06 DAG, SHARED, for several connections in ascending order. */
export async function lockConnectionsShared(client: PoolClient, connectionIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(connectionIds)].sort()) {
    await lockConnectionShared(client, id);
  }
}

export function availabilityOf(row: ConnectionGateRow | undefined): ChannelAvailabilityState {
  if (!row || row.state !== 'ACTIVE') { return 'SUSPENDED'; }
  return row.maintenance ? 'MAINTENANCE' : 'OPEN';
}

/** `ChannelAvailability.read` (§4.4 п.6): takes (2) SHARED, then reads (5) + LEFT JOIN (6). */
export async function readChannelAvailability(client: PoolClient,
  connectionId: string): Promise<ChannelAvailabilityState> {
  await lockConnectionShared(client, connectionId);
  return availabilityOf(await readConnectionGate(client, connectionId));
}

export const ChannelAvailability: ChannelAvailabilityPort = Object.freeze({
  read: readChannelAvailability,
});
