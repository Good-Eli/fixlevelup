/**
 * P07-VK · реализация исходящего `OutboundChannelAdapter` (`Adapter`) и
 * входящего `InboundChannelAdapter`, `computeVkRandomId`, `createVkAdapterCapabilities`
 * и `VK_D105_ADAPTER_CAPABILITIES`
 * (docs/P07-VK-CONTRACT.md §7.1–§7.3; D105, D107).
 */
import { createHmac } from 'node:crypto';
import type {
  AdapterCapabilities,
  ChannelProofMethod,
  DeliveryStatus,
  OutboundMessage,
  P07ChannelProof,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import type { Pool } from 'pg';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import { normalizeMicroToast } from '../shared/living-card-runner.js';
import type {
  ConnectionSecretMaterial,
  DownloadedAttachment,
  InboundChannelAdapter,
  InboundRequest,
  OutboundChannelAdapter,
  VerifiedEvent,
} from '../shared/ports.js';
import { VkApiError, VkBotApiClient } from './vk.client.js';
import { VkCodecError, decodeVkCallbackEnvelope, isValidVkEventId, verifyVkWebhookSecret } from './vk.codec.js';
import { formatVkOutboundBody } from './vk.format.js';
import { vkDedupeKey } from './vk.inbox.js';
import { recordVkSendBlocked } from './vk.permissions.js';
import {
  VK_API_VERSION,
  VK_MAX_MESSAGE_TEXT_LENGTH,
  VK_OUTBOUND_TIMEOUT_MS,
  VK_PROVIDER,
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  type VkConnectionConfig,
} from './vk.types.js';

export function createVkAdapterCapabilities(
  config: Pick<VkConnectionConfig, 'vkContactProofEnabled'>,
): AdapterCapabilities {
  const proofEnabled = config.vkContactProofEnabled === true;
  return Object.freeze({
    provider: 'VK',
    contactProof: Object.freeze({
      available: proofEnabled,
      methods: Object.freeze(
        (proofEnabled ? ['VK_MINIAPP_CONTACT'] : []) as readonly ChannelProofMethod[],
      ),
      requiresPrivateChat: true,
      requiresUserAction: true,
      requiresSignedLaunchParams: true,
    }),
    dedupe: Object.freeze({
      key: Object.freeze(['connectionId', 'event_id']),
      monotonic: false as const,
      scope: 'CONNECTION' as const,
    }),
    answer: Object.freeze({
      supported: true,
      tokenTtlSeconds: 60,
    }),
    send: Object.freeze({
      maxBytes: VK_MAX_MESSAGE_TEXT_LENGTH,
      idempotency: 'PLATFORM_ID' as const,
    }),
    deliveryStatusQuery: false,
    reconciliationKeySupport: false,
    rateLimitHints: true,
  });
}

export const VK_D105_ADAPTER_CAPABILITIES: AdapterCapabilities = createVkAdapterCapabilities({
  vkContactProofEnabled: false,
});

/**
 * Детерминированный ненулевой знаковый 32-битный `random_id` для `messages.send`
 * (возвращает `1`, если сырой `int32` равен `0`).
 */
export function computeVkRandomId(connectionId: string, idempotencyRef: string): number {
  const digest = createHmac('sha256', connectionId).update(idempotencyRef, 'utf8').digest();
  const raw = digest.readInt32BE(0);
  return raw === 0 ? 1 : raw;
}

export interface VkChannelAdapterDeps {
  readonly config: VkConnectionConfig;
  readonly client: VkBotApiClient;
  readonly pool?: Pick<Pool, 'connect'> | undefined;
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
}

function materialToConfig(material: ConnectionSecretMaterial, base?: VkConnectionConfig): VkConnectionConfig {
  return {
    connectionId: material.connectionId.toLowerCase(),
    environment: material.environment,
    groupId: material.groupId ?? base?.groupId,
    activeWebhookSecrets: material.activeWebhookSecrets,
    confirmationToken: material.confirmationToken ?? base?.confirmationToken ?? '',
    apiVersion: VK_API_VERSION,
    accessToken: material.accessToken ?? base?.accessToken ?? '',
    webPublicOrigin: base?.webPublicOrigin ?? 'https://fixlevelup.ru',
    miniappOrigin: base?.miniappOrigin ?? 'https://app.fixlevelup.ru',
    expectedAppId: base?.expectedAppId,
    appSecret: material.appSecret ?? base?.appSecret,
    vkContactProofEnabled: base?.vkContactProofEnabled ?? false,
    vkPhoneVerifiedField: base?.vkPhoneVerifiedField,
  };
}

const DECIMAL_USER_PEER_RE = /^[1-9][0-9]*$/u;
const MAX_CALLBACK_CONTEXTS = 1024;

function parseVkActionTokenParts(
  actionToken: string,
): { readonly eventId: string; readonly userId: string; readonly peerId: string } | null {
  const lastColon = actionToken.lastIndexOf(':');
  if (lastColon <= 0) {
    return null;
  }
  const secondLastColon = actionToken.lastIndexOf(':', lastColon - 1);
  if (secondLastColon <= 0) {
    return null;
  }
  const eventId = actionToken.slice(0, secondLastColon);
  const userId = actionToken.slice(secondLastColon + 1, lastColon);
  const peerId = actionToken.slice(lastColon + 1);
  if (!isValidVkEventId(eventId) || !DECIMAL_USER_PEER_RE.test(userId) || !DECIMAL_USER_PEER_RE.test(peerId)) {
    return null;
  }
  return { eventId, userId, peerId };
}

export class VkChannelAdapter implements OutboundChannelAdapter, InboundChannelAdapter {
  private readonly config: VkConnectionConfig;
  private readonly client: VkBotApiClient;
  private readonly pool?: Pick<Pool, 'connect'> | undefined;
  private readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  private readonly callbackContexts = new Map<string, { readonly userId: string; readonly peerId: string }>();

  constructor(deps: VkChannelAdapterDeps) {
    this.config = deps.config;
    this.client = deps.client;
    this.pool = deps.pool;
    this.logger = deps.logger;
  }

  capabilities(): AdapterCapabilities {
    return createVkAdapterCapabilities(this.config);
  }

  /**
   * Исходящая доставка уведомлений P07-05 через `messages.send` (`peer_ids: [String(peerId)]`).
   * Повторную проверку `maintenance` НЕ выполняет — этим управляет Phase A `notifications/handler.ts`.
   */
  async send(route: SendRoute, message: OutboundMessage, signal?: AbortSignal): Promise<SendResult> {
    if (
      route.provider !== VK_PROVIDER
      || route.connectionId.toLowerCase() !== this.config.connectionId.toLowerCase()
    ) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }
    if (this.config.accessToken.length < 1 || !/^[1-9][0-9]*$/u.test(route.address)) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }

    let formatted: { readonly message: string; readonly formatData?: string | undefined } | null;
    try {
      formatted = formatVkOutboundBody(message.body);
    } catch {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }
    if (formatted === null || formatted.message.length < 1) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }

    const randomId = computeVkRandomId(this.config.connectionId, route.idempotencyRef);
    const defaultTimeout = AbortSignal.timeout(VK_OUTBOUND_TIMEOUT_MS);
    const effectiveSignal = signal === undefined ? defaultTimeout : AbortSignal.any([defaultTimeout, signal]);

    try {
      const sent = await this.client.messagesSend({
        accessToken: this.config.accessToken,
        peerId: route.address,
        randomId,
        message: formatted.message,
        formatData: formatted.formatData,
        signal: effectiveSignal,
      });
      return {
        outcome: 'SENT',
        externalMessageId: String(sent.message_id),
        retryAfterMs: null,
        failureKind: null,
      };
    } catch (error) {
      if (error instanceof VkApiError) {
        if (error.code === 'BLOCKED') {
          this.logger?.event('channel_outbound_blocked');
          if (this.pool !== undefined) {
            await recordVkSendBlocked(this.pool, {
              connectionId: this.config.connectionId.toLowerCase(),
              endpointId: route.endpointId,
              subject: route.address,
            });
          }
          return {
            outcome: 'FAILED',
            externalMessageId: null,
            retryAfterMs: null,
            failureKind: 'BLOCKED',
          };
        }
        if (error.code === 'UNKNOWN_OUTCOME') {
          return {
            outcome: 'UNKNOWN',
            externalMessageId: null,
            retryAfterMs: null,
            failureKind: 'UNKNOWN_OUTCOME',
          };
        }
        return {
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: error.retryAfterMs,
          failureKind: error.toSendFailureKind(),
        };
      }
      return {
        outcome: 'UNKNOWN',
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'UNKNOWN_OUTCOME',
      };
    }
  }

  queryDelivery(): Promise<DeliveryStatus> {
    return Promise.resolve('UNKNOWN');
  }

  verifyWebhook(raw: InboundRequest, material: ConnectionSecretMaterial): Promise<void> {
    if (raw.connectionId.toLowerCase() !== material.connectionId.toLowerCase()) {
      return Promise.reject(new VkCodecError('CONNECTION_UNKNOWN'));
    }
    if (raw.body.byteLength > VK_WEBHOOK_BODY_LIMIT_BYTES) {
      return Promise.reject(new VkCodecError('PAYLOAD_TOO_LARGE'));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.body));
    } catch {
      return Promise.reject(new VkCodecError('SCHEMA_UNSUPPORTED'));
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Promise.reject(new VkCodecError('SCHEMA_UNSUPPORTED'));
    }
    const secret = (parsed as Record<string, unknown>)['secret'];
    if (!verifyVkWebhookSecret(secret, material.activeWebhookSecrets)) {
      return Promise.reject(new VkCodecError('SIGNATURE_INVALID'));
    }
    return Promise.resolve();
  }

  parseEnvelope(
    raw: InboundRequest,
    material: ConnectionSecretMaterial,
    receivedAt: string,
  ): Promise<VerifiedEvent> {
    const decoded = decodeVkCallbackEnvelope(raw, materialToConfig(material, this.config), receivedAt);
    if (decoded.kind === 'CONFIRMATION') {
      return Promise.resolve({
        provider: VK_PROVIDER,
        connectionId: material.connectionId.toLowerCase(),
        environment: material.environment,
        subject: 'system',
        chatAddress: `group:${decoded.groupId}`,
        externalEventId: 'confirmation',
        kind: 'HANDSHAKE',
        receivedAt,
        payloadSha256: decoded.payloadSha256,
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      });
    }
    if (
      decoded.event.kind === 'CALLBACK'
      && decoded.event.actionToken !== null
      && DECIMAL_USER_PEER_RE.test(decoded.event.subject)
      && DECIMAL_USER_PEER_RE.test(decoded.event.chatAddress)
    ) {
      this.callbackContexts.set(decoded.event.actionToken, {
        userId: decoded.event.subject,
        peerId: decoded.event.chatAddress,
      });
      if (this.callbackContexts.size > MAX_CALLBACK_CONTEXTS) {
        const oldest = this.callbackContexts.keys().next().value;
        if (oldest !== undefined) {
          this.callbackContexts.delete(oldest);
        }
      }
    }
    return Promise.resolve(decoded.event);
  }

  extractProof(): P07ChannelProof | null {
    // Срез 1 (D105): proof-метод VK_MINIAPP_CONTACT заблокирован до закрытия Q22.
    return null;
  }

  dedupeKey(event: VerifiedEvent): string {
    return vkDedupeKey(event.externalEventId);
  }

  downloadAttachment(): Promise<DownloadedAttachment> {
    return Promise.reject(new VkApiError('PERMANENT', null, null, null, 'ATTACHMENTS_DISABLED_D105'));
  }

  async answerCallback(
    material: ConnectionSecretMaterial,
    actionToken: string,
    toast?: { readonly text: string; readonly showAlert?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    const accessToken = material.accessToken ?? this.config.accessToken;
    if (accessToken.length < 1) {
      throw new VkApiError('PERMANENT', null, null, null, 'MISSING_ACCESS_TOKEN');
    }
    const remembered = this.callbackContexts.get(actionToken);
    const resolved = remembered !== undefined
      ? { eventId: actionToken, userId: remembered.userId, peerId: remembered.peerId }
      : parseVkActionTokenParts(actionToken);
    if (resolved === null) {
      throw new VkApiError('PERMANENT', null, null, null, 'VK_ANSWER_REQUIRES_EVENT_USER_PEER');
    }
    const normalizedToast = normalizeMicroToast(toast?.text ?? 'Готово');
    await this.client.messagesSendMessageEventAnswer({
      accessToken,
      eventId: resolved.eventId,
      userId: resolved.userId,
      peerId: resolved.peerId,
      eventData: { type: 'show_snackbar', text: normalizedToast.length > 0 ? normalizedToast : 'Готово' },
      signal,
    });
  }
}
