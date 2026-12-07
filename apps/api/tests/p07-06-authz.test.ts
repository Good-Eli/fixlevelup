/**
 * P07-06a · `channels.*` authority (docs/P07-06-CONTRACT.md §4.1, §8 `p07-06-authz`).
 *
 * Unit part: the closed dictionary, the `p07_admin_present` marker in
 * `AuthorizationService.policy()`, `inspectAccess`/`execute` (`channelPermissions`),
 * `withChannelAdmin` (`withProof` + `effectiveChannelAdminGrants`, each code checked
 * independently, FORBIDDEN → `CHANNEL_EVIDENCE_FORBIDDEN`), `role-policy.ts`,
 * `RolesService.projected/replacePermissions` and `StaffService.assign/requireDelegable`.
 *
 * DB part (opt-in, isolated PostgreSQL): migration 042 seeds the ten codes only on the
 * SYSTEM ADMIN role at GLOBAL, its guard trigger refuses MANAGER/CUSTOM rows (`23514`),
 * and the real services work end to end on the runtime role. The web half of the same
 * proof (`access()` decoder, `workspace.ts`) is `apps/web/tests/p07-06-authz.test.ts`.
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHANNEL_ADMIN_CAPABILITIES, isChannelAdminCapability, isPermissionCode, PERMISSION_CODES, PROTECTED_CAPABILITIES,
} from '../src/authz/capability.js';
import type { Capability, ChannelAdminCapability } from '../src/authz/capability.js';
import {
  AuthorizationError, AuthorizationService, CHANNEL_EVIDENCE_FORBIDDEN, ChannelEvidenceForbidden, effectiveChannelAdminGrants,
} from '../src/authz/authorization.service.js';
import type { AccessView, AuthorizationServiceApi, SessionProof, StaffWriteContext } from '../src/authz/authorization.service.js';
import { catalogEntry, checkReplacement, grantableScopes, permissionReplacement } from '../src/roles/role-policy.js';
import type { PermissionDto, RoleGrant } from '../src/roles/role-policy.js';
import { RolesService } from '../src/roles/roles.service.js';
import { StaffService } from '../src/staff/staff.service.js';
import { hashPassword } from '../src/staff/password.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ALL = [...CHANNEL_ADMIN_CAPABILITIES];
const staffId = '00000000-0000-4000-8000-000000000005';
const web: SessionProof = { kind: 'staff-web', token: 'A'.repeat(43) };
const telegram: SessionProof = { kind: 'staff-telegram', token: 'B'.repeat(43) };
const adminRole = { id: 'role-admin', code: 'ADMIN', role_type: 'SYSTEM' } as const;
const managerRole = { id: 'role-manager', code: 'MANAGER', role_type: 'SYSTEM' } as const;
const CHANNEL_QUERY = 'p.module=$3';

describe('the closed channels.* dictionary (D89)', () => {
  it('has exactly ten human codes, disjoint from PERMISSION_CODES and without the service codes', () => {
    expect(CHANNEL_ADMIN_CAPABILITIES).toEqual([
      'channels.connections.read', 'channels.connections.manage', 'channels.options.read', 'channels.options.manage',
      'channels.options.publish', 'channels.maintenance.manage', 'channels.evidence.attest', 'channels.readiness.run',
      'channels.live.acceptance.run', 'channels.settings.manage',
    ]);
    expect(PERMISSION_CODES).toHaveLength(56);
    for (const code of CHANNEL_ADMIN_CAPABILITIES) {
      expect(isChannelAdminCapability(code)).toBe(true);
      expect(isPermissionCode(code)).toBe(false);
    }
    for (const input of ['channels.readiness.record', 'channels.live.acceptance.record', 'channels', 'channels.*', null, {}]) {
      expect(isChannelAdminCapability(input)).toBe(false);
    }
  });
});

/** Scripted driver: each statement is matched to the first response whose fragment it
 * contains; an unmatched statement fails loudly (no unexpected query ran). */
