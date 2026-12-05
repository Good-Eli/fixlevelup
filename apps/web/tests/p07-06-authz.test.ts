/**
 * P07-06a · web half of `p07-06-authz` (docs/P07-06-CONTRACT.md §4.1 rule 2, §8) and the
 * P07-STORE half (docs/P07-STORE-CONTRACT.md §4.3, D109): the `access()` decoder keeps
 * `channelPermissions` AND `cloudWitnessPermissions`, and `workspace.ts` shows `channels.*`
 * and `cloud.witness.*` only on the SYSTEM ADMIN role at GLOBAL, keeps the ADMIN role
 * assignable in `people.tsx`, and never lets a removed code be self-issued.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, CHANNEL_ADMIN_CAPABILITIES, CLOUD_WITNESS_CAPABILITIES, isChannelAdminCapability,
  isCloudWitnessCapability, type Access, type Permission, type Role } from '../app/crm/access/api';
import { allowedScopes, canEditGrant, delegable } from '../app/crm/access/workspace';

const actorId = '22222222-2222-4222-8222-222222222222';
const adminRoleId = '33333333-3333-4333-8333-333333333333';
const token = 'x'.repeat(43);
const ALL = [...CHANNEL_ADMIN_CAPABILITIES];
const WITNESS = [...CLOUD_WITNESS_CAPABILITIES];
const res = (data: unknown) => Response.json({ data }, { status: 200 });
const stub = () => { const fn = vi.fn<typeof fetch>(); vi.stubGlobal('fetch', fn); return fn; };
afterEach(() => { vi.unstubAllGlobals(); });

const adminRole: Role = { id: adminRoleId, code: 'ADMIN', type: 'SYSTEM', status: 'ACTIVE', name: 'Администратор', description: '',
  version: 4, updatedAt: 'test', updatedBy: null, activeAssignedCount: 1, assignedCount: 1,
  permissions: [{ code: 'roles.permissions.manage', scope: 'GLOBAL' }, ...ALL.map(code => ({ code, scope: 'GLOBAL' as const }))] };
const managerRole: Role = { ...adminRole, id: '44444444-4444-4444-8444-444444444444', code: 'MANAGER', permissions: [] };
const customRole: Role = { ...managerRole, id: '55555555-5555-4555-8555-555555555555', code: 'CUSTOM_1', type: 'CUSTOM' };
const technicianRole: Role = { ...managerRole, id: '66666666-6666-4666-8666-666666666666', code: 'TECHNICIAN' };
const actor = (channelPermissions?: readonly (typeof ALL)[number][],
  cloudWitnessPermissions?: readonly (typeof WITNESS)[number][]): Access => ({
  staffId: actorId, role: { id: adminRoleId, code: 'ADMIN', type: 'SYSTEM' }, permissions: ['roles.permissions.manage', 'roles.read'],
  ...(channelPermissions ? { channelPermissions } : {}),
  ...(cloudWitnessPermissions ? { cloudWitnessPermissions } : {}),
});
const permission = (code: string): Permission => ({ code, scope: 'GLOBAL', scopes: ['GLOBAL'], description: code, module: 'channels', protected: false });
const witnessPermission = (code: string): Permission =>
  ({ code, scope: 'GLOBAL', scopes: ['GLOBAL'], description: code, module: 'cloud_witness', protected: false });

describe('access() decoder keeps channelPermissions', () => {
  const view = { staffId: actorId, role: { id: adminRoleId, code: 'ADMIN', type: 'SYSTEM' }, permissions: ['roles.read'] };
  it('decodes the ten codes and omits an absent field', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(res({ ...view, channelPermissions: ALL })).mockResolvedValueOnce(res(view));
    const client = api(new AbortController().signal, token);
    expect((await client.access()).channelPermissions).toEqual(ALL);
    expect(await client.access()).not.toHaveProperty('channelPermissions');
  });
  it.each([
    ['an unknown code', ['channels.readiness.record']],
    ['a foreign code', ['roles.read']],
    ['a duplicate', ['channels.options.read', 'channels.options.read']],
    ['too many entries', [...ALL, 'channels.options.read']],
    ['a non-array', 'channels.options.read'],
  ])('fails closed on %s', async (_name, channelPermissions) => {
    stub().mockResolvedValueOnce(res({ ...view, channelPermissions }));
    await expect(api(new AbortController().signal, token).access()).rejects.toThrow();
  });
  it('keeps the predicate local and closed', () => {
    expect(ALL).toHaveLength(10);
    expect(isChannelAdminCapability('channels.live.acceptance.record')).toBe(false);
    expect(isChannelAdminCapability('channels.settings.manage')).toBe(true);
  });
  it('rejects a drifted channels.* catalog row', async () => {
    stub().mockResolvedValueOnce(res({ items: [{ ...permission('channels.options.publish'), scopes: ['CITY', 'GLOBAL'] }] }));
    await expect(api(new AbortController().signal, token).catalog()).rejects.toThrow();
  });
});

describe('workspace.ts: channels.* is SYSTEM ADMIN, GLOBAL only', () => {
  it('allowedScopes offers GLOBAL on SYSTEM ADMIN and nothing on MANAGER, CUSTOM or TECHNICIAN', () => {
    for (const code of ALL) {
      expect(allowedScopes(adminRole, permission(code))).toEqual(['GLOBAL']);
      for (const role of [managerRole, customRole, technicianRole]) { expect(allowedScopes(role, permission(code))).toEqual([]); }
    }
  });
  it('delegable keeps the ADMIN role assignable only when the actor holds every channels.* grant', () => {
    expect(delegable(actor(ALL), adminRole)).toBe(true);
    expect(delegable(actor(ALL.filter(code => code !== 'channels.options.publish')), adminRole)).toBe(false);
    expect(delegable(actor(), adminRole)).toBe(false);
    expect(delegable(actor(ALL), { ...adminRole, permissions: [{ code: 'channels.options.publish', scope: 'CITY' }] })).toBe(false);
  });
  it('canEditGrant: SYSTEM ADMIN only; a removed code cannot be re-enabled by self-issue', () => {
    for (const code of ALL) {
      expect(canEditGrant(actor(ALL), adminRole, permission(code), false)).toBe(true);
      expect(canEditGrant(actor(ALL), managerRole, permission(code), false)).toBe(false);
      expect(canEditGrant(actor(ALL), customRole, permission(code), false)).toBe(false);
    }
    const removed = { ...adminRole, permissions: adminRole.permissions.filter(g => g.code !== 'channels.evidence.attest') };
    const without = actor(ALL.filter(code => code !== 'channels.evidence.attest'));
    expect(canEditGrant(without, removed, permission('channels.evidence.attest'), false)).toBe(false);
    // Retained (still enabled) codes stay editable, so the set can be saved or narrowed.
    expect(canEditGrant(without, adminRole, permission('channels.evidence.attest'), false)).toBe(true);
    expect(canEditGrant({ ...actor(ALL), permissions: ['roles.read'] }, adminRole, permission('channels.options.read'), false)).toBe(false);
  });
});

describe('P07-STORE: access() decoder keeps cloudWitnessPermissions', () => {
  const view = { staffId: actorId, role: { id: adminRoleId, code: 'ADMIN', type: 'SYSTEM' }, permissions: ['roles.read'] };
  it('decodes the two codes and omits an absent field', async () => {
    const fn = stub();
    fn.mockResolvedValueOnce(res({ ...view, cloudWitnessPermissions: WITNESS })).mockResolvedValueOnce(res(view));
    const client = api(new AbortController().signal, token);
    expect((await client.access()).cloudWitnessPermissions).toEqual(WITNESS);
    expect(await client.access()).not.toHaveProperty('cloudWitnessPermissions');
  });
  it.each([
    ['an unknown code', ['cloud.witness.write']],
    ['a foreign code', ['channels.options.read']],
    ['a duplicate', ['cloud.witness.read', 'cloud.witness.read']],
    ['too many entries', [...WITNESS, 'cloud.witness.read']],
    ['a non-array', 'cloud.witness.read'],
  ])('fails closed on %s', async (_name, cloudWitnessPermissions) => {
    stub().mockResolvedValueOnce(res({ ...view, cloudWitnessPermissions }));
    await expect(api(new AbortController().signal, token).access()).rejects.toThrow();
  });
  it('keeps the predicate local and closed', () => {
    expect(WITNESS).toEqual(['cloud.witness.read', 'cloud.witness.manage']);
    expect(isCloudWitnessCapability('cloud.witness.read')).toBe(true);
    expect(isCloudWitnessCapability('cloud.witness.manage')).toBe(true);
    expect(isCloudWitnessCapability('cloud.witness.write')).toBe(false);
    expect(isCloudWitnessCapability('channels.options.read')).toBe(false);
  });
  it('rejects a drifted cloud.witness.* catalog row', async () => {
    // §4.3: the row must be an ordinary (never protected) GLOBAL row of the exact
    // `cloud_witness` module with a single GLOBAL scope — every other shape is refused.
    for (const drifted of [
      { ...witnessPermission('cloud.witness.read'), protected: true },
      { ...witnessPermission('cloud.witness.read'), module: 'channels' },
      { ...witnessPermission('cloud.witness.read'), scopes: ['CITY', 'GLOBAL'] },
    ]) {
      stub().mockResolvedValueOnce(res({ items: [drifted] }));
      await expect(api(new AbortController().signal, token).catalog()).rejects.toThrow();
    }
    // The reviewed shape is accepted, so the refusals above are caused by the drift alone.
    stub().mockResolvedValueOnce(res({ items: [witnessPermission('cloud.witness.read')] }));
    const catalog = await api(new AbortController().signal, token).catalog();
    expect(catalog.map(item => item.code)).toEqual(['cloud.witness.read']);
  });
});

describe('P07-STORE workspace.ts: cloud.witness.* is SYSTEM ADMIN, GLOBAL only', () => {
  it('allowedScopes offers GLOBAL on SYSTEM ADMIN and nothing on MANAGER, CUSTOM or TECHNICIAN', () => {
    for (const code of WITNESS) {
      expect(allowedScopes(adminRole, witnessPermission(code))).toEqual(['GLOBAL']);
      for (const role of [managerRole, customRole, technicianRole]) {
        expect(allowedScopes(role, witnessPermission(code))).toEqual([]);
      }
    }
  });
  it('delegable keeps the ADMIN role assignable only when the actor holds every cloud.witness.* grant', () => {
    const withWitness = (codes: readonly (typeof WITNESS)[number][]): Role => ({
      ...adminRole, permissions: [...adminRole.permissions, ...codes.map(code => ({ code, scope: 'GLOBAL' as const }))] });
    expect(delegable(actor(ALL, WITNESS), withWitness(WITNESS))).toBe(true);
    expect(delegable(actor(ALL, WITNESS.filter(code => code !== 'cloud.witness.manage')),
      withWitness(WITNESS))).toBe(false);
    expect(delegable(actor(ALL), withWitness(WITNESS))).toBe(false);
    // A CITY-scoped witness grant is never delegable, whatever the actor holds.
    expect(delegable(actor(ALL, WITNESS),
      { ...withWitness([]), permissions: [...adminRole.permissions, { code: 'cloud.witness.read', scope: 'CITY' }] }))
      .toBe(false);
  });
  it('canEditGrant: SYSTEM ADMIN only; a removed code cannot be re-enabled by self-issue', () => {
    for (const code of WITNESS) {
      expect(canEditGrant(actor(ALL, WITNESS), adminRole, witnessPermission(code), false)).toBe(true);
      expect(canEditGrant(actor(ALL, WITNESS), managerRole, witnessPermission(code), false)).toBe(false);
      expect(canEditGrant(actor(ALL, WITNESS), customRole, witnessPermission(code), false)).toBe(false);
    }
    const removed = { ...adminRole,
      permissions: adminRole.permissions.filter(g => g.code !== 'cloud.witness.manage') };
    const without = actor(ALL, WITNESS.filter(code => code !== 'cloud.witness.manage'));
    expect(canEditGrant(without, removed, witnessPermission('cloud.witness.manage'), false)).toBe(false);
    // Retained (still enabled) codes stay editable, so the set can be saved or narrowed.
    const retaining = { ...adminRole,
      permissions: [...adminRole.permissions, { code: 'cloud.witness.manage', scope: 'GLOBAL' as const }] };
    expect(canEditGrant(without, retaining, witnessPermission('cloud.witness.manage'), false)).toBe(true);
  });
});
