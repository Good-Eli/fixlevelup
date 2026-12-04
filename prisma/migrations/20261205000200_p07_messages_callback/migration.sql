-- 039 · 20261205000200_p07_messages_callback
BEGIN;
SET LOCAL search_path = pg_catalog;

CREATE TABLE foundation.request_messages (
    id                 uuid PRIMARY KEY,
    request_id         uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    visibility         varchar(8) NOT NULL,
    author_kind        varchar(8) NOT NULL,
    principal          varchar(80) NOT NULL,
    author_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    author_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    author_staff_id    uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    request_version    integer NOT NULL,
    correlation_id     uuid NOT NULL,
    idempotency_key    uuid NOT NULL,
    key_id             varchar(64) NOT NULL,
    fingerprint        bytea NOT NULL,
    audit_id           uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_messages_visibility_check CHECK (visibility IN ('CLIENT','INTERNAL')),
    CONSTRAINT request_messages_author_kind_check CHECK (author_kind IN ('C','STAFF')),
    CONSTRAINT request_messages_author_exactly_one_check CHECK (
        (author_kind = 'C' AND author_endpoint_id IS NOT NULL AND author_identity_id IS NOT NULL
            AND author_staff_id IS NULL AND visibility = 'CLIENT')
        OR (author_kind = 'STAFF' AND author_staff_id IS NOT NULL AND author_endpoint_id IS NULL
            AND author_identity_id IS NULL)),
    CONSTRAINT request_messages_principal_check CHECK (principal = CASE author_kind
        WHEN 'C' THEN 'C:' || author_endpoint_id::text
        WHEN 'STAFF' THEN 'STAFF:' || author_staff_id::text END),
    CONSTRAINT request_messages_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT request_messages_version_check CHECK (request_version >= 1),
    CONSTRAINT request_messages_idempotency_key UNIQUE (request_id, principal, idempotency_key),
    CONSTRAINT request_messages_task_scope_key UNIQUE (id, request_id, author_identity_id)
);
CREATE INDEX request_messages_client_idx
    ON foundation.request_messages(request_id, created_at DESC) WHERE visibility = 'CLIENT';

