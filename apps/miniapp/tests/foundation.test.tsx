import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ESLint } from 'eslint';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { MiniAppShell } from '../src/shell.js';
import {
  SHEET_TEXT, decodeContactResult, initDataHeader, parseContactFragment, parseSheetFragment, readContactOutcome,
  resolveSheetRoute,
} from '../src/sheet-protocol.js';
import {
  closePlatformSheet, loadSheetBridge, platformBridge, readInitData, readPlatformTheme, readyPlatformSheet,
  requestPlatformContact,
} from '../src/webapp.js';
import { installSheetLifecycle } from '../src/sheet-events.js';
import { fetchPhoto, submitMaxContact } from '../src/sheet-client.js';

const root = resolve(import.meta.dirname, '../../..');
const appRoot = resolve(root, 'apps/miniapp');

function filesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') { return []; }
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

function source(path: string): string {
  return readFileSync(resolve(appRoot, path), 'utf8');
}

const INTERACTIVE = /<(?:form|input|textarea|select|button|a)\b/giu;

describe('Mini App foundation', () => {
  it('uses the SDK of the mounted sheet and leaves P01 independent of platform scripts', async () => {
    const install = vi.fn<(url: string) => Promise<void>>().mockResolvedValue();
    await loadSheetBridge('/', install);
    await loadSheetBridge('/other', install);
    expect(install).not.toHaveBeenCalled();
    await loadSheetBridge('/tg/files', install);
    await loadSheetBridge('/max/request', install);
    await loadSheetBridge('/vk/files', install);
    expect(install.mock.calls).toEqual([
      ['https://telegram.org/js/telegram-web-app.js?65'], ['https://st.max.ru/js/max-web-app.js'],
    ]);
    expect(readyPlatformSheet('vk')).toBe(false);
    expect(readInitData('vk')).toBeNull();
    expect(initDataHeader('vk')).toBe('X-Vk-Launch-Params');
  });

  it('reads VK launch params from window.location.search, dispatches VKWebAppInit and never falls back to window.WebApp', async () => {
    const validSearch = '?vk_app_id=51900001&vk_user_id=991122&vk_ts=1765022400&sign=abcdef123456';
    const maxBridge = {
      initData: 'max-init-data-fixture-value-1234',
      ready: vi.fn(),
      requestContact: vi.fn(),
      close: vi.fn(),
      colorScheme: 'dark',
      themeParams: { bg_color: '#101010' },
    };
    const androidInit = vi.fn();
    const webkitInit = vi.fn();
    const parentPost = vi.fn();
    try {
      const mockWindow: Record<string, unknown> = {
        location: { pathname: '/vk/files', hash: '#ui=tok-1&c=conn-1', search: validSearch },
        WebApp: maxBridge,
        AndroidBridge: { VKWebAppInit: androidInit },
      };
      mockWindow['parent'] = mockWindow;
      vi.stubGlobal('window', mockWindow);

      expect(readInitData('vk')).toBe(validSearch.slice(1));
      expect(platformBridge('max')).toBe(maxBridge);
      expect(platformBridge('vk')).toBeNull();
      expect(readPlatformTheme('vk')).toBeNull();
      expect(closePlatformSheet('vk')).toBe(false);
      await expect(requestPlatformContact('vk')).resolves.toEqual({ kind: 'UNSUPPORTED' });
      expect(readyPlatformSheet('vk')).toBe(true);
      expect(androidInit).toHaveBeenCalledWith('{}');

      delete mockWindow['AndroidBridge'];
      mockWindow['webkit'] = { messageHandlers: { VKWebAppInit: { postMessage: webkitInit } } };
      expect(readyPlatformSheet('vk')).toBe(true);
      expect(webkitInit).toHaveBeenCalledWith({});

      delete mockWindow['webkit'];
      mockWindow['parent'] = { postMessage: parentPost };
      expect(readyPlatformSheet('vk')).toBe(true);
      expect(parentPost).toHaveBeenCalledWith({ handler: 'VKWebAppInit', params: {}, type: 'vk-connect' }, '*');

      mockWindow['parent'] = mockWindow;
      mockWindow['location'] = { pathname: '/vk/files', hash: '', search: '?short=1' };
      expect(readInitData('vk')).toBeNull();
      expect(readyPlatformSheet('vk')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('decodes the direct contact returned by MAX Bridge and submits contact safely', async () => {
    const payload = { authDate: '1796450000', phone: '+70000000001', hash: '0'.repeat(64) };
    expect(readContactOutcome(payload)).toEqual({ kind: 'CONFIRMED', payload });
    expect(readContactOutcome({ error: { code: 'client.request_phone.user_refused_provide_phone_number' } }))
      .toEqual({ kind: 'REFUSED' });
    expect(readContactOutcome({ code: 'client.request_phone.user_refused_provide_phone_number' }))
      .toEqual({ kind: 'REFUSED' });
    expect(readContactOutcome({ error: { code: 'client.request_phone.request_error' } }))
      .toEqual({ kind: 'FAILED' });
    expect(readyPlatformSheet('max')).toBe(false);
    expect(SHEET_TEXT.requestSending).toBe('Отправляем номер…');
    expect(decodeContactResult({}, 200)).toEqual({ kind: 'SENT' });
    expect(decodeContactResult({ code: 'CONTACT_REFUSED' }, 422)).toEqual({ kind: 'REFUSED' });
    expect(decodeContactResult({ code: 'OTHER' }, 500)).toEqual({ kind: 'FAILED' });
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const okFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(submitMaxContact(okFetch, { connectionId, initData: 'synthetic-max-init' }, payload))
      .resolves.toEqual({ kind: 'SENT' });
    expect(okFetch.mock.calls[0]?.[0]).toBe(`/api/v1/channels/max/miniapp/contact/${connectionId}`);
    expect(source('src/files-sheet.tsx')).not.toContain('fetchImpl ?? globalThis.fetch');
    expect(source('src/request-sheet.tsx')).not.toContain('fetchImpl ?? globalThis.fetch');
  });

  it('releases claims after each hide cycle even when the mini app remains open', () => {
    const windowTarget = new EventTarget();
    const documentTarget = new EventTarget();
    const onHide = vi.fn();
    let hidden = true;
    const unsubscribe = installSheetLifecycle({ windowTarget, documentTarget, hidden: () => hidden, onHide });
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    windowTarget.dispatchEvent(new Event('pagehide'));
    hidden = false;
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    hidden = true;
    documentTarget.dispatchEvent(new Event('visibilitychange'));
    expect(onHide).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('uses the sheet parameters alongside the fragment parameters added by the native clients', () => {
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const actionToken = 'sheet-action-token-01';
    const telegramLaunch = `tgWebAppData=${'fixture'.repeat(20)}&tgWebAppVersion=9.1`;
    const maxLaunch = `WebAppData=${'fixture'.repeat(20)}&WebAppPlatform=android`;
    expect(parseSheetFragment(`#ui=${actionToken}&c=${connectionId}&${telegramLaunch}`, '', 'telegram'))
      .toEqual({ ok: true, connectionId, actionToken });
    expect(parseSheetFragment(`#ui=${actionToken}&c=${connectionId}`, '?vk_app_id=51900001&vk_user_id=123&sign=abc', 'vk'))
      .toEqual({ ok: true, connectionId, actionToken });
    expect(parseSheetFragment(`#ui=${actionToken}&c=${connectionId}&WebAppData=1`, '', 'vk'))
      .toEqual({ ok: false, reason: 'FRAGMENT_MALFORMED' });
    expect(parseContactFragment(`#c=${connectionId}&${maxLaunch}`)).toEqual({ ok: true, connectionId });
  });

  it('fetches the claimed photo through the sheet client and validates its metadata', async () => {
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const file = { id: '55555555-5555-4555-8555-555555555555', mime: 'image/png', bytes: 3 } as const;
    const claim = { claimId: '66666666-6666-4666-8666-666666666666', claimSecret: 'opaque-fixture-value',
      issueGeneration: 1, expiresAt: '2026-12-06T15:00:00.000Z' };
    const context = { connectionId, initData: 'synthetic-init-data' };
    const body = new Blob(['png'], { type: 'image/png' });
    const network = vi.fn().mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response(new Blob(['pdf'], { type: 'application/pdf' })));
    await expect(fetchPhoto(network, 'max', context, 'fixture-handle', file, claim)).resolves.toEqual(body);
    expect(network.mock.calls[0]?.[0]).toContain(`/${claim.claimId}/content`);
    await expect(fetchPhoto(network, 'max', context, 'fixture-handle', file, claim)).rejects.toMatchObject({ kind: 'DECODE' });
  });

  it('renders technical React markup, not staff business functionality', () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain('miniapp-foundation-ok');
    expect(html).toContain('<main>');
    expect(html).toContain('Техническая проверка Mini App');
    expect(html.match(INTERACTIVE) ?? []).toEqual([]);
  });

  it('keeps the P01 stand on "/" and mounts channel sheets only on allowed paths', () => {
    // `/` остаётся неизменным техническим стендом P01 (AC-P0-3): ноль интерактивных
    // тегов и ноль ссылок, чтобы packages/browser-tooling/tests/technical.spec.ts
    // и apps/miniapp/tests/preview.test.ts оставались полностью зелёными.
    const foundation = renderToStaticMarkup(<MiniAppShell pathname="/" />);
    expect(foundation).toBe(renderToStaticMarkup(<App />));
    expect(foundation.match(INTERACTIVE) ?? []).toEqual([]);
    expect(foundation).not.toContain('href=');

    expect(resolveSheetRoute('/')).toEqual({ kind: 'FOUNDATION' });
    expect(resolveSheetRoute('')).toEqual({ kind: 'FOUNDATION' });
    expect(resolveSheetRoute('/tg/files')).toEqual({ kind: 'FILES', provider: 'telegram' });
    expect(resolveSheetRoute('/tg/files/')).toEqual({ kind: 'FILES', provider: 'telegram' });
    expect(resolveSheetRoute('/max/files')).toEqual({ kind: 'FILES', provider: 'max' });
    expect(resolveSheetRoute('/max/request')).toEqual({ kind: 'REQUEST', provider: 'max' });
    expect(resolveSheetRoute('/vk/files')).toEqual({ kind: 'FILES', provider: 'vk' });
    expect(resolveSheetRoute('/vk/files/')).toEqual({ kind: 'FILES', provider: 'vk' });
    for (const other of ['/tg', '/max', '/vk', '/tg/request', '/vk/request', '/max/files/x', '/vk/files/x', '/crm', '/tg/files2']) {
      expect(resolveSheetRoute(other), other).toEqual({ kind: 'UNKNOWN' });
    }
  });

  it('renders a neutral not-found screen instead of mounting a sheet on a foreign path', () => {
    const markup = renderToStaticMarkup(<MiniAppShell pathname="/crm/access" />);
    expect(markup).toContain('Страница не найдена');
    expect(markup).not.toContain('miniapp-foundation-ok');
    expect(markup).not.toContain('sheet-photo');
  });

  it('builds JS assets without server packages, env canary or source maps', () => {
    const files = filesIn(resolve(appRoot, 'dist'));
    expect(files.some((path) => path.endsWith('.js'))).toBe(true);
    expect(files.some((path) => path.endsWith('.map'))).toBe(false);
    for (const path of files) {
      const text = readFileSync(path, 'utf8');
      expect(text).not.toContain('synthetic-miniapp-server-secret');
      expect(text).not.toContain('@prisma/client');
      expect(text).not.toContain('@nestjs/core');
    }
    const js = files.filter((path) => path.endsWith('.js')).map((path) => readFileSync(path, 'utf8')).join('\n');
    expect(js).toContain('miniapp-foundation-ok');
    // §2.8.4 п.1: снят только запрет на `Telegram.WebApp` для клиентских маршрутов шторок —
    // платформенный мост живёт в отдельном модуле и не попадает на стенд `/`.
    expect(js).toContain('X-Telegram-Init-Data');
    // Минифицированный бандл строит путь шаблоном: проверяем базовый префикс 5-го маршрута.
    expect(js).toContain('/api/v1/channels/');
    expect(js).toContain('/miniapp/files');
    expect(js).toContain('keepalive');
    expect(readFileSync(resolve(appRoot, 'dist/index.html'), 'utf8')).toContain('noindex');
  });

  it('keeps the P01 stand free of the platform bridge while sheets read it only on their routes', () => {
    // Технический стенд P01 не читает платформенный мост и не содержит initData.
    // (Слово «Telegram» в тексте стенда — часть неизменного P01-сообщения.)
    const app = source('src/App.tsx');
    expect(app).not.toContain('WebApp');
    expect(app).not.toContain('initData');
    expect(app).not.toContain('window');
    expect(app.match(INTERACTIVE) ?? []).toEqual([]);
    // Мост читается только в модуле шторок и только на клиентских маршрутах.
    const bridge = source('src/webapp.ts');
    expect(bridge).toContain("globalValue('Telegram')");
    expect(bridge).toContain("globalValue('WebApp')");
    expect(bridge).toContain('initData');
    const shell = source('src/shell.tsx');
    expect(shell).toContain("case 'FOUNDATION': return <App />;");
    expect(shell).toContain('<FilesSheet provider={route.provider} />');
    expect(shell).toContain('<RequestSheet />');
    // fragment — единственный транспорт токена: query-строка не разбирается как источник.
    const protocol = source('src/sheet-protocol.ts');
    expect(protocol).toContain("FORBIDDEN_QUERY_KEYS = ['requestHandle', 'requestId', 'initData'");
    expect(protocol).toContain('SHEET_FRAGMENT_LIMIT = 80');
    // keepalive-release активного claim при закрытии/сворачивании шторки.
    expect(source('src/sheet-client.ts')).toContain('keepalive: true');
    expect(source('src/sheet-events.ts')).toContain("'pagehide'");
    expect(source('src/sheet-events.ts')).toContain("'visibilitychange'");
    // D113: палитра WebApp.themeParams и жесты/кнопки зума галереи фотографий.
    expect(bridge).toContain('themeParams');
    expect(bridge).toContain('applyPlatformTheme');
    expect(shell).toContain('applyPlatformTheme(routeProvider)');
    const filesSheet = source('src/files-sheet.tsx');
    expect(filesSheet).toContain('photo-zoom-stage');
    expect(filesSheet).toContain('photo-zoom-toolbar');
    expect(filesSheet).toContain('onPointerDown');
    expect(filesSheet).toContain('onDoubleClick');
  });

  it('keeps the frozen dependency set: no new packages and an untouched lockfile contract', () => {
    const pkg = JSON.parse(source('package.json')) as {
      dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
    };
    // Состав из P01-01.4 не расширяется: шторки D113 используют только React/Vite.
    expect(pkg.dependencies).toEqual({ react: '19.3.1', 'react-dom': '19.3.1' });
    expect(pkg.devDependencies).toEqual({
      '@fixlevelup/tooling': 'workspace:*', '@types/react': '19.3.0', '@types/react-dom': '19.3.0',
      '@vitejs/plugin-react': '6.3.0', vite: '8.3.8',
    });
    // pnpm-lock.yaml заморожен: новый пакет не мог появиться без правки lock-файла.
    const lock = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
    expect(lock).toContain('apps/miniapp:');
  });

  it('rejects server globals/imports in browser source while accepting DOM access', async () => {
    const eslint = new ESLint({ cwd: root });
    const filePath = resolve(appRoot, 'src/main.tsx');
    const invalid = await eslint.lintText('import fs from "node:fs";\nprocess.cwd();\nexport { fs };\n', { filePath });
    const rules = invalid.flatMap((result) => result.messages.map((message) => message.ruleId));
    expect(rules).toContain('no-restricted-imports');
    expect(rules).toContain('no-restricted-globals');
    const bare = await eslint.lintText('import fs from "fs";\nexport { fs };\n', { filePath });
    expect(bare.flatMap((result) => result.messages.map((message) => message.ruleId)))
      .toContain('no-restricted-imports');
    // Запрет импортов `**/api/**` (серверные модули адаптеров) остаётся в силе.
    const api = await eslint.lintText('import { x } from "../../api/channels/admin/index.js";\nexport { x };\n', { filePath });
    expect(api.flatMap((result) => result.messages.map((message) => message.ruleId)))
      .toContain('no-restricted-imports');
    const valid = await eslint.lintText('export const root = document.getElementById("root");\n', { filePath });
    expect(valid.flatMap((result) => result.messages)).toEqual([]);
  });

  it('keeps new source/config/docs files UTF-8 LF', () => {
    const files = filesIn(appRoot).filter((path) => !/[\\/](?:node_modules|dist)[\\/]/.test(path));
    for (const path of files) {
      if (path.endsWith('.tsbuildinfo')) { continue; }
      const text = readFileSync(path, 'utf8');
      expect(text, path).not.toContain('\r');
      expect(text.charCodeAt(0), path).not.toBe(0xfeff);
      expect(text.endsWith('\n'), path).toBe(true);
    }
  });
});
