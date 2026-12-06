/**
 * P07-STORE · the remaining MUST findings of the P07-STORE audit, in the
 * manifest / Switch / Probe / HTTP-controller area (docs/P07-STORE-CONTRACT.md §3.3,
 * §4.3 p.225–254, §4.4, §5.2).
 *
 * This file exists because the audit was taken from an OLDER working tree: the attempt
 * numbering of `STORE-09`, the `ABORTED` fallback of `readHead()` and the `slotContoursEmpty`
 * proof are ALREADY fixed and covered by `p07-store-recovery.test.ts`. What is proven HERE is
 * only what those suites do not cover:
 *
 *  B. a PARTIALLY mirrored phase is RECOVERABLE (append-only repair of the lagging bucket with
 *     the identical bytes) instead of a permanent `503`, and the `ACTIVE` bytes are
 *     DETERMINISTIC (promoted from the `PENDING` payload), so a catch-up never yields `412`;
 *  C. §4.3 step 2 (PENDING reconciliation) and step 4 (ACTIVE) run STRICTLY OUTSIDE
 *     `withCloudWitness`, exactly one authorization transaction is opened, the probe's write
 *     phase uses `ctx.client` only, and a failure around the commit is resolved by the §4.3
 *     p.253 branches (committed -> ACTIVE, absent + empty -> ABORTED, absent + non-empty ->
 *     PENDING stays);
 *  D. the controller orders authentication BEFORE body validation on `Probe` (`401`/`403`
 *     before `400`), keeps the Switch step-1 stateless validation outside the transaction, and
 *     enforces the header rules (`Idempotency-Key`, `If-Match`, no query, no GET body).
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME, staffSessionCsrf } from '../src/auth/http.js';
import type { StaffRequest } from '../src/auth/http.js';
import { CloudWitnessAdminService, etagOf } from '../src/infrastructure/cloud-witness/admin-service.js';
import type { SwitchResult } from '../src/infrastructure/cloud-witness/admin-service.js';
import type { CloudWitnessAuthorizationApi, CloudWitnessContext } from '../src/authz/authorization.service.js';
import type { CloudWitnessCapability } from '../src/authz/capability.js';
import { configurationDigest, secretFingerprint, validateCloudWitnessConfig }
  from '../src/infrastructure/cloud-witness/config.js';
import type { CloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';
import { CloudWitnessFailure, CloudWitnessOperationError } from '../src/infrastructure/cloud-witness/errors.js';
import { CloudWitnessController } from '../src/infrastructure/cloud-witness/http.js';
import type { CloudWitnessControllerDeps } from '../src/infrastructure/cloud-witness/http.js';
import { MirroredManifestStore, manifestGeneration } from '../src/infrastructure/cloud-witness/manifest-store.js';
import type { CloudWitnessManifestPort } from '../src/infrastructure/cloud-witness/manifest-store.js';
import { createWitnessS3Client, transportTarget } from '../src/infrastructure/cloud-witness/s3-client.js';
import type {
  CloudWitnessManifest, CloudWitnessManifestGeneration, CloudWitnessManifestPayload,
} from '../src/infrastructure/cloud-witness/types.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from '../src/infrastructure/cloud-witness/types.js';

const ENDPOINT = 'https://storage.yandexcloud.net';
const REGION = 'ru-central1';
const BUCKET = 'fixlevelup-witness';
const COMMERCIAL_BUCKET = 'commercial-witness';
const KEY_PREFIX = 'witness';
const ORIGIN = 'https://crm.fixlevelup.test';
const CSRF_SECRET = 'c'.repeat(32);
const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const REASON = 'switch to the commercial bucket';

const KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const STAND_SECRET_FINGERPRINT = secretFingerprint('stand-key', 'stand-secret');
const DIGEST = configurationDigest({ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION,
  bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }, STAND_SECRET_FINGERPRINT);

// ---------------------------------------------------------------------------
// The in-process S3 stand, with per-bucket fault injection.
// ---------------------------------------------------------------------------

interface StandState {
  readonly objects: Map<string, Buffer>;
  /** Buckets whose requests all answer `503` (a whole-bucket outage). */
  readonly down: Set<string>;
  /** Buckets whose NEXT `PUT` answers `503` once (the half-written phase). */
  readonly failNextPut: Set<string>;
}

function startStand(): Promise<{ server: Server; endpoint: string; state: StandState }> {
  const state: StandState = { objects: new Map(), down: new Set(), failNextPut: new Set() };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) { chunks.push(Buffer.from(chunk as Uint8Array)); }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://stand');
      const segments = url.pathname.replace(/^\//, '').split('/');
      const bucket = segments.shift() ?? '';
      const key = segments.join('/');
      const full = `${bucket}/${key}`;
      if (state.down.has(bucket)) { res.statusCode = 503; res.end(); return; }
      if (url.searchParams.has('list-type')) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const matching = [...state.objects.keys()]
          .filter((name) => name.startsWith(`${bucket}/${prefix}`)).sort();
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
        if (state.failNextPut.delete(bucket)) { res.statusCode = 503; res.end(); return; }
        if (req.headers['if-none-match'] === '*' && state.objects.has(full)) {
          res.statusCode = 412; res.end(); return;
        }
        state.objects.set(full, body);
        res.statusCode = 200; res.end(); return;
      }
      if (req.method === 'HEAD') { res.statusCode = bucket.length > 0 ? 200 : 400; res.end(); return; }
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

// ---------------------------------------------------------------------------
// Manifest fixtures and doubles.
// ---------------------------------------------------------------------------

function generationOf(generation: number,
  profileCode: 'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE' = 'YANDEX_CLOUD'): CloudWitnessManifestGeneration {
  return manifestGeneration({
    generation,
    profileRevisionId: `00000000-0000-4000-8000-0000000000${String(20 + generation)}`,
    profileCode, endpoint: ENDPOINT, region: REGION,
    bucket: profileCode === 'YANDEX_CLOUD' ? BUCKET : COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX,
    secretRef: profileCode === 'YANDEX_CLOUD' ? 'env:cw_yc_main' : 'env:cw_yos_main',
    configurationDigest: String(generation).repeat(64).slice(0, 64),
    activatedAt: new Date('2026-12-05T00:00:00Z'),
  });
}

