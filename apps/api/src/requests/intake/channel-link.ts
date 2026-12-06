/**
 * P07-03a · web channel link (docs/P07-03-CONTRACT.md §2).
 *
 * One one-time link per submitted web request, opened by the ORIGINAL F session,
 * claimed by a verified private platform account and confirmed back in that same
 * form. The module is a set of functions over the caller's already-open
 * transaction, exactly like `channel.ts`: the SERVICE owns the transaction, the
 * F anchor and its live recheck, and this module owns the state machine.
 *
 * Five rules shape the code, and each of them is a refusal, not a comment:
 *
 *   1. **The link is a request, never a permission.** Claiming it writes nothing
 *      that grants access: no origin, no binding, no consent. Only CONFIRM does,
 *      and only through the P05 effect writer.
 *   2. **F authority is never taken from a bare id.** Issue, Read and Confirm take
 *      a `LinkSession` the service built from `prepareRequestProof(...).lock()`,
 *      so the anchor is locked, live, CSRF-checked and rechecked before commit.
 *   3. **The candidate is fixed once.** A second endpoint on the same link is
 *      `LINK_CANDIDATE_CHANGED`; replacing it needs a new Issue with a new linkId,
 *      which revokes the previous one (contract §2.6).
 *   4. **A foreign link is a missing link.** The token is verified BEFORE any state
 *      is examined, and every refusal that does not depend on a valid token is the
 *      same `NOT_FOUND`, so a caller cannot learn that somebody else's row exists.
 *      `LINK_SESSION_MISMATCH` never leaves this module at all (contract §2, O5).
 *   5. **The token is stored only as a keyed digest.** The plaintext token exists
 *      in the returned structure of `issueChannelLink` and nowhere else.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelProof, P07Environment, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { canonicalJson } from '../../infrastructure/admission/proof.js';
import { activeKey, keyById, ringKeys } from '../crypto/keyring.js';
import type { KeyringConfig } from '../crypto/keyring.js';
import { CandidateEnvelopeError, openCandidateSnapshot, sealCandidateSnapshot } from '../crypto/channel-link-envelope.js';
import type { CandidateSnapshot } from '../crypto/channel-link-envelope.js';
import type { PayloadKeySlotRef, PayloadKeySlots, PayloadKeyWrap } from '../crypto/payload-key-directory.js';
import type { RequestStatus } from '../workflow/registry.js';
import { decide } from '../workflow/registry.js';
import { decideContinuation, hasContradictoryProof } from '../identity/continuation.js';
import type { ActivityPolicyPort, OwnershipBasisPort } from '../identity/continuation.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import { deny, RequestFailure } from './errors.js';
import { lockNumber, recordChannelConsent, recordProof, requireProof,
  touchChannelEndpoint } from './channel.js';
import type { ChannelConnection } from './channel.js';
import { boundConsent, dbClock, lockConsent, submitEdge } from './basis.js';
import type { SessionSubmit } from './basis.js';
import { requestRow, updateRequestRow } from './store.js';
import { requestRepresentation, writeEffect } from './effects.js';
import type { EffectReceipt } from './effects.js';
import { lockConnectionShared, readConnectionGate } from './channel-availability.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function safeTextEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

/** The internal states of a link (contract §5, transitions table). */
export type ChannelLinkState = 'ISSUED' | 'CANDIDATE' | 'CONFIRMED' | 'EXPIRED' | 'REVOKED';

/**
 * The external vocabulary the original form sees. It is a PROJECTION, not a second
 * state machine: `ISSUED` reads as `PENDING` and `CANDIDATE` as `CLAIMED`, because
 * those are the two things the customer can be told about their own link.
 */
export type ChannelLinkPublicState = 'PENDING' | 'CLAIMED' | 'CONFIRMED' | 'EXPIRED' | 'REVOKED';

export function publicLinkState(state: ChannelLinkState): ChannelLinkPublicState {
  return state === 'ISSUED' ? 'PENDING' : state === 'CANDIDATE' ? 'CLAIMED' : state;
}

/** The safe projection of one link. It never carries the raw token or the number. */
export interface ChannelLinkView {
  readonly linkId: string;
  readonly state: ChannelLinkPublicState;
  /** Strong validator of the candidate; `null` before CLAIM. */
  readonly candidateVersion: number | null;
  /** Server-built mask of the last digits of the admitted number; `null` before CLAIM. */
  readonly candidateMask: string | null;
  /** The pairing challenge the original form must echo on CONFIRM; `null` before CLAIM. */
  readonly pairing: string | null;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface ChannelLinkIssueResult extends ChannelLinkView {
  /** The ONE moment the raw token exists. It is never stored and never re-read. */
  readonly token: string;
  readonly replayed: boolean;
}

/**
 * §2.3 — the E next action the original form is told to take.
 *
 * It is a PROJECTION of the live E permits (§2.5) onto the link's own state, never a
 * caller-supplied value: the form must not be invited to confirm a candidate whose
 * permits are gone, and a link that cannot be used any more must say so instead of
 * silently repeating `CONFIRM`.
 */
export type ChannelLinkNextAction = 'AWAIT_CLAIM' | 'CONFIRM' | 'WAIT_FOR_PERMITS' | 'REISSUE' | 'NONE';

/**
 * §2.3 — the safe projection of one link for its ORIGINAL form session.
 *
 * `nextAction` is part of the read and not of the issue receipt: the receipt describes
 * the moment the link was created, while the next action describes what to do NOW.
 */
export interface ChannelLinkReadResult extends ChannelLinkView {
  readonly nextAction: ChannelLinkNextAction;
}

/**
 * The claim answer.
 *
 * It is NEUTRAL by contract §2.2: the platform is told that the link was accepted
 * and nothing else. It names no state, no version, no mask and no request, so the
 * answer is the same for a first claim, for a re-claim of the fixed candidate and
 * for a link whose owner has since confirmed — a caller cannot use CLAIM to watch
 * somebody else's link progress. The original FORM learns the candidate version,
 * the mask and the pairing through Read, which only its own session can call.
 */
export interface ChannelLinkClaimResult {
  readonly accepted: true;
}

export interface ChannelLinkConfirmResult {
  readonly linkId: string;
  readonly state: ChannelLinkPublicState;
  readonly requestId: string;
  readonly publicNumber: string;
  readonly status: RequestStatus;
  readonly version: number;
  readonly replayed: boolean;
}

/**
 * The locked F authority of the ORIGINAL form session.
 *
 * The service builds it from `prepareRequestProof(proof, true).lock(client)`, so
 * `sessionId` is an anchor that is locked for this transaction and `recheck` is the
 * live re-read (expiry + CSRF) the caller must run after its last wait. Passing a
 * bare id instead would let the state machine act without any F authority at all.
 */
export interface LinkSession {
  readonly sessionId: string;
  readonly recheck: () => Promise<Date>;
}

/* -------------------------------------------------------------------------- */
/* Rows                                                                        */
/* -------------------------------------------------------------------------- */

interface LinkRow {
  readonly id: string;
  readonly request_id: string;
  readonly session_id: string;
  readonly provider: P07Provider;
  readonly connection_id: string;
  readonly catalog_version_id: string;
  readonly option_version_id: string;
  readonly token_hash: Buffer;
  readonly token_key_id: string;
  readonly issued_at: Date;
  readonly expires_at: Date;
  readonly state: ChannelLinkState;
  readonly candidate_version: number | null;
  readonly candidate_endpoint_id: string | null;
  readonly candidate_proof_id: string | null;
  readonly candidate_digest: Buffer | null;
  readonly candidate_mask: string | null;
  readonly claimed_at: Date | null;
  /**
   * §2.6: the attempts this link has already absorbed.
   *
   * It is read on the claim path because the bound is enforced against the LOCKED row,
   * not only against the counter `spendClaimAttempt` returned: a caller that skipped the
   * durable spend must still meet the limit.
   */
  readonly claim_attempts: number;
  readonly consumed_event_id: string | null;
  readonly consumed_at: Date | null;
}

const LINK_COLUMNS = `id,request_id,session_id,provider,connection_id,catalog_version_id,option_version_id,
  token_hash,token_key_id,issued_at,expires_at,state,candidate_version,candidate_endpoint_id,
  candidate_proof_id,candidate_digest,candidate_mask,claimed_at,claim_attempts,consumed_event_id,consumed_at`;

/* -------------------------------------------------------------------------- */
/* Token and pairing challenge                                                 */
/* -------------------------------------------------------------------------- */

/**
 * A link token is 32 random bytes in the URL-safe alphabet. It is NOT a JWT and
 * carries nothing: the linkId is the public selector, the token is the secret.
 */
const TOKEN_BYTES = 32;
/** How many Issue attempts a collision on the token digest may take. */
const TOKEN_ATTEMPTS = 3;

export function mintLinkToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

function digestOf(material: Buffer, domain: string, value: string): Buffer {
  return createHmac('sha256', material).update(Buffer.from(`${domain}:${value}`, 'utf8')).digest();
}

/** The keyed digest of a token: an unkeyed hash would let a leaked table be enumerated. */
export function linkTokenHash(ring: KeyringConfig, token: string): { keyId: string; digest: Buffer } {
  const key = activeKey(ring, 'IDEMPOTENCY_HMAC');
  return { keyId: key.keyId, digest: digestOf(key.material, 'p07/link/v1', token) };
}

/**
 * The pairing challenge is bound to the CANDIDATE, not to either side: it is the
 * value the original form echoes back, so a forwarded link without the customer's
 * confirmation cannot complete. It is DERIVED, not stored, so re-reading the same
 * candidate yields the same challenge without a second secret column.
 */
export function pairingChallenge(ring: KeyringConfig, linkId: string, candidateVersion: number,
  candidateProofId: string, tokenKeyId?: string): string {
  const key = tokenKeyId === undefined
    ? activeKey(ring, 'IDEMPOTENCY_HMAC')
    : keyById(ring, 'IDEMPOTENCY_HMAC', tokenKeyId);
  return digestOf(key.material, 'p07/link/pairing/v1',
    canonicalJson([linkId, candidateVersion, candidateProofId])).toString('base64url');
}

/** Constant-time comparison of a presented token against the stored digest. */
export function tokenMatches(ring: KeyringConfig, row: Pick<LinkRow, 'token_key_id' | 'token_hash'>, token: string): boolean {
  let expected: Buffer;
  try { expected = digestOf(keyById(ring, 'IDEMPOTENCY_HMAC', row.token_key_id).material, 'p07/link/v1', token); }
  catch { return false; }
  return expected.length === row.token_hash.length && timingSafeEqual(expected, row.token_hash);
}

/**
 * The journal scope of a claiming platform account.
 *
 * The raw subject is NEVER written: the journal is append-only and long-lived, and
 * a platform account id is an identifier of a person. A keyed digest keeps the
 * replay lookup exact without storing the identifier itself.
 */
export function claimActorScope(ring: KeyringConfig, channel: Pick<P07ChannelContext, 'connectionId' | 'subject'>,
  tokenKeyId?: string): string {
  const key = tokenKeyId === undefined
    ? activeKey(ring, 'IDEMPOTENCY_HMAC')
    : keyById(ring, 'IDEMPOTENCY_HMAC', tokenKeyId);
  return `C:${channel.connectionId}:${digestOf(key.material, 'p07/link/claim-scope/v1', channel.subject)
    .toString('base64url')}`;
}

/**
 * `AC-P1-2` (§4.2 of `P07-MAX-CONTRACT`): resolve a SINGLE deep-link token to its link id.
 *
 * The adapter receives only the opaque token (MAX `bot_started` payload `link_<token>`),
 * so the link id is recovered by trying every accepted `IDEMPOTENCY_HMAC` key: the token
 * is stored ONLY as a keyed digest, and a key rotation must not make an already issued
 * link unresolvable. A token that matches nothing is the same neutral `NOT_FOUND` a
 * missing link gets; the link's STATE is judged by `readChannelLink`/`claimChannelLink`,
 * never here.
 */
export async function resolveChannelLinkIdByToken(client: PoolClient, ring: KeyringConfig,
  token: string): Promise<{ readonly linkId: string }> {
  if (token.length === 0) { return deny('NOT_FOUND'); }
  for (const key of ringKeys(ring, 'IDEMPOTENCY_HMAC')) {
    const { rows: [row] } = await client.query<{ id: string }>(
      `SELECT id FROM foundation.channel_link_challenges WHERE token_hash=$1`,
      [digestOf(key.material, 'p07/link/v1', token)]);
    if (row) { return { linkId: row.id }; }
  }
  return deny('NOT_FOUND');
}

/* -------------------------------------------------------------------------- */
/* Number mask                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The mask is built on the SERVER from the number the adapter normalized and the
 * proof admitted — never from a body field, which would let a caller display
 * somebody else's digits.
 */
export function maskNumber(e164: string): string {
  const digits = e164.replace(/\D/gu, '');
  if (digits.length < 8) { return deny('INVALID_REQUEST'); }
  return `+${digits.slice(0, 1)}${'*'.repeat(digits.length - 5)}${digits.slice(-4)}`;
}

/* -------------------------------------------------------------------------- */
/* Ports                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Everything the link state machine needs from the composition. None of these is
 * a database handle, so no function here can open its own transaction.
 */
/** The SAVED `request_channel_choices` row a readiness/peek port resolves (P07-06 §4.6). */
export interface SavedChoiceInput {
  readonly provider: P07Provider; readonly catalogVersionId: string;
  readonly optionVersionId: string; readonly readinessBasisId: string;
}

export interface ChannelLinkPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly revocationGate?: RevocationRuntimeGate;
  /**
   * ENVELOPE namespace: the environment the keyring and the sealed snapshots belong
   * to. It is the AAD of `sealCandidateSnapshot`/`openCandidateSnapshot` and the
   * namespace of the payload key slots, and it is a composition label, not a platform
   * fact. It must never be compared with `channel_connections.environment`.
   */
  readonly environment: string;
  /**
   * CHANNEL namespace: the VERIFIED platform environment of this composition
   * (`foundation.channel_connections.environment`, `P07Environment`). It is the only
   * value that may be presented as `P07ChannelContext['environment']`: that value
   * namespaces the number digest (§4.1 step 6) and is compared with the connection row
   * by `lockConnection`. Keeping it separate from the envelope namespace is what stops
   * a composition label from being mistaken for a platform fact.
   */
  readonly channelEnvironment: P07Environment;
  readonly activityPolicy: ActivityPolicyPort;
  readonly ownership?: OwnershipBasisPort;
  /** The immutable workflow package of this composition. */
  readonly policyId: string;
  readonly workflow: (client: PoolClient, policyId: string) => Promise<string>;
  /** Wall-clock lifetime of one link; the composition sets it, fixtures override it. */
  readonly linkTtlMs: number;
  /** §2.6: the bounded number of claim attempts one link admits. */
  readonly claimAttempts: number;
  /**
   * The TWO E permits of §2.5 for an exact connection/endpoint/request: technical
   * PLATFORM/SERVICE and APP_OPT_IN/SERVICE.
   *
   * They are separate facts, so the port answers them separately: a single boolean
   * cannot tell "the platform layer is fine but the customer's opt-in lapsed" from the
   * reverse, and §2.5 requires BOTH to hold at the decision boundary AND to still hold
   * when the transition commits. An unknown or absent permit is `false`, never a throw,
   * so a missing permit leaves the request waiting instead of failing the form.
   */
  readonly permits: (client: PoolClient, input: {
    readonly provider: P07Provider; readonly connectionId: string;
    readonly endpointId: string; readonly requestId: string;
  }) => Promise<{ readonly platform: boolean; readonly optIn: boolean }>;
  /**
   * The server-side readiness of an exact saved provider choice (A–D of P07-06).
   *
   * The input is the SAVED `request_channel_choices` row — provider, catalog
   * version, option version and the recorded `readiness_basis_id` — never a
   * caller-supplied connection. The port returns the ONE connection the reviewed
   * basis resolves to, so the composition cannot be tempted to guess "the single
   * active connection of this provider" (a guess that silently binds a customer to
   * whichever connection happened to be created first).
   */
  readonly readiness: (client: PoolClient, input: SavedChoiceInput) => Promise<{ readonly connectionId: string } | undefined>;
  /**
   * P07-06 §4.4: a NON-blocking peek of the connection the saved choice resolves to (no `FOR SHARE`,
   * no `readiness`), used by `issueChannelLink` BEFORE node (2) `p07_connection_lock_key` so the
   * blocking `readiness` (`(5)+(6) FOR SHARE`) is only ever called after nodes (2), (3), (4).
   * Optional: when absent, `readiness` is used (legacy stubs with an empty 040 catalog).
   */
  readonly peekChoiceConnection?: (client: PoolClient, input: SavedChoiceInput)
    => Promise<{ readonly connectionId: string } | undefined>;
  /** The document version of the consent text the customer was shown at CONFIRM. */
  readonly consentDocumentVersion: (client: PoolClient) => Promise<string>;
  /** Composition gate for `SYNTHETIC_TEST` channel proofs. */
  readonly syntheticChannel?: (channel: P07ChannelContext) => boolean;
  /** Internal structured journal sink for non-public diagnostics such as `LINK_SESSION_MISMATCH`. */
  readonly recordInternalAttempt?: (attempt: ChannelLinkInternalAttempt) => void | Promise<void>;
}

