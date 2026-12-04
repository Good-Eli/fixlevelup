-- 20261204000100_p07_history_groups (документальный номер 036)

BEGIN;

SET LOCAL search_path = pg_catalog;

CREATE FUNCTION foundation.p07_identity_lock_key(p_identity uuid) RETURNS bigint
LANGUAGE sql IMMUTABLE PARALLEL SAFE SECURITY INVOKER SET search_path = pg_catalog AS $$
    SELECT pg_catalog.hashtextextended(p_identity::text, 734310::bigint);
$$;
REVOKE ALL ON FUNCTION foundation.p07_identity_lock_key(uuid) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_identity_lock_key(uuid) TO fixlevelup_runtime;

CREATE TABLE foundation.history_groups (
    id                       uuid PRIMARY KEY,
    created_at               timestamptz NOT NULL DEFAULT clock_timestamp(),
    origin_identity_id       uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    created_by_invitation_id uuid,
    state_version            integer NOT NULL DEFAULT 1,
    CONSTRAINT history_groups_state_version_check CHECK (state_version >= 1)
);

CREATE TABLE foundation.history_group_memberships (
    id                   uuid PRIMARY KEY,
    group_id             uuid NOT NULL REFERENCES foundation.history_groups(id) ON DELETE RESTRICT,
    identity_id          uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    joined_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    left_at              timestamptz,
    membership_version   integer NOT NULL DEFAULT 1,
    source_invitation_id uuid,
    source_role          varchar(16),
    CONSTRAINT history_group_memberships_period_check CHECK (left_at IS NULL OR left_at > joined_at),
    CONSTRAINT history_group_memberships_version_check CHECK (membership_version >= 1),
    CONSTRAINT history_group_memberships_source_role_check CHECK (
        (source_invitation_id IS NULL) = (source_role IS NULL)
        AND (source_role IS NULL OR source_role IN ('FOUNDER','ACCEPTER'))),
    CONSTRAINT history_group_memberships_period_key UNIQUE (group_id, identity_id, membership_version)
);

CREATE UNIQUE INDEX history_group_memberships_source_key
    ON foundation.history_group_memberships(source_invitation_id, source_role)
    WHERE source_invitation_id IS NOT NULL;

CREATE UNIQUE INDEX history_group_memberships_active_identity_key
    ON foundation.history_group_memberships(identity_id) WHERE left_at IS NULL;

CREATE UNIQUE INDEX history_group_memberships_active_pair_key
    ON foundation.history_group_memberships(group_id, identity_id) WHERE left_at IS NULL;

CREATE TABLE foundation.history_group_invitations (
    id                   uuid PRIMARY KEY,
    group_id             uuid REFERENCES foundation.history_groups(id) ON DELETE RESTRICT,
    destination_kind     varchar(16) NOT NULL,
    destination_version  integer NOT NULL,
    inviter_identity_id  uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    inviter_endpoint_id  uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    target_number_digest bytea NOT NULL,
    target_digest_key_id varchar(64) NOT NULL,
    target_number_masked varchar(32) NOT NULL,
    target_anchor_at     timestamptz NOT NULL,
    reissued_from_id     uuid,
    expected_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    expected_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    token_sha256         bytea NOT NULL,
    token_key_id         varchar(64) NOT NULL,
    slot_no              integer NOT NULL,
    state                varchar(16) NOT NULL DEFAULT 'PENDING',
    close_reason         varchar(32),
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at           timestamptz NOT NULL,
    consumed_at          timestamptz,
    closed_at            timestamptz,
    CONSTRAINT history_group_invitations_digest_check CHECK (octet_length(target_number_digest) = 32),
    CONSTRAINT history_group_invitations_token_check CHECK (octet_length(token_sha256) = 32),
    CONSTRAINT history_group_invitations_kind_check CHECK (destination_kind IN ('EXISTING_GROUP','NEW_GROUP')),
    CONSTRAINT history_group_invitations_kind_group_check CHECK (
        (destination_kind = 'EXISTING_GROUP' AND group_id IS NOT NULL AND destination_version >= 1)
        OR (destination_kind = 'NEW_GROUP' AND group_id IS NULL AND destination_version = 0)),
    CONSTRAINT history_group_invitations_state_check CHECK (
        state IN ('PENDING','ACCEPTED','DECLINED','REVOKED','EXPIRED','SUPERSEDED')),
    CONSTRAINT history_group_invitations_reason_check CHECK (
        (state = 'PENDING'    AND close_reason IS NULL AND consumed_at IS NULL) OR
        (state = 'ACCEPTED'   AND close_reason = 'ACCEPTED' AND consumed_at IS NOT NULL) OR
        (state = 'DECLINED'   AND close_reason = 'DECLINED' AND consumed_at IS NULL) OR
        (state = 'REVOKED'    AND close_reason IN ('REVOKED','REISSUED') AND consumed_at IS NULL) OR
        (state = 'EXPIRED'    AND close_reason = 'EXPIRED' AND consumed_at IS NULL) OR
        (state = 'SUPERSEDED' AND close_reason IN ('COMPOSITION_CHANGED','FENCE_RESTORED') AND consumed_at IS NULL)),
    CONSTRAINT history_group_invitations_closed_check CHECK ((state = 'PENDING') = (closed_at IS NULL)),
    CONSTRAINT history_group_invitations_slot_check CHECK (slot_no BETWEEN 1 AND 5),
    CONSTRAINT history_group_invitations_ttl_check CHECK (expires_at - created_at = interval '72 hours')
);

CREATE INDEX history_group_invitations_issue_window_idx
    ON foundation.history_group_invitations(inviter_identity_id, created_at DESC);
CREATE UNIQUE INDEX history_group_invitations_token_key
    ON foundation.history_group_invitations(token_sha256);

CREATE UNIQUE INDEX history_group_invitations_active_slots_key
    ON foundation.history_group_invitations(group_id, slot_no)
    WHERE state = 'PENDING' AND destination_kind = 'EXISTING_GROUP';

CREATE UNIQUE INDEX history_group_invitations_new_group_slots_key
    ON foundation.history_group_invitations(inviter_identity_id, slot_no)
    WHERE state = 'PENDING' AND destination_kind = 'NEW_GROUP';

