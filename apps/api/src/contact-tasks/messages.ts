/**
 * P07-05b · Request messages (`ListClientMessages`, `SendClientMessage`,
 * `ListStaffMessages`, `SendStaffMessage`) and `REQUEST_INQUIRY` task linking
 * (docs/P07-05-CONTRACT.md §4.6, §5.1, §5.1.1, §8; docs/P07-05-AUDIT.md E7, Round 7).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  MessageAuthorKind,
  MessageVisibility,
  P07ChannelContext,
  RequestMessage,
} from '@fixlevelup/p03-contracts/p07';
import { recordAuditInTx, type HistoryAuditPort } from '../history/access/audit.js';
import { authorizeClientRead, peekReaderIdentity, type AuthorizedRequestAccess } from '../history/access/authorize.js';
import type { RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import { canonicalJson } from '../infrastructure/admission/proof.js';
import { computeCardCommandETag, openClientHandle } from '../requests/crypto/client-handle.js';
import type { KeyringConfig } from '../requests/crypto/keyring.js';
import { idempotencyHmac, verifyIdempotencyHmac } from '../requests/crypto/payload-cipher.js';
import type { StaffCapabilityPort } from '../requests/identity/api.js';
import { deny, RequestFailure } from '../requests/intake/errors.js';
import { readRequestBasis } from '../requests/registry/basis.js';
import { openMessagePayload, sealMessagePayload } from './envelope.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const MAX_MESSAGE_CHARS = 2000;

export interface ClientMessagePorts {
  readonly ring: KeyringConfig;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
}

export interface StaffMessagePorts {
  readonly ring: KeyringConfig;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly staffCapability: StaffCapabilityPort;
  readonly audit: HistoryAuditPort;
}

interface MessagePayloadRow {
  readonly id: string;
  readonly request_id: string;
  readonly visibility: MessageVisibility;
  readonly author_kind: MessageAuthorKind;
  readonly request_version: number;
  readonly created_at: string;
  readonly key_id: string;
  readonly wrapped_dek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly auth_tag: Buffer;
  readonly aad_context: string;
}

interface PriorMessageRow {
  readonly id: string;
  readonly request_version: number;
  readonly key_id: string;
  readonly fingerprint: Buffer;
}

/**
 * Validates and normalizes message text: replaces `\r\n` with `\n`, normalizes
 * to NFC, trims outer whitespace, and rejects empty text, >2000 characters, or
 * forbidden control characters (`< 32` except `\t` and `\n`, and `127`).
 */
export function validateMessageText(text: string): string {
  if (typeof text !== 'string') {
    return deny('INVALID_REQUEST');
  }
  const normalized = text.replaceAll('\r\n', '\n').normalize('NFC').trim();
  let length = 0;
  for (const character of normalized) {
    const code = character.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127 || ++length > MAX_MESSAGE_CHARS) {
      return deny('INVALID_REQUEST');
    }
  }
  if (length === 0) {
    return deny('INVALID_REQUEST');
  }
  return normalized;
}

async function runMessageTx<T>(
  pool: Pick<Pool, 'connect'>,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect().catch(() => deny('NOT_READY'));
  let commit = false;
  let discard = false;
  try {
    await client.query('BEGIN').catch((error: unknown) => {
      discard = true;
      throw error;
    });
    let result: T;
    try {
      await client.query('SET LOCAL synchronous_commit = on');
      result = await work(client);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
      throw error;
    }
    commit = true;
    if ((await client.query('COMMIT')).command !== 'COMMIT') {
      discard = true;
      return deny('NOT_READY');
    }
    return result;
  } catch (error) {
    if (commit) {
      discard = true;
    }
    if (error instanceof RequestFailure) {
      throw error;
    }
    return deny('NOT_READY');
  } finally {
    client.release(discard);
  }
}

async function readDbNowMs(client: PoolClient): Promise<number> {
  const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
    'SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms',
  );
  return clockRow?.now_ms ?? Date.now();
}

