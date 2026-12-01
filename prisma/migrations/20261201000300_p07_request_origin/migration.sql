BEGIN;

-- P07-01a · 027 · Request channel origin and call policy
-- (docs/P07-CORE-CONTRACT.md §1.2, §6).
--
-- Origin is the immutable membership of a request in one identity's history. It is
-- written once, never updated: revoking access changes the binding, not the origin.
-- The call policy is a separate fact: "no call" is a customer decision, and its absence
-- is NOT a permission to call (the permission still needs a live GIVEN).

CREATE TABLE foundation.request_channel_origins (
    request_id     uuid PRIMARY KEY,
    provider       varchar(8) NOT NULL,
    connection_id  uuid NOT NULL,
    endpoint_id    uuid NOT NULL,
    identity_id    uuid NOT NULL,
    proof_id       uuid NOT NULL,
    consent_id     uuid NOT NULL,
    binding_id     uuid NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_channel_origins_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT request_channel_origins_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_proof_fkey FOREIGN KEY (proof_id)
        REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_consent_fkey FOREIGN KEY (consent_id)
        REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_binding_fkey FOREIGN KEY (binding_id)
        REFERENCES foundation.endpoint_bindings(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX request_channel_origins_identity_idx
    ON foundation.request_channel_origins(identity_id, request_id);
CREATE INDEX request_channel_origins_endpoint_idx
    ON foundation.request_channel_origins(endpoint_id, request_id);
CREATE TRIGGER request_channel_origins_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.request_channel_origins
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE TABLE foundation.request_call_policies (
    request_id uuid PRIMARY KEY,
    mode       varchar(16) NOT NULL,
    source     varchar(16) NOT NULL,
    event_id   uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_call_policies_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_event_fkey FOREIGN KEY (event_id)
        REFERENCES foundation.request_events(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_mode_check CHECK (mode IN ('DO_NOT_CALL','UNSPECIFIED')),
    CONSTRAINT request_call_policies_source_check CHECK (source IN ('CUSTOMER_CHANNEL','STAFF_MANUAL','LEGACY'))
);
CREATE INDEX request_call_policies_event_idx ON foundation.request_call_policies(event_id);
CREATE TRIGGER request_call_policies_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.request_call_policies
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- The policy names the event that produced it, so the audit trail must not be able
-- to point at another request's event: a plain FK on event_id would accept any
-- event, and the "exactly one policy" rule of the effect guard would then be
-- satisfied by a policy that belongs to a different request.
CREATE FUNCTION foundation.request_call_policies_event_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.request_events e
        WHERE e.id = NEW.event_id AND e.request_id = NEW.request_id) THEN
        RAISE EXCEPTION 'Call policy event must belong to the same request' USING ERRCODE='23503';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_call_policies_event_guard BEFORE INSERT ON foundation.request_call_policies
    FOR EACH ROW EXECUTE FUNCTION foundation.request_call_policies_event_guard();
REVOKE ALL ON FUNCTION foundation.request_call_policies_event_guard() FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON foundation.request_channel_origins, foundation.request_call_policies
    FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id,created_at),
      INSERT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
    ON foundation.request_channel_origins TO fixlevelup_runtime;

GRANT SELECT(request_id,mode,source,event_id,created_at),
      INSERT(request_id,mode,source,event_id)
    ON foundation.request_call_policies TO fixlevelup_runtime;

COMMIT;
