/**
 * P07-STORE · the multi-profile reader
 * (docs/P07-STORE-CONTRACT.md §5.2–§5.3, `D103`/`D109` п. 2).
 *
 * After a profile switch the historical objects stay in the PREVIOUS bucket under their own
 * `gen-<N>`. A reader therefore cannot look at the active profile alone: it must read the
 * full chain `1..MAX(G_db, G_manifest)` across every generation the signed manifest knows.
 *
 * The strict runtime/restore split is the whole point of this module:
 *  - `liveVerdict` is what a live writer asks. `G_manifest > G_db`, an invalid signature, an
 *    unresolved non-empty `PENDING` or a `(profileRevisionId, configurationDigest)` parity
 *    break on `1..G_manifest` BLOCKS it, so a writer can never write over a rolled-back
 *    database (split brain).
 *  - `restoreChain` is what an operator procedure asks. `G_manifest > G_db` is the TARGET
 *    scenario there, so it is read as the full `1..MAX(G_db, G_manifest)` chain instead of
 *    being refused — which is how post-snapshot revocations and deletions are applied.
 *
 * Generation 1 is special: it points at the seed placeholder, which has no contour objects
 * at all. Its S3 listing is skipped THEN AND ONLY THEN — a real generation 1 profile is
 * listed like any other.
 *
 * The emptiness probe of a terminal `ABORTED` marker also lives here (`STORE-11`): it asks
 * "did this generation write anything?" at the SIGNED revision's own bucket/keyPrefix, never
 * at the static bootstrap mirror, and treats a listing failure as "not empty" (fail-closed).
 */
import { canonicalJson, canonicalSha256, padded, WITNESS_CONTOURS } from './codec.js';
import type { CloudWitnessConfig } from './config.js';
import type { CloudWitnessManifest, CloudWitnessManifestGeneration, CloudWitnessProfileCode } from './types.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from './types.js';
import type { WitnessContour } from './codec.js';
import { CloudWitnessFailure, isCloudWitnessOperationError, witnessFailure } from './errors.js';
import type { CloudWitnessManifestPort } from './manifest-store.js';
import { listWitnessPrefix, readWitnessObject, witnessPrefixHasObjects } from './witness-store.js';
import type { WitnessLogger } from './witness-store.js';
import type { S3Client } from '@aws-sdk/client-s3';

/** The database side of the question: what migration 043 currently records. */
export interface CloudWitnessDbSnapshot {
  readonly activeGeneration: number;
  readonly activeProfileRevisionId: string;
  /**
   * `generation -> (profileRevisionId, configurationDigest)` for `1..activeGeneration`.
   *
   * The optional description fields are REQUIRED for any generation the manifest does not
   * carry (the DB-only tail of a pre-manifest cluster): without them recovery cannot read the
   * historical bucket, so `restoreChain` refuses rather than inventing a location.
   */
  readonly generations: readonly {
    readonly generation: number; readonly profileRevisionId: string; readonly configurationDigest: string;
    readonly profileCode?: CloudWitnessProfileCode; readonly endpoint?: string; readonly region?: string;
    readonly bucket?: string; readonly keyPrefix?: string; readonly secretRef?: string;
    readonly activatedAt?: string;
  }[];
}

/** One bucket a generation may be read from. */
export interface GenerationMirror {
  readonly profileCode: string;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly client: S3Client;
}

/** One contour object, as a reader consumes it. */
export interface WitnessObjectRecord {
  readonly generation: number;
  readonly contour: WitnessContour;
  readonly key: string;
  readonly value: unknown;
  readonly sha256: string;
}

/** The verdict a live writer acts on. */
export type CloudWitnessRuntimeVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly reason: LiveBlockReason };
export type LiveBlockReason =
  | 'MANIFEST_AHEAD' | 'SIGNATURE_INVALID' | 'PENDING_UNRESOLVED' | 'PARITY_MISMATCH'
  | 'MANIFEST_UNAVAILABLE' | 'SEED_PLACEHOLDER';

