BEGIN;

-- P07-03a · 034 · Web channel link (docs/P07-03-CONTRACT.md §2, §5).
--
-- A submitted web request that waits for its messenger (`WAITING_TELEGRAM_LINK` /
-- `WAITING_CHANNEL_LINK`) gets ONE one-time link per original F session. The link is
-- a REQUEST, not a permission: the permission is still the resulting
-- `endpoint_bindings` row and the `request_channel_origins` edge of the request.
--
-- Four facts are introduced, and none is derivable from another:
--   * `channel_link_challenges` — the one-time link, its fixed provider/option/
--     connection, the single candidate and the terminal transition;
--   * `channel_link_completions` — the one completion of a challenge by one event;
--   * `channel_link_candidate_payloads` — the temporary encrypted snapshot of the
--     accepted platform proof, needed only between CLAIM and CONFIRM;
--   * `channel_link_operations` — the append-only journal of issue/claim/confirm/
--     revoke/expire with their idempotency keys.
--
-- The deferred effect guard gains the `CompleteChannelLink` branch. It is patched into
-- the SAME function body as 032 (the live one), and the branch is placed BEFORE the
-- closing phone-permission fallback, so the "no stray phone effect" rule keeps holding
-- for the new command.

SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. The one-time web link (§2.1–§2.4).
-- ---------------------------------------------------------------------------
-- The link belongs to the ORIGINAL submitted request and to the F session that
-- submitted it: the composite FK names the real submit edge, so a link can never be
-- attached to somebody else's request or to a request that has no form submit.
CREATE TABLE foundation.channel_link_challenges (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL,
    session_id uuid NOT NULL,
    -- The provider, connection and catalog/option versions are read from the SAVED
    -- `request_channel_choices` row on the server and pinned here: a later platform
    -- switch must not silently re-point an already issued link.
    provider varchar(8) NOT NULL CHECK (provider IN ('TG','VK','MAX')),
    connection_id uuid NOT NULL REFERENCES foundation.channel_connections(id),
    catalog_version_id uuid NOT NULL,
    option_version_id uuid NOT NULL,
    token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
    token_key_id varchar(64) NOT NULL
        CHECK (token_key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CANDIDATE','CONFIRMED','EXPIRED','REVOKED')),
    -- Exactly one candidate per link. `candidate_version` is the strong validator the
    -- original form confirms with; `candidate_mask` is built on the SERVER from the
    -- admitted number and never from the body.
    candidate_version integer CHECK (candidate_version IS NULL OR candidate_version > 0),
    candidate_endpoint_id uuid,
    candidate_proof_id uuid,
    candidate_digest bytea CHECK (candidate_digest IS NULL OR octet_length(candidate_digest) = 32),
    candidate_mask varchar(32),
    claimed_at timestamptz,
    -- §2.2/§2.6: a link admits a BOUNDED number of claim attempts. The counter lives
    -- on the link rather than in a separate throttle bucket because the limit is per
    -- link, and it must survive the very refusals it counts.
    claim_attempts integer NOT NULL DEFAULT 0 CHECK (claim_attempts >= 0),
    consumed_event_id uuid REFERENCES foundation.request_events(id),
    consumed_at timestamptz,
    CHECK (expires_at > issued_at),
    -- The candidate proof must be a proof of THIS candidate endpoint.
    FOREIGN KEY (candidate_proof_id, candidate_endpoint_id)
        REFERENCES foundation.channel_proofs(id, endpoint_id),
    FOREIGN KEY (request_id, session_id)
        REFERENCES foundation.request_session_submits(request_id, session_id),
    -- Three shapes and nothing between them. `CONFIRMED` additionally requires the
    -- consumption pair, so a link cannot read as confirmed without the event that did it.
    -- `EXPIRED`/`REVOKED` never carry the consumption pair and always drop the temporary
    -- mask of an unfinished candidate.
    CHECK (
        (state = 'ISSUED'
            AND candidate_version IS NULL AND candidate_endpoint_id IS NULL
            AND candidate_proof_id IS NULL AND candidate_digest IS NULL AND candidate_mask IS NULL
            AND claimed_at IS NULL AND consumed_event_id IS NULL AND consumed_at IS NULL)
        OR (state = 'CANDIDATE'
            AND candidate_version IS NOT NULL AND candidate_endpoint_id IS NOT NULL
            AND candidate_proof_id IS NOT NULL AND candidate_digest IS NOT NULL
            AND candidate_mask IS NOT NULL AND claimed_at IS NOT NULL
            AND consumed_event_id IS NULL AND consumed_at IS NULL)
        OR (state = 'CONFIRMED'
            AND candidate_version IS NOT NULL AND candidate_endpoint_id IS NOT NULL
            AND candidate_proof_id IS NOT NULL AND candidate_digest IS NOT NULL
            AND candidate_mask IS NOT NULL AND claimed_at IS NOT NULL
            AND consumed_event_id IS NOT NULL AND consumed_at IS NOT NULL)
        OR (state IN ('EXPIRED','REVOKED')
            AND candidate_mask IS NULL
            AND consumed_event_id IS NULL AND consumed_at IS NULL
            AND ((candidate_version IS NULL AND candidate_endpoint_id IS NULL
                  AND candidate_proof_id IS NULL AND candidate_digest IS NULL AND claimed_at IS NULL)
              OR (candidate_version IS NOT NULL AND candidate_endpoint_id IS NOT NULL
                  AND candidate_proof_id IS NOT NULL AND candidate_digest IS NOT NULL AND claimed_at IS NOT NULL)))
    )
);

-- One live link per F session: a second open link for the same session would let two
-- competing candidates exist for one draft.
CREATE UNIQUE INDEX channel_link_challenges_open_session_key
    ON foundation.channel_link_challenges(session_id) WHERE state IN ('ISSUED','CANDIDATE');
-- One CONFIRMED link per request: the request moves to MANAGER_REVIEW exactly once.
CREATE UNIQUE INDEX channel_link_challenges_confirmed_request_key
    ON foundation.channel_link_challenges(request_id) WHERE state='CONFIRMED';
-- The token is stored only as a keyed digest, and a digest is never shared by two links.
CREATE UNIQUE INDEX channel_link_challenges_token_key
    ON foundation.channel_link_challenges(token_hash);
-- Composite identity of a link, so the journal and the completion can name it as a
-- PAIR without ever referencing the mutable `requests` row.
ALTER TABLE foundation.channel_link_challenges
    ADD CONSTRAINT channel_link_challenges_id_request_key UNIQUE (id, request_id);

CREATE FUNCTION foundation.channel_link_challenges_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- Everything the decision was made about is fixed at issue time.
        IF ROW(NEW.id,NEW.request_id,NEW.session_id,NEW.provider,NEW.connection_id,
               NEW.catalog_version_id,NEW.option_version_id,NEW.token_hash,NEW.token_key_id,
               NEW.issued_at,NEW.expires_at)
           IS DISTINCT FROM
           ROW(OLD.id,OLD.request_id,OLD.session_id,OLD.provider,OLD.connection_id,
               OLD.catalog_version_id,OLD.option_version_id,OLD.token_hash,OLD.token_key_id,
               OLD.issued_at,OLD.expires_at) THEN
            RAISE EXCEPTION 'Channel link identity is immutable' USING ERRCODE='23514';
        END IF;
        -- `claim_attempts` IS the per-link anti-enumeration budget (§2.6): every claim
        -- pays one attempt, including the refusals the counter is supposed to absorb.
        -- The counter may therefore only grow. If it could be lowered, the runtime —
        -- which holds the column UPDATE grant — would buy unlimited guesses by resetting
        -- it after each refusal, and the limit would bound nothing at all.
        IF NEW.claim_attempts < OLD.claim_attempts THEN
            RAISE EXCEPTION 'Channel link claim attempts cannot decrease' USING ERRCODE='23514';
        END IF;
        IF OLD.state IN ('CONFIRMED','EXPIRED','REVOKED') THEN
            -- Terminal rows never reopen, never gain a second consumption, and freeze
            -- all candidate, mask, consumption, and attempt columns once terminal.
            IF NEW.state <> OLD.state
                OR ROW(NEW.candidate_version,NEW.candidate_endpoint_id,NEW.candidate_proof_id,
                       NEW.candidate_digest,NEW.candidate_mask,NEW.claimed_at,NEW.consumed_event_id,NEW.consumed_at)
                   IS DISTINCT FROM
                   ROW(OLD.candidate_version,OLD.candidate_endpoint_id,OLD.candidate_proof_id,
                       OLD.candidate_digest,OLD.candidate_mask,OLD.claimed_at,OLD.consumed_event_id,OLD.consumed_at) THEN
                RAISE EXCEPTION 'Channel link is terminal' USING ERRCODE='23514';
            END IF;
            -- A terminal link keeps the budget it already spent: the counter is the
            -- evidence of how many attempts this token really absorbed, so a late
            -- "correction" of it is exactly the rewrite the limit exists to prevent.
            IF NEW.claim_attempts <> OLD.claim_attempts THEN
                RAISE EXCEPTION 'Channel link claim attempts are frozen once terminal'
                    USING ERRCODE='23514';
            END IF;
            RETURN NEW;
        END IF;
        IF OLD.state = 'ISSUED' AND NEW.state NOT IN ('ISSUED','CANDIDATE','EXPIRED','REVOKED') THEN
            RAISE EXCEPTION 'Channel link transition is not allowed' USING ERRCODE='23514';
        END IF;
        IF OLD.state = 'CANDIDATE' AND NEW.state NOT IN ('CANDIDATE','CONFIRMED','EXPIRED','REVOKED') THEN
            RAISE EXCEPTION 'Channel link transition is not allowed' USING ERRCODE='23514';
        END IF;
        IF OLD.state = 'ISSUED' AND NEW.state IN ('EXPIRED','REVOKED')
            AND (NEW.candidate_version IS NOT NULL OR NEW.candidate_endpoint_id IS NOT NULL
                 OR NEW.candidate_proof_id IS NOT NULL OR NEW.candidate_digest IS NOT NULL
                 OR NEW.candidate_mask IS NOT NULL OR NEW.claimed_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Unclaimed terminal link cannot carry candidate fields' USING ERRCODE='23514';
        END IF;
        -- A fixed candidate is never replaced: another endpoint needs a new Issue, which
        -- revokes this link and issues a new one with a new linkId. The claim instant and
        -- the mask are fixed with it, so a re-claim cannot move the candidate's time.
        IF OLD.state = 'CANDIDATE' AND NEW.state = 'CANDIDATE'
            AND (NEW.claimed_at IS DISTINCT FROM OLD.claimed_at
                 OR NEW.candidate_mask IS DISTINCT FROM OLD.candidate_mask) THEN
            RAISE EXCEPTION 'Channel link candidate is fixed' USING ERRCODE='23514';
        END IF;
        -- A CONFIRMED link keeps the mask it was confirmed with: only a terminal row
        -- that never completed may drop it.
        IF OLD.state = 'CANDIDATE' AND NEW.state = 'CONFIRMED'
            AND NEW.candidate_mask IS DISTINCT FROM OLD.candidate_mask THEN
            RAISE EXCEPTION 'Channel link candidate is fixed' USING ERRCODE='23514';
        END IF;
        -- A fixed candidate is never replaced: another endpoint needs a new Issue, which
        -- revokes this link and issues a new one with a new linkId.
        IF OLD.candidate_proof_id IS NOT NULL
            AND ROW(NEW.candidate_version,NEW.candidate_endpoint_id,NEW.candidate_proof_id,
                    NEW.candidate_digest,NEW.claimed_at)
                IS DISTINCT FROM
                ROW(OLD.candidate_version,OLD.candidate_endpoint_id,OLD.candidate_proof_id,
                    OLD.candidate_digest,OLD.claimed_at) THEN
            RAISE EXCEPTION 'Channel link candidate is fixed' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.state <> 'ISSUED' THEN
        RAISE EXCEPTION 'Channel link must be issued first' USING ERRCODE='23514';
    END IF;
    -- BEFORE ROW: returning NULL would SKIP the insert silently, so the accepted row
    -- is returned explicitly.
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_challenges_guard BEFORE INSERT OR UPDATE
    ON foundation.channel_link_challenges FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_challenges_guard();

-- §2.1: the pinned provider/connection/catalog/option are the SAVED choice, not a
-- caller's claim. The row cannot name a choice the request does not have, and the
-- connection must really belong to the pinned provider.
CREATE FUNCTION foundation.channel_link_challenges_choice_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_choices c
        WHERE c.request_id = NEW.request_id AND c.provider = NEW.provider
          AND c.catalog_version_id = NEW.catalog_version_id
          AND c.option_version_id = NEW.option_version_id) THEN
        RAISE EXCEPTION 'Channel link must pin the saved provider choice' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.channel_connections conn
        WHERE conn.id = NEW.connection_id AND conn.provider = NEW.provider
          AND conn.state = 'ACTIVE') THEN
        RAISE EXCEPTION 'Channel link connection does not serve its provider' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_challenges_choice_guard BEFORE INSERT
    ON foundation.channel_link_challenges FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_challenges_choice_guard();
