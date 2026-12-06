/**
 * P07-ADAPTER-CORE · посадочная страница выбора канала `/channels` (D112,
 * docs/P07-ADAPTER-CONTRACT.md §2.8.3).
 *
 * Рендер — `react-dom/server` `renderToStaticMarkup` в штатном `environment: 'node'`
 * (как `p07-store-crm-ui.test.tsx`): без jsdom и без @testing-library/react.
 * Сеть не используется: клиентский `fetch` инжектируется, а SSR-рендер получает
 * готовое состояние, поэтому `useEffect` в тестах не выполняется.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChannelsPage } from '../app/channels/channels-client';
import {
  CHANNELS_FALLBACK, CHANNELS_HEADING, CHANNELS_LOADING, CHANNELS_REQUEST, CHANNELS_URL,
  PHONE_ORIENTATION, REPAIR_FORM, browserChannelsFetch, channelsView, decodePublicCustomerChannels,
  loadCustomerChannels, type ChannelsFetch, type ChannelsState,
} from '../app/channels/channels';

const appRoot = resolve(import.meta.dirname, '..');
const CATALOG_ID = '11111111-1111-4111-8111-111111111111';
const TG_OPTION_ID = '22222222-2222-4222-8222-222222222222';
const MAX_OPTION_ID = '33333333-3333-4333-8333-333333333333';

function catalog(overrides: Record<string, unknown> = {}) {
  return {
    catalogVersionId: CATALOG_ID,
    evaluatedAt: '2026-12-05T09:00:00.000Z',
    purpose: 'REQUEST_CONFIRMATION',
    items: [
      { optionVersionId: TG_OPTION_ID, provider: 'TG', label: 'Написать в Telegram', displayOrder: 1,
        supportedActions: ['CONFIRM_VISIT', 'CANCEL_VISIT'] },
      { optionVersionId: MAX_OPTION_ID, provider: 'MAX', label: 'Написать в MAX', displayOrder: 2,
        supportedActions: [] },
    ],
    ...overrides,
  };
}

const ready = (): ChannelsState => ({ kind: 'READY', cards: decodePublicCustomerChannels(catalog()) });
const renderPage = (state: ChannelsState, load?: () => Promise<ChannelsState>, repairFormHref?: string) =>
  renderToStaticMarkup(createElement(ChannelsPage, { initialState: state, ...(load === undefined ? {} : { load }),
    ...(repairFormHref === undefined ? {} : { repairFormHref }) }));

function fetchReturning(body: unknown, ok = true, status = 200): ChannelsFetch {
  return () => Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

/** Видимый текст страницы: разметка тегов вырезана, сущности не учитываются. */
function visibleText(markup: string): string {
  return markup.replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim();
}

const TECHNICAL_MARKERS = [
  'HTTP', 'CHANNEL_', 'REQUEST_CONFIRMATION', 'optionVersionId', 'catalogVersionId', 'supportedActions',
  'fallback', 'Error', 'error', 'null', 'undefined', 'NaN', '500', '404', '503', 'JSON',
];

function expectNoTechnicalCodes(markup: string): void {
  const text = visibleText(markup);
  for (const marker of TECHNICAL_MARKERS) {
    expect(text, `технический маркер «${marker}» не должен попадать на страницу`).not.toContain(marker);
  }
  expect(text).not.toMatch(/\b[45]\d\d\b/u);
}

