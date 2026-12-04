/**
 * P07-04a/04b · Group history list projection (`ReadGroupHistory`) with opaque
 * `requestHandle` per item (docs/P07-04-CONTRACT.md §5.2, §6.2, §8).
 */
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { GroupHistoryItem, GroupHistoryPage, P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { sealClientHandle } from '../../requests/crypto/client-handle.js';
import type { KeyringConfig } from '../../requests/crypto/keyring.js';
import { clientStatusOf } from '../../requests/history/status.js';
import { P07_HISTORY_DEFAULT_LIMIT, readCursor, readLimit, writeCursor } from '../../requests/history/store.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { touchIdentityActivity } from '../../requests/intake/channel.js';
import {
  activeBindingCrossBasisSql,
  authorizeClientRead,
  loadGroupComposition,
  lockReaderContext,
  peekReaderIdentity,
} from '../access/authorize.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

export class LockSetChangedError extends Error {
  constructor(
    readonly extraConnIds: readonly string[],
    readonly extraIdentityIds: readonly string[],
  ) {
    super('Lock set expanded during transaction');
    this.name = 'LockSetChangedError';
  }
}

export async function readGroupHistoryWithPool(
  pool: Pick<Pool, 'connect'>,
  ports: {
    readonly ring: KeyringConfig;
    readonly gate: RevocationRuntimeGate;
  },
  input: {
    readonly context: P07ChannelContext;
    readonly cursor: string | null;
    readonly limit?: number;
    readonly extraSeed?: {
      readonly connIds: readonly string[];
      readonly identityIds: readonly string[];
    };
  },
): Promise<GroupHistoryPage> {
  const extraConnIds = new Set<string>();
  const extraIdentityIds = new Set<string>();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');
      const page = await readGroupHistory(client, ports, {
        ...input,
        ...(attempt > 0
          ? {
              extraSeed: {
                connIds: [...extraConnIds],
                identityIds: [...extraIdentityIds],
              },
            }
          : {}),
      });
      await client.query('COMMIT');
      return page;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof LockSetChangedError && attempt === 0) {
        for (const id of error.extraConnIds) { extraConnIds.add(id); }
        for (const id of error.extraIdentityIds) { extraIdentityIds.add(id); }
        continue;
      }
      if (error instanceof LockSetChangedError) {
        return deny('CONFLICT');
      }
      throw error;
    } finally {
      client.release();
    }
  }
  return deny('CONFLICT');
}

const EXPECTED_ACCESS_DENIALS = new Set([
  'NOT_FOUND',
  'FORBIDDEN',
  'BINDING_REVOKED',
  'HISTORY_NOT_AVAILABLE',
]);

function computeHistoryVisibilityDigest(parts: {
  readonly identityId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly crossBasis: string | null;
  readonly compositionVersion: string;
  readonly d25EdgeIds: readonly string[];
  readonly memberCrossBases: readonly {
    readonly identityId: string;
    readonly bindingId: string;
    readonly bindingVersion: number;
    readonly crossBasis: string | null;
  }[];
  readonly unresolvedScopes: readonly {
    readonly scopeKind: string;
    readonly scopeId: string;
  }[];
}): string {
  const hash = createHash('sha256');
  hash.update('p07/history-vis/v2:');
  hash.update(JSON.stringify(parts));
  return hash.digest('hex');
}

