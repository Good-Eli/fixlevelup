/**
 * P04-EXT · end-to-end HTTP tests through `CatalogManagementController` on a real `046`
 * isolated PostgreSQL database (docs/P04-EXT-CONTRACT.md §4, §6).
 *
 * Covers:
 *  - `POST /api/v1/catalog/items/{id}/versions` (`WORK` with complexity/warranty -> `GET`,
 *    non-`WORK` rejects warranty/complexity fields with `400`)
 *  - `POST /api/v1/pricing/cities/{cityId}/rules/{ruleId}/versions` (`DISCOUNT` with
 *    showcase button -> `GET`, non-`DISCOUNT` rejects with `400`, `?showcaseOnly=true&limit=2`
 *    2-page cursor pagination via `nextCursor`, non-`showcaseOnly` keeps `{ id, code, kind }`)
 *  - `POST /api/v1/pricing/cities/{cityId}/policy-versions` & `.../replace` with all 9
 *    P04-EXT fields (`BONUS_WALLET` -> `CASHBACK_PAYOUT`, `GET` returns all 9 fields)
 *  - Idempotency replay (`Idempotency-Key` -> `200`, mismatch -> `409`), `If-Match` version
 *    conflict (`412`), and RBAC (`SYSTEM ADMIN` & assigned `CITY MANAGER` allowed,
 *    unassigned city `404`, company catalog `403` for `CITY MANAGER`, `TECHNICIAN` via
 *    `STAFF_PWA` session receives `403`)
 *  - `readPricingInputV2()` returns v2 policy/rules while `readPricingInput()` keeps v1 shape
 */
