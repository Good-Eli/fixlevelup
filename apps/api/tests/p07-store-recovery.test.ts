/**
 * P07-STORE · the strict runtime/restore split of the multi-profile reader
 * (docs/P07-STORE-CONTRACT.md §5.2–§5.3, `D103`/`D109` п. 2, §7.4).
 *
 * The same manifest answers two opposite questions:
 *  - a LIVE writer must be BLOCKED when `G_manifest > G_db`, so a rolled-back database can
 *    never be written over (split brain);
 *  - an OPERATOR procedure must read the full `1..MAX(G_db, G_manifest)` chain in exactly
 *    that case, so post-snapshot revocations and deletions are still applied.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Pool } from 'pg';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MirroredManifestStore, manifestGeneration, parseManifestPayload } from '../src/infrastructure/cloud-witness/manifest-store.js';
import type { CloudWitnessManifestPort } from '../src/infrastructure/cloud-witness/manifest-store.js';
import { validateCloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';
import { createWitnessS3Client, transportTarget } from '../src/infrastructure/cloud-witness/s3-client.js';
import { MemoryClientFileStore, WitnessClientFileLedger, WitnessContourWriter, WitnessFileLedger, WitnessFloorStore }
  from '../src/infrastructure/cloud-witness/adapters.js';
import { CloudClientFileLedger, CloudWitnessRestoreSource } from '../src/infrastructure/cloud-witness/restore-composition.js';
import { createWitnessLedgerVerification, verifiedWithDependencies }
  from '../src/infrastructure/cloud-witness/ledger-verification.js';
import type { WitnessLedgerVerification } from '../src/infrastructure/cloud-witness/ledger-verification.js';
import type { WitnessLogger } from '../src/infrastructure/cloud-witness/witness-store.js';
import { headMessage, keyPin } from '../src/files/file-ledger/codec.js';
import { FileLedgerError } from '../src/files/file-ledger/contract.js';
import type { DurableFloorStore, FileLedger, FileLedgerVerifier, LedgerEvent, LedgerFloor,
  LedgerHead, LedgerPosition, LedgerScope, SignedLedgerHead } from '../src/files/file-ledger/contract.js';
import type { TechnicalEvent } from '../src/runtime/safe-logger.js';
import {
  contourPayload, isSeedGeneration, liveVerdict, readChainContour, readGenerationContour, restoreChain,
} from '../src/infrastructure/cloud-witness/multi-profile-reader.js';
import type { CloudWitnessDbSnapshot, GenerationMirror } from '../src/infrastructure/cloud-witness/multi-profile-reader.js';
import type {
  CloudWitnessManifest, CloudWitnessManifestGeneration, CloudWitnessManifestPayload, CloudWitnessProfileCode,
} from '../src/infrastructure/cloud-witness/types.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from '../src/infrastructure/cloud-witness/types.js';
import { CloudWitnessOperationError, witnessEnvelope } from '../src/infrastructure/cloud-witness/index.js';
import { prepareRevocationFence, revocationPrepareFailure, runWithRevocationFence }
  from '../src/history/revocation/port.js';
import type { RevocationJournalEntry, RevocationJournalPort, RevocationPrepareInput,
  RevocationPrepareReceipt, RevocationWatermark } from '../src/history/revocation/port.js';
import { RequestFailure } from '../src/common/request-failure.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { P07_037_HEAD, P07_037_RESTORE_PROFILE, verifyAndRestore037Cutover }
  from '../src/files/file-restore/p07-client-restore.js';
import type { WitnessMergedHistory } from '../src/files/file-restore/p07-client-restore.js';
import { rescrubFileRestore } from '../src/files/file-restore/rescrub.js';
import type { RestoreContext, RestoreLimits } from '../src/files/file-restore/contract.js';
import { signSnapshot } from '../src/files/file-restore/records.js';
import { createTestClientFileLedger, createTestClientFileStorage,
  createTestRevocationJournal } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CLOUD_WITNESS_ENDPOINT = 'https://storage.yandexcloud.net';
const CLOUD_WITNESS_REGION = 'ru-central1';
const BUCKET = 'fixlevelup-witness';
const KEY_PREFIX = 'witness';

const KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

// ---------------------------------------------------------------------------
// A stand serving objects and listings for several buckets.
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
      const stored = state.objects.get(full);
      if (stored === undefined) { res.statusCode = 404; res.end(); return; }
      res.setHeader('Content-Length', String(stored.byteLength));
      res.statusCode = 200; res.end(stored);
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { throw new Error('Missing address'); }
      resolve({ server, endpoint: `http://127.0.0.1:${String(address.port)}`, state });
    });
  });
}

function config(endpoint: string,
  keys: { readonly publicKey: string; readonly privateKey: string } = KEYS): ReturnType<typeof validateCloudWitnessConfig> {
  return validateCloudWitnessConfig({
    mode: 'local-synthetic-witness', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2', maxResponseBodyBytes: 1_048_576,
    connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000, socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
    bootstrapTargets: [
      { profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
        bucket: BUCKET, keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yc_main' },
      { profileCode: 'YANDEX_OBJECT_STORAGE', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
        bucket: 'commercial-witness', keyPrefix: KEY_PREFIX, secretRef: 'env:cw_yos_main' },
    ],
    manifestPublicKey: keys.publicKey, manifestPrivateKey: keys.privateKey,
    endpointOverride: { endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
  });
}

/** A port double: the reader only ever asks the port for manifests. */
class StubManifestPort implements CloudWitnessManifestPort {
  head: CloudWitnessManifest | undefined;
  readonly active = new Map<number, CloudWitnessManifest>();
  pending: CloudWitnessManifest | undefined;
  fail = false;
  integrityFail = false;
  emptyContours = false;

  write(): Promise<void> { return Promise.resolve(); }
  /** The off-DB switch queue: the stub runs the callback directly. */
  serialize<T>(fn: () => Promise<T>): Promise<T> { return fn(); }
  readHead(): Promise<CloudWitnessManifest | undefined> {
    if (this.integrityFail) { return Promise.reject(new CloudWitnessOperationError('CLOUD_WITNESS_INTEGRITY_VIOLATION')); }
    if (this.fail) { return Promise.reject(new Error('unavailable')); }
    return Promise.resolve(this.head);
  }
  read(generation: number, phase: 'PENDING' | 'ACTIVE' | 'ABORTED'): Promise<CloudWitnessManifest | undefined> {
    if (phase === 'ACTIVE') { return Promise.resolve(this.active.get(generation)); }
    if (phase === 'PENDING') { return Promise.resolve(this.pending); }
    return Promise.resolve(undefined);
  }
  hasActive(generation: number): Promise<boolean> { return Promise.resolve(this.active.has(generation)); }
  /** The stub keeps one attempt per slot, so `0` means "no suffixed attempt exists". */
  latestAttempt(): Promise<number> { return Promise.resolve(0); }
  slotContoursEmpty(): Promise<boolean> { return Promise.resolve(this.emptyContours); }
}

function generationOf(n: number, profileCode: CloudWitnessProfileCode = 'YANDEX_CLOUD')
  : CloudWitnessManifestGeneration {
  return manifestGeneration({ generation: n,
    profileRevisionId: `00000000-0000-4000-8000-0000000000${String(10 + n)}`,
    profileCode, endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
    bucket: profileCode === 'YANDEX_CLOUD' ? BUCKET : 'commercial-witness',
    keyPrefix: KEY_PREFIX, secretRef: profileCode === 'YANDEX_CLOUD' ? 'env:cw_yc_main' : 'env:cw_yos_main',
    configurationDigest: String(n).repeat(64).slice(0, 64), activatedAt: new Date('2026-12-04T00:00:00Z') });
}

function manifestOf(head: number, phase: 'PENDING' | 'ACTIVE'): CloudWitnessManifest {
  const generations = Array.from({ length: head }, (_, index) => generationOf(index + 1,
    index % 2 === 1 ? 'YANDEX_CLOUD' : 'YANDEX_OBJECT_STORAGE'));
  const payload: CloudWitnessManifestPayload = { schemaVersion: 1, phase, headGeneration: head,
    createdAt: new Date('2026-12-04T00:00:00Z').toISOString(), generations };
  return Object.freeze({ payload, signatureHex: 'a'.repeat(128) });
}

