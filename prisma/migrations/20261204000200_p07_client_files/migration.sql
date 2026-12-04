-- P07-04c · Client files, pre-submit intake drafts, dual-branch (F/C) read grants,
-- and client detachments (docs/P07-04C-CONTRACT.md §4–§11).
-- Zero DDL changes to foundation.request_files or existing file_* F-branch tables.

BEGIN;

SET LOCAL search_path = pg_catalog;

CREATE TABLE foundation.client_intake_draft (
    id                      uuid PRIMARY KEY,
    identity_id             uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    endpoint_id             uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id              uuid NOT NULL,
    consent_id              uuid NOT NULL REFERENCES foundation.consent_records(id) ON DELETE RESTRICT,
    proof_id                uuid NOT NULL REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT,
    idempotency_key_digest  bytea NOT NULL CHECK (pg_catalog.octet_length(idempotency_key_digest) = 32),
    fingerprint_key_id      varchar(64) NOT NULL,
    fingerprint             bytea NOT NULL CHECK (pg_catalog.octet_length(fingerprint) = 32),
    selected_intent_ids     uuid[],
    created_binding         boolean NOT NULL DEFAULT false,
    state                   varchar(16) NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','CONSUMED','EXPIRED','CANCELLED','REVOKED')),
    close_reason            varchar(32),
    consumed_by_request_id  uuid UNIQUE REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at              timestamptz NOT NULL,
    consumed_at             timestamptz,
    closed_at               timestamptz,
    CONSTRAINT client_intake_draft_binding_fkey
        FOREIGN KEY (binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT client_intake_draft_idempotency_key UNIQUE (endpoint_id, idempotency_key_digest),
    CONSTRAINT client_intake_draft_state_shape_check CHECK (
        (state = 'OPEN' AND consumed_by_request_id IS NULL AND consumed_at IS NULL AND closed_at IS NULL AND close_reason IS NULL)
        OR (state = 'CONSUMED' AND consumed_by_request_id IS NOT NULL AND consumed_at IS NOT NULL AND closed_at IS NULL AND close_reason IS NULL)
        OR (state IN ('EXPIRED','CANCELLED','REVOKED') AND consumed_by_request_id IS NULL AND consumed_at IS NULL AND closed_at IS NOT NULL AND close_reason IS NOT NULL)
    ),
    CONSTRAINT client_intake_draft_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX client_intake_draft_open_expiry_idx
    ON foundation.client_intake_draft(expires_at)
    WHERE state = 'OPEN';

CREATE INDEX client_intake_draft_binding_idx
    ON foundation.client_intake_draft(binding_id, state);

CREATE TABLE foundation.client_file_intents (
    id                      uuid PRIMARY KEY,
    draft_id                uuid REFERENCES foundation.client_intake_draft(id) ON DELETE RESTRICT,
    request_id              uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    owner_identity_id       uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    owner_endpoint_id       uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    owner_binding_id        uuid NOT NULL,
    owner_consent_id        uuid NOT NULL REFERENCES foundation.consent_records(id) ON DELETE RESTRICT,
    idempotency_key_digest  bytea NOT NULL CHECK (pg_catalog.octet_length(idempotency_key_digest) = 32),
    fingerprint_key_id      varchar(64) NOT NULL,
    fingerprint             bytea NOT NULL CHECK (pg_catalog.octet_length(fingerprint) = 32),
    declared_mime           varchar(64) NOT NULL CHECK (declared_mime IN ('application/pdf','image/jpeg','image/png','image/webp')),
    declared_bytes          bigint NOT NULL CHECK (declared_bytes > 0 AND declared_bytes <= 10485760),
    state                   varchar(16) NOT NULL DEFAULT 'REGISTERED' CHECK (state IN ('REGISTERED','QUARANTINED','SANITIZING','READY','REJECTED','EXPIRED','CANCELLED')),
    reject_reason           varchar(64),
    created_at              timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at              timestamptz NOT NULL,
    closed_at               timestamptz,
    CONSTRAINT client_file_intents_context_xor CHECK ((draft_id IS NOT NULL) <> (request_id IS NOT NULL)),
    CONSTRAINT client_file_intents_binding_fkey
        FOREIGN KEY (owner_binding_id, owner_endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT client_file_intents_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT client_file_intents_closed_check CHECK ((state IN ('REJECTED','EXPIRED','CANCELLED')) = (closed_at IS NOT NULL)),
    CONSTRAINT client_file_intents_reject_reason_check CHECK ((state = 'REJECTED') = (reject_reason IS NOT NULL))
);

CREATE UNIQUE INDEX client_file_intents_draft_key
    ON foundation.client_file_intents(draft_id, idempotency_key_digest)
    WHERE draft_id IS NOT NULL;

CREATE UNIQUE INDEX client_file_intents_request_key
    ON foundation.client_file_intents(request_id, owner_endpoint_id, idempotency_key_digest)
    WHERE request_id IS NOT NULL;

CREATE INDEX client_file_intents_owner_idx
    ON foundation.client_file_intents(owner_identity_id, state);

CREATE TABLE foundation.client_file_attempts (
    id                uuid PRIMARY KEY,
    intent_id         uuid NOT NULL REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    attempt_no        integer NOT NULL CHECK (attempt_no >= 1),
    owner_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    owner_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    storage_bucket    varchar(128) NOT NULL,
    object_key        varchar(512) NOT NULL,
    byte_size         bigint NOT NULL CHECK (byte_size > 0),
    sha256            bytea NOT NULL CHECK (pg_catalog.octet_length(sha256) = 32),
    key_id            varchar(64) NOT NULL,
    nonce             bytea NOT NULL,
    aad_context       varchar(256) NOT NULL,
    state             varchar(16) NOT NULL CHECK (state IN ('UPLOADED','VERIFIED','FAILED','DELETED')),
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    verified_at       timestamptz,
    deleted_at        timestamptz,
    CONSTRAINT client_file_attempts_intent_no_key UNIQUE (intent_id, attempt_no),
    CONSTRAINT client_file_attempts_deleted_check
        CHECK ((state = 'DELETED') = (deleted_at IS NOT NULL))
);

CREATE TABLE foundation.client_file_quarantine_objects (
    id             uuid PRIMARY KEY,
    intent_id      uuid NOT NULL REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    attempt_id     uuid NOT NULL UNIQUE REFERENCES foundation.client_file_attempts(id) ON DELETE RESTRICT,
    storage_bucket varchar(128) NOT NULL,
    object_key     varchar(512) NOT NULL,
    byte_size      bigint NOT NULL CHECK (byte_size > 0),
    sha256         bytea NOT NULL CHECK (pg_catalog.octet_length(sha256) = 32),
    state          varchar(16) NOT NULL CHECK (state IN ('STORED','RELEASED','DELETED')),
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    deleted_at     timestamptz,
    CONSTRAINT client_file_quarantine_deleted_check
        CHECK ((state = 'DELETED') = (deleted_at IS NOT NULL))
);

CREATE TABLE foundation.client_file_sanitized (
    id             uuid PRIMARY KEY,
    intent_id      uuid NOT NULL UNIQUE REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    quarantine_id  uuid NOT NULL UNIQUE REFERENCES foundation.client_file_quarantine_objects(id) ON DELETE RESTRICT,
    attempt_id     uuid NOT NULL UNIQUE REFERENCES foundation.client_file_attempts(id) ON DELETE RESTRICT,
    storage_bucket varchar(128) NOT NULL,
    object_key     varchar(512) NOT NULL,
    verified_mime  varchar(64) NOT NULL CHECK (verified_mime IN ('image/jpeg','image/png','image/webp')),
    byte_size      bigint NOT NULL CHECK (byte_size > 0),
    sha256         bytea NOT NULL CHECK (pg_catalog.octet_length(sha256) = 32),
    width          integer NOT NULL CHECK (width > 0),
    height         integer NOT NULL CHECK (height > 0),
    key_id         varchar(64) NOT NULL,
    nonce          bytea NOT NULL,
    aad_context    varchar(256) NOT NULL,
    state          varchar(16) NOT NULL CHECK (state IN ('READY','DELETED')),
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    deleted_at     timestamptz,
    CONSTRAINT client_file_sanitized_deleted_check
        CHECK ((state = 'DELETED') = (deleted_at IS NOT NULL))
);

CREATE TABLE foundation.client_file_publications (
    file_id           uuid PRIMARY KEY,
    intent_id         uuid NOT NULL UNIQUE REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    sanitized_id      uuid NOT NULL UNIQUE REFERENCES foundation.client_file_sanitized(id) ON DELETE RESTRICT,
    owner_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    owner_consent_id  uuid NOT NULL REFERENCES foundation.consent_records(id) ON DELETE RESTRICT,
    mime              varchar(64) NOT NULL CHECK (mime IN ('image/jpeg','image/png','image/webp')),
    byte_size         bigint NOT NULL CHECK (byte_size > 0),
    sha256            bytea NOT NULL CHECK (pg_catalog.octet_length(sha256) = 32),
    published_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT client_file_publications_file_intent_key UNIQUE (file_id, intent_id)
);

CREATE TABLE foundation.request_client_files (
    request_id              uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    file_id                 uuid NOT NULL UNIQUE,
    intent_id               uuid NOT NULL UNIQUE,
    attached_by_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    attached_by_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    state                   varchar(16) NOT NULL CHECK (state IN ('LIVE','DETACHED','ERASED')),
    attached_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    detached_at             timestamptz,
    erased_at               timestamptz,
    PRIMARY KEY (request_id, file_id),
    CONSTRAINT request_client_files_pub_fkey
        FOREIGN KEY (file_id, intent_id) REFERENCES foundation.client_file_publications(file_id, intent_id) ON DELETE RESTRICT,
    CONSTRAINT request_client_files_state_shape CHECK (
        (state = 'LIVE' AND detached_at IS NULL AND erased_at IS NULL)
        OR (state = 'DETACHED' AND detached_at IS NOT NULL AND erased_at IS NULL)
        OR (state = 'ERASED' AND detached_at IS NOT NULL AND erased_at IS NOT NULL)
    )
);

CREATE TABLE foundation.request_file_client_detachments (
    request_id              uuid NOT NULL,
    file_id                 uuid NOT NULL,
    detach_source           varchar(24) NOT NULL CHECK (detach_source IN ('CLIENT_COMMAND','FENCE_RESTORED')),
    detached_by_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    detached_by_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    receipt_id              uuid,
    detached_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (request_id, file_id),
    CONSTRAINT request_file_client_detachments_rf_fkey
        FOREIGN KEY (request_id, file_id) REFERENCES foundation.request_files(request_id, file_id) ON DELETE RESTRICT,
    CONSTRAINT request_file_client_detachments_source_check CHECK (
        (detach_source = 'CLIENT_COMMAND' AND detached_by_identity_id IS NOT NULL AND detached_by_endpoint_id IS NOT NULL AND receipt_id IS NOT NULL)
        OR (detach_source = 'FENCE_RESTORED' AND detached_by_identity_id IS NULL AND detached_by_endpoint_id IS NULL AND receipt_id IS NULL)
    )
);

CREATE TABLE foundation.client_file_privacy_controls (
    intent_id         uuid PRIMARY KEY REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    owner_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    access_epoch      bigint NOT NULL DEFAULT 1 CHECK (access_epoch >= 1),
    delete_state      varchar(24) NOT NULL DEFAULT 'OPEN'
                      CHECK (delete_state IN ('OPEN','PENDING_LEDGER','LEDGERED','VERIFY_PENDING','CONFIRMED_ABSENT')),
    delete_event_id   uuid,
    ledger_seq        bigint,
    ledger_hash       varchar(128),
    updated_at        timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE foundation.client_file_delete_items (
    event_id       uuid NOT NULL,
    intent_id      uuid NOT NULL REFERENCES foundation.client_file_intents(id) ON DELETE RESTRICT,
    attempt_kind   varchar(16) NOT NULL CHECK (attempt_kind IN ('RAW','SANITIZED')),
    attempt_id     uuid NOT NULL,
    storage_bucket varchar(128) NOT NULL,
    object_key     varchar(512) NOT NULL,
    write_proof    varchar(24) NOT NULL CHECK (write_proof IN ('NEVER_DISPATCHED','VERIFIED_SETTLED','UNKNOWN')),
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (event_id, intent_id, attempt_kind, attempt_id)
);

CREATE TABLE foundation.client_file_access_grants (
    claim_id            uuid PRIMARY KEY,
    request_id          uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    source_kind         varchar(1) NOT NULL CHECK (source_kind IN ('F','C')),
    file_id             uuid NOT NULL,
    publication_id      uuid NOT NULL,
    reader_identity_id  uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    reader_endpoint_id  uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    access_basis_kind   varchar(16) NOT NULL CHECK (access_basis_kind IN ('OWN','GROUP','D25_LOCAL','D25_CROSS')),
    membership_id       uuid REFERENCES foundation.history_group_memberships(id) ON DELETE RESTRICT,
    membership_version  integer,
    binding_id          uuid NOT NULL REFERENCES foundation.endpoint_bindings(id) ON DELETE RESTRICT,
    binding_version     integer NOT NULL,
    reader_cross_basis  varchar(96),
    owner_cross_basis   varchar(96),
    settings_version    integer,
    access_epoch        bigint NOT NULL,
    runtime_epoch       bigint NOT NULL,
    origin_consent_id   uuid NOT NULL REFERENCES foundation.consent_records(id) ON DELETE RESTRICT,
    file_consent_id     uuid NOT NULL REFERENCES foundation.consent_records(id) ON DELETE RESTRICT,
    purpose             varchar(16) NOT NULL DEFAULT 'FILE_READ' CHECK (purpose = 'FILE_READ'),
    issue_generation    bigint NOT NULL,
    claim_secret_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(claim_secret_sha256) = 32),
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at          timestamptz NOT NULL,
    fenced_at           timestamptz,
    settled_at          timestamptz,
    settle_reason       varchar(24) CHECK (settle_reason IS NULL OR settle_reason IN ('CLOSED','FENCED_ACK','EPOCH_DRAINED')),
    CONSTRAINT client_file_access_grants_membership_check CHECK (
        (access_basis_kind = 'GROUP') = (membership_id IS NOT NULL AND membership_version IS NOT NULL)
    ),
    CONSTRAINT client_file_access_grants_settle_check CHECK (
        (settled_at IS NULL) = (settle_reason IS NULL)
    ),
    CONSTRAINT client_file_access_grants_expiry_check CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX client_file_access_grants_active_reader_pub_key
    ON foundation.client_file_access_grants(publication_id, reader_identity_id)
    WHERE settled_at IS NULL;

CREATE INDEX client_file_access_grants_active_pub_idx
    ON foundation.client_file_access_grants(publication_id)
    WHERE settled_at IS NULL;

CREATE INDEX client_file_access_grants_active_reader_idx
    ON foundation.client_file_access_grants(reader_identity_id)
    WHERE settled_at IS NULL;

CREATE TABLE foundation.client_file_command_results (
    receipt_id          uuid NOT NULL UNIQUE,
    operation           varchar(32) NOT NULL CHECK (operation IN ('DETACH_FILE')),
    actor_scope         varchar(96) NOT NULL,
    key_digest          bytea NOT NULL CHECK (pg_catalog.octet_length(key_digest) = 32),
    fingerprint_key_id  varchar(64) NOT NULL,
    fingerprint         bytea NOT NULL CHECK (pg_catalog.octet_length(fingerprint) = 32),
    request_id          uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    file_id             uuid NOT NULL,
    source_kind         varchar(1) NOT NULL CHECK (source_kind IN ('F','C')),
    audit_id            uuid NOT NULL REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    recorded_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (operation, actor_scope, key_digest)
);

ALTER TABLE foundation.request_file_client_detachments
    ADD CONSTRAINT request_file_client_detachments_receipt_fkey
    FOREIGN KEY (receipt_id) REFERENCES foundation.client_file_command_results(receipt_id) ON DELETE RESTRICT;

-- Replace channel_proofs_consumption_guard so INTAKE_DRAFT reservation cleanly
-- transitions to REQUEST_INTAKE for the exact same draft & request.
CREATE OR REPLACE FUNCTION foundation.channel_proofs_consumption_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE inserted integer;
BEGIN
    IF NEW.state = 'CONSUMED' AND OLD.state = 'FRESH' THEN
        IF EXISTS (
            SELECT 1
              FROM foundation.channel_proof_consumptions c
              JOIN foundation.client_intake_draft d ON d.id = c.consumer_id
             WHERE c.proof_id = NEW.id
               AND c.consumer_kind = 'INTAKE_DRAFT'
               AND d.proof_id = NEW.id
               AND d.endpoint_id = NEW.endpoint_id
               AND d.state = 'CONSUMED'
               AND d.consumed_by_request_id = NEW.consumed_by_request_id
        ) THEN
            RETURN NEW;
        END IF;

        INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
        VALUES (NEW.id, 'REQUEST_INTAKE', NEW.consumed_by_request_id)
        ON CONFLICT (proof_id) DO NOTHING;
        GET DIAGNOSTICS inserted = ROW_COUNT;
        IF inserted = 0 THEN
            RAISE EXCEPTION 'proof already consumed by another operation' USING ERRCODE='23505';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.client_intake_draft_consume_final_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state = 'OPEN' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proof_consumptions c
             WHERE c.proof_id = NEW.proof_id
               AND c.consumer_kind = 'INTAKE_DRAFT'
               AND c.consumer_id = NEW.id
        ) THEN
            RAISE EXCEPTION 'Open draft requires INTAKE_DRAFT proof reservation' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.state = 'CONSUMED' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proofs p
             WHERE p.id = NEW.proof_id
               AND p.state = 'CONSUMED'
               AND p.consumed_by_request_id = NEW.consumed_by_request_id
        ) OR NOT EXISTS (
            SELECT 1 FROM foundation.request_channel_origins o
             WHERE o.request_id = NEW.consumed_by_request_id
               AND o.proof_id = NEW.proof_id
               AND o.endpoint_id = NEW.endpoint_id
               AND o.identity_id = NEW.identity_id
               AND o.binding_id = NEW.binding_id
               AND o.consent_id = NEW.consent_id
        ) THEN
            RAISE EXCEPTION 'Consumed draft requires matching CONSUMED proof and origin' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER client_intake_draft_consume_final_guard
    AFTER INSERT OR UPDATE ON foundation.client_intake_draft
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.client_intake_draft_consume_final_guard();

-- Guard binding identity & channel consent provenance on draft/intent creation.
CREATE FUNCTION foundation.client_intake_draft_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state <> 'OPEN'
       OR NEW.consumed_by_request_id IS NOT NULL
       OR NEW.consumed_at IS NOT NULL
       OR NEW.closed_at IS NOT NULL
       OR NEW.close_reason IS NOT NULL THEN
        RAISE EXCEPTION 'New client_intake_draft must be OPEN without close/consume columns' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM foundation.endpoint_bindings eb
          JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
          JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
         WHERE eb.id = NEW.binding_id
           AND eb.endpoint_id = NEW.endpoint_id
           AND eb.identity_id = NEW.identity_id
           AND eb.state = 'ACTIVE'
           AND ce.state = 'ACTIVE'
           AND cc.state = 'ACTIVE'
    ) THEN
        RAISE EXCEPTION 'Draft requires active endpoint_binding, channel_endpoint, and channel_connection for identity' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM foundation.consent_records cr
          JOIN foundation.legal_documents d ON d.id = cr.document_id
         WHERE cr.id = NEW.consent_id
           AND cr.source = 'CHANNEL'
           AND cr.purpose = 'REQUEST_PROCESSING'
           AND cr.action = 'GIVEN'
           AND cr.channel_endpoint_id = NEW.endpoint_id
           AND d.current_version_id = cr.document_version_id
           AND NOT EXISTS (SELECT 1 FROM foundation.consent_records rev WHERE rev.supersedes_id = cr.id)
    ) THEN
        RAISE EXCEPTION 'Draft requires current GIVEN CHANNEL REQUEST_PROCESSING consent for endpoint' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM foundation.channel_proofs cp
         WHERE cp.id = NEW.proof_id
           AND cp.endpoint_id = NEW.endpoint_id
           AND cp.state = 'FRESH'
    ) THEN
        RAISE EXCEPTION 'Draft requires a FRESH channel_proof for endpoint' USING ERRCODE='23514';
    END IF;

    INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
    VALUES (NEW.proof_id, 'INTAKE_DRAFT', NEW.id)
    ON CONFLICT (proof_id) DO NOTHING;

    IF NOT EXISTS (
        SELECT 1
          FROM foundation.channel_proof_consumptions c
         WHERE c.proof_id = NEW.proof_id
           AND c.consumer_kind = 'INTAKE_DRAFT'
           AND c.consumer_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'proof already consumed by another operation' USING ERRCODE='23505';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_intake_draft_insert_guard
    BEFORE INSERT ON foundation.client_intake_draft
    FOR EACH ROW EXECUTE FUNCTION foundation.client_intake_draft_insert_guard();

CREATE FUNCTION foundation.client_intake_draft_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.id <> OLD.id OR NEW.identity_id <> OLD.identity_id OR NEW.endpoint_id <> OLD.endpoint_id
       OR NEW.binding_id <> OLD.binding_id OR NEW.consent_id <> OLD.consent_id
       OR NEW.proof_id <> OLD.proof_id OR NEW.idempotency_key_digest <> OLD.idempotency_key_digest
       OR NEW.fingerprint_key_id <> OLD.fingerprint_key_id OR NEW.fingerprint <> OLD.fingerprint
       OR NEW.created_binding <> OLD.created_binding OR NEW.created_at <> OLD.created_at
       OR NEW.expires_at <> OLD.expires_at THEN
        RAISE EXCEPTION 'Immutable columns on client_intake_draft cannot be modified' USING ERRCODE='23514';
    END IF;
    IF OLD.state <> 'OPEN' OR NEW.state = 'OPEN' THEN
        RAISE EXCEPTION 'client_intake_draft transitions only forward from OPEN' USING ERRCODE='23514';
    END IF;
    IF NEW.state IN ('EXPIRED','CANCELLED','REVOKED')
       AND NEW.selected_intent_ids IS DISTINCT FROM OLD.selected_intent_ids THEN
        RAISE EXCEPTION 'selected_intent_ids cannot change when closing draft as %', NEW.state USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_intake_draft_update_guard
    BEFORE UPDATE ON foundation.client_intake_draft
    FOR EACH ROW EXECUTE FUNCTION foundation.client_intake_draft_update_guard();

CREATE FUNCTION foundation.client_file_intents_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'REGISTERED' OR NEW.closed_at IS NOT NULL OR NEW.reject_reason IS NOT NULL THEN
            RAISE EXCEPTION 'New client_file_intents row must be REGISTERED without closed_at or reject_reason' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1
              FROM foundation.endpoint_bindings eb
              JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
              JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
             WHERE eb.id = NEW.owner_binding_id
               AND eb.endpoint_id = NEW.owner_endpoint_id
               AND eb.identity_id = NEW.owner_identity_id
               AND eb.state = 'ACTIVE'
               AND ce.state = 'ACTIVE'
               AND cc.state = 'ACTIVE'
        ) THEN
            RAISE EXCEPTION 'Client file intent requires active binding, channel_endpoint, and channel_connection' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1
              FROM foundation.consent_records cr
              JOIN foundation.legal_documents d ON d.id = cr.document_id
             WHERE cr.id = NEW.owner_consent_id
               AND cr.source = 'CHANNEL'
               AND cr.purpose = 'REQUEST_PROCESSING'
               AND cr.action = 'GIVEN'
               AND cr.channel_endpoint_id = NEW.owner_endpoint_id
               AND d.current_version_id = cr.document_version_id
               AND NOT EXISTS (SELECT 1 FROM foundation.consent_records rev WHERE rev.supersedes_id = cr.id)
        ) THEN
            RAISE EXCEPTION 'Client file intent requires current GIVEN CHANNEL REQUEST_PROCESSING consent' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.id <> OLD.id OR NEW.draft_id IS DISTINCT FROM OLD.draft_id
       OR NEW.request_id IS DISTINCT FROM OLD.request_id
       OR NEW.owner_identity_id <> OLD.owner_identity_id
       OR NEW.owner_endpoint_id <> OLD.owner_endpoint_id
       OR NEW.owner_binding_id <> OLD.owner_binding_id
       OR NEW.owner_consent_id <> OLD.owner_consent_id
       OR NEW.idempotency_key_digest <> OLD.idempotency_key_digest
       OR NEW.fingerprint_key_id <> OLD.fingerprint_key_id
       OR NEW.fingerprint <> OLD.fingerprint
       OR NEW.declared_mime <> OLD.declared_mime
       OR NEW.declared_bytes <> OLD.declared_bytes
       OR NEW.created_at <> OLD.created_at
       OR NEW.expires_at <> OLD.expires_at THEN
        RAISE EXCEPTION 'Immutable columns on client_file_intents cannot be modified' USING ERRCODE='23514';
    END IF;

    IF OLD.state IN ('READY','REJECTED','EXPIRED','CANCELLED') THEN
        RAISE EXCEPTION 'Terminal client_file_intents state cannot transition' USING ERRCODE='23514';
    END IF;
    IF NOT (
        (OLD.state = 'REGISTERED' AND NEW.state IN ('QUARANTINED','REJECTED','EXPIRED','CANCELLED'))
        OR (OLD.state = 'QUARANTINED' AND NEW.state IN ('SANITIZING','REJECTED','EXPIRED','CANCELLED'))
        OR (OLD.state = 'SANITIZING' AND NEW.state IN ('READY','REJECTED','EXPIRED','CANCELLED'))
    ) THEN
        RAISE EXCEPTION 'Invalid client_file_intents transition % -> %', OLD.state, NEW.state USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_intents_guard
    BEFORE INSERT OR UPDATE ON foundation.client_file_intents
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_intents_guard();

