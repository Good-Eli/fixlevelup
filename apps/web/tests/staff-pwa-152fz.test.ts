import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDraftStore } from '../app/staff/lib/draft-store';
import { createStaffClient, StaffApiError } from '../app/staff/lib/staff-client';

const webRoot = resolve(import.meta.dirname, '..');
const publicDir = join(webRoot, 'public');
const appDir = join(webRoot, 'app');

const FORBIDDEN_DOMAINS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'googletagmanager.com',
  'google-analytics.com',
  'cdn.jsdelivr.net',
  'unpkg.com',
  'telegram.org',
] as const;

function walkTextFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walkTextFiles(full));
    } else if (/\.(ts|tsx|js|mjs|css|json|webmanifest|html|txt)$/i.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  const signature = buf.subarray(0, 8);
  expect(signature.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('152-ФЗ локализация, манифесты и иконки PWA', () => {
  it('проверяет оба manifest.webmanifest и локальные PNG-иконки 192x192 / 512x512', () => {
    const staffManifest = JSON.parse(readFileSync(join(publicDir, 'manifest.webmanifest'), 'utf8')) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      lang: string;
      icons: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    expect(staffManifest).toMatchObject({
      id: '/staff',
      name: 'FixLevelUp — Рабочее место',
      short_name: 'FixLevelUp Staff',
      start_url: '/staff',
      scope: '/',
      display: 'standalone',
      lang: 'ru',
    });
    expect(staffManifest.icons.map((i) => i.src)).toEqual([
      '/icons/staff-192.png',
      '/icons/staff-512.png',
      '/icons/staff-maskable-512.png',
    ]);

    const clientManifest = JSON.parse(readFileSync(join(publicDir, 'client/manifest.webmanifest'), 'utf8')) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      lang: string;
      icons: { src: string; sizes: string; type: string; purpose?: string }[];
    };
    expect(clientManifest).toMatchObject({
      id: '/client',
      name: 'FixLevelUp — Сервисная книжка',
      short_name: 'Сервисная книжка',
      start_url: '/client',
      scope: '/client',
      display: 'standalone',
      lang: 'ru',
    });
    expect(clientManifest.icons.map((i) => i.src)).toEqual([
      '/icons/client-192.png',
      '/icons/client-512.png',
      '/icons/client-maskable-512.png',
    ]);

    const expectedIcons: readonly [string, number, number][] = [
      ['icons/staff-192.png', 192, 192],
      ['icons/staff-512.png', 512, 512],
      ['icons/staff-maskable-512.png', 512, 512],
      ['icons/client-192.png', 192, 192],
      ['icons/client-512.png', 512, 512],
      ['icons/client-maskable-512.png', 512, 512],
    ];
    for (const [rel, width, height] of expectedIcons) {
      const full = join(publicDir, rel);
      expect(existsSync(full)).toBe(true);
      expect(readPngDimensions(full)).toEqual({ width, height });
    }
  });

  it('подтверждает отсутствие зарубежных CDN, шрифтов и трекеров в apps/web/app и apps/web/public', () => {
    const files = [...walkTextFiles(appDir), ...walkTextFiles(publicDir)];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const lower = readFileSync(file, 'utf8').toLowerCase();
      for (const domain of FORBIDDEN_DOMAINS) {
        expect(lower, `Запрещённый домен ${domain} обнаружен в ${file}`).not.toContain(domain);
      }
    }
  });

  it('сохраняет /crm как 404 (apps/web/app/crm/page.tsx не создан) и не вешает manifest на root layout', () => {
    expect(existsSync(join(appDir, 'crm/page.tsx'))).toBe(false);
    expect(existsSync(join(appDir, 'crm/layout.tsx'))).toBe(true);
    expect(existsSync(join(appDir, 'staff/layout.tsx'))).toBe(true);
    expect(existsSync(join(appDir, 'client/layout.tsx'))).toBe(true);

    const rootLayout = readFileSync(join(appDir, 'layout.tsx'), 'utf8');
    expect(rootLayout).not.toContain('manifest');

    const staffLayout = readFileSync(join(appDir, 'staff/layout.tsx'), 'utf8');
    const crmLayout = readFileSync(join(appDir, 'crm/layout.tsx'), 'utf8');
    const clientLayout = readFileSync(join(appDir, 'client/layout.tsx'), 'utf8');
    expect(staffLayout).toContain("manifest: '/manifest.webmanifest'");
    expect(crmLayout).toContain("manifest: '/manifest.webmanifest'");
    expect(clientLayout).toContain("manifest: '/client/manifest.webmanifest'");

    const nextConfig = readFileSync(join(webRoot, 'next.config.mjs'), 'utf8');
    expect(nextConfig).toContain('Service-Worker-Allowed');
    expect(nextConfig).toContain("source: '/sw.js'");
    expect(nextConfig).toContain("source: '/client/warranty/:path*'");
    expect(nextConfig).toContain('no-referrer');
  });
});

