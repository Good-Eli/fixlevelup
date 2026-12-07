import { decodeP04Body, type P04Body, type P04Data, type P04MutationOperation } from '@fixlevelup/p03-contracts/p04';
import { choice, optional, value } from '../management-ui';
import { FormError } from '../p0305-client';

export const ITEM_KINDS = ['WORK', 'PART', 'MATERIAL', 'TRAVEL', 'DIAGNOSTICS'] as const;
export const RULE_METHODS = ['FIXED', 'RATE'] as const;
export const RULE_BASES = ['WORKS', 'WORKS_AND_PARTS', 'ORDER_BASE'] as const;
export const ROUNDING_MODES = ['HALF_UP', 'DOWN'] as const;
export const YES_NO = ['yes', 'no'] as const;
export const ITEM_ROUNDING_STEPS = ['1', '100', '500', '1000', '5000', '10000', '50000'] as const;
export const REFERRAL_REWARD_MODES = ['BONUS_WALLET', 'CASHBACK_PAYOUT'] as const;
export const REFERRAL_SAME_ADDRESS_POLICIES = ['WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH'] as const;
export const POLICY_LIMITS = { units: 32, priorities: 64, compatibilities: 128 } as const;
export type RoundingMode = typeof ROUNDING_MODES[number];
export type ItemRoundingStepMinor = typeof ITEM_ROUNDING_STEPS[number];
export type ReferralRewardMode = typeof REFERRAL_REWARD_MODES[number];
export type ReferralSameAddressPolicy = typeof REFERRAL_SAME_ADDRESS_POLICIES[number];
export const ITEM_ROUNDING_STEP_LABELS: Readonly<Record<ItemRoundingStepMinor, string>> = {
  '1': '1 коп. (без округления до рублей)',
  '100': '1 ₽ (100 коп.)',
  '500': '5 ₽ (500 коп.)',
  '1000': '10 ₽ (1 000 коп.)',
  '5000': '50 ₽ (5 000 коп.)',
  '10000': '100 ₽ (10 000 коп.)',
  '50000': '500 ₽ (50 000 коп.)',
};
export const REFERRAL_REWARD_MODE_LABELS: Readonly<Record<ReferralRewardMode, string>> = {
  BONUS_WALLET: 'Копилка бонусных рублей (BONUS_WALLET)',
  CASHBACK_PAYOUT: 'Живой кешбэк (CASHBACK_PAYOUT)',
};
export const REFERRAL_SAME_ADDRESS_LABELS: Readonly<Record<ReferralSameAddressPolicy, string>> = {
  WALLET_FREE_CASHBACK_REVIEW: 'Баллы свободно, кешбэк на проверке CRM (WALLET_FREE_CASHBACK_REVIEW)',
  ALLOW_BOTH: 'Разрешать оба режима без проверки (ALLOW_BOTH)',
  FORCE_WALLET_ON_MATCH: 'Принудительно в копилку при совпадении адреса (FORCE_WALLET_ON_MATCH)',
};
export type RuleKind = P04Data<'cityRules'>['items'][number]['kind'];
export type CityFault = P04Data<'cityFaults'>['items'][number];
export type Label = { readonly id: string; readonly code: string; readonly title?: string };
export type PolicyRows = { readonly units: number; readonly priorities: number; readonly compatibilities: number };
export type MarkupPreview = {
  readonly catalogBaseMinor: string;
  readonly rawMarkedUpMinor: string;
  readonly presentedMinor: string;
  readonly roundingDeltaMinor: string;
};

export function minor(raw: FormDataEntryValue | null, required: true): string;
export function minor(raw: FormDataEntryValue | null, required?: false): string | null;
export function minor(raw: FormDataEntryValue | null, required = false) {
  if (!required && (raw === null || raw === '')) { return null; }
  if (typeof raw !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(raw) || BigInt(raw) > 9223372036854775807n) {
    throw new FormError('Укажите целую сумму от 0 до 9223372036854775807 без пробелов и ведущих нулей.');
  }
  return raw;
}

export function utc(raw: FormDataEntryValue | null, required: true): string;
export function utc(raw: FormDataEntryValue | null, required?: false): string | null;
export function utc(raw: FormDataEntryValue | null, required = false) {
  if (!required && (raw === null || raw === '')) { return null; }
  if (typeof raw !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw)
      || !Number.isFinite(Date.parse(raw)) || new Date(raw).toISOString() !== raw) {
    throw new FormError('Укажите точное время UTC: ГГГГ-ММ-ДДTчч:мм:сс.мммZ.');
  }
  return raw;
}

