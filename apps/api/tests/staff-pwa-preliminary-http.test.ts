import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { decodeP05ManualRequest, P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import type { P05ManualRepairRequest } from '@fixlevelup/p03-contracts/p05';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { AuthorizationService } from '../src/authz/authorization.service.js';
import { lockAccessPolicy } from '../src/authz/rbac-lock.js';
import { F_COOKIE_PREFIX, F_GROUP_COOKIE } from '../src/form-session/contract.js';
import { FORM_SESSION_HTTP_DEPS, FormSessionController } from '../src/form-session/controller.js';
import { FormSessionService } from '../src/form-session/service.js';
import type { AdmissionBinding } from '../src/infrastructure/admission/admission.js';
import { admittedPool } from '../src/infrastructure/admission/pool-guard.js';
import type { GuardedPool } from '../src/infrastructure/admission/pool-guard.js';
import { admitProcess, launchBindingOf } from '../src/infrastructure/admission/process-admission.js';
import type { ChildHandshake } from '../src/infrastructure/admission/process-admission.js';
import { canonicalJson, signProof } from '../src/infrastructure/admission/proof.js';
import type { LaunchProofPayload } from '../src/infrastructure/admission/proof.js';
import { loadRuntimeAdmission, witnessKeyForInstance } from '../src/infrastructure/admission/runtime-admission.js';
import { holdWitness, releaseWitness } from '../src/infrastructure/admission/witness.js';
import { P07_HISTORY_MANIFEST_DIGEST, P07_PHYSICAL_CONTRACT_DIGEST } from '../src/infrastructure/database/p07-profile-catalog.js';
import type { StaffEvidence, StaffEvidencePort, StaffEvidencePurpose } from '../src/requests/intake/basis.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import type { PreliminaryPorts } from '../src/requests/intake/preliminary.js';
import { RequestIntake } from '../src/requests/intake/service.js';
import { policyPairKey } from '../src/requests/workflow/registry.js';
import { ProblemFilter } from '../src/runtime/problem.filter.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { DUMMY_PASSWORD_HASH } from '../src/staff/password.js';
import { PublicWarrantyCardController } from '../src/staff-notifications/index.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { createMemoryKeySlots } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import { createDraftBasis, harness, sampleDraft } from './p07-preliminary-fixture.js';
import type { DraftBasis } from './p07-preliminary-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);

interface IssuedEvidence {
  readonly id: string;
  readonly purpose: StaffEvidencePurpose;
  readonly staffId: string;
  readonly target: string;
  readonly canonicalIntent: string;
  readonly procedureRevision: string;
  readonly validUntil: Date;
}

function decodeManualRepair(body: unknown): P05ManualRepairRequest {
  try {
    const decoded = decodeP05ManualRequest(body);
    if (decoded.type === 'REPAIR' && decoded.contact.mode === 'PHONE') {
      return decoded;
    }
  } catch (error) {
    if (!(error instanceof P05DecodeError)) { throw error; }
  }
  throw new Error('Expected valid P05 PHONE repair body');
}

function extractSetCookiePair(headers: Record<string, unknown>, name: string): string {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
  const found = list.find((entry) => entry.startsWith(`${name}=`));
  if (!found) {
    throw new Error(`Missing Set-Cookie for ${name}`);
  }
  const semi = found.indexOf(';');
  return semi >= 0 ? found.slice(0, semi) : found;
}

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

async function createStaffSession(fixture: P07Fixture, staffId: string): Promise<{ cookie: string; csrf: string }> {
  const token = randomBytes(32).toString('base64url');
  await fixture.migrator.query(
    `INSERT INTO foundation.web_sessions
       (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
     SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
       FROM foundation.staff s WHERE s.id = $2`,
    [randomUUID(), staffId, createHash('sha256').update(token).digest('hex')],
  );
  return { cookie: `${SESSION_COOKIE_NAME}=${token}`, csrf: staffSessionCsrf(token, CSRF_SECRET) };
}

p07DatabaseIntegration('STAFF-PWA public preliminary HTTP bridge & warranty card skeleton (§5)', () => {
  let fixture: P07Fixture;
  let closeFixture: (() => Promise<void>) | undefined;
  let releasePool: (() => Promise<void>) | undefined;
  let intakeServer: Server;
  let closeIntakeApp: (() => Promise<void>) | undefined;
  let warrantyServer: Server;
  let closeWarrantyApp: (() => Promise<void>) | undefined;
  let managerStaffId: string;
  let managerSession: { cookie: string; csrf: string };
  let basis: DraftBasis;
  let ports: PreliminaryPorts;
  const issuedEvidence = new Map<string, IssuedEvidence>();

  function issueRepairEvidence(input: { staffId: string; key: string; body: P05ManualRepairRequest }): void {
    const target = canonicalJson({
      cityId: fixture.cityId,
      cityVersionId: fixture.cityVersionId,
      sourceVersionId: basis.sourceVersionId,
      operation: 'CreateRepair',
      key: input.key,
    });
    const canonicalIntent = canonicalJson(input.body);
    const validUntil = new Date(Date.now() + 3_600_000);
    issuedEvidence.set(input.body.evidenceId, {
      id: input.body.evidenceId,
      purpose: 'MANUAL_INTAKE',
      staffId: input.staffId,
      target,
      canonicalIntent,
      procedureRevision: 'p05-manual-intake-r1',
      validUntil,
    });
    if (input.body.contact.mode === 'PHONE') {
      issuedEvidence.set(input.body.contact.phoneEvidenceId, {
        id: input.body.contact.phoneEvidenceId,
        purpose: 'PHONE_GIVE',
        staffId: input.staffId,
        target,
        canonicalIntent,
        procedureRevision: 'p05-manual-intake-r1',
        validUntil,
      });
    }
  }

  beforeAll(async () => {
    fixture = await startP07Database();
    closeFixture = () => fixture.close();
    basis = await createDraftBasis(fixture);
    ports = harness(fixture, basis).ports({
      limits: {
        issueSource: null, issueGlobal: null, matchStaff: 10, matchCity: 10,
        invitationIssue: 10, invitationRedeem: 10,
      },
    });

    managerStaffId = randomUUID();
    const unassignedManagerId = randomUUID();
    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'PWA Prelim Manager'),
                ($2, 'MANAGER', 'ACTIVE', 0, 'PWA Unassigned Manager')`,
        [managerStaffId, unassignedManagerId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $2, $3)`,
        [managerStaffId, `mgr-${managerStaffId.slice(0, 8)}`, DUMMY_PASSWORD_HASH],
      );
      await client.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         SELECT r.id, p.code, 'CITY', true
           FROM foundation.roles r
          CROSS JOIN (VALUES ('requests.read'), ('requests.create'), ('requests.review'), ('requests.cancel')) AS p(code)
          WHERE r.role_type = 'SYSTEM' AND r.code = 'MANAGER' AND r.status = 'ACTIVE'
          ON CONFLICT DO NOTHING`,
      );
      await client.query(
        `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
         SELECT gen_random_uuid(), m.staff_id, r.id, $2::uuid
           FROM foundation.roles r
          CROSS JOIN unnest($1::uuid[]) AS m(staff_id)
          WHERE r.role_type = 'SYSTEM' AND r.code = 'MANAGER' AND r.status = 'ACTIVE'`,
        [[managerStaffId, unassignedManagerId], fixture.staffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_admin_city_assignments (id, staff_id, city_id, granted_by)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), managerStaffId, fixture.cityId, fixture.staffId],
      );
    });
    managerSession = await createStaffSession(fixture, managerStaffId);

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

    const authz = new AuthorizationService(guarded.pool);
    const formService = new FormSessionService(guarded.pool, {
      origin: ORIGIN,
      csrfKeyring: { current: { keyId: 'csrf-pwa-1', secret: randomBytes(32) } },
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
    const staffEvidence: StaffEvidencePort = {
      verify: (_client, expected) => {
        const found = issuedEvidence.get(expected.id);
        return Promise.resolve(
          found?.purpose === expected.purpose
            && found.staffId === expected.staffId
            && found.target === expected.target
            && found.canonicalIntent === expected.canonicalIntent
            ? found
            : undefined,
        );
      },
      isCurrent: (_client, ev) =>
        Promise.resolve(issuedEvidence.get(ev.id)?.procedureRevision === ev.procedureRevision),
      openRegistry: () =>
        Promise.resolve((ev: StaffEvidence) => issuedEvidence.get(ev.id)?.procedureRevision === ev.procedureRevision),
    };
    const service = new RequestIntake(guarded.pool, formService, authz, {
      ring: harness(fixture, basis).ring,
      keySlots: createMemoryKeySlots('SYNTHETIC'),
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      currentPolicyId: fixture.policyId,
      supportedPolicies: new Map([[policyPairKey(pkgRow.workflow_version, pkgRow.policy_revision), pkgRow.metadata_sha256]]),
      formSourceEntryId: basis.sourceEntryId,
      staffEvidence,
      preliminary: {
        codeTtlMs: ports.codeTtlMs,
        invitationTtlMs: ports.invitationTtlMs,
        draftTtlMs: ports.draftTtlMs,
        limits: ports.limits,
        serviceNumber: () => Promise.resolve('+79000000000'),
        verifyCall: () => Promise.resolve(true),
      },
      syntheticChannel: () => true,
    });

    const readiness = {
      requestEffectsReady: () => Promise.resolve(true),
      requestIntakeReady: () => Promise.resolve(true),
      formSessionReady: () => Promise.resolve(true),
    };

    const intakeMod = await Test.createTestingModule({
      controllers: [FormSessionController, RequestIntakeController],
      providers: [
        {
          provide: FORM_SESSION_HTTP_DEPS,
          useValue: { service: formService, database: readiness, config: { origin: ORIGIN } },
        },
        {
          provide: REQUEST_INTAKE_HTTP,
          useValue: { service, readiness, origin: ORIGIN, staff: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        },
      ],
    }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const intakeApp = intakeMod.createNestApplication({ logger: false, bodyParser: false });
    intakeApp.use(intakeBody(readiness));
    intakeApp.useGlobalFilters(new IntakeProblemFilter());
    await intakeApp.init();
    intakeServer = intakeApp.getHttpServer() as Server;
    closeIntakeApp = () => intakeApp.close();

    // Separate app matching AppModule global ProblemFilter + intakeBody (boundedJsonForFormSession)
    // to verify PublicWarrantyCardController is excluded from withinNamespace even when formSessionReady is false.
    const warrantyReadiness = {
      requestEffectsReady: () => Promise.resolve(false),
      requestIntakeReady: () => Promise.resolve(false),
      formSessionReady: () => Promise.resolve(false),
    };
    const warrantyMod = await Test.createTestingModule({
      controllers: [PublicWarrantyCardController],
    }).compile();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    const warrantyApp = warrantyMod.createNestApplication({ logger: false, bodyParser: false });
    warrantyApp.use(intakeBody(warrantyReadiness));
    warrantyApp.useGlobalFilters(new ProblemFilter(new SafeLogger('api')));
    await warrantyApp.init();
    warrantyServer = warrantyApp.getHttpServer() as Server;
    closeWarrantyApp = () => warrantyApp.close();
  }, 120_000);

  afterAll(async () => {
    try {
      await closeIntakeApp?.();
    } finally {
      try {
        await closeWarrantyApp?.();
      } finally {
        try {
          await releasePool?.();
        } finally {
          await closeFixture?.();
        }
      }
    }
  }, 120_000);

  async function openPublicFProof(): Promise<{
    readonly selector: string;
    readonly csrfToken: string;
    readonly cookie: string;
    readonly consentId: string;
  }> {
    const groupRes = await request(intakeServer)
      .post('/api/v1/public/form-session/browser')
      .set('Origin', ORIGIN)
      .set('X-Form-Session-Bootstrap', '1')
      .send({});
    expect(groupRes.status).toBe(200);
    const groupCookie = extractSetCookiePair(groupRes.headers, F_GROUP_COOKIE);

    const sessionRes = await request(intakeServer)
      .post('/api/v1/public/form-sessions')
      .set('Origin', ORIGIN)
      .set('Cookie', groupCookie)
      .send({});
    expect(sessionRes.status).toBe(201);
    const { sessionId, csrfToken } = (sessionRes.body as { data: { sessionId: string; csrfToken: string } }).data;
    const fCookie = extractSetCookiePair(sessionRes.headers, `${F_COOKIE_PREFIX}${sessionId}`);
    const cookie = `${groupCookie}; ${fCookie}`;

    const evidenceRef = randomUUID();
    const consentRes = await request(intakeServer)
      .post('/api/v1/public/form-session/consents')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-Form-Session-Id', sessionId)
      .set('X-CSRF-Token', csrfToken)
      .set('Idempotency-Key', evidenceRef)
      .send({
        action: 'GIVEN',
        documentId: fixture.consentDocumentId,
        documentVersionId: fixture.consentDocumentVersionId,
        evidenceRef,
      });
    expect(consentRes.status).toBe(201);
    const { evidenceId } = (consentRes.body as { data: { evidenceId: string } }).data;

    return { selector: sessionId, csrfToken, cookie, consentId: evidenceId };
  }

  it('creates preliminary via FProof (201), replays idempotently (200 code=""), rejects D69 contact fields (422 SEMANTIC) and >16 KiB (413), serves status, and allows manager match + redeem -> CONSUMED', async () => {
    const fProof = await openPublicFProof();
    const draft = sampleDraft(fixture, fProof.consentId, basis.categoryId);
    const idemKey = randomUUID();

    // 1) POST /api/v1/public/preliminary-intakes -> 201
    const createRes = await request(intakeServer)
      .post('/api/v1/public/preliminary-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', fProof.cookie)
      .set('X-Form-Session-Id', fProof.selector)
      .set('X-CSRF-Token', fProof.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ publicationIds: [], draft });
    expect(createRes.status).toBe(201);
    expect(String(createRes.headers['cache-control'])).toContain('no-store');
    expect(createRes.headers['referrer-policy']).toBe('no-referrer');

    const created = (createRes.body as {
      data: {
        preliminaryId: string;
        code: string;
        version: number;
        replayed: boolean;
        expiresAt: string;
        serviceNumber: string;
      };
    }).data;
    expect(created.preliminaryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.code).toMatch(/^[A-HJ-NP-Z][0-9]{3}$/);
    expect(created.version).toBe(1);
    expect(created.replayed).toBe(false);
    expect(created.serviceNumber).toMatch(/^\+[1-9]\d{6,14}$/);
    expect(created.serviceNumber).toBe('+79000000000');

    // 2) Idempotent replay -> 200, replayed: true, code: ""
    const replayRes = await request(intakeServer)
      .post('/api/v1/public/preliminary-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', fProof.cookie)
      .set('X-Form-Session-Id', fProof.selector)
      .set('X-CSRF-Token', fProof.csrfToken)
      .set('Idempotency-Key', idemKey)
      .send({ publicationIds: [], draft });
    expect(replayRes.status).toBe(200);
    expect(String(replayRes.headers['cache-control'])).toContain('no-store');
    expect(replayRes.headers['referrer-policy']).toBe('no-referrer');
    expect((replayRes.body as { data: Record<string, unknown> }).data).toEqual({
      preliminaryId: created.preliminaryId,
      code: '',
      version: 1,
      replayed: true,
      expiresAt: created.expiresAt,
      serviceNumber: '+79000000000',
    });

    const { rows: notifications } = await fixture.migrator.query<{ payload: unknown }>(
      `SELECT payload FROM foundation.outbox_events
        WHERE event_type = 'STAFF_NOTIFICATION_DISPATCH' AND payload->>'entityRef' = $1`,
      [created.preliminaryId],
    );
    expect(notifications).toEqual([{ payload: {
      recipientStaffId: managerStaffId,
      eventType: 'PRELIMINARY_CALL_QUEUE',
      entityRef: created.preliminaryId,
      targetPath: '/staff/manager/preliminary',
      mirrorToMessenger: true,
    } }]);

    // 3) Contact fields in draft rejected with 422 SEMANTIC (D69)
    for (const badDraft of [
      { ...draft, clientName: 'Иван' },
      { ...draft, phone: '+79991112233' },
      {
        ...draft,
        appliance: { categoryId: basis.categoryId, modelText: 'Test', meta: { contact: { phone: '+79991112233' } } },
      },
    ]) {
      const d69Res = await request(intakeServer)
        .post('/api/v1/public/preliminary-intakes')
        .set('Origin', ORIGIN)
        .set('Cookie', fProof.cookie)
        .set('X-Form-Session-Id', fProof.selector)
        .set('X-CSRF-Token', fProof.csrfToken)
        .set('Idempotency-Key', randomUUID())
        .send({ publicationIds: [], draft: badDraft });
      expect(d69Res.status).toBe(422);
      expect((d69Res.body as { code: string }).code).toBe('SEMANTIC');
    }

    // 4) Body > 16 KiB rejected with 413
    const oversizedDraft = {
      ...draft,
      fault: { faultIds: [], otherDescription: 'x'.repeat(17_000) },
    };
    const tooLargeRes = await request(intakeServer)
      .post('/api/v1/public/preliminary-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', fProof.cookie)
      .set('X-Form-Session-Id', fProof.selector)
      .set('X-CSRF-Token', fProof.csrfToken)
      .set('Idempotency-Key', randomUUID())
      .send({ publicationIds: [], draft: oversizedDraft });
    expect(tooLargeRes.status).toBe(413);

    // 5) GET /api/v1/public/preliminary-intakes/:id/status -> OPEN without PII or code
    const statusOpenRes = await request(intakeServer)
      .get(`/api/v1/public/preliminary-intakes/${created.preliminaryId}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', fProof.cookie)
      .set('X-Form-Session-Id', fProof.selector);
    expect(statusOpenRes.status).toBe(200);
    expect(String(statusOpenRes.headers['cache-control'])).toContain('no-store');
    expect(statusOpenRes.headers['referrer-policy']).toBe('no-referrer');
    expect((statusOpenRes.body as { data: Record<string, unknown> }).data).toEqual({
      preliminaryId: created.preliminaryId,
      state: 'OPEN',
      expiresAt: created.expiresAt,
    });
    expect(JSON.stringify(statusOpenRes.body)).not.toContain(created.code);

    // 6) Manager matches & redeems -> status becomes CONSUMED
    const matchRes = await request(intakeServer)
      .post('/api/v1/crm/preliminary-intakes/matches')
      .set('Origin', ORIGIN)
      .set('Cookie', managerSession.cookie)
      .set('X-Auth-Request', '1')
      .send({ cityId: fixture.cityId, code: created.code });
    expect(matchRes.status).toBe(200);
    expect((matchRes.body as { data: { preliminaryId: string } }).data.preliminaryId).toBe(created.preliminaryId);

    const redeemKey = randomUUID();
    const redeemEvidenceId = randomUUID();
    const contact = {
      mode: 'PHONE' as const,
      name: 'Client PWA',
      phone: '+79995550101',
      phonePermission: true,
      phoneEvidenceId: randomUUID(),
    };
    issueRepairEvidence({
      staffId: managerStaffId,
      key: redeemKey,
      body: decodeManualRepair({
        address: draft.address,
        appliance: draft.appliance,
        fault: draft.fault,
        type: 'REPAIR',
        sourceEntryId: basis.sourceEntryId,
        evidenceId: redeemEvidenceId,
        contact,
      }),
    });

    const redeemRes = await request(intakeServer)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', managerSession.cookie)
      .set('X-CSRF-Token', managerSession.csrf)
      .set('Idempotency-Key', redeemKey)
      .set('If-Match', '"v1"')
      .send({
        cityId: fixture.cityId,
        code: created.code,
        evidenceId: redeemEvidenceId,
        contact,
      });
    expect(redeemRes.status).toBe(200);
    expect((redeemRes.body as { data: { status: string; version: number } }).data).toMatchObject({
      status: 'NEW',
      version: 1,
    });

    const statusConsumedRes = await request(intakeServer)
      .get(`/api/v1/public/preliminary-intakes/${created.preliminaryId}/status`)
      .set('Origin', ORIGIN)
      .set('Cookie', fProof.cookie)
      .set('X-Form-Session-Id', fProof.selector);
    expect(statusConsumedRes.status).toBe(200);
    expect((statusConsumedRes.body as { data: Record<string, unknown> }).data).toEqual({
      preliminaryId: created.preliminaryId,
      state: 'CONSUMED',
      expiresAt: created.expiresAt,
    });
  }, 120_000);

  it('serves GET /api/v1/public/warranty-cards/:token outside withinNamespace: 400 INVALID_INPUT on bad token, 503 NOT_READY on valid 43-64 char base64url token with security headers', async () => {
    for (const badToken of ['short', 'a'.repeat(42), 'a'.repeat(65), 'bad!token_1234567890123456789012345678901234']) {
      const res = await request(warrantyServer).get(`/api/v1/public/warranty-cards/${badToken}`);
      expect(res.status).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive');
      expect((res.body as { code: string }).code).toBe('INVALID_INPUT');
    }

    for (const validToken of [randomBytes(32).toString('base64url'), 'A'.repeat(64)]) {
      const res = await request(warrantyServer).get(`/api/v1/public/warranty-cards/${validToken}`);
      expect(res.status).toBe(503);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive');
      expect((res.body as { code: string }).code).toBe('NOT_READY');
    }
  });
});
