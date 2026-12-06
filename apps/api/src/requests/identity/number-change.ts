import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { sealManagedPayload } from '../crypto/payload-cipher.js';
import { allocateBindingVersion, recordProof, requireProof } from '../intake/channel.js';
import type { ResolvedNumber } from '../intake/channel.js';
import { deny } from '../intake/errors.js';
import {
  activeBindingOf, channelActorScope, decisionClock, findCommandResult, fingerprintMatches,
  journalFingerprint, journalKey, lockCommandKey, lockContinuationConnection, lockContinuationEndpoint,
  lockContinuationNumber, lockIdentityKeys, recordCommandResult, recordContinuation, recordRevocationFence,
  reissueRecorded, revokeOpenIntakeDrafts,
} from './continuation.js';
import type { ActiveBinding, ChannelClaim, CommandOperation, ContinuationPorts, PreparedRevocationFence,
  StoredCommandResult } from './continuation.js';

export interface ReplaceNumberInput {
  readonly expectedBindingVersion: number;
  readonly newClaim: ChannelClaim;
  readonly key: string;
  /** Optional assertion, never a source of authority. */
  readonly identityId?: string;
  readonly preparedFences?: readonly PreparedRevocationFence[];
}

export interface ReplaceNumberResult {
  readonly identityId: string;
  readonly oldNumberId: string | null;
  readonly newNumberId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly changedAt: string;
}

/**
 * The three answers of the MAX `CROSS_CHANNEL_CONSENT` screen (`D19`/`D24`, §4.2).
 *
 * `DECLINED` is the "оставить только в MAX" choice: it versions the binding into
 * `LOCAL_ONLY` WITHOUT any legal document or `consent_records` row, so it is neither a
 * `GIVEN` nor a `REVOKED` consent event.
 */
export type CrossChannelConsentAction = 'GIVEN' | 'REVOKED' | 'DECLINED';

export type ChangeCrossChannelConsentInput = {
  readonly expectedBindingVersion: number;
  readonly evidenceRef: string;
  readonly key: string;
  readonly preparedFences?: readonly PreparedRevocationFence[];
} & (
  | { readonly action: 'GIVEN'; readonly claim: ChannelClaim; readonly documentVersionId: string }
  | { readonly action: 'REVOKED'; readonly context: P07ChannelContext }
  | { readonly action: 'DECLINED'; readonly context: P07ChannelContext }
);

export type NumberChangePorts = Pick<
  ContinuationPorts,
  'ring' | 'keySlots' | 'ownership' | 'revocationJournal' | 'revocationGate' | 'onRevocationPrepared'
>;

type NumberKey = Pick<ResolvedNumber, 'digest' | 'keyId'>;
interface LockedPeriod {
  readonly id: string;
  readonly number_digest: Buffer;
}
interface NumberAnchor {
  readonly period_id: string | null;
  readonly isolation_id: string | null;
  readonly digest: Buffer | null;
  readonly digest_key_id: string | null;
  /** Exact precision for comparison against proof issuance in PostgreSQL. */
  readonly started_at: string | null;
}

// Initial lookup is only a lock hint: it does not authorize an operation. The
// identity's old number can change through a *different* endpoint for that identity.
async function prospectiveNumber(client: PoolClient, context: P07ChannelContext): Promise<NumberKey | undefined> {
  const { rows: [row] } = await client.query<{ digest: Buffer; key_id: string | null }>(`
    WITH RECURSIVE binding_lineage(binding_id, depth) AS (
      SELECT active.id, 0
        FROM foundation.channel_endpoints endpoint
        JOIN foundation.endpoint_bindings active ON active.endpoint_id=endpoint.id AND active.state='ACTIVE'
       WHERE endpoint.connection_id=$1 AND endpoint.subject=$2
      UNION ALL
      SELECT change.old_binding_id, lineage.depth + 1
        FROM foundation.channel_binding_consent_changes change
        JOIN binding_lineage lineage ON lineage.binding_id=change.new_binding_id
        JOIN foundation.endpoint_bindings previous
          ON previous.id=change.old_binding_id
         AND previous.endpoint_id=change.endpoint_id
         AND previous.identity_id=change.identity_id
         AND previous.state='REVOKED'
         AND previous.revoke_reason='CONSENT_CHANGED'
       WHERE lineage.depth < 32
    )
    SELECT coalesce(period.number_digest, isolation.number_digest) AS digest, period.digest_key_id AS key_id
    FROM foundation.channel_endpoints endpoint
    JOIN foundation.endpoint_bindings binding ON binding.endpoint_id=endpoint.id AND binding.state='ACTIVE'
    LEFT JOIN foundation.phone_identity_numbers period ON period.identity_id=binding.identity_id AND period.valid_to IS NULL
    LEFT JOIN foundation.identity_continuations isolation ON isolation.endpoint_id=endpoint.id
      AND isolation.created_identity_id=binding.identity_id AND isolation.outcome='ISOLATED'
      AND isolation.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage)
    WHERE endpoint.connection_id=$1 AND endpoint.subject=$2`, [context.connectionId, context.subject]);
  return row?.digest ? { digest: row.digest, keyId: row.key_id ?? '' } : undefined;
}

