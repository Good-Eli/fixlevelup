/**
 * P07-VK · вызовы VK Bridge для Mini App (`VKWebAppGetPhoneNumber` и соседние).
 *
 * Зачем отдельный модуль: `webapp.ts` работает с `window.WebApp` (MAX/Telegram) и
 * для VK отдаёт `null`, потому что у VK другой транспорт. Здесь — только VK:
 * `postMessage` в родительский фрейм (Web/`m.vk.ru`) либо нативные мосты
 * (`AndroidBridge` / `webkit.messageHandlers`) для клиентов iOS/Android.
 *
 * Безопасность: номер и `sign` **никогда** не логируются и не попадают в DOM.
 * Наружу отдаётся либо результат как есть (для серверной проверки подписи), либо
 * обезличенное описание формы ответа (для диагностики `VK-L5`).
 *
 * Контракт ответа VK (`docs/P07-VK-CONTRACT.md` §8.3):
 *   `VKWebAppGetPhoneNumberResult` → `{ phone_number, sign, is_verified? , isValid? }`
 *   `VKWebAppGetPhoneNumberFailed` → `{ error_data: { error_code, error_reason } }`
 */

/** Ответ бриджа как есть: сервер проверит `sign` сам. */
export interface VkPhoneNumberResult {
  /** Сырой номер ровно в том виде, в каком его подписал VK (`7…`, без `+`). */
  readonly phoneNumber: string;
  /** `SHA-256` base64url от `${appId}${appSecret}${userId}phone_number${phone}`. */
  readonly sign: string;
  /**
   * Признак подтверждённости номера. Имя поля различается по платформам:
   * iOS/Android отдают `is_verified`, Web/`m.vk.ru` — `isValid`. Оба
   * сохраняются как есть, потому что подпись `sign` их НЕ покрывает
   * (`§8.3`), и решение принимает `VkPhoneVerifiedPolicy` на сервере.
   */
  readonly isVerified: boolean | null;
  readonly isValid: boolean | null;
}

export type VkPhoneOutcome = VkBridgeOutcome<VkPhoneNumberResult>;

/**
 * Версия клиента VK — для отчёта `VK-L5`, где контракт требует зафиксировать
 * версии клиентов по платформам.
 */
export interface VkClientVersion {
  readonly platform: string;
  readonly version: string;
}

export type VkClientVersionOutcome = VkBridgeOutcome<VkClientVersion>;

/** Общий исход вызова моста: успех с разобранным результатом, отказ или нет моста. */
export type VkBridgeOutcome<T> =
  | { readonly kind: 'OK'; readonly result: T }
  /** Пользователь отказался или VK вернул ошибку: `code` — как есть, для диагностики. */
  | { readonly kind: 'FAILED'; readonly code: string }
  /** Мост недоступен: страница открыта не внутри VK. */
  | { readonly kind: 'UNSUPPORTED' };

/** Общие таймауты: нативный клиент может не ответить вовсе. */
const PHONE_TIMEOUT_MS = 60_000;

const RESULT_HANDLER = 'VKWebAppGetPhoneNumberResult';
const FAILED_HANDLER = 'VKWebAppGetPhoneNumberFailed';
const CLIENT_VERSION_RESULT = 'VKWebAppGetClientVersionResult';
const CLIENT_VERSION_FAILED = 'VKWebAppGetClientVersionFailed';

type Json = Readonly<Record<string, unknown>>;

