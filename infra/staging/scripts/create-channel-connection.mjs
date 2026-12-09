/**
 * P07 staging — создание подключения канала и его первой конфигурации (шаг 2).
 *
 * Делает ровно то, что CRM «Настройки → Клиентские каналы → Создать», но без
 * браузера и без ручного пересчёта digest:
 *
 *   1. `POST /api/v1/channel-connections`         → connectionId;
 *   2. `POST /api/v1/channel-connections/:id/configurations` с digest,
 *      посчитанным ТЕМ ЖЕ кодом, что у сервера.
 *
 * `configurationDigest` (secret-provider.ts:342-361) — SHA-256 канонического
 * описания конфигурации вместе с отпечатком МАТЕРИАЛА секрета. Поэтому креды
 * обязаны лежать в окружении под ключом `env:<secretRef>` в том формате,
 * который разбирает `parseMaterialPayload` (secret-provider.ts:122-186):
 *
 *   MAX: {"accessToken":"…","activeWebhookSecrets":["…"]}
 *   VK : {"groupId":"…","confirmationToken":"…","accessToken":"…",
 *         "appSecret":"…","activeWebhookSecrets":["…"]}
 *
 * Секреты не печатаются: скрипт выводит только коды, digest и идентификаторы.
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/create-channel-connection.mjs \
 *     --provider MAX --external-id <bot-username> --secret-ref env:max_live
 *   node infra/staging/scripts/create-channel-connection.mjs \
 *     --provider VK  --external-id <group-id>     --secret-ref env:vk_live --dry-run
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const DIST = resolve(root, 'apps/api/dist-t');
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';

function fail(message) {
  process.stderr.write(`[channel-connection] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[channel-connection] ${message}\n`);
}
function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

const provider = (argValue('--provider') ?? '').toUpperCase();
if (provider !== 'MAX' && provider !== 'VK') { fail('--provider must be MAX or VK'); }
const externalId = argValue('--external-id') ?? '';
if (externalId.length === 0) { fail('--external-id is required'); }
const secretRef = argValue('--secret-ref') ?? '';
if (!/^env:[a-z0-9_]{2,60}$/u.test(secretRef)) { fail('--secret-ref must look like env:<lower_snake_case>'); }
const environment = (argValue('--environment') ?? 'LIVE').toUpperCase();
if (environment !== 'LIVE' && environment !== 'SYNTHETIC') { fail('--environment must be LIVE or SYNTHETIC'); }
const dryRun = process.argv.includes('--dry-run');
const reason = argValue('--reason') ?? `Подключение ${provider} на staging (шаг 2 плана закрытия P07)`;

function envValue(name) {
  const fromEnv = process.env[name];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) { return fromEnv; }
  const text = readFileSync(resolve(SECRETS, 'staging.env'), 'utf8');
  const match = new RegExp(`^${name}=(.*)$`, 'mu').exec(text);
  if (!match || match[1].length === 0) { fail(`missing ${name}`); }
  return match[1];
}

// Материал секрета резолвится тем же модулем, что использует процесс.
const secretProvider = await import(pathToFileURL(resolve(DIST, 'channels/live/secret-provider.js')).href);
const envKey = secretRef.slice(4).toUpperCase();
const rawMaterial = process.env[envKey] ?? envValue(envKey);

// `computeSecretMaterialFingerprint` требует разобранный материал, поэтому
// сначала прогоняем его через тот же `parseMaterialPayload`, что и рантайм.
const material = await secretProvider.createConnectionSecretProvider().resolve({
  connectionId: '00000000-0000-4000-8000-000000000000',
  provider,
  environment,
  secretRef,
});
const fingerprint = secretProvider.computeSecretMaterialFingerprint(material);
log(`secret material resolved for ${provider} (${rawMaterial.length} bytes, fingerprint ${fingerprint.slice(0, 12)}…)`);
log(`webhook secrets: ${String(material.activeWebhookSecrets.length)}`);

/** Cookie-jar: сервер ставит один HttpOnly cookie сессии. */
let cookie = '';
let csrfToken = '';

