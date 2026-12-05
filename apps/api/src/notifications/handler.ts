/**
 * P07-05a/05b · Outbox notification handlers implementing the 3-phase protocol
 * (docs/P07-05-CONTRACT.md §3.1–§3.8, §4.2–§4.6, §5.5; docs/P07-05-AUDIT.md E1, E2, E3, E8).
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  ClientStatus,
  DeliveryQuery,
  OutboundMessage,
  P07Provider,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import { evaluateOwnerGroupBasis } from '../history/access/authorize.js';
import { recordAuditInTx } from '../history/access/audit.js';
import { hasChannelConnectionControls } from '../requests/intake/channel-availability.js';
import { OUTBOX_MAX_ATTEMPTS, type OutboxLease, type OutboxStore } from '../infrastructure/outbox/outbox-store.js';
import type { OutboxHandler } from '../infrastructure/outbox/outbox-worker.js';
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
import {
  normalizeTimingConfig,
  type Adapter,
  type NotificationTemplateInput,
  type NotificationTimingConfig,
  type NotificationWorkerConfig,
} from './ports.js';
import {
  checkPrimaryCommunicationRight,
  clientStatusOf,
  endpointPermissionBlocks,
  hasChannelEndpointPermissions,
  hasLiveOriginConsent,
  hasUnresolvedNumberScope,
  hasUnresolvedScope,
  listMessengersWithCommunicationRight,
  loadReceiptStatusTransition,
  loadRequestOriginAndVRoute,
  loadRequestVisibleFieldsForCopy,
  reconciliationKey,
  selectGroupCopyRecipients,
  selectPrimaryEndpoint,
  selectReserveCandidate,
  type AttemptFailureCode,
  type AttemptKind,
  type AttemptState,
  type EndpointPermissionState,
  type NotificationPurpose,
} from './routing.js';

// P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`): the wakeup seam and its event-type vocabulary
// live in the R-safe `common/` layer; this module re-exports them unchanged for composition T.
export {
  accelerateDeferredNotifications,
  MAINTENANCE_RESUMABLE_EVENT_TYPES,
} from '../common/deferred-notification-wakeup.js';
import { INITIAL_REQUEST_EVENT_TYPES } from '../common/deferred-notification-wakeup.js';

const RESERVE_ELIGIBLE_PURPOSES = new Set<NotificationPurpose>([
  'REQUEST_ACCEPTED',
  'STATUS_CHANGED',
  'STAFF_MESSAGE',
  'INQUIRY_REPLY',
]);

const RESERVE_ELIGIBLE_FAILURE_CODES = new Set<AttemptFailureCode>([
  'PERMANENT',
  'BLOCKED',
  'RETRY_EXHAUSTED',
  'NO_ENDPOINT',
  'REVOKED',
  'CHANNEL_NOT_READY',
  'NOT_DELIVERED',
]);

interface AttemptRow {
  readonly id: string;
  readonly request_id: string | null;
  readonly source_id: string;
  readonly recipient_identity_id: string;
  readonly purpose: NotificationPurpose;
  readonly attempt_kind: AttemptKind;
  readonly connection_id: string | null;
  readonly endpoint_id: string | null;
  readonly binding_id: string | null;
  readonly request_version: number | null;
  readonly client_status: ClientStatus | null;
  readonly state: AttemptState;
  readonly in_flight: boolean;
  readonly reconciliation_key: string;
  readonly external_message_id: string | null;
  readonly failure_code: AttemptFailureCode | null;
  readonly correlation_id: string;
}

type KeepAction =
  | {
      readonly kind: 'SEND';
      readonly attemptId: string;
      readonly route: SendRoute;
      readonly message: OutboundMessage;
      readonly canReserve: boolean;
      readonly noticeId: string | null;
    }
  | {
      readonly kind: 'RECONCILE';
      readonly attemptId: string;
      readonly route: SendRoute;
      readonly query: DeliveryQuery;
    };

/**
 * `DEFER` (P07-06 §4.4 п.7, M2): the target channel is ACTIVE but in `maintenance`; the
 * outbox row is returned to `PENDING` without spending an attempt and without any terminal
 * `FAILED`/`PRECHECK` record or reserve fan-out.
 */
type PhaseAResult = { finish: 'COMPLETE' | 'KEEP' | 'DEFER'; value: KeepAction | undefined };
const DEFER_RESULT: PhaseAResult = { finish: 'DEFER', value: undefined };

export function canReconcileAdapter(adapter: Adapter | undefined): adapter is Adapter {
  if (!adapter) {
    return false;
  }
  const caps = adapter.capabilities();
  return caps.deliveryStatusQuery && caps.reconciliationKeySupport;
}

export function isReserveEligible(
  purpose: NotificationPurpose,
  attemptKind: AttemptKind,
  failureCode: AttemptFailureCode | null,
  endpointId: string | null,
  isGroupCopy: boolean,
): boolean {
  if (attemptKind !== 'PRIMARY' || isGroupCopy || !RESERVE_ELIGIBLE_PURPOSES.has(purpose)) {
    return false;
  }
  if (failureCode === null) {
    return false;
  }
  if (failureCode === 'QUEUE_EXHAUSTED') {
    return endpointId !== null;
  }
  return RESERVE_ELIGIBLE_FAILURE_CODES.has(failureCode);
}

export async function enqueueReconcileOutbox(
  client: PoolClient,
  attemptId: string,
  reconcileDelayMs: number,
): Promise<void> {
  await client.query(
    `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload, next_attempt_at)
     VALUES ($1::uuid, md5('p07-reconcile|' || $2::text)::uuid, 'P07_NOTIFICATION_RECONCILE', $3::jsonb,
             clock_timestamp() + ($4::int * interval '1 millisecond'))
     ON CONFLICT (event_id) DO NOTHING`,
    [randomUUID(), attemptId, JSON.stringify({ attemptId }), reconcileDelayMs],
  );
}

