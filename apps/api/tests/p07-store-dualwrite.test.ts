/**
 * P07-STORE · the three synchronous dual-write contours
 * (docs/P07-STORE-CONTRACT.md §2.2–§2.4, §7.4).
 *
 * Every contour is exercised against the in-process S3 stand: success when both sides
 * confirm, a closed `DEPENDENCY_UNAVAILABLE` / `LEDGER_UNAVAILABLE` when the cloud refuses, an
 * idempotent local-ahead catch-up after a cloud failure, and the post-commit `abort()`
 * prohibition of the revocation journal.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson, canonicalSha256, CloudWitnessOperationError, witnessEnvelope }
  from '../src/infrastructure/cloud-witness/index.js';
import type { WitnessLogger } from '../src/infrastructure/cloud-witness/index.js';
import {
  MemoryClientFileStore, MemoryPendingLedgerStore, MemoryRevocationStore, verifyRevocationContour,
  WitnessClientFileLedger, WitnessContourWriter, WitnessFileLedger, WitnessFileLedgerVerifier,
  WitnessFloorStore, WitnessRevocationJournal,
} from '../src/infrastructure/cloud-witness/adapters.js';
import type { ActiveBindingSource, LocalClientFileEntry, LocalClientFileStore, LocalRevocationEntry,
  LocalRevocationStore, PendingLedgerPublication, PendingLedgerRecord, PendingLedgerStore,
  RevocationContourRecord } from '../src/infrastructure/cloud-witness/adapters.js';
import { DurableStoreError, durableFailure, FileClientFileStore, FilePendingLedgerStore,
  FileRevocationStore } from '../src/infrastructure/cloud-witness/durable-store.js';
import { validateCloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';
import { createWitnessS3Client, transportTarget } from '../src/infrastructure/cloud-witness/s3-client.js';
import { FileLedgerError } from '../src/files/file-ledger/contract.js';
import type { DurableFloorStore, FileLedger, FileLedgerVerifier, LedgerEvent, LedgerFloor,
  LedgerGraph, LedgerHead, LedgerPosition, LedgerScope, SignedLedgerHead } from '../src/files/file-ledger/contract.js';
import { createFileLedgerVerifier } from '../src/files/file-ledger/verifier.js';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import type { WitnessGenerationBinding } from '../src/infrastructure/cloud-witness/types.js';
import type { TechnicalEvent } from '../src/runtime/safe-logger.js';

const CLOUD_WITNESS_ENDPOINT = 'https://storage.yandexcloud.net';
const CLOUD_WITNESS_REGION = 'ru-central1';

// ---------------------------------------------------------------------------
// The S3 stand
// ---------------------------------------------------------------------------

interface StandState {
  readonly objects: Map<string, Buffer>;
  failStatus: number | undefined;
  requests: number;
}

function startStand(): Promise<{ server: Server; endpoint: string; state: StandState }> {
  const state: StandState = { objects: new Map(), failStatus: undefined, requests: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    state.requests += 1;
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) { chunks.push(Buffer.from(chunk as Uint8Array)); }
      const body = Buffer.concat(chunks);
      if (state.failStatus !== undefined) { res.statusCode = state.failStatus; res.end(); return; }
      const url = new URL(req.url ?? '/', 'http://stand');
      const segments = url.pathname.replace(/^\//, '').split('/');
      segments.shift();
      const key = segments.join('/');
      if (req.method === 'PUT') {
        if (req.headers['if-none-match'] === '*' && state.objects.has(key)) { res.statusCode = 412; res.end(); return; }
        state.objects.set(key, body);
        res.statusCode = 200; res.end(); return;
      }
      const stored = state.objects.get(key);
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

const KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const BINDING: WitnessGenerationBinding = Object.freeze({ generation: 3,
  profileRevisionId: '00000000-0000-4000-8000-0000000000aa', profileCode: 'YANDEX_CLOUD',
  bucket: 'fixlevelup-witness', keyPrefix: 'witness' });

function recordingLogger(): { readonly events: TechnicalEvent[]; readonly logger: WitnessLogger } {
  const events: TechnicalEvent[] = [];
  return { events, logger: { event: (event: TechnicalEvent) => { events.push(event); } } };
}

interface Harness {
  readonly writer: WitnessContourWriter;
  readonly config: ReturnType<typeof validateCloudWitnessConfig>;
  readonly client: ReturnType<typeof createWitnessS3Client>;
  readonly state: StandState;
  setActive(binding: WitnessGenerationBinding | undefined): void;
  close(): Promise<void>;
}

async function harness(source?: ActiveBindingSource): Promise<Harness> {
  const stand = await startStand();
  const config = validateCloudWitnessConfig({
    mode: 'local-synthetic-witness', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2', maxResponseBodyBytes: 1_048_576,
    connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000, socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
    bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness', keyPrefix: 'witness',
      secretRef: 'env:cw_yc_main' }],
    manifestPublicKey: KEYS.publicKey, manifestPrivateKey: KEYS.privateKey,
    endpointOverride: { endpoint: stand.endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
  });
  const client = createWitnessS3Client(config, transportTarget(config, CLOUD_WITNESS_ENDPOINT,
    CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
  let active: WitnessGenerationBinding | undefined = BINDING;
  // A caller can supply a scripted source, which is how the generation fence is driven: the
  // active binding must be able to move BETWEEN two reads of one allocation.
  const bindingSource: ActiveBindingSource = source ?? { active: () => Promise.resolve(active) };
  const writer = new WitnessContourWriter(config, bindingSource, () => client, recordingLogger().logger);
  return {
    writer, config, client, state: stand.state,
    setActive: (binding) => { active = binding; },
    close: () => new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }),
  };
}

// ---------------------------------------------------------------------------
// §2.2 · RevocationJournalPort
// ---------------------------------------------------------------------------

describe('contour 1 · RevocationJournalPort dual-write', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  it('acknowledges prepare only after the cloud PREPARE object is confirmed', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    const receipt = await journal.prepare({ correlationId: 'c1', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' });
    expect(receipt.prepareLsn).toBe(1);
    expect(h.state.objects.has('witness/gen-000003/revocation/000000000001-PREPARE.json')).toBe(true);
  });

  it('writes the COMMIT to the prepare-time generation even after a profile switch', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    await journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
      fenceKind: 'REVOKED', fenceValue: 'v1' });
    // The active generation moves on between prepare and commit.
    h.setActive({ ...BINDING, generation: 4 });
    await journal.commit('c1', 'tx-1');
    const commitKey = [...h.state.objects.keys()].find((key) => key.endsWith('-c1-COMMIT.json'));
    expect(commitKey).toBe('witness/gen-000003/revocation/000000000001-c1-COMMIT.json');
  });

  it('keeps the PREPARE key free of the correlation id', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    await journal.prepare({ correlationId: 'first', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' });
    const keys = [...h.state.objects.keys()].filter((key) => key.includes('-PREPARE.json'));
    expect(keys).toEqual(['witness/gen-000003/revocation/000000000001-PREPARE.json']);
    expect(keys[0]).not.toContain('first');
  });

  it('refuses the whole prepare with DEPENDENCY_UNAVAILABLE when the cloud fails', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    h.state.failStatus = 503;
    await expect(journal.prepare({ correlationId: 'c1', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('catches up the unconfirmed PREPARE before handing out the next prepareLsn', async () => {
    const store = new MemoryRevocationStore();
    const journal = new WitnessRevocationJournal(h.writer, store);
    h.state.failStatus = 503;
    await expect(journal.prepare({ correlationId: 'c1', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    // The local record survives the cloud failure.
    const local = await store.load();
    expect(local).toHaveLength(1);
    expect(local[0]?.prepareSynced).toBe(false);
    // The cloud recovers: the next prepare must first re-write LSN 1, so S3 has no gap.
    h.state.failStatus = undefined;
    const second = await journal.prepare({ correlationId: 'c2', scopeKind: 'CONSENT', scopeId: 's2',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v2' });
    expect(second.prepareLsn).toBe(2);
    expect(h.state.objects.has('witness/gen-000003/revocation/000000000001-PREPARE.json')).toBe(true);
    expect(h.state.objects.has('witness/gen-000003/revocation/000000000002-PREPARE.json')).toBe(true);
  });

  it('keeps the local COMMIT when cloud publication fails and prevents a later ABORT', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    await journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
      fenceKind: 'REVOKED', fenceValue: 'v1' });
    h.state.failStatus = 503;
    await expect(journal.commit('c1', 'tx-1')).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(await journal.readAll(10)).toMatchObject([{ state: 'COMMITTED', localTxid: 'tx-1' }]);
    h.state.failStatus = undefined;
    // The entry is COMMITTED locally, so a post-commit abort is a no-op, never an ABORTED row.
    await journal.abort('c1');
    const entries = await journal.readAll(10);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.state).toBe('COMMITTED');
    expect([...h.state.objects.keys()].some((key) => key.endsWith('-ABORT.json'))).toBe(false);
  });

  it('reports a confirmed high watermark only over a fully synced chain', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    await journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
      fenceKind: 'REVOKED', fenceValue: 'v1' });
    await journal.commit('c1', 'tx-1');
    expect(await journal.confirmedHighWatermark()).toEqual({ highWatermark: 1, attestedAfterRestore: true });
  });

  it('durably records a later commit even when an earlier terminal publication is unavailable', async () => {
    const store = new MemoryRevocationStore();
    const journal = new WitnessRevocationJournal(h.writer, store);
    await journal.prepare({ correlationId: 'c1', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' });
    await journal.prepare({ correlationId: 'c2', scopeKind: 'CONSENT', scopeId: 's2',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v2' });

    h.state.failStatus = 503;
    await expect(journal.commit('c1', 'tx-1')).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    await expect(journal.commit('c2', 'tx-2')).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(await store.load()).toMatchObject([
      { state: 'COMMITTED', localTxid: 'tx-1', decisionSynced: false },
      { state: 'COMMITTED', localTxid: 'tx-2', decisionSynced: false },
    ]);

    h.state.failStatus = undefined;
    const restarted = new WitnessRevocationJournal(h.writer, store);
    expect(await restarted.confirmedHighWatermark()).toEqual({ highWatermark: 2, attestedAfterRestore: true });
    expect([...h.state.objects.keys()].filter((key) => key.endsWith('-COMMIT.json'))).toEqual([
      'witness/gen-000003/revocation/000000000001-c1-COMMIT.json',
      'witness/gen-000003/revocation/000000000002-c2-COMMIT.json',
    ]);
  });

  it('refuses every live write while the seed placeholder is active', async () => {
    h.setActive({ ...BINDING, profileRevisionId: '00000000-0000-4000-8000-000000000431' });
    const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
    await expect(journal.prepare({ correlationId: 'c1', scopeKind: 'CONSENT', scopeId: 's1',
      fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §2.3 · FileLedger + DurableFloorStore
// ---------------------------------------------------------------------------

/** A minimal in-memory PG-shaped ledger, enough to prove the composition. */
class FakeLedger implements FileLedger {
  private readonly events = new Map<string, LedgerEvent[]>();
  private seq = 0n;

