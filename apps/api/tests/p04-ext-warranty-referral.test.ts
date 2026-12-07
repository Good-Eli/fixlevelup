import { describe, expect, it } from 'vitest';
import { p046Columns } from '../src/catalog/columns.js';
import type { CatalogClient } from '../src/catalog/contracts.js';
import {
  buildReferralPolicySnapshot,
  PricingError,
  resolveOrderWarranty,
  type OrderWarrantyInput,
  type PricingErrorCode,
  type PricingPolicyV2,
  type WarrantyItemInput,
} from '../src/pricing/engine/index.js';

const uuid = (n: number): string => `33000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function basePolicy(overrides: Partial<PricingPolicyV2> = {}): PricingPolicyV2 {
  return {
    id: uuid(10),
    cityId: uuid(1),
    cityVersionId: uuid(2),
    validFrom: '2026-12-10T00:00:00.000Z',
    effectiveUntil: null,
    currency: 'RUB',
    taxDisplay: 'Без НДС',
    roundingMode: 'HALF_UP',
    units: { piece: 0 },
    maxManualDeltaMinor: '0',
    priorities: [],
    compatibilities: [],
    warrantyMinMonths: 6,
    warrantyMaxMonths: 12,
    maxMasterMarkupBps: 0,
    itemRoundingStepMinor: '1',
    referralEnabled: true,
    referralRewardMode: 'BONUS_WALLET',
    referralFriendDiscountMinor: '50000',
    referralReferrerRewardMinor: '50000',
    referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    ...overrides,
  };
}

function workItem(n: number, warrantyMonths: number | null, warrantyMode: 'NONE' | 'MONTHS' = 'MONTHS'): WarrantyItemInput {
  return {
    itemId: uuid(100 + n),
    itemVersionId: uuid(200 + n),
    kind: 'WORK',
    complexityTier: warrantyMode === 'MONTHS' ? 'COMPLEX' : 'BASIC',
    warrantyMode,
    warrantyMonths,
  };
}

function expectWarrantyError(input: OrderWarrantyInput, code: PricingErrorCode, field?: string): void {
  try {
    resolveOrderWarranty(input);
    expect.fail(`Expected PricingError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(PricingError);
    const pricingErr = err as PricingError;
    expect(pricingErr.code).toBe(code);
    if (field !== undefined) {
      expect(pricingErr.field).toBe(field);
    }
  }
}

describe('P04-EXT resolveOrderWarranty', () => {
  it('picks max warrantyMonths among completed WORK items and breaks ties by smallest itemVersionId', () => {
    const itemA = workItem(1, 6);
    const itemB = workItem(2, 12);
    const itemC = { ...workItem(3, 12), itemVersionId: uuid(50) };
    const part: WarrantyItemInput = {
      itemId: uuid(199),
      itemVersionId: uuid(299),
      kind: 'PART',
      complexityTier: null,
      warrantyMode: 'NONE',
      warrantyMonths: null,
    };

    const result = resolveOrderWarranty({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [itemA, itemB, itemC, part],
    });

    expect(result).toEqual({
      hasWarranty: true,
      autoWarrantyMonths: 12,
      finalWarrantyMonths: 12,
      sourceItemVersionId: uuid(50),
      overridden: false,
      corridorMinMonths: 6,
      corridorMaxMonths: 12,
    });
  });

  it('returns 0 months without warranty for diagnostics/parts-only or NONE-mode work orders', () => {
    const diag: WarrantyItemInput = {
      itemId: uuid(101),
      itemVersionId: uuid(201),
      kind: 'DIAGNOSTICS',
      complexityTier: null,
      warrantyMode: 'NONE',
      warrantyMonths: null,
    };
    const result = resolveOrderWarranty({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [diag, workItem(2, null, 'NONE')],
    });
    expect(result).toEqual({
      hasWarranty: false,
      autoWarrantyMonths: 0,
      finalWarrantyMonths: 0,
      sourceItemVersionId: null,
      overridden: false,
      corridorMinMonths: 6,
      corridorMaxMonths: 12,
    });

    // Explicitly passing overrideMonths: 0 matches autoWarrantyMonths === 0 without override error
    expect(resolveOrderWarranty({
      policy: { id: uuid(10), warrantyMinMonths: null, warrantyMaxMonths: null },
      completedItems: [diag],
      overrideMonths: 0,
    }).overridden).toBe(false);
  });

  it('allows manual override inside the city corridor when overrideReason is provided', () => {
    const result = resolveOrderWarranty({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [workItem(1, 12)],
      overrideMonths: 6,
      overrideActorRole: 'TECHNICIAN',
      overrideReason: 'Нестандартная проводка клиента',
    });

    expect(result).toEqual({
      hasWarranty: true,
      autoWarrantyMonths: 12,
      finalWarrantyMonths: 6,
      sourceItemVersionId: uuid(201),
      overridden: true,
      corridorMinMonths: 6,
      corridorMaxMonths: 12,
    });
  });

  it('rejects corridor errors and invalid inputs', () => {
    // Out of range (< min or > max)
    expectWarrantyError({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [workItem(1, 12)],
      overrideMonths: 3,
      overrideReason: 'Ниже минимума',
    }, 'WARRANTY_OUT_OF_RANGE', 'overrideMonths');

    expectWarrantyError({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [workItem(1, 6)],
      overrideMonths: 18,
      overrideReason: 'Выше максимума',
    }, 'WARRANTY_OUT_OF_RANGE', 'overrideMonths');

    // Policy corridor not configured
    expectWarrantyError({
      policy: { id: uuid(10), warrantyMinMonths: null, warrantyMaxMonths: null },
      completedItems: [workItem(1, 12)],
      overrideMonths: 6,
      overrideReason: 'Коридор не задан',
    }, 'WARRANTY_POLICY_NOT_CONFIGURED', 'policy');

    // Non-zero override without any WORK MONTHS item
    expectWarrantyError({
      policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
      completedItems: [{
        itemId: uuid(101),
        itemVersionId: uuid(201),
        kind: 'DIAGNOSTICS',
        complexityTier: null,
        warrantyMode: 'NONE',
        warrantyMonths: null,
      }],
      overrideMonths: 6,
      overrideReason: 'Нельзя дать гарантию на диагностику',
    }, 'WARRANTY_NOT_APPLICABLE_WITHOUT_WORK', 'overrideMonths');

    // Invalid overrideMonths values (float, negative, -0, > 60)
    for (const bad of [6.5, -1, 61, -0, Number.NaN]) {
      expectWarrantyError({
        policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
        completedItems: [workItem(1, 12)],
        overrideMonths: bad,
        overrideReason: 'reason',
      }, 'INVALID_INPUT', 'overrideMonths');
    }

    // Missing or empty overrideReason when overrideMonths !== autoWarrantyMonths
    for (const badReason of [undefined, null, '', '   ', 'x'.repeat(501)]) {
      expectWarrantyError({
        policy: { id: uuid(10), warrantyMinMonths: 6, warrantyMaxMonths: 12 },
        completedItems: [workItem(1, 12)],
        overrideMonths: 6,
        overrideReason: badReason,
      }, 'INVALID_INPUT', 'overrideReason');
    }
  });
});

