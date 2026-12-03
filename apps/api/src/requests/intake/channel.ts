/**
 * P07-01b · channel resolution inside the intake transaction
 * (docs/P07-01-CONTRACT.md §4.1, §4.3, §5).
 *
 * Everything here runs on the caller's already-open transaction and takes no
 * decisions of its own about HTTP: a refusal is always a `deny(...)` from the intake
 * error vocabulary, and the service maps it. The module is the ONE place that knows
 * how a trusted adapter context becomes an identity, an endpoint, a binding, a proof
 * and a channel consent, so the write path (`submitChannel`) and the read path
 * (`readChannelHistory`) cannot disagree about what a channel account is.
 *
 * Three rules shape the code:
 *   1. **The body never supplies identity.** `provider`, `connectionId`, `subject`
 *      and `environment` come from the adapter; an `endpointId` from a request body
 *      is never read (contract §4.3).
 *   2. **Locks are taken in one global order** — connection, command, number,
 *      endpoint — because the reverse order deadlocks two transactions walking in
 *      opposite directions (contract §5.1.2).
 *   3. **A refusal reveals nothing.** A foreign endpoint, a revoked binding and an
 *      unknown subject all produce the same answer (D9).
 *
 * `applyChannelSubmit` is the whole write path as ONE exported function taking an
 * explicit port, rather than a private method of the service. The reason is testability
 * with a real database: `RequestIntake` cannot be constructed without a launcher-minted
 * `ProcessAuthorization`, so an ordering bug inside its method would be unreachable by
 * any test that runs on a real P07 schema. With the port, a test drives the real
 * sequence against the real tables and the service keeps only the transaction and the
 * configuration.
 */
import type { PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelProof, P07ChannelForm, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { p07ContactName, p07SourceCode, proofMethodAdmitted } from '@fixlevelup/p03-contracts/p07';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import type { SingleCityContext } from '../../settings/geography/city-context.js';
import type { KeyringConfig } from '../crypto/keyring.js';
import { sealManagedPayload } from '../crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../crypto/payload-key-directory.js';
import { normalizeE164, numberDigest, NumberIdentityError, NUMBER_LOCK_SPACE } from '../identity/number.js';
import { decideContinuation } from '../identity/continuation.js';
import { bindingSuccessorCtes } from '../identity/binding-successors.js';
import type { CommandName, RequestStatus } from '../workflow/registry.js';
import { randomUUID } from 'node:crypto';
import { checkedReceipt, findChannelEvent, replayReceipt } from './effects.js';
import { deny } from './errors.js';
import type { EffectReceipt } from './effects.js';
import { writeEffect } from './effects.js';
import type { RequestRow } from './store.js';
import { lockConsent } from './basis.js';

/** Space of the command lock; the number lock has its own (`734307`). */
export const CHANNEL_COMMAND_LOCK_SPACE = 705024;

/** The number lock space, re-exported so a caller can assert the one constant. */
export const CHANNEL_NUMBER_LOCK_SPACE = NUMBER_LOCK_SPACE;

/**
 * Cross-channel mode and basis per provider (contract §5.2).
 *
 * These are NOT defaults: migration 026 declares the columns without a `DEFAULT`
 * precisely so an insert must name them. Telegram proves the number platform-side
 * and is therefore unrestricted; MAX needs the customer's consent; VK takes no part
 * in number proof in the first version (D22), so its history stays local.
 */
const BINDING_MODE: Readonly<Record<P07Provider, {
  readonly mode: 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';
  readonly basis: 'PLATFORM_UNRESTRICTED' | null;
}>> = Object.freeze({
  TG: { mode: 'ALLOWED', basis: 'PLATFORM_UNRESTRICTED' },
  MAX: { mode: 'CONSENT_REQUIRED', basis: null },
  VK: { mode: 'LOCAL_ONLY', basis: null },
});

export interface ChannelConnection {
  readonly id: string;
  readonly provider: P07Provider;
  readonly environment: string;
}

/**
 * Step 5 of §4.1: serialise on the connection, then prove it is the reviewed one.
 *
 * A shared advisory lock is taken BEFORE the state is read, so a concurrent
 * `SUSPEND` cannot slip between the read and the write that depends on it. The
 * trusted context is compared with the stored row: an adapter that names a different
 * provider or environment than the connection was provisioned with is a
 * configuration defect, not a customer action, and it fails closed.
 */
export async function lockConnection(client: PoolClient, context: P07ChannelContext): Promise<ChannelConnection> {
  await client.query('SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
    [context.connectionId]);
  const { rows: [row] } = await client.query<{ id: string; provider: string; environment: string; state: string }>(
    'SELECT id,provider,environment,state FROM foundation.channel_connections WHERE id=$1', [context.connectionId]);
  if (!row || row.state !== 'ACTIVE') { return deny('CHANNEL_NOT_READY'); }
  if (row.provider !== context.provider || row.environment !== context.environment) { return deny('CHANNEL_NOT_READY'); }
  return { id: row.id, provider: context.provider, environment: row.environment };
}

/**
 * The reading half of the connection check (§6 step 1).
 *
 * A read and a write must NOT share one refusal code here. On the write path a
 * non-ACTIVE connection is `CHANNEL_NOT_READY` (409) because the customer is trying
 * to do something. On the read path §6 rule 1 puts a suspended connection in the same
 * bucket as an unknown subject and a revoked binding: all three are `404`, because
 * telling a caller "this connection exists but is suspended" is itself a fact about
 * somebody else's account (D9).
 */
export async function lockReadingConnection(client: PoolClient,
  context: P07ChannelContext): Promise<ChannelConnection> {
  await client.query('SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
    [context.connectionId]);
  const { rows: [row] } = await client.query<{ id: string; provider: string; environment: string; state: string }>(
    'SELECT id,provider,environment,state FROM foundation.channel_connections WHERE id=$1', [context.connectionId]);
  if (!row || row.state !== 'ACTIVE') { return deny('NOT_FOUND'); }
  if (row.provider !== context.provider || row.environment !== context.environment) { return deny('NOT_FOUND'); }
  return { id: row.id, provider: context.provider, environment: row.environment };
}

/**
 * Step 5 of §4.3: one command at a time per (connection, subject, operation, key).
 *
 * The key is the trusted pair, not an endpoint id, because the very first command
 * arrives before the endpoint row exists. It is built with `canonicalJson` so a later
 * slice following §4.3 step 3 computes the SAME lock key — a hand-rolled join would be
 * self-consistent here and silently incompatible with the next writer.
 */
export async function lockChannelCommand(client: PoolClient, input: {
  readonly connectionId: string; readonly subject: string; readonly operation: string; readonly key: string;
}): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1::integer,hashtext($2))',
    [CHANNEL_COMMAND_LOCK_SPACE, canonicalJson(['C', input.connectionId, input.subject, input.operation, input.key])]);
}

