import type { PoolClient } from 'pg';
import type { P05ChannelSelection } from '@fixlevelup/p03-contracts/p05';
import type { SingleCityContext } from '../../settings/geography/city-context.js';
import { readSingleCityContext } from '../../settings/geography/city-context.js';
import { resolveReferenceForUse } from '../../settings/configuration/references.js';
import { requestBasisSql } from '../registry/basis.js';
import { deny } from './errors.js';

export async function dbClock(client: PoolClient): Promise<Date> {
  const { rows: [row] } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  if (!row || !Number.isFinite(row.now.getTime())) { return deny('NOT_READY'); }
  return row.now;
}

export async function geoFence(client: PoolClient): Promise<void> {
  await client.query('SELECT pg_catalog.pg_advisory_xact_lock_shared(734305,1)');
}

export async function currentCity(client: PoolClient): Promise<SingleCityContext> {
  try { return await readSingleCityContext(client); }
  catch { return deny('NOT_READY'); }
}

export interface ConsentBinding { readonly id: string; readonly document_id: string; readonly document_version_id: string }
export interface SessionSubmit extends ConsentBinding {
  readonly session_id: string;
  readonly request_id: string;
  readonly event_id: string;
  readonly submit_command: 'CreateCallback' | 'CreateRepair';
}

export async function submitEdge(client: PoolClient, id: { sessionId: string } | { requestId: string }): Promise<SessionSubmit | undefined> {
  const session = 'sessionId' in id;
  return (await client.query<SessionSubmit>(`SELECT session_id,request_id,event_id,submit_command,consent_id AS id,document_id,document_version_id
    FROM foundation.request_session_submits WHERE ${session ? 'session_id' : 'request_id'}=$1`,
  [session ? id.sessionId : id.requestId])).rows[0];
}

/** Request commands call after the F anchor lock and before locking the request.
 * The city registry takes a shared lock on the canonical document. */
export async function lockConsent(client: PoolClient, prior?: ConsentBinding, mode: 'shared' | 'exclusive' = 'exclusive'): Promise<string | undefined> {
  const { rows: [row] } = await client.query<{ id: string }>(`SELECT id FROM foundation.legal_documents
    WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM' AND ($1::uuid IS NULL OR id=$1) FOR ${mode === 'shared' ? 'SHARE' : 'UPDATE'}`,
  [prior?.document_id ?? null]);
  return row?.id;
}

/**
 * The legal fence of the live consent document, and the version it publishes.
 *
 * A path that must prove WHICH text the customer accepted takes this fence BEFORE it
 * compares the presented version and before it writes the consent act. Comparing
 * outside the lock would let a concurrent publication turn acceptance of an older text
 * into acceptance of the newer one, which is exactly what D74 forbids.
 */
export async function lockLiveConsentDocument(client: PoolClient): Promise<{
  readonly documentId: string; readonly documentVersionId: string;
}> {
  const { rows: [document] } = await client.query<{ id: string; current_version_id: string | null }>(
    `SELECT id,current_version_id FROM foundation.legal_documents
     WHERE purpose='REQUEST_PROCESSING' AND kind='CONSENT_FORM' FOR UPDATE`);
  if (!document?.current_version_id) { return deny('CONSENT_REQUIRED'); }
  return { documentId: document.id, documentVersionId: document.current_version_id };
}

export async function readConsent(client: PoolClient, target: { sessionId: string; documentId: string;
  evidenceId: string; documentVersionId: string }): Promise<(ConsentBinding & { current: boolean; granted: boolean }) | undefined> {
  return (await client.query<ConsentBinding & { current: boolean; granted: boolean }>(`SELECT c.id,c.document_id,c.document_version_id,
    coalesce(d.current_version_id=c.document_version_id,false) AS current,
    NOT EXISTS(SELECT FROM foundation.consent_records revoke WHERE revoke.supersedes_id=c.id) AS granted
    FROM foundation.consent_records c JOIN foundation.legal_documents d ON d.id=c.document_id
    WHERE c.session_id=$1 AND c.document_id=$2 AND c.id=$3 AND c.document_version_id=$4
      AND c.purpose='REQUEST_PROCESSING' AND c.action='GIVEN' AND c.source='FORM'
      AND d.purpose='REQUEST_PROCESSING' AND d.kind='CONSENT_FORM'`,
  [target.sessionId, target.documentId, target.evidenceId, target.documentVersionId])).rows[0];
}

