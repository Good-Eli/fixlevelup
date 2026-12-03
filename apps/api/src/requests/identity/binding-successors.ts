/** D25: a consumed Б3.1 decision and its lawful same-endpoint successors. */
export function bindingSuccessorCtes(scope: 'all' | 'endpoint'): string {
  const endpointFilter = scope === 'endpoint' ? 'AND decision.endpoint_id=$2' : '';
  return `replacements AS NOT MATERIALIZED (
  SELECT old_binding_id,new_binding_id,identity_id,endpoint_id,'NUMBER_CHANGED' AS reason
  FROM foundation.identity_number_changes
  UNION ALL
  SELECT old_binding_id,new_binding_id,identity_id,endpoint_id,'CONSENT_CHANGED'
  FROM foundation.channel_binding_consent_changes
), binding_chain AS (
  SELECT decision.id AS edge_id,decision.identity_id,decision.prior_identity_id,decision.endpoint_id,
    resulting.id AS binding_id,resulting.binding_version,resulting.state,resulting.revoke_reason
  FROM foundation.identity_continuations decision
  JOIN foundation.channel_link_confirmations confirmation ON confirmation.result_binding_id=decision.continuation_binding_id
    AND confirmation.state='CONSUMED' AND confirmation.new_endpoint_id=decision.endpoint_id
  JOIN foundation.endpoint_bindings prior ON prior.id=confirmation.new_binding_id
    AND prior.endpoint_id=confirmation.new_endpoint_id AND prior.identity_id=decision.prior_identity_id
    AND prior.binding_version=confirmation.new_binding_version
  JOIN foundation.endpoint_bindings previous ON previous.id=confirmation.old_binding_id
    AND previous.endpoint_id=confirmation.old_endpoint_id AND previous.identity_id=decision.identity_id
    AND previous.binding_version=confirmation.old_binding_version
  JOIN foundation.endpoint_bindings resulting ON resulting.id=decision.continuation_binding_id
    AND resulting.endpoint_id=decision.endpoint_id AND resulting.identity_id=decision.identity_id
    AND resulting.binding_version::bigint=prior.binding_version::bigint+1
  WHERE decision.rule='B31' AND decision.outcome='CONTINUED' AND decision.reason='PRIOR_ACCOUNT_CONFIRMED'
    ${endpointFilter}
  UNION ALL
  SELECT chain.edge_id,chain.identity_id,chain.prior_identity_id,chain.endpoint_id,
    next.id,next.binding_version,next.state,next.revoke_reason
  FROM binding_chain chain
  JOIN replacements replacement ON replacement.old_binding_id=chain.binding_id
    AND replacement.identity_id=chain.identity_id AND replacement.endpoint_id=chain.endpoint_id
    AND replacement.reason=chain.revoke_reason
  JOIN foundation.endpoint_bindings next ON next.id=replacement.new_binding_id
    AND next.identity_id=chain.identity_id AND next.endpoint_id=chain.endpoint_id
    AND next.binding_version::bigint=chain.binding_version::bigint+1
  WHERE chain.state='REVOKED'
)`;
}