export async function enqueueReserveOutbox(client: PoolClient, primaryAttemptId: string): Promise<void> {
  await client.query(
    `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
     VALUES ($1::uuid, $2::uuid, 'P07_NOTIFICATION_RESERVE', $3::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [randomUUID(), primaryAttemptId, JSON.stringify({ attemptId: primaryAttemptId })],
  );
}

async function enqueueGroupCopyOutbox(
  client: PoolClient,
  input: {
    readonly sourceId: string;
    readonly purpose: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED' | 'STAFF_MESSAGE';
    readonly requestId: string;
    readonly recipientIdentityIds: readonly string[];
  },
): Promise<void> {
  for (const recipientIdentityId of input.recipientIdentityIds) {
    await client.query(
      `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
       VALUES ($1::uuid, md5('p07-copy|' || $2::text || '|' || $3::text || '|' || $4::text)::uuid,
               'P07_NOTIFICATION_COPY', $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING`,
      [
        randomUUID(),
        input.sourceId,
        input.purpose,
        recipientIdentityId,
        JSON.stringify({
          sourceId: input.sourceId,
          purpose: input.purpose,
          recipientIdentityId,
          requestId: input.requestId,
        }),
      ],
    );
  }
}

export function membershipNoticeUpdateForAttempt(
  state: AttemptState,
  failureCode: AttemptFailureCode | null,
): { readonly state: 'SENT' | 'UNDELIVERABLE' | 'FAILED'; readonly closeReason: 'CHANNEL_REVOKED' | null } {
  if (state === 'SENT') {
    return { state: 'SENT', closeReason: null };
  }
  if (state === 'FAILED' && (failureCode === 'REVOKED' || failureCode === 'NO_ENDPOINT')) {
    return { state: 'UNDELIVERABLE', closeReason: 'CHANNEL_REVOKED' };
  }
  return { state: 'FAILED', closeReason: null };
}

export async function closeMembershipNoticeConditionally(
  client: PoolClient,
  input: {
    readonly noticeId: string;
    readonly attemptId: string;
    readonly correlationId: string;
    readonly attemptState: AttemptState;
    readonly failureCode: AttemptFailureCode | null;
  },
): Promise<void> {
  const target = membershipNoticeUpdateForAttempt(input.attemptState, input.failureCode);
  const res = await client.query(
    `UPDATE foundation.membership_notices
        SET state = $2,
            close_reason = $3,
            closed_at = clock_timestamp()
      WHERE id = $1::uuid
        AND state = 'PENDING'`,
    [input.noticeId, target.state, target.closeReason],
  );
  if ((res.rowCount ?? 0) === 0) {
    await recordAuditInTx(client, 'P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED', input.correlationId, {
      noticeId: input.noticeId,
      attemptId: input.attemptId,
      attemptState: input.attemptState,
    });
  }
}

async function lockScopeStep3To8(
  client: PoolClient,
  scope: {
    readonly endpointIds: readonly string[];
    readonly identityIds: readonly string[];
    readonly groupIds: readonly string[];
  },
  requestId: string | null,
  recheck?: {
    readonly rootIdentityIds: readonly string[];
    readonly lockedConnections: readonly string[];
    readonly extraConnectionIds?: readonly string[];
    readonly checkGroups?: boolean;
  },
): Promise<void> {
  await lockChannelEndpointsShare(client, scope.endpointIds);
  await lockEndpointBindingsAndPeriodsShare(client, scope.identityIds, scope.endpointIds);
  await lockIdentitiesExclusive(client, scope.identityIds);
  if (recheck) {
    const postScope = await gatherIdentityScope(client, recheck.rootIdentityIds);
    assertConnectionLocksCover(recheck.lockedConnections, [
      ...(recheck.extraConnectionIds ?? []),
      ...postScope.connectionIds,
    ]);
    const epSet = new Set(scope.endpointIds);
    const idSet = new Set(scope.identityIds);
    const grpSet = new Set(scope.groupIds);
    if (
      postScope.endpointIds.some((id) => !epSet.has(id)) ||
      postScope.identityIds.some((id) => !idSet.has(id)) ||
      (recheck.checkGroups !== false && postScope.groupIds.some((id) => !grpSet.has(id)))
    ) {
      throw new ConnectionSetExpandedError([
        ...recheck.lockedConnections,
        ...(recheck.extraConnectionIds ?? []),
        ...postScope.connectionIds,
      ]);
    }
  }
  if (requestId !== null) {
    await lockRequestShare(client, requestId);
  }
  if (scope.groupIds.length > 0) {
    await lockGroupScopeShare(client, scope.groupIds, scope.identityIds);
  }
}

async function selectAttemptForUpdate(
  client: PoolClient,
  sourceId: string,
  recipientIdentityId: string,
  purpose: NotificationPurpose,
  attemptKind: AttemptKind,
): Promise<AttemptRow | undefined> {
  const { rows: [row] } = await client.query<AttemptRow>(
    `SELECT id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
            connection_id, endpoint_id, binding_id, request_version, client_status,
            state, in_flight, reconciliation_key, external_message_id, failure_code, correlation_id
       FROM foundation.notification_attempts
      WHERE source_id = $1::uuid
        AND recipient_identity_id = $2::uuid
        AND purpose = $3
        AND attempt_kind = $4
      FOR UPDATE`,
    [sourceId, recipientIdentityId, purpose, attemptKind],
  );
  return row;
}

async function recoverInFlightAttempt(
  client: PoolClient,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
  attempt: AttemptRow,
): Promise<void> {
  await client.query(
    `UPDATE foundation.notification_attempts
        SET state = 'UNKNOWN',
            in_flight = false,
            settled_by = 'RECOVERY',
            settled_at = clock_timestamp()
      WHERE id = $1::uuid`,
    [attempt.id],
  );
  if (attempt.connection_id !== null) {
    const adapter = config.adapters.forConnection(attempt.connection_id);
    if (canReconcileAdapter(adapter)) {
      await enqueueReconcileOutbox(client, attempt.id, timing.reconcileDelayMs);
    }
  }
}

function buildSendRoute(input: {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly endpointId: string;
  readonly subject: string;
  readonly bindingVersion: number;
  readonly reconciliationKey: string;
}): SendRoute {
  return {
    provider: input.provider,
    connectionId: input.connectionId,
    endpointId: input.endpointId,
    address: input.subject,
    purpose: 'SERVICE',
    routingGeneration: input.bindingVersion,
    idempotencyRef: input.reconciliationKey,
  };
}

function buildOutboundMessage(
  rendered: ReturnType<NotificationWorkerConfig['templates']['render']>,
  reconcileKey: string,
): OutboundMessage {
  return {
    templateCode: rendered.templateCode,
    templateVersion: rendered.templateVersion,
    body: rendered.body,
    actionTokens: rendered.actionTokens,
    reconciliationKey: reconcileKey,
  };
}

function decryptStaffMessageBody(
  client: PoolClient,
  config: NotificationWorkerConfig,
  messageId: string,
  expectedRequestId: string,
): Promise<string> {
  return client
    .query<{
      id: string;
      message_id: string;
      key_id: string;
      wrapped_dek: Buffer;
      nonce: Buffer;
      ciphertext: Buffer;
      auth_tag: Buffer;
      aad_context: string;
    }>(
      `SELECT p.id, p.message_id, p.key_id, p.wrapped_dek, p.nonce, p.ciphertext, p.auth_tag, p.aad_context
         FROM foundation.request_message_payloads p
         JOIN foundation.request_messages m ON m.id = p.message_id
        WHERE p.message_id = $1::uuid
          AND m.request_id = $2::uuid
          AND m.visibility = 'CLIENT'
          AND m.author_kind = 'STAFF'`,
      [messageId, expectedRequestId],
    )
    .then(({ rows: [payload] }) => {
      if (!payload || !config.payloadDecryptor) {
        throw new Error('Missing message payload or payloadDecryptor');
      }
      return config.payloadDecryptor.decryptMessagePayload({
        id: payload.id,
        messageId: payload.message_id,
        expectedRequestId,
        keyId: payload.key_id,
        wrappedDek: payload.wrapped_dek,
        nonce: payload.nonce,
        ciphertext: payload.ciphertext,
        authTag: payload.auth_tag,
        aadContext: payload.aad_context,
      });
    });
}

function decryptInquiryReplyBody(client: PoolClient, config: NotificationWorkerConfig, replyId: string): Promise<string> {
  return client
    .query<{
      id: string;
      callback_request_id: string;
      staff_id: string;
      key_id: string;
      wrapped_dek: Buffer;
      nonce: Buffer;
      ciphertext: Buffer;
      auth_tag: Buffer;
      aad_context: string;
    }>(
      `SELECT id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
         FROM foundation.inquiry_replies
        WHERE id = $1::uuid`,
      [replyId],
    )
    .then(({ rows: [reply] }) => {
      if (!reply || !config.payloadDecryptor) {
        throw new Error('Missing inquiry reply or payloadDecryptor');
      }
      return config.payloadDecryptor.decryptInquiryReply({
        id: reply.id,
        callbackRequestId: reply.callback_request_id,
        staffId: reply.staff_id,
        keyId: reply.key_id,
        wrappedDek: reply.wrapped_dek,
        nonce: reply.nonce,
        ciphertext: reply.ciphertext,
        authTag: reply.auth_tag,
        aadContext: reply.aad_context,
      });
    });
}

async function handleInitialRequestPhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
  notificationsSince: string,
): Promise<PhaseAResult> {
  const { rows: [outboxRow] } = await client.query<{ is_backlog: boolean }>(
    'SELECT created_at < $2::timestamptz AS is_backlog FROM foundation.outbox_events WHERE id = $1::uuid',
    [lease.id, notificationsSince],
  );
  if (!outboxRow || outboxRow.is_backlog) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const receipt = await loadReceiptStatusTransition(client, lease.eventId, lease.id);
  if (!receipt) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const origin = await loadRequestOriginAndVRoute(client, receipt.requestId);
  if (!origin || origin.vRoute === null || receipt.version < origin.vRoute) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const curStatus = clientStatusOf(receipt.status);
  const prevStatus = receipt.previousStatus !== null ? clientStatusOf(receipt.previousStatus) : null;
  let purpose: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED';
  if (receipt.version === origin.vRoute) {
    purpose = 'REQUEST_ACCEPTED';
  } else if (curStatus !== prevStatus) {
    purpose = 'STATUS_CHANGED';
  } else {
    return { finish: 'COMPLETE', value: undefined };
  }

  if (curStatus === 'UNKNOWN') {
    return { finish: 'COMPLETE', value: undefined };
  }

  const initialScope = await gatherIdentityScope(client, [origin.identityId]);
  return withStableConnectionLocks(
    client,
    [origin.connectionId, ...initialScope.connectionIds],
    async (lockedConnections) => {
      const currentScope = await gatherIdentityScope(client, [origin.identityId]);
      assertConnectionLocksCover(lockedConnections, [origin.connectionId, ...currentScope.connectionIds]);
      await lockScopeStep3To8(
        client,
        {
          endpointIds: [origin.endpointId, ...currentScope.endpointIds],
          identityIds: currentScope.identityIds,
          groupIds: currentScope.groupIds,
        },
        receipt.requestId,
        {
          rootIdentityIds: [origin.identityId],
          lockedConnections,
          extraConnectionIds: [origin.connectionId],
        },
      );

      let attempt = await selectAttemptForUpdate(client, receipt.eventId, origin.identityId, purpose, 'PRIMARY');
      const liveOrigin = await loadRequestOriginAndVRoute(client, receipt.requestId);
      if (!liveOrigin || liveOrigin.vRoute === null || receipt.version < liveOrigin.vRoute) {
        if (attempt && attempt.state === 'PENDING') {
          if (attempt.in_flight) {
            await recoverInFlightAttempt(client, config, timing, attempt);
          } else {
            await client.query(
              `UPDATE foundation.notification_attempts
                  SET state = 'FAILED', failure_code = 'REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
                WHERE id = $1::uuid`,
              [attempt.id],
            );
          }
        }
        return { finish: 'COMPLETE', value: undefined };
      }

      if (!attempt && purpose === 'STATUS_CHANGED') {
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
          return { finish: 'COMPLETE', value: undefined };
        }
      }

      const { rows: [reqRow] } = await client.query<{ public_number: string }>(
        'SELECT public_number FROM foundation.requests WHERE id = $1::uuid',
        [receipt.requestId],
      );
      const { rows: [receiptMeta] } = await client.query<{ correlation_id: string }>(
        'SELECT correlation_id FROM foundation.request_command_receipts WHERE event_id = $1::uuid',
        [receipt.eventId],
      );
      if (!reqRow || !receiptMeta) {
        return { finish: 'COMPLETE', value: undefined };
      }

      const templateInput: NotificationTemplateInput = {
        purpose,
        publicNumber: reqRow.public_number,
        clientStatus: curStatus,
        requestId: receipt.requestId,
        requestVersion: receipt.version,
        isGroupCopy: false,
      };
      const reconcileKey = reconciliationKey({
        sourceId: receipt.eventId,
        recipientIdentityId: liveOrigin.identityId,
        purpose,
        attemptKind: 'PRIMARY',
      });

      let inserted = false;
      if (!attempt) {
        const consentOk = await hasLiveOriginConsent(client, liveOrigin.consentId);
        if (!consentOk) {
          const rendered = config.templates.render(templateInput);
          const attemptId = randomUUID();
          const ins = await client.query<{ id: string }>(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
               client_status, template_code, template_version, state, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'PRIMARY',
               $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::int,
               $11, $12, $13::int, 'PENDING', $14, $15::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING
             RETURNING id`,
            [
              attemptId,
              receipt.requestId,
              receipt.eventId,
              liveOrigin.identityId,
              purpose,
              liveOrigin.connectionId,
              liveOrigin.endpointId,
              liveOrigin.bindingId,
              lease.id,
              receipt.version,
              curStatus,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              receiptMeta.correlation_id,
            ],
          );
          if ((ins.rowCount ?? 0) > 0) {
            await client.query(
              `UPDATE foundation.notification_attempts
                  SET state = 'FAILED', failure_code = 'CONSENT_REVOKED',
                      settled_by = 'PRECHECK', settled_at = clock_timestamp()
                WHERE id = $1::uuid`,
              [attemptId],
            );
          }
          return { finish: 'COMPLETE', value: undefined };
        }

        const selected = await selectPrimaryEndpoint(client, liveOrigin);
        if (!selected) {
          const rendered = config.templates.render(templateInput);
          const attemptId = randomUUID();
          const ins = await client.query<{ id: string }>(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
               client_status, template_code, template_version, state, failure_code,
               settled_by, settled_at, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'PRIMARY',
               NULL, NULL, NULL, $6::uuid, $7::int,
               $8, $9, $10::int, 'FAILED', 'NO_ENDPOINT',
               'PRECHECK', clock_timestamp(), $11, $12::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING
             RETURNING id`,
            [
              attemptId,
              receipt.requestId,
              receipt.eventId,
              liveOrigin.identityId,
              purpose,
              lease.id,
              receipt.version,
              curStatus,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              receiptMeta.correlation_id,
            ],
          );
          if ((ins.rowCount ?? 0) > 0) {
            await enqueueReserveOutbox(client, attemptId);
            const copies = await selectGroupCopyRecipients(client, {
              requestId: receipt.requestId,
              ownerIdentityId: liveOrigin.identityId,
              purpose,
              origin: liveOrigin,
            });
            await enqueueGroupCopyOutbox(client, {
              sourceId: receipt.eventId,
              purpose,
              requestId: receipt.requestId,
              recipientIdentityIds: copies.recipients.map((r) => r.recipientIdentityId),
            });
          }
          return { finish: 'COMPLETE', value: undefined };
        }

        const rendered = config.templates.render(templateInput);
        assertConnectionLocksCover(lockedConnections, [selected.connectionId]);
        if ((await checkPrimaryCommunicationRight(client, selected, liveOrigin.consentId)) === 'CHANNEL_MAINTENANCE') {
          return DEFER_RESULT;
        }
        const ins = await client.query<{ id: string }>(
          `INSERT INTO foundation.notification_attempts (
             id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
             connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
             client_status, template_code, template_version, state, reconciliation_key, correlation_id
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'PRIMARY',
             $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::int,
             $11, $12, $13::int, 'PENDING', $14, $15::uuid
           )
           ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING
           RETURNING id`,
          [
            randomUUID(),
            receipt.requestId,
            receipt.eventId,
            liveOrigin.identityId,
            purpose,
            selected.connectionId,
            selected.endpointId,
            selected.bindingId,
            lease.id,
            receipt.version,
            curStatus,
            rendered.templateCode,
            rendered.templateVersion,
            reconcileKey,
            receiptMeta.correlation_id,
          ],
        );
        inserted = (ins.rowCount ?? 0) > 0;
        attempt = await selectAttemptForUpdate(client, receipt.eventId, liveOrigin.identityId, purpose, 'PRIMARY');
      }

      if (inserted) {
        const copies = await selectGroupCopyRecipients(client, {
          requestId: receipt.requestId,
          ownerIdentityId: liveOrigin.identityId,
          purpose,
          origin: liveOrigin,
        });
        await enqueueGroupCopyOutbox(client, {
          sourceId: receipt.eventId,
          purpose,
          requestId: receipt.requestId,
          recipientIdentityIds: copies.recipients.map((r) => r.recipientIdentityId),
        });
      }

      if (!attempt || attempt.state !== 'PENDING') {
        return { finish: 'COMPLETE', value: undefined };
      }

      if (attempt.in_flight) {
        await recoverInFlightAttempt(client, config, timing, attempt);
        return { finish: 'COMPLETE', value: undefined };
      }

      const selected = await selectPrimaryEndpoint(client, liveOrigin);
      if (!selected) {
        const consentOk = await hasLiveOriginConsent(client, liveOrigin.consentId);
        if (!consentOk) {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', failure_code = 'CONSENT_REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id],
          );
          return { finish: 'COMPLETE', value: undefined };
        }
        await client.query(
          `UPDATE foundation.notification_attempts
              SET connection_id = NULL, endpoint_id = NULL, binding_id = NULL,
                  state = 'FAILED', failure_code = 'NO_ENDPOINT', settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id],
        );
        await enqueueReserveOutbox(client, attempt.id);
        return { finish: 'COMPLETE', value: undefined };
      }

      assertConnectionLocksCover(lockedConnections, [selected.connectionId]);
      const right = await checkPrimaryCommunicationRight(client, selected, liveOrigin.consentId);
      // P07-06 §4.4 п.7: maintenance of an ACTIVE connection pauses the delivery (non-terminal).
      if (right === 'CHANNEL_MAINTENANCE') {
        return DEFER_RESULT;
      }
      if (right !== 'OK') {
        await client.query(
          `UPDATE foundation.notification_attempts
              SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid,
                  state = 'FAILED', failure_code = $5, settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id, selected.connectionId, selected.endpointId, selected.bindingId, right],
        );
        if (right !== 'CONSENT_REVOKED') {
          await enqueueReserveOutbox(client, attempt.id);
        }
        return { finish: 'COMPLETE', value: undefined };
      }

      const rendered = config.templates.render(templateInput);
      await client.query(
        `UPDATE foundation.notification_attempts
            SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid, in_flight = true
          WHERE id = $1::uuid`,
        [attempt.id, selected.connectionId, selected.endpointId, selected.bindingId],
      );

      return {
        finish: 'KEEP',
        value: {
          kind: 'SEND',
          attemptId: attempt.id,
          route: buildSendRoute({
            provider: selected.provider,
            connectionId: selected.connectionId,
            endpointId: selected.endpointId,
            subject: selected.subject,
            bindingVersion: selected.bindingVersion,
            reconciliationKey: attempt.reconciliation_key,
          }),
          message: buildOutboundMessage(rendered, attempt.reconciliation_key),
          canReserve: true,
          noticeId: null,
        },
      };
    },
  );
}

async function buildTemplateInputForReserve(
  client: PoolClient,
  config: NotificationWorkerConfig,
  primary: AttemptRow,
): Promise<NotificationTemplateInput> {
  if (primary.purpose === 'REQUEST_ACCEPTED' || primary.purpose === 'STATUS_CHANGED') {
    const { rows: [reqRow] } = await client.query<{ public_number: string }>(
      'SELECT public_number FROM foundation.requests WHERE id = $1::uuid',
      [primary.request_id],
    );
    if (!reqRow || primary.client_status === null || primary.request_version === null) {
      throw new Error('Missing request metadata for reserve template');
    }
    return {
      purpose: primary.purpose,
      publicNumber: reqRow.public_number,
      clientStatus: primary.client_status,
      requestId: primary.request_id ?? '',
      requestVersion: primary.request_version,
      isGroupCopy: false,
    };
  }
  if (primary.purpose === 'STAFF_MESSAGE') {
    const { rows: [reqRow] } = await client.query<{ public_number: string }>(
      'SELECT public_number FROM foundation.requests WHERE id = $1::uuid',
      [primary.request_id],
    );
    if (!reqRow || primary.request_id === null) {
      throw new Error('Missing request metadata for STAFF_MESSAGE reserve template');
    }
    const body = await decryptStaffMessageBody(client, config, primary.source_id, primary.request_id);
    return {
      purpose: 'STAFF_MESSAGE',
      publicNumber: reqRow.public_number,
      requestId: primary.request_id,
      messageId: primary.source_id,
      body,
      isGroupCopy: false,
    };
  }
  if (primary.purpose === 'INQUIRY_REPLY') {
    const { rows: [irRow] } = await client.query<{ callback_request_id: string }>(
      'SELECT callback_request_id FROM foundation.inquiry_replies WHERE id = $1::uuid',
      [primary.source_id],
    );
    if (!irRow) {
      throw new Error('Missing inquiry_replies row for reserve template');
    }
    const body = await decryptInquiryReplyBody(client, config, primary.source_id);
    return {
      purpose: 'INQUIRY_REPLY',
      taskId: irRow.callback_request_id,
      replyId: primary.source_id,
      body,
    };
  }
  throw new Error(`Unsupported reserve purpose: ${primary.purpose}`);
}

async function handleReservePhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as { readonly attemptId?: string } | null;
  const primaryAttemptId = payload?.attemptId ?? lease.eventId;

  const { rows: [primaryPreview] } = await client.query<{
    recipient_identity_id: string;
    connection_id: string | null;
    request_id: string | null;
  }>(
    'SELECT recipient_identity_id, connection_id, request_id FROM foundation.notification_attempts WHERE id = $1::uuid',
    [primaryAttemptId],
  );
  if (!primaryPreview) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const initialScope = await gatherIdentityScope(client, [primaryPreview.recipient_identity_id]);
  const initialConns = primaryPreview.connection_id
    ? [primaryPreview.connection_id, ...initialScope.connectionIds]
    : initialScope.connectionIds;

  return withStableConnectionLocks(client, initialConns, async (lockedConnections) => {
    const currentScope = await gatherIdentityScope(client, [primaryPreview.recipient_identity_id]);
    assertConnectionLocksCover(
      lockedConnections,
      primaryPreview.connection_id
        ? [primaryPreview.connection_id, ...currentScope.connectionIds]
        : currentScope.connectionIds,
    );
    await lockScopeStep3To8(
      client,
      {
        endpointIds: currentScope.endpointIds,
        identityIds: currentScope.identityIds,
        groupIds: [],
      },
      primaryPreview.request_id,
      {
        rootIdentityIds: [primaryPreview.recipient_identity_id],
        lockedConnections,
        ...(primaryPreview.connection_id ? { extraConnectionIds: [primaryPreview.connection_id] } : {}),
        checkGroups: false,
      },
    );

    const { rows: [primary] } = await client.query<AttemptRow>(
      `SELECT id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
              connection_id, endpoint_id, binding_id, request_version, client_status,
              state, in_flight, reconciliation_key, external_message_id, failure_code, correlation_id
         FROM foundation.notification_attempts
        WHERE id = $1::uuid
        FOR SHARE`,
      [primaryAttemptId],
    );
    if (
      !primary ||
      primary.attempt_kind !== 'PRIMARY' ||
      primary.state !== 'FAILED' ||
      !isReserveEligible(primary.purpose, 'PRIMARY', primary.failure_code, primary.endpoint_id, false)
    ) {
      return { finish: 'COMPLETE', value: undefined };
    }

    let originConsentId: string | null = null;
    let primaryOrOriginEndpointId: string;
    let excludedProvider: P07Provider;

    if (primary.request_id !== null) {
      const origin = await loadRequestOriginAndVRoute(client, primary.request_id);
      if (!origin || origin.identityId !== primary.recipient_identity_id) {
        const existingReserve = await selectAttemptForUpdate(
          client,
          primary.source_id,
          primary.recipient_identity_id,
          primary.purpose,
          'RESERVE',
        );
        if (existingReserve && existingReserve.state === 'PENDING') {
          if (existingReserve.in_flight) {
            await recoverInFlightAttempt(client, config, timing, existingReserve);
          } else {
            await client.query(
              `UPDATE foundation.notification_attempts
                  SET state = 'FAILED', failure_code = 'REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
                WHERE id = $1::uuid`,
              [existingReserve.id],
            );
          }
        }
        return { finish: 'COMPLETE', value: undefined };
      }
      originConsentId = origin.consentId;
      primaryOrOriginEndpointId = primary.endpoint_id ?? origin.endpointId;
      if (primary.connection_id !== null) {
        const { rows: [conn] } = await client.query<{ provider: P07Provider }>(
          'SELECT provider FROM foundation.channel_connections WHERE id = $1::uuid',
          [primary.connection_id],
        );
        excludedProvider = conn?.provider ?? origin.provider;
      } else {
        excludedProvider = origin.provider;
      }
    } else {
      const { rows: [cr] } = await client.query<{ endpoint_id: string; provider: P07Provider }>(
        `SELECT cr.endpoint_id, cc.provider
           FROM foundation.inquiry_replies ir
           JOIN foundation.callback_requests cr ON cr.id = ir.callback_request_id
           JOIN foundation.channel_endpoints ce ON ce.id = cr.endpoint_id
           JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
          WHERE ir.id = $1::uuid`,
        [primary.source_id],
      );
      if (!cr) {
        return { finish: 'COMPLETE', value: undefined };
      }
      primaryOrOriginEndpointId = primary.endpoint_id ?? cr.endpoint_id;
      excludedProvider = cr.provider;
    }

    let reserveAttempt = await selectAttemptForUpdate(
      client,
      primary.source_id,
      primary.recipient_identity_id,
      primary.purpose,
      'RESERVE',
    );

    const candidateRes = await selectReserveCandidate(client, {
      recipientIdentityId: primary.recipient_identity_id,
      primaryOrOriginEndpointId,
      excludedProvider,
      originConsentId,
    });

    if (!reserveAttempt) {
      if (!candidateRes.ok) {
        // P07-06 §4.4 п.7: every eligible reserve is in maintenance — pause, do not drop.
        if (candidateRes.reason === 'CHANNEL_MAINTENANCE') {
          return DEFER_RESULT;
        }
        if (candidateRes.reason === 'CONSENT_REVOKED') {
          await recordAuditInTx(client, 'P07_NOTIFICATION_RESERVE_CANCELLED', primary.correlation_id, {
            primaryAttemptId: primary.id,
            reason: 'CONSENT_REVOKED',
          });
        }
        return { finish: 'COMPLETE', value: undefined };
      }

      assertConnectionLocksCover(lockedConnections, [candidateRes.candidate.connectionId]);
      const templateInput = await buildTemplateInputForReserve(client, config, primary);
      const rendered = config.templates.render(templateInput);
      const reconcileKey = reconciliationKey({
        sourceId: primary.source_id,
        recipientIdentityId: primary.recipient_identity_id,
        purpose: primary.purpose,
        attemptKind: 'RESERVE',
      });

      await client.query(
        `INSERT INTO foundation.notification_attempts (
           id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
           connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
           client_status, template_code, template_version, state, reconciliation_key, correlation_id
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'RESERVE',
           $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::int,
           $11, $12, $13::int, 'PENDING', $14, $15::uuid
         )
         ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
        [
          randomUUID(),
          primary.request_id,
          primary.source_id,
          primary.recipient_identity_id,
          primary.purpose,
          candidateRes.candidate.connectionId,
          candidateRes.candidate.endpointId,
          candidateRes.candidate.bindingId,
          lease.id,
          primary.request_version,
          primary.client_status,
          rendered.templateCode,
          rendered.templateVersion,
          reconcileKey,
          primary.correlation_id,
        ],
      );
      reserveAttempt = await selectAttemptForUpdate(
        client,
        primary.source_id,
        primary.recipient_identity_id,
        primary.purpose,
        'RESERVE',
      );
    }

    if (!reserveAttempt || reserveAttempt.state !== 'PENDING') {
      return { finish: 'COMPLETE', value: undefined };
    }

    if (reserveAttempt.in_flight) {
      await recoverInFlightAttempt(client, config, timing, reserveAttempt);
      return { finish: 'COMPLETE', value: undefined };
    }

    if (!candidateRes.ok) {
      if (candidateRes.reason === 'CHANNEL_MAINTENANCE') {
        return DEFER_RESULT;
      }
      const failureCode: AttemptFailureCode =
        candidateRes.reason === 'CONSENT_REVOKED'
          ? 'CONSENT_REVOKED'
          : candidateRes.reason === 'RESERVE_DISABLED'
            ? 'REVOKED'
            : 'CHANNEL_NOT_READY';
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = $2, settled_by = 'PRECHECK', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [reserveAttempt.id, failureCode],
      );
      if (candidateRes.reason === 'CONSENT_REVOKED') {
        await recordAuditInTx(client, 'P07_NOTIFICATION_RESERVE_CANCELLED', primary.correlation_id, {
          primaryAttemptId: primary.id,
          reason: 'CONSENT_REVOKED',
        });
      }
      return { finish: 'COMPLETE', value: undefined };
    }

    const candidate = candidateRes.candidate;
    assertConnectionLocksCover(lockedConnections, [candidate.connectionId]);
    const templateInput = await buildTemplateInputForReserve(client, config, primary);
    const rendered = config.templates.render(templateInput);

    await client.query(
      `UPDATE foundation.notification_attempts
          SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid, in_flight = true
        WHERE id = $1::uuid`,
      [reserveAttempt.id, candidate.connectionId, candidate.endpointId, candidate.bindingId],
    );

    return {
      finish: 'KEEP',
      value: {
        kind: 'SEND',
        attemptId: reserveAttempt.id,
        route: buildSendRoute({
          provider: candidate.provider,
          connectionId: candidate.connectionId,
          endpointId: candidate.endpointId,
          subject: candidate.subject,
          bindingVersion: candidate.bindingVersion,
          reconciliationKey: reserveAttempt.reconciliation_key,
        }),
        message: buildOutboundMessage(rendered, reserveAttempt.reconciliation_key),
        canReserve: false,
        noticeId: null,
      },
    };
  });
}

