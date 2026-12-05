/**
 * P07-STORE · the three recovery contours, the closed S3 failure vocabulary and the catch-up
 * queue (docs/P07-STORE-CONTRACT.md §2.1, §2.3, §3.3, §5.2–§5.3).
 *
 * Every assertion here covers a defect that the P07-STORE audit raised and the earlier suites did
 * NOT pin down:
 *
 *  - §2.1(55): a failed/oversized `GetObject` BODY is one closed `DEPENDENCY_UNAVAILABLE`, never a
 *    raw transport error; a `404 NoSuchBucket` is unreachability, not absence;
 *  - §2.1(56–58): a failed read-back after `412 PreconditionFailed` is the integrity branch, and a
 *    412 whose bytes disagree is `LEDGER_CONFLICT` in the file-ledger contour;
 *  - §4.3(232–235): a probe never throws — its read-back failure becomes a closed `reasonCode`;
 *  - §3.3/§2.3: a contour object never carries `sequence = 0`, even when the ledger/floor position
 *    is `0` (fresh namespace, genesis pin, `EPOCH_FENCE` on an empty head);
 *  - §2.3(1): a catch-up failure preserves the WHOLE queue, not only the failing record;
 *  - §2.3(5)/§5.2: a pre-`043` snapshot (`G_db = 1`, seed placeholder, no generation rows) is a
 *    readable chain — the seed is skipped, not treated as a gap;
 *  - §2.1(54–55): a witness refusal is a `RequestFailure('DEPENDENCY_UNAVAILABLE')` on the client
 *    file contour too, and a failed `prepare` of the 2nd+ fence aborts the fences already prepared.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import {
  CloudWitnessOperationError, canonicalSha256, contourPayload, probeWitnessBucket, putImmutableWitnessObject,
  readWitnessObject, sha256Hex,
} from '../src/infrastructure/cloud-witness/index.js';
import type { WitnessLogger, WitnessObjectRecord } from '../src/infrastructure/cloud-witness/index.js';
import {
  MemoryPendingLedgerStore, WitnessContourWriter, WitnessFileLedger, WitnessFloorStore,
} from '../src/infrastructure/cloud-witness/adapters.js';
import type { ActiveBindingSource, MergedCloudHistory,
  PendingLedgerPublication } from '../src/infrastructure/cloud-witness/adapters.js';
import { restoreChain } from '../src/infrastructure/cloud-witness/multi-profile-reader.js';
import type { CloudWitnessManifestPort } from '../src/infrastructure/cloud-witness/manifest-store.js';
import { validateCloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';
import { FileLedgerError } from '../src/files/file-ledger/contract.js';
import type { DurableFloorStore, FileLedger, LedgerEvent, LedgerFloor, LedgerGraph,
  LedgerHead, LedgerPosition, LedgerScope, SignedLedgerHead } from '../src/files/file-ledger/contract.js';
import type { WitnessGenerationBinding } from '../src/infrastructure/cloud-witness/types.js';
import type { TechnicalEvent } from '../src/runtime/safe-logger.js';
import { RequestFailure } from '../src/common/request-failure.js';

const CLOUD_WITNESS_ENDPOINT = 'https://storage.yandexcloud.net';
const CLOUD_WITNESS_REGION = 'ru-central1';

// ---------------------------------------------------------------------------
// A deterministic in-memory S3 surface: the exact commands the witness client sends.
// ---------------------------------------------------------------------------

function preconditionFailed(): S3ServiceException {
  return new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client',
    $metadata: { httpStatusCode: 412 } });
}

function s3Status(name: string, status: number): S3ServiceException {
  return new S3ServiceException({ name, $fault: 'client', $metadata: { httpStatusCode: status } });
}

/**
 * The witness-store's whole S3 dependency, in memory.
 *
 * `send` answers exactly the commands the store and the probe use, so a failure can be injected
 * at one precise step (`failGet` AFTER a `412`, a broken body read, a missing bucket) without a
 * network stand and without any timing dependence.
 */
