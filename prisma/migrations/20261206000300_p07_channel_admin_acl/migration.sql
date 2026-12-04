-- 042 · 20261206000300_p07_channel_admin_acl
-- P07-06a (docs/P07-06-CONTRACT.md §5.0 guards, §5.3): append-only and guard triggers
-- of the 040–041 tables (including the seal of published catalogs), the D67 ownership
-- FKs, the human `channels.*` catalogue codes for SYSTEM ADMIN with the admin-only
-- guard, the strictly per-column runtime ACL of all 16 tables and the column grants
-- on channel_connections.
BEGIN;
-- The transaction header comes FIRST, before any ALTER TABLE/DDL/DML: PostgreSQL rejects
-- SET TRANSACTION ISOLATION LEVEL after the first statement (25001), and the RBAC writer
-- fence (rbac_grant_write) requires READ COMMITTED.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------------------
-- 1. D67: composite ownership FKs.
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.channel_check_runs
    ADD CONSTRAINT channel_check_runs_belong_key UNIQUE (id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref);
ALTER TABLE foundation.channel_readiness_checks
    ADD CONSTRAINT channel_readiness_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref)
    REFERENCES foundation.channel_check_runs(id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.channel_live_acceptances
    ADD CONSTRAINT channel_live_acceptances_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, configuration_revision,
        credential_key_version, protocol_ref, capability_evidence_id)
    REFERENCES foundation.channel_live_acceptance_runs(id, connection_id, environment,
        configuration_revision, credential_key_version, protocol_ref, capability_evidence_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE foundation.channel_live_acceptances
    ADD CONSTRAINT channel_live_acceptances_revokes_fkey
    FOREIGN KEY (revokes_id, run_id)
    REFERENCES foundation.channel_live_acceptances(id, run_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Append-only. Row triggers do not see TRUNCATE (D66), hence statement triggers too.
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.channel_evidence_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (%)', TG_OP USING ERRCODE='23514';
END $$;
CREATE FUNCTION foundation.channel_evidence_no_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (TRUNCATE)' USING ERRCODE='23514';
END $$;

CREATE TRIGGER customer_channel_options_immutable BEFORE UPDATE OR DELETE
    ON foundation.customer_channel_options FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER customer_channel_options_no_truncate BEFORE TRUNCATE
    ON foundation.customer_channel_options FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_readiness_checks_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_readiness_checks FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_readiness_checks_no_truncate BEFORE TRUNCATE
    ON foundation.channel_readiness_checks FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_live_acceptances_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_live_acceptances FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_live_acceptances_no_truncate BEFORE TRUNCATE
    ON foundation.channel_live_acceptances FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_capability_evidence_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_capability_evidence FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_capability_evidence_no_truncate BEFORE TRUNCATE
    ON foundation.channel_capability_evidence FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_connection_revisions_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_connection_revisions FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_connection_revisions_no_truncate BEFORE TRUNCATE
    ON foundation.channel_connection_revisions FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_offer_catalog_versions_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_offer_catalog_versions FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_offer_catalog_versions_no_truncate BEFORE TRUNCATE
    ON foundation.channel_offer_catalog_versions FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_offer_catalog_entries_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_offer_catalog_entries FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_offer_catalog_entries_no_truncate BEFORE TRUNCATE
    ON foundation.channel_offer_catalog_entries FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_policy_versions_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_policy_versions FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_policy_versions_no_truncate BEFORE TRUNCATE
    ON foundation.channel_policy_versions FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_admin_command_results_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_admin_command_results FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_admin_command_results_no_truncate BEFORE TRUNCATE
    ON foundation.channel_admin_command_results FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_proof_admission_records_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_proof_admission_records FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_proof_admission_records_no_truncate BEFORE TRUNCATE
    ON foundation.channel_proof_admission_records FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();

-- Mutable state tables: DELETE and TRUNCATE are refused by the same functions; the
-- permitted UPDATE shapes are checked by the guards below.
CREATE TRIGGER channel_check_runs_no_delete BEFORE DELETE
    ON foundation.channel_check_runs FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_check_runs_no_truncate BEFORE TRUNCATE
    ON foundation.channel_check_runs FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_live_acceptance_runs_no_delete BEFORE DELETE
    ON foundation.channel_live_acceptance_runs FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_live_acceptance_runs_no_truncate BEFORE TRUNCATE
    ON foundation.channel_live_acceptance_runs FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_connection_controls_no_delete BEFORE DELETE
    ON foundation.channel_connection_controls FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_connection_controls_no_truncate BEFORE TRUNCATE
    ON foundation.channel_connection_controls FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER customer_channel_option_versions_no_delete BEFORE DELETE
    ON foundation.customer_channel_option_versions FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER customer_channel_option_versions_no_truncate BEFORE TRUNCATE
    ON foundation.customer_channel_option_versions FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_offer_catalog_current_no_delete BEFORE DELETE
    ON foundation.channel_offer_catalog_current FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_offer_catalog_current_no_truncate BEFORE TRUNCATE
    ON foundation.channel_offer_catalog_current FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_policy_current_no_delete BEFORE DELETE
    ON foundation.channel_policy_current FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_policy_current_no_truncate BEFORE TRUNCATE
    ON foundation.channel_policy_current FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();

-- ---------------------------------------------------------------------------
-- 3. Guards of the 040 state tables.
-- ---------------------------------------------------------------------------
-- Option versions: INSERT only as DRAFT; FINALIZED rows are frozen; only DRAFT → FINALIZED;
-- the connection provider equals the option provider; row_version grows by exactly 1.
CREATE FUNCTION foundation.customer_channel_option_versions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    conn_provider varchar(8);
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.lifecycle IS DISTINCT FROM 'DRAFT' THEN
            RAISE EXCEPTION 'Channel option version is created as DRAFT' USING ERRCODE='23514';
        END IF;
    ELSE
        IF OLD.lifecycle = 'FINALIZED' THEN
            RAISE EXCEPTION 'FINALIZED channel option version is immutable' USING ERRCODE='23514';
        END IF;
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.option_id IS DISTINCT FROM OLD.option_id
            OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.revision IS DISTINCT FROM OLD.revision
            OR NEW.purpose_bundle IS DISTINCT FROM OLD.purpose_bundle
            OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'Channel option version identity is stable' USING ERRCODE='23514';
        END IF;
        IF NEW.lifecycle NOT IN ('DRAFT','FINALIZED') THEN
            RAISE EXCEPTION 'Channel option version moves only DRAFT -> FINALIZED' USING ERRCODE='23514';
        END IF;
        IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
            RAISE EXCEPTION 'Channel option version row_version must grow by exactly 1' USING ERRCODE='23514';
        END IF;
    END IF;
    IF NEW.connection_id IS NOT NULL THEN
        SELECT c.provider INTO conn_provider FROM foundation.channel_connections c WHERE c.id = NEW.connection_id;
        IF FOUND AND conn_provider IS DISTINCT FROM NEW.provider THEN
            RAISE EXCEPTION 'Channel option connection belongs to another provider' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER customer_channel_option_versions_guard BEFORE INSERT OR UPDATE
    ON foundation.customer_channel_option_versions FOR EACH ROW
    EXECUTE FUNCTION foundation.customer_channel_option_versions_guard();

-- Controls: current_revision never decreases (and never returns to NULL once set);
-- every change raises row_version by exactly 1.
CREATE FUNCTION foundation.channel_connection_controls_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
        RAISE EXCEPTION 'Channel connection controls identity is stable' USING ERRCODE='23514';
    END IF;
    IF OLD.current_revision IS NOT NULL
        AND (NEW.current_revision IS NULL OR NEW.current_revision < OLD.current_revision) THEN
        RAISE EXCEPTION 'Channel connection current revision never decreases' USING ERRCODE='23514';
    END IF;
    IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'Channel connection controls row_version must grow by exactly 1' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_connection_controls_guard BEFORE UPDATE
    ON foundation.channel_connection_controls FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_connection_controls_guard();

-- Catalog pointer: the new target has a strictly greater revision and is the direct
-- successor (previous_id) of the old target; row_version grows by exactly 1.
CREATE FUNCTION foundation.channel_offer_catalog_current_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    old_revision bigint;
    new_revision bigint;
    new_previous uuid;
BEGIN
    IF NEW.singleton IS DISTINCT FROM OLD.singleton THEN
        RAISE EXCEPTION 'Channel catalog pointer is a singleton' USING ERRCODE='23514';
    END IF;
    IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'Channel catalog pointer row_version must grow by exactly 1' USING ERRCODE='23514';
    END IF;
    SELECT v.revision INTO old_revision FROM foundation.channel_offer_catalog_versions v WHERE v.id = OLD.catalog_id;
    SELECT v.revision, v.previous_id INTO new_revision, new_previous
      FROM foundation.channel_offer_catalog_versions v WHERE v.id = NEW.catalog_id;
    IF NOT FOUND THEN
        RETURN NEW; -- the FK reports the missing target (23503)
    END IF;
    IF new_revision <= old_revision OR new_previous IS DISTINCT FROM OLD.catalog_id THEN
        RAISE EXCEPTION 'Channel catalog pointer moves only to the next catalog version' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_offer_catalog_current_guard BEFORE UPDATE
    ON foundation.channel_offer_catalog_current FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_offer_catalog_current_guard();

-- Policy pointer: the new target has a strictly greater revision; row_version grows by 1.
CREATE FUNCTION foundation.channel_policy_current_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    old_revision bigint;
    new_revision bigint;
BEGIN
    IF NEW.singleton IS DISTINCT FROM OLD.singleton THEN
        RAISE EXCEPTION 'Channel policy pointer is a singleton' USING ERRCODE='23514';
    END IF;
    IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'Channel policy pointer row_version must grow by exactly 1' USING ERRCODE='23514';
    END IF;
    SELECT v.revision INTO old_revision FROM foundation.channel_policy_versions v WHERE v.id = OLD.version_id;
    SELECT v.revision INTO new_revision FROM foundation.channel_policy_versions v WHERE v.id = NEW.version_id;
    IF NOT FOUND THEN
        RETURN NEW; -- the FK reports the missing target (23503)
    END IF;
    IF new_revision <= old_revision THEN
        RAISE EXCEPTION 'Channel policy pointer moves only to a newer policy version' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_policy_current_guard BEFORE UPDATE
    ON foundation.channel_policy_current FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_policy_current_guard();

-- Seal of published catalogs: an entry may be inserted only into a not yet published
-- version (revision > current.revision, no successor) and only for a FINALIZED option.
CREATE FUNCTION foundation.channel_offer_catalog_entries_insert_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM foundation.customer_channel_option_versions ov
        WHERE ov.id = NEW.option_version_id AND ov.lifecycle = 'FINALIZED'
    ) THEN
        RAISE EXCEPTION 'Catalog entry requires FINALIZED option version' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM foundation.channel_offer_catalog_current cur WHERE cur.catalog_id = NEW.catalog_id)
       OR EXISTS (SELECT 1 FROM foundation.channel_offer_catalog_versions nxt WHERE nxt.previous_id = NEW.catalog_id)
       OR NOT EXISTS (
           SELECT 1
           FROM foundation.channel_offer_catalog_versions v
           CROSS JOIN foundation.channel_offer_catalog_current cur
           JOIN foundation.channel_offer_catalog_versions cur_v ON cur_v.id = cur.catalog_id
           WHERE v.id = NEW.catalog_id AND v.revision > cur_v.revision
       ) THEN
        RAISE EXCEPTION 'Published catalog version is sealed against new entries' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_offer_catalog_entries_insert_guard
    BEFORE INSERT ON foundation.channel_offer_catalog_entries
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_offer_catalog_entries_insert_guard();

