/**
 * P07-ADAPTER-CORE · read-only ориентир стоимости и тарифные плашки для Превью `А2`
 * (docs/P07-ADAPTER-CONTRACT.md §1.2, §2.7, §2.8.5 п.2; docs/P07-MAX-CONTRACT.md §5.3; D114).
 *
 * Модуль НИЧЕГО не пишет в БД и не считает договорную смету (`quotes` — P11A):
 * он показывает некоммерческий ориентир «от … до … ₽» по ОПУБЛИКОВАННЫМ и
 * действующим на `now` записям P04 в часовом поясе города:
 *
 *   1. база — САМАЯ ДОРОГАЯ вилка среди отмеченных симптомов `faultIds`
 *      (максимум по `(max_minor DESC, min_minor DESC)`), чтобы признаки одного
 *      узла не суммировались; иначе — вилка категории (`fault_id IS NULL`);
 *   2. `express_threshold_minutes` (по умолчанию `120`) и `rounding_mode` —
 *      из действующей `pricing_policy_versions`;
 *   3. правила `EXPRESS` / `EVENING` / `NIGHT` — из `price_rule_versions` с
 *      фильтром `price_rule_scopes` (без категории либо включает `categoryId`),
 *      с учётом `wraps_midnight`, `price_rule_priorities` и
 *      `price_rule_compatibilities`;
 *   4. надбавки `FIXED`/`RATE` (б.п.) с `min_base..max_base` и
 *      `min_delta..max_delta` начисляются ОТДЕЛЬНО на обе границы вилки;
 *   5. обязательный `disclaimer` из P04 всегда возвращается вместе с числом.
 */
import { P07_MAX_VISIT_WINDOWS, P07_MAX_WINDOW_MS, type P07VisitWindow } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import { p044Columns } from '../../pricing/repository/columns.js';
import { containsAt, effectiveEnd } from '../../pricing/repository/read-support.js';

export type ActiveTariffBadge = 'EXPRESS' | 'EVENING' | 'NIGHT';

export const ACTIVE_TARIFF_BADGES: readonly ActiveTariffBadge[] = Object.freeze(['EXPRESS', 'EVENING', 'NIGHT']);

/** Нейтральная строка, когда вилки в городе нет: число не выдумывается. */
export const ESTIMATE_NEUTRAL_TEXT = 'Ориентир уточнит менеджер после проверки';
/** Префикс числового ориентира (§2.8.5, MAX §5.3). */
export const ESTIMATE_LABEL_PREFIX = 'Ориентир по прайсу';
/** Значение по умолчанию для порога `⚡ ЭКСПРЕСС` (`D114`). */
export const DEFAULT_EXPRESS_THRESHOLD_MINUTES = 120;
export const EXPRESS_THRESHOLD_MIN_MINUTES = 15;
export const EXPRESS_THRESHOLD_MAX_MINUTES = 1440;

export type RoundingMode = 'HALF_UP' | 'DOWN';
/** Small amounts retain their numeric representation. Wider values use exact decimal strings. */
type MinorAmount = number | string;
const BASIS_POINTS = 10_000n;

export type EstimatePreviewErrorCode = 'INVALID_INPUT';

export class EstimatePreviewError extends Error {
  constructor(readonly code: EstimatePreviewErrorCode) {
    super(`Estimate preview error: ${code}`);
    this.name = 'EstimatePreviewError';
  }
}

/** Опубликованная запись P04 (`public_price_estimates` + серия). */
export interface PublicEstimateRecord {
  readonly seriesId: string;
  readonly cityId: string;
  readonly categoryId: string;
  /** `null` — базовая вилка категории (`fault_id IS NULL`). */
  readonly faultId: string | null;
  readonly version: number;
  readonly publishedAt: string;
  readonly validFrom: string;
  readonly validUntil: string | null;
  readonly minMinor: MinorAmount;
  readonly maxMinor: MinorAmount;
  readonly currency: string;
  readonly disclaimer: string;
}

