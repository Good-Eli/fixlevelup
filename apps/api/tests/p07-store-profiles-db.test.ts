/**
 * P07-STORE · the administrative profile contour over real HTTP and a real database
 * (docs/P07-STORE-CONTRACT.md §4.3–§4.4, §6, §7.4 `p07-store-profiles-db`).
 *
 * The four routes are mounted through `Test.createTestingModule` exactly like the P07-06a
 * HTTP suite, so the global `boundedJson` contract, the exception filter, the header rules
 * and the real `AuthorizationService` + migration-043 triggers are all exercised together:
 *
 *   - `GET /settings` needs `cloud.witness.read`, an exact `Origin`, no body, and returns
 *     `ETag: "v<rowVersion>"` and NO `secret_ref`;
 *   - `Register` appends one immutable revision (`201`, `200` on replay);
 *   - `Probe` runs the S3 round trip OUTSIDE the database transaction and commits a `FAIL`
 *     just as reliably as a `PASS`;
 *   - `Switch` requires `Idempotency-Key` and `If-Match` (`428` absent, `400` malformed),
 *     a fresh latest `PASS` probe, and the target profile in `CLOUD_WITNESS_BOOTSTRAP_TARGETS`.
 *
 * A `4xx` never reaches `cloud_witness_command_results`, and the replay-before-`412` order is
 * proven by a retried switch that still returns its stored outcome after `row_version` moved.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import { AuthorizationService } from '../src/authz/authorization.service.js';
import { CloudWitnessModule } from '../src/infrastructure/cloud-witness/cloud-witness.module.js';
import { boundedJson } from '../src/settings/management/body-parser.js';
import { CloudWitnessAdminService } from '../src/infrastructure/cloud-witness/admin-service.js';
import type { CloudWitnessControllerDeps } from '../src/infrastructure/cloud-witness/http.js';
import { CloudWitnessFailure } from '../src/infrastructure/cloud-witness/errors.js';
import { configurationDigest, secretFingerprint, validateCloudWitnessConfig }
  from '../src/infrastructure/cloud-witness/config.js';
import { MirroredManifestStore } from '../src/infrastructure/cloud-witness/manifest-store.js';
import { createWitnessS3Client, transportTarget } from '../src/infrastructure/cloud-witness/s3-client.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);
const SEED_REVISION = '00000000-0000-4000-8000-000000000431';
const BUCKET = 'fixlevelup-witness';
const COMMERCIAL_BUCKET = 'commercial-witness';
const KEY_PREFIX = 'witness';
const ENDPOINT = 'https://storage.yandexcloud.net';
const REGION = 'ru-central1';

const KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/**
 * STORE-15: `configuration_digest` binds the SECRET MATERIAL, not only its external reference.
 *
 * The stand has exactly one credential pair, and it is the material every `Register` resolves,
 * so this is the fingerprint the server recomputes the digest with. It is a one-way SHA-256
 * (`config.ts` `secretFingerprint`), never the credential itself.
 */
const STAND_SECRET_FINGERPRINT = secretFingerprint('stand-key', 'stand-secret');

/** The digest a `Register` body must carry for these parameters. */
function digestOf(input: { readonly profileCode: string; readonly bucket: string;
  readonly secretRef: string }): string {
  return configurationDigest({ profileCode: input.profileCode, endpoint: ENDPOINT, region: REGION,
    bucket: input.bucket, keyPrefix: KEY_PREFIX, secretRef: input.secretRef }, STAND_SECRET_FINGERPRINT);
}

// ---------------------------------------------------------------------------
// The in-process S3 stand (no Garage, no network).
// ---------------------------------------------------------------------------

interface StandState { readonly objects: Map<string, Buffer>; fail: boolean }

function startStand(): Promise<{ server: Server; endpoint: string; state: StandState }> {
  const state: StandState = { objects: new Map(), fail: false };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) { chunks.push(Buffer.from(chunk as Uint8Array)); }
      const body = Buffer.concat(chunks);
      if (state.fail) { res.statusCode = 503; res.end(); return; }
      const url = new URL(req.url ?? '/', 'http://stand');
      const segments = url.pathname.replace(/^\//, '').split('/');
      const bucket = segments.shift() ?? '';
      const key = segments.join('/');
      const full = `${bucket}/${key}`;
      if (url.searchParams.has('list-type')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const matching = [...state.objects.keys()].filter((name) => name.startsWith(`${bucket}/${prefix}`)).sort();
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>`
          + `<Prefix>${prefix}</Prefix><KeyCount>${String(matching.length)}</KeyCount>`
          + `<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>`
          + matching.map((name) => `<Contents><Key>${name.slice(bucket.length + 1)}</Key>`
            + `<Size>${String(state.objects.get(name)?.byteLength ?? 0)}</Size></Contents>`).join('')
          + '</ListBucketResult>';
        res.setHeader('Content-Type', 'application/xml');
        res.statusCode = 200; res.end(xml); return;
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && state.objects.has(full)) { res.statusCode = 412; res.end(); return; }
        state.objects.set(full, body);
        res.statusCode = 200; res.end(); return;
      }
      // `HeadBucket` is a HEAD on `/bucket`; a non-empty bucket path is reachable. Without this
      // branch the probe's reachability check would read 404 and every probe would be a FAIL.
      if (req.method === 'HEAD') {
        res.statusCode = bucket.length > 0 ? 200 : 400;
        res.end(); return;
      }
      const stored = state.objects.get(full);
      if (stored === undefined) { res.statusCode = 404; res.end(); return; }
      res.setHeader('Content-Length', String(stored.byteLength));
      res.statusCode = 200; res.end(stored);
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { throw new Error('Missing stand address'); }
      resolve({ server, endpoint: `http://127.0.0.1:${String(address.port)}`, state });
    });
  });
}

