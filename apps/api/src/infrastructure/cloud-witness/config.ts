/**
 * P07-STORE · the closed operator configuration of the cloud witness
 * (docs/P07-STORE-CONTRACT.md §3.2).
 *
 * Every field is mandatory and validated before any object is constructed: there is no
 * environment lookup, no default credential chain, no metadata service, no default
 * endpoint, no default timeout and no policy number invented here. `validateCloudWitnessConfig`
 * and `CloudWitnessConfig` are package-internal (like MUST3): the public facade `index.ts`
 * exports neither, so no route, handler or test double can read a secret through them.
 *
 * Two modes exist and they are NOT the P03-04 `mode`:
 *  - `yandex-cloud` — the live contour. The endpoint is the single literal
 *    `https://storage.yandexcloud.net`, the region the single literal `ru-central1`, and
 *    TLS 1.2 is the floor. Nothing else is reachable.
 *  - `local-synthetic-witness` — the T-only contour. The stored profile rows keep the
 *    strict `endpoint = 'https://storage.yandexcloud.net'` (migration 043's CHECK is never
 *    relaxed); only the transport is re-routed to an in-process loopback stand through
 *    `WitnessEndpointOverride`.
 */
import { createHash } from 'node:crypto';
import { isCloudWitnessCapability } from '../../authz/capability.js';
import type { CloudWitnessCapability } from '../../authz/capability.js';
import type { CloudWitnessProfileCode } from './types.js';
import { refuse } from './errors.js';

export type WitnessMode = 'yandex-cloud' | 'local-synthetic-witness';

/** The only two profile codes the vocabulary knows (§4.1). */
export const CLOUD_WITNESS_PROFILE_CODES = ['YANDEX_CLOUD', 'YANDEX_OBJECT_STORAGE'] as const;

/** The single live endpoint and region of the Yandex Cloud S3 API. */
export const CLOUD_WITNESS_ENDPOINT = 'https://storage.yandexcloud.net' as const;
export const CLOUD_WITNESS_REGION = 'ru-central1' as const;

export const CLOUD_WITNESS_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/**
 * `key_prefix` — the SAME expression the 043 DDL enforces. The trailing `(?!.*(?:\.\.|//))` is
 * part of the contract, not a convenience: a prefix containing `..` or `//` could address a
 * key outside the intended prefix, so a syntactically wrong value must be a `400` here rather
 * than a `23514` from the database (which would surface as a `500`).
 */
export const CLOUD_WITNESS_KEY_PREFIX = /^(?!.*(?:\.\.|\/\/))[a-z0-9](?:[a-z0-9/_-]{0,126}[a-z0-9_-])?$/;
export const CLOUD_WITNESS_SECRET_REF = /^[a-z0-9][a-z0-9._:/-]{2,159}$/;
export const CLOUD_WITNESS_DIGEST = /^[0-9a-f]{64}$/;
export const CLOUD_WITNESS_REASON_MAX = 500;

/** Technical upper bound of the raw response cap (16 MiB), not a policy value. */
export const CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES = 16_777_216;
const MAX_TIMEOUT_MS = 60_000;

/** One bootstrap target of `CLOUD_WITNESS_BOOTSTRAP_TARGETS` (§3.2). */
export interface CloudWitnessBootstrapTarget {
  readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: typeof CLOUD_WITNESS_ENDPOINT;
  readonly region: typeof CLOUD_WITNESS_REGION;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly secretRef: string;
}

/** Validated, frozen configuration handed to the store and the manifest port. */
export interface CloudWitnessConfig {
  readonly mode: WitnessMode;
  readonly endpoint: typeof CLOUD_WITNESS_ENDPOINT;
  readonly region: typeof CLOUD_WITNESS_REGION;
  readonly minTlsVersion: 'TLSv1.2';
  readonly maxResponseBodyBytes: number;
  readonly connectionTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly socketTimeoutMs: number;
  readonly operationTimeoutMs: number;
  /** The static bootstrap registry: 1..2 unique `profileCode` entries (§3.2). */
  readonly bootstrapTargets: readonly CloudWitnessBootstrapTarget[];
  /** Ed25519 SPKI public key (PEM or base64). Required by every runtime reader. */
  readonly manifestPublicKey: string;
  /** Ed25519 PKCS#8 private key (PEM or base64). Only `SwitchCloudWitnessProfile` needs it. */
  readonly manifestPrivateKey?: string;
  /**
   * T-only transport re-routing (§2.1). It NEVER changes a stored row: the DB keeps the
   * strict endpoint, and only the S3 client's transport target is replaced.
   */
  readonly endpointOverride?: WitnessEndpointOverride;
}

