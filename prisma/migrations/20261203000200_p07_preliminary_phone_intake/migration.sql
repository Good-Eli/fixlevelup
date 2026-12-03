BEGIN;

-- P07-03b · 035 · The self-call code (А1.2), the phone request (А3) and the
-- capability that opens the city queue (docs/P07-03-CONTRACT.md §3, §4, §5).
--
-- Three lifecycles meet here and none of them is derivable from another:
--   * a PRELIMINARY intake (`intake_preliminary_requests`) — a protected draft
--     with a short code, before any request exists;
--   * the CODE (`intake_call_codes`) — one active code per preliminary, spent by
--     exactly one conversion;
--   * the PHONE INVITATION (`request_phone_link_challenges`) — a one-time token a
--     manager issues after a call, spent by exactly one `BindPhoneRequestEndpoint`.
--
-- Two rules shape the whole file:
--   1. **The draft is not a request.** Before conversion the preliminary has no
--      `request_id`; that is why its command receipt is AGGREGATE
--      (`intake_call_operations`) and why the conversion edge is the ONLY thing
--      that makes a file row point at it.
--   2. **The runtime never deletes history.** Every new table is append-only
--      except the two rows the contract names as purgeable (the encrypted payload
--      and the temporary file edge), and even those go through narrow procedures.

SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. The preliminary intake (§3, «Единая очередь города»).
-- ---------------------------------------------------------------------------
-- `version` is the strong validator the CRM list and CreatePreliminary hand out;
-- it is raised by the row guard on every transition, so `If-Match` is real.
CREATE TABLE foundation.intake_preliminary_requests (
    id uuid PRIMARY KEY,
    city_id uuid NOT NULL REFERENCES foundation.service_cities(id),
    city_version_id uuid NOT NULL,
    source_entry_id uuid NOT NULL,
    source_version_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    state varchar(16) NOT NULL DEFAULT 'OPEN'
        CHECK (state IN ('OPEN','CONSUMED','EXPIRED','CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- The purge deadline is fixed at creation (7 days by contract §3) and is never
    -- extended by a later transition: an abandoned draft cannot live forever.
    purge_after timestamptz NOT NULL,
    consumed_at timestamptz,
    cancelled_at timestamptz,
    cancelled_reason varchar(32),
    request_id uuid REFERENCES foundation.requests(id),
    CHECK (purge_after > created_at),
    -- `request_id` exists exactly for a CONSUMED draft: an OPEN, EXPIRED or
    -- CANCELLED draft was never converted, and a CONSUMED one always was.
    CHECK ((state = 'CONSUMED') = (request_id IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_at IS NOT NULL)),
    CHECK ((state = 'CANCELLED') = (cancelled_at IS NOT NULL)),
    CHECK ((state = 'CANCELLED') = (cancelled_reason IS NOT NULL)),
    CHECK (cancelled_reason IS NULL OR cancelled_reason IN (
        'CLIENT_DECLINED','DUPLICATE','UNREACHABLE','OUT_OF_SCOPE','SPAM','OTHER'
    )),
    -- Same-city immutable intake context, exactly as `requests` enforces it.
    FOREIGN KEY (city_id, city_version_id) REFERENCES foundation.service_city_versions(city_id, id)
);

-- The queue of one city: OPEN drafts, oldest first. This is the index the list
-- and the purge worker both walk.
CREATE INDEX intake_preliminary_requests_city_queue_idx
    ON foundation.intake_preliminary_requests(city_id, created_at, id) WHERE state='OPEN';
CREATE INDEX intake_preliminary_requests_purge_idx
    ON foundation.intake_preliminary_requests(purge_after) WHERE state IN ('OPEN','EXPIRED','CANCELLED');

CREATE FUNCTION foundation.intake_preliminary_requests_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id,NEW.city_id,NEW.city_version_id,NEW.source_entry_id,NEW.source_version_id,
               NEW.created_at,NEW.purge_after)
           IS DISTINCT FROM
           ROW(OLD.id,OLD.city_id,OLD.city_version_id,OLD.source_entry_id,OLD.source_version_id,
               OLD.created_at,OLD.purge_after) THEN
            RAISE EXCEPTION 'Preliminary intake identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state <> 'OPEN' THEN
            RAISE EXCEPTION 'Preliminary intake accepts one terminal transition' USING ERRCODE='23514';
        END IF;
        IF NEW.state = 'OPEN' THEN
            RAISE EXCEPTION 'Preliminary intake has no OPEN to OPEN transition' USING ERRCODE='23514';
        END IF;
        NEW.version := OLD.version + 1;
        NEW.updated_at := clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.state <> 'OPEN' OR NEW.version <> 1 THEN
        RAISE EXCEPTION 'Preliminary intake must be created OPEN at version 1' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_preliminary_requests_guard BEFORE INSERT OR UPDATE
    ON foundation.intake_preliminary_requests FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_preliminary_requests_guard();
CREATE TRIGGER intake_preliminary_requests_history BEFORE DELETE OR TRUNCATE
    ON foundation.intake_preliminary_requests FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 2. The encrypted draft and its deletable context (§3, O7).
-- ---------------------------------------------------------------------------
-- The payload row is the ONLY source of the wrapper: there is no managed key slot
-- for a preliminary, so nothing promises to delete an immutable slot. The row is
-- DELETED by the purge procedure, together with the context below.
CREATE TABLE foundation.intake_preliminary_payloads (
    preliminary_id uuid PRIMARY KEY REFERENCES foundation.intake_preliminary_requests(id),
    key_id varchar(64) NOT NULL
        CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context varchar(256) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 256),
    format_version integer NOT NULL CHECK (format_version > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The context that must outlive the readable payload and is deleted with it. The
-- F session is mandatory until the terminal purge: without it the conversion
-- could not re-check the live form basis, which is the whole point of keeping it.
CREATE TABLE foundation.intake_preliminary_contexts (
    preliminary_id uuid PRIMARY KEY REFERENCES foundation.intake_preliminary_requests(id),
    session_id uuid NOT NULL REFERENCES foundation.request_sessions(id),
    consent_id uuid NOT NULL REFERENCES foundation.consent_records(id),
    consent_document_version_id uuid NOT NULL,
    -- The exact publications the draft fixed at F time. A conversion admits only
    -- these, re-checked as READY; the list is data, not a filter expression.
    publication_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (cardinality(publication_ids) <= 16 AND array_position(publication_ids, NULL) IS NULL)
);

CREATE FUNCTION foundation.intake_preliminary_contexts_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Preliminary context is immutable' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_requests p
        JOIN foundation.request_sessions s ON s.id=NEW.session_id
        JOIN foundation.consent_records c ON c.id=NEW.consent_id AND c.session_id=s.id
        JOIN foundation.legal_documents d ON d.id=c.document_id AND d.current_version_id=c.document_version_id
        WHERE p.id=NEW.preliminary_id AND p.state='OPEN'
          AND s.intake_city_id=p.city_id AND s.intake_city_version_id=p.city_version_id
          AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
          AND c.document_version_id=NEW.consent_document_version_id AND c.action='GIVEN'
          AND c.source='FORM' AND c.purpose='REQUEST_PROCESSING'
          AND d.kind='CONSENT_FORM' AND d.purpose='REQUEST_PROCESSING'
          AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id)) THEN
        RAISE EXCEPTION 'Preliminary context requires the live form basis' USING ERRCODE='23514';
    END IF;
    IF (SELECT count(*) FROM foundation.file_publications p
        JOIN foundation.file_upload_intents i ON i.id=p.intent_id
        JOIN foundation.file_privacy_controls c ON c.intent_id=i.id
        JOIN foundation.file_sanitized_attempts a ON a.id=p.sanitized_attempt_id AND a.intent_id=i.id
        WHERE p.id=ANY(NEW.publication_ids) AND i.owner_request_session_id=NEW.session_id
          AND i.consent_record_id=NEW.consent_id AND i.consent_document_version_id=NEW.consent_document_version_id
          AND i.state='RESERVED' AND i.expires_at > clock_timestamp() AND i.policy_expires_at > clock_timestamp()
          AND c.delete_state='OPEN' AND c.access_epoch=1 AND a.state='VERIFIED'
          AND NOT EXISTS (SELECT FROM foundation.request_files rf WHERE rf.intent_id=i.id))
        <> cardinality(NEW.publication_ids) THEN
        RAISE EXCEPTION 'Preliminary context must fix distinct READY publications of its session'
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_preliminary_contexts_guard BEFORE INSERT OR UPDATE
    ON foundation.intake_preliminary_contexts FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_preliminary_contexts_guard();
CREATE INDEX intake_preliminary_contexts_publications_idx
    ON foundation.intake_preliminary_contexts USING gin (publication_ids);
CREATE TRIGGER intake_preliminary_contexts_history BEFORE TRUNCATE
    ON foundation.intake_preliminary_contexts FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.intake_preliminary_payloads_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_requests p
        WHERE p.id = NEW.preliminary_id AND p.state = 'OPEN') THEN
        RAISE EXCEPTION 'Preliminary payload requires an OPEN draft' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_preliminary_payloads_guard BEFORE INSERT
    ON foundation.intake_preliminary_payloads FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_preliminary_payloads_guard();
CREATE TRIGGER intake_preliminary_payloads_history BEFORE UPDATE OR TRUNCATE
    ON foundation.intake_preliminary_payloads FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 3. The code (§3, D11).
-- ---------------------------------------------------------------------------
-- One active code per preliminary, keyed digest only, with its own key id so a
-- rotation reads historical rows by the key that produced them.
CREATE TABLE foundation.intake_call_codes (
    id uuid PRIMARY KEY,
    preliminary_id uuid NOT NULL UNIQUE REFERENCES foundation.intake_preliminary_requests(id),
    code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32),
    code_key_id varchar(64) NOT NULL
        CHECK (code_key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','CANCELLED')),
    consumed_at timestamptz,
    consumed_by_request_id uuid REFERENCES foundation.requests(id),
    consumed_by_staff_id uuid REFERENCES foundation.staff(id),
    CHECK (expires_at > issued_at),
    CHECK ((state = 'CONSUMED') = (consumed_at IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_by_request_id IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_by_staff_id IS NOT NULL))
);
-- One live code per digest: the same HMAC cannot be two active codes at once,
-- and a rotated key still collides with its own historical rows.
CREATE UNIQUE INDEX intake_call_codes_hash_key ON foundation.intake_call_codes(code_hash)
    WHERE state IN ('ISSUED');
