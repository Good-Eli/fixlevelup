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
import type { P07VisitWindow } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';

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
  readonly minMinor: number;
  readonly maxMinor: number;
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
  readonly fixedMinor: number | null;
  /** Ставка в базисных пунктах (`RATE`), 1..10000. */
  readonly rateBps: number | null;
  readonly minBase: number | null;
  readonly maxBase: number | null;
  readonly minDelta: number | null;
  readonly maxDelta: number | null;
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
  readonly minMinor: number | null;
  readonly maxMinor: number | null;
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
  readonly surcharge: { readonly minMinor: number; readonly maxMinor: number };
}

// ---------------------------------------------------------------------------
// Календарь города: локальная минута суток (UTC-независимо от хоста).
// ---------------------------------------------------------------------------

interface LocalStamp {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly minuteOfDay: number;
}

const localFormatterCache = new Map<string, Intl.DateTimeFormat>();

function localFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = localFormatterCache.get(timeZone);
  if (cached !== undefined) { return cached; }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  localFormatterCache.set(timeZone, formatter);
  return formatter;
}

function localStamp(instant: Date, timeZone: string): LocalStamp {
  const values = new Map<string, number>();
  for (const part of localFormatter(timeZone).formatToParts(instant)) {
    if (part.type === 'literal') { continue; }
    values.set(part.type, Number.parseInt(part.value, 10));
  }
  const year = values.get('year');
  const month = values.get('month');
  const day = values.get('day');
  const hour = values.get('hour');
  const minute = values.get('minute');
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  return { year, month, day, minuteOfDay: hour * 60 + minute };
}

function dayIndex(stamp: LocalStamp): number {
  return Date.UTC(stamp.year, stamp.month - 1, stamp.day) / 86_400_000;
}

/** Минутные сегменты `[start, end)` в локальных сутках города. */
type MinuteSegment = readonly [number, number];

function windowSegments(window: P07VisitWindow, timeZone: string): readonly MinuteSegment[] {
  const from = new Date(window.from);
  const to = new Date(window.to);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to.getTime() <= from.getTime()) {
    throw new EstimatePreviewError('INVALID_INPUT');
  }
  const fromStamp = localStamp(from, timeZone);
  const toStamp = localStamp(to, timeZone);
  const dayDelta = dayIndex(toStamp) - dayIndex(fromStamp);
  if (dayDelta <= 0) {
    return [[fromStamp.minuteOfDay, toStamp.minuteOfDay]];
  }
  const segments: MinuteSegment[] = [[fromStamp.minuteOfDay, 1440]];
  for (let day = 1; day < dayDelta; day += 1) { segments.push([0, 1440]); }
  if (toStamp.minuteOfDay > 0) { segments.push([0, toStamp.minuteOfDay]); }
  return segments;
}

function ruleSegments(rule: PriceRuleRecord): readonly MinuteSegment[] {
  if (rule.startMinute === null || rule.endMinute === null) { return []; }
  if (rule.wrapsMidnight === true || rule.startMinute > rule.endMinute) {
    return [[rule.startMinute, 1440], [0, rule.endMinute]];
  }
  return [[rule.startMinute, rule.endMinute]];
}

