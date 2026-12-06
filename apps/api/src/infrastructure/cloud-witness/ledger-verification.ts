/**
 * P07-STORE · the authenticated merged-cloud ledger/floor composition (§2.3(5), §5(3)).
 *
 * `WitnessFileLedgerVerifier` deliberately DELEGATES to the standard
 * `createFileLedgerVerifier`, because that module owns the receipt `WeakMap` and the
 * challenge-signed head proof. The problem the delegation alone does not solve is error
 * vocabulary: the standard verifier flattens EVERY failure into `deny()` (`LEDGER_DENIED`), so a
 * transient S3 outage would be reported to the operator as a tampered ledger.
 *
 * This composition closes that gap from the OUTSIDE, where it can be done honestly:
 *
 *  1. it builds the standard verifier over the REAL merged read port (`WitnessFileLedger`), the
 *     REAL pinned floor (`WitnessFloorStore`) and the real Ed25519 public key — not a stand-in;
 *  2. before delegating it PROBES both dependencies (the floor read and a challenge-signed head
 *     read); a transport failure there is `LEDGER_UNAVAILABLE`, and only a live dependency that
 *     then fails the proof is `LEDGER_DENIED`;
 *  3. after a delegated `LEDGER_DENIED` it probes ONCE MORE, because the standard verifier
 *     discards the reason: a dependency that died during the proof must still be reported as
 *     `LEDGER_UNAVAILABLE` (which `rescrubFileRestore` maps to `FileRestoreError('RESTORE_LEDGER')`
 *     at the `'RESTORE_LEDGER'` stage, §2.3:104, §5(3)), while a live dependency that rejects
 *     the chain is an authority denial.
 *
 * The probe cannot be replaced by inspecting the thrown error, because the standard verifier
 * intentionally discards it: re-deriving the reason would mean duplicating its proof.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createFileLedgerVerifier } from '../../files/file-ledger/verifier.js';
import type { DurableFloorStore, FileLedgerVerifier, LedgerEvent, LedgerGraph, LedgerHead, LedgerLimits,
  LedgerMembership, LedgerReadPort, LedgerScope } from '../../files/file-ledger/contract.js';
import { FileLedgerError } from '../../files/file-ledger/contract.js';
import { WitnessFileLedgerVerifier } from './adapters.js';
import type { WitnessLogger } from './witness-store.js';

/**
 * The challenge of the dependency probe.
 *
 * STORE-17: the real PG read port accepts only a 64-character lower-case hex challenge
 * (`apps/api/src/files/file-ledger/codec.ts:45-46` — `hash(challenge)`); the previous
 * `cloud-witness-dependency-probe-<namespace>` literal was refused as `INVALID_LEDGER_INPUT`
 * on every call, which the wrapper then reported as `LEDGER_UNAVAILABLE` even for a perfectly
 * healthy ledger. The probe now sends exactly the shape the port signs.
 */
const CHALLENGE_BYTES = 32;

/** One fresh, valid 64-hex challenge per probe. */
function probeChallenge(): string {
  return randomBytes(CHALLENGE_BYTES).toString('hex');
}

/**
 * Whether a dependency failure is "unreachable" rather than "answered and refused".
 *
 * The floor store and the ledger read port answer `LEDGER_DENIED` when they are reachable but
 * the requested scope is not theirs (an authority refusal), and `LEDGER_UNAVAILABLE` /
 * `LEDGER_CONFLICT` / any non-`FileLedgerError` when the transport itself failed.
 */
function isDependencyFailure(error: unknown): boolean {
  return !(error instanceof FileLedgerError)
    || (error.code !== 'LEDGER_DENIED' && error.code !== 'INVALID_LEDGER_INPUT');
}

/** The verified composition the three restore procedures consume. */
export interface WitnessLedgerVerification {
  /** The verifier: standard proof, witness-aware error vocabulary. */
  readonly verifier: FileLedgerVerifier;
  /**
   * Proves both dependencies are reachable RIGHT NOW.
   *
   * A restore calls this before it trusts any `LEDGER_DENIED`: if the merged cloud history or
   * the pinned floor cannot be read, the correct report is `LEDGER_UNAVAILABLE`, not a denial.
   */
  checkDependencies(scope: LedgerScope): Promise<void>;
}

/**
 * The verifier a restore actually consumes.
 *
 * `verifyMembership` is delegated unchanged (its receipt lives in the standard verifier's
 * private `WeakMap`). `verifyLineage` keeps the standard proof but adds the availability stage
 * before it and the re-probe after a denial, so the two refusal kinds stay distinguishable even
 * though the standard verifier collapses them.
 */
class DependencyAwareLedgerVerifier implements FileLedgerVerifier {
  constructor(private readonly membershipInner: FileLedgerVerifier,
    private readonly lineageInner: FileLedgerVerifier,
    private readonly membershipProbe: (scope: LedgerScope) => Promise<void>,
    private readonly lineageProbe: (scope: LedgerScope) => Promise<void>,
    private readonly context: AsyncLocalStorage<{ failed: boolean }>,
    private readonly logger?: WitnessLogger) {}

  async verifyMembership(graph: LedgerGraph, seq: bigint, currentScope?: LedgerScope): Promise<LedgerMembership> {
    const scope = currentScope ?? { namespace: graph.namespace, incarnation: graph.incarnation,
      writerEpoch: graph.writerEpoch };
    await this.membershipProbe(scope);
    const state = { failed: false };
    try {
      return await this.context.run(state, () => this.membershipInner.verifyMembership(graph, seq, currentScope));
    } catch (error) {
      if (!(error instanceof FileLedgerError) || error.code === 'LEDGER_DENIED') {
        await this.membershipProbe(scope);
        if (state.failed) {
          this.logger?.event('cloud_witness_unavailable');
          throw new FileLedgerError('LEDGER_UNAVAILABLE');
        }
        throw new FileLedgerError('LEDGER_DENIED');
      }
      throw error;
    }
  }

