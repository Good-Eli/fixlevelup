/**
 * P07-05 · Notification worker ports, template contracts, and timing invariants
 * (docs/P07-05-CONTRACT.md §3.3, §4.2, §5.5; docs/P07-ADAPTER-CONTRACT.md §2).
 */
import type {
  AdapterCapabilities,
  ClientStatus,
  DeliveryQuery,
  DeliveryStatus,
  OutboundMessage,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import type { HistoryAuditPort } from '../history/access/audit.js';
import type { RevocationRuntimeGate } from '../history/revocation/reconciler.js';

/** Outbound channel adapter surface used by the notification worker and reconciler. */
export interface Adapter {
  send(route: SendRoute, message: OutboundMessage, signal?: AbortSignal): Promise<SendResult>;
  queryDelivery(route: SendRoute, query: DeliveryQuery): Promise<DeliveryStatus>;
  capabilities(): AdapterCapabilities;
}

/** Resolves the outbound adapter for a specific `channel_connections.id`. */
export interface AdapterRegistryPort {
  forConnection(connectionId: string): Adapter | undefined;
}

/** Permitted fields for group-copy notifications (never contains internal fields or unpermitted PII). */
export interface NotificationVisibleFields {
  readonly address?: string | null | undefined;
  readonly contacts?: string | null | undefined;
}

/** Discriminated template input by notification purpose (§4.2, §5.5). */
export type NotificationTemplateInput =
  | {
      readonly purpose: 'REQUEST_ACCEPTED';
      readonly publicNumber: string;
      readonly clientStatus: ClientStatus;
      readonly requestId: string;
      readonly requestVersion: number;
      readonly isGroupCopy: boolean;
      readonly visibleFields?: NotificationVisibleFields | undefined;
    }
  | {
      readonly purpose: 'STATUS_CHANGED';
      readonly publicNumber: string;
      readonly clientStatus: ClientStatus;
      readonly requestId: string;
      readonly requestVersion: number;
      readonly isGroupCopy: boolean;
    }
  | {
      readonly purpose: 'STAFF_MESSAGE';
      readonly publicNumber: string;
      readonly requestId: string;
      readonly messageId: string;
      readonly body: string;
      readonly isGroupCopy: boolean;
    }
  | {
      readonly purpose: 'INQUIRY_REPLY';
      readonly taskId: string;
      readonly replyId: string;
      readonly body: string;
    }
  | {
      readonly purpose: 'REMOVED_FROM_GROUP';
      readonly membershipId: string;
      readonly noticeId: string;
    };

/** Rendered safe payload ready for `OutboundMessage`. */
export interface RenderedNotificationTemplate {
  readonly templateCode: string;
  readonly templateVersion: number;
  readonly body: Uint8Array;
  readonly actionTokens: readonly string[];
}

/** Template rendering port invoked in phase A before setting `in_flight = true`. */
export interface NotificationTemplatePort {
  render(input: NotificationTemplateInput): RenderedNotificationTemplate;
}

const textEncoder = new TextEncoder();

function renderSyntheticText(input: NotificationTemplateInput): string {
  switch (input.purpose) {
    case 'REQUEST_ACCEPTED':
      return `Заявка ${input.publicNumber}: статус ${input.clientStatus}${input.isGroupCopy ? ' (копия)' : ''}`;
    case 'STATUS_CHANGED':
      return `Заявка ${input.publicNumber}: новый статус ${input.clientStatus}${input.isGroupCopy ? ' (копия)' : ''}`;
    case 'STAFF_MESSAGE':
      return `Сообщение по заявке ${input.publicNumber}${input.isGroupCopy ? ' (копия)' : ''}: ${input.body}`;
    case 'INQUIRY_REPLY':
      return `Ответ по обращению: ${input.body}`;
    case 'REMOVED_FROM_GROUP':
      return 'Вы исключены из группы истории заявок';
  }
}

/**
 * Deterministic synthetic UTF-8 template renderer (`templateVersion: 1`, `actionTokens: []`).
 * Never includes internal identifiers or unpermitted PII.
 */
export function createSyntheticTemplates(): NotificationTemplatePort {
  return {
    render(input: NotificationTemplateInput): RenderedNotificationTemplate {
      return {
        templateCode: input.purpose,
        templateVersion: 1,
        body: textEncoder.encode(renderSyntheticText(input)),
        actionTokens: [],
      };
    },
  };
}

/** Envelope decryptor for P07-05b staff messages and inquiry replies (§4.2). */
export interface EnvelopeDecryptorPort {
  decryptMessagePayload(row: {
    readonly id: string;
    readonly messageId: string;
    readonly expectedRequestId: string;
    readonly keyId: string;
    readonly wrappedDek: Buffer;
    readonly nonce: Buffer;
    readonly ciphertext: Buffer;
    readonly authTag: Buffer;
    readonly aadContext: string;
  }): string;
  decryptInquiryReply(row: {
    readonly id: string;
    readonly callbackRequestId: string;
    readonly staffId: string;
    readonly keyId: string;
    readonly wrappedDek: Buffer;
    readonly nonce: Buffer;
    readonly ciphertext: Buffer;
    readonly authTag: Buffer;
    readonly aadContext: string;
  }): string;
}

/** Timing parameters governing lease fencing, send timeout, and reconciliation delay (§4.2). */
export interface NotificationTimingConfig {
  readonly leaseMs: number;
  readonly sendGuardMarginMs: number;
  readonly sendTimeoutMs: number;
  readonly reconcileDelayMs: number;
}

export const DEFAULT_NOTIFICATION_TIMING: NotificationTimingConfig = Object.freeze({
  leaseMs: 30_000,
  sendGuardMarginMs: 5_000,
  sendTimeoutMs: 20_000,
  reconcileDelayMs: 60_000,
});

/**
 * Normalizes and validates notification timing invariants (§4.2):
 * - all values are safe integers
 * - `100 <= leaseMs <= 300_000`
 * - `sendGuardMarginMs >= 1`
 * - `sendTimeoutMs >= 1`
 * - `sendTimeoutMs <= leaseMs - sendGuardMarginMs`
 * - `reconcileDelayMs >= leaseMs + sendTimeoutMs`
 */
export function normalizeTimingConfig(input?: Partial<NotificationTimingConfig>): NotificationTimingConfig {
  const leaseMs = input?.leaseMs ?? DEFAULT_NOTIFICATION_TIMING.leaseMs;
  const sendGuardMarginMs = input?.sendGuardMarginMs ?? DEFAULT_NOTIFICATION_TIMING.sendGuardMarginMs;
  const sendTimeoutMs = input?.sendTimeoutMs ?? DEFAULT_NOTIFICATION_TIMING.sendTimeoutMs;
  const reconcileDelayMs = input?.reconcileDelayMs ?? DEFAULT_NOTIFICATION_TIMING.reconcileDelayMs;

  if (!Number.isSafeInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000) {
    throw new RangeError(`leaseMs must be an integer in [100, 300000] (got ${String(leaseMs)})`);
  }
  if (!Number.isSafeInteger(sendGuardMarginMs) || sendGuardMarginMs < 1) {
    throw new RangeError(`sendGuardMarginMs must be an integer >= 1 (got ${String(sendGuardMarginMs)})`);
  }
  if (!Number.isSafeInteger(sendTimeoutMs) || sendTimeoutMs < 1) {
    throw new RangeError(`sendTimeoutMs must be an integer >= 1 (got ${String(sendTimeoutMs)})`);
  }
  if (sendTimeoutMs > leaseMs - sendGuardMarginMs) {
    throw new RangeError(
      `sendTimeoutMs (${String(sendTimeoutMs)}) must be <= leaseMs - sendGuardMarginMs (${String(leaseMs - sendGuardMarginMs)})`,
    );
  }
  if (!Number.isSafeInteger(reconcileDelayMs) || reconcileDelayMs < leaseMs + sendTimeoutMs) {
    throw new RangeError(
      `reconcileDelayMs (${String(reconcileDelayMs)}) must be >= leaseMs + sendTimeoutMs (${String(leaseMs + sendTimeoutMs)})`,
    );
  }

  return { leaseMs, sendGuardMarginMs, sendTimeoutMs, reconcileDelayMs };
}

/** Configuration passed to `WorkerModule.register` in composition `T` (§4.2). */
export interface NotificationWorkerConfig {
  readonly adapters: AdapterRegistryPort;
  readonly templates: NotificationTemplatePort;
  readonly gate: RevocationRuntimeGate;
  readonly notificationsSince?: Date | string | undefined;
  readonly payloadDecryptor?: EnvelopeDecryptorPort | undefined;
  readonly timing?: Partial<NotificationTimingConfig> | undefined;
  readonly audit?: HistoryAuditPort | undefined;
}