function asRecord(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Разбор `data` из `VKWebAppGetPhoneNumberResult`.
 *
 * Терпим к обоим именам признака верификации: расхождение `is_verified` против
 * `isValid` между клиентами VK — известная особенность, ради фиксации которой и
 * существует `VK-L5`. Строго обязательны только `phone_number` и `sign`.
 */
export function readVkPhoneResult(data: unknown): VkPhoneNumberResult | null {
  const obj = asRecord(data);
  if (obj === null) { return null; }
  const phoneNumber = readString(obj['phone_number']);
  const sign = readString(obj['sign']);
  if (phoneNumber === null || sign === null) { return null; }
  return {
    phoneNumber,
    sign,
    isVerified: readBool(obj['is_verified']) ?? readBool(obj['isVerified']),
    isValid: readBool(obj['isValid']) ?? readBool(obj['is_valid']),
  };
}

/** Код ошибки VK из `VKWebAppGetPhoneNumberFailed` в безопасном для показа виде. */
export function readVkPhoneFailure(value: unknown): string {
  const obj = asRecord(value);
  const errorData = asRecord(obj?.['error_data']) ?? asRecord(obj?.['error']) ?? obj;
  const code = errorData === null ? null : errorData['error_code'];
  if (typeof code === 'number' && Number.isFinite(code)) { return String(code); }
  const reason = errorData === null ? null : errorData['error_reason'];
  if (typeof reason === 'string' && /^[A-Za-z0-9._-]{1,80}$/u.test(reason)) { return reason; }
  return 'unknown';
}

interface VkBridgeWindow {
  readonly parent?: { postMessage?: (message: unknown, targetOrigin: string) => void } | undefined;
  addEventListener?: ((type: string, listener: (event: Event) => void) => void) | undefined;
  removeEventListener?: ((type: string, listener: (event: Event) => void) => void) | undefined;
  readonly AndroidBridge?: unknown;
  readonly webkit?: unknown;
}

/** Тип транспорта: от него зависит И отправка, И имя события ответа. */
export type VkTransport = 'android' | 'ios' | 'web' | 'none';

function bridgeWindow(): VkBridgeWindow | null {
  if (typeof window === 'undefined') { return null; }
  return window;
}

/**
 * Определение транспорта ровно по правилам официального `vk-bridge@2.15.0`
 * (`browser.min.js`):
 *   `a = Boolean(window.AndroidBridge)` — Android,
 *   `s = Boolean(window.webkit.messageHandlers.VKWebAppClose)` — iOS,
 *   `l = !a && !s` — web/iframe.
 *
 * ВАЖНО: на нативных клиентах ответ приходит DOM-событием **`VKWebAppEvent`**
 * (`event.detail = { type, data }`), а не `message`. Подписка только на `message`
 * работала в браузере и молча теряла ответ на телефоне — из-за этого шторка
 * «отваливалась по таймауту» после подтверждения номера.
 */
export function detectVkTransport(): VkTransport {
  const win = bridgeWindow();
  if (win === null) { return 'none'; }
  if (win.AndroidBridge !== null && win.AndroidBridge !== undefined) { return 'android'; }
  const handlers = asRecord(asRecord(win.webkit)?.['messageHandlers']);
  if (handlers !== null && handlers['VKWebAppClose'] !== undefined) { return 'ios'; }
  return 'web';
}

/** Имя DOM-события с ответом: `VKWebAppEvent` на нативных, `message` в web. */
function responseEventNames(transport: VkTransport): readonly string[] {
  return transport === 'web' ? ['message', 'VKWebAppEvent'] : ['VKWebAppEvent', 'message'];
}

/**
 * Отправка запроса СТРОГО через канал своего транспорта.
 *
 * Возвращает `false`, если нужного канала нет — тогда вызывающий код сразу
 * отвечает `UNSUPPORTED`. Раньше здесь был общий веер: на нативном клиенте
 * `window.parent === window`, поэтому `parent.postMessage` всегда «срабатывал»,
 * запрос уходил в никуда, и вызывающий код ждал ответ 60 секунд. Отсюда и
 * «падает по таймауту» на любом методе, которого клиент не знает.
 */
function postVkRequest(handler: string, transport: VkTransport): boolean {
  const win = bridgeWindow();
  if (win === null) { return false; }
  const params = {};
  try {
    if (transport === 'android') {
      const androidFn = asRecord(win.AndroidBridge)?.[handler];
      if (typeof androidFn !== 'function') { return false; }
      (androidFn as (arg: string) => void).call(win.AndroidBridge, JSON.stringify(params));
      return true;
    }
    if (transport === 'ios') {
      const handlers = asRecord(asRecord(win.webkit)?.['messageHandlers']);
      const iosHandler = asRecord(handlers?.[handler]);
      const post = iosHandler?.['postMessage'];
      if (typeof post !== 'function') { return false; }
      (post as (arg: unknown) => void).call(iosHandler, params);
      return true;
    }
    // web/iframe: единственный канал — сообщение родительскому фрейму.
    const parent = win.parent;
    if (parent === undefined || typeof parent.postMessage !== 'function') { return false; }
    parent.postMessage({ handler, params, type: 'vk-connect' }, '*');
    return true;
  } catch {
    return false;
  }
}

/** Единое представление ответа: у `MessageEvent` — `data`, у `CustomEvent` — `detail`. */
function readEventPayload(event: Event): Json | null {
  const record = event as unknown as { readonly data?: unknown; readonly detail?: unknown };
  const fromData = asRecord(record.data);
  if (fromData !== null) { return fromData; }
  return asRecord(record.detail);
}

/**
 * `VKWebAppGetPhoneNumber` — нативное модальное окно выбора номера.
 *
 * Возвращает нейтральный исход: номер (для серверной проверки), отказ или
 * «мост недоступен». Ничего не решает про верификацию — это делает сервер.
 */
export function requestVkPhoneNumber(): Promise<VkPhoneOutcome> {
  return callVkBridge('VKWebAppGetPhoneNumber', RESULT_HANDLER, FAILED_HANDLER, readVkPhoneResult);
}

/**
 * `VKWebAppGetClientVersion` — реальная версия клиента VK.
 *
 * Нужен для отчёта `VK-L5`: контракт требует зафиксировать версии клиентов по
 * платформам, а `window.VKWebApp.version` в вебе отсутствует (получалось
 * `unmeasured`). Метод входит в список поддерживаемых официальным мостом.
 */
export function requestVkClientVersion(): Promise<VkClientVersionOutcome> {
  return callVkBridge('VKWebAppGetClientVersion', CLIENT_VERSION_RESULT, CLIENT_VERSION_FAILED,
    readVkClientVersionResult);
}

/** Разбор `VKWebAppGetClientVersionResult`: `{ platform, version }`. */
export function readVkClientVersionResult(data: unknown): VkClientVersion | null {
  const obj = asRecord(data);
  if (obj === null) { return null; }
  const platform = readString(obj['platform']);
  const version = readString(obj['version']);
  if (platform === null || version === null) { return null; }
  return { platform, version };
}

/**
 * Общий вызов моста VK: отправка + ожидание ответа нужного типа.
 *
 * Транспорт определяет и способ отправки, и имя события ответа (`message` для
 * web/iframe, `VKWebAppEvent` для нативных клиентов) — см. `detectVkTransport`.
 * Если канала отправки нет, сразу возвращается `UNSUPPORTED`: ждать таймаут
 * бессмысленно.
 */
function callVkBridge<T>(
  handler: string,
  resultHandler: string,
  failedHandler: string,
  parse: (data: unknown) => T | null,
): Promise<VkBridgeOutcome<T>> {
  const win = bridgeWindow();
  const transport = detectVkTransport();
  const addListener = win?.addEventListener;
  if (win === null || transport === 'none' || addListener === undefined) {
    return Promise.resolve({ kind: 'UNSUPPORTED' });
  }
  const removeListener = win.removeEventListener;
  const eventNames = responseEventNames(transport);
  return new Promise<VkBridgeOutcome<T>>((resolve) => {
    let settled = false;
    const finish = (outcome: VkBridgeOutcome<T>): void => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      if (removeListener !== undefined) {
        for (const name of eventNames) { removeListener.call(win, name, onEvent); }
      }
      resolve(outcome);
    };
    const onEvent = (event: Event): void => {
      const payload = readEventPayload(event);
      if (payload === null) { return; }
      // Формат ответа: `{ type: '<Handler>Result', data: {...} }`.
      // На части клиентов `type` лежит внутри `data` — принимаем оба варианта.
      const inner = asRecord(payload['data']);
      const kind = readString(payload['type']) ?? (inner === null ? null : readString(inner['type']));
      if (kind === resultHandler) {
        const parsed = parse(inner ?? payload);
        if (parsed === null) {
          finish({ kind: 'FAILED', code: 'malformed_result' });
          return;
        }
        finish({ kind: 'OK', result: parsed });
        return;
      }
      if (kind === failedHandler) {
        finish({ kind: 'FAILED', code: readVkPhoneFailure(inner ?? payload) });
      }
    };
    const timer = setTimeout(() => { finish({ kind: 'FAILED', code: 'request_timeout' }); }, PHONE_TIMEOUT_MS);
    for (const name of eventNames) { addListener.call(win, name, onEvent); }
    if (!postVkRequest(handler, transport)) {
      finish({ kind: 'UNSUPPORTED' });
    }
  });
}