ALTER TABLE foundation.history_groups
    ADD CONSTRAINT history_groups_created_by_invitation_fkey
    FOREIGN KEY (created_by_invitation_id)
    REFERENCES foundation.history_group_invitations(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX history_groups_created_by_invitation_key
    ON foundation.history_groups(created_by_invitation_id)
    WHERE created_by_invitation_id IS NOT NULL;

ALTER TABLE foundation.history_group_memberships
    ADD CONSTRAINT history_group_memberships_source_fkey
    FOREIGN KEY (source_invitation_id)
    REFERENCES foundation.history_group_invitations(id) ON DELETE RESTRICT;
ALTER TABLE foundation.history_group_invitations
    ADD CONSTRAINT history_group_invitations_reissued_from_fkey
    FOREIGN KEY (reissued_from_id)
    REFERENCES foundation.history_group_invitations(id) ON DELETE RESTRICT;

CREATE TABLE foundation.history_group_invitation_revocations (
    invitation_id          uuid PRIMARY KEY REFERENCES foundation.history_group_invitations(id) ON DELETE RESTRICT,
    revoked_by_binding_id  uuid NOT NULL REFERENCES foundation.endpoint_bindings(id) ON DELETE RESTRICT,
    revoked_by_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    is_initiator           boolean NOT NULL,
    reason                 varchar(32) NOT NULL,
    revoked_at             timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE foundation.membership_notices (
    id                 uuid PRIMARY KEY,
    membership_id      uuid NOT NULL REFERENCES foundation.history_group_memberships(id) ON DELETE RESTRICT,
    notice_kind        varchar(24) NOT NULL,
    target_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    state              varchar(16) NOT NULL DEFAULT 'PENDING',
    closed_at          timestamptz,
    close_reason       varchar(24),
    outbox_event_id    uuid REFERENCES foundation.outbox_events(id) ON DELETE RESTRICT,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT membership_notices_kind_check CHECK (notice_kind IN ('REMOVED_FROM_GROUP')),
    CONSTRAINT membership_notices_state_check CHECK (
        state IN ('PENDING','SENT','FAILED','UNDELIVERABLE')),
    CONSTRAINT membership_notices_close_check CHECK (
        (state = 'PENDING') = (closed_at IS NULL)),
    CONSTRAINT membership_notices_reason_check CHECK (
        CASE state
            WHEN 'PENDING'       THEN close_reason IS NULL
            WHEN 'SENT'          THEN close_reason IS NULL
            WHEN 'FAILED'        THEN close_reason IS NULL
            WHEN 'UNDELIVERABLE' THEN close_reason IS NOT NULL AND close_reason = 'CHANNEL_REVOKED'
            ELSE false
        END),
    CONSTRAINT membership_notices_membership_key UNIQUE (membership_id, notice_kind)
);

CREATE TABLE foundation.identity_visibility_settings (
    identity_id      uuid PRIMARY KEY REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    address_visible  boolean NOT NULL DEFAULT false,
    contacts_visible boolean NOT NULL DEFAULT false,
    files_visible    boolean NOT NULL DEFAULT false,
    messages_visible boolean NOT NULL DEFAULT false,
    manage_allowed   boolean NOT NULL DEFAULT true,
    notify_others    boolean NOT NULL DEFAULT false,
    version          integer NOT NULL DEFAULT 1,
    updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_visibility_settings_version_check CHECK (version >= 1)
);

CREATE TABLE foundation.identity_visibility_setting_events (
    id                uuid PRIMARY KEY,
    identity_id       uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    version           integer NOT NULL,
    address_visible   boolean NOT NULL,
    contacts_visible  boolean NOT NULL,
    files_visible     boolean NOT NULL,
    messages_visible  boolean NOT NULL,
    manage_allowed    boolean NOT NULL,
    notify_others     boolean NOT NULL,
    actor_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    actor_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    audit_id          uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    occurred_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_visibility_setting_events_version_key UNIQUE (identity_id, version)
);

CREATE TABLE foundation.history_group_command_results (
    operation               varchar(32) NOT NULL,
    actor_scope             varchar(96) NOT NULL,
    key_digest              bytea NOT NULL CHECK (octet_length(key_digest) = 32),
    fingerprint_key_id      varchar(64) NOT NULL,
    fingerprint             bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    outcome                 varchar(24) NOT NULL,
    result_invitation_id    uuid REFERENCES foundation.history_group_invitations(id) ON DELETE RESTRICT,
    result_group_id         uuid REFERENCES foundation.history_groups(id) ON DELETE RESTRICT,
    result_membership_id    uuid REFERENCES foundation.history_group_memberships(id) ON DELETE RESTRICT,
    result_setting_event_id uuid REFERENCES foundation.identity_visibility_setting_events(id) ON DELETE RESTRICT,
    accept_proof_id         uuid REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT,
    accept_endpoint_id      uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    audit_id                uuid NOT NULL REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    state_version           integer,
    recorded_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT history_group_command_results_operation_check CHECK (operation IN
        ('INVITE','ACCEPT_INVITATION','DECLINE_INVITATION',
         'REVOKE_INVITATION','REISSUE_INVITATION','REMOVE_MEMBER','UPDATE_VISIBILITY_SETTINGS')),
    CONSTRAINT history_group_command_results_outcome_check CHECK (outcome IN
        ('ISSUED','ACCEPTED','DECLINED','REVOKED','REMOVED','SETTINGS_UPDATED','SUPERSEDED')),
    CONSTRAINT history_group_command_results_operation_outcome_check CHECK (
        CASE operation
            WHEN 'INVITE' THEN outcome IN ('ISSUED','SUPERSEDED')
            WHEN 'ACCEPT_INVITATION' THEN outcome IN ('ACCEPTED','SUPERSEDED')
            WHEN 'DECLINE_INVITATION' THEN outcome IN ('DECLINED')
            WHEN 'REVOKE_INVITATION' THEN outcome IN ('REVOKED')
            WHEN 'REISSUE_INVITATION' THEN outcome IN ('ISSUED')
            WHEN 'REMOVE_MEMBER' THEN outcome IN ('REMOVED')
            WHEN 'UPDATE_VISIBILITY_SETTINGS' THEN outcome IN ('SETTINGS_UPDATED')
            ELSE false
        END),
    CONSTRAINT history_group_command_results_result_check CHECK (
        CASE outcome
            WHEN 'ISSUED'   THEN result_invitation_id IS NOT NULL
                                 AND result_membership_id IS NULL AND result_setting_event_id IS NULL
            WHEN 'ACCEPTED' THEN result_invitation_id IS NOT NULL AND result_group_id IS NOT NULL
                                 AND result_membership_id IS NOT NULL AND result_setting_event_id IS NULL
                                 AND accept_proof_id IS NOT NULL AND accept_endpoint_id IS NOT NULL
            WHEN 'DECLINED' THEN result_invitation_id IS NOT NULL AND result_membership_id IS NULL
                                 AND result_group_id IS NULL AND result_setting_event_id IS NULL
            WHEN 'REVOKED'  THEN result_invitation_id IS NOT NULL AND result_membership_id IS NULL
                                 AND result_group_id IS NULL AND result_setting_event_id IS NULL
            WHEN 'REMOVED'  THEN result_membership_id IS NOT NULL AND result_group_id IS NOT NULL
                                 AND result_invitation_id IS NULL AND result_setting_event_id IS NULL
            WHEN 'SETTINGS_UPDATED' THEN result_setting_event_id IS NOT NULL
                                 AND result_invitation_id IS NULL AND result_membership_id IS NULL
                                 AND result_group_id IS NULL
            WHEN 'SUPERSEDED' THEN result_invitation_id IS NOT NULL AND result_membership_id IS NULL
                                 AND result_group_id IS NULL AND result_setting_event_id IS NULL
                                 AND accept_proof_id IS NULL AND accept_endpoint_id IS NULL
            ELSE false
        END),
    CONSTRAINT history_group_command_results_accept_check CHECK (
        (accept_proof_id IS NULL) = (accept_endpoint_id IS NULL)),
    CONSTRAINT history_group_command_results_key PRIMARY KEY (operation, actor_scope, key_digest)
);

CREATE UNIQUE INDEX history_group_command_results_accept_key
    ON foundation.history_group_command_results(result_invitation_id)
    WHERE operation = 'ACCEPT_INVITATION' AND outcome = 'ACCEPTED';

CREATE UNIQUE INDEX history_group_command_results_accept_membership_key
    ON foundation.history_group_command_results(result_membership_id)
    WHERE operation = 'ACCEPT_INVITATION' AND outcome = 'ACCEPTED';

CREATE TABLE foundation.channel_proof_consumptions (
    proof_id      uuid PRIMARY KEY REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT,
    consumer_kind varchar(24) NOT NULL,
    consumer_id   uuid NOT NULL,
    consumed_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_proof_consumptions_kind_check CHECK (
        consumer_kind IN ('LINK_CONFIRMATION','NUMBER_CHANGE','GROUP_INVITATION','REQUEST_INTAKE','INTAKE_DRAFT'))
);

CREATE UNIQUE INDEX channel_proof_consumptions_invitation_key
    ON foundation.channel_proof_consumptions(consumer_id)
    WHERE consumer_kind = 'GROUP_INVITATION';

CREATE TABLE foundation.restore_fence_applied (
    correlation_id uuid PRIMARY KEY,
    scope_kind     varchar(16) NOT NULL,
    scope_id       uuid NOT NULL,
    aux_request_id uuid,
    fence_kind     varchar(24) NOT NULL,
    fence_value    text NOT NULL,
    applied_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT restore_fence_applied_scope_check CHECK (
        scope_kind IN ('MEMBERSHIP','BINDING','SETTINGS','CONSENT','NUMBER','INVITATION','CLIENT_FILE')),
    CONSTRAINT restore_fence_applied_fence_check CHECK (
        fence_kind IN ('REVOKED','SETTINGS_HIDDEN','CONSENT_WITHDRAWN',
                       'NUMBER_REPLACED','NUMBER_REISSUED','INVITATION_CLOSED','FILE_DETACHED')),
    CONSTRAINT restore_fence_applied_pair_check CHECK (
        (scope_kind, fence_kind) IN (
            ('MEMBERSHIP','REVOKED'),
            ('BINDING','REVOKED'),
            ('SETTINGS','SETTINGS_HIDDEN'),
            ('CONSENT','CONSENT_WITHDRAWN'),
            ('NUMBER','NUMBER_REPLACED'),
            ('NUMBER','NUMBER_REISSUED'),
            ('INVITATION','INVITATION_CLOSED'),
            ('CLIENT_FILE','FILE_DETACHED')
        )),
    CONSTRAINT restore_fence_applied_file_aux_check CHECK (
        (scope_kind = 'CLIENT_FILE') = (aux_request_id IS NOT NULL))
);

CREATE TABLE foundation.restore_reconciliation_state (
    singleton                   boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    reconciled_watermark        bigint NOT NULL DEFAULT 0,
    reconciled_at               timestamptz,
    reconciled_db_oid           oid,
    reconciled_postmaster_start timestamptz,
    boot_token                  uuid,
    runtime_ready               boolean NOT NULL DEFAULT false,
    CONSTRAINT restore_reconciliation_ready_shape_check CHECK (
        NOT runtime_ready OR (
            reconciled_at IS NOT NULL
            AND reconciled_db_oid IS NOT NULL
            AND reconciled_postmaster_start IS NOT NULL
            AND boot_token IS NOT NULL
        ))
);
INSERT INTO foundation.restore_reconciliation_state(singleton, reconciled_watermark, runtime_ready)
VALUES (true, 0, false)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE foundation.restore_unresolved_scopes (
    scope_kind     varchar(16) NOT NULL,
    scope_id       uuid NOT NULL,
    aux_request_id uuid,
    correlation_id uuid NOT NULL,
    recorded_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (scope_kind, scope_id, correlation_id),
    CONSTRAINT restore_unresolved_scopes_kind_check CHECK (
        scope_kind IN ('MEMBERSHIP','BINDING','SETTINGS','CONSENT','NUMBER','INVITATION','CLIENT_FILE')),
    CONSTRAINT restore_unresolved_scopes_file_aux_check CHECK (
        (scope_kind = 'CLIENT_FILE') = (aux_request_id IS NOT NULL))
);

LOCK TABLE foundation.channel_proofs, foundation.number_action_proof_uses
    IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id, consumed_at)
SELECT proof_id,
       CASE WHEN confirmation_id IS NOT NULL THEN 'LINK_CONFIRMATION' ELSE 'NUMBER_CHANGE' END,
       coalesce(confirmation_id, number_change_id),
       clock_timestamp()
  FROM foundation.number_action_proof_uses
ON CONFLICT (proof_id) DO NOTHING;

INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id, consumed_at)
SELECT p.id, 'REQUEST_INTAKE', p.consumed_by_request_id, clock_timestamp()
  FROM foundation.channel_proofs p
 WHERE p.state = 'CONSUMED'
   AND p.consumed_by_request_id IS NOT NULL
