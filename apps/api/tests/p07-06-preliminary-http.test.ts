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
import { DUMMY_PASSWORD_HASH } from '../src/staff/password.js';
import type { StaffEvidence, StaffEvidencePort, StaffEvidencePurpose } from '../src/requests/intake/basis.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import { requestRow } from '../src/requests/intake/store.js';
import { createPreliminary, PHONE_INTAKE_MARKER } from '../src/requests/intake/preliminary.js';
import type { PreliminaryPorts } from '../src/requests/intake/preliminary.js';
import { RequestIntake } from '../src/requests/intake/service.js';
import { policyPairKey } from '../src/requests/workflow/registry.js';
import { readTimeline } from '../src/requests/card/store.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import { createMemoryKeySlots } from './p07-05-test-helpers.js';
import {
  channelContext, channelProof, createDraftBasis, createFormSession, harness, sampleDraft,
} from './p07-preliminary-fixture.js';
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

p07DatabaseIntegration('P07-06b preliminary & phone intake HTTP routes (§2.5)', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let releasePool: () => Promise<void>;
  let service: RequestIntake;
  let managerStaffId: string;
  let adminSession: { cookie: string; csrf: string };
  let prelimOnlySession: { cookie: string; csrf: string };
  let connection: ConnectionRow;
  let basis: DraftBasis;
  let ports: PreliminaryPorts;
  let verifyCallEnabled = true;
  let openRegistryEnabled = true;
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
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    basis = await createDraftBasis(fixture);
    const h = harness(fixture, basis);
    ports = h.ports({
      limits: {
        issueSource: null, issueGlobal: null, matchStaff: 10, matchCity: 10,
        invitationIssue: 10, invitationRedeem: 10,
      },
    });

    managerStaffId = randomUUID();
    const prelimStaffId = randomUUID();
    const prelimRoleId = randomUUID();
    const prelimRoleCode = `CUSTOM_${prelimRoleId.replaceAll('-', '').toUpperCase()}`;
    const pwHash = DUMMY_PASSWORD_HASH;
    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'Prelim Manager'),
                ($2, 'MANAGER', 'ACTIVE', 0, 'Prelim Only')`,
        [managerStaffId, prelimStaffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $3, $5), ($2, $4, $5)`,
        [managerStaffId, prelimStaffId, `mgr-${managerStaffId.slice(0, 8)}`, `pre-${prelimStaffId.slice(0, 8)}`, pwHash],
      );
      await client.query(
        `INSERT INTO foundation.roles (id, code, name, description, created_by, updated_by)
         VALUES ($1, $2, 'Prelim Derived Only', 'Custom role with zero stored role_permissions for D72', $3, $3)`,
        [prelimRoleId, prelimRoleCode, fixture.staffId],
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
         SELECT $2::uuid, $4::uuid, $6::uuid, $5::uuid`,
        [randomUUID(), randomUUID(), managerStaffId, prelimStaffId, fixture.staffId, prelimRoleId],
      );
      await client.query(
        `INSERT INTO foundation.staff_admin_city_assignments (id, staff_id, city_id, granted_by)
         VALUES ($1, $3, $5, $6), ($2, $4, $5, $6)`,
        [randomUUID(), randomUUID(), managerStaffId, prelimStaffId, fixture.cityId, fixture.staffId],
      );
    });
    adminSession = await createStaffSession(fixture, managerStaffId);
    prelimOnlySession = await createStaffSession(fixture, prelimStaffId);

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
    const form = new FormSessionService(guarded.pool, {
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
        Promise.resolve(
          openRegistryEnabled
            ? (ev: StaffEvidence) => issuedEvidence.get(ev.id)?.procedureRevision === ev.procedureRevision
            : (undefined as unknown as (ev: StaffEvidence) => boolean),
        ),
    };
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    service = new RequestIntake(guarded.pool, form, authz, {
      ring: h.ring,
      keySlots,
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
        verifyCall: () => Promise.resolve(verifyCallEnabled),
      },
      syntheticChannel: () => true,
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
    await closeApp();
    await releasePool();
    await fixture.close();
  });

  it('executes A1.2 end-to-end: list (no requests.read + X-Staff-CSRF) -> match -> redeem -> card -> confirm -> issue -> cancel -> DO_NOT_CALL', async () => {
    const fSession = await createFormSession(fixture);
    const draft1 = sampleDraft(fixture, fSession.consentId, basis.categoryId);
    const created = await fixture.asRuntime(async (client) => await createPreliminary(client, ports, {
      sessionId: fSession.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      key: randomUUID(),
      draft: draft1,
      publicationIds: [],
    }));

    const listRes = await request(server)
      .get(`/api/v1/crm/preliminary-intakes?cityId=${fixture.cityId}`)
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-Auth-Request', '1');
    expect(listRes.status).toBe(200);
    expect(listRes.headers['x-staff-csrf']).toBe(prelimOnlySession.csrf);
    const listBody = listRes.body as HttpBody<{ items: Array<Record<string, unknown>> }>;
    expect(listBody.data.items).toEqual([
      expect.objectContaining({
        preliminaryId: created.preliminaryId,
        cityId: fixture.cityId,
        state: 'OPEN',
        version: 1,
      }),
    ]);
    expect(JSON.stringify(listBody)).not.toContain(created.code);

    const foreignList = await request(server)
      .get(`/api/v1/crm/preliminary-intakes?cityId=${randomUUID()}`)
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie);
    expect(foreignList.status).toBe(404);

    const matchRes = await request(server)
      .post('/api/v1/crm/preliminary-intakes/matches')
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-Auth-Request', '1')
      .send({ cityId: fixture.cityId, code: created.code });
    expect(matchRes.status).toBe(200);
    expect((matchRes.body as HttpBody<{ preliminaryId: string }>).data.preliminaryId).toBe(created.preliminaryId);

    const { rows: [auditRow] } = await fixture.migrator.query<{ outcome: string }>(
      'SELECT outcome FROM foundation.intake_preliminary_match_attempts WHERE preliminary_id=$1 LIMIT 1',
      [created.preliminaryId],
    );
    expect(auditRow?.outcome).toBe('FOUND');

    const validRedeemContact = {
      mode: 'PHONE',
      name: 'A1.2 User',
      phone: '+15550107771',
      phonePermission: true,
      phoneEvidenceId: randomUUID(),
    };

    const redeemDeniedPrelimOnly = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-CSRF-Token', prelimOnlySession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '"v1"')
      .send({
        cityId: fixture.cityId, code: created.code, evidenceId: randomUUID(),
        contact: validRedeemContact,
      });
    expect(redeemDeniedPrelimOnly.status).toBe(403);
    expect((redeemDeniedPrelimOnly.body as HttpBody).code).toBe('FORBIDDEN');

    const redeemNoIfMatch = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .send({
        cityId: fixture.cityId, code: created.code, evidenceId: randomUUID(),
        contact: validRedeemContact,
      });
    expect(redeemNoIfMatch.status).toBe(428);
    expect((redeemNoIfMatch.body as HttpBody).code).toBe('PRECONDITION_REQUIRED');

    const redeemWrongVer = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '"v99"')
      .send({
        cityId: fixture.cityId, code: created.code, evidenceId: randomUUID(),
        contact: validRedeemContact,
      });
    expect(redeemWrongVer.status).toBe(412);
    expect((redeemWrongVer.body as HttpBody).code).toBe('VERSION_MISMATCH');

    const redeemIncompleteContact = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '"v1"')
      .send({
        cityId: fixture.cityId, code: created.code, evidenceId: randomUUID(),
        contact: { name: 'A1.2 User', phone: '+15550107771' },
      });
    expect(redeemIncompleteContact.status).toBe(422);
    expect((redeemIncompleteContact.body as HttpBody).code).toBe('SEMANTIC');

    const redeemKey = randomUUID();
    const redeemEvidenceId = randomUUID();
    issueRepairEvidence({
      staffId: managerStaffId,
      key: redeemKey,
      body: decodeManualRepair({
        address: draft1.address,
        appliance: draft1.appliance,
        fault: draft1.fault,
        type: 'REPAIR',
        sourceEntryId: basis.sourceEntryId,
        evidenceId: redeemEvidenceId,
        contact: validRedeemContact,
      }),
    });

    const redeemRes = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${created.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', redeemKey)
      .set('If-Match', '"v1"')
      .send({
        cityId: fixture.cityId, code: created.code, evidenceId: redeemEvidenceId,
        contact: validRedeemContact,
      });
    expect(redeemRes.status).toBe(200);
    const redeemBody = redeemRes.body as HttpBody<{
      requestId: string; status: string; version: number; contactRevisionId: string; commandEtag: string; replayed: boolean;
    }>;
    expect(redeemBody.data).toMatchObject({ status: 'NEW', version: 1, replayed: false });
    const { requestId, contactRevisionId, commandEtag: etagV1 } = redeemBody.data;

    const cardRes = await request(server)
      .get(`/api/v1/requests/${requestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(cardRes.status).toBe(200);
    const cardBody = cardRes.body as HttpBody<{
      contactRevisionId: string;
      callPolicy: string | null;
      phoneLink: { activeInvitationId: string | null; contactAttestation: string | null };
    }>;
    expect(cardBody.data.contactRevisionId).toBe(contactRevisionId);
    expect(cardBody.data.callPolicy).toBeNull();
    expect(cardBody.data.phoneLink).toEqual({
      activeInvitationId: null,
      contactAttestation: 'MANAGER_ENTERED_UNVERIFIED',
    });

    const cardDeniedPrelimOnly = await request(server)
      .get(`/api/v1/requests/${requestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(cardDeniedPrelimOnly.status).toBe(403);
    expect((cardDeniedPrelimOnly.body as HttpBody).code).toBe('FORBIDDEN');

    const confirmNoIfMatch = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-callbacks/confirm`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .send({ contactRevisionId, callRef: 'call-a12-1' });
    expect(confirmNoIfMatch.status).toBe(428);

    const confirmRes = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-callbacks/confirm`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', etagV1)
      .send({ contactRevisionId, callRef: 'call-a12-1' });
    expect(confirmRes.status).toBe(200);
    const confirmBody = confirmRes.body as HttpBody<{ version: number; commandEtag: string }>;
    expect(confirmBody.data.version).toBe(2);
    const etagV2 = confirmBody.data.commandEtag;
    expect(etagV2).not.toBe(etagV1);

    const issueRes = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-links`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', etagV2)
      .send({ contactRevisionId, callRef: 'call-a12-1' });
    expect(issueRes.status).toBe(200);
    const issueBody = issueRes.body as HttpBody<{ invitationId: string; requestId: string; state: string }>;
    expect(issueBody.data).toMatchObject({ requestId, state: 'ISSUED' });
    const invitationId = issueBody.data.invitationId;

    const cancelLinkRes = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-links/${invitationId}/cancel`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', etagV2)
      .send({ contactRevisionId });
    expect(cancelLinkRes.status).toBe(200);
    expect((cancelLinkRes.body as HttpBody).data).toMatchObject({ invitationId, state: 'REVOKED' });

    // Preliminary draft with noCall=true exercises DO_NOT_CALL insertion on redeemPreliminary + card projection.
    const noCallSession = await createFormSession(fixture);
    const noCallDraft = { ...sampleDraft(fixture, noCallSession.consentId, basis.categoryId), noCall: true };
    const noCallCreated = await fixture.asRuntime(async (client) => await createPreliminary(client, ports, {
      sessionId: noCallSession.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      key: randomUUID(),
      draft: noCallDraft,
      publicationIds: [],
    }));
    const noCallKey = randomUUID();
    const noCallEvidenceId = randomUUID();
    const noCallContact = {
      mode: 'PHONE',
      name: 'NoCall User',
      phone: '+15550107772',
      phonePermission: true,
      phoneEvidenceId: randomUUID(),
    };
    issueRepairEvidence({
      staffId: managerStaffId,
      key: noCallKey,
      body: decodeManualRepair({
        address: noCallDraft.address,
        appliance: noCallDraft.appliance,
        fault: noCallDraft.fault,
        type: 'REPAIR',
        sourceEntryId: basis.sourceEntryId,
        evidenceId: noCallEvidenceId,
        contact: noCallContact,
      }),
    });
    const noCallRedeem = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${noCallCreated.preliminaryId}/redeem`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', noCallKey)
      .set('If-Match', '"v1"')
      .send({
        cityId: fixture.cityId, code: noCallCreated.code, evidenceId: noCallEvidenceId,
        contact: noCallContact,
      });
    expect(noCallRedeem.status).toBe(200);
    const noCallRequestId = (noCallRedeem.body as HttpBody<{ requestId: string }>).data.requestId;
    const noCallCard = await request(server)
      .get(`/api/v1/requests/${noCallRequestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(noCallCard.status).toBe(200);
    expect((noCallCard.body as HttpBody<{ callPolicy: string | null }>).data.callPolicy).toBe('DO_NOT_CALL');
  });

  it('cancels a preliminary draft and executes A3 phone-intakes -> confirm -> issue (with replay) -> BindPhoneRequestEndpoint -> timeline', async () => {
    const fSession = await createFormSession(fixture);
    const draft2 = await fixture.asRuntime(async (client) => await createPreliminary(client, ports, {
      sessionId: fSession.sessionId,
      sessionRecheck: () => Promise.resolve(new Date()),
      key: randomUUID(),
      draft: sampleDraft(fixture, fSession.consentId, basis.categoryId),
      publicationIds: [],
    }));

    const cancelRes = await request(server)
      .post(`/api/v1/crm/preliminary-intakes/${draft2.preliminaryId}/cancel`)
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-CSRF-Token', prelimOnlySession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '"v1"')
      .send({ reason: 'CLIENT_DECLINED' });
    expect(cancelRes.status).toBe(200);
    expect((cancelRes.body as HttpBody).data).toEqual({
      preliminaryId: draft2.preliminaryId,
      state: 'CANCELLED',
      version: 2,
      replayed: false,
    });

    const phoneIntakeKey = randomUUID();
    const phoneBody = {
      cityId: fixture.cityId,
      request: {
        type: 'REPAIR',
        sourceEntryId: basis.sourceEntryId,
        evidenceId: randomUUID(),
        appliance: { categoryId: basis.categoryId, modelText: 'Samsung A1' },
        fault: { faultIds: [], otherDescription: 'Fault' },
        address: { street: 'Pine', building: '3' },
        contact: { mode: 'PHONE', name: 'A3 User', phone: '+15550108881', phonePermission: true, phoneEvidenceId: randomUUID() },
      },
    };
    issueRepairEvidence({
      staffId: managerStaffId,
      key: phoneIntakeKey,
      body: decodeManualRepair(phoneBody.request),
    });

    const createRes = await request(server)
      .post('/api/v1/crm/phone-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', phoneIntakeKey)
      .send(phoneBody);
    expect(createRes.status).toBe(201);
    const createBody = createRes.body as HttpBody<{ requestId: string; contactRevisionId: string; commandEtag: string }>;
    const { requestId, contactRevisionId, commandEtag: etag1 } = createBody.data;

    const replayCreate = await request(server)
      .post('/api/v1/crm/phone-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', phoneIntakeKey)
      .send(phoneBody);
    expect(replayCreate.status).toBe(200);
    expect((replayCreate.body as HttpBody).data).toMatchObject({ requestId, contactRevisionId, commandEtag: etag1, replayed: true });

    const confirmRes = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-callbacks/confirm`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', etag1)
      .send({ contactRevisionId, callRef: 'call-a3-1' });
    expect(confirmRes.status).toBe(200);
    const etag2 = (confirmRes.body as HttpBody<{ commandEtag: string }>).data.commandEtag;

    const issueKey = randomUUID();
    const issueRes = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-links`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', issueKey)
      .set('If-Match', etag2)
      .send({ contactRevisionId, callRef: 'call-a3-1' });
    expect(issueRes.status).toBe(200);
    const { invitationId, token } = (issueRes.body as HttpBody<{ invitationId: string; token: string }>).data;
    expect(token.length).toBeGreaterThan(0);

    const replayIssue = await request(server)
      .post(`/api/v1/requests/${requestId}/phone-links`)
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', issueKey)
      .set('If-Match', etag2)
      .send({ contactRevisionId, callRef: 'call-a3-1' });
    expect(replayIssue.status).toBe(200);
    expect((replayIssue.body as HttpBody<{ token: string }>).data.token).toBe('');

    const subject = randomUUID();
    const rowForBind = await fixture.asRuntime((client) => requestRow(client, requestId, false));
    if (!rowForBind) { throw new Error('Missing row'); }
    await service.bindPhoneRequestEndpoint({
      invitationId,
      token,
      key: randomUUID(),
      ifMatch: requestRepresentation('C', rowForBind, true).etag,
      channel: channelContext(connection.id, subject),
      proof: channelProof({ connectionId: connection.id, subject, number: '+15550108881' }),
      consentDocumentVersionId: fixture.consentDocumentVersionId,
      consentEvidenceRef: randomUUID(),
      acceptedTerms: true,
    });

    const timeline = await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, requestId, false);
      if (!row) { throw new Error('Missing row'); }
      return await readTimeline(client, row, true);
    });
    expect(timeline.items.map(item => item.command)).toEqual([
      'BindPhoneRequestEndpoint',
      'ConfirmPhoneCallback',
      'CreateRepair',
    ]);
    expect(PHONE_INTAKE_MARKER).toBe('PHONE_INTAKE');

    // Unissued evidence is rejected by real confirmEvidence -> 403 FORBIDDEN.
    const unissuedEvidence = await request(server)
      .post('/api/v1/crm/phone-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .send(phoneBody);
    expect(unissuedEvidence.status).toBe(403);
    expect((unissuedEvidence.body as HttpBody).code).toBe('FORBIDDEN');

    verifyCallEnabled = false;
    openRegistryEnabled = false;
    try {
      const noVerify = await request(server)
        .post(`/api/v1/requests/${requestId}/phone-callbacks/confirm`)
        .set('Origin', ORIGIN)
        .set('Cookie', adminSession.cookie)
        .set('X-CSRF-Token', adminSession.csrf)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', etag2)
        .send({ contactRevisionId, callRef: 'call-a3-1' });
      expect(noVerify.status).toBe(404);

      const noRegistry = await request(server)
        .get(`/api/v1/requests/${requestId}/card`)
        .set('Origin', ORIGIN)
        .set('Cookie', adminSession.cookie)
        .set('X-Auth-Request', '1')
        .set('X-CRM-Contract-Version', 'p07-v1');
      expect(noRegistry.status).toBe(503);
      expect((noRegistry.body as HttpBody).code).toBe('NOT_READY');
    } finally {
      verifyCallEnabled = true;
      openRegistryEnabled = true;
    }
  });

  it('enforces NIT-04 unexpected header rejection and decodeManualRepair validation on preliminary/phone-intakes', async () => {
    const matchWithIfMatch = await request(server)
      .post('/api/v1/crm/preliminary-intakes/matches')
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-Auth-Request', '1')
      .set('If-Match', '"v1"')
      .send({ cityId: fixture.cityId, code: '123456' });
    expect(matchWithIfMatch.status).toBe(400);
    expect((matchWithIfMatch.body as HttpBody).code).toBe('MALFORMED');

    const matchWithIdempotency = await request(server)
      .post('/api/v1/crm/preliminary-intakes/matches')
      .set('Origin', ORIGIN)
      .set('Cookie', prelimOnlySession.cookie)
      .set('X-Auth-Request', '1')
      .set('Idempotency-Key', randomUUID())
      .send({ cityId: fixture.cityId, code: '123456' });
    expect(matchWithIdempotency.status).toBe(400);
    expect((matchWithIdempotency.body as HttpBody).code).toBe('MALFORMED');

    const phoneWithIfMatch = await request(server)
      .post('/api/v1/crm/phone-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .set('If-Match', '"v1"')
      .send({ cityId: fixture.cityId, request: {} });
    expect(phoneWithIfMatch.status).toBe(400);
    expect((phoneWithIfMatch.body as HttpBody).code).toBe('MALFORMED');

    const invalidPhoneBody = await request(server)
      .post('/api/v1/crm/phone-intakes')
      .set('Origin', ORIGIN)
      .set('Cookie', adminSession.cookie)
      .set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID())
      .send({
        cityId: fixture.cityId,
        request: {
          type: 'REPAIR',
          sourceEntryId: basis.sourceEntryId,
          evidenceId: randomUUID(),
          appliance: { categoryId: basis.categoryId, modelText: 'Samsung A1' },
          fault: { faultIds: [], otherDescription: 'Fault' },
          address: { street: 'Pine', building: '3' },
          contact: { mode: 'PHONE', name: 'A3 User', phone: '+15550108881', phonePermission: false, phoneEvidenceId: 'not-a-uuid' },
        },
      });
    expect(invalidPhoneBody.status).toBe(422);
    expect((invalidPhoneBody.body as HttpBody).code).toBe('SEMANTIC');
  });
});