-- ---------------------------------------------------------------------------
-- 4. Guards of the evidence and the runs.
-- ---------------------------------------------------------------------------
-- Check runs: the run environment is the connection environment; only
-- PENDING → RUNNING|OBSOLETE and RUNNING → DONE|FAILED|OBSOLETE; terminal rows are frozen.
CREATE FUNCTION foundation.channel_check_runs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    conn_environment varchar(16);
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT c.environment INTO conn_environment FROM foundation.channel_connections c WHERE c.id = NEW.connection_id;
        IF FOUND AND conn_environment IS DISTINCT FROM NEW.environment THEN
            RAISE EXCEPTION 'Check run environment differs from the connection environment' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.state IN ('DONE','FAILED','OBSOLETE') THEN
        RAISE EXCEPTION 'Terminal check run is immutable' USING ERRCODE='23514';
    END IF;
    IF ROW(NEW.id, NEW.connection_id, NEW.environment, NEW.check_kind, NEW.configuration_revision,
            NEW.credential_key_version, NEW.protocol_ref, NEW.requested_by, NEW.correlation_id, NEW.created_at)
        IS DISTINCT FROM ROW(OLD.id, OLD.connection_id, OLD.environment, OLD.check_kind, OLD.configuration_revision,
            OLD.credential_key_version, OLD.protocol_ref, OLD.requested_by, OLD.correlation_id, OLD.created_at) THEN
        RAISE EXCEPTION 'Check run identity is stable' USING ERRCODE='23514';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
        (OLD.state = 'PENDING' AND NEW.state IN ('RUNNING','OBSOLETE'))
        OR (OLD.state = 'RUNNING' AND NEW.state IN ('DONE','FAILED','OBSOLETE'))) THEN
        RAISE EXCEPTION 'Check run transition % -> % is not permitted', OLD.state, NEW.state USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_check_runs_guard BEFORE INSERT OR UPDATE
    ON foundation.channel_check_runs FOR EACH ROW EXECUTE FUNCTION foundation.channel_check_runs_guard();

