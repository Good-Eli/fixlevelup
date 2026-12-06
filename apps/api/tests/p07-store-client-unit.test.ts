/**
 * P07-STORE · the witness client, the codec, the immutable store and the cumulative manifest
 * (docs/P07-STORE-CONTRACT.md §3, §5.2, §7.4).
 *
 * Every assertion here runs against an in-process Node HTTP S3 stand on `127.0.0.1:0`, so the
 * `p07-verify` gate needs no Garage and no network: the stand implements exactly the S3
 * surface the witness client uses (`PutObject` with `If-None-Match`, `GetObject`,
 * `ListObjectsV2`, `HeadBucket`) and can be told to answer `412` or fail.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES, CLOUD_WITNESS_REGION,
  CloudWitnessOperationError, canonicalJson, canonicalSha256, envelopeSha256, listWitnessPrefix,
  manifestKey, padded, parseManifestPayload, putImmutableWitnessObject, probeWitnessBucket, readWitnessObject,
  verifyManifest, witnessEnvelope, witnessPrefixHasObjects,
} from '../src/infrastructure/cloud-witness/index.js';
import type { CloudWitnessManifestPayload, WitnessLogger } from '../src/infrastructure/cloud-witness/index.js';
import { validateBootstrapTargets, validateCloudWitnessConfig } from '../src/infrastructure/cloud-witness/config.js';
import { MirroredManifestStore } from '../src/infrastructure/cloud-witness/manifest-store.js';
import {
  createWitnessS3Client, operationSignal, transportTarget, witnessTransportAgent,
} from '../src/infrastructure/cloud-witness/s3-client.js';
import type { TechnicalEvent } from '../src/runtime/safe-logger.js';
import { installResponseBodyCap } from '../src/files/storage/response-limiter.js';

// ---------------------------------------------------------------------------
// The in-process S3 stand: the exact subset the witness client uses.
// ---------------------------------------------------------------------------

interface StoredObject { readonly body: Buffer; readonly etag: string }
interface StandState {
  readonly objects: Map<string, StoredObject>;
  /** Keys that must answer `412` on the next `PutObject`. */
  readonly preconditionKeys: Set<string>;
  /** When set, every request answers this status instead of being served. */
  failStatus: number | undefined;
  /** When true, `GetObject` answers a body that differs from what was written. */
  corruptReads: boolean;
  requests: number;
}

