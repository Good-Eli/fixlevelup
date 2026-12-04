import { createHash } from 'node:crypto';
import { refuse } from './errors.js';
import {
  CHANNEL_CHECK_KINDS, CHANNEL_PROVIDERS,
} from './types.js';
import type {
  ChannelCapability, ChannelCheckKind, ChannelEnvironment, ChannelEvidenceSource, ChannelProvider,
  ChannelReasonBody, CreateChannelConnectionBody, CreateChannelOptionDraftBody, LiveRevokeReason,
  PublishChannelCatalogBody, RecordChannelCapabilityEvidenceBody, RecordChannelReadinessCheck,
  RecordLiveAcceptance, RequestChannelReadinessChecksBody, ReviseChannelConnectionConfigurationBody,
  RevokeLiveAcceptanceBody, SetChannelMaintenanceBody, StartChannelLiveAcceptanceBody,
  UpdateChannelOptionDraftBody, UpdateChannelPolicyBody, ValidateChannelPublicationBody,
} from './types.js';

/**
 * Strict DTO parsing (docs/P07-06-CONTRACT.md §6): an unknown field — including a path
 * identifier repeated in the body — is a parse refusal, never ignored. Every refusal is
 * `400 CHANNEL_EVIDENCE_INVALID`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_REF = /^[a-z0-9][a-z0-9._:/-]{2,159}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const NON_BLANK = /[^\s]/u;
const MAX_REASON = 1000;

type Body = Record<string, unknown>;

function invalid(): never { return refuse('CHANNEL_EVIDENCE_INVALID'); }

export function asObject(value: unknown): Body {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) { return invalid(); }
  return value as Body;
}

/** Exactly the allowed keys: every required key present, no foreign key. */
function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): Body {
  const body = asObject(value);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(body)) { if (!allowed.has(key)) { return invalid(); } }
  for (const key of required) { if (!Object.hasOwn(body, key)) { return invalid(); } }
  return body;
}

export function uuidValue(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) { return invalid(); }
  return value.toLowerCase();
}

export function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !NON_BLANK.test(value)
    || value.trim() !== value) { return invalid(); }
  return value;
}

function reason(value: unknown): string { return text(value, MAX_REASON); }

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) { return invalid(); }
  return value as T;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) { return invalid(); }
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') { return invalid(); }
  return value;
}

function hex64(value: unknown): string {
  if (typeof value !== 'string' || !HEX64.test(value)) { return invalid(); }
  return value;
}

export function isoInstant(value: unknown): string {
  if (typeof value !== 'string' || !ISO_UTC.test(value) || !Number.isFinite(Date.parse(value))) { return invalid(); }
  return value;
}

function uuidList(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) { return invalid(); }
  const ids = value.map(uuidValue);
  if (new Set(ids).size !== ids.length) { return invalid(); }
  return ids;
}

export function parseProvider(value: unknown): ChannelProvider { return oneOf(value, CHANNEL_PROVIDERS); }
export function parseEnvironment(value: unknown): ChannelEnvironment { return oneOf(value, ['SYNTHETIC', 'LIVE'] as const); }

export function parseCreateConnection(value: unknown): CreateChannelConnectionBody {
  const b = shape(value, ['provider', 'externalConnectionId', 'environment', 'reason']);
  return { provider: parseProvider(b['provider']), externalConnectionId: text(b['externalConnectionId'], 160),
    environment: parseEnvironment(b['environment']), reason: reason(b['reason']) };
}

export function parseReviseConfiguration(value: unknown): ReviseChannelConnectionConfigurationBody {
  const b = shape(value, ['credentialKeyVersion', 'protocolRef', 'secretRef', 'configurationDigest', 'reason']);
  const secretRef = b['secretRef'];
  if (typeof secretRef !== 'string' || !SECRET_REF.test(secretRef)) { return invalid(); }
  return { credentialKeyVersion: text(b['credentialKeyVersion'], 64), protocolRef: text(b['protocolRef'], 64),
    secretRef, configurationDigest: hex64(b['configurationDigest']), reason: reason(b['reason']) };
}

export function parseMaintenance(value: unknown): SetChannelMaintenanceBody {
  const b = shape(value, ['mode', 'reason']);
  return { mode: oneOf(b['mode'], ['ON', 'OFF'] as const), reason: reason(b['reason']) };
}

export function parseReason(value: unknown): ChannelReasonBody {
  const b = shape(value, ['reason']);
  return { reason: reason(b['reason']) };
}

