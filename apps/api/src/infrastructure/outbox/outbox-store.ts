import type { PoolClient } from 'pg';
import type { DatabaseConfig } from '../database/runtime-database.js';
import { admittedPool } from '../admission/pool-guard.js';
import type { GuardedPool } from '../admission/pool-guard.js';
import type { ProcessAuthorization } from '../admission/process-admission.js';

export interface OutboxLease {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly payload: unknown;
  readonly owner: string;
  readonly generation: bigint;
  readonly attemptCount: number;
}
/**
 * `DEFER` (P07-06 §4.4 п.7, M2) is the NON-terminal pause of a delivery whose channel is in
 * `maintenance`: the row returns to `PENDING` with a later `next_attempt_at`, the increment of
 * `attempt_count` made by `claim()` is rolled back (a pause must never spend the
 * `OUTBOX_MAX_ATTEMPTS` budget) and `last_error_code` is left untouched.
 */
export type LeaseFinish = 'KEEP' | 'COMPLETE' | 'RETRY' | 'DEFER';

/** The default pause of a deferred delivery (P07-06 §4.4 п.7). */
export const OUTBOX_DEFER_DELAY_MS = 60_000;

interface ClaimedRow {
  id: string; event_id: string; event_type: string; payload: unknown;
  lease_owner: string | null; lease_generation: string; attempt_count: number; status: string;
}

export const OUTBOX_MAX_ATTEMPTS = 3;

/** P07-ADAPTER-CORE §5.2 п.3: the upper bound of an adapter `429 retry_after` hint. */
export const OUTBOX_MAX_RETRY_AFTER_MS = 300_000;

const COMPLETE_SQL = `UPDATE foundation.outbox_events
  SET status='EXPANDED',lease_owner=NULL,lease_expires_at=NULL,last_error_code=NULL
  WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3
    AND lease_expires_at>clock_timestamp()`;

// P07-ADAPTER-CORE §5.2 п.3: `$5` is the adapter `429 retry_after` hint in milliseconds,
// already clamped to `[0, OUTBOX_MAX_RETRY_AFTER_MS]` by `retryAfterOf`. `GREATEST` keeps the
// exponential default backoff as the floor, so a missing hint reproduces the old behaviour:
// delay = max(defaultBackoffMs, min(retryAfterMs ?? 0, 300_000)).
const RETRY_SQL = `UPDATE foundation.outbox_events SET
  status=CASE WHEN attempt_count >= $4 THEN 'FAILED' ELSE 'PENDING' END,
  last_error_code=CASE WHEN attempt_count >= $4 THEN 'ATTEMPTS_EXHAUSTED' ELSE 'HANDLER_FAILED' END,
  next_attempt_at=clock_timestamp()+GREATEST(LEAST(30000,power(2,LEAST(attempt_count-1,5))*1000)::int,$5::int)*interval '1 millisecond',
  lease_owner=NULL,lease_expires_at=NULL
  WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3
    AND lease_expires_at>clock_timestamp()`;

// Fenced like COMPLETE/RETRY. `GREATEST(0, attempt_count - 1)` undoes the claim() increment so
// any number of maintenance pauses never reaches ATTEMPTS_EXHAUSTED; last_error_code is kept.
const DEFER_SQL = `UPDATE foundation.outbox_events SET
  status='PENDING',
  attempt_count=GREATEST(0,attempt_count-1),
  next_attempt_at=clock_timestamp()+($4::int*interval '1 millisecond'),
  lease_owner=NULL,lease_expires_at=NULL
  WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3
    AND lease_expires_at>clock_timestamp()`;

function deferDelayOf(value: number | undefined): number {
  const delay = value ?? OUTBOX_DEFER_DELAY_MS;
  if (!Number.isSafeInteger(delay) || delay < 0 || delay > 86_400_000) {
    throw new Error('Invalid outbox defer delay');
  }
  return delay;
}

/** Clamps the adapter `429 retry_after` hint to `[0, OUTBOX_MAX_RETRY_AFTER_MS]`; a missing or
 * unusable hint becomes `0`, which leaves the exponential default backoff untouched in SQL. */
function retryAfterOf(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) { return 0; }
  return Math.min(Math.floor(value), OUTBOX_MAX_RETRY_AFTER_MS);
}

/** Technical queue persistence. No transport calls or arbitrary error strings. */
export class OutboxStore {
  private readonly pool: GuardedPool;
  private closing = false;

  constructor(config: DatabaseConfig, authorization: ProcessAuthorization, kind: 'WORKER' | 'TEST' = 'WORKER') {
    // P05-01 §7: this pool is admitted per checkout by the launch gate.
    this.pool = admittedPool({ authorization, kind }, config, { max: 2, connectionTimeoutMillis: 1000,
      query_timeout: 2000, statement_timeout: 1000, idleTimeoutMillis: 1000,
      options: '-c lock_timeout=1000', application_name: 'fixlevelup-outbox-runtime' });
    this.pool.on('error', () => { /* driver errors may contain credentials */ });
  }

