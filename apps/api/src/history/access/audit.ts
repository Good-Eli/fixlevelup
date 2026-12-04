/**
 * P07-04 · Synchronous separate-connection audit writer (docs/P07-04-CONTRACT.md §6.4, §5.4).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { deny } from '../../requests/intake/errors.js';

export interface HistoryAuditPort {
  record(operation: string, correlationId: string, details: Readonly<Record<string, unknown>>): Promise<string>;
}

/**
 * Inserts an audit row inside an existing `synchronous_commit = on` transaction
 * for transactional command receipts, rolling back and failing closed with
 * `DEPENDENCY_UNAVAILABLE` if the insert fails.
 */
export async function recordAuditInTx(
  client: PoolClient,
  operation: string,
  correlationId: string,
  details: Readonly<Record<string, unknown>>,
): Promise<string> {
  const auditId = randomUUID();
  try {
    await client.query(
      `INSERT INTO foundation.audit_logs(id, operation, correlation_id, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [auditId, operation, correlationId, JSON.stringify(details)],
    );
    return auditId;
  } catch {
    return deny('DEPENDENCY_UNAVAILABLE');
  }
}

/**
 * Commits an audit row on a distinct connection with `synchronous_commit = on`
 * before any PII ciphertext is decrypted or any visibility mutation is written.
 */
export function createHistoryAudit(pool: Pick<Pool, 'connect'>): HistoryAuditPort {
  return {
    async record(operation, correlationId, details) {
      const client = await pool.connect().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
      let discard = false;
      const auditId = randomUUID();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL synchronous_commit = on');
        await client.query(
          `INSERT INTO foundation.audit_logs(id, operation, correlation_id, details)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [auditId, operation, correlationId, JSON.stringify(details)],
        );
        discard = true;
        if ((await client.query('COMMIT')).command !== 'COMMIT') {
          return deny('DEPENDENCY_UNAVAILABLE');
        }
        discard = false;
        return auditId;
      } catch {
        if (!discard) {
          try { await client.query('ROLLBACK'); } catch { discard = true; }
        }
        return deny('DEPENDENCY_UNAVAILABLE');
      } finally {
        client.release(discard);
      }
    },
  };
}
