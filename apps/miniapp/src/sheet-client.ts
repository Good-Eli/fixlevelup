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
  initDataHeader, maxContactUrl, releaseBody, releaseUrl, requestHandleHeaders, sheetHeaders,
  type ContactPayload, type ContactResult, type FileClaim, type ReleaseReason, type SheetBootstrap, type SheetProvider,
} from './sheet-protocol.js';

export interface SheetResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export interface SheetRequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly cache: 'no-store';
  readonly credentials: 'same-origin';
  readonly redirect: 'error';
  readonly body?: string;
  readonly keepalive?: boolean;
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

function jsonInit(method: 'GET' | 'POST', headers: Record<string, string>, body?: unknown): SheetRequestInit {
  return {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  actionToken: string): Promise<SheetBootstrap> {
  const response = await send(fetchImpl, bootstrapUrl(provider),
    jsonInit('POST', sheetHeaders(provider, context.initData, context.connectionId), { actionToken }));
  return decode(decodeBootstrap, response);
}

/** `POST .../files/:fileId/claims` — краткоживущий грант чтения одного фото. */
export async function claimFile(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, fileId: string): Promise<FileClaim> {
  const response = await send(fetchImpl, claimsUrl(provider, fileId),
    jsonInit('POST', { ...sheetHeaders(provider, context.initData, context.connectionId), ...requestHandleHeaders(requestHandle) }, {}));
  return decode(decodeClaim, response);
}

export interface ContentRequest {
  readonly url: string;
  readonly init: SheetRequestInit;
}

/** Запрос байтов фото: секрет гранта едет только заголовком `X-File-Claim-Secret`. */
export function contentRequest(provider: SheetProvider, context: SheetContext, requestHandle: string, fileId: string,
  claim: FileClaim): ContentRequest {
  return {
    url: contentUrl(provider, fileId, claim.claimId),
    init: jsonInit('GET', {
      ...sheetHeaders(provider, context.initData, context.connectionId),
      ...requestHandleHeaders(requestHandle),
      ...claimSecretHeaders(claim.claimSecret),
    }),
  };
}

/** `POST .../release` с `keepalive: true`: вызывается на `pagehide` / `visibilitychange`. */
export async function releaseClaim(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, fileId: string, claim: FileClaim, reason: ReleaseReason): Promise<void> {
  const init: SheetRequestInit = {
    ...jsonInit('POST', {
      ...sheetHeaders(provider, context.initData, context.connectionId),
      ...requestHandleHeaders(requestHandle),
      ...claimSecretHeaders(claim.claimSecret),
    }, releaseBody(claim, reason)),
    keepalive: true,
  };
  await fetchImpl(releaseUrl(provider, fileId, claim.claimId), init);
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
  private readonly released = new Set<string>();

  track(fileId: string, claim: FileClaim): void {
    this.active.set(claim.claimId, { fileId, claim });
  }

  untrack(claimId: string): void {
    this.active.delete(claimId);
  }

  /** Забирает все неосвобождённые claim-ы; повторный вызов вернёт пустой список. */
  drain(): readonly TrackedClaim[] {
    const pending: TrackedClaim[] = [];
    for (const item of this.active.values()) {
      if (this.released.has(item.claim.claimId)) { continue; }
      this.released.add(item.claim.claimId);
      pending.push(item);
    }
    this.active.clear();
    return pending;
  }

  get size(): number {
    return this.active.size;
  }
}

/** Освобождение всех claim-ов; отказ отдельного release не блокирует остальные. */
export async function releaseTrackedClaims(fetchImpl: SheetFetch, provider: SheetProvider, context: SheetContext,
  requestHandle: string, tracked: readonly TrackedClaim[], reason: ReleaseReason): Promise<number> {
  let released = 0;
  for (const item of tracked) {
    try {
      await releaseClaim(fetchImpl, provider, context, requestHandle, item.fileId, item.claim, reason);
      released += 1;
    } catch {
      // Освобождение гранта — best effort: страница уже закрывается, ошибку не показываем.
    }
  }
  return released;
}

export interface ContactSubmission {
  readonly authDate: string;
  readonly phone: string;
  readonly hash: string;
}

/** `POST /api/v1/channels/max/miniapp/contact/:connectionId` (резерв `MAX_MINIAPP_CONTACT`). */
export async function submitMaxContact(fetchImpl: SheetFetch, context: SheetContext,
  payload: ContactPayload): Promise<ContactResult> {
  const submission: ContactSubmission = { authDate: payload.authDate, phone: payload.phone, hash: payload.hash };
  const init = jsonInit('POST', { Accept: 'application/json', [initDataHeader('max')]: context.initData,
    'X-Channel-Connection-Id': context.connectionId }, submission);
  let response: SheetResponse;
  try {
    response = await fetchImpl(maxContactUrl(context.connectionId), init);
  } catch {
    return { kind: 'FAILED' };
  }
  const body: unknown = await response.json().catch(() => null);
  return decodeContactResult(body, response.status);
}
