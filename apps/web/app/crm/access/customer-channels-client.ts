import {
  ApiError,
  isChannelAdminCapability,
  type Access,
  type Identity,
} from './api';
import { boundedResponseText, FormError } from './p0305-client';

// Strict typed HTTP client for P07-ADM («Настройки → Клиентские каналы»,
// docs/P07-ADM-UI-SPEC.md §1–§4, docs/P07-06-CONTRACT.md §4, §6, §7).
// Relative URLs only; the reverse proxy chooses the Nest host.

export const CHANNEL_PROVIDERS = Object.freeze(['TG', 'VK', 'MAX'] as const);
export type ChannelProvider = (typeof CHANNEL_PROVIDERS)[number];

export const CHANNEL_CHECK_KINDS = Object.freeze(['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER'] as const);
export type ChannelCheckKind = (typeof CHANNEL_CHECK_KINDS)[number];

export const CHANNEL_ENVIRONMENTS = Object.freeze(['SYNTHETIC', 'LIVE'] as const);
export type ChannelEnvironment = (typeof CHANNEL_ENVIRONMENTS)[number];

export const CHANNEL_CAPABILITIES = Object.freeze(['SERVICE', 'INTERACTIVE', 'BINDING', 'AUTH'] as const);
export type ChannelCapability = (typeof CHANNEL_CAPABILITIES)[number];

export const REQUEST_CONFIRMATION_CAPABILITIES = Object.freeze(['SERVICE', 'INTERACTIVE', 'BINDING'] as const);

export const CHANNEL_EVIDENCE_SOURCES = Object.freeze([
  'PLATFORM_CONFIG',
  'REVIEWED_SOURCE',
  'OWNER_ASSUMPTION',
] as const);
export type ChannelEvidenceSource = (typeof CHANNEL_EVIDENCE_SOURCES)[number];

export const CHANNEL_EVIDENCE_INPUT_STATUSES = Object.freeze(['PENDING', 'VERIFIED', 'DENIED'] as const);
export type ChannelEvidenceInputStatus = (typeof CHANNEL_EVIDENCE_INPUT_STATUSES)[number];

export const LIVE_REVOKE_REASONS = Object.freeze([
  'CREDENTIAL_COMPROMISE',
  'PROTOCOL_CHANGE',
  'MANUAL',
] as const);
export type LiveRevokeReason = (typeof LIVE_REVOKE_REASONS)[number];

export const CHANNEL_EVIDENCE_FAILURES = Object.freeze([
  'CHANNEL_EVIDENCE_MISSING',
  'CHANNEL_EVIDENCE_STALE',
  'CHANNEL_EVIDENCE_CONFLICT',
  'CHANNEL_MAINTENANCE_CONFLICT',
  'CHANNEL_LAST_OFFER_GUARD',
  'CHANNEL_EVIDENCE_FORBIDDEN',
  'CHANNEL_EVIDENCE_NOT_FOUND',
  'CHANNEL_EVIDENCE_INVALID',
  'PRECONDITION_REQUIRED',
  'PRECONDITION_FAILED',
] as const);
export type ChannelEvidenceFailure = (typeof CHANNEL_EVIDENCE_FAILURES)[number];

export const CHANNEL_PAYLOAD_BYTES = 1_048_576;
export const CHANNEL_PROBLEM_BYTES = 8_192;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const SECRET_REF_RE = /^[a-z0-9][a-z0-9._:/-]{2,159}$/u;
const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/u;
const ISO_UTC_STRICT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;
const ISO_RESPONSE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u;
const ETAG_RE = /^"v([1-9][0-9]*)"$/u;
const CSRF_RE = /^[A-Za-z0-9_-]{43}$/u;
const NON_BLANK_RE = /[^\s]/u;

export const CHANNEL_MAX_REASON = 1000;
export const CHANNEL_MAX_DISPLAY_LABEL = 80;
export const CHANNEL_MAX_EXTERNAL_CONNECTION_ID = 160;
export const CHANNEL_MAX_CREDENTIAL_KEY_VERSION = 64;
export const CHANNEL_MAX_PROTOCOL_REF = 64;
export const CHANNEL_MAX_SOURCE_REF = 200;
export const CHANNEL_MAX_PARTICIPANT_REF = 160;
export const CHANNEL_MAX_AUTHORIZATION_REF = 160;

export interface ReadinessBlocker {
  readonly layer: 'B' | 'C-tech' | 'C-live' | 'D';
  readonly code: ChannelEvidenceFailure;
  readonly detail?: string;
}

