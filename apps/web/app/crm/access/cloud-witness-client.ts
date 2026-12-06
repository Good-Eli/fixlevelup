import { ApiError, isCloudWitnessCapability, type Access, type Identity } from './api';
import { boundedResponseText, FormError } from './p0305-client';

// Strict typed client for the P07-STORE cloud witness administration contour
// (`/api/v1/admin/cloud-witness/*`, docs/P07-STORE-CONTRACT.md §4.3–§4.5).
// Relative URLs only; the reverse proxy, not the client, chooses the Nest host.
// `ETag: "v<rowVersion>"` is read from GET /settings and POST /switch, and
// `If-Match: "v<rowVersion>"` is sent only on POST /switch.

/** Both profiles use the same closed S3 endpoint/region (D102). */
export const CLOUD_WITNESS_ENDPOINT = 'https://storage.yandexcloud.net';
export const CLOUD_WITNESS_REGION = 'ru-central1';
/** Seed placeholder of migration 043: while active the cloud journal is not configured. */
export const CLOUD_WITNESS_SEED_REVISION_ID = '00000000-0000-4000-8000-000000000431';
export const CLOUD_WITNESS_PROFILE_CODES = Object.freeze(['YANDEX_CLOUD', 'YANDEX_OBJECT_STORAGE'] as const);
export type CloudWitnessProfileCode = (typeof CLOUD_WITNESS_PROFILE_CODES)[number];
export type CloudWitnessProbeStatus = 'PASS' | 'FAIL';
export const CLOUD_WITNESS_PROFILE_LABELS: Readonly<Record<CloudWitnessProfileCode, string>> = Object.freeze({
  YANDEX_CLOUD: 'Яндекс Облако на бесплатном тарифе по умолчанию',
  YANDEX_OBJECT_STORAGE: 'Выделенный бакет Yandex Object Storage',
});

const SETTINGS_BYTES = 1_048_576;
/**
 * STORE-20 · the settings list bounds are DERIVED from the response byte budget.
 *
 * The server's `GET /settings` projection is not paginated and not element-capped
 * (§4.3:225, §4.5): `admin-service.ts` returns the whole cumulative `generations` journal and
 * every profile revision. A fixed element cap of 256/512 therefore broke the screen after the
 * 257th generation / 513th revision even though the response was perfectly well-formed, so the
 * old numbers are gone.
 *
 * What replaces them is a limit that cannot reject a response the transport already accepted.
 * `boundedResponseText` refuses more than `SETTINGS_BYTES` bytes of body, and every element has
 * a MINIMUM canonical size, because each field has a smallest legal value (a 36-character UUID,
 * a 20-character ISO timestamp, a 1-character reason, the 64-hex digest, ...). A generation
 * serializes in no fewer than ~154 bytes and a profile in no fewer than ~394; the constants
 * below deliberately round those DOWN to 128 and 256, which is the safe direction: a lower
 * assumed minimum yields a HIGHER cap, so a response that fits the byte budget can never be
 * rejected by the element guard. The result is `1_048_576 / 128 = 8192` generations and
 * `1_048_576 / 256 = 4096` profiles, i.e. limits implied by the byte budget rather than an
 * arbitrary ceiling on legitimate growth. 8192 generations is ~22 years at one switch per day
 * and ~340 days at one switch per hour — far beyond the documented switch rate — while the
 * array still cannot exhaust memory, because its bytes are capped before it is decoded.
 *
 * The uniqueness, active-generation and per-code-revision checks below are NOT weakened: the
 * only change is that a longer (but still byte-bounded) history is now accepted.
 */
const MIN_GENERATION_BYTES = 128;
const MIN_PROFILE_BYTES = 256;
const SETTINGS_GENERATIONS_LIMIT = Math.floor(SETTINGS_BYTES / MIN_GENERATION_BYTES);
const SETTINGS_PROFILES_LIMIT = Math.floor(SETTINGS_BYTES / MIN_PROFILE_BYTES);
const RECEIPT_BYTES = 8_192;
const PROBLEM_BYTES = 4_096;
const REASON_MAX = 500;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u;
const KEY_PREFIX = /^(?!.*(?:\.\.|\/\/))[a-z0-9](?:[a-z0-9/_-]{0,126}[a-z0-9_-])?$/u;
const SECRET_REF = /^[a-z0-9][a-z0-9._:/-]{2,159}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const REASON_CODE = /^[A-Z0-9_]{2,64}$/u;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/u;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u;
const ETAG = /^"v([1-9][0-9]*)"$/u;
const CSRF = /^[A-Za-z0-9_-]{43}$/u;