CREATE INDEX intake_call_codes_preliminary_idx ON foundation.intake_call_codes(preliminary_id, issued_at DESC);
CREATE INDEX intake_call_codes_due_idx ON foundation.intake_call_codes(expires_at, preliminary_id)
    WHERE state='ISSUED';

CREATE FUNCTION foundation.intake_call_codes_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id,NEW.preliminary_id,NEW.code_hash,NEW.code_key_id,NEW.issued_at,NEW.expires_at)
           IS DISTINCT FROM
           ROW(OLD.id,OLD.preliminary_id,OLD.code_hash,OLD.code_key_id,OLD.issued_at,OLD.expires_at) THEN
            RAISE EXCEPTION 'Call code identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state <> 'ISSUED' THEN
            RAISE EXCEPTION 'Call code accepts one terminal transition' USING ERRCODE='23514';
        END IF;
        IF NEW.state = 'ISSUED' THEN
            RAISE EXCEPTION 'Call code has no ISSUED to ISSUED transition' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.state <> 'ISSUED' THEN
        RAISE EXCEPTION 'Call code must be issued first' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_requests p
        WHERE p.id = NEW.preliminary_id AND p.state = 'OPEN') THEN
        RAISE EXCEPTION 'Call code requires an OPEN preliminary draft' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_call_codes_guard BEFORE INSERT OR UPDATE
    ON foundation.intake_call_codes FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_call_codes_guard();
CREATE TRIGGER intake_call_codes_history BEFORE DELETE OR TRUNCATE
    ON foundation.intake_call_codes FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 4. Throttle buckets (§3, O3).
-- ---------------------------------------------------------------------------
-- One row per (type, key, window). The four types are closed, and the increment
-- happens under a row lock in its OWN short transaction, so a refused match still
-- spends its attempt.
CREATE TABLE foundation.intake_call_throttle_buckets (
    bucket_type varchar(16) NOT NULL
        -- §4.3: the А3 invitation has its OWN issue and present limits, separate from
        -- the А1.2 code. Both are the same windowed counter, so they share this table
        -- and differ only by type — which means the CHECK must admit them.
        CHECK (bucket_type IN ('ISSUE_SOURCE','ISSUE_GLOBAL','MATCH_STAFF','MATCH_CITY',
            'INVITE_ISSUE','INVITE_REDEEM')),
    bucket_key varchar(160) NOT NULL CHECK (length(bucket_key) BETWEEN 1 AND 160),
    window_start timestamptz NOT NULL,
    window_length interval NOT NULL CHECK (window_length > interval '0'),
    counter integer NOT NULL DEFAULT 0 CHECK (counter >= 0),
    PRIMARY KEY (bucket_type, bucket_key, window_start)
);
CREATE FUNCTION foundation.intake_call_throttle_buckets_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF ROW(NEW.bucket_type,NEW.bucket_key,NEW.window_start,NEW.window_length)
       IS DISTINCT FROM
       ROW(OLD.bucket_type,OLD.bucket_key,OLD.window_start,OLD.window_length) THEN
        RAISE EXCEPTION 'Throttle bucket identity is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.counter < OLD.counter THEN
        RAISE EXCEPTION 'Throttle bucket counter cannot decrease' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER intake_call_throttle_buckets_guard BEFORE UPDATE
    ON foundation.intake_call_throttle_buckets FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_call_throttle_buckets_guard();
CREATE TRIGGER intake_call_throttle_buckets_history BEFORE DELETE OR TRUNCATE
    ON foundation.intake_call_throttle_buckets FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 5. The disclosure audit (§3, O3).
-- ---------------------------------------------------------------------------
-- Append-only and deliberately code-free and PII-free: it records WHO looked,
-- from which city, at which draft, and with what outcome. It counts no quota —
-- that lives in the buckets above.
CREATE TABLE foundation.intake_preliminary_match_attempts (
    id uuid PRIMARY KEY,
    staff_id uuid NOT NULL REFERENCES foundation.staff(id),
    city_id uuid NOT NULL REFERENCES foundation.service_cities(id),
    preliminary_id uuid REFERENCES foundation.intake_preliminary_requests(id),
    outcome varchar(16) NOT NULL CHECK (outcome IN ('FOUND','NOT_FOUND')),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((outcome = 'FOUND') = (preliminary_id IS NOT NULL))
);
CREATE INDEX intake_preliminary_match_attempts_staff_idx
    ON foundation.intake_preliminary_match_attempts(staff_id, occurred_at DESC);
CREATE TRIGGER intake_preliminary_match_attempts_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.intake_preliminary_match_attempts FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 6. The conversion edge (§3, «Файлы»).
-- ---------------------------------------------------------------------------
-- Append-only, only for a CONSUMED draft, and the target of the second
-- `request_files` edge. The receipt FK is composite, so a conversion cannot exist
-- without the command that performed it.
CREATE TABLE foundation.intake_preliminary_conversions (
    preliminary_id uuid PRIMARY KEY REFERENCES foundation.intake_preliminary_requests(id),
    request_id uuid NOT NULL UNIQUE REFERENCES foundation.requests(id),
    owner_session_id uuid NOT NULL REFERENCES foundation.request_sessions(id),
    event_id uuid NOT NULL UNIQUE,
    staff_id uuid NOT NULL REFERENCES foundation.staff(id),
    converted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (preliminary_id, request_id, owner_session_id),
    FOREIGN KEY (event_id, request_id)
        REFERENCES foundation.request_command_receipts(event_id, request_id)
        DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER intake_preliminary_conversions_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.intake_preliminary_conversions FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- The reciprocal guard of the edge: the conversion is deferred-safe only if the draft
-- it names is CONSUMED by THIS request, the one code of that draft was spent by the same
-- request and staff, and the owner session is the one the draft was created under. The
-- FK above proves the receipt; this proves the state that the receipt claims to have
-- produced (§3, D48: request first, then code and draft).
CREATE FUNCTION foundation.intake_preliminary_conversions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_requests p
        WHERE p.id = NEW.preliminary_id AND p.state = 'CONSUMED'
          AND p.request_id = NEW.request_id) THEN
        RAISE EXCEPTION 'Conversion requires a draft consumed by this request'
            USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_call_codes c
        WHERE c.preliminary_id = NEW.preliminary_id AND c.state = 'CONSUMED'
          AND c.consumed_by_request_id = NEW.request_id
          AND c.consumed_by_staff_id = NEW.staff_id) THEN
        RAISE EXCEPTION 'Conversion requires the code spent by the same request'
            USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_contexts x
        WHERE x.preliminary_id = NEW.preliminary_id AND x.session_id = NEW.owner_session_id) THEN
        RAISE EXCEPTION 'Conversion must name the owner session of the draft'
            USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.request_events e
        WHERE e.id=NEW.event_id AND e.request_id=NEW.request_id AND e.command='CreateRepair'
          AND e.actor_type='STAFF' AND e.actor_staff_id=NEW.staff_id
          AND e.details->>'p07_03'='PRELIMINARY_CONVERSION'
          AND e.details->>'preliminaryId'=NEW.preliminary_id::text) THEN
        RAISE EXCEPTION 'Conversion must name its own staff creation event' USING ERRCODE='23514';
    END IF;
    IF EXISTS (SELECT FROM foundation.intake_preliminary_contexts x
        CROSS JOIN LATERAL unnest(x.publication_ids) AS f(id)
        WHERE x.preliminary_id=NEW.preliminary_id
          AND NOT EXISTS (SELECT FROM foundation.request_files rf
            WHERE rf.preliminary_id=NEW.preliminary_id AND rf.request_id=NEW.request_id AND rf.file_id=f.id)) THEN
        RAISE EXCEPTION 'Conversion must carry every publication fixed by the draft' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER intake_preliminary_conversions_guard AFTER INSERT
    ON foundation.intake_preliminary_conversions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION foundation.intake_preliminary_conversions_guard();

-- The REVERSE direction of the same edge (§3, D48).
--
-- `intake_preliminary_conversions_guard` proves that an edge names a consumed draft and
-- a spent code. It says nothing about the opposite move: a draft or a code could be
-- driven to CONSUMED with NO conversion edge at all, because that guard only fires on
-- INSERT into the edge table. The draft would then look converted to every reader while
-- no request was ever created for it — the terminal state without its effect.
--
-- This is a DEFERRED constraint trigger for the same reason the edge guard is: the
-- conversion writes request, code and draft in one transaction, and only COMMIT knows
-- whether the whole set is there.
CREATE FUNCTION foundation.intake_preliminary_consumption_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE preliminary uuid;
BEGIN
    -- Only the OPEN -> CONSUMED transition is an effect that must be paired.
    IF TG_OP <> 'UPDATE' OR NEW.state <> 'CONSUMED' OR OLD.state = 'CONSUMED' THEN
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME = 'intake_preliminary_requests' THEN
        preliminary := NEW.id;
    ELSE
        preliminary := NEW.preliminary_id;
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_conversions v
        WHERE v.preliminary_id = preliminary) THEN
        RAISE EXCEPTION 'Consumed preliminary requires its conversion edge' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER intake_preliminary_requests_consumption_guard AFTER UPDATE
    ON foundation.intake_preliminary_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'CONSUMED')
    EXECUTE FUNCTION foundation.intake_preliminary_consumption_guard();
CREATE CONSTRAINT TRIGGER intake_call_codes_consumption_guard AFTER UPDATE
    ON foundation.intake_call_codes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'CONSUMED')
    EXECUTE FUNCTION foundation.intake_preliminary_consumption_guard();