/**
 * T-only: routes the transport of a strict `https://storage.yandexcloud.net` profile to an
 * in-process loopback stand. It carries no credential and is refused in `yandex-cloud` mode.
 */
export interface WitnessEndpointOverride {
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'mode', 'endpoint', 'region', 'minTlsVersion', 'maxResponseBodyBytes',
  'connectionTimeoutMs', 'requestTimeoutMs', 'socketTimeoutMs', 'operationTimeoutMs',
  'bootstrapTargets', 'manifestPublicKey', 'manifestPrivateKey', 'endpointOverride',
]);
const TARGET_KEYS: ReadonlySet<string> = new Set([
  'profileCode', 'endpoint', 'region', 'bucket', 'keyPrefix', 'secretRef',
]);
const OVERRIDE_KEYS: ReadonlySet<string> = new Set(['endpoint', 'accessKeyId', 'secretAccessKey']);
/** Loopback HTTP only: no DNS, no `localhost`, no IPv6, no wildcard, no HTTPS. */
const LOOPBACK_ENDPOINT = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/;
const CREDENTIAL = /^[A-Za-z0-9._~+/=-]{3,256}$/;

export class CloudWitnessConfigError extends Error {
  constructor() { super('INVALID_CONFIG'); this.name = 'CloudWitnessConfigError'; }
}

function invalid(): never { throw new CloudWitnessConfigError(); }

/** Plain writable data properties only: an accessor could answer differently twice. */
function record(value: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { invalid(); }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) { invalid(); }
  const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key)) { invalid(); }
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) { invalid(); }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

function text(record_: Record<string, unknown>, key: string, maxLength: number): string {
  const value = record_[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) { invalid(); }
  return value;
}

function integer(record_: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = record_[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) { invalid(); }
  return value;
}

function pattern(record_: Record<string, unknown>, key: string, expression: RegExp, maxLength: number): string {
  const value = text(record_, key, maxLength);
  if (!expression.test(value)) { invalid(); }
  return value;
}

/** The one canonical loopback shape, with only a trailing slash tolerated. */
function loopback(value: string): string {
  const port = Number(LOOPBACK_ENDPOINT.exec(value)?.[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) { invalid(); }
  return `http://127.0.0.1:${String(port)}`;
}

function isProfileCode(value: unknown): value is CloudWitnessProfileCode {
  return typeof value === 'string' && (CLOUD_WITNESS_PROFILE_CODES as readonly string[]).includes(value);
}

/** One bootstrap target: every network field is validated exactly like a live profile. */
function bootstrapTarget(value: unknown): CloudWitnessBootstrapTarget {
  const entry = record(value, TARGET_KEYS);
  if (!isProfileCode(entry['profileCode'])) { invalid(); }
  if (entry['endpoint'] !== CLOUD_WITNESS_ENDPOINT) { invalid(); }
  if (entry['region'] !== CLOUD_WITNESS_REGION) { invalid(); }
  return Object.freeze({
    profileCode: entry['profileCode'],
    endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION,
    bucket: pattern(entry, 'bucket', CLOUD_WITNESS_BUCKET, 63),
    keyPrefix: pattern(entry, 'keyPrefix', CLOUD_WITNESS_KEY_PREFIX, 128),
    secretRef: pattern(entry, 'secretRef', CLOUD_WITNESS_SECRET_REF, 160),
  });
}

/**
 * `CLOUD_WITNESS_BOOTSTRAP_TARGETS`: a non-empty strict JSON array of 1..2 UNIQUE
 * `profileCode` entries. The registry is what lets a first `YANDEX_CLOUD` activation happen
 * before the commercial `YANDEX_OBJECT_STORAGE` bucket exists, and what makes the signed
 * cumulative manifest findable in the Yandex Cloud buckets themselves — with no manual file
 * for an administrator and after a database rollback.
 */
export function validateBootstrapTargets(value: unknown): readonly CloudWitnessBootstrapTarget[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) { invalid(); }
  const targets = value.map(bootstrapTarget);
  const codes = new Set(targets.map((target) => target.profileCode));
  if (codes.size !== targets.length) { invalid(); }
  return Object.freeze(targets);
}

