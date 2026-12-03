import type { PoolClient } from 'pg';

/** SQL-only history predicate shared by S3 readiness and receipt reads. The
 * surrounding query supplies `e` (event) and `r` (exact joined receipt). This is
 * a structural check, not current call eligibility. Resolve the immutable
 * contact as of the event's version, not the request's current contact. */
export const REQUEST_PHONE_HISTORY_COMPLETE = `((e.actor_type<>'F' OR e.command NOT IN ('ChooseCallback','WithdrawPhonePermission','CancelRequest','CompleteChannelLink')
    OR EXISTS (SELECT FROM foundation.request_session_submits s
      JOIN foundation.request_events intake ON (intake.id,intake.request_id,intake.command)=(s.event_id,s.request_id,s.submit_command)
      JOIN foundation.request_command_receipts original ON (original.event_id,original.request_id,original.version,original.correlation_id,original.command)
        =(intake.id,intake.request_id,intake.resulting_version,intake.correlation_id,intake.command)
      WHERE s.request_id=e.request_id AND s.session_id=e.actor_session_id AND intake.actor_type='F'
        AND intake.actor_session_id=s.session_id AND intake.resulting_version=1
        AND original.resulting_status=intake.details->>'status')) AND (SELECT CASE expected.action
    WHEN 'NONE' THEN NOT EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=e.id)
    WHEN 'INVALID' THEN false
    ELSE EXISTS (SELECT FROM foundation.phone_permission_events p
      LEFT JOIN foundation.request_staff_evidence se ON se.id=p.staff_evidence_id AND se.request_id=p.request_id
      WHERE p.event_id=e.id AND p.request_id=e.request_id AND p.action=expected.action
        AND p.purpose='REQUEST_SERVICE_CALL'
        AND p.contact_revision_id=(SELECT c.id FROM foundation.request_contact_revisions c
          WHERE c.request_id=e.request_id AND c.revision<=e.resulting_version
            AND (e.command<>'ChooseCallback' OR c.revision<e.resulting_version) ORDER BY c.revision DESC LIMIT 1)
        AND NOT EXISTS (SELECT FROM foundation.requests q WHERE q.id=e.request_id AND q.row_version=e.resulting_version
          AND q.current_contact_revision_id IS DISTINCT FROM p.contact_revision_id)
        AND ((e.actor_type='F' AND p.staff_evidence_id IS NULL) OR
             (e.actor_type='STAFF' AND se.staff_id=e.actor_staff_id AND
             se.purpose=CASE p.action WHEN 'GIVEN' THEN 'PHONE_GIVE' ELSE 'PHONE_WITHDRAW' END))
        AND ((p.action='GIVEN' AND p.supersedes_given_id IS NULL) OR (p.action='REVOKED' AND EXISTS (
          SELECT FROM foundation.phone_permission_events g JOIN foundation.request_events origin ON origin.id=g.event_id
          WHERE g.id=p.supersedes_given_id AND g.action='GIVEN' AND g.purpose=p.purpose
            AND g.request_id=p.request_id AND g.contact_revision_id=p.contact_revision_id
            AND origin.resulting_version<e.resulting_version))))
    END FROM (SELECT CASE
      WHEN e.command IN ('CreateCallback','CreateRepair') THEN CASE
        WHEN ((e.command='CreateCallback' AND r.resulting_status='CALLBACK_REQUIRED')
          OR (e.command='CreateRepair' AND r.resulting_status='NEW' AND e.actor_type='STAFF')) AND EXISTS (
          SELECT FROM foundation.request_preference_revisions c WHERE c.request_id=e.request_id AND c.revision=1 AND c.contact_mode='PHONE')
          AND NOT EXISTS (SELECT FROM foundation.request_channel_choices ch WHERE ch.request_id=e.request_id)
          THEN 'GIVEN'
        WHEN e.command='CreateRepair' AND EXISTS (
          SELECT FROM foundation.request_preference_revisions c WHERE c.request_id=e.request_id AND c.revision=1 AND c.contact_mode='MESSENGER')
          AND EXISTS (SELECT FROM foundation.request_channel_choices ch WHERE ch.request_id=e.request_id AND
            ((r.resulting_status='WAITING_TELEGRAM_LINK' AND ch.provider='TG')
              OR (r.resulting_status='WAITING_CHANNEL_LINK' AND ch.provider IN ('VK','MAX'))))
          THEN 'NONE'
        ELSE 'INVALID' END
      WHEN e.command='ChooseCallback' THEN CASE WHEN e.actor_type='F' AND r.resulting_status='CALLBACK_REQUIRED'
        AND EXISTS (SELECT FROM foundation.request_session_submits s
          JOIN foundation.request_events intake ON (intake.id,intake.request_id)=(s.event_id,s.request_id)
          JOIN foundation.request_command_receipts first ON (first.event_id,first.request_id,first.version,first.correlation_id,first.command)
            =(intake.id,intake.request_id,intake.resulting_version,intake.correlation_id,intake.command)
          JOIN foundation.request_channel_choices ch ON ch.request_id=s.request_id
          JOIN foundation.request_preference_revisions initial ON initial.request_id=s.request_id AND initial.revision=1
          WHERE s.request_id=e.request_id AND s.session_id=e.actor_session_id AND s.submit_command='CreateRepair'
            AND intake.command='CreateRepair' AND intake.actor_type='F' AND intake.actor_session_id=s.session_id
            AND first.version=1 AND initial.contact_mode='MESSENGER'
            AND first.resulting_status=intake.details->>'status'
            AND ((first.resulting_status='WAITING_TELEGRAM_LINK' AND ch.provider='TG')
              OR (first.resulting_status='WAITING_CHANNEL_LINK' AND ch.provider IN ('VK','MAX'))))
        AND EXISTS (SELECT FROM foundation.request_events prior
          JOIN foundation.request_command_receipts p ON (p.event_id,p.request_id,p.version,p.correlation_id,p.command)
            =(prior.id,prior.request_id,prior.resulting_version,prior.correlation_id,prior.command)
          WHERE prior.request_id=e.request_id AND prior.resulting_version=e.resulting_version-1
            AND p.resulting_status=prior.details->>'status'
            AND p.resulting_status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK'))
        AND EXISTS (SELECT FROM foundation.request_preference_revisions next
          JOIN LATERAL (SELECT pr.contact_mode,pr.urgency,pr.preferred_windows
            FROM foundation.request_preference_revisions pr WHERE pr.request_id=e.request_id AND pr.revision<e.resulting_version
            ORDER BY pr.revision DESC LIMIT 1) prior ON true
          WHERE next.request_id=e.request_id AND next.revision=e.resulting_version AND next.contact_mode='PHONE'
            AND prior.contact_mode='MESSENGER' AND next.urgency IS NOT DISTINCT FROM prior.urgency
            AND next.preferred_windows IS NOT DISTINCT FROM prior.preferred_windows
            AND NOT EXISTS (SELECT FROM foundation.requests q WHERE q.id=e.request_id AND q.row_version=e.resulting_version
              AND (q.current_preference_revision_id IS DISTINCT FROM next.id OR q.type<>'REPAIR' OR q.status<>'CALLBACK_REQUIRED')))
        THEN 'GIVEN' ELSE 'INVALID' END
      WHEN e.command='WithdrawPhonePermission' THEN 'REVOKED'
      ELSE 'NONE' END AS action) expected))`;

