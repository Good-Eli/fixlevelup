/**
 * P07-05 · Lock acquisition helpers following the unified P07-04 §3.4 order
 * (docs/P07-05-CONTRACT.md §4.6).
 */
import type { PoolClient } from 'pg';
import { lockIdentityKeys } from '../requests/identity/continuation.js';

function dedupeAndSortAsc(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Step 1: Acquire shared advisory locks on `connectionIds` in ascending UUID order.
 * Returns the deduplicated, sorted list of locked connection IDs.
 */
export async function lockConnectionsShared(
  client: PoolClient,
  connectionIds: readonly string[],
): Promise<string[]> {
  const sorted = dedupeAndSortAsc(connectionIds);
  for (const cid of sorted) {
    await client.query(
      'SELECT pg_catalog.pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
      [cid],
    );
  }
  return sorted;
}

/** Step 3: Lock `channel_endpoints` rows `FOR SHARE` in ascending ID order. */
export async function lockChannelEndpointsShare(
  client: PoolClient,
  endpointIds: readonly string[],
): Promise<void> {
  const sorted = dedupeAndSortAsc(endpointIds);
  if (sorted.length === 0) {
    return;
  }
  await client.query(
    `SELECT id
       FROM foundation.channel_endpoints
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC
      FOR SHARE`,
    [sorted],
  );
}

/**
 * Step 4: Lock `phone_identity_numbers` and `endpoint_bindings` rows `FOR SHARE`
 * in ascending ID order (`phone_identity_numbers` before `endpoint_bindings`, matching
 * P07-02 `number-change.ts` and `continuation.ts`).
 */
export async function lockEndpointBindingsAndPeriodsShare(
  client: PoolClient,
  identityIds: readonly string[],
  endpointIds: readonly string[],
): Promise<void> {
  const sortedIdentities = dedupeAndSortAsc(identityIds);
  const sortedEndpoints = dedupeAndSortAsc(endpointIds);

  if (sortedIdentities.length > 0) {
    await client.query(
      `SELECT id
         FROM foundation.phone_identity_numbers
        WHERE identity_id = ANY($1::uuid[])
        ORDER BY id ASC
        FOR SHARE`,
      [sortedIdentities],
    );
  }

  if (sortedEndpoints.length > 0 || sortedIdentities.length > 0) {
    await client.query(
      `SELECT id
         FROM foundation.endpoint_bindings
        WHERE endpoint_id = ANY($1::uuid[])
           OR identity_id = ANY($2::uuid[])
        ORDER BY id ASC
        FOR SHARE`,
      [sortedEndpoints, sortedIdentities],
    );
  }
}

/** Step 5: Acquire exclusive advisory locks on `identityIds` in ascending UUID order. */
export async function lockIdentitiesExclusive(
  client: PoolClient,
  identityIds: readonly string[],
): Promise<void> {
  await lockIdentityKeys(client, identityIds);
}

/** Step 7: Lock a `requests` row `FOR SHARE`. */
export async function lockRequestShare(client: PoolClient, requestId: string): Promise<void> {
  await client.query('SELECT id FROM foundation.requests WHERE id = $1::uuid FOR SHARE', [requestId]);
}

/**
 * Step 8: Lock `history_groups`, `history_group_memberships`, and
 * `identity_visibility_settings` rows `FOR SHARE` in ascending order.
 */
export async function lockGroupScopeShare(
  client: PoolClient,
  groupIds: readonly string[],
  identityIds: readonly string[],
): Promise<void> {
  const sortedGroups = dedupeAndSortAsc(groupIds);
  const sortedIdentities = dedupeAndSortAsc(identityIds);

  if (sortedGroups.length > 0) {
    await client.query(
      `SELECT id
         FROM foundation.history_groups
        WHERE id = ANY($1::uuid[])
        ORDER BY id ASC
        FOR SHARE`,
      [sortedGroups],
    );
  }

  if (sortedGroups.length > 0 || sortedIdentities.length > 0) {
    await client.query(
      `SELECT id
         FROM foundation.history_group_memberships
        WHERE group_id = ANY($1::uuid[])
           OR identity_id = ANY($2::uuid[])
        ORDER BY id ASC
        FOR SHARE`,
      [sortedGroups, sortedIdentities],
    );
  }

  if (sortedIdentities.length > 0) {
    await client.query(
      `SELECT identity_id
         FROM foundation.identity_visibility_settings
        WHERE identity_id = ANY($1::uuid[])
        ORDER BY identity_id ASC
        FOR SHARE`,
      [sortedIdentities],
    );
  }
}

export interface IdentityLockScope {
  readonly connectionIds: string[];
  readonly endpointIds: string[];
  readonly identityIds: string[];
  readonly groupIds: string[];
}

/**
 * Gathers the full connected lock scope (endpoints, connections, active group IDs,
 * and all active group member identities) for `identityIds` (§4.6).
 */
export async function gatherIdentityScope(
  client: PoolClient,
  identityIds: readonly string[],
): Promise<IdentityLockScope> {
  const uniqueIdentities = [...new Set(identityIds)];
  const connectionIds: string[] = [];
  const endpointIds: string[] = [];
  const allIdentities = [...uniqueIdentities];
  const groupIds: string[] = [];

  if (uniqueIdentities.length > 0) {
    const { rows: epRows } = await client.query<{ endpoint_id: string; connection_id: string }>(
      `SELECT DISTINCT eb.endpoint_id, ce.connection_id
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE eb.identity_id = ANY($1::uuid[])`,
      [uniqueIdentities],
    );
    for (const r of epRows) {
      endpointIds.push(r.endpoint_id);
      connectionIds.push(r.connection_id);
    }

    const { rows: grpRows } = await client.query<{ group_id: string; member_id: string }>(
      `SELECT m1.group_id, m2.identity_id AS member_id
         FROM foundation.history_group_memberships m1
         JOIN foundation.history_group_memberships m2
           ON m2.group_id = m1.group_id AND m2.left_at IS NULL
        WHERE m1.identity_id = ANY($1::uuid[])
          AND m1.left_at IS NULL`,
      [uniqueIdentities],
    );
    for (const r of grpRows) {
      groupIds.push(r.group_id);
      allIdentities.push(r.member_id);
    }

    const extraMembers = allIdentities.filter((id) => !uniqueIdentities.includes(id));
    if (extraMembers.length > 0) {
      const { rows: extraEps } = await client.query<{ endpoint_id: string; connection_id: string }>(
        `SELECT DISTINCT eb.endpoint_id, ce.connection_id
           FROM foundation.endpoint_bindings eb
           JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
          WHERE eb.identity_id = ANY($1::uuid[])`,
        [extraMembers],
      );
      for (const r of extraEps) {
        endpointIds.push(r.endpoint_id);
        connectionIds.push(r.connection_id);
      }
    }
  }

  return {
    connectionIds: dedupeAndSortAsc(connectionIds),
    endpointIds: dedupeAndSortAsc(endpointIds),
    identityIds: dedupeAndSortAsc(allIdentities),
    groupIds: dedupeAndSortAsc(groupIds),
  };
}

/**
 * Raised when candidate loading reveals `connectionId`s not covered by the
 * initial shared connection lock set (§4.6, P07-04 §3.4 item 4).
 */
export class ConnectionSetExpandedError extends Error {
  readonly requiredConnectionIds: readonly string[];

  constructor(requiredConnectionIds: readonly string[]) {
    super('Connection set expanded after initial lock acquisition');
    this.name = 'ConnectionSetExpandedError';
    this.requiredConnectionIds = dedupeAndSortAsc(requiredConnectionIds);
  }
}

/**
 * Checks that every ID in `requiredConnectionIds` is present in `lockedConnectionIds`;
 * throws `ConnectionSetExpandedError` otherwise.
 */
export function assertConnectionLocksCover(
  lockedConnectionIds: readonly string[],
  requiredConnectionIds: readonly string[],
): void {
  const locked = new Set(lockedConnectionIds);
  for (const cid of requiredConnectionIds) {
    if (!locked.has(cid)) {
      throw new ConnectionSetExpandedError([...lockedConnectionIds, ...requiredConnectionIds]);
    }
  }
}

const SAVEPOINT_NAME_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * Executes `work` under shared connection locks, rolling back to a savepoint and
 * retrying if `work` throws `ConnectionSetExpandedError` (§4.6, P07-04 §3.4 item 4).
 */
export async function withStableConnectionLocks<T>(
  client: PoolClient,
  initialConnectionIds: readonly string[],
  work: (lockedConnectionIds: readonly string[]) => Promise<T>,
  options?: {
    readonly maxAttempts?: number | undefined;
    readonly savepointName?: string | undefined;
  },
): Promise<T> {
  const maxAttempts = options?.maxAttempts ?? 4;
  const savepoint = options?.savepointName ?? 'p07_notif_conn_lock';
  if (!SAVEPOINT_NAME_RE.test(savepoint)) {
    throw new Error('Invalid savepoint name');
  }
  let connectionIds = dedupeAndSortAsc(initialConnectionIds);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const locked = await lockConnectionsShared(client, connectionIds);
      const result = await work(locked);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
      if (error instanceof ConnectionSetExpandedError && attempt + 1 < maxAttempts) {
        connectionIds = dedupeAndSortAsc([...connectionIds, ...error.requiredConnectionIds]);
        continue;
      }
      throw error;
    }
  }

  throw new ConnectionSetExpandedError(connectionIds);
}