function endpointOverride(value: unknown, mode: WitnessMode): WitnessEndpointOverride | undefined {
  if (value === undefined) { return undefined; }
  // The override is the T contour only. A live composition may never re-route the transport.
  if (mode !== 'local-synthetic-witness') { invalid(); }
  const entry = record(value, OVERRIDE_KEYS);
  return Object.freeze({
    endpoint: loopback(text(entry, 'endpoint', 512)),
    accessKeyId: pattern(entry, 'accessKeyId', CREDENTIAL, 256),
    secretAccessKey: pattern(entry, 'secretAccessKey', CREDENTIAL, 256),
  });
}

/**
 * Validates one caller config without touching the network.
 *
 * Refusals are one fixed `CloudWitnessConfigError` with the message `INVALID_CONFIG`: a
 * caller never learns which field was wrong, and no value (bucket, key, credential, URL)
 * is echoed back.
 */
export function validateCloudWitnessConfig(input: unknown): CloudWitnessConfig {
  const source = record(input, CONFIG_KEYS);
  const mode = source['mode'];
  if (mode !== 'yandex-cloud' && mode !== 'local-synthetic-witness') { invalid(); }
  // The endpoint and region are literals in BOTH modes: the stored profile row keeps its
  // strict CHECK value even when the transport is re-routed for a test.
  if (source['endpoint'] !== CLOUD_WITNESS_ENDPOINT) { invalid(); }
  if (source['region'] !== CLOUD_WITNESS_REGION) { invalid(); }
  if (source['minTlsVersion'] !== 'TLSv1.2') { invalid(); }
  const override = endpointOverride(source['endpointOverride'], mode);
  if (mode === 'yandex-cloud' && override !== undefined) { invalid(); }
  // §2.1: the synthetic contour is DEFINED by its loopback stand. A synthetic mode without an
  // override would silently talk to the real Yandex endpoint, which is the one thing the
  // T-only mode must never do — so its absence is a refusal, not a default.
  if (mode === 'local-synthetic-witness' && override === undefined) { invalid(); }
  const privateKey = source['manifestPrivateKey'];
  if (privateKey !== undefined && (typeof privateKey !== 'string' || privateKey.length === 0
    || privateKey.length > 8192)) { invalid(); }
  const config: CloudWitnessConfig = Object.freeze({
    mode,
    endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2' as const,
    maxResponseBodyBytes: integer(source, 'maxResponseBodyBytes', 1, CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES),
    connectionTimeoutMs: integer(source, 'connectionTimeoutMs', 1, MAX_TIMEOUT_MS),
    requestTimeoutMs: integer(source, 'requestTimeoutMs', 1, MAX_TIMEOUT_MS),
    socketTimeoutMs: integer(source, 'socketTimeoutMs', 1, MAX_TIMEOUT_MS),
    operationTimeoutMs: integer(source, 'operationTimeoutMs', 1, MAX_TIMEOUT_MS),
    bootstrapTargets: validateBootstrapTargets(source['bootstrapTargets']),
    manifestPublicKey: text(source, 'manifestPublicKey', 8192),
    ...(typeof privateKey === 'string' ? { manifestPrivateKey: privateKey } : {}),
    ...(override === undefined ? {} : { endpointOverride: override }),
  });
  return config;
}

/**
 * The bootstrap target of one profile code, or `undefined`.
 *
 * `SwitchCloudWitnessProfile` refuses with `503 CLOUD_WITNESS_UNAVAILABLE` when the target
 * profile is absent from the registry: without a bucket to mirror the manifest into, the
 * generation could never be recovered after a rollback.
 */
