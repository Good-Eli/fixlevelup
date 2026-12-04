-- 038 · 20261205000100_p07_notifications
BEGIN;
SET LOCAL search_path = pg_catalog;

-- D78: one reserve setting per phone identity; missing row means disabled (version 0).
CREATE TABLE foundation.identity_notification_settings (
    identity_id            uuid PRIMARY KEY REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    reserve_opt_in         boolean NOT NULL,
    setting_version        integer NOT NULL DEFAULT 1,
    changed_by_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    audit_id               uuid NOT NULL REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    updated_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_notification_settings_version_check CHECK (setting_version >= 1)
);

-- D80: stale-number prompt in another bot.
CREATE TABLE foundation.endpoint_number_prompts (
    id               uuid PRIMARY KEY,
    endpoint_id      uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id       uuid NOT NULL,
    identity_id      uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    number_change_id uuid NOT NULL REFERENCES foundation.identity_number_changes(id) ON DELETE RESTRICT,
    number_period_id uuid NOT NULL REFERENCES foundation.phone_identity_numbers(id) ON DELETE RESTRICT,
    state            varchar(12) NOT NULL DEFAULT 'OPEN',
    last_shown_at    timestamptz,
    proof_id         uuid UNIQUE,
    answered_at      timestamptz,
    audit_id         uuid REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT endpoint_number_prompts_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT endpoint_number_prompts_proof_fkey FOREIGN KEY (proof_id, endpoint_id)
        REFERENCES foundation.channel_proofs(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT endpoint_number_prompts_state_check CHECK (state IN ('OPEN','CONFIRMED','DISMISSED','STALE')),
    CONSTRAINT endpoint_number_prompts_proof_check CHECK ((state = 'CONFIRMED') = (proof_id IS NOT NULL)),
    CONSTRAINT endpoint_number_prompts_answer_check CHECK (
        (state = 'OPEN') = (answered_at IS NULL) AND (state = 'OPEN') = (audit_id IS NULL))
);
CREATE UNIQUE INDEX endpoint_number_prompts_change_key
    ON foundation.endpoint_number_prompts(endpoint_id, number_change_id) WHERE state <> 'STALE';

CREATE TABLE foundation.notification_attempts (
    id                    uuid PRIMARY KEY,
    request_id            uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    source_id             uuid NOT NULL,
    recipient_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    purpose               varchar(24) NOT NULL,
    attempt_kind          varchar(8) NOT NULL,
    connection_id         uuid REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT,
    endpoint_id           uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id            uuid,
    outbox_event_id       uuid NOT NULL REFERENCES foundation.outbox_events(id) ON DELETE RESTRICT,
    request_version       integer,
    client_status         varchar(16),
    template_code         varchar(64) NOT NULL,
    template_version      integer NOT NULL,
    state                 varchar(8) NOT NULL DEFAULT 'PENDING',
    in_flight             boolean NOT NULL DEFAULT false,
    reconciliation_key    varchar(64) NOT NULL UNIQUE,
    external_message_id   varchar(160),
    failure_code          varchar(24),
    settled_by            varchar(12),
    correlation_id        uuid NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    settled_at            timestamptz,
    CONSTRAINT notification_attempts_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT notification_attempts_kind_check CHECK (attempt_kind IN ('PRIMARY','RESERVE')),
    CONSTRAINT notification_attempts_purpose_check CHECK (purpose IN
        ('REQUEST_ACCEPTED','STATUS_CHANGED','STAFF_MESSAGE','INQUIRY_REPLY','REMOVED_FROM_GROUP')),
    CONSTRAINT notification_attempts_state_check CHECK (state IN ('PENDING','SENT','FAILED','UNKNOWN')),
    CONSTRAINT notification_attempts_settled_by_check CHECK (settled_by IS NULL OR settled_by IN
        ('SEND','RECONCILE','PRECHECK','RECOVERY','SWEEPER')),
    CONSTRAINT notification_attempts_failure_code_check CHECK (failure_code IS NULL OR failure_code IN
        ('PERMANENT','BLOCKED','RETRY_EXHAUSTED','NO_ENDPOINT','REVOKED','CHANNEL_NOT_READY',
         'CONSENT_REVOKED','QUEUE_EXHAUSTED','NOT_DELIVERED','NOTICE_EXPIRED')),
    -- D77: delivery key omits endpoint_id.
    CONSTRAINT notification_attempts_delivery_key
        UNIQUE (source_id, recipient_identity_id, purpose, attempt_kind),
    CONSTRAINT notification_attempts_reconcile_check CHECK (reconciliation_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT notification_attempts_route_check CHECK (
        (endpoint_id IS NOT NULL AND connection_id IS NOT NULL AND binding_id IS NOT NULL)
        OR (endpoint_id IS NULL AND connection_id IS NULL AND binding_id IS NULL
            AND attempt_kind = 'PRIMARY' AND state = 'FAILED'
            AND (failure_code = 'NO_ENDPOINT'
                 OR (failure_code = 'QUEUE_EXHAUSTED' AND settled_by = 'SWEEPER')))),
    CONSTRAINT notification_attempts_request_check CHECK (
        (purpose IN ('REQUEST_ACCEPTED','STATUS_CHANGED')
            AND request_id IS NOT NULL AND request_version IS NOT NULL AND client_status IS NOT NULL)
        OR (purpose = 'STAFF_MESSAGE' AND request_id IS NOT NULL AND request_version IS NULL AND client_status IS NULL)
        OR (purpose IN ('INQUIRY_REPLY','REMOVED_FROM_GROUP')
            AND request_id IS NULL AND request_version IS NULL AND client_status IS NULL)),
    CONSTRAINT notification_attempts_client_status_check CHECK (client_status IS NULL OR client_status IN
        ('ACCEPTED','UNDER_REVIEW','IN_PROGRESS','CLOSED','CANCELLED')),
    CONSTRAINT notification_attempts_settled_check CHECK (
        (state = 'PENDING') = (settled_at IS NULL) AND (state = 'PENDING') = (settled_by IS NULL)),
    CONSTRAINT notification_attempts_flight_check CHECK (state = 'PENDING' OR in_flight = false),
    CONSTRAINT notification_attempts_external_check CHECK (
        (state <> 'PENDING' OR external_message_id IS NULL)
        AND (state <> 'SENT' OR external_message_id IS NOT NULL OR settled_by = 'RECONCILE')),
    CONSTRAINT notification_attempts_failure_check CHECK ((state = 'FAILED') = (failure_code IS NOT NULL)),
    CONSTRAINT notification_attempts_template_check CHECK (template_version >= 1)
);

CREATE INDEX notification_attempts_request_idx
    ON foundation.notification_attempts(request_id, created_at DESC);
CREATE INDEX notification_attempts_undelivered_idx
    ON foundation.notification_attempts(request_id) WHERE state IN ('FAILED','UNKNOWN');
CREATE INDEX notification_attempts_outbox_idx
    ON foundation.notification_attempts(outbox_event_id);

-- Markers for outbox rows exhausted before creating an attempt when nothing should be notified.
CREATE TABLE foundation.notification_outbox_skips (
    outbox_event_id uuid PRIMARY KEY REFERENCES foundation.outbox_events(id) ON DELETE RESTRICT,
    reason          varchar(32) NOT NULL,
    recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT notification_outbox_skips_reason_check CHECK (reason IN (
        'NO_ROUTE','BEFORE_ROUTE','BACKLOG','NO_STATUS_CHANGE','SUPERSEDED',
        'RESERVE_DISABLED','NO_RESERVE_CANDIDATE','COPY_INELIGIBLE','NOTICE_CLOSED'))
);

-- §3.4: Endpoint is confirmed for the current open number period of identity.
CREATE FUNCTION foundation.p07_endpoint_number_current(p_endpoint_id uuid, p_identity_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
    SELECT EXISTS (
        SELECT 1
          FROM foundation.endpoint_bindings eb
          JOIN foundation.phone_identity_numbers pin
            ON pin.identity_id = eb.identity_id
           AND pin.valid_to IS NULL
          JOIN foundation.channel_proofs pr
            ON pr.endpoint_id = eb.endpoint_id
           AND pr.number_digest = pin.number_digest
         WHERE eb.endpoint_id = p_endpoint_id
           AND eb.identity_id = p_identity_id
           AND eb.state = 'ACTIVE'
    );
$$;

CREATE FUNCTION foundation.notification_attempts_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    ep_conn_id uuid;
    eb_identity_id uuid;
    origin_identity_id uuid;
    origin_provider varchar;
    pri_row record;
    pri_provider varchar;
    new_provider varchar;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'notification_attempts is immutable history' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NOT (
            (NEW.state = 'PENDING' AND NEW.in_flight = false)
            OR (NEW.state = 'FAILED' AND NEW.attempt_kind = 'PRIMARY'
                AND NEW.endpoint_id IS NULL AND NEW.connection_id IS NULL AND NEW.binding_id IS NULL
                AND ((NEW.failure_code = 'NO_ENDPOINT' AND NEW.settled_by = 'PRECHECK')
                     OR (NEW.failure_code = 'QUEUE_EXHAUSTED' AND NEW.settled_by = 'SWEEPER')))
        ) THEN
            RAISE EXCEPTION 'Invalid initial notification_attempts state' USING ERRCODE = '23514';
        END IF;

        IF NEW.state = 'FAILED' THEN
            NEW.settled_at := pg_catalog.clock_timestamp();
        ELSE
            NEW.settled_at := NULL;
        END IF;

        IF NEW.endpoint_id IS NOT NULL THEN
            SELECT ce.connection_id INTO ep_conn_id
              FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id;
            IF ep_conn_id IS NULL OR ep_conn_id <> NEW.connection_id THEN
                RAISE EXCEPTION 'notification_attempts connection_id must match endpoint' USING ERRCODE = '23514';
            END IF;

            SELECT eb.identity_id INTO eb_identity_id
              FROM foundation.endpoint_bindings eb
             WHERE eb.id = NEW.binding_id AND eb.endpoint_id = NEW.endpoint_id;
            IF eb_identity_id IS NULL OR eb_identity_id <> NEW.recipient_identity_id THEN
                RAISE EXCEPTION 'notification_attempts binding must belong to recipient_identity_id' USING ERRCODE = '23514';
            END IF;
        END IF;

        IF NEW.attempt_kind = 'RESERVE' THEN
            IF NEW.purpose NOT IN ('REQUEST_ACCEPTED','STATUS_CHANGED','STAFF_MESSAGE','INQUIRY_REPLY') THEN
                RAISE EXCEPTION 'Reserve attempt not allowed for purpose %', NEW.purpose USING ERRCODE = '23514';
            END IF;

            IF NEW.request_id IS NOT NULL THEN
                SELECT o.identity_id, o.provider INTO origin_identity_id, origin_provider
                  FROM foundation.request_channel_origins o
                 WHERE o.request_id = NEW.request_id;
                IF origin_identity_id IS NULL OR origin_identity_id <> NEW.recipient_identity_id THEN
                    RAISE EXCEPTION 'Reserve attempt is only allowed for request origin identity' USING ERRCODE = '23514';
                END IF;
            END IF;

            SELECT a.state, a.failure_code, a.endpoint_id, a.connection_id
              INTO pri_row
              FROM foundation.notification_attempts a
             WHERE a.source_id = NEW.source_id
               AND a.recipient_identity_id = NEW.recipient_identity_id
               AND a.purpose = NEW.purpose
               AND a.attempt_kind = 'PRIMARY';

            IF pri_row IS NULL OR pri_row.state <> 'FAILED'
               OR pri_row.failure_code = 'CONSENT_REVOKED'
               OR (pri_row.failure_code = 'QUEUE_EXHAUSTED' AND pri_row.endpoint_id IS NULL) THEN
                RAISE EXCEPTION 'Reserve attempt requires eligible FAILED primary attempt' USING ERRCODE = '23514';
            END IF;

            IF pri_row.connection_id IS NOT NULL THEN
                SELECT cc.provider INTO pri_provider
                  FROM foundation.channel_connections cc
                 WHERE cc.id = pri_row.connection_id;
            ELSE
                pri_provider := origin_provider;
            END IF;

            SELECT cc.provider INTO new_provider
              FROM foundation.channel_connections cc
             WHERE cc.id = NEW.connection_id;

            IF pri_provider IS NULL OR new_provider IS NULL OR new_provider = pri_provider THEN
                RAISE EXCEPTION 'Reserve attempt must target a different provider' USING ERRCODE = '23514';
            END IF;
        END IF;

        RETURN NEW;
    END IF;

    -- UPDATE
    IF ROW(NEW.id, NEW.request_id, NEW.source_id, NEW.recipient_identity_id, NEW.purpose, NEW.attempt_kind,
           NEW.outbox_event_id, NEW.request_version, NEW.client_status, NEW.template_code, NEW.template_version,
           NEW.reconciliation_key, NEW.correlation_id, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.request_id, OLD.source_id, OLD.recipient_identity_id, OLD.purpose, OLD.attempt_kind,
           OLD.outbox_event_id, OLD.request_version, OLD.client_status, OLD.template_code, OLD.template_version,
           OLD.reconciliation_key, OLD.correlation_id, OLD.created_at) THEN
        RAISE EXCEPTION 'notification_attempts identity and key columns are immutable' USING ERRCODE = '23514';
    END IF;

    IF (NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
        OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
        OR NEW.binding_id IS DISTINCT FROM OLD.binding_id) THEN
        IF NOT (OLD.state = 'PENDING' AND OLD.in_flight = false) THEN
            RAISE EXCEPTION 'Cannot reselect endpoint after attempt left pre-flight PENDING' USING ERRCODE = '23514';
        END IF;
        IF NEW.endpoint_id IS NOT NULL THEN
            SELECT ce.connection_id INTO ep_conn_id
              FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id;
            IF ep_conn_id IS NULL OR ep_conn_id <> NEW.connection_id THEN
                RAISE EXCEPTION 'notification_attempts connection_id must match endpoint' USING ERRCODE = '23514';
            END IF;

            SELECT eb.identity_id INTO eb_identity_id
              FROM foundation.endpoint_bindings eb
             WHERE eb.id = NEW.binding_id AND eb.endpoint_id = NEW.endpoint_id;
            IF eb_identity_id IS NULL OR eb_identity_id <> NEW.recipient_identity_id THEN
                RAISE EXCEPTION 'notification_attempts binding must belong to recipient_identity_id' USING ERRCODE = '23514';
            END IF;
        END IF;

        IF OLD.attempt_kind = 'RESERVE' AND NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
            IF NEW.request_id IS NOT NULL THEN
                SELECT o.provider INTO origin_provider
                  FROM foundation.request_channel_origins o
                 WHERE o.request_id = NEW.request_id;
            END IF;

            SELECT a.connection_id
              INTO pri_row
              FROM foundation.notification_attempts a
             WHERE a.source_id = NEW.source_id
               AND a.recipient_identity_id = NEW.recipient_identity_id
               AND a.purpose = NEW.purpose
               AND a.attempt_kind = 'PRIMARY';

            IF pri_row.connection_id IS NOT NULL THEN
                SELECT cc.provider INTO pri_provider
                  FROM foundation.channel_connections cc
                 WHERE cc.id = pri_row.connection_id;
            ELSE
                pri_provider := origin_provider;
            END IF;

            SELECT cc.provider INTO new_provider
              FROM foundation.channel_connections cc
             WHERE cc.id = NEW.connection_id;

            IF pri_provider IS NULL OR new_provider IS NULL OR new_provider = pri_provider THEN
                RAISE EXCEPTION 'Reserve attempt must target a different provider' USING ERRCODE = '23514';
            END IF;
        END IF;
    END IF;

    IF OLD.state IN ('SENT','FAILED') THEN
        RAISE EXCEPTION 'notification_attempts terminal state % cannot transition', OLD.state USING ERRCODE = '23514';
    ELSIF OLD.state = 'PENDING' THEN
        IF NEW.state <> 'PENDING' THEN
            NEW.settled_at := pg_catalog.clock_timestamp();
        END IF;
    ELSIF OLD.state = 'UNKNOWN' THEN
        IF NEW.state NOT IN ('SENT','FAILED') OR NEW.settled_by <> 'RECONCILE' THEN
            RAISE EXCEPTION 'notification_attempts UNKNOWN can only transition to SENT/FAILED via RECONCILE' USING ERRCODE = '23514';
        END IF;
        NEW.settled_at := pg_catalog.clock_timestamp();
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER notification_attempts_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.notification_attempts
    FOR EACH ROW EXECUTE FUNCTION foundation.notification_attempts_guard();
CREATE TRIGGER notification_attempts_reject_truncate
    BEFORE TRUNCATE ON foundation.notification_attempts
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.identity_notification_settings_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'identity_notification_settings cannot be deleted' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.setting_version <> 1 THEN
            RAISE EXCEPTION 'Initial setting_version must be 1' USING ERRCODE = '23514';
        END IF;
        NEW.updated_at := pg_catalog.clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.identity_id <> OLD.identity_id THEN
        RAISE EXCEPTION 'identity_id is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.setting_version <> OLD.setting_version + 1 THEN
        RAISE EXCEPTION 'setting_version must increment by 1' USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := pg_catalog.clock_timestamp();
    RETURN NEW;
END $$;

CREATE TRIGGER identity_notification_settings_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.identity_notification_settings
    FOR EACH ROW EXECUTE FUNCTION foundation.identity_notification_settings_guard();
CREATE TRIGGER identity_notification_settings_reject_truncate
    BEFORE TRUNCATE ON foundation.identity_notification_settings
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.endpoint_number_prompts_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    chg_identity_id uuid;
    chg_new_number_id uuid;
    eb_identity_id uuid;
    period_digest bytea;
    period_valid_from timestamptz;
    period_valid_to timestamptz;
    pr_record record;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'endpoint_number_prompts cannot be deleted' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'OPEN' OR NEW.last_shown_at IS NOT NULL OR NEW.proof_id IS NOT NULL
           OR NEW.answered_at IS NOT NULL OR NEW.audit_id IS NOT NULL THEN
            RAISE EXCEPTION 'endpoint_number_prompts must start OPEN with NULL show/answer fields' USING ERRCODE = '23514';
        END IF;
        SELECT inc.identity_id, inc.new_number_id INTO chg_identity_id, chg_new_number_id
          FROM foundation.identity_number_changes inc
         WHERE inc.id = NEW.number_change_id;
        IF chg_identity_id IS NULL OR chg_identity_id <> NEW.identity_id OR chg_new_number_id <> NEW.number_period_id THEN
            RAISE EXCEPTION 'endpoint_number_prompts number_change mismatch' USING ERRCODE = '23514';
        END IF;
        SELECT eb.identity_id INTO eb_identity_id
          FROM foundation.endpoint_bindings eb
         WHERE eb.id = NEW.binding_id AND eb.endpoint_id = NEW.endpoint_id;
        IF eb_identity_id IS NULL OR eb_identity_id <> NEW.identity_id THEN
            RAISE EXCEPTION 'endpoint_number_prompts binding must belong to identity' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF ROW(NEW.id, NEW.endpoint_id, NEW.binding_id, NEW.identity_id, NEW.number_change_id, NEW.number_period_id, NEW.created_at)
       IS DISTINCT FROM
       ROW(OLD.id, OLD.endpoint_id, OLD.binding_id, OLD.identity_id, OLD.number_change_id, OLD.number_period_id, OLD.created_at) THEN
        RAISE EXCEPTION 'endpoint_number_prompts identity columns are immutable' USING ERRCODE = '23514';
    END IF;

    IF OLD.state IN ('CONFIRMED','STALE') THEN
        RAISE EXCEPTION 'endpoint_number_prompts terminal state % cannot transition', OLD.state USING ERRCODE = '23514';
    ELSIF OLD.state = 'OPEN' THEN
        IF NEW.state = 'OPEN' THEN
            IF NEW.proof_id IS NOT NULL OR NEW.answered_at IS NOT NULL OR NEW.audit_id IS NOT NULL THEN
                RAISE EXCEPTION 'OPEN->OPEN update may only change last_shown_at' USING ERRCODE = '23514';
            END IF;
            RETURN NEW;
        END IF;
        IF NEW.state NOT IN ('CONFIRMED','DISMISSED','STALE') THEN
            RAISE EXCEPTION 'Invalid prompt transition from OPEN to %', NEW.state USING ERRCODE = '23514';
        END IF;
        NEW.answered_at := pg_catalog.clock_timestamp();
    ELSIF OLD.state = 'DISMISSED' THEN
        IF NEW.state NOT IN ('CONFIRMED','STALE') THEN
            RAISE EXCEPTION 'DISMISSED prompt can only transition to CONFIRMED or STALE' USING ERRCODE = '23514';
        END IF;
        IF NEW.last_shown_at IS DISTINCT FROM OLD.last_shown_at THEN
            RAISE EXCEPTION 'last_shown_at cannot change after leaving OPEN' USING ERRCODE = '23514';
        END IF;
        NEW.answered_at := pg_catalog.clock_timestamp();
    END IF;

    IF NEW.state = 'CONFIRMED' THEN
        SELECT pin.number_digest, pin.valid_from, pin.valid_to
          INTO period_digest, period_valid_from, period_valid_to
          FROM foundation.phone_identity_numbers pin
         WHERE pin.id = NEW.number_period_id AND pin.identity_id = NEW.identity_id;
        IF period_digest IS NULL OR period_valid_to IS NOT NULL THEN
            RAISE EXCEPTION 'Cannot confirm prompt for closed or missing period' USING ERRCODE = '23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM foundation.endpoint_bindings eb
             WHERE eb.endpoint_id = NEW.endpoint_id AND eb.identity_id = NEW.identity_id AND eb.state = 'ACTIVE'
        ) THEN
            RAISE EXCEPTION 'Cannot confirm prompt without active binding' USING ERRCODE = '23514';
        END IF;
        SELECT pr.endpoint_id, pr.number_digest, pr.received_at INTO pr_record
          FROM foundation.channel_proofs pr
         WHERE pr.id = NEW.proof_id;
        IF pr_record IS NULL OR pr_record.endpoint_id <> NEW.endpoint_id
           OR pr_record.number_digest <> period_digest OR pr_record.received_at < period_valid_from THEN
            RAISE EXCEPTION 'Prompt confirmation proof does not match current period' USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER endpoint_number_prompts_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.endpoint_number_prompts
    FOR EACH ROW EXECUTE FUNCTION foundation.endpoint_number_prompts_guard();
CREATE TRIGGER endpoint_number_prompts_reject_truncate
    BEFORE TRUNCATE ON foundation.endpoint_number_prompts
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE FUNCTION foundation.notification_outbox_skips_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'notification_outbox_skips is append-only' USING ERRCODE = '42501';
END $$;

CREATE TRIGGER notification_outbox_skips_guard
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.notification_outbox_skips
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.notification_outbox_skips_guard();

-- ACL: column-level grants only.
REVOKE ALL ON foundation.identity_notification_settings, foundation.endpoint_number_prompts,
    foundation.notification_attempts, foundation.notification_outbox_skips FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id, updated_at),
      INSERT (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id),
      UPDATE (reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id, updated_at)
    ON foundation.identity_notification_settings TO fixlevelup_runtime;

GRANT SELECT (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id, state,
              last_shown_at, proof_id, answered_at, audit_id, created_at),
      INSERT (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id),
      UPDATE (state, last_shown_at, proof_id, answered_at, audit_id)
    ON foundation.endpoint_number_prompts TO fixlevelup_runtime;

GRANT SELECT (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind, connection_id, endpoint_id,
              binding_id, outbox_event_id, request_version, client_status, template_code, template_version, state,
              in_flight, reconciliation_key, external_message_id, failure_code, settled_by, correlation_id,
              created_at, settled_at),
      INSERT (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind, connection_id, endpoint_id,
              binding_id, outbox_event_id, request_version, client_status, template_code, template_version, state,
              failure_code, settled_by, settled_at, reconciliation_key, correlation_id),
      UPDATE (state, in_flight, external_message_id, failure_code, settled_by, settled_at,
              endpoint_id, connection_id, binding_id)
    ON foundation.notification_attempts TO fixlevelup_runtime;

GRANT SELECT (outbox_event_id, reason, recorded_at),
      INSERT (outbox_event_id, reason)
    ON foundation.notification_outbox_skips TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.notification_attempts_guard(), foundation.identity_notification_settings_guard(),
    foundation.endpoint_number_prompts_guard(), foundation.notification_outbox_skips_guard(),
    foundation.p07_endpoint_number_current(uuid, uuid) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_endpoint_number_current(uuid, uuid) TO fixlevelup_runtime;

DO $$
DECLARE leaked text;
BEGIN
    SELECT pg_catalog.string_agg(c.relname, ', ') INTO leaked
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN (
           'identity_notification_settings','endpoint_number_prompts',
           'notification_attempts','notification_outbox_skips'
       )
       AND pg_catalog.has_table_privilege('fixlevelup_runtime', c.oid,
           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN');
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'P07-05a tables carry a table-level runtime privilege: %', leaked USING ERRCODE = '42501';
    END IF;
END $$;

COMMIT;