CREATE FUNCTION foundation.client_file_attempts_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state NOT IN ('UPLOADED','VERIFIED')
           OR NEW.deleted_at IS NOT NULL
           OR (NEW.state = 'UPLOADED' AND NEW.verified_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Invalid initial client_file_attempts state' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.id <> OLD.id OR NEW.intent_id <> OLD.intent_id OR NEW.attempt_no <> OLD.attempt_no
       OR NEW.owner_identity_id <> OLD.owner_identity_id OR NEW.owner_endpoint_id <> OLD.owner_endpoint_id
       OR NEW.storage_bucket <> OLD.storage_bucket OR NEW.object_key <> OLD.object_key
       OR NEW.byte_size <> OLD.byte_size OR NEW.sha256 <> OLD.sha256
       OR NEW.key_id <> OLD.key_id OR NEW.nonce <> OLD.nonce OR NEW.aad_context <> OLD.aad_context
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'Immutable columns on client_file_attempts cannot be modified' USING ERRCODE='23514';
    END IF;
    IF NOT (
        (OLD.state = 'UPLOADED' AND NEW.state IN ('VERIFIED','FAILED','DELETED'))
        OR (OLD.state IN ('VERIFIED','FAILED') AND NEW.state = 'DELETED')
    ) THEN
        RAISE EXCEPTION 'Invalid client_file_attempts transition' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_attempts_update_guard
    BEFORE INSERT OR UPDATE ON foundation.client_file_attempts
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_attempts_update_guard();

CREATE FUNCTION foundation.client_file_quarantine_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'STORED' OR NEW.deleted_at IS NOT NULL THEN
            RAISE EXCEPTION 'New client_file_quarantine_objects row must be STORED without deleted_at' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM foundation.client_file_attempts a
             WHERE a.id = NEW.attempt_id
               AND a.intent_id = NEW.intent_id
               AND a.state = 'VERIFIED'
        ) THEN
            RAISE EXCEPTION 'Quarantine object requires a VERIFIED attempt for the same intent' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.id <> OLD.id OR NEW.intent_id <> OLD.intent_id OR NEW.attempt_id <> OLD.attempt_id
       OR NEW.storage_bucket <> OLD.storage_bucket OR NEW.object_key <> OLD.object_key
       OR NEW.byte_size <> OLD.byte_size OR NEW.sha256 <> OLD.sha256 OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'Immutable columns on client_file_quarantine_objects cannot be modified' USING ERRCODE='23514';
    END IF;
    IF NOT (
        (OLD.state = 'STORED' AND NEW.state IN ('RELEASED','DELETED'))
        OR (OLD.state = 'RELEASED' AND NEW.state = 'DELETED')
    ) THEN
        RAISE EXCEPTION 'Invalid client_file_quarantine_objects transition' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_quarantine_update_guard
    BEFORE INSERT OR UPDATE ON foundation.client_file_quarantine_objects
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_quarantine_update_guard();