-- Check results: the run is RUNNING (the result is written first, then the run closes).
CREATE FUNCTION foundation.channel_readiness_checks_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    run_state varchar(16);
BEGIN
    SELECT r.state INTO run_state FROM foundation.channel_check_runs r WHERE r.id = NEW.run_id;
    IF FOUND AND run_state IS DISTINCT FROM 'RUNNING' THEN
        RAISE EXCEPTION 'Readiness result requires a RUNNING check run' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_readiness_checks_guard BEFORE INSERT
    ON foundation.channel_readiness_checks FOR EACH ROW EXECUTE FUNCTION foundation.channel_readiness_checks_guard();

-- D evidence: the environment and platform of the connection; a revocation targets a
-- not yet revoked row and copies its window.
CREATE FUNCTION foundation.channel_capability_evidence_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    conn record;
    target record;
BEGIN
    SELECT c.environment, c.provider INTO conn FROM foundation.channel_connections c WHERE c.id = NEW.connection_id;
    IF FOUND AND (conn.environment IS DISTINCT FROM NEW.environment OR conn.provider IS DISTINCT FROM NEW.platform) THEN
        RAISE EXCEPTION 'Capability evidence differs from the connection environment or platform' USING ERRCODE='23514';
    END IF;
    IF NEW.supersedes_id IS NOT NULL THEN
        SELECT e.status, e.effective_from, e.valid_until INTO target
          FROM foundation.channel_capability_evidence e WHERE e.id = NEW.supersedes_id;
        IF FOUND AND (target.status = 'REVOKED' OR NEW.effective_from IS DISTINCT FROM target.effective_from
            OR NEW.valid_until IS DISTINCT FROM target.valid_until) THEN
            RAISE EXCEPTION 'Capability revocation must target a live row and copy its window' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_capability_evidence_guard BEFORE INSERT
    ON foundation.channel_capability_evidence FOR EACH ROW EXECUTE FUNCTION foundation.channel_capability_evidence_guard();

