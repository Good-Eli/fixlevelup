/**
 * P07-STORE · the CRM command service of the cloud witness
 * (docs/P07-STORE-CONTRACT.md §4.3).
 *
 * Three mutations, one lock DAG, one idempotency journal, and one audit row each:
 *
 *  - `RegisterCloudWitnessProfile` appends one immutable revision (the next `revision =
 *    MAX + 1` is enforced by the `043` sequence trigger, so the writer cannot invent one);
 *  - `ProbeCloudWitnessProfile` separates the DB transaction from the S3 I/O in THREE
 *    phases, so a `FAIL` result is committed reliably and idempotently and is never rolled
 *    back by the exception that produced it;
 *  - `SwitchCloudWitnessProfile` writes the signed `PENDING` manifest BEFORE the commit and
 *    the superseding `ACTIVE` one strictly AFTER it, resolving an interrupted slot with
 *    `ABORTED` only when the generation never reached the database and has zero contour
 *    objects.
 *
 * A `4xx` refusal always rolls the transaction back and is NEVER written to
 * `cloud_witness_command_results`.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { CloudWitnessContext } from '../../authz/authorization.service.js';
import { canonicalJson, exactInteger, sha256Hex } from './codec.js';
import type { CloudWitnessConfig } from './config.js';
import { bootstrapTargetOf, configurationDigest } from './config.js';
import type { CloudWitnessSecretFingerprint } from './config.js';
import { refuse } from './errors.js';
import { DurableStoreError } from './durable-store.js';
import type { CloudWitnessManifestPort } from './manifest-store.js';
import { manifestGeneration } from './manifest-store.js';
import type { CloudWitnessManifestGeneration, CloudWitnessManifestPayload, CloudWitnessProfileCode } from './types.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from './types.js';
import type { WitnessLogger } from './witness-store.js';
import { probeWitnessBucket } from './witness-store.js';
import type { BucketProbeResult } from './witness-store.js';
import type { S3Client } from '@aws-sdk/client-s3';

/**
 * The plan phase A hands to phases B and C.
 *
 * `replay` means the idempotency journal already holds the outcome, so B and C are skipped
 * entirely. `probe` carries the validated revision and the exact digest the receipt will use.
 */
export type ProbePlan =
  | { readonly kind: 'replay'; readonly outcome: ProbeOutcome }
  | { readonly kind: 'probe'; readonly revision: RevisionRow; readonly probeId: string;
      readonly idempotencyKey: string; readonly targetRef: string; readonly digest: string };

/** The header/body facts one command carries (§4.3). */
export interface CommandEnvelope<B> {
  readonly idempotencyKey: string;
  /** The raw `If-Match` header, or `undefined` when the command forbids it. */
  readonly ifMatch: string | undefined;
  readonly body: B;
}

/** The DTO of one registration. */
export interface RegisterProfileBody {
  readonly profileCode: CloudWitnessProfileCode;
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly keyPrefix: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
}

/** The DTO of one switch. */
export interface SwitchProfileBody {
  readonly targetProfileRevisionId: string;
  readonly reason: string;
}

/** The registered revision, as the caller sees it. */
export interface RegisterOutcome {
  readonly applied: true; readonly replayed: boolean;
  readonly entityId: string; readonly profileCode: CloudWitnessProfileCode; readonly revision: number;
}

/** The probe outcome (§4.3 phase C): always HTTP 200, never an exception inside the tx. */
export interface ProbeOutcome {
  readonly applied: true; readonly replayed: boolean; readonly probeId: string;
  readonly status: 'PASS' | 'FAIL'; readonly reasonCode: string | null; readonly validUntil: string | null;
}

/** The switch outcome. */
export interface SwitchOutcome {
  readonly applied: true; readonly replayed: boolean;
  readonly activeGeneration: number; readonly activeProfileRevisionId: string; readonly rowVersion: number;
}

/**
 * What step 3 of a switch hands to the controller's step 4.
 *
 * The union is discriminated by `manifestWritten` on purpose: only a switch that actually
 * mutated the database carries the signed `PENDING` payload the `ACTIVE` mirror must be
 * promoted from, so the post-commit write can never be reached with an absent payload. A
 * REPLAY mutated nothing and therefore needs no ACTIVE write at all.
 *
 * Carrying the PENDING PAYLOAD (rather than a freshly built one) is what makes the ACTIVE
 * bytes DETERMINISTIC: step 4 only flips `phase`, so a retry — or the append-only repair of a
 * bucket that lagged behind — reproduces the very same immutable bytes instead of a new
 * `createdAt`, which the first bucket would reject with `412` as a byte mismatch (§4.3 p.253).
 */
export type SwitchResult =
  | { readonly manifestWritten: false; readonly outcome: SwitchOutcome }
  | { readonly manifestWritten: true; readonly outcome: SwitchOutcome;
      readonly payload: CloudWitnessManifestPayload };

/**
 * The §4.3 p.253 resolution seams a post-commit `ACTIVE` failure needs.
 *
 * Step 4 may fail after a DURABLE commit, so the store must be asked whether `G+1` actually
 * reached `foundation.cloud_witness_generations` and whether its contour prefixes are empty —
 * exactly the questions step 2 already asks. Both are DB/S3 reads, so they are supplied by the
 * controller (which owns those seams) rather than by the service.
 */
export interface SwitchPendingResolution {
  readonly generationInDb: (generation: number) =>
    Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>;
  readonly contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>;
}

/**
 * The probe id and object key of one `Probe` command (§4.3 phase B).
 *
 * It is DERIVED from `(staffId, idempotencyKey)` rather than random, so two concurrent
 * duplicates of the same command address the SAME immutable S3 key: the second `PutObject`
 * gets `412`, the read-back matches, and the bucket keeps one probe object per command
 * instead of one per request. The derivation is a domain-separated SHA-256 rendered as a
 * RFC 4122 UUID (version 8, variant `10xx`), so it is stable across restarts, valid for the
 * `uuid` primary key, and cannot collide with another actor's key.
 */
function probeIdFor(ctx: CloudWitnessContext, idempotencyKey: string): string {
  const hex = sha256Hex(`fixlevelup:cloud-witness-probe:v1:${ctx.staffId}:${idempotencyKey}`);
  // Version 8 (custom, SHA-256-derived) and the RFC 4122 variant bits.
  const versioned = `${hex.slice(0, 12)}8${hex.slice(13, 16)}`;
  const variant = `${((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`;
  return `${versioned.slice(0, 8)}-${versioned.slice(8, 12)}-${versioned.slice(12, 16)}-${variant}-${hex.slice(20, 32)}`;
}