  async verifyLineage(scope: LedgerScope,
    base: LedgerHead): Promise<{ readonly head: LedgerHead; readonly events: readonly LedgerEvent[] }> {
    // Availability FIRST: an unreachable merged history is never an authority denial.
    await this.lineageProbe(scope);
    const state = { failed: false };
    try {
      return await this.context.run(state, () => this.lineageInner.verifyLineage(scope, base));
    } catch (error) {
      // The standard verifier answers `LEDGER_DENIED` for every failure, including a transport
      // failure it swallowed. Ask the dependency again: if it is gone NOW, or a mid-proof
      // dependency failure (e.g. `getEvents` or `compareAndPin`) occurred, keep `LEDGER_UNAVAILABLE`.
      if (!(error instanceof FileLedgerError) || error.code === 'LEDGER_DENIED') {
        await this.lineageProbe(scope);
        if (state.failed) {
          this.logger?.event('cloud_witness_unavailable');
          throw new FileLedgerError('LEDGER_UNAVAILABLE');
        }
        throw new FileLedgerError('LEDGER_DENIED');
      }
      throw error;
    }
  }
}

/**
 * Builds the authenticated merged-cloud ledger verification.
 *
 * `signerPublicKey` is the file-ledger signer's PUBLIC key: it is the only key the verifier may
 * accept, so a manifest forged with the witness key can never authenticate a ledger head.
 * Optional `lineageFloor` separates operator-restore `verifyLineage` from live `verifyMembership`
 * so live deletions always pass through `ManifestWriteGate` and refuse the seed placeholder.
 */
export function createWitnessLedgerVerification(options: {
  readonly ledger: LedgerReadPort;
  readonly floor: DurableFloorStore;
  readonly lineageFloor?: DurableFloorStore;
  readonly signerPublicKey: import('node:crypto').KeyObject;
  readonly limits: LedgerLimits;
  readonly logger?: WitnessLogger;
}): WitnessLedgerVerification {
  const context = new AsyncLocalStorage<{ failed: boolean }>();
  const track = <T>(promise: Promise<T>): Promise<T> => promise.catch((error: unknown) => {
    if (isDependencyFailure(error)) {
      const store = context.getStore();
      if (store !== undefined) { store.failed = true; }
    }
    throw error;
  });
  const trackedLedger: LedgerReadPort = {
    getHead: (scope, challenge) => track(options.ledger.getHead(scope, challenge)),
    getEvents: (scope, afterSeq, throughSeq) => track(options.ledger.getEvents(scope, afterSeq, throughSeq)),
  };
  const trackedFloorOf = (target: DurableFloorStore): DurableFloorStore => ({
    read: (namespace) => track(target.read(namespace)),
    compareAndPin: (expected, next) => track(target.compareAndPin(expected, next)),
  });
  const membershipVerifier = new WitnessFileLedgerVerifier(createFileLedgerVerifier({
    ledger: trackedLedger, signerPublicKey: options.signerPublicKey,
    floor: trackedFloorOf(options.floor), limits: options.limits,
  }));
  const lineageTarget = options.lineageFloor ?? options.floor;
  const lineageVerifier = lineageTarget === options.floor
    ? membershipVerifier
    : new WitnessFileLedgerVerifier(createFileLedgerVerifier({
      ledger: trackedLedger, signerPublicKey: options.signerPublicKey,
      floor: trackedFloorOf(lineageTarget), limits: options.limits,
    }));
  const probeWith = (targetFloor: DurableFloorStore) => async (scope: LedgerScope): Promise<void> => {
    try {
      // Both reads go through the witness transport, so a failure here is a DEPENDENCY
      // failure by construction — the standard verifier has not run yet.
      await targetFloor.read(scope.namespace);
      const challenge = probeChallenge();
      const head = await options.ledger.getHead(scope, challenge);
      // A port that answers a DIFFERENT challenge is reachable but refused the probe: an
      // authority refusal, not an outage.
      if (head.challenge !== challenge) { throw new FileLedgerError('LEDGER_DENIED'); }
    } catch (error) {
      if (!isDependencyFailure(error)) { throw error; }
      options.logger?.event('cloud_witness_unavailable');
      throw new FileLedgerError('LEDGER_UNAVAILABLE');
    }
  };
  const membershipProbe = probeWith(options.floor);
  const lineageProbe = lineageTarget === options.floor ? membershipProbe : probeWith(lineageTarget);
  const wrapper = new DependencyAwareLedgerVerifier(membershipVerifier, lineageVerifier,
    membershipProbe, lineageProbe, context, options.logger);
  return Object.freeze({
    verifier: wrapper,
    checkDependencies: lineageProbe,
  });
}

/**
 * Runs one verification, classifying a failure honestly.
 *
 * The dependency probe runs FIRST: if it fails, the result is `LEDGER_UNAVAILABLE` even though
 * the verifier would have reported a denial. A live dependency that then rejects the proof is a
 * genuine `LEDGER_DENIED`.
 */
export async function verifiedWithDependencies<T>(composition: WitnessLedgerVerification,
  scope: LedgerScope, verify: () => Promise<T>): Promise<T> {
  await composition.checkDependencies(scope);
  return verify();
}
