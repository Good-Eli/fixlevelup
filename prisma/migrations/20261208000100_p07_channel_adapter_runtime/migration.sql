-- 044 · 20261208000100_p07_channel_adapter_runtime
-- P07-ADAPTER-CORE (docs/P07-ADAPTER-CONTRACT.md §5.1; D55, D60, D61, D65, D104, D106, D108, D114):
-- the shared runtime of the client messengers. Six foundation tables (durable webhook inbox with
-- retention/scrub, reversible permission events and their current projection, the single Living Card,
-- the opaque button tokens and the A2 intake-builder state), their guards, the SECURITY DEFINER
-- retention/scrub procedures and the strictly per-column runtime ACL. Additive deltas: the MAX
-- `DECLINED` consent action on `channel_binding_consent_changes`, the isolated-lineage guard of
-- `request_effect_guard()`, and the D114 estimate-fault/express-threshold columns with their pricing
-- guards. No table-level privilege is ever granted to `fixlevelup_runtime`.
BEGIN;

SET LOCAL search_path = pg_catalog;

-- ===========================================================================
-- 044 · P07 Channel Adapter Runtime (P07-ADAPTER-CORE)
-- (docs/P07-ADAPTER-CONTRACT.md §5.1; D55, D60, D61, D65, D104, D106, D108, D114)
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Durable inbox входящих событий вебхуков (D55, D60, D61, D65, D106).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_inbox (
    id                          uuid PRIMARY KEY,
    connection_id               uuid NOT NULL,
    environment                 varchar(16) NOT NULL,
    subject                     varchar(160) NOT NULL,
    chat_address                varchar(160) NOT NULL,
    external_event_id           varchar(160) NOT NULL,
    event_kind                  varchar(16) NOT NULL,
    dedupe_key                  varchar(200) NOT NULL,
    payload_sha256              varchar(64) NOT NULL,
    received_at                 timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    state                       varchar(16) NOT NULL DEFAULT 'RECEIVED',
    processed_at                timestamptz,
    pii_scrubbed_at             timestamptz,
    -- D55/D61: разобранное доказательство номера (очищается в NULL при PROCESSED/IGNORED).
    proof_method                varchar(32),
    proof_key_id                varchar(64),
    proof_wrapped_dek           bytea,
    proof_number_nonce          bytea,
    proof_number_cipher         bytea,
    proof_number_tag            bytea,
    proof_aad_context           varchar(128),
    proof_issued_at             timestamptz,
    proof_expires_at            timestamptz,
    proof_fresh                 boolean,
    proof_admission_id          uuid,
    -- D60: привязка отправителя к контакту.
    sender_link_kind            varchar(32),
    sender_link_contact_user_id varchar(64),
    sender_link_from_id         varchar(64),
    sender_link_user_id         varchar(64),
    -- D65: зашифрованный текст обращения (очищается в NULL при PROCESSED/IGNORED).
    text_key_id                 varchar(64),
    text_wrapped_dek            bytea,
    text_nonce                  bytea,
    text_cipher                 bytea,
    text_tag                    bytea,
    text_aad_context            varchar(128),
    CONSTRAINT channel_inbox_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_inbox_proof_admission_fkey FOREIGN KEY (proof_admission_id)
        REFERENCES foundation.channel_proof_admission_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_inbox_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_inbox_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_chat_address_check CHECK (length(chat_address) BETWEEN 1 AND 160 AND chat_address ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_external_event_check CHECK (length(external_event_id) BETWEEN 1 AND 160 AND external_event_id ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_dedupe_key_check CHECK (length(dedupe_key) BETWEEN 1 AND 200 AND dedupe_key ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_kind_check CHECK (
        event_kind IN ('MESSAGE','CALLBACK','CONTACT','PERMISSION','LIFECYCLE','HANDSHAKE')),
    CONSTRAINT channel_inbox_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_inbox_state_check CHECK (state IN ('RECEIVED','PROCESSED','FAILED','IGNORED')),
    CONSTRAINT channel_inbox_processed_check CHECK (
        (state IN ('PROCESSED','FAILED','IGNORED')) = (processed_at IS NOT NULL)),
    CONSTRAINT channel_inbox_proof_method_check CHECK (
        proof_method IS NULL OR proof_method IN ('TG_CONTACT_REQUEST','MAX_BOT_CONTACT','MAX_MINIAPP_CONTACT','SYNTHETIC_TEST')),
    -- 3VL-safe, выровнено с 040:239: clock skew (proof_issued_at > received_at) даёт proof_fresh = false без 23514.
    CONSTRAINT channel_inbox_proof_check CHECK (
        (proof_method IS NULL AND proof_key_id IS NULL AND proof_wrapped_dek IS NULL
            AND proof_number_nonce IS NULL AND proof_number_cipher IS NULL AND proof_number_tag IS NULL
            AND proof_aad_context IS NULL AND proof_issued_at IS NULL AND proof_expires_at IS NULL
            AND proof_fresh IS NULL AND proof_admission_id IS NULL)
     OR (proof_method IS NOT NULL AND proof_key_id IS NOT NULL AND proof_wrapped_dek IS NOT NULL
            AND proof_number_nonce IS NOT NULL AND proof_number_cipher IS NOT NULL AND proof_number_tag IS NOT NULL
            AND proof_aad_context IS NOT NULL AND proof_issued_at IS NOT NULL AND proof_expires_at IS NOT NULL
            AND proof_fresh IS NOT NULL AND proof_admission_id IS NOT NULL
            AND length(proof_key_id) BETWEEN 1 AND 64 AND proof_key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(proof_wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(proof_number_nonce) = 12
            AND pg_catalog.octet_length(proof_number_cipher) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(proof_number_tag) = 16
            AND length(proof_aad_context) BETWEEN 8 AND 128 AND proof_aad_context ~ '[^[:space:]]'
            AND proof_issued_at < proof_expires_at
            AND proof_fresh = (proof_issued_at <= received_at AND received_at <= proof_expires_at AND proof_issued_at < proof_expires_at))),
    -- 3VL-safe sender_link check + строгое соответствие proof_method <-> sender_link_kind (без UNKNOWN).
    CONSTRAINT channel_inbox_sender_link_check CHECK (
        (sender_link_kind IS NULL
            AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL
            AND sender_link_user_id IS NULL)
     OR (sender_link_kind IS NOT NULL AND (
            (sender_link_kind = 'TG_USER_ID_MATCH'
                AND sender_link_contact_user_id IS NOT NULL AND sender_link_contact_user_id ~ '[^[:space:]]'
                AND sender_link_from_id IS NOT NULL AND sender_link_from_id ~ '[^[:space:]]'
                AND sender_link_user_id IS NULL)
         OR (sender_link_kind = 'MAX_MINIAPP_HMAC'
                AND sender_link_user_id IS NOT NULL AND sender_link_user_id ~ '[^[:space:]]'
                AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL)
         OR (sender_link_kind IN ('MAX_BOT_HMAC','SYNTHETIC')
                AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL
                AND sender_link_user_id IS NULL)
     ))),
    CONSTRAINT channel_inbox_proof_sender_pair_check CHECK (
        (proof_method IS NULL AND sender_link_kind IS NULL)
     OR (proof_method IS NOT NULL AND sender_link_kind IS NOT NULL AND (
            (proof_method = 'TG_CONTACT_REQUEST'  AND sender_link_kind = 'TG_USER_ID_MATCH')
         OR (proof_method = 'MAX_BOT_CONTACT'     AND sender_link_kind = 'MAX_BOT_HMAC')
         OR (proof_method = 'MAX_MINIAPP_CONTACT' AND sender_link_kind = 'MAX_MINIAPP_HMAC')
         OR (proof_method = 'SYNTHETIC_TEST'      AND sender_link_kind = 'SYNTHETIC')
     ))),
    -- 3VL-safe: либо все поля текста заполнены, либо все NULL.
    CONSTRAINT channel_inbox_text_check CHECK (
        (text_key_id IS NULL AND text_wrapped_dek IS NULL AND text_nonce IS NULL
            AND text_cipher IS NULL AND text_tag IS NULL AND text_aad_context IS NULL)
     OR (text_key_id IS NOT NULL AND text_wrapped_dek IS NOT NULL AND text_nonce IS NOT NULL
            AND text_cipher IS NOT NULL AND text_tag IS NOT NULL AND text_aad_context IS NOT NULL
            AND length(text_key_id) BETWEEN 1 AND 64 AND text_key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(text_wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(text_nonce) = 12
            AND pg_catalog.octet_length(text_cipher) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(text_tag) = 16
            AND length(text_aad_context) BETWEEN 8 AND 128 AND text_aad_context ~ '[^[:space:]]')),
    CONSTRAINT channel_inbox_scrub_consistency_check CHECK (
        (pii_scrubbed_at IS NULL) OR (proof_method IS NULL AND sender_link_kind IS NULL AND text_key_id IS NULL)),
    -- D106: при переходе в PROCESSED/IGNORED все поля доказательства и текста обязаны быть NULL.
    CONSTRAINT channel_inbox_terminal_scrub_check CHECK (
        state NOT IN ('PROCESSED','IGNORED')
        OR (proof_method IS NULL AND text_key_id IS NULL AND pii_scrubbed_at IS NOT NULL))
);

CREATE UNIQUE INDEX channel_inbox_dedupe_key
    ON foundation.channel_inbox(connection_id, dedupe_key);
CREATE INDEX channel_inbox_pending_idx
    ON foundation.channel_inbox(connection_id, received_at) WHERE state = 'RECEIVED';
CREATE INDEX channel_inbox_retention_pii_idx
    ON foundation.channel_inbox(received_at)
    WHERE pii_scrubbed_at IS NULL;
CREATE INDEX channel_inbox_retention_delete_idx
    ON foundation.channel_inbox(received_at);

CREATE FUNCTION foundation.channel_inbox_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF (OLD.pii_scrubbed_at IS NULL
            AND NOT (OLD.proof_method IS NULL AND OLD.sender_link_kind IS NULL AND OLD.text_key_id IS NULL))
           OR OLD.received_at > pg_catalog.clock_timestamp() - interval '30 days' THEN
            RAISE EXCEPTION 'channel_inbox premature or unscrubbed delete forbidden' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;
    IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') AND NEW.proof_admission_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proof_admission_records r
             WHERE r.id = NEW.proof_admission_id
               AND r.connection_id = NEW.connection_id
               AND r.external_event_id = NEW.external_event_id
        ) THEN
            RAISE EXCEPTION 'channel_inbox proof_admission_id ownership mismatch' USING ERRCODE = '23514';
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.environment IS DISTINCT FROM OLD.environment OR NEW.subject IS DISTINCT FROM OLD.subject
            OR NEW.chat_address IS DISTINCT FROM OLD.chat_address
            OR NEW.external_event_id IS DISTINCT FROM OLD.external_event_id
            OR NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
            OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
            OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
            RAISE EXCEPTION 'channel_inbox immutable identity/dedupe fields' USING ERRCODE = '23514';
        END IF;
        IF OLD.state IN ('PROCESSED','IGNORED') AND NEW.state IS DISTINCT FROM OLD.state THEN
            RAISE EXCEPTION 'channel_inbox terminal state is immutable' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_inbox_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_inbox
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_inbox_guard();
CREATE TRIGGER channel_inbox_reject_truncate BEFORE TRUNCATE ON foundation.channel_inbox
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- D106/D13: затирание застрявших ПД (<= 7 сут), удаление метаданных дедупликации (30 сут)
-- и bounded cleanup истёкших токенов/черновиков конструктора А2.
CREATE FUNCTION foundation.channel_inbox_purge_retention(
    p_now timestamptz DEFAULT pg_catalog.clock_timestamp(),
    p_pii_ttl interval DEFAULT interval '7 days',
    p_dedupe_ttl interval DEFAULT interval '30 days'
) RETURNS TABLE(scrubbed_count bigint, deleted_count bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_clock    timestamptz := pg_catalog.clock_timestamp();
    v_cutoff   timestamptz;
    v_scrubbed bigint := 0;
    v_deleted  bigint := 0;
BEGIN
    IF p_now IS NULL OR p_pii_ttl IS NULL OR p_dedupe_ttl IS NULL
       OR p_pii_ttl < interval '7 days' OR p_pii_ttl > interval '30 days'
       OR p_dedupe_ttl < interval '30 days' OR p_dedupe_ttl > interval '365 days'
       OR p_now > v_clock + interval '1 minute' THEN
        RAISE EXCEPTION 'Invalid retention parameters' USING ERRCODE = '22023';
    END IF;

    -- Защита от 23514 в channel_inbox_guard при допуске +1 мин для p_now.
    v_cutoff := LEAST(p_now, v_clock);

    -- Затирание ПД и фиксация pii_scrubbed_at (включая non-PII RECEIVED/FAILED строки) батчами по 500 строк.
    UPDATE foundation.channel_inbox
       SET proof_method = NULL, proof_key_id = NULL, proof_wrapped_dek = NULL,
           proof_number_nonce = NULL, proof_number_cipher = NULL, proof_number_tag = NULL,
           proof_aad_context = NULL, proof_issued_at = NULL, proof_expires_at = NULL,
           proof_fresh = NULL, proof_admission_id = NULL,
           sender_link_kind = NULL, sender_link_contact_user_id = NULL,
           sender_link_from_id = NULL, sender_link_user_id = NULL,
           text_key_id = NULL, text_wrapped_dek = NULL, text_nonce = NULL,
           text_cipher = NULL, text_tag = NULL, text_aad_context = NULL,
           pii_scrubbed_at = v_cutoff
     WHERE id IN (
         SELECT id FROM foundation.channel_inbox
          WHERE pii_scrubbed_at IS NULL
            AND received_at <= v_cutoff - p_pii_ttl
          ORDER BY received_at ASC
          LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS v_scrubbed = ROW_COUNT;

    DELETE FROM foundation.channel_inbox
     WHERE id IN (
         SELECT id FROM foundation.channel_inbox
          WHERE received_at <= v_cutoff - p_dedupe_ttl
            AND (pii_scrubbed_at IS NOT NULL
                 OR (proof_method IS NULL AND sender_link_kind IS NULL AND text_key_id IS NULL))
          ORDER BY received_at ASC
          LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    -- Bounded cleanup истёкших UI-токенов и просроченных/закрытых состояний конструктора А2.
    DELETE FROM foundation.channel_ui_actions
     WHERE token IN (
         SELECT token FROM foundation.channel_ui_actions
          WHERE expires_at <= v_cutoff - interval '1 day'
          ORDER BY expires_at ASC LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    DELETE FROM foundation.channel_intake_builder_states
     WHERE id IN (
         SELECT id FROM foundation.channel_intake_builder_states
          WHERE expires_at <= v_cutoff
             OR (submitted_at IS NOT NULL AND submitted_at <= v_cutoff - interval '7 days')
          ORDER BY updated_at ASC LIMIT 500
          FOR UPDATE SKIP LOCKED
     );

    RETURN QUERY SELECT v_scrubbed, v_deleted;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Обратимые разрешения на сообщения (ALLOWED | DENIED).
--    ВАЖНО: блокировка бота пользователем НИКОГДА не меняет channel_endpoints.state = 'REVOKED'.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_permission_events (
    id               uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    endpoint_id      uuid NOT NULL,
    permission_state varchar(16) NOT NULL,
    source_kind      varchar(24) NOT NULL,
    source_epoch     bigint NOT NULL,
    occurred_at      timestamptz NOT NULL,
    inbox_id         uuid,
    recorded_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_perm_events_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_perm_events_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- inbox_id — nullable correlation uuid без FK ON DELETE RESTRICT, чтобы не блокировать retention channel_inbox.
    CONSTRAINT channel_perm_events_composite_key UNIQUE (
        id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at),
    CONSTRAINT channel_perm_events_state_check CHECK (permission_state IN ('ALLOWED','DENIED')),
    CONSTRAINT channel_perm_events_source_check CHECK (
        source_kind IN ('WEBHOOK_ALLOW','WEBHOOK_DENY','SEND_BLOCKED_403','LIVE_PROBE')),
    CONSTRAINT channel_perm_events_epoch_check CHECK (source_epoch >= 0)
);
CREATE INDEX channel_perm_events_endpoint_idx
    ON foundation.channel_permission_events(endpoint_id, source_epoch DESC, occurred_at DESC);

CREATE FUNCTION foundation.channel_permission_events_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_permission_events endpoint/connection mismatch' USING ERRCODE = '23514';
        END IF;
        IF NEW.inbox_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM foundation.channel_inbox i
             WHERE i.id = NEW.inbox_id AND i.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_permission_events inbox_id/connection mismatch' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'channel_permission_events is append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER channel_permission_events_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_permission_events
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_permission_events_guard();
CREATE TRIGGER channel_permission_events_immutable
    BEFORE TRUNCATE ON foundation.channel_permission_events
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE TABLE foundation.channel_endpoint_permissions (
    endpoint_id      uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    permission_state varchar(16) NOT NULL,
    source_epoch     bigint NOT NULL,
    occurred_at      timestamptz NOT NULL,
    row_version      bigint NOT NULL DEFAULT 1,
    last_event_id    uuid NOT NULL,
    updated_at       timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_ep_perm_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_event_fkey FOREIGN KEY (
        last_event_id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at)
        REFERENCES foundation.channel_permission_events(
            id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_state_check CHECK (permission_state IN ('ALLOWED','DENIED')),
    CONSTRAINT channel_ep_perm_epoch_check CHECK (source_epoch >= 0),
    CONSTRAINT channel_ep_perm_version_check CHECK (row_version >= 1)
);

CREATE FUNCTION foundation.channel_endpoint_permissions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'channel_endpoint_permissions cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_endpoint_permissions endpoint/connection mismatch' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
            OR NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
            RAISE EXCEPTION 'channel_endpoint_permissions identity is immutable' USING ERRCODE = '23514';
        END IF;
        -- Строгая монотонность (source_epoch, occurred_at): дубликат или более старое событие отклоняются.
        IF (NEW.source_epoch, NEW.occurred_at) <= (OLD.source_epoch, OLD.occurred_at) THEN
            RAISE EXCEPTION 'Stale or duplicate permission event rejected by monotonicity guard' USING ERRCODE = '23514';
        END IF;
        IF NEW.row_version <> OLD.row_version + 1 THEN
            RAISE EXCEPTION 'row_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_endpoint_permissions_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_endpoint_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_endpoint_permissions_guard();
CREATE TRIGGER channel_endpoint_permissions_reject_truncate BEFORE TRUNCATE ON foundation.channel_endpoint_permissions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 3. Single Living Card (D104): один живой пульт на (connection_id, chat_address).
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.p07_living_card_lock_key(p_connection_id uuid, p_chat_address text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    SELECT pg_catalog.hashtextextended(p_connection_id::text || ':' || p_chat_address, 734316::bigint);
$$;

CREATE TABLE foundation.channel_living_cards (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    chat_address      varchar(160) NOT NULL,
    endpoint_id       uuid,
    platform_msg_id   varchar(160) NOT NULL,
    screen_kind       varchar(32) NOT NULL,
    state_version     bigint NOT NULL DEFAULT 1,
    editable_until    timestamptz,
    last_rendered_at  timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_living_cards_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_living_cards_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_living_cards_chat_key UNIQUE (connection_id, chat_address),
    CONSTRAINT channel_living_cards_chat_check CHECK (length(chat_address) BETWEEN 1 AND 160 AND chat_address ~ '[^[:space:]]'),
    CONSTRAINT channel_living_cards_msg_check CHECK (length(platform_msg_id) BETWEEN 1 AND 160 AND platform_msg_id ~ '[^[:space:]]'),
    CONSTRAINT channel_living_cards_screen_check CHECK (
        screen_kind IN ('MAIN_MENU','REQUEST_LIST','REQUEST_DETAIL','INTAKE_BUILDER',
                        'INQUIRY_FORM','NUMBER_PROMPT','MAINTENANCE_STUB',
                        'CROSS_CHANNEL_CONSENT','D105_NOTICE','HELP')),
    CONSTRAINT channel_living_cards_version_check CHECK (state_version >= 1)
);

CREATE FUNCTION foundation.channel_living_cards_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'channel_living_cards cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF NEW.endpoint_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM foundation.channel_endpoints ce
         WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
    ) THEN
        RAISE EXCEPTION 'channel_living_cards endpoint/connection mismatch' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.chat_address IS DISTINCT FROM OLD.chat_address THEN
            RAISE EXCEPTION 'channel_living_cards identity is immutable' USING ERRCODE = '23514';
        END IF;
        IF NEW.state_version <> OLD.state_version + 1 THEN
            RAISE EXCEPTION 'channel_living_cards state_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_living_cards_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_living_cards
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_living_cards_guard();
CREATE TRIGGER channel_living_cards_reject_truncate BEFORE TRUNCATE ON foundation.channel_living_cards
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 4. Короткие opaque токены кнопок (<= 64 байт для Telegram callback_data).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_ui_actions (
    token         varchar(64) PRIMARY KEY,
    connection_id uuid NOT NULL,
    subject       varchar(160) NOT NULL,
    action_kind   varchar(32) NOT NULL,
    target_ref    varchar(160) NOT NULL,
    single_use    boolean NOT NULL DEFAULT false,
    expires_at    timestamptz NOT NULL,
    consumed_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_ui_actions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ui_actions_token_check CHECK (token ~ '^[A-Za-z0-9_-]{16,64}$'),
    CONSTRAINT channel_ui_actions_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_kind_check CHECK (length(action_kind) BETWEEN 1 AND 32 AND action_kind ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_target_check CHECK (length(target_ref) BETWEEN 1 AND 160 AND target_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT channel_ui_actions_consume_check CHECK (consumed_at IS NULL OR single_use = true)
);
CREATE INDEX channel_ui_actions_expiry_idx ON foundation.channel_ui_actions(expires_at);

CREATE FUNCTION foundation.channel_ui_actions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.token IS DISTINCT FROM OLD.token OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.action_kind IS DISTINCT FROM OLD.action_kind
            OR NEW.target_ref IS DISTINCT FROM OLD.target_ref OR NEW.single_use IS DISTINCT FROM OLD.single_use
            OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'channel_ui_actions immutable fields' USING ERRCODE = '23514';
        END IF;
        IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
            RAISE EXCEPTION 'channel_ui_actions already consumed' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_ui_actions_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_ui_actions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_ui_actions_guard();
CREATE TRIGGER channel_ui_actions_reject_truncate BEFORE TRUNCATE ON foundation.channel_ui_actions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 5. Состояние интерактивного конструктора А2 (D104), шифруется inline-AEAD под PAYLOAD_KEK,
--    связывается с 04c client_intake_draft.id, затирается при submit (или удаляется) <= 7 сут.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_intake_builder_states (
    id               uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    subject          varchar(160) NOT NULL,
    draft_id         uuid,
    step_code        varchar(32) NOT NULL,
    key_id           varchar(64),
    wrapped_dek      bytea,
    nonce            bytea,
    ciphertext       bytea,
    auth_tag         bytea,
    aad_context      varchar(128),
    state_version    bigint NOT NULL DEFAULT 1,
    expires_at       timestamptz NOT NULL,
    submitted_at     timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_builder_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_builder_draft_fkey FOREIGN KEY (draft_id)
        REFERENCES foundation.client_intake_draft(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_builder_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_builder_step_check CHECK (length(step_code) BETWEEN 1 AND 32 AND step_code ~ '[^[:space:]]'),
    CONSTRAINT channel_builder_crypto_check CHECK (
        (key_id IS NULL AND wrapped_dek IS NULL AND nonce IS NULL
            AND ciphertext IS NULL AND auth_tag IS NULL AND aad_context IS NULL)
     OR (key_id IS NOT NULL AND wrapped_dek IS NOT NULL AND nonce IS NOT NULL
            AND ciphertext IS NOT NULL AND auth_tag IS NOT NULL AND aad_context IS NOT NULL
            AND length(key_id) BETWEEN 1 AND 64 AND key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(nonce) = 12
            AND pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(auth_tag) = 16
            AND length(aad_context) BETWEEN 8 AND 128 AND aad_context ~ '[^[:space:]]')),
    CONSTRAINT channel_builder_scrub_check CHECK ((submitted_at IS NOT NULL) = (key_id IS NULL)),
    CONSTRAINT channel_builder_version_check CHECK (state_version >= 1)
);
CREATE UNIQUE INDEX channel_builder_actor_key
    ON foundation.channel_intake_builder_states(connection_id, subject)
    WHERE submitted_at IS NULL;

CREATE FUNCTION foundation.channel_intake_builder_states_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.subject IS DISTINCT FROM OLD.subject THEN
            RAISE EXCEPTION 'channel_intake_builder_states identity is immutable' USING ERRCODE = '23514';
        END IF;
        IF NEW.state_version <> OLD.state_version + 1 THEN
            RAISE EXCEPTION 'channel_intake_builder_states state_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_intake_builder_states_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_intake_builder_states
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_intake_builder_states_guard();
CREATE TRIGGER channel_intake_builder_states_reject_truncate BEFORE TRUNCATE ON foundation.channel_intake_builder_states
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- Немедленная очистка или удаление активного черновика А2 при cancel/submit без табличного GRANT DELETE
-- (scrubbed-строки не переиспользуются и хранятся до retention-удаления; новый черновик А2 допустим по partial unique index).
CREATE FUNCTION foundation.channel_intake_builder_scrub_or_delete(
    p_connection_id uuid,
    p_subject varchar(160),
    p_expected_version bigint,
    p_mode varchar(16) DEFAULT 'SCRUB'
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_count bigint := 0;
BEGIN
    IF p_mode = 'DELETE' THEN
        DELETE FROM foundation.channel_intake_builder_states
         WHERE connection_id = p_connection_id
           AND subject = p_subject
           AND state_version = p_expected_version
           AND submitted_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        RETURN v_count = 1;
    ELSIF p_mode = 'SCRUB' THEN
        UPDATE foundation.channel_intake_builder_states
           SET key_id = NULL, wrapped_dek = NULL, nonce = NULL,
               ciphertext = NULL, auth_tag = NULL, aad_context = NULL,
               submitted_at = pg_catalog.clock_timestamp(),
               state_version = state_version + 1,
               updated_at = pg_catalog.clock_timestamp()
         WHERE connection_id = p_connection_id
           AND subject = p_subject
           AND state_version = p_expected_version
           AND submitted_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        RETURN v_count = 1;
    ELSE
        RAISE EXCEPTION 'Invalid builder cleanup mode: %', p_mode USING ERRCODE = '22023';
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Строгие поколоночные ACL для fixlevelup_runtime (нулевой GRANT DELETE на таблицах,
--    включая проверку MAINTAIN на всех 6 таблицах).
-- ---------------------------------------------------------------------------
REVOKE ALL ON
    foundation.channel_inbox,
    foundation.channel_permission_events,
    foundation.channel_endpoint_permissions,
    foundation.channel_living_cards,
    foundation.channel_ui_actions,
    foundation.channel_intake_builder_states
FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (
    id, connection_id, environment, subject, chat_address, external_event_id, event_kind,
    dedupe_key, payload_sha256, received_at, state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
), INSERT (
    id, connection_id, environment, subject, chat_address, external_event_id, event_kind,
    dedupe_key, payload_sha256, received_at, state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
), UPDATE (
    state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
) ON foundation.channel_inbox TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, endpoint_id, permission_state, source_kind, source_epoch, occurred_at, inbox_id, recorded_at),
      INSERT (id, connection_id, endpoint_id, permission_state, source_kind, source_epoch, occurred_at, inbox_id, recorded_at)
    ON foundation.channel_permission_events TO fixlevelup_runtime;

GRANT SELECT (endpoint_id, connection_id, permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at),
      INSERT (endpoint_id, connection_id, permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at),
      UPDATE (permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at)
    ON foundation.channel_endpoint_permissions TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at),
      INSERT (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at),
      UPDATE (endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at)
    ON foundation.channel_living_cards TO fixlevelup_runtime;

GRANT SELECT (token, connection_id, subject, action_kind, target_ref, single_use, expires_at, consumed_at, created_at),
      INSERT (token, connection_id, subject, action_kind, target_ref, single_use, expires_at, consumed_at, created_at),
      UPDATE (consumed_at)
    ON foundation.channel_ui_actions TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at),
      INSERT (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at),
      UPDATE (draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at)
    ON foundation.channel_intake_builder_states TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_inbox_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_permission_events_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_endpoint_permissions_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_living_cards_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_ui_actions_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_intake_builder_states_guard() FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_inbox_purge_retention(timestamptz, interval, interval) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_inbox_purge_retention(timestamptz, interval, interval) TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.p07_living_card_lock_key(uuid, text) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_living_card_lock_key(uuid, text) TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_intake_builder_scrub_or_delete(uuid, varchar, bigint, varchar) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_intake_builder_scrub_or_delete(uuid, varchar, bigint, varchar) TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 7. Аддитивная эволюция foundation.channel_binding_consent_changes (MAX action = 'DECLINED').
--    Переиспользуется существующая функция 032 foundation.p07_endpoint_lock_key(uuid, text).
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.channel_binding_consent_changes
    ADD COLUMN action varchar(16);

ALTER TABLE foundation.channel_binding_consent_changes
    DISABLE TRIGGER channel_binding_consent_changes_immutable;

UPDATE foundation.channel_binding_consent_changes cbcc
   SET action = cr.action
  FROM foundation.consent_records cr
 WHERE cr.id = cbcc.consent_id;

ALTER TABLE foundation.channel_binding_consent_changes
    ENABLE TRIGGER channel_binding_consent_changes_immutable;

ALTER TABLE foundation.channel_binding_consent_changes
    ALTER COLUMN action SET NOT NULL,
    ALTER COLUMN consent_id DROP NOT NULL,
    ADD CONSTRAINT channel_binding_consent_changes_action_check
        CHECK (action IN ('GIVEN', 'REVOKED', 'DECLINED')),
    ADD CONSTRAINT channel_binding_consent_changes_consent_pair_check
        CHECK ((action = 'DECLINED' AND consent_id IS NULL)
            OR (action IN ('GIVEN', 'REVOKED') AND consent_id IS NOT NULL));

GRANT SELECT (action), INSERT (action)
    ON foundation.channel_binding_consent_changes TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 8. Обновление foundation.request_effect_guard() для ISOLATED-цепочки B1 -> B2
--    (MAX action = 'DECLINED' / forceLocalOnly): расширяет три ISOLATED-ветки
--    035:1044-1050 (CreateRepair), 035:1174-1177 (CompleteChannelLink) и
--    035:1253-1256 (BindPhoneRequestEndpoint), чтобы decision.isolated_binding_id
--    допускал как o.binding_id напрямую, так и ACTIVE преемника o.binding_id,
--    связанного с decision.isolated_binding_id через channel_binding_consent_changes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.p07_is_isolated_binding_lineage(
    p_root_binding uuid,
    p_current_binding uuid,
    p_endpoint uuid,
    p_identity uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
    WITH RECURSIVE binding_chain(binding_id, depth) AS (
        SELECT p_current_binding, 0
        UNION ALL
        SELECT cbcc.old_binding_id, bc.depth + 1
          FROM foundation.channel_binding_consent_changes cbcc
          JOIN binding_chain bc ON bc.binding_id = cbcc.new_binding_id
          JOIN foundation.endpoint_bindings prev
            ON prev.id = cbcc.old_binding_id
           AND prev.endpoint_id = cbcc.endpoint_id
           AND prev.identity_id = cbcc.identity_id
           AND prev.state = 'REVOKED'
           AND prev.revoke_reason = 'CONSENT_CHANGED'
         WHERE bc.depth < 32
           AND cbcc.endpoint_id = p_endpoint
           AND cbcc.identity_id = p_identity
    )
    SELECT EXISTS (
        SELECT 1
          FROM binding_chain bc
         WHERE bc.binding_id = p_root_binding
    );
$$;
REVOKE ALL ON FUNCTION foundation.p07_is_isolated_binding_lineage(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION foundation.p07_is_isolated_binding_lineage(uuid, uuid, uuid, uuid) TO fixlevelup_runtime;

DO $$
DECLARE
    v_def text;
    v_matches integer;
BEGIN
    v_def := pg_catalog.pg_get_functiondef('foundation.request_effect_guard()'::regprocedure);
    v_matches := pg_catalog.regexp_count(
        v_def,
        '\m(decision|d)\.isolated_binding_id\s*=\s*o\.binding_id'
    );
    IF v_matches IS DISTINCT FROM 3 THEN
        RAISE EXCEPTION 'Expected 3 isolated_binding_id checks in request_effect_guard, got %', v_matches;
    END IF;
    v_def := pg_catalog.regexp_replace(
        v_def,
        '\m(decision|d)\.isolated_binding_id\s*=\s*o\.binding_id',
        'foundation.p07_is_isolated_binding_lineage(\1.isolated_binding_id, o.binding_id, o.endpoint_id, o.identity_id)',
        'g'
    );
    EXECUTE v_def;
END $$;
REVOKE ALL ON FUNCTION foundation.request_effect_guard() FROM PUBLIC, fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 9. Аддитивная эволюция каталога оценочных диапазонов и политики цен города
--    под 3-шаговый конструктор А2 и расчёт вилки / плашки ЭКСПРЕСС (D114).
--    Таблицы P04 не входят в S0..S3 (отпечатки S0..S3 не меняются); обновляются
--    пины P07_CATALOG_PIN (legacy-readiness.ts) и P07_PINS (p07-profile-catalog.ts).
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.public_price_estimate_series
    ADD COLUMN fault_id uuid,
    ADD COLUMN fault_kind varchar(16) NOT NULL DEFAULT 'FAULT',
    ADD CONSTRAINT public_price_estimate_series_fault_kind_check
        CHECK (fault_kind = 'FAULT'),
    ADD CONSTRAINT public_price_estimate_series_fault_fkey
        FOREIGN KEY (fault_id, fault_kind, category_id)
        REFERENCES foundation.catalog_directory_entries(id, kind, category_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE UNIQUE INDEX public_price_estimate_series_city_fault_active_key
    ON foundation.public_price_estimate_series(city_id, fault_id)
    WHERE fault_id IS NOT NULL AND archived_at IS NULL;

ALTER TABLE foundation.pricing_policy_versions
    ADD COLUMN express_threshold_minutes integer NOT NULL DEFAULT 120,
    ADD CONSTRAINT pricing_policy_versions_express_threshold_check
        CHECK (express_threshold_minutes BETWEEN 15 AND 1440);

CREATE OR REPLACE FUNCTION foundation.pricing_guard_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.row_version IS DISTINCT FROM 1 OR NEW.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'Pricing identity starts unarchived at row version 1'
                USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
        END IF;
        IF TG_TABLE_NAME = 'public_price_estimate_series' THEN
            IF EXISTS (SELECT FROM foundation.catalog_directory_entries
                WHERE (id,kind) = (NEW.category_id,NEW.category_kind)
                    AND (archived_at IS NOT NULL OR current_version_id IS NULL)) THEN
                RAISE EXCEPTION 'Estimate identity requires a live published category'
                    USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_category_basis_guard';
            END IF;
            IF NEW.fault_id IS NOT NULL AND EXISTS (SELECT FROM foundation.catalog_directory_entries
                WHERE (id,kind,category_id) = (NEW.fault_id,NEW.fault_kind,NEW.category_id)
                    AND (archived_at IS NOT NULL OR current_version_id IS NULL)) THEN
                RAISE EXCEPTION 'Estimate identity requires a live published fault of the same category'
                    USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_fault_basis_guard';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    IF OLD.archived_at IS NOT NULL OR ROW(NEW.id,NEW.code) IS DISTINCT FROM ROW(OLD.id,OLD.code) THEN
        RAISE EXCEPTION 'Archived pricing identities and stable fields cannot change'
            USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
    END IF;
    IF TG_TABLE_NAME = 'price_rules' THEN
        IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.archived_at IS NULL THEN
            RAISE EXCEPTION 'Only terminal archive is allowed for a price rule'
                USING ERRCODE = '23514', CONSTRAINT = 'price_rules_identity_guard';
        END IF;
    ELSIF ROW(NEW.city_id,NEW.category_id,NEW.category_kind,NEW.fault_id,NEW.fault_kind)
        IS DISTINCT FROM ROW(OLD.city_id,OLD.category_id,OLD.category_kind,OLD.fault_id,OLD.fault_kind) THEN
        RAISE EXCEPTION 'Estimate city, category and fault are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_identity_guard';
    END IF;

    IF NEW.archived_at IS NOT NULL THEN
        IF NEW.row_version IS DISTINCT FROM OLD.row_version THEN
            RAISE EXCEPTION 'Archive advances the pricing identity row version automatically'
                USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
        END IF;
        NEW.row_version := OLD.row_version + 1;
    ELSIF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'Only a single row version advance is allowed'
            USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION foundation.pricing_guard_publish_basis() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.service_cities
        WHERE id = NEW.city_id AND current_version_id = NEW.city_version_id FOR SHARE) THEN
        RAISE EXCEPTION 'Pricing publication requires the current city version'
            USING ERRCODE = '23503', CONSTRAINT = TG_TABLE_NAME || '_city_basis_guard';
    END IF;
    IF TG_TABLE_NAME = 'price_rule_versions' THEN
        IF EXISTS (SELECT FROM foundation.price_rules WHERE id = NEW.rule_id AND archived_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Archived rules cannot publish a new version'
                USING ERRCODE = '23514', CONSTRAINT = 'price_rule_versions_rule_basis_guard';
        END IF;
    ELSIF TG_TABLE_NAME = 'public_price_estimates' THEN
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series
            WHERE (id,city_id) = (NEW.series_id,NEW.city_id) AND archived_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Archived estimate series cannot publish a new version'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_series_basis_guard';
        END IF;
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series s
            JOIN foundation.catalog_directory_entries c ON (c.id,c.kind) = (s.category_id,s.category_kind)
            WHERE (s.id,s.city_id) = (NEW.series_id,NEW.city_id)
                AND (c.archived_at IS NOT NULL OR c.current_version_id IS NULL)) THEN
            RAISE EXCEPTION 'Estimate publication requires a live published category'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_category_basis_guard';
        END IF;
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series s
            JOIN foundation.catalog_directory_entries f ON (f.id,f.kind,f.category_id) = (s.fault_id,s.fault_kind,s.category_id)
            WHERE (s.id,s.city_id) = (NEW.series_id,NEW.city_id)
                AND s.fault_id IS NOT NULL
                AND (f.archived_at IS NOT NULL OR f.current_version_id IS NULL)) THEN
            RAISE EXCEPTION 'Estimate publication requires a live published fault'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_fault_basis_guard';
        END IF;
    END IF;
    RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION foundation.pricing_guard_identity(), foundation.pricing_guard_publish_basis()
    FROM PUBLIC, fixlevelup_runtime;

-- Табличный SELECT на таблицах P04 уже выдан fixlevelup_runtime в миграции 020; выдаём только поколоночный INSERT.
GRANT INSERT (fault_id)
    ON foundation.public_price_estimate_series TO fixlevelup_runtime;
GRANT INSERT (express_threshold_minutes)
    ON foundation.pricing_policy_versions TO fixlevelup_runtime;

DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'channel_inbox',
        'channel_permission_events',
        'channel_endpoint_permissions',
        'channel_living_cards',
        'channel_ui_actions',
        'channel_intake_builder_states'
    ] LOOP
        IF pg_catalog.has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
