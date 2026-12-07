import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Access } from '../app/crm/access/api';
import type { P04IO } from '../app/crm/access/p04/client';
import { CityWorkspace, PolicyVersionDetail, RuleVersionDetail } from '../app/crm/access/p04/city';
import { PolicyForm, RuleForm } from '../app/crm/access/p04/city-forms';
import {
  body, percentToBps, policyFields, previewMarkupRounding, rublesToMinor, ruleFields,
} from '../app/crm/access/p04/city-wires';
import { ItemFields, ItemSnapshot, itemPublication } from '../app/crm/access/p04/company-fields';

function form(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) { data.append(key, value); }
  return data;
}

const id = '11111111-1111-4111-8111-111111111111';
const id2 = '22222222-2222-4222-8222-222222222222';
const at = '2030-03-01T00:00:00.000Z';
const scheduleFields = { validFrom: at, validUntil: '2030-04-01T00:00:00.000Z', sourceRef: 'UI test' };
const labels = [{ id, code: 'cat-a', title: 'Категория А' }, { id: id2, code: 'rule-b', title: 'Правило Б' }];
const noop = () => undefined;
const io: P04IO = { read: () => { throw new Error('Explicit read required'); }, write: () => { throw new Error('Explicit write required'); } };
const admin: Access = {
  staffId: id,
  role: { id, type: 'SYSTEM', code: 'ADMIN' },
  permissions: [],
  p04Permissions: [{ code: 'pricing.read', scope: 'GLOBAL' }, { code: 'pricing.manage', scope: 'GLOBAL' }],
};