async function lockBindingScope(client: PoolClient, context: P07ChannelContext, proposed?: ResolvedNumber) {
  const old = await prospectiveNumber(client, context);
  const numbers = [old, proposed].filter((number): number is NumberKey => number !== undefined);
  numbers.sort((a, b) => Buffer.compare(a.digest, b.digest));
  let previous: Buffer | undefined;
  for (const number of numbers) {
    if (!previous?.equals(number.digest)) {
      // The lock key is only the digest; plaintext is neither needed nor read for the old one.
      await lockContinuationNumber(client, { ...number, e164: '' });
      previous = number.digest;
    }
  }
  await lockContinuationEndpoint(client, context);
  const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(`
    SELECT id,state FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR SHARE`,
  [context.connectionId, context.subject]);
  if (!endpoint || endpoint.state !== 'ACTIVE') { return deny('BINDING_REVOKED'); }
  const { rows: periods } = await client.query<LockedPeriod>(`
    SELECT id,number_digest FROM foundation.phone_identity_numbers
    WHERE valid_to IS NULL AND number_digest=ANY($1::bytea[]) ORDER BY id FOR UPDATE`,
  [numbers.map((number) => number.digest)]);
  const binding = await activeBindingOf(client, endpoint.id);
  if (!binding) { return deny('BINDING_REVOKED'); }
  // 04 §3.3 step 5: serialize with group membership/settings/consent mutations.
  await lockIdentityKeys(client, [binding.identityId]);
  return { endpointId: endpoint.id, binding, numbers, periods };
}

/**
 * The ACTIVE anchor of the binding: its open ownership period or, for an isolated
 * history, the immutable `ISOLATED` decision that created this binding's lineage.
 *
 * `started_at` is the strict instant an ordinary proof must be issued after. It is
 * deliberately NOT the comparison for the FIRST cross-channel consent of a MAX binding
 * (`binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'`): `continueHistory`
 * (`NEW_HISTORY`) stamps `period.valid_from = clock_timestamp()` a few milliseconds
 * AFTER the platform `proof.issuedAt`, so that comparison would refuse the very proof
 * that established the binding (`AC-P1-1`, see `acceptProof`).
 *
 * The isolation branch walks the inline `channel_binding_consent_changes` lineage: a
 * `CONSENT_CHANGED` successor of the isolated binding is still the same isolated
 * history, so the decision that created the root binding remains the anchor.
 */
async function numberAnchorOf(client: PoolClient, endpointId: string, binding: ActiveBinding,
  lockedNumbers: readonly NumberKey[], lockedPeriods: readonly LockedPeriod[]): Promise<NumberAnchor> {
  const { rows: [row] } = await client.query<NumberAnchor>(`
    WITH RECURSIVE binding_lineage(binding_id, depth) AS (
      SELECT $2::uuid, 0
      UNION ALL
      SELECT change.old_binding_id, lineage.depth + 1
        FROM foundation.channel_binding_consent_changes change
        JOIN binding_lineage lineage ON lineage.binding_id=change.new_binding_id
        JOIN foundation.endpoint_bindings previous
          ON previous.id=change.old_binding_id
         AND previous.endpoint_id=change.endpoint_id
         AND previous.identity_id=change.identity_id
         AND previous.state='REVOKED'
         AND previous.revoke_reason='CONSENT_CHANGED'
       WHERE lineage.depth < 32
    )
    SELECT period.id AS period_id, CASE WHEN period.id IS NULL THEN isolation.id END AS isolation_id,
      coalesce(period.number_digest, isolation.number_digest) AS digest, period.digest_key_id AS digest_key_id,
      greatest(binding.bound_at, coalesce(period.valid_from, isolation.decided_at))::text AS started_at
    FROM foundation.endpoint_bindings binding
    LEFT JOIN foundation.phone_identity_numbers period ON period.identity_id=binding.identity_id AND period.valid_to IS NULL
    LEFT JOIN foundation.identity_continuations isolation ON isolation.endpoint_id=binding.endpoint_id
      AND isolation.created_identity_id=binding.identity_id AND isolation.outcome='ISOLATED'
      AND isolation.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage)
    WHERE binding.endpoint_id=$1 AND binding.id=$2`, [endpointId, binding.id]);
  if (!row || !row.started_at || !row.digest || (row.period_id === null && row.isolation_id === null)
    || (row.period_id !== null && !lockedPeriods.some((period) => period.id === row.period_id))
    || !lockedNumbers.some((number) => row.digest?.equals(number.digest))) {
    return deny('PRECONDITION_FAILED');
  }
  return row;
}

