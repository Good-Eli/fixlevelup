/**
 * P07-02 · the actor-aware boundary of the continuation slice
 * (docs/P07-02-CONTRACT.md §7).
 *
 * `continuation.ts` implements the RULES; this module is the only place that decides WHO
 * may ask for them. The split exists because the two questions have different failure
 * modes: a rule defect answers wrongly for the right caller, while a boundary defect lets
 * the WRONG caller in. Keeping them apart means a test can drive the rules with a synthetic
 * actor and still have the production entry point prove the actor check separately.
 *
 * Three properties are load-bearing:
 *
 *   1. **The client never names an identity.** A channel actor is a `P07ChannelContext`
 *      that an adapter authenticated; its principal is derived here from the trusted pair.
 *      A body field with an endpoint or identity id is never read, so a caller cannot ask
 *      for somebody else's history by naming it.
 *   2. **A staff action proves a capability in a city.** Б4 is not "a staff member asked":
 *      the reviewer must hold `requests.review` in the city of the request, and the city is
 *      read from the request, never from the caller.
 *   3. **The outward result is minimal.** The contract's `recordReissue` returns
 *      `{ replayed }` — not the identities and periods it touched. Internal UUIDs stay
 *      inside the transaction; leaking them would turn an audit trail into an oracle about
 *      the other party.
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import type { RevocationPrepareInput } from '../../history/revocation/port.js';
import { prepareRevocationFence } from '../../history/revocation/port.js';
import type { RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import type { Actor } from '../intake/effects.js';
import { deny, RequestFailure } from '../intake/errors.js';
import { requireProof } from '../intake/channel.js';
import {
  continueHistory, recordReissue, ReissueParticipantsChanged, RevocationScopeChangedError,
} from './continuation.js';
import { LinkConfirmationTerminalFailure } from './link-confirmation.js';
import type {
  ChannelClaim, ContinuationPorts, ContinueHistoryResult, PreparedRevocationFence, ReissueEvidencePort,
} from './continuation.js';
import {
  cancelLinkConfirmation, completeLinkConfirmation, issueLinkConfirmation, prepareLinkHandoff, presentLinkProof,
} from './link-confirmation.js';
import type { LinkConfirmationCompleteResult, LinkConfirmationIssueResult } from './link-confirmation.js';
import { changeCrossChannelConsent, replaceNumber } from './number-change.js';
import type { ChangeCrossChannelConsentInput, ReplaceNumberResult } from './number-change.js';

/**
 * The capability port of a staff operation (§7: "Б4 — аутентифицированного STAFF с
 * capability и городом").
 *
 * The check is a PORT, not a parameter, because the answer depends on the authorization
 * subsystem: a caller could pass `true` to a boolean, but it cannot forge the port. The
 * production wiring of the T composition supplies the real check; a test supplies a stub,
 * and the difference is visible in the wiring rather than hidden in a default.
 */
export interface StaffCapabilityPort {
  /** Whether this staff member may perform `capability` in `cityId`, right now. */
  permits(client: PoolClient, input: { readonly staffId: string; readonly cityId: string;
    readonly capability: 'requests.review' | 'requests.read' }): Promise<boolean>;
}

export interface ContinuationApiPorts extends ContinuationPorts {
  readonly staffCapability: StaffCapabilityPort;
  readonly reissueEvidence?: ReissueEvidencePort;
  readonly revocationGate?: RevocationRuntimeGate;
}

/** A channel actor's trusted context; the adapter produced it, not the client. */
export interface ChannelActor {
  readonly kind: 'C';
  readonly context: P07ChannelContext;
}

/**
 * The two actor shapes this slice accepts.
 *
 * `STAFF` carries only the member id: the CITY is always read from the request the
 * operation names, so a caller cannot borrow another city's authority by passing its id.
 */
export type ContinuationActor =
  | ChannelActor
  | { readonly kind: 'STAFF'; readonly staffId: string };

/**
 * The principal of a channel actor for the P07-01 command journal (core §7.1: `C:<endpointId>`).
 *
 * The ENDPOINT id is required, not derived: the context carries `(connection, subject)` and the
 * endpoint row is created lazily by the resolver, so a caller that has not resolved it cannot
 * name a principal at all. Passing the connection or the subject here would merge two accounts
 * of one bot into a single command space, which is the defect this signature prevents.
 */
export function actorOfChannel(endpointId: string): Actor {
  if (typeof endpointId !== 'string' || endpointId.length === 0) { return deny('NOT_READY'); }
  return { kind: 'C', id: endpointId };
}

