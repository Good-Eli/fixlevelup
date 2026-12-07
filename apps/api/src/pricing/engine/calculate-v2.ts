import { types } from 'node:util';
import type {
  ClientQuoteDiscountV2, ClientQuoteItemV2, ClientQuoteProjectionV2, ItemRoundingStepMinor,
  PricingAdjustment, PricingCompatibility, PricingContext, PricingErrorCode, PricingEvidence,
  PricingFixedPrice, PricingInputV2, PricingItem, PricingItemComponent, PricingItemLineV2,
  PricingLineV2, PricingPolicyV2, PricingPriority, PricingResultV2, PricingRoundingMode,
  PricingRuleComponentV2, PricingRuleLineV2, PricingRuleV2, ReferralRewardMode,
  ReferralSameAddressPolicy,
} from './contracts.js';
import { BIGINT_MAX, compare, fail, pairKey, unauthorized } from './validation.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TIMEZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+$/u;
const UTC_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
const SOURCE = ['id', 'cityId', 'cityVersionId', 'validFrom', 'effectiveUntil'] as const;
const ITEM_KINDS = ['TRAVEL', 'DIAGNOSTICS', 'WORK', 'MATERIAL', 'PART'] as const;
const RULE_KINDS = ['EVENING', 'NIGHT', 'EXPRESS', 'SURCHARGE', 'DISCOUNT'] as const;
const RULE_BASES = ['WORKS', 'WORKS_AND_PARTS', 'ORDER_BASE'] as const;
const ITEM_ROUNDING_STEPS: readonly ItemRoundingStepMinor[] = [
  '1', '100', '500', '1000', '5000', '10000', '50000',
];
const REFERRAL_REWARD_MODES: readonly ReferralRewardMode[] = ['BONUS_WALLET', 'CASHBACK_PAYOUT'];
const REFERRAL_SAME_ADDRESS_POLICIES: readonly ReferralSameAddressPolicy[] = [
  'WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH',
];

const ITEM_COMPONENT = {
  TRAVEL: 'travel', DIAGNOSTICS: 'diagnostics', WORK: 'works', MATERIAL: 'works', PART: 'parts',
} as const;

function invalid(field: string): never {
  return fail('INVALID_INPUT', field);
}

function record(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
  const descriptors = plainDescriptors(value, keys.length, field);
  const copy: Record<string, unknown> = {};
  if (descriptors.size !== keys.length) { invalid(field); }
  for (const key of keys) {
    if (!descriptors.has(key)) { invalid(field); }
    copy[key] = descriptors.get(key);
  }
  return copy;
}

function plainDescriptors(value: unknown, max: number, field: string): Map<string, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) { return invalid(field); }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) { return invalid(field); }
  const keys = Reflect.ownKeys(value);
  if (keys.length > max) { return invalid(field); }
  const result = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== 'string') { return invalid(field); }
    result.set(key, dataValue(value, key, field));
  }
  return result;
}

function dataValue(value: object, key: string, field: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) { return invalid(field); }
  return descriptor.value;
}

function list(value: unknown, min: number, max: number, field: string): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) { return invalid(field); }
  const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length = integer(descriptor?.value, min, max, field);
  if (Reflect.ownKeys(value).length !== length + 1) { return invalid(field); }
  const copy: unknown[] = [];
  for (let i = 0; i < length; i++) { copy.push(dataValue(value, String(i), field)); }
  return copy;
}

function distinct(values: readonly string[], code: PricingErrorCode, field: string): void {
  if (new Set(values).size !== values.length) { fail(code, field); }
}

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) { return invalid(field); }
  return value.toLowerCase();
}

function evidenceId(value: unknown, field: string): string {
  if (typeof value !== 'string' || id(value, field) !== value) { return invalid(field); }
  return value;
}

function text(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.length > max * 2 || !value.trim()
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) || Array.from(value).length > max) { return invalid(field); }
  return value;
}

function unit(value: unknown): string {
  if (typeof value !== 'string' || value.length > 24 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/u.test(value)) {
    return invalid('unit');
  }
  return value;
}

function currency(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 3 || !/^[A-Z]{3}$/u.test(value)) { return invalid('currency'); }
  return value;
}

function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    return invalid(field);
  }
  return value;
}

function flag(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') { return invalid(field); }
  return value;
}

function choice<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  return allowed.find((option) => value === option) ?? invalid(field);
}

function minor(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 19 || !/^(?:0|[1-9][0-9]*)(?![\s\S])/u.test(value)
      || BigInt(value) > BIGINT_MAX) { return invalid(field); }
  return value;
}

function optionalMinor(value: unknown, field: string): string | null {
  return value === null ? null : minor(value, field);
}

function instant(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length !== 24 || value.startsWith('0000') || !UTC_INSTANT.test(value)) {
    return invalid(field);
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) { return invalid(field); }
  return value;
}

