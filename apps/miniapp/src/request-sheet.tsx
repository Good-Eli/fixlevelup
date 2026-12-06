import { useCallback, useEffect, useRef, useState } from 'react';
import { submitMaxContact, type SheetFetch } from './sheet-client.js';
import { parseContactFragment, SHEET_TEXT, type ContactOutcome } from './sheet-protocol.js';
import { closePlatformSheet, readInitData, readLocation, requestPlatformContact } from './webapp.js';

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
  | { readonly kind: 'FAILED' }
  | { readonly kind: 'UNSUPPORTED' };

const IDLE: RequestState = { kind: 'IDLE' };
const defaultSheetFetch: SheetFetch = (url, init) => globalThis.fetch(url, init);

export function RequestSheet({ fetchImpl, location, initData, requestContact, closeSheet }: RequestSheetProps) {
  const network: SheetFetch = fetchImpl ?? defaultSheetFetch;
  const place = location ?? readLocation();
  const fragment = parseContactFragment(place.hash, place.search);
  const fragmentOk = fragment.ok;
  const connectionId = fragment.ok ? fragment.connectionId : '';
  const launch = initData === undefined ? readInitData('max') : initData;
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
    if (!fragmentOk || launch === null) {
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
        setState({ kind: 'FAILED' });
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
  }, [closeSheet, connectionId, fragmentOk, launch, network, requestContact]);

  const notice = ((): string | null => {
    switch (state.kind) {
      case 'IDLE': return null;
      case 'SENDING': return SHEET_TEXT.requestSending;
      case 'SENT': return SHEET_TEXT.requestSent;
      case 'REFUSED': return SHEET_TEXT.requestRefused;
      case 'FAILED': return SHEET_TEXT.requestFailed;
      case 'UNSUPPORTED': return SHEET_TEXT.requestUnsupported;
    }
  })();

  return (
    <main className="sheet">
      <header>
        <h1>{SHEET_TEXT.requestTitle}</h1>
        <p>{SHEET_TEXT.requestIntro}</p>
      </header>

      {notice === null ? null : <p role="status" className="notice">{notice}</p>}

      <button type="button" disabled={state.kind === 'SENDING' || state.kind === 'SENT'}
        onClick={() => { void confirm(); }}>{SHEET_TEXT.requestAction}</button>
    </main>
  );
}