CREATE FUNCTION foundation.client_file_sanitized_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'READY' OR NEW.deleted_at IS NOT NULL THEN
            RAISE EXCEPTION 'New client_file_sanitized row must be READY without deleted_at' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM foundation.client_file_quarantine_objects q
             WHERE q.id = NEW.quarantine_id
               AND q.intent_id = NEW.intent_id
               AND q.attempt_id = NEW.attempt_id
               AND q.state = 'STORED'
        ) THEN
            RAISE EXCEPTION 'Sanitized object requires a STORED quarantine row for the same intent and attempt' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.id <> OLD.id OR NEW.intent_id <> OLD.intent_id OR NEW.quarantine_id <> OLD.quarantine_id
       OR NEW.attempt_id <> OLD.attempt_id OR NEW.storage_bucket <> OLD.storage_bucket
       OR NEW.object_key <> OLD.object_key OR NEW.verified_mime <> OLD.verified_mime
       OR NEW.byte_size <> OLD.byte_size OR NEW.sha256 <> OLD.sha256
       OR NEW.width <> OLD.width OR NEW.height <> OLD.height
       OR NEW.key_id <> OLD.key_id OR NEW.nonce <> OLD.nonce OR NEW.aad_context <> OLD.aad_context
       OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'Immutable columns on client_file_sanitized cannot be modified' USING ERRCODE='23514';
    END IF;
    IF NOT (OLD.state = 'READY' AND NEW.state = 'DELETED') THEN
        RAISE EXCEPTION 'Invalid client_file_sanitized transition' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_sanitized_update_guard
    BEFORE INSERT OR UPDATE ON foundation.client_file_sanitized
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_sanitized_update_guard();