function currency(form: FormData) {
  const raw = form.get('currency');
  if (typeof raw !== 'string' || !/^[A-Z]{3}$/.test(raw)) { throw new FormError('Валюта — три заглавные латинские буквы.'); }
  return raw;
}
function parseInteger(raw: string, min: number, max: number) {
  if (!/^(0|[1-9]\d*)$/.test(raw) || raw.length > String(max).length) {
    throw new FormError(`Укажите целое число от ${String(min)} до ${String(max)}.`);
  }
  const result = Number(raw);
  if (result < min || result > max) { throw new FormError(`Укажите целое число от ${String(min)} до ${String(max)}.`); }
  return result;
}
function integer(form: FormData, key: string, min: number, max: number) {
  const raw = form.get(key);
  if (typeof raw !== 'string') {
    throw new FormError(`Укажите целое число от ${String(min)} до ${String(max)}.`);
  }
  return parseInteger(raw, min, max);
}

const MAX_INT64 = 9223372036854775807n;

/** Exact decimal string parser for rubles/kopecks -> INT64 minor units string without floats. */
export function rublesToMinor(text: string): string {
  const trimmed = text.trim();
  const match = /^(0|[1-9]\d*)(?:[.,](\d{1,2}))?$/.exec(trimmed);
  if (!match) {
    throw new FormError('Укажите сумму в рублях (например, 500 или 150.50).');
  }
  const rubles = BigInt(match[1] ?? '0');
  const kopecks = BigInt((match[2] ?? '').padEnd(2, '0'));
  const total = rubles * 100n + kopecks;
  if (total > MAX_INT64) {
    throw new FormError('Сумма превышает допустимый предел.');
  }
  return total.toString();
}

/** Exact integer parser for markup percent (0..100, step 0.5%) -> 0..10000 bps without floats. */
export function percentToBps(text: string): number {
  const trimmed = text.trim();
  const match = /^(0|[1-9]\d*)(?:[.,]([05]))?$/.exec(trimmed);
  if (!match) {
    throw new FormError('Укажите процент от 0 до 100 с шагом 0.5%.');
  }
  const bps = Number(match[1]) * 100 + (match[2] === '5' ? 50 : 0);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10000) {
    throw new FormError('Укажите процент от 0 до 100 с шагом 0.5%.');
  }
  return bps;
}

function divideRound(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return mode === 'HALF_UP' && remainder * 2n >= denominator ? quotient + 1n : quotient;
}

/** Pure BigInt preview of master markup and per-item step rounding matching calculatePricingV2. */
export function previewMarkupRounding(
  baseMinor: string,
  markupBps: number,
  stepMinor: string,
  roundingMode: RoundingMode,
): MarkupPreview {
  if (!/^(?:0|[1-9]\d{0,18})$/.test(baseMinor) || BigInt(baseMinor) > MAX_INT64) {
    throw new FormError('Укажите корректную базовую сумму в минорных единицах.');
  }
  if (!Number.isSafeInteger(markupBps) || markupBps < 0 || markupBps > 10000) {
    throw new FormError('Наценка должна быть от 0 до 10000 б.п.');
  }
  const validStep = ITEM_ROUNDING_STEPS.find(step => step === stepMinor);
  if (validStep === undefined) {
    throw new FormError('Выберите допустимый шаг авто-округления.');
  }
  const catalogBase = BigInt(baseMinor);
  if (catalogBase === 0n) {
    return {
      catalogBaseMinor: '0',
      rawMarkedUpMinor: '0',
      presentedMinor: '0',
      roundingDeltaMinor: '0',
    };
  }
  const rawMarkedUp = divideRound(catalogBase * (10000n + BigInt(markupBps)), 10000n, roundingMode);
  const step = BigInt(validStep);
  const presented = step === 1n ? rawMarkedUp : divideRound(rawMarkedUp, step, roundingMode) * step;
  if (rawMarkedUp > MAX_INT64 || presented > MAX_INT64) {
    throw new FormError('Итоговая сумма превышает допустимый предел.');
  }
  return {
    catalogBaseMinor: catalogBase.toString(),
    rawMarkedUpMinor: rawMarkedUp.toString(),
    presentedMinor: presented.toString(),
    roundingDeltaMinor: (presented - rawMarkedUp).toString(),
  };
}

export function formatMinorRubles(minorStr: string): string {
  const negative = minorStr.startsWith('-');
  const abs = BigInt(negative ? minorStr.slice(1) : minorStr);
  const rubles = abs / 100n;
  const kopecks = abs % 100n;
  return `${negative ? '-' : ''}${rubles.toString()}.${kopecks.toString().padStart(2, '0')} ₽`;
}