export interface ChannelConnectionRevisionDTO {
  readonly id: string;
  readonly revision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface ChannelCheckRunDTO {
  readonly id: string;
  readonly checkKind: ChannelCheckKind;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'OBSOLETE';
  readonly attemptCount: number;
  readonly dueAt: string;
  readonly createdAt: string;
}

export interface ChannelReadinessCheckDTO {
  readonly id: string;
  readonly runId: string;
  readonly checkKind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly checkedAt: string;
  readonly validUntil: string;
  readonly reasonCode: string | null;
  readonly evidenceRef: string;
}

export interface ChannelCapabilityEvidenceDTO {
  readonly id: string;
  readonly capability: ChannelCapability;
  readonly protocolRef: string;
  readonly sourceType: ChannelEvidenceSource;
  readonly sourceRef: string;
  readonly sourceChecksum: string;
  readonly status: 'PENDING' | 'VERIFIED' | 'DENIED' | 'REVOKED';
  readonly effectiveFrom: string;
  readonly validUntil: string;
  readonly reviewerStaffId: string;
  readonly reason: string;
  readonly supersedesId: string | null;
  readonly createdAt: string;
}

export interface ChannelLiveAcceptanceRunDTO {
  readonly id: string;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly capabilityEvidenceId: string;
  readonly state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'ABORTED';
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
}

export interface ChannelLiveAcceptanceDTO {
  readonly id: string;
  readonly runId: string;
  readonly status: 'PASS' | 'FAIL' | 'REVOKED';
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly capabilityEvidenceId: string;
  readonly reportRef: string;
  readonly reportChecksum: string;
  readonly completedAt: string;
  readonly validUntil: string;
  readonly reviewerStaffId: string;
  readonly revokesId: string | null;
  readonly revokeReason: LiveRevokeReason | null;
  readonly createdAt: string;
}

export interface ChannelConnectionSummaryDTO {
  readonly id: string;
  readonly provider: ChannelProvider;
  readonly externalConnectionId: string;
  readonly environment: ChannelEnvironment;
  readonly state: 'ACTIVE' | 'SUSPENDED';
  readonly maintenance: boolean;
  readonly maintenanceReason: string | null;
  readonly rowVersion: number;
  readonly currentRevision: ChannelConnectionRevisionDTO | null;
  readonly readiness: {
    readonly ready: boolean;
    readonly validUntil: string | null;
    readonly blockers: readonly ReadinessBlocker[];
  };
}

export interface ChannelConnectionListDTO {
  readonly items: readonly ChannelConnectionSummaryDTO[];
}

export interface ChannelConnectionDetailDTO extends ChannelConnectionSummaryDTO {
  readonly revisions: readonly ChannelConnectionRevisionDTO[];
  readonly checkRuns: readonly ChannelCheckRunDTO[];
  readonly readinessChecks: readonly ChannelReadinessCheckDTO[];
  readonly capabilityEvidence: readonly ChannelCapabilityEvidenceDTO[];
  readonly liveAcceptanceRuns: readonly ChannelLiveAcceptanceRunDTO[];
  readonly liveAcceptances: readonly ChannelLiveAcceptanceDTO[];
}

export interface ChannelPolicyDTO {
  readonly versionId: string;
  readonly revision: number;
  readonly rowVersion: number;
  readonly inactivityMonths: number;
  readonly proofTtlMinutes: number;
  readonly callbackDailyLimit: number;
  readonly ctechTtlHours: number;
  readonly cliveTtlDays: number;
  readonly dTtlDays: number;
  readonly reason: string;
  readonly createdAt: string;
}

export interface ChannelOptionAdminDTO {
  readonly optionId: string;
  readonly provider: ChannelProvider;
  readonly purposeBundle: 'REQUEST_CONFIRMATION';
  readonly published: {
    readonly optionVersionId: string;
    readonly revision: number;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
    readonly displayLabel: string;
    readonly displayOrder: number;
  } | null;
  readonly draft: {
    readonly optionVersionId: string;
    readonly revision: number;
    readonly rowVersion: number;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
    readonly displayLabel: string;
    readonly displayOrder: number;
  } | null;
  readonly effectiveOfferable: boolean;
  readonly blockers: readonly ReadinessBlocker[];
  readonly affects: 'NEW_REQUESTS_ONLY';
}

export interface ChannelOptionsCatalogDTO {
  readonly catalogVersionId: string;
  readonly catalogRevision: number;
  readonly rowVersion: number;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly options: readonly ChannelOptionAdminDTO[];
}

export interface ChannelOptionsHistoryItemDTO {
  readonly catalogVersionId: string;
  readonly catalogRevision: number;
  readonly previousCatalogVersionId: string | null;
  readonly reason: string;
  readonly actorStaffId: string | null;
  readonly createdAt: string;
  readonly entries: readonly {
    readonly provider: ChannelProvider;
    readonly optionVersionId: string;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
  }[];
}

export interface ChannelOptionsHistoryDTO {
  readonly items: readonly ChannelOptionsHistoryItemDTO[];
  readonly nextCursor?: string;
}

export interface ValidateChannelPublicationDTO {
  readonly valid: boolean;
  readonly currentCatalogVersion: number;
  readonly items: readonly {
    readonly provider: ChannelProvider;
    readonly optionVersionId: string;
    readonly publishable: boolean;
    readonly blockers: readonly ReadinessBlocker[];
  }[];
}

export interface AppliedOutcome {
  readonly applied: true;
  readonly entityId: string;
  readonly runIds?: readonly string[];
  readonly rowVersion?: number;
  readonly replayed: boolean;
}

export interface CreateChannelConnectionBody {
  readonly provider: ChannelProvider;
  readonly externalConnectionId: string;
  readonly environment: ChannelEnvironment;
  readonly reason: string;
}

export interface ReviseChannelConnectionConfigurationBody {
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
}

export interface RequestChannelReadinessChecksBody {
  readonly kinds: readonly ChannelCheckKind[];
}

export interface RecordChannelCapabilityEvidenceBody {
  readonly environment: ChannelEnvironment;
  readonly platform: ChannelProvider;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly capability: ChannelCapability;
  readonly protocolRef: string;
  readonly sourceType: ChannelEvidenceSource;
  readonly sourceRef: string;
  readonly sourceChecksum: string;
  readonly status: ChannelEvidenceInputStatus;
  readonly effectiveFrom: string;
  readonly reason: string;
}

export interface StartChannelLiveAcceptanceBody {
  readonly capabilityEvidenceId: string;
  readonly participantRef: string;
  readonly authorizationRef: string;
}

export interface RevokeLiveAcceptanceBody {
  readonly reason: LiveRevokeReason;
}

export interface SetChannelMaintenanceBody {
  readonly mode: 'ON' | 'OFF';
  readonly reason: string;
}

export interface ChannelReasonBody {
  readonly reason: string;
}

export interface CreateChannelOptionDraftBody {
  readonly offerEnabled: boolean;
  readonly connectionId: string | null;
  readonly purposeBundle: 'REQUEST_CONFIRMATION';
  readonly displayLabel: string;
  readonly displayOrder: number;
  readonly reason: string;
}

export interface UpdateChannelOptionDraftBody {
  readonly offerEnabled?: boolean;
  readonly connectionId?: string | null;
  readonly displayLabel?: string;
  readonly displayOrder?: number;
  readonly reason: string;
}

export interface ValidateChannelPublicationBody {
  readonly expectedCatalogVersion: number;
  readonly draftIds: readonly string[];
}

export interface PublishChannelCatalogBody {
  readonly draftIds: readonly string[];
  readonly expectedDraftVersions: Readonly<Record<string, number>>;
  readonly reason: string;
}

export interface UpdateChannelPolicyBody {
  readonly inactivityMonths: number;
  readonly proofTtlMinutes: number;
  readonly callbackDailyLimit: number;
  readonly ctechTtlHours: number;
  readonly cliveTtlDays: number;
  readonly dTtlDays: number;
  readonly reason: string;
}

export interface ChannelOptionsCatalogSnapshot {
  readonly catalog: ChannelOptionsCatalogDTO;
  readonly etag: string;
  readonly asOf: number;
}

export interface ChannelOptionsHistorySnapshot {
  readonly history: ChannelOptionsHistoryDTO;
  readonly asOf: number;
}

export interface ChannelConnectionsSnapshot {
  readonly list: ChannelConnectionListDTO;
  readonly asOf: number;
}

export interface ChannelConnectionDetailSnapshot {
  readonly detail: ChannelConnectionDetailDTO;
  readonly etag: string;
  readonly asOf: number;
}

export interface ChannelPolicySnapshot {
  readonly policy: ChannelPolicyDTO;
  readonly etag: string;
  readonly asOf: number;
}

export interface AppliedOutcomeSnapshot {
  readonly outcome: AppliedOutcome;
  readonly etag: string;
}

type Json = Record<string, unknown>;

function invalid(label: string): never {
  throw new Error(`Invalid customer channels ${label}`);
}

function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  label = 'object',
): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(label);
  }
  const row = value as Json;
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(row)) {
    if (!allowed.has(key)) {
      invalid(label);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(row, key)) {
      invalid(label);
    }
  }
  return row;
}

function boundedString(value: unknown, max: number, label: string): string {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > max
    || !NON_BLANK_RE.test(value)
    || value.trim() !== value
  ) {
    invalid(label);
  }
  return value;
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    invalid(label);
  }
  return value;
}

function hex64(value: unknown, label: string): string {
  if (typeof value !== 'string' || !HEX64_RE.test(value)) {
    invalid(label);
  }
  return value;
}

function secretRefField(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SECRET_REF_RE.test(value)) {
    invalid(label);
  }
  return value;
}

function iso(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 48
    || !ISO_RESPONSE_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid(label);
  }
  return value;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    invalid(label);
  }
  return value;
}

function intRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(label);
  }
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    invalid(label);
  }
  return value;
}

function literal<const T extends string>(value: unknown, values: readonly T[], label: string): T {
  const found = values.find((candidate) => candidate === value);
  if (found === undefined) {
    invalid(label);
  }
  return found;
}

function nullable<T>(read: (item: unknown) => T, value: unknown): T | null {
  return value === null ? null : read(value);
}

function list<T>(value: unknown, read: (item: unknown) => T, label: string, max = 10_000): readonly T[] {
  if (!Array.isArray(value) || value.length > max) {
    invalid(label);
  }
  return Object.freeze((value as unknown[]).map(read));
}

export function decodeReadinessBlocker(value: unknown): ReadinessBlocker {
  const row = shape(value, ['layer', 'code'], ['detail'], 'readiness blocker');
  const layer = literal(row['layer'], ['B', 'C-tech', 'C-live', 'D'] as const, 'blocker layer');
  const code = literal(row['code'], CHANNEL_EVIDENCE_FAILURES, 'blocker code');
  const detail = Object.hasOwn(row, 'detail') ? boundedString(row['detail'], 200, 'blocker detail') : undefined;
  return Object.freeze({
    layer,
    code,
    ...(detail === undefined ? {} : { detail }),
  });
}

export function decodeChannelConnectionRevision(value: unknown): ChannelConnectionRevisionDTO {
  const row = shape(
    value,
    ['id', 'revision', 'credentialKeyVersion', 'protocolRef', 'secretRef', 'configurationDigest', 'reason', 'createdBy', 'createdAt'],
    [],
    'connection revision',
  );
  return Object.freeze({
    id: uuid(row['id'], 'revision id'),
    revision: positiveInt(row['revision'], 'revision number'),
    credentialKeyVersion: boundedString(row['credentialKeyVersion'], CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'credentialKeyVersion'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'protocolRef'),
    secretRef: secretRefField(row['secretRef'], 'secretRef'),
    configurationDigest: hex64(row['configurationDigest'], 'configurationDigest'),
    reason: boundedString(row['reason'], CHANNEL_MAX_REASON, 'revision reason'),
    createdBy: uuid(row['createdBy'], 'revision createdBy'),
    createdAt: iso(row['createdAt'], 'revision createdAt'),
  });
}