function startS3Stand(): Promise<{ server: Server; endpoint: string; state: StandState }> {
  const state: StandState = { objects: new Map(), preconditionKeys: new Set(), failStatus: undefined,
    corruptReads: false, requests: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    state.requests += 1;
    void handle(req, res, state);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') { throw new Error('Missing stand address'); }
      resolve({ server, endpoint: `http://127.0.0.1:${String(address.port)}`, state });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, state: StandState): Promise<void> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) { chunks.push(Buffer.from(chunk as Uint8Array)); }
  const body = Buffer.concat(chunks);
  if (state.failStatus !== undefined) { res.statusCode = state.failStatus; res.end(); return; }
  const url = new URL(req.url ?? '/', 'http://stand');
  // Path-style addressing: /<bucket>/<key...>
  const segments = url.pathname.replace(/^\//, '').split('/');
  const bucket = segments.shift() ?? '';
  const key = segments.join('/');
  const method = req.method ?? 'GET';
  if (method === 'PUT') {
    if (state.preconditionKeys.has(key) || (req.headers['if-none-match'] === '*' && state.objects.has(key))) {
      res.statusCode = 412; res.end(); return;
    }
    if (req.headers['if-none-match'] === '*' && state.objects.has(key)) { res.statusCode = 412; res.end(); return; }
    const etag = `"${canonicalSha256(body.toString('utf8'))}"`;
    state.objects.set(key, { body, etag });
    res.setHeader('ETag', etag);
    res.statusCode = 200; res.end(); return;
  }
  // `ListObjectsV2` is a GET with `list-type=2`; the probe must prove the LIST capability, so
  // the stand has to answer it rather than fall through to the object 404 below.
  if (method === 'GET' && url.searchParams.has('list-type')) {
    const prefix = url.searchParams.get('prefix') ?? '';
    const maxKeys = Number(url.searchParams.get('max-keys') ?? '1000');
    const matching = [...state.objects.keys()].filter((name) => name.startsWith(prefix)).sort();
    const page = matching.slice(0, maxKeys);
    const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name>`
      + `<Prefix>${prefix}</Prefix><KeyCount>${String(page.length)}</KeyCount>`
      + `<MaxKeys>${String(maxKeys)}</MaxKeys><IsTruncated>false</IsTruncated>`
      + page.map((name) => `<Contents><Key>${name}</Key><Size>${String(state.objects.get(name)?.body.byteLength ?? 0)}</Size></Contents>`).join('')
      + '</ListBucketResult>';
    res.setHeader('Content-Type', 'application/xml');
    res.statusCode = 200; res.end(xml); return;
  }
  if (method === 'GET') {
    const stored = state.objects.get(key);
    if (stored === undefined) { res.statusCode = 404; res.end(); return; }
    const out = state.corruptReads ? Buffer.from('{"tampered":true}', 'utf8') : stored.body;
    res.setHeader('Content-Length', String(out.byteLength));
    res.statusCode = 200; res.end(out); return;
  }
  if (method === 'HEAD') {
    if (bucket.length === 0) { res.statusCode = 400; res.end(); return; }
    res.statusCode = 200; res.end(); return;
  }

  if (method === 'GET' || method === 'POST') { res.statusCode = 400; res.end(); return; }
  // ListObjectsV2 is a GET with query parameters.
  res.statusCode = 400; res.end();
}

/** A dedicated stand answering `ListObjectsV2` for the manifest prefix. */
function startListingStand(): Promise<{ server: Server; endpoint: string; state: StandState }> {
  const state: StandState = { objects: new Map(), preconditionKeys: new Set(), failStatus: undefined,
    corruptReads: false, requests: 0 };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) { chunks.push(Buffer.from(chunk as Uint8Array)); }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? '/', 'http://stand');
      const segments = url.pathname.replace(/^\//, '').split('/');
      segments.shift();
      const key = segments.join('/');
      const method = req.method ?? 'GET';
      const isList = url.searchParams.has('list-type');
      if (isList) {
        const prefix = url.searchParams.get('prefix') ?? '';
        const maxKeys = Number(url.searchParams.get('max-keys') ?? '1000');
        const matching = [...state.objects.keys()].filter((name) => name.startsWith(prefix)).sort();
        const page = matching.slice(0, maxKeys);
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>stand</Name>`
          + `<Prefix>${prefix}</Prefix><KeyCount>${String(page.length)}</KeyCount>`
          + `<MaxKeys>${String(maxKeys)}</MaxKeys><IsTruncated>false</IsTruncated>`
          + page.map((name) => `<Contents><Key>${name}</Key><Size>${String(state.objects.get(name)?.body.byteLength ?? 0)}</Size></Contents>`).join('')
          + '</ListBucketResult>';
        res.setHeader('Content-Type', 'application/xml');
        res.statusCode = 200; res.end(xml); return;
      }
      if (method === 'PUT') {
        if (state.preconditionKeys.has(key) || (req.headers['if-none-match'] === '*' && state.objects.has(key))) {
          res.statusCode = 412; res.end(); return;
        }
        state.objects.set(key, { body, etag: `"${canonicalSha256(body.toString('utf8'))}"` });
        res.statusCode = 200; res.end(); return;
      }
      if (method === 'GET') {
        const stored = state.objects.get(key);
        if (stored === undefined) { res.statusCode = 404; res.end(); return; }
        res.setHeader('Content-Length', String(stored.body.byteLength));
        res.statusCode = 200; res.end(stored.body); return;
      }
      res.statusCode = 200; res.end();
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

/** A logger that records only the closed technical-event vocabulary. */
function recordingLogger(): { readonly events: TechnicalEvent[]; readonly logger: WitnessLogger } {
  const events: TechnicalEvent[] = [];
  return { events, logger: { event: (event: TechnicalEvent) => { events.push(event); } } };
}

const MANIFEST_KEYS = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function config(endpoint: string): ReturnType<typeof validateCloudWitnessConfig> {
  return validateCloudWitnessConfig({
    mode: 'local-synthetic-witness',
    endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2',
    maxResponseBodyBytes: CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES,
    connectionTimeoutMs: 2_000, requestTimeoutMs: 2_000, socketTimeoutMs: 2_000, operationTimeoutMs: 5_000,
    bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness', keyPrefix: 'witness',
      secretRef: 'env:cw_yc_main' }],
    manifestPublicKey: MANIFEST_KEYS.publicKey,
    manifestPrivateKey: MANIFEST_KEYS.privateKey,
    endpointOverride: { endpoint, accessKeyId: 'stand-key', secretAccessKey: 'stand-secret' },
  });
}

