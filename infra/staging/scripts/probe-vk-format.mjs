/**
 * P07 staging — проверка VK `format_data` (VK-L2) на живом API.
 *
 * Наш рендерер (`vk.format.ts:42`) отправляет `format_data` как **plain JSON**
 * (`JSON.stringify`), без base64. Эта проверка подтверждает, что VK такой формат
 * принимает, и заодно фиксирует `offset`/`length` в UTF-16 code units.
 *
 * Запуск: node infra/staging/scripts/probe-vk-format.mjs
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SECRETS = process.env['FIXLEVELUP_SECRETS_DIR'] ?? '/etc/fixlevelup/secrets';

function loadChannelSecrets(name) {
  for (const line of readFileSync(resolve(SECRETS, 'channels.env'), 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${name}=`)) { return JSON.parse(trimmed.slice(name.length + 1)); }
  }
  throw new Error(`missing ${name}`);
}

const vk = loadChannelSecrets('VK_LIVE');

async function send(params) {
  const body = new URLSearchParams({
    ...params,
    group_id: String(vk.groupId),
    v: '5.199',
    access_token: vk.accessToken,
  });
  const response = await fetch('https://api.vk.com/method/messages.send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  return response.json();
}

// `FixLevelUp\n` — 11 UTF-16 code units; bold покрывает только заголовок.
const text = 'FixLevelUp\nПроверка форматирования VK-L2';
const formatData = JSON.stringify({ version: 1, items: [{ type: 'bold', offset: 0, length: 11 }] });

const plain = await send({
  peer_id: '21822027',
  message: text,
  random_id: '99020',
  format_data: formatData,
});
process.stdout.write(`plain JSON: ${JSON.stringify(plain).slice(0, 160)}\n`);

const base64 = Buffer.from(formatData, 'utf8').toString('base64');
const encoded = await send({
  peer_id: '21822027',
  message: text,
  random_id: '99021',
  format_data: base64,
});
process.stdout.write(`base64: ${JSON.stringify(encoded).slice(0, 160)}\n`);
