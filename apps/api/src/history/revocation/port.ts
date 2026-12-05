/**
 * P07-04a · External Revocation Journal Port & Local Durable Adapter for T
 * (docs/P07-04-CONTRACT.md §11.3, Q04-13).
 */
import { randomUUID } from 'node:crypto';
import { deny, RequestFailure } from '../../requests/intake/errors.js';

/**
 * The closed vocabulary a witness refusal may be reported with (P07-STORE §2.1:54-55).
 *
 * It is a literal list — not an import from `infrastructure/cloud-witness` — on purpose: the
 * domain talks to the `RevocationJournalPort` abstraction and must not depend on the cloud
 * adapter's module, and only these two literals are ever copied out of a port error.
 */
const WITNESS_REFUSAL_CODES = ['DEPENDENCY_UNAVAILABLE', 'CLOUD_WITNESS_INTEGRITY_VIOLATION'] as const;

/**
 * STORE-18 · translates a witness-port refusal into the request-domain type.
 *
 * `sendClientProblem` maps only `RequestFailure` codes (`client-routes.ts:417-457`), so a live
 * cloud refusal that escaped as its own error class surfaced as a `500` instead of the
 * contractual `503 NOT_READY` for `DEPENDENCY_UNAVAILABLE` (§2.1:54-55). EVERY
 * `RevocationJournalPort.prepare` call site wraps the call in this helper; leaving even one
 * bare reintroduces exactly that 500 on that route.
 *
 * A port that already answers the domain type is passed through UNCHANGED, so no existing
 * behaviour is altered. The original failure is preserved for logs in SANITIZED form only: the
 * port's closed `code` when it is one of the two allowed literals, otherwise the fixed marker
 * `WITNESS_PORT_REFUSED`. No SDK message, endpoint, bucket, key, credential or stack is copied,
 * and `cause` is a frozen object with that single field.
 */
export function revocationPrepareFailure(error: unknown): RequestFailure {
  if (error instanceof RequestFailure) { return error; }
  let code: unknown;
  try {
    code = typeof error === 'object' && error !== null
      ? Reflect.getOwnPropertyDescriptor(error, 'code')?.value
      : undefined;
  } catch { code = undefined; }
  const reason = WITNESS_REFUSAL_CODES.find((candidate) => candidate === code) ?? 'WITNESS_PORT_REFUSED';
  const failure = new RequestFailure('DEPENDENCY_UNAVAILABLE');
  failure.cause = Object.freeze({ reason });
  return failure;
}

/** `prepare` with the domain mapping applied: the ONLY form a route may call. */
export async function prepareRevocationFence(journal: RevocationJournalPort,
  input: RevocationPrepareInput): Promise<RevocationPrepareReceipt> {
  try {
    return await journal.prepare(input);
  } catch (error) {
    throw revocationPrepareFailure(error);
  }
}

export type RevocationScopeKind =
  | 'MEMBERSHIP'
  | 'BINDING'
  | 'SETTINGS'
  | 'CONSENT'
  | 'NUMBER'
  | 'INVITATION'
  | 'CLIENT_FILE';

export type RevocationFenceKind =
  | 'REVOKED'
  | 'SETTINGS_HIDDEN'
  | 'CONSENT_WITHDRAWN'
  | 'NUMBER_REPLACED'
  | 'NUMBER_REISSUED'
  | 'INVITATION_CLOSED'
  | 'FILE_DETACHED';

export interface RevocationPrepareInput {
  readonly correlationId: string;
  readonly scopeKind: RevocationScopeKind;
  readonly scopeId: string;
  readonly auxRequestId?: string | null;
  readonly fenceKind: RevocationFenceKind;
  readonly fenceValue: string;
}

export interface RevocationPrepareReceipt {
  readonly correlationId: string;
  readonly prepareLsn: number;
}

export interface RevocationJournalEntry {
  readonly prepareLsn: number;
  readonly correlationId: string;
  readonly scopeKind: RevocationScopeKind;
  readonly scopeId: string;
  readonly auxRequestId: string | null;
  readonly fenceKind: RevocationFenceKind;
  readonly fenceValue: string;
  readonly state: 'PREPARED' | 'COMMITTED' | 'ABORTED';
  readonly localTxid: string | null;
}

export interface RevocationWatermark {
  readonly highWatermark: number;
  readonly attestedAfterRestore: boolean;
}

export interface RevocationJournalPort {
  prepare(input: RevocationPrepareInput): Promise<RevocationPrepareReceipt>;
  commit(correlationId: string, localTxid: string): Promise<void>;
  abort(correlationId: string): Promise<void>;
  readAll(upToLsn: number): Promise<readonly RevocationJournalEntry[]>;
  confirmedHighWatermark(): Promise<RevocationWatermark>;
}

/**
 * Isolated local durable-adapter of composition T (Q04-13).
 * Supports simulating crash states (uncommitted PREPARE, LSN gaps, unattested watermark)
 * for `p07-restore-revoke.test.ts`. Live Yandex Cloud integration belongs to P07-STORE.
 */