export async function boundConsent(client: PoolClient, edge: SessionSubmit) {
  return await readConsent(client, { sessionId: edge.session_id, documentId: edge.document_id,
    evidenceId: edge.id, documentVersionId: edge.document_version_id });
}

export async function activeReference(client: PoolClient, type: 'REQUEST_SOURCE' | 'CALLBACK_INTERVAL' | 'CANCEL_REASON',
  id: string, city?: SingleCityContext) {
  try {
    const facts = await resolveReferenceForUse(client, { entryId: id, type, ...(city ? { intakeCityVersionId: city.cityVersionId } : {}) });
    if (city && (facts.scope !== 'CITY' || facts.cityId !== city.cityId || facts.timezoneCityVersionId !== city.cityVersionId)) {
      return deny('CONFLICT');
    }
    if (!city && facts.scope !== 'COMPANY') { return deny('CONFLICT'); }
    return facts;
  } catch { return deny('CONFLICT'); }
}

export interface OfferBasis {
  readonly provider: P05ChannelSelection['provider'];
  readonly catalogVersionId: string;
  readonly optionVersionId: string;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly basisId: string;
  readonly validUntil: Date;
}
/** Only composition T supplies this port. Writers and this read share the
 * source's transaction fence, acquired separately from the authoritative read. */
export interface RequestOffers {
  lock(client: PoolClient): Promise<void>;
  validateNewOffer(client: PoolClient, choice: P05ChannelSelection): Promise<OfferBasis>;
}

export async function confirmOffer(client: PoolClient, port: RequestOffers | undefined, choice: P05ChannelSelection): Promise<OfferBasis> {
  if (!port) { return deny('CHANNEL_NOT_READY'); }
  const basis = await port.validateNewOffer(client, choice);
  if (basis.provider !== choice.provider || basis.catalogVersionId !== choice.catalogVersionId
    || basis.optionVersionId !== choice.optionVersionId || !Object.is(basis.purpose,choice.purpose)) { return deny('CHANNEL_OPTIONS_CHANGED'); }
  await checkOfferClock(client, basis);
  return Object.freeze({ ...basis, validUntil: new Date(basis.validUntil) });
}

export async function checkOfferClock(client: PoolClient, basis: OfferBasis): Promise<void> {
  if (!(basis.validUntil instanceof Date) || !Number.isFinite(basis.validUntil.getTime())
    || basis.validUntil.getTime() <= (await dbClock(client)).getTime()) { return deny('CHANNEL_NOT_READY'); }
}

export type StaffEvidencePurpose = 'MANUAL_INTAKE' | 'PHONE_GIVE' | 'CONTACT_CHANGE' | 'PHONE_WITHDRAW';
export interface StaffEvidence {
  readonly id: string;
  readonly procedureRevision: string;
  readonly validUntil: Date;
}
/** This is a trusted reviewed-procedure port; no setting or Web payload provides
 * a default implementation. The fixture issuer must bind every element of input. */
export interface StaffEvidencePort {
  verify(client: PoolClient, input: { readonly id: string; readonly purpose: StaffEvidencePurpose;
    readonly staffId: string; readonly target: string; readonly canonicalIntent: string }): Promise<StaffEvidence | undefined>;
  isCurrent(client: PoolClient, evidence: StaffEvidence): Promise<boolean>;
  /** Open a registry view once per transaction. The synchronous predicate must
   * agree with isCurrent through the final decision, either under the issuer's
   * transaction fence or by reading authoritative in-process synthetic state. */
  openRegistry?(client: PoolClient): Promise<(evidence: StaffEvidence) => boolean>;
}
export async function confirmEvidence(client: PoolClient, port: StaffEvidencePort | undefined,
  input: Parameters<StaffEvidencePort['verify']>[1]): Promise<StaffEvidence> {
  const evidence = await port?.verify(client, Object.freeze({ ...input }));
  if (!evidence || evidence.id !== input.id || !await staffEvidenceLive(client, port, evidence)) { return deny('FORBIDDEN'); }
  return Object.freeze({ ...evidence, validUntil: new Date(evidence.validUntil) });
}

export async function staffEvidenceLive(client: PoolClient, port: StaffEvidencePort | undefined, evidence: StaffEvidence): Promise<boolean> {
  return !!port && evidence.validUntil instanceof Date && Number.isFinite(evidence.validUntil.getTime())
    && await port.isCurrent(client, evidence) && evidence.validUntil.getTime() > (await dbClock(client)).getTime();
}

