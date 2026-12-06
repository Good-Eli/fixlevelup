/**
 * P07-STORE · the composition-T runtime wiring of the cloud witness (§2.1, §5(2), §7.2).
 *
 * This is the ONE place that turns an operator environment into a LIVE, mounted witness
 * contour. It lives under `src/infrastructure/cloud-witness/**`, which `tsconfig.build.json`
 * excludes and `scripts/build-release.mjs` prohibits, so nothing here — the four CRM routes,
 * the gate, the adapters, the credentials — can ever reach the release artifact **R**.
 *
 * The release artifact stays compilable because the seam it exposes is generic:
 * `createApi(..., extraModules)` and `AppModule.register(..., extraModules)` accept any
 * `DynamicModule` and never import this subtree. `t-main.ts` is the T entry point that passes
 * the module returned here.
 *
 * **Every credential is an explicit operator value.** Nothing here walks an ambient credential
 * chain, reads a default profile, or logs a secret: `secretRef` is an external reference and the
 * transport keys arrive as an explicit resolver. A configured target WITHOUT a credential is a
 * construction failure, never a silently single-mirrored composition.
 */
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamicModule } from '@nestjs/common';
import { CloudWitnessAdminService } from './admin-service.js';
import type { WitnessClientResolver } from './admin-service.js';
import type { CloudWitnessControllerDeps } from './http.js';
import { CloudWitnessModule } from './cloud-witness.module.js';
import { createCloudWitnessComposition, internalConfigOf, ManifestWriteGate, readWitnessDbSnapshot } from './composition.js';
import type { CloudWitnessComposition, WitnessCredential } from './composition.js';
import { CloudWitnessRestoreSource } from './restore-composition.js';
import {
  CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION,
  loadCloudWitnessConfigFromEnv, secretFingerprint,
} from './config.js';
import type { CloudWitnessConfig, CloudWitnessSecretFingerprint } from './config.js';
import { createWitnessS3Client, transportTarget } from './s3-client.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from './types.js';
import type { CloudWitnessProfileCode, WitnessGenerationBinding } from './types.js';
import { exactInteger } from './codec.js';
import { WitnessClientFileLedger, WitnessContourWriter, WitnessFileLedger, WitnessFloorStore,
  WitnessRevocationJournal } from './adapters.js';
import type { ActiveBindingSource, WitnessWriteGate } from './adapters.js';
import { createWitnessLedgerVerification } from './ledger-verification.js';
import type { WitnessLedgerVerification } from './ledger-verification.js';
import { contourPrefixesEmpty } from './multi-profile-reader.js';
import { createGenerationLock, FileClientFileStore, FilePendingLedgerStore, FileRevocationStore } from './durable-store.js';
import type { KeyObject } from 'node:crypto';
import type { DurableFloorStore, FileLedger, LedgerLimits } from '../../files/file-ledger/contract.js';
import { FileLedgerError } from '../../files/file-ledger/contract.js';
import type { WitnessLogger } from './witness-store.js';
import { CloudWitnessFailure } from './errors.js';
import type {
  CloudWitnessAuthorizationApi, CloudWitnessContext, SessionProof,
} from '../../authz/authorization.service.js';
import type { CloudWitnessCapability } from '../../authz/capability.js';

/**
 * The authorization service the four routes run under (a real `AuthorizationService` in T).
 *
 * The type is the narrow `CloudWitnessAuthorizationApi`, not `unknown`: the routes call
 * `withCloudWitness(...)`, so passing the process admission (`ProcessAuthorization`) here used
 * to type-check through `unknown` and then fail at runtime with `this.authz.withCloudWitness is
 * not a function`. The T bootstrap binds the REAL container service through
 * `createDeferredCloudWitnessAuthorization()` (the module is constructed before the Nest
 * container exists).
 */
export interface CloudWitnessAuthorizationDeps {
  readonly authorizationService: CloudWitnessAuthorizationApi;
  readonly webAuthConfig: { readonly origin: string; readonly csrfSecret: string };
}

