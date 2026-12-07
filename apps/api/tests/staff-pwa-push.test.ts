import 'reflect-metadata';
import { createECDH, createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { WEB_AUTH_HTTP_CONFIG, WEB_AUTH_SERVICE } from '../src/auth/web-auth.controller.js';
import { WebAuthService } from '../src/auth/web-auth.service.js';
import { StaffWebAuthGuard } from '../src/authz/authorization.guard.js';
import { AUTHORIZATION_SERVICE } from '../src/authz/authorization.resources.js';
import { AuthorizationService } from '../src/authz/authorization.service.js';
import { lockAccessPolicy } from '../src/authz/rbac-lock.js';
import type { AdmissionBinding } from '../src/infrastructure/admission/admission.js';
import { admittedPool } from '../src/infrastructure/admission/pool-guard.js';
import type { GuardedPool } from '../src/infrastructure/admission/pool-guard.js';
import { admitProcess, launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import type { ChildHandshake } from '../src/infrastructure/admission/process-admission.js';
import { signProof } from '../src/infrastructure/admission/proof.js';
import type { LaunchProofPayload } from '../src/infrastructure/admission/proof.js';
import { loadRuntimeAdmission, witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { holdWitness, releaseWitness } from '../src/infrastructure/admission/witness.js';
import { P07_HISTORY_MANIFEST_DIGEST, P07_PHYSICAL_CONTRACT_DIGEST } from '../src/infrastructure/database/p07-profile-catalog.js';
import { OUTBOX_MAX_ATTEMPTS } from '../src/infrastructure/outbox/outbox-store.js';
import { ConfigurationError } from '../src/runtime/config.js';
import { ProblemFilter } from '../src/runtime/problem.filter.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { hashPassword } from '../src/staff/password.js';
import {
  assertZeroPiiPushPayload,
  createStaffNotificationPort,
  loadStaffWebPushConfig,
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS,
  normalizePushKeys,
  PushValidationError,
  sendWebPush,
  STAFF_NOTIFICATION_DISPATCH_EVENT,
  STAFF_PUSH_CONFIG,
  StaffPushController,
  StaffPushPolicyError,
  StaffPushService,
  validatePushEndpoint,
} from '../src/staff-notifications/index.js';
import type { StaffPushPayloadV1, StaffWebPushConfig } from '../src/staff-notifications/index.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { createTestOutboxWorker } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://staff.fixlevelup.test';
const CSRF_SECRET = 'p'.repeat(32);
const THROTTLE_SECRET = 't'.repeat(32);

function generateP256KeyPair(): { readonly publicKey: string; readonly privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey();
  const rawPriv = ecdh.getPrivateKey();
  const priv = rawPriv.length === 32 ? rawPriv : Buffer.concat([Buffer.alloc(32 - rawPriv.length), rawPriv]);
  return {
    publicKey: pub.toString('base64url'),
    privateKey: priv.toString('base64url'),
  };
}

function generatePushClientKeys(): { readonly p256dh: string; readonly auth: string } {
  const { publicKey } = generateP256KeyPair();
  const auth = randomBytes(16).toString('base64url');
  return { p256dh: publicKey, auth };
}

async function createTestGuardedPool(
  migrator: Pool,
  database: string,
): Promise<{ pool: GuardedPool; release: () => Promise<void> }> {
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
        consumerKind: 'TEST',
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
      host: '127.0.0.1' as const,
      port: 55432,
      database,
      user: 'fixlevelup_runtime' as const,
      password: fixtureCredentials().runtime,
    };
    const admission = loadRuntimeAdmission(env, {
      database: { ...runtimeTarget, password: '' },
      requiredConsumer: 'TEST',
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
    const pool = admittedPool({ authorization, kind: 'TEST' }, runtimeTarget, { max: 4 });
    let released = false;
    return {
      pool,
      release: async () => {
        if (released) { return; }
        released = true;
        await pool.end().catch(() => undefined);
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

describe('STAFF-PWA Web Push unit policies (§3.1, §3.3)', () => {
  it('loadStaffWebPushConfig fails closed when enabled=0 with private key and validates VAPID keys', () => {
    const pair = generateP256KeyPair();

    expect(loadStaffWebPushConfig({})).toBeUndefined();
    expect(loadStaffWebPushConfig({ STAFF_WEB_PUSH_ENABLED: '0' })).toBeUndefined();

    expect(() =>
      loadStaffWebPushConfig({
        STAFF_WEB_PUSH_ENABLED: '0',
        STAFF_WEB_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadStaffWebPushConfig({ STAFF_WEB_PUSH_ENABLED: '2' }),
    ).toThrow(ConfigurationError);

    const cfg = loadStaffWebPushConfig({
      STAFF_WEB_PUSH_ENABLED: '1',
      STAFF_WEB_PUSH_VAPID_PUBLIC_KEY: `${pair.publicKey}=`,
      STAFF_WEB_PUSH_VAPID_PRIVATE_KEY: `${pair.privateKey}=`,
      STAFF_WEB_PUSH_SUBJECT: 'mailto:ops@fixlevelup.ru',
    });
    expect(cfg).toEqual({
      enabled: true,
      vapidPublicKey: pair.publicKey,
      vapidPrivateKey: pair.privateKey,
      subject: 'mailto:ops@fixlevelup.ru',
    });

    const cfgHttps = loadStaffWebPushConfig({
      STAFF_WEB_PUSH_ENABLED: '1',
      STAFF_WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
      STAFF_WEB_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
      STAFF_WEB_PUSH_SUBJECT: 'https://staff.fixlevelup.ru',
    });
    expect(cfgHttps?.subject).toBe('https://staff.fixlevelup.ru');

    const badPublic = Buffer.concat([Buffer.from([0x02]), randomBytes(64)]).toString('base64url');
    expect(() =>
      loadStaffWebPushConfig({
        STAFF_WEB_PUSH_ENABLED: '1',
        STAFF_WEB_PUSH_VAPID_PUBLIC_KEY: badPublic,
        STAFF_WEB_PUSH_VAPID_PRIVATE_KEY: pair.privateKey,
        STAFF_WEB_PUSH_SUBJECT: 'mailto:ops@fixlevelup.ru',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadStaffWebPushConfig({
        STAFF_WEB_PUSH_ENABLED: '1',
        STAFF_WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
        STAFF_WEB_PUSH_VAPID_PRIVATE_KEY: randomBytes(16).toString('base64url'),
        STAFF_WEB_PUSH_SUBJECT: 'http://insecure.example.ru',
      }),
    ).toThrow(ConfigurationError);
  });

  it('assertZeroPiiPushPayload enforces closed 5-key schema and rejects PII / bad refs / bad paths', () => {
    const valid: StaffPushPayloadV1 = {
      schemaVersion: 1,
      eventType: 'NEW_ASSIGNMENT',
      entityRef: 'REQ_2026-001',
      targetPath: '/staff/master',
      issuedAt: '2026-12-06T20:00:00.000Z',
    };
    expect(() => { assertZeroPiiPushPayload(valid); }).not.toThrow();

    for (const extra of [
      { phone: '+79991112233' },
      { address: 'ул. Ленина, 1' },
      { clientName: 'Иван' },
      { extra: 'x' },
    ]) {
      let caught: unknown;
      try {
        assertZeroPiiPushPayload({ ...valid, ...extra });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StaffPushPolicyError);
      expect((caught as StaffPushPolicyError).code).toBe('PUSH_PAYLOAD_POLICY_VIOLATION');
    }

    for (const invalid of [
      { ...valid, entityRef: 'bad ref with spaces' },
      { ...valid, entityRef: '' },
      { ...valid, entityRef: 'x'.repeat(41) },
      { ...valid, targetPath: 'https://evil.example/staff' },
      { ...valid, targetPath: '/public/leak' },
      { ...valid, targetPath: '/staff?phone=123' },
      { ...valid, schemaVersion: 2 },
      { ...valid, eventType: 'UNKNOWN_EVENT' },
      { ...valid, issuedAt: '2026-12-06T20:00:00+03:00' },
    ]) {
      expect(() => { assertZeroPiiPushPayload(invalid); }).toThrow(StaffPushPolicyError);
    }
  });

  it('normalizePushKeys accepts padded/unpadded valid 65B 0x04 p256dh and 16B auth and rejects invalid keys', () => {
    const keys = generatePushClientKeys();
    const unpadded = normalizePushKeys(keys);
    expect(unpadded.p256dh).toHaveLength(87);
    expect(unpadded.auth).toHaveLength(22);
    expect(unpadded.p256dhBytes).toHaveLength(65);
    expect(unpadded.p256dhBytes[0]).toBe(0x04);
    expect(unpadded.authBytes).toHaveLength(16);

    const padded = normalizePushKeys({
      p256dh: `${keys.p256dh}=`,
      auth: `${keys.auth}==`,
    });
    expect(padded.p256dh).toBe(unpadded.p256dh);
    expect(padded.auth).toBe(unpadded.auth);

    const compressed = Buffer.concat([Buffer.from([0x02]), randomBytes(64)]).toString('base64url');
    expect(() => normalizePushKeys({ p256dh: compressed, auth: keys.auth })).toThrow(PushValidationError);
    const invalidPoint = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]).toString('base64url');
    expect(() => normalizePushKeys({ p256dh: invalidPoint, auth: keys.auth })).toThrow(PushValidationError);
    expect(() => normalizePushKeys({ p256dh: randomBytes(32).toString('base64url'), auth: keys.auth })).toThrow(PushValidationError);
    expect(() => normalizePushKeys({ p256dh: keys.p256dh, auth: randomBytes(15).toString('base64url') })).toThrow(PushValidationError);
  });

  it('validatePushEndpoint rejects http:// and private/loopback IPs unless test loopback override is enabled', () => {
    expect(validatePushEndpoint('https://push.example.test/v1/sub/abc')).toBe('https://push.example.test/v1/sub/abc');

    for (const bad of [
      'http://push.example.test/v1/sub/abc',
      'https://user:pass@push.example.test/sub',
      'https://10.0.0.5/sub',
      'https://172.16.0.1/sub',
      'https://192.168.1.10/sub',
      'https://169.254.169.254/latest',
      'https://[fc00::1]/sub',
      'https://[fe80::1]/sub',
      'https://127.0.0.1:8443/sub',
      'https://localhost:8443/sub',
      'https://localhost.:8443/sub',
      'https://sub.localhost./sub',
      'https://[::1]:8443/sub',
      'https://[::127.0.0.1]/sub',
      'https://[::7f00:1]/sub',
      'https://[64:ff9b::127.0.0.1]/sub',
      'https://[ff02::1]/sub',
      'https://100.64.0.1/sub',
      'https://198.18.0.1/sub',
      'https://224.0.0.1/sub',
      'https://255.255.255.255/sub',
      'https://[2002:7f00:1::]/sub',
      'https://[2002:a9fe:a9fe::]/sub',
      'https://[64:ff9b:1::1]/sub',
      'https://[fec0::1]/sub',
      'https://[2001:db8::1]/sub',
    ]) {
      expect(() => validatePushEndpoint(bad, false)).toThrow(PushValidationError);
    }

    expect(validatePushEndpoint('https://127.0.0.1:8443/sub', true)).toBe('https://127.0.0.1:8443/sub');
    expect(validatePushEndpoint('https://localhost:8443/sub', true)).toBe('https://localhost:8443/sub');
    expect(validatePushEndpoint('https://[::1]:8443/sub', true)).toBe('https://[::1]:8443/sub');
    expect(() => validatePushEndpoint('https://10.0.0.5/sub', true)).toThrow(PushValidationError);
  });

  it('sendWebPush blocks DNS rebinding and private resolved IPs before opening a connection', async () => {
    const pair = generateP256KeyPair();
    const keys = generatePushClientKeys();
    const config: StaffWebPushConfig = {
      enabled: true,
      vapidPublicKey: pair.publicKey,
      vapidPrivateKey: pair.privateKey,
      subject: 'mailto:ssrf-test@fixlevelup.ru',
    };
    const payload: StaffPushPayloadV1 = {
      schemaVersion: 1,
      eventType: 'SYSTEM_TEST',
      entityRef: 'SUB-SSRF',
      targetPath: '/staff/profile/notifications',
      issuedAt: '2026-12-06T20:00:00.000Z',
    };

    const badDnsCases: ReadonlyArray<readonly { readonly address: string; readonly family: 4 | 6 }[]> = [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '169.254.169.254', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: '2002:7f00:1::', family: 6 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      [],
    ];

    for (const records of badDnsCases) {
      const res = await sendWebPush({
        endpoint: 'https://rebind.push.example.test/v1/sub',
        p256dh: keys.p256dh,
        authSecret: keys.auth,
        payload,
        config,
        lookupImpl: () => Promise.resolve(records),
      });
      expect(res).toEqual({
        outcome: 'PERMANENT_FAIL',
        httpStatus: null,
        errorCode: 'PUSH_ENDPOINT_DISALLOWED',
      });
    }
  });
});

p07DatabaseIntegration('STAFF-PWA Web Push HTTP, DB & OutboxWorker (§3.2, §3.4)', () => {
  let fixture: P07Fixture;
  let closeFixture: (() => Promise<void>) | undefined;
  let guarded: { pool: GuardedPool; release: () => Promise<void> };
  let releaseGuarded: (() => Promise<void>) | undefined;
  let webAuth: WebAuthService;
  let server: Server;
  let closeApp: (() => Promise<void>) | undefined;
  let pushConfig: StaffWebPushConfig;

  let techStaffId: string;
  let techLogin: string;
  let techPassword: string;
  let techCookie: string;
  let techCsrf: string;
  let techSessionId: string;

  beforeAll(async () => {
    fixture = await startP07Database();
    closeFixture = () => fixture.close();
    guarded = await createTestGuardedPool(fixture.migrator, fixture.database);
    releaseGuarded = () => guarded.release();
    const pair = generateP256KeyPair();
    pushConfig = {
      enabled: true,
      vapidPublicKey: pair.publicKey,
      vapidPrivateKey: pair.privateKey,
      subject: 'mailto:push-test@fixlevelup.ru',
    };

    techStaffId = randomUUID();
    techLogin = `tech-${techStaffId.slice(0, 8)}`;
    techPassword = `Tech-Pass-${randomBytes(8).toString('hex')}!`;
    const pwHash = await hashPassword(techPassword);

    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'TECHNICIAN', 'ACTIVE', 0, 'Push Tech')`,
        [techStaffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $2, $3)`,
        [techStaffId, techLogin, pwHash],
      );
      await client.query(
        `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
         SELECT $1::uuid, $2::uuid, r.id, $3::uuid
           FROM foundation.roles r
          WHERE r.role_type = 'SYSTEM' AND r.code = 'TECHNICIAN' AND r.status = 'ACTIVE'`,
        [randomUUID(), techStaffId, fixture.staffId],
      );
    });

    webAuth = new WebAuthService(guarded.pool, { throttleSecret: THROTTLE_SECRET });
    const authz = new AuthorizationService(guarded.pool);

    const moduleRef = await Test.createTestingModule({
      controllers: [StaffPushController],
      providers: [
        StaffPushService,
        StaffWebAuthGuard,
        { provide: STAFF_PUSH_CONFIG, useValue: pushConfig },
        { provide: WEB_AUTH_SERVICE, useValue: webAuth },
        { provide: WEB_AUTH_HTTP_CONFIG, useValue: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        { provide: AUTHORIZATION_SERVICE, useValue: authz },
      ],
    }).compile();

    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
    app.use(boundedJson);
    app.useGlobalFilters(new ProblemFilter(new SafeLogger('api')));
    await app.init();
    server = app.getHttpServer() as Server;
    closeApp = () => app.close();

    const session = await webAuth.login(techLogin, techPassword, '127.0.0.1', {
      channel: 'STAFF_PWA',
      deviceLabel: 'Tech Pixel',
    });
    if (!session.sessionId) {
      throw new Error('Expected sessionId');
    }
    techSessionId = session.sessionId;
    techCookie = `${SESSION_COOKIE_NAME}=${session.token}`;
    techCsrf = staffSessionCsrf(session.token, CSRF_SECRET);
  }, 120_000);

  afterAll(async () => {
    try {
      await closeApp?.();
    } finally {
      try {
        await releaseGuarded?.();
      } finally {
        await closeFixture?.();
      }
    }
  }, 120_000);

  it('handles config, subscribe, zero-secret GET, no-op re-subscribe, replace-on-rotate, max 10 limit, DELETE, and 3/5m test throttle', async () => {
    const cfgRes = await request(server)
      .get('/api/v1/staff/push-subscriptions/config')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie);
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.headers['cache-control']).toBe('no-store');
    expect((cfgRes.body as { data: unknown }).data).toEqual({
      enabled: true,
      vapidPublicKey: pushConfig.vapidPublicKey,
    });

    const endpoint1 = 'https://push.example.test/sub/device-1';
    const keys1 = generatePushClientKeys();

    const createRes = await request(server)
      .post('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ endpoint: endpoint1, keys: keys1, deviceLabel: 'Phone A' });
    expect(createRes.status).toBe(201);
    const sub1 = (createRes.body as { data: Record<string, unknown> }).data;
    expect(sub1).toMatchObject({
      sessionId: techSessionId,
      deviceLabel: 'Phone A',
      lastDeliveredAt: null,
      isCurrentSession: true,
    });
    const sub1Id = String(sub1['id']);

    // GET never returns endpoint, p256dh, or auth_secret
    const listRes = await request(server)
      .get('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie);
    expect(listRes.status).toBe(200);
    const listBody = listRes.body as { data: { items: Array<Record<string, unknown>> } };
    expect(listBody.data.items).toHaveLength(1);
    const serialized = JSON.stringify(listBody);
    expect(serialized).not.toContain(endpoint1);
    expect(serialized).not.toContain(keys1.p256dh);
    expect(serialized).not.toContain(keys1.auth);
    expect(Object.keys(listBody.data.items[0] ?? {}).sort()).toEqual([
      'createdAt',
      'deviceLabel',
      'id',
      'isCurrentSession',
      'lastDeliveredAt',
      'sessionId',
    ]);

    // Re-subscribing same endpoint with identical (sessionId, p256dh, auth) is a no-op (200)
    const noopRes = await request(server)
      .post('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ endpoint: endpoint1, keys: { p256dh: `${keys1.p256dh}=`, auth: `${keys1.auth}==` }, deviceLabel: 'Duplicate label' });
    expect(noopRes.status).toBe(200);
    expect((noopRes.body as { data: unknown }).data).toEqual(sub1);

    // Rotating keys revokes old row (REVOKED/REPLACED) and inserts new ACTIVE row
    const keysRotated = generatePushClientKeys();
    const rotateRes = await request(server)
      .post('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ endpoint: endpoint1, keys: keysRotated, deviceLabel: 'Phone A rotated' });
    expect(rotateRes.status).toBe(201);
    const sub2Id = (rotateRes.body as { data: { id: string } }).data.id;
    expect(sub2Id).not.toBe(sub1Id);

    const { rows: [oldRow] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      `SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1::uuid`,
      [sub1Id],
    );
    expect(oldRow).toEqual({ state: 'REVOKED', revoked_reason: 'REPLACED' });

    // Rotating session on same endpoint & keys also revokes old row (REVOKED/REPLACED)
    const session2 = await webAuth.login(techLogin, techPassword, '127.0.0.1', {
      channel: 'STAFF_PWA',
      deviceLabel: 'Tech Second Session',
    });
    const session2Cookie = `${SESSION_COOKIE_NAME}=${session2.token}`;
    const session2Csrf = staffSessionCsrf(session2.token, CSRF_SECRET);

    const rotateSessionRes = await request(server)
      .post('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', session2Cookie)
      .set('X-CSRF-Token', session2Csrf)
      .send({ endpoint: endpoint1, keys: keysRotated });
    expect(rotateSessionRes.status).toBe(201);
    const sub3Id = (rotateSessionRes.body as { data: { id: string; sessionId: string } }).data.id;
    expect(sub3Id).not.toBe(sub2Id);
    const { rows: [sub2Row] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      `SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1::uuid`,
      [sub2Id],
    );
    expect(sub2Row).toEqual({ state: 'REVOKED', revoked_reason: 'REPLACED' });

    // Test endpoint throttle: 3/5m allowed (202), 4th -> 429 RATE_LIMITED
    for (let i = 0; i < 3; i += 1) {
      const testRes = await request(server)
        .post(`/api/v1/staff/push-subscriptions/${sub3Id}/test`)
        .set('Origin', ORIGIN)
        .set('Cookie', techCookie)
        .set('X-CSRF-Token', techCsrf)
        .send({});
      expect(testRes.status).toBe(202);
      const body = testRes.body as { data: { queued: boolean; eventId: string } };
      expect(body.data.queued).toBe(true);

      const { rows: [ev] } = await fixture.migrator.query<{ event_type: string; payload: Record<string, unknown> }>(
        `SELECT event_type, payload FROM foundation.outbox_events WHERE event_id = $1::uuid`,
        [body.data.eventId],
      );
      expect(ev?.event_type).toBe(STAFF_NOTIFICATION_DISPATCH_EVENT);
      expect(ev?.payload).toMatchObject({
        recipientStaffId: techStaffId,
        eventType: 'SYSTEM_TEST',
        targetPath: '/staff/profile/notifications',
        mirrorToMessenger: false,
      });
    }

    const throttledRes = await request(server)
      .post(`/api/v1/staff/push-subscriptions/${sub3Id}/test`)
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({});
    expect(throttledRes.status).toBe(429);
    expect((throttledRes.body as { code: string }).code).toBe('RATE_LIMITED');

    // Enforce max 10 active subscriptions (409 PUSH_SUBSCRIPTION_LIMIT)
    const extraIds: string[] = [];
    for (let i = 2; i <= MAX_ACTIVE_PUSH_SUBSCRIPTIONS; i += 1) {
      const r = await request(server)
        .post('/api/v1/staff/push-subscriptions')
        .set('Origin', ORIGIN)
        .set('Cookie', techCookie)
        .set('X-CSRF-Token', techCsrf)
        .send({ endpoint: `https://push.example.test/sub/extra-${String(i)}`, keys: generatePushClientKeys() });
      expect(r.status).toBe(201);
      extraIds.push((r.body as { data: { id: string } }).data.id);
    }

    const overLimitRes = await request(server)
      .post('/api/v1/staff/push-subscriptions')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ endpoint: 'https://push.example.test/sub/over-limit', keys: generatePushClientKeys() });
    expect(overLimitRes.status).toBe(409);
    expect((overLimitRes.body as { code: string }).code).toBe('PUSH_SUBSCRIPTION_LIMIT');

    // DELETE marks REVOKED/USER_UNSUBSCRIBED and frees a slot
    const delRes = await request(server)
      .delete(`/api/v1/staff/push-subscriptions/${sub3Id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf);
    expect(delRes.status).toBe(204);

    const { rows: [deletedRow] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
      `SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1::uuid`,
      [sub3Id],
    );
    expect(deletedRow).toEqual({ state: 'REVOKED', revoked_reason: 'USER_UNSUBSCRIBED' });

    // Clean up active subscriptions and outbox events before OutboxWorker tests
    try {
      for (const id of extraIds) {
        await request(server)
          .delete(`/api/v1/staff/push-subscriptions/${id}`)
          .set('Origin', ORIGIN)
          .set('Cookie', techCookie)
          .set('X-CSRF-Token', techCsrf)
          .expect(204);
      }
    } finally {
      await fixture.migrator.query(
        `UPDATE foundation.staff_push_subscriptions
            SET state = 'REVOKED', revoked_at = clock_timestamp(), revoked_reason = 'USER_UNSUBSCRIBED'
          WHERE staff_id = $1::uuid AND state = 'ACTIVE'`,
        [techStaffId],
      );
      await fixture.migrator.query(
        `DELETE FROM foundation.outbox_events WHERE event_type = $1`,
        [STAFF_NOTIFICATION_DISPATCH_EVENT],
      );
    }
  }, 120_000);

  it('delivers via OutboxWorker: 201 SENT, 404/410 PERMANENT_FAIL+auto-revoke, 500 retry->SENT or RETRYABLE_FAIL, zero delivery after session revoke or staff deactivation', async () => {
    const insertSub = async (endpoint: string, sessionId = techSessionId): Promise<string> => {
      const id = randomUUID();
      const keys = generatePushClientKeys();
      const sha = createHash('sha256').update(endpoint, 'utf8').digest('hex');
      await fixture.migrator.query(
        `INSERT INTO foundation.staff_push_subscriptions
           (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, state)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::char(64), $6::text, $7::text, 'ACTIVE')`,
        [id, techStaffId, sessionId, endpoint, sha, keys.p256dh, keys.auth],
      );
      return id;
    };

    const enqueueEvent = async (staffId = techStaffId): Promise<string> => {
      const eventId = randomUUID();
      await fixture.migrator.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, $3::text, $4::jsonb)`,
        [
          randomUUID(),
          eventId,
          STAFF_NOTIFICATION_DISPATCH_EVENT,
          JSON.stringify({
            recipientStaffId: staffId,
            eventType: 'NEW_ASSIGNMENT',
            entityRef: 'REQ-42',
            targetPath: '/staff/master',
            mirrorToMessenger: false,
          }),
        ],
      );
      return eventId;
    };

    let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = () =>
      Promise.resolve(new Response(null, { status: 201 }));
    const fetchCalls: Array<{ url: string; headers: Headers; bodyBytes: number }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const bodyBytes = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
      fetchCalls.push({ url, headers, bodyBytes });
      return fetchHandler(url, init);
    };

    const worker = createTestOutboxWorker(fixture.runtime, {
      notifications: createStaffNotificationPort({
        pushConfig,
        fetchImpl,
        allowTestLoopback: true,
      }),
    });

    try {
      // 1) 201 -> SENT + last_delivered_at updated
      const subSentId = await insertSub('https://127.0.0.1:8443/push/ok');
      const ev1 = await enqueueEvent();
      await worker.runOnce();

      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.headers.get('authorization')).toMatch(/^vapid t=[^,]+, k=/);
      expect(fetchCalls[0]?.headers.get('content-encoding')).toBe('aes128gcm');
      expect(fetchCalls[0]?.headers.get('ttl')).toBe('3600');
      expect(fetchCalls[0]?.bodyBytes).toBeGreaterThan(80);

      const { rows: [d1] } = await fixture.migrator.query<{ status: string; http_status: number }>(
        `SELECT status, http_status FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid AND target_id = $2::uuid`,
        [ev1, subSentId],
      );
      expect(d1).toEqual({ status: 'SENT', http_status: 201 });

      const { rows: [subSentRow] } = await fixture.migrator.query<{ last_delivered_at: Date | null }>(
        `SELECT last_delivered_at FROM foundation.staff_push_subscriptions WHERE id = $1::uuid`,
        [subSentId],
      );
      expect(subSentRow?.last_delivered_at).not.toBeNull();

      // 2) 404 & 410 -> PERMANENT_FAIL + auto-revoked ENDPOINT_GONE
      for (const goneStatus of [404, 410] as const) {
        const subGoneId = await insertSub(`https://127.0.0.1:8443/push/gone-${String(goneStatus)}`);
        let inFlight = 0;
        let maxInFlight = 0;
        fetchHandler = async (url) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise<void>((resolve) => setImmediate(resolve));
          inFlight -= 1;
          return new Response(null, { status: url.includes(`gone-${String(goneStatus)}`) ? goneStatus : 201 });
        };
        const evGone = await enqueueEvent();
        await worker.runOnce();
        expect(maxInFlight).toBe(2);

        const { rows: [delRow] } = await fixture.migrator.query<{ status: string; http_status: number }>(
          `SELECT status, http_status FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid AND target_id = $2::uuid`,
          [evGone, subGoneId],
        );
        expect(delRow).toEqual({ status: 'PERMANENT_FAIL', http_status: goneStatus });

        const { rows: [subGoneRow] } = await fixture.migrator.query<{ state: string; revoked_reason: string | null }>(
          `SELECT state, revoked_reason FROM foundation.staff_push_subscriptions WHERE id = $1::uuid`,
          [subGoneId],
        );
        expect(subGoneRow).toEqual({ state: 'REVOKED', revoked_reason: 'ENDPOINT_GONE' });
      }

      // 3) 500 on attempt 1 -> 201 on attempt 2 => SENT
      let attemptCounter = 0;
      fetchHandler = () => {
        attemptCounter += 1;
        return Promise.resolve(new Response(null, { status: attemptCounter === 1 ? 500 : 201 }));
      };
      const evRetryOk = await enqueueEvent();
      await worker.runOnce();
      const { rows: [afterAttempt1] } = await fixture.migrator.query<{ status: string; attempt_count: number }>(
        `SELECT status, attempt_count FROM foundation.outbox_events WHERE event_id = $1::uuid`,
        [evRetryOk],
      );
      expect(afterAttempt1).toEqual({ status: 'PENDING', attempt_count: 1 });

      await fixture.migrator.query(
        `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() WHERE event_id = $1::uuid`,
        [evRetryOk],
      );
      await worker.runOnce();
      const { rows: [afterAttempt2] } = await fixture.migrator.query<{ status: string }>(
        `SELECT status FROM foundation.outbox_events WHERE event_id = $1::uuid`,
        [evRetryOk],
      );
      expect(afterAttempt2?.status).toBe('EXPANDED');
      const { rows: [dRetryOk] } = await fixture.migrator.query<{ status: string; http_status: number }>(
        `SELECT status, http_status FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid AND target_id = $2::uuid`,
        [evRetryOk, subSentId],
      );
      expect(dRetryOk).toEqual({ status: 'SENT', http_status: 201 });

      // 4) 500 on all OUTBOX_MAX_ATTEMPTS (3) -> RETRYABLE_FAIL recorded & outbox FAILED
      fetchHandler = () => Promise.resolve(new Response(null, { status: 500 }));
      const evExhausted = await enqueueEvent();
      for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 1) {
          await fixture.migrator.query(
            `UPDATE foundation.outbox_events SET next_attempt_at = clock_timestamp() WHERE event_id = $1::uuid`,
            [evExhausted],
          );
        }
        await worker.runOnce();
      }
      const { rows: [evExhaustedRow] } = await fixture.migrator.query<{ status: string; attempt_count: number; last_error_code: string | null }>(
        `SELECT status, attempt_count, last_error_code FROM foundation.outbox_events WHERE event_id = $1::uuid`,
        [evExhausted],
      );
      expect(evExhaustedRow).toEqual({
        status: 'FAILED',
        attempt_count: OUTBOX_MAX_ATTEMPTS,
        last_error_code: 'ATTEMPTS_EXHAUSTED',
      });
      const { rows: [dExhausted] } = await fixture.migrator.query<{ status: string; http_status: number }>(
        `SELECT status, http_status FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid AND target_id = $2::uuid`,
        [evExhausted, subSentId],
      );
      expect(dExhausted).toEqual({ status: 'RETRYABLE_FAIL', http_status: 500 });

      // 5) Revoked session -> zero push deliveries
      const callsBeforeRevoke = fetchCalls.length;
      await fixture.migrator.query(
        `UPDATE foundation.web_sessions SET revoked_at = clock_timestamp() WHERE id = $1::uuid`,
        [techSessionId],
      );
      const evRevokedSession = await enqueueEvent();
      await worker.runOnce();
      expect(fetchCalls).toHaveLength(callsBeforeRevoke);
      const { rows: revSessionDeliveries } = await fixture.migrator.query(
        `SELECT id FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid`,
        [evRevokedSession],
      );
      expect(revSessionDeliveries).toHaveLength(0);

      // 6) Deactivated staff with an otherwise-active session -> zero push deliveries
      const activeStaffId = randomUUID();
      const activeSessionId = randomUUID();
      await fixture.basis(async (client) => {
        await client.query(
          `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
           VALUES ($1, 'TECHNICIAN', 'ACTIVE', 0, 'Deactivated Tech')`,
          [activeStaffId],
        );
        await client.query(
          `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id)
           VALUES ($1, $2, '00000000-0000-4000-8000-000000000001'::uuid)`,
          [randomUUID(), activeStaffId],
        );
        await client.query(
          `UPDATE foundation.staff SET employment_state = 'INACTIVE' WHERE id = $1::uuid`,
          [activeStaffId],
        );
        await client.query(
          `INSERT INTO foundation.web_sessions
             (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
           VALUES ($1, $2, $3, 0, now() + interval '1 day', now() + interval '30 days', 'STAFF_PWA')`,
          [activeSessionId, activeStaffId, createHash('sha256').update(randomBytes(32)).digest('hex')],
        );
        const ep = 'https://127.0.0.1:8443/push/deactivated';
        const keys = generatePushClientKeys();
        await client.query(
          `INSERT INTO foundation.staff_push_subscriptions
             (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE')`,
          [
            randomUUID(),
            activeStaffId,
            activeSessionId,
            ep,
            createHash('sha256').update(ep, 'utf8').digest('hex'),
            keys.p256dh,
            keys.auth,
          ],
        );
      });
      const callsBeforeDeactivated = fetchCalls.length;
      const evDeactivated = await enqueueEvent(activeStaffId);
      await worker.runOnce();
      expect(fetchCalls).toHaveLength(callsBeforeDeactivated);
      const { rows: deactivatedDeliveries } = await fixture.migrator.query(
        `SELECT id FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid`,
        [evDeactivated],
      );
      expect(deactivatedDeliveries).toHaveLength(0);
    } finally {
      await worker.stop();
    }
  }, 120_000);
});