CREATE TRIGGER channel_link_challenges_history BEFORE DELETE OR TRUNCATE
    ON foundation.channel_link_challenges FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 2. The one completion of a link (§2.5).
-- ---------------------------------------------------------------------------
-- One completion per request and per event. The receipt FK is composite, so the
-- completion is tied to the very event that recorded it, and the origin the guard
-- checks later names this binding.
CREATE TABLE foundation.channel_link_completions (
    request_id uuid PRIMARY KEY REFERENCES foundation.requests(id),
    challenge_id uuid NOT NULL UNIQUE REFERENCES foundation.channel_link_challenges(id),
    event_id uuid NOT NULL UNIQUE,
    endpoint_id uuid NOT NULL,
    binding_id uuid NOT NULL,
    proof_id uuid NOT NULL,
    consent_id uuid NOT NULL REFERENCES foundation.consent_records(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (event_id, request_id)
        REFERENCES foundation.request_command_receipts(event_id, request_id)
        DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY (binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (proof_id, endpoint_id) REFERENCES foundation.channel_proofs(id, endpoint_id)
);
CREATE TRIGGER channel_link_completions_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.channel_link_completions FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- The reverse guard of the origin: a `request_channel_origins` row is the visibility
-- basis of a request, so a row that belongs to THIS slice must name a chain that was
-- actually reviewed. Two chains qualify — the P05 baseline `CreateRepair` by `C` and
-- the А1 completion — and a request that never had a link at all keeps the pre-03
-- baseline untouched (that is the accepted P07-01 shape, not a new claim).
CREATE FUNCTION foundation.request_channel_origins_chain_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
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
    -- §5: exactly TWO chains produce a new origin row in this slice — the P05 baseline
    -- `CreateRepair` by `C` and the А1 completion. 035 adds the third (the А3 binding,
    -- which names `created_event_id`). There is deliberately NO "the request never had
    -- a challenge" escape: this is an AFTER INSERT trigger, so it cannot be protecting
    -- rows that predate the migration, and such a branch would admit a new origin that
    -- names no reviewed chain at all.
    RAISE EXCEPTION 'Channel origin has no reviewed chain' USING ERRCODE='23514';
END $$;
CREATE CONSTRAINT TRIGGER request_channel_origins_chain_guard AFTER INSERT
    ON foundation.request_channel_origins DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION foundation.request_channel_origins_chain_guard();

-- The completion is the row that PROVES the transition, so it is guarded from the
-- other side too: it must be the `CompleteChannelLink` event of THIS request, and
-- it must name the very candidate the link fixed.
CREATE FUNCTION foundation.channel_link_completions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.request_events e
        WHERE e.id = NEW.event_id AND e.request_id = NEW.request_id
          AND e.command = 'CompleteChannelLink' AND e.actor_type = 'F') THEN
        RAISE EXCEPTION 'Completion requires its own transition event' USING ERRCODE='23514';
    END IF;
    IF NOT EXISTS (SELECT FROM foundation.channel_link_challenges c
        WHERE c.id = NEW.challenge_id AND c.request_id = NEW.request_id
          AND c.state = 'CONFIRMED' AND c.consumed_event_id = NEW.event_id
          AND c.candidate_endpoint_id = NEW.endpoint_id
          AND c.candidate_proof_id = NEW.proof_id) THEN
        RAISE EXCEPTION 'Completion must name the confirmed candidate of its link' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER channel_link_completions_guard AFTER INSERT
    ON foundation.channel_link_completions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_completions_guard();

-- ---------------------------------------------------------------------------
-- 3. The temporary candidate snapshot (§2.2).
-- ---------------------------------------------------------------------------
-- The server keeps the accepted admission verdict (D61) and the consent reference it
-- will need at CONFIRM, encrypted under its own AAD. It is scoped to one challenge and
-- cannot outlive it; the row is DELETED on confirm, revoke and expiry, which is why
-- this table (and only this one) carries a DELETE grant.
CREATE TABLE foundation.channel_link_candidate_payloads (
    challenge_id uuid PRIMARY KEY REFERENCES foundation.channel_link_challenges(id),
    key_id varchar(64) NOT NULL
        CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    format_version integer NOT NULL CHECK (format_version > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > created_at)
);

CREATE FUNCTION foundation.channel_link_candidate_payloads_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.channel_link_challenges c
        WHERE c.id = NEW.challenge_id AND c.state = 'CANDIDATE'
          AND NEW.expires_at <= c.expires_at AND NEW.created_at >= c.issued_at) THEN
        RAISE EXCEPTION 'Candidate snapshot does not belong to an open candidate' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_candidate_payloads_guard BEFORE INSERT
    ON foundation.channel_link_candidate_payloads FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_candidate_payloads_guard();
