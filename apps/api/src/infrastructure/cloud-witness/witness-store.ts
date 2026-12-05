/**
 * P07-STORE · the immutable object primitives of the witness store
 * (docs/P07-STORE-CONTRACT.md §2.1, §3.3).
 *
 * The single write primitive is `putImmutableWitnessObject`: a `PutObject` with
 * `If-None-Match: '*'`, so an existing key can never be overwritten. A `412
 * PreconditionFailed` is NOT a failure by itself — it means "somebody got there first",
 * and the only correct answer is to read the object back and compare:
 *
 *  - byte-identical AND same SHA-256 → idempotent success (a retried `prepare`, a
 *    re-run catch-up, a replayed `Switch` phase);
 *  - any difference in bytes, digest or length, or a failed read → immediate fail-closed
 *    `CLOUD_WITNESS_INTEGRITY_VIOLATION` plus the `cloud_witness_integrity_violation`
 *    technical event. The object is never overwritten and never deleted.
 *
 * Every other failure (network, timeout, TLS, credentials, `403`/`404`/`5xx`, an oversized
 * response) is one closed `DEPENDENCY_UNAVAILABLE`: no raw SDK message, request id, URL,
 * bucket name or credential reaches a caller or a log.
 */
import {
  GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3ServiceException,
} from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { sha256Hex } from './codec.js';
import type { CloudWitnessConfig } from './config.js';
import { CloudWitnessOperationError, witnessFailure } from './errors.js';
import type { TechnicalEvent } from '../../runtime/safe-logger.js';

/** The technical-event sink: only the closed `TechnicalEvent` vocabulary is accepted. */
export interface WitnessLogger {
  event(event: TechnicalEvent): void;
}

/** One listed object of a contour prefix. */
export interface WitnessObjectRef {
  readonly key: string;
  readonly size: number;
  readonly etag: string | undefined;
}

/** One object read back from the bucket. */
export interface WitnessObject {
  readonly bytes: Buffer;
  readonly sha256: string;
}

/** The result of one immutable put. */
export interface ImmutablePutResult {
  /** `true` when this call created the object, `false` when an identical object existed. */
  readonly created: boolean;
  readonly sha256: string;
}

/** The closed result of a bucket probe (§4.3 phase B). */
export type BucketProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasonCode: string };

function unavailable(): never { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
function integrityViolation(): never { return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION'); }

/**
 * The SDK's `PreconditionFailed` status.
 *
 * `@aws-sdk/client-s3` surfaces a failed precondition as a `S3ServiceException` with
 * `$metadata.httpStatusCode === 412`. Anything else — including a `412` from a non-S3
 * source — is not this branch: it falls through to the closed refusal.
 */
function isPreconditionFailed(error: unknown): boolean {
  if (!(error instanceof S3ServiceException)) { return false; }
  return error.$metadata.httpStatusCode === 412;
}

/**
 * Writes one immutable object, tolerating only an IDENTICAL existing object.
 *
 * `body` must already be the canonical byte representation of the value, so the `412`
 * comparison is a byte comparison of two values produced by the same codec.
 */
export async function putImmutableWitnessObject(client: S3Client, config: CloudWitnessConfig,
  bucket: string, key: string, body: Buffer, logger?: WitnessLogger): Promise<ImmutablePutResult> {
  const digest = sha256Hex(body);
  // ONE deadline for the whole put-and-verify sequence: a slow read-back after a `412` must
  // not get a fresh budget, or a hung GET could hold a critical write open indefinitely.
  const signal = AbortSignal.timeout(config.operationTimeoutMs);
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: body, ContentLength: body.byteLength,
      ContentType: 'application/json', IfNoneMatch: '*',
    }), { abortSignal: signal });
    return Object.freeze({ created: true, sha256: digest });
  } catch (error: unknown) {
    if (!isPreconditionFailed(error)) {
      logger?.event('cloud_witness_unavailable');
      return unavailable();
    }
  }
  // 412: the key exists. Read it back and compare bytes AND digest. A mismatch is a real
  // integrity violation (two writers disagree about one immutable slot), never a retry.
  // The SAME `signal` bounds this read: the operation deadline is shared.
  //
  // §2.1(56–58): a FAILED read-back is part of the integrity branch, not a generic dependency
  // refusal. `readWitnessObject` throws `DEPENDENCY_UNAVAILABLE` for a timeout, a `403`, a
  // `5xx` or an oversized body; letting that escape would skip the mandatory
  // `cloud_witness_integrity_violation` classification (and the technical event) for the one
  // case that matters most — an existing immutable slot nobody can verify.
  let existing: WitnessObject | undefined;
  try {
    existing = await readWitnessObject(client, config, bucket, key, signal);
  } catch {
    logger?.event('cloud_witness_integrity_violation');
    return integrityViolation();
  }
  if (existing === undefined) {
    logger?.event('cloud_witness_integrity_violation');
    return integrityViolation();
  }
  if (existing.bytes.byteLength !== body.byteLength || existing.sha256 !== digest
    || !existing.bytes.equals(body)) {
    logger?.event('cloud_witness_integrity_violation');
    return integrityViolation();
  }
  return Object.freeze({ created: false, sha256: digest });
}