/** Действующая политика цен города (`pricing_policy_versions`). */
export interface PricingPolicyRecord {
  readonly id: string;
  readonly cityId: string;
  readonly version: number;
  readonly validFrom: string;
  readonly validUntil: string | null;
  /** `null`/отсутствие колонки до `044` трактуется как `120`. */
  readonly expressThresholdMinutes: number | null;
  readonly roundingMode: RoundingMode;
}

/** Действующая версия городского правила (`price_rule_versions`). */
export interface PriceRuleRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly kind: 'EXPRESS' | 'EVENING' | 'NIGHT' | 'SURCHARGE' | 'DISCOUNT';
  readonly method: 'FIXED' | 'RATE';
  readonly currency: string;
  readonly validFrom: string;
  readonly validUntil: string | null;
  readonly fixedMinor: MinorAmount | null;
  /** Ставка в базисных пунктах (`RATE`), 1..10000. */
  readonly rateBps: number | null;
  readonly minBase: MinorAmount | null;
  readonly maxBase: MinorAmount | null;
  readonly minDelta: MinorAmount | null;
  readonly maxDelta: MinorAmount | null;
  readonly startMinute: number | null;
  readonly endMinute: number | null;
  readonly wrapsMidnight: boolean | null;
}

export interface PriceRuleScopeRecord {
  readonly ruleVersionId: string;
  readonly categoryId: string;
}

export interface PriceRulePriorityRecord {
  readonly ruleId: string;
  readonly priority: number;
}

export interface PriceRuleCompatibilityRecord {
  readonly leftRuleId: string;
  readonly rightRuleId: string;
}

export interface EstimatePreviewInput {
  readonly now: Date;
  readonly cityId: string;
  /** IANA timezone города (`service_city_versions.timezone`). */
  readonly cityTimeZone: string;
  readonly categoryId: string;
  readonly faultIds: readonly string[];
  readonly otherDescription?: string | null | undefined;
  /** «⚡ Как можно скорее». */
  readonly asSoonAsPossible: boolean;
  readonly visitWindows: readonly P07VisitWindow[];
  readonly estimates: readonly PublicEstimateRecord[];
  readonly policy: PricingPolicyRecord | null;
  readonly rules: readonly PriceRuleRecord[];
  readonly scopes: readonly PriceRuleScopeRecord[];
  readonly priorities: readonly PriceRulePriorityRecord[];
  readonly compatibilities: readonly PriceRuleCompatibilityRecord[];
}

export interface EstimatePreviewResult {
  readonly available: boolean;
  readonly minMinor: MinorAmount | null;
  readonly maxMinor: MinorAmount | null;
  readonly currency: string | null;
  /** Готовая строка карточки Превью (числовая либо нейтральная). */
  readonly label: string;
  readonly badges: readonly ActiveTariffBadge[];
  readonly baseFaultId: string | null;
  readonly disclaimer: string | null;
  readonly expressThresholdMinutes: number;
  readonly roundingMode: RoundingMode;
  readonly appliedRuleIds: readonly string[];
  /** Начисленная надбавка на нижнюю/верхнюю границу (минорные единицы). */
  readonly surcharge: { readonly minMinor: MinorAmount; readonly maxMinor: MinorAmount };
}

// ---------------------------------------------------------------------------
// Календарь города: локальная минута суток (UTC-независимо от хоста).
// ---------------------------------------------------------------------------

function localFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
}

