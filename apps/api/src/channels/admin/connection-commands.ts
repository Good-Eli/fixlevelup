import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
// P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`): the maintenance-OFF acceleration is an
// optional R-safe port, so this module never imports `src/notifications/handler.ts`.
import {
  DEFAULT_DEFERRED_NOTIFICATION_WAKEUP,
  type DeferredNotificationWakeupPort,
} from '../../common/deferred-notification-wakeup.js';
import { refuse } from './errors.js';
import {
  commit, currentPolicy, expectVersion, lockCatalogPointer, replayed, resourceLock, tryLockConnectionAggregate,
} from './journal.js';
import type { AdminActor, ChannelAdminConfig, CommandRequest } from './journal.js';
import { evaluateReadiness } from './readiness.js';
import type {
  AppliedOutcome, ChannelReasonBody, CreateChannelConnectionBody, RecordChannelCapabilityEvidenceBody,
  RequestChannelReadinessChecksBody, ReviseChannelConnectionConfigurationBody, RevokeLiveAcceptanceBody,
  SetChannelMaintenanceBody, StartChannelLiveAcceptanceBody,
} from './types.js';

/**
 * Connection-level P07-ADM commands (docs/P07-06-CONTRACT.md §4.2, §4.4). Every function
 * runs inside the caller's `withChannelAdmin` transaction; any refusal is a
 * `ChannelAdminFailure` that rolls the whole transaction back and is never journalled.
 */

/** Exactly the eight send types of `handler.ts`; `P07_NOTIFICATION_RECONCILE` is excluded on purpose (§4.4 п.2). */
export const MAINTENANCE_OFF_ACCELERATED_TYPES = Object.freeze([
  'REQUEST_EFFECT_RECORDED', 'REQUEST_READY_FOR_ASSIGNMENT', 'REQUEST_CALLBACK_INTENT', 'P07_NOTIFICATION_RESERVE',
  'P07_CLIENT_MESSAGE', 'P07_INQUIRY_REPLY', 'P07_NOTIFICATION_COPY', 'P07_MEMBERSHIP_REMOVED_NOTICE',
] as const);

export async function createChannelConnection(client: PoolClient, actor: AdminActor,
  request: CommandRequest<CreateChannelConnectionBody>): Promise<AppliedOutcome> {
  const body = request.body;
  await resourceLock(client, `p07-adm:conn:${body.provider}:${body.environment}:${body.externalConnectionId}`);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  const existing = await client.query(`SELECT 1 FROM foundation.channel_connections
    WHERE provider = $1 AND environment = $2 AND external_connection_id = $3`,
  [body.provider, body.environment, body.externalConnectionId]);
  if (existing.rowCount !== 0) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_connections (id, provider, external_connection_id, environment, state)
    VALUES ($1, $2, $3, $4, 'ACTIVE')`, [id, body.provider, body.externalConnectionId, body.environment]);
  await client.query(`INSERT INTO foundation.channel_connection_controls
      (connection_id, current_revision, maintenance, maintenance_reason, row_version, updated_by)
    VALUES ($1, NULL, false, NULL, 1, $2)`, [id, actor.staffId]);
  return commit(client, actor, request, { entityId: id, rowVersion: 1 }, {
    reason: body.reason, connectionId: id, provider: body.provider, environment: body.environment });
}

export async function reviseChannelConnectionConfiguration(client: PoolClient, actor: AdminActor, connectionId: string,
  request: CommandRequest<ReviseChannelConnectionConfigurationBody>): Promise<AppliedOutcome> {
  const locked = await tryLockConnectionAggregate(client, connectionId, { key: 'shared', row: 'KEY SHARE', controls: 'UPDATE' });
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { controls } = locked;
  expectVersion(request, controls.rowVersion);
  const body = request.body;
  const next = (await client.query<{ revision: string }>(`SELECT (coalesce(max(revision), 0) + 1)::text AS revision
    FROM foundation.channel_connection_revisions WHERE connection_id = $1`, [connectionId])).rows[0];
  const revision = Number(next?.revision ?? '1');
  const revisionId = randomUUID();
  await client.query(`INSERT INTO foundation.channel_connection_revisions
      (id, connection_id, revision, credential_key_version, protocol_ref, secret_ref, configuration_digest, reason, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
  [revisionId, connectionId, revision, body.credentialKeyVersion, body.protocolRef, body.secretRef,
    body.configurationDigest, body.reason, actor.staffId]);
  const obsolete = await client.query(`UPDATE foundation.channel_check_runs SET state = 'OBSOLETE'
    WHERE connection_id = $1 AND state IN ('PENDING', 'RUNNING')`, [connectionId]);
  const aborted = await client.query(`UPDATE foundation.channel_live_acceptance_runs
    SET state = 'ABORTED', completed_at = clock_timestamp()
    WHERE connection_id = $1 AND state IN ('PENDING', 'RUNNING')`, [connectionId]);
  const rowVersion = controls.rowVersion + 1;
  await client.query(`UPDATE foundation.channel_connection_controls
    SET current_revision = $2, row_version = $3, updated_by = $4, updated_at = clock_timestamp()
    WHERE connection_id = $1`, [connectionId, revision, rowVersion, actor.staffId]);
  return commit(client, actor, request, { entityId: revisionId, rowVersion }, {
    reason: body.reason, connectionId, oldRevision: controls.currentRevision, newRevision: revision,
    credentialKeyVersion: body.credentialKeyVersion, protocolRef: body.protocolRef,
    obsoleteCheckRuns: obsolete.rowCount ?? 0, abortedLiveRuns: aborted.rowCount ?? 0 });
}

