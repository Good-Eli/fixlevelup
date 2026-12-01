BEGIN;

-- P07-01a · 026 · Channel consent and cross-channel binding mode
-- (docs/P07-CORE-CONTRACT.md §2.7, §3).
--
-- One consent table, two owner branches: a row belongs either to a web session or to
-- a messenger endpoint, never to both and never to neither. The existing web unique
-- index is deliberately NOT recreated: P05 readiness compares its exact definition and
-- PostgreSQL already treats NULL session ids as distinct.
--
-- The cross-channel mode belongs to the BINDING, not to the identity: the same number
-- may be cross-channel in Telegram and local in MAX. The columns have no DEFAULT, so an
-- insert that forgets the mode fails instead of silently becoming LOCAL_ONLY.

-- ---------------------------------------------------------------------------
-- 1. consent_records: second owner branch.
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.consent_records ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE foundation.consent_records ADD COLUMN channel_endpoint_id uuid;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_channel_endpoint_fkey
    FOREIGN KEY (channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_source_check;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_source_check
    CHECK (source IN ('FORM','CHANNEL'));

ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_owner_exactly_one_check CHECK (
    (source = 'FORM'    AND session_id IS NOT NULL AND channel_endpoint_id IS NULL)
 OR (source = 'CHANNEL' AND channel_endpoint_id IS NOT NULL AND session_id IS NULL));

-- Channel evidence uniqueness lives in its own partial index; the web index stays
-- untouched because NULL session ids never conflict there.
CREATE UNIQUE INDEX consent_records_channel_evidence_key
    ON foundation.consent_records(channel_endpoint_id, evidence_ref)
    WHERE channel_endpoint_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. CROSS_CHANNEL_IDENTITY purpose in the three enumerations.
-- ---------------------------------------------------------------------------
-- Schema value only: the legal text and its version are the owner's decision, and no
-- P07-01 path issues this consent (P07-02 does).
ALTER TABLE foundation.legal_documents DROP CONSTRAINT legal_documents_purpose_check;
ALTER TABLE foundation.legal_documents ADD CONSTRAINT legal_documents_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));

ALTER TABLE foundation.legal_document_versions DROP CONSTRAINT legal_document_versions_purpose_check;
ALTER TABLE foundation.legal_document_versions ADD CONSTRAINT legal_document_versions_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));

ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_purpose_check;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));

-- ---------------------------------------------------------------------------
-- 3. Two-branch consent guard.
-- ---------------------------------------------------------------------------
-- The FORM branch is the previous rule, unchanged: live unexpired anchor, current
-- CONSENT_FORM version, exact immutable legal basis, no second active GIVEN.
-- The CHANNEL branch replaces the anchor with a live binding to an active endpoint of
-- an active connection, so the consent always belongs to a verified platform account.
-- REVOKED compares the owner in its own branch: comparing only session_id let any
-- channel account revoke another account's GIVEN because NULL = NULL.
CREATE OR REPLACE FUNCTION foundation.consent_records_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    anchor_revoked timestamptz;
    anchor_expires timestamptz;
    target_kind varchar(24);
    target_current uuid;
    version_kind varchar(24);
    version_basis text;
    given_action varchar(16);
    given_session uuid;
    given_endpoint uuid;
    given_purpose varchar(32);
    given_document uuid;
    given_version uuid;
    active_given boolean;