export class LocalDurableRevocationJournal implements RevocationJournalPort {
  private nextLsn = 1;
  private readonly entries = new Map<number, RevocationJournalEntry>();
  private readonly byCorrelation = new Map<string, number>();
  private attested = true;
  private failNextPrepare = false;

  setWatermarkAttested(attested: boolean): void {
    this.attested = attested;
  }

  setFailNextPrepare(fail: boolean): void {
    this.failNextPrepare = fail;
  }

  /** Test helper: inject a raw entry (e.g. gap in prepare_lsn or uncommitted PREPARE). */
  injectRawEntry(entry: RevocationJournalEntry): void {
    this.entries.set(entry.prepareLsn, entry);
    this.byCorrelation.set(entry.correlationId, entry.prepareLsn);
    if (entry.prepareLsn >= this.nextLsn) {
      this.nextLsn = entry.prepareLsn + 1;
    }
  }

  prepare(input: RevocationPrepareInput): Promise<RevocationPrepareReceipt> {
    return Promise.resolve().then(() => {
      if (this.failNextPrepare) {
        this.failNextPrepare = false;
        return deny('DEPENDENCY_UNAVAILABLE');
      }
      const existingLsn = this.byCorrelation.get(input.correlationId);
      if (existingLsn !== undefined) {
        return { correlationId: input.correlationId, prepareLsn: existingLsn };
      }
      const lsn = this.nextLsn++;
      this.entries.set(lsn, {
        prepareLsn: lsn,
        correlationId: input.correlationId,
        scopeKind: input.scopeKind,
        scopeId: input.scopeId,
        auxRequestId: input.auxRequestId ?? null,
        fenceKind: input.fenceKind,
        fenceValue: input.fenceValue,
        state: 'PREPARED',
        localTxid: null,
      });
      this.byCorrelation.set(input.correlationId, lsn);
      return { correlationId: input.correlationId, prepareLsn: lsn };
    });
  }

  commit(correlationId: string, localTxid: string): Promise<void> {
    return Promise.resolve().then(() => {
      const lsn = this.byCorrelation.get(correlationId);
      if (lsn === undefined) { return deny('DEPENDENCY_UNAVAILABLE'); }
      const entry = this.entries.get(lsn);
      if (!entry) { return deny('DEPENDENCY_UNAVAILABLE'); }
      if (entry.state === 'ABORTED') { return deny('CONFLICT'); }
      this.entries.set(lsn, { ...entry, state: 'COMMITTED', localTxid });
    });
  }

  abort(correlationId: string): Promise<void> {
    const lsn = this.byCorrelation.get(correlationId);
    if (lsn === undefined) { return Promise.resolve(); }
    const entry = this.entries.get(lsn);
    if (!entry || entry.state === 'COMMITTED') { return Promise.resolve(); }
    this.entries.set(lsn, { ...entry, state: 'ABORTED' });
    return Promise.resolve();
  }

  readAll(upToLsn: number): Promise<readonly RevocationJournalEntry[]> {
    const result: RevocationJournalEntry[] = [];
    for (const [lsn, entry] of this.entries.entries()) {
      if (lsn <= upToLsn) {
        result.push(entry);
      }
    }
    result.sort((a, b) => a.prepareLsn - b.prepareLsn);
    return Promise.resolve(result);
  }

  confirmedHighWatermark(): Promise<RevocationWatermark> {
    let maxLsn = 0;
    for (const lsn of this.entries.keys()) {
      if (lsn > maxLsn) { maxLsn = lsn; }
    }
    return Promise.resolve({ highWatermark: maxLsn, attestedAfterRestore: this.attested });
  }

  snapshot(): readonly RevocationJournalEntry[] {
    return [...this.entries.values()].sort((a, b) => a.prepareLsn - b.prepareLsn);
  }
}

export async function runWithRevocationFence<T>(
  journal: RevocationJournalPort | undefined,
  prep: Omit<RevocationPrepareInput, 'correlationId'>,
  work: (correlationId: string, markRolledBack: () => void) => Promise<T>,
): Promise<T> {
  const correlationId = randomUUID();
  if (journal) {
    // P2-N5: this helper is a fence path the contract names, so it MUST use the same mapping
    // as every route. A bare `journal.prepare` here would resurrect the original 500 on any
    // future caller, even though all current call sites go through `prepareRevocationFence`.
    await prepareRevocationFence(journal, { ...prep, correlationId });
  }
  const state = { rolledBack: false };
  const markRolledBack = () => {
    state.rolledBack = true;
  };
  let result: T;
  try {
    result = await work(correlationId, markRolledBack);
  } catch (error) {
    if (journal && state.rolledBack) {
      await journal.abort(correlationId).catch(() => undefined);
    }
    throw error;
  }
  if (journal) {
    try {
      await journal.commit(correlationId, correlationId);
    } catch (error) {
      // A refused COMMIT is an off-site refusal of a fence that is already prepared, so it is
      // the same closed `DEPENDENCY_UNAVAILABLE` — never the adapter's own error type.
      throw revocationPrepareFailure(error);
    }
  }
  return result;
}