interface CurrentVersion { revision: number; credentialKeyVersion: string; protocolRef: string }
async function currentVersion(client: PoolClient, connectionId: string, revision: number | null): Promise<CurrentVersion | undefined> {
  if (revision === null) { return undefined; }
  const row = (await client.query<{ credential_key_version: string; protocol_ref: string }>(
    `SELECT credential_key_version, protocol_ref FROM foundation.channel_connection_revisions
     WHERE connection_id = $1 AND revision = $2`, [connectionId, revision])).rows[0];
  return row ? { revision, credentialKeyVersion: row.credential_key_version, protocolRef: row.protocol_ref } : undefined;
}

export async function requestChannelReadinessChecks(client: PoolClient, actor: AdminActor, connectionId: string,
  request: CommandRequest<RequestChannelReadinessChecksBody>): Promise<AppliedOutcome> {
  const locked = await tryLockConnectionAggregate(client, connectionId, { key: 'shared', row: 'KEY SHARE', controls: 'SHARE' });
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { connection, controls } = locked;
  expectVersion(request, controls.rowVersion);
  const version = await currentVersion(client, connectionId, controls.currentRevision);
  if (!version) { return refuse('CHANNEL_EVIDENCE_MISSING'); }
  const runIds: string[] = [];
  for (const kind of request.body.kinds) {
    const id = randomUUID();
    runIds.push(id);
    await client.query(`INSERT INTO foundation.channel_check_runs
        (id, connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref,
         requested_by, correlation_id, state, due_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', clock_timestamp())`,
    [id, connectionId, connection.environment, kind, version.revision, version.credentialKeyVersion, version.protocolRef,
      actor.staffId, randomUUID()]);
  }
  return commit(client, actor, request, { entityId: connectionId, runIds, rowVersion: controls.rowVersion }, {
    connectionId, kinds: request.body.kinds, configurationRevision: version.revision,
    credentialKeyVersion: version.credentialKeyVersion, protocolRef: version.protocolRef });
}

