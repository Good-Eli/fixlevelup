import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ClaimRegistry, SheetRequestError, acquirePhotoClaim, bootstrapFiles, fetchPhoto, releaseTrackedClaims,
  type SheetFetch,
} from './sheet-client.js';
import { browserLifecycleTargets } from './sheet-events-browser.js';
import { installSheetLifecycle } from './sheet-events.js';
import {
  parseSheetFragment, photoFiles, SHEET_TEXT,
  type ReleaseReason, type SheetFile, type SheetProvider,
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
  | { readonly kind: 'READY'; readonly files: readonly SheetFile[] };

interface OpenPhoto {
  readonly fileId: string;
  readonly url: string;
}

const LOADING: GalleryState = { kind: 'LOADING' };
const defaultSheetFetch: SheetFetch = (url, init) => globalThis.fetch(url, init);

export function FilesSheet({ provider, fetchImpl, location, initData }: FilesSheetProps) {
  const network: SheetFetch = fetchImpl ?? defaultSheetFetch;
  const place = location ?? readLocation();
  const fragment = parseSheetFragment(place.hash, place.search, provider);
  const launch = initData === undefined ? readInitData(provider) : initData;
  const actionToken = fragment.ok ? fragment.actionToken : '';
  const connectionId = fragment.ok ? fragment.connectionId : '';

  const [state, setState] = useState<GalleryState>(LOADING);
  const [open, setOpen] = useState<OpenPhoto | null>(null);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);
  const registry = useRef<ClaimRegistry>(new ClaimRegistry());
  const requestHandleRef = useRef<string | null>(null);
  const openUrlRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const photoAbortRef = useRef<AbortController | null>(null);

  const revokeOpenUrl = useCallback(() => {
    const current = openUrlRef.current;
    if (current !== null) {
      URL.revokeObjectURL(current);
      openUrlRef.current = null;
    }
  }, []);

  const closePhoto = useCallback(() => {
    revokeOpenUrl();
    setOpen(null);
  }, [revokeOpenUrl]);

  useEffect(() => {
    if (!fragment.ok || launch === null) {
      requestHandleRef.current = null;
      closePhoto();
      setState({ kind: 'UNAVAILABLE' });
      return;
    }
    let active = true;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const context = { initData: launch, connectionId };
    closePhoto();
    setState(LOADING);
    // Let StrictMode dispose its trial effect before sending a bootstrap request.
    void Promise.resolve().then(() => active ? bootstrapFiles(network, provider, context, actionToken, signal) : null)
      .then((result) => {
        if (!active || result === null) { return; }
        const photos = photoFiles(result.files);
        requestHandleRef.current = photos.length === 0 ? null : result.requestHandle;
        setState(photos.length === 0
          ? { kind: 'EMPTY' }
          : { kind: 'READY', files: photos });
      })
      .catch(() => {
        if (active) {
          requestHandleRef.current = null;
          closePhoto();
          setState({ kind: 'UNAVAILABLE' });
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [actionToken, closePhoto, connectionId, fragment.ok, launch, network, provider]);

  // Освобождение активных claim-ов при закрытии или сворачивании шторки.
  useEffect(() => {
    if (!fragment.ok || launch === null) { return; }
    const context = { initData: launch, connectionId };
    const pending = registry.current;
    const release = (): void => {
      photoAbortRef.current?.abort();
      const handle = requestHandleRef.current;
      const tracked = pending.drain();
      if (handle === null || tracked.length === 0) { return; }
      void releaseTrackedClaims(network, provider, context, handle, tracked, 'CLOSED');
    };
    const unsubscribe = typeof window === 'undefined' || typeof document === 'undefined'
      ? (): void => undefined
      : installSheetLifecycle({
        ...browserLifecycleTargets(),
        onHide: () => { release(); closePhoto(); },
      });
    return () => {
      unsubscribe();
      release();
      requestHandleRef.current = null;
      revokeOpenUrl();
    };
  }, [actionToken, closePhoto, connectionId, fragment.ok, launch, network, provider, revokeOpenUrl]);

  const showPhoto = useCallback(async (file: SheetFile) => {
    if (inFlightRef.current || !fragment.ok || launch === null || requestHandleRef.current === null) { return; }
    inFlightRef.current = true;
    const controller = new AbortController();
    photoAbortRef.current = controller;
    const handle = requestHandleRef.current;
    const context = { initData: launch, connectionId };
    const claims = registry.current;
    const generation = claims.generation;
    setBusyFileId(file.id);
    try {
      const claim = await acquirePhotoClaim(network, provider, context, handle, file.id, claims);
      if (claim === null || generation !== claims.generation) { return; }
      let reason: ReleaseReason = 'CLOSED';
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        const blob = await fetchPhoto(network, provider, context, handle, file, claim, signal);
        if (generation !== claims.generation) { return; }
        revokeOpenUrl();
        const url = URL.createObjectURL(blob);
        openUrlRef.current = url;
        setOpen({ fileId: file.id, url });
      } catch (failure) {
        if (failure instanceof SheetRequestError && failure.kind === 'CLAIM_FENCED') { reason = 'FENCED_ACK'; }
        throw failure;
      } finally {
        const pending = claims.take(claim.claimId);
        if (pending !== undefined) { await releaseTrackedClaims(network, provider, context, handle, [pending], reason); }
      }
    } catch {
      if (generation === claims.generation) {
        requestHandleRef.current = null;
        closePhoto();
        setState({ kind: 'UNAVAILABLE' });
      }
    } finally {
      if (photoAbortRef.current === controller) { photoAbortRef.current = null; }
      inFlightRef.current = false;
      setBusyFileId(null);
    }
  }, [closePhoto, connectionId, fragment.ok, launch, network, provider, revokeOpenUrl]);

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