/**
 * Обезличенное описание формы ответа — для диагностического экрана `VK-L5`.
 *
 * Показывает ИМЕНА полей и их типы, а также наличие `sign`, но НИКОГДА сами
 * значения: `phone_number` — это ПД, `sign` — материал проверки.
 */
export interface VkPhoneShape {
  readonly fields: readonly string[];
  readonly hasSign: boolean;
  readonly hasIsVerified: boolean;
  readonly hasIsValid: boolean;
  readonly phoneLength: number;
  readonly signLength: number;
}

export function describeVkPhoneResult(data: unknown): VkPhoneShape | null {
  const obj = asRecord(data);
  if (obj === null) { return null; }
  const fields: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (fields.length >= 12) { break; }
    if (!/^[A-Za-z0-9_]{1,40}$/u.test(key)) { continue; }
    if (typeof value === 'string') { fields.push(`${key}: string(${String(value.length)})`); }
    else if (typeof value === 'number') { fields.push(`${key}: number`); }
    else if (typeof value === 'boolean') { fields.push(`${key}: boolean`); }
    else if (value === null) { fields.push(`${key}: null`); }
    else { fields.push(`${key}: object`); }
  }
  const phone = readString(obj['phone_number']);
  const sign = readString(obj['sign']);
  return {
    fields,
    hasSign: sign !== null,
    hasIsVerified: typeof obj['is_verified'] === 'boolean' || typeof obj['isVerified'] === 'boolean',
    hasIsValid: typeof obj['isValid'] === 'boolean' || typeof obj['is_valid'] === 'boolean',
    phoneLength: phone === null ? 0 : phone.length,
    signLength: sign === null ? 0 : sign.length,
  };
}