async function handleReconcilePhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as { readonly attemptId?: string } | null;
  const attemptId = payload?.attemptId;
  if (!attemptId) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const { rows: [preview] } = await client.query<{
    recipient_identity_id: string;
    connection_id: string | null;
    endpoint_id: string | null;
  }>(
    'SELECT recipient_identity_id, connection_id, endpoint_id FROM foundation.notification_attempts WHERE id = $1::uuid',
    [attemptId],
  );
  if (!preview || !preview.connection_id || !preview.endpoint_id) {
    return { finish: 'COMPLETE', value: undefined };
  }

  return withStableConnectionLocks(client, [preview.connection_id], async () => {
    await lockScopeStep3To8(
      client,
      {
        endpointIds: [preview.endpoint_id ?? ''],
        identityIds: [preview.recipient_identity_id],
        groupIds: [],
      },
      null,
    );

    const hasControls = await hasChannelConnectionControls(client);
    const { rows: [attempt] } = await client.query<{
      id: string;
      state: AttemptState;
      connection_id: string | null;
      endpoint_id: string | null;
      binding_id: string | null;
      reconciliation_key: string;
      external_message_id: string | null;
      subject: string | null;
      provider: P07Provider | null;
      binding_version: number | null;
      connection_state: string | null;
      connection_maintenance: boolean;
    }>(
      `SELECT a.id, a.state, a.connection_id, a.endpoint_id, a.binding_id,
              a.reconciliation_key, a.external_message_id,
              ce.subject, cc.provider, eb.binding_version,
              cc.state AS connection_state, ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance
         FROM foundation.notification_attempts a
         LEFT JOIN foundation.channel_endpoints ce ON ce.id = a.endpoint_id
         LEFT JOIN foundation.channel_connections cc ON cc.id = a.connection_id
         ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
         LEFT JOIN foundation.endpoint_bindings eb ON eb.id = a.binding_id AND eb.endpoint_id = a.endpoint_id
        WHERE a.id = $1::uuid
        FOR UPDATE OF a`,
      [attemptId],
    );

    if (
      !attempt ||
      attempt.state !== 'UNKNOWN' ||
      !attempt.connection_id ||
      !attempt.endpoint_id ||
      !attempt.subject ||
      !attempt.provider ||
      attempt.binding_version === null
    ) {
      return { finish: 'COMPLETE', value: undefined };
    }
    // P07-06 §4.4 п.7: the reconcile delay barrier is kept by deferring, never by completing.
    if (attempt.connection_state === 'ACTIVE' && attempt.connection_maintenance) {
      return DEFER_RESULT;
    }

    const adapter = config.adapters.forConnection(attempt.connection_id);
    if (!canReconcileAdapter(adapter)) {
      return { finish: 'COMPLETE', value: undefined };
    }

    return {
      finish: 'KEEP',
      value: {
        kind: 'RECONCILE',
        attemptId: attempt.id,
        route: buildSendRoute({
          provider: attempt.provider,
          connectionId: attempt.connection_id,
          endpointId: attempt.endpoint_id,
          subject: attempt.subject,
          bindingVersion: attempt.binding_version,
          reconciliationKey: attempt.reconciliation_key,
        }),
        query: {
          reconciliationKey: attempt.reconciliation_key,
          externalMessageId: attempt.external_message_id,
        },
      },
    };
  });
}