/** One generation as the settings screen shows it. */
export interface SettingsGeneration {
  readonly generation: number; readonly profileRevisionId: string; readonly profileCode: string;
  readonly activatedAt: string; readonly reason: string;
}

/**
 * One profile revision as the settings screen shows it.
 *
 * The wire shape is EXACTLY `docs/API.md` §12.4: `{ id, profileCode, revision, endpoint,
 * region, bucket, keyPrefix, configurationDigest, createdAt, lastProbeStatus, lastProbeAt,
 * lastProbeValidUntil }`. `secret_ref` and the audit `reason` are deliberately absent — the
 * former is a secret reference the CRM never needs, the latter belongs to the audit trail and
 * is not part of the documented DTO.
 */
export interface SettingsProfile {
  readonly id: string; readonly profileCode: string; readonly revision: number;
  readonly endpoint: string; readonly region: string; readonly bucket: string; readonly keyPrefix: string;
  readonly configurationDigest: string; readonly createdAt: string;
  readonly lastProbeStatus: 'PASS' | 'FAIL' | null;
  readonly lastProbeAt: string | null;
  readonly lastProbeValidUntil: string | null;
}

/** The settings DTO (§4.3 step 1). */
export interface SettingsDto {
  readonly activeGeneration: number; readonly activeProfileRevisionId: string;
  readonly activeProfileCode: string; readonly rowVersion: number;
  readonly generations: readonly SettingsGeneration[]; readonly profiles: readonly SettingsProfile[];
}

const COMMAND = {
  register: 'REGISTER_CLOUD_WITNESS_PROFILE',
  probe: 'PROBE_CLOUD_WITNESS_PROFILE',
  switch: 'SWITCH_CLOUD_WITNESS_PROFILE',
} as const;

/** `request_digest` (§4.3): the actor, the role, the target, the raw `If-Match` and the body. */
export function requestDigest(ctx: { readonly staffId: string; readonly role: { readonly id: string } },
  targetRef: string, rawIfMatch: string | undefined, body: unknown): string {
  return sha256Hex(Buffer.from(canonicalJson({
    actorStaffId: ctx.staffId, roleId: ctx.role.id, targetRef, ifMatch: rawIfMatch ?? null, body,
  }), 'utf8'));
}

/** The wire ETag of `cloud_witness_state.row_version`. */
export function etagOf(rowVersion: number): string { return `"v${String(rowVersion)}"`; }

const IF_MATCH = /^"v([1-9][0-9]*)"$/;

/**
 * A required `If-Match` (§4.3): ABSENT is `428 PRECONDITION_REQUIRED`, MALFORMED is
 * `400 CLOUD_WITNESS_INVALID`. The two are deliberately distinct: a caller that forgot the
 * header is told to send it, while a caller that sent a broken value is told the value is
 * wrong — a single 428 for both would hide a client-side bug.
 */
export function parseIfMatch(header: string | undefined): number {
  if (header === undefined) { return refuse('PRECONDITION_REQUIRED'); }
  const match = IF_MATCH.exec(header);
  if (match?.[1] === undefined) { return refuse('CLOUD_WITNESS_INVALID'); }
  const version = Number(match[1]);
  if (!Number.isSafeInteger(version) || version < 1) { return refuse('CLOUD_WITNESS_INVALID'); }
  return version;
}

