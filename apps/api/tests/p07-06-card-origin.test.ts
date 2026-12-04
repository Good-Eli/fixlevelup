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
import { FormSessionService } from '../src/form-session/service.js';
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
import { DUMMY_PASSWORD_HASH } from '../src/staff/password.js';
import { decodeP05StaffRequestData } from '@fixlevelup/p03-contracts/p05';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { currentCity } from '../src/requests/intake/basis.js';
import type { StaffEvidencePort } from '../src/requests/intake/basis.js';
import { requestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact } from '../src/requests/intake/store.js';
import { decide, policyPairKey } from '../src/requests/workflow/registry.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import { RequestIntake } from '../src/requests/intake/service.js';
import { readCard } from '../src/requests/card/store.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { createMemoryKeySlots } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import { createDraftBasis, phoneRequestWriter, sampleDraft } from './p07-preliminary-fixture.js';
import type { DraftBasis } from './p07-preliminary-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);

function testRing(): KeyringConfig {
  const key = (keyId: string, purpose: 'PAYLOAD_KEK' | 'IDEMPOTENCY_HMAC' | 'NUMBER_DIGEST') =>
    ({ keyId, purpose, material: randomBytes(32) });
  return {
    keys: [key('payload-2026-01', 'PAYLOAD_KEK'), key('hmac-2026-01', 'IDEMPOTENCY_HMAC'), key('digest-2026-01', 'NUMBER_DIGEST')],
    activeKeyId: 'payload-2026-01',
    activeHmacKeyId: 'hmac-2026-01',
    activeNumberDigestKeyId: 'digest-2026-01',
  };
}

const KEYS = testRing();
const keySlots = createMemoryKeySlots('SYNTHETIC');
const snapshots = {
  ring: KEYS,
  environment: 'SYNTHETIC' as const,
  keySlots,
};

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

interface CardResponseBody {
  data: Record<string, unknown> & {
    channel?: { provider: string; proofMethod?: string; proofAt?: string; bindingState?: string; consentState?: string } | null;
    phoneLink?: { activeInvitationId: string | null; contactAttestation: string | null } | null;
  };
  code?: string;
}

const REQUEST_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CARD_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z$/;
const UNAVAILABLE_KEYS = [
  'appointments', 'quotes', 'reports', 'payments', 'messages', 'attachments', 'comments', 'contactDetails',
] as const;

function assertClosedKeys(obj: unknown, expectedKeys: readonly string[], label: string): Record<string, unknown> {
  expect(obj && typeof obj === 'object' && !Array.isArray(obj), `${label} must be an object`).toBe(true);
  const rec = obj as Record<string, unknown>;
  expect(Object.keys(rec).sort(), `${label} closed keys`).toEqual([...expectedKeys].sort());
  return rec;
}

