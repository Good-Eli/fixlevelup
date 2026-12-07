import type { CatalogClient } from './contracts.js';

/**
 * Presence of the additive `P04-EXT` (`D120–D123`) columns that migration `046`
 * introduces. All three are optional on pre-`046` schemas (`S0`, `S3`, `044`, `045`)
 * so `catalog/`, `pricing/repository/`, and `catalog-management/` keep serving
 * pre-`046` reads with documented fallbacks and fail closed on non-default writes.
 */
export interface P046Columns {
  /** `foundation.catalog_item_versions.warranty_mode` (alongside `complexity_tier`, `warranty_months`). */
  readonly itemWarranty: boolean;
  /** `foundation.price_rule_versions.showcase_button_enabled` (alongside `showcase_button_order`). */
  readonly ruleShowcase: boolean;
  /** `foundation.pricing_policy_versions.max_master_markup_bps` (alongside the 8 other `046` policy columns). */
  readonly policyP04Ext: boolean;
}

const ITEM_WARRANTY = 'catalog_item_versions.warranty_mode';
const RULE_SHOWCASE = 'price_rule_versions.showcase_button_enabled';
const POLICY_P04_EXT = 'pricing_policy_versions.max_master_markup_bps';
const COLUMNS: readonly string[] = Object.freeze([ITEM_WARRANTY, RULE_SHOWCASE, POLICY_P04_EXT]);

// Reuse in-flight probes per client or pool. Cache only once all three columns exist;
// an older schema can acquire the columns while the same client or pool is still active.
const cache = new WeakMap<object, Promise<P046Columns>>();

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

async function probe(client: CatalogClient): Promise<P046Columns> {
  const { rows } = await client.query<{ found: string[] }>(PROBE, [COLUMNS]);
  const found = new Set(rows[0]?.found ?? []);
  return Object.freeze({
    itemWarranty: found.has(ITEM_WARRANTY),
    ruleShowcase: found.has(RULE_SHOWCASE),
    policyP04Ext: found.has(POLICY_P04_EXT),
  });
}

/** Availability of the `046` P04-EXT columns for the supplied client or pool. */
export async function p046Columns(client: CatalogClient): Promise<P046Columns> {
  const key: object = client;
  const cached = cache.get(key);
  if (cached !== undefined) { return cached; }
  const pending = probe(client);
  cache.set(key, pending);
  void pending.then(
    (columns) => {
      if (!columns.itemWarranty || !columns.ruleShowcase || !columns.policyP04Ext) { cache.delete(key); }
    },
    () => { cache.delete(key); },
  );
  return pending;
}
