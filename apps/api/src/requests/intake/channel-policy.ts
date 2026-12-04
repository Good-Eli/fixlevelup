import { randomUUID } from 'node:crypto';
import type { P07ProofAdmission } from '@fixlevelup/p03-contracts/p07';
import type { PoolClient } from 'pg';
import { DEFAULT_ACTIVITY_POLICY, type ActivityPolicy } from '../identity/continuation.js';
import { deny } from './errors.js';

/**
 * P07-06 §4.5 — the current channel settings (D90, D91, D95).
 *
 * `ChannelPolicy.current(client)` reads node (7) `channel_policy_current` + its immutable
 * `channel_policy_versions` row with a plain MVCC `SELECT` (no row lock), in the CALLER's
 * transaction: every decision records the revision it was taken under. Before migration
 * 040 the tables do not exist and the reviewed defaults are returned (`versionId = null`).
 */
export interface ChannelPolicySnapshot {
  readonly versionId: string | null;
  readonly revision: number | null;
  readonly inactivityMonths: number;
  readonly proofTtlMinutes: number;
  readonly callbackDailyLimit: number;
  readonly ctechTtlHours: number;
  readonly cliveTtlDays: number;
  readonly dTtlDays: number;
}

/** The defaults of migration 040 (version 1) — also the pre-040 fallback. */
export const DEFAULT_CHANNEL_POLICY: ChannelPolicySnapshot = Object.freeze({
  versionId: null,
  revision: null,
  inactivityMonths: 6,
  proofTtlMinutes: 15,
  callbackDailyLimit: 3,
  ctechTtlHours: 24,
  cliveTtlDays: 90,
  dTtlDays: 365,
});

export interface ChannelPolicyPort {
  readonly current: (client: PoolClient) => Promise<ChannelPolicySnapshot>;
}

/*
 * Presence of 040 is cached per pooled connection, and only once it is TRUE: migrations
 * are forward-only, so a table that exists never disappears under a live connection.
 */
const present = new WeakSet<object>();

