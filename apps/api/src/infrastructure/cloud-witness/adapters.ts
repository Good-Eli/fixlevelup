/**
 * P07-STORE · the compositional dual-write adapters of the three critical contours
 * (docs/P07-STORE-CONTRACT.md §2.2–§2.4, `D101`).
 *
 * One rule governs all of them: a critical event is acknowledged ONLY after it is durable
 * in its local source of truth AND in the active cloud bucket. A cloud failure is a closed
 * `DEPENDENCY_UNAVAILABLE` (`LEDGER_UNAVAILABLE` for the file ledger), and a partial success
 * is never confirmed.
 *
 * The local side of the revocation journal and the client file ledger is a PERSISTENT store
 * outside the PostgreSQL snapshot (`LocalWitnessStore`), which survives a process restart and
 * a rollback of the main database. It records, per entry, whether the S3 object was already
 * confirmed (`prepareSynced` / `decisionSynced`) and the COMPLETE `(generation,
 * profileRevisionId, profileCode, bucket, keyPrefix)` binding of the entry. Before a new
 * sequence number is handed out, an idempotent local-ahead catch-up re-writes every
 * unconfirmed object in ascending order, so the cloud chain never has a gap.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { RevocationFenceKind, RevocationJournalEntry, RevocationJournalPort,
  RevocationPrepareInput, RevocationPrepareReceipt, RevocationScopeKind,
  RevocationWatermark } from '../../history/revocation/port.js';
import type { DurableFloorStore, FileLedger, FileLedgerVerifier, LedgerEvent, LedgerFloor, LedgerGraph,
  LedgerHead, LedgerMembership, LedgerPosition, LedgerScope, SignedLedgerHead } from '../../files/file-ledger/contract.js';
import { FileLedgerError } from '../../files/file-ledger/contract.js';
import type { ClientFileLedgerHead, ClientFileLedgerPort } from '../../files/client-files/types.js';
import { WITNESS_SCHEMA_VERSION, canonicalJson, envelopeSha256, exactInteger, padded,
  witnessEnvelope } from './codec.js';
import type { WitnessContour } from './codec.js';
import type { CloudWitnessConfig } from './config.js';
import { witnessFailure, isCloudWitnessOperationError } from './errors.js';
import type { WitnessLogger } from './witness-store.js';
import { putImmutableWitnessObject } from './witness-store.js';
import type { WitnessObjectRecord } from './multi-profile-reader.js';
import { contourPayload } from './multi-profile-reader.js';
import type { S3Client } from '@aws-sdk/client-s3';
import { DurableStoreError } from './durable-store.js';
import type { CloudWitnessProfileCode, CloudWitnessRuntimeVerdict, WitnessGenerationBinding } from './types.js';
import { CLOUD_WITNESS_SEED_REVISION_ID } from './types.js';

// ---------------------------------------------------------------------------
// The active generation binding: the single thing a writer needs.
// ---------------------------------------------------------------------------

/**
 * Resolves the generation a writer must fence itself to.
 *
 * While the seed placeholder is active (`active_profile_revision_id = ...0431`) every live
 * writer refuses: there is no configured bucket, and a "successful" local write would be a
 * confirmed operation with no external witness. The caller maps the refusal onto its own
 * vocabulary.
 */
export interface ActiveBindingSource {
  active(): Promise<WitnessGenerationBinding | undefined>;
}

/**
 * The live-writer admission gate (`D109` п. 2, §5(2)).
 *
 * A writer may allocate a new sequence number ONLY when the merged manifest and the database
 * agree: no rollback (`MANIFEST_AHEAD`), no invalid signature, no unresolved non-empty
 * `PENDING`, no parity drift and no seed placeholder. Without this gate a live writer would
 * happily append to a generation that recovery has already declared unusable.
 *
 * It is a separate port from `ActiveBindingSource` on purpose: the binding answers "where do
 * I write", the gate answers "may I write at all". Both are consulted on every allocation.
 */
export interface WitnessWriteGate {
  verdict(): Promise<CloudWitnessRuntimeVerdict>;
}

/** A gate that admits every write — used only where the contour is not yet installed. */
export class AlwaysOpenGate implements WitnessWriteGate {
  verdict(): Promise<CloudWitnessRuntimeVerdict> { return Promise.resolve(Object.freeze({ blocked: false })); }
}

/** One mirror a contour object can be written to. */
export interface ContourWriter {
  readonly binding: WitnessGenerationBinding;
  readonly client: S3Client;
}

/**
 * The single write path of every contour.
 *
 * It builds the canonical envelope, writes it immutably into the generation's own bucket and
 * translates a closed store failure into the caller's vocabulary. A contour object is never
 * deleted and never rewritten.
 *
 * Every allocation goes through `binding()`, which is the fence: the binding must be
 * non-seed, the manifest/DB verdict must be unblocked, and the binding's generation must be
 * the one the source currently reports — so a binding captured before a `Switch` cannot be
 * used to write into the superseded generation.
 */
export class WitnessContourWriter {
  constructor(private readonly config: CloudWitnessConfig,
    private readonly source: ActiveBindingSource,
    private readonly clients: (binding: WitnessGenerationBinding) => S3Client | undefined,
    private readonly logger?: WitnessLogger,
    private readonly gate: WitnessWriteGate = new AlwaysOpenGate(),
    private readonly generationLock?: <T>(fn: () => Promise<T>) => Promise<T>) {}

  withGenerationFence<T>(fn: () => Promise<T>): Promise<T> {
    return this.generationLock === undefined ? fn() : this.generationLock(fn);
  }

