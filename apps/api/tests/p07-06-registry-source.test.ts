import 'reflect-metadata';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from '../src/auth/http.js';
import { AuthorizationService, type P05Context } from '../src/authz/authorization.service.js';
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
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { applyChannelSubmit } from '../src/requests/intake/channel.js';
import type { ChannelSubmitPorts } from '../src/requests/intake/channel.js';
import { currentCity } from '../src/requests/intake/basis.js';
import type { StaffEvidencePort } from '../src/requests/intake/basis.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { readContactDetails } from '../src/requests/card/contacts.js';
import type { ContactAudit } from '../src/requests/card/contacts.js';
import {
  createRequestRow, requestRow, writeAddress, writeAppliance, writeChannelPreference, writeContact, writePhone, writePreference,
} from '../src/requests/intake/store.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { intakeBody, IntakeProblemFilter, REQUEST_INTAKE_HTTP, RequestIntakeController } from '../src/requests/intake/http.js';
import { RequestIntake } from '../src/requests/intake/service.js';
import { decide, policyPairKey } from '../src/requests/workflow/registry.js';
import { DashboardSnapshots } from '../src/requests/dashboard/snapshots.js';
import { testLaunchChannel, withTestLaunchChannel } from './admission-transport-fixture.js';
import { fixtureCredentials } from './owned-test-database.js';
import { createMemoryKeySlots } from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import { channelProof, createDraftBasis, createFormSession, phoneRequestWriter, sampleDraft } from './p07-preliminary-fixture.js';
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
const snapshotsCfg = {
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

async function createStaffSession(fixture: P07Fixture, staffId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await fixture.migrator.query(`INSERT INTO foundation.web_sessions
      (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
    SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
    FROM foundation.staff s WHERE s.id = $2`,
  [randomUUID(), staffId, createHash('sha256').update(token).digest('hex')]);
  return `${SESSION_COOKIE_NAME}=${token}`;
}

interface RegistryResponseBody {
  data: { items: Array<Record<string, unknown> & { source?: { code: string; provider: string | null } }> };
  code?: string;
}

p07DatabaseIntegration('P07-06b registry source & X-CRM-Contract-Version', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let releasePool: (() => Promise<void>) | undefined;
  let cookie: string;
  let tgConnection: ConnectionRow;
  let maxConnection: ConnectionRow;
  let basis: DraftBasis;
  let catalog: { categoryId: string; faultId: string };
  let snapshotId = '';
  let contactOrderRequestId = '';
  let staffId = '';
  let authz: AuthorizationService;
  let sessionTokenStr = '';

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection, createCatalog } = await import('./p07-fixture.js');
    tgConnection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
    maxConnection = await createConnection(fixture.migrator, { provider: 'MAX', environment: 'SYNTHETIC' });
    catalog = await createCatalog(fixture);
    basis = await createDraftBasis(fixture);
    staffId = randomUUID();
    const pwHash = DUMMY_PASSWORD_HASH;
    await fixture.basis(async (client) => {
      await lockAccessPolicy(client, 'write');
      await client.query(
        `INSERT INTO foundation.staff (id, role, employment_state, auth_version, display_name)
         VALUES ($1, 'MANAGER', 'ACTIVE', 0, 'Registry Reader')`,
        [staffId],
      );
      await client.query(
        `INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
         VALUES ($1, $2, $3)`,
        [staffId, `reg-${staffId.slice(0, 8)}`, pwHash],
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
    cookie = await createStaffSession(fixture, staffId);
    sessionTokenStr = cookie.slice(`${SESSION_COOKIE_NAME}=`.length);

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

    authz = new AuthorizationService(guarded.pool);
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
      isCurrent: () => Promise.resolve(true),
      openRegistry: () => Promise.resolve(() => true),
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
      dashboard: new DashboardSnapshots(),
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
      keySlots: snapshotsCfg.keySlots,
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
        await writeContact(client, snapshotsCfg, input.row.id, contact, 1, 'MESSENGER', input.contact);
        await writeAddress(client, snapshotsCfg, input.row, address, 1, input.form.address);
        await writeAppliance(client, snapshotsCfg, input.row.id, appliance, 1, input.form.appliance, input.form.fault);
        await writeChannelPreference(client, input.row.id, preference, 1, 'MESSENGER', input.timezone, input.form.preferredWindows ?? []);
      },
    };

    const submitChannel = async (conn: ConnectionRow, phone: string, name: string) => {
      const subject = randomUUID();
      return await fixture.asRuntime(async (client) => {
        const outcome = await applyChannelSubmit(client, ports, {
          idempotencyKey: randomUUID(),
          channel: { provider: conn.provider, connectionId: conn.id, subject, displayName: name, environment: 'SYNTHETIC' },
          proof: channelProof({ connectionId: conn.id, subject, number: phone, provider: conn.provider }),
          form: {
            appliance: { categoryId: catalog.categoryId, modelText: 'Bosch X' },
            fault: { faultIds: [catalog.faultId], description: 'Fault' },
            address: { street: 'Main', building: '10' },
            noCall: false,
            consent: { documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() },
          },
        });
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        return outcome.receipt;
      });
    };

    await submitChannel(tgConnection, '+15550105551', 'TG Source User');
    await submitChannel(maxConnection, '+15550105552', 'MAX Source User');

    // Seed a CHANNEL_VK request (F-form choice with provider='VK' and source='CHANNEL_VK').
    const vkSession = await createFormSession(fixture);
    const { rows: [vkSourceRow] } = await fixture.migrator.query<{ id: string; current_version_id: string }>(
      `SELECT id, current_version_id FROM foundation.reference_entries WHERE type = 'REQUEST_SOURCE' AND code = 'CHANNEL_VK'`,
    );
    if (!vkSourceRow) { throw new Error('Missing CHANNEL_VK source entry'); }
    await fixture.asRuntime(async (client) => {
      const vkRequestId = randomUUID();
      const customerId = randomUUID();
      const ids = {
        contact: randomUUID(),
        preference: randomUUID(),
        address: randomUUID(),
        appliance: randomUUID(),
        assessment: null,
      };
      const row = await createRequestRow(client, {
        id: vkRequestId,
        customerId,
        cityId: fixture.cityId,
        cityVersionId: fixture.cityVersionId,
        policyId: fixture.policyId,
        type: 'REPAIR',
        status: 'WAITING_CHANNEL_LINK',
        revisions: ids,
      });
      await writeContact(client, snapshotsCfg, row.id, ids.contact, 1, 'MESSENGER', { name: 'VK Source User', phone: '+15550105558' });
      await writeAddress(client, snapshotsCfg, row, ids.address, 1, { street: 'Nevsky', building: '1' });
      await writeAppliance(client, snapshotsCfg, row.id, ids.appliance, 1, { categoryId: catalog.categoryId, modelText: 'Bosch VK' }, { faultIds: [catalog.faultId], description: 'VK Fault' });
      await writePreference(client, row.id, ids.preference, 1, 'MESSENGER', 'Europe/Moscow');
      await client.query(
        `INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id)
         VALUES ($1, $2, $3)`,
        [row.id, vkSourceRow.id, vkSourceRow.current_version_id],
      );
      await client.query(
        `INSERT INTO foundation.request_channel_choices (request_id, provider, catalog_version_id, option_version_id, readiness_basis_id)
         VALUES ($1, 'VK', $2, $3, $4)`,
        [row.id, randomUUID(), randomUUID(), randomUUID()],
      );
      const evId = randomUUID();
      await writeEffect(client, KEYS, row, {
        actor: { kind: 'F', id: vkSession.sessionId },
        command: 'CreateRepair',
        key: randomUUID(),
        target: null,
        match: null,
        body: {},
      }, evId, randomUUID());
      await client.query(
        `INSERT INTO foundation.request_session_submits
           (request_id, session_id, customer_id, intake_city_id, intake_city_version_id, consent_id, document_id, document_version_id, event_id, submit_command)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'CreateRepair')`,
        [row.id, vkSession.sessionId, customerId, fixture.cityId, fixture.cityVersionId, vkSession.consentId, fixture.consentDocumentId, fixture.consentDocumentVersionId, evId],
      );
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    // Seed a sealed PHONE request with real keySlots for readContactDetails audit-before-decryption verification.
    await fixture.asRuntime(async (client) => {
      const reqId = randomUUID();
      const ids = {
        contact: randomUUID(),
        preference: randomUUID(),
        address: randomUUID(),
        appliance: randomUUID(),
        assessment: null,
      };
      const row = await createRequestRow(client, {
        id: reqId,
        customerId: randomUUID(),
        cityId: fixture.cityId,
        cityVersionId: fixture.cityVersionId,
        policyId: fixture.policyId,
        type: 'REPAIR',
        status: 'NEW',
        revisions: ids,
      });
      await writeContact(client, snapshotsCfg, row.id, ids.contact, 1, 'PHONE', { name: 'Audit Order User', phone: '+15550105559' });
      await writeAddress(client, snapshotsCfg, row, ids.address, 1, { street: 'Audit', building: '7' });
      await writeAppliance(client, snapshotsCfg, row.id, ids.appliance, 1, { categoryId: catalog.categoryId, modelText: 'Bosch Audit' }, { faultIds: [catalog.faultId], description: 'Audit Fault' });
      await writePreference(client, row.id, ids.preference, 1, 'PHONE', 'Europe/Moscow');
      await client.query(
        `INSERT INTO foundation.request_intake_provenance (request_id, source_entry_id, source_version_id)
         VALUES ($1, $2, $3)`,
        [row.id, basis.sourceEntryId, basis.sourceVersionId],
      );
      const phoneEvId = randomUUID();
      await client.query(
        `INSERT INTO foundation.request_staff_evidence (id, request_id, staff_id, purpose, procedure_revision, valid_until)
         VALUES ($1, $2, $3, 'MANUAL_INTAKE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour'),
                ($4, $2, $3, 'PHONE_GIVE', 'p05-manual-intake-r1', clock_timestamp() + interval '1 hour')`,
        [randomUUID(), row.id, fixture.staffId, phoneEvId],
      );
      const evId = randomUUID();
      await writeEffect(client, KEYS, row, {
        actor: { kind: 'STAFF', id: fixture.staffId },
        command: 'CreateRepair',
        key: randomUUID(),
        target: null,
        match: null,
        body: {},
      }, evId, randomUUID());
      await writePhone(client, row, evId, 'GIVEN', randomUUID(), phoneEvId);
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      contactOrderRequestId = row.id;
    });

    const writePhoneFn = phoneRequestWriter(fixture, basis, KEYS);
    await fixture.asRuntime(async (client) => {
      await writePhoneFn(client, {
        draft: sampleDraft(fixture, randomUUID(), basis.categoryId),
        contact: { name: 'Phone Source User', phone: '+15550105553' },
        cityId: fixture.cityId,
        sessionId: randomUUID(),
        staffId: fixture.staffId,
        key: randomUUID(),
        extraDetails: {},
      });
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    });

    snapshotId = randomUUID();
  });

  afterAll(async () => {
    await closeApp();
    await releasePool?.();
    await fixture.close();
  });

  it('returns 6-key DTO without header or with p06-v1, 7-key DTO with source for p07-v1, sets Vary, and rejects invalid version', async () => {
    const base = await request(server)
      .get('/api/v1/requests')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie);
    expect(base.status).toBe(200);
    expect(base.headers['vary']).toContain('X-CRM-Contract-Version');
    const baseItems = (base.body as RegistryResponseBody).data.items;
    expect(baseItems.length).toBeGreaterThanOrEqual(3);
    for (const item of baseItems) {
      expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'publicNumber', 'status', 'type', 'version']);
    }

    const p06 = await request(server)
      .get('/api/v1/requests')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p06-v1');
    expect(p06.status).toBe(200);
    for (const item of (p06.body as RegistryResponseBody).data.items) {
      expect('source' in item).toBe(false);
    }

    const p07 = await request(server)
      .get('/api/v1/requests')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(p07.status).toBe(200);
    expect(p07.headers['vary']).toContain('X-CRM-Contract-Version');
    const p07Items = (p07.body as RegistryResponseBody).data.items;
    expect(p07Items.some(item => item.source?.code === 'CHANNEL_TG' && item.source.provider === 'TG')).toBe(true);
    expect(p07Items.some(item => item.source?.code === 'CHANNEL_VK' && item.source.provider === 'VK')).toBe(true);
    expect(p07Items.some(item => item.source?.code === 'CHANNEL_MAX' && item.source.provider === 'MAX')).toBe(true);
    expect(p07Items.some(item => item.source?.code !== 'CHANNEL_TG' && item.source?.code !== 'CHANNEL_VK' && item.source?.code !== 'CHANNEL_MAX' && item.source?.provider === null)).toBe(true);

    const invalid = await request(server)
      .get('/api/v1/requests')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p99-v1');
    expect(invalid.status).toBe(400);
    expect((invalid.body as RegistryResponseBody).code).toBe('MALFORMED');
  });

  it('keeps dashboardPage items 6-key even with X-CRM-Contract-Version: p07-v1 and filters by sourceId / provider', async () => {
    const page = await request(server)
      .get(`/api/v1/requests?snapshot=${snapshotId}&metric=newRequests&offset=0`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(page.status).toBe(200);
    for (const item of (page.body as RegistryResponseBody).data.items) {
      expect(Object.keys(item).sort()).toEqual(['createdAt', 'id', 'publicNumber', 'status', 'type', 'version']);
    }

    const { rows: [tgSource] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.reference_entries WHERE type = 'REQUEST_SOURCE' AND code = 'CHANNEL_TG'`);
    if (!tgSource) { throw new Error('Missing CHANNEL_TG'); }

    const bySource = await request(server)
      .get(`/api/v1/requests?sourceId=${tgSource.id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(bySource.status).toBe(200);
    const bySourceItems = (bySource.body as RegistryResponseBody).data.items;
    expect(bySourceItems).toHaveLength(1);
    expect(bySourceItems[0]?.source).toEqual({ code: 'CHANNEL_TG', provider: 'TG' });

    const byProvider = await request(server)
      .get('/api/v1/requests?provider=MAX')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(byProvider.status).toBe(200);
    const byProviderItems = (byProvider.body as RegistryResponseBody).data.items;
    expect(byProviderItems).toHaveLength(1);
    expect(byProviderItems[0]?.source).toEqual({ code: 'CHANNEL_MAX', provider: 'MAX' });

    const { rows: [vkSource] } = await fixture.migrator.query<{ id: string }>(
      `SELECT id FROM foundation.reference_entries WHERE type = 'REQUEST_SOURCE' AND code = 'CHANNEL_VK'`);
    if (!vkSource) { throw new Error('Missing CHANNEL_VK'); }

    const byVkSource = await request(server)
      .get(`/api/v1/requests?sourceId=${vkSource.id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(byVkSource.status).toBe(200);
    const byVkSourceItems = (byVkSource.body as RegistryResponseBody).data.items;
    expect(byVkSourceItems).toHaveLength(1);
    expect(byVkSourceItems[0]?.source).toEqual({ code: 'CHANNEL_VK', provider: 'VK' });

    const byVkProvider = await request(server)
      .get('/api/v1/requests?provider=VK')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CRM-Contract-Version', 'p07-v1');
    expect(byVkProvider.status).toBe(200);
    const byVkProviderItems = (byVkProvider.body as RegistryResponseBody).data.items;
    expect(byVkProviderItems).toHaveLength(1);
    expect(byVkProviderItems[0]?.source).toEqual({ code: 'CHANNEL_VK', provider: 'VK' });
  });

  it('records contact audit strictly before key-slot read / decryption and aborts decryption if audit write fails', async () => {
    await authz.withP05({ kind: 'staff-web', token: sessionTokenStr }, ['requests.read'], async (staff: P05Context) => {
      const row = await requestRow(staff.client, contactOrderRequestId, false);
      if (!row) { throw new Error('Missing contactOrderRequestId row'); }
      await staff.authorizeCity(row.city_id);

      const traceSuccess: string[] = [];
      const auditOk: ContactAudit = {
        record: () => {
          traceSuccess.push('audit.record');
          return Promise.resolve();
        },
      };
      const trackedSlotsOk: PayloadKeySlots = {
        environment: 'SYNTHETIC',
        create: (ref, wrap) => snapshotsCfg.keySlots.create(ref, wrap),
        read: async (ref) => {
          traceSuccess.push('keySlots.read');
          return await snapshotsCfg.keySlots.read(ref);
        },
      };
      const contact = await readContactDetails(
        staff,
        row,
        { ring: KEYS, environment: 'SYNTHETIC', keySlots: trackedSlotsOk },
        auditOk,
        () => Promise.resolve(),
      );
      expect(contact).toEqual({ name: 'Audit Order User', phone: '+15550105559' });
      expect(traceSuccess).toEqual(['audit.record', 'keySlots.read']);

      const traceFailure: string[] = [];
      const auditFail: ContactAudit = {
        record: () => {
          traceFailure.push('audit.record:fail');
          return Promise.reject(new RequestFailure('DEPENDENCY_UNAVAILABLE'));
        },
      };
      const trackedSlotsNever: PayloadKeySlots = {
        environment: 'SYNTHETIC',
        create: (ref, wrap) => snapshotsCfg.keySlots.create(ref, wrap),
        read: async (ref) => {
          traceFailure.push('keySlots.read');
          return await snapshotsCfg.keySlots.read(ref);
        },
      };
      await expect(
        readContactDetails(
          staff,
          row,
          { ring: KEYS, environment: 'SYNTHETIC', keySlots: trackedSlotsNever },
          auditFail,
          () => Promise.resolve(),
        ),
      ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      expect(traceFailure).toEqual(['audit.record:fail']);
    });
  });
});