-- The snapshot is TEMPORARY, not history: it may be inserted and deleted, never
-- rewritten in place, and a TRUNCATE would erase live candidates in bulk.
CREATE TRIGGER channel_link_candidate_payloads_no_update BEFORE UPDATE ON
    foundation.channel_link_candidate_payloads FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER channel_link_candidate_payloads_no_truncate BEFORE TRUNCATE ON
    foundation.channel_link_candidate_payloads FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- The pair is checked in BOTH directions at COMMIT, by re-reading the FINAL state of
-- the pair rather than the queued NEW row: a candidate has exactly one snapshot, and
-- a terminal row has none. A confirmed link additionally names its completion.
CREATE FUNCTION foundation.channel_link_candidate_pair_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE subject_id uuid; subject_state varchar(16); subject_event uuid; snapshots integer;
BEGIN
    -- A DELETE carries no NEW row. Reading `NEW.challenge_id` there would be NULL, the
    -- subject would look absent, and the whole check would silently pass — exactly the
    -- fail-open this guard exists to prevent. The OLD row names the same subject.
    IF TG_TABLE_NAME = 'channel_link_challenges' THEN
        subject_id := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN
        subject_id := OLD.challenge_id;
    ELSE
        subject_id := NEW.challenge_id;
    END IF;
    SELECT c.state, c.consumed_event_id INTO subject_state, subject_event
      FROM foundation.channel_link_challenges c WHERE c.id = subject_id;
    IF subject_state IS NULL THEN RETURN NULL; END IF;
    SELECT count(*)::integer INTO snapshots
      FROM foundation.channel_link_candidate_payloads p WHERE p.challenge_id = subject_id;
    IF subject_state = 'CANDIDATE' AND snapshots <> 1 THEN
        RAISE EXCEPTION 'A candidate link requires exactly one snapshot' USING ERRCODE='23514';
    END IF;
    IF subject_state <> 'CANDIDATE' AND snapshots <> 0 THEN
        RAISE EXCEPTION 'A terminal link cannot keep its snapshot' USING ERRCODE='23514';
    END IF;
    IF subject_state = 'CONFIRMED' AND NOT EXISTS (
        SELECT FROM foundation.channel_link_completions cmp
        WHERE cmp.challenge_id = subject_id AND cmp.event_id = subject_event) THEN
        RAISE EXCEPTION 'A confirmed link requires its completion' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER channel_link_challenges_pair_guard AFTER INSERT OR UPDATE
    ON foundation.channel_link_challenges DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_candidate_pair_guard();