interface Response { contains: string; rows?: unknown[]; rowCount?: number }
function pool(responses: Response[]) {
  const statements: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: (sql: string, params?: unknown[]) => {
      if (sql.startsWith('BEGIN') || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('pg_advisory_xact_lock')) {
        return Promise.resolve({ command: sql, rowCount: 0, rows: [] });
      }
      const response = responses.find(candidate => sql.includes(candidate.contains))
        ?? (sql.includes('foundation.p03_bootstrap_permissions') ? { contains: '', rows: [] } : undefined);
      if (!response) { throw new Error(`Unexpected query: ${sql}`); }
      statements.push(params ? { sql, params } : { sql });
      const rows = response.rows ?? [];
      return Promise.resolve({ rowCount: response.rowCount ?? rows.length, rows });
    },
    release: () => undefined,
  };
  const connect = () => Promise.resolve(client);
  return { service: new AuthorizationService({ connect } as unknown as Pick<import('pg').Pool, 'connect'>), statements };
}
function identity(role: 'ADMIN' | 'MANAGER'): Response[] {
  return [
    { contains: 'FROM foundation.web_sessions WHERE token_hash=$1 AND channel IN', rows: [{ staff_id: staffId, channel: 'CRM', telegram_link_id: null }] },
    { contains: 'FROM foundation.staff WHERE id=$1', rows: [{ id: staffId, role, auth_version: 0 }] },
    { contains: 'SELECT id FROM foundation.web_sessions', rows: [{ id: 'session' }] },
    { contains: 'FROM foundation.web_sessions ws', rowCount: 1 },
  ];
}
function telegramIdentity(): Response[] {
  return [
    { contains: 'FROM foundation.web_sessions WHERE token_hash=$1 AND channel=$2', rows: [{ staff_id: staffId, telegram_link_id: 'link' }] },
    { contains: 'FROM foundation.staff WHERE id=$1', rows: [{ id: staffId, role: 'TECHNICIAN', auth_version: 0 }] },
    { contains: 'FROM foundation.staff_telegram_links', rows: [{ telegram_user_id: '7000000001' }] },
    { contains: 'SELECT id FROM foundation.web_sessions', rows: [{ id: 'session' }] },
    { contains: 'FROM foundation.web_sessions ws', rowCount: 1 },
  ];
}
function policy(role: { id: string; code: string; role_type: string }, codes: readonly Capability[], marker?: boolean): Response {
  const extra = marker === undefined ? {} : { p07_admin_present: marker, p04_present: false };
  const rows = codes.length
    ? codes.map(code => ({ ...role, permission_code: code, scope_type: 'GLOBAL', protected: PROTECTED_CAPABILITIES.includes(code), ...extra }))
    : [{ ...role, permission_code: null, scope_type: null, protected: null, ...extra }];
  return { contains: 'FROM foundation.staff s', rows };
}
const geoEmpty: Response = { contains: 'geography_bootstrap_permissions', rows: [] };
const channelRows = (...codes: string[]): Response => ({ contains: CHANNEL_QUERY, rows: codes.map(code => ({ code })) });