export function parseCheckRuns(value: unknown): RequestChannelReadinessChecksBody {
  const b = shape(value, ['kinds']);
  const kinds = b['kinds'];
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.length > CHANNEL_CHECK_KINDS.length) { return invalid(); }
  const parsed = kinds.map(kind => oneOf(kind, CHANNEL_CHECK_KINDS));
  if (new Set(parsed).size !== parsed.length) { return invalid(); }
  return { kinds: parsed };
}

export function parseRecordReadiness(value: unknown): RecordChannelReadinessCheck {
  const b = shape(value, ['runId', 'kind', 'result', 'checkedAt', 'evidenceRef', 'algorithmVersion'], ['reasonCode']);
  const result = oneOf(b['result'], ['PASS', 'FAIL', 'UNKNOWN'] as const);
  const hasReason = Object.hasOwn(b, 'reasonCode');
  if ((result === 'PASS') === hasReason) { return invalid(); }
  const parsed: RecordChannelReadinessCheck = {
    runId: uuidValue(b['runId']), kind: oneOf<ChannelCheckKind>(b['kind'], CHANNEL_CHECK_KINDS), result,
    checkedAt: isoInstant(b['checkedAt']), evidenceRef: uuidValue(b['evidenceRef']),
    algorithmVersion: text(b['algorithmVersion'], 32),
  };
  if (!hasReason) { return parsed; }
  const code = b['reasonCode'];
  if (typeof code !== 'string' || !REASON_CODE.test(code)) { return invalid(); }
  return { ...parsed, reasonCode: code };
}

export function parseCapabilityEvidence(value: unknown): RecordChannelCapabilityEvidenceBody {
  const b = shape(value, ['environment', 'platform', 'purpose', 'capability', 'protocolRef', 'sourceType', 'sourceRef',
    'sourceChecksum', 'status', 'effectiveFrom', 'reason']);
  const sourceType = oneOf<ChannelEvidenceSource>(b['sourceType'], ['PLATFORM_CONFIG', 'REVIEWED_SOURCE', 'OWNER_ASSUMPTION']);
  // REVOKED is not a recordable status: revocation is its own command.
  const status = oneOf(b['status'], ['PENDING', 'VERIFIED', 'DENIED'] as const);
  // An accepted owner assumption is never presented as a platform-verified capability.
  if (sourceType === 'OWNER_ASSUMPTION' && status === 'VERIFIED') { return invalid(); }
  return {
    environment: parseEnvironment(b['environment']), platform: parseProvider(b['platform']),
    purpose: oneOf(b['purpose'], ['REQUEST_CONFIRMATION'] as const),
    capability: oneOf<ChannelCapability>(b['capability'], ['SERVICE', 'INTERACTIVE', 'BINDING', 'AUTH']),
    protocolRef: text(b['protocolRef'], 64), sourceType, sourceRef: text(b['sourceRef'], 200),
    sourceChecksum: hex64(b['sourceChecksum']), status, effectiveFrom: isoInstant(b['effectiveFrom']),
    reason: reason(b['reason']),
  };
}

export function parseStartLive(value: unknown): StartChannelLiveAcceptanceBody {
  const b = shape(value, ['capabilityEvidenceId', 'participantRef', 'authorizationRef']);
  return { capabilityEvidenceId: uuidValue(b['capabilityEvidenceId']), participantRef: text(b['participantRef'], 160),
    authorizationRef: text(b['authorizationRef'], 160) };
}

export function parseRecordLive(value: unknown): RecordLiveAcceptance {
  const b = shape(value, ['runId', 'reportRef', 'reportChecksum', 'outcome', 'completedAt', 'reviewerStaffId']);
  return { runId: uuidValue(b['runId']), reportRef: text(b['reportRef'], 200), reportChecksum: hex64(b['reportChecksum']),
    outcome: oneOf(b['outcome'], ['PASS', 'FAIL'] as const), completedAt: isoInstant(b['completedAt']),
    reviewerStaffId: uuidValue(b['reviewerStaffId']) };
}

export function parseRevokeLive(value: unknown): RevokeLiveAcceptanceBody {
  const b = shape(value, ['reason']);
  return { reason: oneOf<LiveRevokeReason>(b['reason'], ['CREDENTIAL_COMPROMISE', 'PROTOCOL_CHANGE', 'MANUAL']) };
}

function connectionRef(value: unknown): string | null {
  return value === null ? null : uuidValue(value);
}