describe('Service Worker /sw.js — allowlist, denylist и zero-PII push', () => {
  function loadSwHarness() {
    const listeners = new Map<string, (event: unknown) => void>();
    const cachePut = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
    const cacheMatch = vi.fn<(req: unknown) => Promise<Response | undefined>>(() => Promise.resolve(undefined));
    const showNotification = vi.fn<(title: string, opts: unknown) => Promise<void>>(() => Promise.resolve());
    const openWindow = vi.fn<(url: string) => Promise<null>>(() => Promise.resolve(null));
    const matchAll = vi.fn<() => Promise<{ url: string; focus: () => Promise<void>; navigate?: (u: string) => Promise<unknown> }[]>>(
      () => Promise.resolve([]),
    );
    const fetchMock = vi.fn<(req: Request) => Promise<Response>>((req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/private-check') {
        return Promise.resolve(new Response('ok', { status: 200, headers: { 'Cache-Control': 'no-store' } }));
      }
      if (url.pathname === '/_next/static/private-leak.js') {
        return Promise.resolve(new Response('secret', { status: 200, headers: { 'Cache-Control': 'private, max-age=60' } }));
      }
      return Promise.resolve(
        new Response('ok', { status: 200, headers: { 'Cache-Control': 'public, max-age=31536000' } }),
      );
    });

    const swGlobal = {
      location: { origin: 'https://fixlevelup.local' },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn);
      },
      skipWaiting: () => Promise.resolve(),
      clients: {
        claim: () => Promise.resolve(),
        matchAll,
        openWindow,
      },
      registration: {
        showNotification,
      },
      caches: {
        open: () =>
          Promise.resolve({
            put: cachePut,
            match: cacheMatch,
          }),
        keys: () => Promise.resolve(['fixlevelup-static-v1']),
        delete: () => Promise.resolve(true),
      },
      fetch: fetchMock,
      Response,
      URL,
      Set,
      Object,
      Promise,
    };

    const swCode = readFileSync(join(publicDir, 'sw.js'), 'utf8');
    runInNewContext(swCode, { ...swGlobal, self: swGlobal });
    return { listeners, cachePut, cacheMatch, showNotification, openWindow, matchAll, fetchMock };
  }

  it('никогда не кэширует /api/*, /crm/*, /staff/*, /client/warranty/*, POST или no-store/private, и кэширует /_next/static/*', async () => {
    const { listeners, cachePut, cacheMatch, fetchMock } = loadSwHarness();
    const onFetch = listeners.get('fetch');
    expect(onFetch).toBeDefined();

    async function dispatchFetch(path: string, method = 'GET', mode: RequestMode = 'cors') {
      const pending: Promise<Response>[] = [];
      const req = {
        url: `https://fixlevelup.local${path}`,
        method,
        mode,
      } as unknown as Request;
      onFetch?.({
        request: req,
        respondWith: (p: Promise<Response>) => {
          pending.push(p);
        },
      });
      await Promise.all(pending);
    }

    for (const denied of [
      '/api/v1/access',
      '/crm/requests',
      '/staff/master',
      '/client/warranty/abc123',
      '/api/v1/private-check',
    ]) {
      await dispatchFetch(denied, 'GET');
    }
    await dispatchFetch('/_next/static/chunk.js', 'POST');
    await dispatchFetch('/_next/static/private-leak.js', 'GET');
    expect(cachePut).not.toHaveBeenCalled();

    // Allowed static asset gets cached when Cache-Control is cacheable and response.type === 'basic'.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      type: 'basic',
      headers: new Headers({ 'Cache-Control': 'public, max-age=31536000' }),
      clone: () => ({ ok: true }) as Response,
    } as unknown as Response);
    await dispatchFetch('/_next/static/app.js', 'GET');
    expect(cachePut).toHaveBeenCalledTimes(1);

    // Navigation failure returns cached /offline.
    const offlineResp = new Response('offline', { status: 200 });
    cacheMatch.mockResolvedValueOnce(offlineResp);
    fetchMock.mockRejectedValueOnce(new Error('network down'));
    let navResp: Response | undefined;
    onFetch?.({
      request: { url: 'https://fixlevelup.local/staff/master', method: 'GET', mode: 'navigate' },
      respondWith: (p: Promise<Response>) => {
        void p.then((r) => {
          navResp = r;
        });
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(navResp).toBe(offlineResp);
  });

  it('валидирует StaffPushPayloadV1 в push (отклоняет ПДн и чужие пути) и обрабатывает notificationclick', async () => {
    const { listeners, showNotification, openWindow } = loadSwHarness();
    const onPush = listeners.get('push');
    const onClick = listeners.get('notificationclick');
    expect(onPush).toBeDefined();
    expect(onClick).toBeDefined();

    async function sendPush(payload: unknown) {
      const pending: Promise<void>[] = [];
      onPush?.({
        data: { json: () => payload },
        waitUntil: (p: Promise<void>) => {
          pending.push(p);
        },
      });
      await Promise.all(pending);
    }

    // Invalid schemaVersion, bad targetPath, bad entityRef, and extra PII fields must all be rejected.
    await sendPush({ schemaVersion: 2, eventType: 'SYSTEM_TEST', entityRef: 'TEST-1', targetPath: '/staff', issuedAt: '2026-12-06T00:00:00Z' });
    await sendPush({ schemaVersion: 1, eventType: 'SYSTEM_TEST', entityRef: 'TEST-1', targetPath: 'https://evil.example/phish', issuedAt: '2026-12-06T00:00:00Z' });
    await sendPush({ schemaVersion: 1, eventType: 'SYSTEM_TEST', entityRef: '+79001234567', targetPath: '/staff/master', issuedAt: '2026-12-06T00:00:00Z' });
    await sendPush({ schemaVersion: 1, eventType: 'SYSTEM_TEST', entityRef: 'REQ-42', targetPath: '/staff/master', issuedAt: '2026-12-06T00:00:00Z', phone: '+79001234567' });
    expect(showNotification).not.toHaveBeenCalled();

    // Valid Zero-PII payload succeeds with Russian dictionary title.
    await sendPush({
      schemaVersion: 1,
      eventType: 'NEW_ASSIGNMENT',
      entityRef: 'REQ-42',
      targetPath: '/staff/master',
      issuedAt: '2026-12-06T00:00:00.000Z',
    });
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0]?.[0]).toBe('Новое назначение');
    expect(showNotification.mock.calls[0]?.[1]).toMatchObject({
      body: 'Объект: REQ-42',
      data: { targetPath: '/staff/master' },
    });

    // Click opens same-origin targetPath.
    const clickTasks: Promise<unknown>[] = [];
    onClick?.({
      notification: {
        close: vi.fn(),
        data: { targetPath: '/staff/manager/preliminary' },
      },
      waitUntil: (p: Promise<unknown>) => {
        clickTasks.push(p);
      },
    });
    await Promise.all(clickTasks);
    expect(openWindow).toHaveBeenCalledWith('https://fixlevelup.local/staff/manager/preliminary');
  });
});