/** Local minutes actually reached by the half-open UTC intervals. DST gaps stay empty. */
function visitLocalMinutes(windows: readonly P07VisitWindow[], formatter: Intl.DateTimeFormat): ReadonlySet<number> {
  if (windows.length > P07_MAX_VISIT_WINDOWS) { throw new EstimatePreviewError('INVALID_INPUT'); }
  const minutes = new Set<number>();
  for (const { from, to } of windows) {
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > P07_MAX_WINDOW_MS) {
      throw new EstimatePreviewError('INVALID_INPUT');
    }
    for (let cursor = Math.floor(fromMs / 60_000) * 60_000; cursor < toMs; cursor += 60_000) {
      const parts = formatter.formatToParts(cursor);
      const hour = Number(parts.find((part) => part.type === 'hour')?.value);
      const minute = Number(parts.find((part) => part.type === 'minute')?.value);
      minutes.add(hour * 60 + minute);
    }
  }
  return minutes;
}

function tariffIntersects(rule: PriceRuleRecord, minutes: ReadonlySet<number>): boolean {
  const { startMinute, endMinute } = rule;
  if (startMinute === null || endMinute === null) { return false; }
  const wrapsMidnight = rule.wrapsMidnight === true || startMinute > endMinute;
  for (const minute of minutes) {
    if (wrapsMidnight ? minute >= startMinute || minute < endMinute : minute >= startMinute && minute < endMinute) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Действующие записи и база.
// ---------------------------------------------------------------------------

function isActiveAt(record: { readonly validFrom: string; readonly validUntil: string | null }, now: Date): boolean {
  const from = Date.parse(record.validFrom);
  if (Number.isNaN(from) || from > now.getTime()) { return false; }
  if (record.validUntil === null) { return true; }
  const until = Date.parse(record.validUntil);
  return !Number.isNaN(until) && now.getTime() < until;
}

function pickBaseEstimate(input: EstimatePreviewInput, now: Date): PublicEstimateRecord | null {
  const active = input.estimates.filter((estimate) =>
    estimate.cityId === input.cityId && estimate.categoryId === input.categoryId && isActiveAt(estimate, now));
  const selectedFaultIds = new Set(input.faultIds);
  const faultEstimates = active.filter((estimate) =>
    estimate.faultId !== null && selectedFaultIds.has(estimate.faultId));
  const pool = faultEstimates.length > 0 ? faultEstimates : active.filter((estimate) => estimate.faultId === null);
  let best: PublicEstimateRecord | null = null;
  for (const estimate of pool) {
    if (best === null) { best = estimate; continue; }
    const maxDiff = exactMinor(estimate.maxMinor) - exactMinor(best.maxMinor);
    const minDiff = exactMinor(estimate.minMinor) - exactMinor(best.minMinor);
    if (maxDiff > 0n || (maxDiff === 0n && (minDiff > 0n || (minDiff === 0n && estimate.seriesId < best.seriesId)))) {
      best = estimate;
    }
  }
  return best;
}

function activePolicy(input: EstimatePreviewInput, now: Date): PricingPolicyRecord | null {
  let best: PricingPolicyRecord | null = null;
  for (const policy of [input.policy]) {
    if (policy === null || policy.cityId !== input.cityId || !isActiveAt(policy, now)) { continue; }
    if (best === null || policy.version > best.version) { best = policy; }
  }
  return best;
}

function expressThreshold(policy: PricingPolicyRecord | null): number {
  const value = policy?.expressThresholdMinutes ?? DEFAULT_EXPRESS_THRESHOLD_MINUTES;
  if (!Number.isSafeInteger(value) || value < EXPRESS_THRESHOLD_MIN_MINUTES || value > EXPRESS_THRESHOLD_MAX_MINUTES) {
    return DEFAULT_EXPRESS_THRESHOLD_MINUTES;
  }
  return value;
}

/** Категория правила: нет ограничений ИЛИ категория входит в scope. */
function ruleAllowsCategory(rule: PriceRuleRecord, categoryId: string, scopes: readonly PriceRuleScopeRecord[]): boolean {
  const own = scopes.filter((scope) => scope.ruleVersionId === rule.id);
  if (own.length < 1) { return true; }
  return own.some((scope) => scope.categoryId === categoryId);
}

// ---------------------------------------------------------------------------
// Плашки и надбавки.
// ---------------------------------------------------------------------------

function badgeForKind(kind: PriceRuleRecord['kind']): ActiveTariffBadge | null {
  switch (kind) {
    case 'EXPRESS':
      return 'EXPRESS';
    case 'EVENING':
      return 'EVENING';
    case 'NIGHT':
      return 'NIGHT';
    case 'SURCHARGE':
    case 'DISCOUNT':
      return null;
  }
}

function expressActive(input: EstimatePreviewInput, now: Date, thresholdMinutes: number): boolean {
  const limit = now.getTime() + thresholdMinutes * 60_000;
  return input.asSoonAsPossible || input.visitWindows.some((window) => Date.parse(window.from) <= limit);
}

function signedMinor(value: MinorAmount): bigint {
  if (typeof value === 'number' ? !Number.isSafeInteger(value) : !/^-?\d+$/u.test(value)) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  return BigInt(value);
}

function exactMinor(value: MinorAmount): bigint {
  const parsed = signedMinor(value);
  if (parsed < 0n) { throw new EstimatePreviewError('INVALID_INPUT'); }
  return parsed;
}

function minorAmount(value: bigint): MinorAmount {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value.toString();
}

function clamp(value: bigint, lower: bigint | null, upper: bigint | null): bigint {
  if (lower !== null && upper !== null && lower > upper) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  if (lower !== null && value < lower) { return lower; }
  if (upper !== null && value > upper) { return upper; }
  return value;
}

function scaledMinor(value: MinorAmount | null, scale = 1n): bigint | null {
  return value === null ? null : exactMinor(value) * scale;
}

function roundMinor(numerator: bigint, mode: RoundingMode): bigint {
  return (numerator + (mode === 'HALF_UP' ? BASIS_POINTS / 2n : 0n)) / BASIS_POINTS;
}

/** Per-rule rounded & clamped surcharge in minor units; enforces P04 minBase/maxBase eligibility. */
function surchargeMinorOn(bound: bigint, rule: PriceRuleRecord, mode: RoundingMode): bigint {
  const minBase = scaledMinor(rule.minBase);
  const maxBase = scaledMinor(rule.maxBase);
  if (minBase !== null && maxBase !== null && minBase > maxBase) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  if ((minBase !== null && bound < minBase) || (maxBase !== null && bound > maxBase)) {
    return 0n;
  }
  if (rule.method !== 'FIXED') {
    const bps = rule.rateBps ?? 0;
    if (!Number.isSafeInteger(bps) || bps < 0) {
      throw new EstimatePreviewError('INVALID_INPUT');
    }
  }
  const rounded = rule.method === 'FIXED'
    ? exactMinor(rule.fixedMinor ?? 0)
    : roundMinor(bound * BigInt(rule.rateBps ?? 0), mode);
  return clamp(rounded, scaledMinor(rule.minDelta), scaledMinor(rule.maxDelta));
}

function compatibilityKey(left: string, right: string): string {
  return left < right ? `${left}|${right}` : `${right}|${left}`;
}

/**
 * Выбирает активные совместимые правила: по одному на плашку, в порядке
 * приоритета (`price_rule_priorities`, большее значение — раньше), с проверкой
 * матрицы `price_rule_compatibilities`.
 */
function selectRules(input: EstimatePreviewInput, now: Date, thresholdMinutes: number,
  currency: string, formatter: Intl.DateTimeFormat): { readonly badges: readonly ActiveTariffBadge[]; readonly rules: readonly PriceRuleRecord[] } {
  const compatible = new Set(input.compatibilities.map((pair) => compatibilityKey(pair.leftRuleId, pair.rightRuleId)));
  const priorityOf = new Map(input.priorities.map((entry) => [entry.ruleId, entry.priority]));
  const express = expressActive(input, now, thresholdMinutes);
  let localMinutes: ReadonlySet<number> | undefined;
  const candidates: { readonly rule: PriceRuleRecord; readonly badge: ActiveTariffBadge; readonly priority: number }[] = [];
  for (const rule of input.rules) {
    if (!isActiveAt(rule, now) || rule.currency !== currency) { continue; }
    const badge = badgeForKind(rule.kind);
    if (badge === null) { continue; }
    if (!ruleAllowsCategory(rule, input.categoryId, input.scopes)) { continue; }
    if (badge === 'EXPRESS') {
      if (!express) { continue; }
    } else if (!tariffIntersects(rule, localMinutes ??= visitLocalMinutes(input.visitWindows, formatter))) { continue; }
    candidates.push({ rule, badge, priority: priorityOf.get(rule.ruleId) ?? 0 });
  }
  candidates.sort((left, right) => (right.priority !== left.priority ? right.priority - left.priority
    : left.rule.ruleId < right.rule.ruleId ? -1 : left.rule.ruleId > right.rule.ruleId ? 1 : 0));
  const chosen: { readonly rule: PriceRuleRecord; readonly badge: ActiveTariffBadge }[] = [];
  for (const candidate of candidates) {
    if (chosen.some((entry) => entry.badge === candidate.badge)) { continue; }
    const clash = chosen.some((entry) => !compatible.has(compatibilityKey(entry.rule.ruleId, candidate.rule.ruleId)));
    if (clash) { continue; }
    chosen.push({ rule: candidate.rule, badge: candidate.badge });
  }
  const order: readonly ActiveTariffBadge[] = ['EXPRESS', 'EVENING', 'NIGHT'];
  chosen.sort((left, right) => order.indexOf(left.badge) - order.indexOf(right.badge));
  return { badges: chosen.map((entry) => entry.badge), rules: chosen.map((entry) => entry.rule) };
}

/** Форматирование минорных единиц в «1 500 ₽» (детерминированно, без локали хоста). */
export function formatRubMinor(minor: MinorAmount): string {
  const whole = signedMinor(minor) / 100n;
  const sign = whole < 0n ? '-' : '';
  const digits = String(whole < 0n ? -whole : whole);
  let grouped = '';
  for (let index = 0; index < digits.length; index += 1) {
    const position = digits.length - index;
    grouped += digits[index] ?? '';
    if (position > 1 && (position - 1) % 3 === 0) { grouped += ' '; }
  }
  return `${sign}${grouped} ₽`;
}

function neutralResult(input: EstimatePreviewInput, now: Date): EstimatePreviewResult {
  const policy = activePolicy(input, now);
  return {
    available: false,
    minMinor: null,
    maxMinor: null,
    currency: null,
    label: ESTIMATE_NEUTRAL_TEXT,
    badges: [],
    baseFaultId: null,
    disclaimer: null,
    expressThresholdMinutes: expressThreshold(policy),
    roundingMode: policy?.roundingMode ?? 'HALF_UP',
    appliedRuleIds: [],
    surcharge: { minMinor: 0, maxMinor: 0 },
  };
}

/**
 * Read-only расчёт ориентира и плашек. Никаких записей в БД и никакой сети:
 * все данные приходят снимком, поэтому результат детерминирован.
 */
export function calculateIntakeEstimatePreview(input: EstimatePreviewInput): EstimatePreviewResult {
  if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())
    || input.categoryId.length < 1 || input.cityTimeZone.length < 1) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  const formatter = localFormatter(input.cityTimeZone);
  const now = input.now;
  const base = pickBaseEstimate(input, now);
  if (base === null) { return neutralResult(input, now); }
  const policy = activePolicy(input, now);
  const thresholdMinutes = expressThreshold(policy);
  const roundingMode: RoundingMode = policy?.roundingMode ?? 'HALF_UP';
  const selection = selectRules(input, now, thresholdMinutes, base.currency, formatter);

  const baseMin = exactMinor(base.minMinor);
  const baseMax = exactMinor(base.maxMinor);
  if (baseMax < baseMin) { throw new EstimatePreviewError('INVALID_INPUT'); }
  const surchargeAt = (bound: bigint): bigint => {
    let sum = 0n;
    for (const rule of selection.rules) {
      sum += surchargeMinorOn(bound, rule, roundingMode);
    }
    return sum;
  };
  const points = new Set<bigint>([baseMin, baseMax]);
  for (const rule of selection.rules) {
    const minBase = scaledMinor(rule.minBase);
    const maxBase = scaledMinor(rule.maxBase);
    for (const candidate of [minBase === null ? null : minBase - 1n, minBase, maxBase, maxBase === null ? null : maxBase + 1n]) {
      if (candidate !== null && candidate >= baseMin && candidate <= baseMax) { points.add(candidate); }
    }
  }
  let minTotal: bigint | null = null;
  let maxTotal: bigint | null = null;
  for (const point of points) {
    const total = point + surchargeAt(point);
    if (minTotal === null || total < minTotal) { minTotal = total; }
    if (maxTotal === null || total > maxTotal) { maxTotal = total; }
  }
  const minSurcharge = surchargeAt(baseMin);
  const maxSurcharge = surchargeAt(baseMax);
  const minMinor = minorAmount(minTotal ?? baseMin + minSurcharge);
  const maxMinor = minorAmount(maxTotal ?? baseMax + maxSurcharge);
  return {
    available: true,
    minMinor,
    maxMinor,
    currency: base.currency,
    label: `${ESTIMATE_LABEL_PREFIX}: от ${formatRubMinor(minMinor)} до ${formatRubMinor(maxMinor)}`,
    badges: selection.badges,
    baseFaultId: base.faultId,
    disclaimer: base.disclaimer,
    expressThresholdMinutes: thresholdMinutes,
    roundingMode,
    appliedRuleIds: selection.rules.map((rule) => rule.id),
    surcharge: {
      minMinor: minorAmount(minSurcharge),
      maxMinor: minorAmount(maxSurcharge),
    },
  };
}