ON CONFLICT (proof_id) DO NOTHING;

DO $$
DECLARE conflicted integer;
BEGIN
    SELECT count(*) INTO conflicted
      FROM foundation.number_action_proof_uses n
      JOIN foundation.channel_proofs p ON p.id = n.proof_id
     WHERE p.state = 'CONSUMED';
    IF conflicted > 0 THEN
        RAISE EXCEPTION
            'Historical double consumption of % proof(s): the same proof was spent both by an intake '
            'request and by a 033 operation. Resolve manually before applying 036.', conflicted
            USING ERRCODE='23505';
    END IF;
END $$;

-- Functions and triggers.

CREATE FUNCTION foundation.number_action_proof_uses_bridge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE inserted integer;
        p_state varchar(16);
BEGIN
    SELECT state INTO p_state FROM foundation.channel_proofs WHERE id = NEW.proof_id;
    IF p_state IS DISTINCT FROM 'FRESH' THEN
        RAISE EXCEPTION 'proof is not fresh' USING ERRCODE='23514';
    END IF;
    INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
    VALUES (NEW.proof_id,
            CASE WHEN NEW.confirmation_id IS NOT NULL THEN 'LINK_CONFIRMATION' ELSE 'NUMBER_CHANGE' END,
            coalesce(NEW.confirmation_id, NEW.number_change_id))
    ON CONFLICT (proof_id) DO NOTHING;
    GET DIAGNOSTICS inserted = ROW_COUNT;
    IF inserted = 0 THEN
        RAISE EXCEPTION 'proof already consumed by another operation' USING ERRCODE='23505';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER number_action_proof_uses_bridge
    AFTER INSERT ON foundation.number_action_proof_uses
    FOR EACH ROW EXECUTE FUNCTION foundation.number_action_proof_uses_bridge();

CREATE FUNCTION foundation.channel_proofs_consumption_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE inserted integer;
BEGIN
    IF NEW.state = 'CONSUMED' AND OLD.state = 'FRESH' THEN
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

CREATE TRIGGER channel_proofs_consumption_guard
    AFTER UPDATE ON foundation.channel_proofs
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_proofs_consumption_guard();

CREATE FUNCTION foundation.history_group_accept_receipt_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE inv foundation.history_group_invitations;
        mem foundation.history_group_memberships;
        used_proof_id uuid;
        cur_period record;