async function policyTablesPresent(client: PoolClient): Promise<boolean> {
  if (present.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('foundation.channel_policy_current') IS NOT NULL AS present");
  if (row?.present === true) { present.add(client); return true; }
  return false;
}

interface PolicyRow {
  readonly id: string;
  readonly revision: string;
  readonly inactivity_months: number;
  readonly proof_ttl_minutes: number;
  readonly callback_daily_limit: number;
  readonly ctech_ttl_hours: number;
  readonly clive_ttl_days: number;
  readonly d_ttl_days: number;
}

export async function currentChannelPolicy(client: PoolClient): Promise<ChannelPolicySnapshot> {
  if (!await policyTablesPresent(client)) { return DEFAULT_CHANNEL_POLICY; }
  // Plain MVCC read: no FOR SHARE — `UpdateChannelPolicy` (node 7) is never waited on.
  const { rows: [row] } = await client.query<PolicyRow>(
    `SELECT v.id, v.revision::text AS revision, v.inactivity_months, v.proof_ttl_minutes,
            v.callback_daily_limit, v.ctech_ttl_hours, v.clive_ttl_days, v.d_ttl_days
       FROM foundation.channel_policy_current c
       JOIN foundation.channel_policy_versions v ON v.id = c.version_id
      WHERE c.singleton`);
  // 040 seeds version 1; a missing pointer is a broken installation, never "defaults".
  if (!row) { throw new Error('Channel policy pointer is missing'); }
  return Object.freeze({
    versionId: row.id,
    revision: Number(row.revision),
    inactivityMonths: row.inactivity_months,
    proofTtlMinutes: row.proof_ttl_minutes,
    callbackDailyLimit: row.callback_daily_limit,
    ctechTtlHours: row.ctech_ttl_hours,
    cliveTtlDays: row.clive_ttl_days,
    dTtlDays: row.d_ttl_days,
  });
}

export const ChannelPolicy: ChannelPolicyPort = Object.freeze({ current: currentChannelPolicy });

/** The revision label stored with a decision: `policy:<revision>` (§4.5). */
export function channelPolicyRevisionLabel(policy: ChannelPolicySnapshot): string | null {
  return policy.revision === null ? null : `policy:${String(policy.revision)}`;
}

/**
 * `activityPolicy` port backed by the current settings (§4.5, `inactivity_months`).
 * Before 040 it answers `DEFAULT_ACTIVITY_POLICY` unchanged.
 */
export async function channelActivityPolicy(client: PoolClient): Promise<ActivityPolicy> {
  const policy = await currentChannelPolicy(client);
  const revision = channelPolicyRevisionLabel(policy);
  if (revision === null) { return DEFAULT_ACTIVITY_POLICY; }
  return Object.freeze({ months: policy.inactivityMonths, revision });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const admissionTablePresent = new WeakSet<object>();

async function proofAdmissionTablePresent(client: PoolClient): Promise<boolean> {
  if (admissionTablePresent.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('foundation.channel_proof_admission_records') IS NOT NULL AS present");
  if (row?.present === true) { admissionTablePresent.add(client); return true; }
  return false;
}

export interface ProofAdmissionInput {
  readonly connectionId: string;
  readonly externalEventId: string;
  readonly issuedAt: string;
  readonly receivedAt?: string;
}

export interface ProofAdmissionResult {
  readonly admission: P07ProofAdmission;
  readonly admissionRecordId: string | null;
  readonly policyRevision: number | null;
  readonly policyVersionId: string | null;
}

export interface ProofAdmissionPort {
  readonly admitForEvent: (client: PoolClient, input: ProofAdmissionInput) => Promise<ProofAdmissionResult>;
}

interface ProofAdmissionRow {
  readonly id: string;
  readonly policy_version_id: string;
  readonly policy_revision: string;
  readonly proof_issued_at: Date;
  readonly received_at: Date;
  readonly valid_until: Date;
  readonly fresh: boolean;
}

/**
 * P07-06 §4.5 — `ProofAdmissionService.admitForEvent`: records the proof admission verdict
 * once per `(connection_id, external_event_id)` under `ChannelPolicy.current(client).proofTtlMinutes`.
 * Replays return the stored verdict without recomputing against a newer policy or clock.
 */
export async function admitChannelProofForEvent(
  client: PoolClient,
  input: ProofAdmissionInput,
): Promise<ProofAdmissionResult> {
  if (!UUID_RE.test(input.connectionId)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  const externalEventId = input.externalEventId;
  if (externalEventId.length === 0 || externalEventId.length > 160 || !/\S/.test(externalEventId)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  const issuedMs = Date.parse(input.issuedAt);
  if (!Number.isFinite(issuedMs)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  let receivedMs: number;
  if (input.receivedAt !== undefined) {
    receivedMs = Date.parse(input.receivedAt);
    if (!Number.isFinite(receivedMs)) {
      return deny('CHANNEL_PROOF_REQUIRED');
    }
  } else {
    const { rows: [clock] } = await client.query<{ now_ts: Date }>('SELECT clock_timestamp() AS now_ts');
    receivedMs = clock ? clock.now_ts.getTime() : Date.now();
  }

  const policy = await currentChannelPolicy(client);
  const ttlMs = policy.proofTtlMinutes * 60_000;
  const validUntilMs = issuedMs + ttlMs;
  const issuedIso = new Date(issuedMs).toISOString();
  const receivedIso = new Date(receivedMs).toISOString();
  const validUntilIso = new Date(validUntilMs).toISOString();
  const fresh = issuedMs <= receivedMs && receivedMs <= validUntilMs && issuedMs < validUntilMs;

  if (!await proofAdmissionTablePresent(client) || policy.versionId === null || policy.revision === null) {
    return {
      admission: { receivedAt: receivedIso, validUntil: validUntilIso, fresh },
      admissionRecordId: null,
      policyRevision: policy.revision,
      policyVersionId: policy.versionId,
    };
  }

  const candidateId = randomUUID();
  await client.query(
    `INSERT INTO foundation.channel_proof_admission_records (
       id, connection_id, external_event_id, policy_version_id, policy_revision,
       proof_issued_at, received_at, valid_until, fresh
     )
     VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::bigint, $6::timestamptz, $7::timestamptz, $8::timestamptz, $9)
     ON CONFLICT (connection_id, external_event_id) DO NOTHING`,
    [
      candidateId,
      input.connectionId,
      externalEventId,
      policy.versionId,
      String(policy.revision),
      issuedIso,
      receivedIso,
      validUntilIso,
      fresh,
    ],
  );

  const { rows: [row] } = await client.query<ProofAdmissionRow>(
    `SELECT id, policy_version_id, policy_revision::text AS policy_revision,
            proof_issued_at, received_at, valid_until, fresh
       FROM foundation.channel_proof_admission_records
      WHERE connection_id = $1::uuid AND external_event_id = $2`,
    [input.connectionId, externalEventId],
  );
  if (!row) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  if (row.proof_issued_at.getTime() !== issuedMs) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }

  return {
    admission: {
      receivedAt: row.received_at.toISOString(),
      validUntil: row.valid_until.toISOString(),
      fresh: row.fresh,
    },
    admissionRecordId: row.id,
    policyRevision: Number(row.policy_revision),
    policyVersionId: row.policy_version_id,
  };
}

export const ProofAdmissionService: ProofAdmissionPort = Object.freeze({
  admitForEvent: admitChannelProofForEvent,
});