export interface ChannelLinkInternalAttempt {
  readonly operation: 'READ' | 'CONFIRM';
  readonly linkId: string;
  readonly actorSessionId: string;
  readonly reason: 'LINK_SESSION_MISMATCH';
}

async function reportSessionMismatch(ports: ChannelLinkPorts,
  attempt: ChannelLinkInternalAttempt): Promise<void> {
  if (ports.recordInternalAttempt === undefined) { return; }
  try {
    await ports.recordInternalAttempt(attempt);
  } catch {
    // Internal attempt logging must never turn a foreign link's neutral 404 NOT_FOUND
    // into an error (e.g. 503 NOT_READY) that would distinguish it from a missing link.
  }
}

/* -------------------------------------------------------------------------- */
/* The E permits over the live channel tables (§5.2)                           */
/* -------------------------------------------------------------------------- */

const endpointPermissionsCache = new WeakMap<object, true>();

/**
 * Whether migration `044` created `foundation.channel_endpoint_permissions` in the
 * database behind `client`. Caches only `true` per client, so a pool client opened before
 * the migration re-checks until the table appears (the same rule as
 * `hasChannelConnectionControls` in `channel-availability.ts`).
 */
export async function hasChannelEndpointPermissions(
  client: Pick<PoolClient, 'query'>,
): Promise<boolean> {
  if (endpointPermissionsCache.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    `SELECT pg_catalog.to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL AS present`);
  if (row?.present === true) {
    endpointPermissionsCache.set(client, true);
    return true;
  }
  return false;
}

/**
 * The DEFAULT `ChannelLinkPorts.permits` over the live channel tables (`§5.2`).
 *
 * `platform` is the technical permit: the connection must be `ACTIVE` and not in
 * maintenance (`coalesce(ctl.maintenance, false) = false`, through the pre-`040`-safe
 * `readConnectionGate`). `optIn` is the customer's permission to be messaged, read from
 * `foundation.channel_endpoint_permissions` when migration `044` created it:
 *   * TG / MAX — a `DENIED` row refuses; the ABSENCE of a row means `true` (the customer
 *     initiated the dialogue with the bot);
 *   * VK — only an `ALLOWED` row permits; absence or `DENIED` is `false`.
 * On a pre-`044` database (`to_regclass(...) IS NULL`) the pre-`044` behaviour is kept:
 * `optIn = true`.
 */
export const channelLinkPermits: ChannelLinkPorts['permits'] = async (client, input) => {
  const gate = await readConnectionGate(client, input.connectionId);
  const platform = gate?.state === 'ACTIVE' && !gate.maintenance;
  if (!await hasChannelEndpointPermissions(client)) { return { platform, optIn: true }; }
  const { rows: [permission] } = await client.query<{ permission_state: string }>(
    `SELECT permission_state FROM foundation.channel_endpoint_permissions WHERE endpoint_id=$1::uuid`,
    [input.endpointId]);
  const optIn = input.provider === 'VK'
    ? permission?.permission_state === 'ALLOWED'
    : permission?.permission_state !== 'DENIED';
  return { platform, optIn };
};

/* -------------------------------------------------------------------------- */
/* Pending intake context (channel_intake_builder_states, migration 044)       */
/* -------------------------------------------------------------------------- */

/**
 * The sealed envelope the inline-AEAD cipher of `channels/shared/inline-cipher.ts`
 * produces (`key_id`, wrapped DEK, nonce, ciphertext, tag, AAD context). This module only
 * STORES it in the `044` shape of `foundation.channel_intake_builder_states`; it never
 * invents a cipher of its own.
 */
export interface PendingIntakeEnvelope {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
}

/** The waiting flows that keep a proof/context between platform messages (`AC-P1-2`). */
export type PendingIntakeStepCode = 'A1_CLAIM' | 'G1_INVITE' | 'A3_BIND';

export interface PendingIntakeState {
  readonly stateId: string;
  readonly stepCode: PendingIntakeStepCode;
  readonly draftId: string | null;
  readonly envelope: PendingIntakeEnvelope;
  readonly stateVersion: number;
  readonly expiresAt: string;
}

const builderStatesCache = new WeakMap<object, true>();

/** Whether migration `044` created `foundation.channel_intake_builder_states`. */
export async function hasChannelIntakeBuilderStates(
  client: Pick<PoolClient, 'query'>,
): Promise<boolean> {
  if (builderStatesCache.has(client)) { return true; }
  const { rows: [row] } = await client.query<{ present: boolean }>(
    `SELECT pg_catalog.to_regclass('foundation.channel_intake_builder_states') IS NOT NULL AS present`);
  if (row?.present === true) {
    builderStatesCache.set(client, true);
    return true;
  }
  return false;
}

/**
 * Stores (or versions) the pending context of `A1_CLAIM` / `G1_INVITE` / `A3_BIND` — the
 * resolved link/invitation plus the sealed `P07ChannelProof` that must survive until
 * `applyChannelSubmit` (or the consent/binding step), because `D106` wipes `channel_inbox`
 * immediately. Returns `false` when the table is unavailable or a live A2 wizard owns
 * the actor's slot, including before the wizard opens a file draft.
 */
export async function savePendingIntakeState(client: PoolClient, input: {
  readonly context: P07ChannelContext;
  readonly stepCode: PendingIntakeStepCode;
  readonly draftId?: string | null;
  readonly envelope: PendingIntakeEnvelope;
  readonly expiresAt: string;
}): Promise<boolean> {
  if (!await hasChannelIntakeBuilderStates(client)) { return false; }
  const { rowCount } = await client.query(`
    INSERT INTO foundation.channel_intake_builder_states AS builder
      (id,connection_id,subject,draft_id,step_code,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,
       state_version,expires_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,pg_catalog.clock_timestamp())
    ON CONFLICT (connection_id, subject) WHERE submitted_at IS NULL DO UPDATE SET
      draft_id=CASE WHEN builder.expires_at <= pg_catalog.statement_timestamp() THEN EXCLUDED.draft_id
               ELSE COALESCE(EXCLUDED.draft_id, builder.draft_id) END,
      step_code=EXCLUDED.step_code,
      key_id=EXCLUDED.key_id,
      wrapped_dek=EXCLUDED.wrapped_dek,
      nonce=EXCLUDED.nonce,
      ciphertext=EXCLUDED.ciphertext,
      auth_tag=EXCLUDED.auth_tag,
      aad_context=EXCLUDED.aad_context,
      expires_at=EXCLUDED.expires_at,
      updated_at=pg_catalog.clock_timestamp(),
      state_version=builder.state_version + 1
    WHERE builder.expires_at <= pg_catalog.statement_timestamp()
       OR builder.step_code IN ('A1_CLAIM','G1_INVITE','A3_BIND')`,
  [randomUUID(), input.context.connectionId, input.context.subject, input.draftId ?? null, input.stepCode,
    input.envelope.keyId, input.envelope.wrappedDek, input.envelope.nonce, input.envelope.ciphertext,
    input.envelope.authTag, input.envelope.aadContext, input.expiresAt]);
  return rowCount === 1;
}