-- ---------------------------------------------------------------------------
-- 7. The phone invitation of А3 (§4, D73).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.request_phone_link_challenges (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES foundation.requests(id),
    contact_revision_id uuid NOT NULL,
    staff_id uuid NOT NULL REFERENCES foundation.staff(id),
    -- The trusted reference of the conversation that justified the invitation.
    call_ref varchar(160) NOT NULL CHECK (length(call_ref) BETWEEN 1 AND 160),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    token_key_id varchar(64) NOT NULL
        CHECK (token_key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','REVOKED')),
    consumed_at timestamptz,
    consumed_event_id uuid REFERENCES foundation.request_events(id),
    consumed_endpoint_id uuid REFERENCES foundation.channel_endpoints(id),
    consumed_proof_id uuid REFERENCES foundation.channel_proofs(id),
    CHECK (expires_at > issued_at),
    CHECK ((state = 'CONSUMED') = (consumed_at IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_event_id IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_endpoint_id IS NOT NULL)),
    CHECK ((state = 'CONSUMED') = (consumed_proof_id IS NOT NULL)),
    UNIQUE (request_id, id),
    -- The invitation names an exact revision of THIS request: a later contact
    -- change must invalidate it rather than silently re-target it.
    FOREIGN KEY (request_id, contact_revision_id)
        REFERENCES foundation.request_contact_revisions(request_id, id)
);
CREATE UNIQUE INDEX request_phone_link_challenges_open_request_key
    ON foundation.request_phone_link_challenges(request_id) WHERE state='ISSUED';
CREATE INDEX request_phone_link_challenges_request_idx
    ON foundation.request_phone_link_challenges(request_id, issued_at DESC);
-- One binding event consumes at most ONE invitation (§4.7).
--
-- Without this, a second invitation could be marked CONSUMED against an ALREADY
-- existing, still lawful `BindPhoneRequestEndpoint` event. The reverse origin guard
-- would then see a well-formed chain, and a CLIENT_CONFIRMED row of a NEW revision
-- under that same event would reopen visibility for a request whose confirmation had
-- been superseded — exactly the resurrection §4.7 forbids. The event is the proof of
-- one binding, so it can close one invitation, once.
CREATE UNIQUE INDEX request_phone_link_challenges_consumed_event_key
    ON foundation.request_phone_link_challenges(consumed_event_id)
    WHERE consumed_event_id IS NOT NULL;

CREATE FUNCTION foundation.request_phone_link_challenges_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id,NEW.request_id,NEW.contact_revision_id,NEW.staff_id,NEW.call_ref,
               NEW.token_hash,NEW.token_key_id,NEW.issued_at,NEW.expires_at)
           IS DISTINCT FROM
           ROW(OLD.id,OLD.request_id,OLD.contact_revision_id,OLD.staff_id,OLD.call_ref,
               OLD.token_hash,OLD.token_key_id,OLD.issued_at,OLD.expires_at) THEN
            RAISE EXCEPTION 'Phone invitation identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state <> 'ISSUED' THEN
            RAISE EXCEPTION 'Phone invitation accepts one terminal transition' USING ERRCODE='23514';
        END IF;
        IF NEW.state = 'ISSUED' THEN
            RAISE EXCEPTION 'Phone invitation has no ISSUED to ISSUED transition' USING ERRCODE='23514';
        END IF;
        -- A consumed invitation must carry the whole chain it proved, otherwise the
        -- origin of the binding has nothing to be checked against (§4, D73).
        IF NEW.state = 'CONSUMED' THEN
            IF NEW.consumed_event_id IS NULL OR NEW.consumed_proof_id IS NULL
                OR NEW.consumed_endpoint_id IS NULL OR NEW.consumed_at IS NULL THEN
                RAISE EXCEPTION 'Consumed phone invitation requires its full chain'
                    USING ERRCODE='23514';
            END IF;
            -- A consumption is not a free-form reference to "some event": it must name
            -- the phone binding command of THIS request, committed by THIS endpoint.
            -- The reverse origin guard trusts a consumed invitation, so without this
            -- check any existing event of the request (a CreateRepair, a review step)
            -- could be cited as "the binding" and would authorise a new visibility edge.
            -- The real writer's command name is `BindPhoneRequestEndpoint`
            -- (`apps/api/src/requests/intake/preliminary.ts`, the C-command of D73).
            IF NOT EXISTS (SELECT FROM foundation.request_events e
                WHERE e.id = NEW.consumed_event_id AND e.request_id = NEW.request_id
                  AND e.command = 'BindPhoneRequestEndpoint' AND e.actor_type = 'C'
                  AND e.actor_channel_endpoint_id = NEW.consumed_endpoint_id) THEN
                RAISE EXCEPTION 'Consumed phone invitation requires its binding event'
                    USING ERRCODE='23514';
            END IF;
            IF NOT EXISTS (SELECT FROM foundation.requests q
                WHERE q.id = NEW.request_id AND q.current_contact_revision_id = NEW.contact_revision_id) THEN
                RAISE EXCEPTION 'Consumed phone invitation must match the current contact revision'
                    USING ERRCODE='23514';
            END IF;
            -- The CLIENT_CONFIRMED attestation of this revision is deliberately NOT
            -- required HERE. The writer consumes the invitation first and inserts the
            -- attestation after it, while the attestation's own BEFORE INSERT guard
            -- already requires the CONSUMED invitation with the very same event: a
            -- non-deferred requirement in both directions would make the two guards
            -- wait on each other on the legal path. The attestation is therefore proven
            -- in the DEFERRED `request_channel_origins_chain_guard`, which runs at
            -- COMMIT where every row of the chain is final.
        ELSIF NEW.consumed_event_id IS NOT NULL OR NEW.consumed_proof_id IS NOT NULL
            OR NEW.consumed_endpoint_id IS NOT NULL THEN
            RAISE EXCEPTION 'Revoked phone invitation keeps no consumption' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.state <> 'ISSUED' THEN
        RAISE EXCEPTION 'Phone invitation must be issued first' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_phone_link_challenges_guard BEFORE INSERT OR UPDATE
    ON foundation.request_phone_link_challenges FOR EACH ROW
    EXECUTE FUNCTION foundation.request_phone_link_challenges_guard();
CREATE TRIGGER request_phone_link_challenges_history BEFORE DELETE OR TRUNCATE
    ON foundation.request_phone_link_challenges FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 8. Contact attestations (§4, D49/D62).
-- ---------------------------------------------------------------------------
-- Three states, append-only, at most one row of each per revision. A staff entry
-- names its staff; a callback additionally names the conversation; a client
-- confirmation names NO staff and exactly one consumed invitation of this request.
CREATE TABLE foundation.request_contact_attestations (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL,
    contact_revision_id uuid NOT NULL,
    state varchar(32) NOT NULL
        CHECK (state IN ('MANAGER_ENTERED_UNVERIFIED','MANAGER_CONFIRMED_CALLBACK','CLIENT_CONFIRMED')),
    source varchar(16) NOT NULL CHECK (source IN ('STAFF','CHANNEL')),
    event_id uuid NOT NULL,
    staff_id uuid REFERENCES foundation.staff(id),
    call_ref varchar(160) CHECK (call_ref IS NULL OR length(call_ref) BETWEEN 1 AND 160),
    invitation_id uuid REFERENCES foundation.request_phone_link_challenges(id),
    proof_id uuid REFERENCES foundation.channel_proofs(id),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (event_id),
    UNIQUE (request_id, contact_revision_id, state),
    UNIQUE (id, request_id),
    FOREIGN KEY (request_id, contact_revision_id)
        REFERENCES foundation.request_contact_revisions(request_id, id),
    -- The attestation belongs to the very event that recorded it.
    FOREIGN KEY (event_id, request_id)
        REFERENCES foundation.request_command_receipts(event_id, request_id)
        DEFERRABLE INITIALLY DEFERRED,
    -- Three shapes and nothing between them.
    CHECK ((state = 'MANAGER_ENTERED_UNVERIFIED'
            AND source = 'STAFF' AND staff_id IS NOT NULL
            AND call_ref IS NULL AND invitation_id IS NULL AND proof_id IS NULL)
        OR (state = 'MANAGER_CONFIRMED_CALLBACK'
            AND source = 'STAFF' AND staff_id IS NOT NULL
            AND call_ref IS NOT NULL AND invitation_id IS NULL AND proof_id IS NULL)
        OR (state = 'CLIENT_CONFIRMED'
            AND source = 'CHANNEL' AND staff_id IS NULL
            AND call_ref IS NULL AND invitation_id IS NOT NULL AND proof_id IS NOT NULL))
);
CREATE TRIGGER request_contact_attestations_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.request_contact_attestations FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.request_contact_attestations_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE target record;
BEGIN
    SELECT q.current_contact_revision_id AS revision, q.row_version AS version
      INTO target FROM foundation.requests q WHERE q.id = NEW.request_id;
    IF NEW.state = 'MANAGER_ENTERED_UNVERIFIED' THEN
        -- Both 03 STAFF phone creation paths record the initial contact attestation.
        IF NOT EXISTS (SELECT FROM foundation.request_events e
            WHERE e.id = NEW.event_id AND e.request_id = NEW.request_id
              AND e.resulting_version = target.version
              AND e.command = 'CreateRepair' AND e.actor_type = 'STAFF'
              AND e.actor_staff_id = NEW.staff_id
              AND e.details->>'p07_03' IN ('PHONE_INTAKE','PRELIMINARY_CONVERSION')) THEN
            RAISE EXCEPTION 'Unverified entry requires its own staff phone intake' USING ERRCODE='23514';
        END IF;
        IF target.revision IS DISTINCT FROM NEW.contact_revision_id THEN
            RAISE EXCEPTION 'Unverified entry must name the current contact revision' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.state = 'MANAGER_CONFIRMED_CALLBACK' THEN
        IF NOT EXISTS (SELECT FROM foundation.request_events e
            WHERE e.id = NEW.event_id AND e.request_id = NEW.request_id
              AND e.resulting_version = target.version
              AND e.command = 'ConfirmPhoneCallback' AND e.actor_type = 'STAFF'
              AND e.actor_staff_id = NEW.staff_id) THEN
            RAISE EXCEPTION 'Callback attestation requires its own staff command' USING ERRCODE='23514';
        END IF;
        IF target.revision IS DISTINCT FROM NEW.contact_revision_id THEN
            RAISE EXCEPTION 'Callback attestation must name the current contact revision' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    -- CLIENT_CONFIRMED: the invitation must be a CONSUMED invitation of THIS
    -- request on THIS revision, spent by THIS event and THIS proof.
    IF target.revision IS DISTINCT FROM NEW.contact_revision_id THEN
        RAISE EXCEPTION 'Client confirmation must name the current contact revision' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.request_phone_link_challenges c
        WHERE c.id = NEW.invitation_id AND c.request_id = NEW.request_id
          AND c.contact_revision_id = NEW.contact_revision_id
          AND c.state = 'CONSUMED' AND c.consumed_event_id = NEW.event_id
          AND c.consumed_proof_id = NEW.proof_id) THEN
        RAISE EXCEPTION 'Client confirmation requires a consumed invitation of this request' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.request_events e
        WHERE e.id = NEW.event_id AND e.request_id = NEW.request_id
          AND e.resulting_version = target.version
          AND e.command = 'BindPhoneRequestEndpoint' AND e.actor_type = 'C') THEN
        RAISE EXCEPTION 'Client confirmation requires the binding command' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_contact_attestations_guard BEFORE INSERT
    ON foundation.request_contact_attestations FOR EACH ROW
    EXECUTE FUNCTION foundation.request_contact_attestations_guard();

