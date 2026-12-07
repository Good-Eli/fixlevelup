import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { AUTHORIZATION_SERVICE } from '../authz/authorization.resources.js';
import type { AuthorizationServiceApi } from '../authz/authorization.service.js';
import type { SessionProof } from '../authz/authorization.service.js';
import { problemHttpException } from '../runtime/problem.filter.js';
import type { StaffWebPushConfig } from './config.js';
import type { StaffNotificationDispatchPayload } from './payload.js';
import { STAFF_PUSH_CONFIG } from './ports.js';
import { consumeStaffNotificationThrottle } from './throttle.js';
import { normalizePushKeys, PushValidationError, validatePushEndpoint } from './vapid.js';

export const MAX_ACTIVE_PUSH_SUBSCRIPTIONS = 10;
const PUSH_TEST_WINDOW_SECONDS = 300;
const PUSH_TEST_LIMIT = 3;

export interface StaffPushConfigDto {
  readonly enabled: boolean;
  readonly vapidPublicKey: string | null;
}

export interface StaffPushSubscriptionDto {
  readonly id: string;
  readonly sessionId: string;
  readonly deviceLabel: string | null;
  readonly createdAt: string;
  readonly lastDeliveredAt: string | null;
  readonly isCurrentSession: boolean;
}

export interface RegisterPushSubscriptionInput {
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly deviceLabel?: string | null | undefined;
}

interface PushSubscriptionRow {
  readonly id: string;
  readonly session_id: string;
  readonly p256dh?: string;
  readonly auth_secret?: string;
  readonly device_label: string | null;
  readonly created_at: Date;
  readonly last_delivered_at: Date | null;
}

function toDto(row: PushSubscriptionRow, currentSessionId: string | undefined): StaffPushSubscriptionDto {
  return {
    id: row.id,
    sessionId: row.session_id,
    deviceLabel: row.device_label,
    createdAt: row.created_at.toISOString(),
    lastDeliveredAt: row.last_delivered_at ? row.last_delivered_at.toISOString() : null,
    isCurrentSession: currentSessionId !== undefined && row.session_id === currentSessionId,
  };
}

function normalizeDeviceLabel(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(raw) || Array.from(trimmed).length < 1 || Array.from(trimmed).length > 80) {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  return trimmed;
}

function isTestLoopbackEnabled(): boolean {
  return process.env['NODE_ENV'] === 'test' && process.env['STAFF_WEB_PUSH_TEST_LOOPBACK'] === '1';
}

@Injectable()
export class StaffPushService {
  constructor(
    @Inject(AUTHORIZATION_SERVICE) private readonly auth: AuthorizationServiceApi,
    @Optional() @Inject(STAFF_PUSH_CONFIG) private readonly config?: StaffWebPushConfig | undefined,
  ) {}

  getConfig(): StaffPushConfigDto {
    return {
      enabled: this.config !== undefined,
      vapidPublicKey: this.config?.vapidPublicKey ?? null,
    };
  }

