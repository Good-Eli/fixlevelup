/**
 * P07-MAX · движок «Живого пульта» (все 10 экранов `LivingCardScreenKind`,
 * `Anchor-Down Reissue` по D110–D114, 3-карточный конструктор `А2` + Превью,
 * жизненный цикл `CROSS_CHANNEL_CONSENT` `MAX-01`, барьер `D80`/`MAX-02`,
 * вложения `04c` и 6 полей `Е4` `2×3`)
 * (docs/P07-MAX-CONTRACT.md §4.2–§4.3, §5.1–§5.3).
 */
import { createHash } from 'node:crypto';
import type {
  ClientProjection,
  P07ChannelContext,
  P07ChannelProof,
  VisibilitySettings,
} from '@fixlevelup/p03-contracts/p07';
import type { Pool, PoolClient } from 'pg';
import { RequestFailure } from '../../common/request-failure.js';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import {
  calculateIntakeEstimatePreview,
  ESTIMATE_LABEL_PREFIX,
  ESTIMATE_NEUTRAL_TEXT,
  formatRubMinor,
  loadIntakeEstimatePreview,
  type EstimatePreviewInput,
  type EstimatePreviewResult,
  type EstimatePreviewSource,
} from '../shared/estimate-preview.js';
import { ChannelInlineCipherError } from '../shared/inline-cipher.js';
import {
  advanceIntakeWizard,
  buildVisitWindow,
  createIntakeBuilderDraftState,
  INTAKE_SLOT_CODES,
  INTAKE_STEP_CODES,
  intakeRequiredQuestionLabel,
  IntakeWizardError,
  matchCatalogLiveSearch,
  OPTIONAL_DETAILS_LABEL,
  toChannelSubmission,
  type IntakeBuilderDraftState,
  type IntakeBuilderStore,
  type IntakeConsentInput,
  type IntakePendingFlow,
  type IntakeSlotCode,
  type IntakeStepCode,
  type PersistedBuilderState,
} from '../shared/intake-wizard.js';
import {
  LivingCardRunner,
  MEDIA_COALESCE_DEFAULT_MS,
  selectLivingCardMode,
  StaleLivingCardError,
  UI_ACTION_SHORT_TTL_SECONDS,
  type LivingCardStateStore,
  type LivingCardTransportPort,
  type LivingCardUpdateTrigger,
  type MediaCoalescer,
  type UiActionStore,
} from '../shared/living-card-runner.js';
import {
  MAX_CAPABILITIES,
  type ConnectionSecretMaterial,
  type DownloadedAttachment,
  type LivingCardButton,
  type LivingCardCapabilities,
  type LivingCardRendererPort,
  type LivingCardScreen,
  type LivingCardSection,
  type RenderedLivingCard,
  type VerifiedEvent,
} from '../shared/ports.js';
import { bold, code, plain, TypographyError, userText, type FormattedText } from '../shared/typography.js';
import { downloadMaxCdnAttachment, MaxCdnDownloadError, type MaxCdnDownloaderDeps } from './max.cdn-downloader.js';
import { MaxBotApiClient, MaxBotApiError } from './max.client.js';
import {
  createMaxMediaCoalescer,
  type MaxInboxRepository,
  type MaxPostConsentIntent,
  withTx,
} from './max.inbox.js';
import { renderMaxLivingCardPayload } from './max.markdown.js';
import { buildMaxChannelProof, MaxProofError } from './max.proof.js';
import { DEFAULT_MAX_ADAPTER_CONFIG, MAX_PROVIDER, type MaxAdapterConfig, type MaxEnvelopeMetadata } from './max.types.js';

// ---------------------------------------------------------------------------
// 1. LivingCardRendererPort & LivingCardTransportPort для MAX
// ---------------------------------------------------------------------------

export class MaxLivingCardRenderer implements LivingCardRendererPort {
  /**
   * `botUsername` нужен кнопкам `open_app`: живая проверка MAX Bot API
   * (`Q21`, 08.12.2026) показала, что `web_app` принимает только имя бота,
   * а URL шторки отвергается с `404 not.found`. Параметры шторки при этом
   * уходят в `payload` и приходят ей как `initData.start_param`.
   */
  constructor(private readonly options?: { readonly botUsername?: string | undefined }) {}

  livingCapabilities(): LivingCardCapabilities {
    return MAX_CAPABILITIES;
  }

  renderCard(
    screen: LivingCardScreen,
    caps: LivingCardCapabilities,
    existingCard: { readonly platformMsgId: string; readonly stateVersion: number; readonly editableUntil: string | null } | null,
    now: Date,
    options?: { readonly forceAnchorDown?: boolean },
  ): RenderedLivingCard {
    const mode = selectLivingCardMode({
      provider: MAX_PROVIDER,
      trigger: existingCard === null ? 'RENDER' : 'CALLBACK',
      screen,
      existingCard,
      now,
      forceAnchorDown: options?.forceAnchorDown,
    });
    const rendered = renderMaxLivingCardPayload(screen, caps, {
      notify: mode === 'REISSUE_WITH_CLEANUP' ? false : undefined,
      ...(this.options?.botUsername !== undefined ? { botUsername: this.options.botUsername } : {}),
    });
    return { mode, payload: rendered.payload };
  }
}

export const MAX_A2_PROOF_TTL_MS = 15 * 60 * 1000;

export class MaxLivingCardTransport implements LivingCardTransportPort {
  private readonly lastTextByMsgId = new Map<string, string>();
  private readonly answeredCallbackIds = new Set<string>();

  constructor(
    private readonly client: MaxBotApiClient,
    private readonly material: ConnectionSecretMaterial,
    private readonly resolveMaterial?: (() => ConnectionSecretMaterial) | undefined,
  ) {}

  private currentMaterial(): ConnectionSecretMaterial {
    return this.resolveMaterial?.() ?? this.material;
  }

  async send(input: {
    readonly connectionId: string;
    readonly chatAddress: string;
    readonly payload: unknown;
    readonly notify: boolean;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly platformMsgId: string }> {
    const accessToken = this.requireAccessToken();
    const base = input.payload as { readonly text: string; readonly format: 'markdown'; readonly attachments?: never };
    const payload = {
      ...base,
      notify: input.notify,
    };
    const sent = input.chatAddress.startsWith('user:')
      ? await this.client.sendUserMessage({
          connectionId: input.connectionId,
          accessToken,
          userId: input.chatAddress.slice('user:'.length),
          payload,
          signal: input.signal,
        })
      : await this.client.sendChatMessage({
          connectionId: input.connectionId,
          accessToken,
          chatId: input.chatAddress,
          payload,
          signal: input.signal,
        });
    this.rememberText(sent.messageId, payload.text);
    return { platformMsgId: sent.messageId };
  }

  async edit(input: {
    readonly platformMsgId: string;
    readonly payload: unknown;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const accessToken = this.requireAccessToken();
    const payload = input.payload as { readonly text: string; readonly format: 'markdown' };
    try {
      await this.client.editMessage({
        connectionId: this.material.connectionId,
        accessToken,
        messageId: input.platformMsgId,
        payload,
        signal: input.signal,
      });
      this.rememberText(input.platformMsgId, payload.text);
    } catch (error) {
      if (
        error instanceof MaxBotApiError
        && (error.code === 'NOT_FOUND' || error.httpStatus === 409 || error.httpStatus === 412)
      ) {
        throw new StaleLivingCardError('MESSAGE_NOT_FOUND');
      }
      throw error;
    }
  }

  async clearInlineKeyboard(input: {
    readonly platformMsgId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const accessToken = this.requireAccessToken();
    const preservedText = this.lastTextByMsgId.get(input.platformMsgId) ?? 'Сообщение обновлено ниже';
    try {
      await this.client.editMessage({
        connectionId: this.material.connectionId,
        accessToken,
        messageId: input.platformMsgId,
        payload: {
          text: preservedText,
          format: 'markdown',
          attachments: [],
        },
        signal: input.signal,
      });
      this.lastTextByMsgId.delete(input.platformMsgId);
    } catch (error) {
      if (error instanceof MaxBotApiError && error.code === 'NOT_FOUND') {
        this.lastTextByMsgId.delete(input.platformMsgId);
        return;
      }
      throw error;
    }
  }

  async removeReplyKeyboard(): Promise<void> {
    // В MAX нет Telegram ReplyKeyboardMarkup; снятие inline-кнопок уже выполнено в clearInlineKeyboard.
  }

  /**
   * Удаляет устаревшую карточку бота (`DELETE /messages?message_id=`).
   *
   * Раньше `REISSUE_WITH_CLEANUP` оставлял старое сообщение с текстом
   * «Сообщение обновлено ниже» — оно копилось в переписке с каждым перевыпуском.
   * Удаление оставляет ровно одну актуальную карточку.
   */
  async deleteCard(input: {
    readonly platformMsgId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    const accessToken = this.requireAccessToken();
    try {
      await this.client.deleteMessage({
        connectionId: this.material.connectionId,
        accessToken,
        messageId: input.platformMsgId,
        signal: input.signal,
      });
    } catch (error) {
      // Уже удалено или недоступно — карточка не наша забота, новая уже на месте.
      // 403 (`access.denied`) приходит как `PERMANENT` с `httpStatus: 403`.
      if (error instanceof MaxBotApiError
        && (error.code === 'NOT_FOUND' || error.httpStatus === 403 || error.httpStatus === 404)) {
        return;
      }
      throw error;
    } finally {
      this.lastTextByMsgId.delete(input.platformMsgId);
    }
  }

  async answer(input: {
    readonly actionToken: string;
    readonly text: string;
    readonly showAlert?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> {
    if (this.answeredCallbackIds.has(input.actionToken)) {
      return;
    }
    const accessToken = this.requireAccessToken();
    await this.client.answerCallback({
      connectionId: this.material.connectionId,
      accessToken,
      callbackId: input.actionToken,
      payload: { notification: input.text },
      signal: input.signal,
    });
    this.answeredCallbackIds.add(input.actionToken);
    if (this.answeredCallbackIds.size > 512) {
      const oldest = this.answeredCallbackIds.values().next().value;
      if (oldest !== undefined) {
        this.answeredCallbackIds.delete(oldest);
      }
    }
  }

  private rememberText(messageId: string, text: string): void {
    this.lastTextByMsgId.delete(messageId);
    this.lastTextByMsgId.set(messageId, text);
    if (this.lastTextByMsgId.size > 512) {
      const oldest = this.lastTextByMsgId.keys().next().value;
      if (oldest !== undefined) {
        this.lastTextByMsgId.delete(oldest);
      }
    }
  }

  private requireAccessToken(): string {
    const material = this.currentMaterial();
    if (!material.accessToken) {
      throw new MaxBotApiError('PERMANENT', null, null, 'MISSING_ACCESS_TOKEN');
    }
    return material.accessToken;
  }
}

// ---------------------------------------------------------------------------
// 2. Все 10 экранов `LivingCardScreenKind` в MAX (§5.3, D110–D114)
// ---------------------------------------------------------------------------

/** Лёгкая заглушка для `handleStaleAction` (фактический экран строится в `loadCurrentScreen`). */
const STALE_PLACEHOLDER_SCREEN: LivingCardScreen = {
  kind: 'MAIN_MENU',
  stateVersion: 1,
  title: 'FixLevelUp',
  summaryRows: [],
  sections: [],
  buttons: [],
};

function sanitizeDisplayName(raw: string | null | undefined): string | null {
  if (!raw) { return null; }
  let cleaned = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp !== 0x7f && (cp < 0x80 || cp > 0x9f) && (cp < 0xd800 || cp > 0xdfff)) {
      cleaned += ch;
    }
  }
  const normalized = cleaned.trim().normalize('NFC');
  let capped = '';
  for (const ch of normalized) {
    if (capped.length + ch.length > 200) { break; }
    capped += ch;
  }
  const trimmed = capped.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildMaxMainMenuScreen(input: {
  readonly stateVersion: number;
  readonly displayName?: string | null | undefined;
  readonly tokens: {
    readonly newRequest: string;
    readonly myRequests: string;
    readonly callbackInquiry: string;
    readonly help: string;
    readonly mainMenu?: string | undefined;
  };
  readonly needPhoneLinkHint?: 'A1_CLAIM' | 'A3_BIND' | 'PHONE_REQUIRED' | null | undefined;
  readonly miniappContactUrl?: string | undefined;
  readonly statusMessage?: string | undefined;
}): LivingCardScreen {
  const safeDisplayName = sanitizeDisplayName(input.displayName);
  const greeting: FormattedText = safeDisplayName
    ? [plain('Здравствуйте, '), userText(safeDisplayName), plain('! Сервис ремонта техники рядом.')]
    : 'Здравствуйте! Сервис ремонта бытовой техники FixLevelUp.';

  const subtitle: FormattedText = input.needPhoneLinkHint === 'A1_CLAIM'
    ? (input.statusMessage ?? 'Чтобы завершить привязку заявки с сайта, подтвердите ваш номер телефона в одно касание.')
    : input.needPhoneLinkHint === 'A3_BIND'
      ? (input.statusMessage ?? 'Чтобы подключить заявку, оформленную по телефону, подтвердите ваш номер в одно касание.')
      : input.needPhoneLinkHint === 'PHONE_REQUIRED'
        ? (input.statusMessage ?? 'Подтвердите номер телефона в одно касание, чтобы продолжить.')
        : (input.statusMessage ?? greeting);

  const buttons: LivingCardButton[][] = [];
  if (input.needPhoneLinkHint) {
    buttons.push([{ kind: 'REQUEST_CONTACT', label: '📱 Подтвердить номер телефона' }]);
    if (input.miniappContactUrl) {
      buttons.push([{ kind: 'MINI_APP_FILES', label: 'Открыть подтверждение в шторке', sheetUrl: input.miniappContactUrl }]);
    }
    buttons.push([{ kind: 'CALLBACK', label: '← В главное меню', actionToken: input.tokens.mainMenu ?? input.tokens.help, style: 'secondary' }]);
  } else {
    buttons.push([{ kind: 'CALLBACK', label: '🛠 Оформить заявку', actionToken: input.tokens.newRequest, style: 'success' }]);
    buttons.push([
      { kind: 'CALLBACK', label: '📋 Мои заявки', actionToken: input.tokens.myRequests, style: 'primary' },
      { kind: 'CALLBACK', label: '📞 Заказать звонок', actionToken: input.tokens.callbackInquiry, style: 'primary' },
    ]);
    buttons.push([{ kind: 'CALLBACK', label: 'ℹ️ Помощь', actionToken: input.tokens.help, style: 'secondary' }]);
  }

  return {
    kind: 'MAIN_MENU',
    title: 'FixLevelUp · Сервис ремонта',
    subtitle,
    summaryRows: [],
    sections: [],
    buttons,
    stateVersion: input.stateVersion,
  };
}

export function buildMaxCrossChannelConsentScreen(input: {
  readonly stateVersion: number;
  readonly allowToken: string;
  readonly localOnlyToken: string;
  readonly needsFreshContact?: boolean | undefined;
  readonly miniappContactUrl?: string | undefined;
}): LivingCardScreen {
  const buttons: LivingCardButton[][] = input.needsFreshContact
    ? [
        [{ kind: 'REQUEST_CONTACT', label: '📱 Подтвердить номер телефона' }],
        ...(input.miniappContactUrl
          ? [[{ kind: 'MINI_APP_FILES' as const, label: 'Открыть подтверждение в шторке', sheetUrl: input.miniappContactUrl }]]
          : []),
        [{ kind: 'CALLBACK', label: 'Оставить только в MAX', actionToken: input.localOnlyToken, style: 'primary' }],
      ]
    : [
        [{ kind: 'CALLBACK', label: '✅ Разрешить общую историю', actionToken: input.allowToken, style: 'success' }],
        [{ kind: 'CALLBACK', label: 'Оставить только в MAX', actionToken: input.localOnlyToken, style: 'primary' }],
      ];

  return {
    kind: 'CROSS_CHANNEL_CONSENT',
    title: 'Общая история заявок FixLevelUp',
    subtitle: input.needsFreshContact
      ? 'Чтобы связать заявки с сайта и других мессенджеров, подтвердите номер в одно касание. Либо оставьте историю только в MAX.'
      : 'Разрешить связать этот профиль MAX с вашими заявками на сайте и в других мессенджерах по номеру телефона? Отказ не мешает оформить заявку.',
    summaryRows: [],
    sections: [],
    buttons,
    stateVersion: input.stateVersion,
  };
}

export interface MaxIntakeCatalogOption {
  readonly id: string;
  readonly label: string;
  readonly isOther?: boolean | undefined;
  readonly categoryId?: string | null | undefined;
  readonly synonyms?: readonly string[] | undefined;
}

export interface MaxIntakeBuilderRenderInput {
  readonly state: IntakeBuilderDraftState;
  readonly stateVersion: number;
  readonly categories?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly brands?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly visibleBrands?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly faults?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly visibleFaults?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly districts?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly selectedDay?: 'TODAY' | 'TOMORROW' | 'OTHER' | undefined;
  readonly selectedSlot?: IntakeSlotCode | undefined;
  readonly cityTimeZone?: string | undefined;
  readonly estimatePreview?: EstimatePreviewResult | null | undefined;
  readonly slotSurcharges?: Readonly<Partial<Record<'EXPRESS' | 'MORNING' | 'DAY' | 'EVENING' | 'NIGHT', string>>> | undefined;
  readonly statusBanner?: string | undefined;
  readonly tokens: {
    readonly toggleOptional: string;
    readonly nextStep: string;
    readonly prevStep?: string | undefined;
    readonly submit?: string | undefined;
    readonly cancel: string;
    readonly otherBrand?: string | undefined;
    readonly otherFault?: string | undefined;
    readonly toggleNoCall?: string | undefined;
    readonly editStep1?: string | undefined;
    readonly editStep2?: string | undefined;
    readonly editStep3?: string | undefined;
    readonly dayAsap?: string | undefined;
    readonly dayToday?: string | undefined;
    readonly dayTomorrow?: string | undefined;
    readonly dayOther?: string | undefined;
    readonly slotMorning?: string | undefined;
    readonly slotDay?: string | undefined;
    readonly slotEvening?: string | undefined;
    readonly slotNight?: string | undefined;
    readonly detailModel?: string | undefined;
    readonly detailAge?: string | undefined;
    readonly detailErrorCode?: string | undefined;
    readonly detailDescription?: string | undefined;
    readonly detailApartment?: string | undefined;
    readonly detailDisplayName?: string | undefined;
  };
  readonly optionTokens?: Readonly<Record<string, string>> | undefined;
}

function findOptionLabel(options: readonly MaxIntakeCatalogOption[] | undefined, id: string | null): string | null {
  if (!id) { return null; }
  return options?.find((opt) => opt.id === id)?.label ?? id;
}

function inferSelectedSlot(
  selectedSlot: IntakeSlotCode | undefined,
  windows: readonly { readonly from: string; readonly to: string }[],
  timeZone = 'Europe/Moscow',
): IntakeSlotCode | undefined {
  if (selectedSlot) { return selectedSlot; }
  const first = windows[0];
  if (!first) { return undefined; }
  const fromMs = Date.parse(first.from);
  const toMs = Date.parse(first.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) { return undefined; }
  const durationHours = (toMs - fromMs) / 3_600_000;
  if (durationHours === 5) { return 'EVENING'; }
  if (durationHours === 8) { return 'NIGHT'; }
  if (durationHours === 6) {
    try {
      const hourStr = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(fromMs));
      const startHour = Number(hourStr);
      if (Number.isFinite(startHour)) {
        if (startHour < 11) { return 'MORNING'; }
        return 'DAY';
      }
    } catch {
      // Fallback ниже при невалидной таймзоне.
    }
  }
  return undefined;
}

function formatSelectedVisitSummary(
  state: IntakeBuilderDraftState,
  selectedSlot: IntakeSlotCode | undefined,
  slotSurcharges: MaxIntakeBuilderRenderInput['slotSurcharges'],
  timeZone?: string,
): string {
  if (state.visit.asSoonAsPossible) {
    return slotSurcharges?.EXPRESS
      ? `⚡ Как можно скорее (${slotSurcharges.EXPRESS})`
      : '⚡ Как можно скорее';
  }
  if (state.visit.windows.length < 1) {
    return 'выберите день и время ниже';
  }
  const resolvedSlot = inferSelectedSlot(selectedSlot, state.visit.windows, timeZone);
  if (resolvedSlot === 'EVENING') {
    const surcharge = slotSurcharges?.EVENING;
    return surcharge ? `🌆 Вечер (${surcharge})` : '🌆 Вечер';
  }
  if (resolvedSlot === 'NIGHT') {
    const surcharge = slotSurcharges?.NIGHT;
    return surcharge ? `🌙 Ночь (${surcharge})` : '🌙 Ночь';
  }
  if (resolvedSlot === 'MORNING') {
    const surcharge = slotSurcharges?.MORNING;
    return surcharge ? `Утро (${surcharge})` : 'Утро';
  }
  if (resolvedSlot === 'DAY') {
    const surcharge = slotSurcharges?.DAY;
    return surcharge ? `День (${surcharge})` : 'День';
  }
  return `выбрано окон: ${String(state.visit.windows.length)}`;
}

function tariffBadgesLine(preview: EstimatePreviewResult | null | undefined): string {
  if (!preview || preview.badges.length === 0) {
    return 'Обычный режим';
  }
  return preview.badges
    .map((badge) => (badge === 'EXPRESS' ? '⚡ ЭКСПРЕСС' : badge === 'EVENING' ? '🌆 ВЕЧЕР' : '🌙 НОЧЬ'))
    .join(' · ');
}

function formatEstimateRangeLine(preview: EstimatePreviewResult | null | undefined): string {
  if (!preview) {
    return ESTIMATE_NEUTRAL_TEXT;
  }
  if (!preview.available || preview.minMinor === null || preview.maxMinor === null) {
    return preview.label || ESTIMATE_NEUTRAL_TEXT;
  }
  return `${ESTIMATE_LABEL_PREFIX}: от ${formatRubMinor(preview.minMinor)} до ${formatRubMinor(preview.maxMinor)}`;
}

export function buildMaxIntakeBuilderScreen(input: MaxIntakeBuilderRenderInput): LivingCardScreen {
  const { state, tokens } = input;
  const optionTokens = input.optionTokens ?? {};
  const buttons: LivingCardButton[][] = [];
  const summaryRows: { readonly label: FormattedText; readonly value: FormattedText }[] = [];
  const sections: LivingCardSection[] = [];

  if (state.stepCode === 'CARD_1_APPLIANCE') {
    const categoryLabel = findOptionLabel(input.categories, state.appliance.categoryId);
    const brandLabel = state.appliance.brandId
      ? findOptionLabel(input.brands, state.appliance.brandId)
      : state.appliance.brandText;
    summaryRows.push(
      { label: 'Категория', value: categoryLabel ? [userText(categoryLabel)] : 'не выбрана' },
      { label: 'Бренд', value: brandLabel ? [userText(brandLabel)] : 'не выбран' },
    );
    if (state.detailsExpanded) {
      sections.push({
        title: 'Дополнительные детали',
        expandable: true,
        rows: [
          { label: 'Модель', value: state.appliance.modelText ? [userText(state.appliance.modelText)] : 'по желанию' },
          {
            label: 'Возраст (лет)',
            value: state.appliance.approximateAge !== null ? String(state.appliance.approximateAge) : 'по желанию',
          },
        ],
      });
    }
    const catRow: LivingCardButton[] = [];
    for (const cat of (input.categories ?? []).slice(0, 4)) {
      const tok = optionTokens[`cat:${cat.id}`];
      if (tok) {
        catRow.push({
          kind: 'CALLBACK',
          label: state.appliance.categoryId === cat.id ? `☑️ ${cat.label}` : cat.label,
          actionToken: tok,
          style: 'primary',
        });
      }
    }
    if (catRow.length > 0) { buttons.push(catRow); }

    const brandButtonsSource = input.visibleBrands ?? input.brands ?? [];
    const brandRow: LivingCardButton[] = [];
    for (const brand of brandButtonsSource.slice(0, 4)) {
      const tok = optionTokens[`brand:${brand.id}`];
      if (tok) {
        brandRow.push({
          kind: 'CALLBACK',
          label: state.appliance.brandId === brand.id ? `☑️ ${brand.label}` : brand.label,
          actionToken: tok,
          style: 'primary',
        });
      }
    }
    if (tokens.otherBrand) {
      brandRow.push({ kind: 'CALLBACK', label: 'Другой бренд', actionToken: tokens.otherBrand, style: 'secondary' });
    }
    if (brandRow.length > 0) { buttons.push(brandRow); }

    if (state.detailsExpanded) {
      const detailRow: LivingCardButton[] = [];
      if (tokens.detailModel) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Модель', actionToken: tokens.detailModel, style: 'secondary' });
      }
      if (tokens.detailAge) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Возраст', actionToken: tokens.detailAge, style: 'secondary' });
      }
      if (detailRow.length > 0) { buttons.push(detailRow); }
    }

    buttons.push([{ kind: 'CALLBACK', label: OPTIONAL_DETAILS_LABEL, actionToken: tokens.toggleOptional, style: 'secondary' }]);
    buttons.push([
      { kind: 'CALLBACK', label: 'Далее → Поломка', actionToken: tokens.nextStep, style: 'success' },
      { kind: 'CALLBACK', label: 'Отмена', actionToken: tokens.cancel, style: 'secondary' },
    ]);

    return {
      kind: 'INTAKE_BUILDER',
      title: 'Новая заявка · Шаг 1 из 3 · Техника',
      subtitle: input.statusBanner ?? 'Выберите технику и бренд — или напишите первые буквы бренда в чат для быстрого поиска.',
      summaryRows,
      sections,
      buttons,
      stateVersion: input.stateVersion,
    };
  }

  if (state.stepCode === 'CARD_2_FAULT') {
    const faultLabels = state.fault.faultIds.map((id) => findOptionLabel(input.faults, id) ?? id);
    const selectedFaults = faultLabels.length > 0
      ? faultLabels.join(', ')
      : (state.fault.otherDescription ?? 'не выбрана');
    summaryRows.push(
      { label: 'Поломка', value: [userText(selectedFaults)] },
      { label: 'Фото поломки', value: `📎 Фото (JPEG/PNG/WebP до 10 МБ): ${String(state.fault.photoCount)}` },
    );
    if (state.detailsExpanded) {
      sections.push({
        title: 'Дополнительные детали',
        expandable: true,
        rows: [
          { label: 'Код ошибки', value: state.fault.errorCode ? [userText(state.fault.errorCode)] : 'по желанию' },
          { label: 'Комментарий', value: state.fault.description ? [userText(state.fault.description)] : 'можно отправить фото JPEG/PNG/WebP в чат' },
        ],
      });
    }
    const faultButtonsSource = input.visibleFaults ?? input.faults ?? [];
    const faultRow: LivingCardButton[] = [];
    for (const fault of faultButtonsSource.slice(0, 4)) {
      const tok = optionTokens[`fault:${fault.id}`];
      if (tok) {
        const checked = state.fault.faultIds.includes(fault.id);
        faultRow.push({
          kind: 'CALLBACK',
          label: checked ? `☑️ ${fault.label}` : fault.label,
          actionToken: tok,
          style: 'primary',
        });
      }
    }
    if (faultRow.length > 0) { buttons.push(faultRow); }
    if (tokens.otherFault) {
      buttons.push([{ kind: 'CALLBACK', label: '✍️ Описать своими словами', actionToken: tokens.otherFault, style: 'secondary' }]);
    }
    if (state.detailsExpanded) {
      const detailRow: LivingCardButton[] = [];
      if (tokens.detailErrorCode) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Код ошибки', actionToken: tokens.detailErrorCode, style: 'secondary' });
      }
      if (tokens.detailDescription) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Комментарий', actionToken: tokens.detailDescription, style: 'secondary' });
      }
      if (detailRow.length > 0) { buttons.push(detailRow); }
    }
    buttons.push([{ kind: 'CALLBACK', label: OPTIONAL_DETAILS_LABEL, actionToken: tokens.toggleOptional, style: 'secondary' }]);
    buttons.push([
      ...(tokens.prevStep ? [{ kind: 'CALLBACK' as const, label: '← Техника', actionToken: tokens.prevStep, style: 'secondary' as const }] : []),
      { kind: 'CALLBACK', label: 'Далее → Адрес и время', actionToken: tokens.nextStep, style: 'success' },
    ]);

    return {
      kind: 'INTAKE_BUILDER',
      title: 'Новая заявка · Шаг 2 из 3 · Поломка',
      subtitle: input.statusBanner ?? 'Отметьте симптомы, напишите ключевое слово или прикрепите фото JPEG/PNG/WebP в чат.',
      summaryRows,
      sections,
      buttons,
      stateVersion: input.stateVersion,
    };
  }