/** The deferred authorization seam the T bootstrap binds after `createApi(...)` returns. */
export interface DeferredCloudWitnessAuthorization extends CloudWitnessAuthorizationApi {
  /**
   * Binds the real container `AuthorizationService`.
   *
   * A second bind is a programming error: the four routes must always run on the ONE authority
   * the rest of the CRM uses, never on a second, silently substituted service.
   */
  bind(service: CloudWitnessAuthorizationApi): void;
}

/**
 * An authorization API that delegates to the real service once the Nest container exists.
 *
 * `cloudWitnessModule(...)` is handed to `createApi(...)` BEFORE the container is created, while
 * the real `AuthorizationService` is a provider of the root module. The deferred object closes
 * that ordering gap without a second authority: before `bind` every call is a closed
 * `503 CLOUD_WITNESS_UNAVAILABLE` (fail-closed, never an unauthenticated pass), and after
 * `bind` it forwards the exact proof/capabilities/callback to the container service — so the
 * `cloud.witness.manage` check, the locked transaction and the `assertProofCurrent`-before-COMMIT
 * behaviour are the SAME ones the rest of the CRM uses (§4.3:244).
 */
export function createDeferredCloudWitnessAuthorization(): DeferredCloudWitnessAuthorization {
  let target: CloudWitnessAuthorizationApi | undefined;
  return Object.freeze({
    bind(service: CloudWitnessAuthorizationApi): void {
      if (target !== undefined) { throw new Error('Cloud witness authorization is already bound'); }
      target = service;
    },
    withCloudWitness<T>(proof: SessionProof, requiredCapabilities: readonly CloudWitnessCapability[],
      fn: (ctx: CloudWitnessContext) => Promise<T>, mode?: 'read' | 'write'): Promise<T> {
      const service = target;
      if (service === undefined) {
        // A request that raced the bind must never reach a route without authorization.
        return Promise.reject(new CloudWitnessFailure('CLOUD_WITNESS_UNAVAILABLE'));
      }
      return service.withCloudWitness(proof, requiredCapabilities, fn, mode);
    },
  });
}

/**
 * Resolves the transport of one configured profile revision.
 *
 * The credential is looked up by the PAIR `(profileCode, secretRef)`, not by `profileCode`
 * alone: `secretRef` is the external reference the signed manifest and the database row carry,
 * and it is the only field that can distinguish a rotated credential from the previous one. A
 * revision whose `secretRef` is not the reference this process actually holds material for
 * resolves to `undefined`, so the probe reports a closed `CONNECT_FAILED` instead of silently
 * probing the profile's old keys and reporting `PASS` for a credential nobody provisioned.
 *
 * The pair is taken from the validated bootstrap registry: each configured target names exactly
 * one `secretRef`, and the operator supplies the material for that reference. Supporting several
 * historical references of the SAME profile at once would require `WitnessCredential` to carry
 * its own `secretRef` (composition.ts, a different owner); this resolver deliberately fails
 * closed for an unconfigured reference instead of guessing.
 *
 * Exported for the T entry-point test: the `(profileCode, secretRef)` key is the defect this
 * class fixes, and a test that could not construct it could not prove the resolver rejects an
 * unknown reference. The public facade `index.ts` does not re-export it.
 */
export class ConfiguredClientResolver implements WitnessClientResolver {
  private readonly clients = new Map<string, S3Client>();
  private readonly fingerprints = new Map<string, CloudWitnessSecretFingerprint>();

  constructor(config: CloudWitnessConfig, credentials: readonly WitnessCredential[]) {
    for (const target of config.bootstrapTargets) {
      const credential = credentials.find((entry) => entry.profileCode === target.profileCode);
      if (credential === undefined) {
        throw new Error(`Missing credential for configured witness profile ${target.profileCode}`);
      }
      const key = resolverKey(target.profileCode, target.secretRef);
      this.clients.set(key, createWitnessS3Client(config,
        transportTarget(config, target.endpoint, target.region,
          credential.accessKeyId, credential.secretAccessKey)));
      // §4.2/STORE-15: the digest must bind the MATERIAL behind `secretRef`, so the
      // fingerprint is derived here — from the resolved credential, never from the reference —
      // and never leaves this process as anything but a SHA-256.
      this.fingerprints.set(key,
        secretFingerprint(credential.accessKeyId, credential.secretAccessKey));
    }
  }