BEGIN
    IF NEW.outcome <> 'ACCEPTED' THEN RETURN NEW; END IF;

    SELECT * INTO inv FROM foundation.history_group_invitations WHERE id = NEW.result_invitation_id;
    SELECT * INTO mem FROM foundation.history_group_memberships WHERE id = NEW.result_membership_id;
    SELECT c.proof_id INTO used_proof_id FROM foundation.channel_proof_consumptions c
     WHERE c.consumer_kind = 'GROUP_INVITATION' AND c.consumer_id = NEW.result_invitation_id;

    IF inv.state <> 'ACCEPTED' OR inv.consumed_at IS NULL THEN
        RAISE EXCEPTION 'ACCEPTED receipt requires an accepted invitation' USING ERRCODE='23514';
    END IF;

    IF inv.expires_at <= inv.created_at THEN
        RAISE EXCEPTION 'Invitation window is invalid' USING ERRCODE='23514';
    END IF;
    IF NOT (inv.created_at <= inv.consumed_at AND inv.consumed_at < inv.expires_at) THEN
        RAISE EXCEPTION 'Invitation was consumed outside its validity window' USING ERRCODE='23514';
    END IF;
    IF inv.destination_kind = 'NEW_GROUP' AND inv.destination_version <> 0 THEN
        RAISE EXCEPTION 'NEW_GROUP invitation must target version 0' USING ERRCODE='23514';
    END IF;

    IF mem.group_id IS DISTINCT FROM NEW.result_group_id OR mem.left_at IS NOT NULL THEN
        RAISE EXCEPTION 'ACCEPTED receipt requires the membership opened by this acceptance'
            USING ERRCODE='23514';
    END IF;

    IF inv.destination_kind = 'EXISTING_GROUP'
       AND mem.group_id IS DISTINCT FROM inv.group_id THEN
        RAISE EXCEPTION 'EXISTING_GROUP acceptance must open a period in the invited group'
            USING ERRCODE='23514';
    END IF;

    IF mem.source_invitation_id IS DISTINCT FROM inv.id THEN
        RAISE EXCEPTION 'The membership period was not created by this invitation'
            USING ERRCODE='23514';
    END IF;
    IF mem.source_role IS DISTINCT FROM 'ACCEPTER' THEN
        RAISE EXCEPTION 'The accepted period must have role ACCEPTER' USING ERRCODE='23514';
    END IF;

    IF inv.destination_kind = 'NEW_GROUP' THEN
        IF NOT EXISTS (SELECT FROM foundation.history_groups g
                        WHERE g.id = mem.group_id
                          AND g.origin_identity_id = inv.inviter_identity_id
                          AND g.created_by_invitation_id = inv.id) THEN
            RAISE EXCEPTION 'NEW_GROUP acceptance must create the group for this invitation'
                USING ERRCODE='23514';
        END IF;
        IF mem.identity_id = inv.inviter_identity_id THEN
            RAISE EXCEPTION 'A NEW_GROUP invitation cannot be accepted by its own initiator'
                USING ERRCODE='23514';
        END IF;
        IF EXISTS (SELECT FROM foundation.history_group_memberships m
                    WHERE m.group_id = mem.group_id
                      AND m.id <> mem.id
                      AND m.identity_id <> inv.inviter_identity_id) THEN
            RAISE EXCEPTION 'NEW_GROUP acceptance must create a fresh group'
                USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT FROM foundation.history_group_memberships m
                        WHERE m.group_id = mem.group_id
                          AND m.identity_id = inv.inviter_identity_id
                          AND m.id <> mem.id
                          AND m.left_at IS NULL) THEN
            RAISE EXCEPTION 'NEW_GROUP must contain the inviter as an active member'
                USING ERRCODE='23514';
        END IF;
    END IF;

    IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
                    WHERE b.endpoint_id = NEW.accept_endpoint_id
                      AND b.identity_id = mem.identity_id
                      AND b.state = 'ACTIVE') THEN
        RAISE EXCEPTION 'acceptance proof must belong to the joining identity'
            USING ERRCODE='23514';
    END IF;

    SELECT n.id, n.number_digest, n.digest_key_id
      INTO cur_period
      FROM foundation.phone_identity_numbers n
     WHERE n.identity_id = mem.identity_id
       AND n.valid_to IS NULL
     LIMIT 1;

    IF NOT FOUND
       OR NOT (cur_period.digest_key_id <> inv.target_digest_key_id
               OR cur_period.number_digest = inv.target_number_digest) THEN
        RAISE EXCEPTION 'The joining identity must currently own the target number'
            USING ERRCODE='23514';
    END IF;

    IF inv.expected_identity_id IS NOT NULL
       AND mem.identity_id IS DISTINCT FROM inv.expected_identity_id THEN
        RAISE EXCEPTION 'ACCEPTED receipt membership does not match the invited identity'
            USING ERRCODE='23514';
    END IF;

    IF EXISTS (
        SELECT FROM foundation.phone_identity_numbers n
         WHERE n.valid_to IS NOT NULL
           AND n.valid_to >= inv.target_anchor_at
           AND (
               n.number_digest = inv.target_number_digest
               OR n.number_digest = cur_period.number_digest
               OR n.identity_id = mem.identity_id
           )
    ) THEN
        RAISE EXCEPTION 'The number changed ownership after the invitation was issued'
            USING ERRCODE='23514';
    END IF;

    IF used_proof_id IS DISTINCT FROM NEW.accept_proof_id THEN
        RAISE EXCEPTION 'ACCEPTED receipt requires the proof spent by this acceptance'
            USING ERRCODE='23514';
    END IF;

    IF NOT EXISTS (
        SELECT FROM foundation.channel_proofs p
         WHERE p.id = NEW.accept_proof_id
           AND p.endpoint_id = NEW.accept_endpoint_id
           AND (p.number_digest = inv.target_number_digest
                OR (cur_period.digest_key_id <> inv.target_digest_key_id
                    AND p.number_digest = cur_period.number_digest))
           AND p.state = 'FRESH')
       OR EXISTS (SELECT FROM foundation.channel_proof_consumptions c
                   WHERE c.proof_id = NEW.accept_proof_id
                     AND NOT (c.consumer_kind = 'GROUP_INVITATION'
                              AND c.consumer_id = NEW.result_invitation_id)) THEN
        RAISE EXCEPTION 'ACCEPTED receipt requires a fresh, unspent target proof' USING ERRCODE='23514';
    END IF;

    IF NEW.actor_scope <> 'C:' || NEW.accept_endpoint_id::text THEN
        RAISE EXCEPTION 'ACCEPTED receipt actor must be the accepting endpoint'
            USING ERRCODE='23514';
    END IF;

    IF NEW.audit_id IS NULL
       OR NOT EXISTS (SELECT FROM foundation.audit_logs a
                       WHERE a.id = NEW.audit_id
                         AND a.operation = 'P07_GROUP_INVITATION_ACCEPTED'
                         AND a.details->>'invitationId' = NEW.result_invitation_id::text) THEN
        RAISE EXCEPTION 'ACCEPTED receipt requires its own success audit' USING ERRCODE='23514';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER history_group_accept_receipt_guard
    BEFORE INSERT ON foundation.history_group_command_results
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_accept_receipt_guard();

CREATE FUNCTION foundation.history_group_invitation_accept_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state = 'ACCEPTED' THEN
        IF NEW.consumed_at IS NULL THEN
            RAISE EXCEPTION 'ACCEPTED invitation requires consumed_at' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT FROM foundation.history_group_command_results r
                        WHERE r.operation = 'ACCEPT_INVITATION'
                          AND r.outcome = 'ACCEPTED'
                          AND r.result_invitation_id = NEW.id) THEN
            RAISE EXCEPTION 'ACCEPTED invitation requires an ACCEPT_INVITATION receipt'
                USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT FROM foundation.channel_proof_consumptions u
                        WHERE u.consumer_kind = 'GROUP_INVITATION' AND u.consumer_id = NEW.id) THEN
            RAISE EXCEPTION 'ACCEPTED invitation requires a spent proof' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER history_group_invitation_accept_guard
    AFTER INSERT OR UPDATE ON foundation.history_group_invitations
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_invitation_accept_guard();

CREATE FUNCTION foundation.history_groups_state_version_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state_version <> OLD.state_version + 1 THEN
        RAISE EXCEPTION 'group state_version must increment by 1' USING ERRCODE='23514';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.origin_identity_id IS DISTINCT FROM OLD.origin_identity_id
       OR NEW.created_by_invitation_id IS DISTINCT FROM OLD.created_by_invitation_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Group identity columns are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_groups_state_version_guard
    BEFORE UPDATE ON foundation.history_groups
    FOR EACH ROW EXECUTE FUNCTION foundation.history_groups_state_version_guard();