export interface CloudWitnessGeneration {
  readonly generation: number;
  readonly profileRevisionId: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly activatedAt: string;
  readonly reason: string;
}
export interface CloudWitnessProfile {
  readonly id: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly revision: number;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly configurationDigest: string;
  readonly createdAt: string;
  readonly lastProbeStatus: CloudWitnessProbeStatus | null;
  readonly lastProbeAt: string | null;
  readonly lastProbeValidUntil: string | null;
}
export interface CloudWitnessSettings {
  readonly activeGeneration: number;
  readonly activeProfileRevisionId: string;
  readonly activeProfileCode: CloudWitnessProfileCode;
  readonly rowVersion: number;
  readonly generations: readonly CloudWitnessGeneration[];
  readonly profiles: readonly CloudWitnessProfile[];
}
export interface CloudWitnessSettingsSnapshot {
  readonly settings: CloudWitnessSettings;
  readonly etag: string;
  /**
   * Client clock (epoch ms) of the moment this snapshot was read. Probe freshness is
   * always judged against this snapshot clock, never against `Date.now()` at click time:
   * a rendered row cannot authorize a switch that was fresh only in the past.
   */
  readonly asOf: number;
}
export interface CloudWitnessRegisterInput {
  readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: typeof CLOUD_WITNESS_ENDPOINT;
  readonly region: typeof CLOUD_WITNESS_REGION;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
}
export interface CloudWitnessRegisterResult {
  readonly applied: true;
  readonly replayed: boolean;
  readonly entityId: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly revision: number;
}
export interface CloudWitnessProbeResult {
  readonly applied: true;
  readonly replayed: boolean;
  readonly probeId: string;
  readonly status: CloudWitnessProbeStatus;
  readonly reasonCode: string | null;
  readonly validUntil: string | null;
}
export interface CloudWitnessSwitchInput {
  readonly targetProfileRevisionId: string;
  readonly reason: string;
}
export interface CloudWitnessSwitchResult {
  readonly applied: true;
  readonly replayed: boolean;
  readonly activeGeneration: number;
  readonly activeProfileRevisionId: string;
  readonly rowVersion: number;
}
export interface CloudWitnessSwitchSnapshot {
  readonly result: CloudWitnessSwitchResult;
  readonly etag: string;
}

type Json = Record<string, unknown>;

function invalid(label: string): never {
  throw new Error(`Invalid cloud witness ${label}`);
}
/** Exact key set: an unexpected field (in particular `secretRef`) is a protocol violation. */
function record(value: unknown, keys: readonly string[], label: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) { invalid(label); }
  const row = value as Json;
  const actual = Object.keys(row);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) { invalid(label); }
  return row;
}
/**
 * A bounded string.
 *
 * The length is counted in CODE POINTS, not UTF-16 units, because that is what the server and
 * the database enforce: `http.ts` refuses `Array.from(value).length > 500` and migration `043`
 * declares `char_length(reason) <= 500`, both of which count code points. A `.length` check
 * here would reject a value the server accepted — 300 emoji are 300 code points but 600 UTF-16
 * units — and fail the whole CRM tab closed on a perfectly valid response (P2-N1).
 */
function text(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || Array.from(value).length > max) { invalid(label); }
  return value;
}
function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) { invalid(label); }
  return value;
}
function iso(value: unknown, label: string): string {
  const raw = text(value, 40, label);
  if (!ISO.test(raw) || !Number.isFinite(Date.parse(raw))) { invalid(label); }
  return raw;
}
function positive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) { invalid(label); }
  return value;
}
function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') { invalid(label); }
  return value;
}
function applied(value: unknown): true {
  if (value !== true) { invalid('receipt'); }
  return true;
}
function literal<const T extends string>(value: unknown, values: readonly T[], label: string): T {
  const found = values.find(candidate => candidate === value);
  if (found === undefined) { invalid(label); }
  return found;
}
function list<T>(value: unknown, read: (item: unknown) => T, max: number, label: string): T[] {
  if (!Array.isArray(value) || value.length > max) { invalid(label); }
  return (value as unknown[]).map(read);
}
function nullable<T>(read: (item: unknown) => T, value: unknown): T | null {
  return value === null ? null : read(value);
}

