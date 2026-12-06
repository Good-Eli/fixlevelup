/**
 * P07-ADAPTER-CORE · endpoint и обратимые разрешения на сообщения
 * (docs/P07-ADAPTER-CONTRACT.md §2.7, §5.1 п.2, §5.2 п.4; docs/P07-CORE-CONTRACT.md §1.2).
 *
 * Два инварианта, ради которых модуль существует отдельно:
 *
 *  1. `ensureChannelEndpoint` идемпотентно создаёт/читает `channel_endpoints`
 *     (`INSERT ... ON CONFLICT (connection_id, subject) DO NOTHING` + `SELECT`)
 *     ПОД `pg_advisory_xact_lock(foundation.p07_endpoint_lock_key(connectionId,
 *     subject))` (seed `734309`, разделитель `'|'`) и НЕ создаёт
 *     `endpoint_bindings`: endpoint — платформенный аккаунт, а не привязка.
 *  2. `recordEndpointPermissionEvent` пишет монотонное событие
 *     `(source_epoch, occurred_at)` в миллисекундах и атомарно поднимает
 *     `channel_endpoint_permissions.row_version` на 1. Устаревшее или
 *     дублирующее событие ОТКЛОНЯЕТСЯ до записи, а не «применяется молча».
 *
 * `channel_endpoints.state` никогда не переводится в `'REVOKED'` при блокировке
 * бота: запрет обратим и живёт только в `channel_endpoint_permissions`.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

/** Всё, что нужно от соединения: один `query`. */
export type Sql = Pick<PoolClient, 'query'>;

export type ChannelPermissionState = 'ALLOWED' | 'DENIED';

/** Закрытый словарь `channel_permission_events.source_kind` из `044`. */
export type ChannelPermissionSourceKind = 'WEBHOOK_ALLOW' | 'WEBHOOK_DENY' | 'SEND_BLOCKED_403' | 'LIVE_PROBE';

export const CHANNEL_PERMISSION_SOURCE_KINDS: readonly ChannelPermissionSourceKind[] = Object.freeze([
  'WEBHOOK_ALLOW',
  'WEBHOOK_DENY',
  'SEND_BLOCKED_403',
  'LIVE_PROBE',
]);

export type ChannelEndpointErrorCode =
  | 'ENDPOINT_UNAVAILABLE'
  | 'STALE_OR_DUPLICATE_EVENT'
  | 'INVALID_INPUT';

export class ChannelEndpointError extends Error {
  constructor(readonly code: ChannelEndpointErrorCode) {
    super(`Channel endpoint error: ${code}`);
    this.name = 'ChannelEndpointError';
  }
}

/**
 * Формула `SEND_BLOCKED_403` из §5.1 (дословно из DDL-контракта). Экспортируется,
 * чтобы контрактный тест проверял именно ту формулу, которую исполняет SQL.
 */
export const SEND_BLOCKED_SOURCE_EPOCH_SQL =
  'GREATEST(COALESCE($1::bigint, 0) + 1, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)';

/** Транзакционная блокировка пространства endpoint (seed `734309`). */
export const ENDPOINT_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid, $2::text)) AS locked';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SUBJECT_MAX_CHARS = 160;

function assertUuid(value: string, code: ChannelEndpointErrorCode = 'INVALID_INPUT'): string {
  if (typeof value !== 'string' || !UUID.test(value)) { throw new ChannelEndpointError(code); }
  return value;
}

function assertSubject(value: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > SUBJECT_MAX_CHARS || /\s/u.test(value)) {
    throw new ChannelEndpointError('INVALID_INPUT');
  }
  return value;
}

/** Формула `SEND_BLOCKED_403` в TS: строго монотонное вытеснение старого `WEBHOOK_ALLOW`. */
export function sendBlockedSourceEpoch(currentSourceEpochMs: bigint | null, nowMs: bigint): bigint {
  const current = currentSourceEpochMs ?? 0n;
  return current + 1n > nowMs ? current + 1n : nowMs;
}

export interface PermissionEventOrder {
  readonly sourceEpochMs: bigint;
  readonly occurredAtMs: number;
}

/** Строгая монотонность `(source_epoch, occurred_at)` лексикографически. */
export function isStaleOrDuplicatePermissionEvent(
  current: PermissionEventOrder | null,
  next: PermissionEventOrder,
): boolean {
  if (current === null) { return false; }
  if (next.sourceEpochMs !== current.sourceEpochMs) { return next.sourceEpochMs < current.sourceEpochMs; }
  return next.occurredAtMs <= current.occurredAtMs;
}

