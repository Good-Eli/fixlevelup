/**
 * P07 · the call policy is a fact of its own (docs/P07-CORE-CONTRACT.md §6.3).
 *
 * The rule has two conjuncts and they are deliberately separate:
 *
 * ```sql
 * -- callAllowed(request) = callAllowedSql(request) AND <livePhonePermission>
 * ```
 *
 * The second conjunct is the existing P05 predicate. The first is `mode` on
 * `request_call_policies`: an explicit `DO_NOT_CALL` wins over any permission,
 * because a permission says "you may call" and never "you must".
 *
 * 01a owns the rule and its SQL fragment; the consumers that compose the two
 * conjuncts (registry, search, card, dashboard) arrive in 01c together with
 * `readRequestBasis`. The fragment is deliberately NOT folded into the shared
 * `livePhonePermission`: that predicate also runs on the S3 snapshot, where
 * `foundation.request_call_policies` does not exist, and `docs/P07-01-CONTRACT.md`
 * §7.2 keeps `activeCallback` unchanged for exactly that reason.
 */
import type { PoolClient } from 'pg';
import { CHANNEL_RECEIPT_COMPLETE_SQL, REQUEST_RECEIPT_COMPLETE_SQL } from '../intake/effects.js';
import { deny } from '../intake/errors.js';
import type { StaffEvidence } from '../intake/basis.js';

/** The predicate alone: "this request has no explicit refusal". */
export function callAllowedSql(alias: string): string {
  return `coalesce((SELECT policy.mode FROM foundation.request_call_policies policy
    WHERE policy.request_id=${alias}.id),'UNSPECIFIED')='UNSPECIFIED'`;
}

export type CallPolicyMode = 'DO_NOT_CALL' | 'UNSPECIFIED';

/**
 * Total projection of a stored mode. A missing row and an unknown value both read
 * as `UNSPECIFIED` here — and `UNSPECIFIED` is still not a right to call: the
 * permission conjunct decides that.
 */
export function callPolicyModeOf(mode: string | null | undefined): CallPolicyMode {
  return mode === 'DO_NOT_CALL' ? 'DO_NOT_CALL' : 'UNSPECIFIED';
}

/**
 * Whether a call is allowed for a request, given its stored policy and whether a
 * live phone permission exists. Kept as one named function so the rule reads in one
 * place and the tests can state it without re-implementing it.
 */
export function callAllowed(mode: string | null | undefined, livePhonePermission: boolean): boolean {
  return callPolicyModeOf(mode) === 'UNSPECIFIED' && livePhonePermission;
}

/** Which of the three reviewed bases made this request visible (core §9.2). */
export type RequestBasisKind = 'FORM' | 'MANUAL' | 'CHANNEL';

/**
 * The channel branch of the visibility predicate (core §9.1, contract §7.1).
 *
 * It mirrors the FORM branch term for term, which is the point: a channel request is
 * visible under the SAME evidence standard as a web request — a consent that is
 * currently GIVEN, on the CURRENT document edition when `requireCurrentDocument`, and
 * a complete command receipt. The difference is only WHERE the evidence hangs: an
 * endpoint instead of a session, and a consumed proof that names this very request.
 *
 * The proof condition is what makes the branch un-forgeable: `consumed_by_request_id`
 * ties one platform event to one request, so a request cannot borrow another's proof.
 *
 * The `CreateRepair` conjunction is also the reason this branch is NOT the basis of a
 * phone request a client later bound to: `BindPhoneRequestEndpoint` writes an origin
 * whose creating event is not a C submission, so that origin never satisfies this
 * predicate (contract §4.5). The client door it opens is a separate access, not a basis.
 */