/** The channel actor of a trusted context — the shape the §7 boundary accepts. */
export function actorOf(context: P07ChannelContext): ContinuationActor {
  return { kind: 'C', context };
}

/**
 * §7: `continueHistory` for an authenticated channel account.
 *
 * The actor must be `C`: a staff member has no business continuing somebody's history, and
 * the rule engine's Б1/Б2/Б3 answers are about the customer's own account. The CLAIM is
 * supplied by the caller but its `context` must be the ACTOR's own: the adapter
 * authenticated that account, so a claim naming another context is a forged request rather
 * than a second opinion. The resolver's own scope (connection, subject) is therefore the
 * actor's scope, and there is no separate "target" a caller could pass.
 */
export async function continueHistoryAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly claim: ChannelClaim; readonly key: string }):
  Promise<ContinueHistoryResult> {
  const claim = input.claim;
  // The authenticated actor IS the claim's account; anything else is a substitution.
  requireSameAccount(actor, claim.context);
  const state = await continueHistory(client, ports, { key: input.key, claim });
  return state.result;
}

/**
 * §7: `recordReissue` for an authenticated STAFF member.
 *
 * Two checks happen here and one in the rule module, and they are deliberately not merged:
 *   * the ACTOR must be staff (this function);
 *   * the actor must hold `requests.review` in the request's city (this function, through
 *     the port);
 *   * the reviewed EVIDENCE must match the tuple under the locks (`recordReissue`).
 *
 * A staff member who holds the capability but has no reviewed evidence cannot record a
 * reissue, and a reviewed verdict without the capability cannot either: both are required.
 */
export async function recordReissueAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: {
    readonly requestId: string; readonly newOwnerClaim: ChannelClaim;
    readonly evidenceRef: string; readonly key: string;
  }): Promise<{ readonly replayed: boolean }> {
  if (actor.kind !== 'STAFF') { return deny('FORBIDDEN'); }
  // The city is read from the REQUEST, never from the caller: a manager of another city must
  // not be able to borrow authority by naming it.
  const { rows: [request] } = await client.query<{ city_id: string }>(
    'SELECT city_id FROM foundation.requests WHERE id=$1', [input.requestId]);
  if (!request) { return deny('NOT_FOUND'); }
  if (!await ports.staffCapability.permits(client, { staffId: actor.staffId, cityId: request.city_id,
    capability: 'requests.review' })) { return deny('FORBIDDEN'); }
  const result = await recordReissue(client, ports, { requestId: input.requestId,
    newOwnerClaim: input.newOwnerClaim, evidenceRef: input.evidenceRef, key: input.key,
    staffId: actor.staffId });
  // The contract's outward shape is `{ replayed }`: the identities and periods the operation
  // touched are internal, and returning them would hand a manager a map of the other party's
  // history for a number that just changed hands.
  return { replayed: result.replayed };
}

/* -------------------------------------------------------------------------- */
/* §7 · the remaining 02b commands, behind the same actor boundary            */
/* -------------------------------------------------------------------------- */

/**
 * The transaction owner of a Б3.1 command, and the ONLY place that may commit a terminal
 * refusal (§4.3).
 *
 * `LinkConfirmationTerminalFailure` is raised after the command's single `UPDATE` of the
 * request state and before anything else was written. Postgres aborts the transaction on any
 * error, so the mark can only be preserved by an owner that (a) knows the exception means
 * "exactly one terminal transition, nothing else", (b) commits THAT, and (c) then reports the
 * neutral refusal.
 *
 * The shape is deliberately CLOSED: the caller names an OPERATION and its input, never an
 * arbitrary callback. A general `run(pool, callback)` would let any future caller commit
 * whatever the callback happened to have written before the marker, which is exactly the
 * "commit partial work" defect this function exists to prevent. The three operations below are
 * the whole set that may raise the marker, and the connection is opened, committed and
 * released here so no inner `COMMIT` can end somebody else's transaction.
 */
export interface LinkCommandExecutor {
  issue(input: { readonly actor: ContinuationActor; readonly pairHandle: string;
    readonly key: string }): Promise<LinkConfirmationIssueResult>;
  cancel(input: { readonly actor: ContinuationActor; readonly confirmationId: string;
    readonly key: string }): Promise<{ readonly replayed: boolean }>;
  present(input: { readonly actor: ContinuationActor; readonly confirmationId: string;
    readonly claim: ChannelClaim }): Promise<void>;
  complete(input: { readonly actor: ContinuationActor; readonly confirmationId: string;
    readonly key: string }): Promise<LinkConfirmationCompleteResult>;
}