-- Live acceptance runs: INSERT needs the connection environment and the effective, latest
-- non-revoked VERIFIED BINDING row D of the same scope (not an owner assumption); only
-- PENDING → RUNNING|ABORTED and RUNNING → DONE|FAILED|ABORTED; terminal rows are frozen.
CREATE FUNCTION foundation.channel_live_acceptance_runs_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    conn_environment varchar(16);
    now_at timestamptz := clock_timestamp();
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT c.environment INTO conn_environment FROM foundation.channel_connections c WHERE c.id = NEW.connection_id;
        IF FOUND AND conn_environment IS DISTINCT FROM NEW.environment THEN
            RAISE EXCEPTION 'Live acceptance environment differs from the connection environment' USING ERRCODE='23514';
        END IF;
        IF EXISTS (SELECT 1 FROM foundation.channel_capability_evidence x WHERE x.id = NEW.capability_evidence_id)
            AND NOT EXISTS (
            SELECT 1 FROM foundation.channel_capability_evidence e
            WHERE e.id = NEW.capability_evidence_id
              AND e.connection_id = NEW.connection_id AND e.environment = NEW.environment
              AND e.protocol_ref = NEW.protocol_ref
              AND e.purpose = 'REQUEST_CONFIRMATION' AND e.capability = 'BINDING'
              AND e.status = 'VERIFIED' AND e.source_type <> 'OWNER_ASSUMPTION'
              AND NOT EXISTS (SELECT 1 FROM foundation.channel_capability_evidence r WHERE r.supersedes_id = e.id)
              AND e.effective_from <= now_at AND now_at < e.valid_until
              AND NOT EXISTS (
                  SELECT 1 FROM foundation.channel_capability_evidence n
                  WHERE n.connection_id = e.connection_id AND n.environment = e.environment
                    AND n.platform = e.platform AND n.purpose = e.purpose
                    AND n.capability = 'BINDING' AND n.protocol_ref = e.protocol_ref
                    AND n.supersedes_id IS NULL AND n.id <> e.id
                    AND n.effective_from <= now_at AND n.effective_from > e.effective_from
                    AND NOT EXISTS (SELECT 1 FROM foundation.channel_capability_evidence nr
                        WHERE nr.supersedes_id = n.id))
        ) THEN
            RAISE EXCEPTION 'Live acceptance requires the effective latest VERIFIED BINDING evidence' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.state IN ('DONE','FAILED','ABORTED') THEN
        RAISE EXCEPTION 'Terminal live acceptance run is immutable' USING ERRCODE='23514';
    END IF;
    IF ROW(NEW.id, NEW.connection_id, NEW.environment, NEW.configuration_revision, NEW.credential_key_version,
            NEW.protocol_ref, NEW.capability_evidence_id, NEW.purpose, NEW.participant_ref, NEW.authorization_ref,
            NEW.requested_by, NEW.created_at)
        IS DISTINCT FROM ROW(OLD.id, OLD.connection_id, OLD.environment, OLD.configuration_revision,
            OLD.credential_key_version, OLD.protocol_ref, OLD.capability_evidence_id, OLD.purpose,
            OLD.participant_ref, OLD.authorization_ref, OLD.requested_by, OLD.created_at) THEN
        RAISE EXCEPTION 'Live acceptance run identity is stable' USING ERRCODE='23514';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
        (OLD.state = 'PENDING' AND NEW.state IN ('RUNNING','ABORTED'))
        OR (OLD.state = 'RUNNING' AND NEW.state IN ('DONE','FAILED','ABORTED'))) THEN
        RAISE EXCEPTION 'Live acceptance run transition % -> % is not permitted', OLD.state, NEW.state
            USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_live_acceptance_runs_guard BEFORE INSERT OR UPDATE
    ON foundation.channel_live_acceptance_runs FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_live_acceptance_runs_guard();