/** A forbidden `If-Match` on Register/Probe is `400 CLOUD_WITNESS_INVALID`. */
export function forbidIfMatch(header: string | undefined): void {
  if (header !== undefined) { refuse('CLOUD_WITNESS_INVALID'); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** A strict `Idempotency-Key`: a canonical UUID, otherwise `400 CLOUD_WITNESS_INVALID`. */
export function parseIdempotencyKey(header: string | undefined): string {
  if (header === undefined || !UUID.test(header)) { return refuse('CLOUD_WITNESS_INVALID'); }
  return header.toLowerCase();
}

/**
 * §4.3 step 1: the STATELESS validation of `SwitchCloudWitnessProfile`.
 *
 * The contract fixes step 1 as "без транзакции БД": the `If-Match` presence/format
 * (`428`/`400`), the strict `Idempotency-Key` (`400`) and the DTO are decided BEFORE any
 * database transaction (and therefore before any pooled connection or RBAC lock is taken).
 * The controller calls this under the off-DB manifest lock and passes the result down, so the
 * refusals of step 1 never open a transaction and never touch S3.
 *
 * The in-transaction `switch()` re-derives the same values when it is called WITHOUT this
 * result (a direct non-HTTP caller), so neither entry point can skip the rules.
 */
export interface SwitchStateless {
  readonly ifMatchVersion: number;
  readonly idempotencyKey: string;
  readonly body: SwitchProfileBody;
  readonly targetRef: string;
}

export function parseSwitchStateless(envelope: CommandEnvelope<SwitchProfileBody>): SwitchStateless {
  const ifMatchVersion = parseIfMatch(envelope.ifMatch);
  const idempotencyKey = parseIdempotencyKey(envelope.idempotencyKey);
  const body = envelope.body;
  if (!UUID.test(body.targetProfileRevisionId)) { return refuse('CLOUD_WITNESS_INVALID'); }
  return Object.freeze({ ifMatchVersion, idempotencyKey, body,
    targetRef: body.targetProfileRevisionId.toLowerCase() });
}

/** The revision row the probe and switch phases read. */
interface RevisionRow {
  id: string; profile_code: CloudWitnessProfileCode; revision: string; endpoint: string; region: string;
  bucket: string; key_prefix: string; secret_ref: string; configuration_digest: string;
}

/**
 * Phase A/C guard: the revision must exist and be locked `FOR KEY SHARE`.
 *
 * `UPDATE(id)` is the only UPDATE the runtime holds on the table (the BEFORE UPDATE
 * immutability trigger blocks a real write), which is exactly what `FOR KEY SHARE` needs.
 */
async function lockRevision(client: PoolClient, id: string): Promise<RevisionRow> {
  const { rows } = await client.query<RevisionRow>(
    `SELECT id, profile_code, revision::text AS revision, endpoint, region, bucket, key_prefix,
            secret_ref, configuration_digest
       FROM foundation.cloud_witness_profile_revisions WHERE id = $1 FOR KEY SHARE`, [id]);
  const row = rows[0];
  if (row === undefined) { return refuse('CLOUD_WITNESS_NOT_FOUND'); }
  return row;
}

interface JournalRow { target_ref: string; request_digest: string; outcome: unknown }

/**
 * Strict decoders of the three stored receipts (§4.3: a replay returns the SAVED TYPED result
 * of the command, never arbitrary JSON).
 *
 * The `043` CHECK only proves that `outcome` is a JSON object, so `{}` — or an object whose
 * members were tampered with — would otherwise be spread straight into the wire DTO. A
 * `Switch` replay in particular carries `rowVersion`, and a malformed one would answer
 * `ETag: vundefined` while claiming success. A receipt that does not decode is therefore a
 * closed `503`, never a success and never a partially-populated body.
 */
function receiptObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function receiptBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function receiptInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function receiptString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function receiptNullableString(value: unknown): string | null | undefined {
  if (value === null) { return null; }
  return receiptString(value);
}

export function decodeRegisterOutcome(value: unknown): RegisterOutcome | undefined {
  const row = receiptObject(value);
  if (row === undefined) { return undefined; }
  const replayed = receiptBoolean(row['replayed']);
  const entityId = receiptString(row['entityId']);
  const profileCode = row['profileCode'];
  const revision = receiptInteger(row['revision']);
  if (row['applied'] !== true || replayed === undefined || entityId === undefined
    || (profileCode !== 'YANDEX_CLOUD' && profileCode !== 'YANDEX_OBJECT_STORAGE')
    || revision === undefined) { return undefined; }
  return Object.freeze({ applied: true, replayed, entityId, profileCode, revision });
}

export function decodeProbeOutcome(value: unknown): ProbeOutcome | undefined {
  const row = receiptObject(value);
  if (row === undefined) { return undefined; }
  const replayed = receiptBoolean(row['replayed']);
  const probeId = receiptString(row['probeId']);
  const status = row['status'];
  const reasonCode = receiptNullableString(row['reasonCode']);
  const validUntil = receiptNullableString(row['validUntil']);
  if (row['applied'] !== true || replayed === undefined || probeId === undefined
    || (status !== 'PASS' && status !== 'FAIL') || reasonCode === undefined || validUntil === undefined) {
    return undefined;
  }
  // A PASS has no reason code and MUST carry its validity; a FAIL carries the closed reason.
  if (status === 'PASS' && (reasonCode !== null || validUntil === null)) { return undefined; }
  if (status === 'FAIL' && reasonCode === null) { return undefined; }
  return Object.freeze({ applied: true, replayed, probeId, status, reasonCode, validUntil });
}

export function decodeSwitchOutcome(value: unknown): SwitchOutcome | undefined {
  const row = receiptObject(value);
  if (row === undefined) { return undefined; }
  const replayed = receiptBoolean(row['replayed']);
  const activeGeneration = receiptInteger(row['activeGeneration']);
  const activeProfileRevisionId = receiptString(row['activeProfileRevisionId']);
  const rowVersion = receiptInteger(row['rowVersion']);
  if (row['applied'] !== true || replayed === undefined || activeGeneration === undefined
    || activeProfileRevisionId === undefined || rowVersion === undefined) { return undefined; }
  return Object.freeze({ applied: true, replayed, activeGeneration, activeProfileRevisionId, rowVersion });
}

/**
 * Replay-before-412: the journal check runs BEFORE the version check, so a retried command
 * returns its stored outcome even after the first success moved `row_version`. A different
 * digest for the same key is `409 CLOUD_WITNESS_IDEMPOTENCY_CONFLICT`.
 *
 * `serialize` controls the per-key advisory lock. The lock MUST be held by the transaction
 * that will actually write the receipt, because it is released only at COMMIT/ROLLBACK. A
 * phase that only READS the journal inside a transaction that COMMITS BEFORE the write phase
 * may take it: the lock is released when that read transaction ends, so the later write phase
 * cannot deadlock against itself. Every phase here therefore serializes — the lock is what
 * makes two concurrent duplicates of one `Probe` observe the same slot instead of publishing
 * two S3 probe objects (§4.3 phase A).
 */
async function replayed<T>(client: PoolClient, ctx: CloudWitnessContext, command: string,
  idempotencyKey: string, targetRef: string, digest: string,
  decode: (value: unknown) => T | undefined, serialize = true): Promise<T | undefined> {
  if (serialize) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`cloud-witness:cmd:${ctx.staffId}:${command}:${idempotencyKey}`]);
  }
  const { rows } = await client.query<JournalRow>(
    `SELECT target_ref, request_digest, outcome FROM foundation.cloud_witness_command_results
      WHERE actor_staff_id = $1 AND command = $2 AND idempotency_key = $3`,
    [ctx.staffId, command, idempotencyKey]);
  const row = rows[0];
  if (row === undefined) { return undefined; }
  if (row.target_ref !== targetRef || row.request_digest !== digest) {
    return refuse('CLOUD_WITNESS_IDEMPOTENCY_CONFLICT');
  }
  const decoded = decode(row.outcome);
  // A receipt that no longer decodes is corruption, not a replayable success.
  if (decoded === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
  return decoded;
}

