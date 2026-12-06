/**
 * P07-STORE · the restore-side composition of the merged cloud history (§5(3), §7.4).
 *
 * The three recovery procedures — `RevocationReconciler.reconcile`,
 * `verifyAndRestore037Cutover` and `rescrubFileRestore` — must read the AUTHORITATIVE history
 * `1..MAX(G_db, G_manifest)` from the signed cloud manifest, because the snapshot they restore
 * (`S0..S3`) may not contain the `043` tables at all. This module is the single seam that turns
 * a `CloudWitnessManifestPort` plus the bootstrap mirrors into the contour streams those
 * procedures consume.
 *
 * Everything here is fail-closed: an unreachable or unverifiable manifest is a
 * `DEPENDENCY_UNAVAILABLE`, never an empty history. That distinction is the whole point — an
 * empty chain would silently apply zero post-snapshot revocations and report success.
 */
import type { CloudWitnessConfig } from './config.js';
import type { CloudWitnessManifestPort } from './manifest-store.js';
import type { CloudWitnessDbSnapshot, GenerationMirror, RestoreChain, WitnessObjectRecord } from './multi-profile-reader.js';
import { contourPayload, readChainContour, restoreChain } from './multi-profile-reader.js';
import type { WitnessContour } from './codec.js';
import { padded } from './codec.js';
import type { RevocationJournalEntry, RevocationJournalPort, RevocationWatermark } from '../../history/revocation/port.js';
import { RevocationReconciler, RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import type { WitnessClientFileDeletion, WitnessClientFileHistory,
  WitnessMergedHistory } from '../../files/file-restore/p07-client-restore.js';
import type { WitnessRevocationApplication, WitnessRevocationReadPort } from '../../files/file-restore/rescrub.js';
import type { Pool } from 'pg';
import { stableDigest, verifyRevocationContour } from './adapters.js';
import { CloudWitnessOperationError, isCloudWitnessOperationError, witnessFailure } from './errors.js';

/** A `sha256` digest as the witness codec writes it: lowercase hex, never a prefix. */
const HEX_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The cloud history as the recovery procedures see it.
 *
 * `chain()` is called FIRST and its failure aborts the restore; `contour()` is only meaningful
 * after a successful `chain()`.
 */
export interface WitnessRestoreSource {
  /** The validated cumulative chain, or a closed `DEPENDENCY_UNAVAILABLE`. */
  chain(): Promise<RestoreChain>;
  /** Every contour event of the whole chain, in ascending `(generation, sequence)` order. */
  contour(contour: WitnessContour): Promise<readonly WitnessObjectRecord[]>;
}

/** The DB snapshot the parity question is answered against (may be a pre-`043` schema). */
export type WitnessRestoreDbSnapshot = () => Promise<CloudWitnessDbSnapshot>;

export class CloudWitnessRestoreSource implements WitnessRestoreSource {
  constructor(private readonly config: CloudWitnessConfig,
    private readonly manifest: CloudWitnessManifestPort,
    private readonly mirrors: readonly GenerationMirror[],
    private readonly db: WitnessRestoreDbSnapshot) {}

  private async readSnapshot(): Promise<CloudWitnessDbSnapshot> {
    try {
      return await this.db();
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError
        || error instanceof SyntaxError || error instanceof ReferenceError
        || isCloudWitnessOperationError(error)) {
        throw error;
      }
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
  }

  async chain(): Promise<RestoreChain> {
    const snapshot = await this.readSnapshot();
    try {
      return await restoreChain(this.manifest, snapshot);
    } catch (error) {
      if (this.manifest.repairMirrors === undefined
        || (isCloudWitnessOperationError(error) && error.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION')) {
        throw error;
      }
      try {
        await this.manifest.repairMirrors();
      } catch (repairError) {
        if (isCloudWitnessOperationError(repairError) && repairError.code === 'CLOUD_WITNESS_INTEGRITY_VIOLATION') {
          throw repairError;
        }
        throw error;
      }
      return restoreChain(this.manifest, await this.readSnapshot());
    }
  }

  async contour(contour: WitnessContour): Promise<readonly WitnessObjectRecord[]> {
    return readChainContour(this.config, this.mirrors, await this.chain(), contour);
  }

  /**
   * §5(3): the VERIFIED merged revocation journal a recovery procedure must APPLY.
   *
   * The chain is validated FIRST, so an unreachable or unverifiable manifest is a closed
   * refusal rather than an empty journal; the returned port then re-verifies the whole
   * `revocation` contour on every read. Reading the generation list alone proves nothing about
   * the events, so callers replay THIS port instead of a local stand-in.
   */
  async revocationJournal(): Promise<RevocationJournalPort> {
    await this.chain();
    const journal = new CloudRevocationJournal(this);
    // The watermark read is the attestation: it refuses a broken PREPARE chain outright.
    const watermark = await journal.confirmedHighWatermark();
    if (!watermark.attestedAfterRestore) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    return journal;
  }

  /**
   * §5(3): the VERIFIED merged history the recovery procedures must APPLY.
   *
   * Both contours are read and verified here, not merely listed: an attested revocation
   * watermark and a continuous `seq`/`previousHash` deletion chain are the preconditions of a
   * real replay. A caller that receives this value can apply the merged history instead of
   * trusting whatever the local (rolled-back) database happens to hold.
   */
  async mergedHistory(): Promise<WitnessMergedHistory> {
    const revocationJournal = await this.revocationJournal();
    const clientFileHistory = await new CloudClientFileLedger(this).history();
    if (!clientFileHistory.attestedAfterRestore) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    return Object.freeze({ revocationJournal, clientFileHistory });
  }

  /**
   * §5(3): the witness view `rescrubFileRestore` consumes — the verified journal AND its
   * application to the restored target.
   *
   * The application lives here, in the `T` composition, and not in `rescrub.ts`: `rescrub.ts`
   * is compiled into the release artifact and may not import `history/**`. The procedure gets
   * a value that both hands over the verified merged journal and replays it, so an unapplied
   * history can never be reported as a successful restore.
   */
  revocationApplication(): WitnessRevocationApplication {
    return Object.freeze({
      revocationJournal: (): Promise<WitnessRevocationReadPort> => this.revocationJournal(),
      applyRevocations: (target: Pool): Promise<void> => this.applyRevocations(target),
    });
  }

  /**
   * Replays the VERIFIED merged journal against the restored target.
   *
   * `deferReady` keeps `runtime_ready = false`: the restore activation is the only thing that
   * may open runtime access, and an unresolved `PREPARED` fence stays recorded as unresolved.
   * The watermark is re-proved from the same verified source, so the applied history is the one
   * the caller just validated.
   */
  private async applyRevocations(target: Pool): Promise<void> {
    const journal = await this.revocationJournal();
    const watermark = await journal.confirmedHighWatermark();
    if (!watermark.attestedAfterRestore) { return witnessFailure('DEPENDENCY_UNAVAILABLE'); }
    const report = await new RevocationReconciler().reconcile(target, journal,
      new RevocationRuntimeGate(), { deferReady: true });
    if (report.watermark !== watermark.highWatermark) {
      return witnessFailure('DEPENDENCY_UNAVAILABLE');
    }
  }
}

/**
 * The authoritative client-file deletion history of the merged cloud chain (§2.4, §5(3)).
 *
 * A restore cannot trust the local ledger alone: the deletions committed while the database
 * was rolled back exist ONLY in the cloud contour. This reader verifies every envelope digest
 * and the global `seq`/`previousHash` chain across ALL generations before it returns a single
 * event — a successful S3 listing is not evidence that anything was applied, so the chain
 * itself must be proven continuous.
 */
export class CloudClientFileLedger {
  constructor(private readonly source: WitnessRestoreSource) {}

  private async entries(): Promise<readonly WitnessClientFileDeletion[]> {
    const records = await this.source.contour('client-files');
    interface Parsed extends WitnessClientFileDeletion { readonly previousHash: string | null }
    const parsed: Parsed[] = [];
    for (const record of records) {
      // The envelope digest, the contour name and the generation header are verified here; a
      // malformed or rewritten object is an integrity failure, never a skip.
      const payload = contourPayload(record, profileCodeOfRecord(record));
      if (payload === undefined) { return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION'); }
      const body = payload.payload;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      const fields = body as Record<string, unknown>;
      const seq = numberField(fields, 'seq');
      const eventId = stringField(fields, 'eventId');
      const intentId = stringField(fields, 'intentId');
      const hash = stringField(fields, 'hash');
      const previousHash = fields['previousHash'];
      const items = fields['items'];
      const confirmedGeneration = numberField(fields, 'confirmedGeneration');
      if (seq === undefined || eventId === null || eventId.length === 0
        || intentId === null || intentId.length === 0 || hash === null || !HEX_DIGEST.test(hash)
        || !Array.isArray(items) || confirmedGeneration === undefined || confirmedGeneration > record.generation
        || (previousHash !== null && (typeof previousHash !== 'string' || !HEX_DIGEST.test(previousHash)))) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      // The envelope headers carry a SECOND copy of the chain facts (the key sequence and the
      // predecessor): disagreement between the copies is a rewrite, never a skip.
      const leaf = `${padded(confirmedGeneration, 6)}-seq-${padded(seq, 12)}.json`;
      if (payload.sequence !== seq || payload.previousHash !== previousHash
        || fields['profileGeneration'] !== record.generation || !record.key.endsWith(`/client-files/${leaf}`)
        || hash !== stableDigest({ seq, eventId, intentId, items, previousHash })) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      parsed.push({ seq, hash, eventId, intentId,
        previousHash: typeof previousHash === 'string' ? previousHash : null });
    }
    parsed.sort((left, right) => left.seq - right.seq);
    // `seq` is globally monotonic across every generation, so the merged chain must be exactly
    // `1..N` with each event linking to its predecessor. A gap or a fork is an integrity
    // refusal: it would silently shorten the deletion history.
    let previous: string | null = null;
    for (let index = 0; index < parsed.length; index += 1) {
      const entry = parsed[index];
      if (entry === undefined || entry.seq !== index + 1 || entry.previousHash !== previous) {
        return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
      }
      previous = entry.hash;
    }
    return Object.freeze(parsed.map(({ seq, hash, eventId, intentId }) => Object.freeze({
      seq, hash, eventId, intentId })));
  }

  /** The verified merged deletion history, ready to be applied by the restore procedure. */
  async history(): Promise<WitnessClientFileHistory> {
    const events = await this.entries();
    const head = events.at(-1);
    return Object.freeze({ events, headSeq: head?.seq ?? 0, headHash: head?.hash ?? '',
      // The chain read is the attestation: `entries()` refuses a broken chain outright.
      attestedAfterRestore: true });
  }
}

/**
 * The authoritative revocation journal of the cloud history.
 *
 * A restore must apply the revocations recorded in EVERY generation, not just the ones the
 * local store happens to hold. This adapter reads the `revocation` contour of the merged chain
 * and presents the READ side through the same `RevocationJournalPort` the reconciler consumes.
 *
 * The three WRITE methods are closed refusals: this is a restore-time VIEW of the signed
 * history, and a restore must never append to the chain it is validating.
 *
 * **Evidence is verified, never trusted.** Every record must be a valid signed envelope with a
 * matching digest (via `contourPayload`), the PREPARE chain must be gapless with a correct
 * `previousHash` link, every terminal record must link to the digest of ITS OWN PREPARE, and a
 * conflict (two PREPAREs for one LSN, two terminals for one correlation, an orphan terminal) is
 * an integrity refusal. A record that merely fails to parse is NOT skipped: skipping it would
 * silently shorten the history and hide a revocation.
 */
export class CloudRevocationJournal implements RevocationJournalPort {
  constructor(private readonly source: WitnessRestoreSource) {}

  /** A restore-time view is read-only: writing here would corrupt the history it validates. */
  prepare(): Promise<never> { return Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')); }
  commit(): Promise<never> { return Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')); }
  abort(): Promise<never> { return Promise.reject(new CloudWitnessOperationError('DEPENDENCY_UNAVAILABLE')); }

  private async entries(): Promise<readonly RevocationJournalEntry[]> {
    const records = await this.source.contour('revocation');
    // STORE-03: the ONE verifier of the revocation contour. It recomputes each envelope's
    // DOMAIN digest (`envelopeSha256`, the same value the writer links against) instead of
    // hashing the whole S3 object, and it proves both halves of §2.2's chain: the gapless
    // `PREPARE(lsn).previousHash = PREPARE(lsn-1).entrySha256` sequence AND every terminal's
    // link to ITS OWN `PREPARE` (same `prepareLsn`, same `generation`, same
    // `profileRevisionId`, `previousHash` equal to that PREPARE's digest). Keeping a second,
    // weaker copy of this logic in the restore reader is exactly how the reader drifted onto
    // `record.sha256` and stopped verifying real chains, so this delegates rather than
    // duplicates.
    return verifyRevocationContour(records);
  }

  async readAll(upToLsn: number): Promise<readonly RevocationJournalEntry[]> {
    return (await this.entries()).filter((entry) => entry.prepareLsn <= upToLsn);
  }

  async confirmedHighWatermark(): Promise<RevocationWatermark> {
    // The chain read itself is the attestation: `restoreChain` refuses an unreachable or
    // unverifiable manifest, and `entries()` refuses a broken PREPARE chain, so reaching this
    // line already proves the history was validated end to end.
    const entries = await this.entries();
    const highWatermark = entries.reduce((max, entry) => Math.max(max, entry.prepareLsn), 0);
    return { highWatermark, attestedAfterRestore: true };
  }
}

/** The profile code of a contour record, taken from its own verified envelope header. */
function profileCodeOfRecord(record: WitnessObjectRecord): string {
  const value = record.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  const profileCode = (value as Record<string, unknown>)['profileCode'];
  if (typeof profileCode !== 'string' || profileCode.length === 0) {
    return witnessFailure('CLOUD_WITNESS_INTEGRITY_VIOLATION');
  }
  return profileCode;
}

function stringField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function numberField(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}
