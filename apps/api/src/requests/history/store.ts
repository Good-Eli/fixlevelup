/**
 * P07-01b · channel history read (docs/P07-01-CONTRACT.md §6).
 *
 * Two things make this module small and its behaviour hard to get wrong:
 *
 *   1. **The projection is the contract.** A client sees a public number and a
 *      coarse client status. The internal status name, the request id, the city, the
 *      address and the phone number never leave the server, so a page cannot leak
 *      what a later field rename would expose.
 *   2. **The cursor carries its own scope.** The opaque cursor is bound to the
 *      identity, the binding and the cross-channel mode, so a page cannot mix two
 *      different volumes — a mode change invalidates the cursor instead of silently
 *      returning a mixed page (contract §6, rule 5).
 *
 * The scope is a digest, not a signature: it is compared against a value recomputed
 * from the CURRENT binding, so a forged cursor cannot widen the scope — it simply
 * fails to match and the caller is told to start over.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { P07HistoryItem, P07HistoryPage } from '@fixlevelup/p03-contracts/p07';
import { clientStatusOf } from './status.js';
import { deny } from '../intake/errors.js';

/** Page size bounds; the upper one keeps one response bounded. */
export const P07_HISTORY_DEFAULT_LIMIT = 20;
export const P07_HISTORY_MAX_LIMIT = 50;

const CURSOR_NAMESPACE = 'p07-history-v1';
const SEPARATOR = '~';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/**
 * `public_number` is a `bigint` in SQL, so a cursor value longer than the type's
 * digits would fail the cast with `22003` and surface as `NOT_READY` (503) — a server
 * error for a client-supplied string. The bound is enforced here, where a forged
 * cursor becomes `INVALID_REQUEST` (400) like any other malformed one.
 */
const PUBLIC_NUMBER = /^\d{1,19}$/;

interface Scope {
  readonly identityId: string;
  readonly bindingId: string;
  readonly mode: string;
  readonly limit: number;
}

/**
 * The digest that binds a cursor to one reading context.
 *
 * `mode` is part of it on purpose: switching a binding between `ALLOWED` and
 * `LOCAL_ONLY` changes the set of visible rows, so an old cursor would otherwise
 * resume at a position that means something different in the new set.
 */
function scopeDigest(scope: Scope): string {
  const hash = createHash('sha256');
  for (const part of [CURSOR_NAMESPACE, scope.identityId, scope.bindingId, scope.mode, String(scope.limit)]) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    hash.update(length).update(bytes);
  }
  return hash.digest('hex').slice(0, 32);
}

export interface HistoryPosition {
  readonly createdAt: string;
  readonly publicNumber: string;
}

/** Parses a cursor, refusing anything that is not exactly the shape we issued. */
export function readCursor(cursor: string | null, scope: Scope): HistoryPosition | null {
  if (cursor === null) { return null; }
  const parts = cursor.split(SEPARATOR);
  if (parts.length !== 3) { return deny('INVALID_REQUEST'); }
  const [createdAt, publicNumber, digest] = parts;
  if (createdAt === undefined || publicNumber === undefined || digest === undefined) { return deny('INVALID_REQUEST'); }
  if (!INSTANT.test(createdAt) || !PUBLIC_NUMBER.test(publicNumber)) { return deny('INVALID_REQUEST'); }
  if (digest !== scopeDigest(scope)) { return deny('INVALID_REQUEST'); }
  return { createdAt, publicNumber };
}

export function writeCursor(position: HistoryPosition, scope: Scope): string {
  return [position.createdAt, position.publicNumber, scopeDigest(scope)].join(SEPARATOR);
}

/** Clamps the requested page size; a bad value is a client error, not a silent 20. */
export function readLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) { return deny('INVALID_REQUEST'); }
  return Math.min(limit, P07_HISTORY_MAX_LIMIT);
}

interface HistoryRow {
  readonly publicNumber: string;
  readonly status: string;
  readonly createdAt: string;
}

/**
 * The page itself, in the caller's transaction and under the caller's locks.
 *
 * `origin.endpoint_id=$2 OR $3='ALLOWED'` is the whole visibility rule: at
 * `ALLOWED` the identity's history is visible across accounts, otherwise only the
 * rows this account created. The mode is applied INSIDE the `WHERE` clause rather
 * than after the fetch, because filtering afterwards would page over rows the caller
 * may not see and return a short page with a wrong cursor.
 */
export async function readChannelPage(client: PoolClient, input: {
  readonly identityId: string; readonly endpointId: string; readonly mode: string;
  readonly bindingId: string; readonly position: HistoryPosition | null; readonly limit: number;
}): Promise<P07HistoryPage> {
  const { rows } = await client.query<HistoryRow>(`SELECT request.public_number::text AS "publicNumber",
      request.status,
      to_char(request.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM foundation.request_channel_origins AS origin
    JOIN foundation.requests AS request ON request.id=origin.request_id
    WHERE origin.identity_id=$1
      AND (origin.endpoint_id=$2 OR $3='ALLOWED')
      AND ($4::timestamptz IS NULL OR (request.created_at,request.public_number) < ($4::timestamptz,$5::bigint))
    ORDER BY request.created_at DESC, request.public_number DESC
    LIMIT $6`, [input.identityId, input.endpointId, input.mode,
    input.position?.createdAt ?? null, input.position?.publicNumber ?? null, input.limit + 1]);
  // One extra row is fetched only to answer "is there a next page" without a second
  // round trip; it is never returned.
  const page = rows.slice(0, input.limit);
  const items: P07HistoryItem[] = page.map((row) => ({
    publicNumber: row.publicNumber,
    clientStatus: clientStatusOf(row.status),
  }));
  const last = page.at(-1);
  // The cursor is written with the SAME scope the next call will recompute, so a
  // page can only be continued inside the reading context that produced it.
  const nextCursor = rows.length > input.limit && last !== undefined
    ? writeCursor({ createdAt: last.createdAt, publicNumber: last.publicNumber }, {
      identityId: input.identityId, bindingId: input.bindingId, mode: input.mode, limit: input.limit })
    : null;
  return { items, nextCursor };
}

/** Exported for the oracle test: the exact visibility predicate, as one string. */
export const HISTORY_VISIBILITY_SQL = `(origin.endpoint_id=$2 OR $3='ALLOWED')`;

/** True when the value is a well-formed identifier the cursor may carry. */
export function isHistoryIdentity(value: string): boolean {
  return UUID.test(value);
}
