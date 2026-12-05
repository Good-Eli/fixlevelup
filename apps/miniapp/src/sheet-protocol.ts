/**
 * P07-ADAPTER-CORE · D113: канонический транспорт `OPEN_MINIAPP_SHEET` и чистые
 * правила шторки `apps/miniapp` (docs/P07-ADAPTER-CONTRACT.md §2.3, §2.8.4).
 *
 * Модуль намеренно не касается DOM, сети и React: только разбор `#ui=<actionToken>&c=<connectionId>`,
 * маршруты 5-го bootstrap-маршрута и `04c`-потоков, photo-only фильтр `JPEG / PNG / WebP`
 * (`Q04c-5`) и строгие декодеры ответов. Всё это проверяется тестами без браузера.
 */

export const SHEET_PROVIDERS = ['telegram', 'max'] as const;
export type SheetProvider = (typeof SHEET_PROVIDERS)[number];

/** Маршруты, на которых монтируются шторки. `/` остаётся техническим стендом P01. */
export const SHEET_ROUTES = {
  '/tg/files': { kind: 'FILES', provider: 'telegram' },
  '/max/files': { kind: 'FILES', provider: 'max' },
  '/max/request': { kind: 'REQUEST', provider: 'max' },
} as const;

export type SheetRoute =
  | { readonly kind: 'FOUNDATION' }
  | { readonly kind: 'FILES'; readonly provider: SheetProvider }
  | { readonly kind: 'REQUEST'; readonly provider: SheetProvider }
  | { readonly kind: 'UNKNOWN' };

/** Разбор пути: стенд P01 только на `/`, шторки — только на трёх разрешённых путях. */
export function resolveSheetRoute(pathname: string): SheetRoute {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (normalized === '/' || normalized === '') { return { kind: 'FOUNDATION' }; }
  if (normalized === '/tg/files') { return { kind: 'FILES', provider: 'telegram' }; }
  if (normalized === '/max/files') { return { kind: 'FILES', provider: 'max' }; }
  if (normalized === '/max/request') { return { kind: 'REQUEST', provider: 'max' }; }
  return { kind: 'UNKNOWN' };
}

/** Максимальная длина fragment-строки по контракту: строго меньше 80 символов. */
export const SHEET_FRAGMENT_LIMIT = 80;

/** Query-параметры, которых не должно быть на клиентских маршрутах шторки вовсе. */
export const FORBIDDEN_QUERY_KEYS = ['requestHandle', 'requestId', 'initData', 'claimSecret', 'actionToken'] as const;

export type SheetRefusal =
  | 'FRAGMENT_ABSENT'
  | 'FRAGMENT_TOO_LONG'
  | 'FRAGMENT_MALFORMED'
  | 'FORBIDDEN_QUERY';

export type SheetFragmentResult =
  | { readonly ok: true; readonly actionToken: string; readonly connectionId: string }
  | { readonly ok: false; readonly reason: SheetRefusal };

const CONNECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ACTION_TOKEN = /^[A-Za-z0-9_-]{8,64}$/u;

function splitParams(raw: string): Map<string, string> | null {
  const params = new Map<string, string>();
  for (const pair of raw.split('&')) {
    if (pair === '') { continue; }
    const separator = pair.indexOf('=');
    if (separator <= 0) { return null; }
    const key = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (params.has(key) || value === '') { return null; }
    params.set(key, value);
  }
  return params;
}

/**
 * Единственный разбор стартового контекста шторки: `#ui=<actionToken>&c=<connectionId>`.
 * Query-строка не участвует в разборе никогда, а любые `requestHandle`/`requestId`
 * (и прочие секреты) в ней — безопасный отказ ещё до сетевого вызова.
 */
