/**
 * P07-STORE · the automatic cumulative Ed25519-signed cloud manifest
 * (docs/P07-STORE-CONTRACT.md §5.2, `D109` п. 2).
 *
 * The manifest is what makes a database rollback survivable: it keeps the FULL cumulative
 * array `generations[1..G]`, so a rollback to `G_db = 2` after the chain `G=2 -> 3 -> 4`
 * still finds the parameters of generations 3 and 4 in `gen-000004-ACTIVE.json`. It is
 * mirrored append-only into EVERY bucket of `CLOUD_WITNESS_BOOTSTRAP_TARGETS`, so it is
 * findable without a manual file and after the primary database is gone.
 *
 * Protocol:
 *  - 2-phase append-only: `PENDING` is written BEFORE the database commit, `ACTIVE` after
 *    it; `ABORTED` resolves a slot that was never committed and has no contour objects.
 *  - Every write is `PutObject(If-None-Match: '*')` — no object is ever overwritten or
 *    deleted, so a re-run of the same phase is an idempotent success and a conflicting
 *    rewrite is an integrity violation.
 *  - `ACTIVE` terminally supersedes `PENDING` for its slot; a retry after a confirmed
 *    zero-object `ABORTED` uses an append-only `-att-<A>` suffix, while the final
 *    `gen-<G>-ACTIVE.json` stays unique per generation.
 *  - A slot is resolved from its SIGNED phases AND its attempt number (`STORE-09`): the
 *    unsuffixed key is attempt 1, `-att-<A>` is attempt `A`, and the newest attempt is the
 *    live one. `ABORTED` closes exactly the attempt it names, so a resolved slot is history
 *    and never masks the committed head below it.
 *  - A copy present in one mirror and absent in another is `partial` and fail-closed, not
 *    `absent` (`STORE-10`); every verified payload must also match the slot/phase/attempt
 *    encoded in the key it was read from.
 */
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { canonicalBytes, canonicalJson, canonicalSha256, padded, WITNESS_SCHEMA_VERSION } from './codec.js';
import { CLOUD_WITNESS_MANIFEST_DOMAIN } from './types.js';
import type {
  CloudWitnessManifest, CloudWitnessManifestGeneration, CloudWitnessManifestPayload, CloudWitnessManifestPhase,
  CloudWitnessProfileCode,
} from './types.js';
import type { CloudWitnessConfig } from './config.js';
import { CloudWitnessFailure, refuse } from './errors.js';
import { CloudWitnessOperationError, witnessFailure } from './errors.js';
import type { WitnessLogger } from './witness-store.js';
import { putImmutableWitnessObject, readWitnessObject } from './witness-store.js';
import { signedGenerationContoursEmpty } from './multi-profile-reader.js';
import type { S3Client } from '@aws-sdk/client-s3';

/** The S3 key of one manifest phase (§3.3). */
export function manifestKey(keyPrefix: string, generation: number, phase: CloudWitnessManifestPhase,
  attempt?: number): string {
  const base = `${keyPrefix}/witness-manifests/gen-${padded(generation, 6)}`;
  // ACTIVE is ALWAYS the unsuffixed key: an attempt suffix would make the terminal phase
  // undiscoverable to `hasActive`/`readHead` and would let a second ACTIVE coexist with it.
  if (phase === 'ACTIVE') { return `${base}-ACTIVE.json`; }
  if (attempt !== undefined && attempt >= 2) {
    return `${base}-${phase}-att-${padded(attempt, 4)}.json`;
  }
  return `${base}-${phase}.json`;
}

/**
 * Ed25519 key loading.
 *
 * Both variables accept a PEM document or its raw base64 DER body. The material is loaded as
 * the declared kind and its `asymmetricKeyType` is CHECKED to be `ed25519`: a valid RSA key in
 * the same variable would otherwise be accepted and every signature would be unverifiable.
 * A key that cannot be parsed or is the wrong algorithm is one closed
 * `CLOUD_WITNESS_UNAVAILABLE`; the value is never logged.
 */