describe('draft-store.ts и staff-client.ts — очистка черновиков при logout, 401 и смене staffId', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('очищает все черновики при purgeAllDrafts(), смене staffId, logout и 401', async () => {
    const storage = new Map<string, string>();
    const store = createDraftStore({ indexedDB: null, sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => { storage.set(key, value); },
      removeItem: key => { storage.delete(key); },
    } });
    const staffA = '11111111-1111-4111-8111-111111111111';
    const staffB = '22222222-2222-4222-8222-222222222222';
    const csrf = 'x'.repeat(43);

    await store.syncActiveStaff(staffA);
    expect(storage.size).toBe(0);
    await store.saveDraft({ staffId: staffA, kind: 'work-report', entityId: 'order-1', payload: { notes: 'ok' } });
    expect([...storage.values()]).toEqual([staffA]);
    expect((await store.listDrafts(staffA)).length).toBe(1);

    // Switching staffId automatically purges all drafts.
    const purgedOnSwitch = await store.syncActiveStaff(staffB);
    expect(purgedOnSwitch).toBe(true);
    expect(storage.size).toBe(0);
    expect(await store.loadDraft(staffA, 'work-report', 'order-1')).toBeNull();

    // Save draft for staffB, then trigger 401 via staff-client -> must purgeAllDrafts().
    await store.saveDraft({ staffId: staffB, kind: 'work-report', entityId: 'order-2', payload: { notes: 'draft' } });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({ code: 'REQUEST_REJECTED' }, { status: 401 }),
    );
    const client = createStaffClient({ fetchFn: fetchMock, draftStore: store });
    await expect(client.me()).rejects.toBeInstanceOf(StaffApiError);
    expect(await store.listDrafts(staffB)).toEqual([]);

    // Save draft again, then logout -> must purgeAllDrafts().
    await store.syncActiveStaff(staffB);
    await store.saveDraft({ staffId: staffB, kind: 'work-report', entityId: 'order-3', payload: { notes: 'draft2' } });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await client.logout(csrf);
    expect(await store.listDrafts(staffB)).toEqual([]);
  });
});