function intersects(left: readonly MinuteSegment[], right: readonly MinuteSegment[]): boolean {
  for (const [leftStart, leftEnd] of left) {
    for (const [rightStart, rightEnd] of right) {
      if (Math.max(leftStart, rightStart) < Math.min(leftEnd, rightEnd)) { return true; }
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
    if (estimate.maxMinor > best.maxMinor
      || (estimate.maxMinor === best.maxMinor && estimate.minMinor > best.minMinor)
      || (estimate.maxMinor === best.maxMinor && estimate.minMinor === best.minMinor
        && estimate.seriesId < best.seriesId)) {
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

function badgeActive(input: EstimatePreviewInput, badge: ActiveTariffBadge, rule: PriceRuleRecord,
  now: Date, thresholdMinutes: number): boolean {
  if (badge === 'EXPRESS') {
    if (input.asSoonAsPossible) { return true; }
    const limit = now.getTime() + thresholdMinutes * 60_000;
    return input.visitWindows.some((window) => {
      const start = Date.parse(window.from);
      return !Number.isNaN(start) && start <= limit;
    });
  }
  const segments = input.visitWindows.flatMap((window) => windowSegments(window, input.cityTimeZone));
  if (segments.length < 1) { return false; }
  return intersects(segments, ruleSegments(rule));
}

function roundMinor(value: number, mode: RoundingMode): number {
  if (mode === 'HALF_UP') { return Math.floor(value + 0.5); }
  return Math.floor(value);
}

/** Надбавка одного правила на одну границу вилки (минорные единицы, не округлена). */
function surchargeOn(bound: number, rule: PriceRuleRecord): number {
  let basis = bound;
  if (rule.minBase !== null) { basis = Math.max(basis, rule.minBase); }
  if (rule.maxBase !== null) { basis = Math.min(basis, rule.maxBase); }
  let delta = rule.method === 'FIXED'
    ? (rule.fixedMinor ?? 0)
    : (basis * (rule.rateBps ?? 0)) / 10_000;
  if (rule.minDelta !== null) { delta = Math.max(delta, rule.minDelta); }
  if (rule.maxDelta !== null) { delta = Math.min(delta, rule.maxDelta); }
  return delta;
}

function compatibilityKey(left: string, right: string): string {
  return left < right ? `${left}|${right}` : `${right}|${left}`;
}

/**
 * Выбирает активные совместимые правила: по одному на плашку, в порядке
 * приоритета (`price_rule_priorities`, большее значение — раньше), с проверкой
 * матрицы `price_rule_compatibilities` (пустая матрица = ограничений нет).
 */
function selectRules(input: EstimatePreviewInput, now: Date, thresholdMinutes: number,
  currency: string): { readonly badges: readonly ActiveTariffBadge[]; readonly rules: readonly PriceRuleRecord[] } {
  const compatible = new Set(input.compatibilities.map((pair) => compatibilityKey(pair.leftRuleId, pair.rightRuleId)));
  const priorityOf = new Map(input.priorities.map((entry) => [entry.ruleId, entry.priority]));
  const candidates: { readonly rule: PriceRuleRecord; readonly badge: ActiveTariffBadge; readonly priority: number }[] = [];
  for (const rule of input.rules) {
    if (!isActiveAt(rule, now) || rule.currency !== currency) { continue; }
    const badge = badgeForKind(rule.kind);
    if (badge === null) { continue; }
    if (!ruleAllowsCategory(rule, input.categoryId, input.scopes)) { continue; }
    if (!badgeActive(input, badge, rule, now, thresholdMinutes)) { continue; }
    candidates.push({ rule, badge, priority: priorityOf.get(rule.ruleId) ?? 0 });
  }
  candidates.sort((left, right) => (right.priority !== left.priority ? right.priority - left.priority
    : left.rule.ruleId < right.rule.ruleId ? -1 : left.rule.ruleId > right.rule.ruleId ? 1 : 0));
  const chosen: { readonly rule: PriceRuleRecord; readonly badge: ActiveTariffBadge }[] = [];
  for (const candidate of candidates) {
    if (chosen.some((entry) => entry.badge === candidate.badge)) { continue; }
    if (compatible.size > 0) {
      const clash = chosen.some((entry) => !compatible.has(compatibilityKey(entry.rule.ruleId, candidate.rule.ruleId)));
      if (clash) { continue; }
    }
    chosen.push({ rule: candidate.rule, badge: candidate.badge });
  }
  const order: readonly ActiveTariffBadge[] = ['EXPRESS', 'EVENING', 'NIGHT'];
  chosen.sort((left, right) => order.indexOf(left.badge) - order.indexOf(right.badge));
  return { badges: chosen.map((entry) => entry.badge), rules: chosen.map((entry) => entry.rule) };
}

/** Форматирование минорных единиц в «1 500 ₽» (детерминированно, без локали хоста). */
export function formatRubMinor(minor: number): string {
  const whole = Math.trunc(minor / 100);
  const sign = whole < 0 ? '-' : '';
  const digits = String(Math.abs(whole));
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
  const now = input.now;
  const base = pickBaseEstimate(input, now);
  if (base === null) { return neutralResult(input, now); }
  const policy = activePolicy(input, now);
  const thresholdMinutes = expressThreshold(policy);
  const roundingMode: RoundingMode = policy?.roundingMode ?? 'HALF_UP';
  const selection = selectRules(input, now, thresholdMinutes, base.currency);

  let minSurcharge = 0;
  let maxSurcharge = 0;
  for (const rule of selection.rules) {
    minSurcharge += surchargeOn(base.minMinor, rule);
    maxSurcharge += surchargeOn(base.maxMinor, rule);
  }
  const minMinor = roundMinor(base.minMinor + minSurcharge, roundingMode);
  const maxMinor = roundMinor(base.maxMinor + maxSurcharge, roundingMode);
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
      minMinor: roundMinor(minSurcharge, roundingMode),
      maxMinor: roundMinor(maxSurcharge, roundingMode),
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
 * `express_threshold_minutes`) проверяются через `information_schema` и на
 * pre-`044` БД деградируют до `fault_id = NULL` / порога `120` (совместимость
 * с `S0`/`S3`), как и в остальном контуре P04.
 */
export function createPgEstimatePreviewSource(pool: Pick<Pool, 'connect'>): EstimatePreviewSource {
  return {
    async load(input): Promise<EstimatePreviewSnapshot> {
      const client: PoolClient = await pool.connect();
      try {
        const columns = await client.query<{ series_fault: boolean; policy_threshold: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'foundation' AND table_name = 'public_price_estimate_series'
                              AND column_name = 'fault_id') AS series_fault,
                  EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'foundation' AND table_name = 'pricing_policy_versions'
                              AND column_name = 'express_threshold_minutes') AS policy_threshold`,
        );
        const flags = columns.rows[0];
        const hasFault = flags?.series_fault === true;
        const hasThreshold = flags?.policy_threshold === true;
        const nowIso = input.now.toISOString();
        const estimates = await client.query<EstimateRow>(
          `SELECT s.id AS series_id, s.city_id, s.category_id,
                  ${hasFault ? 's.fault_id' : 'NULL::uuid'} AS fault_id,
                  e.version, e.published_at, e.valid_from, e.valid_until,
                  e.min_minor::text AS min_minor, e.max_minor::text AS max_minor, e.currency, e.disclaimer
             FROM foundation.public_price_estimate_series s
             JOIN foundation.public_price_estimates e ON e.series_id = s.id AND e.city_id = s.city_id
            WHERE s.city_id = $1::uuid AND s.category_id = $2::uuid AND s.archived_at IS NULL
              AND e.valid_from <= $3::timestamptz
              AND (e.valid_until IS NULL OR e.valid_until > $3::timestamptz)`,
          [input.cityId, input.categoryId, nowIso],
        );
        const policy = await client.query<PolicyRow>(
          `SELECT p.id, p.city_id, p.version, p.valid_from, p.valid_until,
                  ${hasThreshold ? 'p.express_threshold_minutes' : 'NULL::integer'} AS express_threshold_minutes,
                  p.rounding_mode
             FROM foundation.pricing_policy_versions p
             JOIN foundation.pricing_policy_series ps ON ps.id = p.series_id
            WHERE p.city_id = $1::uuid AND p.valid_from <= $2::timestamptz
              AND (p.valid_until IS NULL OR p.valid_until > $2::timestamptz)
            ORDER BY p.version DESC
            LIMIT 1`,
          [input.cityId, nowIso],
        );
        const rules = await client.query<RuleRow>(
          `SELECT r.id, r.rule_id, r.kind, r.method, r.currency, r.valid_from, r.valid_until,
                  r.fixed_minor::text AS fixed_minor, r.rate_bps, r.min_base::text AS min_base,
                  r.max_base::text AS max_base, r.min_delta::text AS min_delta, r.max_delta::text AS max_delta,
                  r.start_minute, r.end_minute, r.wraps_midnight
             FROM foundation.price_rule_versions r
            WHERE r.city_id = $1::uuid AND r.valid_from <= $2::timestamptz
              AND (r.valid_until IS NULL OR r.valid_until > $2::timestamptz)`,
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
            minMinor: Number.parseInt(row.min_minor, 10),
            maxMinor: Number.parseInt(row.max_minor, 10),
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
            fixedMinor: row.fixed_minor === null ? null : Number.parseInt(row.fixed_minor, 10),
            rateBps: row.rate_bps,
            minBase: row.min_base === null ? null : Number.parseInt(row.min_base, 10),
            maxBase: row.max_base === null ? null : Number.parseInt(row.max_base, 10),
            minDelta: row.min_delta === null ? null : Number.parseInt(row.min_delta, 10),
            maxDelta: row.max_delta === null ? null : Number.parseInt(row.max_delta, 10),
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
      } finally {
        client.release();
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