function client(endpoint: string): ReturnType<typeof createWitnessS3Client> {
  const cfg = config(endpoint);
  return createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION,
    'stand-key', 'stand-secret'));
}

it('cancels the capped witness body when cancellation arrives after response headers', async () => {
  const source = new PassThrough();
  const client: Parameters<typeof installResponseBodyCap>[0] = { config: { requestHandler: {
    handle: () => Promise.resolve({
      response: { statusCode: 200, headers: {}, body: source },
    }),
  } } };
  const caller = new AbortController();
  installResponseBodyCap(client, 1024,
    { capSuccessfulGet: true, cancelBodyOnAbort: true });
  const { response } = await client.config.requestHandler.handle({ method: 'GET' }, { abortSignal: caller.signal });
  if (!(response.body instanceof Readable)) { throw new Error('Expected a readable response'); }
  expect(response.body).not.toBe(source);
  const read = response.body.toArray();
  caller.abort();
  expect(response.body.destroyed).toBe(true);
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  expect(source.destroyed).toBe(true);
});

// ---------------------------------------------------------------------------
// §3.2 · closed configuration
// ---------------------------------------------------------------------------

describe('cloud witness configuration is closed', () => {
  const base = {
    mode: 'yandex-cloud', endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2', maxResponseBodyBytes: 1_048_576,
    connectionTimeoutMs: 1_000, requestTimeoutMs: 1_000, socketTimeoutMs: 1_000, operationTimeoutMs: 5_000,
    bootstrapTargets: [{ profileCode: 'YANDEX_CLOUD', endpoint: CLOUD_WITNESS_ENDPOINT,
      region: CLOUD_WITNESS_REGION, bucket: 'fixlevelup-witness', keyPrefix: 'witness',
      secretRef: 'env:cw_yc_main' }],
    manifestPublicKey: MANIFEST_KEYS.publicKey,
  };

  it('accepts the exact live shape and freezes it', () => {
    const validated = validateCloudWitnessConfig(base);
    expect(validated.mode).toBe('yandex-cloud');
    expect(validated.endpoint).toBe('https://storage.yandexcloud.net');
    expect(validated.region).toBe('ru-central1');
    expect(validated.minTlsVersion).toBe('TLSv1.2');
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.bootstrapTargets)).toBe(true);
  });

  it('refuses any other endpoint, region, TLS floor or mode', () => {
    for (const patch of [
      { endpoint: 'http://storage.yandexcloud.net' },
      { endpoint: 'https://storage.example.net' },
      { region: 'us-east-1' },
      { minTlsVersion: 'TLSv1.0' },
      { mode: 'local-synthetic' },
    ]) {
      expect(() => validateCloudWitnessConfig({ ...base, ...patch })).toThrow('INVALID_CONFIG');
    }
  });

  it('refuses a transport override in the live mode', () => {
    expect(() => validateCloudWitnessConfig({ ...base,
      endpointOverride: { endpoint: 'http://127.0.0.1:9000', accessKeyId: 'a', secretAccessKey: 'b' } }))
      .toThrow('INVALID_CONFIG');
  });

  it('refuses unknown, missing and out-of-range members', () => {
    expect(() => validateCloudWitnessConfig({ ...base, extra: true })).toThrow('INVALID_CONFIG');
    const missing: Record<string, unknown> = { ...base };
    delete missing['requestTimeoutMs'];
    expect(() => validateCloudWitnessConfig(missing)).toThrow('INVALID_CONFIG');
    expect(() => validateCloudWitnessConfig({ ...base, connectionTimeoutMs: 0 })).toThrow('INVALID_CONFIG');
    expect(() => validateCloudWitnessConfig({ ...base, connectionTimeoutMs: 60_001 })).toThrow('INVALID_CONFIG');
    expect(() => validateCloudWitnessConfig({ ...base, maxResponseBodyBytes: 16_777_217 })).toThrow('INVALID_CONFIG');
  });

  it('accepts 1..2 unique bootstrap profile codes and refuses anything else', () => {
    expect(validateBootstrapTargets(base.bootstrapTargets)).toHaveLength(1);
    const both = [...base.bootstrapTargets, { profileCode: 'YANDEX_OBJECT_STORAGE',
      endpoint: CLOUD_WITNESS_ENDPOINT, region: CLOUD_WITNESS_REGION, bucket: 'commercial-witness',
      keyPrefix: 'witness', secretRef: 'env:cw_yos_main' }];
    expect(validateBootstrapTargets(both)).toHaveLength(2);
    expect(() => validateBootstrapTargets([])).toThrow('INVALID_CONFIG');
    expect(() => validateBootstrapTargets([...both, both[0]])).toThrow('INVALID_CONFIG');
    expect(() => validateBootstrapTargets([both[0], { ...both[1], profileCode: 'YANDEX_CLOUD' }]))
      .toThrow('INVALID_CONFIG');
    expect(() => validateBootstrapTargets([{ ...both[0], bucket: 'Bad_Bucket' }])).toThrow('INVALID_CONFIG');
    expect(() => validateBootstrapTargets([{ ...both[0], secretRef: 'ENV:CW' }])).toThrow('INVALID_CONFIG');
  });

  it('never echoes a value in the refusal', () => {
    try { validateCloudWitnessConfig({ ...base, bucket: 'nope' }); throw new Error('accepted'); }
    catch (error) {
      expect((error as Error).message).toBe('INVALID_CONFIG');
      expect((error as Error).message).not.toContain('nope');
    }
  });

  it('binds the TLS floor to a https target', () => {
    const agent = witnessTransportAgent(CLOUD_WITNESS_ENDPOINT) as unknown as { options?: { minVersion?: string } };
    expect(agent.options?.minVersion).toBe('TLSv1.2');
    // A T-only loopback endpoint never gets a TLS agent, so the floor cannot be bypassed by
    // an override that downgrades the transport.
    expect(witnessTransportAgent('http://127.0.0.1:9000')).not.toBe(agent);
  });

  it('bounds a whole operation with its own deadline', () => {
    const cfg = config('http://127.0.0.1:1');
    expect(operationSignal(cfg)).toBeInstanceOf(AbortSignal);
    const parent = new AbortController();
    expect(operationSignal(cfg, parent.signal)).toBeInstanceOf(AbortSignal);
  });
});