  clientFor(profile: { readonly profileCode: CloudWitnessProfileCode; readonly endpoint: string;
    readonly region: string; readonly secretRef: string }): S3Client | undefined {
    if (!this.matchesConfiguredNetwork(profile)) { return undefined; }
    return this.clients.get(resolverKey(profile.profileCode, profile.secretRef));
  }

  fingerprintFor(profile: { readonly profileCode: CloudWitnessProfileCode; readonly endpoint: string;
    readonly region: string; readonly secretRef: string }): CloudWitnessSecretFingerprint | undefined {
    if (!this.matchesConfiguredNetwork(profile)) { return undefined; }
    return this.fingerprints.get(resolverKey(profile.profileCode, profile.secretRef));
  }

  /**
   * The endpoint/region of a stored revision must still be the closed S3 target.
   *
   * Migration `043` CHECKs both literals, but the resolver does not trust a row it did not
   * read: a drifted endpoint is an unconfigured transport, not a reason to reuse the profile's
   * client for a different host.
   */
  private matchesConfiguredNetwork(profile: { readonly endpoint: string; readonly region: string }): boolean {
    return profile.endpoint === CLOUD_WITNESS_ENDPOINT && profile.region === CLOUD_WITNESS_REGION;
  }
}

/** The map key of one configured credential: the profile code AND the external reference. */
function resolverKey(profileCode: CloudWitnessProfileCode, secretRef: string): string {
  return `${profileCode}\u0000${secretRef}`;
}

/**
 * The durable local state DIRECTORY of the T process (one directory per store).
 *
 * The three local stores must survive a restart, so they live on disk rather than in memory.
 * A process without a writable directory cannot run the witness contour at all: an in-memory
 * store would silently forget every unconfirmed publication on restart, which is exactly the
 * gap §2.2(1) forbids.
 *
 * Every value is a DIRECTORY, because `FileRevocationStore`, `FileClientFileStore` and
 * `FilePendingLedgerStore` join their own file name inside it. Passing a `.jsonl` file path
 * (as the first T bootstrap did) made the store create a directory NAMED
 * `pending.jsonl/pending-ledger.jsonl`, so the pending write-ahead ledger never landed where the
 * operator configured it. The floor store needs its OWN directory: the ledger pending file and
 * the floor pending file must not share one journal.
 */
export interface CloudWitnessStateDirectory {
  readonly revocation: string;
  readonly clientFiles: string;
  readonly pending: string;
  readonly floor: string;
}

/** The four durable stores of the local state directory. */
export interface CloudWitnessStateStores {
  readonly revocation: FileRevocationStore;
  readonly clientFiles: FileClientFileStore;
  readonly pending: FilePendingLedgerStore;
  readonly floor: FilePendingLedgerStore;
}

/**
 * Builds the four durable stores of one state directory.
 *
 * Exported so the T entry point and the tests construct the SAME layout: the directory/file
 * split is the defect this seam removes, and a test that built its own `FilePendingLedgerStore`
 * could not prove the runtime wiring uses directories.
 */
export function createStateStores(directory: CloudWitnessStateDirectory): CloudWitnessStateStores {
  return Object.freeze({
    revocation: new FileRevocationStore(directory.revocation),
    clientFiles: new FileClientFileStore(directory.clientFiles),
    pending: new FilePendingLedgerStore(directory.pending),
    floor: new FilePendingLedgerStore(directory.floor),
  });
}