-- Live acceptance results: PASS/FAIL need a RUNNING run; a REVOKED row targets a PASS/FAIL
-- row of the same run and copies its completed_at and valid_until.
CREATE FUNCTION foundation.channel_live_acceptances_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
    run_state varchar(16);
    target record;
BEGIN
    IF NEW.status IN ('PASS','FAIL') THEN
        SELECT r.state INTO run_state FROM foundation.channel_live_acceptance_runs r WHERE r.id = NEW.run_id;
        IF FOUND AND run_state IS DISTINCT FROM 'RUNNING' THEN
            RAISE EXCEPTION 'Live acceptance result requires a RUNNING run' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.status = 'REVOKED' AND NEW.revokes_id IS NOT NULL THEN
        SELECT a.status, a.completed_at, a.valid_until INTO target
          FROM foundation.channel_live_acceptances a WHERE a.id = NEW.revokes_id;
        IF FOUND AND (target.status NOT IN ('PASS','FAIL')
            OR NEW.completed_at IS DISTINCT FROM target.completed_at
            OR NEW.valid_until IS DISTINCT FROM target.valid_until) THEN
            RAISE EXCEPTION 'Live acceptance revocation must target a PASS/FAIL row and copy its window'
                USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_live_acceptances_guard BEFORE INSERT
    ON foundation.channel_live_acceptances FOR EACH ROW EXECUTE FUNCTION foundation.channel_live_acceptances_guard();

