import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { AuthorizationService } from '../src/authz/authorization.service.js';
import { lockAccessPolicy } from '../src/authz/rbac-lock.js';
import {
  createGeneralInquiry,
  requestCallback,
} from '../src/contact-tasks/tasks.js';
import type { ContactTasksPorts } from '../src/contact-tasks/tasks.js';
import { FormSessionService } from '../src/form-session/service.js';
import type { HistoryAuditPort } from '../src/history/access/audit.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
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
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import type { StaffEvidencePort } from '../src/requests/intake/basis.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import { RequestIntake } from '../src/requests/intake/service.js';
import { requestRow } from '../src/requests/intake/store.js';
import { policyPairKey } from '../src/requests/workflow/registry.js';
import { DUMMY_PASSWORD_HASH } from '../src/staff/password.js';
import { admitFixture } from './admission-fixture.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';
import { createDraftBasis, phoneRequestWriter, sampleDraft } from './p07-preliminary-fixture.js';
import type { DraftBasis } from './p07-preliminary-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);

async function createP07GuardedPool(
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

function createFormService(pool: GuardedPool): FormSessionService {
  return new FormSessionService(pool, {
    origin: ORIGIN,
    csrfKeyring: { current: { keyId: 'csrf-t1', secret: randomBytes(32) } },
    throttleSecret: randomBytes(32),
    groupTtlMs: 900_000,
    anchorTtlMs: 600_000,
    csrfTtlMs: 300_000,
    throttles: {
      source: { windowSeconds: 600, maxHits: 300 },
      global: { windowSeconds: 600, maxHits: 300 },
      anchor: { windowSeconds: 600, maxHits: 60 },
    },
  });
}

async function createStaffSession(fixture: P07Fixture, staffId: string): Promise<{ cookie: string; csrf: string }> {
  const token = randomBytes(32).toString('base64url');
  await fixture.migrator.query(`INSERT INTO foundation.web_sessions
      (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
    SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
    FROM foundation.staff s WHERE s.id = $2`,
  [randomUUID(), staffId, createHash('sha256').update(token).digest('hex')]);
  return { cookie: `${SESSION_COOKIE_NAME}=${token}`, csrf: staffSessionCsrf(token, CSRF_SECRET) };
}

interface HttpBody<T = Record<string, unknown>> {
  data: T;
  code?: string;
}

p07DatabaseIntegration('P07-06c contact tasks, messages & undelivered notifications HTTP routes (§2.6)', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: (() => Promise<void>) | undefined;
  let releasePool: (() => Promise<void>) | undefined;
  let staff1Id: string;
  let staff2Id: string;
  let staff1Session: { cookie: string; csrf: string };
  let staff2Session: { cookie: string; csrf: string };
  let foreignCityId: string;
  let ring: KeyringConfig;
  let keySlots: PayloadKeySlots;
  let gate: RevocationRuntimeGate;
  let basics: { readonly districtId: string; readonly categoryId: string; readonly faultId: string };
  let draftBasis: DraftBasis;
  let supportedPolicies: ReadonlyMap<string, string>;
  let staffCapability: ContactTasksPorts['staffCapability'];
  let audit: HistoryAuditPort;
  const auditEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const expiredEvidenceIds = new Set<string>();

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    ({ gate } = await initReadyGate(fixture));
    basics = await seedCatalogBasics(fixture);
    draftBasis = await createDraftBasis(fixture);

    staff1Id = randomUUID();
    staff2Id = randomUUID();
    foreignCityId = randomUUID();

    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.service_cities (id, code)
         VALUES ($1, $2)`,
        [foreignCityId, `foreign-${foreignCityId.slice(0, 8)}`],
      );
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'Tasks Manager 1'),
                ($2, 'MANAGER', 'ACTIVE', 0, 'Tasks Manager 2')`,
        [staff1Id, staff2Id],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $3, $5), ($2, $4, $5)`,
        [staff1Id, staff2Id, `mgr1-${staff1Id.slice(0, 8)}`, `mgr2-${staff2Id.slice(0, 8)}`, DUMMY_PASSWORD_HASH],
      );
      await client.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         SELECT r.id, p.code, 'CITY', true
         FROM foundation.roles r
         CROSS JOIN (VALUES ('requests.read'), ('requests.create'), ('requests.review'), ('requests.cancel')) AS p(code)
         WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'
         ON CONFLICT DO NOTHING`,
      );
      await client.query(
        `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
         SELECT $1::uuid, $3::uuid, r.id, $5::uuid FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'
         UNION ALL
         SELECT $2::uuid, $4::uuid, r.id, $5::uuid FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'`,
        [randomUUID(), randomUUID(), staff1Id, staff2Id, fixture.staffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_admin_city_assignments (id, staff_id, city_id, granted_by)
         VALUES ($1, $3, $5, $6), ($2, $4, $5, $6)`,
        [randomUUID(), randomUUID(), staff1Id, staff2Id, fixture.cityId, fixture.staffId],
      );
    });

    staff1Session = await createStaffSession(fixture, staff1Id);
    staff2Session = await createStaffSession(fixture, staff2Id);

    audit = {
      record: (eventType, eventId, payload) => {
        auditEvents.push({ eventType, payload });
        return Promise.resolve(eventId);
      },
    };
    staffCapability = createStaffCapabilityAllowAll(new Set([fixture.cityId]));
    const staffEvidence: StaffEvidencePort = {
      verify: () => Promise.resolve(undefined),
      isCurrent: (_client, ev) => Promise.resolve(!expiredEvidenceIds.has(ev.id)),
      openRegistry: () => Promise.resolve((ev) => !expiredEvidenceIds.has(ev.id)),
    };

    const guarded = await createP07GuardedPool(fixture.migrator, fixture.database);
    releasePool = guarded.release;

    const { rows: [pkgRow] } = await fixture.runtime.query<{
      workflow_version: string;
      policy_revision: string;
      metadata_sha256: string;
    }>(
      `SELECT workflow_version, policy_revision, metadata_sha256
       FROM foundation.request_policy_packages WHERE id = $1`,
      [fixture.policyId],
    );
    if (!pkgRow) {
      throw new Error('Missing seeded request policy package');
    }
    supportedPolicies = new Map([[policyPairKey(pkgRow.workflow_version, pkgRow.policy_revision), pkgRow.metadata_sha256]]);

    const authz = new AuthorizationService(guarded.pool);
    const form = createFormService(guarded.pool);
    const service = new RequestIntake(guarded.pool, form, authz, {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      currentPolicyId: fixture.policyId,
      supportedPolicies,
      formSourceEntryId: draftBasis.sourceEntryId,
      staffEvidence,
      contactTasks: {
        gate,
        audit,
        staffCapability,
      } satisfies Omit<ContactTasksPorts, 'ring' | 'keySlots' | 'environment'>,
    });

    const readiness = {
      requestEffectsReady: () => Promise.resolve(true),
      requestIntakeReady: () => Promise.resolve(true),
      formSessionReady: () => Promise.resolve(true),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [RequestIntakeController],
      providers: [
        {
          provide: REQUEST_INTAKE_HTTP,
          useValue: { service, readiness, origin: ORIGIN, staff: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        },
      ],
    }).compile();

    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(intakeBody(readiness));
    app.useGlobalFilters(new IntakeProblemFilter());
    await app.init();
    server = app.getHttpServer() as Server;
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp?.();
    await releasePool?.();
    await fixture.close();
  });

  it('covers all 10 §2.6 routes: tasks lifecycle, DTO hygiene, audits, 409 CALLBACK_PERMISSION_LOST, messages replay, and undelivered-notifications', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79991112233');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79991112233');
    const requestId = submitted.receipt.requestId;
    const historyPage = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: account.context, cursor: null, limit: 20 }),
    );
    const requestHandle = historyPage.items.find((i) => i.publicNumber === submitted.receipt.publicNumber)?.requestHandle;
    if (!requestHandle) { throw new Error('Missing requestHandle'); }

    // 1. Card p07-v1 opens unavailable.messages='available' and provides X-Staff-CSRF; p06-v1 keeps 'not_ready'.
    const cardP06 = await request(server)
      .get(`/api/v1/requests/${requestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1');
    expect(cardP06.status).toBe(200);
    const cardP06Data = (cardP06.body as HttpBody<Record<string, unknown> & { unavailable: { messages: string } }>).data;
    expect(cardP06Data.unavailable.messages).toBe('not_ready');
    expect('branch' in cardP06Data).toBe(false);

    const cardP07 = await request(server)
      .get(`/api/v1/requests/${requestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(cardP07.status).toBe(200);
    expect(cardP07.headers['x-staff-csrf']).toBe(staff1Session.csrf);
    const cardP07Data = (cardP07.body as HttpBody<Record<string, unknown> & { unavailable: { messages: string } }>).data;
    expect(cardP07Data.unavailable.messages).toBe('available');
    expect(Object.keys(cardP07Data).sort()).toEqual([
      'callPolicy', 'canStartReview', 'channel', 'contactMode', 'contactRevisionId', 'createdAt',
      'facts', 'id', 'phoneLink', 'provider', 'publicNumber', 'status', 'type', 'unavailable', 'version',
    ]);

    // 2. Seed a CALLBACK task (linked to requestId) and a GENERAL_INQUIRY task.
    const cbCreated = await requestCallback(
      fixture.runtime,
      { ring, gate },
      {
        context: account.context,
        requestHandle,
        numberPeriodId: account.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      },
    );
    const cbTaskId = cbCreated.task.id;

    const inqCreated = await createGeneralInquiry(
      fixture.runtime,
      { ring, environment: 'SYNTHETIC', gate },
      {
        context: account.context,
        text: 'Need help with my order',
        idempotencyKey: randomUUID(),
      },
    );
    const inqTaskId = inqCreated.task.id;

    // 3. GET crm/contact-tasks: state validation, X-Staff-CSRF, foreign city 404, DTO without internal IDs/texts/phones.
    const badState = await request(server)
      .get(`/api/v1/crm/contact-tasks?cityId=${fixture.cityId}&state=BOGUS`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(badState.status).toBe(400);

    const foreignList = await request(server)
      .get(`/api/v1/crm/contact-tasks?cityId=${foreignCityId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(foreignList.status).toBe(404);

    const listRes = await request(server)
      .get(`/api/v1/crm/contact-tasks?cityId=${fixture.cityId}&state=OPEN`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1');
    expect(listRes.status).toBe(200);
    expect(listRes.headers['x-staff-csrf']).toBe(staff1Session.csrf);
    const listItems = (listRes.body as HttpBody<{ items: Array<Record<string, unknown>> }>).data.items;
    expect(listItems.length).toBeGreaterThanOrEqual(2);
    const cbItem = listItems.find((i) => i['id'] === cbTaskId);
    const inqItem = listItems.find((i) => i['id'] === inqTaskId);
    expect(cbItem).toBeDefined();
    expect(cbItem?.['callPolicyOverride']).toBe(false);
    expect(inqItem).toBeDefined();
    expect('callPolicyOverride' in (inqItem ?? {})).toBe(false);
    for (const item of [cbItem, inqItem]) {
      expect(item).not.toHaveProperty('identityId');
      expect(item).not.toHaveProperty('endpointId');
      expect(item).not.toHaveProperty('body');
      expect(item).not.toHaveProperty('number');
    }

    // 4. GET crm/contact-tasks/:taskId: If-None-Match -> 400, foreign city -> 404, audit P07_READ_CONTACT_TASK, DTO hygiene.
    const taskIfNoneMatch = await request(server)
      .get(`/api/v1/crm/contact-tasks/${inqTaskId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('If-None-Match', '"v1"');
    expect(taskIfNoneMatch.status).toBe(400);

    const auditCountBeforeTaskRead = auditEvents.length;
    const readInqRes = await request(server)
      .get(`/api/v1/crm/contact-tasks/${inqTaskId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(readInqRes.status).toBe(200);
    const inqDetail = (readInqRes.body as HttpBody<{
      task: Record<string, unknown>;
      body: string | null;
      replies: unknown[];
      messages: unknown[];
    }>).data;
    expect(inqDetail.body).toBe('Need help with my order');
    expect(inqDetail.task).not.toHaveProperty('identityId');
    expect(inqDetail.task).not.toHaveProperty('endpointId');
    expect(auditEvents.slice(auditCountBeforeTaskRead).some((e) => e.eventType === 'P07_READ_CONTACT_TASK')).toBe(true);

    // 5. take / return / close: 428, 412, 403, 409 state-before-412, reveal-phone (Origin + X-Auth-Request: 1, audit P07_READ_CALLBACK_NUMBER).
    const takeNoIfMatch = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .send({});
    expect(takeNoIfMatch.status).toBe(428);

    const takeWrongVersion = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v99"')
      .send({});
    expect(takeWrongVersion.status).toBe(412);

    const takeOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .send({});
    expect(takeOk.status).toBe(200);
    expect((takeOk.body as HttpBody<{ state: string; version: number; assigneeStaffId: string }>).data).toMatchObject({
      id: cbTaskId,
      state: 'ASSIGNED',
      version: 2,
      assigneeStaffId: staff1Id,
    });

    // Taking already ASSIGNED task with wrong If-Match must return 409 CONFLICT (state checked before 412).
    const takeAlreadyAssigned = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff2Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff2Session.csrf)
      .set('If-Match', '"v99"')
      .send({});
    expect(takeAlreadyAssigned.status).toBe(409);

    // reveal-phone without X-Auth-Request: 1 -> 403; with -> 200 + audit P07_READ_CALLBACK_NUMBER.
    const revealNoAuthHeader = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/reveal-phone`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .send({});
    expect(revealNoAuthHeader.status).toBe(403);

    const auditBeforeReveal = auditEvents.length;
    const revealOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/reveal-phone`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .send({});
    expect(revealOk.status).toBe(200);
    expect(revealOk.headers['cache-control']).toContain('no-store');
    expect((revealOk.body as HttpBody<{ number: string; callPolicyOverride: boolean }>).data).toEqual({
      number: '+79991112233',
      callPolicyOverride: false,
    });
    expect(auditEvents.slice(auditBeforeReveal).some((e) => e.eventType === 'P07_READ_CALLBACK_NUMBER')).toBe(true);

    // Other staff returning with wrong If-Match -> 403 FORBIDDEN (checked before 412).
    const returnForeignStaff = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/return`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff2Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff2Session.csrf)
      .set('If-Match', '"v99"')
      .send({});
    expect(returnForeignStaff.status).toBe(403);

    const returnOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/return`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v2"')
      .send({});
    expect(returnOk.status).toBe(200);
    expect((returnOk.body as HttpBody<{ state: string; version: number; assigneeStaffId: string | null }>).data).toMatchObject({
      state: 'OPEN',
      version: 3,
      assigneeStaffId: null,
    });

    // Take again and close with REACHED.
    const retakeOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v3"')
      .send({});
    expect(retakeOk.status).toBe(200);

    const badOutcome = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/close`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v4"')
      .send({ outcome: 'ANSWERED' });
    expect(badOutcome.status).toBe(400);

    const closeOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbTaskId}/close`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v4"')
      .send({ outcome: 'REACHED' });
    expect(closeOk.status).toBe(200);
    expect((closeOk.body as HttpBody<{ state: string; version: number }>).data).toMatchObject({
      state: 'CLOSED',
      version: 5,
    });

    // 6. Take GENERAL_INQUIRY and reply with Idempotency-Key (no If-Match) + replay + conflict.
    const takeInq = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .send({});
    expect(takeInq.status).toBe(200);

    const replyWithIfMatch = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/replies`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v2"')
      .set('Idempotency-Key', randomUUID())
      .send({ text: 'We are checking' });
    expect(replyWithIfMatch.status).toBe(400);

    const replyKey = randomUUID();
    const replyOk = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/replies`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', replyKey)
      .send({ text: 'We are checking' });
    expect(replyOk.status).toBe(200);
    const replyData = (replyOk.body as HttpBody<{ replyId: string; taskId: string; createdAt: string; replayed: boolean }>).data;
    expect(replyData.taskId).toBe(inqTaskId);
    expect(replyData.replayed).toBe(false);

    const replyReplay = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/replies`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', replyKey)
      .send({ text: 'We are checking' });
    expect(replyReplay.status).toBe(200);
    expect((replyReplay.body as HttpBody<{ replyId: string; replayed: boolean }>).data).toMatchObject({
      replyId: replyData.replyId,
      replayed: true,
    });

    const replyConflict = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/replies`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', replyKey)
      .send({ text: 'Different text' });
    expect(replyConflict.status).toBe(409);

    // 7. Messages (D97): POST with If-Match + Idempotency-Key, replay after row_version bump, GET with audit P07_READ_STAFF_MESSAGES.
    const msgNoIfMatch = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', randomUUID())
      .send({ text: 'Hello client', visibility: 'CLIENT' });
    expect(msgNoIfMatch.status).toBe(428);

    const msgKey = randomUUID();
    const msgOk = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .set('Idempotency-Key', msgKey)
      .send({ text: 'Hello client', visibility: 'CLIENT' });
    expect(msgOk.status).toBe(200);
    const msgData = (msgOk.body as HttpBody<{ messageId: string; replayed: boolean; requestVersion: number }>).data;
    expect(msgData).toMatchObject({ replayed: false, requestVersion: 1 });

    // Bump request row_version to 2 and verify replay with If-Match: "v1" still succeeds before 412!
    await fixture.asRuntime(async (client) => {
      const { rows: [row] } = await client.query<{
        id: string; public_number: string; customer_id: string; city_id: string;
        intake_city_version_id: string; intake_policy_revision_id: string; workflow_package_id: string;
        type: 'REPAIR'; status: string; row_version: number;
      }>(
        `UPDATE foundation.requests SET status = 'MANAGER_REVIEW', row_version = row_version + 1
         WHERE id = $1::uuid
         RETURNING id, public_number::text, customer_id, city_id, intake_city_version_id,
                   intake_policy_revision_id, workflow_package_id, type, status, row_version`,
        [requestId],
      );
      if (!row) { throw new Error('Missing request'); }
      await writeEffect(client, ring, {
        ...row,
        status: 'MANAGER_REVIEW',
        current_contact_revision_id: null,
        current_preference_revision_id: null,
        current_address_revision_id: null,
        current_appliance_revision_id: null,
        current_assessment_id: null,
      }, {
        actor: { kind: 'STAFF', id: staff1Id },
        command: 'StartReview',
        key: randomUUID(),
        target: requestId,
        match: '1',
        body: {},
      }, randomUUID(), randomUUID());
    });

    const msgReplayAfterBump = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .set('Idempotency-Key', msgKey)
      .send({ text: 'Hello client', visibility: 'CLIENT' });
    expect(msgReplayAfterBump.status).toBe(200);
    expect((msgReplayAfterBump.body as HttpBody<{ messageId: string; replayed: boolean; requestVersion: number }>).data).toEqual({
      messageId: msgData.messageId,
      replayed: true,
      requestVersion: 1,
    });

    const msgIfNoneMatch = await request(server)
      .get(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('If-None-Match', '"v2"');
    expect(msgIfNoneMatch.status).toBe(400);

    const auditBeforeMsgs = auditEvents.length;
    const listMsgsRes = await request(server)
      .get(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(listMsgsRes.status).toBe(200);
    const msgs = (listMsgsRes.body as HttpBody<{ items: Array<Record<string, unknown>> }>).data.items;
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toMatchObject({ id: msgData.messageId, requestId, authorKind: 'STAFF', visibility: 'CLIENT', body: 'Hello client' });
    expect(msgs[0]).not.toHaveProperty('authorStaffId');
    expect(msgs[0]).not.toHaveProperty('authorIdentityId');
    expect(msgs[0]).not.toHaveProperty('authorEndpointId');
    expect(auditEvents.slice(auditBeforeMsgs).some((e) => e.eventType === 'P07_READ_STAFF_MESSAGES')).toBe(true);

    // 8. GET requests/:id/undelivered-notifications via readCrmTarget (no recipientIdentityId, expired MANUAL_INTAKE -> { items: [] }).
    const undelivIfNoneMatch = await request(server)
      .get(`/api/v1/requests/${requestId}/undelivered-notifications`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('If-None-Match', '"v2"');
    expect(undelivIfNoneMatch.status).toBe(400);

    const undelivSourceId = randomUUID();
    const undelivAttemptId = randomUUID();
    await fixture.asRuntime(async (client) => {
      const { rows: [outboxRow] } = await client.query<{ id: string }>('SELECT id FROM foundation.outbox_events LIMIT 1');
      if (!outboxRow) { throw new Error('Missing outbox event'); }
      await client.query(
        `INSERT INTO foundation.notification_attempts
           (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
            connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
            client_status, template_code, template_version, state, failure_code,
            settled_by, settled_at, reconciliation_key, correlation_id)
         VALUES ($1, $2, $3, $4, 'STAFF_MESSAGE', 'PRIMARY',
                 NULL, NULL, NULL, $5, NULL,
                 NULL, 'STAFF_MESSAGE', 1, 'FAILED', 'NO_ENDPOINT',
                 'PRECHECK', clock_timestamp(), $6, $7)`,
        [undelivAttemptId, requestId, undelivSourceId, account.identityId, outboxRow.id, randomBytes(32).toString('hex'), randomUUID()],
      );
    });

    const undelivRes = await request(server)
      .get(`/api/v1/requests/${requestId}/undelivered-notifications`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(undelivRes.status).toBe(200);
    const undelivItems = (undelivRes.body as HttpBody<{ items: Array<Record<string, unknown>> }>).data.items;
    expect(undelivItems.length).toBe(1);
    expect(undelivItems[0]).toMatchObject({ sourceId: undelivSourceId, purpose: 'STAFF_MESSAGE', state: 'FAILED' });
    expect(undelivItems[0]).not.toHaveProperty('recipientIdentityId');

    // Manual-intake request with expired MANUAL_INTAKE evidence -> hidden from listContactTasks and { items: [] } in undelivered-notifications.
    const manualAccount = await seedBoundAccount(fixture, ring, keySlots, '+79994445566');
    const manualWriter = phoneRequestWriter(fixture, draftBasis, ring);
    const manualSessionId = randomUUID();
    const manualKey = randomUUID();
    const manualDraft = sampleDraft(fixture, randomUUID(), basics.categoryId);
    const manualReceipt = await fixture.asRuntime(async (client) => {
      const receipt = await manualWriter(client, {
        draft: manualDraft,
        contact: { name: 'Manual Client', phone: '+79994445566' },
        cityId: fixture.cityId,
        sessionId: manualSessionId,
        staffId: staff1Id,
        key: manualKey,
        extraDetails: {},
      });
      const manualAttemptId = randomUUID();
      const { rows: [outboxRow] } = await client.query<{ id: string }>('SELECT id FROM foundation.outbox_events LIMIT 1');
      if (!outboxRow) { throw new Error('Missing outbox event'); }
      await client.query(
        `INSERT INTO foundation.notification_attempts
           (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind,
            connection_id, endpoint_id, binding_id, outbox_event_id, request_version,
            client_status, template_code, template_version, state, failure_code,
            settled_by, settled_at, reconciliation_key, correlation_id)
         VALUES ($1, $2, $3, $4, 'STAFF_MESSAGE', 'PRIMARY',
                 NULL, NULL, NULL, $5, NULL,
                 NULL, 'STAFF_MESSAGE', 1, 'FAILED', 'NO_ENDPOINT',
                 'PRECHECK', clock_timestamp(), $6, $7)`,
        [manualAttemptId, receipt.requestId, randomUUID(), manualAccount.identityId, outboxRow.id, randomBytes(32).toString('hex'), randomUUID()],
      );
      return receipt;
    });
    const manualRow = await fixture.asRuntime((client) => requestRow(client, manualReceipt.requestId, false));
    expect(manualRow).toBeTruthy();

    // Seed an OPEN callback task linked to manualReceipt.requestId: visible while MANUAL_INTAKE is live, filtered out once expired.
    const manualTaskId = randomUUID();
    await fixture.asRuntime(async (client) => {
      const manualTaskAuditId = randomUUID();
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1, 'P07_CREATE_CALLBACK_TASK', $2, '{}'::jsonb)`,
        [manualTaskAuditId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.callback_requests
           (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
            call_number_period_id, call_permission_at, call_policy_override,
            correlation_id, audit_id, idempotency_key, fingerprint_key_id, fingerprint)
         VALUES ($1, 'CALLBACK', $2, $3, $4, $5, $6, 'REQUEST',
                 $7, clock_timestamp(), false,
                 $8, $9, $10, 'hmac-2026-01', $11)`,
        [
          manualTaskId,
          manualAccount.identityId,
          manualReceipt.requestId,
          manualAccount.endpointId,
          manualAccount.bindingId,
          fixture.cityId,
          manualAccount.numberPeriodId,
          randomUUID(),
          manualTaskAuditId,
          randomUUID(),
          randomBytes(32),
        ],
      );
    });

    const listBeforeExpire = await request(server)
      .get(`/api/v1/crm/contact-tasks?cityId=${fixture.cityId}&state=OPEN`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(listBeforeExpire.status).toBe(200);
    expect((listBeforeExpire.body as HttpBody<{ items: Array<{ id: string }> }>).data.items.some((i) => i.id === manualTaskId)).toBe(true);

    const { rows: [evRow] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.request_staff_evidence WHERE request_id = $1 AND purpose = 'MANUAL_INTAKE'`,
      [manualReceipt.requestId],
    );
    expect(evRow).toBeTruthy();
    if (evRow) { expiredEvidenceIds.add(evRow.id); }

    const listAfterExpire = await request(server)
      .get(`/api/v1/crm/contact-tasks?cityId=${fixture.cityId}&state=OPEN`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(listAfterExpire.status).toBe(200);
    expect((listAfterExpire.body as HttpBody<{ items: Array<{ id: string }> }>).data.items.some((i) => i.id === manualTaskId)).toBe(false);

    const expiredUndeliv = await request(server)
      .get(`/api/v1/requests/${manualReceipt.requestId}/undelivered-notifications`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(expiredUndeliv.status).toBe(200);
    expect((expiredUndeliv.body as HttpBody<{ items: unknown[] }>).data.items).toEqual([]);

    const expiredMsgs = await request(server)
      .get(`/api/v1/requests/${manualReceipt.requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(expiredMsgs.status).toBe(200);
    expect((expiredMsgs.body as HttpBody<{ items: unknown[] }>).data.items).toEqual([]);

    // 9. 409 CALLBACK_PERMISSION_LOST on takeContactTask & reveal-phone when binding is revoked.
    const cbLost = await requestCallback(
      fixture.runtime,
      { ring, gate },
      {
        context: account.context,
        requestHandle,
        numberPeriodId: account.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      },
    );
    const revealLostAccount = await seedBoundAccount(fixture, ring, keySlots, '+79997778899');
    const revealLostSubmitted = await submitChannelRequest(fixture, ring, keySlots, basics, revealLostAccount.context, '+79997778899');
    const revealLostHist = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: revealLostAccount.context, cursor: null, limit: 20 }),
    );
    const revealLostHandle = revealLostHist.items.find((i) => i.publicNumber === revealLostSubmitted.receipt.publicNumber)?.requestHandle;
    if (!revealLostHandle) { throw new Error('Missing revealLostHandle'); }
    const cbRevealLost = await requestCallback(
      fixture.runtime,
      { ring, gate },
      {
        context: revealLostAccount.context,
        requestHandle: revealLostHandle,
        numberPeriodId: revealLostAccount.numberPeriodId,
        confirmCallToOwnNumber: true,
        idempotencyKey: randomUUID(),
      },
    );
    const takeForRevealLost = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbRevealLost.task.id}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .send({});
    expect(takeForRevealLost.status).toBe(200);

    await fixture.asRuntime(async (client) => {
      await client.query(
        `UPDATE foundation.endpoint_bindings
            SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'CLIENT_REQUEST'
          WHERE id = ANY($1::uuid[])`,
        [[account.bindingId, revealLostAccount.bindingId]],
      );
    });

    const takeLost = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbLost.task.id}/take`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .send({});
    expect(takeLost.status).toBe(409);
    expect((takeLost.body as HttpBody).code).toBe('CALLBACK_PERMISSION_LOST');

    const revealLost = await request(server)
      .post(`/api/v1/crm/contact-tasks/${cbRevealLost.task.id}/reveal-phone`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .send({});
    expect(revealLost.status).toBe(409);
    expect((revealLost.body as HttpBody).code).toBe('CALLBACK_PERMISSION_LOST');

    // 10. [SHOULD-R3-01 / SHOULD-R3-02 / NIT-02] non-UUID GET /messages & /undelivered-notifications -> 404; stale version -> 412; invalid JSON/keys/If-Match still obey 404/409/412 before 400.
    const badUuidMsgs = await request(server)
      .get('/api/v1/requests/not-a-uuid/messages')
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(badUuidMsgs.status).toBe(404);

    const badUuidUndeliv = await request(server)
      .get('/api/v1/requests/not-a-uuid/undelivered-notifications')
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie);
    expect(badUuidUndeliv.status).toBe(404);

    const msgStaleVersion = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .set('Idempotency-Key', randomUUID())
      .send({ text: 'Stale version check', visibility: 'CLIENT' });
    expect(msgStaleVersion.status).toBe(412);

    const msgInvalidJsonUnknown = await request(server)
      .post('/api/v1/requests/not-a-uuid/messages')
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v1"')
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(msgInvalidJsonUnknown.status).toBe(404);

    const msgInvalidBodyReplay = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v99"')
      .set('Idempotency-Key', msgKey)
      .send({ text: 'Hello client', visibility: 'CLIENT', extra: 1 });
    expect(msgInvalidBodyReplay.status).toBe(409);
    expect((msgInvalidBodyReplay.body as HttpBody).code).toBe('IDEMPOTENCY_KEY_REUSED');

    const msgInvalidJsonStale = await request(server)
      .post(`/api/v1/requests/${requestId}/messages`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('If-Match', '"v99"')
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(msgInvalidJsonStale.status).toBe(412);

    const replyInvalidJsonUnknown = await request(server)
      .post('/api/v1/crm/contact-tasks/not-a-uuid/replies')
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(replyInvalidJsonUnknown.status).toBe(404);

    const replyEmptyTextReplay = await request(server)
      .post(`/api/v1/crm/contact-tasks/${inqTaskId}/replies`)
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CSRF-Token', staff1Session.csrf)
      .set('Idempotency-Key', replyKey)
      .send({ text: '' });
    expect(replyEmptyTextReplay.status).toBe(409);
    expect((replyEmptyTextReplay.body as HttpBody).code).toBe('IDEMPOTENCY_KEY_REUSED');

    const revealUnknownInvalidJson = await request(server)
      .post('/api/v1/crm/contact-tasks/not-a-uuid/reveal-phone')
      .set('Origin', ORIGIN)
      .set('Cookie', staff1Session.cookie)
      .set('X-Auth-Request', '1')
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(revealUnknownInvalidJson.status).toBe(404);

    // 11. NIT-04: unexpected Idempotency-Key on take/return/close -> 400 MALFORMED.
    for (const [suffix, body] of [
      ['take', {}],
      ['return', {}],
      ['close', { outcome: 'REACHED' }],
    ] as const) {
      const resWithIdem = await request(server)
        .post(`/api/v1/crm/contact-tasks/${cbTaskId}/${suffix}`)
        .set('Origin', ORIGIN)
        .set('Cookie', staff1Session.cookie)
        .set('X-Auth-Request', '1')
        .set('X-CSRF-Token', staff1Session.csrf)
        .set('If-Match', '"v1"')
        .set('Idempotency-Key', randomUUID())
        .send(body);
      expect(resWithIdem.status).toBe(400);
      expect((resWithIdem.body as HttpBody).code).toBe('MALFORMED');
    }

  }, 60_000);

  it('returns { items: [] } on undelivered-notifications and null p07 card fields on S3 (real RequestIntake with hasChannelRequests = false)', async () => {
    // 12. SHOULD-03: S3 (real RequestIntake with hasChannelRequests = false) returns { items: [] } on undelivered-notifications & null p07 card fields.
    const s3Fixture = await startP07Database({ stopBefore: '20261201000100_p07_channel_identity' });
    let s3Pool: GuardedPool | undefined;
    let s3Admission: Awaited<ReturnType<typeof admitFixture>> | undefined;
    let closeS3App: (() => Promise<void>) | undefined;
    try {
      const s3StaffId = randomUUID();
      const s3Basis: DraftBasis = {
        categoryId: randomUUID(),
        categoryVersionId: randomUUID(),
        sourceEntryId: randomUUID(),
        sourceVersionId: randomUUID(),
      };
      await s3Fixture.basis(async (client) => {
        await lockAccessPolicy(client, 'write');
        await client.query(`INSERT INTO foundation.catalog_directory_entries (id, kind, code) VALUES ($1, 'CATEGORY', $2)`,
          [s3Basis.categoryId, `s3-cat-${s3Basis.categoryId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.catalog_directory_versions (id, entry_id, version, title, reviewed_by) VALUES ($1, $2, 1, 'S3 Category', $3)`,
          [s3Basis.categoryVersionId, s3Basis.categoryId, s3Fixture.staffId]);
        await client.query(`UPDATE foundation.catalog_directory_entries SET current_version_id = $2 WHERE id = $1`,
          [s3Basis.categoryId, s3Basis.categoryVersionId]);
        await client.query(`INSERT INTO foundation.reference_entries (id, type, scope, city_id, code) VALUES ($1, 'REQUEST_SOURCE', 'COMPANY', NULL, $2)`,
          [s3Basis.sourceEntryId, `S3_PHONE_${s3Basis.sourceEntryId.slice(0, 8)}`]);
        await client.query(`INSERT INTO foundation.reference_entry_versions (id, entry_id, type, city_id, version, label, valid_from, source_ref, reviewed_by)
          VALUES ($1, $2, 'REQUEST_SOURCE', NULL, 1, 'S3 Phone Source', clock_timestamp(), 'system:s3-test', $3)`,
          [s3Basis.sourceVersionId, s3Basis.sourceEntryId, s3Fixture.staffId]);
        await client.query(`UPDATE foundation.reference_entries SET current_version_id = $2 WHERE id = $1`,
          [s3Basis.sourceEntryId, s3Basis.sourceVersionId]);
        await client.query(
          `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
           VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'S3 Tasks Manager')`,
          [s3StaffId],
        );
        await client.query(
          `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
           VALUES ($1, $2, $3)`,
          [s3StaffId, `s3mgr-${s3StaffId.slice(0, 8)}`, DUMMY_PASSWORD_HASH],
        );
        await client.query(
          `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
           SELECT r.id, 'requests.read', 'CITY', true
           FROM foundation.roles r
           WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'
           ON CONFLICT DO NOTHING`,
        );
        await client.query(
          `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
           SELECT $1::uuid, $2::uuid, r.id, $3::uuid FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'`,
          [randomUUID(), s3StaffId, s3Fixture.staffId],
        );
        await client.query(
          `INSERT INTO foundation.staff_admin_city_assignments (id, staff_id, city_id, granted_by)
           VALUES ($1, $2, $3, $4)`,
          [randomUUID(), s3StaffId, s3Fixture.cityId, s3Fixture.staffId],
        );
      });
      const s3Session = await createStaffSession(s3Fixture, s3StaffId);
      const s3ManualWriter = phoneRequestWriter(s3Fixture, s3Basis, ring);
      const s3Receipt = await s3Fixture.asRuntime((client) =>
        s3ManualWriter(client, {
          draft: sampleDraft(s3Fixture, randomUUID(), s3Basis.categoryId),
          contact: { name: 'S3 Client', phone: '+79995556677' },
          cityId: s3Fixture.cityId,
          sessionId: randomUUID(),
          staffId: s3StaffId,
          key: randomUUID(),
          extraDetails: {},
        }),
      );

      s3Admission = await admitFixture(s3Fixture.migrator, s3Fixture.database, 'TEST');
      s3Pool = admittedPool(
        { authorization: s3Admission.authorization, kind: 'TEST' },
        {
          host: '127.0.0.1',
          port: 55432,
          database: s3Fixture.database,
          user: 'fixlevelup_runtime' as const,
          password: fixtureCredentials().runtime,
        },
        { max: 4 },
      );
      const { rows: [s3Pkg] } = await s3Fixture.runtime.query<{
        workflow_version: string;
        policy_revision: string;
        metadata_sha256: string;
      }>(
        `SELECT workflow_version, policy_revision, metadata_sha256
         FROM foundation.request_policy_packages WHERE id = $1`,
        [s3Fixture.policyId],
      );
      if (!s3Pkg) { throw new Error('Missing S3 request policy package'); }

      const s3Service = new RequestIntake(s3Pool, createFormService(s3Pool), new AuthorizationService(s3Pool), {
        ring,
        keySlots,
        environment: 'SYNTHETIC',
        currentPolicyId: s3Fixture.policyId,
        supportedPolicies: new Map([[policyPairKey(s3Pkg.workflow_version, s3Pkg.policy_revision), s3Pkg.metadata_sha256]]),
        formSourceEntryId: s3Basis.sourceEntryId,
        staffEvidence: {
          verify: () => Promise.resolve(undefined),
          isCurrent: () => Promise.resolve(true),
          openRegistry: () => Promise.resolve(() => true),
        },
      });
      const s3Readiness = {
        requestEffectsReady: () => Promise.resolve(true),
        requestIntakeReady: () => Promise.resolve(true),
        formSessionReady: () => Promise.resolve(true),
      };
      const s3Module = await Test.createTestingModule({
        controllers: [RequestIntakeController],
        providers: [
          {
            provide: REQUEST_INTAKE_HTTP,
            useValue: { service: s3Service, readiness: s3Readiness, origin: ORIGIN, staff: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
          },
        ],
      }).compile();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      const s3App = s3Module.createNestApplication({ bodyParser: false });
      s3App.use(intakeBody(s3Readiness));
      s3App.useGlobalFilters(new IntakeProblemFilter());
      await s3App.init();
      closeS3App = () => s3App.close();
      const s3Server = s3App.getHttpServer() as Server;

      const s3UndelivCheck = await request(s3Server)
        .get(`/api/v1/requests/${s3Receipt.requestId}/undelivered-notifications`)
        .set('Origin', ORIGIN)
        .set('Cookie', s3Session.cookie);
      expect(s3UndelivCheck.status).toBe(200);
      expect((s3UndelivCheck.body as HttpBody<{ items: unknown[] }>).data).toEqual({ items: [] });

      const s3CardRes = await request(s3Server)
        .get(`/api/v1/requests/${s3Receipt.requestId}/card`)
        .set('Origin', ORIGIN)
        .set('Cookie', s3Session.cookie)
        .set('X-Auth-Request', '1')
        .set('X-CRM-Contract-Version', 'p07-v1');
      expect(s3CardRes.status).toBe(200);
      expect((s3CardRes.body as HttpBody).data).toMatchObject({
        channel: null,
        callPolicy: null,
        contactRevisionId: null,
        phoneLink: null,
      });
    } finally {
      await closeS3App?.();
      await s3Pool?.end().catch(() => undefined);
      await s3Admission?.release();
      await s3Fixture.close();
    }
  }, 60_000);

  it('hides MANUAL_INTAKE-backed contact tasks fail-closed when RequestIntake omits staffEvidence (SHOULD-01)', async () => {
    const manualAccount = await seedBoundAccount(fixture, ring, keySlots, '+79996667788');
    const manualWriter = phoneRequestWriter(fixture, draftBasis, ring);
    const manualReceipt = await fixture.asRuntime((client) =>
      manualWriter(client, {
        draft: sampleDraft(fixture, randomUUID(), basics.categoryId),
        contact: { name: 'No Evidence Client', phone: '+79996667788' },
        cityId: fixture.cityId,
        sessionId: randomUUID(),
        staffId: staff1Id,
        key: randomUUID(),
        extraDetails: {},
      }),
    );

    const hiddenTaskId = randomUUID();
    await fixture.asRuntime(async (client) => {
      const taskAuditId = randomUUID();
      await client.query(
        `INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
         VALUES ($1, 'P07_CREATE_CALLBACK_TASK', $2, '{}'::jsonb)`,
        [taskAuditId, randomUUID()],
      );
      await client.query(
        `INSERT INTO foundation.callback_requests
           (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
            call_number_period_id, call_permission_at, call_policy_override,
            correlation_id, audit_id, idempotency_key, fingerprint_key_id, fingerprint)
         VALUES ($1, 'CALLBACK', $2, $3, $4, $5, $6, 'REQUEST',
                 $7, clock_timestamp(), false,
                 $8, $9, $10, 'hmac-2026-01', $11)`,
        [
          hiddenTaskId,
          manualAccount.identityId,
          manualReceipt.requestId,
          manualAccount.endpointId,
          manualAccount.bindingId,
          fixture.cityId,
          manualAccount.numberPeriodId,
          randomUUID(),
          taskAuditId,
          randomUUID(),
          randomBytes(32),
        ],
      );
    });

    const visibleInquiry = await createGeneralInquiry(
      fixture.runtime,
      { ring, environment: 'SYNTHETIC', gate },
      {
        context: manualAccount.context,
        cityId: fixture.cityId,
        text: 'General inquiry remains visible without staffEvidence',
        idempotencyKey: randomUUID(),
      },
    );

    const guardedNoEvidence = await createP07GuardedPool(fixture.migrator, fixture.database);
    let closeNoEvidenceApp: (() => Promise<void>) | undefined;
    try {
      const noEvidenceService = new RequestIntake(
        guardedNoEvidence.pool,
        createFormService(guardedNoEvidence.pool),
        new AuthorizationService(guardedNoEvidence.pool),
        {
          ring,
          keySlots,
          environment: 'SYNTHETIC',
          channelEnvironment: 'SYNTHETIC',
          currentPolicyId: fixture.policyId,
          supportedPolicies,
          formSourceEntryId: draftBasis.sourceEntryId,
          contactTasks: {
            gate,
            audit,
            staffCapability,
          } satisfies Omit<ContactTasksPorts, 'ring' | 'keySlots' | 'environment'>,
        },
      );
      const readiness = {
        requestEffectsReady: () => Promise.resolve(true),
        requestIntakeReady: () => Promise.resolve(true),
        formSessionReady: () => Promise.resolve(true),
      };
      const moduleRef = await Test.createTestingModule({
        controllers: [RequestIntakeController],
        providers: [
          {
            provide: REQUEST_INTAKE_HTTP,
            useValue: { service: noEvidenceService, readiness, origin: ORIGIN, staff: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
          },
        ],
      }).compile();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      const noEvidenceApp = moduleRef.createNestApplication({ bodyParser: false });
      noEvidenceApp.use(intakeBody(readiness));
      noEvidenceApp.useGlobalFilters(new IntakeProblemFilter());
      await noEvidenceApp.init();
      closeNoEvidenceApp = () => noEvidenceApp.close();
      const noEvidenceServer = noEvidenceApp.getHttpServer() as Server;

      const res = await request(noEvidenceServer)
        .get(`/api/v1/crm/contact-tasks?cityId=${fixture.cityId}&state=OPEN`)
        .set('Origin', ORIGIN)
        .set('Cookie', staff1Session.cookie);
      expect(res.status).toBe(200);
      const items = (res.body as HttpBody<{ items: Array<{ id: string }> }>).data.items;
      expect(items.some((i) => i.id === hiddenTaskId)).toBe(false);
      expect(items.some((i) => i.id === visibleInquiry.task.id)).toBe(true);
    } finally {
      await closeNoEvidenceApp?.();
      await guardedNoEvidence.release();
    }
  }, 60_000);
});