export async function readGroupHistory(
  client: PoolClient,
  ports: {
    readonly ring: KeyringConfig;
    readonly gate: RevocationRuntimeGate;
  },
  input: {
    readonly context: P07ChannelContext;
    readonly cursor: string | null;
    readonly limit?: number;
    readonly extraSeed?: {
      readonly connIds: readonly string[];
      readonly identityIds: readonly string[];
    };
  },
): Promise<GroupHistoryPage> {
  const limit = readLimit(input.limit ?? P07_HISTORY_DEFAULT_LIMIT);
  await ports.gate.assertRuntimeReady(client);

  // Lock-free discovery of reader, group members, my_d25, and candidate origin hints (§3.4).
  const readerHint = await peekReaderIdentity(client, input.context);
  const { rows: groupMemberRows } = await client.query<{ identity_id: string }>(`
    SELECT m.identity_id
      FROM foundation.history_group_memberships rm
      JOIN foundation.history_group_memberships m ON m.group_id = rm.group_id
     WHERE rm.identity_id = $1::uuid AND rm.left_at IS NULL AND m.left_at IS NULL`,
  [readerHint.identityId]);

  const { rows: myD25HintRows } = await client.query<{ prior_identity_id: string }>(`
    WITH RECURSIVE my_d25(identity_id, depth) AS (
      SELECT $1::uuid, 0
      UNION
      SELECT d.prior_identity_id, m.depth + 1
        FROM my_d25 m
        JOIN foundation.identity_continuations d
          ON d.identity_id = m.identity_id AND d.rule = 'B31' AND d.prior_identity_id IS NOT NULL
       WHERE m.depth < 33
    )
    SELECT DISTINCT identity_id AS prior_identity_id
      FROM my_d25
     WHERE depth > 0`,
  [readerHint.identityId]);

  const candidateIdentityHints = [...new Set([
    readerHint.identityId,
    ...groupMemberRows.map((r) => r.identity_id),
    ...myD25HintRows.map((r) => r.prior_identity_id),
  ])];

  const { rows: originHints } = await client.query<{
    connection_id: string;
    identity_id: string;
  }>(`
    SELECT DISTINCT o.connection_id, o.identity_id
      FROM foundation.request_channel_origins o
     WHERE o.identity_id = ANY($1::uuid[])`,
  [candidateIdentityHints]);

  const connSet = new Set<string>([
    input.context.connectionId,
    ...originHints.map((r) => r.connection_id),
    ...(input.extraSeed?.connIds ?? []),
  ]);
  const idSet = new Set<string>([
    ...candidateIdentityHints,
    ...originHints.map((r) => r.identity_id),
    ...(input.extraSeed?.identityIds ?? []),
  ]);

  const extraConnectionIds = [...connSet].filter((id) => id !== input.context.connectionId).sort();
  const extraIdentityIds = [...idSet].sort();

  // Steps 1, 3/4, 5, 6 monotonically (no SAVEPOINT: if lock set expands, caller rolls back entire TX).
  const reader = await lockReaderContext(client, ports.gate, input.context, {
    extraConnectionIds,
    extraIdentityIds,
  });
  const lockedConnIds = new Set<string>([reader.connectionId, ...extraConnectionIds]);
  const lockedIdentityIds = new Set<string>([reader.identityId, ...extraIdentityIds]);

  const loopScope = {
    identityId: reader.identityId,
    bindingId: reader.bindingId,
    mode: reader.mode,
    limit,
  };
  const position = readCursor(input.cursor, loopScope);

  // Step 7: Lock candidate requests FOR SHARE in ascending id order before Step 8.
  const { rows: lockedReqRows } = await client.query<{
    request_id: string;
    origin_connection_id: string;
    origin_identity_id: string;
  }>(`
    WITH RECURSIVE my_d25(identity_id, depth) AS (
      SELECT $1::uuid, 0
      UNION
      SELECT d.prior_identity_id, m.depth + 1
        FROM my_d25 m
        JOIN foundation.identity_continuations d
          ON d.identity_id = m.identity_id AND d.rule = 'B31' AND d.prior_identity_id IS NOT NULL
       WHERE m.depth < 33
    )
    SELECT r.id AS request_id,
           o.connection_id AS origin_connection_id,
           o.identity_id AS origin_identity_id
      FROM foundation.requests r
      JOIN foundation.request_channel_origins o ON o.request_id = r.id
     WHERE ($2::timestamptz IS NULL OR (r.created_at, r.public_number) < ($2::timestamptz, $3::bigint))
       AND (
         o.identity_id = $1::uuid
         OR EXISTS (
           SELECT 1
             FROM foundation.history_group_memberships rm
             JOIN foundation.history_group_memberships om ON om.group_id = rm.group_id
            WHERE rm.identity_id = $1::uuid AND rm.left_at IS NULL
              AND om.identity_id = o.identity_id AND om.left_at IS NULL
         )
         OR o.identity_id IN (SELECT identity_id FROM my_d25 WHERE depth > 0)
       )
     ORDER BY r.id ASC
     FOR SHARE OF r`,
  [reader.identityId, position?.createdAt ?? null, position?.publicNumber ?? null]);

  // Step 8: Load group composition, verify lock set completeness, then lock settings.
  const group = await loadGroupComposition(client, reader.identityId);
  const neededConnIds = lockedReqRows.map((r) => r.origin_connection_id);
  const neededIdentityIds = [
    reader.identityId,
    ...(group ? group.members.map((m) => m.identityId) : []),
    ...lockedReqRows.map((r) => r.origin_identity_id),
  ];
  const missingConn = neededConnIds.filter((id) => !lockedConnIds.has(id));
  const missingId = neededIdentityIds.filter((id) => !lockedIdentityIds.has(id));
  if (missingConn.length > 0 || missingId.length > 0) {
    throw new LockSetChangedError(missingConn, missingId);
  }
  const lockedReqIds = lockedReqRows.map((r) => r.request_id);

  // Lock identity_visibility_settings FOR SHARE in ascending identity_id order (Step 8).
  await client.query(`
    SELECT identity_id
      FROM foundation.identity_visibility_settings
     WHERE identity_id = ANY($1::uuid[])
     ORDER BY identity_id ASC
     FOR SHARE`,
  [[...lockedIdentityIds].sort()]);

  const compositionVersion = group
    ? `${group.groupId}:${String(group.stateVersion)}`
    : 'NO_GROUP';

  const { rows: d25Rows } = await client.query<{ id: string }>(`
    WITH RECURSIVE my_d25(identity_id, edge_id, depth) AS (
      SELECT $1::uuid, NULL::uuid, 0
      UNION
      SELECT d.prior_identity_id, d.id, m.depth + 1
        FROM my_d25 m
        JOIN foundation.identity_continuations d
          ON d.identity_id = m.identity_id AND d.rule = 'B31' AND d.prior_identity_id IS NOT NULL
       WHERE m.depth < 33
    )
    SELECT DISTINCT edge_id::text AS id
      FROM my_d25
     WHERE edge_id IS NOT NULL
     ORDER BY id ASC`,
  [reader.identityId]);

  const memberIds = group ? group.members.map((m) => m.identityId) : [reader.identityId];
  const membershipIds = group ? group.members.map((m) => m.membershipId) : [];

  const { rows: memberCrossRows } = await client.query<{
    identity_id: string;
    id: string;
    binding_version: number;
    cross_basis: string | null;
  }>(`
    WITH active_bindings AS (${await activeBindingCrossBasisSql(client)})
    SELECT identity_id, id, binding_version, cross_basis
      FROM active_bindings
     WHERE identity_id = ANY($1::uuid[])
     ORDER BY identity_id ASC, id ASC`,
  [memberIds]);

  const { rows: unresolvedRows } = await client.query<{
    scope_kind: string;
    scope_id: string;
  }>(`
    SELECT scope_kind, scope_id::text AS scope_id
      FROM foundation.restore_unresolved_scopes
     WHERE (scope_kind = 'SETTINGS' AND scope_id = ANY($1::uuid[]))
        OR (scope_kind = 'MEMBERSHIP' AND scope_id = ANY($2::uuid[]))
        OR (scope_kind = 'BINDING' AND scope_id IN (
          SELECT id FROM foundation.endpoint_bindings WHERE identity_id = ANY($1::uuid[])
        ))
        OR (scope_kind = 'CONSENT' AND scope_id IN (
          SELECT b.cross_channel_consent_id
            FROM foundation.endpoint_bindings b
           WHERE b.identity_id = ANY($1::uuid[]) AND b.cross_channel_consent_id IS NOT NULL
        ))
     ORDER BY scope_kind ASC, scope_id ASC`,
  [memberIds, membershipIds]);

  const visibilityDigest = computeHistoryVisibilityDigest({
    identityId: reader.identityId,
    bindingId: reader.bindingId,
    bindingVersion: reader.bindingVersion,
    crossBasis: reader.crossBasis,
    compositionVersion,
    d25EdgeIds: d25Rows.map((r) => r.id),
    memberCrossBases: memberCrossRows.map((r) => ({
      identityId: r.identity_id,
      bindingId: r.id,
      bindingVersion: r.binding_version,
      crossBasis: r.cross_basis,
    })),
    unresolvedScopes: unresolvedRows.map((r) => ({
      scopeKind: r.scope_kind,
      scopeId: r.scope_id,
    })),
  });

  if (position && position.visibilityDigest !== visibilityDigest) {
    return deny('INVALID_REQUEST');
  }

  const items: GroupHistoryItem[] = [];
  let cursorCreatedAt = position?.createdAt ?? null;
  let cursorPublicNumber = position?.publicNumber ?? null;
  let lastItemCreatedAt: string | null = null;
  let lastItemPublicNumber: string | null = null;
  let hasMore = false;
  const batchSize = Math.max(limit * 2, 50);

  while (!hasMore && lockedReqIds.length > 0) {
    const { rows: candidates } = await client.query<{
      request_id: string;
      public_number: string;
      status: string;
      created_at_utc: string;
      origin_identity_id: string;
    }>(`
      SELECT r.id AS request_id,
             r.public_number::text AS public_number,
             r.status,
             to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc,
             o.identity_id AS origin_identity_id
        FROM foundation.request_channel_origins o
        JOIN foundation.requests r ON r.id = o.request_id
       WHERE r.id = ANY($4::uuid[])
         AND ($1::timestamptz IS NULL OR (r.created_at, r.public_number) < ($1::timestamptz, $2::bigint))
       ORDER BY r.created_at DESC, r.public_number DESC
       LIMIT $3`,
    [cursorCreatedAt, cursorPublicNumber, batchSize, lockedReqIds]);

    if (candidates.length === 0) {
      break;
    }

    for (const row of candidates) {
      cursorCreatedAt = row.created_at_utc;
      cursorPublicNumber = row.public_number;

      let authorized;
      try {
        authorized = await authorizeClientRead(client, ports.gate, {
          context: input.context,
          requestId: row.request_id,
          mode: 'READ',
          requestLock: 'SHARE',
          prelocked: { reader },
        });
      } catch (err) {
        if (err instanceof RequestFailure && EXPECTED_ACCESS_DENIALS.has(err.code)) {
          continue;
        }
        throw err;
      }

      if (items.length === limit) {
        hasMore = true;
        break;
      }

      const requestHandle = sealClientHandle(
        ports.ring,
        {
          requestId: row.request_id,
          ownerIdentityId: authorized.ownerIdentityId,
          accessEpoch: authorized.accessEpoch,
        },
        {
          readerIdentityId: reader.identityId,
          readerEndpointId: reader.endpointId,
          purpose: 'CARD_READ',
        },
      );

      items.push({
        publicNumber: row.public_number,
        clientStatus: clientStatusOf(row.status),
        createdAt: row.created_at_utc,
        isOwnRequest: row.origin_identity_id === reader.identityId,
        requestHandle,
      });
      lastItemCreatedAt = row.created_at_utc;
      lastItemPublicNumber = row.public_number;
    }

    if (candidates.length < batchSize) {
      break;
    }
  }

  await touchIdentityActivity(client, reader.identityId);

  const scope = {
    identityId: reader.identityId,
    bindingId: reader.bindingId,
    mode: reader.mode,
    limit,
  };
  const nextCursor = hasMore && lastItemCreatedAt !== null && lastItemPublicNumber !== null
    ? writeCursor(
        {
          createdAt: lastItemCreatedAt,
          publicNumber: lastItemPublicNumber,
          visibilityDigest,
        },
        scope,
      )
    : null;

  return { items, nextCursor };
}
