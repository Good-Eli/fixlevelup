BEGIN;

SET LOCAL search_path = pg_catalog;

-- P07-02a · 032 · Continuation decisions, reissue record and the command journal
-- (docs/P07-02-CONTRACT.md §3, §6).
--
-- Three facts are introduced and they are deliberately separate:
--   * `identity_continuations` — the SERVER's decision about one presented endpoint
--     and one number: did it continue an existing history (Б2/Б3), was it isolated
--     (Б3/Б4) or confirmed from the previous account (Б3.1)? The row is the audit of
--     the decision, not a permission: permissions still live in `endpoint_bindings`;
--   * `number_reissue_events` — the staff-reviewed record of a number changing hands;
--   * `identity_command_results` — the replay journal of the 02 operations.
--
-- The calendar arithmetic is a shared function, not a per-call implementation: Б3,
-- Б3.1 and the 6-month window all clamp to the last day of the target month, and two
-- implementations of that rule WOULD drift. `STABLE` is correct: it depends only on
-- its arguments.
--
-- This migration also replaces the body of `foundation.request_effect_guard` from 031.
-- ONLY the number-match predicate of the `C / REPAIR / MESSENGER / NEW` branch changes
-- (contract §3.6): an isolated history has no open period, so the old predicate refused
-- every request the new slice is supposed to allow. Every other predicate, and the
-- F/STAFF branches, are preserved verbatim.

-- ---------------------------------------------------------------------------
-- 1. Calendar arithmetic in UTC (contract §3.3, §4.2).
-- ---------------------------------------------------------------------------
-- `31 January + 1 month` is the last day of February, not 3 March: the day is clamped
-- to the target month and the time of day is carried over unchanged. The computation
-- is done in UTC explicitly, so a database timezone cannot move a boundary.
CREATE FUNCTION foundation.p07_add_calendar_months(source_at timestamptz, offset_months integer)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
    WITH utc_time AS (SELECT source_at AT TIME ZONE 'UTC' AS t),
         target AS (
             SELECT date_trunc('month', t) + make_interval(months => offset_months) AS tm, t
             FROM utc_time),
         edge AS (SELECT tm, t, tm + interval '1 month' - interval '1 day' AS last_day FROM target)
    SELECT (tm + make_interval(days => LEAST(extract(day from t)::integer,
              extract(day from last_day)::integer) - 1) + (t - date_trunc('day', t))) AT TIME ZONE 'UTC'
    FROM edge;
$$;

-- Composite key the continuation rows need to prove that a binding belongs to the
-- SAME endpoint the decision names: `id` alone would accept a binding of another
-- account, and the isolated fallback in the effect guard reads exactly this pair.
ALTER TABLE foundation.endpoint_bindings
    ADD CONSTRAINT endpoint_bindings_id_endpoint_key UNIQUE (id, endpoint_id);

-- The endpoint advisory lock of the global order (contract §3.6): connection, number,
-- ENDPOINT, then rows. Two transactions that resolve the same platform account — one
-- issuing a request, one confirming from the previous account — must serialise before
-- they read the binding, and the row lock alone cannot do it for an endpoint that does
-- not exist yet. The space differs from the connection, number and command spaces so
-- two different locks can never collide.
CREATE FUNCTION foundation.p07_endpoint_lock_key(p_connection uuid, p_subject text) RETURNS bigint
    LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS
$$ SELECT hashtextextended(p_connection::text||'|'||p_subject, 734309::bigint) $$;

