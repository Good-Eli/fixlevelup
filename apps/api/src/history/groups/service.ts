/**
 * P07-04a · History groups, member listing, removal preview and member removal
 * (docs/P07-04-CONTRACT.md §3, §4.3.1, §6.7, §11.2).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  MyGroupResponse,
  P07ChannelContext,
  PendingGroupInvitationItem,
  RemovalPreview,
} from '@fixlevelup/p03-contracts/p07';
import { computeCompositionVersion } from '../../requests/crypto/client-handle.js';
import { ringKeys, type KeyringConfig } from '../../requests/crypto/keyring.js';
import { openManagedPayload, idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import { maskNumber } from '../../requests/intake/channel-link.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import {
  activeBindingCrossBasisSql,
  evaluateOwnerGroupBasis,
  loadGroupComposition,
  loadVisibilitySettings,
  lockReaderContext,
} from '../access/authorize.js';
import { recordAuditInTx, type HistoryAuditPort } from '../access/audit.js';
import type { RevocationJournalPort } from '../revocation/port.js';
import { prepareRevocationFence } from '../revocation/port.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function allIdempotencyDigests(ring: KeyringConfig, namespace: string, canonicalIntent: string): Buffer[] {
  return ringKeys(ring, 'IDEMPOTENCY_HMAC').map((k) =>
    idempotencyHmac({
      ring: { ...ring, activeHmacKeyId: k.keyId },
      namespace,
      canonicalIntent,
    }).digest,
  );
}

export interface GroupServicePorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly journal?: RevocationJournalPort;
}

/**
 * STORE-18 · the witness refusal vocabulary now lives next to the port interface.
 *
 * `prepareRevocationFence` / `revocationPrepareFailure` in `history/revocation/port.ts` are the
 * ONE translation used by every `RevocationJournalPort.prepare` call site — invitations,
 * settings, identity continuation, identity api and this service. A private copy here is what
 * once let the other four sites stay on the bare `prepare()` and keep answering `500` instead
 * of the contractual `503 NOT_READY` (§2.1:54-55).
 */

export async function readMaskedIdentityNumber(
  client: PoolClient,
  ring: KeyringConfig,
  keySlots: PayloadKeySlots,
  identityId: string,
): Promise<string> {
  const { rows: [row] } = await client.query<{
    id: string;
    number_key_id: string;
    number_nonce: Buffer;
    number_cipher: Buffer;
    number_tag: Buffer;
    aad_context: string;
  }>(`
    SELECT id, number_key_id, number_nonce, number_cipher, number_tag, aad_context
      FROM foundation.p07_read_identity_phone_cell($1::uuid)`,
  [identityId]);
  if (!row) { return '***'; }
  const ref = {
    environment: keySlots.environment,
    requestId: identityId,
    cellId: row.id,
    kind: 'IDENTITY_PHONE' as const,
    revision: 1,
  };
  try {
    const wrap = await keySlots.read(ref);
    const plaintext = openManagedPayload(ref, ring, {
      nonce: row.number_nonce,
      ciphertext: row.number_cipher,
      authTag: row.number_tag,
      aadContext: row.aad_context,
    }, wrap);
    try {
      const parsed = JSON.parse(plaintext.toString('utf8')) as { number?: unknown };
      return typeof parsed.number === 'string' ? maskNumber(parsed.number) : '***';
    } finally {
      plaintext.fill(0);
    }
  } catch {
    return '***';
  }
}