export function formatBpsPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = bps % 100;
  return frac === 0 ? `${String(whole)}%` : `${String(whole)}.${String(frac).padStart(2, '0').replace(/0+$/, '')}%`;
}

export function body<Op extends P04MutationOperation>(operation: Op, input: P04Body<NoInfer<Op>>): P04Body<Op> {
  try { return decodeP04Body(operation, input); }
  catch { throw new FormError('Проверьте ограничения и связи между полями.'); }
}

export function rangeOrder(min: string | null, max: string | null) {
  if (min !== null && max !== null && BigInt(min) > BigInt(max)) {
    throw new FormError('Минимум не может превышать максимум.');
  }
}
export function schedule(form: FormData, field: 'validFrom' | 'at') {
  const at = utc(form.get(field), true);
  const validUntil = utc(form.get('validUntil'));
  if (validUntil !== null && validUntil <= at) { throw new FormError('Конец действия должен быть позже начала.'); }
  return { at, validUntil, sourceRef: value(form, 'sourceRef', 200) };
}
export function fixedFields(form: FormData) {
  const amountMinor = minor(form.get('amountMinor'), true);
  const zeroBasis = amountMinor === '0' ? value(form, 'zeroBasis', 200) : null;
  if (amountMinor !== '0' && optional(form, 'zeroBasis') !== null) { throw new FormError('Обоснование заполняется только для нулевой цены.'); }
  const cur = currency(form);
  return amountMinor === '0' && zeroBasis !== null
    ? { amountMinor, zeroBasis, currency: cur } as const : { amountMinor, zeroBasis: null, currency: cur } as const;
}
export function estimateFields(form: FormData) {
  const minMinor = minor(form.get('minMinor'), true);
  const maxMinor = minor(form.get('maxMinor'), true);
  rangeOrder(minMinor, maxMinor);
  const conditions = optional(form, 'conditions');
  return { title: value(form, 'title', 160), currency: currency(form), minMinor, maxMinor,
    conditions, disclaimer: value(form, 'disclaimer', 500) };
}
/** `D114`: the optional symptom of the selected category, read from the city route. */
export function estimateCreateFields(form: FormData, categories: readonly Label[], faults: readonly CityFault[]) {
  const code = value(form, 'code', 64, false);
  if (code.length < 2 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(code)) { throw new FormError('Проверьте код диапазона.'); }
  const categoryId = selectedLabel(form.get('categoryId'), categories);
  const rawFault = form.get('faultId');
  if (rawFault === null || rawFault === '') { return { code, categoryId }; }
  const fault = faults.find(option => option.id === rawFault);
  if (fault === undefined) { throw new FormError('Выберите симптом из текущего списка города.'); }
  if (fault.categoryId !== categoryId) { throw new FormError('Симптом должен относиться к выбранной категории.'); }
  return { code, categoryId, faultId: fault.id };
}
/** `D114`: the optional `⚡ ЭКСПРЕСС` threshold; the contract default (`120`) applies when blank. */
export function expressThreshold(form: FormData) {
  const raw = optional(form, 'expressThresholdMinutes');
  if (raw === null) { return null; }
  if (!/^(0|[1-9]\d*)$/.test(raw)) { throw new FormError('Порог ЭКСПРЕСС — целое число минут от 15 до 1440.'); }
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 1440) {
    throw new FormError('Порог ЭКСПРЕСС — целое число минут от 15 до 1440.');
  }
  return minutes;
}