function context(value: unknown): PricingContext {
  const r = record(value, ['calculationId', 'cityId', 'cityVersionId', 'timezone', 'pricingAt', 'tariffAt', 'localAt', 'utcOffsetSeconds', 'express'], 'context');
  const { timezone, localAt } = r;
  if (typeof timezone !== 'string' || timezone.length > 64 || /[^A-Za-z0-9_+/-]/u.test(timezone)
      || (timezone !== 'UTC' && (!TIMEZONE.test(timezone) || /^(?:posix|right|SystemV)\//u.test(timezone)))) {
    return invalid('timezone');
  }
  const tariffAt = instant(r['tariffAt'], 'tariffAt');
  const utcOffsetSeconds = integer(r['utcOffsetSeconds'], -64800, 64800, 'utcOffsetSeconds');
  const wall = new Date(Date.parse(tariffAt) + utcOffsetSeconds * 1000).toISOString();
  if (wall.length !== 24 || wall.startsWith('0000') || localAt !== wall.slice(0, -1)) { return invalid('localAt'); }
  return Object.freeze({
    calculationId: id(r['calculationId'], 'calculationId'), cityId: id(r['cityId'], 'cityId'),
    cityVersionId: id(r['cityVersionId'], 'cityVersionId'), timezone, pricingAt: instant(r['pricingAt'], 'pricingAt'),
    tariffAt, localAt, utcOffsetSeconds, express: flag(r['express'], 'express'),
  });
}

function source(r: Record<string, unknown>, ctx: PricingContext, field: string) {
  const cityId = id(r['cityId'], field);
  if (cityId !== ctx.cityId) { invalid(field); }
  const validFrom = instant(r['validFrom'], 'validFrom');
  const effectiveUntil = r['effectiveUntil'] === null ? null : instant(r['effectiveUntil'], 'effectiveUntil');
  if (effectiveUntil !== null && validFrom >= effectiveUntil) { invalid(field); }
  if (ctx.pricingAt < validFrom || (effectiveUntil !== null && ctx.pricingAt >= effectiveUntil)) {
    fail(field === 'policy' ? 'PRICING_NOT_CONFIGURED' : field === 'price' ? 'PRICE_NOT_CONFIGURED' : 'INVALID_INPUT', field);
  }
  return { id: id(r['id'], field), cityId, cityVersionId: id(r['cityVersionId'], field), validFrom, effectiveUntil };
}

function policyV2(value: unknown, ctx: PricingContext): PricingPolicyV2 {
  if (value === null) { fail('PRICING_NOT_CONFIGURED', 'policy'); }
  const r = record(value, [
    ...SOURCE, 'currency', 'taxDisplay', 'roundingMode', 'units', 'maxManualDeltaMinor',
    'priorities', 'compatibilities', 'warrantyMinMonths', 'warrantyMaxMonths',
    'maxMasterMarkupBps', 'itemRoundingStepMinor', 'referralEnabled', 'referralRewardMode',
    'referralFriendDiscountMinor', 'referralReferrerRewardMinor', 'referralSameAddressPolicy',
  ], 'policy');
  const units = plainDescriptors(r['units'], 32, 'units');
  if (units.size === 0) { invalid('units'); }
  const scales = Object.fromEntries([...units.keys()].sort(compare).map((key) => [unit(key), integer(units.get(key), 0, 6, 'units')]));
  const priorities = list(r['priorities'], 0, 64, 'priorities').map((p): PricingPriority => {
    const row = record(p, ['ruleId', 'priority'], 'priority');
    return Object.freeze({ ruleId: id(row['ruleId'], 'priority'), priority: integer(row['priority'], 0, 1000000, 'priority') });
  }).sort((a, b) => compare(a.ruleId, b.ruleId));
  distinct(priorities.map((p) => p.ruleId), 'PRICING_CONFIGURATION_AMBIGUOUS', 'priorities');
  const compatibilities = list(r['compatibilities'], 0, 128, 'compatibilities').map((p): PricingCompatibility => {
    const row = record(p, ['leftRuleId', 'rightRuleId'], 'compatibility');
    const left = id(row['leftRuleId'], 'compatibility');
    const right = id(row['rightRuleId'], 'compatibility');
    if (left === right) { invalid('compatibility'); }
    return Object.freeze({ leftRuleId: left < right ? left : right, rightRuleId: left < right ? right : left });
  }).sort((a, b) => compare(a.leftRuleId, b.leftRuleId) || compare(a.rightRuleId, b.rightRuleId));
  distinct(compatibilities.map((p) => pairKey(p.leftRuleId, p.rightRuleId)), 'INVALID_INPUT', 'compatibilities');

  const warrantyMinMonths = r['warrantyMinMonths'] === null ? null : integer(r['warrantyMinMonths'], 1, 60, 'warrantyMinMonths');
  const warrantyMaxMonths = r['warrantyMaxMonths'] === null ? null : integer(r['warrantyMaxMonths'], 1, 60, 'warrantyMaxMonths');
  if ((warrantyMinMonths === null) !== (warrantyMaxMonths === null)
      || (warrantyMinMonths !== null && warrantyMaxMonths !== null && warrantyMinMonths > warrantyMaxMonths)) {
    invalid('warrantyCorridor');
  }
  const referralEnabled = flag(r['referralEnabled'], 'referralEnabled');
  const referralFriendDiscountMinor = minor(r['referralFriendDiscountMinor'], 'referralFriendDiscountMinor');
  const referralReferrerRewardMinor = minor(r['referralReferrerRewardMinor'], 'referralReferrerRewardMinor');
  if (referralEnabled && referralFriendDiscountMinor === '0' && referralReferrerRewardMinor === '0') {
    invalid('referralEnabled');
  }

  return Object.freeze({
    ...source(r, ctx, 'policy'),
    currency: currency(r['currency']),
    taxDisplay: text(r['taxDisplay'], 200, 'taxDisplay'),
    roundingMode: choice(r['roundingMode'], ['HALF_UP', 'DOWN'], 'roundingMode'),
    units: Object.freeze(scales),
    maxManualDeltaMinor: minor(r['maxManualDeltaMinor'], 'maxManualDeltaMinor'),
    priorities: Object.freeze(priorities),
    compatibilities: Object.freeze(compatibilities),
    warrantyMinMonths,
    warrantyMaxMonths,
    maxMasterMarkupBps: integer(r['maxMasterMarkupBps'], 0, 10000, 'maxMasterMarkupBps'),
    itemRoundingStepMinor: choice(r['itemRoundingStepMinor'], ITEM_ROUNDING_STEPS, 'itemRoundingStepMinor'),
    referralEnabled,
    referralRewardMode: choice(r['referralRewardMode'], REFERRAL_REWARD_MODES, 'referralRewardMode'),
    referralFriendDiscountMinor,
    referralReferrerRewardMinor,
    referralSameAddressPolicy: choice(r['referralSameAddressPolicy'], REFERRAL_SAME_ADDRESS_POLICIES, 'referralSameAddressPolicy'),
  });
}

function fixedPrice(value: unknown, ctx: PricingContext, p: PricingPolicyV2, itemId: string): PricingFixedPrice {
  if (value === null) { fail('PRICE_NOT_CONFIGURED', 'price'); }
  const r = record(value, [...SOURCE, 'itemId', 'itemVersionId', 'amountMinor', 'currency', 'zeroBasis'], 'price');
  const amountMinor = minor(r['amountMinor'], 'amountMinor');
  const zeroBasis = r['zeroBasis'] === null ? null : text(r['zeroBasis'], 200, 'zeroBasis');
  const code = currency(r['currency']);
  if ((amountMinor === '0') !== (zeroBasis !== null)) { invalid('zeroBasis'); }
  if (id(r['itemId'], 'priceItemId') !== itemId || code !== p.currency) { invalid('price'); }
  return Object.freeze({
    ...source(r, ctx, 'price'),
    itemId,
    itemVersionId: id(r['itemVersionId'], 'priceItemVersionId'),
    amountMinor,
    currency: code,
    zeroBasis,
  });
}

function item(value: unknown, ctx: PricingContext, p: PricingPolicyV2): PricingItem {
  const r = record(value, ['lineId', 'itemId', 'itemVersionId', 'kind', 'categoryId', 'unit', 'title', 'quantity', 'price'], 'item');
  const u = unit(r['unit']);
  const scale = Object.hasOwn(p.units, u) ? p.units[u] : undefined;
  const quantity = r['quantity'];
  if (scale === undefined || typeof quantity !== 'string' || quantity.length > 19 || quantity === '0'
      || !/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{0,5}[1-9])?(?![\s\S])/u.test(quantity)
      || (quantity.includes('.') && quantity.length - quantity.indexOf('.') - 1 > scale)) { invalid('quantity'); }
  const kind = choice(r['kind'], ITEM_KINDS, 'itemKind');
  const categoryId = r['categoryId'] === null ? null : id(r['categoryId'], 'categoryId');
  if (kind === 'WORK' && categoryId === null) { invalid('categoryId'); }
  const itemId = id(r['itemId'], 'itemId');
  return Object.freeze({
    lineId: id(r['lineId'], 'lineId'),
    itemId,
    itemVersionId: id(r['itemVersionId'], 'itemVersionId'),
    kind,
    categoryId,
    unit: u,
    title: text(r['title'], 160, 'itemTitle'),
    quantity,
    price: fixedPrice(r['price'], ctx, p, itemId),
  });
}

function windowFields(r: Record<string, unknown>, temporal: boolean) {
  if (!temporal) {
    if (r['startMinute'] !== null || r['endMinute'] !== null || r['wrapsMidnight'] !== null) { invalid('window'); }
    return { startMinute: null, endMinute: null, wrapsMidnight: null };
  }
  const startMinute = integer(r['startMinute'], 0, 1439, 'startMinute');
  const endMinute = integer(r['endMinute'], 0, 1439, 'endMinute');
  const wrapsMidnight = flag(r['wrapsMidnight'], 'wrapsMidnight');
  if (startMinute === endMinute || wrapsMidnight !== (startMinute > endMinute)) { invalid('window'); }
  return { startMinute, endMinute, wrapsMidnight };
}

function ruleV2(value: unknown, ctx: PricingContext, p: PricingPolicyV2): PricingRuleV2 {
  const r = record(value, [
    ...SOURCE, 'ruleId', 'kind', 'title', 'currency', 'method', 'base',
    'fixedMinor', 'rateBps', 'minBase', 'maxBase', 'minDelta', 'maxDelta',
    'startMinute', 'endMinute', 'wrapsMidnight', 'categoryIds',
    'showcaseButtonEnabled', 'showcaseButtonOrder',
  ], 'rule');
  const code = currency(r['currency']);
  if (code !== p.currency) { invalid('ruleCurrency'); }
  const kind = choice(r['kind'], RULE_KINDS, 'ruleKind');
  const method = choice(r['method'], ['FIXED', 'RATE'], 'method');
  const fixedMinor = optionalMinor(r['fixedMinor'], 'fixedMinor');
  const rateBps = r['rateBps'] === null ? null : integer(r['rateBps'], 1, 10000, 'rateBps');
  if (method === 'FIXED' ? fixedMinor === null || rateBps !== null : rateBps === null || fixedMinor !== null) { invalid('method'); }
  const minBase = optionalMinor(r['minBase'], 'minBase');
  const maxBase = optionalMinor(r['maxBase'], 'maxBase');
  const minDelta = optionalMinor(r['minDelta'], 'minDelta');
  const maxDelta = optionalMinor(r['maxDelta'], 'maxDelta');
  if ((minBase !== null && maxBase !== null && BigInt(minBase) > BigInt(maxBase))
      || (minDelta !== null && maxDelta !== null && BigInt(minDelta) > BigInt(maxDelta))) { invalid('ruleBounds'); }
  const categoryIds = list(r['categoryIds'], 0, 32, 'categoryIds').map((v) => id(v, 'categoryId')).sort(compare);
  distinct(categoryIds, 'INVALID_INPUT', 'categoryIds');

  const showcaseButtonEnabled = flag(r['showcaseButtonEnabled'], 'showcaseButtonEnabled');
  const showcaseButtonOrder = r['showcaseButtonOrder'] === null
    ? null
    : integer(r['showcaseButtonOrder'], 0, 99, 'showcaseButtonOrder');
  if (!showcaseButtonEnabled && showcaseButtonOrder !== null) { invalid('showcaseButtonOrder'); }
  if (showcaseButtonEnabled && (kind !== 'DISCOUNT' || showcaseButtonOrder === null)) {
    invalid('showcaseButtonEnabled');
  }

  return Object.freeze({
    ...source(r, ctx, 'rule'),
    ruleId: id(r['ruleId'], 'ruleId'),
    kind,
    title: text(r['title'], 160, 'ruleTitle'),
    currency: code,
    method,
    base: choice(r['base'], RULE_BASES, 'ruleBase'),
    fixedMinor,
    rateBps,
    minBase,
    maxBase,
    minDelta,
    maxDelta,
    ...windowFields(r, kind === 'EVENING' || kind === 'NIGHT'),
    categoryIds: Object.freeze(categoryIds),
    showcaseButtonEnabled,
    showcaseButtonOrder,
  });
}

function adjustment(value: unknown): PricingAdjustment {
  const r = record(value, ['id', 'ruleId', 'reason'], 'adjustment');
  return Object.freeze({ id: id(r['id'], 'adjustmentId'), ruleId: id(r['ruleId'], 'ruleId'), reason: text(r['reason'], 200, 'reason') });
}

function evidence(value: unknown): PricingEvidence {
  const r = record(value, ['id', 'calculationId', 'adjustmentId', 'cityId', 'policyVersionId', 'ruleVersionId', 'currency', 'baseMinor', 'appliedMinor', 'decision', 'actorId', 'reason'], 'evidence');
  return Object.freeze({
    id: evidenceId(r['id'], 'evidenceId'), calculationId: evidenceId(r['calculationId'], 'calculationId'),
    adjustmentId: evidenceId(r['adjustmentId'], 'adjustmentId'), cityId: evidenceId(r['cityId'], 'cityId'),
    policyVersionId: evidenceId(r['policyVersionId'], 'policyVersionId'), ruleVersionId: evidenceId(r['ruleVersionId'], 'ruleVersionId'),
    currency: currency(r['currency']), baseMinor: minor(r['baseMinor'], 'baseMinor'), appliedMinor: minor(r['appliedMinor'], 'appliedMinor'),
    decision: choice(r['decision'], ['WITHIN_LIMIT', 'OVER_LIMIT_APPROVED'], 'decision'), actorId: evidenceId(r['actorId'], 'actorId'),
    reason: text(r['reason'], 200, 'reason'),
  });
}

function validateItemSources(items: readonly PricingItem[]): void {
  const byItem = new Map<string, PricingItem>();
  const priceOwners = new Map<string, string>();
  const revisionOwners = new Map<string, string>();
  function owned(map: Map<string, string>, revision: string, owner: string) {
    const known = map.get(revision);
    if (known !== undefined && known !== owner) { invalid('itemSource'); }
    map.set(revision, owner);
  }
  for (const row of items) {
    owned(priceOwners, row.price.id, row.itemId);
    owned(revisionOwners, row.itemVersionId, row.itemId);
    owned(revisionOwners, row.price.itemVersionId, row.itemId);
    const previous = byItem.get(row.itemId);
    if (previous !== undefined) {
      const a = previous.price;
      const b = row.price;
      if (a.id !== b.id) { fail('PRICING_CONFIGURATION_AMBIGUOUS', 'price'); }
      if (previous.itemVersionId !== row.itemVersionId || previous.kind !== row.kind || previous.title !== row.title
          || previous.categoryId !== row.categoryId || previous.unit !== row.unit || a.cityVersionId !== b.cityVersionId
          || a.itemVersionId !== b.itemVersionId || a.amountMinor !== b.amountMinor || a.zeroBasis !== b.zeroBasis
          || a.validFrom !== b.validFrom || a.effectiveUntil !== b.effectiveUntil) { invalid('itemSource'); }
    } else {
      byItem.set(row.itemId, row);
    }
  }
}

export function normalizePricingInputV2(value: unknown): PricingInputV2 {
  const r = record(value, [
    'context', 'policy', 'items', 'rules', 'masterMarkupBps', 'showcaseDiscountRuleIds',
    'adjustments', 'evidence', 'referralDiscountMinor', 'bonusWalletRedeemMinor',
  ], 'input');
  const ctx = context(r['context']);
  const p = policyV2(r['policy'], ctx);
  const rules = list(r['rules'], 0, 64, 'rules').map((v) => ruleV2(v, ctx, p)).sort((a, b) => compare(a.ruleId, b.ruleId));
  distinct(rules.map((v) => v.ruleId), 'PRICING_CONFIGURATION_AMBIGUOUS', 'ruleId');
  distinct(rules.map((v) => v.id), 'PRICING_CONFIGURATION_AMBIGUOUS', 'ruleVersionId');
  const items = list(r['items'], 1, 128, 'items').map((v) => item(v, ctx, p)).sort((a, b) => compare(a.lineId, b.lineId));
  distinct(items.map((v) => v.lineId), 'INVALID_INPUT', 'lineId');
  validateItemSources(items);

  const masterMarkupBps = integer(r['masterMarkupBps'], 0, 10000, 'masterMarkupBps');
  if (masterMarkupBps > p.maxMasterMarkupBps) {
    fail('MASTER_MARKUP_EXCEEDS_LIMIT', 'masterMarkupBps');
  }

  const showcaseDiscountRuleIds = list(r['showcaseDiscountRuleIds'], 0, 64, 'showcaseDiscountRuleIds')
    .map((v) => id(v, 'showcaseDiscountRuleIds'));
  distinct(showcaseDiscountRuleIds, 'INVALID_INPUT', 'showcaseDiscountRuleIds');
  showcaseDiscountRuleIds.sort(compare);

  const adjustments = list(r['adjustments'], 0, 32, 'adjustments').map(adjustment).sort((a, b) => compare(a.id, b.id));
  const adjustmentRuleIds = new Set(adjustments.map(({ ruleId }) => ruleId));
  if (showcaseDiscountRuleIds.some((ruleId) => adjustmentRuleIds.has(ruleId))) {
    fail('SHOWCASE_DISCOUNT_NOT_ALLOWED', 'showcaseDiscountRuleIds');
  }
  const records = list(r['evidence'], 0, 32, 'evidence').map(evidence).sort((a, b) => compare(a.id, b.id));
  distinct(adjustments.map((v) => v.id), 'ADJUSTMENT_NOT_AUTHORIZED', 'adjustmentId');
  distinct(adjustments.map((v) => v.ruleId), 'ADJUSTMENT_NOT_AUTHORIZED', 'manualRuleId');
  distinct(records.map((v) => v.id), 'ADJUSTMENT_NOT_AUTHORIZED', 'evidenceId');
  distinct(records.map((v) => v.adjustmentId), 'ADJUSTMENT_NOT_AUTHORIZED', 'evidenceAdjustmentId');

  return Object.freeze({
    context: ctx,
    policy: p,
    items: Object.freeze(items),
    rules: Object.freeze(rules),
    masterMarkupBps,
    showcaseDiscountRuleIds: Object.freeze(showcaseDiscountRuleIds),
    adjustments: Object.freeze(adjustments),
    evidence: Object.freeze(records),
    referralDiscountMinor: minor(r['referralDiscountMinor'], 'referralDiscountMinor'),
    bonusWalletRedeemMinor: minor(r['bonusWalletRedeemMinor'], 'bonusWalletRedeemMinor'),
  });
}

function checked(value: bigint): bigint {
  return value > BIGINT_MAX ? fail('OVERFLOW') : value;
}

function rounded(numerator: bigint, denominator: bigint, mode: PricingRoundingMode): bigint {
  const quotient = numerator / denominator;
  return mode === 'HALF_UP' && numerator % denominator * 2n >= denominator ? quotient + 1n : quotient;
}

interface PricedItemV2 {
  readonly item: PricingItem;
  readonly catalogBase: bigint;
  readonly rawMarkedUp: bigint;
  readonly amount: bigint;
  readonly line: PricingItemLineV2;
}

function priceItemV2(
  itemRow: PricingItem,
  mode: PricingRoundingMode,
  masterMarkupBps: number,
  stepMinor: ItemRoundingStepMinor,
  index: number,
): PricedItemV2 {
  const point = itemRow.quantity.indexOf('.');
  const scale = point < 0 ? 0 : itemRow.quantity.length - point - 1;
  const denominator = 10n ** BigInt(scale);
  const numerator = BigInt(itemRow.price.amountMinor) * BigInt(itemRow.quantity.replace('.', ''));
  const catalogBase = checked(rounded(numerator, denominator, mode));

  let rawMarkedUp = 0n;
  let presented = 0n;
  let roundingDelta = 0n;
  if (catalogBase !== 0n) {
    rawMarkedUp = checked(rounded(catalogBase * (10000n + BigInt(masterMarkupBps)), 10000n, mode));
    const step = BigInt(stepMinor);
    presented = step === 1n ? rawMarkedUp : checked(rounded(rawMarkedUp, step, mode) * step);
    roundingDelta = presented - rawMarkedUp;
  }

  const presentedMinor = presented.toString();
  const line: PricingItemLineV2 = Object.freeze({
    source: 'ITEM',
    component: ITEM_COMPONENT[itemRow.kind],
    ordinal: index + 1,
    key: `item:${itemRow.lineId}`,
    lineId: itemRow.lineId,
    itemId: itemRow.itemId,
    itemVersionId: itemRow.itemVersionId,
    priceVersionId: itemRow.price.id,
    priceReviewedItemVersionId: itemRow.price.itemVersionId,
    unitPriceMinor: itemRow.price.amountMinor,
    zeroBasis: itemRow.price.zeroBasis,
    rawNumerator: numerator.toString(),
    denominator: denominator.toString(),
    roundedMinor: presentedMinor,
    appliedMinor: presentedMinor,
    catalogBaseMinor: catalogBase.toString(),
    masterMarkupBps,
    rawMarkedUpMinor: rawMarkedUp.toString(),
    roundingDeltaMinor: roundingDelta.toString(),
  });
  return { item: itemRow, catalogBase, rawMarkedUp, amount: presented, line };
}

function isManual(ruleRow: PricingRuleV2): boolean {
  return ruleRow.kind === 'SURCHARGE' || (ruleRow.kind === 'DISCOUNT' && !ruleRow.showcaseButtonEnabled);
}

function matchesTime(ruleRow: PricingRuleV2, minute: number, express: boolean): boolean {
  if (ruleRow.kind === 'EXPRESS') { return express; }
  if (ruleRow.startMinute === null || ruleRow.endMinute === null) { return false; }
  return ruleRow.wrapsMidnight
    ? minute >= ruleRow.startMinute || minute < ruleRow.endMinute
    : minute >= ruleRow.startMinute && minute < ruleRow.endMinute;
}

function inBase(ruleRow: PricingRuleV2, component: PricingItemComponent): boolean {
  return ruleRow.base === 'ORDER_BASE'
    || component === 'works'
    || (ruleRow.base === 'WORKS_AND_PARTS' && component === 'parts');
}

interface ApplicableV2 {
  readonly rule: PricingRuleV2;
  readonly base: bigint;
  readonly matchingLineIds: readonly string[];
}

function applicable(ruleRow: PricingRuleV2, items: readonly PricedItemV2[]): ApplicableV2 | undefined {
  const matchingLineIds: string[] = [];
  const maxBase = ruleRow.maxBase === null ? null : BigInt(ruleRow.maxBase);
  let base = 0n;
  for (const { item: itemRow, amount, line } of items) {
    if (inBase(ruleRow, line.component) && (ruleRow.categoryIds.length === 0
        || (itemRow.categoryId !== null && ruleRow.categoryIds.includes(itemRow.categoryId)))) {
      base += amount;
      if (maxBase !== null && base > maxBase) { return undefined; }
      matchingLineIds.push(itemRow.lineId);
    }
  }
  if (matchingLineIds.length === 0 || (ruleRow.minBase !== null && base < BigInt(ruleRow.minBase))) { return undefined; }
  return { rule: ruleRow, base, matchingLineIds: Object.freeze(matchingLineIds) };
}

interface RankedV2 {
  readonly match: ApplicableV2;
  readonly priority: number;
}

function winner(candidates: readonly RankedV2[]): ApplicableV2 | undefined {
  let highest: RankedV2 | undefined;
  let tied = false;
  for (const candidate of candidates) {
    if (highest === undefined || candidate.priority > highest.priority) {
      highest = candidate;
      tied = false;
    } else if (candidate.priority === highest.priority) {
      tied = true;
    }
  }
  if (tied) { fail('PRICING_CONFIGURATION_AMBIGUOUS', 'priority'); }
  return highest?.match;
}

interface AppliedRuleV2 {
  readonly match: ApplicableV2;
  readonly adjustment: PricingAdjustment | null;
  readonly evidence: PricingEvidence | null;
  readonly showcase: boolean;
}

function selectRulesV2(input: PricingInputV2, items: readonly PricedItemV2[]): AppliedRuleV2[] {
  const { rules, context: ctx, policy: p, adjustments, evidence: recordsList, showcaseDiscountRuleIds } = input;
  const minute = Number(ctx.localAt.slice(11, 13)) * 60 + Number(ctx.localAt.slice(14, 16));
  const priorities = new Map(p.priorities.map((entry) => [entry.ruleId, entry.priority]));
  const allows = new Set(p.compatibilities.map((entry) => pairKey(entry.leftRuleId, entry.rightRuleId)));
  const temporal: RankedV2[] = [];
  const express: RankedV2[] = [];
  const manual = new Map<string, PricingRuleV2>();
  const allRules = new Map<string, PricingRuleV2>();

  for (const ruleRow of rules) {
    allRules.set(ruleRow.ruleId, ruleRow);
    if (isManual(ruleRow)) {
      manual.set(ruleRow.ruleId, ruleRow);
    } else if (matchesTime(ruleRow, minute, ctx.express)) {
      const match = applicable(ruleRow, items);
      if (match !== undefined) {
        const priority = priorities.get(ruleRow.ruleId) ?? fail('PRICING_CONFIGURATION_AMBIGUOUS', 'priority');
        (ruleRow.kind === 'EXPRESS' ? express : temporal).push({ match, priority });
      }
    }
  }

  const nonShowcaseApplied: AppliedRuleV2[] = [];
  for (const match of [winner(temporal), winner(express)]) {
    if (match !== undefined) { nonShowcaseApplied.push({ match, adjustment: null, evidence: null, showcase: false }); }
  }
  if (recordsList.length !== adjustments.length) { unauthorized('evidence'); }
  const records = new Map(recordsList.map((v) => [v.adjustmentId, v]));
  for (const adj of adjustments) {
    const ruleRow = manual.get(adj.ruleId) ?? unauthorized('manualRule');
    const match = applicable(ruleRow, items) ?? unauthorized('ruleEligibility');
    nonShowcaseApplied.push({ match, adjustment: adj, evidence: records.get(adj.id) ?? unauthorized('evidence'), showcase: false });
  }
  for (const [index, current] of nonShowcaseApplied.entries()) {
    for (const other of nonShowcaseApplied.slice(0, index)) {
      if (!allows.has(pairKey(current.match.rule.ruleId, other.match.rule.ruleId))) {
        if (current.adjustment !== null || other.adjustment !== null) { unauthorized('compatibility'); }
        fail('PRICING_CONFIGURATION_AMBIGUOUS', 'compatibility');
      }
    }
  }
  nonShowcaseApplied.sort((a, b) => compare(a.match.rule.ruleId, b.match.rule.ruleId));

  // Showcase discount buttons (D122): skip compatibility matrix and PricingEvidence,
  // never overlap with adjustments, and sort canonically by (showcaseButtonOrder ASC, ruleId ASC).
  const showcaseApplied: AppliedRuleV2[] = [];
  for (const ruleId of showcaseDiscountRuleIds) {
    const ruleRow = allRules.get(ruleId);
    if (!ruleRow || ruleRow.kind !== 'DISCOUNT' || !ruleRow.showcaseButtonEnabled) {
      fail('SHOWCASE_DISCOUNT_NOT_ALLOWED', 'showcaseDiscountRuleIds');
    }
    const match = applicable(ruleRow, items);
    if (match === undefined) {
      fail('SHOWCASE_DISCOUNT_NOT_ALLOWED', 'showcaseDiscountRuleIds');
    }
    showcaseApplied.push({ match, adjustment: null, evidence: null, showcase: true });
  }
  showcaseApplied.sort((a, b) =>
    ((a.match.rule.showcaseButtonOrder ?? 0) - (b.match.rule.showcaseButtonOrder ?? 0))
    || compare(a.match.rule.ruleId, b.match.rule.ruleId),
  );

  return [...nonShowcaseApplied, ...showcaseApplied];
}

function authorize(
  input: PricingInputV2,
  ruleRow: PricingRuleV2,
  adj: PricingAdjustment,
  ev: PricingEvidence,
  baseMinor: string,
  cappedMinor: string,
): void {
  const { context: ctx, policy: p } = input;
  const overLimit = BigInt(cappedMinor) > BigInt(p.maxManualDeltaMinor);
  if (ev.calculationId !== ctx.calculationId || ev.adjustmentId !== adj.id
      || ev.cityId !== ctx.cityId || ev.policyVersionId !== p.id || ev.ruleVersionId !== ruleRow.id
      || ev.currency !== p.currency || ev.baseMinor !== baseMinor || ev.appliedMinor !== cappedMinor
      || ev.reason !== adj.reason || ev.decision !== (overLimit ? 'OVER_LIMIT_APPROVED' : 'WITHIN_LIMIT')) {
    unauthorized('evidence');
  }
}

function ruleComponent(kind: PricingRuleV2['kind'], showcase: boolean): PricingRuleComponentV2 {
  if (showcase) { return 'showcaseDiscounts'; }
  switch (kind) {
    case 'EVENING': case 'NIGHT': return 'timeSurcharge';
    case 'EXPRESS': return 'expressSurcharge';
    case 'SURCHARGE': return 'approvedSurcharges';
    case 'DISCOUNT': return 'approvedDiscounts';
  }
}

function priceRuleV2(input: PricingInputV2, applied: AppliedRuleV2, index: number): PricingRuleLineV2 {
  const { match: { rule: ruleRow, base, matchingLineIds }, adjustment: adj, evidence: ev, showcase } = applied;
  const baseMinor = checked(base).toString();
  const denominator = ruleRow.fixedMinor === null ? 10000n : 1n;
  const numerator = ruleRow.fixedMinor === null
    ? base * BigInt(ruleRow.rateBps ?? fail('INVALID_INPUT', 'method'))
    : BigInt(ruleRow.fixedMinor);
  const amount = checked(rounded(numerator, denominator, input.policy.roundingMode));
  const floor = ruleRow.minDelta === null ? null : BigInt(ruleRow.minDelta);
  const cap = ruleRow.maxDelta === null ? null : BigInt(ruleRow.maxDelta);
  const floored = floor !== null && amount < floor ? floor : amount;
  const capped = checked(cap !== null && floored > cap ? cap : floored);
  const cappedMinor = capped.toString();
  if (adj !== null) {
    authorize(input, ruleRow, adj, ev ?? unauthorized('evidence'), baseMinor, cappedMinor);
  }
  return Object.freeze({
    source: 'RULE',
    component: ruleComponent(ruleRow.kind, showcase),
    showcase,
    label: ruleRow.title,
    ordinal: index + 1,
    key: `rule:${ruleRow.ruleId}`,
    ruleId: ruleRow.ruleId,
    ruleVersionId: ruleRow.id,
    adjustmentId: adj?.id ?? null,
    evidenceId: ev?.id ?? null,
    reason: adj?.reason ?? null,
    matchingLineIds,
    baseMinor,
    rawNumerator: numerator.toString(),
    denominator: denominator.toString(),
    roundedMinor: amount.toString(),
    cappedMinor,
    appliedMinor: cappedMinor,
  });
}

/** Deterministic BigInt pricing engine v2 (`D121`–`D123`). */
export function calculatePricingV2(value: unknown): PricingResultV2 {
  const input = normalizePricingInputV2(value);
  const items = input.items.map((itemRow, index) =>
    priceItemV2(itemRow, input.policy.roundingMode, input.masterMarkupBps, input.policy.itemRoundingStepMinor, index),
  );
  const lines: PricingLineV2[] = items.map(({ line }) => line);
  const applied = selectRulesV2(input, items);
  lines.push(...applied.map((ruleEntry, index) => priceRuleV2(input, ruleEntry, items.length + index)));

  let catalogSubtotal = 0n;
  let rawMarkedUpTotal = 0n;
  for (const entry of items) {
    catalogSubtotal = checked(catalogSubtotal + entry.catalogBase);
    rawMarkedUpTotal = checked(rawMarkedUpTotal + entry.rawMarkedUp);
  }

  const amounts = {
    travel: 0n,
    diagnostics: 0n,
    works: 0n,
    parts: 0n,
    timeSurcharge: 0n,
    expressSurcharge: 0n,
    approvedSurcharges: 0n,
    approvedDiscounts: 0n,
    showcaseDiscounts: 0n,
  };
  for (const line of lines) {
    amounts[line.component] = checked(amounts[line.component] + BigInt(line.appliedMinor));
  }

  const presentedSubtotal = checked(amounts.travel + amounts.diagnostics + amounts.works + amounts.parts);
  const masterMarkupTotal = checked(rawMarkedUpTotal - catalogSubtotal);
  const roundingTotal = presentedSubtotal - rawMarkedUpTotal;
  const preDiscountSubtotal = checked(
    presentedSubtotal + amounts.timeSurcharge + amounts.expressSurcharge + amounts.approvedSurcharges,
  );
  const referralDiscount = BigInt(input.referralDiscountMinor);
  const bonusWalletRedeem = BigInt(input.bonusWalletRedeemMinor);
  const totalDiscounts = amounts.approvedDiscounts + amounts.showcaseDiscounts + referralDiscount + bonusWalletRedeem;
  const rawTotal = preDiscountSubtotal - totalDiscounts;
  const floorClamped = rawTotal < 0n ? checked(-rawTotal) : 0n;
  const total = rawTotal < 0n ? 0n : checked(rawTotal);

  const breakdown = Object.freeze({
    travel: amounts.travel.toString(),
    diagnostics: amounts.diagnostics.toString(),
    works: amounts.works.toString(),
    parts: amounts.parts.toString(),
    timeSurcharge: amounts.timeSurcharge.toString(),
    expressSurcharge: amounts.expressSurcharge.toString(),
    approvedSurcharges: amounts.approvedSurcharges.toString(),
    approvedDiscounts: amounts.approvedDiscounts.toString(),
    catalogSubtotalMinor: catalogSubtotal.toString(),
    masterMarkupTotalMinor: masterMarkupTotal.toString(),
    roundingTotalMinor: roundingTotal.toString(),
    presentedSubtotalMinor: presentedSubtotal.toString(),
    preDiscountSubtotalMinor: preDiscountSubtotal.toString(),
    showcaseDiscounts: amounts.showcaseDiscounts.toString(),
    referralDiscountMinor: referralDiscount.toString(),
    bonusWalletRedeemMinor: bonusWalletRedeem.toString(),
    floorClampedMinor: floorClamped.toString(),
  });

  return Object.freeze({
    input,
    lines: Object.freeze(lines),
    breakdown,
    totalMinor: total.toString(),
  });
}

/**
 * Client-facing quote projection (`D121`/`D122`).
 * Physically omits `catalogBaseMinor`, `masterMarkupBps`, `rawMarkedUpMinor`,
 * `roundingDeltaMinor`, `catalogSubtotalMinor`, `masterMarkupTotalMinor`, `roundingTotalMinor`,
 * and catalog `unitPriceMinor`.
 */
export function toClientQuoteProjection(result: PricingResultV2): ClientQuoteProjectionV2 {
  const itemMetaByLineId = new Map(result.input.items.map((itemRow) => [itemRow.lineId, itemRow]));
  const items: ClientQuoteItemV2[] = [];
  const discounts: ClientQuoteDiscountV2[] = [];

  for (const line of result.lines) {
    if (line.source === 'ITEM') {
      const meta = itemMetaByLineId.get(line.lineId);
      if (meta === undefined) {
        fail('INVALID_INPUT', 'lineId');
      }
      items.push(Object.freeze({
        lineId: line.lineId,
        itemId: line.itemId,
        kind: meta.kind,
        component: line.component,
        title: meta.title,
        unit: meta.unit,
        quantity: meta.quantity,
        presentedMinor: line.appliedMinor,
      }));
    } else if ((line.component === 'showcaseDiscounts' || line.component === 'approvedDiscounts')
        && BigInt(line.appliedMinor) > 0n) {
      discounts.push(Object.freeze({
        label: line.label,
        amountMinor: line.appliedMinor,
        kind: line.showcase ? 'SHOWCASE' : 'APPROVED',
      }));
    }
  }

  if (BigInt(result.breakdown.referralDiscountMinor) > 0n) {
    discounts.push(Object.freeze({
      label: 'Реферальная скидка',
      amountMinor: result.breakdown.referralDiscountMinor,
      kind: 'REFERRAL',
    }));
  }
  if (BigInt(result.breakdown.bonusWalletRedeemMinor) > 0n) {
    discounts.push(Object.freeze({
      label: 'Списание бонусных рублей',
      amountMinor: result.breakdown.bonusWalletRedeemMinor,
      kind: 'BONUS_WALLET',
    }));
  }

  const totalSavings = BigInt(result.breakdown.preDiscountSubtotalMinor) - BigInt(result.totalMinor);
  return Object.freeze({
    calculationId: result.input.context.calculationId,
    cityId: result.input.context.cityId,
    currency: result.input.policy.currency,
    taxDisplay: result.input.policy.taxDisplay,
    items: Object.freeze(items),
    timeSurchargeMinor: result.breakdown.timeSurcharge,
    expressSurchargeMinor: result.breakdown.expressSurcharge,
    approvedSurchargesMinor: result.breakdown.approvedSurcharges,
    preDiscountSubtotalMinor: result.breakdown.preDiscountSubtotalMinor,
    discounts: Object.freeze(discounts),
    totalSavingsMinor: totalSavings.toString(),
    totalMinor: result.totalMinor,
  });
}