// ---------------------------------------------------------------------------
// P07-01c · the staff-visible basis, by kind (core §9.2, contract §7.1).
// ---------------------------------------------------------------------------

/**
 * How long a legal basis stays usable, and how to re-ask.
 *
 * `expiresAtMs === null` denotes a basis without a time limit (a live consent), never
 * absent manual evidence — the two are different answers and the CRM treats them
 * differently.
 */
export interface Basis {
  readonly historical: boolean;
  readonly current: boolean;
  readonly recheck: () => Promise<boolean>;
  readonly historicalLive: () => Promise<boolean>;
  readonly expiresAtMs: number | null;
  readonly manualEvidence?: StaffEvidence;
  /**
   * The CLIENT access a phone-request binding opened, reported beside the basis.
   *
   * `BindPhoneRequestEndpoint` writes an origin that names its own event, so the request
   * has a second, client-facing door. That door is never a basis: contract §4.5 keeps the
   * phone-service basis unchanged, and whether the client access is still effective is
   * decided by the client read paths (§4.7), not by this projection.
   */
  readonly clientAccess?: ClientChannelAccess;
}

/** The origin a client binding created, as the staff projection reports it (§4.5, D73). */
export interface ClientChannelAccess {
  readonly endpointId: string;
  readonly identityId: string;
  readonly consentId: string;
  readonly createdEventId: string;
}

/** The FORM base: the consent of one web session, exactly as P05 reads it. */
export async function formBasisOf(client: PoolClient, edge: SessionSubmit): Promise<Basis> {
  const consent = await boundConsent(client, edge);
  if (!consent) { return deny('NOT_READY'); }
  return { historical: consent.granted, current: consent.granted && consent.current, expiresAtMs: null,
    historicalLive: async () => (await boundConsent(client, edge))?.granted === true,
    recheck: async () => {
      const live = await boundConsent(client, edge);
      return live?.granted === true && live.current;
    } };
}

/**
 * The MANUAL base, with P05's exact refusal shape preserved.
 *
 * The evidence row is read directly rather than through `readRequestBasis`, and that is
 * deliberate: `readRequestBasis` reports MANUAL only while the evidence is LIVE, so a
 * stale row would fall through to `NOT_FOUND`. P05 did not do that — a stale manual
 * basis produced `historical: false`, which the CRM renders as a RESTRICTED projection
 * (200, version only) and a command turns into `CONSENT_REQUIRED`. Turning that into
 * 404 would be a behaviour change on a path this slice is not allowed to touch.
 */
export async function manualBasisOf(client: PoolClient, row: { readonly id: string },
  port: StaffEvidencePort | undefined): Promise<Basis> {
  const { rows: [source] } = await client.query<{ id: string; procedure_revision: string; valid_until: Date }>(`
    SELECT id,procedure_revision,valid_until FROM foundation.request_staff_evidence
    WHERE request_id=$1 AND purpose='MANUAL_INTAKE'`, [row.id]);
  const evidence = source && { id: source.id, procedureRevision: source.procedure_revision,
    validUntil: source.valid_until };
  const check = async () => evidence !== undefined && await staffEvidenceLive(client, port, evidence);
  const allowed = await check();
  return { historical: allowed, current: allowed, recheck: check, historicalLive: check,
    expiresAtMs: source?.valid_until.getTime() ?? null, ...(evidence ? { manualEvidence: evidence } : {}) };
}

/**
 * Whether the channel chain of this request still admits it.
 *
 * The same predicate the registry uses, asked again on the same connection: a channel
 * request is live exactly as long as its evidence is, so there is no separate expiry to
 * compare against a clock.
 *
 * The flag is a parameter rather than a hard-coded `true` so the "the profile decides
 * whether the channel branch exists" invariant holds in every reader. Callers reach this
 * function only after `resolveStaffBasis` has already confirmed a channel origin exists,
 * so the value is always true in practice — but a literal would let a future caller emit
 * the channel branch against an S3 schema, which is the one failure this whole flag
 * exists to prevent.
 */
export async function channelBasisLive(client: PoolClient, requestId: string,
  hasChannelRequests: boolean): Promise<boolean> {
  if (!hasChannelRequests) { return false; }
  const { rows: [row] } = await client.query<{ live: boolean }>(
    `SELECT ${requestBasisSql(false, true)} AS live FROM foundation.requests AS request
      LEFT JOIN foundation.request_session_submits AS submit ON submit.request_id = request.id
      LEFT JOIN foundation.request_staff_evidence AS manual
        ON manual.request_id = request.id AND manual.purpose = 'MANUAL_INTAKE'
      WHERE request.id = $1`, [requestId]);
  return row?.live === true;
}

