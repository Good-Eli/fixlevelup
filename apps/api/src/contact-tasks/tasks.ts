/**
 * P07-05b · Contact tasks (general inquiries, callbacks, city routing, staff queue)
 * (docs/P07-05-CONTRACT.md §4.6, §5.2, §5.3, §5.4, §5.5, §7, §8;
 *  docs/P07-05-AUDIT.md E4, E5, P1).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { recordAuditInTx, type HistoryAuditPort } from '../history/access/audit.js';
import {
  activeBindingCrossBasisSql,
  authorizeClientRead,
  peekReaderIdentity,
  type AuthorizedReaderContext,
} from '../history/access/authorize.js';
import type { RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import { canonicalJson } from '../infrastructure/admission/proof.js';
import {
  assertConnectionLocksCover,
  ConnectionSetExpandedError,
  gatherIdentityScope,
  lockChannelEndpointsShare,
  lockEndpointBindingsAndPeriodsShare,
  lockGroupScopeShare,
  lockIdentitiesExclusive,
  lockRequestShare,
  withStableConnectionLocks,
} from '../notifications/locks.js';
import { openClientHandle } from '../requests/crypto/client-handle.js';
import type { KeyringConfig } from '../requests/crypto/keyring.js';
import {
  idempotencyHmac,
  openManagedPayload,
  verifyIdempotencyHmac,
} from '../requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../requests/crypto/payload-key-directory.js';
import type { StaffCapabilityPort } from '../requests/identity/api.js';
import { deny, RequestFailure } from '../requests/intake/errors.js';
import { staffEvidenceLive, type StaffEvidence, type StaffEvidencePort } from '../requests/intake/basis.js';
import { readConnectionGate } from '../requests/intake/channel-availability.js';
import { currentChannelPolicy } from '../requests/intake/channel-policy.js';
import { channelBasisSql, formBasisSql, readRequestBasis, requestBasisSql } from '../requests/registry/basis.js';
import { registryBasisJoins } from '../requests/registry/store.js';
import {
  openInquiryPayload,
  openInquiryReply,
  openMessagePayload,
  sealInquiryPayload,
  sealInquiryReply,
} from './envelope.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const IDEM_NAMESPACE = 'p07-contact-task';
const MAX_TEXT_CHARS = 2000;

export type ContactTaskKind = 'CALLBACK' | 'GENERAL_INQUIRY' | 'REQUEST_INQUIRY';
export type ContactTaskState = 'OPEN' | 'ASSIGNED' | 'CLOSED' | 'CANCELLED';
export type CityRoutingSource = 'REQUEST' | 'LAST_REQUEST' | 'CLIENT_CHOICE';
export type CallbackOutcome = 'REACHED' | 'NOT_REACHED' | 'DUPLICATE';
export type InquiryOutcome = 'ANSWERED' | 'DUPLICATE';
export type ContactTaskOutcome = CallbackOutcome | InquiryOutcome;
export type ReplyDeliveryState = 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';

interface ContactTaskFields {
  readonly id: string;
  readonly identityId: string;
  readonly endpointId: string;
  readonly cityId: string;
  readonly citySource: CityRoutingSource;
  readonly state: ContactTaskState;
  readonly assigneeStaffId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export type ContactTask = ContactTaskFields & (
  | { readonly kind: 'CALLBACK'; readonly requestId: string | null; readonly callPolicyOverride: boolean }
  | { readonly kind: 'GENERAL_INQUIRY'; readonly requestId: null }
  | { readonly kind: 'REQUEST_INQUIRY'; readonly requestId: string }
);

export interface ContactTaskPolicy {
  readonly callbackDailyLimit: number;
  readonly revision: string;
}

/**
 * P07-06 §4.5 (D95): `callback_daily_limit` is read IN the callback transaction, so the port
 * receives the client and may be async (fallback `DEFAULT_CONTACT_TASK_POLICY` before 040).
 */
export type ContactTaskPolicyPort = (client: PoolClient) => ContactTaskPolicy | Promise<ContactTaskPolicy>;

/** The default port: the current channel settings (`channel_policy_current`), MVCC read. */
export async function channelContactTaskPolicy(client: PoolClient): Promise<ContactTaskPolicy> {
  const policy = await currentChannelPolicy(client);
  if (policy.revision === null) { return DEFAULT_CONTACT_TASK_POLICY; }
  return Object.freeze({ callbackDailyLimit: policy.callbackDailyLimit, revision: `policy:${String(policy.revision)}` });
}

export const DEFAULT_CONTACT_TASK_POLICY: ContactTaskPolicy = Object.freeze({
  callbackDailyLimit: 3,
  revision: 'default',
});

export interface ContactTasksPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly staffCapability: StaffCapabilityPort;
  readonly contactTaskPolicy?: ContactTaskPolicyPort | undefined;
}

export interface TaskMutationResult {
  readonly task: ContactTask;
  readonly replayed: boolean;
}

export interface InquiryReplyView {
  readonly id: string;
  readonly staffId: string;
  readonly body: string;
  readonly createdAt: string;
  readonly deliveryState: ReplyDeliveryState | null;
  readonly deliveryFailureCode: string | null;
}

export interface RequestInquiryMessageView {
  readonly id: string;
  readonly linkKind: 'CREATED_TASK' | 'ATTACHED_TO_OPEN_TASK';
  readonly body: string;
  readonly createdAt: string;
}

export interface ContactTaskDetail {
  readonly task: ContactTask;
  readonly body: string | null;
  readonly replies: readonly InquiryReplyView[];
  readonly messages: readonly RequestInquiryMessageView[];
}

export type ContactTaskWireDTO =
  | {
    readonly id: string;
    readonly kind: 'CALLBACK';
    readonly cityId: string;
    readonly citySource: CityRoutingSource;
    readonly requestId: string | null;
    readonly state: ContactTaskState;
    readonly assigneeStaffId: string | null;
    readonly version: number;
    readonly createdAt: string;
    readonly closedAt: string | null;
    readonly callPolicyOverride: boolean;
  }
  | {
    readonly id: string;
    readonly kind: 'GENERAL_INQUIRY';
    readonly cityId: string;
    readonly citySource: CityRoutingSource;
    readonly requestId: null;
    readonly state: ContactTaskState;
    readonly assigneeStaffId: string | null;
    readonly version: number;
    readonly createdAt: string;
    readonly closedAt: string | null;
  }
  | {
    readonly id: string;
    readonly kind: 'REQUEST_INQUIRY';
    readonly cityId: string;
    readonly citySource: CityRoutingSource;
    readonly requestId: string;
    readonly state: ContactTaskState;
    readonly assigneeStaffId: string | null;
    readonly version: number;
    readonly createdAt: string;
    readonly closedAt: string | null;
  };

export interface ContactTaskDetailWireDTO {
  readonly task: ContactTaskWireDTO;
  readonly body: string | null;
  readonly replies: readonly InquiryReplyView[];
  readonly messages: readonly RequestInquiryMessageView[];
}

/** Projects a `ContactTask` to its staff wire DTO without internal `identityId`/`endpointId`. */
export function toContactTaskWireDTO(task: ContactTask): ContactTaskWireDTO {
  const base = {
    id: task.id,
    cityId: task.cityId,
    citySource: task.citySource,
    state: task.state,
    assigneeStaffId: task.assigneeStaffId,
    version: task.version,
    createdAt: task.createdAt,
    closedAt: task.closedAt,
  };
  if (task.kind === 'CALLBACK') {
    return {
      ...base,
      kind: 'CALLBACK',
      requestId: task.requestId,
      callPolicyOverride: task.callPolicyOverride,
    };
  }
  if (task.kind === 'GENERAL_INQUIRY') {
    return {
      ...base,
      kind: 'GENERAL_INQUIRY',
      requestId: null,
    };
  }
  return {
    ...base,
    kind: 'REQUEST_INQUIRY',
    requestId: task.requestId,
  };
}

/** Projects a `ContactTaskDetail` to its staff wire DTO without internal IDs. */
export function toContactTaskDetailWireDTO(detail: ContactTaskDetail): ContactTaskDetailWireDTO {
  return {
    task: toContactTaskWireDTO(detail.task),
    body: detail.body,
    replies: detail.replies,
    messages: detail.messages,
  };
}

