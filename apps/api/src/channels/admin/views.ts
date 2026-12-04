import type { PoolClient } from 'pg';
import { refuse } from './errors.js';
import { currentPolicy } from './journal.js';
import type { ChannelAdminConfig } from './journal.js';
import { databaseNow, evaluateReadiness } from './readiness.js';
import type { ReadinessVerdict } from './readiness.js';
import type {
  ChannelCapability, ChannelCheckKind, ChannelConnectionDetailDTO, ChannelConnectionListDTO, ChannelConnectionRevisionDTO,
  ChannelConnectionSummaryDTO, ChannelEnvironment, ChannelEvidenceSource, ChannelOptionAdminDTO, ChannelOptionsCatalogDTO,
  ChannelOptionsHistoryDTO, ChannelPolicyDTO, ChannelProvider, LiveRevokeReason, PublicCustomerChannelsDTO,
} from './types.js';

/** Read projections of P07-ADM (docs/P07-06-CONTRACT.md §6). No secrets, tokens or raw platform data. */
type Query = Pick<PoolClient, 'query'>;

const iso = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value === null ? null : value.toISOString());

interface ConnectionRow {
  id: string; provider: ChannelProvider; external_connection_id: string; environment: ChannelEnvironment;
  state: 'ACTIVE' | 'SUSPENDED'; maintenance: boolean | null; maintenance_reason: string | null; row_version: string | null;
  current_revision: string | null;
}
interface RevisionRow {
  id: string; revision: string; credential_key_version: string; protocol_ref: string; secret_ref: string;
  configuration_digest: string; reason: string; created_by: string; created_at: Date;
}

function revisionDto(row: RevisionRow): ChannelConnectionRevisionDTO {
  return { id: row.id, revision: Number(row.revision), credentialKeyVersion: row.credential_key_version,
    protocolRef: row.protocol_ref, secretRef: row.secret_ref, configurationDigest: row.configuration_digest,
    reason: row.reason, createdBy: row.created_by, createdAt: iso(row.created_at) };
}

function readinessDto(verdict: ReadinessVerdict): ChannelConnectionSummaryDTO['readiness'] {
  return { ready: verdict.ready, validUntil: isoOrNull(verdict.validUntil), blockers: verdict.blockers };
}

const CONNECTION_SQL = `SELECT c.id, c.provider, c.external_connection_id, c.environment, c.state,
    ctl.maintenance, ctl.maintenance_reason, ctl.row_version::text, ctl.current_revision::text
  FROM foundation.channel_connections c
  LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id`;
const REVISION_SQL = `SELECT id, connection_id, revision::text, credential_key_version, protocol_ref, secret_ref,
    configuration_digest, reason, created_by, created_at FROM foundation.channel_connection_revisions`;

async function summary(client: Query, config: ChannelAdminConfig, row: ConnectionRow, revisions: readonly RevisionRow[],
  now: string): Promise<ChannelConnectionSummaryDTO> {
  const current = row.current_revision === null ? undefined : revisions.find(r => r.revision === row.current_revision);
  const verdict = await evaluateReadiness(client, { connectionId: row.id }, config.environment, now);
  return { id: row.id, provider: row.provider, externalConnectionId: row.external_connection_id, environment: row.environment,
    state: row.state, maintenance: row.maintenance === true, maintenanceReason: row.maintenance_reason,
    rowVersion: Number(row.row_version ?? '0'), currentRevision: current ? revisionDto(current) : null,
    readiness: readinessDto(verdict) };
}

export async function listChannelConnections(client: Query, config: ChannelAdminConfig): Promise<ChannelConnectionListDTO> {
  const now = await databaseNow(client);
  const rows = (await client.query<ConnectionRow>(`${CONNECTION_SQL} ORDER BY c.provider, c.environment, c.created_at, c.id`)).rows;
  const revisions = (await client.query<RevisionRow & { connection_id: string }>(`${REVISION_SQL}
    WHERE (connection_id, revision) IN (SELECT connection_id, current_revision FROM foundation.channel_connection_controls
      WHERE current_revision IS NOT NULL)`)).rows;
  const items: ChannelConnectionSummaryDTO[] = [];
  for (const row of rows) {
    items.push(await summary(client, config, row, revisions.filter(r => r.connection_id === row.id), now));
  }
  return { items };
}

