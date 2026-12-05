/**
 * P07-04c · 037 restore inventory, ledger continuity proof, and cutover verifier
 * (docs/P07-04C-CONTRACT.md §8, §11).
 *
 * Existing `file-restore/inventory.ts` & `rescrub.ts` only cover `F`-branch tables
 * (`S0`–`S3`). This module owns the `037` C-branch inventory and fails closed with
 * `DEPENDENCY_UNAVAILABLE` if the ledger is unavailable, unattested, or has a gap,
 * never opening reads before post-snapshot deletions & revocations are applied.
 */
import type { Pool, PoolClient } from 'pg';
import { deny } from '../../requests/intake/errors.js';
import type { RevocationJournalPort } from '../../history/revocation/port.js';
import { RevocationReconciler, type RevocationRuntimeGate } from '../../history/revocation/reconciler.js';
import { drainPriorEpochClientGrants } from '../client-files/access.js';
import type { ClientFileLedgerPort, ClientFileStoragePort } from '../client-files/types.js';
import { P07_036_TABLES } from './p05-inventory.js';

export const P07_037_RESTORE_PROFILE = 'P07_037' as const;
export const P07_037_HEAD = '20261204000200_p07_client_files' as const;

export const P07_037_RESTORE_INVENTORY = Object.freeze([
  'client_intake_draft',
  'client_file_intents',
  'client_file_attempts',
  'client_file_quarantine_objects',
  'client_file_sanitized',
  'client_file_publications',
  'request_client_files',
  'request_file_client_detachments',
  'client_file_privacy_controls',
  'client_file_delete_items',
  'client_file_access_grants',
  'client_file_command_results',
] as const);

export const P07_04_RESTORE_INVENTORY = Object.freeze([
  ...P07_036_TABLES,
  ...P07_037_RESTORE_INVENTORY,
] as const);

export interface ClientFileRestoreReport {
  readonly profile: typeof P07_037_RESTORE_PROFILE;
  readonly head: typeof P07_037_HEAD;
  readonly ledgerHeadSeq: number;
  readonly ledgerHeadHash: string;
  readonly reconciledDeletions: number;
  readonly drainedGrants: number;
  readonly revocationWatermark: number;
}

export function assertReviewed037Profile(schemaVersion: string): typeof P07_037_RESTORE_PROFILE;
export function assertReviewed037Profile(client: PoolClient): Promise<typeof P07_037_RESTORE_PROFILE>;
export function assertReviewed037Profile(
  schemaVersionOrClient: string | PoolClient,
): typeof P07_037_RESTORE_PROFILE | Promise<typeof P07_037_RESTORE_PROFILE> {
  if (typeof schemaVersionOrClient === 'string') {
    if (schemaVersionOrClient !== P07_037_HEAD) {
      throw new Error(`Unreviewed 037 schema profile: ${schemaVersionOrClient}`);
    }
    return P07_037_RESTORE_PROFILE;
  }
  return schemaVersionOrClient.query<{ relname: string }>(`
    SELECT c.relname
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'foundation'
       AND c.relname = ANY($1::text[])`,
  [P07_04_RESTORE_INVENTORY]).then(({ rows }) => {
    if (rows.length !== P07_04_RESTORE_INVENTORY.length) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    return P07_037_RESTORE_PROFILE;
  });
}

/**
 * One verified post-snapshot deletion event of the merged `client-files` history (§2.4, §5(3)).
 *
 * The record shape is declared HERE, in an `R` module, so the `T` composition implements
 * exactly the contract this procedure consumes — and no `R` module ever imports the
 * witness subtree (`docs/P07-STORE-CONTRACT.md` §7.2).
 */
export interface WitnessClientFileDeletion {
  readonly seq: number;
  readonly hash: string;
  readonly eventId: string;
  readonly intentId: string;
}

/**
 * The verified merged client-file ledger of the `1..MAX(G_db, G_manifest)` chain (§5(3)).
 *
 * `attestedAfterRestore` is `true` only when the WHOLE merged chain was read and its
 * `seq`/`previousHash` continuity verified, so a caller can never mistake a successful
 * listing of objects for an applied deletion history.
 */
export interface WitnessClientFileHistory {
  readonly events: readonly WitnessClientFileDeletion[];
  readonly headSeq: number;
  readonly headHash: string;
  readonly attestedAfterRestore: boolean;
}

/**
 * The verified merged history a recovery procedure must APPLY (§5(3)).
 *
 * Reading the generation list (`chain()`) or the object list (`contour()`) proves neither
 * that the history is complete nor that anything was applied, so the procedure consumes
 * this already chain-verified view instead.
 */