  list(proof: SessionProof, ownerId: string, currentSessionId?: string): Promise<readonly StaffPushSubscriptionDto[]> {
    return this.auth.authorizeForRead(proof, 'staff.self.push.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const sessionId = (ctx.principal.kind === 'staff-web' ? ctx.principal.sessionId : undefined) ?? currentSessionId;
      const { rows } = await ctx.client.query<PushSubscriptionRow>(
        `SELECT sps.id, sps.session_id, sps.device_label, sps.created_at, sps.last_delivered_at
           FROM foundation.staff_push_subscriptions sps
           JOIN foundation.web_sessions ws ON ws.id = sps.session_id
          WHERE sps.staff_id = $1::uuid
            AND sps.state = 'ACTIVE'
            AND ws.revoked_at IS NULL
            AND ws.idle_expires_at > clock_timestamp()
            AND ws.absolute_expires_at > clock_timestamp()
          ORDER BY sps.created_at DESC, sps.id DESC`,
        [ctx.staffId],
      );
      return rows.map((row) => toDto(row, sessionId));
    });
  }

  register(
    proof: SessionProof,
    ownerId: string,
    input: RegisterPushSubscriptionInput,
    currentSessionId?: string,
    allowTestLoopback = isTestLoopbackEnabled(),
  ): Promise<{ readonly created: boolean; readonly subscription: StaffPushSubscriptionDto }> {
    let endpoint: string;
    let normalizedKeys: ReturnType<typeof normalizePushKeys>;
    try {
      endpoint = validatePushEndpoint(input.endpoint, allowTestLoopback);
      normalizedKeys = normalizePushKeys(input.keys);
    } catch (error) {
      if (error instanceof PushValidationError) {
        throw problemHttpException(400, 'INVALID_INPUT');
      }
      throw error;
    }
    const deviceLabel = normalizeDeviceLabel(input.deviceLabel);
    const endpointSha256 = createHash('sha256').update(endpoint, 'utf8').digest('hex');

    return this.auth.authorizeForWrite(proof, 'staff.self.push.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const sessionId = (ctx.principal.kind === 'staff-web' ? ctx.principal.sessionId : undefined) ?? currentSessionId;
      if (!sessionId) {
        throw new UnauthorizedException();
      }

      // Lock the staff row so concurrent registrations serialize the active count check.
      await ctx.client.query('SELECT id FROM foundation.staff WHERE id = $1::uuid FOR UPDATE', [ctx.staffId]);

      const { rows: [existing] } = await ctx.client.query<PushSubscriptionRow>(
        `SELECT id, session_id, p256dh, auth_secret, device_label, created_at, last_delivered_at
           FROM foundation.staff_push_subscriptions
          WHERE staff_id = $1::uuid
            AND endpoint_sha256 = $2::char(64)
            AND state = 'ACTIVE'
          FOR UPDATE`,
        [ctx.staffId, endpointSha256],
      );

      if (existing) {
        const sameBinding =
          existing.session_id === sessionId
          && existing.p256dh === normalizedKeys.p256dh
          && existing.auth_secret === normalizedKeys.auth;
        if (sameBinding) {
          return {
            created: false,
            subscription: toDto(existing, sessionId),
          };
        }

        await ctx.client.query(
          `UPDATE foundation.staff_push_subscriptions
              SET state = 'REVOKED',
                  revoked_at = clock_timestamp(),
                  revoked_reason = 'REPLACED'
            WHERE id = $1::uuid`,
          [existing.id],
        );
      }

      const { rows: [countRow] } = await ctx.client.query<{ cnt: number }>(
        `SELECT count(*)::integer AS cnt
           FROM foundation.staff_push_subscriptions
          WHERE staff_id = $1::uuid
            AND state = 'ACTIVE'`,
        [ctx.staffId],
      );
      if ((countRow?.cnt ?? 0) >= MAX_ACTIVE_PUSH_SUBSCRIPTIONS) {
        throw problemHttpException(409, 'PUSH_SUBSCRIPTION_LIMIT');
      }

      const newId = randomUUID();
      const { rows: [inserted] } = await ctx.client.query<PushSubscriptionRow>(
        `INSERT INTO foundation.staff_push_subscriptions
           (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label, state, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::char(64), $6::text, $7::text, $8::varchar, 'ACTIVE', clock_timestamp())
         RETURNING id, session_id, device_label, created_at, last_delivered_at`,
        [newId, ctx.staffId, sessionId, endpoint, endpointSha256, normalizedKeys.p256dh, normalizedKeys.auth, deviceLabel],
      );
      if (!inserted) {
        throw new NotFoundException();
      }
      return { created: true, subscription: toDto(inserted, sessionId) };
    });
  }

  revoke(proof: SessionProof, ownerId: string, subscriptionId: string): Promise<void> {
    return this.auth.authorizeForWrite(proof, 'staff.self.push.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const { rowCount } = await ctx.client.query(
        `UPDATE foundation.staff_push_subscriptions
            SET state = 'REVOKED',
                revoked_at = clock_timestamp(),
                revoked_reason = 'USER_UNSUBSCRIBED'
          WHERE id = $1::uuid
            AND staff_id = $2::uuid
            AND state = 'ACTIVE'`,
        [subscriptionId, ctx.staffId],
      );
      if (rowCount !== 1) {
        throw new NotFoundException();
      }
    });
  }

  enqueueTest(proof: SessionProof, ownerId: string, subscriptionId: string): Promise<{ readonly queued: true; readonly eventId: string }> {
    return this.auth.authorizeForWrite(proof, 'staff.self.push.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const { rows: [active] } = await ctx.client.query<{ id: string }>(
        `SELECT id
           FROM foundation.staff_push_subscriptions
          WHERE id = $1::uuid
            AND staff_id = $2::uuid
            AND state = 'ACTIVE'`,
        [subscriptionId, ctx.staffId],
      );
      if (!active) {
        throw new NotFoundException();
      }

      await consumeStaffNotificationThrottle(ctx.client, {
        bucketType: 'PUSH_TEST',
        staffId: ctx.staffId,
        scopeKey: subscriptionId,
        windowSeconds: PUSH_TEST_WINDOW_SECONDS,
        limit: PUSH_TEST_LIMIT,
      });

      const eventId = randomUUID();
      const payload: StaffNotificationDispatchPayload = {
        recipientStaffId: ctx.staffId,
        eventType: 'SYSTEM_TEST',
        entityRef: 'test',
        targetPath: '/staff/profile/notifications',
        mirrorToMessenger: false,
      };
      await ctx.client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, 'STAFF_NOTIFICATION_DISPATCH', $3::jsonb)`,
        [randomUUID(), eventId, JSON.stringify(payload)],
      );
      return { queued: true, eventId };
    });
  }
}
