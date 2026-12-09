/**
 * P07-ADAPTER-CORE · D113: сетевой клиент шторки `apps/miniapp` для 5-го
 * bootstrap-маршрута, потоков `04c` и резервного подтверждения контакта MAX.
 *
 * Сеть инжектируется структурным `SheetFetch`, поэтому ни модуль, ни его тесты не
 * зависят от DOM. Заголовки платформы (`X-Telegram-Init-Data` / `X-Max-Init-Data`,
 * `X-Channel-Connection-Id`, `X-Request-Handle`, `X-File-Claim-Secret`) собираются
 * только здесь; в query-строку не попадает ни один секрет.
 */
import {
  bootstrapUrl, claimSecretHeaders, claimsUrl, contentUrl, decodeBootstrap, decodeClaim, decodeContactResult,
  decodeLaunchContext, initDataHeader, maxContactUrl, maxContextUrl, releaseBody, releaseUrl,
  requestHandleHeaders, sheetHeaders,
  type ContactPayload, type ContactResult, type FileClaim, type ReleaseReason, type SheetBootstrap, type SheetFile,
  type SheetLaunchContext, type SheetProvider,
} from './sheet-protocol.js';

export interface SheetResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  blob?(): Promise<Blob>;
}

export interface SheetRequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly cache: 'no-store';
  readonly credentials: 'same-origin';
  readonly redirect: 'error';
  readonly body?: string;
  readonly keepalive?: boolean;
  readonly signal?: AbortSignal;
}

export type SheetFetch = (url: string, init: SheetRequestInit) => Promise<SheetResponse>;

export type SheetFailureKind = 'NETWORK' | 'HTTP' | 'DECODE' | 'CLAIM_FENCED';

export class SheetRequestError extends Error {
  constructor(readonly kind: SheetFailureKind, readonly status: number) {
    super(kind);
    this.name = 'SheetRequestError';
  }
}

export interface SheetContext {
  readonly initData: string;
  readonly connectionId: string;
}

function jsonInit(method: 'GET' | 'POST', headers: Record<string, string>, body?: unknown,
  signal?: AbortSignal): SheetRequestInit {
  return {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  };
}

async function send(fetchImpl: SheetFetch, url: string, init: SheetRequestInit): Promise<SheetResponse> {
  let response: SheetResponse;
  try {
    response = await fetchImpl(url, init);
  } catch {
    throw new SheetRequestError('NETWORK', 0);
  }
  if (response.status === 409 || response.status === 412) {
    throw new SheetRequestError('CLAIM_FENCED', response.status);
  }
  if (!response.ok) { throw new SheetRequestError('HTTP', response.status); }
  return response;
}

async function decode<T>(read: (value: unknown) => T, response: SheetResponse): Promise<T> {
  try {
    return read(await response.json());
  } catch {
    throw new SheetRequestError('DECODE', response.status);
  }
}

/** `POST /api/v1/channels/<provider>/miniapp/files/bootstrap` с телом `{ actionToken }`. */
export async function bootstrapFiles(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  actionToken: string, signal?: AbortSignal): Promise<SheetBootstrap> {
  const response = await send(fetchImpl, bootstrapUrl(provider),
    jsonInit('POST', sheetHeaders(provider, context.initData, context.connectionId), { actionToken }, signal));
  return decode(decodeBootstrap, response);
}

/** `POST .../files/:fileId/claims` — краткоживущий грант чтения одного фото. */
export async function claimFile(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, fileId: string, signal?: AbortSignal): Promise<FileClaim> {
  const response = await send(fetchImpl, claimsUrl(provider, fileId),
    jsonInit('POST', { ...sheetHeaders(provider, context.initData, context.connectionId), ...requestHandleHeaders(requestHandle) },
      {}, signal));
  return decode(decodeClaim, response);
}

export interface ContentRequest {
  readonly url: string;
  readonly init: SheetRequestInit;
}

/** Запрос байтов фото: секрет гранта едет только заголовком `X-File-Claim-Secret`. */
export function contentRequest(provider: SheetProvider, context: SheetContext, requestHandle: string, fileId: string,
  claim: FileClaim, signal?: AbortSignal): ContentRequest {
  return {
    url: contentUrl(provider, fileId, claim.claimId),
    init: {
      method: 'GET',
      headers: {
        Accept: 'image/jpeg, image/png, image/webp',
        ...sheetHeaders(provider, context.initData, context.connectionId),
        ...requestHandleHeaders(requestHandle),
        ...claimSecretHeaders(claim.claimSecret),
      },
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    },
  };
}

export async function fetchPhoto(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, file: SheetFile, claim: FileClaim, signal?: AbortSignal): Promise<Blob> {
  const request = contentRequest(provider, context, requestHandle, file.id, claim, signal);
  const response = await send(fetchImpl, request.url, request.init);
  const blob = await response.blob?.();
  if (blob?.type !== file.mime || blob.size !== file.bytes) { throw new SheetRequestError('DECODE', response.status); }
  return blob;
}

