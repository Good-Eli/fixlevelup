import { randomUUID } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { OutboundMessage, SendRoute } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import { MaxChannelAdapter } from '../../channels/max/max.adapter.js';
import {
  SECRET_REF_PATTERN,
  resolveConnectionSecretMaterialSync,
} from '../../channels/live/secret-provider.js';
import { MaxBotApiClient } from '../../channels/max/max.client.js';
import type { MaxFetchLike } from '../../channels/max/max.client.js';
import { MAX_PROVIDER } from '../../channels/max/max.types.js';
import type { MaxAdapterConfig } from '../../channels/max/max.types.js';
import { consumeStaffAlertLinkCode } from '../alert-channels.service.js';
import { assertZeroPiiPushPayload } from '../payload.js';
import type { StaffNotificationEventType, StaffPushPayloadV1 } from '../payload.js';
import { ALERT_CHANNEL_BINDING_PORT } from '../ports.js';
import type { AlertChannelBindingPort, StaffAlertProvider, StaffMirrorSenderPort, StaffMirrorSendResult } from '../ports.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const LINK_CODE_RE = /^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const BOT_USERNAME_RE = /^[A-Za-z0-9_.-]{3,64}$/;

export interface MaxAlertBridgeConnectionSpec {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly accessToken: string;
  readonly botUsername?: string | undefined;
  readonly config?: Partial<MaxAdapterConfig> | undefined;
}

export interface MaxMirrorSenderOptions {
  readonly apiClient?: MaxBotApiClient | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: MaxFetchLike | undefined;
}

const EVENT_TITLES_RU: Readonly<Record<StaffNotificationEventType, (ref: string) => string>> = {
  NEW_ASSIGNMENT: (ref) => `Новое назначение: ${ref}`,
  ASSIGNMENT_REASSIGNED: (ref) => `Переназначение заявки: ${ref}`,
  VISIT_CONFIRMED: (ref) => `Визит подтверждён: ${ref}`,
  QUOTE_DECISION: (ref) => `Решение по смете: ${ref}`,
  PRELIMINARY_CALL_QUEUE: (ref) => `Очередь звонка: ${ref}`,
  REFERRAL_PAYOUT_TASK: (ref) => `Реферальная задача: ${ref}`,
  SYSTEM_TEST: (ref) => `Тестовое оповещение: ${ref}`,
};

function formatZeroPiiMirrorMessage(payload: StaffPushPayloadV1): string {
  assertZeroPiiPushPayload(payload);
  const title = EVENT_TITLES_RU[payload.eventType](payload.entityRef);
  return `${title}\nПерейти: ${payload.targetPath}`;
}

/** Parses MAX connection entries from `FIXLEVELUP_MAX_CONNECTIONS_JSON` (safe empty array if unset). */
export function loadMaxAlertConnectionsFromEnv(env: NodeJS.ProcessEnv): readonly MaxAlertBridgeConnectionSpec[] {
  const raw = env['FIXLEVELUP_MAX_CONNECTIONS_JSON'];
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const fallbackBotUsername = env['FIXLEVELUP_MAX_BOT_USERNAME']?.trim();
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON: expected array');
  }
  return parsed.map((entry, idx) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}]`);
    }
    const obj = entry as Record<string, unknown>;
    const connectionId = obj['connectionId'];
    const environment = obj['environment'];
    const rawAccessToken = obj['accessToken'];
    const rawSecretRef = obj['secretRef'];
    const rawBotUsername = obj['botUsername'];
    if (
      typeof connectionId !== 'string' || !UUID_RE.test(connectionId)
      || (environment !== 'SYNTHETIC' && environment !== 'LIVE')
    ) {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}] fields`);
    }
    const normalizedId = connectionId.toLowerCase();
    let accessToken: string;
    if (typeof rawSecretRef === 'string' && rawSecretRef.trim().length > 0) {
      const trimmedRef = rawSecretRef.trim();
      if (!SECRET_REF_PATTERN.test(trimmedRef)) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}].secretRef`);
      }
      const material = resolveConnectionSecretMaterialSync(
        { connectionId: normalizedId, provider: MAX_PROVIDER, environment, secretRef: trimmedRef },
        { env },
      );
      if (typeof material.accessToken !== 'string' || material.accessToken.length < 1) {
        throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}].secretRef: missing accessToken`);
      }
      accessToken = material.accessToken;
    } else if (typeof rawAccessToken === 'string' && rawAccessToken.length >= 1) {
      accessToken = rawAccessToken;
    } else {
      throw new Error(`Invalid FIXLEVELUP_MAX_CONNECTIONS_JSON[${String(idx)}] fields`);
    }
    const botUsername = typeof rawBotUsername === 'string' && rawBotUsername.trim().length > 0
      ? rawBotUsername.trim()
      : fallbackBotUsername;
    return {
      connectionId: normalizedId,
      environment,
      accessToken,
      ...(botUsername !== undefined && BOT_USERNAME_RE.test(botUsername) ? { botUsername } : {}),
    };
  });
}

