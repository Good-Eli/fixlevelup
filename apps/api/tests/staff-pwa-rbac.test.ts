/**
 * STAFF-PWA-CORE · RBAC isolation for `TECHNICIAN` (`STAFF_PWA`), `GET /api/v1/access`,
 * route ordering (`StaffPushController` & `StaffAlertChannelsController` before `StaffController.@Get(':id')`),
 * `staff.create` `requireDelegable` with new `SELF` permissions, `staff.credentials.manage` restriction,
 * and `TELEGRAM_AUTH_ENABLED=0` (`404` on `/api/v1/auth/telegram-miniapp`)
 * (docs/STAFF-PWA-CORE-CONTRACT.md §1.3, §2.3, §3.2, §8).
 */
import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadTelegramAuthConfig } from '../src/auth/telegram-auth.config.js';
import type { WebAuthConfig } from '../src/auth/web-auth.config.js';
import { AuthorizationResources } from '../src/authz/authorization.resources.js';
import { createApi } from '../src/bootstrap/factories.js';
import type { AdmissionBinding } from '../src/infrastructure/admission/admission.js';
import { admitProcess, launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import type { ChildHandshake, ProcessAuthorization } from '../src/infrastructure/admission/process-admission.js';
import { signProof } from '../src/infrastructure/admission/proof.js';
import type { LaunchProofPayload } from '../src/infrastructure/admission/proof.js';
import { loadRuntimeAdmission, witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { holdWitness, releaseWitness } from '../src/infrastructure/admission/witness.js';
import { P07_HISTORY_MANIFEST_DIGEST, P07_PHYSICAL_CONTRACT_DIGEST } from '../src/infrastructure/database/p07-profile-catalog.js';
import type { DatabaseConfig } from '../src/infrastructure/database/runtime-database.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import { catalogEntry, checkReplacement, grantableScopes } from '../src/roles/role-policy.js';
import { loadConfig } from '../src/runtime/config.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { hashPassword } from '../src/staff/password.js';
import { admitVerifiedTestInstance } from './admission-fixture.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { p07FixtureMigrations } from './auth-db-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://pwa-rbac.fixlevelup.test';
const COOKIE_NAME = '__Host-fixlevelup_session';
const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

interface SessionCookie {
  readonly cookie: string;
  readonly token: string;
  readonly csrfToken: string;
}

function asObj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object');
  }
  return value as Record<string, unknown>;
}

function parseSession(res: request.Response): SessionCookie {
  const setCookie = res.headers['set-cookie'];
  if (!Array.isArray(setCookie) || setCookie.length !== 1 || typeof setCookie[0] !== 'string') {
    throw new Error('Missing Set-Cookie header');
  }
  const match = new RegExp(`^${COOKIE_NAME}=([A-Za-z0-9_-]{43});`).exec(setCookie[0]);
  if (!match?.[1]) {
    throw new Error(`Invalid Set-Cookie: ${setCookie[0]}`);
  }
  const data = asObj(asObj(res.body)['data']);
  const csrfToken = data['csrfToken'];
  if (typeof csrfToken !== 'string') {
    throw new Error('Missing csrfToken');
  }
  return { cookie: `${COOKIE_NAME}=${match[1]}`, token: match[1], csrfToken };
}

