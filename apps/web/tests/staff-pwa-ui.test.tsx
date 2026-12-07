import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TechnicalPage from '../app/page';
import OfflinePage from '../app/offline/page';
import StaffEntryPage from '../app/staff/page';
import StaffLoginPage from '../app/staff/login/page';
import StaffPasswordChangePage from '../app/staff/password-change/page';
import StaffMasterPage from '../app/staff/master/page';
import StaffManagerPage from '../app/staff/manager/page';
import StaffManagerPreliminaryPage from '../app/staff/manager/preliminary/page';
import StaffNotificationsPage from '../app/staff/profile/notifications/page';
import ClientVerifyPhonePage from '../app/client/verify-phone/page';
import { readPreliminaryStatus, readVerifySession, submitPreliminaryForPhoneVerification } from '../app/client/verify-phone/client';
import ClientWarrantyCardPage from '../app/client/warranty/[token]/page';
import { resolveStaffEntryRoute } from '../app/staff/lib/staff-client';
import { allowedScopes, canEditGrant } from '../app/crm/access/workspace';

describe('SSR-рендеринг маршрутов STAFF-PWA-CORE', () => {
  it('рендерит /staff/login с каналом входа и без ПДн', () => {
    const html = renderToStaticMarkup(createElement(StaffLoginPage));
    expect(html).toContain('Вход сотрудника в PWA');
    expect(html).toContain('Логин');
    expect(html).toContain('Пароль');
    expect(html).toContain('Название устройства');
  });

  it('рендерит /staff/profile/notifications с Web Push, MAX и заглушкой ВК', () => {
    const html = renderToStaticMarkup(createElement(StaffNotificationsPage));
    expect(html).toContain('Web Push уведомления (VAPID)');
    expect(html).toContain('Активные устройства');
    expect(html).toContain('MAX');
    expect(html).toContain('Доступно после подключения канала ВК');
  });

  it('рендерит /client/verify-phone с инструкцией А1.2, таймером и баннером Сервисной книжки', () => {
    const html = renderToStaticMarkup(createElement(ClientVerifyPhonePage));
    expect(html).toContain('Подтверждение звонком менеджеру');
    expect(html).toContain('А1.2');
    expect(html).toContain('Сохранить Сервисную книжку на экран');
  });

  it('рендерит /client/warranty/[token] с безопасным состоянием и баннером Сервисной книжки', () => {
    const html = renderToStaticMarkup(createElement(ClientWarrantyCardPage));
    expect(html).toContain('Электронный гарантийный талон');
    expect(html).toContain('Сохранить Сервисную книжку на экран');
  });

  it('рендерит /offline на русском языке без ПДн и внешних ресурсов', () => {
    const html = renderToStaticMarkup(createElement(OfflinePage));
    expect(html).toContain('Нет подключения к интернету');
    expect(html).toContain('не сохраняются в кэше Service Worker');
    expect(html).not.toMatch(/https?:\/\//i);
  });

  it('не показывает баннер установки Сервисной книжки на главной странице /', () => {
    const html = renderToStaticMarkup(createElement(TechnicalPage));
    expect(html).toContain('web-foundation-ok');
    expect(html).not.toContain('Сохранить Сервисную книжку');
    expect(html).not.toContain('Добавить на экран');
  });

  it('рендерит остальные маршруты /staff/* и корректно вычисляет маршруты входа по ролям', () => {
    expect(renderToStaticMarkup(createElement(StaffEntryPage))).toContain('Вход в рабочее место сотрудника');
    expect(renderToStaticMarkup(createElement(StaffPasswordChangePage))).toContain('Смена пароля сотрудника');
    expect(renderToStaticMarkup(createElement(StaffMasterPage))).toContain('Рабочее место мастера');
    expect(renderToStaticMarkup(createElement(StaffManagerPage))).toContain('Рабочее место менеджера');
    expect(renderToStaticMarkup(createElement(StaffManagerPreliminaryPage))).toContain('Подтверждение голосовых кодов');

    const base = {
      staffId: '11111111-1111-4111-8111-111111111111',
      permissions: [],
    };
    expect(resolveStaffEntryRoute({ ...base, role: { id: base.staffId, code: 'TECHNICIAN', type: 'SYSTEM' }, mustChangePassword: true })).toBe('/staff/password-change');
    expect(resolveStaffEntryRoute({ ...base, role: { id: base.staffId, code: 'TECHNICIAN', type: 'SYSTEM' } })).toBe('/staff/master');
    expect(resolveStaffEntryRoute({ ...base, role: { id: base.staffId, code: 'MANAGER', type: 'SYSTEM' } })).toBe('/staff/manager');
    expect(resolveStaffEntryRoute({ ...base, role: { id: base.staffId, code: 'ADMIN', type: 'SYSTEM' } })).toBe('/crm/access');
  });

  it('ограничивает staff.credentials.manage только SYSTEM ADMIN в workspace.ts (allowedScopes и canEditGrant)', () => {
    const baseRole = { description: null, version: 1, assignedCount: 0, activeAssignedCount: 0, updatedAt: '2026-12-06T00:00:00Z', updatedBy: null };
    const adminRole = { ...baseRole, id: '11111111-1111-4111-8111-111111111111', type: 'SYSTEM' as const, code: 'ADMIN', name: 'Admin', status: 'ACTIVE' as const, permissions: [{ code: 'staff.credentials.manage', scope: 'GLOBAL' as const }] };
    const managerRole = { ...baseRole, id: '22222222-2222-4222-8222-222222222222', type: 'SYSTEM' as const, code: 'MANAGER', name: 'Manager', status: 'ACTIVE' as const, permissions: [] };
    const technicianRole = { ...baseRole, id: '33333333-3333-4333-8333-333333333333', type: 'SYSTEM' as const, code: 'TECHNICIAN', name: 'Tech', status: 'ACTIVE' as const, permissions: [] };
    const customAdminRole = { ...baseRole, id: '44444444-4444-4444-8444-444444444444', type: 'CUSTOM' as const, code: 'ADMIN', name: 'Custom', status: 'ACTIVE' as const, permissions: [] };
    const permDto = { code: 'staff.credentials.manage', module: 'staff', description: 'Manage', protected: false, scope: 'GLOBAL' as const, scopes: ['GLOBAL' as const] };

    expect(allowedScopes(adminRole, permDto)).toEqual(['GLOBAL']);
    expect(allowedScopes(managerRole, permDto)).toEqual([]);
    expect(allowedScopes(technicianRole, permDto)).toEqual([]);
    expect(allowedScopes(customAdminRole, permDto)).toEqual([]);

    const adminAccess = {
      staffId: '55555555-5555-4555-8555-555555555555',
      role: { id: adminRole.id, type: 'SYSTEM' as const, code: 'ADMIN' },
      permissions: ['roles.permissions.manage', 'staff.credentials.manage'],
      geoPermissions: [],
    };
    expect(canEditGrant(adminAccess, adminRole, permDto, false)).toBe(true);
    expect(canEditGrant(adminAccess, managerRole, permDto, false)).toBe(false);
    expect(canEditGrant(adminAccess, technicianRole, permDto, false)).toBe(false);
    expect(canEditGrant(adminAccess, customAdminRole, permDto, false)).toBe(false);
  });
});

describe('браузерный транспорт голосового подтверждения', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('передаёт FProof и ключ операции, сохраняет код при повторе и проверяет статус по тому же FProof', async () => {
    const formSessionId = '11111111-1111-4111-8111-111111111111';
    const idempotencyKey = '22222222-2222-4222-8222-222222222222';
    const preliminaryId = '33333333-3333-4333-8333-333333333333';
    const expiresAt = '2026-12-07T10:00:00.000Z';
    const serviceNumber = '+79000000000';
    const csrfToken = 'a'.repeat(43);
    const draft = {
      consent: { documentVersionId: formSessionId, evidenceId: idempotencyKey },
      appliance: { categoryId: formSessionId },
      fault: { faultIds: [preliminaryId] },
      address: { street: 'Тестовая', building: '1' },
      preferredWindows: [],
      noCall: false,
    };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { preliminaryId, code: 'A123', expiresAt, serviceNumber, replayed: false } }, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ data: { preliminaryId, code: '', expiresAt, serviceNumber, replayed: true } }))
      .mockResolvedValueOnce(Response.json({ data: { preliminaryId, expiresAt, state: 'CONSUMED' } }));
    const storage = new Map<string, string>();
    vi.stubGlobal('window', { sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
    vi.stubGlobal('fetch', fetchMock);

    const input = { formSessionId, idempotencyKey, csrfToken, draft };
    const snapshot = await submitPreliminaryForPhoneVerification(input);
    expect(snapshot).toEqual({ preliminaryId, formSessionId, code: 'A123', expiresAt, serviceNumber });
    expect(readVerifySession()).toEqual(snapshot);
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/v1/public/preliminary-intakes', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store', body: JSON.stringify({ draft }),
    }));
    const creationHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(creationHeaders.get('X-Form-Session-Id')).toBe(formSessionId);
    expect(creationHeaders.get('X-CSRF-Token')).toBe(csrfToken);
    expect(creationHeaders.get('Idempotency-Key')).toBe(idempotencyKey);
    expect(await submitPreliminaryForPhoneVerification(input)).toEqual(snapshot);
    if (snapshot === null) { throw new Error('Missing receipt'); }
    await expect(readPreliminaryStatus(snapshot)).resolves.toEqual({ expiresAt, state: 'CONSUMED' });
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/v1/public/preliminary-intakes/${preliminaryId}/status`, expect.objectContaining({
      headers: { Accept: 'application/json', 'X-Form-Session-Id': formSessionId },
      cache: 'no-store',
    }));
  });
});
