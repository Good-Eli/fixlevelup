/**
 * P07-STORE · CRM «Настройки → Облачный журнал безопасности» (docs/P07-STORE-CONTRACT.md §4.5).
 * Rendered with `react-dom/server` `renderToStaticMarkup` in the standard Vitest
 * `environment: 'node'`: no jsdom and no @testing-library/react are used.
 * The HTTP client is exercised through a fake `fetch`, so the ETag/If-Match flow,
 * strict decoders and the «no blind retry on 409/412/428» rule are real code paths.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Access, type CloudWitnessCapability, type Identity, type Permission, type Role } from '../app/crm/access/api';
import {
  CloudWitnessSwitchDialog, CloudWitnessOverview, CloudWitnessRegisterForm,
  cloudWitnessSwitchEligibility, createCloudWitnessController,
} from '../app/crm/access/cloud-witness';
import {
  CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION, CLOUD_WITNESS_SEED_REVISION_ID,
  cloudWitnessBucket, cloudWitnessDigest, cloudWitnessKeyPrefix, cloudWitnessReason, cloudWitnessRegisterInput,
  cloudWitnessSecretRef, createCloudWitnessIO, decodeCloudWitnessProbeResult, decodeCloudWitnessRegisterResult,
  decodeCloudWitnessSettings, decodeCloudWitnessSwitchResult, hasCloudWitness, parseCloudWitnessEtag,
  type CloudWitnessIO, type CloudWitnessProfile, type CloudWitnessSettings,
} from '../app/crm/access/cloud-witness-client';import { P03Desk, p03Tabs } from '../app/crm/access/management';
import type { Read, WriteCommand } from '../app/crm/access/management-ui';
import { allowedScopes, canEditGrant, delegable, type Snapshot } from '../app/crm/access/workspace';

const STAFF_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ROLE_ID = '22222222-2222-4222-8222-222222222222';
const REVISION_ID = '33333333-3333-4333-8333-333333333333';
const FAIL_REVISION_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_REVISION_ID = '66666666-6666-4666-8666-666666666666';
const EXPIRED_REVISION_ID = '77777777-7777-4777-8777-777777777777';
const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
/** Snapshot fetch clock used by the markup fixtures (probe validity is judged against it). */
const AS_OF = Date.parse('2026-12-04T12:00:00.000Z');
const CSRF = 'x'.repeat(43);
const actor: Identity = { staffId: STAFF_ID, csrf: CSRF, authVersion: 1 };
const adminRole = { id: ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM' as const };
const noRead: Read = () => { throw new Error('unexpected P03 read'); };
const noWrite: WriteCommand = () => { throw new Error('unexpected P03 write'); };
const noop = () => undefined;

function accessWith(...codes: CloudWitnessCapability[]): Access {
  return { staffId: STAFF_ID, role: adminRole, permissions: ['roles.permissions.manage', 'roles.read'],
    ...(codes.length === 0 ? {} : { cloudWitnessPermissions: codes }) };
}
const readOnly = accessWith('cloud.witness.read');
const managing = accessWith('cloud.witness.read', 'cloud.witness.manage');
const withoutCloud = accessWith();

function profile(overrides: Partial<CloudWitnessProfile> = {}): CloudWitnessProfile {
  // EXACTLY the `GET /settings` projection of docs/API.md §12.4: no `secretRef` and no
  // `reason` (the registration reason belongs to the audit trail of the revision, not to this
  // DTO). An earlier fixture invented `reason`, which hid a real server/client mismatch: the
  // decoder required a field the server never sends, so the tab failed closed on live data
  // while this suite stayed green.
  return { id: REVISION_ID, profileCode: 'YANDEX_CLOUD', revision: 2, endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness',
    configurationDigest: 'a'.repeat(64),
    createdAt: '2026-12-04T09:00:00.000Z', lastProbeStatus: 'PASS', lastProbeAt: '2026-12-04T09:30:00.000Z',
    lastProbeValidUntil: '2099-12-05T09:30:00.000Z', ...overrides };
}
function seedProfile(): CloudWitnessProfile {
  return profile({ id: CLOUD_WITNESS_SEED_REVISION_ID, revision: 1, bucket: 'unconfigured-bootstrap-placeholder',
    keyPrefix: 'bootstrap-placeholder', configurationDigest: '0'.repeat(64),
    lastProbeStatus: null, lastProbeAt: null, lastProbeValidUntil: null });
}
function settings(overrides: Partial<CloudWitnessSettings> = {}): CloudWitnessSettings {
  return { activeGeneration: 1, activeProfileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID, activeProfileCode: 'YANDEX_CLOUD',
    rowVersion: 3,
    generations: [{ generation: 1, profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID, profileCode: 'YANDEX_CLOUD',
      activatedAt: '2026-12-04T09:00:00.000Z', reason: 'Initial P07-STORE bootstrap generation 1' }],
    profiles: [seedProfile(), profile(), profile({ id: FAIL_REVISION_ID, revision: 3, lastProbeStatus: 'FAIL',
      lastProbeValidUntil: null })],
    ...overrides };
}
const snapshotOf = (access: Access): Snapshot => ({ access, roles: [], catalog: [], people: [], self: null });
const offline: CloudWitnessIO = {
  settings: () => Promise.reject(new Error('offline')),
  register: () => Promise.reject(new Error('offline')),
  probe: () => Promise.reject(new Error('offline')),
  switchProfile: () => Promise.reject(new Error('offline')),
};
function overview(access: Access, data: CloudWitnessSettings, asOf = AS_OF) {
  return renderToStaticMarkup(createElement(CloudWitnessOverview, { settings: data, etag: '"v3"', asOf,
    manage: hasCloudWitness(access, 'cloud.witness.manage'), busy: false, probe: null,
    onRegister: noop, onProbe: noop, onSwitch: noop }));
}
function buttonTags(markup: string): string[] { return markup.match(/<button\b[^>]*>/gu) ?? []; }

describe('P07-STORE visibility and RBAC projection', () => {
  it('shows the settings tab only with cloud.witness.read and keeps an unrighted admin at zero tabs', () => {
    expect(p03Tabs(withoutCloud)).toEqual([]);
    expect(hasCloudWitness(withoutCloud, 'cloud.witness.read')).toBe(false);
    expect(p03Tabs(readOnly).map(tab => tab.id)).toEqual(['settings']);
    expect(p03Tabs(managing).map(tab => tab.id)).toEqual(['settings']);
  });
  it('requires the SYSTEM ADMIN role for hasCloudWitness', () => {
    const manager = { ...readOnly, role: { ...adminRole, code: 'MANAGER' } };
    const custom = { ...readOnly, role: { ...adminRole, type: 'CUSTOM' as const } };
    expect(hasCloudWitness(manager, 'cloud.witness.read')).toBe(false);
    expect(hasCloudWitness(custom, 'cloud.witness.read')).toBe(false);
    expect(hasCloudWitness({ ...readOnly, cloudWitnessPermissions: ['cloud.witness.manage'] }, 'cloud.witness.read')).toBe(false);
  });
  it('renders the cloud witness section for a SYSTEM ADMIN without any P03 bootstrap rights', () => {
    const markup = renderToStaticMarkup(createElement(P03Desk, { data: snapshotOf(readOnly), section: 'settings',
      read: noRead, write: noWrite, cloudWitness: offline }));
    expect(markup).toContain('Настройки и справочники');
    expect(markup).toContain('Облачный журнал безопасности');
    expect(markup).toContain('Загрузить состояние');
  });
  it('renders neither the tab nor the section without cloud.witness.read', () => {
    const markup = renderToStaticMarkup(createElement(P03Desk, { data: snapshotOf(withoutCloud), section: 'settings',
      read: noRead, write: noWrite, cloudWitness: offline }));
    expect(markup).not.toContain('Облачный журнал безопасности');
  });
  it('keeps workspace.ts cloud.witness.* rules closed to non-admins and non-GLOBAL scopes', () => {
    const permission = (code: string, scopes: Permission['scopes'] = ['GLOBAL']): Permission =>
      ({ code, scope: 'GLOBAL', scopes, description: code, module: 'cloud_witness', protected: false });
    const manager: Role = { id: ADMIN_ROLE_ID, code: 'MANAGER', type: 'SYSTEM', status: 'ACTIVE', name: 'Менеджер',
      description: null, version: 1, updatedAt: 'test', updatedBy: null, assignedCount: 0, activeAssignedCount: 0, permissions: [] };
    const admin: Role = { ...manager, code: 'ADMIN' };
    expect(allowedScopes(admin, permission('cloud.witness.read'))).toEqual(['GLOBAL']);
    expect(allowedScopes(manager, permission('cloud.witness.read'))).toEqual([]);
    const granted = { ...admin, permissions: [{ code: 'cloud.witness.read', scope: 'GLOBAL' as const }] };
    expect(delegable(managing, granted)).toBe(true);
    const grantedManage = { ...admin, permissions: [{ code: 'cloud.witness.manage', scope: 'GLOBAL' as const }] };
    expect(delegable(managing, grantedManage)).toBe(true);
    expect(delegable(readOnly, grantedManage)).toBe(false);
    expect(delegable(managing, { ...grantedManage, permissions: [{ code: 'cloud.witness.manage', scope: 'CITY' }] })).toBe(false);
    expect(canEditGrant(managing, admin, permission('cloud.witness.read'), false)).toBe(true);
    expect(canEditGrant(managing, manager, permission('cloud.witness.read'), false)).toBe(false);
    const removed = { ...admin, permissions: [] };
    expect(canEditGrant(readOnly, removed, permission('cloud.witness.manage'), false)).toBe(false);
    expect(canEditGrant(managing, granted, permission('cloud.witness.read'), false)).toBe(true);
  });
});

describe('P07-STORE access()/catalog() decoders', () => {
  const view = { staffId: STAFF_ID, role: { id: ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM' }, permissions: ['roles.read'] };
  const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
  afterEach(() => { vi.unstubAllGlobals(); });
  it('decodes the two codes and omits an absent projection', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(Response.json({ data: { ...view, cloudWitnessPermissions: ['cloud.witness.read', 'cloud.witness.manage'] } }))
      .mockResolvedValueOnce(Response.json({ data: view }));
    const client = api(new AbortController().signal);
    expect((await client.access()).cloudWitnessPermissions).toEqual(['cloud.witness.read', 'cloud.witness.manage']);
    expect(await client.access()).not.toHaveProperty('cloudWitnessPermissions');
  });
  it.each([
    ['a foreign code', ['roles.read']],
    ['an unknown cloud code', ['cloud.witness.publish']],
    ['a duplicate', ['cloud.witness.read', 'cloud.witness.read']],
    ['too many entries', ['cloud.witness.read', 'cloud.witness.manage', 'cloud.witness.read']],
    ['a non-array', 'cloud.witness.read'],
  ])('fails closed on %s', async (_name, cloudWitnessPermissions) => {
    stub().mockResolvedValueOnce(Response.json({ data: { ...view, cloudWitnessPermissions } }));
    await expect(api(new AbortController().signal).access()).rejects.toThrow();
  });
  it('rejects a drifted cloud.witness.* catalog row', async () => {
    const row = { code: 'cloud.witness.read', scope: 'GLOBAL', scopes: ['GLOBAL'], description: 'read', module: 'cloud_witness', protected: false };
    const fn = stub();
    fn.mockResolvedValueOnce(Response.json({ data: { items: [row] } }))
      .mockResolvedValueOnce(Response.json({ data: { items: [{ ...row, module: 'cloud' }] } }))
      .mockResolvedValueOnce(Response.json({ data: { items: [{ ...row, protected: true }] } }))
      .mockResolvedValueOnce(Response.json({ data: { items: [{ ...row, scopes: ['CITY', 'GLOBAL'] }] } }));
    const client = api(new AbortController().signal);
    expect(await client.catalog()).toHaveLength(1);
    await expect(client.catalog()).rejects.toThrow('Invalid cloud witness catalog permission');
    await expect(client.catalog()).rejects.toThrow('Invalid cloud witness catalog permission');
    await expect(client.catalog()).rejects.toThrow('Invalid cloud witness catalog permission');
  });
});

describe('P07-STORE cloud witness section markup', () => {
  it('renders the active profile, generation, rowVersion and the seed placeholder warning', () => {
    const markup = overview(readOnly, settings());
    expect(markup).toContain('Облачный журнал');
    expect(markup).toContain('Яндекс Облако на бесплатном тарифе по умолчанию');
    expect(markup).toContain('не настроен');
    expect(markup).toContain(CLOUD_WITNESS_SEED_REVISION_ID);
    expect(markup).toContain('rowVersion');
    expect(markup).toContain('История поколений');
    expect(markup).toContain('Initial P07-STORE bootstrap generation 1');
  });
  it('renders the human label of the dedicated object storage profile without the seed warning', () => {
    const markup = overview(readOnly, settings({ activeGeneration: 2, activeProfileRevisionId: REVISION_ID,
      activeProfileCode: 'YANDEX_OBJECT_STORAGE',
      generations: [
        { generation: 1, profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID, profileCode: 'YANDEX_CLOUD',
          activatedAt: '2026-12-04T09:00:00.000Z', reason: 'Initial P07-STORE bootstrap generation 1' },
        { generation: 2, profileRevisionId: REVISION_ID, profileCode: 'YANDEX_OBJECT_STORAGE',
          activatedAt: '2026-12-04T10:00:00.000Z', reason: 'Переключение на коммерческий бакет' },
      ] }));
    expect(markup).toContain('Выделенный бакет Yandex Object Storage');
    expect(markup).not.toContain('не настроен');
    expect(markup).toContain('Переключение на коммерческий бакет');
  });
  it('renders lastProbeStatus, lastProbeAt and lastProbeValidUntil for every revision', () => {
    const markup = overview(readOnly, settings());
    expect(markup).toContain('PASS');
    expect(markup).toContain('FAIL');
    expect(markup).toContain('Нет данных');
    expect(markup).toContain('2026-12-04T09:30:00.000Z');
    expect(markup).toContain('2099-12-05T09:30:00.000Z');
  });
  it('renders Register/Probe/Switch disabled without cloud.witness.manage and enabled with it', () => {
    const disabled = overview(readOnly, settings());
    expect(disabled).toContain('Probe');
    expect(disabled).toContain('Switch');
    expect(buttonTags(disabled).length).toBeGreaterThan(0);
    expect(buttonTags(disabled).every(tag => tag.includes('disabled'))).toBe(true);
    const enabled = overview(managing, settings({ profiles: [seedProfile(), profile()] }));
    expect(buttonTags(enabled).length).toBeGreaterThan(0);
    expect(buttonTags(enabled).every(tag => !tag.includes('disabled'))).toBe(true);
  });
  it('never renders raw key inputs: the Register form carries only the external secretRef', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessRegisterForm, { manage: true, busy: false, onSubmit: noop }));
    expect(markup).toContain('name="secretRef"');
    expect(markup).toContain('name="bucket"');
    expect(markup).toContain('name="keyPrefix"');
    expect(markup).toContain('name="configurationDigest"');
    expect(markup).toContain('name="reason"');
    expect(markup).not.toContain('accessKeyId');
    expect(markup).not.toContain('secretAccessKey');
    expect(markup).toContain(CLOUD_WITNESS_ENDPOINT);
    expect(markup).toContain(CLOUD_WITNESS_REGION);
  });
  it('disables the whole Register form without cloud.witness.manage', () => {
    const markup = renderToStaticMarkup(createElement(CloudWitnessRegisterForm, { manage: false, busy: false, onSubmit: noop }));
    expect(markup).toContain('disabled');
    expect(markup).not.toContain('accessKeyId');
  });
  it('requires a fresh PASS probe and shows the confirmed ETag in the Switch dialog', () => {
    const fresh = renderToStaticMarkup(createElement(CloudWitnessSwitchDialog, { profile: profile(), etag: '"v7"',
      eligibility: cloudWitnessSwitchEligibility(profile(), settings(), AS_OF), busy: false, onCancel: noop, onConfirm: noop }));
    expect(fresh).toContain('"v7"'.replace(/"/gu, '&quot;'));
    expect(fresh).not.toContain('Нужна свежая успешная проба');
    expect(fresh).toContain('name="reason"');
    const staleProfile = profile({ lastProbeValidUntil: '2000-01-01T00:00:00.000Z' });
    const stale = renderToStaticMarkup(createElement(CloudWitnessSwitchDialog, {
      profile: staleProfile, etag: '"v7"', eligibility: cloudWitnessSwitchEligibility(staleProfile, settings(), AS_OF),
      busy: false, onCancel: noop, onConfirm: noop }));
    expect(stale).toContain('Нужна свежая успешная проба');
    expect(stale).toMatch(/<button[^>]*disabled[^>]*>Переключить профиль<\/button>/u);
    const missingProfile = profile({ lastProbeStatus: null, lastProbeValidUntil: null });
    const missing = renderToStaticMarkup(createElement(CloudWitnessSwitchDialog, { profile: missingProfile, etag: null,
      eligibility: cloudWitnessSwitchEligibility(missingProfile, settings(), AS_OF), busy: false, onCancel: noop, onConfirm: noop }));
    expect(missing).toContain('Нужна свежая успешная проба');
    expect(missing).toContain('не загружена');
  });
});

describe('P07-STORE strict decoders', () => {
  it('accepts the exact settings projection and never exposes secretRef', () => {
    const decoded = decodeCloudWitnessSettings(settings());
    expect(decoded.rowVersion).toBe(3);
    expect(decoded.profiles).toHaveLength(3);
    expect(JSON.stringify(decoded)).not.toContain('secretRef');
  });
  it.each([
    ['a zero rowVersion', () => ({ ...settings(), rowVersion: 0 })],
    ['a non-uuid active revision', () => ({ ...settings(), activeProfileRevisionId: 'not-a-uuid' })],
    ['an unknown active profile code', () => ({ ...settings(), activeProfileCode: 'AWS_S3' })],
    ['an unknown settings field', () => ({ ...settings(), secretRef: 'env:cw_yc_main' })],
    ['a missing settings field', () => { const copy: Record<string, unknown> = { ...settings() }; delete copy['profiles']; return copy; }],
    ['a secretRef inside a profile', () => ({ ...settings(), profiles: [{ ...profile(), secretRef: 'env:cw_yc_main' }] })],
    ['a duplicated generation', () => ({ ...settings(), generations: [settings().generations[0], settings().generations[0]] })],
    ['an unregistered active generation', () => ({ ...settings(), activeGeneration: 9 })],
    ['a drifted profile endpoint', () => ({ ...settings(), profiles: [{ ...profile(), endpoint: 'https://example.invalid' }] })],
    ['an uppercase bucket', () => ({ ...settings(), profiles: [{ ...profile(), bucket: 'FixLevelUp' }] })],
    ['a double slash in keyPrefix', () => ({ ...settings(), profiles: [{ ...profile(), keyPrefix: 'a//b' }] })],
    ['a dotdot segment in keyPrefix', () => ({ ...settings(), profiles: [{ ...profile(), keyPrefix: 'a/../b' }] })],
  ])('rejects %s', (_name, payload) => {
    expect(() => decodeCloudWitnessSettings(payload())).toThrow();
  });
  it('rejects malformed receipts instead of coercing them', () => {
    const register = { applied: true, replayed: false, entityId: REVISION_ID, profileCode: 'YANDEX_CLOUD', revision: 3 };
    expect(decodeCloudWitnessRegisterResult(register)).toMatchObject({ revision: 3, applied: true });
    for (const bad of [{ ...register, applied: false }, { ...register, revision: 0 }, { ...register, profileCode: 'AWS_S3' },
      { ...register, entityId: 'nope' }, { ...register, extra: true }]) {
      expect(() => decodeCloudWitnessRegisterResult(bad)).toThrow();
    }
    const probe = { applied: true, replayed: false, probeId: REVISION_ID, status: 'PASS', reasonCode: null, validUntil: null };
    expect(decodeCloudWitnessProbeResult(probe)).toMatchObject({ status: 'PASS', reasonCode: null });
    expect(() => decodeCloudWitnessProbeResult({ ...probe, status: 'OK' })).toThrow();
    expect(() => decodeCloudWitnessProbeResult({ ...probe, reasonCode: 'lowercase' })).toThrow();
    expect(() => decodeCloudWitnessProbeResult({ ...probe, validUntil: '2026-12-05' })).toThrow();
    const switched = { applied: true, replayed: false, activeGeneration: 2, activeProfileRevisionId: REVISION_ID, rowVersion: 4 };
    expect(decodeCloudWitnessSwitchResult(switched)).toMatchObject({ rowVersion: 4 });
    expect(() => decodeCloudWitnessSwitchResult({ ...switched, rowVersion: -1 })).toThrow();
  });
  it('parses ETag strictly as "v<N>" with a positive safe integer', () => {
    expect(parseCloudWitnessEtag('"v4"')).toBe('"v4"');
    expect(parseCloudWitnessEtag('"v1"')).toBe('"v1"');
    for (const bad of [null, '', 'v4', '"v0"', '"v-1"', '"v01"', '"v4" ', 'W/"v4"', '"v4', '"v99999999999999999999"']) {
      expect(() => parseCloudWitnessEtag(bad)).toThrow();
    }
  });
});

describe('P07-STORE request validation', () => {
  it('validates bucket/keyPrefix/secretRef/configurationDigest/reason and trims reason', () => {
    expect(cloudWitnessBucket('abc')).toBe('abc');
    expect(cloudWitnessKeyPrefix('prod/witness')).toBe('prod/witness');
    expect(cloudWitnessSecretRef('env:cw_yc_main')).toBe('env:cw_yc_main');
    expect(cloudWitnessDigest('a'.repeat(64))).toBe('a'.repeat(64));
    expect(cloudWitnessReason('  Переключение профиля  ')).toBe('Переключение профиля');
    for (const bad of ['ab', '-abc', 'abc-', 'Abc', 'abc/def']) { expect(() => cloudWitnessBucket(bad)).toThrow(); }
    for (const bad of ['/prod', 'prod/', 'Prod', 'Prod/x', 'a//b', 'a/../b']) { expect(() => cloudWitnessKeyPrefix(bad)).toThrow(); }
    for (const bad of ['', 'AB', 'ENV:cw', 'env: cw']) { expect(() => cloudWitnessSecretRef(bad)).toThrow(); }
    for (const bad of ['a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64)]) { expect(() => cloudWitnessDigest(bad)).toThrow(); }
    for (const bad of ['', '   ', 'x'.repeat(501)]) { expect(() => cloudWitnessReason(bad)).toThrow(); }
  });
  it('builds the Register input from the closed endpoint/region, not from form values', () => {
    const form = new FormData();
    form.set('profileCode', 'YANDEX_OBJECT_STORAGE');
    form.set('endpoint', 'https://example.invalid');
    form.set('region', 'us-east-1');
    form.set('bucket', 'fixlevelup-witness-prod');
    form.set('keyPrefix', 'cloud-witness');
    form.set('secretRef', 'env:cw_yc_main');
    form.set('configurationDigest', 'b'.repeat(64));
    form.set('reason', 'Регистрация ревизии');
    expect(cloudWitnessRegisterInput(form)).toEqual({ profileCode: 'YANDEX_OBJECT_STORAGE', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness', secretRef: 'env:cw_yc_main',
      configurationDigest: 'b'.repeat(64), reason: 'Регистрация ревизии' });
    form.set('profileCode', 'AWS_S3');
    expect(() => cloudWitnessRegisterInput(form)).toThrow();
  });
});

describe('P07-STORE HTTP client', () => {
  const envelope = (data: unknown) => ({ data, meta: { requestId: REQUEST_ID } });
  const json = (data: unknown, status = 200, etag?: string) => new Response(JSON.stringify(envelope(data)),
    { status, headers: { 'content-type': 'application/json', ...(etag === undefined ? {} : { etag }) } });
  const problem = (status: number, code: string) => new Response(JSON.stringify({ code }),
    { status, headers: { 'content-type': 'application/problem+json' } });
  const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
  const io = () => createCloudWitnessIO(new AbortController().signal, actor);
  const header = (init: RequestInit | undefined, name: string) =>
    init?.headers === undefined ? null : new Headers(init.headers).get(name);
  const bodyText = (init: RequestInit | undefined): string => {
    const body = init?.body;
    if (typeof body !== 'string') { throw new Error('expected a JSON string body'); }
    return body;
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('reads ETag on GET /settings with a same-origin, no-store request and no mutation headers', async () => {
    const fn = stub(); fn.mockResolvedValueOnce(json(settings(), 200, '"v3"'));
    const result = await io().settings();
    expect(result.etag).toBe('"v3"');
    expect(result.settings.rowVersion).toBe(3);
    expect(fn).toHaveBeenCalledTimes(1);
    const call = fn.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/admin/cloud-witness/settings');
    expect(call?.[1]).toMatchObject({ method: 'GET', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error' });
    expect(header(call?.[1], 'etag')).toBeNull();
    expect(header(call?.[1], 'x-csrf-token')).toBeNull();
    expect(header(call?.[1], 'idempotency-key')).toBeNull();
    expect(header(call?.[1], 'if-match')).toBeNull();
    expect(header(call?.[1], 'x-auth-request')).toBe('1');
  });
  it('registers a revision with CSRF and an idempotency key but never If-Match', async () => {
    const fn = stub(); fn.mockResolvedValueOnce(json({ applied: true, replayed: false, entityId: REVISION_ID,
      profileCode: 'YANDEX_CLOUD', revision: 3 }, 201));
    const result = await io().register({ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
      bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness', secretRef: 'env:cw_yc_main',
      configurationDigest: 'b'.repeat(64), reason: 'Регистрация ревизии' });
    expect(result.revision).toBe(3);
    const call = fn.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/admin/cloud-witness/profiles');
    expect(call?.[1]?.method).toBe('POST');
    expect(header(call?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(header(call?.[1], 'idempotency-key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(header(call?.[1], 'if-match')).toBeNull();
    expect(JSON.parse(bodyText(call?.[1]))).toEqual({ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness-prod', keyPrefix: 'cloud-witness',
      secretRef: 'env:cw_yc_main', configurationDigest: 'b'.repeat(64), reason: 'Регистрация ревизии' });
  });
  it('probes a revision with an empty JSON body and no If-Match', async () => {
    const fn = stub(); fn.mockResolvedValueOnce(json({ applied: true, replayed: false, probeId: REVISION_ID,
      status: 'PASS', reasonCode: null, validUntil: '2099-12-05T09:30:00.000Z' }));
    const result = await io().probe(REVISION_ID);
    expect(result.status).toBe('PASS');
    const call = fn.mock.calls[0];
    expect(call?.[0]).toBe(`/api/v1/admin/cloud-witness/profiles/${REVISION_ID}/probe`);
    expect(call?.[1]?.body).toBe('{}');
    expect(header(call?.[1], 'if-match')).toBeNull();
    expect(header(call?.[1], 'idempotency-key')).toMatch(/^[0-9a-f-]{36}$/u);
  });
  it('propagates the confirmed ETag as If-Match on POST /switch and reads the new ETag', async () => {
    const fn = stub(); fn.mockResolvedValueOnce(json({ applied: true, replayed: false, activeGeneration: 2,
      activeProfileRevisionId: REVISION_ID, rowVersion: 5 }, 200, '"v5"'));
    const result = await io().switchProfile({ targetProfileRevisionId: REVISION_ID, reason: 'Переключение профиля' }, '"v4"');
    expect(result.etag).toBe('"v5"');
    expect(result.result.activeGeneration).toBe(2);
    const call = fn.mock.calls[0];
    expect(call?.[0]).toBe('/api/v1/admin/cloud-witness/switch');
    expect(header(call?.[1], 'if-match')).toBe('"v4"');
    expect(header(call?.[1], 'x-csrf-token')).toBe(CSRF);
    expect(JSON.parse(bodyText(call?.[1]))).toEqual({ targetProfileRevisionId: REVISION_ID, reason: 'Переключение профиля' });
  });
  it('never blind-retries a rejected mutation and surfaces the conflict status/code', async () => {
    for (const [status, code] of [[412, 'CLOUD_WITNESS_VERSION_CONFLICT'], [409, 'CLOUD_WITNESS_PROBE_REQUIRED'],
      [428, 'PRECONDITION_REQUIRED']] as const) {
      const fn = stub(); fn.mockResolvedValueOnce(problem(status, code));
      const failure: unknown = await io().switchProfile({ targetProfileRevisionId: REVISION_ID, reason: 'Переключение' }, '"v4"')
        .then(() => null, (error: unknown) => error);
      expect(failure).toMatchObject({ status, code });
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.calls[0]?.[1]?.method).toBe('POST');
    }
  });
  it('fails closed on a missing/invalid ETag header and on a malformed envelope', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings())).mockResolvedValueOnce(json(settings(), 200, 'v4'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: settings() }), { status: 200, headers: { etag: '"v4"' } }))
      .mockResolvedValueOnce(json({ ...settings(), secretRef: 'env:cw_yc_main' }, 200, '"v4"'))
      .mockResolvedValueOnce(json(settings(), 200, '"v4"'));
    const client = io();
    await expect(client.settings()).rejects.toThrow();
    await expect(client.settings()).rejects.toThrow();
    await expect(client.settings()).rejects.toThrow();
    await expect(client.settings()).rejects.toThrow();
    await expect(client.settings()).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(5);
  });
  it('refuses a non-positive or non-integer rowVersion inside a settings response', async () => {
    const fn = stub(); fn.mockResolvedValueOnce(json({ ...settings(), rowVersion: 0 }, 200, '"v0"'));
    await expect(io().settings()).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('P07-STORE Switch gating and conflict-to-refresh transitions', () => {
  // The interaction tests drive the exported controller (the same state machine the
  // React component subscribes to) through the real HTTP client and a fake `fetch`,
  // so POST/GET calls, If-Match values and state transitions are production code.
  const envelope = (data: unknown) => ({ data, meta: { requestId: REQUEST_ID } });
  const json = (data: unknown, status = 200, etag?: string) => new Response(JSON.stringify(envelope(data)),
    { status, headers: { 'content-type': 'application/json', ...(etag === undefined ? {} : { etag }) } });
  const problem = (status: number, code: string) => new Response(JSON.stringify({ code }),
    { status, headers: { 'content-type': 'application/problem+json' } });
  const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
  const controller = () => createCloudWitnessController(createCloudWitnessIO(new AbortController().signal, actor));
  afterEach(() => { vi.unstubAllGlobals(); });
  const calls = (fn: ReturnType<typeof stub>, method: string) => fn.mock.calls.filter(([, init]) => init?.method === method);
  const ifMatch = (init: RequestInit | undefined): string | null =>
    init?.headers === undefined ? null : new Headers(init.headers).get('if-match');
  const secondProfile = () => profile({ id: OTHER_REVISION_ID, revision: 4 });
  const switchedSettings = (rowVersion: number, activeGeneration: number,
    activeProfileRevisionId: string): CloudWitnessSettings => {
    const generations = Array.from({ length: activeGeneration }, (_unused, index) => ({
      generation: index + 1,
      profileRevisionId: index + 1 === activeGeneration ? activeProfileRevisionId
        : index === 0 ? CLOUD_WITNESS_SEED_REVISION_ID : REVISION_ID,
      profileCode: 'YANDEX_CLOUD' as const,
      activatedAt: '2026-12-04T09:00:00.000Z',
      reason: `Поколение ${String(index + 1)}`,
    }));
    return settings({ activeGeneration, activeProfileRevisionId, rowVersion, generations });
  };

  it('disables the Switch row action for FAIL and expired probes and explains why', () => {
    const expired = profile({ id: EXPIRED_REVISION_ID, revision: 4, lastProbeValidUntil: '2026-12-04T11:00:00.000Z' });
    const markup = overview(managing, settings({ profiles: [seedProfile(), profile(),
      profile({ id: FAIL_REVISION_ID, revision: 3, lastProbeStatus: 'FAIL', lastProbeValidUntil: null }), expired] }));
    const switches = markup.match(/<button[^>]*>Switch<\/button>/gu) ?? [];
    expect(switches).toHaveLength(3);
    const disabled = switches.filter(tag => tag.includes('disabled'));
    expect(disabled).toHaveLength(2);
    expect(disabled.join(' ')).toContain('Нужна свежая успешная проба');
    expect(disabled.join(' ')).toContain('title=');
    expect(switches.filter(tag => !tag.includes('disabled'))).toHaveLength(1);
    // The gate compares the probe deadline with the LATER of the snapshot clock and `now`.
    expect(cloudWitnessSwitchEligibility(profile(), settings(), AS_OF, AS_OF)).toMatchObject({ allowed: true });
    expect(cloudWitnessSwitchEligibility(profile({ lastProbeStatus: 'FAIL', lastProbeValidUntil: null }), settings(), AS_OF, AS_OF))
      .toMatchObject({ allowed: false });
    expect(cloudWitnessSwitchEligibility(expired, settings(), AS_OF, AS_OF)).toMatchObject({ allowed: false });
    expect(cloudWitnessSwitchEligibility(profile({ lastProbeValidUntil: '2026-12-04T12:00:01.000Z' }), settings(), AS_OF, AS_OF))
      .toMatchObject({ allowed: true });
    expect(cloudWitnessSwitchEligibility(profile({ lastProbeValidUntil: '2026-12-04T12:00:00.000Z' }), settings(), AS_OF, AS_OF))
      .toMatchObject({ allowed: false });
    expect(cloudWitnessSwitchEligibility(seedProfile(), settings(), AS_OF, AS_OF)).toMatchObject({ allowed: false });
    // A probe that expires WHILE the page is open must invalidate the confirmation: the clock
    // moves forward from the snapshot, so the dialog cannot outlive the probe it was opened with.
    expect(cloudWitnessSwitchEligibility(profile({ lastProbeValidUntil: '2026-12-04T12:00:01.000Z' }),
      settings(), AS_OF, Date.parse('2026-12-04T12:00:02.000Z'))).toMatchObject({ allowed: false });
    // An out-of-order `now` can never resurrect a probe that had already expired at fetch time.
    expect(cloudWitnessSwitchEligibility(profile({ lastProbeValidUntil: '2026-12-04T11:59:59.000Z' }),
      settings(), AS_OF, Date.parse('2026-12-04T10:00:00.000Z'))).toMatchObject({ allowed: false });
  });

  it.each([
    [409, 'CLOUD_WITNESS_PROBE_EXPIRED'],
    [412, 'CLOUD_WITNESS_VERSION_CONFLICT'],
  ] as const)('closes the dialog, keeps the conflict notice and refreshes on %s without repeating the POST', async (status, code) => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings(), 200, '"v3"'))
      .mockResolvedValueOnce(problem(status, code))
      .mockResolvedValueOnce(json(settings({ rowVersion: 4 }), 200, '"v4"'));
    const ui = controller();
    await ui.load();
    expect(ui.getState().snapshot?.etag).toBe('"v3"');
    expect(ui.openSwitch(profile())).toBe(true);
    expect(ui.getState().switching).not.toBeNull();
    await ui.confirmSwitch('Переключение профиля');
    const state = ui.getState();
    expect(state.switching).toBeNull();
    expect(state.note).toContain('Конфликт состояния');
    expect(state.note).toContain('повторная отправка не выполнялась');
    expect(calls(fn, 'POST')).toHaveLength(1);
    expect(ifMatch(calls(fn, 'POST')[0]?.[1])).toBe('"v3"');
    expect(calls(fn, 'GET')).toHaveLength(2);
    expect(fn.mock.calls[2]?.[0]).toBe('/api/v1/admin/cloud-witness/settings');
    expect(state.snapshot?.etag).toBe('"v4"');
    // No blind retry: a second submit without a new dialog sends nothing.
    await ui.confirmSwitch('Переключение профиля');
    expect(calls(fn, 'POST')).toHaveLength(1);
  });

  it('discards the rejected ETag when the refresh itself fails', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings(), 200, '"v3"'))
      .mockResolvedValueOnce(problem(412, 'CLOUD_WITNESS_VERSION_CONFLICT'))
      .mockRejectedValueOnce(new TypeError('network down'));
    const ui = controller();
    await ui.load();
    expect(ui.openSwitch(profile())).toBe(true);
    await ui.confirmSwitch('Переключение профиля');
    const state = ui.getState();
    expect(state.switching).toBeNull();
    expect(state.note).toContain('Конфликт состояния');
    expect(state.note).toContain('Не удалось перечитать состояние');
    expect(state.snapshot).toBeNull();
    expect(ui.openSwitch(profile())).toBe(false);
    await ui.confirmSwitch('Переключение профиля');
    expect(calls(fn, 'POST')).toHaveLength(1);
  });

  it('consumes the returned ETag for the next If-Match even when the follow-up refresh fails', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings({ profiles: [seedProfile(), profile(), secondProfile()] }), 200, '"v3"'))
      .mockResolvedValueOnce(json({ applied: true, replayed: false, activeGeneration: 2,
        activeProfileRevisionId: REVISION_ID, rowVersion: 6 }, 200, '"v6"'))
      .mockRejectedValueOnce(new TypeError('network down'))
      .mockResolvedValueOnce(json({ applied: true, replayed: false, activeGeneration: 3,
        activeProfileRevisionId: OTHER_REVISION_ID, rowVersion: 7 }, 200, '"v7"'))
      .mockResolvedValueOnce(json(switchedSettings(7, 3, OTHER_REVISION_ID), 200, '"v7"'));
    const ui = controller();
    await ui.load();
    expect(ui.openSwitch(profile())).toBe(true);
    await ui.confirmSwitch('Первое переключение');
    const afterFirst = ui.getState();
    expect(afterFirst.note).toContain('Переключение подтверждено, но состояние не перечитано');
    expect(afterFirst.snapshot?.etag).toBe('"v6"');
    expect(afterFirst.snapshot?.settings.rowVersion).toBe(6);
    expect(ui.openSwitch(secondProfile())).toBe(true);
    await ui.confirmSwitch('Второе переключение');
    const posts = calls(fn, 'POST');
    expect(posts).toHaveLength(2);
    expect(ifMatch(posts[1]?.[1])).toBe('"v6"');
  });

  it('refuses a confirmation invalidated by a refresh and requires a new dialog', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings(), 200, '"v3"'))
      .mockResolvedValueOnce(json(settings({ rowVersion: 4, profiles: [seedProfile(),
        profile({ lastProbeStatus: 'FAIL', lastProbeValidUntil: null }) ] }), 200, '"v4"'));
    const ui = controller();
    await ui.load();
    expect(ui.openSwitch(profile())).toBe(true);
    // A successful refresh replaces the ETag and the probe state under the open dialog.
    await ui.load();
    expect(ui.getState().switching).not.toBeNull();
    expect(ui.getState().snapshot?.etag).toBe('"v4"');
    await ui.confirmSwitch('Переключение профиля');
    const state = ui.getState();
    expect(calls(fn, 'POST')).toHaveLength(0);
    expect(state.switching).toBeNull();
    expect(state.note).toContain('Переключение не отправлено');
    expect(ui.openSwitch(profile())).toBe(false);
  });

  it('uses the refreshed ETag for the next If-Match when the snapshot changed while the dialog was open', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(json(settings(), 200, '"v3"'))
      .mockResolvedValueOnce(json(settings({ rowVersion: 4 }), 200, '"v4"'))
      .mockResolvedValueOnce(json({ applied: true, replayed: false, activeGeneration: 2,
        activeProfileRevisionId: REVISION_ID, rowVersion: 5 }, 200, '"v5"'))
      .mockResolvedValueOnce(json(switchedSettings(5, 2, REVISION_ID), 200, '"v5"'));
    const ui = controller();
    await ui.load();
    expect(ui.openSwitch(profile())).toBe(true);
    await ui.load();
    expect(ui.getState().snapshot?.etag).toBe('"v4"');
    await ui.confirmSwitch('Переключение профиля');
    const posts = calls(fn, 'POST');
    expect(posts).toHaveLength(1);
    expect(ifMatch(posts[0]?.[1])).toBe('"v4"');
  });
});
