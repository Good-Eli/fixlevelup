/**
 * P07-VK · durable inbox (`044`), эксклюзивный 10-секундный лизинг `LivingCard`
 * без удержания транзакции на внешнем `fetch`, внутрипроцессный координатор и
 * затирание ПД по D106
 * (docs/P07-VK-CONTRACT.md §2.3, §3.1–§3.2; D106).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ChannelInlineCipher } from '../shared/inline-cipher.js';
import type { LivingCardRow } from '../shared/living-card-runner.js';
import type { VerifiedEvent } from '../shared/ports.js';
import { applyVkPermissionEvent, type ApplyVkPermissionResult } from './vk.permissions.js';

export type VkTerminalInboxState = 'PROCESSED' | 'IGNORED';

export function vkDedupeKey(externalEventId: string): string {
  return `vk:${externalEventId}`;
}

export async function withTx<T>(
  pool: Pick<Pool, 'connect'>,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = true;
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release(discard);
  }
}

function shortSubjectDigest(subject: string): string {
  return createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 32);
}

export function vkInboxTextAadContext(connectionId: string, subject: string): string {
  return `${connectionId}:${shortSubjectDigest(subject)}`;
}

const MAX_INBOX_TEXT_BYTES = 65_536;

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  const buf = Buffer.from(value, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return value;
  }
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Внутрипроцессный барьер по `(connectionId, dedupeKey)`: повторный webhook на уже
 * активный в этом процессе `event_id` сразу получает HTTP `503`.
 */
export class InFlightInboxCoordinator {
  private readonly active = new Set<string>();

  private keyOf(connectionId: string, dedupeKey: string): string {
    return `${connectionId.toLowerCase()}:${dedupeKey}`;
  }

  tryAcquire(connectionId: string, dedupeKey: string): boolean {
    const key = this.keyOf(connectionId, dedupeKey);
    if (this.active.has(key)) {
      return false;
    }
    this.active.add(key);
    return true;
  }

  release(connectionId: string, dedupeKey: string): void {
    this.active.delete(this.keyOf(connectionId, dedupeKey));
  }

  get size(): number {
    return this.active.size;
  }
}

export async function markVkInboxProcessedAndScrub(
  client: PoolClient,
  inboxId: string,
  terminalState: VkTerminalInboxState = 'PROCESSED',
): Promise<void> {
  await client.query(
    `UPDATE foundation.channel_inbox
        SET state = $2::varchar,
            processed_at = pg_catalog.clock_timestamp(),
            pii_scrubbed_at = pg_catalog.clock_timestamp(),
            proof_method = NULL,
            proof_key_id = NULL,
            proof_wrapped_dek = NULL,
            proof_number_nonce = NULL,
            proof_number_cipher = NULL,
            proof_number_tag = NULL,
            proof_aad_context = NULL,
            proof_issued_at = NULL,
            proof_expires_at = NULL,
            proof_fresh = NULL,
            proof_admission_id = NULL,
            sender_link_kind = NULL,
            sender_link_contact_user_id = NULL,
            sender_link_from_id = NULL,
            sender_link_user_id = NULL,
            text_key_id = NULL,
            text_wrapped_dek = NULL,
            text_nonce = NULL,
            text_cipher = NULL,
            text_tag = NULL,
            text_aad_context = NULL
      WHERE id = $1::uuid
        AND state IN ('RECEIVED', 'FAILED')`,
    [inboxId, terminalState],
  );
}

export type VkLifecycleAcceptOutcome =
  | { readonly status: 'IGNORED'; readonly inboxId: string }
  | { readonly status: 'DUPLICATE_TERMINAL'; readonly inboxId: string }
  | { readonly status: 'CONFLICT_SHA'; readonly inboxId: string };

export type VkPermissionAcceptOutcome =
  | {
      readonly status: 'PROCESSED';
      readonly inboxId: string;
      readonly result: ApplyVkPermissionResult;
    }
  | { readonly status: 'DUPLICATE_TERMINAL'; readonly inboxId: string }
  | { readonly status: 'CONFLICT_SHA'; readonly inboxId: string };