CREATE FUNCTION foundation.client_file_publications_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM foundation.client_file_intents i
          JOIN foundation.client_file_sanitized s ON s.intent_id = i.id
         WHERE i.id = NEW.intent_id
           AND s.id = NEW.sanitized_id
           AND i.state = 'READY'
           AND s.state = 'READY'
           AND i.owner_identity_id = NEW.owner_identity_id
           AND i.owner_consent_id = NEW.owner_consent_id
           AND s.verified_mime = NEW.mime
           AND s.byte_size = NEW.byte_size
           AND s.sha256 = NEW.sha256
    ) THEN
        RAISE EXCEPTION 'client_file_publications requires READY intent and READY sanitized object with matching owner, consent, mime, byte_size, and sha256'
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_publications_insert_guard
    BEFORE INSERT ON foundation.client_file_publications
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_publications_insert_guard();

CREATE FUNCTION foundation.request_client_files_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
    req_status text;
    intent_row record;
BEGIN
    IF NEW.state <> 'LIVE' OR NEW.detached_at IS NOT NULL OR NEW.erased_at IS NOT NULL THEN
        RAISE EXCEPTION 'New request_client_files row must be LIVE without detach/erase timestamps'
            USING ERRCODE='23514';
    END IF;

    SELECT r.status INTO req_status
      FROM foundation.requests r
     WHERE r.id = NEW.request_id;
    IF NOT FOUND OR req_status IN ('CANCELLED','CLOSED') THEN
        RAISE EXCEPTION 'Target request must exist and not be CANCELLED or CLOSED'
            USING ERRCODE='23514';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM foundation.client_file_privacy_controls pc
         WHERE pc.intent_id = NEW.intent_id
           AND pc.delete_state = 'OPEN'
    ) THEN
        RAISE EXCEPTION 'Client file privacy controls must be OPEN to attach'
            USING ERRCODE='23514';
    END IF;

    SELECT i.state, i.owner_identity_id, i.owner_endpoint_id, i.request_id, i.draft_id
      INTO intent_row
      FROM foundation.client_file_intents i
     WHERE i.id = NEW.intent_id;
    IF NOT FOUND
       OR intent_row.state <> 'READY'
       OR intent_row.owner_identity_id <> NEW.attached_by_identity_id
       OR intent_row.owner_endpoint_id <> NEW.attached_by_endpoint_id THEN
        RAISE EXCEPTION 'Client file intent must be READY and owned by the attaching identity/endpoint'
            USING ERRCODE='23514';
    END IF;

    IF intent_row.request_id IS NOT NULL THEN
        IF intent_row.request_id <> NEW.request_id OR intent_row.draft_id IS NOT NULL THEN
            RAISE EXCEPTION 'Direct intent request_id mismatch or unexpected draft_id'
                USING ERRCODE='23514';
        END IF;
    ELSIF intent_row.draft_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.client_intake_draft d
             WHERE d.id = intent_row.draft_id
               AND d.state = 'CONSUMED'
               AND d.consumed_by_request_id = NEW.request_id
               AND NEW.intent_id = ANY(coalesce(d.selected_intent_ids, ARRAY[]::uuid[]))
        ) THEN
            RAISE EXCEPTION 'Draft intent must belong to a CONSUMED draft for this request'
                USING ERRCODE='23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'Client file intent must bind to a request or consumed draft'
            USING ERRCODE='23514';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER request_client_files_insert_guard
    BEFORE INSERT ON foundation.request_client_files
    FOR EACH ROW EXECUTE FUNCTION foundation.request_client_files_insert_guard();