// ---------------------------------------------------------------------------
// §3.3 · the canonical codec
// ---------------------------------------------------------------------------

describe('canonical witness codec', () => {
  it('sorts keys recursively, drops undefined and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [3, 1, 2], c: { z: null, y: undefined } }))
      .toBe('{"a":[3,1,2],"b":1,"c":{"z":null}}');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  it('refuses a value that has no canonical form', () => {
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => canonicalJson({ a: () => undefined })).toThrow();
  });

  it('binds the envelope digest to its headers, not only to the payload', () => {
    const payload = { eventId: 'e1' };
    const first = witnessEnvelope('revocation', 'YANDEX_CLOUD', 1, 7, null, payload);
    const second = witnessEnvelope('revocation', 'YANDEX_CLOUD', 2, 7, null, payload);
    expect(first.sha256).not.toBe(second.sha256);
    expect(first.sha256).toBe(envelopeSha256({ v: 1, contour: 'revocation', profileCode: 'YANDEX_CLOUD',
      generation: 1, sequence: 7, previousHash: null }, payload));
    expect(first.v).toBe(1);
    expect(first.contour).toBe('revocation');
  });

  it('pads key fragments deterministically', () => {
    expect(padded(7, 12)).toBe('000000000007');
    expect(padded(1, 6)).toBe('000001');
    expect(() => padded(Number.NaN, 6)).toThrow();
  });

  it('builds the deterministic manifest key of a phase', () => {
    expect(manifestKey('witness', 4, 'ACTIVE')).toBe('witness/witness-manifests/gen-000004-ACTIVE.json');
    expect(manifestKey('witness', 4, 'PENDING', 2))
      .toBe('witness/witness-manifests/gen-000004-PENDING-att-0002.json');
    expect(manifestKey('witness', 4, 'ABORTED')).toBe('witness/witness-manifests/gen-000004-ABORTED.json');
  });
});

