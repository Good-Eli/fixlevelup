/* global self, caches, clients */
'use strict';

const CACHE_NAME = 'fixlevelup-static-v1';
const PRECACHE_URLS = ['/offline'];
const ALLOW_PREFIXES = ['/_next/static/', '/icons/', '/fonts/'];
const DENY_PREFIXES = ['/api/', '/crm/', '/staff/', '/client/warranty/'];
const DENY_EXACT = new Set(['/api', '/crm', '/staff', '/client/warranty']);

const TARGET_PATH_RE = /^\/(staff|crm)\/[a-zA-Z0-9/_-]{0,120}$/;
const ENTITY_REF_RE = /^[A-Za-z0-9_-]{1,40}$/;

const EVENT_TITLES = Object.freeze({
  NEW_ASSIGNMENT: 'Новое назначение',
  ASSIGNMENT_REASSIGNED: 'Заявка переназначена',
  VISIT_CONFIRMED: 'Визит подтверждён',
  QUOTE_DECISION: 'Решение по смете',
  PRELIMINARY_CALL_QUEUE: 'Очередь звонков А1.2',
  REFERRAL_PAYOUT_TASK: 'Задача по выплате',
  SYSTEM_TEST: 'Тестовое уведомление',
});

const ALLOWED_PUSH_KEYS = new Set([
  'schemaVersion',
  'eventType',
  'entityRef',
  'targetPath',
  'issuedAt',
]);

function isAllowedStaticPath(pathname) {
  if (pathname === '/offline') {
    return true;
  }
  return ALLOW_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isDeniedPath(pathname) {
  if (DENY_EXACT.has(pathname)) {
    return true;
  }
  return DENY_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isCacheableResponse(response) {
  if (!response || !response.ok || response.type !== 'basic' || response.redirected) {
    return false;
  }
  const cacheControl = (response.headers.get('Cache-Control') || '').toLowerCase();
  if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
    return false;
  }
  return true;
}

function isValidTargetPath(value) {
  return (
    typeof value === 'string' &&
    TARGET_PATH_RE.test(value) &&
    !value.includes('..') &&
    !value.includes('//')
  );
}

function parseStaffPushPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const keys = Object.keys(raw);
  if (keys.length !== ALLOWED_PUSH_KEYS.size) {
    return null;
  }
  for (const key of keys) {
    if (!ALLOWED_PUSH_KEYS.has(key)) {
      return null;
    }
  }
  if (raw.schemaVersion !== 1) {
    return null;
  }
  if (typeof raw.eventType !== 'string' || !Object.hasOwn(EVENT_TITLES, raw.eventType)) {
    return null;
  }
  if (typeof raw.entityRef !== 'string' || !ENTITY_REF_RE.test(raw.entityRef)) {
    return null;
  }
  if (!isValidTargetPath(raw.targetPath)) {
    return null;
  }
  if (typeof raw.issuedAt !== 'string' || raw.issuedAt.length === 0) {
    return null;
  }
  return raw;
}

async function offlineFallback() {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match('/offline');
  if (cached) {
    return cached;
  }
  return new Response('Нет подключения к сети.', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

async function handleAllowedStatic(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) {
    return cached;
  }
  try {
    const response = await fetch(request);
    if (isCacheableResponse(response)) {
      await cache.put(request, response.clone()).catch(() => undefined);
    }
    return response;
  } catch (error) {
    if (request.mode === 'navigate') {
      return offlineFallback();
    }
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of PRECACHE_URLS) {
        try {
          const response = await fetch(url, { cache: 'no-store' });
          if (isCacheableResponse(response)) {
            await cache.put(url, response);
          }
        } catch {
          // Ignore precache failure during install so activation does not fail offline.
        }
      }
      await self.skipWaiting();
    }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(async (keys) => {
      await Promise.all(
        keys
          .filter((key) => key.startsWith('fixlevelup-static-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    }),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  const { pathname } = url;

  // Strict denylist: always NetworkOnly, never cache.put.
  if (isDeniedPath(pathname)) {
    if (request.mode === 'navigate') {
      event.respondWith(fetch(request).catch(() => offlineFallback()));
      return;
    }
    event.respondWith(fetch(request));
    return;
  }

  if (isAllowedStaticPath(pathname)) {
    event.respondWith(handleAllowedStatic(request));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => offlineFallback()));
  }
});

self.addEventListener('push', (event) => {
  if (!event.data) {
    return;
  }
  let parsed;
  try {
    parsed = event.data.json();
  } catch {
    return;
  }
  const payload = parseStaffPushPayload(parsed);
  if (!payload) {
    return;
  }
  const title = EVENT_TITLES[payload.eventType];
  const body = `Объект: ${payload.entityRef}`;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icons/staff-192.png',
      badge: '/icons/staff-192.png',
      tag: `${payload.eventType}:${payload.entityRef}`,
      data: { targetPath: payload.targetPath },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  const rawPath = data && typeof data === 'object' ? data.targetPath : undefined;
  const targetPath = isValidTargetPath(rawPath) ? rawPath : '/staff';
  const targetUrl = `${self.location.origin}${targetPath}`;

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windowClients) => {
      for (const client of windowClients) {
        if (typeof client.url === 'string' && client.url.startsWith(self.location.origin)) {
          if (typeof client.navigate === 'function') {
            try {
              const navigated = await client.navigate(targetUrl);
              if (navigated && typeof navigated.focus === 'function') {
                return navigated.focus();
              }
            } catch {
              // Fall through to focusing existing window.
            }
          }
          if (typeof client.focus === 'function') {
            return client.focus();
          }
        }
      }
      return clients.openWindow(targetUrl);
    }),
  );
});