CREATE CONSTRAINT TRIGGER channel_link_candidate_payloads_pair_guard AFTER INSERT OR DELETE
    ON foundation.channel_link_candidate_payloads DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_candidate_pair_guard();

-- The ONE deletion of this slice, and it is deliberately NOT a `DELETE` grant.
--
-- The runtime must never hold a table-level privilege on a P07 table (that is the
-- invariant the physical profile pins), yet the snapshot has to be cleared on
-- confirm, revoke and expiry. The narrow SECURITY DEFINER procedure below is the
-- single surface: it takes one challenge id, touches one row of one table, runs
-- with a fixed `search_path`, and is the only function of this slice granted to
-- the runtime. Everything else stays append-only.
CREATE FUNCTION foundation.channel_link_clear_candidate(p_challenge uuid) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    -- Only a row whose link is ALREADY terminal may lose its snapshot. That is the
    -- order every caller uses (transition first, clear second), so a live CANDIDATE
    -- cannot be emptied out from under a concurrent confirmation.
    WITH removed AS (
        DELETE FROM foundation.channel_link_candidate_payloads p
        USING foundation.channel_link_challenges c
        WHERE p.challenge_id = p_challenge AND c.id = p_challenge
          AND c.state IN ('CONFIRMED','EXPIRED','REVOKED')
        RETURNING 1
    ) SELECT count(*)::integer FROM removed;
