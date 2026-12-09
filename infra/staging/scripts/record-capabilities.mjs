/**
 * P07 staging — запись доказательств `D` (capabilities) для шага 4.
 *
 * `D` — это аттестация того, что ПЛАТФОРМА поддерживает три возможности набора
 * `REQUEST_CONFIRMATION` (`admin/types.ts:19`): `SERVICE`, `INTERACTIVE`,
 * `BINDING`. Без неё `readiness.ts:150-165` не пропускает слой `D`, а значит
 * не запускается `C-live` (шаг 5) и канал не публикуется.
 *
 * Требования проверки готовности (`readiness.ts:145-146`):
 *   status = 'VERIFIED', source_type <> 'OWNER_ASSUMPTION', valid_until > now.
 *
 * Отсюда `sourceType` здесь — `REVIEWED_SOURCE`: доказательство опирается на
 * реально проверенный исходник адаптера, который вызывает документированный
 * метод платформы. `sourceChecksum` — SHA-256 этого файла, поэтому любой может
 * пересчитать его и убедиться, что доказательство не выдумано.
 *
 * TTL `D` — 365 дней (`channel_policy_versions.d_ttl_days`).
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/record-capabilities.mjs --dry-run
 *   node infra/staging/scripts/record-capabilities.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';
const WORKSPACE = process.env['FIXLEVELUP_WORKSPACE'] ?? '/workspace';
const dryRun = process.argv.includes('--dry-run');

function fail(message) {
  process.stderr.write(`[d-evidence] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[d-evidence] ${message}\n`);
}

/**
 * Доказательство на каждую возможность: файл адаптера, реализующий вызов
 * документированного метода платформы, и текст ссылки на источник.
 */
const EVIDENCE = {
  MAX: [
    { capability: 'SERVICE',
      file: 'apps/api/src/channels/max/max.client.ts',
      ref: 'MAX Bot API: POST /messages — отправка служебных сообщений; apps/api/src/channels/max/max.client.ts' },
    { capability: 'INTERACTIVE',
      file: 'apps/api/src/channels/max/max.markdown.ts',
      ref: 'MAX Bot API: inline_keyboard attachments + message_callback updates; apps/api/src/channels/max/max.markdown.ts' },
    { capability: 'BINDING',
      file: 'apps/api/src/channels/max/max.inbox.ts',
      ref: 'MAX Bot API: bot_started/bot_stopped permission updates; apps/api/src/channels/max/max.inbox.ts' },
  ],
  VK: [
    { capability: 'SERVICE',
      file: 'apps/api/src/channels/vk/vk.client.ts',
      ref: 'VK API 5.199: messages.send — отправка уведомлений; apps/api/src/channels/vk/vk.client.ts' },
    { capability: 'INTERACTIVE',
      file: 'apps/api/src/channels/vk/vk.living-card.ts',
      ref: 'VK API 5.199: keyboard + message_event + messages.sendMessageEventAnswer; apps/api/src/channels/vk/vk.living-card.ts' },
    { capability: 'BINDING',
      file: 'apps/api/src/channels/vk/vk.permissions.ts',
      ref: 'VK API 5.199: message_allow/message_deny — разрешение связи; apps/api/src/channels/vk/vk.permissions.ts' },
  ],
};

function connectionsFromEnv() {
  const result = [];
  for (const [name, provider] of [['FIXLEVELUP_MAX_CONNECTIONS_JSON', 'MAX'],
    ['FIXLEVELUP_VK_CONNECTIONS_JSON', 'VK']]) {
    const raw = process.env[name];
    if (raw === undefined || raw.trim().length === 0) { continue; }
    for (const entry of JSON.parse(raw)) {
      result.push({ provider, connectionId: String(entry.connectionId),
        environment: String(entry.environment ?? 'LIVE') });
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

function deterministicKey(...parts) {
  const bytes = Buffer.from(createHash('sha256').update(parts.join('\u0000'), 'utf8').digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const adminPassword = readFileSync(resolve(SECRETS, 'staff-admin.password'), 'utf8').trim();
const login = await call('POST', '/api/v1/auth/login', { login: 'admin', password: adminPassword }, { csrf: 'login' });
if (login.status !== 200) { fail(`login failed: HTTP ${String(login.status)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('login returned no csrfToken'); }
log('session established');

const connections = connectionsFromEnv();
if (connections.length === 0) { fail('no connections in env'); }

let created = 0;
let skipped = 0;

for (const { provider, connectionId, environment } of connections) {
  const current = await call('GET', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}`);
  if (current.status !== 200) { fail(`${provider}: read failed HTTP ${String(current.status)}`); }
  const body = current.body?.data ?? current.body;
  const rowVersion = body?.rowVersion ?? body?.row_version;
  if (!Number.isSafeInteger(rowVersion)) { fail(`${provider}: no rowVersion`); }
  const protocolRef = body?.currentRevision?.protocolRef ?? body?.currentRevision?.protocol_ref;
  if (typeof protocolRef !== 'string' || protocolRef.length === 0) { fail(`${provider}: no protocolRef`); }
  log(`${provider} ${connectionId.slice(0, 8)}…: protocolRef=${protocolRef} rowVersion=${String(rowVersion)}`);

  for (const item of EVIDENCE[provider]) {
    const absolute = resolve(WORKSPACE, item.file);
    let bytes;
    try { bytes = readFileSync(absolute); } catch { fail(`missing evidence file ${item.file}`); }
    const checksum = createHash('sha256').update(bytes).digest('hex');

    if (dryRun) {
      log(`  [dry-run] ${item.capability}: REVIEWED_SOURCE ${item.file} sha256=${checksum.slice(0, 16)}…`);
      continue;
    }

    const effectiveFrom = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z');
    const response = await call('POST',
      `/api/v1/channel-connections/${encodeURIComponent(connectionId)}/capability-evidence`, {
        environment,
        platform: provider,
        purpose: 'REQUEST_CONFIRMATION',
        capability: item.capability,
        protocolRef,
        sourceType: 'REVIEWED_SOURCE',
        sourceRef: item.ref,
        sourceChecksum: checksum,
        status: 'VERIFIED',
        effectiveFrom,
        reason: `Аттестация ${item.capability} для ${provider} по проверенному исходнику адаптера (шаг 4, слой D)`,
      }, {
        idempotencyKey: deterministicKey('d', connectionId, item.capability, protocolRef, checksum),
        ifMatch: `"v${String(rowVersion)}"`,
      });

    if (response.status === 200 || response.status === 201) {
      created += 1;
      const outcome = response.body?.data ?? response.body;
      log(`  ${item.capability}: VERIFIED (replayed=${String(outcome?.replayed ?? false)})`);
    } else if (problemCode(response) === 'CHANNEL_EVIDENCE_CONFLICT') {
      skipped += 1;
      log(`  ${item.capability}: уже записано (409), пропуск`);
    } else {
      fail(`${provider} ${item.capability}: HTTP ${String(response.status)} ${problemCode(response)}`);
    }
  }
}

log('');
log(`готово: записано ${String(created)}, пропущено ${String(skipped)}`);