/**
 * Reads one object.
 *
 * `undefined` means the object GENUINELY DOES NOT EXIST (`404` / `NoSuchKey`). Every other
 * outcome — a timeout, a `403`, a `5xx`, a `404 NoSuchBucket`, a failed or oversized body read —
 * THROWS the closed `DEPENDENCY_UNAVAILABLE`. Collapsing "unavailable" into "absent" is what would
 * let a transient outage look like a proven-empty history, and a restore would then apply zero
 * post-snapshot revocations and report success.
 *
 * A response larger than `maxResponseBodyBytes` is refused by the transport cap installed
 * in `s3-client.ts`; here a body that still exceeds the bound is a closed refusal too.
 */
export async function readWitnessObject(client: S3Client, config: CloudWitnessConfig,
  bucket: string, key: string, parent?: AbortSignal): Promise<WitnessObject | undefined> {
  const signal = parent === undefined ? AbortSignal.timeout(config.operationTimeoutMs)
    : AbortSignal.any([parent, AbortSignal.timeout(config.operationTimeoutMs)]);
  let response;
  try {
    response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
  } catch (error: unknown) {
    if (isAbsent(error)) { return undefined; }
    throw new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE');
  }
  let bytes: Buffer | undefined;
  try {
    bytes = await collectBounded(response.Body, config.maxResponseBodyBytes);
  } catch {
    // §2.1(55): the body read is part of the SAME closed refusal as the request. The transport
    // cap installed in `s3-client.ts` answers an oversized body with `ResponseBodyLimitError`,
    // and a broken stream rejects the collector as well; either way the raw error must not escape
    // as a `500`, so both collapse into one `DEPENDENCY_UNAVAILABLE`.
    throw new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE');
  }
  // An oversized body is NOT absence: it is evidence that cannot be trusted.
  if (bytes === undefined) { throw new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE'); }
  return Object.freeze({ bytes, sha256: sha256Hex(bytes) });
}

/** Whether a transport error means "this key does not exist" rather than "cannot be read". */
function isAbsent(error: unknown): boolean {
  const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
  const name = error instanceof Error ? error.name : '';
  // A missing BUCKET is not a missing OBJECT. `NoSuchBucket` on `GetObject` means the whole
  // contour is unreachable (deleted/renamed bucket, wrong credentials, wrong endpoint), so it
  // must stay a closed `DEPENDENCY_UNAVAILABLE`; reporting it as "object absent" would present an
  // unreachable history as a proven-empty one and let a restore apply zero events.
  if (name === 'NoSuchBucket') { return false; }
  if (status === 404) { return true; }
  return name === 'NoSuchKey' || name === 'NotFound';
}

/** Drains a body into a Buffer, refusing anything above the technical cap. */
async function collectBounded(body: unknown, limit: number): Promise<Buffer | undefined> {
  const transformToByteArray = (body as { transformToByteArray?: unknown } | null)?.transformToByteArray;
  if (typeof transformToByteArray === 'function') {
    const bytes = await (transformToByteArray as () => Promise<Uint8Array>).call(body);
    if (bytes.byteLength > limit) { return undefined; }
    return Buffer.from(bytes);
  }
  const stream = body as { on?: unknown } | null;
  if (stream === null || typeof stream !== 'object' || typeof stream.on !== 'function') { return undefined; }
  const chunks: Buffer[] = [];
  let size = 0;
  const readable = body as NodeJS.ReadableStream;
  return new Promise<Buffer | undefined>((resolve) => {
    readable.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > limit) { resolve(undefined); return; }
      chunks.push(chunk);
    });
    readable.on('end', () => { resolve(Buffer.concat(chunks)); });
    readable.on('error', () => { resolve(undefined); });
  });
}

/**
 * Lists one contour prefix.
 *
 * The caller passes a prefix that already ends at a contour boundary
 * (`<keyPrefix>/gen-<G>/<contour>/`), which is what keeps `witness-manifests/` and
 * `probes/` out of the event listing by construction rather than by filtering.
 */