import 'reflect-metadata';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, OutgoingHttpHeaders, Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { ConsoleLogger } from '@nestjs/common';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApi } from '../src/bootstrap/factories.js';
import type { AdmissionBinding } from '../src/infrastructure/admission/admission.js';
import type { ChildHandshake, ProcessAuthorization } from '../src/infrastructure/admission/process-admission.js';
import { admitProcess, launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import { signProof } from '../src/infrastructure/admission/proof.js';
import type { LaunchProofPayload } from '../src/infrastructure/admission/proof.js';
import { loadRuntimeAdmission, witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { holdWitness, releaseWitness } from '../src/infrastructure/admission/witness.js';
import {
  P07_HISTORY_MANIFEST_DIGEST, P07_PHYSICAL_CONTRACT_DIGEST,
} from '../src/infrastructure/database/p07-profile-catalog.js';
import { calculatePricing, calculatePricingV2 } from '../src/pricing/engine/index.js';
import { readPricingInput, readPricingInputV2 } from '../src/pricing/repository/index.js';
import { loadConfig } from '../src/runtime/config.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { bootstrapFirstAdmin } from '../src/staff/bootstrap.js';
import { hashPassword } from '../src/staff/password.js';
import { admitVerifiedTestInstance } from './admission-fixture.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { installPinnedMigrationHistory, migrateP07Fixture, p07FixtureMigrations } from './auth-db-fixture.js';
import { fixtureCredentials, OwnedTestDatabase } from './owned-test-database.js';
import { check, geoTag, records, text } from './geography-fixture.js';
import { record } from './rbac-fixture.js';
import type { Web } from './rbac-fixture.js';
import { city, fixtureCode, problem } from './settings-management-fixture.js';
import type { Grant, HttpOptions, HttpResult } from './settings-management-fixture.js';

const p04ExtHttpIntegration = process.env['FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS'] === '1'
  ? describe
  : describe.skip;

const CONNECTION = { host: '127.0.0.1' as const, port: 55432 };
const ORIGIN = 'https://crm.example.test';
const OFFICE_HOURS = Array.from({ length: 7 }, () => [[540, 1080]]);
const p04Tag = (version: number): string => `"p04-v${String(version)}"`;

interface ApiHandle {
  readonly port: number;
  readonly migrator: Pool;
  readonly runtime: Pool;
  readonly admin: Web;
  readonly close: () => Promise<void>;
}

async function createP07ApiAuthorization(
  migrator: Pool,
  database: string,
  runtimePassword: string,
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
      throw new Error('Failed to pin P07 API launcher identity');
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
        endpoint: `${CONNECTION.host}:${String(CONNECTION.port)}`,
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
    const runtimeTarget = {
      ...CONNECTION,
      database,
      user: 'fixlevelup_runtime' as const,
      password: runtimePassword,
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
    if (witnessHeld) { await releaseWitness(launcher, witnessKey).catch(() => undefined); }
    launcher.release();
    throw error;
  }
}

function isWebSession(web: Web | { readonly token: string }): web is Web {
  return 'cookie' in web;
}

async function httpSend(
  port: number,
  method: string,
  path: string,
  bodyObj: object | undefined,
  options: HttpOptions,
  admin: Web,
): Promise<HttpResult> {
  const web = options.web === undefined ? admin : options.web;
  const headers: OutgoingHttpHeaders = { Origin: options.origin ?? ORIGIN, ...options.headers };
  if (web && isWebSession(web)) {
    headers['Cookie'] = web.cookie;
    if (method !== 'GET') { headers['X-CSRF-Token'] = options.csrf ?? web.csrf; }
  } else if (web) {
    headers['Authorization'] = `Bearer ${web.token}`;
  }
  const payload = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  if (payload !== undefined) { headers['Content-Type'] ??= 'application/json'; }
  if (method !== 'GET' && options.key !== null) {
    headers['Idempotency-Key'] = options.key ?? randomUUID();
  }
  if (options.etag !== undefined) { headers['If-Match'] = options.etag; }

  return new Promise<HttpResult>((resolve, reject) => {
    const req: ClientRequest = httpRequest(
      { host: '127.0.0.1', port, path: `/api/v1${path}`, method, headers, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
        response.once('error', reject);
        response.once('end', () => {
          try {
            expect(response.headers['cache-control']).toBe('no-store');
            const raw = Buffer.concat(chunks);
            const body: unknown = JSON.parse(raw.toString('utf8'));
            const status = response.statusCode ?? 0;
            resolve({
              status,
              body,
              data: status < 300 ? record(record(body)['data']) : {},
              etag: response.headers.etag ?? '',
              contentType: response.headers['content-type'] ?? '',
              bytes: raw.length,
            });
          } catch (error) {
            reject(error instanceof Error ? error : new Error('Malformed HTTP response'));
          }
        });
      },
    );
    const emergency = setTimeout(() => { req.destroy(new Error('HTTP test timeout')); }, 16_000);
    req.once('close', () => { clearTimeout(emergency); });
    req.once('error', reject);
    if (payload !== undefined) { req.end(payload); } else { req.end(); }
  });
}

async function loginWeb(
  port: number,
  id: string,
  login: string,
  password: string,
  extra: { readonly channel?: 'CRM' | 'STAFF_PWA'; readonly deviceLabel?: string } = {},
): Promise<Web> {
  const res = await new Promise<{ status: number; body: unknown; cookie: string; csrf: string }>((resolve, reject) => {
    const payload = JSON.stringify({ login, password, ...extra });
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/api/v1/auth/login',
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          'X-CSRF-Token': 'login',
          'Content-Type': 'application/json',
        },
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
        response.once('error', reject);
        response.once('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const parsed: unknown = JSON.parse(raw);
          const setCookie = response.headers['set-cookie'];
          const cookieHeader = Array.isArray(setCookie) ? setCookie[0] ?? '' : '';
          const token = /^__Host-fixlevelup_session=([A-Za-z0-9_-]{43});/u.exec(cookieHeader)?.[1] ?? '';
          const csrf = response.statusCode === 200
            ? text(record(record(parsed)['data']), 'csrfToken')
            : '';
          resolve({ status: response.statusCode ?? 0, body: parsed, cookie: token, csrf });
        });
      },
    );
    req.once('error', reject);
    req.end(payload);
  });
  expect(res.status).toBe(200);
  if (!res.cookie) { throw new Error('Missing session cookie on login'); }
  return {
    id,
    login,
    password,
    token: res.cookie,
    csrf: res.csrf,
    cookie: `__Host-fixlevelup_session=${res.cookie}`,
  };
}