-- ---------------------------------------------------------------------------
-- 9. The origin learns its event (§5, O8).
-- ---------------------------------------------------------------------------
-- Non-NULL is written ONLY by the А3 binding: that origin knows the event that
-- created it, so the reverse guard can be branch-specific by COLUMN instead of
-- guessing from "the request once had an invitation".
ALTER TABLE foundation.request_channel_origins ADD COLUMN created_event_id uuid;
-- DEFERRED on purpose: the binding writes its origin BEFORE the event that records it,
-- exactly as А1 does. A non-deferred foreign key would make the contract's own order
-- impossible and would tempt the writer into inventing the event first.
ALTER TABLE foundation.request_channel_origins
    ADD CONSTRAINT request_channel_origins_created_event_fkey
        FOREIGN KEY (created_event_id) REFERENCES foundation.request_events(id)
        DEFERRABLE INITIALLY DEFERRED;

-- 034 already installed `request_channel_origins_chain_guard` with the two reviewed
-- chains. 035 REPLACES its body rather than adding a second trigger on the same
-- table: the А3 origin additionally names the event that created it, and that fact
-- is the strongest form of the same question.
CREATE OR REPLACE FUNCTION foundation.request_channel_origins_chain_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.created_event_id IS NOT NULL THEN
        -- The origin written by `BindPhoneRequestEndpoint`: the invitation must be
        -- consumed by the SAME event, on the same proof and endpoint.
        --
        -- This branch is where the chain is proven CLOSED, and it has to be here: this
        -- trigger is DEFERRED, so at COMMIT the invitation, the attestation and the
        -- binding all exist. The invitation's own BEFORE UPDATE guard cannot demand the
        -- attestation — the writer consumes the invitation first and inserts the
        -- attestation afterwards, while the attestation's BEFORE INSERT guard already
        -- needs the consumed invitation — so a non-deferred pair of requirements would
        -- deadlock the legal path. The deferred point is the only place that can see
        -- the whole set without refusing it.
        IF NOT EXISTS (SELECT FROM foundation.request_phone_link_challenges c
            WHERE c.request_id = NEW.request_id AND c.state = 'CONSUMED'
              AND c.consumed_event_id = NEW.created_event_id
              AND c.consumed_proof_id = NEW.proof_id
              AND c.consumed_endpoint_id = NEW.endpoint_id) THEN
            RAISE EXCEPTION 'Origin with an event requires its consumed invitation' USING ERRCODE='23514';
        END IF;
        -- The cited event must BE the phone binding of this request and this endpoint:
        -- an origin that merely points at some event of the request would let any
        -- existing event (a review step, an unrelated command) justify a new visibility
        -- edge. This is the reverse check the invitation alone cannot make.
        IF NOT EXISTS (SELECT FROM foundation.request_events e
            WHERE e.id = NEW.created_event_id AND e.request_id = NEW.request_id
              AND e.command = 'BindPhoneRequestEndpoint' AND e.actor_type = 'C'
              AND e.actor_channel_endpoint_id = NEW.endpoint_id) THEN
            RAISE EXCEPTION 'Origin event is not the phone binding of this endpoint'
                USING ERRCODE='23514';
        END IF;
        -- The client confirmation must be the one THIS chain produced: its event, its
        -- proof and the CONSUMED invitation above, on the CURRENT contact revision. A
        -- confirmation of an older revision no longer opens the request, and a
        -- confirmation of another event/proof was never this origin's evidence, so
        -- neither may open an origin row. The invitation is joined rather than matched
        -- by "some consumed invitation of the request": the history read trusts this
        -- origin's single chain, so the guard must name the same rows it will trust.
        IF NOT EXISTS (SELECT FROM foundation.request_contact_attestations a
            JOIN foundation.request_phone_link_challenges c ON c.id = a.invitation_id
            JOIN foundation.requests q ON q.id = NEW.request_id
            WHERE a.request_id = NEW.request_id
              AND a.contact_revision_id = q.current_contact_revision_id
              AND a.state = 'CLIENT_CONFIRMED' AND a.source = 'CHANNEL'
              AND a.event_id = NEW.created_event_id AND a.proof_id = NEW.proof_id
              AND c.request_id = NEW.request_id AND c.state = 'CONSUMED'
              AND c.consumed_event_id = NEW.created_event_id
              AND c.consumed_proof_id = NEW.proof_id
              AND c.consumed_endpoint_id = NEW.endpoint_id) THEN
            RAISE EXCEPTION 'Origin with an event requires the client confirmation of its revision'
                USING ERRCODE='23514';
        END IF;
        -- The proof the chain cites must be the CONSUMED proof of THIS endpoint and
        -- THIS connection. An origin that borrows a proof of another connection still
        -- names its own endpoint, so the invitation check above would not notice, while
        -- the history read would treat the borrowed proof as the evidence of access.
        IF NOT EXISTS (SELECT FROM foundation.channel_proofs p
            WHERE p.id = NEW.proof_id AND p.endpoint_id = NEW.endpoint_id
              AND p.connection_id = NEW.connection_id AND p.state = 'CONSUMED'
              AND p.consumed_by_request_id = NEW.request_id) THEN
            RAISE EXCEPTION 'Origin proof is not the consumed proof of its endpoint and connection'
                USING ERRCODE='23514';
        END IF;
        -- The named binding must be the LIVE binding of exactly this endpoint and
        -- exactly this identity: an origin that borrows another endpoint's binding (or
        -- an identity it never bound) is not a visibility basis.
        IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
            WHERE b.id = NEW.binding_id AND b.endpoint_id = NEW.endpoint_id
              AND b.identity_id = NEW.identity_id AND b.state = 'ACTIVE') THEN
            RAISE EXCEPTION 'Origin binding must be the live binding of its endpoint and identity'
                USING ERRCODE='23514';
        END IF;
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT FROM foundation.request_events e
        WHERE e.request_id = NEW.request_id AND e.command = 'CreateRepair'
          AND e.actor_type = 'C' AND e.actor_channel_endpoint_id = NEW.endpoint_id) THEN
        RETURN NULL;
    END IF;
    IF EXISTS (SELECT FROM foundation.channel_link_completions cmp
        JOIN foundation.channel_link_challenges c ON c.id = cmp.challenge_id
        WHERE cmp.request_id = NEW.request_id AND cmp.endpoint_id = NEW.endpoint_id
          AND cmp.proof_id = NEW.proof_id AND cmp.binding_id = NEW.binding_id
          AND cmp.consent_id = NEW.consent_id
          AND c.state = 'CONFIRMED' AND c.request_id = NEW.request_id) THEN
        RETURN NULL;
    END IF;
    -- §5: exactly THREE chains produce a new origin row, and none of them is
    -- "this request happens not to have a challenge". The earlier revision of this
    -- body ended with `IF NOT EXISTS (challenge) THEN RETURN NULL`, justified as
    -- preserving the accepted P07-01 rows. That justification does not hold: this is
    -- an AFTER INSERT trigger, so it never re-examines a row inserted before the
    -- migration. Its only real effect was to admit a NEW origin that names no chain
    -- at all, which is precisely what the guard exists to refuse.
    RAISE EXCEPTION 'Channel origin has no reviewed chain' USING ERRCODE='23514';
END $$;

-- ---------------------------------------------------------------------------
-- 10. The command journal of the queue (§3, O3).
-- ---------------------------------------------------------------------------
-- Commands of the queue have no `request_event`: a draft has no request yet, and
-- a cancellation of an OPEN draft never will. Their receipt and their audit are
-- this ONE append-only row, grouped by trusted actor, operation and key.
CREATE TABLE foundation.intake_call_operations (
    id uuid PRIMARY KEY,
    preliminary_id uuid REFERENCES foundation.intake_preliminary_requests(id),
    operation varchar(32) NOT NULL
        CHECK (operation IN ('CREATE','ISSUE_CODE','MATCH','CANCEL','REDEEM','PURGE','EXPIRE',
                             'ISSUE_INVITATION','CANCEL_INVITATION','CONFIRM_CALLBACK')),
    actor_scope varchar(160) NOT NULL,
    actor_id varchar(160) NOT NULL,
    idempotency_key uuid NOT NULL,
    key_id varchar(64) NOT NULL
        CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    outcome varchar(32) NOT NULL,
    request_id uuid REFERENCES foundation.requests(id),
    invitation_id uuid,
    reason varchar(32),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (actor_scope, operation, idempotency_key),
    FOREIGN KEY (request_id, invitation_id)
        REFERENCES foundation.request_phone_link_challenges(request_id, id),
    CHECK ((operation IN ('ISSUE_INVITATION','CANCEL_INVITATION')) = (invitation_id IS NOT NULL)),
    CHECK (invitation_id IS NULL OR request_id IS NOT NULL)
);
CREATE INDEX intake_call_operations_preliminary_idx
    ON foundation.intake_call_operations(preliminary_id, occurred_at DESC);
CREATE TRIGGER intake_call_operations_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.intake_call_operations FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 11. `request_files`: two mutually exclusive submission edges (§3, «Файлы»).
-- ---------------------------------------------------------------------------
-- The P05 edge `(request_id, owner_session_id)` cannot describe a row of a CONVERTED
-- preliminary: such a request has no F submit of its own, because the form session that
-- owned the draft never submitted THIS request. The second edge names the conversion
-- instead.
--
-- `f_owner_session_id` is a STORED generated selector, so the two composite keys are
-- mutually exclusive under MATCH SIMPLE: exactly one of them is non-NULL on any row.
-- That keeps the original `owner_session_id` NOT NULL and keeps the original FK
-- enforceable, instead of inventing an artificial `request_session_submits` edge.
ALTER TABLE foundation.request_files ADD COLUMN preliminary_id uuid;
ALTER TABLE foundation.request_files ADD COLUMN f_owner_session_id uuid
    GENERATED ALWAYS AS (CASE WHEN preliminary_id IS NULL THEN owner_session_id ELSE NULL END) STORED;