export interface ReadCallbackNumberResult {
  readonly number: string;
  readonly callPolicyOverride: boolean;
}

export interface ReplyToInquiryResult {
  readonly replyId: string;
  readonly taskId: string;
  readonly createdAt: string;
  readonly replayed: boolean;
}

interface CallbackRequestRow {
  readonly id: string;
  readonly kind: ContactTaskKind;
  readonly identity_id: string;
  readonly request_id: string | null;
  readonly endpoint_id: string;
  readonly binding_id: string;
  readonly city_id: string;
  readonly city_source: CityRoutingSource;
  readonly call_number_period_id: string | null;
  readonly call_policy_override: boolean;
  readonly state: ContactTaskState;
  readonly assignee_staff_id: string | null;
  readonly close_reason: string | null;
  readonly task_version: number;
  readonly created_at: Date;
  readonly closed_at: Date | null;
  readonly fingerprint_key_id: string;
  readonly fingerprint: Buffer;
}

class CallbackPermissionLostError extends Error {
  constructor() {
    super('Callback permission lost');
    this.name = 'CallbackPermissionLostError';
  }
}

const TASK_SELECT_COLUMNS = `
  id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
  call_number_period_id, call_policy_override, state, assignee_staff_id, close_reason,
  task_version, created_at, closed_at, fingerprint_key_id, fingerprint`;

const TASK_SELECT_COLUMNS_CR = `
  cr.id, cr.kind, cr.identity_id, cr.request_id, cr.endpoint_id, cr.binding_id, cr.city_id, cr.city_source,
  cr.call_number_period_id, cr.call_policy_override, cr.state, cr.assignee_staff_id, cr.close_reason,
  cr.task_version, cr.created_at, cr.closed_at, cr.fingerprint_key_id, cr.fingerprint`;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function assertUuid(value: unknown): string {
  if (!isUuid(value)) {
    return deny('INVALID_REQUEST');
  }
  return value;
}

function validateContactText(text: unknown): string {
  if (typeof text !== 'string') {
    return deny('INVALID_REQUEST');
  }
  const normalized = text.replaceAll('\r\n', '\n').normalize('NFC').trim();
  if (normalized.length === 0) {
    return deny('INVALID_REQUEST');
  }
  let length = 0;
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code < 32 && code !== 9 && code !== 10) || code === 127 || ++length > MAX_TEXT_CHARS) {
      return deny('INVALID_REQUEST');
    }
  }
  return normalized;
}

function mapTaskRow(row: CallbackRequestRow): ContactTask {
  const base: ContactTaskFields = {
    id: row.id,
    identityId: row.identity_id,
    endpointId: row.endpoint_id,
    cityId: row.city_id,
    citySource: row.city_source,
    state: row.state,
    assigneeStaffId: row.assignee_staff_id,
    version: row.task_version,
    createdAt: row.created_at.toISOString(),
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
  };
  if (row.kind === 'CALLBACK') {
    return {
      ...base,
      kind: 'CALLBACK',
      requestId: row.request_id,
      callPolicyOverride: row.call_policy_override,
    };
  }
  if (row.kind === 'GENERAL_INQUIRY') {
    return {
      ...base,
      kind: 'GENERAL_INQUIRY',
      requestId: null,
    };
  }
  return {
    ...base,
    kind: 'REQUEST_INQUIRY',
    requestId: row.request_id ?? deny('DEPENDENCY_UNAVAILABLE'),
  };
}

async function runTx<T>(
  pool: Pick<Pool, 'connect'>,
  work: (client: PoolClient) => Promise<T>,
  options?: { readonly commitOnPermissionLost?: boolean | undefined },
): Promise<T> {
  const client = await pool.connect().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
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
      if (options?.commitOnPermissionLost && error instanceof CallbackPermissionLostError) {
        commit = true;
        if ((await client.query('COMMIT')).command !== 'COMMIT') {
          discard = true;
          return deny('DEPENDENCY_UNAVAILABLE');
        }
        commit = false;
        return deny('CALLBACK_PERMISSION_LOST');
      }
      await client.query('ROLLBACK').catch(() => {
        discard = true;
      });
      throw error;
    }
    commit = true;
    if ((await client.query('COMMIT')).command !== 'COMMIT') {
      discard = true;
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    return result;
  } catch (error) {
    if (commit) {
      discard = true;
      if (error instanceof RequestFailure) {
        throw error;
      }
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    if (error instanceof RequestFailure) {
      throw error;
    }
    return deny('DEPENDENCY_UNAVAILABLE');
  } finally {
    client.release(discard);
  }
}

/**
 * Resolves the target city for a contact task per D82:
 * - If `requestId !== null`, `requestedCityId` must be `undefined` (`REQUEST`).
 * - Otherwise, if the identity has own requests, uses the latest one's city (`LAST_REQUEST`)
 *   and rejects any client-supplied `requestedCityId`.
 * - Otherwise, requires `requestedCityId` to be an `ACTIVE` served city (`CLIENT_CHOICE`).
 */
export async function resolveTaskCity(
  client: PoolClient,
  identityId: string,
  requestId: string | null,
  requestedCityId: string | undefined,
): Promise<{ readonly cityId: string; readonly citySource: CityRoutingSource }> {
  if (requestId !== null) {
    if (requestedCityId !== undefined) {
      return deny('INVALID_REQUEST');
    }
    const { rows: [req] } = await client.query<{ city_id: string }>(
      `SELECT city_id FROM foundation.requests WHERE id = $1::uuid`,
      [requestId],
    );
    if (!req) {
      return deny('NOT_FOUND');
    }
    return { cityId: req.city_id, citySource: 'REQUEST' };
  }

  const { rows: [lastReq] } = await client.query<{ city_id: string }>(
    `SELECT r.city_id
       FROM foundation.request_channel_origins o
       JOIN foundation.requests r ON r.id = o.request_id
      WHERE o.identity_id = $1::uuid
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 1`,
    [identityId],
  );
  if (lastReq) {
    if (requestedCityId !== undefined) {
      return deny('INVALID_REQUEST');
    }
    return { cityId: lastReq.city_id, citySource: 'LAST_REQUEST' };
  }

  if (requestedCityId === undefined || !isUuid(requestedCityId)) {
    return deny('INVALID_REQUEST');
  }
  const { rows: [activeCity] } = await client.query<{ id: string }>(
    `SELECT id
       FROM foundation.service_cities
      WHERE id = $1::uuid AND lifecycle = 'ACTIVE'`,
    [requestedCityId],
  );
  if (!activeCity) {
    return deny('INVALID_REQUEST');
  }
  return { cityId: activeCity.id, citySource: 'CLIENT_CHOICE' };
}

interface LockedChannelBinding {
  readonly connectionId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly identityId: string;
}

