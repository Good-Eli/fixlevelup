/**
 * P07-MAX · HTTP-транспорт входящих webhook MAX и резервного приёма контакта Mini App
 * (docs/P07-MAX-CONTRACT.md §1, §3.1, §4.1; D113, MAX-S2).
 *
 * Маршруты:
 *   * `POST /channels/max/webhook/:connectionId`
 *   * `POST /channels/max/miniapp/contact/:connectionId`
 *   * `POST /api/v1/channels/max/miniapp/contact/:connectionId` (совместимость с `apps/miniapp`)
 *   * `POST /api/v1/channels/max/miniapp/context` — определение подключения по `initData`
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Controller, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { RequestFailure } from '../../common/request-failure.js';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import type { ConnectionSecretMaterial, MiniAppContactIntakePort, VerifiedEvent } from '../shared/ports.js';
import {
  decodeMaxWebhookEnvelope,
  MaxCodecError,
  verifyMaxWebhookSecret,
} from './max.codec.js';
import { parseMaxJsonLossless } from './max.int64-json.js';
import { MaxProofError } from './max.proof.js';
import {
  MAX_PROVIDER,
  MAX_WEBHOOK_BODY_LIMIT_BYTES,
  type MaxEnvelopeMetadata,
} from './max.types.js';

export const MAX_WEBHOOK_HTTP_DEPS = Symbol('MAX_WEBHOOK_HTTP_DEPS');

export interface MaxResolvedConnection {
  readonly material: ConnectionSecretMaterial;
  readonly state: 'ACTIVE' | 'SUSPENDED';
  readonly maintenance?: boolean | undefined;
}

/**
 * Результат определения подключения по подписанному `initData`.
 *
 * Мини-приложение открывается не только из нашей кнопки-диплинка: у бота есть
 * собственная кнопка запуска (`https://app.fixlevelup.ru/max/app` без
 * `?startapp=`), и тогда `connectionId` в ссылке отсутствует. `initData` при
 * этом всё равно подписан токеном бота, поэтому подключение определяется
 * криптографически — перебором настроенных ботов, без доверия к клиенту.
 */
export interface MaxInitDataResolution {
  readonly connectionId: string;
  readonly subject: string;
  readonly chatAddress?: string | undefined;
}

export interface MaxEventHandleOptions {
  readonly maintenance?: boolean | undefined;
}

export interface MaxWebhookHttpDeps {
  readonly resolveConnection: (connectionId: string) => Promise<MaxResolvedConnection | null> | MaxResolvedConnection | null;
  readonly handleEvent: (event: VerifiedEvent, metadata: MaxEnvelopeMetadata, options?: MaxEventHandleOptions) => Promise<unknown>;
  readonly acceptAndDispatch?: ((
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    options?: MaxEventHandleOptions,
  ) => Promise<{ readonly accepted: boolean; readonly inboxId: string; readonly duplicate?: boolean }>) | undefined;
  readonly miniAppContactVerifier: MiniAppContactIntakePort;
  /**
   * Определение подключения по подписанному `initData` (см. `MaxInitDataResolution`).
   * Необязателен: без него маршрут `/miniapp/context` отвечает `404`.
   */
  readonly resolveConnectionByInitData?:
    ((initData: string) => Promise<MaxInitDataResolution | null>) | undefined;
  readonly resolveChatAddress?: ((connectionId: string, subject: string) => Promise<string | null>) | undefined;
  readonly expectedEnvironment: 'SYNTHETIC' | 'LIVE';
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  readonly now?: (() => Date) | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.end(JSON.stringify(body));
}

function readSingleHeaderState(
  req: IncomingMessage,
  name: string,
): { readonly state: 'ABSENT' } | { readonly state: 'DUPLICATE' } | { readonly state: 'SINGLE'; readonly value: string } {
  const lower = name.toLowerCase();
  const distinct = (req as Partial<IncomingMessage>).headersDistinct?.[lower];
  if (distinct !== undefined) {
    if (distinct.length === 0) { return { state: 'ABSENT' }; }
    if (distinct.length > 1) { return { state: 'DUPLICATE' }; }
    const only = distinct[0];
    return typeof only === 'string' && only.length > 0 ? { state: 'SINGLE', value: only } : { state: 'ABSENT' };
  }
  const value = req.headers[lower];
  if (Array.isArray(value)) {
    if (value.length === 0) { return { state: 'ABSENT' }; }
    if (value.length > 1) { return { state: 'DUPLICATE' }; }
    const only = value[0];
    return typeof only === 'string' && only.length > 0 ? { state: 'SINGLE', value: only } : { state: 'ABSENT' };
  }
  return typeof value === 'string' && value.length > 0 ? { state: 'SINGLE', value } : { state: 'ABSENT' };
}

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const res = readSingleHeaderState(req, name);
  return res.state === 'SINGLE' ? res.value : undefined;
}