CREATE TABLE foundation.request_message_payloads (
    id           uuid PRIMARY KEY,
    message_id   uuid NOT NULL UNIQUE REFERENCES foundation.request_messages(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    key_id       varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek  bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce        bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext   bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag     bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context  varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE foundation.callback_requests (
    id                    uuid PRIMARY KEY,
    kind                  varchar(24) NOT NULL,
    identity_id           uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    request_id            uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    endpoint_id           uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id            uuid NOT NULL,
    city_id               uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT,
    city_source           varchar(16) NOT NULL,
    call_number_period_id uuid REFERENCES foundation.phone_identity_numbers(id) ON DELETE RESTRICT,
    call_permission_at    timestamptz,
    call_policy_override  boolean NOT NULL DEFAULT false,
    state                 varchar(12) NOT NULL DEFAULT 'OPEN',
    assignee_staff_id     uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    assigned_at           timestamptz,
    closed_at             timestamptz,
    close_reason          varchar(16),
    closed_by_staff_id    uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    task_version          integer NOT NULL DEFAULT 1,
    source                varchar(16) NOT NULL DEFAULT 'CHANNEL',
    correlation_id        uuid NOT NULL,
    audit_id              uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    idempotency_key       uuid NOT NULL,
    fingerprint_key_id    varchar(64) NOT NULL,
    fingerprint           bytea NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT callback_requests_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT callback_requests_kind_check CHECK (kind IN ('CALLBACK','GENERAL_INQUIRY','REQUEST_INQUIRY')),
    CONSTRAINT callback_requests_state_check CHECK (state IN ('OPEN','ASSIGNED','CLOSED','CANCELLED')),
    CONSTRAINT callback_requests_source_check CHECK (source IN ('CHANNEL')),
    CONSTRAINT callback_requests_kind_request_check CHECK (
        (kind = 'REQUEST_INQUIRY' AND request_id IS NOT NULL)
     OR (kind = 'GENERAL_INQUIRY' AND request_id IS NULL)
     OR kind = 'CALLBACK'),
    CONSTRAINT callback_requests_city_source_check CHECK (
        city_source IN ('REQUEST','LAST_REQUEST','CLIENT_CHOICE')
        AND (request_id IS NOT NULL) = (city_source = 'REQUEST')),
    CONSTRAINT callback_requests_call_permission_check CHECK (
        (kind = 'CALLBACK' AND call_number_period_id IS NOT NULL AND call_permission_at IS NOT NULL)
     OR (kind <> 'CALLBACK' AND call_number_period_id IS NULL AND call_permission_at IS NULL)),
    CONSTRAINT callback_requests_override_check CHECK (
        NOT call_policy_override OR (kind = 'CALLBACK' AND request_id IS NOT NULL)),
    CONSTRAINT callback_requests_assignee_check CHECK (
        (assignee_staff_id IS NULL) = (assigned_at IS NULL)
        AND (state <> 'OPEN' OR assignee_staff_id IS NULL)
        AND (state NOT IN ('ASSIGNED','CLOSED') OR assignee_staff_id IS NOT NULL)),
    CONSTRAINT callback_requests_close_check CHECK (
        (state IN ('CLOSED','CANCELLED') AND closed_at IS NOT NULL AND close_reason IS NOT NULL)
     OR (state IN ('OPEN','ASSIGNED') AND closed_at IS NULL AND close_reason IS NULL)),
    CONSTRAINT callback_requests_closed_by_check CHECK (
        (state = 'CLOSED') = (closed_by_staff_id IS NOT NULL)),
    CONSTRAINT callback_requests_reason_check CHECK (
        close_reason IS NULL
        OR (state = 'CLOSED' AND kind = 'CALLBACK' AND close_reason IN ('REACHED','NOT_REACHED','DUPLICATE'))
        OR (state = 'CLOSED' AND kind <> 'CALLBACK' AND close_reason IN ('ANSWERED','DUPLICATE'))
        OR (state = 'CANCELLED' AND close_reason IN ('WITHDRAWN','ACCESS_LOST'))),
    CONSTRAINT callback_requests_version_check CHECK (task_version >= 1),
    CONSTRAINT callback_requests_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT callback_requests_idempotency_key UNIQUE (endpoint_id, kind, idempotency_key),
    CONSTRAINT callback_requests_message_scope_key UNIQUE (id, request_id, identity_id, kind)
);
CREATE UNIQUE INDEX callback_requests_open_identity_key
    ON foundation.callback_requests(identity_id, kind)
    WHERE kind IN ('CALLBACK','GENERAL_INQUIRY') AND state IN ('OPEN','ASSIGNED');
CREATE UNIQUE INDEX callback_requests_open_request_inquiry_key
    ON foundation.callback_requests(identity_id, request_id)
    WHERE kind = 'REQUEST_INQUIRY' AND state IN ('OPEN','ASSIGNED');
CREATE INDEX callback_requests_rate_idx
    ON foundation.callback_requests(identity_id, kind, created_at DESC);
CREATE INDEX callback_requests_city_queue_idx
    ON foundation.callback_requests(city_id, created_at) WHERE state IN ('OPEN','ASSIGNED');

CREATE TABLE foundation.request_message_tasks (
    id                  uuid PRIMARY KEY,
    message_id          uuid NOT NULL,
    callback_request_id uuid NOT NULL,
    request_id          uuid NOT NULL,
    identity_id         uuid NOT NULL,
    task_kind           varchar(24) NOT NULL DEFAULT 'REQUEST_INQUIRY',
    link_kind           varchar(24) NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_message_tasks_task_kind_check CHECK (task_kind = 'REQUEST_INQUIRY'),
    CONSTRAINT request_message_tasks_message_scope_fkey
        FOREIGN KEY (message_id, request_id, identity_id)
        REFERENCES foundation.request_messages(id, request_id, author_identity_id) ON DELETE RESTRICT,
    CONSTRAINT request_message_tasks_task_scope_fkey
        FOREIGN KEY (callback_request_id, request_id, identity_id, task_kind)
        REFERENCES foundation.callback_requests(id, request_id, identity_id, kind) ON DELETE RESTRICT,
    CONSTRAINT request_message_tasks_kind_check CHECK (link_kind IN ('CREATED_TASK','ATTACHED_TO_OPEN_TASK')),
    CONSTRAINT request_message_tasks_pair_key UNIQUE (message_id, callback_request_id)
);
CREATE INDEX request_message_tasks_task_idx
    ON foundation.request_message_tasks(callback_request_id, created_at DESC);
CREATE UNIQUE INDEX request_message_tasks_one_origin_key
    ON foundation.request_message_tasks(callback_request_id) WHERE link_kind = 'CREATED_TASK';

CREATE TABLE foundation.inquiry_payloads (
    id                  uuid PRIMARY KEY,
    callback_request_id uuid NOT NULL UNIQUE
        REFERENCES foundation.callback_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    key_id              varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek         bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce               bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext          bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag            bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context         varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE foundation.inquiry_replies (
    id                  uuid PRIMARY KEY,
    callback_request_id uuid NOT NULL REFERENCES foundation.callback_requests(id) ON DELETE RESTRICT,
    staff_id            uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    key_id              varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek         bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce               bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext          bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag            bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context         varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    idempotency_key     uuid NOT NULL,
    fingerprint_key_id  varchar(64) NOT NULL,
    fingerprint         bytea NOT NULL,
    correlation_id      uuid NOT NULL,
    audit_id            uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT inquiry_replies_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT inquiry_replies_idempotency_key UNIQUE (staff_id, idempotency_key)
);

CREATE FUNCTION foundation.callback_requests_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    eb_identity_id uuid;
    pin_identity_id uuid;
    pin_valid_to timestamptz;
    req_city_id uuid;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'callback_requests cannot be deleted' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'OPEN' OR NEW.task_version <> 1 THEN
            RAISE EXCEPTION 'callback_requests must insert in OPEN state with task_version = 1' USING ERRCODE = '23514';
        END IF;

        SELECT eb.identity_id INTO eb_identity_id
          FROM foundation.endpoint_bindings eb
         WHERE eb.id = NEW.binding_id AND eb.endpoint_id = NEW.endpoint_id;
        IF eb_identity_id IS NULL OR eb_identity_id <> NEW.identity_id THEN
            RAISE EXCEPTION 'callback_requests binding must belong to identity' USING ERRCODE = '23514';
        END IF;

        IF NEW.kind = 'CALLBACK' THEN
            SELECT pin.identity_id, pin.valid_to INTO pin_identity_id, pin_valid_to
              FROM foundation.phone_identity_numbers pin
             WHERE pin.id = NEW.call_number_period_id;
            IF pin_identity_id IS NULL OR pin_identity_id <> NEW.identity_id OR pin_valid_to IS NOT NULL THEN
                RAISE EXCEPTION 'CALLBACK requires open number period of identity' USING ERRCODE = '23514';
            END IF;
        END IF;

        IF NEW.request_id IS NOT NULL THEN
            SELECT r.city_id INTO req_city_id
              FROM foundation.requests r
             WHERE r.id = NEW.request_id;
            IF req_city_id IS NULL OR req_city_id <> NEW.city_id THEN
                RAISE EXCEPTION 'callback_requests city_id must match request city_id' USING ERRCODE = '23514';
            END IF;
        END IF;

        RETURN NEW;
    END IF;

    -- UPDATE
    IF ROW(NEW.id, NEW.kind, NEW.identity_id, NEW.request_id, NEW.endpoint_id, NEW.binding_id,
           NEW.city_id, NEW.city_source, NEW.call_number_period_id, NEW.call_permission_at,
           NEW.call_policy_override, NEW.source, NEW.correlation_id, NEW.audit_id,
           NEW.idempotency_key, NEW.fingerprint_key_id, NEW.fingerprint, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.kind, OLD.identity_id, OLD.request_id, OLD.endpoint_id, OLD.binding_id,
           OLD.city_id, OLD.city_source, OLD.call_number_period_id, OLD.call_permission_at,
           OLD.call_policy_override, OLD.source, OLD.correlation_id, OLD.audit_id,
           OLD.idempotency_key, OLD.fingerprint_key_id, OLD.fingerprint, OLD.created_at) THEN
        RAISE EXCEPTION 'callback_requests identifying columns are immutable' USING ERRCODE = '23514';
    END IF;

    IF NEW.task_version <> OLD.task_version + 1 THEN
        RAISE EXCEPTION 'callback_requests task_version must increment by 1' USING ERRCODE = '23514';
    END IF;

    IF OLD.state IN ('CLOSED','CANCELLED') THEN
        RAISE EXCEPTION 'callback_requests terminal state % cannot transition', OLD.state USING ERRCODE = '23514';
    ELSIF OLD.state = 'OPEN' THEN
        IF NEW.state = 'ASSIGNED' THEN
            NEW.assigned_at := pg_catalog.clock_timestamp();
        ELSIF NEW.state = 'CANCELLED' THEN
            IF NEW.assignee_staff_id IS DISTINCT FROM OLD.assignee_staff_id
               OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at THEN
                RAISE EXCEPTION 'CANCELLED preserves assignee fields' USING ERRCODE = '23514';
            END IF;
            NEW.closed_at := pg_catalog.clock_timestamp();
        ELSE
            RAISE EXCEPTION 'Invalid callback_requests transition OPEN -> %', NEW.state USING ERRCODE = '23514';
        END IF;
    ELSIF OLD.state = 'ASSIGNED' THEN
        IF NEW.state = 'OPEN' THEN
            IF NEW.assignee_staff_id IS NOT NULL OR NEW.assigned_at IS NOT NULL THEN
                RAISE EXCEPTION 'ASSIGNED -> OPEN must clear assignee_staff_id and assigned_at' USING ERRCODE = '23514';
            END IF;
        ELSIF NEW.state = 'CLOSED' THEN
            IF NEW.assignee_staff_id IS DISTINCT FROM OLD.assignee_staff_id
               OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at
               OR NEW.closed_by_staff_id IS DISTINCT FROM OLD.assignee_staff_id THEN
                RAISE EXCEPTION 'ASSIGNED -> CLOSED cannot hijack assignee and must be closed by assignee' USING ERRCODE = '23514';
            END IF;
            NEW.closed_at := pg_catalog.clock_timestamp();
        ELSIF NEW.state = 'CANCELLED' THEN
            IF NEW.assignee_staff_id IS DISTINCT FROM OLD.assignee_staff_id
               OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at THEN
                RAISE EXCEPTION 'CANCELLED preserves assignee fields' USING ERRCODE = '23514';
            END IF;
            NEW.closed_at := pg_catalog.clock_timestamp();
        ELSE
            RAISE EXCEPTION 'Invalid callback_requests transition ASSIGNED -> %', NEW.state USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER callback_requests_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.callback_requests
    FOR EACH ROW EXECUTE FUNCTION foundation.callback_requests_guard();
CREATE TRIGGER callback_requests_reject_truncate
    BEFORE TRUNCATE ON foundation.callback_requests
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.request_messages_append_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'request_messages is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER request_messages_append_only_guard
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.request_messages
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.request_messages_append_only_guard();

CREATE FUNCTION foundation.request_message_payloads_append_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'request_message_payloads is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER request_message_payloads_append_only_guard
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.request_message_payloads
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.request_message_payloads_append_only_guard();

CREATE FUNCTION foundation.request_message_tasks_append_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'request_message_tasks is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER request_message_tasks_append_only_guard
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.request_message_tasks
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.request_message_tasks_append_only_guard();

CREATE FUNCTION foundation.inquiry_payloads_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    task_kind varchar;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'inquiry_payloads is append-only' USING ERRCODE = '42501';
    END IF;
    SELECT cr.kind INTO task_kind
      FROM foundation.callback_requests cr
     WHERE cr.id = NEW.callback_request_id;
    IF task_kind IS DISTINCT FROM 'GENERAL_INQUIRY' THEN
        RAISE EXCEPTION 'inquiry_payloads requires GENERAL_INQUIRY task' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER inquiry_payloads_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.inquiry_payloads
    FOR EACH ROW EXECUTE FUNCTION foundation.inquiry_payloads_guard();
CREATE TRIGGER inquiry_payloads_reject_truncate
    BEFORE TRUNCATE ON foundation.inquiry_payloads
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.inquiry_replies_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    task_row record;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'inquiry_replies is append-only' USING ERRCODE = '42501';
    END IF;
    SELECT cr.kind, cr.state, cr.assignee_staff_id INTO task_row
      FROM foundation.callback_requests cr
     WHERE cr.id = NEW.callback_request_id;
    IF task_row IS NULL OR task_row.kind <> 'GENERAL_INQUIRY' OR task_row.state <> 'ASSIGNED'
       OR task_row.assignee_staff_id <> NEW.staff_id THEN
        RAISE EXCEPTION 'inquiry_replies requires GENERAL_INQUIRY ASSIGNED to staff_id' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER inquiry_replies_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.inquiry_replies
    FOR EACH ROW EXECUTE FUNCTION foundation.inquiry_replies_guard();
CREATE TRIGGER inquiry_replies_reject_truncate
    BEFORE TRUNCATE ON foundation.inquiry_replies
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.request_messages_payload_deferred_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM foundation.request_message_payloads p
         WHERE p.message_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'request_messages requires matching request_message_payloads row' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER request_messages_payload_deferred_guard
    AFTER INSERT ON foundation.request_messages DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.request_messages_payload_deferred_guard();

CREATE FUNCTION foundation.callback_requests_inquiry_payload_deferred_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.kind = 'GENERAL_INQUIRY' AND NOT EXISTS (
        SELECT 1 FROM foundation.inquiry_payloads p
         WHERE p.callback_request_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'GENERAL_INQUIRY callback_requests requires matching inquiry_payloads row' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER callback_requests_inquiry_payload_deferred_guard
    AFTER INSERT ON foundation.callback_requests DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.callback_requests_inquiry_payload_deferred_guard();

-- ACL: column-level grants only.
REVOKE ALL ON foundation.request_messages, foundation.request_message_payloads, foundation.callback_requests,
    foundation.request_message_tasks, foundation.inquiry_payloads, foundation.inquiry_replies FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, created_at),
      INSERT (id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
    ON foundation.request_message_payloads TO fixlevelup_runtime;

GRANT SELECT (id, request_id, visibility, author_kind, principal, author_identity_id, author_endpoint_id,
              author_staff_id, request_version, correlation_id, idempotency_key, key_id, fingerprint,
              audit_id, created_at),
      INSERT (id, request_id, visibility, author_kind, principal, author_identity_id, author_endpoint_id,
              author_staff_id, request_version, correlation_id, idempotency_key, key_id, fingerprint,
              audit_id)
    ON foundation.request_messages TO fixlevelup_runtime;

GRANT SELECT (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
              call_number_period_id, call_permission_at, call_policy_override, state, assignee_staff_id,
              assigned_at, closed_at, close_reason, closed_by_staff_id, task_version, source, correlation_id,
              audit_id, idempotency_key, fingerprint_key_id, fingerprint, created_at),
      INSERT (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
              call_number_period_id, call_permission_at, call_policy_override, correlation_id, audit_id,
              idempotency_key, fingerprint_key_id, fingerprint),
      UPDATE (state, assignee_staff_id, assigned_at, closed_at, close_reason, closed_by_staff_id, task_version)
    ON foundation.callback_requests TO fixlevelup_runtime;

GRANT SELECT (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind, created_at),
      INSERT (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
    ON foundation.request_message_tasks TO fixlevelup_runtime;

GRANT SELECT (id, callback_request_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, created_at),
      INSERT (id, callback_request_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
    ON foundation.inquiry_payloads TO fixlevelup_runtime;

GRANT SELECT (id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
              idempotency_key, fingerprint_key_id, fingerprint, correlation_id, audit_id, created_at),
      INSERT (id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
              idempotency_key, fingerprint_key_id, fingerprint, correlation_id, audit_id)
    ON foundation.inquiry_replies TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.callback_requests_guard(), foundation.request_messages_append_only_guard(),
    foundation.request_message_payloads_append_only_guard(), foundation.request_message_tasks_append_only_guard(),
    foundation.inquiry_payloads_guard(), foundation.inquiry_replies_guard(),
    foundation.request_messages_payload_deferred_guard(),
    foundation.callback_requests_inquiry_payload_deferred_guard() FROM PUBLIC, fixlevelup_runtime;

DO $$
DECLARE leaked text;
BEGIN
    SELECT pg_catalog.string_agg(c.relname, ', ') INTO leaked
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN (
           'request_messages','request_message_payloads','callback_requests',
           'request_message_tasks','inquiry_payloads','inquiry_replies'
       )
       AND pg_catalog.has_table_privilege('fixlevelup_runtime', c.oid,
           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN');
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'P07-05b tables carry a table-level runtime privilege: %', leaked USING ERRCODE = '42501';
    END IF;
END $$;

COMMIT;