-- ---------------------------------------------------------------------------
-- 5. Catalogue codes channels.* (D89: SYSTEM ADMIN with GLOBAL only).
-- The service codes channels.readiness.record and channels.live.acceptance.record are
-- NOT catalogue rows. The isolation and the admin-invariant/permissions/role_permissions
-- locks were taken at the very top of this file.
-- ---------------------------------------------------------------------------
INSERT INTO foundation.permissions(code, module, description, protected, active) VALUES
    ('channels.connections.read',   'channels', 'Read customer channel connections and readiness summaries', false, true),
    ('channels.connections.manage', 'channels', 'Create connections, revise configs, suspend and resume',    false, true),
    ('channels.options.read',       'channels', 'Read channel options, catalog history and channel policy',  false, true),
    ('channels.options.manage',     'channels', 'Manage customer channel option drafts',                     false, true),
    ('channels.options.publish',    'channels', 'Publish customer channel offer catalog versions',           false, true),
    ('channels.maintenance.manage', 'channels', 'Enable or disable channel connection maintenance mode',     false, true),
    ('channels.evidence.attest',    'channels', 'Record and revoke D capability evidence attestations',      false, true),
    ('channels.readiness.run',      'channels', 'Request technical readiness check runs',                    false, true),
    ('channels.live.acceptance.run','channels', 'Start, abort live acceptance runs and revoke results',      false, true),
    ('channels.settings.manage',    'channels', 'Publish new customer channel policy versions',              false, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO foundation.role_permissions(role_id, permission_code, scope_type, enabled)
    SELECT r.id, p.code, 'GLOBAL', true
    FROM foundation.roles r
    CROSS JOIN foundation.permissions p
    WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN' AND p.module = 'channels'
ON CONFLICT (role_id, permission_code) DO NOTHING;

CREATE FUNCTION foundation.channel_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.permission_code LIKE 'channels.%' THEN
        IF NEW.scope_type <> 'GLOBAL' OR NOT EXISTS (
            SELECT 1 FROM foundation.roles r
            WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
        ) THEN
            RAISE EXCEPTION 'Channel permissions are restricted to SYSTEM ADMIN GLOBAL'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_role_permissions_admin_only_guard();

-- ---------------------------------------------------------------------------
-- 6. Strictly per-column ACL (the P07 physical profile forbids any table-level GRANT).
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.channel_connection_revisions, foundation.channel_connection_controls,
    foundation.customer_channel_options, foundation.customer_channel_option_versions,
    foundation.channel_offer_catalog_versions, foundation.channel_offer_catalog_entries,
    foundation.channel_offer_catalog_current, foundation.channel_policy_versions,
    foundation.channel_policy_current, foundation.channel_admin_command_results,
    foundation.channel_proof_admission_records,
    foundation.channel_check_runs, foundation.channel_readiness_checks,
    foundation.channel_live_acceptance_runs, foundation.channel_live_acceptances,
    foundation.channel_capability_evidence FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_evidence_immutable(),
    foundation.channel_evidence_no_truncate(),
    foundation.customer_channel_option_versions_guard(),
    foundation.channel_connection_controls_guard(),
    foundation.channel_offer_catalog_current_guard(),
    foundation.channel_policy_current_guard(),
    foundation.channel_offer_catalog_entries_insert_guard(),
    foundation.channel_check_runs_guard(),
    foundation.channel_readiness_checks_guard(),
    foundation.channel_capability_evidence_guard(),
    foundation.channel_live_acceptance_runs_guard(),
    foundation.channel_live_acceptances_guard(),
    foundation.channel_role_permissions_admin_only_guard() FROM PUBLIC, fixlevelup_runtime;

-- Existing P07-01 table: connection creation and the emergency stop (columns only).
GRANT INSERT(id,provider,external_connection_id,environment,state),
      UPDATE(state) ON foundation.channel_connections TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,revision,credential_key_version,protocol_ref,secret_ref,
        configuration_digest,reason,created_by,created_at),
      INSERT(id,connection_id,revision,credential_key_version,protocol_ref,secret_ref,
        configuration_digest,reason,created_by)
    ON foundation.channel_connection_revisions TO fixlevelup_runtime;