CREATE FUNCTION foundation.history_group_invitation_revocations_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF EXISTS (SELECT FROM foundation.history_group_invitations i
            WHERE i.id = NEW.invitation_id
              AND i.destination_kind = 'EXISTING_GROUP'
              AND i.state = 'PENDING'
              AND EXISTS (SELECT FROM foundation.history_group_memberships m
                           WHERE m.group_id = i.group_id
                             AND m.identity_id = NEW.revoked_by_identity_id
                             AND m.left_at IS NULL)) THEN
        NULL;
    ELSIF EXISTS (SELECT FROM foundation.history_group_invitations i
            WHERE i.id = NEW.invitation_id
              AND i.destination_kind = 'NEW_GROUP'
              AND i.state = 'PENDING'
              AND i.inviter_identity_id = NEW.revoked_by_identity_id) THEN
        NULL;
    ELSE
        RAISE EXCEPTION 'Only an active member of the destination group, or the initiator of a new-group invitation, may revoke'
            USING ERRCODE='23514';
    END IF;

    NEW.is_initiator := EXISTS (SELECT FROM foundation.history_group_invitations i
            WHERE i.id = NEW.invitation_id AND i.inviter_identity_id = NEW.revoked_by_identity_id);

    IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
            JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id AND e.state = 'ACTIVE'
            JOIN foundation.channel_connections c ON c.id = e.connection_id AND c.state = 'ACTIVE'
            JOIN foundation.history_group_invitations i ON i.id = NEW.invitation_id
           WHERE b.id = NEW.revoked_by_binding_id AND b.state = 'ACTIVE'
             AND b.identity_id = NEW.revoked_by_identity_id
             AND b.endpoint_id = e.id
             AND i.expires_at > clock_timestamp()) THEN
        RAISE EXCEPTION 'Revocation requires a live binding and a non-expired invitation' USING ERRCODE='23514';
    END IF;

    RETURN NEW;
END $$;

CREATE TRIGGER history_group_invitation_revocations_guard
    BEFORE INSERT ON foundation.history_group_invitation_revocations
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_invitation_revocations_guard();

CREATE FUNCTION foundation.history_group_invitation_revoke_close() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE closed integer;
BEGIN
    UPDATE foundation.history_group_invitations
       SET state = 'REVOKED', close_reason = NEW.reason, closed_at = clock_timestamp()
     WHERE id = NEW.invitation_id AND state = 'PENDING';
    GET DIAGNOSTICS closed = ROW_COUNT;
    IF closed <> 1 THEN
        RAISE EXCEPTION 'Revocation must close a PENDING invitation' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_group_invitation_revoke_close
    AFTER INSERT ON foundation.history_group_invitation_revocations
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_invitation_revoke_close();

CREATE FUNCTION foundation.history_group_invitations_terminal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.state <> 'PENDING' THEN
        RAISE EXCEPTION 'A terminal invitation is completely immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.destination_kind IS DISTINCT FROM OLD.destination_kind
       OR NEW.destination_version IS DISTINCT FROM OLD.destination_version
       OR NEW.inviter_identity_id IS DISTINCT FROM OLD.inviter_identity_id
       OR NEW.inviter_endpoint_id IS DISTINCT FROM OLD.inviter_endpoint_id
       OR NEW.target_number_digest IS DISTINCT FROM OLD.target_number_digest
       OR NEW.target_digest_key_id IS DISTINCT FROM OLD.target_digest_key_id
       OR NEW.target_number_masked IS DISTINCT FROM OLD.target_number_masked
       OR NEW.target_anchor_at IS DISTINCT FROM OLD.target_anchor_at
       OR NEW.reissued_from_id IS DISTINCT FROM OLD.reissued_from_id
       OR NEW.expected_identity_id IS DISTINCT FROM OLD.expected_identity_id
       OR NEW.expected_endpoint_id IS DISTINCT FROM OLD.expected_endpoint_id
       OR NEW.token_sha256 IS DISTINCT FROM OLD.token_sha256
       OR NEW.token_key_id IS DISTINCT FROM OLD.token_key_id
       OR NEW.slot_no IS DISTINCT FROM OLD.slot_no
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'Invitation identity columns are immutable' USING ERRCODE='23514';
    END IF;

    IF NEW.state = 'REVOKED' THEN
        IF NOT EXISTS (SELECT FROM foundation.history_group_invitation_revocations r
                        WHERE r.invitation_id = NEW.id) THEN
            RAISE EXCEPTION 'REVOKED requires a revocation record' USING ERRCODE='23514';
        END IF;
        NEW.closed_at := clock_timestamp();
        NEW.consumed_at := NULL;
    ELSIF NEW.state = 'ACCEPTED' THEN
        NEW.consumed_at := clock_timestamp();
        NEW.closed_at := NEW.consumed_at;
        NEW.close_reason := 'ACCEPTED';
        IF NOT (NEW.created_at <= NEW.consumed_at AND NEW.consumed_at < NEW.expires_at) THEN
            RAISE EXCEPTION 'Invitation must be consumed within [created_at, expires_at)'
                USING ERRCODE='23514';
        END IF;
        IF NEW.destination_kind = 'EXISTING_GROUP'
           AND NOT EXISTS (SELECT FROM foundation.history_groups g
                            WHERE g.id = NEW.group_id
                              AND g.state_version = NEW.destination_version) THEN
            RAISE EXCEPTION 'Invitation destination version no longer matches the group'
                USING ERRCODE='23514';
        END IF;
    ELSIF NEW.state IN ('DECLINED','EXPIRED','SUPERSEDED') THEN
        NEW.closed_at := clock_timestamp();
        NEW.consumed_at := NULL;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_group_invitations_terminal_guard
    BEFORE UPDATE ON foundation.history_group_invitations
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_invitations_terminal_guard();