export function parseSheetFragment(fragment: string, search = ''): SheetFragmentResult {
  if (search !== '') {
    const query = splitParams(search.startsWith('?') ? search.slice(1) : search);
    if (query !== null) {
      for (const key of FORBIDDEN_QUERY_KEYS) {
        if (query.has(key)) { return { ok: false, reason: 'FORBIDDEN_QUERY' }; }
      }
    }
  }
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  if (raw === '') { return { ok: false, reason: 'FRAGMENT_ABSENT' }; }
  if (raw.length >= SHEET_FRAGMENT_LIMIT) { return { ok: false, reason: 'FRAGMENT_TOO_LONG' }; }
  const params = splitParams(raw);
  if (params === null || params.size !== 2) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  const actionToken = params.get('ui');
  const connectionId = params.get('c');
  if (actionToken === undefined || connectionId === undefined) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  if (!ACTION_TOKEN.test(actionToken)) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  const connection = connectionId.toLowerCase();
  if (!CONNECTION_ID.test(connection)) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  return { ok: true, actionToken, connectionId: connection };
}

export type ContactFragmentResult =
  | { readonly ok: true; readonly connectionId: string }
  | { readonly ok: false; readonly reason: SheetRefusal };

/**
 * Fragment резервного экрана `/max/request`: `#c=<connectionId>` без `actionToken`
 * (кнопка `open_app` ведёт на подтверждение контакта, а не на просмотр фото).
 * Query-строка с секретами по-прежнему даёт безопасный отказ.
 */
export function parseContactFragment(fragment: string, search = ''): ContactFragmentResult {
  if (search !== '') {
    const query = splitParams(search.startsWith('?') ? search.slice(1) : search);
    if (query !== null) {
      for (const key of FORBIDDEN_QUERY_KEYS) {
        if (query.has(key)) { return { ok: false, reason: 'FORBIDDEN_QUERY' }; }
      }
    }
  }
  const raw = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  if (raw === '') { return { ok: false, reason: 'FRAGMENT_ABSENT' }; }
  if (raw.length >= SHEET_FRAGMENT_LIMIT) { return { ok: false, reason: 'FRAGMENT_TOO_LONG' }; }
  const params = splitParams(raw);
  if (params === null || params.size !== 1) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  const connectionId = params.get('c');
  if (connectionId === undefined) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  const connection = connectionId.toLowerCase();
  if (!CONNECTION_ID.test(connection)) { return { ok: false, reason: 'FRAGMENT_MALFORMED' }; }
  return { ok: true, connectionId: connection };
}

/** Сборка канонического fragment-а (используется тестами и ботом-контрактом). */
export function buildSheetFragment(actionToken: string, connectionId: string): string {
  return `#ui=${actionToken}&c=${connectionId.toLowerCase()}`;
}

/** Базовый путь 5 маршрутов шторки (`bootstrap`, `metadata`, `claims`, `content`, `release`). */
export function miniappFilesBase(provider: SheetProvider): string {
  return `/api/v1/channels/${provider}/miniapp/files`;
}

export function bootstrapUrl(provider: SheetProvider): string {
  return `${miniappFilesBase(provider)}/bootstrap`;
}

export function claimsUrl(provider: SheetProvider, fileId: string): string {
  return `${miniappFilesBase(provider)}/${encodeURIComponent(fileId)}/claims`;
}

export function contentUrl(provider: SheetProvider, fileId: string, claimId: string): string {
  return `${miniappFilesBase(provider)}/${encodeURIComponent(fileId)}/claims/${encodeURIComponent(claimId)}/content`;
}

export function releaseUrl(provider: SheetProvider, fileId: string, claimId: string): string {
  return `${miniappFilesBase(provider)}/${encodeURIComponent(fileId)}/claims/${encodeURIComponent(claimId)}/release`;
}

/** Резервный экран подтверждения контакта MAX (`MAX_MINIAPP_CONTACT`). */
export function maxContactUrl(connectionId: string): string {
  return `/api/v1/channels/max/miniapp/contact/${encodeURIComponent(connectionId)}`;
}

export type InitDataHeader = 'X-Telegram-Init-Data' | 'X-Max-Init-Data';

export function initDataHeader(provider: SheetProvider): InitDataHeader {
  return provider === 'telegram' ? 'X-Telegram-Init-Data' : 'X-Max-Init-Data';
}

/** Заголовки 5 маршрутов: подпись платформы, подключение и (для `04c`) дескриптор карточки. */
export function sheetHeaders(provider: SheetProvider, initData: string, connectionId: string): Record<string, string> {
  return { [initDataHeader(provider)]: initData, 'X-Channel-Connection-Id': connectionId };
}

