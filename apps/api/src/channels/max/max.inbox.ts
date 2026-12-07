/**
 * P07-MAX · durable inbox (`044`), немедленная очистка ПД (`D106`), права связи
 * (`channel_endpoint_permissions`), коалесценция альбомов (`800–1000 мс`) и
 * зашифрованное состояние ожидания `CROSS_CHANNEL_CONSENT` (`MAX-01`)
 * (docs/P07-MAX-CONTRACT.md §3.2, §4.2, §5.2, §7.1; D55, D60, D106, D110).
 */
import { createHash, randomUUID } from 'node:crypto';
import { decodeP07ChannelProof, type P07ChannelProof, type P07ProofAdmission } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import {
  ChannelEndpointError,
  ensureChannelEndpoint,
  recordEndpointPermissionEvent,
  type EndpointPermissionEventResult,
} from '../shared/endpoints.js';
import type { ChannelInlineCipher, ChannelInlineEnvelope } from '../shared/inline-cipher.js';
import { builderAadContext } from '../shared/intake-wizard.js';
import {
  MEDIA_COALESCE_DEFAULT_MS,
  MEDIA_COALESCE_MAX_MS,
  MEDIA_COALESCE_MIN_MS,
  MediaCoalescer,
  type MediaCoalescerOptions,
  type MediaCoalescerTimers,
} from '../shared/living-card-runner.js';
import type { ExtractedProof, VerifiedEvent } from '../shared/ports.js';
import { dedupeKeyForMaxEvent } from './max.codec.js';
import type { MaxEnvelopeMetadata } from './max.types.js';

export type MaxTerminalInboxState = 'PROCESSED' | 'IGNORED';

export interface MaxInboxAcceptInput {
  readonly event: VerifiedEvent;
  readonly metadata: MaxEnvelopeMetadata;
  readonly admission?: {
    readonly admission: P07ProofAdmission;
    readonly admissionRecordId: string;
  } | undefined;
}

export interface MaxInboxAcceptResult {
  readonly accepted: boolean;
  readonly inboxId: string;
  readonly dedupeKey: string;
}

function shortSubjectDigest(subject: string): string {
  return createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 32);
}

