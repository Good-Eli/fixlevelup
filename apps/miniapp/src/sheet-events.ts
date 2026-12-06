/**
 * P07-ADAPTER-CORE · D113: освобождение активного claim при `pagehide` / `visibilitychange`.
 *
 * Целевые объекты событий инжектируются структурно (`window` и `document` в браузере),
 * поэтому поведение проверяется без jsdom: достаточно фейкового target-а.
 */

export interface LifecycleTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface SheetLifecycleOptions {
  readonly windowTarget: LifecycleTarget;
  readonly documentTarget: LifecycleTarget;
  /** `document.visibilityState === 'hidden'`; вне браузера — `true` (fail-safe). */
  readonly hidden: () => boolean;
  /** Освобождение активных claim-ов один раз на каждый цикл скрытия. */
  readonly onHide: () => void;
}

/**
 * Подписка на закрытие/сворачивание шторки. Возвращает функцию отписки; повторные
 * события (`pagehide` + `visibilitychange`) не дублируют освобождение грантов.
 */
export function installSheetLifecycle(options: SheetLifecycleOptions): () => void {
  let closed = false;
  const close = (): void => {
    if (closed) { return; }
    closed = true;
    options.onHide();
  };
  const onPageHide = (): void => { close(); };
  const onVisibilityChange = (): void => {
    if (options.hidden()) { close(); }
    else { closed = false; }
  };
  options.windowTarget.addEventListener('pagehide', onPageHide);
  options.documentTarget.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    options.windowTarget.removeEventListener('pagehide', onPageHide);
    options.documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
