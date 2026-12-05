/**
 * P07-04c · C-branch retention & deletion scheduler (`runClientFileRetentionPass`)
 * (docs/P07-04C-CONTRACT.md §8, Q04c-1, Q04c-2).
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { lockIdentityKeys } from '../../requests/identity/continuation.js';
import { recordAuditInTx } from '../../history/access/audit.js';
import type { ClientFilesServicePorts } from './types.js';

export interface ClientFileRetentionReport {
  readonly processedIntents: number;
  readonly deletedObjects: number;
}

/**
 * Deletes bytes and marks `CONFIRMED_ABSENT` / `ERASED` for C-branch intents that
 * are eligible for deletion:
 * - unattached expired/cancelled/rejected intents (`expires_at <= now` or terminal), OR
 * - attached files transitioned to `request_client_files.state = 'DETACHED'`,
 * ALWAYS blocked if any `request_client_files` row for that intent has `state = 'LIVE'`
 * or if any unsettled `client_file_access_grants` remains open (`settled_at IS NULL`).
 */
export async function runClientFileRetentionPass(
  pool: Pick<Pool, 'connect'>,
  ports: Pick<ClientFilesServicePorts, 'storage' | 'ledger'>,
  limit = 100,
): Promise<ClientFileRetentionReport> {
  const head = await ports.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
  if (!head.attestedAfterRestore) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }

  const batchLimit = Math.max(1, Math.min(limit, 500));
  const scanClient = await pool.connect();
  let candidateIntentIds: string[];
  try {
    const { rows } = await scanClient.query<{ intent_id: string }>(`
      SELECT i.id AS intent_id
        FROM foundation.client_file_intents i
        JOIN foundation.client_file_privacy_controls pc ON pc.intent_id = i.id
       WHERE pc.delete_state IN ('OPEN','PENDING_LEDGER','LEDGERED','VERIFY_PENDING')
         AND NOT EXISTS (
           SELECT 1 FROM foundation.request_client_files rcf
            WHERE rcf.intent_id = i.id AND rcf.state = 'LIVE'
         )
         AND (
           pc.delete_state <> 'OPEN'
           OR i.state IN ('REJECTED','EXPIRED','CANCELLED')
           OR i.expires_at <= clock_timestamp()
           OR EXISTS (
             SELECT 1 FROM foundation.request_client_files rcf
              WHERE rcf.intent_id = i.id AND rcf.state = 'DETACHED'
           )
         )
       ORDER BY i.created_at ASC, i.id ASC
       LIMIT $1`,
    [batchLimit]);
    candidateIntentIds = rows.map((r) => r.intent_id);
  } finally {
    scanClient.release();
  }

  let processedIntents = 0;
  let deletedObjects = 0;

  for (const intentId of candidateIntentIds) {
    let eventId: string = randomUUID();
    const client = await pool.connect();
    let deleteTargets: {
      attemptKind: 'RAW' | 'SANITIZED';
      attemptId: string;
      bucket: string;
      objectKey: string;
    }[] = [];
    let existingLedger: { readonly seq: number; readonly hash: string } | null = null;
    let shouldSkip = false;

    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit = on');
      await client.query(`SELECT epoch FROM foundation.file_runtime_epochs FOR SHARE`);

      // Step 5: non-locking read of owner_identity_id -> lockIdentityKeys BEFORE Step 9 row locks.
      const { rows: [preIntent] } = await client.query<{ owner_identity_id: string }>(`
        SELECT owner_identity_id FROM foundation.client_file_intents WHERE id = $1::uuid`,
      [intentId]);
      if (!preIntent) {
        await client.query('COMMIT');
        continue;
      }
      await lockIdentityKeys(client, [preIntent.owner_identity_id]);

      // Step 9: lock client_file_intents FOR UPDATE BEFORE client_file_privacy_controls FOR UPDATE.
      const { rows: [intent] } = await client.query<{
        id: string;
        owner_identity_id: string;
        state: string;
        expired: boolean;
      }>(`
        SELECT id, owner_identity_id, state, (expires_at <= clock_timestamp()) AS expired
          FROM foundation.client_file_intents
         WHERE id = $1::uuid
         FOR UPDATE`,
      [intentId]);
      if (!intent || intent.owner_identity_id !== preIntent.owner_identity_id) {
        await client.query('ROLLBACK');
        continue;
      }

      const { rows: [pc] } = await client.query<{
        delete_state: string;
        delete_event_id: string | null;
        ledger_seq: string | null;
        ledger_hash: string | null;
      }>(`
        SELECT delete_state, delete_event_id::text, ledger_seq::text, ledger_hash
          FROM foundation.client_file_privacy_controls
         WHERE intent_id = $1::uuid
         FOR UPDATE`,
      [intent.id]);
      if (!pc || pc.delete_state === 'CONFIRMED_ABSENT') {
        await client.query('COMMIT');
        continue;
      }

      if (pc.delete_state === 'OPEN') {
        // Sweep expired unsettled grants before checking active-grant guard.
        await client.query(`
          UPDATE foundation.client_file_access_grants g
             SET settled_at = clock_timestamp(),
                 settle_reason = CASE WHEN g.fenced_at IS NOT NULL THEN 'FENCED_ACK' ELSE 'CLOSED' END
            FROM foundation.client_file_publications p
           WHERE p.file_id = g.file_id
             AND p.intent_id = $1::uuid
             AND g.settled_at IS NULL
             AND g.expires_at <= clock_timestamp()`,
        [intent.id]);

        // Check zero LIVE attachments and zero unsettled read grants.
        const { rows: [guards] } = await client.query<{ has_live: boolean; has_open_grants: boolean }>(`
          SELECT EXISTS (
                   SELECT 1 FROM foundation.request_client_files rcf
                    WHERE rcf.intent_id = $1::uuid AND rcf.state = 'LIVE'
                 ) AS has_live,
                 EXISTS (
                   SELECT 1 FROM foundation.client_file_access_grants g
                    JOIN foundation.client_file_publications p ON p.file_id = g.file_id
                   WHERE p.intent_id = $1::uuid AND g.settled_at IS NULL
                 ) AS has_open_grants`,
        [intent.id]);
        if (guards?.has_live || guards?.has_open_grants) {
          shouldSkip = true;
          await client.query('COMMIT');
        } else {
          if (intent.expired && !['READY', 'REJECTED', 'EXPIRED', 'CANCELLED'].includes(intent.state)) {
            await client.query(`
              UPDATE foundation.client_file_intents
                 SET state = 'EXPIRED', closed_at = clock_timestamp()
               WHERE id = $1::uuid`,
            [intent.id]);
          }

          // Collect RAW & SANITIZED objects for deletion.
          const { rows: rawRows } = await client.query<{ id: string; storage_bucket: string; object_key: string }>(`
            SELECT id, storage_bucket, object_key
              FROM foundation.client_file_attempts
             WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
          [intent.id]);
          const { rows: sanRows } = await client.query<{ id: string; storage_bucket: string; object_key: string }>(`
            SELECT id, storage_bucket, object_key
              FROM foundation.client_file_sanitized
             WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
          [intent.id]);

          deleteTargets = [
            ...rawRows.map((r) => ({
              attemptKind: 'RAW' as const,
              attemptId: r.id,
              bucket: r.storage_bucket,
              objectKey: r.object_key,
            })),
            ...sanRows.map((s) => ({
              attemptKind: 'SANITIZED' as const,
              attemptId: s.id,
              bucket: s.storage_bucket,
              objectKey: s.object_key,
            })),
          ];

          await client.query(`
            UPDATE foundation.client_file_privacy_controls
               SET delete_state = 'PENDING_LEDGER',
                   delete_event_id = $2::uuid,
                   updated_at = clock_timestamp()
             WHERE intent_id = $1::uuid`,
          [intent.id, eventId]);

          for (const item of deleteTargets) {
            await client.query(`
              INSERT INTO foundation.client_file_delete_items
                (event_id, intent_id, attempt_kind, attempt_id, storage_bucket, object_key, write_proof)
              VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, 'VERIFIED_SETTLED')`,
            [eventId, intent.id, item.attemptKind, item.attemptId, item.bucket, item.objectKey]);
          }

          await client.query('COMMIT');
        }
      } else {
        eventId = pc.delete_event_id ?? eventId;
        if (pc.ledger_seq !== null && pc.ledger_hash !== null) {
          existingLedger = { seq: Number(pc.ledger_seq), hash: pc.ledger_hash };
        }
        const { rows: recordedItems } = await client.query<{
          attempt_kind: 'RAW' | 'SANITIZED';
          attempt_id: string;
          storage_bucket: string;
          object_key: string;
        }>(`
          SELECT attempt_kind, attempt_id, storage_bucket, object_key
            FROM foundation.client_file_delete_items
           WHERE intent_id = $1::uuid`,
        [intent.id]);
        deleteTargets = recordedItems.map((r) => ({
          attemptKind: r.attempt_kind,
          attemptId: r.attempt_id,
          bucket: r.storage_bucket,
          objectKey: r.object_key,
        }));
        await client.query('COMMIT');
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    if (shouldSkip) {
      continue;
    }

    // Append deletion event to external FileLedger (if not yet ledgered) & delete physical objects from S3.
    //
    // §2.1(54–55): the witness-aware `ClientFileLedgerPort` refuses with its own closed error type
    // (`CloudWitnessOperationError`/`DurableStoreError`), and a bare propagation of it reaches the
    // HTTP layer as `500 INTERNAL_ERROR`. A ledger append that cannot be confirmed is a dependency
    // outage — the deletion must stay unconfirmed and retryable — so it is mapped onto the closed
    // `DEPENDENCY_UNAVAILABLE` the problem filters turn into `503 NOT_READY`.
    let ledgerEntry: { readonly seq: number; readonly hash: string };
    try {
      ledgerEntry = existingLedger ?? await ports.ledger.appendDeletionEvent({
        eventId,
        intentId,
        items: deleteTargets.map((t) => ({
          attemptKind: t.attemptKind,
          attemptId: t.attemptId,
          objectKey: t.objectKey,
        })),
      });
    } catch (error) {
      if (error instanceof RequestFailure) { throw error; }
      return deny('DEPENDENCY_UNAVAILABLE');
    }

    for (const item of deleteTargets) {
      if (await ports.storage.objectExists(item.bucket, item.objectKey)) {
        await ports.storage.deleteObject(item.bucket, item.objectKey);
        deletedObjects += 1;
      }
      if (await ports.storage.objectExists(item.bucket, item.objectKey)) {
        return deny('DEPENDENCY_UNAVAILABLE');
      }
    }

    // Confirm absence in DB.
    const confirmClient = await pool.connect();
    try {
      await confirmClient.query('BEGIN');
      await confirmClient.query('SET LOCAL synchronous_commit = on');

      await confirmClient.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'LEDGERED',
               ledger_seq = $2,
               ledger_hash = $3,
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'PENDING_LEDGER'`,
      [intentId, ledgerEntry.seq, ledgerEntry.hash]);

      await confirmClient.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'VERIFY_PENDING',
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'LEDGERED'`,
      [intentId]);

      await confirmClient.query(`
        UPDATE foundation.client_file_privacy_controls
           SET delete_state = 'CONFIRMED_ABSENT',
               updated_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND delete_state = 'VERIFY_PENDING'`,
      [intentId]);

      await confirmClient.query(`
        UPDATE foundation.client_file_attempts
           SET state = 'DELETED', deleted_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
      [intentId]);

      await confirmClient.query(`
        UPDATE foundation.client_file_quarantine_objects
           SET state = 'DELETED', deleted_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
      [intentId]);

      await confirmClient.query(`
        UPDATE foundation.client_file_sanitized
           SET state = 'DELETED', deleted_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND state <> 'DELETED'`,
      [intentId]);

      await confirmClient.query(`
        UPDATE foundation.request_client_files
           SET state = 'ERASED', erased_at = clock_timestamp()
         WHERE intent_id = $1::uuid AND state = 'DETACHED'`,
      [intentId]);

      await recordAuditInTx(confirmClient, 'P07_CLIENT_FILE_RETENTION_DELETED', eventId, {
        intentId,
        deletedCount: deleteTargets.length,
        ledgerSeq: ledgerEntry.seq,
      });

      await confirmClient.query('COMMIT');
      processedIntents += 1;
    } catch (error) {
      await confirmClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      confirmClient.release();
    }
  }

  return { processedIntents, deletedObjects };
}
