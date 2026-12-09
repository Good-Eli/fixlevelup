import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ESLint } from 'eslint';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { MiniAppShell } from '../src/shell.js';
import {
  SHEET_TEXT, decodeContactResult, decodeLaunchContext, initDataHeader, parseContactFragment, parseSheetFragment,
  readContactOutcome, resolveSheetRoute,
} from '../src/sheet-protocol.js';
import {
  closePlatformSheet, loadSheetBridge, platformBridge, readInitData, readPlatformTheme, readStartParam,
  readyPlatformSheet, requestPlatformContact, startParamFrom, startParamToFragment,
} from '../src/webapp.js';
import { installSheetLifecycle } from '../src/sheet-events.js';
import { fetchPhoto, submitMaxContact } from '../src/sheet-client.js';
import {
  describeVkPhoneResult, detectVkTransport, readVkClientVersionResult, readVkPhoneFailure, readVkPhoneResult,
  requestVkClientVersion, requestVkPhoneNumber,
} from '../src/vk-bridge.js';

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
      .toMatchObject({ kind: 'FAILED' });
    // Код клиента сохраняется для диагностики на экране: без него не отличить
    // «сбой сети» от «клиент не поддерживает запрос».
    expect(readContactOutcome({ error: { code: 'client.request_phone.request_error' } }))
      .toEqual({ kind: 'FAILED', code: 'client.request_phone.request_error' });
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

describe('P07-MAX · Q21 · доставка стартового параметра шторки', () => {
  const CONNECTION = 'd04079e5-c8b0-408c-b30a-56eeeb0c4a2a';

  // Живая проверка 09.12.2026: MAX открывает `/max/app?WebAppStartParam=c_<uuid>`
  // в WebView (`Mozilla/5.0 (Linux; Android 10; K; wv)`). `initData` в этот
  // момент может быть ещё не готов, поэтому GET-параметр — не резерв, а
  // основной канал на первом кадре.
  it('читает WebAppStartParam из query, когда initData недоступна', () => {
    expect(readStartParam('max', `?WebAppStartParam=c_${CONNECTION}`)).toBe(`c_${CONNECTION}`);
  });

  it('принимает оба формата платформы из query', () => {
    const token = 'A'.repeat(22);
    expect(readStartParam('max', `?WebAppStartParam=ui_${token}_c_${CONNECTION}`))
      .toBe(`ui_${token}_c_${CONNECTION}`);
  });

  it('не расширяет допустимый набор символов', () => {
    // `payload` кнопки ограничен `[A-Za-z0-9_-]`; всё остальное — не наш параметр.
    expect(readStartParam('max', '?WebAppStartParam=c%3Cscript%3E')).toBeNull();
    expect(readStartParam('max', '?WebAppStartParam=')).toBeNull();
    expect(readStartParam('max', `?WebAppStartParam=${'a'.repeat(201)}`)).toBeNull();
    expect(readStartParam('max', '?Other=x')).toBeNull();
  });

  it('переводит параметр в тот же фрагмент, что разбирает протокол шторки', () => {
    const startParam = readStartParam('max', `?WebAppStartParam=c_${CONNECTION}`);
    expect(startParam).not.toBeNull();
    const fragment = parseContactFragment(`#${startParamToFragment(startParam ?? '')}`, '');
    expect(fragment.ok).toBe(true);
    expect(fragment.ok ? fragment.connectionId : '').toBe(CONNECTION);
  });

  // Реальный дефект 09.12.2026 (веб-клиент и Android WebView): MAX кладёт
  // `initData` в ХЭШ адреса (`#WebAppData=…`). Проверка «хэш пуст» давала
  // `false`, стартовый параметр не читался вовсе, и шторка показывала
  // «Подтверждение через шторку сейчас недоступно», не сделав ни одного
  // сетевого запроса.
  it('читает start_param из initData, даже когда хэш занят WebAppData', () => {
    const initData = `query_id=AAH1&user=%7B%22id%22%3A1%7D&start_param=c_${CONNECTION}&auth_date=1796800000`;
    const hash = `#WebAppData=${encodeURIComponent(initData)}`;
    expect(hash.length).toBeGreaterThan(0);

    // Фрагмент адреса параметров шторки не несёт — разбор обязан отказать.
    expect(parseContactFragment(hash, '').ok).toBe(false);

    // А стартовый параметр из той же строки запуска — обязан дать connectionId.
    const startParam = startParamFrom(initData, '');
    expect(startParam).toBe(`c_${CONNECTION}`);
    const fragment = parseContactFragment(`#${startParamToFragment(startParam ?? '')}`, '');
    expect(fragment.ok).toBe(true);
    expect(fragment.ok ? fragment.connectionId : '').toBe(CONNECTION);
  });

  it('не зависит от глобалов: разбирает переданную строку запуска', () => {
    // Компоненты шторок принимают `initData` инъекцией; разбор не должен
    // требовать `window.WebApp`, иначе тест и продакшн расходятся.
    expect(startParamFrom(null, '')).toBeNull();
    expect(startParamFrom('', '')).toBeNull();
    expect(startParamFrom(`start_param=ui_${'B'.repeat(22)}_c_${CONNECTION}`, ''))
      .toBe(`ui_${'B'.repeat(22)}_c_${CONNECTION}`);
  });
});