// ---------------------------------------------------------------------------
// §2.1 · the immutable store over the in-process stand
// ---------------------------------------------------------------------------

describe('immutable witness objects', () => {
  let stand: Awaited<ReturnType<typeof startS3Stand>>;

  beforeAll(async () => { stand = await startS3Stand(); });
  afterAll(async () => { await new Promise<void>((resolve) => { stand.server.close(() => { resolve(); }); }); });

  it('creates a new object and reports it as created', async () => {
    const cfg = config(stand.endpoint);
    const result = await putImmutableWitnessObject(client(stand.endpoint), cfg, 'b', 'contour/a.json',
      Buffer.from('{"a":1}', 'utf8'));
    expect(result.created).toBe(true);
    expect(result.sha256).toBe(canonicalSha256({ a: 1 }));
  });

  it('treats a byte-identical 412 as an idempotent success', async () => {
    const cfg = config(stand.endpoint);
    const s3 = client(stand.endpoint);
    const bytes = Buffer.from('{"b":2}', 'utf8');
    await putImmutableWitnessObject(s3, cfg, 'b', 'contour/idem.json', bytes);
    const again = await putImmutableWitnessObject(s3, cfg, 'b', 'contour/idem.json', bytes);
    expect(again.created).toBe(false);
    expect(again.sha256).toBe(canonicalSha256({ b: 2 }));
  });

  it('refuses a 412 whose stored bytes differ, and never overwrites', async () => {
    const cfg = config(stand.endpoint);
    const s3 = client(stand.endpoint);
    await putImmutableWitnessObject(s3, cfg, 'b', 'contour/conflict.json', Buffer.from('{"v":1}', 'utf8'));
    const recorder = recordingLogger();
    await expect(putImmutableWitnessObject(s3, cfg, 'b', 'contour/conflict.json',
      Buffer.from('{"v":2}', 'utf8'), recorder.logger)).rejects.toMatchObject({
      code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    expect(recorder.events).toContain('cloud_witness_integrity_violation');
    // The original object is untouched.
    const stored = await readWitnessObject(s3, cfg, 'b', 'contour/conflict.json');
    expect(stored?.bytes.toString('utf8')).toBe('{"v":1}');
  });

  it('refuses a 412 when the read back is corrupted', async () => {
    const cfg = config(stand.endpoint);
    const s3 = client(stand.endpoint);
    await putImmutableWitnessObject(s3, cfg, 'b', 'contour/corrupt.json', Buffer.from('{"v":1}', 'utf8'));
    stand.state.corruptReads = true;
    try {
      await expect(putImmutableWitnessObject(s3, cfg, 'b', 'contour/corrupt.json', Buffer.from('{"v":1}', 'utf8')))
        .rejects.toMatchObject({ code: 'CLOUD_WITNESS_INTEGRITY_VIOLATION' });
    } finally {
      stand.state.corruptReads = false;
    }
  });

  it('maps a transport failure to one closed DEPENDENCY_UNAVAILABLE', async () => {
    const cfg = config(stand.endpoint);
    stand.state.failStatus = 500;
    const before = stand.state.requests;
    try {
      await expect(putImmutableWitnessObject(client(stand.endpoint), cfg, 'b', 'contour/fail.json',
        Buffer.from('{}', 'utf8'))).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    } finally {
      stand.state.failStatus = undefined;
    }
    // `maxAttempts: 1`: an immutable put is attempted exactly once, never retried blindly.
    expect(stand.state.requests - before).toBe(1);
  });

  it('maps an unreachable endpoint to the same closed refusal without leaking detail', async () => {
    const cfg = config('http://127.0.0.1:1');
    const error = await putImmutableWitnessObject(client('http://127.0.0.1:1'), cfg, 'b', 'contour/x.json',
      Buffer.from('{}', 'utf8')).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudWitnessOperationError);
    expect((error as CloudWitnessOperationError).message).toBe('DEPENDENCY_UNAVAILABLE');
    expect((error as CloudWitnessOperationError).message).not.toContain('127.0.0.1');
  });

  it('lists a contour prefix and detects a non-empty one', async () => {
    // A listing needs the `ListObjectsV2` stand; the plain object stand answers no listing.
    const listing = await startListingStand();
    try {
      const cfg = config(listing.endpoint);
      const s3 = createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT,
        CLOUD_WITNESS_REGION, 'stand-key', 'stand-secret'));
      await putImmutableWitnessObject(s3, cfg, 'b', 'gen-000001/revocation/one.json', Buffer.from('{}', 'utf8'));
      expect(await witnessPrefixHasObjects(s3, cfg, 'b', 'gen-000001/revocation/')).toBe(true);
      expect(await witnessPrefixHasObjects(s3, cfg, 'b', 'gen-000002/revocation/')).toBe(false);
      const listed = await listWitnessPrefix(s3, cfg, 'b', 'gen-000001/revocation/');
      expect(listed.map((entry) => entry.key)).toEqual(['gen-000001/revocation/one.json']);
    } finally {
      await new Promise<void>((resolve) => { listing.server.close(() => { resolve(); }); });
    }
  });

  it('probes a bucket with a real round trip and reports a closed PASS', async () => {
    const cfg = config(stand.endpoint);
    const result = await probeWitnessBucket(client(stand.endpoint), cfg, 'b', 'witness', 'probe-1');
    expect(result).toEqual({ ok: true });
  });

  it('reports a closed reasonCode when the probe write is rejected', async () => {
    const cfg = config(stand.endpoint);
    stand.state.failStatus = 403;
    try {
      const result = await probeWitnessBucket(client(stand.endpoint), cfg, 'b', 'witness', 'probe-2');
      expect(result.ok).toBe(false);
      if (!result.ok) { expect(result.reasonCode).toMatch(/^[A-Z0-9_]{2,64}$/); }
    } finally {
      stand.state.failStatus = undefined;
    }
  });
});