export interface ChannelEndpointRef {
  readonly endpointId: string;
  readonly state: 'ACTIVE' | 'REVOKED';
  /** `true` — строка создана этим вызовом. */
  readonly created: boolean;
}

/**
 * Идемпотентно создаёт/читает `channel_endpoints` под advisory-блокировкой.
 * Вызывается ВНУТРИ транзакции вызывающего (advisory-блокировка транзакционная).
 */
export async function ensureChannelEndpoint(
  client: Sql,
  input: { readonly connectionId: string; readonly subject: string },
): Promise<ChannelEndpointRef> {
  const connectionId = assertUuid(input.connectionId);
  const subject = assertSubject(input.subject);
  await client.query(ENDPOINT_LOCK_SQL, [connectionId, subject]);
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO foundation.channel_endpoints (id, connection_id, subject)
     VALUES ($1::uuid, $2::uuid, $3::text)
     ON CONFLICT (connection_id, subject) DO NOTHING
     RETURNING id`,
    [randomUUID(), connectionId, subject],
  );
  const created = inserted.rows[0];
  if (created !== undefined) { return { endpointId: created.id, state: 'ACTIVE', created: true }; }
  const existing = await client.query<{ id: string; state: string }>(
    `SELECT id, state FROM foundation.channel_endpoints
     WHERE connection_id = $1::uuid AND subject = $2::text`,
    [connectionId, subject],
  );
  const row = existing.rows[0];
  if (row === undefined) { throw new ChannelEndpointError('ENDPOINT_UNAVAILABLE'); }
  return { endpointId: row.id, state: row.state === 'REVOKED' ? 'REVOKED' : 'ACTIVE', created: false };
}

export interface EndpointPermissionEventInput {
  readonly connectionId: string;
  /** Известный endpoint; если не задан, `subject` обязателен для ленивого создания. */
  readonly endpointId?: string | undefined;
  /** Субъект платформы: обязателен для advisory-блокировки пространства endpoint. */
  readonly subject: string;
  readonly permissionState: ChannelPermissionState;
  readonly sourceKind: ChannelPermissionSourceKind;
  /** Платформенная метка события в миллисекундах; иначе — часы БД. */
  readonly sourceEpochMs?: bigint | undefined;
  readonly occurredAt?: Date | undefined;
  /** Корреляция с `channel_inbox` (без FK, чтобы не блокировать retention). */
  readonly inboxId?: string | null | undefined;
}

export interface EndpointPermissionEventResult {
  readonly endpointId: string;
  readonly eventId: string;
  readonly permissionState: ChannelPermissionState;
  readonly sourceEpochMs: bigint;
  /** ISO-8601 UTC, ровно то значение, что записано в БД. */
  readonly occurredAt: string;
  readonly rowVersion: bigint;
}

interface CurrentPermissionRow {
  permission_state: string;
  source_epoch: string;
  occurred_at: Date;
  row_version: string;
}

/**
 * Атомарно записывает монотонное событие разрешения и upsert-ит проекцию.
 *
 * Вызывается ВНУТРИ транзакции вызывающего: сначала читает текущую проекцию
 * `FOR UPDATE`, строго проверяет порядок, затем пишет append-only событие и
 * проекцию (`row_version + 1`) одним и тем же `occurred_at` (проекция берёт
 * значения из вставленного события, поэтому составной FK совпадает побитово).
 */
export async function recordEndpointPermissionEvent(
  client: Sql,
  input: EndpointPermissionEventInput,
): Promise<EndpointPermissionEventResult> {
  const connectionId = assertUuid(input.connectionId);
  const sendBlocked = input.sourceKind === 'SEND_BLOCKED_403';
  if (!CHANNEL_PERMISSION_SOURCE_KINDS.includes(input.sourceKind)
    || (input.sourceKind === 'WEBHOOK_ALLOW' && input.permissionState !== 'ALLOWED')
    || ((input.sourceKind === 'WEBHOOK_DENY' || sendBlocked) && input.permissionState !== 'DENIED')) {
    throw new ChannelEndpointError('INVALID_INPUT');
  }
  const inboxId = input.inboxId === undefined || input.inboxId === null ? null : assertUuid(input.inboxId);
  const subject = assertSubject(input.subject);
  let endpointId: string;
  if (input.endpointId !== undefined) {
    endpointId = assertUuid(input.endpointId);
    // §5.1 п.2b: блокировка пространства endpoint берётся ПЕРЕД upsert прав, даже
    // когда строка endpoint уже известна вызывающему.
    await client.query(ENDPOINT_LOCK_SQL, [connectionId, subject]);
    const endpoint = await client.query(
      'SELECT id FROM foundation.channel_endpoints WHERE id = $1::uuid AND connection_id = $2::uuid AND subject = $3::text',
      [endpointId, connectionId, subject],
    );
    if (endpoint.rows.length !== 1) { throw new ChannelEndpointError('ENDPOINT_UNAVAILABLE'); }
  } else {
    endpointId = (await ensureChannelEndpoint(client, { connectionId, subject })).endpointId;
  }

  // Часы БД — единственный источник `occurred_at` для реактивной блокировки.
  // Оба значения выводятся из ОДНОГО вызова `clock_timestamp()`.
  const clock = await client.query<{ epoch_ms: string; occurred_at: Date }>(
    `SELECT t.now_ts AS occurred_at,
            floor(extract(epoch from t.now_ts) * 1000)::bigint::text AS epoch_ms
       FROM (SELECT clock_timestamp() AS now_ts) AS t`,
  );
  const nowRow = clock.rows[0];
  if (nowRow === undefined) { throw new ChannelEndpointError('ENDPOINT_UNAVAILABLE'); }
  const nowMs = BigInt(nowRow.epoch_ms);

  const current = await client.query<CurrentPermissionRow>(
    `SELECT permission_state, source_epoch::text AS source_epoch, occurred_at, row_version::text AS row_version
     FROM foundation.channel_endpoint_permissions
     WHERE endpoint_id = $1::uuid
     FOR UPDATE`,
    [endpointId],
  );
  const currentRow = current.rows[0];

  const sourceEpochMs = sendBlocked
    ? sendBlockedSourceEpoch(currentRow === undefined ? null : BigInt(currentRow.source_epoch), nowMs)
    : input.sourceEpochMs ?? nowMs;
  if (sourceEpochMs < 0n) { throw new ChannelEndpointError('INVALID_INPUT'); }
  const occurredAt = sendBlocked ? nowRow.occurred_at : input.occurredAt ?? nowRow.occurred_at;
  if (Number.isNaN(occurredAt.getTime())) { throw new ChannelEndpointError('INVALID_INPUT'); }

  const stale = isStaleOrDuplicatePermissionEvent(
    currentRow === undefined
      ? null
      : { sourceEpochMs: BigInt(currentRow.source_epoch), occurredAtMs: currentRow.occurred_at.getTime() },
    { sourceEpochMs, occurredAtMs: occurredAt.getTime() },
  );
  if (stale) { throw new ChannelEndpointError('STALE_OR_DUPLICATE_EVENT'); }

  const nextVersion = currentRow === undefined ? 1n : BigInt(currentRow.row_version) + 1n;
  const eventId = randomUUID();
  const inserted = await client.query<{ id: string; source_epoch: string; occurred_at: Date }>(
    `INSERT INTO foundation.channel_permission_events
       (id, connection_id, endpoint_id, permission_state, source_kind, source_epoch, occurred_at, inbox_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::bigint, $7::timestamptz, $8::uuid)
     RETURNING id, source_epoch::text AS source_epoch, occurred_at`,
    [eventId, connectionId, endpointId, input.permissionState, input.sourceKind, sourceEpochMs.toString(),
      occurredAt.toISOString(), inboxId],
  );
  const event = inserted.rows[0];
  if (event === undefined) { throw new ChannelEndpointError('ENDPOINT_UNAVAILABLE'); }

  // Проекция берёт точные значения события (включая микросекунды occurred_at),
  // иначе составной FK `channel_ep_perm_event_fkey` не совпадёт.
  await client.query(
    `INSERT INTO foundation.channel_endpoint_permissions
       (endpoint_id, connection_id, permission_state, source_epoch, occurred_at, row_version, last_event_id)
     SELECT e.endpoint_id, e.connection_id, e.permission_state, e.source_epoch, e.occurred_at, $2::bigint, e.id
       FROM foundation.channel_permission_events e
      WHERE e.id = $1::uuid
     ON CONFLICT (endpoint_id) DO UPDATE
       SET permission_state = excluded.permission_state,
           source_epoch = excluded.source_epoch,
           occurred_at = excluded.occurred_at,
           row_version = excluded.row_version,
           last_event_id = excluded.last_event_id,
           updated_at = clock_timestamp()`,
    [event.id, nextVersion.toString()],
  );

  return {
    endpointId,
    eventId: event.id,
    permissionState: input.permissionState,
    sourceEpochMs: BigInt(event.source_epoch),
    occurredAt: event.occurred_at.toISOString(),
    rowVersion: nextVersion,
  };
}