function decodeReadinessSummary(value: unknown): ChannelConnectionSummaryDTO['readiness'] {
  const row = shape(value, ['ready', 'validUntil', 'blockers'], [], 'readiness summary');
  return Object.freeze({
    ready: boolean(row['ready'], 'readiness ready'),
    validUntil: nullable((item) => iso(item, 'readiness validUntil'), row['validUntil']),
    blockers: list(row['blockers'], decodeReadinessBlocker, 'readiness blockers', 100),
  });
}

const SUMMARY_KEYS = [
  'id',
  'provider',
  'externalConnectionId',
  'environment',
  'state',
  'maintenance',
  'maintenanceReason',
  'rowVersion',
  'currentRevision',
  'readiness',
] as const;

function decodeConnectionSummaryFields(row: Json): ChannelConnectionSummaryDTO {
  const maintenance = boolean(row['maintenance'], 'connection maintenance');
  const maintenanceReason = nullable(
    (item) => boundedString(item, CHANNEL_MAX_REASON, 'maintenanceReason'),
    row['maintenanceReason'],
  );
  return Object.freeze({
    id: uuid(row['id'], 'connection id'),
    provider: literal(row['provider'], CHANNEL_PROVIDERS, 'connection provider'),
    externalConnectionId: boundedString(row['externalConnectionId'], CHANNEL_MAX_EXTERNAL_CONNECTION_ID, 'externalConnectionId'),
    environment: literal(row['environment'], CHANNEL_ENVIRONMENTS, 'connection environment'),
    state: literal(row['state'], ['ACTIVE', 'SUSPENDED'] as const, 'connection state'),
    maintenance,
    maintenanceReason,
    rowVersion: intRange(row['rowVersion'], 0, Number.MAX_SAFE_INTEGER, 'connection rowVersion'),
    currentRevision: nullable(decodeChannelConnectionRevision, row['currentRevision']),
    readiness: decodeReadinessSummary(row['readiness']),
  });
}

export function decodeChannelConnectionSummary(value: unknown): ChannelConnectionSummaryDTO {
  return decodeConnectionSummaryFields(shape(value, SUMMARY_KEYS, [], 'connection summary'));
}

export function decodeChannelConnectionList(value: unknown): ChannelConnectionListDTO {
  const row = shape(value, ['items'], [], 'connection list');
  return Object.freeze({
    items: list(row['items'], decodeChannelConnectionSummary, 'connection items', 1000),
  });
}

function decodeChannelCheckRun(value: unknown): ChannelCheckRunDTO {
  const row = shape(
    value,
    ['id', 'checkKind', 'configurationRevision', 'credentialKeyVersion', 'protocolRef', 'state', 'attemptCount', 'dueAt', 'createdAt'],
    [],
    'check run',
  );
  return Object.freeze({
    id: uuid(row['id'], 'checkRun id'),
    checkKind: literal(row['checkKind'], CHANNEL_CHECK_KINDS, 'checkRun kind'),
    configurationRevision: positiveInt(row['configurationRevision'], 'checkRun configurationRevision'),
    credentialKeyVersion: boundedString(row['credentialKeyVersion'], CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'checkRun credentialKeyVersion'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'checkRun protocolRef'),
    state: literal(row['state'], ['PENDING', 'RUNNING', 'DONE', 'FAILED', 'OBSOLETE'] as const, 'checkRun state'),
    attemptCount: intRange(row['attemptCount'], 0, Number.MAX_SAFE_INTEGER, 'checkRun attemptCount'),
    dueAt: iso(row['dueAt'], 'checkRun dueAt'),
    createdAt: iso(row['createdAt'], 'checkRun createdAt'),
  });
}

function decodeChannelReadinessCheck(value: unknown): ChannelReadinessCheckDTO {
  const row = shape(
    value,
    ['id', 'runId', 'checkKind', 'result', 'configurationRevision', 'credentialKeyVersion', 'protocolRef', 'checkedAt', 'validUntil', 'reasonCode', 'evidenceRef'],
    [],
    'readiness check',
  );
  return Object.freeze({
    id: uuid(row['id'], 'readinessCheck id'),
    runId: uuid(row['runId'], 'readinessCheck runId'),
    checkKind: literal(row['checkKind'], CHANNEL_CHECK_KINDS, 'readinessCheck kind'),
    result: literal(row['result'], ['PASS', 'FAIL', 'UNKNOWN'] as const, 'readinessCheck result'),
    configurationRevision: positiveInt(row['configurationRevision'], 'readinessCheck configurationRevision'),
    credentialKeyVersion: boundedString(row['credentialKeyVersion'], CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'readinessCheck credentialKeyVersion'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'readinessCheck protocolRef'),
    checkedAt: iso(row['checkedAt'], 'readinessCheck checkedAt'),
    validUntil: iso(row['validUntil'], 'readinessCheck validUntil'),
    reasonCode: nullable((item) => {
      if (typeof item !== 'string' || !REASON_CODE_RE.test(item)) {
        invalid('readinessCheck reasonCode');
      }
      return item;
    }, row['reasonCode']),
    evidenceRef: uuid(row['evidenceRef'], 'readinessCheck evidenceRef'),
  });
}

function decodeChannelCapabilityEvidence(value: unknown): ChannelCapabilityEvidenceDTO {
  const row = shape(
    value,
    [
      'id',
      'capability',
      'protocolRef',
      'sourceType',
      'sourceRef',
      'sourceChecksum',
      'status',
      'effectiveFrom',
      'validUntil',
      'reviewerStaffId',
      'reason',
      'supersedesId',
      'createdAt',
    ],
    [],
    'capability evidence',
  );
  return Object.freeze({
    id: uuid(row['id'], 'evidence id'),
    capability: literal(row['capability'], CHANNEL_CAPABILITIES, 'evidence capability'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'evidence protocolRef'),
    sourceType: literal(row['sourceType'], CHANNEL_EVIDENCE_SOURCES, 'evidence sourceType'),
    sourceRef: boundedString(row['sourceRef'], CHANNEL_MAX_SOURCE_REF, 'evidence sourceRef'),
    sourceChecksum: hex64(row['sourceChecksum'], 'evidence sourceChecksum'),
    status: literal(row['status'], ['PENDING', 'VERIFIED', 'DENIED', 'REVOKED'] as const, 'evidence status'),
    effectiveFrom: iso(row['effectiveFrom'], 'evidence effectiveFrom'),
    validUntil: iso(row['validUntil'], 'evidence validUntil'),
    reviewerStaffId: uuid(row['reviewerStaffId'], 'evidence reviewerStaffId'),
    reason: boundedString(row['reason'], CHANNEL_MAX_REASON, 'evidence reason'),
    supersedesId: nullable((item) => uuid(item, 'evidence supersedesId'), row['supersedesId']),
    createdAt: iso(row['createdAt'], 'evidence createdAt'),
  });
}

function decodeChannelLiveAcceptanceRun(value: unknown): ChannelLiveAcceptanceRunDTO {
  const row = shape(
    value,
    [
      'id',
      'configurationRevision',
      'credentialKeyVersion',
      'protocolRef',
      'capabilityEvidenceId',
      'state',
      'startedAt',
      'completedAt',
      'createdAt',
    ],
    [],
    'live acceptance run',
  );
  return Object.freeze({
    id: uuid(row['id'], 'liveRun id'),
    configurationRevision: positiveInt(row['configurationRevision'], 'liveRun configurationRevision'),
    credentialKeyVersion: boundedString(row['credentialKeyVersion'], CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'liveRun credentialKeyVersion'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'liveRun protocolRef'),
    capabilityEvidenceId: uuid(row['capabilityEvidenceId'], 'liveRun capabilityEvidenceId'),
    state: literal(row['state'], ['PENDING', 'RUNNING', 'DONE', 'FAILED', 'ABORTED'] as const, 'liveRun state'),
    startedAt: nullable((item) => iso(item, 'liveRun startedAt'), row['startedAt']),
    completedAt: nullable((item) => iso(item, 'liveRun completedAt'), row['completedAt']),
    createdAt: iso(row['createdAt'], 'liveRun createdAt'),
  });
}