function keyMaterial(raw: string, kind: 'private' | 'public'): KeyObject {
  const base64 = /^[A-Za-z0-9+/\r\n]+={0,2}$/.test(raw.trim());
  const text = raw.includes('-----BEGIN')
    ? raw
    : Buffer.from(base64 ? raw.replace(/\s+/g, '') : raw, 'base64');
  try {
    const key = kind === 'private'
      ? createPrivateKey({ key: text, format: raw.includes('-----BEGIN') ? 'pem' : 'der', type: 'pkcs8' })
      : createPublicKey({ key: text, format: raw.includes('-----BEGIN') ? 'pem' : 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    return key;
  } catch {
    return refuse('CLOUD_WITNESS_UNAVAILABLE');
  }
}

/** The exact bytes that are signed: the domain and the canonical payload. */
function signingInput(payload: CloudWitnessManifestPayload): Buffer {
  return Buffer.concat([
    Buffer.from(`${CLOUD_WITNESS_MANIFEST_DOMAIN}\n`, 'utf8'),
    canonicalBytes(payload),
  ]);
}

/** The canonical serialization of the stored object (payload + signature). */
function manifestBytes(payload: CloudWitnessManifestPayload, signatureHex: string): Buffer {
  return Buffer.from(canonicalJson({ payload, signatureHex }), 'utf8');
}

/** Signs one payload. A missing private key is a closed refusal, never an unsigned write. */
export function signManifest(config: CloudWitnessConfig, payload: CloudWitnessManifestPayload): CloudWitnessManifest {
  if (config.manifestPrivateKey === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  // The payload is validated BEFORE signing: signing a malformed cumulative array would make
  // the immutable object permanently unverifiable, and an immutable object cannot be replaced.
  const problem = payloadProblem(payload);
  if (problem !== undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  const key = keyMaterial(config.manifestPrivateKey, 'private');
  return Object.freeze({ payload, signatureHex: sign(null, signingInput(payload), key).toString('hex') });
}

/**
 * Why a payload is not a valid cumulative manifest, or `undefined` when it is.
 *
 * `generations` must be exactly `1..headGeneration` with strictly increasing generations and
 * non-empty identity fields. This is the same predicate `verifyManifest` applies, so a writer
 * can never produce an object that its own reader would reject.
 */
function payloadProblem(payload: CloudWitnessManifestPayload): string | undefined {
  // Signing and verification share ONE strict schema: the payload is round-tripped through
  // `parseManifestPayload`, so a writer can never sign an object its own reader would reject
  // (a non-hex digest, a non-literal endpoint, a non-canonical location). Validating against a
  // weaker local predicate was exactly how a permanent unverifiable object could be written.
  if (parseManifestPayload(payload) === undefined) { return 'schema'; }
  // The type already fixes `schemaVersion`; this is the runtime guard for JSON input.
  if ((payload.schemaVersion as number) !== WITNESS_SCHEMA_VERSION) { return 'schemaVersion'; }
  return undefined;
}

/**
 * Verifies one manifest object.
 *
 * A bad signature, a non-continuous `generations[1..G]` array, a mismatching
 * `headGeneration`, an unknown phase or a schema mismatch is `undefined` — the caller
 * treats that as the fail-closed refusal it is. Nothing here throws on malformed input.
 */
export function verifyManifest(config: CloudWitnessConfig, value: unknown): CloudWitnessManifest | undefined {
  if (typeof value !== 'object' || value === null) { return undefined; }
  const record = value as { payload?: unknown; signatureHex?: unknown };
  const payload = record.payload;
  const signatureHex = record.signatureHex;
  if (typeof signatureHex !== 'string' || !/^[0-9a-f]{128}$/.test(signatureHex)) { return undefined; }
  const parsed = parseManifestPayload(payload);
  if (parsed === undefined) { return undefined; }
  let key: KeyObject;
  try { key = keyMaterial(config.manifestPublicKey, 'public'); } catch { return undefined; }
  let ok: boolean;
  try { ok = verify(null, signingInput(parsed), key, Buffer.from(signatureHex, 'hex')); } catch { return undefined; }
  return ok ? Object.freeze({ payload: parsed, signatureHex }) : undefined;
}

/**
 * Parses and structurally validates one payload.
 *
 * The cumulative array must be continuous `generation = 1..headGeneration` in ascending
 * order: a gap is exactly the drift the manifest exists to expose, so it is refused here
 * rather than becoming a silent reader behaviour.
 */
export function parseManifestPayload(value: unknown): CloudWitnessManifestPayload | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
  const record = value as Record<string, unknown>;
  if (record['schemaVersion'] !== 1) { return undefined; }
  const phase = record['phase'];
  if (phase !== 'PENDING' && phase !== 'ACTIVE' && phase !== 'ABORTED') { return undefined; }
  const head = record['headGeneration'];
  if (typeof head !== 'number' || !Number.isSafeInteger(head) || head < 1) { return undefined; }
  const createdAt = record['createdAt'];
  if (typeof createdAt !== 'string' || createdAt.length === 0) { return undefined; }
  const attempt = record['attempt'];
  if (attempt !== undefined && (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1)) {
    return undefined;
  }
  const raw = record['generations'];
  if (!Array.isArray(raw) || raw.length !== head) { return undefined; }
  const generations: CloudWitnessManifestGeneration[] = [];
  for (const [index, entry] of raw.entries()) {
    const generation = parseManifestGeneration(entry);
    if (generation === undefined || generation.generation !== index + 1) { return undefined; }
    generations.push(generation);
  }
  return Object.freeze({
    schemaVersion: 1 as const, phase, headGeneration: head,
    ...(attempt === undefined ? {} : { attempt }),
    createdAt, generations: Object.freeze(generations),
  });
}

function parseManifestGeneration(value: unknown): CloudWitnessManifestGeneration | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
  const record = value as Record<string, unknown>;
  const generation = record['generation'];
  const profileRevisionId = record['profileRevisionId'];
  const profileCode = record['profileCode'];
  const endpoint = record['endpoint'];
  const region = record['region'];
  const bucket = record['bucket'];
  const keyPrefix = record['keyPrefix'];
  const secretRef = record['secretRef'];
  const configurationDigest = record['configurationDigest'];
  const activatedAt = record['activatedAt'];
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) { return undefined; }
  if (typeof profileRevisionId !== 'string') { return undefined; }
  if (profileCode !== 'YANDEX_CLOUD' && profileCode !== 'YANDEX_OBJECT_STORAGE') { return undefined; }
  if (endpoint !== 'https://storage.yandexcloud.net') { return undefined; }
  if (region !== 'ru-central1') { return undefined; }
  if (typeof bucket !== 'string' || typeof keyPrefix !== 'string' || typeof secretRef !== 'string') { return undefined; }
  if (typeof configurationDigest !== 'string' || !/^[0-9a-f]{64}$/.test(configurationDigest)) { return undefined; }
  if (typeof activatedAt !== 'string' || activatedAt.length === 0) { return undefined; }
  return Object.freeze({
    generation, profileRevisionId, profileCode, endpoint, region,
    bucket, keyPrefix, secretRef, configurationDigest, activatedAt,
  });
}

/** Builds one cumulative generation entry from a stored profile revision. */
export function manifestGeneration(entry: {
  readonly generation: number; readonly profileRevisionId: string; readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: string; readonly region: string; readonly bucket: string; readonly keyPrefix: string;
  readonly secretRef: string; readonly configurationDigest: string; readonly activatedAt: Date;
}): CloudWitnessManifestGeneration {
  return Object.freeze({
    generation: entry.generation, profileRevisionId: entry.profileRevisionId, profileCode: entry.profileCode,
    endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1', bucket: entry.bucket,
    keyPrefix: entry.keyPrefix, secretRef: entry.secretRef, configurationDigest: entry.configurationDigest,
    activatedAt: entry.activatedAt.toISOString(),
  });
}

/** One S3 endpoint of the mirror: the target's own bucket plus its transport client. */
export interface ManifestMirror {
  readonly profileCode: CloudWitnessProfileCode;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly client: S3Client;
}

/**
 * The automatic mirroring manifest port (`CloudWitnessManifestPort`, `D109` п. 2).
 *
 * Every phase write goes to ALL mirrors. A partial mirror is a closed refusal: a manifest
 * that exists in one bucket but not another would make recovery depend on which bucket a
 * reader happens to consult, which is exactly the ambiguity the mirror removes.
 */
export interface CloudWitnessManifestPort {
  /** Writes one phase into every configured bucket, append-only. */
  write(phase: CloudWitnessManifestPhase, payload: CloudWitnessManifestPayload): Promise<void>;
  /** Reads and verifies the newest valid manifest found in any mirror. */
  readHead(): Promise<CloudWitnessManifest | undefined>;
  /** Reads one exact phase of one slot from every mirror; all present copies must agree. */
  read(generation: number, phase: CloudWitnessManifestPhase, attempt?: number): Promise<CloudWitnessManifest | undefined>;
  /** Whether an `ACTIVE` manifest exists for one slot in every mirror. */
  hasActive(generation: number): Promise<boolean>;
  /**
   * The highest `attempt` any mirror holds for one generation, or `0` when none is listed.
   *
   * The unsuffixed key is attempt 1 (`STORE-09`), so a first attempt is reported as `1` and
   * `0` means "no manifest of this generation at all". After a confirmed `ABORTED` of
   * attempt `N`, the next switch must open attempt `N + 1` under a NEW immutable PENDING
   * key; reusing the original key would hit `412` forever.
   */
  latestAttempt(generation: number): Promise<number>;
  /**
   * Whether the EXACT signed target location of one slot is provably empty (`STORE-11`).
   *
   * The answer is computed from the SIGNED revision of the slot (its own `bucket` and
   * `keyPrefix`, plus every contour prefix), never from the static bootstrap mirror: an
   * admitted revision may legitimately name a different location. A listing failure, an
   * unknown slot or a port that cannot answer is `false` — fail-closed, never "empty".
   *
   * It is OPTIONAL so a read-only test double or a pre-manifest reader still satisfies the
   * port; a caller that cannot get a proof must refuse to ignore an uncommitted tail.
   */
  slotContoursEmpty?(generation: number): Promise<boolean>;
  /**
   * The off-DB manifest lock (§4.3 step 2).
   *
   * `SwitchCloudWitnessProfile` runs its PENDING reconciliation, its single mutation
   * transaction and its post-commit ACTIVE write inside this callback, so two concurrent
   * switches cannot interleave their phases and the ACTIVE write of one can never be paired
   * with the PENDING of another. It is an in-process queue plus an S3-level append-only
   * protocol: a second process is caught by the immutable PENDING key (`412`), not by the lock.
   */
  serialize<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Repairs a PARTIALLY mirrored phase by appending the missing copies (§3.3, §4.3 step 2).
   *
   * A write can fail after one bucket accepted the immutable object and the next one did not
   * (a crash, a `503`, a timeout). Without a repair step that half-written phase is a permanent
   * `partial` refusal: `readHead()` cannot classify it as present and every later switch fails
   * with `503 CLOUD_WITNESS_UNAVAILABLE`, so neither the switch nor recovery can ever fix it.
   * The repair reads the copy that DOES exist, verifies its signature and its slot/phase/attempt
   * against the key, and appends those EXACT bytes into every mirror that lacks the copy — an
   * append-only `PutObject(If-None-Match: '*')`, never an overwrite or a delete. Copies that
   * disagree, an unverifiable copy and a listing failure are closed refusals.
   *
   * It is OPTIONAL so a read-only double still satisfies the port; a caller that wants a
   * half-written mirror to be recoverable calls it under the off-DB lock before reading the
   * head. It returns the number of appended copies (`0` when nothing was partial).
   */
  repairMirrors?(): Promise<number>;
}

/** One generation slot exactly as the append-only manifest prefix lists it. */
interface ListedSlot {
  readonly generation: number;
  /** The highest attempt with at least one PENDING/ABORTED key; unsuffixed is attempt 1. */
  readonly attempt: number;
  /** The PENDING/ABORTED phases present at `attempt`. */
  readonly phases: ReadonlySet<CloudWitnessManifestPhase>;
  /** Whether the terminal unsuffixed `ACTIVE` key is listed for this slot. */
  readonly active: boolean;
}

/** The three outcomes of reading one phase across the mirror set (`STORE-10`). */
type MirrorReadOutcome =
  | { readonly kind: 'absent' }
  | { readonly kind: 'partial' }
  | { readonly kind: 'ok'; readonly manifest: CloudWitnessManifest };

/** The key attempt of a payload attempt: the unsuffixed key is attempt 1. */
function keyAttempt(attempt: number | undefined): number {
  return attempt ?? 1;
}

/**
 * Asserts that a verified payload describes the very slot/phase/attempt it was read from
 * (`STORE-10`).
 *
 * A signed manifest is only meaningful for the key it occupies: an object copied into
 * another slot's key, or a stale PENDING promoted into a suffixed attempt, would otherwise
 * be accepted as the authority of a slot it does not describe. `ACTIVE` is the terminal
 * unsuffixed key and carries no attempt component — a resolved PENDING is legitimately
 * promoted to it with the attempt still inside the payload — so only its slot and phase are
 * compared. Any mismatch is a closed refusal.
 */
function assertManifestMatchesKey(payload: CloudWitnessManifestPayload, generation: number,
  phase: CloudWitnessManifestPhase, attempt?: number): void {
  if (payload.phase !== phase || payload.headGeneration !== generation) {
    return refuse('CLOUD_WITNESS_UNAVAILABLE');
  }
  if (phase === 'ACTIVE') { return; }
  if (keyAttempt(payload.attempt) !== keyAttempt(attempt)) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
}

/** Parses one manifest key into its slot, phase and attempt; anything else is `undefined`. */
function parseManifestKey(key: string): {
  readonly generation: number; readonly phase: CloudWitnessManifestPhase; readonly attempt: number;
} | undefined {
  const match = /\/witness-manifests\/gen-(\d+)-(PENDING|ACTIVE|ABORTED)(?:-att-(\d+))?\.json$/.exec(key);
  if (match?.[1] === undefined || match[2] === undefined) { return undefined; }
  const phase = match[2];
  if (phase !== 'PENDING' && phase !== 'ACTIVE' && phase !== 'ABORTED') { return undefined; }
  const generation = Number(match[1]);
  if (!Number.isSafeInteger(generation) || generation < 1) { return undefined; }
  const attemptText = match[3];
  const attempt = attemptText === undefined ? 1 : Number(attemptText);
  if (!Number.isSafeInteger(attempt) || attempt < 1) { return undefined; }
  return { generation, phase, attempt };
}

export class MirroredManifestStore implements CloudWitnessManifestPort {
  /** The off-DB switch queue: see `CloudWitnessManifestPort.serialize`. */
  private tail: Promise<unknown> = Promise.resolve();
  /**
   * `STORE-12`: the one-shot proof that the configured public key is the public half of the
   * configured private key. It is checked lazily, BEFORE the first immutable PUT, and cached.
   */
  private signingKeysVerified = false;

  constructor(private readonly config: CloudWitnessConfig, private readonly mirrors: readonly ManifestMirror[],
    private readonly logger?: WitnessLogger) {
    if (mirrors.length === 0) { throw new Error('A manifest store requires at least one mirror'); }
  }

  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    // A failed switch must not poison the queue for the next one.
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * `STORE-12`: fail-closed key-pair configuration check, once and before any S3 write.
   *
   * `signManifest` signs with the configured private key, and the object it produces is
   * append-only: if the configured public key were the other half of a DIFFERENT pair, the
   * slot would be consumed by an object that this very reader rejects, and no `DeleteObject`
   * or overwrite could repair it. Comparing the SPKI DER of `createPublicKey(privateKey)`
   * with the configured public key proves the pair before the first PUT. The result is
   * cached because the configuration is immutable and frozen.
   */
  private assertSigningKeys(): void {
    if (this.signingKeysVerified) { return; }
    const privateMaterial = this.config.manifestPrivateKey;
    if (privateMaterial === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    const privateKey = keyMaterial(privateMaterial, 'private');
    const publicKey = keyMaterial(this.config.manifestPublicKey, 'public');
    const derived = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const configured = publicKey.export({ type: 'spki', format: 'der' });
    if (!derived.equals(configured)) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    this.signingKeysVerified = true;
  }

  /** The signature is produced once and mirrored verbatim, so all copies are identical. */
  private signed(payload: CloudWitnessManifestPayload): { readonly bytes: Buffer; readonly manifest: CloudWitnessManifest } {
    const manifest = signManifest(this.config, payload);
    return { bytes: manifestBytes(manifest.payload, manifest.signatureHex), manifest };
  }

  async write(phase: CloudWitnessManifestPhase, payload: CloudWitnessManifestPayload): Promise<void> {
    if (payload.phase !== phase) { throw new Error('Manifest phase mismatch'); }
    // `STORE-12`: the key pair is proven BEFORE the first immutable PUT of this store.
    this.assertSigningKeys();
    // `STORE-11`: an `ABORTED` marker is only legal over a generation that wrote NOTHING in
    // its SIGNED target location. The caller's own check is not trusted here: the store owns
    // the signed payload and the mirrors, so it re-proves emptiness at the exact signed
    // `bucket`/`keyPrefix` and refuses (fail-closed) on any object or listing failure.
    if (phase === 'ABORTED') { await this.assertAbortable(payload); }
    const { bytes } = this.signed(payload);
    const attempt = payload.attempt;
    // Write every mirror before returning: a manifest present in one bucket and absent in
    // another is not a partial success, it is a refusal.
    for (const mirror of this.mirrors) {
      const key = manifestKey(mirror.keyPrefix, payload.headGeneration, phase, attempt);
      try {
        await putImmutableWitnessObject(mirror.client, this.config, mirror.bucket, key, bytes, this.logger);
      } catch (error) {
        // A failure AFTER an earlier mirror accepted the object leaves a PARTIALLY mirrored
        // phase. That state is a permanent `partial` refusal for `readHead()`, so the phase
        // must be completed here: append the very same bytes into the mirrors that lack them.
        // If the append succeeds the phase is fully mirrored after all and the write succeeded;
        // otherwise the original closed refusal is what the caller sees.
        let repaired: boolean;
        try {
          await this.repairMirrors();
          repaired = (await this.read(payload.headGeneration, phase, attempt)) !== undefined;
        } catch (repairError) {
          // An integrity violation found by the repair is the MORE precise refusal: a `503` from
          // one bucket must not hide two copies that disagree about one immutable slot.
          if (repairError instanceof CloudWitnessOperationError
            && repairError.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION') { throw repairError; }
          repaired = false;
        }
        if (!repaired) { throw error; }
        return;
      }
    }
  }

  /**
   * Refuses an `ABORTED` marker whose signed target generation is not provably empty.
   *
   * The location is taken from the LAST signed generation entry (the generation being
   * aborted), not from the static mirror of `profileCode`: a revision activated with another
   * bucket/prefix would otherwise be checked in the bootstrap prefix, where a zero result
   * proves nothing. Any object or any listing failure is a refusal (`STORE-11`).
   */
  private async assertAbortable(payload: CloudWitnessManifestPayload): Promise<void> {
    const signed = payload.generations.at(-1);
    if (signed === undefined || signed.generation !== payload.headGeneration) {
      return refuse('CLOUD_WITNESS_UNAVAILABLE');
    }
    const empty = await signedGenerationContoursEmpty(this.config, this.mirrors, signed);
    if (!empty) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  }

  /**
   * Reads one exact phase, requiring a verified, IDENTICAL copy in EVERY mirror.
   *
   * A copy in one bucket and absence in another is a PARTIALLY MIRRORED manifest — a refused
   * state, not a present one. Treating a single copy as authoritative would let a reader
   * believe a switch completed while a mirror still shows the previous generation, which is
   * exactly the uncertainty §3.3/§5(2) forbid.
   */
  async read(generation: number, phase: CloudWitnessManifestPhase,
    attempt?: number): Promise<CloudWitnessManifest | undefined> {
    const outcome = await this.readAllMirrors(generation, phase, attempt);
    if (outcome.kind === 'ok') { return outcome.manifest; }
    if (outcome.kind === 'partial') {
      // `STORE-10`: a partial mirror is NOT "absent". Returning `undefined` would make a
      // partially written phase indistinguishable from a never-written one and could let a
      // stale PENDING supersede a partially mirrored ACTIVE.
      this.logger?.event('cloud_witness_unavailable');
      return refuse('CLOUD_WITNESS_UNAVAILABLE');
    }
    return undefined;
  }

  /**
   * `ACTIVE` must exist in EVERY mirror: a copy in one bucket is a partially mirrored
   * manifest, not a confirmed one, and treating it as present would let a reader believe a
   * switch completed while a mirror still shows the previous generation. A partial mirror is
   * therefore `false` — "not confirmed", never "confirmed absent".
   */
  async hasActive(generation: number): Promise<boolean> {
    const outcome = await this.readAllMirrors(generation, 'ACTIVE');
    return outcome.kind === 'ok';
  }

  /**
   * The newest valid manifest of the cluster.
   *
   * The slot is resolved from the SIGNED phases and their ATTEMPT numbers (`STORE-09`): the
   * terminal `ACTIVE` supersedes everything in its slot, an `ABORTED` marker closes exactly
   * the attempt it names (a resolved, never-committed slot is history, not a head), and an
   * unresolved `PENDING` is reported so the caller can decide whether it is resolvable.
   *
   * The highest COMMITTED or unresolved slot is authoritative: if its expected phase cannot
   * be read, that is a closed failure, never a reason to fall back to an older head, because
   * falling back would let a stale ACTIVE mask a newer PENDING. The ONE exception is an
   * `ABORTED` slot: it is by construction a slot that was never committed, so the committed
   * head below it is the truth.
   */
  async readHead(): Promise<CloudWitnessManifest | undefined> {
    const slots = await this.listedSlots();
    for (const slot of slots) {
      if (slot.active) { return this.requireManifest(slot.generation, 'ACTIVE'); }
      const attempt = slot.attempt === 1 ? undefined : slot.attempt;
      if (slot.phases.has('ABORTED')) {
        const aborted = await this.requireManifest(slot.generation, 'ABORTED', attempt);
        const pending = await this.requireManifest(slot.generation, 'PENDING', attempt);
        if (canonicalSha256(aborted.payload.generations) !== canonicalSha256(pending.payload.generations)) {
          this.logger?.event('cloud_witness_integrity_violation');
          return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
        }
        continue;
      }
      if (slot.phases.has('PENDING')) {
        return this.requireManifest(slot.generation, 'PENDING', attempt);
      }
    }
    return undefined;
  }

  /** Reads one listed phase and turns "listed but unreadable" into a closed refusal. */
  private async requireManifest(generation: number, phase: CloudWitnessManifestPhase,
    attempt?: number): Promise<CloudWitnessManifest> {
    const manifest = await this.read(generation, phase, attempt);
    if (manifest === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    return manifest;
  }

  /**
   * Reads one phase across every mirror and classifies the result (`STORE-10`).
   *
   * `absent` is reserved for "the object exists in NO bucket". A copy in at least one bucket
   * and a missing/unreadable copy in another is `partial`: a partially mirrored manifest is
   * never authoritative. Every present copy must verify, must describe the requested
   * slot/phase/attempt, and must be byte-identical to the other copies.
   */
  private async readAllMirrors(generation: number, phase: CloudWitnessManifestPhase,
    attempt?: number): Promise<MirrorReadOutcome> {
    let agreed: CloudWitnessManifest | undefined;
    let present = 0;
    for (const mirror of this.mirrors) {
      const key = manifestKey(mirror.keyPrefix, generation, phase, attempt);
      const object = await readWitnessObject(mirror.client, this.config, mirror.bucket, key);
      if (object === undefined) { continue; }
      present += 1;
      const manifest = verifyManifest(this.config, parseJson(object.bytes));
      if (manifest === undefined) {
        this.logger?.event('cloud_witness_integrity_violation');
        throw Object.assign(new CloudWitnessFailure('CLOUD_WITNESS_UNAVAILABLE'), { signatureInvalid: true as const });
      }
      assertManifestMatchesKey(manifest.payload, generation, phase, attempt);
      if (agreed === undefined) { agreed = manifest; continue; }
      if (canonicalSha256(agreed) !== canonicalSha256(manifest)) {
        this.logger?.event('cloud_witness_integrity_violation');
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
    }
    if (present === 0) { return { kind: 'absent' }; }
    if (present !== this.mirrors.length) { return { kind: 'partial' }; }
    if (agreed === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    return { kind: 'ok', manifest: agreed };
  }

  /**
   * The highest `attempt` any mirror holds for one generation, or `0` when none is listed.
   *
   * `STORE-09`: the unsuffixed key is attempt 1, so a first attempt is `1` and `0` means "no
   * manifest of this generation". After a confirmed `ABORTED` of attempt `N`, the next switch
   * opens attempt `N + 1` under a NEW immutable PENDING key; reporting `0` for an unsuffixed
   * first attempt would make it reuse the already-taken key and hit `412` forever.
   */
  async latestAttempt(generation: number): Promise<number> {
    const slot = (await this.listedSlots()).find((candidate) => candidate.generation === generation);
    return slot?.attempt ?? 0;
  }

  /**
   * Repairs every PARTIALLY mirrored manifest object by appending the missing copies.
   *
   * A write is not atomic across buckets: the first `PutObject` may succeed and the second
   * fail (a `503`, a timeout, a crash between the two). `readAllMirrors` then classifies the
   * phase as `partial`, which is a closed refusal — and because `readHead()` is the FIRST step
   * of every reconciliation, a half-written phase would otherwise block the switch and the
   * recovery forever with `503 CLOUD_WITNESS_UNAVAILABLE`.
   *
   * The repair is append-only and byte-preserving: the copy that DOES exist is read back,
   * its signature and its slot/phase/attempt are verified, and those EXACT bytes are written
   * into every mirror that lacks the copy with `PutObject(If-None-Match: '*')`. No object is
   * overwritten or deleted. Copies that disagree, an unverifiable copy and a listing failure
   * are closed refusals (`CLOUD_WITNESS_INTEGRITY_VIOLATION`/`CLOUD_WITNESS_UNAVAILABLE`),
   * never a silent skip.
   *
   * Returns the number of appended copies (`0` when no phase is partial).
   */
  async repairMirrors(): Promise<number> {
    // One listing per mirror, grouped by the LOGICAL object identity — `(generation, phase,
    // attempt)` — and NOT by the key text: every mirror writes under its OWN `keyPrefix` (each
    // bootstrap target carries its own), so the same phase legitimately has different key strings
    // in two buckets. Grouping by key text would miss the pairing and append a copy under the
    // wrong prefix.
    const listed = new Map<string, Map<number, string>>();
    const identities = new Map<string, ReturnType<typeof parseManifestKey>>();
    for (const [index, mirror] of this.mirrors.entries()) {
      const prefix = `${mirror.keyPrefix}/witness-manifests/`;
      const keys = await listManifestKeys(mirror, this.config, prefix);
      for (const key of keys) {
        if (!key.startsWith(prefix)) { continue; }
        const parsed = parseManifestKey(key);
        // A key that is not a protocol object is not the store's to repair (and never becomes
        // a second terminal phase, exactly as `listedSlots` ignores it). A SUFFIXED `ACTIVE` is
        // such a key: re-appending it would write a second terminal phase into the unsuffixed
        // slot of the other mirror.
        if (parsed === undefined) { continue; }
        if (parsed.phase === 'ACTIVE' && parsed.attempt !== 1) { continue; }
        const identity = `${String(parsed.generation)}:${parsed.phase}:${String(parsed.attempt)}`;
        identities.set(identity, parsed);
        const owners = listed.get(identity) ?? new Map<number, string>();
        owners.set(index, key);
        listed.set(identity, owners);
      }
    }
    let repaired = 0;
    for (const [identity, owners] of listed) {
      const parsed = identities.get(identity);
      if (parsed === undefined) { continue; }
      // A phase present in EVERY mirror is not partial. The immutable bytes of an existing
      // object are already guaranteed identical by `putImmutableWitnessObject`.
      if (owners.size === this.mirrors.length) { continue; }
      let bytes: Buffer | undefined;
      let agreed: CloudWitnessManifest | undefined;
      for (const [index, key] of owners) {
        const mirror = this.mirrors[index];
        if (mirror === undefined) { continue; }
        const object = await readWitnessObject(mirror.client, this.config, mirror.bucket, key);
        // A listed key that cannot be read is not "missing": the copy's content is unknown.
        if (object === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
        const manifest = verifyManifest(this.config, parseJson(object.bytes));
        if (manifest === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
        assertManifestMatchesKey(manifest.payload, parsed.generation, parsed.phase, parsed.attempt);
        if (agreed === undefined) {
          agreed = manifest;
          bytes = object.bytes;
          continue;
        }
        if (canonicalSha256(agreed) !== canonicalSha256(manifest)) {
          this.logger?.event('cloud_witness_integrity_violation');
          return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
        }
      }
      if (bytes === undefined) { continue; }
      for (const [index, mirror] of this.mirrors.entries()) {
        if (owners.has(index)) { continue; }
        // The missing copy goes to the SAME logical slot under THAT mirror's own prefix, so
        // every reader looks for it exactly where `write()` would have put it.
        const key = manifestKey(mirror.keyPrefix, parsed.generation, parsed.phase,
          parsed.attempt === 1 ? undefined : parsed.attempt);
        await putImmutableWitnessObject(mirror.client, this.config, mirror.bucket, key, bytes, this.logger);
        repaired += 1;
      }
    }
    return repaired;
  }

  /**
   * Whether the SIGNED target location of one slot is provably empty (`STORE-09`/`STORE-11`).
   *
   * Used by the read-only restore path to ignore an uncommitted empty `PENDING` tail. The
   * location comes from the signed manifest of the slot itself, so it is the revision's own
   * `bucket`/`keyPrefix`, and a failure to read or list is `false` (fail-closed).
   */
  async slotContoursEmpty(generation: number): Promise<boolean> {
    try {
      const slot = (await this.listedSlots()).find((candidate) => candidate.generation === generation);
      if (slot === undefined) { return false; }
      let manifest: CloudWitnessManifest | undefined;
      if (slot.active) {
        manifest = await this.read(generation, 'ACTIVE');
      } else if (slot.phases.has('PENDING')) {
        manifest = await this.read(generation, 'PENDING', slot.attempt === 1 ? undefined : slot.attempt);
      } else if (slot.phases.has('ABORTED')) {
        manifest = await this.read(generation, 'ABORTED', slot.attempt === 1 ? undefined : slot.attempt);
      }
      if (manifest === undefined) { return false; }
      const signed = manifest.payload.generations.at(-1);
      if (signed === undefined || signed.generation !== generation) { return false; }
      return await signedGenerationContoursEmpty(this.config, this.mirrors, signed);
    } catch { return false; }
  }

  /**
   * The generation slots any mirror appears to know, highest generation first.
   *
   * The listing is bounded and prefix-based (`witness-manifests/`), so it can never pick up
   * a contour event object. The attempt of a slot is the highest attempt that carries a
   * `PENDING`/`ABORTED` phase; a slot with only its terminal `ACTIVE` reports attempt 1.
   * A suffixed `ACTIVE` key is not a protocol object and is ignored, so it can never become a
   * second terminal phase.
   */
  private async listedSlots(): Promise<readonly ListedSlot[]> {
    interface MutableSlot {
      readonly attempts: Map<number, Set<CloudWitnessManifestPhase>>;
      active: boolean;
    }
    const slots = new Map<number, MutableSlot>();
    const slotOf = (generation: number): MutableSlot => {
      const existing = slots.get(generation);
      if (existing !== undefined) { return existing; }
      const created: MutableSlot = { attempts: new Map(), active: false };
      slots.set(generation, created);
      return created;
    };
    for (const mirror of this.mirrors) {
      const prefix = `${mirror.keyPrefix}/witness-manifests/`;
      const objects = await listManifestKeys(mirror, this.config, prefix);
      for (const key of objects) {
        const parsed = parseManifestKey(key);
        if (parsed === undefined) { continue; }
        if (parsed.phase === 'ACTIVE') {
          if (parsed.attempt !== 1) { continue; }
          slotOf(parsed.generation).active = true;
          continue;
        }
        const phases = slotOf(parsed.generation).attempts.get(parsed.attempt)
          ?? new Set<CloudWitnessManifestPhase>();
        phases.add(parsed.phase);
        slotOf(parsed.generation).attempts.set(parsed.attempt, phases);
      }
    }
    const listed: ListedSlot[] = [];
    for (const [generation, slot] of slots) {
      const attempts = [...slot.attempts.keys()];
      const attempt = attempts.length === 0 ? 1 : Math.max(...attempts);
      const phases = slot.attempts.get(attempt) ?? new Set<CloudWitnessManifestPhase>();
      listed.push(Object.freeze({ generation, attempt, phases: Object.freeze(new Set(phases)),
        active: slot.active }));
    }
    return Object.freeze(listed.sort((left, right) => right.generation - left.generation));
  }
}

/** Lists the manifest prefix of one mirror. Kept local so the store owns its own keyspace. */
async function listManifestKeys(mirror: ManifestMirror, config: CloudWitnessConfig,
  prefix: string): Promise<readonly string[]> {
  const { listWitnessPrefix } = await import('./witness-store.js');
  const objects = await listWitnessPrefix(mirror.client, config, mirror.bucket, prefix);
  return objects.map((object) => object.key);
}

/** Parses JSON bytes without letting a parse error escape as a raw message. */
function parseJson(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')) as unknown; } catch { return undefined; }
}