export const REQUEST_CHANNEL_NO_PHONE = `NOT EXISTS (
  SELECT FROM foundation.phone_permission_events p WHERE p.event_id=e.id)`;

/**
 * Durable channel evidence. Legal revocation or a closed binding leaves the original
 * effect intact.
 *
 * TWO C commands are durable evidence of a channel chain and they are different facts:
 *
 *   * `CreateRepair` — the customer CREATED the request in `NEW`, at version 1, with no
 *     phone effect and no channel choice;
 *   * `BindPhoneRequestEndpoint` (P07-03b, D73) — the customer bound an endpoint to a
 *     request a manager created by phone. It is a `same → same` command: the status does
 *     NOT change and the version is NOT 1, so the creation predicate above can never
 *     describe it. Its own shape is proved by the origin it wrote, the proof it spent
 *     and the consumed invitation of that very event.
 *
 * The Bind branch is deliberately not "an origin that names this event exists". A
 * readiness or receipt read that accepted that would call a request complete while the
 * chain has no invitation, no confirmation and no tie between the proof and the
 * connection — and the history read trusts exactly those columns to decide access. So
 * the branch walks the ONE chain the origin names: the CONSUMED invitation spent by the
 * event on the origin's proof and endpoint, the CLIENT_CONFIRMED attestation of that
 * invitation on the contact revision the event produced, and the proof belonging to the
 * same connection and endpoint. The revision is resolved AS OF the event's version, not
 * from the request's current contact: a later contact change closes visibility without
 * rewriting this history.
 */