export async function recordChannelCapabilityEvidence(client: PoolClient, actor: AdminActor, connectionId: string,
  request: CommandRequest<RecordChannelCapabilityEvidenceBody>): Promise<AppliedOutcome> {
  const locked = await tryLockConnectionAggregate(client, connectionId, { key: 'shared', row: 'KEY SHARE', controls: 'SHARE' });
  const body = request.body;
  // The D idempotency scope (§4.2 inv. 3) serializes two first writes of one scope.
  await resourceLock(client, `p07-adm:d:${connectionId}:${body.environment}:${body.purpose}:${body.capability}:${body.protocolRef}`);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { connection, controls } = locked;
  expectVersion(request, controls.rowVersion);
  if (body.environment !== connection.environment || body.platform !== connection.provider) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const duplicate = await client.query(`SELECT 1 FROM foundation.channel_capability_evidence
    WHERE connection_id = $1 AND environment = $2 AND purpose = $3 AND capability = $4 AND protocol_ref = $5
      AND effective_from = $6::timestamptz AND supersedes_id IS NULL`,
  [connectionId, body.environment, body.purpose, body.capability, body.protocolRef, body.effectiveFrom]);
  if (duplicate.rowCount !== 0) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  const policy = await currentPolicy(client);
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_capability_evidence
      (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
       source_checksum, status, effective_from, valid_until, reviewer_staff_id, reason, supersedes_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz,
       $12::timestamptz + make_interval(days => $13::int), $14, $15, NULL)`,
  [id, connectionId, body.environment, body.platform, body.purpose, body.capability, body.protocolRef, body.sourceType,
    body.sourceRef, body.sourceChecksum, body.status, body.effectiveFrom, policy.dTtlDays, actor.staffId, body.reason]);
  return commit(client, actor, request, { entityId: id, rowVersion: controls.rowVersion }, {
    reason: body.reason, connectionId, capability: body.capability, status: body.status, sourceType: body.sourceType,
    protocolRef: body.protocolRef, effectiveFrom: body.effectiveFrom, policyRevision: policy.revision });
}

interface EvidenceRow {
  id: string; connection_id: string; environment: string; platform: string; purpose: string; capability: string;
  protocol_ref: string; source_type: string; source_ref: string; source_checksum: string; status: string;
}

export async function revokeChannelCapabilityEvidence(client: PoolClient, actor: AdminActor, evidenceId: string,
  request: CommandRequest<ChannelReasonBody>): Promise<AppliedOutcome> {
  await resourceLock(client, `p07-adm:revoke-d:${evidenceId}`);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  const target = (await client.query<EvidenceRow>(`SELECT id, connection_id, environment, platform, purpose, capability,
      protocol_ref, source_type, source_ref, source_checksum, status
    FROM foundation.channel_capability_evidence WHERE id = $1`, [evidenceId])).rows[0];
  if (!target) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  if (target.status === 'REVOKED') { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const prior = (await client.query<{ id: string; reason: string }>(`SELECT id, reason
    FROM foundation.channel_capability_evidence WHERE supersedes_id = $1`, [evidenceId])).rows[0];
  if (prior) {
    if (prior.reason !== request.body.reason) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
    const outcome = await commit(client, actor, request, { entityId: prior.id }, {
      reason: request.body.reason, revokedEvidenceId: evidenceId, repeated: true });
    return { ...outcome, replayed: true };
  }
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_capability_evidence
      (id, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
       source_checksum, status, effective_from, valid_until, reviewer_staff_id, reason, supersedes_id)
    SELECT $1, connection_id, environment, platform, purpose, capability, protocol_ref, source_type, source_ref,
       source_checksum, 'REVOKED', effective_from, valid_until, $2, $3, id
    FROM foundation.channel_capability_evidence WHERE id = $4`, [id, actor.staffId, request.body.reason, evidenceId]);
  return commit(client, actor, request, { entityId: id }, {
    reason: request.body.reason, revokedEvidenceId: evidenceId, connectionId: target.connection_id,
    capability: target.capability, protocolRef: target.protocol_ref });
}

