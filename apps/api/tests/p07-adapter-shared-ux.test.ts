/**
 * P07-ADAPTER-CORE · общий UX-стандарт ботов (docs/P07-ADAPTER-CONTRACT.md §2.8, §8.6).
 *
 * Проверяется поведение общих модулей, а не платформ:
 *   * `living-card-runner.ts` — `EDIT` на inline-кнопке vs `REISSUE_WITH_CLEANUP`
 *     при сообщении клиента, `REQUEST_CONTACT` в TG (`ReplyKeyboardMarkup` +
 *     `remove_keyboard: true`), `notify: false` в MAX, коалесценция медиа
 *     `800–1000 мс`, микро-тосты `≤ 400 мс` и мягкое автообновление на
 *     устаревшем токене/`409`/`412` (`D110`, `D111`);
 *   * `typography.ts` — `offset`/`length` `format_data` VK строго в UTF-16
 *     code units на суррогатных парах, `escapeMaxMarkdown`, блоки TG;
 *   * `intake-wizard.ts` — 3 карточки + Превью, живой поиск с 2–3 букв, маппинг
 *     DTO без `cityId`/`name`, окна `<= 8 ч` `.000Z`, «Другой бренд»;
 *   * `estimate-preview.ts` — самая дорогая поломка, fallback категории,
 *     нейтральная строка, плашки `⚡ ЭКСПРЕСС` / `🌆 ВЕЧЕР` / `🌙 НОЧЬ` и
 *     обязательный `disclaimer`.
 *
 * Всё детерминировано: время инъектируется, таймеры коалесцера — фейковые,
 * сети и БД нет.
 */
import { decodeP07ChannelContext, decodeP07ChannelForm } from '@fixlevelup/p03-contracts/p07';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CAPABILITIES,
  TELEGRAM_CAPABILITIES,
  VK_CAPABILITIES,
} from '../src/channels/shared/ports.js';
import type {
  ExistingLivingCardRef,
  LivingCardCapabilities,
  LivingCardRendererPort,
  LivingCardScreen,
} from '../src/channels/shared/ports.js';
import type {
  LivingCardCommitInput,
  LivingCardCommitResult,
  LivingCardRow,
  LivingCardStateStore,
  LivingCardTransportPort,
  LivingCardUpdateRequest,
} from '../src/channels/shared/living-card-runner.js';
import {
  LIVING_CARD_EDIT_WINDOW_MARGIN_SECONDS,
  LivingCardRunner,
  MEDIA_COALESCE_DEFAULT_MS,
  MICRO_TOAST_MAX_LATENCY_MS,
  MediaCoalescer,
  STALE_ACTION_TOAST,
  StaleLivingCardError as StaleError,
  CHANNEL_UI_ACTION_KINDS,
  UI_ACTION_DEFAULT_TTL_SECONDS,
  UI_ACTION_SHORT_TTL_SECONDS,
  editableUntilFor,
  livingCardButtons,
  livingCardLayoutViolations,
  mintUiActionToken,
  normalizeMicroToast,
  runLivingCardUpdate,
  screenHasRequestContact,
  selectLivingCardMode,
} from '../src/channels/shared/living-card-runner.js';
import {
  TypographyError,
  bold,
  code,
  escapeMaxMarkdown,
  italic,
  link,
  plain,
  renderMaxMarkdown,
  renderTgRichBlocks,
  renderVkFormattedText,
  userText,
} from '../src/channels/shared/typography.js';
import {
  INTAKE_STEP_CODES,
  IntakeWizardEngine,
  IntakeWizardError,
  OPTIONAL_DETAILS_LABEL,
  advanceIntakeWizard,
  buildVisitWindow,
  createIntakeBuilderDraftState,
  intakeStepRequiredQuestions,
  matchCatalogLiveSearch,
  photoCounterLabel,
  toChannelSubmission,
} from '../src/channels/shared/intake-wizard.js';
import type { IntakeBuilderDraftState } from '../src/channels/shared/intake-wizard.js';
import {
  DEFAULT_EXPRESS_THRESHOLD_MINUTES,
  ESTIMATE_NEUTRAL_TEXT,
  EstimatePreviewError,
  calculateIntakeEstimatePreview,
  formatRubMinor,
} from '../src/channels/shared/estimate-preview.js';
import type {
  EstimatePreviewInput,
  PriceRuleCompatibilityRecord,
  PriceRulePriorityRecord,
  PriceRuleRecord,
  PriceRuleScopeRecord,
  PricingPolicyRecord,
  PublicEstimateRecord,
} from '../src/channels/shared/estimate-preview.js';

const NOW = new Date('2026-12-05T09:00:00.000Z');
const CONNECTION_ID = '018f0000-0000-7000-8000-000000000001';
const CHAT_ADDRESS = '9000000001';
const CITY_ID = '018f0000-0000-7000-8000-0000000000c1';
const CATEGORY_ID = '018f0000-0000-7000-8000-0000000000c2';
const BRAND_ID = '018f0000-0000-7000-8000-0000000000b1';
const CONSENT = {
  documentVersionId: '018f0000-0000-7000-8000-0000000000d1',
  evidenceRef: '018f0000-0000-7000-8000-0000000000e1',
};
const FAULT_CHEAP = '018f0000-0000-7000-8000-0000000000f1';
const FAULT_EXPENSIVE = '018f0000-0000-7000-8000-0000000000f2';

const TG_CAPS: LivingCardCapabilities = TELEGRAM_CAPABILITIES;
const VK_CAPS: LivingCardCapabilities = VK_CAPABILITIES;
const MAX_CAPS: LivingCardCapabilities = MAX_CAPABILITIES;

function capsFor(provider: 'TG' | 'VK' | 'MAX'): LivingCardCapabilities {
  return provider === 'TG' ? TG_CAPS : provider === 'VK' ? VK_CAPS : MAX_CAPS;
}

function rendererFor(provider: 'TG' | 'VK' | 'MAX'): LivingCardRendererPort {
  const caps = capsFor(provider);
  return {
    livingCapabilities: () => caps,
    renderCard(screen, _capabilities, existingCard, now, options) {
      const mode = options?.forceAnchorDown === true ? 'REISSUE_WITH_CLEANUP'
        : existingCard === null ? 'SEND' : 'EDIT';
      return { mode, payload: { kind: screen.kind, version: screen.stateVersion, at: now.toISOString() } };
    },
  };
}

function menuScreen(): LivingCardScreen {
  return {
    kind: 'MAIN_MENU',
    title: [bold('FixLevelUp'), plain(' · ремонт техники')],
    summaryRows: [{ label: 'Статус', value: '🟢 Новый' }],
    sections: [],
    buttons: [[{ kind: 'CALLBACK', label: 'Мои заявки', actionToken: 'tok-0000000000001', style: 'secondary' }]],
    stateVersion: 4,
  };
}

function loadMenuScreen(): Promise<LivingCardScreen> {
  return Promise.resolve(menuScreen());
}

function contactScreen(): LivingCardScreen {
  return {
    ...menuScreen(),
    kind: 'NUMBER_PROMPT',
    buttons: [[{ kind: 'REQUEST_CONTACT', label: '📱 Подтвердить номер' }]],
    stateVersion: 5,
  };
}

interface TransportLog {
  sends: { readonly notify: boolean; readonly payload: unknown }[];
  edits: { readonly platformMsgId: string; readonly payload: unknown }[];
  clearedKeyboards: string[];
  removedReplyKeyboards: number;
  answers: { readonly text: string; readonly showAlert: boolean | undefined }[];
}

function recordingTransport(options?: {
  readonly failSend?: StaleError | undefined;
  readonly failEdit?: StaleError | undefined;
  readonly failEditTimes?: number | undefined;
  readonly platformMsgId?: string | undefined;
}): { readonly transport: LivingCardTransportPort; readonly log: TransportLog } {
  const log: TransportLog = {
    sends: [],
    edits: [],
    clearedKeyboards: [],
    removedReplyKeyboards: 0,
    answers: [],
  };
  let editFailuresLeft = options?.failEditTimes ?? (options?.failEdit === undefined ? 0 : Number.POSITIVE_INFINITY);
  const transport: LivingCardTransportPort = {
    send(input) {
      if (options?.failSend !== undefined) { return Promise.reject(options.failSend); }
      log.sends.push({ notify: input.notify, payload: input.payload });
      return Promise.resolve({ platformMsgId: options?.platformMsgId ?? 'msg-new-1' });
    },
    edit(input) {
      if (options?.failEdit !== undefined && editFailuresLeft > 0) {
        editFailuresLeft -= 1;
        return Promise.reject(options.failEdit);
      }
      log.edits.push({ platformMsgId: input.platformMsgId, payload: input.payload });
      return Promise.resolve();
    },
    clearInlineKeyboard(input) {
      log.clearedKeyboards.push(input.platformMsgId);
      return Promise.resolve();
    },
    removeReplyKeyboard() {
      log.removedReplyKeyboards += 1;
      return Promise.resolve();
    },
    answer(input) {
      log.answers.push({ text: input.text, showAlert: input.showAlert });
      return Promise.resolve();
    },
  };
  return { transport, log };
}