export function parseCreateDraft(value: unknown): CreateChannelOptionDraftBody {
  const b = shape(value, ['offerEnabled', 'connectionId', 'purposeBundle', 'displayLabel', 'displayOrder', 'reason']);
  return { offerEnabled: bool(b['offerEnabled']), connectionId: connectionRef(b['connectionId']),
    purposeBundle: oneOf(b['purposeBundle'], ['REQUEST_CONFIRMATION'] as const),
    displayLabel: text(b['displayLabel'], 80), displayOrder: integer(b['displayOrder'], 0, 99), reason: reason(b['reason']) };
}

export function parseUpdateDraft(value: unknown): UpdateChannelOptionDraftBody {
  const b = shape(value, ['reason'], ['offerEnabled', 'connectionId', 'displayLabel', 'displayOrder']);
  return {
    ...(Object.hasOwn(b, 'offerEnabled') ? { offerEnabled: bool(b['offerEnabled']) } : {}),
    ...(Object.hasOwn(b, 'connectionId') ? { connectionId: connectionRef(b['connectionId']) } : {}),
    ...(Object.hasOwn(b, 'displayLabel') ? { displayLabel: text(b['displayLabel'], 80) } : {}),
    ...(Object.hasOwn(b, 'displayOrder') ? { displayOrder: integer(b['displayOrder'], 0, 99) } : {}),
    reason: reason(b['reason']),
  };
}

export function parseValidatePublication(value: unknown): ValidateChannelPublicationBody {
  const b = shape(value, ['expectedCatalogVersion', 'draftIds']);
  return { expectedCatalogVersion: integer(b['expectedCatalogVersion'], 1, Number.MAX_SAFE_INTEGER),
    draftIds: uuidList(b['draftIds'], CHANNEL_PROVIDERS.length) };
}

export function parsePublish(value: unknown): PublishChannelCatalogBody {
  const b = shape(value, ['draftIds', 'expectedDraftVersions', 'reason']);
  const draftIds = uuidList(b['draftIds'], CHANNEL_PROVIDERS.length);
  const raw = asObject(b['expectedDraftVersions']);
  const keys = Object.keys(raw);
  if (keys.length !== draftIds.length) { return invalid(); }
  const expected: Record<string, number> = {};
  for (const key of keys) {
    const id = uuidValue(key);
    if (id !== key || !draftIds.includes(id)) { return invalid(); }
    expected[id] = integer(raw[key], 1, Number.MAX_SAFE_INTEGER);
  }
  return { draftIds, expectedDraftVersions: expected, reason: reason(b['reason']) };
}

export function parsePolicy(value: unknown): UpdateChannelPolicyBody {
  const b = shape(value, ['inactivityMonths', 'proofTtlMinutes', 'callbackDailyLimit', 'ctechTtlHours', 'cliveTtlDays',
    'dTtlDays', 'reason']);
  return {
    inactivityMonths: integer(b['inactivityMonths'], 1, 60), proofTtlMinutes: integer(b['proofTtlMinutes'], 5, 60),
    callbackDailyLimit: integer(b['callbackDailyLimit'], 1, 20), ctechTtlHours: integer(b['ctechTtlHours'], 1, 168),
    cliveTtlDays: integer(b['cliveTtlDays'], 1, 365), dTtlDays: integer(b['dTtlDays'], 1, 730), reason: reason(b['reason']),
  };
}

/** Canonical JSON: object keys sorted recursively, no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') { return JSON.stringify(value); }
  if (Array.isArray(value)) { return `[${value.map(canonicalJson).join(',')}]`; }
  const body = value as Body;
  return `{${Object.keys(body).filter(key => body[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(body[key])}`).join(',')}}`;
}

/** `request_digest` = SHA-256 of `{ targetRef, ifMatch: ifMatchHeader ?? null, body: canonicalBody }` (§4.2). */
export function requestDigest(targetRef: string, ifMatchHeader: string | undefined, body: unknown): string {
  return createHash('sha256').update(canonicalJson({ targetRef, ifMatch: ifMatchHeader ?? null, body }), 'utf8').digest('hex');
}

/** Strong ETag of a 06a aggregate. */
export function etagOf(rowVersion: number): string { return `"v${String(rowVersion)}"`; }

const IF_MATCH = /^"v([1-9][0-9]*)"$/;
/** Required `If-Match`: missing or malformed → `428 PRECONDITION_REQUIRED`. */
export function parseIfMatch(header: string | undefined): number {
  const match = header === undefined ? null : IF_MATCH.exec(header);
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version) || version < 1) { return refuse('PRECONDITION_REQUIRED'); }
  return version;
}

/** Required `Idempotency-Key`: missing or not a UUID → `400 CHANNEL_EVIDENCE_INVALID`. */
export function parseIdempotencyKey(header: string | undefined): string {
  if (header === undefined) { return invalid(); }
  return uuidValue(header);
}