export function inboxProofAadContext(connectionId: string, subject: string): string {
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

function encodeInboxTextPayload(event: VerifiedEvent): Buffer | null {
  if (event.attachments.length === 0) {
    if (event.textBody === null || event.textBody.length === 0) {
      return null;
    }
    const raw = Buffer.from(event.textBody, 'utf8');
    if (raw.byteLength <= MAX_INBOX_TEXT_BYTES) {
      return raw;
    }
    const truncated = truncateUtf8(event.textBody, MAX_INBOX_TEXT_BYTES);
    return truncated.length > 0 ? Buffer.from(truncated, 'utf8') : null;
  }

  const full = Buffer.from(
    JSON.stringify({ textBody: event.textBody, attachments: event.attachments }),
    'utf8',
  );
  if (full.byteLength <= MAX_INBOX_TEXT_BYTES) {
    return full;
  }

  // Компактируем ссылки вложений и урезаем текст, чтобы уложиться в 65 536 байт
  // (`channel_inbox_text_check`) даже на валидном webhook до 256 KiB.
  const compactAttachments = event.attachments.map((att) => ({
    fileId: truncateUtf8(att.fileId, 256),
    declaredMime: att.declaredMime !== null ? truncateUtf8(att.declaredMime, 64) : null,
    declaredSizeBytes: att.declaredSizeBytes,
  }));
  const clippedText = event.textBody !== null ? truncateUtf8(event.textBody, 4096) : null;
  let kept = compactAttachments;
  let encoded = Buffer.from(
    JSON.stringify({ textBody: clippedText, attachments: kept, truncated: true }),
    'utf8',
  );
  while (encoded.byteLength > MAX_INBOX_TEXT_BYTES && kept.length > 0) {
    kept = kept.slice(0, Math.floor(kept.length / 2));
    encoded = Buffer.from(
      JSON.stringify({
        textBody: clippedText,
        attachments: kept,
        attachmentCount: event.attachments.length,
        truncated: true,
      }),
      'utf8',
    );
  }
  if (encoded.byteLength > MAX_INBOX_TEXT_BYTES) {
    return Buffer.from(
      JSON.stringify({
        textBody: null,
        attachments: [],
        attachmentCount: event.attachments.length,
        truncated: true,
      }),
      'utf8',
    );
  }
  return encoded;
}

export function inboxTextAadContext(connectionId: string, subject: string): string {
  return `${connectionId}:${shortSubjectDigest(subject)}`;
}

function senderLinkColumns(proof: ExtractedProof): {
  readonly kind: string;
  readonly contactUserId: string | null;
  readonly fromId: string | null;
  readonly userId: string | null;
} {
  if (proof.senderLink.kind === 'MAX_MINIAPP_HMAC') {
    return {
      kind: 'MAX_MINIAPP_HMAC',
      contactUserId: null,
      fromId: null,
      userId: proof.senderLink.userId,
    };
  }
  if (proof.senderLink.kind === 'MAX_BOT_HMAC') {
    return {
      kind: 'MAX_BOT_HMAC',
      contactUserId: null,
      fromId: null,
      userId: null,
    };
  }
  return {
    kind: 'SYNTHETIC',
    contactUserId: null,
    fromId: null,
    userId: null,
  };
}

export const AWAIT_CROSS_CONSENT_STEP_CODE = 'AWAIT_CROSS_CONSENT';

export type MaxPostConsentIntent = 'MAIN_MENU' | 'HISTORY' | 'INTAKE_BUILDER';

export interface MaxAwaitCrossConsentPayload {
  readonly pendingProof: P07ChannelProof;
  readonly nextIntent: MaxPostConsentIntent;
  readonly expectedBindingVersion: number;
}

export interface MaxStoredAwaitCrossConsent {
  readonly stateId: string;
  readonly stateVersion: number;
  readonly expiresAt: string;
  readonly payload: MaxAwaitCrossConsentPayload;
}

const SCRUB_AWAIT_CONSENT_SQL = `WITH active AS MATERIALIZED (
  SELECT id FROM foundation.channel_intake_builder_states
   WHERE id = $5::uuid AND connection_id = $1::uuid AND subject = $2::varchar
     AND state_version = $3::bigint AND submitted_at IS NULL
     AND step_code = '${AWAIT_CROSS_CONSENT_STEP_CODE}'
   FOR UPDATE
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM active)
  THEN foundation.channel_intake_builder_scrub_or_delete($1::uuid, $2::varchar, $3::bigint, $4::varchar)
  ELSE false END AS done`;

const SCRUB_ANY_BUILDER_STATE_SQL = `WITH active AS MATERIALIZED (
  SELECT id FROM foundation.channel_intake_builder_states
   WHERE id = $5::uuid AND connection_id = $1::uuid AND subject = $2::varchar
     AND state_version = $3::bigint AND submitted_at IS NULL
   FOR UPDATE
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM active)
  THEN foundation.channel_intake_builder_scrub_or_delete($1::uuid, $2::varchar, $3::bigint, $4::varchar)
  ELSE false END AS done`;

export class MaxInboxRepository {
  constructor(private readonly cipher: ChannelInlineCipher) {}

  /**
   * Вставка входящего события в `foundation.channel_inbox` с дедупликацией по
   * `(connection_id, dedupe_key)`. ПД (`proof` и `textBody`) шифруются inline-AEAD.
   */
  async acceptEvent(client: PoolClient, input: MaxInboxAcceptInput): Promise<MaxInboxAcceptResult> {
    const { event, metadata, admission } = input;
    const dedupeKey = dedupeKeyForMaxEvent(event, metadata);
    const inboxId = randomUUID();

    if (event.proof !== null && admission === undefined) {
      throw new Error('MAX inbox acceptEvent requires proof admission when proof is present');
    }
    const hasProof = event.proof !== null && admission !== undefined;
    const proofEnv = hasProof
      ? this.cipher.seal(
        'p07/channel-inbox/proof/v1',
        inboxProofAadContext(event.connectionId, event.subject),
        Buffer.from(event.proof.numberE164, 'utf8'),
      )
      : null;
    const senderLink = hasProof ? senderLinkColumns(event.proof) : null;

    const textBytes = encodeInboxTextPayload(event);
    const textEnv = textBytes !== null
      ? this.cipher.seal(
        'p07/channel-inbox/text/v1',
        inboxTextAadContext(event.connectionId, event.subject),
        textBytes,
      )
      : null;

    const receivedAt = hasProof ? admission.admission.receivedAt : event.receivedAt;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO foundation.channel_inbox (
         id, connection_id, environment, subject, chat_address, external_event_id,
         event_kind, dedupe_key, payload_sha256, received_at, state,
         proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
         proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
         proof_admission_id,
         sender_link_kind, sender_link_contact_user_id, sender_link_from_id, sender_link_user_id,
         text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag, text_aad_context
       )
       VALUES (
         $1::uuid, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
         $7::varchar, $8::varchar, $9::varchar, $10::timestamptz, 'RECEIVED',
         $11::varchar, $12::varchar, $13::bytea, $14::bytea, $15::bytea,
         $16::bytea, $17::varchar, $18::timestamptz, $19::timestamptz, $20::boolean,
         $21::uuid,
         $22::varchar, $23::varchar, $24::varchar, $25::varchar,
         $26::varchar, $27::bytea, $28::bytea, $29::bytea, $30::bytea, $31::varchar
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
        event.kind,
        dedupeKey,
        event.payloadSha256,
        receivedAt,
        hasProof ? event.proof.method : null,
        proofEnv?.keyId ?? null,
        proofEnv?.wrappedDek ?? null,
        proofEnv?.nonce ?? null,
        proofEnv?.ciphertext ?? null,
        proofEnv?.authTag ?? null,
        proofEnv?.aadContext ?? null,
        hasProof ? event.proof.issuedAt : null,
        hasProof ? admission.admission.validUntil : null,
        hasProof ? admission.admission.fresh : null,
        hasProof ? admission.admissionRecordId : null,
        senderLink?.kind ?? null,
        senderLink?.contactUserId ?? null,
        senderLink?.fromId ?? null,
        senderLink?.userId ?? null,
        textEnv?.keyId ?? null,
        textEnv?.wrappedDek ?? null,
        textEnv?.nonce ?? null,
        textEnv?.ciphertext ?? null,
        textEnv?.authTag ?? null,
        textEnv?.aadContext ?? null,
      ],
    );

    const row = inserted.rows[0];
    if (row !== undefined) {
      return { accepted: true, inboxId: row.id, dedupeKey };
    }
    const existing = await client.query<{ id: string; state: string }>(
      `SELECT id, state
         FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = $2::varchar
          FOR UPDATE SKIP LOCKED`,
      [event.connectionId, dedupeKey],
    );
    const existingRow = existing.rows[0];
    if (existingRow === undefined) {
      // Строка заблокирована другой активной транзакцией обработки этого же события.
      return { accepted: false, inboxId, dedupeKey };
    }
    if (existingRow.state === 'RECEIVED') {
      // Повторная доставка после сбоя Фазы 2 до markProcessedAndScrub: допускаем повторную обработку.
      return {
        accepted: true,
        inboxId: existingRow.id,
        dedupeKey,
      };
    }
    return {
      accepted: false,
      inboxId: existingRow.id,
      dedupeKey,
    };
  }

  /**
   * Переводит строку `channel_inbox` в `PROCESSED` / `IGNORED` и в той же транзакции
   * немедленно обнуляет все ПД-колонки (`proof_*`, `sender_link_*`, `text_*`) в `NULL` (`D106`).
   */
  async markProcessedAndScrub(
    client: PoolClient,
    inboxId: string,
    terminalState: MaxTerminalInboxState = 'PROCESSED',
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
        WHERE id = $1::uuid`,
      [inboxId, terminalState],
    );
  }

  /**
   * Записывает обратимое разрешение связи для `bot_started` (`ALLOWED`) или
   * `bot_stopped`/`dialog_removed` (`DENIED`) под `p07_endpoint_lock_key`,
   * никогда не переводя `channel_endpoints.state` в `'REVOKED'`.
   */
  async applyLifecyclePermission(
    client: PoolClient,
    input: {
      readonly connectionId: string;
      readonly subject: string;
      readonly updateType: 'bot_started' | 'bot_stopped' | 'dialog_removed';
      readonly timestampMs: number;
      readonly inboxId?: string | null | undefined;
    },
  ): Promise<{ readonly applied: boolean; readonly endpointId: string; readonly event?: EndpointPermissionEventResult }> {
    const endpoint = await ensureChannelEndpoint(client, {
      connectionId: input.connectionId,
      subject: input.subject,
    });
    const permissionState = input.updateType === 'bot_started' ? 'ALLOWED' : 'DENIED';
    const sourceKind = input.updateType === 'bot_started' ? 'WEBHOOK_ALLOW' : 'WEBHOOK_DENY';
    try {
      const event = await recordEndpointPermissionEvent(client, {
        connectionId: input.connectionId,
        endpointId: endpoint.endpointId,
        subject: input.subject,
        permissionState,
        sourceKind,
        sourceEpochMs: BigInt(input.timestampMs),
        occurredAt: new Date(input.timestampMs),
        inboxId: input.inboxId ?? null,
      });
      return { applied: true, endpointId: endpoint.endpointId, event };
    } catch (error) {
      if (error instanceof ChannelEndpointError && error.code === 'STALE_OR_DUPLICATE_EVENT') {
        return { applied: false, endpointId: endpoint.endpointId };
      }
      throw error;
    }
  }

  /**
   * Сохраняет зашифрованный `P07ChannelProof` и `nextIntent` на время прохождения экрана
   * `CROSS_CHANNEL_CONSENT` (после того, как `channel_inbox` уже затёрт по `D106`, `MAX-01`).
   */
  async saveAwaitCrossConsentState(
    client: PoolClient,
    input: {
      readonly connectionId: string;
      readonly subject: string;
      readonly payload: MaxAwaitCrossConsentPayload;
      readonly now?: Date | undefined;
    },
  ): Promise<{ readonly stateId: string; readonly stateVersion: number; readonly expiresAt: string }> {
    const now = input.now ?? new Date();
    const fifteenMinLater = now.getTime() + 15 * 60_000;
    const proofValidUntilMs = Date.parse(input.payload.pendingProof.admission.validUntil);
    const expiresAtMs = Number.isFinite(proofValidUntilMs)
      ? Math.min(fifteenMinLater, proofValidUntilMs)
      : fifteenMinLater;
    if (expiresAtMs <= now.getTime()) {
      throw new Error('Cannot persist await cross-consent state for an already expired proof');
    }
    const expiresAt = new Date(expiresAtMs).toISOString();

    const envelope = this.cipher.sealJson(
      'p07/channel-builder/v1',
      builderAadContext(input.connectionId, input.subject),
      input.payload,
    );

    const stateId = randomUUID();
    const { rows: [row] } = await client.query<{ id: string; state_version: string }>(
      `INSERT INTO foundation.channel_intake_builder_states AS builder
         (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag,
          aad_context, state_version, expires_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::varchar, NULL, '${AWAIT_CROSS_CONSENT_STEP_CODE}',
               $4::varchar, $5::bytea, $6::bytea, $7::bytea, $8::bytea, $9::varchar,
               1, $10::timestamptz, $11::timestamptz)
       ON CONFLICT (connection_id, subject) WHERE submitted_at IS NULL DO UPDATE
         SET draft_id = NULL,
             step_code = '${AWAIT_CROSS_CONSENT_STEP_CODE}',
             key_id = excluded.key_id,
             wrapped_dek = excluded.wrapped_dek,
             nonce = excluded.nonce,
             ciphertext = excluded.ciphertext,
             auth_tag = excluded.auth_tag,
             aad_context = excluded.aad_context,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at,
             state_version = builder.state_version + 1
       RETURNING id, state_version::text AS state_version`,
      [
        stateId,
        input.connectionId,
        input.subject,
        envelope.keyId,
        envelope.wrappedDek,
        envelope.nonce,
        envelope.ciphertext,
        envelope.authTag,
        envelope.aadContext,
        expiresAt,
        now.toISOString(),
      ],
    );
    if (row === undefined) {
      throw new Error('Failed to persist await cross-consent state');
    }
    return {
      stateId: row.id,
      stateVersion: Number.parseInt(row.state_version, 10),
      expiresAt,
    };
  }

  /** Читает активное зашифрованное состояние `AWAIT_CROSS_CONSENT` (если не истекло). */
  async loadAwaitCrossConsentState(
    client: PoolClient,
    input: { readonly connectionId: string; readonly subject: string; readonly now?: Date | undefined },
  ): Promise<MaxStoredAwaitCrossConsent | null> {
    const nowIso = (input.now ?? new Date()).toISOString();
    const { rows: [row] } = await client.query<{
      id: string;
      state_version: string;
      expires_at: Date;
      key_id: string | null;
      wrapped_dek: Buffer | null;
      nonce: Buffer | null;
      ciphertext: Buffer | null;
      auth_tag: Buffer | null;
      aad_context: string | null;
    }>(
      `SELECT id, state_version::text AS state_version, expires_at,
              key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
         FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid
          AND subject = $2::varchar
          AND step_code = '${AWAIT_CROSS_CONSENT_STEP_CODE}'
          AND submitted_at IS NULL
          AND expires_at > $3::timestamptz`,
      [input.connectionId, input.subject, nowIso],
    );
    if (!row || !row.key_id || !row.wrapped_dek || !row.nonce || !row.ciphertext || !row.auth_tag || !row.aad_context) {
      return null;
    }
    const envelope: ChannelInlineEnvelope = {
      keyId: row.key_id,
      wrappedDek: row.wrapped_dek,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      authTag: row.auth_tag,
      aadContext: row.aad_context,
    };
    const rawDecoded = this.cipher.openJson(
      'p07/channel-builder/v1',
      builderAadContext(input.connectionId, input.subject),
      envelope,
    );
    const decoded = decodeAwaitCrossConsentPayload(rawDecoded, input.connectionId, input.subject);

    return {
      stateId: row.id,
      stateVersion: Number.parseInt(row.state_version, 10),
      expiresAt: row.expires_at.toISOString(),
      payload: decoded,
    };
  }

  /** Немедленно затирает состояние `AWAIT_CROSS_CONSENT` через `channel_intake_builder_scrub_or_delete`. */
  async scrubAwaitCrossConsentState(
    client: PoolClient,
    input: {
      readonly connectionId: string;
      readonly subject: string;
      readonly expectedId: string;
      readonly expectedVersion: number;
      readonly mode?: 'SCRUB' | 'DELETE' | undefined;
    },
  ): Promise<boolean> {
    const { rows: [row] } = await client.query<{ done: boolean }>(SCRUB_AWAIT_CONSENT_SQL, [
      input.connectionId,
      input.subject,
      String(input.expectedVersion),
      input.mode ?? 'SCRUB',
      input.expectedId,
    ]);
    return row?.done === true;
  }

  /**
   * Затирает просроченное (по TTL / `proof.admission.validUntil`) зашифрованное состояние
   * `channel_intake_builder_states` (`AWAIT_CROSS_CONSENT` или черновик `А2`) через
   * `foundation.channel_intake_builder_scrub_or_delete(..., 'SCRUB')` (D106 / MAX-01).
   */
  async scrubExpiredBuilderState(
    client: PoolClient,
    input: { readonly connectionId: string; readonly subject: string; readonly now?: Date | undefined },
  ): Promise<boolean> {
    const nowIso = (input.now ?? new Date()).toISOString();
    const { rows: [expired] } = await client.query<{ id: string; state_version: string }>(
      `SELECT id, state_version::text AS state_version
         FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid
          AND subject = $2::varchar
          AND submitted_at IS NULL
          AND expires_at <= $3::timestamptz
          FOR UPDATE`,
      [input.connectionId, input.subject, nowIso],
    );
    if (expired === undefined) {
      return false;
    }
    const { rows: [row] } = await client.query<{ done: boolean }>(SCRUB_ANY_BUILDER_STATE_SQL, [
      input.connectionId,
      input.subject,
      expired.state_version,
      'SCRUB',
      expired.id,
    ]);
    return row?.done === true;
  }
}

const VALID_POST_CONSENT_INTENTS = new Set<MaxPostConsentIntent>([
  'MAIN_MENU',
  'HISTORY',
  'INTAKE_BUILDER',
]);

function decodeAwaitCrossConsentPayload(
  raw: unknown,
  expectedConnectionId: string,
  expectedSubject: string,
): MaxAwaitCrossConsentPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Malformed AWAIT_CROSS_CONSENT payload');
  }
  const record = raw as Record<string, unknown>;
  const nextIntent = record['nextIntent'];
  if (typeof nextIntent !== 'string' || !VALID_POST_CONSENT_INTENTS.has(nextIntent as MaxPostConsentIntent)) {
    throw new Error('Malformed AWAIT_CROSS_CONSENT nextIntent');
  }
  const expectedBindingVersion = record['expectedBindingVersion'];
  if (typeof expectedBindingVersion !== 'number' || !Number.isSafeInteger(expectedBindingVersion) || expectedBindingVersion < 1) {
    throw new Error('Malformed AWAIT_CROSS_CONSENT expectedBindingVersion');
  }
  const pendingProof = decodeP07ChannelProof(record['pendingProof']);
  if (
    pendingProof.provider !== 'MAX'
    || pendingProof.connectionId.toLowerCase() !== expectedConnectionId.toLowerCase()
    || pendingProof.subject !== expectedSubject
  ) {
    throw new Error('Mismatched AWAIT_CROSS_CONSENT pendingProof scope');
  }
  return {
    pendingProof,
    nextIntent: nextIntent as MaxPostConsentIntent,
    expectedBindingVersion,
  };
}

/** Создаёт коалесцер альбомов фото с окном `800–1000 мс` поверх `MediaCoalescer`. */
export function createMaxMediaCoalescer(options: {
  readonly windowMs?: number | undefined;
  readonly timers?: MediaCoalescerTimers | undefined;
  readonly onFlush: MediaCoalescerOptions['onFlush'];
  readonly onError?: MediaCoalescerOptions['onError'];
}): MediaCoalescer {
  const rawRequested = options.windowMs ?? MEDIA_COALESCE_DEFAULT_MS;
  const requested = Number.isFinite(rawRequested) ? Math.round(rawRequested) : MEDIA_COALESCE_DEFAULT_MS;
  const clamped = Math.min(MEDIA_COALESCE_MAX_MS, Math.max(MEDIA_COALESCE_MIN_MS, requested));
  return new MediaCoalescer({
    windowMs: clamped,
    timers: options.timers,
    onFlush: options.onFlush,
    onError: options.onError,
  });
}

export async function withTx<T>(
  pool: Pick<Pool, 'connect'>,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}
