BEGIN;

-- P07-02b · 033 · One-time previous-account confirmation (Б3.1), number replacement (Г3),
-- the versioned MAX cross-channel consent, and the one-time use of the proofs of these
-- operations (docs/P07-02-CONTRACT.md §4, §5, §6).
--
-- Four facts are introduced, and none of them is derivable from another:
--   * `channel_link_confirmations` — the ONE-TIME handoff request that ties a new account
--     to a previous one. It is a request, not a permission: the permission is still the
--     resulting `endpoint_bindings` row;
--   * `channel_link_proof_presentations` — the two proofs each side presents for that
--     request. A presentation is not a use: only `number_action_proof_uses` spends a proof;
--   * `identity_number_changes` — the audit of Г3, plus the durable basis P07-05 reads to
--     recompute the notification route;
--   * `channel_binding_consent_changes` — the immutable link between an old and a new
--     binding version when the MAX consent changes the access mode.
--
-- The window of Б3.1 is SIX CALENDAR MONTHS from the new endpoint's first appearance, and
-- it is enforced by the guard, not only by the service: an `expires_at` beyond the window
-- is refused at insert time, so a bug in the caller cannot widen it. The arithmetic is the
-- SHARED function of 032 — the same one Б3 uses — because two implementations of "clamp to
-- the last day of the target month" would drift.

SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1. The one-time confirmation request (§4.2).
-- ---------------------------------------------------------------------------
-- Every element the decision was made about is fixed at issue time and never rewritten:
-- both endpoints, both binding ids AND their versions, the number period, the digest and
-- the handoff digest. The guard refuses any UPDATE that touches them, so a confirmation
-- cannot be re-pointed at another pair.
CREATE TABLE foundation.channel_link_confirmations (
    id uuid PRIMARY KEY,
    handoff_digest bytea NOT NULL UNIQUE CHECK (octet_length(handoff_digest)=32),
    new_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    old_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    new_binding_id uuid NOT NULL,
    new_binding_version integer NOT NULL CHECK (new_binding_version > 0),
    old_binding_id uuid NOT NULL,
    old_binding_version integer NOT NULL CHECK (old_binding_version > 0),
    number_period_id uuid NOT NULL REFERENCES foundation.phone_identity_numbers(id),
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','REVOKED')),
    consumed_at timestamptz,
    new_proof_id uuid REFERENCES foundation.channel_proofs(id),
    old_proof_id uuid REFERENCES foundation.channel_proofs(id),
    result_binding_id uuid UNIQUE,
    CHECK (new_endpoint_id <> old_endpoint_id),
    CHECK (expires_at > issued_at),
    -- Two shapes and nothing between them: a request that was never spent carries NO
    -- proofs and no result, and a spent one carries both proofs and the binding it made.
    -- `CONSUMED` also requires the consumption to fall INSIDE the window, so a late spend
    -- cannot be recorded as legitimate even if the service forgot to check.
    CHECK ((state = 'CONSUMED'
            AND consumed_at IS NOT NULL AND consumed_at >= issued_at AND consumed_at < expires_at
            AND new_proof_id IS NOT NULL AND old_proof_id IS NOT NULL
            AND new_proof_id <> old_proof_id AND result_binding_id IS NOT NULL
            AND result_binding_id <> new_binding_id)
        OR (state <> 'CONSUMED' AND consumed_at IS NULL
            AND new_proof_id IS NULL AND old_proof_id IS NULL AND result_binding_id IS NULL)),
    -- Composite keys, not plain ids: a confirmation that names binding A of endpoint X and
    -- endpoint Y would otherwise pass every check while describing a pair that cannot exist.
    FOREIGN KEY (old_binding_id, old_endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (new_binding_id, new_endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (result_binding_id, new_endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id)
);
-- The 032 decision row points at the confirmation's RESULT binding, so the audit of a
-- Б3.1 continuation is a real foreign key rather than a comment.
ALTER TABLE foundation.identity_continuations
    ADD CONSTRAINT identity_continuations_confirmation_fkey
    FOREIGN KEY (continuation_binding_id) REFERENCES foundation.channel_link_confirmations(result_binding_id);

-- One ISSUED request per new endpoint (§4.2): a second open request would let the same
-- account hold two competing confirmations of the same pair.
CREATE UNIQUE INDEX channel_link_confirmations_open_new_key
    ON foundation.channel_link_confirmations(new_endpoint_id) WHERE state='ISSUED';

CREATE FUNCTION foundation.channel_link_confirmations_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE window_end timestamptz;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id,NEW.handoff_digest,NEW.new_endpoint_id,NEW.old_endpoint_id,NEW.new_binding_id,
               NEW.new_binding_version,NEW.old_binding_id,NEW.old_binding_version,
               NEW.number_period_id,NEW.number_digest,NEW.issued_at,NEW.expires_at)
           IS DISTINCT FROM
           ROW(OLD.id,OLD.handoff_digest,OLD.new_endpoint_id,OLD.old_endpoint_id,OLD.new_binding_id,
               OLD.new_binding_version,OLD.old_binding_id,OLD.old_binding_version,
               OLD.number_period_id,OLD.number_digest,OLD.issued_at,OLD.expires_at) THEN
            RAISE EXCEPTION 'Link confirmation identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state <> 'ISSUED' OR NEW.state = 'ISSUED' THEN
            RAISE EXCEPTION 'Link confirmation accepts one terminal transition' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.state <> 'ISSUED' THEN
        RAISE EXCEPTION 'Link confirmation must be issued first' USING ERRCODE='23514';
    END IF;
    -- The window is counted from the SERVER's record of the new account's first
    -- appearance, and it ends exactly six calendar months later. Use the same
    -- issue instant the application used to calculate expiry.
    SELECT foundation.p07_add_calendar_months(e.first_seen_at, 6) INTO window_end
        FROM foundation.channel_endpoints e WHERE e.id = NEW.new_endpoint_id;
    IF window_end IS NULL OR NEW.expires_at > window_end OR NEW.issued_at >= window_end
        OR NEW.issued_at > clock_timestamp() THEN
        RAISE EXCEPTION 'Link confirmation is outside the B3.1 window' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_confirmations_guard BEFORE INSERT OR UPDATE
    ON foundation.channel_link_confirmations FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_confirmations_guard();
CREATE TRIGGER channel_link_confirmations_history BEFORE DELETE OR TRUNCATE
    ON foundation.channel_link_confirmations FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 2. Г3 — number replacement in the same endpoint (§5.2).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.identity_number_changes (
    id uuid PRIMARY KEY,
    identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    old_number_id uuid UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    old_isolation_decision_id uuid UNIQUE REFERENCES foundation.identity_continuations(id),
    new_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    old_binding_id uuid NOT NULL UNIQUE,
    new_binding_id uuid NOT NULL UNIQUE,
    proof_id uuid NOT NULL REFERENCES foundation.channel_proofs(id),
    changed_at timestamptz NOT NULL,
    -- Exactly one of the two OLD anchors: an owned period, or the isolation decision of a
    -- history that had no period. Both at once, or neither, would make the basis ambiguous.
    CHECK ((old_number_id IS NULL) <> (old_isolation_decision_id IS NULL)),
    CHECK (old_number_id IS NULL OR old_number_id <> new_number_id),
    CHECK (old_binding_id <> new_binding_id),
    FOREIGN KEY (old_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (new_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id)
);

-- ---------------------------------------------------------------------------
-- 3. The two proofs a confirmation is spent with (§4.3).
-- ---------------------------------------------------------------------------
-- A presentation must belong to the confirmation, to one of its two sides, and to a proof
-- the SERVER accepted for that same number, issued after the request and received before
-- it expires. The guard checks all of it at insert time, so a presentation that merely
-- looks plausible cannot be attached to somebody else's request.
ALTER TABLE foundation.channel_proofs ADD CONSTRAINT channel_proofs_id_endpoint_key UNIQUE (id, endpoint_id);

CREATE TABLE foundation.channel_link_proof_presentations (
    confirmation_id uuid NOT NULL REFERENCES foundation.channel_link_confirmations(id),
    endpoint_id uuid NOT NULL,
    proof_id uuid NOT NULL UNIQUE,
    presented_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (confirmation_id, endpoint_id, proof_id),
    FOREIGN KEY (proof_id, endpoint_id) REFERENCES foundation.channel_proofs(id, endpoint_id)
);

CREATE FUNCTION foundation.channel_link_proof_presentations_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT
        FROM foundation.channel_link_confirmations c
        JOIN foundation.channel_proofs proof ON proof.id=NEW.proof_id
        WHERE c.id=NEW.confirmation_id AND c.state='ISSUED'
          AND NEW.endpoint_id IN (c.old_endpoint_id,c.new_endpoint_id)
          AND proof.endpoint_id=NEW.endpoint_id AND proof.state='FRESH'
          AND proof.number_digest=c.number_digest
          AND proof.issued_at >= c.issued_at AND proof.received_at < c.expires_at
    ) THEN
        RAISE EXCEPTION 'Proof does not belong to an issued confirmation' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_proof_presentations_guard BEFORE INSERT
    ON foundation.channel_link_proof_presentations FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_proof_presentations_guard();

-- The consumed confirmation must name proofs that were really PRESENTED for it, one from
-- each side. A plain FK on the proof id would accept a proof of the right number that was
-- never presented for this request.
ALTER TABLE foundation.channel_link_confirmations
    ADD CONSTRAINT channel_link_new_proof_presented_fkey
        FOREIGN KEY (id, new_endpoint_id, new_proof_id)
        REFERENCES foundation.channel_link_proof_presentations(confirmation_id, endpoint_id, proof_id),
    ADD CONSTRAINT channel_link_old_proof_presented_fkey
        FOREIGN KEY (id, old_endpoint_id, old_proof_id)
        REFERENCES foundation.channel_link_proof_presentations(confirmation_id, endpoint_id, proof_id);

-- ---------------------------------------------------------------------------
-- 4. The versioned cross-channel consent of MAX (§4.5).
-- ---------------------------------------------------------------------------
-- Changing the access mode of a binding creates a NEW version of the same endpoint/identity
-- link. This table is the immutable record that ties the old version to the new one and to
-- the consent that justified it, so a reader can walk the chain of lawful successors and a
-- revocation ends it.
CREATE TABLE foundation.channel_binding_consent_changes (
    id uuid PRIMARY KEY,
    identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    endpoint_id uuid NOT NULL,
    old_binding_id uuid NOT NULL UNIQUE,
    new_binding_id uuid NOT NULL UNIQUE,
    consent_id uuid NOT NULL UNIQUE REFERENCES foundation.consent_records(id),
    CHECK (old_binding_id <> new_binding_id),
    FOREIGN KEY (old_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id),
    FOREIGN KEY (new_binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id)
);

-- ---------------------------------------------------------------------------
-- 5. One proof, one use (§4.3, §5.2).
-- ---------------------------------------------------------------------------
-- A proof may be spent by a confirmation OR by a number change, never by both and never
-- twice. The primary key on `proof_id` is the arbiter: a concurrent loser gets a unique
-- violation instead of a second use, which is exactly the "one-time" the contract names.
CREATE TABLE foundation.number_action_proof_uses (
    proof_id uuid PRIMARY KEY REFERENCES foundation.channel_proofs(id),
    confirmation_id uuid REFERENCES foundation.channel_link_confirmations(id),
    number_change_id uuid REFERENCES foundation.identity_number_changes(id),
    CHECK ((confirmation_id IS NULL) <> (number_change_id IS NULL))
);

-- ---------------------------------------------------------------------------
-- 6. Runtime ACL: column grants only, exactly as every other P07 table.
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.channel_link_confirmations, foundation.identity_number_changes,
    foundation.channel_link_proof_presentations, foundation.channel_binding_consent_changes,
    foundation.number_action_proof_uses FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id, handoff_digest, new_endpoint_id, old_endpoint_id, new_binding_id,
        new_binding_version, old_binding_id, old_binding_version, number_period_id, number_digest,
        issued_at, expires_at, state, consumed_at, new_proof_id, old_proof_id, result_binding_id),
      INSERT(id, handoff_digest, new_endpoint_id, old_endpoint_id, new_binding_id,
        new_binding_version, old_binding_id, old_binding_version, number_period_id, number_digest,
        issued_at, expires_at, state),
      -- The ONE terminal transition, and only the columns it writes: a confirmation cannot
      -- be re-pointed at another pair by an UPDATE grant that names no identity columns.
      UPDATE(state, consumed_at, new_proof_id, old_proof_id, result_binding_id)
    ON foundation.channel_link_confirmations TO fixlevelup_runtime;