  if (state.stepCode === 'CARD_3_VISIT') {
    const addressText = state.visit.street && state.visit.building
      ? `${state.visit.street}, д. ${state.visit.building}`
      : 'напишите улицу и дом в чат';
    const windowSummary = formatSelectedVisitSummary(state, input.selectedSlot, input.slotSurcharges, input.cityTimeZone);

    summaryRows.push(
      { label: 'Адрес', value: [userText(addressText)] },
      { label: 'Время визита', value: [userText(windowSummary)] },
    );
    if (state.detailsExpanded) {
      const districtLabel = findOptionLabel(input.districts, state.visit.districtId);
      sections.push({
        title: 'Дополнительные детали',
        expandable: true,
        rows: [
          ...(districtLabel ? [{ label: 'Район', value: [userText(districtLabel)] as FormattedText }] : []),
          { label: 'Квартира / подъезд', value: [userText([state.visit.apartment, state.visit.entrance].filter(Boolean).join(', ') || 'по желанию')] },
          { label: 'Имя', value: state.visit.displayName ? [userText(state.visit.displayName)] : 'по желанию' },
          { label: 'Связь', value: state.visit.noCall ? '🔕 Не звонить (связь в чате)' : 'Можно звонить для согласования' },
        ],
      });
    }
    const dayRow: LivingCardButton[] = [];
    if (tokens.dayAsap) {
      dayRow.push({
        kind: 'CALLBACK',
        label: state.visit.asSoonAsPossible ? '☑️ ⚡ Как можно скорее' : '⚡ Как можно скорее',
        actionToken: tokens.dayAsap,
        style: 'primary',
      });
    }
    if (tokens.dayToday) {
      dayRow.push({
        kind: 'CALLBACK',
        label: !state.visit.asSoonAsPossible && input.selectedDay === 'TODAY' ? '☑️ Сегодня' : 'Сегодня',
        actionToken: tokens.dayToday,
        style: 'primary',
      });
    }
    if (tokens.dayTomorrow) {
      dayRow.push({
        kind: 'CALLBACK',
        label: !state.visit.asSoonAsPossible && input.selectedDay === 'TOMORROW' ? '☑️ Завтра' : 'Завтра',
        actionToken: tokens.dayTomorrow,
        style: 'primary',
      });
    }
    if (tokens.dayOther) {
      dayRow.push({
        kind: 'CALLBACK',
        label: !state.visit.asSoonAsPossible && input.selectedDay === 'OTHER' ? '☑️ Другой день' : 'Другой день',
        actionToken: tokens.dayOther,
        style: 'secondary',
      });
    }
    if (dayRow.length > 0) { buttons.push(dayRow); }

    const slotRow: LivingCardButton[] = [];
    if (tokens.slotMorning) { slotRow.push({ kind: 'CALLBACK', label: 'Утро', actionToken: tokens.slotMorning, style: 'primary' }); }
    if (tokens.slotDay) { slotRow.push({ kind: 'CALLBACK', label: 'День', actionToken: tokens.slotDay, style: 'primary' }); }
    if (tokens.slotEvening) {
      const suffix = input.slotSurcharges?.EVENING ? ` (${input.slotSurcharges.EVENING})` : '';
      slotRow.push({ kind: 'CALLBACK', label: `🌆 Вечер${suffix}`, actionToken: tokens.slotEvening, style: 'primary' });
    }
    if (tokens.slotNight) {
      const suffix = input.slotSurcharges?.NIGHT ? ` (${input.slotSurcharges.NIGHT})` : '';
      slotRow.push({ kind: 'CALLBACK', label: `🌙 Ночь${suffix}`, actionToken: tokens.slotNight, style: 'primary' });
    }
    if (slotRow.length > 0) { buttons.push(slotRow); }

    if (state.detailsExpanded) {
      const districtRow: LivingCardButton[] = [];
      for (const dist of (input.districts ?? []).slice(0, 4)) {
        const tok = optionTokens[`district:${dist.id}`];
        if (tok) {
          districtRow.push({
            kind: 'CALLBACK',
            label: state.visit.districtId === dist.id ? `☑️ ${dist.label}` : dist.label,
            actionToken: tok,
            style: 'primary',
          });
        }
      }
      if (districtRow.length > 0) { buttons.push(districtRow); }

      const detailRow: LivingCardButton[] = [];
      if (tokens.detailApartment) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Квартира', actionToken: tokens.detailApartment, style: 'secondary' });
      }
      if (tokens.detailDisplayName) {
        detailRow.push({ kind: 'CALLBACK', label: '✏️ Имя', actionToken: tokens.detailDisplayName, style: 'secondary' });
      }
      if (detailRow.length > 0) { buttons.push(detailRow); }
    }

    const optRow: LivingCardButton[] = [
      { kind: 'CALLBACK', label: OPTIONAL_DETAILS_LABEL, actionToken: tokens.toggleOptional, style: 'secondary' },
    ];
    if (tokens.toggleNoCall) {
      optRow.push({
        kind: 'CALLBACK',
        label: state.visit.noCall ? '☑️ 🔕 Не звонить' : '🔕 Не звонить',
        actionToken: tokens.toggleNoCall,
        style: 'secondary',
      });
    }
    buttons.push(optRow);
    buttons.push([
      ...(tokens.prevStep ? [{ kind: 'CALLBACK' as const, label: '← Поломка', actionToken: tokens.prevStep, style: 'secondary' as const }] : []),
      { kind: 'CALLBACK', label: 'Проверить заявку →', actionToken: tokens.nextStep, style: 'success' },
    ]);

    return {
      kind: 'INTAKE_BUILDER',
      title: 'Новая заявка · Шаг 3 из 3 · Адрес и визит',
      subtitle: input.statusBanner ?? 'Укажите улицу и дом в чате и выберите удобный интервал визита.',
      summaryRows,
      sections,
      buttons,
      stateVersion: input.stateVersion,
    };
  }

  // CARD_4_PREVIEW
  const categoryLabel = findOptionLabel(input.categories, state.appliance.categoryId);
  const brandLabel = state.appliance.brandId
    ? findOptionLabel(input.brands, state.appliance.brandId)
    : state.appliance.brandText;
  const applianceLine = [categoryLabel, brandLabel, state.appliance.modelText].filter(Boolean).join(' · ') || 'техника';
  const previewFaultLabels = state.fault.faultIds.map((id) => findOptionLabel(input.faults, id) ?? id);
  const faultLine = [previewFaultLabels.join(', '), state.fault.otherDescription].filter(Boolean).join(' · ') || 'описано';
  const addressLine = [state.visit.street, state.visit.building, state.visit.apartment].filter(Boolean).join(', ');
  summaryRows.push(
    { label: 'Техника', value: [userText(applianceLine)] },
    { label: 'Поломка', value: [userText(faultLine)] },
    { label: 'Адрес', value: [userText(addressLine || 'указан')] },
    { label: 'Тариф и плашки', value: tariffBadgesLine(input.estimatePreview) },
    { label: 'Стоимость', value: formatEstimateRangeLine(input.estimatePreview) },
  );
  if (input.estimatePreview?.disclaimer) {
    summaryRows.push({ label: 'Примечание', value: [userText(input.estimatePreview.disclaimer)] });
  }

  const editRow: LivingCardButton[] = [];
  if (tokens.editStep1) { editRow.push({ kind: 'CALLBACK', label: '✏️ Техника', actionToken: tokens.editStep1, style: 'secondary' }); }
  if (tokens.editStep2) { editRow.push({ kind: 'CALLBACK', label: '✏️ Поломка', actionToken: tokens.editStep2, style: 'secondary' }); }
  if (tokens.editStep3) { editRow.push({ kind: 'CALLBACK', label: '✏️ Адрес/время', actionToken: tokens.editStep3, style: 'secondary' }); }
  if (editRow.length > 0) { buttons.push(editRow); }

  buttons.push([
    { kind: 'CALLBACK', label: '✅ Отправить заявку', actionToken: tokens.submit ?? tokens.nextStep, style: 'success' },
    { kind: 'CALLBACK', label: 'Отмена', actionToken: tokens.cancel, style: 'secondary' },
  ]);

  return {
    kind: 'INTAKE_BUILDER',
    title: 'Проверка заявки',
    subtitle: input.statusBanner ?? 'Проверьте детали перед отправкой. Отправляя заявку, вы подтверждаете согласие на обработку данных.',
    summaryRows,
    sections,
    buttons,
    stateVersion: input.stateVersion,
  };
}

export interface MaxRequestListItem {
  readonly requestId: string;
  readonly publicNumber: string;
  readonly applianceLabel: string;
  readonly statusLabel: string;
  readonly isWaitingClient: boolean;
  readonly openToken: string;
}

export function buildMaxRequestListScreen(input: {
  readonly stateVersion: number;
  readonly items: readonly MaxRequestListItem[];
  readonly page: number;
  readonly totalPages: number;
  readonly prevPageToken?: string | undefined;
  readonly nextPageToken?: string | undefined;
  readonly mainMenuToken: string;
}): LivingCardScreen {
  const pageItems = input.items.slice(0, 4);
  const summaryRows = pageItems.map((item) => ({
    label: [bold(item.publicNumber)],
    value: [
      plain(item.isWaitingClient ? '🟡 ' : '🟢 '),
      userText(`${item.applianceLabel} · ${item.statusLabel}`),
    ],
  }));

  const buttons: LivingCardButton[][] = [];
  for (const item of pageItems) {
    buttons.push([{ kind: 'CALLBACK', label: `Открыть ${item.publicNumber}`, actionToken: item.openToken, style: 'primary' }]);
  }
  const navRow: LivingCardButton[] = [];
  if (input.prevPageToken) {
    navRow.push({ kind: 'CALLBACK', label: '← Назад', actionToken: input.prevPageToken, style: 'secondary' });
  }
  if (input.nextPageToken) {
    navRow.push({ kind: 'CALLBACK', label: 'Вперёд →', actionToken: input.nextPageToken, style: 'secondary' });
  }
  navRow.push({ kind: 'CALLBACK', label: '← В меню', actionToken: input.mainMenuToken, style: 'secondary' });
  buttons.push(navRow);

  return {
    kind: 'REQUEST_LIST',
    title: `Мои заявки · стр. ${String(input.page)} из ${String(Math.max(1, input.totalPages))}`,
    subtitle: pageItems.length === 0 ? 'Активных заявок пока нет.' : 'Выберите заявку для просмотра деталей и фото.',
    summaryRows,
    sections: [],
    buttons,
    stateVersion: input.stateVersion,
  };
}

export type MaxDetailSubView =
  | 'CARD'
  | 'VISIBILITY_E4'
  | 'GROUP_04A'
  | 'REMOVE_MEMBER_CONFIRM'
  | 'LEAVE_GROUP_CONFIRM';

const CLIENT_STATUS_LABELS: Readonly<Record<ClientProjection['clientStatus'], string>> = Object.freeze({
  ACCEPTED: 'Принята',
  UNDER_REVIEW: 'На проверке',
  IN_PROGRESS: 'В работе',
  CLOSED: 'Завершена',
  CANCELLED: 'Отменена',
  UNKNOWN: 'Уточняется',
});

function formatVisitWindowRange(win: { readonly from: string; readonly to: string }): string | null {
  const fromMs = Date.parse(win.from);
  const toMs = Date.parse(win.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) { return null; }
  const fmtDate = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'UTC' });
  const fmtTime = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
  return `${fmtDate.format(new Date(fromMs))} ${fmtTime.format(new Date(fromMs))}–${fmtTime.format(new Date(toMs))} UTC`;
}

export function buildMaxRequestDetailScreen(input: {
  readonly stateVersion: number;
  readonly projection: ClientProjection;
  readonly activeTab: 'OVERVIEW' | 'DETAILS';
  readonly subView?: MaxDetailSubView | undefined;
  readonly visibility?: VisibilitySettings | undefined;
  readonly inviteCode?: string | null | undefined;
  readonly statusMessage?: string | undefined;
  readonly members?: readonly { readonly membershipId: string; readonly label: string }[] | undefined;
  readonly pendingInvitations?: readonly { readonly invitationId: string; readonly label: string }[] | undefined;
  readonly canLeaveGroup?: boolean | undefined;
  readonly pendingRemovalMemberLabel?: string | undefined;
  readonly filesSheetUrl?: string | null | undefined;
  readonly tokens: {
    readonly overviewTab: string;
    readonly detailsTab: string;
    readonly messageForm: string;
    readonly groupAccess: string;
    readonly visibilityE4?: string | undefined;
    readonly backToList: string;
    readonly backToCard?: string | undefined;
    readonly issueInvite?: string | undefined;
    readonly revokeInviteTokens?: Readonly<Record<string, string>> | undefined;
    readonly leaveGroup?: string | undefined;
    readonly confirmLeaveGroup?: string | undefined;
    readonly confirmRemoveMember?: string | undefined;
    readonly removeMemberTokens?: Readonly<Record<string, string>> | undefined;
    readonly toggleVisibility?: Readonly<Record<
      'addressVisible' | 'contactsVisible' | 'filesVisible' | 'messagesVisible' | 'manageAllowed' | 'notifyOthers',
      string
    >> | undefined;
  };
}): LivingCardScreen {
  const { projection, tokens } = input;
  const subView = input.subView ?? 'CARD';

  if (subView === 'VISIBILITY_E4' && input.visibility && tokens.toggleVisibility) {
    const v = input.visibility;
    const t = tokens.toggleVisibility;
    const flag = (on: boolean, label: string): string => (on ? `☑️ ${label}` : `⬜ ${label}`);
    // Сетка 2 столбца × 3 ряда ровно по 6 каноническим полям VisibilitySettings (§5.3 п.5).
    const buttons: LivingCardButton[][] = [
      [
        { kind: 'CALLBACK', label: flag(v.addressVisible, 'Адрес'), actionToken: t.addressVisible, style: 'primary' },
        { kind: 'CALLBACK', label: flag(v.contactsVisible, 'Контакты'), actionToken: t.contactsVisible, style: 'primary' },
      ],
      [
        { kind: 'CALLBACK', label: flag(v.filesVisible, 'Фото и файлы'), actionToken: t.filesVisible, style: 'primary' },
        { kind: 'CALLBACK', label: flag(v.messagesVisible, 'Переписка'), actionToken: t.messagesVisible, style: 'primary' },
      ],
      [
        { kind: 'CALLBACK', label: flag(v.manageAllowed, 'Управление заявкой'), actionToken: t.manageAllowed, style: 'primary' },
        { kind: 'CALLBACK', label: flag(v.notifyOthers, 'Уведомления участникам'), actionToken: t.notifyOthers, style: 'primary' },
      ],
      [
        { kind: 'CALLBACK', label: '← К заявке', actionToken: tokens.backToCard ?? tokens.overviewTab, style: 'secondary' },
      ],
    ];
    return {
      kind: 'REQUEST_DETAIL',
      title: `Доступ к заявке ${projection.publicNumber}`,
      subtitle: 'Настройте, какие разделы видят участники вашей группы.',
      summaryRows: [],
      sections: [],
      buttons,
      stateVersion: input.stateVersion,
    };
  }

  if (subView === 'REMOVE_MEMBER_CONFIRM' && tokens.confirmRemoveMember) {
    return {
      kind: 'REQUEST_DETAIL',
      title: `Исключение из группы · ${projection.publicNumber}`,
      subtitle: [
        plain('Участник '),
        userText(input.pendingRemovalMemberLabel?.trim() || 'участник'),
        plain(' потеряет доступ к истории и фото заявки.'),
      ],
      summaryRows: [],
      sections: [],
      buttons: [
        [{ kind: 'CALLBACK', label: 'Удалить из группы', actionToken: tokens.confirmRemoveMember, style: 'danger' }],
        [{ kind: 'CALLBACK', label: '← К заявке', actionToken: tokens.backToCard ?? tokens.overviewTab, style: 'secondary' }],
      ],
      stateVersion: input.stateVersion,
    };
  }

  if (subView === 'LEAVE_GROUP_CONFIRM' && tokens.confirmLeaveGroup) {
    return {
      kind: 'REQUEST_DETAIL',
      title: `Выход из группы · ${projection.publicNumber}`,
      subtitle: 'Вы потеряете доступ к общим заявкам этой группы. Подтвердите выход.',
      summaryRows: [],
      sections: [],
      buttons: [
        [{ kind: 'CALLBACK', label: 'Выйти из группы', actionToken: tokens.confirmLeaveGroup, style: 'danger' }],
        [{ kind: 'CALLBACK', label: '← К заявке', actionToken: tokens.backToCard ?? tokens.overviewTab, style: 'secondary' }],
      ],
      stateVersion: input.stateVersion,
    };
  }

  if (subView === 'GROUP_04A') {
    const buttons: LivingCardButton[][] = [];
    if (input.inviteCode) {
      buttons.push([{ kind: 'COPY_TEXT', label: 'Код приглашения', copyText: input.inviteCode }]);
    }
    if (tokens.issueInvite) {
      buttons.push([{ kind: 'CALLBACK', label: '🎟 Выпустить приглашение', actionToken: tokens.issueInvite, style: 'success' }]);
    }
    if (tokens.removeMemberTokens) {
      for (const member of (input.members ?? []).slice(0, 6)) {
        const removeTok = tokens.removeMemberTokens[member.membershipId];
        if (removeTok) {
          buttons.push([{ kind: 'CALLBACK', label: `🗑 Удалить ${member.label}`, actionToken: removeTok, style: 'primary' }]);
        }
      }
    }
    if (tokens.revokeInviteTokens) {
      for (const inv of (input.pendingInvitations ?? []).slice(0, 4)) {
        const revokeTok = tokens.revokeInviteTokens[inv.invitationId];
        if (revokeTok) {
          buttons.push([{ kind: 'CALLBACK', label: `↩ Отозвать приглашение (${inv.label})`, actionToken: revokeTok, style: 'secondary' }]);
        }
      }
    }
    if (input.canLeaveGroup && tokens.leaveGroup) {
      buttons.push([{ kind: 'CALLBACK', label: '🚪 Выйти из группы', actionToken: tokens.leaveGroup, style: 'primary' }]);
    }
    if (tokens.visibilityE4) {
      buttons.push([{ kind: 'CALLBACK', label: '👁 Видимость разделов', actionToken: tokens.visibilityE4, style: 'primary' }]);
    }
    buttons.push([{ kind: 'CALLBACK', label: '← К заявке', actionToken: tokens.backToCard ?? tokens.overviewTab, style: 'secondary' }]);

    const memberRows = (input.members ?? []).map((member) => ({
      label: 'Участник',
      value: [userText(member.label.trim() || 'участник')] as FormattedText,
    }));

    return {
      kind: 'REQUEST_DETAIL',
      title: `Группа доступа · ${projection.publicNumber}`,
      subtitle: input.statusMessage ?? 'Передайте приглашение близким или настройте видимость разделов.',
      summaryRows: memberRows,
      sections: [],
      buttons,
      stateVersion: input.stateVersion,
    };
  }

  const statusLabel = CLIENT_STATUS_LABELS[projection.clientStatus];
  const equipmentLabel = projection.equipment.type?.trim() || projection.type.trim() || 'Техника';
  const overviewRows: { readonly label: FormattedText; readonly value: FormattedText }[] = [
    { label: 'Статус', value: [userText(statusLabel)] },
    { label: 'Техника', value: [userText(equipmentLabel)] },
  ];
  const desiredTime = projection.desiredTime as ClientProjection['desiredTime'] | undefined;
  const visitWindows = desiredTime?.windows ?? [];
  const nearestWindow = visitWindows.length > 0
    ? [...visitWindows].sort((a, b) => Date.parse(a.from) - Date.parse(b.from))[0]
    : undefined;
  const nearestLabel = nearestWindow ? formatVisitWindowRange(nearestWindow) : null;
  if (nearestLabel) {
    overviewRows.push({ label: 'Ближайший визит', value: [userText(nearestLabel)] });
  } else if (desiredTime?.urgency) {
    overviewRows.push({ label: 'Визит', value: [userText(desiredTime.urgency)] });
  }
  const detailsRows = [
    { label: 'Адрес', value: [userText(projection.address.line?.trim() || 'скрыт настройками доступа')] },
    { label: 'Сообщений', value: String(projection.messages?.length ?? 0) },
  ];

  const buttons: LivingCardButton[][] = [
    [
      { kind: 'CALLBACK', label: input.activeTab === 'OVERVIEW' ? '• Обзор' : 'Обзор', actionToken: tokens.overviewTab, style: 'primary' },
      { kind: 'CALLBACK', label: input.activeTab === 'DETAILS' ? '• Подробности' : 'Подробности', actionToken: tokens.detailsTab, style: 'primary' },
    ],
  ];
  const fileCount = projection.files?.length ?? 0;
  if (input.filesSheetUrl && fileCount > 0) {
    buttons.push([{ kind: 'MINI_APP_FILES', label: `📎 Фотографии заявки (${String(fileCount)})`, sheetUrl: input.filesSheetUrl }]);
  }
  buttons.push([
    { kind: 'CALLBACK', label: '💬 Написать по заявке', actionToken: tokens.messageForm, style: 'primary' },
    { kind: 'CALLBACK', label: '👥 Доступ и группа', actionToken: tokens.groupAccess, style: 'primary' },
  ]);
  buttons.push([{ kind: 'CALLBACK', label: '← К списку заявок', actionToken: tokens.backToList, style: 'secondary' }]);

  return {
    kind: 'REQUEST_DETAIL',
    title: `Заявка ${projection.publicNumber}`,
    activeTab: input.activeTab,
    summaryRows: input.activeTab === 'OVERVIEW' ? overviewRows : detailsRows,
    sections: [],
    buttons,
    stateVersion: input.stateVersion,
  };
}

export function buildMaxInquiryFormScreen(input: {
  readonly stateVersion: number;
  readonly mode: 'REQUEST_MESSAGE' | 'CALLBACK_REQUEST';
  readonly publicNumber?: string | undefined;
  readonly backToken: string;
  readonly sentNotice?: string | undefined;
}): LivingCardScreen {
  const title = input.mode === 'REQUEST_MESSAGE'
    ? `Сообщение по заявке ${input.publicNumber ?? ''}`.trim()
    : 'Обратный звонок и вопрос';
  return {
    kind: 'INQUIRY_FORM',
    title,
    subtitle: input.sentNotice ?? 'Напишите ваше сообщение прямо в чат — мы передадим его менеджеру.',
    summaryRows: [],
    sections: [],
    buttons: [[{ kind: 'CALLBACK', label: '← Назад', actionToken: input.backToken, style: 'secondary' }]],
    stateVersion: input.stateVersion,
  };
}

export function buildMaxNumberPromptScreen(input: {
  readonly stateVersion: number;
  readonly maskedNumber: string;
  readonly dismissToken: string;
  readonly mainMenuToken: string;
  readonly miniappContactUrl?: string | undefined;
  readonly maxNewProfileHint?: boolean | undefined;
}): LivingCardScreen {
  if (input.maxNewProfileHint) {
    return {
      kind: 'NUMBER_PROMPT',
      title: 'Профиль MAX привязан к прежнему номеру',
      subtitle: 'В этом профиле MAX закреплён прежний номер телефона. Чтобы работать с заявками по новому номеру, просто напишите нашему боту со своего нового аккаунта MAX — история подключится безопасно.',
      summaryRows: [],
      sections: [],
      buttons: [[{ kind: 'CALLBACK', label: '← В главное меню', actionToken: input.mainMenuToken, style: 'success' }]],
      stateVersion: input.stateVersion,
    };
  }
  const buttons: LivingCardButton[][] = [
    [{ kind: 'REQUEST_CONTACT', label: '📱 Подтвердить номер телефона' }],
    ...(input.miniappContactUrl
      ? [[{ kind: 'MINI_APP_FILES' as const, label: 'Открыть подтверждение в шторке', sheetUrl: input.miniappContactUrl }]]
      : []),
    [{ kind: 'CALLBACK', label: 'Напомнить позже', actionToken: input.dismissToken, style: 'secondary' }],
  ];
  return {
    kind: 'NUMBER_PROMPT',
    title: 'Проверка актуальности номера',
    subtitle: [
      plain('Мы заметили обновление номера '),
      code(input.maskedNumber),
      plain('. Подтвердите, что этим профилем MAX по-прежнему пользуетесь вы.'),
    ],
    summaryRows: [],
    sections: [],
    buttons,
    stateVersion: input.stateVersion,
  };
}

export function buildMaxMaintenanceStubScreen(input: {
  readonly stateVersion: number;
  readonly webPublicOrigin: string;
  readonly retryToken: string;
}): LivingCardScreen {
  const cleanOrigin = input.webPublicOrigin.replace(/\/$/u, '');
  return {
    kind: 'MAINTENANCE_STUB',
    title: 'FixLevelUp · Техническое обслуживание',
    subtitle: 'Бот в MAX сейчас обновляется. Вы можете оформить заявку или проверить статус на сайте FixLevelUp.',
    summaryRows: [],
    sections: [],
    buttons: [
      [{ kind: 'OPEN_LINK', label: '🌐 Выбрать удобный способ связи', url: `${cleanOrigin}/channels` }],
      [{ kind: 'CALLBACK', label: '🔄 Проверить доступность', actionToken: input.retryToken, style: 'secondary' }],
    ],
    stateVersion: input.stateVersion,
  };
}

export function buildMaxHelpScreen(input: {
  readonly stateVersion: number;
  readonly webPublicOrigin: string;
  readonly mainMenuToken: string;
}): LivingCardScreen {
  const cleanOrigin = input.webPublicOrigin.replace(/\/$/u, '');
  return {
    kind: 'HELP',
    title: 'Помощь и частые вопросы',
    subtitle: 'Оформите заявку за минуту, загружайте фото в безопасную шторку и управляйте доступом близких.',
    summaryRows: [
      { label: 'Фотографии 04c', value: 'Только JPEG, PNG и WebP до 10 МБ; просмотр в шторке MAX' },
      { label: 'Смена номера', value: 'Напишите боту со своего нового профиля MAX' },
    ],
    sections: [],
    buttons: [
      [{ kind: 'OPEN_LINK', label: '🌐 Способы связи на сайте', url: `${cleanOrigin}/channels` }],
      [{ kind: 'CALLBACK', label: '← В главное меню', actionToken: input.mainMenuToken, style: 'success' }],
    ],
    stateVersion: input.stateVersion,
  };
}

export function buildMaxD105NoticeScreen(input: {
  readonly stateVersion: number;
  readonly mainMenuToken: string;
}): LivingCardScreen {
  return {
    kind: 'D105_NOTICE',
    title: 'Локальный режим MAX',
    subtitle: 'Этот экран зарезервирован; в MAX доступно подтверждение номера в одно касание.',
    summaryRows: [],
    sections: [],
    buttons: [[{ kind: 'CALLBACK', label: '← В главное меню', actionToken: input.mainMenuToken, style: 'primary' }]],
    stateVersion: input.stateVersion,
  };
}

// ---------------------------------------------------------------------------
// 3. Оркестратор диалога MaxConversationService (А1/А2/А3, MAX-01, MAX-02, 04c)
// ---------------------------------------------------------------------------

export interface MaxOpenDraftInput {
  readonly context: P07ChannelContext;
  readonly proof: P07ChannelProof;
  readonly idempotencyKey: string;
}

export interface MaxUploadPhotoInput {
  readonly context: P07ChannelContext;
  readonly draftId: string;
  readonly attachment: DownloadedAttachment;
  readonly idempotencyKey: string;
}

export interface MaxClaimLinkWithPoolInput {
  readonly context: P07ChannelContext;
  readonly proof: P07ChannelProof;
  readonly linkId: string;
  readonly token: string;
  readonly idempotencyKey: string;
}

export interface MaxAttachmentPipelinePort {
  openDraft(client: PoolClient, input: MaxOpenDraftInput): Promise<{ readonly draftId: string }>;
  openDraftWithPool?:
    | ((pool: Pick<Pool, 'connect'>, input: MaxOpenDraftInput) => Promise<{ readonly draftId: string }>)
    | ((input: MaxOpenDraftInput) => Promise<{ readonly draftId: string }>)
    | undefined;
  uploadPhoto(client: PoolClient, input: MaxUploadPhotoInput): Promise<{
    readonly intentId: string;
    readonly published: boolean;
    readonly rejected: boolean;
  }>;
  uploadPhotoWithPool?:
    | ((pool: Pick<Pool, 'connect'>, input: MaxUploadPhotoInput) => Promise<{
        readonly intentId: string;
        readonly published: boolean;
        readonly rejected: boolean;
      }>)
    | ((input: MaxUploadPhotoInput) => Promise<{
        readonly intentId: string;
        readonly published: boolean;
        readonly rejected: boolean;
      }>)
    | undefined;
  listReadyIntentIds?(client: PoolClient, draftId: string): Promise<readonly string[]>;
}

