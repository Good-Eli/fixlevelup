import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalPricingJson,
  sealPricing,
  sealPricingV2,
  verifyPricingSnapshot,
  verifyPricingSnapshotV2,
} from '../src/pricing/codec/index.js';
import {
  calculatePricingV2,
  PricingError,
  toClientQuoteProjection,
  type PricingContext,
  type PricingErrorCode,
  type PricingEvidence,
  type PricingInputV2,
  type PricingItem,
  type PricingItemKind,
  type PricingPolicyV2,
  type PricingRuleKind,
  type PricingRuleV2,
} from '../src/pricing/engine/index.js';

const uuid = (n: number): string => `22000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const CITY = uuid(1);
const CURRENT_CITY = uuid(2);
const OLD_CITY = uuid(3);
const CAT = uuid(4);
const OTHER_CAT = uuid(5);
const WHEN = '2026-12-10T12:00:00.000Z';
const SOURCE = { cityId: CITY, cityVersionId: OLD_CITY, validFrom: WHEN, effectiveUntil: null } as const;

const CONTEXT: PricingContext = {
  calculationId: uuid(6),
  cityId: CITY,
  cityVersionId: CURRENT_CITY,
  timezone: 'Europe/Moscow',
  pricingAt: WHEN,
  tariffAt: '2026-12-10T19:30:00.000Z',
  localAt: '2026-12-10T22:30:00.000',
  utcOffsetSeconds: 10800,
  express: false,
};

function policyV2(overrides: Partial<PricingPolicyV2> = {}): PricingPolicyV2 {
  return {
    ...SOURCE,
    id: uuid(7),
    currency: 'RUB',
    taxDisplay: 'Без НДС',
    roundingMode: 'HALF_UP',
    units: { piece: 0, hour: 2 },
    maxManualDeltaMinor: '50000',
    priorities: [],
    compatibilities: [],
    warrantyMinMonths: 6,
    warrantyMaxMonths: 12,
    maxMasterMarkupBps: 3000,
    itemRoundingStepMinor: '5000',
    referralEnabled: false,
    referralRewardMode: 'BONUS_WALLET',
    referralFriendDiscountMinor: '0',
    referralReferrerRewardMinor: '0',
    referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    ...overrides,
  };
}

function itemV2(
  n: number,
  kind: PricingItemKind,
  amountMinor: string,
  quantity = '1',
  categoryId: string | null = kind === 'WORK' ? CAT : null,
): PricingItem {
  return {
    lineId: uuid(n),
    itemId: uuid(100 + n),
    itemVersionId: uuid(200 + n),
    kind,
    categoryId,
    unit: quantity.includes('.') ? 'hour' : 'piece',
    title: `Item ${n.toString()}`,
    quantity,
    price: {
      ...SOURCE,
      id: uuid(300 + n),
      itemId: uuid(100 + n),
      itemVersionId: uuid(400 + n),
      amountMinor,
      currency: 'RUB',
      zeroBasis: amountMinor === '0' ? 'Бесплатная диагностика' : null,
    },
  };
}

function ruleV2(n: number, kind: PricingRuleKind, overrides: Partial<PricingRuleV2> = {}): PricingRuleV2 {
  const window = kind === 'EVENING'
    ? { startMinute: 1080, endMinute: 1439, wrapsMidnight: false }
    : kind === 'NIGHT'
      ? { startMinute: 1320, endMinute: 360, wrapsMidnight: true }
      : { startMinute: null, endMinute: null, wrapsMidnight: null };
  return {
    ...SOURCE,
    ...window,
    id: uuid(600 + n),
    ruleId: uuid(500 + n),
    kind,
    title: `Rule ${n.toString()}`,
    currency: 'RUB',
    method: 'FIXED',
    base: 'ORDER_BASE',
    fixedMinor: '10000',
    rateBps: null,
    minBase: null,
    maxBase: null,
    minDelta: null,
    maxDelta: null,
    categoryIds: [],
    showcaseButtonEnabled: false,
    showcaseButtonOrder: null,
    ...overrides,
  };
}

function fixtureV2(overrides: Partial<PricingInputV2> = {}): PricingInputV2 {
  return {
    context: CONTEXT,
    policy: policyV2(),
    items: [itemV2(10, 'WORK', '150000'), itemV2(11, 'PART', '120000')],
    rules: [],
    masterMarkupBps: 0,
    showcaseDiscountRuleIds: [],
    adjustments: [],
    evidence: [],
    referralDiscountMinor: '0',
    bonusWalletRedeemMinor: '0',
    ...overrides,
  };
}

function expectPricingError(fn: () => unknown, code: PricingErrorCode, field?: string): void {
  try {
    fn();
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

describe('P04-EXT calculatePricingV2', () => {
  it('applies masterMarkupBps to all item kinds, rounds per item HALF_UP to 50 RUB, and keeps 0 RUB unrounded', () => {
    const result = calculatePricingV2(fixtureV2({
      masterMarkupBps: 1500,
      items: [
        itemV2(10, 'WORK', '150000'),
        itemV2(11, 'PART', '120000'),
        itemV2(12, 'MATERIAL', '10000'),
        itemV2(13, 'TRAVEL', '20000'),
        itemV2(14, 'DIAGNOSTICS', '0'),
      ],
    }));

    expect(result.breakdown).toMatchObject({
      catalogSubtotalMinor: '300000',
      masterMarkupTotalMinor: '45000',
      roundingTotalMinor: '5000',
      presentedSubtotalMinor: '350000',
      preDiscountSubtotalMinor: '350000',
      works: '185000',       // 175000 (WORK) + 10000 (MATERIAL: 10000 * 1.15 = 11500 -> 10000)
      parts: '140000',       // 120000 * 1.15 = 138000 -> 140000
      travel: '25000',       // 20000 * 1.15 = 23000 -> 25000
      diagnostics: '0',      // 0 stays 0
    });
    expect(result.totalMinor).toBe('350000');

    const byLine = new Map(
      result.lines
        .filter((l) => l.source === 'ITEM')
        .map((l) => [l.lineId, l]),
    );
    expect(byLine.get(uuid(10))).toMatchObject({
      catalogBaseMinor: '150000',
      masterMarkupBps: 1500,
      rawMarkedUpMinor: '172500',
      roundingDeltaMinor: '2500',
      appliedMinor: '175000',
    });
    expect(byLine.get(uuid(11))).toMatchObject({
      catalogBaseMinor: '120000',
      rawMarkedUpMinor: '138000',
      roundingDeltaMinor: '2000',
      appliedMinor: '140000',
    });
    expect(byLine.get(uuid(12))).toMatchObject({
      catalogBaseMinor: '10000',
      rawMarkedUpMinor: '11500',
      roundingDeltaMinor: '-1500',
      appliedMinor: '10000',
    });
    expect(byLine.get(uuid(14))).toMatchObject({
      catalogBaseMinor: '0',
      rawMarkedUpMinor: '0',
      roundingDeltaMinor: '0',
      appliedMinor: '0',
    });
    // Ensure positive roundingDeltaMinor never carries a leading '+'
    expect(byLine.get(uuid(10))?.roundingDeltaMinor.startsWith('+')).toBe(false);
  });

  it('supports DOWN rounding with 100 RUB step and negative roundingDeltaMinor', () => {
    const result = calculatePricingV2(fixtureV2({
      policy: policyV2({ roundingMode: 'DOWN', itemRoundingStepMinor: '10000', maxMasterMarkupBps: 2000 }),
      masterMarkupBps: 1500,
      items: [
        itemV2(10, 'WORK', '150000'), // 172500 -> DOWN 10000 -> 170000 (delta -2500)
        itemV2(11, 'PART', '120000'), // 138000 -> DOWN 10000 -> 130000 (delta -8000)
      ],
    }));

    expect(result.breakdown.catalogSubtotalMinor).toBe('270000');
    expect(result.breakdown.masterMarkupTotalMinor).toBe('40500');
    expect(result.breakdown.roundingTotalMinor).toBe('-10500');
    expect(result.breakdown.presentedSubtotalMinor).toBe('300000');
    expect(result.totalMinor).toBe('300000');
  });

  it('rejects masterMarkupBps > policy.maxMasterMarkupBps with MASTER_MARKUP_EXCEEDS_LIMIT', () => {
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        policy: policyV2({ maxMasterMarkupBps: 1500 }),
        masterMarkupBps: 1501,
      })),
      'MASTER_MARKUP_EXCEEDS_LIMIT',
      'masterMarkupBps',
    );
  });

  it('rejects duplicate showcaseDiscountRuleIds with INVALID_INPUT', () => {
    const disc = ruleV2(1, 'DISCOUNT', { showcaseButtonEnabled: true, showcaseButtonOrder: 1 });
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [disc],
        showcaseDiscountRuleIds: [disc.ruleId, disc.ruleId],
      })),
      'INVALID_INPUT',
      'showcaseDiscountRuleIds',
    );
  });

  it('rejects disallowed showcaseDiscountRuleIds with SHOWCASE_DISCOUNT_NOT_ALLOWED', () => {
    const missingId = uuid(999);
    const nonDiscount = ruleV2(1, 'SURCHARGE');
    const nonShowcaseDiscount = ruleV2(2, 'DISCOUNT', { showcaseButtonEnabled: false, showcaseButtonOrder: null });
    const showcaseDiscount = ruleV2(3, 'DISCOUNT', { showcaseButtonEnabled: true, showcaseButtonOrder: 1 });
    const wrongCategory = ruleV2(4, 'DISCOUNT', {
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 2,
      categoryIds: [OTHER_CAT],
    });
    const tooHighMinBase = ruleV2(5, 'DISCOUNT', {
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 3,
      minBase: '500000',
    });
    const tooLowMaxBase = ruleV2(6, 'DISCOUNT', {
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 4,
      maxBase: '100000',
    });

    // Missing rule
    expectPricingError(
      () => calculatePricingV2(fixtureV2({ showcaseDiscountRuleIds: [missingId] })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    // Non-DISCOUNT
    expectPricingError(
      () => calculatePricingV2(fixtureV2({ rules: [nonDiscount], showcaseDiscountRuleIds: [nonDiscount.ruleId] })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    // showcaseButtonEnabled === false
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [nonShowcaseDiscount],
        showcaseDiscountRuleIds: [nonShowcaseDiscount.ruleId],
      })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    // Overlap with adjustments
    const adjId = uuid(801);
    const ev: PricingEvidence = {
      id: uuid(901),
      calculationId: CONTEXT.calculationId,
      adjustmentId: adjId,
      cityId: CITY,
      policyVersionId: uuid(7),
      ruleVersionId: showcaseDiscount.id,
      currency: 'RUB',
      baseMinor: '270000',
      appliedMinor: '10000',
      decision: 'WITHIN_LIMIT',
      actorId: uuid(8),
      reason: 'Manual override',
    };
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [showcaseDiscount],
        showcaseDiscountRuleIds: [showcaseDiscount.ruleId],
        adjustments: [{ id: adjId, ruleId: showcaseDiscount.ruleId, reason: 'Manual override' }],
        evidence: [ev],
      })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    const manualShowcase = fixtureV2({
      rules: [showcaseDiscount],
      adjustments: [{ id: adjId, ruleId: showcaseDiscount.ruleId, reason: 'Manual override' }],
    });
    expectPricingError(
      () => calculatePricingV2({ ...manualShowcase, showcaseDiscountRuleIds: [showcaseDiscount.ruleId] }),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    expectPricingError(
      () => calculatePricingV2({ ...manualShowcase, evidence: [ev] }),
      'ADJUSTMENT_NOT_AUTHORIZED',
    );
    // categoryIds mismatch
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [wrongCategory],
        showcaseDiscountRuleIds: [wrongCategory.ruleId],
      })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    // minBase not met (270000 < 500000)
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [tooHighMinBase],
        showcaseDiscountRuleIds: [tooHighMinBase.ruleId],
      })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
    // maxBase exceeded (270000 > 100000)
    expectPricingError(
      () => calculatePricingV2(fixtureV2({
        rules: [tooLowMaxBase],
        showcaseDiscountRuleIds: [tooLowMaxBase.ruleId],
      })),
      'SHOWCASE_DISCOUNT_NOT_ALLOWED',
    );
  });

  it('rejects an enabled referral program with no configured amount', () => {
    expectPricingError(
      () => calculatePricingV2(fixtureV2({ policy: policyV2({ referralEnabled: true }) })),
      'INVALID_INPUT',
    );
  });

  it('stacks showcase discounts, surcharges, manual discounts, referral, and bonus wallet freely even at 0% markup and clamps floor at 0', () => {
    const evening = ruleV2(1, 'EVENING', { fixedMinor: '30000' }); // +300 RUB
    const showcase2 = ruleV2(2, 'DISCOUNT', {
      title: 'Скидка мастера',
      method: 'RATE',
      fixedMinor: null,
      rateBps: 1000, // 10% of presented pre-rule base
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 20,
    });
    const showcase1 = ruleV2(3, 'DISCOUNT', {
      title: 'Скидка пенсионерам',
      fixedMinor: '200000', // 2000 RUB
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 5,
    });
    const manualDiscount = ruleV2(4, 'DISCOUNT', {
      title: 'Согласованная скидка',
      fixedMinor: '50000', // 500 RUB
      showcaseButtonEnabled: false,
      showcaseButtonOrder: null,
    });
    const adjId = uuid(810);
    const policy = policyV2({
      priorities: [{ ruleId: evening.ruleId, priority: 10 }],
      // Only non-showcase rules require compatibility entries; showcase discounts skip the matrix!
      compatibilities: [{ leftRuleId: evening.ruleId, rightRuleId: manualDiscount.ruleId }],
      itemRoundingStepMinor: '1',
    });
    const evidence: PricingEvidence = {
      id: uuid(910),
      calculationId: CONTEXT.calculationId,
      adjustmentId: adjId,
      cityId: CITY,
      policyVersionId: policy.id,
      ruleVersionId: manualDiscount.id,
      currency: 'RUB',
      baseMinor: '270000',
      appliedMinor: '50000',
      decision: 'WITHIN_LIMIT',
      actorId: uuid(8),
      reason: 'Approved by manager',
    };

    const result = calculatePricingV2(fixtureV2({
      policy,
      masterMarkupBps: 0,
      rules: [evening, showcase2, showcase1, manualDiscount],
      showcaseDiscountRuleIds: [showcase2.ruleId, showcase1.ruleId],
      adjustments: [{ id: adjId, ruleId: manualDiscount.ruleId, reason: 'Approved by manager' }],
      evidence: [evidence],
      referralDiscountMinor: '40000',
      bonusWalletRedeemMinor: '50000',
    }));

    // presentedSubtotal = 270000, timeSurcharge = 30000 -> preDiscountSubtotal = 300000
    // discounts: approvedDiscounts = 50000, showcase = 200000 + 27000 = 227000, referral = 40000, wallet = 50000
    // totalDiscounts = 367000 -> rawTotal = -67000 -> floorClamped = 67000, total = 0
    expect(result.breakdown).toMatchObject({
      catalogSubtotalMinor: '270000',
      masterMarkupTotalMinor: '0',
      roundingTotalMinor: '0',
      presentedSubtotalMinor: '270000',
      timeSurcharge: '30000',
      preDiscountSubtotalMinor: '300000',
      approvedDiscounts: '50000',
      showcaseDiscounts: '227000',
      referralDiscountMinor: '40000',
      bonusWalletRedeemMinor: '50000',
      floorClampedMinor: '67000',
    });
    expect(result.totalMinor).toBe('0');

    // Showcase rule lines sorted canonically by (showcaseButtonOrder ASC, ruleId ASC)
    const showcaseLines = result.lines.filter(
      (l): l is Extract<typeof l, { source: 'RULE' }> => l.source === 'RULE' && l.showcase,
    );
    expect(showcaseLines.map((l) => [l.ruleId, l.label, l.component])).toEqual([
      [showcase1.ruleId, 'Скидка пенсионерам', 'showcaseDiscounts'],
      [showcase2.ruleId, 'Скидка мастера', 'showcaseDiscounts'],
    ]);

    const projection = toClientQuoteProjection(result);
    const json = JSON.stringify(projection);
    for (const forbidden of [
      'catalogBaseMinor',
      'masterMarkupBps',
      'rawMarkedUpMinor',
      'roundingDeltaMinor',
      'catalogSubtotalMinor',
      'masterMarkupTotalMinor',
      'roundingTotalMinor',
      'unitPriceMinor',
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(projection.preDiscountSubtotalMinor).toBe('300000');
    expect(projection.totalMinor).toBe('0');
    expect(projection.totalSavingsMinor).toBe('300000');
    expect(projection.items.map((it) => it.presentedMinor)).toEqual(['150000', '120000']);
    expect(projection.discounts).toEqual([
      { label: 'Согласованная скидка', amountMinor: '50000', kind: 'APPROVED' },
      { label: 'Скидка пенсионерам', amountMinor: '200000', kind: 'SHOWCASE' },
      { label: 'Скидка мастера', amountMinor: '27000', kind: 'SHOWCASE' },
      { label: 'Реферальная скидка', amountMinor: '40000', kind: 'REFERRAL' },
      { label: 'Списание бонусных рублей', amountMinor: '50000', kind: 'BONUS_WALLET' },
    ]);
  });

  it('uses presentedMinor (post-markup/rounding) as minBase for showcase and surcharge rules', () => {
    // Base is 150000, after 15% + 50 RUB rounding presentedMinor = 175000
    const showcase = ruleV2(1, 'DISCOUNT', {
      showcaseButtonEnabled: true,
      showcaseButtonOrder: 1,
      base: 'WORKS',
      minBase: '175000',
      fixedMinor: '10000',
    });
    const result = calculatePricingV2(fixtureV2({
      items: [itemV2(10, 'WORK', '150000')],
      rules: [showcase],
      masterMarkupBps: 1500,
      showcaseDiscountRuleIds: [showcase.ruleId],
    }));
    expect(result.breakdown.showcaseDiscounts).toBe('10000');
    expect(result.totalMinor).toBe('165000');
  });

  it('seals and verifies v2 snapshots via sealPricingV2/verifyPricingSnapshotV2 and isolates v1 vs v2', () => {
    const disc1 = ruleV2(1, 'DISCOUNT', { showcaseButtonEnabled: true, showcaseButtonOrder: 1 });
    const disc2 = ruleV2(2, 'DISCOUNT', { showcaseButtonEnabled: true, showcaseButtonOrder: 2 });
    const inputA = fixtureV2({
      masterMarkupBps: 1500,
      rules: [disc2, disc1],
      showcaseDiscountRuleIds: [disc2.ruleId, disc1.ruleId],
      referralDiscountMinor: '5000',
    });
    const inputB = fixtureV2({
      masterMarkupBps: 1500,
      rules: [disc1, disc2],
      showcaseDiscountRuleIds: [disc1.ruleId, disc2.ruleId],
      referralDiscountMinor: '5000',
    });

    const sealedA = sealPricingV2(inputA);
    const sealedB = sealPricingV2(inputB);
    expect(sealedA).toEqual(sealedB);
    expect(sealedA.sha256).toBe(sha256(sealedA.bytes));

    const replayed = verifyPricingSnapshotV2(new TextEncoder().encode(sealedA.bytes), sealedA.sha256);
    expect(replayed.totalMinor).toBe('290000');
    expect(replayed.breakdown.presentedSubtotalMinor).toBe('315000');
    expect(replayed.breakdown.showcaseDiscounts).toBe('20000');
    expect(replayed.breakdown.referralDiscountMinor).toBe('5000');

    // Cross-version rejection
    expect(() => verifyPricingSnapshot(sealedA.bytes, sealedA.sha256)).toThrow('Invalid pricing snapshot');
    const v1Sealed = sealPricing({
      context: CONTEXT,
      policy: {
        ...SOURCE,
        id: uuid(7),
        currency: 'RUB',
        taxDisplay: 'Без НДС',
        roundingMode: 'HALF_UP',
        units: { piece: 0 },
        maxManualDeltaMinor: '0',
        priorities: [],
        compatibilities: [],
      },
      items: [itemV2(10, 'WORK', '150000')],
      rules: [],
      adjustments: [],
      evidence: [],
    });
    expect(() => verifyPricingSnapshotV2(v1Sealed.bytes, v1Sealed.sha256)).toThrow('Invalid pricing snapshot');

    // Tampered snapshot with recomputed digest fails closed
    const forgedTotal = sealedA.bytes.replace('"totalMinor":"290000"', '"totalMinor":"289999"');
    expect(forgedTotal).not.toBe(sealedA.bytes);
    expect(() => verifyPricingSnapshotV2(forgedTotal, sha256(forgedTotal))).toThrow('Invalid pricing snapshot');

    const forgedReordered = canonicalPricingJson({
      version: 2,
      ...replayed,
      lines: [...replayed.lines].reverse(),
    });
    expect(() => verifyPricingSnapshotV2(forgedReordered, sha256(forgedReordered))).toThrow('Invalid pricing snapshot');

    // Duplicate JSON keys rejected
    const duplicate = sealedA.bytes.replace('"currency":"RUB"', '"currency":"RUB","curre\\u006ecy":"RUB"');
    expect(() => verifyPricingSnapshotV2(duplicate, sha256(duplicate))).toThrow('Invalid pricing JSON');
  });
});
