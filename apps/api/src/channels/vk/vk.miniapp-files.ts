/**
 * P07-VK · 5 маршрутов просмотра опубликованных фотографий `04c` (`JPEG / PNG / WebP`)
 * в шторке `apps/miniapp` (`/vk/files`, `Q04c-5`, `D113`, `D118`)
 * (docs/P07-VK-CONTRACT.md §8.4).
 *
 * Маршруты (`/api/v1/channels/vk/miniapp/files/...`):
 *   1. `POST /bootstrap` (`{ actionToken }` из `#ui=<actionToken>&c=<connectionId>` → `{ requestHandle, files }` без `sourceKind`)
 *   2. `GET /:fileId/metadata` (без `sourceKind`)
 *   3. `POST /:fileId/claims`
 *   4. `GET /:fileId/claims/:claimId/content` (`Content-Type: image/jpeg | image/png | image/webp`, `X-Content-Type-Options: nosniff`)
 *   5. `POST /:fileId/claims/:claimId/release` (`{ issueGeneration, reason }`)
 *
 * Инварианты:
 *   * Любая query-строка (`?`) на всех 5 маршрутах отклоняется с `400` (`INVALID_REQUEST`).
 *   * На все ответы (включая ошибки) выставляется `Cache-Control: no-store, no-cache, max-age=0, must-revalidate` и `Pragma: no-cache`.
 *   * Аутентификация: `X-Vk-Launch-Params` (`verifyVkLaunchParams`) + `X-Channel-Connection-Id` (+ `X-Request-Handle` / `X-File-Claim-Secret`).
 */
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  All,
  Body,
  Catch,
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseFilters,
} from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { decodeP07ChannelContext, type P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import type { Pool } from 'pg';
import {
  admitClientFileRead,
  authorizeClientFileMetadata,
  claimClientFileRead,
  listVisibleClientFilesForCard,
  releaseClientFileReadClaimForClient,
} from '../../files/client-files/access.js';
import type { ClientFilesServicePorts } from '../../files/client-files/types.js';
import { authorizeClientRead } from '../../history/access/authorize.js';
import { sendClientProblem } from '../../history/http/client-routes.js';
import { sealClientHandle } from '../../requests/crypto/client-handle.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { createPgUiActionStore, UI_ACTION_TOKEN_PATTERN } from '../shared/living-card-runner.js';
import type { ConnectionSecretMaterial } from '../shared/ports.js';
import { verifyVkLaunchParams } from './vk.codec.js';
import { VK_PROVIDER } from './vk.types.js';

export const VK_MINIAPP_FILES_DEPS = Symbol('VK_MINIAPP_FILES_DEPS');

export interface VkMiniAppVerifyOptions {
  readonly maxAgeSeconds?: number | undefined;
  readonly futureSkewSeconds?: number | undefined;
}

export interface VkMiniAppResolvedConnection {
  readonly material: ConnectionSecretMaterial;
  readonly expectedAppId?: string | undefined;
  readonly state: 'ACTIVE' | 'SUSPENDED';
  readonly maintenance: boolean;
}

export interface VkMiniAppFilesDeps extends Pick<
  ClientFilesServicePorts,
  'audit' | 'gate' | 'ledger' | 'ring' | 'storage' | 'runtimeEpoch' | 'fStorageReader' | 'limits'
> {
  readonly pool: Pick<Pool, 'connect'>;
  readonly expectedEnvironment: 'SYNTHETIC' | 'LIVE';
  readonly resolveConnection: (connectionId: string) => Promise<VkMiniAppResolvedConnection | null>;
  readonly verifyOptions?: VkMiniAppVerifyOptions | undefined;
  readonly now?: (() => Date) | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const CACHE_NO_STORE = 'no-store, no-cache, max-age=0, must-revalidate';

function applyNoStoreHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', CACHE_NO_STORE);
  res.setHeader('Pragma', 'no-cache');
}

function sendMiniAppClientProblem(res: ServerResponse, error: unknown): void {
  applyNoStoreHeaders(res);
  const originalSetHeader = res.setHeader.bind(res);
  res.setHeader = (name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() === 'cache-control') {
      return originalSetHeader(name, CACHE_NO_STORE);
    }
    return originalSetHeader(name, value);
  };
  try {
    sendClientProblem(res, error);
  } finally {
    res.setHeader = originalSetHeader;
  }
}