export interface ChannelEndpoint {
  readonly id: string;
  readonly state: string;
}

/**
 * Step 7 of §4.1 and §5.4: read the platform account, creating it on first contact.
 *
 * `ON CONFLICT (connection_id, subject)` makes two simultaneous first messages
 * produce one row. The caller advances `last_seen_at` after qualifying the action.
 * `state` is returned rather than assumed: a revoked endpoint is not a fresh one.
 */
export async function lockChannelEndpoint(client: PoolClient, input: {
  readonly id: string; readonly connectionId: string; readonly subject: string;
}): Promise<ChannelEndpoint> {
  await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
    VALUES ($1,$2,$3,'ACTIVE')
    ON CONFLICT (connection_id,subject) DO NOTHING`,
  [input.id, input.connectionId, input.subject]);
  // Re-read under a row lock so the caller's decision rests on a stable state.
  const { rows: [row] } = await client.query<ChannelEndpoint>(`SELECT id,state
    FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR UPDATE`,
  [input.connectionId, input.subject]);
  if (!row) { return deny('CHANNEL_NOT_READY'); }
  if (row.state !== 'ACTIVE') { return deny('CHANNEL_PROOF_REQUIRED'); }
  return row;
}

export async function touchChannelEndpoint(client: PoolClient, endpointId: string): Promise<void> {
  await client.query(`UPDATE foundation.channel_endpoints
    SET last_seen_at=greatest(last_seen_at,clock_timestamp()) WHERE id=$1`, [endpointId]);
}

/** Read an existing endpoint without creating one. Used by the history path. */
export async function findChannelEndpoint(client: PoolClient, input: {
  readonly connectionId: string; readonly subject: string;
}): Promise<ChannelEndpoint | undefined> {
  const { rows: [row] } = await client.query<ChannelEndpoint>(`SELECT id,state FROM foundation.channel_endpoints
    WHERE connection_id=$1 AND subject=$2 FOR SHARE`, [input.connectionId, input.subject]);
  return row;
}

export interface ResolvedNumber {
  readonly digest: Buffer;
  readonly keyId: string;
  readonly e164: string;
}

/**
 * Step 6 of §4.1: the proof must belong to this context, this method and this window.
 *
 * The admission verdict is the server's, taken at receipt (D61): the current clock is
 * deliberately NOT consulted, so a request delayed in a queue is judged by the window
 * it was accepted in. A number that does not normalize is a client error (400), not
 * a proof refusal (403) — the adapter is supposed to have normalized it, and calling
 * that "no proof" would hide a real defect behind the wrong code.
 *
 * The METHOD is admitted per provider, not merely stored: the database checks only
 * that `method` and `sender_link_kind` agree with each other, so a MAX proof carrying
 * a TG-shaped link would pass every SQL constraint. `proofMethodAdmitted` is the one
 * place that decides which methods a provider may use, and it also enforces the
 * synthetic-only rule, so there is no second copy of that decision here.
 */
export function requireProof(ring: KeyringConfig, context: P07ChannelContext, proof: P07ChannelProof): ResolvedNumber {
  if (proof.provider !== context.provider || proof.connectionId !== context.connectionId
    || proof.subject !== context.subject) { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (!proofMethodAdmitted(context, proof)) { return deny('CHANNEL_PROOF_REQUIRED'); }
  const issued = Date.parse(proof.issuedAt);
  const received = Date.parse(proof.admission.receivedAt);
  const until = Date.parse(proof.admission.validUntil);
  if (!Number.isFinite(issued) || !Number.isFinite(received) || !Number.isFinite(until)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  if (!proof.admission.fresh) { return deny('CHANNEL_PROOF_STALE'); }
  if (!(issued <= received && received <= until && issued < until)) { return deny('CHANNEL_PROOF_STALE'); }
  let e164: string;
  try { e164 = normalizeE164(proof.number); }
  catch (error) { if (error instanceof NumberIdentityError) { return deny('INVALID_REQUEST'); } throw error; }
  try {
    const { digest, keyId } = numberDigest(ring, context.environment, e164);
    return { digest, keyId, e164 };
  } catch (error) {
    if (error instanceof NumberIdentityError) { return deny('CHANNEL_NOT_READY'); }
    throw error;
  }
}

/**
 * Step 7 of §4.1, first half: take the number lock BEFORE the endpoint row.
 *
 * §5.1.2 fixes ONE global order — number, then endpoint — because every P07 slice
 * (issue, continue, reissue, link) walks it. Taking the endpoint first here would
 * deadlock against any later slice that follows the contract, so the two halves of
 * step 7 are separate calls and the caller must make them in this order.
 */
export async function lockNumber(client: PoolClient, number: ResolvedNumber): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($1::bytea))', [number.digest]);
}

export interface IdentityFacts {
  readonly identityId: string;
  /** True when this call created the identity and the open period. */
  readonly created: boolean;
}

/**
 * §5.1: the three cases, in the order that matters.
 *
 * The NUMBER LOCK is taken by the caller (`lockNumber`) before the endpoint row,
 * per §5.1.2; this function assumes it is held and does not retake it.
 *
 * A reissue is checked BEFORE the open period, because after a reissue the open
 * period belongs to somebody else — reading it first would hand a stranger's history
 * to the new holder. Case 3 writes nothing at all, so a refused attempt leaves no
 * trace and the answer is not an oracle.
 */
export async function resolveIdentity(client: PoolClient, input: {
  readonly ring: KeyringConfig; readonly keySlots: PayloadKeySlots;
  readonly number: ResolvedNumber; readonly identityId: string; readonly numberId: string;
}): Promise<IdentityFacts> {
  const reissued = await client.query(`SELECT 1 FROM foundation.phone_identity_numbers
    WHERE number_digest=$1 AND digest_key_id=$2 AND ended_reason='REISSUED' LIMIT 1`,
  [input.number.digest, input.number.keyId]);
  if (reissued.rowCount !== 0) { return deny('IDENTITY_CONFLICT'); }
  const { rows: [period] } = await client.query<{ id: string; identity_id: string }>(`SELECT id,identity_id
    FROM foundation.phone_identity_numbers WHERE digest_key_id=$1 AND number_digest=$2 AND valid_to IS NULL
    FOR UPDATE`, [input.number.keyId, input.number.digest]);
  if (period) { return { identityId: period.identity_id, created: false }; }

  await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [input.identityId]);
  // The plaintext exists only inside this function and is wiped before returning.
  // The cell holds the same JSON shape every other payload cell holds, not a bare
  // string: a lone E.164 value is shorter than the cipher's minimum plaintext and
  // would be refused as MALFORMED.
  const plaintext = Buffer.from(JSON.stringify({ number: input.number.e164 }), 'utf8');
  try {
    const ref = { environment: input.keySlots.environment, requestId: input.identityId, cellId: input.numberId,
      kind: 'IDENTITY_PHONE' as const, revision: 1 };
    const sealed = sealManagedPayload(ref, input.ring, plaintext);
    // The slot must be published before the row can commit, so a crash leaves an
    // orphan slot rather than a row whose ciphertext cannot be opened.
    await input.keySlots.create(ref, { keyId: sealed.keyId, wrappedDek: sealed.wrappedDek });
    const result = await client.query(`INSERT INTO foundation.phone_identity_numbers
        (id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,number_cipher,number_tag,aad_context)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [input.numberId, input.identityId, input.number.digest, input.number.keyId, sealed.keyId, sealed.nonce,
      sealed.ciphertext, sealed.authTag, sealed.aadContext]);
    if (result.rowCount !== 1) {
      // A concurrent first contact won the open period. The partial unique index is
      // the arbiter, and losing it is a conflict, never a retry (contract §5.1.2).
      return deny('IDENTITY_CONFLICT');
    }
    return { identityId: input.identityId, created: true };
  } finally { plaintext.fill(0); }
}