class MemoryS3 {
  readonly objects = new Map<string, Buffer>();
  failPut: Error | undefined;
  failGet: Error | undefined;
  /** When set, a `GetObject` body read rejects instead of resolving (a broken transfer). */
  breakBody = false;
  getRequests = 0;

  private bodyKey(command: PutObjectCommand | GetObjectCommand): string {
    const key = command.input.Key;
    return typeof key === 'string' ? key : '';
  }

  send(command: unknown): Promise<unknown> {
    if (command instanceof PutObjectCommand) {
      if (this.failPut !== undefined) { return Promise.reject(this.failPut); }
      const key = this.bodyKey(command);
      if (this.objects.has(key)) { return Promise.reject(preconditionFailed()); }
      const body = command.input.Body;
      if (!(body instanceof Uint8Array)) { return Promise.reject(new Error('Unsupported put body')); }
      this.objects.set(key, Buffer.from(body));
      return Promise.resolve({});
    }
    if (command instanceof GetObjectCommand) {
      this.getRequests += 1;
      if (this.failGet !== undefined) { return Promise.reject(this.failGet); }
      const stored = this.objects.get(this.bodyKey(command));
      if (stored === undefined) { return Promise.reject(s3Status('NoSuchKey', 404)); }
      return Promise.resolve({ Body: this.breakBody
        ? { transformToByteArray: (): Promise<Uint8Array> => Promise.reject(new Error('stream broke')) }
        : { transformToByteArray: (): Promise<Uint8Array> => Promise.resolve(new Uint8Array(stored)) } });
    }
    if (command instanceof HeadBucketCommand) { return Promise.resolve({}); }
    if (command instanceof ListObjectsV2Command) {
      return Promise.resolve({ KeyCount: 0, IsTruncated: false, Contents: [] });
    }
    if (command instanceof DeleteObjectCommand) { return Promise.resolve({}); }
    throw new Error('Unexpected S3 command');
  }
}

function clientOf(fake: MemoryS3): S3Client {
  return fake as unknown as S3Client;
}

const KEYS = { publicKey: 'unused-public-key', privateKey: 'unused-private-key' };

function witnessConfig(overrides: { readonly maxResponseBodyBytes?: number;
  readonly operationTimeoutMs?: number } = {}): ReturnType<typeof validateCloudWitnessConfig> {
  return validateCloudWitnessConfig({
    mode: 'local-synthetic-witness', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2', maxResponseBodyBytes: overrides.maxResponseBodyBytes ?? 1_048_576,
    connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000, socketTimeoutMs: 2_000,
    operationTimeoutMs: overrides.operationTimeoutMs ?? 5_000,
    bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness', keyPrefix: 'witness',
      secretRef: 'env:cw_yc_main' }],
    manifestPublicKey: KEYS.publicKey, manifestPrivateKey: KEYS.privateKey,
    // The synthetic mode is DEFINED by its loopback transport override; the in-memory S3 double
    // replaces the client entirely, so the port is never dialled.
    endpointOverride: { endpoint: 'http://127.0.0.1:1', accessKeyId: 'stand-key',
      secretAccessKey: 'stand-secret' },
  });
}

function recordingLogger(): { readonly events: TechnicalEvent[]; readonly logger: WitnessLogger } {
  const events: TechnicalEvent[] = [];
  return { events, logger: { event: (event: TechnicalEvent) => { events.push(event); } } };
}

const BINDING: WitnessGenerationBinding = Object.freeze({ generation: 3,
  profileRevisionId: '00000000-0000-4000-8000-0000000000aa', profileCode: 'YANDEX_CLOUD',
  bucket: 'fixlevelup-witness', keyPrefix: 'witness' });

interface Harness {
  readonly s3: MemoryS3;
  readonly writer: WitnessContourWriter;
  close(): void;
}

function harness(): Harness {
  const s3 = new MemoryS3();
  const source: ActiveBindingSource = { active: () => Promise.resolve(BINDING) };
  const writer = new WitnessContourWriter(witnessConfig(), source, () => clientOf(s3),
    recordingLogger().logger);
  return { s3, writer, close: () => { s3.objects.clear(); } };
}

