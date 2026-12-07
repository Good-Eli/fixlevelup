-- 045 · 20261209000100_staff_pwa_core
-- STAFF-PWA-CORE (docs/STAFF-PWA-CORE-CONTRACT.md §1):
--   - Extends foundation.web_sessions with STAFF_PWA channel, device_label, last_seen_at
--   - Extends foundation.staff_web_credentials with must_change_password, updated_at
--   - Adds 5 staff notification & throttle tables with 3VL-safe CHECKs and guard triggers
--   - Updates foundation.cleanup_web_sessions() to purge child staff_push_subscriptions before web_sessions
--   - Seeds 3 RBAC permissions (staff.credentials.manage, staff.self.push.manage, staff.self.alertchannels.manage)
--     with D89 admin-only guard on staff.credentials.manage
--   - Strictly per-column grants for fixlevelup_runtime (zero table-level privileges on new tables)
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------------------
-- 1. Extend foundation.web_sessions and foundation.staff_web_credentials
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.web_sessions
    ADD COLUMN device_label varchar(80),
    ADD COLUMN last_seen_at timestamptz(6) NOT NULL DEFAULT statement_timestamp();

ALTER TABLE foundation.web_sessions
    DROP CONSTRAINT web_sessions_channel_check,
    ADD CONSTRAINT web_sessions_channel_check
        CHECK (channel IN ('CRM', 'STAFF_TELEGRAM', 'STAFF_PWA'));

ALTER TABLE foundation.web_sessions
    DROP CONSTRAINT web_sessions_channel_pair_check,
    ADD CONSTRAINT web_sessions_channel_pair_check
        CHECK (
            (channel IN ('CRM', 'STAFF_PWA')
                AND initdata_digest IS NULL
                AND initdata_exchanged_at IS NULL
                AND telegram_link_id IS NULL)
            OR
            (channel = 'STAFF_TELEGRAM'
                AND initdata_digest IS NOT NULL
                AND initdata_exchanged_at IS NOT NULL
                AND telegram_link_id IS NOT NULL)
        );

ALTER TABLE foundation.web_sessions
    ADD CONSTRAINT web_sessions_device_label_check
        CHECK (device_label IS NULL OR (length(btrim(device_label)) BETWEEN 1 AND 80));

CREATE INDEX web_sessions_staff_active_idx
    ON foundation.web_sessions(staff_id, channel, idle_expires_at DESC)
    WHERE revoked_at IS NULL;

ALTER TABLE foundation.staff_web_credentials
    ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
    ADD COLUMN updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp();

-- ---------------------------------------------------------------------------
-- 2. New staff notification & throttle tables
-- ---------------------------------------------------------------------------

