/**
 * P07-05 · Notification worker wiring & public module exports
 * (docs/P07-05-CONTRACT.md §4.1–§4.3).
 */
import type { OutboxNotificationPort } from '../infrastructure/outbox/outbox-worker.js';
import { createNotificationHandlers } from './handler.js';
import { normalizeTimingConfig, type NotificationWorkerConfig } from './ports.js';
import { settleExhaustedNotifications } from './sweeper.js';

export { createNotificationHandlers } from './handler.js';
export * from './ports.js';
export * from './settings.js';
export * from './number-prompts.js';
export * from './sweeper.js';
export {
  checkPrimaryCommunicationRight,
  clientStatusOf,
  currentBindingMode,
  hasLiveOriginConsent,
  listMessengersWithCommunicationRight as listMessengerEndpointsWithCommunicationRight,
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
  type CrossChannelMode,
  type DeliveryKey,
  type GroupCopyRecipient,
  type GroupCopySelection,
  type MessengerEndpoint,
  type NotificationPurpose,
  type PrimaryCommunicationRightResult,
  type ReceiptStatusTransition,
  type RequestOriginAndVRoute,
  type ReserveCandidateResult,
  type SelectedEndpoint,
  type SettledBy,
} from './routing.js';

/**
 * Creates the `OutboxNotificationPort` wired into `OutboxWorker` in composition `T`.
 * Returns `undefined` when `config.notificationsSince === undefined` (§3.7, §4.2).
 */
export function createWorkerNotificationPort(config: NotificationWorkerConfig): OutboxNotificationPort | undefined {
  if (config.notificationsSince === undefined) {
    return undefined;
  }

  const timing = normalizeTimingConfig(config.timing);

  return {
    leaseMs: timing.leaseMs,
    bind(store) {
      return createNotificationHandlers(store, config);
    },
    async sweep(pool) {
      await settleExhaustedNotifications(pool, config);
    },
  };
}