/** Mirrors `readRequestCard` in `apps/web/app/crm/requests/client.ts` so any schema drift fails immediately. */
function assertWebReadRequestCardContract(data: unknown, expectedId: string): void {
  const rec = assertClosedKeys(data, [
    'id', 'publicNumber', 'type', 'status', 'version', 'createdAt', 'contactMode', 'provider', 'facts',
    'canStartReview', 'unavailable', 'channel', 'callPolicy', 'contactRevisionId', 'phoneLink',
  ], 'p07-v1 card');
  const parsed = decodeP05StaffRequestData({
    id: rec['id'],
    publicNumber: rec['publicNumber'],
    type: rec['type'],
    status: rec['status'],
    version: rec['version'],
  });
  expect('id' in parsed && parsed.id === expectedId).toBe(true);
  expect(typeof rec['createdAt'] === 'string' && CARD_TS.test(rec['createdAt'])).toBe(true);
  expect(rec['contactMode'] === null || rec['contactMode'] === 'PHONE' || rec['contactMode'] === 'CHANNEL').toBe(true);
  expect(rec['provider'] === null || rec['provider'] === 'TG' || rec['provider'] === 'VK' || rec['provider'] === 'MAX').toBe(true);
  expect(typeof rec['canStartReview']).toBe('boolean');
  expect(rec['callPolicy'] === null || rec['callPolicy'] === 'DO_NOT_CALL' || rec['callPolicy'] === 'UNSPECIFIED').toBe(true);
  expect(rec['contactRevisionId'] === null || (typeof rec['contactRevisionId'] === 'string' && REQUEST_UUID.test(rec['contactRevisionId']))).toBe(true);

  const facts = assertClosedKeys(rec['facts'], ['source', 'category', 'district', 'urgency', 'coverage'], 'card.facts');
  expect(facts['source'] === null || typeof facts['source'] === 'string').toBe(true);
  expect(facts['category'] === null || typeof facts['category'] === 'string').toBe(true);
  expect(facts['district'] === null || typeof facts['district'] === 'string').toBe(true);

  const unavailable = assertClosedKeys(rec['unavailable'], UNAVAILABLE_KEYS, 'card.unavailable');
  for (const [key, val] of Object.entries(unavailable)) {
    expect(val === 'not_ready' || (val === 'available' && (key === 'comments' || key === 'contactDetails' || key === 'messages'))).toBe(true);
  }

  if (rec['channel'] !== null) {
    const ch = assertClosedKeys(rec['channel'], ['provider', 'proofMethod', 'proofAt', 'bindingState', 'consentState'], 'card.channel');
    expect(ch['provider'] === 'TG' || ch['provider'] === 'VK' || ch['provider'] === 'MAX').toBe(true);
    expect(typeof ch['proofMethod'] === 'string' && ch['proofMethod'].trim().length > 0).toBe(true);
    expect(typeof ch['proofAt'] === 'string' && CARD_TS.test(ch['proofAt'])).toBe(true);
    expect(ch['bindingState'] === 'ACTIVE' || ch['bindingState'] === 'INACTIVE').toBe(true);
    expect(ch['consentState'] === 'GIVEN' || ch['consentState'] === 'REVOKED').toBe(true);
  }

  if (rec['phoneLink'] !== null) {
    const pl = assertClosedKeys(rec['phoneLink'], ['activeInvitationId', 'contactAttestation'], 'card.phoneLink');
    expect(pl['activeInvitationId'] === null || (typeof pl['activeInvitationId'] === 'string' && REQUEST_UUID.test(pl['activeInvitationId']))).toBe(true);
    expect(
      pl['contactAttestation'] === null
      || pl['contactAttestation'] === 'MANAGER_ENTERED_UNVERIFIED'
      || pl['contactAttestation'] === 'MANAGER_CONFIRMED_CALLBACK'
      || pl['contactAttestation'] === 'CLIENT_CONFIRMED',
    ).toBe(true);
  }
}

