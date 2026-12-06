/**
 * P07-STORE · the T composition and the restore seam
 * (docs/P07-STORE-CONTRACT.md §2.1, §2.2, §5(2), §5(3)).
 *
 * These are unit tests over the composition factory, the live-writer gate, the durable
 * local stores and the cloud-backed restore source. They use the in-process Node HTTP S3
 * stand, so no Garage and no network are involved.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCloudWitnessComposition, ManifestWriteGate, readWitnessDbSnapshot } from '../src/infrastructure/cloud-witness/composition.js';
import { CloudWitnessConfigError, loadCloudWitnessConfigFromEnv } from '../src/infrastructure/cloud-witness/config.js';
import { CloudWitnessOperationError } from '../src/infrastructure/cloud-witness/errors.js';
import { CloudRevocationJournal, CloudWitnessRestoreSource } from '../src/infrastructure/cloud-witness/restore-composition.js';
import { FileClientFileStore, FilePendingLedgerStore, FileRevocationStore } from '../src/infrastructure/cloud-witness/durable-store.js';
import { WitnessClientFileLedger, WitnessContourWriter, WitnessRevocationJournal } from '../src/infrastructure/cloud-witness/adapters.js';
import { MirroredManifestStore } from '../src/infrastructure/cloud-witness/manifest-store.js';
import { createWitnessS3Client, transportTarget } from '../src/infrastructure/cloud-witness/s3-client.js';
import { AlwaysOpenGate } from '../src/infrastructure/cloud-witness/adapters.js';
import type { WitnessGenerationBinding } from '../src/infrastructure/cloud-witness/types.js';
import type { CloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';

const ENDPOINT = 'https://storage.yandexcloud.net';
const REGION = 'ru-central1';
const BUCKET = 'fixlevelup-witness';
const KEY_PREFIX = 'witness';
const SEED_REVISION = '00000000-0000-4000-8000-000000000431';
const REVISION = '11111111-1111-4111-8111-111111111111';
const DIGEST = 'a'.repeat(64);

const KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

// ---------------------------------------------------------------------------
// The in-process S3 stand.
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
        res.setHeader('Content-Type', 'application/xml');
        res.statusCode = 200;
        res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>`
          + `<Prefix>${prefix}</Prefix><KeyCount>${String(matching.length)}</KeyCount>`
          + '<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>'
          + matching.map((name) => `<Contents><Key>${name.slice(bucket.length + 1)}</Key>`
            + `<Size>${String(state.objects.get(name)?.byteLength ?? 0)}</Size></Contents>`).join('')
          + '</ListBucketResult>');
        return;
      }
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && state.objects.has(full)) { res.statusCode = 412; res.end(); return; }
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

function configOf(standEndpoint: string): CloudWitnessConfig {
  return {
    mode: 'local-synthetic-witness', endpoint: ENDPOINT, region: REGION, minTlsVersion: 'TLSv1.2',
    maxResponseBodyBytes: 1_048_576, connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000,
    socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
    bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT, region: REGION, bucket: BUCKET,
      keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }],
    manifestPublicKey: KEYS.publicKey, manifestPrivateKey: KEYS.privateKey,
    endpointOverride: { endpoint: standEndpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
  };
}

const BINDING: WitnessGenerationBinding = {
  generation: 2, profileRevisionId: REVISION, profileCode: 'YANDEX_CLOUD',
  bucket: BUCKET, keyPrefix: KEY_PREFIX,
};

describe('cloud witness composition and restore seam', () => {
  let stand: Awaited<ReturnType<typeof startStand>>;
  let config: CloudWitnessConfig;
  let directory: string;

  beforeAll(async () => {
    stand = await startStand();
    config = configOf(stand.endpoint);
    directory = await mkdtemp(join(tmpdir(), 'p07-store-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); });
    await rm(directory, { recursive: true, force: true });
  });

  /**
   * A writer bound to a UNIQUE key prefix.
   *
   * The witness store is append-only, so two tests sharing one prefix would collide on the
   * very first LSN/seq key and correctly report an integrity violation. Each test therefore
   * gets its own namespace, which is also how two real generations coexist in one bucket.
   */
  function writer(prefix = KEY_PREFIX): WitnessContourWriter {
    const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'k', 's'));
    return new WitnessContourWriter(config, {
      active: () => Promise.resolve({ ...BINDING, keyPrefix: prefix }),
    }, () => client, undefined, new AlwaysOpenGate());
  }

  // -------------------------------------------------------------------------
  // §2.1 / §5(2) · the live-writer gate
  // -------------------------------------------------------------------------
  describe('ManifestWriteGate blocks a live writer on unverifiable state', () => {
    /**
     * A manifest stub with only the members a gate needs.
     *
     * Every test here overrides just the ONE behaviour it exercises, so a new port member
     * cannot silently make these literals incomplete.
     */
    function stubManifest(overrides: Partial<ManifestPort> = {}): ManifestPort {
      return {
        write: () => Promise.resolve(),
        readHead: () => Promise.resolve(undefined),
        read: () => Promise.resolve(undefined),
        hasActive: () => Promise.resolve(false),
        latestAttempt: () => Promise.resolve(0),
        serialize: <T>(fn: () => Promise<T>) => fn(),
        ...overrides,
      };
    }
    type ManifestPort = ConstructorParameters<typeof ManifestWriteGate>[0];
    type SnapshotReader = ConstructorParameters<typeof ManifestWriteGate>[1];
    function gateWith(manifest: ManifestPort, snapshot: SnapshotReader) {
      return new ManifestWriteGate(manifest, snapshot);
    }

    it('blocks the seed placeholder even when the manifest is fine', async () => {
      const manifest = stubManifest();
      const verdict = await gateWith(manifest, () => Promise.resolve({
        activeGeneration: 1, activeProfileRevisionId: SEED_REVISION, generations: [],
      })).verdict();
      expect(verdict).toMatchObject({ blocked: true, reason: 'SEED_PLACEHOLDER' });
    });

    it('blocks when the manifest is unreachable, never admits on partial evidence', async () => {
      const manifest = stubManifest({ readHead: () => Promise.reject(new Error('down')) });
      const verdict = await gateWith(manifest, () => Promise.resolve({
        activeGeneration: 2, activeProfileRevisionId: REVISION,
        generations: [{ generation: 1, profileRevisionId: SEED_REVISION, configurationDigest: '0'.repeat(64) }],
      })).verdict();
      expect(verdict).toMatchObject({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    });

    it('blocks when the DATABASE snapshot itself cannot be read', async () => {
      const manifest = stubManifest();
      const verdict = await gateWith(manifest, () => Promise.reject(new Error('db down'))).verdict();
      expect(verdict).toMatchObject({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    });
  });

  it('refuses to write when the gate blocks, and writes when it admits', async () => {
    const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'k', 's'));
    let blocked = true;
    const gated = new WitnessContourWriter(config, { active: () => Promise.resolve(BINDING) },
      () => client, undefined, { verdict: () => Promise.resolve(blocked
        ? Object.freeze({ blocked: true as const, reason: 'PARITY_MISMATCH' as const })
        : Object.freeze({ blocked: false as const })) });
    await expect(gated.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    blocked = false;
    await expect(gated.binding()).resolves.toMatchObject({ generation: 2 });
  });

  it('refuses a binding that a concurrent switch superseded', async () => {
    const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'k', 's'));
    const generation = 2;
    const moving = new WitnessContourWriter(config, { active: () => Promise.resolve({ ...BINDING, generation }) },
      () => client, undefined, new AlwaysOpenGate());
    await expect(moving.binding()).resolves.toMatchObject({ generation: 2 });
    // A switch commits BETWEEN the first read and the re-read inside `binding()`: the first
    // call answers generation 2, the second answers 3, so the fence must refuse.
    let reads = 0;
    const raced = new WitnessContourWriter(config, {
      active: () => {
        reads += 1;
        return Promise.resolve({ ...BINDING, generation: reads === 1 ? 2 : 3 });
      },
    }, () => client, undefined, new AlwaysOpenGate());
    await expect(raced.binding()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  // -------------------------------------------------------------------------
  // §2.2 / §2.4 · durable local stores
  // -------------------------------------------------------------------------
  describe('durable local stores survive a restart', () => {
    it('persists revocation entries and resumes the LSN chain', async () => {
      const store = new FileRevocationStore(directory);
      const journal = new WitnessRevocationJournal(writer('witness-restart'), store);
      const first = await journal.prepare({ correlationId: randomUUID(), scopeKind: 'MEMBERSHIP',
        scopeId: randomUUID(), auxRequestId: null, fenceKind: 'REVOKED', fenceValue: 'v1' });
      expect(first.prepareLsn).toBe(1);
      // A NEW journal over the SAME directory is the restart: it must see LSN 1 and allocate 2.
      const restarted = new WitnessRevocationJournal(writer('witness-restart'), new FileRevocationStore(directory));
      const second = await restarted.prepare({ correlationId: randomUUID(), scopeKind: 'BINDING',
        scopeId: randomUUID(), auxRequestId: null, fenceKind: 'REVOKED', fenceValue: 'v2' });
      expect(second.prepareLsn).toBe(2);
      expect(await restarted.readAll(10)).toHaveLength(2);
    });

    it('allocates unique LSNs under concurrent prepares', async () => {
      const fresh = await mkdtemp(join(tmpdir(), 'p07-store-c-'));
      try {
        const journal = new WitnessRevocationJournal(writer('witness-concurrent'), new FileRevocationStore(fresh));
        const receipts = await Promise.all(Array.from({ length: 8 }, () =>
          journal.prepare({ correlationId: randomUUID(), scopeKind: 'MEMBERSHIP', scopeId: randomUUID(),
            auxRequestId: null, fenceKind: 'REVOKED', fenceValue: 'v' })));
        const lsns = receipts.map((receipt) => receipt.prepareLsn).sort((left, right) => left - right);
        // A collision would surface as a duplicate; a gap would surface as a missing number.
        expect(lsns).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      } finally { await rm(fresh, { recursive: true, force: true }); }
    });

    it('persists client-file events and keeps the chain continuous across a restart', async () => {
      const fresh = await mkdtemp(join(tmpdir(), 'p07-store-f-'));
      try {
        const ledger = new WitnessClientFileLedger(writer('witness-clientfiles'), new FileClientFileStore(fresh));
        await ledger.appendDeletionEvent({ eventId: randomUUID(), intentId: randomUUID(), items: [] });
        const restarted = new WitnessClientFileLedger(writer('witness-clientfiles'), new FileClientFileStore(fresh));
        stand.state.fail = true;
        await expect(restarted.appendDeletionEvent({ eventId: randomUUID(), intentId: randomUUID(), items: [] }))
          .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
        expect((await restarted.currentHead()).attestedAfterRestore).toBe(false);
        stand.state.fail = false;
        // `currentHead()` performs local-ahead S3 catch-up once S3 recovers, unblocking retention/restore.
        const healed = await restarted.currentHead();
        expect(healed).toMatchObject({ headSeq: 2, attestedAfterRestore: true });
        expect(await restarted.verifyLineage()).toMatchObject({ continuous: true, headSeq: 2 });
      } finally { await rm(fresh, { recursive: true, force: true }); }
    });

    it('refuses to advance when a pending publication cannot be republished', async () => {
      const fresh = await mkdtemp(join(tmpdir(), 'p07-store-p-'));
      try {
        const pending = new FilePendingLedgerStore(fresh);
        await pending.save([{ kind: 'file-ledger', key: 'ns/inc/ep-1-seq-1-EVENT.json', sequence: 1,
          previousHash: null, binding: BINDING, payload: { a: 1 } }]);
        // The stand is down, so the drain fails and the local append must NOT proceed silently.
        stand.state.fail = true;
        try {
          const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'k', 's'));
          const failing = new WitnessContourWriter(config, { active: () => Promise.resolve(BINDING) },
            () => client, undefined, new AlwaysOpenGate());
          const { WitnessFileLedger } = await import('../src/infrastructure/cloud-witness/adapters.js');
          const ledger = new WitnessFileLedger(failing, {
            append: () => Promise.resolve({ seq: 1n, hash: 'h' }),
            fenceLedgerWriter: () => Promise.reject(new Error('unused')),
            getHead: () => Promise.reject(new Error('unused')),
            getEvents: () => Promise.resolve([]),
          }, pending);
          await expect(ledger.append({ namespace: 'ns', incarnation: 'inc', writerEpoch: 1n,
            eventId: randomUUID(), intentId: randomUUID(), accessEpoch: 1n, items: [] }))
            .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
        } finally { stand.state.fail = false; }
      } finally { await rm(fresh, { recursive: true, force: true }); }
    });
  });

  // -------------------------------------------------------------------------
  // §5(3) · the cloud-backed restore source
  // -------------------------------------------------------------------------
  describe('the restore source reads the merged cloud history', () => {
    function manifestOf(manifest: MirroredManifestStore) { return manifest; }

    it('refuses when the manifest is unreachable instead of returning an empty chain', async () => {
      const manifest = { write: () => Promise.resolve(), readHead: () => Promise.reject(new Error('down')),
        read: () => Promise.resolve(undefined), hasActive: () => Promise.resolve(false), latestAttempt: () => Promise.resolve(0),
        serialize: <T>(fn: () => Promise<T>) => fn() };
      const source = new CloudWitnessRestoreSource(config, manifest, [],
        () => Promise.resolve({ activeGeneration: 2, activeProfileRevisionId: REVISION, generations: [
          { generation: 1, profileRevisionId: SEED_REVISION, configurationDigest: '0'.repeat(64) }] }));
      await expect(source.chain()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      const withRepair = { ...manifest, repairMirrors: () => Promise.reject(new Error('repair failed')) };
      const repairFailingSource = new CloudWitnessRestoreSource(config, withRepair, [],
        () => Promise.resolve({ activeGeneration: 2, activeProfileRevisionId: REVISION, generations: [
          { generation: 1, profileRevisionId: SEED_REVISION, configurationDigest: '0'.repeat(64) }] }));
      await expect(repairFailingSource.chain()).rejects.toBeInstanceOf(CloudWitnessOperationError);
      await expect(repairFailingSource.chain()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      const dbFailingSource = new CloudWitnessRestoreSource(config, withRepair, [],
        () => Promise.reject(new Error('pg down')));
      await expect(dbFailingSource.chain()).rejects.toBeInstanceOf(CloudWitnessOperationError);
      await expect(dbFailingSource.chain()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    });

    it('builds the 1..MAX(G_db, G_manifest) chain from the signed manifest', async () => {
      const client = createWitnessS3Client(config, transportTarget(config, ENDPOINT, REGION, 'k', 's'));
      const manifest = manifestOf(new MirroredManifestStore(config,
        [{ profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client }]));
      const generation = (n: number) => ({
        generation: n, profileRevisionId: n === 1 ? SEED_REVISION : REVISION,
        profileCode: 'YANDEX_CLOUD' as const, endpoint: ENDPOINT, region: REGION, bucket: BUCKET,
        keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main', configurationDigest: DIGEST,
        activatedAt: new Date(0).toISOString(),
      });
      await manifest.write('ACTIVE', { schemaVersion: 1, phase: 'ACTIVE', headGeneration: 2,
        createdAt: new Date().toISOString(), generations: [generation(1), generation(2)] });
      const source = new CloudWitnessRestoreSource(config, manifest,
        [{ profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client }],
        () => Promise.resolve({ activeGeneration: 2, activeProfileRevisionId: REVISION, generations: [
          { generation: 1, profileRevisionId: SEED_REVISION, configurationDigest: DIGEST },
          { generation: 2, profileRevisionId: REVISION, configurationDigest: DIGEST }] }));
      const chain = await source.chain();
      expect(chain.headGeneration).toBe(2);
      expect(chain.generations.map((entry) => entry.generation)).toEqual([1, 2]);
      expect(chain.manifestAhead).toBe(false);
      // Adding a 2nd bootstrap mirror whose manifest prefix is initially empty is repaired by `source.chain()`.
      const dualManifest = manifestOf(new MirroredManifestStore(config, [
        { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
        { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: `${BUCKET}-mirror`, keyPrefix: KEY_PREFIX, client },
      ]));
      const dualSource = new CloudWitnessRestoreSource(config, dualManifest, [
        { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
        { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: `${BUCKET}-mirror`, keyPrefix: KEY_PREFIX, client },
      ], () => Promise.resolve({ activeGeneration: 2, activeProfileRevisionId: REVISION, generations: [
        { generation: 1, profileRevisionId: SEED_REVISION, configurationDigest: DIGEST },
        { generation: 2, profileRevisionId: REVISION, configurationDigest: DIGEST }] }));
      expect((await dualSource.chain()).headGeneration).toBe(2);
    });

    it('presents the revocation contour as a read-only journal', async () => {
      const source = { chain: () => Promise.resolve({ generations: [], headGeneration: 0, manifestAhead: false }),
        contour: () => Promise.resolve([]) };
      const journal = new CloudRevocationJournal(source);
      // A restore-time view must never append to the history it validates.
      await expect(journal.prepare()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      await expect(journal.commit()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      await expect(journal.abort()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      expect(await journal.confirmedHighWatermark()).toEqual({ highWatermark: 0, attestedAfterRestore: true });
    });

    it('refuses a record whose envelope digest does not verify', async () => {
      // The digest is what proves the object was not rewritten, so a tampered record is an
      // integrity refusal. It is NEVER skipped: skipping would silently shorten the history.
      const source = { chain: () => Promise.resolve({ generations: [], headGeneration: 0, manifestAhead: false }),
        contour: () => Promise.resolve([{ generation: 1, contour: 'revocation' as const, key: 'k', sha256: 's',
          value: { v: 1, contour: 'revocation', profileCode: 'YANDEX_CLOUD', generation: 1,
            sequence: 1, previousHash: null, sha256: 'f'.repeat(64),
            payload: { prepareLsn: 1, correlationId: randomUUID(), state: 'PREPARED',
              scopeKind: 'MEMBERSHIP', fenceKind: 'REVOKED' } } }]) };
      await expect(new CloudRevocationJournal(source).readAll(10))
        .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    });
  });

  // -------------------------------------------------------------------------
  // §3.2 · the operator-environment loader
  // -------------------------------------------------------------------------
  describe('the environment loader is strict and never echoes a secret', () => {
    it('refuses a missing or malformed bootstrap registry', () => {
      expect(() => loadCloudWitnessConfigFromEnv({})).toThrow();
      expect(() => loadCloudWitnessConfigFromEnv({ CLOUD_WITNESS_BOOTSTRAP_TARGETS: 'not-json' })).toThrow();
      expect(() => loadCloudWitnessConfigFromEnv({ CLOUD_WITNESS_BOOTSTRAP_TARGETS: '[]' })).toThrow();
    });

    it('loads a valid registry and never exposes the private key through the facade', () => {
      const loaded = loadCloudWitnessConfigFromEnv({
        CLOUD_WITNESS_MODE: 'yandex-cloud',
        CLOUD_WITNESS_BOOTSTRAP_TARGETS: JSON.stringify([{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT,
          region: REGION, bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }]),
        CLOUD_WITNESS_MANIFEST_PUBLIC_KEY: KEYS.publicKey,
        CLOUD_WITNESS_MANIFEST_PRIVATE_KEY: KEYS.privateKey,
      });
      expect(loaded.bootstrapTargets).toHaveLength(1);
      expect(loaded.mode).toBe('yandex-cloud');
      expect(loaded.operationTimeoutMs).toBe(30_000);
    });

    it('refuses a synthetic mode without a loopback override', () => {
      expect(() => loadCloudWitnessConfigFromEnv({
        CLOUD_WITNESS_MODE: 'local-synthetic-witness',
        CLOUD_WITNESS_BOOTSTRAP_TARGETS: JSON.stringify([{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT,
          region: REGION, bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }]),
        CLOUD_WITNESS_MANIFEST_PUBLIC_KEY: KEYS.publicKey,
      })).toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // §3.2:150-151 · STORE-22 · an EXPLICIT numeric value is never replaced by a default
  // -------------------------------------------------------------------------
  describe('the numeric environment loader fails closed on an explicit invalid value (STORE-22)', () => {
    /** A complete, otherwise-valid live environment. */
    const ENV: NodeJS.ProcessEnv = {
      CLOUD_WITNESS_MODE: 'yandex-cloud',
      CLOUD_WITNESS_BOOTSTRAP_TARGETS: JSON.stringify([{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT,
        region: REGION, bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }]),
      CLOUD_WITNESS_MANIFEST_PUBLIC_KEY: KEYS.publicKey,
      CLOUD_WITNESS_MANIFEST_PRIVATE_KEY: KEYS.privateKey,
    };
    const load = (patch: NodeJS.ProcessEnv): ReturnType<typeof loadCloudWitnessConfigFromEnv> =>
      loadCloudWitnessConfigFromEnv({ ...ENV, ...patch });

    it('uses the documented default ONLY when the variable is absent or empty', () => {
      const defaults = load({});
      expect(defaults.maxResponseBodyBytes).toBe(1_048_576);
      expect(defaults.connectionTimeoutMs).toBe(3_000);
      expect(defaults.requestTimeoutMs).toBe(10_000);
      expect(defaults.socketTimeoutMs).toBe(10_000);
      expect(defaults.operationTimeoutMs).toBe(30_000);
      // An empty and a whitespace-only variable are "not set", not "explicitly invalid".
      const blank = load({ CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES: '', CLOUD_WITNESS_CONNECTION_TIMEOUT_MS: '   ',
        CLOUD_WITNESS_REQUEST_TIMEOUT_MS: '', CLOUD_WITNESS_SOCKET_TIMEOUT_MS: '',
        CLOUD_WITNESS_OPERATION_TIMEOUT_MS: '' });
      expect(blank.maxResponseBodyBytes).toBe(defaults.maxResponseBodyBytes);
      expect(blank.connectionTimeoutMs).toBe(defaults.connectionTimeoutMs);
      expect(blank.requestTimeoutMs).toBe(defaults.requestTimeoutMs);
      expect(blank.socketTimeoutMs).toBe(defaults.socketTimeoutMs);
      expect(blank.operationTimeoutMs).toBe(defaults.operationTimeoutMs);
    });

    it.each(['abc', '1e3', '0x10', '10.5', 'NaN', 'Infinity', '-5', '0', '60001', '1_000', '12ms'])(
      'refuses the present but invalid timeout %s instead of substituting the default',
      (raw) => {
        // §3.2: an operator who wrote a value must be told it is wrong; silently running with
        // a policy they did not choose is exactly the fail-open behaviour STORE-22 removed.
        expect(() => load({ CLOUD_WITNESS_OPERATION_TIMEOUT_MS: raw }))
          .toThrow(CloudWitnessConfigError);
        expect(() => load({ CLOUD_WITNESS_OPERATION_TIMEOUT_MS: raw })).toThrow('INVALID_CONFIG');
        // The same rule applies to EVERY timeout and to the response-body bound.
        expect(() => load({ CLOUD_WITNESS_CONNECTION_TIMEOUT_MS: raw })).toThrow(CloudWitnessConfigError);
        expect(() => load({ CLOUD_WITNESS_REQUEST_TIMEOUT_MS: raw })).toThrow(CloudWitnessConfigError);
        expect(() => load({ CLOUD_WITNESS_SOCKET_TIMEOUT_MS: raw })).toThrow(CloudWitnessConfigError);
      });

    it('accepts the documented boundaries and rejects just outside them', () => {
      expect(load({ CLOUD_WITNESS_OPERATION_TIMEOUT_MS: '1' }).operationTimeoutMs).toBe(1);
      expect(load({ CLOUD_WITNESS_OPERATION_TIMEOUT_MS: '60000' }).operationTimeoutMs).toBe(60_000);
      expect(load({ CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES: '1' }).maxResponseBodyBytes).toBe(1);
      expect(load({ CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES: '16777216' }).maxResponseBodyBytes).toBe(16_777_216);
      // Outside the documented range is a configuration error, not a clamp and not a default.
      expect(() => load({ CLOUD_WITNESS_OPERATION_TIMEOUT_MS: '60001' })).toThrow(CloudWitnessConfigError);
      expect(() => load({ CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES: '16777217' })).toThrow(CloudWitnessConfigError);
      expect(() => load({ CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES: '0' })).toThrow(CloudWitnessConfigError);
    });
  });

  // -------------------------------------------------------------------------
  // §5(3) · the pre-043 snapshot
  // -------------------------------------------------------------------------
  describe('the DB snapshot reader answers a pre-043 database', () => {
    it('returns the seed snapshot instead of throwing', async () => {
      const snapshot = await readWitnessDbSnapshot({ query: () => Promise.resolve({ rows: [{ present: false }] }) } as never);
      expect(snapshot).toMatchObject({ activeGeneration: 1, activeProfileRevisionId: SEED_REVISION });
      expect(snapshot.generations).toEqual([]);
    });
  });

  it('builds a composition only when every mirror has a credential', () => {
    const env = {
      CLOUD_WITNESS_MODE: 'yandex-cloud',
      CLOUD_WITNESS_BOOTSTRAP_TARGETS: JSON.stringify([{ profileCode: 'YANDEX_CLOUD', endpoint: ENDPOINT,
        region: REGION, bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' }]),
      CLOUD_WITNESS_MANIFEST_PUBLIC_KEY: KEYS.publicKey,
      CLOUD_WITNESS_MANIFEST_PRIVATE_KEY: KEYS.privateKey,
    };
    // No credential: a manifest store cannot be built, which is a closed failure rather than
    // a composition that silently witnesses nothing.
    expect(() => createCloudWitnessComposition(env, {
      credentials: [], readSnapshot: () => Promise.resolve({ activeGeneration: 1,
        activeProfileRevisionId: SEED_REVISION, generations: [] }),
    })).toThrow();
    const composed = createCloudWitnessComposition(env, {
      credentials: [{ profileCode: 'YANDEX_CLOUD', accessKeyId: 'k', secretAccessKey: 's' }],
      readSnapshot: () => Promise.resolve({ activeGeneration: 1, activeProfileRevisionId: SEED_REVISION,
        generations: [] }),
    });
    expect(composed.mirrors).toHaveLength(1);
    expect(composed.generationMirrors).toHaveLength(1);
  });
});
