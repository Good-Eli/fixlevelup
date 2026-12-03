BEGIN;

-- P07-01a · 030 · Exact runtime ACL and lookup indexes for the P07-01 tables
-- (docs/P07-CORE-CONTRACT.md §12.1, §12.2).
--
-- The intake role never receives a table-level privilege: every right is a column
-- grant, so a row can only be written through the shapes the domain allows. Column
-- grants are not widened by a later table grant, therefore this migration first
-- removes every table and column privilege of the runtime on these tables and then
-- grants the exact surface once, so the final ACL does not depend on migration order.

REVOKE ALL ON foundation.channel_connections, foundation.channel_endpoints,
    foundation.phone_identities, foundation.phone_identity_numbers,
    foundation.endpoint_bindings, foundation.channel_proofs, foundation.identity_activity,
    foundation.request_channel_origins, foundation.request_call_policies
    FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL (id,provider,external_connection_id,environment,state,created_at)
    ON foundation.channel_connections FROM fixlevelup_runtime;
REVOKE ALL (id,connection_id,subject,first_seen_at,last_seen_at,state)
    ON foundation.channel_endpoints FROM fixlevelup_runtime;
REVOKE ALL (id,created_at) ON foundation.phone_identities FROM fixlevelup_runtime;
REVOKE ALL (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,
    number_cipher,number_tag,aad_context,valid_from,valid_to,ended_reason)
    ON foundation.phone_identity_numbers FROM fixlevelup_runtime;
REVOKE ALL (id,endpoint_id,identity_id,binding_version,state,bound_at,revoked_at,revoke_reason,
    cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
    ON foundation.endpoint_bindings FROM fixlevelup_runtime;
REVOKE ALL (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
    issued_at,received_at,valid_until,state,consumed_by_request_id)
    ON foundation.channel_proofs FROM fixlevelup_runtime;
REVOKE ALL (identity_id,last_qualified_at) ON foundation.identity_activity FROM fixlevelup_runtime;
REVOKE ALL (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id,created_at)
    ON foundation.request_channel_origins FROM fixlevelup_runtime;
REVOKE ALL (request_id,mode,source,event_id,created_at)
    ON foundation.request_call_policies FROM fixlevelup_runtime;

GRANT SELECT(id,provider,external_connection_id,environment,state,created_at)
    ON foundation.channel_connections TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,subject,first_seen_at,last_seen_at,state),
      INSERT(id,connection_id,subject,state),
      UPDATE(last_seen_at,state)
    ON foundation.channel_endpoints TO fixlevelup_runtime;

GRANT SELECT(id,created_at), INSERT(id) ON foundation.phone_identities TO fixlevelup_runtime;

GRANT SELECT(id,identity_id,number_digest,digest_key_id,valid_from,valid_to,ended_reason),
      INSERT(id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,
        number_cipher,number_tag,aad_context),
      UPDATE(valid_to,ended_reason)
    ON foundation.phone_identity_numbers TO fixlevelup_runtime;

GRANT SELECT(id,endpoint_id,identity_id,binding_version,state,bound_at,revoked_at,revoke_reason,
        cross_channel_mode,cross_channel_basis,cross_channel_consent_id),
      INSERT(id,endpoint_id,identity_id,binding_version,state,
        cross_channel_mode,cross_channel_basis,cross_channel_consent_id),
      -- The mode is part of the binding's identity (026 guard): it is written once
      -- and never updatable, so the grant does not include it either.
      UPDATE(state,revoked_at,revoke_reason)
    ON foundation.endpoint_bindings TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state,consumed_by_request_id),
      INSERT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state),
      UPDATE(state,consumed_by_request_id)
    ON foundation.channel_proofs TO fixlevelup_runtime;

GRANT SELECT(identity_id,last_qualified_at),
      INSERT(identity_id,last_qualified_at),
      UPDATE(last_qualified_at)
    ON foundation.identity_activity TO fixlevelup_runtime;

GRANT SELECT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id,created_at),
      INSERT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
    ON foundation.request_channel_origins TO fixlevelup_runtime;

GRANT SELECT(request_id,mode,source,event_id,created_at),
      INSERT(request_id,mode,source,event_id)
    ON foundation.request_call_policies TO fixlevelup_runtime;

-- Lookup paths used by intake, history and P06 visibility.
CREATE INDEX channel_endpoints_connection_state_idx
    ON foundation.channel_endpoints(connection_id, state);
CREATE INDEX channel_proofs_state_idx
    ON foundation.channel_proofs(state, received_at);
CREATE INDEX endpoint_bindings_identity_state_idx
    ON foundation.endpoint_bindings(identity_id, state);

-- The invariant above is proved here, not only by the GRANT statements.
DO $$
DECLARE
    rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY['channel_connections','channel_endpoints','phone_identities',
        'phone_identity_numbers','endpoint_bindings','channel_proofs','identity_activity',
        'request_channel_origins','request_call_policies'] LOOP
        IF has_table_privilege('fixlevelup_runtime','foundation.'||rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
            RAISE EXCEPTION 'Runtime must not hold a table-level privilege on %', rel USING ERRCODE='42501';
        END IF;
        IF has_table_privilege('fixlevelup_runtime','foundation.'||rel,'DELETE,TRUNCATE') THEN
            RAISE EXCEPTION 'Runtime must not delete or truncate %', rel USING ERRCODE='42501';
        END IF;
    END LOOP;
END $$;

COMMIT;