ALTER TABLE foundation.request_files
    DROP CONSTRAINT request_files_request_id_owner_session_id_fkey;
ALTER TABLE foundation.request_files
    ADD CONSTRAINT request_files_form_submit_fkey
        FOREIGN KEY (request_id, f_owner_session_id)
        REFERENCES foundation.request_session_submits(request_id, session_id)
        ON DELETE RESTRICT;
ALTER TABLE foundation.request_files
    ADD CONSTRAINT request_files_preliminary_conversion_fkey
        FOREIGN KEY (preliminary_id, request_id, owner_session_id)
        REFERENCES foundation.intake_preliminary_conversions(preliminary_id, request_id, owner_session_id)
        ON DELETE RESTRICT;

-- The conversion edge is written by the conversion itself, so a row that claims one
-- must find a real CONSUMED draft of this very request behind it.
CREATE FUNCTION foundation.request_files_preliminary_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.preliminary_id IS NOT NULL THEN
        IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_requests p
            JOIN foundation.intake_preliminary_contexts x ON x.preliminary_id=p.id
            WHERE p.id = NEW.preliminary_id AND p.state = 'CONSUMED'
              AND p.request_id = NEW.request_id AND x.session_id=NEW.owner_session_id
              AND NEW.file_id=ANY(x.publication_ids)) THEN
            RAISE EXCEPTION 'File edge requires a publication fixed by this converted preliminary'
                USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_files_preliminary_guard BEFORE INSERT
    ON foundation.request_files FOR EACH ROW
    EXECUTE FUNCTION foundation.request_files_preliminary_guard();

-- The runtime may now name the conversion on a file row. `f_owner_session_id` is
-- generated, so it is never written and needs no grant; `preliminary_id` is the one
-- caller-supplied column the second edge adds.
GRANT SELECT(preliminary_id), INSERT(preliminary_id)
    ON foundation.request_files TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 12. The catalogue entry and the derived-only storage ban (§3, O4).
-- ---------------------------------------------------------------------------
-- The code is CITY-scoped in the dictionary, but a STORED grant of it is
-- forbidden: the effective grant is derived from the live MANAGER role and the
-- active city assignment. Both the catalogue row and the ban are here so that a
-- migrator, a fixture and a role editor all fail the same way.
INSERT INTO foundation.permissions (code, module, description, protected, active)
    VALUES ('requests.preliminary.read', 'requests',
            'Единая очередь предварительных обращений города', false, true)
    ON CONFLICT (code) DO UPDATE SET module = EXCLUDED.module,
        description = EXCLUDED.description, protected = EXCLUDED.protected, active = EXCLUDED.active;

CREATE FUNCTION foundation.request_role_permissions_derived_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.permission_code = 'requests.preliminary.read' THEN
        RAISE EXCEPTION 'requests.preliminary.read is derived from the live role and cannot be stored'
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_role_permissions_derived_only_guard BEFORE INSERT OR UPDATE
    ON foundation.role_permissions FOR EACH ROW
    EXECUTE FUNCTION foundation.request_role_permissions_derived_only_guard();

-- ---------------------------------------------------------------------------
-- 13. The deferred effect guard: the two new commands of 03b.
-- ---------------------------------------------------------------------------
-- Patched into the SAME body as 034 (which is 032 plus the 03a branch). The two
-- branches stand BEFORE the closing phone fallback and reject stray phone effects
-- themselves.
CREATE OR REPLACE FUNCTION foundation.request_effect_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    receipt record;
    state record;
    preference_mode varchar(16);