async function handleClientMessagePhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as { readonly messageId?: string } | null;
  const messageId = payload?.messageId ?? lease.eventId;

  const { rows: [msg] } = await client.query<{
    id: string;
    request_id: string;
    correlation_id: string;
    public_number: string;
  }>(
    `SELECT m.id, m.request_id, m.correlation_id, r.public_number
       FROM foundation.request_messages m
       JOIN foundation.requests r ON r.id = m.request_id
      WHERE m.id = $1::uuid
        AND m.visibility = 'CLIENT'
        AND m.author_kind = 'STAFF'`,
    [messageId],
  );
  if (!msg) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const origin = await loadRequestOriginAndVRoute(client, msg.request_id);
  if (!origin) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const initialScope = await gatherIdentityScope(client, [origin.identityId]);
  return withStableConnectionLocks(
    client,
    [origin.connectionId, ...initialScope.connectionIds],
    async (lockedConnections) => {
      const currentScope = await gatherIdentityScope(client, [origin.identityId]);
      assertConnectionLocksCover(lockedConnections, [origin.connectionId, ...currentScope.connectionIds]);
      await lockScopeStep3To8(
        client,
        {
          endpointIds: [origin.endpointId, ...currentScope.endpointIds],
          identityIds: currentScope.identityIds,
          groupIds: currentScope.groupIds,
        },
        msg.request_id,
        {
          rootIdentityIds: [origin.identityId],
          lockedConnections,
          extraConnectionIds: [origin.connectionId],
        },
      );

      let attempt = await selectAttemptForUpdate(client, msg.id, origin.identityId, 'STAFF_MESSAGE', 'PRIMARY');
      const liveOrigin = await loadRequestOriginAndVRoute(client, msg.request_id);
      if (!liveOrigin) {
        if (attempt && attempt.state === 'PENDING') {
          if (attempt.in_flight) {
            await recoverInFlightAttempt(client, config, timing, attempt);
          } else {
            await client.query(
              `UPDATE foundation.notification_attempts
                  SET state = 'FAILED', failure_code = 'REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
                WHERE id = $1::uuid`,
              [attempt.id],
            );
          }
        }
        return { finish: 'COMPLETE', value: undefined };
      }

      const reconcileKey = reconciliationKey({
        sourceId: msg.id,
        recipientIdentityId: liveOrigin.identityId,
        purpose: 'STAFF_MESSAGE',
        attemptKind: 'PRIMARY',
      });

      let inserted = false;
      if (!attempt) {
        const consentOk = await hasLiveOriginConsent(client, liveOrigin.consentId);
        if (!consentOk) {
          const rendered = config.templates.render({
            purpose: 'STAFF_MESSAGE',
            publicNumber: msg.public_number,
            requestId: msg.request_id,
            messageId: msg.id,
            body: '',
            isGroupCopy: false,
          });
          const attemptId = randomUUID();
          const ins = await client.query<{ id: string }>(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id,
               template_code, template_version, state, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'STAFF_MESSAGE', 'PRIMARY',
               $5::uuid, $6::uuid, $7::uuid, $8::uuid,
               $9, $10::int, 'PENDING', $11, $12::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING
             RETURNING id`,
            [
              attemptId,
              msg.request_id,
              msg.id,
              liveOrigin.identityId,
              liveOrigin.connectionId,
              liveOrigin.endpointId,
              liveOrigin.bindingId,
              lease.id,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              msg.correlation_id,
            ],
          );
          if ((ins.rowCount ?? 0) > 0) {
            await client.query(
              `UPDATE foundation.notification_attempts
                  SET state = 'FAILED', failure_code = 'CONSENT_REVOKED',
                      settled_by = 'PRECHECK', settled_at = clock_timestamp()
                WHERE id = $1::uuid`,
              [attemptId],
            );
          }
          return { finish: 'COMPLETE', value: undefined };
        }

        const body = await decryptStaffMessageBody(client, config, msg.id, msg.request_id);
        const rendered = config.templates.render({
          purpose: 'STAFF_MESSAGE',
          publicNumber: msg.public_number,
          requestId: msg.request_id,
          messageId: msg.id,
          body,
          isGroupCopy: false,
        });
        const selected = await selectPrimaryEndpoint(client, liveOrigin);
        if (!selected) {
          const attemptId = randomUUID();
          const ins = await client.query(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id,
               template_code, template_version, state, failure_code,
               settled_by, settled_at, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'STAFF_MESSAGE', 'PRIMARY',
               NULL, NULL, NULL, $5::uuid,
               $6, $7::int, 'FAILED', 'NO_ENDPOINT',
               'PRECHECK', clock_timestamp(), $8, $9::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
            [
              attemptId,
              msg.request_id,
              msg.id,
              liveOrigin.identityId,
              lease.id,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              msg.correlation_id,
            ],
          );
          if ((ins.rowCount ?? 0) > 0) {
            await enqueueReserveOutbox(client, attemptId);
            const copies = await selectGroupCopyRecipients(client, {
              requestId: msg.request_id,
              ownerIdentityId: liveOrigin.identityId,
              purpose: 'STAFF_MESSAGE',
              origin: liveOrigin,
            });
            await enqueueGroupCopyOutbox(client, {
              sourceId: msg.id,
              purpose: 'STAFF_MESSAGE',
              requestId: msg.request_id,
              recipientIdentityIds: copies.recipients.map((r) => r.recipientIdentityId),
            });
          }
          return { finish: 'COMPLETE', value: undefined };
        }

        assertConnectionLocksCover(lockedConnections, [selected.connectionId]);
        if ((await checkPrimaryCommunicationRight(client, selected, liveOrigin.consentId)) === 'CHANNEL_MAINTENANCE') {
          return DEFER_RESULT;
        }

        const ins = await client.query(
          `INSERT INTO foundation.notification_attempts (
             id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
             connection_id, endpoint_id, binding_id, outbox_event_id,
             template_code, template_version, state, reconciliation_key, correlation_id
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, 'STAFF_MESSAGE', 'PRIMARY',
             $5::uuid, $6::uuid, $7::uuid, $8::uuid,
             $9, $10::int, 'PENDING', $11, $12::uuid
           )
           ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
          [
            randomUUID(),
            msg.request_id,
            msg.id,
            liveOrigin.identityId,
            selected.connectionId,
            selected.endpointId,
            selected.bindingId,
            lease.id,
            rendered.templateCode,
            rendered.templateVersion,
            reconcileKey,
            msg.correlation_id,
          ],
        );
        inserted = (ins.rowCount ?? 0) > 0;
        attempt = await selectAttemptForUpdate(client, msg.id, liveOrigin.identityId, 'STAFF_MESSAGE', 'PRIMARY');
      }

      if (inserted) {
        const copies = await selectGroupCopyRecipients(client, {
          requestId: msg.request_id,
          ownerIdentityId: liveOrigin.identityId,
          purpose: 'STAFF_MESSAGE',
          origin: liveOrigin,
        });
        await enqueueGroupCopyOutbox(client, {
          sourceId: msg.id,
          purpose: 'STAFF_MESSAGE',
          requestId: msg.request_id,
          recipientIdentityIds: copies.recipients.map((r) => r.recipientIdentityId),
        });
      }

      if (!attempt || attempt.state !== 'PENDING') {
        return { finish: 'COMPLETE', value: undefined };
      }

      if (attempt.in_flight) {
        await recoverInFlightAttempt(client, config, timing, attempt);
        return { finish: 'COMPLETE', value: undefined };
      }

      const selected = await selectPrimaryEndpoint(client, liveOrigin);
      if (!selected) {
        const consentOk = await hasLiveOriginConsent(client, liveOrigin.consentId);
        if (!consentOk) {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', failure_code = 'CONSENT_REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id],
          );
          return { finish: 'COMPLETE', value: undefined };
        }
        await client.query(
          `UPDATE foundation.notification_attempts
              SET connection_id = NULL, endpoint_id = NULL, binding_id = NULL,
                  state = 'FAILED', failure_code = 'NO_ENDPOINT', settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id],
        );
        await enqueueReserveOutbox(client, attempt.id);
        return { finish: 'COMPLETE', value: undefined };
      }

      assertConnectionLocksCover(lockedConnections, [selected.connectionId]);
      const right = await checkPrimaryCommunicationRight(client, selected, liveOrigin.consentId);
      // P07-06 §4.4 п.7: maintenance of an ACTIVE connection pauses the delivery (non-terminal).
      if (right === 'CHANNEL_MAINTENANCE') {
        return DEFER_RESULT;
      }
      if (right !== 'OK') {
        await client.query(
          `UPDATE foundation.notification_attempts
              SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid,
                  state = 'FAILED', failure_code = $5, settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id, selected.connectionId, selected.endpointId, selected.bindingId, right],
        );
        if (right !== 'CONSENT_REVOKED') {
          await enqueueReserveOutbox(client, attempt.id);
        }
        return { finish: 'COMPLETE', value: undefined };
      }

      const body = await decryptStaffMessageBody(client, config, msg.id, msg.request_id);
      const rendered = config.templates.render({
        purpose: 'STAFF_MESSAGE',
        publicNumber: msg.public_number,
        requestId: msg.request_id,
        messageId: msg.id,
        body,
        isGroupCopy: false,
      });

      await client.query(
        `UPDATE foundation.notification_attempts
            SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid, in_flight = true
          WHERE id = $1::uuid`,
        [attempt.id, selected.connectionId, selected.endpointId, selected.bindingId],
      );

      return {
        finish: 'KEEP',
        value: {
          kind: 'SEND',
          attemptId: attempt.id,
          route: buildSendRoute({
            provider: selected.provider,
            connectionId: selected.connectionId,
            endpointId: selected.endpointId,
            subject: selected.subject,
            bindingVersion: selected.bindingVersion,
            reconciliationKey: attempt.reconciliation_key,
          }),
          message: buildOutboundMessage(rendered, attempt.reconciliation_key),
          canReserve: true,
          noticeId: null,
        },
      };
    },
  );
}