CREATE FUNCTION foundation.request_file_client_detachments_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.detach_source = 'FENCE_RESTORED' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.restore_fence_applied rf
             WHERE rf.scope_kind = 'CLIENT_FILE'
               AND rf.scope_id = NEW.file_id
               AND rf.aux_request_id = NEW.request_id
               AND rf.fence_kind = 'FILE_DETACHED'
        ) THEN
            RAISE EXCEPTION 'FENCE_RESTORED detachment requires matching CLIENT_FILE/FILE_DETACHED restore fence'
                USING ERRCODE='23514';
        END IF;
    ELSIF NEW.detach_source = 'CLIENT_COMMAND' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.client_file_command_results cr
             WHERE cr.receipt_id = NEW.receipt_id
               AND cr.operation = 'DETACH_FILE'
               AND cr.source_kind = 'F'
               AND cr.request_id = NEW.request_id
               AND cr.file_id = NEW.file_id
        ) THEN
            RAISE EXCEPTION 'CLIENT_COMMAND detachment requires matching DETACH_FILE source_kind F receipt'
                USING ERRCODE='23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'Unsupported detach_source: %', NEW.detach_source USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER request_file_client_detachments_insert_guard
    BEFORE INSERT ON foundation.request_file_client_detachments
    FOR EACH ROW EXECUTE FUNCTION foundation.request_file_client_detachments_insert_guard();