  private key(scope: LedgerScope): string { return `${scope.namespace}/${scope.incarnation}`; }

  append(graph: LedgerGraph): Promise<LedgerPosition> {
    const list = this.events.get(this.key(graph)) ?? [];
    const existing = list.find((entry) => entry.graph.eventId === graph.eventId);
    if (existing !== undefined) {
      return Promise.resolve({ seq: existing.seq, hash: existing.hash });
    }
    this.seq += 1n;
    const previousHash = list.at(-1)?.hash ?? '0'.repeat(64);
    // LedgerGraph carries bigint fields, so the fake hashes a JSON-safe projection.
    const hash = canonicalSha256({ graph: JSON.parse(JSON.stringify(graph, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value)) as unknown, seq: this.seq.toString(), previousHash });
    list.push({ seq: this.seq, hash, previousHash, graph });
    this.events.set(this.key(graph), list);
    return Promise.resolve({ seq: this.seq, hash });
  }

  getHead(scope: LedgerScope, challenge: string): Promise<SignedLedgerHead> {
    const list = this.events.get(this.key(scope)) ?? [];
    const last = list.at(-1);
    return Promise.resolve({ ...scope, seq: last?.seq ?? 0n, hash: last?.hash ?? '0'.repeat(64),
      v: 1 as const, challenge, signature: 'sig' });
  }

  getEvents(scope: LedgerScope, afterSeq: bigint, throughSeq: bigint): Promise<readonly LedgerEvent[]> {
    return Promise.resolve((this.events.get(this.key(scope)) ?? [])
      .filter((event) => event.seq > afterSeq && event.seq <= throughSeq));
  }

  fenceLedgerWriter(scope: LedgerScope, nextEpoch: bigint): Promise<LedgerHead> {
    const list = this.events.get(this.key(scope)) ?? [];
    const last = list.at(-1);
    return Promise.resolve({ ...scope, writerEpoch: nextEpoch, seq: last?.seq ?? 0n,
      hash: last?.hash ?? '0'.repeat(64) });
  }
}

class FakeFloor implements DurableFloorStore {
  private floor: LedgerFloor | undefined;
  constructor(initial?: LedgerFloor) { this.floor = initial; }
  read(): Promise<LedgerFloor> {
    if (this.floor === undefined) { return Promise.reject(new FileLedgerError('LEDGER_UNAVAILABLE')); }
    return Promise.resolve(this.floor);
  }
  compareAndPin(expected: LedgerFloor, next: LedgerFloor): Promise<boolean> {
    // Ledger values carry BigInt, which has no canonical JSON form: compare structurally.
    if (this.floor === undefined || !sameFloor(this.floor, expected)) { return Promise.resolve(false); }
    this.floor = next;
    return Promise.resolve(true);
  }
  advance(floor: LedgerFloor): void { this.floor = floor; }
}

/** Structural floor equality: seq/writerEpoch are bigint, so JSON comparison cannot work. */
function sameFloor(left: LedgerFloor, right: LedgerFloor): boolean {
  return left.namespace === right.namespace && left.incarnation === right.incarnation
    && left.writerEpoch === right.writerEpoch && left.seq === right.seq && left.hash === right.hash
    && left.keySha256 === right.keySha256;
}

const SCOPE: LedgerScope = Object.freeze({ namespace: 'client-files', incarnation: 'inc-1', writerEpoch: 1n });
const GRAPH: LedgerGraph = Object.freeze({ ...SCOPE, eventId: 'e1', intentId: 'i1', accessEpoch: 1n,
  items: [{ kind: 'RAW' as const, attemptId: 'a1', target: { endpoint: 'http://127.0.0.1:3900',
    bucket: 'b', region: 'r' }, objectKey: 'k1', writeProof: 'VERIFIED_SETTLED' as const }] });
const FLOOR: LedgerFloor = Object.freeze({ ...SCOPE, seq: 1n, hash: 'h1', keySha256: 'k'.repeat(64) });