function withRollbackFlag(error: unknown, rolledBackCleanly: boolean): unknown {
  if (typeof error === 'object' && error !== null) {
    (error as { rolledBackCleanly?: boolean }).rolledBackCleanly = rolledBackCleanly;
  }
  return error;
}

/** One closed transaction of a Б3.1 command, with the terminal-marker rule of §4.3. */
async function runLinkCommand<T>(
  pool: LinkPool,
  run: (client: PoolClient) => Promise<T>,
): Promise<{ readonly result: T; readonly localTxid: string }> {
  const client = await pool.connect().catch(() => deny('NOT_READY'));
  // The same discipline as the intake transaction: a connection whose state is unknown is
  // discarded rather than returned to the pool, and a COMMIT that does not report `COMMIT`
  // is a failed outcome, never a success with an unverified durability.
  let commit = false;
  let discard = false;
  let rolledBackCleanly = false;
  try {
    await client.query('BEGIN').catch((error: unknown) => { discard = true; throw error; });
    let result: T;
    let localTxid: string;
    try {
      await client.query('SET LOCAL synchronous_commit=on');
      result = await run(client);
      const { rows: [txRow] } = await client.query<{ txid: string }>(
        'SELECT pg_catalog.txid_current()::text AS txid',
      );
      if (!txRow?.txid) { return deny('NOT_READY'); }
      localTxid = txRow.txid;
    } catch (error) {
      if (error instanceof LinkConfirmationTerminalFailure) {
        // The only mutation of this transaction is the terminal UPDATE: commit exactly it.
        commit = true;
        if ((await client.query('COMMIT')).command !== 'COMMIT') {
          discard = true;
          throw withRollbackFlag(new RequestFailure('NOT_READY'), false);
        }
        commit = false;
        throw withRollbackFlag(error, true);
      }
      try {
        await client.query('ROLLBACK');
        rolledBackCleanly = true;
      } catch {
        discard = true;
        rolledBackCleanly = false;
      }
      throw withRollbackFlag(error, rolledBackCleanly);
    }
    commit = true;
    if ((await client.query('COMMIT')).command !== 'COMMIT') {
      discard = true;
      throw withRollbackFlag(new RequestFailure('NOT_READY'), false);
    }
    return { result, localTxid };
  } catch (error) {
    // A failure AFTER the commit point cannot be rolled back; the connection is discarded so a
    // half-known transaction state is never reused.
    if (commit) {
      discard = true;
      if (error instanceof RequestFailure) { throw withRollbackFlag(error, false); }
      throw withRollbackFlag(new RequestFailure('NOT_READY'), false);
    }
    if (error instanceof RequestFailure) { throw withRollbackFlag(error, rolledBackCleanly); }
    throw withRollbackFlag(new RequestFailure('NOT_READY'), rolledBackCleanly);
  } finally { client.release(discard); }
}

/** The one connection source a Б3.1 command may use. */
export interface LinkPool { connect(): Promise<PoolClient> }

/**
 * §7: the Б3.1 commands as a CLOSED executor over one pool.
 *
 * Each method runs in its own transaction and is the only way the terminal marker can be
 * committed; a caller cannot hand in a different body. The actor is still checked first, so an
 * unauthenticated caller never reaches the transaction at all.
 */
export function linkCommands(pool: LinkPool, ports: ContinuationApiPorts): LinkCommandExecutor {
  return {
    issue: async (input) => (await runLinkCommand(pool, (client) => issueLinkConfirmationAs(client, ports,
      input.actor, { pairHandle: input.pairHandle, key: input.key }))).result,
    cancel: async (input) => (await runLinkCommand(pool, (client) => cancelLinkConfirmationAs(client, ports,
      input.actor, { confirmationId: input.confirmationId, key: input.key }))).result,
    present: async (input) => (await runLinkCommand(pool, (client) => presentLinkProofAs(client, ports,
      input.actor, { confirmationId: input.confirmationId, claim: input.claim }))).result,
    complete: async (input) => (await runLinkCommand(pool, (client) => completeLinkConfirmationAs(client, ports,
      input.actor, { confirmationId: input.confirmationId, key: input.key }))).result,
  };
}

/**
 * §7: `IdentityContinuationApi` — the ONE internal port of the slice.
 *
 * The contract declares this as a single object, and the shape matters beyond documentation: it
 * is the boundary a caller can be handed without also being handed the pool, the rules or the
 * ports. Every method takes the ACTOR first, so no caller can reach a rule without passing the
 * authorization point, and the object is the only thing a controller or an adapter needs.
 *
 * `recordReissue` is the one method whose outward result is `{ replayed }` (§7): the identities
 * and periods it touched stay inside.
 */