export function decodeCloudWitnessGeneration(value: unknown): CloudWitnessGeneration {
  const row = record(value, ['generation', 'profileRevisionId', 'profileCode', 'activatedAt', 'reason'], 'generation');
  return Object.freeze({
    generation: positive(row['generation'], 'generation'),
    profileRevisionId: uuid(row['profileRevisionId'], 'generation revision'),
    profileCode: literal(row['profileCode'], CLOUD_WITNESS_PROFILE_CODES, 'generation profile code'),
    activatedAt: iso(row['activatedAt'], 'generation activation time'),
    reason: text(row['reason'], REASON_MAX, 'generation reason'),
  });
}
export function decodeCloudWitnessProfile(value: unknown): CloudWitnessProfile {
  // `secretRef` is never part of this projection; the exact key set rejects it. `reason` is
  // deliberately NOT here either: it belongs to the audit trail of the REVISION REGISTRATION
  // and `GET /settings` does not return it (docs/API.md §12.4 — the documented profile DTO is
  // `{ id, profileCode, revision, endpoint, region, bucket, keyPrefix, configurationDigest,
  // createdAt, lastProbeStatus, lastProbeAt, lastProbeValidUntil }`). The previous decoder
  // required `reason`, so it rejected EVERY real response and the whole tab failed closed on
  // live data while the web fixture — which invented the field — kept the suite green. The
  // exact key set stays: it is what keeps `secretRef` out, so it must mirror the server
  // projection rather than be relaxed.
  const row = record(value, ['id', 'profileCode', 'revision', 'endpoint', 'region', 'bucket', 'keyPrefix',
    'configurationDigest', 'createdAt', 'lastProbeStatus', 'lastProbeAt', 'lastProbeValidUntil'], 'profile');
  const endpoint = text(row['endpoint'], 64, 'profile endpoint');
  const region = text(row['region'], 32, 'profile region');
  if (endpoint !== CLOUD_WITNESS_ENDPOINT || region !== CLOUD_WITNESS_REGION) { invalid('profile endpoint/region'); }
  const bucket = text(row['bucket'], 63, 'profile bucket');
  const keyPrefix = text(row['keyPrefix'], 128, 'profile key prefix');
  const configurationDigest = text(row['configurationDigest'], 64, 'profile digest');
  if (!BUCKET.test(bucket) || !KEY_PREFIX.test(keyPrefix) || !DIGEST.test(configurationDigest)) { invalid('profile parameters'); }
  return Object.freeze({
    id: uuid(row['id'], 'profile id'),
    profileCode: literal(row['profileCode'], CLOUD_WITNESS_PROFILE_CODES, 'profile code'),
    revision: positive(row['revision'], 'profile revision'),
    endpoint,
    region,
    bucket,
    keyPrefix,
    configurationDigest,
    createdAt: iso(row['createdAt'], 'profile creation time'),
    lastProbeStatus: nullable(item => literal(item, ['PASS', 'FAIL'] as const, 'profile probe status'), row['lastProbeStatus']),
    lastProbeAt: nullable(item => iso(item, 'profile probe time'), row['lastProbeAt']),
    lastProbeValidUntil: nullable(item => iso(item, 'profile probe validity'), row['lastProbeValidUntil']),
  });
}
export function decodeCloudWitnessSettings(value: unknown): CloudWitnessSettings {
  const row = record(value, ['activeGeneration', 'activeProfileRevisionId', 'activeProfileCode', 'rowVersion', 'generations', 'profiles'], 'settings');
  const generations = list(row['generations'], decodeCloudWitnessGeneration, SETTINGS_GENERATIONS_LIMIT,
    'generation list');
  const profiles = list(row['profiles'], decodeCloudWitnessProfile, SETTINGS_PROFILES_LIMIT, 'profile list');
  if (new Set(generations.map(generation => generation.generation)).size !== generations.length) { invalid('generation list'); }
  if (new Set(profiles.map(profile => profile.id)).size !== profiles.length) { invalid('profile list'); }
  if (new Set(profiles.map(profile => `${profile.profileCode}:${String(profile.revision)}`)).size !== profiles.length) { invalid('profile list'); }
  const activeGeneration = positive(row['activeGeneration'], 'active generation');
  if (!generations.some(generation => generation.generation === activeGeneration)) { invalid('active generation'); }
  return Object.freeze({
    activeGeneration,
    activeProfileRevisionId: uuid(row['activeProfileRevisionId'], 'active profile revision'),
    activeProfileCode: literal(row['activeProfileCode'], CLOUD_WITNESS_PROFILE_CODES, 'active profile code'),
    rowVersion: positive(row['rowVersion'], 'row version'),
    generations: Object.freeze(generations),
    profiles: Object.freeze(profiles),
  });
}
export function decodeCloudWitnessRegisterResult(value: unknown): CloudWitnessRegisterResult {
  const row = record(value, ['applied', 'replayed', 'entityId', 'profileCode', 'revision'], 'register receipt');
  return Object.freeze({
    applied: applied(row['applied']),
    replayed: boolean(row['replayed'], 'register replay flag'),
    entityId: uuid(row['entityId'], 'register entity id'),
    profileCode: literal(row['profileCode'], CLOUD_WITNESS_PROFILE_CODES, 'register profile code'),
    revision: positive(row['revision'], 'register revision'),
  });
}
export function decodeCloudWitnessProbeResult(value: unknown): CloudWitnessProbeResult {
  const row = record(value, ['applied', 'replayed', 'probeId', 'status', 'reasonCode', 'validUntil'], 'probe receipt');
  return Object.freeze({
    applied: applied(row['applied']),
    replayed: boolean(row['replayed'], 'probe replay flag'),
    probeId: uuid(row['probeId'], 'probe id'),
    status: literal(row['status'], ['PASS', 'FAIL'] as const, 'probe status'),
    reasonCode: nullable(item => {
      const code = text(item, 64, 'probe reason code');
      if (!REASON_CODE.test(code)) { invalid('probe reason code'); }
      return code;
    }, row['reasonCode']),
    validUntil: nullable(item => iso(item, 'probe validity'), row['validUntil']),
  });
}
export function decodeCloudWitnessSwitchResult(value: unknown): CloudWitnessSwitchResult {
  const row = record(value, ['applied', 'replayed', 'activeGeneration', 'activeProfileRevisionId', 'rowVersion'], 'switch receipt');
  return Object.freeze({
    applied: applied(row['applied']),
    replayed: boolean(row['replayed'], 'switch replay flag'),
    activeGeneration: positive(row['activeGeneration'], 'switch generation'),
    activeProfileRevisionId: uuid(row['activeProfileRevisionId'], 'switch revision'),
    rowVersion: positive(row['rowVersion'], 'switch row version'),
  });
}