async function openCommand(client: PoolClient, ports: Pick<NumberChangePorts, 'ring'>, operation: CommandOperation,
  context: P07ChannelContext, key: string, intent: Readonly<Record<string, unknown>>) {
  const actorScope = channelActorScope(context.connectionId, context.subject);
  const { keyDigest } = journalKey(ports.ring, operation, actorScope, key);
  await lockCommandKey(client, operation, actorScope, key);
  const stored = await findCommandResult(client, operation, actorScope, keyDigest);
  if (stored && !fingerprintMatches(ports.ring, operation, actorScope, stored.fingerprintKeyId, intent, stored.fingerprint)) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
  return { stored, journal: { operation, actorScope, keyDigest,
    ...journalFingerprint(ports.ring, operation, actorScope, intent) } };
}

/**
 * §4.2 (`D19`/`D24`, `AC-P1-1`): the acceptance facts of the FIRST cross-channel consent
 * of a MAX binding, which the ordinary `proof.issuedAt >= anchor.started_at` comparison
 * cannot judge.
 *
 * The proof that established the binding (`NEW_HISTORY`, `binding.version === 1`) was
 * issued BEFORE PostgreSQL stamped `period.valid_from` / `binding.bound_at`, so the
 * strict instant comparison would answer a false `409 CHANNEL_PROOF_STALE` for the very
 * proof the customer is now consenting with. What makes it usable instead is that it is
 * the LIVE, UNSPENT proof of the ACTIVE anchor:
 *   * its admission window is still open (`validUntil > now`, `fresh = true`);
 *   * it names THIS connection, endpoint, payload and the anchor's number digest;
 *   * it is not spent in `number_action_proof_uses` or `channel_proof_consumptions`;
 *   * no later CLOSED period of this identity superseded the anchor after the proof was
 *     issued (`valid_to > proof.issuedAt`).
 */
const PRIMARY_CONSENT_PROOF_SQL = `
  SELECT
    $1::timestamptz > pg_catalog.clock_timestamp() AS admission_live,
    EXISTS (SELECT 1 FROM foundation.channel_proofs proof
             WHERE proof.id=$2::uuid AND proof.connection_id=$3::uuid AND proof.endpoint_id=$4::uuid
               AND proof.payload_sha256=$5 AND proof.number_digest=$6 AND proof.issued_at=$7::timestamptz)
      AS proof_matches,
    (($8::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM foundation.phone_identity_numbers period
         WHERE period.id=$8::uuid AND period.identity_id=$9::uuid AND period.valid_to IS NULL
           AND period.number_digest=$6))
     OR ($8::uuid IS NULL AND $10::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM foundation.identity_continuations decision
         WHERE decision.id=$10::uuid AND decision.outcome='ISOLATED'
           AND decision.isolated_binding_id=$11::uuid AND decision.endpoint_id=$4::uuid
           AND decision.number_digest=$6)))
      AS anchor_matches,
    NOT EXISTS (SELECT FROM foundation.number_action_proof_uses used WHERE used.proof_id=$2::uuid)
      AS uses_clear,
    NOT EXISTS (SELECT FROM foundation.channel_proof_consumptions consumed WHERE consumed.proof_id=$2::uuid)
      AS consumptions_clear,
    NOT EXISTS (SELECT FROM foundation.phone_identity_numbers closed
                 WHERE closed.identity_id=$9::uuid AND closed.valid_to IS NOT NULL
                   AND closed.valid_to > $7::timestamptz)
      AS no_later_closed`;