export interface IdentityContinuationApi {
  continueHistory(actor: ContinuationActor, input: { readonly claim: ChannelClaim;
    readonly key: string }): Promise<ContinueHistoryResult>;
  recordReissue(actor: ContinuationActor, input: { readonly requestId: string;
    readonly newOwnerClaim: ChannelClaim; readonly evidenceRef: string;
    readonly key: string }): Promise<{ readonly replayed: boolean }>;
  prepareLinkHandoff(actor: ContinuationActor, claim: ChannelClaim): Promise<{ readonly pairHandle: string }>;
  issueLinkConfirmation(actor: ContinuationActor, input: { readonly pairHandle: string;
    readonly key: string }): Promise<LinkConfirmationIssueResult>;
  cancelLinkConfirmation(actor: ContinuationActor, input: { readonly confirmationId: string;
    readonly key: string }): Promise<{ readonly replayed: boolean }>;
  presentLinkProof(actor: ContinuationActor, input: { readonly confirmationId: string;
    readonly claim: ChannelClaim }): Promise<void>;
  completeLinkConfirmation(actor: ContinuationActor, input: { readonly confirmationId: string;
    readonly key: string }): Promise<LinkConfirmationCompleteResult>;
  changeCrossChannelConsent(actor: ContinuationActor, input: ChangeCrossChannelConsentInput):
    Promise<{ readonly replayed: boolean }>;
  replaceNumber(actor: ContinuationActor, input: { readonly expectedBindingVersion: number;
    readonly newClaim: ChannelClaim; readonly key: string }): Promise<ReplaceNumberResult>;
}

/**
 * Builds the port over one pool.
 *
 * The five commands that can raise the terminal marker run through the CLOSED executor; the
 * rest take a connection from the same pool per call. Either way the caller holds nothing but
 * this object: it cannot supply a callback, a client, a threshold or a staff id.
 */
export function identityContinuationApi(pool: LinkPool, ports: ContinuationApiPorts): IdentityContinuationApi {
  const links = linkCommands(pool, ports);
  const inTransaction = async <T>(run: (client: PoolClient, txPorts: ContinuationApiPorts) => Promise<T>): Promise<T> => {
    const preparedIds: string[] = [];
    const txPorts: ContinuationApiPorts = {
      ...ports,
      onRevocationPrepared: (id) => {
        preparedIds.push(id);
        ports.onRevocationPrepared?.(id);
      },
    };
    let res: { readonly result: T; readonly localTxid: string };
    try {
      res = await runLinkCommand(pool, (client) => run(client, txPorts));
    } catch (error) {
      const rolledBackCleanly = typeof error === 'object' && error !== null
        && (error as { rolledBackCleanly?: boolean }).rolledBackCleanly === true;
      if (ports.revocationJournal && rolledBackCleanly) {
        for (const id of preparedIds) {
          await ports.revocationJournal.abort(id).catch(() => undefined);
        }
      }
      throw error;
    }
    if (ports.revocationJournal) {
      let firstCommitErr: unknown;
      for (const id of preparedIds) {
        ports.revocationGate?.recordCommittedFence(id);
        try {
          await ports.revocationJournal.commit(id, res.localTxid);
        } catch (err) {
          firstCommitErr ??= err;
        }
      }
      if (firstCommitErr !== undefined) {
        throw firstCommitErr instanceof RequestFailure ? firstCommitErr : deny('DEPENDENCY_UNAVAILABLE');
      }
    }
    return res.result;
  };
  return {
    continueHistory: (actor, input) => inTransaction((client, txPorts) => continueHistoryAs(client, txPorts,
      actor, input)),
    recordReissue: (actor, input) => recordReissueWithPool(pool, ports, actor, input),
    prepareLinkHandoff: (actor, claim) => inTransaction((client, txPorts) => prepareLinkHandoffAs(client,
      txPorts, actor, claim)),
    // Select input fields explicitly and pass the trusted actor separately.
    issueLinkConfirmation: (actor, input) => links.issue({ pairHandle: input.pairHandle,
      key: input.key, actor }),
    cancelLinkConfirmation: (actor, input) => links.cancel({ confirmationId: input.confirmationId,
      key: input.key, actor }),
    presentLinkProof: (actor, input) => links.present({ confirmationId: input.confirmationId,
      claim: input.claim, actor }),
    completeLinkConfirmation: (actor, input) => completeLinkConfirmationWithPool(pool, ports, actor, input),
    changeCrossChannelConsent: (actor, input) => changeCrossChannelConsentWithPool(pool, ports, actor, input),
    replaceNumber: (actor, input) => replaceNumberWithPool(pool, ports, actor, input),
  };
}