describe('AuthorizationService: p07_admin_present marker, inspectAccess and execute', () => {
  it('never probes or loads channels.* without the 042 marker (S0/S3, strict doubles)', async () => {
    const fx = pool([...identity('ADMIN'), policy(adminRole, ['roles.read']), geoEmpty]);
    const view = await fx.service.inspectAccess(web);
    expect(view).not.toHaveProperty('channelPermissions');
    const lookup = fx.statements.find(({ sql }) => sql.includes('FROM foundation.staff s'));
    expect(lookup?.sql).toContain("to_regclass('foundation.channel_admin_command_results') IS NOT NULL AS p07_admin_present");
    expect(fx.statements.some(({ sql }) => sql.includes(CHANNEL_QUERY))).toBe(false);
  });

  it('loads the exact SYSTEM ADMIN grants only when 042 is present, and omits an empty set', async () => {
    const fx = pool([...identity('ADMIN'), policy(adminRole, ['roles.read'], true), geoEmpty,
      channelRows('channels.options.publish', 'channels.readiness.record', 'roles.read', 'channels.connections.read')]);
    const view = await fx.service.inspectAccess(web);
    // Unknown, service-only and foreign codes are not authority, even if a drifted row returns them.
    expect(view.channelPermissions).toEqual(['channels.options.publish', 'channels.connections.read']);
    const loader = fx.statements.find(({ sql }) => sql.includes(CHANNEL_QUERY));
    expect(loader?.sql).toContain('NOT p.protected AND p.active AND rp.enabled AND rp.scope_type=\'GLOBAL\'');
    expect(loader?.params).toEqual(['role-admin', ALL, 'channels']);
    const empty = pool([...identity('ADMIN'), policy(adminRole, ['roles.read'], true), geoEmpty, channelRows()]);
    expect(await empty.service.inspectAccess(web)).not.toHaveProperty('channelPermissions');
  });

  it('does not query channels.* for a manager or a Telegram principal even with the marker', async () => {
    const manager = pool([...identity('MANAGER'), policy(managerRole, [], true), geoEmpty]);
    expect(await manager.service.inspectAccess(web)).not.toHaveProperty('channelPermissions');
    expect(manager.statements.some(({ sql }) => sql.includes(CHANNEL_QUERY))).toBe(false);
    const tg = pool([...telegramIdentity(), policy({ id: 'role-tech', code: 'TECHNICIAN', role_type: 'SYSTEM' }, [], true), geoEmpty]);
    expect(await tg.service.inspectAccess(telegram)).not.toHaveProperty('channelPermissions');
    expect(tg.statements.find(({ sql }) => sql.includes('FROM foundation.staff s'))?.sql).not.toContain('p07_admin_present');
    expect(tg.statements.some(({ sql }) => sql.includes(CHANNEL_QUERY))).toBe(false);
  });

  it('hands channelPermissions to roles.permissions.manage / staff.role.assign writes only', async () => {
    for (const capability of ['roles.permissions.manage', 'staff.role.assign'] as const) {
      const fx = pool([...identity('ADMIN'), policy(adminRole, [capability], true), geoEmpty, channelRows(...ALL)]);
      const seen = await fx.service.authorizeForWrite(web, capability, { kind: 'GLOBAL' }, ctx => Promise.resolve(ctx.channelPermissions));
      expect(seen).toEqual(ALL);
    }
    for (const [mode, capability] of [['read', 'roles.read'], ['write', 'staff.create'], ['write', 'roles.update']] as const) {
      const fx = pool([...identity('ADMIN'), policy(adminRole, [capability], true), geoEmpty, channelRows(...ALL)]);
      const run = (ctx: StaffWriteContext) => Promise.resolve(ctx.channelPermissions);
      const seen = mode === 'read'
        ? await fx.service.authorizeForRead(web, capability, { kind: 'GLOBAL' }, run)
        : await fx.service.authorizeForWrite(web, capability, { kind: 'GLOBAL' }, run);
      expect(seen).toBeUndefined();
      expect(fx.statements.find(({ sql }) => sql.includes('FROM foundation.staff s'))?.sql).not.toContain('p07_admin_present');
      expect(fx.statements.some(({ sql }) => sql.includes(CHANNEL_QUERY))).toBe(false);
    }
  });

  it('effectiveChannelAdminGrants is fail-closed without a query for a non-admin role or Telegram', async () => {
    const queried: string[] = [];
    const client = { query: (sql: string) => { queried.push(sql); return Promise.resolve({ rows: [], rowCount: 0 }); } } as unknown as PoolClient;
    const principal = { kind: 'staff-web', staffId, role: 'MANAGER', authVersion: 0 } as const;
    await expect(effectiveChannelAdminGrants(client, principal, { id: 'r', type: 'SYSTEM', code: 'MANAGER' })).resolves.toEqual([]);
    await expect(effectiveChannelAdminGrants(client, principal, { id: 'r', type: 'CUSTOM', code: 'ADMIN' })).resolves.toEqual([]);
    await expect(effectiveChannelAdminGrants(client, { kind: 'staff-telegram', staffId, role: 'TECHNICIAN', authVersion: 0, telegramUserId: '1' },
      { id: 'r', type: 'SYSTEM', code: 'ADMIN' })).resolves.toEqual([]);
    expect(queried).toEqual([]);
  });
});