async function startHttpFixture(): Promise<ApiHandle> {
  const database = `fixlevelup_configuration_test_${randomBytes(12).toString('hex')}`;
  const { migrator: migratorPassword, runtime: runtimePassword } = fixtureCredentials();
  const owned = await OwnedTestDatabase.create({
    name: database,
    pattern: /^fixlevelup_configuration_test_[a-f0-9]{24}$/,
    prepare: async (maintenance) => {
      await maintenance.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
      await maintenance.query(
        `GRANT CONNECT ON DATABASE "${database}" TO fixlevelup_migrator, fixlevelup_runtime`);
    },
  });
  let migrator: Pool | undefined;
  let runtime: Pool | undefined;
  let app: Awaited<ReturnType<typeof createApi>> | undefined;
  let admissionRelease: (() => Promise<void>) | undefined;
  const logSpy = vi.spyOn(ConsoleLogger.prototype, 'log').mockImplementation(() => undefined);

  const cleanup = async (): Promise<void> => {
    try { await app?.close(); } finally {
      try { await admissionRelease?.(); } finally {
        try { await runtime?.end(); } finally {
          try { await migrator?.end(); } finally {
            logSpy.mockRestore();
          }
        }
      }
    }
  };

  try {
    migrator = new Pool({ ...CONNECTION, database, user: 'fixlevelup_migrator', password: migratorPassword, max: 4 });
    runtime = new Pool({ ...CONNECTION, database, user: 'fixlevelup_runtime', password: runtimePassword, max: 4 });
    const setupClient = await migrator.connect();
    try {
      await setupClient.query('CREATE SCHEMA foundation AUTHORIZATION fixlevelup_migrator');
      await migrateP07Fixture(setupClient, database);
      await installPinnedMigrationHistory(setupClient, p07FixtureMigrations);
    } finally {
      setupClient.release();
    }
    const adminLogin = `ext-admin-${randomBytes(8).toString('hex')}`;
    const adminPassword = `Ext-Admin-${randomBytes(8).toString('hex')}!`;
    const { staffId: adminId } = await bootstrapFirstAdmin(migrator, {
      login: adminLogin,
      password: adminPassword,
    });
    await migrator.query('SELECT foundation.issue_p04_synthetic_permissions()');

    const admitted = await createP07ApiAuthorization(migrator, database, runtimePassword);
    admissionRelease = admitted.release;

    const webConfig = {
      origin: ORIGIN,
      csrfSecret: randomBytes(24).toString('hex'),
      throttleSecret: randomBytes(24).toString('hex'),
    };
    app = await createApi(
      loadConfig({ NODE_ENV: 'test', APP_HOST: '127.0.0.1', APP_PORT: '0' }),
      new SafeLogger('api'),
      { ...CONNECTION, database, user: 'fixlevelup_runtime', password: runtimePassword },
      webConfig,
      { botToken: `7000000003:${randomBytes(16).toString('hex')}` },
      admitted.authorization,
    );
    const server = app.getHttpServer() as Server;
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Missing loopback HTTP port');
    }
    const admin = await loginWeb(address.port, adminId, adminLogin, adminPassword);
    return {
      port: address.port,
      migrator,
      runtime,
      admin,
      close: () => owned.dispose(cleanup),
    };
  } catch (error) {
    throw await owned.failure(error, cleanup);
  }
}