async function authorizeClientMessageAccess(
  client: PoolClient,
  ports: Pick<ClientMessagePorts, 'ring' | 'gate'>,
  context: P07ChannelContext,
  requestHandle: string,
): Promise<AuthorizedRequestAccess> {
  await ports.gate.assertRuntimeReady(client);
  const readerHint = await peekReaderIdentity(client, context);
  const dbNowMs = await readDbNowMs(client);

  let opened;
  try {
    opened = openClientHandle(
      ports.ring,
      requestHandle,
      {
        readerIdentityId: readerHint.identityId,
        readerEndpointId: readerHint.endpointId,
        purpose: 'CARD_READ',
      },
      dbNowMs,
    );
  } catch (error) {
    if (error instanceof RequestFailure) { throw error; }
    return deny('NOT_FOUND');
  }

  const auth = await authorizeClientRead(client, ports.gate, {
    context,
    requestId: opened.requestId,
    mode: 'READ',
    requestLock: 'SHARE',
  });

  if (
    auth.reader.endpointId !== readerHint.endpointId
    || auth.reader.identityId !== readerHint.identityId
    || auth.ownerIdentityId !== opened.ownerIdentityId
    || auth.accessEpoch !== opened.accessEpoch
  ) {
    return deny('NOT_FOUND');
  }

  if (auth.accessBasisKind !== 'OWN' && !auth.settings.messagesVisible) {
    return deny('NOT_FOUND');
  }

  return auth;
}

async function lockMessageIdempotency(
  client: PoolClient,
  requestId: string,
  principal: string,
  idempotencyKey: string,
): Promise<void> {
  await client.query(
    'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))',
    [`p07_msg:${requestId}:${principal}:${idempotencyKey}`],
  );
}

async function findPriorMessage(
  client: PoolClient,
  requestId: string,
  principal: string,
  idempotencyKey: string,
): Promise<PriorMessageRow | undefined> {
  const { rows: [prior] } = await client.query<PriorMessageRow>(
    `SELECT id, request_version, key_id, fingerprint
       FROM foundation.request_messages
      WHERE request_id = $1::uuid
        AND principal = $2
        AND idempotency_key = $3::uuid`,
    [requestId, principal, idempotencyKey],
  );
  return prior;
}

function assertReplayFingerprint(
  ring: KeyringConfig,
  prior: PriorMessageRow,
  namespace: string,
  canonicalIntent: string,
): void {
  let ok: boolean;
  try {
    ok = verifyIdempotencyHmac({
      ring,
      keyId: prior.key_id,
      namespace,
      canonicalIntent,
      digest: prior.fingerprint,
    });
  } catch {
    return deny('NOT_READY');
  }
  if (!ok) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
}

function decryptMessageRows(
  ring: KeyringConfig,
  environment: string,
  rows: readonly MessagePayloadRow[],
): RequestMessage[] {
  return rows.map((row) => {
    let body: string;
    try {
      body = openMessagePayload(
        ring,
        { environment, requestId: row.request_id, messageId: row.id },
        {
          keyId: row.key_id,
          wrappedDek: row.wrapped_dek,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          authTag: row.auth_tag,
          aadContext: row.aad_context,
        },
      );
    } catch {
      return deny('NOT_READY');
    }
    return {
      id: row.id,
      requestId: row.request_id,
      visibility: row.visibility,
      authorKind: row.author_kind,
      requestVersion: row.request_version,
      createdAt: row.created_at,
      body,
    };
  });
}

async function loadMessageRows(
  client: PoolClient,
  requestId: string,
  clientOnly: boolean,
): Promise<readonly MessagePayloadRow[]> {
  const visibilityClause = clientOnly ? "AND m.visibility = 'CLIENT'" : '';
  const { rows } = await client.query<MessagePayloadRow>(
    `SELECT m.id,
            m.request_id,
            m.visibility,
            m.author_kind,
            m.request_version,
            to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            p.key_id,
            p.wrapped_dek,
            p.nonce,
            p.ciphertext,
            p.auth_tag,
            p.aad_context
       FROM foundation.request_messages m
       JOIN foundation.request_message_payloads p ON p.message_id = m.id
      WHERE m.request_id = $1::uuid
        ${visibilityClause}
      ORDER BY m.created_at ASC, m.id ASC`,
    [requestId],
  );
  return rows;
}