function decodeChannelLiveAcceptance(value: unknown): ChannelLiveAcceptanceDTO {
  const row = shape(
    value,
    [
      'id',
      'runId',
      'status',
      'configurationRevision',
      'credentialKeyVersion',
      'protocolRef',
      'capabilityEvidenceId',
      'reportRef',
      'reportChecksum',
      'completedAt',
      'validUntil',
      'reviewerStaffId',
      'revokesId',
      'revokeReason',
      'createdAt',
    ],
    [],
    'live acceptance',
  );
  return Object.freeze({
    id: uuid(row['id'], 'liveAcceptance id'),
    runId: uuid(row['runId'], 'liveAcceptance runId'),
    status: literal(row['status'], ['PASS', 'FAIL', 'REVOKED'] as const, 'liveAcceptance status'),
    configurationRevision: positiveInt(row['configurationRevision'], 'liveAcceptance configurationRevision'),
    credentialKeyVersion: boundedString(row['credentialKeyVersion'], CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'liveAcceptance credentialKeyVersion'),
    protocolRef: boundedString(row['protocolRef'], CHANNEL_MAX_PROTOCOL_REF, 'liveAcceptance protocolRef'),
    capabilityEvidenceId: uuid(row['capabilityEvidenceId'], 'liveAcceptance capabilityEvidenceId'),
    reportRef: boundedString(row['reportRef'], CHANNEL_MAX_SOURCE_REF, 'liveAcceptance reportRef'),
    reportChecksum: hex64(row['reportChecksum'], 'liveAcceptance reportChecksum'),
    completedAt: iso(row['completedAt'], 'liveAcceptance completedAt'),
    validUntil: iso(row['validUntil'], 'liveAcceptance validUntil'),
    reviewerStaffId: uuid(row['reviewerStaffId'], 'liveAcceptance reviewerStaffId'),
    revokesId: nullable((item) => uuid(item, 'liveAcceptance revokesId'), row['revokesId']),
    revokeReason: nullable((item) => literal(item, LIVE_REVOKE_REASONS, 'liveAcceptance revokeReason'), row['revokeReason']),
    createdAt: iso(row['createdAt'], 'liveAcceptance createdAt'),
  });
}

export function decodeChannelConnectionDetail(value: unknown): ChannelConnectionDetailDTO {
  const row = shape(
    value,
    [
      ...SUMMARY_KEYS,
      'revisions',
      'checkRuns',
      'readinessChecks',
      'capabilityEvidence',
      'liveAcceptanceRuns',
      'liveAcceptances',
    ],
    [],
    'connection detail',
  );
  const summary = decodeConnectionSummaryFields(row);
  if (summary.rowVersion < 1) {
    invalid('connection detail rowVersion');
  }
  return Object.freeze({
    ...summary,
    revisions: list(row['revisions'], decodeChannelConnectionRevision, 'detail revisions', 1000),
    checkRuns: list(row['checkRuns'], decodeChannelCheckRun, 'detail checkRuns', 200),
    readinessChecks: list(row['readinessChecks'], decodeChannelReadinessCheck, 'detail readinessChecks', 200),
    capabilityEvidence: list(row['capabilityEvidence'], decodeChannelCapabilityEvidence, 'detail capabilityEvidence', 200),
    liveAcceptanceRuns: list(row['liveAcceptanceRuns'], decodeChannelLiveAcceptanceRun, 'detail liveAcceptanceRuns', 200),
    liveAcceptances: list(row['liveAcceptances'], decodeChannelLiveAcceptance, 'detail liveAcceptances', 200),
  });
}

export function decodeChannelPolicy(value: unknown): ChannelPolicyDTO {
  const row = shape(
    value,
    [
      'versionId',
      'revision',
      'rowVersion',
      'inactivityMonths',
      'proofTtlMinutes',
      'callbackDailyLimit',
      'ctechTtlHours',
      'cliveTtlDays',
      'dTtlDays',
      'reason',
      'createdAt',
    ],
    [],
    'channel policy',
  );
  return Object.freeze({
    versionId: uuid(row['versionId'], 'policy versionId'),
    revision: positiveInt(row['revision'], 'policy revision'),
    rowVersion: positiveInt(row['rowVersion'], 'policy rowVersion'),
    inactivityMonths: intRange(row['inactivityMonths'], 1, 60, 'policy inactivityMonths'),
    proofTtlMinutes: intRange(row['proofTtlMinutes'], 5, 60, 'policy proofTtlMinutes'),
    callbackDailyLimit: intRange(row['callbackDailyLimit'], 1, 20, 'policy callbackDailyLimit'),
    ctechTtlHours: intRange(row['ctechTtlHours'], 1, 168, 'policy ctechTtlHours'),
    cliveTtlDays: intRange(row['cliveTtlDays'], 1, 365, 'policy cliveTtlDays'),
    dTtlDays: intRange(row['dTtlDays'], 1, 730, 'policy dTtlDays'),
    reason: boundedString(row['reason'], CHANNEL_MAX_REASON, 'policy reason'),
    createdAt: iso(row['createdAt'], 'policy createdAt'),
  });
}

function decodePublishedOptionVersion(value: unknown): NonNullable<ChannelOptionAdminDTO['published']> {
  const row = shape(
    value,
    ['optionVersionId', 'revision', 'offerEnabled', 'connectionId', 'displayLabel', 'displayOrder'],
    [],
    'published option version',
  );
  return Object.freeze({
    optionVersionId: uuid(row['optionVersionId'], 'published optionVersionId'),
    revision: positiveInt(row['revision'], 'published revision'),
    offerEnabled: boolean(row['offerEnabled'], 'published offerEnabled'),
    connectionId: nullable((item) => uuid(item, 'published connectionId'), row['connectionId']),
    displayLabel: boundedString(row['displayLabel'], CHANNEL_MAX_DISPLAY_LABEL, 'published displayLabel'),
    displayOrder: intRange(row['displayOrder'], 0, 99, 'published displayOrder'),
  });
}

function decodeDraftOptionVersion(value: unknown): NonNullable<ChannelOptionAdminDTO['draft']> {
  const row = shape(
    value,
    ['optionVersionId', 'revision', 'rowVersion', 'offerEnabled', 'connectionId', 'displayLabel', 'displayOrder'],
    [],
    'draft option version',
  );
  return Object.freeze({
    optionVersionId: uuid(row['optionVersionId'], 'draft optionVersionId'),
    revision: positiveInt(row['revision'], 'draft revision'),
    rowVersion: positiveInt(row['rowVersion'], 'draft rowVersion'),
    offerEnabled: boolean(row['offerEnabled'], 'draft offerEnabled'),
    connectionId: nullable((item) => uuid(item, 'draft connectionId'), row['connectionId']),
    displayLabel: boundedString(row['displayLabel'], CHANNEL_MAX_DISPLAY_LABEL, 'draft displayLabel'),
    displayOrder: intRange(row['displayOrder'], 0, 99, 'draft displayOrder'),
  });
}

export function decodeChannelOptionAdmin(value: unknown): ChannelOptionAdminDTO {
  const row = shape(
    value,
    ['optionId', 'provider', 'purposeBundle', 'published', 'draft', 'effectiveOfferable', 'blockers', 'affects'],
    [],
    'channel option',
  );
  return Object.freeze({
    optionId: uuid(row['optionId'], 'optionId'),
    provider: literal(row['provider'], CHANNEL_PROVIDERS, 'option provider'),
    purposeBundle: literal(row['purposeBundle'], ['REQUEST_CONFIRMATION'] as const, 'option purposeBundle'),
    published: nullable(decodePublishedOptionVersion, row['published']),
    draft: nullable(decodeDraftOptionVersion, row['draft']),
    effectiveOfferable: boolean(row['effectiveOfferable'], 'option effectiveOfferable'),
    blockers: list(row['blockers'], decodeReadinessBlocker, 'option blockers', 100),
    affects: literal(row['affects'], ['NEW_REQUESTS_ONLY'] as const, 'option affects'),
  });
}

export function decodeChannelOptionsCatalog(value: unknown): ChannelOptionsCatalogDTO {
  const row = shape(
    value,
    ['catalogVersionId', 'catalogRevision', 'rowVersion', 'purpose', 'options'],
    [],
    'channel options catalog',
  );
  const options = list(row['options'], decodeChannelOptionAdmin, 'catalog options', CHANNEL_PROVIDERS.length);
  if (new Set(options.map((o) => o.provider)).size !== options.length) {
    invalid('catalog duplicate provider');
  }
  return Object.freeze({
    catalogVersionId: uuid(row['catalogVersionId'], 'catalogVersionId'),
    catalogRevision: positiveInt(row['catalogRevision'], 'catalogRevision'),
    rowVersion: positiveInt(row['rowVersion'], 'catalog rowVersion'),
    purpose: literal(row['purpose'], ['REQUEST_CONFIRMATION'] as const, 'catalog purpose'),
    options,
  });
}