/** The one origin of a request, with the column that tells a CLIENT binding apart. */
interface ChannelOrigin {
  readonly endpointId: string;
  readonly identityId: string;
  readonly consentId: string;
  readonly createdEventId: string | null;
}

/** Reads at most one origin: the table has one row per request. */
async function channelOriginOf(client: PoolClient, requestId: string): Promise<ChannelOrigin | undefined> {
  const { rows: [row] } = await client.query<{ endpoint_id: string; identity_id: string;
    consent_id: string; created_event_id: string | null }>(
    `SELECT endpoint_id,identity_id,consent_id,created_event_id
      FROM foundation.request_channel_origins WHERE request_id=$1`, [requestId]);
  return row && { endpointId: row.endpoint_id, identityId: row.identity_id,
    consentId: row.consent_id, createdEventId: row.created_event_id };
}

/** A3 marks its origin with `created_event_id`; the A1/baseline chains leave it NULL. */
function clientAccessOf(origin: ChannelOrigin | undefined): ClientChannelAccess | undefined {
  if (!origin?.createdEventId) { return undefined; }
  return Object.freeze({ endpointId: origin.endpointId, identityId: origin.identityId,
    consentId: origin.consentId, createdEventId: origin.createdEventId });
}

/**
 * The basis of a staff-visible request, dispatched on its STRUCTURAL kind.
 *
 * This is the point the slice turns on, and the dispatch must not be driven by
 * `readRequestBasis`. That function answers "may this request be seen at all", so it
 * refuses with `NOT_FOUND` when no branch admits the request — which is the right answer
 * for a visibility predicate and the WRONG one here. A staff read of a request whose
 * basis has gone stale is a RESTRICTED read (200, version only), and a command against
 * it is `CONSENT_REQUIRED`; turning either into 404 would be a behaviour change on the
 * P05 paths this slice must not touch, and would also forbid the closing commands P05
 * allows on a request with revoked consent.
 *
 * So the kind is detected structurally — a session edge is FORM, manual evidence is
 * MANUAL, otherwise an origin is CHANNEL — and each kind then reports its own liveness.
 * A request with none of the three is `NOT_FOUND`: it has no reviewed basis at all.
 *
 * MANUAL is decided BEFORE the origin, and that order is the point of contract §4.5: a
 * request a manager entered by phone is founded on the reviewed manual procedure, while
 * `BindPhoneRequestEndpoint` adds a CLIENT door to that same request. Letting an origin
 * win would let a customer's messenger binding replace the phone-service basis, and
 * would drop `manualEvidence` from the projection — which is exactly how the
 * authoritative re-check of a stale manual basis got skipped.
 *
 * A channel request has no session edge (migration 028 forbids one), which is exactly
 * why the old "edge-or-manual" choice sent it to the manual branch and refused it with
 * `NOT_READY`, leaving the card, the timeline and `StartReview` unreachable for the
 * requests this slice exists to show.
 */
export async function resolveStaffBasis(client: PoolClient, row: { readonly id: string },
  edge: SessionSubmit | undefined, port: StaffEvidencePort | undefined, hasChannelRequests = false): Promise<Basis> {
  if (edge) { return await formBasisOf(client, edge); }
  const { rows: [manual] } = await client.query<{ present: boolean }>(`SELECT true AS present
    FROM foundation.request_staff_evidence WHERE request_id=$1 AND purpose='MANUAL_INTAKE'`, [row.id]);
  // The origin table exists only on the channel-bearing profile, and an older profile
  // must not even be asked for it.
  const origin = hasChannelRequests ? await channelOriginOf(client, row.id) : undefined;
  const clientAccess = clientAccessOf(origin);
  if (manual) {
    const basis = await manualBasisOf(client, row, port);
    return clientAccess === undefined ? basis : { ...basis, clientAccess };
  }
  if (!origin) { return deny('NOT_FOUND'); }
  // The registry predicate rechecks consent and its evidence. Stale evidence yields a
  // restricted projection for a request with a reviewed origin.
  const live = async () => await channelBasisLive(client, row.id, hasChannelRequests);
  const allowed = await live();
  return { historical: allowed, current: allowed, expiresAtMs: null, historicalLive: live, recheck: live,
    ...(clientAccess === undefined ? {} : { clientAccess }) };
}