CREATE FUNCTION foundation.history_group_invitations_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE parent foundation.history_group_invitations;
BEGIN
    IF NEW.state <> 'PENDING' THEN
        RAISE EXCEPTION 'An invitation is created only in PENDING state' USING ERRCODE='23514';
    END IF;
    IF NEW.consumed_at IS NOT NULL OR NEW.closed_at IS NOT NULL OR NEW.close_reason IS NOT NULL THEN
        RAISE EXCEPTION 'A new invitation cannot carry closing fields' USING ERRCODE='23514';
    END IF;

    IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
                    JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id AND e.state = 'ACTIVE'
                    JOIN foundation.channel_connections c ON c.id = e.connection_id AND c.state = 'ACTIVE'
                    JOIN foundation.phone_identity_numbers n ON n.identity_id = b.identity_id AND n.valid_to IS NULL
                   WHERE b.identity_id = NEW.inviter_identity_id
                     AND b.endpoint_id = NEW.inviter_endpoint_id
                     AND b.state = 'ACTIVE') THEN
        RAISE EXCEPTION 'Inviter requires an active binding and an open number period'
            USING ERRCODE='23514';
    END IF;

    IF NEW.reissued_from_id IS NOT NULL THEN
        SELECT * INTO parent FROM foundation.history_group_invitations
         WHERE id = NEW.reissued_from_id;
        IF parent.id IS NULL THEN
            RAISE EXCEPTION 'Reissue parent does not exist' USING ERRCODE='23514';
        END IF;
        IF NEW.target_number_digest IS DISTINCT FROM parent.target_number_digest
           OR NEW.target_digest_key_id IS DISTINCT FROM parent.target_digest_key_id
           OR NEW.target_number_masked IS DISTINCT FROM parent.target_number_masked
           OR NEW.expected_identity_id IS DISTINCT FROM parent.expected_identity_id
           OR NEW.destination_kind IS DISTINCT FROM parent.destination_kind
           OR NEW.group_id IS DISTINCT FROM parent.group_id THEN
            RAISE EXCEPTION 'A reissue must copy the target fields from its parent'
                USING ERRCODE='23514';
        END IF;
        IF parent.state = 'ACCEPTED' THEN
            RAISE EXCEPTION 'An accepted invitation cannot be reissued' USING ERRCODE='23514';
        END IF;
        IF parent.state = 'PENDING' THEN
            RAISE EXCEPTION 'A PENDING parent must be closed before reissue' USING ERRCODE='23514';
        END IF;
        IF NEW.destination_kind = 'NEW_GROUP'
           AND parent.inviter_identity_id IS DISTINCT FROM NEW.inviter_identity_id THEN
            RAISE EXCEPTION 'A NEW_GROUP reissue must keep the same inviter' USING ERRCODE='23514';
        END IF;
    END IF;

    IF NEW.destination_kind = 'EXISTING_GROUP' THEN
        IF NOT EXISTS (SELECT FROM foundation.history_groups g
                        WHERE g.id = NEW.group_id
                          AND g.state_version = NEW.destination_version) THEN
            RAISE EXCEPTION 'destination_version must equal the current group state_version'
                USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT FROM foundation.history_group_memberships m
                        WHERE m.group_id = NEW.group_id
                          AND m.identity_id = NEW.inviter_identity_id
                          AND m.left_at IS NULL) THEN
            RAISE EXCEPTION 'The inviter must be an active member of the destination group'
                USING ERRCODE='23514';
        END IF;
    ELSE
        IF NEW.destination_version <> 0 THEN
            RAISE EXCEPTION 'NEW_GROUP invitation must target version 0' USING ERRCODE='23514';
        END IF;
        IF EXISTS (SELECT FROM foundation.history_group_memberships m
                    WHERE m.identity_id = NEW.inviter_identity_id
                      AND m.left_at IS NULL) THEN
            RAISE EXCEPTION 'The inviter already belongs to a group' USING ERRCODE='23514';
        END IF;
    END IF;

    IF NEW.reissued_from_id IS NULL THEN
        NEW.created_at := clock_timestamp();
        NEW.target_anchor_at := NEW.created_at;
        NEW.expires_at := NEW.created_at + make_interval(hours => 72);
    ELSE
        NEW.created_at := clock_timestamp();
        NEW.target_anchor_at := parent.target_anchor_at;
        NEW.expires_at := NEW.created_at + make_interval(hours => 72);
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_group_invitations_insert_guard
    BEFORE INSERT ON foundation.history_group_invitations
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_invitations_insert_guard();

CREATE FUNCTION foundation.history_group_memberships_terminal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.left_at IS NOT NULL THEN
        RAISE EXCEPTION 'A closed membership period is completely immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.joined_at IS DISTINCT FROM OLD.joined_at
       OR NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.identity_id IS DISTINCT FROM OLD.identity_id
       OR NEW.membership_version IS DISTINCT FROM OLD.membership_version
       OR NEW.source_invitation_id IS DISTINCT FROM OLD.source_invitation_id
       OR NEW.source_role IS DISTINCT FROM OLD.source_role THEN
        RAISE EXCEPTION 'Membership identity columns are immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.left_at IS NOT NULL AND NEW.left_at <= OLD.joined_at THEN
        RAISE EXCEPTION 'left_at must be strictly greater than joined_at' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_group_memberships_terminal_guard
    BEFORE UPDATE ON foundation.history_group_memberships
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_memberships_terminal_guard();

CREATE FUNCTION foundation.membership_notices_terminal_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.state <> 'PENDING'
           OR NEW.closed_at IS NOT NULL
           OR NEW.close_reason IS NOT NULL THEN
            RAISE EXCEPTION 'A new membership notice must be PENDING without close metadata'
                USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (
            SELECT 1
              FROM foundation.history_group_memberships m
              JOIN foundation.endpoint_bindings b ON b.identity_id = m.identity_id
              JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id
              JOIN foundation.channel_connections c ON c.id = e.connection_id
             WHERE m.id = NEW.membership_id
               AND m.left_at IS NOT NULL
               AND b.state = 'ACTIVE'
               AND e.id = NEW.target_endpoint_id
               AND e.state = 'ACTIVE'
               AND c.state = 'ACTIVE'
        ) THEN
            RAISE EXCEPTION 'Membership notice requires a closed membership and an active target endpoint of that identity'
                USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.state <> 'PENDING' THEN
        RAISE EXCEPTION 'A terminal membership notice is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.membership_id IS DISTINCT FROM OLD.membership_id
       OR NEW.notice_kind IS DISTINCT FROM OLD.notice_kind
       OR NEW.target_endpoint_id IS DISTINCT FROM OLD.target_endpoint_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'Membership notice identity columns are immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.outbox_event_id IS NOT NULL AND NEW.outbox_event_id IS DISTINCT FROM OLD.outbox_event_id THEN
        RAISE EXCEPTION 'Membership notice outbox_event_id is write-once and cannot be modified' USING ERRCODE='23514';
    END IF;
    IF NEW.state IN ('SENT','FAILED','UNDELIVERABLE') THEN
        NEW.closed_at := clock_timestamp();
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER membership_notices_terminal_guard
    BEFORE INSERT OR UPDATE ON foundation.membership_notices
    FOR EACH ROW EXECUTE FUNCTION foundation.membership_notices_terminal_guard();

CREATE FUNCTION foundation.identity_visibility_settings_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.version <> 1 THEN
            RAISE EXCEPTION 'Initial visibility settings version must be 1' USING ERRCODE='23514';
        END IF;
        NEW.updated_at := clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.identity_id IS DISTINCT FROM OLD.identity_id THEN
        RAISE EXCEPTION 'Visibility settings identity_id is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
        RAISE EXCEPTION 'Visibility settings version must increment by 1' USING ERRCODE='23514';
    END IF;
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
    RETURN NEW;
END $$;

CREATE TRIGGER identity_visibility_settings_guard
    BEFORE INSERT OR UPDATE ON foundation.identity_visibility_settings
    FOR EACH ROW EXECUTE FUNCTION foundation.identity_visibility_settings_guard();

