/**
 * P07 staging — первичная активация облачного журнала (шаг 0D, `P07-STORE`).
 *
 * Зачем: `t-worker.ts` вызывает `attachWorkerRevocationGate`, который требует
 * `foundation.restore_reconciliation_state.runtime_ready = true`. Значение ставит
 * только `RevocationReconciler.reconcile`, а `t-main.ts` выполняет его ЛИШЬ при
 * `!verdict.blocked`. На свежей базе вердикт — `SEED_PLACEHOLDER`
 * (`multi-profile-reader.ts:213`), поэтому reconcile не запускается и worker
 * отказывает с `RevocationRuntimeGate is not ready`. Выход из seed — штатные
 * команды `P07-STORE`: REGISTER → PROBE → SWITCH.
 *
 * Что делает этот скрипт (ровно то же, что CRM «Настройки → Облачный журнал»):
 *   1. входит в CRM как `SYSTEM ADMIN` (сессия + CSRF);
 *   2. читает текущее состояние (`GET /settings`);
 *   3. регистрирует профиль (`POST /profiles`) с digest, посчитанным ТЕМ ЖЕ
 *      кодом, что и сервер (`configurationDigest` + `secretFingerprint`);
 *   4. выполняет `POST /profiles/:id/probe` — реальный round-trip в S3;
 *   5. выполняет `POST /switch` на новую ревизию.
 *
 * Каждый шаг идемпотентен по `Idempotency-Key`, поэтому повторный запуск не
 * создаёт дублей. Секреты не печатаются: скрипт выводит только коды и статусы.
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/activate-cloud-witness.mjs --dry-run
 *   node infra/staging/scripts/activate-cloud-witness.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Детерминированный `Idempotency-Key` (канонический UUID, как требует
 * `parseIdempotencyKey`). Один и тот же вход даёт один и тот же ключ, поэтому
 * повторный запуск ПЕРЕИГРЫВАЕТ команду вместо создания новой ревизии —
 * иначе каждое падение оставляло бы в журнале лишнюю запись.
 */
function idempotencyKeyFor(...parts) {
  const digest = createHash('sha256').update(parts.join('\u0000'), 'utf8').digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const DIST = resolve(root, 'apps/api/dist-t');
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';
const dryRun = process.argv.includes('--dry-run');

function fail(message) {
  process.stderr.write(`[cloud-witness] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[cloud-witness] ${message}\n`);
}

function envValue(name) {
  const fromEnv = process.env[name];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) { return fromEnv; }
  const file = resolve(SECRETS, 'staging.env');
  const text = readFileSync(file, 'utf8');
  const match = new RegExp(`^${name}=(.*)$`, 'mu').exec(text);
  if (!match || match[1].length === 0) { fail(`missing ${name}`); }
  return match[1];
}

const adminPassword = readFileSync(resolve(SECRETS, 'staff-admin.password'), 'utf8').trim();
const accessKeyId = envValue('CLOUD_WITNESS_YANDEX_CLOUD_ACCESS_KEY_ID');
const secretAccessKey = envValue('CLOUD_WITNESS_YANDEX_CLOUD_SECRET_ACCESS_KEY');

/**
 * Bucket/keyPrefix/secretRef берутся из того же `CLOUD_WITNESS_BOOTSTRAP_TARGETS`,
 * который читает сам процесс (`config.ts:268`): регистрация обязана описать
 * РОВНО ту конфигурацию, что сконфигурирована в env, иначе `Probe`/`Switch`
 * сравнят digest с другой ревизией и откажут.
 */
const targets = JSON.parse(envValue('CLOUD_WITNESS_BOOTSTRAP_TARGETS'));
if (!Array.isArray(targets) || targets.length === 0) { fail('CLOUD_WITNESS_BOOTSTRAP_TARGETS is empty'); }
const target = targets.find((entry) => entry?.profileCode === 'YANDEX_CLOUD') ?? targets[0];
if (target === undefined) { fail('no bootstrap target for YANDEX_CLOUD'); }
const bucket = String(target.bucket ?? '');
const keyPrefix = String(target.keyPrefix ?? '');
const secretRef = String(target.secretRef ?? '');
if (bucket.length === 0 || keyPrefix.length === 0 || secretRef.length === 0) {
  fail('bootstrap target is missing bucket/keyPrefix/secretRef');
}