async function lockChannelBindingUnderOrder(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  context: P07ChannelContext,
  missingCode: 'CHANNEL_PROOF_REQUIRED' | 'NOT_FOUND',
): Promise<LockedChannelBinding> {
  return withStableConnectionLocks(
    client,
    [context.connectionId],
    async (lockedConnectionIds) => {
      assertConnectionLocksCover(lockedConnectionIds, [context.connectionId]);

      // P07-06 §4.4 п.6: under (2) SHARED; maintenance closes the gate like SUSPENDED.
          const connHint = await readConnectionGate(client, context.connectionId);
          if (
            !connHint
            || connHint.state !== 'ACTIVE'
            || connHint.maintenance
        || connHint.provider !== context.provider
        || connHint.environment !== context.environment
      ) {
        return deny(missingCode);
      }

      const { rows: [endpointHint] } = await client.query<{ id: string; state: string }>(
        `SELECT id, state
           FROM foundation.channel_endpoints
          WHERE connection_id = $1::uuid AND subject = $2`,
        [connHint.id, context.subject],
      );
      if (!endpointHint || endpointHint.state !== 'ACTIVE') {
        return deny(missingCode);
      }

      const { rows: [bindingHint] } = await client.query<{ id: string; identity_id: string }>(
        `SELECT id, identity_id
           FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'
          ORDER BY id ASC
          LIMIT 1`,
        [endpointHint.id],
      );
      if (!bindingHint) {
        return deny(missingCode);
      }

      let expectedIdentityId = bindingHint.identity_id;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await client.query('SAVEPOINT p07_task_binding_lock');
        try {
          await lockChannelEndpointsShare(client, [endpointHint.id]);
          await lockEndpointBindingsAndPeriodsShare(client, [expectedIdentityId], [endpointHint.id]);
          await lockIdentitiesExclusive(client, [expectedIdentityId]);

          // P07-06 §4.4 п.6: under (2) SHARED; maintenance closes the gate like SUSPENDED.
          const conn = await readConnectionGate(client, context.connectionId);
          if (
            !conn
            || conn.state !== 'ACTIVE'
            || conn.maintenance
            || conn.provider !== context.provider
            || conn.environment !== context.environment
          ) {
            return deny(missingCode);
          }

          const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(
            `SELECT id, state
               FROM foundation.channel_endpoints
              WHERE id = $1::uuid`,
            [endpointHint.id],
          );
          if (!endpoint || endpoint.state !== 'ACTIVE') {
            return deny(missingCode);
          }

          const { rows: [binding] } = await client.query<{ id: string; identity_id: string }>(
            `SELECT id, identity_id
               FROM foundation.endpoint_bindings
              WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'
              ORDER BY id ASC
              LIMIT 1`,
            [endpoint.id],
          );
          if (!binding) {
            return deny(missingCode);
          }

          if (binding.identity_id !== expectedIdentityId) {
            expectedIdentityId = binding.identity_id;
            await client.query('ROLLBACK TO SAVEPOINT p07_task_binding_lock');
            await client.query('RELEASE SAVEPOINT p07_task_binding_lock');
            continue;
          }

          await gate.assertScopeResolved(client, 'BINDING', binding.id, missingCode);
          await client.query('RELEASE SAVEPOINT p07_task_binding_lock');

          return {
            connectionId: conn.id,
            endpointId: endpoint.id,
            bindingId: binding.id,
            identityId: binding.identity_id,
          };
        } catch (error) {
          await client.query('ROLLBACK TO SAVEPOINT p07_task_binding_lock').catch(() => undefined);
          await client.query('RELEASE SAVEPOINT p07_task_binding_lock').catch(() => undefined);
          throw error;
        }
      }

      return deny(missingCode);
    },
  );
}

async function assertCurrentEndpointNumber(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  endpointId: string,
  identityId: string,
): Promise<void> {
  const { rows: [row] } = await client.query<{ ok: boolean }>(
    `SELECT foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS ok`,
    [endpointId, identityId],
  );
  if (!row?.ok) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  const { rows: [openPeriod] } = await client.query<{ id: string }>(
    `SELECT id
       FROM foundation.phone_identity_numbers
      WHERE identity_id = $1::uuid AND valid_to IS NULL
      LIMIT 1`,
    [identityId],
  );
  if (!openPeriod) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  await gate.assertScopeResolved(client, 'NUMBER', openPeriod.id, 'CHANNEL_PROOF_REQUIRED');
}

async function findTaskReplay(
  client: PoolClient,
  ring: KeyringConfig,
  endpointId: string,
  kind: 'GENERAL_INQUIRY' | 'CALLBACK',
  idempotencyKey: string,
  canonicalIntent: string,
): Promise<ContactTask | null> {
  const { rows: [existing] } = await client.query<CallbackRequestRow>(
    `SELECT ${TASK_SELECT_COLUMNS}
       FROM foundation.callback_requests
      WHERE endpoint_id = $1::uuid
        AND kind = $2
        AND idempotency_key = $3::uuid`,
    [endpointId, kind, idempotencyKey],
  );
  if (!existing) {
    return null;
  }
  const matched = verifyIdempotencyHmac({
    ring,
    keyId: existing.fingerprint_key_id,
    namespace: IDEM_NAMESPACE,
    canonicalIntent,
    digest: existing.fingerprint,
  });
  if (!matched) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
  return mapTaskRow(existing);
}

/**
 * Creates a `GENERAL_INQUIRY` contact task with encrypted payload (§5.2).
 * Refuses with `CHANNEL_PROOF_REQUIRED` (saving nothing) if the endpoint does
 * not have a confirmed current number for its identity.
 */