export type VkLeaseAcquireOutcome =
  | {
      readonly status: 'ACQUIRED';
      readonly inboxId: string;
      readonly dedupeKey: string;
      readonly receivedAt: Date;
      readonly cardSnapshot: LivingCardRow | null;
      readonly maintenance: boolean;
    }
  | { readonly status: 'DUPLICATE_TERMINAL'; readonly inboxId: string }
  | { readonly status: 'CONFLICT_SHA'; readonly inboxId: string }
  | { readonly status: 'LEASE_BUSY'; readonly inboxId: string };

async function readLivingCardSnapshot(
  client: PoolClient,
  connectionId: string,
  chatAddress: string,
): Promise<LivingCardRow | null> {
  const res = await client.query<{
    platform_msg_id: string;
    state_version: string;
    editable_until: Date | null;
    screen_kind: string;
  }>(
    `SELECT platform_msg_id, state_version::text AS state_version, editable_until, screen_kind
       FROM foundation.channel_living_cards
      WHERE connection_id = $1::uuid AND chat_address = $2::text`,
    [connectionId, chatAddress],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    platformMsgId: row.platform_msg_id,
    stateVersion: Number.parseInt(row.state_version, 10),
    editableUntil: row.editable_until === null ? null : row.editable_until.toISOString(),
    screenKind: row.screen_kind,
  };
}

async function readConnectionMaintenance(client: PoolClient, connectionId: string): Promise<boolean> {
  const res = await client.query<{ maintenance: boolean | null }>(
    `SELECT coalesce(ctl.maintenance, false) AS maintenance
       FROM foundation.channel_connections cc
       LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id
      WHERE cc.id = $1::uuid`,
    [connectionId],
  );
  return res.rows[0]?.maintenance === true;
}

export class VkInboxRepository {
  constructor(private readonly cipher?: ChannelInlineCipher | undefined) {}

