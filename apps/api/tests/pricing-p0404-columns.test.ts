/**
 * P07-ADAPTER-CORE · `D114` pre-`044` column probe.
 *
 * The additive `044` columns (`public_price_estimate_series.fault_id`,
 * `pricing_policy_versions.express_threshold_minutes`) are optional: a database
 * migrated only to `S0` (`001..021`) or `S3` (`001..024`) must keep serving P04
 * reads and writes with the documented fallbacks. Presence is therefore probed
 * once per pool connection and cached, and this suite proves both the caching and
 * the two documented answers without a database.
 */
import { describe, expect, it } from 'vitest';
import type { CatalogClient } from '../src/catalog/contracts.js';
import { p044Columns } from '../src/pricing/repository/columns.js';

interface Probe {
  readonly client: CatalogClient;
  readonly calls: string[];
}

function client(found: readonly string[], failure?: Error): Probe {
  const calls: string[] = [];
  const query = ((sql: string) => {
    calls.push(sql);
    if (failure) { return Promise.reject(failure); }
    return Promise.resolve({ rows: [{ found }], rowCount: 1 });
  }) as unknown as CatalogClient['query'];
  return { client: { query }, calls };
}

describe('D114 pre-044 column probe', () => {
  it('reports both columns present on a database migrated through 044', async () => {
    const probe = client(['public_price_estimate_series.fault_id', 'pricing_policy_versions.express_threshold_minutes']);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect(probe.calls).toHaveLength(1);
  });

  it('reports the documented fallbacks on a pre-044 database', async () => {
    const probe = client([]);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: false, policyExpressThresholdMinutes: false });
    expect(probe.calls).toHaveLength(1);
  });

  it('resolves a partially migrated database per column', async () => {
    const probe = client(['public_price_estimate_series.fault_id']);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: false });
  });

  it('probes each pool connection once, including concurrent callers', async () => {
    const probe = client(['public_price_estimate_series.fault_id']);
    const [first, second, third] = await Promise.all([
      p044Columns(probe.client), p044Columns(probe.client), p044Columns(probe.client),
    ]);
    expect(probe.calls).toHaveLength(1);
    expect([first, second, third]).toEqual([first, first, first]);
    // A second, distinct connection pays its own single probe.
    const other = client([]);
    expect(await p044Columns(other.client)).toEqual({ estimateFaultId: false, policyExpressThresholdMinutes: false });
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: false });
    expect([probe.calls.length, other.calls.length]).toEqual([1, 1]);
  });

  it('does not cache a failed probe, so the next request retries instead of failing forever', async () => {
    const calls: string[] = [];
    let failures = 1;
    const query = ((sql: string) => {
      calls.push(sql);
      if (failures > 0) { failures -= 1; return Promise.reject(new Error('synthetic probe failure')); }
      return Promise.resolve({ rows: [{ found: ['public_price_estimate_series.fault_id'] }], rowCount: 1 });
    }) as unknown as CatalogClient['query'];
    const probe = { query };
    await expect(p044Columns(probe)).rejects.toThrow('synthetic probe failure');
    expect(await p044Columns(probe)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: false });
    expect(calls).toHaveLength(2);
    // ...and the successful answer is then cached.
    expect(await p044Columns(probe)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: false });
    expect(calls).toHaveLength(2);
  });

  it('asks for both columns in one statement and never inspects information_schema grants', async () => {
    const probe = client([]);
    await p044Columns(probe.client);
    const sql = probe.calls[0] ?? '';
    expect(sql).toContain('pg_catalog.pg_attribute');
    expect(sql).not.toContain('information_schema');
    expect(sql).toContain('to_regclass');
  });
});