// ---------------------------------------------------------------------------
// Read-only источник данных (PostgreSQL): только SELECT, без транзакций записи.
// ---------------------------------------------------------------------------

export interface EstimatePreviewSnapshot {
  readonly estimates: readonly PublicEstimateRecord[];
  readonly policy: PricingPolicyRecord | null;
  readonly rules: readonly PriceRuleRecord[];
  readonly scopes: readonly PriceRuleScopeRecord[];
  readonly priorities: readonly PriceRulePriorityRecord[];
  readonly compatibilities: readonly PriceRuleCompatibilityRecord[];
}

export interface EstimatePreviewSource {
  load(input: { readonly cityId: string; readonly categoryId: string; readonly now: Date }): Promise<EstimatePreviewSnapshot>;
}

interface EstimateRow {
  series_id: string; city_id: string; category_id: string; fault_id: string | null; version: number;
  published_at: Date; valid_from: Date; valid_until: Date | null; min_minor: string; max_minor: string;
  currency: string; disclaimer: string;
}
interface PolicyRow {
  id: string; city_id: string; version: number; valid_from: Date; valid_until: Date | null;
  express_threshold_minutes: number | null; rounding_mode: string;
}
interface RuleRow {
  id: string; rule_id: string; kind: string; method: string; currency: string; valid_from: Date;
  valid_until: Date | null; fixed_minor: string | null; rate_bps: number | null; min_base: string | null;
  max_base: string | null; min_delta: string | null; max_delta: string | null; start_minute: number | null;
  end_minute: number | null; wraps_midnight: boolean | null;
}

