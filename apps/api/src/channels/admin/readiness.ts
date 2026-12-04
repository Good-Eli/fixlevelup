import type { PoolClient } from 'pg';
import { CHANNEL_CHECK_KINDS, REQUEST_CONFIRMATION_CAPABILITIES } from './types.js';
import type { ChannelEnvironment, ChannelEvidenceFailure, ChannelProvider, ReadinessBlocker } from './types.js';

/**
 * The ONE readiness evaluation of P07-06 (docs/P07-06-CONTRACT.md §4.3).
 *
 * Publication, `ValidateChannelPublication`, `GET /public/customer-channels`,
 * `RequestOffers`, `ChannelLinkPorts.readiness` and `StartChannelLiveAcceptance` all call
 * this function. It reads only; it never takes a row or advisory lock — every caller holds
 * the lock nodes of the DAG (§4.4) its own operation requires BEFORE calling it.
 *
 * `now` defaults to the database `clock_timestamp()` sampled once (microsecond precision),
 * which is what a caller inside a transaction must use; an explicit `now` is for read-only
 * projections that already sampled the clock.
 */
export type ReadinessQuery = Pick<PoolClient, 'query'>;

export interface ReadinessSubject {
  /** `customer_channel_option_versions.connection_id` (or the connection itself for connection-level views). */
  readonly connectionId: string | null;
}

export interface ReadinessLayers {
  readonly B: boolean;
  readonly cTech: boolean;
  readonly d: boolean;
  readonly cLive: boolean;
}

export interface ReadinessVerdict {
  readonly ready: boolean;
  /** Overall code: `CHANNEL_MAINTENANCE_CONFLICT` > `CHANNEL_EVIDENCE_STALE` > `CHANNEL_EVIDENCE_MISSING`; `null` when ready. */
  readonly code: ChannelEvidenceFailure | null;
  readonly blockers: readonly ReadinessBlocker[];
  /** Minimum `valid_until` of the 5 C-tech, 3 D and 1 C-live selected rows; `null` unless ready. */
  readonly validUntil: Date | null;
  readonly evaluatedAt: Date;
  readonly connectionId: string | null;
  readonly provider: ChannelProvider | null;
  readonly layers: ReadinessLayers;
  /** The current latest VERIFIED `BINDING` row of the current `protocol_ref` when layer D row for BINDING passes. */
  readonly bindingEvidenceId: string | null;
  /** The current configuration triple, when the connection has one. */
  readonly version: { readonly revision: string; readonly credentialKeyVersion: string; readonly protocolRef: string } | null;
}

interface ConnectionRow {
  id: string; provider: ChannelProvider; environment: ChannelEnvironment; state: string;
  current_revision: string | null; maintenance: boolean; credential_key_version: string | null; protocol_ref: string | null;
}
interface TripleRow { rev: string; cred: string; proto: string }
interface CheckRow extends TripleRow { check_kind: string; result: string; live: boolean; valid_until: Date }
interface EvidenceRow { id: string; capability: string; protocol_ref: string; status: string; source_type: string; live: boolean; valid_until: Date }
interface LiveRow extends TripleRow { id: string; status: string; capability_evidence_id: string; live: boolean; valid_until: Date }

const NOW_SQL = `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`;

/** Database clock with microsecond precision, as an ISO-8601 UTC string. */
export async function databaseNow(client: ReadinessQuery): Promise<string> {
  const row = (await client.query<{ now: string }>(NOW_SQL)).rows[0];
  if (!row) { throw new Error('Database clock unavailable'); }
  return row.now;
}

function minDate(dates: readonly Date[]): Date | null {
  let min: Date | null = null;
  for (const date of dates) { if (min === null || date.getTime() < min.getTime()) { min = date; } }
  return min;
}