BEGIN
    IF TG_OP = 'UPDATE' OR TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Consent records are append-only (%)', TG_OP USING ERRCODE='23514';
    END IF;
    IF NEW.source = 'FORM' THEN
        -- Lock order: anchor first, document second.
        SELECT s.revoked_at, s.expires_at INTO anchor_revoked, anchor_expires
          FROM foundation.request_sessions s WHERE s.id = NEW.session_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Consent record needs an existing request session anchor' USING ERRCODE='23503';
        END IF;
        IF anchor_revoked IS NOT NULL THEN
            RAISE EXCEPTION 'Consent record needs a live request session anchor' USING ERRCODE='23514';
        END IF;
        IF anchor_expires <= clock_timestamp() THEN
            RAISE EXCEPTION 'Consent record needs an unexpired request session anchor' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.source = 'CHANNEL' THEN
        IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
            WHERE b.endpoint_id = NEW.channel_endpoint_id AND b.state = 'ACTIVE') THEN
            RAISE EXCEPTION 'Channel consent needs an active endpoint binding' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT FROM foundation.channel_endpoints e
            JOIN foundation.channel_connections c ON c.id = e.connection_id
            WHERE e.id = NEW.channel_endpoint_id AND e.state = 'ACTIVE' AND c.state = 'ACTIVE') THEN
            RAISE EXCEPTION 'Channel consent needs an active endpoint of an active connection' USING ERRCODE='23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'Consent source must be FORM or CHANNEL' USING ERRCODE='23514';
    END IF;
    SELECT d.kind, d.current_version_id INTO target_kind, target_current
      FROM foundation.legal_documents d WHERE d.id = NEW.document_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consent record needs an existing legal document' USING ERRCODE='23503';
    END IF;
    -- Point of acceptance: the document lock may have waited, so the event time is
    -- read from the database clock here and the anchor is re-proven against it.
    NEW.occurred_at := clock_timestamp();
    IF NEW.source = 'FORM' THEN
        IF anchor_revoked IS NOT NULL THEN
            RAISE EXCEPTION 'Consent record needs a live request session anchor' USING ERRCODE='23514';
        END IF;
        IF anchor_expires <= NEW.occurred_at THEN
            RAISE EXCEPTION 'Consent record anchor expired before the event was accepted' USING ERRCODE='23514';
        END IF;
    END IF;
    IF target_kind <> 'CONSENT_FORM' THEN
        RAISE EXCEPTION 'Consent events are accepted only for a CONSENT_FORM document' USING ERRCODE='23514';
    END IF;
    SELECT v.kind, v.legal_basis INTO version_kind, version_basis
      FROM foundation.legal_document_versions v
     WHERE v.id = NEW.document_version_id AND v.document_id = NEW.document_id
       AND v.purpose = NEW.purpose;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Consent record needs a version of the same document and purpose' USING ERRCODE='23503';
    END IF;
    IF version_kind <> 'CONSENT_FORM' THEN
        RAISE EXCEPTION 'Consent record needs a CONSENT_FORM document version' USING ERRCODE='23514';
    END IF;
    IF NEW.legal_basis IS DISTINCT FROM version_basis THEN
        RAISE EXCEPTION 'Consent legal basis must equal the immutable document version basis' USING ERRCODE='23514';
    END IF;
    IF NEW.action = 'GIVEN' THEN
        IF target_current IS NULL OR target_current IS DISTINCT FROM NEW.document_version_id THEN
            RAISE EXCEPTION 'GIVEN requires the current document version; stale text is refused' USING ERRCODE='23514';
        END IF;
        SELECT EXISTS (
            SELECT FROM foundation.consent_records c
             WHERE c.purpose = NEW.purpose AND c.document_id = NEW.document_id
               AND c.document_version_id = NEW.document_version_id
               AND c.action = 'GIVEN'
               AND ((NEW.source = 'FORM' AND c.session_id = NEW.session_id)
                 OR (NEW.source = 'CHANNEL' AND c.channel_endpoint_id = NEW.channel_endpoint_id))
               AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id = c.id)
        ) INTO active_given;
        IF active_given THEN
            RAISE EXCEPTION 'Active GIVEN already exists for this owner, purpose, document version'
                USING ERRCODE='23505';
        END IF;
    ELSE
        SELECT c.action, c.session_id, c.channel_endpoint_id, c.purpose,
               c.document_id, c.document_version_id
          INTO given_action, given_session, given_endpoint, given_purpose,
               given_document, given_version
          FROM foundation.consent_records c WHERE c.id = NEW.supersedes_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'REVOKED must reference an existing GIVEN event' USING ERRCODE='23503';
        END IF;
        IF given_action <> 'GIVEN' THEN
            RAISE EXCEPTION 'REVOKED must reference a GIVEN event' USING ERRCODE='23514';
        END IF;
        IF given_session IS DISTINCT FROM NEW.session_id
            OR given_endpoint IS DISTINCT FROM NEW.channel_endpoint_id
            OR given_purpose IS DISTINCT FROM NEW.purpose
            OR given_document IS DISTINCT FROM NEW.document_id
            OR given_version IS DISTINCT FROM NEW.document_version_id THEN
            RAISE EXCEPTION 'REVOKED must reference the GIVEN of the same owner, purpose, document and version'
                USING ERRCODE='23514';
        END IF;
        IF NEW.source = 'CHANNEL' AND given_endpoint IS NULL THEN
            RAISE EXCEPTION 'Channel REVOKED must name a channel GIVEN' USING ERRCODE='23514';
        END IF;
        IF NEW.source = 'FORM' AND given_session IS NULL THEN
            RAISE EXCEPTION 'Form REVOKED must name a form GIVEN' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Binding mode: cross-channel, local, or consent-required.
