/**
 * P07-ADAPTER-CORE · трёхшаговый конструктор заявки `А2` + Превью
 * (docs/P07-ADAPTER-CONTRACT.md §2.5, §2.7, §2.8.5; docs/P07-TG-CONTRACT.md §4.3;
 *  docs/P07-MAX-CONTRACT.md §5.3; D104, D114).
 *
 * Модуль владеет ТОЛЬКО состоянием мастера и строгим маппингом в доменные DTO.
 * Он не пишет заявку, не считает смету (это `estimate-preview.ts`) и не знает
 * платформенных кнопок: адаптер вызывает `advanceIntakeWizard` и рендерит
 * результат.
 *
 * Инварианты `D114`:
 *   * ровно 3 карточки ввода + Карточка 4 «Превью»;
 *   * на каждом шаге ровно 2 обязательных вопроса, всё остальное свёрнуто под
 *     «➕ Добавить детали (по желанию)»;
 *   * живой поиск брендов и симптомов срабатывает с 2–3 введённых букв;
 *   * окна визита — интервалы `<= 8 ч` в UTC ISO-8601 с суффиксом `.000Z`;
 *   * в `P07ChannelForm`/`P05Address` НЕТ `cityId` и `name`: город — активный
 *     город инсталляции `SINGLE_CITY`, имя клиента — в `P07ChannelContext.displayName`;
 *   * «Другой бренд» опускает `brandId`, а введённый текст идёт в
 *     `appliance.modelText` (и/или `fault.description`);
 *   * промежуточный контекст `A1_CLAIM` / `G1_INVITE` / `A3_BIND` и
 *     зашифрованный `P07ChannelProof` живут в `channel_intake_builder_states`
 *     до `applyChannelSubmit` и затираются атомарно.
 */
import { createHash, randomUUID } from 'node:crypto';
import { P05DecodeError, type P05Address, type P05Appliance, type P05Fault } from '@fixlevelup/p03-contracts/p05';
import type {
  P07ChannelContext,
  P07ChannelForm,
  P07ChannelProof,
  P07Environment,
  P07Provider,
  P07VisitWindow,
} from '@fixlevelup/p03-contracts/p07';
import {
  decodeP07ChannelContext, decodeP07ChannelForm, decodeP07VisitWindows,
  P07_MAX_VISIT_WINDOWS, P07_MAX_WINDOW_MS,
} from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import type { ChannelInlineAadDomain, ChannelInlineCipher, ChannelInlineEnvelope } from './inline-cipher.js';

/** Четыре экрана мастера `А2` (`D114`). */
export type IntakeStepCode = 'CARD_1_APPLIANCE' | 'CARD_2_FAULT' | 'CARD_3_VISIT' | 'CARD_4_PREVIEW';

export const INTAKE_STEP_CODES: readonly IntakeStepCode[] = Object.freeze([
  'CARD_1_APPLIANCE',
  'CARD_2_FAULT',
  'CARD_3_VISIT',
  'CARD_4_PREVIEW',
]);

/** Точная подпись свёрнутого блока дополнительных полей (§2.8.5). */
export const OPTIONAL_DETAILS_LABEL = '➕ Добавить детали (по желанию)';

/** Ожидающие потоки, чей контекст переживает затирание `channel_inbox` (`D106`). */
export type IntakeFlowKind = 'A1_CLAIM' | 'G1_INVITE' | 'A3_BIND';

export const INTAKE_FLOW_KINDS: readonly IntakeFlowKind[] = Object.freeze([
  'A1_CLAIM',
  'G1_INVITE',
  'A3_BIND',
]);

/** Разрешённые идентификаторы обязательных вопросов шага. */
export type IntakeRequiredQuestion = 'CATEGORY' | 'BRAND' | 'FAULT' | 'ADDRESS' | 'VISIT_WINDOW';

export type IntakeWizardErrorCode =
  | 'REQUIRED_MISSING'
  | 'INVALID_WINDOW'
  | 'TOO_MANY_WINDOWS'
  | 'MALFORMED'
  | 'STALE_VERSION';

export class IntakeWizardError extends Error {
  constructor(
    readonly code: IntakeWizardErrorCode,
    readonly missing: readonly IntakeRequiredQuestion[] = [],
  ) {
    super(`Intake wizard error: ${code}`);
    this.name = 'IntakeWizardError';
  }
}

/** Время суток городского слота визита (`CARD_3_VISIT`). */
export type IntakeSlotCode = 'MORNING' | 'DAY' | 'EVENING' | 'NIGHT';

export const INTAKE_SLOT_CODES: readonly IntakeSlotCode[] = Object.freeze([
  'MORNING',
  'DAY',
  'EVENING',
  'NIGHT',
]);

/** Локальные (городские) часы слота; длительность каждого — `<= 8 ч`. */
export const INTAKE_SLOT_LOCAL_HOURS: Readonly<Record<IntakeSlotCode, { readonly startHour: number; readonly hours: number }>> =
  Object.freeze({
    MORNING: Object.freeze({ startHour: 8, hours: 6 }),
    DAY: Object.freeze({ startHour: 12, hours: 6 }),
    EVENING: Object.freeze({ startHour: 18, hours: 5 }),
    NIGHT: Object.freeze({ startHour: 22, hours: 8 }),
  });

/** День визита: быстрые кнопки карточки 3. */
export type IntakeDayChoice = 'TODAY' | 'TOMORROW' | 'OTHER';

export interface IntakePendingFlow {
  readonly kind: IntakeFlowKind;
  /** `linkId` для `А1` / `invitationId` для `А3`; для `G1_INVITE` — id приглашения. */
  readonly resolvedId: string;
  readonly ifMatch?: string | undefined;
  /** Opaque токен (`base64url`), если он ещё нужен на следующем шаге. */
  readonly token?: string | undefined;
}

export interface IntakeApplianceDraft {
  readonly categoryId: string | null;
  readonly brandId: string | null;
  /** Текст «Другой бренд» (в `P07ChannelForm` попадёт в `appliance.modelText`). */
  readonly brandText: string | null;
  readonly modelText: string | null;
  readonly approximateAge: number | null;
}

