/**
 * P07-ADAPTER-CORE · D113: доступ к платформенному мосту мессенджера.
 *
 * `window.WebApp` (MAX), `window.Telegram.WebApp` (Telegram) и параметры запуска
 * `window.location.search` + `VKWebAppInit` (VK) читаются **только** на клиентских
 * маршрутах шторок (`/tg/files`, `/max/files`, `/max/request`, `/vk/files`) и никогда —
 * на техническом стенде `/`. Секретов здесь нет: `initData` / `launchParams` —
 * подписанная платформой строка запуска, которую сервер проверяет сам.
 */
import { readContactOutcome, resolveSheetRoute, type ContactOutcome, type SheetProvider } from './sheet-protocol.js';

const BRIDGE_SCRIPT: Partial<Readonly<Record<SheetProvider, string>>> = {
  telegram: 'https://telegram.org/js/telegram-web-app.js?65',
  max: 'https://st.max.ru/js/max-web-app.js',
};

function appendBridgeScript(url: string): Promise<void> {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    const finish = (): void => {
      clearTimeout(timeout);
      script.onload = null;
      script.onerror = null;
      resolve();
    };
    const timeout = setTimeout(() => { script.remove(); finish(); }, 10_000);
    script.src = url;
    script.referrerPolicy = 'no-referrer';
    script.onload = finish;
    script.onerror = finish;
    document.head.append(script);
  });
}

let initialSheetLocation: { readonly pathname: string; readonly hash: string; readonly search: string } | null = null;

function readWindowLocation(): { readonly pathname: string; readonly hash: string; readonly search: string } {
  if (typeof window === 'undefined') { return { pathname: '/', hash: '', search: '' }; }
  return { pathname: window.location.pathname, hash: window.location.hash, search: window.location.search };
}

/** Фиксирует исходный `#fragment` до загрузки внешнего SDK-скрипта. */
export function captureInitialLocation(): { readonly pathname: string; readonly hash: string; readonly search: string } {
  const captured = readWindowLocation();
  initialSheetLocation = captured;
  return captured;
}

/** Prepare the platform bridge before mounting a client sheet. */
export async function loadSheetBridge(pathname: string,
  install: (url: string) => Promise<void> = appendBridgeScript): Promise<void> {
  const route = resolveSheetRoute(pathname);
  if (route.kind === 'FILES' || route.kind === 'REQUEST') {
    if (initialSheetLocation === null) { captureInitialLocation(); }
    const scriptUrl = BRIDGE_SCRIPT[route.provider];
    if (scriptUrl !== undefined && platformBridge(route.provider) === null) {
      await install(scriptUrl);
    }
  }
}

interface BridgeLike {
  readonly initData: unknown;
  readonly ready: unknown;
  readonly requestContact: unknown;
  readonly close: unknown;
  readonly colorScheme?: unknown;
  readonly themeParams?: unknown;
  readonly onEvent?: unknown;
  readonly offEvent?: unknown;
}

export interface PlatformTheme {
  readonly colorScheme: 'light' | 'dark' | null;
  readonly bgColor: string | null;
  readonly secondaryBgColor: string | null;
  readonly textColor: string | null;
  readonly hintColor: string | null;
  readonly buttonColor: string | null;
  readonly buttonTextColor: string | null;
  readonly accentTextColor: string | null;
}

const SAFE_HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u;

function safeHexColor(value: unknown): string | null {
  return typeof value === 'string' && SAFE_HEX_COLOR.test(value.trim()) ? value.trim() : null;
}

