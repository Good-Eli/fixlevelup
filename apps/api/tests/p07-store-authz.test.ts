/**
 * P07-STORE · the RBAC of the CRM cloud witness surface
 * (docs/P07-STORE-CONTRACT.md §4.3, D89/D109, §7.4).
 *
 * Two layers, both proven here: the pure role-policy vocabulary (which target may store a
 * `cloud.witness.*` grant, and what the editor is allowed to delegate) and the real isolated
 * PostgreSQL behaviour of `withCloudWitness`, the admin-only grant trigger and the
 * idempotent register/probe/switch commands.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { PoolClient } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CLOUD_WITNESS_CAPABILITIES, CLOUD_WITNESS_MODULE, isCloudWitnessCapability,
} from '../src/authz/capability.js';
import { catalogEntry, checkReplacement, grantableScopes } from '../src/roles/role-policy.js';
import { PROTECTED_CAPABILITIES } from '../src/authz/capability.js';
import {
  AuthorizationError, AuthorizationService, CloudWitnessForbidden, effectiveCloudWitnessGrants,
} from '../src/authz/authorization.service.js';
import type {
  AccessView, AuthorizationServiceApi, SessionProof, StaffWriteContext,
} from '../src/authz/authorization.service.js';
import { authFailure } from '../src/authz/rbac-http.js';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { CloudWitnessModule } from '../src/infrastructure/cloud-witness/cloud-witness.module.js';
import { CloudWitnessExceptionFilter } from '../src/infrastructure/cloud-witness/http.js';
import type { CloudWitnessAdminService } from '../src/infrastructure/cloud-witness/admin-service.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { RolesService } from '../src/roles/roles.service.js';
import { StaffService } from '../src/staff/staff.service.js';
import { hashPassword } from '../src/staff/password.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

/** The CRM origin the mounted controller's `expectExactOrigin` pins. */
const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);

// ---------------------------------------------------------------------------
// The pure role-policy layer
// ---------------------------------------------------------------------------