GRANT SELECT(id, identity_id, endpoint_id, old_number_id, old_isolation_decision_id,
        new_number_id, old_binding_id, new_binding_id, proof_id, changed_at),
      INSERT(id, identity_id, endpoint_id, old_number_id, old_isolation_decision_id,
        new_number_id, old_binding_id, new_binding_id, proof_id, changed_at)
    ON foundation.identity_number_changes TO fixlevelup_runtime;

GRANT SELECT(confirmation_id, endpoint_id, proof_id, presented_at),
      INSERT(confirmation_id, endpoint_id, proof_id)
    ON foundation.channel_link_proof_presentations TO fixlevelup_runtime;

GRANT SELECT(id, identity_id, endpoint_id, old_binding_id, new_binding_id, consent_id),
      INSERT(id, identity_id, endpoint_id, old_binding_id, new_binding_id, consent_id)
    ON foundation.channel_binding_consent_changes TO fixlevelup_runtime;

GRANT SELECT(proof_id, confirmation_id, number_change_id),
      INSERT(proof_id, confirmation_id, number_change_id)
    ON foundation.number_action_proof_uses TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_link_confirmations_guard(),
    foundation.channel_link_proof_presentations_guard() FROM PUBLIC, fixlevelup_runtime;

-- Append-only: these are history. A statement-level trigger covers DELETE and TRUNCATE,
-- which no column grant would.
CREATE TRIGGER identity_number_changes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.identity_number_changes FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER channel_link_proof_presentations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.channel_link_proof_presentations FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER channel_binding_consent_changes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.channel_binding_consent_changes FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();
CREATE TRIGGER number_action_proof_uses_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.number_action_proof_uses FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();

COMMIT;