export async function sweepInvitationsInScope(
  client: PoolClient,
  groupId: string | null,
  inviterIdentityId: string,
): Promise<void> {
  const { rows: [nowRow] } = await client.query<{ now: string }>(
    `SELECT clock_timestamp()::text AS now`,
  );
  const sweepNow = nowRow?.now;
  if (!sweepNow) { return deny('DEPENDENCY_UNAVAILABLE'); }

  // Lock matching PENDING rows in deterministic order before batch-updating (§P2-3).
  await client.query(`
    SELECT i.id
      FROM foundation.history_group_invitations i
      LEFT JOIN foundation.history_groups g ON g.id = i.group_id
     WHERE i.state = 'PENDING'
       AND (
         (i.expires_at <= $3::timestamptz AND ($1::uuid IS NOT NULL AND i.group_id = $1::uuid OR i.inviter_identity_id = $2::uuid))
         OR (i.group_id = g.id AND i.destination_version <> g.state_version AND ($1::uuid IS NOT NULL AND i.group_id = $1::uuid OR i.inviter_identity_id = $2::uuid))
         OR (i.destination_kind = 'NEW_GROUP' AND i.inviter_identity_id = $2::uuid AND EXISTS (
           SELECT 1 FROM foundation.history_group_memberships m WHERE m.identity_id = $2::uuid AND m.left_at IS NULL
         ))
       )
     ORDER BY i.id ASC
     FOR UPDATE OF i`,
  [groupId, inviterIdentityId, sweepNow]);

  // 0.1 Expired PENDING invitations
  await client.query(`
    UPDATE foundation.history_group_invitations
       SET state = 'EXPIRED', closed_at = $3::timestamptz, close_reason = 'EXPIRED'
     WHERE state = 'PENDING' AND expires_at <= $3::timestamptz
       AND ($1::uuid IS NOT NULL AND group_id = $1::uuid OR inviter_identity_id = $2::uuid)`,
  [groupId, inviterIdentityId, sweepNow]);

  // 0.2 Superseded by group state_version change
  await client.query(`
    UPDATE foundation.history_group_invitations i
       SET state = 'SUPERSEDED', closed_at = $3::timestamptz, close_reason = 'COMPOSITION_CHANGED'
      FROM foundation.history_groups g
     WHERE i.state = 'PENDING' AND i.group_id = g.id
       AND i.destination_version <> g.state_version
       AND ($1::uuid IS NOT NULL AND i.group_id = $1::uuid OR i.inviter_identity_id = $2::uuid)`,
  [groupId, inviterIdentityId, sweepNow]);

  // 0.3 NEW_GROUP invitations superseded when inviter already joined a group
  await client.query(`
    UPDATE foundation.history_group_invitations
       SET state = 'SUPERSEDED', closed_at = $2::timestamptz, close_reason = 'COMPOSITION_CHANGED'
     WHERE state = 'PENDING' AND destination_kind = 'NEW_GROUP'
       AND inviter_identity_id = $1::uuid
       AND EXISTS (
         SELECT 1 FROM foundation.history_group_memberships m
          WHERE m.identity_id = $1::uuid AND m.left_at IS NULL
       )`,
  [inviterIdentityId, sweepNow]);
}

export async function getMyGroup(
  client: PoolClient,
  ports: GroupServicePorts,
  context: P07ChannelContext,
): Promise<MyGroupResponse> {
  const reader = await lockReaderContext(client, ports.gate, context);
  const { settings } = await loadVisibilitySettings(client, ports.gate, reader.identityId);
  const group = await loadGroupComposition(client, reader.identityId);
  await sweepInvitationsInScope(client, group?.groupId ?? null, reader.identityId);

  const members: { targetIdentityId: string; maskedNumber: string; joinedAt: string }[] = [];
  if (group) {
    for (const member of group.members) {
      const masked = await readMaskedIdentityNumber(client, ports.ring, ports.keySlots, member.identityId);
      members.push({
        targetIdentityId: member.identityId,
        maskedNumber: masked,
        joinedAt: member.joinedAtUtc,
      });
    }
  }

  const { rows: invRows } = await client.query<{
    id: string;
    target_number_masked: string;
    created_at: string;
    expires_at: string;
    is_initiator: boolean;
  }>(`
    SELECT i.id,
           i.target_number_masked,
           to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
           to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
           (i.inviter_identity_id = $2::uuid) AS is_initiator
      FROM foundation.history_group_invitations i
     WHERE i.state = 'PENDING'
       AND i.expires_at > clock_timestamp()
       AND NOT EXISTS (
         SELECT 1 FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'INVITATION' AND u.scope_id = i.id
       )
       AND (
         ($1::uuid IS NOT NULL AND i.destination_kind = 'EXISTING_GROUP' AND i.group_id = $1::uuid)
         OR ($1::uuid IS NULL AND i.destination_kind = 'NEW_GROUP' AND i.inviter_identity_id = $2::uuid)
       )
     ORDER BY i.created_at ASC, i.id ASC`,
  [group?.groupId ?? null, reader.identityId]);

  const pendingInvitations: PendingGroupInvitationItem[] = invRows.map((row) => ({
    invitationId: row.id,
    targetNumberMasked: row.target_number_masked,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    isInitiator: row.is_initiator,
  }));

  const allowedCommands: string[] = ['InviteToGroup', 'UpdateVisibilitySettings'];
  if (group && members.length > 1) {
    allowedCommands.push('RemoveMember');
  }
  if (pendingInvitations.length > 0) {
    allowedCommands.push('RevokeInvitation', 'ReissueInvitation');
  }

  return {
    groupId: group?.groupId ?? null,
    compositionVersion: group?.compositionVersion ?? computeCompositionVersion(null),
    stateVersion: group?.stateVersion ?? 0,
    members,
    pendingInvitations,
    allowedCommands,
    manageAllowed: settings.manageAllowed,
  };
}