/** The receipt row plus the immutable audit row, in the caller's transaction. */
async function commitReceipt(client: PoolClient, ctx: CloudWitnessContext, command: string,
  idempotencyKey: string, targetRef: string, digest: string, outcome: object, reason: string): Promise<void> {
  await client.query(`INSERT INTO foundation.cloud_witness_command_results
      (actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
  [ctx.staffId, command, idempotencyKey, targetRef, digest, canonicalJson(outcome)]);
  await client.query(`INSERT INTO foundation.audit_logs (id, operation, correlation_id, details)
    VALUES ($1, $2, $3, $4::jsonb)`,
  [randomUUID(), `P07_STORE_${command}`.slice(0, 64), randomUUID(),
    canonicalJson({ actor: { kind: 'STAFF', staffId: ctx.staffId }, targetRef, idempotencyKey, reason })]);
}

/** The state row, locked in DAG order (`FOR UPDATE`). */
async function lockState(client: PoolClient): Promise<{ activeGeneration: number; activeProfileRevisionId: string; rowVersion: number }> {
  const { rows } = await client.query<{ active_generation: string; active_profile_revision_id: string; row_version: string }>(
    `SELECT active_generation::text AS active_generation, active_profile_revision_id, row_version::text AS row_version
       FROM foundation.cloud_witness_state WHERE singleton FOR UPDATE`);
  const row = rows[0];
  if (row === undefined) { throw new Error('Cloud witness state singleton is missing'); }
  return { activeGeneration: exactInteger(row.active_generation, 'generation'),
    activeProfileRevisionId: row.active_profile_revision_id,
    rowVersion: exactInteger(row.row_version, 'row version') };
}

/**
 * The CRM command service.
 *
 * It is constructed with the validated config, the manifest port and a resolver that maps a
 * profile revision to its transport client. The resolver is the composition seam: production
 * resolves a real `secretRef` to a live credential, while the T contour supplies the loopback
 * transport of `WitnessEndpointOverride`.
 */
export interface WitnessClientResolver {
  clientFor(profile: { readonly profileCode: CloudWitnessProfileCode; readonly endpoint: string;
    readonly region: string; readonly secretRef: string }): S3Client | undefined;
  /**
   * §4.2/STORE-15: the SHA-256 fingerprint of the MATERIAL behind `secretRef`.
   *
   * `configuration_digest` must bind the credential, not only its external reference, so
   * rotating the secret under an unchanged `secret_ref` invalidates the previous `PASS` probe.
   * A resolver that cannot resolve the reference returns `undefined`, and `register` then fails
   * closed instead of inventing a fingerprint.
   */
  fingerprintFor(profile: { readonly profileCode: CloudWitnessProfileCode; readonly endpoint: string;
    readonly region: string; readonly secretRef: string }): CloudWitnessSecretFingerprint | undefined;
}

export class CloudWitnessAdminService {
  constructor(private readonly config: CloudWitnessConfig, private readonly manifest: CloudWitnessManifestPort,
    private readonly resolver: WitnessClientResolver, private readonly logger?: WitnessLogger,
    private readonly generationLock?: <T>(fn: () => Promise<T>) => Promise<T>) {}

  // -------------------------------------------------------------------------
  // GetCloudWitnessSettings
  // -------------------------------------------------------------------------
  async settings(client: PoolClient): Promise<SettingsDto> {
    const state = (await client.query<{ active_generation: string; active_profile_revision_id: string;
      row_version: string }>(
      `SELECT active_generation::text AS active_generation, active_profile_revision_id, row_version::text AS row_version
         FROM foundation.cloud_witness_state WHERE singleton`)).rows[0];
    if (state === undefined) { throw new Error('Cloud witness state singleton is missing'); }
    const activeGeneration = exactInteger(state.active_generation, 'generation');
    const activeProfileRevisionId = state.active_profile_revision_id;
    const { rows: revisions } = await client.query<{
      id: string; profile_code: CloudWitnessProfileCode; revision: string; endpoint: string; region: string;
      bucket: string; key_prefix: string; configuration_digest: string; reason: string; created_at: Date;
      probe_status: 'PASS' | 'FAIL' | null; probed_at: Date | null; valid_until: Date | null;
    }>(`SELECT r.id, r.profile_code, r.revision::text AS revision, r.endpoint, r.region, r.bucket, r.key_prefix,
          r.configuration_digest, r.reason, r.created_at,
          p.status AS probe_status, p.probed_at, p.valid_until
        FROM foundation.cloud_witness_profile_revisions r
        LEFT JOIN LATERAL (
          SELECT status, probed_at, valid_until FROM foundation.cloud_witness_probes
           WHERE profile_revision_id = r.id AND configuration_digest = r.configuration_digest
           ORDER BY probed_at DESC, id DESC LIMIT 1
        ) p ON true
        ORDER BY r.profile_code, r.revision`);
    const { rows: generations } = await client.query<{
      generation: string; profile_revision_id: string; profile_code: CloudWitnessProfileCode;
      activated_at: Date; reason: string;
    }>(`SELECT g.generation::text AS generation, g.profile_revision_id, r.profile_code, g.activated_at, g.reason
        FROM foundation.cloud_witness_generations g
        JOIN foundation.cloud_witness_profile_revisions r ON r.id = g.profile_revision_id
        ORDER BY g.generation`);
    const activeProfileCode = revisions.find((row) => row.id === activeProfileRevisionId)?.profile_code
      ?? 'YANDEX_CLOUD';
    return Object.freeze({
      activeGeneration,
      activeProfileRevisionId,
      activeProfileCode,
      rowVersion: exactInteger(state.row_version, 'row version'),
      generations: Object.freeze(generations.map((row) => Object.freeze({
        generation: exactInteger(row.generation, 'generation'), profileRevisionId: row.profile_revision_id,
        profileCode: row.profile_code, activatedAt: row.activated_at.toISOString(), reason: row.reason,
      }))),
      // `secret_ref` is deliberately absent from this projection, not filtered later.
      profiles: Object.freeze(revisions.map((row) => Object.freeze({
        id: row.id, profileCode: row.profile_code, revision: exactInteger(row.revision, 'revision'),
        endpoint: row.endpoint,
        region: row.region, bucket: row.bucket, keyPrefix: row.key_prefix,
        configurationDigest: row.configuration_digest, createdAt: row.created_at.toISOString(),
        lastProbeStatus: row.probe_status, lastProbeAt: row.probed_at?.toISOString() ?? null,
        lastProbeValidUntil: row.valid_until?.toISOString() ?? null,
      }))),
    });
  }

  // -------------------------------------------------------------------------
  // RegisterCloudWitnessProfile
  // -------------------------------------------------------------------------
  async register(ctx: CloudWitnessContext, envelope: CommandEnvelope<RegisterProfileBody>): Promise<RegisterOutcome> {
    forbidIfMatch(envelope.ifMatch);
    const idempotencyKey = parseIdempotencyKey(envelope.idempotencyKey);
    const body = envelope.body;
    const targetRef = body.profileCode;
    const digest = requestDigest(ctx, targetRef, envelope.ifMatch, body);
    // The per-profile advisory lock serializes two registrations of the same profile code, so
    // the gapless `revision = MAX + 1` trigger never sees a race.
    await ctx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`cloud-witness:profile:${body.profileCode}`]);
    const replay = await replayed<RegisterOutcome>(ctx.client, ctx, COMMAND.register, idempotencyKey, targetRef, digest,
      decodeRegisterOutcome);
    if (replay !== undefined) { return Object.freeze({ ...replay, replayed: true }); }
    // §4.2: the digest must describe the very configuration being registered. A caller cannot
    // store a revision whose digest was computed from a different bucket, prefix, profile or
    // secret reference, because `Probe`/`Switch` trust the stored digest as the identity of
    // the configuration.
    //
    // STORE-15: the digest also binds the MATERIAL behind `secretRef` (a SHA-256 fingerprint),
    // so rotating the credential under an unchanged reference produces a different digest and
    // the previous PASS probe stops authorizing the new material. A reference this process
    // cannot resolve has no fingerprint, and registration then fails closed instead of
    // accepting a digest nobody can tie to a credential.
    const fingerprint = this.resolver.fingerprintFor({ profileCode: body.profileCode,
      endpoint: body.endpoint, region: body.region, secretRef: body.secretRef });
    if (fingerprint === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    const expectedDigest = configurationDigest(body, fingerprint);
    if (expectedDigest !== body.configurationDigest) { return refuse('CLOUD_WITNESS_INVALID'); }
    const id = randomUUID();
    // `$2` is referenced twice — as the inserted `profile_code` and inside the gapless
    // `revision` sub-select — so it is cast ONCE explicitly. Without the cast PostgreSQL
    // deduces two different types for the same placeholder (SQLSTATE 42P08) and the whole
    // registration fails as a 500 instead of a 201.
    const { rows } = await ctx.client.query<{ revision: string }>(
      `INSERT INTO foundation.cloud_witness_profile_revisions
          (id, profile_code, revision, endpoint, region, bucket, key_prefix, secret_ref,
           configuration_digest, reason, created_by)
       VALUES ($1, $2::varchar(32),
         (SELECT COALESCE(MAX(revision), 0) + 1
            FROM foundation.cloud_witness_profile_revisions WHERE profile_code = $2::varchar(32)),
         $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING revision::text AS revision`,
      [id, body.profileCode, body.endpoint, body.region, body.bucket, body.keyPrefix, body.secretRef,
        body.configurationDigest, body.reason, ctx.staffId]);
    const revision = exactInteger(rows[0]?.revision ?? 0, 'revision');
    const outcome: RegisterOutcome = Object.freeze({ applied: true, replayed: false, entityId: id,
      profileCode: body.profileCode, revision });
    await commitReceipt(ctx.client, ctx, COMMAND.register, idempotencyKey, targetRef, digest, outcome, body.reason);
    return outcome;
  }

  // -------------------------------------------------------------------------
  // ProbeCloudWitnessProfile (three phases: read-tx → S3 IO → write-tx)
  // -------------------------------------------------------------------------

  /**
   * Phase A — a SHORT read transaction that ends before any S3 I/O (§4.3 step 3).
   *
   * It validates the revision, checks the idempotency journal and returns the plan for phase B.
   * It deliberately does NOT perform the S3 probe: the controller runs this as one
   * `withCloudWitness` callback, lets that transaction COMMIT, performs the S3 round trip
   * outside any transaction, and then calls `probeCommit` as a SECOND, independent
   * authorization callback. Holding phase A open across the S3 call would pin a pooled
   * connection for the whole probe and let a saturated pool deadlock against phase C.
   */
  async probeBegin(ctx: CloudWitnessContext, id: string,
    envelope: CommandEnvelope<Record<string, never>>): Promise<ProbePlan> {
    forbidIfMatch(envelope.ifMatch);
    const idempotencyKey = parseIdempotencyKey(envelope.idempotencyKey);
    if (!UUID.test(id)) { return refuse('CLOUD_WITNESS_INVALID'); }
    const targetRef = id.toLowerCase();
    const digest = requestDigest(ctx, targetRef, envelope.ifMatch, envelope.body);
    const revision = await lockRevision(ctx.client, targetRef);
    const replay = await replayed<ProbeOutcome>(ctx.client, ctx, COMMAND.probe, idempotencyKey,
      targetRef, digest, decodeProbeOutcome);
    if (replay !== undefined) {
      return Object.freeze({ kind: 'replay' as const, outcome: Object.freeze({ ...replay, replayed: true }) });
    }
    return Object.freeze({
      kind: 'probe' as const,
      revision, probeId: probeIdFor(ctx, idempotencyKey), idempotencyKey, targetRef, digest,
    });
  }

  /** Phase B — the S3 round trip, performed OUTSIDE every database transaction. */
  async probeBucket(plan: ProbePlan & { readonly kind: 'probe' }): Promise<BucketProbeResult> {
    const { revision, probeId } = plan;
    const description = this.credentialDescription(revision);
    const client = this.matchesCredential(revision) ? this.resolver.clientFor(description) : undefined;
    const result = client === undefined
      ? { ok: false as const, reasonCode: 'CONNECT_FAILED' }
      : await probeWitnessBucket(client, this.config, revision.bucket, revision.key_prefix, probeId, this.logger);
    if (!result.ok) { this.logger?.event('cloud_witness_probe_failed'); }
    return result;
  }

  private credentialDescription(revision: RevisionRow) {
    return { profileCode: revision.profile_code, endpoint: revision.endpoint, region: revision.region,
      bucket: revision.bucket, keyPrefix: revision.key_prefix, secretRef: revision.secret_ref };
  }

  private matchesCredential(revision: RevisionRow): boolean {
    const description = this.credentialDescription(revision);
    const fingerprint = this.resolver.fingerprintFor(description);
    return fingerprint !== undefined && configurationDigest(description, fingerprint) === revision.configuration_digest;
  }

  /**
   * Phase C — the write phase of the probe (§4.3 step 3), executed on the AUTHORIZATION
   * transaction's own client.
   *
   * It re-locks the revision, re-checks the idempotency journal (a competing request may have
   * committed the same key during phase B) and commits the outcome. A `FAIL` is committed just
   * as reliably as a `PASS`: no exception is thrown inside this transaction for a probe result.
   *
   * The write MUST run on `ctx.client`: `withCloudWitness(..., 'write')` re-verifies the live
   * session immediately before COMMIT, so a session that expired during the out-of-transaction
   * S3 round trip rolls the probe and its receipt back instead of answering `401` over an
   * already-committed effect.
   */
  async probeCommit(ctx: CloudWitnessContext, plan: ProbePlan & { readonly kind: 'probe' },
    result: BucketProbeResult): Promise<ProbeOutcome> {
    const { revision, probeId, idempotencyKey, targetRef, digest } = plan;
    const phaseClient = ctx.client;
    await lockRevision(phaseClient, targetRef);
    const raced = await replayed<ProbeOutcome>(phaseClient, ctx, COMMAND.probe, idempotencyKey, targetRef, digest,
      decodeProbeOutcome);
    if (raced !== undefined) { return Object.freeze({ ...raced, replayed: true }); }
    // `probed_at` and `valid_until` share ONE microsecond base computed in SQL, so a clock
    // skew between Node and PostgreSQL can never violate the 043 CHECK (23514). `$4` is cast
    // once for the same reason as `$2` in `register`: it is referenced as the inserted
    // `status` AND inside the CASE, and two deduced types would be SQLSTATE 42P08.
    const { rows } = await phaseClient.query<{ probed_at: Date; valid_until: Date | null }>(
      `WITH ts AS (SELECT pg_catalog.clock_timestamp() AS t)
       INSERT INTO foundation.cloud_witness_probes
           (id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
       SELECT $1, $2::uuid, $3::varchar(64), $4::varchar(16), $5::varchar(64), $6::uuid, ts.t,
              CASE WHEN $4::varchar(16) = 'PASS' THEN ts.t + interval '24 hours' ELSE NULL END
         FROM ts
       RETURNING probed_at, valid_until`,
      [probeId, revision.id, revision.configuration_digest, result.ok ? 'PASS' : 'FAIL',
        result.ok ? null : result.reasonCode, ctx.staffId]);
    const row = rows[0];
    if (row === undefined) { throw new Error('Probe insert returned no row'); }
    const outcome: ProbeOutcome = Object.freeze({
      applied: true, replayed: false, probeId,
      status: result.ok ? 'PASS' : 'FAIL',
      reasonCode: result.ok ? null : result.reasonCode,
      validUntil: row.valid_until?.toISOString() ?? null,
    });
    await commitReceipt(phaseClient, ctx, COMMAND.probe, idempotencyKey, targetRef, digest, outcome,
      `probe ${outcome.status}`);
    return outcome;
  }

  /**
   * The single-call convenience form of the three phases.
   *
   * It is what a NON-HTTP caller (an operator script) uses. The HTTP controller deliberately
   * calls the three phases itself, so its phase A transaction has already committed before the
   * S3 I/O starts.
   */
  async probe(ctx: CloudWitnessContext, id: string, envelope: CommandEnvelope<Record<string, never>>): Promise<ProbeOutcome> {
    const plan = await this.probeBegin(ctx, id, envelope);
    if (plan.kind === 'replay') { return plan.outcome; }
    const result = await this.probeBucket(plan);
    return this.probeCommit(ctx, plan, result);
  }

  // -------------------------------------------------------------------------
  // SwitchCloudWitnessProfile (four steps, one transaction)
  // -------------------------------------------------------------------------
  /**
   * Step 3 of `SwitchCloudWitnessProfile`, on the authorization transaction's own client.
   *
   * §4.3 step 1 (`If-Match` 428/400, strict `Idempotency-Key`, the DTO) is stateless and is
   * decided before this transaction by the HTTP controller; a direct caller gets the same rules
   * from `parseSwitchStateless`.
   *
   * §4.3 step 2 (the PENDING reconciliation) MUST NOT run inside the authorization transaction:
   * it does S3 listing/repair/writes and would hold a pooled connection and the RBAC locks across
   * them (§4.3 p.238). It is therefore NEVER performed here. The HTTP controller calls
   * `reconcilePending` itself, under the off-DB manifest lock and strictly BEFORE
   * `withCloudWitness`; a direct (non-HTTP) caller MUST do the same before it opens its own
   * transaction. `options.reconcile` exists only so such a caller can opt into the step in one
   * call, and it must then already be OUTSIDE its transaction.
   */
  async switch(ctx: CloudWitnessContext, envelope: CommandEnvelope<SwitchProfileBody>,
    generationInDb: (generation: number) => Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>,
    contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>,
    options: { readonly reconcile?: boolean; readonly stateless?: SwitchStateless } = {}): Promise<SwitchResult> {
    // §4.3 step 1: `If-Match` (428/400), `Idempotency-Key` (400) and the DTO are stateless. The
    // controller validates them BEFORE the transaction; a direct caller gets the same rules here.
    const stateless = options.stateless ?? parseSwitchStateless(envelope);
    const digest = requestDigest(ctx, stateless.targetRef, envelope.ifMatch, stateless.body);
    // §4.3 step 2 is NEVER run here (see above): the caller performs it OUTSIDE its transaction,
    // under the off-DB manifest lock. Opting in is only legal from that same position.
    if (options.reconcile === true) { await this.reconcilePending(generationInDb, contourPrefixesEmpty); }
    return this.commitSwitch(ctx, stateless, digest);
  }

  /**
   * The off-DB manifest lock (§4.3 step 2).
   *
   * The controller wraps the WHOLE switch — PENDING reconciliation, the single authorized
   * mutation transaction and the post-commit ACTIVE write — in this callback, so the lock is
   * acquired BEFORE any database transaction and released AFTER the ACTIVE manifest is
   * written. Two concurrent switches therefore cannot interleave their phases.
   */
  async manifestLock<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await this.manifest.serialize(() => this.generationLock === undefined
        ? fn() : this.generationLock(fn));
    } catch (error) {
      if (error instanceof DurableStoreError) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
      throw error;
    }
  }

  /**
   * Step 2 of `SwitchCloudWitnessProfile` (§4.3): the append-only PENDING reconciliation.
   *
   * It MUST run OUTSIDE `withCloudWitness(...)` — the controller calls it under the off-DB
   * manifest lock, BEFORE the authorized transaction — so no pooled connection and no RBAC
   * lock is held across the S3 listing, repair and write it performs (§4.3 p.238).
   *
   * A PARTIALLY mirrored phase is repaired first: one bucket may have accepted the immutable
   * object while the next failed, and `readHead()` is a closed `partial` refusal for it. Without
   * that append-only repair the half-written phase could never be resolved, so both the switch
   * and the recovery would fail with `503` forever.
   */
  async reconcilePending(
    generationInDb: (generation: number) => Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>,
    contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>,
  ): Promise<void> {
    if (this.manifest.repairMirrors !== undefined) { await this.manifest.repairMirrors(); }
    await this.resolvePendingSlot(generationInDb, contourPrefixesEmpty);
  }

  /**
   * Steps 3 of `SwitchCloudWitnessProfile`, on the authorization transaction's own client.
   *
   * The signed `PENDING` manifest is written before the SQL mutations so a crash between the
   * two leaves the marker the next switch resolves; the ACTIVE mirror is NOT written here —
   * `finishSwitch` does that strictly after COMMIT (see the controller).
   */
  private async commitSwitch(ctx: CloudWitnessContext, stateless: SwitchStateless,
    digest: string): Promise<SwitchResult> {
    const client = ctx.client;
    const { body, targetRef, ifMatchVersion, idempotencyKey } = stateless;
    // §4.3 step 3: the switch commit must be durably acknowledged before the ACTIVE
    // manifest is written, otherwise a crash could leave ACTIVE over a lost commit.
    await client.query('SET LOCAL synchronous_commit = on');
    // Lock DAG (§4.3 step 3): state FOR UPDATE -> target revision FOR KEY SHARE ->
    // idempotency advisory lock. lockRevision is the 404 source and is called ONCE.
    const state = await lockState(client);
    const target = await lockRevision(client, targetRef);
    const replay = await replayed<SwitchOutcome>(client, ctx, COMMAND.switch, idempotencyKey, targetRef, digest,
      decodeSwitchOutcome);
    if (replay !== undefined) {
      return Object.freeze({ outcome: Object.freeze({ ...replay, replayed: true }), manifestWritten: false });
    }
    // The two domain 409s come BEFORE the 412, exactly as §4.3 orders them.
    if (targetRef === state.activeProfileRevisionId) { return refuse('CLOUD_WITNESS_PROFILE_CONFLICT'); }
    // A fresh latest PASS probe of THIS revision and digest is mandatory, and freshness is
    // judged by POSTGRESQL — not by the Node clock — so service and trigger cannot disagree.
    const probe = (await client.query<{ status: 'PASS' | 'FAIL'; fresh: boolean }>(
      `SELECT status, (valid_until IS NOT NULL AND valid_until > pg_catalog.clock_timestamp()) AS fresh
          FROM foundation.cloud_witness_probes
         WHERE profile_revision_id = $1 AND configuration_digest = $2
         ORDER BY probed_at DESC, id DESC LIMIT 1`, [target.id, target.configuration_digest])).rows[0];
    if (probe === undefined || probe.status !== 'PASS') { return refuse('CLOUD_WITNESS_PROBE_REQUIRED'); }
    if (!probe.fresh) { return refuse('CLOUD_WITNESS_PROBE_EXPIRED'); }
    // Domain 409 check for rotated secret material precedes 412 If-Match (§4.3); missing
    // runtime secret material or unconfigured bootstrap target stays 503 after 412.
    const description = this.credentialDescription(target);
    const fingerprint = this.resolver.fingerprintFor(description);
    if (fingerprint !== undefined
      && configurationDigest(description, fingerprint) !== target.configuration_digest) {
      return refuse('CLOUD_WITNESS_PROBE_REQUIRED');
    }
    // 412 only after the replay check: a retried command never fails on a moved version.
    if (ifMatchVersion !== state.rowVersion) { return refuse('CLOUD_WITNESS_VERSION_CONFLICT'); }
    // The target profile MUST be in the static bootstrap registry, otherwise the signed
    // manifest could never be mirrored and recovered.
    const bootstrap = bootstrapTargetOf(this.config, target.profile_code);
    if (bootstrap === undefined || fingerprint === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    const nextGeneration = state.activeGeneration + 1;
    const generations = await this.cumulativeGenerations(client, nextGeneration, target);
    // §3.3/§5(2): a slot whose previous attempt was ABORTED is reopened with a NEW immutable
    // PENDING key, so the aborted marker never blocks the retry with a permanent `412`.
    const previousAttempt = await this.manifest.latestAttempt(nextGeneration);
    const attempt = previousAttempt === 0 ? undefined : previousAttempt + 1;
    const payload = {
      schemaVersion: 1 as const, phase: 'PENDING' as const, headGeneration: nextGeneration,
      createdAt: new Date().toISOString(), generations,
      ...(attempt === undefined ? {} : { attempt }),
    };
    // PENDING is written INSIDE the transaction, before the commit.
    await this.manifest.write('PENDING', payload);
    await client.query(`INSERT INTO foundation.cloud_witness_generations
        (generation, profile_revision_id, activated_by, reason) VALUES ($1, $2, $3, $4)`,
    [nextGeneration, target.id, ctx.staffId, body.reason]);
    await client.query(`UPDATE foundation.cloud_witness_state
      SET active_profile_revision_id = $1, active_generation = $2, row_version = row_version + 1, updated_by = $3
      WHERE singleton`, [target.id, nextGeneration, ctx.staffId]);
    const next = Object.freeze({ applied: true as const, replayed: false, activeGeneration: nextGeneration,
      activeProfileRevisionId: target.id, rowVersion: state.rowVersion + 1 });
    await commitReceipt(client, ctx, COMMAND.switch, idempotencyKey, targetRef, digest, next, body.reason);
    // The ACTIVE mirror is promoted from the PENDING payload THIS transaction just wrote
    // (already `1..G+1`), so no second read transaction is needed after COMMIT, a short read
    // can never sign a partial history, and the ACTIVE bytes are reproducible.
    return Object.freeze({ outcome: next, manifestWritten: true, payload: Object.freeze(payload) });
  }

  /**
   * Step 4 of `SwitchCloudWitnessProfile`: the superseding `ACTIVE` mirror (§4.3 p.251-253).
   *
   * Called by the controller strictly AFTER `withCloudWitness(..., 'write')` returned, i.e.
   * after COMMIT, under the same off-DB manifest lock.
   *
   * The ACTIVE payload is the PENDING payload this switch wrote with ONLY `phase` flipped, so
   * the bytes are REPRODUCIBLE: a retry, or the append-only repair of a bucket that lagged
   * behind, appends the very same immutable object instead of a fresh `createdAt` that the
   * first bucket would reject with `412` as a byte mismatch (§4.3 p.253).
   *
   * A failure here is never a silent success: the durable commit means the correct resolution
   * is another `ACTIVE` write (the reconciliation below performs exactly that, and refuses
   * `503` if it cannot), because `G+1` IS in the database.
   */
  async finishSwitch(result: SwitchResult,
    resolution?: SwitchPendingResolution): Promise<SwitchOutcome> {
    if (!result.manifestWritten) {
      if (result.outcome.activeGeneration >= 2 && !(await this.manifest.hasActive(result.outcome.activeGeneration))) {
        if (resolution === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
        try {
          await this.reconcilePending(resolution.generationInDb, resolution.contourPrefixesEmpty);
        } catch {
          return refuse('CLOUD_WITNESS_UNAVAILABLE');
        }
        if (!(await this.manifest.hasActive(result.outcome.activeGeneration))) {
          return refuse('CLOUD_WITNESS_UNAVAILABLE');
        }
        this.logger?.event('cloud_witness_profile_switched');
      }
      return result.outcome;
    }
    const active: CloudWitnessManifestPayload = { ...result.payload, phase: 'ACTIVE' };
    try {
      await this.manifest.write('ACTIVE', active);
      this.logger?.event('cloud_witness_profile_switched');
      return result.outcome;
    } catch {
      // The commit is already durable, so `G+1` is committed: the §4.3 p.253 branch is
      // "committed -> ACTIVE", never ABORTED. Retry through the reconciliation, which also
      // repairs a partially mirrored PENDING/ACTIVE before reading the head.
      if (resolution === undefined) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
      try {
        await this.reconcilePending(resolution.generationInDb, resolution.contourPrefixesEmpty);
      } catch {
        return refuse('CLOUD_WITNESS_UNAVAILABLE');
      }
      if (!(await this.manifest.hasActive(result.outcome.activeGeneration))) {
        return refuse('CLOUD_WITNESS_UNAVAILABLE');
      }
      this.logger?.event('cloud_witness_profile_switched');
      return result.outcome;
    }
  }

  /**
   * The §4.3 p.253 resolution of a switch that failed around its commit.
   *
   * It runs OUTSIDE the authorization transaction (the controller calls it after the failure)
   * and never changes what the caller is told: the original refusal is rethrown by the
   * controller. Its only job is to leave the slot in a defined state —
   *
   *  - `G+1` committed with the matching `(profileRevisionId, configurationDigest)` -> `ACTIVE`;
   *  - `G+1` absent and every contour prefix provably empty -> `ABORTED` (the attempt is closed,
   *    the next switch opens `attempt + 1`);
   *  - `G+1` absent but the contours are not provably empty -> the `PENDING` stays as the
   *    fail-closed marker, and nothing is written.
   *
   * A failure of the resolution itself is swallowed on purpose: the caller is already receiving
   * the closed refusal that caused it, and a resolution error must not replace that code.
   */
  async resolveFailedSwitch(
    generationInDb: (generation: number) => Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>,
    contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>,
  ): Promise<void> {
    try { await this.reconcilePending(generationInDb, contourPrefixesEmpty); } catch { /* fail-closed: PENDING stays */ }
  }

  /**
   * Builds the cumulative `generations[1..next]` array of a switch.
   *
   * The whole array is re-read from the database (not appended from a cached value), so the
   * manifest of generation `G+1` always carries the complete parameters of every earlier
   * generation — including the intermediate ones a later rollback would otherwise lose.
   */
  private async cumulativeGenerations(client: PoolClient, nextGeneration: number,
    target: RevisionRow): Promise<readonly CloudWitnessManifestGeneration[]> {
    const { rows } = await client.query<{
      generation: string; profile_revision_id: string; profile_code: CloudWitnessProfileCode;
      endpoint: string; region: string; bucket: string; key_prefix: string; secret_ref: string;
      configuration_digest: string; activated_at: Date;
    }>(`SELECT g.generation::text AS generation, g.profile_revision_id, r.profile_code, r.endpoint, r.region,
          r.bucket, r.key_prefix, r.secret_ref, r.configuration_digest, g.activated_at
        FROM foundation.cloud_witness_generations g
        JOIN foundation.cloud_witness_profile_revisions r ON r.id = g.profile_revision_id
        ORDER BY g.generation`);
    const generations = rows.map((row) => manifestGeneration({
      generation: exactInteger(row.generation, 'generation'), profileRevisionId: row.profile_revision_id,
      profileCode: row.profile_code, endpoint: row.endpoint, region: row.region, bucket: row.bucket,
      keyPrefix: row.key_prefix, secretRef: row.secret_ref, configurationDigest: row.configuration_digest,
      activatedAt: row.activated_at,
    }));
    // The generation being activated is not in the table yet: it is appended explicitly.
    generations.push(manifestGeneration({
      generation: nextGeneration, profileRevisionId: target.id, profileCode: target.profile_code,
      endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1', bucket: target.bucket,
      keyPrefix: target.key_prefix, secretRef: target.secret_ref,
      configurationDigest: target.configuration_digest, activatedAt: new Date(),
    }));
    return Object.freeze(generations);
  }

  /**
   * Resolves an interrupted `PENDING` slot (§4.3 step 2).
   *
   *  - an existing `ACTIVE` terminally supersedes `PENDING`;
   *  - a slot present in the database with matching `(profileRevisionId,
   *    configurationDigest)` gets its `ACTIVE` written before the switch continues;
   *  - a slot absent from the database with zero contour objects gets an `ABORTED` marker for
   *    the SAME attempt (no `DeleteObject`), which closes that attempt; the next switch opens
   *    `attempt + 1` with a fresh PENDING key;
   *  - a slot absent from the database but WITH contour objects is a fail-closed `503`.
   */
  private async resolvePendingSlot(
    generationInDb: (generation: number) => Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>,
    contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>,
  ): Promise<void> {
    const head = await this.manifest.readHead();
    if (head === undefined || head.payload.phase !== 'PENDING') { return; }
    const slot = head.payload.headGeneration;
    const attempt = head.payload.attempt;
    const active = await this.manifest.read(slot, 'ACTIVE');
    if (active !== undefined) { return; }
    // ABORTED is matched by the SAME `(generation, attempt)` it is written for: a marker of a
    // previous attempt must not suppress the resolution of the current one.
    const aborted = await this.manifest.read(slot, 'ABORTED', attempt);
    if (aborted !== undefined) { return; }
    const inDb = await generationInDb(slot);
    const last = head.payload.generations.at(-1);
    if (inDb !== undefined) {
      if (last === undefined || last.profileRevisionId !== inDb.profileRevisionId
        || last.configurationDigest !== inDb.configurationDigest) {
        return refuse('CLOUD_WITNESS_UNAVAILABLE');
      }
      await this.manifest.write('ACTIVE', { ...head.payload, phase: 'ACTIVE' });
      return;
    }
    const profileCode = last?.profileCode ?? 'YANDEX_CLOUD';
    const empty = await contourPrefixesEmpty(slot, profileCode);
    if (!empty) { return refuse('CLOUD_WITNESS_UNAVAILABLE'); }
    // Same attempt: the marker CLOSES this attempt, it does not open a new one.
    await this.manifest.write('ABORTED', { ...head.payload, phase: 'ABORTED' });
  }
}

/** The seed revision id, re-exported for the controller and the tests. */
export { CLOUD_WITNESS_SEED_REVISION_ID };
