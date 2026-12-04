/**
 * P07-ADM DTO types (docs/P07-06-CONTRACT.md §6). Path identifiers are never part of a
 * JSON body; internal ports take every field as an argument.
 */
export type ChannelProvider = 'TG' | 'VK' | 'MAX';
export type ChannelCheckKind = 'CONFIG' | 'CREDENTIAL' | 'WEBHOOK' | 'TLS' | 'ADAPTER';
export type ChannelEnvironment = 'SYNTHETIC' | 'LIVE';
export type ChannelCapability = 'SERVICE' | 'INTERACTIVE' | 'BINDING' | 'AUTH';
export type ChannelEvidenceSource = 'PLATFORM_CONFIG' | 'REVIEWED_SOURCE' | 'OWNER_ASSUMPTION';
export type ChannelEvidenceFailure =
  | 'CHANNEL_EVIDENCE_MISSING' | 'CHANNEL_EVIDENCE_STALE' | 'CHANNEL_EVIDENCE_CONFLICT'
  | 'CHANNEL_MAINTENANCE_CONFLICT' | 'CHANNEL_LAST_OFFER_GUARD' | 'CHANNEL_EVIDENCE_FORBIDDEN'
  | 'CHANNEL_EVIDENCE_NOT_FOUND' | 'CHANNEL_EVIDENCE_INVALID'
  | 'PRECONDITION_REQUIRED' | 'PRECONDITION_FAILED';

export const CHANNEL_PROVIDERS: readonly ChannelProvider[] = Object.freeze(['TG', 'VK', 'MAX']);
export const CHANNEL_CHECK_KINDS: readonly ChannelCheckKind[] = Object.freeze(['CONFIG', 'CREDENTIAL', 'WEBHOOK', 'TLS', 'ADAPTER']);
/** The fixed `REQUEST_CONFIRMATION` capability bundle (§4.3); `AUTH` is reserved and never part of it. */
export const REQUEST_CONFIRMATION_CAPABILITIES = Object.freeze(['SERVICE', 'INTERACTIVE', 'BINDING'] as const);

/** Service principals of the internal ports (never transported over HTTP). */
export interface ChannelCheckerPrincipal {
  readonly kind: 'SCHEDULED_CHECKER' | 'SERVICE';
  readonly identity: string;
}
export interface ChannelRecorderPrincipal {
  readonly kind: 'RECORDER';
  readonly identity: string;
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
export interface SetChannelMaintenanceBody {
  readonly mode: 'ON' | 'OFF';
  readonly reason: string;
}
export interface ChannelReasonBody {
  readonly reason: string;
}
export interface RequestChannelReadinessChecksBody {
  readonly kinds: readonly ChannelCheckKind[];
}
export interface ClaimChannelCheckRun { readonly runId: string }
export interface RecordChannelReadinessCheck {
  readonly runId: string;
  readonly kind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly checkedAt: string;
  readonly evidenceRef: string;
  readonly algorithmVersion: string;
  readonly reasonCode?: string;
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
  readonly status: 'PENDING' | 'VERIFIED' | 'DENIED';
  readonly effectiveFrom: string;
  readonly reason: string;
}
export interface StartChannelLiveAcceptanceBody {
  readonly capabilityEvidenceId: string;
  readonly participantRef: string;
  readonly authorizationRef: string;
}
export interface BeginChannelLiveAcceptanceRun { readonly runId: string }
export interface RecordLiveAcceptance {
  readonly runId: string;
  readonly reportRef: string;
  readonly reportChecksum: string;
  readonly outcome: 'PASS' | 'FAIL';
  readonly completedAt: string;
  readonly reviewerStaffId: string;
}
export type LiveRevokeReason = 'CREDENTIAL_COMPROMISE' | 'PROTOCOL_CHANGE' | 'MANUAL';
export interface RevokeLiveAcceptanceBody {
  readonly reason: LiveRevokeReason;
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
export interface PublicCustomerChannelsDTO {
  readonly catalogVersionId: string;
  readonly evaluatedAt: string;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly items: readonly {
    readonly optionVersionId: string;
    readonly provider: ChannelProvider;
    readonly label: string;
    readonly displayOrder: number;
    readonly supportedActions: readonly ('CONFIRM_VISIT' | 'REQUEST_RESCHEDULE' | 'CANCEL_VISIT')[];
  }[];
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

/** Safe outcome of a mutating command: no secrets or raw platform data. */
export type EvidenceOutcome =
  | { readonly applied: true; readonly entityId: string; readonly runIds?: readonly string[]; readonly rowVersion?: number; readonly replayed: boolean }
  | { readonly applied: false; readonly code: ChannelEvidenceFailure; readonly blockers?: readonly ReadinessBlocker[] };
export type AppliedOutcome = Extract<EvidenceOutcome, { readonly applied: true }>;