describe('D112 · страница /channels: единственный запрос каталога', () => {
  it('запрашивает относительный публичный каталог через reverse proxy с no-store', () => {
    expect(CHANNELS_URL).toBe('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION');
    expect(CHANNELS_REQUEST.url).toBe(CHANNELS_URL);
    expect(CHANNELS_REQUEST.init).toEqual({ cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      headers: { Accept: 'application/json' } });
    expect(CHANNELS_URL.startsWith('/')).toBe(true);
    expect(CHANNELS_URL).not.toMatch(/^https?:/u);
  });

  it('превращает успешный ответ в человекочитаемые карточки мессенджеров', async () => {
    const state = await loadCustomerChannels(fetchReturning({ data: catalog() }));
    expect(state.kind).toBe('READY');
    if (state.kind !== 'READY') { throw new Error('READY expected'); }
    expect(state.cards.map(card => card.title)).toEqual(['Telegram', 'MAX']);
    expect(state.cards[0]?.actions).toEqual(['Подтвердить визит', 'Отменить визит']);
    expect(state.cards[1]?.actions).toEqual([]);
  });

  it('привязывает receiver globalThis к браузерному fetch без Illegal invocation', async () => {
    function strictFetch(this: unknown): Promise<Response> {
      if (this !== globalThis) { throw new TypeError('Illegal invocation'); }
      return Promise.resolve(Response.json({ data: catalog() }));
    }
    const state = await loadCustomerChannels(browserChannelsFetch(strictFetch));
    expect(state.kind).toBe('READY');
  });

  it.each([
    ['недоступный endpoint', () => Promise.reject(new Error('network down'))],
    ['не-2xx ответ', () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) })],
    ['пустой список', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve({ data: catalog({ items: [] }) }) })],
    ['дрейф проекции', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve({ data: catalog({ extra: true }) }) })],
    ['не-JSON тело', () => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.reject(new Error('invalid json')) })],
  ] as const)('даёт нейтральный fallback при отказе: %s', async (_name, impl) => {
    const state = await loadCustomerChannels(impl);
    expect(state).toEqual({ kind: 'FALLBACK' });
  });
});

describe('D112 · страница /channels: строгий декодер публичного каталога', () => {
  it('принимает точную проекцию и не отдаёт служебные поля наружу', () => {
    const cards = decodePublicCustomerChannels(catalog());
    expect(cards).toHaveLength(2);
    expect(cards[0]).not.toHaveProperty('optionVersionId');
    expect(cards[0]).not.toHaveProperty('displayOrder');
    expect(JSON.stringify(cards)).not.toContain(CATALOG_ID);
  });

  it.each([
    ['чужой purpose', () => catalog({ purpose: 'MAINTENANCE' })],
    ['неизвестный провайдер', () => catalog({ items: [{ optionVersionId: TG_OPTION_ID, provider: 'WHATSAPP',
      label: 'Написать', displayOrder: 1, supportedActions: [] }] })],
    ['неизвестное действие', () => catalog({ items: [{ optionVersionId: TG_OPTION_ID, provider: 'TG',
      label: 'Написать', displayOrder: 1, supportedActions: ['DELETE_ALL'] }] })],
    ['не-UUID опции', () => catalog({ items: [{ optionVersionId: 'not-a-uuid', provider: 'TG',
      label: 'Написать', displayOrder: 1, supportedActions: [] }] })],
    ['пустая подпись', () => catalog({ items: [{ optionVersionId: TG_OPTION_ID, provider: 'TG',
      label: '   ', displayOrder: 1, supportedActions: [] }] })],
    ['дубль опции', () => catalog({ items: [
      { optionVersionId: TG_OPTION_ID, provider: 'TG', label: 'Первая', displayOrder: 1, supportedActions: [] },
      { optionVersionId: TG_OPTION_ID, provider: 'TG', label: 'Вторая', displayOrder: 2, supportedActions: [] },
    ] })],
    ['неверная дата', () => catalog({ evaluatedAt: 'вчера' })],
    ['нецелый displayOrder', () => catalog({ items: [{ optionVersionId: TG_OPTION_ID, provider: 'TG',
      label: 'Написать', displayOrder: '1', supportedActions: [] }] })],
    ['лишний ключ', () => catalog({ secret: 'canary' })],
  ] as const)('отвергает %s', (_name, payload) => {
    expect(() => decodePublicCustomerChannels(payload())).toThrow();
  });

  it('отвергает управляющие символы в подписи', () => {
    const withControl = catalog({ items: [{ optionVersionId: TG_OPTION_ID, provider: 'TG',
      label: `Написать${String.fromCodePoint(0x7)}`, displayOrder: 1, supportedActions: [] }] });
    expect(() => decodePublicCustomerChannels(withControl)).toThrow();
  });
});

