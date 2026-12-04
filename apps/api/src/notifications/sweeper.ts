/**
 * P07-05a/05b · Exhausted outbox notification sweeper (docs/P07-05-CONTRACT.md §4.3, §4.6;
 * docs/P07-05-AUDIT.md R3-M3, E2, E8).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ClientStatus } from '@fixlevelup/p03-contracts/p07';
import { evaluateOwnerGroupBasis } from '../history/access/authorize.js';
import { RequestFailure } from '../requests/intake/errors.js';
import {
  canReconcileAdapter,
  closeMembershipNoticeConditionally,
  enqueueReconcileOutbox,
  enqueueReserveOutbox,
  isReserveEligible,
} from './handler.js';
import {
  assertConnectionLocksCover,
  ConnectionSetExpandedError,
  gatherIdentityScope,
  lockChannelEndpointsShare,
  lockEndpointBindingsAndPeriodsShare,
  lockGroupScopeShare,
  lockIdentitiesExclusive,
  lockRequestShare,
  withStableConnectionLocks,
} from './locks.js';
import { normalizeTimingConfig, type NotificationTimingConfig, type NotificationWorkerConfig } from './ports.js';
import {
  clientStatusOf,
  hasLiveOriginConsent,
  hasUnresolvedNumberScope,
  hasUnresolvedScope,
  listMessengersWithCommunicationRight,
  loadReceiptStatusTransition,
  loadRequestOriginAndVRoute,
  reconciliationKey,
  type AttemptKind,
  type NotificationPurpose,
} from './routing.js';

const STEP2_EVENT_TYPES = [
  'REQUEST_EFFECT_RECORDED',
  'REQUEST_READY_FOR_ASSIGNMENT',
  'REQUEST_CALLBACK_INTENT',
  'P07_NOTIFICATION_COPY',
  'P07_CLIENT_MESSAGE',
  'P07_INQUIRY_REPLY',
] as const;

type SkipReason =
  | 'NO_ROUTE'
  | 'BEFORE_ROUTE'
  | 'BACKLOG'
  | 'NO_STATUS_CHANGE'
  | 'SUPERSEDED'
  | 'COPY_INELIGIBLE';

async function runSingleRowTx<T>(
  pool: Pick<Pool, 'connect'>,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function recordSkip(client: PoolClient, outboxEventId: string, reason: SkipReason): Promise<'SKIPPED'> {
  await client.query(
    `INSERT INTO foundation.notification_outbox_skips (outbox_event_id, reason)
     VALUES ($1::uuid, $2)
     ON CONFLICT (outbox_event_id) DO NOTHING`,
    [outboxEventId, reason],
  );
  return 'SKIPPED';
}

async function insertSweptMissedAttempt(
  client: PoolClient,
  input: {
    readonly requestId: string | null;
    readonly sourceId: string;
    readonly recipientIdentityId: string;
    readonly purpose: NotificationPurpose;
    readonly outboxEventId: string;
    readonly requestVersion: number | null;
    readonly clientStatus: ClientStatus | null;
    readonly correlationId: string;
  },
): Promise<'SETTLED' | 'SKIPPED'> {
  const reconcileKey = reconciliationKey({
    sourceId: input.sourceId,
    recipientIdentityId: input.recipientIdentityId,
    purpose: input.purpose,
    attemptKind: 'PRIMARY',
  });
  const res = await client.query<{ id: string }>(
    `INSERT INTO foundation.notification_attempts (
       id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
       connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
       client_status, template_code, template_version, state, failure_code,
       settled_by, settled_at, reconciliation_key, correlation_id
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'PRIMARY',
       NULL, NULL, NULL, $6::uuid, $7::int,
       $8, $5, 1, 'FAILED', 'QUEUE_EXHAUSTED',
       'SWEEPER', clock_timestamp(), $9, $10::uuid
     )
     ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING
     RETURNING id`,
    [
      randomUUID(),
      input.requestId,
      input.sourceId,
      input.recipientIdentityId,
      input.purpose,
      input.outboxEventId,
      input.requestVersion,
      input.clientStatus,
      reconcileKey,
      input.correlationId,
    ],
  );
  if ((res.rowCount ?? 0) === 0) {
    return recordSkip(client, input.outboxEventId, 'SUPERSEDED');
  }
  return 'SETTLED';
}

async function settlePendingAttemptRow(
  client: PoolClient,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
  attemptId: string,
): Promise<boolean> {
  await config.gate.assertRuntimeReady(client);

  const { rows: [preview] } = await client.query<{
    recipient_identity_id: string;
    connection_id: string | null;
    endpoint_id: string | null;
    purpose: NotificationPurpose;
    source_id: string;
    request_id: string | null;
  }>(
    `SELECT recipient_identity_id, connection_id, endpoint_id, purpose, source_id, request_id
       FROM foundation.notification_attempts
      WHERE id = $1::uuid`,
    [attemptId],
  );
  if (!preview) {
    return false;
  }

  const initialConns = preview.connection_id ? [preview.connection_id] : [];
  const endpoints = preview.endpoint_id ? [preview.endpoint_id] : [];

  return withStableConnectionLocks(client, initialConns, async () => {
    await lockChannelEndpointsShare(client, endpoints);
    await lockEndpointBindingsAndPeriodsShare(client, [preview.recipient_identity_id], endpoints);
    await lockIdentitiesExclusive(client, [preview.recipient_identity_id]);
    if (preview.request_id !== null) {
      await lockRequestShare(client, preview.request_id);
    }
    if (preview.purpose === 'REMOVED_FROM_GROUP') {
      await client.query('SELECT id FROM foundation.membership_notices WHERE id = $1::uuid FOR UPDATE', [
        preview.source_id,
      ]);
    }

    const { rows: [attempt] } = await client.query<{
      id: string;
      request_id: string | null;
      source_id: string;
      recipient_identity_id: string;
      purpose: NotificationPurpose;
      attempt_kind: AttemptKind;
      connection_id: string | null;
      endpoint_id: string | null;
      in_flight: boolean;
      correlation_id: string;
    }>(
      `SELECT a.id, a.request_id, a.source_id, a.recipient_identity_id, a.purpose, a.attempt_kind,
              a.connection_id, a.endpoint_id, a.in_flight, a.correlation_id
         FROM foundation.notification_attempts a
         JOIN foundation.outbox_events o ON o.id = a.outbox_event_id
        WHERE a.id = $1::uuid
          AND a.state = 'PENDING'
          AND o.status = 'FAILED'
        FOR UPDATE OF a SKIP LOCKED`,
      [attemptId],
    );
    if (!attempt) {
      return false;
    }

    if (attempt.in_flight) {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'UNKNOWN', in_flight = false, settled_by = 'SWEEPER', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [attempt.id],
      );
      if (attempt.connection_id !== null) {
        const adapter = config.adapters.forConnection(attempt.connection_id);
        if (canReconcileAdapter(adapter)) {
          await enqueueReconcileOutbox(client, attempt.id, timing.reconcileDelayMs);
        }
      }
      if (attempt.purpose === 'REMOVED_FROM_GROUP') {
        await closeMembershipNoticeConditionally(client, {
          noticeId: attempt.source_id,
          attemptId: attempt.id,
          correlationId: attempt.correlation_id,
          attemptState: 'UNKNOWN',
          failureCode: null,
        });
      }
      return true;
    }

    await client.query(
      `UPDATE foundation.notification_attempts
          SET state = 'FAILED', failure_code = 'QUEUE_EXHAUSTED',
              settled_by = 'SWEEPER', settled_at = clock_timestamp()
        WHERE id = $1::uuid`,
      [attempt.id],
    );

    let isGroupCopy = false;
    if (attempt.request_id !== null) {
      const origin = await loadRequestOriginAndVRoute(client, attempt.request_id);
      isGroupCopy = origin?.identityId !== attempt.recipient_identity_id;
    }
    if (
      isReserveEligible(
        attempt.purpose,
        attempt.attempt_kind,
        'QUEUE_EXHAUSTED',
        attempt.endpoint_id,
        isGroupCopy,
      )
    ) {
      await enqueueReserveOutbox(client, attempt.id);
    }
    if (attempt.purpose === 'REMOVED_FROM_GROUP') {
      await closeMembershipNoticeConditionally(client, {
        noticeId: attempt.source_id,
        attemptId: attempt.id,
        correlationId: attempt.correlation_id,
        attemptState: 'FAILED',
        failureCode: 'QUEUE_EXHAUSTED',
      });
    }
    return true;
  });
}

async function settleMissedOutboxRow(
  client: PoolClient,
  config: NotificationWorkerConfig,
  outboxId: string,
): Promise<'SETTLED' | 'SKIPPED' | 'NONE'> {
  await config.gate.assertRuntimeReady(client);

  const { rows: [outbox] } = await client.query<{
    id: string;
    event_id: string;
    event_type: string;
    payload: unknown;
    created_at: Date;
  }>(
    `SELECT o.id, o.event_id, o.event_type, o.payload, o.created_at
       FROM foundation.outbox_events o
      WHERE o.id = $1::uuid
        AND o.status = 'FAILED'
        AND NOT EXISTS (SELECT 1 FROM foundation.notification_attempts a WHERE a.outbox_event_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM foundation.notification_outbox_skips s WHERE s.outbox_event_id = o.id)
      FOR UPDATE OF o SKIP LOCKED`,
    [outboxId],
  );
  if (!outbox) {
    return 'NONE';
  }

  if (
    outbox.event_type === 'REQUEST_EFFECT_RECORDED' ||
    outbox.event_type === 'REQUEST_READY_FOR_ASSIGNMENT' ||
    outbox.event_type === 'REQUEST_CALLBACK_INTENT'
  ) {
    if (config.notificationsSince === undefined) {
      return recordSkip(client, outbox.id, 'BACKLOG');
    }
    const since =
      config.notificationsSince instanceof Date
        ? config.notificationsSince.toISOString()
        : config.notificationsSince;
    const { rows: [bl] } = await client.query<{ is_backlog: boolean }>(
      'SELECT created_at < $2::timestamptz AS is_backlog FROM foundation.outbox_events WHERE id = $1::uuid',
      [outbox.id, since],
    );
    if (bl?.is_backlog) {
      return recordSkip(client, outbox.id, 'BACKLOG');
    }

    const receipt = await loadReceiptStatusTransition(client, outbox.event_id, outbox.id);
    if (!receipt) {
      return recordSkip(client, outbox.id, 'NO_STATUS_CHANGE');
    }
    const origin = await loadRequestOriginAndVRoute(client, receipt.requestId);
    if (!origin || origin.vRoute === null) {
      return recordSkip(client, outbox.id, 'NO_ROUTE');
    }
    if (receipt.version < origin.vRoute) {
      return recordSkip(client, outbox.id, 'BEFORE_ROUTE');
    }

    const curStatus = clientStatusOf(receipt.status);
    const prevStatus = receipt.previousStatus !== null ? clientStatusOf(receipt.previousStatus) : null;
    let purpose: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED';
    if (receipt.version === origin.vRoute) {
      purpose = 'REQUEST_ACCEPTED';
    } else if (curStatus !== prevStatus) {
      purpose = 'STATUS_CHANGED';
    } else {
      return recordSkip(client, outbox.id, 'NO_STATUS_CHANGE');
    }
    if (curStatus === 'UNKNOWN') {
      return recordSkip(client, outbox.id, 'NO_STATUS_CHANGE');
    }

    return withStableConnectionLocks(client, [origin.connectionId], async () => {
      await lockChannelEndpointsShare(client, [origin.endpointId]);
      await lockEndpointBindingsAndPeriodsShare(client, [origin.identityId], [origin.endpointId]);
      await lockIdentitiesExclusive(client, [origin.identityId]);
      await lockRequestShare(client, receipt.requestId);

      const liveOrigin = await loadRequestOriginAndVRoute(client, receipt.requestId);
      if (!liveOrigin || liveOrigin.vRoute === null) {
        return recordSkip(client, outbox.id, 'NO_ROUTE');
      }
      if (receipt.version < liveOrigin.vRoute) {
        return recordSkip(client, outbox.id, 'BEFORE_ROUTE');
      }

      if (purpose === 'STATUS_CHANGED') {
        const { rows: newer } = await client.query(
          `SELECT 1
             FROM foundation.notification_attempts
            WHERE recipient_identity_id = $1::uuid
              AND request_id = $2::uuid
              AND purpose = 'STATUS_CHANGED'
              AND request_version > $3::int
            LIMIT 1`,
          [liveOrigin.identityId, receipt.requestId, receipt.version],
        );
        if (newer.length > 0) {
          return recordSkip(client, outbox.id, 'SUPERSEDED');
        }
      }

      const { rows: [recMeta] } = await client.query<{ correlation_id: string }>(
        'SELECT correlation_id FROM foundation.request_command_receipts WHERE event_id = $1::uuid',
        [receipt.eventId],
      );
      return insertSweptMissedAttempt(client, {
        requestId: receipt.requestId,
        sourceId: receipt.eventId,
        recipientIdentityId: liveOrigin.identityId,
        purpose,
        outboxEventId: outbox.id,
        requestVersion: receipt.version,
        clientStatus: curStatus,
        correlationId: recMeta?.correlation_id ?? receipt.eventId,
      });
    });
  }

  if (outbox.event_type === 'P07_CLIENT_MESSAGE') {
    const payload = outbox.payload as { readonly messageId?: string } | null;
    const messageId = payload?.messageId ?? outbox.event_id;
    const { rows: [msg] } = await client.query<{ id: string; request_id: string; correlation_id: string }>(
      `SELECT id, request_id, correlation_id
         FROM foundation.request_messages
        WHERE id = $1::uuid
          AND visibility = 'CLIENT'
          AND author_kind = 'STAFF'`,
      [messageId],
    );
    if (!msg) {
      return recordSkip(client, outbox.id, 'NO_ROUTE');
    }
    const origin = await loadRequestOriginAndVRoute(client, msg.request_id);
    if (!origin) {
      return recordSkip(client, outbox.id, 'NO_ROUTE');
    }
    return withStableConnectionLocks(client, [origin.connectionId], async () => {
      await lockChannelEndpointsShare(client, [origin.endpointId]);
      await lockEndpointBindingsAndPeriodsShare(client, [origin.identityId], [origin.endpointId]);
      await lockIdentitiesExclusive(client, [origin.identityId]);
      await lockRequestShare(client, msg.request_id);

      const liveOrigin = await loadRequestOriginAndVRoute(client, msg.request_id);
      if (!liveOrigin) {
        return recordSkip(client, outbox.id, 'NO_ROUTE');
      }

      return insertSweptMissedAttempt(client, {
        requestId: msg.request_id,
        sourceId: msg.id,
        recipientIdentityId: liveOrigin.identityId,
        purpose: 'STAFF_MESSAGE',
        outboxEventId: outbox.id,
        requestVersion: null,
        clientStatus: null,
        correlationId: msg.correlation_id,
      });
    });
  }

  if (outbox.event_type === 'P07_INQUIRY_REPLY') {
    const payload = outbox.payload as { readonly replyId?: string } | null;
    const replyId = payload?.replyId ?? outbox.event_id;
    const { rows: [reply] } = await client.query<{
      id: string;
      correlation_id: string;
      identity_id: string;
      endpoint_id: string;
      connection_id: string;
    }>(
      `SELECT ir.id, ir.correlation_id, cr.identity_id, cr.endpoint_id, ce.connection_id
         FROM foundation.inquiry_replies ir
         JOIN foundation.callback_requests cr ON cr.id = ir.callback_request_id
         JOIN foundation.channel_endpoints ce ON ce.id = cr.endpoint_id
        WHERE ir.id = $1::uuid`,
      [replyId],
    );
    if (!reply) {
      return recordSkip(client, outbox.id, 'NO_ROUTE');
    }
    return withStableConnectionLocks(client, [reply.connection_id], async () => {
      await lockChannelEndpointsShare(client, [reply.endpoint_id]);
      await lockEndpointBindingsAndPeriodsShare(client, [reply.identity_id], [reply.endpoint_id]);
      await lockIdentitiesExclusive(client, [reply.identity_id]);
      return insertSweptMissedAttempt(client, {
        requestId: null,
        sourceId: reply.id,
        recipientIdentityId: reply.identity_id,
        purpose: 'INQUIRY_REPLY',
        outboxEventId: outbox.id,
        requestVersion: null,
        clientStatus: null,
        correlationId: reply.correlation_id,
      });
    });
  }

  if (outbox.event_type === 'P07_NOTIFICATION_COPY') {
    const payload = outbox.payload as {
      readonly sourceId?: string;
      readonly purpose?: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED' | 'STAFF_MESSAGE';
      readonly recipientIdentityId?: string;
      readonly requestId?: string;
    } | null;
    if (!payload?.sourceId || !payload.purpose || !payload.recipientIdentityId || !payload.requestId) {
      return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
    }
    const { sourceId, purpose, recipientIdentityId, requestId } = payload;
    const origin = await loadRequestOriginAndVRoute(client, requestId);
    if (!origin) {
      return recordSkip(client, outbox.id, 'NO_ROUTE');
    }

    const initialScope = await gatherIdentityScope(client, [origin.identityId, recipientIdentityId]);
    const initialConns = [origin.connectionId, ...initialScope.connectionIds];

    return withStableConnectionLocks(client, initialConns, async (lockedConns) => {
      const currentScope = await gatherIdentityScope(client, [origin.identityId, recipientIdentityId]);
      assertConnectionLocksCover(lockedConns, [origin.connectionId, ...currentScope.connectionIds]);
      const allEndpointIds = [origin.endpointId, ...currentScope.endpointIds];
      await lockChannelEndpointsShare(client, allEndpointIds);
      await lockEndpointBindingsAndPeriodsShare(client, currentScope.identityIds, allEndpointIds);
      await lockIdentitiesExclusive(client, currentScope.identityIds);
      const postScope = await gatherIdentityScope(client, [origin.identityId, recipientIdentityId]);
      assertConnectionLocksCover(lockedConns, [origin.connectionId, ...postScope.connectionIds]);
      const epSet = new Set(allEndpointIds);
      const idSet = new Set(currentScope.identityIds);
      const grpSet = new Set(currentScope.groupIds);
      if (
        postScope.endpointIds.some((id) => !epSet.has(id)) ||
        postScope.identityIds.some((id) => !idSet.has(id)) ||
        postScope.groupIds.some((id) => !grpSet.has(id))
      ) {
        throw new ConnectionSetExpandedError([...lockedConns, ...postScope.connectionIds]);
      }
      await lockRequestShare(client, requestId);
      if (currentScope.groupIds.length > 0) {
        await lockGroupScopeShare(client, currentScope.groupIds, currentScope.identityIds);
      }

      const liveOrigin = await loadRequestOriginAndVRoute(client, requestId);
      if (!liveOrigin) {
        return recordSkip(client, outbox.id, 'NO_ROUTE');
      }

      if (!(await hasLiveOriginConsent(client, liveOrigin.consentId))) {
        return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
      }

      const ownerBasis = await evaluateOwnerGroupBasis(
        client,
        liveOrigin.bindingId,
        liveOrigin.endpointId,
        liveOrigin.identityId,
        { ignoreMaintenance: true },
      );
      if (
        !ownerBasis.allowed ||
        (await hasUnresolvedNumberScope(client, liveOrigin.identityId)) ||
        (await hasUnresolvedScope(client, 'SETTINGS', liveOrigin.identityId)) ||
        (await hasUnresolvedScope(client, 'SETTINGS', recipientIdentityId))
      ) {
        return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
      }

      const { rows: [coMember] } = await client.query<{ notify_others: boolean; messages_visible: boolean }>(
        `SELECT vs_rec.notify_others, coalesce(vs_own.messages_visible, false) AS messages_visible
           FROM foundation.history_group_memberships m1
           JOIN foundation.history_group_memberships m2
             ON m2.group_id = m1.group_id AND m2.left_at IS NULL
           JOIN foundation.identity_visibility_settings vs_rec
             ON vs_rec.identity_id = m2.identity_id
           LEFT JOIN foundation.identity_visibility_settings vs_own
             ON vs_own.identity_id = m1.identity_id
          WHERE m1.identity_id = $1::uuid AND m1.left_at IS NULL
            AND m2.identity_id = $2::uuid
            AND NOT EXISTS (
              SELECT 1 FROM foundation.restore_unresolved_scopes u
               WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m1.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM foundation.restore_unresolved_scopes u
               WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m2.id
            )
          LIMIT 1`,
        [liveOrigin.identityId, recipientIdentityId],
      );
      if (!coMember || !coMember.notify_others || (purpose === 'STAFF_MESSAGE' && !coMember.messages_visible)) {
        return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
      }

      const messengers = await listMessengersWithCommunicationRight(client, recipientIdentityId);
      if (messengers.length === 0) {
        return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
      }

      let requestVersion: number | null = null;
      let clientStatus: ClientStatus | null = null;
      let correlationId: string;
      if (purpose === 'STAFF_MESSAGE') {
        const { rows: [msgRow] } = await client.query<{ correlation_id: string }>(
          `SELECT correlation_id
             FROM foundation.request_messages
            WHERE id = $1::uuid
              AND request_id = $2::uuid
              AND visibility = 'CLIENT'
              AND author_kind = 'STAFF'`,
          [sourceId, requestId],
        );
        if (!msgRow) {
          return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
        }
        correlationId = msgRow.correlation_id;
      } else {
        const { rows: [rec] } = await client.query<{
          version: number;
          resulting_status: string;
          correlation_id: string;
        }>(
          `SELECT version, resulting_status, correlation_id
             FROM foundation.request_command_receipts
            WHERE event_id = $1::uuid`,
          [sourceId],
        );
        if (!rec) {
          return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
        }
        requestVersion = rec.version;
        clientStatus = clientStatusOf(rec.resulting_status);
        if (clientStatus === 'UNKNOWN') {
          return recordSkip(client, outbox.id, 'COPY_INELIGIBLE');
        }
        correlationId = rec.correlation_id;
      }

      return insertSweptMissedAttempt(client, {
        requestId,
        sourceId,
        recipientIdentityId,
        purpose,
        outboxEventId: outbox.id,
        requestVersion,
        clientStatus,
        correlationId,
      });
    });
  }

  return 'NONE';
}

/**
 * Settles exhausted `outbox_events` notifications in two steps, strictly one row per
 * transaction under §4.6 lock ordering (§4.3, R3-M3).
 */