export interface IntakeFaultDraft {
  readonly faultIds: readonly string[];
  /** «Описать словами» (`P05Fault.otherDescription`). */
  readonly otherDescription: string | null;
  readonly description: string | null;
  readonly errorCode: string | null;
  /** Количество принятых в `04c` фото (серия коалесцируется `D110`). */
  readonly photoCount: number;
}

export interface IntakeVisitDraft {
  readonly street: string | null;
  readonly building: string | null;
  readonly districtId: string | null;
  readonly apartment: string | null;
  readonly entrance: string | null;
  readonly floor: string | null;
  readonly intercom: string | null;
  readonly accessNotes: string | null;
  readonly displayName: string | null;
  readonly noCall: boolean;
  readonly asSoonAsPossible: boolean;
  readonly windows: readonly P07VisitWindow[];
}

export interface IntakeBuilderDraftState {
  readonly connectionId: string;
  readonly subject: string;
  readonly stateVersion: number;
  readonly stepCode: IntakeStepCode;
  readonly detailsExpanded: boolean;
  /** `04c` `client_intake_draft.id`; `null` до ленивого открытия. */
  readonly draftId: string | null;
  readonly pendingFlow: IntakePendingFlow | null;
  /** Зашифрованный в БД `P07ChannelProof`, нужный на шаге отправки. */
  readonly proof: P07ChannelProof | null;
  readonly appliance: IntakeApplianceDraft;
  readonly fault: IntakeFaultDraft;
  readonly visit: IntakeVisitDraft;
}

/** Инициализация состояния мастера для `(connection_id, subject)`. */
export function createIntakeBuilderDraftState(input: {
  readonly connectionId: string;
  readonly subject: string;
  readonly pendingFlow?: IntakePendingFlow | null | undefined;
  readonly proof?: P07ChannelProof | null | undefined;
}): IntakeBuilderDraftState {
  if (input.connectionId.length < 1 || input.subject.length < 1) { throw new IntakeWizardError('MALFORMED'); }
  return {
    connectionId: input.connectionId,
    subject: input.subject,
    stateVersion: 1,
    stepCode: 'CARD_1_APPLIANCE',
    detailsExpanded: false,
    draftId: null,
    pendingFlow: input.pendingFlow ?? null,
    proof: input.proof ?? null,
    appliance: { categoryId: null, brandId: null, brandText: null, modelText: null, approximateAge: null },
    fault: { faultIds: [], otherDescription: null, description: null, errorCode: null, photoCount: 0 },
    visit: {
      street: null,
      building: null,
      districtId: null,
      apartment: null,
      entrance: null,
      floor: null,
      intercom: null,
      accessNotes: null,
      displayName: null,
      noCall: false,
      asSoonAsPossible: false,
      windows: [],
    },
  };
}

/** Ровно два обязательных вопроса на каждом шаге ввода (`D114`). */
export function intakeStepRequiredQuestions(stepCode: IntakeStepCode): readonly IntakeRequiredQuestion[] {
  switch (stepCode) {
    case 'CARD_1_APPLIANCE':
      return ['CATEGORY', 'BRAND'];
    case 'CARD_2_FAULT':
      return ['FAULT'];
    case 'CARD_3_VISIT':
      return ['ADDRESS', 'VISIT_WINDOW'];
    case 'CARD_4_PREVIEW':
      return [];
  }
}

const REQUIRED_LABELS: Readonly<Record<IntakeRequiredQuestion, string>> = Object.freeze({
  CATEGORY: 'категория техники',
  BRAND: 'производитель',
  FAULT: 'что случилось',
  ADDRESS: 'улица и дом',
  VISIT_WINDOW: 'удобное время визита',
});

export function intakeRequiredQuestionLabel(question: IntakeRequiredQuestion): string {
  return REQUIRED_LABELS[question];
}

const MAX_FAULT_IDS = 20;
const CATALOG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function assertCleanText(value: string, maxLength: number, allowNewline: boolean): void {
  if (/[\p{Cs}]/u.test(value)) { throw new IntakeWizardError('MALFORMED'); }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const allowedWs = allowNewline && (code === 0x09 || code === 0x0a);
    if ((code < 0x20 && !allowedWs) || (code >= 0x7f && code <= 0x9f)) {
      throw new IntakeWizardError('MALFORMED');
    }
  }
  if (value.length > maxLength) { throw new IntakeWizardError('MALFORMED'); }
}

function trimmed(value: string | null, maxLength = 2000, allowNewline = true): string | null {
  if (value === null) { return null; }
  const normalized = (allowNewline ? value.replace(/\r\n?/gu, '\n') : value).normalize('NFC').trim();
  if (normalized.length < 1) { return null; }
  assertCleanText(normalized, maxLength, allowNewline);
  return normalized;
}

function catalogId(value: string): string {
  if (!CATALOG_ID.test(value)) { throw new IntakeWizardError('MALFORMED'); }
  return value;
}

/** Каких обязательных ответов не хватает на текущем шаге. */
export function missingRequiredAnswers(state: IntakeBuilderDraftState): readonly IntakeRequiredQuestion[] {
  const missing: IntakeRequiredQuestion[] = [];
  for (const question of intakeStepRequiredQuestions(state.stepCode)) {
    switch (question) {
      case 'CATEGORY':
        if (state.appliance.categoryId === null) { missing.push(question); }
        break;
      case 'BRAND':
        if (state.appliance.brandId === null && trimmed(state.appliance.brandText) === null) { missing.push(question); }
        break;
      case 'FAULT':
        if (state.fault.faultIds.length < 1 && trimmed(state.fault.otherDescription) === null) {
          missing.push(question);
        }
        break;
      case 'ADDRESS':
        if (trimmed(state.visit.street) === null || trimmed(state.visit.building) === null) {
          missing.push(question);
        }
        break;
      case 'VISIT_WINDOW':
        if (!state.visit.asSoonAsPossible && state.visit.windows.length < 1) { missing.push(question); }
        break;
    }
  }
  return missing;
}

/** Сколько вложений ожидает в окне коалесценции (`📎 Фото: N`). */
export function photoCounterLabel(photoCount: number): string {
  return `📎 Фото: ${String(photoCount)}`;
}