function payloadOf(head: number, phase: CloudWitnessManifestPayload['phase'],
  attempt?: number): CloudWitnessManifestPayload {
  return {
    schemaVersion: 1, phase, headGeneration: head,
    createdAt: '2026-12-05T00:00:00.000Z',
    ...(attempt === undefined ? {} : { attempt }),
    generations: Array.from({ length: head }, (_unused, index) => generationOf(index + 1)),
  };
}

function manifestOf(payload: CloudWitnessManifestPayload): CloudWitnessManifest {
  return Object.freeze({ payload, signatureHex: 'a'.repeat(128) });
}

/**
 * A manifest port double that records the CALL ORDER.
 *
 * The order is the whole point of §4.3: the PENDING reconciliation (step 2) must be observable
 * BEFORE the authorization transaction opens, and the `ACTIVE` write (step 4) strictly after it
 * closed. Every method appends to `events`, and `write` mirrors the durable protocol closely
 * enough for `resolvePendingSlot` to read back what it wrote.
 */
class ScriptedManifest implements CloudWitnessManifestPort {
  readonly events: string[];
  readonly writes: { readonly phase: CloudWitnessManifestPayload['phase'];
    readonly payload: CloudWitnessManifestPayload }[] = [];
  head: CloudWitnessManifest | undefined;
  readonly active = new Map<number, CloudWitnessManifest>();
  readonly aborted = new Map<string, CloudWitnessManifest>();
  /** When set, the NEXT `ACTIVE` write fails as an unavailable store. */
  failNextActive = false;

  /** `sink` lets a test share ONE ordered event log with the authorization double. */
  constructor(sink: string[] = []) { this.events = sink; }

  /** Forgets the SETUP writes, so an assertion sees only what the code under test wrote. */
  reset(): void {
    this.writes.length = 0;
    this.events.length = 0;
  }

  repairMirrors(): Promise<number> {
    this.events.push('repair');
    return Promise.resolve(0);
  }

  write(phase: CloudWitnessManifestPayload['phase'], payload: CloudWitnessManifestPayload): Promise<void> {
    this.events.push(`write:${phase}`);
    if (phase === 'ACTIVE' && this.failNextActive) {
      this.failNextActive = false;
      return Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'));
    }
    this.writes.push({ phase, payload });
    if (phase === 'PENDING') { this.head = manifestOf(payload); return Promise.resolve(); }
    if (phase === 'ACTIVE') {
      this.active.set(payload.headGeneration, manifestOf(payload));
      this.head = manifestOf(payload);
      return Promise.resolve();
    }
    this.aborted.set(`${String(payload.headGeneration)}:${String(payload.attempt ?? 1)}`, manifestOf(payload));
    return Promise.resolve();
  }

  readHead(): Promise<CloudWitnessManifest | undefined> {
    this.events.push('readHead');
    return Promise.resolve(this.head);
  }

  read(generation: number, phase: CloudWitnessManifestPayload['phase'],
    attempt?: number): Promise<CloudWitnessManifest | undefined> {
    this.events.push(`read:${phase}`);
    if (phase === 'ACTIVE') { return Promise.resolve(this.active.get(generation)); }
    if (phase === 'PENDING') {
      const head = this.head;
      if (head === undefined || head.payload.phase !== 'PENDING'
        || head.payload.headGeneration !== generation) { return Promise.resolve(undefined); }
      return Promise.resolve((head.payload.attempt ?? 1) === (attempt ?? 1) ? head : undefined);
    }
    return Promise.resolve(this.aborted.get(`${String(generation)}:${String(attempt ?? 1)}`));
  }

  hasActive(generation: number): Promise<boolean> { return Promise.resolve(this.active.has(generation)); }

  latestAttempt(generation: number): Promise<number> {
    const known: number[] = [...this.active.keys()];
    if (this.head !== undefined) { known.push(this.head.payload.headGeneration); }
    return Promise.resolve(known.includes(generation) ? 1 : 0);
  }

  serialize<T>(fn: () => Promise<T>): Promise<T> { return fn(); }
}