export function requestHandleHeaders(handle: string): Record<string, string> {
  return { 'X-Request-Handle': handle };
}

export function claimSecretHeaders(claimSecret: string): Record<string, string> {
  return { 'X-File-Claim-Secret': claimSecret };
}

/** Строго photo-only по `Q04c-5`: PDF и прочее не показываются и не обещаются. */
export const PHOTO_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type PhotoMime = (typeof PHOTO_MIMES)[number];

export interface SheetFile {
  readonly id: string;
  readonly mime: PhotoMime;
  readonly bytes: number;
}

export function isPhotoMime(value: unknown): value is PhotoMime {
  return PHOTO_MIMES.some(mime => mime === value);
}

export interface SheetBootstrap {
  readonly requestHandle: string;
  readonly files: readonly SheetFile[];
}

export class SheetDecodeError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'SheetDecodeError';
  }
}

type Json = Readonly<Record<string, unknown>>;

function record(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SheetDecodeError('object expected');
  }
  return value as Json;
}

function envelopeData(value: unknown): Json {
  const body = record(value);
  return Object.hasOwn(body, 'data') ? record(body['data']) : body;
}

function handle(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~-]{8,512}$/u.test(value)) {
    throw new SheetDecodeError('handle expected');
  }
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !CONNECTION_ID.test(value.toLowerCase())) {
    throw new SheetDecodeError('uuid expected');
  }
  return value.toLowerCase();
}

function counter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SheetDecodeError('counter expected');
  }
  return value;
}

function file(value: unknown): SheetFile | null {
  const item = record(value);
  // Строго photo-only (`Q04c-5`): PDF и любые другие типы не показываются и не обещаются.
  if (!isPhotoMime(item['mime'])) { return null; }
  return { id: uuid(item['id']), mime: item['mime'], bytes: counter(item['bytes']) };
}

/**
 * Декодер `/bootstrap`: `{ requestHandle, files: [{ id, mime, bytes }] }` без `sourceKind`.
 * Не-фото записи (PDF и прочее) отбрасываются молча: галерея никогда не обещает их просмотр.
 */
export function decodeBootstrap(value: unknown): SheetBootstrap {
  const body = envelopeData(value);
  const files = body['files'];
  if (!Array.isArray(files) || files.length > 64) { throw new SheetDecodeError('files expected'); }
  const decoded: SheetFile[] = [];
  for (const item of files) {
    const photo = file(item);
    if (photo !== null) { decoded.push(photo); }
  }
  if (new Set(decoded.map(item => item.id)).size !== decoded.length) {
    throw new SheetDecodeError('duplicate file');
  }
  return { requestHandle: handle(body['requestHandle']), files: decoded };
}

/** Photo-only фильтр уже провалидированного набора: единственное правило галереи. */
export function photoFiles(files: readonly SheetFile[]): readonly SheetFile[] {
  return files.filter(item => isPhotoMime(item.mime));
}

export interface FileClaim {
  readonly claimId: string;
  readonly claimSecret: string;
  readonly issueGeneration: number;
  readonly expiresAt: string;
}

export function decodeClaim(value: unknown): FileClaim {
  const body = envelopeData(value);
  const claimSecret = body['claimSecret'];
  const expiresAt = body['expiresAt'];
  if (typeof claimSecret !== 'string' || claimSecret.length < 8 || claimSecret.length > 512) {
    throw new SheetDecodeError('claim secret expected');
  }
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    throw new SheetDecodeError('expiry expected');
  }
  return { claimId: uuid(body['claimId']), claimSecret, issueGeneration: counter(body['issueGeneration']), expiresAt };
}

export type ReleaseReason = 'CLOSED' | 'FENCED_ACK';

/** Тело `/release`: `{ issueGeneration, reason: 'CLOSED' | 'FENCED_ACK' }`. */
export function releaseBody(claim: FileClaim, reason: ReleaseReason): { issueGeneration: number; reason: ReleaseReason } {
  return { issueGeneration: claim.issueGeneration, reason };
}

export interface ContactPayload {
  readonly authDate: string;
  readonly phone: string;
  readonly hash: string;
}