const CHANNEL_CREATE_HISTORY_COMPLETE = `((e.command='CreateRepair' AND r.resulting_status='NEW'
    AND e.resulting_version=1 AND ${REQUEST_CHANNEL_NO_PHONE}
    AND NOT EXISTS (SELECT FROM foundation.request_channel_choices ch WHERE ch.request_id=e.request_id)
    AND EXISTS (
      SELECT FROM foundation.request_channel_origins origin
      JOIN foundation.channel_proofs proof ON proof.id=origin.proof_id AND proof.state='CONSUMED'
        AND proof.consumed_by_request_id=origin.request_id AND proof.endpoint_id=origin.endpoint_id
        AND proof.connection_id=origin.connection_id
      JOIN foundation.consent_records consent ON consent.id=origin.consent_id AND consent.source='CHANNEL'
        AND consent.action='GIVEN' AND consent.purpose='REQUEST_PROCESSING'
        AND consent.channel_endpoint_id=origin.endpoint_id
      JOIN foundation.endpoint_bindings binding ON binding.id=origin.binding_id
        AND binding.endpoint_id=origin.endpoint_id AND binding.identity_id=origin.identity_id
      JOIN foundation.request_call_policies policy ON policy.request_id=origin.request_id AND policy.event_id=e.id
      WHERE origin.request_id=e.request_id AND origin.endpoint_id=e.actor_channel_endpoint_id
        AND origin.created_event_id IS NULL))
  OR (e.command='BindPhoneRequestEndpoint' AND ${REQUEST_CHANNEL_NO_PHONE}
    AND r.resulting_status NOT IN ('CLOSED','CANCELLED')
    AND EXISTS (
      SELECT FROM foundation.request_events prior
      JOIN foundation.request_command_receipts p ON (p.event_id,p.request_id,p.version,p.correlation_id,p.command)
        =(prior.id,prior.request_id,prior.resulting_version,prior.correlation_id,prior.command)
      WHERE prior.request_id=e.request_id AND prior.resulting_version=e.resulting_version-1
        AND p.resulting_status=prior.details->>'status'
        AND p.resulting_status=r.resulting_status)
    AND EXISTS (
      SELECT FROM foundation.request_channel_origins origin
      JOIN foundation.request_phone_link_challenges invitation
        ON invitation.request_id=origin.request_id
        AND invitation.state='CONSUMED'
        AND invitation.consumed_event_id=origin.created_event_id
        AND invitation.consumed_proof_id=origin.proof_id
        AND invitation.consumed_endpoint_id=origin.endpoint_id
      JOIN foundation.request_contact_attestations attestation
        ON attestation.request_id=origin.request_id
        AND attestation.invitation_id=invitation.id
        AND attestation.event_id=origin.created_event_id
        AND attestation.proof_id=origin.proof_id
        AND attestation.contact_revision_id=invitation.contact_revision_id
        AND attestation.state='CLIENT_CONFIRMED' AND attestation.source='CHANNEL'
      JOIN foundation.request_contact_revisions crev
        ON crev.id=attestation.contact_revision_id
        AND crev.request_id=origin.request_id
        AND crev.mode='PHONE'
      JOIN foundation.channel_proofs proof ON proof.id=origin.proof_id AND proof.state='CONSUMED'
        AND proof.consumed_by_request_id=origin.request_id AND proof.endpoint_id=origin.endpoint_id
        AND proof.connection_id=origin.connection_id
      JOIN foundation.consent_records consent ON consent.id=origin.consent_id AND consent.source='CHANNEL'
        AND consent.action='GIVEN' AND consent.purpose='REQUEST_PROCESSING'
        AND consent.channel_endpoint_id=origin.endpoint_id
      JOIN foundation.endpoint_bindings binding ON binding.id=origin.binding_id
        AND binding.endpoint_id=origin.endpoint_id AND binding.identity_id=origin.identity_id
      WHERE origin.request_id=e.request_id AND origin.endpoint_id=e.actor_channel_endpoint_id
        AND origin.created_event_id=e.id
        AND attestation.contact_revision_id=(SELECT c.id FROM foundation.request_contact_revisions c
          WHERE c.request_id=e.request_id AND c.revision<=e.resulting_version
          ORDER BY c.revision DESC LIMIT 1))))`;