function uniqueHeader(req: IncomingMessage, name: string): string | undefined {
  const distinct = (req as Partial<IncomingMessage>).headersDistinct?.[name.toLowerCase()];
  if (distinct !== undefined) {
    return distinct.length === 1 ? distinct[0] : undefined;
  }
  const value = req.headers[name.toLowerCase()];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function sendJsonNoStore(res: ServerResponse, status: number, body: unknown): void {
  applyNoStoreHeaders(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function assertNoQueryString(req: IncomingMessage): void {
  if ((req.url ?? '').includes('?')) {
    deny('INVALID_REQUEST');
  }
}

async function authenticateVkMiniAppRequest(
  deps: VkMiniAppFilesDeps,
  req: IncomingMessage,
): Promise<P07ChannelContext> {
  assertNoQueryString(req);

  const connectionId = uniqueHeader(req, 'x-channel-connection-id')?.toLowerCase();
  const launchParams = uniqueHeader(req, 'x-vk-launch-params');
  if (connectionId === undefined || !UUID_RE.test(connectionId) || !launchParams || launchParams.length > 8192) {
    return deny('CHANNEL_ORIGIN_REQUIRED');
  }

  const connection = await deps.resolveConnection(connectionId);
  if (
    connection === null
    || connection.material.provider !== VK_PROVIDER
    || connection.material.environment !== deps.expectedEnvironment
    || connection.state !== 'ACTIVE'
    || connection.maintenance
  ) {
    return deny('CHANNEL_NOT_READY');
  }
  if (!connection.material.appSecret || !connection.expectedAppId) {
    return deny('CHANNEL_NOT_READY');
  }

  const verified = verifyVkLaunchParams({
    rawQuery: launchParams,
    appSecret: connection.material.appSecret,
    expectedAppId: connection.expectedAppId,
    now: deps.now?.() ?? new Date(),
    maxAgeSeconds: deps.verifyOptions?.maxAgeSeconds,
    futureSkewSeconds: deps.verifyOptions?.futureSkewSeconds,
  });
  if (verified === null) {
    throw new UnauthorizedException();
  }

  return decodeP07ChannelContext({
    provider: VK_PROVIDER,
    connectionId,
    environment: connection.material.environment,
    subject: verified.vkUserId,
  });
}

function requireRequestHandle(req: IncomingMessage): string {
  const handle = uniqueHeader(req, 'x-request-handle');
  if (!handle || handle.length < 8 || handle.length > 512) {
    return deny('INVALID_REQUEST');
  }
  return handle;
}

function requireClaimSecret(req: IncomingMessage): string {
  const secret = uniqueHeader(req, 'x-file-claim-secret');
  if (!secret || secret.length < 16 || secret.length > 512) {
    return deny('INVALID_REQUEST');
  }
  return secret;
}

function parseReleaseBody(body: unknown): { readonly issueGeneration: number; readonly reason: 'CLOSED' | 'FENCED_ACK' } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return deny('INVALID_REQUEST');
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !('issueGeneration' in obj) || !('reason' in obj)) {
    return deny('INVALID_REQUEST');
  }
  const issueGeneration = obj['issueGeneration'];
  const reason = obj['reason'];
  if (typeof issueGeneration !== 'number' || !Number.isSafeInteger(issueGeneration) || issueGeneration < 1) {
    return deny('INVALID_REQUEST');
  }
  if (reason !== 'CLOSED' && reason !== 'FENCED_ACK') {
    return deny('INVALID_REQUEST');
  }
  return { issueGeneration, reason };
}

@Catch()
export class VkMiniAppFilesProblemFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<ServerResponse>();
    applyNoStoreHeaders(res);
    if (error instanceof HttpException && !(error instanceof RequestFailure)) {
      const status = error.getStatus();
      sendJsonNoStore(res, status, { code: status === 401 ? 'UNAUTHORIZED' : 'HTTP_ERROR' });
      return;
    }
    sendMiniAppClientProblem(res, error);
  }
}

@Controller('api/v1/channels/vk/miniapp/files')
@UseFilters(VkMiniAppFilesProblemFilter)
export class VkMiniAppFilesController {
  constructor(@Inject(VK_MINIAPP_FILES_DEPS) private readonly deps: VkMiniAppFilesDeps) {}