CREATE FUNCTION foundation.history_group_memberships_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.left_at IS NOT NULL THEN
        RAISE EXCEPTION 'A new membership period must be open' USING ERRCODE='23514';
    END IF;

    IF NEW.source_invitation_id IS NULL OR NEW.source_role IS NULL THEN
        RAISE EXCEPTION 'A membership period requires a source invitation and role'
            USING ERRCODE='23514';
    END IF;

    IF NEW.source_role = 'ACCEPTER' AND EXISTS (
        SELECT FROM foundation.history_group_command_results r
          JOIN foundation.history_group_invitations i ON i.id = r.result_invitation_id
          JOIN foundation.channel_proof_consumptions c
               ON c.consumer_kind = 'GROUP_INVITATION' AND c.consumer_id = i.id
         WHERE r.operation = 'ACCEPT_INVITATION'
           AND r.outcome = 'ACCEPTED'
           AND r.result_membership_id = NEW.id
           AND r.result_group_id = NEW.group_id
           AND r.result_invitation_id = NEW.source_invitation_id
           AND i.state = 'ACCEPTED'
           AND i.consumed_at IS NOT NULL) THEN
        RETURN NEW;
    END IF;

    IF NEW.source_role = 'FOUNDER'
       AND NEW.membership_version = 1
       AND NOT EXISTS (SELECT FROM foundation.history_group_memberships m
                        WHERE m.group_id = NEW.group_id
                          AND m.identity_id = NEW.identity_id
                          AND m.id <> NEW.id) THEN
        IF EXISTS (
            SELECT FROM foundation.history_groups g
              JOIN foundation.history_group_invitations i ON i.id = g.created_by_invitation_id
             WHERE g.id = NEW.group_id
               AND g.origin_identity_id = NEW.identity_id
               AND i.id = NEW.source_invitation_id
               AND i.inviter_identity_id = NEW.identity_id
               AND i.destination_kind = 'NEW_GROUP'
               AND i.state = 'ACCEPTED') THEN
            RETURN NEW;
        END IF;
    END IF;

    RAISE EXCEPTION 'A membership period may be opened only by an accepted invitation'
        USING ERRCODE='23514';
END $$;

CREATE CONSTRAINT TRIGGER history_group_memberships_insert_guard
    AFTER INSERT ON foundation.history_group_memberships
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.history_group_memberships_insert_guard();

CREATE FUNCTION foundation.history_groups_creation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state_version <> 1 THEN
        RAISE EXCEPTION 'Initial group state_version must be 1' USING ERRCODE='23514';
    END IF;
    IF NEW.created_by_invitation_id IS NULL THEN
        RAISE EXCEPTION 'A group may be created only by an accepted NEW_GROUP invitation'
            USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.history_group_invitations i
                    WHERE i.id = NEW.created_by_invitation_id
                      AND i.destination_kind = 'NEW_GROUP'
                      AND i.inviter_identity_id = NEW.origin_identity_id) THEN
        RAISE EXCEPTION 'A group may be created only by a NEW_GROUP invitation of its initiator'
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER history_groups_creation_guard
    BEFORE INSERT ON foundation.history_groups
    FOR EACH ROW EXECUTE FUNCTION foundation.history_groups_creation_guard();

CREATE FUNCTION foundation.history_groups_creation_final_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.history_group_invitations i
                    WHERE i.id = NEW.created_by_invitation_id
                      AND i.state = 'ACCEPTED'
                      AND i.consumed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'A created group requires its invitation to be ACCEPTED'
            USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.history_group_command_results r
                    WHERE r.operation = 'ACCEPT_INVITATION'
                      AND r.outcome = 'ACCEPTED'
                      AND r.result_invitation_id = NEW.created_by_invitation_id
                      AND r.result_group_id = NEW.id) THEN
        RAISE EXCEPTION 'A created group requires an ACCEPT_INVITATION receipt for itself'
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER history_groups_creation_final_guard
    AFTER INSERT ON foundation.history_groups
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.history_groups_creation_final_guard();

-- ACLs (strictly column-level, zero table-level privileges).

REVOKE ALL ON foundation.history_groups, foundation.history_group_memberships,
    foundation.history_group_invitations, foundation.history_group_invitation_revocations,
    foundation.membership_notices, foundation.identity_visibility_settings,
    foundation.identity_visibility_setting_events,
    foundation.history_group_command_results, foundation.channel_proof_consumptions,
    foundation.restore_fence_applied, foundation.restore_reconciliation_state,
    foundation.restore_unresolved_scopes FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id, created_at, origin_identity_id, created_by_invitation_id, state_version),
      INSERT(id, origin_identity_id, created_by_invitation_id, state_version),
      UPDATE(state_version)
    ON foundation.history_groups TO fixlevelup_runtime;

GRANT SELECT(id, group_id, identity_id, joined_at, left_at, membership_version, source_invitation_id, source_role),
      INSERT(id, group_id, identity_id, joined_at, membership_version, source_invitation_id, source_role),
      UPDATE(left_at)
    ON foundation.history_group_memberships TO fixlevelup_runtime;

GRANT SELECT(id, group_id, destination_kind, destination_version, inviter_identity_id, inviter_endpoint_id,
             target_number_digest, target_digest_key_id, target_number_masked, target_anchor_at, reissued_from_id,
             expected_identity_id, expected_endpoint_id, token_sha256, token_key_id, slot_no, state,
             close_reason, created_at, expires_at, consumed_at, closed_at),
      INSERT(id, group_id, destination_kind, destination_version, inviter_identity_id, inviter_endpoint_id,
             target_number_digest, target_digest_key_id, target_number_masked, reissued_from_id,
             expected_identity_id, expected_endpoint_id, token_sha256, token_key_id, slot_no),
      UPDATE(state, close_reason, consumed_at, closed_at)
    ON foundation.history_group_invitations TO fixlevelup_runtime;

GRANT SELECT(invitation_id, revoked_by_binding_id, revoked_by_identity_id, is_initiator, reason, revoked_at),
      INSERT(invitation_id, revoked_by_binding_id, revoked_by_identity_id, reason)
    ON foundation.history_group_invitation_revocations TO fixlevelup_runtime;

GRANT SELECT(id, membership_id, notice_kind, target_endpoint_id, state, closed_at, close_reason, outbox_event_id, created_at),
      INSERT(id, membership_id, notice_kind, target_endpoint_id, outbox_event_id),
      UPDATE(state, closed_at, close_reason)
    ON foundation.membership_notices TO fixlevelup_runtime;

GRANT SELECT(identity_id, address_visible, contacts_visible, files_visible, messages_visible,
             manage_allowed, notify_others, version, updated_at),
      INSERT(identity_id, address_visible, contacts_visible, files_visible, messages_visible,
             manage_allowed, notify_others, version, updated_at),
      UPDATE(address_visible, contacts_visible, files_visible, messages_visible,
             manage_allowed, notify_others, version, updated_at)
    ON foundation.identity_visibility_settings TO fixlevelup_runtime;

GRANT SELECT(id, identity_id, version, address_visible, contacts_visible, files_visible, messages_visible,
             manage_allowed, notify_others, actor_identity_id, actor_endpoint_id, audit_id, occurred_at),
      INSERT(id, identity_id, version, address_visible, contacts_visible, files_visible, messages_visible,
             manage_allowed, notify_others, actor_identity_id, actor_endpoint_id, audit_id)
    ON foundation.identity_visibility_setting_events TO fixlevelup_runtime;

GRANT SELECT(operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
             result_invitation_id, result_group_id, result_membership_id, result_setting_event_id,
             accept_proof_id, accept_endpoint_id, audit_id, state_version, recorded_at),
      INSERT(operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome,
             result_invitation_id, result_group_id, result_membership_id, result_setting_event_id,
             accept_proof_id, accept_endpoint_id, audit_id, state_version)
    ON foundation.history_group_command_results TO fixlevelup_runtime;

GRANT SELECT(proof_id, consumer_kind, consumer_id, consumed_at),
      INSERT(proof_id, consumer_kind, consumer_id, consumed_at)
    ON foundation.channel_proof_consumptions TO fixlevelup_runtime;

GRANT SELECT(correlation_id, scope_kind, scope_id, aux_request_id, fence_kind, fence_value, applied_at),
      INSERT(correlation_id, scope_kind, scope_id, aux_request_id, fence_kind, fence_value)
    ON foundation.restore_fence_applied TO fixlevelup_runtime;