describe('D112 · страница /channels: SSR-рендер', () => {
  it('рендерит карточки, переход к веб-форме и ориентир телефона', () => {
    const markup = renderPage(ready(), undefined, '/repair');
    expect(markup).toContain(CHANNELS_HEADING);
    expect(markup).toContain('Telegram');
    expect(markup).toContain('Написать в Telegram');
    expect(markup).toContain('Написать в MAX');
    expect(markup).toContain('В чате: Подтвердить визит · Отменить визит');
    expect(markup).toContain('href="/repair"');
    expect(markup).toContain(REPAIR_FORM.label);
    expect(markup).toContain(PHONE_ORIENTATION.title);
    expect(markup).toContain(PHONE_ORIENTATION.text);
    expect(markup.match(/data-testid="channels-card"/gu)).toHaveLength(2);
    expect(markup).not.toContain('channels-notice');
    expectNoTechnicalCodes(markup);
  });

  it('показывает спокойный fallback без карточек и без технических кодов', () => {
    const markup = renderPage({ kind: 'FALLBACK' });
    expect(markup).toContain(CHANNELS_FALLBACK);
    expect(markup).toContain('channels-notice');
    expect(markup).not.toContain('data-testid="channels-card"');
    expect(markup).not.toContain('Мессенджеры');
    expect(markup).not.toContain('href="/"');
    expect(markup).toContain('Веб-форма пока недоступна');
    expect(renderPage({ kind: 'FALLBACK' }, undefined, '/repair')).toContain('href="/repair"');
    expect(markup).toContain(PHONE_ORIENTATION.title);
    expectNoTechnicalCodes(markup);
  });

  it('показывает нейтральную загрузку, пока каталог не ответил', () => {
    const markup = renderPage({ kind: 'LOADING' });
    expect(markup).toContain(CHANNELS_LOADING);
    expect(markup).not.toContain('data-testid="channels-card"');
    expectNoTechnicalCodes(markup);
  });

  it('не обращается к сети при статическом рендере и не запускает загрузчик', () => {
    const load = vi.fn<() => Promise<ChannelsState>>();
    const markup = renderPage(ready(), load);
    expect(load).not.toHaveBeenCalled();
    expect(markup).toContain('Telegram');
  });

  it('строит представление страницы из одного источника текстов', () => {
    const view = channelsView({ kind: 'FALLBACK' });
    expect(view).toMatchObject({ heading: CHANNELS_HEADING, status: 'fallback', notice: CHANNELS_FALLBACK,
      cards: [] });
    expect(channelsView(ready())).toMatchObject({ status: 'ready', notice: null });
    expect(channelsView({ kind: 'LOADING' })).toMatchObject({ status: 'loading', notice: CHANNELS_LOADING });
  });
});

describe('D112 · статический контракт маршрута /channels', () => {
  const page = readFileSync(resolve(appRoot, 'app/channels/page.tsx'), 'utf8');
  const client = readFileSync(resolve(appRoot, 'app/channels/channels-client.tsx'), 'utf8');

  it('объявляет metadata с robots noindex и не содержит серверных секретов', () => {
    expect(page).toContain("robots: { index: false, follow: false, nocache: true }");
    expect(page).toContain('export const metadata');
    for (const forbidden of ['process.env', 'DATABASE_URL', 'BOT_TOKEN', 'use server', 'server-only',
      'authorization', 'cookie', 'x-telegram-init-data']) {
      expect(page.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
    expect(page).not.toMatch(/https?:\/\//u);
  });

  it('держит клиентскую логику в отдельном модуле с директивой use client', () => {
    expect(client.startsWith("'use client';")).toBe(true);
    expect(client).toContain("from './channels'");
    expect(client).not.toContain('process.env');
    expect(page).toContain("from './channels-client'");
    // Единственный сетевой вызов страницы — относительный публичный каталог.
    expect(page).not.toContain('fetch(');
  });
});