  /** 1. `POST /api/v1/channels/vk/miniapp/files/bootstrap` — без `sourceKind`. */
  @Post('bootstrap')
  async bootstrap(
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    applyNoStoreHeaders(res);
    const context = await authenticateVkMiniAppRequest(this.deps, req);
    if (
      body === null
      || typeof body !== 'object'
      || Array.isArray(body)
      || Object.keys(body).length !== 1
      || !('actionToken' in body)
      || typeof body.actionToken !== 'string'
      || !UI_ACTION_TOKEN_PATTERN.test(body.actionToken)
    ) {
      return deny('INVALID_REQUEST');
    }

    const action = await createPgUiActionStore(this.deps.pool).resolve({
      token: body.actionToken,
      connectionId: context.connectionId,
      subject: context.subject,
    });
    if (
      action.outcome !== 'RESOLVED'
      || action.action.actionKind !== 'OPEN_FILES_SHEET'
      || !UUID_RE.test(action.action.targetRef)
    ) {
      return deny('NOT_FOUND');
    }

    const head = await this.deps.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
    if (!head.attestedAfterRestore) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    const client = await this.deps.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const access = await authorizeClientRead(client, this.deps.gate, {
        context,
        requestId: action.action.targetRef,
        mode: 'READ',
        requestLock: 'SHARE',
        lockFileRuntimeEpoch: true,
        requireFilesVisible: true,
      });
      const visible = await listVisibleClientFilesForCard(client, {
        requestId: access.requestId,
        originConsentId: access.originConsentId,
      });
      const files = visible
        .filter((file) => PHOTO_MIMES.has(file.mime))
        .map((file) => ({ id: file.id, mime: file.mime, bytes: file.bytes }));

      if (files.length > 0) {
        await this.deps.audit.record('P07_READ_CLIENT_FILE', randomUUID(), {
          requestId: access.requestId,
          readerIdentityId: access.reader.identityId,
          readerEndpointId: access.reader.endpointId,
          stage: 'SHEET_BOOTSTRAP',
        });
      }

      const requestHandle = sealClientHandle(this.deps.ring, access, {
        purpose: 'CARD_READ',
        readerIdentityId: access.reader.identityId,
        readerEndpointId: access.reader.endpointId,
      });
      await client.query('COMMIT');
      sendJsonNoStore(res, 200, { requestHandle, files });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { discard = true; });
      throw error;
    } finally {
      client.release(discard);
    }
  }

  /** 2. `GET /api/v1/channels/vk/miniapp/files/:fileId/metadata` — без `sourceKind`. */
  @Get(':fileId/metadata')
  async metadata(
    @Param('fileId') fileId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    applyNoStoreHeaders(res);
    const context = await authenticateVkMiniAppRequest(this.deps, req);
    const requestHandle = requireRequestHandle(req);
    if (!UUID_RE.test(fileId)) {
      return deny('NOT_FOUND');
    }
    const meta = await authorizeClientFileMetadata(this.deps.pool, this.deps, {
      context,
      requestHandle,
      fileId: fileId.toLowerCase(),
    });
    if (!PHOTO_MIMES.has(meta.mime)) {
      return deny('NOT_FOUND');
    }
    sendJsonNoStore(res, 200, { id: meta.id, mime: meta.mime, bytes: meta.bytes });
  }

  /** 3. `POST /api/v1/channels/vk/miniapp/files/:fileId/claims`. */
  @Post(':fileId/claims')
  async createClaim(
    @Param('fileId') fileId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    applyNoStoreHeaders(res);
    const context = await authenticateVkMiniAppRequest(this.deps, req);
    const requestHandle = requireRequestHandle(req);
    if (!UUID_RE.test(fileId)) {
      return deny('NOT_FOUND');
    }
    const claim = await claimClientFileRead(this.deps.pool, this.deps, {
      context,
      requestHandle,
      fileId: fileId.toLowerCase(),
    });
    if (!PHOTO_MIMES.has(claim.mime)) {
      await releaseClientFileReadClaimForClient(this.deps.pool, this.deps, {
        context,
        requestHandle,
        fileId: fileId.toLowerCase(),
        claimId: claim.claimId,
        claimSecret: claim.claimSecret,
        issueGeneration: claim.issueGeneration,
        reason: 'CLOSED',
      }).catch(() => undefined);
      return deny('NOT_FOUND');
    }
    sendJsonNoStore(res, 201, claim);
  }

  /** 4. `GET /api/v1/channels/vk/miniapp/files/:fileId/claims/:claimId/content`. */
  @Get(':fileId/claims/:claimId/content')
  async content(
    @Param('fileId') fileId: string,
    @Param('claimId') claimId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    applyNoStoreHeaders(res);
    const context = await authenticateVkMiniAppRequest(this.deps, req);
    const requestHandle = requireRequestHandle(req);
    const claimSecret = requireClaimSecret(req);
    if (!UUID_RE.test(fileId) || !UUID_RE.test(claimId)) {
      return deny('NOT_FOUND');
    }
    const content = await admitClientFileRead(this.deps.pool, this.deps, {
      context,
      requestHandle,
      fileId: fileId.toLowerCase(),
      claimId: claimId.toLowerCase(),
      claimSecret,
    });
    if (!PHOTO_MIMES.has(content.mime)) {
      return deny('NOT_FOUND');
    }
    applyNoStoreHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', content.mime);
    res.setHeader('Content-Length', String(content.bytes.byteLength));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(content.bytes);
  }

  /** 5. `POST /api/v1/channels/vk/miniapp/files/:fileId/claims/:claimId/release`. */
  @Post(':fileId/claims/:claimId/release')
  async release(
    @Param('fileId') fileId: string,
    @Param('claimId') claimId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    applyNoStoreHeaders(res);
    const context = await authenticateVkMiniAppRequest(this.deps, req);
    const requestHandle = requireRequestHandle(req);
    const claimSecret = requireClaimSecret(req);
    if (!UUID_RE.test(fileId) || !UUID_RE.test(claimId)) {
      return deny('NOT_FOUND');
    }
    const parsed = parseReleaseBody(body);
    const result = await releaseClientFileReadClaimForClient(this.deps.pool, this.deps, {
      context,
      requestHandle,
      fileId: fileId.toLowerCase(),
      claimId: claimId.toLowerCase(),
      claimSecret,
      issueGeneration: parsed.issueGeneration,
      reason: parsed.reason,
    });
    sendJsonNoStore(res, 200, result);
  }

  /** Заглушка для неизвестных подмаршрутов с принудительным `no-store`. */
  @All('*')
  fallback(@Res() res: ServerResponse): void {
    applyNoStoreHeaders(res);
    deny('NOT_FOUND');
  }
}