export async function settleExhaustedNotifications(
  pool: Pick<Pool, 'connect' | 'query'>,
  config: NotificationWorkerConfig,
  limit = 50,
): Promise<{ settledAttempts: number; settledMissed: number; skipped: number }> {
  await runSingleRowTx(pool, (client) => config.gate.assertRuntimeReady(client));

  const timing = normalizeTimingConfig(config.timing);
  let settledAttempts = 0;
  let settledMissed = 0;
  let skipped = 0;

  const { rows: step1Ids } = await pool.query<{ id: string }>(
    `SELECT a.id
       FROM foundation.notification_attempts a
       JOIN foundation.outbox_events o ON o.id = a.outbox_event_id
      WHERE a.state = 'PENDING'
        AND o.status = 'FAILED'
      ORDER BY a.created_at ASC
      LIMIT $1::int`,
    [limit],
  );

  for (const { id } of step1Ids) {
    try {
      const settled = await runSingleRowTx(pool, (client) => settlePendingAttemptRow(client, config, timing, id));
      if (settled) {
        settledAttempts += 1;
      }
    } catch (error) {
      if (error instanceof RequestFailure) {
        throw error;
      }
    }
  }

  const { rows: step2Ids } = await pool.query<{ id: string }>(
    `SELECT o.id
       FROM foundation.outbox_events o
      WHERE o.status = 'FAILED'
        AND o.event_type = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM foundation.notification_attempts a WHERE a.outbox_event_id = o.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM foundation.notification_outbox_skips s WHERE s.outbox_event_id = o.id
        )
      ORDER BY o.created_at ASC
      LIMIT $2::int`,
    [[...STEP2_EVENT_TYPES], limit],
  );

  for (const { id } of step2Ids) {
    try {
      const outcome = await runSingleRowTx(pool, (client) => settleMissedOutboxRow(client, config, id));
      if (outcome === 'SETTLED') {
        settledMissed += 1;
      } else if (outcome === 'SKIPPED') {
        skipped += 1;
      }
    } catch (error) {
      if (error instanceof RequestFailure) {
        throw error;
      }
    }
  }

  return { settledAttempts, settledMissed, skipped };
}
