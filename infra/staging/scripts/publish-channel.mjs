/**
 * P07 staging — шаг 7: публикация `MAX` в публичном каталоге каналов.
 *
 * Три команды подряд (`docs/P07-MAX-LIVE-CONTRACT.md` §2, шаг 7):
 *   1. `CreateChannelOptionDraft` — черновик опции `REQUEST_CONFIRMATION`;
 *   2. `ValidateChannelPublication` — проверка B + C-tech + D + C-live;
 *   3. `PublishChannelCatalog` — публикация.
 *
 * Сервер сам считает готовность канала и отказывает, если хоть один слой не
 * пройден (`CHANNEL_EVIDENCE_MISSING` / `CHANNEL_EVIDENCE_STALE`), поэтому скрипт
 * не подменяет проверку, а только проходит документированную последовательность.
 *
 * Заголовки — строго по контракту:
 *   * `validate` ЗАПРЕЩАЕТ `If-Match` и `Idempotency-Key` (`http.ts:356`);
 *   * `publish` ТРЕБУЕТ оба (`If-Match` + `Idempotency-Key`) и
 *     `expectedDraftVersions` в теле (`http.ts:365`, `option-commands.ts:123-149`).
 *
 * Запуск (внутри контейнера `api`):
 *   docker compose --profile app run --rm \
 *     -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
 *     --entrypoint node api /workspace/infra/staging/scripts/publish-channel.mjs --provider MAX
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ORIGIN = process.env['CRM_ORIGIN'] ?? 'https://crm.fixlevelup.ru';
const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';

function fail(message) {
  process.stderr.write(`[publish] ${message}\n`);
  process.exit(1);
}
function log(message) {
  process.stdout.write(`[publish] ${message}\n`);
}

function argValue(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1) { return fallback; }
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

const provider = (argValue('--provider', 'MAX')).toUpperCase();
const dryRun = process.argv.includes('--dry-run');

function envValue(name) {
  let text;
  try { text = readFileSync(resolve(SECRETS, 'staging.env'), 'utf8'); } catch { return undefined; }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${name}=`)) { return trimmed.slice(name.length + 1); }
  }
  return undefined;
}

function connectionIdOf(providerName) {
  const key = providerName === 'MAX' ? 'FIXLEVELUP_MAX_CONNECTIONS_JSON' : 'FIXLEVELUP_VK_CONNECTIONS_JSON';
  const raw = envValue(key);
  if (raw === undefined) { fail(`${key} не задан`); }
  const match = /"connectionId":"([0-9a-f-]{36})"/u.exec(raw);
  if (match === null) { fail(`не удалось разобрать connectionId из ${key}`); }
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

function blockersOf(result) {
  const list = result.body?.blockers ?? result.body?.data?.blockers ?? result.body?.details?.blockers;
  return Array.isArray(list) ? list : [];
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
if (login.status !== 200) { fail(`вход не выполнен: HTTP ${String(login.status)}`); }
csrfToken = login.body?.data?.csrfToken ?? login.body?.csrfToken ?? '';
if (typeof csrfToken !== 'string' || csrfToken.length === 0) { fail('вход не вернул csrfToken'); }
log('сессия установлена');

const connectionId = connectionIdOf(provider);

// ── 1. черновик опции ─────────────────────────────────────────────────────
const draftBody = {
  offerEnabled: true,
  connectionId,
  purposeBundle: 'REQUEST_CONFIRMATION',
  displayLabel: provider === 'MAX' ? 'MAX' : 'VK',
  displayOrder: provider === 'MAX' ? 10 : 20,
  reason: 'P07: живая приёмка пройдена (B/C-tech/D/C-live), канал допускается к публикации',
};
if (dryRun) {
  log(`[dry-run] CreateChannelOptionDraft ${provider}: ${JSON.stringify(draftBody)}`);
  process.exit(0);
}
const draft = await call('POST', `/api/v1/settings/customer-channel-options/${provider}/drafts`, draftBody, {
  idempotencyKey: deterministicKey('draft', provider, connectionId),
});
if (draft.status !== 201 && draft.status !== 200) {
  const code = problemCode(draft);
  fail(`CreateChannelOptionDraft: HTTP ${String(draft.status)}${code === '' ? '' : ` ${code}`}`
    + `\n${JSON.stringify(draft.body).slice(0, 600)}`);
}
const draftData = draft.body?.data ?? draft.body;
const draftId = draftData?.entityId ?? draftData?.draftId ?? draftData?.id;
if (typeof draftId !== 'string') { fail(`черновик без id: ${JSON.stringify(draft.body).slice(0, 400)}`); }
log(`черновик создан: ${draftId.slice(0, 8)}… (replayed=${String(draftData?.replayed ?? false)})`);

// ── 2. чтение каталога и текущей версии черновика ─────────────────────────
// Форма ответа (`views.ts`): `data.options[]`, где у каждого провайдера
// `draft = { optionVersionId, revision, rowVersion, … }`. В `validate`/`publish`
// передаётся именно `optionVersionId`, а ожидаемая версия — `draft.rowVersion`.
const options = await call('GET', '/api/v1/settings/customer-channel-options');
if (options.status !== 200) { fail(`чтение опций: HTTP ${String(options.status)}`); }
const optionsBody = options.body?.data ?? options.body;
const catalogVersion = optionsBody?.rowVersion;
if (!Number.isSafeInteger(catalogVersion)) {
  fail(`нет rowVersion каталога: ${JSON.stringify(options.body).slice(0, 400)}`);
}
const optionsList = Array.isArray(optionsBody?.options) ? optionsBody.options : [];
const mine = optionsList.find((item) => item?.provider === provider)?.draft;
const versionId = mine?.optionVersionId;
const draftVersion = mine?.rowVersion;
if (typeof versionId !== 'string' || !Number.isSafeInteger(draftVersion)) {
  fail(`нет черновика ${provider}: ${JSON.stringify(mine ?? {}).slice(0, 400)}`);
}
log(`каталог v${String(catalogVersion)}, черновик ${versionId.slice(0, 8)}… v${String(draftVersion)}`);

// ── 3. проверка публикации (БЕЗ If-Match и Idempotency-Key) ───────────────
const validated = await call('POST', '/api/v1/settings/customer-channel-options/publications/validate', {
  expectedCatalogVersion: catalogVersion,
  draftIds: [versionId],
});
if (validated.status !== 200) {
  const code = problemCode(validated);
  const blockers = blockersOf(validated);
  if (blockers.length > 0) {
    for (const blocker of blockers) {
      log(`  блокер ${String(blocker.layer ?? '?')}: ${String(blocker.code ?? '?')}`);
    }
  }
  fail(`ValidateChannelPublication: HTTP ${String(validated.status)}${code === '' ? '' : ` ${code}`}`);
}
const validation = validated.body?.data ?? validated.body;
log(`проверка пройдена: ${JSON.stringify(validation).slice(0, 200)}`);

// ── 4. публикация (If-Match + Idempotency-Key + expectedDraftVersions) ────
const published = await call('POST', '/api/v1/settings/customer-channel-options/publications', {
  draftIds: [versionId],
  expectedDraftVersions: { [versionId]: draftVersion },
  reason: 'P07: публикация MAX после успешной живой приёмки C-live',
}, {
  ifMatch: `"v${String(catalogVersion)}"`,
  idempotencyKey: deterministicKey('publish', provider, versionId, String(draftVersion)),
});
if (published.status !== 201 && published.status !== 200) {
  const code = problemCode(published);
  fail(`PublishChannelCatalog: HTTP ${String(published.status)}${code === '' ? '' : ` ${code}`}`
    + `\n${JSON.stringify(published.body).slice(0, 600)}`);
}
log(`опубликовано: ${JSON.stringify(published.body?.data ?? published.body).slice(0, 300)}`);

// ── 5. проверка публичного каталога ──────────────────────────────────────
const publicCatalog = await fetch(
  'https://api.fixlevelup.ru/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION',
  { signal: AbortSignal.timeout(20_000) },
);
const publicBody = await publicCatalog.json().catch(() => null);
const items = Array.isArray(publicBody?.data?.items) ? publicBody.data.items : [];
log(`публичный каталог: ${String(items.length)} шт. -> ${items.map((item) => String(item.provider ?? '?')).join(', ') || 'пусто'}`);
if (items.length === 0) { fail('публичный каталог пуст после публикации'); }