/** Reads the live pending context of this actor, if the `044` table exists. */
export async function readPendingIntakeState(client: PoolClient, input: {
  readonly context: P07ChannelContext;
}): Promise<PendingIntakeState | undefined> {
  if (!await hasChannelIntakeBuilderStates(client)) { return undefined; }
  const { rows: [row] } = await client.query<{ id: string; step_code: string; draft_id: string | null;
    key_id: string | null; wrapped_dek: Buffer | null; nonce: Buffer | null; ciphertext: Buffer | null;
    auth_tag: Buffer | null; aad_context: string | null; state_version: string; expires_at: Date }>(`
    SELECT id,step_code,draft_id,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,state_version,expires_at
      FROM foundation.channel_intake_builder_states
     WHERE connection_id=$1::uuid AND subject=$2 AND submitted_at IS NULL
       AND expires_at > pg_catalog.clock_timestamp()`,
  [input.context.connectionId, input.context.subject]);
  if (!row || row.key_id === null || row.wrapped_dek === null || row.nonce === null
    || row.ciphertext === null || row.auth_tag === null || row.aad_context === null) { return undefined; }
  if (row.step_code !== 'A1_CLAIM' && row.step_code !== 'G1_INVITE' && row.step_code !== 'A3_BIND') {
    return undefined;
  }
  return {
    stateId: row.id,
    stepCode: row.step_code,
    draftId: row.draft_id,
    envelope: { keyId: row.key_id, wrappedDek: row.wrapped_dek, nonce: row.nonce,
      ciphertext: row.ciphertext, authTag: row.auth_tag, aadContext: row.aad_context },
    stateVersion: Number(row.state_version),
    expiresAt: row.expires_at.toISOString(),
  };
}

/**
 * Scrub/delete the pending context through the `044` `SECURITY DEFINER` procedure (the
 * runtime role has no table-level `DELETE`). Returns `false` on a pre-`044` database.
 */
export async function clearPendingIntakeState(client: PoolClient, input: {
  readonly context: P07ChannelContext;
  readonly expectedStateId: string;
  readonly expectedVersion: number;
  readonly mode?: 'SCRUB' | 'DELETE';
}): Promise<boolean> {
  if (!await hasChannelIntakeBuilderStates(client)) { return false; }
  const { rows: [row] } = await client.query<{ cleared: boolean }>(
    `WITH expected AS MATERIALIZED (
       SELECT id FROM foundation.channel_intake_builder_states
        WHERE connection_id=$1::uuid AND subject=$2::varchar AND state_version=$3::bigint AND id=$5::uuid
          AND submitted_at IS NULL AND step_code IN ('A1_CLAIM','G1_INVITE','A3_BIND')
          AND expires_at > pg_catalog.clock_timestamp()
        FOR UPDATE
     )
     SELECT CASE WHEN EXISTS (SELECT 1 FROM expected)
       THEN foundation.channel_intake_builder_scrub_or_delete($1::uuid,$2::varchar,$3::bigint,$4::varchar)
       ELSE false END AS cleared`,
    [input.context.connectionId, input.context.subject, input.expectedVersion, input.mode ?? 'SCRUB', input.expectedStateId]);
  return row?.cleared === true;
}

/* -------------------------------------------------------------------------- */
/* Journal                                                                     */
/* -------------------------------------------------------------------------- */

export type LinkOperation = 'ISSUE' | 'CLAIM' | 'CONFIRM' | 'REVOKE' | 'EXPIRE';

export interface LinkJournalInput {
  readonly linkId: string;
  readonly requestId: string;
  readonly operation: LinkOperation;
  readonly actorScope: string;
  readonly actorId: string;
  readonly key: string;
  readonly body: unknown;
  readonly outcome: string;
  readonly endpointId?: string | null;
  readonly reason?: string | null;
}

/** The canonical intent of one journaled operation; the fingerprint hashes this. */
function journalFingerprint(ring: KeyringConfig, input: Pick<LinkJournalInput,
  'operation' | 'requestId' | 'linkId' | 'body'>): { keyId: string; digest: Buffer } {
  const key = activeKey(ring, 'IDEMPOTENCY_HMAC');
  return { keyId: key.keyId, digest: digestOf(key.material, `p07/link/op/v1:${input.operation}`,
    canonicalJson({ requestId: input.requestId, linkId: input.linkId, body: input.body })) };
}

/**
 * The append-only journal row of one link operation.
 *
 * The fingerprint is a keyed HMAC of the canonical intent, so the same key with a
 * different body is detectable without storing the body. The journal is
 * append-only, so an operation is written ONCE, after the row it describes exists.
 */