export async function startChannelLiveAcceptance(client: PoolClient, actor: AdminActor, config: ChannelAdminConfig,
  connectionId: string, request: CommandRequest<StartChannelLiveAcceptanceBody>): Promise<AppliedOutcome> {
  const locked = await tryLockConnectionAggregate(client, connectionId, { key: 'shared', row: 'KEY SHARE', controls: 'SHARE' });
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { connection, controls } = locked;
  expectVersion(request, controls.rowVersion);
  const verdict = await evaluateReadiness(client, { connectionId }, config.environment);
  // C-live is not a precondition of its own acceptance run (no cycle).
  const blockers = verdict.blockers.filter(blocker => blocker.layer !== 'C-live');
  if (blockers.length > 0 || verdict.version === null) {
    const code = blockers.some(b => b.code === 'CHANNEL_MAINTENANCE_CONFLICT') ? 'CHANNEL_MAINTENANCE_CONFLICT'
      : blockers.some(b => b.code === 'CHANNEL_EVIDENCE_STALE') ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING';
    return refuse(code, blockers);
  }
  const body = request.body;
  if (verdict.bindingEvidenceId !== body.capabilityEvidenceId) {
    const known = await client.query(`SELECT 1 FROM foundation.channel_capability_evidence
      WHERE id = $1 AND connection_id = $2 AND capability = 'BINDING'`, [body.capabilityEvidenceId, connectionId]);
    return refuse(known.rowCount === 0 ? 'CHANNEL_EVIDENCE_NOT_FOUND' : 'CHANNEL_EVIDENCE_STALE');
  }
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_live_acceptance_runs
      (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref,
       capability_evidence_id, purpose, participant_ref, authorization_ref, requested_by, state)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'REQUEST_CONFIRMATION', $8, $9, $10, 'PENDING')`,
  [id, connectionId, connection.environment, verdict.version.revision, verdict.version.credentialKeyVersion,
    verdict.version.protocolRef, body.capabilityEvidenceId, body.participantRef, body.authorizationRef, actor.staffId]);
  return commit(client, actor, request, { entityId: id, runIds: [id], rowVersion: controls.rowVersion }, {
    connectionId, configurationRevision: Number(verdict.version.revision),
    credentialKeyVersion: verdict.version.credentialKeyVersion, protocolRef: verdict.version.protocolRef,
    capabilityEvidenceId: body.capabilityEvidenceId });
}

export async function abortChannelLiveAcceptanceRun(client: PoolClient, actor: AdminActor, runId: string,
  request: CommandRequest<ChannelReasonBody>): Promise<AppliedOutcome> {
  const run = (await client.query<{ state: string; connection_id: string }>(`SELECT state, connection_id
    FROM foundation.channel_live_acceptance_runs WHERE id = $1 FOR UPDATE`, [runId])).rows[0];
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!run) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  if (run.state === 'DONE' || run.state === 'FAILED') { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  if (run.state === 'ABORTED') {
    const outcome = await commit(client, actor, request, { entityId: runId }, {
      reason: request.body.reason, runId, connectionId: run.connection_id, repeated: true });
    return { ...outcome, replayed: true };
  }
  await client.query(`UPDATE foundation.channel_live_acceptance_runs SET state = 'ABORTED', completed_at = clock_timestamp()
    WHERE id = $1`, [runId]);
  return commit(client, actor, request, { entityId: runId }, {
    reason: request.body.reason, runId, connectionId: run.connection_id, oldState: run.state, newState: 'ABORTED' });
}

export async function revokeLiveAcceptance(client: PoolClient, actor: AdminActor, acceptanceId: string,
  request: CommandRequest<RevokeLiveAcceptanceBody>): Promise<AppliedOutcome> {
  await resourceLock(client, `p07-adm:revoke-live:${acceptanceId}`);
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  const target = (await client.query<{ status: string; connection_id: string; run_id: string }>(`SELECT status,
    connection_id, run_id FROM foundation.channel_live_acceptances WHERE id = $1`, [acceptanceId])).rows[0];
  if (!target) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  if (target.status === 'REVOKED') { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const prior = (await client.query<{ id: string; revoke_reason: string }>(`SELECT id, revoke_reason
    FROM foundation.channel_live_acceptances WHERE revokes_id = $1`, [acceptanceId])).rows[0];
  if (prior) {
    if (prior.revoke_reason !== request.body.reason) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
    const outcome = await commit(client, actor, request, { entityId: prior.id }, {
      reason: request.body.reason, revokedAcceptanceId: acceptanceId, repeated: true });
    return { ...outcome, replayed: true };
  }
  const id = randomUUID();
  await client.query(`INSERT INTO foundation.channel_live_acceptances
      (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
       capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id,
       revokes_id, revoke_reason)
    SELECT $1, run_id, connection_id, environment, 'REVOKED', configuration_revision, credential_key_version, protocol_ref,
       capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, $2, id, $3
    FROM foundation.channel_live_acceptances WHERE id = $4`, [id, actor.staffId, request.body.reason, acceptanceId]);
  return commit(client, actor, request, { entityId: id }, {
    reason: request.body.reason, revokedAcceptanceId: acceptanceId, runId: target.run_id, connectionId: target.connection_id });
}

export async function setChannelMaintenance(client: PoolClient, actor: AdminActor, connectionId: string,
  request: CommandRequest<SetChannelMaintenanceBody>,
  wakeup: DeferredNotificationWakeupPort = DEFAULT_DEFERRED_NOTIFICATION_WAKEUP): Promise<AppliedOutcome> {
  // (1) FOR UPDATE → (2) EXCLUSIVE → (5) KEY SHARE → (6) FOR UPDATE.
  const pointer = await lockCatalogPointer(client, 'UPDATE');
  const locked = await tryLockConnectionAggregate(client, connectionId, { key: 'exclusive', row: 'KEY SHARE', controls: 'UPDATE' });
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { controls } = locked;
  expectVersion(request, controls.rowVersion);
  const body = request.body;
  const rowVersion = controls.rowVersion + 1;
  if (body.mode === 'ON') {
    const published = await client.query(`SELECT 1 FROM foundation.channel_offer_catalog_entries e
      JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
      WHERE e.catalog_id = $1 AND v.offer_enabled AND v.connection_id = $2`, [pointer.catalogId, connectionId]);
    if (published.rowCount !== 0) { return refuse('CHANNEL_MAINTENANCE_CONFLICT'); }
    await client.query(`UPDATE foundation.channel_connection_controls
      SET maintenance = true, maintenance_reason = $2, row_version = $3, updated_by = $4, updated_at = clock_timestamp()
      WHERE connection_id = $1`, [connectionId, body.reason, rowVersion, actor.staffId]);
    return commit(client, actor, request, { entityId: connectionId, rowVersion }, {
      reason: body.reason, connectionId, mode: 'ON', oldMaintenance: controls.maintenance, catalogId: pointer.catalogId });
  }
  await client.query(`UPDATE foundation.channel_connection_controls
    SET maintenance = false, maintenance_reason = NULL, row_version = $2, updated_by = $3, updated_at = clock_timestamp()
    WHERE connection_id = $1`, [connectionId, rowVersion, actor.staffId]);
  // Lease-free deferred send rows only; never the reconcile barrier (§4.4 п.2).
  const acceleratedOutboxRows = await wakeup.accelerateDeferredNotifications(client);
  return commit(client, actor, request, { entityId: connectionId, rowVersion }, {
    reason: body.reason, connectionId, mode: 'OFF', oldMaintenance: controls.maintenance,
    acceleratedOutboxRows });
}

export async function setChannelConnectionState(client: PoolClient, actor: AdminActor, connectionId: string,
  target: 'SUSPENDED' | 'ACTIVE', request: CommandRequest<ChannelReasonBody>): Promise<AppliedOutcome> {
  // (2) EXCLUSIVE → (5) FOR NO KEY UPDATE → (6) FOR UPDATE; nodes (1), (3), (4) are never taken.
  const locked = await tryLockConnectionAggregate(client, connectionId,
    { key: 'exclusive', row: 'NO KEY UPDATE', controls: 'UPDATE' });
  // Journal first: a replayed Suspend after a Resume must not suspend the active connection again.
  const replay = await replayed(client, actor, request);
  if (replay) { return replay; }
  if (!locked) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const { connection, controls } = locked;
  expectVersion(request, controls.rowVersion);
  if (connection.state === target) { return refuse('CHANNEL_EVIDENCE_CONFLICT'); }
  await client.query('UPDATE foundation.channel_connections SET state = $2 WHERE id = $1', [connectionId, target]);
  const rowVersion = controls.rowVersion + 1;
  await client.query(`UPDATE foundation.channel_connection_controls
    SET row_version = $2, updated_by = $3, updated_at = clock_timestamp() WHERE connection_id = $1`,
  [connectionId, rowVersion, actor.staffId]);
  return commit(client, actor, request, { entityId: connectionId, rowVersion }, {
    reason: request.body.reason, connectionId, oldState: connection.state, newState: target, attention: true });
}
