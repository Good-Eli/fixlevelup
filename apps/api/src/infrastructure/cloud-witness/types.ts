/**
 * P07-STORE · shared types of the off-site cloud witness.
 *
 * The types here are the wire/domain vocabulary the store, the manifest port, the
 * multi-profile reader and the CRM controller agree on. No secret ever appears in one of
 * them: a profile carries `secretRef` (an external reference) and `configurationDigest`
 * (a SHA-256 fingerprint), never an access key.
 */

/** The only two S3 profiles (§4.1). */
export type CloudWitnessProfileCode = 'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE';

/** A stored profile revision as the runtime reads it (§4.2). */
export interface CloudWitnessProfileRow {
  readonly id: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly revision: number;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly keyPrefix: string;
  /** An EXTERNAL reference such as `env:cw_yc_main`; never a key. */
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
  readonly createdAt: Date;
}

/** A generation activation row (§4.2). */
export interface CloudWitnessGenerationRow {
  readonly generation: number;
  readonly profileRevisionId: string;
  readonly activatedAt: Date;
  readonly reason: string;
}

/** The active singleton (§4.2). */
export interface CloudWitnessStateRow {
  readonly activeProfileRevisionId: string;
  readonly activeGeneration: number;
  readonly rowVersion: number;
}

/** The seed placeholder revision (§2.1): while it is active every live writer refuses. */
export const CLOUD_WITNESS_SEED_REVISION_ID = '00000000-0000-4000-8000-000000000431' as const;

/** The `(generation, profileRevisionId)` pair a writer is fenced to (§2.2). */
export interface WitnessGenerationBinding {
  readonly generation: number;
  readonly profileRevisionId: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly bucket: string;
  readonly keyPrefix: string;
}

/** The manifest phases (§5.2). */
export const CLOUD_WITNESS_MANIFEST_PHASES = ['PENDING', 'ACTIVE', 'ABORTED'] as const;
export type CloudWitnessManifestPhase = (typeof CLOUD_WITNESS_MANIFEST_PHASES)[number];

/** One cumulative generation entry of the signed manifest (§5.2). */
export interface CloudWitnessManifestGeneration {
  readonly generation: number;
  readonly profileRevisionId: string;
  readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly activatedAt: string;
}

/** The signed cumulative manifest payload (§5.2). */
export interface CloudWitnessManifestPayload {
  readonly schemaVersion: 1;
  readonly phase: CloudWitnessManifestPhase;
  readonly headGeneration: number;
  readonly attempt?: number;
  readonly createdAt: string;
  readonly generations: readonly CloudWitnessManifestGeneration[];
}

/** A verified manifest: the payload and its signature. */
export interface CloudWitnessManifest {
  readonly payload: CloudWitnessManifestPayload;
  readonly signatureHex: string;
}

/** The manifest signature domain (`D109` п. 2). */
export const CLOUD_WITNESS_MANIFEST_DOMAIN = 'fixlevelup:cloud-witness-manifest:v1' as const;

/** One probed profile, as the CRM screen shows it (§4.5). */
export interface CloudWitnessProbeSummary {
  readonly status: 'PASS' | 'FAIL';
  readonly reasonCode: string | null;
  readonly probedAt: Date;
  readonly validUntil: Date | null;
}

/** A probe result. `validUntil` is computed in SQL for PASS and is NULL for FAIL. */
export interface CloudWitnessProbeOutcome {
  readonly probeId: string;
  readonly status: 'PASS' | 'FAIL';
  readonly reasonCode: string | null;
  readonly validUntil: string | null;
}

/** A closed failure code of one probe (`^[A-Z0-9_]{2,64}$`). */
export const CLOUD_WITNESS_PROBE_REASON_CODES = [
  'CONNECT_FAILED', 'TLS_FAILED', 'TIMEOUT', 'CREDENTIALS_REJECTED', 'BUCKET_NOT_FOUND',
  'RESPONSE_TOO_LARGE', 'WRITE_REJECTED', 'READ_MISMATCH', 'UNEXPECTED_RESPONSE',
] as const;
export type CloudWitnessProbeReasonCode = (typeof CLOUD_WITNESS_PROBE_REASON_CODES)[number];

/** The three command names stored in `cloud_witness_command_results` (§4.3). */
export const CLOUD_WITNESS_COMMANDS = [
  'REGISTER_CLOUD_WITNESS_PROFILE', 'PROBE_CLOUD_WITNESS_PROFILE', 'SWITCH_CLOUD_WITNESS_PROFILE',
] as const;
export type CloudWitnessCommand = (typeof CLOUD_WITNESS_COMMANDS)[number];

/**
 * What the runtime reader answers about the manifest (`D109` п. 2).
 *
 * `blocked` is the fail-closed verdict of the live contour: `G_manifest > G_db`, a bad
 * signature, an unresolved non-empty `PENDING` or a `(profileRevisionId,
 * configurationDigest)` parity break on `1..G_manifest` all set it, and a live writer then
 * refuses with `DEPENDENCY_UNAVAILABLE` instead of writing over a rolled-back database.
 */
export interface CloudWitnessRuntimeVerdict {
  readonly blocked: boolean;
  readonly reason?: 'MANIFEST_AHEAD' | 'SIGNATURE_INVALID' | 'PENDING_UNRESOLVED' | 'PARITY_MISMATCH'
    | 'MANIFEST_UNAVAILABLE' | 'SEED_PLACEHOLDER';
}