/**
 * Прямой диспетчер 5 маршрутов `vk.miniapp-files.ts` для HTTP-тестов без NestJS DI.
 * Гарантирует `Cache-Control: no-store` и `400` на query-параметры даже на ошибках.
 */
export async function dispatchVkMiniAppFilesRequest(
  deps: VkMiniAppFilesDeps,
  req: IncomingMessage,
  res: ServerResponse,
  parsedBody?: unknown,
): Promise<void> {
  const controller = new VkMiniAppFilesController(deps);
  applyNoStoreHeaders(res);
  try {
    const rawUrl = req.url ?? '';
    if (rawUrl.includes('?')) {
      deny('INVALID_REQUEST');
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const prefix = '/api/v1/channels/vk/miniapp/files';
    if (!rawUrl.startsWith(prefix)) {
      deny('NOT_FOUND');
    }
    const suffix = rawUrl.slice(prefix.length);

    if (method === 'POST' && suffix === '/bootstrap') {
      await controller.bootstrap(req, res, parsedBody);
      return;
    }
    const metaMatch = /^\/([^/]+)\/metadata$/u.exec(suffix);
    if (method === 'GET' && metaMatch?.[1]) {
      await controller.metadata(decodeURIComponent(metaMatch[1]), req, res);
      return;
    }
    const claimMatch = /^\/([^/]+)\/claims$/u.exec(suffix);
    if (method === 'POST' && claimMatch?.[1]) {
      await controller.createClaim(decodeURIComponent(claimMatch[1]), req, res);
      return;
    }
    const contentMatch = /^\/([^/]+)\/claims\/([^/]+)\/content$/u.exec(suffix);
    if (method === 'GET' && contentMatch?.[1] && contentMatch[2]) {
      await controller.content(
        decodeURIComponent(contentMatch[1]),
        decodeURIComponent(contentMatch[2]),
        req,
        res,
      );
      return;
    }
    const releaseMatch = /^\/([^/]+)\/claims\/([^/]+)\/release$/u.exec(suffix);
    if (method === 'POST' && releaseMatch?.[1] && releaseMatch[2]) {
      await controller.release(
        decodeURIComponent(releaseMatch[1]),
        decodeURIComponent(releaseMatch[2]),
        req,
        res,
        parsedBody,
      );
      return;
    }
    deny('NOT_FOUND');
  } catch (error) {
    applyNoStoreHeaders(res);
    if (error instanceof HttpException && !(error instanceof RequestFailure)) {
      const status = error.getStatus();
      sendJsonNoStore(res, status, { code: status === 401 ? 'UNAUTHORIZED' : 'HTTP_ERROR' });
      return;
    }
    sendMiniAppClientProblem(res, error);
  }
}