/** The merged chain an operator procedure consumes. */
export interface RestoreChain {
  /** The full `1..MAX(G_db, G_manifest)` list, ascending. */
  readonly generations: readonly CloudWitnessManifestGeneration[];
  /** The highest generation actually read. */
  readonly headGeneration: number;
  /** `true` when the manifest is ahead of the database (the rollback scenario). */
  readonly manifestAhead: boolean;
}

/**
 * Whether a generation is the seed placeholder, whose S3 listing must be skipped.
 *
 * §5.2: the skip applies THEN AND ONLY THEN — a generation 1 that points at a real profile
 * is listed normally.
 */
/**
 * §5.2: the skip applies THEN AND ONLY THEN — generation **1** that points at the seed
 * revision `...0431`. A real profile that happens to reuse that UUID at a later generation
 * must still be listed, so the generation number is part of the predicate.
 */
export function isSeedGeneration(generation: CloudWitnessManifestGeneration | undefined): boolean {
  return generation !== undefined && generation.generation === 1
    && generation.profileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID;
}

/**
 * Reads one contour of one generation.
 *
 * The prefix already ends at the contour boundary (`<keyPrefix>/gen-<G>/<contour>/`), so
 * `witness-manifests/` and `probes/` are excluded by construction rather than by filtering.
 * A generation whose profile is not among the mirrors is `DEPENDENCY_UNAVAILABLE`: the
 * historical bucket is unreachable, and silently skipping it would hide a revocation.
 */