/** Хранилище с оптимистичной версией: ровно то, что делает SQL шага 3. */
function memoryStore(initial: LivingCardRow | null): {
  readonly store: LivingCardStateStore;
  readonly commits: LivingCardCommitInput[];
  row(): LivingCardRow | null;
} {
  let row = initial;
  const commits: LivingCardCommitInput[] = [];
  const store: LivingCardStateStore = {
    readCard(): Promise<LivingCardRow | null> { return Promise.resolve(row); },
    commitCard(input): Promise<LivingCardCommitResult> {
      commits.push(input);
      if (input.expectedStateVersion === null) {
        if (row !== null) { return Promise.resolve({ outcome: 'CONFLICT', stateVersion: row.stateVersion }); }
        row = {
          platformMsgId: input.platformMsgId,
          stateVersion: 1,
          editableUntil: input.editableUntil,
          screenKind: input.screenKind,
        };
        return Promise.resolve({ outcome: 'COMMITTED', stateVersion: 1 });
      }
      if (row === null || row.stateVersion !== input.expectedStateVersion) {
        return Promise.resolve({ outcome: 'CONFLICT', stateVersion: row?.stateVersion ?? null });
      }
      row = {
        platformMsgId: input.platformMsgId,
        stateVersion: row.stateVersion + 1,
        editableUntil: input.editableUntil,
        screenKind: input.screenKind,
      };
      return Promise.resolve({ outcome: 'COMMITTED', stateVersion: row.stateVersion });
    },
  };
  return { store, commits, row: () => row };
}

function request(overrides?: Partial<LivingCardUpdateRequest>): LivingCardUpdateRequest {
  return {
    provider: 'TG',
    connectionId: CONNECTION_ID,
    chatAddress: CHAT_ADDRESS,
    endpointId: null,
    trigger: 'CALLBACK',
    screen: menuScreen(),
    ...overrides,
  };
}

