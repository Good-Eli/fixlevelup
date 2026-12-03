BEGIN;

-- P07-01a · 028 · Customer channel actor `C` (docs/P07-CORE-CONTRACT.md §4, §5).
--
-- A request created from a messenger gets its own actor class, its own immutable
-- origin row and its own form of `CreateRepair`. Nothing here rewrites the F/STAFF
-- branches: they are copied verbatim and the new branch is an explicit ELSIF, so a
-- `C` event can never fall into the staff branch and demand MANUAL_INTAKE.

-- ---------------------------------------------------------------------------
-- 1. Actor column and vocabulary.
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.request_events ADD COLUMN actor_channel_endpoint_id uuid;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_channel_endpoint_fkey
    FOREIGN KEY (actor_channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.request_events DROP CONSTRAINT request_events_actor_type_check;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_type_check
    CHECK (actor_type COLLATE "C" IN ('F','STAFF','SYSTEM','C'));

ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_exactly_one_check CHECK (
    (actor_type = 'F'     AND actor_session_id IS NOT NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'STAFF' AND actor_staff_id IS NOT NULL AND actor_session_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'C'     AND actor_channel_endpoint_id IS NOT NULL AND actor_session_id IS NULL AND actor_staff_id IS NULL)
 OR (actor_type = 'SYSTEM' AND actor_session_id IS NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL));

-- ---------------------------------------------------------------------------
-- 2. Effect guard: principal formula, command list, intake proof, third form.
-- ---------------------------------------------------------------------------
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
        ELSIF state.status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK') AND preference_mode='MESSENGER' THEN
            IF EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
                OR (SELECT count(*) FROM foundation.request_channel_choices c
                    WHERE c.request_id=NEW.request_id
                      AND ((state.status='WAITING_TELEGRAM_LINK' AND c.provider='TG')
                        OR (state.status='WAITING_CHANNEL_LINK' AND c.provider IN ('VK','MAX'))))<>1 THEN
                RAISE EXCEPTION 'Incomplete channel intake for a repair' USING ERRCODE='23514';
            END IF;
        ELSIF NEW.actor_type='C' AND state.status='NEW' AND preference_mode='MESSENGER' THEN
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
                      AND EXISTS (SELECT FROM foundation.phone_identity_numbers n
                                  WHERE n.identity_id = o.identity_id
                                    AND n.number_digest = proof.number_digest
                                    AND n.valid_to IS NULL)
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

GRANT SELECT(actor_channel_endpoint_id), INSERT(actor_channel_endpoint_id)
    ON foundation.request_events TO fixlevelup_runtime;

COMMIT;