p04ExtHttpIntegration('P04-EXT end-to-end HTTP on isolated 046 PostgreSQL', () => {
  let api: ApiHandle;

  beforeAll(async () => {
    api = await startHttpFixture();
  }, 120_000);

  afterAll(async () => {
    await api.close();
  }, 30_000);

  const read = (path: string, options: HttpOptions = {}) =>
    httpSend(api.port, 'GET', path, undefined, options, api.admin);
  const post = (path: string, body: object = {}, options: HttpOptions = {}) =>
    httpSend(api.port, 'POST', path, body, options, api.admin);
  const put = (path: string, body: object = {}, options: HttpOptions = {}) =>
    httpSend(api.port, 'PUT', path, body, options, api.admin);

  async function dbInstant(ms = 1_500): Promise<string> {
    const { rows } = await api.migrator.query<{ at: Date }>(
      `SELECT date_trunc('milliseconds', clock_timestamp()) + $1::integer * interval '1 millisecond' AS at`,
      [ms],
    );
    const row = rows[0];
    if (row === undefined) { throw new Error('Missing DB clock'); }
    return row.at.toISOString();
  }

  async function waitAt(at: string): Promise<void> {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      if ((await dbInstant(0)) >= at) { return; }
      await delay(25);
    }
    throw new Error(`DB clock did not reach ${at}`);
  }

  async function runtimeTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await api.runtime.connect();
    try {
      await client.query('BEGIN');
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function createPublishedCategory(): Promise<string> {
    const draft = check(await post('/catalog/categories', { code: fixtureCode('cat') }), 201);
    const catId = text(draft.data, 'id');
    check(await post(`/catalog/categories/${catId}/versions`, { title: 'Appliances' }, { etag: draft.etag }), 201);
    return catId;
  }

  async function createPublishedCity(activate: boolean): Promise<{ id: string; versionId: string; version: number }> {
    const created = check(await post('/settings/service-cities', { code: fixtureCode('city') }), 201);
    const cityId = text(created.data, 'id');
    const ver = check(await post(`/settings/service-cities/${cityId}/versions`, {
      displayName: `City ${cityId.slice(0, 8)}`,
      addressDisplay: 'Synthetic street 1',
      timezone: 'Europe/Moscow',
      publicContact: '+70000000000',
      officeHours: OFFICE_HOURS,
    }, { etag: created.etag }), 201);
    const versionId = text(ver.data, 'id');
    const pub = check(await post(`/settings/service-cities/${cityId}/versions/${versionId}/publish`, {}, {
      etag: ver.etag,
    }), 200);
    if (!activate) {
      return { id: cityId, versionId, version: Number(pub.data['version']) };
    }
    check(await post(`/settings/service-cities/${cityId}/activate`, {}, { etag: pub.etag }), 200);
    const detail = check(await read(`/settings/service-cities/${cityId}`), 200);
    return { id: cityId, versionId, version: Number(detail.data['version']) };
  }

  async function createStaffWithSession(
    role: 'MANAGER' | 'TECHNICIAN',
    channel: 'CRM' | 'STAFF_PWA',
  ): Promise<Web> {
    const created = check(await post('/staff', { role }), 201);
    const staffId = text(created.data, 'id');
    const login = `staff-${role.toLowerCase()}-${randomBytes(6).toString('hex')}`;
    const password = `Staff-Pass-${randomBytes(8).toString('hex')}!`;
    const pwHash = await hashPassword(password);
    await api.migrator.query(
      'INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash) VALUES ($1,$2,$3)',
      [staffId, login, pwHash],
    );
    return loginWeb(api.port, staffId, login, password, channel === 'STAFF_PWA'
      ? { channel: 'STAFF_PWA', deviceLabel: 'Tech PWA Phone' }
      : {});
  }

  async function addRoleGrants(roleCode: 'MANAGER', additions: readonly Grant[]): Promise<void> {
    const rolesRes = check(await read('/roles'), 200);
    const roleRow = records(rolesRes.data['items']).find((r) => r['code'] === roleCode);
    if (!roleRow) { throw new Error(`Missing role ${roleCode}`); }
    const roleId = text(roleRow, 'id');
    const detail = check(await read(`/roles/${roleId}`), 200);
    const existing = records(detail.data['permissions'])
      .filter((row) => !additions.some(({ code }) => code === row['code']));
    check(await put(`/roles/${roleId}/permissions`, { permissions: [...existing, ...additions] }, {
      etag: detail.etag,
    }), 200);
  }

  async function assignStaffToCity(staffId: string, cityId: string): Promise<void> {
    const { rows: [staffRow] } = await api.migrator.query<{ version: number }>(
      'SELECT auth_version + profile_version AS version FROM foundation.staff WHERE id=$1', [staffId],
    );
    if (!staffRow) { throw new Error('Missing staff row'); }
    check(await post(`/settings/service-cities/${cityId}/administrators/${staffId}/assignments`, {}, {
      etag: geoTag(staffRow.version),
    }), 201);
  }

  it('covers catalog WORK warranty/complexity, showcase rule pagination, 9-field policy, idempotency, 412, RBAC, and v1/v2 pricing reads', async () => {
    const categoryId = await createPublishedCategory();
    const primary = await createPublishedCity(true);
    const other = await createPublishedCity(false);

    // 1. Catalog items: WORK accepts complexityTier/warrantyMode/warrantyMonths; PART rejects with 400
    const workDraft = check(await post('/catalog/items', {
      kind: 'WORK', code: fixtureCode('work'), unit: 'visit', categoryId,
    }), 201);
    const workId = text(workDraft.data, 'id');
    const workPath = `/catalog/items/${workId}/versions`;

    problem(await post(workPath, {
      kind: 'WORK', title: 'Missing months', durationMinutes: 30, technicianVisible: true, publicVisible: true,
      warrantyMode: 'MONTHS', warrantyMonths: null,
    }, { etag: workDraft.etag }), 400);

    const workPub = check(await post(workPath, {
      kind: 'WORK', title: 'Compressor repair', durationMinutes: 60, technicianVisible: true, publicVisible: true,
      complexityTier: 'COMPLEX', warrantyMode: 'MONTHS', warrantyMonths: 12,
    }, { etag: workDraft.etag }), 201);
    const workRevId = text(workPub.data, 'revisionId');
    expect(check(await read(`${workPath}/${workRevId}`), 200).data).toMatchObject({
      complexityTier: 'COMPLEX',
      warrantyMode: 'MONTHS',
      warrantyMonths: 12,
    });

    const partDraft = check(await post('/catalog/items', {
      kind: 'PART', code: fixtureCode('part'), unit: 'piece', categoryId,
    }), 201);
    const partId = text(partDraft.data, 'id');
    const partPath = `/catalog/items/${partId}/versions`;
    problem(await post(partPath, {
      kind: 'PART', title: 'Bad part warranty', technicianVisible: true, publicVisible: true,
      warrantyMode: 'MONTHS', warrantyMonths: 6,
    }, { etag: partDraft.etag }), 400);
    problem(await post(partPath, {
      kind: 'PART', title: 'Bad part tier', technicianVisible: true, publicVisible: true,
      complexityTier: 'BASIC',
    }, { etag: partDraft.etag }), 400);
    const partPub = check(await post(partPath, {
      kind: 'PART', title: 'Seal', technicianVisible: true, publicVisible: true,
    }, { etag: partDraft.etag }), 201);
    expect(check(await read(`${partPath}/${text(partPub.data, 'revisionId')}`), 200).data).toMatchObject({
      complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
    });

    // 2. Pricing rules: showcase DISCOUNT buttons, non-DISCOUNT 400, 2-page ?showcaseOnly=true cursor pagination
    const createRuleEntity = async (kind: 'DISCOUNT' | 'EXPRESS', suffix: string): Promise<string> => {
      const created = check(await post('/pricing/rules', { code: fixtureCode(suffix), kind }), 201);
      return text(created.data, 'id');
    };
    const discA = await createRuleEntity('DISCOUNT', 'show-a');
    const discB = await createRuleEntity('DISCOUNT', 'show-b');
    const discC = await createRuleEntity('DISCOUNT', 'show-c');
    const discPlain = await createRuleEntity('DISCOUNT', 'plain-d');
    const expressRule = await createRuleEntity('EXPRESS', 'express');
    const managerTargetRule = await createRuleEntity('DISCOUNT', 'mgr-rule');

    // Non-DISCOUNT rejects showcase fields with 400
    problem(await post(`/pricing/cities/${primary.id}/rules/${expressRule}/versions`, {
      kind: 'EXPRESS', method: 'FIXED', base: 'ORDER_BASE', currency: 'RUB', fixedMinor: '50000',
      title: 'Express bad showcase', categoryIds: [], validFrom: await dbInstant(60_000), sourceRef: 'review://p04-ext/exp',
      showcaseButtonEnabled: true, showcaseButtonOrder: 1,
    }, { etag: p04Tag(0) }), 400);

    const rulesStart = await dbInstant(10_000);
    const ruleBase = {
      method: 'RATE', base: 'ORDER_BASE', currency: 'RUB', rateBps: 500,
      categoryIds: [categoryId], validFrom: rulesStart, sourceRef: 'review://p04-ext/rule',
    };

    check(await post(`/pricing/cities/${primary.id}/rules/${expressRule}/versions`, {
      kind: 'EXPRESS', method: 'FIXED', base: 'ORDER_BASE', currency: 'RUB', fixedMinor: '50000',
      title: 'Express surcharge', categoryIds: [], validFrom: rulesStart, sourceRef: 'review://p04-ext/exp',
    }, { etag: p04Tag(0) }), 201);

    check(await post(`/pricing/cities/${primary.id}/rules/${discPlain}/versions`, {
      ...ruleBase, kind: 'DISCOUNT', title: 'Hidden discount',
      showcaseButtonEnabled: false, showcaseButtonOrder: null,
    }, { etag: p04Tag(0) }), 201);

    // Publish out of order (10, 5, 1) to prove SQL ORDER BY showcase_button_order ASC
    check(await post(`/pricing/cities/${primary.id}/rules/${discC}/versions`, {
      ...ruleBase, kind: 'DISCOUNT', title: 'Showcase Ten', rateBps: 1000,
      showcaseButtonEnabled: true, showcaseButtonOrder: 10,
    }, { etag: p04Tag(0) }), 201);

    const discBVer = check(await post(`/pricing/cities/${primary.id}/rules/${discB}/versions`, {
      ...ruleBase, kind: 'DISCOUNT', method: 'FIXED', rateBps: null, fixedMinor: '25000',
      title: 'Showcase Five', showcaseButtonEnabled: true, showcaseButtonOrder: 5,
    }, { etag: p04Tag(0) }), 201);

    check(await post(`/pricing/cities/${primary.id}/rules/${discA}/versions`, {
      ...ruleBase, kind: 'DISCOUNT', title: 'Showcase One',
      showcaseButtonEnabled: true, showcaseButtonOrder: 1,
    }, { etag: p04Tag(0) }), 201);

    expect(check(await read(
      `/pricing/cities/${primary.id}/rules/${discB}/versions/${text(discBVer.data, 'revisionId')}`,
    ), 200).data).toMatchObject({
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 5,
    });

    await waitAt(rulesStart);

    // ?showcaseOnly=true&limit=2 cursor pagination across 2 pages
    const page1Res = check(await read(`/pricing/cities/${primary.id}/rules?showcaseOnly=true&limit=2`), 200);
    const page1Items = records(page1Res.data['items']);
    expect(page1Items).toHaveLength(2);
    expect(page1Items.map((r) => r['id'])).toEqual([discA, discB]);
    expect(page1Items[0]?.['activeShowcase']).toMatchObject({
      title: 'Showcase One', method: 'RATE', base: 'ORDER_BASE', currency: 'RUB',
      fixedMinor: null, rateBps: 500, showcaseButtonOrder: 1,
    });
    expect(page1Items[1]?.['activeShowcase']).toMatchObject({
      title: 'Showcase Five', method: 'FIXED', base: 'ORDER_BASE', currency: 'RUB',
      fixedMinor: '25000', rateBps: null, showcaseButtonOrder: 5,
    });
    const nextCursor = text(record(page1Res.data['pageInfo']), 'nextCursor');

    const page2Res = check(await read(
      `/pricing/cities/${primary.id}/rules?showcaseOnly=true&limit=2&cursor=${encodeURIComponent(nextCursor)}`,
    ), 200);
    const page2Items = records(page2Res.data['items']);
    expect(page2Items).toHaveLength(1);
    expect(page2Items[0]?.['id']).toBe(discC);
    expect(page2Items[0]?.['activeShowcase']).toMatchObject({
      title: 'Showcase Ten', showcaseButtonOrder: 10,
    });
    expect(record(page2Res.data['pageInfo'])['nextCursor']).toBeNull();

    // Non-showcaseOnly keeps exact { id, code, kind } shape without activeShowcase
    const allRulesRes = check(await read(`/pricing/cities/${primary.id}/rules`), 200);
    const allRules = records(allRulesRes.data['items']);
    expect(allRules.length).toBeGreaterThanOrEqual(5);
    for (const item of allRules) {
      expect(Object.keys(item).sort()).toEqual(['code', 'id', 'kind']);
      expect(item).not.toHaveProperty('activeShowcase');
    }

    // 3. Pricing policy with all 9 P04-EXT fields, idempotency replay, 412, and replace BONUS_WALLET -> CASHBACK_PAYOUT
    const policyPath = `/pricing/cities/${primary.id}/policy-versions`;
    const policyStart = await dbInstant(6_000);
    const policyBody = {
      currency: 'RUB',
      taxDisplay: 'Без НДС',
      roundingMode: 'HALF_UP',
      units: { visit: 0, piece: 2 },
      maxManualDeltaMinor: '0',
      priorities: [],
      compatibilities: [],
      validFrom: policyStart,
      sourceRef: 'review://p04-ext/policy-v1',
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 3000,
      itemRoundingStepMinor: '5000',
      referralEnabled: true,
      referralRewardMode: 'BONUS_WALLET',
      referralFriendDiscountMinor: '30000',
      referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    };
    const policyIdemKey = randomUUID();
    const policyCreated = check(await post(policyPath, policyBody, {
      key: policyIdemKey, etag: p04Tag(0),
    }), 201);
    const policyRev1 = text(policyCreated.data, 'revisionId');

    // Exact idempotency replay -> 200 with identical body & ETag
    const policyReplay = check(await post(policyPath, policyBody, {
      key: policyIdemKey, etag: p04Tag(0),
    }), 200);
    expect(policyReplay.data).toEqual(policyCreated.data);
    expect(policyReplay.etag).toBe(policyCreated.etag);

    // Same key with changed body -> 409
    problem(await post(policyPath, { ...policyBody, maxMasterMarkupBps: 2000 }, {
      key: policyIdemKey, etag: p04Tag(0),
    }), 409);

    // Fresh key with stale ETag -> 412
    problem(await post(policyPath, policyBody, { etag: p04Tag(0) }), 412);

    expect(check(await read(`${policyPath}/${policyRev1}`), 200).data).toMatchObject({
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 3000,
      itemRoundingStepMinor: '5000',
      referralEnabled: true,
      referralRewardMode: 'BONUS_WALLET',
      referralFriendDiscountMinor: '30000',
      referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    });

    await waitAt(policyStart);
    const replaceAt = await dbInstant(4_000);
    const policyReplaced = check(await post(`${policyPath}/${policyRev1}/replace`, {
      ...policyBody,
      validFrom: undefined,
      at: replaceAt,
      sourceRef: 'review://p04-ext/policy-v2',
      itemRoundingStepMinor: '10000',
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    }, { etag: policyCreated.etag }), 201);
    const policyRev2 = text(policyReplaced.data, 'revisionId');
    expect(check(await read(`${policyPath}/${policyRev2}`), 200).data).toMatchObject({
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 3000,
      itemRoundingStepMinor: '10000',
      referralEnabled: true,
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '30000',
      referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });

    // 4. RBAC: CITY MANAGER (assigned city allowed, unassigned 404, catalog 403) & TECHNICIAN (STAFF_PWA -> 403)
    await addRoleGrants('MANAGER', [city('pricing.read'), city('pricing.manage')]);
    const manager = await createStaffWithSession('MANAGER', 'CRM');
    await assignStaffToCity(manager.id, primary.id);

    const mgrShow = check(await read(`/pricing/cities/${primary.id}/rules?showcaseOnly=true`, {
      web: manager,
    }), 200);
    expect(records(mgrShow.data['items'])).toHaveLength(3);
    check(await read(`${policyPath}/${policyRev2}`, { web: manager }), 200);
    check(await post(`/pricing/cities/${primary.id}/rules/${managerTargetRule}/versions`, {
      ...ruleBase, kind: 'DISCOUNT', title: 'Manager discount',
      validFrom: await dbInstant(60_000), showcaseButtonEnabled: true, showcaseButtonOrder: 20,
    }, { web: manager, etag: p04Tag(0) }), 201);

    // Unassigned city -> 404; company catalog -> 403
    problem(await read(`/pricing/cities/${other.id}/rules?showcaseOnly=true`, { web: manager }), 404);
    problem(await post(`/pricing/cities/${other.id}/policy-versions`, policyBody, {
      web: manager, etag: p04Tag(0),
    }), 404);
    problem(await post(workPath, {
      kind: 'WORK', title: 'Mgr forbidden', durationMinutes: 30, technicianVisible: true, publicVisible: true,
    }, { web: manager, etag: workPub.etag }), 403);

    // TECHNICIAN logged in via STAFF_PWA session -> 403 across P04 endpoints
    const techPwa = await createStaffWithSession('TECHNICIAN', 'STAFF_PWA');
    problem(await read(`/pricing/cities/${primary.id}/rules?showcaseOnly=true`, { web: techPwa }), 403);
    problem(await read(policyPath, { web: techPwa }), 403);
    problem(await post(policyPath, policyBody, { web: techPwa, etag: p04Tag(0) }), 403);
    problem(await post(workPath, {
      kind: 'WORK', title: 'Tech forbidden', durationMinutes: 30, technicianVisible: true, publicVisible: true,
    }, { web: techPwa, etag: workPub.etag }), 403);

    // 5. readPricingInput() keeps exact v1 shape while readPricingInputV2() returns v2 policy & rules
    const priceStart = await dbInstant(4_000);
    check(await post(`/pricing/cities/${primary.id}/items/${workId}/price-versions`, {
      amountMinor: '123400',
      currency: 'RUB',
      sourceRef: 'review://p04-ext/fixed-price',
      validFrom: priceStart,
    }, { etag: p04Tag(0) }), 201);
    await waitAt(priceStart);
    await waitAt(replaceAt);

    const calcReq = {
      calculationId: randomUUID(),
      cityId: primary.id,
      cityVersionId: primary.versionId,
      tariffAt: priceStart,
      express: false,
      selections: [{ lineId: randomUUID(), itemId: workId, unit: 'visit', quantity: '1' }],
      adjustments: [],
      evidence: [],
      visibility: 'TECHNICIAN' as const,
    };

    const { v1Input, v2Input } = await runtimeTx(async (client) => {
      const v1 = await readPricingInput(client, calcReq);
      const v2 = await readPricingInputV2(client, {
        ...calcReq,
        masterMarkupBps: 1000,
        showcaseDiscountRuleIds: [discB],
        referralDiscountMinor: '30000',
        bonusWalletRedeemMinor: '5000',
      });
      return { v1Input: v1, v2Input: v2 };
    });

    expect(Object.keys(v1Input.policy)).not.toContain('maxMasterMarkupBps');
    expect(Object.keys(v1Input.policy)).not.toContain('referralRewardMode');
    expect(Object.keys(v1Input.rules[0] ?? {})).not.toContain('showcaseButtonEnabled');
    expect(calculatePricing(v1Input).totalMinor).toBe('123400');

    expect(v2Input.policy).toMatchObject({
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 3000,
      itemRoundingStepMinor: '10000',
      referralEnabled: true,
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '30000',
      referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });
    const loadedDiscB = v2Input.rules.find((r) => r.ruleId === discB);
    expect(loadedDiscB).toMatchObject({
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 5,
    });
    // 123400 * 1.10 = 135740 -> rounded to 10000 HALF_UP = 140000
    // minus showcase discB (25000) - referral (30000) - bonusWallet (5000) = 80000
    const v2Result = calculatePricingV2(v2Input);
    expect(v2Result.totalMinor).toBe('80000');
  }, 180_000);
});
