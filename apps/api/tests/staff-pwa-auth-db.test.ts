/**
 * STAFF-PWA-CORE · web-auth (`STAFF_PWA` / `TECHNICIAN` / `MANAGER`), admin credential provisioning,
 * mass session revocation, `mustChangePassword` gate & `IntakeProblemFilter` over real HTTP + PG
 * (docs/STAFF-PWA-CORE-CONTRACT.md §2, §8).
 */
import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { ConsoleLogger, Controller, Get, Inject, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { WebAuthConfig } from '../src/auth/web-auth.config.js';
import { AuthorizationResources } from '../src/authz/authorization.resources.js';
import type { AuthorizationService } from '../src/authz/authorization.service.js';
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
import { IntakeProblemFilter } from '../src/requests/intake/http.js';
import { loadConfig } from '../src/runtime/config.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { hashPassword } from '../src/staff/password.js';
import { admitVerifiedTestInstance } from './admission-fixture.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { p07FixtureMigrations } from './auth-db-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://pwa.fixlevelup.test';
const COOKIE_NAME = '__Host-fixlevelup_session';
const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const validP256dh = (): string => Buffer.concat([Buffer.from([0x04]), randomBytes(64)]).toString('base64url');
const validAuthSecret = (): string => randomBytes(16).toString('base64url');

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

function parseSession(res: request.Response, expectedChannel: 'CRM' | 'STAFF_PWA'): SessionCookie {
  const setCookie = res.headers['set-cookie'];
  if (!Array.isArray(setCookie) || setCookie.length !== 1 || typeof setCookie[0] !== 'string') {
    throw new Error('Missing Set-Cookie header');
  }
  const suffix = expectedChannel === 'STAFF_PWA' ? '; Max-Age=2592000' : '';
  const match = new RegExp(`^${COOKIE_NAME}=([A-Za-z0-9_-]{43}); Path=/; HttpOnly; Secure; SameSite=Strict${suffix}$`).exec(setCookie[0]);
  if (!match?.[1]) {
    throw new Error(`Unexpected Set-Cookie for ${expectedChannel}: ${setCookie[0]}`);
  }
  const data = asObj(asObj(res.body)['data']);
  const csrfToken = data['csrfToken'];
  if (typeof csrfToken !== 'string') {
    throw new Error('Missing csrfToken');
  }
  return {
    cookie: `${COOKIE_NAME}=${match[1]}`,
    token: match[1],
    csrfToken,
  };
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

p07DatabaseIntegration('STAFF-PWA-CORE web-auth, sessions, credentials & mustChangePassword gate', () => {
  let fixture: P07Fixture;
  let releaseAuth: (() => Promise<void>) | undefined;
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  let server: Server;
  let admin2Id = '';
  let adminSess: SessionCookie;
  const admin2Login = `pwa-admin2-${randomBytes(6).toString('hex')}`;
  const admin2Password = `Synthetic-Admin2-${randomBytes(8).toString('hex')}!`;
  const logs = vi.spyOn(ConsoleLogger.prototype, 'log').mockImplementation(() => undefined);
  const trackedSecrets: string[] = [admin2Login, admin2Password];

  beforeAll(async () => {
    fixture = await startP07Database();
    admin2Id = randomUUID();
    const admin2Hash = await hashPassword(admin2Password);
    trackedSecrets.push(admin2Hash);
    await fixture.basis(async (client) => {
      await client.query("INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name) VALUES ($1, 'ADMIN', 'ACTIVE', 0, 'Admin Two')", [admin2Id]);
      await client.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
        SELECT $1, $2, id, $3 FROM foundation.roles WHERE role_type='SYSTEM' AND code='ADMIN'`,
      [randomUUID(), admin2Id, fixture.staffId]);
      await client.query('INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1, $2, $3)',
        [admin2Id, admin2Login, admin2Hash]);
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
      csrfSecret: 's'.repeat(64),
      throttleSecret: 't'.repeat(64),
    };
    app = await createApi(
      loadConfig({ NODE_ENV: 'test', APP_HOST: '127.0.0.1', APP_PORT: '0' }),
      new SafeLogger('api'),
      dbConfig,
      webAuth,
      undefined,
      admission.authorization,
    );
    server = app.getHttpServer() as Server;
    const adminLoginRes = await loginAs(admin2Login, admin2Password, 'CRM').expect(200);
    adminSess = parseSession(adminLoginRes, 'CRM');
    trackedSecrets.push(adminSess.token);
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      try { await releaseAuth?.(); } finally {
        try { await fixture.close(); } finally {
          vi.restoreAllMocks();
        }
      }
    }
  }, 60_000);

  function loginAs(login: string, password: string, channel?: 'CRM' | 'STAFF_PWA', deviceLabel?: string): request.Test {
    trackedSecrets.push(login, password);
    const body: Record<string, string> = { login, password };
    if (channel !== undefined) { body['channel'] = channel; }
    if (deviceLabel !== undefined) { body['deviceLabel'] = deviceLabel; }
    return request(server).post('/api/v1/auth/login').set('Origin', ORIGIN).set('X-CSRF-Token', 'login').send(body);
  }

  async function createStaffWithCreds(
    adminSess: SessionCookie,
    role: 'TECHNICIAN' | 'MANAGER',
    loginPrefix: string,
    opts: { generatePassword?: boolean; password?: string; mustChangePassword?: boolean } = {},
  ) {
    const created = await request(server).post('/api/v1/staff').set('Origin', ORIGIN)
      .set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .send({ role, displayName: `${role} ${loginPrefix}` }).expect(201);
    const staffId = asObj(asObj(created.body)['data'])['id'] as string;
    const etag = created.headers['etag'] as string;
    const login = `${loginPrefix}-${randomBytes(4).toString('hex')}`;
    const prov = await request(server).post(`/api/v1/staff/${staffId}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', etag)
      .send({
        mode: 'PROVISION',
        login,
        ...(opts.generatePassword === true ? { generatePassword: true } : { password: opts.password }),
        ...(opts.mustChangePassword !== undefined ? { mustChangePassword: opts.mustChangePassword } : {}),
        reason: 'Initial PWA provisioning',
      }).expect(201);
    expect(prov.headers['cache-control']).toBe('no-store');
    const provData = asObj(asObj(prov.body)['data']);
    const effectivePassword = (opts.generatePassword === true ? provData['generatedPassword'] : opts.password) as string;
    trackedSecrets.push(login, effectivePassword);
    return {
      staffId,
      login,
      password: effectivePassword,
      etag: prov.headers['etag'] as string,
      authVersion: provData['authVersion'] as number,
      version: provData['version'] as number,
    };
  }

  async function seedPushForSession(staffId: string, sessionId: string, label: string): Promise<string> {
    const pushId = randomUUID();
    const endpoint = `https://push.example.test/${pushId}`;
    await fixture.basis((client) => client.query(
      `INSERT INTO foundation.staff_push_subscriptions
       (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [pushId, staffId, sessionId, endpoint, sha256(endpoint), validP256dh(), validAuthSecret(), label],
    ));
    return pushId;
  }

  it('allows TECHNICIAN & MANAGER login on STAFF_PWA with Max-Age=2592000 and rejects TECHNICIAN on CRM with 401 INVALID_CREDENTIALS', async () => {
    const tech = await createStaffWithCreds(adminSess, 'TECHNICIAN', 'tech-login', {
      password: `Tech-Pass-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });
    const mgr = await createStaffWithCreds(adminSess, 'MANAGER', 'mgr-login', {
      password: `Mgr-Pass-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });

    // TECHNICIAN on CRM (explicit and omitted default) -> 401 INVALID_CREDENTIALS
    const techCrmExplicit = await loginAs(tech.login, tech.password, 'CRM').expect(401);
    expect(asObj(techCrmExplicit.body)['code']).toBe('INVALID_CREDENTIALS');
    const techCrmDefault = await loginAs(tech.login, tech.password).expect(401);
    expect(asObj(techCrmDefault.body)['code']).toBe('INVALID_CREDENTIALS');

    // TECHNICIAN on STAFF_PWA -> 200 with Max-Age=2592000 & deviceLabel persisted
    const techPwaRes = await loginAs(tech.login, tech.password, 'STAFF_PWA', 'Master Pixel 8').expect(200);
    expect(techPwaRes.headers['cache-control']).toBe('no-store');
    const techSess = parseSession(techPwaRes, 'STAFF_PWA');
    trackedSecrets.push(techSess.token);
    const techData = asObj(asObj(techPwaRes.body)['data']);
    expect(techData).toMatchObject({
      staffId: tech.staffId,
      role: 'TECHNICIAN',
      channel: 'STAFF_PWA',
      mustChangePassword: false,
    });
    expect(typeof techData['sessionId']).toBe('string');

    const { rows: [wsRow] } = await fixture.migrator.query<{
      channel: string; device_label: string | null; idle_days: number; abs_days: number;
    }>(`SELECT channel, device_label,
               EXTRACT(EPOCH FROM (idle_expires_at - created_at)) / 86400 AS idle_days,
               EXTRACT(EPOCH FROM (absolute_expires_at - created_at)) / 86400 AS abs_days
        FROM foundation.web_sessions WHERE id = $1`, [techData['sessionId']]);
    expect(wsRow?.channel).toBe('STAFF_PWA');
    expect(wsRow?.device_label).toBe('Master Pixel 8');
    expect(Number(wsRow?.idle_days)).toBeGreaterThan(29.9);
    expect(Number(wsRow?.abs_days)).toBeGreaterThan(364.9);

    // MANAGER on STAFF_PWA -> 200 with Max-Age=2592000
    const mgrPwaRes = await loginAs(mgr.login, mgr.password, 'STAFF_PWA', 'Manager Tablet').expect(200);
    const mgrSess = parseSession(mgrPwaRes, 'STAFF_PWA');
    trackedSecrets.push(mgrSess.token);
    expect(asObj(asObj(mgrPwaRes.body)['data'])).toMatchObject({
      staffId: mgr.staffId,
      role: 'MANAGER',
      channel: 'STAFF_PWA',
    });
  }, 60_000);

  it('rotates token_hash while preserving session.id, shifts idle & absolute TTL on renew, and manages devices/sessions', async () => {
    const tech = await createStaffWithCreds(adminSess, 'TECHNICIAN', 'tech-renew', {
      password: `Tech-Renew-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });
    const otherUser = await createStaffWithCreds(adminSess, 'TECHNICIAN', 'tech-other', {
      password: `Tech-Other-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });

    const dev1Res = await loginAs(tech.login, tech.password, 'STAFF_PWA', 'Phone One').expect(200);
    const dev1 = parseSession(dev1Res, 'STAFF_PWA');
    const dev1Id = asObj(asObj(dev1Res.body)['data'])['sessionId'] as string;

    const dev2Res = await loginAs(tech.login, tech.password, 'STAFF_PWA', 'Phone Two').expect(200);
    const dev2 = parseSession(dev2Res, 'STAFF_PWA');
    const dev2Id = asObj(asObj(dev2Res.body)['data'])['sessionId'] as string;

    const foreignRes = await loginAs(otherUser.login, otherUser.password, 'STAFF_PWA', 'Foreign Phone').expect(200);
    const foreignId = asObj(asObj(foreignRes.body)['data'])['sessionId'] as string;

    trackedSecrets.push(dev1.token, dev2.token);

    // Backdate dev1 idle & absolute expiries by 2 days to prove renew shifts BOTH forward
    const { rows: [beforeRenew] } = await fixture.migrator.query<{
      token_hash: string; idle_expires_at: Date; absolute_expires_at: Date;
    }>(`UPDATE foundation.web_sessions
        SET idle_expires_at = idle_expires_at - interval '2 days',
            absolute_expires_at = absolute_expires_at - interval '2 days'
        WHERE id = $1
        RETURNING token_hash, idle_expires_at, absolute_expires_at`, [dev1Id]);

    const renewedRes = await request(server).post('/api/v1/auth/session/renew')
      .set('Origin', ORIGIN).set('Cookie', dev1.cookie).set('X-CSRF-Token', dev1.csrfToken)
      .send({}).expect(200);
    const renewed = parseSession(renewedRes, 'STAFF_PWA');
    trackedSecrets.push(renewed.token);
    expect(renewed.token).not.toBe(dev1.token);
    expect(asObj(asObj(renewedRes.body)['data'])['sessionId']).toBe(dev1Id);

    const { rows: [afterRenew] } = await fixture.migrator.query<{
      token_hash: string; idle_expires_at: Date; absolute_expires_at: Date;
    }>('SELECT token_hash, idle_expires_at, absolute_expires_at FROM foundation.web_sessions WHERE id = $1', [dev1Id]);
    expect(afterRenew?.token_hash).not.toBe(beforeRenew?.token_hash);
    expect(afterRenew?.idle_expires_at.getTime()).toBeGreaterThan(beforeRenew?.idle_expires_at.getTime() ?? 0);
    expect(afterRenew?.absolute_expires_at.getTime()).toBeGreaterThan(beforeRenew?.absolute_expires_at.getTime() ?? 0);

    // Old token is rejected with 401
    await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', dev1.cookie).expect(401);

    // Seed a push subscription on dev2 and list devices
    const dev2PushId = await seedPushForSession(tech.staffId, dev2Id, 'Phone Two Push');
    const listRes = await request(server).get('/api/v1/auth/sessions')
      .set('Origin', ORIGIN).set('X-Auth-Request', '1').set('Cookie', renewed.cookie).expect(200);
    const items = asObj(asObj(listRes.body)['data'])['items'] as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    const currentItem = items.find((item) => item['id'] === dev1Id);
    const otherItem = items.find((item) => item['id'] === dev2Id);
    expect(currentItem).toMatchObject({ id: dev1Id, channel: 'STAFF_PWA', deviceLabel: 'Phone One', isCurrent: true });
    expect(otherItem).toMatchObject({ id: dev2Id, channel: 'STAFF_PWA', deviceLabel: 'Phone Two', isCurrent: false });

    // Deleting another user's session returns 404
    await request(server).delete(`/api/v1/auth/sessions/${foreignId}`)
      .set('Origin', ORIGIN).set('Cookie', renewed.cookie).set('X-CSRF-Token', renewed.csrfToken).expect(404);

    // Deleting own dev2 session returns 204, revokes session & child push subscription
    await request(server).delete(`/api/v1/auth/sessions/${dev2Id}`)
      .set('Origin', ORIGIN).set('Cookie', renewed.cookie).set('X-CSRF-Token', renewed.csrfToken).expect(204);
    await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', dev2.cookie).expect(401);

    const { rows: [revokedPush] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      'SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1', [dev2PushId]);
    expect(revokedPush).toEqual({ state: 'REVOKED', revoked_reason: 'SESSION_REVOKED' });
  }, 60_000);

  it('enforces web-credentials PROVISION/RESET_PASSWORD, preconditions, conflicts, self/role guards & zero password in audit', async () => {
    const tech1 = await createStaffWithCreds(adminSess, 'TECHNICIAN', 'cred-t1', {
      generatePassword: true,
    });
    expect(tech1.password.length).toBeGreaterThanOrEqual(16);
    expect(tech1.authVersion).toBe(1);
    expect(tech1.etag).toBe('"staff-v1"');

    // Duplicate login on another staff -> 409 LOGIN_TAKEN
    const tech2Created = await request(server).post('/api/v1/staff').set('Origin', ORIGIN)
      .set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .send({ role: 'TECHNICIAN', displayName: 'Tech Two' }).expect(201);
    const tech2Id = asObj(asObj(tech2Created.body)['data'])['id'] as string;
    const tech2Etag = tech2Created.headers['etag'] as string;

    const dupLoginRes = await request(server).post(`/api/v1/staff/${tech2Id}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', tech2Etag)
      .send({ mode: 'PROVISION', login: tech1.login, generatePassword: true, reason: 'Duplicate check' }).expect(409);
    expect(asObj(dupLoginRes.body)['code']).toBe('LOGIN_TAKEN');

    // Stale If-Match -> 412
    await request(server).post(`/api/v1/staff/${tech1.staffId}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v0"')
      .send({ mode: 'RESET_PASSWORD', generatePassword: true, reason: 'Stale test' }).expect(412);

    // RESET_PASSWORD -> 200, increments version, revokes existing sessions
    const resetPwd = `Reset-Pass-${randomBytes(8).toString('hex')}!`;
    trackedSecrets.push(resetPwd);
    const resetRes = await request(server).post(`/api/v1/staff/${tech1.staffId}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', tech1.etag)
      .send({ mode: 'RESET_PASSWORD', password: resetPwd, mustChangePassword: true, reason: 'Lost phone' }).expect(200);
    expect(resetRes.headers['cache-control']).toBe('no-store');
    expect(resetRes.headers['etag']).toBe('"staff-v2"');
    expect(asObj(asObj(resetRes.body)['data'])).toMatchObject({
      staffId: tech1.staffId,
      login: tech1.login,
      mustChangePassword: true,
      authVersion: 2,
      version: 2,
    });
    expect(asObj(asObj(resetRes.body)['data'])['generatedPassword']).toBeUndefined();

    // Target ADMIN (another admin) -> 409 ADMIN_TARGET_FORBIDDEN
    const otherAdminRes = await request(server).post(`/api/v1/staff/${fixture.staffId}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v0"')
      .send({ mode: 'RESET_PASSWORD', generatePassword: true, reason: 'Attempt admin target' }).expect(409);
    expect(asObj(otherAdminRes.body)['code']).toBe('ADMIN_TARGET_FORBIDDEN');

    // Self target (admin2 targeting admin2) -> 403
    await request(server).post(`/api/v1/staff/${admin2Id}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v0"')
      .send({ mode: 'RESET_PASSWORD', generatePassword: true, reason: 'Self target' }).expect(403);

    // Non-ADMIN actor (MANAGER) -> 403
    const mgr = await createStaffWithCreds(adminSess, 'MANAGER', 'cred-mgr', {
      password: `Mgr-Cred-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });
    const mgrLoginRes = await loginAs(mgr.login, mgr.password, 'CRM').expect(200);
    const mgrSess = parseSession(mgrLoginRes, 'CRM');
    await request(server).post(`/api/v1/staff/${tech2Id}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', mgrSess.cookie).set('X-CSRF-Token', mgrSess.csrfToken)
      .set('If-Match', tech2Etag)
      .send({ mode: 'PROVISION', login: `blocked-${randomBytes(4).toString('hex')}`, generatePassword: true, reason: 'Manager attempt' })
      .expect(403);

    // Inactive target -> 409 TARGET_INACTIVE
    const deactRes = await request(server).post(`/api/v1/staff/${tech2Id}/deactivate`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', tech2Etag).send({}).expect(200);
    const deactEtag = deactRes.headers['etag'] as string;
    const inactiveRes = await request(server).post(`/api/v1/staff/${tech2Id}/web-credentials`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', deactEtag)
      .send({ mode: 'PROVISION', login: `inact-${randomBytes(4).toString('hex')}`, generatePassword: true, reason: 'Inactive check' })
      .expect(409);
    expect(asObj(inactiveRes.body)['code']).toBe('TARGET_INACTIVE');

    // Audit log contains zero plain passwords or generated passwords
    const { rows: auditRows } = await fixture.migrator.query<{ operation: string; details: unknown }>(
      `SELECT operation, details FROM foundation.audit_logs
       WHERE operation IN ('STAFF_WEB_CREDENTIALS_PROVISIONED', 'STAFF_WEB_CREDENTIALS_RESET')`,
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain(tech1.password);
    expect(serializedAudit).not.toContain(resetPwd);
  }, 60_000);

  it('supports POST /api/v1/staff/:id/sessions/revoke with instant 401 and guards', async () => {
    const tech = await createStaffWithCreds(adminSess, 'TECHNICIAN', 'rev-tech', {
      password: `Rev-Tech-${randomBytes(8).toString('hex')}!`,
      mustChangePassword: false,
    });
    const pwaRes1 = await loginAs(tech.login, tech.password, 'STAFF_PWA', 'Dev A').expect(200);
    const sess1 = parseSession(pwaRes1, 'STAFF_PWA');
    const sess1Id = asObj(asObj(pwaRes1.body)['data'])['sessionId'] as string;
    const pwaRes2 = await loginAs(tech.login, tech.password, 'STAFF_PWA', 'Dev B').expect(200);
    const sess2 = parseSession(pwaRes2, 'STAFF_PWA');
    const pushId = await seedPushForSession(tech.staffId, sess1Id, 'Dev A Push');

    // Another ADMIN target -> 409 ADMIN_TARGET_FORBIDDEN
    const adminTargetRes = await request(server).post(`/api/v1/staff/${fixture.staffId}/sessions/revoke`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v0"').send({ reason: 'Admin target' }).expect(409);
    expect(asObj(adminTargetRes.body)['code']).toBe('ADMIN_TARGET_FORBIDDEN');

    // Self target -> 403
    await request(server).post(`/api/v1/staff/${admin2Id}/sessions/revoke`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', '"staff-v0"').send({ reason: 'Self target' }).expect(403);

    // Revoke all sessions of tech
    const revokeRes = await request(server).post(`/api/v1/staff/${tech.staffId}/sessions/revoke`)
      .set('Origin', ORIGIN).set('Cookie', adminSess.cookie).set('X-CSRF-Token', adminSess.csrfToken)
      .set('If-Match', tech.etag).send({ reason: 'Lost tablet' }).expect(200);
    expect(asObj(asObj(revokeRes.body)['data'])).toEqual({
      staffId: tech.staffId,
      authVersion: tech.authVersion + 1,
      version: tech.version + 1,
      revokedCount: 2,
    });

    // Instant 401 on both sessions + push revoked
    await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', sess1.cookie).expect(401);
    await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', sess2.cookie).expect(401);
    await request(server).get('/api/v1/staff/self').set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(401);

    const { rows: [pushRow] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      'SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1', [pushId]);
    expect(pushRow).toEqual({ state: 'REVOKED', revoked_reason: 'ADMIN_REVOKED' });
  }, 60_000);

  it('enforces mustChangePassword=true across renew, StaffWebAuthGuard, lockedPrincipal, and IntakeProblemFilter, then clears on password/change', async () => {
    const tempPassword = `Temp-Pwa-${randomBytes(8).toString('hex')}!`;
    const permanentPassword = `Perm-Pwa-${randomBytes(8).toString('hex')}!`;
    trackedSecrets.push(tempPassword, permanentPassword);

    const mgr = await createStaffWithCreds(adminSess, 'MANAGER', 'mcp-mgr', {
      password: tempPassword,
      mustChangePassword: true,
    });

    const loginRes1 = await loginAs(mgr.login, tempPassword, 'STAFF_PWA', 'Primary Device').expect(200);
    const sess1 = parseSession(loginRes1, 'STAFF_PWA');
    const sess1Id = asObj(asObj(loginRes1.body)['data'])['sessionId'] as string;
    expect(asObj(asObj(loginRes1.body)['data'])['mustChangePassword']).toBe(true);

    const loginRes2 = await loginAs(mgr.login, tempPassword, 'STAFF_PWA', 'Secondary Device').expect(200);
    const sess2 = parseSession(loginRes2, 'STAFF_PWA');
    const sess2Id = asObj(asObj(loginRes2.body)['data'])['sessionId'] as string;
    const sess2PushId = await seedPushForSession(mgr.staffId, sess2Id, 'Secondary Push');

    // Allowed while mustChangePassword=true: GET /auth/me & GET /access
    const mePending = await request(server).get('/api/v1/auth/me')
      .set('X-Auth-Request', '1').set('Cookie', sess1.cookie).expect(200);
    expect(asObj(asObj(mePending.body)['data'])['mustChangePassword']).toBe(true);

    const accessPending = await request(server).get('/api/v1/access')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(200);
    expect(asObj(asObj(accessPending.body)['data'])['mustChangePassword']).toBe(true);

    // Blocked with 403 PASSWORD_CHANGE_REQUIRED:
    // 1) POST /auth/session/renew, GET /auth/sessions, DELETE /auth/sessions/:id
    const renewBlocked = await request(server).post('/api/v1/auth/session/renew')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).set('X-CSRF-Token', sess1.csrfToken).send({}).expect(403);
    expect(asObj(renewBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    const sessionsBlocked = await request(server).get('/api/v1/auth/sessions')
      .set('Origin', ORIGIN).set('X-Auth-Request', '1').set('Cookie', sess1.cookie).expect(403);
    expect(asObj(sessionsBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    const delSessionBlocked = await request(server).delete(`/api/v1/auth/sessions/${sess2Id}`)
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).set('X-CSRF-Token', sess1.csrfToken).expect(403);
    expect(asObj(delSessionBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    // 2) StaffWebAuthGuard routes (/staff/self, /staff/push-subscriptions)
    const selfBlocked = await request(server).get('/api/v1/staff/self')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(403);
    expect(asObj(selfBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    const pushBlocked = await request(server).get('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(403);
    expect(asObj(pushBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    // 3) AuthorizationService.lockedPrincipal() route (GeographyController -> GeoRunner -> withGeography)
    const geoBlocked = await request(server).get('/api/v1/settings/service-cities')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(403);
    expect(asObj(geoBlocked.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');

    // 4) IntakeProblemFilter with real AuthorizationService.withP05 -> AuthorizationError('PASSWORD_CHANGE_REQUIRED')
    if (!app) { throw new Error('Missing Nest app'); }
    const authzService = app.get(AuthorizationResources).service;

    @Controller('api/v1/test-intake-gate')
    class TestIntakeGateController {
      constructor(@Inject('AUTHZ') private readonly authz: AuthorizationService) {}
      @Get('check')
      async check() {
        return this.authz.withP05({ kind: 'staff-web', token: sess1.token }, ['requests.read'], () => Promise.resolve({ ok: true }));
      }
    }
    @Module({
      controllers: [TestIntakeGateController],
      providers: [{ provide: 'AUTHZ', useValue: authzService }],
    })
    class TestIntakeGateModule {}

    const intakeModRef = await Test.createTestingModule({ imports: [TestIntakeGateModule] }).compile();
    const intakeApp = intakeModRef.createNestApplication();
    intakeApp.useGlobalFilters(new IntakeProblemFilter());
    await intakeApp.init();
    try {
      const intakeRes = await request(intakeApp.getHttpServer() as Server)
        .get('/api/v1/test-intake-gate/check').expect(403);
      expect(asObj(intakeRes.body)['code']).toBe('PASSWORD_CHANGE_REQUIRED');
    } finally {
      await intakeApp.close();
    }

    // 5) POST /auth/logout remains accessible while mustChangePassword=true (test on a 3rd short-lived session)
    const loginRes3 = await loginAs(mgr.login, tempPassword, 'STAFF_PWA', 'Logout Test Device').expect(200);
    const sess3 = parseSession(loginRes3, 'STAFF_PWA');
    await request(server).post('/api/v1/auth/logout')
      .set('Origin', ORIGIN).set('Cookie', sess3.cookie).set('X-CSRF-Token', sess3.csrfToken).send({}).expect(204);

    // 6) POST /auth/password/change clears must_change_password, preserves { ok: true, authVersion } & 30d TTL, revokes sess2
    const changed = await request(server).post('/api/v1/auth/password/change')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).set('X-CSRF-Token', sess1.csrfToken)
      .set('If-Match', String(mePending.headers['etag']))
      .send({ currentPassword: tempPassword, newPassword: permanentPassword }).expect(200);
    expect(asObj(asObj(changed.body)['data'])).toEqual({ ok: true, authVersion: mgr.authVersion + 1 });

    // Other session & its push subscription are revoked
    await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', sess2.cookie).expect(401);
    const { rows: [sess2Push] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      'SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1', [sess2PushId]);
    expect(sess2Push).toEqual({ state: 'REVOKED', revoked_reason: 'SESSION_REVOKED' });

    // Current session keeps 30d STAFF_PWA idle TTL and mustChangePassword is now false
    const { rows: [credRow] } = await fixture.migrator.query<{ must_change_password: boolean }>(
      'SELECT must_change_password FROM foundation.staff_web_credentials WHERE staff_id = $1', [mgr.staffId]);
    expect(credRow?.must_change_password).toBe(false);

    const { rows: [sess1Row] } = await fixture.migrator.query<{ idle_days: number }>(
      `SELECT EXTRACT(EPOCH FROM (idle_expires_at - clock_timestamp())) / 86400 AS idle_days
       FROM foundation.web_sessions WHERE id = $1`, [sess1Id]);
    expect(Number(sess1Row?.idle_days)).toBeGreaterThan(29.9);

    const meAfter = await request(server).get('/api/v1/auth/me').set('X-Auth-Request', '1').set('Cookie', sess1.cookie).expect(200);
    expect(asObj(asObj(meAfter.body)['data'])['mustChangePassword']).toBe(false);
    await request(server).get('/api/v1/staff/self').set('Origin', ORIGIN).set('Cookie', sess1.cookie).expect(200);
    await request(server).post('/api/v1/auth/session/renew')
      .set('Origin', ORIGIN).set('Cookie', sess1.cookie).set('X-CSRF-Token', sess1.csrfToken).send({}).expect(200);

    // Zero secrets in logs
    const serializedLogs = JSON.stringify(logs.mock.calls);
    for (const secret of trackedSecrets) {
      expect(serializedLogs).not.toContain(secret);
    }
  }, 120_000);
});