-- ---------------------------------------------------------------------------
-- No DEFAULT on purpose: absence of a mode is an insert error, not "local by default".
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_mode varchar(24) NOT NULL;
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_basis varchar(24);
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_consent_id uuid;

ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_channel_check
    CHECK (cross_channel_mode IN ('ALLOWED','CONSENT_REQUIRED','LOCAL_ONLY'));
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_basis_check
    CHECK (cross_channel_basis IS NULL
        OR cross_channel_basis IN ('PLATFORM_UNRESTRICTED','CUSTOMER_CONSENT'));
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_consent_fkey
    FOREIGN KEY (cross_channel_consent_id)
    REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- coalesce is required: a bare NULL comparison yields UNKNOWN, which PostgreSQL
-- accepts as "constraint satisfied".
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_consent_pair_check CHECK (
    (cross_channel_mode IN ('LOCAL_ONLY','CONSENT_REQUIRED')
        AND cross_channel_basis IS NULL AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED'
        AND coalesce(cross_channel_basis,'') = 'PLATFORM_UNRESTRICTED'
        AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED'
        AND coalesce(cross_channel_basis,'') = 'CUSTOMER_CONSENT'
        AND cross_channel_consent_id IS NOT NULL));

-- The provider cannot be read from a CHECK, so the basis is verified by the guard.
CREATE OR REPLACE FUNCTION foundation.endpoint_bindings_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Endpoint bindings are history; revoke instead of delete' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        -- PLATFORM_UNRESTRICTED is Telegram-only: it is the only first-release
        -- platform that does not restrict use of the confirmed number.
        IF NEW.cross_channel_basis = 'PLATFORM_UNRESTRICTED' THEN
            IF NOT EXISTS (SELECT FROM foundation.channel_endpoints e
                JOIN foundation.channel_connections c ON c.id = e.connection_id
                WHERE e.id = NEW.endpoint_id AND c.provider = 'TG') THEN
                RAISE EXCEPTION 'Platform-unrestricted basis only for Telegram' USING ERRCODE='23514';
            END IF;
        END IF;
        -- CUSTOMER_CONSENT must name a live cross-channel consent of the same account.
        IF NEW.cross_channel_basis = 'CUSTOMER_CONSENT' THEN
            IF NOT EXISTS (SELECT FROM foundation.consent_records c
                WHERE c.id = NEW.cross_channel_consent_id
                  AND c.channel_endpoint_id = NEW.endpoint_id
                  AND c.purpose = 'CROSS_CHANNEL_IDENTITY' AND c.action = 'GIVEN'
                  AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id = c.id)) THEN
                RAISE EXCEPTION 'Cross-channel consent is not valid' USING ERRCODE='23514';
            END IF;
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
        OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
        OR NEW.bound_at IS DISTINCT FROM OLD.bound_at
        OR NEW.cross_channel_mode IS DISTINCT FROM OLD.cross_channel_mode
        OR NEW.cross_channel_basis IS DISTINCT FROM OLD.cross_channel_basis
        OR NEW.cross_channel_consent_id IS DISTINCT FROM OLD.cross_channel_consent_id THEN
        RAISE EXCEPTION 'Endpoint binding identity and mode are immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.state = 'REVOKED' THEN
        RAISE EXCEPTION 'Revoked endpoint binding cannot change again' USING ERRCODE='23514';
    END IF;
    IF NEW.state <> 'REVOKED' THEN
        RAISE EXCEPTION 'Endpoint binding allows only ACTIVE to REVOKED' USING ERRCODE='23514';
    END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Privileges on the new columns (column grants do not widen by themselves).
-- ---------------------------------------------------------------------------
GRANT SELECT(channel_endpoint_id), INSERT(channel_endpoint_id)
    ON foundation.consent_records TO fixlevelup_runtime;
-- The mode is part of the binding's identity: it is insertable, never updatable.
GRANT SELECT(cross_channel_mode,cross_channel_basis,cross_channel_consent_id),
      INSERT(cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
    ON foundation.endpoint_bindings TO fixlevelup_runtime;

COMMIT;