async function createP07ApiAuthorization(
  migrator: Pool,
  database: string,
): Promise<{ authorization: ProcessAuthorization; release: () => Promise<void> }> {
  if (process.env['FIXLEVELUP_SYNTHETIC_ORCHESTRATOR'] === '1') {
    const admitted = await admitVerifiedTestInstance(migrator, database, {
      consumerKind: 'API',
      profile: 'P07',
      expectedMigrations: p07FixtureMigrations,
    });
    return { authorization: admitted.authorization, release: () => admitted.release() };
  }
  const launcher = await migrator.connect();
  const instanceId = randomUUID();
  const witnessKey = witnessKeyForInstance(instanceId);
  let witnessHeld = false;
  try {
    const { rows: [idRow] } = await launcher.query<{ db: string; oid: number; pid: number }>(
      `SELECT current_database() AS db,
              (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database()) AS oid,
              pg_catalog.pg_backend_pid() AS pid`,
    );
    if (!idRow || idRow.db !== database) {
      throw new Error('Failed to pin P07 launcher identity');
    }
    await holdWitness(launcher, witnessKey);
    witnessHeld = true;

    const binding: AdmissionBinding = {
      database,
      databaseOid: idRow.oid,
      role: 'fixlevelup_runtime',
      schema: 'public',
      witnessKey,
      profile: 'P07',
      witnessHolderPid: idRow.pid,
      expected: {
        endpoint: '127.0.0.1:55432',
        issuerGeneration: 1,
        launchNonce: randomUUID(),
        consumerKind: 'API',
        instanceId,
        channelId: randomUUID(),
        artifactDigest: randomBytes(32).toString('hex'),
        historyManifestDigest: P07_HISTORY_MANIFEST_DIGEST,
        physicalContractDigest: P07_PHYSICAL_CONTRACT_DIGEST,
      },
    };
    const keyPair = generateKeyPairSync('ed25519');
    const payload: LaunchProofPayload = {
      ...binding.expected,
      targetIdentity: {
        database: binding.database,
        databaseOid: binding.databaseOid,
        runtimeRole: binding.role,
        schema: binding.schema,
      },
      profile: binding.profile,
      witness: { classId: binding.witnessKey.classId, objectId: binding.witnessKey.objectId, mode: 'SESSION' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const token = signProof(payload, keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const publicKeyPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const env: NodeJS.ProcessEnv = {
      LAUNCH_PROOF_TOKEN: token,
      LAUNCHER_PUBLIC_KEY_PEM: publicKeyPem.replaceAll('\n', '\\n'),
      LAUNCHER_WITNESS_PID: String(binding.witnessHolderPid),
      LAUNCH_DATABASE: binding.database,
      LAUNCH_DATABASE_OID: String(binding.databaseOid),
      LAUNCH_ROLE: binding.role,
      LAUNCH_SCHEMA: binding.schema,
      LAUNCH_PROFILE: binding.profile,
      LAUNCH_ENDPOINT: payload.endpoint,
      LAUNCH_ISSUER_GENERATION: String(payload.issuerGeneration),
      LAUNCH_NONCE: payload.launchNonce,
      LAUNCH_CONSUMER_KIND: payload.consumerKind,
      LAUNCH_INSTANCE_ID: payload.instanceId,
      LAUNCH_CHANNEL_ID: payload.channelId,
      LAUNCH_ARTIFACT_DIGEST: payload.artifactDigest,
      LAUNCH_HISTORY_MANIFEST_DIGEST: payload.historyManifestDigest,
      LAUNCH_PHYSICAL_CONTRACT_DIGEST: payload.physicalContractDigest,
    };
    const runtimeTarget: DatabaseConfig = {
      host: '127.0.0.1',
      port: 55432,
      database,
      user: 'fixlevelup_runtime',
      password: fixtureCredentials().runtime,
    };
    const admission = loadRuntimeAdmission(env, {
      database: { ...runtimeTarget, password: '' },
      requiredConsumer: 'API',
    });
    const wire = testLaunchChannel((message) => {
      if (!('type' in message)) { return; }
      const facts = launchBindingOf(message as ChildHandshake);
      if (message.type === 'p05/launch/handshake') {
        wire.deliver({ ...facts, type: 'p05/launch/approve' });
      } else if (message.type === 'p05/launch/active') {
        wire.deliver({ ...facts, type: 'p05/launch/activate' });
      }
    });
    const authorization = await withTestLaunchChannel(wire.channel, () =>
      admitProcess(admission, { database: runtimeTarget, approvalTimeoutMs: 5_000 }),
    );
    let released = false;
    return {
      authorization,
      release: async () => {
        if (released) { return; }
        released = true;
        await releaseWitness(launcher, witnessKey).catch(() => undefined);
        launcher.release();
      },
    };
  } catch (error) {
    if (witnessHeld) {
      await releaseWitness(launcher, witnessKey).catch(() => undefined);
    }
    launcher.release();
    throw error;
  }
}

describe('STAFF-PWA-CORE role-policy.ts staff.credentials.manage guard', () => {
  it('forbids staff.credentials.manage for non-ADMIN roles in role-policy.ts', () => {
    const adminRole = { id: 'r-admin', type: 'SYSTEM' as const, code: 'ADMIN', name: 'Admin', description: 'Admin', status: 'ACTIVE' as const, version: 0, permissions: [{ code: 'staff.credentials.manage', scope: 'GLOBAL' as const }] };
    const managerRole = { id: 'r-mgr', type: 'SYSTEM' as const, code: 'MANAGER', name: 'Manager', description: 'Manager', status: 'ACTIVE' as const, version: 0, permissions: [] };
    const technicianRole = { id: 'r-tech', type: 'SYSTEM' as const, code: 'TECHNICIAN', name: 'Tech', description: 'Tech', status: 'ACTIVE' as const, version: 0, permissions: [] };
    const customAdminRole = { id: 'r-custom', type: 'CUSTOM' as const, code: 'ADMIN', name: 'Custom', description: 'Custom', status: 'ACTIVE' as const, version: 0, permissions: [] };

    expect(grantableScopes('staff.credentials.manage', adminRole)).toEqual(['GLOBAL']);
    expect(grantableScopes('staff.credentials.manage', managerRole)).toEqual([]);
    expect(grantableScopes('staff.credentials.manage', technicianRole)).toEqual([]);
    expect(grantableScopes('staff.credentials.manage', customAdminRole)).toEqual([]);

    const credItem = catalogEntry({
      code: 'staff.credentials.manage',
      module: 'staff',
      description: 'Manage staff credentials',
      protected: false,
    });
    expect(credItem).not.toBeNull();
    if (!credItem) { throw new Error('Expected staff.credentials.manage catalog entry'); }

    const actor = {
      staffId: randomUUID(),
      role: { id: adminRole.id, type: 'SYSTEM' as const, code: 'ADMIN' },
      permissions: ['roles.permissions.manage', 'roles.read', 'staff.credentials.manage'] as const,
    };
    const desired = [{ code: 'staff.credentials.manage' as const, scope: 'GLOBAL' as const }];

    expect(() => { checkReplacement(actor, managerRole, [credItem], [], desired); }).toThrow(ForbiddenException);
    expect(() => { checkReplacement(actor, technicianRole, [credItem], [], desired); }).toThrow(ForbiddenException);
    expect(() => { checkReplacement(actor, customAdminRole, [credItem], [], desired); }).toThrow(ForbiddenException);
    // Allowed only on SYSTEM ADMIN (must include protected capabilities for ADMIN target)
    const protectedItems = (['staff.role.assign', 'roles.create', 'roles.update', 'roles.archive', 'roles.permissions.manage'] as const)
      .map((code) => catalogEntry({ code, module: code.split('.')[0] ?? 'staff', description: code, protected: true }))
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const adminActor = {
      ...actor,
      permissions: [...actor.permissions, 'staff.role.assign', 'roles.create', 'roles.update', 'roles.archive'] as const,
    };
    const adminDesired = [
      ...protectedItems.map((item) => ({ code: item.code, scope: 'GLOBAL' as const })),
      ...desired,
    ];
    expect(() => { checkReplacement(adminActor, adminRole, [...protectedItems, credItem], [], adminDesired); }).not.toThrow();
  });
});

p07DatabaseIntegration('STAFF-PWA-CORE RBAC isolation, route order, access projection & Telegram freeze', () => {
  let fixture: P07Fixture;
  let releaseAuth: (() => Promise<void>) | undefined;
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  let server: Server;
  let adminSess: SessionCookie;
  let techId = '';
  let techSess: SessionCookie;
  const adminLogin = `rbac-admin-${randomBytes(6).toString('hex')}`;
  const adminPassword = `Synthetic-RbacAdmin-${randomBytes(8).toString('hex')}!`;
  const techLogin = `rbac-tech-${randomBytes(6).toString('hex')}`;
  const techPassword = `Synthetic-RbacTech-${randomBytes(8).toString('hex')}!`;

  beforeAll(async () => {
    fixture = await startP07Database();
    const admin2Id = randomUUID();
    techId = randomUUID();
    const adminHash = await hashPassword(adminPassword);
    const techHash = await hashPassword(techPassword);
    await fixture.basis(async (client) => {
      await client.query("INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name) VALUES ($1, 'ADMIN', 'ACTIVE', 0, 'RBAC Admin')", [admin2Id]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, id, $3 FROM foundation.roles WHERE role_type='SYSTEM' AND code='ADMIN'`, [randomUUID(), admin2Id, fixture.staffId]);
      await client.query('INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1, $2, $3)', [admin2Id, adminLogin, adminHash]);

      await client.query("INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name) VALUES ($1, 'TECHNICIAN', 'ACTIVE', 0, 'RBAC Tech')", [techId]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, id, $3 FROM foundation.roles WHERE role_type='SYSTEM' AND code='TECHNICIAN'`, [randomUUID(), techId, fixture.staffId]);
      await client.query('INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1, $2, $3)', [techId, techLogin, techHash]);
    });

    const admission = await createP07ApiAuthorization(fixture.migrator, fixture.database);
    releaseAuth = admission.release;

    const dbConfig: DatabaseConfig = {
      host: '127.0.0.1',
      port: 55432,
      database: fixture.database,
      user: 'fixlevelup_runtime',
      password: fixtureCredentials().runtime,
    };
    const webAuth: WebAuthConfig = {
      origin: ORIGIN,
      csrfSecret: 'u'.repeat(64),
      throttleSecret: 'v'.repeat(64),
    };
    // TELEGRAM_AUTH_ENABLED=0 (default): loadTelegramAuthConfig returns undefined
    const telegramAuth = loadTelegramAuthConfig({ TELEGRAM_AUTH_ENABLED: '0' });
    expect(telegramAuth).toBeUndefined();

    app = await createApi(
      loadConfig({ NODE_ENV: 'test', APP_HOST: '127.0.0.1', APP_PORT: '0' }),
      new SafeLogger('api'),
      dbConfig,
      webAuth,
      telegramAuth,
      admission.authorization,
    );
    server = app.getHttpServer() as Server;

    const adminRes = await request(server).post('/api/v1/auth/login').set('Origin', ORIGIN).set('X-CSRF-Token', 'login')
      .send({ login: adminLogin, password: adminPassword, channel: 'CRM' }).expect(200);
    adminSess = parseSession(adminRes);

    const techRes = await request(server).post('/api/v1/auth/login').set('Origin', ORIGIN).set('X-CSRF-Token', 'login')
      .send({ login: techLogin, password: techPassword, channel: 'STAFF_PWA', deviceLabel: 'Master Device' }).expect(200);
    techSess = parseSession(techRes);
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      try { await releaseAuth?.(); } finally {
        await fixture.close();
      }
    }
  }, 60_000);

  it('rejects TECHNICIAN STAFF_PWA with 403 on withP03, withP04, withP05, withChannelAdmin, withCloudWitness, /staff, /roles, /permissions & /crm/preliminary-intakes', async () => {
    if (!app) { throw new Error('Missing Nest app'); }
    const authz = app.get(AuthorizationResources).service;
    const proof = { kind: 'staff-web' as const, token: techSess.token };

    // AuthorizationService boundary gates -> FORBIDDEN / 403
    await expect(authz.withP03(proof, 'read', ['content.read'], { scope: 'COMPANY' }, () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authz.withP04(proof, 'read', ['catalog.read'], { scope: 'COMPANY' }, () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authz.withP05(proof, ['requests.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authz.withP05Read(proof, ['requests.preliminary.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authz.withP05ScopedCommand(proof, ['requests.preliminary.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authz.withChannelAdmin(proof, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403 });
    await expect(authz.withCloudWitness(proof, ['cloud.witness.read'], () => Promise.resolve('no')))
      .rejects.toMatchObject({ status: 403 });

    // Real AppModule HTTP routes -> 403
    await request(server).get('/api/v1/settings/service-cities').set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);
    await request(server).get('/api/v1/catalog/categories').set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);
    await request(server).get('/api/v1/staff').set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);
    await request(server).post('/api/v1/staff').set('Origin', ORIGIN).set('Cookie', techSess.cookie)
      .set('X-CSRF-Token', techSess.csrfToken).send({ role: 'TECHNICIAN' }).expect(403);
    await request(server).get('/api/v1/roles').set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);
    await request(server).get('/api/v1/permissions').set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);

    // RequestIntakeController (/api/v1/crm/preliminary-intakes*) with real AuthorizationService + IntakeProblemFilter -> 403
    const readiness = {
      requestEffectsReady: () => Promise.resolve(true),
      requestIntakeReady: () => Promise.resolve(true),
      formSessionReady: () => Promise.resolve(true),
    };
    const intakeModRef = await Test.createTestingModule({
      controllers: [RequestIntakeController],
      providers: [{
        provide: REQUEST_INTAKE_HTTP,
        useValue: {
          service: {
            listPreliminary: (p: typeof proof) => authz.withP05Read(p, ['requests.preliminary.read'], () => Promise.resolve({ items: [] })),
            matchPreliminary: (p: typeof proof) => authz.withP05ScopedCommand(p, ['requests.preliminary.read'], () => Promise.resolve({})),
          },
          readiness,
          origin: ORIGIN,
          staff: { origin: ORIGIN, csrfSecret: 'u'.repeat(64) },
        },
      }],
    }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const intakeApp = intakeModRef.createNestApplication({ bodyParser: false });
    intakeApp.use(intakeBody(readiness));
    intakeApp.useGlobalFilters(new IntakeProblemFilter());
    await intakeApp.init();
    try {
      const intakeServer = intakeApp.getHttpServer() as Server;
      await request(intakeServer).get(`/api/v1/crm/preliminary-intakes?cityId=${fixture.cityId}`)
        .set('Origin', ORIGIN).set('Cookie', techSess.cookie).set('X-Auth-Request', '1').expect(403);
      await request(intakeServer).post('/api/v1/crm/preliminary-intakes/matches')
        .set('Origin', ORIGIN).set('Cookie', techSess.cookie).set('X-Auth-Request', '1')
        .send({ cityId: fixture.cityId, code: 'A123' }).expect(403);
    } finally {
      await intakeApp.close();
    }
  }, 60_000);

  it('projects STAFF_MASTER without CRM permission fields on GET /api/v1/access for staff-web TECHNICIAN while keeping p03Permissions: [] for staff-telegram', async () => {
    const accessRes = await request(server).get('/api/v1/access')
      .set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(200);
    const data = asObj(asObj(accessRes.body)['data']);
    expect(data['staffId']).toBe(techId);
    expect(data['surface']).toBe('STAFF_MASTER');
    expect(data['mustChangePassword']).toBe(false);
    expect(data['p03Permissions']).toBeUndefined();
    expect(data['p04Permissions']).toBeUndefined();
    expect(data['p05Permissions']).toBeUndefined();
    expect(data['channelPermissions']).toBeUndefined();
    expect(data['cloudWitnessPermissions']).toBeUndefined();
    expect(Object.hasOwn(data, 'p03Permissions')).toBe(false);
    expect(Object.hasOwn(data, 'p04Permissions')).toBe(false);
    expect(Object.hasOwn(data, 'p05Permissions')).toBe(false);
    expect(Object.hasOwn(data, 'channelPermissions')).toBe(false);
    expect(Object.hasOwn(data, 'cloudWitnessPermissions')).toBe(false);
    expect(data['permissions']).toEqual(expect.arrayContaining([
      'staff.self.read',
      'staff.self.update',
      'staff.self.deactivate',
      'staff.self.push.manage',
      'staff.self.alertchannels.manage',
    ]));

    // Verify staff-telegram TECHNICIAN retains p03Permissions: [] in inspectAccess
    if (!app) { throw new Error('Missing Nest app'); }
    const authz = app.get(AuthorizationResources).service;
    const tgToken = randomBytes(32).toString('base64url');
    const tgLinkId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query('INSERT INTO foundation.staff_telegram_links (id, staff_id, telegram_user_id) VALUES ($1, $2, $3)',
        [tgLinkId, techId, '7000777111']);
      await client.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, channel, idle_expires_at, absolute_expires_at,
         initdata_digest, initdata_exchanged_at, telegram_link_id)
        VALUES ($1, $2, $3, 0, 'STAFF_TELEGRAM', clock_timestamp() + interval '1 hour', clock_timestamp() + interval '2 hours',
          $4, clock_timestamp(), $5)`,
      [randomUUID(), techId, sha256(tgToken), sha256('tg-init-rbac'), tgLinkId]);
    });
    const tgView = await authz.inspectAccess({ kind: 'staff-telegram', token: tgToken });
    expect(tgView.p03Permissions).toEqual([]);
  });

  it('routes GET /api/v1/staff/push-subscriptions and GET /api/v1/staff/alert-channels before StaffController.@Get(":id") in real AppModule', async () => {
    const pushConfigRes = await request(server).get('/api/v1/staff/push-subscriptions/config')
      .set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(200);
    expect(asObj(asObj(pushConfigRes.body)['data'])).toEqual({ enabled: false, vapidPublicKey: null });

    const pushListRes = await request(server).get('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(200);
    expect(asObj(asObj(pushListRes.body)['data'])).toEqual({ items: [] });

    const alertListRes = await request(server).get('/api/v1/staff/alert-channels')
      .set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(200);
    const alertItems = asObj(asObj(alertListRes.body)['data'])['items'] as Record<string, unknown>[];
    expect(alertItems).toHaveLength(2);
    expect(alertItems.map((i) => i['provider'])).toEqual(['MAX', 'VK']);

    // Compare with StaffController.@Get(':id') which denies TECHNICIAN with 403
    await request(server).get(`/api/v1/staff/${techId}`).set('Origin', ORIGIN).set('Cookie', techSess.cookie).expect(403);
  });

  it('allows staff.create through requireDelegable even when actor lacks SELF push/alertchannels permissions', async () => {
    // Create a CUSTOM role with ONLY staff.create and staff.read (without staff.self.push.manage / staff.self.alertchannels.manage)
    const customRoleRes = await request(server).post('/api/v1/roles')
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .send({ name: `Creator ${randomBytes(4).toString('hex')}`, description: 'Staff creator only' }).expect(201);
    const customRoleId = asObj(asObj(customRoleRes.body)['data'])['id'] as string;
    const customEtag = customRoleRes.headers['etag'] as string;

    await request(server).put(`/api/v1/roles/${customRoleId}/permissions`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', customEtag)
      .send({
        permissions: [
          { code: 'staff.read', scope: 'GLOBAL' },
          { code: 'staff.create', scope: 'GLOBAL' },
        ],
      }).expect(200);

    const creatorMgr = await request(server).post('/api/v1/staff')
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .send({ role: 'MANAGER', displayName: 'Creator Mgr' }).expect(201);
    const creatorId = asObj(asObj(creatorMgr.body)['data'])['id'] as string;
    const creatorEtag = creatorMgr.headers['etag'] as string;

    await request(server).put(`/api/v1/staff/${creatorId}/role`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', creatorEtag).send({ roleId: customRoleId }).expect(200);

    const creatorLogin = `creator-${randomBytes(4).toString('hex')}`;
    const creatorPassword = `Creator-Pass-${randomBytes(8).toString('hex')}!`;
    await request(server).post(`/api/v1/staff/${creatorId}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v1"')
      .send({ mode: 'PROVISION', login: creatorLogin, password: creatorPassword, mustChangePassword: false, reason: 'Delegation test' })
      .expect(201);

    const creatorLoginRes = await request(server).post('/api/v1/auth/login')
      .set('Origin', ORIGIN).set('X-CSRF-Token', 'login')
      .send({ login: creatorLogin, password: creatorPassword, channel: 'CRM' }).expect(200);
    const creatorSess = parseSession(creatorLoginRes);

    // Creator lacks staff.self.push.manage & staff.self.alertchannels.manage, yet creating TECHNICIAN succeeds (201)
    const createdTech = await request(server).post('/api/v1/staff')
      .set('Origin', ORIGIN).set('Cookie', creatorSess.cookie).set('X-CSRF-Token', creatorSess.csrfToken)
      .send({ role: 'TECHNICIAN', displayName: 'Delegated Master' }).expect(201);
    expect(asObj(asObj(createdTech.body)['data'])['role']).toBe('TECHNICIAN');

    // HTTP PUT /api/v1/roles/:id/permissions forbids granting staff.credentials.manage to CUSTOM or MANAGER roles (403)
    const detailCustom = await request(server).get(`/api/v1/roles/${customRoleId}`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).expect(200);
    await request(server).put(`/api/v1/roles/${customRoleId}/permissions`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', String(detailCustom.headers['etag']))
      .send({ permissions: [{ code: 'staff.credentials.manage', scope: 'GLOBAL' }] }).expect(403);

    const rolesList = await request(server).get('/api/v1/roles')
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).expect(200);
    const rolesItems = asObj(asObj(rolesList.body)['data'])['items'] as Record<string, unknown>[];
    const mgrRole = rolesItems.find((r) => r['type'] === 'SYSTEM' && r['code'] === 'MANAGER');
    const mgrRoleId = mgrRole?.['id'] as string;
    const detailMgr = await request(server).get(`/api/v1/roles/${mgrRoleId}`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).expect(200);
    await request(server).put(`/api/v1/roles/${mgrRoleId}/permissions`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', String(detailMgr.headers['etag']))
      .send({ permissions: [{ code: 'staff.credentials.manage', scope: 'GLOBAL' }] }).expect(403);
  }, 60_000);

  it('returns 404 on POST /api/v1/auth/telegram-miniapp when TELEGRAM_AUTH_ENABLED=0', async () => {
    await request(server).post('/api/v1/auth/telegram-miniapp').send({ initData: 'test' }).expect(404);
  });
});
