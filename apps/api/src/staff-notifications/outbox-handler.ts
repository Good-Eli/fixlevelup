import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { OUTBOX_MAX_ATTEMPTS } from '../infrastructure/outbox/outbox-store.js';
import type { OutboxLease, OutboxStore } from '../infrastructure/outbox/outbox-store.js';
import type { OutboxHandler, OutboxNotificationPort } from '../infrastructure/outbox/outbox-worker.js';
import type { StaffWebPushConfig } from './config.js';
import { assertZeroPiiPushPayload, StaffPushPolicyError } from './payload.js';
import type { StaffNotificationDispatchPayload, StaffPushPayloadV1 } from './payload.js';
import type { StaffAlertProvider, StaffMirrorSenderPort } from './ports.js';
import { canReceivePreliminaryQueueNotification } from './preliminary-queue.js';
import { PushValidationError, sendWebPush } from './vapid.js';
import type { SendWebPushParams, SendWebPushResult } from './vapid.js';

export const STAFF_NOTIFICATION_DISPATCH_EVENT = 'STAFF_NOTIFICATION_DISPATCH';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface PushTargetRow {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth_secret: string;
}

interface MirrorTargetRow {
  readonly id: string;
  readonly provider: StaffAlertProvider;
  readonly connection_id: string;
  readonly external_subject: string;
}

interface PushSendAttempt {
  readonly targetId: string;
  readonly result: SendWebPushResult;
}

export interface StaffNotificationHandlerOptions {
  readonly pushConfig?: StaffWebPushConfig | undefined;
  readonly mirrorSender?: StaffMirrorSenderPort | undefined;
  readonly pushSender?: ((params: SendWebPushParams) => Promise<SendWebPushResult>) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly allowTestLoopback?: boolean | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface StaffNotificationPortOptions extends StaffNotificationHandlerOptions {
  readonly leaseMs?: number | undefined;
}

function parseDispatchPayload(raw: unknown): StaffNotificationDispatchPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  const obj = raw as Record<string, unknown>;
  const recipientStaffId = obj['recipientStaffId'];
  const mirrorToMessenger = obj['mirrorToMessenger'];
  if (
    typeof recipientStaffId !== 'string'
    || !UUID_RE.test(recipientStaffId)
    || typeof mirrorToMessenger !== 'boolean'
  ) {
    throw new StaffPushPolicyError('PUSH_PAYLOAD_POLICY_VIOLATION');
  }
  return {
    recipientStaffId: recipientStaffId.toLowerCase(),
    eventType: obj['eventType'] as StaffNotificationDispatchPayload['eventType'],
    entityRef: obj['entityRef'] as string,
    targetPath: obj['targetPath'] as string,
    mirrorToMessenger,
  };
}