export async function readChannelConnection(client: Query, config: ChannelAdminConfig, id: string): Promise<ChannelConnectionDetailDTO> {
  const now = await databaseNow(client);
  const row = (await client.query<ConnectionRow>(`${CONNECTION_SQL} WHERE c.id = $1`, [id])).rows[0];
  if (!row || row.row_version === null) { return refuse('CHANNEL_EVIDENCE_NOT_FOUND'); }
  const revisions = (await client.query<RevisionRow>(`${REVISION_SQL} WHERE connection_id = $1 ORDER BY revision DESC`, [id])).rows;
  const base = await summary(client, config, row, revisions, now);
  const runs = (await client.query<{ id: string; check_kind: ChannelCheckKind; configuration_revision: string;
    credential_key_version: string; protocol_ref: string; state: ChannelConnectionDetailDTO['checkRuns'][number]['state'];
    attempt_count: number; due_at: Date; created_at: Date }>(`SELECT id, check_kind, configuration_revision::text,
      credential_key_version, protocol_ref, state, attempt_count, due_at, created_at
    FROM foundation.channel_check_runs WHERE connection_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`, [id])).rows;
  const checks = (await client.query<{ id: string; run_id: string; check_kind: ChannelCheckKind; result: 'PASS' | 'FAIL' | 'UNKNOWN';
    configuration_revision: string; credential_key_version: string; protocol_ref: string; checked_at: Date; valid_until: Date;
    reason_code: string | null; evidence_ref: string }>(`SELECT id, run_id, check_kind, result, configuration_revision::text,
      credential_key_version, protocol_ref, checked_at, valid_until, reason_code, evidence_ref::text
    FROM foundation.channel_readiness_checks WHERE connection_id = $1 ORDER BY checked_at DESC, created_at DESC, id DESC LIMIT 200`,
  [id])).rows;
  const evidence = (await client.query<{ id: string; capability: ChannelCapability; protocol_ref: string;
    source_type: ChannelEvidenceSource; source_ref: string; source_checksum: string;
    status: 'PENDING' | 'VERIFIED' | 'DENIED' | 'REVOKED'; effective_from: Date; valid_until: Date; reviewer_staff_id: string;
    reason: string; supersedes_id: string | null; created_at: Date }>(`SELECT id, capability, protocol_ref, source_type, source_ref,
      source_checksum, status, effective_from, valid_until, reviewer_staff_id, reason, supersedes_id, created_at
    FROM foundation.channel_capability_evidence WHERE connection_id = $1
    ORDER BY effective_from DESC, created_at DESC, id DESC LIMIT 200`, [id])).rows;
  const liveRuns = (await client.query<{ id: string; configuration_revision: string; credential_key_version: string;
    protocol_ref: string; capability_evidence_id: string; state: ChannelConnectionDetailDTO['liveAcceptanceRuns'][number]['state'];
    started_at: Date | null; completed_at: Date | null; created_at: Date }>(`SELECT id, configuration_revision::text,
      credential_key_version, protocol_ref, capability_evidence_id, state, started_at, completed_at, created_at
    FROM foundation.channel_live_acceptance_runs WHERE connection_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`, [id])).rows;
  const lives = (await client.query<{ id: string; run_id: string; status: 'PASS' | 'FAIL' | 'REVOKED'; configuration_revision: string;
    credential_key_version: string; protocol_ref: string; capability_evidence_id: string; report_ref: string;
    report_checksum: string; completed_at: Date; valid_until: Date; reviewer_staff_id: string; revokes_id: string | null;
    revoke_reason: LiveRevokeReason | null; created_at: Date }>(`SELECT id, run_id, status, configuration_revision::text,
      credential_key_version, protocol_ref, capability_evidence_id, report_ref, report_checksum, completed_at, valid_until,
      reviewer_staff_id, revokes_id, revoke_reason, created_at
    FROM foundation.channel_live_acceptances WHERE connection_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`, [id])).rows;
  return {
    ...base,
    revisions: revisions.map(revisionDto),
    checkRuns: runs.map(r => ({ id: r.id, checkKind: r.check_kind, configurationRevision: Number(r.configuration_revision),
      credentialKeyVersion: r.credential_key_version, protocolRef: r.protocol_ref, state: r.state, attemptCount: r.attempt_count,
      dueAt: iso(r.due_at), createdAt: iso(r.created_at) })),
    readinessChecks: checks.map(c => ({ id: c.id, runId: c.run_id, checkKind: c.check_kind, result: c.result,
      configurationRevision: Number(c.configuration_revision), credentialKeyVersion: c.credential_key_version,
      protocolRef: c.protocol_ref, checkedAt: iso(c.checked_at), validUntil: iso(c.valid_until), reasonCode: c.reason_code,
      evidenceRef: c.evidence_ref })),
    capabilityEvidence: evidence.map(e => ({ id: e.id, capability: e.capability, protocolRef: e.protocol_ref,
      sourceType: e.source_type, sourceRef: e.source_ref, sourceChecksum: e.source_checksum, status: e.status,
      effectiveFrom: iso(e.effective_from), validUntil: iso(e.valid_until), reviewerStaffId: e.reviewer_staff_id,
      reason: e.reason, supersedesId: e.supersedes_id, createdAt: iso(e.created_at) })),
    liveAcceptanceRuns: liveRuns.map(r => ({ id: r.id, configurationRevision: Number(r.configuration_revision),
      credentialKeyVersion: r.credential_key_version, protocolRef: r.protocol_ref, capabilityEvidenceId: r.capability_evidence_id,
      state: r.state, startedAt: isoOrNull(r.started_at), completedAt: isoOrNull(r.completed_at), createdAt: iso(r.created_at) })),
    liveAcceptances: lives.map(a => ({ id: a.id, runId: a.run_id, status: a.status,
      configurationRevision: Number(a.configuration_revision), credentialKeyVersion: a.credential_key_version,
      protocolRef: a.protocol_ref, capabilityEvidenceId: a.capability_evidence_id, reportRef: a.report_ref,
      reportChecksum: a.report_checksum, completedAt: iso(a.completed_at), validUntil: iso(a.valid_until),
      reviewerStaffId: a.reviewer_staff_id, revokesId: a.revokes_id, revokeReason: a.revoke_reason, createdAt: iso(a.created_at) })),
  };
}