export function channelBasisSql(requireCurrentDocument: boolean): string {
  return `EXISTS (
    SELECT FROM foundation.request_channel_origins AS origin
    JOIN foundation.consent_records AS consent ON consent.id = origin.consent_id
    JOIN foundation.legal_documents AS document ON document.id = consent.document_id
    JOIN foundation.channel_proofs AS proof ON proof.id = origin.proof_id
    JOIN foundation.endpoint_bindings AS binding ON binding.id = origin.binding_id
    JOIN foundation.request_events AS e ON e.request_id = request.id AND e.actor_type = 'C'
      AND e.actor_channel_endpoint_id = origin.endpoint_id AND e.resulting_version = 1
      AND e.command = 'CreateRepair'
    JOIN foundation.request_command_receipts AS r ON r.event_id = e.id AND r.request_id = e.request_id
      AND r.version = e.resulting_version AND r.correlation_id = e.correlation_id AND r.command = e.command
      AND r.resulting_status = e.details->>'status' AND octet_length(r.fingerprint) = 32
      AND r.version <= request.row_version
    LEFT JOIN foundation.audit_logs AS a ON a.id = r.audit_id
    LEFT JOIN foundation.outbox_events AS o ON o.id = r.outbox_id
    WHERE origin.request_id = request.id
      AND proof.consumed_by_request_id = request.id AND proof.state = 'CONSUMED'
      -- The proof and binding identify the immutable origin. A customer's channel
      -- access can end independently of the staff processing consent.
      AND proof.endpoint_id = origin.endpoint_id AND proof.connection_id = origin.connection_id
      AND binding.endpoint_id = origin.endpoint_id
      AND binding.identity_id = origin.identity_id
      -- Exactly one call policy, as the write guard requires: the absence of a row is
      -- not a permission (D2), and two rows are an inconsistent aggregate.
      AND (SELECT count(*) FROM foundation.request_call_policies AS policy
        WHERE policy.request_id = request.id) = 1
      -- A channel intake carries no messenger choice row; one appearing later means
      -- the aggregate was rewritten by a path that does not exist.
      AND NOT EXISTS (SELECT FROM foundation.request_channel_choices AS choice
        WHERE choice.request_id = request.id)
      AND consent.purpose = 'REQUEST_PROCESSING' AND consent.action = 'GIVEN'
      AND consent.source = 'CHANNEL' AND consent.channel_endpoint_id = origin.endpoint_id
      AND document.purpose = 'REQUEST_PROCESSING' AND document.kind = 'CONSENT_FORM'
      ${requireCurrentDocument ? 'AND document.current_version_id = consent.document_version_id' : ''}
      AND NOT EXISTS (SELECT FROM foundation.consent_records AS revoked WHERE revoked.supersedes_id = consent.id)
      AND NOT EXISTS (
        SELECT FROM foundation.restore_unresolved_scopes AS u
         WHERE u.scope_kind = 'CONSENT' AND u.scope_id = consent.id
      )
      AND ${CHANNEL_RECEIPT_COMPLETE_SQL}
  )`;
}

/**
 * The FORM branch of the visibility predicate, unchanged from P05.
 *
 * It lives here now only so the two branches read side by side and a reader can see
 * that the channel branch mirrors it; `registry/store.ts` composes the two.
 */
export function formBasisSql(requireCurrentDocument: boolean): string {
  return `EXISTS (
    SELECT FROM foundation.consent_records AS consent
    JOIN foundation.legal_documents AS document ON document.id = consent.document_id
    JOIN foundation.request_events AS e ON e.id = submit.event_id AND e.request_id = submit.request_id
      AND e.command = submit.submit_command AND e.principal = 'F:' || submit.session_id::text AND e.resulting_version = 1
    JOIN foundation.request_command_receipts AS r ON r.event_id = e.id AND r.request_id = e.request_id
      AND r.version = e.resulting_version AND r.correlation_id = e.correlation_id AND r.command = e.command
      AND r.resulting_status = e.details->>'status' AND octet_length(r.fingerprint) = 32 AND r.version <= request.row_version
    LEFT JOIN foundation.audit_logs AS a ON a.id = r.audit_id
    LEFT JOIN foundation.outbox_events AS o ON o.id = r.outbox_id
    WHERE consent.session_id = submit.session_id AND consent.id = submit.consent_id
      AND consent.document_id = submit.document_id AND consent.document_version_id = submit.document_version_id
      AND consent.purpose = 'REQUEST_PROCESSING' AND consent.action = 'GIVEN' AND consent.source = 'FORM'
      AND document.purpose = 'REQUEST_PROCESSING' AND document.kind = 'CONSENT_FORM'
      ${requireCurrentDocument ? 'AND document.current_version_id = consent.document_version_id' : ''}
      AND NOT EXISTS (SELECT FROM foundation.consent_records AS revoked WHERE revoked.supersedes_id = consent.id)
      AND ${REQUEST_RECEIPT_COMPLETE_SQL}
  )`;
}

