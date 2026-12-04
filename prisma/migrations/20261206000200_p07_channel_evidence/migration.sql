-- 041 · 20261206000200_p07_channel_evidence
-- P07-06a (docs/P07-06-CONTRACT.md §5.1–§5.3): D capability evidence, technical check
-- runs and their results (C-tech), live acceptance runs and their results (C-live).
-- Append-only and guard triggers, ownership FKs and the exact runtime ACL live in 042.
BEGIN;
SET LOCAL search_path = pg_catalog;

-- D attestation of operational admissibility. Revocation is a separate REVOKED row.
CREATE TABLE foundation.channel_capability_evidence (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    environment       varchar(16) NOT NULL,
    platform          varchar(8)  NOT NULL,
    purpose           varchar(32) NOT NULL,
    capability        varchar(16) NOT NULL,
    protocol_ref      varchar(64) NOT NULL,
    source_type       varchar(24) NOT NULL,
    source_ref        varchar(200) NOT NULL,
    source_checksum   varchar(64) NOT NULL,
    status            varchar(16) NOT NULL,
    effective_from    timestamptz NOT NULL,
    valid_until       timestamptz NOT NULL,
    reviewer_staff_id uuid NOT NULL,
    reason            text NOT NULL,
    supersedes_id     uuid,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_capability_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_reviewer_fkey FOREIGN KEY (reviewer_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_capability_platform_check CHECK (platform IN ('TG','VK','MAX')),
    CONSTRAINT channel_capability_purpose_check CHECK (purpose IN ('REQUEST_CONFIRMATION')),
    CONSTRAINT channel_capability_capability_check CHECK (capability IN ('SERVICE','INTERACTIVE','BINDING','AUTH')),
    CONSTRAINT channel_capability_protocol_check CHECK (btrim(protocol_ref) <> ''),
    CONSTRAINT channel_capability_source_check CHECK (source_type IN
        ('PLATFORM_CONFIG','REVIEWED_SOURCE','OWNER_ASSUMPTION')),
    -- An accepted assumption is never presented as a platform-confirmed capability.
    CONSTRAINT channel_capability_assumption_check CHECK (
        source_type <> 'OWNER_ASSUMPTION' OR status <> 'VERIFIED'),
    CONSTRAINT channel_capability_status_check CHECK (status IN ('PENDING','VERIFIED','DENIED','REVOKED')),
    CONSTRAINT channel_capability_checksum_check CHECK (source_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_capability_source_ref_check CHECK (source_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_capability_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_capability_window_check CHECK (valid_until > effective_from),
    CONSTRAINT channel_capability_supersedes_check CHECK (
        (status = 'REVOKED') = (supersedes_id IS NOT NULL)),
    CONSTRAINT channel_capability_scope_key UNIQUE (
        id, connection_id, environment, platform, purpose, capability, protocol_ref),
    -- A revocation belongs to a row of the same scope: connection, environment,
    -- platform, purpose, capability and protocol.
    CONSTRAINT channel_capability_supersedes_fkey
        FOREIGN KEY (supersedes_id, connection_id, environment, platform, purpose, capability, protocol_ref)
        REFERENCES foundation.channel_capability_evidence(
            id, connection_id, environment, platform, purpose, capability, protocol_ref)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX channel_capability_evidence_key
    ON foundation.channel_capability_evidence(
        connection_id, environment, purpose, capability, protocol_ref, effective_from)
    WHERE supersedes_id IS NULL;
-- One revocation per row.
CREATE UNIQUE INDEX channel_capability_supersedes_key
    ON foundation.channel_capability_evidence(supersedes_id) WHERE supersedes_id IS NOT NULL;

-- A check run. Not a result: PASS lives only in channel_readiness_checks.
CREATE TABLE foundation.channel_check_runs (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    requested_by           uuid,
    correlation_id         uuid NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'PENDING',
    due_at                 timestamptz NOT NULL,
    attempt_count          integer NOT NULL DEFAULT 0,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_check_runs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- A run exists only for a real configuration version of this connection.
    CONSTRAINT channel_check_runs_version_fkey
        FOREIGN KEY (connection_id, configuration_revision, credential_key_version, protocol_ref)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision,
            credential_key_version, protocol_ref) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_check_runs_requester_fkey FOREIGN KEY (requested_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_check_runs_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_check_runs_kind_check CHECK (
        check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_check_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','OBSOLETE')),
    CONSTRAINT channel_check_runs_attempt_check CHECK (attempt_count >= 0)
);
CREATE INDEX channel_check_runs_due_idx
    ON foundation.channel_check_runs(state, due_at) WHERE state = 'PENDING';

-- A check result. Append-only, bound to the version of its run.
CREATE TABLE foundation.channel_readiness_checks (
    id                     uuid PRIMARY KEY,
    run_id                 uuid NOT NULL,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    result                 varchar(8)  NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    checked_at             timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reason_code            varchar(64),
    evidence_ref           uuid NOT NULL,
    -- varchar(24), not the contract's varchar(16): 'SCHEDULED_CHECKER' is 17 characters.
    checker_kind           varchar(24) NOT NULL,
    checker_identity       varchar(160) NOT NULL,
    algorithm_version      varchar(32) NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_readiness_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_readiness_kind_check CHECK (check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_readiness_result_check CHECK (result IN ('PASS','FAIL','UNKNOWN')),
    CONSTRAINT channel_readiness_window_check CHECK (valid_until > checked_at),
    CONSTRAINT channel_readiness_checker_check CHECK (checker_kind IN ('SCHEDULED_CHECKER','SERVICE')),
    CONSTRAINT channel_readiness_identity_check CHECK (checker_identity ~ '[^[:space:]]'),
    CONSTRAINT channel_readiness_algorithm_check CHECK (algorithm_version ~ '[^[:space:]]'),
    CONSTRAINT channel_readiness_reason_check CHECK (
        (result = 'PASS' AND reason_code IS NULL)
        OR (result <> 'PASS' AND reason_code IS NOT NULL AND reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'))
);
-- One result per run: a repeated command is idempotent.
CREATE UNIQUE INDEX channel_readiness_run_key ON foundation.channel_readiness_checks(run_id);
CREATE INDEX channel_readiness_lookup_idx ON foundation.channel_readiness_checks(
    connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref,
    checked_at DESC);

-- A live acceptance run. The server fixes the current versions of the connection (D54).
CREATE TABLE foundation.channel_live_acceptance_runs (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    capability_evidence_id uuid NOT NULL,
    purpose                varchar(32) NOT NULL,
    participant_ref        varchar(160) NOT NULL,
    authorization_ref      varchar(160) NOT NULL,
    requested_by           uuid NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'PENDING',
    started_at             timestamptz,
    completed_at           timestamptz,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_live_acceptance_runs_version_fkey
        FOREIGN KEY (connection_id, configuration_revision, credential_key_version, protocol_ref)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision,
            credential_key_version, protocol_ref) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_evidence_fkey FOREIGN KEY (capability_evidence_id)
        REFERENCES foundation.channel_capability_evidence(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_requester_fkey FOREIGN KEY (requested_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- SYNTHETIC is only composition T and the synthetic recorder; R counts only LIVE (§4.2 p.6).
    CONSTRAINT channel_live_acceptance_runs_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_live_acceptance_runs_purpose_check CHECK (purpose = 'REQUEST_CONFIRMATION'),
    CONSTRAINT channel_live_acceptance_runs_participant_check CHECK (participant_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptance_runs_authorization_check CHECK (authorization_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptance_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','ABORTED')),
    CONSTRAINT channel_live_acceptance_runs_pending_check CHECK (
        state <> 'PENDING' OR (started_at IS NULL AND completed_at IS NULL)),
    CONSTRAINT channel_live_acceptance_runs_started_req_check CHECK (
        state NOT IN ('RUNNING','DONE','FAILED') OR started_at IS NOT NULL),
    CONSTRAINT channel_live_acceptance_runs_completed_check CHECK (
        (state IN ('DONE','FAILED','ABORTED')) = (completed_at IS NOT NULL)),
    CONSTRAINT channel_live_acceptance_runs_order_check CHECK (
        started_at IS NULL OR completed_at IS NULL OR started_at <= completed_at),
    -- Target of the composite FK of the result: the result inherits the whole run ownership.
    CONSTRAINT channel_live_acceptance_runs_belong_key UNIQUE (id, connection_id, environment,
        configuration_revision, credential_key_version, protocol_ref, capability_evidence_id)
);

-- A live acceptance result. Append-only; one ordinary result per run (D53).
CREATE TABLE foundation.channel_live_acceptances (
    id                     uuid PRIMARY KEY,
    run_id                 uuid NOT NULL,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    status                 varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    capability_evidence_id uuid NOT NULL,
    report_ref             varchar(200) NOT NULL,
    report_checksum        varchar(64) NOT NULL,
    completed_at           timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reviewer_staff_id      uuid NOT NULL,
    revokes_id             uuid,
    revoke_reason          varchar(32),
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_live_acceptances_reviewer_fkey FOREIGN KEY (reviewer_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_live_acceptances_status_check CHECK (status IN ('PASS','FAIL','REVOKED')),
    CONSTRAINT channel_live_acceptances_checksum_check CHECK (report_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_live_acceptances_report_ref_check CHECK (report_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptances_window_check CHECK (valid_until > completed_at),
    CONSTRAINT channel_live_acceptances_revoke_check CHECK (
        (status = 'REVOKED') = (revokes_id IS NOT NULL)
        AND (status = 'REVOKED') = (revoke_reason IS NOT NULL)),
    CONSTRAINT channel_live_acceptances_revoke_reason_check CHECK (
        revoke_reason IS NULL OR revoke_reason IN ('CREDENTIAL_COMPROMISE','PROTOCOL_CHANGE','MANUAL')),
    CONSTRAINT channel_live_acceptances_run_key UNIQUE (id, run_id)
);
-- D53: one ordinary result per run; a revocation is a separate row.
CREATE UNIQUE INDEX channel_live_acceptances_result_key
    ON foundation.channel_live_acceptances(run_id) WHERE status IN ('PASS','FAIL');
-- One revocation per row.
CREATE UNIQUE INDEX channel_live_acceptances_revokes_key
    ON foundation.channel_live_acceptances(revokes_id) WHERE revokes_id IS NOT NULL;
-- D54: lookup of the effective evidence by version.
CREATE INDEX channel_live_acceptances_version_idx ON foundation.channel_live_acceptances(
    connection_id, environment, configuration_revision, credential_key_version, protocol_ref, status);

-- No runtime access until 042 grants the exact column surface.
REVOKE ALL ON foundation.channel_capability_evidence, foundation.channel_check_runs,
    foundation.channel_readiness_checks, foundation.channel_live_acceptance_runs,
    foundation.channel_live_acceptances FROM PUBLIC, fixlevelup_runtime;

COMMIT;