  async claim(owner: string, eventTypes: readonly string[], leaseMs = 30_000): Promise<OutboxLease | undefined> {
    if (this.closing || eventTypes.length === 0) { return undefined; }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(owner) || !Number.isInteger(leaseMs) || leaseMs < 100 || leaseMs > 300_000
      || eventTypes.length > 64 || eventTypes.some((type) => type.length === 0 || type.length > 64 || type.includes('\0'))) {
      throw new Error('Invalid technical outbox claim configuration');
    }
    // The row lock and ownership update are one statement/transaction. PostgreSQL
    // time is authoritative, including expiry after a stalled or crashed worker.
    const result = await this.pool.query<ClaimedRow>(`
      WITH candidate AS (
        SELECT id FROM foundation.outbox_events
        WHERE status='PENDING' AND event_type=ANY($2::text[])
          AND next_attempt_at<=clock_timestamp()
          AND (lease_expires_at IS NULL OR lease_expires_at<=clock_timestamp())
        ORDER BY next_attempt_at,created_at,id FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE foundation.outbox_events e SET
        status=CASE WHEN attempt_count >= $4 THEN 'FAILED' ELSE 'PENDING' END,
        lease_owner=CASE WHEN attempt_count >= $4 THEN NULL ELSE $1::uuid END,
        lease_expires_at=CASE WHEN attempt_count >= $4 THEN NULL ELSE clock_timestamp()+$3::int*interval '1 millisecond' END,
        lease_generation=lease_generation+CASE WHEN attempt_count >= $4 THEN 0 ELSE 1 END,
        attempt_count=attempt_count+CASE WHEN attempt_count >= $4 THEN 0 ELSE 1 END,
        last_error_code=CASE WHEN attempt_count >= $4 THEN 'ATTEMPTS_EXHAUSTED' ELSE last_error_code END
      FROM candidate c WHERE e.id=c.id RETURNING e.*`, [owner, [...eventTypes], leaseMs, OUTBOX_MAX_ATTEMPTS]);
    const row = result.rows[0];
    if (!row || row.status !== 'PENDING' || !row.lease_owner) { return undefined; }
    return { id: row.id, eventId: row.event_id, eventType: row.event_type, payload: row.payload,
      owner: row.lease_owner, generation: BigInt(row.lease_generation), attemptCount: row.attempt_count };
  }

  async complete(lease: OutboxLease): Promise<boolean> {
    return this.fencedUpdate(lease, COMPLETE_SQL);
  }

  async retry(lease: OutboxLease, retryAfterMs?: number | null): Promise<boolean> {
    return this.fencedUpdate(lease, RETRY_SQL, [OUTBOX_MAX_ATTEMPTS, retryAfterOf(retryAfterMs)]);
  }

  async withLease<T>(
    lease: OutboxLease,
    work: (client: PoolClient) => Promise<{
      finish: LeaseFinish; value: T; deferDelayMs?: number; retryAfterMs?: number | null;
    }>,
    options?: { readonly minRemainingMs?: number },
  ): Promise<{ owned: boolean; value?: T; leaseRemainingMs?: number; measuredAtMs?: number; deferred?: boolean }> {
    if (this.closing) { return { owned: false }; }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const keys = [lease.id, lease.owner, lease.generation.toString()];
      const locked = await client.query(
        "SELECT id FROM foundation.outbox_events WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3 FOR UPDATE",
        keys,
      );
      const aliveRes = await client.query<{ alive: boolean }>(
        'SELECT (lease_expires_at > clock_timestamp()) AS alive FROM foundation.outbox_events WHERE id=$1',
        [lease.id],
      );
      const aliveRow = aliveRes.rows[0];
      if (locked.rowCount !== 1 || !aliveRow?.alive) {
        await client.query('ROLLBACK');
        return { owned: false };
      }
      const { finish, value, deferDelayMs, retryAfterMs } = await work(client);
      if (finish === 'DEFER') {
        const res = await client.query(DEFER_SQL, [...keys, deferDelayOf(deferDelayMs)]);
        if (res.rowCount !== 1) {
          await client.query('ROLLBACK');
          return { owned: false };
        }
        await client.query('COMMIT');
        return { owned: true, value, deferred: true };
      }
      if (finish === 'COMPLETE' || finish === 'RETRY') {
        const res = finish === 'COMPLETE'
          ? await client.query(COMPLETE_SQL, keys)
          : await client.query(RETRY_SQL, [...keys, OUTBOX_MAX_ATTEMPTS, retryAfterOf(retryAfterMs)]);
        if (res.rowCount !== 1) {
          await client.query('ROLLBACK');
          return { owned: false };
        }
        await client.query('COMMIT');
        return { owned: true, value };
      }
      const measuredAtMs = performance.now();
      const remRes = await client.query<{ remaining_ms: number }>(
        `SELECT GREATEST(0, floor(extract(epoch FROM (lease_expires_at - clock_timestamp())) * 1000))::int AS remaining_ms
         FROM foundation.outbox_events
         WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3
           AND lease_expires_at > clock_timestamp() + ($4::int * interval '1 millisecond')`,
        [...keys, options?.minRemainingMs ?? 0],
      );
      if (remRes.rowCount !== 1 || remRes.rows[0] === undefined) {
        await client.query('ROLLBACK');
        return { owned: false };
      }
      await client.query('COMMIT');
      return { owned: true, value, leaseRemainingMs: remRes.rows[0].remaining_ms, measuredAtMs };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async fencedUpdate(lease: OutboxLease, sql: string, extra: readonly number[] = []): Promise<boolean> {
    if (this.closing) { return false; }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const keys = [lease.id, lease.owner, lease.generation.toString()];
      // Lock first, then read the database clock in a separate statement. A
      // predicate evaluated before lock contention must not authorize an expired lease.
      const locked = await client.query(`SELECT id FROM foundation.outbox_events
        WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3 FOR UPDATE`, keys);
      const result = locked.rowCount === 1 ? await client.query(sql, [...keys, ...extra]) : undefined;
      await client.query('COMMIT');
      return result?.rowCount === 1;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async close(): Promise<void> {
    if (this.closing) { return; }
    this.closing = true;
    await this.pool.end();
  }
}