export function selectedLabel(raw: FormDataEntryValue | null, labels: readonly Label[]) {
  const entry = labels.find(option => option.id === raw);
  if (entry === undefined) { throw new FormError('Выберите запись из текущего списка.'); }
  return entry.id;
}
export function localMinute(raw: FormDataEntryValue | null) {
  if (typeof raw !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
    throw new FormError('Укажите местное время в формате чч:мм.');
  }
  return Number(raw.slice(0, 2)) * 60 + Number(raw.slice(3));
}
export function ruleFields(form: FormData, kind: RuleKind, categories: readonly Label[]) {
  const minBase = minor(form.get('minBase')); const maxBase = minor(form.get('maxBase'));
  const minDelta = minor(form.get('minDelta')); const maxDelta = minor(form.get('maxDelta'));
  rangeOrder(minBase, maxBase); rangeOrder(minDelta, maxDelta);
  const categoryIds = form.getAll('categoryIds').map(raw => selectedLabel(raw, categories));
  const shared = { title: value(form, 'title', 160), base: choice(form, 'base', RULE_BASES), currency: currency(form), minBase,
    maxBase, minDelta, maxDelta, categoryIds };
  const method = choice(form, 'method', RULE_METHODS);
  if (optional(form, method === 'FIXED' ? 'rateBps' : 'fixedMinor') !== null) {
    throw new FormError('Заполните значение только для выбранного метода.');
  }
  const calculation = method === 'FIXED'
    ? { method, fixedMinor: minor(form.get('fixedMinor'), true), rateBps: null } as const
    : { method, fixedMinor: null, rateBps: integer(form, 'rateBps', 1, 10000) } as const;
  if (kind === 'DISCOUNT') {
    const showcaseButtonEnabled = form.get('showcaseButtonEnabled') === 'on';
    const rawOrder = optional(form, 'showcaseButtonOrder');
    if (!showcaseButtonEnabled) {
      if (rawOrder !== null) {
        throw new FormError('Порядок кнопки указывается только при включённой показательной скидке.');
      }
      return { ...shared, ...calculation, kind };
    }
    const showcaseButtonOrder = parseInteger(rawOrder ?? '', 0, 99);
    return { ...shared, ...calculation, kind, showcaseButtonEnabled: true, showcaseButtonOrder };
  }
  if (kind !== 'EVENING' && kind !== 'NIGHT') { return { ...shared, ...calculation, kind }; }
  const startMinute = localMinute(form.get('startMinute'));
  const endMinute = localMinute(form.get('endMinute'));
  const wrapsMidnight = choice(form, 'wrapsMidnight', YES_NO) === 'yes';
  if (startMinute === endMinute || wrapsMidnight !== (startMinute > endMinute)) {
    throw new FormError('Границы окна должны различаться; явно укажите, пересекает ли оно полночь.');
  }
  return { ...shared, ...calculation, kind, startMinute, endMinute, wrapsMidnight };
}