export interface MaxIdentityIntegrationPort {
  resolveLinkByToken(client: PoolClient, token: string): Promise<{ readonly linkId: string; readonly token: string } | null>;
  resolvePhoneLinkByToken(client: PoolClient, token: string): Promise<{ readonly invitationId: string; readonly ifMatch: string; readonly token: string } | null>;
  claimLink(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly linkId: string;
    readonly token: string;
  }): Promise<void>;
  claimLinkWithPool?:
    | ((pool: Pick<Pool, 'connect'>, input: MaxClaimLinkWithPoolInput) => Promise<void>)
    | ((input: MaxClaimLinkWithPoolInput) => Promise<void>)
    | undefined;
  continueHistory(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly proof?: P07ChannelProof | undefined;
  }): Promise<{
    readonly endpointId: string | null;
    readonly bindingId: string | null;
    readonly bindingVersion: number | null;
    readonly crossChannelMode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY' | null;
  }>;
  changeCrossChannelConsent(client: PoolClient, input: {
    readonly action: 'GIVEN' | 'DECLINED';
    readonly context: P07ChannelContext;
    readonly proof?: P07ChannelProof | undefined;
    readonly expectedBindingVersion: number;
    readonly idempotencyKey: string;
  }): Promise<void>;
  confirmNumberPrompt(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly promptId: string;
    readonly proof: P07ChannelProof;
    readonly idempotencyKey: string;
  }): Promise<{
    readonly promptId: string;
    readonly state: 'CONFIRMED' | 'DISMISSED';
    readonly replaced: boolean;
    readonly replayed: boolean;
    readonly maxNewProfileHint?: boolean | undefined;
  }>;
  submitRequest(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly draftId: string | null;
    readonly attachmentIntentIds?: readonly string[] | undefined;
    readonly form: ReturnType<typeof toChannelSubmission>['form'];
    readonly idempotencyKey: string;
  }): Promise<{ readonly publicNumber: string; readonly requestId?: string | undefined }>;
  bindPhoneLink?(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly invitationId: string;
    readonly token: string;
    readonly ifMatch: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly publicNumber: string }>;
  bindPhoneLinkWithPool?(input: {
    readonly context: P07ChannelContext;
    readonly proof: P07ChannelProof;
    readonly invitationId: string;
    readonly token: string;
    readonly ifMatch: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly publicNumber: string }>;
  evaluateNumberPrompt?(client: PoolClient, context: P07ChannelContext): Promise<{
    readonly promptId: string;
    readonly maskedNumber: string;
  } | null>;
  dismissNumberPrompt?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly promptId: string;
  }): Promise<void>;
  listRequests?(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly page: number;
    readonly pageSize: number;
  }): Promise<{
    readonly items: readonly {
      readonly requestId: string;
      readonly publicNumber: string;
      readonly applianceLabel: string;
      readonly statusLabel: string;
      readonly isWaitingClient: boolean;
    }[];
    readonly totalPages: number;
  }>;
  readRequestDetail?(client: PoolClient, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
  }): Promise<{
    readonly projection: ClientProjection;
    readonly visibility?: VisibilitySettings | undefined;
    readonly members?: readonly { readonly membershipId: string; readonly label: string }[] | undefined;
    readonly pendingInvitations?: readonly { readonly invitationId: string; readonly label: string }[] | undefined;
    readonly canLeaveGroup?: boolean | undefined;
  } | null>;
  toggleVisibility?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly field: keyof VisibilitySettings;
  }): Promise<VisibilitySettings>;
  issueGroupInvite?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly targetNumber?: string | undefined;
    readonly idempotencyKey: string;
  }): Promise<{ readonly inviteCode: string }>;
  revokeGroupInvite?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly invitationId: string;
    readonly idempotencyKey: string;
  }): Promise<void>;
  removeGroupMember?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly memberId: string;
    readonly idempotencyKey: string;
  }): Promise<void>;
  leaveGroup?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string;
    readonly idempotencyKey: string;
  }): Promise<void>;
  sendInquiryMessage?(pool: Pick<Pool, 'connect'>, input: {
    readonly context: P07ChannelContext;
    readonly requestId: string | null;
    readonly text: string;
    readonly idempotencyKey: string;
  }): Promise<void>;
}

export interface MaxWizardCatalogConfig {
  readonly cityId?: string | undefined;
  readonly categories?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly brands?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly faults?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly districts?: readonly MaxIntakeCatalogOption[] | undefined;
  readonly timezone?: string | undefined;
  readonly slotSurcharges?: MaxIntakeBuilderRenderInput['slotSurcharges'] | undefined;
}

export interface MaxConversationServiceDeps {
  readonly pool: Pick<Pool, 'connect'>;
  readonly material: ConnectionSecretMaterial;
  readonly config?: Partial<MaxAdapterConfig> | undefined;
  readonly client: MaxBotApiClient;
  readonly cardStore: LivingCardStateStore;
  readonly uiActions: UiActionStore;
  readonly inboxRepo: MaxInboxRepository;
  readonly builderStore: IntakeBuilderStore;
  readonly admitProof: (client: PoolClient, input: {
    readonly connectionId: string;
    readonly externalEventId: string;
    readonly issuedAt: string;
    readonly receivedAt: string;
  }) => Promise<{ readonly admission: P07ChannelProof['admission']; readonly admissionRecordId: string }>;
  readonly identity: MaxIdentityIntegrationPort;
  readonly attachments?: MaxAttachmentPipelinePort | undefined;
  readonly estimateSource?: EstimatePreviewInput | undefined;
  readonly estimatePreviewSource?: EstimatePreviewSource | undefined;
  readonly consentProvider?: (() => Promise<IntakeConsentInput> | IntakeConsentInput) | undefined;
  readonly wizardOptions?: MaxWizardCatalogConfig | undefined;
  readonly loadWizardOptions?: (() => Promise<MaxWizardCatalogConfig>) | undefined;
  readonly cdnDeps?: MaxCdnDownloaderDeps | undefined;
  readonly onStaffAlertLinkCode?: ((input: {
    readonly connectionId: string;
    readonly subject: string;
    readonly text: string;
    readonly sendReply: (replyText: string) => Promise<void>;
  }) => Promise<boolean>) | undefined;
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  readonly resolveMaterial?: (() => ConnectionSecretMaterial) | undefined;
  readonly now?: (() => Date) | undefined;
}

function isProofFresh(proof: P07ChannelProof, now: Date): boolean {
  const validUntilMs = Date.parse(proof.admission.validUntil);
  return proof.admission.fresh && Number.isFinite(validUntilMs) && validUntilMs > now.getTime();
}

function parseStreetAndBuilding(rawText: string): { readonly street: string; readonly building: string } | null {
  const trimmed = rawText.trim();
  if (trimmed.length < 3) { return null; }
  const buildingUnitPart = '(?:(?:корп\\.|стр\\.|лит\\.|к\\.)\\s*[а-яА-Яa-zA-Z0-9-]+|(?:корпус|корп|строение|стр|литера|лит)\\s+[а-яА-Яa-zA-Z0-9-]+|к\\s+\\d[а-яА-Яa-zA-Z0-9-]*)';
  const multiPartRe = new RegExp(
    `^(\\d+[а-яА-Яa-zA-Z0-9/-]*(?:[\\s,]+${buildingUnitPart})*)`,
    'iu',
  );
  const spaceMatchRe = new RegExp(
    `^(.+?)\\s+(?:д\\.?\\s*)?(\\d+[а-яА-Яa-zA-Z0-9/-]*(?:\\s+${buildingUnitPart})*)$`,
    'iu',
  );
  const commaIdx = trimmed.indexOf(',');
  if (commaIdx > 0) {
    const street = trimmed.slice(0, commaIdx).trim();
    const rest = trimmed.slice(commaIdx + 1).trim();
    const withoutHousePrefix = rest.replace(/^(?:д\.?|дом)\s*/iu, '').trim();
    const multiPartMatch = multiPartRe.exec(withoutHousePrefix);
    if (multiPartMatch?.[1] && street.length >= 2) {
      return {
        street,
        building: multiPartMatch[1].replace(/\s*,\s*/gu, ' ').replace(/\s+/gu, ' ').trim(),
      };
    }
    // Запятая перед квартирой/подъездом («ул. Ленина 10, кв. 5»): пробуем разобрать часть до запятой.
    const preCommaMatch = spaceMatchRe.exec(street);
    if (preCommaMatch?.[1] && preCommaMatch[2] && preCommaMatch[1].trim().length >= 2) {
      return {
        street: preCommaMatch[1].trim(),
        building: preCommaMatch[2].replace(/\s+/gu, ' ').trim(),
      };
    }
    const fallbackPart = withoutHousePrefix.split(/,/u)[0]?.trim() ?? '';
    if (street.length >= 2 && fallbackPart.length >= 1 && !/^(?:кв\.?|квартира|подъезд|п\.|эт\.?|этаж)\b/iu.test(fallbackPart)) {
      return { street, building: fallbackPart };
    }
  }
  const spaceMatch = spaceMatchRe.exec(trimmed);
  if (spaceMatch?.[1] && spaceMatch[2] && spaceMatch[1].trim().length >= 2) {
    return { street: spaceMatch[1].trim(), building: spaceMatch[2].replace(/\s+/gu, ' ').trim() };
  }
  return null;
}

const VISIBILITY_FIELDS: readonly (keyof VisibilitySettings)[] = Object.freeze([
  'addressVisible',
  'contactsVisible',
  'filesVisible',
  'messagesVisible',
  'manageAllowed',
  'notifyOthers',
]);

const POST_A1_CONSENT_SENTINEL = 'POST_A1_CONSENT';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function normalizeUuidEndpointId(id: string | null | undefined): string | null {
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
}