function decodeChannelOptionsHistoryEntry(value: unknown): ChannelOptionsHistoryItemDTO['entries'][number] {
  const row = shape(value, ['provider', 'optionVersionId', 'offerEnabled', 'connectionId'], [], 'history entry');
  return Object.freeze({
    provider: literal(row['provider'], CHANNEL_PROVIDERS, 'history entry provider'),
    optionVersionId: uuid(row['optionVersionId'], 'history entry optionVersionId'),
    offerEnabled: boolean(row['offerEnabled'], 'history entry offerEnabled'),
    connectionId: nullable((item) => uuid(item, 'history entry connectionId'), row['connectionId']),
  });
}

function decodeChannelOptionsHistoryItem(value: unknown): ChannelOptionsHistoryItemDTO {
  const row = shape(
    value,
    ['catalogVersionId', 'catalogRevision', 'previousCatalogVersionId', 'reason', 'actorStaffId', 'createdAt', 'entries'],
    [],
    'history item',
  );
  return Object.freeze({
    catalogVersionId: uuid(row['catalogVersionId'], 'history catalogVersionId'),
    catalogRevision: positiveInt(row['catalogRevision'], 'history catalogRevision'),
    previousCatalogVersionId: nullable((item) => uuid(item, 'history previousCatalogVersionId'), row['previousCatalogVersionId']),
    reason: boundedString(row['reason'], CHANNEL_MAX_REASON, 'history reason'),
    actorStaffId: nullable((item) => uuid(item, 'history actorStaffId'), row['actorStaffId']),
    createdAt: iso(row['createdAt'], 'history createdAt'),
    entries: list(row['entries'], decodeChannelOptionsHistoryEntry, 'history entries', CHANNEL_PROVIDERS.length),
  });
}

export function decodeChannelOptionsHistory(value: unknown): ChannelOptionsHistoryDTO {
  const row = shape(value, ['items'], ['nextCursor'], 'channel options history');
  const nextCursor = Object.hasOwn(row, 'nextCursor')
    ? boundedString(row['nextCursor'], 64, 'history nextCursor')
    : undefined;
  if (nextCursor !== undefined && !/^[1-9][0-9]*$/u.test(nextCursor)) {
    invalid('history nextCursor');
  }
  return Object.freeze({
    items: list(row['items'], decodeChannelOptionsHistoryItem, 'history items', 100),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

function decodeValidateItem(value: unknown): ValidateChannelPublicationDTO['items'][number] {
  const row = shape(value, ['provider', 'optionVersionId', 'publishable', 'blockers'], [], 'validate item');
  return Object.freeze({
    provider: literal(row['provider'], CHANNEL_PROVIDERS, 'validate provider'),
    optionVersionId: uuid(row['optionVersionId'], 'validate optionVersionId'),
    publishable: boolean(row['publishable'], 'validate publishable'),
    blockers: list(row['blockers'], decodeReadinessBlocker, 'validate blockers', 100),
  });
}

export function decodeValidateChannelPublication(value: unknown): ValidateChannelPublicationDTO {
  const row = shape(value, ['valid', 'currentCatalogVersion', 'items'], [], 'validate publication');
  return Object.freeze({
    valid: boolean(row['valid'], 'validate valid'),
    currentCatalogVersion: intRange(row['currentCatalogVersion'], 0, Number.MAX_SAFE_INTEGER, 'validate currentCatalogVersion'),
    items: list(row['items'], decodeValidateItem, 'validate items', CHANNEL_PROVIDERS.length),
  });
}

export function decodeAppliedOutcome(value: unknown): AppliedOutcome {
  const row = shape(value, ['applied', 'entityId', 'replayed'], ['runIds', 'rowVersion'], 'applied outcome');
  if (row['applied'] !== true) {
    invalid('applied outcome');
  }
  const runIds = Object.hasOwn(row, 'runIds')
    ? list(row['runIds'], (item) => uuid(item, 'outcome runId'), 'outcome runIds', 100)
    : undefined;
  const rowVersion = Object.hasOwn(row, 'rowVersion')
    ? positiveInt(row['rowVersion'], 'outcome rowVersion')
    : undefined;
  return Object.freeze({
    applied: true as const,
    entityId: uuid(row['entityId'], 'outcome entityId'),
    replayed: boolean(row['replayed'], 'outcome replayed'),
    ...(runIds === undefined ? {} : { runIds }),
    ...(rowVersion === undefined ? {} : { rowVersion }),
  });
}

/** Strict `"v<N>"` parser for `ETag`/`If-Match`; N is a positive safe integer. */
export function parseChannelEtag(value: string | null): string {
  const digits = value === null ? undefined : ETAG_RE.exec(value)?.[1];
  if (digits === undefined) {
    invalid('ETag');
  }
  const version = Number(digits);
  if (!Number.isSafeInteger(version) || version < 1) {
    invalid('ETag');
  }
  return `"v${String(version)}"`;
}

function requireVersionEtag(value: string | null, rowVersion: number): string {
  const parsed = parseChannelEtag(value);
  if (parsed !== `"v${String(rowVersion)}"`) {
    invalid('ETag header');
  }
  return parsed;
}

/** Request-side UTF-16 `.trim()` validators matching `apps/api/src/channels/admin/dto.ts`. */
export function channelAdminText(value: unknown, max: number, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0 || trimmed.length > max || !NON_BLANK_RE.test(trimmed)) {
    throw new FormError(`Поле «${label}» должно содержать от 1 до ${String(max)} символов (без учёта крайних пробелов).`);
  }
  return trimmed;
}

export function channelReason(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_REASON, 'Причина');
}

export function channelDisplayLabel(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_DISPLAY_LABEL, 'Отображаемое название');
}

export function channelExternalConnectionId(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_EXTERNAL_CONNECTION_ID, 'Внешний ID подключения');
}

export function channelCredentialKeyVersion(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_CREDENTIAL_KEY_VERSION, 'Версия ключа (credentialKeyVersion)');
}

export function channelProtocolRef(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_PROTOCOL_REF, 'Ссылка на протокол (protocolRef)');
}

export function channelSourceRef(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_SOURCE_REF, 'Источник (sourceRef)');
}

export function channelParticipantRef(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_PARTICIPANT_REF, 'Идентификатор участника (participantRef)');
}

export function channelAuthorizationRef(value: unknown): string {
  return channelAdminText(value, CHANNEL_MAX_AUTHORIZATION_REF, 'Идентификатор допуска (authorizationRef)');
}

export function channelSecretRef(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!SECRET_REF_RE.test(trimmed)) {
    throw new FormError('Укажите внешнюю ссылку на секрет (secretRef): 3–160 символов [a-z0-9._:/-], начинается со строчной буквы или цифры.');
  }
  return trimmed;
}

export function channelHex64(value: unknown, label = 'Контрольная сумма / дайджест SHA-256'): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!HEX64_RE.test(trimmed)) {
    throw new FormError(`${label}: ровно 64 шестнадцатеричных символа нижнего регистра.`);
  }
  return trimmed;
}

export function channelIsoUtc(value: unknown, label = 'Время (UTC ISO-8601)'): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!ISO_UTC_STRICT_RE.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) {
    throw new FormError(`${label}: укажите время строго в формате UTC с суффиксом Z (например, 2026-12-06T12:00:00Z).`);
  }
  return trimmed;
}

export function channelUuid(value: unknown, label = 'Идентификатор'): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!UUID_RE.test(trimmed)) {
    throw new FormError(`${label}: требуется корректный UUID.`);
  }
  return trimmed.toLowerCase();
}

export function channelInteger(value: unknown, min: number, max: number, label: string): number {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^-?\d+$/u.test(value.trim())
      ? Number(value.trim())
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new FormError(`Поле «${label}» должно быть целым числом от ${String(min)} до ${String(max)}.`);
  }
  return parsed;
}

export function channelDisplayOrder(value: unknown): number {
  return channelInteger(value, 0, 99, 'Порядок отображения');
}