$$;

-- §5: the bounded worker step that closes open links whose window has passed.
--
-- It writes EXPIRED through the same transition the inline check reads, drops the
-- temporary mask and the snapshot in the SAME statement pair, and journals the
-- expiry. `FOR UPDATE SKIP LOCKED` keeps two workers from contending, and the batch
-- size bounds one call.
CREATE FUNCTION foundation.channel_link_expire(p_limit integer DEFAULT 100) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE expired record; affected integer := 0;
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'Expiry batch must be between 1 and 1000' USING ERRCODE='22023';
    END IF;
    FOR expired IN
        SELECT c.id, c.request_id FROM foundation.channel_link_challenges c
        WHERE c.state IN ('ISSUED','CANDIDATE') AND c.expires_at <= clock_timestamp()
        ORDER BY c.expires_at
        LIMIT p_limit FOR UPDATE SKIP LOCKED
    LOOP
        -- The window is re-read at the instant of the write, so a row that a caller
        -- revived between the select and this statement is not expired by the worker.
        UPDATE foundation.channel_link_challenges
            SET state = 'EXPIRED', candidate_mask = NULL
            WHERE id = expired.id AND state IN ('ISSUED','CANDIDATE')
              AND expires_at <= clock_timestamp();
        IF NOT FOUND THEN CONTINUE; END IF;
        -- The single narrow deletion surface, used AFTER the terminal transition:
        -- the worker never deletes the snapshot with a direct statement.
        PERFORM foundation.channel_link_clear_candidate(expired.id);
        -- The journal row of a SYSTEM expiry has a fresh key per row, so its
        -- fingerprint is PROVENANCE (what was expired), not a replay guard: there is
        -- no caller key it could be replayed under.
        INSERT INTO foundation.channel_link_operations
            (id,link_id,request_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,
             outcome,reason)
        VALUES (gen_random_uuid(), expired.id, expired.request_id, 'EXPIRE', 'SYSTEM:worker',
            'expiry', gen_random_uuid(), 'system-expiry',
            sha256(convert_to('p07/link/expire/v1:'||expired.id::text, 'UTF8')), 'EXPIRED', 'WINDOW_PASSED');
        affected := affected + 1;
    END LOOP;
    RETURN affected;
