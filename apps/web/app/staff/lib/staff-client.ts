import { defaultDraftStore, type DraftStore } from './draft-store';

export type StaffRoleCode = 'ADMIN' | 'MANAGER' | 'TECHNICIAN';
export type StaffSessionChannel = 'CRM' | 'STAFF_PWA';
export type StaffSurface = 'STAFF_MASTER' | 'STAFF_MANAGER' | 'CRM_ADMIN';
export type AlertChannelProvider = 'MAX' | 'VK';

export interface StaffIdentityView {
  readonly sessionId?: string;
  readonly staffId: string;
  readonly role?: StaffRoleCode;
  readonly channel?: StaffSessionChannel;
  readonly authVersion?: number;
  readonly mustChangePassword?: boolean;
  readonly idleExpiresAt?: string;
  readonly absoluteExpiresAt?: string;
  readonly csrfToken: string;
}

export interface StaffAccessView {
  readonly staffId: string;
  readonly role: {
    readonly id: string;
    readonly code: string;
    readonly type: 'SYSTEM' | 'CUSTOM';
  };
  readonly permissions: readonly string[];
  readonly sessionId?: string;
  readonly channel?: StaffSessionChannel;
  readonly surface?: StaffSurface;
  readonly mustChangePassword?: boolean;
}

export interface StaffSessionItem {
  readonly id: string;
  readonly channel: StaffSessionChannel;
  readonly deviceLabel: string | null;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly idleExpiresAt: string;
  readonly isCurrent: boolean;
}

export interface StaffPushConfigView {
  readonly enabled: boolean;
  readonly vapidPublicKey: string | null;
}

export interface StaffPushSubscriptionItem {
  readonly id: string;
  readonly sessionId: string;
  readonly deviceLabel: string | null;
  readonly createdAt: string;
  readonly lastDeliveredAt: string | null;
  readonly isCurrentSession: boolean;
}

export interface StaffAlertChannelView {
  readonly provider: AlertChannelProvider;
  readonly available: boolean;
  readonly linked: boolean;
  readonly enabled: boolean;
  readonly linkedAt: string | null;
  readonly maskedSubject: string | null;
}

export interface StaffAlertChannelLinkTokenView {
  readonly code: string;
  readonly expiresAt: string;
  readonly botDeepLink: string | null;
}

export class StaffApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(`HTTP ${String(status)}${code ? ` (${code})` : ''}`);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CSRF_RE = /^[A-Za-z0-9_-]{43}$/;
const PROBLEM_CODE_RE = /^[A-Z0-9_]{1,48}$/;
const SAFE_BOT_LINK_RE = /^https:\/\/[^\s]{4,300}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function sessionRenewalLocks(): LockManager | undefined {
  return typeof window !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined;
}

function shouldRenewStaffSession(identity: StaffIdentityView): boolean {
  if (identity.channel !== 'STAFF_PWA' || identity.mustChangePassword || !identity.absoluteExpiresAt) {
    return false;
  }
  // Login and renewal set a 365-day absolute limit and a 30-day browser cookie.
  // Unlike the idle deadline, ordinary authenticated requests do not move the absolute limit.
  const cookieExpiresAt = Date.parse(identity.absoluteExpiresAt) - (365 - 30) * DAY_MS;
  return cookieExpiresAt - Date.now() <= 7 * DAY_MS;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return value;
}

function asNullableString(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  return asString(value);
}

function asBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return value;
}

function asUuid(value: unknown): string {
  const s = asString(value);
  if (!UUID_RE.test(s)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return s;
}

function asNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return value;
}

function asOneOf<const T extends string>(value: unknown, ...allowed: readonly T[]): T {
  const found = allowed.find((item) => item === value);
  if (!found) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return found;
}

