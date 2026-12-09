import { useEffect } from 'react';
import { App } from './App.js';
import { FilesSheet } from './files-sheet.js';
import { RequestSheet } from './request-sheet.js';
import { resolveSheetRoute, SHEET_TEXT } from './sheet-protocol.js';
import { VkDiagSheet } from './vk-diag-sheet.js';
import { applyPlatformTheme, readyPlatformSheet } from './webapp.js';

/**
 * D113: оболочка Mini App. Технический стенд P01 (`App`) рендерится **только** на `/`
 * без изменений; клиентские шторки монтируются исключительно на `/tg/files`,
 * `/max/files` и `/max/request`. SPA-fallback Vite отдаёт тот же `index.html`, поэтому
 * путь определяется через `window.location.pathname`.
 */
export function MiniAppShell({ pathname }: { readonly pathname?: string }) {
  const route = resolveSheetRoute(pathname ?? currentPath());
  const routeKind = route.kind;
  const routeProvider = route.kind === 'FILES' || route.kind === 'REQUEST' ? route.provider : null;

  useEffect(() => {
    if (routeKind === 'FILES') { document.title = SHEET_TEXT.filesTitle; }
    if (routeKind === 'REQUEST') { document.title = SHEET_TEXT.requestTitle; }
    if (routeKind === 'VK_DIAG') { document.title = SHEET_TEXT.vkDiagTitle; }
    if (routeProvider !== null) {
      readyPlatformSheet(routeProvider);
      return applyPlatformTheme(routeProvider);
    }
    // Диагностике VK тоже нужен `VKWebAppInit`, иначе мост не отвечает.
    if (routeKind === 'VK_DIAG') { readyPlatformSheet('vk'); }
    return undefined;
  }, [routeKind, routeProvider]);

  switch (route.kind) {
    case 'FOUNDATION': return <App />;
    case 'FILES': return <FilesSheet provider={route.provider} />;
    case 'REQUEST': return <RequestSheet />;
    case 'VK_DIAG': return <VkDiagSheet />;
    case 'UNKNOWN':
      return (
        <main>
          <h1>{SHEET_TEXT.notFoundTitle}</h1>
          <p>{SHEET_TEXT.notFoundText}</p>
        </main>
      );
  }
}

function currentPath(): string {
  return typeof window === 'undefined' ? '/' : window.location.pathname;
}