export async function readChannelPolicy(client: Query): Promise<ChannelPolicyDTO> {
  const p = await currentPolicy(client);
  return { versionId: p.versionId, revision: p.revision, rowVersion: p.rowVersion, inactivityMonths: p.inactivityMonths,
    proofTtlMinutes: p.proofTtlMinutes, callbackDailyLimit: p.callbackDailyLimit, ctechTtlHours: p.ctechTtlHours,
    cliveTtlDays: p.cliveTtlDays, dTtlDays: p.dTtlDays, reason: p.reason, createdAt: iso(p.createdAt) };
}

interface VersionRow {
  id: string; option_id: string; provider: ChannelProvider; revision: string; lifecycle: 'DRAFT' | 'FINALIZED';
  offer_enabled: boolean; connection_id: string | null; display_label: string; display_order: number; row_version: string;
}

export async function readChannelOptionsCatalog(client: Query, config: ChannelAdminConfig): Promise<ChannelOptionsCatalogDTO> {
  const now = await databaseNow(client);
  const pointer = (await client.query<{ catalog_id: string; revision: string; row_version: string }>(`SELECT cur.catalog_id,
      v.revision::text, cur.row_version::text
    FROM foundation.channel_offer_catalog_current cur JOIN foundation.channel_offer_catalog_versions v ON v.id = cur.catalog_id
    WHERE cur.singleton`)).rows[0];
  if (!pointer) { throw new Error('Channel offer catalog pointer is missing'); }
  const options = (await client.query<{ id: string; provider: ChannelProvider }>(
    'SELECT id, provider FROM foundation.customer_channel_options ORDER BY provider')).rows;
  const columns = `v.id, v.option_id, v.provider, v.revision::text, v.lifecycle, v.offer_enabled, v.connection_id,
    v.display_label, v.display_order, v.row_version::text`;
  const published = (await client.query<VersionRow>(`SELECT ${columns} FROM foundation.channel_offer_catalog_entries e
    JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id WHERE e.catalog_id = $1`, [pointer.catalog_id])).rows;
  const drafts = (await client.query<VersionRow>(`SELECT ${columns} FROM foundation.customer_channel_option_versions v
    WHERE v.lifecycle = 'DRAFT'`)).rows;
  const result: ChannelOptionAdminDTO[] = [];
  for (const option of options) {
    const pub = published.find(v => v.option_id === option.id);
    const draft = drafts.find(v => v.option_id === option.id);
    const pubVerdict = pub && pub.offer_enabled
      ? await evaluateReadiness(client, { connectionId: pub.connection_id }, config.environment, now) : undefined;
    const shown = draft ?? pub;
    const shownVerdict = shown === pub ? pubVerdict : shown && shown.offer_enabled
      ? await evaluateReadiness(client, { connectionId: shown.connection_id }, config.environment, now) : undefined;
    result.push({
      optionId: option.id, provider: option.provider, purposeBundle: 'REQUEST_CONFIRMATION',
      published: pub ? { optionVersionId: pub.id, revision: Number(pub.revision), offerEnabled: pub.offer_enabled,
        connectionId: pub.connection_id, displayLabel: pub.display_label, displayOrder: pub.display_order } : null,
      draft: draft ? { optionVersionId: draft.id, revision: Number(draft.revision), rowVersion: Number(draft.row_version),
        offerEnabled: draft.offer_enabled, connectionId: draft.connection_id, displayLabel: draft.display_label,
        displayOrder: draft.display_order } : null,
      effectiveOfferable: pubVerdict?.ready === true,
      blockers: shownVerdict?.blockers ?? [],
      affects: 'NEW_REQUESTS_ONLY',
    });
  }
  return { catalogVersionId: pointer.catalog_id, catalogRevision: Number(pointer.revision), rowVersion: Number(pointer.row_version),
    purpose: 'REQUEST_CONFIRMATION', options: result };
}