/** Strict `"v<N>"` parser for `ETag`/`If-Match`; N is a positive safe integer. */
export function parseCloudWitnessEtag(value: string | null): string {
  const digits = value === null ? undefined : ETAG.exec(value)?.[1];
  if (digits === undefined) { invalid('ETag'); }
  const version = Number(digits);
  if (!Number.isSafeInteger(version) || version < 1) { invalid('ETag'); }
  return `"v${String(version)}"`;
}

/** Request-side validators shared by the form and the client (never coerce silently). */
export function cloudWitnessBucket(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!BUCKET.test(raw)) { throw new FormError('Укажите bucket: 3–63 символа, строчные латинские буквы, цифры, точки и дефисы, без ведущей/завершающей точки или дефиса.'); }
  return raw;
}
export function cloudWitnessKeyPrefix(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!KEY_PREFIX.test(raw)) { throw new FormError('Укажите keyPrefix без ведущего и завершающего «/», без «..» и «//»: строчные латинские буквы, цифры, «/», «_» и «-».'); }
  return raw;
}
export function cloudWitnessSecretRef(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!SECRET_REF.test(raw)) { throw new FormError('Укажите внешнюю ссылку на секрет (secretRef), например env:cw_yc_main: 3–160 символов нижнего регистра.'); }
  return raw;
}
export function cloudWitnessDigest(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!DIGEST.test(raw)) { throw new FormError('Укажите configurationDigest: 64 шестнадцатеричных символа нижнего регистра (SHA-256).'); }
  return raw;
}