const P07_NON_C_EFFECT_COMPLETE = `(
  (e.command<>'CompleteChannelLink' OR (
    e.actor_type='F' AND r.resulting_status='MANAGER_REVIEW'
    AND EXISTS (
      SELECT FROM foundation.request_events prior
      JOIN foundation.request_command_receipts p ON (p.event_id,p.request_id,p.version,p.correlation_id,p.command)
        =(prior.id,prior.request_id,prior.resulting_version,prior.correlation_id,prior.command)
      WHERE prior.request_id=e.request_id AND prior.resulting_version=e.resulting_version-1
        AND p.resulting_status=prior.details->>'status'
        AND p.resulting_status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK'))
    AND EXISTS (
      SELECT FROM foundation.channel_link_completions cmp
      JOIN foundation.channel_link_challenges ch ON ch.id=cmp.challenge_id
        AND ch.request_id=cmp.request_id AND ch.state='CONFIRMED'
        AND ch.consumed_event_id=cmp.event_id AND ch.session_id=e.actor_session_id
        AND ch.candidate_endpoint_id=cmp.endpoint_id AND ch.candidate_proof_id=cmp.proof_id
      JOIN foundation.request_channel_origins o ON o.request_id=cmp.request_id
        AND o.binding_id=cmp.binding_id AND o.endpoint_id=cmp.endpoint_id
        AND o.proof_id=cmp.proof_id AND o.consent_id=cmp.consent_id
        AND o.provider=ch.provider AND o.connection_id=ch.connection_id
        AND o.created_event_id IS NULL
      JOIN foundation.channel_proofs proof ON proof.id=o.proof_id AND proof.state='CONSUMED'
        AND proof.consumed_by_request_id=o.request_id AND proof.endpoint_id=o.endpoint_id
        AND proof.connection_id=o.connection_id AND proof.number_digest=ch.candidate_digest
      JOIN foundation.consent_records consent ON consent.id=o.consent_id AND consent.source='CHANNEL'
        AND consent.action='GIVEN' AND consent.purpose='REQUEST_PROCESSING'
        AND consent.channel_endpoint_id=o.endpoint_id
      JOIN foundation.endpoint_bindings binding ON binding.id=o.binding_id
        AND binding.endpoint_id=o.endpoint_id AND binding.identity_id=o.identity_id
      WHERE cmp.request_id=e.request_id AND cmp.event_id=e.id)))
  AND (e.command<>'ConfirmPhoneCallback' OR (
    e.actor_type='STAFF' AND r.resulting_status NOT IN ('CLOSED','CANCELLED')
    AND EXISTS (
      SELECT FROM foundation.request_events prior
      JOIN foundation.request_command_receipts p ON (p.event_id,p.request_id,p.version,p.correlation_id,p.command)
        =(prior.id,prior.request_id,prior.resulting_version,prior.correlation_id,prior.command)
      WHERE prior.request_id=e.request_id AND prior.resulting_version=e.resulting_version-1
        AND p.resulting_status=prior.details->>'status'
        AND p.resulting_status=r.resulting_status)
    AND EXISTS (
      SELECT FROM foundation.request_contact_attestations a
      JOIN foundation.request_contact_revisions c ON c.id=a.contact_revision_id
        AND c.request_id=a.request_id AND c.mode='PHONE'
      WHERE a.event_id=e.id AND a.request_id=e.request_id
        AND a.state='MANAGER_CONFIRMED_CALLBACK' AND a.source='STAFF'
        AND a.staff_id=e.actor_staff_id AND a.call_ref IS NOT NULL
        AND a.contact_revision_id=(SELECT c2.id FROM foundation.request_contact_revisions c2
          WHERE c2.request_id=e.request_id AND c2.revision<=e.resulting_version
          ORDER BY c2.revision DESC LIMIT 1))))
)`;