export async function readGenerationContour(config: CloudWitnessConfig, mirrors: readonly GenerationMirror[],
  generation: CloudWitnessManifestGeneration, contour: WitnessContour): Promise<readonly WitnessObjectRecord[]> {
  if (isSeedGeneration(generation)) { return Object.freeze([]); }
  // The location comes from the SIGNED manifest entry, not from the static registry: an
  // admitted revision may legitimately name a bucket or prefix that differs from the current
  // bootstrap target, and requiring an exact registry match would strand that history. Only
  // the CREDENTIAL is resolved by profile code, because that is the one thing the manifest
  // cannot carry.
  const mirror = mirrors.find((candidate) => candidate.profileCode === generation.profileCode);
  if (mirror === undefined) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
  const bucket = generation.bucket;
  const keyPrefix = generation.keyPrefix;
  // A signed descriptor with no location cannot be read at all. Inventing one would hide the
  // generation's revocations, so it is a closed integrity refusal rather than a silent skip.
  if (bucket.length === 0 || keyPrefix.length === 0) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const prefix = `${keyPrefix}/gen-${String(generation.generation).padStart(6, '0')}/${contour}/`;
  const objects = await listWitnessPrefix(mirror.client, config, bucket, prefix);
  const records: WitnessObjectRecord[] = [];
  for (const object of objects) {
    const read = await readWitnessObject(mirror.client, config, bucket, object.key);
    if (read === undefined) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    let value: unknown;
    try { value = JSON.parse(read.bytes.toString('utf8')) as unknown; } catch { value = undefined; }
    if (value === undefined) { return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION'); }
    const record = Object.freeze({ generation: generation.generation, contour, key: object.key,
      value, sha256: read.sha256 });
    if (contourPayload(record, generation.profileCode) === undefined) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    records.push(record);
  }
  return Object.freeze(records);
}

/**
 * Whether the EXACT signed target location of one generation is provably empty (`STORE-11`).
 *
 * The location is the one the SIGNED manifest entry names — its own `bucket` and `keyPrefix`
 * — and NOT the static bootstrap mirror of the same `profileCode`: an admitted revision may
 * legitimately have been activated in another bucket/prefix, so a zero result computed in the
 * bootstrap prefix would prove nothing about the generation being resolved. Every contour
 * prefix is checked, and a listing failure is `false` (fail-closed): "unavailable" is never
 * evidence of "empty", and an empty-looking answer gates a terminal `ABORTED` marker.
 */
export async function signedGenerationContoursEmpty(config: CloudWitnessConfig,
  mirrors: readonly GenerationMirror[], generation: CloudWitnessManifestGeneration): Promise<boolean> {
  if (isSeedGeneration(generation)) { return true; }
  if (generation.bucket.length === 0 || generation.keyPrefix.length === 0) { return false; }
  const mirror = mirrors.find((candidate) => candidate.profileCode === generation.profileCode);
  if (mirror === undefined) { return false; }
  for (const contour of WITNESS_CONTOURS) {
    const prefix = `${generation.keyPrefix}/gen-${padded(generation.generation, 6)}/${contour}/`;
    try {
      if (await witnessPrefixHasObjects(mirror.client, config, generation.bucket, prefix)) { return false; }
    } catch { return false; }
  }
  return true;
}

/**
 * The `contourPrefixesEmpty(generation, profileCode)` callback of `SwitchCloudWitnessProfile`
 * (`STORE-11`), answered from the SIGNED slot manifest instead of the static mirror.
 *
 * The signed PENDING payload of the slot carries the revision's own `bucket`/`keyPrefix`, so
 * the emptiness question is asked at the location the generation would actually write to.
 * The `profileCode` argument of the callback is deliberately ignored: the signed entry is
 * the authority for both the profile and the location, and trusting a caller-supplied profile
 * code is exactly the static assumption this check must not make.
 *
 * Every failure — an unreadable head, a head that is no longer the PENDING slot, a listing
 * error — is `false`, so the switch then refuses to write the `ABORTED` marker.
 */
export function contourPrefixesEmpty(config: CloudWitnessConfig, mirrors: readonly GenerationMirror[],
  port: CloudWitnessManifestPort): (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean> {
  return async (generation: number): Promise<boolean> => {
    let head: CloudWitnessManifest | undefined;
    try { head = await port.readHead(); } catch { return false; }
    if (head === undefined || head.payload.phase !== 'PENDING' || head.payload.headGeneration !== generation) {
      return false;
    }
    const signed = head.payload.generations.at(-1);
    if (signed === undefined || signed.generation !== generation) { return false; }
    return signedGenerationContoursEmpty(config, mirrors, signed);
  };
}

/**
 * The live-writer verdict (`D109` п. 2).
 *
 * It is deliberately strict and returns a closed reason instead of throwing, so the caller
 * can map it onto its own vocabulary (`DEPENDENCY_UNAVAILABLE` for the journal and the
 * client file ledger, `FileLedgerError('LEDGER_UNAVAILABLE')` for the file ledger).
 */
export async function liveVerdict(port: CloudWitnessManifestPort,
  db: CloudWitnessDbSnapshot, logger?: WitnessLogger): Promise<CloudWitnessRuntimeVerdict> {
  const seed = db.activeGeneration === 1 && db.activeProfileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID;
  const seedBlocked = Object.freeze({ blocked: true, reason: 'SEED_PLACEHOLDER' } as const);
  let head: CloudWitnessManifest | undefined;
  try { head = await port.readHead(); } catch (error) {
    if ((isCloudWitnessOperationError(error) && error.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION')
      || (error instanceof CloudWitnessFailure
        && (error as CloudWitnessFailure & { readonly signatureInvalid?: boolean }).signatureInvalid === true)) {
      return Object.freeze({ blocked: true, reason: 'SIGNATURE_INVALID' });
    }
    logger?.event('cloud_witness_unavailable');
    return Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
  }
  // No manifest at all means the very first activation never completed: a live writer has
  // no external witness to rely on, so it refuses rather than writing blind.
  if (head === undefined) {
    return seed ? seedBlocked : Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
  }
  const manifestGeneration = head.payload.headGeneration;
  // The rollback case: the database is behind the manifest, so a write would fork history.
  if (manifestGeneration > db.activeGeneration) {
    // At first provisioning the admin routes must remain reachable to resolve an interrupted
    // switch. Allow seed startup only for the first PENDING slot with a proven empty tail.
    const first = head.payload.generations[0];
    if (seed && manifestGeneration === 2 && head.payload.phase === 'PENDING' && isSeedGeneration(first)
      && first?.configurationDigest === PRE_043_SEED_GENERATION.configurationDigest
      && await slotTailEmpty(port, manifestGeneration)) {
      try {
        // ACTIVE may have appeared since readHead, including during the emptiness check.
        if (await port.read(manifestGeneration, 'ACTIVE') === undefined) { return seedBlocked; }
      } catch {
        logger?.event('cloud_witness_unavailable');
        return Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
      }
    }
    return Object.freeze({ blocked: true, reason: 'MANIFEST_AHEAD' });
  }
  if (manifestGeneration < db.activeGeneration) {
    return Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
  }
  // An unresolved PENDING of the newest slot is an unfinished switch, not a live state.
  if (head.payload.phase === 'PENDING') {
    // A failed or partially mirrored ACTIVE read is "cannot confirm", never "no ACTIVE":
    // both outcomes must block the writer, so an unavailable read is reported as such.
    let active: CloudWitnessManifest | undefined;
    try { active = await port.read(manifestGeneration, 'ACTIVE'); } catch {
      logger?.event('cloud_witness_unavailable');
      return Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    }
    if (active === undefined) { return Object.freeze({ blocked: true, reason: 'PENDING_UNRESOLVED' }); }
    head = active;
  }
  if (head.payload.generations.at(-1)?.profileRevisionId !== db.activeProfileRevisionId) {
    return Object.freeze({ blocked: true, reason: 'PARITY_MISMATCH' });
  }
  // Parity on 1..G_manifest: the manifest's own record of a generation must match the DB.
  const byGeneration = new Map(db.generations.map((entry) => [entry.generation, entry]));
  for (const generation of head.payload.generations) {
    const dbEntry = byGeneration.get(generation.generation);
    if (dbEntry === undefined) { return Object.freeze({ blocked: true, reason: 'PARITY_MISMATCH' }); }
    if (dbEntry.profileRevisionId !== generation.profileRevisionId
      || dbEntry.configurationDigest !== generation.configurationDigest) {
      return Object.freeze({ blocked: true, reason: 'PARITY_MISMATCH' });
    }
  }
  return seed ? seedBlocked : Object.freeze({ blocked: false });
}

/**
 * The implicit generation-1 seed of a database that predates migration `043`.
 *
 * `readWitnessDbSnapshot` answers such a database with `activeGeneration = 1`, the seed revision
 * and an EMPTY generation list, because there is no `cloud_witness_generations` row to read. That
 * generation 1 is the seed PLACEHOLDER §5.2 says to skip — not a gap in the chain — so the restore
 * chain synthesizes its descriptor instead of refusing the whole restore with
 * `CLOUD_WITNESS_INTEGRITY_VIOLATION`. The values are the seed revision's own canonical
 * placeholders from migration 043; `isSeedGeneration` skips the S3 listing, so the placeholder
 * location is never dialled.
 */
const PRE_043_SEED_GENERATION: CloudWitnessManifestGeneration = Object.freeze({
  generation: 1, profileRevisionId: CLOUD_WITNESS_SEED_REVISION_ID, profileCode: 'YANDEX_CLOUD',
  endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1',
  bucket: 'unconfigured-bootstrap-placeholder', keyPrefix: 'bootstrap-placeholder',
  secretRef: 'env:cw_bootstrap_unconfigured', configurationDigest: '0'.repeat(64),
  activatedAt: new Date(0).toISOString(),
});

/** Whether the snapshot is a pre-`043` database whose only generation is the implicit seed. */
function isPre043SeedSnapshot(db: CloudWitnessDbSnapshot): boolean {
  return db.generations.length === 0 && db.activeGeneration <= 1
    && db.activeProfileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID;
}

/**
 * The operator/restore chain (`D103`, `D109` п. 2).
 *
 * `MAX(G_db, G_manifest)` is the target of this function: a manifest AHEAD of the database
 * is the rollback scenario to be repaired, not a refusal. A manifest BEHIND the database is
 * also handled — the database entries the manifest does not know are appended from the
 * database side, so the union is always the complete history.
 *
 * An uncommitted `PENDING` head is NOT automatically a refusal (`STORE-09`): when the
 * database does not record it, its signed target location is probed and the tail is ignored
 * ONLY when it is provably empty; a non-empty or unprovable tail is still `DEPENDENCY_UNAVAILABLE`.
 */
export async function restoreChain(port: CloudWitnessManifestPort,
  db: CloudWitnessDbSnapshot): Promise<RestoreChain> {
  // A read failure is NOT an empty history: suppressing it would make a corrupt or
  // unreachable manifest indistinguishable from a never-initialised cluster.
  let head: CloudWitnessManifest | undefined;
  try { head = await port.readHead(); } catch { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
  // A PENDING head is an unfinished switch. It is an authoritative generation ONLY when the
  // database also records it; otherwise it is an uncommitted attempt that a read-only
  // reconcile IGNORES only after proving its signed target location is empty (`STORE-09`).
  // Ignoring an unproven tail would silently drop post-snapshot revocations.
  let manifestGenerations: readonly CloudWitnessManifestGeneration[] = head?.payload.generations ?? [];
  let manifestHead = head?.payload.headGeneration ?? 0;
  if (head !== undefined && head.payload.phase === 'PENDING') {
    const headGeneration = head.payload.headGeneration;
    const dbKnows = db.generations.some((entry) => entry.generation === headGeneration);
    if (!dbKnows) {
      const empty = await slotTailEmpty(port, headGeneration);
      let active: CloudWitnessManifest | undefined;
      // Re-read the terminal phase after listing. The same slot may have been promoted
      // while we were checking its contours, even if the empty listing was accurate.
      try { active = await port.read(headGeneration, 'ACTIVE'); }
      catch { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
      if (active !== undefined) {
        manifestGenerations = active.payload.generations;
      } else if (empty) {
        // The tail is a provably empty, never-committed attempt: history ends below it.
        manifestGenerations = manifestGenerations.filter((entry) => entry.generation < headGeneration);
        manifestHead = headGeneration - 1;
      } else {
        return witnessFailure('DEPENDENCY_UNAVAILABLE');
      }
    }
  }
  const max = Math.max(db.activeGeneration, manifestHead);
  if (max < 1) { return Object.freeze({ generations: Object.freeze([]), headGeneration: 0, manifestAhead: false }); }
  const known = new Map<number, CloudWitnessManifestGeneration>();
  for (const generation of manifestGenerations) { known.set(generation.generation, generation); }
  // Common-prefix parity: every generation the manifest and the database both know must agree
  // on `(profileRevisionId, configurationDigest)`. A divergence means the two disagree about
  // history itself, which is a corruption, not a repairable gap.
  for (const dbEntry of db.generations) {
    const fromManifest = known.get(dbEntry.generation);
    if (fromManifest === undefined) { continue; }
    if (fromManifest.profileRevisionId !== dbEntry.profileRevisionId
      || fromManifest.configurationDigest !== dbEntry.configurationDigest) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
  }
  const generations: CloudWitnessManifestGeneration[] = [];
  for (let generation = 1; generation <= max; generation += 1) {
    const fromManifest = known.get(generation);
    if (fromManifest !== undefined) { generations.push(fromManifest); continue; }
    // The manifest does not know this generation but the database does: it was activated
    // before the manifest was first written. Its FULL profile row is the authority — a
    // fabricated descriptor with empty location fields would make the generation unreadable
    // and silently hide its revocations, so a row without a complete description is refused.
    const dbEntry = db.generations.find((entry) => entry.generation === generation);
    if (dbEntry === undefined) {
      // A pre-`043` database has no generation rows at all, so its generation 1 is the implicit
      // seed placeholder rather than a hole in the history. Synthesizing it is what lets an
      // `S0..S3` restore ask the question at all; every OTHER missing generation stays a gap.
      if (generation === 1 && isPre043SeedSnapshot(db)) {
        generations.push(PRE_043_SEED_GENERATION);
        continue;
      }
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    if (dbEntry.profileCode === undefined || dbEntry.endpoint === undefined || dbEntry.region === undefined
      || dbEntry.bucket === undefined || dbEntry.keyPrefix === undefined || dbEntry.secretRef === undefined
      || dbEntry.activatedAt === undefined) {
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
    generations.push(Object.freeze({
      generation, profileRevisionId: dbEntry.profileRevisionId, profileCode: dbEntry.profileCode,
      endpoint: dbEntry.endpoint, region: dbEntry.region, bucket: dbEntry.bucket,
      keyPrefix: dbEntry.keyPrefix, secretRef: dbEntry.secretRef,
      configurationDigest: dbEntry.configurationDigest, activatedAt: dbEntry.activatedAt,
    }));
  }
  return Object.freeze({
    generations: Object.freeze(generations),
    headGeneration: max,
    manifestAhead: manifestHead > db.activeGeneration,
  });
}

/**
 * Whether the signed target location of an unresolved `PENDING` tail is PROVABLY empty.
 *
 * The proof is the store's (`CloudWitnessManifestPort.slotContoursEmpty`), because only the
 * store owns the signed manifest and the mirror transports. A port that cannot answer, a
 * listing failure or an unknown slot is `false`: fail-closed, never "empty".
 */
async function slotTailEmpty(port: CloudWitnessManifestPort, generation: number): Promise<boolean> {
  if (port.slotContoursEmpty === undefined) { return false; }
  try { return await port.slotContoursEmpty(generation); } catch { return false; }
}

/**
 * Reads one contour across the WHOLE `1..MAX(G_db, G_manifest)` chain, in ascending
 * generation order, and returns the flat stream an operator procedure merges.
 */
export async function readChainContour(config: CloudWitnessConfig, mirrors: readonly GenerationMirror[],
  chain: RestoreChain, contour: WitnessContour): Promise<readonly WitnessObjectRecord[]> {
  const records: WitnessObjectRecord[] = [];
  for (const generation of chain.generations) {
    const part = await readGenerationContour(config, mirrors, generation, contour);
    records.push(...part);
  }
  return Object.freeze(records);
}

/**
 * Verifies the envelope of one contour object and returns its `payload`.
 *
 * §3.3: every contour object is `{ v, contour, profileCode, generation, sequence,
 * previousHash, payload, sha256 }`, and the digest covers the payload PLUS the headers. A
 * header rewrite therefore breaks the digest even when the payload is untouched.
 */
export function contourPayload(record: WitnessObjectRecord, profileCode: string): {
  readonly sequence: number; readonly previousHash: string | null; readonly payload: unknown;
} | undefined {
  const value = record.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return undefined; }
  const envelope = value as Record<string, unknown>;
  if (envelope['v'] !== 1 || envelope['contour'] !== record.contour) { return undefined; }
  if (envelope['profileCode'] !== profileCode) { return undefined; }
  if (envelope['generation'] !== record.generation) { return undefined; }
  const sequence = envelope['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) { return undefined; }
  const previousHash = envelope['previousHash'];
  if (previousHash !== null && typeof previousHash !== 'string') { return undefined; }
  const payload = envelope['payload'];
  const declared = envelope['sha256'];
  if (typeof declared !== 'string') { return undefined; }
  const headers = {
    v: 1, contour: record.contour, profileCode, generation: record.generation, sequence, previousHash,
  };
  const expected = canonicalSha256({ ...headers, payload });
  if (expected !== declared) { return undefined; }
  return Object.freeze({ sequence, previousHash, payload });
}

/** The canonical digest of one contour record, for cross-generation chain checks. */
export function recordDigest(record: WitnessObjectRecord): string {
  return canonicalSha256(record.value);
}

/** Re-exported so a caller can log the same canonical text it compared. */
export { canonicalJson };