/**
 * §4.2:196 · the canonical description `configuration_digest` covers.
 *
 * The digest is `sha256(JSON.stringify(payload))` over the profile description PLUS the
 * SHA-256 fingerprint of the MATERIAL behind `secretRef` — never the reference alone and never
 * the secret itself. `schemaVersion` is `2` because the payload gained the fingerprint member,
 * so a `1` payload can never be produced again.
 */
export interface CloudWitnessDigestDescription {
  readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: typeof CLOUD_WITNESS_ENDPOINT;
  readonly region: typeof CLOUD_WITNESS_REGION;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly secretRef: string;
}

/**
 * The canonical JSON string the digest is taken over, with the EXACT key order of
 * `apps/api/src/infrastructure/cloud-witness/config.ts` (`configurationDigest`).
 *
 * The browser deliberately cannot compute the digest on its own: the second half of the payload
 * is the SHA-256 of the access-key material, and §4.5:277 forbids the UI from ever seeing a raw
 * key. The operator computes the digest with the tooling that DOES hold the credential and
 * pastes it into the Register form; this builder exists so the formula is written down ONCE in
 * the CRM client as well, and so a test can prove the two shapes cannot drift apart.
 */
export function cloudWitnessDigestPayload(input: CloudWitnessDigestDescription,
  secretFingerprint: string): string {
  if (!DIGEST.test(secretFingerprint)) { invalid('secret fingerprint'); }
  return JSON.stringify({
    schemaVersion: 2,
    profileCode: literal(input.profileCode, CLOUD_WITNESS_PROFILE_CODES, 'digest profile code'),
    endpoint: input.endpoint,
    region: input.region,
    bucket: cloudWitnessBucket(input.bucket),
    keyPrefix: cloudWitnessKeyPrefix(input.keyPrefix),
    secretRef: cloudWitnessSecretRef(input.secretRef),
    secretFingerprint,
  });
}
function hasDisallowedReasonChar(value: string): boolean {
  for (const ch of value) {
    if (ch === '\t' || ch === '\n' || ch === '\r') { continue; }
    if (/[\p{Cc}\p{Cs}]/u.test(ch)) { return true; }
  }
  return false;
}
export function cloudWitnessReason(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  // Code points, exactly like the server (`http.ts` `reason()`) and the `043` CHECK
  // (`char_length(reason) <= 500`): a `.length` check here would reject a 300-emoji reason the
  // server accepts, so the form would refuse input that the API would have taken.
  if (raw.length < 1 || Array.from(raw).length > REASON_MAX
    || hasDisallowedReasonChar(raw) || !/\P{White_Space}/u.test(raw)) {
    throw new FormError('Укажите причину: от 1 до 500 символов, не только пробелы.');
  }
  return raw;
}
export function cloudWitnessRegisterInput(form: FormData): CloudWitnessRegisterInput {
  const profileCode = literal(form.get('profileCode'), CLOUD_WITNESS_PROFILE_CODES, 'profile code');
  return Object.freeze({
    profileCode,
    endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION,
    bucket: cloudWitnessBucket(form.get('bucket')),
    keyPrefix: cloudWitnessKeyPrefix(form.get('keyPrefix')),
    secretRef: cloudWitnessSecretRef(form.get('secretRef')),
    configurationDigest: cloudWitnessDigest(form.get('configurationDigest')),
    reason: cloudWitnessReason(form.get('reason')),
  });
}

