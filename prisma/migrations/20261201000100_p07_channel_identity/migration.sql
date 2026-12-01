BEGIN;

-- P07-01a · 025 · Channel identity foundation (docs/P07-CORE-CONTRACT.md §1, §2).
--
-- Five separate things are introduced and none is derived from another:
--   * platform endpoint  (channel_endpoints: provider + connection + subject);
--   * number proof       (channel_proofs: verified platform evidence);
--   * endpoint binding   (endpoint_bindings: endpoint <-> phone identity);
--   * request origin     (027: request_channel_origins);
--   * message permission (never granted here: P07-05).
--
-- Phone numbers are stored twice: as an HMAC digest for lookup and as ciphertext for
-- recovery under an explicitly granted right. Exactly one open ownership period may
-- exist per number value and per identity; closing a period is the only allowed update.
--
-- This migration only adds tables. P05/P06 behaviour is untouched.

-- ---------------------------------------------------------------------------
-- 1. Configured channel connections.
-- ---------------------------------------------------------------------------
-- Only what the core needs to verify provenance. Publication, readiness checks and
-- credentials belong to P07-ADM (P07-06) and live elsewhere.
CREATE TABLE foundation.channel_connections (
    id                     uuid PRIMARY KEY,
    provider               varchar(8) NOT NULL,
    external_connection_id varchar(160) NOT NULL,
    environment            varchar(16) NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'ACTIVE',
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connections_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT channel_connections_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_connections_state_check CHECK (state IN ('ACTIVE','SUSPENDED')),
    CONSTRAINT channel_connections_identity_key UNIQUE (provider, external_connection_id, environment)
);

-- One lock key space per connection. Admission and history reads take it in SHARE
-- mode before touching endpoints, bindings or numbers; a state change takes the same
-- key in EXCLUSIVE mode before writing. The space differs from the number space and
-- from the command space (705024, two-argument form).
CREATE FUNCTION foundation.p07_connection_lock_key(p_connection uuid) RETURNS bigint
    LANGUAGE sql IMMUTABLE AS
$$ SELECT hashtextextended(p_connection::text, 734308::bigint) $$;

-- One lock key space for every P07 slice: issuing a request, continuing a history,
-- reissuing a number and linking a channel all serialize on the same expression.
-- Single-argument form: hashtextextended returns bigint and pg_advisory_xact_lock(int4,int4)
-- does not accept it.
CREATE FUNCTION foundation.p07_number_lock_key(p_digest bytea) RETURNS bigint
    LANGUAGE sql IMMUTABLE AS
$$ SELECT hashtextextended(encode(p_digest,'hex'), 734307::bigint) $$;

CREATE FUNCTION foundation.channel_connections_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    key bigint;
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Channel connections are history; suspend instead of delete' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.provider IS DISTINCT FROM OLD.provider
            OR NEW.external_connection_id IS DISTINCT FROM OLD.external_connection_id
            OR NEW.environment IS DISTINCT FROM OLD.environment
            OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'Channel connection identity and environment are stable' USING ERRCODE='23514';
        END IF;
        IF NEW.state IS DISTINCT FROM OLD.state THEN
            -- A state change must have taken the connection key in EXCLUSIVE mode
            -- before writing, otherwise an admission that already verified ACTIVE
            -- could keep using a connection that is being suspended.
            key := foundation.p07_connection_lock_key(NEW.id);
            IF NOT EXISTS (SELECT 1 FROM pg_locks l
                WHERE l.locktype = 'advisory' AND l.granted AND l.pid = pg_backend_pid()
                  AND l.objsubid = 1 AND l.mode = 'ExclusiveLock'
                  AND l.classid::text::bigint = ((key >> 32) & 4294967295)
                  AND l.objid::text::bigint = (key & 4294967295)) THEN
                RAISE EXCEPTION 'Channel connection state requires the exclusive connection lock'
                    USING ERRCODE='42501';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_connections_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_connections
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_connections_guard();
CREATE TRIGGER channel_connections_reject_truncate BEFORE TRUNCATE ON foundation.channel_connections
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 2. Platform accounts.
-- ---------------------------------------------------------------------------
-- subject is the immutable platform account id, normalized to a string by the
-- adapter (Telegram ids are decimal strings, never JavaScript numbers).
CREATE TABLE foundation.channel_endpoints (
    id            uuid PRIMARY KEY,
    connection_id uuid NOT NULL,
    subject       varchar(160) NOT NULL,
    first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_seen_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    state         varchar(16) NOT NULL DEFAULT 'ACTIVE',
    CONSTRAINT channel_endpoints_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_endpoints_subject_key UNIQUE (connection_id, subject),
    -- Stricter than the type on purpose: an empty subject or one longer than the
    -- column would be a normalization defect in the adapter, and refusing it here
    -- keeps "one platform account" unambiguous.
    CONSTRAINT channel_endpoints_subject_check CHECK (length(subject) BETWEEN 1 AND 160),
    CONSTRAINT channel_endpoints_state_check CHECK (state IN ('ACTIVE','REVOKED'))
);