/** Everything a live T process needs, built from one pool and one validated environment. */
export interface CloudWitnessRuntime {
  readonly composition: CloudWitnessComposition;
  readonly admin: CloudWitnessAdminService;
  readonly deps: CloudWitnessControllerDeps;
  readonly generationLock: ReturnType<typeof createGenerationLock>;
  /** The writer gate a real writer MUST consult before allocating (§5(2)). */
  readonly gate: ManifestWriteGate;
  /** The restore source the three recovery procedures consume (§5(3)). */
  readonly restore: CloudWitnessRestoreSource;
  /**
   * The authenticated merged-cloud ledger/floor verification (§2.3(5)).
   *
   * Built from the REAL witness-aware read port, the REAL pinned floor and the file-ledger
   * signer's PUBLIC key, so `rescrubFileRestore` receives an actual composition rather than a
   * stand-in it has to trust.
   */
  readonly ledgerVerification: WitnessLedgerVerification;
  /** The witness-aware file ledger the verification reads through. */
  readonly fileLedger: WitnessFileLedger;
  /** The live witness-aware floor store gated by `ManifestWriteGate`. */
  readonly fileFloor: WitnessFloorStore;
  /**
   * §2.1–2.4: the REVOCATION contour — the journal a restore MUST replay, not just the
   * database copy it was handed. Built from the same live-writer gate, so a contour write is
   * refused while the manifest/database parity is broken.
   */
  readonly revocationJournal: WitnessRevocationJournal;
  /** §2.1–2.4: the CLIENT-FILES contour — the deletion ledger restore/rescrub apply. */
  readonly clientFileLedger: WitnessClientFileLedger;
  /**
   * The `SafeLogger` seam of this runtime, shared by every live writer.
   *
   * It is part of the runtime (not a constructor-local value) so the contour writers built
   * AFTER the runtime — `witnessContourWriter(runtime)` — emit the SAME `TechnicalEvent`
   * vocabulary as the gate and the adapters; passing `undefined` there suppressed
   * `cloud_witness_integrity_violation` / `cloud_witness_unavailable` on the live write path.
   */
  readonly logger?: WitnessLogger;
  /** Closes the pool this runtime owns. */
  close(): Promise<void>;
}

/**
 * Builds the live witness runtime.
 *
 * `pool` is an OPERATOR-owned pool: the runtime never closes a pool it did not create, so the
 * caller decides the lifetime. `authorization` supplies the already-composed
 * `AuthorizationService` and web-auth config, so the routes reuse the SAME authority the rest of
 * the CRM uses rather than a parallel one.
 */