describe('P07-MAX · определение подключения по initData (вход из кнопки бота)', () => {
  const CONNECTION = 'd04079e5-c8b0-408c-b30a-56eeeb0c4a2a';

  // Живая проверка 09.12.2026: у бота MAX есть СВОЯ кнопка запуска мини-приложения,
  // она открывает `/max/app` без `?startapp=`. `query` пуст, `start_param` в
  // `initData` нет, но `initData` подписан токеном бота — подключение определяется
  // на сервере.
  it('разбирает успешный ответ и приводит UUID к нижнему регистру', () => {
    const decoded = decodeLaunchContext(
      { ok: true, connectionId: CONNECTION.toUpperCase(), subject: '17393729' },
      200,
    );
    expect(decoded).toEqual({ connectionId: CONNECTION, subject: '17393729' });
  });

  it('принимает конверт data и терпит отсутствие subject', () => {
    expect(decodeLaunchContext({ data: { connectionId: CONNECTION } }, 200))
      .toEqual({ connectionId: CONNECTION, subject: '' });
  });

  it('отказывает на любой не-200 и на невалидный UUID', () => {
    expect(decodeLaunchContext({ ok: true, connectionId: CONNECTION }, 404)).toBeNull();
    expect(decodeLaunchContext({ ok: true, connectionId: CONNECTION }, 401)).toBeNull();
    expect(decodeLaunchContext({ ok: true, connectionId: 'not-a-uuid' }, 200)).toBeNull();
    expect(decodeLaunchContext({ ok: true }, 200)).toBeNull();
    expect(decodeLaunchContext(null, 200)).toBeNull();
  });

  it('не доверяет клиенту: подключение приходит только из ответа сервера', () => {
    // Даже если в теле окажется лишнее, разбор берёт ровно `connectionId`.
    const decoded = decodeLaunchContext(
      { ok: true, connectionId: CONNECTION, connection_id: 'evil', extra: 'x' },
      200,
    );
    expect(decoded?.connectionId).toBe(CONNECTION);
  });
});