function flattenHeaders(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const distinct = (req as Partial<IncomingMessage>).headersDistinct;
  if (distinct !== undefined) {
    for (const [key, values] of Object.entries(distinct)) {
      const lower = key.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(out, lower)) {
        out[lower] = undefined;
      } else {
        out[lower] = values !== undefined && values.length === 1 ? values[0] : undefined;
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(out, lower)) {
      out[lower] = undefined;
    } else {
      out[lower] = Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value;
    }
  }
  return out;
}

async function readBoundedRawBody(
  req: IncomingMessage & { rawBody?: Buffer },
  parsedBody: unknown,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly buf: Buffer } | { readonly ok: false; readonly status: 413 | 400 }> {
  const contentLength = readSingleHeader(req, 'content-length');
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413 };
    }
  }
  if (Buffer.isBuffer(req.rawBody)) {
    return req.rawBody.byteLength > maxBytes ? { ok: false, status: 413 } : { ok: true, buf: req.rawBody };
  }
  if (Buffer.isBuffer(parsedBody)) {
    return parsedBody.byteLength > maxBytes ? { ok: false, status: 413 } : { ok: true, buf: parsedBody };
  }
  if (typeof parsedBody === 'string') {
    const buf = Buffer.from(parsedBody, 'utf8');
    return buf.byteLength > maxBytes ? { ok: false, status: 413 } : { ok: true, buf };
  }
  if (parsedBody !== undefined) {
    // Предохранитель от потери точности >53-битных int64 и искажения сырых байтов для HMAC:
    // заранее распарсенный JSON (в т.ч. null/примитивы/объекты) без исходного rawBody отклоняется fail-closed.
    return { ok: false, status: 400 };
  }
  if (req.readableEnded || req.destroyed) {
    return { ok: false, status: 400 };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
      req.off('close', onClose);
    };
    const finish = (outcome: { readonly ok: true; readonly buf: Buffer } | { readonly ok: false; readonly status: 413 | 400 }): void => {
      if (settled) { return; }
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.pause();
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      finish({ ok: true, buf: Buffer.concat(chunks, total) });
    };
    const onError = (): void => {
      chunks.length = 0;
      finish({ ok: false, status: 400 });
    };
    const onClose = (): void => {
      if (!req.complete) {
        chunks.length = 0;
        finish({ ok: false, status: 400 });
      }
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
    req.on('close', onClose);
  });
}