async function handleInquiryReplyPhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as { readonly replyId?: string } | null;
  const replyId = payload?.replyId ?? lease.eventId;

  const { rows: [preview] } = await client.query<{
    identity_id: string;
    endpoint_id: string;
    connection_id: string;
  }>(
    `SELECT cr.identity_id, cr.endpoint_id, ce.connection_id
       FROM foundation.inquiry_replies ir
       JOIN foundation.callback_requests cr ON cr.id = ir.callback_request_id
       JOIN foundation.channel_endpoints ce ON ce.id = cr.endpoint_id
      WHERE ir.id = $1::uuid`,
    [replyId],
  );
  if (!preview) {
    return { finish: 'COMPLETE', value: undefined };
  }

  return withStableConnectionLocks(client, [preview.connection_id], async () => {
    await lockScopeStep3To8(
      client,
      {
        endpointIds: [preview.endpoint_id],
        identityIds: [preview.identity_id],
        groupIds: [],
      },
      null,
    );

    const hasControls = await hasChannelConnectionControls(client);
    // P07-ADAPTER-CORE §5.2 п.1: pre-`044` databases keep the `ALLOWED` behaviour.
    const hasPermissions = await hasChannelEndpointPermissions(client);
    const { rows: [reply] } = await client.query<{
      id: string;
      callback_request_id: string;
      correlation_id: string;
      identity_id: string;
      endpoint_id: string;
      binding_id: string;
      connection_id: string;
      subject: string;
      endpoint_state: string;
      connection_state: string;
      connection_maintenance: boolean;
      permission_state: EndpointPermissionState;
      provider: P07Provider;
      binding_state: 'ACTIVE' | 'REVOKED';
      binding_version: number;
    }>(
      `SELECT ir.id, ir.callback_request_id, ir.correlation_id,
              cr.identity_id, cr.endpoint_id, cr.binding_id,
              ce.connection_id, ce.subject, ce.state AS endpoint_state,
              cc.state AS connection_state, ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance,
              ${hasPermissions ? 'cep.permission_state' : `'ALLOWED'::text`} AS permission_state, cc.provider,
              eb.state AS binding_state, eb.binding_version
         FROM foundation.inquiry_replies ir
         JOIN foundation.callback_requests cr ON cr.id = ir.callback_request_id
         JOIN foundation.channel_endpoints ce ON ce.id = cr.endpoint_id
         JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
         ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
         ${hasPermissions ? 'LEFT JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id' : ''}
         JOIN foundation.endpoint_bindings eb ON eb.id = cr.binding_id AND eb.endpoint_id = cr.endpoint_id
        WHERE ir.id = $1::uuid`,
      [replyId],
    );
    if (!reply) {
      return { finish: 'COMPLETE', value: undefined };
    }

    let attempt = await selectAttemptForUpdate(client, reply.id, reply.identity_id, 'INQUIRY_REPLY', 'PRIMARY');
    if (!attempt) {
      const body = await decryptInquiryReplyBody(client, config, reply.id);
      const rendered = config.templates.render({
        purpose: 'INQUIRY_REPLY',
        taskId: reply.callback_request_id,
        replyId: reply.id,
        body,
      });
      const reconcileKey = reconciliationKey({
        sourceId: reply.id,
        recipientIdentityId: reply.identity_id,
        purpose: 'INQUIRY_REPLY',
        attemptKind: 'PRIMARY',
      });
      await client.query(
        `INSERT INTO foundation.notification_attempts (
           id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
           connection_id, endpoint_id, binding_id, outbox_event_id,
           template_code, template_version, state, reconciliation_key, correlation_id
         ) VALUES (
           $1::uuid, NULL, $2::uuid, $3::uuid, 'INQUIRY_REPLY', 'PRIMARY',
           $4::uuid, $5::uuid, $6::uuid, $7::uuid,
           $8, $9::int, 'PENDING', $10, $11::uuid
         )
         ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
        [
          randomUUID(),
          reply.id,
          reply.identity_id,
          reply.connection_id,
          reply.endpoint_id,
          reply.binding_id,
          lease.id,
          rendered.templateCode,
          rendered.templateVersion,
          reconcileKey,
          reply.correlation_id,
        ],
      );
      attempt = await selectAttemptForUpdate(client, reply.id, reply.identity_id, 'INQUIRY_REPLY', 'PRIMARY');
    }

    if (!attempt || attempt.state !== 'PENDING') {
      return { finish: 'COMPLETE', value: undefined };
    }

    if (attempt.in_flight) {
      await recoverInFlightAttempt(client, config, timing, attempt);
      return { finish: 'COMPLETE', value: undefined };
    }

    if (reply.binding_state !== 'ACTIVE' || (await hasUnresolvedScope(client, 'BINDING', reply.binding_id))) {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'REVOKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [attempt.id],
      );
      await enqueueReserveOutbox(client, attempt.id);
      return { finish: 'COMPLETE', value: undefined };
    }

    // P07-ADAPTER-CORE §5.2 п.3: an endpoint whose permission is DENIED (VK: not explicitly
    // ALLOWED) is an EXPLICIT terminal PRECHECK failure with reserve failover — never a silent
    // WHERE filter that would drop the reply without a record. `channel_endpoints.state` is
    // untouched: bot blocking is reversible.
    if (endpointPermissionBlocks(reply.provider, reply.permission_state)) {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'BLOCKED', settled_by = 'PRECHECK', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [attempt.id],
      );
      await enqueueReserveOutbox(client, attempt.id);
      return { finish: 'COMPLETE', value: undefined };
    }

    // P07-06 §4.4 п.7: maintenance pauses the reply delivery without a terminal PRECHECK record.
    if (reply.endpoint_state === 'ACTIVE' && reply.connection_state === 'ACTIVE' && reply.connection_maintenance) {
      return DEFER_RESULT;
    }

    if (reply.endpoint_state !== 'ACTIVE' || reply.connection_state !== 'ACTIVE') {
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'FAILED', failure_code = 'CHANNEL_NOT_READY', settled_by = 'PRECHECK', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [attempt.id],
      );
      await enqueueReserveOutbox(client, attempt.id);
      return { finish: 'COMPLETE', value: undefined };
    }

    const body = await decryptInquiryReplyBody(client, config, reply.id);
    const rendered = config.templates.render({
      purpose: 'INQUIRY_REPLY',
      taskId: reply.callback_request_id,
      replyId: reply.id,
      body,
    });

    await client.query(
      'UPDATE foundation.notification_attempts SET in_flight = true WHERE id = $1::uuid',
      [attempt.id],
    );

    return {
      finish: 'KEEP',
      value: {
        kind: 'SEND',
        attemptId: attempt.id,
        route: buildSendRoute({
          provider: reply.provider,
          connectionId: reply.connection_id,
          endpointId: reply.endpoint_id,
          subject: reply.subject,
          bindingVersion: reply.binding_version,
          reconciliationKey: attempt.reconciliation_key,
        }),
        message: buildOutboundMessage(rendered, attempt.reconciliation_key),
        canReserve: true,
        noticeId: null,
      },
    };
  });
}

async function handleGroupCopyPhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as {
    readonly sourceId?: string;
    readonly purpose?: 'REQUEST_ACCEPTED' | 'STATUS_CHANGED' | 'STAFF_MESSAGE';
    readonly recipientIdentityId?: string;
    readonly requestId?: string;
  } | null;

  if (!payload?.sourceId || !payload.purpose || !payload.recipientIdentityId || !payload.requestId) {
    return { finish: 'COMPLETE', value: undefined };
  }
  const { sourceId, purpose, recipientIdentityId, requestId } = payload;

  const origin = await loadRequestOriginAndVRoute(client, requestId);
  if (!origin) {
    return { finish: 'COMPLETE', value: undefined };
  }

  const initialScope = await gatherIdentityScope(client, [origin.identityId, recipientIdentityId]);
  return withStableConnectionLocks(
    client,
    [origin.connectionId, ...initialScope.connectionIds],
    async (lockedConnections) => {
      const currentScope = await gatherIdentityScope(client, [origin.identityId, recipientIdentityId]);
      assertConnectionLocksCover(lockedConnections, [origin.connectionId, ...currentScope.connectionIds]);
      await lockScopeStep3To8(
        client,
        {
          endpointIds: [origin.endpointId, ...currentScope.endpointIds],
          identityIds: currentScope.identityIds,
          groupIds: currentScope.groupIds,
        },
        requestId,
        {
          rootIdentityIds: [origin.identityId, recipientIdentityId],
          lockedConnections,
          extraConnectionIds: [origin.connectionId],
        },
      );

      let attempt = await selectAttemptForUpdate(client, sourceId, recipientIdentityId, purpose, 'PRIMARY');
      if (attempt && attempt.state !== 'PENDING') {
        return { finish: 'COMPLETE', value: undefined };
      }
      if (attempt && attempt.in_flight) {
        await recoverInFlightAttempt(client, config, timing, attempt);
        return { finish: 'COMPLETE', value: undefined };
      }

      const settleExistingOrSkip = async (code: AttemptFailureCode): Promise<{ finish: 'COMPLETE'; value: undefined }> => {
        if (attempt) {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', failure_code = $2, settled_by = 'PRECHECK', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id, code],
          );
        }
        return { finish: 'COMPLETE', value: undefined };
      };

      const liveOrigin = await loadRequestOriginAndVRoute(client, requestId);
      if (!liveOrigin) {
        return settleExistingOrSkip('REVOKED');
      }

      const consentOk = await hasLiveOriginConsent(client, liveOrigin.consentId);
      if (!consentOk) {
        return settleExistingOrSkip('CONSENT_REVOKED');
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
        return settleExistingOrSkip('REVOKED');
      }

      const { rows: [coMember] } = await client.query<{
        notify_others: boolean;
        messages_visible: boolean;
      }>(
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
        return settleExistingOrSkip('REVOKED');
      }

      const messengers = await listMessengersWithCommunicationRight(client, recipientIdentityId);
      // P07-06 §4.4 п.7: skip messengers in maintenance; if all of them are paused, defer.
      const best = messengers.find((ep) => !ep.connectionMaintenance);
      if (!best && messengers.length > 0) {
        return DEFER_RESULT;
      }
      if (!best) {
        return settleExistingOrSkip('CHANNEL_NOT_READY');
      }
      assertConnectionLocksCover(lockedConnections, [best.connectionId]);

      const { rows: [reqRow] } = await client.query<{ public_number: string }>(
        'SELECT public_number FROM foundation.requests WHERE id = $1::uuid',
        [requestId],
      );
      if (!reqRow) {
        return settleExistingOrSkip('REVOKED');
      }

      let templateInput: NotificationTemplateInput;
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
          return { finish: 'COMPLETE', value: undefined };
        }
        correlationId = msgRow.correlation_id;
        const body = await decryptStaffMessageBody(client, config, sourceId, requestId);
        templateInput = {
          purpose: 'STAFF_MESSAGE',
          publicNumber: reqRow.public_number,
          requestId,
          messageId: sourceId,
          body,
          isGroupCopy: true,
        };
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
          return { finish: 'COMPLETE', value: undefined };
        }
        requestVersion = rec.version;
        clientStatus = clientStatusOf(rec.resulting_status);
        if (clientStatus === 'UNKNOWN') {
          return { finish: 'COMPLETE', value: undefined };
        }
        correlationId = rec.correlation_id;
        if (purpose === 'REQUEST_ACCEPTED') {
          const { rows: [visRow] } = await client.query<{ address_visible: boolean }>(
            'SELECT address_visible FROM foundation.identity_visibility_settings WHERE identity_id = $1::uuid',
            [liveOrigin.identityId],
          );
          const visibleFields = await loadRequestVisibleFieldsForCopy(client, requestId, liveOrigin.identityId, {
            addressVisible: visRow?.address_visible ?? false,
            contactsVisible: false,
            filesVisible: false,
            messagesVisible: coMember.messages_visible,
            manageAllowed: true,
            notifyOthers: false,
            version: 0,
          });
          templateInput = {
            purpose: 'REQUEST_ACCEPTED',
            publicNumber: reqRow.public_number,
            clientStatus,
            requestId,
            requestVersion,
            isGroupCopy: true,
            visibleFields,
          };
        } else {
          templateInput = {
            purpose: 'STATUS_CHANGED',
            publicNumber: reqRow.public_number,
            clientStatus,
            requestId,
            requestVersion,
            isGroupCopy: true,
          };
        }
      }

      const rendered = config.templates.render(templateInput);
      const reconcileKey = reconciliationKey({
        sourceId,
        recipientIdentityId,
        purpose,
        attemptKind: 'PRIMARY',
      });

      if (!attempt) {
        await client.query(
          `INSERT INTO foundation.notification_attempts (
             id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
             connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
             client_status, template_code, template_version, state, reconciliation_key, correlation_id
           ) VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'PRIMARY',
             $6::uuid, $7::uuid, $8::uuid, $9::uuid, $10::int,
             $11, $12, $13::int, 'PENDING', $14, $15::uuid
           )
           ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
          [
            randomUUID(),
            requestId,
            sourceId,
            recipientIdentityId,
            purpose,
            best.connectionId,
            best.endpointId,
            best.bindingId,
            lease.id,
            requestVersion,
            clientStatus,
            rendered.templateCode,
            rendered.templateVersion,
            reconcileKey,
            correlationId,
          ],
        );
        attempt = await selectAttemptForUpdate(client, sourceId, recipientIdentityId, purpose, 'PRIMARY');
      }

      if (!attempt || attempt.state !== 'PENDING' || attempt.in_flight) {
        return { finish: 'COMPLETE', value: undefined };
      }

      await client.query(
        `UPDATE foundation.notification_attempts
            SET connection_id = $2::uuid, endpoint_id = $3::uuid, binding_id = $4::uuid, in_flight = true
          WHERE id = $1::uuid`,
        [attempt.id, best.connectionId, best.endpointId, best.bindingId],
      );

      return {
        finish: 'KEEP',
        value: {
          kind: 'SEND',
          attemptId: attempt.id,
          route: buildSendRoute({
            provider: best.provider,
            connectionId: best.connectionId,
            endpointId: best.endpointId,
            subject: best.subject,
            bindingVersion: best.bindingVersion,
            reconciliationKey: attempt.reconciliation_key,
          }),
          message: buildOutboundMessage(rendered, attempt.reconciliation_key),
          canReserve: false,
          noticeId: null,
        },
      };
    },
  );
}

