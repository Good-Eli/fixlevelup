/**
 * P07-VK · HTTP-контроллер входящих событий Callback API `v = "5.199"`
 * (`POST /channels/vk/callback/:connectionId`): 256 KiB лимит, plaintext `"ok"` /
 * `confirmationToken`, строгий UUID `:connectionId`, `SUSPENDED`/чужой `group_id` -> `403`,
 * неверный `secret` -> `401`, неподдерживаемая `v` -> `400`, активный лизинг -> `503`,
 * сбой до `Tx 2` -> `500`
 * (docs/P07-VK-CONTRACT.md §2.1–§2.3, §3.1).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Controller, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import type { VerifiedEvent } from '../shared/ports.js';
import { VkCodecError, decodeVkCallbackEnvelope } from './vk.codec.js';
import type { VkCallbackDispatchResult } from './vk.living-card.js';
import {
  VK_WEBHOOK_BODY_LIMIT_BYTES,
  type VkConnectionConfig,
  type VkEnvelopeMetadata,
} from './vk.types.js';

export const VK_WEBHOOK_HTTP_DEPS = Symbol('VK_WEBHOOK_HTTP_DEPS');

export interface VkResolvedConnection {
  readonly config: VkConnectionConfig;
  readonly state: 'ACTIVE' | 'SUSPENDED';
  readonly maintenance?: boolean | undefined;
}

export interface VkEventHandleOptions {
  readonly maintenance?: boolean | undefined;
}

export interface VkWebhookHttpDeps {
  readonly resolveConnection: (
    connectionId: string,
  ) => Promise<VkResolvedConnection | null> | VkResolvedConnection | null;
  readonly handleEvent: (
    event: VerifiedEvent,
    metadata: VkEnvelopeMetadata,
    options?: VkEventHandleOptions,
  ) => Promise<VkCallbackDispatchResult>;
  readonly expectedEnvironment: 'SYNTHETIC' | 'LIVE';
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  readonly now?: (() => Date) | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CACHE_NO_STORE = 'no-store, no-cache, max-age=0, must-revalidate';

function writePlainText(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', CACHE_NO_STORE);
  res.setHeader('Pragma', 'no-cache');
  res.end(body);
}

function readSingleHeader(req: IncomingMessage, name: string): string | undefined {
  const lower = name.toLowerCase();
  const distinct = (req as Partial<IncomingMessage>).headersDistinct?.[lower];
  if (distinct !== undefined) {
    return distinct.length === 1 && typeof distinct[0] === 'string' && distinct[0].length > 0
      ? distinct[0]
      : undefined;
  }
  const value = req.headers[lower];
  if (Array.isArray(value)) {
    return value.length === 1 && typeof value[0] === 'string' && value[0].length > 0
      ? value[0]
      : undefined;
  }
  return typeof value === 'string' && value.length > 0 ? value : undefined;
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
    const finish = (
      outcome: { readonly ok: true; readonly buf: Buffer } | { readonly ok: false; readonly status: 413 | 400 },
    ): void => {
      if (settled) {
        return;
      }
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

function mapCodecRejection(code: VkCodecError['code']): { readonly status: 400 | 401 | 403 | 404 | 413; readonly body: string } {
  switch (code) {
    case 'PAYLOAD_TOO_LARGE':
      return { status: 413, body: 'PAYLOAD_TOO_LARGE' };
    case 'SIGNATURE_INVALID':
      return { status: 401, body: 'SIGNATURE_INVALID' };
    case 'GROUP_MISMATCH':
      return { status: 403, body: 'GROUP_MISMATCH' };
    case 'CONNECTION_UNKNOWN':
      return { status: 404, body: 'CONNECTION_UNKNOWN' };
    case 'VERSION_UNSUPPORTED':
    case 'SCHEMA_UNSUPPORTED':
      return { status: 400, body: 'BAD_REQUEST' };
  }
}

export async function handleVkCallbackHttpRequest(
  deps: VkWebhookHttpDeps,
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
    writePlainText(input.res, 404, 'CONNECTION_UNKNOWN');
    return;
  }

  let rawBodyBuf: Buffer;
  if (input.rawBodyOverride !== undefined) {
    if (input.rawBodyOverride.byteLength > VK_WEBHOOK_BODY_LIMIT_BYTES) {
      deps.logger?.event('channel_webhook_rejected');
      writePlainText(input.res, 413, 'PAYLOAD_TOO_LARGE');
      return;
    }
    rawBodyBuf = Buffer.from(input.rawBodyOverride);
  } else {
    const read = await readBoundedRawBody(input.req, input.parsedBody, VK_WEBHOOK_BODY_LIMIT_BYTES);
    if (!read.ok) {
      deps.logger?.event('channel_webhook_rejected');
      writePlainText(input.res, read.status, read.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST');
      return;
    }
    rawBodyBuf = read.buf;
  }

  let connection: VkResolvedConnection | null;
  try {
    connection = await deps.resolveConnection(connectionId);
  } catch {
    deps.logger?.event('channel_inbox_failed');
    writePlainText(input.res, 503, 'INBOX_UNAVAILABLE');
    return;
  }

  if (
    connection === null
    || connection.config.connectionId.toLowerCase() !== connectionId
    || connection.config.environment !== deps.expectedEnvironment
  ) {
    deps.logger?.event('channel_webhook_rejected');
    writePlainText(input.res, 404, 'CONNECTION_UNKNOWN');
    return;
  }

  if (connection.state !== 'ACTIVE') {
    deps.logger?.event('channel_webhook_rejected');
    writePlainText(input.res, 403, 'CONNECTION_SUSPENDED');
    return;
  }

  const receivedAt = (deps.now?.() ?? new Date()).toISOString();
  let decoded;
  try {
    decoded = decodeVkCallbackEnvelope(
      {
        connectionId,
        headers: {},
        body: rawBodyBuf,
        sourceAddress: (input.req.socket as { readonly remoteAddress?: string } | undefined)?.remoteAddress ?? '127.0.0.1',
      },
      connection.config,
      receivedAt,
    );
  } catch (error) {
    if (error instanceof VkCodecError) {
      deps.logger?.event('channel_webhook_rejected');
      const mapped = mapCodecRejection(error.code);
      writePlainText(input.res, mapped.status, mapped.body);
      return;
    }
    deps.logger?.event('channel_inbox_failed');
    writePlainText(input.res, 500, 'INTERNAL_ERROR');
    return;
  }

  if (decoded.kind === 'CONFIRMATION') {
    writePlainText(input.res, 200, connection.config.confirmationToken);
    return;
  }

  try {
    const result = await deps.handleEvent(decoded.event, decoded.metadata, {
      maintenance: connection.maintenance === true,
    });
    if (result.httpStatus === 200) {
      if (result.accepted) {
        deps.logger?.event('channel_inbox_accepted');
      }
      writePlainText(input.res, 200, 'ok');
      return;
    }
    deps.logger?.event('channel_inbox_failed');
    writePlainText(input.res, result.httpStatus, result.body);
  } catch {
    deps.logger?.event('channel_inbox_failed');
    writePlainText(input.res, 500, 'INTERNAL_ERROR');
  }
}

@Controller('channels/vk/callback')
export class VkWebhookController {
  constructor(@Inject(VK_WEBHOOK_HTTP_DEPS) private readonly deps: VkWebhookHttpDeps) {}

  @Post(':connectionId')
  async handleCallback(
    @Param('connectionId') connectionId: string,
    @Req() req: IncomingMessage & { rawBody?: Buffer },
    @Res() res: ServerResponse,
    @Body() parsedBody: unknown,
  ): Promise<void> {
    await handleVkCallbackHttpRequest(this.deps, {
      connectionId,
      req,
      res,
      parsedBody,
    });
  }
}