export function validateCapabilityEvidenceInput(
  input: RecordChannelCapabilityEvidenceBody,
): RecordChannelCapabilityEvidenceBody {
  if (input.sourceType === 'OWNER_ASSUMPTION' && input.status === 'VERIFIED') {
    throw new FormError('Комбинация OWNER_ASSUMPTION + VERIFIED запрещена (AS-MAX-01): допущение владельца не может иметь статус VERIFIED.');
  }
  const environment = literal(input.environment, CHANNEL_ENVIRONMENTS, 'evidence environment');
  const platform = literal(input.platform, CHANNEL_PROVIDERS, 'evidence platform');
  const purpose: unknown = input.purpose;
  if (purpose !== 'REQUEST_CONFIRMATION') {
    throw new FormError('Допустим только purpose REQUEST_CONFIRMATION.');
  }
  const capability = literal(input.capability, CHANNEL_CAPABILITIES, 'evidence capability');
  const sourceType = literal(input.sourceType, CHANNEL_EVIDENCE_SOURCES, 'evidence sourceType');
  const status = literal(input.status, CHANNEL_EVIDENCE_INPUT_STATUSES, 'evidence status');
  return Object.freeze({
    environment,
    platform,
    purpose: 'REQUEST_CONFIRMATION',
    capability,
    protocolRef: channelProtocolRef(input.protocolRef),
    sourceType,
    sourceRef: channelSourceRef(input.sourceRef),
    sourceChecksum: channelHex64(input.sourceChecksum, 'sourceChecksum'),
    status,
    effectiveFrom: channelIsoUtc(input.effectiveFrom, 'effectiveFrom'),
    reason: channelReason(input.reason),
  });
}

export function validatePolicyInput(input: UpdateChannelPolicyBody): UpdateChannelPolicyBody {
  return Object.freeze({
    inactivityMonths: channelInteger(input.inactivityMonths, 1, 60, 'Срок неактивности (мес.)'),
    proofTtlMinutes: channelInteger(input.proofTtlMinutes, 5, 60, 'Окно свежести доказательства (мин.)'),
    callbackDailyLimit: channelInteger(input.callbackDailyLimit, 1, 20, 'Суточный лимит обратных звонков'),
    ctechTtlHours: channelInteger(input.ctechTtlHours, 1, 168, 'TTL C-tech (ч.)'),
    cliveTtlDays: channelInteger(input.cliveTtlDays, 1, 365, 'TTL C-live (дн.)'),
    dTtlDays: channelInteger(input.dTtlDays, 1, 730, 'TTL D (дн.)'),
    reason: channelReason(input.reason),
  });
}

/** `hasChannelAdmin` mirrors server RBAC: `SYSTEM ADMIN` + projected `channels.*` grant only. */
export function hasChannelAdmin(a: Access, code: string): boolean {
  return a.role.type === 'SYSTEM'
    && a.role.code === 'ADMIN'
    && isChannelAdminCapability(code)
    && (a.channelPermissions?.includes(code) ?? false);
}

export function isCustomerChannelsConflict(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 412 || error.status === 428);
}

export class CustomerChannelsProblem extends ApiError {
  constructor(
    status: number,
    readonly code: string | null,
    readonly blockers?: readonly ReadinessBlocker[] | undefined,
  ) {
    super(status);
    this.name = 'CustomerChannelsProblem';
  }
}

export function formatReadinessBlockers(blockers: readonly ReadinessBlocker[]): string {
  return blockers
    .map((blocker) => `${blocker.layer}: ${blocker.code}${blocker.detail === undefined ? '' : ` (${blocker.detail})`}`)
    .join('; ');
}

export function customerChannelsMessage(error: unknown): string {
  if (error instanceof FormError) {
    return error.message;
  }
  if (error instanceof CustomerChannelsProblem) {
    const suffix = error.blockers && error.blockers.length > 0
      ? ` Блокеры: ${formatReadinessBlockers(error.blockers)}.`
      : '';
    switch (error.code) {
      case 'CHANNEL_EVIDENCE_MISSING':
        return `Недостаточно действующих доказательств готовности канала.${suffix}`;
      case 'CHANNEL_EVIDENCE_STALE':
        return `Доказательства готовности устарели или относятся к предыдущей версии конфигурации.${suffix}`;
      case 'CHANNEL_EVIDENCE_CONFLICT':
        return `Конфликт состояния или ключа идемпотентности. Обновите данные и проверьте состояние.${suffix}`;
      case 'CHANNEL_MAINTENANCE_CONFLICT':
        return `Конфликт режима техобслуживания: снимите канал с публикации (A-off) перед включением техобслуживания.${suffix}`;
      case 'CHANNEL_LAST_OFFER_GUARD':
        return `Нельзя снять последний активный клиентский канал без принятого профиля обратного звонка.${suffix}`;
      case 'CHANNEL_EVIDENCE_FORBIDDEN':
        return 'Действие запрещено. Проверьте права доступа channels.*.';
      case 'CHANNEL_EVIDENCE_NOT_FOUND':
        return 'Запрошенное подключение, черновик или свидетельство не найдено.';
      case 'CHANNEL_EVIDENCE_INVALID':
        return `Сервер отклонил введённые параметры или заголовки.${suffix}`;
      case 'PRECONDITION_REQUIRED':
        return 'Не указан заголовок If-Match. Обновите данные перед повторной отправкой.';
      case 'PRECONDITION_FAILED':
        return 'Версия объекта изменилась (If-Match). Обновите снимок и повторите действие вручную.';
      case 'REQUEST_REJECTED':
        return error.status === 503
          ? 'Контур администрирования каналов временно недоступен (503). Операция не выполнена.'
          : 'Запрос отклонён сервером.';
    }
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return 'Сервер отклонил введённые данные. Проверьте поля.';
      case 401:
        return 'Сессия отсутствует или истекла. Войдите снова.';
      case 403:
        return 'Действие запрещено. Проверьте актуальные права доступа.';
      case 404:
        return 'Объект недоступен или не найден.';
      case 409:
        return 'Конфликт состояния: операция не выполнена. Обновите снимок состояния.';
      case 412:
      case 428:
        return 'Версия состояния изменилась или не указана. Обновите снимок состояния.';
      case 503:
        return 'Контур администрирования каналов временно недоступен (503).';
    }
  }
  return 'Нет подтверждения от сервера. Обновите данные перед повторной отправкой.';
}

