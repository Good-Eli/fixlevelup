/**
 * P07-ADAPTER-CORE · D113: доступ к платформенному мосту мессенджера.
 *
 * `window.WebApp` (MAX) и `window.Telegram.WebApp` (Telegram) читаются **только** на
 * клиентских маршрутах шторок (`/tg/files`, `/max/files`, `/max/request`) и никогда —
 * на техническом стенде `/`. Секретов здесь нет: `initData` — подписанная платформой
 * строка запуска, которую сервер проверяет сам.
 */
import { readContactOutcome, type ContactOutcome, type SheetProvider } from './sheet-protocol.js';

interface BridgeLike {
  readonly initData: unknown;
  readonly requestContact: unknown;
  readonly close: unknown;
}

function bridgeOf(value: unknown): BridgeLike | null {
  if (value === null || typeof value !== 'object') { return null; }
  const candidate = value as Record<string, unknown>;
  return {
    initData: candidate['initData'],
    requestContact: candidate['requestContact'],
    close: candidate['close'],
  };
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
  if (typeof window === 'undefined') { return { pathname: '/', hash: '', search: '' }; }
  return { pathname: window.location.pathname, hash: window.location.hash, search: window.location.search };
}

/** `requestContact()` платформы: результат нормализуется до трёх нейтральных исходов. */
export async function requestPlatformContact(provider: SheetProvider): Promise<ContactOutcome> {
  const bridge = platformBridge(provider);
  if (bridge === null || typeof bridge.requestContact !== 'function') { return { kind: 'UNSUPPORTED' }; }
  try {
    const result: unknown = await Promise.resolve((bridge.requestContact as () => unknown)());
    return readContactOutcome(result);
  } catch {
    return { kind: 'UNSUPPORTED' };
  }
}

/** Автоматическое закрытие шторки после успешной отправки контакта. */
export function closePlatformSheet(provider: SheetProvider): boolean {
  const bridge = platformBridge(provider);
  if (bridge === null || typeof bridge.close !== 'function') { return false; }
  (bridge.close as () => void)();
  return true;
}