describe('withChannelAdmin: withProof + effectiveChannelAdminGrants, every code independently', () => {
  it('passes the locked context to the callback when all required codes are held', async () => {
    const fx = pool([...identity('ADMIN'), policy(adminRole, ['roles.read']), geoEmpty, channelRows(...ALL)]);
    const seen = await fx.service.withChannelAdmin(web, ['channels.options.publish', 'channels.options.read'], ctx =>
      Promise.resolve({ staffId: ctx.staffId, kind: ctx.principal.kind, role: ctx.role.code, codes: ctx.channelPermissions }));
    expect(seen).toEqual({ staffId, kind: 'staff-web', role: 'ADMIN', codes: ALL });
    // Shared policy lock (read), then the live proof is the last statement before COMMIT.
    expect(fx.statements.at(-1)?.sql).toContain('FROM foundation.web_sessions ws');
  });

  it.each(ALL)('requires %s itself: no other code (publish/attest included) substitutes for it', async (code) => {
    const others = ALL.filter(other => other !== code);
    const fx = pool([...identity('ADMIN'), policy(adminRole, ['roles.read']), geoEmpty, channelRows(...others)]);
    let called = false;
    await expect(fx.service.withChannelAdmin(web, [code], () => { called = true; return Promise.resolve('no'); }))
      .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
    expect(called).toBe(false);
    await expect(fx.service.withChannelAdmin(web, [code], () => Promise.resolve('no'))).rejects.toBeInstanceOf(ChannelEvidenceForbidden);
  });

  it('refuses a manager, a fake ADMIN marker and a Telegram principal with 403 and no channels.* query', async () => {
    const manager = pool([...identity('MANAGER'), policy(managerRole, []), geoEmpty]);
    await expect(manager.service.withChannelAdmin(web, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
    const fake = pool([...identity('ADMIN'), policy({ id: 'role-custom', code: 'ADMIN', role_type: 'CUSTOM' }, []), geoEmpty]);
    await expect(fake.service.withChannelAdmin(web, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403 });
    const tg = pool([...telegramIdentity()]);
    await expect(tg.service.withChannelAdmin(telegram, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
    for (const fx of [manager, fake, tg]) { expect(fx.statements.some(({ sql }) => sql.includes(CHANNEL_QUERY))).toBe(false); }
  });

  it('maps a FORBIDDEN raised by the callback, keeps 401 for a stale session and rejects an empty/unknown set', async () => {
    const fx = pool([...identity('ADMIN'), policy(adminRole, []), geoEmpty, channelRows(...ALL)]);
    await expect(fx.service.withChannelAdmin(web, ['channels.settings.manage'], () => Promise.reject(new AuthorizationError('FORBIDDEN'))))
      .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
    const stale = pool([{ contains: 'FROM foundation.web_sessions WHERE token_hash=$1 AND channel IN', rows: [] }]);
    await expect(stale.service.withChannelAdmin(web, ['channels.settings.manage'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(fx.service.withChannelAdmin(web, [], () => Promise.resolve('no'))).rejects.toMatchObject({ status: 400 });
    await expect(fx.service.withChannelAdmin(web, ['channels.readiness.record' as ChannelAdminCapability], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 400 });
  });
});

const admin = { id: 'role-admin', type: 'SYSTEM', code: 'ADMIN' } as const;
const manager = { id: 'role-manager', type: 'SYSTEM', code: 'MANAGER' } as const;
const custom = { id: 'role-custom', type: 'CUSTOM', code: 'CUSTOM_1' } as const;
const channelCatalog = ALL.map(code => catalogEntry({ code, module: 'channels', description: code, protected: false }))
  .filter((entry): entry is PermissionDto => entry !== null);
const protectedCatalog = PROTECTED_CAPABILITIES.map(code => catalogEntry({ code, module: 'roles', description: code, protected: true }))
  .filter((entry): entry is PermissionDto => entry !== null);
const protectedGrants: RoleGrant[] = PROTECTED_CAPABILITIES.map(code => ({ code, scope: 'GLOBAL' }));
const channelGrants: RoleGrant[] = ALL.map(code => ({ code, scope: 'GLOBAL' }));
const actor = (channelPermissions?: readonly ChannelAdminCapability[]): AccessView => ({
  staffId, role: admin, permissions: [...PROTECTED_CAPABILITIES, 'roles.read'], ...(channelPermissions ? { channelPermissions } : {}),
});

describe('role-policy.ts: channels.* is SYSTEM ADMIN, GLOBAL only', () => {
  it('parses channels.* in the replacement body without 400 and widens the length bound', () => {
    const body = { permissions: [...protectedGrants, ...channelGrants, { code: 'staff.read', scope: 'GLOBAL' }] };
    expect(permissionReplacement(body).grants).toHaveLength(PROTECTED_CAPABILITIES.length + ALL.length + 1);
    const everything = [...PERMISSION_CODES.filter(code => code !== 'requests.preliminary.read'), ...ALL]
      .map(code => ({ code, scope: grantableScopes(code, admin)[0] ?? 'GLOBAL' }));
    expect(everything.length).toBeGreaterThan(PERMISSION_CODES.length);
    expect(() => permissionReplacement({ permissions: everything })).not.toThrow();
    expect(() => permissionReplacement({ permissions: [{ code: 'channels.options.publish', scope: 'CITY' }] })).toThrow();
    expect(() => permissionReplacement({ permissions: [{ code: 'channels.readiness.record', scope: 'GLOBAL' }] })).toThrow();
    expect(() => permissionReplacement({ permissions: [channelGrants[0], channelGrants[0]] })).toThrow();
  });

  it('catalogEntry accepts only the ordinary channels row; grantableScopes is GLOBAL only on SYSTEM ADMIN', () => {
    expect(channelCatalog).toHaveLength(10);
    expect(channelCatalog[0]).toEqual({ code: 'channels.connections.read', module: 'channels', description: 'channels.connections.read',
      protected: false, scope: 'GLOBAL', scopes: ['GLOBAL'] });
    expect(catalogEntry({ code: 'channels.options.publish', module: 'channels', description: '', protected: true })).toBeNull();
    expect(catalogEntry({ code: 'channels.options.publish', module: 'roles', description: '', protected: false })).toBeNull();
    for (const code of ALL) {
      expect(grantableScopes(code, admin)).toEqual(['GLOBAL']);
      expect(grantableScopes(code, manager)).toEqual([]);
      expect(grantableScopes(code, custom)).toEqual([]);
      expect(grantableScopes(code, { type: 'SYSTEM', code: 'TECHNICIAN' })).toEqual([]);
    }
  });

  it('refuses a MANAGER/CUSTOM target with 403 before any 400 scope/catalog check', () => {
    for (const target of [manager, custom]) {
      for (const grant of [{ code: 'channels.options.publish', scope: 'GLOBAL' }, { code: 'channels.options.publish', scope: 'CITY' }] as RoleGrant[]) {
        expect(() => { checkReplacement(actor(ALL), target, [], [], [grant]); }).toThrow(expect.objectContaining({ status: 403 }) as Error);
      }
    }
  });

  it('keeps all ten on SYSTEM ADMIN and forbids self-issuing a removed channels.* code by direct HTTP', () => {
    const desired = [...protectedGrants, ...channelGrants];
    const catalog = [...protectedCatalog, ...channelCatalog];
    expect(() => { checkReplacement(actor(ALL), admin, catalog, desired, desired); }).not.toThrow();
    // `channels.settings.manage` was removed from the ADMIN role, so the actor no longer holds it.
    const without = ALL.filter(code => code !== 'channels.settings.manage');
    const current = desired.filter(grant => grant.code !== 'channels.settings.manage');
    expect(() => { checkReplacement(actor(without), admin, catalog, current, desired); }).toThrow(expect.objectContaining({ status: 403 }) as Error);
    expect(() => { checkReplacement(actor(without), admin, catalog, current, current); }).not.toThrow();
    // No roles.permissions.manage → 403 even with the code held; a missing catalog row → 400.
    const noManage: AccessView = { ...actor(ALL), permissions: actor(ALL).permissions.filter(code => code !== 'roles.permissions.manage') };
    expect(() => { checkReplacement(noManage, admin, catalog, desired, desired); }).toThrow(expect.objectContaining({ status: 403 }) as Error);
    expect(() => { checkReplacement(actor(ALL), admin, protectedCatalog, desired, desired); }).toThrow(expect.objectContaining({ status: 400 }) as Error);
  });
});

/** A minimal `AuthorizationServiceApi` that hands the callback a scripted transaction. */
function scriptedAuth(view: AccessView, responses: Response[]) {
  const statements: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: (sql: string, params?: unknown[]) => {
      const response = responses.find(candidate => sql.includes(candidate.contains));
      if (!response) { throw new Error(`Unexpected query: ${sql}`); }
      statements.push(params ? { sql, params } : { sql });
      const rows = response.rows ?? [];
      return Promise.resolve({ rowCount: response.rowCount ?? rows.length, rows });
    },
  } as unknown as PoolClient;
  const principal = { kind: 'staff-web', staffId, role: 'ADMIN', authVersion: 0 } as const;
  const run = <T>(fn: (ctx: StaffWriteContext) => Promise<T>) => fn({ ...view, client, principal });
  const auth: AuthorizationServiceApi = {
    authorize: () => Promise.resolve(),
    inspectAccess: () => Promise.resolve(view),
    authorizeForRead: (_proof, _capability, _scope, fn) => run(fn),
    authorizeForWrite: (_proof, _capability, _scope, fn) => run(fn),
  };
  return { auth, statements };
}
const roleRecord = { id: 'role-admin', code: 'ADMIN', name: 'Администратор', description: '', type: 'SYSTEM', status: 'ACTIVE',
  version: 1, updatedAt: new Date(0), updatedBy: null };
const storedGrant = (code: string, extra: Partial<{ scope: string; module: string; protected: boolean; active: boolean }> = {}) =>
  ({ code, scope: 'GLOBAL', module: code.startsWith('channels.') ? 'channels' : 'roles', active: true,
    protected: (PROTECTED_CAPABILITIES as readonly string[]).includes(code), ...extra });

describe('RolesService: projected and replacePermissions on SYSTEM ADMIN', () => {
  it('projects the ten channels.* GLOBAL grants of ADMIN and hides drifted or foreign rows', async () => {
    const grants = [...ALL.map(code => storedGrant(code)), storedGrant('channels.readiness.record'),
      storedGrant('channels.options.publish', { protected: true })];
    const { auth } = scriptedAuth(actor(ALL), [{ contains: 'WITH visible AS', rows: [
      { ...roleRecord, assignedCount: null, activeAssignedCount: null, grants },
      { ...roleRecord, id: 'role-manager', code: 'MANAGER', assignedCount: null, activeAssignedCount: null,
        grants: [storedGrant('channels.options.publish')] },
    ] }]);
    const [adminDto, managerDto] = await new RolesService(auth).list(web);
    expect(adminDto?.permissions).toEqual(channelGrants);
    expect(managerDto?.permissions).toEqual([]);
  });

  it('saves the seeded set without 409/403 and refuses self-issuing a removed code', async () => {
    const catalogRows = [...PROTECTED_CAPABILITIES.map(code => ({ code, module: 'roles', description: code, protected: true })),
      ...ALL.map(code => ({ code, module: 'channels', description: code, protected: false }))];
    const enabled = [...protectedGrants, ...channelGrants];
    const responses = (current: readonly RoleGrant[]): Response[] => [
      { contains: 'FOR UPDATE', rows: [roleRecord] },
      { contains: 'SELECT code,module,description,protected FROM foundation.permissions', rows: catalogRows },
      { contains: 'SELECT permission_code AS code,scope_type AS scope FROM foundation.role_permissions', rows: [...current] },
      { contains: 'UPDATE foundation.role_permissions', rowCount: 1 },
      { contains: 'INSERT INTO foundation.role_permissions', rowCount: 1 },
      { contains: 'UPDATE foundation.roles SET version', rowCount: 1 },
      { contains: 'INSERT INTO foundation.audit_logs', rowCount: 1 },
    ];
    const view: AccessView = { ...actor(ALL), permissions: [...PROTECTED_CAPABILITIES] };
    const kept = scriptedAuth(view, responses(enabled));
    await expect(new RolesService(kept.auth).replacePermissions(web, 'role-admin', 1, enabled)).resolves.toEqual({ id: 'role-admin', version: 2 });
    expect(kept.statements.some(({ sql }) => sql.includes('INSERT INTO foundation.role_permissions'))).toBe(false);
    const audit = kept.statements.find(({ sql }) => sql.includes('audit_logs'));
    expect(JSON.stringify(audit?.params)).not.toMatch(/password|token|secret/i);
    const removed = enabled.filter(grant => grant.code !== 'channels.evidence.attest');
    const selfIssue = scriptedAuth({ ...view, channelPermissions: ALL.filter(code => code !== 'channels.evidence.attest') }, responses(removed));
    await expect(new RolesService(selfIssue.auth).replacePermissions(web, 'role-admin', 1, enabled)).rejects.toMatchObject({ status: 403 });
    expect(selfIssue.statements.some(({ sql }) => sql.includes('INSERT INTO foundation.role_permissions'))).toBe(false);
  });
});

describe('StaffService.assign (requireDelegable) for the ADMIN role', () => {
  const targetId = '00000000-0000-4000-8000-0000000000aa';
  const delegableRow = (code: string, extra: Record<string, unknown> = {}) => ({
    code, scope: 'GLOBAL', role_type: 'SYSTEM', role_code: 'ADMIN', active: true,
    protected: (PROTECTED_CAPABILITIES as readonly string[]).includes(code), module: code.startsWith('channels.') ? 'channels' : 'roles', ...extra,
  });
  const responses = (rows: unknown[]): Response[] => [
    { contains: 'FOR UPDATE OF s', rows: [{ id: targetId, role: 'MANAGER', role_id: 'role-manager', role_name: 'Менеджер', role_type: 'SYSTEM',
      channel_marker: 'MANAGER', employment_state: 'ACTIVE', display_name: null, auth_version: 0, profile_version: 0 }] },
    { contains: 'SELECT id,code,role_type AS type,status FROM foundation.roles', rows: [{ id: 'role-admin', code: 'ADMIN', type: 'SYSTEM', status: 'ACTIVE' }] },
    { contains: 'LEFT JOIN foundation.permissions p ON p.code=rp.permission_code', rows },
    { contains: 'staff_web_credentials', rowCount: 1 },
    { contains: 'WITH closed AS', rowCount: 1 },
    { contains: 'UPDATE foundation.staff SET role', rowCount: 1 },
    { contains: 'INSERT INTO foundation.audit_logs', rowCount: 1 },
  ];
  const rows = [...PROTECTED_CAPABILITIES.map(code => delegableRow(code)), ...ALL.map(code => delegableRow(code))];
  const view = (channelPermissions?: readonly ChannelAdminCapability[]): AccessView => ({
    staffId, role: admin, permissions: [...PROTECTED_CAPABILITIES], ...(channelPermissions ? { channelPermissions } : {}),
  });

  it('assigns ADMIN when the actor holds every channels.* code, and queries them explicitly', async () => {
    const { auth, statements } = scriptedAuth(view(ALL), responses(rows));
    await expect(new StaffService(auth).assign(web, targetId, 0, 'role-admin')).resolves.toEqual({ id: targetId, version: 1 });
    const delegable = statements.find(({ sql }) => sql.includes('LEFT JOIN foundation.permissions p'));
    expect(delegable?.params?.[1]).toEqual(expect.arrayContaining(ALL));
  });

  it.each([
    ['actor without channelPermissions', view(), rows],
    ['actor missing one code', view(ALL.filter(code => code !== 'channels.readiness.run')), rows],
    ['inactive catalog row', view(ALL), rows.map(row => row.code === 'channels.options.read' ? { ...row, active: false } : row)],
    ['protected row', view(ALL), rows.map(row => row.code === 'channels.options.read' ? { ...row, protected: true } : row)],
    ['foreign module', view(ALL), rows.map(row => row.code === 'channels.options.read' ? { ...row, module: 'roles' } : row)],
    ['CITY scope', view(ALL), rows.map(row => row.code === 'channels.options.read' ? { ...row, scope: 'CITY' } : row)],
    ['non-ADMIN role row', view(ALL), rows.map(row => row.code === 'channels.options.read' ? { ...row, role_code: 'MANAGER' } : row)],
  ] as const)('refuses with 403 on %s', async (_name, actorView, delegableRows) => {
    const { auth, statements } = scriptedAuth(actorView, responses([...delegableRows]));
    await expect(new StaffService(auth).assign(web, targetId, 0, 'role-admin')).rejects.toMatchObject({ status: 403 });
    expect(statements.some(({ sql }) => sql.includes('WITH closed AS'))).toBe(false);
  });
});

/**
 * Real isolated PostgreSQL with migration 042 (`20261206000300_p07_channel_admin_acl`).
 */
p07DatabaseIntegration('P07-06a channels.* on isolated PostgreSQL (042)', () => {
  let fixture: P07Fixture;
  let adminRoleId: string;
  let managerRoleId: string;
  let adminProof: SessionProof;

  async function openSession(id: string): Promise<SessionProof> {
    const secret = randomBytes(32).toString('base64url');
    await fixture.migrator.query(`INSERT INTO foundation.web_sessions
      (id,staff_id,token_hash,auth_version,idle_expires_at,absolute_expires_at,channel)
      SELECT $1,$2,$3,s.auth_version,now()+interval '10 minutes',now()+interval '12 hours','CRM'
      FROM foundation.staff s WHERE s.id=$2`, [randomUUID(), id, createHash('sha256').update(secret).digest('hex')]);
    return { token: secret, kind: 'staff-web' };
  }
  async function createManager(): Promise<string> {
    const id = randomUUID();
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("INSERT INTO foundation.staff (id,role,employment_state,auth_version) VALUES ($1,'MANAGER','ACTIVE',0)", [id]);
      await client.query('INSERT INTO foundation.staff_web_credentials (staff_id,login,password_hash) VALUES ($1,$2,$3)',
        [id, `p07-06-${id}`, await hashPassword('Synthetic-P07-06-Password-1')]);
      await client.query('INSERT INTO foundation.staff_role_assignments (id,staff_id,role_id) VALUES ($1,$2,$3)', [randomUUID(), id, managerRoleId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    return id;
  }
  const migratorState = async (sql: string, params: unknown[]): Promise<string> => {
    try { await fixture.migrator.query(sql, params); return 'ALLOWED'; } catch (error) { return (error as { code?: string }).code ?? 'UNKNOWN'; }
  };
  const auth = (): AuthorizationService => new AuthorizationService(fixture.runtime);

  beforeAll(async () => {
    fixture = await startP07Database();
    const roles = (await fixture.migrator.query<{ id: string; code: string }>(
      "SELECT id,code FROM foundation.roles WHERE role_type='SYSTEM' AND code IN ('ADMIN','MANAGER')")).rows;
    adminRoleId = roles.find(role => role.code === 'ADMIN')?.id ?? '';
    managerRoleId = roles.find(role => role.code === 'MANAGER')?.id ?? '';
    if (!adminRoleId || !managerRoleId) { throw new Error('Missing seeded system roles'); }
    adminProof = await openSession(fixture.staffId);
  }, 240_000);
  afterAll(async () => { await fixture.close(); }, 60_000);

  it('seeds exactly the ten ordinary codes, only on SYSTEM ADMIN at GLOBAL, and no service code', async () => {
    const catalog = (await fixture.migrator.query<{ code: string; module: string; protected: boolean; active: boolean }>(
      "SELECT code,module,protected,active FROM foundation.permissions WHERE code LIKE 'channels.%' ORDER BY code")).rows;
    expect(catalog.map(row => row.code)).toEqual([...ALL].sort());
    expect(catalog.every(row => row.module === 'channels' && !row.protected && row.active)).toBe(true);
    const grants = (await fixture.migrator.query<{ role_id: string; scope_type: string; enabled: boolean }>(
      "SELECT role_id,scope_type,enabled FROM foundation.role_permissions WHERE permission_code LIKE 'channels.%'")).rows;
    expect(grants).toHaveLength(10);
    expect(grants.every(row => row.role_id === adminRoleId && row.scope_type === 'GLOBAL' && row.enabled)).toBe(true);
  });

  it('refuses channels.* on MANAGER and CUSTOM roles with the 042 guard (23514)', async () => {
    const customId = randomUUID();
    await fixture.migrator.query('INSERT INTO foundation.roles (id,code,name) VALUES ($1,$2,$3)',
      [customId, `CUSTOM_P0706_${customId.slice(0, 8).toUpperCase()}`, 'P07-06 custom']);
    for (const roleId of [managerRoleId, customId]) {
      expect(await migratorState('INSERT INTO foundation.role_permissions (role_id,permission_code,scope_type) VALUES ($1,$2,$3)',
        [roleId, 'channels.options.publish', 'GLOBAL'])).toBe('23514');
    }
    // Even SYSTEM ADMIN may hold them only at GLOBAL.
    expect(await migratorState('UPDATE foundation.role_permissions SET scope_type=$3 WHERE role_id=$1 AND permission_code=$2',
      [adminRoleId, 'channels.options.publish', 'CITY'])).toBe('23514');
  });

  it('inspectAccess and withChannelAdmin see the ten codes; each is required independently', async () => {
    const view = await auth().inspectAccess(adminProof);
    expect([...(view.channelPermissions ?? [])].sort()).toEqual([...ALL].sort());
    await expect(auth().withChannelAdmin(adminProof, ALL, ctx => Promise.resolve(ctx.channelPermissions.length))).resolves.toBe(10);
    await fixture.migrator.query('UPDATE foundation.role_permissions SET enabled=false WHERE role_id=$1 AND permission_code=$2',
      [adminRoleId, 'channels.evidence.attest']);
    try {
      await expect(auth().withChannelAdmin(adminProof, ['channels.options.publish'], () => Promise.resolve('ok'))).resolves.toBe('ok');
      await expect(auth().withChannelAdmin(adminProof, ['channels.evidence.attest'], () => Promise.resolve('no')))
        .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
    } finally {
      await fixture.migrator.query('UPDATE foundation.role_permissions SET enabled=true WHERE role_id=$1 AND permission_code=$2',
        [adminRoleId, 'channels.evidence.attest']);
    }
    const managerProof = await openSession(await createManager());
    await expect(auth().withChannelAdmin(managerProof, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403, code: CHANNEL_EVIDENCE_FORBIDDEN });
  });

  it('RolesService keeps the ten grants on SYSTEM ADMIN without 409/403', async () => {
    const roles = new RolesService(auth());
    const before = await roles.get(adminProof, adminRoleId);
    expect(before.permissions.filter(grant => isChannelAdminCapability(grant.code))).toHaveLength(10);
    const saved = await roles.replacePermissions(adminProof, adminRoleId, before.version, before.permissions);
    expect(saved.version).toBe(before.version + 1);
    const after = await roles.get(adminProof, adminRoleId);
    expect(after.permissions.filter(grant => isChannelAdminCapability(grant.code)).map(grant => `${grant.code}:${grant.scope}`).sort())
      .toEqual(channelGrants.map(grant => `${grant.code}:${grant.scope}`).sort());
  });

  it('StaffService.assign gives ADMIN with channels.* held and refuses on catalog drift (403)', async () => {
    const staff = new StaffService(auth());
    const drifted = await createManager();
    await fixture.migrator.query("UPDATE foundation.permissions SET active=false WHERE code='channels.settings.manage'");
    try {
      await expect(staff.assign(adminProof, drifted, 0, adminRoleId)).rejects.toMatchObject({ status: 403 });
    } finally {
      await fixture.migrator.query("UPDATE foundation.permissions SET active=true WHERE code='channels.settings.manage'");
    }
    await expect(staff.assign(adminProof, drifted, 0, adminRoleId)).resolves.toMatchObject({ id: drifted });
    const assigned = (await fixture.migrator.query<{ code: string }>(`SELECT r.code FROM foundation.staff_role_assignments a
      JOIN foundation.roles r ON r.id=a.role_id WHERE a.staff_id=$1 AND a.revoked_at IS NULL`, [drifted])).rows;
    expect(assigned).toEqual([{ code: 'ADMIN' }]);
    const audit = (await fixture.migrator.query<{ details: unknown }>(
      "SELECT details FROM foundation.audit_logs WHERE operation='STAFF_ROLE_ASSIGNED' AND details->>'target'=$1", [drifted])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toMatch(/password|token_hash|secret/i);
  });
});