export async function recordLinkOperation(client: PoolClient, ring: KeyringConfig,
  input: LinkJournalInput): Promise<void> {
  const { keyId, digest } = journalFingerprint(ring, input);
  await client.query(`INSERT INTO foundation.channel_link_operations
      (id,request_id,link_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,outcome,endpoint_id,reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [randomUUID(), input.requestId, input.linkId, input.operation, input.actorScope, input.actorId,
    input.key, keyId, digest, input.outcome, input.endpointId ?? null, input.reason ?? null]);
}

interface JournalRow { readonly link_id: string; readonly key_id: string; readonly fingerprint: Buffer }

async function findLinkOperation(client: PoolClient, input: {
  readonly operation: LinkOperation; readonly actorScope: string; readonly key: string;
}): Promise<JournalRow | undefined> {
  const { rows: [row] } = await client.query<JournalRow>(`SELECT link_id,key_id,fingerprint
    FROM foundation.channel_link_operations
    WHERE actor_scope=$1 AND operation=$2 AND idempotency_key=$3`,
  [input.actorScope, input.operation, input.key]);
  return row;
}

/**
 * A stored journal row is a replay only when its fingerprint equals the intent of
 * the command being replayed, computed with the KEY THE ROW WAS WRITTEN WITH.
 *
 * Recomputing under the active key would make a legitimate replay fail after a key
 * rotation and, worse, would compare two different keys' digests. A different body
 * under the same key is `IDEMPOTENCY_KEY_REUSED`, never a silent replay.
 */
function sameIntentMatches(ring: KeyringConfig, stored: JournalRow,
  intent: { readonly operation: LinkOperation; readonly requestId: string;
    readonly linkId: string; readonly body: unknown }): boolean {
  let material: Buffer;
  try { material = keyById(ring, 'IDEMPOTENCY_HMAC', stored.key_id).material; }
  catch { return false; }
  const digest = digestOf(material, `p07/link/op/v1:${intent.operation}`,
    canonicalJson({ requestId: intent.requestId, linkId: intent.linkId, body: intent.body }));
  return stored.fingerprint.length === digest.length && timingSafeEqual(stored.fingerprint, digest);
}

function requireSameIntent(ring: KeyringConfig, stored: JournalRow,
  intent: { readonly operation: LinkOperation; readonly requestId: string;
    readonly linkId: string; readonly body: unknown }): void {
  let material: Buffer;
  try { material = keyById(ring, 'IDEMPOTENCY_HMAC', stored.key_id).material; }
  catch { return deny('NOT_READY'); }
  const digest = digestOf(material, `p07/link/op/v1:${intent.operation}`,
    canonicalJson({ requestId: intent.requestId, linkId: intent.linkId, body: intent.body }));
  if (stored.fingerprint.length !== digest.length || !timingSafeEqual(stored.fingerprint, digest)) {
    return deny('IDEMPOTENCY_KEY_REUSED');
  }
}

/* -------------------------------------------------------------------------- */
/* Issue                                                                       */
/* -------------------------------------------------------------------------- */

export interface IssueInput {
  readonly requestId: string;
  readonly session: LinkSession;
  readonly key: string;
  /** The ETag the form holds for the request; a mismatch is 412, never a silent retry. */
  readonly ifMatch: string;
}

interface SavedChoice {
  readonly provider: P07Provider;
  readonly catalog_version_id: string;
  readonly option_version_id: string;
  readonly readiness_basis_id: string;
}

/**
 * The exact saved provider choice of a request, with the connection the reviewed
 * readiness basis resolves to.
 *
 * The provider, catalog version, option version and readiness basis come from the
 * SAVED `request_channel_choices` row — never from the body — and the connection is
 * resolved by the server port from that basis. §2.1: an unresolvable or no longer
 * ready choice is `CHANNEL_NOT_READY`, not a fallback to another connection.
 */
async function savedChoice(client: PoolClient, ports: ChannelLinkPorts,
  requestId: string, mode: 'PEEK' | 'READY' = 'READY'): Promise<SavedChoice & { readonly connection_id: string }> {
  const { rows: [choice] } = await client.query<{
    provider: P07Provider; catalog_version_id: string; option_version_id: string;
    readiness_basis_id: string;
  }>(`SELECT provider,catalog_version_id,option_version_id,readiness_basis_id
    FROM foundation.request_channel_choices WHERE request_id=$1`, [requestId]);
  if (!choice) { return deny('CHANNEL_NOT_READY'); }
  // D21: VK proof is closed, so a VK link cannot be issued even for a legacy wait.
  if (choice.provider === 'VK') { return deny('CHANNEL_NOT_READY'); }
  // P07-06 §4.4: the PEEK never blocks; only the READY call takes (5)+(6) FOR SHARE.
  const resolve = mode === 'PEEK' ? ports.peekChoiceConnection ?? ports.readiness : ports.readiness;
  const resolved = await resolve(client, { provider: choice.provider,
    catalogVersionId: choice.catalog_version_id, optionVersionId: choice.option_version_id,
    readinessBasisId: choice.readiness_basis_id });
  if (!resolved) { return deny('CHANNEL_NOT_READY'); }
  return { provider: choice.provider, catalog_version_id: choice.catalog_version_id,
    option_version_id: choice.option_version_id, readiness_basis_id: choice.readiness_basis_id,
    connection_id: resolved.connectionId };
}

/**
 * The LIVE legal basis of the original web submission (§2.1/§2.4).
 *
 * Issue does not create a request, and Confirm closes one, but both hand the channel
 * the right to act on a submission, so the consent that authorised that submission must
 * still be current and unrevoked — not merely at submit time. The document is locked
 * exactly as the P05 submit path locks it, so a concurrent withdrawal is serialised
 * against this read, and the lock is taken BEFORE the request row, which is the order
 * P05's `submitForm` and the channel submit use.
 *
 * The caller passes the submit edge it already resolved for its own session, so the
 * edge is verified once and the basis is judged on that exact edge.
 */
async function lockLiveSubmitBasis(client: PoolClient, edge: SessionSubmit): Promise<void> {
  if (!await lockConsent(client, edge)) { return deny('CONSENT_REQUIRED'); }
  const consent = await boundConsent(client, edge);
  if (!consent?.current || !consent.granted) { return deny('CONSENT_REQUIRED'); }
}

/**
 * §2.1 — Issue.
 *
 * The request must be a submitted web request waiting for its messenger, the
 * caller must be its ORIGINAL F session (a locked, live anchor — rule 2 above), the
 * saved provider must be admitted by the composition (A–D) and — while D21 keeps VK
 * proof closed — a VK link is `CHANNEL_NOT_READY` even for a legacy waiting request.
 *
 * A new key on an already issued link REVOKES it and issues a new one; the revoked
 * row keeps its history and can never be reopened.
 */
export async function issueChannelLink(client: PoolClient, ports: ChannelLinkPorts,
  input: IssueInput): Promise<ChannelLinkIssueResult> {
  // The live F proof is taken BEFORE the command reads anything, and the clock it
  // returns is deliberately NOT used as T0: the new window must be measured from the
  // instant the work is done, not from the instant it started (§2.6).
  await input.session.recheck();
  const actorScope = `F:${input.session.sessionId}`;
  // The canonical body of an Issue is its request plus the validator the form held
  // when it asked. The provider is read from the SAVED choice on the server, so it
  // is not part of the intent; `ifMatch` IS, because §2.6 requires a replay to answer
  // the ORIGINAL receipt for the ORIGINAL validator — a retry that silently accepted a
  // different ETag would be a second command wearing the first one's key.
  const intent = { operation: 'ISSUE' as const, requestId: input.requestId, linkId: '',
    body: { requestId: input.requestId, ifMatch: input.ifMatch } };
  // The submit edge is the ownership proof of this session over this request.
  const edge = await submitEdge(client, { requestId: input.requestId });
  if (!edge || edge.session_id !== input.session.sessionId) { return deny('NOT_FOUND'); }

  // §2.6: the replay window opens after live authorization of this same F and
  // BEFORE the fresh If-Match/TTL checks of a new command. The live basis is checked
  // BEFORE the replay lookup, because a replay is an answer given under live access —
  // not a way to re-read a link after its consent was withdrawn.
  const previous = await findLinkOperation(client, { operation: 'ISSUE', actorScope, key: input.key });
  if (previous) {
    await lockLiveSubmitBasis(client, edge);
    requireSameIntent(ports.ring, previous, { ...intent, linkId: previous.link_id });
    const replay = await linkById(client, previous.link_id);
    if (!replay || replay.request_id !== input.requestId) { return deny('NOT_READY'); }
    await input.session.recheck();
    return issuedView(replay);
  }

  // Unlocked consent pre-check before acquiring the shared connection lock and then
  // locking legal_documents (`lockLiveSubmitBasis`) in the canonical global order.
  const previewConsent = await boundConsent(client, edge);
  if (!previewConsent?.current || !previewConsent.granted) { return deny('CONSENT_REQUIRED'); }
  const preview = await requestRow(client, input.requestId, false);
  if (!preview) { return deny('NOT_FOUND'); }
  if (requestRepresentation('F', preview, true).etag !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
  if (preview.status !== 'WAITING_TELEGRAM_LINK' && preview.status !== 'WAITING_CHANNEL_LINK') {
    return deny('LINK_ALREADY_USED');
  }
  const previewChoice = await savedChoice(client, ports, input.requestId, 'PEEK');
  await lockConnectionShared(client, previewChoice.connection_id);
  // P07-06 §4.4 п.6 / §4.6: maintenance and SUSPENDED are both CHANNEL_NOT_READY on Issue.
  const conn = await readConnectionGate(client, previewChoice.connection_id);
  if (!conn || conn.state !== 'ACTIVE' || conn.maintenance || conn.environment !== ports.channelEnvironment
    || conn.provider !== previewChoice.provider) {
    return deny('CHANNEL_NOT_READY');
  }

  await lockLiveSubmitBasis(client, edge);
  const racedPrevious = await findLinkOperation(client, { operation: 'ISSUE', actorScope, key: input.key });
  if (racedPrevious) {
    requireSameIntent(ports.ring, racedPrevious, { ...intent, linkId: racedPrevious.link_id });
    const replay = await linkById(client, racedPrevious.link_id);
    if (!replay || replay.request_id !== input.requestId) { return deny('NOT_READY'); }
    await input.session.recheck();
    return issuedView(replay);
  }

  const row = await requestRow(client, input.requestId, true);
  if (!row) { return deny('NOT_FOUND'); }
  // The form's ETag must describe the row we are about to act on.
  if (requestRepresentation('F', row, true).etag !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
  if (row.status !== 'WAITING_TELEGRAM_LINK' && row.status !== 'WAITING_CHANNEL_LINK') { return deny('LINK_ALREADY_USED'); }
  const choice = await savedChoice(client, ports, input.requestId);
  if (choice.connection_id !== previewChoice.connection_id) { return deny('CHANNEL_NOT_READY'); }
  const workflow = await ports.workflow(client, row.intake_policy_revision_id);
  const decision = decide({ workflowVersion: workflow, command: 'CompleteChannelLink', actor: 'F+CLAIMANT',
    status: row.status, type: row.type });
  if (decision.decision !== 'EXECUTABLE') { return deny('CHANNEL_NOT_READY'); }

  // §2.6: an ALREADY EXPIRED link becomes EXPIRED; only a link that is still open
  // (ISSUED or CANDIDATE) is REVOKED. The distinction is observable — Read projects
  // both, and Confirm answers LINK_EXPIRED for the first and LINK_ALREADY_USED for the
  // second — so collapsing them into REVOKED would both misreport history and cost
  // the caller the specific refusal the contract promises. The transition is decided
  // by the DB clock, under the row lock, not by the caller's `now`.
  const open = await client.query<{ id: string; expires_at: Date; state: string }>(
    `SELECT id,expires_at,state FROM foundation.channel_link_challenges
     WHERE session_id=$1 AND state IN ('ISSUED','CANDIDATE') FOR UPDATE`, [input.session.sessionId]);
  const dbNow = await dbClock(client);
  for (const stale of open.rows) {
    const expired = stale.expires_at.getTime() <= dbNow.getTime();
    await client.query(`UPDATE foundation.channel_link_challenges
      SET state=$2,candidate_mask=NULL WHERE id=$1`, [stale.id, expired ? 'EXPIRED' : 'REVOKED']);
    await client.query('SELECT foundation.channel_link_clear_candidate($1)', [stale.id]);
    await recordLinkOperation(client, ports.ring, { linkId: stale.id, requestId: input.requestId,
      operation: expired ? 'EXPIRE' : 'REVOKE', actorScope, actorId: input.session.sessionId,
      key: randomUUID(), body: { requestId: input.requestId, reason: expired ? 'EXPIRED' : 'REISSUED' },
      outcome: expired ? 'EXPIRED' : 'REVOKED', reason: expired ? 'EXPIRED' : 'REISSUED' });
  }

  // The new window starts at the clock taken AFTER every wait of this command. A TTL
  // measured from a clock read before the revocation loop above would hand the form a
  // window that was already partly spent by the very work that issued it.
  const issuedAt = await dbClock(client);
  const expiresAt = new Date(issuedAt.getTime() + ports.linkTtlMs);
  for (let attempt = 0; attempt < TOKEN_ATTEMPTS; attempt += 1) {
    const token = mintLinkToken();
    const { keyId, digest } = linkTokenHash(ports.ring, token);
    const id = randomUUID();
    const inserted = await client.query(`INSERT INTO foundation.channel_link_challenges
        (id,request_id,session_id,provider,connection_id,catalog_version_id,option_version_id,
         token_hash,token_key_id,issued_at,expires_at,state)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'ISSUED') ON CONFLICT (token_hash) DO NOTHING`,
    [id, input.requestId, input.session.sessionId, choice.provider, choice.connection_id,
      choice.catalog_version_id, choice.option_version_id, digest, keyId, issuedAt, expiresAt]);
    if (inserted.rowCount !== 1) { continue; }
    await recordLinkOperation(client, ports.ring, { linkId: id, requestId: input.requestId, operation: 'ISSUE',
      actorScope, actorId: input.session.sessionId, key: input.key,
      body: { requestId: input.requestId, ifMatch: input.ifMatch }, outcome: 'ISSUED' });
    const created: LinkRow = { id, request_id: input.requestId, session_id: input.session.sessionId,
      provider: choice.provider, connection_id: choice.connection_id,
      catalog_version_id: choice.catalog_version_id, option_version_id: choice.option_version_id,
      token_hash: digest, token_key_id: keyId, issued_at: issuedAt, expires_at: expiresAt, state: 'ISSUED',
      candidate_version: null, candidate_endpoint_id: null, candidate_proof_id: null,
      candidate_digest: null, candidate_mask: null, claimed_at: null, claim_attempts: 0,
      consumed_event_id: null, consumed_at: null };
    await input.session.recheck();
    return { ...viewOf(ports.ring, created, issuedAt), token, replayed: false };
  }
  return deny('QUOTA');
}

async function linkById(client: PoolClient, linkId: string): Promise<LinkRow | undefined> {
  const { rows: [row] } = await client.query<LinkRow>(
    `SELECT ${LINK_COLUMNS} FROM foundation.channel_link_challenges WHERE id=$1`, [linkId]);
  return row;
}

function viewOf(ring: KeyringConfig, row: LinkRow, now: Date): ChannelLinkView {
  const state = effectiveState(row, now);
  const candidate = state === 'CANDIDATE' || state === 'CONFIRMED';
  return { linkId: row.id, state: publicLinkState(state),
    candidateVersion: candidate ? row.candidate_version : null,
    candidateMask: candidate ? row.candidate_mask : null,
    pairing: candidate && row.candidate_version !== null && row.candidate_proof_id !== null
      ? pairingChallenge(ring, row.id, row.candidate_version, row.candidate_proof_id, row.token_key_id) : null,
    issuedAt: row.issued_at.toISOString(), expiresAt: row.expires_at.toISOString() };
}

/**
 * §2.6 — the receipt of an Issue, answered again for the same key and intent.
 *
 * The link keeps its identity and its window (both are immutable by guard), but its
 * STATE moves on. Re-projecting the CURRENT row would turn the answer into a status
 * report — "your link was claimed", "your link expired" — and a form that lost the
 * token would learn more than the original command told it. The replay is therefore
 * the ISSUE-TIME projection: PENDING, no candidate, no pairing, the window the link
 * was created with, and still no raw token.
 */
function issuedView(row: LinkRow): ChannelLinkIssueResult {
  return { linkId: row.id, state: publicLinkState('ISSUED'), candidateVersion: null,
    candidateMask: null, pairing: null, issuedAt: row.issued_at.toISOString(),
    expiresAt: row.expires_at.toISOString(), token: '', replayed: true };
}

/**
 * The expiry is decided by the DB clock, not by the caller: an open link past its
 * `expires_at` reads as `EXPIRED` without any writer having run.
 */
function effectiveState(row: LinkRow, now: Date): ChannelLinkState {
  if ((row.state === 'ISSUED' || row.state === 'CANDIDATE') && row.expires_at.getTime() <= now.getTime()) {
    return 'EXPIRED';
  }
  return row.state;
}

/* -------------------------------------------------------------------------- */
/* Read                                                                        */
/* -------------------------------------------------------------------------- */

export interface ReadInput {
  readonly requestId: string;
  /** The public selector; the form holds it after Issue and after every Read. */
  readonly linkId: string;
  readonly session: LinkSession;
}

/**
 * §2.3 — Read.
 *
 * Only the ORIGINAL F session sees its own link: the selector is the session AND
 * the linkId, so a foreign linkId is simply not found. The answer covers TERMINAL
 * states as well — a form that comes back after a confirmation must learn that the
 * link is `CONFIRMED` (and re-reading must not resurrect it), and a revoked or
 * expired link reads as such instead of vanishing.
 *
 * The E next action is part of the answer (§2.3): the permits of an exact
 * connection/endpoint/request are a server fact (§2.5), so the form is told to wait
 * instead of being invited to a confirmation the decision boundary would refuse.
 */
export async function readChannelLink(client: PoolClient, ports: ChannelLinkPorts,
  input: ReadInput): Promise<ChannelLinkReadResult> {
  await input.session.recheck();
  const row = await linkById(client, input.linkId);
  if (!row) { return deny('NOT_FOUND'); }
  if (row.session_id !== input.session.sessionId) {
    await reportSessionMismatch(ports, {
      operation: 'READ', linkId: row.id, actorSessionId: input.session.sessionId, reason: 'LINK_SESSION_MISMATCH',
    });
    return deny('NOT_FOUND');
  }
  if (row.request_id !== input.requestId) { return deny('NOT_FOUND'); }
  const edge = await submitEdge(client, { requestId: input.requestId });
  if (!edge) { return deny('NOT_FOUND'); }
  if (edge.session_id !== input.session.sessionId) {
    await reportSessionMismatch(ports, {
      operation: 'READ', linkId: row.id, actorSessionId: input.session.sessionId, reason: 'LINK_SESSION_MISMATCH',
    });
    return deny('NOT_FOUND');
  }
  const consent = await boundConsent(client, edge);
  if (!consent?.current || !consent.granted) { return deny('CONSENT_REQUIRED'); }
  // The permits of the candidate are a server fact that may WAIT (§2.5). The projection
  // must not be built from a time read before that wait: a link that expires while the
  // permits are being read would otherwise answer `CONFIRM` with a mask, inviting a
  // confirmation the decision boundary is certain to refuse. One fresh mark, taken
  // after every wait and after the second live recheck, feeds both the state and the
  // next action.
  const candidateEndpointId = row.candidate_endpoint_id;
  const permits = candidateEndpointId === null ? null
    : await ports.permits(client, { provider: row.provider, connectionId: row.connection_id,
      endpointId: candidateEndpointId, requestId: row.request_id });
  // BOTH permits must hold before the form is invited to confirm (§2.5).
  const live = permits === null ? null : permits.platform && permits.optIn;
  await input.session.recheck();
  const now = await dbClock(client);
  const state = effectiveState(row, now);
  return { ...viewOf(ports.ring, row, now), nextAction: nextActionOf(state, live) };
}

/**
 * §2.3 — the next action of one link, as a PURE projection of its state and its permits.
 *
 * `permits === null` means "there is no candidate to judge", which is a different fact
 * from "the permits are gone" (`false`): the first is a link that has not been claimed,
 * the second is a claim whose E evidence the server no longer accepts.
 */
export function nextActionOf(state: ChannelLinkState, permits: boolean | null): ChannelLinkNextAction {
  if (state === 'ISSUED') { return 'AWAIT_CLAIM'; }
  if (state === 'EXPIRED') { return 'REISSUE'; }
  if (state !== 'CANDIDATE' || permits === null) { return 'NONE'; }
  return permits ? 'CONFIRM' : 'WAIT_FOR_PERMITS';
}

/* -------------------------------------------------------------------------- */
/* Claim                                                                       */
/* -------------------------------------------------------------------------- */

export interface ClaimInput {
  readonly linkId: string;
  readonly token: string;
  readonly channel: P07ChannelContext;
  readonly proof: P07ChannelProof;
  readonly key: string;
  /** The customer's own acceptance of the current terms; not an implied yes. */
  readonly acceptedTerms: boolean;
  /** The consent act identifier of that acceptance. */
  readonly consentEvidenceRef: string;
  /**
   * The document VERSION whose text the customer actually accepted.
   *
   * The server compares it with the current document version and refuses when they
   * differ: an act that accepted an older revision must not be recorded against the
   * newer one (§2.2/§2.5, D74).
   */
  readonly consentDocumentVersionId: string;
  /**
   * The reservation `spendClaimAttempt` returned for THIS attempt.
   *
   * The bound is enforced ONCE, when the attempt is reserved, and the verdict is carried
   * here. Re-deciding it from the shared counter inside the claim would let a concurrent
   * later attempt push the counter past the limit and cancel an attempt that had already
   * been admitted — the budget would then reject lawful claims instead of bounding the
   * caller. A caller that never reserved cannot proceed at all.
   */
  readonly attempt: ClaimAttempt;
}

/** The verdict of one reserved claim attempt (§2.6). */
export interface ClaimAttempt {
  readonly linkId: string;
  /** The counter value this attempt took; it proves the attempt was really counted. */
  readonly sequence: number;
  readonly admitted: boolean;
  /**
   * The server's seal over `linkId` and `sequence`.
   *
   * A plain record could be reproduced by anyone who can write a number: the claim would
   * then accept a reservation that no spend produced, and the bound would bound nothing.
   * The seal is keyed with the same HMAC the rest of the slice uses, so only a real
   * `spendClaimAttempt` can mint a reservation this function will accept. It is not a
   * bearer credential — it says nothing on its own, it only proves the spend happened.
   */
  readonly seal: string;
}

/** The sealed form of a reservation (§2.6). */
function claimAttemptSeal(ring: KeyringConfig, linkId: string, sequence: number,
  admitted: boolean): string {
  return digestOf(activeKey(ring, 'IDEMPOTENCY_HMAC').material, 'p07/claim-attempt/v1',
    `${linkId}:${String(sequence)}:${admitted ? 'A' : 'R'}`).toString('hex');
}

/** Constant-time comparison of a reservation's seal against the one the server minted. */
function sealMatches(ring: KeyringConfig, attempt: ClaimAttempt): boolean {
  const expected = claimAttemptSeal(ring, attempt.linkId, attempt.sequence, attempt.admitted);
  const actual = Buffer.from(attempt.seal, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/**
 * §2.6 — spend one claim attempt of this link, DURABLY.
 *
 * The attempt is counted in its OWN transaction, which the service commits before the
 * claim decision runs — the same shape as the `T_quota` of contract §3. A counter that
 * incremented inside the decision's transaction would be rolled back by every refusal
 * it is supposed to count, so the bound would bound nothing and a caller could probe a
 * token for ever. Spending first is what makes the limit real.
 *
 * The order inside this function is the order of the claim itself:
 *   1. the TOKEN is verified first, because spending on a wrong token would let a
 *      stranger burn the budget of somebody else's link;
 *   2. the attempt is then spent BEFORE every other check — provider, terms, proof,
 *      connection, endpoint and the link's own verdict — so those refusals are counted
 *      too, not only the ones that happen to run after the increment.
 *
 * A TERMINAL link is not counted: migration 034 freezes `claim_attempts` once the link
 * is CONFIRMED/EXPIRED/REVOKED, that link can never be claimed again, and its refusal
 * is the same neutral `NOT_FOUND` either way. `false` means "the claim must not
 * proceed"; the caller answers that ONE neutral refusal.
 */
export async function spendClaimAttempt(client: PoolClient, ports: ChannelLinkPorts,
  input: Pick<ClaimInput, 'linkId' | 'token'> & Partial<Pick<ClaimInput,
    'channel' | 'key' | 'proof' | 'acceptedTerms' | 'consentDocumentVersionId' | 'consentEvidenceRef'>>): Promise<ClaimAttempt> {
  const probe = await linkById(client, input.linkId);
  if (!probe) { return deny('NOT_FOUND'); }
  if (!tokenMatches(ports.ring, probe, input.token)) { return deny('NOT_FOUND'); }
  // §2.6: a link that has ALREADY expired by the DB clock must not consume budget. Its
  // row is still ISSUED/CANDIDATE until a writer marks it EXPIRED, but no claim on it can
  // ever succeed, so charging for it would let an abandoned link exhaust the caller's
  // allowance without a single real attempt.
  const now = await dbClock(client);
  if (effectiveState(probe, now) !== 'ISSUED' && effectiveState(probe, now) !== 'CANDIDATE') {
    return { linkId: probe.id, sequence: 0, admitted: false, seal: '' };
  }
  if (input.channel !== undefined && input.key !== undefined && input.proof !== undefined
    && input.acceptedTerms === true
    && input.consentDocumentVersionId !== undefined && input.consentEvidenceRef !== undefined
    && probe.provider === input.channel.provider && probe.connection_id === input.channel.connectionId
    && input.channel.environment === ports.channelEnvironment
    && !(input.proof.method === 'SYNTHETIC_TEST' && (input.channel.environment !== 'SYNTHETIC'
      || ports.syntheticChannel?.(input.channel) !== true))
    && UUID_RE.test(input.key) && UUID_RE.test(input.consentDocumentVersionId) && UUID_RE.test(input.consentEvidenceRef)) {
    const scope = claimActorScope(ports.ring, input.channel, probe.token_key_id);
    const replay = await findLinkOperation(client, { operation: 'CLAIM', actorScope: scope, key: input.key });
    if (replay && replay.link_id === probe.id) {
      try {
        if (ports.revocationGate) { await ports.revocationGate.assertRuntimeReady(client); }
  const number = requireProof(ports.ring, input.channel, input.proof);
        if (sameIntentMatches(ports.ring, replay, {
          operation: 'CLAIM',
          requestId: probe.request_id,
          linkId: probe.id,
          body: {
            linkId: probe.id,
            candidateVersion: 1,
            numberDigest: number.digest.toString('hex'),
            consentDocumentVersionId: input.consentDocumentVersionId.toLowerCase(),
          },
        })) {
          const sequence = Math.max(1, probe.claim_attempts);
          return { linkId: probe.id, sequence, admitted: true,
            seal: claimAttemptSeal(ports.ring, probe.id, sequence, true) };
        }
      } catch {
        // Malformed/unadmitted proof on replay still spends an attempt below.
      }
    }
  }
  const spent = await client.query<{ claim_attempts: number }>(`UPDATE foundation.channel_link_challenges
    SET claim_attempts = claim_attempts + 1
    WHERE id=$1 AND state IN ('ISSUED','CANDIDATE') AND expires_at > clock_timestamp()
    RETURNING claim_attempts`, [probe.id]);
  const used = spent.rows[0]?.claim_attempts;
  if (used === undefined) { return { linkId: probe.id, sequence: 0, admitted: false, seal: '' }; }
  const admitted = used <= ports.claimAttempts;
  // The ONE place the bound is judged. The sequence AND the verdict travel together,
  // SEALED: the claim that follows never re-reads the shared counter, and nobody can
  // mint a reservation that no spend produced — nor flip a refused one to admitted.
  return { linkId: probe.id, sequence: used, admitted,
    seal: claimAttemptSeal(ports.ring, probe.id, used, admitted) };
}

/**
 * §2.2 — Claim.
 *
 * The token is verified BEFORE anything else, so every later refusal belongs to the
 * holder of a valid link and no refusal can be used as an existence oracle for
 * somebody else's row. The link is found by its PUBLIC id and proven by the token;
 * the proof is then admitted for exactly this platform account and this
 * provider/connection.
 *
 * What is stored is the endpoint, the proof, the digest, the server-built mask and
 * an encrypted snapshot of the admission verdict — nothing that would let the
 * customer read the request, and nothing that would let CLAIM act as a confirm.
 *
 * The attempt budget is NOT spent here: `spendClaimAttempt` has already committed it
 * in its own transaction, which is the only way a refusal can still be counted. This
 * function re-reads the bound on the locked row as a second line of defence.
 */
export async function claimChannelLink(client: PoolClient, ports: ChannelLinkPorts,
  input: ClaimInput): Promise<ChannelLinkClaimResult> {
  // The token and the provider/connection are checked on an UNLOCKED read first, so
  // the number and endpoint fences are taken before the link row — the same order
  // Confirm uses. Only after those waits is the link locked and re-read.
  const probe = await linkById(client, input.linkId);
  if (!probe || !tokenMatches(ports.ring, probe, input.token)) { return deny('NOT_FOUND'); }
  if (probe.provider !== input.channel.provider || probe.connection_id !== input.channel.connectionId) {
    return deny('NOT_FOUND');
  }
  const earlyState = effectiveState(probe, await dbClock(client));
  if (earlyState === 'CONFIRMED' || earlyState === 'EXPIRED' || earlyState === 'REVOKED') {
    return deny('NOT_FOUND');
  }
  if (input.proof.method === 'SYNTHETIC_TEST' && (input.channel.environment !== 'SYNTHETIC'
    || ports.syntheticChannel?.(input.channel) !== true)) {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  // The trusted context must name the configured channel namespace. Do this only
  // after token verification: an unknown/foreign link never reveals deployment
  // configuration, while a valid token with a mismatched namespace still fails closed.
  if (input.channel.environment !== ports.channelEnvironment) { return deny('CHANNEL_NOT_READY'); }
  if (!input.acceptedTerms) { return deny('LINK_CONFIRMATION_REQUIRED'); }
  if (!UUID_RE.test(input.consentDocumentVersionId)) { return deny('CONSENT_REQUIRED'); }
  if (!UUID_RE.test(input.consentEvidenceRef)) { return deny('INVALID_REQUEST'); }
  if (ports.revocationGate) { await ports.revocationGate.assertRuntimeReady(client); }
  const number = requireProof(ports.ring, input.channel, input.proof);
  // §2.2 and the global order of §5.1.2: the CONNECTION is fenced and proven ACTIVE
  // before the number and the endpoint. `lockConnection` takes the shared advisory
  // lock BEFORE it reads the row, so a concurrent SUSPEND cannot slip between the
  // state check and the candidate write that depends on it — without this, a
  // suspended connection could still fix a candidate, because the foreign keys prove
  // the row exists but never that it is still live.
  const connection = await lockClaimConnection(client, input.channel);
  if (connection.id !== input.channel.connectionId) { return deny('NOT_FOUND'); }
  await lockNumber(client, number);
  const endpoint = await lockClaimEndpoint(client, { connectionId: connection.id,
    subject: input.channel.subject });
  const row = await lockLink(client, input.linkId);
  if (!row) { return deny('NOT_FOUND'); }
  if (!tokenMatches(ports.ring, row, input.token)
    || row.provider !== input.channel.provider || row.connection_id !== input.channel.connectionId) {
    return deny('NOT_FOUND');
  }
  // T0 is taken AFTER the challenge row is locked, so the expiry is judged by the clock
  // that is current when the decision is made — not by one read before a lock that may
  // have blocked for the rest of the link's life.
  const now = await dbClock(client);
  const state = effectiveState(row, now);
  // Unavailable contexts are ONE answer: an expired, revoked or already confirmed
  // link is indistinguishable from a link this platform account never had.
  if (state === 'CONFIRMED' || state === 'EXPIRED' || state === 'REVOKED') {
    return deny('NOT_FOUND');
  }
  // A candidate fixed on ANOTHER endpoint is the same answer too: the platform must
  // not learn that somebody else already claimed this link.
  if (row.candidate_endpoint_id !== null && row.candidate_endpoint_id !== endpoint.id) {
    return deny('NOT_FOUND');
  }
  // §2.6: the attempt was reserved and judged BEFORE this transaction, and that verdict
  // is authoritative. Re-deciding from the shared counter here would be wrong twice: a
  // concurrent later attempt could push the counter past the limit and cancel an attempt
  // that had already been admitted, and a caller that never reserved would slip through.
  //
  // The reservation is accepted only if the server SEALED it: a plain record can be
  // reproduced by anyone who can write a number, and `Number.isSafeInteger` rejects the
  // `NaN`/`Infinity` that would otherwise pass every comparison below.
  if (input.attempt.linkId !== row.id || !input.attempt.admitted
    || !Number.isSafeInteger(input.attempt.sequence) || input.attempt.sequence < 1
    || row.claim_attempts < input.attempt.sequence
    || !sealMatches(ports.ring, input.attempt)) {
    return deny('NOT_FOUND');
  }
  const claimScope = claimActorScope(ports.ring, input.channel, row.token_key_id);
  const claimIntentBody = { linkId: row.id, candidateVersion: 1,
    numberDigest: number.digest.toString('hex'),
    consentDocumentVersionId: input.consentDocumentVersionId.toLowerCase() };
  // A repeated CLAIM key with a different intent is refused BEFORE any effect.
  const replay = await findLinkOperation(client, { operation: 'CLAIM', actorScope: claimScope,
    key: input.key });
  if (replay) {
    requireSameIntent(ports.ring, replay, { operation: 'CLAIM', requestId: row.request_id,
      linkId: row.id, body: claimIntentBody });
    return { accepted: true };
  }
  // P07-06 §4.6 (matrix): only a NEW claim is judged against the live channel —
  // maintenance/SUSPENDED is the neutral 404 (as `lockClaimConnection` always answered),
  // a saved choice that no longer resolves to THIS connection is 409 CHANNEL_NOT_READY.
  if (!connection.open) { return deny('NOT_FOUND'); }
  const claimChoice = await savedChoice(client, ports, row.request_id);
  if (claimChoice.connection_id !== row.connection_id) { return deny('CHANNEL_NOT_READY'); }
  // The candidate is fixed once: the same endpoint re-claiming is a no-op answer.
  if (row.candidate_endpoint_id !== null) { return { accepted: true }; }
  const currentDocVersion = await ports.consentDocumentVersion(client);
  if (!currentDocVersion || input.consentDocumentVersionId.toLowerCase() !== currentDocVersion.toLowerCase()) {
    return deny('CONSENT_REQUIRED');
  }
  // §2.2: the admission of a candidate reuses the P07-02 rule for CONTRADICTORY evidence
  // of this endpoint (§3.5). Without it a deferred candidate could fix an admission that
  // the resolver refuses at CONFIRM, and the form would learn that only after the
  // customer pressed the button. §3.5 makes that refusal neutral, and on this surface
  // neutral is `NOT_FOUND`.
  if (await hasContradictoryProof(client, endpoint.id, number, input.proof.admission)) {
    return deny('NOT_FOUND');
  }
  const proof = await recordClaimProof(client, { id: randomUUID(),
    connectionId: input.channel.connectionId, endpointId: endpoint.id, method: input.proof.method,
    senderLinkKind: input.proof.senderLink.kind, number, payloadSha256: input.proof.payloadSha256,
    issuedAt: input.proof.issuedAt, receivedAt: input.proof.admission.receivedAt,
    validUntil: input.proof.admission.validUntil });
  await touchChannelEndpoint(client, endpoint.id);
  const candidateVersion = 1;
  const mask = maskNumber(number.e164);
  const updated = await client.query(`UPDATE foundation.channel_link_challenges
    SET state='CANDIDATE',candidate_version=$2,candidate_endpoint_id=$3,candidate_proof_id=$4,
      candidate_digest=$5,candidate_mask=$6,claimed_at=$7
    WHERE id=$1 AND state='ISSUED'`,
  [row.id, candidateVersion, endpoint.id, proof.id, number.digest, mask, now]);
  if (updated.rowCount !== 1) { return deny('LINK_CANDIDATE_CHANGED'); }
  // The admission verdict (D61) and the consent act travel only inside this
  // envelope, and the envelope is bound to the endpoint it was admitted for.
  const snapshot: CandidateSnapshot = { method: input.proof.method,
    senderLink: JSON.stringify(input.proof.senderLink), payloadSha256: input.proof.payloadSha256,
    issuedAt: new Date(input.proof.issuedAt).toISOString(),
    receivedAt: new Date(input.proof.admission.receivedAt).toISOString(),
    validUntil: new Date(input.proof.admission.validUntil).toISOString(),
    fresh: input.proof.admission.fresh,
    consentEvidenceRef: input.consentEvidenceRef,
    consentDocumentVersionId: currentDocVersion.toLowerCase(), number: number.e164 };
  const sealed = sealCandidateSnapshot(ports.ring, { linkId: row.id, candidateVersion,
    endpointId: endpoint.id, environment: ports.environment }, snapshot);
  await client.query(`INSERT INTO foundation.channel_link_candidate_payloads
      (challenge_id,key_id,wrapped_dek,nonce,ciphertext,auth_tag,aad_context,format_version,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [row.id, sealed.keyId, sealed.wrappedDek, sealed.nonce, sealed.ciphertext, sealed.authTag,
    sealed.aadContext, sealed.formatVersion, row.expires_at]);
  await recordLinkOperation(client, ports.ring, { linkId: row.id, requestId: row.request_id,
    operation: 'CLAIM', actorScope: claimScope, actorId: endpoint.id, key: input.key,
    body: claimIntentBody, outcome: 'CLAIMED', endpointId: endpoint.id });
  return { accepted: true };
}