// Тот же код, что у сервера: никакой самодельной формулы digest.
const config = await import(pathToFileURL(resolve(DIST, 'infrastructure/cloud-witness/config.js')).href);
const fingerprint = config.secretFingerprint(accessKeyId, secretAccessKey);
const description = Object.freeze({
  profileCode: 'YANDEX_CLOUD',
  endpoint: 'https://storage.yandexcloud.net',
  region: 'ru-central1',
  bucket,
  keyPrefix,
  secretRef,
});
const configurationDigest = config.configurationDigest(description, fingerprint);
log(`configurationDigest ${configurationDigest.slice(0, 16)}… (fingerprint ${fingerprint.slice(0, 12)}…)`);

/** Cookie-jar на один запрос: сервер ставит один HttpOnly cookie сессии. */
let cookie = '';
let csrfToken = '';

async function call(method, path, body, options = {}) {
  const headers = {
    Origin: ORIGIN,
    Accept: 'application/json',
    'Cache-Control': 'no-store',
  };
  if (cookie.length > 0) { headers['Cookie'] = cookie; }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = options.csrf ?? csrfToken;
  } else if (options.csrf !== undefined) {
    headers['X-CSRF-Token'] = options.csrf;
  }
  if (options.idempotencyKey !== undefined) { headers['Idempotency-Key'] = options.idempotencyKey; }
  if (options.ifMatch !== undefined) { headers['If-Match'] = options.ifMatch; }
  if (options.authRequest === true) { headers['X-Auth-Request'] = '1'; }

  const response = await fetch(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  for (const entry of setCookie) {
    const pair = entry.split(';')[0];
    if (pair.startsWith('fixlevelup_web_session=') || pair.includes('session=')) { cookie = pair; }
  }
  const text = await response.text();
  let parsed;
  try { parsed = text.length === 0 ? undefined : JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

function code(result) {
  const body = result.body;
  if (body !== null && typeof body === 'object') {
    if (typeof body.code === 'string') { return body.code; }
    const inner = body.data;
    if (inner !== null && typeof inner === 'object' && typeof inner.code === 'string') { return inner.code; }
    const error = body.error;
    if (error !== null && typeof error === 'object' && typeof error.code === 'string') { return error.code; }
  }
  return '';
}

// ── 1. вход ────────────────────────────────────────────────────────────────
log(`login as admin at ${ORIGIN}`);
const login = await call('POST', '/api/v1/auth/login', { login: 'admin', password: adminPassword }, { csrf: 'login' });
if (login.status !== 200) { fail(`login failed: HTTP ${String(login.status)} ${code(login)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('login returned no csrfToken'); }
log('session established');

// ── 2. текущее состояние ───────────────────────────────────────────────────
const settings = await call('GET', '/api/v1/admin/cloud-witness/settings');
if (settings.status !== 200) { fail(`settings failed: HTTP ${String(settings.status)} ${code(settings)}`); }
const state = settings.body?.data ?? settings.body;
const rowVersion = state?.rowVersion ?? state?.row_version;
log(`current: generation=${String(state?.activeGeneration ?? state?.active_generation ?? '?')}`
  + ` revision=${String(state?.activeProfileRevisionId ?? state?.active_profile_revision_id ?? '?').slice(0, 8)}…`
  + ` rowVersion=${String(rowVersion ?? '?')}`);

// ── 3. регистрация профиля ─────────────────────────────────────────────────
if (dryRun) {
  log('--dry-run: остановка перед REGISTER');
  log(`would register: profileCode=YANDEX_CLOUD bucket=${bucket} keyPrefix=${keyPrefix} secretRef=${secretRef}`);
  process.exit(0);
}

log('REGISTER profile');
// `If-Match` здесь ЗАПРЕЩЁН: `register` вызывает `forbidIfMatch(envelope.ifMatch)`
// (admin-service.ts:495) — создание ревизии не сверяется с версией настроек.
const register = await call('POST', '/api/v1/admin/cloud-witness/profiles', {
  ...description,
  configurationDigest,
  reason: 'Первичная активация облачного журнала на staging (шаг 0D)',
}, { idempotencyKey: idempotencyKeyFor('register', configurationDigest) });
if (register.status !== 200 && register.status !== 201) {
  fail(`register failed: HTTP ${String(register.status)} ${code(register)}`);
}
const registered = register.body?.data ?? register.body;
// `RegisterOutcome` (admin-service.ts:76-79): { applied, replayed, entityId, profileCode, revision }.
// Идентификатор ревизии — `entityId`, а не `profileRevisionId`.
const revisionId = registered?.entityId;
if (typeof revisionId !== 'string') { fail(`register returned no entityId: ${JSON.stringify(registered)}`); }
log(`registered revision ${revisionId.slice(0, 8)}… #${String(registered?.revision ?? '?')}`
  + ` (replayed=${String(registered?.replayed ?? false)})`);

// ── 4. probe ───────────────────────────────────────────────────────────────
log('PROBE profile (real S3 round trip)');
const probe = await call('POST', `/api/v1/admin/cloud-witness/profiles/${encodeURIComponent(revisionId)}/probe`, {},
  { idempotencyKey: idempotencyKeyFor('probe', revisionId) });
if (probe.status !== 200) { fail(`probe failed: HTTP ${String(probe.status)} ${code(probe)}`); }
const probeBody = probe.body?.data ?? probe.body;
// `ProbeOutcome` (admin-service.ts:82-85): статус PASS|FAIL и причина.
log(`probe result: ${String(probeBody?.status ?? '?')}${probeBody?.reasonCode ? ` (${String(probeBody.reasonCode)})` : ''}`);
if (probeBody?.status !== 'PASS') { fail('probe did not PASS; switch would be refused'); }

// ── 5. switch ──────────────────────────────────────────────────────────────
// `If-Match` ОБЯЗАТЕЛЕН и имеет ровно формат `"v<N>"` (admin-service.ts: `IF_MATCH`
// = /^"v([1-9][0-9]*)"$/). Отсутствие — 428, неверный формат — 400. Версия
// перечитывается непосредственно перед вызовом, потому что регистрация и probe
// могли её изменить.
const beforeSwitch = await call('GET', '/api/v1/admin/cloud-witness/settings');
if (beforeSwitch.status !== 200) { fail(`settings (pre-switch) failed: HTTP ${String(beforeSwitch.status)}`); }
const beforeState = beforeSwitch.body?.data ?? beforeSwitch.body;
const ifMatchVersion = beforeState?.rowVersion ?? beforeState?.row_version;
if (!Number.isSafeInteger(ifMatchVersion) || ifMatchVersion < 1) { fail('no rowVersion before switch'); }
log(`SWITCH to the probed revision (If-Match "v${String(ifMatchVersion)}")`);
const switched = await call('POST', '/api/v1/admin/cloud-witness/switch', {
  targetProfileRevisionId: revisionId,
  reason: 'Первичная активация облачного журнала на staging (шаг 0D)',
}, { idempotencyKey: idempotencyKeyFor('switch', revisionId, String(ifMatchVersion)),
  ifMatch: `"v${String(ifMatchVersion)}"` });
if (switched.status !== 200) { fail(`switch failed: HTTP ${String(switched.status)} ${code(switched)}`); }
const switchedBody = switched.body?.data ?? switched.body;
// `SwitchOutcome` (admin-service.ts:88-91): новая активная генерация и ревизия.
log(`switch result: generation=${String(switchedBody?.activeGeneration ?? '?')}`
  + ` revision=${String(switchedBody?.activeProfileRevisionId ?? '?').slice(0, 8)}…`);

const after = await call('GET', '/api/v1/admin/cloud-witness/settings');
const afterState = after.body?.data ?? after.body;
log(`now: generation=${String(afterState?.activeGeneration ?? '?')}`
  + ` revision=${String(afterState?.activeProfileRevisionId ?? '?').slice(0, 8)}…`);
log('done');