/** Обработчик `POST /channels/max/webhook/:connectionId` (для NestJS и прямых HTTP-тестов). */
export async function handleMaxWebhookHttpRequest(
  deps: MaxWebhookHttpDeps,
  input: {
    readonly connectionId: string;
    readonly req: IncomingMessage & { rawBody?: Buffer };
    readonly res: ServerResponse;
    readonly rawBodyOverride?: Uint8Array | undefined;
    readonly parsedBody?: unknown;
  },
): Promise<void> {
  const connectionId = input.connectionId.toLowerCase();
  if (!UUID_RE.test(connectionId)) {
    deps.logger?.event('channel_webhook_rejected');
    writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
    return;
  }

  let rawBodyBuf: Buffer;
  if (input.rawBodyOverride !== undefined) {
    if (input.rawBodyOverride.byteLength > MAX_WEBHOOK_BODY_LIMIT_BYTES) {
      deps.logger?.event('channel_webhook_rejected');
      writeJson(input.res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    rawBodyBuf = Buffer.from(input.rawBodyOverride);
  } else {
    const read = await readBoundedRawBody(input.req, input.parsedBody, MAX_WEBHOOK_BODY_LIMIT_BYTES);
    if (!read.ok) {
      deps.logger?.event('channel_webhook_rejected');
      writeJson(input.res, read.status, { ok: false, code: read.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST' });
      return;
    }
    rawBodyBuf = read.buf;
  }

  let connection: MaxResolvedConnection | null;
  try {
    connection = await deps.resolveConnection(connectionId);
  } catch {
    deps.logger?.event('channel_inbox_failed');
    writeJson(input.res, 503, { ok: false, code: 'INBOX_UNAVAILABLE' });
    return;
  }
  if (connection === null || connection.material.provider !== MAX_PROVIDER
    || connection.material.environment !== deps.expectedEnvironment) {
    deps.logger?.event('channel_webhook_rejected');
    writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
    return;
  }
  if (connection.state !== 'ACTIVE') {
    deps.logger?.event('channel_webhook_rejected');
    writeJson(input.res, 403, { ok: false, code: 'CONNECTION_SUSPENDED' });
    return;
  }

  const headers = flattenHeaders(input.req);
  try {
    verifyMaxWebhookSecret(headers, connection.material.activeWebhookSecrets);
  } catch (error) {
    if (error instanceof MaxCodecError && error.code === 'SIGNATURE_INVALID') {
      deps.logger?.event('channel_webhook_rejected');
      writeJson(input.res, 401, { ok: false, code: 'SIGNATURE_INVALID' });
      return;
    }
    throw error;
  }

  const receivedAt = (deps.now?.() ?? new Date()).toISOString();
  try {
    const decoded = decodeMaxWebhookEnvelope(
      {
        connectionId,
        headers,
        body: rawBodyBuf,
        sourceAddress: input.req.socket.remoteAddress ?? '127.0.0.1',
      },
      connection.material,
      receivedAt,
    );
    const eventOptions: MaxEventHandleOptions = { maintenance: connection.maintenance === true };
    if (deps.acceptAndDispatch) {
      const dispatch = await deps.acceptAndDispatch(decoded.event, decoded.metadata, eventOptions);
      if (dispatch.accepted) {
        deps.logger?.event('channel_inbox_accepted');
      }
    } else {
      await deps.handleEvent(decoded.event, decoded.metadata, eventOptions);
      deps.logger?.event('channel_inbox_accepted');
    }
    writeJson(input.res, 200, { ok: true });
  } catch (error) {
    if (error instanceof MaxCodecError) {
      deps.logger?.event('channel_webhook_rejected');
      const status = error.code === 'PAYLOAD_TOO_LARGE' ? 413 : error.code === 'CONNECTION_UNKNOWN' ? 404 : 400;
      writeJson(input.res, status, { ok: false, code: error.code });
      return;
    }
    deps.logger?.event('channel_inbox_failed');
    writeJson(input.res, 500, { ok: false, code: 'INTERNAL_ERROR' });
  }
}

/** Обработчик `POST /(api/v1/)channels/max/miniapp/contact/:connectionId` (`MAX_MINIAPP_CONTACT`). */
export async function handleMaxMiniAppContactHttpRequest(
  deps: MaxWebhookHttpDeps,
  input: {
    readonly connectionId: string;
    readonly req: IncomingMessage & { rawBody?: Buffer };
    readonly res: ServerResponse;
    readonly parsedBody?: unknown;
  },
): Promise<void> {
  if ((input.req.url ?? '').includes('?')) {
    writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
    return;
  }

  const connectionId = input.connectionId.toLowerCase();
  if (!UUID_RE.test(connectionId)) {
    writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
    return;
  }

  const read = await readBoundedRawBody(input.req, input.parsedBody, 65_536);
  if (!read.ok) {
    writeJson(input.res, read.status, { ok: false, code: read.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST' });
    return;
  }

  let connection: MaxResolvedConnection | null;
  try {
    connection = await deps.resolveConnection(connectionId);
  } catch {
    deps.logger?.event('channel_inbox_failed');
    writeJson(input.res, 503, { ok: false, code: 'INBOX_UNAVAILABLE' });
    return;
  }
  if (connection === null || connection.material.provider !== MAX_PROVIDER
    || connection.material.environment !== deps.expectedEnvironment) {
    writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
    return;
  }
  if (connection.state !== 'ACTIVE') {
    writeJson(input.res, 403, { ok: false, code: 'CONNECTION_SUSPENDED' });
    return;
  }
  if (connection.maintenance === true) {
    writeJson(input.res, 503, { ok: false, code: 'CHANNEL_NOT_READY' });
    return;
  }

  let bodyObj: Record<string, unknown>;
  try {
    const parsed = parseMaxJsonLossless(FATAL_UTF8.decode(read.buf));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
      return;
    }
    bodyObj = parsed as Record<string, unknown>;
  } catch {
    writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
    return;
  }

  const headerInitState = readSingleHeaderState(input.req, 'x-max-init-data');
  if (headerInitState.state === 'DUPLICATE') {
    writeJson(input.res, 401, { ok: false, code: 'MINIAPP_INIT_DATA_INVALID' });
    return;
  }
  const headerInitData = headerInitState.state === 'SINGLE' ? headerInitState.value : undefined;
  const bodyInitData = typeof bodyObj['initData'] === 'string' ? bodyObj['initData'] : undefined;
  const initData = headerInitData ?? bodyInitData;
  if (!initData) {
    writeJson(input.res, 401, { ok: false, code: 'MINIAPP_INIT_DATA_INVALID' });
    return;
  }

  const contactRaw = (bodyObj['contact'] !== null && typeof bodyObj['contact'] === 'object' && !Array.isArray(bodyObj['contact']))
    ? (bodyObj['contact'] as Record<string, unknown>)
    : bodyObj;
  const hasContactFields = typeof contactRaw['phone'] === 'string'
    && (typeof contactRaw['authDate'] === 'string' || typeof contactRaw['authDate'] === 'number')
    && typeof contactRaw['hash'] === 'string';

  const errorCode = typeof bodyObj['error'] === 'string' ? bodyObj['error'] : undefined;
  const expectedSubject = typeof bodyObj['expectedSubject'] === 'string' ? bodyObj['expectedSubject'] : undefined;
  const receivedAt = (deps.now?.() ?? new Date()).toISOString();

  try {
    const verdict = await deps.miniAppContactVerifier.verifyAndNormalizeContact(connection.material, {
      initData,
      ...(hasContactFields
        ? {
            contact: {
              phone: contactRaw['phone'] as string,
              authDate: contactRaw['authDate'] as string | number,
              hash: contactRaw['hash'] as string,
            },
          }
        : {}),
      ...(errorCode !== undefined ? { error: errorCode } : {}),
      ...(expectedSubject !== undefined ? { expectedSubject } : {}),
      rawBody: read.buf,
      receivedAt,
    });

    if (verdict.kind === 'REFUSED') {
      writeJson(input.res, 409, { ok: false, code: 'CONTACT_REFUSED' });
      return;
    }

    const bodyDigestPrefix = createHash('sha256').update(read.buf).digest('hex').slice(0, 16);
    const authDateSec = String(Math.floor(Date.parse(verdict.extracted.issuedAt) / 1000));
    const externalEventId = `max-miniapp:${connectionId}:${verdict.subject}:${authDateSec}:${bodyDigestPrefix}`;

    const resolvedChatAddress = verdict.chatAddress
      ?? (await deps.resolveChatAddress?.(connectionId, verdict.subject))
      ?? `user:${verdict.subject}`;

    const verifiedEvent: VerifiedEvent = {
      provider: MAX_PROVIDER,
      connectionId,
      environment: connection.material.environment,
      subject: verdict.subject,
      chatAddress: resolvedChatAddress,
      externalEventId,
      kind: 'CONTACT',
      receivedAt,
      payloadSha256: verdict.payloadSha256,
      proof: verdict.extracted,
      textBody: null,
      actionToken: null,
      callbackData: null,
      permissionChange: null,
      attachments: [],
    };
    await deps.handleEvent(
      verifiedEvent,
      {
        updateType: 'message_created',
        timestampMs: Date.parse(verdict.extracted.issuedAt),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.parse(verdict.extracted.issuedAt),
        extractedProof: verdict.extracted,
        proofError: null,
      },
      { maintenance: false },
    );
    deps.logger?.event('channel_inbox_accepted');
    writeJson(input.res, 200, { ok: true });
  } catch (error) {
    if (error instanceof MaxProofError) {
      const status = error.code === 'MINIAPP_INIT_DATA_INVALID' || error.code === 'MINIAPP_INIT_DATA_EXPIRED'
        ? 401
        : 422;
      writeJson(input.res, status, { ok: false, code: error.code });
      return;
    }
    if (error instanceof RequestFailure) {
      const status = error.code === 'CHANNEL_NOT_READY' ? 503 : error.getStatus();
      writeJson(input.res, status, { ok: false, code: error.code });
      return;
    }
    deps.logger?.event('channel_inbox_failed');
    writeJson(input.res, 500, { ok: false, code: 'INTERNAL_ERROR' });
  }
}

/**
 * Обработчик `POST /(api/v1/)channels/max/miniapp/context`.
 *
 * Зачем нужен: у бота MAX есть СВОЯ кнопка запуска мини-приложения. Она открывает
 * зарегистрированный URL напрямую — `https://app.fixlevelup.ru/max/app` без
 * `?startapp=`, поэтому `connectionId` в ссылке отсутствует (живая проверка
 * 09.12.2026: `query: пуст`, `start_param` в `initData` нет). Шторка в этом
 * случае не знает, к какому подключению обращаться.
 *
 * Определение подключения опирается ТОЛЬКО на криптографию: `initData` подписан
 * токеном бота, поэтому перебор настроенных ботов даёт ровно один подходящий.
 * Клиентские значения (`connectionId` из тела, заголовки) не принимаются.
 */
export async function handleMaxMiniAppContextHttpRequest(
  deps: MaxWebhookHttpDeps,
  input: {
    readonly req: IncomingMessage & { rawBody?: Buffer };
    readonly res: ServerResponse;
    readonly parsedBody?: unknown;
  },
): Promise<void> {
  if ((input.req.url ?? '').includes('?')) {
    writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
    return;
  }

  const resolve = deps.resolveConnectionByInitData;
  if (resolve === undefined) {
    writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
    return;
  }

  const read = await readBoundedRawBody(input.req, input.parsedBody, 65_536);
  if (!read.ok) {
    writeJson(input.res, read.status, { ok: false, code: read.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST' });
    return;
  }

  let bodyObj: Record<string, unknown>;
  try {
    const parsed = parseMaxJsonLossless(FATAL_UTF8.decode(read.buf));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
      return;
    }
    bodyObj = parsed as Record<string, unknown>;
  } catch {
    writeJson(input.res, 400, { ok: false, code: 'INVALID_REQUEST' });
    return;
  }

  const headerInitState = readSingleHeaderState(input.req, 'x-max-init-data');
  if (headerInitState.state === 'DUPLICATE') {
    writeJson(input.res, 401, { ok: false, code: 'MINIAPP_INIT_DATA_INVALID' });
    return;
  }
  const headerInitData = headerInitState.state === 'SINGLE' ? headerInitState.value : undefined;
  const bodyInitData = typeof bodyObj['initData'] === 'string' ? bodyObj['initData'] : undefined;
  const initData = headerInitData ?? bodyInitData;
  if (!initData) {
    writeJson(input.res, 401, { ok: false, code: 'MINIAPP_INIT_DATA_INVALID' });
    return;
  }

  try {
    const resolved = await resolve(initData);
    if (resolved === null) {
      writeJson(input.res, 404, { ok: false, code: 'CONNECTION_UNKNOWN' });
      return;
    }
    writeJson(input.res, 200, {
      ok: true,
      connectionId: resolved.connectionId,
      subject: resolved.subject,
      ...(resolved.chatAddress !== undefined ? { chatAddress: resolved.chatAddress } : {}),
    });
  } catch (error) {
    if (error instanceof MaxProofError) {
      const status = error.code === 'MINIAPP_INIT_DATA_INVALID' || error.code === 'MINIAPP_INIT_DATA_EXPIRED'
        ? 401
        : 422;
      writeJson(input.res, status, { ok: false, code: error.code });
      return;
    }
    deps.logger?.event('channel_inbox_failed');
    writeJson(input.res, 500, { ok: false, code: 'INTERNAL_ERROR' });
  }
}

@Controller()
export class MaxWebhookController {
  constructor(@Inject(MAX_WEBHOOK_HTTP_DEPS) private readonly deps: MaxWebhookHttpDeps) {}

  @Post('channels/max/webhook/:connectionId')
  @HttpCode(200)
  async webhook(
    @Param('connectionId') connectionId: string,
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    await handleMaxWebhookHttpRequest(this.deps, { connectionId, req, res, parsedBody: body });
  }

  @Post('channels/max/miniapp/contact/:connectionId')
  @HttpCode(200)
  async miniappContact(
    @Param('connectionId') connectionId: string,
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    await handleMaxMiniAppContactHttpRequest(this.deps, { connectionId, req, res, parsedBody: body });
  }

  @Post('api/v1/channels/max/miniapp/contact/:connectionId')
  @HttpCode(200)
  async miniappContactApiV1(
    @Param('connectionId') connectionId: string,
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    await handleMaxMiniAppContactHttpRequest(this.deps, { connectionId, req, res, parsedBody: body });
  }

  @Post('channels/max/miniapp/context')
  @HttpCode(200)
  async miniappContext(
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    await handleMaxMiniAppContextHttpRequest(this.deps, { req, res, parsedBody: body });
  }

  @Post('api/v1/channels/max/miniapp/context')
  @HttpCode(200)
  async miniappContextApiV1(
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() body: unknown,
  ): Promise<void> {
    await handleMaxMiniAppContextHttpRequest(this.deps, { req, res, parsedBody: body });
  }
}