export function createCloudWitnessRuntime(env: NodeJS.ProcessEnv,
  options: {
    readonly pool: Pool;
    readonly credentials: readonly WitnessCredential[];
    readonly authorization: CloudWitnessAuthorizationDeps;
    /** The durable local state directory; the stores must survive a restart. */
    readonly stateDirectory: CloudWitnessStateDirectory;
    /**
     * The file ledger and floor the witness wraps, supplied by the file-ledger OWNER.
     *
     * The witness never constructs them: the ledger signer is a different key pair with a
     * different lifecycle, so a witness runtime that owned it would blur the two trust domains.
     */
    readonly fileLedger: {
      readonly ledger: FileLedger;
      readonly floor: DurableFloorStore;
      readonly signerPublicKey: KeyObject;
      readonly limits: LedgerLimits;
    };
    readonly logger?: WitnessLogger;
  }): CloudWitnessRuntime {
  const config = loadCloudWitnessConfigFromEnv(env);
  const logger = options.logger;
  const pool = options.pool;
  const composition = createCloudWitnessComposition(env, {
    credentials: options.credentials,
    readSnapshot: () => withClient(pool, readWitnessDbSnapshot),
    ...(logger === undefined ? {} : { logger }),
  });
  const resolver = new ConfiguredClientResolver(config, options.credentials);
  const generationLock = createGenerationLock(options.stateDirectory.pending);
  const admin = new CloudWitnessAdminService(config, composition.manifest, resolver, logger, generationLock);
  const gate = new ManifestWriteGate(composition.manifest,
    () => withClient(pool, readWitnessDbSnapshot), logger);
  const restore = new CloudWitnessRestoreSource(config, composition.manifest,
    composition.generationMirrors, () => withClient(pool, readWitnessDbSnapshot));
  const deps: CloudWitnessControllerDeps = Object.freeze({
    generationInDb: (generation: number) => withTransaction(pool, async (client) => {
      await client.query('SELECT singleton FROM foundation.cloud_witness_state WHERE singleton FOR SHARE');
      const { rows } = await client.query<{ profile_revision_id: string; configuration_digest: string }>(
        `SELECT g.profile_revision_id, r.configuration_digest
           FROM foundation.cloud_witness_generations g
           JOIN foundation.cloud_witness_profile_revisions r ON r.id = g.profile_revision_id
          WHERE g.generation = $1`, [generation]);
      const row = rows[0];
      return row === undefined ? undefined
        : { profileRevisionId: row.profile_revision_id, configurationDigest: row.configuration_digest };
    }),
    // STORE-11: the emptiness proof is taken from the SIGNED PENDING revision — its bucket,
    // its keyPrefix and all four contour prefixes — not from the static `profileCode` mirror,
    // because a revision may point at a different place than the registry entry that names
    // its profile. `contourPrefixesEmpty` also refuses when the signed slot is not the one
    // being resolved, and `witnessPrefixHasObjects` turns a listing error into "not empty".
    contourPrefixesEmpty: contourPrefixesEmpty(internalConfigOf(composition),
      composition.generationMirrors, composition.manifest),
  });
  // The witness-aware file ledger: a REAL `FileLedger` and floor behind the contour writer, so
  // the verification authenticates actual merged-cloud evidence rather than a test double.
  const writer = contourWriter(composition, gate, generationLock, logger);
  // The four durable local stores, one DIRECTORY each: a `.jsonl` file path here made the
  // store append `pending-ledger.jsonl` to the path instead of writing the configured file.
  const stores = createStateStores(options.stateDirectory);
  //
  // STORE-02: both are given `composition.restore` as the MERGED-CLOUD read source. Without it
  // the two write-only contours (`file-ledger`, `file-floor`) would be published but never read
  // back, and a restore would verify a rolled-back snapshot against its own stale floor: a pin
  // committed in the cloud after the snapshot would be invisible, `verifier.ts` would compare
  // `head.seq` against the LOCAL anchor and pass, although §5:305 requires the HIGHEST pinned
  // floor. With the source attached, `getHead`/`getEvents`/`read` cross-check the local port
  // against the verified cloud chain and refuse a lagging or forked snapshot.
  const fileLedger = new WitnessFileLedger(writer, options.fileLedger.ledger,
    stores.pending, composition.restore);
  const liveFloor = new WitnessFloorStore(writer, options.fileLedger.floor,
    stores.floor, composition.restore);
  const restoreGate: WitnessWriteGate = {
    verdict: async () => {
      await composition.restore.chain();
      return { blocked: false };
    },
  };
  const restoreWriter = contourWriter(composition, restoreGate, generationLock, logger);
  const floor = new WitnessFloorStore(restoreWriter, options.fileLedger.floor,
    stores.floor, composition.restore);
  const restoreFloor: DurableFloorStore = {
    read: (namespace) => floor.read(namespace),
    compareAndPin: async (expected, next) => {
      let chain;
      try {
        chain = await composition.restore.chain();
      } catch {
        throw new FileLedgerError('LEDGER_UNAVAILABLE');
      }
      const head = chain.generations.at(-1);
      if (head === undefined || head.profileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID) {
        return options.fileLedger.floor.compareAndPin(expected, next);
      }
      return floor.compareAndPin(expected, next);
    },
  };
  const ledgerVerification = createWitnessLedgerVerification({
    ledger: fileLedger,
    floor: liveFloor,
    lineageFloor: restoreFloor,
    signerPublicKey: options.fileLedger.signerPublicKey,
    limits: options.fileLedger.limits,
    ...(logger === undefined ? {} : { logger }),
  });
  // §2.1–2.4: the two OTHER contours the restore path must apply. They share the SAME live
  // writer (and therefore the same gate) as the file ledger, so all three contours confirm a
  // success only after both the PostgreSQL row and the immutable cloud object exist, and a
  // broken parity refuses the write instead of degrading into a local-only success.
  const revocationJournal = new WitnessRevocationJournal(writer, stores.revocation);
  const clientFileLedger = new WitnessClientFileLedger(writer, stores.clientFiles);
  return {
    composition, admin, deps, gate, generationLock, restore, ledgerVerification, fileLedger,
    fileFloor: liveFloor, revocationJournal, clientFileLedger,
    ...(logger === undefined ? {} : { logger }),
    // The runtime owns no pool: the caller (t-main) created it and closes it on shutdown, so
    // closing it here would end a pool the caller may still be using. `close()` exists for the
    // interface and for future owned resources.
    close: () => Promise.resolve(),
  };
}

