-- 040 · 20261206000100_p07_channel_admin_catalog
-- P07-06a (docs/P07-06-CONTRACT.md §5.0): connection configuration revisions and
-- controls, customer channel options and their versions, the offer catalog with its
-- current pointer, the channel policy with its current pointer, the admin command
-- journal and the proof admission verdicts. Additive only: no existing table changes.
-- Guards, ownership FKs, permissions and the exact runtime ACL live in 042.
BEGIN;
SET LOCAL search_path = pg_catalog;

-- Immutable version of a connection configuration. No secrets: only a reference and a digest.
CREATE TABLE foundation.channel_connection_revisions (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    revision               bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    secret_ref             varchar(160) NOT NULL,
    configuration_digest   varchar(64) NOT NULL,
    reason                 text NOT NULL,
    created_by             uuid NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connection_revisions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_revisions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_revisions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_connection_revisions_credential_check CHECK (btrim(credential_key_version) <> ''),
    CONSTRAINT channel_connection_revisions_protocol_check CHECK (btrim(protocol_ref) <> ''),
    CONSTRAINT channel_connection_revisions_secret_check CHECK (secret_ref ~ '^[a-z0-9][a-z0-9._:/-]{2,159}$'),
    CONSTRAINT channel_connection_revisions_digest_check CHECK (configuration_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_connection_revisions_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_connection_revisions_number_key UNIQUE (connection_id, revision),
    -- Target of the composite FKs of runs and results (§5.3): version = configuration + key + protocol.
    CONSTRAINT channel_connection_revisions_version_key
        UNIQUE (connection_id, revision, credential_key_version, protocol_ref)
);

-- Managed state of a connection: current revision and maintenance.
-- channel_connections (P07-01) is unchanged; ACTIVE/SUSPENDED stays there.
CREATE TABLE foundation.channel_connection_controls (
    connection_id          uuid PRIMARY KEY,
    current_revision       bigint,
    maintenance            boolean NOT NULL DEFAULT false,
    maintenance_reason     text,
    row_version            bigint NOT NULL DEFAULT 1,
    updated_by             uuid,
    updated_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connection_controls_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_revision_fkey FOREIGN KEY (connection_id, current_revision)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_actor_fkey FOREIGN KEY (updated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_reason_check CHECK (
        (NOT maintenance AND maintenance_reason IS NULL)
        OR (maintenance AND maintenance_reason IS NOT NULL AND maintenance_reason ~ '[^[:space:]]')),
    CONSTRAINT channel_connection_controls_row_version_check CHECK (row_version > 0)
);
-- Backfill: every existing connection receives a row without a current revision.
INSERT INTO foundation.channel_connection_controls(connection_id)
    SELECT id FROM foundation.channel_connections ON CONFLICT DO NOTHING;

CREATE TABLE foundation.customer_channel_options (
    id         uuid PRIMARY KEY,
    provider   varchar(8) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT customer_channel_options_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT customer_channel_options_provider_key UNIQUE (provider),
    CONSTRAINT customer_channel_options_identity_key UNIQUE (id, provider)
);
-- All three providers. Deterministic RFC 4122/9562 UUIDs (version nibble 4, variant 8).
INSERT INTO foundation.customer_channel_options(id, provider) VALUES
    ('7f0a0601-0000-4000-8000-000000000001'::uuid, 'TG'),
    ('7f0a0602-0000-4000-8000-000000000002'::uuid, 'VK'),
    ('7f0a0603-0000-4000-8000-000000000003'::uuid, 'MAX')
ON CONFLICT (provider) DO NOTHING;

CREATE TABLE foundation.customer_channel_option_versions (
    id             uuid PRIMARY KEY,
    option_id      uuid NOT NULL,
    provider       varchar(8) NOT NULL,
    revision       bigint NOT NULL,
    lifecycle      varchar(16) NOT NULL DEFAULT 'DRAFT',
    offer_enabled  boolean NOT NULL,
    connection_id  uuid,
    purpose_bundle varchar(32) NOT NULL DEFAULT 'REQUEST_CONFIRMATION',
    display_label  varchar(80) NOT NULL,
    display_order  smallint NOT NULL,
    admin_reason   text NOT NULL,
    created_by     uuid NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    finalized_at   timestamptz,
    row_version    bigint NOT NULL DEFAULT 1,
    CONSTRAINT customer_channel_option_versions_option_fkey FOREIGN KEY (option_id, provider)
        REFERENCES foundation.customer_channel_options(id, provider) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_revision_check CHECK (revision > 0),
    CONSTRAINT customer_channel_option_versions_lifecycle_check CHECK (lifecycle IN ('DRAFT','FINALIZED')),
    CONSTRAINT customer_channel_option_versions_purpose_check CHECK (purpose_bundle = 'REQUEST_CONFIRMATION'),
    CONSTRAINT customer_channel_option_versions_label_check CHECK (btrim(display_label) <> ''),
    CONSTRAINT customer_channel_option_versions_order_check CHECK (display_order BETWEEN 0 AND 99),
    CONSTRAINT customer_channel_option_versions_reason_check CHECK (admin_reason ~ '[^[:space:]]'),
    CONSTRAINT customer_channel_option_versions_finalized_check CHECK (
        (lifecycle = 'FINALIZED') = (finalized_at IS NOT NULL)),
    -- An enabled final version must name its connection; a draft need not.
    CONSTRAINT customer_channel_option_versions_enabled_check CHECK (
        lifecycle = 'DRAFT' OR NOT offer_enabled OR connection_id IS NOT NULL),
    CONSTRAINT customer_channel_option_versions_row_version_check CHECK (row_version > 0),
    CONSTRAINT customer_channel_option_versions_number_key UNIQUE (option_id, revision),
    CONSTRAINT customer_channel_option_versions_identity_key UNIQUE (id, option_id, provider)
);
-- At most one active draft per provider (prevents undeletable orphan DRAFT rows).
CREATE UNIQUE INDEX customer_channel_option_versions_single_draft_key
    ON foundation.customer_channel_option_versions(option_id) WHERE lifecycle = 'DRAFT';

CREATE TABLE foundation.channel_offer_catalog_versions (
    id          uuid PRIMARY KEY,
    revision    bigint NOT NULL,
    previous_id uuid,
    reason      text NOT NULL,
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_offer_catalog_versions_previous_fkey FOREIGN KEY (previous_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_versions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_offer_catalog_versions_revision_key UNIQUE (revision),
    CONSTRAINT channel_offer_catalog_versions_previous_key UNIQUE (previous_id),
    CONSTRAINT channel_offer_catalog_versions_reason_check CHECK (reason ~ '[^[:space:]]'),
    -- Only the initial system version of the migration has no author.
    CONSTRAINT channel_offer_catalog_versions_author_check CHECK (
        created_by IS NOT NULL OR (revision = 1 AND previous_id IS NULL))
);

CREATE TABLE foundation.channel_offer_catalog_entries (
    catalog_id        uuid NOT NULL,
    option_version_id uuid NOT NULL,
    option_id         uuid NOT NULL,
    provider          varchar(8) NOT NULL,
    CONSTRAINT channel_offer_catalog_entries_pkey PRIMARY KEY (catalog_id, option_version_id),
    CONSTRAINT channel_offer_catalog_entries_provider_key UNIQUE (catalog_id, provider),
    CONSTRAINT channel_offer_catalog_entries_catalog_fkey FOREIGN KEY (catalog_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_entries_version_fkey FOREIGN KEY (option_version_id, option_id, provider)
        REFERENCES foundation.customer_channel_option_versions(id, option_id, provider)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE foundation.channel_offer_catalog_current (
    singleton   boolean PRIMARY KEY DEFAULT true,
    catalog_id  uuid NOT NULL,
    row_version bigint NOT NULL DEFAULT 1,
    updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_offer_catalog_current_singleton_check CHECK (singleton),
    CONSTRAINT channel_offer_catalog_current_catalog_fkey FOREIGN KEY (catalog_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_current_row_version_check CHECK (row_version > 0)
);

CREATE TABLE foundation.channel_policy_versions (
    id                   uuid PRIMARY KEY,
    revision             bigint NOT NULL,
    inactivity_months    smallint NOT NULL,
    proof_ttl_minutes    smallint NOT NULL,
    callback_daily_limit smallint NOT NULL,
    ctech_ttl_hours      smallint NOT NULL,
    clive_ttl_days       smallint NOT NULL,
    d_ttl_days           smallint NOT NULL,
    reason               text NOT NULL,
    created_by           uuid,
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_policy_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_policy_versions_revision_key UNIQUE (revision),
    CONSTRAINT channel_policy_versions_identity_key UNIQUE (id, revision),
    CONSTRAINT channel_policy_versions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_policy_versions_inactivity_check CHECK (inactivity_months BETWEEN 1 AND 60),
    CONSTRAINT channel_policy_versions_proof_check CHECK (proof_ttl_minutes BETWEEN 5 AND 60),
    CONSTRAINT channel_policy_versions_callback_check CHECK (callback_daily_limit BETWEEN 1 AND 20),
    CONSTRAINT channel_policy_versions_ctech_check CHECK (ctech_ttl_hours BETWEEN 1 AND 168),
    CONSTRAINT channel_policy_versions_clive_check CHECK (clive_ttl_days BETWEEN 1 AND 365),
    CONSTRAINT channel_policy_versions_d_check CHECK (d_ttl_days BETWEEN 1 AND 730),
    CONSTRAINT channel_policy_versions_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_policy_versions_author_check CHECK (created_by IS NOT NULL OR revision = 1)
);

CREATE TABLE foundation.channel_policy_current (
    singleton   boolean PRIMARY KEY DEFAULT true,
    version_id  uuid NOT NULL,
    row_version bigint NOT NULL DEFAULT 1,
    updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_policy_current_singleton_check CHECK (singleton),
    CONSTRAINT channel_policy_current_version_fkey FOREIGN KEY (version_id)
        REFERENCES foundation.channel_policy_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_policy_current_row_version_check CHECK (row_version > 0)
);

-- Idempotency journal of administrative commands: target_ref (path target) and
-- request_digest ({ targetRef, ifMatch, body }).
CREATE TABLE foundation.channel_admin_command_results (
    actor_staff_id  uuid NOT NULL,
    command         varchar(48) NOT NULL,
    idempotency_key uuid NOT NULL,
    target_ref      varchar(160) NOT NULL,
    request_digest  varchar(64) NOT NULL,
    outcome         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_admin_command_results_pkey PRIMARY KEY (actor_staff_id, command, idempotency_key),
    CONSTRAINT channel_admin_command_results_actor_fkey FOREIGN KEY (actor_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_admin_command_results_target_check CHECK (btrim(target_ref) <> ''),
    CONSTRAINT channel_admin_command_results_digest_check CHECK (request_digest ~ '^[0-9a-f]{64}$')
);

-- Admission verdict of a number proof in composition T (ProofAdmissionService §4.5).
-- Fixes policy_version_id/policy_revision on the first admission; a replay returns it.
CREATE TABLE foundation.channel_proof_admission_records (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    external_event_id varchar(160) NOT NULL,
    policy_version_id uuid NOT NULL,
    policy_revision   bigint NOT NULL,
    proof_issued_at   timestamptz NOT NULL,
    received_at       timestamptz NOT NULL,
    valid_until       timestamptz NOT NULL,
    fresh             boolean NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_proof_admission_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proof_admission_policy_fkey FOREIGN KEY (policy_version_id, policy_revision)
        REFERENCES foundation.channel_policy_versions(id, revision) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proof_admission_event_check CHECK (external_event_id ~ '[^[:space:]]'),
    CONSTRAINT channel_proof_admission_fresh_check CHECK (
        fresh = (proof_issued_at <= received_at AND received_at <= valid_until AND proof_issued_at < valid_until)),
    CONSTRAINT channel_proof_admission_event_key UNIQUE (connection_id, external_event_id)
);

-- Initial data: the empty catalog (items: [] as before 06a) and the default policy
-- (D90/D91/D95). Deterministic RFC 4122/9562 UUIDs; the block is idempotent.
INSERT INTO foundation.channel_offer_catalog_versions(id, revision, previous_id, reason, created_by)
    VALUES ('7f0a0610-0000-4000-8000-000000000001'::uuid, 1, NULL, 'system:p07-06-initial-empty', NULL)
    ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_offer_catalog_current(singleton, catalog_id)
    VALUES (true, '7f0a0610-0000-4000-8000-000000000001'::uuid) ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_policy_versions(id, revision, inactivity_months, proof_ttl_minutes,
        callback_daily_limit, ctech_ttl_hours, clive_ttl_days, d_ttl_days, reason, created_by)
    VALUES ('7f0a0620-0000-4000-8000-000000000001'::uuid, 1, 6, 15, 3, 24, 90, 365,
            'system:p07-06-defaults-D90-D91-D95', NULL)
    ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_policy_current(singleton, version_id)
    VALUES (true, '7f0a0620-0000-4000-8000-000000000001'::uuid) ON CONFLICT DO NOTHING;

-- No runtime access until 042 grants the exact column surface.
REVOKE ALL ON foundation.channel_connection_revisions, foundation.channel_connection_controls,
    foundation.customer_channel_options, foundation.customer_channel_option_versions,
    foundation.channel_offer_catalog_versions, foundation.channel_offer_catalog_entries,
    foundation.channel_offer_catalog_current, foundation.channel_policy_versions,
    foundation.channel_policy_current, foundation.channel_admin_command_results,
    foundation.channel_proof_admission_records FROM PUBLIC, fixlevelup_runtime;

COMMIT;