async function call(method, path, body, options = {}) {
  const headers = { Origin: ORIGIN, Accept: 'application/json', 'Cache-Control': 'no-store' };
  if (cookie.length > 0) { headers['Cookie'] = cookie; }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = options.csrf ?? csrfToken;
  }
  if (options.idempotencyKey !== undefined) { headers['Idempotency-Key'] = options.idempotencyKey; }
  if (options.ifMatch !== undefined) { headers['If-Match'] = options.ifMatch; }
  const response = await fetch(`${ORIGIN}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  for (const entry of response.headers.getSetCookie?.() ?? []) {
    const pair = entry.split(';')[0];
    if (pair.includes('session=')) { cookie = pair; }
  }
  const text = await response.text();
  let parsed;
  try { parsed = text.length === 0 ? undefined : JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

function problemCode(result) {
  const body = result.body;
  for (const candidate of [body?.code, body?.data?.code, body?.error?.code]) {
    if (typeof candidate === 'string') { return candidate; }
  }
  return '';
}

const adminPassword = readFileSync(resolve(SECRETS, 'staff-admin.password'), 'utf8').trim();
const login = await call('POST', '/api/v1/auth/login', { login: 'admin', password: adminPassword }, { csrf: 'login' });
if (login.status !== 200) { fail(`login failed: HTTP ${String(login.status)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('login returned no csrfToken'); }
log('session established');

// ── 1. подключение ─────────────────────────────────────────────────────────
const created = await call('POST', '/api/v1/channel-connections', {
  provider, externalConnectionId: externalId, environment, reason,
}, { idempotencyKey: deterministicKey('connection', provider, externalId, environment) });
if (created.status !== 200 && created.status !== 201) {
  fail(`create connection failed: HTTP ${String(created.status)} ${problemCode(created)}`);
}
const connection = created.body?.data ?? created.body;
// `createChannelConnection` отвечает `{ applied, entityId, rowVersion, replayed }`
// — идентификатор подключения лежит в `entityId`, а не в `id`.
const connectionId = connection?.entityId ?? connection?.id ?? connection?.connectionId;
if (typeof connectionId !== 'string') { fail(`create returned no entityId: ${JSON.stringify(connection)}`); }
log(`connection ${connectionId} (replayed=${String(connection?.replayed ?? false)})`);
log(`  provider=${provider} external=${externalId} environment=${environment}`);

if (dryRun) {
  log('--dry-run: остановка перед конфигурацией');
  process.exit(0);
}

// ── 2. конфигурация ────────────────────────────────────────────────────────
// Три величины входят в digest и обязаны совпасть с тем, что подставит СЕРВЕР
// при проверке (`readiness-checker.ts:599-602`):
//   webPublicOrigin = env['FIXLEVELUP_WEB_ORIGIN']      ?? 'https://fixlevelup.ru'
//   miniappOrigin   = env['FIXLEVELUP_MINIAPP_ORIGIN']  ?? 'https://app.fixlevelup.ru'
//   apiBaseUrl      = env['FIXLEVELUP_MAX_API_BASE_URL'] ?? MAX_DEFAULT_API_BASE_URL
// Для MAX последняя подставляется ВСЕГДА (не только при заданной переменной):
// `null` вместо `https://platform-api2.max.ru` даёт другой digest, и проба
// CONFIG падает с CONFIGURATION_DIGEST_MISMATCH.
const webPublicOrigin = assertHttpsOrigin(process.env['FIXLEVELUP_WEB_ORIGIN'] ?? 'https://fixlevelup.ru');
const miniappOrigin = assertHttpsOrigin(process.env['FIXLEVELUP_MINIAPP_ORIGIN'] ?? 'https://app.fixlevelup.ru');
const maxApiBaseUrl = process.env['FIXLEVELUP_MAX_API_BASE_URL'] ?? 'https://platform-api2.max.ru';

const configurationDigest = secretProvider.computeConfigurationDigest({
  connectionId,
  provider,
  environment,
  credentialKeyVersion: 'v1',
  protocolRef: `${provider.toLowerCase()}-bot-api-v1`,
  secretRef,
  secretFingerprint: fingerprint,
  webPublicOrigin,
  miniappOrigin,
  ...(provider === 'MAX' ? { apiBaseUrl: maxApiBaseUrl } : {}),
});
log(`configurationDigest ${configurationDigest.slice(0, 16)}…`);

const current = await call('GET', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}`);
const currentBody = current.body?.data ?? current.body;
const rowVersion = currentBody?.rowVersion ?? currentBody?.row_version;

const revised = await call('POST', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}/configurations`, {
  credentialKeyVersion: 'v1',
  protocolRef: `${provider.toLowerCase()}-bot-api-v1`,
  secretRef,
  configurationDigest,
  reason,
}, {
  idempotencyKey: deterministicKey('configuration', connectionId, configurationDigest),
  ...(Number.isSafeInteger(rowVersion) ? { ifMatch: `"v${String(rowVersion)}"` } : {}),
});
if (revised.status !== 200 && revised.status !== 201) {
  fail(`revise configuration failed: HTTP ${String(revised.status)} ${problemCode(revised)}`);
}
log(`configuration applied (replayed=${String((revised.body?.data ?? revised.body)?.replayed ?? false)})`);
log('');
log(`CONNECTION_ID=${connectionId}`);
log(`CONFIGURATION_DIGEST=${configurationDigest}`);
log(`SECRET_REF=${secretRef}`);

function deterministicKey(...parts) {
  return createUuidFromParts(parts);
}

/**
 * Нормализация origin ровно как `assertHttpsOrigin443` на сервере
 * (`readiness-checker.ts:121-141`): `new URL(...).origin`. Без неё значение
 * `https://fixlevelup.ru/` (со слэшем) дало бы другой digest.
 */
function assertHttpsOrigin(rawOrigin) {
  const parsed = new URL(rawOrigin);
  if (parsed.protocol !== 'https:' || (parsed.port !== '' && parsed.port !== '443')
    || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    fail(`invalid https origin: ${rawOrigin}`);
  }
  return parsed.origin;
}

/** Канонический UUID из SHA-256: повторный запуск переигрывает команду. */
function createUuidFromParts(parts) {
  const { createHash } = process.getBuiltinModule('node:crypto');
  const bytes = Buffer.from(createHash('sha256').update(parts.join('\u0000'), 'utf8').digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
