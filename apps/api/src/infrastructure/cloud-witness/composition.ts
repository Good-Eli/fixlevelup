/**
 * P07-STORE · the composition-T factory of the cloud witness (`D109`, §2.1, §5(2)).
 *
 * This is the ONE place that turns the operator environment into a live witness composition:
 * the validated config, the bootstrap mirrors (one per `CLOUD_WITNESS_BOOTSTRAP_TARGETS`
 * entry), one S3 client per mirror, the Ed25519-signed manifest port, the live-writer gate and
 * the restore source. Nothing here reads a secret VALUE: `secretRef` is an external reference
 * and the transport credentials arrive as an explicit operator-provided resolver, so there is
 * no ambient credential chain and no default.
 *
 * It lives in the `T`-only subtree (`tsconfig.build.json` excludes it, `build-release.mjs`
 * prohibits it), so no `R` artifact can construct a witness client.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import type { PoolClient } from 'pg';
import { loadCloudWitnessConfigFromEnv } from './config.js';
import { exactInteger } from './codec.js';
import type { CloudWitnessConfig } from './config.js';
import type { CloudWitnessProfileCode } from './types.js';
import { createWitnessS3Client, transportTarget } from './s3-client.js';
import { MirroredManifestStore } from './manifest-store.js';
import type { CloudWitnessManifestPort, ManifestMirror } from './manifest-store.js';
import { liveVerdict } from './multi-profile-reader.js';
import type { CloudWitnessDbSnapshot, GenerationMirror } from './multi-profile-reader.js';
import { CloudWitnessRestoreSource } from './restore-composition.js';
import type { WitnessWriteGate } from './adapters.js';
import type { CloudWitnessRuntimeVerdict } from './types.js';
import type { WitnessLogger } from './witness-store.js';

/** The transport credential of one profile, resolved by the operator outside this module. */
export interface WitnessCredential {
  readonly profileCode: CloudWitnessProfileCode;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/**
 * The live-writer gate: `liveVerdict` over the real manifest and the real database snapshot.
 *
 * It is deliberately a THUNK over the DB rather than a cached value: a writer must see the
 * CURRENT generation journal, so a rollback that happened after the process started is caught
 * on the very next allocation. A failure to read the manifest OR the database is a blocked
 * verdict — a writer never proceeds on partial evidence.
 */
export class ManifestWriteGate implements WitnessWriteGate {
  constructor(private readonly manifest: CloudWitnessManifestPort,
    private readonly snapshot: () => Promise<CloudWitnessDbSnapshot>,
    private readonly logger?: WitnessLogger) {}