/** Cursor = revision of the last returned catalog version (exclusive upper bound of the next page). */
export async function readChannelOptionsHistory(client: Query, limit: number, cursor: number | undefined): Promise<ChannelOptionsHistoryDTO> {
  const versions = (await client.query<{ id: string; revision: string; previous_id: string | null; reason: string;
    created_by: string | null; created_at: Date }>(`SELECT id, revision::text, previous_id, reason, created_by, created_at
    FROM foundation.channel_offer_catalog_versions
    WHERE $1::bigint IS NULL OR revision < $1::bigint ORDER BY revision DESC LIMIT $2`, [cursor ?? null, limit + 1])).rows;
  const page = versions.slice(0, limit);
  const entries = page.length === 0 ? [] : (await client.query<{ catalog_id: string; provider: ChannelProvider;
    option_version_id: string; offer_enabled: boolean; connection_id: string | null }>(`SELECT e.catalog_id, e.provider,
      e.option_version_id, v.offer_enabled, v.connection_id
    FROM foundation.channel_offer_catalog_entries e
    JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
    WHERE e.catalog_id = ANY($1::uuid[]) ORDER BY e.provider`, [page.map(v => v.id)])).rows;
  const last = page[page.length - 1];
  return {
    items: page.map(v => ({ catalogVersionId: v.id, catalogRevision: Number(v.revision), previousCatalogVersionId: v.previous_id,
      reason: v.reason, actorStaffId: v.created_by, createdAt: iso(v.created_at),
      entries: entries.filter(e => e.catalog_id === v.id).map(e => ({ provider: e.provider, optionVersionId: e.option_version_id,
        offerEnabled: e.offer_enabled, connectionId: e.connection_id })) })),
    ...(versions.length > limit && last ? { nextCursor: last.revision } : {}),
  };
}

/** Public catalog: only current, enabled AND ready options; `supportedActions: []` until P09B. */
export async function readPublicCustomerChannels(client: Query, config: ChannelAdminConfig): Promise<PublicCustomerChannelsDTO> {
  const now = await databaseNow(client);
  const pointer = (await client.query<{ catalog_id: string }>(
    'SELECT catalog_id FROM foundation.channel_offer_catalog_current WHERE singleton')).rows[0];
  if (!pointer) { throw new Error('Channel offer catalog pointer is missing'); }
  const rows = (await client.query<{ id: string; provider: ChannelProvider; connection_id: string | null; display_label: string;
    display_order: number }>(`SELECT v.id, v.provider, v.connection_id, v.display_label, v.display_order
    FROM foundation.channel_offer_catalog_entries e
    JOIN foundation.customer_channel_option_versions v ON v.id = e.option_version_id
    WHERE e.catalog_id = $1 AND v.offer_enabled AND v.lifecycle = 'FINALIZED'
    ORDER BY v.display_order, v.provider`, [pointer.catalog_id])).rows;
  const items: PublicCustomerChannelsDTO['items'][number][] = [];
  for (const row of rows) {
    const verdict = await evaluateReadiness(client, { connectionId: row.connection_id }, config.environment, now);
    if (!verdict.ready) { continue; }
    items.push({ optionVersionId: row.id, provider: row.provider, label: row.display_label, displayOrder: row.display_order,
      supportedActions: [] });
  }
  return { catalogVersionId: pointer.catalog_id, evaluatedAt: new Date(now).toISOString(), purpose: 'REQUEST_CONFIRMATION', items };
}