function readThemeObject(bridge: BridgeLike): Record<string, unknown> | null {
  const raw = bridge.themeParams;
  return raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

function bridgeOf(value: unknown): BridgeLike | null {
  if (value === null || typeof value !== 'object') { return null; }
  return value as BridgeLike;
}

function globalValue(name: string): unknown {
  if (typeof window === 'undefined') { return undefined; }
  return (window as unknown as Record<string, unknown>)[name];
}

/** Платформенный мост: MAX отдаёт `window.WebApp`, Telegram — `window.Telegram.WebApp`, VK — `null`. */
export type { BridgeLike };
export function platformBridge(provider: SheetProvider): BridgeLike | null {
  if (provider === 'vk') { return null; }
  if (provider === 'telegram') {
    const telegram = globalValue('Telegram');
    if (telegram === null || typeof telegram !== 'object') { return null; }
    return bridgeOf((telegram as Record<string, unknown>)['WebApp']);
  }
  return bridgeOf(globalValue('WebApp'));
}

/** Строка `initData` текущего запуска шторки или `null`, если мост недоступен. */
export function readInitData(provider: SheetProvider): string | null {
  if (provider === 'vk') {
    const raw = readLocation().search.replace(/^\?/u, '');
    if (raw.length < 16 || raw.length > 8192) { return null; }
    return raw;
  }
  const bridge = platformBridge(provider);
  if (bridge === null) { return null; }
  const initData = bridge.initData;
  if (typeof initData !== 'string' || initData.length < 16 || initData.length > 8192) { return null; }
  return initData;
}

/** Адрес и query текущего документа: fragment никогда не уходит на сервер. */
export function readLocation(): { readonly pathname: string; readonly hash: string; readonly search: string } {
  const live = readWindowLocation();
  if (initialSheetLocation !== null && live.pathname === initialSheetLocation.pathname
    && live.hash === '' && initialSheetLocation.hash !== '') {
    return { pathname: live.pathname, hash: initialSheetLocation.hash, search: live.search };
  }
  return live;
}

function sendVkWebAppInit(): boolean {
  if (typeof window === 'undefined') { return false; }
  const payload = { handler: 'VKWebAppInit', params: {}, type: 'vk-connect' };
  const winRecord = window as unknown as Record<string, unknown>;
  try {
    const android = winRecord['AndroidBridge'];
    if (android !== null && typeof android === 'object') {
      const fn = (android as Record<string, unknown>)['VKWebAppInit'];
      if (typeof fn === 'function') {
        (fn as (arg: string) => void).call(android, '{}');
        return true;
      }
    }
    const webkit = winRecord['webkit'];
    if (webkit !== null && typeof webkit === 'object') {
      const handlers = (webkit as Record<string, unknown>)['messageHandlers'];
      if (handlers !== null && typeof handlers === 'object') {
        const initHandler = (handlers as Record<string, unknown>)['VKWebAppInit'];
        if (initHandler !== null && typeof initHandler === 'object') {
          const post = (initHandler as Record<string, unknown>)['postMessage'];
          if (typeof post === 'function') {
            (post as (arg: unknown) => void).call(initHandler, {});
            return true;
          }
        }
      }
    }
    if (window.parent !== window && typeof window.parent.postMessage === 'function') {
      window.parent.postMessage(payload, '*');
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Сигнал готовности WebView платформенному мосту (`WebApp.ready()` / `VKWebAppInit`). */
export function readyPlatformSheet(provider: SheetProvider): boolean {
  if (provider === 'vk') {
    return sendVkWebAppInit();
  }
  const bridge = platformBridge(provider);
  if (bridge === null || typeof bridge.ready !== 'function') { return false; }
  try {
    (bridge.ready as (this: BridgeLike) => void).call(bridge);
    return true;
  } catch {
    return false;
  }
}

/** `requestContact()` платформы: результат нормализуется до трёх нейтральных исходов. */
export async function requestPlatformContact(provider: SheetProvider): Promise<ContactOutcome> {
  const bridge = platformBridge(provider);
  if (bridge === null || typeof bridge.requestContact !== 'function') { return { kind: 'UNSUPPORTED' }; }
  try {
    const result: unknown = await (bridge.requestContact as (this: BridgeLike) => unknown).call(bridge);
    return readContactOutcome(result);
  } catch (failure) {
    return readContactOutcome(failure);
  }
}

/** Автоматическое закрытие шторки после успешной отправки контакта. */
export function closePlatformSheet(provider: SheetProvider): boolean {
  const bridge = platformBridge(provider);
  if (bridge === null || typeof bridge.close !== 'function') { return false; }
  try {
    (bridge.close as (this: BridgeLike) => void).call(bridge);
    return true;
  } catch {
    return false;
  }
}

/** Читает светлую/тёмную палитру платформы (`WebApp.themeParams` / `colorScheme`, D113). */
export function readPlatformTheme(provider: SheetProvider): PlatformTheme | null {
  const bridge = platformBridge(provider);
  if (bridge === null) { return null; }
  const rawScheme = bridge.colorScheme;
  const colorScheme = rawScheme === 'dark' || rawScheme === 'light' ? rawScheme : null;
  const params = readThemeObject(bridge);
  if (colorScheme === null && params === null) { return null; }
  return {
    colorScheme,
    bgColor: safeHexColor(params?.['bg_color']),
    secondaryBgColor: safeHexColor(params?.['secondary_bg_color']),
    textColor: safeHexColor(params?.['text_color']),
    hintColor: safeHexColor(params?.['hint_color']),
    buttonColor: safeHexColor(params?.['button_color']),
    buttonTextColor: safeHexColor(params?.['button_text_color']),
    accentTextColor: safeHexColor(params?.['accent_text_color'] ?? params?.['link_color']),
  };
}

const THEME_CSS_VARS: readonly [keyof Omit<PlatformTheme, 'colorScheme'>, string][] = [
  ['bgColor', '--sheet-bg'],
  ['secondaryBgColor', '--sheet-surface'],
  ['textColor', '--sheet-text'],
  ['hintColor', '--sheet-hint'],
  ['buttonColor', '--sheet-button-bg'],
  ['buttonTextColor', '--sheet-button-text'],
  ['accentTextColor', '--sheet-accent'],
];

/**
 * Применяет палитру `WebApp.themeParams` / `colorScheme` к `document.documentElement`
 * с подпиской на `themeChanged` и откатом при размонтировании (D113).
 */
export function applyPlatformTheme(provider: SheetProvider): () => void {
  if (typeof document === 'undefined') { return (): void => undefined; }
  const root = document.documentElement;
  const sync = (): void => {
    const theme = readPlatformTheme(provider);
    if (theme === null) { return; }
    if (theme.colorScheme !== null) {
      root.dataset['theme'] = theme.colorScheme;
    } else {
      delete root.dataset['theme'];
    }
    for (const [field, cssVar] of THEME_CSS_VARS) {
      const val = theme[field];
      if (val !== null) {
        root.style.setProperty(cssVar, val);
      } else {
        root.style.removeProperty(cssVar);
      }
    }
  };
  sync();
  const bridge = platformBridge(provider);
  const canSubscribe = bridge !== null && typeof bridge.onEvent === 'function';
  if (canSubscribe) {
    try {
      (bridge.onEvent as (this: BridgeLike, event: string, cb: () => void) => void).call(bridge, 'themeChanged', sync);
    } catch {
      // Игнорируем неподдерживаемый обработчик событий платформы.
    }
  }
  return () => {
    if (bridge !== null && typeof bridge.offEvent === 'function') {
      try {
        (bridge.offEvent as (this: BridgeLike, event: string, cb: () => void) => void).call(bridge, 'themeChanged', sync);
      } catch {
        // Игнорируем ошибку отписки при закрытии WebView.
      }
    }
    delete root.dataset['theme'];
    for (const [, cssVar] of THEME_CSS_VARS) {
      root.style.removeProperty(cssVar);
    }
  };
}