/**
 * The CONNECTION fence of a CLAIM, under the ONE neutral answer of §2.2.
 *
 * `lockConnection` refuses a suspended or unknown connection with `CHANNEL_NOT_READY`.
 * On this surface that is a fact about somebody's account, and the holder of a
 * forwarded token must not learn it, so it becomes the same `NOT_FOUND` as a terminal
 * link. A row that EXISTS and contradicts the verified context — another provider,
 * another environment — is a defect of THIS deployment, not a customer action: it is
 * not an unavailability and it keeps its own code so an operator can see it. The two
 * are told apart by re-reading the row under the lock `lockConnection` already took.
 */
async function lockClaimConnection(client: PoolClient,
  channel: P07ChannelContext): Promise<ChannelConnection & { readonly open: boolean }> {
  // P07-06 §4.6: node (2) SHARED, then the row. The ACTIVE/maintenance verdict is NOT
  // applied here: §4.6 requires the idempotent replay (`findLinkOperation`) to answer the
  // committed claim regardless of maintenance/SUSPENDED, so the caller judges `open` only
  // for a NEW execution — with the same neutral `NOT_FOUND`.
  await lockConnectionShared(client, channel.connectionId);
  const row = await readConnectionGate(client, channel.connectionId);
  if (!row) { return deny('NOT_FOUND'); }
  if (row.provider !== channel.provider || row.environment !== channel.environment) {
    return deny('CHANNEL_NOT_READY');
  }
  return { id: row.id, provider: channel.provider, environment: row.environment,
    open: row.state === 'ACTIVE' && !row.maintenance };
}

