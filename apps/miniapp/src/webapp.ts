/**
 * P07-ADAPTER-CORE · D113: доступ к платформенному мосту мессенджера.
 *
 * `window.WebApp` (MAX) и `window.Telegram.WebApp` (Telegram) читаются **только** на
 * клиентских маршрутах шторок (`/tg/files`, `/max/files`, `/max/request`) и никогда —
 * на техническом стенде `/`. Секретов здесь нет: `initData` — подписанная платформой
 * строка запуска, которую сервер проверяет сам.
 */
import { readContactOutcome, resolveSheetRoute, type ContactOutcome, type SheetProvider } from './sheet-protocol.js';

const BRIDGE_SCRIPT: Readonly<Record<SheetProvider, string>> = {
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
  if ((route.kind === 'FILES' || route.kind === 'REQUEST') && platformBridge(route.provider) === null) {
    if (initialSheetLocation === null) { captureInitialLocation(); }
    await install(BRIDGE_SCRIPT[route.provider]);
  }
}

interface BridgeLike {
  readonly initData: unknown;
  readonly ready: unknown;
  readonly requestContact: unknown;
  readonly close: unknown;
}

function bridgeOf(value: unknown): BridgeLike | null {
  if (value === null || typeof value !== 'object') { return null; }
  return value as BridgeLike;
}

function globalValue(name: string): unknown {
  if (typeof window === 'undefined') { return undefined; }
  return (window as unknown as Record<string, unknown>)[name];
}

/** Платформенный мост: MAX отдаёт `window.WebApp`, Telegram — `window.Telegram.WebApp`. */
function platformBridge(provider: SheetProvider): BridgeLike | null {
  if (provider === 'telegram') {
    const telegram = globalValue('Telegram');
    if (telegram === null || typeof telegram !== 'object') { return null; }
    return bridgeOf((telegram as Record<string, unknown>)['WebApp']);
  }
  return bridgeOf(globalValue('WebApp'));
}

/** Строка `initData` текущего запуска шторки или `null`, если мост недоступен. */
export function readInitData(provider: SheetProvider): string | null {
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

/** Сигнал готовности WebView платформенному мосту (`WebApp.ready()`). */
export function readyPlatformSheet(provider: SheetProvider): boolean {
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