END $$;

-- ---------------------------------------------------------------------------
-- 4. The append-only journal of link operations (§5, 034).
-- ---------------------------------------------------------------------------
-- The journal names the trusted actor, the operation, the idempotency key and a keyed
-- fingerprint, and nothing secret: no token, no platform subject, no number.
CREATE TABLE foundation.channel_link_operations (
    id uuid PRIMARY KEY,
    -- The journal names the LINK and its request as ONE immutable PAIR. It must not
    -- reference `foundation.requests`: a journal insert would then take a KEY SHARE on
    -- a row that Issue/Confirm hold FOR UPDATE, and the worker (which holds the link)
    -- would deadlock against them. The composite FK also forbids a copied
    -- `request_id` that does not belong to the link.
    link_id uuid NOT NULL,
    request_id uuid NOT NULL,
    operation varchar(24) NOT NULL
        CHECK (operation IN ('ISSUE','CLAIM','CONFIRM','REVOKE','EXPIRE')),
    actor_scope varchar(160) NOT NULL,
    actor_id varchar(160) NOT NULL,
    idempotency_key uuid NOT NULL,
    key_id varchar(64) NOT NULL
        CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    outcome varchar(32) NOT NULL,
    endpoint_id uuid,
    reason varchar(32),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (actor_scope, operation, idempotency_key),
    FOREIGN KEY (link_id, request_id)
        REFERENCES foundation.channel_link_challenges(id, request_id)
);
CREATE INDEX channel_link_operations_link_idx
    ON foundation.channel_link_operations(link_id, occurred_at DESC);