GRANT SELECT(connection_id,current_revision,maintenance,maintenance_reason,row_version,
        updated_by,updated_at),
      INSERT(connection_id,current_revision,maintenance,maintenance_reason,row_version,updated_by),
      UPDATE(current_revision,maintenance,maintenance_reason,row_version,updated_by,updated_at)
    ON foundation.channel_connection_controls TO fixlevelup_runtime;

GRANT SELECT(id,provider,created_at),
      INSERT(id,provider)
    ON foundation.customer_channel_options TO fixlevelup_runtime;

GRANT SELECT(id,option_id,provider,revision,lifecycle,offer_enabled,connection_id,purpose_bundle,
        display_label,display_order,admin_reason,created_by,created_at,finalized_at,row_version),
      INSERT(id,option_id,provider,revision,lifecycle,offer_enabled,connection_id,purpose_bundle,
        display_label,display_order,admin_reason,created_by,row_version),
      UPDATE(lifecycle,offer_enabled,connection_id,display_label,display_order,admin_reason,
        finalized_at,row_version)
    ON foundation.customer_channel_option_versions TO fixlevelup_runtime;

GRANT SELECT(id,revision,previous_id,reason,created_by,created_at),
      INSERT(id,revision,previous_id,reason,created_by)
    ON foundation.channel_offer_catalog_versions TO fixlevelup_runtime;

GRANT SELECT(catalog_id,option_version_id,option_id,provider),
      INSERT(catalog_id,option_version_id,option_id,provider)
    ON foundation.channel_offer_catalog_entries TO fixlevelup_runtime;

GRANT SELECT(singleton,catalog_id,row_version,updated_at),
      UPDATE(catalog_id,row_version,updated_at)
    ON foundation.channel_offer_catalog_current TO fixlevelup_runtime;