async function recordDelivery(
  client: PoolClient,
  params: {
    readonly eventId: string;
    readonly staffId: string;
    readonly transport: 'WEB_PUSH' | 'MAX_MIRROR' | 'VK_MIRROR';
    readonly targetId: string;
    readonly eventType: string;
    readonly status: 'SENT' | 'RETRYABLE_FAIL' | 'PERMANENT_FAIL' | 'SKIPPED_INACTIVE';
    readonly httpStatus: number | null;
    readonly errorCode: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO foundation.staff_notification_deliveries
       (id, event_id, staff_id, transport, target_id, event_type, status, http_status, error_code, created_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::varchar, $5::uuid, $6::varchar, $7::varchar, $8::integer, $9::varchar, clock_timestamp())
     ON CONFLICT (event_id, transport, target_id) DO NOTHING`,
    [
      randomUUID(),
      params.eventId,
      params.staffId,
      params.transport,
      params.targetId,
      params.eventType,
      params.status,
      params.httpStatus,
      params.errorCode,
    ],
  );
}

export class StaffNotificationHandler {
  private readonly pushSender: (params: SendWebPushParams) => Promise<SendWebPushResult>;
  private readonly now: () => Date;

  constructor(
    private readonly store: OutboxStore,
    private readonly options: StaffNotificationHandlerOptions = {},
  ) {
    this.pushSender = options.pushSender ?? sendWebPush;
    this.now = options.now ?? (() => new Date());
  }

  async handle(lease: OutboxLease, signal: AbortSignal): Promise<'SETTLED'> {
    const dispatch = parseDispatchPayload(lease.payload);
    const pushPayload: StaffPushPayloadV1 = {
      schemaVersion: 1,
      eventType: dispatch.eventType,
      entityRef: dispatch.entityRef,
      targetPath: dispatch.targetPath,
      issuedAt: this.now().toISOString(),
    };
    assertZeroPiiPushPayload(pushPayload);

    const phaseA = await this.store.withLease<{
      readonly pushTargets: readonly PushTargetRow[];
      readonly mirrorTargets: readonly MirrorTargetRow[];
    } | null>(lease, async (client) => {
      const { rows: [staff] } = await client.query<{ employment_state: string }>(
        `SELECT employment_state
           FROM foundation.staff
          WHERE id = $1::uuid`,
        [dispatch.recipientStaffId],
      );
      if (!staff || staff.employment_state !== 'ACTIVE') {
        return { finish: 'COMPLETE', value: null };
      }
      if (dispatch.eventType === 'PRELIMINARY_CALL_QUEUE'
          && (!UUID_RE.test(dispatch.entityRef)
            || !await canReceivePreliminaryQueueNotification(client, dispatch.entityRef, dispatch.recipientStaffId))) {
        return { finish: 'COMPLETE', value: null };
      }

      const pushTargets = this.options.pushConfig
        ? (
            await client.query<PushTargetRow>(
              `SELECT sps.id, sps.endpoint, sps.p256dh, sps.auth_secret
                 FROM foundation.staff_push_subscriptions sps
                 JOIN foundation.web_sessions ws ON ws.id = sps.session_id
                 JOIN foundation.staff s ON s.id = sps.staff_id
                WHERE sps.staff_id = $1::uuid
                  AND sps.state = 'ACTIVE'
                  AND s.employment_state = 'ACTIVE'
                  AND ws.revoked_at IS NULL
                  AND ws.auth_version = s.auth_version
                  AND ws.idle_expires_at > clock_timestamp()
                  AND ws.absolute_expires_at > clock_timestamp()
                  AND NOT EXISTS (
                    SELECT 1
                      FROM foundation.staff_notification_deliveries d
                     WHERE d.event_id = $2::uuid
                       AND d.transport = 'WEB_PUSH'
                       AND d.target_id = sps.id
                  )`,
              [dispatch.recipientStaffId, lease.eventId],
            )
          ).rows
        : [];

      const mirrorTargets = dispatch.mirrorToMessenger && this.options.mirrorSender
        ? (
            await client.query<MirrorTargetRow>(
              `SELECT l.id, l.provider, l.connection_id, l.external_subject
                 FROM foundation.staff_channel_alert_links l
                WHERE l.staff_id = $1::uuid
                  AND l.state = 'ACTIVE'
                  AND l.enabled = true
                  AND NOT EXISTS (
                    SELECT 1
                      FROM foundation.staff_notification_deliveries d
                     WHERE d.event_id = $2::uuid
                       AND d.transport = CASE WHEN l.provider = 'MAX' THEN 'MAX_MIRROR' ELSE 'VK_MIRROR' END
                       AND d.target_id = l.id
                  )`,
              [dispatch.recipientStaffId, lease.eventId],
            )
          ).rows
        : [];

      if (pushTargets.length === 0 && mirrorTargets.length === 0) {
        return { finish: 'COMPLETE', value: null };
      }
      return { finish: 'KEEP', value: { pushTargets, mirrorTargets } };
    });

    if (!phaseA.owned || !phaseA.value) {
      return 'SETTLED';
    }

    const config = this.options.pushConfig;
    // At most ten active subscriptions per staff member. A serial send can
    // exceed the outbox lease before any delivery receipts are recorded.
    const pushAttempts = config ? await Promise.all(phaseA.value.pushTargets.map(
      (target) => this.attemptPush(target, pushPayload, config, signal),
    )) : [];

    const phaseC = await this.store.withLease<boolean>(lease, async (client) => {
      let hasRetryable = false;
      const isFinalAttempt = lease.attemptCount >= OUTBOX_MAX_ATTEMPTS;

      for (const attempt of pushAttempts) {
        const res = attempt.result;
        if (res.outcome === 'SENT') {
          await recordDelivery(client, {
            eventId: lease.eventId,
            staffId: dispatch.recipientStaffId,
            transport: 'WEB_PUSH',
            targetId: attempt.targetId,
            eventType: pushPayload.eventType,
            status: 'SENT',
            httpStatus: res.httpStatus,
            errorCode: null,
          });
          await client.query(
            `UPDATE foundation.staff_push_subscriptions
                SET last_delivered_at = clock_timestamp()
              WHERE id = $1::uuid AND state = 'ACTIVE'`,
            [attempt.targetId],
          );
        } else if (res.outcome === 'PERMANENT_FAIL') {
          await recordDelivery(client, {
            eventId: lease.eventId,
            staffId: dispatch.recipientStaffId,
            transport: 'WEB_PUSH',
            targetId: attempt.targetId,
            eventType: pushPayload.eventType,
            status: 'PERMANENT_FAIL',
            httpStatus: res.httpStatus,
            errorCode: res.errorCode,
          });
          if (res.httpStatus === 404 || res.httpStatus === 410) {
            await client.query(
              `UPDATE foundation.staff_push_subscriptions
                  SET state = 'REVOKED',
                      revoked_at = clock_timestamp(),
                      revoked_reason = 'ENDPOINT_GONE'
                WHERE id = $1::uuid AND state = 'ACTIVE'`,
              [attempt.targetId],
            );
          }
        } else {
          hasRetryable = true;
          if (isFinalAttempt) {
            await recordDelivery(client, {
              eventId: lease.eventId,
              staffId: dispatch.recipientStaffId,
              transport: 'WEB_PUSH',
              targetId: attempt.targetId,
              eventType: pushPayload.eventType,
              status: 'RETRYABLE_FAIL',
              httpStatus: res.httpStatus,
              errorCode: res.errorCode,
            });
          }
        }
      }

      if (this.options.mirrorSender) {
        for (const mirror of phaseA.value?.mirrorTargets ?? []) {
          const transport = mirror.provider === 'MAX' ? 'MAX_MIRROR' : 'VK_MIRROR';
          await client.query('SAVEPOINT staff_mirror');
          try {
            const mirrorRes = await this.options.mirrorSender.sendMirror(client, {
              provider: mirror.provider,
              connectionId: mirror.connection_id,
              externalSubject: mirror.external_subject,
              payload: pushPayload,
            });
            if (mirrorRes.status === 'RETRYABLE_FAIL') {
              hasRetryable = true;
              if (isFinalAttempt) {
                await recordDelivery(client, {
                  eventId: lease.eventId,
                  staffId: dispatch.recipientStaffId,
                  transport,
                  targetId: mirror.id,
                  eventType: pushPayload.eventType,
                  status: 'RETRYABLE_FAIL',
                  httpStatus: mirrorRes.httpStatus ?? null,
                  errorCode: mirrorRes.errorCode ?? 'MIRROR_RETRYABLE_FAIL',
                });
              }
            } else {
              await recordDelivery(client, {
                eventId: lease.eventId,
                staffId: dispatch.recipientStaffId,
                transport,
                targetId: mirror.id,
                eventType: pushPayload.eventType,
                status: mirrorRes.status,
                httpStatus: mirrorRes.httpStatus ?? null,
                errorCode: mirrorRes.errorCode ?? null,
              });
              if (mirrorRes.disableLink) {
                await client.query(
                  `UPDATE foundation.staff_channel_alert_links
                      SET enabled = false
                    WHERE id = $1::uuid AND state = 'ACTIVE'`,
                  [mirror.id],
                );
              }
            }
            await client.query('RELEASE SAVEPOINT staff_mirror');
          } catch {
            // Mirror delivery failure must never roll back or block Web Push deliveries.
            await client.query('ROLLBACK TO SAVEPOINT staff_mirror');
            await client.query('RELEASE SAVEPOINT staff_mirror');
          }
        }
      }

      return { finish: hasRetryable ? 'KEEP' : 'COMPLETE', value: hasRetryable };
    });

    if (phaseC.owned && phaseC.value === true) {
      throw new Error('STAFF_NOTIFICATION_RETRYABLE');
    }
    return 'SETTLED';
  }

  private async attemptPush(
    target: PushTargetRow,
    payload: StaffPushPayloadV1,
    config: StaffWebPushConfig,
    signal: AbortSignal,
  ): Promise<PushSendAttempt> {
    let result: SendWebPushResult;
    try {
      result = signal.aborted
        ? { outcome: 'RETRYABLE_FAIL', httpStatus: null, errorCode: 'ABORTED' }
        : await this.pushSender({
            endpoint: target.endpoint,
            p256dh: target.p256dh,
            authSecret: target.auth_secret,
            payload,
            config,
            fetchImpl: this.options.fetchImpl,
            allowTestLoopback: this.options.allowTestLoopback,
            signal,
          });
    } catch (error) {
      result = error instanceof PushValidationError
        ? { outcome: 'PERMANENT_FAIL', httpStatus: null, errorCode: 'PUSH_SUBSCRIPTION_INVALID' }
        : { outcome: 'RETRYABLE_FAIL', httpStatus: null, errorCode: 'PUSH_SEND_FAILED' };
    }
    return { targetId: target.id, result };
  }
}

/** Creates an R-safe `OutboxNotificationPort` binding `STAFF_NOTIFICATION_DISPATCH`. */
export function createStaffNotificationPort(options: StaffNotificationPortOptions = {}): OutboxNotificationPort {
  return {
    leaseMs: options.leaseMs ?? 30_000,
    bind(store: OutboxStore): ReadonlyMap<string, OutboxHandler> {
      const handler = new StaffNotificationHandler(store, options);
      return new Map<string, OutboxHandler>([
        [STAFF_NOTIFICATION_DISPATCH_EVENT, (lease, signal) => handler.handle(lease, signal)],
      ]);
    },
    sweep(): Promise<void> {
      return Promise.resolve();
    },
  };
}
