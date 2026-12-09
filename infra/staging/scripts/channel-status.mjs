/**
 * P07 staging — состояние готовности каналов (слои B / C-tech / D / C-live).
 *
 * Читает `readiness` из карточки подключения: сервер сам считает вердикт
 * (`readiness.ts:96-184`) и возвращает `ready`, `blockers`, `layers` и
 * `validUntil` — минимум из сроков годности всех выбранных строк.
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/channel-status.mjs
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';

function fail(message) {
  process.stderr.write(`[channel-status] ${message}\n`);
  process.exit(1);
}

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

const adminPassword = readFileSync(resolve(SECRETS, 'staff-admin.password'), 'utf8').trim();
const login = await call('POST', '/api/v1/auth/login', { login: 'admin', password: adminPassword }, { csrf: 'login' });
if (login.status !== 200) { fail(`login failed: HTTP ${String(login.status)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('login returned no csrfToken'); }

const connections = connectionsFromEnv();
if (connections.length === 0) { fail('no connections in env'); }

for (const { provider, connectionId } of connections) {
  const current = await call('GET', `/api/v1/channel-connections/${encodeURIComponent(connectionId)}`);
  if (current.status !== 200) { fail(`${provider}: read failed HTTP ${String(current.status)}`); }
  const body = current.body?.data ?? current.body;
  const readiness = body?.readiness ?? {};
  const blockers = readiness.blockers ?? [];
  // `readinessDto` отдаёт только `ready`/`validUntil`/`blockers` (views.ts:35-37),
  // поэтому состояние слоя выводится из наличия блокера этого слоя.
  const blockedLayers = new Set(blockers.map((blocker) => String(blocker.layer)));
  const mark = (layer) => (blockedLayers.has(layer) ? 'FAIL' : 'PASS');

  process.stdout.write(`${provider}  ${connectionId}\n`);
  process.stdout.write(`  ready      : ${String(readiness.ready === true)}\n`);
  process.stdout.write(`  B          : ${mark('B')}\n`);
  process.stdout.write(`  C-tech     : ${mark('C-tech')}\n`);
  process.stdout.write(`  D          : ${mark('D')}\n`);
  process.stdout.write(`  C-live     : ${mark('C-live')}\n`);
  process.stdout.write(`  validUntil : ${String(readiness.validUntil ?? '—')}\n`);
  for (const blocker of blockers) {
    process.stdout.write(`  blocker    : ${String(blocker.layer)} ${String(blocker.code)}`
      + `${blocker.detail === undefined ? '' : ` (${String(blocker.detail)})`}\n`);
  }
  process.stdout.write('\n');
}