describe('P07-ADAPTER-CORE §8.6 · живой пульт: EDIT vs REISSUE_WITH_CLEANUP (D110)', () => {
  it('возвращает SEND при первичной отправке', async () => {
    const { transport } = recordingTransport();
    const result = await runLivingCardUpdate({
      store: memoryStore(null).store, renderer: rendererFor('TG'), transport, now: () => NOW,
      loadCurrentScreen: loadMenuScreen,
    }, request());
    expect(result).toMatchObject({ outcome: 'SENT', mode: 'SEND', stateVersion: 1 });
  });

  it('обновляет карточку на месте при клике inline-кнопки', async () => {
    const existing: LivingCardRow = {
      platformMsgId: 'msg-1',
      stateVersion: 4,
      editableUntil: '2026-12-06T08:50:00.000Z',
      screenKind: 'MAIN_MENU',
    };
    const { transport, log } = recordingTransport();
    const store = memoryStore(existing);
    const result = await runLivingCardUpdate(
      { store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
      request({ trigger: 'CALLBACK' }),
    );
    expect(result.mode).toBe('EDIT');
    expect(result.outcome).toBe('UPDATED');
    expect(result.stateVersion).toBe(5);
    expect(log.edits).toHaveLength(1);
    expect(log.edits[0]?.platformMsgId).toBe('msg-1');
    expect(log.sends).toHaveLength(0);
    expect(log.clearedKeyboards).toEqual([]);
  });

  it('передаёт в редактирование собственный дедлайн и сохраняет отмену вызывающего', async () => {
    const deadline = new AbortController();
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const { transport } = recordingTransport();
    const edit = vi.spyOn(transport, 'edit');
    try {
      await runLivingCardUpdate({
        store: memoryStore({
          platformMsgId: 'msg-1', stateVersion: 4, editableUntil: null, screenKind: 'MAIN_MENU',
        }).store,
        renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen,
      }, request({ signal: caller.signal }));
      const signal = edit.mock.calls[0]?.[0].signal;
      expect(timeout).toHaveBeenCalled();
      expect(signal?.aborted).toBe(false);
      caller.abort();
      expect(signal?.aborted).toBe(true);
    } finally { timeout.mockRestore(); }
  });

  it('перевыпускает пульт внизу при сообщении клиента (Anchor-Down Reissue)', async () => {
    const existing: LivingCardRow = {
      platformMsgId: 'msg-old',
      stateVersion: 4,
      editableUntil: '2026-12-06T08:50:00.000Z',
      screenKind: 'MAIN_MENU',
    };
    const { transport, log } = recordingTransport({ platformMsgId: 'msg-bottom' });
    const store = memoryStore(existing);
    const result = await runLivingCardUpdate(
      { store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
      request({ trigger: 'MESSAGE' }),
    );
    expect(result.mode).toBe('REISSUE_WITH_CLEANUP');
    expect(result.outcome).toBe('REISSUED');
    expect(log.clearedKeyboards).toEqual(['msg-old']);
    expect(log.sends).toHaveLength(1);
    expect(log.sends[0]?.notify).toBe(true);
    expect(result.platformMsgId).toBe('msg-bottom');
    expect(result.stateVersion).toBe(5);
  });

  it('выпускает новую карточку в MAX с notify: false', async () => {
    const existing: LivingCardRow = {
      platformMsgId: 'max-old',
      stateVersion: 2,
      editableUntil: null,
      screenKind: 'MAIN_MENU',
    };
    const { transport, log } = recordingTransport({ platformMsgId: 'max-new' });
    const store = memoryStore(existing);
    const result = await runLivingCardUpdate(
      { store: store.store, renderer: rendererFor('MAX'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
      request({ provider: 'MAX', trigger: 'MESSAGE' }),
    );
    expect(result.mode).toBe('REISSUE_WITH_CLEANUP');
    expect(log.sends[0]?.notify).toBe(false);
  });

  it('принудительно перевыпускает экран с REQUEST_CONTACT в TG и снимает reply-клавиатуру', async () => {
    const existing: LivingCardRow = {
      platformMsgId: 'tg-old',
      stateVersion: 5,
      editableUntil: null,
      screenKind: 'NUMBER_PROMPT',
    };
    const { transport, log } = recordingTransport({ platformMsgId: 'tg-contact' });
    const store = memoryStore(existing);
    const result = await runLivingCardUpdate(
      { store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
      request({ trigger: 'CONTACT', screen: contactScreen() }),
    );
    expect(screenHasRequestContact(contactScreen())).toBe(true);
    expect(result.mode).toBe('REISSUE_WITH_CLEANUP');
    expect(log.clearedKeyboards).toEqual(['tg-old']);
    expect(log.removedReplyKeyboards).toBe(1);
    expect(log.sends).toHaveLength(1);
  });

  it('выбирает REISSUE_WITH_CLEANUP при истечении 24ч окна VK и не трогает окно TG/MAX', () => {
    const existing: ExistingLivingCardRef = {
      platformMsgId: 'vk-1',
      stateVersion: 3,
      editableUntil: '2026-12-05T08:59:59.000Z',
    };
    expect(selectLivingCardMode({
      provider: 'VK', trigger: 'CALLBACK', screen: menuScreen(), existingCard: existing, now: NOW,
    })).toBe('REISSUE_WITH_CLEANUP');
    expect(selectLivingCardMode({
      provider: 'VK', trigger: 'CALLBACK', screen: menuScreen(),
      existingCard: { ...existing, editableUntil: '2026-12-05T09:00:01.000Z' }, now: NOW,
    })).toBe('EDIT');
    expect(selectLivingCardMode({
      provider: 'MAX', trigger: 'CALLBACK', screen: menuScreen(),
      existingCard: { platformMsgId: 'max-1', stateVersion: 1, editableUntil: null }, now: NOW,
    })).toBe('EDIT');
  });

  it('выставляет окно редактирования VK как now + 23ч50м и null для TG/MAX', () => {
    const until = editableUntilFor(VK_CAPS, NOW);
    const expected = new Date(NOW.getTime()
      + (86_400 - LIVING_CARD_EDIT_WINDOW_MARGIN_SECONDS) * 1000).toISOString();
    expect(until).toBe(expected);
    expect(editableUntilFor(TG_CAPS, NOW)).toBeNull();
    expect(editableUntilFor(MAX_CAPS, NOW)).toBeNull();
  });

  it('не продлевает окно VK при редактировании существующего сообщения', async () => {
    const { transport } = recordingTransport();
    const editableUntil = '2026-12-05T09:00:01.000Z';
    const store = memoryStore({ platformMsgId: 'vk-1', stateVersion: 4, editableUntil, screenKind: 'MAIN_MENU' });
    const result = await runLivingCardUpdate({
      store: store.store, renderer: rendererFor('VK'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen,
    }, request({ provider: 'VK' }));
    expect(result.mode).toBe('EDIT');
    expect(store.row()?.editableUntil).toBe(editableUntil);
  });

  it('восстанавливает удалённый пульт из актуального экрана', async () => {
    const { transport, log } = recordingTransport({ failEdit: new StaleError('MESSAGE_NOT_FOUND') });
    const store = memoryStore({ platformMsgId: 'deleted', stateVersion: 4, editableUntil: null, screenKind: 'MAIN_MENU' });
    const currentScreen: LivingCardScreen = { ...menuScreen(), kind: 'HELP', stateVersion: 5 };
    const result = await runLivingCardUpdate({
      store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW,
      loadCurrentScreen: () => Promise.resolve(currentScreen),
    }, request({ actionToken: 'tok-stale' }));
    expect(result).toMatchObject({ outcome: 'REFRESHED', mode: 'REISSUE_WITH_CLEANUP', platformMsgId: 'msg-new-1' });
    expect(log.sends[0]?.payload).toMatchObject({ kind: 'HELP', version: 5 });
    expect(store.row()?.screenKind).toBe('HELP');
  });

  it('показывает нейтральный тост «Экран обновлён» на устаревшем токене и перерисовывает экран', async () => {
    const existing: LivingCardRow = {
      platformMsgId: 'msg-stale',
      stateVersion: 7,
      editableUntil: null,
      screenKind: 'MAIN_MENU',
    };
    const { transport, log } = recordingTransport({ failEdit: new StaleError('TOKEN_STALE'), failEditTimes: 1 });
    const store = memoryStore(existing);
    const result = await runLivingCardUpdate(
      { store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
      request({ actionToken: 'tok-stale', toast: { text: 'Открываю…' } }),
    );
    expect(result.outcome).toBe('REFRESHED');
    expect(result.softRefreshed).toBe(true);
    expect(result.toast).toBe(STALE_ACTION_TOAST);
    expect(result.toast).toBe('Экран обновлён');
    // Ошибка 409/412 клиенту не показывается: только нейтральный тост.
    expect(log.answers.map((answer) => answer.text)).toEqual(['Открываю…', STALE_ACTION_TOAST]);
    expect(log.edits.length).toBeGreaterThanOrEqual(1);
  });

  it('не бросает при 412 и 404, а мягко обновляет актуальное состояние', async () => {
    for (const code of ['CONFLICT_409', 'CONFLICT_412', 'MESSAGE_NOT_FOUND'] as const) {
      const { transport } = recordingTransport({ failEdit: new StaleError(code), failEditTimes: 1 });
      const store = memoryStore({
        platformMsgId: 'msg-1', stateVersion: 1, editableUntil: null, screenKind: 'MAIN_MENU',
      });
      const result = await runLivingCardUpdate(
        { store: store.store, renderer: rendererFor('TG'), transport, now: () => NOW, loadCurrentScreen: loadMenuScreen },
        request({ actionToken: 'tok' }),
      );
      expect(result.softRefreshed).toBe(true);
      expect(result.toast).toBe(STALE_ACTION_TOAST);
    }
  });

  it('начинает отправку микро-тоста до чтения карточки с бюджетом 400 мс', async () => {
    expect(MICRO_TOAST_MAX_LATENCY_MS).toBe(400);
    const { transport, log } = recordingTransport();
    const { store } = memoryStore(null);
    const result = await runLivingCardUpdate({
      store: {
        ...store,
        readCard(connectionId, chatAddress) {
          expect(log.answers.map((answer) => answer.text)).toEqual(['Готово']);
          return store.readCard(connectionId, chatAddress);
        },
      },
      renderer: rendererFor('TG'),
      transport,
      now: () => NOW,
      loadCurrentScreen: loadMenuScreen,
    }, request({ actionToken: 'tok-toast', toast: { text: 'Готово' } }));
    expect(result.outcome).toBe('SENT');
  });

  it('отдаёт ровно один яркий акцент и плоский список кнопок экрана', () => {
    const screen = menuScreen();
    expect(livingCardButtons(screen)).toHaveLength(1);
    expect(screenHasRequestContact(screen)).toBe(false);
    const runner = new LivingCardRunner({
      store: memoryStore(null).store,
      renderer: rendererFor('TG'),
      transport: recordingTransport().transport,
      loadCurrentScreen: loadMenuScreen,
      now: () => NOW,
    });
    expect(runner).toBeInstanceOf(LivingCardRunner);
  });
});

describe('P07-ADAPTER-CORE §8.6 · коалесценция серии медиа 800–1000 мс (D110)', () => {
  function fakeTimers(): {
    readonly timers: { readonly now: () => number; readonly schedule: (delayMs: number, run: () => void) => () => void };
    advance(ms: number): void;
    readonly scheduled: number[];
  } {
    let clock = 0;
    const queue: { readonly at: number; readonly run: () => void; readonly id: number }[] = [];
    let nextId = 1;
    const scheduled: number[] = [];
    return {
      timers: {
        now: () => clock,
        schedule: (delayMs: number, run: () => void): (() => void) => {
          scheduled.push(delayMs);
          const id = nextId;
          nextId += 1;
          queue.push({ at: clock + delayMs, run, id });
          return () => {
            const index = queue.findIndex((entry) => entry.id === id);
            if (index >= 0) { queue.splice(index, 1); }
          };
        },
      },
      advance(ms: number): void {
        clock += ms;
        const due = queue.filter((entry) => entry.at <= clock).sort((left, right) => left.at - right.at);
        for (const entry of due) {
          const index = queue.indexOf(entry);
          if (index >= 0) { queue.splice(index, 1); }
          entry.run();
        }
      },
      scheduled,
    };
  }

  it('публикует окно 800–1000 мс и отклоняет значения вне диапазона', () => {
    expect(MEDIA_COALESCE_DEFAULT_MS).toBeGreaterThanOrEqual(800);
    expect(MEDIA_COALESCE_DEFAULT_MS).toBeLessThanOrEqual(1000);
    const fake = fakeTimers();
    expect(() => new MediaCoalescer({ windowMs: 799, timers: fake.timers, onFlush: () => Promise.resolve() }))
      .toThrow(RangeError);
    expect(() => new MediaCoalescer({ windowMs: 1001, timers: fake.timers, onFlush: () => Promise.resolve() }))
      .toThrow(RangeError);
    expect(new MediaCoalescer({ windowMs: 800, timers: fake.timers, onFlush: () => Promise.resolve() }).window).toBe(800);
    expect(new MediaCoalescer({ windowMs: 1000, timers: fake.timers, onFlush: () => Promise.resolve() }).window).toBe(1000);
  });

  it('обновляет пульт ОДИН раз под всей серией фото', async () => {
    const fake = fakeTimers();
    const flushes: { readonly key: string; readonly items: readonly string[] }[] = [];
    const coalescer = new MediaCoalescer({
      windowMs: 900,
      timers: fake.timers,
      onFlush: (key, items) => { flushes.push({ key, items }); return Promise.resolve(); },
    });
    const key = `${CONNECTION_ID}|${CHAT_ADDRESS}`;
    coalescer.push(key, 'photo-1');
    fake.advance(500);
    coalescer.push(key, 'photo-2');
    fake.advance(500);
    coalescer.push(key, 'photo-3');
    expect(coalescer.pending(key)).toBe(3);
    fake.advance(899);
    expect(flushes).toHaveLength(0);
    fake.advance(1);
    await Promise.resolve();
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.items).toEqual(['photo-1', 'photo-2', 'photo-3']);
    expect(coalescer.pending(key)).toBe(0);
  });

  it('коалесцирует серию по ключу (connection_id, chat_address) независимо', async () => {
    const fake = fakeTimers();
    const flushed: string[] = [];
    const coalescer = new MediaCoalescer({
      windowMs: 800,
      timers: fake.timers,
      onFlush: (key) => { flushed.push(key); return Promise.resolve(); },
    });
    coalescer.push('a|1', 'p1');
    coalescer.push('b|2', 'p2');
    fake.advance(800);
    await Promise.resolve();
    expect(flushed.sort()).toEqual(['a|1', 'b|2']);
  });

  it('подписывает счётчик серии как «📎 Фото: N»', () => {
    expect(photoCounterLabel(3)).toBe('📎 Фото: 3');
  });
});

describe('P07-ADAPTER-CORE §8.6 · типографика (D111)', () => {
  it('считает offset/length VK в UTF-16 code units на суррогатных парах', () => {
    // «🟢 » = 3 UTF-16 code units (2 + пробел), «⚡ » = 3, «🌙» = 2.
    const rendered = renderVkFormattedText([
      plain('🟢 '),
      bold('Статус'),
      plain(' ⚡ '),
      italic('срочно'),
      plain(' 🌙'),
    ]);
    expect(rendered.text).toBe('🟢 Статус ⚡ срочно 🌙');
    expect(rendered.formatData.version).toBe(1);
    const boldItem = rendered.formatData.items.find((item) => item.type === 'bold');
    const italicItem = rendered.formatData.items.find((item) => item.type === 'italic');
    // Смещение жирного — 3 code units (эмодзи 2 + пробел 1), а не 2 code points.
    expect(boldItem?.offset).toBe(3);
    expect(boldItem?.length).toBe('Статус'.length);
    expect(italicItem?.offset).toBe(3 + 'Статус'.length + ' ⚡ '.length);
    expect(italicItem?.offset).toBe(rendered.text.indexOf('срочно'));
    // Сумма длин всех сегментов равна длине текста в UTF-16.
    const sum = rendered.formatData.items.reduce((total, item) => total + item.length, 0);
    expect(sum).toBe('Статус'.length + 'срочно'.length);
  });

  it('кодирует ссылку VK как url-item и не вставляет сырых маркеров', () => {
    const rendered = renderVkFormattedText([link('Выбрать канал', 'https://fixlevelup.example/channels')]);
    expect(rendered.text).toBe('Выбрать канал');
    expect(rendered.formatData.items).toEqual([{
      type: 'url', offset: 0, length: 'Выбрать канал'.length, url: 'https://fixlevelup.example/channels',
    }]);
    expect(rendered.text).not.toContain('*');
    expect(rendered.text).not.toContain('[');
  });

  it('деградирует code VK без обратных кавычек и сохраняет сдвиг', () => {
    const rendered = renderVkFormattedText([code('ABC-123'), plain(' — код ошибки')]);
    expect(rendered.text).toBe('ABC-123 — код ошибки');
    expect(rendered.text).not.toContain('`');
    expect(rendered.formatData.items).toHaveLength(0);
  });

  it('экранирует спецсимволы Markdown MAX и не даёт инъекции ссылки', () => {
    expect(escapeMaxMarkdown('ул. Ленина, 1 [x](https://evil.example)'))
      .toBe('ул. Ленина, 1 \\[x\\]\\(https://evil.example\\)');
    expect(escapeMaxMarkdown('*bold* _italic_ `code` ~strike~ > quote \\'))
      .toBe('\\*bold\\* \\_italic\\_ \\`code\\` \\~strike\\~ \\> quote \\\\');
    // §2.3: сырые звёздочки в ДОВЕРЕННОЙ строке запрещены, поэтому `plain` их отвергает,
    // а неэкранированный пользовательский текст идёт через `userText` и экранируется.
    expect(() => plain('*сломался*')).toThrow(TypographyError);
    expect(() => plain('_курсив_')).toThrow(TypographyError);
    // Законные идентификаторы не считаются разметкой.
    expect(plain('snake_case_name').text).toBe('snake_case_name');
    const rendered = renderMaxMarkdown([bold('Поломка'), plain(': '), userText('*сломался*')]);
    expect(rendered).toBe('**Поломка**: \\*сломался\\*');
  });

  it('компилирует блоки TG и разбивает абзацы по переводу строки', () => {
    const blocks = renderTgRichBlocks([bold('Заявка'), plain(' № 42\n'), plain('Статус: 🟢')]);
    expect(blocks).toHaveLength(2);
    const first = blocks[0];
    expect(first?.type).toBe('paragraph');
    if (first?.type === 'paragraph') {
      expect(first.text).toBe('Заявка № 42');
      expect(first.entities).toEqual([{ type: 'bold', offset: 0, length: 'Заявка'.length }]);
    }
    expect(blocks[1]?.type).toBe('paragraph');
  });

  it('отказывает сырым маркерам и небезопасным ссылкам', () => {
    // Пиннится именно КОД отказа, а не только класс: `RAW_MARKDOWN` — часть
    // документированного контракта §2.3, и подмена кода на `MALFORMED`
    // сделала бы отказ неотличимым от структурной ошибки.
    const rawMarkdown = (text: string): void => {
      try {
        plain(text);
        throw new Error(`expected RAW_MARKDOWN for ${JSON.stringify(text)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(TypographyError);
        expect((error as TypographyError).code).toBe('RAW_MARKDOWN');
      }
    };
    for (const marker of ['**bold**', '__underline__', '`code`', '[t](https://e.example)',
      '*bold*', '_italic_']) {
      rawMarkdown(marker);
    }
    expect(() => link('x', 'javascript:alert(1)')).toThrow(TypographyError);
    expect(() => renderMaxMarkdown([link('x', 'https://ok.example')])).not.toThrow();
    expect(renderMaxMarkdown([link('wiki', 'https://example.test/a_(b)')]))
      .toBe('[wiki](https://example.test/a_%28b%29)');
    expect(() => renderMaxMarkdown([bold('x'.repeat(4096))])).toThrow(TypographyError);
  });
});

describe('P07-ADAPTER-CORE §8.6 · конструктор А2: 3 карточки + Превью (D114)', () => {
  function filledState(): IntakeBuilderDraftState {
    let state = createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: CHAT_ADDRESS });
    state = advanceIntakeWizard(state, { type: 'SELECT_CATEGORY', categoryId: CATEGORY_ID }).state;
    state = advanceIntakeWizard(state, { type: 'SELECT_BRAND', brandId: BRAND_ID }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    state = advanceIntakeWizard(state, { type: 'TOGGLE_FAULT', faultId: FAULT_EXPENSIVE }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ADDRESS', street: 'ул. Ленина', building: '1' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ASAP', asSoonAsPossible: true }).state;
    return state;
  }

  it('держит ровно 4 экрана и не более 2 обязательных вопросов на шаг ввода', () => {
    expect(INTAKE_STEP_CODES).toEqual([
      'CARD_1_APPLIANCE', 'CARD_2_FAULT', 'CARD_3_VISIT', 'CARD_4_PREVIEW',
    ]);
    for (const step of INTAKE_STEP_CODES) {
      expect(intakeStepRequiredQuestions(step).length).toBeLessThanOrEqual(2);
    }
    // Карточка 1 — категория + бренд, карточка 3 — адрес + время; карточка 2
    // задаёт один составной вопрос «что случилось» (симптомы ИЛИ описание).
    expect(intakeStepRequiredQuestions('CARD_1_APPLIANCE')).toEqual(['CATEGORY', 'BRAND']);
    expect(intakeStepRequiredQuestions('CARD_3_VISIT')).toEqual(['ADDRESS', 'VISIT_WINDOW']);
    expect(intakeStepRequiredQuestions('CARD_2_FAULT')).toEqual(['FAULT']);
    expect(intakeStepRequiredQuestions('CARD_4_PREVIEW')).toEqual([]);
    expect(OPTIONAL_DETAILS_LABEL).toBe('➕ Добавить детали (по желанию)');
  });

  it('проверяет обязательные ответы между последовательными действиями и сохраняет рост версии после сброса', () => {
    const engine = new IntakeWizardEngine(createIntakeBuilderDraftState({
      connectionId: CONNECTION_ID, subject: CHAT_ADDRESS,
    }));
    expect(engine.advance({ type: 'NEXT' })).toMatchObject({
      advanced: false, stepCode: 'CARD_1_APPLIANCE', missingRequired: ['CATEGORY', 'BRAND'],
    });
    engine.advance({ type: 'SELECT_CATEGORY', categoryId: CATEGORY_ID });
    engine.advance({ type: 'SELECT_BRAND', brandId: BRAND_ID });
    expect(engine.advance({ type: 'NEXT' }).stepCode).toBe('CARD_2_FAULT');
    const version = engine.current.stateVersion;
    engine.advance({ type: 'RESET' });
    expect(engine.current).toMatchObject({ stepCode: 'CARD_1_APPLIANCE', stateVersion: version + 1 });
    expect(engine.missingRequired()).toEqual(['CATEGORY', 'BRAND']);
  });

  it('проходит 3 карточки и доходит до Превью', () => {
    const state = filledState();
    const preview = advanceIntakeWizard(state, { type: 'NEXT' });
    expect(preview.advanced).toBe(true);
    expect(preview.stepCode).toBe('CARD_4_PREVIEW');
    // Правка любого шага в 1 касание.
    const back = advanceIntakeWizard(preview.state, { type: 'EDIT_STEP', stepCode: 'CARD_2_FAULT' });
    expect(back.stepCode).toBe('CARD_2_FAULT');
  });

  it('ищет бренды и симптомы с 2–3 введённых букв, приоритет — начало названия', () => {
    const brands = [
      { id: 'b1', name: 'Bosch' },
      { id: 'b2', name: 'Beko' },
      { id: 'b3', name: 'Samsung' },
      { id: 'b4', name: 'LG' },
    ];
    expect(matchCatalogLiveSearch(brands, 'B').live).toBe(false);
    expect(matchCatalogLiveSearch(brands, 'B').matches).toEqual([]);
    const two = matchCatalogLiveSearch(brands, 'bo');
    expect(two.live).toBe(true);
    expect(two.matches.map((entry) => entry.id)).toEqual(['b1']);
    const three = matchCatalogLiveSearch(brands, 'BOS');
    expect(three.matches[0]?.name).toBe('Bosch');
    const symptoms = [
      { id: 'f1', name: 'Не морозит', categoryId: CATEGORY_ID, synonyms: ['холодильник'] },
      { id: 'f2', name: 'Не сливает', categoryId: CATEGORY_ID },
      { id: 'f3', name: 'Не греет', categoryId: 'other-category' },
    ];
    expect(matchCatalogLiveSearch(symptoms, 'не', { categoryId: CATEGORY_ID }).matches).toHaveLength(2);
    expect(matchCatalogLiveSearch(symptoms, 'хол', { categoryId: CATEGORY_ID }).matches[0]?.id).toBe('f1');
    expect(matchCatalogLiveSearch(symptoms, 'н').live).toBe(false);
    expect(() => matchCatalogLiveSearch(symptoms, 'не', { minChars: 1 })).toThrow(RangeError);
    expect(() => matchCatalogLiveSearch(symptoms, 'не', { minChars: 4 })).toThrow(RangeError);
  });

  it('строит окна визита <= 8 ч в UTC ISO-8601 с .000Z', () => {
    const morning = buildVisitWindow({ now: NOW, timeZone: 'Europe/Moscow', day: 'TODAY', slot: 'MORNING' });
    expect(morning.from.endsWith('.000Z')).toBe(true);
    expect(morning.to.endsWith('.000Z')).toBe(true);
    const durationMs = Date.parse(morning.to) - Date.parse(morning.from);
    expect(durationMs).toBeGreaterThan(0);
    expect(durationMs).toBeLessThanOrEqual(8 * 60 * 60 * 1000);
    // Москва = UTC+3: 08:00 локально = 05:00Z.
    expect(morning.from).toBe('2026-12-05T05:00:00.000Z');
    const night = buildVisitWindow({ now: NOW, timeZone: 'Europe/Moscow', day: 'TOMORROW', slot: 'NIGHT' });
    expect(Date.parse(night.to) - Date.parse(night.from)).toBe(8 * 60 * 60 * 1000);
    expect(night.from).toBe('2026-12-06T19:00:00.000Z');
    const other = buildVisitWindow({
      now: NOW, timeZone: 'Europe/Moscow', day: 'OTHER', slot: 'DAY', otherDate: '2026-12-15',
    });
    expect(other.from).toBe('2026-12-15T09:00:00.000Z');
    expect(() => buildVisitWindow({ now: NOW, timeZone: 'Europe/Moscow', day: 'OTHER', slot: 'DAY' }))
      .toThrow(IntakeWizardError);
    expect(() => buildVisitWindow({
      now: NOW, timeZone: 'Europe/Moscow', day: 'OTHER', slot: 'DAY', otherDate: '2026-02-30',
    })).toThrow(IntakeWizardError);
  });

  it('отклоняет окно длиннее 8 ч и без .000Z', () => {
    let state = filledState();
    expect(() => advanceIntakeWizard(state, {
      type: 'SET_VISIT_WINDOW',
      window: { from: '2026-12-05T05:00:00Z', to: '2026-12-05T11:00:00Z' },
    })).toThrow(IntakeWizardError);
    expect(() => advanceIntakeWizard(state, {
      type: 'SET_VISIT_WINDOW',
      window: { from: '2026-12-05T05:00:00.000Z', to: '2026-12-05T14:00:00.000Z' },
    })).toThrow(IntakeWizardError);
    expect(() => advanceIntakeWizard(state, {
      type: 'SET_VISIT_WINDOW',
      window: { from: '2026-12-05T05:00:00.100Z', to: '2026-12-05T11:00:00.000Z' },
    })).toThrow(IntakeWizardError);
    state = advanceIntakeWizard(state, {
      type: 'SET_VISIT_WINDOW',
      window: { from: '2026-12-05T05:00:00.000Z', to: '2026-12-05T11:00:00.000Z' },
    }).state;
    expect(state.visit.windows).toHaveLength(1);
    expect(state.visit.windows[0]?.to.endsWith('.000Z')).toBe(true);
    expect(() => advanceIntakeWizard(state, {
      type: 'SET_VISIT_WINDOW',
      window: { from: '2026-12-05T10:00:00.000Z', to: '2026-12-05T12:00:00.000Z' },
    })).toThrow(IntakeWizardError);
  });

  it('маппит DTO без cityId/name: город из SINGLE_CITY, имя — в displayName', () => {
    let state = filledState();
    state = advanceIntakeWizard(state, { type: 'SET_DISPLAY_NAME', displayName: '  Анна  ' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ADDRESS_DETAILS', apartment: '12' }).state;
    const mapped = toChannelSubmission(state, {
      provider: 'TG',
      environment: 'SYNTHETIC',
      consent: CONSENT,
    });
    const formRecord = mapped.form as unknown as Record<string, unknown>;
    const addressRecord = mapped.form.address as unknown as Record<string, unknown>;
    expect(Object.hasOwn(formRecord, 'cityId')).toBe(false);
    expect(Object.hasOwn(formRecord, 'name')).toBe(false);
    expect(Object.hasOwn(addressRecord, 'cityId')).toBe(false);
    expect(Object.hasOwn(addressRecord, 'name')).toBe(false);
    expect(mapped.context.displayName).toBe('Анна');
    expect(mapped.context.connectionId).toBe(CONNECTION_ID);
    expect(mapped.context.subject).toBe(CHAT_ADDRESS);
    expect(mapped.form.address).toEqual({ street: 'ул. Ленина', building: '1', apartment: '12' });
    expect(mapped.form.appliance.categoryId).toBe(CATEGORY_ID);
    expect(mapped.form.appliance.brandId).toBe(BRAND_ID);
    expect(mapped.form.fault.faultIds).toEqual([FAULT_EXPENSIVE]);
    expect(mapped.form.noCall).toBe(false);
    expect(mapped.form.consent).toEqual(CONSENT);
    expect(decodeP07ChannelForm(mapped.form)).toEqual(mapped.form);
    expect(decodeP07ChannelContext(mapped.context)).toEqual(mapped.context);
  });

  it('отклоняет значение, которое не примет доменный декодер', () => {
    const state = filledState();
    expect(() => advanceIntakeWizard(state, { type: 'SET_DISPLAY_NAME', displayName: '🟢'.repeat(101) }))
      .toThrow(IntakeWizardError);
    expect(() => toChannelSubmission(state, {
      provider: 'TG', environment: 'SYNTHETIC',
      consent: { documentVersionId: CONSENT.documentVersionId, evidenceRef: CONSENT.documentVersionId },
    })).toThrow(IntakeWizardError);
  });

  it('опускает brandId при «Другой бренд» и пишет текст в modelText', () => {
    let state = createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: CHAT_ADDRESS });
    state = advanceIntakeWizard(state, { type: 'SELECT_CATEGORY', categoryId: CATEGORY_ID }).state;
    state = advanceIntakeWizard(state, { type: 'SELECT_OTHER_BRAND', brandText: 'Bork' }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_OTHER_DESCRIPTION', otherDescription: 'Шумит' }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ADDRESS', street: 'Тверская', building: '7' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ASAP', asSoonAsPossible: true }).state;
    const mapped = toChannelSubmission(state, {
      provider: 'MAX',
      environment: 'SYNTHETIC',
      consent: CONSENT,
    });
    expect(mapped.form.appliance.brandId).toBeUndefined();
    expect(mapped.form.appliance.modelText).toBe('Bork');
    expect(mapped.form.fault.otherDescription).toBe('Шумит');
    expect(mapped.form.preferredWindows).toBeUndefined();
  });

  it('отказывает отправке без обязательных ответов', () => {
    const empty = createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: CHAT_ADDRESS });
    expect(() => toChannelSubmission(empty, {
      provider: 'TG',
      environment: 'SYNTHETIC',
      consent: CONSENT,
    })).toThrow(IntakeWizardError);
  });
});

describe('P07-ADAPTER-CORE §8.6 · ориентир цены и плашки (D114)', () => {
  const policy: PricingPolicyRecord = {
    id: 'policy-1',
    cityId: CITY_ID,
    version: 3,
    validFrom: '2026-11-01T00:00:00.000Z',
    validUntil: null,
    expressThresholdMinutes: 120,
    roundingMode: 'HALF_UP',
  };

  function estimate(overrides: Partial<PublicEstimateRecord> & Pick<PublicEstimateRecord, 'seriesId' | 'minMinor' | 'maxMinor'>): PublicEstimateRecord {
    return {
      cityId: CITY_ID,
      categoryId: CATEGORY_ID,
      faultId: null,
      version: 1,
      publishedAt: '2026-11-01T00:00:00.000Z',
      validFrom: '2026-11-01T00:00:00.000Z',
      validUntil: null,
      currency: 'RUB',
      disclaimer: 'Ориентир не является публичной офертой.',
      ...overrides,
    };
  }

  function rule(overrides: Partial<PriceRuleRecord> & Pick<PriceRuleRecord, 'id' | 'ruleId' | 'kind'>): PriceRuleRecord {
    return {
      method: 'FIXED',
      currency: 'RUB',
      validFrom: '2026-11-01T00:00:00.000Z',
      validUntil: null,
      fixedMinor: 0,
      rateBps: null,
      minBase: null,
      maxBase: null,
      minDelta: null,
      maxDelta: null,
      startMinute: null,
      endMinute: null,
      wrapsMidnight: null,
      ...overrides,
    };
  }

  function baseInput(overrides?: Partial<EstimatePreviewInput>): EstimatePreviewInput {
    return {
      now: NOW,
      cityId: CITY_ID,
      cityTimeZone: 'Europe/Moscow',
      categoryId: CATEGORY_ID,
      faultIds: [],
      asSoonAsPossible: false,
      visitWindows: [],
      estimates: [],
      policy,
      rules: [],
      scopes: [],
      priorities: [],
      compatibilities: [],
      ...overrides,
    };
  }

  it('берёт самую дорогую вилку среди отмеченных поломок, а не сумму', () => {
    const result = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_CHEAP, FAULT_EXPENSIVE],
      estimates: [
        estimate({ seriesId: 's-cheap', faultId: FAULT_CHEAP, minMinor: 100_000, maxMinor: 150_000 }),
        estimate({ seriesId: 's-expensive', faultId: FAULT_EXPENSIVE, minMinor: 300_000, maxMinor: 450_000 }),
        estimate({ seriesId: 's-category', faultId: null, minMinor: 50_000, maxMinor: 60_000 }),
      ],
    }));
    expect(result.available).toBe(true);
    expect(result.baseFaultId).toBe(FAULT_EXPENSIVE);
    expect(result.minMinor).toBe(300_000);
    expect(result.maxMinor).toBe(450_000);
    expect(result.label).toContain('от 3 000 ₽ до 4 500 ₽');
    expect(result.disclaimer).toBe('Ориентир не является публичной офертой.');
  });

  it('падает на вилку категории при текстовом описании и при отсутствии своей вилки', () => {
    const categoryOnly = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_CHEAP],
      otherDescription: 'Странный шум',
      estimates: [
        estimate({ seriesId: 's-category', faultId: null, minMinor: 50_000, maxMinor: 60_000 }),
      ],
    }));
    expect(categoryOnly.baseFaultId).toBeNull();
    expect(categoryOnly.minMinor).toBe(50_000);
    expect(categoryOnly.maxMinor).toBe(60_000);
  });

  it('показывает нейтральную строку, если вилки в городе нет', () => {
    const result = calculateIntakeEstimatePreview(baseInput({ faultIds: [FAULT_CHEAP] }));
    expect(result.available).toBe(false);
    expect(result.minMinor).toBeNull();
    expect(result.label).toBe(ESTIMATE_NEUTRAL_TEXT);
    expect(result.label).toBe('Ориентир уточнит менеджер после проверки');
    expect(result.expressThresholdMinutes).toBe(DEFAULT_EXPRESS_THRESHOLD_MINUTES);
  });

  it('игнорирует архивные, неопубликованные и истёкшие записи', () => {
    const result = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [
        estimate({ seriesId: 's-future', faultId: FAULT_EXPENSIVE, minMinor: 900_000, maxMinor: 990_000, validFrom: '2027-01-01T00:00:00.000Z' }),
        estimate({ seriesId: 's-expired', faultId: FAULT_EXPENSIVE, minMinor: 800_000, maxMinor: 890_000, validUntil: '2026-12-01T00:00:00.000Z' }),
        estimate({ seriesId: 's-live', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 }),
      ],
    }));
    expect(result.minMinor).toBe(100_000);
    expect(result.maxMinor).toBe(200_000);
  });

  it('включает плашку ЭКСПРЕСС по «как можно скорее» и по порогу express_threshold_minutes', () => {
    const expressRule = rule({ id: 'rv-express', ruleId: 'r-express', kind: 'EXPRESS', fixedMinor: 50_000 });
    const asap = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      asSoonAsPossible: true,
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })],
      rules: [expressRule],
    }));
    expect(asap.badges).toEqual(['EXPRESS']);
    // Надбавка начислена на обе границы.
    expect(asap.minMinor).toBe(150_000);
    expect(asap.maxMinor).toBe(250_000);
    expect(asap.surcharge).toEqual({ minMinor: 50_000, maxMinor: 50_000 });

    // Слот в пределах порога 120 минут от now (09:00Z) → плашка есть.
    const nearWindow = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })],
      rules: [expressRule],
      visitWindows: [{ from: '2026-12-05T10:30:00.000Z', to: '2026-12-05T12:00:00.000Z' }],
    }));
    expect(nearWindow.badges).toEqual(['EXPRESS']);

    // Слот далеко за порогом → плашки нет.
    const farWindow = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })],
      rules: [expressRule],
      visitWindows: [{ from: '2026-12-05T14:00:00.000Z', to: '2026-12-05T15:00:00.000Z' }],
    }));
    expect(farWindow.badges).toEqual([]);
    expect(farWindow.minMinor).toBe(100_000);
  });

  it('включает ВЕЧЕР и НОЧЬ по пересечению окна с учётом wraps_midnight', () => {
    const evening = rule({
      id: 'rv-evening', ruleId: 'r-evening', kind: 'EVENING', fixedMinor: 30_000,
      startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
    });
    const night = rule({
      id: 'rv-night', ruleId: 'r-night', kind: 'NIGHT', method: 'RATE', rateBps: 1000,
      startMinute: 23 * 60, endMinute: 6 * 60, wrapsMidnight: true, minBase: 100_000, maxBase: 400_000,
    });
    const estimates = [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })];
    // 19:00–22:00 по Москве = 16:00–19:00Z.
    const eveningResult = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates, rules: [evening],
      visitWindows: [{ from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T19:00:00.000Z' }],
    }));
    expect(eveningResult.badges).toEqual(['EVENING']);
    expect(eveningResult.minMinor).toBe(130_000);
    expect(eveningResult.maxMinor).toBe(230_000);
    // Ночь: 23:30–02:00 локально (20:30–23:00Z) пересекает правило с wraps_midnight.
    const nightResult = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates, rules: [night],
      visitWindows: [{ from: '2026-12-05T20:30:00.000Z', to: '2026-12-05T23:00:00.000Z' }],
    }));
    expect(nightResult.badges).toEqual(['NIGHT']);
    // RATE 10% на границы 1000 ₽ и 2000 ₽.
    expect(nightResult.minMinor).toBe(110_000);
    expect(nightResult.maxMinor).toBe(220_000);
  });

  it('учитывает неполную минуту внутри тарифа и исключает минуты, пропущенные переводом часов', () => {
    const evening = rule({ id: 'rv-e', ruleId: 'r-e', kind: 'EVENING', fixedMinor: 5_000,
      startMinute: 18 * 60, endMinute: 19 * 60, wrapsMidnight: false });
    const estimates = [estimate({ seriesId: 's', minMinor: 10_000, maxMinor: 20_000,
      validFrom: '2026-01-01T00:00:00.000Z' })];
    const endsBefore = [{ from: '2026-12-05T14:59:30.000Z', to: '2026-12-05T15:00:00.000Z' }];
    const endsInside = [{ from: '2026-12-05T14:59:30.000Z', to: '2026-12-05T15:00:30.000Z' }];
    const pricing = { estimates, rules: [evening] };
    expect(calculateIntakeEstimatePreview(baseInput({ ...pricing, visitWindows: endsBefore })).badges).toEqual([]);
    expect(calculateIntakeEstimatePreview(baseInput({ ...pricing, visitWindows: endsInside })).badges).toEqual(['EVENING']);
    const skippedHour = rule({ id: 'rv-n', ruleId: 'r-n', kind: 'NIGHT', fixedMinor: 5_000,
      startMinute: 120, endMinute: 180, wrapsMidnight: false, validFrom: '2026-01-01T00:00:00.000Z' });
    const springForward = calculateIntakeEstimatePreview(baseInput({
      cityTimeZone: 'Europe/Berlin', now: new Date('2026-03-29T00:00:00.000Z'), estimates, rules: [skippedHour],
      visitWindows: [{ from: '2026-03-29T00:55:00.000Z', to: '2026-03-29T01:05:00.000Z' }],
    }));
    expect(springForward.badges).toEqual([]);
  });

  it('начисляет FIXED и RATE надбавки на обе границы с min_delta/max_delta', () => {
    const fixed = rule({
      id: 'rv-f', ruleId: 'r-f', kind: 'EVENING', fixedMinor: 10_000, maxDelta: 15_000,
      startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
    });
    const rate = rule({
      id: 'rv-r', ruleId: 'r-r', kind: 'NIGHT', method: 'RATE', rateBps: 500,
      startMinute: 23 * 60, endMinute: 6 * 60, wrapsMidnight: true,
    });
    const result = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })],
      rules: [fixed, rate],
      compatibilities: [{ leftRuleId: fixed.ruleId, rightRuleId: rate.ruleId }],
      visitWindows: [
        { from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' },
        { from: '2026-12-05T20:30:00.000Z', to: '2026-12-05T22:00:00.000Z' },
      ],
    }));
    expect(result.badges).toEqual(['EVENING', 'NIGHT']);
    // 10 000 FIXED + 5% (5 000 / 10 000) на границы.
    expect(result.surcharge.minMinor).toBe(15_000);
    expect(result.surcharge.maxMinor).toBe(20_000);
    expect(result.minMinor).toBe(115_000);
    expect(result.maxMinor).toBe(220_000);
    expect(result.appliedRuleIds).toEqual(['rv-f', 'rv-r']);
  });

  it('трактует minBase/maxBase как пороги применимости (0 при выходе за границы, без clamping)', () => {
    const rate = rule({
      id: 'rv-rate-bound', ruleId: 'r-rate-bound', kind: 'NIGHT', method: 'RATE', rateBps: 1000,
      minBase: 150_000, maxBase: 250_000, startMinute: 23 * 60, endMinute: 6 * 60, wrapsMidnight: true,
    });
    const fixed = rule({
      id: 'rv-fixed-bound', ruleId: 'r-fixed-bound', kind: 'EVENING', method: 'FIXED', fixedMinor: 30_000,
      minBase: 150_000, maxBase: 250_000, startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
    });
    // minMinor=100_000 (< minBase 150_000 -> 0), maxMinor=200_000 (в [150_000, 250_000] -> начисляется)
    const partial = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })],
      rules: [rate, fixed],
      compatibilities: [{ leftRuleId: rate.ruleId, rightRuleId: fixed.ruleId }],
      visitWindows: [
        { from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' },
        { from: '2026-12-05T20:30:00.000Z', to: '2026-12-05T22:00:00.000Z' },
      ],
    }));
    expect(partial.surcharge).toEqual({ minMinor: 0, maxMinor: 50_000 });
    expect(partial.minMinor).toBe(100_000);
    expect(partial.maxMinor).toBe(250_000);

    // maxMinor=300_000 (> maxBase 250_000 -> 0 для обеих границ)
    const aboveMax = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 300_000 })],
      rules: [rate, fixed],
      compatibilities: [{ leftRuleId: rate.ruleId, rightRuleId: fixed.ruleId }],
      visitWindows: [
        { from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' },
        { from: '2026-12-05T20:30:00.000Z', to: '2026-12-05T22:00:00.000Z' },
      ],
    }));
    expect(aboveMax.surcharge).toEqual({ minMinor: 0, maxMinor: 0 });

    // Не переворачивает вилку (minMinor <= maxMinor), когда maxBase отсекает надбавку на верхней границе:
    const splitMaxBase = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 120_000 })],
      rules: [rule({
        id: 'rv-split', ruleId: 'r-split', kind: 'EVENING', method: 'FIXED', fixedMinor: 50_000,
        maxBase: 110_000, startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
      })],
      visitWindows: [{ from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' }],
    }));
    expect(Number(splitMaxBase.minMinor)).toBeLessThanOrEqual(Number(splitMaxBase.maxMinor));

    // Покомпонентное округление по правилам (как в P04) и учёт DST fall-back для NIGHT:
    const dstNight = calculateIntakeEstimatePreview(baseInput({
      cityTimeZone: 'Europe/Berlin',
      now: new Date('2026-10-24T12:00:00.000Z'),
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({
        seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 101, maxMinor: 101,
        validFrom: '2026-01-01T00:00:00.000Z',
      })],
      policy: { ...policy, validFrom: '2026-01-01T00:00:00.000Z', roundingMode: 'HALF_UP' },
      rules: [
        rule({
          id: 'rv-n', ruleId: 'r-n', kind: 'NIGHT', method: 'RATE', rateBps: 5000,
          startMinute: 0, endMinute: 6 * 60, wrapsMidnight: false, validFrom: '2026-01-01T00:00:00.000Z',
        }),
        rule({
          id: 'rv-x', ruleId: 'r-x', kind: 'EXPRESS', method: 'RATE', rateBps: 5000,
          validFrom: '2026-01-01T00:00:00.000Z',
        }),
      ],
      compatibilities: [{ leftRuleId: 'r-n', rightRuleId: 'r-x' }],
      asSoonAsPossible: false,
      // 2026-10-25 00:30Z..01:15Z в Europe/Berlin — переход CEST->CET (02:30 -> 02:15 на тех же сутках).
      visitWindows: [{ from: '2026-10-25T00:30:00.000Z', to: '2026-10-25T01:15:00.000Z' }],
    }));
    expect(dstNight.badges).toContain('NIGHT');

    // Две независимые RATE 50% на базе 101 при HALF_UP дают 51 + 51 = 102 (итого 203), а не 101:
    const perRuleHalfUp = calculateIntakeEstimatePreview(baseInput({
      policy: { ...policy, roundingMode: 'HALF_UP' },
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 101, maxMinor: 101 })],
      rules: [
        rule({ id: 'rv-1', ruleId: 'r-1', kind: 'EXPRESS', method: 'RATE', rateBps: 5000 }),
        rule({
          id: 'rv-2', ruleId: 'r-2', kind: 'EVENING', method: 'RATE', rateBps: 5000,
          startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
        }),
      ],
      compatibilities: [{ leftRuleId: 'r-1', rightRuleId: 'r-2' }],
      asSoonAsPossible: true,
      visitWindows: [{ from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' }],
    }));
    expect(perRuleHalfUp.surcharge).toEqual({ minMinor: 102, maxMinor: 102 });
    expect(perRuleHalfUp.minMinor).toBe(203);

    expect(() => calculateIntakeEstimatePreview(baseInput({ cityTimeZone: 'Invalid/Zone' })))
      .toThrow(EstimatePreviewError);
  });

  it('уважает price_rule_scopes и приоритеты правил', () => {
    const otherCategory = '018f0000-0000-7000-8000-0000000000c9';
    const scoped: PriceRuleScopeRecord[] = [{ ruleVersionId: 'rv-evening', categoryId: otherCategory }];
    const estimates = [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })];
    const window = [{ from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' }];
    const excluded = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates, visitWindows: window, scopes: scoped,
      rules: [rule({
        id: 'rv-evening', ruleId: 'r-evening', kind: 'EVENING', fixedMinor: 30_000,
        startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
      })],
    }));
    expect(excluded.badges).toEqual([]);

    const priorities: PriceRulePriorityRecord[] = [
      { ruleId: 'r-evening-a', priority: 10 },
      { ruleId: 'r-evening-b', priority: 1 },
    ];
    const chosen = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates, visitWindows: window, priorities,
      rules: [
        rule({
          id: 'rv-a', ruleId: 'r-evening-a', kind: 'EVENING', fixedMinor: 1_000,
          startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
        }),
        rule({
          id: 'rv-b', ruleId: 'r-evening-b', kind: 'EVENING', fixedMinor: 9_000,
          startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
        }),
      ],
    }));
    expect(chosen.appliedRuleIds).toEqual(['rv-a']);
    expect(chosen.surcharge.minMinor).toBe(1_000);
  });

  it('не комбинирует несовместимые правила по матрице совместимости', () => {
    // Непустая матрица политики: пара `r-evening` / `r-night` в неё НЕ входит,
    // поэтому одновременно активные правила не суммируются — остаётся первое
    // по приоритету, а не «оба сразу».
    const compatibilities: PriceRuleCompatibilityRecord[] = [
      { leftRuleId: 'r-express', rightRuleId: 'r-evening' },
    ];
    const estimates = [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_000, maxMinor: 200_000 })];
    const result = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates, compatibilities,
      visitWindows: [
        { from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' },
        { from: '2026-12-05T20:30:00.000Z', to: '2026-12-05T22:00:00.000Z' },
      ],
      rules: [
        rule({
          id: 'rv-evening', ruleId: 'r-evening', kind: 'EVENING', fixedMinor: 10_000,
          startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
        }),
        rule({
          id: 'rv-night', ruleId: 'r-night', kind: 'NIGHT', fixedMinor: 20_000,
          startMinute: 23 * 60, endMinute: 6 * 60, wrapsMidnight: true,
        }),
      ],
    }));
    expect(result.badges).toEqual(['EVENING']);
    expect(result.appliedRuleIds).toEqual(['rv-evening']);
    const withoutPairs = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE], estimates,
      asSoonAsPossible: true,
      visitWindows: [{ from: '2026-12-05T16:00:00.000Z', to: '2026-12-05T17:00:00.000Z' }],
      rules: [
        rule({ id: 'rv-express', ruleId: 'r-express', kind: 'EXPRESS', fixedMinor: 20_000 }),
        rule({
          id: 'rv-evening', ruleId: 'r-evening', kind: 'EVENING', fixedMinor: 10_000,
          startMinute: 18 * 60, endMinute: 23 * 60, wrapsMidnight: false,
        }),
      ],
    }));
    expect(withoutPairs.badges).toEqual(['EVENING']);
  });

  it('округляет DOWN и HALF_UP по политике города', () => {
    const halfUp = calculateIntakeEstimatePreview(baseInput({
      policy: { ...policy, roundingMode: 'HALF_UP' },
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_001, maxMinor: 200_001 })],
      rules: [rule({ id: 'rv', ruleId: 'r', kind: 'EXPRESS', method: 'RATE', rateBps: 1 })],
      asSoonAsPossible: true,
    }));
    // 100 001 * 0.0001 = 10.0001 → HALF_UP → 10.
    expect(halfUp.surcharge.minMinor).toBe(10);
    expect(halfUp.minMinor).toBe(100_011);
    const wide = calculateIntakeEstimatePreview(baseInput({
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({
        seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: '9223372036854775806', maxMinor: '9223372036854775807',
      })],
      rules: [rule({ id: 'rv', ruleId: 'r', kind: 'EXPRESS', method: 'RATE', rateBps: 10_000 })],
      asSoonAsPossible: true,
    }));
    expect(wide.surcharge).toEqual({ minMinor: '9223372036854775806', maxMinor: '9223372036854775807' });
    expect(wide.minMinor).toBe('18446744073709551612');
    expect(wide.maxMinor).toBe('18446744073709551614');
    const down = calculateIntakeEstimatePreview(baseInput({
      policy: { ...policy, roundingMode: 'DOWN' },
      faultIds: [FAULT_EXPENSIVE],
      estimates: [estimate({ seriesId: 's', faultId: FAULT_EXPENSIVE, minMinor: 100_001, maxMinor: 200_001 })],
      rules: [rule({ id: 'rv', ruleId: 'r', kind: 'EXPRESS', method: 'RATE', rateBps: 1 })],
      asSoonAsPossible: true,
    }));
    expect(down.minMinor).toBe(100_011);
  });

  it('форматирует минорные единицы детерминированно', () => {
    expect(formatRubMinor(0)).toBe('0 ₽');
    expect(formatRubMinor(150_000)).toBe('1 500 ₽');
    expect(formatRubMinor(1_234_567)).toBe('12 345 ₽');
  });
});



describe('P07-ADAPTER-CORE §8.6 · лимиты раскладки, микро-тосты и токены кнопок', () => {
  it('валидирует раскладку под лимиты VK (6 рядов / 10 кнопок / 5 в ряду)', () => {
    const tooManyRows: LivingCardScreen = {
      ...menuScreen(),
      buttons: Array.from({ length: 7 }, (_unused, index) => ([
        { kind: 'CALLBACK' as const, label: `b${String(index)}`, actionToken: `tok-00000000000${String(index)}`, style: 'secondary' as const },
      ])),
    };
    expect(livingCardLayoutViolations(tooManyRows, VK_CAPS)).toContain('TOO_MANY_ROWS');
    const tooManyButtons: LivingCardScreen = {
      ...menuScreen(),
      buttons: [
        Array.from({ length: 5 }, (_unused, index) => ({
          kind: 'CALLBACK' as const, label: `a${String(index)}`, actionToken: `tok-a-00000000${String(index)}`, style: 'secondary' as const,
        })),
        Array.from({ length: 5 }, (_unused, index) => ({
          kind: 'CALLBACK' as const, label: `b${String(index)}`, actionToken: `tok-b-00000000${String(index)}`, style: 'secondary' as const,
        })),
        [{ kind: 'CALLBACK' as const, label: 'c', actionToken: 'tok-c-00000000001', style: 'secondary' as const }],
      ],
    };
    expect(livingCardLayoutViolations(tooManyButtons, VK_CAPS)).toContain('TOO_MANY_BUTTONS');
    expect(livingCardLayoutViolations(menuScreen(), VK_CAPS)).toEqual([]);
  });

  it('требует ровно один акцент и запрещает danger вне подтверждения', () => {
    const twoAccents: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[
        { kind: 'CALLBACK', label: 'a', actionToken: 'tok-a-00000000001', style: 'primary' },
        { kind: 'CALLBACK', label: 'b', actionToken: 'tok-b-00000000001', style: 'success' },
      ]],
    };
    expect(livingCardLayoutViolations(twoAccents, TG_CAPS)).toContain('TOO_MANY_ACCENT_BUTTONS');
    const danger: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[{ kind: 'CALLBACK', label: 'Отменить', actionToken: 'tok-d-00000000001', style: 'danger' }]],
    };
    expect(livingCardLayoutViolations(danger, TG_CAPS)).toContain('DANGER_STYLE_NOT_ALLOWED');
    expect(livingCardLayoutViolations(danger, TG_CAPS, { allowDanger: true })).toEqual([]);
  });

  it('проверяет callback_data 64 байта и фрагмент sheetUrl', () => {
    const longCallback: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[{ kind: 'CALLBACK', label: 'a', actionToken: 'x'.repeat(65), style: 'secondary' }]],
    };
    expect(livingCardLayoutViolations(longCallback, TG_CAPS)).toContain('CALLBACK_DATA_TOO_LONG');
    const querySheet: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[{
        kind: 'MINI_APP_FILES', label: 'Фото',
        sheetUrl: 'https://miniapp.example/tg/files?requestHandle=abc#ui=token&c=conn',
      }]],
    };
    expect(livingCardLayoutViolations(querySheet, TG_CAPS)).toContain('SHEET_URL_HAS_QUERY');
    const okSheet: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[{
        kind: 'MINI_APP_FILES', label: 'Фото',
        sheetUrl: `https://miniapp.example/tg/files#ui=${'A'.repeat(24)}&c=${CONNECTION_ID}`,
      }]],
    };
    expect(livingCardLayoutViolations(okSheet, TG_CAPS)).toEqual([]);
    const malformedSheet: LivingCardScreen = {
      ...menuScreen(),
      buttons: [[{ kind: 'MINI_APP_FILES', label: 'Фото', sheetUrl: 'https://miniapp.example/tg/files#other=value' }]],
    };
    expect(livingCardLayoutViolations(malformedSheet, TG_CAPS)).toEqual(['SHEET_URL_FRAGMENT_INVALID']);
    const notice: LivingCardScreen = {
      ...menuScreen(),
      kind: 'MAINTENANCE_STUB',
      buttons: [[{ kind: 'OPEN_LINK', label: 'Каналы', url: 'https://fixlevelup.example/channels' }]],
    };
    expect(livingCardLayoutViolations(notice, TG_CAPS)).toEqual([]);
    expect(livingCardLayoutViolations({
      ...notice, buttons: [[{ kind: 'OPEN_LINK', label: 'Каналы', url: 'https://fixlevelup.example/api/channels' }]],
    }, TG_CAPS)).toEqual(['OPEN_LINK_INVALID']);
    expect(livingCardLayoutViolations({
      ...menuScreen(),
      buttons: [[{ kind: 'OPEN_LINK', label: 'Сайт', url: 'https://fixlevelup.example/help?RequestHandle=abc' }]],
    }, TG_CAPS)).toEqual(['OPEN_LINK_INVALID']);
    let longBrandState = createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: CHAT_ADDRESS });
    longBrandState = advanceIntakeWizard(longBrandState, { type: 'SELECT_OTHER_BRAND', brandText: 'B'.repeat(150) }).state;
    expect(() => advanceIntakeWizard(longBrandState, { type: 'SET_MODEL_TEXT', modelText: 'M'.repeat(60) }))
      .toThrow(IntakeWizardError);
  });

  it('нормализует микро-тост до одной строки и 90 символов UTF-16', () => {
    expect(normalizeMicroToast('  Готово\n')).toBe('Готово');
    expect(normalizeMicroToast('a\r\nb')).toBe('a b');
    const long = normalizeMicroToast('я'.repeat(200));
    expect(long.length).toBeLessThanOrEqual(90);
    expect(long.endsWith('…')).toBe(true);
    // Суррогатная пара не разрывается усечением.
    const emoji = normalizeMicroToast('🟢'.repeat(60));
    expect(emoji.length).toBeLessThanOrEqual(90);
    expect(() => normalizeMicroToast('ok')).not.toThrow();
  });

  it('минтит opaque токен кнопки в формате channel_ui_actions (16..64 base64url)', () => {
    const token = mintUiActionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{16,64}$/u);
    expect(Buffer.byteLength(token, 'utf8')).toBeLessThanOrEqual(64);
    expect(new Set(Array.from({ length: 16 }, () => mintUiActionToken())).size).toBe(16);
    expect(CHANNEL_UI_ACTION_KINDS).toContain('OPEN_FILES_SHEET');
    expect(UI_ACTION_SHORT_TTL_SECONDS).toBeLessThan(UI_ACTION_DEFAULT_TTL_SECONDS);
  });
});
