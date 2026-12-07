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
import type { MaxFetchLike } from '../src/channels/max/max.client.js';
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
import { ProblemFilter } from '../src/runtime/problem.filter.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { hashPassword } from '../src/staff/password.js';
import {
  createMaxAlertChannelBindingPort,
  createMaxMirrorSender,
  createStaffAlertBridgeTModule,
  loadMaxAlertConnectionsFromEnv,
  tryConsumeStaffAlertLinkFromMax,
} from '../src/staff-notifications/alert-channels-bridge/max-alert-bridge.js';
import type { MaxAlertBridgeConnectionSpec } from '../src/staff-notifications/alert-channels-bridge/max-alert-bridge.js';
import {
  createStaffNotificationPort,
  STAFF_NOTIFICATION_DISPATCH_EVENT,
  StaffAlertChannelsController,
  StaffAlertChannelsService,
} from '../src/staff-notifications/index.js';
import type { StaffMirrorSenderPort, StaffWebPushConfig } from '../src/staff-notifications/index.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { createTestOutboxWorker } from './p07-05-test-helpers.js';
import { createConnection, p07DatabaseIntegration, seedConnectionControls, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://staff.fixlevelup.test';
const CSRF_SECRET = 'a'.repeat(32);
const THROTTLE_SECRET = 'b'.repeat(32);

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

p07DatabaseIntegration('STAFF-PWA alert channels MAX/VK & MAX_MIRROR isolation (§4, §7)', () => {
  let fixture: P07Fixture;
  let closeFixture: (() => Promise<void>) | undefined;
  let guarded: { pool: GuardedPool; release: () => Promise<void> };
  let releaseGuarded: (() => Promise<void>) | undefined;
  let webAuth: WebAuthService;
  let authz: AuthorizationService;
  let maxConnId: string;
  let maxBridgeSpec: MaxAlertBridgeConnectionSpec;

  let techStaffId: string;
  let techSessionId: string;
  let techCookie: string;
  let techCsrf: string;

  let serverWithBridge: Server;
  let closeAppWithBridge: (() => Promise<void>) | undefined;
  let serverWithoutBridge: Server;
  let closeAppWithoutBridge: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixture = await startP07Database();
    closeFixture = () => fixture.close();
    guarded = await createTestGuardedPool(fixture.migrator, fixture.database);
    releaseGuarded = () => guarded.release();

    const maxConn = await createConnection(fixture.migrator, { provider: 'MAX', environment: 'SYNTHETIC' });
    maxConnId = maxConn.id;
    await fixture.basis(async (client) => {
      await seedConnectionControls(client, maxConnId);
    });
    maxBridgeSpec = {
      connectionId: maxConnId,
      environment: 'SYNTHETIC',
      accessToken: 'max-test-token',
      botUsername: 'fixlevelup_test_bot',
    };

    techStaffId = randomUUID();
    const login = `alert-tech-${techStaffId.slice(0, 8)}`;
    const password = `Alert-Pass-${randomBytes(8).toString('hex')}!`;
    const pwHash = await hashPassword(password);

    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'TECHNICIAN', 'ACTIVE', 0, 'Alert Tech')`,
        [techStaffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $2, $3)`,
        [techStaffId, login, pwHash],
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
    authz = new AuthorizationService(guarded.pool);

    const bindingPort = createMaxAlertChannelBindingPort([maxBridgeSpec]);
    const modBridge = await Test.createTestingModule({
      imports: [createStaffAlertBridgeTModule(bindingPort)],
      controllers: [StaffAlertChannelsController],
      providers: [
        StaffAlertChannelsService,
        StaffWebAuthGuard,
        { provide: WEB_AUTH_SERVICE, useValue: webAuth },
        { provide: WEB_AUTH_HTTP_CONFIG, useValue: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        { provide: AUTHORIZATION_SERVICE, useValue: authz },
      ],
    }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const appBridge = modBridge.createNestApplication({ logger: false, bodyParser: false });
    appBridge.use(boundedJson);
    appBridge.useGlobalFilters(new ProblemFilter(new SafeLogger('api')));
    await appBridge.init();
    serverWithBridge = appBridge.getHttpServer() as Server;
    closeAppWithBridge = () => appBridge.close();

    const modNoBridge = await Test.createTestingModule({
      controllers: [StaffAlertChannelsController],
      providers: [
        StaffAlertChannelsService,
        StaffWebAuthGuard,
        { provide: WEB_AUTH_SERVICE, useValue: webAuth },
        { provide: WEB_AUTH_HTTP_CONFIG, useValue: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        { provide: AUTHORIZATION_SERVICE, useValue: authz },
      ],
    }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const appNoBridge = modNoBridge.createNestApplication({ logger: false, bodyParser: false });
    appNoBridge.use(boundedJson);
    appNoBridge.useGlobalFilters(new ProblemFilter(new SafeLogger('api')));
    await appNoBridge.init();
    serverWithoutBridge = appNoBridge.getHttpServer() as Server;
    closeAppWithoutBridge = () => appNoBridge.close();

    const session = await webAuth.login(login, password, '127.0.0.1', {
      channel: 'STAFF_PWA',
      deviceLabel: 'Alert Phone',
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
      await closeAppWithBridge?.();
    } finally {
      try {
        await closeAppWithoutBridge?.();
      } finally {
        try {
          await releaseGuarded?.();
        } finally {
          await closeFixture?.();
        }
      }
    }
  }, 120_000);

  it('lists MAX available (VK unavailable), rejects VK with 503 NOT_READY, and fails closed without bridge', async () => {
    const res = await request(serverWithBridge)
      .get('/api/v1/staff/alert-channels')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((res.body as { data: unknown }).data).toEqual({
      items: [
        {
          provider: 'MAX',
          available: true,
          linked: false,
          enabled: false,
          linkedAt: null,
          maskedSubject: null,
        },
        {
          provider: 'VK',
          available: false,
          linked: false,
          enabled: false,
          linkedAt: null,
          maskedSubject: null,
        },
      ],
    });

    const vkToken = await request(serverWithBridge)
      .post('/api/v1/staff/alert-channels/VK/link-tokens')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({});
    expect(vkToken.status).toBe(503);
    expect((vkToken.body as { code: string }).code).toBe('NOT_READY');

    // Without AlertChannelBindingPort (R mode), both MAX and VK are unavailable and return 503 NOT_READY
    const noBridgeList = await request(serverWithoutBridge)
      .get('/api/v1/staff/alert-channels')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie);
    expect(noBridgeList.status).toBe(200);
    expect((noBridgeList.body as { data: { items: Array<{ available: boolean }> } }).data.items).toEqual([
      expect.objectContaining({ provider: 'MAX', available: false }),
      expect.objectContaining({ provider: 'VK', available: false }),
    ]);

    const noBridgeToken = await request(serverWithoutBridge)
      .post('/api/v1/staff/alert-channels/MAX/link-tokens')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({});
    expect(noBridgeToken.status).toBe(503);
    expect((noBridgeToken.body as { code: string }).code).toBe('NOT_READY');
  }, 120_000);

  it('issues FLS-XXXX-XXXX (sha256, 10m TTL, clean deep link), revokes prior unused tokens, throttles 5/15m, consumes once without client/session artifacts, and supports PATCH/DELETE', async () => {
    const tokensIssued: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const tokenRes = await request(serverWithBridge)
        .post('/api/v1/staff/alert-channels/MAX/link-tokens')
        .set('Origin', ORIGIN)
        .set('Cookie', techCookie)
        .set('X-CSRF-Token', techCsrf)
        .send({});
      expect(tokenRes.status).toBe(201);
      expect(tokenRes.headers['cache-control']).toBe('no-store');
      const data = (tokenRes.body as { data: { code: string; expiresAt: string; botDeepLink: string } }).data;
      expect(data.code).toMatch(/^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(data.botDeepLink).toBe('https://max.ru/fixlevelup_test_bot');
      expect(data.botDeepLink).not.toContain('?start=');
      tokensIssued.push(data.code);
    }

    // 6th call within 15m hits 429 RATE_LIMITED
    const throttled = await request(serverWithBridge)
      .post('/api/v1/staff/alert-channels/MAX/link-tokens')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({});
    expect(throttled.status).toBe(429);
    expect((throttled.body as { code: string }).code).toBe('RATE_LIMITED');

    // Prior unused tokens were revoked; only the latest token is ISSUED with sha256 hash & 10m TTL
    const latestCode = tokensIssued[tokensIssued.length - 1] ?? '';
    const latestHash = createHash('sha256').update(latestCode, 'utf8').digest('hex');
    const firstHash = createHash('sha256').update(tokensIssued[0] ?? '', 'utf8').digest('hex');

    const { rows: tokenRows } = await fixture.migrator.query<{
      code_hash: string;
      state: string;
      ttl_seconds: number;
    }>(
      `SELECT code_hash, state, extract(epoch FROM (expires_at - created_at))::integer AS ttl_seconds
         FROM foundation.staff_channel_alert_link_tokens
        WHERE staff_id = $1::uuid AND provider = 'MAX'`,
      [techStaffId],
    );
    expect(tokenRows).toHaveLength(5);
    const firstRow = tokenRows.find((r) => r.code_hash === firstHash);
    const latestRow = tokenRows.find((r) => r.code_hash === latestHash);
    expect(firstRow?.state).toBe('REVOKED');
    expect(latestRow?.state).toBe('ISSUED');
    expect(latestRow?.ttl_seconds).toBe(600);

    // Non-link text is NOT intercepted by tryConsumeStaffAlertLinkFromMax
    const replies: string[] = [];
    const ignored = await tryConsumeStaffAlertLinkFromMax(guarded.pool, {
      connectionId: maxConnId,
      externalSubject: 'max-staff-user-1234',
      text: 'Привет',
      sendReply: (txt) => {
        replies.push(txt);
        return Promise.resolve();
      },
    });
    expect(ignored).toBe(false);
    expect(replies).toHaveLength(0);

    // Count sessions and client tables before link consumption
    const countState = async () => {
      const { rows: [c] } = await fixture.migrator.query<{
        phones: number;
        bindings: number;
        cards: number;
        sessions: number;
      }>(
        `SELECT (SELECT count(*)::int FROM foundation.phone_identities) AS phones,
                (SELECT count(*)::int FROM foundation.endpoint_bindings) AS bindings,
                (SELECT count(*)::int FROM foundation.channel_living_cards) AS cards,
                (SELECT count(*)::int FROM foundation.web_sessions WHERE staff_id = $1::uuid) AS sessions`,
        [techStaffId],
      );
      return c;
    };
    const beforeCounts = await countState();

    // First consumption succeeds and creates staff_channel_alert_links without client/session tables
    const externalSubject = 'max-staff-user-9876';
    const consumed1 = await tryConsumeStaffAlertLinkFromMax(guarded.pool, {
      connectionId: maxConnId,
      externalSubject,
      text: `  ${latestCode.toLowerCase()}  `,
      sendReply: (txt) => {
        replies.push(txt);
        return Promise.resolve();
      },
    });
    expect(consumed1).toBe(true);
    expect(replies[0]).toContain('подключены');

    const afterCounts = await countState();
    expect(afterCounts).toEqual(beforeCounts);
    expect(afterCounts?.phones).toBe(0);
    expect(afterCounts?.bindings).toBe(0);
    expect(afterCounts?.cards).toBe(0);

    // Second attempt with the same token is intercepted but rejected (token already CONSUMED)
    const consumed2 = await tryConsumeStaffAlertLinkFromMax(guarded.pool, {
      connectionId: maxConnId,
      externalSubject: 'attacker-subject',
      text: latestCode,
      sendReply: (txt) => {
        replies.push(txt);
        return Promise.resolve();
      },
    });
    expect(consumed2).toBe(true);
    expect(replies[1]).toContain('недействителен');

    // External subject does not grant CRM/PWA login
    await expect(webAuth.authenticate(externalSubject)).rejects.toThrow();

    // GET lists MAX as linked & enabled with masked subject (never raw externalSubject)
    const linkedList = await request(serverWithBridge)
      .get('/api/v1/staff/alert-channels')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie);
    expect(linkedList.status).toBe(200);
    expect(JSON.stringify(linkedList.body)).not.toContain(externalSubject);
    expect((linkedList.body as { data: { items: Array<Record<string, unknown>> } }).data.items[0]).toMatchObject({
      provider: 'MAX',
      available: true,
      linked: true,
      enabled: true,
      maskedSubject: 'ma***76',
    });

    // PATCH toggles enabled
    const patchOff = await request(serverWithBridge)
      .patch('/api/v1/staff/alert-channels/MAX')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ enabled: false });
    expect(patchOff.status).toBe(200);
    expect((patchOff.body as { data: { enabled: boolean } }).data.enabled).toBe(false);

    const patchOn = await request(serverWithBridge)
      .patch('/api/v1/staff/alert-channels/MAX')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({ enabled: true });
    expect(patchOn.status).toBe(200);
    expect((patchOn.body as { data: { enabled: boolean } }).data.enabled).toBe(true);

    // DELETE marks REVOKED
    const delRes = await request(serverWithBridge)
      .delete('/api/v1/staff/alert-channels/MAX')
      .set('Origin', ORIGIN)
      .set('Cookie', techCookie)
      .set('X-CSRF-Token', techCsrf)
      .send({});
    expect(delRes.status).toBe(204);

    const { rows: [revokedLink] } = await fixture.migrator.query<{ state: string; revoked_at: Date | null }>(
      `SELECT state, revoked_at FROM foundation.staff_channel_alert_links WHERE staff_id = $1::uuid AND provider = 'MAX'`,
      [techStaffId],
    );
    expect(revokedLink?.state).toBe('REVOKED');
    expect(revokedLink?.revoked_at).not.toBeNull();
  }, 120_000);

  it('delivers WEB_PUSH and MAX_MIRROR independently: mirror failure never blocks WEB_PUSH SENT, BLOCKED disables link, maintenance logs SKIPPED_INACTIVE', async () => {
    const pair = generateP256KeyPair();
    const pushConfig: StaffWebPushConfig = {
      enabled: true,
      vapidPublicKey: pair.publicKey,
      vapidPrivateKey: pair.privateKey,
      subject: 'mailto:alert-test@fixlevelup.ru',
    };

    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const p256dh = ecdh.getPublicKey().toString('base64url');
    const authSecret = randomBytes(16).toString('base64url');
    const subId = randomUUID();
    const pushEndpoint = 'https://127.0.0.1:8443/push/alert-test';
    const linkId = randomUUID();

    await fixture.migrator.query(
      `INSERT INTO foundation.staff_push_subscriptions
         (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::char(64), $6::text, $7::text, 'ACTIVE')`,
      [
        subId,
        techStaffId,
        techSessionId,
        pushEndpoint,
        createHash('sha256').update(pushEndpoint, 'utf8').digest('hex'),
        p256dh,
        authSecret,
      ],
    );

    await fixture.migrator.query(
      `INSERT INTO foundation.staff_channel_alert_links
         (id, staff_id, provider, connection_id, external_subject, enabled, state)
       VALUES ($1::uuid, $2::uuid, 'MAX', $3::uuid, 'max-mirror-user-1', true, 'ACTIVE')`,
      [linkId, techStaffId, maxConnId],
    );

    const enqueueMirrorEvent = async (): Promise<string> => {
      const eventId = randomUUID();
      await fixture.migrator.query(
        `INSERT INTO foundation.outbox_events (id, event_id, event_type, payload)
         VALUES ($1::uuid, $2::uuid, $3::text, $4::jsonb)`,
        [
          randomUUID(),
          eventId,
          STAFF_NOTIFICATION_DISPATCH_EVENT,
          JSON.stringify({
            recipientStaffId: techStaffId,
            eventType: 'VISIT_CONFIRMED',
            entityRef: 'REQ-99',
            targetPath: '/staff/master',
            mirrorToMessenger: true,
          }),
        ],
      );
      return eventId;
    };

    // 1) Mirror throws / fails -> savepoint rolls back mirror only, WEB_PUSH is still SENT
    const throwingMirrorSender: StaffMirrorSenderPort = {
      sendMirror: () => Promise.reject(new Error('Simulated MAX mirror crash')),
    };
    const pushFetchOk: typeof fetch = () => Promise.resolve(new Response(null, { status: 201 }));
    const workerThrow = createTestOutboxWorker(fixture.runtime, {
      notifications: createStaffNotificationPort({
        pushConfig,
        mirrorSender: throwingMirrorSender,
        fetchImpl: pushFetchOk,
        allowTestLoopback: true,
      }),
    });
    try {
      const evCrash = await enqueueMirrorEvent();
      await workerThrow.runOnce();
      const { rows: crashDeliveries } = await fixture.migrator.query<{ transport: string; status: string }>(
        `SELECT transport, status FROM foundation.staff_notification_deliveries WHERE event_id = $1::uuid`,
        [evCrash],
      );
      expect(crashDeliveries).toEqual([{ transport: 'WEB_PUSH', status: 'SENT' }]);
    } finally {
      await workerThrow.stop();
    }

    // Real createMaxMirrorSender with controllable MaxFetchLike
    let maxMode: 'OK' | 'BLOCKED' = 'OK';
    const maxRequests: string[] = [];
    const maxFetch: MaxFetchLike = (_url, init) => {
      if (init.body) {
        maxRequests.push(init.body);
      }
      if (maxMode === 'BLOCKED') {
        return Promise.resolve({
          ok: false,
          status: 403,
          text: () => Promise.resolve(JSON.stringify({ code: 'bot.blocked', message: 'Forbidden' })),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ message: { body: { mid: 'max-mid-1' } } })),
      });
    };
    const maxMirrorSender = createMaxMirrorSender([maxBridgeSpec], { fetchImpl: maxFetch });

    // 2) maintenance = true -> MAX_MIRROR records SKIPPED_INACTIVE, WEB_PUSH records SENT
    const workerReal = createTestOutboxWorker(fixture.runtime, {
      notifications: createStaffNotificationPort({
        pushConfig,
        mirrorSender: maxMirrorSender,
        fetchImpl: pushFetchOk,
        allowTestLoopback: true,
      }),
    });

    try {
      await fixture.migrator.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = true, maintenance_reason = 'Planned maintenance', row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [maxConnId],
      );
      const evMaint = await enqueueMirrorEvent();
      await workerReal.runOnce();
      const { rows: maintDeliveries } = await fixture.migrator.query<{ transport: string; status: string; error_code: string | null }>(
        `SELECT transport, status, error_code
           FROM foundation.staff_notification_deliveries
          WHERE event_id = $1::uuid
          ORDER BY transport`,
        [evMaint],
      );
      expect(maintDeliveries).toEqual([
        { transport: 'MAX_MIRROR', status: 'SKIPPED_INACTIVE', error_code: 'CHANNEL_MAINTENANCE' },
        { transport: 'WEB_PUSH', status: 'SENT', error_code: null },
      ]);

      // 3) maintenance = false & OK -> both MAX_MIRROR and WEB_PUSH SENT (even without PII)
      await fixture.migrator.query(
        `UPDATE foundation.channel_connection_controls
            SET maintenance = false, maintenance_reason = NULL, row_version = row_version + 1
          WHERE connection_id = $1::uuid`,
        [maxConnId],
      );
      maxMode = 'OK';
      const evOk = await enqueueMirrorEvent();
      await workerReal.runOnce();
      const { rows: okDeliveries } = await fixture.migrator.query<{ transport: string; status: string }>(
        `SELECT transport, status
           FROM foundation.staff_notification_deliveries
          WHERE event_id = $1::uuid
          ORDER BY transport`,
        [evOk],
      );
      expect(okDeliveries).toEqual([
        { transport: 'MAX_MIRROR', status: 'SENT' },
        { transport: 'WEB_PUSH', status: 'SENT' },
      ]);
      expect(maxRequests[0]).toContain('REQ-99');
      expect(maxRequests[0]).toContain('/staff/master');

      // 4) MAX BLOCKED (403) -> MAX_MIRROR records PERMANENT_FAIL + disables link (enabled = false), WEB_PUSH still SENT
      maxMode = 'BLOCKED';
      const evBlocked = await enqueueMirrorEvent();
      await workerReal.runOnce();
      const { rows: blockedDeliveries } = await fixture.migrator.query<{ transport: string; status: string; error_code: string | null }>(
        `SELECT transport, status, error_code
           FROM foundation.staff_notification_deliveries
          WHERE event_id = $1::uuid
          ORDER BY transport`,
        [evBlocked],
      );
      expect(blockedDeliveries).toEqual([
        { transport: 'MAX_MIRROR', status: 'PERMANENT_FAIL', error_code: 'MAX_BLOCKED' },
        { transport: 'WEB_PUSH', status: 'SENT', error_code: null },
      ]);
      const { rows: [linkAfterBlock] } = await fixture.migrator.query<{ enabled: boolean; state: string }>(
        `SELECT enabled, state FROM foundation.staff_channel_alert_links WHERE id = $1::uuid`,
        [linkId],
      );
      expect(linkAfterBlock).toEqual({ enabled: false, state: 'ACTIVE' });
    } finally {
      await workerReal.stop();
    }
  }, 120_000);
});