  async verdict(): Promise<CloudWitnessRuntimeVerdict> {
    let db: CloudWitnessDbSnapshot;
    try { db = await this.snapshot(); } catch {
      this.logger?.event('cloud_witness_unavailable');
      return Object.freeze({ blocked: true, reason: 'MANIFEST_UNAVAILABLE' });
    }
    return liveVerdict(this.manifest, db, this.logger);
  }
}

/**
 * Everything the T composition needs to run the witness contour.
 *
 * Deliberately WITHOUT the raw configuration: the validated config carries the Ed25519 PRIVATE
 * key, and a façade that hands it back would let any holder sign an arbitrary manifest (§3.1).
 * The internal code that genuinely needs it uses `internalConfigOf`, which is not re-exported
 * from `index.ts`.
 */
export interface CloudWitnessComposition {
  readonly mirrors: readonly ManifestMirror[];
  readonly manifest: CloudWitnessManifestPort;
  readonly gate: WitnessWriteGate;
  readonly restore: CloudWitnessRestoreSource;
  /** The generation mirrors the contour readers use, one per bootstrap target. */
  readonly generationMirrors: readonly GenerationMirror[];
  /** The configured bucket names, for diagnostics — never a key or a secret. */
  readonly buckets: readonly string[];
}

/**
 * The full internal configuration of a composition, signing material included.
 *
 * Package-internal by construction: it is exported from this module for the T wiring, and NOT
 * re-exported from the public façade.
 */
const INTERNAL_CONFIG = new WeakMap<CloudWitnessComposition, CloudWitnessConfig>();

export function internalConfigOf(composition: CloudWitnessComposition): CloudWitnessConfig {
  const config = INTERNAL_CONFIG.get(composition);
  if (config === undefined) { throw new Error('Not a cloud witness composition'); }
  return config;
}

/**
 * Builds the live witness composition.
 *
 * `readSnapshot` is the database seam: it must return the `1..activeGeneration` journal with
 * the FULL profile description of every generation (see `CloudWitnessDbSnapshot`), because the
 * restore path reads historical buckets from exactly those fields. `credentials` supplies the
 * transport of each profile; a profile without a credential is simply absent from the mirrors
 * and any read that needs it fails closed.
 */
export function createCloudWitnessComposition(env: NodeJS.ProcessEnv,
  options: {
    readonly credentials: readonly WitnessCredential[];
    readonly readSnapshot: () => Promise<CloudWitnessDbSnapshot>;
    readonly logger?: WitnessLogger;
  }): CloudWitnessComposition {
  const config = loadCloudWitnessConfigFromEnv(env);
  const mirrors: ManifestMirror[] = [];
  const generationMirrors: GenerationMirror[] = [];
  for (const target of config.bootstrapTargets) {
    const credential = options.credentials.find((entry) => entry.profileCode === target.profileCode);
    // A configured root WITHOUT a credential is a closed failure, never a silently dropped
    // mirror: dropping it would make the manifest single-mirrored while the configuration says
    // otherwise, and a later reader would see a "partially mirrored" history.
    if (credential === undefined) {
      throw new Error(`Missing credential for configured witness profile ${target.profileCode}`);
    }
    const transport = transportTarget(config, target.endpoint, target.region,
      credential.accessKeyId, credential.secretAccessKey);
    const client: S3Client = createWitnessS3Client(config, transport);
    mirrors.push(Object.freeze({ profileCode: target.profileCode, bucket: target.bucket,
      keyPrefix: target.keyPrefix, client }));
    generationMirrors.push(Object.freeze({ profileCode: target.profileCode, bucket: target.bucket,
      keyPrefix: target.keyPrefix, client }));
  }
  // A composition with no mirror cannot witness anything: the caller gets a manifest store
  // that refuses to be constructed rather than a silently empty one.
  const manifest = new MirroredManifestStore(config, mirrors, options.logger);
  const composition: CloudWitnessComposition = Object.freeze({
    mirrors: Object.freeze(mirrors),
    manifest,
    gate: new ManifestWriteGate(manifest, options.readSnapshot, options.logger),
    restore: new CloudWitnessRestoreSource(config, manifest, Object.freeze(generationMirrors),
      options.readSnapshot),
    generationMirrors: Object.freeze(generationMirrors),
    buckets: Object.freeze(config.bootstrapTargets.map((target) => target.bucket)),
  });
  INTERNAL_CONFIG.set(composition, config);
  return composition;
}

/**
 * The database snapshot reader of the live composition.
 *
 * It is exported so the composition has ONE implementation of the query rather than one per
 * caller. A pre-`043` database has no cloud-witness tables at all, so the reader answers the
 * seed snapshot (`G_db = 1`, the placeholder revision) instead of throwing — that is what lets
 * an `S0..S3` restore ask the question at all.
 */
export async function readWitnessDbSnapshot(client: Pick<PoolClient, 'query'>): Promise<CloudWitnessDbSnapshot> {
  const { rows: [installed] } = await client.query<{ present: boolean }>(
    `SELECT to_regclass('foundation.cloud_witness_generations') IS NOT NULL AS present`);
  if (installed?.present !== true) {
    // Pre-043: only the implicit generation 1 exists, and it is the seed placeholder.
    return Object.freeze({
      activeGeneration: 1,
      activeProfileRevisionId: '00000000-0000-4000-8000-000000000431',
      generations: Object.freeze([]),
    });
  }
  const { rows } = await client.query<{
    active_generation: string;
    active_profile_revision_id: string;
    generation: string | null;
    profile_revision_id: string | null;
    profile_code: CloudWitnessProfileCode | null;
    endpoint: string | null;
    region: string | null;
    bucket: string | null;
    key_prefix: string | null;
    secret_ref: string | null;
    configuration_digest: string | null;
    activated_at: Date | null;
  }>(`SELECT s.active_generation::text AS active_generation, s.active_profile_revision_id,
        gen.generation::text AS generation, gen.profile_revision_id, gen.profile_code,
        gen.endpoint, gen.region, gen.bucket, gen.key_prefix, gen.secret_ref,
        gen.configuration_digest, gen.activated_at
       FROM foundation.cloud_witness_state s
       LEFT JOIN (
         SELECT g.generation AS generation_num, g.generation, g.profile_revision_id, r.profile_code,
                r.endpoint, r.region, r.bucket, r.key_prefix, r.secret_ref, r.configuration_digest,
                g.activated_at
           FROM foundation.cloud_witness_generations g
           JOIN foundation.cloud_witness_profile_revisions r ON r.id = g.profile_revision_id
       ) gen ON TRUE
      WHERE s.singleton
      ORDER BY gen.generation_num`);
  const state = rows[0];
  return Object.freeze({
    activeGeneration: exactInteger(state?.active_generation ?? 1, 'generation'),
    activeProfileRevisionId: state?.active_profile_revision_id ?? '00000000-0000-4000-8000-000000000431',
    generations: Object.freeze(rows
      .filter((row): row is {
        active_generation: string;
        active_profile_revision_id: string;
        generation: string;
        profile_revision_id: string;
        profile_code: CloudWitnessProfileCode;
        endpoint: string;
        region: string;
        bucket: string;
        key_prefix: string;
        secret_ref: string;
        configuration_digest: string;
        activated_at: Date;
      } => row.generation !== null && row.profile_revision_id !== null && row.profile_code !== null
        && row.endpoint !== null && row.region !== null && row.bucket !== null && row.key_prefix !== null
        && row.secret_ref !== null && row.configuration_digest !== null && row.activated_at !== null)
      .map((row) => Object.freeze({
        generation: exactInteger(row.generation, 'generation'), profileRevisionId: row.profile_revision_id,
        profileCode: row.profile_code, endpoint: row.endpoint, region: row.region, bucket: row.bucket,
        keyPrefix: row.key_prefix, secretRef: row.secret_ref,
        configurationDigest: row.configuration_digest, activatedAt: row.activated_at.toISOString(),
      }))),
  });
}
