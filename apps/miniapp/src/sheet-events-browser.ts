/**
 * P07-ADAPTER-CORE · D113: браузерные target-ы событий для `installSheetLifecycle`.
 *
 * Единственный модуль шторки, которому нужны DOM-типы: он подключается только из
 * компонентов (`files-sheet.tsx`), поэтому чистые протокол/клиент/события остаются
 * проверяемыми в Node без jsdom.
 */
import type { LifecycleTarget } from './sheet-events.js';

export interface BrowserLifecycleTargets {
  readonly windowTarget: LifecycleTarget;
  readonly documentTarget: LifecycleTarget;
  readonly hidden: () => boolean;
}

export function browserLifecycleTargets(): BrowserLifecycleTargets {
  return {
    windowTarget: {
      addEventListener: (type, listener) => { window.addEventListener(type, listener); },
      removeEventListener: (type, listener) => { window.removeEventListener(type, listener); },
    },
    documentTarget: {
      addEventListener: (type, listener) => { document.addEventListener(type, listener); },
      removeEventListener: (type, listener) => { document.removeEventListener(type, listener); },
    },
    hidden: () => document.visibilityState === 'hidden',
  };
}
