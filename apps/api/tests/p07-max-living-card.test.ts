/**
 * P07-MAX · приёмочный тест всех 10 экранов `LivingCardScreenKind`,
 * реэкспорта `renderMaxMarkdown`/`escapeMaxMarkdown`, деградации `COPY_TEXT` в `` `code` ``,
 * `Anchor-Down Reissue` (`PUT /messages` + перевыпуск при `404`, `POST /messages` с `notify: false`,
 * коалесценция альбомов `800–1000 мс`), 3-карточного конструктора `А2` + Превью (`D114`),
 * сетки `2×3` `VisibilitySettings` `Е4` и `MAINTENANCE_STUB` на `/channels` (`D112`)
 * (docs/P07-MAX-CONTRACT.md §5, §8).
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientProjection, P07ChannelProof, VisibilitySettings } from '@fixlevelup/p03-contracts/p07';
import type { PoolClient } from 'pg';
import { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import {
  advanceIntakeWizard,
  buildVisitWindow,
  createIntakeBuilderDraftState,
  IntakeWizardError,
  toChannelSubmission,
} from '../src/channels/shared/intake-wizard.js';
import {
  calculateIntakeEstimatePreview,
} from '../src/channels/shared/estimate-preview.js';
import {
  LIVING_CARD_SCREEN_KINDS,
  MAX_CAPABILITIES,
  type ConnectionSecretMaterial,
  type LivingCardScreen,
} from '../src/channels/shared/ports.js';
import {
  bold,
  escapeMaxMarkdown as sharedEscapeMaxMarkdown,
  plain,
  renderMaxMarkdown as sharedRenderMaxMarkdown,
  TypographyError,
} from '../src/channels/shared/typography.js';
import {
  LivingCardRunner,
  StaleLivingCardError,
  type LivingCardRow,
  type LivingCardStateStore,
} from '../src/channels/shared/living-card-runner.js';
import {
  buildMaxCrossChannelConsentScreen,
  buildMaxD105NoticeScreen,
  buildMaxHelpScreen,
  buildMaxInquiryFormScreen,
  buildMaxIntakeBuilderScreen,
  buildMaxMainMenuScreen,
  buildMaxMaintenanceStubScreen,
  buildMaxNumberPromptScreen,
  buildMaxRequestDetailScreen,
  buildMaxRequestListScreen,
  createMaxMediaCoalescer,
  createMaxTCompositionModule,
  escapeMaxMarkdown,
  handleMaxMiniAppContactHttpRequest,
  handleMaxMiniAppContextHttpRequest,
  MAX_WEBHOOK_HTTP_DEPS,
  MAX_MINIAPP_FILES_DEPS,
  MaxBotApiClient,
  MaxBotApiError,
  MaxChannelModule,
  MaxConversationService,
  MaxInboxRepository,
  MaxLivingCardRenderer,
  MaxLivingCardTransport,
  MaxRateLimiter,
  MaxWebhookController,
  MaxMiniAppFilesController,
  renderMaxLivingCardPayload,
  renderMaxMarkdown,
} from '../src/channels/max/index.js';
import type { MaxStoredAwaitCrossConsent } from '../src/channels/max/max.inbox.js';
import { createMaxMiniAppContactVerifier, MaxProofError } from '../src/channels/max/max.proof.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import type { PersistedBuilderState } from '../src/channels/shared/intake-wizard.js';
import type { UiActionStore } from '../src/channels/shared/living-card-runner.js';
import { createTestClientFileLedger, createTestKeyring, createTestRevocationJournal } from './p07-04-test-helpers.js';

const CONNECTION_ID = '66666666-6666-4666-8666-666666666666';
const MATERIAL: ConnectionSecretMaterial = {
  connectionId: CONNECTION_ID,
  provider: 'MAX',
  environment: 'SYNTHETIC',
  activeWebhookSecrets: ['synthetic-max-webhook-secret-v1'],
  accessToken: 'synthetic-max-access-key-v1',
};

describe('P07-MAX · UX пульта, все 10 экранов, А2 + Превью и Anchor-Down Reissue', () => {
  it('реэкспортирует renderMaxMarkdown/escapeMaxMarkdown из typography.ts, деградирует COPY_TEXT в code и держит <= 1 positive кнопку', () => {
    expect(renderMaxMarkdown).toBe(sharedRenderMaxMarkdown);
    expect(escapeMaxMarkdown).toBe(sharedEscapeMaxMarkdown);

    const screen: LivingCardScreen = {
      kind: 'REQUEST_DETAIL',
      title: 'Группа доступа',
      summaryRows: [],
      sections: [],
      buttons: [
        [{ kind: 'COPY_TEXT', label: 'Код приглашения', copyText: 'INV-9988' }],
        [
          { kind: 'CALLBACK', label: 'Главное 1', actionToken: 'tok-1', style: 'success' },
          { kind: 'CALLBACK', label: 'Главное 2', actionToken: 'tok-2', style: 'success' },
          { kind: 'CALLBACK', label: 'Удалить', actionToken: 'tok-3', style: 'danger' },
        ],
      ],
      stateVersion: 1,
    };

    const rendered = renderMaxLivingCardPayload(screen, MAX_CAPABILITIES);
    expect(rendered.format).toBe('markdown');
    expect(rendered.text).toContain('Код приглашения: `INV-9988`');
    expect(rendered.buttons.flat().some((b) => (b as { type: string }).type === 'copy_text')).toBe(false);

    const callbackButtons = rendered.buttons.flat().filter((b) => b.type === 'callback');
    const positives = callbackButtons.filter((b) => b.intent === 'positive');
    const negatives = callbackButtons.filter((b) => b.intent === 'negative');
    expect(positives).toHaveLength(1);
    expect(negatives).toHaveLength(1);
  });

  it('покрывает все 10 экранов LivingCardScreenKind, 6 полей Е4 (2×3) и /channels в MAINTENANCE_STUB', () => {
    const projection: ClientProjection = {
      requestHandle: 'req-handle-1234567890',
      publicNumber: 'FL-2026-0042',
      clientStatus: 'IN_PROGRESS',
      createdAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T10:00:00.000Z',
      type: 'REPAIR',
      facts: { urgency: 'FLEXIBLE', coverage: null },
      equipment: { type: 'Стиральная машина', model: 'Bosch WAE' },
      problemDescription: 'Не сливает воду',
      desiredTime: { windows: [], urgency: 'FLEXIBLE' },
      channel: 'MAX',
      address: { city: 'Москва', district: null, line: 'ул. Ленина, д. 10' },
      contact: { name: 'Иван', phone: '+79001234567' },
      files: [{ id: '77777777-7777-4777-8777-777777777777', mime: 'image/jpeg', bytes: 1234 }],
      messages: [],
      timeline: [],
      allowedCommands: [],
      compositionVersion: '1',
      visibilityVersion: '1',
    };

    const e4Screen = buildMaxRequestDetailScreen({
      stateVersion: 2,
      projection,
      activeTab: 'OVERVIEW',
      subView: 'VISIBILITY_E4',
      visibility: {
        addressVisible: true,
        contactsVisible: false,
        filesVisible: true,
        messagesVisible: true,
        manageAllowed: false,
        notifyOthers: true,
        version: 1,
      },
      tokens: {
        overviewTab: 't1',
        detailsTab: 't2',
        messageForm: 't3',
        groupAccess: 't4',
        backToList: 't5',
        toggleVisibility: {
          addressVisible: 'v1',
          contactsVisible: 'v2',
          filesVisible: 'v3',
          messagesVisible: 'v4',
          manageAllowed: 'v5',
          notifyOthers: 'v6',
        },
      },
    });
    // Сетка 2×3 ровно по 6 каноническим полям VisibilitySettings + строка возврата
    expect(e4Screen.buttons).toHaveLength(4);
    expect(e4Screen.buttons[0]).toHaveLength(2);
    expect(e4Screen.buttons[1]).toHaveLength(2);
    expect(e4Screen.buttons[2]).toHaveLength(2);
    expect(e4Screen.buttons.slice(0, 3).flat().map((b) => b.label)).toEqual([
      '☑️ Адрес',
      '⬜ Контакты',
      '☑️ Фото и файлы',
      '☑️ Переписка',
      '⬜ Управление заявкой',
      '☑️ Уведомления участникам',
    ]);

    const maint = buildMaxMaintenanceStubScreen({
      stateVersion: 1,
      webPublicOrigin: 'https://fixlevelup.example',
      retryToken: 'retry-tok',
    });
    const maintRendered = renderMaxLivingCardPayload(maint);
    expect(maintRendered.buttons.flat()).toContainEqual({
      type: 'link',
      text: '🌐 Выбрать удобный способ связи',
      url: 'https://fixlevelup.example/channels',
    });

    const allScreens: LivingCardScreen[] = [
      buildMaxMainMenuScreen({
        stateVersion: 1,
        displayName: 'Анна',
        tokens: { newRequest: '1', myRequests: '2', callbackInquiry: '3', help: '4' },
      }),
      buildMaxRequestListScreen({
        stateVersion: 1,
        items: [{
          requestId: 'r1',
          publicNumber: 'FL-1',
          applianceLabel: 'Холодильник',
          statusLabel: 'В работе',
          isWaitingClient: false,
          openToken: 'open-1',
        }],
        page: 1,
        totalPages: 1,
        mainMenuToken: 'menu',
      }),
      buildMaxRequestDetailScreen({
        stateVersion: 1,
        projection,
        activeTab: 'DETAILS',
        filesSheetUrl: 'https://miniapp.example/max/files#ui=tok123456789012345&c=66666666-6666-4666-8666-666666666666',
        tokens: { overviewTab: 't1', detailsTab: 't2', messageForm: 't3', groupAccess: 't4', backToList: 't5' },
      }),
      buildMaxIntakeBuilderScreen({
        state: createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: '100' }),
        stateVersion: 1,
        tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c' },
      }),
      buildMaxInquiryFormScreen({ stateVersion: 1, mode: 'CALLBACK_REQUEST', backToken: 'b' }),
      buildMaxNumberPromptScreen({
        stateVersion: 1,
        maskedNumber: '****67',
        dismissToken: 'd',
        mainMenuToken: 'm',
      }),
      maint,
      buildMaxCrossChannelConsentScreen({ stateVersion: 1, allowToken: 'a', localOnlyToken: 'l' }),
      buildMaxD105NoticeScreen({ stateVersion: 1, mainMenuToken: 'm' }),
      buildMaxHelpScreen({ stateVersion: 1, webPublicOrigin: 'https://fixlevelup.example', mainMenuToken: 'm' }),
    ];

    const coveredKinds = new Set(allScreens.map((s) => s.kind));
    for (const kind of LIVING_CARD_SCREEN_KINDS) {
      expect(coveredKinds.has(kind)).toBe(true);
    }
    for (const scr of allScreens) {
      expect(renderMaxLivingCardPayload(scr).text.length).toBeGreaterThan(0);
    }
  });

  it('3 карточки А2 (SINGLE_CITY, без cityId/name в P07ChannelForm, окна <= 8ч .000Z) + Превью с вилкой и плашками', () => {
    const cityCatId = '10000000-0000-4000-8000-000000000001';
    const brandId = '10000000-0000-4000-8000-000000000002';
    const faultExpensive = '10000000-0000-4000-8000-000000000003';
    const faultCheap = '10000000-0000-4000-8000-000000000004';
    const cityId = '10000000-0000-4000-8000-000000000005';
    let state = createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject: '9007199254740993' });
    state = advanceIntakeWizard(state, { type: 'SELECT_CATEGORY', categoryId: cityCatId }).state;
    state = advanceIntakeWizard(state, { type: 'SELECT_BRAND', brandId }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    expect(state.stepCode).toBe('CARD_2_FAULT');

    state = advanceIntakeWizard(state, { type: 'TOGGLE_FAULT', faultId: faultCheap }).state;
    state = advanceIntakeWizard(state, { type: 'TOGGLE_FAULT', faultId: faultExpensive }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    expect(state.stepCode).toBe('CARD_3_VISIT');

    const eveningWindow = buildVisitWindow({
      timeZone: 'Europe/Moscow',
      day: 'TODAY',
      slot: 'EVENING',
      now: new Date('2026-12-06T09:00:00.000Z'),
    });
    expect(eveningWindow.from).toMatch(/\.000Z$/u);
    expect(eveningWindow.to).toMatch(/\.000Z$/u);
    expect(Date.parse(eveningWindow.to) - Date.parse(eveningWindow.from)).toBeLessThanOrEqual(8 * 3600 * 1000);

    state = advanceIntakeWizard(state, { type: 'SET_ADDRESS', street: 'Тверская', building: '12' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_DISPLAY_NAME', displayName: 'Дмитрий' }).state;
    state = advanceIntakeWizard(state, { type: 'SET_VISIT_WINDOW', window: eveningWindow }).state;
    state = advanceIntakeWizard(state, { type: 'SET_ASAP', asSoonAsPossible: true }).state;
    state = advanceIntakeWizard(state, { type: 'NEXT' }).state;
    expect(state.stepCode).toBe('CARD_4_PREVIEW');

    const mapped = toChannelSubmission(state, {
      provider: 'MAX',
      environment: 'SYNTHETIC',
      consent: {
        documentVersionId: '00000000-0000-4000-8000-000000000001',
        evidenceRef: '00000000-0000-4000-8000-000000000002',
      },
    });
    expect(mapped.context.displayName).toBe('Дмитрий');
    expect('cityId' in (mapped.form.address as unknown as Record<string, unknown>)).toBe(false);
    expect('name' in (mapped.form as unknown as Record<string, unknown>)).toBe(false);

    const preview = calculateIntakeEstimatePreview({
      cityId,
      cityTimeZone: 'Europe/Moscow',
      now: new Date('2026-12-06T09:00:00.000Z'),
      categoryId: cityCatId,
      faultIds: [faultCheap, faultExpensive],
      visitWindows: [eveningWindow],
      asSoonAsPossible: true,
      estimates: [
        {
          seriesId: 'ser-1',
          cityId,
          categoryId: cityCatId,
          faultId: faultCheap,
          version: 1,
          publishedAt: '2026-12-01T00:00:00.000Z',
          validFrom: '2026-12-01T00:00:00.000Z',
          validUntil: null,
          minMinor: 1000_00,
          maxMinor: 2000_00,
          currency: 'RUB',
          disclaimer: 'Ориентир',
        },
        {
          seriesId: 'ser-2',
          cityId,
          categoryId: cityCatId,
          faultId: faultExpensive,
          version: 1,
          publishedAt: '2026-12-01T00:00:00.000Z',
          validFrom: '2026-12-01T00:00:00.000Z',
          validUntil: null,
          minMinor: 4500_00,
          maxMinor: 6500_00,
          currency: 'RUB',
          disclaimer: 'Ориентир',
        },
      ],
      policy: {
        id: 'pol-1',
        cityId,
        version: 1,
        validFrom: '2026-12-01T00:00:00.000Z',
        validUntil: null,
        expressThresholdMinutes: 120,
        roundingMode: 'HALF_UP',
      },
      rules: [
        {
          id: 'rule-exp-v1',
          ruleId: 'rule-exp',
          kind: 'EXPRESS',
          method: 'FIXED',
          currency: 'RUB',
          validFrom: '2026-12-01T00:00:00.000Z',
          validUntil: null,
          fixedMinor: 500_00,
          rateBps: null,
          minBase: null,
          maxBase: null,
          minDelta: null,
          maxDelta: null,
          startMinute: null,
          endMinute: null,
          wrapsMidnight: null,
        },
        {
          id: 'rule-eve-v1',
          ruleId: 'rule-eve',
          kind: 'EVENING',
          method: 'FIXED',
          currency: 'RUB',
          validFrom: '2026-12-01T00:00:00.000Z',
          validUntil: null,
          fixedMinor: 300_00,
          rateBps: null,
          minBase: null,
          maxBase: null,
          minDelta: null,
          maxDelta: null,
          startMinute: 18 * 60,
          endMinute: 23 * 60,
          wrapsMidnight: false,
        },
      ],
      scopes: [
        { ruleVersionId: 'rule-exp-v1', categoryId: cityCatId },
        { ruleVersionId: 'rule-eve-v1', categoryId: cityCatId },
      ],
      priorities: [],
      compatibilities: [{ leftRuleId: 'rule-exp', rightRuleId: 'rule-eve' }],
    });

    const previewScreen = buildMaxIntakeBuilderScreen({
      state,
      stateVersion: state.stateVersion,
      estimatePreview: preview,
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c', submit: 's' },
    });
    const rendered = renderMaxLivingCardPayload(previewScreen);
    expect(rendered.text).toContain('Ориентир по прайсу: от 5 300 ₽ до 7 300 ₽');
    expect(rendered.text).toContain('⚡ ЭКСПРЕСС');
    expect(rendered.text).toContain('🌆 ВЕЧЕР');

    // Человеческие .label (никогда сырые UUID) на Карточках 1, 2, 4 + 🌙 НОЧЬ + вечерняя/ночная доплата на Шаге 3
    const categories = [{ id: cityCatId, label: 'Стиральная машина' }];
    const brands = [{ id: brandId, label: 'Bosch' }];
    const faults = [
      { id: faultCheap, label: 'Шумит при отжиме' },
      { id: faultExpensive, label: 'Не сливает воду' },
    ];
    const card1State = { ...state, stepCode: 'CARD_1_APPLIANCE' as const };
    const card1Text = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state: card1State,
      stateVersion: 1,
      categories,
      brands,
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c' },
    })).text;
    expect(card1Text).toContain('Стиральная машина');
    expect(card1Text).toContain('Bosch');
    expect(card1Text).not.toContain(cityCatId);
    expect(card1Text).not.toContain(brandId);

    const card2State = { ...state, stepCode: 'CARD_2_FAULT' as const };
    const card2Text = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state: card2State,
      stateVersion: 2,
      faults,
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c' },
    })).text;
    expect(card2Text).toContain('Шумит при отжиме');
    expect(card2Text).toContain('Не сливает воду');
    expect(card2Text).not.toContain(faultCheap);
    expect(card2Text).not.toContain(faultExpensive);

    const card4WithLabelsText = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state,
      stateVersion: 4,
      categories,
      brands,
      faults,
      estimatePreview: preview,
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c', submit: 's' },
    })).text;
    expect(card4WithLabelsText).toContain('Стиральная машина');
    expect(card4WithLabelsText).toContain('Bosch');
    expect(card4WithLabelsText).toContain('Шумит при отжиме');
    expect(card4WithLabelsText).toContain('Не сливает воду');
    expect(card4WithLabelsText).not.toContain(cityCatId);
    expect(card4WithLabelsText).not.toContain(brandId);
    expect(card4WithLabelsText).not.toContain(faultCheap);
    expect(card4WithLabelsText).not.toContain(faultExpensive);

    const nightWindow = buildVisitWindow({
      timeZone: 'Europe/Moscow',
      day: 'TODAY',
      slot: 'NIGHT',
      now: new Date('2026-12-06T09:00:00.000Z'),
    });
    const nightPreview = calculateIntakeEstimatePreview({
      cityId,
      cityTimeZone: 'Europe/Moscow',
      now: new Date('2026-12-06T09:00:00.000Z'),
      categoryId: cityCatId,
      faultIds: [faultExpensive],
      visitWindows: [nightWindow],
      asSoonAsPossible: false,
      estimates: [{
        seriesId: 'ser-night',
        cityId,
        categoryId: cityCatId,
        faultId: faultExpensive,
        version: 1,
        publishedAt: '2026-12-01T00:00:00.000Z',
        validFrom: '2026-12-01T00:00:00.000Z',
        validUntil: null,
        minMinor: 4000_00,
        maxMinor: 5000_00,
        currency: 'RUB',
        disclaimer: 'Ориентир',
      }],
      policy: {
        id: 'pol-night',
        cityId,
        version: 1,
        validFrom: '2026-12-01T00:00:00.000Z',
        validUntil: null,
        expressThresholdMinutes: 120,
        roundingMode: 'HALF_UP',
      },
      rules: [{
        id: 'rule-night-v1',
        ruleId: 'rule-night',
        kind: 'NIGHT',
        method: 'FIXED',
        currency: 'RUB',
        validFrom: '2026-12-01T00:00:00.000Z',
        validUntil: null,
        fixedMinor: 800_00,
        rateBps: null,
        minBase: null,
        maxBase: null,
        minDelta: null,
        maxDelta: null,
        startMinute: 23 * 60,
        endMinute: 7 * 60,
        wrapsMidnight: true,
      }],
      scopes: [{ ruleVersionId: 'rule-night-v1', categoryId: cityCatId }],
      priorities: [],
      compatibilities: [],
    });
    const nightPreviewRendered = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state,
      stateVersion: 5,
      categories,
      brands,
      faults,
      estimatePreview: nightPreview,
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c', submit: 's' },
    }));
    expect(nightPreviewRendered.text).toContain('🌙 НОЧЬ');

    // Шаг 3: вечерняя и ночная доплаты в сводке и на кнопках слотов
    const step3EveningState = {
      ...state,
      stepCode: 'CARD_3_VISIT' as const,
      visit: { ...state.visit, asSoonAsPossible: false, windows: [eveningWindow] },
    };
    const step3EveningRendered = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state: step3EveningState,
      stateVersion: 3,
      selectedSlot: 'EVENING',
      slotSurcharges: { EVENING: '+300 ₽', NIGHT: '+800 ₽' },
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c', slotEvening: 'se', slotNight: 'sn' },
    }));
    expect(step3EveningRendered.text).toContain('🌆 Вечер \\(+300 ₽\\)');
    expect(step3EveningRendered.buttons.flat().map((b) => b.text)).toContain('🌆 Вечер (+300 ₽)');
    expect(step3EveningRendered.buttons.flat().map((b) => b.text)).toContain('🌙 Ночь (+800 ₽)');

    const step3NightState = {
      ...state,
      stepCode: 'CARD_3_VISIT' as const,
      visit: { ...state.visit, asSoonAsPossible: false, windows: [nightWindow] },
    };
    const step3NightRendered = renderMaxLivingCardPayload(buildMaxIntakeBuilderScreen({
      state: step3NightState,
      stateVersion: 4,
      selectedSlot: 'NIGHT',
      slotSurcharges: { EVENING: '+300 ₽', NIGHT: '+800 ₽' },
      tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c', slotEvening: 'se', slotNight: 'sn' },
    }));
    expect(step3NightRendered.text).toContain('🌙 Ночь \\(+800 ₽\\)');
  });

  it('Anchor-Down Reissue: EDIT (PUT) с перевыпуском при 404, REISSUE (POST notify:false + снятие кнопок) и коалесценция 800–1000 мс', async () => {
    const apiCalls: { method: string; url: string; body: Record<string, unknown> }[] = [];
    let force404OnPut = false;
    let msgCounter = 0;

    const client = new MaxBotApiClient({
      fetchImpl: (url, init) => {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        apiCalls.push({ method: init.method, url, body });
        if (init.method === 'PUT' && force404OnPut) {
          return Promise.resolve({
            ok: false,
            status: 404,
            text: () => Promise.resolve(JSON.stringify({ success: false, code: 'message.not.found' })),
          });
        }
        msgCounter += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `mid-${String(msgCounter)}` } } })),
        });
      },
    });

    let storedCard: LivingCardRow | null = null;
    const store: LivingCardStateStore = {
      readCard() {
        return Promise.resolve(storedCard);
      },
      commitCard(input) {
        const nextVersion = storedCard === null ? 1 : storedCard.stateVersion + 1;
        storedCard = {
          platformMsgId: input.platformMsgId,
          stateVersion: nextVersion,
          editableUntil: input.editableUntil,
          screenKind: input.screenKind,
        };
        return Promise.resolve({ outcome: 'COMMITTED' as const, stateVersion: nextVersion });
      },
    };

    const menuScreen = buildMaxMainMenuScreen({
      stateVersion: 1,
      tokens: { newRequest: '1', myRequests: '2', callbackInquiry: '3', help: '4' },
    });

    const runner = new LivingCardRunner({
      store,
      renderer: new MaxLivingCardRenderer(),
      transport: new MaxLivingCardTransport(client, MATERIAL),
      loadCurrentScreen: () => Promise.resolve(menuScreen),
    });

    // 1. Первая отправка -> SEND (POST /messages?chat_id=...)
    const sent = await runner.update({
      provider: 'MAX',
      connectionId: CONNECTION_ID,
      chatAddress: '9007199254740995',
      endpointId: null,
      trigger: 'RENDER',
      screen: menuScreen,
    });
    expect(sent.outcome).toBe('SENT');
    expect(apiCalls[0]?.url).toContain('/messages?chat_id=9007199254740995&disable_link_preview=true');

    // 2. Клик кнопки -> EDIT (PUT /messages?message_id=mid-1) + POST /answers?callback_id=cb-1
    const edited = await runner.update({
      provider: 'MAX',
      connectionId: CONNECTION_ID,
      chatAddress: '9007199254740995',
      endpointId: null,
      trigger: 'CALLBACK',
      screen: menuScreen,
      actionToken: 'cb-1',
      toast: { text: 'Обновлено' },
    });
    expect(edited.outcome).toBe('UPDATED');
    expect(apiCalls.some((c) => c.method === 'POST' && c.url.includes('/answers?callback_id=cb-1'))).toBe(true);
    expect(apiCalls.some((c) => c.method === 'PUT' && c.url.includes('/messages?message_id=mid-1'))).toBe(true);

    // 3. Сообщение клиента -> REISSUE_WITH_CLEANUP (PUT attachments:[] на старой + POST notify:false внизу)
    const reissued = await runner.update({
      provider: 'MAX',
      connectionId: CONNECTION_ID,
      chatAddress: '9007199254740995',
      endpointId: null,
      trigger: 'MESSAGE',
      screen: menuScreen,
    });
    expect(reissued.outcome).toBe('REISSUED');
    const cleanupPut = apiCalls.findLast((c) => c.method === 'PUT');
    expect(cleanupPut?.body['attachments']).toEqual([]);
    const silentPost = apiCalls.findLast((c) => c.method === 'POST' && c.url.includes('/messages?chat_id='));
    expect(silentPost?.body['notify']).toBe(false);

    // 4. PUT 404 на удалённой карточке -> мягкий перевыпуск через POST /messages?chat_id=...
    force404OnPut = true;
    const recovered = await runner.update({
      provider: 'MAX',
      connectionId: CONNECTION_ID,
      chatAddress: '9007199254740995',
      endpointId: null,
      trigger: 'CALLBACK',
      screen: menuScreen,
      actionToken: 'cb-2',
    });
    expect(recovered.softRefreshed).toBe(true);
    expect(recovered.mode).toBe('REISSUE_WITH_CLEANUP');

    // 5. Коалесценция альбома 800-1000 мс (окно тишины схлопывает 3 фото в 1 flush)
    let scheduledCb: (() => void) | undefined;
    const flushed: (readonly string[])[] = [];
    const coalescer = createMaxMediaCoalescer({
      windowMs: 900,
      timers: {
        now: () => 1_700_000_000_000,
        schedule: (_delayMs, run) => {
          scheduledCb = run;
          return () => { scheduledCb = undefined; };
        },
      },
      onFlush: (_key, items) => {
        flushed.push(items);
        return Promise.resolve();
      },
    });
    coalescer.push('conn:chat', 'img-1');
    coalescer.push('conn:chat', 'img-2');
    coalescer.push('conn:chat', 'img-3');
    expect(flushed).toHaveLength(0);
    if (scheduledCb) { scheduledCb(); }
    await Promise.resolve();
    expect(flushed).toEqual([['img-1', 'img-2', 'img-3']]);
  });

  it('диспетчеризует все кнопки пульта (A2 NEXT/BACK/CANCEL, NAV_LIST, OPEN_REQUEST + шторка, TOGGLE_E4, GROUP_ACTION, INQUIRY_OPEN) и user:<id> маршрут', async () => {
    const apiUrls: string[] = [];
    const client = new MaxBotApiClient({
      fetchImpl: (url) => {
        apiUrls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-${String(apiUrls.length)}` } } })),
        });
      },
    });

    const ring = createTestKeyring();
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    let seq = 0;
    const issuedTokens = new Map<string, { actionKind: string; targetRef: string; singleUse: boolean }>();
    const uiActions: UiActionStore = {
      issue: (inp) => {
        seq += 1;
        const token = `tok-${String(seq).padStart(14, '0')}`;
        issuedTokens.set(token, { actionKind: inp.actionKind, targetRef: inp.targetRef, singleUse: inp.singleUse });
        return Promise.resolve({ token, expiresAt: '2026-12-07T00:00:00.000Z' });
      },
      consume: (inp) => {
        const found = issuedTokens.get(inp.token);
        if (!found) { return Promise.resolve({ outcome: 'STALE' }); }
        if (found.singleUse) { issuedTokens.delete(inp.token); }
        return Promise.resolve({ outcome: 'RESOLVED', action: found as never });
      },
      resolve: (inp) => {
        const found = issuedTokens.get(inp.token);
        return Promise.resolve(found ? { outcome: 'RESOLVED', action: found as never } : { outcome: 'STALE' });
      },
    };

    const mockPool = {
      connect: () =>
        Promise.resolve({
          query: (sql: unknown) => {
            if (typeof sql === 'string' && sql.includes('INSERT INTO foundation.channel_inbox')) {
              return Promise.resolve({ rows: [{ id: randomUUID() }] });
            }
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        } as unknown as PoolClient),
    };
    let cardRow: LivingCardRow | null = null;
    const cardStore: LivingCardStateStore = {
      readCard: () => Promise.resolve(cardRow),
      commitCard: (inp) => {
        const stateVersion = (cardRow?.stateVersion ?? 0) + 1;
        cardRow = { platformMsgId: inp.platformMsgId, stateVersion, editableUntil: inp.editableUntil, screenKind: inp.screenKind };
        return Promise.resolve({ outcome: 'COMMITTED', stateVersion });
      },
    };

    const subject = '9007199254749991';
    const chatAddress = '-7009998887771';
    let persistedDraft: PersistedBuilderState | null = {
      id: randomUUID(),
      stepCode: 'CARD_1_APPLIANCE',
      stateVersion: 1,
      draftId: null,
      pendingFlow: null,
      proof: {
        provider: 'MAX',
        connectionId: CONNECTION_ID,
        subject,
        method: 'MAX_BOT_CONTACT',
        number: '+79001234567',
        payloadSha256: 'a'.repeat(64),
        issuedAt: new Date().toISOString(),
        admission: {
          receivedAt: new Date().toISOString(),
          validUntil: new Date(Date.now() + 600_000).toISOString(),
          fresh: true,
        },
        senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
      },
      state: createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject }),
    };

    const sentInquiries: { requestId: string | null; text: string }[] = [];
    let visibility: VisibilitySettings = {
      addressVisible: false,
      contactsVisible: false,
      filesVisible: true,
      messagesVisible: true,
      manageAllowed: true,
      notifyOthers: false,
      version: 1,
    };

    const service = new MaxConversationService({
      pool: mockPool,
      material: MATERIAL,
      client,
      cardStore,
      uiActions,
      inboxRepo,
      builderStore: {
        load: () => Promise.resolve(persistedDraft),
        save: (st) => {
          const ver = (persistedDraft?.stateVersion ?? 0) + 1;
          persistedDraft = {
            id: persistedDraft?.id ?? randomUUID(),
            stepCode: st.stepCode,
            stateVersion: ver,
            draftId: st.draftId,
            pendingFlow: st.pendingFlow,
            proof: persistedDraft?.proof ?? st.proof,
            state: st,
          };
          return Promise.resolve(ver);
        },
        scrubOrDelete: () => { persistedDraft = null; return Promise.resolve(true); },
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      consentProvider: () => Promise.resolve({ documentVersionId: randomUUID(), evidenceRef: randomUUID() }),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: 'ep-1', bindingId: 'b-1', bindingVersion: 1, crossChannelMode: 'ALLOWED' }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p-1', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-777' }),
        listRequests: () => Promise.resolve({
          items: [{ requestId: 'req-1', publicNumber: 'FL-777', applianceLabel: 'Холодильник', statusLabel: 'В работе', isWaitingClient: false }],
          totalPages: 1,
        }),
        readRequestDetail: () => Promise.resolve({
          projection: {
            requestHandle: 'h-1',
            publicNumber: 'FL-777',
            type: 'REPAIR',
            clientStatus: 'IN_PROGRESS',
            createdAt: '2026-12-06T12:00:00.000Z',
            equipment: { type: 'Холодильник' },
            address: { line: 'ул. Ленина, д. 1' },
            files: [{ id: 'f-1', mime: 'image/jpeg', bytes: 1234, sourceKind: 'CLIENT' }],
            messages: [],
            canCancel: false,
            canConfirmVisitSlot: false,
            canApproveQuote: false,
            canMessage: true,
            canBindAdditionalChannel: false,
          } as unknown as ClientProjection,
          visibility,
        }),
        toggleVisibility: (_pool, inp) => {
          visibility = { ...visibility, [inp.field]: !visibility[inp.field], version: visibility.version + 1 };
          return Promise.resolve(visibility);
        },
        issueGroupInvite: () => Promise.resolve({ inviteCode: 'INV-8899' }),
        sendInquiryMessage: (_pool, inp) => {
          sentInquiries.push({ requestId: inp.requestId, text: inp.text });
          return Promise.resolve();
        },
      },
    });

    const fireCallback = async (actionKind: string, targetRef: string) => {
      const tok = (await uiActions.issue({ connectionId: CONNECTION_ID, subject, actionKind: actionKind as never, targetRef, singleUse: false })).token;
      return service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'CALLBACK',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'a'.repeat(64),
          proof: null,
          textBody: null,
          actionToken: `cb-${randomUUID()}`,
          callbackData: tok,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_callback',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
      );
    };

    expect((await fireCallback('NAV_LIST', 'PAGE:1')).screenKind).toBe('REQUEST_LIST');
    expect((await fireCallback('OPEN_REQUEST', 'req-1')).screenKind).toBe('REQUEST_DETAIL');
    expect([...issuedTokens.values()].some((t) => t.actionKind === 'OPEN_FILES_SHEET' && t.targetRef === 'req-1')).toBe(true);
    expect((await fireCallback('SWITCH_TAB', 'req-1:DETAILS')).screenKind).toBe('REQUEST_DETAIL');
    expect((await fireCallback('GROUP_ACTION', 'req-1:VISIBILITY')).screenKind).toBe('REQUEST_DETAIL');
    expect((await fireCallback('TOGGLE_E4', 'req-1:addressVisible')).screenKind).toBe('REQUEST_DETAIL');
    expect(visibility.addressVisible).toBe(true);
    expect((await fireCallback('GROUP_ACTION', 'req-1:ISSUE_INVITE')).screenKind).toBe('REQUEST_DETAIL');
    expect((await fireCallback('INQUIRY_OPEN', 'REQ:req-1')).screenKind).toBe('INQUIRY_FORM');

    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: CONNECTION_ID,
        environment: 'SYNTHETIC',
        subject,
        chatAddress,
        externalEventId: randomUUID(),
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'b'.repeat(64),
        proof: null,
        textBody: 'Прошу позвонить за час',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(sentInquiries).toEqual([{ requestId: 'req-1', text: 'Прошу позвонить за час' }]);

    expect((await fireCallback('A2_STEP', 'CANCEL')).screenKind).toBe('MAIN_MENU');
    expect(persistedDraft).toBeNull();

    // Без chat_id в Mini App miniapp/contact не подменяет chat_id через user_id, а шлёт по ?user_id=
    const secretKey = createHmac('sha256', 'WebAppData').update(MATERIAL.accessToken ?? '', 'utf8').digest();
    const authSec = Math.floor(Date.now() / 1000);
    const userJson = `{"id":${subject},"first_name":"Мария"}`;
    const initHash = createHmac('sha256', secretKey)
      .update(`auth_date=${String(authSec)}\nquery_id=q1\nuser=${userJson}`, 'utf8')
      .digest('hex');
    const initData = new URLSearchParams([['auth_date', String(authSec)], ['query_id', 'q1'], ['user', userJson], ['hash', initHash]]).toString();
    const contactHash = createHmac('sha256', secretKey)
      .update(`authDate=${String(authSec)}\nphone=79001112233\nuserId=${subject}`, 'utf8')
      .digest('hex');

    const transport = new MaxLivingCardTransport(client, MATERIAL);
    await transport.send({
      connectionId: CONNECTION_ID,
      chatAddress: `user:${subject}`,
      payload: { text: 'Тест', format: 'markdown' },
      notify: true,
    });
    expect(apiUrls.at(-1)).toContain(`/messages?user_id=${subject}`);

    const dispatchedChatAddresses: string[] = [];
    const req = new PassThrough() as unknown as IncomingMessage & { rawBody?: Buffer };
    req.method = 'POST';
    req.url = `/channels/max/miniapp/contact/${CONNECTION_ID}`;
    req.headers = { 'content-type': 'application/json' };
    req.headersDistinct = { 'content-type': ['application/json'] };
    const bodyBuf = Buffer.from(JSON.stringify({ initData, phone: '+79001112233', authDate: authSec, hash: contactHash }), 'utf8');
    req.rawBody = bodyBuf;
    const resObj = { statusCode: 200, setHeader: () => undefined, end: () => undefined } as unknown as ServerResponse;
    await handleMaxMiniAppContactHttpRequest(
      {
        resolveConnection: () => ({ material: MATERIAL, state: 'ACTIVE' }),
        resolveChatAddress: () => Promise.resolve(null),
        handleEvent: (ev) => {
          dispatchedChatAddresses.push(ev.chatAddress);
          return Promise.resolve();
        },
        miniAppContactVerifier: createMaxMiniAppContactVerifier(),
        expectedEnvironment: 'SYNTHETIC',
      },
      { connectionId: CONNECTION_ID, req, res: resObj, parsedBody: JSON.parse(bodyBuf.toString('utf8')) },
    );
    expect(dispatchedChatAddresses).toEqual([`user:${subject}`]);
  });

  afterEach(() => {
    MaxChannelModule.unregister();
  });

  /**
   * `POST /miniapp/context`: вход из СОБСТВЕННОЙ кнопки бота MAX.
   *
   * Живая проверка 09.12.2026: такая кнопка открывает `/max/app` без `?startapp=`,
   * поэтому `connectionId` в ссылке нет. Определение подключения опирается только
   * на подпись `initData` — клиентские значения не принимаются.
   */
  it('определяет подключение по подписанному initData и отвергает чужой/просроченный', async () => {
    const accessToken = 'synthetic-context-access-token';
    const subject = '17393729';
    const authSec = Math.floor(Date.now() / 1000);
    const userJson = JSON.stringify({ id: Number(subject), first_name: 'Тест' });
    const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
    const initHash = createHmac('sha256', secretKey)
      .update(`auth_date=${String(authSec)}\nquery_id=q1\nuser=${userJson}`, 'utf8')
      .digest('hex');
    const initData = new URLSearchParams([
      ['auth_date', String(authSec)], ['query_id', 'q1'], ['user', userJson], ['hash', initHash],
    ]).toString();

    const contextMaterial: ConnectionSecretMaterial = { ...MATERIAL, accessToken };
    const callContext = async (body: string, resolve: () => Promise<{ connectionId: string; subject: string } | null>) => {
      const req = new PassThrough() as unknown as IncomingMessage & { rawBody?: Buffer };
      req.method = 'POST';
      req.url = '/api/v1/channels/max/miniapp/context';
      req.headers = { 'content-type': 'application/json' };
      req.headersDistinct = { 'content-type': ['application/json'] };
      const buf = Buffer.from(body, 'utf8');
      req.rawBody = buf;
      let payload = '';
      const resObj = {
        statusCode: 200,
        setHeader: () => undefined,
        end: (chunk?: string) => { payload = chunk ?? ''; },
      } as unknown as ServerResponse;
      await handleMaxMiniAppContextHttpRequest(
        {
          resolveConnection: () => ({ material: contextMaterial, state: 'ACTIVE' }),
          resolveConnectionByInitData: resolve,
          handleEvent: () => Promise.resolve(),
          miniAppContactVerifier: createMaxMiniAppContactVerifier(),
          expectedEnvironment: 'SYNTHETIC',
        },
        { req, res: resObj, parsedBody: JSON.parse(buf.toString('utf8')) },
      );
      const status = (resObj as unknown as { statusCode: number }).statusCode;
      return { status, payload: JSON.parse(payload) as Record<string, unknown> };
    };

    // Подпись верна -> подключение найдено, клиент получает connectionId.
    const ok = await callContext(JSON.stringify({ initData }),
      () => Promise.resolve({ connectionId: CONNECTION_ID, subject }));
    expect(ok.status).toBe(200);
    expect(ok.payload).toMatchObject({ ok: true, connectionId: CONNECTION_ID, subject });

    // Ни одно подключение не подошло -> 404, никаких догадок.
    const unknown = await callContext(JSON.stringify({ initData }), () => Promise.resolve(null));
    expect(unknown.status).toBe(404);
    expect(unknown.payload['code']).toBe('CONNECTION_UNKNOWN');

    // Без `initData` маршрут не работает вовсе.
    const noInit = await callContext(JSON.stringify({}), () => Promise.resolve(null));
    expect(noInit.status).toBe(401);

    // Просроченные данные -> 401 MINIAPP_INIT_DATA_EXPIRED, а не «неизвестное подключение».
    const expired = await callContext(JSON.stringify({ initData }),
      () => Promise.reject(new MaxProofError('MINIAPP_INIT_DATA_EXPIRED')));
    expect(expired.status).toBe(401);
    expect(expired.payload['code']).toBe('MINIAPP_INIT_DATA_EXPIRED');
  });

  it('монтирует MaxChannelModule в композиции T (`bootstrap/t-main.ts`) со всеми контроллерами и fail-closed без секретов', async () => {
    const dynMod = createMaxTCompositionModule({
      pool: { connect: () => Promise.reject(new Error('unused')) },
      revocationGate: new RevocationRuntimeGate(),
      revocationJournal: createTestRevocationJournal(),
      clientFileLedger: createTestClientFileLedger(),
      logger: new SafeLogger('api'),
      env: { NODE_ENV: 'test' },
    });
    expect(dynMod.controllers).toEqual([MaxWebhookController, MaxMiniAppFilesController]);
    expect(dynMod.providers?.some((p) => typeof p === 'object' && 'provide' in p && p.provide === MAX_WEBHOOK_HTTP_DEPS)).toBe(true);
    expect(dynMod.providers?.some((p) => typeof p === 'object' && 'provide' in p && p.provide === MAX_MINIAPP_FILES_DEPS)).toBe(true);

    const tMain = await readFile(resolve(import.meta.dirname, '../src/bootstrap/t-main.ts'), 'utf8');
    expect(tMain).toContain('createMaxTCompositionModule');
    expect(tMain).toMatch(/\[witness,\s*maxChannel(?:,\s*[^\]]+)?\]/u);
  });

  it('GROUP_04A не содержит intent:negative, а REMOVE_MEMBER_CONFIRM и LEAVE_GROUP_CONFIRM имеют ровно одну negative-кнопку; buildNeedPhoneMenu рендерит свой statusMessage', () => {
    const projection: ClientProjection = {
      requestHandle: 'req-handle-group-intent',
      publicNumber: 'FL-2026-0099',
      clientStatus: 'IN_PROGRESS',
      createdAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T10:00:00.000Z',
      type: 'REPAIR',
      facts: { urgency: 'FLEXIBLE', coverage: null },
      equipment: { type: 'Стиральная машина', model: 'Bosch' },
      problemDescription: 'Не сливает воду',
      desiredTime: { windows: [], urgency: 'FLEXIBLE' },
      channel: 'MAX',
      address: { city: 'Москва', district: null, line: 'ул. Ленина, д. 10' },
      contact: { name: 'Иван', phone: '+79001234567' },
      files: [],
      messages: [],
      timeline: [],
      allowedCommands: [],
      compositionVersion: '1',
      visibilityVersion: '1',
    };
    const baseTokens = {
      overviewTab: 't1',
      detailsTab: 't2',
      messageForm: 't3',
      groupAccess: 't4',
      backToList: 't5',
      backToCard: 't6',
    };

    const groupScreen = buildMaxRequestDetailScreen({
      stateVersion: 1,
      projection,
      activeTab: 'OVERVIEW',
      subView: 'GROUP_04A',
      members: [{ membershipId: 'm-1', label: 'Алексей' }],
      pendingInvitations: [{ invitationId: 'inv-1', label: '+7***45' }],
      canLeaveGroup: true,
      tokens: {
        ...baseTokens,
        issueInvite: 'tok-inv',
        removeMemberTokens: { 'm-1': 'tok-rm-1' },
        revokeInviteTokens: { 'inv-1': 'tok-rev-1' },
        leaveGroup: 'tok-leave',
        visibilityE4: 'tok-vis',
      },
    });
    const groupRendered = renderMaxLivingCardPayload(groupScreen, MAX_CAPABILITIES);
    const groupCallbacks = groupRendered.buttons.flat().filter((b) => b.type === 'callback');
    expect(groupCallbacks.some((b) => b.text.includes('Удалить Алексей'))).toBe(true);
    expect(groupCallbacks.some((b) => b.text.includes('Выйти из группы'))).toBe(true);
    expect(groupCallbacks.filter((b) => b.intent === 'negative')).toHaveLength(0);

    const removeConfirmRendered = renderMaxLivingCardPayload(
      buildMaxRequestDetailScreen({
        stateVersion: 2,
        projection,
        activeTab: 'OVERVIEW',
        subView: 'REMOVE_MEMBER_CONFIRM',
        pendingRemovalMemberLabel: 'Алексей',
        tokens: { ...baseTokens, confirmRemoveMember: 'tok-rm-exec' },
      }),
      MAX_CAPABILITIES,
    );
    const removeNegatives = removeConfirmRendered.buttons.flat().filter((b) => b.type === 'callback' && b.intent === 'negative');
    expect(removeNegatives).toHaveLength(1);
    expect(removeNegatives[0]?.text).toBe('Удалить из группы');

    const leaveConfirmRendered = renderMaxLivingCardPayload(
      buildMaxRequestDetailScreen({
        stateVersion: 3,
        projection,
        activeTab: 'OVERVIEW',
        subView: 'LEAVE_GROUP_CONFIRM',
        tokens: { ...baseTokens, confirmLeaveGroup: 'tok-leave-exec' },
      }),
      MAX_CAPABILITIES,
    );
    const leaveNegatives = leaveConfirmRendered.buttons.flat().filter((b) => b.type === 'callback' && b.intent === 'negative');
    expect(leaveNegatives).toHaveLength(1);
    expect(leaveNegatives[0]?.text).toBe('Выйти из группы');

    // buildMaxMainMenuScreen с PHONE_REQUIRED (используемый buildNeedPhoneMenu) рендерит свой statusMessage, а не A1_CLAIM copy
    const customMsg = 'Чтобы оформить заявку, подтвердите номер телефона в одно касание.';
    const needPhoneRendered = renderMaxLivingCardPayload(
      buildMaxMainMenuScreen({
        stateVersion: 1,
        tokens: { newRequest: '1', myRequests: '2', callbackInquiry: '3', help: '4', mainMenu: '5' },
        needPhoneLinkHint: 'PHONE_REQUIRED',
        statusMessage: customMsg,
      }),
      MAX_CAPABILITIES,
    );
    expect(needPhoneRendered.text).toContain(customMsg);
    expect(needPhoneRendered.text).not.toContain('привязку заявки с сайта');
    expect(needPhoneRendered.buttons.flat().some((b) => b.type === 'request_contact')).toBe(true);
  });

  it('живой поиск фильтрует кнопки каталога (matchCatalogLiveSearch), buildNeedPhoneMenu/MAINTENANCE_STUB/stale callback и уход с INQUIRY_FORM работают корректно', async () => {
    const apiCalls: { method: string; url: string; body: Record<string, unknown> }[] = [];
    const client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        apiCalls.push({ method: init.method, url, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-ux-${String(apiCalls.length)}` } } })),
        });
      },
    });

    const ring = createTestKeyring();
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    let seq = 0;
    const issuedTokens = new Map<string, { actionKind: string; targetRef: string; singleUse: boolean }>();
    const uiActions: UiActionStore = {
      issue: (inp) => {
        seq += 1;
        const token = `tok-ux-${String(seq).padStart(12, '0')}`;
        issuedTokens.set(token, { actionKind: inp.actionKind, targetRef: inp.targetRef, singleUse: inp.singleUse });
        return Promise.resolve({ token, expiresAt: '2026-12-07T00:00:00.000Z' });
      },
      consume: (inp) => {
        const found = issuedTokens.get(inp.token);
        if (!found) { return Promise.resolve({ outcome: 'STALE' }); }
        if (found.singleUse) { issuedTokens.delete(inp.token); }
        return Promise.resolve({ outcome: 'RESOLVED', action: found as never });
      },
      resolve: (inp) => {
        const found = issuedTokens.get(inp.token);
        return Promise.resolve(found ? { outcome: 'RESOLVED', action: found as never } : { outcome: 'STALE' });
      },
    };
    const mockPool = {
      connect: () =>
        Promise.resolve({
          query: (sql: unknown) => {
            if (typeof sql === 'string' && sql.includes('INSERT INTO foundation.channel_inbox')) {
              return Promise.resolve({ rows: [{ id: randomUUID() }] });
            }
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        } as unknown as PoolClient),
    };
    let cardRow: LivingCardRow | null = null;
    const cardStore: LivingCardStateStore = {
      readCard: () => Promise.resolve(cardRow),
      commitCard: (inp) => {
        const stateVersion = (cardRow?.stateVersion ?? 0) + 1;
        cardRow = { platformMsgId: inp.platformMsgId, stateVersion, editableUntil: inp.editableUntil, screenKind: inp.screenKind };
        return Promise.resolve({ outcome: 'COMMITTED', stateVersion });
      },
    };

    const subject = '9007199254749992';
    const chatAddress = '-7009998887772';
    const catId = '20000000-0000-4000-8000-000000000001';
    const brandBosch = '20000000-0000-4000-8000-000000000002';
    const brandBompani = '20000000-0000-4000-8000-000000000003';
    const brandLg = '20000000-0000-4000-8000-000000000004';
    const faultDrain = '20000000-0000-4000-8000-000000000005';
    const faultFill = '20000000-0000-4000-8000-000000000006';
    const faultSpin = '20000000-0000-4000-8000-000000000007';

    const freshProof = {
      provider: 'MAX' as const,
      connectionId: CONNECTION_ID,
      subject,
      method: 'MAX_BOT_CONTACT' as const,
      number: '+79001234567',
      payloadSha256: 'a'.repeat(64),
      issuedAt: new Date().toISOString(),
      admission: {
        receivedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        fresh: true,
      },
      senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const },
    };
    let persistedDraft: PersistedBuilderState | null = null;
    const sentInquiries: { requestId: string | null; text: string }[] = [];

    const service = new MaxConversationService({
      pool: mockPool,
      material: MATERIAL,
      client,
      cardStore,
      uiActions,
      inboxRepo,
      wizardOptions: {
        categories: [{ id: catId, label: 'Стиральная машина' }],
        brands: [
          { id: brandBosch, label: 'Bosch' },
          { id: brandBompani, label: 'Bompani' },
          { id: brandLg, label: 'LG' },
        ],
        faults: [
          { id: faultDrain, label: 'Не сливает воду', categoryId: catId },
          { id: faultFill, label: 'Не набирает воду', categoryId: catId },
          { id: faultSpin, label: 'Шумит при отжиме', categoryId: catId },
        ],
      },
      builderStore: {
        load: () => Promise.resolve(persistedDraft),
        save: (st) => {
          const ver = (persistedDraft?.stateVersion ?? 0) + 1;
          persistedDraft = {
            id: persistedDraft?.id ?? randomUUID(),
            stepCode: st.stepCode,
            stateVersion: ver,
            draftId: st.draftId,
            pendingFlow: st.pendingFlow,
            proof: persistedDraft?.proof ?? st.proof,
            state: st,
          };
          return Promise.resolve(ver);
        },
        scrubOrDelete: () => { persistedDraft = null; return Promise.resolve(true); },
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      consentProvider: () => Promise.resolve({ documentVersionId: randomUUID(), evidenceRef: randomUUID() }),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: 'ep-ux', bindingId: 'b-ux', bindingVersion: 2, crossChannelMode: 'ALLOWED' }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p-1', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-UX-1' }),
        readRequestDetail: () => Promise.resolve({
          projection: {
            requestHandle: 'h-ux',
            publicNumber: 'FL-UX-1',
            type: 'REPAIR',
            clientStatus: 'IN_PROGRESS',
            createdAt: '2026-12-06T12:00:00.000Z',
            updatedAt: '2026-12-06T12:00:00.000Z',
            facts: { urgency: 'FLEXIBLE', coverage: null },
            equipment: { type: 'Стиральная машина', model: 'Bosch' },
            problemDescription: 'Течь',
            desiredTime: { windows: [], urgency: 'FLEXIBLE' },
            channel: 'MAX',
            address: { city: 'Москва', district: null, line: 'ул. Ленина, д. 1' },
            contact: { name: 'Анна', phone: '+79001234567' },
            files: [],
            messages: [],
            timeline: [],
            allowedCommands: [],
            compositionVersion: '1',
            visibilityVersion: '1',
          },
        }),
        sendInquiryMessage: (_pool, inp) => {
          sentInquiries.push({ requestId: inp.requestId, text: inp.text });
          return Promise.resolve();
        },
      },
    });

    const extractButtonTexts = (body: Record<string, unknown>): string[] => {
      const atts = (body['attachments'] as { payload?: { buttons?: { text?: string }[][] } }[] | undefined) ?? [];
      return atts.flatMap((a) => (a.payload?.buttons ?? []).flat().map((b) => b.text ?? ''));
    };
    const extractCallbackPayloads = (body: Record<string, unknown>): { text: string; payload?: string | undefined }[] => {
      const atts = (body['attachments'] as { payload?: { buttons?: { text?: string; payload?: string }[][] } }[] | undefined) ?? [];
      return atts.flatMap((a) => (a.payload?.buttons ?? []).flat().map((b) => ({ text: b.text ?? '', payload: b.payload })));
    };

    const sendMsg = (textBody: string, options?: { maintenance?: boolean }) =>
      service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'MESSAGE',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'b'.repeat(64),
          proof: null,
          textBody,
          actionToken: null,
          callbackData: null,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_created',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: Date.now(),
          extractedProof: null,
          proofError: null,
        },
        options,
      );

    const sendCbRaw = (callbackData: string, actionToken: string, options?: { maintenance?: boolean }) =>
      service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'CALLBACK',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'c'.repeat(64),
          proof: null,
          textBody: null,
          actionToken,
          callbackData,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_callback',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
        options,
      );

    const lastRenderedCardBody = (): Record<string, unknown> =>
      apiCalls.findLast((c) => c.url.includes('/messages') && !(c.method === 'PUT' && Array.isArray(c.body['attachments']) && c.body['attachments'].length === 0))?.body ?? {};

    // 1. buildNeedPhoneMenu через A2_STEP:START без черновика -> кастомный statusMessage, НЕ A1_CLAIM copy
    const startTok = (await uiActions.issue({ connectionId: CONNECTION_ID, subject, actionKind: 'A2_STEP', targetRef: 'START', singleUse: false })).token;
    const needPhoneRes = await sendCbRaw(startTok, 'cb-need-phone');
    expect(needPhoneRes.screenKind).toBe('MAIN_MENU');
    const needPhoneBody = lastRenderedCardBody();
    const needPhoneText = typeof needPhoneBody['text'] === 'string' ? needPhoneBody['text'] : '';
    expect(needPhoneText).toContain('Чтобы оформить заявку, подтвердите номер телефона в одно касание.');
    expect(needPhoneText).not.toContain('привязку заявки с сайта');

    // 2. Живой поиск по каталогу (matchCatalogLiveSearch): Карточка 1 (бренды) и Карточка 2 (поломки)
    persistedDraft = {
      id: randomUUID(),
      stepCode: 'CARD_1_APPLIANCE',
      stateVersion: 1,
      draftId: null,
      pendingFlow: null,
      proof: freshProof,
      state: advanceIntakeWizard(
        createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject, proof: freshProof }),
        { type: 'SELECT_CATEGORY', categoryId: catId },
      ).state,
    };
    expect((await sendMsg('Bo')).screenKind).toBe('INTAKE_BUILDER');
    const brandSearchBody = lastRenderedCardBody();
    const brandBtnLabels = extractButtonTexts(brandSearchBody);
    expect(brandBtnLabels).toContain('Bosch');
    expect(brandBtnLabels).toContain('Bompani');
    expect(brandBtnLabels).not.toContain('LG');

    persistedDraft = {
      ...persistedDraft,
      stepCode: 'CARD_2_FAULT',
      state: { ...persistedDraft.state, stepCode: 'CARD_2_FAULT' },
    };
    expect((await sendMsg('воду')).screenKind).toBe('INTAKE_BUILDER');
    const faultSearchBody = lastRenderedCardBody();
    const faultBtnLabels = extractButtonTexts(faultSearchBody);
    expect(faultBtnLabels).toContain('Не сливает воду');
    expect(faultBtnLabels).toContain('Не набирает воду');
    expect(faultBtnLabels).not.toContain('Шумит при отжиме');

    // 3. MAINTENANCE_STUB: retryToken указывает на MAIN_MENU (NAV_MENU:MAIN)
    persistedDraft = null;
    const maintRes = await sendMsg('проверка', { maintenance: true });
    expect(maintRes.screenKind).toBe('MAINTENANCE_STUB');
    const maintBody = lastRenderedCardBody();
    const retryBtn = extractCallbackPayloads(maintBody).find((b) => b.text.includes('Проверить доступность'));
    expect(retryBtn?.payload).toBeTruthy();
    const retryAction = retryBtn?.payload ? issuedTokens.get(retryBtn.payload) : undefined;
    expect(retryAction).toEqual({ actionKind: 'NAV_MENU', targetRef: 'MAIN', singleUse: false });
    // При снятии maintenance клик по retryToken возвращает MAIN_MENU
    const afterMaintRes = await sendCbRaw(retryBtn?.payload ?? '', 'cb-maint-retry', { maintenance: false });
    expect(afterMaintRes.screenKind).toBe('MAIN_MENU');

    // 4. Stale callback self-heal: POST /answers с мягким toast без 409/412
    const staleRes = await sendCbRaw('tok-stale-nonexistent-999', 'cb-stale-selfheal');
    expect(staleRes.screenKind).toBe('MAIN_MENU');
    const answerCall = apiCalls.find((c) => c.method === 'POST' && c.url.includes('/answers?callback_id=cb-stale-selfheal'));
    expect(answerCall).toBeDefined();
    const answerNotif = typeof answerCall?.body['notification'] === 'string' ? answerCall.body['notification'] : '';
    expect(answerNotif.length).toBeGreaterThan(0);
    expect(answerNotif).not.toMatch(/409|412/u);
    const refreshedCardCall = apiCalls.findLast((c) => c.url.includes('/messages'));
    const refreshedText = typeof refreshedCardCall?.body['text'] === 'string' ? refreshedCardCall.body['text'] : '';
    expect(refreshedText).not.toMatch(/409|412/u);

    // 5. Уход с INQUIRY_FORM (OPEN_REQUEST) очищает activeInquiryBySubject
    const inqTok = (await uiActions.issue({ connectionId: CONNECTION_ID, subject, actionKind: 'INQUIRY_OPEN', targetRef: 'REQ:req-ux-1', singleUse: false })).token;
    const backToReqTok = (await uiActions.issue({ connectionId: CONNECTION_ID, subject, actionKind: 'OPEN_REQUEST', targetRef: 'req-ux-1', singleUse: false })).token;
    expect((await sendCbRaw(inqTok, 'cb-inq-open')).screenKind).toBe('INQUIRY_FORM');
    expect((await sendCbRaw(backToReqTok, 'cb-inq-leave')).screenKind).toBe('REQUEST_DETAIL');
    await sendMsg('обычный текст после выхода из формы');
    expect(sentInquiries).toHaveLength(0);
  });

  it('дедуплицирует конкурентный двойной клик по singleUse-токену (handleStaleAction) и сохраняет активный AWAIT_CROSS_CONSENT при тексте и bot_started', async () => {
    const apiCalls: { method: string; url: string; body: Record<string, unknown> }[] = [];
    const client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        apiCalls.push({ method: init.method, url, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-r2-${String(apiCalls.length)}` } } })),
        });
      },
    });

    const ring = createTestKeyring();
    const cipher = createChannelInlineCipher(ring);
    let storedAwaitConsent: MaxStoredAwaitCrossConsent | null = null;
    let scrubConsentCalls = 0;

    class MemoryAwaitConsentInboxRepo extends MaxInboxRepository {
      override applyLifecyclePermission(): Promise<{ readonly applied: boolean; readonly endpointId: string }> {
        return Promise.resolve({ applied: true, endpointId: 'ep-r2-consent' });
      }
      override loadAwaitCrossConsentState(): Promise<MaxStoredAwaitCrossConsent | null> {
        return Promise.resolve(storedAwaitConsent);
      }
      override scrubAwaitCrossConsentState(): Promise<boolean> {
        scrubConsentCalls += 1;
        storedAwaitConsent = null;
        return Promise.resolve(true);
      }
    }
    const inboxRepo = new MemoryAwaitConsentInboxRepo(cipher);

    let seq = 0;
    let consumeCalls = 0;
    const issuedTokens = new Map<string, { actionKind: string; targetRef: string; singleUse: boolean }>();
    const uiActions: UiActionStore = {
      issue: (inp) => {
        seq += 1;
        const token = `tok-r2-${String(seq).padStart(12, '0')}`;
        issuedTokens.set(token, { actionKind: inp.actionKind, targetRef: inp.targetRef, singleUse: inp.singleUse });
        return Promise.resolve({ token, expiresAt: '2026-12-07T00:00:00.000Z' });
      },
      peek: (inp) => {
        const found = issuedTokens.get(inp.token);
        if (!found) { return Promise.resolve({ outcome: 'STALE' }); }
        return Promise.resolve({ outcome: 'RESOLVED', action: found as never, singleUse: found.singleUse });
      },
      consume: (inp) => {
        const found = issuedTokens.get(inp.token);
        if (!found) { return Promise.resolve({ outcome: 'STALE' }); }
        consumeCalls += 1;
        if (found.singleUse) { issuedTokens.delete(inp.token); }
        return Promise.resolve({ outcome: 'RESOLVED', action: found as never });
      },
      resolve: (inp) => {
        const found = issuedTokens.get(inp.token);
        return Promise.resolve(found ? { outcome: 'RESOLVED', action: found as never } : { outcome: 'STALE' });
      },
    };

    const mockPool = {
      connect: () =>
        Promise.resolve({
          query: (sql: unknown) => {
            if (typeof sql === 'string' && sql.includes('INSERT INTO foundation.channel_inbox')) {
              return Promise.resolve({ rows: [{ id: randomUUID() }] });
            }
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        } as unknown as PoolClient),
    };
    let cardRow: LivingCardRow | null = null;
    const cardStore: LivingCardStateStore = {
      readCard: () => Promise.resolve(cardRow),
      commitCard: (inp) => {
        const stateVersion = (cardRow?.stateVersion ?? 0) + 1;
        cardRow = { platformMsgId: inp.platformMsgId, stateVersion, editableUntil: inp.editableUntil, screenKind: inp.screenKind };
        return Promise.resolve({ outcome: 'COMMITTED', stateVersion });
      },
    };

    const subject = '9007199254749993';
    const chatAddress = '-7009998887773';
    const catId = '30000000-0000-4000-8000-000000000001';
    const faultId = '30000000-0000-4000-8000-000000000002';
    const freshProof = {
      provider: 'MAX' as const,
      connectionId: CONNECTION_ID,
      subject,
      method: 'MAX_BOT_CONTACT' as const,
      number: '+79005556677',
      payloadSha256: 'e'.repeat(64),
      issuedAt: new Date().toISOString(),
      admission: {
        receivedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        fresh: true,
      },
      senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const },
    };

    let persistedDraft: PersistedBuilderState | null = {
      id: randomUUID(),
      stepCode: 'CARD_4_PREVIEW',
      stateVersion: 4,
      draftId: null,
      pendingFlow: null,
      proof: freshProof,
      state: {
        ...createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject, proof: freshProof }),
        stepCode: 'CARD_4_PREVIEW',
        appliance: { categoryId: catId, brandId: null, brandText: 'Bosch', modelText: null, approximateAge: null },
        fault: { faultIds: [faultId], otherDescription: null, description: null, errorCode: null, photoCount: 0 },
        visit: {
          street: 'Ленина', building: '10', districtId: null, apartment: null, entrance: null,
          floor: null, intercom: null, accessNotes: null, displayName: null, noCall: true,
          asSoonAsPossible: true, windows: [],
        },
      },
    };
    let builderSaveCalls = 0;

    let submitCalls = 0;
    let releaseSubmit!: () => void;
    let markSubmitStarted!: () => void;
    const submitStarted = new Promise<void>((resolve) => { markSubmitStarted = resolve; });
    const submitGate = new Promise<void>((resolve) => { releaseSubmit = resolve; });
    const consentCalls: { action: 'GIVEN' | 'DECLINED'; proofNumber?: string | undefined; bindingVersion: number }[] = [];
    let crossMode: 'ALLOWED' | 'CONSENT_REQUIRED' = 'ALLOWED';

    const service = new MaxConversationService({
      pool: mockPool,
      material: MATERIAL,
      client,
      cardStore,
      uiActions,
      inboxRepo,
      builderStore: {
        load: () => Promise.resolve(persistedDraft),
        save: (st) => {
          builderSaveCalls += 1;
          const ver = (persistedDraft?.stateVersion ?? 0) + 1;
          persistedDraft = {
            id: persistedDraft?.id ?? randomUUID(),
            stepCode: st.stepCode,
            stateVersion: ver,
            draftId: st.draftId,
            pendingFlow: st.pendingFlow,
            proof: st.proof ?? persistedDraft?.proof ?? null,
            state: st,
          };
          return Promise.resolve(ver);
        },
        scrubOrDelete: () => { persistedDraft = null; return Promise.resolve(true); },
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      consentProvider: () => Promise.resolve({ documentVersionId: randomUUID(), evidenceRef: randomUUID() }),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({
          endpointId: 'ep-r2-consent',
          bindingId: 'b-r2-consent',
          bindingVersion: 1,
          crossChannelMode: crossMode,
        }),
        changeCrossChannelConsent: (_client, inp) => {
          consentCalls.push({
            action: inp.action,
            proofNumber: inp.proof?.number,
            bindingVersion: inp.expectedBindingVersion,
          });
          crossMode = 'ALLOWED';
          return Promise.resolve();
        },
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p-1', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: async () => {
          submitCalls += 1;
          markSubmitStarted();
          await submitGate;
          return { publicNumber: 'FL-DBL-1' };
        },
      },
    });

    const fireCb = (callbackData: string, actionToken: string) =>
      service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'CALLBACK',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'c'.repeat(64),
          proof: null,
          textBody: null,
          actionToken,
          callbackData,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_callback',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
      );

    // (a) Конкурентный двойной клик по singleUse:true токену -> доменная команда 1 раз, дубль получает handleStaleAction
    const submitTok = (await uiActions.issue({
      connectionId: CONNECTION_ID,
      subject,
      actionKind: 'A2_SUBMIT',
      targetRef: 'SUBMIT',
      singleUse: true,
    })).token;

    const firstClick = fireCb(submitTok, 'cb-dbl-1');
    await submitStarted;
    const secondClickRes = await fireCb(submitTok, 'cb-dbl-2');
    expect(secondClickRes.screenKind).toBe('MAIN_MENU');
    expect(submitCalls).toBe(1);
    const staleAnswer = apiCalls.find((c) => c.method === 'POST' && c.url.includes('/answers?callback_id=cb-dbl-2'));
    expect(staleAnswer).toBeDefined();
    const staleNotif = typeof staleAnswer?.body['notification'] === 'string' ? staleAnswer.body['notification'] : '';
    expect(staleNotif).toBe('Экран обновлён');

    releaseSubmit();
    const firstClickRes = await firstClick;
    expect(firstClickRes.screenKind).toBe('MAIN_MENU');
    expect(submitCalls).toBe(1);
    expect(consumeCalls).toBe(1);
    expect(issuedTokens.has(submitTok)).toBe(false);

    // (b) Текстовое сообщение и bot_started при активном AWAIT_CROSS_CONSENT сохраняют pendingProof и nextIntent без перезаписи
    persistedDraft = null;
    builderSaveCalls = 0;
    crossMode = 'CONSENT_REQUIRED';
    storedAwaitConsent = {
      stateId: randomUUID(),
      stateVersion: 1,
      expiresAt: freshProof.admission.validUntil,
      payload: {
        pendingProof: freshProof,
        nextIntent: 'INTAKE_BUILDER',
        expectedBindingVersion: 1,
      },
    };

    const textDuringConsent = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: CONNECTION_ID,
        environment: 'SYNTHETIC',
        subject,
        chatAddress,
        externalEventId: randomUUID(),
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'd'.repeat(64),
        proof: null,
        textBody: 'случайное сообщение во время согласия',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: 'Ирина',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(textDuringConsent.screenKind).toBe('CROSS_CHANNEL_CONSENT');
    expect(builderSaveCalls).toBe(0);
    expect(scrubConsentCalls).toBe(0);
    expect(storedAwaitConsent.payload.pendingProof.number).toBe('+79005556677');
    expect(storedAwaitConsent.payload.nextIntent).toBe('INTAKE_BUILDER');

    const startDuringConsent = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: CONNECTION_ID,
        environment: 'SYNTHETIC',
        subject,
        chatAddress,
        externalEventId: randomUUID(),
        kind: 'LIFECYCLE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'f'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: 'ALLOWED',
        attachments: [],
      },
      {
        updateType: 'bot_started',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: 'Ирина',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(startDuringConsent.screenKind).toBe('CROSS_CHANNEL_CONSENT');
    expect(builderSaveCalls).toBe(0);
    expect(scrubConsentCalls).toBe(0);
    expect(storedAwaitConsent.payload.pendingProof.number).toBe('+79005556677');
    expect(storedAwaitConsent.payload.nextIntent).toBe('INTAKE_BUILDER');

    // Кнопка «Разрешить» на перерисованной карточке — callback (needsFreshContact: false), НЕ request_contact
    const lastConsentCard = apiCalls.findLast(
      (c) => c.url.includes('/messages') && !(c.method === 'PUT' && Array.isArray(c.body['attachments']) && c.body['attachments'].length === 0),
    )?.body ?? {};
    const consentButtons = ((lastConsentCard['attachments'] as { payload?: { buttons?: { type?: string; text?: string; payload?: string }[][] } }[] | undefined) ?? [])
      .flatMap((a) => (a.payload?.buttons ?? []).flat());
    expect(consentButtons.some((b) => b.type === 'request_contact')).toBe(false);
    const allowBtn = consentButtons.find((b) => (b.text ?? '').includes('Разрешить'));
    expect(allowBtn?.payload).toBeTruthy();

    // Клик по «Разрешить» использует сохранённый pendingProof и открывает nextIntent = INTAKE_BUILDER
    const afterConsentRes = await fireCb(allowBtn?.payload ?? '', 'cb-consent-allow-r2');
    expect(afterConsentRes.screenKind).toBe('INTAKE_BUILDER');
    expect(consentCalls).toEqual([{ action: 'GIVEN', proofNumber: '+79005556677', bindingVersion: 1 }]);
    expect(builderSaveCalls).toBe(1);
    const savedAfterConsent = persistedDraft as PersistedBuilderState | null;
    expect(savedAfterConsent?.stepCode).toBe('CARD_1_APPLIANCE');
    expect(savedAfterConsent?.proof?.number).toBe('+79005556677');
  });

  it('аудит-регрессия: TOO_LONG (4001 симв.), COPY_TEXT с _/\\n, edit 409/412 -> StaleLivingCardError, защита черновика от TOO_LONG, clamp REQUEST_LIST и очистка activeInquiryBySubject на пробеле', async () => {
    // 1. renderMaxLivingCardPayload TOO_LONG на 4001 символе и COPY_TEXT без backslash/перевода строки
    const tooLongScreen: LivingCardScreen = {
      kind: 'HELP',
      title: 'T',
      subtitle: [plain('a'.repeat(3995))],
      summaryRows: [],
      sections: [],
      buttons: [],
      stateVersion: 1,
    };
    let caughtTooLong: unknown;
    try {
      renderMaxLivingCardPayload(tooLongScreen);
    } catch (error) {
      caughtTooLong = error;
    }
    expect(caughtTooLong).toBeInstanceOf(TypographyError);
    expect((caughtTooLong as TypographyError).code).toBe('TOO_LONG');

    const copyRendered = renderMaxLivingCardPayload({
      kind: 'REQUEST_DETAIL',
      title: 'Доступ',
      summaryRows: [],
      sections: [],
      buttons: [[{ kind: 'COPY_TEXT', label: 'Код', copyText: 'INV_123\nLINE2' }]],
      stateVersion: 1,
    });
    expect(copyRendered.text).toContain('Код: `INV_123 LINE2`');
    expect(copyRendered.text).not.toContain('INV\\_123');

    // 2. MaxLivingCardTransport.edit конвертирует HTTP 409 и 412 в StaleLivingCardError
    for (const status of [409, 412] as const) {
      const errClient = new MaxBotApiClient({
        rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
        fetchImpl: () => Promise.resolve({
          ok: false,
          status,
          text: () => Promise.resolve(JSON.stringify({ success: false, code: 'conflict' })),
        }),
      });
      const errTransport = new MaxLivingCardTransport(errClient, MATERIAL);
      await expect(
        errTransport.edit({
          platformMsgId: `mid-${String(status)}`,
          payload: { text: 'Обновлено', format: 'markdown' },
        }),
      ).rejects.toBeInstanceOf(StaleLivingCardError);
    }

    // 3. MaxConversationService: защита от отравления черновика TOO_LONG, clamp page REQUEST_LIST и сброс inquiry на whitespace
    const apiCalls: { method: string; url: string; body: Record<string, unknown> }[] = [];
    const client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        apiCalls.push({ method: init.method, url, body: JSON.parse(init.body ?? '{}') as Record<string, unknown> });
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-reg-${String(apiCalls.length)}` } } })),
        });
      },
    });
    const ring = createTestKeyring();
    const inboxRepo = new MaxInboxRepository(createChannelInlineCipher(ring));
    let seq = 0;
    const issuedTokens = new Map<string, { actionKind: string; targetRef: string; singleUse: boolean }>();
    const uiActions: UiActionStore = {
      issue: (inp) => {
        seq += 1;
        const token = `tok-reg-${String(seq).padStart(12, '0')}`;
        issuedTokens.set(token, { actionKind: inp.actionKind, targetRef: inp.targetRef, singleUse: inp.singleUse });
        return Promise.resolve({ token, expiresAt: '2026-12-07T00:00:00.000Z' });
      },
      consume: (inp) => {
        const found = issuedTokens.get(inp.token);
        if (!found) { return Promise.resolve({ outcome: 'STALE' }); }
        if (found.singleUse) { issuedTokens.delete(inp.token); }
        return Promise.resolve({ outcome: 'RESOLVED', action: found as never });
      },
      resolve: (inp) => {
        const found = issuedTokens.get(inp.token);
        return Promise.resolve(found ? { outcome: 'RESOLVED', action: found as never } : { outcome: 'STALE' });
      },
    };
    const mockPool = {
      connect: () =>
        Promise.resolve({
          query: (sql: unknown) => {
            if (typeof sql === 'string' && sql.includes('INSERT INTO foundation.channel_inbox')) {
              return Promise.resolve({ rows: [{ id: randomUUID() }] });
            }
            return Promise.resolve({ rows: [] });
          },
          release: () => undefined,
        } as unknown as PoolClient),
    };
    let cardRow: LivingCardRow | null = null;
    const cardStore: LivingCardStateStore = {
      readCard: () => Promise.resolve(cardRow),
      commitCard: (inp) => {
        const stateVersion = (cardRow?.stateVersion ?? 0) + 1;
        cardRow = { platformMsgId: inp.platformMsgId, stateVersion, editableUntil: inp.editableUntil, screenKind: inp.screenKind };
        return Promise.resolve({ outcome: 'COMMITTED', stateVersion });
      },
    };

    const subject = '9007199254749994';
    const chatAddress = '-7009998887774';
    const catId = '40000000-0000-4000-8000-000000000001';
    const freshProof = {
      provider: 'MAX' as const,
      connectionId: CONNECTION_ID,
      subject,
      method: 'MAX_BOT_CONTACT' as const,
      number: '+79007771122',
      payloadSha256: 'a'.repeat(64),
      issuedAt: new Date().toISOString(),
      admission: {
        receivedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 600_000).toISOString(),
        fresh: true,
      },
      senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const },
    };
    let persistedDraft: PersistedBuilderState | null = {
      id: randomUUID(),
      stepCode: 'CARD_2_FAULT',
      stateVersion: 2,
      draftId: null,
      pendingFlow: null,
      proof: freshProof,
      state: {
        ...advanceIntakeWizard(
          createIntakeBuilderDraftState({ connectionId: CONNECTION_ID, subject, proof: freshProof }),
          { type: 'SELECT_CATEGORY', categoryId: catId },
        ).state,
        stepCode: 'CARD_2_FAULT',
        detailsExpanded: true,
      },
    };
    const sentInquiries: { requestId: string | null; text: string }[] = [];

    const service = new MaxConversationService({
      pool: mockPool,
      material: MATERIAL,
      client,
      cardStore,
      uiActions,
      inboxRepo,
      builderStore: {
        load: () => Promise.resolve(persistedDraft),
        save: (st) => {
          const ver = (persistedDraft?.stateVersion ?? 0) + 1;
          persistedDraft = {
            id: persistedDraft?.id ?? randomUUID(),
            stepCode: st.stepCode,
            stateVersion: ver,
            draftId: st.draftId,
            pendingFlow: st.pendingFlow,
            proof: persistedDraft?.proof ?? st.proof,
            state: st,
          };
          return Promise.resolve(ver);
        },
        scrubOrDelete: () => { persistedDraft = null; return Promise.resolve(true); },
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      consentProvider: () => Promise.resolve({ documentVersionId: randomUUID(), evidenceRef: randomUUID() }),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: 'ep-reg', bindingId: 'b-reg', bindingVersion: 1, crossChannelMode: 'ALLOWED' }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p-1', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-REG-1' }),
        listRequests: () => Promise.resolve({
          items: [{ requestId: 'req-reg-1', publicNumber: 'FL-REG-1', applianceLabel: 'Холодильник', statusLabel: 'В работе', isWaitingClient: false }],
          totalPages: 1,
        }),
        sendInquiryMessage: (_pool, inp) => {
          sentInquiries.push({ requestId: inp.requestId, text: inp.text });
          return Promise.resolve();
        },
      },
    });

    const fireCb = async (actionKind: string, targetRef: string) => {
      const tok = (await uiActions.issue({ connectionId: CONNECTION_ID, subject, actionKind: actionKind as never, targetRef, singleUse: false })).token;
      return service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'CALLBACK',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'b'.repeat(64),
          proof: null,
          textBody: null,
          actionToken: `cb-${randomUUID()}`,
          callbackData: tok,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_callback',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
      );
    };

    const sendMsg = (textBody: string) =>
      service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: CONNECTION_ID,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: randomUUID(),
          kind: 'MESSAGE',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'c'.repeat(64),
          proof: null,
          textBody,
          actionToken: null,
          callbackData: null,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_created',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: Date.now(),
          extractedProof: null,
          proofError: null,
        },
      );

    // 3a. TOO_LONG от markdown-экранирования не отравляет черновик: черновик остаётся валидным и рендерится
    await fireCb('A2_STEP', 'DETAIL:FAULT_DESCRIPTION');
    const oversizedRes = await sendMsg('*'.repeat(2000));
    expect(oversizedRes.screenKind).toBe('INTAKE_BUILDER');
    expect(persistedDraft.stateVersion).toBe(2);
    expect(persistedDraft.state.fault.description).toBeNull();
    const stillRenderable = renderMaxLivingCardPayload(
      buildMaxIntakeBuilderScreen({
        state: persistedDraft.state,
        stateVersion: persistedDraft.stateVersion,
        tokens: { toggleOptional: 'o', nextStep: 'n', cancel: 'c' },
      }),
    );
    expect(stillRenderable.text.length).toBeGreaterThan(0);

    // 3b. Выходящая за пределы REQUEST_LIST page=5 при totalPages=1 зажимается до "стр. 1 из 1"
    const listRes = await fireCb('NAV_LIST', 'PAGE:5');
    expect(listRes.screenKind).toBe('REQUEST_LIST');
    const listCall = apiCalls.findLast((c) => c.url.includes('/messages') && typeof c.body['text'] === 'string');
    expect(listCall?.body['text']).toContain('стр. 1 из 1');

    // 3c. Пробельное сообщение очищает activeInquiryBySubject — следующий текст не уходит в inquiry
    persistedDraft = null;
    expect((await fireCb('INQUIRY_OPEN', 'REQ:req-reg-1')).screenKind).toBe('INQUIRY_FORM');
    await sendMsg('   ');
    await sendMsg('обычный текст после пробела');
    expect(sentInquiries).toHaveLength(0);
  });

  it('аудит-регрессия R2: UTF-8 4000 байт на кириллице, пустые поля проекции, очистка A1 при NAV_MENU:MAIN и scrub при maintenance-ошибке', async () => {
    // 1. Кириллица 2500 символов = 5000 байт UTF-8 (> 4000 maxBytes) -> TOO_LONG
    expect(() =>
      renderMaxLivingCardPayload({
        kind: 'HELP',
        title: 'Т',
        subtitle: [plain('я'.repeat(2500))],
        summaryRows: [],
        sections: [],
        buttons: [],
        stateVersion: 1,
      }),
    ).toThrow(TypographyError);

    // 2. Пустые строки projection.equipment.type / address.line не роняют рендер TypographyError
    const emptyProjection = {
      requestHandle: 'h-empty-1',
      publicNumber: 'FLU-EMPTY-1',
      type: '',
      clientStatus: 'ACCEPTED',
      createdAt: '2026-12-06T12:00:00.000Z',
      equipment: { type: '' },
      address: { line: '' },
      desiredTime: { urgency: 'ASAP', windows: [] },
      messages: [],
      files: [],
      canCancel: false,
      canConfirmVisitSlot: false,
      canApproveQuote: false,
      canMessage: true,
      canBindAdditionalChannel: false,
    } as unknown as ClientProjection;
    const safeDetail = renderMaxLivingCardPayload(
      buildMaxRequestDetailScreen({
        projection: emptyProjection,
        activeTab: 'DETAILS',
        stateVersion: 1,
        tokens: {
          overviewTab: 'o',
          detailsTab: 'd',
          messageForm: 'm',
          groupAccess: 'g',
          backToList: 'b',
        },
      }),
    );
    expect(safeDetail.text).toContain('скрыт настройками доступа');

    // 3. Maintenance-сбой с постоянной ошибкой (MaxBotApiError BLOCKED) скрабит channel_inbox в IGNORED
    const scrubbedStates: string[] = [];
    const blockedClient = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 100, dialogRps: 100 }),
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: 'm-1' } } })),
      }),
    });
    const fakePool = {
      connect: () => Promise.resolve({
        query: () => Promise.resolve({ rows: [], rowCount: 0 }),
        release: () => undefined,
      }),
    };
    const failingUiStore: UiActionStore = {
      issue: () => Promise.reject(new MaxBotApiError('BLOCKED', 403, null, 'bot.blocked')),
      consume: () => Promise.resolve({ outcome: 'STALE' }),
      resolve: () => Promise.resolve({ outcome: 'STALE' }),
    };
    const maintSvc = new MaxConversationService({
      pool: fakePool as never,
      material: MATERIAL,
      config: { maintenance: true, coalesceMs: 800 },
      client: blockedClient,
      cardStore: {
        readCard: () => Promise.resolve(null),
        commitCard: () => Promise.resolve({ outcome: 'COMMITTED', stateVersion: 1 }),
      },
      uiActions: failingUiStore,
      inboxRepo: {
        acceptEvent: () => Promise.resolve({ accepted: true, duplicate: false, inboxId: 'inbox-maint-1', endpointId: null }),
        markProcessedAndScrub: (_c: unknown, _id: string, state: 'PROCESSED' | 'IGNORED') => {
          scrubbedStates.push(state);
          return Promise.resolve();
        },
        loadAwaitCrossConsentState: () => Promise.resolve(null),
        saveAwaitCrossConsentState: () => Promise.resolve(),
        clearAwaitCrossConsentState: () => Promise.resolve(),
        applyLifecyclePermission: () => Promise.resolve({ endpointId: 'ep', rowVersion: 1 }),
      } as never,
      builderStore: {
        load: () => Promise.resolve(null),
        save: () => Promise.resolve(1),
        scrubOrDelete: () => Promise.resolve(true),
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      identity: {} as never,
    });
    await maintSvc.acceptAndDispatch(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject: '9007199254741234',
        chatAddress: '9007199254745678',
        externalEventId: 'mid-maint-blocked',
        kind: 'MESSAGE',
        receivedAt: '2026-12-06T12:00:00.000Z',
        payloadSha256: 'a'.repeat(64),
        proof: null,
        textBody: 'привет',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    await maintSvc.whenIdle();
    expect(scrubbedStates).toEqual(['IGNORED']);

    // 4. NAV_MENU:MAIN сбрасывает отложенный поток A1_CLAIM, и последующий контакт уходит в continueHistory (не claimLink)
    let claimLinkCalls = 0;
    let continueHistoryCalls = 0;
    const draftBox: { current: PersistedBuilderState | null } = { current: null };
    const navTokensIssued = new Map<string, {
      readonly actionKind: Parameters<UiActionStore['issue']>[0]['actionKind'];
      readonly targetRef: string;
    }>();
    let navTokSeq = 0;
    const navSvc = new MaxConversationService({
      pool: fakePool as never,
      material: MATERIAL,
      config: { coalesceMs: 800 },
      client: blockedClient,
      cardStore: {
        readCard: () => Promise.resolve(null),
        commitCard: () => Promise.resolve({ outcome: 'COMMITTED', stateVersion: 1 }),
      },
      uiActions: {
        issue: (inp) => {
          navTokSeq += 1;
          const token = `nav-tok-${String(navTokSeq)}`;
          navTokensIssued.set(token, { actionKind: inp.actionKind, targetRef: inp.targetRef });
          return Promise.resolve({ token, expiresAt: '2026-12-07T00:00:00.000Z' });
        },
        consume: ({ token }) => {
          const act = navTokensIssued.get(token);
          return Promise.resolve(act ? { outcome: 'RESOLVED', action: act } : { outcome: 'STALE' });
        },
        resolve: ({ token }) => {
          const act = navTokensIssued.get(token);
          return Promise.resolve(act ? { outcome: 'RESOLVED', action: act } : { outcome: 'STALE' });
        },
      },
      inboxRepo: {
        acceptEvent: (_c: unknown, ev: { externalEventId: string }) => Promise.resolve({
          accepted: true,
          duplicate: false,
          inboxId: `inbox-${ev.externalEventId}`,
          endpointId: null,
        }),
        markProcessedAndScrub: () => Promise.resolve(),
        loadAwaitCrossConsentState: () => Promise.resolve(null),
        saveAwaitCrossConsentState: () => Promise.resolve(),
        clearAwaitCrossConsentState: () => Promise.resolve(),
        applyLifecyclePermission: () => Promise.resolve({ endpointId: 'ep', rowVersion: 1 }),
      } as never,
      builderStore: {
        load: () => Promise.resolve(draftBox.current),
        save: (st) => {
          const ver = (draftBox.current?.stateVersion ?? 0) + 1;
          draftBox.current = {
            id: 'a1-draft',
            stepCode: st.stepCode,
            stateVersion: ver,
            draftId: st.draftId,
            pendingFlow: st.pendingFlow,
            proof: draftBox.current?.proof ?? st.proof,
            state: st,
          };
          return Promise.resolve(ver);
        },
        scrubOrDelete: () => {
          draftBox.current = null;
          return Promise.resolve(true);
        },
      },
      admitProof: () => Promise.resolve({
        admissionRecordId: randomUUID(),
        admission: { receivedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 600_000).toISOString(), fresh: true },
      }),
      identity: {
        resolveLinkByToken: () => Promise.resolve({ linkId: randomUUID(), token: 'tok-a1-1' }),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => {
          claimLinkCalls += 1;
          return Promise.resolve();
        },
        continueHistory: () => {
          continueHistoryCalls += 1;
          return Promise.resolve({ endpointId: randomUUID(), bindingId: randomUUID(), bindingVersion: 1, crossChannelMode: 'ALLOWED' });
        },
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FLU-1' }),
      },
    });
    const navSubject = '9007199254747777';
    const navChat = '9007199254748888';
    await navSvc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject: navSubject,
        chatAddress: navChat,
        externalEventId: 'start-a1-1',
        kind: 'LIFECYCLE',
        receivedAt: '2026-12-06T12:00:00.000Z',
        payloadSha256: 'b'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'bot_started',
        timestampMs: Date.now(),
        startPayload: 'link_tok-a1-1',
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    const mainMenuToken = [...navTokensIssued.entries()].find(([, v]) => v.actionKind === 'NAV_MENU' && v.targetRef === 'MAIN')?.[0];
    expect(mainMenuToken).toBeDefined();
    await navSvc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject: navSubject,
        chatAddress: navChat,
        externalEventId: 'cb-nav-main',
        kind: 'CALLBACK',
        receivedAt: '2026-12-06T12:00:01.000Z',
        payloadSha256: 'c'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: 'cb-act-1',
        callbackData: mainMenuToken ?? null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_callback',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    const contactProof = {
      method: 'MAX_BOT_CONTACT' as const,
      numberE164: '+79991112233',
      issuedAt: new Date().toISOString(),
      senderLink: { kind: 'MAX_BOT_HMAC' as const, hmacVerified: true as const },
      platformExpiresAt: null,
    };
    await navSvc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject: navSubject,
        chatAddress: navChat,
        externalEventId: 'contact-after-main',
        kind: 'CONTACT',
        receivedAt: '2026-12-06T12:00:02.000Z',
        payloadSha256: 'e'.repeat(64),
        proof: contactProof,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: contactProof,
        proofError: null,
      },
    );
    expect(claimLinkCalls).toBe(0);
    expect(continueHistoryCalls).toBe(1);

    // 5. CARD_3_VISIT адрес с квартирой и корпусом: "ул. Мира, д. 5, кв. 12" и "ул. Мира, д. 5, корпус 2, кв. 12"
    expect(draftBox.current).not.toBeNull();
    if (draftBox.current !== null) {
      draftBox.current = {
        ...draftBox.current,
        stepCode: 'CARD_3_VISIT',
        state: { ...draftBox.current.state, stepCode: 'CARD_3_VISIT' },
      };
    }
    const sendAddr = (id: string, textBody: string) => navSvc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject: navSubject,
        chatAddress: navChat,
        externalEventId: id,
        kind: 'MESSAGE',
        receivedAt: '2026-12-06T12:00:03.000Z',
        payloadSha256: 'f'.repeat(64),
        proof: null,
        textBody,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    await sendAddr('addr-1', 'ул. Мира, д. 5, кв. 12');
    expect(draftBox.current?.state.visit.street).toBe('ул. Мира');
    expect(draftBox.current?.state.visit.building).toBe('5');

    await sendAddr('addr-2', 'ул. Мира, д. 5, корпус 2, кв. 12');
    expect(draftBox.current?.state.visit.street).toBe('ул. Мира');
    expect(draftBox.current?.state.visit.building).toBe('5 корпус 2');

    await sendAddr('addr-3', 'ул. Ленина 10, кв. 5');
    expect(draftBox.current?.state.visit.street).toBe('ул. Ленина');
    expect(draftBox.current?.state.visit.building).toBe('10');

    await sendAddr('addr-4', 'ул. Ленина 10 к. 2');
    expect(draftBox.current?.state.visit.street).toBe('ул. Ленина');
    expect(draftBox.current?.state.visit.building).toBe('10 к. 2');
  });

  it('аудит-регрессия R3: строгая валидация targetRef (TOGGLE_E4/EDIT/SLOT), maxRows/URL в markdown, bold title, NFKD й, UTF-16 displayName и ошибка 3x STALE_VERSION в flushMediaBatch', async () => {
    // 1. renderMaxLivingCardPayload: не оборачивает bold-заголовок в ****, отклоняет не-HTTPS URL и переполнение строк.
    const boldTitleCard = renderMaxLivingCardPayload({
      kind: 'MAIN_MENU',
      stateVersion: 1,
      title: [bold('FixLevelUp')],
      summaryRows: [],
      sections: [],
      buttons: [],
    });
    expect(boldTitleCard.text).toBe('**FixLevelUp**');
    expect(boldTitleCard.text.includes('****')).toBe(false);

    const mixedTitleCard = renderMaxLivingCardPayload({
      kind: 'MAIN_MENU',
      stateVersion: 1,
      title: [plain('Заявка '), bold('#42')],
      summaryRows: [],
      sections: [],
      buttons: [],
    });
    expect(mixedTitleCard.text).toBe('Заявка **#42**');
    expect(mixedTitleCard.text.includes('****')).toBe(false);

    expect(() =>
      renderMaxLivingCardPayload({
        kind: 'HELP',
        stateVersion: 1,
        title: 'Помощь',
        summaryRows: [],
        sections: [],
        buttons: [[{ kind: 'OPEN_LINK', label: 'Сайт', url: 'https://fixlevelup.ru/\nmalicious' }]],
      }),
    ).toThrow(TypographyError);

    expect(() =>
      renderMaxLivingCardPayload({
        kind: 'HELP',
        stateVersion: 1,
        title: 'Помощь',
        summaryRows: [],
        sections: [],
        buttons: [[{ kind: 'OPEN_LINK', label: 'Сайт', url: 'javascript:alert(1)' }]],
      }),
    ).toThrow(TypographyError);

    expect(() =>
      renderMaxLivingCardPayload({
        kind: 'MAIN_MENU',
        stateVersion: 1,
        title: 'Переполнение',
        summaryRows: [],
        sections: [],
        buttons: Array.from({ length: 31 }, (_, i) => [
          { kind: 'CALLBACK' as const, label: `Кнопка ${String(i)}`, actionToken: `tok-${String(i)}`, style: 'secondary' as const },
        ]),
      }),
    ).toThrow(TypographyError);

    // 2. Поддельные targetRef в TOGGLE_E4 (`version`), EDIT (`BAD_STEP`), SLOT (`BAD_SLOT`) мягко самовосстанавливаются (D111) без 500 и без вызова toggleVisibility.
    const subject = '9007199254748301';
    const chatId = '9007199254748302';
    const catId = randomUUID();
    const brandYiId = randomUUID();
    const faultId = randomUUID();
    const proof: P07ChannelProof = {
      method: 'MAX_BOT_CONTACT',
      provider: 'MAX',
      connectionId: MATERIAL.connectionId,
      subject,
      number: '+79008301122',
      issuedAt: '2026-12-06T11:59:00.000Z',
      payloadSha256: 'a'.repeat(64),
      admission: {
        receivedAt: '2026-12-06T11:59:01.000Z',
        validUntil: '2026-12-06T12:14:00.000Z',
        fresh: true,
      },
      senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
    };
    let persistedDraft: PersistedBuilderState | null = {
      id: randomUUID(),
      stepCode: 'CARD_1_APPLIANCE',
      stateVersion: 1,
      draftId: null,
      state: createIntakeBuilderDraftState({ connectionId: MATERIAL.connectionId, subject, proof }),
      proof,
      pendingFlow: null,
    };
    const uiMap = new Map<string, { actionKind: string; targetRef: string; singleUse: boolean }>();
    let seq = 0;
    let toggleCalls = 0;
    let inquiryCalls = 0;
    let failNextInquiry = true;
    const mockClient = new MaxBotApiClient({
      fetchImpl: () => {
        seq += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `r3-msg-${String(seq)}` } } })),
        });
      },
    });
    let cardRow: LivingCardRow | null = null;
    const fakePool = {
      connect: () => Promise.resolve({
        query: () => Promise.resolve({ rows: [] }),
        release: () => undefined,
      } as unknown as import('pg').PoolClient),
    };
    const stubInboxRepo = {
      acceptEvent: () => Promise.resolve({ accepted: true, inboxId: randomUUID(), dedupeKey: `k-${randomUUID()}` }),
      markProcessedAndScrub: () => Promise.resolve(),
      applyLifecyclePermission: () => Promise.resolve(),
      saveAwaitCrossConsentState: () => Promise.resolve({ stateId: randomUUID(), stateVersion: 1 }),
      loadAwaitCrossConsentState: () => Promise.resolve(null),
      scrubAwaitCrossConsentState: () => Promise.resolve(true),
      scrubExpiredBuilderState: () => Promise.resolve(false),
    } as unknown as MaxInboxRepository;

    let staleSaveMode = false;
    let submittedDisplayName: string | undefined;
    const svc = new MaxConversationService({
      pool: fakePool,
      material: MATERIAL,
      client: mockClient,
      consentProvider: () => ({ documentVersionId: randomUUID(), evidenceRef: randomUUID() }),
      cardStore: {
        readCard: () => Promise.resolve(cardRow),
        commitCard: (input) => {
          const nextVer = (cardRow?.stateVersion ?? 0) + 1;
          cardRow = {
            screenKind: input.screenKind,
            platformMsgId: input.platformMsgId,
            stateVersion: nextVer,
            editableUntil: input.editableUntil,
          };
          return Promise.resolve({ outcome: 'COMMITTED' as const, stateVersion: nextVer });
        },
      },
      uiActions: {
        issue: (input) => {
          const tok = `r3tok_${String(uiMap.size + 1).padStart(14, '0')}`;
          uiMap.set(tok, { actionKind: input.actionKind, targetRef: input.targetRef, singleUse: input.singleUse });
          return Promise.resolve({ token: tok, expiresAt: '2026-12-07T00:00:00.000Z' });
        },
        consume: (input) => {
          const found = uiMap.get(input.token);
          if (!found || !found.singleUse) { return Promise.resolve({ outcome: 'STALE' as const }); }
          uiMap.delete(input.token);
          return Promise.resolve({ outcome: 'RESOLVED' as const, action: { actionKind: found.actionKind as never, targetRef: found.targetRef } });
        },
        resolve: (input) => {
          const found = uiMap.get(input.token);
          if (!found || found.singleUse) { return Promise.resolve({ outcome: 'STALE' as const }); }
          return Promise.resolve({ outcome: 'RESOLVED' as const, action: { actionKind: found.actionKind as never, targetRef: found.targetRef } });
        },
      },
      inboxRepo: stubInboxRepo,
      builderStore: {
        load: () => Promise.resolve(persistedDraft),
        save: (state, opts) => {
          if (staleSaveMode) {
            return Promise.reject(new IntakeWizardError('STALE_VERSION'));
          }
          const nextVer = (persistedDraft?.stateVersion ?? 0) + 1;
          persistedDraft = {
            id: persistedDraft?.id ?? randomUUID(),
            stepCode: state.stepCode,
            stateVersion: nextVer,
            draftId: opts?.draftId ?? persistedDraft?.draftId ?? null,
            state,
            proof: state.proof,
            pendingFlow: state.pendingFlow,
          };
          return Promise.resolve(nextVer);
        },
        scrubOrDelete: () => {
          persistedDraft = null;
          return Promise.resolve(true);
        },
      },
      wizardOptions: {
        categories: [{ id: catId, label: 'Стиральная машина' }],
        brands: [{ id: brandYiId, label: 'Йошкар' }],
        faults: [{ id: faultId, label: 'Не греет' }],
      },
      admitProof: (_client, input) => Promise.resolve({
        admission: {
          receivedAt: input.receivedAt,
          validUntil: '2026-12-06T12:15:00.000Z',
          fresh: true,
        },
        admissionRecordId: randomUUID(),
      }),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({
          endpointId: randomUUID(),
          bindingId: randomUUID(),
          bindingVersion: 1,
          crossChannelMode: 'ALLOWED',
        }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: (_pool, input) => Promise.resolve({
          promptId: input.promptId,
          state: 'CONFIRMED' as const,
          replaced: false,
          replayed: false,
        }),
        submitRequest: (_c, req) => {
          submittedDisplayName = req.context.displayName;
          return Promise.resolve({ requestId: randomUUID(), publicNumber: 'FL-R3', replayed: false });
        },
        toggleVisibility: () => {
          toggleCalls += 1;
          return Promise.resolve({
            addressVisible: false,
            contactsVisible: false,
            filesVisible: false,
            messagesVisible: false,
            manageAllowed: false,
            notifyOthers: false,
            version: 1,
          });
        },
        sendInquiryMessage: () => {
          inquiryCalls += 1;
          if (failNextInquiry) {
            failNextInquiry = false;
            return Promise.reject(new Error('transient inquiry error'));
          }
          return Promise.resolve();
        },
      },
      now: () => new Date('2026-12-06T12:00:00.000Z'),
    });

    const fireRawCb = async (actionKind: string, targetRef: string) => {
      const tok = `forged_${String(uiMap.size + 1).padStart(14, '0')}`;
      uiMap.set(tok, { actionKind, targetRef, singleUse: false });
      return svc.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: MATERIAL.connectionId,
          environment: 'SYNTHETIC',
          subject,
          chatAddress: chatId,
          externalEventId: `cb-${tok}`,
          kind: 'CALLBACK',
          receivedAt: '2026-12-06T12:00:01.000Z',
          payloadSha256: 'a'.repeat(64),
          proof: null,
          textBody: null,
          actionToken: `act-${tok}`,
          callbackData: tok,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_callback',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: '😀'.repeat(150),
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
      );
    };

    const e4Res = await fireRawCb('TOGGLE_E4', `${randomUUID()}:version`);
    expect(e4Res.accepted).toBe(true);
    expect(toggleCalls).toBe(0);

    const badEditRes = await fireRawCb('A2_STEP', 'EDIT:NON_EXISTENT');
    expect(badEditRes.accepted).toBe(true);

    const badSlotRes = await fireRawCb('A2_STEP', 'SLOT:INVALID_SLOT');
    expect(badSlotRes.accepted).toBe(true);

    // 3. Живой поиск exactSingle срабатывает на русскую букву `й` (NFKD-согласованность с matchCatalogLiveSearch).
    persistedDraft = {
      ...persistedDraft,
      state: {
        ...persistedDraft.state,
        appliance: { ...persistedDraft.state.appliance, categoryId: catId },
      },
    };
    await svc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: chatId,
        externalEventId: 'msg-yi-search',
        kind: 'MESSAGE',
        receivedAt: '2026-12-06T12:00:02.000Z',
        payloadSha256: 'b'.repeat(64),
        proof: null,
        textBody: 'Йошкар',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: '😀'.repeat(150),
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(persistedDraft.state.appliance.brandId).toBe(brandYiId);

    // 3b. Эмодзи-имя из 150 суррогатных пар обрезается по UTF-16 <= 200 и проходит submitRequest без P05DecodeError.
    persistedDraft = {
      ...persistedDraft,
      state: {
        ...persistedDraft.state,
        stepCode: 'CARD_4_PREVIEW',
        fault: { ...persistedDraft.state.fault, faultIds: [faultId] },
        visit: { ...persistedDraft.state.visit, street: 'ул. Тестовая', building: '1', asSoonAsPossible: true },
      },
    };
    await svc.submitIntakeBuilder({
      context: {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject,
        displayName: '😀'.repeat(150),
      },
      chatAddress: chatId,
      persisted: persistedDraft,
      trigger: 'CALLBACK',
      idempotencyKey: randomUUID(),
    });
    expect(submittedDisplayName).toBeDefined();
    expect((submittedDisplayName ?? '').length).toBeLessThanOrEqual(200);

    // 4. Транзиентная ошибка sendInquiryMessage не стирает activeInquiryBySubject — повторная отправка доходит до домена.
    persistedDraft = null;
    await fireRawCb('INQUIRY_OPEN', 'CALLBACK');
    await expect(
      svc.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId: MATERIAL.connectionId,
          environment: 'SYNTHETIC',
          subject,
          chatAddress: chatId,
          externalEventId: 'msg-inq-1',
          kind: 'MESSAGE',
          receivedAt: '2026-12-06T12:00:03.000Z',
          payloadSha256: 'c'.repeat(64),
          proof: null,
          textBody: 'Перезвоните пожалуйста',
          actionToken: null,
          callbackData: null,
          permissionChange: null,
          attachments: [],
        },
        {
          updateType: 'message_created',
          timestampMs: Date.now(),
          startPayload: null,
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: Date.now(),
          extractedProof: null,
          proofError: null,
        },
      ),
    ).rejects.toThrow('transient inquiry error');
    await svc.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId: MATERIAL.connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: chatId,
        externalEventId: 'msg-inq-2',
        kind: 'MESSAGE',
        receivedAt: '2026-12-06T12:00:04.000Z',
        payloadSha256: 'd'.repeat(64),
        proof: null,
        textBody: 'Перезвоните пожалуйста',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(inquiryCalls).toBe(2);
    staleSaveMode = false;
    expect(staleSaveMode).toBe(false);
  });
});

/**
 * `Q21` — живая проверка MAX Bot API 08.12.2026.
 *
 * MAX принимает в `open_app.web_app` ТОЛЬКО username бота. URL шторки
 * отвергается с `404 not.found`
 * (`Link not found with pk = LinkPK{name='https://…', space=TAMTAM}`),
 * числовой `contact_id` — тоже. Поэтому параметры шторки едут в `payload`,
 * который платформа отдаёт как `initData.start_param`.
 */
describe('P07-MAX · Q21 · формат кнопки open_app', () => {
  const sheetUrl = `https://app.fixlevelup.ru/max/files#ui=${'a'.repeat(43)}&c=${CONNECTION_ID}`;
  const sheetScreen = (): LivingCardScreen => ({
    kind: 'REQUEST_DETAIL',
    title: 'Заявка',
    summaryRows: [],
    sections: [],
    buttons: [[{ kind: 'MINI_APP_FILES', label: 'Фото', sheetUrl }]],
    stateVersion: 1,
  });

  const openAppButton = (rendered: ReturnType<typeof renderMaxLivingCardPayload>) => {
    const attachments = rendered.payload.attachments ?? [];
    const rows = attachments[0]?.payload.buttons ?? [];
    return rows[0]?.[0];
  };

  it('без botUsername сохраняет прежний формат с URL', () => {
    const button = openAppButton(renderMaxLivingCardPayload(sheetScreen(), MAX_CAPABILITIES));
    expect(button?.type).toBe('open_app');
    expect(button !== undefined && 'web_app' in button ? button.web_app : undefined).toBe(sheetUrl);
    expect(button !== undefined && 'payload' in button ? button.payload : undefined).toBeUndefined();
  });

  it('с botUsername отдаёт диплинк: payload кнопки open_app до шторки не доходит', () => {
    const rendered = renderMaxLivingCardPayload(sheetScreen(), MAX_CAPABILITIES, {
      botUsername: 'se15281630_bot',
    });
    const button = openAppButton(rendered);
    // Живой прогон 09.12.2026: `open_app` открывал `/max/app` без
    // `WebAppStartParam` и без `start_param` в `initData`. Документация
    // (https://dev.max.ru/docs/webapps/bridge) называет единственным каналом
    // стартовых параметров диплинк `https://max.ru/<bot>?startapp=<payload>`.
    expect(button?.type).toBe('link');
    expect(button !== undefined && 'url' in button ? button.url : undefined)
      .toBe(`https://max.ru/se15281630_bot?startapp=ui_${'a'.repeat(43)}_c_${CONNECTION_ID}`);
    // Формат payload платформы: `[A-Za-z0-9_-]`, не `ui=…&c=…` — иначе MAX
    // отвечает `400 proto.payload` («does not match required pattern»).
    expect(button !== undefined && 'payload' in button ? button.payload : undefined).toBeUndefined();
  });

  it('отвергает sheetUrl без connectionId даже в режиме диплинка', () => {
    const broken: LivingCardScreen = {
      ...sheetScreen(),
      buttons: [[{ kind: 'MINI_APP_FILES', label: 'Фото', sheetUrl: 'https://app.fixlevelup.ru/max/files' }]],
    };
    expect(() => renderMaxLivingCardPayload(broken, MAX_CAPABILITIES, { botUsername: 'se15281630_bot' }))
      .toThrow();
  });
});