// ---------------------------------------------------------------------------
// Живой поиск брендов и симптомов (2–3 введённые буквы).
// ---------------------------------------------------------------------------

export interface CatalogSearchEntry {
  readonly id: string;
  readonly name: string;
  readonly synonyms?: readonly string[] | undefined;
  /** Категория, к которой относится запись (для симптомов). */
  readonly categoryId?: string | null | undefined;
}

export interface CatalogLiveSearchOptions {
  /** Сколько кнопок максимум показать (по умолчанию 5). */
  readonly limit?: number | undefined;
  /** Минимум введённых букв для живого поиска (2 по умолчанию, допустимо 2–3). */
  readonly minChars?: number | undefined;
  /** Ограничение по категории (симптомы выбранной категории). */
  readonly categoryId?: string | null | undefined;
}

export interface CatalogLiveSearchResult<T extends CatalogSearchEntry> {
  readonly query: string;
  readonly normalizedQuery: string;
  /** `true` — запрос уже достаточно длинный, кнопки показываются. */
  readonly live: boolean;
  readonly matches: readonly T[];
}

const MIN_SEARCH_CHARS = 2;
const MAX_SEARCH_CHARS_TRIGGER = 3;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 10;

function normalizeSearch(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase().replace(/ё/gu, 'е').trim();
}

/**
 * Живой поиск по каталогу: с 2 букв (`minChars`), приоритет — совпадение с
 * начала названия, затем вхождение в название, затем синонимы. Порядок
 * детерминирован: при равном приоритете — по названию, затем по `id`.
 */
export function matchCatalogLiveSearch<T extends CatalogSearchEntry>(
  entries: readonly T[],
  query: string,
  options?: CatalogLiveSearchOptions,
): CatalogLiveSearchResult<T> {
  const minChars = options?.minChars ?? MIN_SEARCH_CHARS;
  if (!Number.isSafeInteger(minChars) || minChars < MIN_SEARCH_CHARS || minChars > MAX_SEARCH_CHARS_TRIGGER) {
    throw new RangeError(`minChars must be ${String(MIN_SEARCH_CHARS)}..${String(MAX_SEARCH_CHARS_TRIGGER)}`);
  }
  const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw new RangeError(`limit must be 1..${String(MAX_SEARCH_LIMIT)}`);
  }
  const normalizedQuery = normalizeSearch(query);
  const live = Array.from(normalizedQuery).length >= minChars;
  if (!live) { return { query, normalizedQuery, live: false, matches: [] }; }
  const scored: { readonly entry: T; readonly score: number; readonly name: string }[] = [];
  for (const entry of entries) {
    if (options?.categoryId !== undefined && options.categoryId !== null
      && entry.categoryId !== undefined && entry.categoryId !== null && entry.categoryId !== options.categoryId) {
      continue;
    }
    const name = normalizeSearch(entry.name);
    let score = -1;
    if (name.startsWith(normalizedQuery)) { score = 0; }
    else if (name.includes(normalizedQuery)) { score = 1; }
    else if ((entry.synonyms ?? []).some((synonym) => normalizeSearch(synonym).includes(normalizedQuery))) {
      score = 2;
    }
    if (score >= 0) { scored.push({ entry, score, name }); }
  }
  scored.sort((left, right) => (left.score !== right.score ? left.score - right.score
    : left.name < right.name ? -1 : left.name > right.name ? 1
      : left.entry.id < right.entry.id ? -1 : left.entry.id > right.entry.id ? 1 : 0));
  return { query, normalizedQuery, live: true, matches: scored.slice(0, limit).map((item) => item.entry) };
}

// ---------------------------------------------------------------------------
// Окна визита: `<= 8 ч`, UTC ISO-8601 с `.000Z`.
// ---------------------------------------------------------------------------

const UTC_MILLIS_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/u;

export function isUtcMillisWindow(value: string): boolean {
  if (!UTC_MILLIS_ISO.test(value)) { return false; }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function zonedParts(instantMs: number, timeZone: string): ZonedParts {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw new IntakeWizardError('MALFORMED');
  }
  const values = new Map<string, number>();
  for (const part of formatter.formatToParts(new Date(instantMs))) {
    if (part.type === 'literal') { continue; }
    values.set(part.type, Number.parseInt(part.value, 10));
  }
  const year = values.get('year');
  const month = values.get('month');
  const day = values.get('day');
  const hour = values.get('hour');
  const minute = values.get('minute');
  const second = values.get('second');
  if (year === undefined || month === undefined || day === undefined || hour === undefined
    || minute === undefined || second === undefined) {
    throw new IntakeWizardError('MALFORMED');
  }
  return { year, month, day, hour, minute, second };
}

function zoneOffsetMs(instantMs: number, timeZone: string): number {
  const parts = zonedParts(instantMs, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - instantMs;
}

/** Локальные (городские) дата-время → UTC instant, без сторонних TZ-библиотек. */
export function zonedWallClockToUtc(
  wallClock: { readonly year: number; readonly month: number; readonly day: number; readonly hour: number },
  timeZone: string,
): Date {
  const guess = Date.UTC(wallClock.year, wallClock.month - 1, wallClock.day, wallClock.hour, 0, 0, 0);
  const first = guess - zoneOffsetMs(guess, timeZone);
  const second = guess - zoneOffsetMs(first, timeZone);
  return new Date(second);
}

function localDateOf(instantMs: number, timeZone: string): { readonly year: number; readonly month: number; readonly day: number } {
  const parts = zonedParts(instantMs, timeZone);
  return { year: parts.year, month: parts.month, day: parts.day };
}

function addDays(date: { readonly year: number; readonly month: number; readonly day: number }, days: number): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days, 12, 0, 0, 0));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function utcMillisIso(date: Date): string {
  return date.toISOString();
}

/** Проверка окна визита: `.000Z`, `to > from`, длительность `<= 8 ч`. */
export function assertVisitWindow(window: P07VisitWindow): P07VisitWindow {
  if (!isUtcMillisWindow(window.from) || !isUtcMillisWindow(window.to)) {
    throw new IntakeWizardError('INVALID_WINDOW');
  }
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from || to - from > P07_MAX_WINDOW_MS) {
    throw new IntakeWizardError('INVALID_WINDOW');
  }
  return window;
}