function relative(path: string): string {
  const segments = path.split('?')[0]?.split('/') ?? [];
  if (!/^[a-z0-9_./-]+(?:\?[^#\s\\]*)?$/iu.test(path) || segments.some((s) => !s || s === '.' || s === '..')) {
    throw new Error('Invalid customer channels path');
  }
  return `/api/v1/${path}`;
}

interface RequestOptions {
  readonly method: 'GET' | 'POST' | 'PATCH';
  readonly csrf?: string | undefined;
  readonly body?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly ifMatch?: string | undefined;
}

async function parseProblem(response: Response): Promise<never> {
  let code: string | null = null;
  let blockers: readonly ReadinessBlocker[] | undefined;
  try {
    const parsed: unknown = JSON.parse(await boundedResponseText(response, CHANNEL_PROBLEM_BYTES));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Json;
      const rawCode = obj['code'];
      if (typeof rawCode === 'string' && REASON_CODE_RE.test(rawCode)) {
        code = rawCode;
      }
      if (Array.isArray(obj['blockers'])) {
        try {
          blockers = Object.freeze((obj['blockers'] as unknown[]).map(decodeReadinessBlocker));
        } catch {
          blockers = undefined;
        }
      }
    }
  } catch {
    // HTTP status remains authoritative even when the problem body is unreadable.
  }
  throw new CustomerChannelsProblem(response.status, code, blockers);
}

async function request<T>(
  signal: AbortSignal,
  path: string,
  read: (value: unknown) => T,
  options: RequestOptions,
): Promise<{ readonly data: T; readonly etag: string | null }> {
  signal.throwIfAborted();
  const headers = new Headers({ Accept: 'application/json', 'X-Auth-Request': '1' });
  if (options.method !== 'GET') {
    if (options.csrf === undefined || !CSRF_RE.test(options.csrf)) {
      throw new Error('Missing CSRF');
    }
    headers.set('Content-Type', 'application/json');
    headers.set('X-CSRF-Token', options.csrf);
    if (options.idempotencyKey !== undefined) {
      headers.set('Idempotency-Key', options.idempotencyKey);
    }
    if (options.ifMatch !== undefined) {
      headers.set('If-Match', options.ifMatch);
    }
  }
  const response = await fetch(relative(path), {
    signal,
    credentials: 'same-origin',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers,
    method: options.method,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  signal.throwIfAborted();
  if (!response.ok) {
    return parseProblem(response);
  }
  const rawEtag = response.headers.get('etag');
  const envelope = JSON.parse(await boundedResponseText(response, CHANNEL_PAYLOAD_BYTES)) as unknown;
  signal.throwIfAborted();
  const outer = shape(envelope, ['data', 'meta'], [], 'response envelope');
  const meta = shape(outer['meta'], ['requestId'], [], 'response meta');
  uuid(meta['requestId'], 'response requestId');
  return {
    data: read(outer['data']),
    etag: rawEtag === null ? null : parseChannelEtag(rawEtag),
  };
}

function outcomeSnapshot(data: AppliedOutcome, etag: string | null): AppliedOutcomeSnapshot {
  const version = data.rowVersion;
  if (version === undefined) {
    invalid('outcome rowVersion');
  }
  return Object.freeze({ outcome: data, etag: requireVersionEtag(etag, version) });
}

export interface CustomerChannelsIO {
  readonly catalog: () => Promise<ChannelOptionsCatalogSnapshot>;
  readonly history: (options?: { readonly limit?: number | undefined; readonly cursor?: string | undefined }) => Promise<ChannelOptionsHistorySnapshot>;
  readonly connections: () => Promise<ChannelConnectionsSnapshot>;
  readonly connection: (connectionId: string) => Promise<ChannelConnectionDetailSnapshot>;
  readonly policy: () => Promise<ChannelPolicySnapshot>;
  readonly validatePublication: (input: ValidateChannelPublicationBody) => Promise<ValidateChannelPublicationDTO>;
  readonly createConnection: (input: CreateChannelConnectionBody) => Promise<AppliedOutcomeSnapshot>;
  readonly reviseConfiguration: (
    connectionId: string,
    input: ReviseChannelConnectionConfigurationBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly requestCheckRuns: (
    connectionId: string,
    input: RequestChannelReadinessChecksBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly recordCapabilityEvidence: (
    connectionId: string,
    input: RecordChannelCapabilityEvidenceBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly revokeCapabilityEvidence: (evidenceId: string, input: ChannelReasonBody) => Promise<AppliedOutcome>;
  readonly startLiveAcceptance: (
    connectionId: string,
    input: StartChannelLiveAcceptanceBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly abortLiveAcceptanceRun: (runId: string, input: ChannelReasonBody) => Promise<AppliedOutcome>;
  readonly revokeLiveAcceptance: (acceptanceId: string, input: RevokeLiveAcceptanceBody) => Promise<AppliedOutcome>;
  readonly setMaintenance: (
    connectionId: string,
    input: SetChannelMaintenanceBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly suspendConnection: (
    connectionId: string,
    input: ChannelReasonBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly resumeConnection: (
    connectionId: string,
    input: ChannelReasonBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly createOptionDraft: (
    provider: ChannelProvider,
    input: CreateChannelOptionDraftBody,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly updateOptionDraft: (
    provider: ChannelProvider,
    draftId: string,
    input: UpdateChannelOptionDraftBody,
    etag: string,
  ) => Promise<AppliedOutcomeSnapshot>;
  readonly publishCatalog: (input: PublishChannelCatalogBody, etag: string) => Promise<AppliedOutcomeSnapshot>;
  readonly updatePolicy: (input: UpdateChannelPolicyBody, etag: string) => Promise<AppliedOutcomeSnapshot>;
}

export function createCustomerChannelsIO(signal: AbortSignal, identity: Identity): CustomerChannelsIO {
  if (!CSRF_RE.test(identity.csrf)) {
    throw new Error('Missing CSRF');
  }
  const csrf = identity.csrf;

  return Object.freeze({
    catalog: async (): Promise<ChannelOptionsCatalogSnapshot> => {
      const response = await request(
        signal,
        'settings/customer-channel-options?purpose=REQUEST_CONFIRMATION',
        decodeChannelOptionsCatalog,
        { method: 'GET' },
      );
      return Object.freeze({
        catalog: response.data,
        etag: requireVersionEtag(response.etag, response.data.rowVersion),
        asOf: Date.now(),
      });
    },

    history: async (
      options: { readonly limit?: number | undefined; readonly cursor?: string | undefined } = {},
    ): Promise<ChannelOptionsHistorySnapshot> => {
      const params = new URLSearchParams();
      if (options.limit !== undefined) {
        params.set('limit', String(channelInteger(options.limit, 1, 100, 'limit')));
      }
      if (options.cursor !== undefined) {
        const cursor = channelAdminText(options.cursor, 64, 'cursor');
        if (!/^[1-9][0-9]*$/u.test(cursor)) {
          throw new FormError('Некорректный курсор истории.');
        }
        params.set('cursor', cursor);
      }
      const qs = params.toString();
      const path = qs ? `settings/customer-channel-options/history?${qs}` : 'settings/customer-channel-options/history';
      const response = await request(signal, path, decodeChannelOptionsHistory, { method: 'GET' });
      return Object.freeze({
        history: response.data,
        asOf: Date.now(),
      });
    },

    connections: async (): Promise<ChannelConnectionsSnapshot> => {
      const response = await request(signal, 'channel-connections', decodeChannelConnectionList, { method: 'GET' });
      return Object.freeze({
        list: response.data,
        asOf: Date.now(),
      });
    },

    connection: async (connectionId: string): Promise<ChannelConnectionDetailSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const response = await request(signal, `channel-connections/${id}`, decodeChannelConnectionDetail, { method: 'GET' });
      return Object.freeze({
        detail: response.data,
        etag: requireVersionEtag(response.etag, response.data.rowVersion),
        asOf: Date.now(),
      });
    },

    policy: async (): Promise<ChannelPolicySnapshot> => {
      const response = await request(signal, 'settings/customer-channels/policy', decodeChannelPolicy, { method: 'GET' });
      return Object.freeze({
        policy: response.data,
        etag: requireVersionEtag(response.etag, response.data.rowVersion),
        asOf: Date.now(),
      });
    },

    validatePublication: async (input: ValidateChannelPublicationBody): Promise<ValidateChannelPublicationDTO> => {
      const expectedCatalogVersion = channelInteger(
        input.expectedCatalogVersion,
        1,
        Number.MAX_SAFE_INTEGER,
        'expectedCatalogVersion',
      );
      if (input.draftIds.length > CHANNEL_PROVIDERS.length) {
        throw new FormError('Превышено число черновиков в проверке.');
      }
      const draftIds = input.draftIds.map((id) => channelUuid(id, 'draftId'));
      if (new Set(draftIds).size !== draftIds.length) {
        throw new FormError('Дублирующиеся draftIds в проверке.');
      }
      const body = JSON.stringify({ expectedCatalogVersion, draftIds });
      const response = await request(
        signal,
        'settings/customer-channel-options/publications/validate',
        decodeValidateChannelPublication,
        { method: 'POST', csrf, body },
      );
      return response.data;
    },

    createConnection: async (input: CreateChannelConnectionBody): Promise<AppliedOutcomeSnapshot> => {
      const body = JSON.stringify({
        provider: literal(input.provider, CHANNEL_PROVIDERS, 'provider'),
        externalConnectionId: channelExternalConnectionId(input.externalConnectionId),
        environment: literal(input.environment, CHANNEL_ENVIRONMENTS, 'environment'),
        reason: channelReason(input.reason),
      });
      const response = await request(signal, 'channel-connections', decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        body,
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    reviseConfiguration: async (
      connectionId: string,
      input: ReviseChannelConnectionConfigurationBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      const body = JSON.stringify({
        credentialKeyVersion: channelCredentialKeyVersion(input.credentialKeyVersion),
        protocolRef: channelProtocolRef(input.protocolRef),
        secretRef: channelSecretRef(input.secretRef),
        configurationDigest: channelHex64(input.configurationDigest, 'configurationDigest'),
        reason: channelReason(input.reason),
      });
      const response = await request(signal, `channel-connections/${id}/configurations`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body,
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    requestCheckRuns: async (
      connectionId: string,
      input: RequestChannelReadinessChecksBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      if (input.kinds.length === 0 || input.kinds.length > CHANNEL_CHECK_KINDS.length) {
        throw new FormError('Выберите хотя бы один тип проверки C-tech.');
      }
      const kinds = input.kinds.map((kind) => literal(kind, CHANNEL_CHECK_KINDS, 'checkKind'));
      if (new Set(kinds).size !== kinds.length) {
        throw new FormError('Типы проверок C-tech не должны повторяться.');
      }
      const response = await request(signal, `channel-connections/${id}/check-runs`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body: JSON.stringify({ kinds }),
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    recordCapabilityEvidence: async (
      connectionId: string,
      input: RecordChannelCapabilityEvidenceBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      const validated = validateCapabilityEvidenceInput(input);
      const response = await request(signal, `channel-connections/${id}/capability-evidence`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body: JSON.stringify(validated),
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    revokeCapabilityEvidence: async (evidenceId: string, input: ChannelReasonBody): Promise<AppliedOutcome> => {
      const id = channelUuid(evidenceId, 'evidenceId');
      const body = JSON.stringify({ reason: channelReason(input.reason) });
      const response = await request(signal, `channel-capability-evidence/${id}/revocations`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        body,
      });
      return response.data;
    },

    startLiveAcceptance: async (
      connectionId: string,
      input: StartChannelLiveAcceptanceBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      if (Object.hasOwn(input, 'reason')) {
        throw new FormError('Запуск C-live принимает ровно 3 поля (без поля reason).');
      }
      const body = JSON.stringify({
        capabilityEvidenceId: channelUuid(input.capabilityEvidenceId, 'capabilityEvidenceId'),
        participantRef: channelParticipantRef(input.participantRef),
        authorizationRef: channelAuthorizationRef(input.authorizationRef),
      });
      const response = await request(signal, `channel-connections/${id}/live-acceptance-runs`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body,
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    abortLiveAcceptanceRun: async (runId: string, input: ChannelReasonBody): Promise<AppliedOutcome> => {
      const id = channelUuid(runId, 'runId');
      const body = JSON.stringify({ reason: channelReason(input.reason) });
      const response = await request(signal, `channel-live-acceptance-runs/${id}/abort`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        body,
      });
      return response.data;
    },

    revokeLiveAcceptance: async (acceptanceId: string, input: RevokeLiveAcceptanceBody): Promise<AppliedOutcome> => {
      const id = channelUuid(acceptanceId, 'acceptanceId');
      const reason = literal(input.reason, LIVE_REVOKE_REASONS, 'revokeReason');
      const response = await request(signal, `channel-live-acceptances/${id}/revocations`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        body: JSON.stringify({ reason }),
      });
      return response.data;
    },

    setMaintenance: async (
      connectionId: string,
      input: SetChannelMaintenanceBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      const body = JSON.stringify({
        mode: literal(input.mode, ['ON', 'OFF'] as const, 'maintenance mode'),
        reason: channelReason(input.reason),
      });
      const response = await request(signal, `channel-connections/${id}/maintenance`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body,
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    suspendConnection: async (
      connectionId: string,
      input: ChannelReasonBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      const response = await request(signal, `channel-connections/${id}/suspensions`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body: JSON.stringify({ reason: channelReason(input.reason) }),
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    resumeConnection: async (
      connectionId: string,
      input: ChannelReasonBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const id = channelUuid(connectionId, 'connectionId');
      const ifMatch = parseChannelEtag(etag);
      const response = await request(signal, `channel-connections/${id}/resumptions`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        ifMatch,
        body: JSON.stringify({ reason: channelReason(input.reason) }),
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    createOptionDraft: async (
      provider: ChannelProvider,
      input: CreateChannelOptionDraftBody,
    ): Promise<AppliedOutcomeSnapshot> => {
      const p = literal(provider, CHANNEL_PROVIDERS, 'provider');
      const purposeBundle: unknown = input.purposeBundle;
      if (purposeBundle !== 'REQUEST_CONFIRMATION') {
        throw new FormError('CreateChannelOptionDraft требует purposeBundle: REQUEST_CONFIRMATION.');
      }
      const body = JSON.stringify({
        offerEnabled: boolean(input.offerEnabled, 'offerEnabled'),
        connectionId: input.connectionId === null ? null : channelUuid(input.connectionId, 'connectionId'),
        purposeBundle: 'REQUEST_CONFIRMATION',
        displayLabel: channelDisplayLabel(input.displayLabel),
        displayOrder: channelDisplayOrder(input.displayOrder),
        reason: channelReason(input.reason),
      });
      const response = await request(signal, `settings/customer-channel-options/${p}/drafts`, decodeAppliedOutcome, {
        method: 'POST',
        csrf,
        idempotencyKey: crypto.randomUUID(),
        body,
      });
      return outcomeSnapshot(response.data, response.etag);
    },

    updateOptionDraft: async (
      provider: ChannelProvider,
      draftId: string,
      input: UpdateChannelOptionDraftBody,
      etag: string,
    ): Promise<AppliedOutcomeSnapshot> => {
      const p = literal(provider, CHANNEL_PROVIDERS, 'provider');
      const id = channelUuid(draftId, 'draftId');
      const ifMatch = parseChannelEtag(etag);
      if (Object.hasOwn(input, 'purposeBundle')) {
        throw new FormError('UpdateChannelOptionDraft (PATCH) не должен содержать purposeBundle.');
      }
      const payload: Record<string, unknown> = {
        reason: channelReason(input.reason),
      };
      if (input.offerEnabled !== undefined) {
        payload['offerEnabled'] = boolean(input.offerEnabled, 'offerEnabled');
      }
      if (input.connectionId !== undefined) {
        payload['connectionId'] = input.connectionId === null ? null : channelUuid(input.connectionId, 'connectionId');
      }
      if (input.displayLabel !== undefined) {
        payload['displayLabel'] = channelDisplayLabel(input.displayLabel);
      }
      if (input.displayOrder !== undefined) {
        payload['displayOrder'] = channelDisplayOrder(input.displayOrder);
      }
      const response = await request(
        signal,
        `settings/customer-channel-options/${p}/drafts/${id}`,
        decodeAppliedOutcome,
        {
          method: 'PATCH',
          csrf,
          idempotencyKey: crypto.randomUUID(),
          ifMatch,
          body: JSON.stringify(payload),
        },
      );
      return outcomeSnapshot(response.data, response.etag);
    },

    publishCatalog: async (input: PublishChannelCatalogBody, etag: string): Promise<AppliedOutcomeSnapshot> => {
      const ifMatch = parseChannelEtag(etag);
      if (input.draftIds.length > CHANNEL_PROVIDERS.length) {
        throw new FormError('Превышено число черновиков в публикации.');
      }
      const draftIds = input.draftIds.map((id) => channelUuid(id, 'draftId'));
      if (new Set(draftIds).size !== draftIds.length) {
        throw new FormError('Дублирующиеся draftIds в публикации.');
      }
      const keys = Object.keys(input.expectedDraftVersions);
      if (keys.length !== draftIds.length) {
        throw new FormError('expectedDraftVersions должен соответствовать списку draftIds.');
      }
      const expectedDraftVersions: Record<string, number> = {};
      for (const key of keys) {
        const normalized = channelUuid(key, 'expectedDraftVersions key');
        if (normalized !== key || !draftIds.includes(normalized)) {
          throw new FormError('Несоответствие ключей expectedDraftVersions и draftIds.');
        }
        expectedDraftVersions[normalized] = channelInteger(
          input.expectedDraftVersions[normalized],
          1,
          Number.MAX_SAFE_INTEGER,
          'expectedDraftVersion',
        );
      }
      const body = JSON.stringify({
        draftIds,
        expectedDraftVersions,
        reason: channelReason(input.reason),
      });
      const response = await request(
        signal,
        'settings/customer-channel-options/publications',
        decodeAppliedOutcome,
        {
          method: 'POST',
          csrf,
          idempotencyKey: crypto.randomUUID(),
          ifMatch,
          body,
        },
      );
      return outcomeSnapshot(response.data, response.etag);
    },

    updatePolicy: async (input: UpdateChannelPolicyBody, etag: string): Promise<AppliedOutcomeSnapshot> => {
      const ifMatch = parseChannelEtag(etag);
      const validated = validatePolicyInput(input);
      const response = await request(
        signal,
        'settings/customer-channels/policy-versions',
        decodeAppliedOutcome,
        {
          method: 'POST',
          csrf,
          idempotencyKey: crypto.randomUUID(),
          ifMatch,
          body: JSON.stringify(validated),
        },
      );
      return outcomeSnapshot(response.data, response.etag);
    },
  });
}
