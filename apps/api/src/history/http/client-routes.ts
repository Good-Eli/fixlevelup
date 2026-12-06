/**
 * P07-04 · Isolated composition `T` HTTP boundary for `/api/v1/client/*`
 * (docs/P07-04-CONTRACT.md §5–§6, docs/P07-04C-CONTRACT.md §4–§9).
 *
 * Mounted ONLY in composition `T`; release composition `R` (`app.module.ts`)
 * never imports or registers this controller or its routes.
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { All, Catch, Controller, HttpException, Inject, Req, Res } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { P05_PROBLEM_STATUS, P05DecodeError, p05DecodeStatus } from '@fixlevelup/p03-contracts/p05';
import type { P05ProblemCode } from '@fixlevelup/p03-contracts/p05';
import {
  decodeDetachRequestFile,
  decodeP07ChannelContext,
  decodeP07ChannelProof,
  decodeVisibilitySettingsPatch,
  type P07ChannelContext,
  type P07ChannelProof,
} from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import { sealClientHandle } from '../../requests/crypto/client-handle.js';
import type { KeyringConfig } from '../../requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../../requests/crypto/payload-key-directory.js';
import type { ActivityPolicyPort } from '../../requests/identity/continuation.js';
import { ProofAdmissionService, type ProofAdmissionPort } from '../../requests/intake/channel-policy.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { readAndMaskIdentityPhone, readCurrentNumberPrompt } from '../../notifications/number-prompts.js';
import type { HistoryAuditPort } from '../access/audit.js';
import { authorizeClientRead, lockReaderContext } from '../access/authorize.js';
import { getVisibilitySettings, updateVisibilitySettings } from '../access/settings.js';
import {
  ackMembershipNotice,
  getMyGroup,
  previewRemoval,
  removeMember,
} from '../groups/service.js';
import {
  acceptInvitation,
  declineInvitation,
  inviteToGroup,
  previewInvitation,
  previewInvitationForInviter,
  reissueInvitation,
  revokeInvitation,
} from '../invitations/service.js';
import {
  executeClientRequestCommand,
  readClientCard,
  type ClientCardFilesPort,
  type ClientCardMessagesPort,
} from '../projection/card.js';
import { readGroupHistoryWithPool } from '../projection/history.js';
import type { RevocationJournalPort } from '../revocation/port.js';
import type { RevocationRuntimeGate } from '../revocation/reconciler.js';

export const CLIENT_HISTORY_HTTP = Symbol('CLIENT_HISTORY_HTTP');

export interface ClientFilesHttpPort extends ClientCardFilesPort {
  openIntakeDraft(input: {
    readonly context: P07ChannelContext;
    readonly proof: ReturnType<typeof decodeP07ChannelProof>;
    readonly documentVersionId: string;
    readonly evidenceRef: string;
    readonly idempotencyKey: string;
  }): Promise<unknown>;
  cancelIntakeDraft(input: {
    readonly context: P07ChannelContext;
    readonly draftId: string;
    readonly idempotencyKey: string;
  }): Promise<unknown>;
  createFileIntent(input: {
    readonly context: P07ChannelContext;
    readonly draftId?: string;
    readonly targetRequestHandle?: string;
    readonly declaredMime: string;
    readonly declaredBytes: number;
    readonly consentId?: string;
    readonly documentVersionId?: string;
    readonly evidenceRef?: string;
    readonly idempotencyKey: string;
  }): Promise<unknown>;
  uploadFileAttempt?(input: {
    readonly context: P07ChannelContext;
    readonly intentId: string;
    readonly rawBytes: Buffer;
  }): Promise<unknown>;
  readFileMetadata(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
  }): Promise<unknown>;
  claimFileRead(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
  }): Promise<unknown>;
  streamFileContent(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
    readonly claimId: string;
    readonly claimSecret: string;
  }): Promise<{ readonly mime: string; readonly bytes: Buffer; readonly issueGeneration?: number }>;
  releaseFileReadClaim?(input:
    | {
      readonly claimId: string;
      readonly issueGeneration: number;
      readonly reason: 'CLOSED' | 'FENCED_ACK';
    }
    | {
      readonly context: P07ChannelContext;
      readonly requestHandle: string;
      readonly fileId: string;
      readonly claimId: string;
      readonly claimSecret: string;
      readonly issueGeneration: number;
      readonly reason: 'CLOSED' | 'FENCED_ACK';
    }): Promise<unknown>;
  detachFile(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly fileId: string;
    readonly ifMatch: string | undefined;
    readonly idempotencyKey: string;
  }): Promise<unknown>;
  revokeProcessingConsent?(input: {
    readonly context: P07ChannelContext;
    readonly consentId: string;
    readonly idempotencyKey: string;
  }): Promise<unknown>;
}

export interface ClientMessagesHttpPort extends ClientCardMessagesPort {
  listClientMessages(
    client: PoolClient,
    input: {
      readonly context: P07ChannelContext;
      readonly requestHandle: string;
    },
  ): Promise<readonly {
    readonly id: string;
    readonly authorKind: string;
    readonly requestVersion: number;
    readonly createdAt: string;
    readonly body: string;
  }[]>;
  sendClientMessage(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle: string;
    readonly text: string;
    readonly ifMatch: string | undefined;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  }): Promise<{
    readonly messageId: string;
    readonly taskId: string;
    readonly replayed: boolean;
    readonly requestVersion: number;
  }>;
}

export interface ClientNotificationsHttpPort {
  getNotificationSettings(client: PoolClient, context: P07ChannelContext): Promise<unknown>;
  setReserveNotifications(input: {
    readonly context: P07ChannelContext;
    readonly enabled: boolean;
    readonly expectedVersion: number;
    readonly invalidBody?: boolean;
  }): Promise<unknown>;
  qualifyInboundActivity?: (
    context: P07ChannelContext,
  ) => Promise<{ readonly endpointId: string; readonly prompt: unknown }>;
  readCurrentNumberPrompt?: (client: PoolClient, context: P07ChannelContext) => Promise<unknown>;
  confirmNumberPrompt(input: {
    readonly context: P07ChannelContext;
    readonly promptId: string;
    readonly proof?: P07ChannelProof;
    readonly idempotencyKey?: string;
    readonly invalidBody?: boolean;
    readonly semanticBody?: boolean;
  }): Promise<unknown>;
  dismissNumberPrompt(input: {
    readonly context: P07ChannelContext;
    readonly promptId: string;
  }): Promise<unknown>;
}

export interface ClientContactTaskSource {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly requestId: string | null;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export interface ClientContactTaskDto {
  readonly taskId: string;
  readonly kind: string;
  readonly state: string;
  readonly requestHandle: string | null;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export interface ClientContactTasksHttpPort {
  createGeneralInquiry(input: {
    readonly context: P07ChannelContext;
    readonly text: string;
    readonly cityId?: string;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  }): Promise<{ readonly task: unknown; readonly replayed: boolean }>;
  requestCallback(input: {
    readonly context: P07ChannelContext;
    readonly requestHandle?: string;
    readonly cityId?: string;
    readonly numberPeriodId: string;
    readonly confirmCallToOwnNumber: boolean;
    readonly idempotencyKey: string;
    readonly invalidBody?: boolean;
  }): Promise<{ readonly task: unknown; readonly replayed: boolean }>;
  withdrawContactTask(input: {
    readonly context: P07ChannelContext;
    readonly taskId: string;
  }): Promise<{ readonly task: unknown; readonly replayed: boolean }>;
}

export interface ClientHistoryHttpDeps {
  readonly pool: Pick<Pool, 'connect'>;
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
  readonly audit: HistoryAuditPort;
  readonly journal?: RevocationJournalPort;
  readonly activityPolicy: ActivityPolicyPort;
  readonly proofAdmission?: ProofAdmissionPort;
  readonly clientFiles?: ClientFilesHttpPort;
  readonly clientMessages?: ClientMessagesHttpPort;
  readonly clientNotifications?: ClientNotificationsHttpPort;
  readonly clientContactTasks?: ClientContactTasksHttpPort;
  readonly readiness?: () => Promise<boolean>;
  readonly resolveChannelContext: (req: IncomingMessage) => Promise<P07ChannelContext> | P07ChannelContext;
}

const MAX_CLIENT_BODY_BYTES = 64 * 1024;
const MAX_CLIENT_FILE_UPLOAD_BYTES = 10 * 1024 * 1024;

async function sealRequestHandleOrNull(
  deps: ClientHistoryHttpDeps,
  context: P07ChannelContext,
  requestId: string | null,
): Promise<string | null> {
  if (requestId === null) { return null; }
  try {
    return await withTx(deps.pool, async (client) => {
      const auth = await authorizeClientRead(
        client,
        deps.gate,
        { context, requestId, mode: 'READ', requestLock: 'SHARE' },
      );
      return sealClientHandle(
        deps.ring,
        {
          requestId,
          ownerIdentityId: auth.ownerIdentityId,
          accessEpoch: auth.accessEpoch,
        },
        {
          readerIdentityId: auth.reader.identityId,
          readerEndpointId: auth.reader.endpointId,
          purpose: 'CARD_READ',
        },
      );
    });
  } catch (err) {
    if (
      !(err instanceof RequestFailure)
      || err.code === 'DEPENDENCY_UNAVAILABLE'
      || err.code === 'NOT_READY'
      || err.code === 'REQUEST_RULES_UNAVAILABLE'
    ) {
      throw err;
    }
    return null;
  }
}

async function toClientContactTaskDto(
  deps: ClientHistoryHttpDeps,
  context: P07ChannelContext,
  rawTask: unknown,
): Promise<ClientContactTaskDto> {
  const task = rawTask as ClientContactTaskSource;
  return {
    taskId: task.id,
    kind: task.kind,
    state: task.state,
    requestHandle: await sealRequestHandleOrNull(deps, context, task.requestId ?? null),
    createdAt: task.createdAt,
    closedAt: task.closedAt ?? null,
  };
}

function extensionForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'application/pdf':
      return 'pdf';
    default:
      return 'bin';
  }
}

async function readBinaryBody(req: IncomingMessage & { body?: unknown }, maxBytes: number): Promise<Buffer> {
  if (req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.byteLength > maxBytes) { return deny('BODY_TOO_LARGE'); }
      return req.body;
    }
    return deny('INVALID_REQUEST');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) { return deny('BODY_TOO_LARGE'); }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function tryReadJsonObject(
  req: IncomingMessage & { body?: unknown },
): Promise<{ readonly ok: true; readonly body: Record<string, unknown> } | { readonly ok: false }> {
  if (req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.byteLength > MAX_CLIENT_BODY_BYTES) { return deny('BODY_TOO_LARGE'); }
      if (req.body.byteLength === 0) { return { ok: true, body: {} }; }
      let parsed: unknown;
      try {
        parsed = JSON.parse(req.body.toString('utf8')) as unknown;
      } catch {
        return { ok: false };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return { ok: false }; }
      return { ok: true, body: parsed as Record<string, unknown> };
    }
    if (typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body)) {
      return { ok: true, body: req.body as Record<string, unknown> };
    }
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_CLIENT_BODY_BYTES) { return deny('BODY_TOO_LARGE'); }
    chunks.push(buf);
  }
  if (total === 0) { return { ok: true, body: {} }; }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return { ok: false }; }
    return { ok: true, body: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

async function readJsonBody(req: IncomingMessage & { body?: unknown }): Promise<Record<string, unknown>> {
  const res = await tryReadJsonObject(req);
  if (!res.ok) { return deny('INVALID_REQUEST'); }
  return res.body;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (raw === undefined) { return undefined; }
  if (Array.isArray(raw)) { return deny('INVALID_REQUEST'); }
  return raw;
}

function sendJson(res: ServerResponse, status: number, body: unknown, etag?: string): void {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Request-Id', randomUUID());
  if (etag !== undefined) {
    res.setHeader('ETag', etag);
  }
  res.statusCode = status;
  res.end(JSON.stringify({ data: body }));
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return deny('INVALID_REQUEST');
  }
}

function isReplayed(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { replayed?: unknown }).replayed === true;
}

export function sendClientProblem(res: ServerResponse, error: unknown): void {
  if (res.destroyed || res.headersSent) { return; }
  let code: P05ProblemCode = 'INTERNAL_ERROR';
  if (error instanceof P05DecodeError) {
    code = p05DecodeStatus(error).code;
  } else if (error instanceof SyntaxError || error instanceof URIError) {
    code = 'MALFORMED';
  } else if (error instanceof RequestFailure) {
    switch (error.code) {
      case 'UNPROCESSABLE':
        code = 'SEMANTIC';
        break;
      case 'INVALID_REQUEST':
        code = 'MALFORMED';
        break;
      case 'PRECONDITION_FAILED':
        code = 'VERSION_MISMATCH';
        break;
      case 'DEPENDENCY_UNAVAILABLE':
      case 'REQUEST_RULES_UNAVAILABLE':
        code = 'NOT_READY';
        break;
      case 'CHANNEL_ORIGIN_REQUIRED':
        code = 'FORBIDDEN';
        break;
      case 'BINDING_REVOKED':
      case 'HISTORY_NOT_AVAILABLE':
        code = 'NOT_FOUND';
        break;
      default:
        if (Object.hasOwn(P05_PROBLEM_STATUS, error.code)) {
          code = error.code;
        }
        break;
    }
  } else if (error instanceof HttpException) {
    switch (error.getStatus()) {
      case 400:
        code = 'MALFORMED';
        break;
      case 401:
        code = 'UNAUTHORIZED';
        break;
      case 403:
        code = 'FORBIDDEN';
        break;
      case 404:
        code = 'NOT_FOUND';
        break;
      case 413:
        code = 'BODY_TOO_LARGE';
        break;
      case 415:
        code = 'UNSUPPORTED_MEDIA_TYPE';
        break;
      default:
        break;
    }
  }
  const status = P05_PROBLEM_STATUS[code];
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/problem+json');
  res.end(JSON.stringify({ type: 'about:blank', title: code, status, code, requestId: randomUUID() }));
}

async function withTx<T>(pool: Pick<Pool, 'connect'>, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function admitProofIfEventPresent(
  deps: ClientHistoryHttpDeps,
  req: IncomingMessage,
  body: Record<string, unknown>,
  rawProof: P07ChannelProof,
  txClient?: PoolClient,
): Promise<P07ChannelProof> {
  const rawEventId = typeof body['externalEventId'] === 'string' && body['externalEventId'].trim().length > 0
    ? body['externalEventId']
    : headerValue(req, 'x-external-event-id');
  if (!rawEventId || rawEventId.trim().length === 0) {
    return rawProof;
  }
  const port = deps.proofAdmission ?? ProofAdmissionService;
  const receivedAt = typeof body['receivedAt'] === 'string' ? body['receivedAt'] : undefined;
  const admitInput = {
    connectionId: rawProof.connectionId,
    externalEventId: rawEventId,
    issuedAt: rawProof.issuedAt,
    ...(receivedAt !== undefined ? { receivedAt } : {}),
  };
  const admitted = txClient
    ? await port.admitForEvent(txClient, admitInput)
    : await withTx(deps.pool, (client) => port.admitForEvent(client, admitInput));
  return {
    ...rawProof,
    admission: admitted.admission,
  };
}

export async function dispatchClientHttpRequest(
  deps: ClientHistoryHttpDeps,
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  if (deps.readiness && !(await deps.readiness())) {
    return deny('NOT_READY');
  }

  const rawUrl = req.url ?? '';
  const qIndex = rawUrl.indexOf('?');
  const path = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
  const query = new URLSearchParams(qIndex === -1 ? '' : rawUrl.slice(qIndex + 1));
  const method = (req.method ?? '').toUpperCase();
  const context = decodeP07ChannelContext(await deps.resolveChannelContext(req));
  const idempotencyKey = headerValue(req, 'idempotency-key') ?? '';
  const ifMatch = headerValue(req, 'if-match');

  const invitationPorts = {
    ring: deps.ring,
    keySlots: deps.keySlots,
    gate: deps.gate,
    audit: deps.audit,
    activityPolicy: deps.activityPolicy,
    ...(deps.journal ? { journal: deps.journal } : {}),
  };

  const groupPorts = {
    ring: deps.ring,
    keySlots: deps.keySlots,
    gate: deps.gate,
    audit: deps.audit,
    ...(deps.journal ? { journal: deps.journal } : {}),
  };

  // 1. Group & invitations & notices
  if (method === 'GET' && path === '/api/v1/client/group') {
    const data = await withTx(deps.pool, (client) => getMyGroup(client, groupPorts, context));
    sendJson(res, 200, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/group/invitations') {
    const body = await readJsonBody(req);
    const destinationKind = body['destinationKind'];
    if (destinationKind !== 'NEW_GROUP' && destinationKind !== 'EXISTING_GROUP') {
      return deny('INVALID_REQUEST');
    }
    const data = await inviteToGroup(
      deps.pool,
      invitationPorts,
      {
        context,
        destinationKind,
        ...(typeof body['groupId'] === 'string' ? { groupId: body['groupId'] } : {}),
        targetNumber: typeof body['targetNumber'] === 'string' ? body['targetNumber'] : '',
        idempotencyKey,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
      },
    );
    sendJson(res, data.replayed ? 200 : 201, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/group/invitations/preview') {
    const body = await readJsonBody(req);
    const rawProof = decodeP07ChannelProof(body['proof']);
    const data = await withTx(deps.pool, async (client) => {
      const proof = await admitProofIfEventPresent(deps, req, body, rawProof, client);
      return previewInvitation(client, invitationPorts, {
        token: typeof body['token'] === 'string' ? body['token'] : '',
        claim: { context, proof },
      });
    });
    sendJson(res, 200, data);
    return;
  }
  const previewInviterMatch = /^\/api\/v1\/client\/group\/invitations\/([^/]+)\/preview-inviter$/.exec(path);
  const previewInviterId = previewInviterMatch?.[1];
  if (method === 'POST' && previewInviterId) {
    const invitationId = decodePathParam(previewInviterId);
    const data = await withTx(deps.pool, (client) =>
      previewInvitationForInviter(client, invitationPorts, {
        context,
        invitationId,
      }),
    );
    sendJson(res, 200, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/group/invitations/accept') {
    const body = await readJsonBody(req);
    const proof = await admitProofIfEventPresent(deps, req, body, decodeP07ChannelProof(body['proof']));
    const data = await acceptInvitation(
      deps.pool,
      invitationPorts,
      {
        claim: { context, proof },
        token: typeof body['token'] === 'string' ? body['token'] : '',
        ifMatch: typeof body['expectedDestinationVersion'] === 'number'
          ? String(body['expectedDestinationVersion'])
          : ifMatch,
        idempotencyKey,
      },
    );
    sendJson(res, data.replayed ? 200 : 201, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/group/invitations/decline') {
    const body = await readJsonBody(req);
    const proof = await admitProofIfEventPresent(deps, req, body, decodeP07ChannelProof(body['proof']));
    const data = await declineInvitation(
      deps.pool,
      invitationPorts,
      {
        claim: { context, proof },
        token: typeof body['token'] === 'string' ? body['token'] : '',
        idempotencyKey,
      },
    );
    sendJson(res, 200, data);
    return;
  }
  const reissueMatch = /^\/api\/v1\/client\/group\/invitations\/([^/]+)\/reissue$/.exec(path);
  const reissueInvId = reissueMatch?.[1];
  if (method === 'POST' && reissueInvId) {
    const data = await reissueInvitation(
      deps.pool,
      invitationPorts,
      {
        context,
        invitationId: decodePathParam(reissueInvId),
        idempotencyKey,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
      },
    );
    sendJson(res, data.replayed ? 200 : 201, data);
    return;
  }
  const revokeMatch = /^\/api\/v1\/client\/group\/invitations\/([^/]+)\/revoke$/.exec(path);
  const revokeInvId = revokeMatch?.[1];
  if (method === 'POST' && revokeInvId) {
    const data = await revokeInvitation(
      deps.pool,
      invitationPorts,
      {
        context,
        invitationId: decodePathParam(revokeInvId),
        idempotencyKey,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
      },
    );
    sendJson(res, 200, data);
    return;
  }
  const removalPreviewMatch = /^\/api\/v1\/client\/group\/members\/([^/]+)\/removal-preview$/.exec(path);
  const removalPreviewTargetId = removalPreviewMatch?.[1];
  if (method === 'POST' && removalPreviewTargetId) {
    const targetIdentityId = decodePathParam(removalPreviewTargetId);
    const data = await withTx(deps.pool, (client) =>
      previewRemoval(client, groupPorts, {
        context,
        targetIdentityId,
      }),
    );
    sendJson(res, 200, data);
    return;
  }
  const removeMemberMatch = /^\/api\/v1\/client\/group\/members\/([^/]+)\/remove$/.exec(path);
  const removeTargetId = removeMemberMatch?.[1];
  if (method === 'POST' && removeTargetId) {
    const body = await readJsonBody(req);
    const data = await removeMember(
      deps.pool,
      groupPorts,
      {
        context,
        targetIdentityId: decodePathParam(removeTargetId),
        idempotencyKey,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
        ...(typeof body['confirm'] === 'boolean' ? { confirm: body['confirm'] } : {}),
      },
    );
    sendJson(res, 200, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/group/leave') {
    const body = await readJsonBody(req);
    const data = await removeMember(
      deps.pool,
      groupPorts,
      {
        context,
        idempotencyKey,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
        ...(typeof body['confirm'] === 'boolean' ? { confirm: body['confirm'] } : {}),
      },
    );
    sendJson(res, 200, data);
    return;
  }
  const noticeAckMatch = /^\/api\/v1\/client\/group\/notices\/([^/]+)\/ack$/.exec(path);
  const ackNoticeId = noticeAckMatch?.[1];
  if (method === 'POST' && ackNoticeId) {
    const noticeId = decodePathParam(ackNoticeId);
    const data = await withTx(deps.pool, (client) =>
      ackMembershipNotice(client, deps.gate, {
        context,
        noticeId,
      }),
    );
    sendJson(res, 200, data);
    return;
  }

  // 2. Visibility settings
  if (method === 'GET' && path === '/api/v1/client/visibility-settings') {
    const result = await withTx(deps.pool, (client) => getVisibilitySettings(client, deps.gate, context));
    sendJson(res, 200, result.settings, result.settingsETag);
    return;
  }
  if (method === 'PUT' && path === '/api/v1/client/visibility-settings') {
    const body = await readJsonBody(req);
    const patch = decodeVisibilitySettingsPatch(body);
    const result = await updateVisibilitySettings(
      deps.pool,
      deps.audit,
      deps.ring,
      deps.gate,
      deps.journal,
      { context, idempotencyKey, ifMatch, patch },
    );
    sendJson(res, 200, result.settings, result.settingsETag);
    return;
  }

  // 3. History & Card (04b)
  if (method === 'GET' && path === '/api/v1/client/history') {
    const rawLimit = query.get('limit');
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    const cursor = query.get('cursor');
    const data = await readGroupHistoryWithPool(
      deps.pool,
      { ring: deps.ring, gate: deps.gate },
      { context, cursor, ...(limit !== undefined ? { limit } : {}) },
    );
    sendJson(res, 200, data);
    return;
  }

  // 4. 04c Client Files & Intake Drafts
  if (method === 'POST' && path === '/api/v1/client/intake-drafts') {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const body = await readJsonBody(req);
    const proof = await admitProofIfEventPresent(deps, req, body, decodeP07ChannelProof(body['proof']));
    const data = await deps.clientFiles.openIntakeDraft({
      context,
      proof,
      documentVersionId: typeof body['documentVersionId'] === 'string' ? body['documentVersionId'] : '',
      evidenceRef: typeof body['evidenceRef'] === 'string' ? body['evidenceRef'] : '',
      idempotencyKey,
    });
    sendJson(res, isReplayed(data) ? 200 : 201, data);
    return;
  }
  const draftCancelMatch = /^\/api\/v1\/client\/intake-drafts\/([^/]+)\/cancel$/.exec(path);
  const cancelDraftId = draftCancelMatch?.[1];
  if (method === 'POST' && cancelDraftId) {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const data = await deps.clientFiles.cancelIntakeDraft({
      context,
      draftId: decodePathParam(cancelDraftId),
      idempotencyKey,
    });
    sendJson(res, 200, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/file-intents') {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const body = await readJsonBody(req);
    const data = await deps.clientFiles.createFileIntent({
      context,
      ...(typeof body['draftId'] === 'string' ? { draftId: body['draftId'] } : {}),
      ...(typeof body['targetRequestHandle'] === 'string' ? { targetRequestHandle: body['targetRequestHandle'] } : {}),
      declaredMime: typeof body['declaredMime'] === 'string' ? body['declaredMime'] : '',
      declaredBytes: typeof body['declaredBytes'] === 'number' ? body['declaredBytes'] : -1,
      ...(typeof body['consentId'] === 'string' && body['consentId'].length > 0 ? { consentId: body['consentId'] } : {}),
      ...(typeof body['documentVersionId'] === 'string' && body['documentVersionId'].length > 0
        ? { documentVersionId: body['documentVersionId'] }
        : {}),
      ...(typeof body['evidenceRef'] === 'string' && body['evidenceRef'].length > 0
        ? { evidenceRef: body['evidenceRef'] }
        : {}),
      idempotencyKey,
    });
    sendJson(res, isReplayed(data) ? 200 : 201, data);
    return;
  }

  const fileUploadMatch = /^\/api\/v1\/client\/file-intents\/([^/]+)\/content$/.exec(path);
  if (method === 'PUT' && fileUploadMatch?.[1]) {
    if (!deps.clientFiles?.uploadFileAttempt) { return deny('NOT_READY'); }
    const rawBytes = await readBinaryBody(req, MAX_CLIENT_FILE_UPLOAD_BYTES);
    const data = await deps.clientFiles.uploadFileAttempt({
      context,
      intentId: decodePathParam(fileUploadMatch[1]),
      rawBytes,
    });
    sendJson(res, 201, data);
    return;
  }

  const fileMetaMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/files\/([^/]+)\/metadata$/.exec(path);
  if (method === 'GET' && fileMetaMatch?.[1] && fileMetaMatch[2]) {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const raw = (await deps.clientFiles.readFileMetadata({
      context,
      requestHandle: decodePathParam(fileMetaMatch[1]),
      fileId: decodePathParam(fileMetaMatch[2]),
    })) as { readonly id: unknown; readonly mime: unknown; readonly bytes: unknown };
    sendJson(res, 200, { id: raw.id, mime: raw.mime, bytes: raw.bytes });
    return;
  }
  const fileClaimMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/files\/([^/]+)\/claim$/.exec(path);
  if (method === 'POST' && fileClaimMatch?.[1] && fileClaimMatch[2]) {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const data = await deps.clientFiles.claimFileRead({
      context,
      requestHandle: decodePathParam(fileClaimMatch[1]),
      fileId: decodePathParam(fileClaimMatch[2]),
    });
    sendJson(res, 200, data);
    return;
  }
  const fileContentMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/files\/([^/]+)\/content$/.exec(path);
  if (method === 'GET' && fileContentMatch?.[1] && fileContentMatch[2]) {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const claimId = query.get('claimId') ?? '';
    const claimSecret = headerValue(req, 'x-file-claim-secret') ?? '';
    const content = await deps.clientFiles.streamFileContent({
      context,
      requestHandle: decodePathParam(fileContentMatch[1]),
      fileId: decodePathParam(fileContentMatch[2]),
      claimId,
      claimSecret,
    });
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', content.mime);
      res.setHeader('Content-Length', String(content.bytes.byteLength));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename="file.${extensionForMime(content.mime)}"`);
      res.statusCode = 200;
      await new Promise<void>((resolve) => {
        if (typeof res.once === 'function' && res.socket) {
          res.once('finish', resolve);
          res.once('close', resolve);
          res.end(content.bytes);
        } else {
          res.end(content.bytes);
          resolve();
        }
      });
    } finally {
      if (deps.clientFiles.releaseFileReadClaim && content.issueGeneration !== undefined) {
        await deps.clientFiles.releaseFileReadClaim({
          claimId,
          issueGeneration: content.issueGeneration,
          reason: 'CLOSED',
        }).catch(() => undefined);
      }
    }
    return;
  }
  const fileClaimReleaseMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/files\/([^/]+)\/claims\/([^/]+)\/release$/.exec(path);
  if (method === 'POST' && fileClaimReleaseMatch?.[1] && fileClaimReleaseMatch[2] && fileClaimReleaseMatch[3]) {
    if (!deps.clientFiles?.releaseFileReadClaim) { return deny('NOT_READY'); }
    const claimSecret = headerValue(req, 'x-file-claim-secret') ?? '';
    if (claimSecret.length < 16) {
      return deny('NOT_FOUND');
    }
    const body = await readJsonBody(req);
    const rawIssueGeneration = body['issueGeneration'];
    if (
      typeof rawIssueGeneration !== 'number'
      || !Number.isSafeInteger(rawIssueGeneration)
      || rawIssueGeneration < 1
    ) {
      return deny('INVALID_REQUEST');
    }
    const rawReason = body['reason'];
    if (rawReason !== 'CLOSED' && rawReason !== 'FENCED_ACK') {
      return deny('INVALID_REQUEST');
    }
    const data = await deps.clientFiles.releaseFileReadClaim({
      context,
      requestHandle: decodePathParam(fileClaimReleaseMatch[1]),
      fileId: decodePathParam(fileClaimReleaseMatch[2]),
      claimId: decodePathParam(fileClaimReleaseMatch[3]),
      claimSecret,
      issueGeneration: rawIssueGeneration,
      reason: rawReason,
    });
    sendJson(res, 200, data);
    return;
  }
  const consentRevokeMatch = /^\/api\/v1\/client\/consents\/([^/]+)\/revoke$/.exec(path);
  if (method === 'POST' && consentRevokeMatch?.[1]) {
    if (!deps.clientFiles?.revokeProcessingConsent) { return deny('NOT_READY'); }
    const data = await deps.clientFiles.revokeProcessingConsent({
      context,
      consentId: decodePathParam(consentRevokeMatch[1]),
      idempotencyKey,
    });
    sendJson(res, 200, data);
    return;
  }
  const fileDetachMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/files\/([^/]+)\/detach$/.exec(path);
  if (method === 'POST' && fileDetachMatch?.[1] && fileDetachMatch[2]) {
    if (!deps.clientFiles) { return deny('NOT_READY'); }
    const body = await readJsonBody(req);
    if (body['confirm'] !== true) {
      return deny('PRECONDITION_REQUIRED');
    }
    const requestHandle = decodePathParam(fileDetachMatch[1]);
    const fileId = decodePathParam(fileDetachMatch[2]);
    decodeDetachRequestFile({
      requestHandle,
      fileId,
      confirm: body['confirm'],
    });
    const data = await deps.clientFiles.detachFile({
      context,
      requestHandle,
      fileId,
      ifMatch,
      idempotencyKey,
    });
    const raw = (data ?? {}) as { readonly fileId?: string; readonly replayed?: boolean };
    sendJson(res, 200, {
      detached: true,
      fileId: raw.fileId ?? fileId,
      replayed: raw.replayed === true,
    });
    return;
  }

  // 5. 05a/05b Notifications, Number Prompts, Inquiries, Callbacks, Contact Tasks & Messages
  if (method === 'GET' && path === '/api/v1/client/notification-settings') {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort) { return deny('NOT_READY'); }
    const data = await withTx(deps.pool, (client) =>
      notificationsPort.getNotificationSettings(client, context),
    );
    sendJson(res, 200, data);
    return;
  }
  if (method === 'PUT' && path === '/api/v1/client/notification-settings') {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort) { return deny('NOT_READY'); }
    const parsed = await tryReadJsonObject(req);
    const body = parsed.ok ? parsed.body : {};
    const allowedKeys = new Set(['enabled', 'expectedVersion']);
    const invalidBody =
      !parsed.ok
      || Object.keys(body).some((k) => !allowedKeys.has(k))
      || typeof body['enabled'] !== 'boolean'
      || typeof body['expectedVersion'] !== 'number'
      || !Number.isInteger(body['expectedVersion']);
    const data = await notificationsPort.setReserveNotifications({
      context,
      enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : false,
      expectedVersion:
        typeof body['expectedVersion'] === 'number' && Number.isSafeInteger(body['expectedVersion'])
          ? body['expectedVersion']
          : -1,
      ...(invalidBody ? { invalidBody: true } : {}),
    });
    sendJson(res, 200, data);
    return;
  }
  if (method === 'GET' && path === '/api/v1/client/number-prompts/current') {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort) { return deny('NOT_READY'); }
    const data = await withTx(deps.pool, async (client) => {
      const { rows: [schemaRow] } = await client.query<{ present: boolean }>(
        `SELECT pg_catalog.to_regclass('foundation.endpoint_number_prompts') IS NOT NULL AS present`,
      );
      if (!schemaRow?.present) {
        return deny('NOT_READY');
      }
      return notificationsPort.readCurrentNumberPrompt
        ? notificationsPort.readCurrentNumberPrompt(client, context)
        : readCurrentNumberPrompt(
            client,
            {
              ring: deps.ring,
              keySlots: deps.keySlots,
              environment: deps.environment,
              gate: deps.gate,
            },
            context,
          );
    });
    sendJson(res, 200, data);
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/number-prompts/evaluate') {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort?.qualifyInboundActivity) { return deny('NOT_READY'); }
    const data = await notificationsPort.qualifyInboundActivity(context);
    sendJson(res, 200, data);
    return;
  }
  const promptConfirmMatch = /^\/api\/v1\/client\/number-prompts\/([^/]+)\/confirm$/.exec(path);
  if (method === 'POST' && promptConfirmMatch?.[1]) {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort) { return deny('NOT_READY'); }
    const parsed = await tryReadJsonObject(req);
    const body = parsed.ok ? parsed.body : {};
    let rawProof: P07ChannelProof | undefined;
    let invalidBody = !parsed.ok;
    let semanticBody = false;
    if (!invalidBody) {
      try {
        rawProof = decodeP07ChannelProof(body['proof']);
      } catch (error) {
        if (error instanceof P05DecodeError) {
          invalidBody = true;
          if (p05DecodeStatus(error).code === 'SEMANTIC') {
            semanticBody = true;
          }
        } else if (error instanceof RequestFailure && error.code === 'INVALID_REQUEST') {
          invalidBody = true;
        } else {
          throw error;
        }
      }
    }
    const proof = rawProof !== undefined ? await admitProofIfEventPresent(deps, req, body, rawProof) : undefined;
    const data = await notificationsPort.confirmNumberPrompt({
      context,
      promptId: decodePathParam(promptConfirmMatch[1]),
      ...(proof !== undefined ? { proof } : {}),
      ...(invalidBody ? { invalidBody: true } : {}),
      ...(semanticBody ? { semanticBody: true } : {}),
      ...(idempotencyKey.length > 0 ? { idempotencyKey } : {}),
    });
    const rec = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof rec['promptId'] === 'string' && typeof rec['state'] === 'string') {
      sendJson(res, 200, {
        promptId: rec['promptId'],
        state: rec['state'],
        replayed: rec['replayed'],
        ...(rec['replaced'] === true
          ? {
              replaced: true,
              bindingVersion: rec['bindingVersion'],
              changedAt: rec['changedAt'],
            }
          : rec['replaced'] === false
            ? {
                replaced: false,
                ...(rec['maxNewProfileHint'] === true ? { maxNewProfileHint: true } : {}),
              }
            : {}),
      });
    } else {
      sendJson(res, 200, data);
    }
    return;
  }
  const promptDismissMatch = /^\/api\/v1\/client\/number-prompts\/([^/]+)\/dismiss$/.exec(path);
  if (method === 'POST' && promptDismissMatch?.[1]) {
    const notificationsPort = deps.clientNotifications;
    if (!notificationsPort) { return deny('NOT_READY'); }
    const data = await notificationsPort.dismissNumberPrompt({
      context,
      promptId: decodePathParam(promptDismissMatch[1]),
    });
    sendJson(res, 200, data);
    return;
  }

  if (method === 'GET' && path === '/api/v1/client/contact-tasks/open') {
    if (!deps.clientContactTasks) { return deny('NOT_READY'); }
    const rows = await withTx(deps.pool, async (client) => {
      const { rows: [schemaRow] } = await client.query<{ present: boolean }>(
        `SELECT pg_catalog.to_regclass('foundation.callback_requests') IS NOT NULL AS present`,
      );
      if (!schemaRow?.present) {
        return deny('NOT_READY');
      }
      const reader = await lockReaderContext(client, deps.gate, context);
      const { rows: taskRows } = await client.query<{
        id: string;
        kind: string;
        state: string;
        request_id: string | null;
        created_at: Date | string;
      }>(
        `SELECT id, kind, state, request_id, created_at
           FROM foundation.callback_requests
          WHERE identity_id = $1::uuid
            AND state IN ('OPEN', 'ASSIGNED')
          ORDER BY created_at DESC, id DESC`,
        [reader.identityId],
      );
      return taskRows;
    });

    const items: {
      readonly taskId: string;
      readonly kind: string;
      readonly state: string;
      readonly requestHandle: string | null;
      readonly createdAt: string;
    }[] = [];

    for (const row of rows) {
      items.push({
        taskId: row.id,
        kind: row.kind,
        state: row.state,
        requestHandle: await sealRequestHandleOrNull(deps, context, row.request_id),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      });
    }

    sendJson(res, 200, { items });
    return;
  }

  if (method === 'GET' && path === '/api/v1/client/callback-context') {
    if (!deps.clientContactTasks) { return deny('NOT_READY'); }
    const data = await withTx(deps.pool, async (client) => {
      const { rows: [schemaRow] } = await client.query<{ present: boolean }>(
        `SELECT (pg_catalog.to_regclass('foundation.callback_requests') IS NOT NULL AND pg_catalog.to_regprocedure('foundation.p07_endpoint_number_current(uuid,uuid)') IS NOT NULL) AS present`,
      );
      if (!schemaRow?.present) {
        return deny('NOT_READY');
      }
      const reader = await lockReaderContext(client, deps.gate, context);
      const { rows: [period] } = await client.query<{ id: string }>(
        `SELECT id
           FROM foundation.phone_identity_numbers
          WHERE identity_id = $1::uuid
            AND valid_to IS NULL
          LIMIT 1`,
        [reader.identityId],
      );

      let numberPeriodId: string | null = null;
      let maskedNumber: string | null = null;
      let numberCurrent = false;

      if (period) {
        await deps.gate.assertScopeResolved(client, 'NUMBER', period.id, 'NOT_READY');
        const { rows: [cur] } = await client.query<{ is_current: boolean }>(
          `SELECT foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS is_current`,
          [reader.endpointId, reader.identityId],
        );
        numberPeriodId = period.id;
        numberCurrent = Boolean(cur?.is_current);
        maskedNumber = await readAndMaskIdentityPhone(
          client,
          {
            ring: deps.ring,
            keySlots: deps.keySlots,
            environment: deps.environment,
            gate: deps.gate,
          },
          reader.identityId,
          period.id,
        );
      }

      const { rows: [originRow] } = await client.query<{ city_selection_required: boolean }>(
        `SELECT NOT EXISTS (
           SELECT 1
             FROM foundation.request_channel_origins
            WHERE identity_id = $1::uuid
         ) AS city_selection_required`,
        [reader.identityId],
      );

      const { rows: cityRows } = await client.query<{ city_id: string; name: string }>(
        `SELECT sc.id AS city_id, scv.display_name AS name
           FROM foundation.service_cities sc
           JOIN foundation.service_city_versions scv
             ON scv.id = sc.current_version_id
            AND scv.city_id = sc.id
          WHERE sc.lifecycle = 'ACTIVE'
          ORDER BY scv.display_name ASC, sc.id ASC`,
      );

      return {
        numberPeriodId,
        maskedNumber,
        numberCurrent,
        citySelectionRequired: Boolean(originRow?.city_selection_required),
        cities: cityRows.map((c) => ({ cityId: c.city_id, name: c.name })),
      };
    });
    sendJson(res, 200, data);
    return;
  }

  if (method === 'POST' && path === '/api/v1/client/inquiries') {
    const tasksPort = deps.clientContactTasks;
    if (!tasksPort) { return deny('NOT_READY'); }
    const parsed = await tryReadJsonObject(req);
    const body = parsed.ok ? parsed.body : {};
    const allowedKeys = new Set(['text', 'cityId']);
    const invalidBody = !parsed.ok || Object.keys(body).some((k) => !allowedKeys.has(k));
    const hasCityId = Object.hasOwn(body, 'cityId') && body['cityId'] !== undefined;
    const rawCityId = !hasCityId
      ? undefined
      : (typeof body['cityId'] === 'string' && body['cityId'].length > 0 ? body['cityId'] : 'invalid');
    const data = await tasksPort.createGeneralInquiry({
      context,
      text: typeof body['text'] === 'string' ? body['text'] : '',
      ...(rawCityId !== undefined ? { cityId: rawCityId } : {}),
      idempotencyKey,
      ...(invalidBody ? { invalidBody: true } : {}),
    });
    sendJson(res, data.replayed ? 200 : 201, {
      task: await toClientContactTaskDto(deps, context, data.task),
      replayed: data.replayed,
    });
    return;
  }
  if (method === 'POST' && path === '/api/v1/client/callbacks') {
    const tasksPort = deps.clientContactTasks;
    if (!tasksPort) { return deny('NOT_READY'); }
    const parsed = await tryReadJsonObject(req);
    const body = parsed.ok ? parsed.body : {};
    const allowedKeys = new Set(['requestHandle', 'cityId', 'numberPeriodId', 'confirmCallToOwnNumber']);
    const hasRequestHandle = Object.hasOwn(body, 'requestHandle') && body['requestHandle'] !== undefined;
    const invalidHandle = hasRequestHandle && (typeof body['requestHandle'] !== 'string' || body['requestHandle'].length === 0);
    const invalidBody = !parsed.ok || Object.keys(body).some((k) => !allowedKeys.has(k)) || invalidHandle;
    const hasCityId = Object.hasOwn(body, 'cityId') && body['cityId'] !== undefined;
    const rawCityId = !hasCityId
      ? undefined
      : (typeof body['cityId'] === 'string' && body['cityId'].length > 0 ? body['cityId'] : 'invalid');
    const data = await tasksPort.requestCallback({
      context,
      ...(hasRequestHandle && !invalidHandle ? { requestHandle: body['requestHandle'] as string } : {}),
      ...(rawCityId !== undefined ? { cityId: rawCityId } : {}),
      numberPeriodId: typeof body['numberPeriodId'] === 'string' ? body['numberPeriodId'] : '',
      confirmCallToOwnNumber: body['confirmCallToOwnNumber'] === true,
      idempotencyKey,
      ...(invalidBody ? { invalidBody: true } : {}),
    });
    sendJson(res, data.replayed ? 200 : 201, {
      task: await toClientContactTaskDto(deps, context, data.task),
      replayed: data.replayed,
    });
    return;
  }
  const taskWithdrawMatch = /^\/api\/v1\/client\/contact-tasks\/([^/]+)\/withdraw$/.exec(path);
  if (method === 'POST' && taskWithdrawMatch?.[1]) {
    const tasksPort = deps.clientContactTasks;
    if (!tasksPort) { return deny('NOT_READY'); }
    const data = await tasksPort.withdrawContactTask({
      context,
      taskId: decodePathParam(taskWithdrawMatch[1]),
    });
    sendJson(res, 200, {
      task: await toClientContactTaskDto(deps, context, data.task),
      replayed: data.replayed,
    });
    return;
  }

  const messagesMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/messages$/.exec(path);
  if (method === 'GET' && messagesMatch?.[1]) {
    const messagesPort = deps.clientMessages;
    if (!messagesPort) { return deny('NOT_READY'); }
    const requestHandle = decodePathParam(messagesMatch[1]);
    const data = await withTx(deps.pool, (client) =>
      messagesPort.listClientMessages(client, {
        context,
        requestHandle,
      }),
    );
    sendJson(
      res,
      200,
      data.map((m) => ({
        id: m.id,
        authorKind: m.authorKind,
        requestVersion: m.requestVersion,
        createdAt: m.createdAt,
        body: m.body,
      })),
    );
    return;
  }
  if (method === 'POST' && messagesMatch?.[1]) {
    const messagesPort = deps.clientMessages;
    if (!messagesPort) { return deny('NOT_READY'); }
    const requestHandle = decodePathParam(messagesMatch[1]);
    const parsed = await tryReadJsonObject(req);
    const body = parsed.ok ? parsed.body : {};
    const invalidBody = !parsed.ok || Object.keys(body).some((k) => k !== 'text') || typeof body['text'] !== 'string';
    const data = await messagesPort.sendClientMessage({
      context,
      requestHandle,
      text: typeof body['text'] === 'string' ? body['text'] : '',
      ifMatch,
      idempotencyKey,
      ...(invalidBody ? { invalidBody: true } : {}),
    });
    sendJson(res, data.replayed ? 200 : 201, data);
    return;
  }

  const cardCmdMatch = /^\/api\/v1\/client\/requests\/([^/]+)\/commands\/([^/]+)$/.exec(path);
  const cmdHandle = cardCmdMatch?.[1];
  const cmdName = cardCmdMatch?.[2];
  if (method === 'POST' && cmdHandle && cmdName) {
    const requestHandle = decodePathParam(cmdHandle);
    const command = decodePathParam(cmdName);
    if (command === 'SendClientMessage' && deps.clientMessages) {
      const parsed = await tryReadJsonObject(req);
      const body = parsed.ok ? parsed.body : {};
      const invalidBody = !parsed.ok || Object.keys(body).some((k) => k !== 'text') || typeof body['text'] !== 'string';
      const data = await deps.clientMessages.sendClientMessage({
        context,
        requestHandle,
        text: typeof body['text'] === 'string' ? body['text'] : '',
        ifMatch,
        idempotencyKey,
        ...(invalidBody ? { invalidBody: true } : {}),
      });
      sendJson(res, data.replayed ? 200 : 201, data);
      return;
    }
    await withTx(deps.pool, (client) =>
      executeClientRequestCommand(
        client,
        { ring: deps.ring, gate: deps.gate, ...(deps.clientFiles ? { clientFiles: deps.clientFiles } : {}) },
        {
          context,
          requestHandle,
          command,
          ifMatch,
          idempotencyKey,
        },
      ),
    );
    return;
  }

  const cardMatch = /^\/api\/v1\/client\/requests\/([^/]+)$/.exec(path);
  const cardHandle = cardMatch?.[1];
  if (method === 'GET' && cardHandle) {
    const requestHandle = decodePathParam(cardHandle);
    const result = await withTx(deps.pool, (client) =>
      readClientCard(
        client,
        {
          ring: deps.ring,
          keySlots: deps.keySlots,
          environment: deps.environment,
          gate: deps.gate,
          audit: deps.audit,
          ...(deps.clientFiles ? { clientFiles: deps.clientFiles } : {}),
          ...(deps.clientMessages ? { clientMessages: deps.clientMessages } : {}),
        },
        {
          context,
          requestHandle,
        },
      ),
    );
    sendJson(res, 200, result.projection, result.etag);
    return;
  }

  return deny('NOT_FOUND');
}

@Catch()
export class ClientHistoryProblemFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<ServerResponse>();
    sendClientProblem(res, error);
  }
}

@Controller('api/v1/client')
export class ClientHistoryController {
  constructor(@Inject(CLIENT_HISTORY_HTTP) private readonly deps: ClientHistoryHttpDeps) {}

  @All(['*', ''])
  async handle(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    await dispatchClientHttpRequest(this.deps, req, res);
  }
}
