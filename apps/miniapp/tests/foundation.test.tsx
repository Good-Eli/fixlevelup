import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ESLint } from 'eslint';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import { MiniAppShell } from '../src/shell.js';
import { resolveSheetRoute } from '../src/sheet-protocol.js';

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
    for (const other of ['/tg', '/max', '/tg/request', '/max/files/x', '/crm', '/tg/files2']) {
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