describe('contour 2 · FileLedger and DurableFloorStore dual-write', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  it('writes the EVENT object with the predecessor hash before returning the position', async () => {
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
    const first = await ledger.append(GRAPH);
    expect(first.seq).toBe(1n);
    const key = [...h.state.objects.keys()].find((name) => name.endsWith('-EVENT.json'));
    expect(key).toContain('gen-000003/file-ledger/client-files/inc-1/ep-000000000001-seq-000000000001-EVENT.json');
    const stored = JSON.parse(h.state.objects.get(key ?? '')?.toString('utf8') ?? '{}') as {
      contour: string; payload: { previousHash: string | null; eventId: string } };
    expect(stored.contour).toBe('file-ledger');
    // The first event chains to the all-zero genesis hash of the ledger namespace.
    expect(stored.payload.previousHash).toBe('0'.repeat(64));
    expect(stored.payload.eventId).toBe('e1');
  });

  it('reads previousHash from the predecessor event for the second append', async () => {
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
    const first = await ledger.append(GRAPH);
    await ledger.append({ ...GRAPH, eventId: 'e2' });
    const second = [...h.state.objects.keys()].find((name) => name.includes('seq-000000000002-EVENT'));
    const stored = JSON.parse(h.state.objects.get(second ?? '')?.toString('utf8') ?? '{}') as {
      payload: { previousHash: string | null } };
    expect(stored.payload.previousHash).toBe(first.hash);
  });

  it('refuses the append with LEDGER_UNAVAILABLE when the cloud fails', async () => {
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
    h.state.failStatus = 503;
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });

  it('refuses the append while the seed placeholder is active', async () => {
    h.setActive({ ...BINDING, profileRevisionId: '00000000-0000-4000-8000-000000000431' });
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });

  it('writes an EPOCH_FENCE object after the local fence', async () => {
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
    await ledger.fenceLedgerWriter(SCOPE, 2n, 'RESTORE');
    const key = [...h.state.objects.keys()].find((name) => name.endsWith('-EPOCH_FENCE.json'));
    expect(key).toContain('ep-000000000002-');
  });

  it('does not republish a duplicate EVENT on idempotent append retry across a generation switch, and denies rolled-back getHead', async () => {
    const local = new FakeLedger();
    const ledger = new WitnessFileLedger(h.writer, local);
    const first = await ledger.append(GRAPH);
    h.setActive({ ...BINDING, generation: 4 });
    // Retrying the same eventId after a generation switch returns the committed position without
    // writing a second EVENT object into generation 4.
    await expect(ledger.append(GRAPH)).resolves.toEqual(first);
    const eventKeys = [...h.state.objects.keys()].filter((name) => name.endsWith('-EVENT.json'));
    expect(eventKeys).toHaveLength(1);
    const merged = {
      contour: () => Promise.resolve([...h.state.objects.entries()].map(([fullKey, bytes]) => {
        const key = fullKey.slice('fixlevelup-witness/'.length);
        const value = JSON.parse(bytes.toString('utf8')) as { generation: number; sha256: string };
        return { generation: value.generation, contour: 'file-ledger' as const, key, value, sha256: value.sha256 };
      })),
    };
    const syncedReader = new WitnessFileLedger(h.writer, local, new MemoryPendingLedgerStore(), merged);
    await expect(syncedReader.getHead(SCOPE, 'a'.repeat(64))).resolves.toMatchObject({ seq: 1n });
    // A rolled-back local file_ledger (seq 0 < witnessed headSeq 1) must fail closed with LEDGER_DENIED.
    const rolledBackReader = new WitnessFileLedger(h.writer, new FakeLedger(), new MemoryPendingLedgerStore(), merged);
    await expect(rolledBackReader.getHead(SCOPE, 'a'.repeat(64))).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
    // An unconfirmed local tail (seq 2 > witnessed headSeq 1) must also fail closed with LEDGER_DENIED.
    await local.append({ ...GRAPH, eventId: 'e-tail-2', intentId: 'i-tail-2' });
    await expect(syncedReader.getHead(SCOPE, 'a'.repeat(64))).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
    await expect(syncedReader.getEvents(SCOPE, 0n, 2n)).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
    // A definite local rejection (LEDGER_CONFLICT) cleans up its write-ahead intent instead of wedging pending-ledger.jsonl.
    const rejectingPending = new MemoryPendingLedgerStore();
    const conflictLocal = new FakeLedger();
    conflictLocal.fenceLedgerWriter = () => Promise.reject(new FileLedgerError('LEDGER_CONFLICT'));
    const conflictLedger = new WitnessFileLedger(h.writer, conflictLocal, rejectingPending);
    await expect(conflictLedger.fenceLedgerWriter(SCOPE, 2n, 'role')).rejects.toMatchObject({ code: 'LEDGER_CONFLICT' });
    expect(await rejectingPending.load()).toEqual([]);
  });

  it('writes the pinned floor on a successful compareAndPin', async () => {
    const expected: LedgerFloor = { ...FLOOR, seq: 0n, hash: '0'.repeat(64) };
    const next: LedgerFloor = { ...FLOOR, seq: 1n };
    const floor = new FakeFloor({ ...expected });
    const witness = new WitnessFloorStore(h.writer, floor);

    expect(await witness.compareAndPin(expected, next)).toBe(true);
    expect([...h.state.objects.keys()].some((key) => key.includes('/file-floor/'))).toBe(true);
  });

  it('confirms the cloud floor even in the false branch (already-advanced local floor)', async () => {
    const floor = new FakeFloor({ ...FLOOR, seq: 5n });
    const witness = new WitnessFloorStore(h.writer, floor);
    expect(await witness.compareAndPin(FLOOR, { ...FLOOR, seq: 6n })).toBe(false);
    // The cloud object is still written, so a local floor ahead of the cloud chain catches up.
    expect([...h.state.objects.keys()].some((key) => key.includes('seq-000000000005'))).toBe(true);
  });

  it('refuses contradictory historical floor pins even when a higher pin was read first', async () => {
    const genesis: LedgerFloor = { ...FLOOR, seq: 0n, hash: '0'.repeat(64), keySha256: 'a'.repeat(64) };
    const first = { ...genesis, seq: 1n, hash: '1'.repeat(64) };
    const latest = { ...genesis, seq: 2n, hash: '2'.repeat(64) };
    const writer = new WitnessFloorStore(h.writer, new FakeFloor(genesis));
    await writer.compareAndPin(genesis, first);
    await writer.compareAndPin(first, latest);

    h.setActive({ ...BINDING, generation: 4 });
    const rolledBackWriter = new WitnessFloorStore(h.writer, new FakeFloor(genesis));
    await rolledBackWriter.compareAndPin(genesis, { ...first, hash: '3'.repeat(64) });
    const merged = {
      contour: () => Promise.resolve([...h.state.objects.entries()].map(([key, bytes]) => {
        const value = JSON.parse(bytes.toString('utf8')) as { generation: number; sha256: string };
        return { generation: value.generation, contour: 'file-floor' as const, key, value, sha256: value.sha256 };
      })),
    };
    const reader = new WitnessFloorStore(h.writer, new FakeFloor(genesis), new MemoryPendingLedgerStore(), merged);
    await expect(reader.read(genesis.namespace)).rejects.toMatchObject({ code: 'LEDGER_DENIED' });
  });

  it('refuses the pin with LEDGER_UNAVAILABLE when the cloud fails', async () => {
    const witness = new WitnessFloorStore(h.writer, new FakeFloor(FLOOR));
    h.state.failStatus = 503;
    await expect(witness.compareAndPin(FLOOR, { ...FLOOR, seq: 2n }))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });

  it('delegates both verifyMembership and verifyLineage to the ordinary verifier', async () => {
    const inner: FileLedgerVerifier = createFileLedgerVerifier({ ledger: new FakeLedger(),
      signerPublicKey: createPublicKey(KEYS.publicKey), floor: new FakeFloor(FLOOR),
      limits: { maxItems: 8, maxProofEvents: 8 } });
    const witness = new WitnessFileLedgerVerifier(inner);
    // A receipt the ordinary verifier never issued is refused by the delegated call.
    await expect(witness.verifyMembership(GRAPH, 1n)).rejects.toBeInstanceOf(FileLedgerError);
    // `verifyLineage` is delegated too, so the SIGNED head challenge is genuinely verified —
    // a hand-written walker would have accepted an unauthenticated head.
    await expect(witness.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: '0'.repeat(64) }))
      .rejects.toBeInstanceOf(FileLedgerError);
  });

  it('turns a non-FileLedgerError transport failure into LEDGER_UNAVAILABLE', async () => {
    // A dependency failure (S3 timeout) is not a denial: `rescrubFileRestore` must be able to
    // tell "the witness is unreachable" from "the ledger was tampered with".
    const inner: FileLedgerVerifier = {
      verifyMembership: () => Promise.reject(new Error('unused')),
      verifyLineage: () => Promise.reject(new Error('transport down')),
    };
    const witness = new WitnessFileLedgerVerifier(inner);
    await expect(witness.verifyLineage(SCOPE, { ...SCOPE, seq: 0n, hash: '0'.repeat(64) }))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });
});

// ---------------------------------------------------------------------------
// §2.4 · ClientFileLedgerPort
// ---------------------------------------------------------------------------

describe('contour 3 · ClientFileLedgerPort dual-write', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  it('writes the deletion event with a global seq and a chained previousHash', async () => {
    const ledger = new WitnessClientFileLedger(h.writer, new MemoryClientFileStore());
    expect((await ledger.currentHead()).confirmedGeneration).toBe(1);
    await expect(new WitnessRevocationJournal(h.writer, new MemoryRevocationStore()).prepare({
      correlationId: 'bad/key', scopeKind: 'CONSENT', scopeId: 's1', fenceKind: 'CONSENT_WITHDRAWN', fenceValue: 'v1',
    })).rejects.toBeInstanceOf(TypeError);
    const first = await ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1',
      items: [{ attemptKind: 'RAW', attemptId: 'a1', objectKey: 'k1' }] });
    expect(first.seq).toBe(1);
    const second = await ledger.appendDeletionEvent({ eventId: 'e2', intentId: 'i2',
      items: [{ attemptKind: 'SANITIZED', attemptId: 'a2', objectKey: 'k2' }] });
    expect(second.seq).toBe(2);
    const head = await ledger.currentHead();
    expect(head.headSeq).toBe(2);
    expect(head.attestedAfterRestore).toBe(true);
    expect(await ledger.verifyLineage()).toEqual({ continuous: true, headSeq: 2, headHash: second.hash });
  });

  it('refuses the event with DEPENDENCY_UNAVAILABLE when the cloud fails', async () => {
    const ledger = new WitnessClientFileLedger(h.writer, new MemoryClientFileStore());
    h.state.failStatus = 503;
    await expect(ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1',
      items: [{ attemptKind: 'RAW', attemptId: 'a1', objectKey: 'k1' }] }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  });

  it('catches up an unconfirmed event before allocating the next seq', async () => {
    const store = new MemoryClientFileStore();
    const ledger = new WitnessClientFileLedger(h.writer, store);
    h.state.failStatus = 503;
    await expect(ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1',
      items: [{ attemptKind: 'RAW', attemptId: 'a1', objectKey: 'k1' }] }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    h.state.failStatus = undefined;
    const second = await ledger.appendDeletionEvent({ eventId: 'e2', intentId: 'i2',
      items: [{ attemptKind: 'RAW', attemptId: 'a2', objectKey: 'k2' }] });
    expect(second.seq).toBe(2);
    // Both events are in the cloud: the chain has no gap.
    const keys = [...h.state.objects.keys()].filter((key) => key.includes('/client-files/'));
    expect(keys.some((key) => key.endsWith('-seq-000000000001.json'))).toBe(true);
    expect(keys.some((key) => key.endsWith('-seq-000000000002.json'))).toBe(true);
  });

  it('reports a non-continuous lineage as continuous: false instead of throwing', async () => {
    const store = new MemoryClientFileStore();
    await store.save([{ seq: 2, eventId: 'e2', intentId: 'i2', items: [], hash: 'h2', previousHash: 'h1',
      confirmedGeneration: 3, profileGeneration: 3, binding: BINDING, synced: true }]);
    const ledger = new WitnessClientFileLedger(h.writer, store);
    const lineage = await ledger.verifyLineage();
    expect(lineage.continuous).toBe(false);
  });

  it('returns the deletion events up to the requested sequence', async () => {
    const ledger = new WitnessClientFileLedger(h.writer, new MemoryClientFileStore());
    const items = [{ attemptKind: 'RAW' as const, attemptId: 'a1', objectKey: 'k1' },
      { attemptKind: 'SANITIZED' as const, attemptId: 'a2', objectKey: 'k2' }];
    const first = await ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1', items });
    await expect(ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1', items: [...items].reverse() }))
      .resolves.toEqual(first);
    await expect(ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1', items: [] }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    await ledger.appendDeletionEvent({ eventId: 'e2', intentId: 'i2', items: [] });
    const events = await ledger.readDeletionEvents(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.eventId).toBe('e1');
  });
});

// ---------------------------------------------------------------------------
// §2.2(2) · STORE-03 · the DOMAIN chain hash of the cloud revocation contour
// ---------------------------------------------------------------------------