export interface Binding {
  readonly id: string;
  readonly identityId: string;
  readonly mode: 'ALLOWED' | 'CONSENT_REQUIRED' | 'LOCAL_ONLY';
}

/** §5.2: the endpoint's active binding, created on first contact with its mode. */
export async function resolveBinding(client: PoolClient, input: {
  readonly id: string; readonly endpointId: string; readonly identityId: string; readonly provider: P07Provider;
}): Promise<Binding> {
  const { rows: [binding] } = await client.query<{ id: string; identity_id: string; cross_channel_mode: string }>(
    `SELECT id,identity_id,cross_channel_mode FROM foundation.endpoint_bindings
      WHERE endpoint_id=$1 AND state='ACTIVE' FOR UPDATE`, [input.endpointId]);
  if (binding) {
    if (binding.identity_id !== input.identityId) { return deny('IDENTITY_CONFLICT'); }
    return { id: binding.id, identityId: binding.identity_id, mode: binding.cross_channel_mode as Binding['mode'] };
  }
  const spec = BINDING_MODE[input.provider];
  const { rows: [created] } = await client.query<{ id: string }>(`INSERT INTO foundation.endpoint_bindings
      (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
    VALUES ($1,$2,$3,1,'ACTIVE',$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
  [input.id, input.endpointId, input.identityId, spec.mode, spec.basis]);
  if (!created) {
    // The active-endpoint index refused a second ACTIVE binding for this endpoint.
    return deny('IDENTITY_CONFLICT');
  }
  return { id: created.id, identityId: input.identityId, mode: spec.mode };
}

/** The reading side of §5.2: the binding plus its mode, locked for the whole read. */
export async function lockReadingBinding(client: PoolClient, endpointId: string): Promise<Binding> {
  const { rows: [row] } = await client.query<{ id: string; identity_id: string; cross_channel_mode: string }>(
    `SELECT id,identity_id,cross_channel_mode FROM foundation.endpoint_bindings
      WHERE endpoint_id=$1 AND state='ACTIVE' FOR SHARE`, [endpointId]);
  if (!row) { return deny('BINDING_REVOKED'); }
  return { id: row.id, identityId: row.identity_id, mode: row.cross_channel_mode as Binding['mode'] };
}

export interface ChannelProofRow {
  readonly id: string;
  readonly state: string;
}

/**
 * Step 10 of §4.1: one row per platform event, then re-read.
 *
 * `ON CONFLICT` targets the event key, not the state, so a re-delivered event cannot
 * create a second usable proof. The re-read is what distinguishes "this event is
 * already spent" (403) from "this event is the same, continue".
 */
export async function recordProof(client: PoolClient, input: {
  readonly id: string; readonly connectionId: string; readonly endpointId: string; readonly method: string;
  readonly senderLinkKind: string; readonly number: ResolvedNumber; readonly payloadSha256: string;
  readonly issuedAt: string; readonly receivedAt: string; readonly validUntil: string;
}): Promise<ChannelProofRow> {
  await client.query(`INSERT INTO foundation.channel_proofs
      (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,valid_until,state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'FRESH')
    ON CONFLICT (connection_id,endpoint_id,payload_sha256) DO NOTHING`,
  [input.id, input.connectionId, input.endpointId, input.method, input.number.digest, input.payloadSha256,
    input.senderLinkKind, input.issuedAt, input.receivedAt, input.validUntil]);
  const { rows: [row] } = await client.query<ChannelProofRow & { number_digest: Buffer }>(`SELECT id,state,number_digest FROM foundation.channel_proofs
    WHERE connection_id=$1 AND endpoint_id=$2 AND payload_sha256=$3`,
  [input.connectionId, input.endpointId, input.payloadSha256]);
  if (!row || !row.number_digest.equals(input.number.digest)) { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (row.state === 'CONSUMED') { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (row.state === 'EXPIRED') { return deny('CHANNEL_PROOF_STALE'); }
  return row;
}

/**
 * Step 11 of §4.1: the channel branch of one consent table (D4).
 *
 * The read comes FIRST, and it is keyed by `(endpoint, purpose, document version)` —
 * NOT by `evidence_ref`. That key is the one the schema actually enforces: the
 * `consent_records_guard` refuses a second `GIVEN` for the same owner, purpose and
 * document version, and it does so from a `BEFORE INSERT` trigger, which fires before
 * any `ON CONFLICT` clause could resolve. So a retry that presents a NEW
 * `evidence_ref` — exactly what a customer re-confirming consent produces — would
 * abort the transaction with `23505` if this function trusted `evidence_ref` as its
 * key.
 *
 * The read is race-free here: step 7 already holds the endpoint row `FOR UPDATE`, so
 * two commands for one platform account are serialised before they reach this point.
 *
 * The DOCUMENT lock taken below is the global external fence of the canonical order, and
 * on this path it is already held: `decideContinuation` fences the document after the
 * endpoint and before the first request row, and a `FOR UPDATE` on a row this transaction
 * already locked is a no-op. That is what keeps `document → request` one direction here
 * instead of the old `request → document` (Б2) followed by `document` (this call).
 *
 * The version is compared, not trusted: a consent act recorded for an older text must
 * not authorise a request against the current one.
 */
export async function recordChannelConsent(client: PoolClient, input: {
  readonly id: string; readonly endpointId: string; readonly documentVersionId: string; readonly evidenceRef: string;
}): Promise<{ readonly id: string; readonly document_id: string; readonly document_version_id: string }> {
  const documentId = await lockConsent(client);
  if (!documentId) { return deny('CONSENT_REQUIRED'); }
  const existing = await client.query<{ id: string; document_id: string; document_version_id: string }>(
    `SELECT c.id,c.document_id,c.document_version_id FROM foundation.consent_records c
      JOIN foundation.legal_documents d ON d.id=c.document_id AND d.current_version_id=c.document_version_id
      WHERE c.channel_endpoint_id=$1 AND c.document_version_id=$2 AND c.document_id=$3
        AND c.purpose='REQUEST_PROCESSING' AND c.action='GIVEN' AND c.source='CHANNEL'
        AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id)`,
  [input.endpointId, input.documentVersionId, documentId]);
  const found = existing.rows[0];
  if (found) { return found; }
  // The row is written from the version itself, so the legal basis and the document
  // id cannot disagree with the version the customer was shown.
  const inserted = await client.query<{ id: string; document_id: string; document_version_id: string }>(
    `INSERT INTO foundation.consent_records
        (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,evidence_ref)
      SELECT $1,NULL,$2,v.document_id,v.id,'REQUEST_PROCESSING','GIVEN',v.legal_basis,'CHANNEL',$3
      FROM foundation.legal_document_versions v
      JOIN foundation.legal_documents d ON d.id=v.document_id AND d.current_version_id=v.id
      WHERE v.id=$4 AND d.id=$5 AND v.purpose='REQUEST_PROCESSING' AND v.kind='CONSENT_FORM'
      ON CONFLICT (channel_endpoint_id,evidence_ref) WHERE channel_endpoint_id IS NOT NULL DO NOTHING
      RETURNING id,document_id,document_version_id`,
  [input.id, input.endpointId, input.evidenceRef, input.documentVersionId, documentId]);
  const row = inserted.rows[0];
  if (!row) { return deny('CONSENT_REQUIRED'); }
  return row;
}

/**
 * Step 13 of §4.1: the source label of the trusted provider.
 *
 * Two lookups, in this order, because they answer two different questions. The CODE
 * (`CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX`) is chosen by the provider, never by the
 * body. The ENTRY ID is then resolved from that code: `activeReference` takes an id,
 * not a code, so passing the code directly would look up a UUID column with a string
 * and refuse every first request with `CONFLICT`.
 *
 * The entry is looked up as `REQUEST_SOURCE` + `COMPANY` scope, which is the only
 * scope this type may take; `activeReference` then performs the liveness and version
 * checks, so a deactivated or superseded label is a `CONFLICT` rather than a silent
 * fallback to another source.
 */
export async function resolveChannelSource(client: PoolClient, provider: P07Provider): Promise<{
  readonly entryId: string; readonly versionId: string; readonly validUntil: Date | null;
}> {
  const code = p07SourceCode(provider);
  const { rows: [entry] } = await client.query<{ id: string }>(`SELECT id FROM foundation.reference_entries
    WHERE type='REQUEST_SOURCE' AND scope='COMPANY' AND code=$1 AND archived_at IS NULL`, [code]);
  if (!entry) { return deny('CONFLICT'); }
  // Imported lazily so this module has no cycle with `basis.ts`, which imports errors.
  const { activeReference } = await import('./basis.js');
  const facts = await activeReference(client, 'REQUEST_SOURCE', entry.id);
  // resolveReferenceForUse reports the window as an ISO string; null means open.
  const validUntil = facts.validUntil === null ? null : new Date(facts.validUntil);
  return { entryId: facts.entryId, versionId: facts.versionId, validUntil };
}

/**
 * The stable intent of a channel command (§4.4, §4.5).
 *
 * This is the ONE composition the HMAC and the replay comparison both use, and it is
 * deliberately NOT the wire form: `consent.evidenceRef` identifies one act of consent
 * and changes when the customer confirms again on a retry, so including it would give
 * a legitimate retry a false `IDEMPOTENCY_KEY_REUSED`. `consent.documentVersionId`
 * stays, because a new edition of the legal text is a change of basis, not a retry.
 */
export function channelFingerprintBody(form: P07ChannelForm): Readonly<Record<string, unknown>> {
  return Object.freeze({
    appliance: form.appliance,
    fault: form.fault,
    address: form.address,
    preferredWindows: form.preferredWindows ?? [],
    noCall: form.noCall,
    consent: { documentVersionId: form.consent.documentVersionId },
  });
}

/** Step 26 of §4.1 and step 7 of §6: monotone last-seen activity. */
export async function touchIdentityActivity(client: PoolClient, identityId: string): Promise<void> {
  await client.query(`INSERT INTO foundation.identity_activity(identity_id,last_qualified_at)
    VALUES ($1,clock_timestamp())
    ON CONFLICT (identity_id) DO UPDATE
      SET last_qualified_at=GREATEST(foundation.identity_activity.last_qualified_at,EXCLUDED.last_qualified_at)`,
  [identityId]);
}

/**
 * The ports `applyChannelSubmit` needs from the service.
 *
 * Each one is a function the service already has; none of them is a database handle,
 * so the write path cannot accidentally open its own transaction. `city` and
 * `workflow` are the two server-side facts (§4.1 steps 12 and 14) and `aggregate` is
 * the set of P05 writers the request is built with (steps 15–21).
 */
export interface ChannelSubmitPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  /** The immutable workflow package of the channel path. */
  readonly policyId: string;
  /** The versioned Б3 inactivity policy of this composition (contract §3.3). */
  readonly activityPolicy: () => import('../identity/continuation.js').ActivityPolicy;
  /** §3.5: the trusted ownership basis, when the composition has one. */
  readonly ownership?: import('../identity/continuation.js').OwnershipBasisPort;
  readonly city: (client: PoolClient) => Promise<SingleCityContext>;
  readonly workflow: (client: PoolClient, policyId: string) => Promise<string>;
  /** `decision.target` for `CreateRepair` by actor `C`; `null` means not executable. */
  readonly target: (workflow: string) => RequestStatus | null;
  readonly aggregate: (client: PoolClient, input: {
    readonly row: RequestRow; readonly contact: { name: string; phone: string };
    readonly form: P07ChannelForm; readonly timezone: string;
  }) => Promise<void>;
  readonly search?: { setContact(client: PoolClient, row: RequestRow,
    contact: { name: string; phone: string }, granted: boolean): Promise<void> };
}

export interface ChannelSubmitOutcome {
  readonly receipt: EffectReceipt;
  readonly replayed: boolean;
}

/**
 * §4.1, steps 5–28, in the contract's order.
 *
 * Runs on the caller's transaction. Every step that can refuse is asked before
 * anything is written, and the deferred guards are only flushed at the very end, so a
 * broken aggregate rolls back instead of landing as history.
 */
export async function applyChannelSubmit(client: PoolClient, ports: ChannelSubmitPorts,
  submit: {
    readonly channel: P07ChannelContext; readonly proof: P07ChannelProof;
    readonly idempotencyKey: string; readonly form: P07ChannelForm;
  }): Promise<ChannelSubmitOutcome> {
  const command: CommandName = 'CreateRepair';
  const commandIdentity = (endpointId: string) => ({
    actor: { kind: 'C', id: endpointId } as const, command, key: submit.idempotencyKey,
    target: null, match: null, body: channelFingerprintBody(submit.form),
  });
  // 5. Serialise on the connection and on the command, then read the receipt.
  const connection = await lockConnection(client, submit.channel);
  await lockChannelCommand(client, { connectionId: connection.id, subject: submit.channel.subject,
    operation: command, key: submit.idempotencyKey });
  const replay = await findChannelEvent(client, connection.id, submit.channel.subject, submit.idempotencyKey);
  if (replay) {
    // §4.3 step 6: an endpoint or binding revoked after the original command must not
    // receive its result through the replay path. Liveness is checked BEFORE the
    // content comparison, because "your key was reused with different content" is
    // itself an answer about a request this account may no longer see (D9).
    const live = await liveReplayTarget(client, replay.endpoint_id, replay.request_id);
    if (!live) { return deny('NOT_FOUND'); }
    const receipt = await checkedReceipt(client, live, replay.id, true);
    return { replayed: true, receipt: replayReceipt(ports.ring, commandIdentity(replay.endpoint_id), receipt) };
  }
  // 6–10. The P07-02 decision (contract §3.2–§3.5): the proof is checked against this
  //     context and method, the number/endpoint locks are taken in the global order, and
  //     the ONE resolver decides whether this account continues an existing history or
  //     is served separately. The resolver also fences the consent DOCUMENT before it can
  //     touch a request row, so Б2's request lock never precedes the document here.
  //     А2 keeps its own P07-01 command key and journal, so the
  //     resolver runs without one (§3.7) — the replay path above already answered.
  const decision = await decideContinuation(client, {
    ring: ports.ring, keySlots: ports.keySlots, activityPolicy: ports.activityPolicy,
    // §3.5: the trusted basis is part of the RULES, so А2 must use it too — otherwise a new
    // account could create a request in an ambiguous ownership state that the standalone
    // command would have isolated.
    ...(ports.ownership === undefined ? {} : { ownership: ports.ownership }),
  }, { claim: { context: submit.channel, proof: submit.proof }, creatingRequest: true });
  const identityId = decision.result.identityId;
  const endpointId = decision.endpointId;
  const proofId = decision.proofId;
  const number = decision.number;
  // 11. The channel branch of the consent table. The document fence is already held by
  //     step 6–10 (the resolver takes it before any request row), so this call cannot
  //     invert the order against the F paths, which fence the document first too.
  const consent = await recordChannelConsent(client, { id: randomUUID(), endpointId,
    documentVersionId: submit.form.consent.documentVersionId, evidenceRef: submit.form.consent.evidenceRef });
  // 12–13. City and source label, both server-side.
  const city = await ports.city(client);
  const source = await resolveChannelSource(client, connection.provider);
  // 14. The immutable workflow package, and whether the channel row is executable.
  const workflow = await ports.workflow(client, ports.policyId);
  const target = ports.target(workflow);
  if (target === null) { return deny('CONFLICT'); }
  // 15–21. The aggregate, built with the same writers P05 uses.
  const ids = { contact: randomUUID(), preference: randomUUID(), address: randomUUID(),
    appliance: randomUUID(), assessment: null };
  const { createRequestRow } = await import('./store.js');
  const row = await createRequestRow(client, { id: randomUUID(), customerId: randomUUID(), cityId: city.cityId,
    cityVersionId: city.cityVersionId, policyId: ports.policyId, type: 'REPAIR', status: target, revisions: ids });
  const contact = { name: p07ContactName(submit.channel.displayName), phone: number.e164 };
  await ports.aggregate(client, { row, contact, form: submit.form, timezone: city.timezone });
  await client.query(`INSERT INTO foundation.request_intake_provenance
    (request_id,source_entry_id,source_version_id) VALUES ($1,$2,$3)`,
  [row.id, source.entryId, source.versionId]);
  // 23. The closed origin loop: one row naming every link of the chain.
  await client.query(`INSERT INTO foundation.request_channel_origins
    (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [row.id, connection.provider, connection.id, endpointId, identityId, proofId, consent.id, decision.bindingId]);
  // 24. One transition, and it must be exactly one row.
  const consumed = await client.query(`UPDATE foundation.channel_proofs
    SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`, [proofId, row.id]);
  if (consumed.rowCount !== 1) { return deny('CHANNEL_PROOF_REQUIRED'); }
  // 25. The search index knows the name but never the phone of a channel request.
  await ports.search?.setContact(client, row, contact, false);
  // 21. Persist the receipt fingerprint without copying form content into the audit.
  const eventId = randomUUID();
  const receipt = await writeEffect(client, ports.ring, row, commandIdentity(endpointId), eventId, randomUUID());
  // 22. The call policy references the event, so it is written AFTER it: its guard is
  //     an immediate BEFORE INSERT check that the event belongs to the request.
  await client.query(`INSERT INTO foundation.request_call_policies(request_id,mode,source,event_id)
    VALUES ($1,$2,'CUSTOMER_CHANNEL',$3)`,
  [row.id, submit.form.noCall ? 'DO_NOT_CALL' : 'UNSPECIFIED', eventId]);
  // 26. The resolver already touched activity for the identity it decided on; touching
  //     again here would move the SAME monotone mark and is therefore redundant.
  // 28. The reference must still be live at the decision instant, not only when read.
  if (source.validUntil !== null) {
    const { dbClock } = await import('./basis.js');
    if (source.validUntil.getTime() <= (await dbClock(client)).getTime()) { return deny('CONFLICT'); }
  }
  return { replayed: false, receipt };
}