function deterministicUuid(scope: string): string {
  const hash = createHash('sha256').update(scope, 'utf8').digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeRuSearchText(value: string): string {
  return value.trim().toLowerCase().replace(/ё/gu, 'е').normalize('NFKD').replace(/[\u0300-\u036f]/gu, '');
}

const TRANSIENT_REQUEST_FAILURE_CODES = new Set<string>([
  'NOT_READY',
  'REQUEST_RULES_UNAVAILABLE',
  'DEPENDENCY_UNAVAILABLE',
  'QUOTA',
  'ACCESS_LIMIT',
]);

function isPermanentRequestFailure(error: unknown): error is RequestFailure {
  if (!(error instanceof RequestFailure)) {
    return false;
  }
  const status = error.getStatus();
  if (status === 503 || status === 429) {
    return false;
  }
  return !TRANSIENT_REQUEST_FAILURE_CODES.has(error.code);
}

function isProofOrIdentityContactFailure(error: unknown): boolean {
  return error instanceof RequestFailure
    && (error.code === 'CHANNEL_PROOF_STALE' || error.code === 'CHANNEL_PROOF_REQUIRED' || error.code === 'IDENTITY_CONFLICT');
}

function isTerminalNonRetryableError(error: unknown): boolean {
  if (isPermanentRequestFailure(error)) {
    return true;
  }
  if (
    error instanceof IntakeWizardError
    || error instanceof TypographyError
    || error instanceof MaxProofError
    || error instanceof ChannelInlineCipherError
  ) {
    return true;
  }
  if (error instanceof MaxBotApiError) {
    return error.code === 'PERMANENT' || error.code === 'BLOCKED' || error.code === 'NOT_FOUND';
  }
  return false;
}

function formatTodayIsoInTimeZone(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

const MAX_IN_MEMORY_MAP_ENTRIES = 4096;

class BoundedLruMap<K, V> extends Map<K, V> {
  constructor(private readonly maxEntries: number = MAX_IN_MEMORY_MAP_ENTRIES) {
    super();
  }

  override set(key: K, value: V): this {
    if (this.has(key)) {
      this.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest !== undefined) {
        this.delete(oldest);
      }
    }
    return super.set(key, value);
  }
}

function parsePostConsentIntent(raw: string | undefined): MaxPostConsentIntent | undefined {
  if (raw === 'MAIN_MENU' || raw === 'HISTORY' || raw === 'INTAKE_BUILDER') {
    return raw;
  }
  return undefined;
}

type MaxWizardTextField =
  | 'OTHER_BRAND'
  | 'MODEL_TEXT'
  | 'APPROXIMATE_AGE'
  | 'OTHER_FAULT'
  | 'ERROR_CODE'
  | 'FAULT_DESCRIPTION'
  | 'APARTMENT'
  | 'DISPLAY_NAME';

function isActiveWizardDraft(persisted: PersistedBuilderState | null | undefined): persisted is PersistedBuilderState {
  return persisted !== null && persisted !== undefined && persisted.pendingFlow === null && persisted.proof !== null;
}

function parseCustomVisitDate(rawText: string): string | null {
  const trimmed = rawText.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(trimmed);
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/u.exec(trimmed);
    if (!ru) { return null; }
    day = Number(ru[1]);
    month = Number(ru[2]);
    year = Number(ru[3]);
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() + 1 !== month
    || probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export class MaxConversationService {
  private readonly config: MaxAdapterConfig;
  private readonly transport: MaxLivingCardTransport;
  private readonly renderer: MaxLivingCardRenderer;
  readonly runner: LivingCardRunner;
  private readonly mediaCoalescer: MediaCoalescer;
  private readonly pendingMediaById = new Map<string, {
    readonly inboxId: string;
    readonly event: VerifiedEvent;
    readonly metadata: MaxEnvelopeMetadata;
    readonly proof: P07ChannelProof | null;
  }>();
  private readonly inFlightInboxIds = new Set<string>();
  private readonly inFlightSingleUseTokens = new Set<string>();
  private readonly inFlightTasks = new Set<Promise<void>>();
  private readonly activeMediaKeys = new Set<string>();
  private readonly pendingLinkBySubject = new BoundedLruMap<string, {
    readonly kind: 'A1_CLAIM' | 'A3_BIND';
    readonly id: string;
    readonly token: string;
    readonly ifMatch?: string;
    readonly expiresAtMs: number;
  }>();
  private readonly pendingPromptBySubject = new BoundedLruMap<string, { readonly promptId: string; readonly maskedNumber: string }>();
  private readonly pendingPostA1ConsentBySubject = new BoundedLruMap<string, {
    readonly expectedBindingVersion: number;
    readonly nextIntent: MaxPostConsentIntent;
    readonly endpointId?: string | null | undefined;
    readonly expiresAtMs: number;
  }>();
  private readonly activeInquiryBySubject = new BoundedLruMap<string, {
    readonly requestId: string | null;
    readonly publicNumber?: string | undefined;
  }>();
  private readonly pendingGroupInviteBySubject = new BoundedLruMap<string, { readonly requestId: string }>();
  private readonly visitDayBySubject = new BoundedLruMap<string, {
    readonly day: 'TODAY' | 'TOMORROW' | 'OTHER';
    readonly otherDate?: string | undefined;
    readonly selectedSlot?: IntakeSlotCode | undefined;
  }>();
  private readonly liveSearchBySubject = new BoundedLruMap<string, {
    readonly stepCode: 'CARD_1_APPLIANCE' | 'CARD_2_FAULT';
    readonly query: string;
  }>();
  private readonly pendingWizardFieldBySubject = new BoundedLruMap<string, MaxWizardTextField>();
  private readonly attachmentIntentIdsBySubject = new BoundedLruMap<string, string[]>();
  private readonly draftEpochBySubject = new BoundedLruMap<string, number>();
  private readonly subjectByChatAddress = new BoundedLruMap<string, string>();
  private readonly endpointIdBySubject = new BoundedLruMap<string, string>();

  private bumpDraftEpoch(subject: string): number {
    const next = (this.draftEpochBySubject.get(subject) ?? 0) + 1;
    this.draftEpochBySubject.set(subject, next);
    return next;
  }

  private async cancelPendingMediaForChat(connectionId: string, chatAddress: string, subject: string): Promise<void> {
    this.bumpDraftEpoch(subject);
    const mediaKey = `${connectionId}:${chatAddress}`;
    this.mediaCoalescer.cancel(mediaKey);
    this.activeMediaKeys.delete(mediaKey);
    const prefix = `${mediaKey}:`;
    const cancelledInboxIds: string[] = [];
    for (const [itemKey, entry] of [...this.pendingMediaById.entries()]) {
      if (itemKey.startsWith(prefix)) {
        this.pendingMediaById.delete(itemKey);
        this.inFlightInboxIds.delete(entry.inboxId);
        cancelledInboxIds.push(entry.inboxId);
      }
    }
    if (cancelledInboxIds.length > 0) {
      try {
        await withTx(this.deps.pool, async (client) => {
          for (const inboxId of cancelledInboxIds) {
            await this.deps.inboxRepo.markProcessedAndScrub(client, inboxId, 'IGNORED');
          }
        });
      } catch {
        this.deps.logger?.event('channel_inbox_failed');
      }
    }
  }

  private async resolveSubjectForChatAddress(
    connectionId: string,
    chatAddress: string,
  ): Promise<string> {
    const cached = this.subjectByChatAddress.get(chatAddress);
    if (cached) {
      return cached;
    }
    if (chatAddress.startsWith('user:')) {
      return chatAddress.slice('user:'.length);
    }
    try {
      const resolved = await withTx(this.deps.pool, async (client) => {
        const { rows: [cardEp] } = await client.query<{ subject: string }>(
          `SELECT ce.subject
             FROM foundation.channel_living_cards lc
             JOIN foundation.channel_endpoints ce ON ce.id = lc.endpoint_id
            WHERE lc.connection_id = $1::uuid
              AND lc.chat_address = $2::varchar
              AND ce.connection_id = $1::uuid
            ORDER BY lc.state_version DESC
            LIMIT 1`,
          [connectionId, chatAddress],
        );
        if (cardEp?.subject) {
          return cardEp.subject;
        }
        const { rows: [inbox] } = await client.query<{ subject: string }>(
          `SELECT subject FROM foundation.channel_inbox
            WHERE connection_id = $1::uuid AND chat_address = $2::varchar
            ORDER BY received_at DESC
            LIMIT 1`,
          [connectionId, chatAddress],
        );
        return inbox?.subject ?? null;
      });
      if (resolved) {
        this.subjectByChatAddress.set(chatAddress, resolved);
        return resolved;
      }
    } catch {
      // Fallback к chatAddress, если БД недоступна при самовосстановлении.
    }
    return chatAddress;
  }

  private rememberEndpointId(subject: string, endpointId: string | null | undefined): string | null {
    const normalized = normalizeUuidEndpointId(endpointId);
    if (normalized !== null) {
      this.endpointIdBySubject.set(subject, normalized);
    }
    return normalized;
  }

  private knownEndpointId(subject: string, explicit?: string | null): string | null {
    return this.rememberEndpointId(subject, explicit) ?? this.endpointIdBySubject.get(subject) ?? null;
  }

  private updateCard(
    request: Parameters<LivingCardRunner['update']>[0],
  ): ReturnType<LivingCardRunner['update']> {
    const toast = request.toast ?? (request.actionToken ? { text: 'Готово' } : undefined);
    return this.runner.update({
      ...request,
      ...(toast !== undefined ? { toast } : {}),
    });
  }

  private async resolveWizardOptions(): Promise<MaxWizardCatalogConfig> {
    if (this.deps.loadWizardOptions) {
      return this.deps.loadWizardOptions();
    }
    return this.deps.wizardOptions ?? {};
  }

  private resetDraftMemoryState(subject: string): void {
    this.attachmentIntentIdsBySubject.delete(subject);
    this.visitDayBySubject.delete(subject);
    this.liveSearchBySubject.delete(subject);
    this.pendingWizardFieldBySubject.delete(subject);
  }

  private async scrubExpiredBuilderStateIfNeeded(connectionId: string, subject: string): Promise<void> {
    if (typeof this.deps.inboxRepo.scrubExpiredBuilderState !== 'function') {
      return;
    }
    try {
      await withTx(this.deps.pool, (client) =>
        this.deps.inboxRepo.scrubExpiredBuilderState(client, {
          connectionId,
          subject,
          now: this.now(),
        }),
      );
    } catch {
      this.deps.logger?.event('channel_inbox_failed');
    }
  }

  private saveBuilderState(
    state: IntakeBuilderDraftState,
    options?: {
      readonly draftId?: string | null | undefined;
      readonly expected?: Pick<PersistedBuilderState, 'id' | 'stateVersion'>;
      readonly expiresAt?: Date | string | undefined;
    },
  ): Promise<number> {
    let expiresAt: Date | string | undefined = options?.expiresAt;
    if (state.proof !== null) {
      const nowMs = this.now().getTime();
      const maxTtlMs = nowMs + MAX_A2_PROOF_TTL_MS;
      const candidates: number[] = [maxTtlMs];
      const proofValidUntilMs = Date.parse(state.proof.admission.validUntil);
      if (Number.isFinite(proofValidUntilMs)) {
        candidates.push(proofValidUntilMs);
      }
      if (options?.expiresAt !== undefined) {
        const optMs = options.expiresAt instanceof Date
          ? options.expiresAt.getTime()
          : Date.parse(options.expiresAt);
        if (Number.isFinite(optMs)) {
          candidates.push(optMs);
        }
      }
      const minCandidate = Math.min(...candidates);
      if (minCandidate <= nowMs) {
        throw new IntakeWizardError('STALE_VERSION');
      }
      expiresAt = new Date(minCandidate).toISOString();
    }
    return this.deps.builderStore.save(state, {
      ...options,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
  }

  private async resolveExistingBuilderExpected(
    connectionId: string,
    subject: string,
  ): Promise<Pick<PersistedBuilderState, 'id' | 'stateVersion'> | undefined> {
    const existing = await this.deps.builderStore.load(connectionId, subject);
    if (existing) {
      return { id: existing.id, stateVersion: existing.stateVersion };
    }
    const awaitRow = await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.loadAwaitCrossConsentState(client, {
        connectionId,
        subject,
        now: this.deps.now?.(),
      }),
    );
    if (awaitRow) {
      return { id: awaitRow.stateId, stateVersion: awaitRow.stateVersion };
    }
    return undefined;
  }

  private async savePendingFlowState(
    connectionId: string,
    subject: string,
    pendingFlow: IntakePendingFlow,
  ): Promise<void> {
    const expected = await this.resolveExistingBuilderExpected(connectionId, subject);
    const draftState = createIntakeBuilderDraftState({
      connectionId,
      subject,
      pendingFlow,
    });
    const expiresAt = new Date(this.now().getTime() + MAX_A2_PROOF_TTL_MS).toISOString();
    await this.saveBuilderState(draftState, {
      ...(expected ? { expected } : {}),
      expiresAt,
    });
  }

  private getFreshPendingLink(subject: string): {
    readonly kind: 'A1_CLAIM' | 'A3_BIND';
    readonly id: string;
    readonly token: string;
    readonly ifMatch?: string;
    readonly expiresAtMs: number;
  } | undefined {
    const entry = this.pendingLinkBySubject.get(subject);
    if (!entry) { return undefined; }
    if (entry.expiresAtMs <= this.now().getTime()) {
      this.pendingLinkBySubject.delete(subject);
      return undefined;
    }
    return entry;
  }

  private getFreshPendingPostA1Consent(subject: string): {
    readonly expectedBindingVersion: number;
    readonly nextIntent: MaxPostConsentIntent;
    readonly endpointId?: string | null | undefined;
    readonly expiresAtMs: number;
  } | undefined {
    const entry = this.pendingPostA1ConsentBySubject.get(subject);
    if (!entry) { return undefined; }
    if (entry.expiresAtMs <= this.now().getTime()) {
      this.pendingPostA1ConsentBySubject.delete(subject);
      return undefined;
    }
    return entry;
  }

  private async clearPendingFlow(
    connectionId: string,
    subject: string,
    filter: 'ALL' | 'LINK' | 'POST_A1_CONSENT',
    knownPersisted?: PersistedBuilderState | null,
  ): Promise<void> {
    if (filter === 'ALL' || filter === 'LINK') {
      this.pendingLinkBySubject.delete(subject);
    }
    if (filter === 'ALL' || filter === 'POST_A1_CONSENT') {
      this.pendingPostA1ConsentBySubject.delete(subject);
    }
    const persisted = knownPersisted !== undefined
      ? knownPersisted
      : await this.deps.builderStore.load(connectionId, subject);
    if (!persisted) {
      await this.scrubExpiredBuilderStateIfNeeded(connectionId, subject);
      return;
    }
    const pf = persisted.pendingFlow;
    if (!pf) { return; }
    const matchesLink = pf.kind === 'A1_CLAIM' || pf.kind === 'A3_BIND';
    const matchesPostA1 = pf.kind === 'G1_INVITE' && pf.resolvedId === POST_A1_CONSENT_SENTINEL;
    const shouldDelete = filter === 'ALL'
      ? (matchesLink || matchesPostA1)
      : filter === 'LINK'
        ? matchesLink
        : matchesPostA1;
    if (shouldDelete) {
      await this.deps.builderStore.scrubOrDelete({
        connectionId,
        subject,
        expectedId: persisted.id,
        expectedVersion: persisted.stateVersion,
        mode: 'DELETE',
      }).catch(() => undefined);
    }
  }

  private async handleActiveAwaitCrossConsent(input: {
    readonly event: VerifiedEvent;
    readonly context: P07ChannelContext;
    readonly endpointId: string | null;
    readonly trigger: 'RENDER' | 'MESSAGE' | 'MEDIA';
    readonly autoLocalScopePrefix: string;
    readonly forceAnchorDown?: boolean | undefined;
  }): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] } | null> {
    const awaitingConsent = await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.loadAwaitCrossConsentState(client, {
        connectionId: input.event.connectionId,
        subject: input.event.subject,
        now: this.now(),
      }),
    );
    if (awaitingConsent === null) {
      await this.scrubExpiredBuilderStateIfNeeded(input.event.connectionId, input.event.subject);
      return null;
    }

    const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
    if (forceLocalOnly) {
      try {
        await withTx(this.deps.pool, async (client) => {
          await this.deps.identity.changeCrossChannelConsent(client, {
            action: 'DECLINED',
            context: input.context,
            expectedBindingVersion: awaitingConsent.payload.expectedBindingVersion,
            idempotencyKey: deterministicUuid(
              `${input.autoLocalScopePrefix}:${input.event.connectionId}:${input.event.externalEventId}`,
            ),
          });
          await this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
            connectionId: input.event.connectionId,
            subject: input.event.subject,
            expectedId: awaitingConsent.stateId,
            expectedVersion: awaitingConsent.stateVersion,
            mode: 'SCRUB',
          });
        });
      } catch (error) {
        if (isPermanentRequestFailure(error)) {
          await withTx(this.deps.pool, (client) =>
            this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
              connectionId: input.event.connectionId,
              subject: input.event.subject,
              expectedId: awaitingConsent.stateId,
              expectedVersion: awaitingConsent.stateVersion,
              mode: 'SCRUB',
            }),
          ).catch(() => undefined);
          return null;
        }
        throw error;
      }
      await this.clearPendingFlow(input.event.connectionId, input.event.subject, 'POST_A1_CONSENT');

      if (awaitingConsent.payload.nextIntent === 'INTAKE_BUILDER') {
        if (isProofFresh(awaitingConsent.payload.pendingProof, this.now())) {
          const draftState = createIntakeBuilderDraftState({
            connectionId: input.event.connectionId,
            subject: input.event.subject,
            proof: awaitingConsent.payload.pendingProof,
          });
          const expected = await this.resolveExistingBuilderExpected(input.event.connectionId, input.event.subject);
          const savedVersion = await this.saveBuilderState(draftState, expected ? { expected } : undefined);
          this.resetDraftMemoryState(input.event.subject);
          const wizardScreen = await this.buildWizardScreen(draftState, savedVersion);
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: input.event.connectionId,
            chatAddress: input.event.chatAddress,
            endpointId: input.endpointId,
            trigger: input.trigger,
            ...(input.forceAnchorDown ? { forceAnchorDown: true } : {}),
            screen: wizardScreen,
          });
          return { accepted: true, screenKind: 'INTAKE_BUILDER' };
        }
        const needPhone = await this.buildNeedPhoneMenu(
          input.event.subject,
          'История сохраняется только в MAX. Подтвердите номер телефона в одно касание, чтобы оформить заявку.',
          input.context.displayName,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: input.event.connectionId,
          chatAddress: input.event.chatAddress,
          endpointId: input.endpointId,
          trigger: input.trigger,
          ...(input.forceAnchorDown ? { forceAnchorDown: true } : {}),
          screen: needPhone,
        });
        return { accepted: true, screenKind: 'MAIN_MENU' };
      }
      return null;
    }

    if (isProofFresh(awaitingConsent.payload.pendingProof, this.now())) {
      const consentTokens = await this.mintConsentTokens(input.event.subject);
      const consentScreen = buildMaxCrossChannelConsentScreen({
        stateVersion: awaitingConsent.stateVersion,
        allowToken: consentTokens.allow,
        localOnlyToken: consentTokens.localOnly,
        needsFreshContact: false,
      });
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: input.event.connectionId,
        chatAddress: input.event.chatAddress,
        endpointId: input.endpointId,
        trigger: input.trigger,
        ...(input.forceAnchorDown ? { forceAnchorDown: true } : {}),
        screen: consentScreen,
      });
      return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
    }

    await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
        connectionId: input.event.connectionId,
        subject: input.event.subject,
        expectedId: awaitingConsent.stateId,
        expectedVersion: awaitingConsent.stateVersion,
        mode: 'SCRUB',
      }),
    );
    await this.renderPostA1CrossChannelConsent({
      connectionId: input.event.connectionId,
      subject: input.event.subject,
      chatAddress: input.event.chatAddress,
      endpointId: input.endpointId,
      expectedBindingVersion: awaitingConsent.payload.expectedBindingVersion,
      nextIntent: awaitingConsent.payload.nextIntent,
      trigger: input.trigger,
      ...(input.forceAnchorDown ? { forceAnchorDown: true } : {}),
    });
    return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
  }

  private async renderPostA1CrossChannelConsent(input: {
    readonly connectionId: string;
    readonly subject: string;
    readonly chatAddress: string;
    readonly endpointId: string | null;
    readonly expectedBindingVersion: number;
    readonly nextIntent: MaxPostConsentIntent;
    readonly trigger: LivingCardUpdateTrigger;
    readonly actionToken?: string | undefined;
    readonly toastText?: string | undefined;
    readonly forceAnchorDown?: boolean | undefined;
  }): Promise<LivingCardScreen> {
    const endpointId = this.knownEndpointId(input.subject, input.endpointId);
    this.pendingPostA1ConsentBySubject.set(input.subject, {
      expectedBindingVersion: input.expectedBindingVersion,
      nextIntent: input.nextIntent,
      endpointId,
      expiresAtMs: this.now().getTime() + MAX_A2_PROOF_TTL_MS,
    });
    await this.savePendingFlowState(input.connectionId, input.subject, {
      kind: 'G1_INVITE',
      resolvedId: POST_A1_CONSENT_SENTINEL,
      token: String(input.expectedBindingVersion),
      ifMatch: input.nextIntent,
    });
    const consentTokens = await this.mintConsentTokens(input.subject);
    const screen = buildMaxCrossChannelConsentScreen({
      stateVersion: 1,
      allowToken: consentTokens.allow,
      localOnlyToken: consentTokens.localOnly,
      needsFreshContact: true,
      miniappContactUrl: this.miniappContactSheetUrl(),
    });
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: input.connectionId,
      chatAddress: input.chatAddress,
      endpointId,
      trigger: input.trigger,
      ...(input.forceAnchorDown ? { forceAnchorDown: true } : {}),
      screen,
      actionToken: input.actionToken,
      ...(input.toastText
        ? { toast: { text: input.toastText } }
        : input.actionToken
          ? { toast: { text: 'Подтвердите номер в одно касание' } }
          : {}),
    });
    return screen;
  }

  constructor(private readonly deps: MaxConversationServiceDeps) {
    this.config = { ...DEFAULT_MAX_ADAPTER_CONFIG, ...deps.config };
    // Создаётся здесь, а не инициализатором поля: `botUsername` приходит из
    // `this.config`, который становится известен только в конструкторе.
    this.renderer = new MaxLivingCardRenderer({ botUsername: this.config.botUsername });
    this.transport = new MaxLivingCardTransport(deps.client, deps.material, deps.resolveMaterial);
    this.runner = new LivingCardRunner({
      store: deps.cardStore,
      renderer: this.renderer,
      transport: this.transport,
      loadCurrentScreen: async ({ connectionId, chatAddress }, card) => {
        const subject = await this.resolveSubjectForChatAddress(connectionId, chatAddress);
        const nextVersion = (card?.stateVersion ?? 0) + 1;
        const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;

        const awaitingConsent = await withTx(this.deps.pool, (client) =>
          this.deps.inboxRepo.loadAwaitCrossConsentState(client, {
            connectionId,
            subject,
            now: this.now(),
          }),
        ).catch(() => null);
        if (awaitingConsent !== null && !forceLocalOnly) {
          const consentTokens = await this.mintConsentTokens(subject);
          return buildMaxCrossChannelConsentScreen({
            stateVersion: nextVersion,
            allowToken: consentTokens.allow,
            localOnlyToken: consentTokens.localOnly,
            needsFreshContact: !isProofFresh(awaitingConsent.payload.pendingProof, this.now()),
            miniappContactUrl: this.miniappContactSheetUrl(),
          });
        }

        const persistedRaw = await this.deps.builderStore.load(connectionId, subject).catch(() => null);
        if (isActiveWizardDraft(persistedRaw) && persistedRaw.proof !== null && isProofFresh(persistedRaw.proof, this.now())) {
          return this.buildWizardScreen(persistedRaw.state, persistedRaw.stateVersion);
        }

        return this.loadDefaultMenuScreen(connectionId, subject, nextVersion);
      },
      now: deps.now,
      onError: () => {
        deps.logger?.event('channel_living_card_failed');
      },
    });
    this.mediaCoalescer = createMaxMediaCoalescer({
      windowMs: this.config.coalesceMs || MEDIA_COALESCE_DEFAULT_MS,
      onFlush: async (_key, itemIds) => {
        const batch = itemIds
          .map((itemId) => {
            const found = this.pendingMediaById.get(itemId);
            this.pendingMediaById.delete(itemId);
            return found;
          })
          .filter((item): item is NonNullable<typeof item> => item !== undefined);
        const flushPromise = this.flushMediaBatch(batch);
        this.inFlightTasks.add(flushPromise);
        try {
          await flushPromise;
        } finally {
          this.inFlightTasks.delete(flushPromise);
        }
      },
      onError: () => {
        deps.logger?.event('channel_living_card_failed');
      },
    });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private async prepareInboxPhase1(
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
  ): Promise<{
    readonly accepted: boolean;
    readonly inboxId: string;
    readonly channelProof: P07ChannelProof | null;
    readonly endpointId: string | null;
    readonly terminalDone: boolean;
    readonly screenKind: LivingCardScreen['kind'];
  }> {
    const isMediaEvent = event.attachments.length > 0 && event.kind === 'MESSAGE';
    const isTerminalNoReply = metadata.updateType === 'bot_stopped'
      || metadata.updateType === 'dialog_removed'
      || metadata.updateType === 'dialog_cleared';

    const claimRef: { inboxId: string | null } = { inboxId: null };
    try {
      const outcome = await withTx(this.deps.pool, async (client) => {
        // Запрет ответа персональным пультом в групповом чате: фиксируем dedupe_key в IGNORED с scrub.
        if (!metadata.isPrivateChat) {
          const inboxRes = await this.deps.inboxRepo.acceptEvent(client, { event, metadata });
          if (!inboxRes.accepted || this.inFlightInboxIds.has(inboxRes.inboxId)) {
            return { accepted: false, inboxId: inboxRes.inboxId, channelProof: null, endpointId: null, terminalDone: true };
          }
          await this.deps.inboxRepo.markProcessedAndScrub(client, inboxRes.inboxId, 'IGNORED');
          return { accepted: true, inboxId: inboxRes.inboxId, channelProof: null, endpointId: null, terminalDone: true };
        }

        if (isMediaEvent) {
          const inboxRes = await this.deps.inboxRepo.acceptEvent(client, { event, metadata });
          if (!inboxRes.accepted || this.inFlightInboxIds.has(inboxRes.inboxId)) {
            return { accepted: false, inboxId: inboxRes.inboxId, channelProof: null, endpointId: null, terminalDone: false };
          }
          this.inFlightInboxIds.add(inboxRes.inboxId);
          claimRef.inboxId = inboxRes.inboxId;
          return { accepted: true, inboxId: inboxRes.inboxId, channelProof: null, endpointId: null, terminalDone: false };
        }

        let admissionResult: { readonly admission: P07ChannelProof['admission']; readonly admissionRecordId: string } | undefined;
        let channelProof: P07ChannelProof | null = null;
        if (event.proof !== null) {
          admissionResult = await this.deps.admitProof(client, {
            connectionId: event.connectionId,
            externalEventId: event.externalEventId,
            issuedAt: event.proof.issuedAt,
            receivedAt: event.receivedAt,
          });
          channelProof = buildMaxChannelProof(event, admissionResult.admission);
        }

        const inboxRes = await this.deps.inboxRepo.acceptEvent(client, {
          event,
          metadata,
          admission: admissionResult,
        });
        if (!inboxRes.accepted || this.inFlightInboxIds.has(inboxRes.inboxId)) {
          return { accepted: false, inboxId: inboxRes.inboxId, channelProof: null, endpointId: null, terminalDone: false };
        }

        let endpointId: string | null = null;
        if (metadata.updateType === 'bot_started' || metadata.updateType === 'bot_stopped' || metadata.updateType === 'dialog_removed') {
          const permRes = await this.deps.inboxRepo.applyLifecyclePermission(client, {
            connectionId: event.connectionId,
            subject: event.subject,
            updateType: metadata.updateType,
            timestampMs: metadata.timestampMs,
            inboxId: inboxRes.inboxId,
          });
          endpointId = this.rememberEndpointId(event.subject, permRes.endpointId);
        }

        if (isTerminalNoReply) {
          const terminalState = metadata.updateType === 'dialog_cleared' ? 'IGNORED' : 'PROCESSED';
          await this.deps.inboxRepo.markProcessedAndScrub(client, inboxRes.inboxId, terminalState);
        } else {
          this.inFlightInboxIds.add(inboxRes.inboxId);
          claimRef.inboxId = inboxRes.inboxId;
        }

        return { accepted: true, inboxId: inboxRes.inboxId, channelProof, endpointId, terminalDone: isTerminalNoReply };
      });

      return {
        ...outcome,
        screenKind: isMediaEvent ? 'INTAKE_BUILDER' : 'MAIN_MENU',
      };
    } catch (error) {
      if (claimRef.inboxId !== null) {
        this.inFlightInboxIds.delete(claimRef.inboxId);
      }
      throw error;
    }
  }

  private async processAcceptedEvent(
    inboxId: string,
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    channelProof: P07ChannelProof | null,
    endpointId: string | null,
    options?: { readonly maintenance?: boolean | undefined; readonly isAsyncWebhook?: boolean | undefined },
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const isMaintenance = this.config.maintenance || options?.maintenance === true;
    const isAsyncWebhook = options?.isAsyncWebhook === true;
    const isMediaEvent = event.attachments.length > 0 && event.kind === 'MESSAGE';
    const resolvedEndpointId = this.knownEndpointId(event.subject, endpointId);

    if (isMaintenance) {
      try {
        const tokens = await this.mintNavTokens(event.subject);
        const screen = buildMaxMaintenanceStubScreen({
          stateVersion: 1,
          webPublicOrigin: this.config.webPublicOrigin,
          retryToken: tokens.mainMenu,
        });
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: resolvedEndpointId,
          trigger: event.kind === 'CALLBACK' ? 'CALLBACK' : 'MESSAGE',
          screen,
          actionToken: event.actionToken ?? undefined,
          ...(event.actionToken ? { toast: { text: 'Сервис обновляется' } } : {}),
        });
      } catch (error) {
        if (isTerminalNonRetryableError(error)) {
          try {
            await withTx(this.deps.pool, (client) =>
              this.deps.inboxRepo.markProcessedAndScrub(client, inboxId, 'IGNORED'),
            );
          } catch {
            this.deps.logger?.event('channel_inbox_failed');
          }
        }
        throw error;
      }
      await withTx(this.deps.pool, (client) =>
        this.deps.inboxRepo.markProcessedAndScrub(client, inboxId, 'PROCESSED'),
      );
      return { accepted: true, screenKind: 'MAINTENANCE_STUB' };
    }

    if (isMediaEvent) {
      const mediaKey = `${event.connectionId}:${event.chatAddress}`;
      const itemKey = `${event.connectionId}:${event.chatAddress}:${event.externalEventId}`;
      this.pendingMediaById.set(itemKey, { inboxId, event, metadata, proof: null });
      this.activeMediaKeys.add(mediaKey);
      this.mediaCoalescer.push(mediaKey, itemKey);
      return { accepted: true, screenKind: 'INTAKE_BUILDER' };
    }

    const sanitizedDisplayName = sanitizeDisplayName(metadata.displayName);
    const context: P07ChannelContext = {
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      subject: event.subject,
      environment: event.environment,
      ...(sanitizedDisplayName ? { displayName: sanitizedDisplayName } : {}),
    };

    // Фаза 2: выполнение доменного действия; channel_inbox закрывается ТОЛЬКО после успеха
    // либо помечается IGNORED + D106 scrub при постоянной невосстановимой ошибке.
    let outcome: { readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] };
    try {
      if (metadata.updateType === 'bot_started') {
        outcome = await this.handleBotStarted(event, metadata, context, resolvedEndpointId);
      } else if (event.kind === 'CONTACT') {
        if (channelProof === null) {
          const screen = await this.buildNeedPhoneMenu(
            event.subject,
            'Пожалуйста, нажмите кнопку «📱 Подтвердить номер телефона» ниже.',
            context.displayName,
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: resolvedEndpointId,
            trigger: 'CONTACT',
            screen,
          });
          outcome = { accepted: true, screenKind: 'MAIN_MENU' };
        } else {
          outcome = await this.handleVerifiedContact(event, context, channelProof, { isAsyncWebhook });
        }
      } else if (event.kind === 'CALLBACK') {
        if (event.callbackData !== null) {
          outcome = await this.handleCallback(event, context);
        } else {
          await this.runner.handleStaleAction({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: resolvedEndpointId,
            trigger: 'CALLBACK',
            screen: STALE_PLACEHOLDER_SCREEN,
            actionToken: event.actionToken ?? undefined,
          });
          outcome = { accepted: true, screenKind: 'MAIN_MENU' };
        }
      } else {
        outcome = await this.handleTextMessage(event, context);
      }
    } catch (error) {
      if (isTerminalNonRetryableError(error)) {
        try {
          await withTx(this.deps.pool, (client) =>
            this.deps.inboxRepo.markProcessedAndScrub(client, inboxId, 'IGNORED'),
          );
        } catch {
          this.deps.logger?.event('channel_inbox_failed');
        }
      }
      throw error;
    }

    // Фаза 3: перевод channel_inbox в PROCESSED и немедленный D106 scrub ПОСЛЕ завершения действия.
    await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.markProcessedAndScrub(client, inboxId, 'PROCESSED'),
    );
    return outcome;
  }

  /**
   * Контрактный вход webhook (§3.1): Фаза 1 фиксирует событие в `channel_inbox` (`RECEIVED`)
   * и возвращает ACK для немедленного HTTP `200`, а Фаза 2 выполняется асинхронно без дублирования.
   */
  async acceptAndDispatch(
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    options?: { readonly maintenance?: boolean | undefined },
  ): Promise<{ readonly accepted: boolean; readonly inboxId: string; readonly duplicate: boolean }> {
    if (metadata.isPrivateChat) {
      this.subjectByChatAddress.set(event.chatAddress, event.subject);
    }
    const phase1 = await this.prepareInboxPhase1(event, metadata);
    if (!phase1.accepted) {
      return { accepted: false, inboxId: phase1.inboxId, duplicate: true };
    }
    if (phase1.terminalDone) {
      return { accepted: true, inboxId: phase1.inboxId, duplicate: false };
    }

    const isMediaEvent = event.attachments.length > 0
      && event.kind === 'MESSAGE'
      && !(this.config.maintenance || options?.maintenance === true);

    const task = (async () => {
      try {
        await this.processAcceptedEvent(
          phase1.inboxId,
          event,
          metadata,
          phase1.channelProof,
          phase1.endpointId,
          { ...options, isAsyncWebhook: true },
        );
      } catch {
        this.deps.logger?.event('channel_inbox_failed');
      } finally {
        if (!isMediaEvent) {
          this.inFlightInboxIds.delete(phase1.inboxId);
        }
      }
    })();

    this.inFlightTasks.add(task);
    void task.finally(() => {
      this.inFlightTasks.delete(task);
    });
    return { accepted: true, inboxId: phase1.inboxId, duplicate: false };
  }

  /** Ожидает завершения всех фоновых обработок и открытых медиа-пачек (для тестов и graceful shutdown). */
  async whenIdle(): Promise<void> {
    while (this.inFlightTasks.size > 0 || this.activeMediaKeys.size > 0) {
      if (this.inFlightTasks.size > 0) {
        await Promise.allSettled([...this.inFlightTasks]);
      }
      if (this.activeMediaKeys.size > 0) {
        const keys = [...this.activeMediaKeys];
        await Promise.allSettled(keys.map((key) => this.mediaCoalescer.flush(key)));
      }
    }
  }

  /** Синхронный вход обработки уже верифицированного события (для `miniapp/contact` и прямых тестов). */
  async handleVerifiedEvent(
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    options?: { readonly maintenance?: boolean | undefined },
  ): Promise<{
    readonly accepted: boolean;
    readonly screenKind: LivingCardScreen['kind'];
  }> {
    if (metadata.isPrivateChat) {
      this.subjectByChatAddress.set(event.chatAddress, event.subject);
    }
    const phase1 = await this.prepareInboxPhase1(event, metadata);
    if (!phase1.accepted) {
      return { accepted: false, screenKind: phase1.screenKind };
    }
    if (phase1.terminalDone) {
      return { accepted: true, screenKind: phase1.screenKind };
    }

    const isMediaEvent = event.attachments.length > 0
      && event.kind === 'MESSAGE'
      && !(this.config.maintenance || options?.maintenance === true);
    try {
      return await this.processAcceptedEvent(
        phase1.inboxId,
        event,
        metadata,
        phase1.channelProof,
        phase1.endpointId,
        options,
      );
    } finally {
      if (!isMediaEvent) {
        this.inFlightInboxIds.delete(phase1.inboxId);
      }
    }
  }

  /** Публичный обработчик ответа на вопрос D80 (`MAX-02`). */
  async handleNumberPromptContact(input: {
    readonly context: P07ChannelContext;
    readonly chatAddress: string;
    readonly promptId: string;
    readonly proof: P07ChannelProof;
    readonly idempotencyKey: string;
  }): Promise<LivingCardScreen> {
    if (input.context.subject) {
      this.subjectByChatAddress.set(input.chatAddress, input.context.subject);
    }
    const res = await this.deps.identity.confirmNumberPrompt(this.deps.pool, {
      context: input.context,
      promptId: input.promptId,
      proof: input.proof,
      idempotencyKey: input.idempotencyKey,
    });
    const tokens = await this.mintNavTokens(input.context.subject);
    const endpointId = this.knownEndpointId(input.context.subject);
    if (res.state === 'DISMISSED' && !res.replaced && res.maxNewProfileHint) {
      const screen = buildMaxNumberPromptScreen({
        stateVersion: 1,
        maskedNumber: '****',
        dismissToken: tokens.help,
        mainMenuToken: tokens.mainMenu,
        maxNewProfileHint: true,
      });
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: input.context.connectionId,
        chatAddress: input.chatAddress,
        endpointId,
        trigger: 'CONTACT',
        screen,
      });
      return screen;
    }

    const statusMessage = res.state === 'DISMISSED'
      ? 'Проверка номера уже закрыта.'
      : 'Номер телефона подтверждён.';
    const screen = await this.loadDefaultMenuScreen(
      input.context.connectionId,
      input.context.subject,
      1,
      statusMessage,
    );
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: input.context.connectionId,
      chatAddress: input.chatAddress,
      endpointId,
      trigger: 'CONTACT',
      screen,
    });
    return screen;
  }

  /**
   * Завершение шага `CROSS_CHANNEL_CONSENT` (`GIVEN` | `DECLINED`, `MAX-01`).
   * Поддерживает как сценарий `А2` (`stored !== null`), так и первый вход после `А1` (`stored === null`).
   */
  async resolveCrossChannelConsentChoice(input: {
    readonly context: P07ChannelContext;
    readonly chatAddress: string;
    readonly action: 'GIVEN' | 'DECLINED';
    readonly trigger: LivingCardUpdateTrigger;
    readonly actionToken?: string | undefined;
    readonly idempotencyKey: string;
    readonly consumeSingleUseInTx?: ((client: PoolClient) => Promise<() => void>) | undefined;
  }): Promise<LivingCardScreen> {
    if (input.context.subject) {
      this.subjectByChatAddress.set(input.chatAddress, input.context.subject);
    }
    const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
    const effectiveAction: 'GIVEN' | 'DECLINED' = forceLocalOnly ? 'DECLINED' : input.action;
    const stored = await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.loadAwaitCrossConsentState(client, {
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        now: this.deps.now?.(),
      }),
    );

    if (stored === null) {
      await this.scrubExpiredBuilderStateIfNeeded(input.context.connectionId, input.context.subject);
      const continuation = await withTx(this.deps.pool, (client) =>
        this.deps.identity.continueHistory(client, { context: input.context }),
      );
      const endpointId = this.knownEndpointId(input.context.subject, continuation.endpointId);
      const pendingMem = this.getFreshPendingPostA1Consent(input.context.subject);
      const persistedPending = await this.deps.builderStore.load(input.context.connectionId, input.context.subject);
      const isPersistedPostA1 = persistedPending?.pendingFlow?.kind === 'G1_INVITE'
        && persistedPending.pendingFlow.resolvedId === POST_A1_CONSENT_SENTINEL;
      const persistedIntent = isPersistedPostA1
        ? parsePostConsentIntent(persistedPending.pendingFlow.ifMatch)
        : undefined;
      const nextIntent: MaxPostConsentIntent = pendingMem?.nextIntent ?? persistedIntent ?? 'MAIN_MENU';

      if (continuation.crossChannelMode !== 'CONSENT_REQUIRED' || continuation.bindingVersion === null) {
        await this.clearPendingFlow(input.context.connectionId, input.context.subject, 'POST_A1_CONSENT', persistedPending);
        const alreadyToast = 'Настройка уже применена';
        if (nextIntent === 'HISTORY') {
          return this.renderRequestListScreen({
            connectionId: input.context.connectionId,
            subject: input.context.subject,
            chatAddress: input.chatAddress,
            context: input.context,
            page: 1,
            trigger: input.trigger,
            endpointId,
            actionToken: input.actionToken,
            toastText: alreadyToast,
          });
        }
        if (nextIntent === 'INTAKE_BUILDER') {
          const needPhone = await this.buildNeedPhoneMenu(
            input.context.subject,
            'Чтобы оформить заявку, подтвердите номер телефона в одно касание.',
            input.context.displayName,
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: input.context.connectionId,
            chatAddress: input.chatAddress,
            endpointId,
            trigger: input.trigger,
            screen: needPhone,
            actionToken: input.actionToken,
            toast: { text: alreadyToast },
          });
          return needPhone;
        }
        const menu = await this.loadDefaultMenuScreen(
          input.context.connectionId,
          input.context.subject,
          1,
          'Настройка режима истории уже применена.',
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: input.context.connectionId,
          chatAddress: input.chatAddress,
          endpointId,
          trigger: input.trigger,
          screen: menu,
          actionToken: input.actionToken,
          toast: { text: alreadyToast },
        });
        return menu;
      }

      const expectedBindingVersion = continuation.bindingVersion;
      if (effectiveAction === 'DECLINED') {
        let markSingleUseCommitted: (() => void) | undefined;
        await withTx(this.deps.pool, async (client) => {
          markSingleUseCommitted = await input.consumeSingleUseInTx?.(client);
          await this.deps.identity.changeCrossChannelConsent(client, {
            action: 'DECLINED',
            context: input.context,
            expectedBindingVersion,
            idempotencyKey: input.idempotencyKey,
          });
        });
        markSingleUseCommitted?.();
        await this.clearPendingFlow(input.context.connectionId, input.context.subject, 'POST_A1_CONSENT', persistedPending);
        if (nextIntent === 'HISTORY') {
          return this.renderRequestListScreen({
            connectionId: input.context.connectionId,
            subject: input.context.subject,
            chatAddress: input.chatAddress,
            context: input.context,
            page: 1,
            trigger: input.trigger,
            endpointId,
            actionToken: input.actionToken,
            toastText: 'Сохранено локально',
          });
        }
        if (nextIntent === 'INTAKE_BUILDER') {
          const needPhone = await this.buildNeedPhoneMenu(
            input.context.subject,
            'История сохраняется только в MAX. Подтвердите номер телефона в одно касание, чтобы оформить заявку.',
            input.context.displayName,
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: input.context.connectionId,
            chatAddress: input.chatAddress,
            endpointId,
            trigger: input.trigger,
            screen: needPhone,
            actionToken: input.actionToken,
            toast: { text: 'Сохранено локально' },
          });
          return needPhone;
        }
        const menu = await this.loadDefaultMenuScreen(
          input.context.connectionId,
          input.context.subject,
          1,
          'Ваша история сохраняется только в MAX.',
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: input.context.connectionId,
          chatAddress: input.chatAddress,
          endpointId,
          trigger: input.trigger,
          screen: menu,
          actionToken: input.actionToken,
          toast: { text: 'Сохранено локально' },
        });
        return menu;
      }

      return this.renderPostA1CrossChannelConsent({
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        chatAddress: input.chatAddress,
        endpointId,
        expectedBindingVersion,
        nextIntent,
        trigger: input.trigger,
        actionToken: input.actionToken,
        toastText: 'Подтвердите номер в одно касание',
      });
    }

    const proof = stored.payload.pendingProof;
    const proofFresh = isProofFresh(proof, this.now());
    const recoverFromStaleProof = async (): Promise<LivingCardScreen> => {
      await withTx(this.deps.pool, (client) =>
        this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
          connectionId: input.context.connectionId,
          subject: input.context.subject,
          expectedId: stored.stateId,
          expectedVersion: stored.stateVersion,
          mode: 'SCRUB',
        }),
      );
      return this.renderPostA1CrossChannelConsent({
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        chatAddress: input.chatAddress,
        endpointId: this.knownEndpointId(input.context.subject),
        expectedBindingVersion: stored.payload.expectedBindingVersion,
        nextIntent: stored.payload.nextIntent,
        trigger: input.trigger,
        actionToken: input.actionToken,
        toastText: 'Срок подтверждения истёк — подтвердите номер в одно касание',
      });
    };

    if (effectiveAction === 'GIVEN' && !proofFresh) {
      return recoverFromStaleProof();
    }

    const canProceedToBuilder = stored.payload.nextIntent === 'INTAKE_BUILDER' && proofFresh;

    try {
      let markSingleUseCommitted: (() => void) | undefined;
      await withTx(this.deps.pool, async (client) => {
        markSingleUseCommitted = await input.consumeSingleUseInTx?.(client);
        await this.deps.identity.changeCrossChannelConsent(client, {
          action: effectiveAction,
          context: input.context,
          ...(effectiveAction === 'GIVEN' ? { proof } : {}),
          expectedBindingVersion: stored.payload.expectedBindingVersion,
          idempotencyKey: input.idempotencyKey,
        });

        if (!canProceedToBuilder) {
          await this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
            connectionId: input.context.connectionId,
            subject: input.context.subject,
            expectedId: stored.stateId,
            expectedVersion: stored.stateVersion,
            mode: 'SCRUB',
          });
        }
      });
      markSingleUseCommitted?.();
    } catch (error) {
      if (
        effectiveAction === 'GIVEN'
        && error instanceof RequestFailure
        && (error.code === 'CHANNEL_PROOF_STALE' || error.code === 'CHANNEL_PROOF_REQUIRED')
      ) {
        return recoverFromStaleProof();
      }
      if (isPermanentRequestFailure(error)) {
        await withTx(this.deps.pool, (client) =>
          this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
            connectionId: input.context.connectionId,
            subject: input.context.subject,
            expectedId: stored.stateId,
            expectedVersion: stored.stateVersion,
            mode: 'SCRUB',
          }),
        ).catch(() => undefined);
      }
      throw error;
    }

    const endpointId = this.knownEndpointId(input.context.subject);
    if (stored.payload.nextIntent === 'INTAKE_BUILDER') {
      if (!proofFresh) {
        const needPhone = await this.buildNeedPhoneMenu(
          input.context.subject,
          'История сохраняется только в MAX. Срок подтверждения номера истёк — подтвердите номер телефона в одно касание.',
          input.context.displayName,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: input.context.connectionId,
          chatAddress: input.chatAddress,
          endpointId,
          trigger: input.trigger,
          screen: needPhone,
          actionToken: input.actionToken,
          toast: { text: 'Подтвердите номер в одно касание' },
        });
        return needPhone;
      }
      const draftState = createIntakeBuilderDraftState({
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        proof,
      });
      let version: number;
      try {
        version = await this.saveBuilderState(draftState, {
          expected: { id: stored.stateId, stateVersion: stored.stateVersion },
        });
      } catch (error) {
        await withTx(this.deps.pool, (client) =>
          this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
            connectionId: input.context.connectionId,
            subject: input.context.subject,
            expectedId: stored.stateId,
            expectedVersion: stored.stateVersion,
            mode: 'SCRUB',
          }),
        ).catch(() => undefined);
        throw error;
      }
      this.resetDraftMemoryState(input.context.subject);
      const builderScreen = await this.buildWizardScreen(draftState, version);
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: input.context.connectionId,
        chatAddress: input.chatAddress,
        endpointId,
        trigger: input.trigger,
        screen: builderScreen,
        actionToken: input.actionToken,
        toast: { text: effectiveAction === 'GIVEN' ? 'Общая история включена' : 'История остаётся только в MAX' },
      });
      return builderScreen;
    }

    if (stored.payload.nextIntent === 'HISTORY') {
      return this.renderRequestListScreen({
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        chatAddress: input.chatAddress,
        context: input.context,
        page: 1,
        trigger: input.trigger,
        endpointId,
        actionToken: input.actionToken,
        toastText: effectiveAction === 'GIVEN' ? 'Общая история включена' : 'Сохранено локально',
      });
    }

    const menu = await this.loadDefaultMenuScreen(
      input.context.connectionId,
      input.context.subject,
      1,
      effectiveAction === 'GIVEN' ? 'Общая история заявок подключена.' : 'Ваша история сохраняется только в MAX.',
    );
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: input.context.connectionId,
      chatAddress: input.chatAddress,
      endpointId,
      trigger: input.trigger,
      screen: menu,
      actionToken: input.actionToken,
      toast: { text: effectiveAction === 'GIVEN' ? 'Готово' : 'Сохранено локально' },
    });
    return menu;
  }

  /** Отправка конструктора `А2` и немедленный scrub `P07ChannelProof` в БД (`MAX-P0-3`). */
  async submitIntakeBuilder(input: {
    readonly context: P07ChannelContext;
    readonly chatAddress: string;
    readonly persisted: PersistedBuilderState;
    readonly trigger: LivingCardUpdateTrigger;
    readonly actionToken?: string | undefined;
    readonly idempotencyKey: string;
    readonly consumeSingleUseInTx?: ((client: PoolClient) => Promise<() => void>) | undefined;
  }): Promise<LivingCardScreen> {
    if (input.context.subject) {
      this.subjectByChatAddress.set(input.chatAddress, input.context.subject);
    }
    const proofCheck = await this.requireFreshBuilderProof(
      input.persisted,
      input.context.subject,
      input.chatAddress,
      input.trigger,
      input.actionToken,
    );
    if (!proofCheck.ok) {
      return proofCheck.needPhoneScreen;
    }
    const freshProof = proofCheck.proof;

    if (!this.deps.consentProvider) {
      throw new Error('MAX consentProvider must be configured before submitting an intake request');
    }
    const consent = await this.deps.consentProvider();
    const mapped = toChannelSubmission(input.persisted.state, {
      provider: MAX_PROVIDER,
      environment: input.context.environment,
      consent,
    });
    const sanitizedContextName = sanitizeDisplayName(input.context.displayName);
    const submitContext: P07ChannelContext = {
      ...mapped.context,
      ...(mapped.context.displayName === undefined && sanitizedContextName !== null
        ? { displayName: sanitizedContextName }
        : {}),
    };
    const fallbackAttachments = input.persisted.draftId !== null
      ? this.attachmentIntentIdsBySubject.get(input.context.subject)
      : undefined;

    await this.cancelPendingMediaForChat(input.context.connectionId, input.chatAddress, input.context.subject);
    let markSingleUseCommitted: (() => void) | undefined;
    const receipt = await withTx(this.deps.pool, async (client) => {
      markSingleUseCommitted = await input.consumeSingleUseInTx?.(client);
      const dbAttachments = input.persisted.draftId !== null && this.deps.attachments?.listReadyIntentIds
        ? await this.deps.attachments.listReadyIntentIds(client, input.persisted.draftId)
        : undefined;
      const attachmentIntentIds = input.persisted.draftId !== null
        ? (dbAttachments && dbAttachments.length > 0 ? dbAttachments : fallbackAttachments)
        : undefined;

      const submitted = await this.deps.identity.submitRequest(client, {
        context: submitContext,
        proof: freshProof,
        draftId: input.persisted.draftId,
        ...(attachmentIntentIds && attachmentIntentIds.length > 0 ? { attachmentIntentIds } : {}),
        form: mapped.form,
        idempotencyKey: input.idempotencyKey,
      });
      // P07-MAX: scrub P07ChannelProof в той же транзакции, что и коммит заявки.
      const scrubbed = await this.deps.builderStore.scrubOrDelete({
        client,
        connectionId: input.context.connectionId,
        subject: input.context.subject,
        expectedId: input.persisted.id,
        expectedVersion: input.persisted.stateVersion,
        mode: 'SCRUB',
      });
      if (!scrubbed) {
        throw new IntakeWizardError('STALE_VERSION');
      }
      return submitted;
    });
    markSingleUseCommitted?.();
    this.attachmentIntentIdsBySubject.delete(input.context.subject);
    this.visitDayBySubject.delete(input.context.subject);
    this.liveSearchBySubject.delete(input.context.subject);
    this.pendingWizardFieldBySubject.delete(input.context.subject);

    if (receipt.requestId && this.deps.identity.readRequestDetail) {
      const fakeEvent: VerifiedEvent = {
        provider: MAX_PROVIDER,
        connectionId: input.context.connectionId,
        environment: input.context.environment,
        subject: input.context.subject,
        chatAddress: input.chatAddress,
        externalEventId: input.idempotencyKey,
        kind: 'CALLBACK',
        receivedAt: this.now().toISOString(),
        payloadSha256: '',
        proof: null,
        textBody: null,
        actionToken: input.actionToken ?? null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      };
      const detailScreen = await this.renderRequestDetailScreen(
        fakeEvent,
        submitContext,
        receipt.requestId,
        'OVERVIEW',
        input.trigger,
        `Заявка ${receipt.publicNumber} отправлена`,
      );
      if (detailScreen !== null) {
        return detailScreen;
      }
    }

    const doneMenu = await this.loadDefaultMenuScreen(
      input.context.connectionId,
      input.context.subject,
      1,
      `Заявка ${receipt.publicNumber} успешно оформлена.`,
    );
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: input.context.connectionId,
      chatAddress: input.chatAddress,
      endpointId: this.knownEndpointId(input.context.subject),
      trigger: input.trigger,
      screen: doneMenu,
      actionToken: input.actionToken,
      toast: { text: `Заявка ${receipt.publicNumber} отправлена` },
    });
    return doneMenu;
  }

  private async handleBotStarted(
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    context: P07ChannelContext,
    endpointId: string | null,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    try {
      return await this.handleBotStartedInner(event, metadata, context, endpointId);
    } catch (error) {
      if (error instanceof IntakeWizardError || error instanceof TypographyError || isPermanentRequestFailure(error)) {
        return this.selfHealInteraction(event, context, 'RENDER', error);
      }
      throw error;
    }
  }

  private async handleBotStartedInner(
    event: VerifiedEvent,
    metadata: MaxEnvelopeMetadata,
    context: P07ChannelContext,
    endpointId: string | null,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    this.activeInquiryBySubject.delete(event.subject);
    this.pendingGroupInviteBySubject.delete(event.subject);

    let hint: 'A1_CLAIM' | 'A3_BIND' | null = null;
    let linkNotice: string | undefined;
    if (metadata.startPayload) {
      if (metadata.startPayload.startsWith('link_')) {
        const token = metadata.startPayload.slice('link_'.length);
        let resolved: { readonly linkId: string; readonly token: string } | null = null;
        try {
          resolved = await withTx(this.deps.pool, (client) => this.deps.identity.resolveLinkByToken(client, token));
        } catch (error) {
          if (isPermanentRequestFailure(error)) {
            linkNotice = 'Ссылка устарела или не найдена — оформите заявку в меню ниже.';
          } else {
            throw error;
          }
        }
        if (resolved) {
          this.pendingPostA1ConsentBySubject.delete(event.subject);
          this.pendingLinkBySubject.set(event.subject, {
            kind: 'A1_CLAIM',
            id: resolved.linkId,
            token: resolved.token,
            expiresAtMs: this.now().getTime() + MAX_A2_PROOF_TTL_MS,
          });
          await this.savePendingFlowState(event.connectionId, event.subject, {
            kind: 'A1_CLAIM',
            resolvedId: resolved.linkId,
            token: resolved.token,
          });
          hint = 'A1_CLAIM';
        } else {
          linkNotice = 'Ссылка устарела или не найдена — оформите заявку в меню ниже.';
        }
      } else if (metadata.startPayload.startsWith('phone_')) {
        const token = metadata.startPayload.slice('phone_'.length);
        let resolved: { readonly invitationId: string; readonly ifMatch: string; readonly token: string } | null = null;
        try {
          resolved = await withTx(this.deps.pool, (client) => this.deps.identity.resolvePhoneLinkByToken(client, token));
        } catch (error) {
          if (isPermanentRequestFailure(error)) {
            linkNotice = 'Ссылка устарела или не найдена — оформите заявку в меню ниже.';
          } else {
            throw error;
          }
        }
        if (resolved) {
          this.pendingPostA1ConsentBySubject.delete(event.subject);
          this.pendingLinkBySubject.set(event.subject, {
            kind: 'A3_BIND',
            id: resolved.invitationId,
            token: resolved.token,
            ifMatch: resolved.ifMatch,
            expiresAtMs: this.now().getTime() + MAX_A2_PROOF_TTL_MS,
          });
          await this.savePendingFlowState(event.connectionId, event.subject, {
            kind: 'A3_BIND',
            resolvedId: resolved.invitationId,
            token: resolved.token,
            ifMatch: resolved.ifMatch,
          });
          hint = 'A3_BIND';
        } else {
          linkNotice = 'Ссылка устарела или не найдена — оформите заявку в меню ниже.';
        }
      }
    }

    let resolvedEndpointId = this.knownEndpointId(event.subject, endpointId);
    if (hint === null) {
      await this.clearPendingFlow(event.connectionId, event.subject, 'ALL');
      const activeConsentOutcome = await this.handleActiveAwaitCrossConsent({
        event,
        context,
        endpointId: resolvedEndpointId,
        trigger: 'RENDER',
        forceAnchorDown: true,
        autoLocalScopePrefix: 'max-auto-local-start',
      });
      if (activeConsentOutcome !== null) {
        return activeConsentOutcome;
      }

      const continuation = await withTx(this.deps.pool, (client) =>
        this.deps.identity.continueHistory(client, { context }),
      );
      resolvedEndpointId = this.knownEndpointId(event.subject, continuation.endpointId ?? resolvedEndpointId);
      const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
      if (continuation.crossChannelMode === 'CONSENT_REQUIRED' && continuation.bindingVersion !== null) {
        if (forceLocalOnly) {
          try {
            await withTx(this.deps.pool, (client) =>
              this.deps.identity.changeCrossChannelConsent(client, {
                action: 'DECLINED',
                context,
                expectedBindingVersion: continuation.bindingVersion ?? 1,
                idempotencyKey: deterministicUuid(`max-auto-local-start:${event.connectionId}:${event.externalEventId}`),
              }),
            );
          } catch (error) {
            if (!(error instanceof RequestFailure && error.getStatus() === 409)) {
              throw error;
            }
          }
          await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT');
        } else {
          await this.renderPostA1CrossChannelConsent({
            connectionId: event.connectionId,
            subject: event.subject,
            chatAddress: event.chatAddress,
            endpointId: resolvedEndpointId,
            expectedBindingVersion: continuation.bindingVersion,
            nextIntent: 'MAIN_MENU',
            trigger: 'RENDER',
            forceAnchorDown: true,
          });
          return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
        }
      }

      if (this.deps.identity.evaluateNumberPrompt) {
        const prompt = await withTx(this.deps.pool, (client) =>
          this.deps.identity.evaluateNumberPrompt?.(client, context) ?? Promise.resolve(null),
        );
        if (prompt) {
          const screen = await this.renderOpenNumberPromptScreen(event.subject, prompt);
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: resolvedEndpointId,
            trigger: 'RENDER',
            forceAnchorDown: true,
            screen,
          });
          return { accepted: true, screenKind: 'NUMBER_PROMPT' };
        }
      }
    }

    const tokens = await this.mintNavTokens(event.subject);
    const screen = buildMaxMainMenuScreen({
      stateVersion: 1,
      displayName: context.displayName,
      tokens,
      needPhoneLinkHint: hint,
      miniappContactUrl: this.miniappContactSheetUrl(),
      statusMessage: linkNotice,
    });
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId: resolvedEndpointId,
      trigger: 'RENDER',
      forceAnchorDown: true,
      screen,
    });
    return { accepted: true, screenKind: 'MAIN_MENU' };
  }

  private async handleVerifiedContact(
    event: VerifiedEvent,
    context: P07ChannelContext,
    proof: P07ChannelProof,
    options?: { readonly isAsyncWebhook?: boolean | undefined },
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    try {
      return await this.handleVerifiedContactInner(event, context, proof);
    } catch (error) {
      if (
        options?.isAsyncWebhook === true
        && (error instanceof IntakeWizardError || error instanceof TypographyError || isPermanentRequestFailure(error))
      ) {
        return this.selfHealInteraction(event, context, 'CONTACT', error);
      }
      if (
        options?.isAsyncWebhook !== true
        && (error instanceof IntakeWizardError || error instanceof TypographyError)
      ) {
        return this.selfHealInteraction(event, context, 'CONTACT', error);
      }
      throw error;
    }
  }

  private async handleVerifiedContactInner(
    event: VerifiedEvent,
    context: P07ChannelContext,
    proof: P07ChannelProof,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    this.activeInquiryBySubject.delete(event.subject);
    this.pendingGroupInviteBySubject.delete(event.subject);

    // Разделение потоков А1 (claimChannelLink) и continueHistoryAs (А2/Б*):
    // А1/А3 проверяются ДО D80 evaluateNumberPrompt, чтобы deep-link потоки не перехватывались.
    const persistedPending = await this.deps.builderStore.load(event.connectionId, event.subject);
    const dbPending = persistedPending?.pendingFlow ?? null;
    const memLink = this.getFreshPendingLink(event.subject);
    const pendingA1OrA3 = (dbPending?.kind === 'A1_CLAIM' || dbPending?.kind === 'A3_BIND')
      ? {
          kind: dbPending.kind,
          id: dbPending.resolvedId,
          token: dbPending.token ?? '',
          ifMatch: dbPending.ifMatch,
        }
      : memLink;

    if (pendingA1OrA3?.kind === 'A1_CLAIM') {
      const claimInput: MaxClaimLinkWithPoolInput = {
        context,
        proof,
        linkId: pendingA1OrA3.id,
        token: pendingA1OrA3.token,
        idempotencyKey: deterministicUuid(`max-a1-claim:${event.connectionId}:${event.externalEventId}`),
      };
      try {
        if (this.deps.identity.claimLinkWithPool) {
          const claimWithPool = this.deps.identity.claimLinkWithPool;
          if (claimWithPool.length >= 2) {
            await (claimWithPool as (pool: Pick<Pool, 'connect'>, input: MaxClaimLinkWithPoolInput) => Promise<void>)(
              this.deps.pool,
              claimInput,
            );
          } else {
            await (claimWithPool as (input: MaxClaimLinkWithPoolInput) => Promise<void>)(claimInput);
          }
        } else {
          await withTx(this.deps.pool, (client) =>
            this.deps.identity.claimLink(client, {
              context,
              proof,
              linkId: pendingA1OrA3.id,
              token: pendingA1OrA3.token,
            }),
          );
        }
      } catch (error) {
        if (isPermanentRequestFailure(error) && !isProofOrIdentityContactFailure(error)) {
          await this.clearPendingFlow(event.connectionId, event.subject, 'LINK', persistedPending);
          const screen = await this.loadDefaultMenuScreen(
            event.connectionId,
            event.subject,
            1,
            'Ссылка для привязки устарела или уже использована — вы можете оформить заявку в меню ниже.',
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: this.knownEndpointId(event.subject),
            trigger: 'CONTACT',
            screen,
          });
          return { accepted: true, screenKind: 'MAIN_MENU' };
        }
        throw error;
      }
      await this.clearPendingFlow(event.connectionId, event.subject, 'LINK', persistedPending);
      const screen = await this.loadDefaultMenuScreen(
        event.connectionId,
        event.subject,
        1,
        'Номер подтверждён. Завершите привязку на открытой вкладке сайта FixLevelUp.',
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CONTACT',
        screen,
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    // Поток А3 (phone_<token>): привязка канала к телефонной заявке через bindPhoneEndpoint.
    if (pendingA1OrA3?.kind === 'A3_BIND') {
      if (!this.deps.identity.bindPhoneLinkWithPool && !this.deps.identity.bindPhoneLink) {
        throw new Error('identity.bindPhoneLink is required to complete A3_BIND flow');
      }
      const bindInput = {
        context,
        proof,
        invitationId: pendingA1OrA3.id,
        token: pendingA1OrA3.token,
        ifMatch: pendingA1OrA3.ifMatch ?? '',
        idempotencyKey: deterministicUuid(`max-a3-bind:${event.connectionId}:${event.externalEventId}`),
      };
      let bound: { readonly publicNumber: string };
      try {
        bound = this.deps.identity.bindPhoneLinkWithPool
          ? await this.deps.identity.bindPhoneLinkWithPool(bindInput)
          : await withTx(this.deps.pool, (client) =>
              this.deps.identity.bindPhoneLink?.(client, bindInput) ?? Promise.reject(new Error('bindPhoneLink missing')),
            );
      } catch (error) {
        if (isPermanentRequestFailure(error) && !isProofOrIdentityContactFailure(error)) {
          await this.clearPendingFlow(event.connectionId, event.subject, 'LINK', persistedPending);
          const screen = await this.loadDefaultMenuScreen(
            event.connectionId,
            event.subject,
            1,
            'Ссылка для подключения заявки устарела или уже использована — выберите действие в меню ниже.',
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: this.knownEndpointId(event.subject),
            trigger: 'CONTACT',
            screen,
          });
          return { accepted: true, screenKind: 'MAIN_MENU' };
        }
        throw error;
      }
      await this.clearPendingFlow(event.connectionId, event.subject, 'LINK', persistedPending);
      const screen = await this.loadDefaultMenuScreen(
        event.connectionId,
        event.subject,
        1,
        `Заявка ${bound.publicNumber} успешно подключена к вашему чату MAX.`,
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CONTACT',
        screen,
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    // Завершение пост-А1 согласия CROSS_CHANNEL_CONSENT ('GIVEN') после получения свежего контакта.
    const persistedPostA1Version = dbPending?.kind === 'G1_INVITE' && dbPending.resolvedId === POST_A1_CONSENT_SENTINEL && dbPending.token
      ? Number.parseInt(dbPending.token, 10)
      : undefined;
    const memPostA1 = this.getFreshPendingPostA1Consent(event.subject);
    const pendingPostA1 = persistedPostA1Version !== undefined && Number.isSafeInteger(persistedPostA1Version)
      ? {
          expectedBindingVersion: persistedPostA1Version,
          nextIntent: parsePostConsentIntent(dbPending?.ifMatch) ?? memPostA1?.nextIntent ?? 'MAIN_MENU',
          endpointId: memPostA1?.endpointId ?? null,
        }
      : memPostA1;
    if (pendingPostA1) {
      try {
        await withTx(this.deps.pool, (client) =>
          this.deps.identity.changeCrossChannelConsent(client, {
            action: 'GIVEN',
            context,
            proof,
            expectedBindingVersion: pendingPostA1.expectedBindingVersion,
            idempotencyKey: deterministicUuid(`max-post-a1-consent:${event.connectionId}:${event.externalEventId}`),
          }),
        );
      } catch (error) {
        if (isPermanentRequestFailure(error) && !isProofOrIdentityContactFailure(error)) {
          await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT', persistedPending);
          const screen = await this.loadDefaultMenuScreen(
            event.connectionId,
            event.subject,
            1,
            'Настройка режима истории уже обновлена — выберите нужное действие в меню ниже.',
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: this.knownEndpointId(event.subject, pendingPostA1.endpointId),
            trigger: 'CONTACT',
            screen,
          });
          return { accepted: true, screenKind: 'MAIN_MENU' };
        }
        throw error;
      }
      await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT', persistedPending);
      const endpointId = this.knownEndpointId(event.subject, pendingPostA1.endpointId);
      if (pendingPostA1.nextIntent === 'INTAKE_BUILDER') {
        const draftState = createIntakeBuilderDraftState({
          connectionId: event.connectionId,
          subject: event.subject,
          proof,
        });
        const expected = await this.resolveExistingBuilderExpected(event.connectionId, event.subject);
        const savedVersion = await this.saveBuilderState(draftState, expected ? { expected } : undefined);
        this.resetDraftMemoryState(event.subject);
        const wizardScreen = await this.buildWizardScreen(draftState, savedVersion, 'Общая история заявок подключена.');
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'CONTACT',
          screen: wizardScreen,
        });
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }
      if (pendingPostA1.nextIntent === 'HISTORY') {
        await this.renderRequestListScreen({
          connectionId: event.connectionId,
          subject: event.subject,
          chatAddress: event.chatAddress,
          context,
          page: 1,
          trigger: 'CONTACT',
          endpointId,
        });
        return { accepted: true, screenKind: 'REQUEST_LIST' };
      }
      const menu = await this.loadDefaultMenuScreen(
        event.connectionId,
        event.subject,
        1,
        'Общая история заявок подключена.',
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'CONTACT',
        screen: menu,
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    const activePrompt = this.pendingPromptBySubject.get(event.subject)
      ?? (this.deps.identity.evaluateNumberPrompt
        ? await withTx(this.deps.pool, (client) =>
            this.deps.identity.evaluateNumberPrompt?.(client, context) ?? Promise.resolve(null),
          )
        : null);
    if (activePrompt) {
      this.pendingPromptBySubject.delete(event.subject);
      const screen = await this.handleNumberPromptContact({
        context,
        chatAddress: event.chatAddress,
        promptId: activePrompt.promptId,
        proof,
        idempotencyKey: deterministicUuid(`max-number-prompt:${event.connectionId}:${event.externalEventId}`),
      });
      return { accepted: true, screenKind: screen.kind };
    }

    // Поток А2 / Б* через continueHistoryAs.
    const continuation = await withTx(this.deps.pool, (client) =>
      this.deps.identity.continueHistory(client, { context, proof }),
    );
    const endpointId = this.knownEndpointId(event.subject, continuation.endpointId);

    const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
    const nextIntent: MaxPostConsentIntent = 'INTAKE_BUILDER';

    if (continuation.crossChannelMode === 'CONSENT_REQUIRED' && continuation.bindingVersion !== null) {
      if (forceLocalOnly) {
        try {
          await withTx(this.deps.pool, (client) =>
            this.deps.identity.changeCrossChannelConsent(client, {
              action: 'DECLINED',
              context,
              expectedBindingVersion: continuation.bindingVersion ?? 1,
              idempotencyKey: deterministicUuid(`max-auto-local:${event.connectionId}:${event.externalEventId}`),
            }),
          );
        } catch (error) {
          if (!(error instanceof RequestFailure && error.getStatus() === 409)) {
            throw error;
          }
        }
        await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT', persistedPending);
      } else {
        await withTx(this.deps.pool, (client) =>
          this.deps.inboxRepo.saveAwaitCrossConsentState(client, {
            connectionId: event.connectionId,
            subject: event.subject,
            payload: {
              pendingProof: proof,
              nextIntent,
              expectedBindingVersion: continuation.bindingVersion ?? 1,
            },
            now: this.deps.now?.(),
          }),
        );
        const consentTokens = await this.mintConsentTokens(event.subject);
        const consentScreen = buildMaxCrossChannelConsentScreen({
          stateVersion: 1,
          allowToken: consentTokens.allow,
          localOnlyToken: consentTokens.localOnly,
        });
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'CONTACT',
          screen: consentScreen,
        });
        return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
      }
    }

    // Привязано ('ALLOWED' или 'LOCAL_ONLY'): удерживаем proof в IntakeBuilderDraftState для 04c/submit.
    const draftState = createIntakeBuilderDraftState({
      connectionId: event.connectionId,
      subject: event.subject,
      proof,
    });
    const expected = await this.resolveExistingBuilderExpected(event.connectionId, event.subject);
    const savedVersion = await this.saveBuilderState(draftState, expected ? { expected } : undefined);
    this.resetDraftMemoryState(event.subject);
    const wizardScreen = await this.buildWizardScreen(draftState, savedVersion);
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId,
      trigger: 'CONTACT',
      screen: wizardScreen,
    });
    return { accepted: true, screenKind: 'INTAKE_BUILDER' };
  }

  private async selfHealInteraction(
    event: VerifiedEvent,
    context: P07ChannelContext,
    trigger: LivingCardUpdateTrigger,
    error: unknown,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    this.activeInquiryBySubject.delete(event.subject);
    this.pendingGroupInviteBySubject.delete(event.subject);
    const endpointId = this.knownEndpointId(event.subject);
    const actionToken = trigger === 'CALLBACK' ? (event.actionToken ?? undefined) : undefined;
    if (error instanceof RequestFailure
      && (error.code === 'CHANNEL_PROOF_STALE' || error.code === 'CHANNEL_PROOF_REQUIRED')) {
      const needPhone = await this.buildNeedPhoneMenu(
        event.subject,
        'Срок подтверждения номера истёк — пожалуйста, подтвердите номер телефона в одно касание.',
        context.displayName,
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger,
        screen: needPhone,
        actionToken,
        toast: { text: 'Подтвердите номер в одно касание' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    const persistedRaw = await this.deps.builderStore.load(event.connectionId, event.subject).catch(() => null);
    if (isActiveWizardDraft(persistedRaw) && persistedRaw.proof !== null && isProofFresh(persistedRaw.proof, this.now())) {
      const wizardScreen = await this.buildWizardScreen(
        persistedRaw.state,
        persistedRaw.stateVersion,
        'Экран обновлён до актуального состояния.',
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger,
        screen: wizardScreen,
        actionToken,
        toast: { text: 'Экран обновлён до актуального состояния' },
      });
      return { accepted: true, screenKind: 'INTAKE_BUILDER' };
    }

    const menu = await this.loadDefaultMenuScreen(
      event.connectionId,
      event.subject,
      1,
      'Экран обновлён до актуального состояния.',
    );
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId,
      trigger,
      screen: menu,
      actionToken,
      toast: { text: 'Экран обновлён до актуального состояния' },
    });
    return { accepted: true, screenKind: 'MAIN_MENU' };
  }

  private async handleCallback(
    event: VerifiedEvent,
    context: P07ChannelContext,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const token = event.callbackData ?? '';
    const endpointId = this.knownEndpointId(event.subject);
    if (this.deps.uiActions.peek) {
      const peeked = await this.deps.uiActions.peek({
        token,
        connectionId: event.connectionId,
        subject: event.subject,
      });
      if (peeked.outcome !== 'RESOLVED') {
        await this.runner.handleStaleAction({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'CALLBACK',
          screen: STALE_PLACEHOLDER_SCREEN,
          actionToken: event.actionToken ?? undefined,
        });
        return { accepted: true, screenKind: 'MAIN_MENU' };
      }
      if (peeked.singleUse) {
        if (this.inFlightSingleUseTokens.has(token)) {
          await this.runner.handleStaleAction({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId,
            trigger: 'CALLBACK',
            screen: STALE_PLACEHOLDER_SCREEN,
            actionToken: event.actionToken ?? undefined,
          });
          return { accepted: true, screenKind: 'MAIN_MENU' };
        }
        this.inFlightSingleUseTokens.add(token);
      }
      const consumeState = { consumedInTx: false };
      const consumeSingleUseInTx = peeked.singleUse
        ? async (client: PoolClient): Promise<() => void> => {
            const consumed = await this.deps.uiActions.consume({
              token,
              connectionId: event.connectionId,
              subject: event.subject,
              client,
            });
            if (consumed.outcome !== 'RESOLVED') {
              throw new StaleLivingCardError('TOKEN_STALE');
            }
            return () => {
              consumeState.consumedInTx = true;
            };
          }
        : undefined;
      try {
        let outcome: { readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] };
        try {
          outcome = await this.dispatchCallbackAction(event, context, peeked.action, consumeSingleUseInTx);
        } catch (error) {
          if (error instanceof StaleLivingCardError && error.code === 'TOKEN_STALE') {
            await this.runner.handleStaleAction({
              provider: MAX_PROVIDER,
              connectionId: event.connectionId,
              chatAddress: event.chatAddress,
              endpointId,
              trigger: 'CALLBACK',
              screen: STALE_PLACEHOLDER_SCREEN,
              actionToken: event.actionToken ?? undefined,
            });
            return { accepted: true, screenKind: 'MAIN_MENU' };
          }
          if (error instanceof IntakeWizardError || error instanceof TypographyError || isPermanentRequestFailure(error)) {
            if (peeked.singleUse && !consumeState.consumedInTx) {
              await this.deps.uiActions.consume({
                token,
                connectionId: event.connectionId,
                subject: event.subject,
              }).catch(() => undefined);
            }
            return await this.selfHealInteraction(event, context, 'CALLBACK', error);
          }
          throw error;
        }
        if (peeked.singleUse && !consumeState.consumedInTx) {
          const consumed = await this.deps.uiActions.consume({
            token,
            connectionId: event.connectionId,
            subject: event.subject,
          });
          if (consumed.outcome === 'STALE') {
            this.deps.logger?.event('channel_living_card_failed');
          }
        }
        return outcome;
      } finally {
        if (peeked.singleUse) {
          this.inFlightSingleUseTokens.delete(token);
        }
      }
    }

    const resolved = await this.deps.uiActions.consume({
      token,
      connectionId: event.connectionId,
      subject: event.subject,
    });
    const finalAction = resolved.outcome === 'RESOLVED'
      ? resolved
      : await this.deps.uiActions.resolve({
          token,
          connectionId: event.connectionId,
          subject: event.subject,
        });

    if (finalAction.outcome !== 'RESOLVED') {
      await this.runner.handleStaleAction({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'CALLBACK',
        screen: STALE_PLACEHOLDER_SCREEN,
        actionToken: event.actionToken ?? undefined,
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    try {
      return await this.dispatchCallbackAction(event, context, finalAction.action);
    } catch (error) {
      if (error instanceof IntakeWizardError || error instanceof TypographyError || isPermanentRequestFailure(error)) {
        return this.selfHealInteraction(event, context, 'CALLBACK', error);
      }
      throw error;
    }
  }

  private async maybeGatePostA1ConsentOnCallback(
    event: VerifiedEvent,
    context: P07ChannelContext,
    nextIntent: MaxPostConsentIntent,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] } | null> {
    const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
    const awaitingConsent = await withTx(this.deps.pool, (client) =>
      this.deps.inboxRepo.loadAwaitCrossConsentState(client, {
        connectionId: event.connectionId,
        subject: event.subject,
        now: this.now(),
      }),
    );
    if (awaitingConsent !== null) {
      if (forceLocalOnly) {
        await withTx(this.deps.pool, async (client) => {
          await this.deps.identity.changeCrossChannelConsent(client, {
            action: 'DECLINED',
            context,
            expectedBindingVersion: awaitingConsent.payload.expectedBindingVersion,
            idempotencyKey: deterministicUuid(`max-auto-local-cb:${event.connectionId}:${event.externalEventId}`),
          });
          await this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
            connectionId: event.connectionId,
            subject: event.subject,
            expectedId: awaitingConsent.stateId,
            expectedVersion: awaitingConsent.stateVersion,
            mode: 'SCRUB',
          });
        });
        await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT');
        if (nextIntent === 'INTAKE_BUILDER' && isProofFresh(awaitingConsent.payload.pendingProof, this.now())) {
          const draftState = createIntakeBuilderDraftState({
            connectionId: event.connectionId,
            subject: event.subject,
            proof: awaitingConsent.payload.pendingProof,
          });
          const expected = await this.resolveExistingBuilderExpected(event.connectionId, event.subject);
          await this.saveBuilderState(draftState, expected ? { expected } : undefined);
          this.resetDraftMemoryState(event.subject);
        }
        return null;
      }
      if (isProofFresh(awaitingConsent.payload.pendingProof, this.now())) {
        const consentTokens = await this.mintConsentTokens(event.subject);
        const screen = buildMaxCrossChannelConsentScreen({
          stateVersion: awaitingConsent.stateVersion,
          allowToken: consentTokens.allow,
          localOnlyToken: consentTokens.localOnly,
          needsFreshContact: false,
        });
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: this.knownEndpointId(event.subject),
          trigger: 'CALLBACK',
          screen,
          actionToken: event.actionToken ?? undefined,
          toast: { text: 'Выберите режим истории' },
        });
        return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
      }
      await withTx(this.deps.pool, (client) =>
        this.deps.inboxRepo.scrubAwaitCrossConsentState(client, {
          connectionId: event.connectionId,
          subject: event.subject,
          expectedId: awaitingConsent.stateId,
          expectedVersion: awaitingConsent.stateVersion,
          mode: 'SCRUB',
        }),
      );
      await this.renderPostA1CrossChannelConsent({
        connectionId: event.connectionId,
        subject: event.subject,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        expectedBindingVersion: awaitingConsent.payload.expectedBindingVersion,
        nextIntent,
        trigger: 'CALLBACK',
        actionToken: event.actionToken ?? undefined,
      });
      return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
    }

    const continuation = await withTx(this.deps.pool, (client) =>
      this.deps.identity.continueHistory(client, { context }),
    );
    const endpointId = this.knownEndpointId(event.subject, continuation.endpointId);
    const bindingVersion = continuation.bindingVersion;
    if (continuation.crossChannelMode !== 'CONSENT_REQUIRED' || bindingVersion === null) {
      await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT');
      return null;
    }

    if (forceLocalOnly) {
      await withTx(this.deps.pool, (client) =>
        this.deps.identity.changeCrossChannelConsent(client, {
          action: 'DECLINED',
          context,
          expectedBindingVersion: bindingVersion,
          idempotencyKey: deterministicUuid(`max-auto-local-cb:${event.connectionId}:${event.externalEventId}`),
        }),
      );
      await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT');
      return null;
    }

    await this.renderPostA1CrossChannelConsent({
      connectionId: event.connectionId,
      subject: event.subject,
      chatAddress: event.chatAddress,
      endpointId,
      expectedBindingVersion: bindingVersion,
      nextIntent,
      trigger: 'CALLBACK',
      actionToken: event.actionToken ?? undefined,
    });
    return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
  }

  private async dispatchCallbackAction(
    event: VerifiedEvent,
    context: P07ChannelContext,
    action: { readonly actionKind: string; readonly targetRef: string },
    consumeSingleUseInTx?: (client: PoolClient) => Promise<() => void>,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const { actionKind, targetRef } = action;
    if (actionKind !== 'GROUP_ACTION') {
      this.pendingGroupInviteBySubject.delete(event.subject);
    }
    if (actionKind !== 'INQUIRY_OPEN') {
      this.activeInquiryBySubject.delete(event.subject);
    }
    if (actionKind === 'A2_STEP' && (targetRef === 'CONSENT_GIVEN' || targetRef === 'CONSENT_DECLINED')) {
      const actionKey = event.callbackData || event.externalEventId;
      const screen = await this.resolveCrossChannelConsentChoice({
        context,
        chatAddress: event.chatAddress,
        action: targetRef === 'CONSENT_GIVEN' ? 'GIVEN' : 'DECLINED',
        trigger: 'CALLBACK',
        actionToken: event.actionToken ?? undefined,
        idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
        consumeSingleUseInTx,
      });
      return { accepted: true, screenKind: screen.kind };
    }

    // Пост-А1 проверка CONSENT_REQUIRED на навигационных действиях пользователя (NAV_LIST / INQUIRY_OPEN / WIZARD_START).
    if (actionKind === 'NAV_LIST') {
      const gated = await this.maybeGatePostA1ConsentOnCallback(event, context, 'HISTORY');
      if (gated !== null) { return gated; }
    } else if (actionKind === 'INQUIRY_OPEN') {
      const gated = await this.maybeGatePostA1ConsentOnCallback(event, context, 'MAIN_MENU');
      if (gated !== null) { return gated; }
    } else if (actionKind === 'A2_STEP' && targetRef === 'START') {
      const gated = await this.maybeGatePostA1ConsentOnCallback(event, context, 'INTAKE_BUILDER');
      if (gated !== null) { return gated; }
    }

    if (actionKind === 'A2_STEP' || actionKind === 'A2_TOGGLE_OPTIONAL' || actionKind === 'A2_SUBMIT') {
      return this.handleWizardCallback(event, context, actionKind, targetRef, consumeSingleUseInTx);
    }

    if (actionKind === 'NAV_LIST' || actionKind === 'OPEN_REQUEST' || actionKind === 'SWITCH_TAB') {
      return this.handleRequestsNavCallback(event, context, actionKind, targetRef);
    }

    if (actionKind === 'GROUP_ACTION' || actionKind === 'TOGGLE_E4') {
      return this.handleGroupAndVisibilityCallback(event, context, actionKind, targetRef);
    }

    if (actionKind === 'INQUIRY_OPEN') {
      const requestId = targetRef.startsWith('REQ:') ? targetRef.slice('REQ:'.length) : null;
      let publicNumber: string | undefined;
      if (requestId && this.deps.identity.readRequestDetail) {
        const detail = await withTx(this.deps.pool, (client) =>
          this.deps.identity.readRequestDetail?.(client, { context, requestId }) ?? Promise.resolve(null),
        ).catch(() => null);
        publicNumber = detail?.projection.publicNumber;
      }
      this.activeInquiryBySubject.set(event.subject, { requestId, publicNumber });
      const backToken = requestId
        ? (await this.deps.uiActions.issue({
            connectionId: event.connectionId,
            subject: event.subject,
            actionKind: 'OPEN_REQUEST',
            targetRef: requestId,
            singleUse: false,
          })).token
        : (await this.mintNavTokens(event.subject)).mainMenu;
      const inquiryScreen = buildMaxInquiryFormScreen({
        stateVersion: 1,
        mode: requestId ? 'REQUEST_MESSAGE' : 'CALLBACK_REQUEST',
        publicNumber,
        backToken,
      });
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CALLBACK',
        screen: inquiryScreen,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Форма сообщения' },
      });
      return { accepted: true, screenKind: 'INQUIRY_FORM' };
    }

    if (actionKind === 'REQ_CALLBACK' && targetRef.startsWith('D80_DISMISS:')) {
      const promptId = targetRef.slice('D80_DISMISS:'.length);
      this.pendingPromptBySubject.delete(event.subject);
      if (this.deps.identity.dismissNumberPrompt) {
        await this.deps.identity.dismissNumberPrompt(this.deps.pool, { context, promptId });
      }
      const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, 'Мы напомним позже.');
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CALLBACK',
        screen: menu,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Отложено' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    if (actionKind === 'NAV_MENU' && targetRef === 'HELP') {
      const tokens = await this.mintNavTokens(event.subject);
      const helpScreen = buildMaxHelpScreen({
        stateVersion: 1,
        webPublicOrigin: this.config.webPublicOrigin,
        mainMenuToken: tokens.mainMenu,
      });
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CALLBACK',
        screen: helpScreen,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Помощь' },
      });
      return { accepted: true, screenKind: 'HELP' };
    }

    this.activeInquiryBySubject.delete(event.subject);
    this.pendingGroupInviteBySubject.delete(event.subject);
    await this.clearPendingFlow(event.connectionId, event.subject, 'LINK');
    const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, undefined, undefined, context.displayName);
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId: this.knownEndpointId(event.subject),
      trigger: 'CALLBACK',
      screen: menu,
      actionToken: event.actionToken ?? undefined,
      toast: { text: 'Главное меню' },
    });
    return { accepted: true, screenKind: 'MAIN_MENU' };
  }

  private async handleWizardCallback(
    event: VerifiedEvent,
    context: P07ChannelContext,
    actionKind: 'A2_STEP' | 'A2_TOGGLE_OPTIONAL' | 'A2_SUBMIT',
    targetRef: string,
    consumeSingleUseInTx?: (client: PoolClient) => Promise<() => void>,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const persistedRaw = await this.deps.builderStore.load(event.connectionId, event.subject);
    const persisted = isActiveWizardDraft(persistedRaw) ? persistedRaw : null;
    const endpointId = this.knownEndpointId(event.subject);

    if (actionKind === 'A2_STEP' && targetRef === 'START') {
      await this.clearPendingFlow(event.connectionId, event.subject, 'ALL', persistedRaw);
    }

    if (actionKind === 'A2_STEP' && targetRef === 'CANCEL') {
      await this.cancelPendingMediaForChat(event.connectionId, event.chatAddress, event.subject);
      if (persisted) {
        await this.deps.builderStore.scrubOrDelete({
          connectionId: event.connectionId,
          subject: event.subject,
          expectedId: persisted.id,
          expectedVersion: persisted.stateVersion,
          mode: 'SCRUB',
        });
      }
      this.attachmentIntentIdsBySubject.delete(event.subject);
      this.visitDayBySubject.delete(event.subject);
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, 'Черновик заявки отменён.');
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'CALLBACK',
        screen: menu,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Отменено' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    if (actionKind === 'A2_SUBMIT') {
      if (persisted) {
        const actionKey = event.callbackData || event.externalEventId;
        const screen = await this.submitIntakeBuilder({
          context,
          chatAddress: event.chatAddress,
          persisted,
          trigger: 'CALLBACK',
          actionToken: event.actionToken ?? undefined,
          idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
          consumeSingleUseInTx,
        });
        return { accepted: true, screenKind: screen.kind };
      }
    }

    if (!persisted) {
      const needPhone = await this.buildNeedPhoneMenu(
        event.subject,
        'Чтобы оформить заявку, подтвердите номер телефона в одно касание.',
        context.displayName,
      );
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'CALLBACK',
        screen: needPhone,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Подтвердите номер телефона' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    const proofCheck = await this.requireFreshBuilderProof(
      persisted,
      event.subject,
      event.chatAddress,
      'CALLBACK',
      event.actionToken ?? undefined,
    );
    if (!proofCheck.ok) {
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    if (actionKind === 'A2_STEP' && targetRef === 'START') {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      const screen = await this.buildWizardScreen(persisted.state, persisted.stateVersion);
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'CALLBACK',
        screen,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Оформление заявки' },
      });
      return { accepted: true, screenKind: 'INTAKE_BUILDER' };
    }

    let nextState = persisted.state;
    let statusBanner: string | undefined;
    let toastText: string | undefined;

    if (actionKind === 'A2_TOGGLE_OPTIONAL') {
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, {
        type: 'TOGGLE_DETAILS',
        expanded: !persisted.state.detailsExpanded,
      }).state;
      toastText = nextState.detailsExpanded ? 'Детали раскрыты' : 'Детали скрыты';
    } else if (targetRef === 'NEXT') {
      const stepRes = advanceIntakeWizard(persisted.state, { type: 'NEXT' });
      nextState = stepRes.state;
      if (!stepRes.advanced) {
        statusBanner = `Заполните обязательные поля: ${stepRes.missingRequired.map(intakeRequiredQuestionLabel).join(', ')}`;
        toastText = 'Заполните обязательные поля';
      } else {
        this.liveSearchBySubject.delete(event.subject);
        this.pendingWizardFieldBySubject.delete(event.subject);
        toastText = 'Следующий шаг';
      }
    } else if (targetRef === 'BACK') {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'BACK' }).state;
      toastText = 'Предыдущий шаг';
    } else if (targetRef.startsWith('EDIT:')) {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      const rawStep = targetRef.slice('EDIT:'.length);
      if (!INTAKE_STEP_CODES.includes(rawStep as IntakeStepCode)) {
        throw new IntakeWizardError('MALFORMED');
      }
      nextState = advanceIntakeWizard(persisted.state, { type: 'EDIT_STEP', stepCode: rawStep as IntakeStepCode }).state;
      toastText = 'Редактирование';
    } else if (targetRef.startsWith('CAT:')) {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'SELECT_CATEGORY', categoryId: targetRef.slice('CAT:'.length) }).state;
      toastText = 'Категория выбрана';
    } else if (targetRef.startsWith('BRAND:')) {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'SELECT_BRAND', brandId: targetRef.slice('BRAND:'.length) }).state;
      toastText = 'Бренд выбран';
    } else if (targetRef === 'OTHER_BRAND') {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.set(event.subject, 'OTHER_BRAND');
      statusBanner = 'Напишите название бренда в чат.';
      toastText = 'Введите бренд в чат';
    } else if (targetRef.startsWith('FAULT:')) {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'TOGGLE_FAULT', faultId: targetRef.slice('FAULT:'.length) }).state;
      toastText = 'Поломка обновлена';
    } else if (targetRef === 'OTHER_FAULT') {
      this.liveSearchBySubject.delete(event.subject);
      this.pendingWizardFieldBySubject.set(event.subject, 'OTHER_FAULT');
      statusBanner = 'Опишите неисправность своими словами в чат.';
      toastText = 'Опишите поломку в чат';
    } else if (targetRef.startsWith('DETAIL:')) {
      const rawField = targetRef.slice('DETAIL:'.length);
      const detailPrompts: Readonly<Partial<Record<string, { readonly field: MaxWizardTextField; readonly prompt: string }>>> = {
        OTHER_BRAND: { field: 'OTHER_BRAND', prompt: 'Напишите название бренда в чат.' },
        MODEL_TEXT: { field: 'MODEL_TEXT', prompt: 'Напишите модель техники в чат.' },
        APPROXIMATE_AGE: { field: 'APPROXIMATE_AGE', prompt: 'Напишите примерный возраст техники в годах (число от 0 до 100).' },
        OTHER_FAULT: { field: 'OTHER_FAULT', prompt: 'Опишите неисправность своими словами в чат.' },
        ERROR_CODE: { field: 'ERROR_CODE', prompt: 'Напишите код ошибки в чат.' },
        FAULT_DESCRIPTION: { field: 'FAULT_DESCRIPTION', prompt: 'Напишите комментарий к поломке в чат.' },
        APARTMENT: { field: 'APARTMENT', prompt: 'Напишите номер квартиры в чат.' },
        DISPLAY_NAME: { field: 'DISPLAY_NAME', prompt: 'Напишите, как к вам обращаться, в чат.' },
      };
      const spec = detailPrompts[rawField];
      if (spec) {
        this.liveSearchBySubject.delete(event.subject);
        this.pendingWizardFieldBySubject.set(event.subject, spec.field);
        statusBanner = spec.prompt;
        toastText = 'Введите значение в чат';
      }
    } else if (targetRef.startsWith('DIST:')) {
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, {
        type: 'SET_ADDRESS_DETAILS',
        districtId: targetRef.slice('DIST:'.length),
      }).state;
      toastText = 'Район выбран';
    } else if (targetRef === 'DAY:ASAP') {
      this.pendingWizardFieldBySubject.delete(event.subject);
      this.visitDayBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'SET_ASAP', asSoonAsPossible: true }).state;
      toastText = 'Выбран срочный выезд';
    } else if (targetRef === 'DAY:TODAY' || targetRef === 'DAY:TOMORROW') {
      this.pendingWizardFieldBySubject.delete(event.subject);
      const dayChoice = targetRef === 'DAY:TODAY' ? 'TODAY' : 'TOMORROW';
      const prevPref = this.visitDayBySubject.get(event.subject);
      const switchedDay = prevPref?.day !== dayChoice;
      if (switchedDay && (persisted.state.visit.windows.length > 0 || persisted.state.visit.asSoonAsPossible)) {
        let cleared = advanceIntakeWizard(persisted.state, { type: 'SET_ASAP', asSoonAsPossible: false }).state;
        if (cleared.visit.windows.length > 0) {
          cleared = advanceIntakeWizard(cleared, { type: 'CLEAR_VISIT_WINDOWS' }).state;
        }
        nextState = cleared;
      }
      this.visitDayBySubject.set(event.subject, {
        day: dayChoice,
        ...(switchedDay ? {} : { selectedSlot: prevPref.selectedSlot }),
      });
      statusBanner = 'Теперь выберите удобный интервал времени ниже.';
      toastText = dayChoice === 'TODAY' ? 'Выбрано: сегодня' : 'Выбрано: завтра';
    } else if (targetRef === 'DAY:OTHER') {
      this.pendingWizardFieldBySubject.delete(event.subject);
      const prevPref = this.visitDayBySubject.get(event.subject);
      if (prevPref?.day !== 'OTHER' && (persisted.state.visit.windows.length > 0 || persisted.state.visit.asSoonAsPossible)) {
        let cleared = advanceIntakeWizard(persisted.state, { type: 'SET_ASAP', asSoonAsPossible: false }).state;
        if (cleared.visit.windows.length > 0) {
          cleared = advanceIntakeWizard(cleared, { type: 'CLEAR_VISIT_WINDOWS' }).state;
        }
        nextState = cleared;
      }
      this.visitDayBySubject.set(event.subject, { day: 'OTHER' });
      statusBanner = 'Напишите дату визита в формате ДД.ММ.ГГГГ (например, 25.12.2026) в чат.';
      toastText = 'Введите дату в чат';
    } else if (targetRef.startsWith('SLOT:')) {
      this.pendingWizardFieldBySubject.delete(event.subject);
      const rawSlot = targetRef.slice('SLOT:'.length);
      if (!INTAKE_SLOT_CODES.includes(rawSlot as IntakeSlotCode)) {
        throw new IntakeWizardError('MALFORMED');
      }
      const slot = rawSlot as IntakeSlotCode;
      const dayPref = this.visitDayBySubject.get(event.subject);
      if (dayPref?.day === 'OTHER' && !dayPref.otherDate) {
        statusBanner = 'Сначала укажите дату визита (ДД.ММ.ГГГГ) в чат или выберите Сегодня/Завтра.';
        toastText = 'Укажите дату визита';
      } else {
        const wizardOptions = await this.resolveWizardOptions();
        const timeZone = wizardOptions.timezone ?? 'Europe/Moscow';
        const now = this.now();
        const visitWin = buildVisitWindow({
          now,
          timeZone,
          day: dayPref?.day ?? 'TODAY',
          otherDate: dayPref?.otherDate,
          slot,
        });
        if (Date.parse(visitWin.to) <= now.getTime()) {
          statusBanner = 'Этот интервал уже прошёл — выберите более позднее время или другой день.';
          toastText = 'Интервал уже прошёл';
        } else {
          this.visitDayBySubject.set(event.subject, {
            day: dayPref?.day ?? 'TODAY',
            otherDate: dayPref?.otherDate,
            selectedSlot: slot,
          });
          let updated = advanceIntakeWizard(persisted.state, { type: 'SET_ASAP', asSoonAsPossible: false }).state;
          updated = advanceIntakeWizard(updated, { type: 'CLEAR_VISIT_WINDOWS' }).state;
          nextState = advanceIntakeWizard(updated, { type: 'SET_VISIT_WINDOW', window: visitWin }).state;
          toastText = 'Время выбрано';
        }
      }
    } else if (targetRef === 'NO_CALL') {
      this.pendingWizardFieldBySubject.delete(event.subject);
      nextState = advanceIntakeWizard(persisted.state, { type: 'SET_NO_CALL', noCall: !persisted.state.visit.noCall }).state;
      toastText = nextState.visit.noCall ? 'Режим без звонка включён' : 'Звонки разрешены';
    }

    const savedVersion = nextState === persisted.state
      ? persisted.stateVersion
      : await this.saveBuilderState(nextState, { expected: { id: persisted.id, stateVersion: persisted.stateVersion } });
    const screen = await this.buildWizardScreen(nextState, savedVersion, statusBanner);
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId,
      trigger: 'CALLBACK',
      screen,
      actionToken: event.actionToken ?? undefined,
      toast: { text: toastText ?? 'Готово' },
    });
    return { accepted: true, screenKind: 'INTAKE_BUILDER' };
  }

  private async renderRequestListScreen(input: {
    readonly connectionId: string;
    readonly subject: string;
    readonly chatAddress: string;
    readonly context: P07ChannelContext;
    readonly page: number;
    readonly trigger: LivingCardUpdateTrigger;
    readonly endpointId: string | null;
    readonly actionToken?: string | undefined;
    readonly toastText?: string | undefined;
  }): Promise<LivingCardScreen> {
    let currentPage = Math.max(1, input.page);
    let listed = this.deps.identity.listRequests
      ? await withTx(this.deps.pool, (client) =>
          this.deps.identity.listRequests?.(client, { context: input.context, page: currentPage, pageSize: 4 })
            ?? Promise.resolve({ items: [], totalPages: 1 }),
        )
      : { items: [], totalPages: 1 };
    const effectiveTotalPages = Math.max(1, listed.totalPages);
    if (currentPage > effectiveTotalPages) {
      currentPage = effectiveTotalPages;
      if (this.deps.identity.listRequests) {
        listed = await withTx(this.deps.pool, (client) =>
          this.deps.identity.listRequests?.(client, { context: input.context, page: currentPage, pageSize: 4 })
            ?? Promise.resolve({ items: [], totalPages: 1 }),
        );
      }
    }
    const finalTotalPages = Math.max(1, listed.totalPages);
    currentPage = Math.min(currentPage, finalTotalPages);

    const connectionId = this.deps.material.connectionId;
    const itemsWithTokens: MaxRequestListItem[] = await Promise.all(
      listed.items.slice(0, 4).map(async (item) => {
        const openTok = await this.deps.uiActions.issue({
          connectionId,
          subject: input.subject,
          actionKind: 'OPEN_REQUEST',
          targetRef: item.requestId,
          singleUse: false,
        });
        return { ...item, openToken: openTok.token };
      }),
    );
    const nav = await this.mintNavTokens(input.subject);
    const prevTok = currentPage > 1
      ? (await this.deps.uiActions.issue({
          connectionId,
          subject: input.subject,
          actionKind: 'NAV_LIST',
          targetRef: `PAGE:${String(currentPage - 1)}`,
          singleUse: false,
        })).token
      : undefined;
    const nextTok = currentPage < finalTotalPages
      ? (await this.deps.uiActions.issue({
          connectionId,
          subject: input.subject,
          actionKind: 'NAV_LIST',
          targetRef: `PAGE:${String(currentPage + 1)}`,
          singleUse: false,
        })).token
      : undefined;

    const listScreen = buildMaxRequestListScreen({
      stateVersion: 1,
      items: itemsWithTokens,
      page: currentPage,
      totalPages: finalTotalPages,
      prevPageToken: prevTok,
      nextPageToken: nextTok,
      mainMenuToken: nav.mainMenu,
    });
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: input.connectionId,
      chatAddress: input.chatAddress,
      endpointId: this.knownEndpointId(input.subject, input.endpointId),
      trigger: input.trigger,
      screen: listScreen,
      actionToken: input.actionToken,
      ...(input.toastText ? { toast: { text: input.toastText } } : {}),
    });
    return listScreen;
  }

  private async handleRequestsNavCallback(
    event: VerifiedEvent,
    context: P07ChannelContext,
    actionKind: 'NAV_LIST' | 'OPEN_REQUEST' | 'SWITCH_TAB',
    targetRef: string,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    if (actionKind === 'NAV_LIST') {
      const pageRaw = targetRef.startsWith('PAGE:') ? Number.parseInt(targetRef.slice('PAGE:'.length), 10) : 1;
      const page = Number.isSafeInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1;
      await this.renderRequestListScreen({
        connectionId: event.connectionId,
        subject: event.subject,
        chatAddress: event.chatAddress,
        context,
        page,
        trigger: 'CALLBACK',
        endpointId: this.knownEndpointId(event.subject),
        actionToken: event.actionToken ?? undefined,
        toastText: 'Мои заявки',
      });
      return { accepted: true, screenKind: 'REQUEST_LIST' };
    }

    let requestId = targetRef;
    let activeTab: 'OVERVIEW' | 'DETAILS' = 'OVERVIEW';
    if (actionKind === 'SWITCH_TAB') {
      const sepIdx = targetRef.lastIndexOf(':');
      requestId = sepIdx > 0 ? targetRef.slice(0, sepIdx) : targetRef;
      activeTab = targetRef.endsWith(':DETAILS') ? 'DETAILS' : 'OVERVIEW';
    }

    const detailScreen = await this.renderRequestDetailScreen(
      event,
      context,
      requestId,
      activeTab,
      'CALLBACK',
      actionKind === 'SWITCH_TAB' ? (activeTab === 'DETAILS' ? 'Подробности' : 'Обзор') : 'Открыта заявка',
    );
    if (detailScreen !== null) {
      return { accepted: true, screenKind: 'REQUEST_DETAIL' };
    }
    const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, 'Заявка не найдена.');
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId: this.knownEndpointId(event.subject),
      trigger: 'CALLBACK',
      screen: menu,
      actionToken: event.actionToken ?? undefined,
      toast: { text: 'Заявка не найдена' },
    });
    return { accepted: true, screenKind: 'MAIN_MENU' };
  }

  private async renderRequestDetailScreen(
    event: VerifiedEvent,
    context: P07ChannelContext,
    requestId: string,
    activeTab: 'OVERVIEW' | 'DETAILS',
    trigger: LivingCardUpdateTrigger,
    toastText?: string,
  ): Promise<LivingCardScreen | null> {
    const detail = this.deps.identity.readRequestDetail
      ? await withTx(this.deps.pool, (client) =>
          this.deps.identity.readRequestDetail?.(client, { context, requestId }) ?? Promise.resolve(null),
        )
      : null;
    if (!detail) {
      return null;
    }

    const connectionId = this.deps.material.connectionId;
    const filesCount = detail.projection.files?.length ?? 0;
    const filesSheetUrl = filesCount > 0
      ? this.miniappFilesSheetUrl(
          (await this.deps.uiActions.issue({
            connectionId,
            subject: event.subject,
            actionKind: 'OPEN_FILES_SHEET',
            targetRef: requestId,
            singleUse: false,
            ttlSeconds: UI_ACTION_SHORT_TTL_SECONDS,
          })).token,
        )
      : null;

    const [overviewTab, detailsTab, messageForm, groupAccess, backToList] = await Promise.all([
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'SWITCH_TAB', targetRef: `${requestId}:OVERVIEW`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'SWITCH_TAB', targetRef: `${requestId}:DETAILS`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'INQUIRY_OPEN', targetRef: `REQ:${requestId}`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'GROUP_ACTION', targetRef: `${requestId}:OPEN`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'NAV_LIST', targetRef: 'PAGE:1', singleUse: false }),
    ]);

    const detailScreen = buildMaxRequestDetailScreen({
      stateVersion: 1,
      projection: detail.projection,
      activeTab,
      subView: 'CARD',
      filesSheetUrl,
      tokens: {
        overviewTab: overviewTab.token,
        detailsTab: detailsTab.token,
        messageForm: messageForm.token,
        groupAccess: groupAccess.token,
        backToList: backToList.token,
      },
    });
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId: this.knownEndpointId(event.subject),
      trigger,
      screen: detailScreen,
      actionToken: event.actionToken ?? undefined,
      ...(toastText ? { toast: { text: toastText } } : {}),
    });
    return detailScreen;
  }

  private async handleGroupAndVisibilityCallback(
    event: VerifiedEvent,
    context: P07ChannelContext,
    actionKind: 'GROUP_ACTION' | 'TOGGLE_E4',
    targetRef: string,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const parts = targetRef.split(':');
    const requestId = parts[0] ?? '';
    const subAction = parts[1] ?? 'OPEN';
    const arg = parts[2];

    if (actionKind === 'TOGGLE_E4') {
      if (!VISIBILITY_FIELDS.includes(subAction as (typeof VISIBILITY_FIELDS)[number])) {
        throw new IntakeWizardError('MALFORMED');
      }
      const field = subAction as keyof VisibilitySettings;
      const updated = this.deps.identity.toggleVisibility
        ? await this.deps.identity.toggleVisibility(this.deps.pool, { context, requestId, field })
        : undefined;
      return this.renderDetailSubView(event, context, requestId, 'VISIBILITY_E4', {
        visibility: updated,
        toastText: 'Видимость обновлена',
      });
    }

    if (subAction === 'VISIBILITY') {
      this.pendingGroupInviteBySubject.delete(event.subject);
      return this.renderDetailSubView(event, context, requestId, 'VISIBILITY_E4', {
        toastText: 'Настройки видимости',
      });
    }
    if (subAction === 'ISSUE_INVITE') {
      if (arg) {
        const actionKey = event.callbackData || event.externalEventId;
        const issued = this.deps.identity.issueGroupInvite
          ? await this.deps.identity.issueGroupInvite(this.deps.pool, {
              context,
              requestId,
              targetNumber: arg,
              idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
            })
          : null;
        return this.renderDetailSubView(event, context, requestId, 'GROUP_04A', {
          inviteCode: issued?.inviteCode,
          toastText: 'Приглашение выпущено',
        });
      }
      this.pendingGroupInviteBySubject.set(event.subject, { requestId });
      return this.renderDetailSubView(event, context, requestId, 'GROUP_04A', {
        statusMessage: 'Введите номер телефона участника (+7...) в чат для выпуска приглашения.',
        toastText: 'Введите номер в чат',
      });
    }
    if (subAction === 'REMOVE_CONFIRM' && arg) {
      this.pendingGroupInviteBySubject.delete(event.subject);
      return this.renderDetailSubView(event, context, requestId, 'REMOVE_MEMBER_CONFIRM', {
        memberId: arg,
        toastText: 'Подтвердите удаление',
      });
    }
    if (subAction === 'REMOVE_EXEC' && arg) {
      this.pendingGroupInviteBySubject.delete(event.subject);
      if (this.deps.identity.removeGroupMember) {
        const actionKey = event.callbackData || event.externalEventId;
        await this.deps.identity.removeGroupMember(this.deps.pool, {
          context,
          requestId,
          memberId: arg,
          idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
        });
      }
      return this.renderDetailSubView(event, context, requestId, 'GROUP_04A', {
        statusMessage: 'Участник удалён из группы.',
        toastText: 'Участник удалён',
      });
    }
    if (subAction === 'REVOKE_INVITE' && arg) {
      this.pendingGroupInviteBySubject.delete(event.subject);
      if (this.deps.identity.revokeGroupInvite) {
        const actionKey = event.callbackData || event.externalEventId;
        await this.deps.identity.revokeGroupInvite(this.deps.pool, {
          context,
          requestId,
          invitationId: arg,
          idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
        });
      }
      return this.renderDetailSubView(event, context, requestId, 'GROUP_04A', {
        statusMessage: 'Приглашение отозвано.',
        toastText: 'Приглашение отозвано',
      });
    }
    if (subAction === 'LEAVE_CONFIRM' || subAction === 'LEAVE_GROUP') {
      this.pendingGroupInviteBySubject.delete(event.subject);
      return this.renderDetailSubView(event, context, requestId, 'LEAVE_GROUP_CONFIRM', {
        toastText: 'Подтвердите выход',
      });
    }
    if (subAction === 'LEAVE_EXEC') {
      this.pendingGroupInviteBySubject.delete(event.subject);
      if (this.deps.identity.leaveGroup) {
        const actionKey = event.callbackData || event.externalEventId;
        await this.deps.identity.leaveGroup(this.deps.pool, {
          context,
          requestId,
          idempotencyKey: deterministicUuid(`max-cb-action:${event.connectionId}:${actionKey}`),
        });
      }
      const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, 'Вы вышли из группы доступа.');
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger: 'CALLBACK',
        screen: menu,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Вы вышли из группы' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }
    this.pendingGroupInviteBySubject.delete(event.subject);
    return this.renderDetailSubView(event, context, requestId, 'GROUP_04A', {
      toastText: 'Группа доступа',
    });
  }

  private async renderDetailSubView(
    event: VerifiedEvent,
    context: P07ChannelContext,
    requestId: string,
    subView: MaxDetailSubView,
    extra: {
      readonly visibility?: VisibilitySettings | undefined;
      readonly inviteCode?: string | undefined;
      readonly memberId?: string | undefined;
      readonly statusMessage?: string | undefined;
      readonly toastText?: string | undefined;
    },
    trigger: LivingCardUpdateTrigger = 'CALLBACK',
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    const detail = this.deps.identity.readRequestDetail
      ? await withTx(this.deps.pool, (client) =>
          this.deps.identity.readRequestDetail?.(client, { context, requestId }) ?? Promise.resolve(null),
        )
      : null;
    if (!detail) {
      const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1, 'Заявка не найдена.');
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId: this.knownEndpointId(event.subject),
        trigger,
        screen: menu,
        actionToken: event.actionToken ?? undefined,
        toast: { text: 'Заявка не найдена' },
      });
      return { accepted: true, screenKind: 'MAIN_MENU' };
    }

    const connectionId = this.deps.material.connectionId;
    const visibility: VisibilitySettings = extra.visibility ?? detail.visibility ?? {
      addressVisible: false,
      contactsVisible: false,
      filesVisible: false,
      messagesVisible: false,
      manageAllowed: false,
      notifyOthers: false,
      version: 0,
    };

    const [backToCard, backToList, overviewTab, detailsTab, messageForm, groupAccess, issueInvite, visibilityE4] = await Promise.all([
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'OPEN_REQUEST', targetRef: requestId, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'NAV_LIST', targetRef: 'PAGE:1', singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'SWITCH_TAB', targetRef: `${requestId}:OVERVIEW`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'SWITCH_TAB', targetRef: `${requestId}:DETAILS`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'INQUIRY_OPEN', targetRef: `REQ:${requestId}`, singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'GROUP_ACTION', targetRef: `${requestId}:OPEN`, singleUse: false }),
      subView === 'GROUP_04A'
        ? this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'GROUP_ACTION', targetRef: `${requestId}:ISSUE_INVITE`, singleUse: true })
        : Promise.resolve(undefined),
      subView === 'GROUP_04A' && (extra.visibility ?? detail.visibility) !== undefined
        ? this.deps.uiActions.issue({ connectionId, subject: event.subject, actionKind: 'GROUP_ACTION', targetRef: `${requestId}:VISIBILITY`, singleUse: false })
        : Promise.resolve(undefined),
    ]);

    const toggleVisibility = subView === 'VISIBILITY_E4'
      ? (Object.fromEntries(
          await Promise.all(
            VISIBILITY_FIELDS.map(async (field) => {
              const res = await this.deps.uiActions.issue({
                connectionId,
                subject: event.subject,
                actionKind: 'TOGGLE_E4',
                targetRef: `${requestId}:${field}`,
                singleUse: false,
              });
              return [field, res.token] as const;
            }),
          ),
        ) as Record<keyof VisibilitySettings, string>)
      : undefined;

    const removeMemberEntries = subView === 'GROUP_04A'
      ? await Promise.all(
          (detail.members ?? []).slice(0, 6).map(async (member) => {
            const res = await this.deps.uiActions.issue({
              connectionId,
              subject: event.subject,
              actionKind: 'GROUP_ACTION',
              targetRef: `${requestId}:REMOVE_CONFIRM:${member.membershipId}`,
              singleUse: false,
            });
            return [member.membershipId, res.token] as const;
          }),
        )
      : [];
    const removeMemberTokens = removeMemberEntries.length > 0
      ? Object.fromEntries(removeMemberEntries)
      : undefined;

    const revokeInviteEntries = subView === 'GROUP_04A'
      ? await Promise.all(
          (detail.pendingInvitations ?? []).slice(0, 4).map(async (inv) => {
            const res = await this.deps.uiActions.issue({
              connectionId,
              subject: event.subject,
              actionKind: 'GROUP_ACTION',
              targetRef: `${requestId}:REVOKE_INVITE:${inv.invitationId}`,
              singleUse: true,
            });
            return [inv.invitationId, res.token] as const;
          }),
        )
      : [];
    const revokeInviteTokens = revokeInviteEntries.length > 0
      ? Object.fromEntries(revokeInviteEntries)
      : undefined;

    const leaveGroupToken = subView === 'GROUP_04A' && detail.canLeaveGroup
      ? (await this.deps.uiActions.issue({
          connectionId,
          subject: event.subject,
          actionKind: 'GROUP_ACTION',
          targetRef: `${requestId}:LEAVE_CONFIRM`,
          singleUse: false,
        })).token
      : undefined;

    const confirmLeaveGroup = subView === 'LEAVE_GROUP_CONFIRM'
      ? (await this.deps.uiActions.issue({
          connectionId,
          subject: event.subject,
          actionKind: 'GROUP_ACTION',
          targetRef: `${requestId}:LEAVE_EXEC`,
          singleUse: true,
        })).token
      : undefined;

    const confirmRemoveMember = extra.memberId
      ? (await this.deps.uiActions.issue({
          connectionId,
          subject: event.subject,
          actionKind: 'GROUP_ACTION',
          targetRef: `${requestId}:REMOVE_EXEC:${extra.memberId}`,
          singleUse: true,
        })).token
      : undefined;

    const screen = buildMaxRequestDetailScreen({
      stateVersion: 1,
      projection: detail.projection,
      activeTab: 'OVERVIEW',
      subView,
      visibility,
      inviteCode: extra.inviteCode,
      statusMessage: extra.statusMessage,
      members: detail.members,
      pendingInvitations: detail.pendingInvitations,
      canLeaveGroup: detail.canLeaveGroup,
      pendingRemovalMemberLabel: detail.members?.find((m) => m.membershipId === extra.memberId)?.label,
      tokens: {
        overviewTab: overviewTab.token,
        detailsTab: detailsTab.token,
        messageForm: messageForm.token,
        groupAccess: groupAccess.token,
        backToList: backToList.token,
        backToCard: backToCard.token,
        issueInvite: issueInvite?.token,
        revokeInviteTokens,
        leaveGroup: leaveGroupToken,
        confirmLeaveGroup,
        visibilityE4: visibilityE4?.token,
        confirmRemoveMember,
        removeMemberTokens,
        toggleVisibility,
      },
    });
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId: this.knownEndpointId(event.subject),
      trigger,
      screen,
      actionToken: event.actionToken ?? undefined,
      ...(extra.toastText ? { toast: { text: extra.toastText } } : {}),
    });
    return { accepted: true, screenKind: 'REQUEST_DETAIL' };
  }

  private async handleTextMessage(
    event: VerifiedEvent,
    context: P07ChannelContext,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    try {
      return await this.handleTextMessageInner(event, context);
    } catch (error) {
      if (error instanceof IntakeWizardError || error instanceof TypographyError || isPermanentRequestFailure(error)) {
        return this.selfHealInteraction(event, context, 'MESSAGE', error);
      }
      throw error;
    }
  }

  private async handleTextMessageInner(
    event: VerifiedEvent,
    context: P07ChannelContext,
  ): Promise<{ readonly accepted: true; readonly screenKind: LivingCardScreen['kind'] }> {
    if (this.deps.onStaffAlertLinkCode && event.textBody !== null) {
      const candidate = event.textBody.trim();
      if (/^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$/iu.test(candidate)) {
        const handled = await this.deps.onStaffAlertLinkCode({
          connectionId: event.connectionId,
          subject: event.subject,
          text: candidate,
          sendReply: async (replyText: string) => {
            const currentMaterial = this.deps.resolveMaterial?.() ?? this.deps.material;
            const accessToken = currentMaterial.accessToken;
            if (!accessToken) { return; }
            await this.deps.client.sendUserMessage({
              connectionId: currentMaterial.connectionId,
              accessToken,
              userId: event.subject,
              payload: { text: replyText, format: 'markdown' },
            });
          },
        });
        if (handled) {
          return { accepted: true, screenKind: 'HELP' };
        }
      }
    }
    const knownEp = this.knownEndpointId(event.subject);
    const trimmedText = event.textBody !== null ? event.textBody.trim() : '';
    const pendingInvite = this.pendingGroupInviteBySubject.get(event.subject);
    if (pendingInvite) {
      if (trimmedText.length === 0) {
        return this.renderDetailSubView(
          event,
          context,
          pendingInvite.requestId,
          'GROUP_04A',
          { statusMessage: 'Введите номер телефона участника (например, +79991234567) или вернитесь к заявке.' },
          'MESSAGE',
        );
      }
      try {
        const issued = this.deps.identity.issueGroupInvite
          ? await this.deps.identity.issueGroupInvite(this.deps.pool, {
              context,
              requestId: pendingInvite.requestId,
              targetNumber: trimmedText,
              idempotencyKey: deterministicUuid(`max-group-invite:${event.connectionId}:${event.externalEventId}`),
            })
          : null;
        this.pendingGroupInviteBySubject.delete(event.subject);
        return await this.renderDetailSubView(
          event,
          context,
          pendingInvite.requestId,
          'GROUP_04A',
          { inviteCode: issued?.inviteCode },
          'MESSAGE',
        );
      } catch (error) {
        if (error instanceof RequestFailure && (error.getStatus() === 400 || error.getStatus() === 422)) {
          return this.renderDetailSubView(
            event,
            context,
            pendingInvite.requestId,
            'GROUP_04A',
            { statusMessage: 'Проверьте формат номера телефона (например, +79991234567) и отправьте ещё раз.' },
            'MESSAGE',
          );
        }
        if (isPermanentRequestFailure(error)) {
          this.pendingGroupInviteBySubject.delete(event.subject);
        }
        throw error;
      }
    }
    const activeInquiry = this.activeInquiryBySubject.get(event.subject);
    if (activeInquiry) {
      if (trimmedText.length === 0) {
        this.activeInquiryBySubject.delete(event.subject);
      } else {
        if (this.deps.identity.sendInquiryMessage) {
          await this.deps.identity.sendInquiryMessage(this.deps.pool, {
            context,
            requestId: activeInquiry.requestId,
            text: trimmedText,
            idempotencyKey: deterministicUuid(`max-inquiry:${event.connectionId}:${event.externalEventId}`),
          });
        }
        this.activeInquiryBySubject.delete(event.subject);
        const backToken = activeInquiry.requestId
          ? (await this.deps.uiActions.issue({
              connectionId: event.connectionId,
              subject: event.subject,
              actionKind: 'OPEN_REQUEST',
              targetRef: activeInquiry.requestId,
              singleUse: false,
            })).token
          : (await this.mintNavTokens(event.subject)).mainMenu;
        const screen = buildMaxInquiryFormScreen({
          stateVersion: 1,
          mode: activeInquiry.requestId ? 'REQUEST_MESSAGE' : 'CALLBACK_REQUEST',
          publicNumber: activeInquiry.publicNumber,
          backToken,
          sentNotice: 'Сообщение отправлено. Специалист свяжется с вами в ближайшее время.',
        });
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: knownEp,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'INQUIRY_FORM' };
      }
    }

    const persistWizardTextTransition = async (
      persisted: PersistedBuilderState,
      nextState: IntakeBuilderDraftState,
      banner?: string,
    ): Promise<LivingCardScreen> => {
      if (nextState === persisted.state) {
        return this.buildWizardScreen(persisted.state, persisted.stateVersion, banner);
      }
      const candidateScreen = await this.buildWizardScreen(nextState, persisted.stateVersion + 1, banner);
      try {
        renderMaxLivingCardPayload(candidateScreen, undefined, {
          ...(this.config.botUsername !== undefined ? { botUsername: this.config.botUsername } : {}),
        });
      } catch (error) {
        if (error instanceof TypographyError && error.code === 'TOO_LONG') {
          return this.buildWizardScreen(
            persisted.state,
            persisted.stateVersion,
            'Текст слишком длинный для карточки — сократите описание и отправьте снова.',
          );
        }
        throw error;
      }
      const ver = await this.saveBuilderState(nextState, {
        expected: { id: persisted.id, stateVersion: persisted.stateVersion },
      });
      return ver === persisted.stateVersion + 1
        ? candidateScreen
        : this.buildWizardScreen(nextState, ver, banner);
    };

    const persistedRaw = await this.deps.builderStore.load(event.connectionId, event.subject);
    const persisted = isActiveWizardDraft(persistedRaw) ? persistedRaw : null;
    if (persisted && event.textBody !== null) {
      const proofCheck = await this.requireFreshBuilderProof(
        persisted,
        event.subject,
        event.chatAddress,
        'MESSAGE',
      );
      if (!proofCheck.ok) {
        return { accepted: true, screenKind: 'MAIN_MENU' };
      }
      const text = trimmedText;
      if (text.length === 0) {
        const screen = await this.buildWizardScreen(persisted.state, persisted.stateVersion);
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: knownEp,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }
      const pendingField = this.pendingWizardFieldBySubject.get(event.subject);
      if (pendingField) {
        let nextState = persisted.state;
        let banner: string | undefined;
        let applied = true;
        if (pendingField === 'OTHER_BRAND') {
          this.liveSearchBySubject.delete(event.subject);
          nextState = advanceIntakeWizard(persisted.state, { type: 'SELECT_OTHER_BRAND', brandText: text }).state;
          banner = `Указан бренд: ${text}`;
        } else if (pendingField === 'MODEL_TEXT') {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_MODEL_TEXT', modelText: text }).state;
          banner = 'Модель сохранена.';
        } else if (pendingField === 'APPROXIMATE_AGE') {
          const parsedAge = Number.parseInt(text, 10);
          if (!Number.isSafeInteger(parsedAge) || parsedAge < 0 || parsedAge > 100 || String(parsedAge) !== text) {
            applied = false;
            banner = 'Укажите возраст целым числом от 0 до 100 лет.';
          } else {
            nextState = advanceIntakeWizard(persisted.state, { type: 'SET_APPROXIMATE_AGE', years: parsedAge }).state;
            banner = `Возраст техники: ${String(parsedAge)} лет.`;
          }
        } else if (pendingField === 'OTHER_FAULT') {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_OTHER_DESCRIPTION', otherDescription: text }).state;
          banner = 'Описание поломки сохранено.';
        } else if (pendingField === 'ERROR_CODE') {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_ERROR_CODE', errorCode: text }).state;
          banner = 'Код ошибки сохранён.';
        } else if (pendingField === 'FAULT_DESCRIPTION') {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_FAULT_DESCRIPTION', description: text }).state;
          banner = 'Комментарий сохранён.';
        } else if (pendingField === 'APARTMENT') {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_ADDRESS_DETAILS', apartment: text }).state;
          banner = 'Квартира сохранена.';
        } else {
          nextState = advanceIntakeWizard(persisted.state, { type: 'SET_DISPLAY_NAME', displayName: text }).state;
          banner = 'Имя сохранено.';
        }
        const screen = await persistWizardTextTransition(persisted, nextState, banner);
        if (applied && screen.stateVersion !== persisted.stateVersion) {
          this.pendingWizardFieldBySubject.delete(event.subject);
        }
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: knownEp,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }

      const step: IntakeStepCode = persisted.state.stepCode;
      if (step === 'CARD_1_APPLIANCE') {
        const query = event.textBody.trim();
        const catalog = query.length >= 2 ? await this.resolveWizardOptions() : undefined;
        const brandEntries = (catalog?.brands ?? []).map((b) => ({ ...b, name: b.label }));
        const search = brandEntries.length > 0
          ? matchCatalogLiveSearch(brandEntries, query, { limit: 4 })
          : { query, normalizedQuery: query.toLowerCase(), live: false, matches: [] };
        const exactSingle = search.matches.length === 1
          && normalizeRuSearchText(search.matches[0]?.name ?? '') === normalizeRuSearchText(search.normalizedQuery);
        if (search.live && search.matches.length > 0 && !exactSingle) {
          this.liveSearchBySubject.set(event.subject, { stepCode: 'CARD_1_APPLIANCE', query });
          const screen = await this.buildWizardScreen(
            persisted.state,
            persisted.stateVersion,
            `Найдено брендов: ${String(search.matches.length)}. Выберите подходящий ниже.`,
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: knownEp,
            trigger: 'MESSAGE',
            screen,
          });
          return { accepted: true, screenKind: 'INTAKE_BUILDER' };
        }
        this.liveSearchBySubject.delete(event.subject);
        const matchedBrand = exactSingle ? search.matches[0] : undefined;
        const next = matchedBrand
          ? advanceIntakeWizard(persisted.state, { type: 'SELECT_BRAND', brandId: matchedBrand.id }).state
          : advanceIntakeWizard(persisted.state, { type: 'SELECT_OTHER_BRAND', brandText: event.textBody }).state;
        const screen = await persistWizardTextTransition(
          persisted,
          next,
          matchedBrand ? `Выбран бренд: ${matchedBrand.label}` : undefined,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: knownEp,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }
      if (step === 'CARD_2_FAULT') {
        const query = event.textBody.trim();
        const catalog = query.length >= 2 ? await this.resolveWizardOptions() : undefined;
        const faultEntries = (catalog?.faults ?? []).map((f) => ({ ...f, name: f.label }));
        const search = faultEntries.length > 0
          ? matchCatalogLiveSearch(faultEntries, query, {
              limit: 4,
              categoryId: persisted.state.appliance.categoryId,
            })
          : { query, normalizedQuery: query.toLowerCase(), live: false, matches: [] };
        const exactSingle = search.matches.length === 1
          && normalizeRuSearchText(search.matches[0]?.name ?? '') === normalizeRuSearchText(search.normalizedQuery);
        if (search.live && search.matches.length > 0 && !exactSingle) {
          this.liveSearchBySubject.set(event.subject, { stepCode: 'CARD_2_FAULT', query });
          const screen = await this.buildWizardScreen(
            persisted.state,
            persisted.stateVersion,
            `Найдено симптомов: ${String(search.matches.length)}. Выберите подходящий ниже.`,
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: knownEp,
            trigger: 'MESSAGE',
            screen,
          });
          return { accepted: true, screenKind: 'INTAKE_BUILDER' };
        }
        this.liveSearchBySubject.delete(event.subject);
        const matchedFault = exactSingle ? search.matches[0] : undefined;
        const next = matchedFault
          ? advanceIntakeWizard(persisted.state, { type: 'TOGGLE_FAULT', faultId: matchedFault.id }).state
          : advanceIntakeWizard(persisted.state, { type: 'SET_OTHER_DESCRIPTION', otherDescription: event.textBody }).state;
        const screen = await persistWizardTextTransition(
          persisted,
          next,
          matchedFault ? `Добавлена поломка: ${matchedFault.label}` : undefined,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: knownEp,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }
      if (step === 'CARD_3_VISIT') {
        const customDate = parseCustomVisitDate(event.textBody);
        if (customDate) {
          const wizardOptions = await this.resolveWizardOptions();
          const todayIso = formatTodayIsoInTimeZone(this.now(), wizardOptions.timezone ?? 'Europe/Moscow');
          if (customDate < todayIso) {
            const screen = await this.buildWizardScreen(
              persisted.state,
              persisted.stateVersion,
              'Эта дата уже прошла — укажите сегодняшнюю или будущую дату (ДД.ММ.ГГГГ).',
            );
            await this.updateCard({
              provider: MAX_PROVIDER,
              connectionId: event.connectionId,
              chatAddress: event.chatAddress,
              endpointId: knownEp,
              trigger: 'MESSAGE',
              screen,
            });
            return { accepted: true, screenKind: 'INTAKE_BUILDER' };
          }
          this.visitDayBySubject.set(event.subject, {
            day: 'OTHER',
            otherDate: customDate,
          });
          let nextState = persisted.state;
          if (nextState.visit.asSoonAsPossible) {
            nextState = advanceIntakeWizard(nextState, { type: 'SET_ASAP', asSoonAsPossible: false }).state;
          }
          if (nextState.visit.windows.length > 0) {
            nextState = advanceIntakeWizard(nextState, { type: 'CLEAR_VISIT_WINDOWS' }).state;
          }
          const screen = nextState === persisted.state
            ? await this.buildWizardScreen(
                persisted.state,
                persisted.stateVersion,
                `Выбрана дата ${customDate}. Теперь выберите удобный интервал времени ниже.`,
              )
            : await persistWizardTextTransition(
                persisted,
                nextState,
                `Выбрана дата ${customDate}. Теперь выберите удобный интервал времени ниже.`,
              );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: knownEp,
            trigger: 'MESSAGE',
            screen,
          });
          return { accepted: true, screenKind: 'INTAKE_BUILDER' };
        }
        const parsedAddress = parseStreetAndBuilding(event.textBody);
        if (parsedAddress) {
          const next = advanceIntakeWizard(persisted.state, {
            type: 'SET_ADDRESS',
            street: parsedAddress.street,
            building: parsedAddress.building,
          }).state;
          const screen = await persistWizardTextTransition(persisted, next);
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: knownEp,
            trigger: 'MESSAGE',
            screen,
          });
        } else {
          const screen = await this.buildWizardScreen(
            persisted.state,
            persisted.stateVersion,
            'Укажите улицу и номер дома через запятую, например: Ленина, 10',
          );
          await this.updateCard({
            provider: MAX_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: knownEp,
            trigger: 'MESSAGE',
            screen,
          });
        }
        return { accepted: true, screenKind: 'INTAKE_BUILDER' };
      }
    }

    const activeConsentOutcome = await this.handleActiveAwaitCrossConsent({
      event,
      context,
      endpointId: knownEp,
      trigger: 'MESSAGE',
      autoLocalScopePrefix: 'max-auto-local-msg',
    });
    if (activeConsentOutcome !== null) {
      return activeConsentOutcome;
    }

    const continuation = await withTx(this.deps.pool, (client) =>
      this.deps.identity.continueHistory(client, { context }),
    );
    const endpointId = this.knownEndpointId(event.subject, continuation.endpointId);
    const forceLocalOnly = this.config.forceLocalOnly || this.deps.material.forceLocalOnly === true;
    if (continuation.crossChannelMode === 'CONSENT_REQUIRED' && continuation.bindingVersion !== null) {
      if (forceLocalOnly) {
        await withTx(this.deps.pool, (client) =>
          this.deps.identity.changeCrossChannelConsent(client, {
            action: 'DECLINED',
            context,
            expectedBindingVersion: continuation.bindingVersion ?? 1,
            idempotencyKey: deterministicUuid(`max-auto-local-msg:${event.connectionId}:${event.externalEventId}`),
          }),
        );
        await this.clearPendingFlow(event.connectionId, event.subject, 'POST_A1_CONSENT');
      } else {
        await this.renderPostA1CrossChannelConsent({
          connectionId: event.connectionId,
          subject: event.subject,
          chatAddress: event.chatAddress,
          endpointId,
          expectedBindingVersion: continuation.bindingVersion,
          nextIntent: 'MAIN_MENU',
          trigger: 'MESSAGE',
        });
        return { accepted: true, screenKind: 'CROSS_CHANNEL_CONSENT' };
      }
    }

    if (this.deps.identity.evaluateNumberPrompt) {
      const prompt = await withTx(this.deps.pool, (client) =>
        this.deps.identity.evaluateNumberPrompt?.(client, context) ?? Promise.resolve(null),
      );
      if (prompt) {
        const screen = await this.renderOpenNumberPromptScreen(event.subject, prompt);
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'MESSAGE',
          screen,
        });
        return { accepted: true, screenKind: 'NUMBER_PROMPT' };
      }
    }

    const menu = await this.loadDefaultMenuScreen(event.connectionId, event.subject, 1);
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      chatAddress: event.chatAddress,
      endpointId,
      trigger: 'MESSAGE',
      screen: menu,
    });
    return { accepted: true, screenKind: 'MAIN_MENU' };
  }

  private async flushMediaBatch(
    batch: readonly {
      readonly inboxId: string;
      readonly event: VerifiedEvent;
      readonly metadata: MaxEnvelopeMetadata;
      readonly proof: P07ChannelProof | null;
    }[],
  ): Promise<void> {
    const first = batch[0];
    if (!first) { return; }
    const { event, metadata } = first;
    const mediaKey = `${event.connectionId}:${event.chatAddress}`;
    const startDraftEpoch = this.draftEpochBySubject.get(event.subject) ?? 0;
    const endpointId = this.knownEndpointId(event.subject);
    const sanitizedDisplayName = sanitizeDisplayName(metadata.displayName);
    const context: P07ChannelContext = {
      provider: MAX_PROVIDER,
      connectionId: event.connectionId,
      subject: event.subject,
      environment: event.environment,
      ...(sanitizedDisplayName ? { displayName: sanitizedDisplayName } : {}),
    };

    const inboxState = { closed: false };
    const closeBatchInbox = async (terminalState: 'PROCESSED' | 'IGNORED' = 'PROCESSED'): Promise<void> => {
      if (inboxState.closed) { return; }
      await withTx(this.deps.pool, async (client) => {
        for (const item of batch) {
          await this.deps.inboxRepo.markProcessedAndScrub(client, item.inboxId, terminalState);
        }
      });
      inboxState.closed = true;
    };

    try {
      // Барьер MAX-01: пока привязка в CONSENT_REQUIRED, 04c не открывается и фото не принимаются!
      const awaitingHandled = await this.handleActiveAwaitCrossConsent({
        event,
        context,
        endpointId,
        trigger: 'MEDIA',
        autoLocalScopePrefix: 'max-auto-local-media',
      });
      if (awaitingHandled !== null) {
        await closeBatchInbox('PROCESSED');
        return;
      }

      const persistedRaw = await this.deps.builderStore.load(event.connectionId, event.subject);
      const persisted = isActiveWizardDraft(persistedRaw) ? persistedRaw : null;
      if ((this.draftEpochBySubject.get(event.subject) ?? 0) !== startDraftEpoch) {
        await closeBatchInbox('IGNORED');
        return;
      }
      if (!persisted || persisted.proof === null || !isProofFresh(persisted.proof, this.now()) || !this.deps.attachments) {
        // НИКОГДА не затираем pendingFlow (A1_CLAIM / A3_BIND / POST_A1_CONSENT) при случайном фото!
        if (
          persistedRaw !== null
          && persistedRaw.pendingFlow === null
          && (persistedRaw.proof === null || !isProofFresh(persistedRaw.proof, this.now()))
        ) {
          await this.deps.builderStore.scrubOrDelete({
            connectionId: event.connectionId,
            subject: event.subject,
            expectedId: persistedRaw.id,
            expectedVersion: persistedRaw.stateVersion,
            mode: 'SCRUB',
          });
          this.resetDraftMemoryState(event.subject);
        } else if (persistedRaw === null) {
          await this.scrubExpiredBuilderStateIfNeeded(event.connectionId, event.subject);
        }
        const menu = await this.buildNeedPhoneMenu(
          event.subject,
          'Чтобы прикрепить фотографии, сначала начните оформление заявки и подтвердите номер телефона.',
          context.displayName,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'MEDIA',
          screen: menu,
        });
        await closeBatchInbox('PROCESSED');
        return;
      }

      const proof = persisted.proof;
      let draftId = persisted.draftId;
      let state = persisted.state;
      let publishedCount = 0;
      let rejectedCount = 0;
      let oversizedCount = 0;
      let uploadErrorCount = 0;
      let proofStale = false;
      const accumulatedIntents = draftId !== null
        ? [...(this.attachmentIntentIdsBySubject.get(event.subject) ?? [])]
        : [];
      const attachmentPort = this.deps.attachments;

      for (const item of batch) {
        if (proofStale) { break; }
        for (let attIdx = 0; attIdx < item.event.attachments.length; attIdx += 1) {
          const ref = item.event.attachments[attIdx];
          if (!ref) { continue; }
          let downloaded: DownloadedAttachment;
          try {
            downloaded = await downloadMaxCdnAttachment(
              ref.fileId,
              {
                allowedCdnHostSuffixes: this.config.allowedCdnHostSuffixes,
                maxBytes: this.config.maxDownloadBytes,
                timeoutMs: this.config.downloadTimeoutMs,
                declaredMime: ref.declaredMime,
              },
              { ...this.deps.cdnDeps, logger: this.deps.logger },
            );
          } catch (error) {
            if (error instanceof MaxCdnDownloadError && error.code === 'FILE_TOO_LARGE') {
              oversizedCount += 1;
            } else if (error instanceof MaxCdnDownloadError && error.code === 'DOWNLOAD_FAILED') {
              uploadErrorCount += 1;
            } else {
              rejectedCount += 1;
            }
            continue;
          }

          if ((this.draftEpochBySubject.get(event.subject) ?? 0) !== startDraftEpoch) {
            await closeBatchInbox('IGNORED');
            return;
          }

          let res: { readonly intentId: string; readonly published: boolean; readonly rejected: boolean };
          try {
            if (draftId === null) {
              const openInput: MaxOpenDraftInput = {
                context,
                proof,
                idempotencyKey: deterministicUuid(`max-open-draft:${event.connectionId}:${event.externalEventId}`),
              };
              const opened = attachmentPort.openDraftWithPool
                ? attachmentPort.openDraftWithPool.length >= 2
                  ? await (attachmentPort.openDraftWithPool as (pool: Pick<Pool, 'connect'>, input: MaxOpenDraftInput) => Promise<{ readonly draftId: string }>)(
                      this.deps.pool,
                      openInput,
                    )
                  : await (attachmentPort.openDraftWithPool as (input: MaxOpenDraftInput) => Promise<{ readonly draftId: string }>)(openInput)
                : await withTx(this.deps.pool, (client) => attachmentPort.openDraft(client, openInput));
              draftId = opened.draftId;
            }
            const uploadInput: MaxUploadPhotoInput = {
              context,
              draftId,
              attachment: downloaded,
              idempotencyKey: deterministicUuid(
                `max-upload-photo:${item.event.connectionId}:${item.event.externalEventId}:${String(attIdx)}`,
              ),
            };
            res = attachmentPort.uploadPhotoWithPool
              ? attachmentPort.uploadPhotoWithPool.length >= 2
                ? await (attachmentPort.uploadPhotoWithPool as (pool: Pick<Pool, 'connect'>, input: MaxUploadPhotoInput) => Promise<{ readonly intentId: string; readonly published: boolean; readonly rejected: boolean }>)(
                    this.deps.pool,
                    uploadInput,
                  )
                : await (attachmentPort.uploadPhotoWithPool as (input: MaxUploadPhotoInput) => Promise<{ readonly intentId: string; readonly published: boolean; readonly rejected: boolean }>)(uploadInput)
              : await withTx(this.deps.pool, (client) => attachmentPort.uploadPhoto(client, uploadInput));
          } catch (error) {
            if (error instanceof RequestFailure
              && (error.code === 'CHANNEL_PROOF_STALE' || error.code === 'CHANNEL_PROOF_REQUIRED')) {
              proofStale = true;
              break;
            }
            if (error instanceof RequestFailure && error.code === 'BODY_TOO_LARGE') {
              oversizedCount += 1;
            } else if (error instanceof RequestFailure && error.code === 'UNPROCESSABLE') {
              rejectedCount += 1;
            } else {
              uploadErrorCount += 1;
            }
            continue;
          }

          if (res.published) {
            publishedCount += 1;
            accumulatedIntents.push(res.intentId);
            state = advanceIntakeWizard(state, { type: 'ADD_PHOTO' }).state;
          } else if (res.rejected) {
            rejectedCount += 1;
          }
        }
      }

      if ((this.draftEpochBySubject.get(event.subject) ?? 0) !== startDraftEpoch) {
        await closeBatchInbox('IGNORED');
        return;
      }

      if (proofStale && publishedCount === 0) {
        await this.deps.builderStore.scrubOrDelete({
          connectionId: event.connectionId,
          subject: event.subject,
          expectedId: persisted.id,
          expectedVersion: persisted.stateVersion,
          mode: 'SCRUB',
        }).catch(() => undefined);
        this.resetDraftMemoryState(event.subject);
        const menu = await this.buildNeedPhoneMenu(
          event.subject,
          'Срок подтверждения номера истёк — пожалуйста, подтвердите номер телефона в одно касание.',
          context.displayName,
        );
        await this.updateCard({
          provider: MAX_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId,
          trigger: 'MEDIA',
          screen: menu,
        });
        await closeBatchInbox('PROCESSED');
        return;
      }

      if (accumulatedIntents.length > 0) {
        this.attachmentIntentIdsBySubject.set(event.subject, accumulatedIntents);
      }

      const statusParts: string[] = [];
      if (publishedCount > 0) { statusParts.push(`📎 Добавлено фото: ${String(publishedCount)}`); }
      if (oversizedCount > 0) { statusParts.push('Файл превышает 10 МБ — пожалуйста, отправьте фотографию меньшего размера'); }
      if (rejectedCount > 0) { statusParts.push('Принимаются только фотографии JPEG, PNG или WebP'); }
      if (uploadErrorCount > 0 || proofStale) {
        statusParts.push('Не удалось загрузить фотографию — попробуйте ещё раз');
      }

      let updatedState = { ...state, draftId };
      let updatedVersion = persisted.stateVersion;
      let expectedTarget: { readonly id: string; readonly stateVersion: number } = {
        id: persisted.id,
        stateVersion: persisted.stateVersion,
      };
      let savedBuilderState = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          updatedVersion = await this.saveBuilderState(
            updatedState,
            { draftId: updatedState.draftId, expected: expectedTarget },
          );
          savedBuilderState = true;
          break;
        } catch (error) {
          if (error instanceof IntakeWizardError && error.code === 'STALE_VERSION') {
            const latest = await this.deps.builderStore.load(event.connectionId, event.subject);
            if (!isActiveWizardDraft(latest)) {
              await closeBatchInbox('PROCESSED');
              return;
            }
            const mergedDraftId = latest.draftId ?? draftId;
            updatedState = {
              ...latest.state,
              draftId: mergedDraftId,
              fault: {
                ...latest.state.fault,
                photoCount: latest.state.fault.photoCount + publishedCount,
              },
            };
            updatedVersion = latest.stateVersion;
            expectedTarget = { id: latest.id, stateVersion: latest.stateVersion };
            if (attempt < 2) {
              continue;
            }
            throw error;
          }
          throw error;
        }
      }
      if (!savedBuilderState) {
        throw new IntakeWizardError('STALE_VERSION');
      }

      if ((this.draftEpochBySubject.get(event.subject) ?? 0) !== startDraftEpoch) {
        await closeBatchInbox('IGNORED');
        return;
      }
      const screen = await this.buildWizardScreen(
        updatedState,
        updatedVersion,
        statusParts.join('. ') || undefined,
      );
      if ((this.draftEpochBySubject.get(event.subject) ?? 0) !== startDraftEpoch) {
        await closeBatchInbox('IGNORED');
        return;
      }
      await this.updateCard({
        provider: MAX_PROVIDER,
        connectionId: event.connectionId,
        chatAddress: event.chatAddress,
        endpointId,
        trigger: 'MEDIA',
        screen,
      });
      await closeBatchInbox('PROCESSED');
    } catch {
      this.deps.logger?.event('channel_inbox_failed');
      if (!inboxState.closed) {
        try {
          await closeBatchInbox('IGNORED');
        } catch {
          this.deps.logger?.event('channel_inbox_failed');
        }
      }
    } finally {
      for (const item of batch) {
        this.inFlightInboxIds.delete(item.inboxId);
      }
      if (this.mediaCoalescer.pending(mediaKey) === 0) {
        this.activeMediaKeys.delete(mediaKey);
      }
    }
  }

  private async requireFreshBuilderProof(
    persisted: PersistedBuilderState,
    subject: string,
    chatAddress: string,
    trigger: LivingCardUpdateTrigger,
    actionToken?: string,
    displayName?: string,
  ): Promise<
    | { readonly ok: true; readonly proof: P07ChannelProof }
    | { readonly ok: false; readonly needPhoneScreen: LivingCardScreen }
  > {
    if (persisted.proof !== null && isProofFresh(persisted.proof, this.now())) {
      return { ok: true, proof: persisted.proof };
    }
    const connectionId = persisted.state.connectionId;
    await this.deps.builderStore.scrubOrDelete({
      connectionId,
      subject,
      expectedId: persisted.id,
      expectedVersion: persisted.stateVersion,
      mode: 'SCRUB',
    });
    this.resetDraftMemoryState(subject);
    const needPhone = await this.buildNeedPhoneMenu(
      subject,
      'Срок подтверждения номера истёк — пожалуйста, подтвердите номер телефона в одно касание.',
      displayName,
    );
    await this.updateCard({
      provider: MAX_PROVIDER,
      connectionId,
      chatAddress,
      endpointId: this.knownEndpointId(subject),
      trigger,
      screen: needPhone,
      actionToken,
      ...(actionToken ? { toast: { text: 'Подтвердите номер в одно касание' } } : {}),
    });
    return { ok: false, needPhoneScreen: needPhone };
  }

  private async renderOpenNumberPromptScreen(
    subject: string,
    prompt: { readonly promptId: string; readonly maskedNumber: string },
  ): Promise<LivingCardScreen> {
    this.pendingPromptBySubject.set(subject, prompt);
    const connectionId = this.deps.material.connectionId;
    const [dismiss, nav] = await Promise.all([
      this.deps.uiActions.issue({
        connectionId,
        subject,
        actionKind: 'REQ_CALLBACK',
        targetRef: `D80_DISMISS:${prompt.promptId}`,
        singleUse: true,
      }),
      this.mintNavTokens(subject),
    ]);
    return buildMaxNumberPromptScreen({
      stateVersion: 1,
      maskedNumber: prompt.maskedNumber,
      dismissToken: dismiss.token,
      mainMenuToken: nav.mainMenu,
      miniappContactUrl: this.miniappContactSheetUrl(),
    });
  }

  private async buildNeedPhoneMenu(
    subject: string,
    statusMessage: string,
    displayName?: string | null,
  ): Promise<LivingCardScreen> {
    const tokens = await this.mintNavTokens(subject);
    return buildMaxMainMenuScreen({
      stateVersion: 1,
      displayName,
      tokens,
      needPhoneLinkHint: 'PHONE_REQUIRED',
      miniappContactUrl: this.miniappContactSheetUrl(),
      statusMessage,
    });
  }

  private async buildWizardScreen(
    state: IntakeBuilderDraftState,
    stateVersion: number,
    statusBanner?: string,
  ): Promise<LivingCardScreen> {
    const connectionId = this.deps.material.connectionId;
    const subject = state.subject;
    const issueStep = (targetRef: string, singleUse = false) =>
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_STEP', targetRef, singleUse });

    const [
      toggleOptional,
      nextStep,
      prevStep,
      cancel,
      otherBrand,
      otherFault,
      dayAsap,
      dayToday,
      dayTomorrow,
      dayOther,
      slotMorning,
      slotDay,
      slotEvening,
      slotNight,
      toggleNoCall,
      editStep1,
      editStep2,
      editStep3,
      submit,
      detailModel,
      detailAge,
      detailErrorCode,
      detailDescription,
      detailApartment,
      detailDisplayName,
    ] = await Promise.all([
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_TOGGLE_OPTIONAL', targetRef: state.stepCode, singleUse: false }),
      issueStep('NEXT'),
      state.stepCode === 'CARD_2_FAULT' || state.stepCode === 'CARD_3_VISIT' ? issueStep('BACK') : Promise.resolve(undefined),
      issueStep('CANCEL', true),
      state.stepCode === 'CARD_1_APPLIANCE' ? issueStep('OTHER_BRAND') : Promise.resolve(undefined),
      state.stepCode === 'CARD_2_FAULT' ? issueStep('OTHER_FAULT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('DAY:ASAP') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('DAY:TODAY') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('DAY:TOMORROW') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('DAY:OTHER') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('SLOT:MORNING') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('SLOT:DAY') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('SLOT:EVENING') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('SLOT:NIGHT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' ? issueStep('NO_CALL') : Promise.resolve(undefined),
      state.stepCode === 'CARD_4_PREVIEW' ? issueStep('EDIT:CARD_1_APPLIANCE') : Promise.resolve(undefined),
      state.stepCode === 'CARD_4_PREVIEW' ? issueStep('EDIT:CARD_2_FAULT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_4_PREVIEW' ? issueStep('EDIT:CARD_3_VISIT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_4_PREVIEW'
        ? this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_SUBMIT', targetRef: 'SUBMIT', singleUse: true })
        : Promise.resolve(undefined),
      state.stepCode === 'CARD_1_APPLIANCE' && state.detailsExpanded ? issueStep('DETAIL:MODEL_TEXT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_1_APPLIANCE' && state.detailsExpanded ? issueStep('DETAIL:APPROXIMATE_AGE') : Promise.resolve(undefined),
      state.stepCode === 'CARD_2_FAULT' && state.detailsExpanded ? issueStep('DETAIL:ERROR_CODE') : Promise.resolve(undefined),
      state.stepCode === 'CARD_2_FAULT' && state.detailsExpanded ? issueStep('DETAIL:FAULT_DESCRIPTION') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' && state.detailsExpanded ? issueStep('DETAIL:APARTMENT') : Promise.resolve(undefined),
      state.stepCode === 'CARD_3_VISIT' && state.detailsExpanded ? issueStep('DETAIL:DISPLAY_NAME') : Promise.resolve(undefined),
    ]);

    const wizardOptions = await this.resolveWizardOptions();
    const categoryFaults = state.appliance.categoryId
      ? (wizardOptions.faults ?? []).filter((f) => !f.categoryId || f.categoryId === state.appliance.categoryId)
      : (wizardOptions.faults ?? []);

    const activeSearch = this.liveSearchBySubject.get(subject);
    let visibleBrands: readonly MaxIntakeCatalogOption[] | undefined;
    if (state.stepCode === 'CARD_1_APPLIANCE' && activeSearch?.stepCode === 'CARD_1_APPLIANCE') {
      const search = matchCatalogLiveSearch(
        (wizardOptions.brands ?? []).map((b) => ({ ...b, name: b.label })),
        activeSearch.query,
        { limit: 4 },
      );
      if (search.matches.length > 0) {
        visibleBrands = search.matches;
      }
    }

    let visibleFaults: readonly MaxIntakeCatalogOption[] | undefined;
    if (state.stepCode === 'CARD_2_FAULT' && activeSearch?.stepCode === 'CARD_2_FAULT') {
      const search = matchCatalogLiveSearch(
        categoryFaults.map((f) => ({ ...f, name: f.label })),
        activeSearch.query,
        { limit: 4, categoryId: state.appliance.categoryId },
      );
      if (search.matches.length > 0) {
        visibleFaults = search.matches;
      }
    }

    const optionEntries: (readonly [string, string])[] = [];
    if (state.stepCode === 'CARD_1_APPLIANCE') {
      for (const cat of (wizardOptions.categories ?? []).slice(0, 4)) {
        const res = await issueStep(`CAT:${cat.id}`);
        optionEntries.push([`cat:${cat.id}`, res.token]);
      }
      for (const brand of (visibleBrands ?? wizardOptions.brands ?? []).slice(0, 4)) {
        const res = await issueStep(`BRAND:${brand.id}`);
        optionEntries.push([`brand:${brand.id}`, res.token]);
      }
    }
    if (state.stepCode === 'CARD_2_FAULT') {
      for (const fault of (visibleFaults ?? categoryFaults).slice(0, 4)) {
        const res = await issueStep(`FAULT:${fault.id}`);
        optionEntries.push([`fault:${fault.id}`, res.token]);
      }
    }
    if (state.stepCode === 'CARD_3_VISIT' && state.detailsExpanded) {
      for (const dist of (wizardOptions.districts ?? []).slice(0, 4)) {
        const res = await issueStep(`DIST:${dist.id}`);
        optionEntries.push([`district:${dist.id}`, res.token]);
      }
    }

    let estimatePreview: EstimatePreviewResult | null = null;
    if (state.stepCode === 'CARD_4_PREVIEW') {
      if (this.deps.estimatePreviewSource && wizardOptions.cityId && state.appliance.categoryId) {
        estimatePreview = await loadIntakeEstimatePreview(this.deps.estimatePreviewSource, {
          now: this.now(),
          cityId: wizardOptions.cityId,
          cityTimeZone: wizardOptions.timezone ?? 'Europe/Moscow',
          categoryId: state.appliance.categoryId,
          faultIds: state.fault.faultIds,
          otherDescription: state.fault.otherDescription,
          asSoonAsPossible: state.visit.asSoonAsPossible,
          visitWindows: state.visit.windows,
        });
      } else if (this.deps.estimateSource) {
        const useFallbackFaultIds = state.fault.faultIds.length === 0 && !state.fault.otherDescription;
        estimatePreview = calculateIntakeEstimatePreview({
          ...this.deps.estimateSource,
          now: this.now(),
          categoryId: state.appliance.categoryId ?? this.deps.estimateSource.categoryId,
          faultIds: useFallbackFaultIds ? this.deps.estimateSource.faultIds : state.fault.faultIds,
          otherDescription: state.fault.otherDescription,
          asSoonAsPossible: state.visit.asSoonAsPossible,
          visitWindows: state.visit.windows,
        });
      }
    }

    const visitPref = this.visitDayBySubject.get(subject);
    return buildMaxIntakeBuilderScreen({
      state,
      stateVersion,
      categories: wizardOptions.categories,
      brands: wizardOptions.brands,
      visibleBrands,
      faults: categoryFaults,
      visibleFaults,
      districts: wizardOptions.districts,
      selectedDay: visitPref?.day,
      selectedSlot: visitPref?.selectedSlot,
      cityTimeZone: wizardOptions.timezone ?? 'Europe/Moscow',
      estimatePreview,
      slotSurcharges: wizardOptions.slotSurcharges,
      statusBanner,
      optionTokens: Object.fromEntries(optionEntries),
      tokens: {
        toggleOptional: toggleOptional.token,
        nextStep: nextStep.token,
        prevStep: prevStep?.token,
        cancel: cancel.token,
        otherBrand: otherBrand?.token,
        otherFault: otherFault?.token,
        dayAsap: dayAsap?.token,
        dayToday: dayToday?.token,
        dayTomorrow: dayTomorrow?.token,
        dayOther: dayOther?.token,
        slotMorning: slotMorning?.token,
        slotDay: slotDay?.token,
        slotEvening: slotEvening?.token,
        slotNight: slotNight?.token,
        toggleNoCall: toggleNoCall?.token,
        editStep1: editStep1?.token,
        editStep2: editStep2?.token,
        editStep3: editStep3?.token,
        submit: submit?.token,
        detailModel: detailModel?.token,
        detailAge: detailAge?.token,
        detailErrorCode: detailErrorCode?.token,
        detailDescription: detailDescription?.token,
        detailApartment: detailApartment?.token,
        detailDisplayName: detailDisplayName?.token,
      },
    });
  }

  private async mintNavTokens(subject: string): Promise<{
    readonly newRequest: string;
    readonly myRequests: string;
    readonly callbackInquiry: string;
    readonly help: string;
    readonly mainMenu: string;
  }> {
    const connectionId = this.deps.material.connectionId;
    const [newRequest, myRequests, callbackInquiry, help, mainMenu] = await Promise.all([
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_STEP', targetRef: 'START', singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'NAV_LIST', targetRef: 'PAGE:1', singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'INQUIRY_OPEN', targetRef: 'CALLBACK', singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'NAV_MENU', targetRef: 'HELP', singleUse: false }),
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'NAV_MENU', targetRef: 'MAIN', singleUse: false }),
    ]);
    return {
      newRequest: newRequest.token,
      myRequests: myRequests.token,
      callbackInquiry: callbackInquiry.token,
      help: help.token,
      mainMenu: mainMenu.token,
    };
  }

  private async mintConsentTokens(subject: string): Promise<{ readonly allow: string; readonly localOnly: string }> {
    const connectionId = this.deps.material.connectionId;
    const [allow, localOnly] = await Promise.all([
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_STEP', targetRef: 'CONSENT_GIVEN', singleUse: true }),
      this.deps.uiActions.issue({ connectionId, subject, actionKind: 'A2_STEP', targetRef: 'CONSENT_DECLINED', singleUse: true }),
    ]);
    return { allow: allow.token, localOnly: localOnly.token };
  }

  private async loadDefaultMenuScreen(
    _connectionId: string,
    subject: string,
    stateVersion: number,
    statusMessage?: string,
    existingTokens?: { readonly newRequest: string; readonly myRequests: string; readonly callbackInquiry: string; readonly help: string },
    displayName?: string,
  ): Promise<LivingCardScreen> {
    const tokens = existingTokens ?? await this.mintNavTokens(subject);
    return buildMaxMainMenuScreen({
      stateVersion,
      tokens,
      statusMessage,
      displayName,
    });
  }

  private miniappContactSheetUrl(): string {
    const origin = this.config.miniappOrigin.replace(/\/$/u, '');
    return `${origin}/max/request#c=${this.deps.material.connectionId.toLowerCase()}`;
  }

  private miniappFilesSheetUrl(actionToken: string): string {
    const origin = this.config.miniappOrigin.replace(/\/$/u, '');
    return `${origin}/max/files#ui=${actionToken}&c=${this.deps.material.connectionId.toLowerCase()}`;
  }
}