p07DatabaseIntegration('P07-06b card origin, phoneLink, S3 & X-Staff-CSRF', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let releasePool: (() => Promise<void>) | undefined;
  let session: { cookie: string; csrf: string };
  let connection: ConnectionRow;
  let basis: DraftBasis;
  let catalog: { categoryId: string; faultId: string };
  let channelRequestId = '';
  let phoneRequestId = '';
  let manualEvidenceCurrent = true;

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    basis = await createDraftBasis(fixture);
    const staffId = randomUUID();
    const pwHash = DUMMY_PASSWORD_HASH;
    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'Card Reader')`,
        [staffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $2, $3)`,
        [staffId, `card-${staffId.slice(0, 8)}`, pwHash],
      );
      await client.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         SELECT r.id, 'requests.read', 'CITY', true FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'
         ON CONFLICT DO NOTHING`,
      );
      await client.query(
        `INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id, assigned_by)
         SELECT $1, $2, r.id, $3 FROM foundation.roles r WHERE r.role_type='SYSTEM' AND r.code='MANAGER' AND r.status='ACTIVE'`,
        [randomUUID(), staffId, fixture.staffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_admin_city_assignments (id, staff_id, city_id, granted_by)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), staffId, fixture.cityId, fixture.staffId],
      );
    });
    session = await createStaffSession(fixture, staffId);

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
      verify: () => Promise.resolve(undefined),
      isCurrent: () => Promise.resolve(manualEvidenceCurrent),
      openRegistry: () => Promise.resolve(() => manualEvidenceCurrent),
    };
    const service = new RequestIntake(guarded.pool, form, authz, {
      ring: KEYS,
      keySlots,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      currentPolicyId: fixture.policyId,
      supportedPolicies: new Map([[policyPairKey(pkgRow.workflow_version, pkgRow.policy_revision), pkgRow.metadata_sha256]]),
      formSourceEntryId: basis.sourceEntryId,
      staffEvidence,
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

    const ports: ChannelSubmitPorts = {
      ring: KEYS,
      keySlots: snapshots.keySlots,
      policyId: fixture.policyId,
      activityPolicy: () => ({ months: 6, revision: 'test-v1' }),
      city: async (client) => await currentCity(client),
      workflow: async (client, id) => {
        const { rows: [row] } = await client.query<{ workflow_version: string }>(
          'SELECT workflow_version FROM foundation.request_policy_packages WHERE id=$1', [id]);
        return row?.workflow_version ?? '';
      },
      target: (workflow) => {
        const decision = decide({ workflowVersion: workflow, command: 'CreateRepair', actor: 'C', status: null, type: null, branch: 'MESSENGER' });
        return decision.decision === 'EXECUTABLE' ? decision.target ?? 'NEW' : null;
      },
      aggregate: async (client, input) => {
        const contact = input.row.current_contact_revision_id;
        const address = input.row.current_address_revision_id;
        const appliance = input.row.current_appliance_revision_id;
        const preference = input.row.current_preference_revision_id;
        if (!contact || !address || !appliance || !preference) { throw new Error('missing revision ids'); }
        await writeContact(client, snapshots, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshots, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshots, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
      },
    };

    const now = Date.now();
    const subject = randomUUID();
    const cCreated = await fixture.asRuntime(async (client) => {
      const outcome = await applyChannelSubmit(client, ports, {
        idempotencyKey: randomUUID(),
        channel: { provider: 'TG', connectionId: connection.id, subject, environment: 'SYNTHETIC' },
        proof: {
          provider: 'TG', connectionId: connection.id, subject, method: 'SYNTHETIC_TEST',
          number: '+15550106661', payloadSha256: randomBytes(32).toString('hex'),
          issuedAt: new Date(now - 1000).toISOString(),
          admission: { receivedAt: new Date(now).toISOString(), validUntil: new Date(now + 60_000).toISOString(), fresh: true },
          senderLink: { kind: 'SYNTHETIC', synthetic: true },
        },
        form: {
          appliance: { categoryId: catalog.categoryId, modelText: 'Bosch Y' },
          fault: { faultIds: [catalog.faultId], description: 'Fault' },
          address: { street: 'Elm', building: '5' },
          noCall: false,
          consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
        },
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return outcome.receipt;
    });
    channelRequestId = cCreated.requestId;

    const writePhone = phoneRequestWriter(fixture, basis, KEYS);
    const pCreated = await fixture.asRuntime(async (client) => {
      const receipt = await writePhone(client, {
        draft: sampleDraft(fixture, randomUUID(), basis.categoryId),
        contact: { name: 'Phone Link User', phone: '+15550106662' },
        cityId: fixture.cityId,
        sessionId: randomUUID(),
        staffId: fixture.staffId,
        key: randomUUID(),
        extraDetails: {},
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      return receipt;
    });
    phoneRequestId = pCreated.requestId;
  });

  afterAll(async () => {
    await closeApp();
    await releasePool?.();
    await fixture.close();
  });

  it('handles S3 (hasChannelRequests=false) without 42P01 and returns null p07 fields including contactRevisionId', async () => {
    await fixture.asRuntime(async (client) => {
      const row = await requestRow(client, phoneRequestId, false);
      if (!row) { throw new Error('Missing phone row'); }
      const rawS3Card = await readCard(client, row, false, { contractVersion: 'p07-v1' });
      const s3Card = Object.fromEntries(Object.entries(rawS3Card).filter(([key]) => key !== 'branch'));
      expect(s3Card).toMatchObject({
        channel: null,
        callPolicy: null,
        contactRevisionId: null,
        phoneLink: null,
      });
      assertWebReadRequestCardContract({ ...s3Card, canStartReview: false }, phoneRequestId);
    });
  });

  it('returns closed DTO on p06-v1, full p07-v1 origin/phoneLink/X-Staff-CSRF, Vary, ETag, and rejects If-None-Match', async () => {
    const p06 = await request(server)
      .get(`/api/v1/requests/${channelRequestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-Auth-Request', '1');
    expect(p06.status).toBe(200);
    expect(p06.headers['vary']).toContain('X-CRM-Contract-Version');
    expect(p06.headers['x-command-etag']).toBeDefined();
    expect(p06.headers['x-staff-csrf']).toBeUndefined();
    const p06Body = p06.body as CardResponseBody;
    expect(p06Body.data.channel).toEqual({ provider: 'TG' });
    expect('branch' in p06Body.data).toBe(false);
    expect('callPolicy' in p06Body.data).toBe(false);
    expect('phoneLink' in p06Body.data).toBe(false);
    expect('contactRevisionId' in p06Body.data).toBe(false);

    const p07 = await request(server)
      .get(`/api/v1/requests/${channelRequestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(p07.status).toBe(200);
    expect(p07.headers['vary']).toContain('X-CRM-Contract-Version');
    expect(p07.headers['x-command-etag']).toBeDefined();
    expect(p07.headers['x-staff-csrf']).toBe(session.csrf);
    const p07Body = p07.body as CardResponseBody;
    assertWebReadRequestCardContract(p07Body.data, channelRequestId);
    expect(p07Body.data.channel).toMatchObject({
      provider: 'TG',
      proofMethod: 'SYNTHETIC_TEST',
      bindingState: 'ACTIVE',
      consentState: 'GIVEN',
    });
    expect(typeof p07Body.data.channel?.proofAt).toBe('string');
    expect(p07Body.data.phoneLink).toBeNull();
    const raw = JSON.stringify(p07Body);
    expect(raw).not.toContain('payloadSha256');
    expect(raw).not.toContain('payload_sha256');
    expect(raw).not.toContain('external_connection_id');
    expect(raw).not.toContain('number_digest');

    const ifNone = await request(server)
      .get(`/api/v1/requests/${channelRequestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-CRM-Contract-Version', 'p07-v1')
      .set('If-None-Match', String(p07.headers['x-command-etag']));
    expect(ifNone.status).toBe(400);
    expect((ifNone.body as CardResponseBody).code).toBe('MALFORMED');

    const phoneFull = await request(server)
      .get(`/api/v1/requests/${phoneRequestId}/card`)
      .set('Origin', ORIGIN)
      .set('Cookie', session.cookie)
      .set('X-Auth-Request', '1')
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(phoneFull.status).toBe(200);
    expect(phoneFull.headers['x-staff-csrf']).toBe(session.csrf);
    assertWebReadRequestCardContract((phoneFull.body as CardResponseBody).data, phoneRequestId);

    manualEvidenceCurrent = false;
    try {
      const restricted = await request(server)
        .get(`/api/v1/requests/${phoneRequestId}/card`)
        .set('Origin', ORIGIN)
        .set('Cookie', session.cookie)
        .set('X-Auth-Request', '1')
        .set('X-CRM-Contract-Version', 'p07-v1');
      expect(restricted.status).toBe(200);
      expect(Object.keys((restricted.body as CardResponseBody).data)).toEqual(['version']);
      expect(restricted.headers['x-staff-csrf']).toBeUndefined();
    } finally {
      manualEvidenceCurrent = true;
    }
  });

  it('keeps channel.bindingState ACTIVE after CONSENT_CHANGED and NUMBER_CHANGED successors, and INACTIVE on revocation', async () => {
    await fixture.asRuntimeTrial(async (client) => {
      const { rows: [origin] } = await client.query<{
        binding_id: string; endpoint_id: string; identity_id: string;
      }>(
        'SELECT binding_id, endpoint_id, identity_id FROM foundation.request_channel_origins WHERE request_id=$1',
        [channelRequestId],
      );
      if (!origin) { throw new Error('Missing origin'); }

      // 1. CONSENT_CHANGED: original binding revoked, new ACTIVE successor created for same (endpoint_id, identity_id).
      const consentBindingId = randomUUID();
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='CONSENT_CHANGED'
         WHERE id=$1 AND state='ACTIVE'`,
        [origin.binding_id],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
         VALUES ($1, $2, $3, 2, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
        [consentBindingId, origin.endpoint_id, origin.identity_id],
      );
      const row = await requestRow(client, channelRequestId, false);
      if (!row) { throw new Error('Missing row'); }
      const afterConsentChange = await readCard(client, row, true, { contractVersion: 'p07-v1' });
      expect('channel' in afterConsentChange ? afterConsentChange.channel : null).toMatchObject({ bindingState: 'ACTIVE' });

      // 2. NUMBER_CHANGED: binding versioned again for same (endpoint_id, identity_id).
      const numberBindingId = randomUUID();
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='NUMBER_CHANGED'
         WHERE id=$1 AND state='ACTIVE'`,
        [consentBindingId],
      );
      await client.query(
        `INSERT INTO foundation.endpoint_bindings
           (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis)
         VALUES ($1, $2, $3, 3, 'ACTIVE', 'ALLOWED', 'PLATFORM_UNRESTRICTED')`,
        [numberBindingId, origin.endpoint_id, origin.identity_id],
      );
      const afterNumberChange = await readCard(client, row, true, { contractVersion: 'p07-v1' });
      expect('channel' in afterNumberChange ? afterNumberChange.channel : null).toMatchObject({ bindingState: 'ACTIVE' });

      // 3. Plain revocation without active successor -> INACTIVE.
      await client.query(
        `UPDATE foundation.endpoint_bindings SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='CUSTOMER'
         WHERE id=$1 AND state='ACTIVE'`,
        [numberBindingId],
      );
      const afterRevoke = await readCard(client, row, true, { contractVersion: 'p07-v1' });
      expect('channel' in afterRevoke ? afterRevoke.channel : null).toMatchObject({ bindingState: 'INACTIVE' });
    });
  });

  it('reflects bindingState=INACTIVE, consentState=REVOKED and phoneLink D49 attestation priority + activeInvitationId', async () => {
    await fixture.asRuntimeTrial(async (client) => {
      const { rows: [origin] } = await client.query<{ endpoint_id: string; identity_id: string; consent_id: string }>(
        'SELECT endpoint_id, identity_id, consent_id FROM foundation.request_channel_origins WHERE request_id=$1',
        [channelRequestId],
      );
      if (!origin) { throw new Error('Missing origin'); }
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED', revoked_at=clock_timestamp()
        WHERE endpoint_id=$1 AND identity_id=$2`, [origin.endpoint_id, origin.identity_id]);
      await client.query(`INSERT INTO foundation.consent_records
          (id, identity_id, endpoint_id, document_id, document_version_id, purpose, action, legal_basis, source, evidence_ref, supersedes_id)
        SELECT $1, identity_id, endpoint_id, document_id, document_version_id, purpose, 'REVOKED', legal_basis, source, $2, id
        FROM foundation.consent_records WHERE id=$3`,
      [randomUUID(), randomUUID(), origin.consent_id]);
      const row = await requestRow(client, channelRequestId, false);
      if (!row) { throw new Error('Missing row'); }
      const card = await readCard(client, row, true, { contractVersion: 'p07-v1' });
      expect('channel' in card ? card.channel : null).toMatchObject({ bindingState: 'INACTIVE', consentState: 'REVOKED' });
    });

    await fixture.asRuntimeTrial(async (client) => {
      const pRow = await requestRow(client, phoneRequestId, false);
      if (!pRow?.current_contact_revision_id) { throw new Error('Missing phone row'); }
      const { rows: [ev] } = await client.query<{ id: string }>(
        'SELECT id FROM foundation.request_events WHERE request_id=$1 LIMIT 1', [pRow.id]);
      if (!ev) { throw new Error('Missing event'); }
      const invId = randomUUID();
      await client.query(`INSERT INTO foundation.request_phone_link_challenges
          (id, request_id, contact_revision_id, staff_id, call_ref, token_hash, token_key_id, expires_at, state)
        VALUES ($1, $2, $3, $4, 'call-1', $5, 'code-2026-01', clock_timestamp() + interval '1 hour', 'ISSUED')`,
      [invId, pRow.id, pRow.current_contact_revision_id, fixture.staffId, randomBytes(32)]);
      await client.query(`INSERT INTO foundation.request_contact_attestations
          (id, request_id, contact_revision_id, state, source, event_id, staff_id, call_ref)
        VALUES ($1, $2, $3, 'MANAGER_ENTERED_UNVERIFIED', 'STAFF', $4, $5, NULL)`,
      [randomUUID(), pRow.id, pRow.current_contact_revision_id, ev.id, fixture.staffId]);

      const card1 = await readCard(client, pRow, true, { contractVersion: 'p07-v1' });
      expect('phoneLink' in card1 ? card1.phoneLink : null).toEqual({
        activeInvitationId: invId,
        contactAttestation: 'MANAGER_ENTERED_UNVERIFIED',
      });

      const ev2 = randomUUID();
      await client.query('UPDATE foundation.requests SET row_version = 2 WHERE id = $1', [pRow.id]);
      await client.query(`INSERT INTO foundation.request_events
          (id, request_id, resulting_version, command, actor_type, actor_staff_id, correlation_id, idempotency_key, details)
        VALUES ($1, $2, 2, 'ConfirmPhoneCallback', 'STAFF', $3, $4, $5, '{}'::jsonb)`,
      [ev2, pRow.id, fixture.staffId, randomUUID(), randomUUID()]);
      await client.query(`INSERT INTO foundation.request_contact_attestations
          (id, request_id, contact_revision_id, state, source, event_id, staff_id, call_ref)
        VALUES ($1, $2, $3, 'MANAGER_CONFIRMED_CALLBACK', 'STAFF', $4, $5, 'call-1')`,
      [randomUUID(), pRow.id, pRow.current_contact_revision_id, ev2, fixture.staffId]);

      const pRow2 = await requestRow(client, phoneRequestId, false);
      if (!pRow2) { throw new Error('Missing pRow2'); }
      const card2 = await readCard(client, pRow2, true, { contractVersion: 'p07-v1' });
      expect('phoneLink' in card2 ? card2.phoneLink : null).toEqual({
        activeInvitationId: invId,
        contactAttestation: 'MANAGER_CONFIRMED_CALLBACK',
      });
    });
  });
});