-- ---------------------------------------------------------------------------
-- 2. Continuation decisions.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.identity_continuations (
    id uuid PRIMARY KEY,
    endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    identity_id uuid REFERENCES foundation.phone_identities(id),
    created_identity_id uuid REFERENCES foundation.phone_identities(id),
    prior_identity_id uuid REFERENCES foundation.phone_identities(id),
    rule varchar(8) NOT NULL,
    outcome varchar(16) NOT NULL,
    reason varchar(32) NOT NULL,
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    proof_id uuid NOT NULL REFERENCES foundation.channel_proofs(id),
    isolated_binding_id uuid UNIQUE,
    continuation_binding_id uuid UNIQUE,
    activity_at timestamptz,
    threshold_at timestamptz,
    threshold_months integer CHECK (threshold_months BETWEEN 1 AND 60),
    activity_policy_revision text CHECK (length(activity_policy_revision) BETWEEN 1 AND 96),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (isolated_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (continuation_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    -- The decision vocabulary is closed: a rule may only produce the outcomes the
    -- contract names for it, so a future code path cannot invent `B2 / ISOLATED`.
    CHECK (
        (rule='B2' AND outcome='CONTINUED' AND reason='OPEN_REQUEST')
        OR (rule='B3' AND (
               (outcome='CONTINUED' AND reason='WITHIN_THRESHOLD')
            OR (outcome='ISOLATED' AND reason IN ('STALE_ACTIVITY','UNKNOWN_ACTIVITY','AMBIGUOUS','CONFLICT'))))
        OR (rule='B4' AND outcome='ISOLATED' AND reason='REISSUED')
        OR (rule='B31' AND outcome='CONTINUED' AND reason='PRIOR_ACCOUNT_CONFIRMED')
        OR (rule='G3' AND outcome='CONTINUED' AND reason='NUMBER_CHANGED')
    ),
    -- A continued decision points at the EXISTING identity and has no new identity;
    -- an isolated decision created one, and it is never the identity it isolated from.
    CHECK (
        (outcome='CONTINUED' AND identity_id IS NOT NULL AND created_identity_id IS NULL
            AND isolated_binding_id IS NULL)
        OR (outcome='ISOLATED' AND created_identity_id IS NOT NULL
            AND identity_id IS DISTINCT FROM created_identity_id AND isolated_binding_id IS NOT NULL)
    ),
    -- Б3.1 is the only rule that links two identities and names the resulting binding.
    CHECK (
        (rule='B31' AND prior_identity_id IS NOT NULL AND continuation_binding_id IS NOT NULL
            AND prior_identity_id IS DISTINCT FROM identity_id)
        OR (rule<>'B31' AND prior_identity_id IS NULL AND continuation_binding_id IS NULL)
    ),
    -- The activity threshold is recorded EXACTLY when it decided the outcome, with the
    -- policy revision that produced it. `UNKNOWN_ACTIVITY` has no dates at all — the
    -- absence of a row is the fact, not a zero.
    CHECK (
        (reason IN ('WITHIN_THRESHOLD','STALE_ACTIVITY','UNKNOWN_ACTIVITY')
            AND threshold_months IS NOT NULL AND activity_policy_revision IS NOT NULL
            AND (
                 (reason='UNKNOWN_ACTIVITY' AND activity_at IS NULL AND threshold_at IS NULL)
                 OR (reason<>'UNKNOWN_ACTIVITY' AND activity_at IS NOT NULL AND threshold_at IS NOT NULL)
            ))
        OR (reason NOT IN ('WITHIN_THRESHOLD','STALE_ACTIVITY','UNKNOWN_ACTIVITY')
            AND activity_at IS NULL AND threshold_at IS NULL
            AND threshold_months IS NULL AND activity_policy_revision IS NULL)
    )
);
CREATE INDEX identity_continuations_endpoint_idx
    ON foundation.identity_continuations(endpoint_id, decided_at DESC);
CREATE INDEX identity_continuations_prior_idx
    ON foundation.identity_continuations(identity_id, prior_identity_id) WHERE rule='B31';
CREATE INDEX identity_continuations_isolated_number_idx
    ON foundation.identity_continuations(number_digest, endpoint_id) WHERE outcome='ISOLATED';

-- ---------------------------------------------------------------------------
-- 3. Recorded reissue (contract §3.4).
-- ---------------------------------------------------------------------------
-- The table is AUDIT, not the signal: the signal read by the rules is the closed
-- ownership period with `ended_reason='REISSUED'` (D57). Both are written in one
-- transaction, and neither can be edited afterwards.
CREATE TABLE foundation.number_reissue_events (
    id uuid PRIMARY KEY,
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    digest_key_id varchar(64) NOT NULL,
    old_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    old_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    new_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    new_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    basis varchar(24) NOT NULL CHECK (basis IN ('PROVIDER_NOTICE','STAFF_EVIDENCE','SUBSCRIBER_CLAIM','ADMIN')),
    evidence_ref uuid NOT NULL,
    staff_id uuid,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (old_identity_id <> new_identity_id),
    -- A staff-reviewed reissue must name the reviewer; a provider notice must not
    -- pretend one exists.
    CHECK ((basis IN ('STAFF_EVIDENCE','ADMIN')) = (staff_id IS NOT NULL))
);

-- ---------------------------------------------------------------------------
-- 4. Replay journal of the 02 operations (contract §3.7).
-- ---------------------------------------------------------------------------
-- Only internal identifiers, closed outcome codes and service versions are kept:
-- no raw number, no platform event and no confirmation token. The key digest and the
-- intent fingerprint use SEPARATE HMAC spaces, so a leaked digest cannot be replayed
-- as a fingerprint.
CREATE TABLE foundation.identity_command_results (
    operation varchar(24) NOT NULL CHECK (operation IN
        ('CONTINUE_HISTORY','RECORD_REISSUE','ISSUE_CONFIRMATION','COMPLETE_CONFIRMATION','CANCEL_CONFIRMATION','CHANGE_CONSENT','REPLACE_NUMBER')),
    actor_scope varchar(96) NOT NULL,
    key_digest bytea NOT NULL CHECK (octet_length(key_digest)=32),
    fingerprint_key_id varchar(64) NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    outcome varchar(16) NOT NULL CHECK (outcome IN
        ('EXISTING','CREATED','CONTINUED','ISOLATED','RECORDED','ISSUED','REVOKED','CONSENT_CHANGED','REPLACED')),
    result_id uuid NOT NULL,
    result_binding_id uuid REFERENCES foundation.endpoint_bindings(id),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (
        (operation='CONTINUE_HISTORY' AND outcome IN ('EXISTING','CREATED','CONTINUED','ISOLATED'))
        OR (operation='RECORD_REISSUE' AND outcome='RECORDED')
        OR (operation='ISSUE_CONFIRMATION' AND outcome='ISSUED')
        OR (operation='COMPLETE_CONFIRMATION' AND outcome='CONTINUED')
        OR (operation='CANCEL_CONFIRMATION' AND outcome='REVOKED')
        OR (operation='CHANGE_CONSENT' AND outcome='CONSENT_CHANGED')
        OR (operation='REPLACE_NUMBER' AND outcome='REPLACED')
    ),
    -- The two confirmation operations describe a request, not a binding.
    CHECK ((operation IN ('ISSUE_CONFIRMATION','CANCEL_CONFIRMATION')) = (result_binding_id IS NULL)),
    PRIMARY KEY (operation, actor_scope, key_digest)
);

-- ---------------------------------------------------------------------------
-- 5. The one widened write: opening a period at the same instant it closes another.
-- ---------------------------------------------------------------------------
-- `phone_identity_numbers_guard` (025) keeps `valid_from` immutable on UPDATE; Б4 and
-- Г3 must OPEN a period at the exact T0 that closes the previous one, so the runtime
-- receives a column-scoped INSERT(valid_from) right — and nothing else new.
GRANT INSERT(valid_from) ON foundation.phone_identity_numbers TO fixlevelup_runtime;

-- The three new tables follow the SAME ACL discipline as every other P07 table: the
-- runtime gets COLUMN grants and never a table-level privilege (030, profile `P07`).
-- The effect is identical to `GRANT SELECT, INSERT ON <table>` — every column is
-- granted, nothing is updatable — but the reviewed invariant stays intact: a future
-- migration that silently widens a table into one broad grant still moves the
-- profile, which a table-level grant would have made indistinguishable from the
-- reviewed state. Only the decision clock can be supplied explicitly, so the
-- application can persist the same PostgreSQL T0 it used for the decision.
REVOKE ALL ON foundation.identity_continuations, foundation.number_reissue_events,
    foundation.identity_command_results FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id, endpoint_id, identity_id, created_identity_id, prior_identity_id, rule, outcome,
        reason, number_digest, proof_id, isolated_binding_id, continuation_binding_id, activity_at,
        threshold_at, threshold_months, activity_policy_revision, decided_at),
      INSERT(id, endpoint_id, identity_id, created_identity_id, prior_identity_id, rule, outcome,
        reason, number_digest, proof_id, isolated_binding_id, continuation_binding_id, activity_at,
        threshold_at, threshold_months, activity_policy_revision, decided_at)
    ON foundation.identity_continuations TO fixlevelup_runtime;

GRANT SELECT(id, number_digest, digest_key_id, old_identity_id, old_number_id, new_identity_id,
        new_number_id, basis, evidence_ref, staff_id, occurred_at),
      INSERT(id, number_digest, digest_key_id, old_identity_id, old_number_id, new_identity_id,
        new_number_id, basis, evidence_ref, staff_id)
    ON foundation.number_reissue_events TO fixlevelup_runtime;

GRANT SELECT(operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome, result_id,
        result_binding_id, recorded_at),
      INSERT(operation, actor_scope, key_digest, fingerprint_key_id, fingerprint, outcome, result_id,
        result_binding_id)
    ON foundation.identity_command_results TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.p07_add_calendar_months(timestamptz, integer)
    FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_add_calendar_months(timestamptz, integer)
    TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.p07_endpoint_lock_key(uuid, text) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_endpoint_lock_key(uuid, text) TO fixlevelup_runtime;

-- Append-only: a decision, a reissue record and a journal row are history. The
-- statement-level trigger covers DELETE and TRUNCATE, which no column grant would.
DO $$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ARRAY['identity_continuations','number_reissue_events','identity_command_results'] LOOP
        EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.%I
            FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change()', rel||'_immutable', rel);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 6. request_effect_guard: the isolated-history number match (contract §3.6).
-- ---------------------------------------------------------------------------
-- Everything below is the 031 body, byte for byte, except the single predicate
-- replaced in the C branch. A reader can diff this block against 031 and see only
-- the intended change.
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
                AND NEW.command IN ('CreateCallback','CreateRepair','ChooseCallback','WithdrawPhonePermission','CancelRequest'))
             OR (NEW.actor_type='STAFF' AND NEW.actor_staff_id IS NOT NULL AND NEW.actor_session_id IS NULL
                AND NEW.actor_channel_endpoint_id IS NULL
                AND NEW.command IN ('CreateCallback','CreateRepair','StartReview','ConvertCallback','ChangeDetails',
                    'RecordCoverageAssessment','ChangeContact','ReadyForDispatch','WithdrawPhonePermission','CancelRequest'))
             OR (NEW.actor_type='C' AND NEW.actor_channel_endpoint_id IS NOT NULL AND NEW.actor_session_id IS NULL
                AND NEW.actor_staff_id IS NULL AND NEW.command IN ('CreateRepair'))) THEN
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
            -- The channel submit is proven by its own origin chain and by the absence
            -- of both web and manual evidence: two visibility bases are refused.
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
    -- The exact own-form owner for CUSTOMER follow-up commands.
    IF NEW.actor_type='F' AND NEW.command IN ('WithdrawPhonePermission','CancelRequest') THEN
        IF NOT EXISTS (SELECT FROM foundation.request_session_submits s
            JOIN foundation.request_events e ON (e.id,e.request_id)=(s.event_id,s.request_id)
            WHERE s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id
              AND e.actor_type='F' AND e.actor_session_id=NEW.actor_session_id
              AND e.command=s.submit_command) THEN
            RAISE EXCEPTION 'Incomplete form submit for a follow-up command' USING ERRCODE='23514';
        END IF;
    END IF;
    -- Platform consistency (D3): the origin platform is never taken from the client.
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
            -- Third form: a verified customer creates the request directly in NEW.
            -- The origin chain is a closed loop, not four independent references.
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
                      -- P07-02a (contract §3.6): a request may also be created in an
                      -- ISOLATED history, which by definition has NO open ownership period
                      -- (the number still belongs to somebody else). The fallback branch is
                      -- narrow on purpose: the identity must have no open period at all, and
                      -- an ISOLATED decision must exist for exactly this binding, endpoint
                      -- and identity, whose digest equals the proof being consumed.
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
    ELSIF EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id) THEN
        RAISE EXCEPTION 'Phone permission on a no-call or unrelated command' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;

COMMIT;