/** `hasCloudWitness` mirrors the server RBAC: `SYSTEM ADMIN` + the projected GLOBAL grant only. */
export function hasCloudWitness(a: Access, code: string): boolean {
  return a.role.type === 'SYSTEM' && a.role.code === 'ADMIN' && isCloudWitnessCapability(code)
    && (a.cloudWitnessPermissions?.includes(code) ?? false);
}
export function isCloudWitnessConflict(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 412 || error.status === 428);
}
export class CloudWitnessProblem extends ApiError {
  constructor(status: number, readonly code: string | null) { super(status); }
}
export function cloudWitnessMessage(error: unknown): string {
  if (error instanceof CloudWitnessProblem) {
    switch (error.code) {
      case 'CLOUD_WITNESS_INVALID': return 'Сервер отклонил параметры профиля. Проверьте поля.';
      case 'CLOUD_WITNESS_FORBIDDEN': return 'Действие запрещено. Проверьте актуальные права доступа.';
      case 'CLOUD_WITNESS_NOT_FOUND': return 'Ревизия профиля не найдена. Обновите список.';
      case 'CLOUD_WITNESS_PROBE_REQUIRED': return 'Нужна свежая успешная проба (PASS) выбранной ревизии.';
      case 'CLOUD_WITNESS_PROBE_EXPIRED': return 'Срок действия последней пробы истёк. Запустите новую проверку связи.';
      case 'CLOUD_WITNESS_IDEMPOTENCY_CONFLICT': return 'Ключ идемпотентности уже использован с другим запросом. Обновите данные и повторите действие вручную.';
      case 'CLOUD_WITNESS_PROFILE_CONFLICT': return 'Выбранная ревизия уже активна или несовместима с текущим состоянием.';
      case 'CLOUD_WITNESS_VERSION_CONFLICT': return 'Версия состояния изменилась. Загрузите актуальные данные и подтвердите переключение заново.';
      case 'CLOUD_WITNESS_UNAVAILABLE': return 'Облачный журнал недоступен. Операция не выполнена.';
    }
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400: return 'Сервер отклонил введённые данные. Проверьте поля.';
      case 401: return 'Сессия отсутствует или истекла. Войдите снова.';
      case 403: return 'Действие запрещено. Проверьте актуальные права доступа.';
      case 404: return 'Объект недоступен или не найден.';
      case 409: return 'Конфликт состояния: операция не выполнена. Обновите снимок состояния.';
      case 412: case 428: return 'Версия состояния изменилась или не указана. Обновите снимок состояния.';
      case 503: return 'Облачный журнал недоступен. Операция не выполнена.';
    }
  }
  return 'Нет подтверждения от сервера. Обновите данные перед повторной отправкой.';
}