CREATE FUNCTION foundation.request_client_files_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.request_id <> OLD.request_id OR NEW.file_id <> OLD.file_id OR NEW.intent_id <> OLD.intent_id
       OR NEW.attached_by_identity_id <> OLD.attached_by_identity_id
       OR NEW.attached_by_endpoint_id <> OLD.attached_by_endpoint_id
       OR NEW.attached_at <> OLD.attached_at THEN
        RAISE EXCEPTION 'Immutable columns on request_client_files cannot be modified' USING ERRCODE='23514';
    END IF;
    IF NOT (
        (OLD.state = 'LIVE' AND NEW.state = 'DETACHED')
        OR (OLD.state = 'DETACHED' AND NEW.state = 'ERASED')
    ) THEN
        RAISE EXCEPTION 'Invalid request_client_files transition % -> %', OLD.state, NEW.state USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER request_client_files_update_guard
    BEFORE UPDATE ON foundation.request_client_files
    FOR EACH ROW EXECUTE FUNCTION foundation.request_client_files_update_guard();

CREATE FUNCTION foundation.client_file_privacy_controls_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.intent_id <> OLD.intent_id OR NEW.owner_identity_id <> OLD.owner_identity_id THEN
        RAISE EXCEPTION 'Immutable owner/intent on client_file_privacy_controls' USING ERRCODE='23514';
    END IF;
    IF NEW.access_epoch < OLD.access_epoch THEN
        RAISE EXCEPTION 'access_epoch on client_file_privacy_controls cannot decrease' USING ERRCODE='23514';
    END IF;
    IF (OLD.delete_event_id IS NOT NULL AND NEW.delete_event_id IS DISTINCT FROM OLD.delete_event_id)
       OR (OLD.ledger_seq IS NOT NULL AND NEW.ledger_seq IS DISTINCT FROM OLD.ledger_seq)
       OR (OLD.ledger_hash IS NOT NULL AND NEW.ledger_hash IS DISTINCT FROM OLD.ledger_hash) THEN
        RAISE EXCEPTION 'Ledger deletion fields on client_file_privacy_controls cannot be modified once set' USING ERRCODE='23514';
    END IF;
    IF NEW.delete_state <> OLD.delete_state THEN
        IF NOT (
            (OLD.delete_state = 'OPEN' AND NEW.delete_state = 'PENDING_LEDGER')
            OR (OLD.delete_state = 'PENDING_LEDGER' AND NEW.delete_state = 'LEDGERED')
            OR (OLD.delete_state = 'LEDGERED' AND NEW.delete_state = 'VERIFY_PENDING')
            OR (OLD.delete_state = 'VERIFY_PENDING' AND NEW.delete_state = 'CONFIRMED_ABSENT')
        ) THEN
            RAISE EXCEPTION 'Invalid client_file_privacy_controls delete_state transition % -> %',
                OLD.delete_state, NEW.delete_state USING ERRCODE='23514';
        END IF;
        IF OLD.delete_state = 'OPEN' AND EXISTS (
            SELECT 1
              FROM foundation.request_client_files rcf
              JOIN foundation.client_file_publications p ON p.file_id = rcf.file_id
             WHERE p.intent_id = NEW.intent_id
               AND rcf.state = 'LIVE'
        ) THEN
            RAISE EXCEPTION 'Cannot mark LIVE attached client file for deletion' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_privacy_controls_guard
    BEFORE UPDATE ON foundation.client_file_privacy_controls
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_privacy_controls_guard();