// ---------------------------------------------------------------------------
// §2.1(55) · the closed S3 failure vocabulary of `readWitnessObject`
// ---------------------------------------------------------------------------

describe('§2.1 · the S3 primitives answer ONE closed refusal and never leak a raw error', () => {
  it('collapses a failed/oversized body read into DEPENDENCY_UNAVAILABLE', async () => {
    // The transport cap (`installResponseBodyCap`) and an interrupted transfer both reject the
    // body collector AFTER `GetObject` returned 200. That rejection used to escape the store as a
    // raw `ResponseBodyLimitError`/SDK error — a `500` instead of the contract's closed refusal.
    const s3 = new MemoryS3();
    s3.objects.set('witness/gen-000003/file-ledger/a.json', Buffer.from('{"a":1}', 'utf8'));
    s3.breakBody = true;
    const failure = await readWitnessObject(clientOf(s3), witnessConfig(), 'fixlevelup-witness',
      'witness/gen-000003/file-ledger/a.json').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
    // No raw transport text reaches the caller.
    expect((failure as Error).message).not.toContain('stream broke');
  });

  it('keeps a missing KEY as absence and a missing BUCKET as unavailability', async () => {
    const s3 = new MemoryS3();
    // `NoSuchKey` / 404: the object genuinely does not exist — that is `undefined`, not an outage.
    expect(await readWitnessObject(clientOf(s3), witnessConfig(), 'fixlevelup-witness', 'absent.json'))
      .toBeUndefined();
    // `NoSuchBucket` is a 404 too, but it means the whole contour is unreachable. Treating it as
    // "object absent" would present an unreachable history as a proven-empty one.
    s3.failGet = s3Status('NoSuchBucket', 404);
    const failure = await readWitnessObject(clientOf(s3), witnessConfig(), 'fixlevelup-witness', 'x.json')
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('classifies a FAILED read-back after 412 as an integrity violation with its technical event', async () => {
    const s3 = new MemoryS3();
    s3.objects.set('witness/gen-000003/revocation/000000000001-PREPARE.json', Buffer.from('{"v":1}', 'utf8'));
    s3.failGet = s3Status('InternalError', 500);
    const recorder = recordingLogger();
    const failure = await putImmutableWitnessObject(clientOf(s3), witnessConfig(), 'fixlevelup-witness',
      'witness/gen-000003/revocation/000000000001-PREPARE.json', Buffer.from('{"v":2}', 'utf8'),
      recorder.logger).catch((error: unknown) => error);
    // A slot nobody can verify is an integrity violation, not a generic dependency refusal: a
    // retry must not overwrite it and an operator must see the closed event.
    expect(failure).toBeInstanceOf(CloudWitnessOperationError);
    expect((failure as CloudWitnessOperationError).code).toBe('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    expect(recorder.events).toContain('cloud_witness_integrity_violation');
    // The existing object is untouched.
    expect(s3.objects.get('witness/gen-000003/revocation/000000000001-PREPARE.json')?.toString('utf8'))
      .toBe('{"v":1}');
  });

  it('never throws out of a probe: a failed read-back is a closed FAIL with a reasonCode', async () => {
    const s3 = new MemoryS3();
    s3.failGet = s3Status('InternalError', 500);
    const recorder = recordingLogger();
    const result = await probeWitnessBucket(clientOf(s3), witnessConfig(), 'fixlevelup-witness',
      'witness', 'probe-broken', recorder.logger);
    // §4.3(232–235): the FAIL must be committable, so the probe answers instead of aborting the
    // request before the probe row and the receipt are written.
    expect(result.ok).toBe(false);
    if (!result.ok) { expect(result.reasonCode).toMatch(/^[A-Z0-9_]{2,64}$/); }
    expect(recorder.events).toContain('cloud_witness_probe_failed');
  });
});

// ---------------------------------------------------------------------------
// §2.3(1) · the catch-up queue is never truncated
// ---------------------------------------------------------------------------

function publication(key: string, sequence: number): PendingLedgerPublication {
  return Object.freeze({ kind: 'file-ledger', key, sequence, previousHash: null, binding: BINDING,
    payload: Object.freeze({ namespace: 'client-files', incarnation: 'inc-1', seq: String(sequence),
      hash: 'h', previousHash: null, eventId: `e${String(sequence)}`, intentId: `i${String(sequence)}`,
      accessEpoch: '1', items: [], generation: BINDING.generation }) });
}

class FakeLedger implements FileLedger {
  private readonly events = new Map<string, LedgerEvent[]>();

  private static key(scope: LedgerScope): string { return `${scope.namespace}/${scope.incarnation}`; }

  append(graph: LedgerGraph): Promise<LedgerPosition> {
    const list = FakeLedger.list(this.events, graph);
    const seq = BigInt(list.length + 1);
    const previousHash = list.at(-1)?.hash ?? '0'.repeat(64);
    const hash = canonicalSha256({ eventId: graph.eventId, seq: seq.toString(), previousHash });
    list.push({ seq, hash, previousHash, graph });
    return Promise.resolve({ seq, hash });
  }
  getHead(scope: LedgerScope, challenge: string): Promise<SignedLedgerHead> {
    const last = FakeLedger.list(this.events, scope).at(-1);
    return Promise.resolve({ ...scope, seq: last?.seq ?? 0n, hash: last?.hash ?? '0'.repeat(64),
      v: 1 as const, challenge, signature: 'sig' });
  }
  getEvents(scope: LedgerScope, afterSeq: bigint, throughSeq: bigint): Promise<readonly LedgerEvent[]> {
    return Promise.resolve(FakeLedger.list(this.events, scope)
      .filter((event) => event.seq > afterSeq && event.seq <= throughSeq));
  }
  fenceLedgerWriter(scope: LedgerScope, nextEpoch: bigint): Promise<LedgerHead> {
    const last = FakeLedger.list(this.events, scope).at(-1);
    return Promise.resolve({ ...scope, writerEpoch: nextEpoch, seq: last?.seq ?? 0n,
      hash: last?.hash ?? '0'.repeat(64) });
  }
  private static list(events: Map<string, LedgerEvent[]>, scope: LedgerScope): LedgerEvent[] {
    const key = FakeLedger.key(scope);
    const existing = events.get(key);
    if (existing !== undefined) { return existing; }
    const created: LedgerEvent[] = [];
    events.set(key, created);
    return created;
  }
}

describe('§2.3(1) · a catch-up failure preserves the whole pending queue', () => {
  it('keeps the failing record AND every record queued behind it', async () => {
    const h = harness();
    try {
      const pending = new MemoryPendingLedgerStore();
      await pending.save([publication('first.json', 1), publication('second.json', 2)]);
      h.s3.failPut = new Error('cloud down');
      const ledger = new WitnessFileLedger(h.writer, new FakeLedger(), pending);
      await expect(ledger.append({ namespace: 'client-files', incarnation: 'inc-1', writerEpoch: 1n,
        eventId: 'e9', intentId: 'i9', accessEpoch: 1n, items: [] }))
        .rejects.toMatchObject({ code: 'LEDGER_UNAVAILABLE' });
      // The drain always resolves the FIRST record and only removes it on success, so one outage
      // can never wipe the tail `entries[1..N]` — that would silently drop confirmed local facts.
      expect((await pending.load()).map((record) => record.kind === 'file-ledger'
        || record.kind === 'file-floor' ? record.key : record.kind)).toEqual(['first.json', 'second.json']);
    } finally { h.close(); }
  });
});

// ---------------------------------------------------------------------------
// §2.1(56–58) · 412 mismatch is LEDGER_CONFLICT in contour 2
// ---------------------------------------------------------------------------

describe('§2.1(56–58) · a 412 mismatch is an integrity conflict, not a retryable outage', () => {
  it('answers LEDGER_CONFLICT when the existing immutable slot holds different bytes', async () => {
    const h = harness();
    try {
      const key = 'witness/gen-000003/file-ledger/client-files/inc-1/ep-000000000001-seq-000000000001-EVENT.json';
      // Somebody already occupies the exact slot with DIFFERENT content: retrying can never help.
      h.s3.objects.set(key, Buffer.from('{"other":true}', 'utf8'));
      const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
      const failure = await ledger.append({ namespace: 'client-files', incarnation: 'inc-1',
        writerEpoch: 1n, eventId: 'e1', intentId: 'i1', accessEpoch: 1n, items: [] })
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FileLedgerError);
      expect((failure as FileLedgerError).code).toBe('LEDGER_CONFLICT');
      // The original object was never overwritten.
      expect(h.s3.objects.get(key)?.toString('utf8')).toBe('{"other":true}');
    } finally { h.close(); }
  });
});

// ---------------------------------------------------------------------------
// §3.3 · the contour position is never 0
// ---------------------------------------------------------------------------

class FakeFloor implements DurableFloorStore {
  constructor(private floor: LedgerFloor) {}
  read(): Promise<LedgerFloor> { return Promise.resolve(this.floor); }
  compareAndPin(expected: LedgerFloor, next: LedgerFloor): Promise<boolean> {
    if (expected.seq !== this.floor.seq || expected.hash !== this.floor.hash) { return Promise.resolve(false); }
    this.floor = next;
    return Promise.resolve(true);
  }
}

/** Every contour object of one contour, as the merged cloud reader delivers it. */
function recordsOf(s3: MemoryS3, contour: 'file-ledger' | 'file-floor'): readonly WitnessObjectRecord[] {
  const records: WitnessObjectRecord[] = [];
  for (const [key, bytes] of s3.objects) {
    if (!key.includes(`/gen-000003/${contour}/`)) { continue; }
    records.push({ generation: BINDING.generation, contour, key, value: JSON.parse(bytes.toString('utf8')) as unknown,
      sha256: sha256Hex(bytes) });
  }
  return records;
}

function mergedOf(s3: MemoryS3): MergedCloudHistory {
  return { contour: (contour) => Promise.resolve(contour === 'file-ledger' || contour === 'file-floor'
    ? recordsOf(s3, contour) : []) };
}

describe('§3.3 · a contour object never carries sequence = 0', () => {
  it('publishes the genesis floor pin (seq 0) as position 1 and reads it back', async () => {
    const h = harness();
    try {
      const genesis: LedgerFloor = Object.freeze({ namespace: 'client-files', incarnation: 'inc-1',
        writerEpoch: 1n, seq: 0n, hash: '0'.repeat(64), keySha256: 'a'.repeat(64) });
      const floor = new FakeFloor(genesis);
      const store = new WitnessFloorStore(h.writer, floor);
      // The verifier pins the genesis anchor of a fresh namespace exactly this way.
      expect(await store.compareAndPin(genesis, genesis)).toBe(true);
      const keys = [...h.s3.objects.keys()].filter((key) => key.includes('/file-floor/'));
      expect(keys).toHaveLength(1);
      const stored = JSON.parse(h.s3.objects.get(keys[0] ?? '')?.toString('utf8') ?? '{}') as {
        sequence: number; payload: { seq: string } };
      expect(stored.payload.seq).toBe('0');
      // `contourPayload` refuses `sequence < 1`, so the published position MUST be positive.
      expect(stored.sequence).toBe(1);
      // And the witness-aware read accepts its own object instead of answering LEDGER_DENIED.
      const reader = new WitnessFloorStore(h.writer, new FakeFloor(genesis), new MemoryPendingLedgerStore(),
        mergedOf(h.s3));
      const read = await reader.read('client-files');
      expect(read.seq).toBe(0n);
      expect(read.hash).toBe('0'.repeat(64));
    } finally { h.close(); }
  });

  it('publishes an EPOCH_FENCE on an empty head (seq 0) as position 1 and reads it back', async () => {
    const h = harness();
    try {
      const scope: LedgerScope = Object.freeze({ namespace: 'client-files', incarnation: 'inc-1',
        writerEpoch: 1n });
      const ledger = new WitnessFileLedger(h.writer, new FakeLedger());
      const head = await ledger.fenceLedgerWriter(scope, 2n, 'file_ledger_writer_next');
      expect(head.seq).toBe(0n);
      const keys = [...h.s3.objects.keys()].filter((key) => key.endsWith('-EPOCH_FENCE.json'));
      expect(keys).toHaveLength(1);
      const stored = JSON.parse(h.s3.objects.get(keys[0] ?? '')?.toString('utf8') ?? '{}') as {
        sequence: number };
      expect(stored.sequence).toBe(1);
      const reader = new WitnessFileLedger(h.writer, new FakeLedger(), new MemoryPendingLedgerStore(),
        mergedOf(h.s3));
      const read = await reader.getHead({ ...scope, writerEpoch: 2n }, 'a'.repeat(64));
      expect(read.seq).toBe(0n);
      expect(read.writerEpoch).toBe(2n);
    } finally { h.close(); }
  });

  it('still refuses a stored object that really carries sequence 0', () => {
    // The invariant is on the OBJECT, not on the writer: a hand-crafted/rewritten `sequence: 0`
    // must never be accepted as a contour fact.
    const record: WitnessObjectRecord = { generation: 3, contour: 'file-floor',
      key: 'witness/gen-000003/file-floor/client-files/ep-000000000001-seq-000000000000.json',
      value: { v: 1, contour: 'file-floor', profileCode: 'YANDEX_CLOUD', generation: 3, sequence: 0,
        previousHash: null, payload: { seq: '0' }, sha256: 'f'.repeat(64) },
      sha256: 'f'.repeat(64) };
    expect(contourPayload(record, 'YANDEX_CLOUD')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// §2.3(5)/§5.2 · the pre-043 snapshot is a readable chain
// ---------------------------------------------------------------------------

const SEED_REVISION = '00000000-0000-4000-8000-000000000431';

function manifestPortOf(head: unknown): CloudWitnessManifestPort {
  return { readHead: () => Promise.resolve(head) } as unknown as CloudWitnessManifestPort;
}

describe('§2.3(5)/§5.2 · a pre-043 snapshot is read as the seed chain, not as a gap', () => {
  it('synthesizes the implicit seed generation 1 of an S0..S3 snapshot', async () => {
    // `readWitnessDbSnapshot` answers a pre-043 database with exactly this value: there are no
    // `cloud_witness_generations` rows to read, and generation 1 is the seed placeholder.
    const chain = await restoreChain(manifestPortOf(undefined), {
      activeGeneration: 1, activeProfileRevisionId: SEED_REVISION, generations: [] });
    expect(chain.headGeneration).toBe(1);
    expect(chain.manifestAhead).toBe(false);
    expect(chain.generations).toHaveLength(1);
    expect(chain.generations[0]?.generation).toBe(1);
    expect(chain.generations[0]?.profileRevisionId).toBe(SEED_REVISION);
    // §5.2: the seed generation's S3 listing is skipped, so its placeholder location is never read.
    expect(chain.generations[0]?.bucket).toBe('unconfigured-bootstrap-placeholder');
  });

  it('still refuses a REAL gap the database claims but nobody describes', async () => {
    await expect(restoreChain(manifestPortOf(undefined), { activeGeneration: 3,
      activeProfileRevisionId: '00000000-0000-4000-8000-0000000000ff', generations: [] }))
      .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
  });
});

// ---------------------------------------------------------------------------
// §2.1(54–55) · a witness refusal on the client contours is a RequestFailure
// ---------------------------------------------------------------------------

describe('§2.1(54–55) · a witness refusal on the client-file contour becomes 503, not 500', () => {
  it('aborts the fences already prepared when a later prepare is refused', async () => {
    const { replaceNumberWithPool } = await import('../src/requests/identity/api.js');
    const aborted: string[] = [];
    let prepares = 0;
    const journal = {
      prepare: (input: { readonly correlationId: string }) => {
        prepares += 1;
        if (prepares >= 2) { return Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')); }
        return Promise.resolve({ correlationId: input.correlationId, prepareLsn: 1 });
      },
      commit: () => Promise.resolve(),
      abort: (correlationId: string) => { aborted.push(correlationId); return Promise.resolve(); },
      readAll: () => Promise.resolve([]),
      confirmedHighWatermark: () => Promise.resolve({ highWatermark: 0, attestedAfterRestore: true }),
    };
    const bindingId = randomUUID();
    const periodId = randomUUID();
    const client = {
      query: () => Promise.resolve({ rows: [{ binding_id: bindingId, period_id: periodId }] }),
      release: () => undefined,
    };
    const pool = { connect: () => Promise.resolve(client) };
    const context = { connectionId: randomUUID(), subject: 'subject', provider: 'TG',
      environment: 'SYNTHETIC' } as never;
    const ports = { ring: {}, keySlots: {}, activityPolicy: () => ({ inactivityDays: 1, absoluteMonths: 1,
      months: 1, revision: 'test' }), revocationJournal: journal } as never;
    const failure = await replaceNumberWithPool(pool as never, ports, { kind: 'C', context },
      { expectedBindingVersion: 1, newClaim: { context, proof: 'proof' } as never, key: randomUUID() })
      .catch((error: unknown) => error);
    // The refusal is the domain `RequestFailure`, which the problem filters map to `503 NOT_READY`.
    expect(failure).toBeInstanceOf(RequestFailure);
    expect((failure as RequestFailure).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect((failure as RequestFailure).getStatus()).toBe(503);
    expect(prepares).toBe(2);
    // The first fence was already durably PREPARED: leaving it dangling would make the reconciler
    // report it as an unresolved scope forever, so it must be aborted.
    expect(aborted).toHaveLength(1);
  });

  it('maps a client-file ledger refusal of the retention pass onto DEPENDENCY_UNAVAILABLE', async () => {
    const { runClientFileRetentionPass } = await import('../src/files/client-files/retention.js');
    const intentId = randomUUID();
    const identityId = randomUUID();
    const statements: string[] = [];
    const client = {
      query: (sql: string) => {
        statements.push(sql);
        if (sql.includes('AS intent_id')) { return Promise.resolve({ rows: [{ intent_id: intentId }] }); }
        if (sql.includes('owner_identity_id FROM foundation.client_file_intents')) {
          return Promise.resolve({ rows: [{ owner_identity_id: identityId }] });
        }
        if (sql.includes('FROM foundation.client_file_intents') && sql.includes('FOR UPDATE')) {
          return Promise.resolve({ rows: [{ id: intentId, owner_identity_id: identityId,
            state: 'EXPIRED', expired: true }] });
        }
        if (sql.includes('FROM foundation.client_file_privacy_controls') && sql.includes('FOR UPDATE')) {
          return Promise.resolve({ rows: [{ delete_state: 'OPEN', delete_event_id: null,
            ledger_seq: null, ledger_hash: null }] });
        }
        if (sql.includes('has_live')) {
          return Promise.resolve({ rows: [{ has_live: false, has_open_grants: false }] });
        }
        if (sql.includes('FROM foundation.client_file_attempts')
          || sql.includes('FROM foundation.client_file_sanitized')) { return Promise.resolve({ rows: [] }); }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    };
    const pool = { connect: () => Promise.resolve(client) };
    const ports = {
      ledger: {
        currentHead: () => Promise.resolve({ confirmedGeneration: 3, headSeq: 0, headHash: '',
          attestedAfterRestore: true }),
        appendDeletionEvent: () => Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')),
        verifyLineage: () => Promise.resolve({ continuous: true, headSeq: 0, headHash: '' }),
        readDeletionEvents: () => Promise.resolve([]),
      },
      storage: { objectExists: () => Promise.resolve(false), deleteObject: () => Promise.resolve() },
    } as never;
    const failure = await runClientFileRetentionPass(pool as never, ports)
      .catch((error: unknown) => error);
    // A ledger append that cannot be confirmed is a dependency outage, not an internal error: the
    // deletion stays unconfirmed and the client gets `503 NOT_READY` on the next attempt.
    expect(failure).toBeInstanceOf(RequestFailure);
    expect((failure as RequestFailure).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect((failure as RequestFailure).getStatus()).toBe(503);
    expect(statements.some((sql) => sql === 'COMMIT')).toBe(true);
  });
});

afterEach(() => { /* each harness owns its own in-memory S3; nothing global to reset */ });