async function acceptProof(client: PoolClient, endpointId: string, claim: ChannelClaim,
  number: ResolvedNumber, anchor: NumberAnchor, binding: ActiveBinding): Promise<string> {
  const { proof, context } = claim;
  // `binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'` is exactly the first
  // cross-channel consent of a MAX binding: its anchor was stamped after this proof.
  const primaryConsent = binding.version === 1 && binding.mode === 'CONSENT_REQUIRED';
  if (!primaryConsent) {
    const { rows: [admission] } = await client.query<{ after_anchor: boolean }>(`
      SELECT $1::timestamptz >= $2::timestamptz AS after_anchor`, [proof.issuedAt, anchor.started_at]);
    if (!admission?.after_anchor) { return deny('CHANNEL_PROOF_STALE'); }
  }
  const proofRow = await recordProof(client, { id: randomUUID(), connectionId: context.connectionId, endpointId,
    method: proof.method, senderLinkKind: proof.senderLink.kind, number, payloadSha256: proof.payloadSha256,
    issuedAt: proof.issuedAt, receivedAt: proof.admission.receivedAt, validUntil: proof.admission.validUntil });
  const { rows: [proofState] } = await client.query<{ fresh_for_number: boolean; used: boolean }>(`
    SELECT proof.state='FRESH' AND proof.number_digest=$2 AND proof.issued_at=$3::timestamptz
      AND proof.method=$4 AND proof.sender_link_kind=$5 AS fresh_for_number,
      (EXISTS (SELECT FROM foundation.number_action_proof_uses used WHERE used.proof_id=proof.id)
       OR EXISTS (SELECT FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id=proof.id)) AS used
    FROM foundation.channel_proofs proof WHERE proof.id=$1 FOR UPDATE OF proof`,
  [proofRow.id, number.digest, proof.issuedAt, proof.method, proof.senderLink.kind]);
  if (!proofState?.fresh_for_number || proofState.used) { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (primaryConsent) {
    if (!proof.admission.fresh) { return deny('CHANNEL_PROOF_STALE'); }
    const { rows: [primary] } = await client.query<{ admission_live: boolean; proof_matches: boolean;
      anchor_matches: boolean; uses_clear: boolean; consumptions_clear: boolean;
      no_later_closed: boolean }>(PRIMARY_CONSENT_PROOF_SQL, [proof.admission.validUntil, proofRow.id,
      context.connectionId, endpointId, proof.payloadSha256, number.digest, proof.issuedAt,
      anchor.period_id, binding.identityId, anchor.isolation_id, binding.id]);
    if (!primary?.admission_live || !primary.proof_matches || !primary.anchor_matches
      || !primary.uses_clear || !primary.consumptions_clear || !primary.no_later_closed) {
      return deny('CHANNEL_PROOF_STALE');
    }
  }
  return proofRow.id;
}

interface BindingMode {
  readonly mode: ActiveBinding['mode'];
  readonly basis: 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT' | null;
  readonly consentId: string | null;
}

const localOnly: BindingMode = { mode: 'LOCAL_ONLY', basis: null, consentId: null };
const consentRequired: BindingMode = { mode: 'CONSENT_REQUIRED', basis: null, consentId: null };
const consentGiven = (consentId: string): BindingMode => ({ mode: 'ALLOWED', basis: 'CUSTOMER_CONSENT', consentId });

async function successorOf(client: PoolClient, endpointId: string, binding: ActiveBinding, mode: BindingMode,
  reason: 'NUMBER_CHANGED' | 'CONSENT_CHANGED'): Promise<{ readonly id: string; readonly version: number }> {
  const revoked = await client.query(`UPDATE foundation.endpoint_bindings
    SET state='REVOKED',revoke_reason=$2 WHERE id=$1 AND state='ACTIVE'`, [binding.id, reason]);
  if (revoked.rowCount !== 1) { return deny('PRECONDITION_FAILED'); }
  await revokeOpenIntakeDrafts(client, binding.id);
  const id = randomUUID();
  const nextVersion = await allocateBindingVersion(client, endpointId);
  await client.query(`INSERT INTO foundation.endpoint_bindings
    (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis,cross_channel_consent_id)
    VALUES ($1,$2,$3,$4,'ACTIVE',$5,$6,$7)`,
  [id, endpointId, binding.identityId, nextVersion, mode.mode, mode.basis, mode.consentId]);
  return { id, version: nextVersion };
}

async function crossChannelDocument(client: PoolClient, exclusive: boolean) {
  const { rows: [document] } = await client.query<{ id: string; current_version_id: string | null }>(`
    SELECT id,current_version_id FROM foundation.legal_documents WHERE purpose='CROSS_CHANNEL_IDENTITY'
      AND kind='CONSENT_FORM' FOR ${exclusive ? 'UPDATE' : 'SHARE'}`);
  return document;
}

async function liveConsentOf(client: PoolClient, endpointId: string, documentId: string,
  documentVersionId: string | null, currentOnly: boolean): Promise<string | undefined> {
  const { rows: [consent] } = await client.query<{ id: string }>(`
    SELECT consent.id FROM foundation.consent_records consent
    WHERE consent.channel_endpoint_id=$1 AND consent.document_id=$2
      AND (NOT $4::boolean OR consent.document_version_id=$3) AND consent.action='GIVEN'
      AND consent.source='CHANNEL' AND consent.purpose='CROSS_CHANNEL_IDENTITY'
      AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id=consent.id)
    ORDER BY (consent.document_version_id=$3) DESC,consent.occurred_at DESC,consent.id DESC LIMIT 1`,
  [endpointId, documentId, documentVersionId, currentOnly]);
  return consent?.id;
}

async function replacementMode(client: PoolClient, provider: P07Provider, endpointId: string): Promise<BindingMode> {
  if (provider === 'TG') { return { mode: 'ALLOWED', basis: 'PLATFORM_UNRESTRICTED', consentId: null }; }
  if (provider === 'MAX') {
    const document = await crossChannelDocument(client, false);
    if (document?.current_version_id) {
      const consentId = await liveConsentOf(client, endpointId, document.id, document.current_version_id, true);
      if (consentId) { return consentGiven(consentId); }
    }
  }
  return localOnly;
}

async function openReplacementPeriod(client: PoolClient, ports: NumberChangePorts, identityId: string,
  number: ResolvedNumber, validFrom: string): Promise<string> {
  const id = randomUUID();
  const plaintext = Buffer.from(JSON.stringify({ number: number.e164 }), 'utf8');
  try {
    const ref = { environment: ports.keySlots.environment, requestId: identityId, cellId: id,
      kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, ports.ring, plaintext);
    await ports.keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    const inserted = await client.query(`INSERT INTO foundation.phone_identity_numbers
      (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context,valid_from)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [id, identityId, number.digest, number.keyId, sealed.keyId, sealed.nonce, sealed.ciphertext,
      sealed.authTag, sealed.aadContext, validFrom]);
    if (inserted.rowCount !== 1) { return deny('IDENTITY_CONFLICT'); }
    return id;
  } finally { plaintext.fill(0); }
}

/** Г3 (§5): client is in a caller-owned transaction; all SQL effects roll back together. */
export async function replaceNumber(client: PoolClient, ports: NumberChangePorts,
  input: ReplaceNumberInput): Promise<ReplaceNumberResult> {
  const { context, proof } = input.newClaim;
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const connection = await lockContinuationConnection(client, context);
  /*
   * §4.3 (`MAX-02`, `MAX-P1-2`): a MAX account physically cannot change the phone of an
   * existing account, so Г3 is refused here as a domain rule — not only hidden in the UI.
   * The refusal is the same neutral `409 IDENTITY_CONFLICT` the resolver uses, so the
   * call cannot be used to probe another number's ownership.
   */
  if (connection.provider === 'MAX') { return deny('IDENTITY_CONFLICT'); }
  const number = requireProof(ports.ring, context, proof);
  const { endpointId, binding, numbers, periods } = await lockBindingScope(client, context, number);
  if (ports.revocationGate) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', binding.id, 'BINDING_REVOKED');
  }
  if (input.identityId !== undefined && input.identityId !== binding.identityId) { return deny('IDENTITY_CONFLICT'); }
  const { stored, journal } = await openCommand(client, ports, 'REPLACE_NUMBER', context, input.key,
    { expectedBindingVersion: input.expectedBindingVersion, numberDigest: number.digest.toString('hex'), digestKeyId: number.keyId });
  if (stored) {
    const { rows: [change] } = await client.query<{ old_number_id: string | null; new_number_id: string; changed_at: string }>(`
      SELECT change.old_number_id,change.new_number_id,
        to_char(change.changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
      FROM foundation.identity_number_changes change
      JOIN foundation.phone_identity_numbers period ON period.id=change.new_number_id AND period.identity_id=change.identity_id
      WHERE change.id=$1 AND change.endpoint_id=$2 AND change.identity_id=$3 AND change.new_binding_id=$4
        AND period.valid_to IS NULL AND period.number_digest=$5 AND period.digest_key_id=$6`,
    [stored.resultId, endpointId, binding.identityId, binding.id, number.digest, number.keyId]);
    if (stored.resultBindingId !== binding.id || !change) { return deny('BINDING_REVOKED'); }
    return { identityId: binding.identityId, oldNumberId: change.old_number_id, newNumberId: change.new_number_id,
      bindingId: binding.id, bindingVersion: binding.version, changedAt: change.changed_at };
  }
  if (binding.version !== input.expectedBindingVersion) { return deny('PRECONDITION_FAILED'); }
  const anchor = await numberAnchorOf(client, endpointId, binding, numbers, periods);
  if (ports.revocationGate && anchor.period_id !== null) {
    await ports.revocationGate.assertScopeResolved(client, 'NUMBER', anchor.period_id, 'NOT_FOUND');
  }
  if (anchor.digest?.equals(number.digest)) { return deny('IDENTITY_CONFLICT'); } // Same number is Б1, not Г3.
  const occupied = periods.some((period) => period.number_digest.equals(number.digest));
  const ownership = await ports.ownership?.resolve(client, { number, endpointId });
  if (occupied || ownership?.kind === 'AMBIGUOUS' || (ownership && ownership.identityId !== binding.identityId)
    || await reissueRecorded(client, number)) { return deny('IDENTITY_CONFLICT'); }
  const proofId = await acceptProof(client, endpointId, input.newClaim, number, anchor, binding);
  const mode = await replacementMode(client, connection.provider, endpointId);
  const t0 = await decisionClock(client);

  await recordRevocationFence(client, ports, input.preparedFences, {
    scopeKind: 'BINDING',
    scopeId: binding.id,
    fenceKind: 'REVOKED',
    fenceValue: 'NUMBER_REPLACED',
  });
  if (anchor.period_id !== null) {
    await recordRevocationFence(client, ports, input.preparedFences, {
      scopeKind: 'NUMBER',
      scopeId: anchor.period_id,
      fenceKind: 'NUMBER_REPLACED',
      fenceValue: 'SUPERSEDED',
    });
    const closed = await client.query(`UPDATE foundation.phone_identity_numbers
      SET valid_to=$3,ended_reason='SUPERSEDED' WHERE id=$1 AND identity_id=$2 AND valid_to IS NULL`,
    [anchor.period_id, binding.identityId, t0]);
    if (closed.rowCount !== 1) { return deny('PRECONDITION_FAILED'); }
  }
  const newNumberId = await openReplacementPeriod(client, ports, binding.identityId, number, t0);
  const successor = await successorOf(client, endpointId, binding, mode, 'NUMBER_CHANGED');
  const changeId = randomUUID();
  await client.query(`INSERT INTO foundation.identity_number_changes
    (id,identity_id,endpoint_id,old_number_id,old_isolation_decision_id,new_number_id,old_binding_id,new_binding_id,proof_id,changed_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [changeId, binding.identityId, endpointId, anchor.period_id, anchor.isolation_id, newNumberId, binding.id, successor.id, proofId, t0]);
  await recordContinuation(client, { endpointId, proofId, number, rule: 'G3', outcome: 'CONTINUED', reason: 'NUMBER_CHANGED',
    identityId: binding.identityId, createdIdentityId: null, priorIdentityId: null,
    isolatedBindingId: null, continuationBindingId: null, decidedAt: t0 });
  const spent = await client.query(`INSERT INTO foundation.number_action_proof_uses (proof_id,number_change_id)
    VALUES ($1,$2) ON CONFLICT (proof_id) DO NOTHING`, [proofId, changeId]);
  if (spent.rowCount !== 1) { return deny('CHANNEL_PROOF_REQUIRED'); }
  await recordCommandResult(client, { ...journal, outcome: 'REPLACED', resultId: changeId, resultBindingId: successor.id });
  return { identityId: binding.identityId, oldNumberId: anchor.period_id, newNumberId,
    bindingId: successor.id, bindingVersion: successor.version, changedAt: t0 };
}

/**
 * Whether migration `044` added `channel_binding_consent_changes.action` to THIS database.
 *
 * The column is the only carrier of a `'DECLINED'` edge (whose `consent_id` is `NULL`).
 * Probing it keeps the pre-`044` database fixtures (`stopBefore: 037 / 040`) green: on
 * those schemas `'GIVEN'`/`'REVOKED'` write exactly the original three-value shape, and a
 * `'DECLINED'` command (a MAX-only flow that cannot exist before `044`) is `NOT_READY`
 * instead of an SQL error.
 */
async function consentChangeActionColumn(client: PoolClient): Promise<boolean> {
  const { rows: [row] } = await client.query<{ present: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute attribute
        JOIN pg_catalog.pg_class relation ON relation.oid = attribute.attrelid
        JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'foundation' AND relation.relname = 'channel_binding_consent_changes'
         AND attribute.attname = 'action' AND NOT attribute.attisdropped) AS present`);
  return row?.present === true;
}

/**
 * §3.7 replay of a `'DECLINED'` command.
 *
 * Its `result_id` is the immutable `channel_binding_consent_changes` row — or the binding
 * id itself for the idempotent `LOCAL_ONLY` no-op. The answer is re-read against the
 * CURRENT state, never trusted: the change edge must still be a `'DECLINED'` edge without
 * a consent, and it must still produce the endpoint's ACTIVE binding.
 */
async function declinedConsentReplayValid(client: PoolClient, endpointId: string, binding: ActiveBinding,
  stored: StoredCommandResult): Promise<boolean> {
  const { rows: [change] } = await client.query<{ id: string; consent_id: string | null;
    new_binding_id: string; action: string | null }>(`
    SELECT change.id, change.consent_id, change.new_binding_id, change.action
      FROM foundation.channel_binding_consent_changes change
      LEFT JOIN foundation.consent_records consent ON consent.id = change.consent_id
     WHERE change.id=$1::uuid AND change.endpoint_id=$2::uuid AND change.identity_id=$3::uuid`,
  [stored.resultId, endpointId, binding.identityId]);
  if (!change) {
    // The idempotent no-op: the command wrote no edge because the binding was already
    // `LOCAL_ONLY`, so its result names the binding it left untouched.
    return stored.resultId === binding.id && binding.mode === 'LOCAL_ONLY';
  }
  return change.action === 'DECLINED' && change.consent_id === null && change.new_binding_id === binding.id;
}

/**
 * §4.5: append a consent event and version the binding only if it owns a number.
 *
 * `'GIVEN'`/`'REVOKED'` write a `consent_records` row and name it in the command result.
 * `'DECLINED'` (`D19`/`D24`, «оставить только в MAX») writes NO consent at all: the
 * immutable change edge is the evidence, so `identity_command_results.result_id` names
 * that edge (or the binding id for the idempotent `LOCAL_ONLY` no-op), and the replay
 * re-reads it instead of a consent.
 */
export async function changeCrossChannelConsent(
  client: PoolClient,
  ports: Pick<NumberChangePorts, 'ring' | 'revocationJournal' | 'revocationGate' | 'onRevocationPrepared'>,
  input: ChangeCrossChannelConsentInput,
): Promise<{ readonly replayed: boolean }> {
  const context = input.action === 'GIVEN' ? input.claim.context : input.context;
  await client.query('SET LOCAL synchronous_commit=on');
  if (ports.revocationGate) {
    await ports.revocationGate.assertRuntimeReady(client);
  }
  const connection = await lockContinuationConnection(client, context);
  if (connection.provider !== 'MAX') { return deny('CONSENT_REQUIRED'); }
  const number = input.action === 'GIVEN' ? requireProof(ports.ring, context, input.claim.proof) : undefined;
  const { endpointId, binding, numbers, periods } = await lockBindingScope(client, context, number);
  if (ports.revocationGate) {
    await ports.revocationGate.assertScopeResolved(client, 'BINDING', binding.id, 'BINDING_REVOKED');
  }
  const actionColumn = await consentChangeActionColumn(client);
  if (input.action === 'DECLINED' && !actionColumn) { return deny('NOT_READY'); }
  const { stored, journal } = await openCommand(client, ports, 'CHANGE_CONSENT', context, input.key,
    { action: input.action, expectedBindingVersion: input.expectedBindingVersion,
      documentVersionId: input.action === 'GIVEN' ? input.documentVersionId : null,
      numberDigest: number?.digest.toString('hex') ?? null });
  if (stored) {
    // A `'DECLINED'` command has no consent to re-check: its result is the change edge.
    if (ports.revocationGate && stored.resultId && input.action !== 'DECLINED') {
      await ports.revocationGate.assertScopeResolved(client, 'CONSENT', stored.resultId, 'BINDING_REVOKED');
    }
    if (input.action === 'DECLINED') {
      if (stored.resultBindingId !== binding.id
        || !await declinedConsentReplayValid(client, endpointId, binding, stored)) {
        return deny('BINDING_REVOKED');
      }
      return { replayed: true };
    }
    const { rows: [result] } = await client.query<{ valid: boolean }>(`
      SELECT consent.action='REVOKED' OR (doc.current_version_id=consent.document_version_id
        AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id=consent.id)) AS valid
      FROM foundation.consent_records consent JOIN foundation.legal_documents doc ON doc.id=consent.document_id
      WHERE consent.id=$1 AND consent.channel_endpoint_id=$2 AND consent.action=$3
        AND consent.purpose='CROSS_CHANNEL_IDENTITY' AND consent.source='CHANNEL'`,
    [stored.resultId, endpointId, input.action]);
    if (stored.resultBindingId !== binding.id || !result?.valid) { return deny('BINDING_REVOKED'); }
    return { replayed: true };
  }
  if (binding.version !== input.expectedBindingVersion) { return deny('PRECONDITION_FAILED'); }
  const anchor = await numberAnchorOf(client, endpointId, binding, numbers, periods);
  let consentId: string | null = null;
  let nextMode: BindingMode;
  if (input.action === 'GIVEN') {
    const document = await crossChannelDocument(client, true);
    if (!document) { return deny('CONSENT_REQUIRED'); }
    if (!number || !anchor.digest?.equals(number.digest)
      || (anchor.digest_key_id !== null && anchor.digest_key_id !== number.keyId)) { return deny('IDENTITY_CONFLICT'); }
    if (input.documentVersionId !== document.current_version_id) { return deny('CONSENT_REQUIRED'); }
    await acceptProof(client, endpointId, input.claim, number, anchor, binding);
    const existing = await liveConsentOf(client, endpointId, document.id, document.current_version_id, true);
    if (existing) {
      consentId = existing;
    } else {
      consentId = randomUUID();
      const inserted = await client.query(`INSERT INTO foundation.consent_records
        (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
        SELECT $1,$2,version.document_id,version.id,'CROSS_CHANNEL_IDENTITY','GIVEN',version.legal_basis,'CHANNEL',$5
        FROM foundation.legal_document_versions version WHERE version.id=$3 AND version.document_id=$4
          AND version.purpose='CROSS_CHANNEL_IDENTITY' AND version.kind='CONSENT_FORM'
        ON CONFLICT DO NOTHING`, [consentId, endpointId, input.documentVersionId, document.id, input.evidenceRef]);
      if (inserted.rowCount !== 1) { return deny('CONSENT_REQUIRED'); }
    }
    nextMode = consentGiven(consentId);
  } else if (input.action === 'REVOKED') {
    const document = await crossChannelDocument(client, true);
    if (!document) { return deny('CONSENT_REQUIRED'); }
    const givenId = await liveConsentOf(client, endpointId, document.id, document.current_version_id, false);
    if (!givenId) { return deny('CONSENT_REQUIRED'); }
    if (ports.revocationGate) {
      await ports.revocationGate.assertScopeResolved(client, 'CONSENT', givenId, 'CONSENT_REQUIRED');
    }
    consentId = randomUUID();
    await recordRevocationFence(client, ports, input.preparedFences, {
      scopeKind: 'CONSENT',
      scopeId: givenId,
      fenceKind: 'CONSENT_WITHDRAWN',
      fenceValue: consentId,
    });
    const inserted = await client.query(`INSERT INTO foundation.consent_records
      (id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref,supersedes_id)
      SELECT $1,channel_endpoint_id,document_id,document_version_id,purpose,'REVOKED',legal_basis,source,$3,id
      FROM foundation.consent_records WHERE id=$2 ON CONFLICT DO NOTHING`, [consentId, givenId, input.evidenceRef]);
    if (inserted.rowCount !== 1) { return deny('CONSENT_REQUIRED'); }
    nextMode = consentRequired;
  } else {
    /*
     * §4.2 «Оставить только в MAX»: NO legal document and NO `consent_records` row are
     * required (`D19`). The mode change itself is the record, and the consent-scope gate
     * is deliberately not asked — there is no consent to resolve.
     *
     * `'DECLINED'` is strictly the pre-consent choice (`CONSENT_REQUIRED -> LOCAL_ONLY` or
     * idempotent `LOCAL_ONLY -> LOCAL_ONLY`). Withdrawing an already-granted consent (`ALLOWED`
     * or an unrevoked `GIVEN` row) must use `'REVOKED'` so revocation fences and the `REVOKED`
     * `consent_records` edge are recorded.
     */
    if (binding.mode === 'ALLOWED') { return deny('CONSENT_REQUIRED'); }
    const { rows: [unrevoked] } = await client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM foundation.consent_records consent
         WHERE consent.channel_endpoint_id = $1
           AND consent.purpose = 'CROSS_CHANNEL_IDENTITY'
           AND consent.source = 'CHANNEL'
           AND consent.action = 'GIVEN'
           AND NOT EXISTS (
             SELECT 1 FROM foundation.consent_records revoked WHERE revoked.supersedes_id = consent.id
           )
      ) AS present`, [endpointId]);
    if (unrevoked?.present === true) { return deny('CONSENT_REQUIRED'); }
    nextMode = localOnly;
  }

  let bindingId = binding.id;
  let changeRowId: string | null = null;
  if (anchor.period_id !== null) {
    const { rows: [basis] } = await client.query<{ id: string | null }>(`
      SELECT cross_channel_consent_id AS id FROM foundation.endpoint_bindings WHERE id=$1`, [binding.id]);
    if (binding.mode !== nextMode.mode || basis?.id !== nextMode.consentId) {
      if (input.action === 'REVOKED') {
        await recordRevocationFence(client, ports, input.preparedFences, {
          scopeKind: 'BINDING',
          scopeId: binding.id,
          fenceKind: 'REVOKED',
          fenceValue: 'CONSENT_WITHDRAWN',
        });
      }
      const successor = await successorOf(client, endpointId, binding, nextMode, 'CONSENT_CHANGED');
      bindingId = successor.id;
      changeRowId = randomUUID();
      // `044` adds the `action` column; on a pre-`044` schema the three-value row is
      // written exactly as before so the older fixtures keep passing.
      if (actionColumn) {
        await client.query(`INSERT INTO foundation.channel_binding_consent_changes
          (id,identity_id,endpoint_id,old_binding_id,new_binding_id,consent_id,action) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [changeRowId, binding.identityId, endpointId, binding.id, bindingId, consentId, input.action]);
      } else {
        await client.query(`INSERT INTO foundation.channel_binding_consent_changes
          (id,identity_id,endpoint_id,old_binding_id,new_binding_id,consent_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [changeRowId, binding.identityId, endpointId, binding.id, bindingId, consentId]);
      }
    }
  }
  /*
   * §3.7: for `'DECLINED'` the result id is the change edge (or the binding id when it was
   * already `LOCAL_ONLY`, an idempotent no-op); `'GIVEN'`/`'REVOKED'` keep naming the
   * consent row their replay re-reads.
   */
  const resultId = input.action === 'DECLINED' ? (changeRowId ?? binding.id) : consentId;
  if (resultId === null) { return deny('NOT_READY'); }
  await recordCommandResult(client, { ...journal, outcome: 'CONSENT_CHANGED', resultId, resultBindingId: bindingId });
  return { replayed: false };
}
