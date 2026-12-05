import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ClaimRegistry, bootstrapFiles, claimFile, contentRequest, releaseTrackedClaims,
  type SheetFetch,
} from './sheet-client.js';
import { browserLifecycleTargets } from './sheet-events-browser.js';
import { installSheetLifecycle } from './sheet-events.js';
import {
  parseSheetFragment, photoFiles, SHEET_TEXT,
  type SheetFile, type SheetProvider,
} from './sheet-protocol.js';
import { readInitData, readLocation } from './webapp.js';

export interface FilesSheetProps {
  readonly provider: SheetProvider;
  /** Инъекция сетевого клиента (по умолчанию — браузерный `fetch`). */
  readonly fetchImpl?: SheetFetch;
  /** Инъекция fragment/query (по умолчанию — текущий `window.location`). */
  readonly location?: { readonly hash: string; readonly search: string };
  /** Инъекция строки запуска (по умолчанию — мост мессенджера). */
  readonly initData?: string | null;
}

type GalleryState =
  | { readonly kind: 'LOADING' }
  | { readonly kind: 'EMPTY' }
  | { readonly kind: 'UNAVAILABLE' }
  | { readonly kind: 'READY'; readonly requestHandle: string; readonly files: readonly SheetFile[] };

interface OpenPhoto {
  readonly fileId: string;
  readonly url: string;
}

const LOADING: GalleryState = { kind: 'LOADING' };

export function FilesSheet({ provider, fetchImpl, location, initData }: FilesSheetProps) {
  const network: SheetFetch = fetchImpl ?? globalThis.fetch;
  const place = location ?? readLocation();
  const fragment = parseSheetFragment(place.hash, place.search);
  const launch = initData === undefined ? readInitData(provider) : initData;
  const actionToken = fragment.ok ? fragment.actionToken : '';
  const connectionId = fragment.ok ? fragment.connectionId : '';

  const [state, setState] = useState<GalleryState>(LOADING);
  const [open, setOpen] = useState<OpenPhoto | null>(null);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);
  const registry = useRef<ClaimRegistry>(new ClaimRegistry());
  const requestHandleRef = useRef<string | null>(null);
  const openUrlRef = useRef<string | null>(null);
  requestHandleRef.current = state.kind === 'READY' ? state.requestHandle : null;

  useEffect(() => {
    if (!fragment.ok || launch === null) {
      setState({ kind: 'UNAVAILABLE' });
      return;
    }
    let active = true;
    const context = { initData: launch, connectionId };
    void bootstrapFiles(network, provider, context, actionToken)
      .then((result) => {
        if (!active) { return; }
        const photos = photoFiles(result.files);
        setState(photos.length === 0
          ? { kind: 'EMPTY' }
          : { kind: 'READY', requestHandle: result.requestHandle, files: photos });
      })
      .catch(() => {
        if (active) { setState({ kind: 'UNAVAILABLE' }); }
      });
    return () => { active = false; };
  }, [actionToken, connectionId, fragment.ok, launch, network, provider]);

  // Освобождение активных claim-ов при закрытии или сворачивании шторки.
  useEffect(() => {
    if (!fragment.ok || launch === null) { return; }
    if (typeof window === 'undefined' || typeof document === 'undefined') { return; }
    const context = { initData: launch, connectionId };
    const pending = registry.current;
    const release = (reason: 'CLOSED' | 'FENCED_ACK'): void => {
      const handle = requestHandleRef.current;
      const tracked = pending.drain();
      if (handle === null || tracked.length === 0) { return; }
      void releaseTrackedClaims(network, provider, context, handle, tracked, reason);
    };
    const unsubscribe = installSheetLifecycle({
      ...browserLifecycleTargets(),
      onHide: () => { release('CLOSED'); },
    });
    return () => {
      unsubscribe();
      release('CLOSED');
    };
  }, [actionToken, connectionId, fragment.ok, launch, network, provider]);

  const revokeOpenUrl = useCallback(() => {
    const current = openUrlRef.current;
    if (current !== null) {
      URL.revokeObjectURL(current);
      openUrlRef.current = null;
    }
  }, []);

  useEffect(() => revokeOpenUrl, [revokeOpenUrl]);

  const closePhoto = useCallback(() => {
    revokeOpenUrl();
    setOpen(null);
  }, [revokeOpenUrl]);

  const showPhoto = useCallback(async (file: SheetFile) => {
    if (!fragment.ok || launch === null || requestHandleRef.current === null) { return; }
    const handle = requestHandleRef.current;
    const context = { initData: launch, connectionId };
    setBusyFileId(file.id);
    try {
      const claim = await claimFile(network, provider, context, handle, file.id);
      registry.current.track(file.id, claim);
      const request = contentRequest(provider, context, handle, file.id, claim);
      const response = await globalThis.fetch(request.url, request.init);
      if (response.status === 409 || response.status === 412) {
        registry.current.untrack(claim.claimId);
        await releaseTrackedClaims(network, provider, context, handle, [{ fileId: file.id, claim }], 'FENCED_ACK');
        setState({ kind: 'UNAVAILABLE' });
        return;
      }
      if (!response.ok) { throw new Error('photo unavailable'); }
      const blob = await response.blob();
      revokeOpenUrl();
      const url = URL.createObjectURL(blob);
      openUrlRef.current = url;
      setOpen({ fileId: file.id, url });
    } catch {
      setState({ kind: 'UNAVAILABLE' });
    } finally {
      setBusyFileId(null);
    }
  }, [connectionId, fragment.ok, launch, network, provider, revokeOpenUrl]);

  return (
    <main className="sheet">
      <header>
        <h1>{SHEET_TEXT.filesTitle}</h1>
        <p>{SHEET_TEXT.filesIntro}</p>
      </header>

      {state.kind === 'LOADING' ? <p role="status" className="notice">{SHEET_TEXT.loading}</p> : null}
      {state.kind === 'EMPTY' ? <p role="status" className="notice">{SHEET_TEXT.empty}</p> : null}
      {state.kind === 'UNAVAILABLE' ? <p role="status" className="notice">{SHEET_TEXT.unavailable}</p> : null}

      {state.kind === 'READY' ? (
        <section aria-label="Фотографии заявки" className="gallery">
          <ul>
            {state.files.map((file, index) => (
              <li key={file.id} className="photo" data-testid="sheet-photo">
                <p>Фото {String(index + 1)} из {String(state.files.length)}</p>
                {open !== null && open.fileId === file.id ? (
                  <>
                    <img src={open.url} alt={`Фото ${String(index + 1)} из ${String(state.files.length)}`} />
                    <button type="button" onClick={closePhoto}>{SHEET_TEXT.hide}</button>
                  </>
                ) : (
                  <button type="button" disabled={busyFileId !== null}
                    onClick={() => { void showPhoto(file); }}>{SHEET_TEXT.show}</button>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <p className="hint">{SHEET_TEXT.photoHint}</p>
    </main>
  );
}