GRANT SELECT(singleton, reconciled_watermark, reconciled_at, reconciled_db_oid,
             reconciled_postmaster_start, boot_token, runtime_ready),
      UPDATE(reconciled_watermark, reconciled_at, reconciled_db_oid,
             reconciled_postmaster_start, boot_token, runtime_ready)
    ON foundation.restore_reconciliation_state TO fixlevelup_runtime;

GRANT SELECT(scope_kind, scope_id, aux_request_id, correlation_id, recorded_at),
      INSERT(scope_kind, scope_id, aux_request_id, correlation_id)
    ON foundation.restore_unresolved_scopes TO fixlevelup_runtime;

-- Append-only triggers.
CREATE TRIGGER history_groups_append_only BEFORE DELETE OR TRUNCATE ON foundation.history_groups
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER history_group_memberships_append_only BEFORE DELETE OR TRUNCATE ON foundation.history_group_memberships
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER history_group_invitations_append_only BEFORE DELETE OR TRUNCATE ON foundation.history_group_invitations
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER history_group_invitation_revocations_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.history_group_invitation_revocations
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER membership_notices_append_only BEFORE DELETE OR TRUNCATE ON foundation.membership_notices
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER identity_visibility_settings_append_only
    BEFORE DELETE OR TRUNCATE ON foundation.identity_visibility_settings
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER identity_visibility_setting_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.identity_visibility_setting_events
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER history_group_command_results_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.history_group_command_results
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER channel_proof_consumptions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.channel_proof_consumptions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER restore_fence_applied_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.restore_fence_applied
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

REVOKE ALL ON FUNCTION
    foundation.number_action_proof_uses_bridge(),
    foundation.channel_proofs_consumption_guard(),
    foundation.history_group_accept_receipt_guard(),
    foundation.history_group_invitation_accept_guard(),
    foundation.history_groups_state_version_guard(),
    foundation.history_group_invitation_revocations_guard(),
    foundation.history_group_invitation_revoke_close(),
    foundation.history_group_invitations_terminal_guard(),
    foundation.history_group_invitations_insert_guard(),
    foundation.history_group_memberships_terminal_guard(),
    foundation.membership_notices_terminal_guard(),
    foundation.identity_visibility_settings_guard(),
    foundation.history_group_memberships_insert_guard(),
    foundation.history_groups_creation_guard(),
    foundation.history_groups_creation_final_guard()
    FROM PUBLIC, fixlevelup_runtime;

CREATE FUNCTION foundation.membership_notices_expire(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE expired_count integer := 0;
        notice_row record;
        audit_uuid uuid;
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'Notice expiration batch must be between 1 and 1000' USING ERRCODE='22023';
    END IF;
    FOR notice_row IN
        SELECT id, membership_id, target_endpoint_id
          FROM foundation.membership_notices
         WHERE state = 'PENDING'
           AND created_at <= clock_timestamp() - make_interval(hours => 72)
         ORDER BY created_at ASC, id ASC
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    LOOP
        audit_uuid := pg_catalog.gen_random_uuid();
        INSERT INTO foundation.audit_logs(id, operation, correlation_id, details)
        VALUES (audit_uuid, 'P07_MEMBERSHIP_NOTICE_EXPIRED', notice_row.id,
                pg_catalog.jsonb_build_object('noticeId', notice_row.id,
                    'membershipId', notice_row.membership_id,
                    'targetEndpointId', notice_row.target_endpoint_id));
        UPDATE foundation.membership_notices
           SET state = 'FAILED', closed_at = clock_timestamp(), close_reason = NULL
         WHERE id = notice_row.id AND state = 'PENDING';
        expired_count := expired_count + 1;
    END LOOP;
    RETURN expired_count;
END $$;

CREATE FUNCTION foundation.restore_reconcile_clear_unresolved(p_correlation_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE cleared integer;
BEGIN
    DELETE FROM foundation.restore_unresolved_scopes
     WHERE correlation_id = p_correlation_id;
    GET DIAGNOSTICS cleared = ROW_COUNT;
    RETURN cleared;
END $$;

CREATE FUNCTION foundation.p07_read_identity_phone_cell(p_identity_id uuid)
RETURNS TABLE (
    id            uuid,
    number_key_id varchar,
    number_nonce  bytea,
    number_cipher bytea,
    number_tag    bytea,
    aad_context   varchar
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT pin.id, pin.number_key_id, pin.number_nonce, pin.number_cipher, pin.number_tag, pin.aad_context
      FROM foundation.phone_identity_numbers pin
     WHERE pin.identity_id = p_identity_id
       AND pin.valid_to IS NULL
       AND EXISTS (
           SELECT 1
             FROM foundation.restore_reconciliation_state r
            WHERE r.singleton = true
              AND r.runtime_ready = true
              AND r.boot_token IS NOT NULL
              AND r.reconciled_db_oid = (
                  SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()
              )
              AND r.reconciled_postmaster_start = pg_catalog.pg_postmaster_start_time()
       )
       AND NOT EXISTS (
           SELECT 1
             FROM foundation.restore_unresolved_scopes u
            WHERE u.scope_kind = 'NUMBER'
              AND u.scope_id = pin.id
       )
       AND (
           EXISTS (
               SELECT 1
                 FROM foundation.endpoint_bindings b
                 JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id
                 JOIN foundation.channel_connections c ON c.id = e.connection_id
                WHERE b.identity_id = p_identity_id
                  AND b.state = 'ACTIVE'
                  AND e.state = 'ACTIVE'
                  AND c.state = 'ACTIVE'
                  AND NOT EXISTS (
                      SELECT 1 FROM foundation.restore_unresolved_scopes u
                       WHERE u.scope_kind = 'BINDING' AND u.scope_id = b.id
                  )
           )
           OR EXISTS (
               SELECT 1
                 FROM foundation.history_group_memberships m
                WHERE m.identity_id = p_identity_id
                  AND m.left_at IS NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM foundation.restore_unresolved_scopes u
                       WHERE u.scope_kind = 'MEMBERSHIP' AND u.scope_id = m.id
                  )
           )
           OR EXISTS (
               SELECT 1
                 FROM foundation.history_group_invitations i
                WHERE i.inviter_identity_id = p_identity_id
                  AND i.state = 'PENDING'
                  AND i.expires_at > clock_timestamp()
                  AND NOT EXISTS (
                      SELECT 1 FROM foundation.restore_unresolved_scopes u
                       WHERE u.scope_kind = 'INVITATION' AND u.scope_id = i.id
                  )
           )
       )
     LIMIT 1;
$$;

REVOKE ALL ON FUNCTION
    foundation.membership_notices_expire(integer),
    foundation.restore_reconcile_clear_unresolved(uuid),
    foundation.p07_read_identity_phone_cell(uuid)
    FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION
    foundation.membership_notices_expire(integer),
    foundation.restore_reconcile_clear_unresolved(uuid),
    foundation.p07_read_identity_phone_cell(uuid)
    TO fixlevelup_runtime;

DO $$
DECLARE leaked text;
BEGIN
    SELECT pg_catalog.string_agg(c.relname, ', ') INTO leaked
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN (
           'history_groups','history_group_memberships','history_group_invitations',
           'history_group_invitation_revocations','membership_notices',
           'identity_visibility_settings','identity_visibility_setting_events',
           'history_group_command_results','channel_proof_consumptions',
           'restore_fence_applied','restore_reconciliation_state','restore_unresolved_scopes'
       )
       AND pg_catalog.has_table_privilege('fixlevelup_runtime', c.oid,
             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN');
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'Table-level privilege leaked on 036 tables: %', leaked USING ERRCODE='42501';
    END IF;
END $$;

COMMIT;