describe('the cloud revocation chain links to the DOMAIN envelope digest (STORE-03)', () => {
  const REVISION = '00000000-0000-4000-8000-0000000000aa';
  const prefixOf = (generation: number): string =>
    `witness/gen-${String(generation).padStart(6, '0')}/revocation/`;
  const leafOf = (lsn: number): string => String(lsn).padStart(12, '0');

  function prepareRecord(lsn: number, previousHash: string | null, options: {
    readonly correlationId?: string; readonly generation?: number;
  } = {}): RevocationContourRecord {
    const generation = options.generation ?? BINDING.generation;
    const correlationId = options.correlationId ?? `c${String(lsn)}`;
    const payload = { prepareLsn: lsn, correlationId, scopeKind: 'MEMBERSHIP', scopeId: 's1',
      auxRequestId: null, fenceKind: 'REVOKED', fenceValue: 'v1', state: 'PREPARED',
      generation, profileRevisionId: REVISION };
    return { generation, contour: 'revocation', key: `${prefixOf(generation)}${leafOf(lsn)}-PREPARE.json`,
      value: witnessEnvelope('revocation', 'YANDEX_CLOUD', generation, lsn, previousHash, payload) };
  }

  function terminalRecord(lsn: number, previousHash: string, state: 'COMMITTED' | 'ABORTED', options: {
    readonly correlationId?: string; readonly generation?: number;
  } = {}): RevocationContourRecord {
    const generation = options.generation ?? BINDING.generation;
    const correlationId = options.correlationId ?? `c${String(lsn)}`;
    const suffix = state === 'COMMITTED' ? 'COMMIT' : 'ABORT';
    const payload = { prepareLsn: lsn, correlationId, state,
      localTxid: state === 'COMMITTED' ? 'tx-1' : null, generation, profileRevisionId: REVISION };
    return { generation, contour: 'revocation',
      key: `${prefixOf(generation)}${leafOf(lsn)}-${correlationId}-${suffix}.json`,
      value: witnessEnvelope('revocation', 'YANDEX_CLOUD', generation, lsn, previousHash, payload) };
  }

  /** The envelope's own `sha256`: the value every link of the chain must name. */
  function domainDigest(record: RevocationContourRecord): string {
    const envelope = record.value as { sha256: string };
    return envelope.sha256;
  }

  it('accepts a chain whose links name the PREVIOUS envelope digest', () => {
    const first = prepareRecord(1, null);
    const second = prepareRecord(2, domainDigest(first));
    const entries = verifyRevocationContour([first, second,
      terminalRecord(1, domainDigest(first), 'COMMITTED')]);
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.prepareLsn)).toEqual([1, 2]);
    expect(entries[0]?.state).toBe('COMMITTED');
    expect(entries[0]?.localTxid).toBe('tx-1');
    expect(entries[1]?.state).toBe('PREPARED');
  });

  it('ignores the OUTER object digest and never uses it as a chain link', () => {
    // `readWitnessObject` also returns a digest of the whole stored object. The chain is defined
    // over the envelope field, so an outer digest that differs from it must change nothing —
    // comparing against the whole-object hash is exactly the bug that made every chain from the
    // second PREPARE on unverifiable.
    const first = prepareRecord(1, null);
    const withOuterDigest = { ...first, sha256: canonicalSha256(first.value) } as RevocationContourRecord;
    const entries = verifyRevocationContour([withOuterDigest,
      prepareRecord(2, domainDigest(first))]);
    expect(entries).toHaveLength(2);
  });

  it('refuses a link that names the whole-object digest instead of the envelope digest', () => {
    const first = prepareRecord(1, null);
    expect(() => verifyRevocationContour([first, prepareRecord(2, canonicalSha256(first.value))]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  });

  it('refuses a broken link, a gap, and LSN 1 that does not start the chain', () => {
    expect(() => verifyRevocationContour([prepareRecord(1, 'a'.repeat(64))]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    expect(() => verifyRevocationContour([prepareRecord(1, null), prepareRecord(3, null)]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    const first = prepareRecord(1, null);
    expect(() => verifyRevocationContour([first, prepareRecord(2, 'b'.repeat(64))]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  });

  it('refuses a duplicated prepareLsn or correlationId', () => {
    const first = prepareRecord(1, null);
    // Two writers on one slot: the second record has a different correlation but the same LSN.
    expect(() => verifyRevocationContour([first, prepareRecord(1, null, { correlationId: 'other' })]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    // One correlation reused on another slot would replay two different decisions.
    expect(() => verifyRevocationContour([first,
      prepareRecord(2, domainDigest(first), { correlationId: 'c1' })]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  });

  it('refuses an orphan, a duplicated and a mismatched terminal', () => {
    const first = prepareRecord(1, null);
    // A terminal without its PREPARE is an orphan: nothing it names exists.
    expect(() => verifyRevocationContour([terminalRecord(1, domainDigest(first), 'COMMITTED')]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    // A terminal linking to a digest that is not ITS OWN PREPARE.
    expect(() => verifyRevocationContour([first, terminalRecord(1, 'c'.repeat(64), 'COMMITTED')]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    // Two decisions for one correlation.
    expect(() => verifyRevocationContour([first,
      terminalRecord(1, domainDigest(first), 'COMMITTED'),
      terminalRecord(1, domainDigest(first), 'ABORTED')]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    // A terminal recorded in another generation than the PREPARE it links to.
    expect(() => verifyRevocationContour([first,
      terminalRecord(1, domainDigest(first), 'COMMITTED', { generation: BINDING.generation + 1 })]))
      .toThrow('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  });
});

// ---------------------------------------------------------------------------
// §2.3(1) · STORE-04 · write-ahead intents and exact-byte recovery
// ---------------------------------------------------------------------------

describe('a crashed local append is republished with the exact bytes in its ORIGINAL generation (STORE-04)', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  /** A ledger that commits locally and then dies: the crash window STORE-04 closes. */
  class CrashAfterAppendLedger extends FakeLedger {
    private crashOnce = true;
    override async append(graph: LedgerGraph): Promise<LedgerPosition> {
      const position = await super.append(graph);
      if (this.crashOnce) {
        this.crashOnce = false;
        throw new Error('process died after the PostgreSQL commit');
      }
      return position;
    }
  }

  it('repairs the crash window from the local ledger, in the generation of the intent', async () => {
    const local = new CrashAfterAppendLedger();
    const pending = new MemoryPendingLedgerStore();
    const ledger = new WitnessFileLedger(h.writer, local, pending);
    await expect(ledger.append(GRAPH)).rejects.toThrow('process died after the PostgreSQL commit');
    // The local fact survived and the durable record is the WRITE-AHEAD INTENT (not a
    // publication): the publication was never computed because the crash happened before it.
    const [intent] = await pending.load();
    expect(intent).toMatchObject({ kind: 'file-ledger-append', eventId: 'e1', intentId: 'i1', baseSeq: '0' });
    expect(h.state.objects.size).toBe(0);
    // The profile is switched BEFORE the repair: the repair must still target generation 3.
    h.setActive({ ...BINDING, generation: 4 });
    const second = await ledger.append({ ...GRAPH, eventId: 'e2', intentId: 'i2' });
    expect(second.seq).toBe(2n);
    const repaired = 'witness/gen-000003/file-ledger/client-files/inc-1'
      + '/ep-000000000001-seq-000000000001-EVENT.json';
    const fresh = 'witness/gen-000004/file-ledger/client-files/inc-1'
      + '/ep-000000000001-seq-000000000002-EVENT.json';
    expect(h.state.objects.has(repaired)).toBe(true);
    expect(h.state.objects.has(fresh)).toBe(true);
    // EXACT bytes: the repaired object is the canonical envelope of the LOCAL event, with the
    // ORIGINAL binding's generation in the payload — not a re-derivation from the new one.
    const [event] = await local.getEvents(SCOPE, 0n, 1n);
    if (event === undefined) { throw new Error('Missing local event'); }
    const expected = canonicalJson(witnessEnvelope('file-ledger', 'YANDEX_CLOUD', 3, 1, event.previousHash, {
      namespace: SCOPE.namespace, incarnation: SCOPE.incarnation, writerEpoch: SCOPE.writerEpoch.toString(),
      seq: event.seq.toString(), hash: event.hash, previousHash: event.previousHash,
      eventId: event.graph.eventId, intentId: event.graph.intentId,
      accessEpoch: event.graph.accessEpoch.toString(),
      items: [{ kind: 'RAW', attemptId: 'a1', objectKey: 'k1',
        target: { endpoint: 'http://127.0.0.1:3900', bucket: 'b', region: 'r' },
        writeProof: 'VERIFIED_SETTLED' }],
      generation: 3,
    }));
    expect(h.state.objects.get(repaired)?.toString('utf8')).toBe(expected);
    // The queue is fully drained: nothing is left for a later attempt.
    expect(await pending.load()).toEqual([]);
  });

  it('keeps the failing record and never drops it across repeated outages', async () => {
    const pending = new MemoryPendingLedgerStore();
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger(), pending);
    h.state.failStatus = 503;
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(await pending.load()).toHaveLength(1);
    // A second attempt retries the SAME publication and fails again: the record survives, so a
    // long outage can never discard the backlog.
    await expect(ledger.append({ ...GRAPH, eventId: 'e2', intentId: 'i2' }))
      .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(await pending.load()).toHaveLength(1);
    // The cloud recovers: the backlog is published BEFORE the next allocation, so no gap exists.
    h.state.failStatus = undefined;
    await ledger.append({ ...GRAPH, eventId: 'e2', intentId: 'i2' });
    expect(await pending.load()).toEqual([]);
    const keys = [...h.state.objects.keys()].filter((key) => key.includes('/file-ledger/'));
    expect(keys.some((key) => key.includes('seq-000000000001-EVENT'))).toBe(true);
    expect(keys.some((key) => key.includes('seq-000000000002-EVENT'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §5(2) · STORE-05 · the generation fence of NEW allocations
// ---------------------------------------------------------------------------

describe('a switch invalidates a binding captured before it (STORE-05)', () => {
  it('refuses a binding that is no longer the active one', async () => {
    const h = await harness();
    try {
      h.setActive({ ...BINDING, generation: BINDING.generation + 1 });
      await expect(h.writer.assertCurrent(BINDING))
        .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      // The same generation with another bucket is also a drift: a terminal write must never be
      // redirected into the bucket of a different revision.
      h.setActive(BINDING);
      await expect(h.writer.assertCurrent({ ...BINDING, bucket: 'other-bucket' }))
        .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      await expect(h.writer.assertCurrent(BINDING)).resolves.toBeUndefined();
    } finally { await h.close(); }
  });

  it('refuses a NEW prepare when the generation moves between the two binding reads', async () => {
    let reads = 0;
    const source: ActiveBindingSource = { active: () => {
      reads += 1;
      return Promise.resolve(reads === 1 ? BINDING : { ...BINDING, generation: BINDING.generation + 1 });
    } };
    const h = await harness(source);
    try {
      const store = new MemoryRevocationStore();
      const journal = new WitnessRevocationJournal(h.writer, store);
      await expect(journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
        fenceKind: 'REVOKED', fenceValue: 'v1' }))
        .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      // The fence runs BEFORE the durable local allocation: no LSN is left behind and no object
      // was written into the superseded generation.
      expect(await store.load()).toEqual([]);
      expect(h.state.objects.size).toBe(0);
    } finally { await h.close(); }
  });

  it('refuses the irreversible local append when the generation moved after the catch-up', async () => {
    // Reads 1 and 2 are `binding()`; read 3 is `assertCurrent`, immediately before the append.
    const answers: WitnessGenerationBinding[] = [BINDING, BINDING,
      { ...BINDING, generation: BINDING.generation + 1 }];
    let index = 0;
    const source: ActiveBindingSource = { active: () => {
      const answer = answers[index] ?? answers[answers.length - 1];
      index += 1;
      return Promise.resolve(answer);
    } };
    const h = await harness(source);
    try {
      const local = new FakeLedger();
      const ledger = new WitnessFileLedger(h.writer, local);
      await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
      // The fence is BEFORE the point of no return: the PostgreSQL append never happened.
      expect(await local.getEvents(SCOPE, 0n, 10n)).toEqual([]);
      expect(h.state.objects.size).toBe(0);
    } finally { await h.close(); }
  });

  it('writes a NEW prepare into the generation active at allocation time', async () => {
    const h = await harness();
    try {
      const journal = new WitnessRevocationJournal(h.writer, new MemoryRevocationStore());
      await journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
        fenceKind: 'REVOKED', fenceValue: 'v1' });
      h.setActive({ ...BINDING, generation: BINDING.generation + 1 });
      await journal.prepare({ correlationId: 'c2', scopeKind: 'MEMBERSHIP', scopeId: 's2',
        fenceKind: 'REVOKED', fenceValue: 'v2' });
      // The already-allocated LSN keeps its prepare-time generation; the new one follows the
      // switch. Fencing refuses a stale allocation, it does not freeze the contour.
      expect(h.state.objects.has('witness/gen-000003/revocation/000000000001-PREPARE.json')).toBe(true);
      expect(h.state.objects.has('witness/gen-000004/revocation/000000000002-PREPARE.json')).toBe(true);
    } finally { await h.close(); }
  });
});

// ---------------------------------------------------------------------------
// §2.2(1)/§2.3(1)/§2.4(1) · STORE-06 · the cross-process file lock
// ---------------------------------------------------------------------------

describe('the durable local stores serialize across instances (STORE-06)', () => {
  let directory: string;
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'p07-lock-')); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  /** A section that records how many callers are inside it at once. */
  function exclusiveProbe(): { readonly run: () => Promise<void>; readonly max: () => number } {
    let concurrent = 0;
    let max = 0;
    return {
      run: async (): Promise<void> => {
        concurrent += 1;
        max = Math.max(max, concurrent);
        await new Promise<void>((resolve) => { setTimeout(resolve, 25); });
        concurrent -= 1;
      },
      max: () => max,
    };
  }

  it('serializes two revocation stores that share one directory', async () => {
    // Two instances model two PROCESSES: the in-process queue is not shared, so only the lock
    // file can keep their read-modify-write sections apart.
    const first = new FileRevocationStore(directory);
    const second = new FileRevocationStore(directory);
    const probe = exclusiveProbe();
    await Promise.all([first.exclusive(probe.run), second.exclusive(probe.run)]);
    expect(probe.max()).toBe(1);
  });

  it('serializes two pending-ledger stores that share one directory', async () => {
    const first = new FilePendingLedgerStore(directory);
    const second = new FilePendingLedgerStore(directory);
    const probe = exclusiveProbe();
    await Promise.all([first.exclusive(probe.run), second.exclusive(probe.run)]);
    expect(probe.max()).toBe(1);
    // The queue still works afterwards, and both instances see the same file.
    await first.save([{ kind: 'file-ledger-append', binding: BINDING,
      scope: { namespace: 'n', incarnation: 'i', writerEpoch: '1' },
      eventId: 'e1', intentId: 'i1', baseSeq: '0' }]);
    expect(await second.load()).toHaveLength(1);
  });

  it('breaks a lock whose owner is provably dead on this host', async () => {
    const store = new FileRevocationStore(directory);
    // A real, already-exited process: its pid is provably dead, which is the ONLY proof that
    // may break a lock (a bare timeout must never do it).
    const dead = spawnSync(process.execPath, ['-e', '0']);
    expect(dead.error).toBeUndefined();
    expect(dead.pid).toBeGreaterThan(0);
    const lockPath = join(directory, 'revocation.jsonl.lock');
    await writeFile(lockPath, JSON.stringify({ v: 1, token: 'dead-owner', pid: dead.pid,
      host: hostname(), heartbeatAt: new Date(Date.now() - 120_000).toISOString() }), { mode: 0o600 });
    let ran = false;
    await store.exclusive(() => { ran = true; return Promise.resolve(); });
    expect(ran).toBe(true);
    // The broken lock is gone, so the next section starts immediately.
    await expect(readFile(lockPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never breaks the lock of a LIVE owner, even after the staleness window', async () => {
    const store = new FileRevocationStore(directory);
    const lockPath = join(directory, 'revocation.jsonl.lock');
    // This process is alive, so the lock is a live holder no matter how old its heartbeat is:
    // stealing it would let two writers allocate from the same snapshot.
    await writeFile(lockPath, JSON.stringify({ v: 1, token: 'live-owner', pid: process.pid,
      host: hostname(), heartbeatAt: new Date(Date.now() - 120_000).toISOString() }), { mode: 0o600 });
    let ran = false;
    const pending = store.exclusive(() => { ran = true; return Promise.resolve(); });
    const raced = await Promise.race([pending.then(() => 'acquired' as const),
      new Promise<'timeout'>((resolve) => { setTimeout(() => { resolve('timeout'); }, 250); })]);
    expect(raced).toBe('timeout');
    expect(ran).toBe(false);
    // The owner releases the lock: the waiter then proceeds instead of failing.
    await rm(lockPath, { force: true });
    await pending;
    expect(ran).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §2.1:54-55 · P2-N2/N3 · the closed DurableStoreError vocabulary
// ---------------------------------------------------------------------------

describe('the durable store refusal is translated into the contour vocabulary (P2-N2/N3)', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  /** A revocation store whose `load()` fails with the injected value. */
  class FailingRevocationLoad implements LocalRevocationStore {
    constructor(private readonly failure: () => Error) {}
    load(): Promise<readonly LocalRevocationEntry[]> { return Promise.reject(this.failure()); }
    save(): Promise<void> { return Promise.resolve(); }
    exclusive<R>(fn: () => Promise<R>): Promise<R> { return fn(); }
  }

  /** A client-file store whose `load()` fails with the injected value. */
  class FailingClientFileLoad implements LocalClientFileStore {
    constructor(private readonly failure: () => Error) {}
    load(): Promise<readonly LocalClientFileEntry[]> { return Promise.reject(this.failure()); }
    save(): Promise<void> { return Promise.resolve(); }
    exclusive<R>(fn: () => Promise<R>): Promise<R> { return fn(); }
  }

  /** A store whose CROSS-PROCESS lock section is already lost when the mutation starts. */
  class RefusingExclusiveRevocation implements LocalRevocationStore {
    constructor(private readonly failure: () => Error) {}
    load(): Promise<readonly LocalRevocationEntry[]> { return Promise.resolve([]); }
    save(): Promise<void> { return Promise.resolve(); }
    exclusive<R>(): Promise<R> { return Promise.reject(this.failure()); }
  }

  /** A pending-ledger store whose lock section is already lost. */
  class RefusingExclusivePending implements PendingLedgerStore {
    constructor(private readonly failure: () => Error) {}
    load(): Promise<readonly PendingLedgerRecord[]> { return Promise.resolve([]); }
    save(): Promise<void> { return Promise.resolve(); }
    exclusive<R>(): Promise<R> { return Promise.reject(this.failure()); }
  }

  it('maps a CORRUPT revocation journal to CLOUD_WITNESS_INTEGRITY_VIOLATION', async () => {
    const journal = new WitnessRevocationJournal(h.writer,
      new FailingRevocationLoad(() => new DurableStoreError('CORRUPT')));
    // A corrupt local journal is NOT a transient outage: retrying would replay a shortened
    // chain, so it is the closed INTEGRITY refusal, not `DEPENDENCY_UNAVAILABLE`.
    const failure = await journal.readAll(10).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  });

  it('maps a LOCKED or UNAVAILABLE revocation journal to DEPENDENCY_UNAVAILABLE', async () => {
    for (const code of ['LOCKED', 'UNAVAILABLE'] as const) {
      const journal = new WitnessRevocationJournal(h.writer,
        new FailingRevocationLoad(() => new DurableStoreError(code)));
      const failure = await journal.readAll(10).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CloudWitnessOperationError);
      expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
    }
  });

  it('translates a lost cross-process lock of the revocation journal through the mutation funnel', async () => {
    const journal = new WitnessRevocationJournal(h.writer,
      new RefusingExclusiveRevocation(() => new DurableStoreError('LOCKED')));
    await expect(journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP', scopeId: 's1',
      fenceKind: 'REVOKED', fenceValue: 'v1' }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    // Nothing reached the cloud: the lock was refused BEFORE the callback ran.
    expect(h.state.objects.size).toBe(0);
    // A CORRUPT journal is the integrity refusal even on the mutation path.
    const corrupt = new WitnessRevocationJournal(h.writer,
      new RefusingExclusiveRevocation(() => new DurableStoreError('CORRUPT')));
    await expect(corrupt.prepare({ correlationId: 'c2', scopeKind: 'MEMBERSHIP', scopeId: 's2',
      fenceKind: 'REVOKED', fenceValue: 'v2' }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });

  it('maps a CORRUPT client-file journal on every read path', async () => {
    const ledger = new WitnessClientFileLedger(h.writer,
      new FailingClientFileLoad(() => new DurableStoreError('CORRUPT')));
    for (const read of [
      () => ledger.currentHead(),
      () => ledger.verifyLineage(),
      () => ledger.readDeletionEvents(10),
    ]) {
      const failure = await read().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CloudWitnessOperationError);
      expect((failure as CloudWitnessOperationError).code).toBe('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
  });

  it('maps a LOCKED or UNAVAILABLE client-file journal to DEPENDENCY_UNAVAILABLE', async () => {
    for (const code of ['LOCKED', 'UNAVAILABLE'] as const) {
      const ledger = new WitnessClientFileLedger(h.writer,
        new FailingClientFileLoad(() => new DurableStoreError(code)));
      await expect(ledger.currentHead()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      await expect(ledger.verifyLineage()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      await expect(ledger.readDeletionEvents(10)).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    }
  });

  it('translates a lost client-file lock through the append funnel', async () => {
    const refusing = new WitnessClientFileLedger(h.writer, {
      load: () => Promise.resolve([]),
      save: () => Promise.resolve(),
      exclusive: <R>(): Promise<R> => Promise.reject(new DurableStoreError('LOCKED')),
    } satisfies LocalClientFileStore);
    await expect(refusing.appendDeletionEvent({ eventId: 'e1', intentId: 'i1', items: [] }))
      .rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });

  it('maps a durable-store refusal of the pending ledger to LEDGER_UNAVAILABLE', async () => {
    // The ledger/floor contours have no INTEGRITY code in their own vocabulary, so the pending
    // funnel's contract is the closed `LEDGER_UNAVAILABLE` for every store refusal.
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger(),
      new RefusingExclusivePending(() => new DurableStoreError('CORRUPT')));
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });

  it('does NOT mask a programming error thrown by a durable store (P2-N4)', async () => {
    const bug = new TypeError('bug');
    const journal = new WitnessRevocationJournal(h.writer, new FailingRevocationLoad(() => bug));
    // A `TypeError` is a defect in this process, not a dependency state: disguising it as
    // `CLOUD_WITNESS_INTEGRITY_VIOLATION` would hide the bug exactly where it is cheapest to fix.
    await expect(journal.readAll(10)).rejects.toBe(bug);
    const ledger = new WitnessClientFileLedger(h.writer, new FailingClientFileLoad(() => bug));
    await expect(ledger.currentHead()).rejects.toBe(bug);
    const pending = new WitnessFileLedger(h.writer, new FakeLedger(),
      new RefusingExclusivePending(() => bug));
    await expect(pending.append(GRAPH)).rejects.toBe(bug);
  });
});

// ---------------------------------------------------------------------------
// §2.1:54-55 · P2-N4 · a programming error is never disguised as a dependency refusal
// ---------------------------------------------------------------------------

describe('a programming error is never disguised as LEDGER_UNAVAILABLE (P2-N4)', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  /** A writer whose generation fence throws the injected value. */
  class ScriptedWriter extends WitnessContourWriter {
    constructor(config: Harness['config'], client: Harness['client'], private readonly failure: () => Error) {
      super(config, { active: () => Promise.resolve(BINDING) }, () => client);
    }
    override assertCurrent(): Promise<void> { return Promise.reject(this.failure()); }
  }

  /** A ledger whose signed head read throws the injected value. */
  class BuggyHeadLedger extends FakeLedger {
    constructor(private readonly failure: () => Error) { super(); }
    override getHead(): Promise<SignedLedgerHead> { return Promise.reject(this.failure()); }
  }

  it('propagates a TypeError from the writer fence unchanged', async () => {
    const bug = new TypeError('bug in assertCurrent');
    const writer = new ScriptedWriter(h.config, h.client, () => bug);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    // `LEDGER_UNAVAILABLE` would make an internal defect look like an S3 outage forever.
    await expect(ledger.append(GRAPH)).rejects.toBe(bug);
    expect(h.state.objects.size).toBe(0);
  });

  it('still maps a closed witness refusal of the writer fence to LEDGER_UNAVAILABLE', async () => {
    const writer = new ScriptedWriter(h.config, h.client,
      () => new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'));
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });

  it('propagates a TypeError from the binding source unchanged', async () => {
    const bug = new TypeError('bug in binding');
    const writer = new WitnessContourWriter(h.config,
      { active: () => Promise.reject(bug) }, () => h.client);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toBe(bug);
    // The floor store uses the same funnel.
    const floor = new WitnessFloorStore(writer, new FakeFloor(FLOOR));
    await expect(floor.compareAndPin(FLOOR, { ...FLOOR, seq: 2n })).rejects.toBe(bug);
  });

  it('still maps a closed witness refusal of the binding source to LEDGER_UNAVAILABLE', async () => {
    const writer = new WitnessContourWriter(h.config,
      { active: () => Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')) },
      () => h.client);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });

  it('propagates a TypeError from the local ledger read unchanged', async () => {
    const bug = new TypeError('bug in the local head read');
    const ledger = new WitnessFileLedger(h.writer, new BuggyHeadLedger(() => bug));
    // The local ledger's own `FileLedgerError` still passes through with its code.
    await expect(ledger.append(GRAPH)).rejects.toBe(bug);
    const unavailable = new WitnessFileLedger(h.writer,
      new BuggyHeadLedger(() => new FileLedgerError('LEDGER_UNAVAILABLE')));
    await expect(unavailable.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
  });
});

// ---------------------------------------------------------------------------
// N-1 · a RAW filesystem failure of the lock section is classified, not leaked
// ---------------------------------------------------------------------------

describe('a raw filesystem failure of the lock section is classified (N-1)', () => {
  let directory: string;
  /** A regular FILE used as if it were the store's directory: everything below it is ENOTDIR. */
  let blocked: string;
  let h: Harness;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'p07-fs-'));
    blocked = join(directory, 'blocked');
    // `mkdir(blocked)` and `writeFile(blocked/…)` now fail with a REAL fs error code, which is
    // exactly the condition that used to escape `exclusive()` unclassified.
    await writeFile(blocked, 'not a directory');
    h = await harness();
  });
  afterEach(async () => {
    await h.close();
    await rm(directory, { recursive: true, force: true });
  });

  /** The raw `code` the environment actually produces for one failing operation. */
  async function rawFailureCode(run: () => Promise<unknown>): Promise<string> {
    const failure = await run().then(() => undefined, (error: unknown) => error);
    if (!(failure instanceof Error)) { throw new Error('Expected an fs failure'); }
    const code = (failure as { code?: unknown }).code;
    if (typeof code !== 'string') { throw new Error('Expected an fs error code'); }
    return code;
  }

  it('exposes the REAL raw fs error this suite is classifying', async () => {
    // Documents the premise instead of assuming it: without the fix the store's lock section
    // let this exact code escape as a bare `Error`.
    const code = await rawFailureCode(() => mkdir(blocked, { recursive: true }));
    expect(['EEXIST', 'ENOTDIR', 'EPERM', 'EACCES']).toContain(code);
  });

  it('classifies a revocation-journal lock failure as DEPENDENCY_UNAVAILABLE', async () => {
    const journal = new WitnessRevocationJournal(h.writer, new FileRevocationStore(blocked));
    const failure = await journal.prepare({ correlationId: 'c1', scopeKind: 'MEMBERSHIP',
      scopeId: 's1', fenceKind: 'REVOKED', fenceValue: 'v1' }).catch((error: unknown) => error);
    // The CLOSED witness vocabulary, never the raw `ENOTDIR`/`EEXIST` `Error`.
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect((failure as { code: string }).code).not.toBe('ENOTDIR');
    expect(h.state.objects.size).toBe(0);
  });

  it('classifies a client-file lock failure as DEPENDENCY_UNAVAILABLE', async () => {
    const ledger = new WitnessClientFileLedger(h.writer, new FileClientFileStore(blocked));
    const failure = await ledger.appendDeletionEvent({ eventId: 'e1', intentId: 'i1', items: [] })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(h.state.objects.size).toBe(0);
  });

  it('classifies a client-file READ failure as DEPENDENCY_UNAVAILABLE', async () => {
    // The read paths do not take the lock, but they touch the same filesystem: a DIRECTORY where
    // the journal FILE belongs answers `EISDIR` from `readFile`, which must be classified too.
    // (A path THROUGH a regular file is not usable for this: Windows answers `ENOENT` there, and
    // `ENOENT` is correctly an empty journal — so the EISDIR shape is the reachable one.)
    await mkdir(join(directory, 'client-files.jsonl'));
    const rawCode = await rawFailureCode(() => readFile(join(directory, 'client-files.jsonl'), 'utf8'));
    expect(['EISDIR', 'EPERM', 'EACCES']).toContain(rawCode);
    const ledger = new WitnessClientFileLedger(h.writer, new FileClientFileStore(directory));
    for (const read of [() => ledger.currentHead(), () => ledger.verifyLineage(),
      () => ledger.readDeletionEvents(10)]) {
      const failure = await read().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CloudWitnessOperationError);
      expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
    }
  });

  it('classifies a pending-ledger lock failure as LEDGER_UNAVAILABLE', async () => {
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger(), new FilePendingLedgerStore(blocked));
    const failure = await ledger.append(GRAPH).catch((error: unknown) => error);
    // The ledger contour has no INTEGRITY code: every store refusal is its closed
    // `LEDGER_UNAVAILABLE`, never a bare `Error`.
    expect(failure).toBeInstanceOf(FileLedgerError);
    expect((failure as FileLedgerError).code).toBe('LEDGER_UNAVAILABLE');
    expect(h.state.objects.size).toBe(0);
  });

  it('classifies an EISDIR pending ledger as LEDGER_UNAVAILABLE', async () => {
    // A DIRECTORY where the journal FILE belongs: `readFile` answers `EISDIR`, which the store
    // must classify instead of letting it escape as a raw fs error.
    await mkdir(join(directory, 'pending-ledger.jsonl'));
    const rawCode = await rawFailureCode(() => readFile(join(directory, 'pending-ledger.jsonl'), 'utf8'));
    expect(['EISDIR', 'EPERM', 'EACCES']).toContain(rawCode);
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger(), new FilePendingLedgerStore(directory));
    const failure = await ledger.append(GRAPH).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FileLedgerError);
    expect((failure as FileLedgerError).code).toBe('LEDGER_UNAVAILABLE');
    expect(h.state.objects.size).toBe(0);
  });

  it('does not mask a programming error raised inside the mutation funnel', async () => {
    // A `TypeError` is NOT a filesystem state, so the store funnel must pass it through. It is
    // reachable without a double: `exactInteger` refuses a `seq` beyond the safe-integer range,
    // and that happens INSIDE the locked mutation, AFTER the local append committed.
    const HUGE = 9_007_199_254_740_992n;
    const HASH = 'a'.repeat(64);
    const hugeSeqLedger: FileLedger = {
      append: () => Promise.resolve({ seq: HUGE, hash: HASH }),
      getHead: (scope: LedgerScope, challenge: string): Promise<SignedLedgerHead> =>
        Promise.resolve({ ...scope, seq: HUGE, hash: HASH, v: 1 as const, challenge, signature: 'sig' }),
      getEvents: () => Promise.resolve([{ seq: HUGE, hash: HASH,
        previousHash: 'b'.repeat(64), graph: GRAPH }]),
      fenceLedgerWriter: () => Promise.reject(new FileLedgerError('LEDGER_UNAVAILABLE')),
    };
    const ledger = new WitnessFileLedger(h.writer, hugeSeqLedger, new MemoryPendingLedgerStore());
    const failure = await ledger.append(GRAPH).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(FileLedgerError);
    expect(h.state.objects.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// D-1 · a failure raised INSIDE acquireLock, not in the mkdir before it
// ---------------------------------------------------------------------------

/**
 * D-1 · the N-1 fix lives in `acquireLock`; the fs block above cannot reach it.
 *
 * Those tests make `mkdir(dirname(path))` fail, and `exclusive()` already wrapped `mkdir` one
 * round BEFORE N-1 was reported — so they pass on the pre-fix code and prove nothing about the
 * lock section. Reaching `acquireLock` needs a directory that EXISTS (so `mkdir` succeeds) but
 * where the lock file cannot be CREATED. On Windows that is an explicit ACL denial; on POSIX it
 * is a revoked write bit for a non-root user. Both are probed rather than assumed: where the
 * platform refuses the probe write, the end-to-end path runs and the pre-fix code fails it with
 * a raw `EPERM`/`EACCES`; where the process can bypass permissions (root), the classifier that
 * `acquireLock` funnels through is asserted directly and the platform gap is stated, not hidden.
 */
describe('a failure raised INSIDE acquireLock is classified (D-1)', () => {
  let directory: string;
  let h: Harness;
  /** The ACL grant to undo, when one was applied. */
  let deniedUser: string | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'p07-lock-'));
    h = await harness();
    deniedUser = undefined;
  });
  afterEach(async () => {
    if (deniedUser !== undefined) {
      spawnSync('icacls', [directory, '/remove:d', deniedUser], { stdio: 'ignore' });
    }
    await chmod(directory, 0o700).catch(() => undefined);
    await h.close();
    await rm(directory, { recursive: true, force: true });
  });

  /**
   * Denies this process write access to `target`, returning whether the denial is ENFORCED.
   *
   * The probe is the contract: only when a plain `writeFile` into `target` actually fails is the
   * end-to-end assertion meaningful. A root process (the CI lab container) bypasses DAC, and
   * then the denial is a no-op — the caller must not pretend otherwise.
   */
  async function denyWrite(target: string): Promise<boolean> {
    const who = spawnSync('whoami', [], { encoding: 'utf8' });
    const user = who.stdout.trim();
    if (who.status === 0 && user.length > 0) {
      // Windows ACL: deny write for this principal. A no-op on POSIX (icacls is absent).
      const denied = spawnSync('icacls', [target, '/deny', `${user}:(W)`], { stdio: 'ignore' });
      if (denied.status === 0) { deniedUser = user; }
    }
    // POSIX equivalent; harmless where the mode bits do not apply (root, Windows).
    await chmod(target, 0o500).catch(() => undefined);
    try {
      await writeFile(join(target, 'probe'), 'x');
      return false;
    } catch { return true; }
  }

  it('classifies a lock file that cannot be created, end to end', async () => {
    const enforced = await denyWrite(directory);
    if (enforced) {
      const journal = new WitnessRevocationJournal(h.writer, new FileRevocationStore(directory));
      const failure = await journal.prepare({ correlationId: 'c-lock', scopeKind: 'MEMBERSHIP',
        scopeId: 's-lock', fenceKind: 'REVOKED', fenceValue: 'v-lock' }).catch((error: unknown) => error);
      // The closed vocabulary — never the raw `EPERM`/`EACCES` from `acquireLock`.
      expect(failure).toBeInstanceOf(CloudWitnessOperationError);
      expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
      expect(h.state.objects.size).toBe(0);
      return;
    }

    // Root (CI lab) or a platform without DAC enforcement: the write denial above is a no-op,
    // so the end-to-end branch cannot be reached here. Pin the exact classifier the wrapper
    // uses instead — a regression to `throw error` fails these assertions.
    for (const code of ['EACCES', 'EPERM', 'ENOSPC', 'EIO']) {
      const classified = durableFailure(Object.assign(new Error('lock'), { code }));
      expect(classified).toBeInstanceOf(DurableStoreError);
      expect(classified.code).toBe('UNAVAILABLE');
    }
    const bug = new TypeError('lock section bug');
    expect(() => durableFailure(bug)).toThrow(bug);
  });
});

// ---------------------------------------------------------------------------
// N-2 · a programming error from the REAL writer is never masked
// ---------------------------------------------------------------------------

describe('a programming error from the REAL writer is never masked (N-2)', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  /**
   * The REAL `ActiveBindingSource`, failing on exactly one `active()` call.
   *
   * `WitnessContourWriter.binding()` calls it twice (before and after the gate verdict) and
   * `assertCurrent()` calls it a third time, so `failCall: 3` lands INSIDE the fence re-read
   * without any subclass overriding `assertCurrent`.
   */
  function sourceFailingOnCall(failCall: number, failure: () => Error):
    { readonly source: ActiveBindingSource; readonly calls: () => number } {
    let calls = 0;
    return {
      source: { active: () => {
        calls += 1;
        return calls === failCall ? Promise.reject(failure()) : Promise.resolve(BINDING);
      } },
      calls: () => calls,
    };
  }

  it('propagates a TypeError from the fence re-read of the REAL writer (append)', async () => {
    const bug = new TypeError('bug in source.active');
    const scripted = sourceFailingOnCall(3, () => bug);
    const writer = new WitnessContourWriter(h.config, scripted.source, () => h.client);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toBe(bug);
    // The failure really came from `assertCurrent` (the third read), not from `binding()`.
    expect(scripted.calls()).toBe(3);
    expect(h.state.objects.size).toBe(0);
  });

  it('propagates a TypeError from the fence re-read of the REAL writer (floor pin)', async () => {
    const bug = new TypeError('bug in source.active');
    const scripted = sourceFailingOnCall(3, () => bug);
    const writer = new WitnessContourWriter(h.config, scripted.source, () => h.client);
    const floor = new WitnessFloorStore(writer, new FakeFloor(FLOOR));
    await expect(floor.compareAndPin(FLOOR, { ...FLOOR, seq: 2n })).rejects.toBe(bug);
    expect(scripted.calls()).toBe(3);
    expect(h.state.objects.size).toBe(0);
  });

  it('still maps a closed refusal of the fence re-read to LEDGER_UNAVAILABLE', async () => {
    const scripted = sourceFailingOnCall(3,
      () => new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'));
    const writer = new WitnessContourWriter(h.config, scripted.source, () => h.client);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });

  it('propagates a TypeError from the gate verdict of the REAL writer', async () => {
    const bug = new TypeError('bug in gate.verdict');
    const writer = new WitnessContourWriter(h.config, { active: () => Promise.resolve(BINDING) },
      () => h.client, undefined, { verdict: () => Promise.reject(bug) });
    // `binding()` itself must surface the bug, not convert it into a dependency refusal.
    await expect(writer.binding()).rejects.toBe(bug);
    const ledger = new WitnessFileLedger(writer, new FakeLedger());
    await expect(ledger.append(GRAPH)).rejects.toBe(bug);
    expect(h.state.objects.size).toBe(0);
  });

  it('still maps a closed refusal of the gate verdict to DEPENDENCY_UNAVAILABLE', async () => {
    const writer = new WitnessContourWriter(h.config, { active: () => Promise.resolve(BINDING) },
      () => h.client, undefined,
      { verdict: () => Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')) });
    const failure = await writer.binding().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('propagates a TypeError from the REAL writer.write codec path', async () => {
    // A publication whose payload carries a `bigint` reaches the REAL `WitnessContourWriter.write`
    // and fails inside `canonicalJson` (`TypeError: Unsupported canonical JSON value`) — no
    // subclass, no double: the codec is the real one.
    const poisoned: PendingLedgerPublication = Object.freeze({ kind: 'file-ledger',
      key: 'client-files/inc-1/ep-000000000001-seq-000000000001-EVENT.json', sequence: 1,
      previousHash: null, binding: BINDING, payload: Object.freeze({ namespace: 'n', big: 1n }) });
    const pending = new MemoryPendingLedgerStore();
    await pending.save([poisoned]);
    const ledger = new WitnessFileLedger(h.writer, new FakeLedger(), pending);
    const failure = await ledger.append(GRAPH).catch((error: unknown) => error);
    // A codec bug must not become a fail-closed 503 that hides it forever.
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(FileLedgerError);
    expect((failure as Error).message).toBe('Unsupported canonical JSON value');
    expect(h.state.objects.size).toBe(0);
  });

  it('still maps a closed refusal of writer.write to LEDGER_UNAVAILABLE', async () => {
    // A writer with no transport answers the closed `DEPENDENCY_UNAVAILABLE` from `write()`;
    // `writePublication` must translate that into `LEDGER_UNAVAILABLE`.
    const writer = new WitnessContourWriter(h.config, { active: () => Promise.resolve(BINDING) },
      () => undefined);
    const ledger = new WitnessFileLedger(writer, new FakeLedger(), new MemoryPendingLedgerStore());
    await expect(ledger.append(GRAPH)).rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
    expect(h.state.objects.size).toBe(0);
  });
});
/**
 * N-1 direct classifier proof.
 *
 * The fs-level tests above exercise `durableFailure` through real filesystem failures, but a
 * classifier that is only reachable through the filesystem cannot be asked the questions that
 * matter most: does it PRESERVE an already-classified code, does it rethrow a programming error,
 * and does it treat a plain `Error` without a code as an outage? Those are the exact rules the
 * contour vocabulary depends on, so they are asserted directly here.
 */
// ---------------------------------------------------------------------------
// N-1 · the classifier itself: `durableFailure` never rewraps, never masks a bug
// ---------------------------------------------------------------------------

describe('durableFailure classifies exactly the filesystem layer (N-1)', () => {
  /** The value a SYNCHRONOUS function throws, or `undefined` when it returns. */
  function thrownBy(run: () => unknown): unknown {
    try {
      run();
      return undefined;
    } catch (error) { return error; }
  }

  /** A Node filesystem error: a plain `Error` carrying only a `code` member. */
  function fsError(code: string): Error {
    return Object.assign(new Error(`${code}: simulated filesystem failure`), { code });
  }

  it('returns an existing DurableStoreError UNCHANGED for every code', () => {
    for (const code of ['LOCKED', 'CORRUPT', 'UNAVAILABLE'] as const) {
      const original = new DurableStoreError(code);
      // Identity, not equality: a rewrap would lose the original stack and turn a CORRUPT
      // journal into a fresh UNAVAILABLE, which is exactly the distinction the contours rely on.
      expect(durableFailure(original)).toBe(original);
      expect(durableFailure(original).code).toBe(code);
    }
  });

  it.each(['ENOTDIR', 'EACCES', 'EISDIR', 'ENOSPC', 'EPERM', 'EIO', 'EROFS'])(
    'classifies a raw %s filesystem error as UNAVAILABLE', (code) => {
      // The classifier deliberately does NOT branch on the fs code: every filesystem failure
      // means "the store cannot be read or durably written RIGHT NOW", so it is retryable. What
      // matters is that the RAW error never escapes as itself.
      const failure = durableFailure(fsError(code));
      expect(failure).toBeInstanceOf(DurableStoreError);
      expect(failure.code).toBe('UNAVAILABLE');
      expect(failure.name).toBe('DurableStoreError');
    });

  it('classifies a plain Error without a code as UNAVAILABLE', () => {
    const failure = durableFailure(new Error('plain'));
    expect(failure).toBeInstanceOf(DurableStoreError);
    expect(failure.code).toBe('UNAVAILABLE');
  });

  it.each([
    ['TypeError', () => new TypeError('bug')],
    ['RangeError', () => new RangeError('bug')],
    ['SyntaxError', () => new SyntaxError('bug')],
    ['ReferenceError', () => new ReferenceError('bug')],
  ])('rethrows a %s UNCHANGED instead of disguising it as a dependency state', (_name, make) => {
    const bug = make();
    // `durableFailure` must not swallow a programming error: a fail-closed 503 would hide the
    // defect forever. Identity is asserted, so even a rewrap with the same message fails.
    expect(thrownBy(() => durableFailure(bug))).toBe(bug);
  });

  it('classifies a non-Error value fail-closed instead of propagating it raw', () => {
    // The classifier's contract is "anything that is not a DurableStoreError and not a
    // programming error is a store outage". A thrown string or a bare object carrying a `code`
    // is therefore classified too — fail-closed, because letting an unrecognised value escape
    // from `exclusive()` is exactly the generic-500 hole N-1 closed.
    const thrown: unknown = 'not an error';
    const failure = durableFailure(thrown);
    expect(failure).toBeInstanceOf(DurableStoreError);
    expect(failure.code).toBe('UNAVAILABLE');
    const object: unknown = { code: 'ENOTDIR' };
    const objectFailure = durableFailure(object);
    expect(objectFailure).toBeInstanceOf(DurableStoreError);
    expect(objectFailure.code).toBe('UNAVAILABLE');
  });
});

// ---------------------------------------------------------------------------
// D-2 · an ORDINARY dependency error stays closed, and a bug still surfaces
// ---------------------------------------------------------------------------

/**
 * D-2 · the regression that the N-2 fix introduced, pinned on every public port.
 *
 * Restoring "a programming error must not be masked" by rethrowing EVERYTHING also rethrew the
 * ordinary `Error` a real binding source raises when PostgreSQL is unreachable
 * (`t-composition.ts`: `restoreChain()` → `pg` connection error). Those paths used to answer a
 * closed `DEPENDENCY_UNAVAILABLE`/`LEDGER_UNAVAILABLE` (§2.1:54-55) and would have turned into a
 * generic 500. The distinction the contract needs is exactly two-sided:
 *
 *  - an ordinary dependency failure (a plain `Error`, a transport error) → the contour's CLOSED
 *    code, on every port, including the two that call `binding()` directly;
 *  - a programming error (`TypeError` and friends) → rethrown untouched, never disguised.
 *
 * Before the D-2 fix the first half failed for `RevocationJournal.prepare` and
 * `ClientFileLedger.appendDeletionEvent`, because `binding()` did not funnel `source.active()`.
 */
describe('an ordinary dependency error stays closed on every port (D-2)', () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  afterEach(async () => { await h.close(); });

  /** The real failure shape of an unreachable database inside the binding source. */
  function unreachable(): Error {
    return new Error('connect ECONNREFUSED 127.0.0.1:5432');
  }

  /** A writer whose binding source fails the way production fails. */
  function writerWithFailingSource(failure: () => Error): WitnessContourWriter {
    return new WitnessContourWriter(h.config, { active: () => Promise.reject(failure()) },
      () => undefined);
  }

  it('answers DEPENDENCY_UNAVAILABLE from binding() for a plain Error', async () => {
    const writer = writerWithFailingSource(unreachable);
    const failure = await writer.binding().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('answers DEPENDENCY_UNAVAILABLE from the revocation journal for a plain Error', async () => {
    // The port calls `binding()` DIRECTLY (not through `bindingOrUnavailable`), so this is the
    // exact hole D-2 left open.
    const journal = new WitnessRevocationJournal(writerWithFailingSource(unreachable),
      new MemoryRevocationStore());
    const failure = await journal.prepare({ correlationId: 'c-d2', scopeKind: 'MEMBERSHIP',
      scopeId: 's-d2', fenceKind: 'REVOKED', fenceValue: 'v-d2' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('answers DEPENDENCY_UNAVAILABLE from the client file ledger for a plain Error', async () => {
    const ledger = new WitnessClientFileLedger(writerWithFailingSource(unreachable),
      new MemoryClientFileStore());
    const failure = await ledger.appendDeletionEvent({ eventId: 'e-d2', intentId: 'i-d2', items: [] })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('answers LEDGER_UNAVAILABLE from the file ledger for a plain Error', async () => {
    const ledger = new WitnessFileLedger(writerWithFailingSource(unreachable), new FakeLedger(),
      new MemoryPendingLedgerStore());
    const failure = await ledger.append(GRAPH).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FileLedgerError);
    expect((failure as FileLedgerError).code).toBe('LEDGER_UNAVAILABLE');
  });

  it('answers LEDGER_UNAVAILABLE from the floor store for a plain Error', async () => {
    const floor = new WitnessFloorStore(writerWithFailingSource(unreachable), new FakeFloor(FLOOR));
    const failure = await floor.compareAndPin(FLOOR, { ...FLOOR, seq: FLOOR.seq + 1n })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FileLedgerError);
    expect((failure as FileLedgerError).code).toBe('LEDGER_UNAVAILABLE');
  });

  it('still surfaces a programming error through the same ports', async () => {
    // The other half of the rule: the D-2 fix must not have reintroduced the N-2 masking.
    const bug = new TypeError('restoreChain bug');
    const journal = new WitnessRevocationJournal(writerWithFailingSource(() => bug),
      new MemoryRevocationStore());
    const failure = await journal.prepare({ correlationId: 'c-bug', scopeKind: 'MEMBERSHIP',
      scopeId: 's-bug', fenceKind: 'REVOKED', fenceValue: 'v-bug' }).catch((error: unknown) => error);
    expect(failure).toBe(bug);
  });
});