/**
 * The actor check every channel command of 02b shares.
 *
 * The claim carries the account the ADAPTER authenticated; the actor carries the account the
 * boundary was entered with. They must be the same platform account, otherwise a caller is
 * asking to act as somebody else and the answer is a refusal that reveals nothing (D9).
 */
function requireSameAccount(actor: ContinuationActor, context: P07ChannelContext): void {
  if (actor.kind !== 'C') { return deny('FORBIDDEN'); }
  if (actor.context.connectionId !== context.connectionId
    || actor.context.subject !== context.subject
    || actor.context.provider !== context.provider
    || actor.context.environment !== context.environment) { return deny('CHANNEL_PROOF_REQUIRED'); }
}

/**
 * §7: `prepareLinkHandoff` — the NEW account asks for an opaque token.
 *
 * The token is the only thing that leaves the server, and it names no endpoint and no
 * identity: issuing it must not reveal whether a previous owner exists (§4.1 step 1).
 */
export async function prepareLinkHandoffAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, claim: ChannelClaim): Promise<{ readonly pairHandle: string }> {
  requireSameAccount(actor, claim.context);
  return await prepareLinkHandoff(client, ports, claim);
}

/**
 * §7: `issueLinkConfirmation` — the PREVIOUS account presents the token.
 *
 * The presenting account is the choice of the previous owner (§4.1 step 2), so the actor
 * check is the whole authority: no client-supplied pair id is read.
 */
export async function issueLinkConfirmationAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly pairHandle: string; readonly key: string }):
  Promise<LinkConfirmationIssueResult> {
  if (actor.kind !== 'C') { return deny('FORBIDDEN'); }
  return await issueLinkConfirmation(client, ports, { pairHandle: input.pairHandle,
    key: input.key, context: actor.context });
}

/** §7: `cancelLinkConfirmation` — only the NEW endpoint may cancel its own request (§4.2). */
export async function cancelLinkConfirmationAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly confirmationId: string; readonly key: string }):
  Promise<{ readonly replayed: boolean }> {
  if (actor.kind !== 'C') { return deny('FORBIDDEN'); }
  return await cancelLinkConfirmation(client, ports, { confirmationId: input.confirmationId,
    key: input.key, context: actor.context });
}

/** §7: `presentLinkProof` — each side presents its own fresh proof for the issued request. */
export async function presentLinkProofAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly confirmationId: string; readonly claim: ChannelClaim }):
  Promise<void> {
  requireSameAccount(actor, input.claim.context);
  await presentLinkProof(client, ports, { confirmationId: input.confirmationId, claim: input.claim });
}

/** §7: `completeLinkConfirmation` — the PREVIOUS endpoint spends the request (§4.3). */
export async function completeLinkConfirmationAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly confirmationId: string; readonly key: string }):
  Promise<LinkConfirmationCompleteResult> {
  if (actor.kind !== 'C') { return deny('FORBIDDEN'); }
  return await completeLinkConfirmation(client, ports, { confirmationId: input.confirmationId,
    key: input.key, context: actor.context });
}

/** §7: `changeCrossChannelConsent` — the account that owns the binding, never a third party. */
export async function changeCrossChannelConsentAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: ChangeCrossChannelConsentInput):
  Promise<{ readonly replayed: boolean }> {
  const context = input.action === 'GIVEN' ? input.claim.context : input.context;
  requireSameAccount(actor, context);
  return await changeCrossChannelConsent(client, ports, input);
}

/**
 * §7: `replaceNumber` — Г3, always for the caller's OWN account.
 *
 * The contract's `ReplaceNumberInput` has no context at all: the endpoint that changes its
 * number is the authenticated one. Passing the actor's own context is therefore not an extra
 * parameter but the missing subject of the operation, and the boundary refuses any claim that
 * names another account.
 */
export async function replaceNumberAs(client: PoolClient, ports: ContinuationApiPorts,
  actor: ContinuationActor, input: { readonly expectedBindingVersion: number;
    readonly newClaim: ChannelClaim; readonly key: string;
    readonly preparedFences?: readonly PreparedRevocationFence[] }): Promise<ReplaceNumberResult> {
  requireSameAccount(actor, input.newClaim.context);
  return await replaceNumber(client, ports, { expectedBindingVersion: input.expectedBindingVersion,
    newClaim: input.newClaim, key: input.key,
    ...(input.preparedFences ? { preparedFences: input.preparedFences } : {}) });
}