-- 2.1 Web Push VAPID subscriptions
CREATE TABLE foundation.staff_push_subscriptions (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    staff_id          uuid NOT NULL,
    session_id        uuid NOT NULL,
    endpoint          text NOT NULL,
    endpoint_sha256   char(64) NOT NULL,
    p256dh            text NOT NULL,
    auth_secret       text NOT NULL,
    device_label      varchar(80),
    state             varchar(16) NOT NULL DEFAULT 'ACTIVE',
    revoked_at        timestamptz(6),
    revoked_reason    varchar(32),
    created_at        timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
    last_delivered_at timestamptz(6),
    CONSTRAINT staff_push_subscriptions_staff_id_fkey FOREIGN KEY (staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_push_subscriptions_session_id_fkey FOREIGN KEY (session_id)
        REFERENCES foundation.web_sessions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_push_subscriptions_endpoint_check
        CHECK (char_length(endpoint) BETWEEN 16 AND 2008 AND endpoint ~ '^https://[^[:space:]]+$'),
    CONSTRAINT staff_push_subscriptions_endpoint_sha256_check
        CHECK (endpoint_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT staff_push_subscriptions_p256dh_check
        CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
    CONSTRAINT staff_push_subscriptions_auth_secret_check
        CHECK (auth_secret ~ '^[A-Za-z0-9_-]{22}$'),
    CONSTRAINT staff_push_subscriptions_device_label_check
        CHECK (device_label IS NULL OR (length(btrim(device_label)) BETWEEN 1 AND 80)),
    CONSTRAINT staff_push_subscriptions_state_check
        CHECK (state IN ('ACTIVE', 'REVOKED')),
    CONSTRAINT staff_push_subscriptions_revocation_check
        CHECK (
            (state = 'ACTIVE' AND revoked_at IS NULL AND revoked_reason IS NULL)
            OR (state = 'REVOKED'
                AND revoked_at IS NOT NULL
                AND revoked_reason IS NOT NULL
                AND revoked_reason IN (
                    'USER_UNSUBSCRIBED',
                    'SESSION_REVOKED',
                    'ENDPOINT_GONE',
                    'ADMIN_REVOKED',
                    'REPLACED'
                ))
        )
);

CREATE UNIQUE INDEX staff_push_subscriptions_staff_endpoint_active_key
    ON foundation.staff_push_subscriptions(staff_id, endpoint_sha256)
    WHERE state = 'ACTIVE';

CREATE INDEX staff_push_subscriptions_session_idx
    ON foundation.staff_push_subscriptions(session_id);

CREATE FUNCTION foundation.staff_push_subscriptions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'ACTIVE' THEN
            RAISE EXCEPTION 'Push subscription must start ACTIVE'
                USING ERRCODE = '23514', CONSTRAINT = 'staff_push_subscriptions_initial_state_guard';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM foundation.web_sessions ws
            WHERE ws.id = NEW.session_id
              AND ws.staff_id = NEW.staff_id
              AND ws.channel IN ('CRM', 'STAFF_PWA')
        ) THEN
            RAISE EXCEPTION 'Push subscription requires a CRM or STAFF_PWA session of the same staff member'
                USING ERRCODE = '23514', CONSTRAINT = 'staff_push_subscriptions_session_guard';
        END IF;
        RETURN NEW;
    END IF;

    IF ROW(NEW.id, NEW.staff_id, NEW.session_id, NEW.endpoint, NEW.endpoint_sha256, NEW.p256dh, NEW.auth_secret, NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.staff_id, OLD.session_id, OLD.endpoint, OLD.endpoint_sha256, OLD.p256dh, OLD.auth_secret, OLD.created_at) THEN
        RAISE EXCEPTION 'Push subscription identity and cryptographic keys are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_push_subscriptions_immutable_guard';
    END IF;

    IF OLD.state = 'REVOKED' THEN
        RAISE EXCEPTION 'Revoked push subscription cannot be modified or reactivated'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_push_subscriptions_terminal_guard';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER staff_push_subscriptions_guard
    BEFORE INSERT OR UPDATE ON foundation.staff_push_subscriptions
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_push_subscriptions_guard();

-- 2.2 One-time link tokens for optional MAX / VK alert mirroring
CREATE TABLE foundation.staff_channel_alert_link_tokens (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    staff_id    uuid NOT NULL,
    provider    varchar(8) NOT NULL,
    code_hash   char(64) NOT NULL,
    state       varchar(16) NOT NULL DEFAULT 'ISSUED',
    created_at  timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
    expires_at  timestamptz(6) NOT NULL,
    consumed_at timestamptz(6),
    CONSTRAINT staff_channel_alert_link_tokens_staff_id_fkey FOREIGN KEY (staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_channel_alert_link_tokens_provider_check
        CHECK (provider IN ('VK', 'MAX')),
    CONSTRAINT staff_channel_alert_link_tokens_code_hash_key UNIQUE (code_hash),
    CONSTRAINT staff_channel_alert_link_tokens_code_hash_check
        CHECK (code_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT staff_channel_alert_link_tokens_state_check
        CHECK (state IN ('ISSUED', 'CONSUMED', 'EXPIRED', 'REVOKED')),
    CONSTRAINT staff_channel_alert_link_tokens_expiry_check
        CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '30 minutes'),
    CONSTRAINT staff_channel_alert_link_tokens_consumed_check
        CHECK ((state = 'CONSUMED' AND consumed_at IS NOT NULL)
            OR (state <> 'CONSUMED' AND consumed_at IS NULL))
);

CREATE INDEX staff_channel_alert_link_tokens_staff_provider_idx
    ON foundation.staff_channel_alert_link_tokens(staff_id, provider, created_at DESC);

CREATE FUNCTION foundation.staff_channel_alert_link_tokens_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'ISSUED' THEN
            RAISE EXCEPTION 'Alert channel link token must start ISSUED'
                USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_link_tokens_initial_guard';
        END IF;
        RETURN NEW;
    END IF;

    IF ROW(NEW.id, NEW.staff_id, NEW.provider, NEW.code_hash, NEW.created_at, NEW.expires_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.staff_id, OLD.provider, OLD.code_hash, OLD.created_at, OLD.expires_at) THEN
        RAISE EXCEPTION 'Alert channel link token key fields are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_link_tokens_immutable_guard';
    END IF;

    IF OLD.state <> 'ISSUED' THEN
        RAISE EXCEPTION 'Terminal alert channel link token cannot transition'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_link_tokens_terminal_guard';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER staff_channel_alert_link_tokens_guard
    BEFORE INSERT OR UPDATE ON foundation.staff_channel_alert_link_tokens
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_channel_alert_link_tokens_guard();

-- 2.3 Linked personal MAX / VK alert channel (strictly separate from client phone_identities)
CREATE TABLE foundation.staff_channel_alert_links (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    staff_id         uuid NOT NULL,
    provider         varchar(8) NOT NULL,
    connection_id    uuid NOT NULL,
    external_subject varchar(160) NOT NULL,
    enabled          boolean NOT NULL DEFAULT true,
    state            varchar(16) NOT NULL DEFAULT 'ACTIVE',
    linked_at        timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
    revoked_at       timestamptz(6),
    CONSTRAINT staff_channel_alert_links_staff_id_fkey FOREIGN KEY (staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_channel_alert_links_connection_id_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_channel_alert_links_provider_check
        CHECK (provider IN ('VK', 'MAX')),
    CONSTRAINT staff_channel_alert_links_subject_check
        CHECK (length(btrim(external_subject)) BETWEEN 1 AND 160),
    CONSTRAINT staff_channel_alert_links_state_check
        CHECK (state IN ('ACTIVE', 'REVOKED')),
    CONSTRAINT staff_channel_alert_links_revocation_check
        CHECK ((state = 'ACTIVE' AND revoked_at IS NULL)
            OR (state = 'REVOKED' AND revoked_at IS NOT NULL))
);

CREATE UNIQUE INDEX staff_channel_alert_links_staff_provider_active_key
    ON foundation.staff_channel_alert_links(staff_id, provider)
    WHERE state = 'ACTIVE';

CREATE UNIQUE INDEX staff_channel_alert_links_conn_subject_active_key
    ON foundation.staff_channel_alert_links(connection_id, external_subject)
    WHERE state = 'ACTIVE';

CREATE FUNCTION foundation.staff_channel_alert_links_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM foundation.channel_connections c
        WHERE c.id = NEW.connection_id
          AND c.provider = NEW.provider
          AND (TG_OP = 'UPDATE' OR c.state = 'ACTIVE')
    ) THEN
        RAISE EXCEPTION 'Alert channel link requires a matching channel connection'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_links_connection_guard';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'ACTIVE' THEN
            RAISE EXCEPTION 'Alert channel link must start ACTIVE'
                USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_links_initial_guard';
        END IF;
        RETURN NEW;
    END IF;

    IF ROW(NEW.id, NEW.staff_id, NEW.provider, NEW.connection_id, NEW.external_subject, NEW.linked_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.staff_id, OLD.provider, OLD.connection_id, OLD.external_subject, OLD.linked_at) THEN
        RAISE EXCEPTION 'Alert channel link identity fields are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_links_immutable_guard';
    END IF;

    IF OLD.state = 'REVOKED' THEN
        RAISE EXCEPTION 'Revoked alert channel link cannot be modified or reactivated'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_channel_alert_links_terminal_guard';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER staff_channel_alert_links_guard
    BEFORE INSERT OR UPDATE ON foundation.staff_channel_alert_links
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_channel_alert_links_guard();

-- 2.4 Append-only staff notification delivery journal
CREATE TABLE foundation.staff_notification_deliveries (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id    uuid NOT NULL,
    staff_id    uuid NOT NULL,
    transport   varchar(16) NOT NULL,
    target_id   uuid NOT NULL,
    event_type  varchar(40) NOT NULL,
    status      varchar(16) NOT NULL,
    http_status integer,
    error_code  varchar(64),
    created_at  timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
    CONSTRAINT staff_notification_deliveries_staff_id_fkey FOREIGN KEY (staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT staff_notification_deliveries_transport_check
        CHECK (transport IN ('WEB_PUSH', 'VK_MIRROR', 'MAX_MIRROR')),
    CONSTRAINT staff_notification_deliveries_event_type_check
        CHECK (length(btrim(event_type)) BETWEEN 1 AND 40),
    CONSTRAINT staff_notification_deliveries_status_check
        CHECK (status IN ('SENT', 'RETRYABLE_FAIL', 'PERMANENT_FAIL', 'SKIPPED_INACTIVE')),
    CONSTRAINT staff_notification_deliveries_http_status_check
        CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
    CONSTRAINT staff_notification_deliveries_error_code_check
        CHECK (error_code IS NULL OR length(btrim(error_code)) BETWEEN 1 AND 64),
    CONSTRAINT staff_notification_deliveries_event_transport_target_key
        UNIQUE (event_id, transport, target_id)
);

CREATE INDEX staff_notification_deliveries_staff_created_idx
    ON foundation.staff_notification_deliveries(staff_id, created_at DESC);

CREATE FUNCTION foundation.staff_notification_deliveries_immutable_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'staff_notification_deliveries is append-only'
        USING ERRCODE = '23514', CONSTRAINT = 'staff_notification_deliveries_append_only_guard';
END $$;

CREATE TRIGGER staff_notification_deliveries_immutable_guard
    BEFORE UPDATE OR DELETE ON foundation.staff_notification_deliveries
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_notification_deliveries_immutable_guard();

-- 2.5 Transactional throttle buckets for push test (3/5m) and alert link tokens (5/15m)
CREATE TABLE foundation.staff_notification_throttle_buckets (
    bucket_type    varchar(24) NOT NULL,
    bucket_key     char(64) NOT NULL,
    window_start   timestamptz(6) NOT NULL,
    window_seconds integer NOT NULL,
    counter        integer NOT NULL DEFAULT 1,
    CONSTRAINT staff_notification_throttle_buckets_pkey
        PRIMARY KEY (bucket_type, bucket_key, window_start),
    CONSTRAINT staff_notification_throttle_buckets_type_check
        CHECK (bucket_type IN ('PUSH_TEST', 'ALERT_LINK_TOKEN')),
    CONSTRAINT staff_notification_throttle_buckets_key_check
        CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT staff_notification_throttle_buckets_window_check
        CHECK ((bucket_type = 'PUSH_TEST' AND window_seconds = 300)
            OR (bucket_type = 'ALERT_LINK_TOKEN' AND window_seconds = 900)),
    CONSTRAINT staff_notification_throttle_buckets_counter_check
        CHECK (counter >= 1)
);

CREATE FUNCTION foundation.staff_notification_throttle_buckets_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF ROW(NEW.bucket_type, NEW.bucket_key, NEW.window_start, NEW.window_seconds)
       IS DISTINCT FROM ROW(OLD.bucket_type, OLD.bucket_key, OLD.window_start, OLD.window_seconds) THEN
        RAISE EXCEPTION 'Throttle bucket key and window_seconds are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_notification_throttle_buckets_key_guard';
    END IF;
    IF NEW.counter IS DISTINCT FROM OLD.counter + 1 THEN
        RAISE EXCEPTION 'Throttle bucket counter must increment monotonically by 1'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_notification_throttle_buckets_counter_guard';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER staff_notification_throttle_buckets_guard
    BEFORE UPDATE ON foundation.staff_notification_throttle_buckets
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_notification_throttle_buckets_guard();

-- ---------------------------------------------------------------------------
-- 3. Update foundation.cleanup_web_sessions() to purge child push rows first
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION foundation.cleanup_web_sessions() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    candidate_ids uuid[];
    deleted_count integer;
BEGIN
    SELECT array_agg(c.id) INTO candidate_ids
    FROM (
        SELECT ws.id
        FROM foundation.web_sessions ws
        WHERE ws.absolute_expires_at <= statement_timestamp() - INTERVAL '30 days'
           OR (ws.revoked_at IS NOT NULL AND ws.revoked_at <= statement_timestamp() - INTERVAL '30 days')
        ORDER BY LEAST(ws.absolute_expires_at, COALESCE(ws.revoked_at, ws.absolute_expires_at)), ws.id
        LIMIT 100
        FOR UPDATE OF ws SKIP LOCKED
    ) c;

    IF candidate_ids IS NULL OR array_length(candidate_ids, 1) IS NULL THEN
        RETURN 0;
    END IF;

    DELETE FROM foundation.staff_push_subscriptions
    WHERE session_id = ANY(candidate_ids);

    WITH deleted AS (
        DELETE FROM foundation.web_sessions
        WHERE id = ANY(candidate_ids)
        RETURNING 1
    )
    SELECT count(*)::integer INTO deleted_count FROM deleted;

    RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION foundation.cleanup_web_sessions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION foundation.cleanup_web_sessions() TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 4. RBAC permissions (009-compatible) and D89 admin-only guard
-- ---------------------------------------------------------------------------
INSERT INTO foundation.permissions (code, module, description, protected) VALUES
    ('staff.credentials.manage', 'staff', 'Первичная выдача и сброс веб-учётных данных и отзыв сессий сотрудников', false),
    ('staff.self.push.manage', 'staff', 'Управление собственными подписками Web Push и тестовый пуш', false),
    ('staff.self.alertchannels.manage', 'staff', 'Управление привязкой личного мессенджера для дубля оповещений', false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
    SELECT r.id, 'staff.credentials.manage', 'GLOBAL', true
    FROM foundation.roles r
    WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
ON CONFLICT (role_id, permission_code) DO NOTHING;

INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
    SELECT r.id, p.code, 'SELF', true
    FROM foundation.roles r
    CROSS JOIN foundation.permissions p
    WHERE r.role_type = 'SYSTEM'
      AND r.code IN ('TECHNICIAN', 'MANAGER', 'ADMIN')
      AND p.code IN ('staff.self.push.manage', 'staff.self.alertchannels.manage')
ON CONFLICT (role_id, permission_code) DO NOTHING;

CREATE FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF (TG_OP = 'UPDATE' AND OLD.permission_code = 'staff.credentials.manage'
        AND (NEW.permission_code IS DISTINCT FROM OLD.permission_code OR NEW.role_id IS DISTINCT FROM OLD.role_id))
       OR (NEW.permission_code = 'staff.credentials.manage' AND (
            NEW.scope_type IS DISTINCT FROM 'GLOBAL'
            OR NOT EXISTS (
                SELECT 1 FROM foundation.roles r
                WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
            ))) THEN
        RAISE EXCEPTION 'staff.credentials.manage may only be granted to SYSTEM ADMIN with GLOBAL scope'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_credentials_role_permissions_admin_only';
    END IF;
    RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard() FROM PUBLIC, fixlevelup_runtime;

CREATE TRIGGER staff_credentials_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard();

-- ---------------------------------------------------------------------------
-- 5. Revoke everything and grant strictly per-column privileges to fixlevelup_runtime
-- ---------------------------------------------------------------------------
REVOKE ALL ON
    foundation.staff_push_subscriptions,
    foundation.staff_channel_alert_link_tokens,
    foundation.staff_channel_alert_links,
    foundation.staff_notification_deliveries,
    foundation.staff_notification_throttle_buckets
    FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON FUNCTION
    foundation.staff_push_subscriptions_guard(),
    foundation.staff_channel_alert_link_tokens_guard(),
    foundation.staff_channel_alert_links_guard(),
    foundation.staff_notification_deliveries_immutable_guard(),
    foundation.staff_notification_throttle_buckets_guard()
    FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (device_label, last_seen_at),
      INSERT (device_label, last_seen_at),
      UPDATE (token_hash, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at)
    ON foundation.web_sessions TO fixlevelup_runtime;

GRANT SELECT (must_change_password, updated_at),
      INSERT (staff_id, login, password_hash, must_change_password, updated_at),
      UPDATE (password_hash, must_change_password, updated_at)
    ON foundation.staff_web_credentials TO fixlevelup_runtime;

GRANT SELECT (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label, state, revoked_at, revoked_reason, created_at, last_delivered_at),
      INSERT (id, staff_id, session_id, endpoint, endpoint_sha256, p256dh, auth_secret, device_label, state, created_at),
      UPDATE (device_label, state, revoked_at, revoked_reason, last_delivered_at)
    ON foundation.staff_push_subscriptions TO fixlevelup_runtime;

GRANT SELECT (id, staff_id, provider, code_hash, state, created_at, expires_at, consumed_at),
      INSERT (id, staff_id, provider, code_hash, state, created_at, expires_at),
      UPDATE (state, consumed_at)
    ON foundation.staff_channel_alert_link_tokens TO fixlevelup_runtime;

GRANT SELECT (id, staff_id, provider, connection_id, external_subject, enabled, state, linked_at, revoked_at),
      INSERT (id, staff_id, provider, connection_id, external_subject, enabled, state, linked_at),
      UPDATE (enabled, state, revoked_at)
    ON foundation.staff_channel_alert_links TO fixlevelup_runtime;

GRANT SELECT (id, event_id, staff_id, transport, target_id, event_type, status, http_status, error_code, created_at),
      INSERT (id, event_id, staff_id, transport, target_id, event_type, status, http_status, error_code, created_at)
    ON foundation.staff_notification_deliveries TO fixlevelup_runtime;

GRANT SELECT (bucket_type, bucket_key, window_start, window_seconds, counter),
      INSERT (bucket_type, bucket_key, window_start, window_seconds, counter),
      UPDATE (counter)
    ON foundation.staff_notification_throttle_buckets TO fixlevelup_runtime;

DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'staff_push_subscriptions',
        'staff_channel_alert_link_tokens',
        'staff_channel_alert_links',
        'staff_notification_deliveries',
        'staff_notification_throttle_buckets'
    ] LOOP
        IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