/** The MANUAL branch, unchanged from P05: a live reviewed intake procedure. */
export const MANUAL_BASIS_SQL = `(submit.request_id IS NULL AND manual.valid_until > statement_timestamp())`;

/**
 * The one visibility predicate every CRM read uses (core §9.2, contract §7.1).
 *
 * Three branches, one question: "may this request be seen at all?" Keeping them in one
 * function is what prevents the drift the contract describes — two predicates named
 * `formBasis`/`manualBasis` silently disagreeing about which requests exist.
 */
export function requestBasisSql(requireCurrentDocument: boolean, hasChannelRequests: boolean): string {
  return `(${formBasisSql(requireCurrentDocument)} OR ${MANUAL_BASIS_SQL}`
    + `${hasChannelRequests ? ` OR ${channelBasisSql(requireCurrentDocument)}` : ''})`;
}

/** Which base made a request visible, as the readers need it. */
export type RequestBasis =
  | { readonly kind: 'FORM'; readonly sessionId: string; readonly consentId: string;
    readonly documentVersionId: string }
  | { readonly kind: 'MANUAL'; readonly evidence: StaffEvidence }
  | { readonly kind: 'CHANNEL'; readonly identityId: string; readonly consentId: string; readonly proofId: string };

/**
 * Reads the basis of ONE request, or refuses.
 *
 * The branches are tried in a FIXED order — FORM, then MANUAL, then CHANNEL — and the
 * first match wins, so a request that somehow satisfies two of them reports the same
 * kind on every call. A request that satisfies none is `NOT_FOUND`, never a
 * distinguishable "exists but hidden", which would be the oracle D9 forbids.
 *
 * Each branch is its own query against its own evidence, rather than one UNION with a
 * priority column: the three branches read different tables, and a single statement
 * would have to join all of them for every request.
 */
export async function readRequestBasis(client: PoolClient, requestId: string,
  requireCurrentDocument: boolean, hasChannelRequests = false): Promise<RequestBasis> {
  const form = await client.query<{ session_id: string; consent_id: string; document_version_id: string }>(
    `SELECT submit.session_id, submit.consent_id, submit.document_version_id
      FROM foundation.requests AS request
      LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
      WHERE request.id = $1 AND ${formBasisSql(requireCurrentDocument)}`, [requestId]);
  const formRow = form.rows[0];
  if (formRow) {
    return { kind: 'FORM', sessionId: formRow.session_id, consentId: formRow.consent_id,
      documentVersionId: formRow.document_version_id };
  }
  const manual = await client.query<{ id: string; procedure_revision: string; valid_until: Date }>(
    `SELECT manual.id, manual.procedure_revision, manual.valid_until
      FROM foundation.requests AS request
      LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
      LEFT JOIN foundation.request_staff_evidence AS manual
        ON manual.request_id = request.id AND manual.purpose = 'MANUAL_INTAKE'
      WHERE request.id = $1 AND ${MANUAL_BASIS_SQL}`, [requestId]);
  const manualRow = manual.rows[0];
  if (manualRow) {
    return { kind: 'MANUAL', evidence: { id: manualRow.id, procedureRevision: manualRow.procedure_revision,
      validUntil: manualRow.valid_until } };
  }
  if (!hasChannelRequests) { return deny('NOT_FOUND'); }
  const channel = await client.query<{ identity_id: string; consent_id: string; proof_id: string }>(
    `SELECT origin.identity_id, origin.consent_id, origin.proof_id
      FROM foundation.requests AS request
      LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
      LEFT JOIN foundation.request_staff_evidence AS manual
        ON manual.request_id = request.id AND manual.purpose = 'MANUAL_INTAKE'
      LEFT JOIN foundation.request_channel_origins AS origin ON origin.request_id = request.id
      WHERE request.id = $1 AND ${channelBasisSql(requireCurrentDocument)}`, [requestId]);
  const channelRow = channel.rows[0];
  if (channelRow) {
    return { kind: 'CHANNEL', identityId: channelRow.identity_id, consentId: channelRow.consent_id,
      proofId: channelRow.proof_id };
  }
  return deny('NOT_FOUND');
}