export async function createGeneralInquiry(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'ring' | 'environment' | 'gate'>,
  input: {
    readonly context: P07ChannelContext;
    readonly text: string;
    readonly cityId?: string | undefined;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  },
): Promise<TaskMutationResult> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    const { endpointId, bindingId, identityId } = await lockChannelBindingUnderOrder(
      client,
      ports.gate,
      input.context,
      'CHANNEL_PROOF_REQUIRED',
    );
    await assertCurrentEndpointNumber(client, ports.gate, endpointId, identityId);

    const trimmedText = typeof input.text === 'string' ? input.text.trim() : '';
    const canonicalIntent = canonicalJson({
      operation: 'CreateGeneralInquiry',
      idempotencyKey: input.idempotencyKey,
      cityId: input.cityId ?? null,
      text: trimmedText,
    });

    if (isUuid(input.idempotencyKey)) {
      const replayed = await findTaskReplay(
        client,
        ports.ring,
        endpointId,
        'GENERAL_INQUIRY',
        input.idempotencyKey,
        canonicalIntent,
      );
      if (replayed) {
        if (input.invalidBody) {
          return deny('IDEMPOTENCY_KEY_REUSED');
        }
        return { task: replayed, replayed: true };
      }
    }

    const idempotencyKey = assertUuid(input.idempotencyKey);
    if (input.invalidBody) {
      return deny('INVALID_REQUEST');
    }
    const normalizedText = validateContactText(input.text);
    if (input.cityId !== undefined && !isUuid(input.cityId)) {
      return deny('INVALID_REQUEST');
    }

    const { rows: [openTask] } = await client.query<{ id: string }>(
      `SELECT id
         FROM foundation.callback_requests
        WHERE identity_id = $1::uuid
          AND kind = 'GENERAL_INQUIRY'
          AND state IN ('OPEN', 'ASSIGNED')
        LIMIT 1`,
      [identityId],
    );
    if (openTask) {
      return deny('INQUIRY_ALREADY_OPEN');
    }

    const { cityId, citySource } = await resolveTaskCity(client, identityId, null, input.cityId);

    const taskId = randomUUID();
    const correlationId = randomUUID();
    const auditId = await recordAuditInTx(client, 'P07_CREATE_CONTACT_TASK', correlationId, {
      taskId,
      kind: 'GENERAL_INQUIRY',
      identityId,
      endpointId,
      cityId,
      citySource,
    });
    const hmac = idempotencyHmac({
      ring: ports.ring,
      namespace: IDEM_NAMESPACE,
      canonicalIntent,
    });

    const { rows: [inserted] } = await client.query<CallbackRequestRow>(
      `INSERT INTO foundation.callback_requests (
         id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
         call_number_period_id, call_permission_at, call_policy_override,
         correlation_id, audit_id, idempotency_key, fingerprint_key_id, fingerprint
       )
       VALUES (
         $1::uuid, 'GENERAL_INQUIRY', $2::uuid, NULL, $3::uuid, $4::uuid, $5::uuid, $6,
         NULL, NULL, false,
         $7::uuid, $8::uuid, $9::uuid, $10, $11
       )
       RETURNING ${TASK_SELECT_COLUMNS}`,
      [
        taskId,
        identityId,
        endpointId,
        bindingId,
        cityId,
        citySource,
        correlationId,
        auditId,
        idempotencyKey,
        hmac.keyId,
        hmac.digest,
      ],
    );
    if (!inserted) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    const sealed = sealInquiryPayload(
      ports.ring,
      { environment: ports.environment, taskId },
      normalizedText,
    );
    await client.query(
      `INSERT INTO foundation.inquiry_payloads (
         id, callback_request_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
       )
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        taskId,
        sealed.keyId,
        sealed.wrappedDek,
        sealed.nonce,
        sealed.ciphertext,
        sealed.authTag,
        sealed.aadContext,
      ],
    );

    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    return { task: mapTaskRow(inserted), replayed: false };
  });
}

/**
 * Creates a `CALLBACK` contact task with explicit call permission to the
 * customer's own current number period (§5.3, D81–D85, D95).
 */
export async function requestCallback(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'ring' | 'gate' | 'contactTaskPolicy'>,
  input: {
    readonly context: P07ChannelContext;
    readonly requestHandle?: string | undefined;
    readonly cityId?: string | undefined;
    readonly numberPeriodId: string;
    readonly confirmCallToOwnNumber: boolean;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  },
): Promise<TaskMutationResult> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    // P07-06 §4.5: the limit is read inside the transaction that enforces it.
    const policy = await (ports.contactTaskPolicy ?? channelContactTaskPolicy)(client);

    let endpointId: string;
    let bindingId: string;
    let identityId: string;
    let requestId: string | null = null;

    if (input.requestHandle !== undefined) {
      const readerHint = await peekReaderIdentity(client, input.context);
      const { rows: [clockRow] } = await client.query<{ now_ms: number }>(
        `SELECT (extract(epoch from clock_timestamp()) * 1000)::double precision AS now_ms`,
      );
      let opened;
      try {
        opened = openClientHandle(
          ports.ring,
          input.requestHandle,
          {
            readerIdentityId: readerHint.identityId,
            readerEndpointId: readerHint.endpointId,
            purpose: 'CARD_READ',
          },
          clockRow?.now_ms ?? Date.now(),
        );
      } catch (error) {
        if (error instanceof RequestFailure) { throw error; }
        return deny('NOT_FOUND');
      }

      const { rows: [originHint] } = await client.query<{
        owner_identity_id: string;
        origin_connection_id: string;
      }>(
        `SELECT identity_id AS owner_identity_id, connection_id AS origin_connection_id
           FROM foundation.request_channel_origins
          WHERE request_id = $1::uuid`,
        [opened.requestId],
      );
      if (!originHint) {
        return deny('NOT_FOUND');
      }

      const initialScope = await gatherIdentityScope(client, [
        readerHint.identityId,
        originHint.owner_identity_id,
      ]);

      const auth = await withStableConnectionLocks(
        client,
        [input.context.connectionId, originHint.origin_connection_id, ...initialScope.connectionIds],
        async (lockedConnectionIds) => {
          const scope = await gatherIdentityScope(client, [
            readerHint.identityId,
            originHint.owner_identity_id,
          ]);
          assertConnectionLocksCover(lockedConnectionIds, [
            input.context.connectionId,
            originHint.origin_connection_id,
            ...scope.connectionIds,
          ]);

          await lockChannelEndpointsShare(client, [readerHint.endpointId, ...scope.endpointIds]);
          await lockEndpointBindingsAndPeriodsShare(
            client,
            scope.identityIds,
            [readerHint.endpointId, ...scope.endpointIds],
          );
          await lockIdentitiesExclusive(client, scope.identityIds);

          const postScope = await gatherIdentityScope(client, [
            readerHint.identityId,
            originHint.owner_identity_id,
          ]);
          const lockedEndpoints = new Set([readerHint.endpointId, ...scope.endpointIds]);
          const lockedIdentities = new Set(scope.identityIds);
          const lockedGroups = new Set(scope.groupIds);
          if (
            postScope.connectionIds.some((id) => !lockedConnectionIds.includes(id))
            || postScope.endpointIds.some((id) => !lockedEndpoints.has(id))
            || postScope.identityIds.some((id) => !lockedIdentities.has(id))
            || postScope.groupIds.some((id) => !lockedGroups.has(id))
          ) {
            throw new ConnectionSetExpandedError([
              input.context.connectionId,
              originHint.origin_connection_id,
              ...postScope.connectionIds,
            ]);
          }

          await client.query(`
            SELECT id FROM foundation.legal_documents
             WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'
             FOR SHARE`);

          const { rows: [effective] } = await client.query<{
            id: string;
            identity_id: string;
            endpoint_id: string;
            binding_version: number;
            cross_channel_mode: string;
            cross_basis: string | null;
            connection_id: string;
            provider: 'TG' | 'VK' | 'MAX';
          }>(
            `WITH active_bindings AS (${await activeBindingCrossBasisSql(client)})
             SELECT ab.id, ab.identity_id, ab.endpoint_id, ab.binding_version,
                    ab.cross_channel_mode, ab.cross_basis,
                    ce.connection_id, cc.provider
               FROM active_bindings ab
               JOIN foundation.channel_endpoints ce ON ce.id = ab.endpoint_id
               JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
              WHERE ab.id = $1::uuid
                AND cc.id = $2::uuid
                AND cc.provider = $3
                AND cc.environment = $4
                AND ce.subject = $5`,
            [
              readerHint.bindingId,
              input.context.connectionId,
              input.context.provider,
              input.context.environment,
              input.context.subject,
            ],
          );
          if (
            !effective
            || effective.endpoint_id !== readerHint.endpointId
            || effective.identity_id !== readerHint.identityId
          ) {
            return deny('NOT_FOUND');
          }

          const reader: AuthorizedReaderContext = {
            connectionId: effective.connection_id,
            provider: effective.provider,
            endpointId: effective.endpoint_id,
            identityId: effective.identity_id,
            bindingId: effective.id,
            bindingVersion: effective.binding_version,
            mode: effective.cross_channel_mode as AuthorizedReaderContext['mode'],
            crossBasis: effective.cross_basis,
          };

          await lockRequestShare(client, opened.requestId);
          if (scope.groupIds.length > 0) {
            await lockGroupScopeShare(client, scope.groupIds, scope.identityIds);
          }

          return authorizeClientRead(client, ports.gate, {
            context: input.context,
            requestId: opened.requestId,
            mode: 'READ',
            prelocked: { reader },
          });
        },
      );

      if (
        auth.reader.endpointId !== readerHint.endpointId
        || auth.reader.identityId !== readerHint.identityId
        || auth.ownerIdentityId !== opened.ownerIdentityId
        || auth.accessEpoch !== opened.accessEpoch
      ) {
        return deny('NOT_FOUND');
      }
      endpointId = auth.reader.endpointId;
      bindingId = auth.reader.bindingId;
      identityId = auth.reader.identityId;
      requestId = auth.requestId;
    } else {
      const locked = await lockChannelBindingUnderOrder(
        client,
        ports.gate,
        input.context,
        'CHANNEL_PROOF_REQUIRED',
      );
      endpointId = locked.endpointId;
      bindingId = locked.bindingId;
      identityId = locked.identityId;
    }

    await assertCurrentEndpointNumber(client, ports.gate, endpointId, identityId);

    const canonicalIntent = canonicalJson({
      operation: 'RequestCallback',
      idempotencyKey: input.idempotencyKey,
      requestId,
      cityId: input.cityId ?? null,
      numberPeriodId: input.numberPeriodId,
    });

    if (isUuid(input.idempotencyKey)) {
      const replayed = await findTaskReplay(
        client,
        ports.ring,
        endpointId,
        'CALLBACK',
        input.idempotencyKey,
        canonicalIntent,
      );
      if (replayed) {
        if (input.invalidBody || !input.confirmCallToOwnNumber) {
          return deny('IDEMPOTENCY_KEY_REUSED');
        }
        return { task: replayed, replayed: true };
      }
    }

    if (input.invalidBody) {
      return deny('INVALID_REQUEST');
    }
    if (input.requestHandle !== undefined && input.cityId !== undefined) {
      return deny('INVALID_REQUEST');
    }
    if (!input.confirmCallToOwnNumber) {
      return deny('INVALID_REQUEST');
    }
    const idempotencyKey = assertUuid(input.idempotencyKey);
    const numberPeriodId = assertUuid(input.numberPeriodId);
    if (input.cityId !== undefined && !isUuid(input.cityId)) {
      return deny('INVALID_REQUEST');
    }

    const { rows: [openPeriod] } = await client.query<{ id: string }>(
      `SELECT id
         FROM foundation.phone_identity_numbers
        WHERE identity_id = $1::uuid AND valid_to IS NULL
        LIMIT 1`,
      [identityId],
    );
    if (!openPeriod || openPeriod.id !== numberPeriodId) {
      return deny('CONFLICT');
    }

    const { rows: [openTask] } = await client.query<{ id: string }>(
      `SELECT id
         FROM foundation.callback_requests
        WHERE identity_id = $1::uuid
          AND kind = 'CALLBACK'
          AND state IN ('OPEN', 'ASSIGNED')
        LIMIT 1`,
      [identityId],
    );
    if (openTask) {
      return deny('CALLBACK_ALREADY_OPEN');
    }

    const { rows: [quotaRow] } = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
         FROM foundation.callback_requests
        WHERE identity_id = $1::uuid
          AND kind = 'CALLBACK'
          AND created_at > clock_timestamp() - interval '24 hours'`,
      [identityId],
    );
    if ((quotaRow?.cnt ?? 0) >= policy.callbackDailyLimit) {
      return deny('QUOTA');
    }

    const { cityId, citySource } = await resolveTaskCity(client, identityId, requestId, input.cityId);

    let callPolicyOverride = false;
    if (requestId !== null) {
      const { rows: [callPolicy] } = await client.query<{ mode: string }>(
        `SELECT mode FROM foundation.request_call_policies WHERE request_id = $1::uuid`,
        [requestId],
      );
      callPolicyOverride = callPolicy?.mode === 'DO_NOT_CALL';
    }

    const taskId = randomUUID();
    const correlationId = randomUUID();
    const auditId = await recordAuditInTx(client, 'P07_CREATE_CONTACT_TASK', correlationId, {
      taskId,
      kind: 'CALLBACK',
      identityId,
      endpointId,
      requestId,
      cityId,
      citySource,
      numberPeriodId,
      callPolicyOverride,
    });
    const hmac = idempotencyHmac({
      ring: ports.ring,
      namespace: IDEM_NAMESPACE,
      canonicalIntent,
    });

    const { rows: [inserted] } = await client.query<CallbackRequestRow>(
      `INSERT INTO foundation.callback_requests (
         id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
         call_number_period_id, call_permission_at, call_policy_override,
         correlation_id, audit_id, idempotency_key, fingerprint_key_id, fingerprint
       )
       VALUES (
         $1::uuid, 'CALLBACK', $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7,
         $8::uuid, clock_timestamp(), $9::boolean,
         $10::uuid, $11::uuid, $12::uuid, $13, $14
       )
       RETURNING ${TASK_SELECT_COLUMNS}`,
      [
        taskId,
        identityId,
        requestId,
        endpointId,
        bindingId,
        cityId,
        citySource,
        numberPeriodId,
        callPolicyOverride,
        correlationId,
        auditId,
        idempotencyKey,
        hmac.keyId,
        hmac.digest,
      ],
    );
    if (!inserted) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    return { task: mapTaskRow(inserted), replayed: false };
  });
}

