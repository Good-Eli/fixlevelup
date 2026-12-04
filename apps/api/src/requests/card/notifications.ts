/**
 * P07-05a · Staff card projection of undelivered notifications (docs/P07-05-CONTRACT.md §3.9).
 */
import { NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { P05Context } from '../../authz/authorization.service.js';
import type {
  AttemptFailureCode,
  AttemptKind,
  NotificationPurpose,
  SettledBy,
} from '../../notifications/routing.js';
import { lockRequestSession } from '../../settings/legal/index.js';
import { lockConsent, resolveStaffBasis, submitEdge } from '../intake/basis.js';
import type { StaffEvidence, StaffEvidencePort } from '../intake/basis.js';
import { checkedReceipt } from '../intake/effects.js';
import { deny } from '../intake/errors.js';
import { requestRow } from '../intake/store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface UndeliveredNotificationItem {
  readonly id: string;
  readonly sourceId: string;
  readonly recipientIdentityId: string;
  readonly purpose: NotificationPurpose;
  readonly attemptKind: AttemptKind;
  readonly state: 'FAILED' | 'UNKNOWN';
  readonly failureCode: AttemptFailureCode | null;
  readonly settledBy: SettledBy | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

export type StaffUndeliveredNotificationItem = Omit<UndeliveredNotificationItem, 'recipientIdentityId'>;

export function toStaffUndeliveredNotificationItem(
  item: UndeliveredNotificationItem,
): StaffUndeliveredNotificationItem {
  return {
    id: item.id,
    sourceId: item.sourceId,
    purpose: item.purpose,
    attemptKind: item.attemptKind,
    state: item.state,
    failureCode: item.failureCode,
    settledBy: item.settledBy,
    createdAt: item.createdAt,
    settledAt: item.settledAt,
  };
}

/**
 * Two-step projection (§3.9):
 * 1. Pick the latest attempt per `(source_id, recipient_identity_id, purpose)` across all states
 *    (RESERVE supersedes PRIMARY).
 * 2. Keep only rows where `state IN ('FAILED', 'UNKNOWN')`, newest first.
 */
export async function listUndeliveredNotifications(
  client: PoolClient,
  requestId: string,
): Promise<UndeliveredNotificationItem[]> {
  const { rows } = await client.query<{
    id: string;
    source_id: string;
    recipient_identity_id: string;
    purpose: NotificationPurpose;
    attempt_kind: AttemptKind;
    state: 'FAILED' | 'UNKNOWN';
    failure_code: AttemptFailureCode | null;
    settled_by: SettledBy | null;
    created_at_utc: string;
    settled_at_utc: string | null;
  }>(`
    WITH latest AS (
      SELECT DISTINCT ON (source_id, recipient_identity_id, purpose)
             id,
             source_id,
             recipient_identity_id,
             purpose,
             attempt_kind,
             state,
             failure_code,
             settled_by,
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc,
             to_char(settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS settled_at_utc,
             created_at
        FROM foundation.notification_attempts
       WHERE request_id = $1::uuid
       ORDER BY source_id, recipient_identity_id, purpose,
                (attempt_kind = 'RESERVE') DESC, created_at DESC, id DESC
    )
    SELECT id, source_id, recipient_identity_id, purpose, attempt_kind,
           state, failure_code, settled_by, created_at_utc, settled_at_utc
      FROM latest
     WHERE state IN ('FAILED', 'UNKNOWN')
     ORDER BY created_at DESC, id DESC`,
  [requestId]);

  return rows.map((row) => ({
    id: row.id,
    sourceId: row.source_id,
    recipientIdentityId: row.recipient_identity_id,
    purpose: row.purpose,
    attemptKind: row.attempt_kind,
    state: row.state,
    failureCode: row.failure_code,
    settledBy: row.settled_by,
    createdAt: row.created_at_utc,
    settledAt: row.settled_at_utc,
  }));
}

/**
 * Staff-authorized wrapper for `listUndeliveredNotifications` (§3.9):
 * enforces the same city-grant, lock, and legal-basis check as reading the request card.
 */
export async function readStaffUndeliveredNotifications(
  staff: P05Context,
  requestId: string,
  hasChannelRequests = true,
  staffEvidence?: StaffEvidencePort,
): Promise<{ readonly items: readonly StaffUndeliveredNotificationItem[] }> {
  if (typeof requestId !== 'string' || !UUID_RE.test(requestId)) {
    return deny('INVALID_REQUEST');
  }
  const row = await requestRow(staff.client, requestId, false);
  if (!row) {
    return deny('NOT_FOUND');
  }
  try {
    await staff.authorizeCity(row.city_id);
  } catch (err) {
    if (err instanceof NotFoundException) {
      return deny('NOT_FOUND');
    }
    throw err;
  }
  if (!(await staff.hasCityGrant('requests.read', row.city_id))) {
    return deny('NOT_FOUND');
  }

  const edge = await submitEdge(staff.client, { requestId });
  if (edge) {
    if (!(await lockRequestSession(staff.client, edge.session_id))) {
      return deny('NOT_READY');
    }
    if (!(await lockConsent(staff.client, edge))) {
      return deny('NOT_READY');
    }
  }

  const lockedRow = await requestRow(staff.client, row.id, true);
  if (!lockedRow || lockedRow.city_id !== row.city_id) {
    return deny('NOT_FOUND');
  }
  if (edge) {
    const receipt = await checkedReceipt(staff.client, lockedRow, edge.event_id);
    if (receipt.command !== edge.submit_command || receipt.principal !== `F:${edge.session_id}` || receipt.version !== 1) {
      return deny('NOT_READY');
    }
  }

  const basis = await resolveStaffBasis(staff.client, lockedRow, edge, staffEvidence, hasChannelRequests);
  if (!basis.historical) {
    return { items: [] };
  }

  let isCurrent: ((evidence: StaffEvidence) => boolean) | undefined;
  if (basis.manualEvidence) {
    if (!staffEvidence?.openRegistry) {
      return deny('NOT_READY');
    }
    isCurrent = await staffEvidence.openRegistry(staff.client);
    const clock = await staff.recheck();
    if (!(basis.expiresAtMs === null || clock.getTime() < basis.expiresAtMs) || !isCurrent(basis.manualEvidence)) {
      return { items: [] };
    }
  }

  if (!hasChannelRequests) {
    return { items: [] };
  }
  const items = await listUndeliveredNotifications(staff.client, lockedRow.id);
  if (!(await basis.historicalLive())) {
    return { items: [] };
  }
  const finalClock = await staff.recheck();
  if (
    basis.manualEvidence
    && isCurrent
    && (!(basis.expiresAtMs === null || finalClock.getTime() < basis.expiresAtMs) || !isCurrent(basis.manualEvidence))
  ) {
    return { items: [] };
  }

  return { items: items.map(toStaffUndeliveredNotificationItem) };
}