  /**
   * Записывает системное, групповое или неизвестное событие сразу со `state = 'IGNORED'`,
   * `event_kind = 'LIFECYCLE'` и заполненными `processed_at` + `pii_scrubbed_at`.
   */
  async acceptLifecycleIgnored(
    pool: Pick<Pool, 'connect'>,
    event: VerifiedEvent,
  ): Promise<VkLifecycleAcceptOutcome> {
    const dedupeKey = vkDedupeKey(event.externalEventId);
    const inboxId = randomUUID();
    return withTx(pool, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO foundation.channel_inbox (
           id, connection_id, environment, subject, chat_address, external_event_id,
           event_kind, dedupe_key, payload_sha256, received_at, state, processed_at, pii_scrubbed_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
           'LIFECYCLE', $7::varchar, $8::varchar, pg_catalog.clock_timestamp(), 'IGNORED',
           pg_catalog.clock_timestamp(), pg_catalog.clock_timestamp()
         )
         ON CONFLICT (connection_id, dedupe_key) DO NOTHING
         RETURNING id`,
        [
          inboxId,
          event.connectionId,
          event.environment,
          event.subject,
          event.chatAddress,
          event.externalEventId,
          dedupeKey,
          event.payloadSha256,
        ],
      );
      if (inserted.rows[0] !== undefined) {
        return { status: 'IGNORED', inboxId: inserted.rows[0].id };
      }

      const existingRes = await client.query<{ id: string; state: string; payload_sha256: string }>(
        `SELECT id, state, payload_sha256
           FROM foundation.channel_inbox
          WHERE connection_id = $1::uuid AND dedupe_key = $2::varchar`,
        [event.connectionId, dedupeKey],
      );
      const existing = existingRes.rows[0];
      if (existing === undefined) {
        return { status: 'DUPLICATE_TERMINAL', inboxId };
      }
      if (existing.payload_sha256 !== event.payloadSha256) {
        return { status: 'CONFLICT_SHA', inboxId: existing.id };
      }
      return { status: 'DUPLICATE_TERMINAL', inboxId: existing.id };
    });
  }

  /**
   * Однотранзакционный путь для `PERMISSION` (`message_allow` / `message_deny`):
   * вставка/проверка `channel_inbox` → `applyVkPermissionEvent` → `PROCESSED` + D106 scrub.
   */
  async acceptAndApplyPermission(
    pool: Pick<Pool, 'connect'>,
    event: VerifiedEvent,
  ): Promise<VkPermissionAcceptOutcome> {
    if (event.permissionChange === null) {
      throw new Error('VK permission event requires permissionChange');
    }
    const permissionState = event.permissionChange;
    const dedupeKey = vkDedupeKey(event.externalEventId);
    const candidateId = randomUUID();

    return withTx(pool, async (client) => {
      const inserted = await client.query<{ id: string; received_at: Date }>(
        `INSERT INTO foundation.channel_inbox (
           id, connection_id, environment, subject, chat_address, external_event_id,
           event_kind, dedupe_key, payload_sha256, received_at, state
         )
         VALUES (
           $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
           'PERMISSION', $7::varchar, $8::varchar, pg_catalog.clock_timestamp(), 'RECEIVED'
         )
         ON CONFLICT (connection_id, dedupe_key) DO NOTHING
         RETURNING id, received_at`,
        [
          candidateId,
          event.connectionId,
          event.environment,
          event.subject,
          event.chatAddress,
          event.externalEventId,
          dedupeKey,
          event.payloadSha256,
        ],
      );

      let inboxId: string;
      let inboxReceivedAt: Date;
      let isRetry = false;

      if (inserted.rows[0] !== undefined) {
        inboxId = inserted.rows[0].id;
        inboxReceivedAt = inserted.rows[0].received_at;
      } else {
        const existingRes = await client.query<{
          id: string;
          state: string;
          payload_sha256: string;
          received_at: Date;
        }>(
          `SELECT id, state, payload_sha256, received_at
             FROM foundation.channel_inbox
            WHERE connection_id = $1::uuid AND dedupe_key = $2::varchar
              FOR UPDATE`,
          [event.connectionId, dedupeKey],
        );
        const existing = existingRes.rows[0];
        if (existing === undefined) {
          throw new Error('Missing conflicted channel_inbox row');
        }
        if (existing.payload_sha256 !== event.payloadSha256) {
          return { status: 'CONFLICT_SHA', inboxId: existing.id };
        }
        if (existing.state === 'PROCESSED' || existing.state === 'IGNORED') {
          return { status: 'DUPLICATE_TERMINAL', inboxId: existing.id };
        }
        inboxId = existing.id;
        inboxReceivedAt = existing.received_at;
        isRetry = true;
      }

      const result = await applyVkPermissionEvent(client, {
        connectionId: event.connectionId,
        userId: event.subject,
        permissionState,
        inboxId,
        inboxReceivedAt,
        isRetry,
      });

      await markVkInboxProcessedAndScrub(client, inboxId, 'PROCESSED');
      return { status: 'PROCESSED', inboxId, result };
    });
  }

  /**
   * `Tx 1` трёхшагового протокола `LivingCard`:
   * захватывает эксклюзивный 10-секундный лизинг (`state = 'FAILED',
   * processed_at = clock_timestamp() + interval '10 seconds'`), читает снимок
   * `channel_living_cards` и состояние `maintenance`, после чего коммитит `Tx 1`.
   */
  async acquireLivingCardLease(
    pool: Pick<Pool, 'connect'>,
    event: VerifiedEvent,
  ): Promise<VkLeaseAcquireOutcome> {
    const dedupeKey = vkDedupeKey(event.externalEventId);
    const candidateId = randomUUID();

    const textEnv = (event.textBody !== null && event.textBody.length > 0 && this.cipher !== undefined)
      ? this.cipher.seal(
          'p07/channel-inbox/text/v1',
          vkInboxTextAadContext(event.connectionId, event.subject),
          Buffer.from(truncateUtf8(event.textBody, MAX_INBOX_TEXT_BYTES), 'utf8'),
        )
      : null;

    return withTx(pool, async (client) => {
      const inserted = await client.query<{ id: string; received_at: Date }>(
        `INSERT INTO foundation.channel_inbox (
           id, connection_id, environment, subject, chat_address, external_event_id,
           event_kind, dedupe_key, payload_sha256, received_at, state,
           text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag, text_aad_context
         )
         VALUES (
           $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
           $7::varchar, $8::varchar, $9::varchar, pg_catalog.clock_timestamp(), 'RECEIVED',
           $10::varchar, $11::bytea, $12::bytea, $13::bytea, $14::bytea, $15::varchar
         )
         ON CONFLICT (connection_id, dedupe_key) DO NOTHING
         RETURNING id, received_at`,
        [
          candidateId,
          event.connectionId,
          event.environment,
          event.subject,
          event.chatAddress,
          event.externalEventId,
          event.kind,
          dedupeKey,
          event.payloadSha256,
          textEnv?.keyId ?? null,
          textEnv?.wrappedDek ?? null,
          textEnv?.nonce ?? null,
          textEnv?.ciphertext ?? null,
          textEnv?.authTag ?? null,
          textEnv?.aadContext ?? null,
        ],
      );

      let inboxId: string;
      let receivedAt: Date;

      if (inserted.rows[0] !== undefined) {
        inboxId = inserted.rows[0].id;
        receivedAt = inserted.rows[0].received_at;
        await client.query(
          `UPDATE foundation.channel_inbox
              SET state = 'FAILED',
                  processed_at = pg_catalog.clock_timestamp() + interval '10 seconds'
            WHERE id = $1::uuid`,
          [inboxId],
        );
      } else {
        const existingRes = await client.query<{
          id: string;
          state: string;
          payload_sha256: string;
          received_at: Date;
        }>(
          `SELECT id, state, payload_sha256, received_at
             FROM foundation.channel_inbox
            WHERE connection_id = $1::uuid AND dedupe_key = $2::varchar`,
          [event.connectionId, dedupeKey],
        );
        const existing = existingRes.rows[0];
        if (existing === undefined) {
          throw new Error('Missing conflicted channel_inbox row');
        }
        if (existing.payload_sha256 !== event.payloadSha256) {
          return { status: 'CONFLICT_SHA', inboxId: existing.id };
        }
        if (existing.state === 'PROCESSED' || existing.state === 'IGNORED') {
          return { status: 'DUPLICATE_TERMINAL', inboxId: existing.id };
        }

        const leased = await client.query<{ id: string; received_at: Date }>(
          `UPDATE foundation.channel_inbox
              SET state = 'FAILED',
                  processed_at = pg_catalog.clock_timestamp() + interval '10 seconds'
            WHERE id = $1::uuid
              AND (
                (state = 'FAILED' AND processed_at <= pg_catalog.clock_timestamp())
                OR (state = 'RECEIVED' AND received_at <= pg_catalog.clock_timestamp() - interval '10 seconds')
              )
          RETURNING id, received_at`,
          [existing.id],
        );
        const leasedRow = leased.rows[0];
        if (leasedRow === undefined) {
          const reread = await client.query<{ state: string }>(
            `SELECT state FROM foundation.channel_inbox WHERE id = $1::uuid`,
            [existing.id],
          );
          const currentState = reread.rows[0]?.state;
          if (currentState === 'PROCESSED' || currentState === 'IGNORED') {
            return { status: 'DUPLICATE_TERMINAL', inboxId: existing.id };
          }
          return { status: 'LEASE_BUSY', inboxId: existing.id };
        }
        inboxId = leasedRow.id;
        receivedAt = leasedRow.received_at;
      }

      const cardSnapshot = await readLivingCardSnapshot(client, event.connectionId, event.chatAddress);
      const maintenance = await readConnectionMaintenance(client, event.connectionId);

      return {
        status: 'ACQUIRED',
        inboxId,
        dedupeKey,
        receivedAt,
        cardSnapshot,
        maintenance,
      };
    });
  }

  /**
   * Досрочное освобождение 10-секундного лизинга при сбое внешнего вызова VK или `Tx 2`,
   * чтобы ретрай VK мог повторно взять строку немедленно, не дожидаясь 10 секунд.
   */
  async releaseLeaseEarly(pool: Pick<Pool, 'connect'>, inboxId: string): Promise<void> {
    try {
      await withTx(pool, async (client) => {
        await client.query(
          `UPDATE foundation.channel_inbox
              SET state = 'FAILED',
                  processed_at = pg_catalog.clock_timestamp()
            WHERE id = $1::uuid
              AND state = 'FAILED'`,
          [inboxId],
        );
      });
    } catch {
      // Если БД временно недоступна, 10-секундный лизинг истечёт автоматически.
    }
  }
}