  /**
   * The active binding, or a closed refusal.
   *
   * Three independent refusals, in this order: the seed placeholder is not writable; the
   * manifest/DB verdict must admit a live writer; and the binding must still be the CURRENT
   * one (a `Switch` that committed between selection and allocation invalidates it).
   */
  async binding(): Promise<WitnessGenerationBinding> {
    // D-2 (P2-1): BOTH reads of the binding source are funnelled. `WitnessRevocationJournal
    // .prepare` and `WitnessClientFileLedger.appendDeletionEvent` call `binding()` directly
    // (not through `bindingOrUnavailable`), so an ordinary `Error` from an unreachable
    // database inside `restoreChain` used to escape them as a generic 500 instead of the
    // contract's `DEPENDENCY_UNAVAILABLE` (§2.1:54-55). Wrapping the source call here closes
    // BOTH ports at the single place they share, and still lets a programming error through.
    let active: WitnessGenerationBinding | undefined;
    try { active = await this.source.active(); } catch (error) { witnessRefusal(error); }
    if (active === undefined || active.profileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID) {
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
    let verdict: CloudWitnessRuntimeVerdict;
    // N-2: only a closed witness refusal means "the verdict cannot be established". A
    // `TypeError` from the gate is a BUG and must not become a dependency refusal, or it is
    // never investigated.
    try { verdict = await this.gate.verdict(); } catch (error) { witnessRefusal(error); }
    if (verdict.blocked) {
      this.logger?.event(verdict.reason === 'SIGNATURE_INVALID' || verdict.reason === 'PARITY_MISMATCH'
        ? 'cloud_witness_integrity_violation' : 'cloud_witness_unavailable');
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
    // Re-read the source: a concurrent `Switch` may have moved the generation. Writing into
    // the superseded generation after the switch is exactly what §5(2) forbids.
    let current: WitnessGenerationBinding | undefined;
    try { current = await this.source.active(); } catch (error) { witnessRefusal(error); }
    if (current === undefined || current.generation !== active.generation
      || current.profileRevisionId !== active.profileRevisionId) {
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
    return active;
  }

  /**
   * The generation fence of a NEW allocation (§5(2), §5(3) "generation writer fencing").
   *
   * A caller captures `binding()` at the START of an operation and then awaits local reads, an
   * idempotent catch-up and a PostgreSQL mutation. A `Switch` that completes inside that window
   * must not be followed by a NEW `PREPARE` / `append` / `pin` in the superseded generation, so
   * the active generation is re-read immediately before the point of no return (the durable
   * local allocation or the PostgreSQL mutation) and any drift is a closed refusal that leaves
   * no sequence number behind.
   *
   * A terminal `COMMIT`/`ABORT` of an ALREADY prepared entry is deliberately NOT fenced here:
   * §2.2 requires it to land in its `prepare`-time generation even after a profile switch, and
   * the catch-up of an already locally fixed fact must likewise republish into the generation
   * recorded with it — the contract treats those as recovery, not as a new allocation.
   */
  async assertCurrent(binding: WitnessGenerationBinding): Promise<void> {
    let verdict: CloudWitnessRuntimeVerdict;
    try { verdict = await this.gate.verdict(); } catch (error) { witnessRefusal(error); }
    if (verdict.blocked) {
      this.logger?.event(verdict.reason === 'SIGNATURE_INVALID' || verdict.reason === 'PARITY_MISMATCH'
        ? 'cloud_witness_integrity_violation' : 'cloud_witness_unavailable');
      witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
    let current: WitnessGenerationBinding | undefined;
    // N-2: a `TypeError` from the binding source is a bug, not a moved generation.
    try { current = await this.source.active(); } catch (error) { witnessRefusal(error); }
    if (current === undefined || current.profileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID
      || current.generation !== binding.generation
      || current.profileRevisionId !== binding.profileRevisionId
      || current.bucket !== binding.bucket
      || current.keyPrefix !== binding.keyPrefix
      || current.profileCode !== binding.profileCode) {
      this.logger?.event('cloud_witness_unavailable');
      witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
  }

  /**
   * Writes one contour object into the bucket its binding names.
   *
   * `key` is the GENERATION-RELATIVE leaf of the object; the contour prefix
   * (`gen-<G>/<contour>/`) is composed here, so a caller can never accidentally build a
   * double-prefixed or an off-contour key. `binding` is the `prepare`-time binding: a
   * `COMMIT`/`ABORT` must land in the generation AND bucket its `PREPARE` was written to, even
   * if a profile switch happened in between.
   */
  async write(contour: WitnessContour, binding: WitnessGenerationBinding, key: string, sequence: number,
    previousHash: string | null, payload: unknown): Promise<string> {
    const client = this.clients(binding);
    if (client === undefined) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    const envelope = witnessEnvelope(contour, binding.profileCode, binding.generation, sequence, previousHash, payload);
    const bytes = Buffer.from(canonicalJson(envelope), 'utf8');
    await putImmutableWitnessObject(client, this.config, binding.bucket,
      `${binding.keyPrefix}/${WitnessContourWriter.prefix(binding, contour)}/${key}`, bytes, this.logger);
    return envelope.sha256;
  }

  /** The generation-relative key prefix of one contour. */
  static prefix(binding: WitnessGenerationBinding, contour: WitnessContour): string {
    return `gen-${padded(binding.generation, 6)}/${contour}`;
  }
}

/**
 * A promise-chain mutex.
 *
 * The local journal and the local client-file ledger are read-modify-write over one array, so
 * two concurrent `prepare()`/`appendDeletionEvent()` calls would otherwise read the same
 * snapshot and both allocate the SAME `prepareLsn`/`seq` — a silent collision that would only
 * surface later as a `412` mismatch in S3. Every mutating method runs inside this lock, so
 * allocation and the local write are serialized in-process. Cross-process safety comes from
 * the immutable S3 key: the second writer of one slot gets a `412` with different content and
 * is refused.
 */
class SerialLock {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    // The chain must not reject: one failed critical write must not poison every later one.
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

// ---------------------------------------------------------------------------
// 1. P07-04a · RevocationJournalPort
// ---------------------------------------------------------------------------

/**
 * The durable local record of one revocation journal entry (§2.2 rule 1).
 *
 * It carries the FULL `prepare`-time binding — bucket, key prefix and profile code included —
 * not just the generation numbers. A terminal `COMMIT`/`ABORT` must land in the exact bucket
 * its `PREPARE` was written to, even after a profile switch changed which bucket is active;
 * storing only `(generation, profileRevisionId)` would let a terminal write be redirected into
 * the NEW bucket under an OLD generation number, splitting the chain across two buckets.
 */
export interface LocalRevocationEntry {
  readonly prepareLsn: number;
  readonly correlationId: string;
  readonly scopeKind: RevocationJournalEntry['scopeKind'];
  readonly scopeId: string;
  readonly auxRequestId: string | null;
  readonly fenceKind: RevocationJournalEntry['fenceKind'];
  readonly fenceValue: string;
  readonly state: 'PREPARED' | 'COMMITTED' | 'ABORTED';
  readonly localTxid: string | null;
  /** The complete `prepare`-time binding of this entry. */
  readonly binding: WitnessGenerationBinding;
  /**
   * The DOMAIN digest of the `PREPARE` entry: the envelope `sha256` field of the object that
   * was (or must be) published, i.e. `SHA-256` over the canonical envelope headers PLUS the
   * canonical payload. A `COMMIT`/`ABORT` links to exactly this value, and a reader verifies
   * the link against the SAME envelope field — never against a digest of the whole stored
   * object, which is a different hash (envelope + declared digest).
   */
  readonly prepareEntrySha256: string;
  /** Sync bookkeeping is mutable: a catch-up marks the object confirmed in place. */
  prepareSynced: boolean;
  decisionSynced: boolean;
}

/**
 * The persistent local source of the revocation journal.
 *
 * It is deliberately a port: the production composition backs it with a durable store outside
 * the PostgreSQL snapshot, and the tests use the in-memory implementation below. What matters
 * for the contract is that it survives a restart of the process (a new instance over the same
 * backing store sees the same entries and the same `nextLsn`).
 */
export interface LocalRevocationStore {
  load(): Promise<readonly LocalRevocationEntry[]>;
  save(entries: readonly LocalRevocationEntry[]): Promise<void>;
  /**
   * An optional CROSS-PROCESS exclusive section around one read-modify-write.
   *
   * The `SerialLock` below only orders this process. A durable store shared by two processes
   * must also serialize allocation, or both would read the same maximum LSN and claim it.
   */
  exclusive?<R>(fn: () => Promise<R>): Promise<R>;
}

export class MemoryRevocationStore implements LocalRevocationStore {
  private entries: readonly LocalRevocationEntry[] = [];
  load(): Promise<readonly LocalRevocationEntry[]> { return Promise.resolve(this.entries); }
  save(entries: readonly LocalRevocationEntry[]): Promise<void> {
    this.entries = [...entries];
    return Promise.resolve();
  }
}

/**
 * The witness-aware `RevocationJournalPort`.
 *
 * `PREPARE` records form one linear chain by `prepareLsn`
 * (`PREPARE(lsn).previousHash = PREPARE(lsn-1).entrySha256`), while `COMMIT`/`ABORT` link to
 * their own `PREPARE` — so interleaved commits of competing transactions can never break the
 * replay order. Every entry is written to the FULL binding it was given at `prepare` time.
 */
export class WitnessRevocationJournal implements RevocationJournalPort {
  private readonly lock = new SerialLock();

  constructor(private readonly writer: WitnessContourWriter, private readonly store: LocalRevocationStore) {}

  /**
   * Local-ahead catch-up: re-writes every unconfirmed object in ascending `prepareLsn`, each
   * into ITS OWN prepare-time binding.
   *
   * A missing predecessor is a fail-closed `DEPENDENCY_UNAVAILABLE`, never a silent `null`:
   * a `null` `previousHash` in the middle of the chain would look exactly like the genesis
   * record and would let a broken chain pass a naive continuity check.
   */
  private async catchUp(entries: readonly LocalRevocationEntry[]): Promise<void> {
    for (const entry of entries) {
      if (entry.prepareSynced && (entry.state === 'PREPARED' || entry.decisionSynced)) { continue; }
      const previous = this.predecessorOf(entries, entry);
      if (!entry.prepareSynced) {
        await this.writePrepare(entry, previous);
        entry.prepareSynced = true;
      }
      if (entry.state !== 'PREPARED' && !entry.decisionSynced) {
        await this.writeDecision(entry);
        entry.decisionSynced = true;
      }
    }
  }

  private async loadVerified(): Promise<LocalRevocationEntry[]> {
    const entries = [...await this.store.load()].sort((left, right) => left.prepareLsn - right.prepareLsn);
    this.assertLocalChain(entries);
    return entries;
  }

  /**
   * Verifies the LOCAL journal before anything is replayed (§2.2(2), §5(3)).
   *
   * A gap, a duplicate `prepareLsn`/`correlationId`, or a stored digest that is not the domain
   * digest of the entry's own envelope is a corrupted local source of truth: publishing it
   * would fork the cloud chain, so the operation refuses instead of "repairing" the history.
   */
  private assertLocalChain(ordered: readonly LocalRevocationEntry[]): void {
    const seenCorrelations = new Set<string>();
    for (let index = 0; index < ordered.length; index += 1) {
      const entry = ordered[index];
      if (entry === undefined || entry.prepareLsn !== index + 1) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      if (seenCorrelations.has(entry.correlationId)) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      seenCorrelations.add(entry.correlationId);
      const predecessor = index === 0 ? undefined : ordered[index - 1];
      const previousHash = predecessor === undefined ? null : predecessor.prepareEntrySha256;
      if (this.prepareDigest(entry, previousHash) !== entry.prepareEntrySha256) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
    }
  }

  /**
   * The DOMAIN digest of one `PREPARE` entry — the envelope `sha256` field of the object.
   *
   * It covers the canonical envelope headers (contour, profile code, generation, sequence and
   * `previousHash`) plus the canonical payload, which is exactly what a reader re-computes from
   * the stored object. It is deliberately NOT the digest of the canonical payload alone (which
   * a reader cannot reproduce from the envelope field) and not the digest of the whole stored
   * object (which also covers the declared `sha256` itself).
   */
  private prepareDigest(entry: LocalRevocationEntry, previousHash: string | null): string {
    return witnessEnvelope('revocation', entry.binding.profileCode, entry.binding.generation,
      entry.prepareLsn, previousHash, this.preparePayload(entry)).sha256;
  }

  /** `PREPARE(lsn).previousHash` — the predecessor's own digest, or `null` for LSN 1. */
  private predecessorOf(entries: readonly LocalRevocationEntry[], entry: LocalRevocationEntry): string | null {
    if (entry.prepareLsn === 1) { return null; }
    const predecessor = entries.find((candidate) => candidate.prepareLsn === entry.prepareLsn - 1);
    if (predecessor === undefined) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    return predecessor.prepareEntrySha256;
  }

  private prepareKey(entry: LocalRevocationEntry): string {
    // The PREPARE key deliberately carries NO correlationId: two writers can never occupy
    // one prepareLsn, and a second claim gets a 412 with different content.
    return `${padded(entry.prepareLsn, 12)}-PREPARE.json`;
  }

  private decisionKey(entry: LocalRevocationEntry): string {
    return `${padded(entry.prepareLsn, 12)}-${entry.correlationId}-${entry.state === 'COMMITTED' ? 'COMMIT' : 'ABORT'}.json`;
  }

  private preparePayload(entry: LocalRevocationEntry): Record<string, unknown> {
    return {
      prepareLsn: entry.prepareLsn, correlationId: entry.correlationId, scopeKind: entry.scopeKind,
      scopeId: entry.scopeId, auxRequestId: entry.auxRequestId, fenceKind: entry.fenceKind,
      fenceValue: entry.fenceValue, state: 'PREPARED', generation: entry.binding.generation,
      profileRevisionId: entry.binding.profileRevisionId,
    };
  }

  private async writePrepare(entry: LocalRevocationEntry, previousHash: string | null): Promise<void> {
    const digest = await this.writer.write('revocation', entry.binding, this.prepareKey(entry),
      entry.prepareLsn, previousHash, this.preparePayload(entry));
    // The chain links to the envelope field, so the bytes that were actually written must carry
    // exactly the digest recorded with the entry. A drift here would silently break the chain
    // for every later reader, so it is an integrity refusal, never a warning.
    if (digest !== entry.prepareEntrySha256) { return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION'); }
  }

  private async writeDecision(entry: LocalRevocationEntry): Promise<void> {
    // The terminal object goes to the entry's OWN prepare-time binding, never to the current
    // active profile, and it links to the entry's own PREPARE digest.
    await this.writer.write('revocation', entry.binding, this.decisionKey(entry), entry.prepareLsn,
      entry.prepareEntrySha256, {
        prepareLsn: entry.prepareLsn, correlationId: entry.correlationId, state: entry.state,
        localTxid: entry.localTxid, generation: entry.binding.generation,
        profileRevisionId: entry.binding.profileRevisionId,
      });
  }

  /** One mutation: the in-process queue PLUS the store's cross-process section. */
  private mutate<R>(fn: () => Promise<R>, operation?: 'allocate'): Promise<R> {
    const work = operation === 'allocate' ? () => this.writer.withGenerationFence(fn) : fn;
    return this.lock.run(async () => {
      try {
        return await (this.store.exclusive === undefined ? work() : this.store.exclusive(work));
      } catch (error) {
        throw durableUnavailable(error);
      }
    });
  }

  prepare(input: RevocationPrepareInput): Promise<RevocationPrepareReceipt> {
    if (typeof input.correlationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(input.correlationId)) {
      return Promise.reject(new TypeError('Invalid correlationId'));
    }
    return this.mutate(async () => {
      const binding = await this.writer.binding();
      const entries = await this.loadVerified();
      // Catch-up FIRST, before any early return: a retry of an existing correlation must not
      // report success while an earlier PREPARE is still unconfirmed in S3 (§2.2(1–4)).
      await this.catchUp(entries);
      await this.store.save(entries);
      const existing = entries.find((entry) => entry.correlationId === input.correlationId);
      if (existing !== undefined) {
        // The receipt is only returned once its own PREPARE object is confirmed.
        if (!existing.prepareSynced) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
        return { correlationId: existing.correlationId, prepareLsn: existing.prepareLsn };
      }
      const prepareLsn = entries.reduce((max, entry) => Math.max(max, entry.prepareLsn), 0) + 1;
      const previous = entries.find((entry) => entry.prepareLsn === prepareLsn - 1)?.prepareEntrySha256;
      if (prepareLsn > 1 && previous === undefined) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
      const draft: LocalRevocationEntry = {
        prepareLsn, correlationId: input.correlationId, scopeKind: input.scopeKind,
        scopeId: input.scopeId, auxRequestId: input.auxRequestId ?? null, fenceKind: input.fenceKind,
        fenceValue: input.fenceValue, state: 'PREPARED', localTxid: null, binding,
        prepareEntrySha256: '', prepareSynced: false, decisionSynced: false,
      };
      // The digest is the DOMAIN digest of the PREPARE envelope, so `commit()` links to the
      // same value a reader recomputes from the stored object's envelope field.
      const entry: LocalRevocationEntry = { ...draft,
        prepareEntrySha256: this.prepareDigest(draft, previous ?? null) };
      // §5(2) generation fencing. `binding()` was captured BEFORE the catch-up above, which may
      // have taken long enough for a `Switch` to complete, so the active generation is re-read
      // immediately before the NEW allocation. The durable local allocation is the point of no
      // return: once it exists the PREPARE MUST be published (§2.2(1) requires the catch-up to
      // write an unconfirmed object into its prepare-time generation even after a switch), so
      // the fence has to refuse BEFORE it, and it leaves no LSN gap behind.
      await this.writer.assertCurrent(binding);
      // Persist locally FIRST (the durable source of truth), then confirm the cloud write.
      await this.store.save([...entries, entry]);
      await this.writePrepare(entry, previous ?? null);
      entry.prepareSynced = true;
      await this.store.save([...entries, entry]);
      return { correlationId: input.correlationId, prepareLsn };
    }, 'allocate');
  }

  commit(correlationId: string, localTxid: string): Promise<void> {
    return this.recordDecision(correlationId, { state: 'COMMITTED', localTxid });
  }

  abort(correlationId: string): Promise<void> {
    return this.recordDecision(correlationId, { state: 'ABORTED', localTxid: null });
  }

  private recordDecision(correlationId: string, decision:
    | { readonly state: 'COMMITTED'; readonly localTxid: string }
    | { readonly state: 'ABORTED'; readonly localTxid: null }): Promise<void> {
    return this.mutate(async () => {
      const entries = await this.loadVerified();
      const index = entries.findIndex((entry) => entry.correlationId === correlationId);
      const entry = entries[index];
      if (entry?.state === 'PREPARED') {
        // The local transaction already finished. Persist its decision before any cloud I/O
        // so an earlier failed publication cannot prevent a later catch-up from recovering it.
        entries[index] = { ...entry, ...decision, decisionSynced: false };
        await this.store.save(entries);
      }
      // The cloud still gets PREPARE before its terminal decision, in ascending LSN order.
      await this.catchUp(entries);
      await this.store.save(entries);
      if (decision.state === 'COMMITTED' && entries[index]?.state !== 'COMMITTED') {
        return witnessFailure('DEPENDENCY_UNAVAILABLE');
      }
    });
  }

  async readAll(upToLsn: number): Promise<readonly RevocationJournalEntry[]> {
    let entries: readonly LocalRevocationEntry[];
    try {
      entries = await this.loadVerified();
    } catch (error) {
      throw durableUnavailable(error);
    }
    return entries.filter((entry) => entry.prepareLsn <= upToLsn)
      .map((entry) => ({
        prepareLsn: entry.prepareLsn, correlationId: entry.correlationId, scopeKind: entry.scopeKind,
        scopeId: entry.scopeId, auxRequestId: entry.auxRequestId, fenceKind: entry.fenceKind,
        fenceValue: entry.fenceValue, state: entry.state, localTxid: entry.localTxid,
      }));
  }

  confirmedHighWatermark(): Promise<RevocationWatermark> {
    return this.mutate(async () => {
      const entries = await this.loadVerified();
      // Advancing the watermark also requires a completed catch-up: a confirmed watermark over
      // an unconfirmed cloud chain would be a lie.
      await this.catchUp(entries);
      await this.store.save(entries);
      const highWatermark = entries.reduce((max, entry) => Math.max(max, entry.prepareLsn), 0);
      const attestedAfterRestore = entries.every((entry) => entry.state === 'PREPARED' || entry.decisionSynced);
      return { highWatermark, attestedAfterRestore };
    });
  }
}

// ---------------------------------------------------------------------------
// The READ side of the revocation chain: the SAME domain digest the writer computed
// ---------------------------------------------------------------------------

/** One contour object exactly as the merged cloud reader delivers it (`WitnessObjectRecord`). */
export interface RevocationContourRecord {
  readonly generation: number;
  readonly contour: string;
  readonly key: string;
  readonly value: unknown;
}

/** The complete legacy scope vocabulary (§2.2): an unknown variant is a refusal, never a skip. */
const REVOCATION_SCOPE_KINDS: readonly RevocationScopeKind[] = Object.freeze([
  'MEMBERSHIP', 'BINDING', 'SETTINGS', 'CONSENT', 'NUMBER', 'INVITATION', 'CLIENT_FILE',
]);
/** The complete legacy fence vocabulary (§2.2). */
const REVOCATION_FENCE_KINDS: readonly RevocationFenceKind[] = Object.freeze([
  'REVOKED', 'SETTINGS_HIDDEN', 'CONSENT_WITHDRAWN', 'NUMBER_REPLACED', 'NUMBER_REISSUED',
  'INVITATION_CLOSED', 'FILE_DETACHED',
]);

/** One verified `PREPARE` record of the cloud chain. */
interface VerifiedPrepare {
  readonly entry: RevocationJournalEntry;
  /** The DOMAIN digest (`envelope.sha256`) of the object: what a terminal record must link to. */
  readonly digest: string;
  readonly previousHash: string | null;
  readonly generation: number;
  readonly profileRevisionId: string;
}

/** One verified terminal record of the cloud chain, before it is joined to its `PREPARE`. */
interface VerifiedTerminal {
  readonly state: 'COMMITTED' | 'ABORTED';
  readonly localTxid: string | null;
  readonly prepareLsn: number;
  readonly correlationId: string;
  readonly previousHash: string | null;
  readonly generation: number;
  readonly profileRevisionId: string;
  readonly key: string;
}

/** A verified envelope of one revocation object, with the digest the writer declared. */
interface VerifiedRevocationEnvelope {
  readonly payload: Record<string, unknown>;
  readonly digest: string;
  readonly sequence: number;
  readonly previousHash: string | null;
  readonly generation: number;
}

/**
 * Verifies one stored revocation object and returns its payload and DOMAIN digest.
 *
 * This is the reader half of STORE-03. The writer links `previousHash` to the envelope's own
 * `sha256` field — the digest of the canonical envelope HEADERS plus the canonical payload —
 * so the reader must recompute exactly that value. Comparing against a digest of the whole
 * stored object (envelope + declared digest) instead would never match a correct chain from the
 * second `PREPARE` on, and comparing against a digest of the payload alone would not bind the
 * `prepareLsn`, the generation or the profile.
 */
function verifiedRevocationEnvelope(record: RevocationContourRecord): VerifiedRevocationEnvelope {
  const value = record.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const envelope = value as Record<string, unknown>;
  if (envelope['v'] !== WITNESS_SCHEMA_VERSION || envelope['contour'] !== 'revocation') {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const profileCode = envelope['profileCode'];
  if (profileCode !== 'YANDEX_CLOUD' && profileCode !== 'YANDEX_OBJECT_STORAGE') {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  if (envelope['generation'] !== record.generation) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const sequence = envelope['sequence'];
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const previousHash = envelope['previousHash'];
  if (previousHash !== null && typeof previousHash !== 'string') {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const declared = envelope['sha256'];
  if (typeof declared !== 'string' || declared.length === 0) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const payload = envelope['payload'];
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const expected = envelopeSha256({ v: WITNESS_SCHEMA_VERSION, contour: 'revocation', profileCode,
    generation: record.generation, sequence, previousHash }, payload);
  if (expected !== declared) {
    // A rewritten header OR a rewritten payload lands here: the digest covers both.
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  return Object.freeze({ payload: payload as Record<string, unknown>, digest: declared, sequence,
    previousHash, generation: record.generation });
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function payloadNullableString(payload: Record<string, unknown>, key: string): string | null | undefined {
  const value = payload[key];
  if (value === null || value === undefined) { return null; }
  return typeof value === 'string' ? value : undefined;
}

function payloadInteger(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * Verifies the WHOLE cloud revocation contour and returns the replayed entries (§2.2(2), §5(3)).
 *
 * The rules are the ones the writer guarantees, checked independently from the objects:
 *
 *  - every record is a valid signed envelope whose recomputed DOMAIN digest equals its declared
 *    `sha256` (a header rewrite, another generation or another profile breaks it);
 *  - `PREPARE` records form ONE gapless chain `prepareLsn = 1..N` where
 *    `PREPARE(lsn).previousHash === PREPARE(lsn - 1).entrySha256`, and `LSN 1` links to `null`;
 *  - every terminal `COMMIT`/`ABORT` links to the digest of ITS OWN `PREPARE` and carries the
 *    SAME `prepareLsn`, `generation` and `profileRevisionId`; an orphan terminal, a conflicting
 *    duplicate (`prepareLsn`, `correlationId` or terminal) and a mismatched link are refusals.
 *
 * Any violation is the closed `CLOUD_WITNESS_INTEGRITY_VIOLATION`: the history is never
 * "repaired" by skipping a record, because skipping would silently hide a revocation.
 */
export function verifyRevocationContour(
  records: readonly RevocationContourRecord[]): readonly RevocationJournalEntry[] {
  const prepares = new Map<number, VerifiedPrepare>();
  const byCorrelation = new Map<string, number>();
  const terminals = new Map<string, VerifiedTerminal>();
  for (const record of records) {
    const verified = verifiedRevocationEnvelope(record);
    const fields = verified.payload;
    const prepareLsn = payloadInteger(fields, 'prepareLsn');
    const correlationId = payloadString(fields, 'correlationId');
    if (prepareLsn === undefined || correlationId === null || correlationId.length === 0
      || prepareLsn !== verified.sequence) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    const generation = payloadInteger(fields, 'generation');
    const profileRevisionId = payloadString(fields, 'profileRevisionId');
    if (generation === undefined || generation !== verified.generation
      || profileRevisionId === null || profileRevisionId.length === 0) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    const state = fields['state'];
    if (state === 'PREPARED') {
      // The key names the LSN and NOTHING else: two writers can never occupy one slot, and a
      // key that disagrees with the payload is a rewrite.
      if (!record.key.endsWith(`/${padded(prepareLsn, 12)}-PREPARE.json`)) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      if (prepares.has(prepareLsn) || byCorrelation.has(correlationId)) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      const scopeKind = REVOCATION_SCOPE_KINDS.find((kind) => kind === payloadString(fields, 'scopeKind'));
      const fenceKind = REVOCATION_FENCE_KINDS.find((kind) => kind === payloadString(fields, 'fenceKind'));
      const scopeId = payloadString(fields, 'scopeId');
      const fenceValue = payloadString(fields, 'fenceValue');
      const auxRequestId = payloadNullableString(fields, 'auxRequestId');
      if (scopeKind === undefined || fenceKind === undefined || scopeId === null
        || fenceValue === null || auxRequestId === undefined) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      prepares.set(prepareLsn, Object.freeze({
        entry: Object.freeze({ prepareLsn, correlationId, scopeKind, scopeId, auxRequestId,
          fenceKind, fenceValue, state: 'PREPARED' as const, localTxid: null }),
        digest: verified.digest, previousHash: verified.previousHash, generation,
        profileRevisionId }));
      byCorrelation.set(correlationId, prepareLsn);
      continue;
    }
    if (state !== 'COMMITTED' && state !== 'ABORTED') {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    const localTxid = payloadNullableString(fields, 'localTxid');
    if (localTxid === undefined || terminals.has(correlationId)) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    const suffix = state === 'COMMITTED' ? 'COMMIT' : 'ABORT';
    if (!record.key.endsWith(`/${padded(prepareLsn, 12)}-${correlationId}-${suffix}.json`)) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    terminals.set(correlationId, Object.freeze({ state, localTxid, prepareLsn, correlationId,
      previousHash: verified.previousHash, generation, profileRevisionId, key: record.key }));
  }
  // The PREPARE chain must be gapless `1..N`, each link the DOMAIN digest of its predecessor.
  const ordered = [...prepares.values()].sort((left, right) => left.entry.prepareLsn - right.entry.prepareLsn);
  for (let index = 0; index < ordered.length; index += 1) {
    const current = ordered[index];
    if (current === undefined || current.entry.prepareLsn !== index + 1) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
    const expected = index === 0 ? null : ordered[index - 1]?.digest ?? null;
    if (current.previousHash !== expected) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
  }
  // Every terminal must be the EXACT terminal of its own PREPARE: same slot, same generation,
  // same profile revision, and `previousHash` equal to that PREPARE's domain digest.
  for (const terminal of terminals.values()) {
    const prepareLsn = byCorrelation.get(terminal.correlationId);
    const prepare = prepareLsn === undefined ? undefined : prepares.get(prepareLsn);
    if (prepare === undefined || prepareLsn !== terminal.prepareLsn
      || prepare.generation !== terminal.generation
      || prepare.profileRevisionId !== terminal.profileRevisionId
      || prepare.digest !== terminal.previousHash) {
      return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
    }
  }
  return Object.freeze(ordered.map(({ entry }) => {
    const terminal = terminals.get(entry.correlationId);
    return terminal === undefined
      ? entry
      : Object.freeze({ ...entry, state: terminal.state, localTxid: terminal.localTxid });
  }));
}

// ---------------------------------------------------------------------------
// 2. P03-04 D · FileLedger + DurableFloorStore
// ---------------------------------------------------------------------------

/**
 * The durable local record of one pending cloud publication of the file ledger contour.
 *
 * `WitnessFileLedger` cannot roll back the PostgreSQL append, so a failed cloud write leaves a
 * real local progress with no witness. That state must SURVIVE the process: the entry is
 * persisted with its FULL target binding and its exact canonical payload, and the next
 * allocation republishes it to ITS OWN generation before advancing `seq` again.
 */
export interface PendingLedgerPublication {
  readonly kind: 'file-ledger' | 'file-floor';
  /** The exact leaf key the object was meant for. */
  readonly key: string;
  readonly sequence: number;
  readonly previousHash: string | null;
  /** The complete binding of the generation the local progress belongs to. */
  readonly binding: WitnessGenerationBinding;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** The serialized scope of a write-ahead intent (`bigint` has no canonical JSON form). */
export interface PendingLedgerScope {
  readonly namespace: string;
  readonly incarnation: string;
  /** `writerEpoch.toString()` */
  readonly writerEpoch: string;
}

/**
 * A WRITE-AHEAD INTENT of one local append (§2.3 rule 1).
 *
 * It is persisted BEFORE `file_ledger.append(...)`, because that PostgreSQL mutation is not
 * reversible: a crash between the local commit and the pending record would otherwise leave a
 * real local fact with no recoverable publication, and the ordinary catch-up (which reads only
 * the pending list) would never republish it. The intent records the local position and the
 * generation binding; recovery reads the LOCAL ledger back and re-derives the exact canonical
 * event, so no payload ever has to be guessed.
 */
export interface PendingLedgerAppendIntent {
  readonly kind: 'file-ledger-append';
  readonly binding: WitnessGenerationBinding;
  readonly scope: PendingLedgerScope;
  readonly eventId: string;
  readonly intentId: string;
  /** The local ledger head `seq` observed immediately before the append. */
  readonly baseSeq: string;
}

/** A write-ahead intent of one writer-epoch fence (§2.3 rule 3). */
export interface PendingLedgerFenceIntent {
  readonly kind: 'file-ledger-fence';
  readonly binding: WitnessGenerationBinding;
  readonly scope: PendingLedgerScope;
  readonly nextEpoch: string;
  readonly nextWriterRole: string;
}

/** A write-ahead intent of one floor pin (§2.3 rule 4). */
export interface PendingLedgerFloorIntent {
  readonly kind: 'file-floor-pin';
  readonly binding: WitnessGenerationBinding;
  readonly expected: PendingLedgerScope & {
    readonly seq: string; readonly hash: string; readonly keySha256: string;
  };
}

/** One durable pending-ledger record: an exact publication or a write-ahead intent. */
export type PendingLedgerRecord =
  PendingLedgerPublication | PendingLedgerAppendIntent | PendingLedgerFenceIntent | PendingLedgerFloorIntent;

/**
 * The persistent local source of pending ledger publications AND write-ahead intents.
 *
 * `exclusive` is the cross-process counterpart of the adapter `SerialLock`: the whole
 * read-modify-persist section of an intent or publication must be serialized, not just the
 * in-process allocation.
 */
export interface PendingLedgerStore {
  load(): Promise<readonly PendingLedgerRecord[]>;
  save(entries: readonly PendingLedgerRecord[]): Promise<void>;
  exclusive?<R>(fn: () => Promise<R>): Promise<R>;
}

export class MemoryPendingLedgerStore implements PendingLedgerStore {
  private entries: readonly PendingLedgerRecord[] = [];
  load(): Promise<readonly PendingLedgerRecord[]> { return Promise.resolve(this.entries); }
  save(entries: readonly PendingLedgerRecord[]): Promise<void> {
    this.entries = [...entries];
    return Promise.resolve();
  }
}

/** A fresh hex challenge for a signed local-head read. */
function localChallenge(): string { return randomBytes(32).toString('hex'); }

/** The stable identity of one pending record, used for in-place replacement. */
function pendingRecordId(record: PendingLedgerRecord): string {
  switch (record.kind) {
    case 'file-ledger':
    case 'file-floor': return `${record.kind}:${record.key}`;
    case 'file-ledger-append':
      return `${record.kind}:${record.scope.namespace}:${record.scope.incarnation}:${record.eventId}`;
    case 'file-ledger-fence':
      return `${record.kind}:${record.scope.namespace}:${record.scope.incarnation}:${record.nextEpoch}`;
    case 'file-floor-pin':
      return `${record.kind}:${record.expected.namespace}:${record.expected.seq}:${record.expected.hash}`;
  }
}

/** The serialized form of one ledger scope. */
function scopeSnapshot(scope: LedgerScope): PendingLedgerScope {
  return Object.freeze({ namespace: scope.namespace, incarnation: scope.incarnation,
    writerEpoch: scope.writerEpoch.toString() });
}

/** The serialized form of one floor value. */
function floorSnapshot(floor: LedgerFloor): PendingLedgerFloorIntent['expected'] {
  return Object.freeze({ ...scopeSnapshot(floor), seq: floor.seq.toString(), hash: floor.hash,
    keySha256: floor.keySha256 });
}

/** Whether the local floor is still exactly the value an intent observed. */
function isSameFloor(floor: LedgerFloor, expected: PendingLedgerFloorIntent['expected']): boolean {
  return floor.namespace === expected.namespace && floor.incarnation === expected.incarnation
    && floor.writerEpoch === BigInt(expected.writerEpoch) && floor.seq === BigInt(expected.seq)
    && floor.hash === expected.hash && floor.keySha256 === expected.keySha256;
}

/** The canonical event payload of one append; recovery re-derives the SAME bytes from it. */
function ledgerPayload(graph: LedgerGraph, seq: bigint, hash: string, previousHash: string | null,
  binding: WitnessGenerationBinding): Readonly<Record<string, unknown>> {
  // The FULL `LedgerItem.target` is part of the canonical event: without it a verified restore
  // cannot reconstruct which object each attempt wrote.
  return Object.freeze({
    namespace: graph.namespace, incarnation: graph.incarnation,
    writerEpoch: graph.writerEpoch.toString(), seq: seq.toString(), hash, previousHash,
    eventId: graph.eventId, intentId: graph.intentId, accessEpoch: graph.accessEpoch.toString(),
    items: graph.items.map((item) => ({ kind: item.kind, attemptId: item.attemptId,
      objectKey: item.objectKey, target: item.target, writeProof: item.writeProof })),
    generation: binding.generation,
  });
}

/** The canonical payload of one writer-epoch fence. */
function fencePayload(head: LedgerHead, nextWriterRole: string,
  binding: WitnessGenerationBinding): Readonly<Record<string, unknown>> {
  return Object.freeze({ namespace: head.namespace, incarnation: head.incarnation,
    writerEpoch: head.writerEpoch.toString(), seq: head.seq.toString(), hash: head.hash,
    nextWriterRole, generation: binding.generation });
}

/** The generation-relative object key of one ledger event. */
function ledgerEventKey(scope: LedgerScope, seq: bigint, kind: 'EVENT' | 'EPOCH_FENCE'): string {
  return `${scope.namespace}/${scope.incarnation}`
    + `/ep-${padded(scope.writerEpoch, 12)}-seq-${padded(seq, 12)}-${kind}.json`;
}

/**
 * The 1-based POSITION of one `file-ledger` / `file-floor` object in its contour.
 *
 * `LedgerHead.seq` and `LedgerFloor.seq` legitimately start at `0`: a fresh namespace has an
 * empty head, an `EPOCH_FENCE` keeps the head position, and the genesis floor is pinned at
 * `seq = 0`. §3.3, however, requires every contour object's `sequence` to be a positive counter —
 * `contourPayload` refuses `sequence < 1` — so the FIRST position is published as `1` and every
 * later position keeps its `seq`. Publishing `0` here would make the object unreadable to every
 * restore (`LEDGER_DENIED`) and wedge the contour at its very first fact.
 */
function contourPosition(seq: bigint): number {
  const value = exactInteger(seq, 'contour position');
  return value === 0 ? 1 : value;
}

/**
 * The envelope position expected for one ledger/floor `seq` — the inverse of `contourPosition`.
 *
 * A `seq` of `0` is the first position (`1`); every other position is its own `seq`.
 */
function expectedContourPosition(seq: bigint): bigint {
  return seq === 0n ? 1n : seq;
}

/** The exact publication of one floor snapshot. */
function floorPublication(binding: WitnessGenerationBinding, floor: LedgerFloor): PendingLedgerPublication {
  return Object.freeze({ kind: 'file-floor',
    key: `${floor.namespace}/ep-${padded(floor.writerEpoch, 12)}-seq-${padded(floor.seq, 12)}.json`,
    sequence: contourPosition(floor.seq), previousHash: null, binding,
    payload: Object.freeze({ namespace: floor.namespace, incarnation: floor.incarnation,
      writerEpoch: floor.writerEpoch.toString(), seq: floor.seq.toString(), hash: floor.hash,
      keySha256: floor.keySha256, generation: binding.generation }) });
}

/** Persists one new pending record at the end of the durable list. */
async function appendPending(store: PendingLedgerStore, record: PendingLedgerRecord): Promise<void> {
  await store.save([...await store.load(), record]);
}

/** Replaces one pending record IN PLACE (one whole-file write), keeping the queue order. */
async function replacePending(store: PendingLedgerStore, target: PendingLedgerRecord,
  replacement: PendingLedgerRecord): Promise<void> {
  const id = pendingRecordId(target);
  const entries = await store.load();
  const index = entries.findIndex((entry) => pendingRecordId(entry) === id);
  if (index < 0) { throw new FileLedgerError('LEDGER_UNAVAILABLE'); }
  await store.save([...entries.slice(0, index), replacement, ...entries.slice(index + 1)]);
}

/** Removes one confirmed pending record. */
async function removePending(store: PendingLedgerStore, target: PendingLedgerRecord): Promise<void> {
  const id = pendingRecordId(target);
  const entries = await store.load();
  await store.save(entries.filter((entry) => pendingRecordId(entry) !== id));
}

/** Runs one mutation under the in-process lock AND the store's cross-process section. */
function mutatePending<R>(lock: SerialLock, store: PendingLedgerStore,
  fn: () => Promise<R>): Promise<R> {
  // STORE-06 follow-up: the store's OWN refusals (the cross-process lock could not be acquired,
  // or the journal is corrupt) are thrown by `exclusive()` BEFORE the callback runs, so the
  // per-adapter `ledgerUnavailable` translators never see them. A bare `Error` then escaped as a
  // generic 500 instead of the contract's closed `LEDGER_UNAVAILABLE` (§2.1:54-55). This funnel
  // is the one place every mutation passes through, so the translation happens exactly once,
  // here, and the store keeps no knowledge of the domain vocabulary.
  return lock.run(async () => {
    try {
      return await (store.exclusive === undefined ? fn() : store.exclusive(fn));
    } catch (error) {
      if (error instanceof DurableStoreError) { throw new FileLedgerError('LEDGER_UNAVAILABLE'); }
      throw error;
    }
  });
}

/** Writes one exact publication; a cloud failure leaves it durable and refuses closed. */
async function writePublication(writer: WitnessContourWriter,
  entry: PendingLedgerPublication): Promise<void> {
  try {
    await writer.write(entry.kind === 'file-ledger' ? 'file-ledger' : 'file-floor',
      entry.binding, entry.key, entry.sequence, entry.previousHash, entry.payload);
  } catch (error) {
    // A local progress without a cloud confirmation is not a completed append.
    //
    // N-2: only a CLOSED witness refusal is a dependency state. A `TypeError` raised inside the
    // codec (`canonicalJson`/`padded`/`exactInteger`) is a bug in the publication itself, and
    // calling it `LEDGER_UNAVAILABLE` would hide it behind a fail-closed 503 forever.
    throw writerRefusal(error);
  }
}

/** `true` when the record is an exact publication (not a write-ahead intent). */
function isPublication(record: PendingLedgerRecord): record is PendingLedgerPublication {
  return record.kind === 'file-ledger' || record.kind === 'file-floor';
}

/**
 * P2-N4 · a programming error is NEVER disguised as a dependency refusal.
 *
 * `ledgerUnavailable` used to map every non-`FileLedgerError` onto `LEDGER_UNAVAILABLE`, so a
 * `TypeError` (a bug in this very file) became indistinguishable from an S3 outage and
 * disappeared into a fail-closed 503 nobody would investigate. These classes are rethrown
 * untouched: they are bugs, not dependency states, and the process should surface them.
 */
function isProgrammingError(error: unknown): boolean {
  return error instanceof TypeError || error instanceof RangeError
    || error instanceof SyntaxError || error instanceof ReferenceError;
}

/** Maps any non-ledger failure onto the closed `LEDGER_UNAVAILABLE` vocabulary. */
function ledgerUnavailable(error: unknown): FileLedgerError {
  if (error instanceof FileLedgerError) { return error; }
  if (isProgrammingError(error)) { throw error; }
  return new FileLedgerError('LEDGER_UNAVAILABLE');
}

/**
 * P2-N2/N4 · maps a DURABLE-STORE refusal onto this contour's closed vocabulary.
 *
 * `WitnessRevocationJournal` and `WitnessClientFileLedger` do not go through
 * `mutatePending`, so a corrupt journal or an unacquirable cross-process lock used to escape
 * them as a raw `DurableStoreError` — a type no route translates, i.e. a `500` instead of the
 * contract's `DEPENDENCY_UNAVAILABLE` (§2.1:54-55). Every store call of those two contours
 * therefore passes through this funnel.
 *
 * A store `UNAVAILABLE` (a filesystem failure) is a dependency outage. A `CORRUPT` journal is
 * an INTEGRITY failure: the stored history can no longer be trusted, and reporting it as a
 * transient outage would invite a retry that replays a shortened chain. A `LOCKED` store is an
 * outage too — the lock belongs to a live writer, so the operation is retryable.
 *
 * Everything that is not a `DurableStoreError` is passed through UNCHANGED, so a programming
 * error is never disguised as a dependency refusal.
 */
function durableUnavailable(error: unknown): unknown {
  if (!(error instanceof DurableStoreError)) { return error; }
  return error.code === 'CORRUPT'
    ? witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION')
    : witnessFailure('DEPENDENCY_UNAVAILABLE');
}

/**
 * P2-N4 · translates a WRITER refusal, never a bug.
 *
 * `assertCurrent`/`bindingOrUnavailable` used a bare `catch { … }`, so a `TypeError` thrown by
 * the writer became `LEDGER_UNAVAILABLE` and the actual defect was invisible. Only the closed
 * witness refusal is a dependency state; anything else keeps propagating. A `FileLedgerError`
 * that already came out of the writer keeps its own code.
 *
 * D-2: "keep propagating" must NOT mean "let a plain transport error through". A source that
 * cannot reach PostgreSQL throws an ordinary `Error`, and the pre-N-2 code answered
 * `LEDGER_UNAVAILABLE` for it — a contract requirement (§2.1:55: in `FileLedger` and
 * `DurableFloorStore` every non-authority failure is `LEDGER_UNAVAILABLE`). Only a PROGRAMMING
 * error is rethrown; everything else is the contour's closed dependency code.
 */
function writerRefusal(error: unknown): FileLedgerError {
  if (error instanceof FileLedgerError) { return error; }
  if (isProgrammingError(error)) { throw error; }
  // §2.1(56–58): a `412 PreconditionFailed` whose stored bytes/digest DISAGREE with the canonical
  // serialization is an integrity conflict of one immutable slot — two writers claim the same
  // position with different content — not a transient outage. In this contour's vocabulary that
  // is `LEDGER_CONFLICT` (a retry can never succeed), while a genuine transport refusal stays the
  // closed `LEDGER_UNAVAILABLE` the caller retries.
  if (isCloudWitnessOperationError(error) && error.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION') {
    return new FileLedgerError('LEDGER_CONFLICT');
  }
  return new FileLedgerError('LEDGER_UNAVAILABLE');
}

/**
 * N-2 · the same rule INSIDE the witness contour.
 *
 * `WitnessContourWriter.binding()`/`assertCurrent()` speak the witness vocabulary
 * (`CloudWitnessOperationError`), so they must re-raise a refusal as
 * `DEPENDENCY_UNAVAILABLE`. D-2: an ordinary `Error` from the binding source (an unreachable
 * database inside `restoreChain`, a transport failure) is a dependency outage and MUST stay
 * closed as `DEPENDENCY_UNAVAILABLE`; only a programming error is rethrown.
 */
function witnessRefusal(error: unknown): never {
  if (isProgrammingError(error)) { throw error; }
  return witnessFailure('DEPENDENCY_UNAVAILABLE');
}

// ---------------------------------------------------------------------------
// The merged cloud history the witness-aware READ side must consult (§2.3(5), §5(3))
// ---------------------------------------------------------------------------

/**
 * The merged cloud history a witness-aware READ port must consult.
 *
 * The `file-ledger` and `file-floor` contours are WRITTEN by the adapters below, so a verifier
 * that reads only the local database verifies the very snapshot it is restoring: a database
 * rolled back to an `S0..S3` snapshot still answers with its own (shorter, older) chain, and a
 * floor pinned in the cloud after the snapshot is simply invisible. §2.3(5) and §5(3) require the
 * read side to consult the merged `1..MAX(G_db, G_manifest)` history instead.
 *
 * `CloudWitnessRestoreSource` satisfies this shape structurally (`contour()`), so the composition
 * hands its restore source to the read adapters without an adapter class.
 */
export interface MergedCloudHistory {
  contour(contour: WitnessContour): Promise<readonly WitnessObjectRecord[]>;
}

/** One verified ledger object of the merged chain (an `EVENT` or an `EPOCH_FENCE`). */
interface CloudLedgerObject {
  readonly kind: 'EVENT' | 'EPOCH_FENCE';
  readonly seq: bigint;
  readonly hash: string;
  readonly writerEpoch: bigint;
  readonly previousHash: string | null;
}

/** The verified merged ledger chain of ONE scope. */
interface CloudLedgerChain {
  /** `EVENT` objects only, ascending by `seq`. */
  readonly events: readonly CloudLedgerObject[];
  readonly eventBySeq: ReadonlyMap<string, CloudLedgerObject>;
  /** Every object position (`EVENT` and `EPOCH_FENCE`) with its hash and highest epoch. */
  readonly objectBySeq: ReadonlyMap<string, { readonly hash: string; readonly maxEpoch: bigint }>;
  readonly firstEventSeq: bigint | undefined;
  readonly headSeq: bigint;
  readonly headHash: string;
  readonly headEpoch: bigint;
}

/** A `sha256` / chain digest exactly as the ledger codec writes it. */
const LEDGER_HEX = /^[0-9a-f]{64}$/;

function ledgerDenied(): never { throw new FileLedgerError('LEDGER_DENIED'); }

/**
 * Reads one contour of the merged chain.
 *
 * The mapping is closed on purpose: an integrity refusal from the cloud reader stays an authority
 * refusal (`LEDGER_DENIED`), while everything else — a transport failure, an unreachable bucket,
 * an unverifiable manifest — is a dependency failure (`LEDGER_UNAVAILABLE`). Collapsing the two
 * would report an S3 outage to the operator as a tampered ledger.
 */
async function readMergedContour(history: MergedCloudHistory,
  contour: WitnessContour): Promise<readonly WitnessObjectRecord[]> {
  try { return await history.contour(contour); }
  catch (error) {
    if (isCloudWitnessOperationError(error) && error.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION') {
      throw new FileLedgerError('LEDGER_DENIED');
    }
    throw new FileLedgerError('LEDGER_UNAVAILABLE');
  }
}

/**
 * Verifies one `file-ledger` / `file-floor` object of the merged chain and returns its payload.
 *
 * The envelope digest, the contour name, the generation header and the declared sequence are all
 * re-derived here (`contourPayload` recomputes `sha256` over headers + payload), so a rewritten
 * object can never inject a ledger fact.
 */
function verifiedFileContourPayload(record: WitnessObjectRecord, contour: WitnessContour): {
  readonly sequence: number;
  readonly previousHash: string | null;
  readonly payload: Record<string, unknown>;
} {
  // The object must belong to the contour it is being read AS: a `file-floor` envelope listed
  // under `file-ledger/` (or the reverse) is a rewrite of the object's identity, never a fact.
  if (record.contour !== contour) { return ledgerDenied(); }
  const value = record.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return ledgerDenied(); }
  const profileCode = (value as Record<string, unknown>)['profileCode'];
  if (typeof profileCode !== 'string' || profileCode.length === 0) { return ledgerDenied(); }
  const verified = contourPayload(record, profileCode);
  if (verified === undefined) { return ledgerDenied(); }
  const payload = verified.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) { return ledgerDenied(); }
  return { sequence: verified.sequence, previousHash: verified.previousHash,
    payload: payload as Record<string, unknown> };
}

/** A decimal `bigint` counter of one contour payload (`seq`, `writerEpoch`). */
function payloadDecimal(payload: Record<string, unknown>, key: string): bigint | undefined {
  const value = payload[key];
  if (typeof value !== 'string' || value.length > 19 || !/^(0|[1-9][0-9]*)$/.test(value)) { return undefined; }
  return BigInt(value);
}

/** A `sha256` digest field of one contour payload. */
function payloadDigest(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && LEDGER_HEX.test(value) ? value : undefined;
}

function isDefiniteLocalLedgerRejection(error: unknown): boolean {
  return error instanceof FileLedgerError && (
    error.code === 'LEDGER_DENIED'
    || error.code === 'LEDGER_CONFLICT'
    || error.code === 'INVALID_LEDGER_INPUT'
  );
}

function pendingRecordMatchesScope(record: PendingLedgerRecord, scope: LedgerScope): boolean {
  if (record.kind === 'file-ledger-append' || record.kind === 'file-ledger-fence') {
    return record.scope.namespace === scope.namespace && record.scope.incarnation === scope.incarnation;
  }
  if (record.kind === 'file-ledger') {
    return record.payload['namespace'] === scope.namespace && record.payload['incarnation'] === scope.incarnation;
  }
  return false;
}

/**
 * Verifies the `file-ledger` contour of the merged chain for ONE scope.
 *
 * `undefined` means the witness holds no ledger object for this scope at all — a ledger whose
 * history predates the witness. That is not a contradiction (there is simply nothing to compare),
 * but every object that IS present must prove itself: envelope digest, contour/generation
 * headers, key shape, and the `seq`/`previousHash` chain across ALL generations.
 */
function mergedLedgerChain(records: readonly WitnessObjectRecord[],
  scope: LedgerScope): CloudLedgerChain | undefined {
  const objects: CloudLedgerObject[] = [];
  for (const record of records) {
    if (record.contour !== 'file-ledger') { continue; }
    const verified = verifiedFileContourPayload(record, 'file-ledger');
    const payload = verified.payload;
    if (payloadString(payload, 'namespace') !== scope.namespace
      || payloadString(payload, 'incarnation') !== scope.incarnation) { continue; }
    const seq = payloadDecimal(payload, 'seq');
    const writerEpoch = payloadDecimal(payload, 'writerEpoch');
    const hash = payloadDigest(payload, 'hash');
    // The envelope carries the 1-based POSITION, so `0` — a fresh head or a genesis floor —
    // genesis floor — never reaches the contour as an invalid `sequence`.
    if (seq === undefined || writerEpoch === undefined || hash === undefined
      || BigInt(verified.sequence) !== expectedContourPosition(seq)) { return ledgerDenied(); }
    const kind = record.key.endsWith('-EVENT.json') ? 'EVENT'
      : record.key.endsWith('-EPOCH_FENCE.json') ? 'EPOCH_FENCE' : undefined;
    if (kind === undefined) { return ledgerDenied(); }
    // The key names the position, so a key/payload disagreement is a rewrite, never a rename.
    if (!record.key.endsWith(`/ep-${padded(writerEpoch, 12)}-seq-${padded(seq, 12)}-${kind}.json`)) {
      return ledgerDenied();
    }
    if (kind === 'EVENT') {
      const previousHash = payloadDigest(payload, 'previousHash');
      if (previousHash === undefined || verified.previousHash !== previousHash) { return ledgerDenied(); }
      objects.push({ kind, seq, hash, writerEpoch, previousHash });
      continue;
    }
    // A fence keeps the head `seq`/`hash` and only advances the epoch.
    if (verified.previousHash !== null) { return ledgerDenied(); }
    objects.push({ kind, seq, hash, writerEpoch, previousHash: null });
  }
  if (objects.length === 0) { return undefined; }
  const rawEvents = objects.filter((object) => object.kind === 'EVENT')
    .sort((left, right) => (left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0));
  const eventBySeq = new Map<string, CloudLedgerObject>();
  const events: CloudLedgerObject[] = [];
  for (const event of rawEvents) {
    const existing = eventBySeq.get(event.seq.toString());
    if (existing !== undefined) {
      // Identical replay across generations is deduplicated; any disagreement is a fork.
      if (existing.hash !== event.hash || existing.writerEpoch !== event.writerEpoch
        || existing.previousHash !== event.previousHash) {
        return ledgerDenied();
      }
      continue;
    }
    eventBySeq.set(event.seq.toString(), event);
    events.push(event);
  }
  // The witnessed range must itself be gapless: every event links to its predecessor.
  for (let index = 1; index < events.length; index += 1) {
    const previous = events[index - 1];
    const current = events[index];
    if (previous === undefined || current === undefined
      || current.seq !== previous.seq + 1n || current.previousHash !== previous.hash) {
      return ledgerDenied();
    }
  }
  const objectBySeq = new Map<string, { seq: bigint; hash: string; minEpoch: bigint; maxEpoch: bigint }>();
  let headSeq: bigint | undefined;
  for (const object of objects) {
    const known = objectBySeq.get(object.seq.toString());
    if (known === undefined) {
      objectBySeq.set(object.seq.toString(), {
        seq: object.seq, hash: object.hash, minEpoch: object.writerEpoch, maxEpoch: object.writerEpoch,
      });
    } else {
      // One position cannot carry two different hashes: that is a rewritten head.
      if (known.hash !== object.hash) { return ledgerDenied(); }
      objectBySeq.set(object.seq.toString(), {
        seq: object.seq,
        hash: known.hash,
        minEpoch: object.writerEpoch < known.minEpoch ? object.writerEpoch : known.minEpoch,
        maxEpoch: object.writerEpoch > known.maxEpoch ? object.writerEpoch : known.maxEpoch,
      });
    }
    if (headSeq === undefined || object.seq > headSeq) { headSeq = object.seq; }
  }
  const orderedPositions = [...objectBySeq.values()].sort((left, right) =>
    left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0);
  let highestSeenEpoch = 0n;
  for (const position of orderedPositions) {
    if (position.minEpoch < highestSeenEpoch) { return ledgerDenied(); }
    if (position.maxEpoch > highestSeenEpoch) { highestSeenEpoch = position.maxEpoch; }
  }
  const head = headSeq === undefined ? undefined : objectBySeq.get(headSeq.toString());
  if (headSeq === undefined || head === undefined) { return ledgerDenied(); }
  return { events, eventBySeq, objectBySeq, firstEventSeq: events[0]?.seq, headSeq,
    headHash: head.hash, headEpoch: head.maxEpoch };
}

/**
 * Verifies the `file-floor` contour of the merged chain and returns the HIGHEST pinned floor.
 *
 * A floor pin is a monotone value, so the merged authority is the maximum over every generation:
 * a snapshot whose own floor lags a pin recorded after the snapshot must be seen as lagging
 * (§5(3): "наивысший зафиксированный `LedgerFloor`"). Two different hashes for one `seq` are a
 * fork and refuse the read.
 */
function mergedCloudFloor(records: readonly WitnessObjectRecord[], local: LedgerFloor): LedgerFloor | undefined {
  const bySeq = new Map<bigint, LedgerFloor>([[local.seq, local]]);
  let best: LedgerFloor | undefined;
  for (const record of records) {
    if (record.contour !== 'file-floor') { continue; }
    const verified = verifiedFileContourPayload(record, 'file-floor');
    const payload = verified.payload;
    if (payloadString(payload, 'namespace') !== local.namespace
      || payloadString(payload, 'incarnation') !== local.incarnation) { continue; }
    const seq = payloadDecimal(payload, 'seq');
    const writerEpoch = payloadDecimal(payload, 'writerEpoch');
    const hash = payloadDigest(payload, 'hash');
    const keySha256 = payloadDigest(payload, 'keySha256');
    if (seq === undefined || writerEpoch === undefined || hash === undefined || keySha256 === undefined
      || BigInt(verified.sequence) !== expectedContourPosition(seq)
      || !record.key.endsWith(`/ep-${padded(writerEpoch, 12)}-seq-${padded(seq, 12)}.json`)) {
      return ledgerDenied();
    }
    const candidate: LedgerFloor = Object.freeze({ namespace: local.namespace,
      incarnation: local.incarnation, writerEpoch, seq, hash, keySha256 });
    const known = bySeq.get(seq);
    if (known !== undefined && (known.hash !== hash || known.keySha256 !== keySha256)) {
      return ledgerDenied();
    }
    bySeq.set(seq, candidate);
    if (best === undefined || seq > best.seq || (seq === best.seq && writerEpoch > best.writerEpoch)) {
      best = candidate;
    }
  }
  return best;
}

/**
 * The witness-aware `FileLedger`.
 *
 * `append` first commits the local PostgreSQL row, then reads the canonical event back (the
 * PG adapter does not return `prev_sha256`), then writes the immutable cloud object before
 * returning the position. `fenceLedgerWriter` writes the `EPOCH_FENCE` event the same way.
 *
 * Before ANY new allocation the pending publications of earlier attempts are republished, in
 * their original order and to their original generations. A publication is removed from the
 * durable list only after the cloud confirms it, so a crash between the local append and the
 * cloud write is repaired by the next call instead of leaving a permanent gap.
 *
 * The READ side is witness-aware too when a `MergedCloudHistory` is supplied (§2.3(5), §5(3)):
 * `getHead`/`getEvents` still return the LOCAL signed head (only the file-ledger signer can sign
 * a head — the cloud envelope is a `sha256`, not an `Ed25519` signature), but every fact they
 * return is cross-checked against the merged `1..MAX(G_db, G_manifest)` `file-ledger` contour, so
 * a locally rewritten event, a forked position or a locally missing witnessed event is a closed
 * `LEDGER_DENIED` instead of a "valid" local chain.
 */
export class WitnessFileLedger implements FileLedger {
  private readonly lock = new SerialLock();

  constructor(private readonly writer: WitnessContourWriter, private readonly ledger: FileLedger,
    private readonly pending: PendingLedgerStore = new MemoryPendingLedgerStore(),
    private readonly merged?: MergedCloudHistory) {}

  /**
   * The signed local head, cross-checked against the merged cloud ledger chain.
   *
   * Serialized under `this.mutate` when `merged` is attached so an in-flight local `append` or
   * `fenceLedgerWriter` completes its cloud publication (or is drained from `this.pending`) before
   * the local head is compared against the witnessed chain: both a rolled-back local head and an
   * unconfirmed local tail above `chain.headSeq` fail closed with `LEDGER_DENIED`.
   */
  async getHead(scope: LedgerScope, challenge: string): Promise<SignedLedgerHead> {
    const merged = this.merged;
    if (merged === undefined) { return this.ledger.getHead(scope, challenge); }
    return this.mutate(async () => {
      await this.drainScopePendingUnlocked(scope);
      const head = await this.ledger.getHead(scope, challenge);
      const chain = mergedLedgerChain(await readMergedContour(merged, 'file-ledger'), scope);
      if (chain === undefined) { return head; }
      if (head.seq !== chain.headSeq || head.writerEpoch < chain.headEpoch) {
        return ledgerDenied();
      }
      const witnessed = chain.objectBySeq.get(head.seq.toString());
      if (witnessed === undefined
        || witnessed.hash !== head.hash || witnessed.maxEpoch > head.writerEpoch) {
        return ledgerDenied();
      }
      return head;
    });
  }

  /**
   * The local events of one window, cross-checked against the merged cloud ledger chain.
   *
   * Every local event must be the witnessed event at its position (same `seq`, `hash`,
   * `previousHash`, writer epoch), and the witness must not know an event of this window that the
   * local chain lacks — that is exactly the "the snapshot's ledger is behind the merged history"
   * case the restore must not paper over.
   */
  async getEvents(scope: LedgerScope, afterSeq: bigint,
    throughSeq: bigint): Promise<readonly LedgerEvent[]> {
    const merged = this.merged;
    if (merged === undefined) { return this.ledger.getEvents(scope, afterSeq, throughSeq); }
    return this.mutate(async () => {
      await this.drainScopePendingUnlocked(scope);
      const local = await this.localEvents(scope, afterSeq, throughSeq);
      const chain = mergedLedgerChain(await readMergedContour(merged, 'file-ledger'), scope);
      if (chain === undefined) { return local; }
      const localSeqs = new Set(local.map((event) => event.seq.toString()));
      for (const event of local) {
        const witnessed = chain.eventBySeq.get(event.seq.toString());
        if (witnessed === undefined) {
          // An unwitnessed position is acceptable ONLY below the first witnessed event (history
          // that predates the witness). Any local event above `chain.headSeq` or inside a gap of
          // the witnessed range is an unconfirmed tail or fork and must fail closed.
          if (event.seq > chain.headSeq
            || (chain.firstEventSeq !== undefined && event.seq > chain.firstEventSeq)) {
            return ledgerDenied();
          }
          continue;
        }
        if (witnessed.hash !== event.hash || witnessed.previousHash !== event.previousHash
          || witnessed.writerEpoch !== event.graph.writerEpoch) { return ledgerDenied(); }
      }
      for (const witnessed of chain.events) {
        if (witnessed.seq > afterSeq && witnessed.seq <= throughSeq
          && !localSeqs.has(witnessed.seq.toString())) { return ledgerDenied(); }
      }
      return local;
    });
  }

  /** Must be called inside `this.mutate`. */
  private async drainScopePendingUnlocked(scope: LedgerScope): Promise<void> {
    let hasPending: boolean;
    try {
      hasPending = (await this.pending.load()).some((record) => pendingRecordMatchesScope(record, scope));
    } catch (error) {
      throw ledgerUnavailable(error);
    }
    if (!hasPending) { return; }
    await this.recoverPending();
  }

  append(graph: LedgerGraph): Promise<LedgerPosition> {
    return this.mutate(async () => {
      const binding = await this.bindingOrUnavailable();
      // Drain earlier unconfirmed publications BEFORE advancing `seq` again.
      await this.recoverPending();
      // §5(2) generation fencing: `binding()` was captured before the catch-up above, which may
      // have taken long enough for a `Switch` to complete. The local append is IRREVERSIBLE, so
      // the active generation is re-read immediately before it and any drift refuses closed —
      // a new `append` must never be attributed to a superseded generation.
      await this.assertCurrent(binding);
      const baseSeq = await this.localHeadSeq(graph);
      const intent: PendingLedgerAppendIntent = Object.freeze({ kind: 'file-ledger-append',
        binding, scope: scopeSnapshot(graph), eventId: graph.eventId, intentId: graph.intentId,
        baseSeq: baseSeq.toString() });
      // The write-ahead intent is durable BEFORE the local mutation: a crash right after the
      // PostgreSQL commit can therefore still be repaired by re-reading the local ledger.
      await appendPending(this.pending, intent);
      let position: LedgerPosition;
      try {
        position = await this.ledger.append(graph);
      } catch (error) {
        if (isDefiniteLocalLedgerRejection(error)) { await removePending(this.pending, intent); }
        throw error;
      }
      const sequence = contourPosition(position.seq);
      // Idempotent replay of an already-committed (namespace, event_id) must not republish
      // a duplicate EVENT into a newer generation after a Switch (`recoverPending` already
      // published any unconfirmed <= baseSeq entry in its original generation).
      if (position.seq <= baseSeq) {
        await removePending(this.pending, intent);
        return position;
      }
      const previous = await this.previousHashOf(graph, position);
      const publication: PendingLedgerPublication = Object.freeze({ kind: 'file-ledger',
        key: ledgerEventKey(graph, position.seq, 'EVENT'),
        sequence, previousHash: previous, binding,
        payload: ledgerPayload(graph, position.seq, position.hash, previous, binding) });
      // The exact publication replaces the intent in ONE whole-file write: after this point a
      // crash is repaired by republishing identical bytes, before it by re-deriving them.
      await replacePending(this.pending, intent, publication);
      await writePublication(this.writer, publication);
      await removePending(this.pending, publication);
      return position;
    }, 'allocate');
  }

  fenceLedgerWriter(scope: LedgerScope, nextEpoch: bigint, nextWriterRole: string): Promise<LedgerHead> {
    return this.mutate(async () => {
      const binding = await this.bindingOrUnavailable();
      await this.recoverPending();
      // The epoch fence is a new local fact, so it is fenced to the generation captured above
      // exactly like an append (§5(2)).
      await this.assertCurrent(binding);
      await this.localHead(scope);
      const intent: PendingLedgerFenceIntent = Object.freeze({ kind: 'file-ledger-fence', binding,
        scope: scopeSnapshot(scope), nextEpoch: nextEpoch.toString(), nextWriterRole });
      await appendPending(this.pending, intent);
      let head: LedgerHead;
      try {
        head = await this.ledger.fenceLedgerWriter(scope, nextEpoch, nextWriterRole);
      } catch (error) {
        if (isDefiniteLocalLedgerRejection(error)) { await removePending(this.pending, intent); }
        throw error;
      }
      const publication: PendingLedgerPublication = Object.freeze({ kind: 'file-ledger',
        key: ledgerEventKey(head, head.seq, 'EPOCH_FENCE'),
        sequence: contourPosition(head.seq), previousHash: null, binding,
        payload: fencePayload(head, nextWriterRole, binding) });
      await replacePending(this.pending, intent, publication);
      await writePublication(this.writer, publication);
      await removePending(this.pending, publication);
      return head;
    }, 'allocate');
  }

  /**
   * The local-ahead catch-up: resolves every durable record in order — a write-ahead intent is
   * turned into the EXACT publication it describes (or dropped when its local fact never
   * happened), and an exact publication is (re)written to its OWN generation binding.
   *
   * This method IS the recovery, and it runs on the hot path of every mutation, so no crash
   * window is left to a "startup hook" that may never be called. The loop always looks at the
   * FIRST record and only removes/replaces it on success, so a failure preserves the failing
   * record AND the whole unvisited tail — one outage can never discard the rest of the
   * backlog (§2.3 rule 1).
   */
  private async recoverPending(): Promise<void> {
    for (;;) {
      const entries = await this.pending.load();
      const record = entries[0];
      if (record === undefined) { return; }
      try {
        await this.resolveRecord(record);
      } catch (error) {
        throw ledgerUnavailable(error);
      }
    }
  }

  /** Resolves ONE durable record: an intent becomes its exact publication, a publication is written. */
  private async resolveRecord(record: PendingLedgerRecord): Promise<void> {
    if (record.kind === 'file-ledger-append') { await this.resolveAppendIntent(record); return; }
    if (record.kind === 'file-ledger-fence') { await this.resolveFenceIntent(record); return; }
    if (!isPublication(record)) {
      // A floor intent belongs to the floor store; the ledger store must never resolve it.
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
    await writePublication(this.writer, record);
    await removePending(this.pending, record);
  }

  /**
   * Re-derives the exact publication of a crashed append from the LOCAL ledger.
   *
   * The intent recorded the head `seq` observed before the append, so the recovery is exact:
   * `head === baseSeq` means the PostgreSQL mutation never committed (nothing to republish),
   * `head === baseSeq + 1` means it did and the event at the head IS the appended one. The
   * canonical bytes come from the ledger itself, so they are identical to the original attempt.
   */
  private async resolveAppendIntent(intent: PendingLedgerAppendIntent): Promise<void> {
    const scope: LedgerScope = { namespace: intent.scope.namespace,
      incarnation: intent.scope.incarnation, writerEpoch: BigInt(intent.scope.writerEpoch) };
    const head = await this.localHead(scope);
    const baseSeq = BigInt(intent.baseSeq);
    if (head.seq === baseSeq) {
      // The local append never committed: the intent has nothing to republish.
      await removePending(this.pending, intent);
      return;
    }
    if (head.seq !== baseSeq + 1n) { throw new FileLedgerError('LEDGER_UNAVAILABLE'); }
    const events = await this.localEvents(scope, head.seq - 1n, head.seq);
    const event = events[0];
    if (event === undefined || event.seq !== head.seq || event.graph.eventId !== intent.eventId
      || event.graph.intentId !== intent.intentId) {
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
    const publication: PendingLedgerPublication = Object.freeze({ kind: 'file-ledger',
      key: ledgerEventKey(event.graph, event.seq, 'EVENT'),
      sequence: contourPosition(event.seq), previousHash: event.previousHash,
      binding: intent.binding,
      payload: ledgerPayload(event.graph, event.seq, event.hash, event.previousHash, intent.binding) });
    await replacePending(this.pending, intent, publication);
  }

  /**
   * Re-derives the exact `EPOCH_FENCE` publication of a crashed fence from the LOCAL ledger.
   *
   * The fence only advances the writer epoch, so its application is provable: a head readable
   * under `nextEpoch` means the fence committed (and its `seq`/`hash` are the ones the original
   * attempt would have published), while a head still readable under the previous epoch means
   * it did not. If NEITHER epoch is readable the intent cannot be reconciled, so it fails
   * closed instead of guessing.
   */
  private async resolveFenceIntent(intent: PendingLedgerFenceIntent): Promise<void> {
    const previousScope: LedgerScope = { namespace: intent.scope.namespace,
      incarnation: intent.scope.incarnation, writerEpoch: BigInt(intent.scope.writerEpoch) };
    const nextScope: LedgerScope = { ...previousScope, writerEpoch: BigInt(intent.nextEpoch) };
    const head = await this.localHeadOrUndefined(nextScope);
    if (head === undefined) {
      if (await this.localHeadOrUndefined(previousScope) === undefined) {
        throw new FileLedgerError('LEDGER_UNAVAILABLE');
      }
      // The fence was never applied: the intent has nothing to republish.
      await removePending(this.pending, intent);
      return;
    }
    const publication: PendingLedgerPublication = Object.freeze({ kind: 'file-ledger',
      key: ledgerEventKey(head, head.seq, 'EPOCH_FENCE'),
      sequence: contourPosition(head.seq), previousHash: null,
      binding: intent.binding, payload: fencePayload(head, intent.nextWriterRole, intent.binding) });
    await replacePending(this.pending, intent, publication);
  }

  /**
   * Startup recovery of every crash window between a local mutation and its cloud confirmation.
   *
   * It is the SAME catch-up the hot path runs before each allocation, exposed as an explicit
   * entry point so a composition can repair the journal at start. `scope` selects the contour
   * whose leftover intents are checked: a durable intent of that scope that could not be
   * resolved is a closed `LEDGER_UNAVAILABLE`, never a silently ignored backlog.
   */
  async recover(scope: LedgerScope): Promise<void> {
    await this.mutate(async () => {
      await this.recoverPending();
      const leftover = (await this.pending.load()).some((record) =>
        (record.kind === 'file-ledger-append' || record.kind === 'file-ledger-fence')
        && record.scope.namespace === scope.namespace
        && record.scope.incarnation === scope.incarnation);
      if (leftover) { throw new FileLedgerError('LEDGER_UNAVAILABLE'); }
    });
  }

  /** The signed local head of one scope; any failure is a closed dependency refusal. */
  private async localHead(scope: LedgerScope): Promise<LedgerHead> {
    try { return await this.ledger.getHead(scope, localChallenge()); }
    catch (error) { throw ledgerUnavailable(error); }
  }

  /** The signed local head, or `undefined` when the scope is refused (a different epoch is active). */
  private async localHeadOrUndefined(scope: LedgerScope): Promise<LedgerHead | undefined> {
    try { return await this.ledger.getHead(scope, localChallenge()); }
    catch (error) {
      if (error instanceof FileLedgerError && error.code === 'LEDGER_DENIED') { return undefined; }
      throw ledgerUnavailable(error);
    }
  }

  /** A window of local events; any failure is a closed dependency refusal. */
  private async localEvents(scope: LedgerScope, afterSeq: bigint,
    throughSeq: bigint): Promise<readonly LedgerEvent[]> {
    try { return await this.ledger.getEvents(scope, afterSeq, throughSeq); }
    catch (error) { throw ledgerUnavailable(error); }
  }

  /** The local head `seq` observed immediately before an append. */
  private async localHeadSeq(graph: LedgerGraph): Promise<bigint> {
    return (await this.localHead({ namespace: graph.namespace, incarnation: graph.incarnation,
      writerEpoch: graph.writerEpoch })).seq;
  }

  /** One mutation: the in-process queue PLUS the store's cross-process section. */
  private mutate<R>(fn: () => Promise<R>, operation?: 'allocate'): Promise<R> {
    const work = operation === 'allocate' ? () => this.writer.withGenerationFence(fn) : fn;
    return mutatePending(this.lock, this.pending, work);
  }

  /** §5(2) generation fencing; a drift is `LEDGER_UNAVAILABLE` in this contour's vocabulary. */
  private async assertCurrent(binding: WitnessGenerationBinding): Promise<void> {
    try { await this.writer.assertCurrent(binding); }
    catch (error) { throw writerRefusal(error); }
  }

  /**
   * Reads the canonical predecessor hash of the event just appended.
   *
   * `pg-ledger.ts append()` returns only `{ seq, hash }`, not `prev_sha256`. The window
   * `(seq - 1, seq]` returns exactly the event at `seq` — whose own `previousHash` IS the
   * canonical predecessor hash — so no second, private SQL surface is needed.
   */
  private async previousHashOf(graph: LedgerGraph, position: LedgerPosition): Promise<string | null> {
    const events = await this.localEvents({ namespace: graph.namespace, incarnation: graph.incarnation,
      writerEpoch: graph.writerEpoch }, position.seq - 1n, position.seq);
    const appended = events[0];
    if (appended === undefined || appended.seq !== position.seq) {
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
    return appended.previousHash;
  }

  private async bindingOrUnavailable(): Promise<WitnessGenerationBinding> {
    try { return await this.writer.binding(); } catch (error) { throw writerRefusal(error); }
  }
}

/**
 * The witness-aware `DurableFloorStore`.
 *
 * After a successful local pin — and in the `false` branch where the local floor was already
 * advanced but the cloud object was never confirmed — the pinned `LedgerFloor` snapshot is
 * written synchronously. A cloud failure is `LEDGER_UNAVAILABLE`.
 *
 * The pin is crash-safe in the same way as the ledger append: a write-ahead intent records the
 * floor the operation observed BEFORE the PostgreSQL CAS, and the exact publication replaces it
 * in one durable write. A crash between the PG pin and the publication is therefore repaired
 * from the LOCAL floor: an unchanged floor means the pin never applied, anything else is the
 * value that must be published — in the generation recorded with the intent, never in whatever
 * generation happens to be active later.
 *
 * The READ side is witness-aware when a `MergedCloudHistory` is supplied: `read` answers with the
 * HIGHEST pinned floor across the local database AND the merged `file-floor` contour, because the
 * standard verifier uses that value as its anchor (`verifier.ts:27-37`: `head.seq >= anchor.seq`).
 * A snapshot whose own floor lags a pin recorded after the snapshot therefore fails the proof
 * instead of being accepted as current — the §5(3) "snapshot authority lags" refusal.
 */
export class WitnessFloorStore implements DurableFloorStore {
  private readonly lock = new SerialLock();

  constructor(private readonly writer: WitnessContourWriter, private readonly floor: DurableFloorStore,
    private readonly pending: PendingLedgerStore = new MemoryPendingLedgerStore(),
    private readonly merged?: MergedCloudHistory) {}

  /**
   * The highest pinned floor of the merged chain.
   *
   * A cloud pin ABOVE the local floor is returned as-is: it is the authoritative anchor, and the
   * standard verifier refuses a head that is behind it. A cloud pin BELOW the local floor means
   * the local pin was never witnessed (a pending pin, caught up by the next `compareAndPin`), so
   * the local value stays the answer. Two different hashes for one `seq` are a fork and refuse.
   */
  async read(namespace: string): Promise<LedgerFloor> {
    if (this.merged === undefined) { return this.floor.read(namespace); }
    const local = await this.floor.read(namespace);
    const cloud = mergedCloudFloor(await readMergedContour(this.merged, 'file-floor'), local);
    if (cloud === undefined || cloud.seq < local.seq) { return local; }
    if (cloud.seq === local.seq) {
      if (cloud.hash !== local.hash || cloud.keySha256 !== local.keySha256) { return ledgerDenied(); }
      return cloud.writerEpoch > local.writerEpoch ? cloud : local;
    }
    return cloud;
  }

  compareAndPin(expected: LedgerFloor, next: LedgerFloor): Promise<boolean> {
    return this.mutate(async () => {
      const binding = await this.bindingOrUnavailable();
      await this.recoverPending();
      // §5(2) generation fencing: the pin is a new local position, so the active generation is
      // re-read immediately before the PostgreSQL CAS.
      await this.assertCurrent(binding);
      const before = await this.floor.read(expected.namespace);
      const intent: PendingLedgerFloorIntent = Object.freeze({ kind: 'file-floor-pin', binding,
        expected: floorSnapshot(before) });
      await appendPending(this.pending, intent);
      let pinned: boolean;
      try {
        pinned = await this.floor.compareAndPin(expected, next);
      } catch (error) {
        if (isDefiniteLocalLedgerRejection(error)) { await removePending(this.pending, intent); }
        throw error;
      }
      // Both branches confirm the cloud object: on `false` the local floor may already be
      // ahead of the cloud chain, which is exactly the catch-up case.
      const actual = pinned ? next : await this.floor.read(next.namespace);
      const publication = floorPublication(binding, actual);
      await replacePending(this.pending, intent, publication);
      await writePublication(this.writer, publication);
      await removePending(this.pending, publication);
      return pinned;
    }, 'allocate');
  }

  /**
   * The explicit public recovery entry point of the floor contour.
   *
   * It runs the SAME `recoverPending` that every `compareAndPin` runs before advancing the
   * floor, so a composition can repair the journal at start without a second, divergent
   * implementation. A leftover intent of this namespace after a successful pass is a closed
   * `LEDGER_UNAVAILABLE`, never a silently ignored backlog.
   */
  async recover(namespace: string): Promise<void> {
    await this.mutate(async () => {
      await this.recoverPending();
      const leftover = (await this.pending.load()).some((record) =>
        record.kind === 'file-floor-pin' && record.expected.namespace === namespace);
      if (leftover) { throw new FileLedgerError('LEDGER_UNAVAILABLE'); }
    });
  }

  /**
   * The floor catch-up AND recovery: resolves every durable record in order — a floor intent is
   * turned into the exact snapshot it implies (or dropped when the pin never applied) and an
   * exact publication is rewritten to its own generation binding. It runs on the hot path of
   * every pin, so a crash between the PostgreSQL CAS and the cloud write is repaired by the
   * next operation instead of by a startup hook that may never be called. A failure keeps the
   * failing record AND the whole unvisited tail.
   */
  private async recoverPending(): Promise<void> {
    for (;;) {
      const entries = await this.pending.load();
      const record = entries[0];
      if (record === undefined) { return; }
      try {
        await this.resolveRecord(record);
      } catch (error) {
        throw ledgerUnavailable(error);
      }
    }
  }

  private async resolveRecord(record: PendingLedgerRecord): Promise<void> {
    if (record.kind === 'file-floor-pin') { await this.resolveFloorIntent(record); return; }
    if (!isPublication(record)) {
      // A ledger intent belongs to the ledger store; the floor store must never resolve it.
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
    await writePublication(this.writer, record);
    await removePending(this.pending, record);
  }

  /**
   * Re-derives the exact floor publication of a crashed pin from the LOCAL floor.
   *
   * The intent recorded the floor observed BEFORE the CAS, so the outcome is provable: an
   * unchanged floor means the pin never applied (nothing to publish), any other value is the
   * floor that must be witnessed — which covers both the successful pin and the `false` branch
   * where the local floor was already ahead.
   */
  private async resolveFloorIntent(intent: PendingLedgerFloorIntent): Promise<void> {
    let floor: LedgerFloor;
    try { floor = await this.floor.read(intent.expected.namespace); }
    catch (error) { throw ledgerUnavailable(error); }
    if (isSameFloor(floor, intent.expected)) {
      // The local pin never advanced the floor: the intent has nothing to republish.
      await removePending(this.pending, intent);
      return;
    }
    await replacePending(this.pending, intent, floorPublication(intent.binding, floor));
  }

  /** One mutation: the in-process queue PLUS the store's cross-process section. */
  private mutate<R>(fn: () => Promise<R>, operation?: 'allocate'): Promise<R> {
    const work = operation === 'allocate' ? () => this.writer.withGenerationFence(fn) : fn;
    return mutatePending(this.lock, this.pending, work);
  }

  /** §5(2) generation fencing; a drift is `LEDGER_UNAVAILABLE` in this contour's vocabulary. */
  private async assertCurrent(binding: WitnessGenerationBinding): Promise<void> {
    try { await this.writer.assertCurrent(binding); }
    catch (error) { throw writerRefusal(error); }
  }

  private async bindingOrUnavailable(): Promise<WitnessGenerationBinding> {
    try { return await this.writer.binding(); } catch (error) { throw writerRefusal(error); }
  }
}
/**
 * The witness-aware `FileLedgerVerifier` (§2.3 rule 5, §5(3)).
 *
 * The heavy lifting is DELEGATED to a standard `createFileLedgerVerifier` configured with the
 * witness-aware read port, the witness-aware floor and the signer public key. That is
 * essential, not convenient:
 *
 *  - `verifyMembership` receipts live in that module's private `MEMBERSHIPS` WeakMap, so a
 *    re-implementation would answer "not a member" for a genuinely valid receipt;
 *  - the standard `verifyLineage` synthesizes a FRESH random nonce, asks the merged `1..G`
 *    read port to sign it, and verifies the Ed25519 signature over the head message — a
 *    hand-written walker that only compares `seq`/hash would accept an UNAUTHENTICATED head.
 *
 * The only thing this wrapper adds is the error vocabulary: the standard verifier flattens
 * every failure into `LEDGER_DENIED`, but `rescrubFileRestore` must distinguish a dependency
 * failure (`LEDGER_UNAVAILABLE`) from a real denial so a transient S3 outage is not reported
 * as a tampered ledger. Errors that are NOT `FileLedgerError` come from the transport and are
 * therefore dependency failures by construction.
 */
export class WitnessFileLedgerVerifier implements FileLedgerVerifier {
  constructor(private readonly inner: FileLedgerVerifier) {}

  verifyMembership(graph: LedgerGraph, seq: bigint, currentScope?: LedgerScope): Promise<LedgerMembership> {
    return this.inner.verifyMembership(graph, seq, currentScope);
  }

  async verifyLineage(scope: LedgerScope, base: LedgerHead): Promise<{ readonly head: LedgerHead; readonly events: readonly LedgerEvent[] }> {
    try {
      return await this.inner.verifyLineage(scope, base);
    } catch (error) {
      if (error instanceof FileLedgerError) {
        // A genuine denial keeps its code; a dependency failure keeps its own.
        throw error;
      }
      // Anything else (S3 refusal, timeout, a manifest read failure) is a dependency failure.
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
  }
}
// ---------------------------------------------------------------------------
// 3. P07-04c · ClientFileLedgerPort
// ---------------------------------------------------------------------------

/**
 * The durable local record of one client file deletion event (§2.4).
 *
 * Like the revocation entry it keeps the COMPLETE `prepare`-time binding, so a catch-up writes
 * an unconfirmed event back into the bucket/generation it was created in rather than into
 * whatever bucket is active now.
 */
export interface LocalClientFileEntry {
  readonly seq: number;
  readonly eventId: string;
  readonly intentId: string;
  readonly items: readonly { readonly attemptKind: 'RAW' | 'SANITIZED'; readonly attemptId: string; readonly objectKey: string }[];
  readonly hash: string;
  readonly previousHash: string | null;
  readonly confirmedGeneration: number;
  readonly profileGeneration: number;
  readonly binding: WitnessGenerationBinding;
  synced: boolean;
}

/** The persistent local source of the client file ledger. */
export interface LocalClientFileStore {
  load(): Promise<readonly LocalClientFileEntry[]>;
  save(entries: readonly LocalClientFileEntry[]): Promise<void>;
  /** The cross-process counterpart of `SerialLock`; see `LocalRevocationStore.exclusive`. */
  exclusive?<R>(fn: () => Promise<R>): Promise<R>;
}

export class MemoryClientFileStore implements LocalClientFileStore {
  private entries: readonly LocalClientFileEntry[] = [];
  load(): Promise<readonly LocalClientFileEntry[]> { return Promise.resolve(this.entries); }
  save(entries: readonly LocalClientFileEntry[]): Promise<void> {
    this.entries = [...entries];
    return Promise.resolve();
  }
}

/**
 * The witness-aware `ClientFileLedgerPort`.
 *
 * `seq` is globally monotonic across every `confirmedGeneration` and `profileGeneration`, so
 * the public signature is unchanged. Before a new `seq` is issued, every locally recorded but
 * unconfirmed event is re-written to ITS OWN binding, so the cloud chain has no gap and no
 * event is silently moved into a newer bucket.
 */
export class WitnessClientFileLedger implements ClientFileLedgerPort {
  private readonly lock = new SerialLock();

  constructor(private readonly writer: WitnessContourWriter, private readonly store: LocalClientFileStore) {}

  private verifySortedEntries(sorted: readonly LocalClientFileEntry[]): boolean {
    let expected = 1;
    let previousHash: string | null = null;
    for (const entry of sorted) {
      if (entry.seq !== expected || entry.previousHash !== previousHash
        || entry.hash !== stableDigest({ seq: entry.seq, eventId: entry.eventId, intentId: entry.intentId,
          items: entry.items, previousHash })) {
        return false;
      }
      expected += 1;
      previousHash = entry.hash;
    }
    return true;
  }

  async currentHead(): Promise<ClientFileLedgerHead> {
    let entries: readonly LocalClientFileEntry[];
    try {
      entries = await this.store.load();
    } catch (error) {
      throw durableUnavailable(error);
    }
    let sorted = [...entries].sort((left, right) => left.seq - right.seq);
    if (!this.verifySortedEntries(sorted)) {
      const brokenHead = sorted.at(-1);
      return {
        confirmedGeneration: brokenHead?.confirmedGeneration ?? 1,
        headSeq: brokenHead?.seq ?? 0,
        headHash: brokenHead?.hash ?? '',
        attestedAfterRestore: false,
      };
    }
    if (sorted.some((entry) => !entry.synced)) {
      try {
        sorted = await this.mutate(async () => {
          const latest = [...await this.store.load()].sort((left, right) => left.seq - right.seq);
          if (!this.verifySortedEntries(latest)) {
            return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
          }
          let updated = false;
          try {
            for (const entry of latest) {
              if (entry.synced) { continue; }
              await this.writeEntry(entry.binding, entry);
              entry.synced = true;
              updated = true;
            }
          } finally {
            if (updated) { await this.store.save(latest); }
          }
          return latest;
        });
      } catch (error) {
        if (!isCloudWitnessOperationError(error) || error.code !== 'DEPENDENCY_UNAVAILABLE') {
          throw error;
        }
        try {
          sorted = [...await this.store.load()].sort((left, right) => left.seq - right.seq);
        } catch (reloadError) {
          throw durableUnavailable(reloadError);
        }
      }
    }
    const head = sorted.at(-1);
    return {
      confirmedGeneration: head?.confirmedGeneration ?? 1,
      headSeq: head?.seq ?? 0,
      headHash: head?.hash ?? '',
      // The head is attested only when the local chain is continuous and every event reached the cloud.
      attestedAfterRestore: this.verifySortedEntries(sorted) && sorted.every((entry) => entry.synced),
    };
  }

  /** One mutation: the in-process queue PLUS the store's cross-process section. */
  private mutate<R>(fn: () => Promise<R>, operation?: 'allocate'): Promise<R> {
    const work = operation === 'allocate' ? () => this.writer.withGenerationFence(fn) : fn;
    return this.lock.run(async () => {
      try {
        return await (this.store.exclusive === undefined ? work() : this.store.exclusive(work));
      } catch (error) {
        throw durableUnavailable(error);
      }
    });
  }

  appendDeletionEvent(input: {
    readonly eventId: string; readonly intentId: string;
    readonly items: readonly { readonly attemptKind: 'RAW' | 'SANITIZED'; readonly attemptId: string; readonly objectKey: string }[];
  }): Promise<{ readonly seq: number; readonly hash: string }> {
    return this.mutate(async () => {
      const binding = await this.writer.binding();
      const entries = [...await this.store.load()].sort((left, right) => left.seq - right.seq);
      if (!this.verifySortedEntries(entries)) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      // Catch-up before allocating the next seq, each event into its own binding.
      let caughtUp = false;
      try {
        for (const entry of entries) {
          if (entry.synced) { continue; }
          await this.writeEntry(entry.binding, entry);
          entry.synced = true;
          caughtUp = true;
        }
      } finally {
        if (caughtUp) { await this.store.save(entries); }
      }
      // §2.4: one logical deletion is ONE journal entry, however many times it is retried. A
      // caller that re-sends the same `(eventId, intentId, items)` after a crash must get the
      // ORIGINAL sequence back, not a second entry for the same deletion.
      const known = entries.find((entry) => entry.eventId === input.eventId);
      if (known !== undefined) {
        // The retry reads deletion items back from SQL, where their order is unspecified.
        // Preserve the original hash and reject conflicting uses of the same event ID.
        if (known.intentId !== input.intentId
          || stableDigest(known.items.map(canonicalJson).sort()) !== stableDigest(input.items.map(canonicalJson).sort())) {
          return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
        }
        return { seq: known.seq, hash: known.hash };
      }
      const previous = entries.at(-1);
      const seq = (previous?.seq ?? 0) + 1;
      const previousHash = previous?.hash ?? null;
      const hash = stableDigest({ seq, eventId: input.eventId, intentId: input.intentId,
        items: input.items, previousHash });
      const entry: LocalClientFileEntry = {
        seq, eventId: input.eventId, intentId: input.intentId, items: input.items, hash, previousHash,
        confirmedGeneration: binding.generation, profileGeneration: binding.generation, binding, synced: false,
      };
      // §5(2) generation fencing: the catch-up above may have outlived the captured binding, so
      // the active generation is re-read immediately before the NEW local allocation. The
      // allocation is the point of no return — once it exists the event MUST be published into
      // its own generation (§2.2(1)) — therefore the fence refuses BEFORE it and burns no `seq`.
      await this.writer.assertCurrent(binding);
      await this.store.save([...entries, entry]);
      await this.writeEntry(binding, entry);
      entry.synced = true;
      await this.store.save([...entries, entry]);
      return { seq, hash };
    }, 'allocate');
  }

  async verifyLineage(): Promise<{ readonly continuous: boolean; readonly headSeq: number; readonly headHash: string }> {
    let entries: readonly LocalClientFileEntry[];
    try {
      entries = await this.store.load();
    } catch (error) {
      throw durableUnavailable(error);
    }
    const sorted = [...entries].sort((left, right) => left.seq - right.seq);
    const continuous = this.verifySortedEntries(sorted);
    return { continuous, headSeq: sorted.at(-1)?.seq ?? 0, headHash: sorted.at(-1)?.hash ?? '' };
  }

  async readDeletionEvents(upToSeq: number): Promise<readonly {
    readonly seq: number; readonly hash: string; readonly eventId: string; readonly intentId: string;
  }[]> {
    let entries: readonly LocalClientFileEntry[];
    try {
      entries = await this.store.load();
    } catch (error) {
      throw durableUnavailable(error);
    }
    return entries.filter((entry) => entry.seq <= upToSeq).sort((left, right) => left.seq - right.seq)
      .map((entry) => ({ seq: entry.seq, hash: entry.hash, eventId: entry.eventId, intentId: entry.intentId }));
  }

  private async writeEntry(binding: WitnessGenerationBinding, entry: LocalClientFileEntry): Promise<void> {
    const key = `${padded(entry.confirmedGeneration, 6)}-seq-${padded(entry.seq, 12)}.json`;
    await this.writer.write('client-files', binding, key, entry.seq, entry.previousHash, {
      eventId: entry.eventId, intentId: entry.intentId, items: entry.items, seq: entry.seq,
      hash: entry.hash, previousHash: entry.previousHash,
      confirmedGeneration: entry.confirmedGeneration, profileGeneration: entry.profileGeneration,
    });
  }
}

/** The profile code a stored revision belongs to, for the writer's envelope headers. */
export function profileCodeOf(value: string): CloudWitnessProfileCode {
  return value === 'YANDEX_OBJECT_STORAGE' ? 'YANDEX_OBJECT_STORAGE' : 'YANDEX_CLOUD';
}

/** `true` when a pool client can see migration 043 (used by the composition switch). */
export async function cloudWitnessInstalled(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT to_regclass('foundation.cloud_witness_command_results') IS NOT NULL AS present`);
  return rows[0]?.present === true;
}

/** A stable digest of a JSON value, used by the local catch-up bookkeeping. */
export function stableDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