function validateVisitWindows(windows: readonly P07VisitWindow[]): readonly P07VisitWindow[] {
  if (windows.length > P07_MAX_VISIT_WINDOWS) { throw new IntakeWizardError('TOO_MANY_WINDOWS'); }
  try {
    return decodeP07VisitWindows(windows.map(assertVisitWindow));
  } catch {
    throw new IntakeWizardError('INVALID_WINDOW');
  }
}

/**
 * Окно визита по дню и городскому слоту. Ночной слот (`22:00–06:00`) корректно
 * переходит через полночь, но остаётся интервалом ровно 8 часов.
 */
export function buildVisitWindow(input: {
  readonly now: Date;
  readonly timeZone: string;
  readonly day: IntakeDayChoice;
  readonly slot: IntakeSlotCode;
  /** Обязателен при `day === 'OTHER'`: локальная дата `YYYY-MM-DD`. */
  readonly otherDate?: string | undefined;
}): P07VisitWindow {
  const slotSpec = INTAKE_SLOT_LOCAL_HOURS[input.slot];
  let date: { readonly year: number; readonly month: number; readonly day: number };
  if (input.day === 'OTHER') {
    const otherDate = input.otherDate ?? '';
    const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(otherDate);
    if (match === null || !isUtcMillisWindow(`${otherDate}T00:00:00.000Z`)) {
      throw new IntakeWizardError('MALFORMED');
    }
    date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  } else {
    const today = localDateOf(input.now.getTime(), input.timeZone);
    date = input.day === 'TODAY' ? today : addDays(today, 1);
  }
  const from = zonedWallClockToUtc({ ...date, hour: slotSpec.startHour }, input.timeZone);
  const to = new Date(from.getTime() + slotSpec.hours * 60 * 60 * 1000);
  return assertVisitWindow({ from: utcMillisIso(from), to: utcMillisIso(to) });
}

// ---------------------------------------------------------------------------
// Переходы мастера.
// ---------------------------------------------------------------------------

export type IntakeWizardAction =
  | { readonly type: 'SELECT_CATEGORY'; readonly categoryId: string }
  | { readonly type: 'SELECT_BRAND'; readonly brandId: string }
  | { readonly type: 'SELECT_OTHER_BRAND'; readonly brandText: string }
  | { readonly type: 'SET_MODEL_TEXT'; readonly modelText: string }
  | { readonly type: 'SET_APPROXIMATE_AGE'; readonly years: number }
  | { readonly type: 'TOGGLE_FAULT'; readonly faultId: string }
  | { readonly type: 'SET_OTHER_DESCRIPTION'; readonly otherDescription: string }
  | { readonly type: 'SET_ERROR_CODE'; readonly errorCode: string }
  | { readonly type: 'SET_FAULT_DESCRIPTION'; readonly description: string }
  | { readonly type: 'ADD_PHOTO' }
  | { readonly type: 'SET_ADDRESS'; readonly street: string; readonly building: string }
  | { readonly type: 'SET_ADDRESS_DETAILS'; readonly districtId?: string; readonly apartment?: string;
      readonly entrance?: string; readonly floor?: string; readonly intercom?: string; readonly accessNotes?: string }
  | { readonly type: 'SET_DISPLAY_NAME'; readonly displayName: string }
  | { readonly type: 'SET_NO_CALL'; readonly noCall: boolean }
  | { readonly type: 'SET_ASAP'; readonly asSoonAsPossible: boolean }
  | { readonly type: 'SET_VISIT_WINDOW'; readonly window: P07VisitWindow }
  | { readonly type: 'CLEAR_VISIT_WINDOWS' }
  | { readonly type: 'TOGGLE_DETAILS'; readonly expanded: boolean }
  | { readonly type: 'EDIT_STEP'; readonly stepCode: IntakeStepCode }
  | { readonly type: 'NEXT' }
  | { readonly type: 'BACK' }
  | { readonly type: 'RESET' };

export interface IntakeAdvanceResult {
  readonly state: IntakeBuilderDraftState;
  readonly advanced: boolean;
  readonly stepCode: IntakeStepCode;
  readonly missingRequired: readonly IntakeRequiredQuestion[];
}

function nextStep(stepCode: IntakeStepCode): IntakeStepCode {
  const index = INTAKE_STEP_CODES.indexOf(stepCode);
  return INTAKE_STEP_CODES[Math.min(index + 1, INTAKE_STEP_CODES.length - 1)] ?? 'CARD_4_PREVIEW';
}

function previousStep(stepCode: IntakeStepCode): IntakeStepCode {
  const index = INTAKE_STEP_CODES.indexOf(stepCode);
  return INTAKE_STEP_CODES[Math.max(index - 1, 0)] ?? 'CARD_1_APPLIANCE';
}

function withVersion(state: IntakeBuilderDraftState, patch: Partial<IntakeBuilderDraftState>): IntakeBuilderDraftState {
  return { ...state, ...patch, stateVersion: state.stateVersion + 1 };
}

/**
 * Применяет действие к состоянию мастера. Возвращает НОВОЕ состояние
 * (иммутабельно) и явный отказ, если шаг нельзя пройти без обязательного ответа.
 */