GRANT SELECT(id,revision,inactivity_months,proof_ttl_minutes,callback_daily_limit,ctech_ttl_hours,
        clive_ttl_days,d_ttl_days,reason,created_by,created_at),
      INSERT(id,revision,inactivity_months,proof_ttl_minutes,callback_daily_limit,ctech_ttl_hours,
        clive_ttl_days,d_ttl_days,reason,created_by)
    ON foundation.channel_policy_versions TO fixlevelup_runtime;

GRANT SELECT(singleton,version_id,row_version,updated_at),
      UPDATE(version_id,row_version,updated_at)
    ON foundation.channel_policy_current TO fixlevelup_runtime;

GRANT SELECT(actor_staff_id,command,idempotency_key,target_ref,request_digest,outcome,created_at),
      INSERT(actor_staff_id,command,idempotency_key,target_ref,request_digest,outcome)
    ON foundation.channel_admin_command_results TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,external_event_id,policy_version_id,policy_revision,
        proof_issued_at,received_at,valid_until,fresh,created_at),
      INSERT(id,connection_id,external_event_id,policy_version_id,policy_revision,
        proof_issued_at,received_at,valid_until,fresh)
    ON foundation.channel_proof_admission_records TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,check_kind,configuration_revision,credential_key_version,
        protocol_ref,requested_by,correlation_id,state,due_at,attempt_count,created_at),
      INSERT(id,connection_id,environment,check_kind,configuration_revision,credential_key_version,
        protocol_ref,requested_by,correlation_id,state,due_at),
      UPDATE(state,attempt_count,due_at)
    ON foundation.channel_check_runs TO fixlevelup_runtime;

GRANT SELECT(id,run_id,connection_id,environment,check_kind,result,configuration_revision,
        credential_key_version,protocol_ref,checked_at,valid_until,reason_code,evidence_ref,
        checker_kind,checker_identity,algorithm_version,created_at),
      INSERT(id,run_id,connection_id,environment,check_kind,result,configuration_revision,
        credential_key_version,protocol_ref,checked_at,valid_until,reason_code,evidence_ref,
        checker_kind,checker_identity,algorithm_version)
    ON foundation.channel_readiness_checks TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,
        source_ref,source_checksum,status,effective_from,valid_until,reviewer_staff_id,reason,
        supersedes_id,created_at),
      INSERT(id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,
        source_ref,source_checksum,status,effective_from,valid_until,reviewer_staff_id,reason,
        supersedes_id)
    ON foundation.channel_capability_evidence TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,purpose,participant_ref,authorization_ref,
        requested_by,state,started_at,completed_at,created_at),
      INSERT(id,connection_id,environment,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,purpose,participant_ref,authorization_ref,
        requested_by,state),
      UPDATE(state,started_at,completed_at)
    ON foundation.channel_live_acceptance_runs TO fixlevelup_runtime;

GRANT SELECT(id,run_id,connection_id,environment,status,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,report_ref,report_checksum,completed_at,valid_until,
        reviewer_staff_id,revokes_id,revoke_reason,created_at),
      INSERT(id,run_id,connection_id,environment,status,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,report_ref,report_checksum,completed_at,valid_until,
        reviewer_staff_id,revokes_id,revoke_reason)
    ON foundation.channel_live_acceptances TO fixlevelup_runtime;

-- P07 profile invariant: no table-level privilege of fixlevelup_runtime.
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'channel_connections','channel_connection_revisions','channel_connection_controls',
        'customer_channel_options','customer_channel_option_versions',
        'channel_offer_catalog_versions','channel_offer_catalog_entries',
        'channel_offer_catalog_current','channel_policy_versions','channel_policy_current',
        'channel_admin_command_results','channel_proof_admission_records',
        'channel_check_runs','channel_readiness_checks',
        'channel_live_acceptance_runs','channel_live_acceptances','channel_capability_evidence'
    ] LOOP
        IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