BEGIN
    SELECT r.version,r.resulting_status,r.audit_id,r.outbox_id INTO receipt
      FROM foundation.request_command_receipts r WHERE r.event_id=NEW.id AND r.request_id=NEW.request_id;
    SELECT q.type,q.status,q.row_version,q.current_contact_revision_id,q.current_preference_revision_id,
      q.current_address_revision_id,q.current_appliance_revision_id,q.current_assessment_id INTO state
      FROM foundation.requests q WHERE q.id=NEW.request_id;
    IF receipt.version IS DISTINCT FROM NEW.resulting_version OR state.row_version IS DISTINCT FROM NEW.resulting_version
        OR receipt.resulting_status IS DISTINCT FROM state.status OR NEW.details->>'status' IS DISTINCT FROM state.status
        OR NEW.command IS DISTINCT FROM NEW.operation OR NEW.principal IS DISTINCT FROM
            (CASE NEW.actor_type WHEN 'F' THEN 'F:'||NEW.actor_session_id::text
                WHEN 'C' THEN 'C:'||NEW.actor_channel_endpoint_id::text
                ELSE 'STAFF:'||NEW.actor_staff_id::text END)
        OR NOT ((NEW.actor_type='F' AND NEW.actor_session_id IS NOT NULL AND NEW.actor_staff_id IS NULL
                AND NEW.actor_channel_endpoint_id IS NULL
                AND NEW.command IN ('CreateCallback','CreateRepair','ChooseCallback','WithdrawPhonePermission',
                    'CancelRequest','CompleteChannelLink'))
             OR (NEW.actor_type='STAFF' AND NEW.actor_staff_id IS NOT NULL AND NEW.actor_session_id IS NULL
                AND NEW.actor_channel_endpoint_id IS NULL
                AND NEW.command IN ('CreateCallback','CreateRepair','StartReview','ConvertCallback','ChangeDetails',
                    'RecordCoverageAssessment','ChangeContact','ReadyForDispatch','WithdrawPhonePermission','CancelRequest',
                    'ConfirmPhoneCallback'))
             OR (NEW.actor_type='C' AND NEW.actor_channel_endpoint_id IS NOT NULL AND NEW.actor_session_id IS NULL
                AND NEW.actor_staff_id IS NULL AND NEW.command IN ('CreateRepair','BindPhoneRequestEndpoint'))) THEN
        RAISE EXCEPTION 'Incomplete request effect' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.audit_logs a WHERE a.id=receipt.audit_id AND a.operation=NEW.command
        AND a.correlation_id=NEW.correlation_id AND a.details->>'requestId'=NEW.request_id::text)
        OR NOT EXISTS (SELECT FROM foundation.outbox_events o WHERE o.id=receipt.outbox_id AND o.event_id=NEW.id
        AND o.event_type=CASE NEW.command WHEN 'CreateCallback' THEN 'REQUEST_CALLBACK_INTENT'
            WHEN 'ReadyForDispatch' THEN 'REQUEST_READY_FOR_ASSIGNMENT' ELSE 'REQUEST_EFFECT_RECORDED' END
        AND o.payload->>'requestId'=NEW.request_id::text AND o.payload->>'version'=NEW.resulting_version::text) THEN
        RAISE EXCEPTION 'Incomplete request audit or outbox' USING ERRCODE='23514';
    END IF;
    IF NEW.command IN ('CreateCallback','CreateRepair') THEN
        IF NEW.resulting_version<>1 OR state.current_contact_revision_id IS NULL OR state.current_preference_revision_id IS NULL
            OR NOT EXISTS (SELECT FROM foundation.request_intake_provenance p WHERE p.request_id=NEW.request_id) OR
            (NEW.command='CreateCallback' AND (state.type<>'CALLBACK' OR state.status<>'CALLBACK_REQUIRED'
                OR state.current_address_revision_id IS NOT NULL OR state.current_appliance_revision_id IS NOT NULL)) OR
            (NEW.command='CreateRepair' AND (state.type<>'REPAIR' OR state.current_address_revision_id IS NULL
                OR state.current_appliance_revision_id IS NULL)) THEN
            RAISE EXCEPTION 'Incomplete request intake' USING ERRCODE='23514';
        END IF;
        IF NEW.actor_type='F' THEN
            IF NOT EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.event_id=NEW.id
                AND s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id)
                OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
                RAISE EXCEPTION 'Incomplete form submit' USING ERRCODE='23514';
            END IF;
        ELSIF NEW.actor_type='C' THEN
            IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
                    JOIN foundation.consent_records c ON c.id=o.consent_id
                WHERE o.request_id=NEW.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id
                  AND c.source='CHANNEL' AND c.channel_endpoint_id=NEW.actor_channel_endpoint_id
                  AND c.action='GIVEN' AND NOT EXISTS (
                      SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id))
                OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id)
                OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
                RAISE EXCEPTION 'Incomplete channel submit' USING ERRCODE='23514';
            END IF;
        ELSE
            IF NOT EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id
                AND e.purpose='MANUAL_INTAKE' AND e.staff_id=NEW.actor_staff_id)
                OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id) THEN
                RAISE EXCEPTION 'Incomplete manual submit' USING ERRCODE='23514';
            END IF;
        END IF;
    END IF;
    IF NEW.actor_type='F' AND NEW.command IN ('WithdrawPhonePermission','CancelRequest') THEN
        IF NOT EXISTS (SELECT FROM foundation.request_session_submits s
            JOIN foundation.request_events e ON (e.id,e.request_id)=(s.event_id,s.request_id)
            WHERE s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id
              AND e.actor_type='F' AND e.actor_session_id=NEW.actor_session_id
              AND e.command=s.submit_command) THEN
            RAISE EXCEPTION 'Incomplete form submit for a follow-up command' USING ERRCODE='23514';
        END IF;
    END IF;
    IF NEW.actor_type='C' THEN
        IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
            JOIN foundation.channel_endpoints e ON e.id = o.endpoint_id
            JOIN foundation.channel_connections c ON c.id = e.connection_id
            WHERE o.request_id = NEW.request_id AND o.endpoint_id = NEW.actor_channel_endpoint_id
              AND o.provider = c.provider) THEN
            RAISE EXCEPTION 'Channel origin platform mismatch' USING ERRCODE='23514';
        END IF;
    END IF;
    SELECT pr.contact_mode INTO preference_mode FROM foundation.request_preference_revisions pr
      WHERE pr.id=state.current_preference_revision_id;
    IF NEW.details->>'p07_03' IN ('PHONE_INTAKE','PRELIMINARY_CONVERSION') AND
       (NEW.command <> 'CreateRepair' OR NEW.actor_type <> 'STAFF' OR state.status <> 'NEW'
        OR preference_mode IS DISTINCT FROM 'PHONE'
        OR NOT EXISTS (SELECT FROM foundation.request_contact_attestations a
            WHERE a.event_id=NEW.id AND a.request_id=NEW.request_id
              AND a.contact_revision_id=state.current_contact_revision_id
              AND a.state='MANAGER_ENTERED_UNVERIFIED' AND a.staff_id=NEW.actor_staff_id)) THEN
        RAISE EXCEPTION 'Incomplete phone intake attestation' USING ERRCODE='23514';
    END IF;
    IF NEW.details->>'p07_03' = 'PRELIMINARY_CONVERSION'
        AND NOT EXISTS (SELECT FROM foundation.intake_preliminary_conversions v
            WHERE v.event_id=NEW.id AND v.request_id=NEW.request_id AND v.staff_id=NEW.actor_staff_id
              AND v.preliminary_id::text=NEW.details->>'preliminaryId') THEN
        RAISE EXCEPTION 'Incomplete preliminary conversion edge' USING ERRCODE='23514';
    END IF;
    IF NEW.command='CreateCallback' THEN
        IF preference_mode IS DISTINCT FROM 'PHONE'
            OR EXISTS (SELECT FROM foundation.request_channel_choices c WHERE c.request_id=NEW.request_id)
            OR (SELECT count(*) FROM foundation.phone_permission_events p
                WHERE p.event_id=NEW.id AND p.request_id=NEW.request_id AND p.action='GIVEN'
                  AND p.contact_revision_id=state.current_contact_revision_id)<>1 THEN
            RAISE EXCEPTION 'Incomplete phone permission for a callback request' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='CreateRepair' THEN
        IF NEW.actor_type='STAFF' AND state.status='NEW' AND preference_mode='PHONE' THEN
            IF EXISTS (SELECT FROM foundation.request_channel_choices c WHERE c.request_id=NEW.request_id)
                OR (SELECT count(*) FROM foundation.phone_permission_events p
                    WHERE p.event_id=NEW.id AND p.request_id=NEW.request_id AND p.action='GIVEN'
                      AND p.contact_revision_id=state.current_contact_revision_id)<>1 THEN
                RAISE EXCEPTION 'Incomplete phone permission for a call repair' USING ERRCODE='23514';
            END IF;
        ELSIF NEW.actor_type IN ('F','STAFF')
            AND state.status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK') AND preference_mode='MESSENGER' THEN
            IF EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
                OR (SELECT count(*) FROM foundation.request_channel_choices c
                    WHERE c.request_id=NEW.request_id
                      AND ((state.status='WAITING_TELEGRAM_LINK' AND c.provider='TG')
                        OR (state.status='WAITING_CHANNEL_LINK' AND c.provider IN ('VK','MAX'))))<>1 THEN
                RAISE EXCEPTION 'Incomplete channel intake for a repair' USING ERRCODE='23514';
            END IF;
        ELSIF NEW.actor_type='C' AND state.type='REPAIR' AND state.status='NEW' AND preference_mode='MESSENGER' THEN
            IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
                    JOIN foundation.channel_proofs     proof    ON proof.id = o.proof_id
                    JOIN foundation.channel_endpoints  ep       ON ep.id = o.endpoint_id
                    JOIN foundation.endpoint_bindings  binding  ON binding.id = o.binding_id
                    JOIN foundation.consent_records    consent  ON consent.id = o.consent_id
                    JOIN foundation.channel_connections conn    ON conn.id = o.connection_id
                    JOIN foundation.legal_documents     doc      ON doc.id = consent.document_id
                    WHERE o.request_id = NEW.request_id
                      AND o.endpoint_id = NEW.actor_channel_endpoint_id
                      AND proof.consumed_by_request_id = NEW.request_id
                      AND proof.state = 'CONSUMED'
                      AND proof.endpoint_id = o.endpoint_id
                      AND proof.connection_id = o.connection_id
                      AND ep.connection_id = conn.id
                      AND o.provider = conn.provider
                      AND o.created_event_id IS NULL
                      AND (
                          EXISTS (SELECT FROM foundation.phone_identity_numbers n
                                  WHERE n.identity_id = o.identity_id
                                    AND n.number_digest = proof.number_digest
                                    AND n.valid_to IS NULL)
                          OR (
                              NOT EXISTS (SELECT FROM foundation.phone_identity_numbers n
                                          WHERE n.identity_id = o.identity_id
                                            AND n.valid_to IS NULL)
                              AND EXISTS (SELECT FROM foundation.identity_continuations decision
                                          WHERE decision.outcome = 'ISOLATED'
                                            AND decision.isolated_binding_id = o.binding_id
                                            AND decision.endpoint_id = o.endpoint_id
                                            AND decision.created_identity_id = o.identity_id
                                            AND decision.number_digest = proof.number_digest)
                          )
                      )
                      AND binding.endpoint_id = o.endpoint_id
                      AND binding.identity_id = o.identity_id
                      AND binding.state = 'ACTIVE'
                      AND consent.channel_endpoint_id = o.endpoint_id
                      AND consent.source = 'CHANNEL' AND consent.action = 'GIVEN'
                      AND consent.purpose = 'REQUEST_PROCESSING'
                      AND doc.purpose = 'REQUEST_PROCESSING' AND doc.kind = 'CONSENT_FORM'
                      AND doc.current_version_id = consent.document_version_id
                      AND NOT EXISTS (SELECT FROM foundation.consent_records rev WHERE rev.supersedes_id = consent.id))
                OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
                OR EXISTS (SELECT FROM foundation.request_channel_choices c WHERE c.request_id=NEW.request_id)
                OR (SELECT count(*) FROM foundation.request_call_policies p
                    WHERE p.request_id=NEW.request_id) <> 1 THEN
                RAISE EXCEPTION 'Incomplete channel intake for a customer repair' USING ERRCODE='23514';
            END IF;
        ELSE
            RAISE EXCEPTION 'Repair intake matches no reviewed form' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='ChooseCallback' THEN
        IF state.type<>'REPAIR' OR state.status<>'CALLBACK_REQUIRED'
            OR (SELECT count(*) FROM foundation.request_preference_revisions pr
                WHERE pr.request_id=NEW.request_id AND pr.revision=NEW.resulting_version
                  AND pr.contact_mode='PHONE' AND pr.id=state.current_preference_revision_id)<>1
            OR (SELECT pr.contact_mode FROM foundation.request_preference_revisions pr
                WHERE pr.request_id=NEW.request_id AND pr.revision<NEW.resulting_version
                ORDER BY pr.revision DESC LIMIT 1) IS DISTINCT FROM 'MESSENGER'
            OR (SELECT pr.contact_mode FROM foundation.request_preference_revisions pr
                WHERE pr.request_id=NEW.request_id AND pr.revision=1) IS DISTINCT FROM 'MESSENGER'
            OR NOT EXISTS (SELECT FROM foundation.request_preference_revisions cur
                JOIN LATERAL (SELECT prev.urgency,prev.preferred_windows
                    FROM foundation.request_preference_revisions prev
                    WHERE prev.request_id=cur.request_id AND prev.revision<cur.revision
                    ORDER BY prev.revision DESC LIMIT 1) prev ON true
                WHERE cur.request_id=NEW.request_id AND cur.revision=NEW.resulting_version
                  AND cur.contact_mode='PHONE'
                  AND cur.urgency IS NOT DISTINCT FROM prev.urgency
                  AND cur.preferred_windows IS NOT DISTINCT FROM prev.preferred_windows)
            OR state.current_contact_revision_id IS DISTINCT FROM (SELECT cr.id
                FROM foundation.request_contact_revisions cr
                WHERE cr.request_id=NEW.request_id AND cr.revision<NEW.resulting_version
                ORDER BY cr.revision DESC LIMIT 1)
            OR NOT EXISTS (SELECT FROM foundation.request_events e
                JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id)=(e.id,e.request_id)
                WHERE e.request_id=NEW.request_id AND e.resulting_version=NEW.resulting_version-1
                  AND r.resulting_status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK'))
            OR NOT EXISTS (SELECT FROM foundation.request_events o
                JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id)=(o.id,o.request_id)
                WHERE o.request_id=NEW.request_id AND o.resulting_version=1 AND o.command='CreateRepair'
                  AND o.actor_type='F' AND o.actor_session_id=NEW.actor_session_id
                  AND EXISTS (SELECT FROM foundation.request_session_submits s
                      WHERE s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id
                        AND s.event_id=o.id AND s.submit_command='CreateRepair')
                  AND ((r.resulting_status='WAITING_TELEGRAM_LINK'
                        AND EXISTS (SELECT FROM foundation.request_channel_choices c
                            WHERE c.request_id=NEW.request_id AND c.provider='TG'))
                    OR (r.resulting_status='WAITING_CHANNEL_LINK'
                        AND EXISTS (SELECT FROM foundation.request_channel_choices c
                            WHERE c.request_id=NEW.request_id AND c.provider IN ('VK','MAX')))))
            OR (SELECT count(*) FROM foundation.phone_permission_events p
                WHERE p.event_id=NEW.id AND p.request_id=NEW.request_id AND p.action='GIVEN'
                  AND p.contact_revision_id=state.current_contact_revision_id)<>1 THEN
            RAISE EXCEPTION 'Incomplete callback switch' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='WithdrawPhonePermission' THEN
        IF (SELECT count(*) FROM foundation.phone_permission_events p
            WHERE p.event_id=NEW.id AND p.request_id=NEW.request_id AND p.action='REVOKED')<>1 THEN
            RAISE EXCEPTION 'Incomplete phone withdrawal' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='CompleteChannelLink' THEN
        IF NEW.actor_type<>'F' OR NEW.actor_session_id IS NULL
            OR NEW.details->>'status' IS DISTINCT FROM 'MANAGER_REVIEW'
            OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
            OR NOT EXISTS (SELECT FROM foundation.request_events e
                JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id)=(e.id,e.request_id)
                WHERE e.request_id=NEW.request_id AND e.resulting_version=NEW.resulting_version-1
                  AND r.resulting_status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK'))
            OR NOT EXISTS (SELECT FROM foundation.channel_link_challenges ch
                JOIN foundation.channel_link_completions cmp
                  ON cmp.challenge_id=ch.id AND cmp.request_id=ch.request_id
                     AND cmp.event_id=NEW.id
                     -- The completion must describe the SAME candidate the link fixed,
                     -- otherwise a second endpoint could ride on this transition.
                     AND cmp.endpoint_id=ch.candidate_endpoint_id
                     AND cmp.proof_id=ch.candidate_proof_id
                JOIN foundation.request_channel_origins o
                  ON o.request_id=ch.request_id AND o.endpoint_id=ch.candidate_endpoint_id
                     AND o.proof_id=ch.candidate_proof_id
                     AND o.binding_id=cmp.binding_id
                     AND o.consent_id=cmp.consent_id
                     -- The origin must describe the SAME connection and provider the
                     -- link was issued for; a provider switch is not a confirmation.
                     AND o.connection_id=ch.connection_id
                     AND o.provider=ch.provider
                     AND o.created_event_id IS NULL
                JOIN foundation.channel_proofs proof
                  ON proof.id=o.proof_id AND proof.endpoint_id=o.endpoint_id
                     AND proof.connection_id=o.connection_id
                     AND proof.state='CONSUMED'
                     AND proof.consumed_by_request_id=NEW.request_id
                     -- The admitted number is the one the candidate was fixed on.
                     AND proof.number_digest=ch.candidate_digest
                JOIN foundation.endpoint_bindings binding
                  ON binding.id=o.binding_id AND binding.endpoint_id=o.endpoint_id
                     AND binding.identity_id=o.identity_id AND binding.state='ACTIVE'
                JOIN foundation.consent_records cr
                  ON cr.id=o.consent_id AND cr.channel_endpoint_id=o.endpoint_id
                JOIN foundation.legal_documents doc
                  ON doc.id=cr.document_id AND doc.current_version_id=cr.document_version_id
                WHERE ch.request_id=NEW.request_id
                  AND ch.state='CONFIRMED' AND ch.consumed_event_id=NEW.id
                  AND ch.session_id=NEW.actor_session_id
                  AND ch.candidate_endpoint_id=o.endpoint_id
                  AND ch.candidate_proof_id=proof.id
                  AND cr.source='CHANNEL' AND cr.action='GIVEN'
                  AND cr.purpose='REQUEST_PROCESSING'
                  AND doc.kind='CONSENT_FORM'
                  AND NOT EXISTS (SELECT FROM foundation.consent_records r2 WHERE r2.supersedes_id=cr.id)
                  AND (EXISTS (SELECT FROM foundation.phone_identity_numbers n
                          WHERE n.identity_id=o.identity_id
                            AND n.number_digest=proof.number_digest AND n.valid_to IS NULL)
                    OR (NOT EXISTS (SELECT FROM foundation.phone_identity_numbers n
                            WHERE n.identity_id=o.identity_id AND n.valid_to IS NULL)
                        AND EXISTS (SELECT FROM foundation.identity_continuations d
                            WHERE d.outcome='ISOLATED' AND d.isolated_binding_id=o.binding_id
                              AND d.endpoint_id=o.endpoint_id AND d.created_identity_id=o.identity_id
                              AND d.number_digest=proof.number_digest)))) THEN
            RAISE EXCEPTION 'Incomplete channel link completion' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='ConfirmPhoneCallback' THEN
        -- STAFF, non-terminal → SAME, proven by the previous receipt.
        IF NEW.actor_type<>'STAFF' OR NEW.actor_staff_id IS NULL
            OR NOT EXISTS (SELECT FROM foundation.request_contact_revisions c
                WHERE c.id=state.current_contact_revision_id AND c.request_id=NEW.request_id
                  AND c.mode='PHONE')
            OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
            OR NOT EXISTS (SELECT FROM foundation.request_events e
                JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id)=(e.id,e.request_id)
                WHERE e.request_id=NEW.request_id AND e.resulting_version=NEW.resulting_version-1
                  AND r.resulting_status=NEW.details->>'status'
                  AND r.resulting_status NOT IN ('CLOSED','CANCELLED'))
            OR NOT EXISTS (SELECT FROM foundation.request_contact_attestations a
                WHERE a.event_id=NEW.id AND a.request_id=NEW.request_id
                  AND a.contact_revision_id=state.current_contact_revision_id
                  AND a.state='MANAGER_CONFIRMED_CALLBACK'
                  AND a.staff_id=NEW.actor_staff_id AND a.call_ref IS NOT NULL) THEN
            RAISE EXCEPTION 'Incomplete staff callback attestation' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.command='BindPhoneRequestEndpoint' THEN
        -- C, non-terminal → SAME: the full chain invitation → proof → attestation
        -- → origin → live consent, all bound to THIS event.
        IF NEW.actor_type<>'C' OR NEW.actor_channel_endpoint_id IS NULL
            OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
            OR NOT EXISTS (SELECT FROM foundation.request_events e
                JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id)=(e.id,e.request_id)
                WHERE e.request_id=NEW.request_id AND e.resulting_version=NEW.resulting_version-1
                  AND r.resulting_status=NEW.details->>'status'
                  AND r.resulting_status NOT IN ('CLOSED','CANCELLED'))
            OR NOT EXISTS (SELECT FROM foundation.request_phone_link_challenges c
                JOIN foundation.request_contact_revisions crev
                  ON crev.id=state.current_contact_revision_id
                     AND crev.request_id=NEW.request_id AND crev.mode='PHONE'
                JOIN foundation.request_contact_attestations a
                  ON a.request_id=c.request_id AND a.invitation_id=c.id AND a.event_id=NEW.id
                JOIN foundation.request_channel_origins o
                  ON o.request_id=c.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id
                     AND o.proof_id=c.consumed_proof_id
                     AND o.created_event_id=NEW.id
                JOIN foundation.channel_proofs proof
                  ON proof.id=o.proof_id
                     AND proof.endpoint_id=o.endpoint_id
                     AND proof.connection_id=o.connection_id
                     AND proof.state='CONSUMED'
                     AND proof.consumed_by_request_id=NEW.request_id
                JOIN foundation.endpoint_bindings binding
                  ON binding.id=o.binding_id AND binding.endpoint_id=o.endpoint_id
                     AND binding.identity_id=o.identity_id AND binding.state='ACTIVE'
                JOIN foundation.consent_records cr
                  ON cr.id=o.consent_id AND cr.channel_endpoint_id=o.endpoint_id
                JOIN foundation.legal_document_versions dv
                  ON dv.id=cr.document_version_id AND dv.document_id=cr.document_id
                JOIN foundation.legal_documents doc
                  ON doc.id=cr.document_id AND doc.current_version_id=cr.document_version_id
                WHERE c.request_id=NEW.request_id
                  AND c.contact_revision_id=state.current_contact_revision_id
                  AND c.state='CONSUMED' AND c.consumed_event_id=NEW.id
                  AND c.consumed_endpoint_id=NEW.actor_channel_endpoint_id
                  AND c.consumed_proof_id=a.proof_id
                  AND proof.state='CONSUMED' AND proof.consumed_by_request_id=NEW.request_id
                  AND proof.endpoint_id=NEW.actor_channel_endpoint_id
                  AND a.state='CLIENT_CONFIRMED' AND a.source='CHANNEL'
                  AND a.contact_revision_id=c.contact_revision_id
                  AND cr.source='CHANNEL' AND cr.action='GIVEN'
                  AND cr.purpose='REQUEST_PROCESSING'
                  AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id=cr.id)
                  AND doc.kind='CONSENT_FORM' AND doc.purpose='REQUEST_PROCESSING'
                  AND doc.current_version_id=cr.document_version_id
                  AND (EXISTS (SELECT FROM foundation.phone_identity_numbers n
                          WHERE n.identity_id=o.identity_id
                            AND n.number_digest=proof.number_digest AND n.valid_to IS NULL)
                    OR (NOT EXISTS (SELECT FROM foundation.phone_identity_numbers n
                            WHERE n.identity_id=o.identity_id AND n.valid_to IS NULL)
                        AND EXISTS (SELECT FROM foundation.identity_continuations d
                            WHERE d.outcome='ISOLATED' AND d.isolated_binding_id=o.binding_id
                              AND d.endpoint_id=o.endpoint_id AND d.created_identity_id=o.identity_id
                              AND d.number_digest=proof.number_digest)))) THEN
            RAISE EXCEPTION 'Incomplete phone link binding' USING ERRCODE='23514';
        END IF;
    ELSIF EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id) THEN
        RAISE EXCEPTION 'Phone permission on a no-call or unrelated command' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION foundation.request_effect_guard() FROM PUBLIC, fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 14. The narrow purge surface (§5, D13).
