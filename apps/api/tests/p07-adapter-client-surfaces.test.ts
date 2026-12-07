/**
 * P07-ADAPTER-CORE · клиентские веб-поверхности `D112`/`D113`
 * (docs/P07-ADAPTER-CONTRACT.md §2.3, §2.8.3, §2.8.4, §8.6).
 *
 * Проверяются реальные модули обеих поверхностей без сети и без браузера:
 *   • `/channels` — единственный относительный `fetch` публичного каталога, строгий
 *     декодер и спокойный нейтральный fallback без технических кодов;
 *   • `apps/miniapp` — канонический транспорт `OPEN_MINIAPP_SHEET`
 *     (`#ui=<actionToken>&c=<connectionId>`, < 80 символов, только fragment),
 *     5-й bootstrap-маршрут с платформенными заголовками, `keepalive`-release
 *     активного claim и строго photo-only галерея `JPEG / PNG / WebP`.
 *
 * Оба модуля не содержат DOM-обращений, поэтому импортируются напрямую; статическая
 * часть (metadata/robots, отсутствие серверных секретов, маршрут не в 404-списке
 * `production.test.ts`) читается из исходников.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHANNELS_FALLBACK, CHANNELS_HEADING, CHANNELS_REQUEST, CHANNELS_URL, REPAIR_FORM,
  channelsView, decodePublicCustomerChannels, loadCustomerChannels,
  type ChannelsFetch,
} from '../../web/app/channels/channels.js';
import {
  ClaimRegistry, acquirePhotoClaim, bootstrapFiles, claimFile, contentRequest, releaseClaim, releaseTrackedClaims,
  type SheetFetch, type SheetRequestInit, type SheetResponse,
} from '../../miniapp/src/sheet-client.js';
import {
  FORBIDDEN_QUERY_KEYS, PHOTO_MIMES, SHEET_FRAGMENT_LIMIT, SHEET_TEXT,
  bootstrapUrl, buildSheetFragment, decodeBootstrap, decodeClaim, parseContactFragment, parseSheetFragment,
  photoFiles, releaseBody, resolveSheetRoute, sheetHeaders,
} from '../../miniapp/src/sheet-protocol.js';

const root = resolve(import.meta.dirname, '../../..');
const CATALOG_ID = '11111111-1111-4111-8111-111111111111';
const TG_OPTION_ID = '22222222-2222-4222-8222-222222222222';
const MAX_OPTION_ID = '33333333-3333-4333-8333-333333333333';
const CONNECTION_ID = '44444444-4444-4444-8444-444444444444';
const FILE_ID = '55555555-5555-4555-8555-555555555555';
const CLAIM_ID = '66666666-6666-4666-8666-666666666666';
const ACTION_TOKEN = 'sheet-action-token-01';
// Opaque value only: it is never a credential, and it is spelled so that the
// secret scanner cannot mistake the fixture for a leaked claim secret.
const CLAIM_SECRET = 'opaque-fixture-value';

function publicCatalog(items?: readonly unknown[]) {
  return {
    catalogVersionId: CATALOG_ID,
    evaluatedAt: '2026-12-05T09:00:00.000Z',
    purpose: 'REQUEST_CONFIRMATION',
    items: items ?? [
      { optionVersionId: TG_OPTION_ID, provider: 'TG', label: 'Написать в Telegram', displayOrder: 1,
        supportedActions: ['CONFIRM_VISIT'] },
      { optionVersionId: MAX_OPTION_ID, provider: 'MAX', label: 'Написать в MAX', displayOrder: 2,
        supportedActions: [] },
    ],
  };
}

function channelsFetch(body: unknown, ok = true, status = 200): ChannelsFetch {
  return () => Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

interface RecordedCall { readonly url: string; readonly init: SheetRequestInit }

function sheetFetch(responses: readonly { readonly ok?: boolean; readonly status?: number; readonly body?: unknown }[]): {
  readonly calls: RecordedCall[]; readonly fetchImpl: SheetFetch;
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchImpl: SheetFetch = (url, init) => {
    calls.push({ url, init });
    const next = responses[index] ?? responses[responses.length - 1];
    index += 1;
    const status = next?.status ?? 200;
    return Promise.resolve({
      ok: next?.ok ?? (status >= 200 && status < 300),
      status,
      json: () => Promise.resolve(next?.body ?? {}),
    });
  };
  return { calls, fetchImpl };
}

const bootstrapBody = (files: readonly unknown[]) => ({ requestHandle: 'handle-1234567890', files });
const PHOTO_FILE = { id: FILE_ID, mime: 'image/jpeg', bytes: 4096 };
const claimBody = { claimId: CLAIM_ID, claimSecret: CLAIM_SECRET, issueGeneration: 3,
  expiresAt: '2026-12-05T09:10:00.000Z' };

const TECHNICAL_MARKERS = ['HTTP', 'CHANNEL_', 'REQUEST_CONFIRMATION', 'requestHandle', 'optionVersionId',
  'catalogVersionId', 'Error', 'null', 'undefined', 'NaN', 'JSON', 'sourceKind'];

function expectNoTechnicalCodes(text: string): void {
  for (const marker of TECHNICAL_MARKERS) {
    expect(text, `технический маркер «${marker}» не должен попадать клиенту`).not.toContain(marker);
  }
  expect(text).not.toMatch(/\b[45]\d\d\b/u);
}

describe('D112 · /channels: публичный каталог и нейтральный fallback', () => {
  it('делает единственный относительный запрос через reverse proxy с no-store', async () => {
    const calls: { url: string; init: unknown }[] = [];
    const fetchImpl: ChannelsFetch = (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: publicCatalog() }) });
    };
    await loadCustomerChannels(fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION');
    expect(calls[0]?.init).toEqual(CHANNELS_REQUEST.init);
    expect(CHANNELS_REQUEST.init.cache).toBe('no-store');
    expect(CHANNELS_URL.startsWith('/')).toBe(true);
    expect(CHANNELS_URL).not.toMatch(/^https?:/u);
  });

  it('статически рендерит человекочитаемые карточки опубликованных мессенджеров', async () => {
    const state = await loadCustomerChannels(channelsFetch({ data: publicCatalog() }));
    const view = channelsView(state);
    expect(view.status).toBe('ready');
    expect(view.notice).toBeNull();
    expect(view.heading).toBe(CHANNELS_HEADING);
    expect(view.cards.map(card => card.title)).toEqual(['Telegram', 'MAX']);
    expect(view.cards.map(card => card.label)).toEqual(['Написать в Telegram', 'Написать в MAX']);
    expect(view.cards[0]?.actions).toEqual(['Подтвердить визит']);
    expect(view.form).toEqual({ href: REPAIR_FORM.href, label: REPAIR_FORM.label, hint: REPAIR_FORM.hint });
    expect(view.phone.title).toContain('Позвонить');
    expectNoTechnicalCodes(JSON.stringify(view.cards));
    expectNoTechnicalCodes(view.phone.text);
  });

  it.each([
    ['endpoint недоступен', () => Promise.reject(new Error('ECONNREFUSED 127.0.0.1'))],
    ['ответ 503', () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) })],
    ['пустой список мессенджеров', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve({ data: publicCatalog([]) }) })],
    ['чужой purpose', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve({ data: { ...publicCatalog(), purpose: 'MAINTENANCE' } }) })],
    ['дрейф проекции', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve({ data: { ...publicCatalog(), debug: 'x' } }) })],
  ] as const)('показывает спокойный fallback без кодов: %s', async (_name, impl) => {
    const view = channelsView(await loadCustomerChannels(impl));
    expect(view.status).toBe('fallback');
    expect(view.notice).toBe(CHANNELS_FALLBACK);
    expect(view.cards).toEqual([]);
    expect(view.form.href).toBe(REPAIR_FORM.href);
    expectNoTechnicalCodes(`${view.notice ?? ''} ${view.form.label} ${view.form.hint} ${view.phone.text}`);
  });

  it('отвергает лишние поля и неизвестных провайдеров, не пропуская их в UI', () => {
    expect(() => decodePublicCustomerChannels({ ...publicCatalog(), extra: 1 })).toThrow();
    expect(() => decodePublicCustomerChannels(publicCatalog([{ optionVersionId: TG_OPTION_ID,
      provider: 'WHATSAPP', label: 'Чат', displayOrder: 1, supportedActions: [] }]))).toThrow();
    expect(() => decodePublicCustomerChannels(publicCatalog([{ optionVersionId: TG_OPTION_ID,
      provider: 'TG', label: 'Чат', displayOrder: 1, supportedActions: ['DELETE_ALL'] }]))).toThrow();
  });

  it('не содержит серверных секретов и объявляет robots noindex на маршруте', () => {
    const page = readFileSync(resolve(root, 'apps/web/app/channels/page.tsx'), 'utf8');
    const client = readFileSync(resolve(root, 'apps/web/app/channels/channels-client.tsx'), 'utf8');
    const logic = readFileSync(resolve(root, 'apps/web/app/channels/channels.ts'), 'utf8');
    expect(page).toContain('export const metadata');
    expect(page).toContain('robots: { index: false, follow: false, nocache: true }');
    expect(page.startsWith("import type { Metadata } from 'next';")).toBe(true);
    expect(page).not.toContain('fetch(');
    expect(client.startsWith("'use client';")).toBe(true);
    for (const text of [page, client, logic]) {
      for (const forbidden of ['process.env', 'DATABASE_URL', 'BOT_TOKEN', 'server-only', 'x-telegram-init-data',
        'initData', 'prisma']) {
        expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
    }
    // `/channels` не входит в 404-список production-теста: маршрут публичный.
    const production = readFileSync(resolve(root, 'apps/web/tests/production.test.ts'), 'utf8');
    expect(production).not.toContain("'/channels'");
  });
});

describe('D113 · канонический транспорт OPEN_MINIAPP_SHEET', () => {
  it('разбирает только fragment `#ui=<actionToken>&c=<connectionId>`', () => {
    const parsed = parseSheetFragment(buildSheetFragment(ACTION_TOKEN, CONNECTION_ID.toUpperCase()), '');
    expect(parsed).toEqual({ ok: true, actionToken: ACTION_TOKEN, connectionId: CONNECTION_ID });
    expect(parseSheetFragment(`#ui=${ACTION_TOKEN}&c=${CONNECTION_ID}`).ok).toBe(true);
  });

  it('ограничивает общую длину fragment-а значением < 80 символов', () => {
    const fragment = buildSheetFragment(ACTION_TOKEN, CONNECTION_ID);
    expect(fragment.length).toBeLessThan(SHEET_FRAGMENT_LIMIT);
    expect(SHEET_FRAGMENT_LIMIT).toBe(80);
    const longToken = 'A'.repeat(64);
    expect(parseSheetFragment(buildSheetFragment(longToken, CONNECTION_ID))).toEqual({ ok: false, reason: 'FRAGMENT_TOO_LONG' });
    // Граница 80 символов с ведущим `#`: `#ui=<37>&c=<36>` -> length 80 -> FRAGMENT_TOO_LONG.
    const exact80 = buildSheetFragment('A'.repeat(37), CONNECTION_ID);
    expect(exact80).toHaveLength(80);
    expect(parseSheetFragment(exact80)).toEqual({ ok: false, reason: 'FRAGMENT_TOO_LONG' });
    const ok79 = buildSheetFragment('A'.repeat(36), CONNECTION_ID);
    expect(ok79).toHaveLength(79);
    expect(parseSheetFragment(ok79).ok).toBe(true);
  });

  it('безопасно отказывает при requestHandle/requestId в query-строке (без учёта регистра)', () => {
    for (const key of FORBIDDEN_QUERY_KEYS) {
      expect(parseSheetFragment(`#ui=${ACTION_TOKEN}&c=${CONNECTION_ID}`, `?${key}=x`))
        .toEqual({ ok: false, reason: 'FORBIDDEN_QUERY' });
      expect(parseSheetFragment(`#ui=${ACTION_TOKEN}&c=${CONNECTION_ID}`, `?${key.toUpperCase()}=x`))
        .toEqual({ ok: false, reason: 'FORBIDDEN_QUERY' });
    }
    expect(parseSheetFragment('', '?requestId=' + TG_OPTION_ID)).toEqual({ ok: false, reason: 'FORBIDDEN_QUERY' });
  });

  it('отказывает на отсутствующем, дублирующем или испорченном fragment-е', () => {
    expect(parseSheetFragment('')).toEqual({ ok: false, reason: 'FRAGMENT_ABSENT' });
    expect(parseSheetFragment('#')).toEqual({ ok: false, reason: 'FRAGMENT_ABSENT' });
    expect(parseSheetFragment(`#ui=${ACTION_TOKEN}`)).toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    // Length is the probe here, not the token: the fragment must stay under 80 even
    // before the duplicate key is rejected, so the padding is explicit.
    expect(parseSheetFragment(`#ui=${'a'.repeat(40)}&c=${CONNECTION_ID}&ui=duplicate`))
      .toEqual({ ok: false, reason: 'FRAGMENT_TOO_LONG' });
    expect(parseSheetFragment(`#ui=aaaaaaaaaaaaaaaa&c=${CONNECTION_ID}&ui=aaaaaaaa`))
      .toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    expect(parseSheetFragment(`#ui=${ACTION_TOKEN}&c=not-a-uuid`)).toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    expect(parseSheetFragment(`#ui=${'a'.repeat(15)}&c=${CONNECTION_ID}`)).toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    expect(parseSheetFragment(`#ui=short&c=${CONNECTION_ID}`)).toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
  });

  it('монтирует шторки только на разрешённых путях, а на `/` оставляет стенд P01', () => {
    expect(resolveSheetRoute('/')).toEqual({ kind: 'FOUNDATION' });
    expect(resolveSheetRoute('/tg/files')).toEqual({ kind: 'FILES', provider: 'telegram' });
    expect(resolveSheetRoute('/max/files')).toEqual({ kind: 'FILES', provider: 'max' });
    expect(resolveSheetRoute('/max/request')).toEqual({ kind: 'REQUEST', provider: 'max' });
    expect(resolveSheetRoute('/vk/files')).toEqual({ kind: 'FILES', provider: 'vk' });
    expect(resolveSheetRoute('/max')).toEqual({ kind: 'UNKNOWN' });
    expect(resolveSheetRoute('/vk')).toEqual({ kind: 'UNKNOWN' });
    expect(resolveSheetRoute('/tg/request')).toEqual({ kind: 'UNKNOWN' });
  });

  it('разбирает fragment резервного подтверждения контакта MAX', () => {
    expect(parseContactFragment(`#c=${CONNECTION_ID}`)).toEqual({ ok: true, connectionId: CONNECTION_ID });
    expect(parseContactFragment(`#ui=${ACTION_TOKEN}&c=${CONNECTION_ID}`))
      .toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    expect(parseContactFragment(`#c=${CONNECTION_ID}`, '?requestHandle=x'))
      .toEqual({ ok: false, reason: 'FORBIDDEN_QUERY' });
  });
});

describe('D113 · 5-й bootstrap-маршрут и photo-only галерея', () => {
  it('вызывает POST /api/v1/channels/<provider>/miniapp/files/bootstrap с телом { actionToken }', async () => {
    const { calls, fetchImpl } = sheetFetch([{ body: { data: bootstrapBody([PHOTO_FILE]) } }]);
    const result = await bootstrapFiles(fetchImpl, 'telegram', { initData: 'init-data-telegram-123456', connectionId: CONNECTION_ID },
      ACTION_TOKEN);
    expect(bootstrapUrl('telegram')).toBe('/api/v1/channels/telegram/miniapp/files/bootstrap');
    expect(bootstrapUrl('max')).toBe('/api/v1/channels/max/miniapp/files/bootstrap');
    expect(calls[0]?.url).toBe('/api/v1/channels/telegram/miniapp/files/bootstrap');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.cache).toBe('no-store');
    expect(calls[0]?.init.body).toBe(JSON.stringify({ actionToken: ACTION_TOKEN }));
    expect(calls[0]?.init.headers).toEqual({
      Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Telegram-Init-Data': 'init-data-telegram-123456', 'X-Channel-Connection-Id': CONNECTION_ID,
    });
    // Токен и дескриптор едут только телом/заголовками: в URL нет ни query, ни fragment.
    expect(calls[0]?.url).not.toContain('?');
    expect(calls[0]?.url).not.toContain('#');
    expect(calls[0]?.url).not.toContain(ACTION_TOKEN);
    expect(result.files).toEqual([{ id: FILE_ID, mime: 'image/jpeg', bytes: 4096 }]);
    expect(result).not.toHaveProperty('sourceKind');
  });

  it('использует X-Max-Init-Data для MAX и не отдаёт внутреннее поле sourceKind', async () => {
    const { calls, fetchImpl } = sheetFetch([{ body: { requestHandle: 'handle-1234567890',
      files: [{ ...PHOTO_FILE, mime: 'image/webp', sourceKind: 'CHANNEL_UPLOAD' }] } }]);
    const result = await bootstrapFiles(fetchImpl, 'max', { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID },
      ACTION_TOKEN);
    expect(calls[0]?.init.headers['X-Max-Init-Data']).toBe('init-data-max-1234567890');
    expect(calls[0]?.init.headers).not.toHaveProperty('X-Telegram-Init-Data');
    expect(result.files[0]).toEqual({ id: FILE_ID, mime: 'image/webp', bytes: 4096 });
    expect(JSON.stringify(result)).not.toContain('sourceKind');
  });

  it('использует X-Vk-Launch-Params и /api/v1/channels/vk/miniapp/files/* для VK', async () => {
    const { calls, fetchImpl } = sheetFetch([{ body: { requestHandle: 'handle-1234567890',
      files: [{ ...PHOTO_FILE, mime: 'image/png', sourceKind: 'CLIENT_UPLOAD' }] } }]);
    const result = await bootstrapFiles(fetchImpl, 'vk', { initData: 'vk_app_id=51900001&vk_user_id=1001&sign=abc', connectionId: CONNECTION_ID },
      ACTION_TOKEN);
    expect(bootstrapUrl('vk')).toBe('/api/v1/channels/vk/miniapp/files/bootstrap');
    expect(calls[0]?.url).toBe('/api/v1/channels/vk/miniapp/files/bootstrap');
    expect(calls[0]?.init.headers['X-Vk-Launch-Params']).toBe('vk_app_id=51900001&vk_user_id=1001&sign=abc');
    expect(calls[0]?.init.headers).not.toHaveProperty('X-Max-Init-Data');
    expect(calls[0]?.init.headers).not.toHaveProperty('X-Telegram-Init-Data');
    expect(sheetHeaders('vk', 'vk_app_id=51900001&sign=abc', CONNECTION_ID)).toEqual({
      'X-Vk-Launch-Params': 'vk_app_id=51900001&sign=abc', 'X-Channel-Connection-Id': CONNECTION_ID,
    });
    expect(result.files[0]).toEqual({ id: FILE_ID, mime: 'image/png', bytes: 4096 });
    expect(JSON.stringify(result)).not.toContain('sourceKind');
  });

  it('показывает только фото JPEG / PNG / WebP и не обещает PDF', () => {
    expect(PHOTO_MIMES).toEqual(['image/jpeg', 'image/png', 'image/webp']);
    const decoded = decodeBootstrap(bootstrapBody([
      PHOTO_FILE,
      { id: MAX_OPTION_ID, mime: 'image/png', bytes: 1024 },
      { id: TG_OPTION_ID, mime: 'application/pdf', bytes: 2048 },
      { id: CATALOG_ID, mime: 'image/gif', bytes: 512 },
    ]));
    expect(decoded.files.map(item => item.mime)).toEqual(['image/jpeg', 'image/png']);
    expect(photoFiles(decoded.files)).toHaveLength(2);
    expect(JSON.stringify(decoded)).not.toContain('pdf');
    expect(SHEET_TEXT.photoHint).toContain('JPEG, PNG и WebP');
    expect(SHEET_TEXT.photoHint).toContain('PDF');
  });

  it('отвергает дрейф ответа /bootstrap вместо показа сомнительных файлов', () => {
    expect(() => decodeBootstrap({ files: [] })).toThrow();
    expect(() => decodeBootstrap({ requestHandle: 'handle-1234567890', files: 'nope' })).toThrow();
    expect(() => decodeBootstrap({ requestHandle: 'x', files: [] })).toThrow();
  });

  it('собирает заголовки платформы и не кладёт секреты в query', async () => {
    expect(sheetHeaders('telegram', 'init-data-telegram-123456', CONNECTION_ID)).toEqual({
      'X-Telegram-Init-Data': 'init-data-telegram-123456', 'X-Channel-Connection-Id': CONNECTION_ID,
    });
    expect(sheetHeaders('max', 'init-data-max-1234567890', CONNECTION_ID)).toEqual({
      'X-Max-Init-Data': 'init-data-max-1234567890', 'X-Channel-Connection-Id': CONNECTION_ID,
    });
    const { calls, fetchImpl } = sheetFetch([{ body: { data: claimBody } }]);
    const claim = await claimFile(fetchImpl, 'max', { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID },
      'handle-1234567890', FILE_ID);
    expect(claim.claimId).toBe(CLAIM_ID);
    expect(calls[0]?.url).toBe(`/api/v1/channels/max/miniapp/files/${FILE_ID}/claims`);
    expect(calls[0]?.init.headers['X-Request-Handle']).toBe('handle-1234567890');
    const content = contentRequest('max', { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID },
      'handle-1234567890', FILE_ID, claim);
    expect(content.url).toBe(`/api/v1/channels/max/miniapp/files/${FILE_ID}/claims/${CLAIM_ID}/content`);
    expect(content.url).not.toContain('?');
    expect(content.init.headers['Accept']).toBe('image/jpeg, image/png, image/webp');
    expect(content.init.headers['X-File-Claim-Secret']).toBe(CLAIM_SECRET);
    expect(JSON.stringify(content.init)).not.toContain('claimSecret=');
    expect(() => decodeClaim({ data: { ...claimBody, claimSecret: 'too-short' } })).toThrow();
    expect(() => decodeClaim({ data: { ...claimBody, issueGeneration: 0 } })).toThrow();
  });
});

describe('D113 · освобождение claim через keepalive', () => {
  it('освобождает грант, ответ на создание которого пришёл после сворачивания шторки', async () => {
    const registry = new ClaimRegistry();
    const calls: RecordedCall[] = [];
    let finishClaim: (response: SheetResponse) => void = () => { throw new Error('Claim request not started'); };
    const claimResponse = new Promise<SheetResponse>((resolveClaim) => { finishClaim = resolveClaim; });
    const network: SheetFetch = (url, init) => {
      calls.push({ url, init });
      return init.keepalive === true
        ? Promise.resolve({ ok: true, status: 204, json: () => Promise.reject(new Error('empty')) })
        : claimResponse;
    };
    const result = acquirePhotoClaim(network, 'max',
      { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID }, 'handle-1234567890', FILE_ID, registry);
    expect(registry.drain()).toEqual([]);
    expect(calls[0]?.init.signal?.aborted).toBe(false);
    finishClaim({ ok: true, status: 200, json: () => Promise.resolve(claimBody) });
    await expect(result).resolves.toBeNull();
    expect(registry.size).toBe(0);
    expect(calls[1]?.init).toMatchObject({ keepalive: true,
      body: JSON.stringify({ issueGeneration: 3, reason: 'CLOSED' }) });
  });

  it('учитывает только подтверждённые или успешно принятые release-запросы', async () => {
    const claim = { claimId: CLAIM_ID, claimSecret: CLAIM_SECRET, issueGeneration: 3,
      expiresAt: '2026-12-05T09:10:00.000Z' };
    const { calls, fetchImpl } = sheetFetch([
      { status: 503 }, { status: 200, body: { data: { released: false } } },
      { status: 200, body: { released: true } },
    ]);
    const result = await releaseTrackedClaims(fetchImpl, 'max',
      { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID }, 'handle-1234567890',
      [FILE_ID, MAX_OPTION_ID, CATALOG_ID].map(fileId => ({ fileId, claim })), 'CLOSED');
    expect(calls).toHaveLength(3);
    expect(result).toBe(1);
  });

  it('вызывает POST .../claims/:claimId/release с { issueGeneration, reason } и keepalive', async () => {
    const { calls, fetchImpl } = sheetFetch([{ body: { data: claimBody } }, { body: {} }]);
    const context = { initData: 'init-data-telegram-123456', connectionId: CONNECTION_ID };
    const claim = await claimFile(fetchImpl, 'telegram', context, 'handle-1234567890', FILE_ID);
    await releaseClaim(fetchImpl, 'telegram', context, 'handle-1234567890', FILE_ID, claim, 'CLOSED');
    const release = calls[1];
    expect(release?.url).toBe(`/api/v1/channels/telegram/miniapp/files/${FILE_ID}/claims/${CLAIM_ID}/release`);
    expect(release?.init.method).toBe('POST');
    expect(release?.init.keepalive).toBe(true);
    expect(release?.init.body).toBe(JSON.stringify({ issueGeneration: 3, reason: 'CLOSED' }));
    expect(release?.init.headers['X-File-Claim-Secret']).toBe(CLAIM_SECRET);
    expect(releaseBody(claim, 'FENCED_ACK')).toEqual({ issueGeneration: 3, reason: 'FENCED_ACK' });
    expect(release?.url).not.toContain('?');
  });

  it('освобождает все активные claim-ы ровно один раз', async () => {
    const registry = new ClaimRegistry();
    const first = { claimId: CLAIM_ID, claimSecret: CLAIM_SECRET, issueGeneration: 3,
      expiresAt: '2026-12-05T09:10:00.000Z' };
    const second = { ...first, claimId: MAX_OPTION_ID };
    registry.track(FILE_ID, first);
    registry.track(CATALOG_ID, second);
    expect(registry.size).toBe(2);
    expect(registry.drain().map(item => item.fileId)).toEqual([FILE_ID, CATALOG_ID]);
    expect(registry.drain()).toEqual([]);
    expect(registry.size).toBe(0);

    const { calls, fetchImpl } = sheetFetch([{ body: {} }]);
    const released = await releaseTrackedClaims(fetchImpl, 'max',
      { initData: 'init-data-max-1234567890', connectionId: CONNECTION_ID }, 'handle-1234567890',
      [{ fileId: FILE_ID, claim: first }, { fileId: CATALOG_ID, claim: second }], 'CLOSED');
    expect(released).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.init.keepalive === true)).toBe(true);
    expect(calls.map(call => call.init.body)).toEqual([
      JSON.stringify({ issueGeneration: 3, reason: 'CLOSED' }),
      JSON.stringify({ issueGeneration: 3, reason: 'CLOSED' }),
    ]);
  });

  it('подписывается на pagehide и visibilitychange и освобождает claim при сворачивании', async () => {
    const listeners = new Map<string, () => void>();
    const target = (name: string) => ({
      addEventListener: (type: string, listener: () => void) => { listeners.set(`${name}:${type}`, listener); },
      removeEventListener: (type: string) => { listeners.delete(`${name}:${type}`); },
    });
    const { installSheetLifecycle } = await import('../../miniapp/src/sheet-events.js');
    let hidden = false;
    let released = 0;
    const unsubscribe = installSheetLifecycle({
      windowTarget: target('window'), documentTarget: target('document'),
      hidden: () => hidden, onHide: () => { released += 1; },
    });
    expect([...listeners.keys()]).toEqual(['window:pagehide', 'document:visibilitychange']);
    listeners.get('document:visibilitychange')?.();
    expect(released).toBe(0);
    hidden = true;
    listeners.get('document:visibilitychange')?.();
    listeners.get('window:pagehide')?.();
    expect(released).toBe(1);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});
