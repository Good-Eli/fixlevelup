/**
 * P07-04a · Group invitations: issue, reissue, revoke, preview, accept, decline
 * (docs/P07-04-CONTRACT.md §4, §7.3, §11.1).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  InvitationIssued,
  InvitationPreview,
  InvitationPreviewForInviter,
  P07ChannelContext,
  P07ChannelProof,
} from '@fixlevelup/p03-contracts/p07';
import { computeSettingsETag } from '../../requests/crypto/client-handle.js';
import { ringKeys, type KeyringConfig } from '../../requests/crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../../requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import {
  decideContinuation,
  lockIdentityKeys,
  type ActivityPolicyPort,
  type ContinuationState,
} from '../../requests/identity/continuation.js';
import { digestMatches, normalizeE164, numberDigest } from '../../requests/identity/number.js';
import {
  recordProof,
  requireProof,
  touchIdentityActivity,
} from '../../requests/intake/channel.js';
import { maskNumber, stageKeySlots } from '../../requests/intake/channel-link.js';
import { hasChannelConnectionControls } from '../../requests/intake/channel-availability.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import {
  activeBindingCrossBasisSql,
  loadGroupComposition,
  loadVisibilitySettings,
  lockReaderContext,
  type AuthorizedReaderContext,
} from '../access/authorize.js';
import { recordAuditInTx, type HistoryAuditPort } from '../access/audit.js';
import {
  countGroupVisibleRequestsForIdentities,
  readMaskedIdentityNumber,
  sweepInvitationsInScope,
} from '../groups/service.js';
import type { RevocationJournalPort } from '../revocation/port.js';
import { prepareRevocationFence } from '../revocation/port.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface InvitationServicePorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly journal?: RevocationJournalPort;
  readonly activityPolicy: ActivityPolicyPort;
}

function tokenDigest(ring: KeyringConfig, rawToken: string): { keyId: string; digest: Buffer } {
  return idempotencyHmac({
    ring,
    namespace: 'P07_GROUP_INVITE_TOKEN',
    canonicalIntent: rawToken,
  });
}

function allTokenDigests(ring: KeyringConfig, rawToken: string): Buffer[] {
  return ringKeys(ring, 'IDEMPOTENCY_HMAC')
    .map((k) => idempotencyHmac({
      ring: { ...ring, activeHmacKeyId: k.keyId },
      namespace: 'P07_GROUP_INVITE_TOKEN',
      canonicalIntent: rawToken,
    }).digest);
}

function allIdempotencyDigests(ring: KeyringConfig, namespace: string, canonicalIntent: string): Buffer[] {
  return ringKeys(ring, 'IDEMPOTENCY_HMAC')
    .map((k) => idempotencyHmac({
      ring: { ...ring, activeHmacKeyId: k.keyId },
      namespace,
      canonicalIntent,
    }).digest);
}

function allNumberDigests(ring: KeyringConfig, environment: string, e164: string): Buffer[] {
  return ringKeys(ring, 'NUMBER_DIGEST')
    .map((k) => numberDigest({ ...ring, activeNumberDigestKeyId: k.keyId }, environment, e164).digest);
}

async function resolveInvitationRecipient<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RequestFailure
      && error.code !== 'DEPENDENCY_UNAVAILABLE'
      && error.code !== 'NOT_READY') {
      return deny('INVITATION_INVALID');
    }
    throw error;
  }
}

function hintTargetNumberMatches(
  ring: KeyringConfig,
  inv: Pick<InvitationHintRow, 'target_digest_key_id' | 'target_number_digest'>,
  environment: string,
  e164: string,
): boolean {
  try {
    return digestMatches(ring, inv.target_digest_key_id, environment, e164, inv.target_number_digest);
  } catch {
    return false;
  }
}

function isNonActionableInvitationHint(inv: InvitationHintRow): boolean {
  return inv.expired
    || inv.state === 'EXPIRED'
    || inv.state === 'REVOKED'
    || inv.state === 'DECLINED'
    || inv.state === 'ACCEPTED'
    || (inv.state === 'SUPERSEDED' && inv.close_reason === 'FENCE_RESTORED');
}

async function hasAnyOpenGroupMembership(
  client: PoolClient,
  identityId: string,
): Promise<boolean> {
  const { rows: [row] } = await client.query<{ in_any: boolean }>(`
    SELECT EXISTS (
      SELECT 1
        FROM foundation.history_group_memberships
       WHERE identity_id = $1::uuid
         AND left_at IS NULL
    ) AS in_any`,
  [identityId]);
  return row?.in_any === true;
}

async function pickFreeSlot(
  client: PoolClient,
  destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP',
  groupId: string | null,
  inviterIdentityId: string,
): Promise<number> {
  const { rows } = await client.query<{ slot_no: number }>(`
    SELECT slot_no
      FROM foundation.history_group_invitations
     WHERE state = 'PENDING'
       AND (
         ($1 = 'EXISTING_GROUP' AND destination_kind = 'EXISTING_GROUP' AND group_id = $2::uuid)
         OR ($1 = 'NEW_GROUP' AND destination_kind = 'NEW_GROUP' AND inviter_identity_id = $3::uuid)
       )`,
  [destinationKind, groupId, inviterIdentityId]);
  const used = new Set(rows.map((r) => r.slot_no));
  for (let slot = 1; slot <= 5; slot += 1) {
    if (!used.has(slot)) { return slot; }
  }
  return deny('QUOTA');
}

export async function inviteToGroup(
  pool: Pick<Pool, 'connect'>,
  ports: InvitationServicePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP';
    readonly groupId?: string;
    readonly targetNumber: string;
    readonly idempotencyKey: string;
    readonly ifMatch?: string;
  },
): Promise<InvitationIssued> {
  if (!UUID.test(input.idempotencyKey)) { return deny('INVALID_REQUEST'); }
  if (input.destinationKind === 'EXISTING_GROUP') {
    if (!input.groupId || !UUID.test(input.groupId)) { return deny('INVALID_REQUEST'); }
    if (input.ifMatch === undefined) { return deny('PRECONDITION_REQUIRED'); }
  }

  let normalizedNumber: string;
  try {
    normalizedNumber = normalizeE164(input.targetNumber);
  } catch {
    return deny('UNPROCESSABLE');
  }
  const target = numberDigest(ports.ring, input.context.environment, normalizedNumber);
  const targetDigests = allNumberDigests(ports.ring, input.context.environment, normalizedNumber);
  const masked = maskNumber(normalizedNumber);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');

    // Step 1: connection lock BEFORE Step 2a: number digest lock (§3.4).
    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))`,
      [input.context.connectionId],
    );
    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(foundation.p07_number_lock_key($1))`,
      [target.digest],
    );

    // Check target number's current open period under number lock so identity key is locked monotonically in Step 5.
    const { rows: [targetPeriod] } = await client.query<{ id: string; identity_id: string }>(`
      SELECT id, identity_id
        FROM foundation.phone_identity_numbers
       WHERE number_digest = ANY($1::bytea[]) AND valid_to IS NULL
       LIMIT 1`,
    [targetDigests]);

    const reader = await lockReaderContext(client, ports.gate, input.context, {
      extraIdentityIds: targetPeriod ? [targetPeriod.identity_id] : [],
    });
    const actorScope = `C:${reader.endpointId}`;
    const keyNamespace = 'INVITE';
    const keyIntent = `${actorScope}:${input.idempotencyKey}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: keyNamespace,
      canonicalIntent: keyIntent,
    });
    const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
    const fpPayload = JSON.stringify({
      destinationKind: input.destinationKind,
      groupId: input.groupId ?? null,
      targetNumberDigest: target.digest.toString('hex'),
    });
    const fpNamespace = `INVITE:FP:${actorScope}`;
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
      [`INVITE:${actorScope}:${input.idempotencyKey}`],
    );

    const { rows: [existing] } = await client.query<{
      fingerprint_key_id: string;
      fingerprint: Buffer;
      result_invitation_id: string | null;
    }>(`
      SELECT fingerprint_key_id, fingerprint, result_invitation_id
        FROM foundation.history_group_command_results
       WHERE operation = 'INVITE' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
    [actorScope, allKeyDigests]);

    if (existing && existing.result_invitation_id !== null) {
      const fpMatches = targetDigests.some((td) =>
        verifyIdempotencyHmac({
          ring: ports.ring,
          keyId: existing.fingerprint_key_id,
          namespace: fpNamespace,
          canonicalIntent: JSON.stringify({
            destinationKind: input.destinationKind,
            groupId: input.groupId ?? null,
            targetNumberDigest: td.toString('hex'),
          }),
          digest: existing.fingerprint,
        }),
      );
      if (!fpMatches) {
        return deny('IDEMPOTENCY_KEY_REUSED');
      }
      const { rows: [inv] } = await client.query<{ id: string; expires_at: string }>(`
        SELECT id, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
          FROM foundation.history_group_invitations
         WHERE id = $1::uuid`,
      [existing.result_invitation_id]);
      if (!inv) { return deny('NOT_FOUND'); }
      await client.query('COMMIT');
      return {
        replayed: true,
        invitationId: inv.id,
        expiresAt: inv.expires_at,
        linkToken: null,
        tokenNotReplayable: true,
      };
    }

    if (targetPeriod) {
      await ports.gate.assertScopeResolved(client, 'NUMBER', targetPeriod.id, 'NOT_FOUND');
    }

    let groupId: string | null = null;
    let destinationVersion = 0;

    if (input.destinationKind === 'EXISTING_GROUP') {
      // Lock group row FOR UPDATE and memberships FOR SHARE BEFORE loadGroupComposition (§3.4).
      await client.query(`SELECT id FROM foundation.history_groups WHERE id = $1::uuid FOR UPDATE`, [input.groupId]);
      await client.query(
        `SELECT id FROM foundation.history_group_memberships WHERE group_id = $1::uuid AND left_at IS NULL ORDER BY identity_id ASC FOR SHARE`,
        [input.groupId],
      );
      const group = await loadGroupComposition(client, reader.identityId);
      if (!group || group.groupId !== input.groupId) { return deny('NOT_FOUND'); }
      if (input.ifMatch !== group.compositionVersion) { return deny('PRECONDITION_FAILED'); }

      // D56: if target is already in THIS group, disclose ALREADY_IN_GROUP (409).
      // If target is in ANOTHER group, stay neutral and issue as normal!
      if (targetPeriod && group.members.some((m) => m.identityId === targetPeriod.identity_id)) {
        return deny('ALREADY_IN_GROUP');
      }
      groupId = group.groupId;
      destinationVersion = group.stateVersion;
    } else {
      const existingGroup = await loadGroupComposition(client, reader.identityId);
      if (existingGroup || await hasAnyOpenGroupMembership(client, reader.identityId)) {
        return deny('GROUP_CONFLICT');
      }
    }

    await sweepInvitationsInScope(client, groupId, reader.identityId);
    const slotNo = await pickFreeSlot(client, input.destinationKind, groupId, reader.identityId);

    const invitationId = randomUUID();
    const rawToken = randomBytes(32).toString('base64url');
    const hashedToken = tokenDigest(ports.ring, rawToken);
    const correlationId = randomUUID();

    let expectedEndpointId: string | null = null;
    if (targetPeriod) {
      const hasControls = await hasChannelConnectionControls(client);
      const { rows: [ep] } = await client.query<{ endpoint_id: string }>(`
        SELECT e.id AS endpoint_id
          FROM foundation.endpoint_bindings b
          JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id AND e.state = 'ACTIVE'
          JOIN foundation.channel_connections c ON c.id = e.connection_id AND c.state = 'ACTIVE'
          ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id' : ''}
         WHERE b.identity_id = $1::uuid AND b.state = 'ACTIVE'
           ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}
           AND NOT EXISTS (SELECT 1 FROM foundation.restore_unresolved_scopes u WHERE u.scope_kind = 'BINDING' AND u.scope_id = b.id)
         ORDER BY e.last_seen_at DESC, b.binding_version DESC, e.id ASC
         LIMIT 1`,
      [targetPeriod.identity_id]);
      expectedEndpointId = ep?.endpoint_id ?? null;
    }

    const { rows: [created] } = await client.query<{ expires_at: string }>(`
      INSERT INTO foundation.history_group_invitations
        (id, group_id, destination_kind, destination_version, inviter_identity_id, inviter_endpoint_id,
         target_number_digest, target_digest_key_id, target_number_masked, expected_identity_id,
         expected_endpoint_id, token_sha256, token_key_id, slot_no)
      VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::uuid, $7, $8, $9, $10::uuid, $11::uuid, $12, $13, $14)
      RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at`,
    [
      invitationId,
      groupId,
      input.destinationKind,
      destinationVersion,
      reader.identityId,
      reader.endpointId,
      target.digest,
      target.keyId,
      masked,
      targetPeriod?.identity_id ?? null,
      expectedEndpointId,
      hashedToken.digest,
      hashedToken.keyId,
      slotNo,
    ]);
    if (!created) { return deny('NOT_READY'); }

    const auditId = await recordAuditInTx(client, 'P07_GROUP_INVITATION_ISSUED', correlationId, {
      invitationId,
      destinationKind: input.destinationKind,
      groupId,
      inviterIdentityId: reader.identityId,
      inviterEndpointId: reader.endpointId,
      slotNo,
    });

    await client.query(`
      INSERT INTO foundation.history_group_command_results
        (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
         result_invitation_id, result_group_id, audit_id, state_version)
      VALUES ('INVITE', $1, $2, $3, $4, 'ISSUED', $5::uuid, $6::uuid, $7::uuid, $8)`,
    [
      actorScope,
      keyHmac.digest,
      fpHmac.keyId,
      fpHmac.digest,
      invitationId,
      groupId,
      auditId,
      destinationVersion,
    ]);

    await client.query('COMMIT');
    return {
      replayed: false,
      invitationId,
      expiresAt: created.expires_at,
      linkToken: rawToken,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const pgErr = error as { code?: string };
    if (pgErr.code === '23505') { return deny('QUOTA'); }
    throw error;
  } finally {
    client.release();
  }
}

export async function reissueInvitation(
  pool: Pick<Pool, 'connect'>,
  ports: InvitationServicePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly invitationId: string;
    readonly idempotencyKey: string;
    readonly ifMatch?: string;
  },
): Promise<InvitationIssued> {
  if (!UUID.test(input.idempotencyKey) || !UUID.test(input.invitationId)) {
    return deny('INVALID_REQUEST');
  }

  const client = await pool.connect();
  let discard = false;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const correlationId = randomUUID();
      const nowIso = new Date().toISOString();
      let preparedFence = false;
      let shouldRetry = false;
      let localTxid = '';
      let txOutcome:
        | { readonly kind: 'replayed'; readonly result: InvitationIssued }
        | { readonly kind: 'reissued'; readonly result: InvitationIssued }
        | undefined;

      // Pre-read parent hint outside transaction to prepare external revocation fence BEFORE BEGIN (§11.3).
      const { rows: [parentHint] } = await client.query<{
        id: string;
        group_id: string | null;
        destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
        inviter_identity_id: string;
        expected_identity_id: string | null;
        state: string;
      }>(`
        SELECT id, group_id, destination_kind, inviter_identity_id, expected_identity_id, state
          FROM foundation.history_group_invitations
         WHERE id = $1::uuid`,
      [input.invitationId]);

      if (ports.journal && parentHint) {
        await prepareRevocationFence(ports.journal, {
          correlationId,
          scopeKind: 'INVITATION',
          scopeId: parentHint.id,
          fenceKind: 'INVITATION_CLOSED',
          fenceValue: nowIso,
        });
        preparedFence = true;
      }

      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL synchronous_commit = on');

        const extraIdentityIds = parentHint
          ? [parentHint.inviter_identity_id, ...(parentHint.expected_identity_id ? [parentHint.expected_identity_id] : [])]
          : [];
        const reader = await lockReaderContext(client, ports.gate, input.context, { extraIdentityIds });
        await ports.gate.assertScopeResolved(client, 'INVITATION', input.invitationId, 'NOT_FOUND');

        const actorScope = `C:${reader.endpointId}`;
        const keyNamespace = 'REISSUE_INVITATION';
        const keyIntent = `${actorScope}:${input.idempotencyKey}`;
        const keyHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: keyNamespace,
          canonicalIntent: keyIntent,
        });
        const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
        const fpPayload = JSON.stringify({ invitationId: input.invitationId });
        const fpNamespace = `REISSUE_INVITATION:FP:${actorScope}`;
        const fpHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: fpNamespace,
          canonicalIntent: fpPayload,
        });

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`REISSUE_INVITATION:${actorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existing] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
          result_invitation_id: string | null;
        }>(`
          SELECT fingerprint_key_id, fingerprint, result_invitation_id
            FROM foundation.history_group_command_results
           WHERE operation = 'REISSUE_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
        [actorScope, allKeyDigests]);

        if (existing && existing.result_invitation_id !== null) {
          if (!verifyIdempotencyHmac({
            ring: ports.ring,
            keyId: existing.fingerprint_key_id,
            namespace: fpNamespace,
            canonicalIntent: fpPayload,
            digest: existing.fingerprint,
          })) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          const { rows: [inv] } = await client.query<{
            id: string;
            expires_at: string;
            destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
            group_id: string | null;
            inviter_identity_id: string;
          }>(`
            SELECT id,
                   to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
                   destination_kind,
                   group_id,
                   inviter_identity_id
              FROM foundation.history_group_invitations
             WHERE id = $1::uuid`,
          [existing.result_invitation_id]);
          if (!inv) { return deny('NOT_FOUND'); }
          if (inv.destination_kind === 'EXISTING_GROUP') {
            const activeGroup = await loadGroupComposition(client, reader.identityId);
            if (!activeGroup || activeGroup.groupId !== inv.group_id) {
              return deny('NOT_FOUND');
            }
          } else if (inv.inviter_identity_id !== reader.identityId) {
            return deny('NOT_FOUND');
          }
          const { rows: [txRow] } = await client.query<{ txid: string }>(
            'SELECT pg_catalog.txid_current()::text AS txid',
          );
          if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
          localTxid = txRow.txid;
          txOutcome = {
            kind: 'replayed',
            result: {
              replayed: true,
              invitationId: inv.id,
              expiresAt: inv.expires_at,
              linkToken: null,
              tokenNotReplayable: true,
            },
          };
        } else {
          // Lock candidate groups & memberships, then load readerGroup BEFORE invitation row (§3.4).
          const { rows: readerMemRows } = await client.query<{ group_id: string }>(`
            SELECT group_id
              FROM foundation.history_group_memberships
             WHERE identity_id = $1::uuid AND left_at IS NULL`,
          [reader.identityId]);
          const candidateGroupIds = [
            ...new Set([
              ...(parentHint?.group_id ? [parentHint.group_id] : []),
              ...readerMemRows.map((r) => r.group_id),
            ]),
          ].sort();
          if (candidateGroupIds.length > 0) {
            await client.query(
              `SELECT id FROM foundation.history_groups WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
              [candidateGroupIds],
            );
            await client.query(
              `SELECT id FROM foundation.history_group_memberships WHERE group_id = ANY($1::uuid[]) AND left_at IS NULL ORDER BY identity_id ASC, id ASC FOR SHARE`,
              [candidateGroupIds],
            );
          }
          const readerGroup = await loadGroupComposition(client, reader.identityId);

          const { rows: [parent] } = await client.query<{
            id: string;
            group_id: string | null;
            destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
            inviter_identity_id: string;
            target_number_digest: Buffer;
            target_digest_key_id: string;
            target_number_masked: string;
            expected_identity_id: string | null;
            expected_endpoint_id: string | null;
            state: string;
            expired: boolean;
          }>(`
            SELECT id, group_id, destination_kind, inviter_identity_id,
                   target_number_digest, target_digest_key_id, target_number_masked,
                   expected_identity_id, expected_endpoint_id, state, (expires_at <= clock_timestamp()) AS expired
              FROM foundation.history_group_invitations
             WHERE id = $1::uuid
             FOR UPDATE`,
          [input.invitationId]);
          if (!parent) { return deny('NOT_FOUND'); }

          if (!parentHint || (ports.journal && !preparedFence)) {
            let rolledBack = false;
            try {
              await client.query('ROLLBACK');
              rolledBack = true;
            } catch {
              discard = true;
            }
            if (!rolledBack) {
              return deny('DEPENDENCY_UNAVAILABLE');
            }
            if (attempt === 0) {
              shouldRetry = true;
            } else {
              return deny('PRECONDITION_FAILED');
            }
          } else {
            if (parent.state === 'ACCEPTED') { return deny('INVITATION_SUPERSEDED'); }

            let destinationVersion = 0;
            if (parent.destination_kind === 'EXISTING_GROUP') {
              if (!readerGroup || readerGroup.groupId !== parent.group_id) { return deny('NOT_FOUND'); }
              if (input.ifMatch === undefined) { return deny('PRECONDITION_REQUIRED'); }
              if (input.ifMatch !== readerGroup.compositionVersion) { return deny('PRECONDITION_FAILED'); }
              // D56 check against current group members
              const { rows: [inGroup] } = await client.query<{ one: number }>(`
                SELECT 1 AS one
                  FROM foundation.history_group_memberships m
                  JOIN foundation.phone_identity_numbers n ON n.identity_id = m.identity_id AND n.valid_to IS NULL
                 WHERE m.group_id = $1::uuid AND m.left_at IS NULL
                   AND (n.number_digest = $2 OR m.identity_id = $3::uuid)
                 LIMIT 1`,
              [readerGroup.groupId, parent.target_number_digest, parent.expected_identity_id]);
              if (inGroup) { return deny('ALREADY_IN_GROUP'); }
              destinationVersion = readerGroup.stateVersion;
            } else {
              if (parent.inviter_identity_id !== reader.identityId) { return deny('NOT_FOUND'); }
              if (readerGroup || await hasAnyOpenGroupMembership(client, reader.identityId)) {
                return deny('GROUP_CONFLICT');
              }
            }

            if (parent.state === 'PENDING') {
              if (parent.expired) {
                await client.query(`
                  UPDATE foundation.history_group_invitations
                     SET state = 'EXPIRED', closed_at = clock_timestamp(), close_reason = 'EXPIRED'
                   WHERE id = $1::uuid AND state = 'PENDING'`,
                [parent.id]);
              } else {
                await client.query(`
                  INSERT INTO foundation.history_group_invitation_revocations
                    (invitation_id, revoked_by_binding_id, revoked_by_identity_id, reason)
                  VALUES ($1::uuid, $2::uuid, $3::uuid, 'REISSUED')`,
                [parent.id, reader.bindingId, reader.identityId]);
              }
            }

            await sweepInvitationsInScope(client, parent.group_id, reader.identityId);
            const slotNo = await pickFreeSlot(client, parent.destination_kind, parent.group_id, reader.identityId);

            const newInvitationId = randomUUID();
            const rawToken = randomBytes(32).toString('base64url');
            const hashedToken = tokenDigest(ports.ring, rawToken);

            const { rows: [created] } = await client.query<{ expires_at: string }>(`
              INSERT INTO foundation.history_group_invitations
                (id, group_id, destination_kind, destination_version, inviter_identity_id, inviter_endpoint_id,
                 target_number_digest, target_digest_key_id, target_number_masked, reissued_from_id,
                 expected_identity_id, expected_endpoint_id, token_sha256, token_key_id, slot_no)
              VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::uuid, $7, $8, $9, $10::uuid, $11::uuid, $12::uuid, $13, $14, $15)
              RETURNING to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at`,
            [
              newInvitationId,
              parent.group_id,
              parent.destination_kind,
              destinationVersion,
              reader.identityId,
              reader.endpointId,
              parent.target_number_digest,
              parent.target_digest_key_id,
              parent.target_number_masked,
              parent.id,
              parent.expected_identity_id,
              parent.expected_endpoint_id,
              hashedToken.digest,
              hashedToken.keyId,
              slotNo,
            ]);
            if (!created) { return deny('NOT_READY'); }

            const auditId = await recordAuditInTx(client, 'P07_GROUP_INVITATION_REISSUED', correlationId, {
              invitationId: newInvitationId,
              reissuedFromId: parent.id,
              actorIdentityId: reader.identityId,
              actorEndpointId: reader.endpointId,
              slotNo,
            });

            await client.query(`
              INSERT INTO foundation.history_group_command_results
                (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
                 result_invitation_id, result_group_id, audit_id, state_version)
              VALUES ('REISSUE_INVITATION', $1, $2, $3, $4, 'ISSUED', $5::uuid, $6::uuid, $7::uuid, $8)`,
            [
              actorScope,
              keyHmac.digest,
              fpHmac.keyId,
              fpHmac.digest,
              newInvitationId,
              parent.group_id,
              auditId,
              destinationVersion,
            ]);

            if (ports.journal && preparedFence) {
              await client.query(`
                INSERT INTO foundation.restore_fence_applied
                  (correlation_id, scope_kind, scope_id, fence_kind, fence_value)
                VALUES ($1::uuid, 'INVITATION', $2::uuid, 'INVITATION_CLOSED', $3)`,
              [correlationId, parent.id, nowIso]);
            }

            const { rows: [txRow] } = await client.query<{ txid: string }>(
              'SELECT pg_catalog.txid_current()::text AS txid',
            );
            if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
            localTxid = txRow.txid;

            txOutcome = {
              kind: 'reissued',
              result: {
                replayed: false,
                invitationId: newInvitationId,
                expiresAt: created.expires_at,
                linkToken: rawToken,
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
        const pgErr = error as { code?: string };
        if (pgErr.code === '23505') { return deny('QUOTA'); }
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
        if (txOutcome.kind === 'reissued') {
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

export async function revokeInvitation(
  pool: Pick<Pool, 'connect'>,
  ports: InvitationServicePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly invitationId: string;
    readonly idempotencyKey: string;
    readonly ifMatch?: string;
  },
): Promise<{ readonly replayed: boolean; readonly invitationId: string }> {
  if (!UUID.test(input.idempotencyKey) || !UUID.test(input.invitationId)) {
    return deny('INVALID_REQUEST');
  }
  if (input.ifMatch === undefined) {
    return deny('PRECONDITION_REQUIRED');
  }

  const client = await pool.connect();
  let discard = false;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const correlationId = randomUUID();
      let preparedFence = false;
      let shouldRetry = false;
      let localTxid = '';
      let txOutcome:
        | { readonly kind: 'replayed'; readonly result: { readonly replayed: boolean; readonly invitationId: string } }
        | { readonly kind: 'revoked'; readonly result: { readonly replayed: boolean; readonly invitationId: string } }
        | undefined;

      // Pre-read invitation hint outside transaction for §3.4 identity lock order and §11.3 prepare.
      const { rows: [invHint] } = await client.query<{
        id: string;
        group_id: string | null;
        destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
        inviter_identity_id: string;
        expected_identity_id: string | null;
      }>(`
        SELECT id, group_id, destination_kind, inviter_identity_id, expected_identity_id
          FROM foundation.history_group_invitations
         WHERE id = $1::uuid`,
      [input.invitationId]);

      if (ports.journal && invHint) {
        await prepareRevocationFence(ports.journal, {
          correlationId,
          scopeKind: 'INVITATION',
          scopeId: invHint.id,
          fenceKind: 'INVITATION_CLOSED',
          fenceValue: new Date().toISOString(),
        });
        preparedFence = true;
      }

      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL synchronous_commit = on');

        const extraIdentityIds = invHint
          ? [invHint.inviter_identity_id, ...(invHint.expected_identity_id ? [invHint.expected_identity_id] : [])]
          : [];
        const reader = await lockReaderContext(client, ports.gate, input.context, { extraIdentityIds });
        await ports.gate.assertScopeResolved(client, 'INVITATION', input.invitationId, 'NOT_FOUND');

        const actorScope = `C:${reader.endpointId}`;
        const keyNamespace = 'REVOKE_INVITATION';
        const keyIntent = `${actorScope}:${input.idempotencyKey}`;
        const keyHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: keyNamespace,
          canonicalIntent: keyIntent,
        });
        const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
        const fpPayload = JSON.stringify({ invitationId: input.invitationId });
        const fpNamespace = `REVOKE_INVITATION:FP:${actorScope}`;
        const fpHmac = idempotencyHmac({
          ring: ports.ring,
          namespace: fpNamespace,
          canonicalIntent: fpPayload,
        });

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`REVOKE_INVITATION:${actorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existing] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
          result_invitation_id: string | null;
        }>(`
          SELECT fingerprint_key_id, fingerprint, result_invitation_id
            FROM foundation.history_group_command_results
           WHERE operation = 'REVOKE_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
        [actorScope, allKeyDigests]);

        if (existing && existing.result_invitation_id !== null) {
          if (!verifyIdempotencyHmac({
            ring: ports.ring,
            keyId: existing.fingerprint_key_id,
            namespace: fpNamespace,
            canonicalIntent: fpPayload,
            digest: existing.fingerprint,
          })) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          const { rows: [replayedInv] } = await client.query<{
            destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
            group_id: string | null;
            inviter_identity_id: string;
          }>(`
            SELECT destination_kind, group_id, inviter_identity_id
              FROM foundation.history_group_invitations
             WHERE id = $1::uuid`,
          [existing.result_invitation_id]);
          if (!replayedInv) { return deny('NOT_FOUND'); }
          if (replayedInv.destination_kind === 'EXISTING_GROUP') {
            const activeGroup = await loadGroupComposition(client, reader.identityId);
            if (!activeGroup || activeGroup.groupId !== replayedInv.group_id) {
              return deny('NOT_FOUND');
            }
          } else if (replayedInv.inviter_identity_id !== reader.identityId) {
            return deny('NOT_FOUND');
          }
          const { rows: [txRow] } = await client.query<{ txid: string }>(
            'SELECT pg_catalog.txid_current()::text AS txid',
          );
          if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
          localTxid = txRow.txid;
          txOutcome = {
            kind: 'replayed',
            result: { replayed: true, invitationId: existing.result_invitation_id },
          };
        } else {
          // Lock candidate groups & memberships, then load readerGroup BEFORE invitation row (§3.4).
          const { rows: readerMemRows } = await client.query<{ group_id: string }>(`
            SELECT group_id
              FROM foundation.history_group_memberships
             WHERE identity_id = $1::uuid AND left_at IS NULL`,
          [reader.identityId]);
          const candidateGroupIds = [
            ...new Set([
              ...(invHint?.group_id ? [invHint.group_id] : []),
              ...readerMemRows.map((r) => r.group_id),
            ]),
          ].sort();
          if (candidateGroupIds.length > 0) {
            await client.query(
              `SELECT id FROM foundation.history_groups WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
              [candidateGroupIds],
            );
            await client.query(
              `SELECT id FROM foundation.history_group_memberships WHERE group_id = ANY($1::uuid[]) AND left_at IS NULL ORDER BY identity_id ASC, id ASC FOR SHARE`,
              [candidateGroupIds],
            );
          }
          const readerGroup = await loadGroupComposition(client, reader.identityId);

          const { rows: [inv] } = await client.query<{
            id: string;
            group_id: string | null;
            destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
            destination_version: number;
            inviter_identity_id: string;
            state: string;
            expired: boolean;
          }>(`
            SELECT id, group_id, destination_kind, destination_version, inviter_identity_id,
                   state, (expires_at <= clock_timestamp()) AS expired
              FROM foundation.history_group_invitations
             WHERE id = $1::uuid
             FOR UPDATE`,
          [input.invitationId]);
          if (!inv) { return deny('NOT_FOUND'); }

          if (!invHint || (ports.journal && !preparedFence)) {
            let rolledBack = false;
            try {
              await client.query('ROLLBACK');
              rolledBack = true;
            } catch {
              discard = true;
            }
            if (!rolledBack) {
              return deny('DEPENDENCY_UNAVAILABLE');
            }
            if (attempt === 0) {
              shouldRetry = true;
            } else {
              return deny('PRECONDITION_FAILED');
            }
          } else {
            if (inv.destination_kind === 'EXISTING_GROUP') {
              if (!readerGroup || readerGroup.groupId !== inv.group_id) { return deny('NOT_FOUND'); }
            } else if (inv.inviter_identity_id !== reader.identityId) {
              return deny('NOT_FOUND');
            }

            if (input.ifMatch !== String(inv.destination_version)) {
              return deny('PRECONDITION_FAILED');
            }
            if (inv.state !== 'PENDING' || inv.expired) {
              return deny('INVITATION_INVALID');
            }

            await client.query(`
              INSERT INTO foundation.history_group_invitation_revocations
                (invitation_id, revoked_by_binding_id, revoked_by_identity_id, reason)
              VALUES ($1::uuid, $2::uuid, $3::uuid, 'REVOKED')`,
            [inv.id, reader.bindingId, reader.identityId]);

            const auditId = await recordAuditInTx(client, 'P07_GROUP_INVITATION_REVOKED', correlationId, {
              invitationId: inv.id,
              revokedByIdentityId: reader.identityId,
              revokedByEndpointId: reader.endpointId,
            });

            await client.query(`
              INSERT INTO foundation.history_group_command_results
                (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
                 result_invitation_id, audit_id, state_version)
              VALUES ('REVOKE_INVITATION', $1, $2, $3, $4, 'REVOKED', $5::uuid, $6::uuid, $7)`,
            [actorScope, keyHmac.digest, fpHmac.keyId, fpHmac.digest, inv.id, auditId, inv.destination_version]);

            if (ports.journal && preparedFence) {
              await client.query(`
                INSERT INTO foundation.restore_fence_applied
                  (correlation_id, scope_kind, scope_id, fence_kind, fence_value)
                VALUES ($1::uuid, 'INVITATION', $2::uuid, 'INVITATION_CLOSED', 'REVOKED')`,
              [correlationId, inv.id]);
            }

            const { rows: [txRow] } = await client.query<{ txid: string }>(
              'SELECT pg_catalog.txid_current()::text AS txid',
            );
            if (!txRow?.txid) { return deny('DEPENDENCY_UNAVAILABLE'); }
            localTxid = txRow.txid;

            txOutcome = {
              kind: 'revoked',
              result: { replayed: false, invitationId: inv.id },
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
        if (txOutcome.kind === 'revoked') {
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

interface InvitationHintRow {
  readonly id: string;
  readonly group_id: string | null;
  readonly destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
  readonly destination_version: number;
  readonly inviter_identity_id: string;
  readonly inviter_endpoint_id: string;
  readonly target_number_digest: Buffer;
  readonly target_digest_key_id: string;
  readonly target_anchor_at: string;
  readonly expected_identity_id: string | null;
  readonly expected_endpoint_id: string | null;
  readonly state: string;
  readonly close_reason: string | null;
  readonly expired: boolean;
}

async function loadInvitationByToken(
  client: PoolClient,
  ring: KeyringConfig,
  token: string,
  forUpdate: boolean,
): Promise<InvitationHintRow | undefined> {
  if (typeof token !== 'string' || token.length < 16 || token.length > 512) {
    return undefined;
  }
  const digests = allTokenDigests(ring, token);
  if (digests.length === 0) {
    return undefined;
  }
  const { rows: [row] } = await client.query<InvitationHintRow>(`
    SELECT id, group_id, destination_kind, destination_version, inviter_identity_id, inviter_endpoint_id,
           target_number_digest, target_digest_key_id,
           to_char(target_anchor_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS target_anchor_at,
           expected_identity_id, expected_endpoint_id, state, close_reason, (expires_at <= clock_timestamp()) AS expired
      FROM foundation.history_group_invitations
     WHERE token_sha256 = ANY($1::bytea[])
     ${forUpdate ? 'FOR UPDATE' : ''}`,
  [digests]);
  return row;
}

async function verifyRecipientMatchesInvitation(
  client: PoolClient,
  ring: KeyringConfig,
  gate: RevocationRuntimeGate,
  inv: InvitationHintRow,
  recipientIdentityId: string,
  environment: string,
  canonicalE164: string,
): Promise<void> {
  // Verify presented number matches target_number_digest (including across NUMBER_DIGEST rotation).
  if (!hintTargetNumberMatches(ring, inv, environment, canonicalE164)) {
    return deny('INVITATION_INVALID');
  }

  // 1. expected_identity_id IS NOT NULL -> must match recipientIdentityId.
  if (inv.expected_identity_id !== null && recipientIdentityId !== inv.expected_identity_id) {
    return deny('INVITATION_INVALID');
  }

  // 2. No closed period of target_number_digest >= target_anchor_at (across rotated NUMBER_DIGEST keys).
  const presentedDigests = allNumberDigests(ring, environment, canonicalE164);
  const { rows } = await client.query(`
    SELECT 1
      FROM foundation.phone_identity_numbers
     WHERE (number_digest = $1 OR number_digest = ANY($3::bytea[]))
       AND valid_to IS NOT NULL
       AND valid_to >= $2::timestamptz
     LIMIT 1`,
  [inv.target_number_digest, inv.target_anchor_at, presentedDigests]);
  if (rows.length > 0) { return deny('INVITATION_INVALID'); }

  // 3. Recipient currently owns target number in an open period (not UNRESOLVED).
  const { rows: [openPeriod] } = await client.query<{
    id: string;
    number_digest: Buffer;
    digest_key_id: string;
  }>(`
    SELECT id, number_digest, digest_key_id
      FROM foundation.phone_identity_numbers
     WHERE identity_id = $1::uuid AND valid_to IS NULL
     LIMIT 1`,
  [recipientIdentityId]);
  if (!openPeriod) { return deny('INVITATION_INVALID'); }
  await gate.assertScopeResolved(client, 'NUMBER', openPeriod.id, 'INVITATION_INVALID');

  let openMatches: boolean;
  try {
    openMatches = digestMatches(ring, openPeriod.digest_key_id, environment, canonicalE164, openPeriod.number_digest);
  } catch {
    openMatches = false;
  }
  if (!openMatches) {
    return deny('INVITATION_INVALID');
  }
}

async function hasTargetNumberChangedOwner(
  client: PoolClient,
  ring: KeyringConfig,
  gate: RevocationRuntimeGate,
  inv: InvitationHintRow,
  environment: string,
  canonicalE164: string,
): Promise<boolean> {
  if (inv.expected_identity_id !== null) {
    const { rows: [openPeriod] } = await client.query<{
      id: string;
      number_digest: Buffer;
      digest_key_id: string;
    }>(`
      SELECT id, number_digest, digest_key_id
        FROM foundation.phone_identity_numbers
       WHERE identity_id = $1::uuid AND valid_to IS NULL
       LIMIT 1`,
    [inv.expected_identity_id]);
    if (!openPeriod) { return true; }
    if (await gate.hasUnresolvedScope(client, 'NUMBER', openPeriod.id)) {
      return false;
    }
    let matches: boolean;
    try {
      matches = digestMatches(ring, openPeriod.digest_key_id, environment, canonicalE164, openPeriod.number_digest);
    } catch {
      return true;
    }
    if (!matches) {
      return true;
    }
  }
  const presentedDigests = allNumberDigests(ring, environment, canonicalE164);
  const { rows: [closedRow] } = await client.query<{ changed: boolean }>(`
    SELECT EXISTS (
      SELECT 1
        FROM foundation.phone_identity_numbers
       WHERE (number_digest = $1 OR number_digest = ANY($3::bytea[]))
         AND valid_to IS NOT NULL
         AND valid_to >= $2::timestamptz
    ) AS changed`,
  [inv.target_number_digest, inv.target_anchor_at, presentedDigests]);
  return closedRow?.changed === true;
}

async function loadEffectiveReaderBinding(
  client: PoolClient,
  context: P07ChannelContext,
  state: ContinuationState,
): Promise<AuthorizedReaderContext> {
  // Step 6: legal_documents[CROSS_CHANNEL_IDENTITY] FOR SHARE.
  await client.query(`
    SELECT id FROM foundation.legal_documents
     WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'
     FOR SHARE`);

  const activeBasisSql = await activeBindingCrossBasisSql(client);
  const { rows: [effective] } = await client.query<{
    id: string;
    identity_id: string;
    binding_version: number;
    cross_channel_mode: string;
    cross_basis: string | null;
  }>(`
    WITH active_bindings AS (${activeBasisSql})
    SELECT id, identity_id, binding_version, cross_channel_mode, cross_basis
      FROM active_bindings
     WHERE id = $1::uuid`,
  [state.bindingId]);
  if (!effective) { return deny('NOT_FOUND'); }

  const { rows: [conn] } = await client.query<{ id: string; provider: 'TG' | 'VK' | 'MAX' }>(
    `SELECT id, provider FROM foundation.channel_connections WHERE id = $1::uuid`,
    [context.connectionId],
  );
  if (!conn) { return deny('NOT_FOUND'); }

  return {
    connectionId: conn.id,
    provider: conn.provider,
    endpointId: state.endpointId,
    identityId: effective.identity_id,
    bindingId: effective.id,
    bindingVersion: effective.binding_version,
    mode: effective.cross_channel_mode as AuthorizedReaderContext['mode'],
    crossBasis: effective.cross_basis,
  };
}

export async function previewInvitation(
  client: PoolClient,
  ports: InvitationServicePorts,
  input: {
    readonly token: string;
    readonly claim: { readonly context: P07ChannelContext; readonly proof: P07ChannelProof };
  },
): Promise<InvitationPreview> {
  await ports.gate.assertRuntimeReady(client);
  const number = requireProof(ports.ring, input.claim.context, input.claim.proof);
  const invHint = await loadInvitationByToken(client, ports.ring, input.token, false);
  if (!invHint) { return deny('INVITATION_INVALID'); }
  if (!hintTargetNumberMatches(ports.ring, invHint, input.claim.context.environment, number.e164)) {
    return deny('INVITATION_INVALID');
  }
  if (isNonActionableInvitationHint(invHint)) {
    return deny('INVITATION_INVALID');
  }

  // Steps 1 -> 2a -> 2b -> 3 -> 4 -> 5 monotonically (§3.4, §4.3).
  const extraIdentityIds = [
    invHint.inviter_identity_id,
    ...(invHint.expected_identity_id ? [invHint.expected_identity_id] : []),
  ];
  const hasControls = await hasChannelConnectionControls(client);
  const { rows: [preBound] } = await client.query<{ id: string }>(`
    SELECT b.id
      FROM foundation.channel_connections cc
      ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
      JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
      JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
     WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4
       AND cc.state = 'ACTIVE' AND e.state = 'ACTIVE'
       ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
  [input.claim.context.connectionId, input.claim.context.subject, input.claim.context.provider, input.claim.context.environment]);

  const stagedSlots = stageKeySlots(ports.keySlots);
  let flushed = false;
  try {
    const reader: AuthorizedReaderContext = await resolveInvitationRecipient(async () => {
      if (preBound) {
        return await lockReaderContext(client, ports.gate, input.claim.context, { extraIdentityIds });
      }
      const state = await decideContinuation(client, {
        ring: ports.ring,
        keySlots: stagedSlots.slots,
        activityPolicy: ports.activityPolicy,
        revocationGate: ports.gate,
      }, { claim: input.claim, creatingRequest: false, extraIdentityIds });
      return await loadEffectiveReaderBinding(client, input.claim.context, state);
    });

    const inv = await loadInvitationByToken(client, ports.ring, input.token, false);
    if (!inv) { return deny('INVITATION_INVALID'); }
    await ports.gate.assertScopeResolved(client, 'INVITATION', inv.id, 'INVITATION_INVALID');

    // Verify recipient eligibility BEFORE disclosing inviter or counts (§4.3).
    await verifyRecipientMatchesInvitation(
      client,
      ports.ring,
      ports.gate,
      inv,
      reader.identityId,
      input.claim.context.environment,
      number.e164,
    );

    if (isNonActionableInvitationHint(inv)) {
      return deny('INVITATION_INVALID');
    }
    if (inv.state === 'SUPERSEDED' && inv.close_reason === 'COMPOSITION_CHANGED') {
      return deny('INVITATION_SUPERSEDED');
    }

    // Step 7: loadVisibilitySettings BEFORE Step 8/9 history_groups & loadGroupComposition (§P0-5).
    const { settings: ownSettings, missing: settingsMissing } = await loadVisibilitySettings(
      client,
      ports.gate,
      reader.identityId,
    );

    if (inv.destination_kind === 'EXISTING_GROUP' && inv.group_id !== null) {
      const { rows: [memHealth] } = await client.query<{
        has_unresolved: boolean;
        resolved_count: string;
      }>(`
        SELECT
          bool_or(EXISTS (
            SELECT 1 FROM foundation.restore_unresolved_scopes u
             WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
          )) AS has_unresolved,
          count(*) FILTER (WHERE NOT EXISTS (
            SELECT 1 FROM foundation.restore_unresolved_scopes u
             WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
          ))::text AS resolved_count
          FROM foundation.history_group_memberships m
         WHERE m.group_id = $1::uuid AND m.left_at IS NULL`,
      [inv.group_id]);
      if (memHealth?.has_unresolved === true || Number(memHealth?.resolved_count ?? '0') === 0) {
        return deny('INVITATION_INVALID');
      }
      const { rows: [grp] } = await client.query<{ state_version: number }>(
        `SELECT state_version FROM foundation.history_groups WHERE id = $1::uuid FOR SHARE`,
        [inv.group_id],
      );
      if (!grp || grp.state_version !== inv.destination_version) {
        return deny('INVITATION_SUPERSEDED');
      }
    } else if (inv.destination_kind === 'NEW_GROUP') {
      const { rows: [inviterUnresolved] } = await client.query<{ present: boolean }>(`
        SELECT EXISTS (
          SELECT 1
            FROM foundation.history_group_memberships m
            JOIN foundation.restore_unresolved_scopes u
              ON u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
           WHERE m.identity_id = $1::uuid AND m.left_at IS NULL
        ) AS present`,
      [inv.inviter_identity_id]);
      if (inviterUnresolved?.present === true) {
        return deny('INVITATION_INVALID');
      }
      const inviterGroup = await loadGroupComposition(client, inv.inviter_identity_id);
      if (inviterGroup) { return deny('INVITATION_SUPERSEDED'); }
    }

    await ports.audit.record('P07_GROUP_INVITATION_PREVIEWED', randomUUID(), {
      invitationId: inv.id,
      recipientIdentityId: reader.identityId,
      recipientEndpointId: reader.endpointId,
    });
    await stagedSlots.flush();
    flushed = true;

    const { rows: [inviterConn] } = await client.query<{ provider: 'TG' | 'VK' | 'MAX' }>(`
      SELECT c.provider
        FROM foundation.channel_endpoints e
        JOIN foundation.channel_connections c ON c.id = e.connection_id
       WHERE e.id = $1::uuid`,
    [inv.inviter_endpoint_id]);
    const maskedInviter = await readMaskedIdentityNumber(
      client,
      ports.ring,
      ports.keySlots,
      inv.inviter_identity_id,
    );

    const recipientGroup = await loadGroupComposition(client, reader.identityId);
    const recipientInAnyOpenMembership = recipientGroup
      ? true
      : await hasAnyOpenGroupMembership(client, reader.identityId);

    let visibleRequestCount = 0;
    if (reader.crossBasis !== null) {
      let sourceIdentities: string[];
      if (inv.destination_kind === 'EXISTING_GROUP' && inv.group_id !== null) {
        const { rows: grpMembers } = await client.query<{ identity_id: string }>(`
          SELECT m.identity_id
            FROM foundation.history_group_memberships m
           WHERE m.group_id = $1::uuid
             AND m.left_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM foundation.restore_unresolved_scopes u
                WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
             )`,
        [inv.group_id]);
        sourceIdentities = grpMembers.map((m) => m.identity_id);
      } else {
        sourceIdentities = [inv.inviter_identity_id];
      }
      visibleRequestCount = await countGroupVisibleRequestsForIdentities(client, sourceIdentities);
    }

    const blockingReason = recipientGroup
      ? (recipientGroup.groupId === inv.group_id ? 'ALREADY_IN_GROUP' : 'GROUP_CONFLICT')
      : (recipientInAnyOpenMembership || inv.inviter_identity_id === reader.identityId
          ? 'GROUP_CONFLICT'
          : null);

    return {
      destinationKind: inv.destination_kind,
      inviter: {
        maskedNumber: maskedInviter,
        provider: inviterConn?.provider ?? 'TG',
      },
      destinationVersion: inv.destination_version,
      visibleRequestCount,
      ownSettings,
      settingsETag: computeSettingsETag(reader.identityId, settingsMissing ? null : ownSettings.version),
      canAccept: blockingReason === null,
      blockingReason,
    };
  } finally {
    if (!flushed) {
      stagedSlots.wipe();
    }
  }
}

export async function previewInvitationForInviter(
  client: PoolClient,
  ports: InvitationServicePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly invitationId: string;
  },
): Promise<InvitationPreviewForInviter> {
  if (!UUID.test(input.invitationId)) { return deny('NOT_FOUND'); }
  const { rows: [invHint] } = await client.query<{
    inviter_identity_id: string;
    expected_identity_id: string | null;
  }>(`
    SELECT inviter_identity_id, expected_identity_id
      FROM foundation.history_group_invitations
     WHERE id = $1::uuid`,
  [input.invitationId]);
  const extraIdentityIds = invHint
    ? [invHint.inviter_identity_id, ...(invHint.expected_identity_id ? [invHint.expected_identity_id] : [])]
    : [];
  const reader = await lockReaderContext(client, ports.gate, input.context, { extraIdentityIds });
  await ports.gate.assertScopeResolved(client, 'INVITATION', input.invitationId, 'NOT_FOUND');

  const { rows: [inv] } = await client.query<{
    id: string;
    group_id: string | null;
    destination_kind: 'EXISTING_GROUP' | 'NEW_GROUP';
    destination_version: number;
    inviter_identity_id: string;
    target_number_digest: Buffer;
    target_number_masked: string;
    expected_identity_id: string | null;
    expires_at: string;
    state: string;
  }>(`
    SELECT id, group_id, destination_kind, destination_version, inviter_identity_id,
           target_number_digest, target_number_masked, expected_identity_id,
           to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
           state
      FROM foundation.history_group_invitations
     WHERE id = $1::uuid`,
  [input.invitationId]);
  if (!inv) { return deny('NOT_FOUND'); }

  // Step 7: loadVisibilitySettings BEFORE Step 8/9 loadGroupComposition (§P0-5).
  const { settings: ownSettings, missing: settingsMissing } = await loadVisibilitySettings(
    client,
    ports.gate,
    reader.identityId,
  );

  let blockingReason: 'ALREADY_IN_GROUP' | null = null;
  let sourceIdentities: string[];

  if (inv.destination_kind === 'EXISTING_GROUP') {
    const group = await loadGroupComposition(client, reader.identityId);
    if (!group || group.groupId !== inv.group_id) { return deny('NOT_FOUND'); }
    const { rows: [inGroup] } = await client.query<{ one: number }>(`
      SELECT 1 AS one
        FROM foundation.history_group_memberships m
        JOIN foundation.phone_identity_numbers n ON n.identity_id = m.identity_id AND n.valid_to IS NULL
       WHERE m.group_id = $1::uuid AND m.left_at IS NULL
         AND (n.number_digest = $2 OR m.identity_id = $3::uuid)
       LIMIT 1`,
    [inv.group_id, inv.target_number_digest, inv.expected_identity_id]);
    if (inGroup) { blockingReason = 'ALREADY_IN_GROUP'; }
    sourceIdentities = group.members.map((m) => m.identityId);
  } else {
    if (inv.inviter_identity_id !== reader.identityId) {
      return deny('NOT_FOUND');
    }
    sourceIdentities = [inv.inviter_identity_id];
  }

  const visibleRequestCount = await countGroupVisibleRequestsForIdentities(client, sourceIdentities);

  return {
    invitationId: inv.id,
    maskedTargetNumber: inv.target_number_masked,
    destinationKind: inv.destination_kind,
    destinationVersion: inv.destination_version,
    expiresAt: inv.expires_at,
    visibleRequestCount,
    settingsETag: computeSettingsETag(reader.identityId, settingsMissing ? null : ownSettings.version),
    blockingReason,
  };
}

export async function acceptInvitation(
  pool: Pick<Pool, 'connect'>,
  ports: InvitationServicePorts,
  input: {
    readonly token: string;
    readonly claim: { readonly context: P07ChannelContext; readonly proof: P07ChannelProof };
    readonly idempotencyKey: string;
    readonly ifMatch: string | undefined;
  },
): Promise<{
  readonly applied: true;
  readonly replayed: boolean;
  readonly groupId: string;
  readonly membershipId: string;
  readonly stateVersion: number;
}> {
  if (!UUID.test(input.idempotencyKey)) { return deny('INVALID_REQUEST'); }
  if (input.ifMatch === undefined) { return deny('PRECONDITION_REQUIRED'); }

  const client = await pool.connect();
  const stagedSlots = stageKeySlots(ports.keySlots);
  let flushed = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    const number = requireProof(ports.ring, input.claim.context, input.claim.proof);
    const tokenDigests = allTokenDigests(ports.ring, input.token);

    // Non-locking endpoint & receipt existence probe for fast idempotent replay BEFORE advisory lock 734311 (§P2-3).
    const { rows: [preEp] } = await client.query<{ id: string }>(`
      SELECT e.id
        FROM foundation.channel_connections cc
        JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
       WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4`,
    [input.claim.context.connectionId, input.claim.context.subject, input.claim.context.provider, input.claim.context.environment]);

    if (preEp) {
      const preActorScope = `C:${preEp.id}`;
      const preKeyNamespace = 'ACCEPT_INVITATION';
      const preKeyIntent = `${preActorScope}:${input.idempotencyKey}`;
      const preAllKeyDigests = allIdempotencyDigests(ports.ring, preKeyNamespace, preKeyIntent);
      const preFpNamespace = `ACCEPT_INVITATION:FP:${preActorScope}`;

      const { rows: [probe] } = await client.query<{ one: number }>(`
        SELECT 1 AS one
          FROM foundation.history_group_command_results
         WHERE operation = 'ACCEPT_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])
         LIMIT 1`,
      [preActorScope, preAllKeyDigests]);

      if (probe) {
        const preReader = await lockReaderContext(client, ports.gate, input.claim.context);
        const { rows: [openPeriod] } = await client.query<{
          id: string;
          number_digest: Buffer;
          digest_key_id: string;
        }>(`
          SELECT id, number_digest, digest_key_id
            FROM foundation.phone_identity_numbers
           WHERE identity_id = $1::uuid AND valid_to IS NULL
           LIMIT 1`,
        [preReader.identityId]);
        if (!openPeriod) { return deny('INVITATION_INVALID'); }
        await ports.gate.assertScopeResolved(client, 'NUMBER', openPeriod.id, 'INVITATION_INVALID');
        let openMatches = false;
        try {
          openMatches = digestMatches(
            ports.ring,
            openPeriod.digest_key_id,
            input.claim.context.environment,
            number.e164,
            openPeriod.number_digest,
          );
        } catch {
          openMatches = false;
        }
        if (!openMatches) { return deny('INVITATION_INVALID'); }

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`ACCEPT_INVITATION:${preActorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existingReceipt] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
          outcome: string;
          result_invitation_id: string | null;
          result_group_id: string | null;
          result_membership_id: string | null;
          state_version: number | null;
        }>(`
          SELECT fingerprint_key_id, fingerprint, outcome, result_invitation_id, result_group_id, result_membership_id, state_version
            FROM foundation.history_group_command_results
           WHERE operation = 'ACCEPT_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
        [preActorScope, preAllKeyDigests]);

        if (existingReceipt) {
          const fpMatches = tokenDigests.some((td) =>
            verifyIdempotencyHmac({
              ring: ports.ring,
              keyId: existingReceipt.fingerprint_key_id,
              namespace: preFpNamespace,
              canonicalIntent: JSON.stringify({ tokenSha256: td.toString('hex'), ifMatch: input.ifMatch }),
              digest: existingReceipt.fingerprint,
            }),
          );
          if (!fpMatches) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          if (existingReceipt.outcome === 'SUPERSEDED') {
            return deny('INVITATION_SUPERSEDED');
          }
          if (!existingReceipt.result_group_id || !existingReceipt.result_membership_id || !existingReceipt.result_invitation_id) {
            return deny('INVITATION_INVALID');
          }
          await ports.gate.assertScopeResolved(client, 'MEMBERSHIP', existingReceipt.result_membership_id);
          await ports.gate.assertScopeResolved(client, 'INVITATION', existingReceipt.result_invitation_id);
          await client.query('COMMIT');
          return {
            applied: true,
            replayed: true,
            groupId: existingReceipt.result_group_id,
            membershipId: existingReceipt.result_membership_id,
            stateVersion: existingReceipt.state_version ?? 1,
          };
        }
      }
    }

    // Non-locking invitation hint before decideContinuation so Step 5 locks all identity keys monotonically.
    const hint = await loadInvitationByToken(client, ports.ring, input.token, false);
    if (!hint) { return deny('INVITATION_INVALID'); }
    if (!hintTargetNumberMatches(ports.ring, hint, input.claim.context.environment, number.e164)) {
      return deny('INVITATION_INVALID');
    }
    if (isNonActionableInvitationHint(hint)) {
      return deny('INVITATION_INVALID');
    }

    const extraIdentityIds = [
      hint.inviter_identity_id,
      ...(hint.expected_identity_id ? [hint.expected_identity_id] : []),
    ];
    const hasControls = await hasChannelConnectionControls(client);
    const { rows: [preBound] } = await client.query<{ id: string }>(`
      SELECT b.id
        FROM foundation.channel_connections cc
        ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
        JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
        JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
       WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4
         AND cc.state = 'ACTIVE' AND e.state = 'ACTIVE'
         ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
    [input.claim.context.connectionId, input.claim.context.subject, input.claim.context.provider, input.claim.context.environment]);

    await client.query('SAVEPOINT p07_inv_recipient');
    const { reader, proofId } = await resolveInvitationRecipient(async () => {
      if (preBound) {
        const r = await lockReaderContext(client, ports.gate, input.claim.context, { extraIdentityIds });
        const proofRow = await recordProof(client, {
          id: randomUUID(),
          connectionId: r.connectionId,
          endpointId: r.endpointId,
          method: input.claim.proof.method,
          senderLinkKind: input.claim.proof.senderLink.kind,
          number: {
            e164: number.e164,
            digest: hint.target_number_digest,
            keyId: hint.target_digest_key_id,
          },
          payloadSha256: input.claim.proof.payloadSha256,
          issuedAt: input.claim.proof.issuedAt,
          receivedAt: input.claim.proof.admission.receivedAt,
          validUntil: input.claim.proof.admission.validUntil,
        });
        return { reader: r, proofId: proofRow.id };
      }
      const state = await decideContinuation(client, {
        ring: ports.ring,
        keySlots: stagedSlots.slots,
        activityPolicy: ports.activityPolicy,
        revocationGate: ports.gate,
      }, { claim: input.claim, creatingRequest: false, extraIdentityIds });
      const r = await loadEffectiveReaderBinding(client, input.claim.context, state);
      return { reader: r, proofId: state.proofId };
    });

    const actorScope = `C:${reader.endpointId}`;
    const keyNamespace = 'ACCEPT_INVITATION';
    const keyIntent = `${actorScope}:${input.idempotencyKey}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: keyNamespace,
      canonicalIntent: keyIntent,
    });
    const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
    const activeTokenSha256Hex = tokenDigest(ports.ring, input.token).digest.toString('hex');
    const fpPayload = JSON.stringify({
      tokenSha256: activeTokenSha256Hex,
      ifMatch: input.ifMatch,
    });
    const fpNamespace = `ACCEPT_INVITATION:FP:${actorScope}`;
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
      [`ACCEPT_INVITATION:${actorScope}:${input.idempotencyKey}`],
    );

    const { rows: [existingReceipt] } = await client.query<{
      fingerprint_key_id: string;
      fingerprint: Buffer;
      outcome: string;
      result_invitation_id: string | null;
      result_group_id: string | null;
      result_membership_id: string | null;
      state_version: number | null;
    }>(`
      SELECT fingerprint_key_id, fingerprint, outcome, result_invitation_id, result_group_id, result_membership_id, state_version
        FROM foundation.history_group_command_results
       WHERE operation = 'ACCEPT_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
    [actorScope, allKeyDigests]);

    if (existingReceipt) {
      const fpMatches = tokenDigests.some((td) =>
        verifyIdempotencyHmac({
          ring: ports.ring,
          keyId: existingReceipt.fingerprint_key_id,
          namespace: fpNamespace,
          canonicalIntent: JSON.stringify({ tokenSha256: td.toString('hex'), ifMatch: input.ifMatch }),
          digest: existingReceipt.fingerprint,
        }),
      );
      if (!fpMatches) {
        return deny('IDEMPOTENCY_KEY_REUSED');
      }
      if (existingReceipt.outcome === 'SUPERSEDED') {
        return deny('INVITATION_SUPERSEDED');
      }
      if (!existingReceipt.result_group_id || !existingReceipt.result_membership_id || !existingReceipt.result_invitation_id) {
        return deny('INVITATION_INVALID');
      }
      await ports.gate.assertScopeResolved(client, 'MEMBERSHIP', existingReceipt.result_membership_id);
      await ports.gate.assertScopeResolved(client, 'INVITATION', existingReceipt.result_invitation_id);
      await client.query('COMMIT');
      return {
        applied: true,
        replayed: true,
        groupId: existingReceipt.result_group_id,
        membershipId: existingReceipt.result_membership_id,
        stateVersion: existingReceipt.state_version ?? 1,
      };
    }

    // Step 8: Lock all candidate groups & memberships in deterministic order BEFORE locking invitation (§3.4).
    let lockedGroupRows: { id: string; state_version: number }[] = [];
    let lockedMemRows: { id: string; group_id: string; identity_id: string; left_at: string | null; unresolved: boolean }[] = [];
    let postLockMemGroups: { id: string; group_id: string; identity_id: string; unresolved: boolean }[] = [];
    for (let step8Attempt = 0; step8Attempt < 2; step8Attempt += 1) {
      await client.query('SAVEPOINT p07_inv_step8');
      const { rows: peekRows } = await client.query<{ group_id: string }>(`
        SELECT DISTINCT group_id
          FROM foundation.history_group_memberships
         WHERE identity_id = ANY($1::uuid[]) AND left_at IS NULL`,
      [[reader.identityId, hint.inviter_identity_id]]);
      const candidateGroupIds = [
        ...new Set([
          ...(hint.group_id !== null ? [hint.group_id] : []),
          ...peekRows.map((r) => r.group_id),
        ]),
      ].sort();

      if (candidateGroupIds.length > 0) {
        ({ rows: lockedGroupRows } = await client.query<{ id: string; state_version: number }>(`
          SELECT id, state_version
            FROM foundation.history_groups
           WHERE id = ANY($1::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
        [candidateGroupIds]));
        ({ rows: lockedMemRows } = await client.query<{
          id: string;
          group_id: string;
          identity_id: string;
          left_at: string | null;
          unresolved: boolean;
        }>(`
          SELECT m.id, m.group_id, m.identity_id, m.left_at::text AS left_at,
                 EXISTS (
                   SELECT 1 FROM foundation.restore_unresolved_scopes u
                    WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
                 ) AS unresolved
            FROM foundation.history_group_memberships m
           WHERE m.group_id = ANY($1::uuid[])
           ORDER BY m.identity_id ASC, m.id ASC
           FOR UPDATE OF m`,
        [candidateGroupIds]));
      } else {
        lockedGroupRows = [];
        lockedMemRows = [];
      }

      ({ rows: postLockMemGroups } = await client.query<{
        id: string;
        group_id: string;
        identity_id: string;
        unresolved: boolean;
      }>(`
        SELECT m.id, m.group_id, m.identity_id,
               EXISTS (
                 SELECT 1 FROM foundation.restore_unresolved_scopes u
                  WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
               ) AS unresolved
          FROM foundation.history_group_memberships m
         WHERE m.identity_id = ANY($1::uuid[]) AND m.left_at IS NULL`,
      [[reader.identityId, hint.inviter_identity_id]]));

      const candidateSet = new Set(candidateGroupIds);
      if (postLockMemGroups.some((r) => !candidateSet.has(r.group_id))) {
        await client.query('ROLLBACK TO SAVEPOINT p07_inv_step8');
        if (step8Attempt === 0) {
          continue;
        }
        return deny('PRECONDITION_FAILED');
      }
      break;
    }

    const inv = await loadInvitationByToken(client, ports.ring, input.token, true);
    if (!inv) { return deny('INVITATION_INVALID'); }
    await ports.gate.assertScopeResolved(client, 'INVITATION', inv.id, 'INVITATION_INVALID');

    const closeInvitationAfterRecipientRollback = async (
      state: 'EXPIRED' | 'SUPERSEDED',
      closeReason: 'EXPIRED' | 'COMPOSITION_CHANGED' | 'FENCE_RESTORED',
    ): Promise<void> => {
      await client.query('ROLLBACK TO SAVEPOINT p07_inv_recipient');
      stagedSlots.wipe();
      await lockIdentityKeys(client, [
        inv.inviter_identity_id,
        ...(inv.expected_identity_id ? [inv.expected_identity_id] : []),
      ]);
      if (inv.group_id !== null) {
        await client.query(`SELECT id FROM foundation.history_groups WHERE id = $1::uuid FOR UPDATE`, [inv.group_id]);
        await client.query(
          `SELECT id FROM foundation.history_group_memberships WHERE group_id = $1::uuid ORDER BY identity_id ASC, id ASC FOR UPDATE`,
          [inv.group_id],
        );
      }
      await client.query(`SELECT id FROM foundation.history_group_invitations WHERE id = $1::uuid FOR UPDATE`, [inv.id]);
      await client.query(`
        UPDATE foundation.history_group_invitations
           SET state = $2, closed_at = clock_timestamp(), close_reason = $3
         WHERE id = $1::uuid AND state = 'PENDING'`,
      [inv.id, state, closeReason]);
      await client.query('COMMIT');
    };

    try {
      await verifyRecipientMatchesInvitation(
        client,
        ports.ring,
        ports.gate,
        inv,
        reader.identityId,
        input.claim.context.environment,
        number.e164,
      );
    } catch (error) {
      if (error instanceof RequestFailure
        && error.code === 'INVITATION_INVALID'
        && inv.state === 'PENDING'
        && hintTargetNumberMatches(ports.ring, inv, input.claim.context.environment, number.e164)) {
        const ownerChanged = await hasTargetNumberChangedOwner(
          client,
          ports.ring,
          ports.gate,
          inv,
          input.claim.context.environment,
          number.e164,
        );
        if (ownerChanged) {
          await closeInvitationAfterRecipientRollback('SUPERSEDED', 'FENCE_RESTORED');
          return deny('INVITATION_INVALID');
        }
        await client.query('ROLLBACK');
        stagedSlots.wipe();
        return deny('INVITATION_INVALID');
      }
      throw error;
    }

    if (inv.expired || inv.state === 'EXPIRED') {
      if (inv.state === 'PENDING') {
        await closeInvitationAfterRecipientRollback('EXPIRED', 'EXPIRED');
      }
      return deny('INVITATION_INVALID');
    }
    if (inv.state === 'REVOKED' || inv.state === 'DECLINED' || inv.state === 'ACCEPTED'
      || (inv.state === 'SUPERSEDED' && inv.close_reason === 'FENCE_RESTORED')) {
      return deny('INVITATION_INVALID');
    }
    if (inv.state === 'SUPERSEDED' && inv.close_reason === 'COMPOSITION_CHANGED') {
      return deny('INVITATION_SUPERSEDED');
    }

    // Check composition version vs destination_version (409 vs 412, §4.3).
    let currentGroupStateVersion = 0;
    if (inv.destination_kind === 'EXISTING_GROUP' && inv.group_id !== null) {
      const openGroupMems = lockedMemRows.filter((m) => m.group_id === inv.group_id && m.left_at === null);
      if (openGroupMems.some((m) => m.unresolved) || openGroupMems.length === 0) {
        return deny('INVITATION_INVALID');
      }
      const grp = lockedGroupRows.find((g) => g.id === inv.group_id);
      if (!grp || grp.state_version !== inv.destination_version) {
        await closeInvitationAfterRecipientRollback('SUPERSEDED', 'COMPOSITION_CHANGED');
        return deny('INVITATION_SUPERSEDED');
      }
      currentGroupStateVersion = grp.state_version;
    } else if (inv.destination_kind === 'NEW_GROUP') {
      if (postLockMemGroups.some((m) => m.identity_id === inv.inviter_identity_id && m.unresolved)) {
        return deny('INVITATION_INVALID');
      }
      const inviterGroup = postLockMemGroups.find((m) => m.identity_id === inv.inviter_identity_id && !m.unresolved);
      if (inviterGroup) {
        await closeInvitationAfterRecipientRollback('SUPERSEDED', 'COMPOSITION_CHANGED');
        return deny('INVITATION_SUPERSEDED');
      }
    }

    if (input.ifMatch !== String(inv.destination_version)) {
      return deny('PRECONDITION_FAILED');
    }

    // Check recipient does not already belong to a group (using locked postLockMemGroups).
    if (postLockMemGroups.some((m) => m.identity_id === reader.identityId)) {
      return deny('GROUP_CONFLICT');
    }
    if (inv.inviter_identity_id === reader.identityId) { return deny('GROUP_CONFLICT'); }

    // Consume proof in unified journal.
    const spent = await client.query(`
      INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
      VALUES ($1::uuid, 'GROUP_INVITATION', $2::uuid)
      ON CONFLICT (proof_id) DO NOTHING`,
    [proofId, inv.id]);
    if (spent.rowCount !== 1) { return deny('CHANNEL_PROOF_REQUIRED'); }

    let resultGroupId: string;
    let nextStateVersion: number;
    const accepterMembershipId = randomUUID();

    if (inv.destination_kind === 'NEW_GROUP') {
      resultGroupId = randomUUID();
      nextStateVersion = 1;
      await client.query(`
        INSERT INTO foundation.history_groups(id, origin_identity_id, created_by_invitation_id, state_version)
        VALUES ($1::uuid, $2::uuid, $3::uuid, 1)`,
      [resultGroupId, inv.inviter_identity_id, inv.id]);

      const founderMembershipId = randomUUID();
      await client.query(`
        INSERT INTO foundation.history_group_memberships
          (id, group_id, identity_id, membership_version, source_invitation_id, source_role)
        VALUES ($1::uuid, $2::uuid, $3::uuid, 1, $4::uuid, 'FOUNDER')`,
      [founderMembershipId, resultGroupId, inv.inviter_identity_id, inv.id]);

      await client.query(`
        INSERT INTO foundation.history_group_memberships
          (id, group_id, identity_id, membership_version, source_invitation_id, source_role)
        VALUES ($1::uuid, $2::uuid, $3::uuid, 1, $4::uuid, 'ACCEPTER')`,
      [accepterMembershipId, resultGroupId, reader.identityId, inv.id]);
    } else {
      if (inv.group_id === null) {
        return deny('NOT_FOUND');
      }
      resultGroupId = inv.group_id;
      const { rows: [maxVer] } = await client.query<{ next_ver: number }>(`
        SELECT coalesce(max(membership_version), 0) + 1 AS next_ver
          FROM foundation.history_group_memberships
         WHERE group_id = $1::uuid AND identity_id = $2::uuid`,
      [resultGroupId, reader.identityId]);
      const memVer = maxVer?.next_ver ?? 1;

      await client.query(`
        INSERT INTO foundation.history_group_memberships
          (id, group_id, identity_id, membership_version, source_invitation_id, source_role)
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, 'ACCEPTER')`,
      [accepterMembershipId, resultGroupId, reader.identityId, memVer, inv.id]);
      nextStateVersion = currentGroupStateVersion + 1;
    }

    // Consume invitation BEFORE bumping group state_version (terminal guard checks destination_version = state_version).
    const consumed = await client.query(`
      UPDATE foundation.history_group_invitations
         SET state = 'ACCEPTED'
       WHERE id = $1::uuid AND state = 'PENDING' AND expires_at > clock_timestamp()
         AND destination_version = $2`,
    [inv.id, inv.destination_version]);
    if (consumed.rowCount !== 1) { return deny('INVITATION_SUPERSEDED'); }

    if (inv.destination_kind === 'EXISTING_GROUP') {
      await client.query(`
        UPDATE foundation.history_groups SET state_version = state_version + 1 WHERE id = $1::uuid`,
      [resultGroupId]);
    }

    await sweepInvitationsInScope(client, resultGroupId, inv.inviter_identity_id);
    await sweepInvitationsInScope(client, resultGroupId, reader.identityId);

    const correlationId = randomUUID();
    const auditId = await recordAuditInTx(client, 'P07_GROUP_INVITATION_ACCEPTED', correlationId, {
      invitationId: inv.id,
      groupId: resultGroupId,
      membershipId: accepterMembershipId,
      inviterIdentityId: inv.inviter_identity_id,
      inviterEndpointId: inv.inviter_endpoint_id,
      accepterIdentityId: reader.identityId,
      accepterEndpointId: reader.endpointId,
      expectedEndpointId: inv.expected_endpoint_id,
      endpointMatchedExpected: inv.expected_endpoint_id !== null && inv.expected_endpoint_id === reader.endpointId,
    });

    await client.query(`
      INSERT INTO foundation.history_group_command_results
        (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
         result_invitation_id, result_group_id, result_membership_id,
         accept_proof_id, accept_endpoint_id, audit_id, state_version)
      VALUES ('ACCEPT_INVITATION', $1, $2, $3, $4, 'ACCEPTED',
              $5::uuid, $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::uuid, $11)`,
    [
      actorScope,
      keyHmac.digest,
      fpHmac.keyId,
      fpHmac.digest,
      inv.id,
      resultGroupId,
      accepterMembershipId,
      proofId,
      reader.endpointId,
      auditId,
      nextStateVersion,
    ]);

    await touchIdentityActivity(client, reader.identityId);
    await stagedSlots.flush();
    flushed = true;
    await client.query('COMMIT');
    return {
      applied: true,
      replayed: false,
      groupId: resultGroupId,
      membershipId: accepterMembershipId,
      stateVersion: nextStateVersion,
    };
  } catch (error) {
    if (!flushed) {
      stagedSlots.wipe();
    }
    await client.query('ROLLBACK').catch(() => undefined);
    const pgErr = error as { code?: string };
    if (pgErr.code === '23505') { return deny('GROUP_CONFLICT'); }
    throw error;
  } finally {
    client.release();
  }
}

export async function declineInvitation(
  pool: Pick<Pool, 'connect'>,
  ports: InvitationServicePorts,
  input: {
    readonly token: string;
    readonly claim: { readonly context: P07ChannelContext; readonly proof: P07ChannelProof };
    readonly idempotencyKey: string;
  },
): Promise<{ readonly replayed: boolean; readonly declined: true }> {
  if (!UUID.test(input.idempotencyKey)) { return deny('INVALID_REQUEST'); }

  const client = await pool.connect();
  const stagedSlots = stageKeySlots(ports.keySlots);
  let flushed = false;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    const number = requireProof(ports.ring, input.claim.context, input.claim.proof);
    const tokenDigests = allTokenDigests(ports.ring, input.token);

    const { rows: [preEp] } = await client.query<{ id: string }>(`
      SELECT e.id
        FROM foundation.channel_connections cc
        JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
       WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4`,
    [input.claim.context.connectionId, input.claim.context.subject, input.claim.context.provider, input.claim.context.environment]);

    if (preEp) {
      const preActorScope = `C:${preEp.id}`;
      const preKeyNamespace = 'DECLINE_INVITATION';
      const preKeyIntent = `${preActorScope}:${input.idempotencyKey}`;
      const preAllKeyDigests = allIdempotencyDigests(ports.ring, preKeyNamespace, preKeyIntent);
      const preFpNamespace = `DECLINE_INVITATION:FP:${preActorScope}`;

      const { rows: [probe] } = await client.query<{ one: number }>(`
        SELECT 1 AS one
          FROM foundation.history_group_command_results
         WHERE operation = 'DECLINE_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])
         LIMIT 1`,
      [preActorScope, preAllKeyDigests]);

      if (probe) {
        const preReader = await lockReaderContext(client, ports.gate, input.claim.context);
        const { rows: [openPeriod] } = await client.query<{
          id: string;
          number_digest: Buffer;
          digest_key_id: string;
        }>(`
          SELECT id, number_digest, digest_key_id
            FROM foundation.phone_identity_numbers
           WHERE identity_id = $1::uuid AND valid_to IS NULL
           LIMIT 1`,
        [preReader.identityId]);
        if (!openPeriod) { return deny('INVITATION_INVALID'); }
        await ports.gate.assertScopeResolved(client, 'NUMBER', openPeriod.id, 'INVITATION_INVALID');
        let openMatches = false;
        try {
          openMatches = digestMatches(
            ports.ring,
            openPeriod.digest_key_id,
            input.claim.context.environment,
            number.e164,
            openPeriod.number_digest,
          );
        } catch {
          openMatches = false;
        }
        if (!openMatches) { return deny('INVITATION_INVALID'); }

        await client.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
          [`DECLINE_INVITATION:${preActorScope}:${input.idempotencyKey}`],
        );

        const { rows: [existing] } = await client.query<{
          fingerprint_key_id: string;
          fingerprint: Buffer;
        }>(`
          SELECT fingerprint_key_id, fingerprint
            FROM foundation.history_group_command_results
           WHERE operation = 'DECLINE_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
        [preActorScope, preAllKeyDigests]);

        if (existing) {
          const fpMatches = tokenDigests.some((td) =>
            verifyIdempotencyHmac({
              ring: ports.ring,
              keyId: existing.fingerprint_key_id,
              namespace: preFpNamespace,
              canonicalIntent: JSON.stringify({ tokenSha256: td.toString('hex') }),
              digest: existing.fingerprint,
            }),
          );
          if (!fpMatches) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          await client.query('COMMIT');
          return { replayed: true, declined: true };
        }
      }
    }

    const hint = await loadInvitationByToken(client, ports.ring, input.token, false);
    if (!hint) { return deny('INVITATION_INVALID'); }
    if (!hintTargetNumberMatches(ports.ring, hint, input.claim.context.environment, number.e164)) {
      return deny('INVITATION_INVALID');
    }
    if (hint.state !== 'PENDING' || hint.expired) {
      return deny('INVITATION_INVALID');
    }

    const extraIdentityIds = [
      hint.inviter_identity_id,
      ...(hint.expected_identity_id ? [hint.expected_identity_id] : []),
    ];
    const hasControls = await hasChannelConnectionControls(client);
    const { rows: [preBound] } = await client.query<{ id: string }>(`
      SELECT b.id
        FROM foundation.channel_connections cc
        ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
        JOIN foundation.channel_endpoints e ON e.connection_id = cc.id AND e.subject = $2
        JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
       WHERE cc.id = $1::uuid AND cc.provider = $3 AND cc.environment = $4
         AND cc.state = 'ACTIVE' AND e.state = 'ACTIVE'
         ${hasControls ? 'AND coalesce(ctl.maintenance, false) = false' : ''}`,
    [input.claim.context.connectionId, input.claim.context.subject, input.claim.context.provider, input.claim.context.environment]);

    await client.query('SAVEPOINT p07_inv_recipient');
    const reader: AuthorizedReaderContext = await resolveInvitationRecipient(async () => {
      if (preBound) {
        return await lockReaderContext(client, ports.gate, input.claim.context, { extraIdentityIds });
      }
      const state = await decideContinuation(client, {
        ring: ports.ring,
        keySlots: stagedSlots.slots,
        activityPolicy: ports.activityPolicy,
        revocationGate: ports.gate,
      }, { claim: input.claim, creatingRequest: false, extraIdentityIds });
      return await loadEffectiveReaderBinding(client, input.claim.context, state);
    });

    const actorScope = `C:${reader.endpointId}`;
    const keyNamespace = 'DECLINE_INVITATION';
    const keyIntent = `${actorScope}:${input.idempotencyKey}`;
    const keyHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: keyNamespace,
      canonicalIntent: keyIntent,
    });
    const allKeyDigests = allIdempotencyDigests(ports.ring, keyNamespace, keyIntent);
    const activeTokenSha256Hex = tokenDigest(ports.ring, input.token).digest.toString('hex');
    const fpPayload = JSON.stringify({
      tokenSha256: activeTokenSha256Hex,
    });
    const fpNamespace = `DECLINE_INVITATION:FP:${actorScope}`;
    const fpHmac = idempotencyHmac({
      ring: ports.ring,
      namespace: fpNamespace,
      canonicalIntent: fpPayload,
    });

    await client.query(
      `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 734311::bigint))`,
      [`DECLINE_INVITATION:${actorScope}:${input.idempotencyKey}`],
    );

    const { rows: [existing] } = await client.query<{
      fingerprint_key_id: string;
      fingerprint: Buffer;
    }>(`
      SELECT fingerprint_key_id, fingerprint
        FROM foundation.history_group_command_results
       WHERE operation = 'DECLINE_INVITATION' AND actor_scope = $1 AND key_digest = ANY($2::bytea[])`,
    [actorScope, allKeyDigests]);

    if (existing) {
      const fpMatches = tokenDigests.some((td) =>
        verifyIdempotencyHmac({
          ring: ports.ring,
          keyId: existing.fingerprint_key_id,
          namespace: fpNamespace,
          canonicalIntent: JSON.stringify({ tokenSha256: td.toString('hex') }),
          digest: existing.fingerprint,
        }),
      );
      if (!fpMatches) {
        return deny('IDEMPOTENCY_KEY_REUSED');
      }
      await client.query('COMMIT');
      return { replayed: true, declined: true };
    }
    const inv = await loadInvitationByToken(client, ports.ring, input.token, true);
    if (!inv) { return deny('INVITATION_INVALID'); }
    await ports.gate.assertScopeResolved(client, 'INVITATION', inv.id, 'INVITATION_INVALID');

    await verifyRecipientMatchesInvitation(
      client,
      ports.ring,
      ports.gate,
      inv,
      reader.identityId,
      input.claim.context.environment,
      number.e164,
    );

    if (inv.state !== 'PENDING' || inv.expired) {
      return deny('INVITATION_INVALID');
    }

    await client.query(`
      UPDATE foundation.history_group_invitations
         SET state = 'DECLINED', closed_at = clock_timestamp(), close_reason = 'DECLINED'
       WHERE id = $1::uuid AND state = 'PENDING'`,
    [inv.id]);

    const correlationId = randomUUID();
    const auditId = await recordAuditInTx(client, 'P07_GROUP_INVITATION_DECLINED', correlationId, {
      invitationId: inv.id,
      declinedByIdentityId: reader.identityId,
      declinedByEndpointId: reader.endpointId,
    });

    await client.query(`
      INSERT INTO foundation.history_group_command_results
        (operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
         result_invitation_id, audit_id)
      VALUES ('DECLINE_INVITATION', $1, $2, $3, $4, 'DECLINED', $5::uuid, $6::uuid)`,
    [actorScope, keyHmac.digest, fpHmac.keyId, fpHmac.digest, inv.id, auditId]);

    await stagedSlots.flush();
    flushed = true;
    await client.query('COMMIT');
    return { replayed: false, declined: true };
  } catch (error) {
    if (!flushed) {
      stagedSlots.wipe();
    }
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