-- ---------------------------------------------------------------------------
-- The retention planner consumes this priority signal through its ordinary
-- locked delete/ledger path. It carries no draft ID, customer data or storage locator.
CREATE TABLE foundation.intake_preliminary_file_cleanup (
    intent_id uuid PRIMARY KEY REFERENCES foundation.file_upload_intents(id)
);
CREATE TRIGGER intake_preliminary_file_cleanup_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.intake_preliminary_file_cleanup FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.intake_preliminary_purge(p_preliminary uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE current_state varchar(16); due timestamptz;
BEGIN
    SELECT p.state, p.purge_after INTO current_state, due
      FROM foundation.intake_preliminary_requests p WHERE p.id = p_preliminary FOR UPDATE;
    IF current_state IS NULL OR current_state = 'CONSUMED' OR due > clock_timestamp() THEN
        RETURN false;
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.intake_preliminary_contexts WHERE preliminary_id=p_preliminary)
        AND NOT EXISTS (SELECT FROM foundation.intake_preliminary_payloads WHERE preliminary_id=p_preliminary) THEN
        RETURN false;
    END IF;
    UPDATE foundation.intake_preliminary_requests SET state='EXPIRED'
        WHERE id=p_preliminary AND state='OPEN';
    UPDATE foundation.intake_call_codes SET state='EXPIRED'
        WHERE preliminary_id=p_preliminary AND state='ISSUED';
    INSERT INTO foundation.intake_preliminary_file_cleanup(intent_id)
        SELECT p.intent_id FROM foundation.intake_preliminary_contexts x
        JOIN foundation.file_publications p ON p.id=ANY(x.publication_ids)
        WHERE x.preliminary_id=p_preliminary
          AND NOT EXISTS (SELECT FROM foundation.request_files rf WHERE rf.intent_id=p.intent_id)
          AND NOT EXISTS (SELECT FROM foundation.intake_preliminary_contexts other
            JOIN foundation.intake_preliminary_requests d ON d.id=other.preliminary_id
            WHERE other.preliminary_id<>p_preliminary AND other.publication_ids @> ARRAY[p.id]
              AND d.state='OPEN' AND d.purge_after > clock_timestamp())
        ORDER BY p.intent_id ON CONFLICT DO NOTHING;
    DELETE FROM foundation.intake_preliminary_payloads WHERE preliminary_id = p_preliminary;
    DELETE FROM foundation.intake_preliminary_contexts WHERE preliminary_id = p_preliminary;
    INSERT INTO foundation.intake_call_operations
        (id,preliminary_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,outcome,reason)
    VALUES (gen_random_uuid(),p_preliminary,'PURGE','SYSTEM:worker','retention',p_preliminary,
        'system-retention',sha256(uuid_send(p_preliminary)),'PURGED','RETENTION_PASSED');
    RETURN true;
