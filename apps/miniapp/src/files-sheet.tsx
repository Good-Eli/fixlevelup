import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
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
import { readInitData, readLocation, startParamFrom, startParamToFragment } from './webapp.js';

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
const MIN_ZOOM_SCALE = 1;
const MAX_ZOOM_SCALE = 4;
const ZOOM_STEP = 0.5;
const defaultSheetFetch: SheetFetch = (url, init) => globalThis.fetch(url, init);

function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM_SCALE, Math.max(MIN_ZOOM_SCALE, Math.round(scale * 100) / 100));
}

function pointerDistance(
  a: { readonly x: number; readonly y: number },
  b: { readonly x: number; readonly y: number },
): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function FilesSheet({ provider, fetchImpl, location, initData }: FilesSheetProps) {
  const network: SheetFetch = fetchImpl ?? defaultSheetFetch;
  const place = location ?? readLocation();
  // Q21: см. `readStartParam` — при кнопке `open_app` параметры шторки приходят
  // в `initData.start_param` либо в GET-параметре `WebAppStartParam`.
  //
  // MAX кладёт `initData` в ХЭШ адреса (`#WebAppData=…`), поэтому непустой хэш
  // ещё не значит, что во фрагменте есть параметры шторки: сначала пробуем
  // фрагмент, и только при отказе — стартовый параметр платформы.
  const fromHash = parseSheetFragment(place.hash, place.search, provider);
  const launch = initData === undefined ? readInitData(provider) : initData;
  const startParam = fromHash.ok ? null : startParamFrom(launch, place.search);
  const fragment = startParam === null
    ? fromHash
    : parseSheetFragment(`#${startParamToFragment(startParam)}`, place.search, provider);
  const actionToken = fragment.ok ? fragment.actionToken : '';
  const connectionId = fragment.ok ? fragment.connectionId : '';

  const [state, setState] = useState<GalleryState>(LOADING);
  const [open, setOpen] = useState<OpenPhoto | null>(null);
  const [zoomScale, setZoomScale] = useState<number>(MIN_ZOOM_SCALE);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);
  const registry = useRef<ClaimRegistry>(new ClaimRegistry());
  const requestHandleRef = useRef<string | null>(null);
  const openUrlRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const photoAbortRef = useRef<AbortController | null>(null);
  const activePointersRef = useRef<Map<number, { readonly x: number; readonly y: number }>>(new Map());
  const pinchStartRef = useRef<{ readonly distance: number; readonly scale: number } | null>(null);
  const zoomStageRef = useRef<HTMLDivElement | null>(null);

  const resetZoom = useCallback(() => {
    activePointersRef.current.clear();
    pinchStartRef.current = null;
    setZoomScale(MIN_ZOOM_SCALE);
  }, []);

  const zoomIn = useCallback(() => {
    setZoomScale((prev) => clampZoom(prev + ZOOM_STEP));
  }, []);

  const zoomOut = useCallback(() => {
    setZoomScale((prev) => clampZoom(prev - ZOOM_STEP));
  }, []);

  const toggleDoubleTapZoom = useCallback(() => {
    setZoomScale((prev) => (prev > MIN_ZOOM_SCALE ? MIN_ZOOM_SCALE : 2));
  }, []);

  const handleStagePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
    }
    activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (activePointersRef.current.size === 2) {
      const [first, second] = [...activePointersRef.current.values()];
      if (first && second) {
        const distance = pointerDistance(first, second);
        if (distance > 0) {
          pinchStartRef.current = { distance, scale: zoomScale };
        }
      }
    }
  }, [zoomScale]);

  const handleStagePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(event.pointerId)) { return; }
    activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const start = pinchStartRef.current;
    if (start !== null && activePointersRef.current.size === 2) {
      const [first, second] = [...activePointersRef.current.values()];
      if (first && second) {
        const currentDistance = pointerDistance(first, second);
        if (currentDistance > 0) {
          setZoomScale(clampZoom(start.scale * (currentDistance / start.distance)));
        }
      }
    }
  }, []);

  const handleStagePointerEnd = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (typeof event.currentTarget.releasePointerCapture === 'function') {
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* not captured */ }
    }
    activePointersRef.current.delete(event.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
  }, []);

  useEffect(() => {
    const el = zoomStageRef.current;
    if (el === null) { return undefined; }
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey || event.deltaY === 0) { return; }
      event.preventDefault();
      setZoomScale((prev) => clampZoom(prev + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); };
  }, [open]);

  const revokeOpenUrl = useCallback(() => {
    const current = openUrlRef.current;
    if (current !== null) {
      URL.revokeObjectURL(current);
      openUrlRef.current = null;
    }
  }, []);

  const closePhoto = useCallback(() => {
    revokeOpenUrl();
    resetZoom();
    setOpen(null);
  }, [resetZoom, revokeOpenUrl]);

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
        resetZoom();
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
  }, [closePhoto, connectionId, fragment.ok, launch, network, provider, resetZoom, revokeOpenUrl]);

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
                    <div
                      ref={zoomStageRef}
                      className="photo-zoom-stage"
                      data-testid="photo-zoom-stage"
                      data-zoom-scale={String(zoomScale)}
                      data-zoomed={zoomScale > MIN_ZOOM_SCALE ? 'true' : 'false'}
                      onDoubleClick={toggleDoubleTapZoom}
                      onPointerDown={handleStagePointerDown}
                      onPointerMove={handleStagePointerMove}
                      onPointerUp={handleStagePointerEnd}
                      onPointerCancel={handleStagePointerEnd}
                    >
                      <img
                        src={open.url}
                        alt={`Фото ${String(index + 1)} из ${String(state.files.length)}`}
                        style={{ transform: `scale(${String(zoomScale)})` }}
                      />
                    </div>
                    <div className="photo-zoom-toolbar" role="group" aria-label="Масштаб фотографии">
                      <button type="button" aria-label="Уменьшить" disabled={zoomScale <= MIN_ZOOM_SCALE} onClick={zoomOut}>−</button>
                      <button type="button" aria-label="Сбросить масштаб" disabled={zoomScale === MIN_ZOOM_SCALE} onClick={resetZoom}>
                        {String(Math.round(zoomScale * 100))}%
                      </button>
                      <button type="button" aria-label="Увеличить" disabled={zoomScale >= MAX_ZOOM_SCALE} onClick={zoomIn}>+</button>
                      <button type="button" onClick={closePhoto}>{SHEET_TEXT.hide}</button>
                    </div>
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