async function runWithPreparedFences<T>(
  pool: LinkPool,
  ports: ContinuationApiPorts,
  planFences: (client: PoolClient) => Promise<readonly RevocationPrepareInput[]>,
  runTx: (client: PoolClient, preparedFences: readonly PreparedRevocationFence[]) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const preparedFences: PreparedRevocationFence[] = [];
    if (ports.revocationJournal) {
      const preClient = await pool.connect().catch(() => deny('NOT_READY'));
      let planned: readonly RevocationPrepareInput[];
      try {
        planned = await planFences(preClient);
      } finally {
        preClient.release();
      }
      // §2.1(54–55): a witness refusal is mapped by `prepareRevocationFence`, and a failure on
      // the SECOND (or later) fence must not leave the already-prepared speculative fences
      // dangling: an unapplied PREPARE that was never followed by COMMIT/ABORT is replayed as an
      // unresolved scope forever. Abort them best-effort, then report the same closed refusal.
      try {
        for (const fence of planned) {
          await prepareRevocationFence(ports.revocationJournal, fence);
          preparedFences.push({
            correlationId: fence.correlationId,
            scopeKind: fence.scopeKind,
            scopeId: fence.scopeId,
            fenceKind: fence.fenceKind,
            fenceValue: fence.fenceValue,
          });
        }
      } catch (error) {
        for (const prepared of preparedFences) {
          await ports.revocationJournal.abort(prepared.correlationId).catch(() => undefined);
        }
        throw error;
      }
    }

    let res: { readonly result: T; readonly localTxid: string };
    let appliedIds = new Set<string>();
    try {
      res = await runLinkCommand(pool, async (client) => {
        const inner = await runTx(client, preparedFences);
        if (preparedFences.length > 0) {
          const { rows } = await client.query<{ correlation_id: string }>(
            `SELECT correlation_id FROM foundation.restore_fence_applied WHERE correlation_id = ANY($1::uuid[])`,
            [preparedFences.map((f) => f.correlationId)],
          );
          appliedIds = new Set(rows.map((r) => r.correlation_id));
        }
        return inner;
      });
    } catch (error) {
      const rolledBackCleanly = typeof error === 'object' && error !== null
        && (error as { rolledBackCleanly?: boolean }).rolledBackCleanly === true;
      if (ports.revocationJournal && rolledBackCleanly) {
        for (const fence of preparedFences) {
          await ports.revocationJournal.abort(fence.correlationId).catch(() => undefined);
        }
      }
      if ((error instanceof RevocationScopeChangedError || error instanceof ReissueParticipantsChanged) && attempt === 0) {
        continue;
      }
      throw error;
    }
    if (ports.revocationJournal) {
      let firstCommitErr: unknown;
      for (const fence of preparedFences) {
        if (appliedIds.has(fence.correlationId)) {
          ports.revocationGate?.recordCommittedFence(fence.correlationId);
          try {
            await ports.revocationJournal.commit(fence.correlationId, res.localTxid);
          } catch (err) {
            firstCommitErr ??= err;
          }
        } else {
          await ports.revocationJournal.abort(fence.correlationId).catch(() => undefined);
        }
      }
      if (firstCommitErr !== undefined) {
        throw firstCommitErr instanceof RequestFailure ? firstCommitErr : deny('DEPENDENCY_UNAVAILABLE');
      }
    }
    return res.result;
  }
  return deny('PRECONDITION_FAILED');
}

export async function replaceNumberWithPool(
  pool: LinkPool,
  ports: ContinuationApiPorts,
  actor: ContinuationActor,
  input: { readonly expectedBindingVersion: number; readonly newClaim: ChannelClaim; readonly key: string },
): Promise<ReplaceNumberResult> {
  requireSameAccount(actor, input.newClaim.context);
  return runWithPreparedFences(
    pool,
    ports,
    async (client) => {
      const { rows: [row] } = await client.query<{ binding_id: string; period_id: string | null }>(`
        SELECT b.id AS binding_id, p.id AS period_id
          FROM foundation.channel_endpoints e
          JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
          LEFT JOIN foundation.phone_identity_numbers p ON p.identity_id = b.identity_id AND p.valid_to IS NULL
         WHERE e.connection_id = $1::uuid AND e.subject = $2`,
      [input.newClaim.context.connectionId, input.newClaim.context.subject]);
      if (!row) { return []; }
      const fences: RevocationPrepareInput[] = [{
        correlationId: randomUUID(),
        scopeKind: 'BINDING',
        scopeId: row.binding_id,
        fenceKind: 'REVOKED',
        fenceValue: 'NUMBER_REPLACED',
      }];
      if (row.period_id) {
        fences.push({
          correlationId: randomUUID(),
          scopeKind: 'NUMBER',
          scopeId: row.period_id,
          fenceKind: 'NUMBER_REPLACED',
          fenceValue: 'SUPERSEDED',
        });
      }
      return fences;
    },
    (client, preparedFences) => replaceNumberAs(client, ports, actor, { ...input, preparedFences }),
  );
}

