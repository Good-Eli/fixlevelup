import type { PoolClient } from 'pg';
import { ConfigurationError } from '../../runtime/config.js';

/**
 * Whether the environment that owns this database can still OPEN a draft sealed under
 * `keyId` (docs/P07-03-CONTRACT.md §5/D13: "restore проверяет, что все `key_id`
 * присутствуют в keyring, иначе строка считается нечитаемой и попадает в purge, а не в
 * открытый доступ").
 *
 * It is a PORT and not a keyring: the worker that runs this module owns no crypto
 * material, and only the caller knows which keyring the restored environment will run
 * with. Supplying it is what makes "the window passed" and "nobody can open this draft
 * any more" two observable facts instead of one.
 */
export interface PreliminaryKeyAvailability {
  readonly keyAvailable: (keyId: string) => boolean;
}

/** Recovery inventories contain only the IDs of all accepted payload keys. */
export function loadPreliminaryKeyAvailability(env: NodeJS.ProcessEnv): PreliminaryKeyAvailability | undefined {
  const setting = 'P07_PRELIMINARY_PAYLOAD_KEY_IDS';
  const value = env[setting];
  if (value === undefined) { return undefined; }
  const ids = value.split(',').map((id) => id.trim());
  const accepted = new Set(ids);
  if (ids.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/u.test(id)) || accepted.size !== ids.length) {
    throw new ConfigurationError([setting]);
  }
  return { keyAvailable: (keyId) => accepted.has(keyId) };
}

/** Admitted worker entry shared by the reviewed P07 migration prefixes. */
export async function runPreliminaryMaintenance(db: Pick<PoolClient, 'query'>, limit = 50,
  keys?: PreliminaryKeyAvailability): Promise<void> {
  const { rows: [ports] } = await db.query<{ link: boolean; preliminary: boolean }>(`SELECT
    to_regprocedure('foundation.channel_link_expire(integer)') IS NOT NULL AS link,
    to_regprocedure('foundation.intake_preliminary_maintain(integer)') IS NOT NULL AS preliminary`);
  if (ports?.link) { await db.query('SELECT foundation.channel_link_expire($1)', [limit]); }
  if (!ports?.preliminary) { return; }
  // The reviewed pass first: a draft that is BOTH due and unreadable is erased there,
  // and the quarantine below then finds no payload left to judge.
  await db.query('SELECT foundation.intake_preliminary_maintain($1)', [limit]);
  if (keys !== undefined) { await quarantineUnreadableDrafts(db, limit, keys); }
}

/**
 * A live draft nobody can open must not stay in the queue.
 *
 * The reviewed purge erases only a draft whose window has PASSED (035:
 * `due > clock_timestamp()` returns `false`), and the runtime holds neither `DELETE` on
 * the payload tables nor `UPDATE` of `purge_after`, so erasing a draft that is still
 * inside its window is not this module's to do — that boundary belongs to the migration
 * and is left exactly as reviewed. What must not happen is the state the old pass left
 * behind: an unreadable draft stays `OPEN`, so it is listed, matched and offered to
 * managers while every conversion of it fails. The one transition an OPEN draft has is
 * therefore taken (`OPEN -> EXPIRED`), the reason is journalled in the same shape the
 * SQL `EXPIRE` rows use, and the ordinary TTL pass then erases the payload and the
 * context at `purge_after`.
 *
 * The selection ignores `purge_after` on purpose: it is a statement about the KEYRING,
 * not about time. A caller that cannot answer for the whole keyring must not pass the
 * port at all, because quarantining a readable draft would close a live one.
 *
 * The two writes are ONE statement, so a crash cannot leave a draft closed with no
 * journal row, and a repeated pass finds nothing to close and adds no second row.
 */
async function quarantineUnreadableDrafts(db: Pick<PoolClient, 'query'>, limit: number,
  keys: PreliminaryKeyAvailability): Promise<void> {
  const { rows: sealed } = await db.query<{ key_id: string }>(`SELECT DISTINCT y.key_id
    FROM foundation.intake_preliminary_requests p
    JOIN foundation.intake_preliminary_payloads y ON y.preliminary_id=p.id
    WHERE p.state='OPEN'`);
  const unavailable = sealed.map((row) => row.key_id).filter((keyId) => !keys.keyAvailable(keyId));
  if (unavailable.length === 0) { return; }
  await db.query(`WITH closed AS (
      UPDATE foundation.intake_preliminary_requests r SET state='EXPIRED'
      WHERE r.id IN (SELECT p.id FROM foundation.intake_preliminary_requests p
          JOIN foundation.intake_preliminary_payloads y ON y.preliminary_id=p.id
          WHERE p.state='OPEN' AND y.key_id=ANY($1::varchar[])
          ORDER BY p.purge_after,p.id LIMIT $2 FOR UPDATE OF p SKIP LOCKED)
        AND r.state='OPEN'
      RETURNING r.id),
    expired_codes AS (
      UPDATE foundation.intake_call_codes c SET state='EXPIRED'
      FROM closed
      WHERE c.preliminary_id=closed.id AND c.state='ISSUED')
    INSERT INTO foundation.intake_call_operations
        (id,preliminary_id,operation,actor_scope,actor_id,idempotency_key,key_id,fingerprint,
          outcome,reason)
    SELECT gen_random_uuid(),c.id,'EXPIRE','SYSTEM:worker','retention',c.id,'system-expiry',
      sha256(uuid_send(c.id)),'EXPIRED','PAYLOAD_KEY_UNAVAILABLE'
    FROM closed c
    ON CONFLICT DO NOTHING`, [unavailable, limit]);
}