export interface WitnessMergedHistory {
  readonly revocationJournal: RevocationJournalPort;
  readonly clientFileHistory: WitnessClientFileHistory;
}

interface DeletionTarget {
  readonly intentId: string;
  readonly deleteState: string;
  readonly ledgerSeq: number | null;
  readonly ledgerHash: string | null;
  readonly ledgerEventId: string | null;
  readonly objects: readonly { readonly storage_bucket: string; readonly object_key: string }[];
}

/** A `sha256` digest as it is written by the witness codec: lowercase hex, never a prefix. */
const HEX_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The deletion history the restore applies: the UNION of the local ledger and the verified
 * merged cloud contour (§5(3)).
 *
 * Neither source alone is complete — a deletion committed while the database was rolled back
 * exists only in the cloud, while the newest local event may not have been published yet. A
 * `seq` both sides know with DIFFERENT content, or a gap in `1..head`, is a closed refusal: an
 * ambiguous deletion history can silently keep an object that must be erased.
 */
function mergeDeletionHistory(
  local: readonly WitnessClientFileDeletion[],
  cloud: WitnessClientFileHistory | undefined,
): readonly WitnessClientFileDeletion[] {
  const bySeq = new Map<number, WitnessClientFileDeletion>();
  const take = (event: WitnessClientFileDeletion): void => {
    if (!Number.isSafeInteger(event.seq) || event.seq < 1 || !HEX_DIGEST.test(event.hash)
      || event.eventId.length === 0 || event.intentId.length === 0) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    const existing = bySeq.get(event.seq);
    if (existing === undefined) { bySeq.set(event.seq, event); return; }
    if (existing.hash !== event.hash || existing.eventId !== event.eventId
      || existing.intentId !== event.intentId) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
  };
  for (const event of local) { take(event); }
  if (cloud !== undefined) {
    // A cloud chain that did not verify cannot contribute to the applied history at all.
    if (!cloud.attestedAfterRestore) { return deny('DEPENDENCY_UNAVAILABLE'); }
    const head = cloud.events.at(-1);
    if (cloud.headSeq !== (head?.seq ?? 0) || cloud.headHash !== (head?.hash ?? '')) {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    for (const event of cloud.events) { take(event); }
  }
  const merged = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
  for (let index = 0; index < merged.length; index += 1) {
    if (merged[index]?.seq !== index + 1) { return deny('DEPENDENCY_UNAVAILABLE'); }
  }
  return Object.freeze(merged);
}

async function collectPostSnapshotDeletionTargets(
  client: PoolClient,
  ledgerHeadSeq: number,
  externalEvents: readonly { readonly seq: number; readonly hash: string; readonly eventId: string; readonly intentId: string }[],
): Promise<DeletionTarget[]> {
  const byIntent = new Map<string, { seq: number; hash: string; eventId: string }>();
  for (const ev of externalEvents) {
    byIntent.set(ev.intentId, { seq: ev.seq, hash: ev.hash, eventId: ev.eventId });
  }
  const externalIntentIds = [...byIntent.keys()];

  const { rows: pending } = await client.query<{
    intent_id: string;
    delete_state: string;
  }>(`
    SELECT intent_id, delete_state
      FROM foundation.client_file_privacy_controls
     WHERE intent_id = ANY($2::uuid[])
        OR (
          delete_state IN ('LEDGERED', 'VERIFY_PENDING', 'CONFIRMED_ABSENT')
          AND (ledger_seq IS NULL OR ledger_seq <= $1)
        )
        OR (
          delete_state = 'PENDING_LEDGER'
          AND ledger_seq IS NOT NULL
          AND ledger_seq <= $1
        )`,
  [ledgerHeadSeq, externalIntentIds]);

  const targets: DeletionTarget[] = [];
  for (const row of pending) {
    const { rows: items } = await client.query<{ storage_bucket: string; object_key: string }>(`
      SELECT storage_bucket, object_key
        FROM foundation.client_file_delete_items
       WHERE intent_id = $1::uuid
      UNION
      SELECT storage_bucket, object_key
        FROM foundation.client_file_attempts
       WHERE intent_id = $1::uuid AND state <> 'DELETED'
      UNION
      SELECT storage_bucket, object_key
        FROM foundation.client_file_quarantine_objects
       WHERE intent_id = $1::uuid AND state <> 'DELETED'
      UNION
      SELECT storage_bucket, object_key
        FROM foundation.client_file_sanitized
       WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
    [row.intent_id]);

    const ext = byIntent.get(row.intent_id);
    targets.push({
      intentId: row.intent_id,
      deleteState: row.delete_state,
      ledgerSeq: ext?.seq ?? null,
      ledgerHash: ext?.hash ?? null,
      ledgerEventId: ext?.eventId ?? null,
      objects: items,
    });
  }
  return targets;
}

async function commitPostSnapshotLedgerDeletions(
  client: PoolClient,
  targets: readonly DeletionTarget[],
): Promise<number> {
  let reconciled = 0;
  for (const target of targets) {
    const { rows: [locked] } = await client.query<{ delete_state: string }>(`
      SELECT delete_state
        FROM foundation.client_file_privacy_controls
       WHERE intent_id = $1::uuid
       FOR UPDATE`,
    [target.intentId]);
    if (!locked) { continue; }

    let currentState = locked.delete_state;
    if (currentState === 'OPEN') {
      await client.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'PENDING_LEDGER',
               delete_event_id = coalesce(delete_event_id, $2::uuid),
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'OPEN'`,
      [target.intentId, target.ledgerEventId]);
      currentState = 'PENDING_LEDGER';
    }
    if (currentState === 'PENDING_LEDGER') {
      await client.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'LEDGERED',
               ledger_seq = coalesce(ledger_seq, $2),
               ledger_hash = coalesce(ledger_hash, $3),
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'PENDING_LEDGER'`,
      [target.intentId, target.ledgerSeq, target.ledgerHash]);
      currentState = 'LEDGERED';
    }
    if (currentState === 'LEDGERED') {
      await client.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'VERIFY_PENDING',
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'LEDGERED'`,
      [target.intentId]);
      currentState = 'VERIFY_PENDING';
    }
    if (currentState === 'VERIFY_PENDING') {
      await client.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'CONFIRMED_ABSENT',
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'VERIFY_PENDING'`,
      [target.intentId]);
    }

    await client.query(`
      UPDATE foundation.client_file_attempts
         SET state = 'DELETED', deleted_at = coalesce(deleted_at, clock_timestamp())
       WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
    [target.intentId]);
    await client.query(`
      UPDATE foundation.client_file_quarantine_objects
         SET state = 'DELETED', deleted_at = coalesce(deleted_at, clock_timestamp())
       WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
    [target.intentId]);
    await client.query(`
      UPDATE foundation.client_file_sanitized
         SET state = 'DELETED', deleted_at = coalesce(deleted_at, clock_timestamp())
       WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
    [target.intentId]);
    await client.query(`
      UPDATE foundation.request_client_files
         SET state = 'ERASED', erased_at = coalesce(erased_at, clock_timestamp())
       WHERE intent_id = $1::uuid AND state = 'DETACHED'`,
    [target.intentId]);
    await client.query(`
      UPDATE foundation.client_file_intents
         SET state = 'EXPIRED', closed_at = coalesce(closed_at, clock_timestamp())
       WHERE id = $1::uuid AND state NOT IN ('READY', 'REJECTED', 'EXPIRED', 'CANCELLED')`,
    [target.intentId]);

    reconciled += 1;
  }
  return reconciled;
}