describe('P07-VK · Q22 · разбор ответа VKWebAppGetPhoneNumber', () => {
  // VK-L5 требует зафиксировать имена полей на 4 платформах: `is_verified` на
  // iOS/Android против `isValid` на Web/`m.vk.ru`. Подпись `sign` НЕ покрывает
  // этот булев признак, поэтому оба имени сохраняются как есть.
  it('принимает оба имени признака верификации', () => {
    const ios = readVkPhoneResult({
      phone_number: '79001234567', sign: 'A'.repeat(43), is_verified: true,
    });
    expect(ios).toEqual({
      phoneNumber: '79001234567', sign: 'A'.repeat(43), isVerified: true, isValid: null,
    });

    const web = readVkPhoneResult({
      phone_number: '79001234567', sign: 'A'.repeat(43), isValid: true,
    });
    expect(web).toEqual({
      phoneNumber: '79001234567', sign: 'A'.repeat(43), isVerified: null, isValid: true,
    });
  });

  it('требует номер и подпись: без них результата нет', () => {
    expect(readVkPhoneResult({ phone_number: '79001234567' })).toBeNull();
    expect(readVkPhoneResult({ sign: 'A'.repeat(43) })).toBeNull();
    expect(readVkPhoneResult({ phone_number: '', sign: 'A'.repeat(43) })).toBeNull();
    expect(readVkPhoneResult(null)).toBeNull();
    expect(readVkPhoneResult('string')).toBeNull();
  });

  it('разбирает код ошибки и не пропускает мусор в текст', () => {
    expect(readVkPhoneFailure({ error_data: { error_code: 4, error_reason: 'User denied' } })).toBe('4');
    expect(readVkPhoneFailure({ error_data: { error_reason: 'user_denied' } })).toBe('user_denied');
    expect(readVkPhoneFailure({ error_data: { error_reason: 'плохой <script>' } })).toBe('unknown');
    expect(readVkPhoneFailure(null)).toBe('unknown');
  });

  it('описывает форму ответа БЕЗ значений: только имена и типы', () => {
    const shape = describeVkPhoneResult({
      phone_number: '79001234567', sign: 'A'.repeat(43), is_verified: true,
    });
    expect(shape?.fields).toEqual([
      'phone_number: string(11)', 'sign: string(43)', 'is_verified: boolean',
    ]);
    expect(shape?.hasSign).toBe(true);
    expect(shape?.hasIsVerified).toBe(true);
    expect(shape?.hasIsValid).toBe(false);
    expect(shape?.phoneLength).toBe(11);
    // Ни номер, ни подпись не попадают в описание.
    expect(JSON.stringify(shape)).not.toContain('79001234567');
    expect(JSON.stringify(shape)).not.toContain('A'.repeat(43));
  });

  it('маршрут /vk/diag разрешён и не конфликтует со шторками', () => {
    expect(resolveSheetRoute('/vk/diag')).toEqual({ kind: 'VK_DIAG' });
    expect(resolveSheetRoute('/vk/diag/')).toEqual({ kind: 'VK_DIAG' });
    expect(resolveSheetRoute('/vk/files')).toEqual({ kind: 'FILES', provider: 'vk' });
  });

  it('адрес из настроек VK Mini App отдаёт экран, а не «не найдено»', () => {
    expect(resolveSheetRoute('/vk/app')).toEqual({ kind: 'VK_DIAG' });
    expect(resolveSheetRoute('/vk/app/')).toEqual({ kind: 'VK_DIAG' });
    // `/vk/request` зарезервирован под настоящий экран заявки Среза 2
    // (`P07-VK-ACTIVE`), поэтому диагностикой он намеренно НЕ становится.
    expect(resolveSheetRoute('/vk/request')).toEqual({ kind: 'UNKNOWN' });
    // Посторонние пути по-прежнему не открываются.
    expect(resolveSheetRoute('/vk/anything')).toEqual({ kind: 'UNKNOWN' });
  });
});

