/**
 * P07-VK · обработка `message_allow` / `message_deny` и реактивных `901` / `902` / `7`
 * поверх общих `ensureChannelEndpoint` и `recordEndpointPermissionEvent` из
 * `channels/shared/endpoints.ts` с микросекундной защитой от позднего повтора
 * (docs/P07-VK-CONTRACT.md §6.1, §7.3).
 */
import type { Pool, PoolClient } from 'pg';
import {
  ChannelEndpointError,
  ensureChannelEndpoint,
  recordEndpointPermissionEvent,
  sendBlockedSourceEpoch,
  type EndpointPermissionEventResult,
} from '../shared/endpoints.js';

export interface ApplyVkPermissionInput {
  readonly connectionId: string;
  readonly userId: string;
  readonly permissionState: 'ALLOWED' | 'DENIED';
  readonly inboxId: string;
  readonly inboxReceivedAt: Date;
  readonly isRetry: boolean;
}

export interface ApplyVkPermissionResult {
  readonly applied: boolean;
  readonly stale: boolean;
  readonly endpointId: string;
  readonly event?: EndpointPermissionEventResult | undefined;
}

/**
 * Внутри транзакции (после захвата строки `channel_inbox`):
 *   1. Идемпотентно создаёт/читает `channel_endpoints` (без `endpoint_bindings`);
 *   2. Проверяет идемпотентность по `inbox_id` в `channel_permission_events`;
 *   3. Под `FOR UPDATE OF cep` сверяет полноразрядный микросекундный `received_at`
 *      через `cep.last_event_id` (или `date_trunc('milliseconds', i.received_at)` vs
 *      `cep.occurred_at` для `SEND_BLOCKED_403` / `API_SYNC` без `inbox_id`);
 *   4. Вычисляет строго монотонный `sourceEpochMs = sendBlockedSourceEpoch(...)` и
 *      вызывает `recordEndpointPermissionEvent`.
 */
export async function applyVkPermissionEvent(
  client: PoolClient,
  input: ApplyVkPermissionInput,
): Promise<ApplyVkPermissionResult> {
  const { endpointId } = await ensureChannelEndpoint(client, {
    connectionId: input.connectionId,
    subject: input.userId,
  });

  const alreadyRecorded = await client.query(
    'SELECT 1 FROM foundation.channel_permission_events WHERE inbox_id = $1::uuid LIMIT 1',
    [input.inboxId],
  );
  if (alreadyRecorded.rows.length > 0) {
    return { applied: false, stale: false, endpointId };
  }

  const currentRes = await client.query<{ source_epoch: string; is_stale: boolean }>(
    `SELECT cep.source_epoch::text AS source_epoch,
            CASE
              WHEN prev_i.received_at IS NOT NULL THEN
                (i.received_at < prev_i.received_at OR ($3::boolean AND i.received_at <= prev_i.received_at))
              ELSE
                (date_trunc('milliseconds', i.received_at) < cep.occurred_at
                 OR ($3::boolean AND date_trunc('milliseconds', i.received_at) <= cep.occurred_at))
            END AS is_stale
       FROM foundation.channel_endpoint_permissions cep
       JOIN foundation.channel_inbox i ON i.id = $2::uuid
       LEFT JOIN foundation.channel_permission_events last_ev ON last_ev.id = cep.last_event_id
       LEFT JOIN foundation.channel_inbox prev_i ON prev_i.id = last_ev.inbox_id
      WHERE cep.endpoint_id = $1::uuid
        FOR UPDATE OF cep`,
    [endpointId, input.inboxId, input.isRetry],
  );
  const current = currentRes.rows[0];
  if (current !== undefined && current.is_stale) {
    return { applied: false, stale: true, endpointId };
  }

  const sourceEpochMs = sendBlockedSourceEpoch(
    current !== undefined ? BigInt(current.source_epoch) : null,
    BigInt(input.inboxReceivedAt.getTime()),
  );
  const sourceKind = input.permissionState === 'ALLOWED' ? 'WEBHOOK_ALLOW' : 'WEBHOOK_DENY';

  try {
    const event = await recordEndpointPermissionEvent(client, {
      connectionId: input.connectionId,
      endpointId,
      subject: input.userId,
      permissionState: input.permissionState,
      sourceKind,
      sourceEpochMs,
      occurredAt: input.inboxReceivedAt,
      inboxId: input.inboxId,
    });
    return { applied: true, stale: false, endpointId, event };
  } catch (error) {
    if (error instanceof ChannelEndpointError && error.code === 'STALE_OR_DUPLICATE_EVENT') {
      return { applied: false, stale: true, endpointId };
    }
    throw error;
  }
}

/**
 * Реактивная фиксация запрета доставки (коды VK `901` / `902` / `7`) как
 * `DENIED` (`SEND_BLOCKED_403`) через общие `ensureChannelEndpoint` +
 * `recordEndpointPermissionEvent`. Best-effort: ошибка БД не скрывает `BLOCKED`.
 */
export async function recordVkSendBlocked(
  pool: Pick<Pool, 'connect'>,
  input: {
    readonly connectionId: string;
    readonly endpointId?: string | undefined;
    readonly subject: string;
  },
): Promise<void> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const ensured = await ensureChannelEndpoint(client, {
      connectionId: input.connectionId,
      subject: input.subject,
    });
    await recordEndpointPermissionEvent(client, {
      connectionId: input.connectionId,
      endpointId: ensured.endpointId,
      subject: input.subject,
      permissionState: 'DENIED',
      sourceKind: 'SEND_BLOCKED_403',
    });
    await client.query('COMMIT');
  } catch {
    discard = true;
    await client.query('ROLLBACK').catch(() => undefined);
  } finally {
    client.release(discard);
  }
}