describe('P04-EXT buildReferralPolicySnapshot', () => {
  it('returns null when referralEnabled is false', () => {
    expect(buildReferralPolicySnapshot(basePolicy({ referralEnabled: false }))).toBeNull();
  });

  it('rejects an enabled referral policy with two zero amounts', () => {
    expect(() => buildReferralPolicySnapshot(basePolicy({
      referralFriendDiscountMinor: '0',
      referralReferrerRewardMinor: '0',
    }))).toThrow(PricingError);
  });

  it('builds a deterministic SHA-256 snapshot when referralEnabled is true', () => {
    const policy = basePolicy({
      referralEnabled: true,
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '30000',
      referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });
    const snap1 = buildReferralPolicySnapshot(policy);
    const snap2 = buildReferralPolicySnapshot({ ...policy });

    expect(snap1).not.toBeNull();
    expect(snap1).toEqual(snap2);
    expect(snap1).toMatchObject({
      schemaVersion: 1,
      policyVersionId: policy.id,
      cityId: policy.cityId,
      currency: 'RUB',
      rewardMode: 'CASHBACK_PAYOUT',
      friendDiscountMinor: '30000',
      referrerRewardMinor: '50000',
      sameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });
    expect(snap1?.snapshotSha256).toMatch(/^[0-9a-f]{64}$/u);

    const modified = buildReferralPolicySnapshot(basePolicy({
      ...policy,
      referralRewardMode: 'BONUS_WALLET',
    }));
    expect(modified?.snapshotSha256).not.toBe(snap1?.snapshotSha256);
  });
});

describe('P04-EXT p046Columns probe', () => {
  const MIGRATED_046 = [
    'catalog_item_versions.warranty_mode',
    'price_rule_versions.showcase_button_enabled',
    'pricing_policy_versions.max_master_markup_bps',
  ];

  function makeProbe(found: string[], failOnce = false) {
    const calls: string[] = [];
    let shouldFail = failOnce;
    const query = ((sql: string) => {
      calls.push(sql);
      if (shouldFail) {
        shouldFail = false;
        return Promise.reject(new Error('probe error'));
      }
      return Promise.resolve({ rows: [{ found }], rowCount: 1 });
    }) as unknown as CatalogClient['query'];
    return { client: { query } satisfies CatalogClient, calls };
  }

  it('caches only once all three columns exist, deduplicates concurrent calls, and avoids information_schema', async () => {
    const partial = makeProbe(['catalog_item_versions.warranty_mode']);
    expect(await p046Columns(partial.client)).toEqual({
      itemWarranty: true,
      ruleShowcase: false,
      policyP04Ext: false,
    });
    const sql = partial.calls[0] ?? '';
    expect(sql).toContain('pg_catalog.pg_attribute');
    expect(sql).toContain('to_regclass');
    expect(sql).not.toContain('information_schema');

    // Partial result is not cached, so once migration finishes it discovers all three
    const full = makeProbe(MIGRATED_046);
    const [a, b] = await Promise.all([p046Columns(full.client), p046Columns(full.client)]);
    expect(a).toEqual({ itemWarranty: true, ruleShowcase: true, policyP04Ext: true });
    expect(a).toBe(b);
    expect(full.calls).toHaveLength(1);
    expect(await p046Columns(full.client)).toBe(a);
    expect(full.calls).toHaveLength(1);

    // Failed probe is not cached
    const flaky = makeProbe(MIGRATED_046, true);
    await expect(p046Columns(flaky.client)).rejects.toThrow('probe error');
    expect(await p046Columns(flaky.client)).toEqual({ itemWarranty: true, ruleShowcase: true, policyP04Ext: true });
    expect(flaky.calls).toHaveLength(2);
  });
});
