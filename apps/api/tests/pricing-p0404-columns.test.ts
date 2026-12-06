/**
 * P07-ADAPTER-CORE · `D114` pre-`044` column probe.
 *
 * The additive `044` columns (`public_price_estimate_series.fault_id`,
 * `pricing_policy_versions.express_threshold_minutes`) are optional: a database
 * migrated only to `S0` (`001..021`) or `S3` (`001..024`) must keep serving P04
 * reads and writes with the documented fallbacks. Concurrent probes share one
 * query, and only the presence of both columns is cached across requests.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StaffRequest } from '../src/auth/http.js';
import type { CatalogClient } from '../src/catalog/contracts.js';
import { commandFor } from '../src/catalog-management/commands.js';
import { p044Columns } from '../src/pricing/repository/columns.js';

interface Probe {
  readonly client: CatalogClient;
  readonly calls: string[];
}

const MIGRATED_COLUMNS = ['public_price_estimate_series.fault_id', 'pricing_policy_versions.express_threshold_minutes'];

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
    const probe = client(MIGRATED_COLUMNS);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect(probe.calls).toHaveLength(1);
  });

  it('reports the documented fallbacks on a pre-044 database', async () => {
    const probe = client([]);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: false, policyExpressThresholdMinutes: false });
    expect(probe.calls).toHaveLength(1);
  });

  it('resolves partial availability per column and discovers the completed migration', async () => {
    const found = ['public_price_estimate_series.fault_id'];
    const probe = client(found);
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: false });
    found.push('pricing_policy_versions.express_threshold_minutes');
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect(probe.calls).toHaveLength(2);
  });

  it('deduplicates concurrent probes and caches fully migrated connections', async () => {
    const probe = client(MIGRATED_COLUMNS);
    const [first, second, third] = await Promise.all([
      p044Columns(probe.client), p044Columns(probe.client), p044Columns(probe.client),
    ]);
    expect(probe.calls).toHaveLength(1);
    expect([first, second, third]).toEqual([first, first, first]);
    // A second, distinct connection pays its own single probe.
    const other = client([]);
    expect(await p044Columns(other.client)).toEqual({ estimateFaultId: false, policyExpressThresholdMinutes: false });
    expect(await p044Columns(probe.client)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect([probe.calls.length, other.calls.length]).toEqual([1, 1]);
  });

  it('does not cache a failed probe, so the next request retries instead of failing forever', async () => {
    const calls: string[] = [];
    let failures = 1;
    const query = ((sql: string) => {
      calls.push(sql);
      if (failures > 0) { failures -= 1; return Promise.reject(new Error('synthetic probe failure')); }
      return Promise.resolve({ rows: [{ found: MIGRATED_COLUMNS }], rowCount: 1 });
    }) as unknown as CatalogClient['query'];
    const probe = { query };
    await expect(p044Columns(probe)).rejects.toThrow('synthetic probe failure');
    expect(await p044Columns(probe)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect(calls).toHaveLength(2);
    // ...and the successful answer is then cached.
    expect(await p044Columns(probe)).toEqual({ estimateFaultId: true, policyExpressThresholdMinutes: true });
    expect(calls).toHaveLength(2);
  });

  it('asks for both columns in one statement and never inspects information_schema grants', async () => {
    const probe = client([]);
    await p044Columns(probe.client);
    const sql = probe.calls[0] ?? '';
    expect(sql).toContain('pg_catalog.pg_attribute');
    expect(sql).not.toContain('information_schema');
    expect(sql).toContain('to_regclass');

    const cityId = randomUUID();
    const categoryId = randomUUID();
    const idemEstimate = randomUUID();
    const estimateOmitted = commandFor({
      rawHeaders: ['idempotency-key', idemEstimate],
      body: { code: 'synthetic-estimate', categoryId },
    } as unknown as StaffRequest, 'estimateCreate', { cityId });
    const estimateNull = commandFor({
      rawHeaders: ['idempotency-key', idemEstimate],
      body: { code: 'synthetic-estimate', categoryId, faultId: null },
    } as unknown as StaffRequest, 'estimateCreate', { cityId });
    expect(estimateOmitted.body).toEqual(estimateNull.body);

    const idemPolicy = randomUUID();
    const basePolicy = {
      sourceRef: 'review://synthetic/policy',
      validFrom: '2026-12-10T00:00:00.000Z',
      currency: 'RUB',
      taxDisplay: 'Без НДС',
      roundingMode: 'HALF_UP',
      units: { unit: 0 },
      maxManualDeltaMinor: '0',
      priorities: [],
      compatibilities: [],
    };
    const policyOmitted = commandFor({
      rawHeaders: ['idempotency-key', idemPolicy, 'if-match', '"p04-v0"'],
      body: basePolicy,
    } as unknown as StaffRequest, 'policyPublish', { cityId });
    const policyDefault = commandFor({
      rawHeaders: ['idempotency-key', idemPolicy, 'if-match', '"p04-v0"'],
      body: { ...basePolicy, expressThresholdMinutes: 120 },
    } as unknown as StaffRequest, 'policyPublish', { cityId });
    expect(policyOmitted.body).toEqual(policyDefault.body);
  });
});