export async function countGroupVisibleRequestsForIdentities(
  client: PoolClient,
  ownerIdentityIds: readonly string[],
): Promise<number> {
  if (ownerIdentityIds.length === 0) { return 0; }
  const { rows } = await client.query<{
    binding_id: string;
    endpoint_id: string;
    identity_id: string;
  }>(`
    SELECT o.binding_id, o.endpoint_id, o.identity_id
      FROM foundation.request_channel_origins o
      JOIN foundation.requests r ON r.id = o.request_id
      JOIN foundation.consent_records c ON c.id = o.consent_id
     WHERE o.identity_id = ANY($1::uuid[])
       AND c.purpose = 'REQUEST_PROCESSING'
       AND c.action = 'GIVEN'
       AND NOT EXISTS (SELECT 1 FROM foundation.consent_records rev WHERE rev.supersedes_id = c.id)
       AND NOT EXISTS (
         SELECT 1 FROM foundation.restore_unresolved_scopes u
          WHERE u.scope_kind = 'CONSENT' AND u.scope_id = c.id
       )
       AND (
         o.created_event_id IS NULL
         OR EXISTS (
           SELECT 1
             FROM foundation.request_contact_attestations a
             JOIN foundation.request_phone_link_challenges ch ON ch.id = a.invitation_id
            WHERE a.request_id = o.request_id
              AND a.contact_revision_id = r.current_contact_revision_id
              AND a.state = 'CLIENT_CONFIRMED'
              AND a.source = 'CHANNEL'
              AND a.event_id = o.created_event_id
              AND a.proof_id = o.proof_id
              AND ch.request_id = o.request_id
              AND ch.contact_revision_id = a.contact_revision_id
              AND ch.state = 'CONSUMED'
              AND ch.consumed_event_id = o.created_event_id
              AND ch.consumed_proof_id = o.proof_id
              AND ch.consumed_endpoint_id = o.endpoint_id
         )
       )`,
  [ownerIdentityIds]);

  const basisCache = new Map<string, boolean>();
  let visible = 0;
  for (const row of rows) {
    const cacheKey = `${row.binding_id}:${row.endpoint_id}:${row.identity_id}`;
    let allowed = basisCache.get(cacheKey);
    if (allowed === undefined) {
      const evalResult = await evaluateOwnerGroupBasis(client, row.binding_id, row.endpoint_id, row.identity_id);
      allowed = evalResult.allowed;
      basisCache.set(cacheKey, allowed);
    }
    if (allowed) {
      visible += 1;
    }
  }
  return visible;
}