export function advanceIntakeWizard(
  state: IntakeBuilderDraftState,
  action: IntakeWizardAction,
): IntakeAdvanceResult {
  switch (action.type) {
    case 'SELECT_CATEGORY':
      return ok(withVersion(state, {
        appliance: { ...state.appliance, categoryId: catalogId(action.categoryId) },
        fault: { ...state.fault, faultIds: [] },
      }));
    case 'SELECT_BRAND':
      return ok(withVersion(state, {
        appliance: { ...state.appliance, brandId: catalogId(action.brandId), brandText: null },
      }));
    case 'SELECT_OTHER_BRAND': {
      const brandText = trimmed(action.brandText, 200, false);
      const combined = combineBrandText(brandText, state.appliance.modelText);
      if (combined !== undefined && combined.length > 200) {
        throw new IntakeWizardError('MALFORMED');
      }
      return ok(withVersion(state, {
        appliance: { ...state.appliance, brandId: null, brandText },
      }));
    }
    case 'SET_MODEL_TEXT': {
      const modelText = trimmed(action.modelText, 200, false);
      const combined = combineBrandText(state.appliance.brandText, modelText);
      if (combined !== undefined && combined.length > 200) {
        throw new IntakeWizardError('MALFORMED');
      }
      return ok(withVersion(state, {
        appliance: { ...state.appliance, modelText },
      }));
    }
    case 'SET_APPROXIMATE_AGE': {
      if (!Number.isSafeInteger(action.years) || action.years < 0 || action.years > 100) {
        throw new IntakeWizardError('MALFORMED');
      }
      return ok(withVersion(state, { appliance: { ...state.appliance, approximateAge: action.years } }));
    }
    case 'TOGGLE_FAULT': {
      const faultId = catalogId(action.faultId);
      const exists = state.fault.faultIds.includes(faultId);
      if (!exists && state.fault.faultIds.length >= MAX_FAULT_IDS) {
        throw new IntakeWizardError('MALFORMED');
      }
      const selected = exists
        ? state.fault.faultIds.filter((id) => id !== faultId)
        : [...state.fault.faultIds, faultId];
      return ok(withVersion(state, { fault: { ...state.fault, faultIds: selected } }));
    }
    case 'SET_OTHER_DESCRIPTION':
      return ok(withVersion(state, {
        fault: { ...state.fault, otherDescription: trimmed(action.otherDescription, 1000, true) },
      }));
    case 'SET_ERROR_CODE':
      return ok(withVersion(state, { fault: { ...state.fault, errorCode: trimmed(action.errorCode, 100, false) } }));
    case 'SET_FAULT_DESCRIPTION':
      return ok(withVersion(state, { fault: { ...state.fault, description: trimmed(action.description, 2000, true) } }));
    case 'ADD_PHOTO':
      return ok(withVersion(state, { fault: { ...state.fault, photoCount: state.fault.photoCount + 1 } }));
    case 'SET_ADDRESS':
      return ok(withVersion(state, {
        visit: { ...state.visit, street: trimmed(action.street, 300, false), building: trimmed(action.building, 50, false) },
      }));
    case 'SET_ADDRESS_DETAILS': {
      const districtId = action.districtId === undefined ? state.visit.districtId : trimmed(action.districtId, 160, false);
      return ok(withVersion(state, {
        visit: {
          ...state.visit,
          districtId: districtId === null ? null : catalogId(districtId),
          apartment: action.apartment === undefined ? state.visit.apartment : trimmed(action.apartment, 50, false),
          entrance: action.entrance === undefined ? state.visit.entrance : trimmed(action.entrance, 50, false),
          floor: action.floor === undefined ? state.visit.floor : trimmed(action.floor, 50, false),
          intercom: action.intercom === undefined ? state.visit.intercom : trimmed(action.intercom, 100, false),
          accessNotes: action.accessNotes === undefined ? state.visit.accessNotes : trimmed(action.accessNotes, 1000, true),
        },
      }));
    }
    case 'SET_DISPLAY_NAME':
      return ok(withVersion(state, { visit: { ...state.visit, displayName: trimmed(action.displayName, 200, false) } }));
    case 'SET_NO_CALL':
      return ok(withVersion(state, { visit: { ...state.visit, noCall: action.noCall } }));
    case 'SET_ASAP':
      return ok(withVersion(state, {
        visit: {
          ...state.visit,
          asSoonAsPossible: action.asSoonAsPossible,
          windows: action.asSoonAsPossible ? [] : state.visit.windows,
        },
      }));
    case 'SET_VISIT_WINDOW': {
      const windows = validateVisitWindows([
        ...state.visit.windows.filter((existing) => existing.from !== action.window.from), action.window,
      ]);
      return ok(withVersion(state, { visit: { ...state.visit, windows, asSoonAsPossible: false } }));
    }
    case 'CLEAR_VISIT_WINDOWS':
      return ok(withVersion(state, { visit: { ...state.visit, windows: [] } }));
    case 'TOGGLE_DETAILS':
      return ok(withVersion(state, { detailsExpanded: action.expanded }));
    case 'EDIT_STEP':
      return ok(withVersion(state, { stepCode: action.stepCode }));
    case 'BACK':
      return ok(withVersion(state, { stepCode: previousStep(state.stepCode) }));
    case 'RESET':
      return ok(withVersion(state, createIntakeBuilderDraftState({
        connectionId: state.connectionId,
        subject: state.subject,
        pendingFlow: state.pendingFlow,
        proof: state.proof,
      })));
    case 'NEXT': {
      const missingRequired = missingRequiredAnswers(state);
      if (missingRequired.length > 0) {
        return { state, advanced: false, stepCode: state.stepCode, missingRequired };
      }
      const stepCode = nextStep(state.stepCode);
      return { state: withVersion(state, { stepCode }), advanced: true, stepCode, missingRequired: [] };
    }
  }
}

function ok(state: IntakeBuilderDraftState): IntakeAdvanceResult {
  return { state, advanced: true, stepCode: state.stepCode, missingRequired: [] };
}

// ---------------------------------------------------------------------------
// Строгий маппинг в доменные DTO (`P07ChannelForm` / `P07ChannelContext`).
// ---------------------------------------------------------------------------

export interface IntakeConsentInput {
  readonly documentVersionId: string;
  readonly evidenceRef: string;
}

export interface IntakeSubmissionMapping {
  readonly form: P07ChannelForm;
  readonly context: P07ChannelContext;
}

function combineBrandText(brandText: string | null, modelText: string | null): string | undefined {
  const parts = [brandText, modelText].filter((part): part is string => part !== null && part.length > 0);
  if (parts.length < 1) { return undefined; }
  const combined = parts.join(' ').normalize('NFC').trim();
  return combined.length < 1 ? undefined : combined;
}