async function findOpenRequestInquiryTask(
  client: PoolClient,
  identityId: string,
  requestId: string,
): Promise<string | undefined> {
  const { rows: [row] } = await client.query<{ id: string }>(
    `SELECT id
       FROM foundation.callback_requests
      WHERE identity_id = $1::uuid
        AND request_id = $2::uuid
        AND kind = 'REQUEST_INQUIRY'
        AND state IN ('OPEN', 'ASSIGNED')
      FOR UPDATE`,
    [identityId, requestId],
  );
  return row?.id;
}

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  if ((error as { code?: unknown }).code !== '23505') {
    return false;
  }
  if (constraint === undefined) {
    return true;
  }
  return (error as { constraint?: unknown }).constraint === constraint;
}

async function linkOrCreateRequestInquiryTask(
  client: PoolClient,
  params: {
    readonly auth: AuthorizedRequestAccess;
    readonly cityId: string;
    readonly messageId: string;
    readonly correlationId: string;
    readonly hmacKeyId: string;
    readonly hmacDigest: Buffer;
  },
): Promise<string> {
  const { auth } = params;
  let taskId = await findOpenRequestInquiryTask(client, auth.reader.identityId, auth.requestId);
  let linkKind: 'CREATED_TASK' | 'ATTACHED_TO_OPEN_TASK' = 'ATTACHED_TO_OPEN_TASK';

  if (taskId === undefined) {
    const candidateTaskId = randomUUID();
    await client.query('SAVEPOINT p07_create_inquiry_task');
    try {
      const taskAuditId = await recordAuditInTx(client, 'P07_CREATE_CONTACT_TASK', params.correlationId, {
        taskId: candidateTaskId,
        kind: 'REQUEST_INQUIRY',
        requestId: auth.requestId,
        identityId: auth.reader.identityId,
        endpointId: auth.reader.endpointId,
        cityId: params.cityId,
        messageId: params.messageId,
      });
      await client.query(
        `INSERT INTO foundation.callback_requests (
           id, kind, identity_id, request_id, endpoint_id, binding_id,
           city_id, city_source,
           correlation_id, audit_id, idempotency_key, fingerprint_key_id, fingerprint
         ) VALUES (
           $1::uuid, 'REQUEST_INQUIRY', $2::uuid, $3::uuid, $4::uuid, $5::uuid,
           $6::uuid, 'REQUEST',
           $7::uuid, $8::uuid, $9::uuid, $10, $11
         )`,
        [
          candidateTaskId,
          auth.reader.identityId,
          auth.requestId,
          auth.reader.endpointId,
          auth.reader.bindingId,
          params.cityId,
          params.correlationId,
          taskAuditId,
          params.messageId,
          params.hmacKeyId,
          params.hmacDigest,
        ],
      );
      await client.query('RELEASE SAVEPOINT p07_create_inquiry_task');
      taskId = candidateTaskId;
      linkKind = 'CREATED_TASK';
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT p07_create_inquiry_task');
      await client.query('RELEASE SAVEPOINT p07_create_inquiry_task');
      if (!isUniqueViolation(error, 'callback_requests_open_request_inquiry_key')) {
        throw error;
      }
      taskId = await findOpenRequestInquiryTask(client, auth.reader.identityId, auth.requestId);
      if (taskId === undefined) {
        return deny('CONFLICT');
      }
      linkKind = 'ATTACHED_TO_OPEN_TASK';
    }
  }

  await client.query(
    `INSERT INTO foundation.request_message_tasks (
       id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'REQUEST_INQUIRY', $6)`,
    [randomUUID(), params.messageId, taskId, auth.requestId, auth.reader.identityId, linkKind],
  );
  return taskId;
}

/**
 * Lists `visibility = 'CLIENT'` messages for a request accessible to the channel
 * reader, writing a synchronous separate-connection audit before decrypting (§5.1).
 */
