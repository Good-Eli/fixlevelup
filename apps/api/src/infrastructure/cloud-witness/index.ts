/**
 * P07-STORE · the minimal public facade of the cloud witness
 * (docs/P07-STORE-CONTRACT.md §3.1).
 *
 * This barrel is what the composition (`T`) and the operator procedures may import. It
 * deliberately exports NO validator and NO secret: `CloudWitnessConfig`,
 * `validateCloudWitnessConfig`, `bootstrapTargetsOf`, `signManifest` and the transport
 * factory stay package-internal, so no route, handler or test double can read a key through
 * the facade.
 *
 * The release barrier (`apps/api/tsconfig.build.json` + `scripts/build-release.mjs`) excludes
 * this whole directory from the `R` artifact: no `R`-compiled module imports it, and
 * `p05-release-composition.test.ts` proves it statically.
 */
export {
  CloudWitnessOperationError, CloudWitnessFailure, CLOUD_WITNESS_STATUS,
  CLOUD_WITNESS_OPERATION_FAILURES, isCloudWitnessOperationError, isCloudWitnessFailureCode,
} from './errors.js';
export type { CloudWitnessOperationFailure, CloudWitnessFailureCode } from './errors.js';

export {
  CLOUD_WITNESS_PROFILE_CODES, CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_REGION,
  CLOUD_WITNESS_BUCKET, CLOUD_WITNESS_KEY_PREFIX, CLOUD_WITNESS_SECRET_REF,
  CLOUD_WITNESS_DIGEST, CLOUD_WITNESS_REASON_MAX, CLOUD_WITNESS_MAX_RESPONSE_BODY_BYTES,
  CLOUD_WITNESS_READ, CLOUD_WITNESS_MANAGE,
} from './config.js';
export type { WitnessMode, CloudWitnessBootstrapTarget, WitnessEndpointOverride } from './config.js';

export {
  WITNESS_SCHEMA_VERSION, WITNESS_CONTOURS, canonicalJson, canonicalBytes, canonicalSha256, sha256Hex,
  envelopeSha256, witnessEnvelope, padded,
} from './codec.js';
export type { WitnessContour, WitnessEnvelope } from './codec.js';

export {
  CLOUD_WITNESS_SEED_REVISION_ID, CLOUD_WITNESS_MANIFEST_PHASES, CLOUD_WITNESS_MANIFEST_DOMAIN,
  CLOUD_WITNESS_PROBE_REASON_CODES, CLOUD_WITNESS_COMMANDS,
} from './types.js';
export type {
  CloudWitnessProfileCode, CloudWitnessProfileRow, CloudWitnessGenerationRow, CloudWitnessStateRow,
  WitnessGenerationBinding, CloudWitnessManifestPhase, CloudWitnessManifestGeneration,
  CloudWitnessManifestPayload, CloudWitnessManifest, CloudWitnessProbeSummary, CloudWitnessProbeOutcome,
  CloudWitnessProbeReasonCode, CloudWitnessCommand, CloudWitnessRuntimeVerdict,
} from './types.js';

export { operationSignal } from './s3-client.js';

export {
  putImmutableWitnessObject, readWitnessObject, listWitnessPrefix, witnessPrefixHasObjects,
  probeWitnessBucket,
} from './witness-store.js';
export type { WitnessLogger, WitnessObjectRef, WitnessObject, ImmutablePutResult, BucketProbeResult } from './witness-store.js';

export {
  manifestKey, verifyManifest, parseManifestPayload, manifestGeneration, MirroredManifestStore,
} from './manifest-store.js';
export type { CloudWitnessManifestPort, ManifestMirror } from './manifest-store.js';

export {
  isSeedGeneration, readGenerationContour, liveVerdict, restoreChain, readChainContour, contourPayload,
} from './multi-profile-reader.js';
export type {
  CloudWitnessDbSnapshot, GenerationMirror, WitnessObjectRecord, CloudWitnessRuntimeVerdict as LiveVerdict,
  RestoreChain,
} from './multi-profile-reader.js';

export {
  WitnessContourWriter, WitnessRevocationJournal, WitnessFileLedger, WitnessFloorStore,
  WitnessFileLedgerVerifier, WitnessClientFileLedger, MemoryRevocationStore, MemoryClientFileStore,
  profileCodeOf, cloudWitnessInstalled, stableDigest,
} from './adapters.js';
export type {
  ActiveBindingSource, ContourWriter, LocalRevocationEntry, LocalRevocationStore,
  LocalClientFileEntry, LocalClientFileStore, WitnessWriteGate, PendingLedgerPublication,
  PendingLedgerStore,
} from './adapters.js';
export { AlwaysOpenGate, MemoryPendingLedgerStore } from './adapters.js';
export { FileRevocationStore, FileClientFileStore, FilePendingLedgerStore } from './durable-store.js';

export { CloudWitnessRestoreSource, CloudRevocationJournal } from './restore-composition.js';
export { createWitnessLedgerVerification, verifiedWithDependencies } from './ledger-verification.js';
export type { WitnessLedgerVerification } from './ledger-verification.js';
export {
  cloudWitnessModule, createCloudWitnessRuntime, activeGenerationOf,
} from './t-composition.js';
export type {
  CloudWitnessAuthorizationDeps, CloudWitnessRuntime, CloudWitnessStateDirectory,
} from './t-composition.js';
export { createCloudWitnessComposition, ManifestWriteGate, readWitnessDbSnapshot } from './composition.js';
export type { CloudWitnessComposition, WitnessCredential } from './composition.js';
export type { WitnessRestoreSource, WitnessRestoreDbSnapshot } from './restore-composition.js';

export { CloudWitnessAdminService, etagOf, parseIfMatch, forbidIfMatch, parseIdempotencyKey, requestDigest } from './admin-service.js';
export type {
  CommandEnvelope, RegisterProfileBody, SwitchProfileBody, RegisterOutcome, ProbeOutcome, SwitchOutcome,
  SettingsDto, SettingsGeneration, SettingsProfile, WitnessClientResolver,
} from './admin-service.js';

export {
  CloudWitnessController, CloudWitnessExceptionFilter, CLOUD_WITNESS_ADMIN_SERVICE, CLOUD_WITNESS_STATE_READER,
  CLOUD_WITNESS_ROUTE_PREFIX, CLOUD_WITNESS_ROUTE_POLICY, writeCloudWitnessProblem,
  parseRegisterBody, parseSwitchBody,
} from './http.js';
export type { CloudWitnessControllerDeps } from './http.js';

export { CloudWitnessModule } from './cloud-witness.module.js';
export type { CloudWitnessCompositionDeps } from './cloud-witness.module.js';
