/**
 * P07 staging — постановка проб `C-tech` в очередь (шаг 3, часть 1).
 *
 * `checker-cli` выполняет не «всё подряд», а ОЧЕРЕДЬ ожидающих проверок
 * (`runPendingReadinessChecks`, checker-cli.ts:259). Поэтому сначала нужно
 * запросить прогоны: `POST /api/v1/channel-connections/:id/check-runs`.
 *
 * Пять видов проверок (`CHANNEL_CHECK_KINDS`, types.ts:17):
 *   CONFIG      — конфигурация подключения непротиворечива и digest сходится
 *   CREDENTIAL  — токен реально работает на платформе (round-trip в API)
 *   WEBHOOK     — вебхук доставлен/подтверждён, секрет совпадает
 *   TLS         — цепочка сертификатов площадки проходит проверку
 *   ADAPTER     — адаптер канала инициализируется и отвечает
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/request-c-tech.mjs            # оба канала
 *   node infra/staging/scripts/request-c-tech.mjs --provider MAX
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';
const KINDS = ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'];

function fail(message) {
  process.stderr.write(`[c-tech] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[c-tech] ${message}\n`);
}

const only = (() => {
  const index = process.argv.indexOf('--provider');
  return index === -1 ? undefined : (process.argv[index + 1] ?? '').toUpperCase();
})();

/**
 * `--force` добавляет к ключу идемпотентности одноразовый nonce, поэтому
 * пробы ставятся в очередь заново. Нужен, когда прошлый прогон уже завершился
 * (`DONE`/`FAILED`), а внешняя причина устранена — например VK подтвердил
 * Callback-сервер уже после прогона `WEBHOOK`.
 */
const force = process.argv.includes('--force');
const nonce = force ? String(Date.now()) : '';

/** Подключения читаются из того же env, что видит воркер. */
function connectionsFromEnv() {
  const result = [];
  for (const [name, provider] of [['FIXLEVELUP_MAX_CONNECTIONS_JSON', 'MAX'],
    ['FIXLEVELUP_VK_CONNECTIONS_JSON', 'VK']]) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim().length === 0) { continue; }
    for (const entry of JSON.parse(raw)) {
      result.push({ provider, connectionId: String(entry.connectionId) });
    }
  }
  return result;
}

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
  for (const candidate of [result.body?.code, result.body?.data?.code, result.body?.error?.code]) {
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

const connections = connectionsFromEnv().filter((c) => only === undefined || c.provider === only);
if (connections.length === 0) { fail('no connections in env (FIXLEVELUP_*_CONNECTIONS_JSON)'); }

for (const { provider, connectionId } of connections) {
  const current = await call('GET', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}`);
  if (current.status !== 200) { fail(`${provider}: read failed HTTP ${String(current.status)}`); }
  const body = current.body?.data ?? current.body;
  const rowVersion = body?.rowVersion ?? body?.row_version;
  if (!Number.isSafeInteger(rowVersion)) { fail(`${provider}: no rowVersion`); }
  // Ключ идемпотентности ОБЯЗАН включать ревизию конфигурации: журнал команд
  // сверяет `request_digest` и на изменившейся конфигурации отвечает
  // `409 CHANNEL_EVIDENCE_CONFLICT` (journal.ts:71). Без ревизии повторный
  // запрос проб после правки конфигурации всегда упирался бы в конфликт.
  const revision = body?.currentRevision?.revision ?? body?.currentRevision?.revisionNumber ?? 0;
  log(`${provider} ${connectionId.slice(0, 8)}…: ревизия конфигурации ${String(revision)}`);

  const requested = await call('POST',
    `/api/v1/channel-connections/${encodeURIComponent(connectionId)}/check-runs`,
    { kinds: KINDS },
    { idempotencyKey: deterministicKey('check-runs', connectionId, String(revision), KINDS.join(','), nonce),
      ifMatch: `"v${String(rowVersion)}"` });
  if (requested.status !== 200 && requested.status !== 201) {
    fail(`${provider}: check-runs failed HTTP ${String(requested.status)} ${problemCode(requested)}`);
  }
  const outcome = requested.body?.data ?? requested.body;
  log(`${provider} ${connectionId.slice(0, 8)}…: запрошено ${KINDS.join(', ')}`
    + ` (replayed=${String(outcome?.replayed ?? false)})`);
}

log('');
log('Теперь выполнить очередь:');
log('  docker compose --profile app run --rm --entrypoint node worker \\');
log('    /workspace/infra/staging/scripts/launch-staging.mjs --consumer WORKER \\');
log('    --entry channels/live/checker-cli.js');

/** Канонический UUID из SHA-256: повторный запуск переигрывает команду. */
function deterministicKey(...parts) {
  const { createHash } = process.getBuiltinModule('node:crypto');
  const bytes = Buffer.from(createHash('sha256').update(parts.join('\u0000'), 'utf8').digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