describe('cloud.witness.* role-policy vocabulary', () => {
  const admin = { type: 'SYSTEM' as const, code: 'ADMIN' };
  const manager = { type: 'SYSTEM' as const, code: 'MANAGER' };
  const custom = { type: 'CUSTOM' as const, code: 'SALES' };
  /** The exact catalog row migration 043 seeds for one code. */
  const catalogRow = (code: 'cloud.witness.read' | 'cloud.witness.manage') =>
    ({ code, description: 'd', module: 'cloud_witness', protected: false, scope: 'GLOBAL' as const,
      scopes: ['GLOBAL' as const] });
  /**
   * The SYSTEM ADMIN target must keep every protected capability, and the catalog must carry
   * those rows too, so the ONLY difference between a passing and a failing case is the
   * `cloud.witness.*` grant under test.
   */
  const protectedGrants = PROTECTED_CAPABILITIES.map((code) => ({ code, scope: 'GLOBAL' as const }));
  const protectedCatalog = PROTECTED_CAPABILITIES.map((code) => ({ code, description: 'protected',
    module: 'staff', protected: true, scope: 'GLOBAL' as const, scopes: ['GLOBAL' as const] }));
  const witnessCatalog = (code: 'cloud.witness.read' | 'cloud.witness.manage') =>
    [...protectedCatalog, catalogRow(code)];
  /** The exact actor shape: it holds the protected codes and both witness codes. */
  const witnessActor: AccessView = { staffId: 's1', role: { id: 'r1', ...admin },
    permissions: ['roles.read', 'roles.permissions.manage', ...PROTECTED_CAPABILITIES],
    cloudWitnessPermissions: [...CLOUD_WITNESS_CAPABILITIES] };

  it('knows exactly two codes in the cloud_witness module', () => {
    expect([...CLOUD_WITNESS_CAPABILITIES]).toEqual(['cloud.witness.read', 'cloud.witness.manage']);
    expect(isCloudWitnessCapability('cloud.witness.read')).toBe(true);
    expect(isCloudWitnessCapability('cloud.witness.manage')).toBe(true);
    expect(isCloudWitnessCapability('cloud.witness.write')).toBe(false);
    expect(isCloudWitnessCapability('channels.options.read')).toBe(false);
    expect(CLOUD_WITNESS_MODULE).toBe('cloud_witness');
  });

  it('grants GLOBAL on SYSTEM ADMIN only', () => {
    for (const code of CLOUD_WITNESS_CAPABILITIES) {
      expect(grantableScopes(code, admin)).toEqual(['GLOBAL']);
      expect(grantableScopes(code, manager)).toEqual([]);
      expect(grantableScopes(code, custom)).toEqual([]);
    }
  });

  it('accepts only an ordinary GLOBAL row of the exact cloud_witness module', () => {
    expect(catalogEntry({ code: 'cloud.witness.read', description: 'd', module: 'cloud_witness',
      protected: false })).toEqual({ code: 'cloud.witness.read', description: 'd', module: 'cloud_witness',
      protected: false, scope: 'GLOBAL', scopes: ['GLOBAL'] });
    // Protected, foreign module and a drifted scope list are all invisible.
    expect(catalogEntry({ code: 'cloud.witness.read', description: 'd', module: 'cloud_witness',
      protected: true })).toBeNull();
    expect(catalogEntry({ code: 'cloud.witness.read', description: 'd', module: 'channels',
      protected: false })).toBeNull();
    expect(catalogEntry({ code: 'cloud.witness.read', description: 'd', module: 'staff',
      protected: false })).toBeNull();
  });

  it('never lets the role editor store a cloud.witness.* grant on a non-ADMIN role', () => {
    const actor = witnessActor;
    const grants = [{ code: 'cloud.witness.read' as const, scope: 'GLOBAL' as const }];
    // The target role is the SYSTEM ADMIN: allowed, because the actor holds the exact code.
    expect(() => { checkReplacement(actor, { id: 'r1', ...admin }, witnessCatalog('cloud.witness.read'),
      protectedGrants, [...protectedGrants, ...grants]); }).not.toThrow();
    // A manager or a custom role may never store it.
    expect(() => { checkReplacement(actor, { id: 'r2', ...manager }, witnessCatalog('cloud.witness.read'),
      [], grants); }).toThrow();
    expect(() => { checkReplacement(actor, { id: 'r3', ...custom }, witnessCatalog('cloud.witness.read'),
      [], grants); }).toThrow();
  });

  it('refuses to delegate a code the actor does not itself hold', () => {
    const actor: AccessView = { ...witnessActor, cloudWitnessPermissions: ['cloud.witness.read'] };
    // `read` is held → delegable. `manage` is not → refused.
    expect(() => { checkReplacement(actor, { id: 'r1', ...admin }, witnessCatalog('cloud.witness.read'),
      protectedGrants, [...protectedGrants, { code: 'cloud.witness.read', scope: 'GLOBAL' }]); }).not.toThrow();
    expect(() => { checkReplacement(actor, { id: 'r1', ...admin }, witnessCatalog('cloud.witness.manage'),
      protectedGrants, [...protectedGrants, { code: 'cloud.witness.manage', scope: 'GLOBAL' }]); }).toThrow();
  });

  it('refuses a SELF or CITY scope for a cloud.witness.* grant', () => {
    const actor = witnessActor;
    for (const scope of ['SELF', 'CITY'] as const) {
      expect(() => { checkReplacement(actor, { id: 'r1', ...admin }, witnessCatalog('cloud.witness.read'),
        protectedGrants, [...protectedGrants, { code: 'cloud.witness.read', scope }]); }).toThrow();
    }
  });

  it('treats an absent cloudWitnessPermissions list as no grant at all', () => {
    // "Absent" is modelled by building the view without the member at all, which is what an
    // S0–S3 database or a pre-043 schema produces.
    const actor: AccessView = { staffId: 's1', role: { id: 'r1', ...admin },
      permissions: ['roles.read', 'roles.permissions.manage', ...PROTECTED_CAPABILITIES] };
    expect(() => { checkReplacement(actor, { id: 'r1', ...admin }, witnessCatalog('cloud.witness.read'),
      protectedGrants, [...protectedGrants, { code: 'cloud.witness.read', scope: 'GLOBAL' }]); }).toThrow();
  });
});

// ---------------------------------------------------------------------------
// The real isolated database layer
// ---------------------------------------------------------------------------

/**
 * Runs the surface's own isolated exception filter over one exception and reports the
 * status and closed wire code it produces. That filter is the ONLY thing that decides the
 * HTTP answer of `/api/v1/admin/cloud-witness/*`, so a 401 here is the real wire result
 * rather than a constructed exception inspected in a test.
 */
function wireStatus(filter: CloudWitnessExceptionFilter, exception: unknown): { status: number; code: string } {
  let status = 0;
  let body = '';
  const response = {
    headersSent: false,
    destroyed: false,
    get statusCode(): number { return status; },
    set statusCode(value: number) { status = value; },
    setHeader: (): void => undefined,
    end: (payload: string): void => { body = payload; },
  };
  const host = { switchToHttp: () => ({ getResponse: () => response }) } as unknown as ArgumentsHost;
  filter.catch(exception, host);
  const parsed = JSON.parse(body) as { status: number; code: string };
  return { status: parsed.status, code: parsed.code };
}