END $$;

CREATE FUNCTION foundation.intake_preliminary_maintain(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE target record; changed integer := 0;
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'Preliminary maintenance batch must be between 1 and 1000' USING ERRCODE='22023';
    END IF;
    FOR target IN
        SELECT p.id FROM foundation.intake_preliminary_requests p
        WHERE p.state IN ('OPEN','EXPIRED','CANCELLED') AND p.purge_after <= clock_timestamp()
          AND (EXISTS (SELECT FROM foundation.intake_preliminary_contexts x WHERE x.preliminary_id=p.id)
            OR EXISTS (SELECT FROM foundation.intake_preliminary_payloads x WHERE x.preliminary_id=p.id))
        ORDER BY p.purge_after,p.id LIMIT p_limit FOR UPDATE SKIP LOCKED
    LOOP
        IF foundation.intake_preliminary_purge(target.id) THEN changed := changed + 1; END IF;
    END LOOP;
    FOR target IN
        SELECT p.id,c.id AS code_id FROM foundation.intake_preliminary_requests p
        JOIN foundation.intake_call_codes c ON c.preliminary_id=p.id
        WHERE c.state='ISSUED' AND c.expires_at <= clock_timestamp()
        ORDER BY c.expires_at,p.id LIMIT p_limit FOR UPDATE OF p, c SKIP LOCKED
    LOOP
        UPDATE foundation.intake_call_codes SET state='EXPIRED'
            WHERE id=target.code_id AND state='ISSUED' AND expires_at <= clock_timestamp();
        IF NOT FOUND THEN CONTINUE; END IF;
        UPDATE foundation.intake_preliminary_requests SET state='EXPIRED'
            WHERE id=target.id AND state='OPEN';
        INSERT INTO foundation.intake_call_operations
            (id,preliminary_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,outcome,reason)
        VALUES (gen_random_uuid(),target.id,'EXPIRE','SYSTEM:worker','expiry',target.code_id,
            'system-expiry',sha256(uuid_send(target.code_id)),'EXPIRED','CODE_WINDOW_PASSED');
        changed := changed + 1;
    END LOOP;
    FOR target IN
        SELECT q.id AS request_id,c.id FROM foundation.request_phone_link_challenges c
        JOIN foundation.requests q ON q.id=c.request_id
        WHERE c.state='ISSUED' AND c.expires_at <= clock_timestamp()
        ORDER BY c.expires_at,c.id LIMIT p_limit FOR UPDATE OF q SKIP LOCKED
    LOOP
        UPDATE foundation.request_phone_link_challenges SET state='EXPIRED'
            WHERE id=target.id AND state='ISSUED' AND expires_at <= clock_timestamp();
        IF NOT FOUND THEN CONTINUE; END IF;
        INSERT INTO foundation.intake_call_operations
            (id,request_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,outcome,reason)
        VALUES (gen_random_uuid(),target.request_id,'EXPIRE','SYSTEM:worker','expiry',target.id,
            'system-expiry',sha256(uuid_send(target.id)),'EXPIRED','INVITATION_WINDOW_PASSED');
        changed := changed + 1;
    END LOOP;
    RETURN changed;
END $$;

-- ---------------------------------------------------------------------------
-- 15. Runtime ACL: column grants only.
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.intake_preliminary_requests, foundation.intake_preliminary_payloads,
    foundation.intake_preliminary_contexts, foundation.intake_call_codes,
    foundation.intake_call_throttle_buckets, foundation.intake_preliminary_match_attempts,
    foundation.intake_preliminary_conversions, foundation.request_phone_link_challenges,
    foundation.request_contact_attestations, foundation.intake_call_operations,
    foundation.intake_preliminary_file_cleanup
    FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT(intent_id) ON foundation.intake_preliminary_file_cleanup TO fixlevelup_runtime;

GRANT SELECT(id, city_id, city_version_id, source_entry_id, source_version_id, version, state,
        created_at, updated_at, purge_after, consumed_at, cancelled_at, cancelled_reason, request_id),
      INSERT(id, city_id, city_version_id, source_entry_id, source_version_id, purge_after),
      -- The one transition: a draft cannot be re-pointed at another city, source or
      -- deadline by an UPDATE grant that names no identity column.
      UPDATE(state, consumed_at, cancelled_at, cancelled_reason, request_id)
    ON foundation.intake_preliminary_requests TO fixlevelup_runtime;

GRANT SELECT(preliminary_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
        format_version, created_at),
      INSERT(preliminary_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
        format_version)
    ON foundation.intake_preliminary_payloads TO fixlevelup_runtime;

GRANT SELECT(preliminary_id, session_id, consent_id, consent_document_version_id,
        publication_ids, created_at),
      INSERT(preliminary_id, session_id, consent_id, consent_document_version_id, publication_ids)
    ON foundation.intake_preliminary_contexts TO fixlevelup_runtime;

GRANT SELECT(id, preliminary_id, code_hash, code_key_id, issued_at, expires_at, state,
        consumed_at, consumed_by_request_id, consumed_by_staff_id),
      -- `state` is named because a column-level INSERT grant must cover EVERY column
      -- the statement writes, including the literal initial state.
      INSERT(id, preliminary_id, code_hash, code_key_id, issued_at, expires_at, state),
      UPDATE(state, consumed_at, consumed_by_request_id, consumed_by_staff_id)
    ON foundation.intake_call_codes TO fixlevelup_runtime;

GRANT SELECT(bucket_type, bucket_key, window_start, window_length, counter),
      INSERT(bucket_type, bucket_key, window_start, window_length, counter),
      -- The increment is an UPDATE of the counter only.
      UPDATE(counter)
    ON foundation.intake_call_throttle_buckets TO fixlevelup_runtime;

GRANT SELECT(id, staff_id, city_id, preliminary_id, outcome, occurred_at),
      INSERT(id, staff_id, city_id, preliminary_id, outcome)
    ON foundation.intake_preliminary_match_attempts TO fixlevelup_runtime;

GRANT SELECT(preliminary_id, request_id, owner_session_id, event_id, staff_id, converted_at),
      INSERT(preliminary_id, request_id, owner_session_id, event_id, staff_id)
    ON foundation.intake_preliminary_conversions TO fixlevelup_runtime;

GRANT SELECT(id, request_id, contact_revision_id, staff_id, call_ref, token_hash, token_key_id,
        issued_at, expires_at, state, consumed_at, consumed_event_id, consumed_endpoint_id,
        consumed_proof_id),
      INSERT(id, request_id, contact_revision_id, staff_id, call_ref, token_hash, token_key_id,
        issued_at, expires_at, state),
      UPDATE(state, consumed_at, consumed_event_id, consumed_endpoint_id, consumed_proof_id)
    ON foundation.request_phone_link_challenges TO fixlevelup_runtime;

GRANT SELECT(id, request_id, contact_revision_id, state, source, event_id, staff_id, call_ref,
        invitation_id, proof_id, occurred_at),
      INSERT(id, request_id, contact_revision_id, state, source, event_id, staff_id, call_ref,
        invitation_id, proof_id)
    ON foundation.request_contact_attestations TO fixlevelup_runtime;

GRANT SELECT(id, preliminary_id, operation, actor_scope, actor_id, idempotency_key, key_id,
        fingerprint, outcome, request_id, invitation_id, reason, occurred_at),
      INSERT(id, preliminary_id, operation, actor_scope, actor_id, idempotency_key, key_id,
        fingerprint, outcome, request_id, invitation_id, reason)
    ON foundation.intake_call_operations TO fixlevelup_runtime;

-- The one new column of an existing table: the origin now knows its event.
--
-- `request_effect_guard` is SECURITY INVOKER and its C branches READ this column to
-- prove that the origin and the event are one chain, so the runtime needs SELECT on it
-- as well as INSERT. A column-level grant that names only INSERT makes every C effect
-- fail with "permission denied for table request_channel_origins".
GRANT SELECT(created_event_id), INSERT(created_event_id)
    ON foundation.request_channel_origins TO fixlevelup_runtime;

-- The two erasing procedures: the payload purge of a due draft and nothing else.
REVOKE ALL ON FUNCTION foundation.intake_preliminary_requests_guard(),
    foundation.intake_preliminary_payloads_guard(), foundation.intake_preliminary_contexts_guard(),
    foundation.intake_call_codes_guard(), foundation.intake_call_throttle_buckets_guard(),
    foundation.request_phone_link_challenges_guard(), foundation.request_contact_attestations_guard(),
    foundation.intake_preliminary_conversions_guard(), foundation.intake_preliminary_consumption_guard(),
    foundation.request_files_preliminary_guard(), foundation.request_channel_origins_chain_guard(),
    foundation.request_role_permissions_derived_only_guard()
    FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.intake_preliminary_purge(uuid),
    foundation.intake_preliminary_maintain(integer) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.intake_preliminary_purge(uuid),
    foundation.intake_preliminary_maintain(integer) TO fixlevelup_runtime;

DO $$
DECLARE leaked text;
BEGIN
    SELECT string_agg(c.relname, ', ') INTO leaked
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN ('intake_preliminary_requests','intake_preliminary_payloads',
                         'intake_preliminary_contexts','intake_call_codes',
                         'intake_call_throttle_buckets','intake_preliminary_match_attempts',
                         'intake_preliminary_conversions','request_phone_link_challenges',
                         'request_contact_attestations','intake_call_operations','intake_preliminary_file_cleanup')
       AND has_table_privilege('fixlevelup_runtime', c.oid,
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN');
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'P07-03b tables carry a table-level runtime privilege: %', leaked
            USING ERRCODE='42501';
    END IF;
END $$;

COMMIT;