export async function previewRemoval(
  client: PoolClient,
  ports: GroupServicePorts,
  input: { readonly context: P07ChannelContext; readonly targetIdentityId: string },
): Promise<RemovalPreview> {
  if (!UUID.test(input.targetIdentityId)) { return deny('NOT_FOUND'); }
  const reader = await lockReaderContext(client, ports.gate, input.context, {
    extraIdentityIds: [input.targetIdentityId],
  });

  const group = await loadGroupComposition(client, reader.identityId);
  if (!group) { return deny('NOT_FOUND'); }
  if (!group.members.some((m) => m.identityId === input.targetIdentityId)) {
    return deny('NOT_FOUND');
  }
  if (group.members.length <= 1) {
    return deny('GROUP_CONFLICT');
  }

  const maskedTargetNumber = await readMaskedIdentityNumber(
    client,
    ports.ring,
    ports.keySlots,
    input.targetIdentityId,
  );

  const activeBasisSql = await activeBindingCrossBasisSql(client);
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [targetInfo] } = await client.query<{
    target_has_cross: boolean;
    has_endpoint: boolean;
  }>(`
    WITH active_bindings AS (${activeBasisSql})
    SELECT
      EXISTS (
        SELECT 1 FROM active_bindings ab
         WHERE ab.identity_id = $1::uuid AND ab.cross_basis IS NOT NULL
      ) AS target_has_cross,
      EXISTS (
        SELECT 1
          FROM foundation.endpoint_bindings b
          JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id AND e.state = 'ACTIVE'
          JOIN foundation.channel_connections c ON c.id = e.connection_id AND c.state = 'ACTIVE'
          ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id' : ''}
         WHERE b.identity_id = $1::uuid AND b.state = 'ACTIVE'
           ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false -- P07-06 §4.4 п.6' : ''}
           AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'BINDING' AND u.scope_id = b.id)
      ) AS has_endpoint`,
  [input.targetIdentityId]);

  const isSelfLeave = input.targetIdentityId === reader.identityId;
  const hiddenFromReaderCount = (!isSelfLeave && reader.crossBasis !== null)
    ? await countGroupVisibleRequestsForIdentities(client, [input.targetIdentityId])
    : 0;

  const otherMemberIds = group.members
    .filter((m) => m.identityId !== input.targetIdentityId)
    .map((m) => m.identityId);
  const { rows: [othersCross] } = otherMemberIds.length > 0
    ? await client.query<{ others_have_cross: boolean }>(`
        WITH active_bindings AS (${activeBasisSql})
        SELECT EXISTS (
          SELECT 1 FROM active_bindings ab
           WHERE ab.identity_id = ANY($1::uuid[]) AND ab.cross_basis IS NOT NULL
        ) AS others_have_cross`,
      [otherMemberIds])
    : { rows: [{ others_have_cross: false }] };
  const hiddenFromOthersCount = (targetInfo?.target_has_cross === true && othersCross.others_have_cross)
    ? await countGroupVisibleRequestsForIdentities(client, [input.targetIdentityId])
    : 0;

  return {
    maskedTargetNumber,
    compositionVersion: group.compositionVersion,
    hiddenFromReaderCount,
    hiddenFromOthersCount,
    noticeDeliverable: !isSelfLeave && targetInfo?.has_endpoint === true,
  };
}

