/**
 * P07-ADAPTER-CORE · исполнение «Живого пульта» (Single Living Card)
 * (docs/P07-ADAPTER-CONTRACT.md §2.3, §2.7, §2.8.1–§2.8.2, §5.2 п.4;
 *  docs/P07-VK-CONTRACT.md §4.3; docs/P07-TG-CONTRACT.md §4.2; docs/P07-MAX-CONTRACT.md §5.2; D110, D111).
 *
 * Три обязательных свойства, которые проверяются тестами `§8.6`:
 *
 *  1. **Трёхшаговый out-of-tx протокол.** (1) короткое чтение текущей карточки и
 *     `state_version` → выбор `EDIT` / `REISSUE_WITH_CLEANUP`; (2) ВНЕШНИЙ вызов
 *     (send/edit/clear keyboard/toast) строго ВНЕ транзакции — соединение БД не
 *     удерживается на время HTTP (`RuntimeDatabase`: `max: 2`, `1000 ms`);
 *     (3) короткая транзакция под `foundation.p07_living_card_lock_key(
 *     connection_id, chat_address)` с оптимистичным `UPDATE ... WHERE
 *     state_version = $expected` либо `INSERT ... ON CONFLICT DO NOTHING`.
 *  2. **Anchor-Down Reissue (`D110`).** Клик inline-кнопки — `EDIT` на месте.
 *     Сообщение/контакт/медиа клиента ниже пульта, истечение `editable_until`
 *     (VK 24 ч) и переход через `ReplyKeyboardMarkup` `REQUEST_CONTACT` в TG
 *     требуют `REISSUE_WITH_CLEANUP`: снять клавиатуру со старой карточки,
 *     (в TG после контакта — `remove_keyboard: true`) и выпустить пульт внизу,
 *     в MAX с `notify: false`.
 *  3. **Мягкое самовосстановление (`D111`).** Устаревший токен/`409`/`412`/
 *     `404` не показываются клиенту: нейтральный микро-тост «Экран обновлён» и
 *     перерисовка актуального экрана.
 *
 * Прямых `fetch` к Telegram/VK/MAX здесь нет: внешние вызовы — только через
 * инъектированный `LivingCardTransportPort`, БД — через `LivingCardStateStore`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { P07Provider } from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import type {
  ExistingLivingCardRef,
  LivingCardButton,
  LivingCardCapabilities,
  LivingCardRendererPort,
  LivingCardScreen,
  LivingCardScreenKind,
  RenderedLivingCard,
} from './ports.js';

/** Целевой отклик на нажатие кнопки: спиннер снимается осмысленным тостом (§2.8.2). */
export const MICRO_TOAST_MAX_LATENCY_MS = 400;
/** VK `show_snackbar.text` ограничен 90 символами UTF-16 — общий предел микро-тоста. */
export const MICRO_TOAST_MAX_CHARS = 90;
/** Нейтральный тост вместо ошибки на устаревшей кнопке (§2.8.2 п.1). */
export const STALE_ACTION_TOAST = 'Экран обновлён';
/** Окно тишины коалесценции серии медиа (§2.8.1 п.3). */
export const MEDIA_COALESCE_MIN_MS = 800;
export const MEDIA_COALESCE_MAX_MS = 1000;
export const MEDIA_COALESCE_DEFAULT_MS = 900;
/** VK: `editable_until = now + 23h50m` (окно 24 ч с запасом 10 минут). */
export const LIVING_CARD_EDIT_WINDOW_MARGIN_SECONDS = 600;
const LIVING_CARD_TRANSPORT_TIMEOUT_MS = 8_000;

/**
 * Микро-тост: короткая строка без переносов, усечённая до 90 символов UTF-16
 * (лимит VK `show_snackbar`, самый строгий из трёх платформ). Усечение идёт по
 * code points, чтобы не разорвать суррогатную пару.
 */
export function normalizeMicroToast(text: string): string {
  if (typeof text !== 'string') { throw new TypeError('micro toast must be a string'); }
  const singleLine = text.replace(/[\r\n\t]+/gu, ' ').trim();
  if (singleLine.length <= MICRO_TOAST_MAX_CHARS) { return singleLine; }
  let result = '';
  for (const char of singleLine) {
    if (result.length + char.length > MICRO_TOAST_MAX_CHARS - 1) { break; }
    result += char;
  }
  return `${result.trimEnd()}…`;
}

export type LivingCardUpdateTrigger = 'CALLBACK' | 'MESSAGE' | 'CONTACT' | 'MEDIA' | 'RENDER';

export type LivingCardUpdateOutcome = 'UPDATED' | 'REISSUED' | 'SENT' | 'REFRESHED' | 'FAILED';

/** Текущая строка `foundation.channel_living_cards` (только нужные колонки). */
export interface LivingCardRow {
  readonly platformMsgId: string;
  readonly stateVersion: number;
  readonly editableUntil: string | null;
  readonly screenKind: string;
}

export interface LivingCardCommitInput {
  readonly connectionId: string;
  readonly chatAddress: string;
  readonly endpointId: string | null;
  readonly screenKind: LivingCardScreenKind;
  readonly platformMsgId: string;
  /** `null` — первичная отправка (`INSERT ... ON CONFLICT DO NOTHING`). */
  readonly expectedStateVersion: number | null;
  readonly editableUntil: string | null;
}

export type LivingCardCommitResult =
  | { readonly outcome: 'COMMITTED'; readonly stateVersion: number }
  | { readonly outcome: 'CONFLICT'; readonly stateVersion: number | null };

/** Шаг 1 и шаг 3 протокола; каждая операция — своя короткая транзакция. */
export interface LivingCardStateStore {
  readCard(connectionId: string, chatAddress: string): Promise<LivingCardRow | null>;
  commitCard(input: LivingCardCommitInput): Promise<LivingCardCommitResult>;
}