/**
 * §4.3 step 6 and §3.7: a replay answers only for an account that is still lawfully connected
 * to the history the stored receipt belongs to.
 *
 * Two shapes are authorized, and the second is why this is not a plain identity equality:
 *   * the endpoint's ACTIVE binding names the ORIGIN identity — the ordinary case;
 *   * the binding is the LAWFUL SUCCESSOR of the one a `B31` continuation produced, where that
 *     continuation's `prior_identity_id` is the origin identity. Succession is not one hop:
 *     Г3 and a consent change each revoke a binding and insert the next version of the SAME
 *     endpoint/identity, so the chain is walked through `identity_number_changes` and
 *     `channel_binding_consent_changes` (§3.7: "локальная авторизация D25, включая допустимую
 *     цепочку преемников"). Without this walk a customer who confirmed their previous account
 *     and then changed their number or consent would stop receiving the receipt of a request
 *     they legitimately created.
 *
 * A hard revocation still ends the replay: the binding must be `ACTIVE`, the endpoint
 * `ACTIVE`, and the chain must terminate at the CURRENT binding under the row locks taken here.
 */
async function liveReplayTarget(client: PoolClient, endpointId: string, requestId: string): Promise<
Pick<RequestRow, 'id' | 'row_version'> | undefined> {
  const { rows: [row] } = await client.query<Pick<RequestRow, 'id' | 'row_version'>>(
    `WITH RECURSIVE ${bindingSuccessorCtes('endpoint')}
    SELECT r.id,r.row_version FROM foundation.requests r
      JOIN foundation.request_channel_origins o ON o.request_id=r.id
      JOIN foundation.channel_endpoints e ON e.id=o.endpoint_id
      JOIN foundation.endpoint_bindings b ON b.endpoint_id=e.id AND b.state='ACTIVE'
      WHERE r.id=$1 AND e.id=$2 AND e.state='ACTIVE'
        AND (b.identity_id=o.identity_id OR EXISTS (
          SELECT FROM binding_chain chain WHERE chain.binding_id=b.id
            AND chain.endpoint_id=e.id AND chain.prior_identity_id=o.identity_id
        ))
      FOR SHARE OF e,b`, [requestId, endpointId]);
  return row;
}