CREATE TRIGGER channel_link_operations_history BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.channel_link_operations FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 5. The deferred effect guard: `CompleteChannelLink` becomes an executable command.
-- ---------------------------------------------------------------------------
-- The live body is 032's. Only two things change: the closed F actor/command CHECK
-- gains the new command, and a new ELSIF branch is inserted BEFORE the closing
-- phone-permission fallback.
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
                AND NEW.command IN ('CreateCallback','CreateRepair','ChooseCallback','WithdrawPhonePermission','CancelRequest','CompleteChannelLink'))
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
    ELSIF NEW.command='CompleteChannelLink' THEN
        -- W → MANAGER_REVIEW, proven by the PREVIOUS receipt of the same request. The
        -- common header already compares the event with the CURRENT row, so a receipt with
        -- `resulting_version = NEW.resulting_version - 1` and a WAITING status is what makes
        -- "one transition" and "no reopen from a terminal status" true at the same time.
        -- The branch stands BEFORE the closing phone fallback and rejects stray phone
        -- effects itself, so the "no unrelated phone permission" rule keeps holding.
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
                  -- Ownership: an open period of THIS identity on the proven number, or the
                  -- narrow ISOLATED exception of 032 (no open period at all, but an ISOLATED
                  -- decision for exactly this binding, endpoint, identity and digest).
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
    ELSIF EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id) THEN
        RAISE EXCEPTION 'Phone permission on a no-call or unrelated command' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION foundation.request_effect_guard() FROM PUBLIC, fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 6. Runtime ACL: column grants only, exactly as every other P07 table.
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.channel_link_challenges, foundation.channel_link_completions,
    foundation.channel_link_candidate_payloads, foundation.channel_link_operations
    FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id, request_id, session_id, provider, connection_id, catalog_version_id,
        option_version_id, token_hash, token_key_id, issued_at, expires_at, state,
        candidate_version, candidate_endpoint_id, candidate_proof_id, candidate_digest,
        candidate_mask, claimed_at, claim_attempts, consumed_event_id, consumed_at),
      INSERT(id, request_id, session_id, provider, connection_id, catalog_version_id,
        option_version_id, token_hash, token_key_id, issued_at, expires_at, state),
      -- The transitions and nothing else: a link cannot be re-pointed at another
      -- request, session, provider or connection by an UPDATE grant.
      UPDATE(state, candidate_version, candidate_endpoint_id, candidate_proof_id,
        candidate_digest, candidate_mask, claimed_at, claim_attempts, consumed_event_id, consumed_at)
    ON foundation.channel_link_challenges TO fixlevelup_runtime;