/**
 * The stored proof of a claim, under the same neutral answer.
 *
 * `recordProof` tells "this platform event is already spent" from "this event is
 * expired". Those are answers about the STORED context of the link's target, and a
 * token holder must not receive them: an unusable proof is `NOT_FOUND`, exactly like a
 * terminal link. The ADMISSION verdict of the evidence the adapter presented is
 * checked earlier by `requireProof` and keeps its P07-02 codes, because that is the
 * caller's own evidence and the difference is what makes a broken adapter diagnosable.
 */
async function recordClaimProof(client: PoolClient,
  input: Parameters<typeof recordProof>[1]): Promise<{ readonly id: string }> {
  try { return await recordProof(client, input); }
  catch (error) {
    if (error instanceof RequestFailure
      && (error.code === 'CHANNEL_PROOF_REQUIRED' || error.code === 'CHANNEL_PROOF_STALE')) {
      return deny('NOT_FOUND');
    }
    throw error;
  }
}

async function lockLink(client: PoolClient, linkId: string): Promise<LinkRow | undefined> {
  const { rows: [row] } = await client.query<LinkRow>(`SELECT ${LINK_COLUMNS}
    FROM foundation.channel_link_challenges WHERE id=$1 FOR UPDATE`, [linkId]);
  return row;
}

/**
 * The endpoint of a claiming account, created on first contact. The shared endpoint
 * lock is taken before the row is read, so a concurrent revocation cannot slip
 * between the read and the write that depends on it.
 *
 * A revoked account is refused with the SAME neutral answer as a terminal link (§2.2):
 * the token holder must not learn that this platform account once existed.
 */
async function lockClaimEndpoint(client: PoolClient, input: {
  readonly connectionId: string; readonly subject: string;
}): Promise<{ id: string }> {
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid,$2::text))',
    [input.connectionId, input.subject]);
  const { rows: [row] } = await client.query<{ id: string; state: string }>(`SELECT id,state
    FROM foundation.channel_endpoints WHERE connection_id=$1 AND subject=$2 FOR UPDATE`,
  [input.connectionId, input.subject]);
  if (row) {
    if (row.state !== 'ACTIVE') { return deny('NOT_FOUND'); }
    return { id: row.id };
  }
  const created = await client.query<{ id: string }>(`INSERT INTO foundation.channel_endpoints
      (id,connection_id,subject,state) VALUES ($1,$2,$3,'ACTIVE') RETURNING id`,
  [randomUUID(), input.connectionId, input.subject]);
  return created.rows[0] ?? deny('NOT_FOUND');
}

/**
 * The stored sender-link evidence, parsed back into its closed shape.
 *
 * The evidence travels inside the sealed snapshot, so its fields are as authentic
 * as the rest of the admission verdict; a shape that does not parse is a broken
 * snapshot, never a proof.
 */