export function bootstrapTargetOf(config: CloudWitnessConfig,
  profileCode: string): CloudWitnessBootstrapTarget | undefined {
  return config.bootstrapTargets.find((target) => target.profileCode === profileCode);
}

/**
 * Loads the validated config from the operator environment (§3.2).
 *
 * The only variable that carries structured data is `CLOUD_WITNESS_BOOTSTRAP_TARGETS` — a
 * strict JSON array of 1..2 UNIQUE `profileCode` entries. Keys are read as PEM/base64
 * material, never logged, and a missing or malformed value is one closed
 * `CLOUD_WITNESS_UNAVAILABLE` with no echo of the input.
 *
 * `CLOUD_WITNESS_MANIFEST_PRIVATE_KEY` is only needed by `SwitchCloudWitnessProfile`; every
 * reader works without it, so it is optional and its absence never weakens verification.
 */
export function loadCloudWitnessConfigFromEnv(env: NodeJS.ProcessEnv): CloudWitnessConfig {
  const raw = env['CLOUD_WITNESS_BOOTSTRAP_TARGETS'];
  if (raw === undefined || raw.trim().length === 0) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  let targets: unknown;
  try { targets = JSON.parse(raw) as unknown; } catch { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  const override = env['CLOUD_WITNESS_ENDPOINT_OVERRIDE'];
  let endpointOverride: WitnessEndpointOverride | undefined;
  if (override !== undefined && override.trim().length > 0) {
    let parsed: unknown;
    try { parsed = JSON.parse(override) as unknown; } catch { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    endpointOverride = parsed as WitnessEndpointOverride;
  }
  const privateKey = env['CLOUD_WITNESS_MANIFEST_PRIVATE_KEY'];
  return validateCloudWitnessConfig({
    mode: env['CLOUD_WITNESS_MODE'],
    endpoint: CLOUD_WITNESS_ENDPOINT,
    region: CLOUD_WITNESS_REGION,
    minTlsVersion: 'TLSv1.2',
    maxResponseBodyBytes: numberFromEnv(env['CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES'], 1_048_576),
    connectionTimeoutMs: numberFromEnv(env['CLOUD_WITNESS_CONNECTION_TIMEOUT_MS'], 3_000),
    requestTimeoutMs: numberFromEnv(env['CLOUD_WITNESS_REQUEST_TIMEOUT_MS'], 10_000),
    socketTimeoutMs: numberFromEnv(env['CLOUD_WITNESS_SOCKET_TIMEOUT_MS'], 10_000),
    operationTimeoutMs: numberFromEnv(env['CLOUD_WITNESS_OPERATION_TIMEOUT_MS'], 30_000),
    bootstrapTargets: targets,
    manifestPublicKey: env['CLOUD_WITNESS_MANIFEST_PUBLIC_KEY'],
    ...(privateKey === undefined || privateKey.length === 0 ? {} : { manifestPrivateKey: privateKey }),
    ...(endpointOverride === undefined ? {} : { endpointOverride }),
  });
}

/**
 * A positive integer from the environment, or the documented default.
 *
 * STORE-22 (§3.2:150-151): an ABSENT or empty variable is the documented default, but a
 * PRESENT and invalid value is a configuration error — never a silent fallback. Substituting
 * the default for an explicit operator value would run the live contour with a policy the
 * operator did not choose (`maxResponseBodyBytes` must be an explicit positive bound, every
 * timeout an integer in `1..60_000`), so the process must fail to start instead. The range
 * itself is enforced by `integer(...)` in `validateCloudWitnessConfig`, i.e. by the SAME
 * closed `CloudWitnessConfigError` this loader already raises for every other bad field.
 */
function numberFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) { return fallback; }
  // Decimal digits only: `Number()` alone would also accept `'1e3'`, `' 10 '`, `'0x10'` and
  // `'10.0'`, none of which is the "positive integer" §3.2 documents.
  const value = /^[0-9]+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  if (!Number.isSafeInteger(value) || value <= 0) { invalid(); }
  return value;
}

