/**
 * P07-ADAPTER-CORE · посадочная страница выбора канала `/channels` (D112,
 * docs/P07-ADAPTER-CONTRACT.md §2.8.3).
 *
 * Здесь живёт вся клиентская логика страницы: строгий декодер публичного каталога
 * `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`, единственный
 * относительный запрос через reverse proxy и спокойный нейтральный fallback без
 * технических кодов ошибок. Модуль намеренно не содержит React, DOM и серверных
 * импортов: его используют и клиентский компонент, и SSR/статический рендер в тестах.
 */

export const CHANNELS_PURPOSE = 'REQUEST_CONFIRMATION' as const;

/** Единственный URL запроса: относительный путь через reverse proxy, без хоста. */
export const CHANNELS_URL = `/api/v1/public/customer-channels?purpose=${CHANNELS_PURPOSE}`;

export interface ChannelsRequestInit {
  readonly cache: 'no-store';
  readonly credentials: 'same-origin';
  readonly redirect: 'error';
  readonly headers: { readonly Accept: string };
  readonly signal?: AbortSignal;
}

export interface ChannelsRequest {
  readonly url: string;
  readonly init: ChannelsRequestInit;
}

export const CHANNELS_REQUEST: ChannelsRequest = {
  url: CHANNELS_URL,
  init: {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { Accept: 'application/json' },
  },
};

export interface ChannelsResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type ChannelsFetch = (url: string, init: ChannelsRequestInit) => Promise<ChannelsResponse>;

const PROVIDERS = ['TG', 'VK', 'MAX'] as const;
export type ChannelProvider = (typeof PROVIDERS)[number];

const SUPPORTED_ACTIONS = ['CONFIRM_VISIT', 'REQUEST_RESCHEDULE', 'CANCEL_VISIT'] as const;
type ChannelAction = (typeof SUPPORTED_ACTIONS)[number];

const ACTION_LABELS: Readonly<Record<ChannelAction, string>> = {
  CONFIRM_VISIT: 'Подтвердить визит',
  REQUEST_RESCHEDULE: 'Попросить перенос',
  CANCEL_VISIT: 'Отменить визит',
};

/** Человекочитаемые названия опубликованных мессенджеров, без внутренних кодов. */
const PROVIDER_PRESENTATION: Readonly<Record<ChannelProvider, { readonly title: string; readonly hint: string }>> = {
  TG: {
    title: 'Telegram',
    hint: 'Продолжим в чате Telegram.',
  },
  MAX: {
    title: 'MAX',
    hint: 'Продолжим в чате MAX.',
  },
  VK: {
    title: 'ВКонтакте',
    hint: 'Продолжим в переписке сообщества ВКонтакте.',
  },
};

export const CHANNELS_HEADING = 'Выберите удобный способ связи';
export const CHANNELS_INTRO = 'Здесь собраны доступные способы связи по заявке.';

/** Спокойный нейтральный fallback: без кодов, статусов и технических подробностей. */
export const CHANNELS_FALLBACK =
  'Сейчас мессенджеры для подтверждения заявок недоступны.';

export const CHANNELS_LOADING = 'Проверяем доступные способы связи…';

/** Публичную форму сайта подключает P08. */
export const REPAIR_FORM = {
  href: null,
  label: 'Оформить заявку на сайте',
  hint: 'Веб-форма пока недоступна.',
} as const;

/** Ориентир для клиентов, у которых уже есть номер диспетчерской. */
export const PHONE_ORIENTATION = {
  title: 'Позвонить в диспетчерскую',
  text: 'Если у вас есть номер диспетчерской, позвоните, чтобы согласовать визит.',
} as const;

export interface ChannelCard {
  readonly id: string;
  readonly provider: ChannelProvider;
  readonly title: string;
  readonly label: string;
  readonly hint: string;
  readonly actions: readonly string[];
}

export type ChannelsState =
  | { readonly kind: 'LOADING' }
  | { readonly kind: 'READY'; readonly cards: readonly ChannelCard[] }
  | { readonly kind: 'FALLBACK' };

/** Полное, готовое к рендеру представление страницы: единственный источник текстов. */
export interface ChannelsView {
  readonly heading: string;
  readonly intro: string;
  readonly status: 'loading' | 'ready' | 'fallback';
  readonly notice: string | null;
  readonly cards: readonly ChannelCard[];
  readonly form: { readonly href: string | null; readonly label: string; readonly hint: string };
  readonly phone: { readonly title: string; readonly text: string };
}

export class ChannelsDecodeError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'ChannelsDecodeError';
  }
}

type Json = Readonly<Record<string, unknown>>;

function record(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChannelsDecodeError('object expected');
  }
  return value as Json;
}

function exactKeys(value: Json, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw new ChannelsDecodeError('unexpected projection');
  }
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) { return true; }
  }
  return false;
}

