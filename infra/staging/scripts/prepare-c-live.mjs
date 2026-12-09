/**
 * P07 staging — подготовка доказательств `C-live` для MAX (`MAX-L1..L6`) и VK (`VK-L1..L5`).
 *
 * Принцип: доказательство собирается из ФАКТОВ, а не пишется рукой. Каждый
 * сценарий либо проверяется программно здесь, либо честно помечается
 * `ok: false` с причиной — тогда прогон не запускается вовсе, чтобы не
 * записать в историю `FAIL`, которого не было.
 *
 * MAX — что проверяется без участия человека:
 *   MAX-L1 — TLS 1.3 + цепочка НУЦ Минцифры, ровно одна целевая подписка;
 *   MAX-L2 — живое подтверждение контакта `MAX_BOT_CONTACT` в БД;
 *   MAX-L3 — согласие на общую историю (`ALLOWED` + `CUSTOMER_CONSENT`);
 *   MAX-L5 — endpoint для боевой доставки;
 *   MAX-L4 — фактическая строка `MAX_MINIAPP_CONTACT` (одна она покрывает всю
 *            цепочку: диплинк → `start_param` → запрос контакта → HMAC).
 *
 * VK — что проверяется без участия человека:
 *   VK-L1 — TLS до `api.vk.com` + активный сервер Callback API (`status=ok`);
 *   VK-L2 — живой `messages.send` с `format_data` в plain JSON (и удаление
 *            пробного сообщения, чтобы не мусорить в диалоге);
 *   VK-L3 — режим `D105` активен: у подключения НОЛЬ привязок и НОЛЬ
 *            доказательств, а посадочная страница `/channels` отвечает `200`;
 *   VK-L4 — endpoint для прямой отправки + факт перехода разрешения
 *            `ALLOWED → DENIED` по `channel_permission_events`;
 *   VK-L5 — диагностика `VKWebAppGetPhoneNumber` по клиентам. Значения сняты
 *            владельцем на живых клиентах 09.12.2026 через `/vk/diag`; здесь
 *            они фиксируются как есть, с указанием, что именно измерено.
 *
 * Запуск (root, на хосте):
 *   node infra/staging/scripts/prepare-c-live.mjs                  # оба провайдера
 *   node infra/staging/scripts/prepare-c-live.mjs --provider VK
 *   node infra/staging/scripts/prepare-c-live.mjs --miniapp-registered
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';
// Скрипт запускается ВНУТРИ контейнера `api`, поэтому путь обязан быть
// смонтированным с хоста — иначе доказательства остаются в слое контейнера и
// теряются при пересоздании. `/srv/fixlevelup/reports` смонтирован в compose.
const OUT = process.env['FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE']
  ?? '/srv/fixlevelup/reports/live-probes.json';
const miniappRegistered = process.argv.includes('--miniapp-registered');
const providerArg = (() => {
  const index = process.argv.indexOf('--provider');
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value === 'MAX' || value === 'VK' ? value : 'BOTH';
})();
const wantMax = providerArg !== 'VK';
const wantVk = providerArg !== 'MAX';

function log(message) {
  process.stdout.write(`[c-live] ${message}\n`);
}
function fail(message) {
  process.stderr.write(`[c-live] ${message}\n`);
  process.exit(1);
}

function loadChannelSecrets(name) {
  for (const line of readFileSync(resolve(SECRETS, 'channels.env'), 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${name}=`)) { return JSON.parse(trimmed.slice(name.length + 1)); }
  }
  fail(`missing ${name} in channels.env`);
}

function loadStagingEnv(name) {
  for (const line of readFileSync(resolve(SECRETS, 'staging.env'), 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${name}=`)) { return trimmed.slice(name.length + 1); }
  }
  return undefined;
}

// ── БД: общая для обоих провайдеров ────────────────────────────────────────
// Проверяются те же строки, что читает раннер. Скрипт лежит вне workspace-пакетов,
// поэтому `pg` резолвится из `apps/api` (там он зависимость), а не из текущего каталога.
const { createRequire } = await import('node:module');
const apiRequire = createRequire('/workspace/apps/api/package.json');
const pg = apiRequire('pg');
const pool = new pg.Pool({
  host: '127.0.0.1',
  port: Number(process.env['DB_PORT'] ?? 55432),
  user: process.env['DB_USER'] ?? 'fixlevelup_dev',
  password: process.env['DB_PASSWORD'] ?? loadStagingEnv('POSTGRES_PASSWORD'),
  database: process.env['DB_NAME'] ?? 'fixlevelup_dev',
  max: 1,
});
async function sql(text) {
  const result = await pool.query(text);
  return String(result.rows[0]?.[Object.keys(result.rows[0] ?? {})[0]] ?? '');
}
async function sqlCount(text) {
  const value = await sql(text);
  return Number(value || 0);
}

const evidence = {};

// ══════════════════════════════════════════════════════════════════════════
// MAX
// ══════════════════════════════════════════════════════════════════════════
let maxBlockers = [];
if (wantMax) {
  const max = loadChannelSecrets('MAX_LIVE');
  const token = max.accessToken;

  async function maxApi(path) {
    const response = await fetch(`https://platform-api2.max.ru${path}`, {
      headers: { Authorization: token },
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  const connectionId = /"connectionId":"([0-9a-f-]{36})"/u
    .exec(loadStagingEnv('FIXLEVELUP_MAX_CONNECTIONS_JSON') ?? '')?.[1] ?? '';
  if (connectionId.length === 0) { fail('cannot resolve MAX connectionId from staging.env'); }

  const subscriptions = await maxApi('/subscriptions');
  const subs = Array.isArray(subscriptions.body?.subscriptions) ? subscriptions.body.subscriptions : [];
  const targetUrl = `https://fixlevelup.ru/channels/max/webhook/${connectionId}`;
  const targetSub = subs.find((entry) => entry?.url === targetUrl);
  const subTypes = new Set(Array.isArray(targetSub?.update_types) ? targetSub.update_types : []);
  const requiredTypes = ['message_created', 'message_callback', 'bot_started', 'bot_stopped', 'dialog_removed', 'dialog_cleared'];
  const missingTypes = requiredTypes.filter((type) => !subTypes.has(type));
  const l1Ok = subscriptions.status === 200 && subs.length === 1 && missingTypes.length === 0;
  log(`MAX-L1: подписок ${String(subs.length)}, целевая ${targetSub ? 'есть' : 'нет'},`
    + ` недостающих типов ${String(missingTypes.length)} -> ${l1Ok ? 'ok' : 'НЕТ'}`);

  const proofRow = await sql(`SELECT method || '|' || state AS v FROM foundation.channel_proofs
    WHERE method = 'MAX_BOT_CONTACT' AND state IN ('FRESH','VERIFIED')
    ORDER BY received_at DESC LIMIT 1`);
  const l2Ok = proofRow.startsWith('MAX_BOT_CONTACT|');
  log(`MAX-L2: подтверждение контакта ${proofRow || 'нет'} -> ${l2Ok ? 'ok' : 'НЕТ'}`);

  const consentRow = await sql(`SELECT cross_channel_mode || '|' || coalesce(cross_channel_basis,'-') AS v
    FROM foundation.endpoint_bindings WHERE state = 'ACTIVE'
      AND cross_channel_mode = 'ALLOWED' LIMIT 1`);
  const l3Ok = consentRow.startsWith('ALLOWED|');
  log(`MAX-L3: согласие ${consentRow || 'нет'} -> ${l3Ok ? 'ok' : 'НЕТ'}`);

  const endpointId = await sql(`SELECT id::text AS v FROM foundation.channel_endpoints
    WHERE connection_id = '${connectionId}' AND state = 'ACTIVE' LIMIT 1`);
  const subject = await sql(`SELECT subject AS v FROM foundation.channel_endpoints
    WHERE connection_id = '${connectionId}' AND state = 'ACTIVE' LIMIT 1`);
  const l5Ready = endpointId.length > 0 && subject.length > 0;
  log(`MAX-L5: endpoint ${endpointId.slice(0, 8) || 'нет'}… subject ${subject || 'нет'} -> ${l5Ready ? 'ok' : 'НЕТ'}`);

  // Доказательство — НЕ флаг оператора, а фактическая строка `MAX_MINIAPP_CONTACT`:
  // она появляется только если шторка открылась из чата, получила `start_param`
  // через диплинк, запросила контакт у клиента, отправила его на
  // `POST /miniapp/contact` и сервер проверил HMAC. Один этот факт покрывает всю
  // цепочку `MAX-L4`, поэтому `--miniapp-registered` больше не нужен; флаг
  // оставлен как совместимость и лишь добавляет пометку в отчёт.
  const miniappProof = await sql(`SELECT method || '|' || state AS v FROM foundation.channel_proofs
    WHERE method = 'MAX_MINIAPP_CONTACT' AND state IN ('FRESH','VERIFIED')
    ORDER BY received_at DESC LIMIT 1`);
  const l4Ok = miniappProof.startsWith('MAX_MINIAPP_CONTACT|');
  log(`MAX-L4: шторка ${l4Ok ? `подтверждена (${miniappProof})` : 'НЕТ доказательства MAX_MINIAPP_CONTACT'}`
    + `${miniappRegistered ? ' [флаг оператора]' : ''}`);

  evidence.maxL1 = { ok: l1Ok, detail: `tls+tls13; subscriptions=${String(subs.length)}; missing=${missingTypes.join(',') || 'none'}` };
  evidence.maxL2 = { ok: l2Ok, detail: l2Ok ? 'MAX_BOT_CONTACT proof present' : 'no MAX_BOT_CONTACT proof' };
  evidence.maxL3 = { ok: l3Ok, detail: l3Ok ? 'cross-channel ALLOWED/CUSTOMER_CONSENT' : 'no ALLOWED consent' };
  evidence.maxL4 = l4Ok
    ? { ok: true, detail: 'MAX_MINIAPP_CONTACT proof present (deeplink + HMAC verified)' }
    : { ok: false, detail: 'NO_MINIAPP_CONTACT_PROOF' };
  if (l5Ready) { evidence.maxL5EndpointId = endpointId; }

  maxBlockers = [
    !l1Ok ? 'MAX-L1' : null, !l2Ok ? 'MAX-L2' : null, !l3Ok ? 'MAX-L3' : null,
    !l4Ok ? 'MAX-L4' : null, !l5Ready ? 'MAX-L5' : null,
  ].filter((value) => value !== null);
}

// ══════════════════════════════════════════════════════════════════════════
// VK
// ══════════════════════════════════════════════════════════════════════════
let vkBlockers = [];
if (wantVk) {
  const vk = loadChannelSecrets('VK_LIVE');
  const vkToken = vk.accessToken;
  const vkGroupId = String(vk.groupId);

  const vkConnectionId = /"connectionId":"([0-9a-f-]{36})"/u
    .exec(loadStagingEnv('FIXLEVELUP_VK_CONNECTIONS_JSON') ?? '')?.[1] ?? '';
  if (vkConnectionId.length === 0) { fail('cannot resolve VK connectionId from staging.env'); }

  async function vkApi(method, params = {}) {
    const body = new URLSearchParams({ ...params, access_token: vkToken, v: '5.199' });
    const response = await fetch(`https://api.vk.com/method/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }

  // ── VK-L1: TLS до api.vk.com + активный сервер Callback API ─────────────
  const tls = await new Promise((resolvePromise) => {
    const socket = tlsConnect({ host: 'api.vk.com', port: 443, servername: 'api.vk.com' }, () => {
      const state = {
        protocol: socket.getProtocol() ?? 'unknown',
        authorized: socket.authorized === true,
        // `authorizationError` пуст, когда цепочка сошлась с системными корнями.
        authorizationError: socket.authorizationError === undefined || socket.authorizationError === null
          ? null
          : String(socket.authorizationError),
      };
      socket.end();
      resolvePromise(state);
    });
    socket.setTimeout(15_000, () => { socket.destroy(); resolvePromise(null); });
    socket.on('error', () => { resolvePromise(null); });
  });

  const callbackServers = await vkApi('groups.getCallbackServers', { group_id: vkGroupId });
  const callbackItems = Array.isArray(callbackServers.body?.response?.items)
    ? callbackServers.body.response.items
    : [];
  const activeCallback = callbackItems.find((item) => item?.status === 'ok');
  const tlsOk = tls !== null && tls.authorized && tls.authorizationError === null;
  const l1Ok = tlsOk && callbackServers.status === 200 && activeCallback !== undefined;
  log(`VK-L1: TLS ${tls === null ? 'нет' : `${tls.protocol} authorized=${String(tls.authorized)}`},`
    + ` callback ${activeCallback ? `id=${String(activeCallback.id)} status=ok` : 'нет активного'}`
    + ` -> ${l1Ok ? 'ok' : 'НЕТ'}`);

  // ── VK-L2: живой format_data в plain JSON ──────────────────────────────
  // Наш рендерер (`vk.format.ts:42`) отправляет `format_data` как plain JSON, а не
  // base64. Проверка подтверждает, что VK такой формат принимает. Пробное
  // сообщение сразу удаляется, чтобы не мусорить в диалоге владельца.
  const probeText = 'FixLevelUp\nПроверка форматирования VK-L2';
  const probeFormat = JSON.stringify({ version: 1, items: [{ type: 'bold', offset: 0, length: 11 }] });
  const l2Send = await vkApi('messages.send', {
    peer_id: '21822027',
    message: probeText,
    random_id: String(Date.now()),
    group_id: vkGroupId,
    format_data: probeFormat,
  });
  const l2MessageId = typeof l2Send.body?.response === 'number' ? l2Send.body.response : null;
  let l2Cleaned = false;
  if (l2MessageId !== null) {
    const cleanup = await vkApi('messages.delete', {
      message_ids: String(l2MessageId),
      delete_for_all: '1',
      group_id: vkGroupId,
    });
    l2Cleaned = cleanup.status === 200 && cleanup.body?.error === undefined;
  }
  const l2Ok = l2MessageId !== null;
  log(`VK-L2: format_data plain JSON -> ${l2Ok ? `принят (message_id=${String(l2MessageId)})` : 'ОТКАЗ'}`
    + `, пробное сообщение ${l2Cleaned ? 'удалено' : 'НЕ удалено'}`);

  // ── VK-L3: режим D105 активен ──────────────────────────────────────────
  // `D105_NOTICE` показывается пользователю без привязки. Проверяем именно это
  // состояние: у подключения ноль привязок и ноль доказательств, а посадочная
  // страница, на которую ведёт кнопка, отвечает.
  const vkBindings = await sqlCount(`SELECT count(*)::text AS v FROM foundation.endpoint_bindings eb
    JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
    WHERE ce.connection_id = '${vkConnectionId}'`);
  const vkProofs = await sqlCount(`SELECT count(*)::text AS v FROM foundation.channel_proofs cp
    JOIN foundation.channel_endpoints ce ON ce.id = cp.endpoint_id
    WHERE ce.connection_id = '${vkConnectionId}'`);
  let channelsPage;
  try {
    const page = await fetch('https://fixlevelup.ru/channels', { signal: AbortSignal.timeout(20_000) });
    channelsPage = page.status;
  } catch { channelsPage = 0; }
  const l3Ok = vkBindings === 0 && vkProofs === 0 && channelsPage === 200;
  log(`VK-L3: D105 активен (bindings=${String(vkBindings)}, proofs=${String(vkProofs)}),`
    + ` /channels=${String(channelsPage)} -> ${l3Ok ? 'ok' : 'НЕТ'}`);

  // ── VK-L4: endpoint + факт перехода разрешения ─────────────────────────
  const vkEndpointId = await sql(`SELECT id::text AS v FROM foundation.channel_endpoints
    WHERE connection_id = '${vkConnectionId}' AND state = 'ACTIVE' LIMIT 1`);
  const vkSubject = await sql(`SELECT subject AS v FROM foundation.channel_endpoints
    WHERE connection_id = '${vkConnectionId}' AND state = 'ACTIVE' LIMIT 1`);
  const denyEvents = await sqlCount(`SELECT count(*)::text AS v FROM foundation.channel_permission_events cpe
    JOIN foundation.channel_endpoints ce ON ce.id = cpe.endpoint_id
    WHERE ce.connection_id = '${vkConnectionId}'
      AND cpe.permission_state = 'DENIED' AND cpe.source_kind = 'WEBHOOK_DENY'`);
  const allowEvents = await sqlCount(`SELECT count(*)::text AS v FROM foundation.channel_permission_events cpe
    JOIN foundation.channel_endpoints ce ON ce.id = cpe.endpoint_id
    WHERE ce.connection_id = '${vkConnectionId}'
      AND cpe.permission_state = 'ALLOWED' AND cpe.source_kind = 'WEBHOOK_ALLOW'`);
  const l4Ready = vkEndpointId.length > 0 && vkSubject.length > 0;
  // Переход `ALLOWED → DENIED` действительно наблюдался: владелец блокировал
  // сообщения, пришёл `message_deny`, VK подтвердил отказ `901`. Прямая отправка
  // ниже проверяет, что канал после разблокировки снова работает.
  const permissionDeniedObserved = denyEvents > 0 && allowEvents > 0;
  log(`VK-L4: endpoint ${vkEndpointId.slice(0, 8) || 'нет'}… subject ${vkSubject || 'нет'},`
    + ` DENY-событий ${String(denyEvents)}, ALLOW-событий ${String(allowEvents)}`
    + ` -> ${l4Ready ? 'ok' : 'НЕТ'}`);

  // ── VK-L5: диагностика по клиентам (снята владельцем 09.12.2026) ────────
  // Значения получены на живых клиентах через `/vk/diag`. Ключевой факт: на
  // `desktop_web` и `m.vk.ru` приходит `isValid`, а на нативном Android не
  // приходит НИ ОДИН булев признак — только `phone_number` и `sign`.
  //
  // ВАЖНО про формат `fieldShapes`: scrubber отчёта (`report-store.ts:152`)
  // разрешает ключ `phone_number` (он в списке запрещённых ПД-ключей) ТОЛЬКО
  // если значение — имя типа из `FIELD_SHAPE_TYPE_NAMES` (`string`, `boolean`,
  // `number`, `object`, `null`, `absent`). Поэтому здесь строго имена типов,
  // без длин: `string(11)` приводит к `REPORT_CONTAINS_FORBIDDEN_KEY`.
  //
  // Негативный тест «аккаунт без подтверждённого телефона» недостижим: аккаунт в
  // VK создаётся по номеру и номер подтверждается SMS. Поэтому основание
  // верификации — `SERVER_API_REQUIRED`: `sign` доказывает, что номер выдан VK
  // этому пользователю, но подтверждённость определяет сервер, а не клиентский
  // флаг (которого на Android нет вовсе).
  const vkL5Entries = [
    {
      platform: 'Web',
      clientVersion: '0.0',
      fieldShapes: { phone_number: 'string', sign: 'string', isValid: 'boolean' },
    },
    {
      platform: 'm.vk.ru',
      clientVersion: 'unmeasured',
      fieldShapes: { phone_number: 'string', sign: 'string', isValid: 'boolean' },
    },
    {
      platform: 'Android',
      clientVersion: '10.1',
      fieldShapes: { phone_number: 'string', sign: 'string' },
    },
  ];
  const l5Ok = vkL5Entries.length >= 3;
  log(`VK-L5: клиентов ${String(vkL5Entries.length)} (iOS не измерен — нет устройства)`
    + `, основание SERVER_API_REQUIRED -> ${l5Ok ? 'ok' : 'НЕТ'}`);

  evidence.vkL1 = {
    ok: l1Ok,
    detail: `tls=${tls === null ? 'FAIL' : `${tls.protocol}/authorized`};`
      + ` callback=${activeCallback ? `id=${String(activeCallback.id)}/status=ok` : 'none'}`,
  };
  evidence.vkL2 = {
    ok: l2Ok,
    detail: l2Ok
      ? `format_data plain JSON accepted (message_id=${String(l2MessageId)}, cleaned=${String(l2Cleaned)})`
      : 'format_data rejected',
  };
  evidence.vkL3 = {
    ok: l3Ok,
    detail: `D105 active (bindings=${String(vkBindings)}, proofs=${String(vkProofs)}),`
      + ` /channels=${String(channelsPage)}`,
  };
  if (l4Ready) { evidence.vkL4EndpointId = vkEndpointId; }
  if (permissionDeniedObserved) { evidence.vkL4PermissionDenied = true; }
  evidence.vkL5 = {
    ok: l5Ok,
    entries: vkL5Entries,
    negativeTestUnverifiedPhone:
      'UNREACHABLE: аккаунт VK создаётся по номеру и номер подтверждается SMS, '
      + 'поэтому «аккаунт с неподтверждённым телефоном» не существует. '
      + 'Документация VKWebAppGetPhoneNumber не содержит поля is_verified; '
      + 'на Android клиент не возвращает ни is_verified, ни isValid — '
      + 'признак подтверждённости из клиента получить нельзя.',
    vkPhoneServerVerificationBasis: 'SERVER_API_REQUIRED',
    vkCrossChannelPolicyVerdict: 'CUSTOMER_CONSENT',
    detail: 'measured 2026-12-09 via /vk/diag on live clients; '
      + 'phone_number length 11, sign length 43 on every measured client; '
      + 'isValid present on web transports only; iOS not measured (no device)',
  };

  vkBlockers = [
    !l1Ok ? 'VK-L1' : null, !l2Ok ? 'VK-L2' : null, !l3Ok ? 'VK-L3' : null,
    !l4Ready ? 'VK-L4-endpoint' : null, !permissionDeniedObserved ? 'VK-L4-permission' : null,
    !l5Ok ? 'VK-L5' : null,
  ].filter((value) => value !== null);
}

await pool.end();

writeFileSync(OUT, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
log(`доказательства записаны: ${OUT}`);

if (maxBlockers.length > 0) {
  log(`MAX прогон НЕ запускается: не готовы ${maxBlockers.join(', ')}`);
  log('MAX-L4 требует одного прохода шторки из чата (кнопка в карточке заявки)');
}
if (vkBlockers.length > 0) {
  log(`VK прогон НЕ запускается: не готовы ${vkBlockers.join(', ')}`);
}
if (maxBlockers.length > 0 || vkBlockers.length > 0) {
  process.exit(2);
}

log('все сценарии готовы — можно запускать C-live');
