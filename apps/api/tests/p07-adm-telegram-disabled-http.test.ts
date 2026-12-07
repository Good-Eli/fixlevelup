/**
 * P07-ADM-UI · D115 `TELEGRAM_AUTH_ENABLED` & T-composition `ChannelAdminModule` HTTP suite
 * (docs/P07-ADM-UI-SPEC.md §1, §5, Проверки реализации).
 *
 * Part 1: pre-P07 schema (`authFixtureMigrations`) proves `TELEGRAM_AUTH_ENABLED` unset / `'0'`
 *   unmounts all 5 Telegram controllers (`POST /api/v1/auth/telegram-miniapp` -> 404) while web-auth works.
 * Part 2: P07 schema (`startP07Database`) proves `ChannelAdminModule` + 7 `RouteFamilyPolicy` prefixes
 *   (`bodyLimit: 32_768`, `503` + `no-store` before `.bind()`, normal operation after `.bind()`,
 *   `400 -> CHANNEL_EVIDENCE_INVALID`, `408`/`413`/`415 -> REQUEST_REJECTED` + `no-store`).
 */
import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import type { ArgumentsHost } from '@nestjs/common';
import { ServiceUnavailableException } from '@nestjs/common';
import { Client, Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadTelegramAuthConfig } from '../src/auth/telegram-auth.config.js';
import type { WebAuthConfig } from '../src/auth/web-auth.config.js';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import type { StaffRequest } from '../src/auth/http.js';
import { AuthorizationResources } from '../src/authz/authorization.resources.js';
import { AuthorizationError } from '../src/authz/authorization.service.js';
import type { ChannelAdminAuthorizationApi, ChannelAdminContext } from '../src/authz/authorization.service.js';
import { createApi } from '../src/bootstrap/factories.js';
import {
  CHANNEL_ADMIN_BODY_LIMIT_BYTES,
  CHANNEL_ADMIN_ROUTE_PREFIXES,
  ChannelAdminModule,
  createDeferredChannelAdminAuthorization,
  resolveChannelAdminConfig,
} from '../src/channels/admin/channel-admin.module.js';
import { ChannelAdminController, ChannelAdminProblemFilter } from '../src/channels/admin/http.js';
import type { AdmissionBinding } from '../src/infrastructure/admission/admission.js';
import { admitProcess, launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import type { ChildHandshake, ProcessAuthorization } from '../src/infrastructure/admission/process-admission.js';
import { signProof } from '../src/infrastructure/admission/proof.js';
import type { LaunchProofPayload } from '../src/infrastructure/admission/proof.js';
import { loadRuntimeAdmission, witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { holdWitness, releaseWitness } from '../src/infrastructure/admission/witness.js';
import {
  P07_HISTORY_MANIFEST_DIGEST,
  P07_PHYSICAL_CONTRACT_DIGEST,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import type { DatabaseConfig } from '../src/infrastructure/database/runtime-database.js';
import { ConfigurationError, loadConfig } from '../src/runtime/config.js';
import { routeFamilyPolicyFor } from '../src/runtime/route-family.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { admitFixture, admitVerifiedTestInstance } from './admission-fixture.js';
import type { AdmittedHandle } from './admission-fixture.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import {
  authFixtureMigrations,
  installPinnedMigrationHistory,
  migrateAuthFixture,
  p07FixtureMigrations,
} from './auth-db-fixture.js';
import {
  becomeOwner,
  dropOwnedTestDatabase,
  fixtureCredentials,
  maintenanceOpener,
} from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(64);
const THROTTLE_SECRET = 'd'.repeat(64);
const WEB_AUTH: WebAuthConfig = {
  origin: ORIGIN,
  csrfSecret: CSRF_SECRET,
  throttleSecret: THROTTLE_SECRET,
};
const SYNTHETIC_BOT_TOKEN = '123456:synthetic_telegram_bot_token_placeholder_30';

describe('D115 TELEGRAM_AUTH_ENABLED & ChannelAdminModule unit contracts', () => {
  afterEach(() => {
    ChannelAdminModule.unregister();
  });

  it('loadTelegramAuthConfig disables Telegram when unset or "0" and throws ConfigurationError on residual token', () => {
    expect(loadTelegramAuthConfig({})).toBeUndefined();
    expect(loadTelegramAuthConfig({ TELEGRAM_AUTH_ENABLED: '0' })).toBeUndefined();
    expect(() => loadTelegramAuthConfig({ TELEGRAM_BOT_TOKEN: SYNTHETIC_BOT_TOKEN })).toThrow(ConfigurationError);
    expect(() => loadTelegramAuthConfig({
      TELEGRAM_AUTH_ENABLED: '0',
      TELEGRAM_BOT_TOKEN: SYNTHETIC_BOT_TOKEN,
    })).toThrow(ConfigurationError);
    expect(() => loadTelegramAuthConfig({
      TELEGRAM_AUTH_ENABLED: 'invalid',
      TELEGRAM_BOT_TOKEN: 'bad',
    })).toThrow(ConfigurationError);
  });

  it('createDeferredChannelAdminAuthorization fails closed with 503 before bind, forwards after bind, and forbids re-bind', async () => {
    const deferred = createDeferredChannelAdminAuthorization();
    const proof = { kind: 'staff-web', token: 't'.repeat(43) } as const;
    await expect(deferred.withChannelAdmin(proof, ['channels.connections.read'], () => Promise.resolve('no')))
      .rejects.toBeInstanceOf(ServiceUnavailableException);

    const mockService: ChannelAdminAuthorizationApi = {
      withChannelAdmin: (_p, _caps, fn) => fn({} as ChannelAdminContext),
    };
    deferred.bind(mockService);
    await expect(deferred.withChannelAdmin(proof, ['channels.connections.read'], () => Promise.resolve('ok')))
      .resolves.toBe('ok');
    expect(() => { deferred.bind(mockService); }).toThrow(/already bound/u);

    // Verify bootstrap/t-main.ts wires ChannelAdminModule into createApi and binds AuthorizationResources.service.
    const tMain = await readFile(resolve(import.meta.dirname, '../src/bootstrap/t-main.ts'), 'utf8');
    expect(tMain).toContain('createDeferredChannelAdminAuthorization');
    expect(tMain).toContain('ChannelAdminModule.register(');
    expect(tMain).toContain('channelAdminAuthorization.bind(app.get(AuthorizationResources).service)');
  });

  it('registers all 7 RouteFamilyPolicy prefixes with bodyLimit 32_768 and maps 400/408/413/415 + no-store', () => {
    expect(CHANNEL_ADMIN_ROUTE_PREFIXES).toHaveLength(7);
    expect(CHANNEL_ADMIN_BODY_LIMIT_BYTES).toBe(32_768);

    const deferred = createDeferredChannelAdminAuthorization();
    const dynMod = ChannelAdminModule.register({
      authorizationService: deferred,
      webAuthConfig: WEB_AUTH,
      pool: { connect: () => Promise.reject(new Error('unused')) },
    });
    expect(dynMod.controllers).toHaveLength(2);

    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      const policy = routeFamilyPolicyFor(prefix);
      expect(policy).toBeDefined();
      expect(policy?.bodyLimit).toBe(32_768);

      const decoratedHeaders: Record<string, string> = {};
      policy?.decorate?.({ setHeader: (k, v) => { decoratedHeaders[k] = v; } });
      expect(decoratedHeaders['Cache-Control']).toBe('no-store');

      for (const [status, expectedCode] of [
        [400, 'CHANNEL_EVIDENCE_INVALID'],
        [408, 'REQUEST_REJECTED'],
        [413, 'REQUEST_REJECTED'],
        [415, 'REQUEST_REJECTED'],
      ] as const) {
        const headers: Record<string, string> = {};
        let body = '';
        const res = {
          statusCode: 200,
          setHeader: (k: string, v: string) => { headers[k] = v; },
          end: (chunk?: string) => { body = chunk ?? ''; },
        };
        policy?.problem(status, res);
        expect(res.statusCode).toBe(status);
        expect(headers['Cache-Control']).toBe('no-store');
        expect(headers['Content-Type']).toBe('application/problem+json; charset=utf-8');
        expect(JSON.parse(body)).toMatchObject({
          type: 'about:blank',
          title: expectedCode,
          status,
          code: expectedCode,
        });
      }
    }

    ChannelAdminModule.unregister();
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      expect(routeFamilyPolicyFor(prefix)).toBeUndefined();
    }
  });

  it('ref-counts RouteFamilyPolicy registration across double-register and onModuleDestroy calls', () => {
    const deps = {
      authorizationService: createDeferredChannelAdminAuthorization(),
      webAuthConfig: WEB_AUTH,
      pool: { connect: () => Promise.reject(new Error('unused')) },
    };
    ChannelAdminModule.register(deps);
    ChannelAdminModule.register(deps);

    const instance = new ChannelAdminModule();
    instance.onModuleDestroy();
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      expect(routeFamilyPolicyFor(prefix)).toBeDefined();
    }

    instance.onModuleDestroy();
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      expect(routeFamilyPolicyFor(prefix)).toBeUndefined();
    }
  });

  it('ChannelAdminProblemFilter maps PASSWORD_CHANGE_REQUIRED to 403 PASSWORD_CHANGE_REQUIRED with no-store', () => {
    const filter = new ChannelAdminProblemFilter();
    const headers: Record<string, string> = {};
    let body = '';
    const res = {
      statusCode: 200,
      headersSent: false,
      destroyed: false,
      setHeader: (k: string, v: string) => { headers[k] = v; },
      end: (chunk?: string) => { body = chunk ?? ''; },
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => res }),
    } as unknown as ArgumentsHost;

    filter.catch(new AuthorizationError('PASSWORD_CHANGE_REQUIRED'), host);

    expect(res.statusCode).toBe(403);
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['Content-Type']).toBe('application/problem+json; charset=utf-8');
    expect(JSON.parse(body)).toMatchObject({
      type: 'about:blank',
      title: 'PASSWORD_CHANGE_REQUIRED',
      status: 403,
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
  });

  it('ChannelAdminController rejects unauthenticated requests with ?unexpected=1 as 401 UNAUTHORIZED', async () => {
    const filter = new ChannelAdminProblemFilter();
    const unauthAuthz: ChannelAdminAuthorizationApi = {
      withChannelAdmin: () => Promise.reject(new AuthorizationError('UNAUTHORIZED')),
    };
    const controller = new ChannelAdminController(
      unauthAuthz,
      { origin: ORIGIN, csrfSecret: CSRF_SECRET },
      { environment: 'SYNTHETIC', composition: 'T' },
    );

    const invokeAndFilter = async (
      fn: (req: StaffRequest, res: never) => Promise<void>,
      req: StaffRequest,
    ): Promise<{ status: number; code: string }> => {
      const headers: Record<string, string> = {};
      let body = '';
      const res = {
        statusCode: 200,
        headersSent: false,
        destroyed: false,
        setHeader: (k: string, v: string) => { headers[k] = v; },
        end: (chunk?: string) => { body = chunk ?? ''; },
      };
      try {
        await fn(req, res as never);
        throw new Error('Expected controller to throw');
      } catch (error) {
        const host = {
          switchToHttp: () => ({ getResponse: () => res }),
        } as unknown as ArgumentsHost;
        filter.catch(error, host);
        expect(headers['Cache-Control']).toBe('no-store');
        const parsed = JSON.parse(body) as { status: number; code: string };
        return parsed;
      }
    };

    const token = 'a'.repeat(43);
    const csrf = staffSessionCsrf(token, CSRF_SECRET);
    const makeReq = (url: string, method: 'GET' | 'POST', withAuthHeaders: boolean): StaffRequest => ({
      url,
      method,
      rawHeaders: withAuthHeaders
        ? [
            'origin', ORIGIN,
            'cookie', `${SESSION_COOKIE_NAME}=${token}`,
            ...(method === 'POST' ? ['content-type', 'application/json', 'x-csrf-token', csrf] : []),
          ]
        : ['origin', ORIGIN],
    } as unknown as StaffRequest);

    // Unauthenticated (no cookie) and invalid-session (withChannelAdmin -> UNAUTHORIZED) both yield 401 UNAUTHORIZED.
    for (const withCookie of [false, true]) {
      const getConn = await invokeAndFilter(
        (req, res) => controller.listConnections(req, res),
        makeReq('/api/v1/channel-connections?unexpected=1', 'GET', withCookie),
      );
      expect(getConn).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });

      const getCatalog = await invokeAndFilter(
        (req, res) => controller.readOptionsCatalog(req, res),
        makeReq('/api/v1/settings/customer-channel-options?purpose=BAD&unexpected=1', 'GET', withCookie),
      );
      expect(getCatalog).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });

      const getHistory = await invokeAndFilter(
        (req, res) => controller.readOptionsHistory(req, res),
        makeReq('/api/v1/settings/customer-channel-options/history?limit=abc', 'GET', withCookie),
      );
      expect(getHistory).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });

      const postValidate = await invokeAndFilter(
        (req, res) => controller.validatePublication(req, res),
        makeReq('/api/v1/settings/customer-channel-options/publications/validate?unexpected=1', 'POST', withCookie),
      );
      expect(postValidate).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
    }

    // Authenticated caller with ?unexpected=1 still receives 400 CHANNEL_EVIDENCE_INVALID.
    const authedAuthz: ChannelAdminAuthorizationApi = {
      withChannelAdmin: (_p, _caps, fn) => fn({} as ChannelAdminContext),
    };
    const authedController = new ChannelAdminController(
      authedAuthz,
      { origin: ORIGIN, csrfSecret: CSRF_SECRET },
      { environment: 'SYNTHETIC', composition: 'T' },
    );
    const authedBadQuery = await invokeAndFilter(
      (req, res) => authedController.listConnections(req, res),
      makeReq('/api/v1/channel-connections?unexpected=1', 'GET', true),
    );
    expect(authedBadQuery).toMatchObject({ status: 400, code: 'CHANNEL_EVIDENCE_INVALID' });
  });

  it('resolveChannelAdminConfig validates FIXLEVELUP_CHANNEL_ENVIRONMENT fail-closed and requires it in production', () => {
    expect(resolveChannelAdminConfig({})).toEqual({ environment: 'SYNTHETIC', composition: 'T' });
    expect(resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: '' })).toEqual({
      environment: 'SYNTHETIC',
      composition: 'T',
    });
    expect(resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' })).toEqual({
      environment: 'SYNTHETIC',
      composition: 'T',
    });
    expect(resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' })).toEqual({
      environment: 'LIVE',
      composition: 'T',
    });
    expect(resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: ' LIVE ' })).toEqual({
      environment: 'LIVE',
      composition: 'T',
    });
    expect(() => resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'PROD' }))
      .toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT must be LIVE or SYNTHETIC/u);
    expect(() => resolveChannelAdminConfig({ FIXLEVELUP_CHANNEL_ENVIRONMENT: 'live' }))
      .toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT must be LIVE or SYNTHETIC/u);
    expect(() => resolveChannelAdminConfig({ NODE_ENV: 'production' }))
      .toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT is required in production/u);
    expect(() => resolveChannelAdminConfig({ NODE_ENV: 'production', FIXLEVELUP_CHANNEL_ENVIRONMENT: '   ' }))
      .toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT is required in production/u);
    expect(resolveChannelAdminConfig({ NODE_ENV: 'production', FIXLEVELUP_CHANNEL_ENVIRONMENT: 'LIVE' })).toEqual({
      environment: 'LIVE',
      composition: 'T',
    });

    ChannelAdminModule.unregister();
    expect(() => ChannelAdminModule.register({
      authorizationService: createDeferredChannelAdminAuthorization(),
      webAuthConfig: { origin: 'https://crm.example.test', csrfSecret: 'secret' },
      pool: { connect: () => Promise.reject(new Error('unused')) },
      env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'INVALID' },
    })).toThrow(/FIXLEVELUP_CHANNEL_ENVIRONMENT must be LIVE or SYNTHETIC/u);
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      expect(routeFamilyPolicyFor(prefix)).toBeUndefined();
    }
  });
});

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