export async function listClientMessages(
  client: PoolClient,
  ports: ClientMessagePorts,
  input: { readonly context: P07ChannelContext; readonly requestHandle: string },
): Promise<RequestMessage[]> {
  const auth = await authorizeClientMessageAccess(client, ports, input.context, input.requestHandle);
  const rows = await loadMessageRows(client, auth.requestId, true);

  await ports.audit.record('P07_READ_CLIENT_MESSAGES', randomUUID(), {
    requestId: auth.requestId,
    readerIdentityId: auth.reader.identityId,
    readerEndpointId: auth.reader.endpointId,
    accessBasisKind: auth.accessBasisKind,
    messageCount: rows.length,
  });

  return decryptMessageRows(ports.ring, ports.environment, rows);
}

/**
 * Sends a client message on a request, checking idempotent replay before `If-Match`
 * version mismatch (`412`) and linking or creating a `REQUEST_INQUIRY` task (§5.1, §5.1.1).
 */
export async function sendClientMessage(
  pool: Pick<Pool, 'connect'>,
  ports: ClientMessagePorts,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly ifMatch: string | undefined;
    readonly text: string;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  },
): Promise<{
  readonly messageId: string;
  readonly taskId: string;
  readonly replayed: boolean;
  readonly requestVersion: number;
}> {
  return runMessageTx(pool, async (client) => {
    const auth = await authorizeClientMessageAccess(client, ports, input.context, input.requestHandle);

    if (auth.accessBasisKind !== 'OWN' && !(auth.accessBasisKind === 'GROUP' && auth.settings.manageAllowed)) {
      return deny('FORBIDDEN');
    }

    if (input.ifMatch === undefined) {
      return deny('PRECONDITION_REQUIRED');
    }

    const principal = `C:${auth.reader.endpointId}`;
    const namespace = `SendClientMessage:${principal}:${auth.requestId}`;
    const trimmedText = typeof input.text === 'string' ? input.text.trim() : '';
    const canonicalIntent = canonicalJson({
      operation: 'SendClientMessage',
      idempotencyKey: input.idempotencyKey,
      requestId: auth.requestId,
      ifMatch: input.ifMatch,
      text: trimmedText,
    });

    if (UUID_RE.test(input.idempotencyKey)) {
      await lockMessageIdempotency(client, auth.requestId, principal, input.idempotencyKey);
      const prior = await findPriorMessage(client, auth.requestId, principal, input.idempotencyKey);
      if (prior) {
        if (input.invalidBody) {
          return deny('IDEMPOTENCY_KEY_REUSED');
        }
        assertReplayFingerprint(ports.ring, prior, namespace, canonicalIntent);
        const { rows: [taskLink] } = await client.query<{ callback_request_id: string }>(
          `SELECT callback_request_id
             FROM foundation.request_message_tasks
            WHERE message_id = $1::uuid
            LIMIT 1`,
          [prior.id],
        );
        if (!taskLink) {
          return deny('NOT_READY');
        }
        return {
          messageId: prior.id,
          taskId: taskLink.callback_request_id,
          replayed: true,
          requestVersion: prior.request_version,
        };
      }
    }

    const currentETag = computeCardCommandETag({
      compositionVersion: auth.compositionVersion,
      visibilityVersion: auth.visibilityVersion,
      requestRowVersion: auth.requestRowVersion,
    });
    if (input.ifMatch !== currentETag) {
      return deny('PRECONDITION_FAILED');
    }

    if (!UUID_RE.test(input.idempotencyKey) || input.invalidBody) {
      return deny('INVALID_REQUEST');
    }
    const text = validateMessageText(input.text);

    const { rows: [reqRow] } = await client.query<{ city_id: string }>(
      'SELECT city_id FROM foundation.requests WHERE id = $1::uuid',
      [auth.requestId],
    );
    if (!reqRow) {
      return deny('NOT_FOUND');
    }

    const messageId = randomUUID();
    const correlationId = randomUUID();
    const hmac = idempotencyHmac({ ring: ports.ring, namespace, canonicalIntent });

    let sealed;
    try {
      sealed = sealMessagePayload(
        ports.ring,
        { environment: ports.environment, requestId: auth.requestId, messageId },
        text,
      );
    } catch {
      return deny('NOT_READY');
    }

    const auditId = await recordAuditInTx(client, 'P07_SEND_CLIENT_MESSAGE', correlationId, {
      requestId: auth.requestId,
      messageId,
      readerIdentityId: auth.reader.identityId,
      readerEndpointId: auth.reader.endpointId,
      accessBasisKind: auth.accessBasisKind,
      requestVersion: auth.requestRowVersion,
    });

    await client.query(
      `INSERT INTO foundation.request_messages (
         id, request_id, visibility, author_kind, principal,
         author_identity_id, author_endpoint_id, author_staff_id,
         request_version, correlation_id, idempotency_key, key_id, fingerprint, audit_id
       ) VALUES (
         $1::uuid, $2::uuid, 'CLIENT', 'C', $3,
         $4::uuid, $5::uuid, NULL,
         $6, $7::uuid, $8::uuid, $9, $10, $11::uuid
       )`,
      [
        messageId,
        auth.requestId,
        principal,
        auth.reader.identityId,
        auth.reader.endpointId,
        auth.requestRowVersion,
        correlationId,
        input.idempotencyKey,
        hmac.keyId,
        hmac.digest,
        auditId,
      ],
    );

    await client.query(
      `INSERT INTO foundation.request_message_payloads (
         id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        messageId,
        sealed.keyId,
        sealed.wrappedDek,
        sealed.nonce,
        sealed.ciphertext,
        sealed.authTag,
        sealed.aadContext,
      ],
    );

    const taskId = await linkOrCreateRequestInquiryTask(client, {
      auth,
      cityId: reqRow.city_id,
      messageId,
      correlationId,
      hmacKeyId: hmac.keyId,
      hmacDigest: hmac.digest,
    });

    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    return {
      messageId,
      taskId,
      replayed: false,
      requestVersion: auth.requestRowVersion,
    };
  });
}

async function authorizeStaffMessageRequest(
  client: PoolClient,
  staffCapability: StaffCapabilityPort,
  staffId: string,
  requestId: string,
): Promise<{ readonly city_id: string; readonly row_version: number }> {
  if (!UUID_RE.test(requestId) || !UUID_RE.test(staffId)) {
    return deny('NOT_FOUND');
  }
  const { rows: [reqRow] } = await client.query<{ city_id: string; row_version: number }>(
    'SELECT city_id, row_version FROM foundation.requests WHERE id = $1::uuid FOR SHARE',
    [requestId],
  );
  if (!reqRow) {
    return deny('NOT_FOUND');
  }
  if (!(await staffCapability.permits(client, { staffId, cityId: reqRow.city_id, capability: 'requests.read' }))) {
    return deny('NOT_FOUND');
  }
  await readRequestBasis(client, requestId, false, true);
  return reqRow;
}

/**
 * Lists all messages (`CLIENT` and `INTERNAL`) for a request for an authorized staff member (D97).
 */
export async function listStaffMessages(
  client: PoolClient,
  ports: StaffMessagePorts,
  input: { readonly staffId: string; readonly requestId: string },
): Promise<RequestMessage[]> {
  await ports.gate.assertRuntimeReady(client);
  await authorizeStaffMessageRequest(client, ports.staffCapability, input.staffId, input.requestId);
  const rows = await loadMessageRows(client, input.requestId, false);

  const { audit } = ports as { readonly audit?: HistoryAuditPort };
  if (!audit) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
  await audit.record('P07_READ_STAFF_MESSAGES', randomUUID(), {
    requestId: input.requestId,
    staffId: input.staffId,
    messageCount: rows.length,
  });

  return decryptMessageRows(ports.ring, ports.environment, rows);
}

/**
 * Sends a staff message (`CLIENT` or `INTERNAL`) on a request, checking replay before
 * `expectedVersion` (`412`) and emitting `P07_CLIENT_MESSAGE` outbox event for `CLIENT` visibility.
 */
export async function sendStaffMessage(
  pool: Pick<Pool, 'connect'>,
  ports: StaffMessagePorts,
  input: {
    readonly staffId: string;
    readonly requestId: string;
    readonly text: string;
    readonly visibility: MessageVisibility;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
    readonly preconditionRequired?: boolean;
  },
): Promise<{
  readonly messageId: string;
  readonly replayed: boolean;
  readonly requestVersion: number;
}> {
  return runMessageTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    const reqRow = await authorizeStaffMessageRequest(
      client,
      ports.staffCapability,
      input.staffId,
      input.requestId,
    );

    const visibility: string = input.visibility;
    const validShape =
      !input.invalidBody
      && !input.preconditionRequired
      && (visibility === 'CLIENT' || visibility === 'INTERNAL')
      && Number.isSafeInteger(input.expectedVersion)
      && input.expectedVersion >= 1;

    const principal = `STAFF:${input.staffId}`;
    const namespace = `SendStaffMessage:${principal}:${input.requestId}`;
    const trimmedText = typeof input.text === 'string' ? input.text.trim() : '';
    const canonicalIntent = canonicalJson({
      operation: 'SendStaffMessage',
      idempotencyKey: input.idempotencyKey,
      requestId: input.requestId,
      visibility: input.visibility,
      expectedVersion: input.expectedVersion,
      text: trimmedText,
    });

    if (UUID_RE.test(input.idempotencyKey)) {
      await lockMessageIdempotency(client, input.requestId, principal, input.idempotencyKey);
      const prior = await findPriorMessage(client, input.requestId, principal, input.idempotencyKey);
      if (prior) {
        if (!validShape) {
          return deny('IDEMPOTENCY_KEY_REUSED');
        }
        assertReplayFingerprint(ports.ring, prior, namespace, canonicalIntent);
        return {
          messageId: prior.id,
          replayed: true,
          requestVersion: prior.request_version,
        };
      }
    }

    if (input.preconditionRequired) {
      return deny('PRECONDITION_REQUIRED');
    }

    if (Number.isSafeInteger(input.expectedVersion) && input.expectedVersion >= 1 && input.expectedVersion !== reqRow.row_version) {
      return deny('PRECONDITION_FAILED');
    }

    if (!UUID_RE.test(input.idempotencyKey) || !validShape) {
      return deny('INVALID_REQUEST');
    }
    const text = validateMessageText(input.text);

    const messageId = randomUUID();
    const correlationId = randomUUID();
    const hmac = idempotencyHmac({ ring: ports.ring, namespace, canonicalIntent });

    let sealed;
    try {
      sealed = sealMessagePayload(
        ports.ring,
        { environment: ports.environment, requestId: input.requestId, messageId },
        text,
      );
    } catch {
      return deny('NOT_READY');
    }

    const auditId = await recordAuditInTx(client, 'P07_SEND_STAFF_MESSAGE', correlationId, {
      requestId: input.requestId,
      messageId,
      staffId: input.staffId,
      visibility: input.visibility,
      requestVersion: reqRow.row_version,
    });

    await client.query(
      `INSERT INTO foundation.request_messages (
         id, request_id, visibility, author_kind, principal,
         author_identity_id, author_endpoint_id, author_staff_id,
         request_version, correlation_id, idempotency_key, key_id, fingerprint, audit_id
       ) VALUES (
         $1::uuid, $2::uuid, $3, 'STAFF', $4,
         NULL, NULL, $5::uuid,
         $6, $7::uuid, $8::uuid, $9, $10, $11::uuid
       )`,
      [
        messageId,
        input.requestId,
        input.visibility,
        principal,
        input.staffId,
        reqRow.row_version,
        correlationId,
        input.idempotencyKey,
        hmac.keyId,
        hmac.digest,
        auditId,
      ],
    );

    await client.query(
      `INSERT INTO foundation.request_message_payloads (
         id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        messageId,
        sealed.keyId,
        sealed.wrappedDek,
        sealed.nonce,
        sealed.ciphertext,
        sealed.authTag,
        sealed.aadContext,
      ],
    );

    if (input.visibility === 'CLIENT') {
      await client.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, 'P07_CLIENT_MESSAGE', $3::jsonb)`,
        [randomUUID(), messageId, JSON.stringify({ messageId })],
      );
    }

    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    return {
      messageId,
      replayed: false,
      requestVersion: reqRow.row_version,
    };
  });
}
