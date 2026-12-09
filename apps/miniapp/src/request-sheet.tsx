import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { resolveMaxLaunchContext, submitMaxContact, type SheetFetch } from './sheet-client.js';
import { parseContactFragment, SHEET_TEXT, type ContactOutcome } from './sheet-protocol.js';
import { closePlatformSheet, readInitData, readLocation, requestPlatformContact, startParamFrom, startParamToFragment } from './webapp.js';

export interface RequestSheetProps {
  /** Инъекция сетевого клиента (по умолчанию — браузерный `fetch`). */
  readonly fetchImpl?: SheetFetch;
  /** Инъекция fragment/query (по умолчанию — текущий `window.location`). */
  readonly location?: { readonly hash: string; readonly search: string };
  /** Инъекция строки запуска (по умолчанию — мост мессенджера MAX). */
  readonly initData?: string | null;
  /** Инъекция запроса контакта у платформы (по умолчанию — `WebApp.requestContact`). */
  readonly requestContact?: () => Promise<ContactOutcome>;
  /** Инъекция закрытия шторки (по умолчанию — `WebApp.close`). */
  readonly closeSheet?: () => void;
}

type RequestState =
  | { readonly kind: 'IDLE' }
  | { readonly kind: 'SENDING' }
  | { readonly kind: 'SENT' }
  | { readonly kind: 'REFUSED' }
  | { readonly kind: 'FAILED'; readonly code?: string; readonly fields?: readonly string[] }
  | { readonly kind: 'NO_LAUNCH' }
  | { readonly kind: 'UNSUPPORTED' };

const IDLE: RequestState = { kind: 'IDLE' };
const defaultSheetFetch: SheetFetch = (url, init) => globalThis.fetch(url, init);