/** Внешний платформенный вызов. Никаких деталей платформы в общем модуле. */
export interface LivingCardTransportPort {
  send(input: {
    readonly connectionId: string;
    readonly chatAddress: string;
    readonly payload: unknown;
    /** MAX `notify: false` на `REISSUE_WITH_CLEANUP` (§2.8.1 п.2). */
    readonly notify: boolean;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly platformMsgId: string }>;
  edit(input: {
    readonly platformMsgId: string;
    readonly payload: unknown;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void>;
  /** Best-effort снятие inline-клавиатуры со старой карточки перед перевыпуском. */
  clearInlineKeyboard(input: {
    readonly platformMsgId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void>;
  /**
   * Best-effort удаление устаревшей карточки после перевыпуска. Необязателен:
   * платформа, у которой удаление своего сообщения недоступно, его не реализует
   * и сохраняет прежнее поведение «снять клавиатуру и оставить сообщение».
   *
   * Зачем: `REISSUE_WITH_CLEANUP` выпускает новый пульт внизу, а старый остаётся
   * в переписке без кнопок и копится с каждым перевыпуском. Удаление оставляет
   * ровно одну актуальную карточку.
   *
   * Важно: удалить можно только СООБЩЕНИЕ БОТА. Сообщение клиента (например,
   * пересланный контакт) платформа удалять не даёт.
   *
   * Объявлено свойством-функцией, а не методом: вызов отвязан от объекта, и
   * `this` внутри реализации не используется.
   */
  deleteCard?: (input: {
    readonly platformMsgId: string;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<void>;
  /** TG: `reply_markup: { remove_keyboard: true }` после получения контакта. */
  removeReplyKeyboard(input: {
    readonly connectionId: string;
    readonly chatAddress: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void>;
  /** Микро-тост (`answerCallbackQuery` / `messages.sendMessageEventAnswer` / `POST /answers`). */
  answer(input: {
    readonly actionToken: string;
    readonly text: string;
    readonly showAlert?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void>;
}

/** Платформа ответила, что токен/сообщение/версия устарели (`409`/`412`/`404`). */
export type StaleLivingCardCode = 'TOKEN_STALE' | 'CONFLICT_409' | 'CONFLICT_412' | 'MESSAGE_NOT_FOUND';

export class StaleLivingCardError extends Error {
  constructor(readonly code: StaleLivingCardCode) {
    super(`Stale living card action: ${code}`);
    this.name = 'StaleLivingCardError';
  }
}

export interface LivingCardRunnerDeps {
  readonly store: LivingCardStateStore;
  readonly renderer: LivingCardRendererPort;
  readonly transport: LivingCardTransportPort;
  readonly loadCurrentScreen: (
    scope: Pick<LivingCardUpdateRequest, 'provider' | 'connectionId' | 'chatAddress' | 'endpointId'>,
    card: LivingCardRow | null,
  ) => Promise<LivingCardScreen>;
  /** Детерминированные часы для тестов; по умолчанию `new Date()`. */
  readonly now?: (() => Date) | undefined;
  /** Канал наблюдаемости (`channel_living_card_failed`), без ПД. */
  readonly onError?: ((error: unknown) => void) | undefined;
}

export interface LivingCardUpdateRequest {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly chatAddress: string;
  readonly endpointId: string | null;
  readonly trigger: LivingCardUpdateTrigger;
  readonly screen: LivingCardScreen;
  readonly actionToken?: string | undefined;
  readonly toast?: { readonly text: string; readonly showAlert?: boolean } | undefined;
  readonly forceAnchorDown?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface LivingCardUpdateResult {
  readonly outcome: LivingCardUpdateOutcome;
  readonly mode: RenderedLivingCard['mode'];
  readonly stateVersion: number | null;
  readonly platformMsgId: string | null;
  /** Фактически показанный клиенту тост (`null`, если тоста не было). */
  readonly toast: string | null;
  readonly softRefreshed: boolean;
}

/** Есть ли на экране кнопка `REQUEST_CONTACT` (в TG она требует reply-клавиатуры). */
export function screenHasRequestContact(screen: LivingCardScreen): boolean {
  for (const row of screen.buttons) {
    for (const button of row) {
      if (button.kind === 'REQUEST_CONTACT') { return true; }
    }
  }
  return false;
}

/** Плоский список кнопок экрана (для валидации лимитов платформы). */
export function livingCardButtons(screen: LivingCardScreen): readonly LivingCardButton[] {
  return screen.buttons.flat();
}

/**
 * Выбор режима обновления по источнику события (`D110`).
 *
 * `EDIT` разрешён только для клика inline-кнопки (или принудительного
 * перерендера) при существующей карточке внутри окна `editable_until` и при
 * отсутствии `REQUEST_CONTACT` в Telegram.
 */
export function selectLivingCardMode(input: {
  readonly provider: P07Provider;
  readonly trigger: LivingCardUpdateTrigger;
  readonly screen: LivingCardScreen;
  readonly existingCard: ExistingLivingCardRef | null;
  readonly now: Date;
  readonly forceAnchorDown?: boolean | undefined;
}): RenderedLivingCard['mode'] {
  if (input.forceAnchorDown === true) { return 'REISSUE_WITH_CLEANUP'; }
  if (input.provider === 'TG' && screenHasRequestContact(input.screen)) { return 'REISSUE_WITH_CLEANUP'; }
  if (input.existingCard === null) { return 'SEND'; }
  if (input.trigger !== 'CALLBACK' && input.trigger !== 'RENDER') { return 'REISSUE_WITH_CLEANUP'; }
  const editableUntil = input.existingCard.editableUntil;
  if (editableUntil !== null) {
    const until = Date.parse(editableUntil);
    if (Number.isNaN(until) || input.now.getTime() >= until) { return 'REISSUE_WITH_CLEANUP'; }
  }
  return 'EDIT';
}

/** Новое значение `editable_until`: `null` для TG/MAX, `now + 23h50m` для VK. */
export function editableUntilFor(caps: LivingCardCapabilities, now: Date): string | null {
  if (caps.editWindowSeconds === null) { return null; }
  const windowMs = Math.max(0, caps.editWindowSeconds - LIVING_CARD_EDIT_WINDOW_MARGIN_SECONDS) * 1000;
  return new Date(now.getTime() + windowMs).toISOString();
}

function isStaleError(error: unknown): error is StaleLivingCardError {
  return error instanceof StaleLivingCardError;
}

async function bestEffort(run: () => Promise<void>, onError: ((error: unknown) => void) | undefined): Promise<void> {
  try {
    await run();
  } catch (error) {
    // Снятие клавиатуры со старой карточки — best-effort: 404/409 не мешают
    // выпустить актуальный пульт внизу.
    onError?.(error);
  }
}

function toastOf(request: LivingCardUpdateRequest): string | null {
  return request.actionToken === undefined || request.toast === undefined ? null : normalizeMicroToast(request.toast.text);
}

function transportSignal(timeoutMs: number, caller?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return caller === undefined ? deadline : AbortSignal.any([deadline, caller]);
}

function answerCallback(
  deps: LivingCardRunnerDeps,
  request: LivingCardUpdateRequest,
  text: string | null,
  showAlert?: boolean,
): Promise<void> {
  const actionToken = request.actionToken;
  if (actionToken === undefined || text === null) { return Promise.resolve(); }
  const signal = transportSignal(MICRO_TOAST_MAX_LATENCY_MS, request.signal);
  return bestEffort(() => deps.transport.answer({ actionToken, text, showAlert, signal }), deps.onError);
}

/**
 * Шаг 2: внешний вызов вне транзакции. Точно одна операция записи карточки:
 * `EDIT` — редактирование на месте, иначе — новая карточка внизу.
 */
async function deliver(
  deps: LivingCardRunnerDeps,
  request: LivingCardUpdateRequest,
  mode: RenderedLivingCard['mode'],
  rendered: RenderedLivingCard,
  existing: ExistingLivingCardRef | null,
): Promise<{ readonly platformMsgId: string; readonly mode: RenderedLivingCard['mode'] }> {
  const notify = !(request.provider === 'MAX' && mode === 'REISSUE_WITH_CLEANUP');
  if (mode === 'EDIT' && existing !== null) {
    await deps.transport.edit({ platformMsgId: existing.platformMsgId, payload: rendered.payload,
      signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, request.signal) });
    return { platformMsgId: existing.platformMsgId, mode: 'EDIT' };
  }
  if (mode === 'REISSUE_WITH_CLEANUP' && existing !== null) {
    await bestEffort(
      () => deps.transport.clearInlineKeyboard({ platformMsgId: existing.platformMsgId,
        signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, request.signal) }),
      deps.onError,
    );
    if (request.provider === 'TG' && request.trigger === 'CONTACT') {
      await bestEffort(
        () => deps.transport.removeReplyKeyboard({
          connectionId: request.connectionId,
          chatAddress: request.chatAddress,
          signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, request.signal),
        }),
        deps.onError,
      );
    }
  }
  const sent = await deps.transport.send({
    connectionId: request.connectionId,
    chatAddress: request.chatAddress,
    payload: rendered.payload,
    notify,
    signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, request.signal),
  });
  // Удаление ПОСЛЕ успешной отправки новой карточки: если оно не удастся,
  // актуальный пульт уже на месте, а старая карточка просто останется.
  const deleteStale = deps.transport.deleteCard;
  if (mode === 'REISSUE_WITH_CLEANUP' && existing !== null && deleteStale !== undefined) {
    const staleMsgId = existing.platformMsgId;
    await bestEffort(
      () => deleteStale({ platformMsgId: staleMsgId,
        signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, request.signal) }),
      deps.onError,
    );
  }
  return { platformMsgId: sent.platformMsgId, mode };
}

async function commit(
  deps: LivingCardRunnerDeps,
  request: LivingCardUpdateRequest,
  delivered: { readonly platformMsgId: string; readonly mode: RenderedLivingCard['mode'] },
  existing: ExistingLivingCardRef | null,
  now: Date,
): Promise<LivingCardCommitResult> {
  return deps.store.commitCard({
    connectionId: request.connectionId,
    chatAddress: request.chatAddress,
    endpointId: request.endpointId,
    screenKind: request.screen.kind,
    platformMsgId: delivered.platformMsgId,
    // Шаг 3 §2.3: `INSERT ... ON CONFLICT DO NOTHING` только при ПЕРВИЧНОЙ
    // отправке; и `EDIT`, и `REISSUE_WITH_CLEANUP` обновляют существующую
    // строку оптимистично по ожидаемой `state_version`.
    expectedStateVersion: existing === null ? null : existing.stateVersion,
    editableUntil: delivered.mode === 'EDIT'
      ? existing?.editableUntil ?? null
      : editableUntilFor(deps.renderer.livingCapabilities(), now),
  });
}

async function clearUncommittedCard(
  deps: LivingCardRunnerDeps,
  delivered: { readonly platformMsgId: string; readonly mode: RenderedLivingCard['mode'] },
  signal: AbortSignal | undefined,
): Promise<void> {
  if (delivered.mode === 'EDIT') { return; }
  await bestEffort(() => deps.transport.clearInlineKeyboard({ platformMsgId: delivered.platformMsgId,
    signal: transportSignal(LIVING_CARD_TRANSPORT_TIMEOUT_MS, signal) }),
    deps.onError);
}

function outcomeFor(mode: RenderedLivingCard['mode'], existing: ExistingLivingCardRef | null): LivingCardUpdateOutcome {
  if (mode === 'EDIT') { return 'UPDATED'; }
  return existing === null ? 'SENT' : 'REISSUED';
}

/**
 * Полный цикл обновления пульта: чтение → (тост + внешний вызов) → оптимистичная
 * запись. Любой признак устаревания уходит в `resolveStaleActionGracefully`.
 */
export async function runLivingCardUpdate(
  deps: LivingCardRunnerDeps,
  request: LivingCardUpdateRequest,
): Promise<LivingCardUpdateResult> {
  const now = deps.now?.() ?? new Date();
  const toast = toastOf(request);
  const answering = answerCallback(deps, request, toast, request.toast?.showAlert);
  // ACK кнопки независим от чтения. Транзакция чтения закрывается до отправки карточки.
  let card: LivingCardRow | null;
  try {
    card = await deps.store.readCard(request.connectionId, request.chatAddress);
  } catch (error) {
    deps.onError?.(error);
    await answering;
    return {
      outcome: 'FAILED',
      mode: 'SEND',
      stateVersion: null,
      platformMsgId: null,
      toast,
      softRefreshed: false,
    };
  }
  const existing: ExistingLivingCardRef | null = card === null
    ? null
    : { platformMsgId: card.platformMsgId, stateVersion: card.stateVersion, editableUntil: card.editableUntil };
  const mode = selectLivingCardMode({
    provider: request.provider,
    trigger: request.trigger,
    screen: request.screen,
    existingCard: existing,
    now,
    forceAnchorDown: request.forceAnchorDown,
  });
  // Шаг 2: внешние вызовы вне транзакции.
  await answering;
  let delivered: { readonly platformMsgId: string; readonly mode: RenderedLivingCard['mode'] };
  try {
    const rendered = deps.renderer.renderCard(
      request.screen, deps.renderer.livingCapabilities(), existing, now,
      mode === 'REISSUE_WITH_CLEANUP' ? { forceAnchorDown: true } : undefined,
    );
    delivered = await deliver(deps, request, mode, rendered, existing);
  } catch (error) {
    if (isStaleError(error)) {
      const missingMsgId = mode === 'EDIT' && error.code === 'MESSAGE_NOT_FOUND' ? existing?.platformMsgId : undefined;
      return resolveStaleActionGracefully(deps, request, missingMsgId);
    }
    deps.onError?.(error);
    return {
      outcome: 'FAILED',
      mode,
      stateVersion: existing?.stateVersion ?? null,
      platformMsgId: existing?.platformMsgId ?? null,
      toast,
      softRefreshed: false,
    };
  }

  // Шаг 3: короткая транзакция под advisory-блокировкой, оптимистичная версия.
  let committed: LivingCardCommitResult;
  try {
    committed = await commit(deps, request, delivered, existing, now);
  } catch (error) {
    deps.onError?.(error);
    return {
      outcome: 'FAILED',
      mode: delivered.mode,
      stateVersion: existing?.stateVersion ?? null,
      platformMsgId: delivered.platformMsgId,
      toast,
      softRefreshed: false,
    };
  }
  if (committed.outcome === 'CONFLICT') {
    await clearUncommittedCard(deps, delivered, request.signal);
    return resolveStaleActionGracefully(deps, request);
  }
  return {
    outcome: outcomeFor(delivered.mode, existing),
    mode: delivered.mode,
    stateVersion: committed.stateVersion,
    platformMsgId: delivered.platformMsgId,
    toast,
    softRefreshed: false,
  };
}

/**
 * Мягкое самовосстановление (`D111`): вместо `409`/`412`/`404` клиент получает
 * нейтральный тост и актуальный экран. Функция никогда не бросает.
 */
export async function resolveStaleActionGracefully(
  deps: LivingCardRunnerDeps,
  request: LivingCardUpdateRequest,
  missingMsgId?: string,
): Promise<LivingCardUpdateResult> {
  const now = deps.now?.() ?? new Date();
  await answerCallback(deps, request, STALE_ACTION_TOAST);
  let card: LivingCardRow | null;
  try {
    card = await deps.store.readCard(request.connectionId, request.chatAddress);
  } catch (error) {
    deps.onError?.(error);
    return {
      outcome: 'FAILED',
      mode: 'SEND',
      stateVersion: null,
      platformMsgId: null,
      toast: STALE_ACTION_TOAST,
      softRefreshed: true,
    };
  }
  const existing: ExistingLivingCardRef | null = card === null
    ? null
    : { platformMsgId: card.platformMsgId, stateVersion: card.stateVersion, editableUntil: card.editableUntil };
  let mode: RenderedLivingCard['mode'] = 'SEND';
  try {
    const { provider, connectionId, chatAddress, endpointId } = request;
    const screen = await deps.loadCurrentScreen({ provider, connectionId, chatAddress, endpointId }, card);
    const refreshed = { ...request, screen };
    mode = selectLivingCardMode({
      provider, trigger: 'RENDER', screen, existingCard: existing, now,
      forceAnchorDown: missingMsgId !== undefined && existing?.platformMsgId === missingMsgId,
    });
    const render = (deliveryMode: RenderedLivingCard['mode']): RenderedLivingCard =>
      deps.renderer.renderCard(screen, deps.renderer.livingCapabilities(), existing, now,
        deliveryMode === 'REISSUE_WITH_CLEANUP' ? { forceAnchorDown: true } : undefined);
    let delivered;
    try {
      delivered = await deliver(deps, refreshed, mode, render(mode), existing);
    } catch (error) {
      if (mode !== 'EDIT' || !isStaleError(error) || error.code !== 'MESSAGE_NOT_FOUND') { throw error; }
      mode = 'REISSUE_WITH_CLEANUP';
      delivered = await deliver(deps, refreshed, mode, render(mode), existing);
    }
    const committed = await commit(deps, refreshed, delivered, existing, now);
    if (committed.outcome === 'CONFLICT') {
      await clearUncommittedCard(deps, delivered, request.signal);
    }
    return {
      outcome: committed.outcome === 'COMMITTED' ? 'REFRESHED' : 'FAILED',
      mode,
      stateVersion: committed.stateVersion,
      platformMsgId: committed.outcome === 'COMMITTED' ? delivered.platformMsgId : null,
      toast: STALE_ACTION_TOAST,
      softRefreshed: true,
    };
  } catch (error) {
    deps.onError?.(error);
    return {
      outcome: 'FAILED',
      mode,
      stateVersion: existing?.stateVersion ?? null,
      platformMsgId: existing?.platformMsgId ?? null,
      toast: STALE_ACTION_TOAST,
      softRefreshed: true,
    };
  }
}

/** Тонкая обёртка для DI в адаптеры платформ. */
export class LivingCardRunner {
  constructor(private readonly deps: LivingCardRunnerDeps) {}

  update(request: LivingCardUpdateRequest): Promise<LivingCardUpdateResult> {
    return runLivingCardUpdate(this.deps, request);
  }

  handleStaleAction(request: LivingCardUpdateRequest): Promise<LivingCardUpdateResult> {
    return resolveStaleActionGracefully(this.deps, request);
  }
}

// ---------------------------------------------------------------------------
// Коалесценция серии медиа (§2.8.1 п.3): окно тишины 800–1000 мс.
// ---------------------------------------------------------------------------

export interface MediaCoalescerTimers {
  readonly now: () => number;
  /** Планирует `run` через `delayMs`; возвращает функцию отмены. */
  readonly schedule: (delayMs: number, run: () => void) => () => void;
}

export const systemMediaCoalescerTimers: MediaCoalescerTimers = Object.freeze({
  now: () => Date.now(),
  schedule: (delayMs: number, run: () => void): (() => void) => {
    const handle = setTimeout(run, delayMs);
    handle.unref();
    return () => { clearTimeout(handle); };
  },
});

export interface MediaCoalescerOptions {
  /** Окно тишины; допустимо только 800–1000 мс. */
  readonly windowMs?: number | undefined;
  readonly timers?: MediaCoalescerTimers | undefined;
  readonly onFlush: (key: string, items: readonly string[]) => Promise<void>;
  readonly onError?: ((error: unknown) => void) | undefined;
}

interface MediaBucket {
  items: string[];
  cancel: () => void;
}

/**
 * Окно тишины на ключ `(connection_id, chat_address)`: каждое новое вложение
 * сдвигает срабатывание, поэтому серия фото обновляет пульт ОДИН раз.
 */
export class MediaCoalescer {
  private readonly windowMs: number;
  private readonly timers: MediaCoalescerTimers;
  private readonly buckets = new Map<string, MediaBucket>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly options: MediaCoalescerOptions) {
    const windowMs = options.windowMs ?? MEDIA_COALESCE_DEFAULT_MS;
    if (!Number.isSafeInteger(windowMs) || windowMs < MEDIA_COALESCE_MIN_MS || windowMs > MEDIA_COALESCE_MAX_MS) {
      throw new RangeError(
        `windowMs must be an integer in [${String(MEDIA_COALESCE_MIN_MS)}, ${String(MEDIA_COALESCE_MAX_MS)}]`,
      );
    }
    this.windowMs = windowMs;
    this.timers = options.timers ?? systemMediaCoalescerTimers;
  }

  get window(): number { return this.windowMs; }

  /** Добавляет вложение в серию и перезапускает окно тишины. */
  push(key: string, item: string): void {
    if (key.length < 1 || item.length < 1) { throw new RangeError('key and item must be non-empty'); }
    const existing = this.buckets.get(key);
    if (existing !== undefined) {
      existing.cancel();
      existing.items.push(item);
      existing.cancel = this.arm(key, existing);
      return;
    }
    const bucket: MediaBucket = { items: [item], cancel: () => undefined };
    this.buckets.set(key, bucket);
    bucket.cancel = this.arm(key, bucket);
  }

  /** Сколько вложений ещё ждут в окне (0 — окно уже сработало). */
  pending(key: string): number {
    return this.buckets.get(key)?.items.length ?? 0;
  }

  /** Принудительный сброс серии (например, при завершении обработки события). */
  async flush(key: string): Promise<readonly string[]> {
    const bucket = this.buckets.get(key);
    if (bucket === undefined) {
      await (this.inFlight.get(key) ?? Promise.resolve());
      return [];
    }
    bucket.cancel();
    this.buckets.delete(key);
    const items = [...bucket.items];
    await this.emit(key, items);
    return items;
  }

  /** Отменяет ожидающую серию без вызова `onFlush`. */
  cancel(key: string): void {
    const bucket = this.buckets.get(key);
    if (bucket === undefined) { return; }
    bucket.cancel();
    this.buckets.delete(key);
  }

  cancelAll(): void {
    for (const bucket of this.buckets.values()) { bucket.cancel(); }
    this.buckets.clear();
  }

  private arm(key: string, expected: MediaBucket): () => void {
    return this.timers.schedule(this.windowMs, () => {
      const bucket = this.buckets.get(key);
      if (bucket !== expected) { return; }
      this.buckets.delete(key);
      void this.emit(key, [...bucket.items]);
    });
  }

  private emit(key: string, items: readonly string[]): Promise<void> {
    const previous = this.inFlight.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await this.options.onFlush(key, items);
      } catch (error) {
        this.options.onError?.(error);
      }
    });
    this.inFlight.set(key, next);
    return next.finally(() => {
      if (this.inFlight.get(key) === next) { this.inFlight.delete(key); }
    });
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL-реализация шагов 1 и 3 (advisory lock + оптимистичная версия).
// ---------------------------------------------------------------------------

/** Advisory-блокировка карточки (seed `734316`, §5.2 п.4). */
export const LIVING_CARD_LOCK_SQL =
  'SELECT pg_advisory_xact_lock(foundation.p07_living_card_lock_key($1::uuid, $2::text)) AS locked';

export interface LivingCardStoreConfig {
  /** `true` — использовать `READ COMMITTED` явно (по умолчанию режим сервера). */
  readonly readCommitted?: boolean | undefined;
}

const SELECT_CARD_SQL = `SELECT platform_msg_id, state_version::text AS state_version, editable_until, screen_kind
  FROM foundation.channel_living_cards
  WHERE connection_id = $1::uuid AND chat_address = $2::text`;

async function withTransaction<T>(
  pool: Pick<Pool, 'connect'>,
  work: (client: PoolClient) => Promise<T>,
  config?: LivingCardStoreConfig,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(config?.readCommitted === true ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = true;
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release(discard);
  }
}

function rowOf(row: {
  platform_msg_id: string;
  state_version: string;
  editable_until: Date | null;
  screen_kind: string;
}): LivingCardRow {
  return {
    platformMsgId: row.platform_msg_id,
    stateVersion: Number.parseInt(row.state_version, 10),
    editableUntil: row.editable_until === null ? null : row.editable_until.toISOString(),
    screenKind: row.screen_kind,
  };
}

/**
 * Реализация `LivingCardStateStore` на пуле runtime. Каждый метод — собственная
 * короткая транзакция, поэтому внешний HTTP-вызов между ними никогда не
 * выполняется при удержанном соединении.
 */
export function createPgLivingCardStateStore(
  pool: Pick<Pool, 'connect'>,
  config?: LivingCardStoreConfig,
): LivingCardStateStore {
  return {
    async readCard(connectionId: string, chatAddress: string): Promise<LivingCardRow | null> {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{
          platform_msg_id: string;
          state_version: string;
          editable_until: Date | null;
          screen_kind: string;
        }>(SELECT_CARD_SQL, [connectionId, chatAddress]);
        const row = result.rows[0];
        return row === undefined ? null : rowOf(row);
      }, config);
    },

    async commitCard(input: LivingCardCommitInput): Promise<LivingCardCommitResult> {
      return withTransaction(pool, async (client) => {
        await client.query(LIVING_CARD_LOCK_SQL, [input.connectionId, input.chatAddress]);
        if (input.expectedStateVersion === null) {
          const inserted = await client.query<{ state_version: string }>(
            `INSERT INTO foundation.channel_living_cards
               (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind, state_version,
                editable_until, last_rendered_at)
             VALUES ($7::uuid, $1::uuid, $2::text, $3::uuid, $4::text, $5::text, 1, $6::timestamptz,
                     clock_timestamp())
             ON CONFLICT (connection_id, chat_address) DO NOTHING
             RETURNING state_version::text AS state_version`,
            [input.connectionId, input.chatAddress, input.endpointId, input.platformMsgId, input.screenKind,
              input.editableUntil, randomUUID()],
          );
          const row = inserted.rows[0];
          if (row !== undefined) {
            return { outcome: 'COMMITTED', stateVersion: Number.parseInt(row.state_version, 10) };
          }
          const current = await client.query<{ state_version: string }>(
            `SELECT state_version::text AS state_version FROM foundation.channel_living_cards
             WHERE connection_id = $1::uuid AND chat_address = $2::text`,
            [input.connectionId, input.chatAddress],
          );
          const existing = current.rows[0];
          return {
            outcome: 'CONFLICT',
            stateVersion: existing === undefined ? null : Number.parseInt(existing.state_version, 10),
          };
        }
        const updated = await client.query<{ state_version: string }>(
          `UPDATE foundation.channel_living_cards
              SET platform_msg_id = $3::text,
                  screen_kind = $4::text,
                  endpoint_id = COALESCE($5::uuid, endpoint_id),
                  state_version = state_version + 1,
                  editable_until = $6::timestamptz,
                  last_rendered_at = clock_timestamp()
            WHERE connection_id = $1::uuid AND chat_address = $2::text AND state_version = $7::bigint
            RETURNING state_version::text AS state_version`,
          [input.connectionId, input.chatAddress, input.platformMsgId, input.screenKind, input.endpointId,
            input.editableUntil, String(input.expectedStateVersion)],
        );
        const row = updated.rows[0];
        if (row !== undefined) {
          return { outcome: 'COMMITTED', stateVersion: Number.parseInt(row.state_version, 10) };
        }
        const current = await client.query<{ state_version: string }>(
          `SELECT state_version::text AS state_version FROM foundation.channel_living_cards
           WHERE connection_id = $1::uuid AND chat_address = $2::text`,
          [input.connectionId, input.chatAddress],
        );
        const existing = current.rows[0];
        return {
          outcome: 'CONFLICT',
          stateVersion: existing === undefined ? null : Number.parseInt(existing.state_version, 10),
        };
      }, config);
    },
  };
}

// ---------------------------------------------------------------------------
// Валидация раскладки пульта под лимиты платформы (§2.3, §2.8.2 п.3).
// ---------------------------------------------------------------------------

/** Нарушение лимита платформы: рендерер платформы обязан отказать до отправки. */
export type LivingCardLayoutViolation =
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_BUTTONS'
  | 'TOO_MANY_BUTTONS_PER_ROW'
  | 'CALLBACK_DATA_TOO_LONG'
  | 'SHEET_URL_HAS_QUERY'
  | 'SHEET_URL_FRAGMENT_TOO_LONG'
  | 'SHEET_URL_MISSING_FRAGMENT'
  | 'SHEET_URL_INVALID'
  | 'SHEET_URL_FRAGMENT_INVALID'
  | 'OPEN_LINK_INVALID'
  | 'TOO_MANY_ACCENT_BUTTONS'
  | 'DANGER_STYLE_NOT_ALLOWED';

/** Максимум фрагмента `#ui=<actionToken>&c=<connectionId>` (`D113`). */
export const SHEET_FRAGMENT_MAX_CHARS = 80;
const SHEET_FRAGMENT = /^#ui=[A-Za-z0-9_-]{16,64}&c=[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const FORBIDDEN_LINK_QUERY_KEYS = new Set(['requesthandle', 'requestid', 'initdata', 'claimsecret', 'actiontoken']);

function parseHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Проверка экрана против лимитов платформы. Возвращает список нарушений (пустой
 * — экран корректен); рендерер платформы вызывает её перед сборкой payload.
 *
 * Цветовая дисциплина `D111`: не более одной акцентной кнопки (`primary`/
 * `success`) и `danger` только на финальном подтверждении отмены.
 */
export function livingCardLayoutViolations(
  screen: LivingCardScreen,
  caps: LivingCardCapabilities,
  options?: { readonly allowDanger?: boolean | undefined },
): readonly LivingCardLayoutViolation[] {
  const violations: LivingCardLayoutViolation[] = [];
  if (caps.maxRows !== null && screen.buttons.length > caps.maxRows) { violations.push('TOO_MANY_ROWS'); }
  const flat = livingCardButtons(screen);
  if (caps.maxTotalButtons !== null && flat.length > caps.maxTotalButtons) {
    violations.push('TOO_MANY_BUTTONS');
  }
  for (const row of screen.buttons) {
    if (row.length > caps.maxButtonsPerRow) { violations.push('TOO_MANY_BUTTONS_PER_ROW'); }
  }
  let accents = 0;
  for (const button of flat) {
    if (button.kind === 'CALLBACK') {
      if (Buffer.byteLength(button.actionToken, 'utf8') > caps.maxCallbackDataBytes) {
        violations.push('CALLBACK_DATA_TOO_LONG');
      }
      if (button.style === 'primary' || button.style === 'success') { accents += 1; }
      if (button.style === 'danger' && options?.allowDanger !== true) {
        violations.push('DANGER_STYLE_NOT_ALLOWED');
      }
    }
    if (button.kind === 'MINI_APP_FILES') {
      const parsed = parseHttpsUrl(button.sheetUrl);
      if (parsed === null
        || (parsed.pathname !== '/tg/files' && parsed.pathname !== '/max/files' && parsed.pathname !== '/vk/files')) {
        violations.push('SHEET_URL_INVALID');
      }
      else {
        if (parsed.search.length > 0) { violations.push('SHEET_URL_HAS_QUERY'); }
        if (parsed.hash.length < 2) { violations.push('SHEET_URL_MISSING_FRAGMENT'); }
        else if (parsed.hash.length >= SHEET_FRAGMENT_MAX_CHARS) { violations.push('SHEET_URL_FRAGMENT_TOO_LONG'); }
        else if (!SHEET_FRAGMENT.test(parsed.hash)) { violations.push('SHEET_URL_FRAGMENT_INVALID'); }
      }
    }
    if (button.kind === 'OPEN_LINK') {
      const parsed = parseHttpsUrl(button.url);
      let hasForbiddenQuery = false;
      if (parsed !== null) {
        for (const key of parsed.searchParams.keys()) {
          if (FORBIDDEN_LINK_QUERY_KEYS.has(key.toLowerCase())) { hasForbiddenQuery = true; break; }
        }
      }
      if (parsed === null || hasForbiddenQuery
        || ((screen.kind === 'D105_NOTICE' || screen.kind === 'MAINTENANCE_STUB')
          && (parsed.pathname !== '/channels' || parsed.search !== '' || parsed.hash !== ''))) {
        violations.push('OPEN_LINK_INVALID');
      }
    }
  }
  if (accents > 1) { violations.push('TOO_MANY_ACCENT_BUTTONS'); }
  return violations;
}

// ---------------------------------------------------------------------------
// Opaque токены кнопок (`channel_ui_actions`, §5.2 п.4).
// ---------------------------------------------------------------------------

/**
 * Закрытый словарь `action_kind` токенов кнопок (§2.8.4, TG §4.2 п.1).
 * `OPEN_FILES_SHEET` — токен открытия шторки `apps/miniapp` (`D113`).
 */
export type ChannelUiActionKind =
  | 'NAV_MENU'
  | 'NAV_LIST'
  | 'OPEN_REQUEST'
  | 'SWITCH_TAB'
  | 'TOGGLE_E4'
  | 'DETACH_FILE_CONFIRM'
  | 'DETACH_FILE_EXEC'
  | 'A2_STEP'
  | 'A2_TOGGLE_OPTIONAL'
  | 'A2_SUBMIT'
  | 'REQ_CALLBACK'
  | 'INQUIRY_OPEN'
  | 'GROUP_ACTION'
  | 'MINIAPP_BOOTSTRAP'
  | 'OPEN_FILES_SHEET';

export const CHANNEL_UI_ACTION_KINDS: readonly ChannelUiActionKind[] = Object.freeze([
  'NAV_MENU', 'NAV_LIST', 'OPEN_REQUEST', 'SWITCH_TAB', 'TOGGLE_E4', 'DETACH_FILE_CONFIRM',
  'DETACH_FILE_EXEC', 'A2_STEP', 'A2_TOGGLE_OPTIONAL', 'A2_SUBMIT', 'REQ_CALLBACK', 'INQUIRY_OPEN',
  'GROUP_ACTION', 'MINIAPP_BOOTSTRAP', 'OPEN_FILES_SHEET',
]);

/** `callback_data` Telegram ≤ 64 байт: 24 случайных байта → 32 символа base64url. */
export const UI_ACTION_TOKEN_BYTES = 24;
/** `channel_ui_actions.token_check`: `^[A-Za-z0-9_-]{16,64}$`. */
export const UI_ACTION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/u;
/** TTL многоразового навигационного токена. */
export const UI_ACTION_DEFAULT_TTL_SECONDS = 86_400;
/** Короткий TTL навигационного токена шторки (`MINIAPP_BOOTSTRAP` / `OPEN_FILES_SHEET`, `singleUse: false`). */
export const UI_ACTION_SHORT_TTL_SECONDS = 900;

/** Разрешённый токен: `single_use` уже погашен атомарно, если он одноразовый. */
export interface ResolvedUiAction {
  readonly actionKind: ChannelUiActionKind;
  readonly targetRef: string;
}

export type UiActionResult =
  | { readonly outcome: 'RESOLVED'; readonly action: ResolvedUiAction }
  | { readonly outcome: 'STALE' };

export interface UiActionIssueInput {
  readonly connectionId: string;
  readonly subject: string;
  readonly actionKind: ChannelUiActionKind;
  readonly targetRef: string;
  /** `true` — одноразовый (`consume()`, подтверждения); `false` — многоразовый (`resolve()`, в т.ч. `OPEN_FILES_SHEET`). */
  readonly singleUse: boolean;
  readonly ttlSeconds?: number | undefined;
}

export type UiActionPeekResult =
  | { readonly outcome: 'RESOLVED'; readonly action: ResolvedUiAction; readonly singleUse: boolean }
  | { readonly outcome: 'STALE' };

export interface UiActionStore {
  issue(input: UiActionIssueInput): Promise<{ readonly token: string; readonly expiresAt: string }>;
  /** Одноразовый: атомарный `UPDATE ... consumed_at IS NULL RETURNING`. */
  consume(input: {
    readonly token: string;
    readonly connectionId: string;
    readonly subject: string;
    readonly client?: PoolClient | undefined;
  }): Promise<UiActionResult>;
  /** Многоразовый навигационный: чтение без погашения. */
  resolve(input: { readonly token: string; readonly connectionId: string; readonly subject: string }): Promise<UiActionResult>;
  /** Проверка действующего токена (одноразового или многоразового) без сжигания до завершения операции. */
  peek?(input: { readonly token: string; readonly connectionId: string; readonly subject: string }): Promise<UiActionPeekResult>;
}

/** Генерация opaque токена кнопки: base64url, 32 символа, ≤ 64 байт. */
export function mintUiActionToken(): string {
  return randomBytes(UI_ACTION_TOKEN_BYTES).toString('base64url');
}

function assertUiActionInput(input: UiActionIssueInput): void {
  if (input.subject.length < 1 || input.subject.length > 160 || /\s/u.test(input.subject)) {
    throw new TypeError('subject must be 1..160 non-space characters');
  }
  if (input.targetRef.length < 1 || input.targetRef.length > 160 || /\s/u.test(input.targetRef)) {
    throw new TypeError('targetRef must be 1..160 non-space characters');
  }
  if (!CHANNEL_UI_ACTION_KINDS.includes(input.actionKind)) {
    throw new TypeError('unknown action kind');
  }
  const ttl = input.ttlSeconds ?? UI_ACTION_DEFAULT_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 604_800) {
    throw new RangeError('ttlSeconds must be an integer in [60, 604800]');
  }
}

/**
 * PostgreSQL-реализация хранилища токенов кнопок. Токен всегда привязан к
 * `(connection_id, subject)`; чужой токен возвращает `STALE` без раскрытия
 * данных, а погашенный/истёкший одноразовый — тоже `STALE` (адаптер превращает
 * это в мягкое автообновление `D111`).
 */
export function createPgUiActionStore(pool: Pick<Pool, 'connect'>): UiActionStore {
  return {
    async issue(input): Promise<{ readonly token: string; readonly expiresAt: string }> {
      assertUiActionInput(input);
      const token = mintUiActionToken();
      if (!UI_ACTION_TOKEN_PATTERN.test(token)) { throw new TypeError('minted token violates format'); }
      const ttl = input.ttlSeconds ?? UI_ACTION_DEFAULT_TTL_SECONDS;
      const client = await pool.connect();
      try {
        const result = await client.query<{ expires_at: Date }>(
          `INSERT INTO foundation.channel_ui_actions
             (token, connection_id, subject, action_kind, target_ref, single_use, expires_at)
           VALUES ($1::varchar, $2::uuid, $3::varchar, $4::varchar, $5::varchar, $6::boolean,
                   clock_timestamp() + make_interval(secs => $7::double precision))
           RETURNING expires_at`,
          [token, input.connectionId, input.subject, input.actionKind, input.targetRef, input.singleUse, ttl],
        );
        const row = result.rows[0];
        if (row === undefined) { throw new Error('ui action token was not stored'); }
        return { token, expiresAt: row.expires_at.toISOString() };
      } finally {
        client.release();
      }
    },

    async consume(input): Promise<UiActionResult> {
      if (!UI_ACTION_TOKEN_PATTERN.test(input.token)) { return { outcome: 'STALE' }; }
      const ownClient = input.client === undefined;
      const client = input.client ?? await pool.connect();
      try {
        // Атомарная фиксация погашения: второй клик по той же кнопке видит NULL.
        const result = await client.query<{ action_kind: string; target_ref: string }>(
          `UPDATE foundation.channel_ui_actions
              SET consumed_at = clock_timestamp()
            WHERE token = $1::varchar AND connection_id = $2::uuid AND subject = $3::varchar
              AND single_use = true AND consumed_at IS NULL AND expires_at > clock_timestamp()
            RETURNING action_kind, target_ref`,
          [input.token, input.connectionId, input.subject],
        );
        return toResolved(result.rows[0]);
      } finally {
        if (ownClient) {
          client.release();
        }
      }
    },

    async resolve(input): Promise<UiActionResult> {
      if (!UI_ACTION_TOKEN_PATTERN.test(input.token)) { return { outcome: 'STALE' }; }
      const client = await pool.connect();
      try {
        const result = await client.query<{ action_kind: string; target_ref: string }>(
          `SELECT action_kind, target_ref FROM foundation.channel_ui_actions
            WHERE token = $1::varchar AND connection_id = $2::uuid AND subject = $3::varchar
              AND single_use = false AND consumed_at IS NULL AND expires_at > clock_timestamp()`,
          [input.token, input.connectionId, input.subject],
        );
        return toResolved(result.rows[0]);
      } finally {
        client.release();
      }
    },

    async peek(input): Promise<UiActionPeekResult> {
      if (!UI_ACTION_TOKEN_PATTERN.test(input.token)) { return { outcome: 'STALE' }; }
      const client = await pool.connect();
      try {
        const result = await client.query<{ action_kind: string; target_ref: string; single_use: boolean }>(
          `SELECT action_kind, target_ref, single_use FROM foundation.channel_ui_actions
            WHERE token = $1::varchar AND connection_id = $2::uuid AND subject = $3::varchar
              AND consumed_at IS NULL AND expires_at > clock_timestamp()`,
          [input.token, input.connectionId, input.subject],
        );
        const row = result.rows[0];
        const base = toResolved(row);
        if (base.outcome !== 'RESOLVED' || row === undefined) {
          return { outcome: 'STALE' };
        }
        return { outcome: 'RESOLVED', action: base.action, singleUse: row.single_use };
      } finally {
        client.release();
      }
    },
  };
}

function toResolved(row: { action_kind: string; target_ref: string } | undefined): UiActionResult {
  if (row === undefined) { return { outcome: 'STALE' }; }
  const kind = row.action_kind;
  if (!CHANNEL_UI_ACTION_KINDS.includes(kind as ChannelUiActionKind)) { return { outcome: 'STALE' }; }
  return { outcome: 'RESOLVED', action: { actionKind: kind as ChannelUiActionKind, targetRef: row.target_ref } };
}