export type ContactOutcome =
  | { readonly kind: 'CONFIRMED'; readonly payload: ContactPayload }
  | { readonly kind: 'REFUSED' }
  | { readonly kind: 'UNSUPPORTED' };

const AUTH_DATE = /^[1-9][0-9]{9,10}$/u;
const PHONE = /^\+?[1-9][0-9]{6,14}$/u;
const HEX_HASH = /^[0-9a-fA-F]{16,128}$/u;

/**
 * Разбор ответа `window.WebApp.requestContact()` без доверия к клиентским значениям:
 * сервер всё равно перепроверяет подпись, поэтому здесь только структурная проверка.
 */
export function readContactOutcome(value: unknown): ContactOutcome {
  if (value === null || typeof value !== 'object') { return { kind: 'UNSUPPORTED' }; }
  const body = value as Json;
  const error = body['error'];
  if (typeof error === 'string') {
    return error === 'user_refused_provide_phone_number' ? { kind: 'REFUSED' } : { kind: 'UNSUPPORTED' };
  }
  const contact = body['contact'];
  if (contact === null || typeof contact !== 'object') { return { kind: 'UNSUPPORTED' }; }
  const item = contact as Json;
  const authDate = item['authDate'];
  const phone = item['phone'];
  const hash = item['hash'];
  if (typeof authDate !== 'string' && typeof authDate !== 'number') { return { kind: 'UNSUPPORTED' }; }
  const authDateText = String(authDate);
  if (!AUTH_DATE.test(authDateText)) { return { kind: 'UNSUPPORTED' }; }
  if (typeof phone !== 'string' || !PHONE.test(phone)) { return { kind: 'UNSUPPORTED' }; }
  if (typeof hash !== 'string' || !HEX_HASH.test(hash)) { return { kind: 'UNSUPPORTED' }; }
  return { kind: 'CONFIRMED', payload: { authDate: authDateText, phone, hash } };
}

export type ContactResult =
  | { readonly kind: 'SENT' }
  | { readonly kind: 'REFUSED' }
  | { readonly kind: 'FAILED' };

export function decodeContactResult(value: unknown, status: number): ContactResult {
  if (status >= 200 && status < 300) { return { kind: 'SENT' }; }
  const body = value === null || typeof value !== 'object' ? null : (value as Json);
  const code = body === null ? null : body['code'];
  return code === 'CONTACT_REFUSED' ? { kind: 'REFUSED' } : { kind: 'FAILED' };
}

/** Нейтральные тексты шторки: без кодов, статусов и технических подробностей. */
export const SHEET_TEXT = {
  filesTitle: 'Фотографии заявки',
  filesIntro: 'Опубликованные фотографии поломки. Их видит только мастер и вы.',
  loading: 'Загружаем фотографии…',
  empty: 'Опубликованных фотографий пока нет. Пришлите фото поломки в чат — мастеру будет проще подготовиться.',
  unavailable: 'Не удалось показать фотографии. Вернитесь в чат и откройте шторку ещё раз — ссылка могла устареть.',
  photoHint: 'В галерее только фотографии: JPEG, PNG и WebP. Документы вроде PDF в чате не отображаются — пришлите фото.',
  show: 'Показать фото',
  hide: 'Скрыть фото',
  requestTitle: 'Подтвердите номер телефона',
  requestIntro: 'Нажмите кнопку ниже — мессенджер предложит ваш номер. Он нужен, чтобы менеджер мог согласовать визит.',
  requestAction: 'Подтвердить номер',
  requestRefused: 'Номер не отправлен. Это нормально: подтвердить его можно в любой момент — просто нажмите кнопку снова.',
  requestFailed: 'Не удалось отправить номер. Попробуйте ещё раз чуть позже.',
  requestSent: 'Номер подтверждён. Закрываем шторку…',
  requestUnsupported: 'Подтверждение через шторку сейчас недоступно. Вернитесь в чат — там номер можно отправить одним касанием.',
  notFoundTitle: 'Страница не найдена',
  notFoundText: 'По этой ссылке ничего нет. Вернитесь в чат и нажмите кнопку ещё раз.',
} as const;