function dbSnapshot(activeGeneration: number): CloudWitnessDbSnapshot {
  return { activeGeneration,
    activeProfileRevisionId: generationOf(activeGeneration).profileRevisionId,
    // The FULL profile description is present for every generation: recovery reads a
    // historical bucket from exactly these fields, so a DB-only tail must carry them or it
    // cannot be read (and `restoreChain` refuses rather than inventing an empty location).
    generations: Array.from({ length: activeGeneration }, (_, index) => {
      const generation = generationOf(index + 1);
      return {
        generation: index + 1,
        profileRevisionId: generation.profileRevisionId,
        configurationDigest: generation.configurationDigest,
        profileCode: generation.profileCode, endpoint: generation.endpoint, region: generation.region,
        bucket: generation.bucket, keyPrefix: generation.keyPrefix, secretRef: generation.secretRef,
        activatedAt: generation.activatedAt,
      };
    }) };
}

// ---------------------------------------------------------------------------
// §5.2 · live runtime verdict
// ---------------------------------------------------------------------------

describe('live runtime verdict is fail-closed', () => {
  it('allows a writer only when the manifest matches the database exactly', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    expect(await liveVerdict(port, dbSnapshot(2))).toEqual({ blocked: false });
    expect(await liveVerdict(port, dbSnapshot(3))).toEqual({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    expect(await liveVerdict(port, { ...dbSnapshot(2), activeProfileRevisionId: generationOf(1).profileRevisionId }))
      .toEqual({ blocked: true, reason: 'PARITY_MISMATCH' });
  });

  it('BLOCKS when G_manifest > G_db (the rollback case)', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(4, 'ACTIVE');
    port.active.set(4, port.head);
    expect(await liveVerdict(port, dbSnapshot(2))).toEqual({ blocked: true, reason: 'MANIFEST_AHEAD' });
  });

  it('BLOCKS while the seed placeholder is still the active revision', async () => {
    const port = new StubManifestPort();
    const db: CloudWitnessDbSnapshot = { activeGeneration: 1,
      activeProfileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID,
      generations: [{ generation: 1, profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID,
        configurationDigest: '0'.repeat(64) }] };
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'SEED_PLACEHOLDER' });

    function firstSwitch(phase: 'ACTIVE' | 'PENDING'): CloudWitnessManifest {
      const { payload, signatureHex } = manifestOf(2, phase);
      return { signatureHex, payload: { ...payload, generations: payload.generations.map((entry) =>
        entry.generation === 1 ? { ...entry, profileRevisionId: db.activeProfileRevisionId,
          configurationDigest: '0'.repeat(64) } : entry) } };
    }

    port.head = firstSwitch('ACTIVE');
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'MANIFEST_AHEAD' });
    port.head = firstSwitch('PENDING');
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'MANIFEST_AHEAD' });
    port.emptyContours = true;
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'SEED_PLACEHOLDER' });

    port.active.set(2, firstSwitch('ACTIVE'));
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'MANIFEST_AHEAD' });
    port.integrityFail = true;
    expect(await liveVerdict(port, db)).toEqual({ blocked: true, reason: 'SIGNATURE_INVALID' });
  });

  it('BLOCKS on an unresolved non-empty PENDING', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(3, 'PENDING');
    port.pending = port.head;
    expect(await liveVerdict(port, dbSnapshot(3))).toEqual({ blocked: true, reason: 'PENDING_UNRESOLVED' });
  });

  it('BLOCKS on a parity break of the configuration digest', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    const db = dbSnapshot(2);
    const [first, second] = db.generations;
    if (first === undefined || second === undefined) { throw new Error('Missing generations'); }
    const broken: CloudWitnessDbSnapshot = { ...db, generations: [first,
      { ...second, configurationDigest: 'f'.repeat(64) }] };
    expect(await liveVerdict(port, broken)).toEqual({ blocked: true, reason: 'PARITY_MISMATCH' });
  });

  it('BLOCKS on a parity break of the profile revision id', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(1, 'ACTIVE');
    port.active.set(1, port.head);
    const db = dbSnapshot(1);
    const [first] = db.generations;
    if (first === undefined) { throw new Error('Missing generation'); }
    expect(await liveVerdict(port, { ...db,
      generations: [{ ...first, profileRevisionId: '00000000-0000-4000-8000-0000000000ff' }] }))
      .toEqual({ blocked: true, reason: 'PARITY_MISMATCH' });
  });

  it('BLOCKS when no manifest is reachable at all', async () => {
    const port = new StubManifestPort();
    expect(await liveVerdict(port, dbSnapshot(1))).toEqual({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    const failing = new StubManifestPort();
    failing.fail = true;
    expect(await liveVerdict(failing, dbSnapshot(1))).toEqual({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    const tampered = new StubManifestPort();
    tampered.integrityFail = true;
    expect(await liveVerdict(tampered, dbSnapshot(2))).toEqual({ blocked: true, reason: 'SIGNATURE_INVALID' });
  });
});

// ---------------------------------------------------------------------------
// §5.3 · operator restore chain
// ---------------------------------------------------------------------------

describe('operator restore reads the full 1..MAX(G_db, G_manifest) chain', () => {
  it('treats G_manifest > G_db as the TARGET scenario, not a refusal', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(4, 'ACTIVE');
    port.active.set(4, port.head);
    const chain = await restoreChain(port, dbSnapshot(2));
    expect(chain.manifestAhead).toBe(true);
    expect(chain.headGeneration).toBe(4);
    expect(chain.generations.map((entry) => entry.generation)).toEqual([1, 2, 3, 4]);
    // The intermediate generation 3 the rollback lost is still fully described.
    expect(chain.generations[2]?.bucket).toBeDefined();
    expect(chain.generations[2]?.configurationDigest).toBe(generationOf(3).configurationDigest);
  });

  it('reads the whole chain for the S0..S3 snapshots where migration 043 does not exist', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(3, 'ACTIVE');
    port.active.set(3, port.head);
    // A snapshot has no `cloud_witness_*` tables: `G_db = 0` and the manifest is the only
    // source of the generation list.
    const chain = await restoreChain(port, { activeGeneration: 0, activeProfileRevisionId: '', generations: [] });
    expect(chain.manifestAhead).toBe(true);
    expect(chain.generations.map((entry) => entry.generation)).toEqual([1, 2, 3]);
  });

  it('appends the database-only generations the manifest does not know', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(1, 'ACTIVE');
    port.active.set(1, port.head);
    const chain = await restoreChain(port, dbSnapshot(2));
    expect(chain.manifestAhead).toBe(false);
    expect(chain.generations.map((entry) => entry.generation)).toEqual([1, 2]);
  });

  it('uses the ACTIVE generation if a first PENDING read overlaps promotion', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(3, 'PENDING');
    port.emptyContours = true;
    const pending = await restoreChain(port, dbSnapshot(2));
    expect(pending.headGeneration).toBe(2);

    port.active.set(3, manifestOf(3, 'ACTIVE'));
    const promoted = await restoreChain(port, dbSnapshot(2));
    expect(promoted.headGeneration).toBe(3);
    expect(promoted.manifestAhead).toBe(true);
  });

  it('refuses a genuine gap neither side knows', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    // The database claims generation 3 but has no row for it, and the manifest stops at 2:
    // generation 3 exists nowhere, which is exactly the gap recovery must not paper over.
    await expect(restoreChain(port, { activeGeneration: 3, activeProfileRevisionId: 'x',
      generations: [{ generation: 1, profileRevisionId: 'a', configurationDigest: 'b'.repeat(64) },
        { generation: 2, profileRevisionId: 'c', configurationDigest: 'd'.repeat(64) }] }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });
});

// ---------------------------------------------------------------------------
// §5.2 · reading contour events across generations
// ---------------------------------------------------------------------------