/** The contour writer bound to the gate and the merged-history binding source. */
function contourWriter(composition: CloudWitnessComposition, gate: WitnessWriteGate,
  generationLock: ReturnType<typeof createGenerationLock>, logger?: WitnessLogger): WitnessContourWriter {
  return new WitnessContourWriter(internalConfigOf(composition), {
    active: async () => {
      const chain = await composition.restore.chain();
      const head = chain.generations.at(-1);
      if (head === undefined) { throw new Error('No active witness generation'); }
      return { generation: head.generation, profileRevisionId: head.profileRevisionId,
        profileCode: head.profileCode, bucket: head.bucket, keyPrefix: head.keyPrefix };
    },
  }, (binding) => composition.generationMirrors
    .find((mirror) => mirror.profileCode === binding.profileCode)?.client, logger, gate, generationLock);
}

/**
 * The mounted T module: the four CRM routes under `api/v1/admin/cloud-witness`.
 *
 * This is the value a T process passes to `createApi(..., [module])`, so the routes are a real
 * mounted part of the Nest container — not a class the tests happen to instantiate.
 */
export function cloudWitnessModule(runtime: CloudWitnessRuntime,
  authorization: CloudWitnessAuthorizationDeps): DynamicModule {
  return CloudWitnessModule.register({
    authorizationService: authorization.authorizationService,
    webAuthConfig: authorization.webAuthConfig,
    adminService: runtime.admin,
    stateReader: runtime.deps,
  });
}

/** One read-only transaction over the operator pool. */
async function withClient<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

/** One write transaction with a guaranteed `ROLLBACK` on failure. */
async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* the connection is already broken */ }
    throw error;
  } finally { client.release(); }
}

/**
 * The writer gate a real writer MUST consult before it allocates a sequence (§5(2)).
 *
 * A caller that skips this gate is a caller that can append to a superseded generation. It is
 * exported so the wiring above can hand the SAME instance to every adapter rather than each
 * constructing an always-open default.
 */
export function witnessWriteGate(runtime: CloudWitnessRuntime): ManifestWriteGate {
  return runtime.gate;
}

/** The explicit dependency set of a live contour writer (see `witnessContourWriter`). */
export interface WitnessContourWriterOptions {
  readonly config: CloudWitnessConfig;
  readonly source: ActiveBindingSource;
  readonly clients: (binding: WitnessGenerationBinding) => S3Client | undefined;
  readonly gate: WitnessWriteGate;
  readonly logger?: WitnessLogger;
  readonly generationLock?: ReturnType<typeof createGenerationLock>;
}

/**
 * Builds a `WitnessContourWriter` from explicit dependencies.
 *
 * The constructor argument order is easy to get wrong — the logger sits BEFORE the gate — and a
 * `undefined` logger silently suppresses `cloud_witness_integrity_violation` /
 * `cloud_witness_unavailable` on the live write path. This factory is the ONE place that names
 * the arguments, so every caller (and the test that proves the logger is forwarded) uses the
 * same order.
 */
export function createWitnessContourWriter(options: WitnessContourWriterOptions): WitnessContourWriter {
  return new WitnessContourWriter(options.config, options.source, options.clients,
    options.logger, options.gate, options.generationLock);
}

/** The `WitnessContourWriter` the adapters need, bound to the live gate and the runtime logger. */
export function witnessContourWriter(runtime: CloudWitnessRuntime): WitnessContourWriter {
  return contourWriter(runtime.composition, runtime.gate, runtime.generationLock, runtime.logger);
}

/** Reads the exact `G_db` generation of the state singleton (used by diagnostics). */
export async function activeGenerationOf(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ active_generation: string }>(
    `SELECT active_generation::text AS active_generation FROM foundation.cloud_witness_state WHERE singleton`);
  return exactInteger(rows[0]?.active_generation ?? 1, 'generation');
}
