/**
 * P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`) · the deferred-notification wakeup seam.
 *
 * `SetChannelMaintenance(OFF)` accelerates the deliveries that maintenance had paused. The
 * implementation moved here — into the R-safe `common/` layer — so the administrative contour
 * (`src/channels/admin/connection-commands.ts`) closes the behaviour behind the optional
 * `DeferredNotificationWakeupPort` instead of importing `src/notifications/handler.ts`, which
 * is release-prohibited in composition R. `src/notifications/handler.ts` re-exports these
 * symbols, so the notification worker and composition T keep their existing entry points.
 */
import type { PoolClient } from 'pg';

/** P07-06 §4.4 п.2: the 8 delivery event types `SetChannelMaintenance(OFF)` may accelerate. */
export const INITIAL_REQUEST_EVENT_TYPES = [
  'REQUEST_EFFECT_RECORDED',
  'REQUEST_READY_FOR_ASSIGNMENT',
  'REQUEST_CALLBACK_INTENT',
] as const;

/**
 * P07-06 §4.4 п.2: the 8 delivery event types `SetChannelMaintenance(OFF)` may accelerate.
 * `P07_NOTIFICATION_RECONCILE` is deliberately absent: its `next_attempt_at` stores the
 * double-send barrier `reconcileDelayMs >= leaseMs + sendTimeoutMs` (P07-05 §4.4).
 */
export const MAINTENANCE_RESUMABLE_EVENT_TYPES: readonly string[] = Object.freeze([
  ...INITIAL_REQUEST_EVENT_TYPES,
  'P07_NOTIFICATION_RESERVE',
  'P07_CLIENT_MESSAGE',
  'P07_INQUIRY_REPLY',
  'P07_NOTIFICATION_COPY',
  'P07_MEMBERSHIP_REMOVED_NOTICE',
]);

/**
 * The optional port the administrative contour depends on instead of the notification
 * handler module. Composition T injects the real implementation; a caller that omits the
 * port keeps the default SQL below, so existing admin tests stay green.
 */
export interface DeferredNotificationWakeupPort {
  accelerateDeferredNotifications(client: PoolClient): Promise<number>;
}

/**
 * P07-06 §4.4 п.2: lock-free acceleration of deferred deliveries after `maintenance` OFF.
 * Only rows without a lease are touched (`FOR UPDATE SKIP LOCKED`), so the caller — holding
 * `(2) EXCLUSIVE` — never waits on `withLease` (`outbox_events FOR UPDATE → (2) SHARED`).
 * The worker re-checks freshness, rights and `maintenance = false` on the next attempt.
 */
export async function accelerateDeferredNotifications(client: PoolClient): Promise<number> {
  const result = await client.query(
    `WITH deferred AS (
       SELECT id FROM foundation.outbox_events
        WHERE status = 'PENDING' AND lease_owner IS NULL AND next_attempt_at > clock_timestamp()
          AND event_type = ANY($1::text[])
        FOR UPDATE SKIP LOCKED)
     UPDATE foundation.outbox_events e SET next_attempt_at = clock_timestamp()
       FROM deferred d WHERE e.id = d.id`,
    [[...MAINTENANCE_RESUMABLE_EVENT_TYPES]],
  );
  return result.rowCount ?? 0;
}

/** The default implementation used when composition T does not inject its own port. */
export const DEFAULT_DEFERRED_NOTIFICATION_WAKEUP: DeferredNotificationWakeupPort = Object.freeze({
  accelerateDeferredNotifications,
});