export async function evaluateReadiness(client: ReadinessQuery, optionVersion: ReadinessSubject,
  environment: ChannelEnvironment, now?: Date | string): Promise<ReadinessVerdict> {
  const at = now === undefined ? await databaseNow(client) : typeof now === 'string' ? now : now.toISOString();
  const evaluatedAt = new Date(at);
  const blockers: ReadinessBlocker[] = [];
  const connectionId = optionVersion.connectionId;
  const connection = connectionId === null ? undefined : (await client.query<ConnectionRow>(
    `SELECT c.id, c.provider, c.environment, c.state, ctl.current_revision::text AS current_revision,
        coalesce(ctl.maintenance, false) AS maintenance, r.credential_key_version, r.protocol_ref
     FROM foundation.channel_connections c
     LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id
     LEFT JOIN foundation.channel_connection_revisions r ON r.connection_id = c.id AND r.revision = ctl.current_revision
     WHERE c.id = $1`, [connectionId])).rows[0];

  // B — the connection of the option version in the composition environment.
  const sameEnvironment = connection !== undefined && connection.environment === environment;
  const version = sameEnvironment && connection.current_revision !== null && connection.credential_key_version !== null
    && connection.protocol_ref !== null
    ? { revision: connection.current_revision, credentialKeyVersion: connection.credential_key_version, protocolRef: connection.protocol_ref }
    : null;
  let bPass = true;
  if (!sameEnvironment || connection.state !== 'ACTIVE' || version === null) {
    bPass = false;
    blockers.push({ layer: 'B', code: 'CHANNEL_EVIDENCE_MISSING' });
  }
  if (sameEnvironment && connection.maintenance) {
    bPass = false;
    blockers.push({ layer: 'B', code: 'CHANNEL_MAINTENANCE_CONFLICT' });
  }
  const isCurrent = (row: TripleRow) => version !== null && row.rev === version.revision
    && row.cred === version.credentialKeyVersion && row.proto === version.protocolRef;

  const checks = sameEnvironment ? (await client.query<CheckRow>(
    `SELECT DISTINCT ON (check_kind, configuration_revision, credential_key_version, protocol_ref)
        check_kind, configuration_revision::text AS rev, credential_key_version AS cred, protocol_ref AS proto,
        result, valid_until > $3::timestamptz AS live, valid_until
     FROM foundation.channel_readiness_checks
     WHERE connection_id = $1 AND environment = $2
     ORDER BY check_kind, configuration_revision, credential_key_version, protocol_ref,
        checked_at DESC, created_at DESC, id DESC`, [connection.id, environment, at])).rows : [];
  const evidence = sameEnvironment ? (await client.query<EvidenceRow>(
    `SELECT DISTINCT ON (e.capability, e.protocol_ref)
        e.id, e.capability, e.protocol_ref, e.status, e.source_type,
        e.valid_until > $4::timestamptz AS live, e.valid_until
     FROM foundation.channel_capability_evidence e
     WHERE e.connection_id = $1 AND e.environment = $2 AND e.platform = $3 AND e.purpose = 'REQUEST_CONFIRMATION'
       AND e.capability = ANY($5::text[]) AND e.effective_from <= $4::timestamptz AND e.status <> 'REVOKED'
       AND NOT EXISTS (SELECT 1 FROM foundation.channel_capability_evidence x WHERE x.supersedes_id = e.id)
     ORDER BY e.capability, e.protocol_ref, e.effective_from DESC, e.created_at DESC, e.id DESC`,
  [connection.id, environment, connection.provider, at, [...REQUEST_CONFIRMATION_CAPABILITIES]])).rows : [];
  const lives = sameEnvironment ? (await client.query<LiveRow>(
    `SELECT DISTINCT ON (a.configuration_revision, a.credential_key_version, a.protocol_ref)
        a.id, a.configuration_revision::text AS rev, a.credential_key_version AS cred, a.protocol_ref AS proto,
        a.status, a.capability_evidence_id, a.valid_until > $3::timestamptz AS live, a.valid_until
     FROM foundation.channel_live_acceptances a
     WHERE a.connection_id = $1 AND a.environment = $2 AND a.status IN ('PASS', 'FAIL')
       AND NOT EXISTS (SELECT 1 FROM foundation.channel_live_acceptances x WHERE x.revokes_id = a.id)
     ORDER BY a.configuration_revision, a.credential_key_version, a.protocol_ref,
        a.completed_at DESC, a.created_at DESC, a.id DESC`, [connection.id, environment, at])).rows : [];

  // C-tech — every kind's latest row of the current triple is a live PASS.
  const validUntils: Date[] = [];
  let cTechPass = true;
  for (const kind of CHANNEL_CHECK_KINDS) {
    const rows = checks.filter(row => row.check_kind === kind);
    const current = rows.find(isCurrent);
    if (current && current.result === 'PASS' && current.live) { validUntils.push(current.valid_until); continue; }
    cTechPass = false;
    const stale = rows.some(row => !isCurrent(row) && row.result === 'PASS' && row.live);
    blockers.push({ layer: 'C-tech', code: stale ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING', detail: kind });
  }

  // D — the latest unrevoked row of each bundle capability for the current protocol passes.
  const passes = (row: EvidenceRow | undefined): row is EvidenceRow => row !== undefined && row.status === 'VERIFIED'
    && row.source_type !== 'OWNER_ASSUMPTION' && row.live;
  const currentProtocol = version?.protocolRef ?? null;
  const failingCapabilities: string[] = [];
  let bindingEvidenceId: string | null = null;
  for (const capability of REQUEST_CONFIRMATION_CAPABILITIES) {
    const row = evidence.find(item => item.capability === capability && item.protocol_ref === currentProtocol);
    if (passes(row)) {
      validUntils.push(row.valid_until);
      if (capability === 'BINDING') { bindingEvidenceId = row.id; }
    } else { failingCapabilities.push(capability); }
  }
  const dPass = failingCapabilities.length === 0;
  if (!dPass) {
    const protocols = new Set(evidence.map(row => row.protocol_ref).filter(protocol => protocol !== currentProtocol));
    const stale = [...protocols].some(protocol => REQUEST_CONFIRMATION_CAPABILITIES.every(capability =>
      passes(evidence.find(item => item.capability === capability && item.protocol_ref === protocol))));
    for (const capability of failingCapabilities) {
      blockers.push({ layer: 'D', code: stale ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING', detail: capability });
    }
  }

  // C-live — the latest unrevoked result of the current triple is a live PASS anchored to the current BINDING row.
  const live = lives.find(isCurrent);
  const cLivePass = live !== undefined && live.status === 'PASS' && live.live && dPass
    && bindingEvidenceId !== null && live.capability_evidence_id === bindingEvidenceId;
  if (cLivePass) { validUntils.push(live.valid_until); } else {
    const stale = lives.some(row => !isCurrent(row) && row.status === 'PASS' && row.live);
    blockers.push({ layer: 'C-live', code: stale ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING' });
  }

  const ready = blockers.length === 0;
  const code: ChannelEvidenceFailure | null = ready ? null
    : blockers.some(b => b.code === 'CHANNEL_MAINTENANCE_CONFLICT') ? 'CHANNEL_MAINTENANCE_CONFLICT'
      : blockers.some(b => b.code === 'CHANNEL_EVIDENCE_STALE') ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING';
  return Object.freeze({
    ready, code, blockers: Object.freeze(blockers), validUntil: ready ? minDate(validUntils) : null, evaluatedAt,
    connectionId: connection?.id ?? null, provider: connection?.provider ?? null,
    layers: Object.freeze({ B: bPass, cTech: cTechPass, d: dPass, cLive: cLivePass }),
    bindingEvidenceId, version,
  });
}

/** The overall code of a blocker subset (same priority as the verdict). */
export function blockerCode(blockers: readonly ReadinessBlocker[]): ChannelEvidenceFailure {
  if (blockers.some(b => b.code === 'CHANNEL_MAINTENANCE_CONFLICT')) { return 'CHANNEL_MAINTENANCE_CONFLICT'; }
  return blockers.some(b => b.code === 'CHANNEL_EVIDENCE_STALE') ? 'CHANNEL_EVIDENCE_STALE' : 'CHANNEL_EVIDENCE_MISSING';
}