function text(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') { throw new ChannelsDecodeError('text expected'); }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength || hasControlCharacter(trimmed)) {
    throw new ChannelsDecodeError('invalid text');
  }
  return trimmed;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function uuid(value: unknown): string {
  const candidate = text(value, 36).toLowerCase();
  if (!UUID.test(candidate)) { throw new ChannelsDecodeError('uuid expected'); }
  return candidate;
}

function provider(value: unknown): ChannelProvider {
  const candidate = PROVIDERS.find(item => item === value);
  if (candidate === undefined) { throw new ChannelsDecodeError('provider expected'); }
  return candidate;
}

function actions(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > SUPPORTED_ACTIONS.length) {
    throw new ChannelsDecodeError('actions expected');
  }
  const decoded = value.map(item => {
    const candidate = SUPPORTED_ACTIONS.find(code => code === item);
    if (candidate === undefined) { throw new ChannelsDecodeError('action expected'); }
    return ACTION_LABELS[candidate];
  });
  if (new Set(decoded).size !== decoded.length) { throw new ChannelsDecodeError('duplicate action'); }
  return decoded;
}

function card(value: unknown): ChannelCard {
  const item = record(value);
  exactKeys(item, ['optionVersionId', 'provider', 'label', 'displayOrder', 'supportedActions']);
  const displayOrder = item['displayOrder'];
  if (typeof displayOrder !== 'number' || !Number.isSafeInteger(displayOrder)) {
    throw new ChannelsDecodeError('displayOrder expected');
  }
  const kind = provider(item['provider']);
  const presentation = PROVIDER_PRESENTATION[kind];
  return {
    id: uuid(item['optionVersionId']),
    provider: kind,
    title: presentation.title,
    label: text(item['label'], 120),
    hint: presentation.hint,
    actions: actions(item['supportedActions']),
  };
}

/** Строгий декодер `PublicCustomerChannelsDTO` (`channels/admin/types.ts`). */
export function decodePublicCustomerChannels(value: unknown): readonly ChannelCard[] {
  const dto = record(value);
  exactKeys(dto, ['catalogVersionId', 'evaluatedAt', 'purpose', 'items']);
  if (dto['purpose'] !== CHANNELS_PURPOSE) { throw new ChannelsDecodeError('purpose mismatch'); }
  uuid(dto['catalogVersionId']);
  const evaluatedAt = text(dto['evaluatedAt'], 40);
  if (Number.isNaN(Date.parse(evaluatedAt))) { throw new ChannelsDecodeError('timestamp expected'); }
  const items = dto['items'];
  if (!Array.isArray(items) || items.length > 16) { throw new ChannelsDecodeError('items expected'); }
  const decoded = items.map(item => card(item));
  if (new Set(decoded.map(item => item.id)).size !== decoded.length) {
    throw new ChannelsDecodeError('duplicate option');
  }
  return decoded;
}

/**
 * Единственная точка сетевого обращения страницы. Любой отказ — недоступный
 * endpoint, не-2xx ответ, дрейф проекции, пустой список — превращается в один и
 * тот же нейтральный fallback: технические коды на страницу не попадают.
 */
export async function loadCustomerChannels(fetchImpl: ChannelsFetch, signal?: AbortSignal): Promise<ChannelsState> {
  try {
    const init: ChannelsRequestInit = signal === undefined ? CHANNELS_REQUEST.init : { ...CHANNELS_REQUEST.init, signal };
    const response = await fetchImpl(CHANNELS_REQUEST.url, init);
    if (!response.ok) { return { kind: 'FALLBACK' }; }
    const envelope = record(await response.json());
    const cards = decodePublicCustomerChannels(envelope['data']);
    return cards.length === 0 ? { kind: 'FALLBACK' } : { kind: 'READY', cards };
  } catch {
    return { kind: 'FALLBACK' };
  }
}

/** Чистое представление состояния страницы: рендерится и в React, и в статических тестах. */
export function channelsView(state: ChannelsState, repairFormHref?: string): ChannelsView {
  const base = {
    heading: CHANNELS_HEADING,
    intro: CHANNELS_INTRO,
    form: repairFormHref === undefined ? REPAIR_FORM : {
      href: repairFormHref, label: REPAIR_FORM.label, hint: 'Опишите поломку и оставьте номер для согласования визита.',
    },
    phone: { title: PHONE_ORIENTATION.title, text: PHONE_ORIENTATION.text },
  } as const;
  switch (state.kind) {
    case 'LOADING': return { ...base, status: 'loading', notice: CHANNELS_LOADING, cards: [] };
    case 'READY': return { ...base, status: 'ready', notice: null, cards: state.cards };
    case 'FALLBACK': return { ...base, status: 'fallback', notice: CHANNELS_FALLBACK, cards: [] };
  }
}

/** Адаптер браузерного `fetch` к структурному контракту модуля. */
export function browserChannelsFetch(fetchImpl: typeof globalThis.fetch): ChannelsFetch {
  return (url, init) => fetchImpl.call(globalThis, url, init);
}