function isoOf(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/**
 * Read-only загрузчик снимка P04. Колонки дельты `044` (`fault_id`,
 * `express_threshold_minutes`) проверяются общим кэшируемым probe P04 и на
 * pre-`044` БД деградируют до `fault_id = NULL` / порога `120` (совместимость
 * с `S0`/`S3`), как и в остальном контуре P04.
 */
export function createPgEstimatePreviewSource(pool: Pick<Pool, 'connect'>): EstimatePreviewSource {
  return {
    async load(input): Promise<EstimatePreviewSnapshot> {
      const client: PoolClient = await pool.connect();
      let discard = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const { estimateFaultId, policyExpressThresholdMinutes } = await p044Columns(client);
        const nowIso = input.now.toISOString();
        const estimates = await client.query<EstimateRow>(
          `SELECT s.id AS series_id, s.city_id, s.category_id,
                  ${estimateFaultId ? 's.fault_id' : 'NULL::uuid'} AS fault_id,
                  e.version, e.published_at, p.valid_from, ${effectiveEnd('p')} AS valid_until,
                  e.min_minor::text AS min_minor, e.max_minor::text AS max_minor, e.currency, e.disclaimer
             FROM foundation.public_price_estimate_series s
             JOIN foundation.service_cities c
               ON c.id = s.city_id AND c.lifecycle = 'ACTIVE' AND c.current_version_id IS NOT NULL
             JOIN foundation.catalog_directory_entries cat
               ON cat.id = s.category_id AND cat.kind = 'CATEGORY'
              AND cat.archived_at IS NULL AND cat.current_version_id IS NOT NULL
             ${estimateFaultId ? `LEFT JOIN foundation.catalog_directory_entries flt
               ON flt.id = s.fault_id AND flt.kind = 'FAULT'` : ''}
             JOIN foundation.public_price_estimate_periods p ON (p.series_id, p.city_id) = (s.id, s.city_id)
             JOIN foundation.public_price_estimates e ON (e.id, e.series_id, e.city_id) = (p.version_id, p.series_id, p.city_id)
            WHERE s.city_id = $1::uuid AND s.category_id = $2::uuid AND s.archived_at IS NULL
              ${estimateFaultId ? 'AND (s.fault_id IS NULL OR (flt.id IS NOT NULL AND flt.archived_at IS NULL AND flt.current_version_id IS NOT NULL))' : ''}
              AND ${containsAt('p', '$3::timestamptz')}`,
          [input.cityId, input.categoryId, nowIso],
        );
        const policy = await client.query<PolicyRow>(
          `SELECT v.id, v.city_id, v.version, p.valid_from, ${effectiveEnd('p')} AS valid_until,
                  ${policyExpressThresholdMinutes ? 'v.express_threshold_minutes' : 'NULL::integer'} AS express_threshold_minutes,
                  v.rounding_mode
             FROM foundation.pricing_policy_periods p
             JOIN foundation.pricing_policy_versions v ON (v.id, v.series_id, v.city_id) = (p.version_id, p.series_id, p.city_id)
            WHERE p.city_id = $1::uuid AND ${containsAt('p', '$2::timestamptz')}`,
          [input.cityId, nowIso],
        );
        const rules = await client.query<RuleRow>(
          `SELECT r.id, r.rule_id, r.kind, r.method, r.currency, p.valid_from, ${effectiveEnd('p')} AS valid_until,
                  r.fixed_minor::text AS fixed_minor, r.rate_bps, r.min_base::text AS min_base,
                  r.max_base::text AS max_base, r.min_delta::text AS min_delta, r.max_delta::text AS max_delta,
                  r.start_minute, r.end_minute, r.wraps_midnight
             FROM foundation.price_rule_periods p
             JOIN foundation.price_rule_versions r ON (r.id, r.series_id, r.city_id) = (p.version_id, p.series_id, p.city_id)
             JOIN foundation.price_rules d ON d.id = r.rule_id AND d.archived_at IS NULL
            WHERE p.city_id = $1::uuid AND r.kind IN ('EXPRESS', 'EVENING', 'NIGHT')
              AND ${containsAt('p', '$2::timestamptz')}`,
          [input.cityId, nowIso],
        );
        const ruleIds = rules.rows.map((row) => row.id);
        const scopes = ruleIds.length < 1 ? [] : (await client.query<{ rule_version_id: string; category_id: string }>(
          `SELECT rule_version_id, category_id FROM foundation.price_rule_scopes
            WHERE rule_version_id = ANY($1::uuid[])`,
          [ruleIds],
        )).rows;
        const ruleIdentityIds = [...new Set(rules.rows.map((row) => row.rule_id))];
        const priorities = ruleIdentityIds.length < 1 || policy.rows[0] === undefined ? []
          : (await client.query<{ rule_id: string; priority: number }>(
            `SELECT rule_id, priority FROM foundation.price_rule_priorities
              WHERE policy_version_id = $1::uuid`,
            [policy.rows[0].id],
          )).rows;
        const compatibilities = policy.rows[0] === undefined ? []
          : (await client.query<{ left_rule_id: string; right_rule_id: string }>(
            `SELECT left_rule_id, right_rule_id FROM foundation.price_rule_compatibilities
              WHERE policy_version_id = $1::uuid`,
            [policy.rows[0].id],
          )).rows;
        const policyRow = policy.rows[0];
        await client.query('COMMIT');
        return {
          estimates: estimates.rows.map((row) => ({
            seriesId: row.series_id,
            cityId: row.city_id,
            categoryId: row.category_id,
            faultId: row.fault_id,
            version: row.version,
            publishedAt: row.published_at.toISOString(),
            validFrom: row.valid_from.toISOString(),
            validUntil: isoOf(row.valid_until),
            minMinor: minorAmount(BigInt(row.min_minor)),
            maxMinor: minorAmount(BigInt(row.max_minor)),
            currency: row.currency,
            disclaimer: row.disclaimer,
          })),
          policy: policyRow === undefined ? null : {
            id: policyRow.id,
            cityId: policyRow.city_id,
            version: policyRow.version,
            validFrom: policyRow.valid_from.toISOString(),
            validUntil: isoOf(policyRow.valid_until),
            expressThresholdMinutes: policyRow.express_threshold_minutes,
            roundingMode: policyRow.rounding_mode === 'DOWN' ? 'DOWN' : 'HALF_UP',
          },
          rules: rules.rows.map((row) => ({
            id: row.id,
            ruleId: row.rule_id,
            kind: row.kind as PriceRuleRecord['kind'],
            method: row.method === 'RATE' ? 'RATE' : 'FIXED',
            currency: row.currency,
            validFrom: row.valid_from.toISOString(),
            validUntil: isoOf(row.valid_until),
            fixedMinor: row.fixed_minor,
            rateBps: row.rate_bps,
            minBase: row.min_base,
            maxBase: row.max_base,
            minDelta: row.min_delta,
            maxDelta: row.max_delta,
            startMinute: row.start_minute,
            endMinute: row.end_minute,
            wrapsMidnight: row.wraps_midnight,
          })),
          scopes: scopes.map((row) => ({ ruleVersionId: row.rule_version_id, categoryId: row.category_id })),
          priorities: priorities.map((row) => ({ ruleId: row.rule_id, priority: row.priority })),
          compatibilities: compatibilities.map((row) => ({
            leftRuleId: row.left_rule_id,
            rightRuleId: row.right_rule_id,
          })),
        };
      } catch (error) {
        discard = true;
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release(discard);
      }
    },
  };
}

/** Полный read-only цикл: загрузить снимок и посчитать ориентир. */
export async function loadIntakeEstimatePreview(
  source: EstimatePreviewSource,
  input: Omit<EstimatePreviewInput, 'estimates' | 'policy' | 'rules' | 'scopes' | 'priorities' | 'compatibilities'>,
): Promise<EstimatePreviewResult> {
  const snapshot = await source.load({ cityId: input.cityId, categoryId: input.categoryId, now: input.now });
  return calculateIntakeEstimatePreview({ ...input, ...snapshot });
}
