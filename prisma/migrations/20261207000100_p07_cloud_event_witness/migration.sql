-- 043 · 20261207000100_p07_cloud_event_witness
-- P07-STORE (docs/P07-STORE-CONTRACT.md §6): the off-site cloud witness of the three
-- critical contours. Five append-only foundation tables, their 3VL-safe CHECKs, the
-- immutability/guard/sequence triggers, the `cloud.witness.*` catalogue codes restricted
-- to SYSTEM ADMIN at GLOBAL, the generation-1 bootstrap seed and the strictly per-column
-- runtime ACL (no table-level privilege at all).
--
-- No S3 access key or secret ever lands in this schema: `cloud_witness_profile_revisions`
-- stores only the external `secret_ref` and a `configuration_digest`.
BEGIN;
-- The transaction header comes FIRST: PostgreSQL rejects SET TRANSACTION ISOLATION LEVEL
-- after the first statement (25001), and the RBAC writer fence requires READ COMMITTED.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- ---------------------------------------------------------------------------
-- 1. Immutable revisions of the S3 profiles. No secret and no generation here.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.cloud_witness_profile_revisions (
    id                   uuid PRIMARY KEY,
    profile_code         varchar(32) NOT NULL,
    revision             bigint NOT NULL,
    endpoint             varchar(256) NOT NULL,
    region               varchar(64) NOT NULL,
    bucket               varchar(63) NOT NULL,
    key_prefix           varchar(128) NOT NULL,
    secret_ref           varchar(160) NOT NULL,
    configuration_digest varchar(64) NOT NULL,
    reason               text NOT NULL,
    created_by           uuid,
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT cloud_witness_profile_revisions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_profile_revisions_author_check
        CHECK (created_by IS NOT NULL OR (id = '00000000-0000-4000-8000-000000000431'::uuid
            AND profile_code = 'YANDEX_CLOUD' AND revision = 1)),
    CONSTRAINT cloud_witness_profile_revisions_profile_check
        CHECK (profile_code IN ('YANDEX_CLOUD', 'YANDEX_OBJECT_STORAGE')),
    CONSTRAINT cloud_witness_profile_revisions_revision_check CHECK (revision > 0),
    CONSTRAINT cloud_witness_profile_revisions_endpoint_check
        CHECK (endpoint = 'https://storage.yandexcloud.net'),
    CONSTRAINT cloud_witness_profile_revisions_region_check CHECK (region = 'ru-central1'),
    CONSTRAINT cloud_witness_profile_revisions_bucket_check
        CHECK (bucket ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'),
    CONSTRAINT cloud_witness_profile_revisions_prefix_check
        CHECK (key_prefix ~ '^[a-z0-9](?:[a-z0-9/_-]{0,126}[a-z0-9_-])?$' AND key_prefix !~ '(\.\.|//)'),
    CONSTRAINT cloud_witness_profile_revisions_secret_check
        CHECK (secret_ref ~ '^[a-z0-9][a-z0-9._:/-]{2,159}$'),
    CONSTRAINT cloud_witness_profile_revisions_digest_check
        CHECK (configuration_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT cloud_witness_profile_revisions_reason_check
        CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
    CONSTRAINT cloud_witness_profile_revisions_profile_rev_key UNIQUE (profile_code, revision),
    CONSTRAINT cloud_witness_profile_revisions_id_digest_key UNIQUE (id, configuration_digest)
);

-- ---------------------------------------------------------------------------
-- 2. Append-only activation journal: one revision may be activated again under a
--    NEW generation (YANDEX_CLOUD r1 -> YANDEX_OBJECT_STORAGE r1 -> YANDEX_CLOUD r1 = gen 3).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.cloud_witness_generations (
    generation          bigint PRIMARY KEY,
    profile_revision_id uuid NOT NULL,
    activated_by        uuid,
    activated_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason              text NOT NULL,
    CONSTRAINT cloud_witness_generations_revision_fkey FOREIGN KEY (profile_revision_id)
        REFERENCES foundation.cloud_witness_profile_revisions(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_generations_actor_fkey FOREIGN KEY (activated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_generations_actor_check
        CHECK (activated_by IS NOT NULL OR generation = 1),
    CONSTRAINT cloud_witness_generations_generation_check CHECK (generation > 0),
    CONSTRAINT cloud_witness_generations_reason_check
        CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
    CONSTRAINT cloud_witness_generations_gen_rev_key UNIQUE (generation, profile_revision_id)
);

-- ---------------------------------------------------------------------------
-- 3. Availability probes of one revision + configuration digest.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.cloud_witness_probes (
    id                   uuid PRIMARY KEY,
    profile_revision_id  uuid NOT NULL,
    configuration_digest varchar(64) NOT NULL,
    status               varchar(16) NOT NULL,
    reason_code          varchar(64),
    probed_by            uuid NOT NULL,
    probed_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_until          timestamptz,
    CONSTRAINT cloud_witness_probes_revision_fkey FOREIGN KEY (profile_revision_id, configuration_digest)
        REFERENCES foundation.cloud_witness_profile_revisions(id, configuration_digest)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_probes_actor_fkey FOREIGN KEY (probed_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_probes_status_check CHECK (status IN ('PASS', 'FAIL')),
    CONSTRAINT cloud_witness_probes_valid_until_check CHECK (
        isfinite(probed_at)
        AND (
            (status = 'FAIL' AND valid_until IS NULL)
            OR (
                status = 'PASS'
                AND valid_until IS NOT NULL
                AND isfinite(valid_until)
                AND valid_until > probed_at
                AND valid_until <= probed_at + interval '30 days'
            )
        )
    ),
    -- 3VL-safe CHECK: a closed failure code for FAIL, NULL for PASS.
    --
    -- This is the contract's literal expression and it IS 3VL-safe: `status` is NOT NULL, so a
    -- `FAIL` row with a NULL `reason_code` evaluates the first operand to FALSE (not NULL) and
    -- the second to FALSE, making the whole disjunction FALSE — the row is rejected. `PASS`
    -- with a non-NULL reason is rejected symmetrically.
    CONSTRAINT cloud_witness_probes_reason_check CHECK (
        (status = 'PASS' AND reason_code IS NULL)
        OR (status = 'FAIL' AND reason_code IS NOT NULL AND reason_code ~ '^[A-Z0-9_]{2,64}$')
    )
);

CREATE INDEX cloud_witness_probes_latest_idx
    ON foundation.cloud_witness_probes (profile_revision_id, configuration_digest, probed_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- 4. Singleton of the currently active cloud witness generation.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.cloud_witness_state (
    singleton                  boolean PRIMARY KEY DEFAULT true,
    active_profile_revision_id uuid NOT NULL,
    active_generation          bigint NOT NULL,
    row_version                bigint NOT NULL DEFAULT 1,
    updated_by                 uuid,
    updated_at                 timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT cloud_witness_state_singleton_check CHECK (singleton IS TRUE),
    CONSTRAINT cloud_witness_state_actor_check
        CHECK (updated_by IS NOT NULL OR row_version = 1),
    CONSTRAINT cloud_witness_state_revision_fkey FOREIGN KEY (active_profile_revision_id)
        REFERENCES foundation.cloud_witness_profile_revisions(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_generation_fkey FOREIGN KEY (active_generation)
        REFERENCES foundation.cloud_witness_generations(generation)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_gen_rev_fkey FOREIGN KEY (active_generation, active_profile_revision_id)
        REFERENCES foundation.cloud_witness_generations(generation, profile_revision_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_actor_fkey FOREIGN KEY (updated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_generation_check CHECK (active_generation > 0),
    CONSTRAINT cloud_witness_state_version_check CHECK (row_version > 0)
);

-- ---------------------------------------------------------------------------
-- 5. Idempotency journal of the administrative commands (replay-before-412; 4xx is
--    never stored).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.cloud_witness_command_results (
    actor_staff_id  uuid NOT NULL,
    command         varchar(64) NOT NULL,
    idempotency_key uuid NOT NULL,
    target_ref      varchar(128) NOT NULL,
    request_digest  varchar(64) NOT NULL,
    outcome         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_staff_id, command, idempotency_key),
    CONSTRAINT cloud_witness_cmd_actor_fkey FOREIGN KEY (actor_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_cmd_command_check
        CHECK (command IN ('REGISTER_CLOUD_WITNESS_PROFILE', 'PROBE_CLOUD_WITNESS_PROFILE',
            'SWITCH_CLOUD_WITNESS_PROFILE')),
    CONSTRAINT cloud_witness_cmd_target_check CHECK (target_ref ~ '[^[:space:]]' AND btrim(target_ref) = target_ref),
    CONSTRAINT cloud_witness_cmd_digest_check CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT cloud_witness_cmd_outcome_check CHECK (jsonb_typeof(outcome) = 'object')
);

-- ---------------------------------------------------------------------------
-- 6. Guard functions. Row triggers do not see TRUNCATE (D66), hence statement triggers.
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.cloud_witness_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Cloud witness table % is append-only', TG_TABLE_NAME
        USING ERRCODE = '23514';
END $$;

CREATE FUNCTION foundation.cloud_witness_no_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'TRUNCATE is forbidden on cloud witness table %', TG_TABLE_NAME
        USING ERRCODE = '23514';
END $$;

CREATE FUNCTION foundation.cloud_witness_profile_revisions_seq_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    expected_rev bigint;
BEGIN
    SELECT COALESCE(MAX(revision), 0) + 1
      INTO expected_rev
      FROM foundation.cloud_witness_profile_revisions
     WHERE profile_code = NEW.profile_code;
    IF NEW.revision IS DISTINCT FROM expected_rev THEN
        RAISE EXCEPTION 'cloud_witness_profile_revisions.revision must be gapless (% expected)', expected_rev
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.cloud_witness_generations_seq_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    expected_gen bigint;
BEGIN
    SELECT COALESCE(MAX(generation), 0) + 1
      INTO expected_gen
      FROM foundation.cloud_witness_generations;
    IF NEW.generation IS DISTINCT FROM expected_gen THEN
        RAISE EXCEPTION 'cloud_witness_generations.generation must be gapless (% expected)', expected_gen
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.cloud_witness_state_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    latest_status varchar(16);
    latest_valid_until timestamptz;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'DELETE is forbidden on cloud_witness_state' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF current_user = 'fixlevelup_runtime' THEN
            RAISE EXCEPTION 'INSERT is forbidden for fixlevelup_runtime on cloud_witness_state'
                USING ERRCODE = '42501';
        END IF;
        IF NEW.singleton IS NOT TRUE OR NEW.row_version IS DISTINCT FROM 1
            OR NEW.active_generation IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'cloud_witness_state initial row must have singleton=true, row_version=1, active_generation=1'
                USING ERRCODE = '23514';
        END IF;
        NEW.updated_at := clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.singleton IS DISTINCT FROM OLD.singleton THEN
        RAISE EXCEPTION 'cloud_witness_state.singleton is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'cloud_witness_state.row_version must increment by 1' USING ERRCODE = '23514';
    END IF;
    IF NEW.active_generation IS DISTINCT FROM OLD.active_generation + 1 THEN
        RAISE EXCEPTION 'cloud_witness_state.active_generation must increment by 1' USING ERRCODE = '23514';
    END IF;
    IF NEW.active_profile_revision_id IS NOT DISTINCT FROM OLD.active_profile_revision_id THEN
        RAISE EXCEPTION 'cloud_witness_state.active_profile_revision_id must change on switch'
            USING ERRCODE = '23514';
    END IF;
    SELECT p.status, p.valid_until
      INTO latest_status, latest_valid_until
      FROM foundation.cloud_witness_profile_revisions r
      JOIN foundation.cloud_witness_probes p
        ON p.profile_revision_id = r.id
       AND p.configuration_digest = r.configuration_digest
     WHERE r.id = NEW.active_profile_revision_id
     ORDER BY p.probed_at DESC, p.id DESC
     LIMIT 1;
    IF latest_status IS DISTINCT FROM 'PASS' OR latest_valid_until IS NULL
        OR latest_valid_until <= clock_timestamp() THEN
        RAISE EXCEPTION 'Target cloud witness profile revision requires fresh latest PASS probe'
            USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END $$;

CREATE TRIGGER cloud_witness_profile_revisions_seq_guard
    BEFORE INSERT ON foundation.cloud_witness_profile_revisions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_profile_revisions_seq_guard();
CREATE TRIGGER cloud_witness_profile_revisions_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_profile_revisions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_profile_revisions_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_profile_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_generations_seq_guard
    BEFORE INSERT ON foundation.cloud_witness_generations
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_generations_seq_guard();
CREATE TRIGGER cloud_witness_generations_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_generations
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_generations_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_generations
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_probes_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_probes
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_probes_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_probes
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_command_results_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_command_results
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_command_results_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_command_results
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_state_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.cloud_witness_state
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_state_guard();
CREATE TRIGGER cloud_witness_state_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_state
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

-- ---------------------------------------------------------------------------
-- 7. Catalogue codes (D89: SYSTEM ADMIN GLOBAL only) and their admin-only guard.
-- ---------------------------------------------------------------------------
INSERT INTO foundation.permissions(code, module, description, protected, active) VALUES
    ('cloud.witness.read',   'cloud_witness', 'Read cloud security witness profiles and probes', false, true),
    ('cloud.witness.manage', 'cloud_witness', 'Probe and switch active cloud security witness profile', false, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO foundation.role_permissions(role_id, permission_code, scope_type, enabled)
    SELECT r.id, p.code, 'GLOBAL', true
    FROM foundation.roles r
    CROSS JOIN foundation.permissions p
    WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN' AND p.module = 'cloud_witness'
ON CONFLICT (role_id, permission_code) DO NOTHING;

CREATE FUNCTION foundation.cloud_witness_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.permission_code IN ('cloud.witness.read', 'cloud.witness.manage') THEN
        IF NEW.permission_code IS DISTINCT FROM OLD.permission_code
           OR NEW.role_id IS DISTINCT FROM OLD.role_id THEN
            RAISE EXCEPTION 'Cloud witness role_permissions key fields are immutable'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    IF NEW.permission_code IN ('cloud.witness.read', 'cloud.witness.manage') THEN
        IF NEW.scope_type IS DISTINCT FROM 'GLOBAL' OR NOT EXISTS (
            SELECT 1 FROM foundation.roles r
            WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
        ) THEN
            RAISE EXCEPTION 'Cloud witness permissions are restricted to SYSTEM ADMIN GLOBAL'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER cloud_witness_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_role_permissions_admin_only_guard();

-- ---------------------------------------------------------------------------
-- 8. Bootstrap generation = 1 (Option (a), symmetric with 040): a YANDEX_CLOUD seed
--    placeholder that requires Register + Probe(PASS) + Switch before any live write.
--    INSERT ... SELECT ... WHERE NOT EXISTS instead of ON CONFLICT: the BEFORE INSERT
--    sequence guards fire before ON CONFLICT is considered.
-- ---------------------------------------------------------------------------
INSERT INTO foundation.cloud_witness_profile_revisions (
    id, profile_code, revision, endpoint, region, bucket, key_prefix,
    secret_ref, configuration_digest, reason, created_by
)
SELECT
    '00000000-0000-4000-8000-000000000431'::uuid,
    'YANDEX_CLOUD',
    1,
    'https://storage.yandexcloud.net',
    'ru-central1',
    'unconfigured-bootstrap-placeholder',
    'bootstrap-placeholder',
    'env:cw_bootstrap_unconfigured',
    repeat('0', 64),
    'Initial P07-STORE bootstrap seed (generation 1)',
    NULL
WHERE NOT EXISTS (
    SELECT 1 FROM foundation.cloud_witness_profile_revisions
    WHERE profile_code = 'YANDEX_CLOUD' AND revision = 1
);

INSERT INTO foundation.cloud_witness_generations (
    generation, profile_revision_id, activated_by, reason
)
SELECT
    1,
    '00000000-0000-4000-8000-000000000431'::uuid,
    NULL,
    'Initial P07-STORE bootstrap generation 1'
WHERE NOT EXISTS (
    SELECT 1 FROM foundation.cloud_witness_generations WHERE generation = 1
);

INSERT INTO foundation.cloud_witness_state (
    singleton, active_profile_revision_id, active_generation, row_version, updated_by
) VALUES (
    true,
    '00000000-0000-4000-8000-000000000431',
    1,
    1,
    NULL
) ON CONFLICT (singleton) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 9. Revoke everything from PUBLIC and the runtime, then grant strictly per column.
--    INSERT on cloud_witness_state is deliberately absent: the runtime may only
--    advance the existing singleton, never create one.
-- ---------------------------------------------------------------------------
REVOKE ALL ON foundation.cloud_witness_profile_revisions,
    foundation.cloud_witness_generations,
    foundation.cloud_witness_probes,
    foundation.cloud_witness_state,
    foundation.cloud_witness_command_results FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.cloud_witness_immutable(),
    foundation.cloud_witness_no_truncate(),
    foundation.cloud_witness_profile_revisions_seq_guard(),
    foundation.cloud_witness_generations_seq_guard(),
    foundation.cloud_witness_state_guard(),
    foundation.cloud_witness_role_permissions_admin_only_guard()
    FROM PUBLIC, fixlevelup_runtime;

-- UPDATE(id) on cloud_witness_profile_revisions is required for SELECT ... FOR KEY SHARE
-- in Probe/Switch (SQLSTATE 42501); a real UPDATE is blocked by the BEFORE UPDATE
-- immutability trigger (SQLSTATE 23514), so has_table_privilege stays false.
GRANT SELECT(id, profile_code, revision, endpoint, region, bucket, key_prefix,
        secret_ref, configuration_digest, reason, created_by, created_at),
      INSERT(id, profile_code, revision, endpoint, region, bucket, key_prefix,
        secret_ref, configuration_digest, reason, created_by),
      UPDATE(id)
    ON foundation.cloud_witness_profile_revisions TO fixlevelup_runtime;

GRANT SELECT(generation, profile_revision_id, activated_by, activated_at, reason),
      INSERT(generation, profile_revision_id, activated_by, reason)
    ON foundation.cloud_witness_generations TO fixlevelup_runtime;

GRANT SELECT(id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until),
      INSERT(id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
    ON foundation.cloud_witness_probes TO fixlevelup_runtime;

GRANT SELECT(singleton, active_profile_revision_id, active_generation, row_version, updated_by, updated_at),
      UPDATE(active_profile_revision_id, active_generation, row_version, updated_by, updated_at)
    ON foundation.cloud_witness_state TO fixlevelup_runtime;

GRANT SELECT(actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome, created_at),
      INSERT(actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
    ON foundation.cloud_witness_command_results TO fixlevelup_runtime;

-- P07 profile invariant: no table-level privilege of fixlevelup_runtime (including MAINTAIN).
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'cloud_witness_profile_revisions',
        'cloud_witness_generations',
        'cloud_witness_probes',
        'cloud_witness_state',
        'cloud_witness_command_results'
    ] LOOP
        IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