/** `POST .../release` с `keepalive: true`: вызывается на `pagehide` / `visibilitychange`. */
export async function releaseClaim(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, fileId: string, claim: FileClaim, reason: ReleaseReason): Promise<boolean> {
  const init: SheetRequestInit = {
    ...jsonInit('POST', {
      ...sheetHeaders(provider, context.initData, context.connectionId),
      ...requestHandleHeaders(requestHandle),
      ...claimSecretHeaders(claim.claimSecret),
    }, releaseBody(claim, reason)),
    keepalive: true,
  };
  const response = await fetchImpl(releaseUrl(provider, fileId, claim.claimId), init);
  if (!response.ok) { return false; }
  const body: unknown = await response.json().catch(() => null);
  const payload = typeof body === 'object' && body !== null && 'data' in body ? body.data : body;
  return !(typeof payload === 'object' && payload !== null && 'released' in payload && payload.released === false);
}

export interface TrackedClaim {
  readonly fileId: string;
  readonly claim: FileClaim;
}

/**
 * Реестр активных claim-ов: при закрытии или сворачивании шторки каждый из них
 * освобождается через `keepalive`-запрос. Повторный вызов не дублирует release.
 */
export class ClaimRegistry {
  private readonly active = new Map<string, TrackedClaim>();
  private revision = 0;

  track(fileId: string, claim: FileClaim): void {
    this.active.set(claim.claimId, { fileId, claim });
  }

  take(claimId: string): TrackedClaim | undefined {
    const item = this.active.get(claimId);
    this.active.delete(claimId);
    return item;
  }

  /** Забирает все неосвобождённые claim-ы; повторный вызов вернёт пустой список. */
  drain(): readonly TrackedClaim[] {
    this.revision += 1;
    const pending = [...this.active.values()];
    this.active.clear();
    return pending;
  }

  get size(): number {
    return this.active.size;
  }

  get generation(): number { return this.revision; }
}

/** A hidden sheet still needs the in-flight response to release the server-side claim. */
export async function acquirePhotoClaim(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, fileId: string, registry: ClaimRegistry): Promise<FileClaim | null> {
  const generation = registry.generation;
  const claim = await claimFile(fetchImpl, provider, context, requestHandle, fileId, AbortSignal.timeout(10_000));
  if (generation !== registry.generation) {
    await releaseTrackedClaims(fetchImpl, provider, context, requestHandle, [{ fileId, claim }], 'CLOSED');
    return null;
  }
  registry.track(fileId, claim);
  return claim;
}

/** Освобождение всех claim-ов; отказ отдельного release не блокирует остальные. */
export async function releaseTrackedClaims(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, tracked: readonly TrackedClaim[], reason: ReleaseReason): Promise<number> {
  const released = await Promise.all(tracked.map(async (item) => {
    try {
      return await releaseClaim(fetchImpl, provider, context, requestHandle, item.fileId, item.claim, reason);
    } catch {
      // Освобождение гранта — best effort: страница уже закрывается, ошибку не показываем.
      return false;
    }
  }));
  return released.filter(Boolean).length;
}

export interface ContactSubmission {
  readonly authDate: string;
  readonly phone: string;
  readonly hash: string;
}

/** `POST /api/v1/channels/max/miniapp/contact/:connectionId` (резерв `MAX_MINIAPP_CONTACT`). */
/**
 * `POST /api/v1/channels/max/miniapp/context` — определить подключение по `initData`.
 *
 * Возвращает `null` при любом отказе: шторка в этом случае показывает «вернитесь
 * в чат». Никаких догадок — только то, что подтвердил сервер.
 */
export async function resolveMaxLaunchContext(fetchImpl: SheetFetch, initData: string,
  signal?: AbortSignal): Promise<SheetLaunchContext | null> {
  const init = jsonInit('POST', { Accept: 'application/json', [initDataHeader('max')]: initData },
    { initData }, signal);
  let response: SheetResponse;
  try {
    response = await fetchImpl(maxContextUrl(), init);
  } catch {
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  return decodeLaunchContext(body, response.status);
}

export async function submitMaxContact(fetchImpl: SheetFetch, context: SheetContext,
  payload: ContactPayload, signal?: AbortSignal): Promise<ContactResult> {
  const submission: ContactSubmission = { authDate: payload.authDate, phone: payload.phone, hash: payload.hash };
  const init = jsonInit('POST', { Accept: 'application/json', [initDataHeader('max')]: context.initData,
    'X-Channel-Connection-Id': context.connectionId }, submission, signal);
  let response: SheetResponse;
  try {
    response = await fetchImpl(maxContactUrl(context.connectionId), init);
  } catch {
    return { kind: 'FAILED' };
  }
  const body: unknown = await response.json().catch(() => null);
  return decodeContactResult(body, response.status);
}