CREATE FUNCTION foundation.client_file_access_grants_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.claim_id <> OLD.claim_id OR NEW.request_id <> OLD.request_id
       OR NEW.source_kind <> OLD.source_kind OR NEW.file_id <> OLD.file_id
       OR NEW.publication_id <> OLD.publication_id OR NEW.reader_identity_id <> OLD.reader_identity_id
       OR NEW.reader_endpoint_id <> OLD.reader_endpoint_id OR NEW.access_basis_kind <> OLD.access_basis_kind
       OR NEW.membership_id IS DISTINCT FROM OLD.membership_id
       OR NEW.membership_version IS DISTINCT FROM OLD.membership_version
       OR NEW.binding_id <> OLD.binding_id OR NEW.binding_version <> OLD.binding_version
       OR NEW.reader_cross_basis IS DISTINCT FROM OLD.reader_cross_basis
       OR NEW.owner_cross_basis IS DISTINCT FROM OLD.owner_cross_basis
       OR NEW.settings_version IS DISTINCT FROM OLD.settings_version
       OR NEW.access_epoch <> OLD.access_epoch OR NEW.runtime_epoch <> OLD.runtime_epoch
       OR NEW.origin_consent_id <> OLD.origin_consent_id OR NEW.file_consent_id <> OLD.file_consent_id
       OR NEW.purpose <> OLD.purpose OR NEW.issue_generation <> OLD.issue_generation
       OR NEW.claim_secret_sha256 <> OLD.claim_secret_sha256
       OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
        RAISE EXCEPTION 'Immutable scope/generation columns on client_file_access_grants cannot change' USING ERRCODE='23514';
    END IF;
    IF OLD.fenced_at IS NOT NULL AND NEW.fenced_at IS DISTINCT FROM OLD.fenced_at THEN
        RAISE EXCEPTION 'fenced_at cannot be cleared or rewritten' USING ERRCODE='23514';
    END IF;
    IF OLD.settled_at IS NOT NULL AND (NEW.settled_at IS DISTINCT FROM OLD.settled_at OR NEW.settle_reason IS DISTINCT FROM OLD.settle_reason) THEN
        RAISE EXCEPTION 'settled client_file_access_grants cannot be reopened' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER client_file_access_grants_update_guard
    BEFORE UPDATE ON foundation.client_file_access_grants
    FOR EACH ROW EXECUTE FUNCTION foundation.client_file_access_grants_update_guard();

CREATE FUNCTION foundation.p07_037_immutable_row_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Table % is strictly append-only (no UPDATE allowed)', TG_TABLE_NAME USING ERRCODE='23514';
END $$;

CREATE FUNCTION foundation.p07_append_only_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Table % is append-only (DELETE/TRUNCATE forbidden)', TG_TABLE_NAME USING ERRCODE='23514';
END $$;

CREATE TRIGGER client_file_publications_immutable BEFORE UPDATE ON foundation.client_file_publications
    FOR EACH ROW EXECUTE FUNCTION foundation.p07_037_immutable_row_guard();
CREATE TRIGGER request_file_client_detachments_immutable BEFORE UPDATE ON foundation.request_file_client_detachments
    FOR EACH ROW EXECUTE FUNCTION foundation.p07_037_immutable_row_guard();
CREATE TRIGGER client_file_delete_items_immutable BEFORE UPDATE ON foundation.client_file_delete_items
    FOR EACH ROW EXECUTE FUNCTION foundation.p07_037_immutable_row_guard();
CREATE TRIGGER client_file_command_results_immutable BEFORE UPDATE ON foundation.client_file_command_results
    FOR EACH ROW EXECUTE FUNCTION foundation.p07_037_immutable_row_guard();

CREATE TRIGGER client_intake_draft_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_intake_draft
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_intents_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_intents
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_attempts_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_attempts
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_quarantine_objects_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_quarantine_objects
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_sanitized_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_sanitized
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_publications_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_publications
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER request_client_files_append_only BEFORE DELETE OR TRUNCATE ON foundation.request_client_files
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER request_file_client_detachments_append_only BEFORE DELETE OR TRUNCATE ON foundation.request_file_client_detachments
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_privacy_controls_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_privacy_controls
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_delete_items_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_delete_items
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_access_grants_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_access_grants
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();
CREATE TRIGGER client_file_command_results_append_only BEFORE DELETE OR TRUNCATE ON foundation.client_file_command_results
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.p07_append_only_guard();

REVOKE ALL ON TABLE
    foundation.client_intake_draft,
    foundation.client_file_intents,
    foundation.client_file_attempts,
    foundation.client_file_quarantine_objects,
    foundation.client_file_sanitized,
    foundation.client_file_publications,
    foundation.request_client_files,
    foundation.request_file_client_detachments,
    foundation.client_file_privacy_controls,
    foundation.client_file_delete_items,
    foundation.client_file_access_grants,
    foundation.client_file_command_results
    FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id,identity_id,endpoint_id,binding_id,consent_id,proof_id,idempotency_key_digest,
             fingerprint_key_id,fingerprint,selected_intent_ids,created_binding,state,close_reason,
             consumed_by_request_id,created_at,expires_at,consumed_at,closed_at),
      INSERT(id,identity_id,endpoint_id,binding_id,consent_id,proof_id,idempotency_key_digest,
             fingerprint_key_id,fingerprint,created_binding,state,created_at,expires_at),
      UPDATE(state,close_reason,consumed_by_request_id,consumed_at,closed_at,selected_intent_ids)
    ON foundation.client_intake_draft TO fixlevelup_runtime;

