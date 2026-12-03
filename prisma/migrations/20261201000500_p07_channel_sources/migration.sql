BEGIN;

-- P07-01a · 029 · System reference entries for channel sources (D70)
-- (docs/P07-CORE-CONTRACT.md §9.6).
--
-- The three REQUEST_SOURCE labels are created by the migration itself: a manual
-- provisioning step would be required on every deployment, and without a label the
-- first request from a bot would fail on step 13 with CONFLICT.
--
-- Records created by the system do not need a reviewer. The reviewer stays mandatory
-- where a human edits the reference book, so `reviewed_by` becomes nullable only for
-- the reserved `system:` source prefix, and only for the migrator role.

-- The reference book is fenced by the unified GEO/CFG writer lock; the fill block
-- below writes through the same guards as the application.
SELECT pg_advisory_xact_lock(734305, 1);

ALTER TABLE foundation.reference_entry_versions ALTER COLUMN reviewed_by DROP NOT NULL;
ALTER TABLE foundation.reference_entry_versions
    ADD CONSTRAINT reference_entry_versions_reviewer_check
    CHECK (reviewed_by IS NOT NULL OR source_ref LIKE 'system:%');

CREATE FUNCTION foundation.reference_entry_versions_system_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.reviewed_by IS NULL OR NEW.source_ref LIKE 'system:%' THEN
        IF current_user <> 'fixlevelup_migrator' THEN
            RAISE EXCEPTION 'System reference entries are provisioned by the migrator only'
                USING ERRCODE='42501';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER reference_entry_versions_system_guard BEFORE INSERT ON foundation.reference_entry_versions
    FOR EACH ROW EXECUTE FUNCTION foundation.reference_entry_versions_system_guard();
REVOKE ALL ON FUNCTION foundation.reference_entry_versions_system_guard() FROM PUBLIC, fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- Fill block: three labels, idempotent by code.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    target record;
    v_entry uuid;
    v_version uuid;
    v_pointer uuid;
    v_archived timestamptz;
    v_versions integer;
BEGIN
    FOR target IN
        SELECT * FROM (VALUES
            ('CHANNEL_TG',  'Telegram', '7f0a0001-0000-4000-8000-000000000001'::uuid, '7f0a0001-0000-4000-8000-000000000011'::uuid),
            ('CHANNEL_VK',  'VK',       '7f0a0002-0000-4000-8000-000000000002'::uuid, '7f0a0002-0000-4000-8000-000000000012'::uuid),
            ('CHANNEL_MAX', 'MAX',      '7f0a0003-0000-4000-8000-000000000003'::uuid, '7f0a0003-0000-4000-8000-000000000013'::uuid)
        ) AS t(code, label, new_entry_id, new_version_id)
    LOOP
        v_entry := NULL;
        v_pointer := NULL;
        v_archived := NULL;
        SELECT e.id, e.current_version_id, e.archived_at
          INTO v_entry, v_pointer, v_archived
          FROM foundation.reference_entries e
         WHERE e.type = 'REQUEST_SOURCE' AND e.scope = 'COMPANY' AND e.code = target.code
           FOR UPDATE;
        IF v_entry IS NULL THEN
            v_entry := target.new_entry_id;
            INSERT INTO foundation.reference_entries(id,type,scope,city_id,code)
                VALUES (v_entry,'REQUEST_SOURCE','COMPANY',NULL,target.code);
        ELSIF v_archived IS NOT NULL THEN
            RAISE EXCEPTION 'Channel source label % is archived', target.code USING ERRCODE='23514';
        END IF;

        IF v_pointer IS NOT NULL THEN
            -- A published label is preserved; a stale pointer aborts the migration.
            IF NOT EXISTS (SELECT FROM foundation.reference_entry_versions v
                WHERE v.id = v_pointer AND v.entry_id = v_entry AND v.type = 'REQUEST_SOURCE'
                  AND v.valid_from <= clock_timestamp()
                  AND (v.valid_until IS NULL OR v.valid_until > clock_timestamp())) THEN
                RAISE EXCEPTION 'Channel source label % has an unusable published version', target.code
                    USING ERRCODE='23514';
            END IF;
            CONTINUE;
        END IF;

        SELECT count(*) INTO v_versions
          FROM foundation.reference_entry_versions v WHERE v.entry_id = v_entry;
        IF v_versions <> 0 THEN
            RAISE EXCEPTION 'Channel source label % has versions without a published pointer', target.code
                USING ERRCODE='23514';
        END IF;

        v_version := target.new_version_id;
        INSERT INTO foundation.reference_entry_versions
            (id,entry_id,type,city_id,version,label,valid_from,valid_until,source_ref,reviewed_by)
        VALUES
            (v_version,v_entry,'REQUEST_SOURCE',NULL,1,target.label,clock_timestamp(),NULL,
             'system:p07-channel-source',NULL);
        UPDATE foundation.reference_entries e SET current_version_id = v_version WHERE e.id = v_entry;
    END LOOP;
END $$;

COMMIT;