export function policyFields(form: FormData, rows: PolicyRows, rules: readonly Label[]) {
  if (rows.units < 1 || rows.units > POLICY_LIMITS.units || rows.priorities > POLICY_LIMITS.priorities
      || rows.compatibilities > POLICY_LIMITS.compatibilities) { throw new FormError('Проверьте количество строк политики.'); }
  const units = new Map<string, number>();
  for (let i = 0; i < rows.units; i++) {
    const key = form.get(`unit-${String(i)}`);
    if (typeof key !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(key) || key.length > 24 || units.has(key)) {
      throw new FormError('Коды единиц должны быть уникальны (строчные латинские буквы, цифры и дефис).');
    }
    units.set(key, integer(form, `scale-${String(i)}`, 0, 6));
  }
  const priorities = Array.from({ length: rows.priorities }, (_, i) => ({
    ruleId: selectedLabel(form.get(`priority-rule-${String(i)}`), rules), priority: integer(form, `priority-${String(i)}`, 0, 1_000_000),
  }));
  const compatibilities = Array.from({ length: rows.compatibilities }, (_, i) => ({
    leftRuleId: selectedLabel(form.get(`left-rule-${String(i)}`), rules), rightRuleId: selectedLabel(form.get(`right-rule-${String(i)}`), rules),
  }));
  if (new Set(priorities.map(row => row.ruleId)).size !== priorities.length || compatibilities.some(row => row.leftRuleId === row.rightRuleId)
      || new Set(compatibilities.map(row => [row.leftRuleId, row.rightRuleId].sort().join(':'))).size !== compatibilities.length) {
    throw new FormError('Приоритеты не должны повторять правило, а пары — повторяться или ссылаться на одно правило дважды.');
  }
  const express = expressThreshold(form);
  const rawWarrantyMin = optional(form, 'warrantyMinMonths');
  const rawWarrantyMax = optional(form, 'warrantyMaxMonths');
  if ((rawWarrantyMin === null) !== (rawWarrantyMax === null)) {
    throw new FormError('Укажите обе границы гарантийного коридора или оставьте оба поля пустыми.');
  }
  const warranty = rawWarrantyMin !== null && rawWarrantyMax !== null
    ? (() => {
      const warrantyMinMonths = parseInteger(rawWarrantyMin, 1, 60);
      const warrantyMaxMonths = parseInteger(rawWarrantyMax, 1, 60);
      if (warrantyMinMonths > warrantyMaxMonths) {
        throw new FormError('Минимальный срок гарантии не может превышать максимальный.');
      }
      return { warrantyMinMonths, warrantyMaxMonths };
    })()
    : {};
  const rawMarkup = optional(form, 'maxMasterMarkupBps');
  const maxMasterMarkupBps = rawMarkup === null ? 0 : percentToBps(rawMarkup);
  const rawStep = optional(form, 'itemRoundingStepMinor');
  const itemRoundingStepMinor = rawStep === null ? '1' : ITEM_ROUNDING_STEPS.find(step => step === rawStep);
  if (itemRoundingStepMinor === undefined) {
    throw new FormError('Выберите допустимый шаг авто-округления.');
  }
  const referralEnabled = form.get('referralEnabled') === 'on';
  const rawRewardMode = optional(form, 'referralRewardMode');
  const referralRewardMode = rawRewardMode === null
    ? 'BONUS_WALLET'
    : REFERRAL_REWARD_MODES.find(mode => mode === rawRewardMode);
  if (referralRewardMode === undefined) {
    throw new FormError('Выберите допустимый режим реферальной награды.');
  }
  const rawFriendDiscount = optional(form, 'referralFriendDiscountMinor');
  const referralFriendDiscountMinor = rawFriendDiscount === null ? '0' : rublesToMinor(rawFriendDiscount);
  const rawReferrerReward = optional(form, 'referralReferrerRewardMinor');
  const referralReferrerRewardMinor = rawReferrerReward === null ? '0' : rublesToMinor(rawReferrerReward);
  const rawSameAddress = optional(form, 'referralSameAddressPolicy');
  const referralSameAddressPolicy = rawSameAddress === null
    ? 'WALLET_FREE_CASHBACK_REVIEW'
    : REFERRAL_SAME_ADDRESS_POLICIES.find(policy => policy === rawSameAddress);
  if (referralSameAddressPolicy === undefined) {
    throw new FormError('Выберите допустимое правило при совпадении адреса.');
  }
  if (referralEnabled && BigInt(referralFriendDiscountMinor) === 0n && BigInt(referralReferrerRewardMinor) === 0n) {
    throw new FormError('При включении реферальной программы укажите скидку другу или награду пригласившему больше 0 ₽.');
  }
  return { currency: currency(form), taxDisplay: value(form, 'taxDisplay', 200), roundingMode: choice(form, 'roundingMode', ROUNDING_MODES),
    units: Object.fromEntries(units), maxManualDeltaMinor: minor(form.get('maxManualDeltaMinor'), true), priorities, compatibilities,
    ...(express === null ? {} : { expressThresholdMinutes: express }),
    ...warranty,
    ...(maxMasterMarkupBps === 0 ? {} : { maxMasterMarkupBps }),
    ...(itemRoundingStepMinor === '1' ? {} : { itemRoundingStepMinor }),
    ...(referralEnabled ? { referralEnabled: true } : {}),
    ...(referralRewardMode === 'BONUS_WALLET' ? {} : { referralRewardMode }),
    ...(referralFriendDiscountMinor === '0' ? {} : { referralFriendDiscountMinor }),
    ...(referralReferrerRewardMinor === '0' ? {} : { referralReferrerRewardMinor }),
    ...(referralSameAddressPolicy === 'WALLET_FREE_CASHBACK_REVIEW' ? {} : { referralSameAddressPolicy }),
  };
}

export type TemporalRevision = Pick<P04Data<'fixedGet'>, 'id' | 'cityId' | 'cityVersionId' | 'seriesId' | 'version'
  | 'validFrom' | 'validUntil' | 'effectiveUntil' | 'publishedAt'>;
export function sameRevision(a: TemporalRevision, b: TemporalRevision) {
  return a.id === b.id && a.seriesId === b.seriesId && a.cityId === b.cityId && a.cityVersionId === b.cityVersionId
    && a.version === b.version && a.validFrom === b.validFrom && a.validUntil === b.validUntil
    && a.effectiveUntil === b.effectiveUntil && a.publishedAt === b.publishedAt;
}
export function periodStatus(row: TemporalRevision, now: string) {
  if (row.validFrom > now) { return 'Запланирована'; }
  if (row.effectiveUntil !== null && row.effectiveUntil <= now) { return 'Завершена'; }
  return row.validUntil === row.effectiveUntil ? 'Действует' : 'Действует до запланированного закрытия';
}
export function isClosable(row: TemporalRevision, now: string) {
  return row.validFrom <= now && row.validUntil === row.effectiveUntil && (row.effectiveUntil === null || now < row.effectiveUntil);
}
export function closeAt(row: TemporalRevision, at: string, now: string) {
  if (!isClosable(row, now) || at <= now || (row.effectiveUntil !== null && at >= row.effectiveUntil)) {
    throw new FormError('Граница должна быть в будущем и внутри действующего интервала. Перезагрузите историю при изменении периода.');
  }
  return at;
}