GRANT SELECT(id,draft_id,request_id,owner_identity_id,owner_endpoint_id,owner_binding_id,owner_consent_id,
             idempotency_key_digest,fingerprint_key_id,fingerprint,declared_mime,declared_bytes,
             state,reject_reason,created_at,expires_at,closed_at),
      INSERT(id,draft_id,request_id,owner_identity_id,owner_endpoint_id,owner_binding_id,owner_consent_id,
             idempotency_key_digest,fingerprint_key_id,fingerprint,declared_mime,declared_bytes,
             created_at,expires_at),
      UPDATE(state,reject_reason,closed_at)
    ON foundation.client_file_intents TO fixlevelup_runtime;

GRANT SELECT(id,intent_id,attempt_no,owner_identity_id,owner_endpoint_id,storage_bucket,object_key,
             byte_size,sha256,key_id,nonce,aad_context,state,created_at,verified_at,deleted_at),
      INSERT(id,intent_id,attempt_no,owner_identity_id,owner_endpoint_id,storage_bucket,object_key,
             byte_size,sha256,key_id,nonce,aad_context,state,verified_at),
      UPDATE(state,verified_at,deleted_at)
    ON foundation.client_file_attempts TO fixlevelup_runtime;

GRANT SELECT(id,intent_id,attempt_id,storage_bucket,object_key,byte_size,sha256,state,created_at,deleted_at),
      INSERT(id,intent_id,attempt_id,storage_bucket,object_key,byte_size,sha256,state),
      UPDATE(state,deleted_at)
    ON foundation.client_file_quarantine_objects TO fixlevelup_runtime;

GRANT SELECT(id,intent_id,quarantine_id,attempt_id,storage_bucket,object_key,verified_mime,
             byte_size,sha256,width,height,key_id,nonce,aad_context,state,created_at,deleted_at),
      INSERT(id,intent_id,quarantine_id,attempt_id,storage_bucket,object_key,verified_mime,
             byte_size,sha256,width,height,key_id,nonce,aad_context,state),
      UPDATE(state,deleted_at)
    ON foundation.client_file_sanitized TO fixlevelup_runtime;

GRANT SELECT(file_id,intent_id,sanitized_id,owner_identity_id,owner_consent_id,mime,byte_size,sha256,published_at),
      INSERT(file_id,intent_id,sanitized_id,owner_identity_id,owner_consent_id,mime,byte_size,sha256)
    ON foundation.client_file_publications TO fixlevelup_runtime;

GRANT SELECT(request_id,file_id,intent_id,attached_by_identity_id,attached_by_endpoint_id,
             state,attached_at,detached_at,erased_at),
      INSERT(request_id,file_id,intent_id,attached_by_identity_id,attached_by_endpoint_id,state),
      UPDATE(state,detached_at,erased_at)
    ON foundation.request_client_files TO fixlevelup_runtime;

GRANT SELECT(request_id,file_id,detach_source,detached_by_identity_id,detached_by_endpoint_id,receipt_id,detached_at),
      INSERT(request_id,file_id,detach_source,detached_by_identity_id,detached_by_endpoint_id,receipt_id)
    ON foundation.request_file_client_detachments TO fixlevelup_runtime;

GRANT SELECT(intent_id,owner_identity_id,access_epoch,delete_state,delete_event_id,ledger_seq,ledger_hash,updated_at),
      INSERT(intent_id,owner_identity_id),
      UPDATE(access_epoch,delete_state,delete_event_id,ledger_seq,ledger_hash,updated_at)
    ON foundation.client_file_privacy_controls TO fixlevelup_runtime;

GRANT SELECT(event_id,intent_id,attempt_kind,attempt_id,storage_bucket,object_key,write_proof,created_at),
      INSERT(event_id,intent_id,attempt_kind,attempt_id,storage_bucket,object_key,write_proof)
    ON foundation.client_file_delete_items TO fixlevelup_runtime;

GRANT SELECT(claim_id,request_id,source_kind,file_id,publication_id,reader_identity_id,reader_endpoint_id,
             access_basis_kind,membership_id,membership_version,binding_id,binding_version,
             reader_cross_basis,owner_cross_basis,settings_version,access_epoch,runtime_epoch,
             origin_consent_id,file_consent_id,purpose,issue_generation,claim_secret_sha256,
             created_at,expires_at,fenced_at,settled_at,settle_reason),
      INSERT(claim_id,request_id,source_kind,file_id,publication_id,reader_identity_id,reader_endpoint_id,
             access_basis_kind,membership_id,membership_version,binding_id,binding_version,
             reader_cross_basis,owner_cross_basis,settings_version,access_epoch,runtime_epoch,
             origin_consent_id,file_consent_id,purpose,issue_generation,claim_secret_sha256,
             created_at,expires_at),
      UPDATE(fenced_at,settled_at,settle_reason)
    ON foundation.client_file_access_grants TO fixlevelup_runtime;

GRANT SELECT(receipt_id,operation,actor_scope,key_digest,fingerprint_key_id,fingerprint,
             request_id,file_id,source_kind,audit_id,recorded_at),
      INSERT(receipt_id,operation,actor_scope,key_digest,fingerprint_key_id,fingerprint,
             request_id,file_id,source_kind,audit_id)
    ON foundation.client_file_command_results TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION
    foundation.channel_proofs_consumption_guard(),
    foundation.client_intake_draft_consume_final_guard(),
    foundation.client_intake_draft_insert_guard(),
    foundation.client_intake_draft_update_guard(),
    foundation.client_file_intents_guard(),
    foundation.client_file_attempts_update_guard(),
    foundation.client_file_quarantine_update_guard(),
    foundation.client_file_sanitized_update_guard(),
    foundation.client_file_publications_insert_guard(),
    foundation.request_client_files_insert_guard(),
    foundation.request_file_client_detachments_insert_guard(),
    foundation.request_client_files_update_guard(),
    foundation.client_file_privacy_controls_guard(),
    foundation.client_file_access_grants_update_guard(),
    foundation.p07_037_immutable_row_guard(),
    foundation.p07_append_only_guard()
    FROM PUBLIC, fixlevelup_runtime;

DO $$
DECLARE leaked text;
BEGIN
    SELECT pg_catalog.string_agg(c.relname, ', ') INTO leaked
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN (
           'client_intake_draft','client_file_intents','client_file_attempts',
           'client_file_quarantine_objects','client_file_sanitized','client_file_publications',
           'request_client_files','request_file_client_detachments','client_file_privacy_controls',
           'client_file_delete_items','client_file_access_grants','client_file_command_results'
       )
       AND pg_catalog.has_table_privilege('fixlevelup_runtime', c.oid,
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN');
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'Table-level privilege leaked on 037 tables: %', leaked USING ERRCODE='42501';
    END IF;
END $$;

COMMIT;