export function RequestSheet({ fetchImpl, location, initData, requestContact, closeSheet }: RequestSheetProps) {
  const network: SheetFetch = fetchImpl ?? defaultSheetFetch;
  const place = location ?? readLocation();
  // Q21: кнопка `open_app` в MAX не может нести URL (`web_app` принимает только
  // имя бота), поэтому параметры приходят в `initData.start_param` либо в
  // GET-параметре `WebAppStartParam`. Разбор — тот же самый и такой же строгий.
  //
  // Порядок важен: MAX кладёт `initData` в ХЭШ адреса (`#WebAppData=…`, см.
  // `getParamFromHashOrStorage` в `max-web-app.js`), поэтому «хэш непустой»
  // НЕ означает «во фрагменте есть connectionId». Сначала пробуем фрагмент,
  // и только если он не разобрался — стартовый параметр платформы.
  const fromHash = parseContactFragment(place.hash, place.search);
  const launch = initData === undefined ? readInitData('max') : initData;
  const startParam = fromHash.ok ? null : startParamFrom(launch, place.search);
  const fragment = startParam === null
    ? fromHash
    : parseContactFragment(`#${startParamToFragment(startParam)}`, place.search);

  // Шторку открывают не только нашей кнопкой-диплинком: у бота MAX есть
  // СОБСТВЕННАЯ кнопка запуска мини-приложения, и она открывает `/max/app` без
  // `?startapp=`. Тогда `connectionId` в ссылке нет, но `initData` подписан
  // токеном бота — определяем подключение на сервере (живая проверка 09.12.2026).
  const [resolvedConnectionId, setResolvedConnectionId] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [resolveFailed, setResolveFailed] = useState(false);
  const connectionId = fragment.ok ? fragment.connectionId : resolvedConnectionId ?? '';
  const hasConnection = connectionId.length > 0;

  useEffect(() => {
    if (fragment.ok || launch === null) { return; }
    let cancelled = false;
    const controller = new AbortController();
    setResolving(true);
    setResolveFailed(false);
    void resolveMaxLaunchContext(network, launch, controller.signal)
      .then((context) => {
        if (cancelled) { return; }
        if (context === null) { setResolveFailed(true); return; }
        setResolvedConnectionId(context.connectionId);
      })
      .catch(() => { if (!cancelled) { setResolveFailed(true); } })
      .finally(() => { if (!cancelled) { setResolving(false); } });
    return () => { cancelled = true; controller.abort(); };
  }, [fragment.ok, launch, network]);

  const [state, setState] = useState<RequestState>(IDLE);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const confirm = useCallback(async () => {
    if (inFlightRef.current) { return; }
    // Две разные причины отказа разведены намеренно: «устаревшая ссылка» лечится
    // повторным открытием из чата, а отсутствие данных запуска — признак того,
    // что мост мессенджера не отдал `initData` (тогда чинится на нашей стороне).
    if (launch === null) {
      setState({ kind: 'NO_LAUNCH' });
      return;
    }
    if (!hasConnection) {
      setState({ kind: 'UNSUPPORTED' });
      return;
    }
    inFlightRef.current = true;
    setState({ kind: 'SENDING' });
    const controller = new AbortController();
    abortRef.current = controller;
    const isMounted = (): boolean => mountedRef.current;
    try {
      const context = { initData: launch, connectionId };
      const ask = requestContact ?? (() => requestPlatformContact('max'));
      const outcome = await ask();
      if (!isMounted()) { return; }
      if (outcome.kind === 'REFUSED') {
        setState({ kind: 'REFUSED' });
        return;
      }
      if (outcome.kind === 'FAILED') {
        setState({
          kind: 'FAILED',
          ...(outcome.code === undefined ? {} : { code: outcome.code }),
          ...(outcome.fields === undefined ? {} : { fields: outcome.fields }),
        });
        return;
      }
      if (outcome.kind === 'UNSUPPORTED') {
        setState({ kind: 'UNSUPPORTED' });
        return;
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const result = await submitMaxContact(network, context, outcome.payload, signal);
      if (!isMounted()) { return; }
      if (result.kind === 'SENT') {
        setState({ kind: 'SENT' });
        // Автозакрытие шторки после успешной отправки контакта.
        if (closeSheet === undefined) { closePlatformSheet('max'); } else { closeSheet(); }
        return;
      }
      setState(result.kind === 'REFUSED' ? { kind: 'REFUSED' } : { kind: 'FAILED' });
    } catch {
      if (isMounted()) { setState({ kind: 'FAILED' }); }
    } finally {
      if (abortRef.current === controller) { abortRef.current = null; }
      inFlightRef.current = false;
    }
  }, [closeSheet, connectionId, hasConnection, launch, network, requestContact]);

  const notice = ((): string | null => {
    switch (state.kind) {
      case 'IDLE': return null;
      case 'SENDING': return SHEET_TEXT.requestSending;
      case 'SENT': return SHEET_TEXT.requestSent;
      case 'REFUSED': return SHEET_TEXT.requestRefused;
      case 'FAILED': return SHEET_TEXT.requestFailed;
      case 'NO_LAUNCH': return SHEET_TEXT.requestNoLaunch;
      case 'UNSUPPORTED': return SHEET_TEXT.requestUnsupported;
    }
  })();

  return (
    <main className="sheet">
      <header>
        <h1>{SHEET_TEXT.requestTitle}</h1>
        <p>{SHEET_TEXT.requestIntro}</p>
      </header>

      {resolving ? <p role="status" className="notice">{SHEET_TEXT.requestResolving}</p> : null}
      {notice === null ? null : <p role="status" className="notice">{notice}</p>}
      {state.kind === 'FAILED' && state.code !== undefined
        ? <p role="status" className="notice">Код ошибки клиента: {state.code}</p>
        : null}
      {state.kind === 'FAILED' && state.fields !== undefined
        ? <p role="status" className="notice">Поля ответа клиента: {state.fields.join(', ')}</p>
        : null}
      {/* Диагностика — только когда подключение так и не определилось и уже не
          определяется: во время запроса она была бы шумом. */}
      {hasConnection || resolving || !resolveFailed ? null : <Diagnostics launch={launch} place={place} />}

      <button type="button" disabled={resolving || !hasConnection || state.kind === 'SENDING' || state.kind === 'SENT'}
        onClick={() => { void confirm(); }}>{SHEET_TEXT.requestAction}</button>
    </main>
  );
}

/**
 * Диагностика запуска шторки, когда параметров не хватило.
 *
 * Показывает ТОЛЬКО форму данных — длины и признаки наличия ключей. Сами
 * значения не выводятся: `initData` содержит подпись и данные пользователя, а
 * `start_param` — одноразовый токен. Цель — различить три случая:
 *   1. мост не отдал `initData` вовсе (пусто);
 *   2. `initData` есть, но `start_param` в нём нет (кнопка `open_app` не
 *      передаёт `payload` — тогда нужен диплинк `?startapp=`);
 *   3. `start_param` есть, но не в нашем формате.
 */
function Diagnostics({ launch, place }: {
  readonly launch: string | null;
  readonly place: { readonly hash: string; readonly search: string };
}): ReactElement {
  const hasInitData = launch !== null && launch.length > 0;
  const hasStartParamKey = hasInitData && /(?:^|[&?])start_param=/u.test(launch);
  const lines = [
    `initData: ${hasInitData ? `есть, ${String(launch.length)} симв.` : 'нет'}`,
    `start_param в initData: ${hasStartParamKey ? 'есть' : 'нет'}`,
    `hash: ${place.hash.length > 0 ? `${String(place.hash.length)} симв.` : 'пуст'}`,
    `query: ${place.search.length > 0 ? `${String(place.search.length)} симв.` : 'пуст'}`,
  ];
  return (
    <div className="notice" role="status">
      <p>Данные запуска для проверки:</p>
      <ul>
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
    </div>
  );
}