CREATE FUNCTION foundation.channel_endpoints_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Channel endpoints are history; revoke instead of delete' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.subject IS DISTINCT FROM OLD.subject
            OR NEW.first_seen_at IS DISTINCT FROM OLD.first_seen_at THEN
            RAISE EXCEPTION 'Channel endpoint identity and first appearance are stable' USING ERRCODE='23514';
        END IF;
        IF NEW.last_seen_at < OLD.last_seen_at THEN
            RAISE EXCEPTION 'Channel endpoint last_seen_at is monotone' USING ERRCODE='23514';
        END IF;
        IF OLD.state = 'REVOKED' AND NEW.state IS DISTINCT FROM OLD.state THEN
            RAISE EXCEPTION 'Revoked channel endpoint cannot be reactivated' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_endpoints_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_endpoints
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_endpoints_guard();
CREATE TRIGGER channel_endpoints_reject_truncate BEFORE TRUNCATE ON foundation.channel_endpoints
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 3. Phone identity and ownership periods.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.phone_identities (
    id         uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER phone_identities_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.phone_identities
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- Exactly one open period per identity and per number value. The number itself is
-- never stored in clear: number_digest (HMAC-SHA256 over E.164) is the lookup key and
-- the ciphertext is readable only with a separately granted right.
CREATE TABLE foundation.phone_identity_numbers (
    id            uuid PRIMARY KEY,
    identity_id   uuid NOT NULL,
    number_digest bytea NOT NULL,
    digest_key_id varchar(64) NOT NULL,
    number_key_id varchar(64) NOT NULL,
    number_nonce  bytea NOT NULL,
    number_cipher bytea NOT NULL,
    number_tag    bytea NOT NULL,
    aad_context   varchar(128) NOT NULL,
    valid_from    timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_to      timestamptz,
    ended_reason  varchar(24),
    CONSTRAINT phone_identity_numbers_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- The three sizes are the algorithm's, not a preference: a 32-byte HMAC-SHA256
    -- digest (the lookup key), a 12-byte AES-GCM nonce and a 16-byte GCM tag. A row
    -- with any other length could not have come from the cipher and would make a
    -- later decrypt fail at read time instead of at write time.
    CONSTRAINT phone_identity_numbers_digest_check CHECK (octet_length(number_digest) = 32),
    -- The key id pattern is the same one `payload_cells.key_id` uses: a two-character
    -- id would make the key directory ambiguous, so the minimum is enforced here too.
    CONSTRAINT phone_identity_numbers_digest_key_check CHECK (length(digest_key_id) BETWEEN 4 AND 64),
    CONSTRAINT phone_identity_numbers_nonce_check CHECK (octet_length(number_nonce) = 12),
    CONSTRAINT phone_identity_numbers_tag_check CHECK (octet_length(number_tag) = 16),
    CONSTRAINT phone_identity_numbers_ended_check CHECK (
        (valid_to IS NULL AND ended_reason IS NULL) OR (valid_to IS NOT NULL AND ended_reason IS NOT NULL)),
    CONSTRAINT phone_identity_numbers_ended_reason_check CHECK (
        ended_reason IS NULL OR ended_reason IN ('SUPERSEDED','REISSUED','ADMIN'))
);
CREATE UNIQUE INDEX phone_identity_numbers_open_identity_key
    ON foundation.phone_identity_numbers(identity_id) WHERE valid_to IS NULL;
CREATE UNIQUE INDEX phone_identity_numbers_open_number_key
    ON foundation.phone_identity_numbers(number_digest) WHERE valid_to IS NULL;
CREATE INDEX phone_identity_numbers_identity_idx
    ON foundation.phone_identity_numbers(identity_id, valid_from DESC);

CREATE FUNCTION foundation.phone_identity_numbers_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Number ownership periods are history; close instead of delete' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
            OR NEW.number_digest IS DISTINCT FROM OLD.number_digest
            OR NEW.digest_key_id IS DISTINCT FROM OLD.digest_key_id
            OR NEW.number_key_id IS DISTINCT FROM OLD.number_key_id
            OR NEW.number_nonce IS DISTINCT FROM OLD.number_nonce
            OR NEW.number_cipher IS DISTINCT FROM OLD.number_cipher
            OR NEW.number_tag IS DISTINCT FROM OLD.number_tag
            OR NEW.aad_context IS DISTINCT FROM OLD.aad_context
            OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
            RAISE EXCEPTION 'Number ownership period identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.valid_to IS NOT NULL OR NEW.valid_to IS NULL THEN
            RAISE EXCEPTION 'Number ownership period can be closed only once' USING ERRCODE='23514';
        END IF;
        IF NEW.valid_to <= OLD.valid_from THEN
            RAISE EXCEPTION 'Number ownership period must end after it began' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER phone_identity_numbers_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.phone_identity_numbers
    FOR EACH ROW EXECUTE FUNCTION foundation.phone_identity_numbers_guard();
CREATE TRIGGER phone_identity_numbers_reject_truncate BEFORE TRUNCATE ON foundation.phone_identity_numbers
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 4. Endpoint bindings (cross-channel mode is added by 026).
-- ---------------------------------------------------------------------------
-- One ACTIVE binding per endpoint; an identity may hold several active bindings.
CREATE TABLE foundation.endpoint_bindings (
    id              uuid PRIMARY KEY,
    endpoint_id     uuid NOT NULL,
    identity_id     uuid NOT NULL,
    binding_version integer NOT NULL DEFAULT 1,
    state           varchar(16) NOT NULL DEFAULT 'ACTIVE',
    bound_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at      timestamptz,
    revoke_reason   varchar(24),
    CONSTRAINT endpoint_bindings_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_version_check CHECK (binding_version >= 1),
    CONSTRAINT endpoint_bindings_state_check CHECK (state IN ('ACTIVE','REVOKED')),
    CONSTRAINT endpoint_bindings_revoke_check CHECK (
        (state = 'ACTIVE' AND revoked_at IS NULL AND revoke_reason IS NULL)
        OR (state = 'REVOKED' AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL))
);
CREATE UNIQUE INDEX endpoint_bindings_active_endpoint_key
    ON foundation.endpoint_bindings(endpoint_id) WHERE state = 'ACTIVE';
CREATE INDEX endpoint_bindings_identity_idx
    ON foundation.endpoint_bindings(identity_id, bound_at DESC);

CREATE FUNCTION foundation.endpoint_bindings_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Endpoint bindings are history; revoke instead of delete' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
            OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
            OR NEW.bound_at IS DISTINCT FROM OLD.bound_at THEN
            RAISE EXCEPTION 'Endpoint binding identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state = 'REVOKED' THEN
            RAISE EXCEPTION 'Revoked endpoint binding cannot change again' USING ERRCODE='23514';
        END IF;
        IF NEW.state <> 'REVOKED' THEN
            RAISE EXCEPTION 'Endpoint binding allows only ACTIVE to REVOKED' USING ERRCODE='23514';
        END IF;
        NEW.revoked_at := clock_timestamp();
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER endpoint_bindings_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.endpoint_bindings
    FOR EACH ROW EXECUTE FUNCTION foundation.endpoint_bindings_guard();
CREATE TRIGGER endpoint_bindings_reject_truncate BEFORE TRUNCATE ON foundation.endpoint_bindings
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 5. Number proofs.
-- ---------------------------------------------------------------------------
-- The raw platform message is never stored: only its digest and safe metadata.
-- Uniqueness is per platform EVENT, not per row: a re-delivered webhook must not
-- create a second proof that could open a second request.
CREATE TABLE foundation.channel_proofs (
    id              uuid PRIMARY KEY,
    connection_id   uuid NOT NULL,
    endpoint_id     uuid NOT NULL,
    method          varchar(32) NOT NULL,
    number_digest   bytea NOT NULL,
    payload_sha256  varchar(64) NOT NULL,
    sender_link_kind varchar(24) NOT NULL,
    issued_at       timestamptz NOT NULL,
    received_at     timestamptz NOT NULL,
    valid_until     timestamptz NOT NULL,
    state           varchar(16) NOT NULL DEFAULT 'FRESH',
    consumed_by_request_id uuid,
    CONSTRAINT channel_proofs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_consumed_request_fkey FOREIGN KEY (consumed_by_request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_method_check CHECK (method IN
        ('TG_CONTACT_REQUEST','MAX_BOT_CONTACT','MAX_MINIAPP_CONTACT','VK_MINIAPP_CONTACT','SYNTHETIC_TEST')),
    -- VK method is reserved by the schema but refused: the verification flag is not
    -- reproducible across VK clients (P07-CORE-CONTRACT §2.5).
    CONSTRAINT channel_proofs_vk_disabled_check CHECK (method <> 'VK_MINIAPP_CONTACT'),
    CONSTRAINT channel_proofs_digest_check CHECK (octet_length(number_digest) = 32),
    CONSTRAINT channel_proofs_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_proofs_admission_window_check CHECK (
        issued_at <= received_at AND received_at <= valid_until AND issued_at < valid_until),
    -- The number must be proven for the sender, not merely forwarded (§2.4).
    CONSTRAINT channel_proofs_sender_link_check CHECK (
        (method='TG_CONTACT_REQUEST'  AND sender_link_kind='TG_USER_ID_MATCH')
     OR (method='MAX_BOT_CONTACT'     AND sender_link_kind='MAX_BOT_HMAC')
     OR (method='MAX_MINIAPP_CONTACT' AND sender_link_kind='MAX_MINIAPP_HMAC')
     OR (method='SYNTHETIC_TEST'      AND sender_link_kind='SYNTHETIC')),
    CONSTRAINT channel_proofs_state_check CHECK (state IN ('FRESH','CONSUMED','EXPIRED')),
    CONSTRAINT channel_proofs_consumed_check CHECK (
        (state = 'CONSUMED') = (consumed_by_request_id IS NOT NULL))
);
CREATE UNIQUE INDEX channel_proofs_event_key
    ON foundation.channel_proofs(connection_id, endpoint_id, payload_sha256);
CREATE INDEX channel_proofs_endpoint_idx
    ON foundation.channel_proofs(endpoint_id, received_at DESC);

CREATE FUNCTION foundation.channel_proofs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    endpoint_connection uuid;
    connection_environment varchar(16);
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Number proofs are history; expire or consume instead' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        -- A proof is always written fresh; consumption is a separate UPDATE so the
        -- runtime grant cannot insert an already-consumed row.
        IF NEW.state <> 'FRESH' OR NEW.consumed_by_request_id IS NOT NULL THEN
            RAISE EXCEPTION 'Number proof must be inserted FRESH' USING ERRCODE='23514';
        END IF;
        SELECT e.connection_id, c.environment INTO endpoint_connection, connection_environment
          FROM foundation.channel_endpoints e
          JOIN foundation.channel_connections c ON c.id = e.connection_id
         WHERE e.id = NEW.endpoint_id;
        IF NOT FOUND OR endpoint_connection IS DISTINCT FROM NEW.connection_id THEN
            RAISE EXCEPTION 'Number proof endpoint must belong to the same connection' USING ERRCODE='23514';
        END IF;
        IF NEW.method = 'SYNTHETIC_TEST' AND connection_environment <> 'SYNTHETIC' THEN
            RAISE EXCEPTION 'Synthetic proof is accepted only in a synthetic environment' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
        OR NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id OR NEW.method IS DISTINCT FROM OLD.method
        OR NEW.number_digest IS DISTINCT FROM OLD.number_digest
        OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
        OR NEW.sender_link_kind IS DISTINCT FROM OLD.sender_link_kind
        OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
        OR NEW.received_at IS DISTINCT FROM OLD.received_at
        OR NEW.valid_until IS DISTINCT FROM OLD.valid_until THEN
        RAISE EXCEPTION 'Number proof facts are immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.state <> 'FRESH' THEN
        RAISE EXCEPTION 'Number proof allows one transition from FRESH' USING ERRCODE='23514';
    END IF;
    IF NEW.state = 'CONSUMED' THEN
        IF NEW.consumed_by_request_id IS NULL THEN
            RAISE EXCEPTION 'Consumed proof must name its request' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.state = 'EXPIRED' THEN
        IF NEW.consumed_by_request_id IS NOT NULL THEN
            RAISE EXCEPTION 'Expired proof cannot name a request' USING ERRCODE='23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'Number proof allows only FRESH to CONSUMED or EXPIRED' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_proofs_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_proofs
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_proofs_guard();
CREATE TRIGGER channel_proofs_reject_truncate BEFORE TRUNCATE ON foundation.channel_proofs
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 6. Identity activity (monotone qualified activity).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.identity_activity (
    identity_id       uuid PRIMARY KEY,
    last_qualified_at timestamptz NOT NULL,
    CONSTRAINT identity_activity_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE FUNCTION foundation.identity_activity_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'Identity activity is monotone; it cannot be deleted' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.identity_id IS DISTINCT FROM OLD.identity_id THEN
            RAISE EXCEPTION 'Identity activity identity is stable' USING ERRCODE='23514';
        END IF;
        IF NEW.last_qualified_at < OLD.last_qualified_at THEN
            RAISE EXCEPTION 'Identity activity is monotone' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER identity_activity_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.identity_activity
    FOR EACH ROW EXECUTE FUNCTION foundation.identity_activity_guard();
CREATE TRIGGER identity_activity_reject_truncate BEFORE TRUNCATE ON foundation.identity_activity
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 7. Privileges: column-scoped, no DELETE/TRUNCATE, no table-level grant.
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.channel_connections, foundation.channel_endpoints,
    foundation.phone_identities, foundation.phone_identity_numbers,
    foundation.endpoint_bindings, foundation.channel_proofs, foundation.identity_activity
    FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_connections_guard(), foundation.channel_endpoints_guard(),
    foundation.phone_identity_numbers_guard(), foundation.endpoint_bindings_guard(),
    foundation.channel_proofs_guard(), foundation.identity_activity_guard()
    FROM PUBLIC, fixlevelup_runtime;

-- The intake role only reads a connection: it never updates one to hold a lock.
GRANT SELECT(id,provider,external_connection_id,environment,state,created_at)
    ON foundation.channel_connections TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,subject,first_seen_at,last_seen_at,state),
      INSERT(id,connection_id,subject,state),
      UPDATE(last_seen_at,state)
    ON foundation.channel_endpoints TO fixlevelup_runtime;

GRANT SELECT(id,created_at), INSERT(id) ON foundation.phone_identities TO fixlevelup_runtime;

GRANT SELECT(id,identity_id,number_digest,digest_key_id,valid_from,valid_to,ended_reason),
      INSERT(id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,
        number_cipher,number_tag,aad_context),
      UPDATE(valid_to,ended_reason)
    ON foundation.phone_identity_numbers TO fixlevelup_runtime;

GRANT SELECT(id,endpoint_id,identity_id,binding_version,state,bound_at,revoked_at,revoke_reason),
      INSERT(id,endpoint_id,identity_id,binding_version,state),
      UPDATE(binding_version,state,revoked_at,revoke_reason)
    ON foundation.endpoint_bindings TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state,consumed_by_request_id),
      INSERT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state),
      UPDATE(state,consumed_by_request_id)
    ON foundation.channel_proofs TO fixlevelup_runtime;

GRANT SELECT(identity_id,last_qualified_at),
      INSERT(identity_id,last_qualified_at),
      UPDATE(last_qualified_at)
    ON foundation.identity_activity TO fixlevelup_runtime;

-- Lock-key helpers are called by the intake path, so the runtime may execute them.
GRANT EXECUTE ON FUNCTION foundation.p07_connection_lock_key(uuid),
    foundation.p07_number_lock_key(bytea) TO fixlevelup_runtime;

COMMIT;