function decodeIdentity(raw: unknown): StaffIdentityView {
  const r = asRecord(raw);
  const csrfToken = asString(r['csrfToken']);
  if (!CSRF_RE.test(csrfToken)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return {
    staffId: asUuid(r['staffId']),
    csrfToken,
    ...(r['sessionId'] !== undefined ? { sessionId: asUuid(r['sessionId']) } : {}),
    ...(r['role'] !== undefined ? { role: asOneOf(r['role'], 'ADMIN', 'MANAGER', 'TECHNICIAN') } : {}),
    ...(r['channel'] !== undefined ? { channel: asOneOf(r['channel'], 'CRM', 'STAFF_PWA') } : {}),
    ...(r['authVersion'] !== undefined ? { authVersion: asNonNegativeInt(r['authVersion']) } : {}),
    ...(r['mustChangePassword'] !== undefined ? { mustChangePassword: asBoolean(r['mustChangePassword']) } : {}),
    ...(r['idleExpiresAt'] !== undefined ? { idleExpiresAt: asString(r['idleExpiresAt']) } : {}),
    ...(r['absoluteExpiresAt'] !== undefined ? { absoluteExpiresAt: asString(r['absoluteExpiresAt']) } : {}),
  };
}

function decodeAccess(raw: unknown): StaffAccessView {
  const r = asRecord(raw);
  const roleObj = asRecord(r['role']);
  const rawPerms = r['permissions'];
  if (!Array.isArray(rawPerms)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return {
    staffId: asUuid(r['staffId']),
    role: {
      id: asUuid(roleObj['id']),
      code: asString(roleObj['code']),
      type: asOneOf(roleObj['type'], 'SYSTEM', 'CUSTOM'),
    },
    permissions: rawPerms.map(asString),
    ...(r['sessionId'] !== undefined ? { sessionId: asUuid(r['sessionId']) } : {}),
    ...(r['channel'] !== undefined ? { channel: asOneOf(r['channel'], 'CRM', 'STAFF_PWA') } : {}),
    ...(r['surface'] !== undefined ? { surface: asOneOf(r['surface'], 'STAFF_MASTER', 'STAFF_MANAGER', 'CRM_ADMIN') } : {}),
    ...(r['mustChangePassword'] !== undefined ? { mustChangePassword: asBoolean(r['mustChangePassword']) } : {}),
  };
}

function decodeSessions(raw: unknown): StaffSessionItem[] {
  const r = asRecord(raw);
  const items = r['items'];
  if (!Array.isArray(items)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return items.map((entry) => {
    const item = asRecord(entry);
    return {
      id: asUuid(item['id']),
      channel: asOneOf(item['channel'], 'CRM', 'STAFF_PWA'),
      deviceLabel: asNullableString(item['deviceLabel']),
      createdAt: asString(item['createdAt']),
      lastSeenAt: asString(item['lastSeenAt']),
      idleExpiresAt: asString(item['idleExpiresAt']),
      isCurrent: asBoolean(item['isCurrent']),
    };
  });
}

function decodePushConfig(raw: unknown): StaffPushConfigView {
  const r = asRecord(raw);
  return {
    enabled: asBoolean(r['enabled']),
    vapidPublicKey: asNullableString(r['vapidPublicKey']),
  };
}

function decodePushSubscriptions(raw: unknown): StaffPushSubscriptionItem[] {
  const r = asRecord(raw);
  const items = r['items'];
  if (!Array.isArray(items)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return items.map((entry) => {
    const item = asRecord(entry);
    return {
      id: asUuid(item['id']),
      sessionId: asUuid(item['sessionId']),
      deviceLabel: asNullableString(item['deviceLabel']),
      createdAt: asString(item['createdAt']),
      lastDeliveredAt: asNullableString(item['lastDeliveredAt']),
      isCurrentSession: asBoolean(item['isCurrentSession']),
    };
  });
}

function decodeAlertChannels(raw: unknown): StaffAlertChannelView[] {
  const rawItems = Array.isArray(raw) ? raw : asRecord(raw)['items'];
  if (!Array.isArray(rawItems)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return rawItems.map((entry) => {
    const item = asRecord(entry);
    return {
      provider: asOneOf(item['provider'], 'MAX', 'VK'),
      available: asBoolean(item['available']),
      linked: asBoolean(item['linked']),
      enabled: asBoolean(item['enabled']),
      linkedAt: asNullableString(item['linkedAt']),
      maskedSubject: asNullableString(item['maskedSubject']),
    };
  });
}

function decodeAlertLinkToken(raw: unknown): StaffAlertChannelLinkTokenView {
  const r = asRecord(raw);
  const botDeepLink = r['botDeepLink'] === undefined || r['botDeepLink'] === null
    ? null
    : asString(r['botDeepLink']);
  if (botDeepLink !== null && !SAFE_BOT_LINK_RE.test(botDeepLink)) {
    throw new StaffApiError(500, 'INVALID_RESPONSE');
  }
  return {
    code: asString(r['code']),
    expiresAt: asString(r['expiresAt']),
    botDeepLink,
  };
}

async function readProblemCode(response: Response): Promise<string | null> {
  try {
    const text = await response.text();
    if (!text) {
      return null;
    }
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const code = (parsed as Record<string, unknown>)['code'];
    return typeof code === 'string' && PROBLEM_CODE_RE.test(code) ? code : null;
  } catch {
    return null;
  }
}

export function staffErrorMessage(error: unknown): string {
  if (error instanceof StaffApiError) {
    if (error.code === 'INVALID_CREDENTIALS') {
      return 'Неверный логин или пароль.';
    }
    if (error.code === 'RATE_LIMITED' || error.status === 429) {
      return 'Слишком много попыток. Подождите немного и повторите.';
    }
    if (error.code === 'PASSWORD_CHANGE_REQUIRED') {
      return 'Необходимо сменить временный пароль перед продолжением работы.';
    }
    if (error.code === 'PUSH_SUBSCRIPTION_LIMIT') {
      return 'Достигнут лимит активных устройств для push-уведомлений (не более 10).';
    }
    if (error.code === 'NOT_READY' || error.status === 503) {
      return 'Канал временно недоступен.';
    }
    switch (error.status) {
      case 400:
        return 'Проверьте корректность введённых данных.';
      case 401:
        return 'Сессия отсутствует или истекла. Выполните вход снова.';
      case 403:
        return 'Действие запрещено для текущей учётной записи.';
      case 404:
        return 'Запись или устройство не найдено.';
      case 409:
        return 'Конфликт состояния. Обновите страницу и повторите действие.';
      case 412:
      case 428:
        return 'Версия данных изменилась. Обновите страницу перед повторной отправкой.';
      default:
        break;
    }
  }
  return 'Не удалось выполнить запрос к серверу. Проверьте подключение к сети.';
}

export function resolveStaffEntryRoute(access: StaffAccessView): string {
  if (access.mustChangePassword) {
    return '/staff/password-change';
  }
  if (access.role.code === 'TECHNICIAN') {
    return '/staff/master';
  }
  if (access.surface === 'STAFF_MANAGER' || access.role.code === 'MANAGER') {
    return '/staff/manager';
  }
  if (access.role.code === 'ADMIN') {
    return '/crm/access';
  }
  return '/staff/login';
}

export async function registerStaffServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    return null;
  }
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64Url.length % 4)) % 4);
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export interface CreateStaffClientOptions {
  readonly fetchFn?: typeof fetch;
  readonly draftStore?: DraftStore;
  readonly signal?: AbortSignal;
}

export function createStaffClient(options: CreateStaffClientOptions = {}) {
  const fetchImpl = options.fetchFn ?? fetch;
  const drafts = options.draftStore ?? defaultDraftStore;

  async function request<T>(
    path: string,
    decoder: (raw: unknown) => T,
    init: {
      method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
      csrf?: string;
      body?: object;
      ifMatch?: string;
      signal?: AbortSignal | null;
    } = {},
  ): Promise<T> {
    const method = init.method ?? 'GET';
    const headers = new Headers({
      Accept: 'application/json',
      'X-Auth-Request': '1',
    });
    if (method !== 'GET') {
      const csrf = path === 'auth/login' ? 'login' : init.csrf;
      if (!csrf) {
        throw new StaffApiError(401, 'MISSING_CSRF');
      }
      headers.set('Content-Type', 'application/json');
      headers.set('X-CSRF-Token', csrf);
      if (init.ifMatch) {
        headers.set('If-Match', init.ifMatch);
      }
    }
    const effectiveSignal = init.signal === undefined ? options.signal : init.signal;
    const response = await fetchImpl(`/api/v1/${path}`, {
      method,
      headers,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

    if (response.status === 401) {
      await drafts.purgeAllDrafts();
      const code = await readProblemCode(response);
      throw new StaffApiError(401, code);
    }

    if (!response.ok) {
      const code = await readProblemCode(response);
      throw new StaffApiError(response.status, code);
    }

    if (response.status === 204) {
      return decoder(null);
    }

    const parsed: unknown = await response.json();
    const envelope = asRecord(parsed);
    return decoder(envelope['data']);
  }

  function readIdentity(signal?: AbortSignal): Promise<StaffIdentityView> {
    return request('auth/me', decodeIdentity, { ...(signal ? { signal } : {}) });
  }

  function rotateSession(csrf: string, signal?: AbortSignal): Promise<StaffIdentityView> {
    (signal ?? options.signal)?.throwIfAborted();
    return request('auth/session/renew', decodeIdentity, {
      method: 'POST',
      csrf,
      body: {},
      // Allow the cookie update to finish once the token hash can change on the server.
      signal: null,
    });
  }

  async function renewIfDue(identity: StaffIdentityView, signal?: AbortSignal): Promise<StaffIdentityView> {
    const locks = sessionRenewalLocks();
    if (!shouldRenewStaffSession(identity) || !locks) {
      return identity;
    }
    // Re-read inside the cross-tab lock in case another tab rotated the cookie while we waited.
    return locks.request('fixlevelup-staff-session-renewal', async () => {
      const current = await readIdentity(signal);
      if (current.sessionId !== identity.sessionId || current.staffId !== identity.staffId || !shouldRenewStaffSession(current)) {
        return current;
      }
      try {
        return await rotateSession(current.csrfToken, signal);
      } catch (error) {
        if (error instanceof StaffApiError && (error.status === 401 || error.status === 403)) {
          throw error;
        }
        // A temporary renewal failure should not interrupt an otherwise usable session.
        return current;
      }
    });
  }

  return {
    async me(signal?: AbortSignal): Promise<StaffIdentityView> {
      const identity = await renewIfDue(await readIdentity(signal), signal);
      await drafts.syncActiveStaff(identity.staffId);
      return identity;
    },

    async login(
      input: { readonly login: string; readonly password: string; readonly deviceLabel?: string },
      signal?: AbortSignal,
    ): Promise<StaffIdentityView> {
      const deviceLabel = input.deviceLabel?.trim();
      const body = {
        login: input.login.trim(),
        password: input.password,
        channel: 'STAFF_PWA' as const,
        ...(deviceLabel ? { deviceLabel } : {}),
      };
      const identity = await request('auth/login', decodeIdentity, {
        method: 'POST',
        body,
        ...(signal ? { signal } : {}),
      });
      await drafts.syncActiveStaff(identity.staffId);
      return identity;
    },

    async logout(csrf: string, signal?: AbortSignal): Promise<void> {
      try {
        await request(
          'auth/logout',
          (v) => {
            if (v !== null) {
              throw new StaffApiError(500, 'INVALID_RESPONSE');
            }
            return undefined;
          },
          { method: 'POST', csrf, body: {}, ...(signal ? { signal } : {}) },
        );
      } finally {
        await drafts.purgeAllDrafts();
      }
    },

    async renew(csrf: string, signal?: AbortSignal): Promise<StaffIdentityView> {
      const locks = sessionRenewalLocks();
      if (!locks) {
        return rotateSession(csrf, signal);
      }
      return locks.request('fixlevelup-staff-session-renewal', async () => {
        const current = await readIdentity(signal);
        // A changed CSRF token means the session was already rotated or replaced.
        return current.csrfToken === csrf ? rotateSession(csrf, signal) : current;
      });
    },

    async changePassword(
      csrf: string,
      authVersion: number,
      currentPassword: string,
      newPassword: string,
      signal?: AbortSignal,
    ): Promise<{ readonly ok: true; readonly authVersion: number }> {
      return request(
        'auth/password/change',
        (raw) => {
          const r = asRecord(raw);
          if (r['ok'] !== true) {
            throw new StaffApiError(500, 'INVALID_RESPONSE');
          }
          return { ok: true as const, authVersion: asNonNegativeInt(r['authVersion']) };
        },
        {
          method: 'POST',
          csrf,
          ifMatch: `"auth-v${String(asNonNegativeInt(authVersion))}"`,
          body: { currentPassword, newPassword },
          ...(signal ? { signal } : {}),
        },
      );
    },

    async access(signal?: AbortSignal): Promise<StaffAccessView> {
      const result = await request('access', decodeAccess, { ...(signal ? { signal } : {}) });
      await drafts.syncActiveStaff(result.staffId);
      return result;
    },

    async listSessions(signal?: AbortSignal): Promise<StaffSessionItem[]> {
      return request('auth/sessions', decodeSessions, { ...(signal ? { signal } : {}) });
    },

    async revokeSession(csrf: string, sessionId: string, signal?: AbortSignal): Promise<void> {
      const safeId = asUuid(sessionId);
      await request(
        `auth/sessions/${safeId}`,
        () => undefined,
        { method: 'DELETE', csrf, ...(signal ? { signal } : {}) },
      );
    },

    async getPushConfig(signal?: AbortSignal): Promise<StaffPushConfigView> {
      return request('staff/push-subscriptions/config', decodePushConfig, { ...(signal ? { signal } : {}) });
    },

    async listPushSubscriptions(signal?: AbortSignal): Promise<StaffPushSubscriptionItem[]> {
      return request('staff/push-subscriptions', decodePushSubscriptions, { ...(signal ? { signal } : {}) });
    },

    async registerPushSubscription(
      csrf: string,
      input: {
        readonly endpoint: string;
        readonly keys: { readonly p256dh: string; readonly auth: string };
        readonly deviceLabel?: string;
      },
      signal?: AbortSignal,
    ): Promise<StaffPushSubscriptionItem> {
      const deviceLabel = input.deviceLabel?.trim();
      return request(
        'staff/push-subscriptions',
        (raw) => {
          const item = asRecord(raw);
          return {
            id: asUuid(item['id']),
            sessionId: asUuid(item['sessionId']),
            deviceLabel: asNullableString(item['deviceLabel']),
            createdAt: asString(item['createdAt']),
            lastDeliveredAt: asNullableString(item['lastDeliveredAt']),
            isCurrentSession: asBoolean(item['isCurrentSession']),
          };
        },
        {
          method: 'POST',
          csrf,
          body: {
            endpoint: input.endpoint,
            keys: input.keys,
            ...(deviceLabel ? { deviceLabel } : {}),
          },
          ...(signal ? { signal } : {}),
        },
      );
    },

    async deletePushSubscription(csrf: string, subscriptionId: string, signal?: AbortSignal): Promise<void> {
      const safeId = asUuid(subscriptionId);
      await request(
        `staff/push-subscriptions/${safeId}`,
        () => undefined,
        { method: 'DELETE', csrf, ...(signal ? { signal } : {}) },
      );
    },

    async testPushSubscription(csrf: string, subscriptionId: string, signal?: AbortSignal): Promise<void> {
      const safeId = asUuid(subscriptionId);
      await request(
        `staff/push-subscriptions/${safeId}/test`,
        () => undefined,
        { method: 'POST', csrf, body: {}, ...(signal ? { signal } : {}) },
      );
    },

    async listAlertChannels(signal?: AbortSignal): Promise<StaffAlertChannelView[]> {
      return request('staff/alert-channels', decodeAlertChannels, { ...(signal ? { signal } : {}) });
    },

    async createAlertChannelLinkToken(
      csrf: string,
      provider: AlertChannelProvider,
      signal?: AbortSignal,
    ): Promise<StaffAlertChannelLinkTokenView> {
      const safeProvider = asOneOf(provider, 'MAX', 'VK');
      return request(
        `staff/alert-channels/${safeProvider}/link-tokens`,
        decodeAlertLinkToken,
        { method: 'POST', csrf, body: {}, ...(signal ? { signal } : {}) },
      );
    },

    async setAlertChannelEnabled(
      csrf: string,
      provider: AlertChannelProvider,
      enabled: boolean,
      signal?: AbortSignal,
    ): Promise<void> {
      const safeProvider = asOneOf(provider, 'MAX', 'VK');
      await request(
        `staff/alert-channels/${safeProvider}`,
        () => undefined,
        { method: 'PATCH', csrf, body: { enabled }, ...(signal ? { signal } : {}) },
      );
    },

    async unlinkAlertChannel(csrf: string, provider: AlertChannelProvider, signal?: AbortSignal): Promise<void> {
      const safeProvider = asOneOf(provider, 'MAX', 'VK');
      await request(
        `staff/alert-channels/${safeProvider}`,
        () => undefined,
        { method: 'DELETE', csrf, ...(signal ? { signal } : {}) },
      );
    },
  };
}

export type StaffClient = ReturnType<typeof createStaffClient>;