function parseSenderLink(encoded: string): P07ChannelProof['senderLink'] {
  let value: unknown;
  try { value = JSON.parse(encoded); }
  catch { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (!value || typeof value !== 'object' || !('kind' in value) || typeof value.kind !== 'string') {
    return deny('CHANNEL_PROOF_REQUIRED');
  }
  return value as P07ChannelProof['senderLink'];
}

/* -------------------------------------------------------------------------- */
/* Confirm                                                                     */
/* -------------------------------------------------------------------------- */

export interface ConfirmInput {
  readonly linkId: string;
  readonly session: LinkSession;
  readonly candidateVersion: number;
  readonly pairing: string;
  /** Explicit user confirmation; its absence is 428, never an implied yes. */
  readonly confirmed: boolean;
  readonly key: string;
  /** The ETag the form holds for the request; a mismatch is 412 before any effect. */
  readonly ifMatch: string;
}

interface StoredSnapshot {
  readonly keyId: string;
  readonly wrappedDek: Buffer;
  readonly nonce: Buffer;
  readonly ciphertext: Buffer;
  readonly authTag: Buffer;
  readonly aadContext: string;
  readonly formatVersion: number;
}

async function readSnapshot(client: PoolClient, challengeId: string): Promise<StoredSnapshot | undefined> {
  const { rows: [row] } = await client.query<StoredSnapshot>(`SELECT key_id AS "keyId",
      wrapped_dek AS "wrappedDek",nonce,ciphertext,auth_tag AS "authTag",
      aad_context AS "aadContext",format_version AS "formatVersion"
    FROM foundation.channel_link_candidate_payloads WHERE challenge_id=$1`, [challengeId]);
  return row;
}

/**
 * §2.4/§2.5 — Confirm.
 *
 * The order of the waits is ONE order for every path of the slice (§5.1.2 / §3.6):
 * the F anchor is held by the caller, then connection → number → endpoint, then the
 * P07-02 resolver and the period/binding/Б2 locks it takes, then the TARGET REQUEST,
 * and only then the link. The challenge is never locked before the resolver: doing so
 * put the challenge ahead of the period and binding rows and let a parallel Claim and
 * a Confirm deadlock on the same link.
 *
 * Everything the decision was made about is re-read after the waits, T0 comes from
 * the DB after them, and the stored candidate snapshot is compared with the FRESH
 * proof row: a proof consumed elsewhere, or a number that changed, refuses instead
 * of confirming. A repeat of the same key and intent returns the original receipt.
 *
 * The E permits are asked at the FINAL boundary and asked again right before the
 * transition, exactly like the F anchor: an unavailable permit leaves the request
 * waiting instead of opening the channel.
 *
 * The transaction writes, in this order: the origin, the completion, the consumed
 * proof, the new request row, the effect (event, receipt, audit, outbox) and the
 * link's terminal transition. A deferred guard re-checks the whole chain on commit.
 */
function sameKeySlotRef(left: PayloadKeySlotRef, right: PayloadKeySlotRef): boolean {
  return left.environment === right.environment && left.requestId === right.requestId
    && left.cellId === right.cellId && left.kind === right.kind && left.revision === right.revision;
}

/**
 * Stage newly created payload key slots in memory until every DB check, E-permit recheck,
 * deferred constraint, and live session recheck has succeeded. Prevents orphan external key
 * slots when `confirmChannelLink` rolls back (e.g. `CHANNEL_NOT_READY`).
 */
export function stageKeySlots(target: PayloadKeySlots): {
  readonly slots: PayloadKeySlots;
  flush(): Promise<void>;
  wipe(): void;
} {
  const staged: { ref: PayloadKeySlotRef; wrap: PayloadKeyWrap }[] = [];
  const wipe = () => {
    for (const entry of staged) {
      entry.wrap.wrappedDek.fill(0);
    }
    staged.length = 0;
  };
  return {
    slots: {
      environment: target.environment,
      create(ref, wrap) {
        staged.push({
          ref: { ...ref },
          wrap: { keyId: wrap.keyId, wrappedDek: Buffer.from(wrap.wrappedDek) },
        });
        return Promise.resolve();
      },
      async read(ref) {
        const hit = staged.find((entry) => sameKeySlotRef(entry.ref, ref));
        if (hit !== undefined) {
          return { keyId: hit.wrap.keyId, wrappedDek: Buffer.from(hit.wrap.wrappedDek) };
        }
        return await target.read(ref);
      },
    },
    async flush() {
      try {
        for (const entry of staged) {
          await target.create(entry.ref, entry.wrap);
        }
      } finally {
        wipe();
      }
    },
    wipe,
  };
}

export async function confirmChannelLink(client: PoolClient, ports: ChannelLinkPorts,
  input: ConfirmInput): Promise<ChannelLinkConfirmResult> {
  if (!input.confirmed) { return deny('LINK_CONFIRMATION_REQUIRED'); }
  const actorScope = `F:${input.session.sessionId}`;
  // The link names the request, so the public selector resolves it. This is an
  // UNLOCKED read: it decides which fences to take and is compared with the locked row
  // before anything is written.
  const probe = await linkById(client, input.linkId);
  if (!probe) { return deny('NOT_FOUND'); }
  if (probe.session_id !== input.session.sessionId) {
    await reportSessionMismatch(ports, {
      operation: 'CONFIRM', linkId: probe.id, actorSessionId: input.session.sessionId, reason: 'LINK_SESSION_MISMATCH',
    });
    return deny('NOT_FOUND');
  }
  const edge = await submitEdge(client, { requestId: probe.request_id });
  if (!edge) { return deny('NOT_FOUND'); }
  if (edge.session_id !== input.session.sessionId) {
    await reportSessionMismatch(ports, {
      operation: 'CONFIRM', linkId: probe.id, actorSessionId: input.session.sessionId, reason: 'LINK_SESSION_MISMATCH',
    });
    return deny('NOT_FOUND');
  }

  // §2.6: replay is looked up after the live F authorization of this same session
  // and before the fresh If-Match/TTL checks.
  const previous = await findLinkOperation(client, { operation: 'CONFIRM', actorScope, key: input.key });
  if (previous) {
    if (ports.revocationGate) { await ports.revocationGate.assertRuntimeReady(client); }
    // §2.4: a replay is answered only under the LIVE basis of the original submission.
    // The document lock it takes is held alone — a replay writes nothing — so it cannot
    // take part in a lock cycle.
    await lockLiveSubmitBasis(client, edge);
    // §2.6: the replay answers the ORIGINAL receipt for the ORIGINAL intent. The
    // validator and the pairing challenge are part of that intent: a retry carrying a
    // different ETag or a different pairing is a different command wearing the same key.
    requireSameIntent(ports.ring, previous, { operation: 'CONFIRM', requestId: probe.request_id,
      linkId: input.linkId, body: { linkId: input.linkId, candidateVersion: input.candidateVersion,
        ifMatch: input.ifMatch, pairing: input.pairing } });
    const done = await linkById(client, previous.link_id);
    if (!done || done.state !== 'CONFIRMED') { return deny('NOT_READY'); }
    const receipt = await confirmedReceipt(client, done);
    await input.session.recheck();
    return { linkId: done.id, state: 'CONFIRMED', requestId: done.request_id,
      publicNumber: receipt.publicNumber, status: receipt.status, version: receipt.version, replayed: true };
  }

  // A TERMINAL link never reopens (§2.6), so the form is refused here, before the
  // resolver runs and before it writes anything. This is a PRE-check on the unlocked
  // probe — the decision is taken AGAIN under the challenge lock at T0 — and it is the
  // only place that can name LINK_ALREADY_USED / LINK_EXPIRED for a link whose
  // candidate snapshot has already been cleared.
  const early = effectiveState(probe, await dbClock(client));
  if (early === 'CONFIRMED' || early === 'REVOKED') { return deny('LINK_ALREADY_USED'); }
  if (early === 'EXPIRED') { return deny('LINK_EXPIRED'); }
  // A link without a fixed candidate has nothing to resolve yet. A concurrent CLAIM may
  // turn it into a candidate; the form then confirms the version Read showed it.
  if (probe.candidate_version === null || probe.candidate_digest === null
    || probe.candidate_endpoint_id === null || probe.candidate_proof_id === null) {
    return deny('LINK_CLAIM_REQUIRED');
  }
  if (probe.candidate_version !== input.candidateVersion
    || !safeTextEqual(pairingChallenge(ports.ring, probe.id, input.candidateVersion,
      probe.candidate_proof_id, probe.token_key_id), input.pairing)) {
    return deny('LINK_CANDIDATE_CHANGED');
  }
  const previewConsent = await boundConsent(client, edge);
  if (!previewConsent?.current || !previewConsent.granted) { return deny('CONSENT_REQUIRED'); }
  // The form's ETag must describe the row we are about to change, and it is refused
  // BEFORE any fence is taken. The read is unlocked on purpose: the request row is
  // locked only after the resolver's own locks (§2.4), so this is a PRE-check and it is
  // repeated under the lock below.
  const preview = await requestRow(client, probe.request_id, false);
  if (!preview) { return deny('NOT_FOUND'); }
  if (requestRepresentation('F', preview, true).etag !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
  if (preview.status !== 'WAITING_TELEGRAM_LINK' && preview.status !== 'WAITING_CHANNEL_LINK') {
    return deny('LINK_ALREADY_USED');
  }

  // §5.1.2 / §3.6: the fences of the global order — connection, number, endpoint —
  // taken for the candidate the probe saw. The resolver below retakes them (an advisory
  // lock is re-entrant for one session) and then takes the period/binding/Б2 locks.
  await client.query('SELECT pg_advisory_xact_lock_shared(foundation.p07_connection_lock_key($1::uuid))',
    [probe.connection_id]);
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($1::bytea))',
    [probe.candidate_digest]);
  const { rows: [candidateEndpoint] } = await client.query<{ subject: string }>(
    'SELECT subject FROM foundation.channel_endpoints WHERE id=$1', [probe.candidate_endpoint_id]);
  if (!candidateEndpoint) { return deny('NOT_FOUND'); }
  await client.query('SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid,$2::text))',
    [probe.connection_id, candidateEndpoint.subject]);

  // §2.4: the ownership basis of P07-02, asked in THIS transaction, from the
  // previously fixed evidence only — the current candidate never substitutes for it.
  // Its period/binding/Б2 locks are taken HERE, before the target request and the
  // challenge, so the order is one order for every path.
  const snapshot = await candidateSnapshot(client, ports, { linkId: probe.id,
    candidateVersion: probe.candidate_version, endpointId: probe.candidate_endpoint_id });
  const senderLink = parseSenderLink(snapshot.senderLink);
  const context: P07ChannelContext = { provider: probe.provider, connectionId: probe.connection_id,
    subject: candidateEndpoint.subject, environment: ports.channelEnvironment };
  const presented: P07ChannelProof = { provider: probe.provider, connectionId: probe.connection_id,
    subject: candidateEndpoint.subject, method: snapshot.method as P07ChannelProof['method'],
    number: snapshot.number, payloadSha256: snapshot.payloadSha256, issuedAt: snapshot.issuedAt,
    admission: { receivedAt: snapshot.receivedAt, validUntil: snapshot.validUntil, fresh: snapshot.fresh },
    senderLink };
  const stagedSlots = stageKeySlots(ports.keySlots);
  try {
    const decision = await decideContinuation(client, {
      ring: ports.ring, keySlots: stagedSlots.slots, activityPolicy: ports.activityPolicy,
      ...(ports.ownership === undefined ? {} : { ownership: ports.ownership }),
      ...(ports.revocationGate === undefined ? {} : { revocationGate: ports.revocationGate }),
    }, { claim: { context, proof: presented }, creatingRequest: true });
    // §2.4 accepts EXISTING, CREATED, CONTINUED and ISOLATED with a live binding.
    if (!decision.result.identityId || !decision.bindingId) { return deny('IDENTITY_CONFLICT'); }

    // §2.4: the consent that authorised the ORIGINAL submission must still be live.
    //
    // It is checked HERE, not first, because `lockLiveSubmitBasis` takes `FOR UPDATE` on
    // the consent DOCUMENT, and the canonical order of §4 puts the document fence after
    // connection → number → endpoint → period/binding. The C-submit path reaches the same
    // document later, through `recordChannelConsent`, so taking it first here was the
    // document → number vs number → document ABBA cycle. The check still runs before any
    // effect and under its own lock, so a concurrent publication cannot turn acceptance of
    // an older text into acceptance of the newer one (D74).
    await lockLiveSubmitBasis(client, edge);

    // Then the target request, and after it the challenge (§2.4).
    const row = await requestRow(client, probe.request_id, true);
    if (!row) { return deny('NOT_FOUND'); }
    // The validator is judged again under the row lock: the preview above could have read
    // a version that a concurrent command has since replaced.
    if (requestRepresentation('F', row, true).etag !== input.ifMatch) { return deny('PRECONDITION_FAILED'); }
    const link = await lockLink(client, input.linkId);
    if (!link) { return deny('NOT_FOUND'); }
    if (link.session_id !== input.session.sessionId) {
      await reportSessionMismatch(ports, {
        operation: 'CONFIRM', linkId: link.id, actorSessionId: input.session.sessionId, reason: 'LINK_SESSION_MISMATCH',
      });
      return deny('NOT_FOUND');
    }
    if (link.request_id !== row.id) { return deny('NOT_FOUND'); }
  // §2.4: "both rows are re-read and compared with the original snapshot". The probe
  // was an UNLOCKED read, so a concurrent CLAIM may have fixed a DIFFERENT candidate
  // between it and this lock. Proceeding would then run the resolver under number and
  // endpoint fences taken for the OLD candidate — the exact ABBA cycle with a parallel
  // Claim. Refuse instead: a fresh transaction re-reads the new candidate and takes the
  // right locks in the right order.
  const sameCandidate = link.candidate_endpoint_id === probe.candidate_endpoint_id
    && link.candidate_digest !== null && link.candidate_digest.equals(probe.candidate_digest);
  if (!sameCandidate) { return deny('LINK_CANDIDATE_CHANGED'); }
  // T0 of the state decision: read AFTER the challenge row is locked.
  const now = await dbClock(client);
  const state = effectiveState(link, now);
  if (state === 'CONFIRMED' || state === 'REVOKED') { return deny('LINK_ALREADY_USED'); }
  if (state === 'EXPIRED') { return deny('LINK_EXPIRED'); }
  if (state === 'ISSUED') { return deny('LINK_CLAIM_REQUIRED'); }
  if (link.candidate_version !== input.candidateVersion) { return deny('LINK_CANDIDATE_CHANGED'); }
  // `sameCandidate` above already proved the endpoint and the digest of the locked row.
  if (link.candidate_proof_id === null) { return deny('LINK_CANDIDATE_CHANGED'); }
  // Narrowed once, so the closure below cannot be handed a `null` endpoint.
  const endpointId = link.candidate_endpoint_id;
  const proofId = link.candidate_proof_id;
  if (!safeTextEqual(pairingChallenge(ports.ring, link.id, input.candidateVersion, proofId, link.token_key_id),
    input.pairing)) {
    return deny('LINK_CANDIDATE_CHANGED');
  }
  if (row.status !== 'WAITING_TELEGRAM_LINK' && row.status !== 'WAITING_CHANNEL_LINK') { return deny('LINK_ALREADY_USED'); }
  const confirmWorkflow = await ports.workflow(client, row.intake_policy_revision_id);
  if (decide({ workflowVersion: confirmWorkflow, command: 'CompleteChannelLink', actor: 'F+CLAIMANT',
    status: row.status, type: row.type }).decision !== 'EXECUTABLE') { return deny('CHANNEL_NOT_READY'); }

  // The proof must still be the one the candidate was fixed on and still FRESH.
  const { rows: [proof] } = await client.query<{ id: string; state: string; endpoint_id: string;
    connection_id: string; number_digest: Buffer; payload_sha256: string; method: string;
    sender_link_kind: string; issued_at: Date; received_at: Date; valid_until: Date;
    consumed_externally: boolean }>(
    `SELECT cp.id,cp.state,cp.endpoint_id,cp.connection_id,cp.number_digest,cp.payload_sha256,
      cp.method,cp.sender_link_kind,cp.issued_at,cp.received_at,cp.valid_until,
      EXISTS (SELECT 1 FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id=cp.id) AS consumed_externally
     FROM foundation.channel_proofs cp WHERE cp.id=$1 FOR UPDATE`, [link.candidate_proof_id]);
  if (!proof || proof.state !== 'FRESH' || proof.consumed_externally) { return deny('CHANNEL_PROOF_REQUIRED'); }
  if (proof.endpoint_id !== link.candidate_endpoint_id || proof.connection_id !== link.connection_id
    || !proof.number_digest.equals(link.candidate_digest)) { return deny('LINK_CANDIDATE_CHANGED'); }
  if (snapshot.payloadSha256 !== proof.payload_sha256 || snapshot.method !== proof.method
    || senderLink.kind !== proof.sender_link_kind) { return deny('LINK_CANDIDATE_CHANGED'); }
  // D61: the snapshot carries the admission WINDOW the claim was decided on. `recordProof`
  // dedupes on (connection, endpoint, payload), so the row named by the candidate may be
  // an EARLIER proof of the same payload with a different window. Comparing the stored
  // timestamps against the snapshot proves the row is the one the claim saw; comparing
  // only the hash would accept a substituted admission. `fresh` is NOT recomputed from
  // the current clock — the admission verdict belongs to the claim, and re-ageing it here
  // would reject a proof that was lawful when it was accepted.
  if (proof.issued_at.getTime() !== Date.parse(snapshot.issuedAt)
    || proof.received_at.getTime() !== Date.parse(snapshot.receivedAt)
    || proof.valid_until.getTime() !== Date.parse(snapshot.validUntil)) {
    return deny('LINK_CANDIDATE_CHANGED');
  }

  // §2.4: the deadlines are judged at T0 — AFTER every wait, including the proof row
  // lock above. The `now` that decided the state was taken earlier; only this clock can
  // see a link that expired while this transaction waited.
  const t0 = await dbClock(client);
  if (link.expires_at.getTime() <= t0.getTime()) { return deny('LINK_EXPIRED'); }
  if (effectiveState(link, t0) !== 'CANDIDATE') { return deny('LINK_CANDIDATE_CHANGED'); }

  // P07-06 §4.6: the saved choice must STILL be ready (B, C-tech, C-live, D) and resolve to
  // THIS link's connection. Taken after (4) requests FOR UPDATE and the challenge lock, so
  // the (5)+(6) FOR SHARE of `readiness` keeps the DAG order; before any effect is written.
  const confirmChoice = await savedChoice(client, ports, row.id);
  if (confirmChoice.connection_id !== link.connection_id) { return deny('CHANNEL_NOT_READY'); }

  // §2.5: BOTH E permits for THIS connection, endpoint and request, asked at the FINAL
  // decision boundary — after every fence and every wait — and asked AGAIN right before
  // the transition commits. A permit that lapses while this transaction writes must
  // refuse instead of opening the channel, so the same two facts are re-read, not a
  // cached verdict.
  const permitsLive = async () => {
    const live = await ports.permits(client, { provider: link.provider,
      connectionId: link.connection_id, endpointId, requestId: row.id });
    return live.platform && live.optIn;
  };
  if (!await permitsLive()) { return deny('CHANNEL_NOT_READY'); }

  const documentVersionId = await ports.consentDocumentVersion(client);
  // §2.2/§2.5, D74: the act must be recorded against the text the customer ACTUALLY
  // accepted. Pairing the stored evidenceRef with whatever revision is current now
  // would turn acceptance of an older text into acceptance of a newer one.
  if (snapshot.consentDocumentVersionId.toLowerCase() !== documentVersionId.toLowerCase()) {
    return deny('CONSENT_REQUIRED');
  }
  const consent = await recordChannelConsent(client, { id: randomUUID(),
    endpointId, documentVersionId,
    evidenceRef: snapshot.consentEvidenceRef });
  // 1. The origin of this request: written BEFORE the event, checked by the guard.
  await client.query(`INSERT INTO foundation.request_channel_origins
      (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [row.id, link.provider, link.connection_id, endpointId, decision.result.identityId,
    proofId, consent.id, decision.bindingId]);
  // 2. The one completion of this link, bound to the event that will record it.
  const eventId = randomUUID();
  await client.query(`INSERT INTO foundation.channel_link_completions
      (request_id,challenge_id,event_id,endpoint_id,binding_id,proof_id,consent_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [row.id, link.id, eventId, endpointId, decision.bindingId, proofId, consent.id]);
  // 3. Consume the proof for THIS request: one proof, one request.
  const consumed = await client.query(`UPDATE foundation.channel_proofs
    SET state='CONSUMED',consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`,
  [proofId, row.id]);
  if (consumed.rowCount !== 1) { return deny('CHANNEL_PROOF_REQUIRED'); }
  // 4. The single transition W → MANAGER_REVIEW.
  const next = await updateRequestRow(client, row, 'MANAGER_REVIEW', row.type,
    { contact: row.current_contact_revision_id, address: row.current_address_revision_id,
      appliance: row.current_appliance_revision_id, preference: row.current_preference_revision_id,
      assessment: row.current_assessment_id });
  // 5. The effect: event, receipt, audit and outbox in one writer.
  const receipt: EffectReceipt = await writeEffect(client, ports.ring, next,
    { actor: { kind: 'F', id: input.session.sessionId }, command: 'CompleteChannelLink',
      key: input.key, target: null, match: input.ifMatch,
      body: { linkId: link.id, candidateVersion: input.candidateVersion } },
    eventId, randomUUID());
  // 6. The terminal transition of the link, bound to that very event.
  //
  // The instant is read AFTER the second E decision: that decision may wait on the
  // permit rows, and §2.5 puts the deadline check on the boundary that actually commits.
  // A link that expired while the permits were being re-read must not be confirmed with
  // a timestamp from before that wait.
  if (!await permitsLive()) { return deny('CHANNEL_NOT_READY'); }
  const consumedAt = await dbClock(client);
  if (link.expires_at.getTime() <= consumedAt.getTime()) { return deny('LINK_EXPIRED'); }
  const closed = await client.query(`UPDATE foundation.channel_link_challenges
    SET state='CONFIRMED',consumed_event_id=$2,consumed_at=$3
    WHERE id=$1 AND state='CANDIDATE'`, [link.id, eventId, consumedAt]);
  if (closed.rowCount !== 1) { return deny('LINK_CANDIDATE_CHANGED'); }
  // 7. The snapshot has done its job and is deleted in the same transaction.
  await client.query('SELECT foundation.channel_link_clear_candidate($1)', [link.id]);
    await recordLinkOperation(client, ports.ring, { linkId: link.id, requestId: row.id, operation: 'CONFIRM',
      actorScope, actorId: input.session.sessionId, key: input.key,
      body: { linkId: link.id, candidateVersion: input.candidateVersion, ifMatch: input.ifMatch,
        pairing: input.pairing }, outcome: 'CONFIRMED',
      endpointId: link.candidate_endpoint_id });
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    // T0 is the LAST thing read: the F anchor, the session proof and the deadlines of
    // the whole aggregate are judged at this instant, after every wait.
    const clock = await input.session.recheck();
    if (clock.getTime() < now.getTime()) { return deny('NOT_READY'); }
    await stagedSlots.flush();
    return { linkId: link.id, state: 'CONFIRMED', requestId: next.id, publicNumber: next.public_number,
      status: receipt.status, version: receipt.version, replayed: false };
  } finally {
    stagedSlots.wipe();
  }
}

/**
 * The snapshot of the candidate the probe saw, opened BEFORE the challenge is locked.
 *
 * The resolver needs the admitted number and the sender evidence, and it must run
 * before the request and the challenge are locked. The AAD binds the snapshot to the
 * link, the candidate version and the endpoint, so a candidate that changed in between
 * cannot be opened at all: the envelope answers DOMAIN_MISMATCH, which is the same
 * retryable conflict the locked comparison below reports.
 */
async function candidateSnapshot(client: PoolClient, ports: ChannelLinkPorts,
  ref: { readonly linkId: string; readonly candidateVersion: number; readonly endpointId: string }):
  Promise<CandidateSnapshot> {
  const stored = await readSnapshot(client, ref.linkId);
  if (!stored) {
    const latest = await linkById(client, ref.linkId);
    if (!latest) { return deny('NOT_FOUND'); }
    const state = effectiveState(latest, await dbClock(client));
    if (state === 'EXPIRED') { return deny('LINK_EXPIRED'); }
    if (state === 'CONFIRMED' || state === 'REVOKED') { return deny('LINK_ALREADY_USED'); }
    return deny('LINK_CLAIM_REQUIRED');
  }
  try {
    return openCandidateSnapshot(ports.ring, { linkId: ref.linkId,
      candidateVersion: ref.candidateVersion, endpointId: ref.endpointId,
      environment: ports.environment }, stored);
  } catch (error) {
    if (error instanceof CandidateEnvelopeError && error.code === 'DOMAIN_MISMATCH') {
      return deny('LINK_CANDIDATE_CHANGED');
    }
    throw error;
  }
}

/**
 * The receipt of an already confirmed link, for a replay.
 *
 * The event is named by the link row itself, so the answer is the ORIGINAL result
 * of this transition and not a recomputation. A replay never re-reads the request
 * beyond this: the customer gets the same safe projection they got the first time.
 */
async function confirmedReceipt(client: PoolClient, link: LinkRow): Promise<EffectReceipt> {
  if (link.consumed_event_id === null) { return deny('NOT_READY'); }
  const { rows: [row] } = await client.query<{ request_id: string; version: number; status: RequestStatus;
    public_number: string }>(`SELECT r.request_id,r.version,r.resulting_status AS status,q.public_number::text
    FROM foundation.request_command_receipts r JOIN foundation.requests q ON q.id=r.request_id
    WHERE r.event_id=$1`, [link.consumed_event_id]);
  if (!row) { return deny('NOT_READY'); }
  return { eventId: link.consumed_event_id, requestId: row.request_id, version: row.version,
    status: row.status, publicNumber: row.public_number, applied: true };
}