export async function verifyAndRestore037Cutover(
  pool: Pick<Pool, 'connect'>,
  ports: {
    readonly ledger: ClientFileLedgerPort;
    readonly storage: ClientFileStoragePort;
    readonly journal: RevocationJournalPort;
    readonly gate: RevocationRuntimeGate;
    readonly currentRuntimeEpoch: number;
    /**
     * P07-STORE (§5(3)): the merged cloud history `1..MAX(G_db, G_manifest)`.
     *
     * Validated BEFORE the local ledger is trusted: a snapshot with no `043` tables has no
     * local client-file ledger, so the authoritative deletion history is the signed manifest.
     * A failure is `DEPENDENCY_UNAVAILABLE`, never an empty history.
     */
    readonly witness?: {
      chain(): Promise<unknown>;
      contour(contour: 'revocation' | 'client-files' | 'file-ledger' | 'file-floor'): Promise<readonly unknown[]>;
      /**
       * The VERIFIED merged history this procedure must APPLY.
       *
       * A witness that cannot hand it over is refused instead of falling back to the local
       * ledger, because that fallback would silently drop every post-snapshot deletion the
       * rollback lost — the exact failure §5(3) forbids.
       */
      mergedHistory?(): Promise<WitnessMergedHistory>;
    };
  },
): Promise<ClientFileRestoreReport> {
  // 0. P07-STORE (§5(3)): the merged cloud history is VALIDATED and READ before any local
  // state is trusted, and it is APPLIED below. A successful read of the generation list or of
  // the contour objects is never accepted as proof that post-snapshot events were applied.
  const witnessPort = ports.witness;
  let merged: WitnessMergedHistory | undefined;
  let witnessChain: (() => Promise<unknown>) | undefined;
  if (witnessPort !== undefined) {
    try {
      await witnessPort.chain();
      merged = await witnessPort.mergedHistory?.();
    } catch { return deny('DEPENDENCY_UNAVAILABLE'); }
    if (merged === undefined) { return deny('DEPENDENCY_UNAVAILABLE'); }
    witnessChain = () => witnessPort.chain();
  }
  // 1. Verify external FileLedger availability & continuity BEFORE opening reads (§11).
  const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!head.attestedAfterRestore) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
  const lineage = await ports.ledger.verifyLineage().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!lineage.continuous || lineage.headSeq !== head.headSeq || lineage.headHash !== head.headHash) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
  const localEvents = await ports.ledger.readDeletionEvents(lineage.headSeq).catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  // §5(3): the applied deletion history is the UNION of the local ledger and the verified
  // merged cloud contour — the deletions committed while the database was rolled back exist
  // only in the cloud, and the local ledger alone would silently keep those objects.
  const externalEvents = mergeDeletionHistory(localEvents, merged?.clientFileHistory);
  const externalHeadSeq = externalEvents.at(-1)?.seq ?? lineage.headSeq;

  // 2. Reconcile RevocationJournal with deferReady: true so LIVE -> DETACHED runs while runtime_ready = false.
  // P07-STORE (§5(3)): the verified merged journal is replayed too, so the post-snapshot
  // revocations of EVERY generation are applied and not merely validated. The snapshot under
  // restore may be `S0..S3` and have no `043` tables, which is exactly why the authority comes
  // from the signed manifest rather than from local state.
  const reconciler = new RevocationReconciler();
  const mergedJournal = merged?.revocationJournal;
  const revReport = await reconciler.reconcile(pool, ports.journal, ports.gate,
    witnessChain === undefined || mergedJournal === undefined
      ? { deferReady: true }
      : { deferReady: true, witness: { chain: witnessChain, journal: () => Promise.resolve(mergedJournal) } });

  // 3. Preliminary tx: verify reviewed 037 profile & collect deletion targets BEFORE opening gate.
  const preTx = await pool.connect();
  let targets: DeletionTarget[];
  try {
    await preTx.query('BEGIN');
    await preTx.query('SET LOCAL synchronous_commit = on');
    await assertReviewed037Profile(preTx);
    targets = await collectPostSnapshotDeletionTargets(preTx, externalHeadSeq, externalEvents);
    await preTx.query('COMMIT');
  } catch (error) {
    await preTx.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    preTx.release();
  }

  // 4. Delete S3 objects OUTSIDE DB transaction and verify absence.
  for (const target of targets) {
    for (const item of target.objects) {
      if (await ports.storage.objectExists(item.storage_bucket, item.object_key)) {
        await ports.storage.deleteObject(item.storage_bucket, item.object_key);
      }
      if (await ports.storage.objectExists(item.storage_bucket, item.object_key)) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
    }
  }

  // 5. Commit post-snapshot ledger deletions and drain prior-epoch grants.
  const tx = await pool.connect();
  let reconciledDeletions: number;
  let drainedGrants: number;
  try {
    await tx.query('BEGIN');
    await tx.query('SET LOCAL synchronous_commit = on');
    await tx.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);
    reconciledDeletions = await commitPostSnapshotLedgerDeletions(tx, targets);
    drainedGrants = await drainPriorEpochClientGrants(tx, ports.currentRuntimeEpoch);
    await tx.query('COMMIT');
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    tx.release();
  }

  // 6. Finalize runtime_ready = true & gate.markReady ONLY after step 5 commits (§11).
  await revReport.finalizeReady();

  return {
    profile: P07_037_RESTORE_PROFILE,
    head: P07_037_HEAD,
    // The head of the APPLIED (merged) deletion history, not just the local ledger: a report
    // naming a lower floor than the history that was actually replayed would understate it.
    ledgerHeadSeq: externalHeadSeq,
    ledgerHeadHash: externalEvents.at(-1)?.hash ?? lineage.headHash,
    reconciledDeletions,
    drainedGrants,
    revocationWatermark: revReport.watermark,
  };
}