/** Path fragments are built from closed route prefixes and validated IDs. Free text stays in JSON. */
function relative(path: string) {
  const segments = path.split('?')[0]?.split('/') ?? [];
  if (!/^[a-z0-9_./-]+(?:\?[^#\s\\]*)?$/iu.test(path) || segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid cloud witness path');
  }
  return `/api/v1/${path}`;
}

interface Mutation {
  readonly path: string;
  readonly csrf: string;
  readonly body: string;
  readonly idempotencyKey: string;
  readonly ifMatch?: string;
}

async function problem(response: Response): Promise<never> {
  let code: string | null = null;
  try {
    const parsed: unknown = JSON.parse(await boundedResponseText(response, PROBLEM_BYTES));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const raw = (parsed as Json)['code'];
      if (typeof raw === 'string' && REASON_CODE.test(raw)) { code = raw; }
    }
  } catch {
    // The HTTP status is authoritative even when the problem body is unreadable.
  }
  throw new CloudWitnessProblem(response.status, code);
}

async function request<T>(signal: AbortSignal, path: string, read: (value: unknown) => T, limit: number,
  mutation?: Mutation): Promise<{ readonly data: T; readonly etag: string | null }> {
  signal.throwIfAborted();
  const headers = new Headers({ Accept: 'application/json', 'X-Auth-Request': '1' });
  if (mutation !== undefined) {
    headers.set('Content-Type', 'application/json');
    headers.set('X-CSRF-Token', mutation.csrf);
    headers.set('Idempotency-Key', mutation.idempotencyKey);
    if (mutation.ifMatch !== undefined) { headers.set('If-Match', mutation.ifMatch); }
  }
  const response = await fetch(relative(path), { signal, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
    headers, method: mutation === undefined ? 'GET' : 'POST', ...(mutation === undefined ? {} : { body: mutation.body }) });
  signal.throwIfAborted();
  if (!response.ok) { return problem(response); }
  const rawEtag = response.headers.get('etag');
  const envelope = JSON.parse(await boundedResponseText(response, limit)) as unknown;
  signal.throwIfAborted();
  const outer = record(envelope, ['data', 'meta'], 'response envelope');
  const meta = record(outer['meta'], ['requestId'], 'response meta');
  uuid(meta['requestId'], 'response request id');
  return { data: read(outer['data']), etag: rawEtag === null ? null : parseCloudWitnessEtag(rawEtag) };
}

function requireVersionEtag(value: string | null, rowVersion: number): string {
  if (value === null || value !== `"v${String(rowVersion)}"`) { invalid('ETag header'); }
  return value;
}

const ROUTES = Object.freeze({
  settings: 'admin/cloud-witness/settings',
  profiles: 'admin/cloud-witness/profiles',
  switch: 'admin/cloud-witness/switch',
});

function mutation(path: string, csrf: string, body: string, ifMatch?: string): Mutation {
  return Object.freeze({ path, csrf, body, idempotencyKey: crypto.randomUUID(),
    ...(ifMatch === undefined ? {} : { ifMatch }) });
}

/** Typed IO surface consumed by `cloud-witness.tsx`; built on this module, not on the shared P03 IO. */
export interface CloudWitnessIO {
  readonly settings: () => Promise<CloudWitnessSettingsSnapshot>;
  readonly register: (input: CloudWitnessRegisterInput) => Promise<CloudWitnessRegisterResult>;
  readonly probe: (profileRevisionId: string) => Promise<CloudWitnessProbeResult>;
  readonly switchProfile: (input: CloudWitnessSwitchInput, etag: string) => Promise<CloudWitnessSwitchSnapshot>;
}

export function createCloudWitnessIO(signal: AbortSignal, identity: Identity): CloudWitnessIO {
  if (!CSRF.test(identity.csrf)) { throw new Error('Missing CSRF'); }
  const csrf = identity.csrf;
  return Object.freeze({
    settings: async (): Promise<CloudWitnessSettingsSnapshot> => {
      const response = await request(signal, ROUTES.settings, decodeCloudWitnessSettings, SETTINGS_BYTES);
      // `asOf` is captured once per read and travels with the snapshot it describes.
      return Object.freeze({ settings: response.data,
        etag: requireVersionEtag(response.etag, response.data.rowVersion), asOf: Date.now() });
    },
    register: async (input: CloudWitnessRegisterInput): Promise<CloudWitnessRegisterResult> => {
      // `endpoint`/`region` are literal types: the closed S3 contract is enforced at compile time.
      const body = JSON.stringify({
        profileCode: literal(input.profileCode, CLOUD_WITNESS_PROFILE_CODES, 'profile code'),
        endpoint: input.endpoint,
        region: input.region,
        bucket: cloudWitnessBucket(input.bucket),
        keyPrefix: cloudWitnessKeyPrefix(input.keyPrefix),
        secretRef: cloudWitnessSecretRef(input.secretRef),
        configurationDigest: cloudWitnessDigest(input.configurationDigest),
        reason: cloudWitnessReason(input.reason),
      });
      const response = await request(signal, ROUTES.profiles, decodeCloudWitnessRegisterResult, RECEIPT_BYTES,
        mutation(ROUTES.profiles, csrf, body));
      if (response.etag !== null) { invalid('register ETag'); }
      return response.data;
    },
    probe: async (profileRevisionId: string): Promise<CloudWitnessProbeResult> => {
      const path = `${ROUTES.profiles}/${uuid(profileRevisionId, 'probe revision')}/probe`;
      const response = await request(signal, path, decodeCloudWitnessProbeResult, RECEIPT_BYTES,
        mutation(path, csrf, '{}'));
      if (response.etag !== null) { invalid('probe ETag'); }
      return response.data;
    },
    switchProfile: async (input: CloudWitnessSwitchInput, etag: string): Promise<CloudWitnessSwitchSnapshot> => {
      const ifMatch = parseCloudWitnessEtag(etag);
      const body = JSON.stringify({
        targetProfileRevisionId: uuid(input.targetProfileRevisionId, 'switch revision'),
        reason: cloudWitnessReason(input.reason),
      });
      const response = await request(signal, ROUTES.switch, decodeCloudWitnessSwitchResult, RECEIPT_BYTES,
        mutation(ROUTES.switch, csrf, body, ifMatch));
      return Object.freeze({ result: response.data, etag: requireVersionEtag(response.etag, response.data.rowVersion) });
    },
  });
}