/**
 * Allows an authenticated channel customer of the same identity to withdraw
 * their `OPEN` or `ASSIGNED` contact task (§5.3, §5.4). Idempotent on `WITHDRAWN`.
 */
export async function withdrawContactTask(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'gate'>,
  input: {
    readonly context: P07ChannelContext;
    readonly taskId: string;
  },
): Promise<TaskMutationResult> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    const { identityId, endpointId } = await lockChannelBindingUnderOrder(
      client,
      ports.gate,
      input.context,
      'NOT_FOUND',
    );
    if (!isUuid(input.taskId)) {
      return deny('NOT_FOUND');
    }
    const taskId = input.taskId;

    const { rows: [task] } = await client.query<CallbackRequestRow>(
      `SELECT ${TASK_SELECT_COLUMNS}
         FROM foundation.callback_requests
        WHERE id = $1::uuid AND identity_id = $2::uuid
        FOR UPDATE`,
      [taskId, identityId],
    );
    if (!task) {
      return deny('NOT_FOUND');
    }
    if (task.state === 'CANCELLED' && task.close_reason === 'WITHDRAWN') {
      return { task: mapTaskRow(task), replayed: true };
    }
    if (task.state === 'CLOSED' || task.state === 'CANCELLED') {
      return deny('CONFLICT');
    }

    await recordAuditInTx(client, 'P07_WITHDRAW_CONTACT_TASK', randomUUID(), {
      taskId: task.id,
      identityId,
      endpointId,
      previousState: task.state,
      previousVersion: task.task_version,
    });

    const { rows: [updated] } = await client.query<CallbackRequestRow>(
      `UPDATE foundation.callback_requests
          SET state = 'CANCELLED',
              close_reason = 'WITHDRAWN',
              task_version = task_version + 1
        WHERE id = $1::uuid
        RETURNING ${TASK_SELECT_COLUMNS}`,
      [task.id],
    );
    if (!updated) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    return { task: mapTaskRow(updated), replayed: false };
  });
}

/**
 * Lists contact tasks in `cityId` for an authorized staff member without
 * decrypting any bodies or phone numbers (§5.4).
 */
export async function listContactTasks(
  client: PoolClient,
  ports: Pick<ContactTasksPorts, 'staffCapability' | 'gate'> & {
    readonly staffEvidence?: StaffEvidencePort | undefined;
  },
  input: {
    readonly staffId: string;
    readonly cityId: string;
    readonly state?: ContactTaskState | undefined;
    readonly hasChannelRequests?: boolean | undefined;
  },
): Promise<readonly ContactTask[]> {
  await ports.gate.assertRuntimeReady(client);
  const staffId = assertUuid(input.staffId);
  const cityId = assertUuid(input.cityId);

  const permitted = await ports.staffCapability.permits(client, {
    staffId,
    cityId,
    capability: 'requests.read',
  });
  if (!permitted) {
    return deny('NOT_FOUND');
  }

  const params: unknown[] = [cityId];
  let stateClause = '';
  if (input.state !== undefined) {
    if (!['OPEN', 'ASSIGNED', 'CLOSED', 'CANCELLED'].includes(input.state)) {
      return deny('INVALID_REQUEST');
    }
    params.push(input.state);
    stateClause = ` AND cr.state = $2`;
  }

  const hasChannelRequests = input.hasChannelRequests ?? true;
  const basisSql = requestBasisSql(false, hasChannelRequests);
  const { rows } = await client.query<
    CallbackRequestRow & {
      readonly evidenceId: string | null;
      readonly procedureRevision: string | null;
      readonly validUntil: Date | null;
      readonly hasFormBasis: boolean;
      readonly hasChannelBasis: boolean;
    }
  >(
    `SELECT ${TASK_SELECT_COLUMNS_CR},
            manual.id AS "evidenceId",
            manual.procedure_revision AS "procedureRevision",
            manual.valid_until AS "validUntil",
            ${formBasisSql(false)} AS "hasFormBasis",
            ${hasChannelRequests ? channelBasisSql(false) : 'false'} AS "hasChannelBasis"
       FROM foundation.callback_requests cr
       LEFT JOIN foundation.requests AS request ON request.id = cr.request_id
       ${registryBasisJoins}
      WHERE cr.city_id = $1::uuid${stateClause}
        AND (cr.request_id IS NULL OR ${basisSql})
      ORDER BY cr.created_at ASC, cr.id ASC`,
    params,
  );

  const isCurrent = await ports.staffEvidence?.openRegistry?.(client);
  const visible: CallbackRequestRow[] = [];
  for (const row of rows) {
    if (row.request_id !== null && !row.hasFormBasis && !row.hasChannelBasis) {
      if (row.evidenceId === null || row.procedureRevision === null || row.validUntil === null) {
        continue;
      }
      const evidence: StaffEvidence = {
        id: row.evidenceId,
        procedureRevision: row.procedureRevision,
        validUntil: new Date(row.validUntil),
      };
      if (isCurrent) {
        if (!isCurrent(evidence)) {
          continue;
        }
      } else if (ports.staffEvidence) {
        if (!(await staffEvidenceLive(client, ports.staffEvidence, evidence))) {
          continue;
        }
      } else {
        continue;
      }
    }
    visible.push(row);
  }
  return visible.map(mapTaskRow);
}

async function withStaffTaskLock<T>(
  client: PoolClient,
  taskId: string,
  lockMode: 'UPDATE' | 'SHARE',
  work: (task: CallbackRequestRow) => Promise<T>,
): Promise<T> {
  const { rows: [peek] } = await client.query<{
    id: string;
    identity_id: string;
    request_id: string | null;
    endpoint_id: string;
    connection_id: string;
  }>(
    `SELECT cr.id, cr.identity_id, cr.request_id, cr.endpoint_id, ce.connection_id
       FROM foundation.callback_requests cr
       JOIN foundation.channel_endpoints ce ON ce.id = cr.endpoint_id
      WHERE cr.id = $1::uuid`,
    [taskId],
  );
  if (!peek) {
    return deny('NOT_FOUND');
  }

  return withStableConnectionLocks(
    client,
    [peek.connection_id],
    async (lockedConnectionIds) => {
      assertConnectionLocksCover(lockedConnectionIds, [peek.connection_id]);
      await lockChannelEndpointsShare(client, [peek.endpoint_id]);
      await lockEndpointBindingsAndPeriodsShare(client, [peek.identity_id], [peek.endpoint_id]);
      await lockIdentitiesExclusive(client, [peek.identity_id]);
      if (peek.request_id !== null) {
        await lockRequestShare(client, peek.request_id);
      }

      const { rows: [task] } = await client.query<CallbackRequestRow>(
        `SELECT ${TASK_SELECT_COLUMNS}
           FROM foundation.callback_requests
          WHERE id = $1::uuid
          FOR ${lockMode}`,
        [taskId],
      );
      if (!task) {
        return deny('NOT_FOUND');
      }
      return work(task);
    },
  );
}

