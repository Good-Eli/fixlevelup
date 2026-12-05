import type { CatalogClient } from '../../catalog/contracts.js';

/**
 * Presence of the additive `D114` columns that migration `044` (`P07-ADAPTER-CORE`)
 * introduces. Both are optional: a database migrated only to `S0` (`001..021`) or `S3`
 * (`001..024`) must keep serving P04 reads and writes with the documented fallbacks
 * (`fault_id = NULL`, `express_threshold_minutes = 120`).
 */
export interface P044Columns {
  /** `foundation.public_price_estimate_series.fault_id` (`fault_kind` has a default and a `CHECK`). */
  readonly estimateFaultId: boolean;
  /** `foundation.pricing_policy_versions.express_threshold_minutes` (default `120`). */
  readonly policyExpressThresholdMinutes: boolean;
}

const ESTIMATE_FAULT_ID = 'public_price_estimate_series.fault_id';
const POLICY_EXPRESS_THRESHOLD = 'pricing_policy_versions.express_threshold_minutes';
const COLUMNS: readonly string[] = Object.freeze([ESTIMATE_FAULT_ID, POLICY_EXPRESS_THRESHOLD]);

// Presence is a property of the database behind a pool, not of a request. The probe is
// executed at most once per physical pool connection and kept as a promise in a WeakMap:
// a released connection is collected with its entry (no leak), and a failed probe is
// evicted so the next call retries instead of caching an error forever.
const cache = new WeakMap<object, Promise<P044Columns>>();

// `pg_attribute` rather than `information_schema.columns`: the answer must not depend on
// which column-level grants the runtime role happens to hold.
const PROBE = `SELECT coalesce(pg_catalog.jsonb_agg(requested.name), '[]'::jsonb) AS found
  FROM unnest($1::text[]) AS requested(name)
  WHERE EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = pg_catalog.to_regclass('foundation.' || pg_catalog.split_part(requested.name, '.', 1))
      AND a.attname = pg_catalog.split_part(requested.name, '.', 2)
      AND a.attnum > 0 AND NOT a.attisdropped
  )`;

async function probe(client: CatalogClient): Promise<P044Columns> {
  const { rows } = await client.query<{ found: string[] }>(PROBE, [COLUMNS]);
  const found = new Set(rows[0]?.found ?? []);
  return Object.freeze({
    estimateFaultId: found.has(ESTIMATE_FAULT_ID),
    policyExpressThresholdMinutes: found.has(POLICY_EXPRESS_THRESHOLD),
  });
}

/** Cached (per pool connection) availability of the `044` pricing columns. */
export async function p044Columns(client: CatalogClient): Promise<P044Columns> {
  const key: object = client;
  const cached = cache.get(key);
  if (cached !== undefined) { return cached; }
  const pending = probe(client);
  cache.set(key, pending);
  pending.catch(() => { cache.delete(key); });
  return pending;
}