describe('loadMaxAlertConnectionsFromEnv secretRef support', () => {
  const connId = '11111111-1111-4111-8111-111111111111';

  it('resolves accessToken via secretRef (env:...) without embedding secret in JSON', () => {
    const specs = loadMaxAlertConnectionsFromEnv({
      FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify([
        {
          connectionId: connId.toUpperCase(),
          environment: 'LIVE',
          secretRef: 'env:max_alert_test_secret',
          botUsername: 'fixlevelup_live_bot',
        },
      ]),
      MAX_ALERT_TEST_SECRET: JSON.stringify({
        accessToken: 'resolved-max-token-123',
        webhookSecret: 'wh-sec-456',
      }),
    });
    expect(specs).toEqual([
      {
        connectionId: connId,
        environment: 'LIVE',
        accessToken: 'resolved-max-token-123',
        botUsername: 'fixlevelup_live_bot',
      },
    ]);
  });

  it('rejects secretRef payload without accessToken and invalid secretRef pattern', () => {
    expect(() =>
      loadMaxAlertConnectionsFromEnv({
        FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify([
          {
            connectionId: connId,
            environment: 'LIVE',
            secretRef: 'env:max_alert_no_token',
          },
        ]),
        MAX_ALERT_NO_TOKEN: JSON.stringify({ webhookSecret: 'only-webhook-secret' }),
      }),
    ).toThrow(/SECRET_MALFORMED|missing accessToken/);

    expect(() =>
      loadMaxAlertConnectionsFromEnv({
        FIXLEVELUP_MAX_CONNECTIONS_JSON: JSON.stringify([
          {
            connectionId: connId,
            environment: 'SYNTHETIC',
            secretRef: 'INVALID REF WITH SPACES',
          },
        ]),
      }),
    ).toThrow(/secretRef/);
  });
});
