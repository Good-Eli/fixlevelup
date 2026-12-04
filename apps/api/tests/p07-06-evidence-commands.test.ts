/**
 * P07-06a · Evidence commands, HTTP controller & service ports
 * (docs/P07-06-CONTRACT.md §4.2, §6, §7, §8 `p07-06-evidence-commands`).
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { WEB_AUTH_HTTP_CONFIG } from '../src/auth/web-auth.controller.js';
import { AUTHORIZATION_SERVICE } from '../src/authz/authorization.resources.js';
import { AuthorizationService } from '../src/authz/authorization.service.js';
import { hashPassword } from '../src/staff/password.js';
import {
  CHANNEL_ADMIN_CONFIG, CHANNEL_ADMIN_POOL, ChannelAdminController, ChannelAdminFailure,
  ChannelEvidenceServicePorts, PublicCustomerChannelsController,
} from '../src/channels/admin/index.js';
import type { ChannelCheckerPrincipal, ChannelRecorderPrincipal } from '../src/channels/admin/index.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);
const DIGEST_64 = 'a'.repeat(64);
const CHECKSUM_64 = 'b'.repeat(64);
const CHECKER: ChannelCheckerPrincipal = { kind: 'SCHEDULED_CHECKER', identity: 'synthetic-checker-1' };
const RECORDER: ChannelRecorderPrincipal = { kind: 'RECORDER', identity: 'synthetic-recorder-1' };

async function createStaffSession(fixture: P07Fixture, staffId: string): Promise<{ cookie: string; csrf: string }> {
  const token = randomBytes(32).toString('base64url');
  await fixture.migrator.query(`INSERT INTO foundation.web_sessions
      (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
    SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
    FROM foundation.staff s WHERE s.id = $2`,
  [randomUUID(), staffId, createHash('sha256').update(token).digest('hex')]);
  return { cookie: `${SESSION_COOKIE_NAME}=${token}`, csrf: staffSessionCsrf(token, CSRF_SECRET) };
}

async function failureOf(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
  try {
    await fn();
    throw new Error('Expected ChannelAdminFailure');
  } catch (error) {
    if (error instanceof ChannelAdminFailure) {
      return { code: error.code, status: error.getStatus() };
    }
    throw error;
  }
}

p07DatabaseIntegration('P07-06a evidence commands, HTTP controller & service ports', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let adminSession: { cookie: string; csrf: string };
  let ports: ChannelEvidenceServicePorts;

  beforeAll(async () => {
    fixture = await startP07Database();
    adminSession = await createStaffSession(fixture, fixture.staffId);
    ports = new ChannelEvidenceServicePorts(fixture.runtime);
    const moduleRef = await Test.createTestingModule({
      controllers: [ChannelAdminController, PublicCustomerChannelsController],
      providers: [
        { provide: AUTHORIZATION_SERVICE, useFactory: () => new AuthorizationService(fixture.runtime) },
        { provide: WEB_AUTH_HTTP_CONFIG, useValue: { origin: ORIGIN, csrfSecret: CSRF_SECRET } },
        { provide: CHANNEL_ADMIN_CONFIG, useValue: { environment: 'SYNTHETIC', composition: 'T' } },
        { provide: CHANNEL_ADMIN_POOL, useValue: fixture.runtime },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    server = app.getHttpServer() as Server;
    closeApp = () => app.close();
  }, 120_000);

  afterAll(async () => {
    await closeApp();
    await fixture.close();
  });

  function post(path: string, body: unknown, opts: {
    session?: { cookie: string; csrf: string };
    origin?: string;
    csrf?: string;
    idempotencyKey?: string;
    ifMatch?: string;
  } = {}) {
    const sess = opts.session ?? adminSession;
    const req = request(server).post(`/api/v1${path}`)
      .set('Cookie', sess.cookie)
      .set('Origin', opts.origin ?? ORIGIN)
      .set('X-CSRF-Token', opts.csrf ?? sess.csrf);
    if (opts.idempotencyKey !== undefined) { req.set('Idempotency-Key', opts.idempotencyKey); }
    if (opts.ifMatch !== undefined) { req.set('If-Match', opts.ifMatch); }
    return req.send(body as object);
  }

  it('enforces HTTP auth, Origin/CSRF, Cache-Control, strict body, Idempotency-Key & If-Match', async () => {
    // Unauthenticated -> 401
    const unauth = await request(server).get('/api/v1/channel-connections').expect(401);
    expect(unauth.headers['cache-control']).toBe('no-store');

    // Non-admin role -> 403 CHANNEL_EVIDENCE_FORBIDDEN
    const mgrId = randomUUID();
    const mgrClient = await fixture.migrator.connect();
    try {
      await mgrClient.query('BEGIN');
      await mgrClient.query(`INSERT INTO foundation.staff (id, role, employment_state, auth_version)
        VALUES ($1, 'MANAGER', 'ACTIVE', 0)`, [mgrId]);
      await mgrClient.query(`INSERT INTO foundation.staff_web_credentials (staff_id, login, password_hash)
        VALUES ($1, $2, $3)`, [mgrId, `mgr-${mgrId.slice(0, 8)}`, await hashPassword('Synthetic-Manager-Password-1')]);
      await mgrClient.query(`INSERT INTO foundation.staff_role_assignments (id, staff_id, role_id)
        SELECT $1, $2, id FROM foundation.roles WHERE code = 'MANAGER' AND role_type = 'SYSTEM'`, [randomUUID(), mgrId]);
      await mgrClient.query('COMMIT');
    } finally {
      mgrClient.release();
    }
    const mgrSession = await createStaffSession(fixture, mgrId);
    const forbidden = await request(server).get('/api/v1/channel-connections')
      .set('Cookie', mgrSession.cookie).expect(403);
    expect(forbidden.body).toMatchObject({ code: 'CHANNEL_EVIDENCE_FORBIDDEN' });

    // Missing CSRF / wrong Origin -> 403
    await request(server).post('/api/v1/channel-connections')
      .set('Cookie', adminSession.cookie).set('Origin', 'https://evil.example')
      .set('X-CSRF-Token', adminSession.csrf).send({}).expect(403);
    await request(server).post('/api/v1/channel-connections')
      .set('Cookie', adminSession.cookie).set('Origin', ORIGIN).send({}).expect(403);

    // Body on GET -> 400 CHANNEL_EVIDENCE_INVALID
    await request(server).get('/api/v1/channel-connections')
      .set('Cookie', adminSession.cookie).set('Content-Type', 'application/json').send('{}').expect(400);

    // NIT-04: duplicate query parameter -> 400 CHANNEL_EVIDENCE_INVALID
    const dupAdminQuery = await request(server)
      .get('/api/v1/settings/customer-channel-options?purpose=REQUEST_CONFIRMATION&purpose=REQUEST_CONFIRMATION')
      .set('Cookie', adminSession.cookie)
      .set('Origin', ORIGIN)
      .expect(400);
    expect(dupAdminQuery.body).toMatchObject({ code: 'CHANNEL_EVIDENCE_INVALID' });

    const dupPublicQuery = await request(server)
      .get('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION&purpose=REQUEST_CONFIRMATION')
      .expect(400);
    expect(dupPublicQuery.body).toMatchObject({ code: 'CHANNEL_EVIDENCE_INVALID' });

    // Missing / invalid Idempotency-Key -> 400
    const missingKey = await post('/channel-connections', {
      provider: 'TG', externalConnectionId: 'tg-http-1', environment: 'SYNTHETIC', reason: 'init',
    }).expect(400);
    expect(missingKey.body).toMatchObject({ code: 'CHANNEL_EVIDENCE_INVALID' });

    // Unknown field / path-id in body -> 400
    await post('/channel-connections', {
      provider: 'TG', externalConnectionId: 'tg-http-1', environment: 'SYNTHETIC', reason: 'init', ready: true,
    }, { idempotencyKey: randomUUID() }).expect(400);

    // Create connection -> 201 + ETag "v1"
    const createKey = randomUUID();
    const created = await post('/channel-connections', {
      provider: 'TG', externalConnectionId: 'tg-http-1', environment: 'SYNTHETIC', reason: 'init',
    }, { idempotencyKey: createKey }).expect(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.headers['etag']).toBe('"v1"');
    const connId = (created.body as { data: { entityId: string } }).data.entityId;

    // GET detail -> ETag "v1"
    const detail = await request(server).get(`/api/v1/channel-connections/${connId}`)
      .set('Cookie', adminSession.cookie).expect(200);
    expect(detail.headers['etag']).toBe('"v1"');
    expect(detail.headers['cache-control']).toBe('no-store');

    // Missing If-Match where required -> 428 PRECONDITION_REQUIRED
    const missingIfMatch = await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-bot-v1', secretRef: 'vault://tg/k1',
      configurationDigest: DIGEST_64, reason: 'rev1',
    }, { idempotencyKey: randomUUID() }).expect(428);
    expect(missingIfMatch.body).toMatchObject({ code: 'PRECONDITION_REQUIRED' });

    // Wrong If-Match -> 412 PRECONDITION_FAILED
    const wrongIfMatch = await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-bot-v1', secretRef: 'vault://tg/k1',
      configurationDigest: DIGEST_64, reason: 'rev1',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v99"' }).expect(412);
    expect(wrongIfMatch.body).toMatchObject({ code: 'PRECONDITION_FAILED' });

    // Id in body (duplicating path-id) -> 400
    await post(`/channel-connections/${connId}/configurations`, {
      id: connId, credentialKeyVersion: 'k1', protocolRef: 'tg-bot-v1', secretRef: 'vault://tg/k1',
      configurationDigest: DIGEST_64, reason: 'rev1',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(400);

    // If-Match on Create (where forbidden) -> 400
    await post('/channel-connections', {
      provider: 'VK', externalConnectionId: 'vk-http-1', environment: 'SYNTHETIC', reason: 'init',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(400);

    // ValidateChannelPublication rejects Idempotency-Key and If-Match, works without them, and writes no journal
    await post('/settings/customer-channel-options/publications/validate', {
      expectedCatalogVersion: 1, draftIds: [],
    }, { idempotencyKey: randomUUID() }).expect(400);
    await post('/settings/customer-channel-options/publications/validate', {
      expectedCatalogVersion: 1, draftIds: [],
    }, { ifMatch: '"v1"' }).expect(400);
    const valRes = await post('/settings/customer-channel-options/publications/validate', {
      expectedCatalogVersion: 1, draftIds: [],
    }).expect(200);
    expect(valRes.body).toMatchObject({ data: { valid: true, currentCatalogVersion: 1, items: [] } });
    const journalCount = await fixture.runtime.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM foundation.channel_admin_command_results WHERE command = 'ValidateChannelPublication'`);
    expect(journalCount.rows[0]?.n).toBe(0);
  });

  it('runs full check & live acceptance cycles, OBSOLETE/ABORTED on Revise, replay after rowVersion bump, and pre-checks', async () => {
    const createKey = randomUUID();
    const created = await post('/channel-connections', {
      provider: 'TG', externalConnectionId: 'tg-cycle-1', environment: 'SYNTHETIC', reason: 'cycle',
    }, { idempotencyKey: createKey }).expect(201);
    const connId = (created.body as { data: { entityId: string } }).data.entityId;

    // Revise v1 -> v2
    const rev1Key = randomUUID();
    const rev1 = await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-v1', secretRef: 'vault://tg/c1',
      configurationDigest: DIGEST_64, reason: 'r1',
    }, { idempotencyKey: rev1Key, ifMatch: '"v1"' }).expect(201);
    expect(rev1.headers['etag']).toBe('"v2"');

    // Request check runs on v2
    const reqChecks = await post(`/channel-connections/${connId}/check-runs`, {
      kinds: ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'],
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);
    const runIds = (reqChecks.body as { data: { runIds: string[] } }).data.runIds;
    expect(runIds).toHaveLength(5);

    const run0 = runIds[0] ?? '';
    const run1 = runIds[1] ?? '';
    const run2 = runIds[2] ?? '';

    // Service ports refuse staff/invalid principals (403)
    expect(await failureOf(() => ports.claimChannelCheckRun({ kind: 'STAFF' } as unknown as ChannelCheckerPrincipal, { runId: run0 })))
      .toEqual({ code: 'CHANNEL_EVIDENCE_FORBIDDEN', status: 403 });
    expect(await failureOf(() => ports.beginChannelLiveAcceptanceRun({ kind: 'SERVICE', identity: 'x' } as unknown as ChannelRecorderPrincipal, { runId: randomUUID() })))
      .toEqual({ code: 'CHANNEL_EVIDENCE_FORBIDDEN', status: 403 });

    // Record before Claim (PENDING -> Record) -> 409 CONFLICT
    expect(await failureOf(() => ports.recordChannelReadinessCheck(CHECKER, {
      runId: run0, kind: 'CONFIG', result: 'PASS', checkedAt: new Date().toISOString(),
      evidenceRef: randomUUID(), algorithmVersion: 'v1',
    }))).toEqual({ code: 'CHANNEL_EVIDENCE_CONFLICT', status: 409 });

    // Claim run[0] -> RUNNING, replay -> replayed: true
    const claim1 = await ports.claimChannelCheckRun(CHECKER, { runId: run0 });
    expect(claim1).toMatchObject({ applied: true, replayed: false });
    const claimReplay = await ports.claimChannelCheckRun(CHECKER, { runId: run0 });
    expect(claimReplay).toMatchObject({ applied: true, replayed: true });

    // Wrong kind -> 400 CHANNEL_EVIDENCE_INVALID
    expect(await failureOf(() => ports.recordChannelReadinessCheck(CHECKER, {
      runId: run0, kind: 'TLS', result: 'PASS', checkedAt: new Date().toISOString(),
      evidenceRef: randomUUID(), algorithmVersion: 'v1',
    }))).toEqual({ code: 'CHANNEL_EVIDENCE_INVALID', status: 400 });

    // Record PASS on run[0] -> DONE, valid_until = checked_at + ctech_ttl_hours (24h)
    const checkedAt = new Date().toISOString();
    const rec1 = await ports.recordChannelReadinessCheck(CHECKER, {
      runId: run0, kind: 'CONFIG', result: 'PASS', checkedAt,
      evidenceRef: randomUUID(), algorithmVersion: 'v1',
    });
    expect(rec1).toMatchObject({ applied: true, replayed: false });
    const ttlRow = await fixture.runtime.query<{ hours: number }>(
      `SELECT extract(epoch FROM (valid_until - checked_at)) / 3600 AS hours
       FROM foundation.channel_readiness_checks WHERE id = $1`, [rec1.entityId]);
    expect(Number(ttlRow.rows[0]?.hours)).toBe(24);

    // Claim run[1] (RUNNING) and leave run[2..4] PENDING, then Revise -> OBSOLETE
    await ports.claimChannelCheckRun(CHECKER, { runId: run1 });
    await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k2', protocolRef: 'tg-v1', secretRef: 'vault://tg/c2',
      configurationDigest: DIGEST_64, reason: 'r2',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);

    const obsState = await fixture.runtime.query<{ state: string }>(
      `SELECT state FROM foundation.channel_check_runs WHERE id = ANY($1::uuid[])`, [runIds.slice(1)]);
    expect(obsState.rows.every(r => r.state === 'OBSOLETE')).toBe(true);
    expect(await failureOf(() => ports.claimChannelCheckRun(CHECKER, { runId: run2 })))
      .toEqual({ code: 'CHANNEL_EVIDENCE_STALE', status: 409 });

    // Idempotent replay of Revise v1->v2 AFTER rowVersion is now 3 (with original If-Match "v1") -> replayed: true
    const rev1Replay = await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-v1', secretRef: 'vault://tg/c1',
      configurationDigest: DIGEST_64, reason: 'r1',
    }, { idempotencyKey: rev1Key, ifMatch: '"v1"' }).expect(200);
    expect(rev1Replay.body).toMatchObject({ data: { replayed: true, rowVersion: 2 } });

    // Same Idempotency-Key for a different existing {id} in path -> 409 CHANNEL_EVIDENCE_CONFLICT
    const otherConn = await post('/channel-connections', {
      provider: 'VK', externalConnectionId: 'vk-other-1', environment: 'SYNTHETIC', reason: 'other',
    }, { idempotencyKey: randomUUID() }).expect(201);
    const otherConnId = (otherConn.body as { data: { entityId: string } }).data.entityId;
    await post(`/channel-connections/${otherConnId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-v1', secretRef: 'vault://tg/c1',
      configurationDigest: DIGEST_64, reason: 'r1',
    }, { idempotencyKey: rev1Key, ifMatch: '"v1"' }).expect(409);

    // SHOULD-01: same Idempotency-Key for a nonexistent connection {id} -> 409 CHANNEL_EVIDENCE_CONFLICT (before 404)
    const missingIdConflict = await post(`/channel-connections/${randomUUID()}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-v1', secretRef: 'vault://tg/c1',
      configurationDigest: DIGEST_64, reason: 'r1',
    }, { idempotencyKey: rev1Key, ifMatch: '"v1"' }).expect(409);
    expect(missingIdConflict.body).toMatchObject({ code: 'CHANNEL_EVIDENCE_CONFLICT' });

    // 4xx does NOT write to channel_admin_command_results: failing StartLiveAcceptance (missing evidence) retries cleanly
    const startKey = randomUUID();
    await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: randomUUID(), participantRef: 'tester-1', authorizationRef: 'auth-1',
    }, { idempotencyKey: startKey, ifMatch: '"v3"' }).expect(409);
    const failedJournal = await fixture.runtime.query(
      `SELECT 1 FROM foundation.channel_admin_command_results WHERE idempotency_key = $1`, [startKey]);
    expect(failedJournal.rowCount).toBe(0);

    // Complete all 5 C-tech checks and 3 D capabilities on v3
    const checksV3 = await post(`/channel-connections/${connId}/check-runs`, {
      kinds: ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'],
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(201);
    const v3RunIds = (checksV3.body as { data: { runIds: string[] } }).data.runIds;
    const kinds = ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'] as const;
    for (const [i, kind] of kinds.entries()) {
      const runId = v3RunIds[i] ?? '';
      await ports.claimChannelCheckRun(CHECKER, { runId });
      await ports.recordChannelReadinessCheck(CHECKER, {
        runId, kind, result: 'PASS', checkedAt: new Date().toISOString(),
        evidenceRef: randomUUID(), algorithmVersion: 'v1',
      });
    }

    // OWNER_ASSUMPTION + VERIFIED -> 400; REVOKED in record -> 400
    await post(`/channel-connections/${connId}/capability-evidence`, {
      environment: 'SYNTHETIC', platform: 'TG', purpose: 'REQUEST_CONFIRMATION', capability: 'SERVICE',
      protocolRef: 'tg-v1', sourceType: 'OWNER_ASSUMPTION', sourceRef: 'as-1', sourceChecksum: CHECKSUM_64,
      status: 'VERIFIED', effectiveFrom: new Date(Date.now() - 1000).toISOString(), reason: 'bad',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(400);
    await post(`/channel-connections/${connId}/capability-evidence`, {
      environment: 'SYNTHETIC', platform: 'TG', purpose: 'REQUEST_CONFIRMATION', capability: 'SERVICE',
      protocolRef: 'tg-v1', sourceType: 'REVIEWED_SOURCE', sourceRef: 'doc-1', sourceChecksum: CHECKSUM_64,
      status: 'REVOKED', effectiveFrom: new Date(Date.now() - 1000).toISOString(), reason: 'bad',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(400);

    let bindingEvidenceId = '';
    for (const cap of ['SERVICE', 'INTERACTIVE', 'BINDING'] as const) {
      const ev = await post(`/channel-connections/${connId}/capability-evidence`, {
        environment: 'SYNTHETIC', platform: 'TG', purpose: 'REQUEST_CONFIRMATION', capability: cap,
        protocolRef: 'tg-v1', sourceType: 'REVIEWED_SOURCE', sourceRef: `doc-${cap}`, sourceChecksum: CHECKSUM_64,
        status: 'VERIFIED', effectiveFrom: new Date(Date.now() - 5000).toISOString(), reason: 'attested',
      }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(201);
      if (cap === 'BINDING') { bindingEvidenceId = (ev.body as { data: { entityId: string } }).data.entityId; }
    }

    // Reuse startKey after fixing blockers -> succeeds!
    const liveStart = await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: bindingEvidenceId, participantRef: 'tester-1', authorizationRef: 'auth-1',
    }, { idempotencyKey: startKey, ifMatch: '"v3"' }).expect(201);
    const liveRunId = (liveStart.body as { data: { entityId: string } }).data.entityId;

    await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: liveRunId });
    const startedRow = await fixture.runtime.query<{ started_at: Date }>(
      `SELECT started_at FROM foundation.channel_live_acceptance_runs WHERE id = $1`, [liveRunId]);
    const startedMs = startedRow.rows[0]?.started_at.getTime() ?? 0;
    const beforeStarted = new Date(startedMs - 5000).toISOString();

    // completedAt < run.started_at -> 400
    expect(await failureOf(() => ports.recordLiveAcceptance(RECORDER, {
      runId: liveRunId, reportRef: 'rep-1', reportChecksum: CHECKSUM_64, outcome: 'PASS',
      completedAt: beforeStarted, reviewerStaffId: fixture.staffId,
    }))).toEqual({ code: 'CHANNEL_EVIDENCE_INVALID', status: 400 });

    // Non-existent reviewerStaffId -> 400
    expect(await failureOf(() => ports.recordLiveAcceptance(RECORDER, {
      runId: liveRunId, reportRef: 'rep-1', reportChecksum: CHECKSUM_64, outcome: 'PASS',
      completedAt: new Date(startedMs + 1000).toISOString(), reviewerStaffId: randomUUID(),
    }))).toEqual({ code: 'CHANNEL_EVIDENCE_INVALID', status: 400 });

    const liveRes = await ports.recordLiveAcceptance(RECORDER, {
      runId: liveRunId, reportRef: 'rep-1', reportChecksum: CHECKSUM_64, outcome: 'PASS',
      completedAt: new Date(startedMs + 1000).toISOString(),
      reviewerStaffId: fixture.staffId,
    });
    expect(liveRes).toMatchObject({ applied: true, replayed: false });

    // Abort on DONE -> 409
    await post(`/channel-live-acceptance-runs/${liveRunId}/abort`, { reason: 'too late' },
      { idempotencyKey: randomUUID() }).expect(409);

    // Revoke live acceptance, then revoke the REVOKED row -> 400
    const revLive = await post(`/channel-live-acceptances/${liveRes.entityId}/revocations`,
      { reason: 'MANUAL' }, { idempotencyKey: randomUUID() }).expect(201);
    const revLiveId = (revLive.body as { data: { entityId: string } }).data.entityId;
    await post(`/channel-live-acceptances/${revLiveId}/revocations`,
      { reason: 'MANUAL' }, { idempotencyKey: randomUUID() }).expect(400);

    // Suspend / Resume + repeated Suspend -> 409 + replay Suspend after Resume does not re-suspend
    const suspendKey = randomUUID();
    await post(`/channel-connections/${connId}/suspensions`, { reason: 'incident' },
      { idempotencyKey: suspendKey, ifMatch: '"v3"' }).expect(200);
    await post(`/channel-connections/${connId}/suspensions`, { reason: 'again' },
      { idempotencyKey: randomUUID(), ifMatch: '"v4"' }).expect(409);
    await post(`/channel-connections/${connId}/resumptions`, { reason: 'resolved' },
      { idempotencyKey: randomUUID(), ifMatch: '"v4"' }).expect(200);
    const suspendReplay = await post(`/channel-connections/${connId}/suspensions`, { reason: 'incident' },
      { idempotencyKey: suspendKey, ifMatch: '"v3"' }).expect(200);
    expect(suspendReplay.body).toMatchObject({ data: { replayed: true } });
    const afterReplay = await fixture.runtime.query<{ state: string }>(
      `SELECT state FROM foundation.channel_connections WHERE id = $1`, [connId]);
    expect(afterReplay.rows[0]?.state).toBe('ACTIVE');
  });

  it('serializes concurrent Create* and Revoke* with different keys to 409 CONFLICT and revokes expired evidence', async () => {
    // Concurrent CreateChannelConnection with different keys -> one 201, one 409 (no 23505)
    const extId = `tg-race-${randomUUID().slice(0, 8)}`;
    const [r1, r2] = await Promise.all([
      post('/channel-connections', { provider: 'TG', externalConnectionId: extId, environment: 'SYNTHETIC', reason: 'r1' },
        { idempotencyKey: randomUUID() }),
      post('/channel-connections', { provider: 'TG', externalConnectionId: extId, environment: 'SYNTHETIC', reason: 'r2' },
        { idempotencyKey: randomUUID() }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);

    const connId = r1.status === 201
      ? (r1.body as { data: { entityId: string } }).data.entityId
      : (r2.body as { data: { entityId: string } }).data.entityId;

    // Record already-expired D evidence (effective_from = 2 years ago, d_ttl_days = 365) and revoke it cleanly
    const ev = await post(`/channel-connections/${connId}/capability-evidence`, {
      environment: 'SYNTHETIC', platform: 'TG', purpose: 'REQUEST_CONFIRMATION', capability: 'SERVICE',
      protocolRef: 'tg-v1', sourceType: 'REVIEWED_SOURCE', sourceRef: 'old-doc', sourceChecksum: CHECKSUM_64,
      status: 'VERIFIED', effectiveFrom: new Date(Date.now() - 730 * 86400_000).toISOString(), reason: 'old',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(201);
    const evId = (ev.body as { data: { entityId: string } }).data.entityId;

    const [rev1, rev2] = await Promise.all([
      post(`/channel-capability-evidence/${evId}/revocations`, { reason: 'expired-A' }, { idempotencyKey: randomUUID() }),
      post(`/channel-capability-evidence/${evId}/revocations`, { reason: 'expired-B' }, { idempotencyKey: randomUUID() }),
    ]);
    expect([rev1.status, rev2.status].sort()).toEqual([201, 409]);

    // PATCH on FINALIZED option version -> 409
    const draftRes = await post('/settings/customer-channel-options/TG/drafts', {
      offerEnabled: false, connectionId: null, purposeBundle: 'REQUEST_CONFIRMATION',
      displayLabel: 'Telegram', displayOrder: 1, reason: 'draft',
    }, { idempotencyKey: randomUUID() }).expect(201);
    const draftId = (draftRes.body as { data: { entityId: string } }).data.entityId;
    await post('/settings/customer-channel-options/publications', {
      draftIds: [draftId], expectedDraftVersions: { [draftId]: 1 }, reason: 'pub',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(201);

    await request(server).patch(`/api/v1/settings/customer-channel-options/TG/drafts/${draftId}`)
      .set('Cookie', adminSession.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', adminSession.csrf)
      .set('Idempotency-Key', randomUUID()).set('If-Match', '"v2"')
      .send({ displayLabel: 'New', reason: 'after finalize' }).expect(409);
  });

  it('aborts live_runs on Revise and nominal /abort, revokes expired C-live, and serializes CreateOptionDraft/RevokeLive', async () => {
    const created = await post('/channel-connections', {
      provider: 'TG', externalConnectionId: `tg-abort-${randomUUID().slice(0, 8)}`, environment: 'SYNTHETIC', reason: 'abort cycle',
    }, { idempotencyKey: randomUUID() }).expect(201);
    const connId = (created.body as { data: { entityId: string } }).data.entityId;

    await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k1', protocolRef: 'tg-v1', secretRef: 'vault://tg/a1',
      configurationDigest: DIGEST_64, reason: 'rev1',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(201);

    const checks = await post(`/channel-connections/${connId}/check-runs`, {
      kinds: ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'],
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);
    const checkIds = (checks.body as { data: { runIds: string[] } }).data.runIds;
    const kinds = ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'] as const;
    for (const [i, kind] of kinds.entries()) {
      const runId = checkIds[i] ?? '';
      await ports.claimChannelCheckRun(CHECKER, { runId });
      await ports.recordChannelReadinessCheck(CHECKER, {
        runId, kind, result: 'PASS', checkedAt: new Date().toISOString(),
        evidenceRef: randomUUID(), algorithmVersion: 'v1',
      });
    }

    let bindingEvId = '';
    for (const cap of ['SERVICE', 'INTERACTIVE', 'BINDING'] as const) {
      const ev = await post(`/channel-connections/${connId}/capability-evidence`, {
        environment: 'SYNTHETIC', platform: 'TG', purpose: 'REQUEST_CONFIRMATION', capability: cap,
        protocolRef: 'tg-v1', sourceType: 'REVIEWED_SOURCE', sourceRef: `doc-${cap}`, sourceChecksum: CHECKSUM_64,
        status: 'VERIFIED', effectiveFrom: new Date(Date.now() - 5000).toISOString(), reason: 'attested',
      }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);
      if (cap === 'BINDING') { bindingEvId = (ev.body as { data: { entityId: string } }).data.entityId; }
    }

    // Start two live runs (one left PENDING, one begun RUNNING), then Revise -> both ABORTED
    const livePendingRes = await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: bindingEvId, participantRef: 'p-1', authorizationRef: 'a-1',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);
    const livePendingId = (livePendingRes.body as { data: { entityId: string } }).data.entityId;

    const liveRunningRes = await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: bindingEvId, participantRef: 'p-2', authorizationRef: 'a-2',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);
    const liveRunningId = (liveRunningRes.body as { data: { entityId: string } }).data.entityId;
    await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: liveRunningId });

    await post(`/channel-connections/${connId}/configurations`, {
      credentialKeyVersion: 'k2', protocolRef: 'tg-v1', secretRef: 'vault://tg/a2',
      configurationDigest: DIGEST_64, reason: 'revise aborts live runs',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v2"' }).expect(201);

    const { rows: abortedByRevise } = await fixture.runtime.query<{ id: string; state: string; completed_at: Date | null }>(
      `SELECT id, state, completed_at FROM foundation.channel_live_acceptance_runs WHERE id = ANY($1::uuid[])`,
      [[livePendingId, liveRunningId]],
    );
    expect(abortedByRevise).toHaveLength(2);
    expect(abortedByRevise.every((r) => r.state === 'ABORTED' && r.completed_at !== null)).toBe(true);

    // Ports reject ABORTED live runs with 409 CHANNEL_EVIDENCE_STALE
    expect(await failureOf(() => ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: livePendingId })))
      .toEqual({ code: 'CHANNEL_EVIDENCE_STALE', status: 409 });
    expect(await failureOf(() => ports.recordLiveAcceptance(RECORDER, {
      runId: liveRunningId, reportRef: 'rep-aborted', reportChecksum: CHECKSUM_64, outcome: 'PASS',
      completedAt: new Date().toISOString(), reviewerStaffId: fixture.staffId,
    }))).toEqual({ code: 'CHANNEL_EVIDENCE_STALE', status: 409 });

    // Complete v3 checks so we can start fresh live runs and test nominal /abort (on PENDING & RUNNING) + replay
    const checksV3 = await post(`/channel-connections/${connId}/check-runs`, {
      kinds: ['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'],
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(201);
    const v3CheckIds = (checksV3.body as { data: { runIds: string[] } }).data.runIds;
    for (const [i, kind] of kinds.entries()) {
      const runId = v3CheckIds[i] ?? '';
      await ports.claimChannelCheckRun(CHECKER, { runId });
      await ports.recordChannelReadinessCheck(CHECKER, {
        runId, kind, result: 'PASS', checkedAt: new Date().toISOString(),
        evidenceRef: randomUUID(), algorithmVersion: 'v1',
      });
    }

    const abortRun1Res = await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: bindingEvId, participantRef: 'p-3', authorizationRef: 'a-3',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(201);
    const abortRun1Id = (abortRun1Res.body as { data: { entityId: string } }).data.entityId;

    const abortKey1 = randomUUID();
    const abortRes1 = await post(`/channel-live-acceptance-runs/${abortRun1Id}/abort`, { reason: 'admin cancelled' },
      { idempotencyKey: abortKey1 }).expect(200);
    expect(abortRes1.body).toMatchObject({ data: { applied: true, entityId: abortRun1Id, replayed: false } });
    const abortReplay1 = await post(`/channel-live-acceptance-runs/${abortRun1Id}/abort`, { reason: 'admin cancelled' },
      { idempotencyKey: abortKey1 }).expect(200);
    expect(abortReplay1.body).toMatchObject({ data: { applied: true, entityId: abortRun1Id, replayed: true } });

    const abortRun2Res = await post(`/channel-connections/${connId}/live-acceptance-runs`, {
      capabilityEvidenceId: bindingEvId, participantRef: 'p-4', authorizationRef: 'a-4',
    }, { idempotencyKey: randomUUID(), ifMatch: '"v3"' }).expect(201);
    const abortRun2Id = (abortRun2Res.body as { data: { entityId: string } }).data.entityId;
    await ports.beginChannelLiveAcceptanceRun(RECORDER, { runId: abortRun2Id });
    await post(`/channel-live-acceptance-runs/${abortRun2Id}/abort`, { reason: 'timeout' },
      { idempotencyKey: randomUUID() }).expect(200);

    const { rows: nominalAborted } = await fixture.runtime.query<{ state: string; completed_at: Date | null }>(
      `SELECT state, completed_at FROM foundation.channel_live_acceptance_runs WHERE id = ANY($1::uuid[])`,
      [[abortRun1Id, abortRun2Id]],
    );
    expect(nominalAborted).toHaveLength(2);
    expect(nominalAborted.every((r) => r.state === 'ABORTED' && r.completed_at !== null)).toBe(true);

    // Revoking an already-expired C-live acceptance preserves window (valid_until > completed_at) and succeeds
    const expiredLiveRunId = randomUUID();
    const expiredLiveAccId = randomUUID();
    await fixture.migrator.query(
      `INSERT INTO foundation.channel_live_acceptance_runs
         (id, connection_id, environment, configuration_revision, credential_key_version, protocol_ref,
          capability_evidence_id, purpose, participant_ref, authorization_ref, requested_by, state)
       VALUES ($1, $2, 'SYNTHETIC', 2, 'k2', 'tg-v1', $3, 'REQUEST_CONFIRMATION', 'p-exp', 'a-exp', $4, 'PENDING')`,
      [expiredLiveRunId, connId, bindingEvId, fixture.staffId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.channel_live_acceptance_runs
          SET state = 'RUNNING', started_at = clock_timestamp() - interval '100 days'
        WHERE id = $1`,
      [expiredLiveRunId],
    );
    await fixture.migrator.query(
      `INSERT INTO foundation.channel_live_acceptances
         (id, run_id, connection_id, environment, status, configuration_revision, credential_key_version, protocol_ref,
          capability_evidence_id, report_ref, report_checksum, completed_at, valid_until, reviewer_staff_id)
       VALUES ($1, $2, $3, 'SYNTHETIC', 'PASS', 2, 'k2', 'tg-v1', $4, 'rep-exp', $5,
               clock_timestamp() - interval '99 days', clock_timestamp() - interval '9 days', $6)`,
      [expiredLiveAccId, expiredLiveRunId, connId, bindingEvId, CHECKSUM_64, fixture.staffId],
    );
    await fixture.migrator.query(
      `UPDATE foundation.channel_live_acceptance_runs
          SET state = 'DONE', completed_at = (SELECT completed_at FROM foundation.channel_live_acceptances WHERE id = $2)
        WHERE id = $1`,
      [expiredLiveRunId, expiredLiveAccId],
    );

    // Concurrent RevokeLive with different keys on expired C-live -> one 201, one 409 CHANNEL_EVIDENCE_CONFLICT (no 23505)
    const [revLive1, revLive2] = await Promise.all([
      post(`/channel-live-acceptances/${expiredLiveAccId}/revocations`, { reason: 'MANUAL' }, { idempotencyKey: randomUUID() }),
      post(`/channel-live-acceptances/${expiredLiveAccId}/revocations`, { reason: 'CREDENTIAL_COMPROMISE' }, { idempotencyKey: randomUUID() }),
    ]);
    expect([revLive1.status, revLive2.status].sort()).toEqual([201, 409]);
    const conflictBody = (revLive1.status === 409 ? revLive1.body : revLive2.body) as { code?: string };
    expect(conflictBody.code).toBe('CHANNEL_EVIDENCE_CONFLICT');

    // Concurrent CreateOptionDraft with different keys for MAX -> one 201, one 409 CHANNEL_EVIDENCE_CONFLICT (no 23505)
    const [draftRace1, draftRace2] = await Promise.all([
      post('/settings/customer-channel-options/MAX/drafts', {
        offerEnabled: false, connectionId: null, purposeBundle: 'REQUEST_CONFIRMATION',
        displayLabel: 'MAX A', displayOrder: 2, reason: 'draft race 1',
      }, { idempotencyKey: randomUUID() }),
      post('/settings/customer-channel-options/MAX/drafts', {
        offerEnabled: false, connectionId: null, purposeBundle: 'REQUEST_CONFIRMATION',
        displayLabel: 'MAX B', displayOrder: 3, reason: 'draft race 2',
      }, { idempotencyKey: randomUUID() }),
    ]);
    expect([draftRace1.status, draftRace2.status].sort()).toEqual([201, 409]);
    const draftConflict = (draftRace1.status === 409 ? draftRace1.body : draftRace2.body) as { code?: string };
    expect(draftConflict.code).toBe('CHANNEL_EVIDENCE_CONFLICT');
  });
});
