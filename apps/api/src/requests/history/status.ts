/**
 * P07-01 · client status vocabulary (docs/P07-CORE-CONTRACT.md §8, D6).
 *
 * The internal status name never leaves the server: a client sees one of six
 * coarse values, and an internal status that is not in the map becomes `UNKNOWN`
 * instead of leaking. Completeness is enforced by a test that compares the map
 * keys against `ALL_STATUSES`, so adding a status without a client projection
 * fails the build rather than silently showing `UNKNOWN` in production.
 */
import type { RequestStatus } from '../workflow/registry.js';
import { ALL_STATUSES } from '../workflow/registry.js';

export type ClientStatus = 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';

export const CLIENT_STATUS_MAP: Readonly<Record<RequestStatus, Exclude<ClientStatus, 'UNKNOWN'>>> = Object.freeze({
  NEW: 'ACCEPTED',
  CALLBACK_REQUIRED: 'ACCEPTED',
  WAITING_TELEGRAM_LINK: 'ACCEPTED',
  WAITING_CHANNEL_LINK: 'ACCEPTED',
  MANAGER_REVIEW: 'UNDER_REVIEW',
  WAITING_ASSIGNMENT: 'IN_PROGRESS',
  ASSIGNED: 'IN_PROGRESS',
  TECHNICIAN_ACCEPTED: 'IN_PROGRESS',
  ON_THE_WAY: 'IN_PROGRESS',
  ARRIVED: 'IN_PROGRESS',
  DIAGNOSTICS: 'IN_PROGRESS',
  WAITING_ESTIMATE_APPROVAL: 'IN_PROGRESS',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING_PARTS: 'IN_PROGRESS',
  PAUSED: 'IN_PROGRESS',
  TECHNICIAN_COMPLETED: 'IN_PROGRESS',
  REVISIT_REQUIRED: 'IN_PROGRESS',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
});

/**
 * Total projection: an unknown internal value is `UNKNOWN`, never an exception and
 * never the raw name. The input is widened to `string` on purpose, because the
 * value comes from a database column and may predate this build.
 *
 * The lookup is `Object.hasOwn`-guarded: a plain index would answer `__proto__` or
 * `constructor` from `Object.prototype` and return a non-status object to the
 * client instead of `UNKNOWN`.
 */
export function clientStatusOf(status: string): ClientStatus {
  if (!Object.hasOwn(CLIENT_STATUS_MAP, status)) { return 'UNKNOWN'; }
  return (CLIENT_STATUS_MAP as Readonly<Record<string, ClientStatus>>)[status] ?? 'UNKNOWN';
}

/** The statuses this build must project. Exported so the oracle test stays honest. */
export const CLIENT_STATUS_SOURCES: readonly RequestStatus[] = ALL_STATUSES;