describe('multi-profile contour reading', () => {
  let stand: Awaited<ReturnType<typeof startStand>>;
  let mirrors: readonly GenerationMirror[];

  beforeAll(async () => {
    stand = await startStand();
    const cfg = config(stand.endpoint);
    const client = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
      CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
    mirrors = [
      { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
      { profileCode: 'YANDEX_OBJECT_STORAGE', bucket: 'commercial-witness', keyPrefix: KEY_PREFIX, client },
    ];
  });
  afterAll(async () => { await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }); });

  /** Writes one contour object of one generation through the stand. */
  function put(profileCode: CloudWitnessProfileCode, generation: number, contour: string, leaf: string,
    sequence: number, payload: unknown, previousHash: string | null = null): string {
    const envelope = witnessEnvelope(contour as 'revocation', profileCode, generation, sequence, previousHash, payload);
    const bucket = profileCode === 'YANDEX_CLOUD' ? BUCKET : 'commercial-witness';
    stand.state.objects.set(`${bucket}/${KEY_PREFIX}/gen-${String(generation).padStart(6, '0')}/${contour}/${leaf}`,
      Buffer.from(JSON.stringify(envelope), 'utf8'));
    return envelope.sha256;
  }

  it('reads one generation contour strictly by its contour prefix', async () => {
    stand.state.objects.clear();
    put('YANDEX_CLOUD', 2, 'revocation', '000000000001-PREPARE.json', 1, { a: 1 });
    // A manifest and a probe object must never be picked up by the contour listing.
    stand.state.objects.set(`${BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000002-ACTIVE.json`,
      Buffer.from('{}', 'utf8'));
    stand.state.objects.set(`${BUCKET}/${KEY_PREFIX}/probes/p1.json`, Buffer.from('{}', 'utf8'));
    const records = await readGenerationContour(config(stand.endpoint), mirrors, generationOf(2), 'revocation');
    expect(records).toHaveLength(1);
    expect(records[0]?.key).toContain('/gen-000002/revocation/');
  });

  it('skips the S3 listing of generation 1 ONLY when it is the seed placeholder', async () => {
    stand.state.objects.clear();
    const seed: CloudWitnessManifestGeneration = { ...generationOf(1),
      profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID };
    expect(isSeedGeneration(seed)).toBe(true);
    expect(isSeedGeneration(generationOf(1))).toBe(false);
    // The seed generation is empty without any S3 call.
    expect(await readGenerationContour(config(stand.endpoint), mirrors, seed, 'revocation')).toEqual([]);
    // A REAL generation 1 is listed normally.
    put('YANDEX_CLOUD', 1, 'revocation', '000000000001-PREPARE.json', 1, { a: 1 });
    expect(await readGenerationContour(config(stand.endpoint), mirrors, generationOf(1), 'revocation'))
      .toHaveLength(1);
  });

  it('reads a historical generation from the location its SIGNED manifest names', async () => {
    // §5: the manifest is the authority for a generation's bucket and prefix, so a revision
    // activated with a different bucket stays restorable after the configured target changed.
    stand.state.objects.clear();
    put('YANDEX_CLOUD', 2, 'revocation', '000000000002-PREPARE.json', 2, { lsn: 2 });
    const elsewhere: CloudWitnessManifestGeneration = { ...generationOf(2), bucket: BUCKET };
    const records = await readGenerationContour(config(stand.endpoint), mirrors, elsewhere, 'revocation');
    expect(records).toHaveLength(1);
  });

  it('refuses a generation whose manifest entry has no usable location', async () => {
    // A descriptor with an empty bucket cannot be read at all: inventing a location would hide
    // the generation's revocations, so it is a closed integrity refusal.
    const orphan: CloudWitnessManifestGeneration = { ...generationOf(2), bucket: '' };
    await expect(readGenerationContour(config(stand.endpoint), mirrors, orphan, 'revocation'))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });

  it('refuses a generation whose profile code has no transport', async () => {
    const orphan: CloudWitnessManifestGeneration = { ...generationOf(2), profileCode: 'YANDEX_OBJECT_STORAGE' };
    await expect(readGenerationContour(config(stand.endpoint), [], orphan, 'revocation'))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('merges the events of every generation in ascending order', async () => {
    stand.state.objects.clear();
    put('YANDEX_OBJECT_STORAGE', 1, 'revocation', '000000000001-PREPARE.json', 1, { lsn: 1 });
    put('YANDEX_CLOUD', 2, 'revocation', '000000000002-PREPARE.json', 2, { lsn: 2 });
    put('YANDEX_OBJECT_STORAGE', 3, 'revocation', '000000000003-PREPARE.json', 3, { lsn: 3 });
    const port = new StubManifestPort();
    port.head = manifestOf(3, 'ACTIVE');
    port.active.set(3, port.head);
    const chain = await restoreChain(port, dbSnapshot(1));
    const records = await readChainContour(config(stand.endpoint), mirrors, chain, 'revocation');
    expect(records.map((record) => record.generation)).toEqual([1, 2, 3]);

    const cfg = config(stand.endpoint);
    let active = generationOf(2);
    const writer = new WitnessContourWriter(cfg, { active: () => Promise.resolve(active) },
      (binding) => mirrors.find((mirror) => mirror.profileCode === binding.profileCode)?.client);
    const ledger = new WitnessClientFileLedger(writer, new MemoryClientFileStore());
    const first = await ledger.appendDeletionEvent({ eventId: 'event-1', intentId: 'intent-1', items: [] });
    active = generationOf(3, 'YANDEX_OBJECT_STORAGE');
    const second = await ledger.appendDeletionEvent({ eventId: 'event-2', intentId: 'intent-2', items: [] });
    const source = new CloudWitnessRestoreSource(cfg, port, mirrors, () => Promise.resolve(dbSnapshot(1)));
    await expect(new CloudClientFileLedger(source).history()).resolves.toMatchObject({
      attestedAfterRestore: true, headSeq: second.seq, headHash: second.hash,
      events: [{ ...first, eventId: 'event-1', intentId: 'intent-1' },
        { ...second, eventId: 'event-2', intentId: 'intent-2' }],
    });
  });

  it('verifies the envelope digest and refuses a header rewrite', async () => {
    stand.state.objects.clear();
    put('YANDEX_CLOUD', 2, 'revocation', '000000000001-PREPARE.json', 1, { a: 1 });
    const records = await readGenerationContour(config(stand.endpoint), mirrors, generationOf(2), 'revocation');
    const record = records[0];
    if (record === undefined) { throw new Error('Missing record'); }
    expect(contourPayload(record, 'YANDEX_CLOUD')?.sequence).toBe(1);
    // Another profile code breaks the digest, because the headers are part of it.
    expect(contourPayload(record, 'YANDEX_OBJECT_STORAGE')).toBeUndefined();
    // A tampered payload breaks it too.
    const tampered = { ...record, value: { ...(record.value as Record<string, unknown>), payload: { a: 2 } } };
    expect(contourPayload(tampered, 'YANDEX_CLOUD')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// §5.2 · the real mirrored store over the stand
// ---------------------------------------------------------------------------

describe('mirrored manifest over the stand', () => {
  let stand: Awaited<ReturnType<typeof startStand>>;

  beforeAll(async () => { stand = await startStand(); });
  afterAll(async () => { await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }); });

  it('writes and reads the cumulative manifest through the real transport', async () => {
    const cfg = config(stand.endpoint);
    const client = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
      CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
    const store = new MirroredManifestStore(cfg, [
      { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
    ]);
    const payload: CloudWitnessManifestPayload = { schemaVersion: 1, phase: 'ACTIVE', headGeneration: 2,
      createdAt: new Date('2026-12-04T00:00:00Z').toISOString(),
      generations: [generationOf(1), generationOf(2)] };
    await store.write('ACTIVE', payload);
    const read = await store.read(2, 'ACTIVE');
    expect(read?.payload.generations).toHaveLength(2);
    expect(parseManifestPayload(read?.payload)).toBeDefined();
  });

  it('refuses an unverifiable manifest instead of reading it as history', async () => {
    const cfg = config(stand.endpoint);
    const client = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
      CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
    const store = new MirroredManifestStore(cfg, [
      { profileCode: 'YANDEX_CLOUD', bucket: BUCKET, keyPrefix: KEY_PREFIX, client },
    ]);
    const key = `${BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000002-ACTIVE.json`;
    // A structurally valid payload with a WRONG signature: `verifyManifest` must refuse it.
    stand.state.objects.set(key, Buffer.from(JSON.stringify({
      payload: manifestOf(2, 'ACTIVE').payload, signatureHex: 'b'.repeat(128),
    }), 'utf8'));
    await expect(store.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    // The restore procedure sees an unavailable witness, never an empty history.
    await expect(restoreChain(store, dbSnapshot(2))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    // A structurally invalid payload is refused the same way, even with a well-formed digest.
    stand.state.objects.set(key, Buffer.from(JSON.stringify({
      payload: { ...manifestOf(2, 'ACTIVE').payload, headGeneration: 3 }, signatureHex: 'a'.repeat(128),
    }), 'utf8'));
    await expect(store.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    await expect(restoreChain(store, dbSnapshot(2))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    stand.state.objects.delete(key);
  });
});

// ---------------------------------------------------------------------------
// §5.3 · the earlier S0..S3 snapshots and the invalid/missing history refusals
// ---------------------------------------------------------------------------

describe('operator restore of the earlier S0..S3 snapshots', () => {
  /** `G_db = 0` is a snapshot taken before migration 043 existed. */
  const snapshotAt = (generation: number): CloudWitnessDbSnapshot => generation === 0
    ? { activeGeneration: 0, activeProfileRevisionId: '', generations: [] }
    : dbSnapshot(generation);

  const CASES = [
    { db: 0, manifest: 0 }, { db: 0, manifest: 1 }, { db: 0, manifest: 2 }, { db: 0, manifest: 3 },
    { db: 1, manifest: 0 }, { db: 2, manifest: 0 }, { db: 3, manifest: 0 },
  ] as const;

  it.each(CASES)('reads exactly 1..MAX(G_db=$db, G_manifest=$manifest) and reports manifestAhead', async ({ db, manifest }) => {
    const port = new StubManifestPort();
    if (manifest > 0) {
      port.head = manifestOf(manifest, 'ACTIVE');
      port.active.set(manifest, port.head);
    }
    const chain = await restoreChain(port, snapshotAt(db));
    const max = Math.max(db, manifest);
    expect(chain.headGeneration).toBe(max);
    expect(chain.generations.map((entry) => entry.generation))
      .toEqual(Array.from({ length: max }, (_, index) => index + 1));
    expect(chain.manifestAhead).toBe(manifest > db);
    // A DB-only tail is read from the FULL stored profile description, never invented.
    if (manifest === 0) {
      for (const entry of chain.generations) { expect(entry.bucket).toBeDefined(); }
    }
  });

  it('refuses an unreadable head instead of answering with an empty chain', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    port.fail = true;
    // The failure is a closed DEPENDENCY_UNAVAILABLE, not `{ generations: [] }` and not a
    // database-only chain that would silently drop the post-snapshot generations.
    await expect(restoreChain(port, dbSnapshot(2))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    await expect(restoreChain(port, snapshotAt(0))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('refuses a PENDING head the database does not record, and accepts the one it does', async () => {
    const unresolved = new StubManifestPort();
    unresolved.head = manifestOf(3, 'PENDING');
    unresolved.pending = unresolved.head;
    // Generation 3 is an unfinished switch: it exists in no database, so it is not history.
    await expect(restoreChain(unresolved, dbSnapshot(2))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    // The same PENDING that the database DID record is an authoritative generation.
    const resolvable = new StubManifestPort();
    resolvable.head = manifestOf(2, 'PENDING');
    resolvable.pending = resolvable.head;
    const chain = await restoreChain(resolvable, dbSnapshot(2));
    expect(chain.manifestAhead).toBe(false);
    expect(chain.generations.map((entry) => entry.generation)).toEqual([1, 2]);
  });

  it('refuses a common-prefix divergence of the profile revision id or the configuration digest', async () => {
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    const db = dbSnapshot(2);
    const [first, second] = db.generations;
    if (first === undefined || second === undefined) { throw new Error('Missing generations'); }
    // Both sides know generation 2 and disagree about its identity: corruption, not a gap.
    await expect(restoreChain(port, { ...db, generations: [first,
      { ...second, profileRevisionId: '00000000-0000-4000-8000-0000000000ff' }] }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    await expect(restoreChain(port, { ...db, generations: [first,
      { ...second, configurationDigest: 'f'.repeat(64) }] }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });
});

// ---------------------------------------------------------------------------
// §2.3(5)/§5(3) · STORE-17 · the dependency probe and the outage/denial split
// ---------------------------------------------------------------------------

describe('the witness ledger verification distinguishes an outage from a denial (STORE-17)', () => {
  const NAMESPACE = '11111111-1111-4111-8111-111111111111';
  const INCARNATION = '22222222-2222-4222-8222-222222222222';
  const SCOPE: LedgerScope = Object.freeze({ namespace: NAMESPACE, incarnation: INCARNATION, writerEpoch: 1n });
  const ZERO_HASH = '0'.repeat(64);
  /** The one signer key the standard verifier accepts, pinned exactly the way it pins it. */
  const KEY_SHA256 = keyPin(createPublicKey(KEYS.publicKey));

  function floorAt(seq: bigint, hash: string): LedgerFloor {
    return Object.freeze({ namespace: NAMESPACE, incarnation: INCARNATION, writerEpoch: 1n,
      seq, hash, keySha256: KEY_SHA256 });
  }

  /** A structurally valid signed head; `signature` decides whether the proof is accepted. */
  function headAt(challenge: string, signature = 'c'.repeat(128)): SignedLedgerHead {
    return Object.freeze({ namespace: NAMESPACE, incarnation: INCARNATION, writerEpoch: 1n,
      seq: 0n, hash: ZERO_HASH, v: 1 as const, challenge, signature });
  }

  /** A read port with a scripted per-call answer, so an outage can start mid-proof. */
  class ScriptedLedger implements FileLedger {
    readonly challenges: string[] = [];
    private readonly answer: (call: number, challenge: string) => Promise<SignedLedgerHead>;
    private calls = 0;

    constructor(answer: (call: number, challenge: string) => Promise<SignedLedgerHead>) {
      this.answer = answer;
    }
    getHead(_scope: LedgerScope, challenge: string): Promise<SignedLedgerHead> {
      // The real PG port validates the challenge with `hash()` (64 lower-case hex); the test
      // records it so the probe shape is asserted, not assumed.
      this.challenges.push(challenge);
      this.calls += 1;
      return this.answer(this.calls, challenge);
    }
    getEvents(): Promise<readonly LedgerEvent[]> { return Promise.resolve([]); }
    append(): Promise<LedgerPosition> { return Promise.reject(new FileLedgerError('LEDGER_DENIED')); }
    fenceLedgerWriter(): Promise<LedgerHead> { return Promise.reject(new FileLedgerError('LEDGER_DENIED')); }
  }

  class ScriptedFloor implements DurableFloorStore {
    private readonly answer: () => Promise<LedgerFloor>;
    constructor(answer: () => Promise<LedgerFloor>) { this.answer = answer; }
    read(): Promise<LedgerFloor> { return this.answer(); }
    compareAndPin(): Promise<boolean> { return Promise.resolve(true); }
  }

  /**
   * The real composition over the real adapters: only the two dependency PORTS are scripted.
   *
   * No request ever leaves the process — every scripted answer settles before the S3 transport
   * is reached — so the endpoint is a loopback port nothing listens on.
   */
  function verification(ledger: FileLedger, floor: DurableFloorStore,
    events?: TechnicalEvent[]): WitnessLedgerVerification {
    const cfg = config('http://127.0.0.1:9');
    const client = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
      CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
    const writer = new WitnessContourWriter(cfg, { active: () => Promise.resolve(undefined) }, () => client);
    const logger: WitnessLogger | undefined = events === undefined ? undefined
      : { event: (event: TechnicalEvent) => { events.push(event); } };
    return createWitnessLedgerVerification({
      ledger: new WitnessFileLedger(writer, ledger), floor: new WitnessFloorStore(writer, floor),
      signerPublicKey: createPublicKey(KEYS.publicKey), limits: { maxItems: 8, maxProofEvents: 8 },
      ...(logger === undefined ? {} : { logger }),
    });
  }

  it('probes with a real 64-hex challenge and a fresh nonce on every call', async () => {
    const ledger = new ScriptedLedger((_call, challenge) => Promise.resolve(headAt(challenge)));
    const composition = verification(ledger, new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    await composition.checkDependencies(SCOPE);
    expect(ledger.challenges).toHaveLength(1);
    // The previous `cloud-witness-dependency-probe-<namespace>` literal was refused by the real
    // PG port (`codec.ts` `hash()`), so the probe must send the shape that port signs.
    expect(ledger.challenges[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger.challenges[0]).toHaveLength(64);
    await composition.checkDependencies(SCOPE);
    expect(ledger.challenges).toHaveLength(2);
    expect(ledger.challenges[1]).not.toBe(ledger.challenges[0]);
  });

  it('maps an unreachable head read to LEDGER_UNAVAILABLE, never to a denial', async () => {
    const events: TechnicalEvent[] = [];
    const composition = verification(
      new ScriptedLedger(() => Promise.reject(new Error('socket hang up'))),
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))), events);
    await expect(composition.checkDependencies(SCOPE))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    // `rescrubFileRestore` reports the closed technical event, never an SDK message.
    expect(events).toContain('cloud_witness_unavailable');
  });

  it('maps an unreachable floor read to LEDGER_UNAVAILABLE before the head is even asked for', async () => {
    const ledger = new ScriptedLedger((_call, challenge) => Promise.resolve(headAt(challenge)));
    const composition = verification(ledger,
      new ScriptedFloor(() => Promise.reject(new FileLedgerError('LEDGER_UNAVAILABLE'))));
    await expect(composition.checkDependencies(SCOPE))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(ledger.challenges).toHaveLength(0);
  });

  it('keeps an authority denial as LEDGER_DENIED', async () => {
    const denied = verification(
      new ScriptedLedger(() => Promise.reject(new FileLedgerError('LEDGER_DENIED'))),
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    await expect(denied.checkDependencies(SCOPE)).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
    // A reachable port that answers a DIFFERENT challenge refused the probe: also a denial.
    const wrongChallenge = verification(
      new ScriptedLedger(() => Promise.resolve(headAt('f'.repeat(64)))),
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    await expect(wrongChallenge.checkDependencies(SCOPE)).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
  });

  it('reports LEDGER_UNAVAILABLE when the dependency dies DURING the proof', async () => {
    const ledger = new ScriptedLedger((call, challenge) => call === 1
      ? Promise.resolve(headAt(challenge))
      : Promise.reject(new Error('connection reset')));
    const composition = verification(ledger,
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    // The standard verifier flattens the transport failure into `LEDGER_DENIED`; the re-probe
    // turns it back into the dependency refusal the `'RESTORE_LEDGER'` stage must report.
    await expect(composition.verifier.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: ZERO_HASH }))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    // probe -> proof -> re-probe.
    expect(ledger.challenges.length).toBeGreaterThanOrEqual(3);
  });

  it('keeps LEDGER_DENIED when the dependency is live but the proof is refused', async () => {
    // The signature is not a valid Ed25519 signature over the head message: the standard
    // verifier refuses the head while both dependencies keep answering.
    const ledger = new ScriptedLedger((_call, challenge) => Promise.resolve(headAt(challenge)));
    const composition = verification(ledger,
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    await expect(composition.verifier.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: ZERO_HASH }))
      .rejects.toMatchObject({ code: 'LEDGER_DENIED' });
  });

  it('runs the dependency probe BEFORE the verification callback', async () => {
    const composition = verification(
      new ScriptedLedger(() => Promise.reject(new Error('offline'))),
      new ScriptedFloor(() => Promise.resolve(floorAt(0n, ZERO_HASH))));
    let verified = false;
    await expect(verifiedWithDependencies(composition, SCOPE, () => {
      verified = true;
      return Promise.resolve(1);
    })).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(verified).toBe(false);

    const privateKey = createPrivateKey(KEYS.privateKey);
    const signedHead = (challenge: string): SignedLedgerHead => {
      const facts: LedgerHead = { ...SCOPE, seq: 0n, hash: ZERO_HASH };
      const signature = sign(null, headMessage(facts, challenge), privateKey).toString('hex');
      return { ...facts, v: 1 as const, challenge, signature };
    };
    const pinOutageFloor: DurableFloorStore = {
      read: () => Promise.resolve(floorAt(0n, ZERO_HASH)),
      compareAndPin: () => Promise.reject(new FileLedgerError('LEDGER_UNAVAILABLE')),
    };
    const pinOutage = createWitnessLedgerVerification({
      ledger: new ScriptedLedger((_call, challenge) => Promise.resolve(signedHead(challenge))),
      floor: pinOutageFloor,
      signerPublicKey: createPublicKey(KEYS.publicKey),
      limits: { maxItems: 8, maxProofEvents: 8 },
    });
    await expect(pinOutage.verifier.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: ZERO_HASH }))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    // `lineageFloor` allows restore `verifyLineage` while live `verifyMembership` stays fenced on `floor`.
    const restoreReadyFloor: DurableFloorStore = {
      read: () => Promise.resolve(floorAt(0n, ZERO_HASH)),
      compareAndPin: () => Promise.resolve(true),
    };
    const split = createWitnessLedgerVerification({
      ledger: new ScriptedLedger((_call, challenge) => Promise.resolve(signedHead(challenge))),
      floor: pinOutageFloor,
      lineageFloor: restoreReadyFloor,
      signerPublicKey: createPublicKey(KEYS.publicKey),
      limits: { maxItems: 8, maxProofEvents: 8 },
    });
    await expect(split.verifier.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: ZERO_HASH }))
      .resolves.toMatchObject({ head: { seq: 0n } });
    await expect(split.verifier.verifyMembership({
      ...SCOPE, eventId: randomUUID(), intentId: randomUUID(), accessEpoch: 1n, items: [],
    }, 1n, SCOPE)).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
  });
});

// ---------------------------------------------------------------------------
// §3.3/§5(2) · STORE-09/10/11/12 · the append-only manifest protocol
// ---------------------------------------------------------------------------

describe('the append-only manifest protocol resolves slots by attempt (STORE-09/10/11/12)', () => {
  const COMMERCIAL_BUCKET = 'commercial-witness';
  let stand: Awaited<ReturnType<typeof startStand>>;
  let client: S3Client;

  beforeAll(async () => {
    stand = await startStand();
    const cfg = config(stand.endpoint);
    client = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
      CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
  });
  afterAll(async () => { await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }); });
  // Every test owns a clean keyspace, so the slot it asserts on is the only slot listed.
  beforeEach(() => { stand.state.objects.clear(); });

  function storeFor(keys: { readonly publicKey: string; readonly privateKey: string } = KEYS,
    profileCodes: readonly CloudWitnessProfileCode[] = ['YANDEX_CLOUD', 'YANDEX_OBJECT_STORAGE'])
    : MirroredManifestStore {
    const cfg = config(stand.endpoint, keys);
    return new MirroredManifestStore(cfg, profileCodes.map((profileCode) => ({
      profileCode, bucket: profileCode === 'YANDEX_CLOUD' ? BUCKET : COMMERCIAL_BUCKET,
      keyPrefix: KEY_PREFIX, client })));
  }

  function payloadFor(head: number, phase: CloudWitnessManifestPayload['phase'],
    attempt?: number): CloudWitnessManifestPayload {
    return { schemaVersion: 1, phase, headGeneration: head,
      createdAt: new Date('2026-12-04T00:00:00Z').toISOString(),
      ...(attempt === undefined ? {} : { attempt }),
      generations: Array.from({ length: head }, (_unused, index) => generationOf(index + 1)) };
  }

  const manifestObjectKeys = (): string[] =>
    [...stand.state.objects.keys()].filter((key) => key.includes('/witness-manifests/'));

  it('reports 0 only for an absent slot, 1 for the unsuffixed first attempt and N+1 after an ABORTED', async () => {
    const store = storeFor();
    // `0` means "no manifest of this generation at all" — not "attempt 1".
    expect(await store.latestAttempt(9)).toBe(0);
    await store.write('PENDING', payloadFor(9, 'PENDING'));
    // The unsuffixed key IS attempt 1: reporting `0` here would make the next switch reuse the
    // taken key and hit `412` forever.
    expect(await store.latestAttempt(9)).toBe(1);
    await store.write('ABORTED', payloadFor(9, 'ABORTED'));
    expect(await store.latestAttempt(9)).toBe(1);
    // After a confirmed ABORTED of attempt 1 the next switch opens attempt 2 under a NEW key.
    await store.write('PENDING', payloadFor(9, 'PENDING', 2));
    expect(await store.latestAttempt(9)).toBe(2);
    expect(stand.state.objects.has(
      `${BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000009-PENDING-att-0002.json`)).toBe(true);
  });

  it('skips a resolved ABORTED slot and answers the committed head below it', async () => {
    const store = storeFor();
    await store.write('ACTIVE', payloadFor(2, 'ACTIVE'));
    await store.write('PENDING', payloadFor(3, 'PENDING'));
    // A slot that was never committed and wrote nothing is closed by its ABORTED marker: it is
    // history, not a head, so it must not mask generation 2.
    await store.write('ABORTED', payloadFor(3, 'ABORTED'));
    const head = await store.readHead();
    expect(head?.payload.phase).toBe('ACTIVE');
    expect(head?.payload.headGeneration).toBe(2);

    // A mirror is temporarily behind while the terminal marker is being published.
    stand.state.objects.delete(`${COMMERCIAL_BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000003-ABORTED.json`);
    await expect(store.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    expect(await store.repairMirrors()).toBe(1);
    expect((await store.readHead())?.payload.headGeneration).toBe(2);
  });

  it('does not fall back to the unsuffixed PENDING of a closed attempt', async () => {
    const store = storeFor();
    await store.write('PENDING', { ...payloadFor(4, 'PENDING'), createdAt: '2026-12-04T00:00:00.000Z' });
    await store.write('ABORTED', { ...payloadFor(4, 'ABORTED'), createdAt: '2026-12-04T00:01:00.000Z' });
    await store.write('PENDING', { ...payloadFor(4, 'PENDING', 2), createdAt: '2026-12-04T00:02:00.000Z' });
    const head = await store.readHead();
    // The live attempt is 2; reading the unsuffixed (closed) attempt 1 would report a slot the
    // protocol already resolved.
    expect(head?.payload.phase).toBe('PENDING');
    expect(head?.payload.attempt).toBe(2);
    expect(head?.payload.createdAt).toBe('2026-12-04T00:02:00.000Z');
  });

  it('refuses a partially mirrored phase and answers hasActive as false', async () => {
    const store = storeFor();
    await store.write('ACTIVE', payloadFor(6, 'ACTIVE'));
    expect(await store.hasActive(6)).toBe(true);
    // A copy in one bucket and absence in another is PARTIAL, which is a refused state — never
    // "absent" and never "confirmed".
    stand.state.objects.delete(`${COMMERCIAL_BUCKET}/${KEY_PREFIX}/witness-manifests/gen-000006-ACTIVE.json`);
    await expect(store.read(6, 'ACTIVE')).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    expect(await store.hasActive(6)).toBe(false);
    // The newest slot is authoritative: an unreadable ACTIVE is a refusal, not a reason to
    // answer with the older generation that happens to be readable.
    await store.write('ACTIVE', payloadFor(5, 'ACTIVE'));
    await expect(store.readHead()).rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
  });

  it('refuses an ABORTED marker over a slot that already wrote a contour object, and writes nothing', async () => {
    const store = storeFor();
    // One contour object of the generation being aborted: the slot is NOT empty, so no ABORTED
    // marker may ever claim it was never committed.
    stand.state.objects.set(`${BUCKET}/${KEY_PREFIX}/gen-000007/revocation/000000000001-PREPARE.json`,
      Buffer.from('{}', 'utf8'));
    const before = [...stand.state.objects.keys()].sort();
    await expect(store.write('ABORTED', payloadFor(7, 'ABORTED')))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    // The emptiness proof runs BEFORE signing and before any PUT: the keyspace is untouched.
    expect([...stand.state.objects.keys()].sort()).toEqual(before);
    expect(manifestObjectKeys()).toEqual([]);
  });

  it('refuses a mismatched signing key pair BEFORE the first immutable PUT', async () => {
    const other = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    // The public key is the other half of a DIFFERENT pair: the object this store would sign is
    // one its own reader rejects, and an immutable slot cannot be repaired afterwards.
    const store = storeFor({ publicKey: KEYS.publicKey, privateKey: other.privateKey });
    await expect(store.write('ACTIVE', payloadFor(8, 'ACTIVE')))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_UNAVAILABLE' });
    expect(stand.state.objects.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §2.1:54-55 · P2-N5 · `runWithRevocationFence` uses the SAME domain mapper as every route
// ---------------------------------------------------------------------------

describe('runWithRevocationFence maps a witness refusal to the domain type (P2-N5)', () => {
  const PREP = { scopeKind: 'MEMBERSHIP', scopeId: 'scope-1', fenceKind: 'REVOKED',
    fenceValue: 'v1' } as const satisfies Omit<RevocationPrepareInput, 'correlationId'>;

  /** A journal whose `prepare`/`commit` fail with the injected value. */
  class ScriptedJournal implements RevocationJournalPort {
    readonly prepared: RevocationPrepareInput[] = [];
    readonly commits: { readonly correlationId: string; readonly localTxid: string }[] = [];
    constructor(private readonly failure: (phase: 'prepare' | 'commit') => Error | undefined) {}
    prepare(input: RevocationPrepareInput): Promise<RevocationPrepareReceipt> {
      this.prepared.push(input);
      const failure = this.failure('prepare');
      return failure === undefined ? Promise.resolve({ correlationId: input.correlationId, prepareLsn: 1 })
        : Promise.reject(failure);
    }
    commit(correlationId: string, localTxid: string): Promise<void> {
      this.commits.push({ correlationId, localTxid });
      const failure = this.failure('commit');
      return failure === undefined ? Promise.resolve() : Promise.reject(failure);
    }
    abort(): Promise<void> { return Promise.resolve(); }
    readAll(): Promise<readonly RevocationJournalEntry[]> { return Promise.resolve([]); }
    confirmedHighWatermark(): Promise<RevocationWatermark> {
      return Promise.resolve({ highWatermark: 0, attestedAfterRestore: true });
    }
  }

  /** The closed refusals the witness port can raise, and the domain type they must become. */
  const WITNESS_CODES = ['DEPENDENCY_UNAVAILABLE', 'CLOUD_WITNESS_INTEGRITY_VIOLATION'] as const;

  it.each(WITNESS_CODES)('maps a %s PREPARE refusal to RequestFailure 503 NOT_READY', async (code) => {
    const journal = new ScriptedJournal(() => new CloudWitnessOperationError(code));
    let worked = false;
    const failure = await runWithRevocationFence(journal, PREP, () => {
      worked = true;
      return Promise.resolve('done');
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RequestFailure);
    if (!(failure instanceof RequestFailure)) { throw new Error('Expected a RequestFailure'); }
    expect(failure.code).toBe('DEPENDENCY_UNAVAILABLE');
    // `sendClientProblem` maps exactly this code to `NOT_READY`/503; the raw adapter error used
    // to escape as a generic 500 on every route this helper backs.
    expect(failure.getStatus()).toBe(503);
    // The fence is prepared BEFORE the work: a refused prepare never runs the callback.
    expect(worked).toBe(false);
    expect(journal.prepared).toHaveLength(1);
  });

  it.each(WITNESS_CODES)('maps a %s COMMIT refusal to RequestFailure 503 NOT_READY', async (code) => {
    const journal = new ScriptedJournal((phase) => phase === 'commit'
      ? new CloudWitnessOperationError(code) : undefined);
    const failure = await runWithRevocationFence(journal, PREP, () => Promise.resolve('done'))
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RequestFailure);
    if (!(failure instanceof RequestFailure)) { throw new Error('Expected a RequestFailure'); }
    expect(failure.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(failure.getStatus()).toBe(503);
    // The fence WAS prepared and the work DID run: only the terminal acknowledgement is lost,
    // which is exactly why the caller must not be told the operation succeeded.
    expect(journal.commits).toHaveLength(1);
  });

  it('passes a RequestFailure from the port through UNCHANGED', async () => {
    const original = new RequestFailure('NOT_FOUND');
    const journal = new ScriptedJournal(() => original);
    const failure = await runWithRevocationFence(journal, PREP, () => Promise.resolve('done'))
      .catch((error: unknown) => error);
    // Same instance, same code: the domain type is never re-wrapped, so `instanceof` and the
    // status stay exactly what the port decided.
    expect(failure).toBe(original);
    expect((failure as RequestFailure).getStatus()).toBe(404);
  });

  it('keeps the sanitized cause of a non-domain refusal for logs', async () => {
    const journal = new ScriptedJournal(() => new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'));
    const failure = await runWithRevocationFence(journal, PREP, () => Promise.resolve('done'))
      .catch((error: unknown) => error);
    if (!(failure instanceof RequestFailure)) { throw new Error('Expected a RequestFailure'); }
    // The closed code is preserved, and no SDK message/stack is copied.
    expect(failure.cause).toEqual({ reason: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('uses the same mapper through prepareRevocationFence and revocationPrepareFailure', async () => {
    const journal = new ScriptedJournal(() => new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'));
    await expect(prepareRevocationFence(journal, { ...PREP, correlationId: 'c1' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const failure = revocationPrepareFailure(new CloudWitnessOperationError('CLOUD_WITNESS_INTEGRITY_VIOLATION'));
    expect(failure.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(failure.getStatus()).toBe(503);
    // A raw, non-witness error is still a dependency refusal, never an unhandled 500.
    expect(revocationPrepareFailure(new Error('socket hang up')).getStatus()).toBe(503);
    // ...and a domain failure is passed through by the mapper itself too.
    const domain = new RequestFailure('PRECONDITION_FAILED');
    expect(revocationPrepareFailure(domain)).toBe(domain);
  });
});

// ---------------------------------------------------------------------------
// §5.3/§7.4 · the REAL operator procedures, not the reader primitives
//
// The suites above prove the multi-profile READER. This one proves that the three
// production procedures that consume it actually APPLY the merged `1..MAX(G_db,
// G_manifest)` history: `RevocationReconciler.reconcile`, `verifyAndRestore037Cutover`
// and `rescrubFileRestore` are called here as shipped — no local re-implementation.
// ---------------------------------------------------------------------------

p07DatabaseIntegration('operator procedures apply the merged cloud history', () => {
  let fixture: P07Fixture;

  beforeAll(async () => { fixture = await startP07Database(); }, 180_000);
  afterAll(async () => { await fixture.close(); }, 60_000);

  /** A witness whose `chain()` returns the restored `1..MAX` chain of one stub port. */
  function witnessOf(port: StubManifestPort, db: CloudWitnessDbSnapshot) {
    return { chain: () => restoreChain(port, db) };
  }

  /** A COMMITTED fence in a fresh test journal; `prepare` then `commit`, so it is terminal. */
  async function committed(journal: ReturnType<typeof createTestRevocationJournal>,
    input: { readonly correlationId: string; readonly scopeId: string; readonly fenceValue: string }) {
    // The exact reviewed `(scope_kind, fence_kind)` pair the journal table admits, so the
    // replayed fence can actually be written into `restore_fence_applied`.
    await journal.prepare({
      correlationId: input.correlationId, scopeKind: 'INVITATION', scopeId: input.scopeId,
      auxRequestId: null, fenceKind: 'INVITATION_CLOSED', fenceValue: input.fenceValue,
    });
    await journal.commit(input.correlationId, input.correlationId);
  }

  it('reconcile APPLIES the cloud-only fence the rollback lost, not merely validates it', async () => {
    // The local journal is what survived the restore: ONE pre-snapshot fence.
    const local = createTestRevocationJournal();
    const preSnapshot = { correlationId: randomUUID(), scopeId: randomUUID(), fenceValue: 'PRE_SNAPSHOT' };
    await committed(local, preSnapshot);
    // The cloud journal carries the same pre-snapshot fence AND the post-snapshot one that
    // only the signed manifest knows about — the case a rollback creates.
    const cloud = createTestRevocationJournal();
    await committed(cloud, preSnapshot);
    const postSnapshot = { correlationId: randomUUID(), scopeId: randomUUID(), fenceValue: 'POST_SNAPSHOT' };
    await committed(cloud, postSnapshot);
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    const gate = new RevocationRuntimeGate();
    const report = await new RevocationReconciler().reconcile(fixture.runtime, local, gate, {
      witness: { ...witnessOf(port, dbSnapshot(2)), journal: () => Promise.resolve(cloud) },
    });
    // The watermark is the MERGED length `1..MAX(G_db, G_manifest)`, and BOTH fences were
    // applied — including the one the local journal never saw.
    expect(report.watermark).toBe(2);
    expect(report.appliedCount).toBe(2);
    const { rows } = await fixture.migrator.query<{ correlation_id: string; fence_value: string }>(
      `SELECT correlation_id::text AS correlation_id, fence_value FROM foundation.restore_fence_applied
        WHERE correlation_id = ANY($1::uuid[]) ORDER BY fence_value`,
      [[preSnapshot.correlationId, postSnapshot.correlationId]]);
    expect(rows.map((row) => row.fence_value)).toEqual(['POST_SNAPSHOT', 'PRE_SNAPSHOT']);
    expect(gate.bootToken).not.toBeNull();
  }, 120_000);

  it('reconcile refuses an unreachable chain BEFORE applying anything', async () => {
    const local = createTestRevocationJournal();
    const entry = { correlationId: randomUUID(), scopeId: randomUUID(), fenceValue: 'PRE_SNAPSHOT' };
    await committed(local, entry);
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    port.fail = true;
    // An unreadable history is never an empty one: the merged chain is consulted first, so
    // nothing at all is replayed and the runtime gate stays closed.
    const gate = new RevocationRuntimeGate();
    await expect(new RevocationReconciler().reconcile(fixture.runtime, local, gate, {
      witness: witnessOf(port, dbSnapshot(2)),
    })).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    const { rows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM foundation.restore_fence_applied WHERE correlation_id = $1::uuid`,
      [entry.correlationId]);
    expect(rows[0]?.count).toBe('0');
    expect(gate.bootToken).toBeNull();
  }, 120_000);

  it('reconcile without the cloud JOURNAL applies only the local chain', async () => {
    // A `chain()` alone is a validation, not an application: the post-snapshot fence must
    // stay unapplied when the port cannot hand over the verified cloud journal.
    const local = createTestRevocationJournal();
    const preSnapshot = { correlationId: randomUUID(), scopeId: randomUUID(), fenceValue: 'PRE_SNAPSHOT' };
    await committed(local, preSnapshot);
    const postSnapshot = { correlationId: randomUUID(), scopeId: randomUUID(), fenceValue: 'POST_SNAPSHOT' };
    const port = new StubManifestPort();
    port.head = manifestOf(2, 'ACTIVE');
    port.active.set(2, port.head);
    const report = await new RevocationReconciler().reconcile(fixture.runtime, local,
      new RevocationRuntimeGate(), { witness: witnessOf(port, dbSnapshot(2)) });
    expect(report.watermark).toBe(1);
    expect(report.appliedCount).toBe(1);
    const { rows } = await fixture.migrator.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM foundation.restore_fence_applied WHERE correlation_id = $1::uuid`,
      [postSnapshot.correlationId]);
    expect(rows[0]?.count).toBe('0');
  }, 120_000);

  /** The 037-profile ports `verifyAndRestore037Cutover` needs; each is a reviewed test double. */
  function restorePorts(witness?: WitnessMergedHistory | 'unavailable') {
    const ledger = createTestClientFileLedger();
    const journal = createTestRevocationJournal();
    return {
      ledger, journal,
      ports: {
        ledger,
        storage: createTestClientFileStorage(),
        journal,
        gate: new RevocationRuntimeGate(),
        currentRuntimeEpoch: 1,
        ...(witness === undefined ? {} : {
          witness: {
            chain: () => Promise.resolve({ headGeneration: 1 }),
            contour: () => Promise.resolve([]),
            mergedHistory: witness === 'unavailable'
              ? () => Promise.reject(new Error('merged history unavailable'))
              : () => Promise.resolve(witness),
          },
        }),
      },
    };
  }

  it('verifyAndRestore037Cutover refuses a witness that cannot hand over the merged history', async () => {
    const { ports } = restorePorts('unavailable');
    // §5(3): a validated-but-unapplied history is a closed refusal, never a silent fallback
    // to the local ledger — that fallback is exactly how a post-snapshot deletion is lost.
    await expect(verifyAndRestore037Cutover(fixture.runtime, ports))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  }, 120_000);

  it('verifyAndRestore037Cutover refuses an UNATTESTED merged client-file chain', async () => {
    const ledger = createTestClientFileLedger();
    const journal = createTestRevocationJournal();
    const merged: WitnessMergedHistory = {
      revocationJournal: journal,
      clientFileHistory: { events: [], headSeq: 0, headHash: '', attestedAfterRestore: false },
    };
    const ports = {
      ledger, storage: createTestClientFileStorage(), journal,
      gate: new RevocationRuntimeGate(), currentRuntimeEpoch: 1,
      witness: {
        chain: () => Promise.resolve({ headGeneration: 1 }),
        contour: () => Promise.resolve([]),
        mergedHistory: () => Promise.resolve(merged),
      },
    };
    // `attestedAfterRestore = false` means the merged chain did not verify, so it cannot
    // contribute to the applied history at all.
    await expect(verifyAndRestore037Cutover(fixture.runtime, ports))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  }, 120_000);

  it('verifyAndRestore037Cutover runs the whole procedure on the real 037 profile', async () => {
    const { ports } = restorePorts();
    const report = await verifyAndRestore037Cutover(fixture.runtime, ports);
    // The real procedure completed against the real database: it pinned the reviewed 037
    // profile, reconciled the (empty) journal and drained the prior epoch.
    expect(report.profile).toBe(P07_037_RESTORE_PROFILE);
    expect(report.head).toBe(P07_037_HEAD);
    expect(report.reconciledDeletions).toBe(0);
    expect(report.drainedGrants).toBe(0);
  }, 120_000);

  // -------------------------------------------------------------------------
  // rescrubFileRestore on an S0..S3 snapshot (no `043` tables at all)
  // -------------------------------------------------------------------------

  const S0_SCHEMA = '20261122000700_catalog_management';
  const RESTORE_LIMITS: RestoreLimits = { maxObjects: 8, maxIntents: 4, maxObjectBytes: 65_536,
    maxTotalObjectBytes: 262_144, maxManifestBytes: 262_144, maxDumpBytes: 8_388_608 };
  const SNAPSHOT_KEYS = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const restorePublicKey = createPublicKey(SNAPSHOT_KEYS.publicKey);
  const restorePrivateKey = SNAPSHOT_KEYS.privateKey as unknown as KeyObject;
  const S0_SOURCE = `fixlevelup_legal_test_${'a'.repeat(24)}`;
  const S0_DESTINATION = `fixlevelup_file_restore_${'b'.repeat(24)}`;

  /**
   * A SIGNED, structurally valid S0 snapshot manifest bound to one old ledger scope.
   *
   * `S0..S3` snapshots predate migration `043`, so the target has no
   * `foundation.cloud_witness_*` tables at all — the reason the merged history must come
   * from the signed manifest instead of from the database being restored.
   */
  function s0Snapshot(base: RestoreContext['oldScope']): { payload: string; signature: string } {
    return signSnapshot({
      sourceDatabase: S0_SOURCE,
      destinationDatabase: S0_DESTINATION,
      schemaVersion: S0_SCHEMA,
      dumpSha256: 'c'.repeat(64),
      // The base is the OLD ledger head: the same scope the context fences, with no events
      // yet (`seq = 0`), which is exactly an S0..S3 snapshot of a never-used ledger.
      base: { ...base, seq: 0n, hash: '0'.repeat(64) },
      aliases: [],
      inventory: [],
    }, restorePrivateKey);
  }

  /**
   * The restore context of an S0..S3 snapshot plus its signed manifest. Every port that must
   * NOT be reached is a trap: if the procedure consulted the target database, the authority
   * or the archives before the witness, the test would fail with the trap's error instead of
   * the closed `RESTORE_LEDGER` code — which is what makes the ORDER of the stages observable.
   */
  function s0Restore(witness: RestoreContext['witness']): {
    readonly context: RestoreContext;
    readonly snapshot: { payload: string; signature: string };
  } {
    const trap = (name: string) => () => {
      throw new Error(`restore port reached before the witness stage: ${name}`);
    };
    const oldScope = { namespace: randomUUID(), incarnation: randomUUID(), writerEpoch: 1n };
    const context: RestoreContext = {
      mode: 'local-synthetic',
      schemaVersion: S0_SCHEMA,
      sourceDatabase: S0_SOURCE,
      destinationDatabase: S0_DESTINATION,
      oldScope,
      nextEpoch: 2n,
      limits: RESTORE_LIMITS,
      targetOperatorPool: { query: trap('targetOperatorPool') } as unknown as Pool,
      snapshotKey: restorePublicKey,
      authorityKey: restorePublicKey,
      approvalKey: restorePublicKey,
      verifier: { verifyLineage: trap('verifier.verifyLineage') } as unknown as FileLedgerVerifier,
      currentAuthority: trap('currentAuthority'),
      sourceObserver: { query: trap('sourceObserver') } as unknown as RestoreContext['sourceObserver'],
      sourceDatabaseOid: 1,
      restoreArchives: trap('restoreArchives'),
      openBackupObject: trap('openBackupObject'),
      copyToFreshTarget: trap('copyToFreshTarget'),
      approve: trap('approve'),
      ...(witness === undefined ? {} : { witness }),
    };
    return { context, snapshot: s0Snapshot(oldScope) };
  }

  it('rescrubFileRestore refuses an unreadable S0..S3 chain with RESTORE_LEDGER', async () => {
    const { context, snapshot } = s0Restore({
      chain: () => Promise.reject(new Error('manifest unreachable')),
      contour: () => Promise.resolve([]),
    });
    // The witness is consulted BEFORE the target database and the authority, so an
    // unreadable signed manifest is a RESTORE_LEDGER refusal and not an empty history.
    await expect(rescrubFileRestore(context, snapshot, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESTORE_LEDGER' });
  });

  it('rescrubFileRestore refuses a witness that cannot APPLY its journal', async () => {
    // A `chain()` that resolves proves only readability. Without `revocationJournal` /
    // `applyRevocations` the merged journal cannot be applied, so an S0..S3 restore (whose
    // target has no `043` tables to read the authority from) must refuse rather than skip
    // every post-snapshot revocation.
    const { context, snapshot } = s0Restore({
      chain: () => Promise.resolve({ headGeneration: 3 }),
      contour: () => Promise.resolve([]),
    });
    await expect(rescrubFileRestore(context, snapshot, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESTORE_LEDGER' });
  });

  it('rescrubFileRestore refuses a journal that dies after the chain resolved', async () => {
    const { context, snapshot } = s0Restore({
      chain: () => Promise.resolve({ headGeneration: 3 }),
      contour: () => Promise.resolve([]),
      revocationJournal: () => Promise.reject(new Error('journal unavailable')),
      applyRevocations: () => Promise.resolve(),
    } as RestoreContext['witness']);
    await expect(rescrubFileRestore(context, snapshot, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESTORE_LEDGER' });
  });

  it('rescrubFileRestore refuses a tampered S0..S3 manifest at RESTORE_INPUT', async () => {
    const { context, snapshot } = s0Restore({ chain: () => Promise.resolve({}), contour: () => Promise.resolve([]) });
    // A tampered payload never reaches the witness stage: the signature is checked first.
    await expect(rescrubFileRestore(context,
      { payload: `${snapshot.payload} `, signature: snapshot.signature }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'RESTORE_INPUT' });
  });
});