/**
 * Маппинг состояния мастера в `P07ChannelForm` + `P07ChannelContext`.
 *
 * В форме НЕТ `cityId` и `name`: город — `SINGLE_CITY` домена, имя клиента —
 * только `P07ChannelContext.displayName`. `preferredWindows` уже проверены
 * (`<= 8 ч`, `.000Z`). Если обязательные ответы не собраны — отказ с их списком.
 */
export function toChannelSubmission(
  state: IntakeBuilderDraftState,
  input: {
    readonly provider: P07Provider;
    readonly environment: P07Environment;
    readonly consent: IntakeConsentInput;
  },
): IntakeSubmissionMapping {
  const missing: IntakeRequiredQuestion[] = [];
  for (const step of ['CARD_1_APPLIANCE', 'CARD_2_FAULT', 'CARD_3_VISIT'] as const) {
    missing.push(...missingRequiredAnswers({ ...state, stepCode: step }));
  }
  if (missing.length > 0) {
    throw new IntakeWizardError('REQUIRED_MISSING', missing);
  }
  const categoryId = state.appliance.categoryId;
  const street = trimmed(state.visit.street, 300, false);
  const building = trimmed(state.visit.building, 50, false);
  if (categoryId === null || street === null || building === null) {
    throw new IntakeWizardError('REQUIRED_MISSING', ['CATEGORY', 'ADDRESS']);
  }
  const brandId = state.appliance.brandId;
  const brandText = trimmed(state.appliance.brandText, 200, false);
  const modelText = trimmed(state.appliance.modelText, 200, false);
  const combinedModelText = combineBrandText(brandText, modelText);
  const appliance: P05Appliance = {
    categoryId,
    ...(brandId === null ? {} : { brandId }),
    ...(combinedModelText === undefined ? {} : { modelText: combinedModelText }),
    ...(state.appliance.approximateAge === null ? {} : { approximateAge: state.appliance.approximateAge }),
  };
  const otherDescription = trimmed(state.fault.otherDescription, 1000, true);
  const description = trimmed(state.fault.description, 2000, true);
  const errorCode = trimmed(state.fault.errorCode, 100, false);
  const faultIds = [...new Set(state.fault.faultIds)];
  if (faultIds.length > MAX_FAULT_IDS) { throw new IntakeWizardError('MALFORMED'); }
  const fault: P05Fault = {
    faultIds,
    ...(otherDescription === null ? {} : { otherDescription }),
    ...(description === null ? {} : { description }),
    ...(errorCode === null ? {} : { errorCode }),
  };
  const districtId = state.visit.districtId;
  const apartment = trimmed(state.visit.apartment, 50, false);
  const entrance = trimmed(state.visit.entrance, 50, false);
  const floor = trimmed(state.visit.floor, 50, false);
  const intercom = trimmed(state.visit.intercom, 100, false);
  const accessNotes = trimmed(state.visit.accessNotes, 1000, true);
  const address: P05Address = {
    street,
    building,
    ...(districtId === null ? {} : { districtId }),
    ...(apartment === null ? {} : { apartment }),
    ...(entrance === null ? {} : { entrance }),
    ...(floor === null ? {} : { floor }),
    ...(intercom === null ? {} : { intercom }),
    ...(accessNotes === null ? {} : { accessNotes }),
  };
  const windows = validateVisitWindows(state.visit.windows);
  const form: P07ChannelForm = {
    appliance,
    fault,
    address,
    ...(windows.length < 1 ? {} : { preferredWindows: windows }),
    noCall: state.visit.noCall,
    consent: input.consent,
  };
  const displayName = trimmed(state.visit.displayName, 200, false);
  const context: P07ChannelContext = {
    provider: input.provider,
    connectionId: state.connectionId,
    subject: state.subject,
    environment: input.environment,
    ...(displayName === null ? {} : { displayName }),
  };
  try {
    return { form: decodeP07ChannelForm(form), context: decodeP07ChannelContext(context) };
  } catch (error) {
    if (error instanceof P05DecodeError) { throw new IntakeWizardError('MALFORMED'); }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Хранение состояния в `foundation.channel_intake_builder_states` (§2.5).
// ---------------------------------------------------------------------------

const BUILDER_AAD_DOMAIN: ChannelInlineAadDomain = 'p07/channel-builder/v1';

/** AAD-контекст строки: `connectionId` + digest субъекта (не более 96 символов). */
export function builderAadContext(connectionId: string, subject: string): string {
  const digest = createHash('sha256').update(subject, 'utf8').digest('hex').slice(0, 32);
  return `${connectionId}:${digest}`;
}

export interface PersistedBuilderState {
  readonly id: string;
  readonly stepCode: IntakeStepCode;
  readonly stateVersion: number;
  readonly draftId: string | null;
  readonly pendingFlow: IntakePendingFlow | null;
  readonly proof: P07ChannelProof | null;
  readonly state: IntakeBuilderDraftState;
}

export interface IntakeBuilderStore {
  load(connectionId: string, subject: string): Promise<PersistedBuilderState | null>;
  save(state: IntakeBuilderDraftState, options?: {
    readonly draftId?: string | null | undefined;
    /** Required to update an active builder or explicitly transition from a pending flow. */
    readonly expected?: Pick<PersistedBuilderState, 'id' | 'stateVersion'>;
    /** Optional explicit expiration timestamp (e.g. `proof.admission.validUntil`). */
    readonly expiresAt?: Date | string | undefined;
  }): Promise<number>;
  /** Атомарная очистка: `'SCRUB'` при отправке, `'DELETE'` при отмене. */
  scrubOrDelete(input: {
    readonly connectionId: string;
    readonly subject: string;
    readonly expectedId: string;
    readonly expectedVersion: number;
    readonly mode: 'SCRUB' | 'DELETE';
    /** Optional caller transaction client for atomic commit-and-scrub. */
    readonly client?: PoolClient | undefined;
  }): Promise<boolean>;
}

const SCRUB_SQL = `WITH active AS MATERIALIZED (
  SELECT id FROM foundation.channel_intake_builder_states
   WHERE id = $5::uuid AND connection_id = $1::uuid AND subject = $2::varchar
     AND state_version = $3::bigint AND submitted_at IS NULL
   FOR UPDATE
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM active)
  THEN foundation.channel_intake_builder_scrub_or_delete($1::uuid, $2::varchar, $3::bigint, $4::varchar)
  ELSE false END AS done`;

interface BuilderRow {
  id: string;
  step_code: string;
  state_version: string;
  draft_id: string | null;
  key_id: string | null;
  wrapped_dek: Buffer | null;
  nonce: Buffer | null;
  ciphertext: Buffer | null;
  auth_tag: Buffer | null;
  aad_context: string | null;
}

const BUILDER_COLUMNS = `id, step_code, state_version::text AS state_version, draft_id,
  key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context`;

/**
 * Реализация хранилища мастера: контекст ожидающего потока и `P07ChannelProof`
 * лежат ТОЛЬКО внутри зашифрованного конверта (`ChannelInlineCipher`,
 * `p07/channel-builder/v1`), а незашифрованными остаются лишь служебные колонки
 * `step_code` / `state_version` / `draft_id` / TTL.
 */
export function createIntakeBuilderStore(
  pool: Pick<Pool, 'connect'>,
  cipher: ChannelInlineCipher,
  options?: {
    readonly now?: (() => Date) | undefined;
    readonly ttlMs?: number | undefined;
  },
): IntakeBuilderStore {
  const customNow = options?.now;
  const ttlMs = options?.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
  return {
    async load(connectionId: string, subject: string): Promise<PersistedBuilderState | null> {
      const client: PoolClient = await pool.connect();
      try {
        const result = customNow === undefined
          ? await client.query<BuilderRow>(
            `SELECT ${BUILDER_COLUMNS} FROM foundation.channel_intake_builder_states
             WHERE connection_id = $1::uuid AND subject = $2::varchar AND submitted_at IS NULL
               AND step_code = ANY($3::varchar[]) AND expires_at > clock_timestamp()`,
            [connectionId, subject, INTAKE_STEP_CODES],
          )
          : await client.query<BuilderRow>(
            `SELECT ${BUILDER_COLUMNS} FROM foundation.channel_intake_builder_states
             WHERE connection_id = $1::uuid AND subject = $2::varchar AND submitted_at IS NULL
               AND step_code = ANY($4::varchar[]) AND expires_at > $3::timestamptz`,
            [connectionId, subject, customNow().toISOString(), INTAKE_STEP_CODES],
          );
        const row = result.rows[0];
        if (row === undefined) { return null; }
        if (row.key_id === null || row.wrapped_dek === null || row.nonce === null
          || row.ciphertext === null || row.auth_tag === null || row.aad_context === null) {
          throw new IntakeWizardError('MALFORMED');
        }
        const envelope: ChannelInlineEnvelope = {
          keyId: row.key_id,
          wrappedDek: row.wrapped_dek,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          authTag: row.auth_tag,
          aadContext: row.aad_context,
        };
        const decoded = cipher.openJson(BUILDER_AAD_DOMAIN, builderAadContext(connectionId, subject), envelope);
        const stateVersion = Number.parseInt(row.state_version, 10);
        const state = { ...decodeDraftState(decoded), stateVersion, draftId: row.draft_id };
        if (state.stepCode !== row.step_code || state.connectionId !== connectionId || state.subject !== subject) {
          throw new IntakeWizardError('MALFORMED');
        }
        return {
          id: row.id,
          stepCode: state.stepCode,
          stateVersion,
          draftId: row.draft_id,
          pendingFlow: state.pendingFlow,
          proof: state.proof,
          state,
        };
      } finally {
        client.release();
      }
    },

    async save(state, saveOptions): Promise<number> {
      let explicitExpiresIso: string | undefined;
      if (saveOptions?.expiresAt !== undefined) {
        const parsed = saveOptions.expiresAt instanceof Date
          ? saveOptions.expiresAt
          : new Date(saveOptions.expiresAt);
        if (!Number.isFinite(parsed.getTime())) {
          throw new IntakeWizardError('MALFORMED');
        }
        explicitExpiresIso = parsed.toISOString();
      }
      const client = await pool.connect();
      try {
        const envelope = cipher.sealJson(BUILDER_AAD_DOMAIN, builderAadContext(state.connectionId, state.subject), state);
        const draftId = saveOptions?.draftId === undefined ? state.draftId : saveOptions.draftId;
        const baseFields = [state.connectionId, state.subject, draftId, state.stepCode, envelope.keyId, envelope.wrappedDek,
          envelope.nonce, envelope.ciphertext, envelope.authTag, envelope.aadContext];
        const expected = saveOptions?.expected;
        let result: { rows: { state_version: string }[] };
        if (customNow === undefined) {
          const expiresParam = explicitExpiresIso ?? ttlMs;
          const expiresSql = explicitExpiresIso !== undefined
            ? '$11::timestamptz'
            : "clock_timestamp() + ($11::double precision * interval '1 millisecond')";
          result = expected === undefined
            ? await client.query<{ state_version: string }>(`INSERT INTO foundation.channel_intake_builder_states AS builder
               (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag,
                aad_context, state_version, expires_at)
             VALUES ($12::uuid, $1::uuid, $2::varchar, $3::uuid, $4::varchar, $5::varchar, $6::bytea, $7::bytea,
                     $8::bytea, $9::bytea, $10::varchar, 1, ${expiresSql})
             ON CONFLICT (connection_id, subject) WHERE submitted_at IS NULL DO UPDATE
               SET draft_id = excluded.draft_id,
                   step_code = excluded.step_code,
                   key_id = excluded.key_id,
                   wrapped_dek = excluded.wrapped_dek,
                   nonce = excluded.nonce,
                   ciphertext = excluded.ciphertext,
                   auth_tag = excluded.auth_tag,
                   aad_context = excluded.aad_context,
                   state_version = builder.state_version + 1,
                   expires_at = excluded.expires_at,
                   updated_at = clock_timestamp()
             WHERE builder.expires_at <= clock_timestamp()
             RETURNING state_version::text AS state_version`, [...baseFields, expiresParam, randomUUID()])
            : await client.query<{ state_version: string }>(`UPDATE foundation.channel_intake_builder_states
             SET draft_id = $3::uuid, step_code = $4::varchar, key_id = $5::varchar, wrapped_dek = $6::bytea,
                 nonce = $7::bytea, ciphertext = $8::bytea, auth_tag = $9::bytea, aad_context = $10::varchar,
                 expires_at = ${expiresSql},
                 state_version = state_version + 1, updated_at = clock_timestamp()
             WHERE connection_id = $1::uuid AND subject = $2::varchar AND id = $12::uuid
               AND state_version = $13::bigint AND submitted_at IS NULL AND expires_at > clock_timestamp()
             RETURNING state_version::text AS state_version`, [...baseFields, expiresParam, expected.id, String(expected.stateVersion)]);
        } else {
          const current = customNow();
          const currentIso = current.toISOString();
          const expiresIso = explicitExpiresIso ?? new Date(current.getTime() + ttlMs).toISOString();
          result = expected === undefined
            ? await client.query<{ state_version: string }>(`INSERT INTO foundation.channel_intake_builder_states AS builder
               (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag,
                aad_context, state_version, expires_at)
             VALUES ($13::uuid, $1::uuid, $2::varchar, $3::uuid, $4::varchar, $5::varchar, $6::bytea, $7::bytea,
                     $8::bytea, $9::bytea, $10::varchar, 1, $11::timestamptz)
             ON CONFLICT (connection_id, subject) WHERE submitted_at IS NULL DO UPDATE
               SET draft_id = excluded.draft_id,
                   step_code = excluded.step_code,
                   key_id = excluded.key_id,
                   wrapped_dek = excluded.wrapped_dek,
                   nonce = excluded.nonce,
                   ciphertext = excluded.ciphertext,
                   auth_tag = excluded.auth_tag,
                   aad_context = excluded.aad_context,
                   state_version = builder.state_version + 1,
                   expires_at = excluded.expires_at,
                   updated_at = $12::timestamptz
             WHERE builder.expires_at <= $12::timestamptz
             RETURNING state_version::text AS state_version`, [...baseFields, expiresIso, currentIso, randomUUID()])
            : await client.query<{ state_version: string }>(`UPDATE foundation.channel_intake_builder_states
             SET draft_id = $3::uuid, step_code = $4::varchar, key_id = $5::varchar, wrapped_dek = $6::bytea,
                 nonce = $7::bytea, ciphertext = $8::bytea, auth_tag = $9::bytea, aad_context = $10::varchar,
                 expires_at = $11::timestamptz, state_version = state_version + 1, updated_at = $12::timestamptz
             WHERE connection_id = $1::uuid AND subject = $2::varchar AND id = $13::uuid
               AND state_version = $14::bigint AND submitted_at IS NULL AND expires_at > $12::timestamptz
             RETURNING state_version::text AS state_version`,
              [...baseFields, expiresIso, currentIso, expected.id, String(expected.stateVersion)]);
        }
        const row = result.rows[0];
        if (row === undefined) { throw new IntakeWizardError('STALE_VERSION'); }
        return Number.parseInt(row.state_version, 10);
      } finally {
        client.release();
      }
    },

    async scrubOrDelete(input): Promise<boolean> {
      const params = [input.connectionId, input.subject, String(input.expectedVersion), input.mode, input.expectedId];
      if (input.client !== undefined) {
        const result = await input.client.query<{ done: boolean }>(SCRUB_SQL, params);
        return result.rows[0]?.done === true;
      }
      const client = await pool.connect();
      try {
        const result = await client.query<{ done: boolean }>(SCRUB_SQL, params);
        return result.rows[0]?.done === true;
      } finally {
        client.release();
      }
    },
  };
}

function decodeDraftState(value: unknown): IntakeBuilderDraftState {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) { throw new IntakeWizardError('MALFORMED'); }
  const record = value as Record<string, unknown>;
  const stepCode = record['stepCode'];
  if (typeof stepCode !== 'string' || !INTAKE_STEP_CODES.includes(stepCode as IntakeStepCode)) {
    throw new IntakeWizardError('MALFORMED');
  }
  const connectionId = record['connectionId'];
  const subject = record['subject'];
  const stateVersion = record['stateVersion'];
  const detailsExpanded = record['detailsExpanded'];
  const appliance = record['appliance'];
  const fault = record['fault'];
  const visit = record['visit'];
  if (typeof connectionId !== 'string' || typeof subject !== 'string'
    || typeof stateVersion !== 'number' || !Number.isSafeInteger(stateVersion)
    || typeof detailsExpanded !== 'boolean'
    || appliance === null || typeof appliance !== 'object' || Array.isArray(appliance)
    || fault === null || typeof fault !== 'object' || Array.isArray(fault)
    || visit === null || typeof visit !== 'object' || Array.isArray(visit)) {
    throw new IntakeWizardError('MALFORMED');
  }
  const faultRec = fault as Record<string, unknown>;
  const visitRec = visit as Record<string, unknown>;
  if (!Array.isArray(faultRec['faultIds'])
    || typeof faultRec['photoCount'] !== 'number' || !Number.isSafeInteger(faultRec['photoCount']) || faultRec['photoCount'] < 0
    || typeof visitRec['noCall'] !== 'boolean'
    || typeof visitRec['asSoonAsPossible'] !== 'boolean'
    || !Array.isArray(visitRec['windows'])) {
    throw new IntakeWizardError('MALFORMED');
  }
  return value as unknown as IntakeBuilderDraftState;
}

/** Полный движок мастера: состояние + переходы + маппинг (для DI в адаптеры). */
export class IntakeWizardEngine {
  constructor(private state: IntakeBuilderDraftState) {}

  get current(): IntakeBuilderDraftState { return this.state; }

  advance(action: IntakeWizardAction): IntakeAdvanceResult {
    const result = advanceIntakeWizard(this.state, action);
    this.state = result.state;
    return result;
  }

  missingRequired(): readonly IntakeRequiredQuestion[] {
    return missingRequiredAnswers(this.state);
  }

  toSubmission(input: {
    readonly provider: P07Provider;
    readonly environment: P07Environment;
    readonly consent: IntakeConsentInput;
  }): IntakeSubmissionMapping {
    return toChannelSubmission(this.state, input);
  }
}