p07DatabaseIntegration('Part 1 (pre-P07 schema): TELEGRAM_AUTH_ENABLED unset / "0" unmounts all 5 Telegram controllers', () => {
  let admin: Client | undefined;
  let fixtureClient: Client | undefined;
  let migrator: Pool | undefined;
  let admission: AdmittedHandle | undefined;
  let dbName: string | undefined;
  let dbCreated = false;
  let tornDown = false;
  const login = `tg-off-${randomBytes(8).toString('hex')}`;
  const password = `Synthetic-TgOff-${randomBytes(8).toString('hex')}!`;

  async function teardown(): Promise<void> {
    if (tornDown) { return; }
    tornDown = true;
    try { await admission?.release(); } finally {
      try { await migrator?.end(); } finally {
        try { await fixtureClient?.end(); } finally {
          try {
            if (dbCreated && dbName && admin) {
              await dropOwnedTestDatabase(admin, dbName);
            }
          } finally {
            await admin?.end();
          }
        }
      }
    }
  }

  beforeAll(async () => {
    const { migrator: migratorPassword } = fixtureCredentials();
    const connection = { host: '127.0.0.1' as const, port: 55432 };
    admin = await maintenanceOpener()();
    const database = `fixlevelup_auth_e2e_test_${randomBytes(12).toString('hex')}`;
    await admin.query(`CREATE DATABASE "${database}" OWNER fixlevelup_migrator TEMPLATE template0`);
    dbName = database;
    dbCreated = true;
    try {
      await becomeOwner(admin);
      await admin.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO fixlevelup_migrator, fixlevelup_runtime`);
      fixtureClient = new Client({ ...connection, database, user: 'fixlevelup_migrator', password: migratorPassword });
      await fixtureClient.connect();
      await migrateAuthFixture(fixtureClient, database);
      await installPinnedMigrationHistory(fixtureClient, authFixtureMigrations);
      migrator = new Pool({ ...connection, database, user: 'fixlevelup_migrator', password: migratorPassword });
      await bootstrapFirstAdmin(migrator, { login, password });
      admission = process.env['FIXLEVELUP_SYNTHETIC_ORCHESTRATOR'] === '1'
        ? await admitVerifiedTestInstance(migrator, database, { consumerKind: 'API' })
        : await admitFixture(migrator, database, 'API');
    } catch (error) {
      await teardown().catch(() => undefined);
      throw error;
    }
  }, 60_000);

  afterAll(teardown, 60_000);

  it.each([
    ['unset', {}],
    ['"0"', { TELEGRAM_AUTH_ENABLED: '0' }],
  ] as const)('returns 404 on all 5 Telegram routes when TELEGRAM_AUTH_ENABLED is %s while web-auth works', async (_label, env) => {
    if (!dbName || !admission) { throw new Error('Pre-P07 fixture not initialized'); }
    const dbConfig: DatabaseConfig = {
      host: '127.0.0.1',
      port: 55432,
      database: dbName,
      user: 'fixlevelup_runtime',
      password: fixtureCredentials().runtime,
    };
    const telegramAuth = loadTelegramAuthConfig(env);
    expect(telegramAuth).toBeUndefined();
    const app = await createApi(
      loadConfig({ NODE_ENV: 'test', APP_HOST: '127.0.0.1', APP_PORT: '0' }),
      new SafeLogger('api'),
      dbConfig,
      WEB_AUTH,
      telegramAuth,
      admission.authorization,
    );
    try {
      const server = app.getHttpServer() as Server;
      // All 5 Telegram controllers must be unmounted (404 before any DB / auth work).
      await request(server).post('/api/v1/auth/telegram-miniapp').send({ initData: 'x' }).expect(404);
      await request(server).get('/api/v1/telegram/staff/self').expect(404);
      await request(server).get('/api/v1/telegram/roles').expect(404);
      await request(server).get('/api/v1/telegram/permissions').expect(404);
      await request(server).get('/api/v1/telegram/technicians/self/territory').expect(404);

      // Web auth remains operational.
      const loginRes = await request(server)
        .post('/api/v1/auth/login')
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', 'login')
        .send({ login, password })
        .expect(200);
      const body = loginRes.body as { data?: { staffId?: unknown } };
      expect(typeof body.data?.staffId).toBe('string');
    } finally {
      await app.close();
    }
  });
});

p07DatabaseIntegration('Part 2 (P07 schema): ChannelAdminModule T-composition, deferred bind & RouteFamilyPolicy', () => {
  let fixture: P07Fixture | undefined;
  let releaseAuth: (() => Promise<void>) | undefined;
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  let server: Server;
  let adminCookie: string;
  let adminCsrf: string;
  let managerCookie: string;
  let managerCsrf: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    const token = randomBytes(32).toString('base64url');
    await fixture.migrator.query(
      `INSERT INTO foundation.web_sessions
         (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
       SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
       FROM foundation.staff s WHERE s.id = $2`,
      [randomUUID(), fixture.staffId, createHash('sha256').update(token).digest('hex')],
    );
    adminCookie = `${SESSION_COOKIE_NAME}=${token}`;
    adminCsrf = staffSessionCsrf(token, CSRF_SECRET);

    const managerId = randomUUID();
    const managerToken = randomBytes(32).toString('base64url');
    const managerRoleRow = (await fixture.migrator.query<{ id: string }>(
      "SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'MANAGER'",
    )).rows[0];
    if (!managerRoleRow) { throw new Error('Missing seeded SYSTEM MANAGER role'); }
    const staffClient = await fixture.migrator.connect();
    try {
      await staffClient.query('BEGIN');
      await staffClient.query(
        "INSERT INTO foundation.staff (id, role, employment_state, auth_version) VALUES ($1, 'MANAGER', 'ACTIVE', 0)",
        [managerId],
      );
      await staffClient.query(
        'INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id) VALUES ($1, $2, $3)',
        [randomUUID(), managerId, managerRoleRow.id],
      );
      await staffClient.query(
        `INSERT INTO foundation.web_sessions
           (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
         SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
         FROM foundation.staff s WHERE s.id = $2`,
        [randomUUID(), managerId, createHash('sha256').update(managerToken).digest('hex')],
      );
      await staffClient.query('COMMIT');
    } catch (error) {
      await staffClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      staffClient.release();
    }
    managerCookie = `${SESSION_COOKIE_NAME}=${managerToken}`;
    managerCsrf = staffSessionCsrf(managerToken, CSRF_SECRET);

    const apiAuth = await createP07ApiAuthorization(fixture.migrator, fixture.database);
    releaseAuth = apiAuth.release;
    const dbConfig: DatabaseConfig = {
      host: '127.0.0.1',
      port: 55432,
      database: fixture.database,
      user: 'fixlevelup_runtime',
      password: fixtureCredentials().runtime,
    };
    const deferredAuth = createDeferredChannelAdminAuthorization();
    app = await createApi(
      loadConfig({ NODE_ENV: 'test', APP_HOST: '127.0.0.1', APP_PORT: '0' }),
      new SafeLogger('api'),
      dbConfig,
      WEB_AUTH,
      undefined,
      apiAuth.authorization,
      [ChannelAdminModule.register({
        authorizationService: deferredAuth,
        webAuthConfig: WEB_AUTH,
        pool: fixture.runtime,
        env: { FIXLEVELUP_CHANNEL_ENVIRONMENT: 'SYNTHETIC' },
      })],
    );
    server = app.getHttpServer() as Server;

    // Before .bind(): fail-closed 503 REQUEST_REJECTED + Cache-Control: no-store.
    const unbound = await request(server)
      .get('/api/v1/channel-connections')
      .set('Cookie', adminCookie)
      .set('Origin', ORIGIN)
      .expect(503);
    expect(unbound.headers['cache-control']).toBe('no-store');
    expect(unbound.body).toMatchObject({
      type: 'about:blank',
      title: 'REQUEST_REJECTED',
      status: 503,
      code: 'REQUEST_REJECTED',
    });

    deferredAuth.bind(app.get(AuthorizationResources).service);
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); } finally {
      try { await releaseAuth?.(); } finally {
        try { await fixture?.close(); } finally {
          ChannelAdminModule.unregister();
          vi.restoreAllMocks();
        }
      }
    }
    for (const prefix of CHANNEL_ADMIN_ROUTE_PREFIXES) {
      expect(routeFamilyPolicyFor(prefix)).toBeUndefined();
    }
  }, 60_000);

  it('serves catalog and public routes after .bind() and allows payloads > 4 KiB up to 32_768 bytes', async () => {
    const catalog = await request(server)
      .get('/api/v1/settings/customer-channel-options?purpose=REQUEST_CONFIRMATION')
      .set('Cookie', adminCookie)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(catalog.headers['cache-control']).toBe('no-store');
    expect(catalog.headers['etag']).toBe('"v1"');

    const pub = await request(server)
      .get('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION')
      .expect(200);
    expect(pub.headers['cache-control']).toBe('no-store');

    // Payload > 4096 bytes (padded valid JSON with 950-char reason) succeeds under 32_768 limit.
    const largePayload = JSON.stringify({
      provider: 'VK',
      externalConnectionId: 'vk-large-body-test',
      environment: 'SYNTHETIC',
      reason: 'r'.repeat(950),
    }) + ' '.repeat(5000);
    expect(Buffer.byteLength(largePayload, 'utf8')).toBeGreaterThan(4096);
    const created = await request(server)
      .post('/api/v1/channel-connections')
      .set('Cookie', adminCookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', adminCsrf)
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send(largePayload)
      .expect(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.headers['etag']).toBe('"v1"');

    // Unauthenticated request -> 401 UNAUTHORIZED + no-store + problem+json.
    const unauthGet = await request(server)
      .get('/api/v1/channel-connections')
      .set('Origin', ORIGIN)
      .expect(401);
    expect(unauthGet.headers['cache-control']).toBe('no-store');
    expect(unauthGet.headers['content-type']).toContain('application/problem+json');
    expect(unauthGet.body).toMatchObject({
      type: 'about:blank',
      title: 'UNAUTHORIZED',
      status: 401,
      code: 'UNAUTHORIZED',
    });

    // Authenticated actor without channels.* capabilities (MANAGER) -> 403 CHANNEL_EVIDENCE_FORBIDDEN.
    const forbiddenGet = await request(server)
      .get('/api/v1/channel-connections')
      .set('Cookie', managerCookie)
      .set('Origin', ORIGIN)
      .expect(403);
    expect(forbiddenGet.headers['cache-control']).toBe('no-store');
    expect(forbiddenGet.headers['content-type']).toContain('application/problem+json');
    expect(forbiddenGet.body).toMatchObject({
      type: 'about:blank',
      title: 'CHANNEL_EVIDENCE_FORBIDDEN',
      status: 403,
      code: 'CHANNEL_EVIDENCE_FORBIDDEN',
    });

    const forbiddenPost = await request(server)
      .post('/api/v1/channel-connections')
      .set('Cookie', managerCookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', managerCsrf)
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send({
        provider: 'VK',
        externalConnectionId: 'vk-forbidden-test',
        environment: 'SYNTHETIC',
        reason: 'Попытка без прав channels.*',
      })
      .expect(403);
    expect(forbiddenPost.headers['cache-control']).toBe('no-store');
    expect(forbiddenPost.body).toMatchObject({
      type: 'about:blank',
      title: 'CHANNEL_EVIDENCE_FORBIDDEN',
      status: 403,
      code: 'CHANNEL_EVIDENCE_FORBIDDEN',
    });
  });

  it('enforces RouteFamilyPolicy 400/413/415 with no-store and closed problem+json across all 7 prefixes', async () => {
    const samplePaths = [
      '/api/v1/channel-connections',
      `/api/v1/channel-capability-evidence/${randomUUID()}/revocations`,
      `/api/v1/channel-live-acceptance-runs/${randomUUID()}/abort`,
      `/api/v1/channel-live-acceptances/${randomUUID()}/revocations`,
      '/api/v1/settings/customer-channel-options/publications',
      '/api/v1/settings/customer-channels/policy-versions',
      '/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION',
    ] as const;

    for (const path of samplePaths) {
      // 400 malformed JSON -> CHANNEL_EVIDENCE_INVALID
      const badJson = await request(server)
        .post(path)
        .set('Content-Type', 'application/json')
        .send('{bad-json')
        .expect(400);
      expect(badJson.headers['cache-control']).toBe('no-store');
      expect(badJson.headers['content-type']).toContain('application/problem+json');
      expect(badJson.body).toMatchObject({
        type: 'about:blank',
        title: 'CHANNEL_EVIDENCE_INVALID',
        status: 400,
        code: 'CHANNEL_EVIDENCE_INVALID',
      });

      // 413 > 32_768 bytes -> REQUEST_REJECTED
      const tooLarge = await request(server)
        .post(path)
        .set('Content-Type', 'application/json')
        .send(`{"reason":"${'x'.repeat(33_000)}"}`)
        .expect(413);
      expect(tooLarge.headers['cache-control']).toBe('no-store');
      expect(tooLarge.headers['content-type']).toContain('application/problem+json');
      expect(tooLarge.body).toMatchObject({
        type: 'about:blank',
        title: 'REQUEST_REJECTED',
        status: 413,
        code: 'REQUEST_REJECTED',
      });

      // 415 unsupported Content-Encoding -> REQUEST_REJECTED
      const unsupported = await request(server)
        .post(path)
        .set('Content-Type', 'application/json')
        .set('Content-Encoding', 'gzip')
        .send('{}')
        .expect(415);
      expect(unsupported.headers['cache-control']).toBe('no-store');
      expect(unsupported.headers['content-type']).toContain('application/problem+json');
      expect(unsupported.body).toMatchObject({
        type: 'about:blank',
        title: 'REQUEST_REJECTED',
        status: 415,
        code: 'REQUEST_REJECTED',
      });
    }
  });
});