/**
 * T-only `AlertChannelBindingPort` for MAX (VK stays unavailable / `503 NOT_READY` until `P07-VK`).
 * Deep link is strictly `https://max.ru/<botUsername>` without `?start=...`.
 */
export function createMaxAlertChannelBindingPort(
  connections: readonly MaxAlertBridgeConnectionSpec[],
): AlertChannelBindingPort {
  const hasMax = connections.length > 0;
  const rawUsername = connections.find((c) => typeof c.botUsername === 'string' && BOT_USERNAME_RE.test(c.botUsername))?.botUsername;
  const deepLink = rawUsername ? `https://max.ru/${rawUsername}` : null;

  return {
    isProviderAvailable(provider: StaffAlertProvider): boolean {
      return provider === 'MAX' && hasMax;
    },
    getBotDeepLink(provider: StaffAlertProvider): string | null {
      return provider === 'MAX' && hasMax ? deepLink : null;
    },
  };
}

/**
 * Intercepts `FLS-XXXX-XXXX` messages in MAX before client LivingCard flows (§4.2).
 * Returns `true` when the message matched the staff-link code pattern and was handled.
 */
export async function tryConsumeStaffAlertLinkFromMax(
  pool: Pick<Pool, 'connect'>,
  params: {
    readonly connectionId: string;
    readonly externalSubject: string;
    readonly text: string;
    readonly sendReply: (replyText: string) => Promise<void>;
  },
): Promise<boolean> {
  const normalized = params.text.trim().toUpperCase();
  if (!LINK_CODE_RE.test(normalized)) {
    return false;
  }

  const client = await pool.connect();
  let result: Awaited<ReturnType<typeof consumeStaffAlertLinkCode>>;
  try {
    await client.query('BEGIN');
    result = await consumeStaffAlertLinkCode(client, {
      provider: 'MAX',
      connectionId: params.connectionId,
      externalSubject: params.externalSubject,
      code: normalized,
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const reply = result.ok
    ? 'Оповещения для сотрудников подключены. Управлять дублированием можно в профиле PWA.'
    : 'Код привязки недействителен или истёк. Запросите новый код в профиле PWA.';
  try {
    await params.sendReply(reply);
  } catch {
    // Even if reply fails transiently, the code was intercepted and must not trigger client LivingCard.
  }
  return true;
}

/**
 * Lightweight outbound `MAX_MIRROR` sender constructed directly over `MaxChannelAdapter` WITHOUT `pool`
 * so `recordSendBlocked` never touches client `channel_endpoints` (§4.2).
 */
export function createMaxMirrorSender(
  connections: readonly MaxAlertBridgeConnectionSpec[],
  options: MaxMirrorSenderOptions = {},
): StaffMirrorSenderPort {
  const apiClient = options.apiClient ?? new MaxBotApiClient({
    ...(options.apiBaseUrl ? { apiBaseUrl: options.apiBaseUrl } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const adapterByConnectionId = new Map<string, MaxChannelAdapter>();

  for (const conn of connections) {
    const normalizedId = conn.connectionId.toLowerCase();
    adapterByConnectionId.set(
      normalizedId,
      new MaxChannelAdapter({
        material: {
          connectionId: normalizedId,
          provider: MAX_PROVIDER,
          environment: conn.environment,
          activeWebhookSecrets: [],
          accessToken: conn.accessToken,
        },
        client: apiClient,
        config: conn.config,
      }),
    );
  }

  return {
    async sendMirror(
      client: PoolClient,
      params: {
        readonly provider: StaffAlertProvider;
        readonly connectionId: string;
        readonly externalSubject: string;
        readonly payload: StaffPushPayloadV1;
      },
    ): Promise<StaffMirrorSendResult> {
      if (params.provider !== 'MAX') {
        return { status: 'SKIPPED_INACTIVE', errorCode: 'UNSUPPORTED_PROVIDER' };
      }
      const normalizedConnId = params.connectionId.toLowerCase();
      const adapter = adapterByConnectionId.get(normalizedConnId);
      if (!adapter) {
        return { status: 'SKIPPED_INACTIVE', errorCode: 'CONNECTION_NOT_CONFIGURED' };
      }

      const { rows: [connRow] } = await client.query<{ state: string; maintenance: boolean }>(
        `SELECT cc.state, coalesce(ctl.maintenance, false) AS maintenance
           FROM foundation.channel_connections cc
           LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
          WHERE cc.id = $1::uuid AND cc.provider = 'MAX'`,
        [normalizedConnId],
      );
      if (!connRow || connRow.state !== 'ACTIVE') {
        return { status: 'SKIPPED_INACTIVE', errorCode: 'CONNECTION_INACTIVE' };
      }
      if (connRow.maintenance) {
        return { status: 'SKIPPED_INACTIVE', errorCode: 'CHANNEL_MAINTENANCE' };
      }

      const text = formatZeroPiiMirrorMessage(params.payload);
      const route: SendRoute = {
        provider: MAX_PROVIDER,
        connectionId: normalizedConnId,
        endpointId: normalizedConnId,
        address: params.externalSubject,
        purpose: 'SERVICE',
        routingGeneration: 1,
        idempotencyRef: randomUUID(),
      };
      const message: OutboundMessage = {
        templateCode: params.payload.eventType,
        templateVersion: 1,
        body: Buffer.from(text, 'utf8'),
        actionTokens: [],
        reconciliationKey: randomUUID(),
      };

      const sendResult = await adapter.send(route, message);
      if (sendResult.outcome === 'SENT') {
        return { status: 'SENT', httpStatus: 200 };
      }
      if (sendResult.failureKind === 'BLOCKED') {
        return {
          status: 'PERMANENT_FAIL',
          httpStatus: 403,
          errorCode: 'MAX_BLOCKED',
          disableLink: true,
        };
      }
      if (sendResult.failureKind === 'PERMANENT') {
        return {
          status: 'PERMANENT_FAIL',
          errorCode: 'MAX_PERMANENT_FAIL',
        };
      }
      return {
        status: 'RETRYABLE_FAIL',
        errorCode: sendResult.failureKind ?? 'MAX_RETRYABLE_FAIL',
      };
    },
  };
}

@Global()
@Module({})
class StaffAlertBridgeTModule {}

/** Global T-only Nest DynamicModule providing `ALERT_CHANNEL_BINDING_PORT` to `StaffAlertChannelsService`. */
export function createStaffAlertBridgeTModule(bindingPort: AlertChannelBindingPort): DynamicModule {
  return {
    module: StaffAlertBridgeTModule,
    global: true,
    providers: [{ provide: ALERT_CHANNEL_BINDING_PORT, useValue: bindingPort }],
    exports: [ALERT_CHANNEL_BINDING_PORT],
  };
}