async function handleMembershipNoticePhaseA(
  client: PoolClient,
  lease: OutboxLease,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
): Promise<PhaseAResult> {
  const payload = lease.payload as {
    readonly membershipId?: string;
    readonly noticeId?: string;
    readonly targetEndpointId?: string;
  } | null;
  const noticeId = payload?.noticeId ?? lease.eventId;

  const { rows: [preview] } = await client.query<{
    identity_id: string;
    target_endpoint_id: string;
    connection_id: string;
  }>(
    `SELECT m.identity_id, mn.target_endpoint_id, ce.connection_id
       FROM foundation.membership_notices mn
       JOIN foundation.history_group_memberships m ON m.id = mn.membership_id
       JOIN foundation.channel_endpoints ce ON ce.id = mn.target_endpoint_id
      WHERE mn.id = $1::uuid`,
    [noticeId],
  );
  if (!preview) {
    return { finish: 'COMPLETE', value: undefined };
  }

  return withStableConnectionLocks(client, [preview.connection_id], async () => {
    await lockScopeStep3To8(
      client,
      {
        endpointIds: [preview.target_endpoint_id],
        identityIds: [preview.identity_id],
        groupIds: [],
      },
      null,
    );

    const { rows: [notice] } = await client.query<{
      id: string;
      membership_id: string;
      target_endpoint_id: string;
      state: string;
      identity_id: string;
    }>(
      `SELECT mn.id, mn.membership_id, mn.target_endpoint_id, mn.state, m.identity_id
         FROM foundation.membership_notices mn
         JOIN foundation.history_group_memberships m ON m.id = mn.membership_id
        WHERE mn.id = $1::uuid
        FOR UPDATE OF mn`,
      [noticeId],
    );
    if (!notice) {
      return { finish: 'COMPLETE', value: undefined };
    }

    let attempt = await selectAttemptForUpdate(
      client,
      notice.id,
      notice.identity_id,
      'REMOVED_FROM_GROUP',
      'PRIMARY',
    );

    // E8: ALWAYS check/recover existing attempt BEFORE checking notice.state <> 'PENDING'.
    if (attempt) {
      if (attempt.state !== 'PENDING') {
        await closeMembershipNoticeConditionally(client, {
          noticeId: notice.id,
          attemptId: attempt.id,
          correlationId: attempt.correlation_id,
          attemptState: attempt.state,
          failureCode: attempt.failure_code,
        });
        return { finish: 'COMPLETE', value: undefined };
      }
      if (attempt.in_flight) {
        await recoverInFlightAttempt(client, config, timing, attempt);
        await closeMembershipNoticeConditionally(client, {
          noticeId: notice.id,
          attemptId: attempt.id,
          correlationId: attempt.correlation_id,
          attemptState: 'UNKNOWN',
          failureCode: null,
        });
        return { finish: 'COMPLETE', value: undefined };
      }
      if (notice.state !== 'PENDING') {
        await client.query(
          `UPDATE foundation.notification_attempts
              SET state = 'FAILED', failure_code = 'NOTICE_EXPIRED',
                  settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id],
        );
        await recordAuditInTx(client, 'P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED', attempt.correlation_id, {
          noticeId: notice.id,
          attemptId: attempt.id,
          noticeState: notice.state,
        });
        return { finish: 'COMPLETE', value: undefined };
      }
    } else if (notice.state !== 'PENDING') {
      return { finish: 'COMPLETE', value: undefined };
    }

    const hasControls = await hasChannelConnectionControls(client);
    // P07-ADAPTER-CORE §5.2 п.1: pre-`044` databases keep the `ALLOWED` behaviour.
    const hasPermissions = await hasChannelEndpointPermissions(client);
    const { rows: [ep] } = await client.query<{
      endpoint_id: string;
      connection_id: string;
      subject: string;
      endpoint_state: string;
      connection_state: string;
      connection_maintenance: boolean;
      permission_state: EndpointPermissionState;
      provider: P07Provider;
      binding_id: string | null;
      binding_state: 'ACTIVE' | 'REVOKED' | null;
      binding_version: number | null;
    }>(
      `SELECT ce.id AS endpoint_id, ce.connection_id, ce.subject, ce.state AS endpoint_state,
              cc.state AS connection_state, ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS connection_maintenance,
              ${hasPermissions ? 'cep.permission_state' : `'ALLOWED'::text`} AS permission_state, cc.provider,
              eb.id AS binding_id, eb.state AS binding_state, eb.binding_version
         FROM foundation.channel_endpoints ce
         JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
         ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
         ${hasPermissions ? 'LEFT JOIN foundation.channel_endpoint_permissions cep ON cep.endpoint_id = ce.id' : ''}
         LEFT JOIN foundation.endpoint_bindings eb
           ON eb.endpoint_id = ce.id AND eb.identity_id = $2::uuid
        WHERE ce.id = $1::uuid
        ORDER BY eb.binding_version DESC NULLS LAST
        LIMIT 1`,
      [notice.target_endpoint_id, notice.identity_id],
    );

    const rendered = config.templates.render({
      purpose: 'REMOVED_FROM_GROUP',
      membershipId: notice.membership_id,
      noticeId: notice.id,
    });
    const reconcileKey = reconciliationKey({
      sourceId: notice.id,
      recipientIdentityId: notice.identity_id,
      purpose: 'REMOVED_FROM_GROUP',
      attemptKind: 'PRIMARY',
    });
    const correlationId = attempt?.correlation_id ?? notice.id;

    // P07-ADAPTER-CORE §5.2 п.3: a DENIED endpoint permission (VK: no explicit ALLOWED) is a
    // terminal BLOCKED precheck, so it must not be turned into a maintenance deferral.
    const permissionBlocked = ep !== undefined
      && endpointPermissionBlocks(ep.provider, ep.permission_state);

    // P07-06 §4.4 п.7: an ACTIVE connection in maintenance pauses the notice (non-terminal).
    if (!permissionBlocked && ep?.binding_id && ep.binding_state === 'ACTIVE' && ep.endpoint_state === 'ACTIVE'
      && ep.connection_state === 'ACTIVE' && ep.connection_maintenance) {
      return DEFER_RESULT;
    }

    let failureCode: AttemptFailureCode | null = null;
    if (!ep || !ep.binding_id) {
      failureCode = 'NO_ENDPOINT';
    } else if (ep.binding_state !== 'ACTIVE' || (await hasUnresolvedScope(client, 'BINDING', ep.binding_id))) {
      failureCode = 'REVOKED';
    } else if (permissionBlocked) {
      failureCode = 'BLOCKED';
    } else if (ep.endpoint_state !== 'ACTIVE' || ep.connection_state !== 'ACTIVE') {
      failureCode = 'CHANNEL_NOT_READY';
    }

    if (failureCode !== null) {
      let attemptId: string;
      if (!attempt) {
        attemptId = randomUUID();
        if (failureCode === 'NO_ENDPOINT') {
          await client.query(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id,
               template_code, template_version, state, failure_code,
               settled_by, settled_at, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, NULL, $2::uuid, $3::uuid, 'REMOVED_FROM_GROUP', 'PRIMARY',
               NULL, NULL, NULL, $4::uuid,
               $5, $6::int, 'FAILED', 'NO_ENDPOINT',
               'PRECHECK', clock_timestamp(), $7, $8::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
            [
              attemptId,
              notice.id,
              notice.identity_id,
              lease.id,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              correlationId,
            ],
          );
        } else {
          await client.query(
            `INSERT INTO foundation.notification_attempts (
               id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
               connection_id, endpoint_id, binding_id, outbox_event_id,
               template_code, template_version, state, reconciliation_key, correlation_id
             ) VALUES (
               $1::uuid, NULL, $2::uuid, $3::uuid, 'REMOVED_FROM_GROUP', 'PRIMARY',
               $4::uuid, $5::uuid, $6::uuid, $7::uuid,
               $8, $9::int, 'PENDING', $10, $11::uuid
             )
             ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
            [
              attemptId,
              notice.id,
              notice.identity_id,
              ep?.connection_id ?? null,
              ep?.endpoint_id ?? null,
              ep?.binding_id ?? null,
              lease.id,
              rendered.templateCode,
              rendered.templateVersion,
              reconcileKey,
              correlationId,
            ],
          );
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', failure_code = $2, settled_by = 'PRECHECK', settled_at = clock_timestamp()
              WHERE id = $1::uuid AND state = 'PENDING'`,
            [attemptId, failureCode],
          );
        }
      } else {
        attemptId = attempt.id;
        await client.query(
          `UPDATE foundation.notification_attempts
              SET state = 'FAILED', failure_code = $2, settled_by = 'PRECHECK', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attemptId, failureCode],
        );
      }

      await closeMembershipNoticeConditionally(client, {
        noticeId: notice.id,
        attemptId,
        correlationId,
        attemptState: 'FAILED',
        failureCode,
      });
      return { finish: 'COMPLETE', value: undefined };
    }

    if (!ep || !ep.binding_id || ep.binding_version === null) {
      return { finish: 'COMPLETE', value: undefined };
    }

    if (!attempt) {
      await client.query(
        `INSERT INTO foundation.notification_attempts (
           id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
           connection_id, endpoint_id, binding_id, outbox_event_id,
           template_code, template_version, state, reconciliation_key, correlation_id
         ) VALUES (
           $1::uuid, NULL, $2::uuid, $3::uuid, 'REMOVED_FROM_GROUP', 'PRIMARY',
           $4::uuid, $5::uuid, $6::uuid, $7::uuid,
           $8, $9::int, 'PENDING', $10, $11::uuid
         )
         ON CONFLICT (source_id, recipient_identity_id, purpose, attempt_kind) DO NOTHING`,
        [
          randomUUID(),
          notice.id,
          notice.identity_id,
          ep.connection_id,
          ep.endpoint_id,
          ep.binding_id,
          lease.id,
          rendered.templateCode,
          rendered.templateVersion,
          reconcileKey,
          correlationId,
        ],
      );
      attempt = await selectAttemptForUpdate(client, notice.id, notice.identity_id, 'REMOVED_FROM_GROUP', 'PRIMARY');
    }

    if (!attempt || attempt.state !== 'PENDING' || attempt.in_flight) {
      return { finish: 'COMPLETE', value: undefined };
    }

    await client.query('UPDATE foundation.notification_attempts SET in_flight = true WHERE id = $1::uuid', [
      attempt.id,
    ]);

    return {
      finish: 'KEEP',
      value: {
        kind: 'SEND',
        attemptId: attempt.id,
        route: buildSendRoute({
          provider: ep.provider,
          connectionId: ep.connection_id,
          endpointId: ep.endpoint_id,
          subject: ep.subject,
          bindingVersion: ep.binding_version,
          reconciliationKey: attempt.reconciliation_key,
        }),
        message: buildOutboundMessage(rendered, attempt.reconciliation_key),
        canReserve: false,
        noticeId: notice.id,
      },
    };
  });
}

function toAbortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('Aborted');
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => undefined);
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

async function runPhaseBAndC(
  store: OutboxStore,
  lease: OutboxLease,
  signal: AbortSignal,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
  keep: {
    readonly value: KeepAction;
    readonly leaseRemainingMs: number;
    readonly measuredAtMs: number;
  },
): Promise<'SETTLED'> {
  const action = keep.value;

  if (action.kind === 'RECONCILE') {
    const reconcileDeadlineMs = keep.measuredAtMs + keep.leaseRemainingMs - timing.sendGuardMarginMs;
    const rawBudgetMs = reconcileDeadlineMs - performance.now();
    const timeoutMs = Math.floor(Math.min(rawBudgetMs, timing.sendTimeoutMs));

    if (signal.aborted || timeoutMs < 1) {
      return 'SETTLED';
    }

    const adapter = config.adapters.forConnection(action.route.connectionId);
    let deliveryStatus: 'DELIVERED' | 'NOT_DELIVERED' | 'UNKNOWN' = 'UNKNOWN';
    let queryFailed = false;
    if (canReconcileAdapter(adapter)) {
      const reconcileSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      try {
        deliveryStatus = await raceWithAbortSignal(
          adapter.queryDelivery(action.route, action.query),
          reconcileSignal,
        );
      } catch {
        if (isSignalAborted(signal)) {
          return 'SETTLED';
        }
        queryFailed = true;
      }
    }

    await store.withLease(
      lease,
      async (client) => {
        const { rows: [attempt] } = await client.query<AttemptRow>(
          `SELECT id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
                  connection_id, endpoint_id, binding_id, request_version, client_status,
                  state, in_flight, reconciliation_key, external_message_id, failure_code, correlation_id
             FROM foundation.notification_attempts
            WHERE id = $1::uuid
            FOR UPDATE`,
          [action.attemptId],
        );
        if (!attempt || attempt.state !== 'UNKNOWN') {
          return { finish: 'COMPLETE' as const, value: undefined };
        }
        if (queryFailed) {
          return {
            finish: lease.attemptCount < OUTBOX_MAX_ATTEMPTS ? ('RETRY' as const) : ('COMPLETE' as const),
            value: undefined,
          };
        }
        if (deliveryStatus === 'DELIVERED') {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'SENT', settled_by = 'RECONCILE', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id],
          );
        } else if (deliveryStatus === 'NOT_DELIVERED') {
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', failure_code = 'NOT_DELIVERED',
                    settled_by = 'RECONCILE', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id],
          );
          let isGroupCopy = false;
          if (attempt.request_id !== null) {
            const origin = await loadRequestOriginAndVRoute(client, attempt.request_id);
            isGroupCopy = origin?.identityId !== attempt.recipient_identity_id;
          }
          if (isReserveEligible(attempt.purpose, attempt.attempt_kind, 'NOT_DELIVERED', attempt.endpoint_id, isGroupCopy)) {
            await enqueueReserveOutbox(client, attempt.id);
          }
        }
        return { finish: 'COMPLETE' as const, value: undefined };
      },
      { minRemainingMs: 0 },
    );

    return 'SETTLED';
  }

  const sendDeadlineMs = keep.measuredAtMs + keep.leaseRemainingMs - timing.sendGuardMarginMs;
  const rawBudgetMs = sendDeadlineMs - performance.now();
  const timeoutMs = Math.floor(Math.min(rawBudgetMs, timing.sendTimeoutMs));

  if (signal.aborted || timeoutMs < 1) {
    await store.withLease(
      lease,
      async (client) => {
        await client.query(
          `UPDATE foundation.notification_attempts
              SET in_flight = false
            WHERE id = $1::uuid AND state = 'PENDING' AND in_flight = true`,
          [action.attemptId],
        );
        return { finish: 'KEEP' as const, value: undefined };
      },
      { minRemainingMs: 0 },
    );
    return 'SETTLED';
  }

  const adapter = config.adapters.forConnection(action.route.connectionId);
  let sendResult: SendResult;
  if (!adapter) {
    sendResult = {
      outcome: 'FAILED',
      externalMessageId: null,
      retryAfterMs: null,
      failureKind: 'TEMPORARY',
    };
  } else {
    try {
      const sendSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      sendResult = await adapter.send(action.route, action.message, sendSignal);
    } catch {
      sendResult = {
        outcome: 'UNKNOWN',
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'UNKNOWN_OUTCOME',
      };
    }
  }

  await store.withLease(
    lease,
    async (client) => {
      if (action.noticeId !== null) {
        await client.query('SELECT id FROM foundation.membership_notices WHERE id = $1::uuid FOR UPDATE', [
          action.noticeId,
        ]);
      }
      const { rows: [attempt] } = await client.query<AttemptRow>(
        `SELECT id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
                connection_id, endpoint_id, binding_id, request_version, client_status,
                state, in_flight, reconciliation_key, external_message_id, failure_code, correlation_id
           FROM foundation.notification_attempts
          WHERE id = $1::uuid
          FOR UPDATE`,
        [action.attemptId],
      );
      if (!attempt || attempt.state !== 'PENDING' || !attempt.in_flight) {
        return { finish: 'COMPLETE' as const, value: undefined };
      }

      if (sendResult.outcome === 'SENT' && sendResult.externalMessageId && sendResult.externalMessageId.length > 0) {
        await client.query(
          `UPDATE foundation.notification_attempts
              SET state = 'SENT', in_flight = false, external_message_id = $2,
                  settled_by = 'SEND', settled_at = clock_timestamp()
            WHERE id = $1::uuid`,
          [attempt.id, sendResult.externalMessageId],
        );
        if (action.noticeId !== null) {
          await closeMembershipNoticeConditionally(client, {
            noticeId: action.noticeId,
            attemptId: attempt.id,
            correlationId: attempt.correlation_id,
            attemptState: 'SENT',
            failureCode: null,
          });
        }
        return { finish: 'COMPLETE' as const, value: undefined };
      }

      if (sendResult.outcome === 'FAILED') {
        if (sendResult.failureKind === 'PERMANENT' || sendResult.failureKind === 'BLOCKED') {
          const code: AttemptFailureCode = sendResult.failureKind;
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', in_flight = false, failure_code = $2,
                    settled_by = 'SEND', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id, code],
          );
          if (action.canReserve && isReserveEligible(attempt.purpose, attempt.attempt_kind, code, attempt.endpoint_id, false)) {
            await enqueueReserveOutbox(client, attempt.id);
          }
          if (action.noticeId !== null) {
            await closeMembershipNoticeConditionally(client, {
              noticeId: action.noticeId,
              attemptId: attempt.id,
              correlationId: attempt.correlation_id,
              attemptState: 'FAILED',
              failureCode: code,
            });
          }
          return { finish: 'COMPLETE' as const, value: undefined };
        }

        if (sendResult.failureKind === 'RATE_LIMIT' || sendResult.failureKind === 'TEMPORARY') {
          if (lease.attemptCount < OUTBOX_MAX_ATTEMPTS) {
            await client.query(
              'UPDATE foundation.notification_attempts SET in_flight = false WHERE id = $1::uuid',
              [attempt.id],
            );
            // P07-ADAPTER-CORE §5.2 п.3: the adapter `429 retry_after` hint is forwarded to the
            // outbox; the store clamps it and keeps the default backoff as the floor.
            return { finish: 'RETRY' as const, value: undefined, retryAfterMs: sendResult.retryAfterMs };
          }
          await client.query(
            `UPDATE foundation.notification_attempts
                SET state = 'FAILED', in_flight = false, failure_code = 'RETRY_EXHAUSTED',
                    settled_by = 'SEND', settled_at = clock_timestamp()
              WHERE id = $1::uuid`,
            [attempt.id],
          );
          if (
            action.canReserve &&
            isReserveEligible(attempt.purpose, attempt.attempt_kind, 'RETRY_EXHAUSTED', attempt.endpoint_id, false)
          ) {
            await enqueueReserveOutbox(client, attempt.id);
          }
          if (action.noticeId !== null) {
            await closeMembershipNoticeConditionally(client, {
              noticeId: action.noticeId,
              attemptId: attempt.id,
              correlationId: attempt.correlation_id,
              attemptState: 'FAILED',
              failureCode: 'RETRY_EXHAUSTED',
            });
          }
          return { finish: 'COMPLETE' as const, value: undefined };
        }
      }

      // UNKNOWN outcome (or SENT without externalMessageId)
      const extId = sendResult.outcome === 'UNKNOWN' ? sendResult.externalMessageId : null;
      await client.query(
        `UPDATE foundation.notification_attempts
            SET state = 'UNKNOWN', in_flight = false, external_message_id = $2,
                settled_by = 'SEND', settled_at = clock_timestamp()
          WHERE id = $1::uuid`,
        [attempt.id, extId],
      );
      if (canReconcileAdapter(adapter)) {
        await enqueueReconcileOutbox(client, attempt.id, timing.reconcileDelayMs);
      }
      if (action.noticeId !== null) {
        await closeMembershipNoticeConditionally(client, {
          noticeId: action.noticeId,
          attemptId: attempt.id,
          correlationId: attempt.correlation_id,
          attemptState: 'UNKNOWN',
          failureCode: null,
        });
      }
      return { finish: 'COMPLETE' as const, value: undefined };
    },
    { minRemainingMs: 0 },
  );

  return 'SETTLED';
}