export async function removeMember(
  pool: Pick<Pool, 'connect'>,
  ports: GroupServicePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly targetIdentityId?: string;
    readonly idempotencyKey: string;
    readonly ifMatch?: string | undefined;
    readonly confirm?: boolean | undefined;
  },
): Promise<{ readonly replayed: boolean; readonly groupId: string; readonly stateVersion: number; readonly noticeCreated: boolean }> {
  if (!UUID.test(input.idempotencyKey)) {
    return deny('INVALID_REQUEST');
  }
  if (input.targetIdentityId !== undefined && !UUID.test(input.targetIdentityId)) {
    return deny('INVALID_REQUEST');
  }
  if (input.confirm !== true) { return deny('PRECONDITION_REQUIRED'); }
  if (input.ifMatch === undefined) { return deny('PRECONDITION_REQUIRED'); }

  let preparedMembershipId: string | null = null;

  const client = await pool.connect();
  let discard = false;
  try {
    // Pre-read membership hint to prepare external revocation fence before locking DB transaction.
    if (ports.journal) {
      const hasControlsPre = input.targetIdentityId === undefined
        ? await hasChannelConnectionControls(client)
        : false;
      const { rows: [hint] } = input.targetIdentityId !== undefined
        ? await client.query<{ membership_id: string }>(`
            SELECT m.id AS membership_id
              FROM foundation.history_group_memberships m
             WHERE m.identity_id = $1::uuid AND m.left_at IS NULL
             LIMIT 1`,
          [input.targetIdentityId])
        : await client.query<{ membership_id: string }>(`
            SELECT m.id AS membership_id
              FROM foundation.channel_connections cc
              ${hasControlsPre ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
              JOIN foundation.channel_endpoints ce
                ON ce.connection_id = cc.id AND ce.subject = $4 AND ce.state = 'ACTIVE'
              JOIN foundation.endpoint_bindings eb
                ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
              JOIN foundation.history_group_memberships m
                ON m.identity_id = eb.identity_id AND m.left_at IS NULL
             WHERE cc.id = $1::uuid AND cc.provider = $2 AND cc.environment = $3 AND cc.state = 'ACTIVE'
               ${hasControlsPre ? 'AND coalesce(ctl.maintenance, false) = false' : ''}
             LIMIT 1`,
          [input.context.connectionId, input.context.provider, input.context.environment, input.context.subject]);
      if (hint) {
        preparedMembershipId = hint.membership_id;
      }
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const correlationId = randomUUID();
      let preparedFence = false;
      let shouldRetry = false;
      let localTxid = '';
      let txOutcome:
        | {
          readonly kind: 'replayed';
          readonly result: { readonly replayed: boolean; readonly groupId: string; readonly stateVersion: number; readonly noticeCreated: boolean };
        }
        | {
          readonly kind: 'removed';
          readonly result: { readonly replayed: boolean; readonly groupId: string; readonly stateVersion: number; readonly noticeCreated: boolean };
        }
        | undefined;

      if (ports.journal && preparedMembershipId !== null) {
        // §2.1: an off-site refusal before any local mutation is `DEPENDENCY_UNAVAILABLE`
        // (HTTP `503 NOT_READY`), never the adapter's own error type (HTTP `500`).
        await prepareRevocationFence(ports.journal, {
          correlationId,
          scopeKind: 'MEMBERSHIP',
          scopeId: preparedMembershipId,
          fenceKind: 'REVOKED',
          fenceValue: new Date().toISOString(),
        });
        preparedFence = true;
      }

      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL synchronous_commit = on');

        const reader = await lockReaderContext(
          client,
          ports.gate,
          input.context,
          input.targetIdentityId !== undefined ? { extraIdentityIds: [input.targetIdentityId] } : undefined,
        );
        const targetIdentityId = input.targetIdentityId ?? reader.identityId;
        const isSelfLeave = reader.identityId === targetIdentityId;

        const actorScope = `C:${reader.endpointId}`;
        const keyNamespace = 'REMOVE_MEMBER';
        const keyIntent = `${actorScope}:${input.idempotencyKey}`;
        const keyHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: keyNamespace,
          canonicalIntent: keyIntent,
        });
        const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
        const fpPayload = JSON.stringify({ targetIdentityId, ifMatch: input.ifMatch });
        const fpNamespace = `REMOVE_MEMBER:FP:${actorScope}`;
        const fpHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: fpNamespace,
          canonicalIntent: fpPayload,
        });

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`REMOVE_MEMBER:${actorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existing] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
          result_group_id: string | null;
          result_membership_id: string | null;
          state_version: number | null;
        }>(`
          SELECT fingerprint_key_id, fingerprint, result_group_id, result_membership_id, state_version
            FROM foundation.history_group_command_results
           WHERE operation = 'REMOVE_MEMBER'
             AND actor_scope = $1
             AND key_digest = ANY($2::bytea[])`,
        [actorScope, allKeyDigests]);

        if (existing) {
          if (!verifyIdempotencyHmac({
            ring: ports.ring,
            keyId: existing.fingerprint_key_id,
            namespace: fpNamespace,
            canonicalIntent: fpPayload,
            digest: existing.fingerprint,
          })) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          if (!existing.result_group_id) {
            return deny('NOT_FOUND');
          }
          let resolvedStateVersion = existing.state_version;
          if (isSelfLeave) {
            if (!existing.result_membership_id) {
              return deny('NOT_FOUND');
            }
            const { rows: [closedMemRow] } = await client.query<{ id: string }>(`
              SELECT id
                FROM foundation.history_group_memberships
               WHERE id = $1::uuid
                 AND identity_id = $2::uuid
                 AND group_id = $3::uuid
                 AND left_at IS NOT NULL`,
            [existing.result_membership_id, reader.identityId, existing.result_group_id]);
            if (!closedMemRow) {
              return deny('NOT_FOUND');
            }
            await ports.gate.assertScopeResolved(client, 'MEMBERSHIP', existing.result_membership_id, 'NOT_FOUND');
          } else {
            // Re-verify reader still has active membership in that group (§4.4 rule 2).
            const activeGroup = await loadGroupComposition(client, reader.identityId);
            if (!activeGroup || activeGroup.groupId !== existing.result_group_id) {
              return deny('NOT_FOUND');
            }
            resolvedStateVersion = resolvedStateVersion ?? activeGroup.stateVersion;
          }
          const { rows: [txRow] } = await client.query<{ txid: string }>(
            'SELECT pg_catalog.txid_current()::text AS txid',
          );
          if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
          localTxid = txRow.txid;
          let noticeCreated = false;
          if (!isSelfLeave && existing.result_membership_id !== null) {
            const { rows: [noticeRow] } = await client.query<{ present: boolean }>(`
              SELECT EXISTS (
                SELECT 1 FROM foundation.membership_notices
                 WHERE membership_id = $1::uuid AND notice_kind = 'REMOVED_FROM_GROUP'
              ) AS present`,
            [existing.result_membership_id]);
            noticeCreated = noticeRow?.present === true;
          }
          txOutcome = {
            kind: 'replayed',
            result: {
              replayed: true,
              groupId: existing.result_group_id,
              stateVersion: resolvedStateVersion ?? 1,
              noticeCreated,
            },
          };
        } else {
          // Canonical lock order (§P0-5): hint group_id -> lock history_groups FOR UPDATE -> lock all active memberships FOR UPDATE -> re-verify reader.
          const { rows: [readerMemHint] } = await client.query<{ group_id: string }>(`
            SELECT group_id
              FROM foundation.history_group_memberships
             WHERE identity_id = $1::uuid AND left_at IS NULL`,
          [reader.identityId]);
          if (!readerMemHint) { return deny('NOT_FOUND'); }

          const { rows: [grp] } = await client.query<{ id: string; state_version: number }>(`
            SELECT id, state_version
              FROM foundation.history_groups
             WHERE id = $1::uuid
             FOR UPDATE`,
          [readerMemHint.group_id]);
          if (!grp) { return deny('NOT_FOUND'); }

          const { rows: allMembers } = await client.query<{
            id: string;
            identity_id: string;
            joined_at_utc: string;
            unresolved: boolean;
          }>(`
            SELECT m.id, m.identity_id,
                   to_char(m.joined_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS joined_at_utc,
                   EXISTS (
                     SELECT 1 FROM foundation.restore_unresolved_scopes u
                      WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
                   ) AS unresolved
              FROM foundation.history_group_memberships m
             WHERE m.group_id = $1::uuid AND m.left_at IS NULL
             ORDER BY m.identity_id ASC
             FOR UPDATE OF m`,
          [grp.id]);

          const readerMem = allMembers.find((m) => m.identity_id === reader.identityId);
          if (!readerMem || readerMem.unresolved) { return deny('NOT_FOUND'); }

          const targetMem = allMembers.find((m) => m.identity_id === targetIdentityId);
          if (!targetMem || targetMem.unresolved) { return deny('NOT_FOUND'); }

          const resolvedMembers = allMembers.filter((m) => !m.unresolved);
          if (resolvedMembers.length <= 1) { return deny('GROUP_CONFLICT'); }

          if (ports.journal && preparedMembershipId !== targetMem.id) {
            // Target membership changed or appeared while preparing; rollback, abort, and retry once.
            let rolledBack = false;
            try {
              await client.query('ROLLBACK');
              rolledBack = true;
            } catch {
              discard = true;
            }
            if (rolledBack && preparedFence) {
              await ports.journal.abort(correlationId).catch(() => undefined);
            }
            if (attempt === 0) {
              preparedMembershipId = targetMem.id;
              shouldRetry = true;
            } else {
              return deny('PRECONDITION_FAILED');
            }
          } else {
            const currentCompositionVersion = computeCompositionVersion({
              groupId: grp.id,
              stateVersion: grp.state_version,
              members: resolvedMembers.map((m) => ({
                membershipId: m.id,
                identityId: m.identity_id,
                joinedAtUtc: m.joined_at_utc,
              })),
            });
            if (input.ifMatch !== currentCompositionVersion) {
              return deny('PRECONDITION_FAILED');
            }

            // Close target's period & bump group state_version.
            const { rows: [closedMem] } = await client.query<{ left_at: string }>(`
              UPDATE foundation.history_group_memberships
                 SET left_at = GREATEST(clock_timestamp(), joined_at + interval '1 microsecond')
               WHERE id = $1::uuid AND left_at IS NULL
              RETURNING to_char(left_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS left_at`,
            [targetMem.id]);
            if (!closedMem) { return deny('NOT_FOUND'); }

            const { rows: [bumpedGroup] } = await client.query<{ state_version: number }>(`
              UPDATE foundation.history_groups
                 SET state_version = state_version + 1
               WHERE id = $1::uuid
              RETURNING state_version`,
            [grp.id]);
            if (!bumpedGroup) { return deny('NOT_READY'); }

            // Supersede all PENDING invitations targeting the old composition version.
            await client.query(`
              UPDATE foundation.history_group_invitations
                 SET state = 'SUPERSEDED', closed_at = clock_timestamp(), close_reason = 'COMPOSITION_CHANGED'
               WHERE group_id = $1::uuid AND state = 'PENDING' AND destination_version <> $2`,
            [grp.id, bumpedGroup.state_version]);

            // Deterministic endpoint selection for notice (§11.2).
            const hasControlsTx = await hasChannelConnectionControls(client);
            const { rows: [noticeTarget] } = await client.query<{ endpoint_id: string }>(`
              SELECT e.id AS endpoint_id
                FROM foundation.endpoint_bindings b
                JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id AND e.state = 'ACTIVE'
                JOIN foundation.channel_connections c ON c.id = e.connection_id AND c.state = 'ACTIVE'
                ${hasControlsTx ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id' : ''}
               WHERE b.identity_id = $1::uuid AND b.state = 'ACTIVE'
                 ${hasControlsTx ? 'AND coalesce(ctl.maintenance, false) = false -- P07-06 §4.4 п.6' : ''}
                 AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'BINDING' AND u.scope_id = b.id)
               ORDER BY e.last_seen_at DESC, b.binding_version DESC, e.id ASC
               LIMIT 1`,
            [targetIdentityId]);

            let noticeCreated = false;
            if (!isSelfLeave && noticeTarget) {
              const noticeId = randomUUID();
              await recordAuditInTx(client, 'P07_MEMBERSHIP_REMOVED_NOTICE', correlationId, {
                membershipId: targetMem.id,
                noticeId,
                targetEndpointId: noticeTarget.endpoint_id,
              });
              await client.query(`
                INSERT INTO foundation.outbox_events(id, event_id, event_type, payload)
                VALUES ($1::uuid, $1::uuid, 'P07_MEMBERSHIP_REMOVED_NOTICE', $2::jsonb)`,
              [
                noticeId,
                JSON.stringify({
                  membershipId: targetMem.id,
                  noticeId,
                  targetEndpointId: noticeTarget.endpoint_id,
                }),
              ]);
              await client.query(`
                INSERT INTO foundation.membership_notices
                  (id, membership_id, notice_kind, target_endpoint_id, outbox_event_id)
                VALUES ($1::uuid, $2::uuid, 'REMOVED_FROM_GROUP', $3::uuid, $1::uuid)`,
              [noticeId, targetMem.id, noticeTarget.endpoint_id]);
              noticeCreated = true;
            } else if (!isSelfLeave) {
              await recordAuditInTx(client, 'P07_MEMBERSHIP_REMOVED_NO_NOTICE', correlationId, {
                membershipId: targetMem.id,
                removedIdentityId: targetIdentityId,
                reason: 'NO_ACTIVE_ENDPOINT',
              });
            }

            const auditId = await recordAuditInTx(client, 'P07_GROUP_MEMBER_REMOVED', correlationId, {
              groupId: grp.id,
              membershipId: targetMem.id,
              removedIdentityId: targetIdentityId,
              actorIdentityId: reader.identityId,
              actorEndpointId: reader.endpointId,
              noticeCreated,
            });

            await client.query(`
              INSERT INTO foundation.history_group_command_results
                (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
                 result_group_id, result_membership_id, audit_id, state_version)
              VALUES ('REMOVE_MEMBER', $1, $2, $3, $4, 'REMOVED', $5::uuid, $6::uuid, $7::uuid, $8)`,
            [
              actorScope,
              keyHmac.digest,
              fpHmac.keyId,
              fpHmac.digest,
              grp.id,
              targetMem.id,
              auditId,
              bumpedGroup.state_version,
            ]);

            if (ports.journal && preparedFence) {
              await client.query(`
                INSERT INTO foundation.restore_fence_applied
                  (correlation_id, scope_kind, scope_id, fence_kind, fence_value)
                VALUES ($1::uuid, 'MEMBERSHIP', $2::uuid, 'REVOKED', $3)`,
              [correlationId, targetMem.id, closedMem.left_at]);
            }

            const { rows: [txRow] } = await client.query<{ txid: string }>(
              'SELECT pg_catalog.txid_current()::text AS txid',
            );
            if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
            localTxid = txRow.txid;

            txOutcome = {
              kind: 'removed',
              result: {
                replayed: false,
                groupId: grp.id,
                stateVersion: bumpedGroup.state_version,
                noticeCreated,
              },
            };
          }
        }
      } catch (error) {
        let rolledBack = false;
        try {
          await client.query('ROLLBACK');
          rolledBack = true;
        } catch {
          discard = true;
        }
        if (ports.journal && preparedFence && rolledBack) {
          await ports.journal.abort(correlationId).catch(() => undefined);
        }
        throw error;
      }

      if (shouldRetry) {
        continue;
      }
      if (!txOutcome) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }

      try {
        const commitRes = await client.query('COMMIT');
        if (commitRes.command !== 'COMMIT') {
          discard = true;
          return deny('DEPENDENCY_UNAVAILABLE');
        }
      } catch {
        discard = true;
        return deny('DEPENDENCY_UNAVAILABLE');
      }

      if (ports.journal && preparedFence) {
        if (txOutcome.kind === 'removed') {
          ports.gate.recordCommittedFence(correlationId);
          try {
            await ports.journal.commit(correlationId, localTxid);
          } catch (err) {
            if (err instanceof RequestFailure) { throw err; }
            return deny('DEPENDENCY_UNAVAILABLE');
          }
        } else {
          await ports.journal.abort(correlationId).catch(() => undefined);
        }
      }

      return txOutcome.result;
    }
    return deny('PRECONDITION_FAILED');
  } finally {
    client.release(discard);
  }
}

export async function ackMembershipNotice(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  input: {
    readonly context: P07ChannelContext;
    readonly noticeId: string;
  },
): Promise<{ readonly acknowledged: true }> {
  if (!UUID.test(input.noticeId)) { return deny('INVALID_REQUEST'); }
  const reader = await lockReaderContext(client, gate, input.context);
  const { rows: [existing] } = await client.query<{ state: string }>(`
    SELECT state
      FROM foundation.membership_notices
     WHERE id = $1::uuid AND target_endpoint_id = $2::uuid`,
  [input.noticeId, reader.endpointId]);
  if (!existing) {
    return deny('NOT_FOUND');
  }
  if (existing.state === 'SENT') {
    return { acknowledged: true };
  }
  const { rowCount } = await client.query(`
    UPDATE foundation.membership_notices
       SET state = 'SENT',
           closed_at = clock_timestamp(),
           close_reason = NULL
     WHERE id = $1::uuid
       AND target_endpoint_id = $2::uuid
       AND state = 'PENDING'`,
  [input.noticeId, reader.endpointId]);
  if (rowCount !== 1) {
    return deny('NOT_FOUND');
  }
  return { acknowledged: true };
}