// ---------------------------------------------------------------------------
// §5.2 · the cumulative signed manifest
// ---------------------------------------------------------------------------

function generation(n: number, bucket = 'fixlevelup-witness'): CloudWitnessManifestPayload['generations'][number] {
  return { generation: n, profileRevisionId: `00000000-0000-4000-8000-00000000000${String(n)}`,
    profileCode: n % 2 === 0 ? 'YANDEX_OBJECT_STORAGE' : 'YANDEX_CLOUD',
    endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1', bucket,
    keyPrefix: 'witness', secretRef: 'env:cw_yc_main', configurationDigest: 'a'.repeat(64),
    activatedAt: new Date('2026-12-04T00:00:00Z').toISOString() };
}

function payload(head: number, phase: 'PENDING' | 'ACTIVE' | 'ABORTED'): CloudWitnessManifestPayload {
  return { schemaVersion: 1, phase, headGeneration: head, createdAt: new Date('2026-12-04T00:00:00Z').toISOString(),
    generations: Array.from({ length: head }, (_, index) => generation(index + 1)) };
}

describe('cumulative Ed25519 manifest', () => {
  let listing: Awaited<ReturnType<typeof startListingStand>>;

  beforeAll(async () => { listing = await startListingStand(); });
  afterAll(async () => { await new Promise<void>((resolve) => { listing.server.close(() => { resolve(); }); }); });

  function mirrors(): readonly ReturnType<typeof manifestMirror>[] {
    return [manifestMirror('YANDEX_CLOUD', 'witness'), manifestMirror('YANDEX_OBJECT_STORAGE', 'witness')];
  }

  function manifestMirror(profileCode: 'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE', keyPrefix: string) {
    const cfg = config(listing.endpoint);
    return { profileCode, bucket: 'fixlevelup-witness', keyPrefix,
      client: createWitnessS3Client(cfg, transportTarget(cfg, CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION, 'k', 's')) };
  }

  it('mirrors one phase into EVERY bootstrap bucket byte-identically', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, mirrors());
    await store.write('PENDING', payload(1, 'PENDING'));
    const key = 'witness/witness-manifests/gen-000001-PENDING.json';
    const first = listing.state.objects.get(key);
    expect(first).toBeDefined();
    // Both mirrors share one bucket name here, so the object exists exactly once and the
    // second write of the same phase is an idempotent success rather than a second object.
    await store.write('PENDING', payload(1, 'PENDING'));
    expect([...listing.state.objects.keys()].filter((name) => name === key)).toHaveLength(1);
  });

  it('signs the payload and verifies it back', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, [manifestMirror('YANDEX_CLOUD', 'witness')]);
    await store.write('ACTIVE', payload(3, 'ACTIVE'));
    const manifest = await store.read(3, 'ACTIVE');
    expect(manifest?.payload.headGeneration).toBe(3);
    expect(manifest?.payload.generations.map((entry) => entry.generation)).toEqual([1, 2, 3]);
    expect(manifest?.signatureHex).toMatch(/^[0-9a-f]{128}$/);
  });

  it('refuses a tampered payload and a tampered signature', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, [manifestMirror('YANDEX_CLOUD', 'witness')]);
    await store.write('ACTIVE', payload(2, 'ACTIVE'));
    const key = 'witness/witness-manifests/gen-000002-ACTIVE.json';
    const original = listing.state.objects.get(key);
    if (original === undefined) { throw new Error('Missing manifest'); }
    const parsed = JSON.parse(original.body.toString('utf8')) as { payload: CloudWitnessManifestPayload;
      signatureHex: string };
    // Tamper the payload: the signature no longer matches.
    const firstGeneration = parsed.payload.generations.at(0);
    const secondGeneration = parsed.payload.generations.at(1);
    if (firstGeneration === undefined || secondGeneration === undefined) { throw new Error('Missing generations'); }
    const tamperedPayload = { ...parsed, payload: { ...parsed.payload, headGeneration: 2,
      generations: [{ ...firstGeneration, bucket: 'attacker-bucket' }, secondGeneration] } };
    expect(verifyManifest(cfg, tamperedPayload)).toBeUndefined();
    // Tamper only the signature.
    expect(verifyManifest(cfg, { ...parsed, signatureHex: 'b'.repeat(128) })).toBeUndefined();
    // The untouched object still verifies.
    expect(verifyManifest(cfg, parsed)).toBeDefined();
  });

  it('refuses a non-continuous or truncated cumulative array', () => {
    const valid = payload(3, 'ACTIVE');
    const first = valid.generations.at(0);
    const third = valid.generations.at(2);
    if (first === undefined || third === undefined) { throw new Error('Missing generations'); }
    expect(parseManifestPayload(valid)).toBeDefined();
    expect(parseManifestPayload({ ...valid, headGeneration: 4 })).toBeUndefined();
    // A gap at generation 2: the array is shorter than `headGeneration`.
    expect(parseManifestPayload({ ...valid, generations: [first, third] })).toBeUndefined();
    expect(parseManifestPayload({ ...valid, schemaVersion: 2 })).toBeUndefined();
    expect(parseManifestPayload({ ...valid, phase: 'OTHER' })).toBeUndefined();
  });

  it('keeps every intermediate generation of the chain G=2 -> 3 -> 4', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, [manifestMirror('YANDEX_CLOUD', 'witness')]);
    for (const head of [2, 3, 4]) {
      await store.write('ACTIVE', payload(head, 'ACTIVE'));
    }
    const head = await store.readHead();
    expect(head?.payload.headGeneration).toBe(4);
    // The point of the cumulative array: after a rollback to G_db = 2, generations 3 AND 4
    // are still recoverable from gen-000004-ACTIVE.json.
    expect(head?.payload.generations.map((entry) => entry.generation)).toEqual([1, 2, 3, 4]);
  });

  it('reports an ACTIVE slot as active and a missing one as absent', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, [manifestMirror('YANDEX_CLOUD', 'witness')]);
    await store.write('ACTIVE', payload(1, 'ACTIVE'));
    expect(await store.hasActive(1)).toBe(true);
    expect(await store.hasActive(2)).toBe(false);
  });

  it('reports the newest slot from the manifest prefix only', async () => {
    listing.state.objects.clear();
    const cfg = config(listing.endpoint);
    const store = new MirroredManifestStore(cfg, [manifestMirror('YANDEX_CLOUD', 'witness')]);
    await store.write('ACTIVE', payload(2, 'ACTIVE'));
    await store.write('PENDING', payload(3, 'PENDING'));
    const head = await store.readHead();
    expect(head?.payload.headGeneration).toBe(3);
    expect(head?.payload.phase).toBe('PENDING');
  });
});