describe('продление STAFF_PWA', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('под общей блокировкой повторно читает сессию и обновляет cookie только в срок', async () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const staffId = '11111111-1111-4111-8111-111111111111';
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const identity = { staffId, sessionId, channel: 'STAFF_PWA', csrfToken: 'x'.repeat(43), absoluteExpiresAt: new Date(now + 339 * day).toISOString() };
    const renewed = { ...identity, csrfToken: 'y'.repeat(43), absoluteExpiresAt: new Date(now + 365 * day).toISOString() };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: identity }))
      .mockResolvedValueOnce(Response.json({ data: identity }))
      .mockResolvedValueOnce(Response.json({ data: renewed }))
      .mockResolvedValueOnce(Response.json({ data: renewed }))
      .mockResolvedValueOnce(Response.json({ data: { ...identity, mustChangePassword: true } }));
    const lockRequest = vi.fn((_name: string, callback: () => Promise<unknown>) => callback());
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', { locks: { request: lockRequest } });
    const client = createStaffClient({ fetchFn: fetchMock, draftStore: createDraftStore({ indexedDB: null, sessionStorage: null }) });

    await expect(client.me()).resolves.toMatchObject({ csrfToken: renewed.csrfToken });
    await expect(client.me()).resolves.toMatchObject({ csrfToken: renewed.csrfToken });
    await expect(client.me()).resolves.toMatchObject({ mustChangePassword: true });
    expect(lockRequest).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/auth/me', '/api/v1/auth/me', '/api/v1/auth/session/renew', '/api/v1/auth/me', '/api/v1/auth/me',
    ]);
    expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get('X-CSRF-Token')).toBe(identity.csrfToken);
  });
});