/** The domain separator of the secret fingerprint (§4.2:196). */
const SECRET_FINGERPRINT_DOMAIN = 'fixlevelup:cloud-witness-secret-fingerprint:v1';
const SECRET_FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * The digest of the SECRET MATERIAL a `secret_ref` resolves to (§4.2:196).
 *
 * It is the missing half of STORE-15: `configuration_digest` used to be computed from
 * `secret_ref` alone, so a rotation of the material behind the SAME reference left the digest
 * unchanged and a `PASS` probe did not attest which credential was actually exercised. This
 * value changes whenever the material changes while staying a one-way SHA-256 over a
 * domain-separated encoding: the secret can never be recovered from it, and it is never
 * logged, stored or returned — only folded into the digest.
 *
 * The caller supplies the resolved material explicitly: `config.ts` never reads the
 * environment, a credential store or the `WitnessClientResolver`.
 */
export type CloudWitnessSecretFingerprint = string;

/** SHA-256 of the resolved secret material, domain-separated and non-reversible. */
export function secretFingerprint(accessKeyId: string, secretAccessKey: string): CloudWitnessSecretFingerprint {
  if (typeof accessKeyId !== 'string' || accessKeyId.length === 0
    || typeof secretAccessKey !== 'string' || secretAccessKey.length === 0) { invalid(); }
  // Length-prefixed parts: no concatenation ambiguity, and the domain keeps this value from
  // ever colliding with another SHA-256 in the system.
  const canonical = JSON.stringify([SECRET_FINGERPRINT_DOMAIN, accessKeyId.length, accessKeyId,
    secretAccessKey.length, secretAccessKey]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function isCloudWitnessSecretFingerprint(value: unknown): value is CloudWitnessSecretFingerprint {
  return typeof value === 'string' && SECRET_FINGERPRINT.test(value);
}

/** The fields `configuration_digest` covers: the stored profile description plus the ref. */
export interface CloudWitnessConfigurationDescription {
  readonly profileCode: string; readonly endpoint: string; readonly region: string;
  readonly bucket: string; readonly keyPrefix: string; readonly secretRef: string;
}

/**
 * `configuration_digest` (§4.2:196): SHA-256 of the canonical profile description PLUS a
 * fingerprint of the external secret, and NEVER of the secret itself.
 *
 * `secretRef` stays the external reference; `secretFingerprint` binds the digest to the
 * MATERIAL behind that reference (see `secretFingerprint(...)`), so rotating the credential
 * under an unchanged `secret_ref` produces a different digest and the previous `PASS` probe no
 * longer authorizes the new material. The fingerprint is a REQUIRED argument and is refused
 * when absent (STORE-15 fail-closed): an empty, invented or `secret_ref`-derived placeholder
 * would re-create exactly the gap this binding closes.
 *
 * A caller cannot register a digest that does not describe the very configuration it sent, and
 * `Probe`/`Switch` compare against the stored digest, so a revision whose configuration was
 * altered cannot be probed as if it were the original one.
 *
 * `schemaVersion` is `2` because the canonical payload gained the `secretFingerprint` member;
 * a `1` payload can never be produced again, so the two shapes cannot be confused.
 */
export function configurationDigest(input: CloudWitnessConfigurationDescription,
  secretFingerprint: CloudWitnessSecretFingerprint): string {
  if (!isCloudWitnessSecretFingerprint(secretFingerprint)) { invalid(); }
  const canonical = JSON.stringify({
    schemaVersion: 2,
    profileCode: input.profileCode,
    endpoint: input.endpoint,
    region: input.region,
    bucket: input.bucket,
    keyPrefix: input.keyPrefix,
    secretRef: input.secretRef,
    secretFingerprint,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * The capability list a CRM request must hold; kept next to the config for the facade.
 */
export const CLOUD_WITNESS_READ: readonly CloudWitnessCapability[] = Object.freeze(['cloud.witness.read']);
export const CLOUD_WITNESS_MANAGE: readonly CloudWitnessCapability[] = Object.freeze(['cloud.witness.manage']);
export { isCloudWitnessCapability };