p07DatabaseIntegration('P07-STORE cloud witness authorization on PostgreSQL', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); }, 60_000);
  afterAll(async () => { await fixture.close(); });

  async function asRuntime<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await fixture.runtime.connect();
    try { return await run(client); } finally { client.release(); }
  }

  async function adminRoleId(client: PoolClient): Promise<string> {
    const { rows: [row] } = await client.query<{ id: string }>(
      `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'ADMIN'`);
    if (row === undefined) { throw new Error('Missing SYSTEM ADMIN role'); }
    return row.id;
  }

  /**
   * One real CRM session for `staffId`.
   *
   * The three instants are explicit SQL intervals relative to `clock_timestamp()` so a
   * test can construct a session that the DB's own `web_sessions_expiry_check`
   * (`created_at < idle_expires_at <= absolute_expires_at`) accepts while it is already
   * expired: e.g. created `-3 hours`, idle `-2 hours`, absolute `-1 hour`.
   */
  async function openWebSession(staffId: string,
    expiry: { readonly created: string; readonly idle: string; readonly absolute: string }): Promise<SessionProof> {
    const token = randomBytes(32).toString('base64url');
    await fixture.migrator.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, created_at, idle_expires_at, absolute_expires_at, channel)
      SELECT $1, $2, $3, s.auth_version,
        clock_timestamp() + $4::interval, clock_timestamp() + $5::interval,
        clock_timestamp() + $6::interval, 'CRM'
      FROM foundation.staff s WHERE s.id = $2`,
    [randomUUID(), staffId, createHash('sha256').update(token).digest('hex'),
      expiry.created, expiry.idle, expiry.absolute]);
    return { kind: 'staff-web', token };
  }

  /** One assignable MANAGER: the delegation target of `StaffService.assign`. */
  async function createManagerStaff(): Promise<string> {
    const id = randomUUID();
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "INSERT INTO foundation.staff (id, role, employment_state, auth_version) VALUES ($1,'MANAGER','ACTIVE',0)", [id]);
      await client.query('INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1,$2,$3)',
        [id, `p07-store-${id}`, await hashPassword('Synthetic-P07-Store-1')]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, r.id, $3 FROM foundation.roles r WHERE r.role_type = 'SYSTEM' AND r.code = 'MANAGER'`,
      [randomUUID(), id, fixture.staffId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    return id;
  }

  /** One real TECHNICIAN Telegram identity and its link: a non-CRM principal. */
  async function createTelegramTechnician(): Promise<{ staffId: string; linkId: string }> {
    const id = randomUUID();
    const linkId = randomUUID();
    const client = await fixture.migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "INSERT INTO foundation.staff (id, role, employment_state, auth_version) VALUES ($1,'TECHNICIAN','ACTIVE',0)", [id]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, r.id, $3 FROM foundation.roles r WHERE r.role_type = 'SYSTEM' AND r.code = 'TECHNICIAN'`,
      [randomUUID(), id, fixture.staffId]);
      await client.query('INSERT INTO foundation.staff_telegram_links (id, staff_id, telegram_user_id) VALUES ($1,$2,$3)',
        [linkId, id, BigInt(`0x${randomBytes(5).toString('hex')}`) + 1n]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    return { staffId: id, linkId };
  }

  /** The STAFF_TELEGRAM session of a linked technician (the 007 channel-pair CHECK applies). */
  async function openTelegramSession(staffId: string, linkId: string): Promise<SessionProof> {
    const token = randomBytes(32).toString('base64url');
    await fixture.migrator.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, channel, telegram_link_id, initdata_digest, initdata_exchanged_at,
         created_at, idle_expires_at, absolute_expires_at)
      SELECT $1, $2, $3, s.auth_version, 'STAFF_TELEGRAM', $4, $5,
        statement_timestamp(), statement_timestamp(),
        statement_timestamp() + interval '1 hour', statement_timestamp() + interval '2 hours'
      FROM foundation.staff s WHERE s.id = $2`,
    [randomUUID(), staffId, createHash('sha256').update(token).digest('hex'), linkId,
      createHash('sha256').update(randomBytes(16)).digest('hex')]);
    return { kind: 'staff-telegram', token };
  }

  it('loads the two codes for the SYSTEM ADMIN and none for any other role', async () => {
    await asRuntime(async (client) => {
      const roleId = await adminRoleId(client);
      const grants = await effectiveCloudWitnessGrants(client,
        { kind: 'staff-web', staffId: fixture.staffId, role: 'ADMIN', authVersion: 0, sessionId: 'x',
          tokenHash: 'y', channel: 'WEB', linkId: null } as never,
        { id: roleId, code: 'ADMIN', type: 'SYSTEM' });
      expect([...grants]).toEqual(['cloud.witness.manage', 'cloud.witness.read']);
      // A non-admin role is answered without even querying the table.
      expect(await effectiveCloudWitnessGrants(client,
        { kind: 'staff-web', staffId: fixture.staffId, role: 'MANAGER', authVersion: 0, sessionId: 'x',
          tokenHash: 'y', channel: 'WEB', linkId: null } as never,
        { id: roleId, code: 'MANAGER', type: 'SYSTEM' })).toEqual([]);
    });
  });

  it('returns no grant when the enabled flag is off, and no grant for a Telegram principal', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const roleId = await adminRoleId(operator);
      await operator.query(
        `UPDATE foundation.role_permissions SET enabled = false
          WHERE role_id = $1 AND permission_code = 'cloud.witness.read'`, [roleId]);
      try {
        await asRuntime(async (client) => {
          const grants = await effectiveCloudWitnessGrants(client,
            { kind: 'staff-web', staffId: fixture.staffId, role: 'ADMIN', authVersion: 0, sessionId: 'x',
              tokenHash: 'y', channel: 'WEB', linkId: null } as never,
            { id: roleId, code: 'ADMIN', type: 'SYSTEM' });
          expect([...grants]).toEqual(['cloud.witness.manage']);
          // A Telegram principal never receives a cloud witness grant.
          expect(await effectiveCloudWitnessGrants(client,
            { kind: 'staff-telegram', staffId: fixture.staffId, role: 'ADMIN', authVersion: 0 } as never,
            { id: roleId, code: 'ADMIN', type: 'SYSTEM' })).toEqual([]);
        });
      } finally {
        await operator.query(
          `UPDATE foundation.role_permissions SET enabled = true
            WHERE role_id = $1 AND permission_code = 'cloud.witness.read'`, [roleId]);
      }
    } finally { operator.release(); }
  });

  it('refuses the runtime when the actor is not the exact SYSTEM ADMIN', async () => {
    await asRuntime(async (client) => {
      const roleId = await adminRoleId(client);
      // A MANAGER role object is a 403 even though the staff row is an administrator: the
      // live role, not the stored code, decides.
      expect(await effectiveCloudWitnessGrants(client,
        { kind: 'staff-web', staffId: fixture.staffId, role: 'ADMIN', authVersion: 0, sessionId: 'x',
          tokenHash: 'y', channel: 'WEB', linkId: null } as never,
        { id: roleId, code: 'MANAGER', type: 'SYSTEM' })).toEqual([]);
    });
  });

  it('refuses a direct insert of a cloud.witness.* grant for a non-ADMIN role at the DB level', async () => {
    const operator = await fixture.migrator.connect();
    try {
      const { rows: [manager] } = await operator.query<{ id: string }>(
        `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'MANAGER'`);
      if (manager === undefined) { throw new Error('Missing MANAGER role'); }
      await expect(operator.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         VALUES ($1, 'cloud.witness.read', 'GLOBAL', true)`, [manager.id]))
        .rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('exposes CloudWitnessForbidden as a 403 with the wire code, and keeps 401 for a stale session', () => {
    const forbidden = new CloudWitnessForbidden();
    expect(forbidden.getStatus()).toBe(403);
    expect(forbidden.code).toBe('CLOUD_WITNESS_FORBIDDEN');
  });

  it('keeps the register -> probe -> switch journal idempotent and replay-safe', async () => {
    // The journal table is append-only and the outcome is the ONLY thing a replay returns,
    // so two rows with one key are impossible.
    const operator = await fixture.migrator.connect();
    try {
      const idempotencyKey = randomUUID();
      const outcome = { applied: true, replayed: false, entityId: randomUUID(),
        profileCode: 'YANDEX_CLOUD', revision: 2 };
      await operator.query(
        `INSERT INTO foundation.cloud_witness_command_results
           (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
         VALUES ($1, 'REGISTER_CLOUD_WITNESS_PROFILE', $2, 'YANDEX_CLOUD', $3, $4::jsonb)`,
        [fixture.staffId, idempotencyKey, 'a'.repeat(64), JSON.stringify(outcome)]);
      await expect(operator.query(
        `INSERT INTO foundation.cloud_witness_command_results
           (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
         VALUES ($1, 'REGISTER_CLOUD_WITNESS_PROFILE', $2, 'YANDEX_CLOUD', $3, $4::jsonb)`,
        [fixture.staffId, idempotencyKey, 'a'.repeat(64), JSON.stringify(outcome)]))
        .rejects.toMatchObject({ code: '23505' });
      const { rows } = await operator.query<{ outcome: typeof outcome }>(
        `SELECT outcome FROM foundation.cloud_witness_command_results
          WHERE actor_staff_id = $1 AND idempotency_key = $2`, [fixture.staffId, idempotencyKey]);
      expect(rows[0]?.outcome).toEqual(outcome);
    } finally { operator.release(); }
  });

  it.each([
    ['an expired idle timeout', { created: '-2 hours', idle: '-1 hour', absolute: '+12 hours' }],
    ['an expired absolute timeout', { created: '-3 hours', idle: '-2 hours', absolute: '-1 hour' }],
  ] as const)('rejects a session with %s with 401, never a constructed 403', async (_name, expiry) => {
    const auth = new AuthorizationService(fixture.runtime);
    // The same principal with a LIVE session is admitted, so the expiry is the only difference.
    const live = await openWebSession(fixture.staffId,
      { created: '-1 minute', idle: '+10 minutes', absolute: '+12 hours' });
    await expect(auth.withCloudWitness(live, ['cloud.witness.read'], () => Promise.resolve('admitted')))
      .resolves.toBe('admitted');
    const expired = await openWebSession(fixture.staffId, expiry);
    const failure = await auth.withCloudWitness(expired, ['cloud.witness.read'], () => Promise.resolve('no'))
      .then(() => undefined, (error: unknown) => error);
    // A stale/expired SESSION is a 401: it must not be dressed up as an authorization 403.
    expect(failure).toBeInstanceOf(AuthorizationError);
    expect(failure).not.toBeInstanceOf(CloudWitnessForbidden);
    const mapped = (() => { try { authFailure(failure); return undefined; } catch (error) { return error; } })();
    expect(mapped).toBeInstanceOf(UnauthorizedException);
    expect((mapped as UnauthorizedException).getStatus()).toBe(401);
    // ... and the surface's own isolated filter turns it into a 401 problem document.
    const wire = wireStatus(new CloudWitnessExceptionFilter(), failure);
    expect(wire).toEqual({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('refuses a non-CRM (Telegram) session with 403', async () => {
    const technician = await createTelegramTechnician();
    const proof = await openTelegramSession(technician.staffId, technician.linkId);
    const auth = new AuthorizationService(fixture.runtime);
    const failure = await auth.withCloudWitness(proof, ['cloud.witness.read'], () => Promise.resolve('no'))
      .then(() => undefined, (error: unknown) => error);
    await expect(auth.withCloudWitness(proof, ['cloud.witness.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403, code: 'CLOUD_WITNESS_FORBIDDEN' });
    // A live but NON-CRM principal is an authorization 403 on the wire, not a 401.
    expect(wireStatus(new CloudWitnessExceptionFilter(), failure))
      .toEqual({ status: 403, code: 'CLOUD_WITNESS_FORBIDDEN' });
  });

  it('refuses StaffService.assign when a cloud.witness.* catalogue row is inactive or drifted', async () => {
    const auth = new AuthorizationService(fixture.runtime);
    const staff = new StaffService(auth);
    const adminProof = await openWebSession(fixture.staffId, { created: '-1 minute', idle: '+10 minutes', absolute: '+12 hours' });
    const { rows: [admin] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'ADMIN'`);
    if (admin === undefined) { throw new Error('Missing SYSTEM ADMIN role'); }
    // The baseline proves the ADMIN role itself is delegable with the seeded cloud.witness.*
    // grants in place: only the drift below may turn the next call into a 403.
    const baseline = await createManagerStaff();
    await expect(staff.assign(adminProof, baseline, 0, admin.id)).resolves.toMatchObject({ id: baseline });
    // An INACTIVE catalogue row must not be delegable even though the grant row still exists.
    const inactiveTarget = await createManagerStaff();
    await fixture.migrator.query("UPDATE foundation.permissions SET active = false WHERE code = 'cloud.witness.read'");
    try {
      await expect(staff.assign(adminProof, inactiveTarget, 0, admin.id)).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      await fixture.migrator.query("UPDATE foundation.permissions SET active = true WHERE code = 'cloud.witness.read'");
    }
    // A drifted `module` is refused the same way.
    const driftedTarget = await createManagerStaff();
    await fixture.migrator.query("UPDATE foundation.permissions SET module = 'staff' WHERE code = 'cloud.witness.manage'");
    try {
      await expect(staff.assign(adminProof, driftedTarget, 0, admin.id)).rejects.toBeInstanceOf(ForbiddenException);
    } finally {
      await fixture.migrator.query("UPDATE foundation.permissions SET module = 'cloud_witness' WHERE code = 'cloud.witness.manage'");
    }
  });

  it('refuses the role editor a cloud.witness.* grant on a non-ADMIN role', async () => {
    const auth = new AuthorizationService(fixture.runtime);
    const roles = new RolesService(auth);
    const adminProof = await openWebSession(fixture.staffId, { created: '-1 minute', idle: '+10 minutes', absolute: '+12 hours' });
    const { rows: [manager] } = await fixture.migrator.query<{ id: string; version: number }>(
      `SELECT id, version FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'MANAGER'`);
    if (manager === undefined) { throw new Error('Missing MANAGER role'); }
    const current = await roles.get(adminProof, manager.id);
    const desired = [...current.permissions, { code: 'cloud.witness.read' as const, scope: 'GLOBAL' as const }];
    await expect(roles.replacePermissions(adminProof, manager.id, current.version, desired))
      .rejects.toBeInstanceOf(ForbiddenException);
    // The refused write left no cloud.witness.* grant behind on the non-ADMIN role.
    const { rows: stored } = await fixture.migrator.query<{ permission_code: string }>(
      `SELECT permission_code FROM foundation.role_permissions
        WHERE role_id = $1 AND permission_code LIKE 'cloud.witness.%'`, [manager.id]);
    expect(stored).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // The WIRE answer of the four CRM routes (§4.3): 403 CLOUD_WITNESS_FORBIDDEN for
  // every principal that is not the SYSTEM ADMIN, and the strict separation of
  // `cloud.witness.read` from `cloud.witness.manage`.
  // -------------------------------------------------------------------------

  /** A CRM cookie/CSRF pair for one real web session of `staffId`. */
  async function crmSession(staffId: string): Promise<{ cookie: string; csrf: string }> {
    const proof = await openWebSession(staffId, { created: '-1 minute', idle: '+10 minutes', absolute: '+12 hours' });
    return { cookie: `${SESSION_COOKIE_NAME}=${proof.token}`, csrf: staffSessionCsrf(proof.token, CSRF_SECRET) };
  }

  /**
   * Mounts the four real routes exactly as composition T does.
   *
   * The admin service is a probe double HERE on purpose: this suite answers "WHO may reach
   * the route", and the real service (DTO, ETag, journal) is proven end-to-end by
   * `p07-store-profiles-db.test.ts`. A `403` never reaches the service at all, and the
   * admitted calls assert only the closed envelope the controller itself produces.
   */
  async function mountRoutes(): Promise<{ server: Server; close: () => Promise<void> }> {
    const adminService = {
      settings: () => Promise.resolve({ activeGeneration: 1, activeProfileRevisionId: 'x',
        activeProfileCode: 'YANDEX_CLOUD', rowVersion: 1, generations: [], profiles: [] }),
      register: () => Promise.resolve({ applied: true, replayed: false, entityId: randomUUID(),
        profileCode: 'YANDEX_CLOUD', revision: 2 }),
      // The controller takes the off-DB manifest lock BEFORE the authorization transaction
      // (§4.3 step 2), so the double has to serialize the same way and expose the S3-only
      // reconciliation the route runs outside the transaction. None of these is the subject
      // of this suite; the refusal must come from `withCloudWitness`, and these no-ops keep
      // the route reachable so the 403 can be observed on the wire.
      manifestLock: <T>(fn: () => Promise<T>): Promise<T> => fn(),
      reconcilePending: () => Promise.resolve(),
      resolveFailedSwitch: () => Promise.resolve(),
      finishSwitch: () => Promise.resolve({ applied: true, replayed: false, activeGeneration: 2,
        activeProfileRevisionId: 'x', rowVersion: 2 }),
    } as unknown as CloudWitnessAdminService;
    const moduleRef = await Test.createTestingModule({
      imports: [CloudWitnessModule.register({
        authorizationService: new AuthorizationService(fixture.runtime),
        webAuthConfig: { origin: ORIGIN, csrfSecret: CSRF_SECRET },
        adminService,
        stateReader: { generationInDb: () => Promise.resolve(undefined),
          contourPrefixesEmpty: () => Promise.resolve(true) },
      })],
    }).compile();
    const app = moduleRef.createNestApplication();
    app.use(boundedJson);
    await app.init();
    return { server: app.getHttpServer() as Server, close: () => app.close() };
  }

  const registerBody = {
    profileCode: 'YANDEX_CLOUD', endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1',
    bucket: 'fixlevelup-witness', keyPrefix: 'witness', secretRef: 'env:cw_yc_main',
    configurationDigest: 'a'.repeat(64), reason: 'authz probe',
  };

  it('answers 403 CLOUD_WITNESS_FORBIDDEN on every route for a MANAGER session', async () => {
    const managerId = await createManagerStaff();
    const session = await crmSession(managerId);
    const { server, close } = await mountRoutes();
    try {
      const read = await request(server).get('/api/v1/admin/cloud-witness/settings')
        .set('Cookie', session.cookie).set('Origin', ORIGIN);
      expect(read.status).toBe(403);
      expect((read.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');
      expect(read.headers['cache-control']).toBe('no-store');

      const register = await request(server).post('/api/v1/admin/cloud-witness/profiles')
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID()).send(registerBody);
      expect(register.status).toBe(403);
      expect((register.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');

      const probe = await request(server).post(`/api/v1/admin/cloud-witness/profiles/${randomUUID()}/probe`)
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID()).send({});
      expect(probe.status).toBe(403);
      expect((probe.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');

      const switchRoute = await request(server).post('/api/v1/admin/cloud-witness/switch')
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID()).set('If-Match', '"v1"')
        .send({ targetProfileRevisionId: randomUUID(), reason: 'authz probe' });
      expect(switchRoute.status).toBe(403);
      expect((switchRoute.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');
    } finally { await close(); }
  }, 60_000);

  it('separates cloud.witness.read from cloud.witness.manage on the real routes', async () => {
    const session = await crmSession(fixture.staffId);
    const { server, close } = await mountRoutes();
    const grant = async (code: string): Promise<void> => {
      await fixture.migrator.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         SELECT r.id, $1, 'GLOBAL', true FROM foundation.roles r
          WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
         ON CONFLICT (role_id, permission_code) DO NOTHING`, [code]);
    };
    const revoke = async (code: string): Promise<void> => {
      await fixture.migrator.query(
        `DELETE FROM foundation.role_permissions WHERE permission_code = $1
           AND role_id = (SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'ADMIN')`,
        [code]);
    };
    try {
      // READ only: the settings read is admitted, every mutation is a 403.
      await revoke('cloud.witness.manage');
      const readOnlyGet = await request(server).get('/api/v1/admin/cloud-witness/settings')
        .set('Cookie', session.cookie).set('Origin', ORIGIN);
      expect(readOnlyGet.status).toBe(200);
      expect(readOnlyGet.headers['cache-control']).toBe('no-store');
      expect(readOnlyGet.headers['etag']).toBe('"v1"');
      const readOnlyRegister = await request(server).post('/api/v1/admin/cloud-witness/profiles')
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID()).send(registerBody);
      expect(readOnlyRegister.status).toBe(403);
      expect((readOnlyRegister.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');

      // MANAGE only: the mutation is admitted, the read is a 403 — the two codes are not
      // interchangeable, and `manage` does not imply `read`.
      await revoke('cloud.witness.read');
      await grant('cloud.witness.manage');
      const manageOnlyGet = await request(server).get('/api/v1/admin/cloud-witness/settings')
        .set('Cookie', session.cookie).set('Origin', ORIGIN);
      expect(manageOnlyGet.status).toBe(403);
      expect((manageOnlyGet.body as { code: string }).code).toBe('CLOUD_WITNESS_FORBIDDEN');
      const manageOnlyRegister = await request(server).post('/api/v1/admin/cloud-witness/profiles')
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID()).send(registerBody);
      expect(manageOnlyRegister.status).toBe(201);
      expect((manageOnlyRegister.body as { data: { applied: boolean } }).data.applied).toBe(true);
    } finally {
      // Restore the seeded grants so the shared fixture ends in its reviewed state.
      await grant('cloud.witness.read');
      await grant('cloud.witness.manage');
      await close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// StaffService.assign: the cloud.witness.* delegation branches that migration 043
// cannot even store (a CITY scope or a non-ADMIN row is refused by the migration
// itself), proven on a scripted locked policy snapshot.
// ---------------------------------------------------------------------------

const SCRIPTED_ADMIN_ROLE_ID = '00000000-0000-4000-8000-0000000000a1';
const SCRIPTED_TECHNICIAN_ROLE_ID = '00000000-0000-4000-8000-0000000000a2';
const SCRIPTED_TARGET_ID = '00000000-0000-4000-8000-0000000000a3';

interface DelegableRow {
  readonly code: string; readonly scope: string; readonly role_type: string; readonly role_code: string;
  readonly active: boolean; readonly protected: boolean; readonly module: string;
}

/** A scripted `AuthorizationServiceApi` for the four statements `StaffService.assign` issues. */
function assignWithScriptedPolicy(delegable: readonly DelegableRow[]): StaffService {
  const target = { id: SCRIPTED_TARGET_ID, role: 'TECHNICIAN', role_id: SCRIPTED_TECHNICIAN_ROLE_ID,
    role_name: 'Техник', role_type: 'SYSTEM', channel_marker: 'TECHNICIAN', employment_state: 'ACTIVE',
    display_name: null, auth_version: 0, profile_version: 0 };
  const client = {
    query: (sql: string): Promise<{ rows: unknown[]; rowCount: number }> => {
      if (sql.includes('SELECT id,code,role_type AS type,status FROM foundation.roles')) {
        return Promise.resolve({ rows: [{ id: SCRIPTED_ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM', status: 'ACTIVE' }],
          rowCount: 1 });
      }
      if (sql.includes('FOR UPDATE OF s')) { return Promise.resolve({ rows: [target], rowCount: 1 }); }
      if (sql.includes('staff_web_credentials')) { return Promise.resolve({ rows: [{ present: 1 }], rowCount: 1 }); }
      if (sql.includes('LEFT JOIN foundation.permissions p ON p.code=rp.permission_code')) {
        return Promise.resolve({ rows: [...delegable], rowCount: delegable.length });
      }
      throw new Error(`Unexpected query in the scripted StaffService.assign: ${sql}`);
    },
    release: () => undefined,
  };
  const context: StaffWriteContext = {
    client: client as unknown as PoolClient,
    principal: { kind: 'staff-web', staffId: 'scripted-admin', role: 'ADMIN', authVersion: 0 },
    staffId: 'scripted-admin',
    role: { id: SCRIPTED_ADMIN_ROLE_ID, code: 'ADMIN', type: 'SYSTEM' },
    permissions: [...PROTECTED_CAPABILITIES, 'staff.read', 'staff.create', 'staff.update', 'staff.deactivate'],
    cloudWitnessPermissions: [...CLOUD_WITNESS_CAPABILITIES],
  };
  const auth = {
    authorizeForWrite: <T>(_proof: SessionProof, _capability: unknown, _scope: unknown,
      write: (inner: StaffWriteContext) => Promise<T>): Promise<T> => write(context),
  } as unknown as AuthorizationServiceApi;
  return new StaffService(auth);
}

describe('StaffService.assign refuses every drifted cloud.witness.* delegation', () => {
  const baseRow: DelegableRow = { code: 'cloud.witness.read', scope: 'GLOBAL', role_type: 'SYSTEM',
    role_code: 'ADMIN', active: true, protected: false, module: 'cloud_witness' };
  const webProof: SessionProof = { kind: 'staff-web', token: 'A'.repeat(43) };

  it.each([
    ['a CITY scope', { ...baseRow, scope: 'CITY' }],
    ['a non-ADMIN role row', { ...baseRow, role_code: 'MANAGER' }],
    ['a protected catalogue row', { ...baseRow, protected: true }],
    ['a foreign module', { ...baseRow, module: 'channels' }],
  ] as const)('refuses %s with ForbiddenException', async (_name, row) => {
    await expect(assignWithScriptedPolicy([row]).assign(webProof, SCRIPTED_TARGET_ID, 0, SCRIPTED_ADMIN_ROLE_ID))
      .rejects.toBeInstanceOf(ForbiddenException);
  });
});

// ---------------------------------------------------------------------------
// §7.1/§7.4 · an S0–S3 database (no migration 043) never becomes an implicit grant
// ---------------------------------------------------------------------------

p07DatabaseIntegration('P07-STORE cloud witness authority without migration 043', () => {
  let fixture: P07Fixture;
  let absenceView: AccessView | undefined;
  let absenceFailure: unknown;
  let applied: readonly string[] = [];

  beforeAll(async () => {
    fixture = await startP07Database({ stopBefore: '20261207000100_p07_cloud_event_witness' });
    const token = randomBytes(32).toString('base64url');
    await fixture.migrator.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
      SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
      FROM foundation.staff s WHERE s.id = $2`,
    [randomUUID(), fixture.staffId, createHash('sha256').update(token).digest('hex')]);
    const auth = new AuthorizationService(fixture.runtime);
    const proof: SessionProof = { kind: 'staff-web', token };
    absenceView = await auth.inspectAccess(proof);
    absenceFailure = await auth.withCloudWitness(proof, ['cloud.witness.read'], () => Promise.resolve('no'))
      .then(() => undefined, (error: unknown) => error);
    // The same database is then upgraded, so the absence above is a pre-043 fact and not
    // a permanently missing table.
    applied = await fixture.continueChain();
  }, 240_000);
  afterAll(async () => { await fixture.close(); }, 60_000);

  it('never reads an S0–S3 database as an implicit cloud.witness.* grant', () => {
    expect(applied).toContain('20261207000100_p07_cloud_event_witness');
    expect(absenceView).toBeDefined();
    expect(absenceView).not.toHaveProperty('cloudWitnessPermissions');
    expect(absenceFailure).toBeInstanceOf(CloudWitnessForbidden);
    expect((absenceFailure as CloudWitnessForbidden).getStatus()).toBe(403);
  });
});