export async function changeCrossChannelConsentWithPool(
  pool: LinkPool,
  ports: ContinuationApiPorts,
  actor: ContinuationActor,
  input: ChangeCrossChannelConsentInput,
): Promise<{ readonly replayed: boolean }> {
  const context = input.action === 'GIVEN' ? input.claim.context : input.context;
  requireSameAccount(actor, context);
  return runWithPreparedFences(
    pool,
    ports,
    async (client) => {
      if (input.action !== 'REVOKED') { return []; }
      const { rows: [row] } = await client.query<{
        binding_id: string;
        period_id: string | null;
        given_consent_id: string | null;
      }>(`
        SELECT b.id AS binding_id,
               (SELECT p.id FROM foundation.phone_identity_numbers p
                 WHERE p.identity_id = b.identity_id AND p.valid_to IS NULL LIMIT 1) AS period_id,
               (SELECT c.id FROM foundation.consent_records c
                  JOIN foundation.legal_documents d ON d.id = c.document_id
                 WHERE c.channel_endpoint_id = e.id
                   AND d.purpose = 'CROSS_CHANNEL_IDENTITY'
                   AND d.kind = 'CONSENT_FORM'
                   AND c.action = 'GIVEN'
                   AND c.source = 'CHANNEL'
                   AND c.purpose = 'CROSS_CHANNEL_IDENTITY'
                   AND NOT EXISTS (SELECT 1 FROM foundation.consent_records rev WHERE rev.supersedes_id = c.id)
                 ORDER BY (c.document_version_id = d.current_version_id) DESC, c.occurred_at DESC, c.id DESC
                 LIMIT 1) AS given_consent_id
          FROM foundation.channel_endpoints e
          JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
         WHERE e.connection_id = $1::uuid AND e.subject = $2`,
      [context.connectionId, context.subject]);
      if (!row || !row.given_consent_id) { return []; }
      const fences: RevocationPrepareInput[] = [{
        correlationId: randomUUID(),
        scopeKind: 'CONSENT',
        scopeId: row.given_consent_id,
        fenceKind: 'CONSENT_WITHDRAWN',
        fenceValue: 'REVOKED',
      }];
      if (row.period_id !== null) {
        fences.push({
          correlationId: randomUUID(),
          scopeKind: 'BINDING',
          scopeId: row.binding_id,
          fenceKind: 'REVOKED',
          fenceValue: 'CONSENT_WITHDRAWN',
        });
      }
      return fences;
    },
    (client, preparedFences) => changeCrossChannelConsentAs(client, ports, actor, { ...input, preparedFences }),
  );
}