async function assertStaffTaskVisible(
  client: PoolClient,
  ports: Pick<ContactTasksPorts, 'staffCapability'>,
  staffId: string,
  task: CallbackRequestRow,
): Promise<void> {
  const permitted = await ports.staffCapability.permits(client, {
    staffId,
    cityId: task.city_id,
    capability: 'requests.read',
  });
  if (!permitted) {
    return deny('NOT_FOUND');
  }
  if (task.request_id !== null) {
    await readRequestBasis(client, task.request_id, false, true);
  }
}

async function markTaskAccessLost(
  client: PoolClient,
  task: CallbackRequestRow,
  staffId: string,
  reason: string,
): Promise<void> {
  await recordAuditInTx(client, 'P07_CANCEL_CONTACT_TASK_ACCESS_LOST', randomUUID(), {
    taskId: task.id,
    identityId: task.identity_id,
    staffId,
    reason,
  });
  await client.query(
    `UPDATE foundation.callback_requests
        SET state = 'CANCELLED',
            close_reason = 'ACCESS_LOST',
            task_version = task_version + 1
      WHERE id = $1::uuid`,
    [task.id],
  );
}

async function hasActiveBindingAndOpenPeriod(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  task: CallbackRequestRow,
): Promise<boolean> {
  if (task.call_number_period_id === null) {
    return false;
  }
  if (await gate.hasUnresolvedScope(client, 'BINDING', task.binding_id)) {
    return false;
  }
  if (await gate.hasUnresolvedScope(client, 'NUMBER', task.call_number_period_id)) {
    return false;
  }
  const { rows: [row] } = await client.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM foundation.endpoint_bindings eb
         JOIN foundation.phone_identity_numbers pin ON pin.id = $2::uuid
        WHERE eb.id = $1::uuid
          AND eb.state = 'ACTIVE'
          AND pin.identity_id = $3::uuid
          AND pin.valid_to IS NULL
     ) AS ok`,
    [task.binding_id, task.call_number_period_id, task.identity_id],
  );
  return row?.ok === true;
}

/**
 * Assigns an `OPEN` contact task to `staffId` (§5.4, strict check order P1).
 * For `CALLBACK`, verifies that call permission is still active; if lost,
 * commits `CANCELLED`/`ACCESS_LOST` and throws `CALLBACK_PERMISSION_LOST`.
 */
export async function takeContactTask(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'staffCapability' | 'gate'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
    readonly expectedVersion: number;
    readonly invalidBody?: boolean;
    readonly preconditionRequired?: boolean;
  },
): Promise<ContactTask> {
  return runTx(
    pool,
    async (client) => {
      await ports.gate.assertRuntimeReady(client);
      if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
        return deny('NOT_FOUND');
      }
      const staffId = input.staffId;
      const taskId = input.taskId;
      const outcome = await withStaffTaskLock(client, taskId, 'UPDATE', async (task) => {
        await assertStaffTaskVisible(client, ports, staffId, task);

        if (task.state !== 'OPEN') {
          return deny('CONFLICT');
        }
        if (input.preconditionRequired) {
          return deny('PRECONDITION_REQUIRED');
        }
        if (
          Number.isInteger(input.expectedVersion)
          && input.expectedVersion >= 1
          && task.task_version !== input.expectedVersion
        ) {
          return deny('PRECONDITION_FAILED');
        }
        if (input.invalidBody || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
          return deny('INVALID_REQUEST');
        }

        if (task.kind === 'CALLBACK') {
          const valid = await hasActiveBindingAndOpenPeriod(client, ports.gate, task);
          if (!valid) {
            await markTaskAccessLost(client, task, staffId, 'TAKE_PERMISSION_LOST');
            return { accessLost: true as const };
          }
        }

        await recordAuditInTx(client, 'P07_TAKE_CONTACT_TASK', randomUUID(), {
          taskId: task.id,
          staffId,
          cityId: task.city_id,
          previousVersion: task.task_version,
        });

        const { rows: [updated] } = await client.query<CallbackRequestRow>(
          `UPDATE foundation.callback_requests
              SET state = 'ASSIGNED',
                  assignee_staff_id = $2::uuid,
                  task_version = task_version + 1
            WHERE id = $1::uuid
            RETURNING ${TASK_SELECT_COLUMNS}`,
          [task.id, staffId],
        );
        if (!updated) {
          return deny('DEPENDENCY_UNAVAILABLE');
        }
        return { accessLost: false as const, task: mapTaskRow(updated) };
      });
      if (outcome.accessLost) {
        throw new CallbackPermissionLostError();
      }
      return outcome.task;
    },
    { commitOnPermissionLost: true },
  );
}

/**
 * Returns an `ASSIGNED` contact task back to `OPEN` queue (only by its assignee, P1).
 */
export async function returnContactTask(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'staffCapability' | 'gate'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
    readonly expectedVersion: number;
    readonly invalidBody?: boolean;
    readonly preconditionRequired?: boolean;
  },
): Promise<ContactTask> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
      return deny('NOT_FOUND');
    }
    const staffId = input.staffId;
    const taskId = input.taskId;
    return withStaffTaskLock(client, taskId, 'UPDATE', async (task) => {
      await assertStaffTaskVisible(client, ports, staffId, task);

      if (task.state === 'ASSIGNED' && task.assignee_staff_id !== staffId) {
        return deny('FORBIDDEN');
      }
      if (task.state !== 'ASSIGNED') {
        return deny('CONFLICT');
      }
      if (input.preconditionRequired) {
        return deny('PRECONDITION_REQUIRED');
      }
      if (
        Number.isInteger(input.expectedVersion)
        && input.expectedVersion >= 1
        && task.task_version !== input.expectedVersion
      ) {
        return deny('PRECONDITION_FAILED');
      }
      if (input.invalidBody || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        return deny('INVALID_REQUEST');
      }

      await recordAuditInTx(client, 'P07_RETURN_CONTACT_TASK', randomUUID(), {
        taskId: task.id,
        staffId,
        cityId: task.city_id,
        previousVersion: task.task_version,
      });

      const { rows: [updated] } = await client.query<CallbackRequestRow>(
        `UPDATE foundation.callback_requests
            SET state = 'OPEN',
                assignee_staff_id = NULL,
                assigned_at = NULL,
                task_version = task_version + 1
          WHERE id = $1::uuid
          RETURNING ${TASK_SELECT_COLUMNS}`,
        [task.id],
      );
      if (!updated) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
      return mapTaskRow(updated);
    });
  });
}

function isValidOutcomeForKind(kind: ContactTaskKind, outcome: unknown): outcome is ContactTaskOutcome {
  if (kind === 'CALLBACK') {
    return outcome === 'REACHED' || outcome === 'NOT_REACHED' || outcome === 'DUPLICATE';
  }
  return outcome === 'ANSWERED' || outcome === 'DUPLICATE';
}

/**
 * Closes an `ASSIGNED` contact task with a kind-appropriate outcome (only by its assignee, P1).
 */
export async function closeContactTask(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'staffCapability' | 'gate'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
    readonly expectedVersion: number;
    readonly outcome: ContactTaskOutcome;
    readonly invalidBody?: boolean;
    readonly preconditionRequired?: boolean;
  },
): Promise<ContactTask> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
      return deny('NOT_FOUND');
    }
    const staffId = input.staffId;
    const taskId = input.taskId;
    return withStaffTaskLock(client, taskId, 'UPDATE', async (task) => {
      await assertStaffTaskVisible(client, ports, staffId, task);

      if (task.state === 'ASSIGNED' && task.assignee_staff_id !== staffId) {
        return deny('FORBIDDEN');
      }
      if (task.state !== 'ASSIGNED') {
        return deny('CONFLICT');
      }
      if (input.preconditionRequired) {
        return deny('PRECONDITION_REQUIRED');
      }
      if (
        Number.isInteger(input.expectedVersion)
        && input.expectedVersion >= 1
        && task.task_version !== input.expectedVersion
      ) {
        return deny('PRECONDITION_FAILED');
      }
      if (
        input.invalidBody
        || !Number.isInteger(input.expectedVersion)
        || input.expectedVersion < 1
        || !isValidOutcomeForKind(task.kind, input.outcome)
      ) {
        return deny('INVALID_REQUEST');
      }

      await recordAuditInTx(client, 'P07_CLOSE_CONTACT_TASK', randomUUID(), {
        taskId: task.id,
        staffId,
        cityId: task.city_id,
        outcome: input.outcome,
        previousVersion: task.task_version,
      });

      const { rows: [updated] } = await client.query<CallbackRequestRow>(
        `UPDATE foundation.callback_requests
            SET state = 'CLOSED',
                close_reason = $2,
                closed_by_staff_id = $3::uuid,
                task_version = task_version + 1
          WHERE id = $1::uuid
          RETURNING ${TASK_SELECT_COLUMNS}`,
        [task.id, input.outcome, staffId],
      );
      if (!updated) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
      return mapTaskRow(updated);
    });
  });
}

/**
 * Reveals the customer's callback phone number to the assigned staff member (E5).
 * Verifies active binding and `p07_read_identity_phone_cell(identity_id)` period match
 * BEFORE decryption; if lost, commits `CANCELLED`/`ACCESS_LOST` and throws `CALLBACK_PERMISSION_LOST`.
 * Records a synchronous separate-connection audit BEFORE decrypting the phone cell.
 */
export async function readCallbackNumber(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'ring' | 'keySlots' | 'environment' | 'gate' | 'audit' | 'staffCapability'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
    readonly invalidBody?: boolean;
  },
): Promise<ReadCallbackNumberResult> {
  return runTx(
    pool,
    async (client) => {
      await ports.gate.assertRuntimeReady(client);
      if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
        return deny('NOT_FOUND');
      }
      const staffId = input.staffId;
      const taskId = input.taskId;
      const outcome = await withStaffTaskLock(client, taskId, 'UPDATE', async (task) => {
        await assertStaffTaskVisible(client, ports, staffId, task);

        if (task.kind !== 'CALLBACK') {
          return deny('INVALID_REQUEST');
        }
        if (task.state === 'ASSIGNED' && task.assignee_staff_id !== staffId) {
          return deny('FORBIDDEN');
        }
        if (task.state !== 'ASSIGNED') {
          return deny('CONFLICT');
        }
        if (input.invalidBody) {
          return deny('INVALID_REQUEST');
        }

        const bindingUnresolved = await ports.gate.hasUnresolvedScope(client, 'BINDING', task.binding_id);
        const numberUnresolved = task.call_number_period_id === null
          ? true
          : await ports.gate.hasUnresolvedScope(client, 'NUMBER', task.call_number_period_id);
        const { rows: [bindingRow] } = await client.query<{ state: string }>(
          `SELECT state FROM foundation.endpoint_bindings WHERE id = $1::uuid`,
          [task.binding_id],
        );
        const { rows: [cell] } = await client.query<{
          id: string;
          number_nonce: Buffer;
          number_cipher: Buffer;
          number_tag: Buffer;
          aad_context: string;
        }>(
          `SELECT id, number_nonce, number_cipher, number_tag, aad_context
             FROM foundation.p07_read_identity_phone_cell($1::uuid)`,
          [task.identity_id],
        );

        if (
          bindingUnresolved
          || numberUnresolved
          || bindingRow?.state !== 'ACTIVE'
          || !cell
          || cell.id !== task.call_number_period_id
        ) {
          await markTaskAccessLost(client, task, staffId, 'READ_NUMBER_PERMISSION_LOST');
          return { accessLost: true as const };
        }

        await ports.audit.record('P07_READ_CALLBACK_NUMBER', randomUUID(), {
          taskId: task.id,
          staffId,
          identityId: task.identity_id,
          numberPeriodId: task.call_number_period_id,
        });

        const ref = {
          environment: ports.environment,
          requestId: task.identity_id,
          cellId: cell.id,
          kind: 'IDENTITY_PHONE' as const,
          revision: 1,
        };
        const wrap = await ports.keySlots.read(ref);
        let plaintext: Buffer | undefined;
        try {
          plaintext = openManagedPayload(
            ref,
            ports.ring,
            {
              nonce: cell.number_nonce,
              ciphertext: cell.number_cipher,
              authTag: cell.number_tag,
              aadContext: cell.aad_context,
            },
            wrap,
          );
          const parsed = JSON.parse(plaintext.toString('utf8')) as { number?: unknown };
          if (typeof parsed.number !== 'string') {
            return deny('DEPENDENCY_UNAVAILABLE');
          }
          return {
            accessLost: false as const,
            result: {
              number: parsed.number,
              callPolicyOverride: task.call_policy_override,
            },
          };
        } finally {
          plaintext?.fill(0);
        }
      });
      if (outcome.accessLost) {
        throw new CallbackPermissionLostError();
      }
      return outcome.result;
    },
    { commitOnPermissionLost: true },
  );
}

/**
 * Reads a contact task's details, encrypted body, and replies/linked messages for
 * an authorized staff member (E4). Records a synchronous separate-connection audit
 * BEFORE decrypting any ciphertext.
 */
export async function readContactTask(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'ring' | 'environment' | 'gate' | 'audit' | 'staffCapability'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
  },
): Promise<ContactTaskDetail> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
      return deny('NOT_FOUND');
    }
    const staffId = input.staffId;
    const taskId = input.taskId;
    return withStaffTaskLock(client, taskId, 'SHARE', async (task) => {
      await assertStaffTaskVisible(client, ports, staffId, task);

      let sealedInquiry: {
        key_id: string;
        wrapped_dek: Buffer;
        nonce: Buffer;
        ciphertext: Buffer;
        auth_tag: Buffer;
        aad_context: string;
      } | undefined;
      let replyRows: {
        id: string;
        staff_id: string;
        key_id: string;
        wrapped_dek: Buffer;
        nonce: Buffer;
        ciphertext: Buffer;
        auth_tag: Buffer;
        aad_context: string;
        created_at: Date;
        delivery_state: ReplyDeliveryState | null;
        delivery_failure_code: string | null;
      }[] = [];
      let messageRows: {
        id: string;
        link_kind: 'CREATED_TASK' | 'ATTACHED_TO_OPEN_TASK';
        created_at: Date;
        key_id: string;
        wrapped_dek: Buffer;
        nonce: Buffer;
        ciphertext: Buffer;
        auth_tag: Buffer;
        aad_context: string;
      }[] = [];

      if (task.kind === 'GENERAL_INQUIRY') {
        const { rows: [payload] } = await client.query<{
          key_id: string;
          wrapped_dek: Buffer;
          nonce: Buffer;
          ciphertext: Buffer;
          auth_tag: Buffer;
          aad_context: string;
        }>(
          `SELECT key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context
             FROM foundation.inquiry_payloads
            WHERE callback_request_id = $1::uuid`,
          [task.id],
        );
        if (!payload) {
          return deny('DEPENDENCY_UNAVAILABLE');
        }
        sealedInquiry = payload;

        const repliesResult = await client.query<{
          id: string;
          staff_id: string;
          key_id: string;
          wrapped_dek: Buffer;
          nonce: Buffer;
          ciphertext: Buffer;
          auth_tag: Buffer;
          aad_context: string;
          created_at: Date;
          delivery_state: ReplyDeliveryState | null;
          delivery_failure_code: string | null;
        }>(
          `WITH latest_attempts AS (
             SELECT DISTINCT ON (source_id, recipient_identity_id, purpose)
                    source_id,
                    state,
                    failure_code
               FROM foundation.notification_attempts
              WHERE purpose = 'INQUIRY_REPLY'
                AND recipient_identity_id = $2::uuid
              ORDER BY source_id, recipient_identity_id, purpose,
                       (attempt_kind = 'RESERVE') DESC, created_at DESC, id DESC
           )
           SELECT r.id, r.staff_id, r.key_id, r.wrapped_dek, r.nonce, r.ciphertext, r.auth_tag,
                  r.aad_context, r.created_at,
                  la.state AS delivery_state,
                  la.failure_code AS delivery_failure_code
             FROM foundation.inquiry_replies r
             LEFT JOIN latest_attempts la ON la.source_id = r.id
            WHERE r.callback_request_id = $1::uuid
            ORDER BY r.created_at ASC, r.id ASC`,
          [task.id, task.identity_id],
        );
        replyRows = repliesResult.rows;
      } else if (task.kind === 'REQUEST_INQUIRY' && task.request_id !== null) {
        const messagesResult = await client.query<{
          id: string;
          link_kind: 'CREATED_TASK' | 'ATTACHED_TO_OPEN_TASK';
          created_at: Date;
          key_id: string;
          wrapped_dek: Buffer;
          nonce: Buffer;
          ciphertext: Buffer;
          auth_tag: Buffer;
          aad_context: string;
        }>(
          `SELECT rm.id, rmt.link_kind, rm.created_at,
                  rmp.key_id, rmp.wrapped_dek, rmp.nonce, rmp.ciphertext, rmp.auth_tag, rmp.aad_context
             FROM foundation.request_message_tasks rmt
             JOIN foundation.request_messages rm ON rm.id = rmt.message_id
             JOIN foundation.request_message_payloads rmp ON rmp.message_id = rm.id
            WHERE rmt.callback_request_id = $1::uuid
            ORDER BY rmt.created_at ASC, rm.id ASC`,
          [task.id],
        );
        messageRows = messagesResult.rows;
      }

      await ports.audit.record('P07_READ_CONTACT_TASK', randomUUID(), {
        taskId: task.id,
        kind: task.kind,
        staffId,
        cityId: task.city_id,
      });

      const body = sealedInquiry
        ? openInquiryPayload(
            ports.ring,
            { environment: ports.environment, taskId: task.id },
            {
              keyId: sealedInquiry.key_id,
              wrappedDek: sealedInquiry.wrapped_dek,
              nonce: sealedInquiry.nonce,
              ciphertext: sealedInquiry.ciphertext,
              authTag: sealedInquiry.auth_tag,
              aadContext: sealedInquiry.aad_context,
            },
          )
        : null;

      const replies: InquiryReplyView[] = replyRows.map((r) => ({
        id: r.id,
        staffId: r.staff_id,
        body: openInquiryReply(
          ports.ring,
          { environment: ports.environment, taskId: task.id, replyId: r.id },
          {
            keyId: r.key_id,
            wrappedDek: r.wrapped_dek,
            nonce: r.nonce,
            ciphertext: r.ciphertext,
            authTag: r.auth_tag,
            aadContext: r.aad_context,
          },
        ),
        createdAt: r.created_at.toISOString(),
        deliveryState: r.delivery_state,
        deliveryFailureCode: r.delivery_failure_code,
      }));

      const messages: RequestInquiryMessageView[] = task.request_id !== null
        ? messageRows.map((m) => ({
            id: m.id,
            linkKind: m.link_kind,
            body: openMessagePayload(
              ports.ring,
              { environment: ports.environment, requestId: task.request_id as string, messageId: m.id },
              {
                keyId: m.key_id,
                wrappedDek: m.wrapped_dek,
                nonce: m.nonce,
                ciphertext: m.ciphertext,
                authTag: m.auth_tag,
                aadContext: m.aad_context,
              },
            ),
            createdAt: m.created_at.toISOString(),
          }))
        : [];

      return {
        task: mapTaskRow(task),
        body: body ?? messages[0]?.body ?? null,
        replies,
        messages,
      };
    });
  });
}

/**
 * Records an encrypted staff reply to a `GENERAL_INQUIRY` task assigned to
 * `staffId` and enqueues `P07_INQUIRY_REPLY` in `outbox_events` (D87, §5.4–§5.5).
 */
export async function replyToInquiry(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ContactTasksPorts, 'ring' | 'environment' | 'gate' | 'staffCapability'>,
  input: {
    readonly staffId: string;
    readonly taskId: string;
    readonly text: string;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  },
): Promise<ReplyToInquiryResult> {
  return runTx(pool, async (client) => {
    await ports.gate.assertRuntimeReady(client);
    if (!isUuid(input.staffId) || !isUuid(input.taskId)) {
      return deny('NOT_FOUND');
    }
    const staffId = input.staffId;
    const taskId = input.taskId;
    return withStaffTaskLock(client, taskId, 'UPDATE', async (task) => {
      await assertStaffTaskVisible(client, ports, staffId, task);

      if (task.state === 'ASSIGNED' && task.assignee_staff_id !== staffId) {
        return deny('FORBIDDEN');
      }
      if (task.state !== 'ASSIGNED') {
        return deny('CONFLICT');
      }

      const trimmedText = typeof input.text === 'string' ? input.text.trim() : '';
      const canonicalIntent = canonicalJson({
        operation: 'ReplyToInquiry',
        idempotencyKey: input.idempotencyKey,
        taskId,
        text: trimmedText,
      });

      if (isUuid(input.idempotencyKey)) {
        const { rows: [existing] } = await client.query<{
          id: string;
          callback_request_id: string;
          fingerprint_key_id: string;
          fingerprint: Buffer;
          created_at: Date;
        }>(
          `SELECT id, callback_request_id, fingerprint_key_id, fingerprint, created_at
             FROM foundation.inquiry_replies
            WHERE staff_id = $1::uuid AND idempotency_key = $2::uuid`,
          [staffId, input.idempotencyKey],
        );
        if (existing) {
          if (task.kind !== 'GENERAL_INQUIRY' || input.invalidBody || trimmedText.length === 0) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          const matched = existing.callback_request_id === taskId && verifyIdempotencyHmac({
            ring: ports.ring,
            keyId: existing.fingerprint_key_id,
            namespace: IDEM_NAMESPACE,
            canonicalIntent,
            digest: existing.fingerprint,
          });
          if (!matched) {
            return deny('IDEMPOTENCY_KEY_REUSED');
          }
          return {
            replyId: existing.id,
            taskId: existing.callback_request_id,
            createdAt: existing.created_at.toISOString(),
            replayed: true,
          };
        }
      }

      if (task.kind !== 'GENERAL_INQUIRY') {
        return deny('INVALID_REQUEST');
      }

      if (!isUuid(input.idempotencyKey) || input.invalidBody) {
        return deny('INVALID_REQUEST');
      }
      const idempotencyKey = input.idempotencyKey;
      const normalizedText = validateContactText(input.text);

      const replyId = randomUUID();
      const correlationId = randomUUID();
      const auditId = await recordAuditInTx(client, 'P07_REPLY_TO_INQUIRY', correlationId, {
        replyId,
        taskId: task.id,
        staffId,
        identityId: task.identity_id,
        endpointId: task.endpoint_id,
      });

      const sealed = sealInquiryReply(
        ports.ring,
        { environment: ports.environment, taskId: task.id, replyId },
        normalizedText,
      );
      const hmac = idempotencyHmac({
        ring: ports.ring,
        namespace: IDEM_NAMESPACE,
        canonicalIntent,
      });

      const { rows: [inserted] } = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO foundation.inquiry_replies (
           id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
           idempotency_key, fingerprint_key_id, fingerprint, correlation_id, audit_id
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9,
           $10::uuid, $11, $12, $13::uuid, $14::uuid
         )
         RETURNING id, created_at`,
        [
          replyId,
          task.id,
          staffId,
          sealed.keyId,
          sealed.wrappedDek,
          sealed.nonce,
          sealed.ciphertext,
          sealed.authTag,
          sealed.aadContext,
          idempotencyKey,
          hmac.keyId,
          hmac.digest,
          correlationId,
          auditId,
        ],
      );
      if (!inserted) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }

      await client.query(
        `INSERT INTO foundation.outbox_events(id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, 'P07_INQUIRY_REPLY', $3::jsonb)`,
        [randomUUID(), replyId, JSON.stringify({ replyId })],
      );

      return {
        replyId: inserted.id,
        taskId: task.id,
        createdAt: inserted.created_at.toISOString(),
        replayed: false,
      };
    });
  });
}