function makeNotificationHandler(
  store: OutboxStore,
  config: NotificationWorkerConfig,
  timing: NotificationTimingConfig,
  phaseA: (client: PoolClient, lease: OutboxLease) => Promise<PhaseAResult>,
): OutboxHandler {
  return async (lease, signal) => {
    const phaseAResult = await store.withLease<KeepAction | undefined>(
      lease,
      async (client) => {
        await config.gate.assertRuntimeReady(client);
        return phaseA(client, lease);
      },
      { minRemainingMs: timing.sendGuardMarginMs },
    );
    if (!phaseAResult.owned || phaseAResult.value === undefined) {
      return 'SETTLED';
    }
    return runPhaseBAndC(store, lease, signal, config, timing, {
      value: phaseAResult.value,
      leaseRemainingMs: phaseAResult.leaseRemainingMs ?? 0,
      measuredAtMs: phaseAResult.measuredAtMs ?? performance.now(),
    });
  };
}

/**
 * Creates the outbox handler map for P07-05a and P07-05b.
 * Returns an empty map when `config.notificationsSince === undefined` (§3.7).
 */
export function createNotificationHandlers(
  store: OutboxStore,
  config: NotificationWorkerConfig,
): ReadonlyMap<string, OutboxHandler> {
  if (config.notificationsSince === undefined) {
    return new Map();
  }

  const timing = normalizeTimingConfig(config.timing);
  const notificationsSince =
    config.notificationsSince instanceof Date
      ? config.notificationsSince.toISOString()
      : config.notificationsSince;

  const map = new Map<string, OutboxHandler>();

  const initialHandler = makeNotificationHandler(store, config, timing, (client, lease) =>
    handleInitialRequestPhaseA(client, lease, config, timing, notificationsSince),
  );
  for (const eventType of INITIAL_REQUEST_EVENT_TYPES) {
    map.set(eventType, initialHandler);
  }

  map.set(
    'P07_NOTIFICATION_RECONCILE',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleReconcilePhaseA(client, lease, config),
    ),
  );
  map.set(
    'P07_NOTIFICATION_RESERVE',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleReservePhaseA(client, lease, config, timing),
    ),
  );
  map.set(
    'P07_CLIENT_MESSAGE',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleClientMessagePhaseA(client, lease, config, timing),
    ),
  );
  map.set(
    'P07_INQUIRY_REPLY',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleInquiryReplyPhaseA(client, lease, config, timing),
    ),
  );
  map.set(
    'P07_NOTIFICATION_COPY',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleGroupCopyPhaseA(client, lease, config, timing),
    ),
  );
  map.set(
    'P07_MEMBERSHIP_REMOVED_NOTICE',
    makeNotificationHandler(store, config, timing, (client, lease) =>
      handleMembershipNoticePhaseA(client, lease, config, timing),
    ),
  );

  return map;
}