p07DatabaseIntegration('P07-STORE cloud witness profiles (HTTP + PostgreSQL)', () => {
  let fixture: P07Fixture;
  let server: Server;
  let closeApp: () => Promise<void>;
  let stand: Awaited<ReturnType<typeof startStand>>;
  let session: { cookie: string; csrf: string };
  /** The CRM session token the HTTP routes and the direct `withCloudWitness` calls present. */
  let token: string;
  /** The real `AuthorizationService` the mounted controller uses, reused by the direct calls. */
  let authz: AuthorizationService;
  /** The controller's step-2/step-3 seams, reused when `switch` is driven directly. */
  let deps: CloudWitnessControllerDeps;
  /** A helper that mirrors the T composition's `withClient` read transactions. */
  let runTransaction: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;

  beforeAll(async () => {
    fixture = await startP07Database();
    stand = await startStand();
    token = randomBytes(32).toString('base64url');
    await fixture.migrator.query(`INSERT INTO foundation.web_sessions
        (id, staff_id, token_hash, auth_version, idle_expires_at, absolute_expires_at, channel)
      SELECT $1, $2, $3, s.auth_version, now() + interval '10 minutes', now() + interval '12 hours', 'CRM'
      FROM foundation.staff s WHERE s.id = $2`,
    [randomUUID(), fixture.staffId, createHash('sha256').update(token).digest('hex')]);
    session = { cookie: `${SESSION_COOKIE_NAME}=${token}`, csrf: staffSessionCsrf(token, CSRF_SECRET) };

    const config = validateCloudWitnessConfig({
      mode: 'local-synthetic-witness', endpoint: ENDPOINT, region: REGION, minTlsVersion: 'TLSv1.2',
      maxResponseBodyBytes: 1_048_576, connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000,
      socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
      bootstrapTargets: [
        { profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION, bucket: BUCKET,
          keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' },
        { profileCode: 'YANDEX_OBJECT_STORAGE', endpoint: ENDPOINT, region: REGION,
          bucket: COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yos_main' },
      ],
      manifestPublicKey: KEYS.publicKey, manifestPrivateKey: KEYS.privateKey,
      endpointOverride: { endpoint: stand.endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
    });
    const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION,
      'stand-key', 'stand-secret'));
    const mirrors = [
      { profileCode: 'YANDEX_CLOUD' as const, bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
      { profileCode: 'YANDEX_OBJECT_STORAGE' as const, bucket: COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX, client },
    ];
    const service = new CloudWitnessAdminService(config, new MirroredManifestStore(config, mirrors),
      { clientFor: () => client, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
    runTransaction = async <T>(fn: (inner: PoolClient) => Promise<T>): Promise<T> => {
      const inner = await fixture.runtime.connect();
      try {
        await inner.query('BEGIN');
        const result = await fn(inner);
        await inner.query('COMMIT');
        return result;
      } catch (error) {
        try { await inner.query('ROLLBACK'); } catch { /* the connection is already broken */ }
        throw error;
      } finally { inner.release(); }
    };
    // Every mutation of `Register`, `Probe` and `Switch` runs on the client its own
    // `withCloudWitness(..., 'write')` transaction hands the service, so there is no
    // write-transaction seam here: only these two read helpers remain.
    deps = {
      generationInDb: (generation) => runTransaction(async (inner) => {
        const { rows } = await inner.query<{ profile_revision_id: string; configuration_digest: string }>(
          `SELECT g.profile_revision_id, r.configuration_digest
             FROM foundation.cloud_witness_generations g
             JOIN foundation.cloud_witness_profile_revisions r ON r.id = g.profile_revision_id
            WHERE g.generation = $1`, [generation]);
        const row = rows[0];
        return row === undefined ? undefined
          : { profileRevisionId: row.profile_revision_id, configurationDigest: row.configuration_digest };
      }),
      contourPrefixesEmpty: (generation) => {
        const prefix = `${KEY_PREFIX}/gen-${String(generation).padStart(6, '0')}/`;
        return Promise.resolve(![...stand.state.objects.keys()].some((key) => key.includes(prefix)));
      },
    };
    authz = new AuthorizationService(fixture.runtime);
    // Mount the routes THROUGH the real composition-T module (`CloudWitnessModule.register`),
    // not by hand-building a controller: this proves the four routes are a registered module
    // of T, which is exactly what §4.3/§7.2 require and what release `R` must not contain.
    const moduleRef = await Test.createTestingModule({
      imports: [CloudWitnessModule.register({
        authorizationService: authz,
        webAuthConfig: { origin: ORIGIN, csrfSecret: CSRF_SECRET },
        adminService: service,
        stateReader: deps,
      })],
    }).compile();
    const app = moduleRef.createNestApplication();
    // The production-ish middleware stack: a global bounded JSON parser and problem filter,
    // so the probe's `{}` body and the closed error envelope are exercised as shipped.
    app.use(boundedJson);
    await app.init();
    server = app.getHttpServer() as Server;
    closeApp = () => app.close();
  }, 180_000);

  afterAll(async () => {
    await closeApp();
    await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); });
    await fixture.close();
  });

  function get(path: string, opts: { origin?: string; body?: unknown } = {}) {
    const req = request(server).get(`/api/v1${path}`).set('Cookie', session.cookie);
    if (opts.origin !== undefined) { req.set('Origin', opts.origin); }
    return req;
  }

  function post(path: string, body: unknown, opts: { origin?: string; csrf?: string;
    idempotencyKey?: string; ifMatch?: string; omitCsrf?: boolean } = {}) {
    const req = request(server).post(`/api/v1${path}`).set('Cookie', session.cookie)
      .set('Origin', opts.origin ?? ORIGIN);
    if (opts.omitCsrf !== true) { req.set('X-CSRF-Token', opts.csrf ?? session.csrf); }
    if (opts.idempotencyKey !== undefined) { req.set('Idempotency-Key', opts.idempotencyKey); }
    if (opts.ifMatch !== undefined) { req.set('If-Match', opts.ifMatch); }
    return req.send(body as object);
  }

  async function journalCount(): Promise<number> {
    const { rows: [row] } = await fixture.migrator.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM foundation.cloud_witness_command_results');
    return Number(row?.count ?? 0);
  }

  /** The singleton row the `If-Match`/`ETag` contract is defined on. */
  async function stateSingleton(): Promise<{ readonly activeGeneration: number;
    readonly activeProfileRevisionId: string; readonly rowVersion: number }> {
    const { rows: [row] } = await fixture.migrator.query<{ active_generation: number;
      active_profile_revision_id: string; row_version: number }>(
      `SELECT active_generation::int AS active_generation, active_profile_revision_id,
              row_version::int AS row_version
         FROM foundation.cloud_witness_state WHERE singleton`);
    if (row === undefined) { throw new Error('Missing cloud_witness_state'); }
    return { activeGeneration: row.active_generation,
      activeProfileRevisionId: row.active_profile_revision_id, rowVersion: row.row_version };
  }

  /** Registers one revision and returns its id. */
  async function register(profileCode: 'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE',
    bucket = BUCKET): Promise<string> {
    const secretRef = profileCode === 'YANDEX_CLOUD' ? 'env:cw_yc_main' : 'env:cw_yos_main';
    const response = await post('/admin/cloud-witness/profiles', {
      profileCode, endpoint: ENDPOINT, region: REGION, bucket, keyPrefix: KEY_PREFIX, secretRef,
      configurationDigest: digestOf({ profileCode, bucket, secretRef }),
      reason: `register ${profileCode}`,
    }, { idempotencyKey: randomUUID() }).expect(201);
    return (response.body as { data: { entityId: string } }).data.entityId;
  }

  /**
   * A service whose static bootstrap registry names ONLY `YANDEX_CLOUD`.
   *
   * §3.2 requires the switch target in `CLOUD_WITNESS_BOOTSTRAP_TARGETS` before the
   * generation is written, because without a bucket to mirror the cumulative manifest into
   * the generation could never be recovered after a rollback; §4.3 step 3 fails closed with
   * `503 CLOUD_WITNESS_UNAVAILABLE`.
   */
  function restrictedService(): CloudWitnessAdminService {
    const restrictedConfig = validateCloudWitnessConfig({
      mode: 'local-synthetic-witness', endpoint: ENDPOINT, region: REGION, minTlsVersion: 'TLSv1.2',
      maxResponseBodyBytes: 1_048_576, connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000,
      socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
      bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION,
        bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }],
      manifestPublicKey: KEYS.publicKey, manifestPrivateKey: KEYS.privateKey,
      endpointOverride: { endpoint: stand.endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
    });
    const restrictedClient = createWitnessS3Client(restrictedConfig,
      transportTarget(restrictedConfig, ENDPOINT, REGION, 'stand-key', 'stand-secret'));
    return new CloudWitnessAdminService(restrictedConfig,
      new MirroredManifestStore(restrictedConfig, [{ profileCode: 'YANDEX_CLOUD', bucket: BUCKET,
        keyPrefix: KEY_PREFIX, client: restrictedClient }]),
      { clientFor: () => restrictedClient, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
  }

  // -------------------------------------------------------------------------
  // GET /settings
  // -------------------------------------------------------------------------
  it('serves the settings with an ETag, no secret_ref, and the seed placeholder active', async () => {
    const response = await get('/admin/cloud-witness/settings').set('Origin', ORIGIN).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['etag']).toBe('"v1"');
    const data = (response.body as { data: Record<string, unknown> }).data;
    expect(data['activeGeneration']).toBe(1);
    expect(data['activeProfileRevisionId']).toBe(SEED_REVISION);
    expect(data['activeProfileCode']).toBe('YANDEX_CLOUD');
    expect(data['rowVersion']).toBe(1);
    // The projection is deliberate: the key is absent, not filtered later.
    expect(JSON.stringify(response.body)).not.toContain('secret_ref');
    expect(JSON.stringify(response.body)).not.toContain('secretRef');
    const profiles = data['profiles'] as Record<string, unknown>[];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ profileCode: 'YANDEX_CLOUD', revision: 1, bucket:
      'unconfigured-bootstrap-placeholder', lastProbeStatus: null });
    // The EXACT key set, not a subset: `toMatchObject` alone let the server and the CRM decoder
    // drift apart once (the decoder required a `reason` the server never sends, so the tab
    // failed closed on live data while every test stayed green). Pinning the set here makes any
    // future field addition or removal a test failure on BOTH sides.
    expect(Object.keys(profiles[0] ?? {}).sort()).toEqual(['bucket', 'configurationDigest', 'createdAt',
      'endpoint', 'id', 'keyPrefix', 'lastProbeAt', 'lastProbeStatus', 'lastProbeValidUntil',
      'profileCode', 'region', 'revision']);
    const generations = data['generations'] as Record<string, unknown>[];
    expect(generations).toHaveLength(1);
    expect(generations[0]).toMatchObject({ generation: 1, profileRevisionId: SEED_REVISION });
    expect(Object.keys(generations[0] ?? {}).sort()).toEqual(['activatedAt', 'generation',
      'profileCode', 'profileRevisionId', 'reason']);
  });

  it('refuses the settings read without the CRM session, a wrong Origin, a body or a query', async () => {
    // No cookie -> 401.
    const unauth = await request(server).get('/api/v1/admin/cloud-witness/settings').expect(401);
    expect(unauth.headers['cache-control']).toBe('no-store');
    // A wrong Origin is a 403.
    await get('/admin/cloud-witness/settings').set('Origin', 'https://evil.example').expect(403);
    // A query parameter is a closed 400.
    await get('/admin/cloud-witness/settings?x=1').expect(400);
    // A GET with a body is a closed 400.
    await request(server).get('/api/v1/admin/cloud-witness/settings')
      .set('Cookie', session.cookie).set('Origin', ORIGIN)
      .set('Content-Type', 'application/json').send({ a: 1 }).expect(400);
  });

  // -------------------------------------------------------------------------
  // POST /profiles (Register)
  // -------------------------------------------------------------------------
  it('registers a revision, replays the same key, and refuses a key/body mismatch', async () => {
    const idempotencyKey = randomUUID();
    const body = { profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION, bucket: BUCKET,
      keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main',
      configurationDigest: digestOf({ profileCode: 'YANDEX_CLOUD', bucket: BUCKET,
        secretRef: 'env:cw_yc_main' }),
      reason: 'first revision' };
    const created = await post('/admin/cloud-witness/profiles', body, { idempotencyKey }).expect(201);
    const createdData = (created.body as { data: { entityId: string; revision: number; replayed: boolean } }).data;
    expect(createdData.revision).toBe(2);
    expect(createdData.replayed).toBe(false);
    expect(created.headers['cache-control']).toBe('no-store');
    // No ETag on Register: only the two row_version routes carry it.
    expect(created.headers['etag']).toBeUndefined();
    // The same key and body is an idempotent 200 with the SAME entity.
    const replay = await post('/admin/cloud-witness/profiles', body, { idempotencyKey }).expect(200);
    expect((replay.body as { data: { entityId: string; replayed: boolean } }).data)
      .toMatchObject({ entityId: createdData.entityId, replayed: true });
    // The same key with a different body is a 409 conflict.
    await post('/admin/cloud-witness/profiles', { ...body, reason: 'changed' }, { idempotencyKey }).expect(409);
  });

  it('enforces the Register header and body rules', async () => {
    const valid = { profileCode: 'YANDEX_OBJECT_STORAGE', endpoint: ENDPOINT, region: REGION,
      bucket: COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yos_main',
      configurationDigest: digestOf({ profileCode: 'YANDEX_OBJECT_STORAGE', bucket: COMMERCIAL_BUCKET,
        secretRef: 'env:cw_yos_main' }),
      reason: 'commercial' };
    // Missing / malformed Idempotency-Key -> 400.
    await post('/admin/cloud-witness/profiles', valid, {}).expect(400);
    await post('/admin/cloud-witness/profiles', valid, { idempotencyKey: 'not-a-uuid' }).expect(400);
    // If-Match is FORBIDDEN on Register -> 400.
    await post('/admin/cloud-witness/profiles', valid, { idempotencyKey: randomUUID(), ifMatch: '"v1"' })
      .expect(400);
    // A non-canonical endpoint, region, bucket, prefix, digest or reason -> 400.
    for (const patch of [{ endpoint: 'http://storage.yandexcloud.net' }, { region: 'us-east-1' },
      { bucket: 'Bad_Bucket' }, { keyPrefix: '../escape' }, { configurationDigest: 'short' },
      { reason: '   ' }, { profileCode: 'YANDEX_OTHER' }, { extra: true }]) {
      await post('/admin/cloud-witness/profiles', { ...valid, ...patch },
        { idempotencyKey: randomUUID() }).expect(400);
    }
    // Missing CSRF -> 403; wrong Origin -> 403.
    await post('/admin/cloud-witness/profiles', valid, { idempotencyKey: randomUUID(), omitCsrf: true })
      .expect(403);
    await post('/admin/cloud-witness/profiles', valid,
      { idempotencyKey: randomUUID(), origin: 'https://evil.example' }).expect(403);
  });

  // -------------------------------------------------------------------------
  // POST /profiles/:id/probe
  // -------------------------------------------------------------------------
  it('probes a revision, commits PASS with a SQL-computed valid_until, and replays', async () => {
    const id = await register('YANDEX_OBJECT_STORAGE', COMMERCIAL_BUCKET);
    const idempotencyKey = randomUUID();
    const response = await post(`/admin/cloud-witness/profiles/${id}/probe`, {}, { idempotencyKey })
      .expect(200);
    const data = (response.body as { data: { probeId: string; status: string; reasonCode: string | null;
      validUntil: string | null; replayed: boolean } }).data;
    expect(data.status).toBe('PASS');
    expect(data.reasonCode).toBeNull();
    expect(data.validUntil).not.toBeNull();
    expect(data.replayed).toBe(false);
    expect(response.headers['etag']).toBeUndefined();
    // A PASS row is in the database with a real window.
    const { rows } = await fixture.migrator.query<{ status: string; reason_code: string | null;
      valid_until: Date | null }>(
      `SELECT status, reason_code, valid_until FROM foundation.cloud_witness_probes WHERE id = $1`,
      [data.probeId]);
    expect(rows[0]?.status).toBe('PASS');
    expect(rows[0]?.reason_code).toBeNull();
    expect(rows[0]?.valid_until).not.toBeNull();
    // The replay returns the same probe id.
    const replay = await post(`/admin/cloud-witness/profiles/${id}/probe`, {}, { idempotencyKey }).expect(200);
    expect((replay.body as { data: { probeId: string; replayed: boolean } }).data)
      .toMatchObject({ probeId: data.probeId, replayed: true });
  });

  it('commits a FAIL probe reliably, with a closed reason code and no valid_until', async () => {
    const id = await register('YANDEX_CLOUD');
    stand.state.fail = true;
    try {
      const response = await post(`/admin/cloud-witness/profiles/${id}/probe`, {},
        { idempotencyKey: randomUUID() }).expect(200);
      const data = (response.body as { data: { status: string; reasonCode: string | null;
        validUntil: string | null } }).data;
      expect(data.status).toBe('FAIL');
      expect(data.reasonCode).toMatch(/^[A-Z0-9_]{2,64}$/);
      expect(data.validUntil).toBeNull();
    } finally {
      stand.state.fail = false;
    }
  });

  it('enforces the Probe header and body rules', async () => {
    const id = await register('YANDEX_CLOUD');
    // A non-empty body is a closed 400.
    await post(`/admin/cloud-witness/profiles/${id}/probe`, { a: 1 },
      { idempotencyKey: randomUUID() }).expect(400);
    // If-Match is FORBIDDEN on Probe -> 400.
    await post(`/admin/cloud-witness/profiles/${id}/probe`, {},
      { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(400);
    // A malformed revision id is a 400, an unknown one a 404.
    await post('/admin/cloud-witness/profiles/not-a-uuid/probe', {},
      { idempotencyKey: randomUUID() }).expect(400);
    await post(`/admin/cloud-witness/profiles/${randomUUID()}/probe`, {},
      { idempotencyKey: randomUUID() }).expect(404);
  });

  // -------------------------------------------------------------------------
  // POST /switch
  // -------------------------------------------------------------------------
  it('requires If-Match (428 absent, 400 malformed) and a fresh PASS probe', async () => {
    const id = await register('YANDEX_OBJECT_STORAGE', COMMERCIAL_BUCKET);
    const body = { targetProfileRevisionId: id, reason: 'switch to commercial' };
    // Absent If-Match -> 428.
    await post('/admin/cloud-witness/switch', body, { idempotencyKey: randomUUID() }).expect(428);
    // Malformed If-Match -> 400 (distinct from the missing header).
    await post('/admin/cloud-witness/switch', body, { idempotencyKey: randomUUID(), ifMatch: 'v1' })
      .expect(400);
    await post('/admin/cloud-witness/switch', body, { idempotencyKey: randomUUID(), ifMatch: '"1"' })
      .expect(400);
    // No probe yet -> 409 PROBE_REQUIRED.
    const required = await post('/admin/cloud-witness/switch', body,
      { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(409);
    expect(required.body).toMatchObject({ code: 'CLOUD_WITNESS_PROBE_REQUIRED' });
    // Switching to the already-active revision -> 409 PROFILE_CONFLICT.
    await post(`/admin/cloud-witness/profiles/${id}/probe`, {}, { idempotencyKey: randomUUID() }).expect(200);
    await post('/admin/cloud-witness/switch',
      { targetProfileRevisionId: SEED_REVISION, reason: 'already active' },
      { idempotencyKey: randomUUID(), ifMatch: '"v1"' }).expect(409);
  });

  it('switches the active profile, bumps generation and row_version, and returns a new ETag', async () => {
    const id = await register('YANDEX_OBJECT_STORAGE', COMMERCIAL_BUCKET);
    await post(`/admin/cloud-witness/profiles/${id}/probe`, {}, { idempotencyKey: randomUUID() }).expect(200);
    const settings = await get('/admin/cloud-witness/settings').set('Origin', ORIGIN).expect(200);
    const rowVersion = (settings.body as { data: { rowVersion: number } }).data.rowVersion;
    const idempotencyKey = randomUUID();
    const body = { targetProfileRevisionId: id, reason: 'move to the commercial bucket' };
    const response = await post('/admin/cloud-witness/switch', body,
      { idempotencyKey, ifMatch: `"v${String(rowVersion)}"` }).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const data = (response.body as { data: { activeProfileRevisionId: string; activeGeneration: number;
      rowVersion: number; replayed: boolean } }).data;
    expect(data.activeProfileRevisionId).toBe(id);
    expect(data.activeGeneration).toBe(2);
    expect(data.rowVersion).toBe(rowVersion + 1);
    expect(data.replayed).toBe(false);
    expect(response.headers['etag']).toBe(`"v${String(rowVersion + 1)}"`);
    // The signed manifest of the new generation exists in BOTH bootstrap buckets.
    expect([...stand.state.objects.keys()].some((key) =>
      key.startsWith(`${BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000002-ACTIVE.json`))).toBe(true);
    expect([...stand.state.objects.keys()].some((key) =>
      key.startsWith(`${COMMERCIAL_BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000002-ACTIVE.json`)))
      .toBe(true);
    // The generation journal and the state singleton moved together.
    const { rows: generations } = await fixture.migrator.query<{ generation: string; profile_revision_id: string }>(
      `SELECT generation::text AS generation, profile_revision_id FROM foundation.cloud_witness_generations
        ORDER BY generation`);
    expect(generations).toEqual([{ generation: '1', profile_revision_id: SEED_REVISION },
      { generation: '2', profile_revision_id: id }]);
    // A replay of the SAME switch still returns its stored outcome after row_version moved:
    // replay happens BEFORE the 412 check.
    const replay = await post('/admin/cloud-witness/switch', body,
      { idempotencyKey, ifMatch: `"v${String(rowVersion)}"` }).expect(200);
    expect((replay.body as { data: { replayed: boolean; activeGeneration: number } }).data)
      .toMatchObject({ replayed: true, activeGeneration: 2 });
    // Switching to the ALREADY-ACTIVE revision is a domain 409, and §4.3 orders the domain
    // 409 checks BEFORE the `If-Match` 412 check — so a stale `If-Match` with a NEW key on the
    // now-active target is still 409 PROFILE_CONFLICT, not 412.
    const alreadyActive = await post('/admin/cloud-witness/switch', body,
      { idempotencyKey: randomUUID(), ifMatch: `"v${String(rowVersion)}"` }).expect(409);
    expect(alreadyActive.body).toMatchObject({ code: 'CLOUD_WITNESS_PROFILE_CONFLICT' });
  });

  it('returns 412 for a stale If-Match on a valid, freshly probed, non-active target', async () => {
    // A fresh PASS-probed revision that is NOT the active one: every domain check passes, so
    // the ONLY remaining refusal is the stale `If-Match` version.
    const id = await register('YANDEX_CLOUD');
    await post(`/admin/cloud-witness/profiles/${id}/probe`, {}, { idempotencyKey: randomUUID() }).expect(200);
    const settings = await get('/admin/cloud-witness/settings').set('Origin', ORIGIN).expect(200);
    const rowVersion = (settings.body as { data: { rowVersion: number } }).data.rowVersion;
    const stale = await post('/admin/cloud-witness/switch',
      { targetProfileRevisionId: id, reason: 'stale version' },
      { idempotencyKey: randomUUID(), ifMatch: `"v${String(rowVersion + 5)}"` }).expect(412);
    expect(stale.body).toMatchObject({ code: 'CLOUD_WITNESS_VERSION_CONFLICT' });
    // ...and the matching version succeeds, proving the 412 was about the version alone.
    await post('/admin/cloud-witness/switch',
      { targetProfileRevisionId: id, reason: 'correct version' },
      { idempotencyKey: randomUUID(), ifMatch: `"v${String(rowVersion)}"` }).expect(200);
  });

  it('never journals a 4xx refusal', async () => {
    const before = await journalCount();
    await post('/admin/cloud-witness/profiles', { profileCode: 'YANDEX_CLOUD' },
      { idempotencyKey: randomUUID() }).expect(400);
    await post('/admin/cloud-witness/switch', { targetProfileRevisionId: randomUUID(), reason: 'x' },
      { idempotencyKey: randomUUID() }).expect(428);
    await post('/admin/cloud-witness/switch', { targetProfileRevisionId: randomUUID(), reason: 'x' },
      { idempotencyKey: randomUUID(), ifMatch: '"v999"' }).expect(404);
    expect(await journalCount()).toBe(before);
  });

  it('keeps the append-only triggers, the state guard and the column ACL intact', async () => {
    // A row trigger only fires for real rows, so seed one probe row first (the one table a
    // legitimate write can reach). Without it a DELETE affects zero rows and proves nothing.
    const seeded = await fixture.migrator.query(
      `INSERT INTO foundation.cloud_witness_probes
         (id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
       SELECT gen_random_uuid(), r.id, r.configuration_digest, 'FAIL', 'CONNECT_FAILED', $1,
              clock_timestamp(), NULL
         FROM foundation.cloud_witness_profile_revisions r WHERE r.id = $2`,
      [fixture.staffId, SEED_REVISION]);
    expect(seeded.rowCount).toBe(1);
    const operator = await fixture.migrator.connect();
    try {
      for (const table of ['cloud_witness_profile_revisions', 'cloud_witness_generations',
        'cloud_witness_command_results']) {
        await expect(operator.query(`TRUNCATE foundation.${table} CASCADE`)).rejects.toMatchObject({ code: '23514' });
      }
      // The two tables that now hold a row prove the ROW guards as well as the TRUNCATE ones.
      await expect(operator.query('DELETE FROM foundation.cloud_witness_probes')).rejects.toMatchObject({ code: '23514' });
      await expect(operator.query('TRUNCATE foundation.cloud_witness_probes CASCADE'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_probes SET reason_code = 'TIMEOUT'`)).rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `DELETE FROM foundation.cloud_witness_profile_revisions WHERE id = $1`, [SEED_REVISION]))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `UPDATE foundation.cloud_witness_profile_revisions SET bucket = 'other' WHERE id = $1`, [SEED_REVISION]))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query(
        `DELETE FROM foundation.cloud_witness_generations WHERE generation = 1`)).rejects.toMatchObject({ code: '23514' });
      // A state UPDATE that skips a version is refused by the guard.
      await expect(operator.query('UPDATE foundation.cloud_witness_state SET row_version = 99'))
        .rejects.toMatchObject({ code: '23514' });
      await expect(operator.query('DELETE FROM foundation.cloud_witness_state'))
        .rejects.toMatchObject({ code: '23514' });
      // No table-level privilege for the runtime on any of the five tables.
      for (const table of ['cloud_witness_profile_revisions', 'cloud_witness_generations',
        'cloud_witness_probes', 'cloud_witness_state', 'cloud_witness_command_results']) {
        const { rows: [row] } = await operator.query<{ elevated: boolean }>(
          `SELECT has_table_privilege('fixlevelup_runtime', $1,
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS elevated`,
          [`foundation.${table}`]);
        expect(row?.elevated).toBe(false);
      }
      // A direct cloud.witness.* grant for a non-ADMIN role is refused by the guard.
      const { rows: [manager] } = await operator.query<{ id: string }>(
        `SELECT id FROM foundation.roles WHERE role_type = 'SYSTEM' AND code = 'MANAGER'`);
      if (manager === undefined) { throw new Error('Missing MANAGER role'); }
      await expect(operator.query(
        `INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
         VALUES ($1, 'cloud.witness.read', 'GLOBAL', true)`, [manager.id]))
        .rejects.toMatchObject({ code: '23514' });
    } finally { operator.release(); }
  });

  it('refuses the switch when the target profile is absent from the bootstrap registry', async () => {
    // STORE-21: this test used to only CONSTRUCT a config and assert
    // `config.bootstrapTargets.map(...)`, which never exercised `SwitchCloudWitnessProfile` and
    // therefore proved nothing about the refusal it claimed to cover. It now runs the real
    // command against the real database and the real S3 stand.
    //
    // A live `YANDEX_OBJECT_STORAGE` revision with a FRESH `PASS` probe: every domain check of
    // §4.3 step 3 (profile conflict, probe required/expired, `If-Match`) passes, so the
    // bootstrap registry is the ONLY refusal left.
    const target = await register('YANDEX_OBJECT_STORAGE', COMMERCIAL_BUCKET);
    await post(`/admin/cloud-witness/profiles/${target}/probe`, {}, { idempotencyKey: randomUUID() })
      .expect(200);
    // A SECOND service whose static registry names only `YANDEX_CLOUD`. §3.2 requires the
    // target profile in `CLOUD_WITNESS_BOOTSTRAP_TARGETS` before a switch, because without a
    // bucket to mirror the cumulative manifest into the generation could never be recovered
    // after a rollback; §4.3 step 3 fails closed with `503 CLOUD_WITNESS_UNAVAILABLE`.
    const restricted = restrictedService();
    const stateBefore = await stateSingleton();
    const journalBefore = await journalCount();
    const objectsBefore = [...stand.state.objects.keys()].sort();
    const envelope = {
      idempotencyKey: randomUUID(),
      ifMatch: `"v${String(stateBefore.rowVersion)}"`,
      body: { targetProfileRevisionId: target, reason: 'target is not in the bootstrap registry' },
    };
    // The exact controller sequence: the off-DB manifest lock wraps ONE authorized write
    // transaction, and the post-commit ACTIVE write is unreachable because step 3 refused.
    let refusal: unknown;
    try {
      await restricted.manifestLock(async () => {
        const result = await authz.withCloudWitness({ kind: 'staff-web', token },
          ['cloud.witness.manage'],
          (ctx) => restricted.switch(ctx, envelope, (generation) => deps.generationInDb(generation),
            (generation, profileCode) => deps.contourPrefixesEmpty(generation, profileCode)),
          'write');
        return restricted.finishSwitch(result);
      });
      refusal = undefined;
    } catch (error) { refusal = error; }
    // A CLOSED refusal from the administrative vocabulary — not an adapter error, not a 500.
    expect(refusal).toBeInstanceOf(CloudWitnessFailure);
    if (!(refusal instanceof CloudWitnessFailure)) {
      throw new Error('Expected a closed CLOUD_WITNESS refusal');
    }
    expect(refusal.code).toBe('CLOUD_WITNESS_UNAVAILABLE');
    // §4.3: a refusal never journals a receipt, never bumps the state singleton, and never
    // leaves a manifest object behind (the `PENDING` write is strictly after this check).
    expect(await journalCount()).toBe(journalBefore);
    expect(await stateSingleton()).toEqual(stateBefore);
    expect([...stand.state.objects.keys()].sort()).toEqual(objectsBefore);
  });

  /**
   * The same refusal over the REAL HTTP route.
   *
   * The test above drives the exact controller sequence directly; this one proves the wire
   * answer as shipped — `POST /api/v1/admin/cloud-witness/switch` through the mounted
   * `CloudWitnessModule`, the global `boundedJson` parser and the isolated
   * `CloudWitnessExceptionFilter` — returns `503` with the closed code
   * `CLOUD_WITNESS_UNAVAILABLE`, `Cache-Control: no-store`, and no side effect at all.
   */
  it('answers the switch route with 503 CLOUD_WITNESS_UNAVAILABLE and no side effect', async () => {
    // A live, freshly probed, non-active target: every domain check except the registry
    // passes, so the bootstrap registry is the only possible refusal.
    const target = await register('YANDEX_OBJECT_STORAGE', COMMERCIAL_BUCKET);
    await post(`/admin/cloud-witness/profiles/${target}/probe`, {}, { idempotencyKey: randomUUID() })
      .expect(200);
    const moduleRef = await Test.createTestingModule({
      imports: [CloudWitnessModule.register({
        authorizationService: authz,
        webAuthConfig: { origin: ORIGIN, csrfSecret: CSRF_SECRET },
        adminService: restrictedService(),
        stateReader: deps,
      })],
    }).compile();
    const restrictedApp = moduleRef.createNestApplication();
    restrictedApp.use(boundedJson);
    await restrictedApp.init();
    const restrictedServer = restrictedApp.getHttpServer() as Server;
    try {
      const stateBefore = await stateSingleton();
      const journalBefore = await journalCount();
      const objectsBefore = [...stand.state.objects.keys()].sort();
      const response = await request(restrictedServer).post('/api/v1/admin/cloud-witness/switch')
        .set('Cookie', session.cookie).set('Origin', ORIGIN).set('X-CSRF-Token', session.csrf)
        .set('Idempotency-Key', randomUUID())
        .set('If-Match', `"v${String(stateBefore.rowVersion)}"`)
        .send({ targetProfileRevisionId: target, reason: 'target is not in the bootstrap registry' });
      expect(response.status).toBe(503);
      expect((response.body as { code: string }).code).toBe('CLOUD_WITNESS_UNAVAILABLE');
      expect(response.headers['cache-control']).toBe('no-store');
      // A refused command journals nothing, advances nothing and writes no manifest.
      expect(await journalCount()).toBe(journalBefore);
      expect(await stateSingleton()).toEqual(stateBefore);
      expect([...stand.state.objects.keys()].sort()).toEqual(objectsBefore);
    } finally { await restrictedApp.close(); }
  }, 60_000);
});
