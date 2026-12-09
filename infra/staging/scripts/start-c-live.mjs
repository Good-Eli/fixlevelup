/**
 * P07 staging — шаг 5 `C-live`, часть 1: `StartChannelLiveAcceptance`.
 *
 * Создаёт запуск живой приёмки (`channel_live_acceptance_runs`, состояние
 * `PENDING`) через административный HTTP-маршрут
 * `POST /api/v1/channel-connections/:id/live-acceptance-runs`. Дальше запуск
 * исполняет CLI `RECORDER` (`live-acceptance-runner.js`) — у него нет и не
 * должно быть HTTP-маршрута (`LIVE-P1-1`).
 *
 * Почему `capabilityEvidenceId` берётся из БД, а не из DTO: сервер требует,
 * чтобы он совпал с `verdict.bindingEvidenceId`, который считает
 * `readiness.ts` — то есть с ТОЙ строкой `BINDING`, что прошла по текущему
 * `protocol_ref`. DTO этого поля не отдаёт (`views.ts:36`), поэтому строка
 * ищется по тем же условиям, что и в `readiness.ts:149-155`.
 *
 * Запуск (внутри контейнера `api` — там есть `pg`):
 *   docker compose --profile app run --rm \
 *     -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
 *     --entrypoint node api /workspace/infra/staging/scripts/start-c-live.mjs --provider MAX
 *
 * Печатает `runId` — его передают в `FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';

function fail(message) {
  process.stderr.write(`[c-live-start] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[c-live-start] ${message}\n`);
}

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1) { return fallback; }
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

const provider = (argValue('--provider', 'MAX')).toUpperCase();
// `participantRef` — НЕ читаемая метка: раннер подставляет его в `SendRoute.address`
// (`live-acceptance-runner.ts:309`) и ищет по нему endpoint (`:308`). Для MAX это
// `subject` endpoint'а, то есть `user_id` получателя. Поэтому по умолчанию берётся
// из БД; явное значение — только для повторного прогона на другого получателя.
const explicitParticipant = argValue('--participant', '');
const authorizationRef = argValue('--authorization', 'owner-instruction-2026-12-09-p07-c-live');
// Необязательный разделитель прогонов: без него ключ идемпотентности совпадает и
// второй запуск вернул бы ПЕРВЫЙ (replay), а не создал новый.
const nonce = argValue('--nonce', '');

function envValue(name) {
  for (const file of ['staging.env']) {
    let text;
    try { text = readFileSync(resolve(SECRETS, file), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith(`${name}=`)) { return trimmed.slice(name.length + 1); }
    }
  }
  return undefined;
}

function connectionIdOf(providerName) {
  const key = providerName === 'MAX' ? 'FIXLEVELUP_MAX_CONNECTIONS_JSON' : 'FIXLEVELUP_VK_CONNECTIONS_JSON';
  const raw = envValue(key);
  if (raw === undefined) { fail(`${key} is not set`); }
  const match = /"connectionId":"([0-9a-f-]{36})"/u.exec(raw);
  if (match === null) { fail(`cannot parse connectionId from ${key}`); }
  return match[1];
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

function deterministicKey(...parts) {
  const bytes = Buffer.from(createHash('sha256').update(parts.join('\u0000'), 'utf8').digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ── сессия администратора ─────────────────────────────────────────────────
const adminPassword = readFileSync(resolve(SECRETS, 'staff-admin.password'), 'utf8').trim();
const login = await call('POST', '/api/v1/auth/login', { login: 'admin', password: adminPassword }, { csrf: 'login' });
if (login.status !== 200) { fail(`login failed: HTTP ${String(login.status)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('login returned no csrfToken'); }
log('сессия установлена');

const connectionId = connectionIdOf(provider);
const current = await call('GET', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}`);
if (current.status !== 200) { fail(`${provider}: чтение подключения HTTP ${String(current.status)}`); }
const card = current.body?.data ?? current.body;
const rowVersion = card?.rowVersion ?? card?.row_version;
if (!Number.isSafeInteger(rowVersion)) { fail(`${provider}: нет rowVersion`); }
const protocolRef = card?.currentRevision?.protocolRef ?? card?.currentRevision?.protocol_ref;
if (typeof protocolRef !== 'string' || protocolRef.length === 0) { fail(`${provider}: нет protocolRef`); }
log(`${provider} ${connectionId.slice(0, 8)}…: rowVersion=${String(rowVersion)} protocolRef=${protocolRef}`);

// ── готовность: какие слои закрыты ────────────────────────────────────────
const readiness = card?.readiness ?? {};
const blockers = readiness.blockers ?? [];
const nonLive = blockers.filter((blocker) => blocker.layer !== 'C-live');
if (nonLive.length > 0) {
  for (const blocker of nonLive) { log(`  блокер ${String(blocker.layer)}: ${String(blocker.code)}`); }
  fail('B/C-tech/D не пройдены — запуск приёмки будет отклонён');
}
log(`готовность: ready=${String(readiness.ready)}; блокеров кроме C-live: ${String(nonLive.length)}`);

// ── строка BINDING, которую выбрал readiness ──────────────────────────────
const apiRequire = createRequire('/workspace/apps/api/package.json');
const pg = apiRequire('pg');
const pool = new pg.Pool({
  host: '127.0.0.1',
  port: Number(process.env['DB_PORT'] ?? 55432),
  user: process.env['DB_USER'] ?? 'fixlevelup_dev',
  password: process.env['DB_PASSWORD'] ?? envValue('POSTGRES_PASSWORD'),
  database: process.env['DB_NAME'] ?? 'fixlevelup_dev',
  max: 1,
});
const binding = await pool.query(
  `SELECT id::text AS id FROM foundation.channel_capability_evidence
    WHERE connection_id = $1 AND capability = 'BINDING' AND protocol_ref = $2
      AND status = 'VERIFIED' AND source_type <> 'OWNER_ASSUMPTION'
      AND valid_until > now()
    ORDER BY effective_from DESC LIMIT 1`,
  [connectionId, protocolRef],
);
const capabilityEvidenceId = binding.rows[0]?.id;
if (typeof capabilityEvidenceId !== 'string') {
  fail('нет подходящей строки BINDING (VERIFIED, не OWNER_ASSUMPTION, не истекла)');
}
log(`BINDING evidence: ${capabilityEvidenceId.slice(0, 8)}…`);

// Адрес доставки пробы: `subject` активного endpoint'а (для MAX — `user_id`).
const endpointRow = await pool.query(
  `SELECT subject AS subject, id::text AS id FROM foundation.channel_endpoints
    WHERE connection_id = $1 AND state = 'ACTIVE' ORDER BY first_seen_at DESC LIMIT 1`,
  [connectionId],
);
await pool.end();
const endpointSubject = endpointRow.rows[0]?.subject;
if (explicitParticipant.length === 0 && typeof endpointSubject !== 'string') {
  fail('нет активного endpoint с subject — participantRef не определить');
}
const participantRef = explicitParticipant.length > 0 ? explicitParticipant : endpointSubject;
log(`participantRef (адрес пробы): ${participantRef}`);

// ── запуск приёмки ────────────────────────────────────────────────────────
const body = { capabilityEvidenceId, participantRef, authorizationRef };
const idempotencyKey = deterministicKey(
  'c-live-start', provider, connectionId, capabilityEvidenceId, nonce,
);
log(`Idempotency-Key: ${idempotencyKey}${nonce === '' ? ' (без --nonce: повтор вернёт прежний запуск)' : ''}`);
const started = await call(
  'POST',
  `/api/v1/channel-connections/${encodeURIComponent(connectionId)}/live-acceptance-runs`,
  body,
  {
    ifMatch: `"v${String(rowVersion)}"`,
    idempotencyKey,
  },
);
if (started.status !== 201 && started.status !== 200) {
  const code = problemCode(started);
  fail(`StartChannelLiveAcceptance отклонён: HTTP ${String(started.status)}${code === '' ? '' : ` ${code}`}`
    + `\n${JSON.stringify(started.body).slice(0, 600)}`);
}
const outcome = started.body?.data ?? started.body;
const runId = outcome?.entityId ?? outcome?.runId ?? outcome?.runIds?.[0];
if (typeof runId !== 'string') { fail(`ответ без runId: ${JSON.stringify(started.body).slice(0, 400)}`); }

log(`запуск создан: ${runId}`);
log('');
log('дальше — исполнение матрицы (CLI RECORDER, без HTTP):');
log(`  FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID=${runId} \\`);
log('  FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE=/srv/fixlevelup/reports/live-probes.json \\');
log('    node /workspace/apps/api/dist-t/channels/live/live-acceptance-runner.js');
process.stdout.write(`RUN_ID=${runId}\n`);