/** Requires aliases e/r. Use the channel branch only on an admitted P07 schema. */
export function requestEffectHistorySql(hasChannelRequests: boolean): string {
  return hasChannelRequests
    ? `CASE WHEN e.actor_type='C' THEN ${CHANNEL_CREATE_HISTORY_COMPLETE} ELSE (${REQUEST_PHONE_HISTORY_COMPLETE} AND ${P07_NON_C_EFFECT_COMPLETE}) END`
    : REQUEST_PHONE_HISTORY_COMPLETE;
}

/** Joined effect readiness on a known S3 or P07 client. The caller gates the physical
 * profile separately; the same predicate is usable inside a transaction before
 * its constraints have run, without relaxing checks or committing bad data. */
export async function requestEffectsHistoryComplete(client: Pick<PoolClient,'query'>, hasChannelRequests = false): Promise<boolean> {
  const { rows: [state] } = await client.query<{ complete: boolean }>(`SELECT
    NOT EXISTS (SELECT FROM foundation.requests q WHERE NOT EXISTS (
      SELECT FROM foundation.request_command_receipts r WHERE r.request_id=q.id AND r.version=q.row_version))
    AND NOT EXISTS (SELECT FROM foundation.request_events e
      LEFT JOIN foundation.request_command_receipts r ON (r.event_id,r.request_id,r.version,r.correlation_id,r.command)
        =(e.id,e.request_id,e.resulting_version,e.correlation_id,e.command)
      LEFT JOIN foundation.audit_logs a ON a.id=r.audit_id
      LEFT JOIN foundation.outbox_events o ON o.id=r.outbox_id
      WHERE NOT coalesce(r.resulting_status=e.details->>'status' AND a.operation=e.command
        AND a.correlation_id=e.correlation_id AND a.details->>'requestId'=e.request_id::text
        AND o.event_id=e.id AND o.event_type=CASE e.command WHEN 'CreateCallback' THEN 'REQUEST_CALLBACK_INTENT'
          WHEN 'ReadyForDispatch' THEN 'REQUEST_READY_FOR_ASSIGNMENT' ELSE 'REQUEST_EFFECT_RECORDED' END
        AND o.payload->>'requestId'=e.request_id::text
        AND o.payload->>'version'=e.resulting_version::text,false)
        OR NOT coalesce((${requestEffectHistorySql(hasChannelRequests)}),false)
        OR (e.command IN ('CreateCallback','CreateRepair') AND ((e.actor_type='F' AND NOT EXISTS (
          SELECT FROM foundation.request_session_submits s WHERE s.event_id=e.id AND s.request_id=e.request_id
            AND s.session_id=e.actor_session_id AND s.submit_command=e.command)) OR (e.actor_type='STAFF' AND NOT EXISTS (
          SELECT FROM foundation.request_staff_evidence s WHERE s.request_id=e.request_id AND s.staff_id=e.actor_staff_id
            AND s.purpose='MANUAL_INTAKE'))))) AS complete`);
  return state?.complete === true;
}