GRANT SELECT(request_id, challenge_id, event_id, endpoint_id, binding_id, proof_id,
        consent_id, created_at),
      INSERT(request_id, challenge_id, event_id, endpoint_id, binding_id, proof_id, consent_id)
    ON foundation.channel_link_completions TO fixlevelup_runtime;

GRANT SELECT(challenge_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
        format_version, created_at, expires_at),
      INSERT(challenge_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
        format_version, created_at, expires_at)
    ON foundation.channel_link_candidate_payloads TO fixlevelup_runtime;

GRANT SELECT(id, link_id, request_id, operation, actor_scope, actor_id, idempotency_key,
        key_id, fingerprint, outcome, endpoint_id, reason, occurred_at),
      INSERT(id, link_id, request_id, operation, actor_scope, actor_id, idempotency_key,
        key_id, fingerprint, outcome, endpoint_id, reason)
    ON foundation.channel_link_operations TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_link_challenges_guard(),
    foundation.channel_link_challenges_choice_guard(),
    foundation.channel_link_candidate_payloads_guard(),
    foundation.channel_link_completions_guard(),
    foundation.channel_link_candidate_pair_guard(),
    foundation.request_channel_origins_chain_guard() FROM PUBLIC, fixlevelup_runtime;
-- The only callable procedures of the slice, and the only runtime EXECUTEs.
REVOKE ALL ON FUNCTION foundation.channel_link_clear_candidate(uuid) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_link_clear_candidate(uuid) TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_link_expire(integer) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_link_expire(integer) TO fixlevelup_runtime;

-- The runtime never gains a table-level privilege on the new tables; the temporary
-- snapshot is deleted only through `channel_link_clear_candidate` and `channel_link_expire`.
DO $$
DECLARE leaked text;
BEGIN
    SELECT string_agg(c.relname, ', ') INTO leaked
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname IN ('channel_link_challenges','channel_link_completions',
                         'channel_link_candidate_payloads','channel_link_operations')
       AND (has_table_privilege('fixlevelup_runtime', c.oid, 'SELECT,INSERT,UPDATE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'));
    IF leaked IS NOT NULL THEN
        RAISE EXCEPTION 'P07-03 tables carry a table-level runtime privilege: %', leaked USING ERRCODE='42501';
    END IF;
    IF has_table_privilege('fixlevelup_runtime',
        'foundation.channel_link_challenges', 'DELETE')
        OR has_table_privilege('fixlevelup_runtime',
            'foundation.channel_link_completions', 'DELETE')
        OR has_table_privilege('fixlevelup_runtime',
            'foundation.channel_link_operations', 'DELETE')
        -- The temporary snapshot is deleted ONLY through the two procedures above:
        -- the role itself must never hold a table-level DELETE on it.
        OR has_table_privilege('fixlevelup_runtime',
            'foundation.channel_link_candidate_payloads', 'DELETE') THEN
        RAISE EXCEPTION 'P07-03 history tables must not be deletable by the runtime' USING ERRCODE='42501';
    END IF;
END $$;

COMMIT;