export async function recordReissueWithPool(
  pool: LinkPool,
  ports: ContinuationApiPorts,
  actor: ContinuationActor,
  input: { readonly requestId: string; readonly newOwnerClaim: ChannelClaim; readonly evidenceRef: string; readonly key: string },
): Promise<{ readonly replayed: boolean }> {
  if (actor.kind !== 'STAFF') { return deny('FORBIDDEN'); }
  return runWithPreparedFences(
    pool,
    ports,
    async (client) => {
      const number = requireProof(ports.ring, input.newOwnerClaim.context, input.newOwnerClaim.proof);
      const { rows: [period] } = await client.query<{ id: string }>(
        `SELECT id FROM foundation.phone_identity_numbers WHERE number_digest = $1 AND digest_key_id = $2 AND valid_to IS NULL LIMIT 1`,
        [number.digest, number.keyId],
      );
      if (!period) { return []; }
      const { rows: participants } = await client.query<{ binding_id: string | null; is_isolated_new: boolean }>(`
        SELECT b.id AS binding_id,
               (e.connection_id = $1::uuid AND e.subject = $2 AND EXISTS (
                 WITH RECURSIVE binding_lineage(binding_id, depth) AS (
                   SELECT b.id, 0
                   UNION ALL
                   SELECT change.old_binding_id, lineage.depth + 1
                     FROM foundation.channel_binding_consent_changes change
                     JOIN binding_lineage lineage ON lineage.binding_id = change.new_binding_id
                     JOIN foundation.endpoint_bindings previous
                       ON previous.id = change.old_binding_id
                      AND previous.endpoint_id = change.endpoint_id
                      AND previous.identity_id = change.identity_id
                      AND previous.state = 'REVOKED'
                      AND previous.revoke_reason = 'CONSENT_CHANGED'
                    WHERE lineage.depth < 32
                 )
                 SELECT 1 FROM foundation.identity_continuations d
                  WHERE d.outcome = 'ISOLATED' AND d.number_digest = $3
                    AND d.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage)
               )) AS is_isolated_new
          FROM foundation.channel_endpoints e
          LEFT JOIN foundation.endpoint_bindings b ON b.endpoint_id = e.id AND b.state = 'ACTIVE'
         WHERE (e.connection_id = $1::uuid AND e.subject = $2)
            OR EXISTS (SELECT 1 FROM foundation.phone_identity_numbers p WHERE p.identity_id = b.identity_id
                        AND p.valid_to IS NULL AND p.number_digest = $3 AND p.digest_key_id = $4)
            OR EXISTS (
              WITH RECURSIVE binding_lineage(binding_id, depth) AS (
                SELECT b.id, 0
                UNION ALL
                SELECT change.old_binding_id, lineage.depth + 1
                  FROM foundation.channel_binding_consent_changes change
                  JOIN binding_lineage lineage ON lineage.binding_id = change.new_binding_id
                  JOIN foundation.endpoint_bindings previous
                    ON previous.id = change.old_binding_id
                   AND previous.endpoint_id = change.endpoint_id
                   AND previous.identity_id = change.identity_id
                   AND previous.state = 'REVOKED'
                   AND previous.revoke_reason = 'CONSENT_CHANGED'
                 WHERE lineage.depth < 32
              )
              SELECT 1 FROM foundation.identity_continuations d
               WHERE d.outcome = 'ISOLATED' AND d.number_digest = $3
                 AND d.isolated_binding_id IN (SELECT lineage.binding_id FROM binding_lineage lineage))`,
      [input.newOwnerClaim.context.connectionId, input.newOwnerClaim.context.subject, number.digest, number.keyId]);

      const fences: RevocationPrepareInput[] = [{
        correlationId: randomUUID(),
        scopeKind: 'NUMBER',
        scopeId: period.id,
        fenceKind: 'NUMBER_REISSUED',
        fenceValue: 'REISSUED',
      }];
      for (const p of participants) {
        if (p.binding_id) {
          fences.push({
            correlationId: randomUUID(),
            scopeKind: 'BINDING',
            scopeId: p.binding_id,
            fenceKind: 'REVOKED',
            fenceValue: 'NUMBER_REISSUED',
          });
        }
      }
      return fences;
    },
    async (client, preparedFences) => {
      const { rows: [request] } = await client.query<{ city_id: string }>(
        'SELECT city_id FROM foundation.requests WHERE id=$1', [input.requestId]);
      if (!request) { return deny('NOT_FOUND'); }
      if (!await ports.staffCapability.permits(client, { staffId: actor.staffId, cityId: request.city_id,
        capability: 'requests.review' })) { return deny('FORBIDDEN'); }
      const result = await recordReissue(client, ports, { ...input, staffId: actor.staffId, preparedFences });
      return { replayed: result.replayed };
    },
  );
}

export async function completeLinkConfirmationWithPool(
  pool: LinkPool,
  ports: ContinuationApiPorts,
  actor: ContinuationActor,
  input: { readonly confirmationId: string; readonly key: string },
): Promise<LinkConfirmationCompleteResult> {
  if (actor.kind !== 'C') { return deny('FORBIDDEN'); }
  return runWithPreparedFences(
    pool,
    ports,
    async (client) => {
      const { rows: [row] } = await client.query<{ new_binding_id: string | null }>(
        `SELECT new_binding_id FROM foundation.channel_link_confirmations WHERE id = $1::uuid`,
        [input.confirmationId],
      );
      if (!row?.new_binding_id) { return []; }
      return [{
        correlationId: randomUUID(),
        scopeKind: 'BINDING',
        scopeId: row.new_binding_id,
        fenceKind: 'REVOKED',
        fenceValue: 'CONTINUATION',
      }];
    },
    (client, preparedFences) => completeLinkConfirmation(client, ports, {
      confirmationId: input.confirmationId,
      key: input.key,
      context: actor.context,
      preparedFences,
    }),
  );
}