/** A config whose mirrors are the two bootstrap targets of the stand. */
function configOf(endpoint: string): CloudWitnessConfig {
  return validateCloudWitnessConfig({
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
    endpointOverride: { endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
  });
}

function manifestObjectKey(bucket: string, name: string): string {
  return `${bucket}/${KEY_PREFIX}/witness-manifests/${name}`;
}

function bytesOf(state: StandState, bucket: string, name: string): Buffer {
  const object = state.objects.get(manifestObjectKey(bucket, name));
  if (object === undefined) { throw new Error(`Missing ${bucket}/${name}`); }
  return object;
}

// ---------------------------------------------------------------------------
// B · a partially mirrored phase is recoverable and the ACTIVE bytes are reproducible
// ---------------------------------------------------------------------------

describe('a partially mirrored manifest phase is repaired, not stuck at 503 (STORE-10/§4.3)', () => {
  let stand: Awaited<ReturnType<typeof startStand>>;
  let client: S3Client;

  beforeAll(async () => {
    stand = await startStand();
    const config = configOf(stand.endpoint);
    client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'stand-key', 'stand-secret'));
  });
  afterAll(async () => { await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }); });
  beforeEach(() => {
    stand.state.objects.clear();
    stand.state.down.clear();
    stand.state.failNextPut.clear();
  });

  function store(config = configOf(stand.endpoint)): MirroredManifestStore {
    return new MirroredManifestStore(config, [
      { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
      { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX, client },
    ]);
  }

  function serviceOf(manifest: MirroredManifestStore): CloudWitnessAdminService {
    return new CloudWitnessAdminService(configOf(stand.endpoint), manifest,
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
  }

  it('completes the phase itself when the second bucket fails inside write()', async () => {
    const manifest = store();
    // The FIRST mirror accepts the immutable object, the SECOND answers 503: the phase is
    // half-written and `readHead()` would classify it as a permanent `partial` refusal.
    stand.state.failNextPut.add(COMMERCIAL_BUCKET);
    await expect(manifest.write('PENDING', payloadOf(2, 'PENDING'))).resolves.toBeUndefined();
    const first = bytesOf(stand.state, BUCKET, 'gen-000002-PENDING.json');
    const second = bytesOf(stand.state, COMMERCIAL_BUCKET, 'gen-000002-PENDING.json');
    // The append-only repair wrote the SAME bytes into the lagging bucket: no overwrite, no
    // delete, and the two copies are byte-identical.
    expect(second.equals(first)).toBe(true);
    // ...and the head is readable again instead of throwing CLOUD_WITNESS_UNAVAILABLE.
    await expect(manifest.readHead())
      .resolves.toMatchObject({ payload: { phase: 'PENDING', headGeneration: 2 } });
  });

  it('repairs a phase a crash left in one bucket only, with the identical bytes', async () => {
    const manifest = store();
    await manifest.write('ACTIVE', payloadOf(3, 'ACTIVE'));
    // A crash between the two immutable PUTs: the second bucket never got the object.
    stand.state.objects.delete(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000003-ACTIVE.json'));
    await expect(manifest.read(3, 'ACTIVE')).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    expect(await manifest.hasActive(3)).toBe(false);
    // The repair is what makes the partial mirror recoverable at all.
    await expect(manifest.repairMirrors()).resolves.toBe(1);
    await expect(manifest.read(3, 'ACTIVE')).resolves.toMatchObject({ payload: { headGeneration: 3 } });
    expect(await manifest.hasActive(3)).toBe(true);
    expect(bytesOf(stand.state, COMMERCIAL_BUCKET, 'gen-000003-ACTIVE.json')
      .equals(bytesOf(stand.state, BUCKET, 'gen-000003-ACTIVE.json'))).toBe(true);
  });

  it('refuses to repair a partial phase whose only copy does not verify', async () => {
    const manifest = store();
    await manifest.write('PENDING', payloadOf(4, 'PENDING'));
    stand.state.objects.delete(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000004-PENDING.json'));
    // The surviving copy is not a verifiable signed manifest: appending it into the other
    // bucket would spread corruption, so the repair is a closed refusal.
    stand.state.objects.set(manifestObjectKey(BUCKET, 'gen-000004-PENDING.json'), Buffer.from('{}', 'utf8'));
    await expect(manifest.repairMirrors()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    expect(stand.state.objects.has(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000004-PENDING.json'))).toBe(false);
  });

  it('never "repairs" two PRESENT copies that disagree, and stays fail-closed', async () => {
    const manifest = store();
    await manifest.write('PENDING', payloadOf(5, 'PENDING'));
    // Rewrite the second copy through a store instance of that single mirror, signing the SAME
    // logical payload with a different `createdAt`: both objects verify, but they disagree.
    const conflicting = new MirroredManifestStore(configOf(stand.endpoint), [
      { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: COMMERCIAL_BUCKET, keyPrefix: KEY_PREFIX, client },
    ]);
    stand.state.objects.delete(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000005-PENDING.json'));
    await conflicting.write('PENDING', { ...payloadOf(5, 'PENDING'), createdAt: '2026-12-05T00:00:01.000Z' });
    await expect(manifest.read(5, 'PENDING')).rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    await expect(manifest.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    // The repair does not "fix" a disagreement by rewriting a bucket.
    await expect(manifest.repairMirrors()).resolves.toBe(0);
    await expect(manifest.read(5, 'PENDING')).rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });

  it('repairs across mirrors that use DIFFERENT key prefixes', async () => {
    // Every bootstrap target carries its OWN `keyPrefix`, so the same phase legitimately has two
    // different key strings. The repair must pair the copies by `(generation, phase, attempt)`
    // and append under the LAGGING mirror's own prefix — pairing by key text would append the
    // copy under a prefix that mirror never reads.
    const prefixed = new MirroredManifestStore(configOf(stand.endpoint), [
      { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: 'witness', client },
      { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: COMMERCIAL_BUCKET, keyPrefix: 'commercial', client },
    ]);
    await prefixed.write('ACTIVE', payloadOf(3, 'ACTIVE'));
    const primary = bytesOf(stand.state, BUCKET, 'gen-000003-ACTIVE.json');
    // The second mirror loses its copy: a half-written phase under a DIFFERENT prefix.
    stand.state.objects.delete(`${COMMERCIAL_BUCKET}/commercial/witness-manifests/gen-000003-ACTIVE.json`);
    await expect(prefixed.hasActive(3)).resolves.toBe(false);
    await expect(prefixed.repairMirrors()).resolves.toBe(1);
    const restored = stand.state.objects.get(
      `${COMMERCIAL_BUCKET}/commercial/witness-manifests/gen-000003-ACTIVE.json`);
    expect(restored).toBeDefined();
    expect(restored?.equals(primary)).toBe(true);
    await expect(prefixed.read(3, 'ACTIVE')).resolves.toMatchObject({ payload: { headGeneration: 3 } });
  });

  it('promotes the ACTIVE manifest from the PENDING payload, so a retry reproduces the bytes', async () => {
    const manifest = store();
    const service = serviceOf(manifest);
    const pending = payloadOf(2, 'PENDING');
    await manifest.write('PENDING', pending);
    const result: SwitchResult = Object.freeze({
      manifestWritten: true,
      outcome: Object.freeze({ applied: true, replayed: false, activeGeneration: 2,
        activeProfileRevisionId: generationOf(2).profileRevisionId, rowVersion: 2 }),
      payload: pending,
    });
    const outcome = await service.finishSwitch(result);
    expect(outcome.activeGeneration).toBe(2);
    const activeBytes = bytesOf(stand.state, BUCKET, 'gen-000002-ACTIVE.json');
    // The ACTIVE object carries the PENDING `createdAt`, not a fresh clock reading: that is what
    // makes the bytes reproducible.
    const parsed = JSON.parse(activeBytes.toString('utf8')) as { payload: CloudWitnessManifestPayload };
    expect(parsed.payload.phase).toBe('ACTIVE');
    expect(parsed.payload.createdAt).toBe(pending.createdAt);
    expect(parsed.payload.generations).toEqual(pending.generations);
    // A retry (the crash window where ACTIVE was already written) appends the SAME immutable
    // bytes: `412` is tolerated as an idempotent success instead of a byte mismatch.
    await expect(service.finishSwitch(result)).resolves.toMatchObject({ activeGeneration: 2 });
    // And a bucket that lagged behind is caught up with those very bytes.
    stand.state.objects.delete(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000002-ACTIVE.json'));
    await expect(manifest.repairMirrors()).resolves.toBe(1);
    expect(bytesOf(stand.state, COMMERCIAL_BUCKET, 'gen-000002-ACTIVE.json').equals(activeBytes)).toBe(true);
  });

  it('unblocks the switch when a lagging bucket is repaired before the head is read', async () => {
    const manifest = store();
    const service = serviceOf(manifest);
    // The PENDING of generation 2 reached the primary bucket only: the next switch used to die
    // on `readHead()` -> 503 and could never resolve the slot.
    await manifest.write('PENDING', payloadOf(2, 'PENDING'));
    stand.state.objects.delete(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000002-PENDING.json'));
    await expect(manifest.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    // The reconciliation repairs the phase and then closes the never-committed slot with
    // ABORTED (no database row, zero contour objects) instead of failing forever.
    await expect(service.reconcilePending(() => Promise.resolve(undefined), () => Promise.resolve(true)))
      .resolves.toBeUndefined();
    expect(stand.state.objects.has(manifestObjectKey(COMMERCIAL_BUCKET, 'gen-000002-ABORTED.json'))).toBe(true);
    await expect(manifest.readHead()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// C · §4.3 transaction boundaries of Switch and Probe
// ---------------------------------------------------------------------------

const STATE_ROW = { active_generation: '1', active_profile_revision_id: CLOUD_WITNESS_SEED_REVISION_ID,
  row_version: '1' };
const GENERATION_ONE_ROW = { generation: '1', profile_revision_id: CLOUD_WITNESS_SEED_REVISION_ID,
  profile_code: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION, bucket: BUCKET,
  key_prefix: KEY_PREFIX, secret_ref: 'env:cw_yc_main', configuration_digest: 'b'.repeat(64),
  activated_at: new Date('2026-12-05T00:00:00Z') };
const TARGET_ROW = { id: TARGET_ID, profile_code: 'YANDEX_CLOUD', revision: '2', endpoint: ENDPOINT,
  region: REGION, bucket: BUCKET, key_prefix: KEY_PREFIX, secret_ref: 'env:cw_yc_main',
  configuration_digest: DIGEST };

/**
 * The database client of one authorized switch transaction.
 *
 * It answers exactly the statements `commitSwitch` issues, and RECORDS every statement so a test
 * can prove that the switch ran on the client the authorization transaction handed over.
 */
function switchClient(): { readonly queries: string[]; query(sql: string): Promise<{ rows: unknown[] }> } {
  const queries: string[] = [];
  return {
    queries,
    query: (sql: string) => {
      queries.push(sql);
      if (sql.includes('SELECT g.generation')) { return Promise.resolve({ rows: [GENERATION_ONE_ROW] }); }
      if (sql.includes('cloud_witness_state')) { return Promise.resolve({ rows: [STATE_ROW] }); }
      if (sql.includes('cloud_witness_profile_revisions WHERE id')) { return Promise.resolve({ rows: [TARGET_ROW] }); }
      if (sql.includes('cloud_witness_probes')) { return Promise.resolve({ rows: [{ status: 'PASS', fresh: true }] }); }
      return Promise.resolve({ rows: [] });
    },
  };
}

/** A client that must never be touched: it proves a phase does no database work. */
function untouchedClient(): { query(sql: string): Promise<{ rows: unknown[] }> } {
  return { query: (sql: string) => Promise.reject(new Error(`Unexpected SQL: ${sql}`)) };
}

function contextOf(client: unknown): CloudWitnessContext {
  return {
    client,
    principal: { kind: 'staff-web', staffId: 'staff-1' },
    staffId: 'staff-1',
    role: { id: 'role-1' },
    cloudWitnessPermissions: ['cloud.witness.manage'],
  } as unknown as CloudWitnessContext;
}

/** Records the §4.3 step order around the ONE authorization transaction. */
class RecordingAuthz implements CloudWitnessAuthorizationApi {
  readonly events: string[];
  readonly modes: (string | undefined)[] = [];
  readonly capabilities: (readonly CloudWitnessCapability[])[] = [];
  readonly proofs: unknown[] = [];
  mode: 'run' | 'fail' = 'run';

  constructor(events: string[], private readonly context: CloudWitnessContext) {
    this.events = events;
  }

  async withCloudWitness<T>(proof: unknown, requiredCapabilities: readonly CloudWitnessCapability[],
    fn: (ctx: CloudWitnessContext) => Promise<T>, mode?: 'read' | 'write'): Promise<T> {
    this.proofs.push(proof);
    this.capabilities.push(requiredCapabilities);
    this.modes.push(mode);
    this.events.push('authz:enter');
    await Promise.resolve();
    if (this.mode === 'fail') { throw new CloudWitnessFailure('CLOUD_WITNESS_UNAVAILABLE'); }
    const result = await fn(this.context);
    this.events.push('authz:exit');
    return result;
  }
}

/** A counting authorization double that runs the callback against a prepared context. */
class StubAuthz implements CloudWitnessAuthorizationApi {
  calls = 0;
  readonly modes: (string | undefined)[] = [];
  readonly capabilities: (readonly CloudWitnessCapability[])[] = [];
  readonly proofs: unknown[] = [];

  constructor(private readonly context: CloudWitnessContext) {}

  async withCloudWitness<T>(proof: unknown, requiredCapabilities: readonly CloudWitnessCapability[],
    fn: (ctx: CloudWitnessContext) => Promise<T>, mode?: 'read' | 'write'): Promise<T> {
    this.calls += 1;
    this.proofs.push(proof);
    this.capabilities.push(requiredCapabilities);
    this.modes.push(mode);
    await Promise.resolve();
    return fn(this.context);
  }
}

class FakeResponse {
  statusCode = 0;
  headersSent = false;
  destroyed = false;
  readonly headers = new Map<string, string>();
  body = '';
  setHeader(name: string, value: string): void { this.headers.set(name.toLowerCase(), value); }
  end(body?: string): void { this.body = body ?? ''; this.headersSent = true; }
}

function requestOf(options: { readonly method: string; readonly url: string; readonly body?: unknown;
  readonly cookie?: string | undefined; readonly csrf?: string | undefined;
  readonly origin?: string | undefined; readonly idempotencyKey?: string | undefined;
  readonly ifMatch?: string | undefined }): StaffRequest {
  const rawHeaders: string[] = [];
  const push = (name: string, value: string): void => { rawHeaders.push(name, value); };
  push('Content-Type', 'application/json');
  if (options.cookie !== undefined) { push('Cookie', options.cookie); }
  if (options.csrf !== undefined) { push('X-CSRF-Token', options.csrf); }
  if (options.origin !== undefined) { push('Origin', options.origin); }
  if (options.idempotencyKey !== undefined) { push('Idempotency-Key', options.idempotencyKey); }
  if (options.ifMatch !== undefined) { push('If-Match', options.ifMatch); }
  return { method: options.method, url: options.url, body: options.body,
    rawHeaders } as unknown as StaffRequest;
}

/** The HTTP status of a closed refusal, without depending on the HTTP layer. */
function statusOf(error: unknown): number | undefined {
  if (error instanceof CloudWitnessFailure) { return error.getStatus(); }
  if (error instanceof UnauthorizedException) { return 401; }
  if (error instanceof ForbiddenException) { return 403; }
  if (error instanceof BadRequestException) { return 400; }
  return undefined;
}

async function catchOf(fn: () => Promise<unknown>): Promise<unknown> {
  try { await fn(); return undefined; } catch (error) { return error; }
}

function controllerWith(manifest: ScriptedManifest, authz: CloudWitnessAuthorizationApi,
  deps: Partial<CloudWitnessControllerDeps> = {}): CloudWitnessController {
  const config = configOf('http://127.0.0.1:1');
  const service = new CloudWitnessAdminService(config, manifest,
    { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
  return new CloudWitnessController(authz, { origin: ORIGIN, csrfSecret: CSRF_SECRET }, service, {
    generationInDb: () => Promise.resolve(undefined),
    contourPrefixesEmpty: () => Promise.resolve(true),
    ...deps,
  });
}

describe('§4.3 step 2 and step 4 run outside the authorization transaction', () => {
  const TOKEN = 'A'.repeat(43);
  const AUTH = { cookie: `${SESSION_COOKIE_NAME}=${TOKEN}`,
    csrf: staffSessionCsrf(TOKEN, CSRF_SECRET), origin: ORIGIN };

  function switchRequest(): StaffRequest {
    return requestOf({ method: 'POST', url: '/api/v1/admin/cloud-witness/switch',
      body: { targetProfileRevisionId: TARGET_ID, reason: REASON },
      cookie: AUTH.cookie, csrf: AUTH.csrf, origin: AUTH.origin,
      idempotencyKey: randomUUID(), ifMatch: '"v1"' });
  }

  it('reconciles step 2 BEFORE the single transaction and writes ACTIVE after it', async () => {
    // ONE ordered log shared by the manifest double and the authorization double: the §4.3
    // step order is the assertion.
    const events: string[] = [];
    const manifest = new ScriptedManifest(events);
    const client = switchClient();
    const authz = new RecordingAuthz(events, contextOf(client));
    const controller = controllerWith(manifest, authz);
    const res = new FakeResponse();

    await controller.switch(switchRequest(), res as unknown as ServerResponse);

    // Exactly ONE authorization transaction, opened AFTER the step-2 reconciliation.
    expect(authz.modes).toEqual(['write']);
    expect(events.filter((event) => event === 'authz:enter')).toHaveLength(1);
    const enter = events.indexOf('authz:enter');
    const exit = events.indexOf('authz:exit');
    const reconcile = events.indexOf('readHead');
    const pendingWrite = events.indexOf('write:PENDING');
    const activeWrite = events.indexOf('write:ACTIVE');
    expect(reconcile).toBeGreaterThanOrEqual(0);
    expect(reconcile).toBeLessThan(enter);
    expect(enter).toBeLessThan(pendingWrite);
    expect(pendingWrite).toBeLessThan(exit);
    // Step 4 is strictly AFTER the commit: the ACTIVE write cannot be inside the transaction.
    expect(exit).toBeLessThan(activeWrite);
    // The repair of a partially mirrored phase is part of step 2 and also runs before it.
    expect(events.indexOf('repair')).toBeLessThan(enter);
    // Every mutation ran on the client the authorization transaction handed over.
    expect(client.queries.some((sql) => sql.includes('INSERT INTO foundation.cloud_witness_generations')))
      .toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('etag')).toBe(etagOf(2));
  });

  it('resolves the slot after a failed transaction and never writes ACTIVE', async () => {
    const events: string[] = [];
    const manifest = new ScriptedManifest(events);
    const authz = new RecordingAuthz(events, contextOf(untouchedClient()));
    authz.mode = 'fail';
    const controller = controllerWith(manifest, authz);
    const res = new FakeResponse();

    const failure = await catchOf(() => controller.switch(switchRequest(), res as unknown as ServerResponse));

    expect(failure).toBeInstanceOf(CloudWitnessFailure);
    expect(statusOf(failure)).toBe(503);
    expect(manifest.writes.filter((write) => write.phase === 'ACTIVE')).toHaveLength(0);
    // The failure resolution re-reads the head (a second step-2 pass), but never opens a second
    // authorization transaction.
    expect(events.filter((event) => event === 'readHead')).toHaveLength(2);
    expect(authz.modes).toEqual(['write']);
  });

  it('closes an orphaned PENDING with ACTIVE when G+1 did commit (ambiguous COMMIT)', async () => {
    const manifest = new ScriptedManifest();
    const pending = payloadOf(2, 'PENDING');
    await manifest.write('PENDING', pending);
    manifest.reset();
    const service = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest,
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });

    await service.resolveFailedSwitch(
      () => Promise.resolve({ profileRevisionId: generationOf(2).profileRevisionId,
        configurationDigest: generationOf(2).configurationDigest }),
      () => Promise.resolve(false));

    // §4.3 p.253 branch 1: the generation IS in the database, so the correct marker is ACTIVE —
    // never ABORTED, and the slot is not left blocking every later live write.
    expect(manifest.writes.map((write) => write.phase)).toEqual(['ACTIVE']);
    expect(manifest.writes[0]?.payload.createdAt).toBe(pending.createdAt);
    expect(manifest.aborted.size).toBe(0);
    expect(await manifest.hasActive(2)).toBe(true);
  });

  it('closes an orphaned PENDING with ABORTED when G+1 is absent and the contours are empty', async () => {
    const manifest = new ScriptedManifest();
    await manifest.write('PENDING', payloadOf(2, 'PENDING'));
    manifest.reset();
    const service = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest,
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });

    await service.resolveFailedSwitch(() => Promise.resolve(undefined), () => Promise.resolve(true));

    // §4.3 p.253 branch 2: the generation never reached the database and wrote nothing, so the
    // attempt is closed for the SAME attempt number (no DeleteObject, no new attempt yet).
    expect(manifest.writes.map((write) => write.phase)).toEqual(['ABORTED']);
    expect(manifest.aborted.has('2:1')).toBe(true);
  });

  it('leaves the PENDING in place when G+1 is absent but the contours are not empty', async () => {
    const manifest = new ScriptedManifest();
    await manifest.write('PENDING', payloadOf(2, 'PENDING'));
    manifest.reset();
    const service = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest,
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });

    await service.resolveFailedSwitch(() => Promise.resolve(undefined), () => Promise.resolve(false));

    // §4.3 p.253 branch 3: the tail may hold real objects, so nothing is written — the PENDING
    // stays as the fail-closed marker.
    expect(manifest.writes).toHaveLength(0);
    expect(manifest.aborted.size).toBe(0);
    expect(manifest.head?.payload.phase).toBe('PENDING');
  });

  it('refuses to close a slot whose database parity does not match the signed payload', async () => {
    const manifest = new ScriptedManifest();
    await manifest.write('PENDING', payloadOf(2, 'PENDING'));
    manifest.reset();
    const service = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest,
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });

    // The database knows generation 2 under a DIFFERENT revision/digest: writing either marker
    // would claim an agreement that does not exist.
    await service.resolveFailedSwitch(
      () => Promise.resolve({ profileRevisionId: randomUUID(), configurationDigest: 'c'.repeat(64) }),
      () => Promise.resolve(true));
    expect(manifest.writes).toHaveLength(0);
  });

  it('writes the probe outcome on the authorization client, never on a second connection', async () => {
    const manifest = new ScriptedManifest();
    const queries: string[] = [];
    const client = {
      query: (sql: string) => {
        queries.push(sql);
        if (sql.includes('cloud_witness_profile_revisions WHERE id')) {
          return Promise.resolve({ rows: [{ id: TARGET_ID, profile_code: 'YANDEX_CLOUD', revision: '2',
            endpoint: ENDPOINT, region: REGION, bucket: BUCKET, key_prefix: KEY_PREFIX,
            secret_ref: 'env:cw_yc_main', configuration_digest: DIGEST }] });
        }
        if (sql.includes('RETURNING probed_at')) {
          return Promise.resolve({ rows: [{ probed_at: new Date('2026-12-05T00:00:00Z'),
            valid_until: new Date('2026-12-06T00:00:00Z') }] });
        }
        return Promise.resolve({ rows: [] });
      },
    };
    const service = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest,
      // The resolver is NEVER consulted by phase C: no S3 client is built there.
      { clientFor: () => { throw new Error('probeCommit must not resolve a transport'); },
        fingerprintFor: () => STAND_SECRET_FINGERPRINT });
    const plan = { kind: 'probe' as const,
      revision: { id: TARGET_ID, profile_code: 'YANDEX_CLOUD' as const, revision: '2', endpoint: ENDPOINT,
        region: REGION, bucket: BUCKET, key_prefix: KEY_PREFIX, secret_ref: 'env:cw_yc_main',
        configuration_digest: DIGEST },
      probeId: '22222222-2222-4222-8222-222222222222', idempotencyKey: randomUUID(),
      targetRef: TARGET_ID, digest: 'd'.repeat(64) };

    const outcome = await service.probeCommit(contextOf(client), plan, { ok: true });

    expect(outcome.status).toBe('PASS');
    expect(queries.some((sql) => sql.includes('INSERT INTO foundation.cloud_witness_probes'))).toBe(true);
    expect(queries.some((sql) => sql.includes('INSERT INTO foundation.cloud_witness_command_results'))).toBe(true);
    // §4.3: the write phase must not open a second transaction or a second connection — every
    // statement above ran on the very client the authorization transaction supplied.
    expect(queries.length).toBeGreaterThanOrEqual(4);

    const rotated = new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), manifest, {
      clientFor: () => { throw new Error('an outdated revision must not be probed'); },
      fingerprintFor: () => secretFingerprint('rotated-key', 'rotated-secret'),
    });
    await expect(rotated.probeBucket(plan)).resolves.toEqual({ ok: false, reasonCode: 'CONNECT_FAILED' });
  });
});

// ---------------------------------------------------------------------------
// D · the controller order: authentication BEFORE body validation, and the header rules
// ---------------------------------------------------------------------------

describe('the probe controller authenticates before it validates the body (§4.3 phase A)', () => {
  const TOKEN = 'B'.repeat(43);
  const AUTH = { cookie: `${SESSION_COOKIE_NAME}=${TOKEN}`,
    csrf: staffSessionCsrf(TOKEN, CSRF_SECRET), origin: ORIGIN };

  /** A service double: the ordering tests must fail before any command logic is reached. */
  const noService = {} as unknown as CloudWitnessAdminService;

  /**
   * A REAL service over a scripted manifest.
   *
   * The header/body rules of `Probe` (`If-Match` forbidden, strict `Idempotency-Key`, `:id`
   * UUID) are enforced INSIDE phase A (`probeBegin`), i.e. inside the authorization callback,
   * so they need the real command service. The client is an untouched one: every rule below is
   * decided BEFORE the revision lock, so no SQL may ever run.
   */
  function realService(): CloudWitnessAdminService {
    return new CloudWitnessAdminService(configOf('http://127.0.0.1:1'), new ScriptedManifest(),
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
  }

  function controllerFor(authz: CloudWitnessAuthorizationApi): CloudWitnessController {
    return new CloudWitnessController(authz, { origin: ORIGIN, csrfSecret: CSRF_SECRET }, noService, {
      generationInDb: () => Promise.resolve(undefined),
      contourPrefixesEmpty: () => Promise.resolve(true),
    });
  }

  function realController(authz: CloudWitnessAuthorizationApi): CloudWitnessController {
    return new CloudWitnessController(authz, { origin: ORIGIN, csrfSecret: CSRF_SECRET }, realService(), {
      generationInDb: () => Promise.resolve(undefined),
      contourPrefixesEmpty: () => Promise.resolve(true),
    });
  }

  function probeRequest(options: { readonly cookie?: string; readonly csrf?: string;
    readonly origin?: string; readonly body?: unknown; readonly ifMatch?: string;
    readonly idempotencyKey?: string }): StaffRequest {
    return requestOf({ method: 'POST',
      url: `/api/v1/admin/cloud-witness/profiles/${TARGET_ID}/probe`,
      body: options.body, cookie: options.cookie, csrf: options.csrf, origin: options.origin,
      idempotencyKey: options.idempotencyKey, ifMatch: options.ifMatch });
  }

  it('answers 401 for a missing session even when the body is invalid', async () => {
    const authz = new StubAuthz(contextOf(untouchedClient()));
    const controller = controllerFor(authz);
    const res = new FakeResponse();
    // A non-empty body used to be a 400 BEFORE the session was checked, telling an
    // unauthenticated caller how far its request got.
    const failure = await catchOf(() => controller.probe(
      probeRequest({ body: { a: 1 } }), res as unknown as ServerResponse, TARGET_ID));
    expect(statusOf(failure)).toBe(401);
    expect(authz.calls).toBe(0);
  });

  it('answers 403 for a missing CSRF token or a foreign Origin before the body check', async () => {
    const authz = new StubAuthz(contextOf(untouchedClient()));
    const controller = controllerFor(authz);
    const res = new FakeResponse();
    const noCsrf = await catchOf(() => controller.probe(
      probeRequest({ cookie: AUTH.cookie, origin: ORIGIN, body: { a: 1 } }),
      res as unknown as ServerResponse, TARGET_ID));
    expect(statusOf(noCsrf)).toBe(403);
    const foreign = await catchOf(() => controller.probe(
      probeRequest({ cookie: AUTH.cookie, csrf: AUTH.csrf, origin: 'https://evil.example', body: { a: 1 } }),
      res as unknown as ServerResponse, TARGET_ID));
    expect(statusOf(foreign)).toBe(403);
    expect(authz.calls).toBe(0);
  });

  it('answers 400 for an authorized caller with a non-empty body, before any command runs', async () => {
    const authz = new StubAuthz(contextOf(untouchedClient()));
    const controller = controllerFor(authz);
    const res = new FakeResponse();
    const failure = await catchOf(() => controller.probe(
      probeRequest({ ...AUTH, body: { a: 1 } }), res as unknown as ServerResponse, TARGET_ID));
    expect(failure).toBeInstanceOf(CloudWitnessFailure);
    expect(failure).toMatchObject({ code: 'CLOUD_WITNESS_INVALID' });
    expect(statusOf(failure)).toBe(400);
    expect(authz.calls).toBe(0);
  });

  it('refuses If-Match, a malformed id and a malformed Idempotency-Key with 400', async () => {
    const authz = new StubAuthz(contextOf(untouchedClient()));
    const controller = realController(authz);
    const res = new FakeResponse();
    for (const request of [
      probeRequest({ ...AUTH, body: {}, ifMatch: '"v1"', idempotencyKey: randomUUID() }),
      probeRequest({ ...AUTH, body: {}, idempotencyKey: 'not-a-uuid' }),
    ]) {
      const failure = await catchOf(() => controller.probe(request, res as unknown as ServerResponse, TARGET_ID));
      expect(statusOf(failure)).toBe(400);
    }
    // A malformed `:id` is refused inside phase A, before any S3 or database work.
    const badId = await catchOf(() => controller.probe(
      probeRequest({ ...AUTH, body: {}, idempotencyKey: randomUUID() }),
      res as unknown as ServerResponse, 'not-a-uuid'));
    expect(statusOf(badId)).toBe(400);
    // Every refusal above is decided BEFORE the revision lock: no SQL ever ran on the client.
    expect(authz.calls).toBe(3);
  });
});

describe('the switch controller keeps step 1 stateless and enforces the header rules', () => {
  const TOKEN = 'C'.repeat(43);
  const AUTH = { cookie: `${SESSION_COOKIE_NAME}=${TOKEN}`,
    csrf: staffSessionCsrf(TOKEN, CSRF_SECRET), origin: ORIGIN };

  function switchRequest(overrides: { readonly body?: unknown; readonly ifMatch?: string;
    readonly idempotencyKey?: string; readonly url?: string } = {}): StaffRequest {
    return requestOf({ method: 'POST',
      url: overrides.url ?? '/api/v1/admin/cloud-witness/switch',
      body: overrides.body ?? { targetProfileRevisionId: TARGET_ID, reason: REASON },
      cookie: AUTH.cookie, csrf: AUTH.csrf, origin: AUTH.origin,
      idempotencyKey: overrides.idempotencyKey ?? randomUUID(), ifMatch: overrides.ifMatch });
  }

  it('refuses every step-1 violation before the lock, the reconciliation or any transaction', async () => {
    // §4.3 step 1 ("без транзакции БД") covers the body DTO, the mandatory `If-Match` and the
    // strict `Idempotency-Key`. Each of them must be decided BEFORE the off-DB manifest lock,
    // i.e. before any S3 listing/repair/write and before any pooled connection is taken.
    for (const request of [
      switchRequest({ body: { targetProfileRevisionId: 'not-a-uuid', reason: REASON } }),
      switchRequest({ body: { targetProfileRevisionId: TARGET_ID, reason: '   ' } }),
      switchRequest(),                                            // absent If-Match -> 428
      switchRequest({ ifMatch: 'v1' }),                           // malformed If-Match -> 400
      switchRequest({ ifMatch: '"v1"', idempotencyKey: 'not-a-uuid' }),
    ]) {
      const events: string[] = [];
      const manifest = new ScriptedManifest(events);
      const authz = new RecordingAuthz(events, contextOf(untouchedClient()));
      const controller = controllerWith(manifest, authz);
      const failure = await catchOf(() => controller.switch(request, new FakeResponse() as unknown as ServerResponse));
      // A closed 4xx of the §4.3 step-1 vocabulary (428 for the missing header, 400 otherwise).
      expect([400, 428]).toContain(statusOf(failure));
      // Nothing was opened: no reconciliation, no repair, no write, no authorization callback.
      expect(events).toEqual([]);
    }
  });

  it('requires If-Match (428 absent, 400 malformed) and a strict Idempotency-Key', async () => {
    const manifest = new ScriptedManifest();
    const authz = new RecordingAuthz([], contextOf(untouchedClient()));
    const controller = controllerWith(manifest, authz);
    const res = new FakeResponse();

    const absent = await catchOf(() => controller.switch(switchRequest(), res as unknown as ServerResponse));
    expect(statusOf(absent)).toBe(428);
    expect(absent).toMatchObject({ code: 'PRECONDITION_REQUIRED' });

    const malformed = await catchOf(() => controller.switch(
      switchRequest({ ifMatch: 'v1' }), res as unknown as ServerResponse));
    expect(statusOf(malformed)).toBe(400);

    const badKey = await catchOf(() => controller.switch(
      switchRequest({ ifMatch: '"v1"', idempotencyKey: 'not-a-uuid' }), res as unknown as ServerResponse));
    expect(statusOf(badKey)).toBe(400);
  });

  it('refuses a query parameter on a mutation and a body or query on the settings read', async () => {
    const manifest = new ScriptedManifest();
    const authz = new RecordingAuthz([], contextOf(untouchedClient()));
    const controller = controllerWith(manifest, authz);
    const res = new FakeResponse();

    const query = await catchOf(() => controller.switch(
      switchRequest({ ifMatch: '"v1"', url: '/api/v1/admin/cloud-witness/switch?x=1' }),
      res as unknown as ServerResponse));
    expect(statusOf(query)).toBe(400);

    // The GET read: a body and a query are both closed 400s, decided before the session is
    // resolved (and therefore before any transaction).
    const readAuthz = new StubAuthz(contextOf(untouchedClient()));
    const readController = new CloudWitnessController(readAuthz,
      { origin: ORIGIN, csrfSecret: CSRF_SECRET }, {} as unknown as CloudWitnessAdminService,
      { generationInDb: () => Promise.resolve(undefined), contourPrefixesEmpty: () => Promise.resolve(true) });
    const withBody = await catchOf(() => readController.settings(
      requestOf({ method: 'GET', url: '/api/v1/admin/cloud-witness/settings', body: { a: 1 },
        cookie: AUTH.cookie, origin: ORIGIN }), res as unknown as ServerResponse));
    expect(statusOf(withBody)).toBe(400);
    const withQuery = await catchOf(() => readController.settings(
      requestOf({ method: 'GET', url: '/api/v1/admin/cloud-witness/settings?x=1',
        cookie: AUTH.cookie, origin: ORIGIN }), res as unknown as ServerResponse));
    expect(statusOf(withQuery)).toBe(400);
    expect(readAuthz.calls).toBe(0);
  });

  it('serves the settings with an ETag and no-store, and never leaks a secret reference', async () => {
    const settingsClient = {
      query: (sql: string) => {
        if (sql.includes('cloud_witness_generations')) { return Promise.resolve({ rows: [] }); }
        if (sql.includes('cloud_witness_state')) { return Promise.resolve({ rows: [STATE_ROW] }); }
        if (sql.includes('cloud_witness_profile_revisions')) {
          return Promise.resolve({ rows: [{ id: CLOUD_WITNESS_SEED_REVISION_ID,
            profile_code: 'YANDEX_CLOUD', revision: '1', endpoint: ENDPOINT, region: REGION,
            bucket: 'unconfigured-bootstrap-placeholder', key_prefix: KEY_PREFIX,
            configuration_digest: 'b'.repeat(64), reason: 'seed', created_at: new Date('2026-12-05T00:00:00Z'),
            probe_status: null, probed_at: null, valid_until: null }] });
        }
        return Promise.resolve({ rows: [] });
      },
    };
    const authz = new StubAuthz(contextOf(settingsClient));
    const config = configOf('http://127.0.0.1:1');
    const service = new CloudWitnessAdminService(config, new ScriptedManifest(),
      { clientFor: () => undefined, fingerprintFor: () => STAND_SECRET_FINGERPRINT });
    const controller = new CloudWitnessController(authz, { origin: ORIGIN, csrfSecret: CSRF_SECRET },
      service, { generationInDb: () => Promise.resolve(undefined), contourPrefixesEmpty: () => Promise.resolve(true) });
    const res = new FakeResponse();

    await controller.settings(requestOf({ method: 'GET', url: '/api/v1/admin/cloud-witness/settings',
      cookie: AUTH.cookie, origin: ORIGIN }), res as unknown as ServerResponse);

    expect(res.statusCode).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('etag')).toBe('"v1"');
    // `secret_ref` is projected out, not filtered later.
    expect(res.body).not.toContain('secret_ref');
    expect(res.body).not.toContain('secretRef');
  });

  it('refuses a wrong Origin on the settings read with 403 before any transaction', async () => {
    const authz = new StubAuthz(contextOf(untouchedClient()));
    const controller = new CloudWitnessController(authz, { origin: ORIGIN, csrfSecret: CSRF_SECRET },
      {} as unknown as CloudWitnessAdminService,
      { generationInDb: () => Promise.resolve(undefined), contourPrefixesEmpty: () => Promise.resolve(true) });
    const res = new FakeResponse();
    const failure = await catchOf(() => controller.settings(
      requestOf({ method: 'GET', url: '/api/v1/admin/cloud-witness/settings',
        cookie: AUTH.cookie, origin: 'https://evil.example' }), res as unknown as ServerResponse));
    expect(statusOf(failure)).toBe(403);
    expect(authz.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The one configuration digest the Register/Probe/Switch bodies must carry.
// ---------------------------------------------------------------------------

describe('the canonical configuration digest binds the secret material (STORE-15)', () => {
  it('is stable for the stand credential and changes with the material', () => {
    const description = { profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION,
      bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' };
    const first = configurationDigest(description, STAND_SECRET_FINGERPRINT);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(configurationDigest(description, STAND_SECRET_FINGERPRINT)).toBe(first);
    // A rotated credential under an unchanged reference MUST invalidate the previous PASS.
    expect(configurationDigest(description, secretFingerprint('other-key', 'other-secret'))).not.toBe(first);
  });
});