describe('P07-VK · Q22 · транспорт моста и получение ответа на телефоне', () => {
  interface FakeBridgeWindow {
    readonly listeners: Map<string, ((event: unknown) => void)[]>;
    parent?: unknown;
    AndroidBridge?: unknown;
    webkit?: unknown;
    addEventListener: (type: string, listener: (event: unknown) => void) => void;
    removeEventListener: (type: string, listener: (event: unknown) => void) => void;
  }

  function makeWindow(): FakeBridgeWindow {
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const win: FakeBridgeWindow = {
      listeners,
      addEventListener: (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener: (type, listener) => {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((item) => item !== listener));
      },
    };
    win.parent = win;
    return win;
  }

  function emit(win: FakeBridgeWindow, type: string, event: unknown): void {
    for (const listener of win.listeners.get(type) ?? []) { listener(event); }
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it('определяет транспорт по тем же правилам, что официальный vk-bridge', () => {
    const android = makeWindow();
    android.AndroidBridge = { VKWebAppInit: () => undefined };
    vi.stubGlobal('window', android);
    expect(detectVkTransport()).toBe('android');

    const ios = makeWindow();
    ios.webkit = { messageHandlers: { VKWebAppClose: { postMessage: () => undefined } } };
    vi.stubGlobal('window', ios);
    expect(detectVkTransport()).toBe('ios');

    const web = makeWindow();
    vi.stubGlobal('window', web);
    expect(detectVkTransport()).toBe('web');
  });

  it('на Android шлёт через AndroidBridge и ловит ответ в VKWebAppEvent', async () => {
    // Регрессия: раньше слушали только `message`, поэтому нативный клиент
    // подтверждал номер, а шторка «отваливалась по таймауту».
    const win = makeWindow();
    const sent: string[] = [];
    win.AndroidBridge = {
      VKWebAppGetPhoneNumber: (arg: string) => { sent.push(arg); },
    };
    vi.stubGlobal('window', win);

    const pending = requestVkPhoneNumber();
    expect(sent).toEqual(['{}']);
    expect(detectVkTransport()).toBe('android');

    // Нативные клиенты присылают DOM-событие с `detail`, а не `data`.
    emit(win, 'VKWebAppEvent', {
      detail: {
        type: 'VKWebAppGetPhoneNumberResult',
        data: { phone_number: '79001234567', sign: 'S'.repeat(43), is_verified: true },
      },
    });
    await expect(pending).resolves.toEqual({
      kind: 'OK',
      result: { phoneNumber: '79001234567', sign: 'S'.repeat(43), isVerified: true, isValid: null },
    });
  });

  it('в web шлёт в parent.postMessage и ловит ответ в message', async () => {
    const win = makeWindow();
    const posted: unknown[] = [];
    win.parent = { postMessage: (message: unknown) => { posted.push(message); } };
    vi.stubGlobal('window', win);

    const pending = requestVkPhoneNumber();
    expect(posted).toEqual([{ handler: 'VKWebAppGetPhoneNumber', params: {}, type: 'vk-connect' }]);

    emit(win, 'message', {
      data: {
        type: 'VKWebAppGetPhoneNumberResult',
        data: { phone_number: '79001234567', sign: 'S'.repeat(43), isValid: true },
      },
    });
    await expect(pending).resolves.toEqual({
      kind: 'OK',
      result: { phoneNumber: '79001234567', sign: 'S'.repeat(43), isVerified: null, isValid: true },
    });
  });

  it('различает отказ пользователя и не зависает на чужом событии', async () => {
    const win = makeWindow();
    win.AndroidBridge = { VKWebAppGetPhoneNumber: () => undefined };
    vi.stubGlobal('window', win);

    const pending = requestVkPhoneNumber();
    // Посторонние события игнорируются, ответ приходит следующим.
    emit(win, 'VKWebAppEvent', { detail: { type: 'VKWebAppInit', data: {} } });
    emit(win, 'VKWebAppEvent', {
      detail: { type: 'VKWebAppGetPhoneNumberFailed', data: { error_data: { error_code: 4 } } },
    });
    await expect(pending).resolves.toEqual({ kind: 'FAILED', code: '4' });
  });

  /**
   * `VKWebAppGetClientVersion` — реальная версия клиента для отчёта `VK-L5`.
   *
   * Раньше версия бралась из `window.VKWebApp.version`, которого в вебе нет
   * (получалось `unmeasured`). Этот метод входит в список поддерживаемых мостом.
   */
  it('разбирает версию клиента и требует оба поля', () => {
    expect(readVkClientVersionResult({ platform: 'mobile_android', version: '26.19.2' }))
      .toEqual({ platform: 'mobile_android', version: '26.19.2' });
    expect(readVkClientVersionResult({ platform: 'mobile_android' })).toBeNull();
    expect(readVkClientVersionResult({ version: '26.19.2' })).toBeNull();
    expect(readVkClientVersionResult(null)).toBeNull();
  });

  it('вызывает GetClientVersion и ловит ответ в VKWebAppEvent', async () => {
    const win = makeWindow();
    const sent: string[] = [];
    win.AndroidBridge = { VKWebAppGetClientVersion: (arg: string) => { sent.push(arg); } };
    vi.stubGlobal('window', win);

    const pending = requestVkClientVersion();
    expect(sent).toEqual(['{}']);
    emit(win, 'VKWebAppEvent', {
      detail: { type: 'VKWebAppGetClientVersionResult', data: { platform: 'mobile_android', version: '26.19.2' } },
    });
    await expect(pending).resolves.toEqual({
      kind: 'OK',
      result: { platform: 'mobile_android', version: '26.19.2' },
    });
  });

  /**
   * Регрессия: раньше запрос уходил «веером» во все каналы. На нативном клиенте
   * `window.parent === window`, поэтому `parent.postMessage` срабатывал всегда,
   * запрос уходил в никуда, и неизвестный клиенту метод висел до таймаута.
   * Теперь отправка идёт строго через канал своего транспорта.
   */
  it('не отправляет запрос, если канала транспорта нет — без ожидания таймаута', async () => {
    const win = makeWindow();
    // Android определён, но метода в мосте нет.
    win.AndroidBridge = { VKWebAppInit: () => undefined };
    const posted: unknown[] = [];
    win.parent = { postMessage: (message: unknown) => { posted.push(message); } };
    vi.stubGlobal('window', win);

    await expect(requestVkClientVersion()).resolves.toEqual({ kind: 'UNSUPPORTED' });
    // И ничего не улетело в parent — иначе запрос ушёл бы в пустоту.
    expect(posted).toEqual([]);
  });
});
