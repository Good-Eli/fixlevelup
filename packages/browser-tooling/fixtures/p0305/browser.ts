import { expect, type BrowserContext, type Page } from '@playwright/test';

export const mockOrigin = 'http://127.0.0.1:4170';
export const liveOrigin = 'https://127.0.0.1:4176';
export const apiPrefix = '/api/v1';
// Static assets of `apps/web/public` that a browser may fetch on its own once the web
// layouts declare them. Every page inherits `icons` from `app/layout.tsx` and
// `manifest` from `crm|staff|client/layout.tsx`, so a browser that resolves those links
// (Firefox and WebKit do; Chromium falls back to `/favicon.ico`) would otherwise be
// reported as an "unexpected asset" and fail the CRM suites.
//
// Two entries are browser conventions rather than declared files:
// `/favicon.ico` (Chromium fallback) and `/apple-touch-icon-precomposed.png` (legacy
// Safari, requested by WebKit even when only the standard name is declared).
//
// The list is exhaustive on purpose: every request outside it still fails the gate, so
// an accidental new dependency or a stray fetch is never silently allowed.
const ALLOWED_ASSETS = new Set([
  '/favicon.ico',
  '/favicon-32x32.png',
  '/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png',
  '/icon-150x150.png',
  '/manifest.webmanifest',
  '/client/manifest.webmanifest',
  '/icons/client-192.png',
  '/icons/client-512.png',
  '/icons/client-maskable-512.png',
  '/icons/staff-192.png',
  '/icons/staff-512.png',
  '/icons/staff-maskable-512.png',
  '/sw.js',
]);
export function allowedAsset(path: string): boolean {
  return path === '/crm/access' || ALLOWED_ASSETS.has(path) || path.startsWith('/_next/static/');
}

/** Dialog text is never logged; tests separately verify the semantic confirmation. */
export function decide(page: Page, accept: boolean): Promise<string> {
  return new Promise(resolve => page.once('dialog', async dialog => {
    const message = dialog.message();
    if (accept) { await dialog.accept(); } else { await dialog.dismiss(); }
    resolve(message);
  }));
}

export async function signIn(page: Page, origin: string, credentials: { login: string; password: string }) {
  await page.goto(`${origin}/crm/access`);
  await page.getByLabel('Логин', { exact: true }).fill(credentials.login);
  await page.getByLabel('Пароль', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).press('Enter');
}

export async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

export async function confineLive(context: BrowserContext, events: string[]) {
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === liveOrigin && (url.pathname.startsWith(`${apiPrefix}/`) || allowedAsset(url.pathname))) {
      await route.continue();
    } else {
      events.push('unapproved live browser request');
      await route.abort();
    }
  });
}