export async function listWitnessPrefix(client: S3Client, config: CloudWitnessConfig,
  bucket: string, prefix: string): Promise<readonly WitnessObjectRef[]> {
  const objects: WitnessObjectRef[] = [];
  let token: string | undefined;
  const seenTokens = new Set<string>();
  // A bounded pagination loop: a runaway listing is a closed refusal, not an OOM.
  for (let page = 0; page < 64; page += 1) {
    const signal = AbortSignal.timeout(config.operationTimeoutMs);
    let response;
    try {
      response = await client.send(new ListObjectsV2Command({
        Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000,
      }), { abortSignal: signal });
    } catch {
      return unavailable();
    }
    for (const entry of response.Contents ?? []) {
      if (entry.Key === undefined) { continue; }
      objects.push(Object.freeze({ key: entry.Key, size: entry.Size ?? 0, etag: entry.ETag }));
    }
    if (response.IsTruncated !== true) { return Object.freeze(objects); }
    token = response.NextContinuationToken;
    // A truncated page WITHOUT a continuation token is a malformed answer: returning the
    // accumulated prefix would present a PARTIAL history as complete, hiding revocations. It
    // is a closed refusal instead.
    if (token === undefined || token.length === 0) { return unavailable(); }
    if (seenTokens.has(token)) { return unavailable(); }
    seenTokens.add(token);
  }
  return unavailable();
}

/** Whether a contour prefix has at least one object (a bounded `MaxKeys: 1` listing). */
export async function witnessPrefixHasObjects(client: S3Client, config: CloudWitnessConfig,
  bucket: string, prefix: string): Promise<boolean> {
  const signal = AbortSignal.timeout(config.operationTimeoutMs);
  try {
    const response = await client.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, MaxKeys: 1,
    }), { abortSignal: signal });
    // A missing `KeyCount` is NOT "zero objects": the emptiness answer gates a terminal ABORTED
    // marker, so an unparseable response must fail closed rather than claim the prefix is empty.
    if (typeof response.KeyCount !== 'number') { return unavailable(); }
    return response.KeyCount > 0;
  } catch {
    return unavailable();
  }
}

/**
 * Probes a bucket for the CRM `Probe` command (§4.3 phase B).
 *
 * It performs a real read/write round trip: `HeadBucket` (reachability + credentials), an
 * immutable `PutObject(If-None-Match: '*')` into `<keyPrefix>/probes/<probeId>.json`, and a
 * `GetObject` whose SHA-256 must match. Every failure is translated into one closed
 * `reasonCode`, so a probe never throws and its result can always be committed — including
 * a `FAIL` — outside the database transaction.
 */
export async function probeWitnessBucket(client: S3Client, config: CloudWitnessConfig,
  bucket: string, keyPrefix: string, probeId: string, logger?: WitnessLogger): Promise<BucketProbeResult> {
  const key = `${keyPrefix}/probes/${probeId}.json`;
  const body = Buffer.from(JSON.stringify({ schemaVersion: 1, probeId, kind: 'CLOUD_WITNESS_PROBE' }), 'utf8');
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }),
      { abortSignal: AbortSignal.timeout(config.operationTimeoutMs) });
  } catch (error: unknown) {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: probeReason(error) });
  }
  // A PASS must prove the LIST capability too, not just HEAD/PUT/GET: the recovery path lists
  // contour prefixes, so a credential that cannot list would produce a probe that says PASS
  // while restore is impossible.
  try {
    await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${keyPrefix}/probes/`, MaxKeys: 1 }),
      { abortSignal: AbortSignal.timeout(config.operationTimeoutMs) });
  } catch (error: unknown) {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: probeReason(error) });
  }
  try {
    await putImmutableWitnessObject(client, config, bucket, key, body, logger);
  } catch {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: 'WRITE_REJECTED' });
  }
  // §4.3(232–235): EVERY failure of the probe — including the read-back AFTER a successful
  // PUT — becomes a closed `reasonCode` so the `FAIL` is committed reliably. A `GET` that
  // throws here would otherwise abort the request before phase C and leave no probe and no
  // receipt at all, which is exactly the outcome the contract forbids.
  let read: WitnessObject | undefined;
  try {
    read = await readWitnessObject(client, config, bucket, key);
  } catch {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: 'READ_MISMATCH' });
  }
  if (read === undefined) {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: 'READ_MISMATCH' });
  }
  if (read.sha256 !== sha256Hex(body)) {
    logger?.event('cloud_witness_probe_failed');
    return Object.freeze({ ok: false, reasonCode: 'READ_MISMATCH' });
  }
  return Object.freeze({ ok: true });
}

/**
 * One closed `reasonCode` (`^[A-Z0-9_]{2,64}$`) for a failed probe.
 *
 * Only the HTTP status and the transport class are inspected; the SDK's message, request
 * id, host and headers are never read, so a probe result cannot leak a bucket or a key.
 */
function probeReason(error: unknown): string {
  const status = error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
  if (status === 403) { return 'CREDENTIALS_REJECTED'; }
  if (status === 404) { return 'BUCKET_NOT_FOUND'; }
  if (status === 408 || status === 504) { return 'TIMEOUT'; }
  if (status !== undefined && status >= 500) { return 'UNEXPECTED_RESPONSE'; }
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') { return 'TIMEOUT'; }
  if (name.includes('TLS') || name.includes('Certificate')) { return 'TLS_FAILED'; }
  if (name === 'ResponseBodyLimitError') { return 'RESPONSE_TOO_LARGE'; }
  return 'CONNECT_FAILED';
}