describe('P04-EXT CRM UI converters, omission rules and SSR rendering', () => {
  it('parses rublesToMinor strictly using BigInt without floats', () => {
    expect(rublesToMinor('0')).toBe('0');
    expect(rublesToMinor('0.0')).toBe('0');
    expect(rublesToMinor('0.05')).toBe('5');
    expect(rublesToMinor('0.5')).toBe('50');
    expect(rublesToMinor(' 150.50 ')).toBe('15050');
    expect(rublesToMinor('1234,05')).toBe('123405');
    expect(rublesToMinor('90071992547409.93')).toBe('9007199254740993');
    for (const bad of ['', ' ', '-5', '01', '12.345', '12.', '.5', '1e2', '1 000', '9223372036854775808']) {
      expect(() => rublesToMinor(bad), bad).toThrow();
    }
  });

  it('parses percentToBps strictly in 0.5% steps without floats', () => {
    expect(percentToBps('0')).toBe(0);
    expect(percentToBps('0.5')).toBe(50);
    expect(percentToBps('15')).toBe(1500);
    expect(percentToBps('15.5')).toBe(1550);
    expect(percentToBps('15,5')).toBe(1550);
    expect(percentToBps('100')).toBe(10000);
    expect(percentToBps('100.0')).toBe(10000);
    for (const bad of ['', '-1', '100.5', '15.2', '15.25', '01', 'abc']) {
      expect(() => percentToBps(bad), bad).toThrow();
    }
  });

  it('computes previewMarkupRounding matching calculatePricingV2 BigInt rounding', () => {
    expect(previewMarkupRounding('150000', 1500, '5000', 'HALF_UP')).toEqual({
      catalogBaseMinor: '150000',
      rawMarkedUpMinor: '172500',
      presentedMinor: '175000',
      roundingDeltaMinor: '2500',
    });
    expect(previewMarkupRounding('150000', 1500, '5000', 'DOWN')).toEqual({
      catalogBaseMinor: '150000',
      rawMarkedUpMinor: '172500',
      presentedMinor: '170000',
      roundingDeltaMinor: '-2500',
    });
    expect(previewMarkupRounding('0', 3000, '50000', 'HALF_UP')).toEqual({
      catalogBaseMinor: '0',
      rawMarkedUpMinor: '0',
      presentedMinor: '0',
      roundingDeltaMinor: '0',
    });
    expect(previewMarkupRounding('12345', 1000, '1', 'HALF_UP')).toEqual({
      catalogBaseMinor: '12345',
      rawMarkedUpMinor: '13580',
      presentedMinor: '13580',
      roundingDeltaMinor: '0',
    });
    expect(() => previewMarkupRounding('100', 10001, '1', 'HALF_UP')).toThrow();
    expect(() => previewMarkupRounding('100', 100, '250', 'HALF_UP')).toThrow();
  });

  it('handles itemPublication warranty/complexity only for WORK and omits defaults', () => {
    const baseWork = { title: 'Замена ТЭНа', durationMinutes: '60', technicianVisible: 'on' };
    expect(itemPublication('WORK', form({ ...baseWork, complexityTier: '', warrantyMode: 'NONE', warrantyMonths: '' }))).toEqual({
      kind: 'WORK', title: 'Замена ТЭНа', description: null, durationMinutes: 60, technicianVisible: true, publicVisible: false,
    });
    expect(itemPublication('WORK', form({
      ...baseWork, complexityTier: 'COMPLEX', warrantyMode: 'MONTHS', warrantyMonths: '12',
    }))).toEqual({
      kind: 'WORK', title: 'Замена ТЭНа', description: null, durationMinutes: 60, technicianVisible: true, publicVisible: false,
      complexityTier: 'COMPLEX', warrantyMode: 'MONTHS', warrantyMonths: 12,
    });
    expect(itemPublication('WORK', form({ ...baseWork, complexityTier: 'BASIC', warrantyMode: 'NONE' }))).toEqual({
      kind: 'WORK', title: 'Замена ТЭНа', description: null, durationMinutes: 60, technicianVisible: true, publicVisible: false,
      complexityTier: 'BASIC', warrantyMode: 'NONE', warrantyMonths: null,
    });
    expect(itemPublication('DIAGNOSTICS', form({
      ...baseWork, complexityTier: 'BASIC', warrantyMode: 'MONTHS', warrantyMonths: '12',
    }))).toEqual({
      kind: 'DIAGNOSTICS', title: 'Замена ТЭНа', description: null, durationMinutes: 60, technicianVisible: true, publicVisible: false,
    });
    expect(() => itemPublication('WORK', form({ ...baseWork, warrantyMode: 'MONTHS' }))).toThrow();
    expect(() => itemPublication('WORK', form({ ...baseWork, warrantyMode: 'NONE', warrantyMonths: '6' }))).toThrow();
    expect(() => itemPublication('WORK', form({ ...baseWork, warrantyMode: 'MONTHS', warrantyMonths: '61' }))).toThrow();
  });

  it('handles ruleFields showcase button fields for DISCOUNT with default omission', () => {
    const baseRule = { title: 'Скидка пенсионерам', base: 'WORKS', currency: 'RUB', method: 'FIXED', fixedMinor: '50000' };
    const defaultDiscount = ruleFields(form({ ...baseRule, showcaseButtonOrder: '' }), 'DISCOUNT', labels);
    expect(defaultDiscount).not.toHaveProperty('showcaseButtonEnabled');
    expect(defaultDiscount).not.toHaveProperty('showcaseButtonOrder');
    expect(body('ruleVersionPublish', { ...defaultDiscount, ...scheduleFields })).not.toHaveProperty('showcaseButtonEnabled');

    const activeDiscount = ruleFields(form({ ...baseRule, showcaseButtonEnabled: 'on', showcaseButtonOrder: '5' }), 'DISCOUNT', labels);
    expect(activeDiscount).toMatchObject({ kind: 'DISCOUNT', showcaseButtonEnabled: true, showcaseButtonOrder: 5 });
    expect(body('ruleVersionReplace', { ...activeDiscount, at, validUntil: null, sourceRef: 'UI test' }))
      .toMatchObject({ showcaseButtonEnabled: true, showcaseButtonOrder: 5 });

    expect(() => ruleFields(form({ ...baseRule, showcaseButtonEnabled: 'on' }), 'DISCOUNT', labels)).toThrow();
    expect(() => ruleFields(form({ ...baseRule, showcaseButtonOrder: '1' }), 'DISCOUNT', labels)).toThrow();
    expect(() => ruleFields(form({ ...baseRule, showcaseButtonEnabled: 'on', showcaseButtonOrder: '100' }), 'DISCOUNT', labels)).toThrow();

    const express = ruleFields(form({ ...baseRule, showcaseButtonEnabled: 'on', showcaseButtonOrder: '1' }), 'EXPRESS', labels);
    expect(express).not.toHaveProperty('showcaseButtonEnabled');
    expect(express).not.toHaveProperty('showcaseButtonOrder');
  });

  it('handles policyFields P04-EXT defaults omission and non-default inclusion', () => {
    const basePolicy = {
      currency: 'RUB', taxDisplay: 'Включён', roundingMode: 'HALF_UP', maxManualDeltaMinor: '0',
      'unit-0': 'piece', 'scale-0': '0',
    };
    const domDefaults = {
      ...basePolicy,
      warrantyMinMonths: '',
      warrantyMaxMonths: '',
      maxMasterMarkupBps: '',
      itemRoundingStepMinor: '1',
      referralRewardMode: 'BONUS_WALLET',
      referralFriendDiscountMinor: '',
      referralReferrerRewardMinor: '',
      referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    };
    const rows = { units: 1, priorities: 0, compatibilities: 0 };
    const parsedDefault = policyFields(form(domDefaults), rows, labels);
    for (const key of [
      'warrantyMinMonths', 'warrantyMaxMonths', 'maxMasterMarkupBps', 'itemRoundingStepMinor',
      'referralEnabled', 'referralRewardMode', 'referralFriendDiscountMinor', 'referralReferrerRewardMinor',
      'referralSameAddressPolicy',
    ]) {
      expect(parsedDefault).not.toHaveProperty(key);
    }

    const nonDefault = policyFields(form({
      ...basePolicy,
      warrantyMinMonths: '6',
      warrantyMaxMonths: '12',
      maxMasterMarkupBps: '15.5',
      itemRoundingStepMinor: '5000',
      referralEnabled: 'on',
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '500',
      referralReferrerRewardMinor: '1000.50',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    }), rows, labels);
    expect(nonDefault).toMatchObject({
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 1550,
      itemRoundingStepMinor: '5000',
      referralEnabled: true,
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '50000',
      referralReferrerRewardMinor: '100050',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });
    expect(body('policyPublish', { ...nonDefault, ...scheduleFields })).toMatchObject({
      warrantyMinMonths: 6,
      warrantyMaxMonths: 12,
      maxMasterMarkupBps: 1550,
      itemRoundingStepMinor: '5000',
      referralEnabled: true,
      referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '50000',
      referralReferrerRewardMinor: '100050',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });

    expect(() => policyFields(form({ ...basePolicy, warrantyMinMonths: '6' }), rows, labels)).toThrow();
    expect(() => policyFields(form({ ...basePolicy, warrantyMinMonths: '12', warrantyMaxMonths: '6' }), rows, labels)).toThrow();
    expect(() => policyFields(form({ ...basePolicy, maxMasterMarkupBps: '100.5' }), rows, labels)).toThrow();
    expect(() => policyFields(form({ ...basePolicy, itemRoundingStepMinor: '250' }), rows, labels)).toThrow();
    expect(() => policyFields(form({ ...basePolicy, referralEnabled: 'on' }), rows, labels)).toThrow();
  });

  it('renders ItemFields, ItemSnapshot, RuleForm, PolicyForm and city detail views cleanly via SSR', () => {
    const workMarkup = renderToStaticMarkup(createElement(ItemFields, {
      kind: 'WORK',
      revision: {
        id, itemId: id2, kind: 'WORK', version: 1, title: 'Ремонт', publishedAt: at, description: null,
        durationMinutes: 30, technicianVisible: true, publicVisible: false,
        complexityTier: 'STANDARD', warrantyMode: 'MONTHS', warrantyMonths: 12,
      },
    }));
    expect(workMarkup).toContain('name="complexityTier"');
    expect(workMarkup).toContain('name="warrantyMode"');
    expect(workMarkup).toContain('name="warrantyMonths"');

    const partMarkup = renderToStaticMarkup(createElement(ItemFields, { kind: 'PART', revision: null }));
    expect(partMarkup).not.toContain('name="complexityTier"');
    expect(partMarkup).not.toContain('name="warrantyMode"');

    const itemSnapMarkup = renderToStaticMarkup(createElement(ItemSnapshot, {
      revision: {
        id, itemId: id2, kind: 'WORK', version: 1, title: 'Ремонт', publishedAt: at, description: null,
        durationMinutes: 30, technicianVisible: true, publicVisible: false,
        complexityTier: 'MAJOR', warrantyMode: 'MONTHS', warrantyMonths: 24,
      },
    }));
    expect(itemSnapMarkup).toContain('Крупная (MAJOR)');
    expect(itemSnapMarkup).toContain('24 мес.');

    const discountFormMarkup = renderToStaticMarkup(createElement(RuleForm, {
      kind: 'DISCOUNT', categories: labels, draftKey: 'k1', action: noop,
    }));
    expect(discountFormMarkup).toContain('name="showcaseButtonEnabled"');
    expect(discountFormMarkup).toContain('name="showcaseButtonOrder"');

    const expressFormMarkup = renderToStaticMarkup(createElement(RuleForm, {
      kind: 'EXPRESS', categories: labels, draftKey: 'k2', action: noop,
    }));
    expect(expressFormMarkup).not.toContain('name="showcaseButtonEnabled"');

    const policyFormMarkup = renderToStaticMarkup(createElement(PolicyForm, {
      rules: labels, draftKey: 'k3', action: noop,
    }));
    expect(policyFormMarkup).toContain('Гарантийный коридор');
    expect(policyFormMarkup).toContain('name="warrantyMinMonths"');
    expect(policyFormMarkup).toContain('name="maxMasterMarkupBps"');
    expect(policyFormMarkup).toContain('name="itemRoundingStepMinor"');
    expect(policyFormMarkup).toContain('1500.00 ₽');
    expect(policyFormMarkup).toContain('name="referralEnabled"');
    expect(policyFormMarkup).toContain('name="referralRewardMode"');
    expect(policyFormMarkup).toContain('name="referralFriendDiscountMinor"');
    expect(policyFormMarkup).toContain('name="referralReferrerRewardMinor"');
    expect(policyFormMarkup).toContain('name="referralSameAddressPolicy"');
    expect(policyFormMarkup).toContain('не сжигает накопленные бонусные рубли');

    const ruleDetailMarkup = renderToStaticMarkup(createElement(RuleVersionDetail, {
      row: {
        id, seriesId: id2, cityId: id, cityVersionId: id2, version: 1, validFrom: at, validUntil: null,
        effectiveUntil: null, publishedAt: at, ruleId: id, kind: 'DISCOUNT', title: 'Скидка', base: 'WORKS',
        currency: 'RUB', minBase: null, maxBase: null, minDelta: null, maxDelta: null, categoryIds: [],
        method: 'FIXED', fixedMinor: '50000', rateBps: null, startMinute: null, endMinute: null, wrapsMidnight: null,
        sourceRef: 'test', showcaseButtonEnabled: true, showcaseButtonOrder: 3,
      },
      categories: labels,
    }));
    expect(ruleDetailMarkup).toContain('Включена (порядок: 3)');

    const policyDetailMarkup = renderToStaticMarkup(createElement(PolicyVersionDetail, {
      row: {
        id, seriesId: id2, cityId: id, cityVersionId: id2, version: 1, validFrom: at, validUntil: null,
        effectiveUntil: null, publishedAt: at, currency: 'RUB', taxDisplay: 'Включён', roundingMode: 'HALF_UP',
        units: { piece: 0 }, maxManualDeltaMinor: '0', priorities: [], compatibilities: [], sourceRef: 'test',
        expressThresholdMinutes: 90, warrantyMinMonths: 6, warrantyMaxMonths: 12, maxMasterMarkupBps: 1550,
        itemRoundingStepMinor: '5000', referralEnabled: true, referralRewardMode: 'CASHBACK_PAYOUT',
        referralFriendDiscountMinor: '50000', referralReferrerRewardMinor: '100000',
        referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
      },
      rules: labels,
    }));
    expect(policyDetailMarkup).toContain('6–12 мес.');
    expect(policyDetailMarkup).toContain('15.5% (1550 б.п.)');
    expect(policyDetailMarkup).toContain('50 ₽');
    expect(policyDetailMarkup).toContain('500.00 ₽');
    expect(policyDetailMarkup).toContain('1000.00 ₽');
    expect(policyDetailMarkup).toContain('FORCE_WALLET_ON_MATCH');

    const workspaceMarkup = renderToStaticMarkup(createElement(CityWorkspace, { access: admin, io }));
    expect(workspaceMarkup).toContain('Городские цены и тарифы');
  });
});
