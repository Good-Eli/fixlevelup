/**
 * P07-VK · движок «Живого пульта» (Single Living Card) стандарта
 * «Спокойный премиум-сервис»: валидация клавиатуры VK `inline: true`,
 * `Anchor-Down Reissue` (`D110`), 24-часовое окно VK (`23h50m` + `909`/`15`),
 * эталонные экраны режима `D105` (`D105_NOTICE`, `HELP`, `MAINTENANCE_STUB`),
 * мягкое самовосстановление (`STALE_ACTION_TOAST`) и out-of-tx `Tx 2` в `commitCard`
 * (docs/P07-VK-CONTRACT.md §3.1, §4.2–§4.3, §5.1–§5.3).
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import {
  LIVING_CARD_LOCK_SQL,
  LivingCardRunner,
  STALE_ACTION_TOAST,
  livingCardLayoutViolations,
  normalizeMicroToast,
  selectLivingCardMode,
  StaleLivingCardError,
  type LivingCardCommitInput,
  type LivingCardCommitResult,
  type LivingCardRow,
  type LivingCardStateStore,
  type LivingCardTransportPort,
  type LivingCardUpdateResult,
  type UiActionStore,
} from '../shared/living-card-runner.js';
import {
  VK_CAPABILITIES,
  type LivingButtonStyle,
  type LivingCardButton,
  type LivingCardCapabilities,
  type LivingCardRendererPort,
  type LivingCardScreen,
  type RenderedLivingCard,
  type VerifiedEvent,
} from '../shared/ports.js';
import { bold, italic, plain, type FormattedText, type TextSpan } from '../shared/typography.js';
import { computeVkRandomId } from './vk.adapter.js';
import { VkApiError, VkBotApiClient } from './vk.client.js';
import { formatVkMessage, truncateUtf16Safe } from './vk.format.js';
import {
  InFlightInboxCoordinator,
  VkInboxRepository,
  markVkInboxProcessedAndScrub,
  vkDedupeKey,
  withTx,
} from './vk.inbox.js';
import {
  VK_EXTERNAL_CALL_TIMEOUT_MS,
  VK_PROVIDER,
  type VkButtonColor,
  type VkConnectionConfig,
  type VkEnvelopeMetadata,
  type VkInlineButton,
  type VkInlineKeyboard,
} from './vk.types.js';

export const VK_KEYBOARD_MAX_ROWS = 6;
export const VK_KEYBOARD_MAX_TOTAL_BUTTONS = 10;
export const VK_KEYBOARD_MAX_BUTTONS_PER_ROW = 5;
export const VK_KEYBOARD_MAX_LINK_ROW_BUTTONS = 2;
export const VK_KEYBOARD_MAX_LABEL_UTF16 = 40;
export const VK_KEYBOARD_MAX_PAYLOAD_BYTES = 255;

export type VkKeyboardViolation =
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_BUTTONS'
  | 'TOO_MANY_BUTTONS_PER_ROW'
  | 'LINK_OR_APP_ROW_TOO_WIDE'
  | 'LABEL_EMPTY_OR_TOO_LONG'
  | 'PAYLOAD_TOO_LONG'
  | 'TOO_MANY_PRIMARY_BUTTONS'
  | 'NEGATIVE_NOT_ALLOWED'
  | 'LINK_OR_APP_HAS_COLOR';

export class VkLivingCardLayoutError extends Error {
  constructor(readonly violations: readonly string[]) {
    super(`VK Living Card layout invalid: ${violations.join(',')}`);
    this.name = 'VkLivingCardLayoutError';
  }
}

export function isOpenLinkOrApp(button: VkInlineButton): boolean {
  return button.action.type === 'open_link' || button.action.type === 'open_app';
}

export function truncateVkButtonLabel(label: string): string {
  const trimmed = label.replace(/[\r\n\t]+/gu, ' ').trim();
  return truncateUtf16Safe(trimmed, VK_KEYBOARD_MAX_LABEL_UTF16);
}

/** Строгий валидатор клавиатуры VK `inline: true` (`P07-VK-CONTRACT.md §4.2`). */
export function validateVkInlineKeyboard(
  keyboard: VkInlineKeyboard,
  options?: { readonly allowNegative?: boolean | undefined },
): readonly VkKeyboardViolation[] {
  const violations: VkKeyboardViolation[] = [];
  if (keyboard.buttons.length > VK_KEYBOARD_MAX_ROWS) {
    violations.push('TOO_MANY_ROWS');
  }

  let totalButtons = 0;
  let primaryCount = 0;

  for (const row of keyboard.buttons) {
    totalButtons += row.length;
    if (row.length > VK_KEYBOARD_MAX_BUTTONS_PER_ROW) {
      violations.push('TOO_MANY_BUTTONS_PER_ROW');
    }
    if (row.some(isOpenLinkOrApp) && row.length > VK_KEYBOARD_MAX_LINK_ROW_BUTTONS) {
      violations.push('LINK_OR_APP_ROW_TOO_WIDE');
    }

    for (const button of row) {
      const label = button.action.label;
      if (label.length < 1 || label.length > VK_KEYBOARD_MAX_LABEL_UTF16) {
        violations.push('LABEL_EMPTY_OR_TOO_LONG');
      }
      if (button.action.type === 'callback') {
        if (Buffer.byteLength(button.action.payload, 'utf8') > VK_KEYBOARD_MAX_PAYLOAD_BYTES) {
          violations.push('PAYLOAD_TOO_LONG');
        }
        const color = 'color' in button ? button.color : undefined;
        if (color === 'primary') {
          primaryCount += 1;
        }
        if (color === 'negative' && options?.allowNegative !== true) {
          violations.push('NEGATIVE_NOT_ALLOWED');
        }
      } else if ('color' in button && (button as { readonly color?: unknown }).color !== undefined) {
        violations.push('LINK_OR_APP_HAS_COLOR');
      }
    }
  }

  if (totalButtons > VK_KEYBOARD_MAX_TOTAL_BUTTONS) {
    violations.push('TOO_MANY_BUTTONS');
  }
  if (primaryCount > 1) {
    violations.push('TOO_MANY_PRIMARY_BUTTONS');
  }

  return violations;
}

function mapButtonColor(style: LivingButtonStyle, primaryBudget: { used: boolean }): VkButtonColor {
  if (style === 'danger') {
    return 'negative';
  }
  if (style === 'primary' || style === 'success') {
    if (!primaryBudget.used) {
      primaryBudget.used = true;
      return 'primary';
    }
    return 'secondary';
  }
  return 'secondary';
}

function toSpans(text: FormattedText): readonly TextSpan[] {
  if (typeof text === 'string') {
    return [plain(text)];
  }
  return text;
}

function compileScreenTextSpans(screen: LivingCardScreen): readonly TextSpan[] {
  const spans: TextSpan[] = [];
  spans.push(...toSpans(screen.title));

  if (screen.subtitle !== undefined) {
    spans.push(plain('\n\n'));
    spans.push(...toSpans(screen.subtitle));
  }

  if (screen.summaryRows.length > 0) {
    spans.push(plain('\n'));
    for (const row of screen.summaryRows) {
      spans.push(plain('\n'));
      spans.push(...toSpans(row.label));
      spans.push(plain(': '));
      spans.push(...toSpans(row.value));
    }
  }

  for (const section of screen.sections) {
    spans.push(plain('\n\n'));
    spans.push(...toSpans(section.title));
    for (const row of section.rows) {
      spans.push(plain('\n'));
      spans.push(...toSpans(row.label));
      spans.push(plain(': '));
      spans.push(...toSpans(row.value));
    }
    if (section.bodyLines !== undefined) {
      for (const line of section.bodyLines) {
        spans.push(plain('\n'));
        spans.push(...toSpans(line));
      }
    }
  }

  return spans;
}

export interface VkRenderedPayload {
  readonly message: string;
  readonly formatData?: string | undefined;
  readonly keyboard: string;
  readonly parsedKeyboard: VkInlineKeyboard;
}

export class VkLivingCardRenderer implements LivingCardRendererPort {
  constructor(
    private readonly options?: {
      readonly allowNegative?: boolean | undefined;
      readonly actionCodesByToken?: ReadonlyMap<string, string> | undefined;
    },
  ) {}

  livingCapabilities(): LivingCardCapabilities {
    return VK_CAPABILITIES;
  }

  renderCard(
    screen: LivingCardScreen,
    caps: LivingCardCapabilities,
    existingCard: { readonly platformMsgId: string; readonly stateVersion: number; readonly editableUntil: string | null } | null,
    now: Date,
    options?: { readonly forceAnchorDown?: boolean },
  ): RenderedLivingCard {
    const sharedViolations = livingCardLayoutViolations(screen, caps, {
      allowDanger: this.options?.allowNegative,
    });
    if (sharedViolations.length > 0) {
      throw new VkLivingCardLayoutError(sharedViolations);
    }

    const mode = selectLivingCardMode({
      provider: VK_PROVIDER,
      trigger: existingCard === null ? 'RENDER' : 'CALLBACK',
      screen,
      existingCard,
      now,
      forceAnchorDown: options?.forceAnchorDown,
    });

    const compiledText = formatVkMessage(compileScreenTextSpans(screen));
    const primaryBudget = { used: false };
    const buttons: VkInlineButton[][] = [];

    for (const row of screen.buttons) {
      const vkRow: VkInlineButton[] = [];
      for (const button of row) {
        vkRow.push(this.mapButton(button, primaryBudget));
      }
      if (vkRow.length > 0) {
        buttons.push(vkRow);
      }
    }

    const keyboard: VkInlineKeyboard = {
      inline: true,
      buttons,
    };

    const vkViolations = validateVkInlineKeyboard(keyboard, {
      allowNegative: this.options?.allowNegative,
    });
    if (vkViolations.length > 0) {
      throw new VkLivingCardLayoutError(vkViolations);
    }

    const payload: VkRenderedPayload = {
      message: compiledText.message,
      formatData: compiledText.formatData,
      keyboard: JSON.stringify(keyboard),
      parsedKeyboard: keyboard,
    };

    return { mode, payload };
  }

  private mapButton(button: LivingCardButton, primaryBudget: { used: boolean }): VkInlineButton {
    const label = truncateVkButtonLabel(button.label);
    switch (button.kind) {
      case 'CALLBACK': {
        const actionCode = this.options?.actionCodesByToken?.get(button.actionToken) ?? 'ACT';
        return {
          action: {
            type: 'callback',
            label,
            payload: JSON.stringify({ v: 1, a: actionCode, t: button.actionToken }),
          },
          color: mapButtonColor(button.style, primaryBudget),
        };
      }
      case 'OPEN_LINK':
        return {
          action: {
            type: 'open_link',
            label,
            link: button.url,
          },
        };
      case 'MINI_APP_FILES':
        return {
          action: {
            type: 'open_link',
            label,
            link: button.sheetUrl,
          },
        };
      case 'COPY_TEXT':
      case 'REQUEST_CONTACT':
        throw new VkLivingCardLayoutError(['UNSUPPORTED_BUTTON_KIND']);
    }
  }
}

function channelsLandingUrl(webPublicOrigin: string): string {
  return new URL('/channels', webPublicOrigin).toString();
}

/** Эталонный экран `D105_NOTICE` (`P07-VK-CONTRACT.md §5.1`). */
export function buildVkD105NoticeScreen(input: {
  readonly stateVersion: number;
  readonly webPublicOrigin: string;
  readonly helpToken: string;
}): LivingCardScreen {
  return {
    kind: 'D105_NOTICE',
    title: [bold('FixLevelUp · Сервис бытовой техники')],
    subtitle: [
      plain('Здравствуйте! В сообществе ВКонтакте сейчас работают сервисные уведомления и справочная поддержка.\n'),
      plain('Для безопасного оформления заявки и просмотра истории с защитой вашего номера выберите удобный способ связи на странице сервиса:\n\n'),
      italic('Оформление на сайте или по звонку менеджеру займёт около минуты.'),
    ],
    summaryRows: [],
    sections: [],
    buttons: [
      [{ kind: 'OPEN_LINK', label: '🌐 Выбрать способ связи', url: channelsLandingUrl(input.webPublicOrigin) }],
      [{ kind: 'CALLBACK', label: 'ℹ️ Что доступно в ВК', actionToken: input.helpToken, style: 'secondary' }],
    ],
    stateVersion: input.stateVersion,
  };
}

/** Эталонный экран `HELP` (`P07-VK-CONTRACT.md §5.2`). */
export function buildVkHelpScreen(input: {
  readonly stateVersion: number;
  readonly webPublicOrigin: string;
  readonly mainToken: string;
}): LivingCardScreen {
  return {
    kind: 'HELP',
    title: [bold('FixLevelUp · Справка')],
    subtitle: [
      plain('• Подать новую заявку, прикрепить фото поломки и уточнить детали визита можно на сайте сервиса или по телефону диспетчерской.\n'),
      plain('• Управление разрешением на сообщения в ВК выполняется стандартной кнопкой меню сообщества в правом верхнем углу чата.\n'),
      plain('• Чтобы вернуться на главный экран, нажмите кнопку ниже.'),
    ],
    summaryRows: [],
    sections: [],
    buttons: [
      [{ kind: 'OPEN_LINK', label: '🌐 Перейти к оформлению заявки', url: channelsLandingUrl(input.webPublicOrigin) }],
      [{ kind: 'CALLBACK', label: '← На главный экран', actionToken: input.mainToken, style: 'primary' }],
    ],
    stateVersion: input.stateVersion,
  };
}

/** Эталонный экран `MAINTENANCE_STUB` (`P07-VK-CONTRACT.md §5.3`). */
export function buildVkMaintenanceStubScreen(input: {
  readonly stateVersion: number;
  readonly webPublicOrigin: string;
  readonly pingToken: string;
}): LivingCardScreen {
  return {
    kind: 'MAINTENANCE_STUB',
    title: [bold('FixLevelUp · Техническое обслуживание')],
    subtitle: [
      plain('🟡 Канал ВКонтакте временно обновляется — мы скоро вернёмся в штатный режим.\n'),
      plain('Если вопрос срочный, вы можете оставить заявку или выбрать другой открытый канал связи на сайте:'),
    ],
    summaryRows: [],
    sections: [],
    buttons: [
      [{ kind: 'OPEN_LINK', label: '🌐 Открыть способы связи', url: channelsLandingUrl(input.webPublicOrigin) }],
      [{ kind: 'CALLBACK', label: '🔄 Проверить доступность', actionToken: input.pingToken, style: 'secondary' }],
    ],
    stateVersion: input.stateVersion,
  };
}

/** Сетка 2 × 3 + ряд навигации для будущих 6 тумблеров видимости `Е4` (`§4.2`). */
export function buildVkE4VisibilityGridKeyboard(input: {
  readonly toggles: readonly [
    { readonly label: string; readonly payload: string },
    { readonly label: string; readonly payload: string },
    { readonly label: string; readonly payload: string },
    { readonly label: string; readonly payload: string },
    { readonly label: string; readonly payload: string },
    { readonly label: string; readonly payload: string },
  ];
  readonly backPayload: string;
  readonly donePayload: string;
}): VkInlineKeyboard {
  const keyboard: VkInlineKeyboard = {
    inline: true,
    buttons: [
      [
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[0].label), payload: input.toggles[0].payload }, color: 'secondary' },
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[1].label), payload: input.toggles[1].payload }, color: 'secondary' },
      ],
      [
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[2].label), payload: input.toggles[2].payload }, color: 'secondary' },
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[3].label), payload: input.toggles[3].payload }, color: 'secondary' },
      ],
      [
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[4].label), payload: input.toggles[4].payload }, color: 'secondary' },
        { action: { type: 'callback', label: truncateVkButtonLabel(input.toggles[5].label), payload: input.toggles[5].payload }, color: 'secondary' },
      ],
      [
        { action: { type: 'callback', label: '← К заявке', payload: input.backPayload }, color: 'secondary' },
        { action: { type: 'callback', label: 'Готово', payload: input.donePayload }, color: 'primary' },
      ],
    ],
  };
  const violations = validateVkInlineKeyboard(keyboard);
  if (violations.length > 0) {
    throw new VkLivingCardLayoutError(violations);
  }
  return keyboard;
}

export function parseVkPlatformMsgId(platformMsgId: string): {
  readonly conversationMessageId: number;
  readonly messageId: number | null;
} {
  const [cmidPart, msgIdPart] = platformMsgId.split(':');
  const cmid = Number(cmidPart);
  if (!Number.isSafeInteger(cmid) || cmid <= 0) {
    throw new StaleLivingCardError('MESSAGE_NOT_FOUND');
  }
  const msgId = msgIdPart !== undefined ? Number(msgIdPart) : null;
  return {
    conversationMessageId: cmid,
    messageId: msgId !== null && Number.isSafeInteger(msgId) && msgId > 0 ? msgId : null,
  };
}

export function extractActionTokenFromCallbackPayload(
  payload: Readonly<Record<string, unknown>> | null,
  rawCallbackData: string | null,
): { readonly token: string | null; readonly actionHint: string | null } {
  if (payload !== null) {
    const token = typeof payload['t'] === 'string' && payload['t'].length > 0 ? payload['t'] : null;
    const actionHint = typeof payload['a'] === 'string' && payload['a'].length > 0 ? payload['a'] : null;
    return { token, actionHint };
  }
  if (rawCallbackData !== null && rawCallbackData.length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawCallbackData);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const token = typeof rec['t'] === 'string' && rec['t'].length > 0 ? rec['t'] : null;
        const actionHint = typeof rec['a'] === 'string' && rec['a'].length > 0 ? rec['a'] : null;
        return { token, actionHint };
      }
    } catch {
      return { token: rawCallbackData, actionHint: null };
    }
  }
  return { token: null, actionHint: null };
}

export interface VkLivingCardServiceDeps {
  readonly pool: Pick<Pool, 'connect'>;
  readonly config: VkConnectionConfig;
  readonly client: VkBotApiClient;
  readonly uiActions: UiActionStore;
  readonly inboxRepo: VkInboxRepository;
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface VkCallbackDispatchResult {
  readonly httpStatus: 200 | 500 | 503;
  readonly body: 'ok' | 'INBOX_UNAVAILABLE' | 'INTERNAL_ERROR';
  readonly accepted: boolean;
  readonly screenKind?: string | undefined;
}

const MAX_CACHED_MESSAGES = 512;

export class VkLivingCardService {
  /**
   * Долгоживущий кэш текста и `format_data` активных сообщений для
   * `clearInlineKeyboard` (`Anchor-Down Reissue`, §4.3 п.1).
   */
  readonly lastTextByMsgId = new Map<string, string>();
  readonly lastFormatDataByMsgId = new Map<string, string | undefined>();
  private readonly coordinator = new InFlightInboxCoordinator();
  private readonly inFlightTasks = new Set<Promise<unknown>>();

  constructor(private readonly deps: VkLivingCardServiceDeps) {}

  rememberRenderedMessage(platformMsgId: string, message: string, formatData?: string): void {
    this.lastTextByMsgId.set(platformMsgId, message);
    this.lastFormatDataByMsgId.set(platformMsgId, formatData);
    if (this.lastTextByMsgId.size > MAX_CACHED_MESSAGES) {
      const oldest = this.lastTextByMsgId.keys().next().value;
      if (oldest !== undefined) {
        this.lastTextByMsgId.delete(oldest);
        this.lastFormatDataByMsgId.delete(oldest);
      }
    }
  }

  async whenIdle(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled([...this.inFlightTasks]);
    }
  }

  async handleVerifiedEvent(
    event: VerifiedEvent,
    metadata: VkEnvelopeMetadata,
    options?: { readonly maintenance?: boolean | undefined },
  ): Promise<VkCallbackDispatchResult> {
    const task = this.processVerifiedEvent(event, metadata, options);
    this.inFlightTasks.add(task);
    try {
      return await task;
    } finally {
      this.inFlightTasks.delete(task);
    }
  }

  private async processVerifiedEvent(
    rawEvent: VerifiedEvent,
    metadata: VkEnvelopeMetadata,
    options?: { readonly maintenance?: boolean | undefined },
  ): Promise<VkCallbackDispatchResult> {
    const normalizedConnectionId = rawEvent.connectionId.toLowerCase();
    const event: VerifiedEvent = rawEvent.connectionId === normalizedConnectionId
      ? rawEvent
      : { ...rawEvent, connectionId: normalizedConnectionId };
    if (event.kind === 'LIFECYCLE') {
      const outcome = await this.deps.inboxRepo.acceptLifecycleIgnored(this.deps.pool, event);
      if (outcome.status === 'CONFLICT_SHA') {
        this.deps.logger?.event('channel_webhook_rejected');
        return { httpStatus: 200, body: 'ok', accepted: false };
      }
      return { httpStatus: 200, body: 'ok', accepted: outcome.status === 'IGNORED' };
    }

    if (event.kind === 'PERMISSION') {
      const outcome = await this.deps.inboxRepo.acceptAndApplyPermission(this.deps.pool, event);
      if (outcome.status === 'CONFLICT_SHA') {
        this.deps.logger?.event('channel_webhook_rejected');
        return { httpStatus: 200, body: 'ok', accepted: false };
      }
      return { httpStatus: 200, body: 'ok', accepted: outcome.status === 'PROCESSED' };
    }

    const dedupeKey = vkDedupeKey(event.externalEventId);
    if (!this.coordinator.tryAcquire(event.connectionId, dedupeKey)) {
      return { httpStatus: 503, body: 'INBOX_UNAVAILABLE', accepted: false };
    }

    let leasedInboxId: string | null = null;
    try {
      const lease = await this.deps.inboxRepo.acquireLivingCardLease(this.deps.pool, event);
      if (lease.status === 'CONFLICT_SHA') {
        this.deps.logger?.event('channel_webhook_rejected');
        return { httpStatus: 200, body: 'ok', accepted: false };
      }
      if (lease.status === 'DUPLICATE_TERMINAL') {
        return { httpStatus: 200, body: 'ok', accepted: false };
      }
      if (lease.status === 'LEASE_BUSY') {
        return { httpStatus: 503, body: 'INBOX_UNAVAILABLE', accepted: false };
      }

      leasedInboxId = lease.inboxId;
      const inMaintenance = options?.maintenance ?? lease.maintenance;
      const actionCodesByToken = new Map<string, string>();
      const stateVersionForRender = lease.cardSnapshot?.stateVersion ?? 1;

      const issueScreenAndTokens = async (
        target: 'D105_NOTICE' | 'HELP' | 'MAINTENANCE_STUB',
        version: number,
      ): Promise<LivingCardScreen> => {
        if (target === 'MAINTENANCE_STUB') {
          const issued = await this.deps.uiActions.issue({
            connectionId: event.connectionId,
            subject: event.subject,
            actionKind: 'NAV_MENU',
            targetRef: 'PING',
            singleUse: false,
          });
          actionCodesByToken.set(issued.token, 'PING');
          return buildVkMaintenanceStubScreen({
            stateVersion: version,
            webPublicOrigin: this.deps.config.webPublicOrigin,
            pingToken: issued.token,
          });
        }
        if (target === 'HELP') {
          const issued = await this.deps.uiActions.issue({
            connectionId: event.connectionId,
            subject: event.subject,
            actionKind: 'NAV_MENU',
            targetRef: 'MAIN',
            singleUse: false,
          });
          actionCodesByToken.set(issued.token, 'MAIN');
          return buildVkHelpScreen({
            stateVersion: version,
            webPublicOrigin: this.deps.config.webPublicOrigin,
            mainToken: issued.token,
          });
        }
        const issued = await this.deps.uiActions.issue({
          connectionId: event.connectionId,
          subject: event.subject,
          actionKind: 'NAV_MENU',
          targetRef: 'HELP',
          singleUse: false,
        });
        actionCodesByToken.set(issued.token, 'HELP');
        return buildVkD105NoticeScreen({
          stateVersion: version,
          webPublicOrigin: this.deps.config.webPublicOrigin,
          helpToken: issued.token,
        });
      };

      const tx2State = { committed: false };
      let snapshotServed = false;
      const requestStore: LivingCardStateStore = {
        readCard: async (connectionId, chatAddress): Promise<LivingCardRow | null> => {
          if (!snapshotServed) {
            snapshotServed = true;
            return lease.cardSnapshot;
          }
          return withTx(this.deps.pool, async (client) => {
            const res = await client.query<{
              platform_msg_id: string;
              state_version: string;
              editable_until: Date | null;
              screen_kind: string;
            }>(
              `SELECT platform_msg_id, state_version::text AS state_version, editable_until, screen_kind
                 FROM foundation.channel_living_cards
                WHERE connection_id = $1::uuid AND chat_address = $2::text`,
              [connectionId, chatAddress],
            );
            const row = res.rows[0];
            if (row === undefined) {
              return null;
            }
            return {
              platformMsgId: row.platform_msg_id,
              stateVersion: Number.parseInt(row.state_version, 10),
              editableUntil: row.editable_until === null ? null : row.editable_until.toISOString(),
              screenKind: row.screen_kind,
            };
          });
        },
        commitCard: async (input: LivingCardCommitInput): Promise<LivingCardCommitResult> => {
          const commitRes = await withTx(this.deps.pool, async (client) => {
            await client.query(LIVING_CARD_LOCK_SQL, [input.connectionId, input.chatAddress]);
            if (input.expectedStateVersion === null) {
              const inserted = await client.query<{ state_version: string }>(
                `INSERT INTO foundation.channel_living_cards
                   (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind,
                    state_version, editable_until, last_rendered_at)
                 VALUES ($7::uuid, $1::uuid, $2::text, $3::uuid, $4::text, $5::text, 1,
                         $6::timestamptz, pg_catalog.clock_timestamp())
                 ON CONFLICT (connection_id, chat_address) DO NOTHING
                 RETURNING state_version::text AS state_version`,
                [
                  input.connectionId,
                  input.chatAddress,
                  input.endpointId,
                  input.platformMsgId,
                  input.screenKind,
                  input.editableUntil,
                  randomUUID(),
                ],
              );
              const row = inserted.rows[0];
              if (row !== undefined) {
                await markVkInboxProcessedAndScrub(client, lease.inboxId, 'PROCESSED');
                return {
                  outcome: 'COMMITTED' as const,
                  stateVersion: Number.parseInt(row.state_version, 10),
                };
              }
              const cur = await client.query<{ state_version: string }>(
                `SELECT state_version::text AS state_version
                   FROM foundation.channel_living_cards
                  WHERE connection_id = $1::uuid AND chat_address = $2::text`,
                [input.connectionId, input.chatAddress],
              );
              const existing = cur.rows[0];
              return {
                outcome: 'CONFLICT' as const,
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
                      last_rendered_at = pg_catalog.clock_timestamp()
                WHERE connection_id = $1::uuid
                  AND chat_address = $2::text
                  AND state_version = $7::bigint
                RETURNING state_version::text AS state_version`,
              [
                input.connectionId,
                input.chatAddress,
                input.platformMsgId,
                input.screenKind,
                input.endpointId,
                input.editableUntil,
                String(input.expectedStateVersion),
              ],
            );
            const row = updated.rows[0];
            if (row !== undefined) {
              await markVkInboxProcessedAndScrub(client, lease.inboxId, 'PROCESSED');
              return {
                outcome: 'COMMITTED' as const,
                stateVersion: Number.parseInt(row.state_version, 10),
              };
            }
            const cur = await client.query<{ state_version: string }>(
              `SELECT state_version::text AS state_version
                 FROM foundation.channel_living_cards
                WHERE connection_id = $1::uuid AND chat_address = $2::text`,
              [input.connectionId, input.chatAddress],
            );
            const existing = cur.rows[0];
            return {
              outcome: 'CONFLICT' as const,
              stateVersion: existing === undefined ? null : Number.parseInt(existing.state_version, 10),
            };
          });
          if (commitRes.outcome === 'COMMITTED') {
            tx2State.committed = true;
          }
          return commitRes;
        },
      };

      const requestTransport: LivingCardTransportPort = {
        send: async (sendInput) => {
          const payload = sendInput.payload as VkRenderedPayload;
          const randomId = computeVkRandomId(sendInput.connectionId, `vk:card:${lease.inboxId}`);
          const sent = await this.deps.client.messagesSend({
            accessToken: this.deps.config.accessToken,
            peerId: sendInput.chatAddress,
            randomId,
            message: payload.message,
            formatData: payload.formatData,
            keyboard: payload.keyboard,
            dontParseLinks: true,
            signal: sendInput.signal,
          });
          const platformMsgId = `${String(sent.conversation_message_id)}:${String(sent.message_id)}`;
          this.rememberRenderedMessage(platformMsgId, payload.message, payload.formatData);
          return { platformMsgId };
        },
        edit: async (editInput) => {
          const payload = editInput.payload as VkRenderedPayload;
          const { conversationMessageId } = parseVkPlatformMsgId(editInput.platformMsgId);
          try {
            await this.deps.client.messagesEdit({
              accessToken: this.deps.config.accessToken,
              peerId: event.chatAddress,
              conversationMessageId,
              message: payload.message,
              formatData: payload.formatData,
              keyboard: payload.keyboard,
              dontParseLinks: true,
              signal: editInput.signal,
            });
            this.rememberRenderedMessage(editInput.platformMsgId, payload.message, payload.formatData);
          } catch (error) {
            if (error instanceof VkApiError && error.code === 'MESSAGE_NOT_FOUND') {
              throw new StaleLivingCardError('MESSAGE_NOT_FOUND');
            }
            throw error;
          }
        },
        clearInlineKeyboard: async (clearInput) => {
          let conversationMessageId: number;
          try {
            conversationMessageId = parseVkPlatformMsgId(clearInput.platformMsgId).conversationMessageId;
          } catch {
            return;
          }
          const preservedText = this.lastTextByMsgId.get(clearInput.platformMsgId) ?? 'Сообщение обновлено ниже';
          const preservedFormatData = this.lastFormatDataByMsgId.get(clearInput.platformMsgId);
          try {
            await this.deps.client.messagesEdit({
              accessToken: this.deps.config.accessToken,
              peerId: event.chatAddress,
              conversationMessageId,
              message: preservedText,
              formatData: preservedFormatData,
              keyboard: JSON.stringify({ inline: true, buttons: [] }),
              dontParseLinks: true,
              signal: clearInput.signal,
            });
          } catch (error) {
            if (
              error instanceof VkApiError
              && (error.code === 'MESSAGE_NOT_FOUND' || error.vkErrorCode === 917)
            ) {
              return;
            }
            throw error;
          }
        },
        removeReplyKeyboard: () => Promise.resolve(),
        answer: async (ansInput) => {
          await this.deps.client.messagesSendMessageEventAnswer({
            accessToken: this.deps.config.accessToken,
            eventId: ansInput.actionToken,
            userId: event.subject,
            peerId: event.chatAddress,
            eventData: {
              type: 'show_snackbar',
              text: normalizeMicroToast(ansInput.text),
            },
            signal: ansInput.signal,
          });
        },
      };

      const renderer = new VkLivingCardRenderer({ actionCodesByToken });
      const runner = new LivingCardRunner({
        store: requestStore,
        renderer,
        transport: requestTransport,
        loadCurrentScreen: async (_scope, currentCard) => {
          const ver = currentCard?.stateVersion ?? stateVersionForRender;
          if (inMaintenance) {
            return issueScreenAndTokens('MAINTENANCE_STUB', ver);
          }
          return issueScreenAndTokens('D105_NOTICE', ver);
        },
        now: this.deps.now,
        onError: () => {
          this.deps.logger?.event('channel_living_card_failed');
        },
      });

      const signal = AbortSignal.timeout(VK_EXTERNAL_CALL_TIMEOUT_MS);

      let result: LivingCardUpdateResult;
      if (event.kind === 'CALLBACK') {
        const activeCmid = lease.cardSnapshot !== null
          ? (() => {
              try { return parseVkPlatformMsgId(lease.cardSnapshot.platformMsgId).conversationMessageId; }
              catch { return null; }
            })()
          : null;
        const clickedOldMessage = metadata.conversationMessageId !== null
          && activeCmid !== null
          && metadata.conversationMessageId !== activeCmid;

        const { token } = extractActionTokenFromCallbackPayload(metadata.callbackPayload, event.callbackData);
        const resolved = !clickedOldMessage && token !== null
          ? await this.deps.uiActions.resolve({
              token,
              connectionId: event.connectionId,
              subject: event.subject,
            })
          : { outcome: 'STALE' as const };

        if (resolved.outcome === 'STALE') {
          const placeholderScreen: LivingCardScreen = {
            kind: inMaintenance ? 'MAINTENANCE_STUB' : 'D105_NOTICE',
            title: 'FixLevelUp',
            summaryRows: [],
            sections: [],
            buttons: [],
            stateVersion: stateVersionForRender,
          };
          result = await runner.handleStaleAction({
            provider: VK_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: null,
            trigger: 'CALLBACK',
            screen: placeholderScreen,
            actionToken: event.actionToken ?? undefined,
            toast: { text: STALE_ACTION_TOAST },
            signal,
          });
        } else {
          let target: 'D105_NOTICE' | 'HELP' | 'MAINTENANCE_STUB';
          let toastText: string;
          if (inMaintenance) {
            target = 'MAINTENANCE_STUB';
            toastText = 'Обслуживание ещё продолжается — попробуйте чуть позже';
          } else if (resolved.action.targetRef === 'HELP') {
            target = 'HELP';
            toastText = 'Открываем справку по каналу ВКонтакте';
          } else if (resolved.action.targetRef === 'PING') {
            target = 'D105_NOTICE';
            toastText = 'Канал снова работает';
          } else {
            target = 'D105_NOTICE';
            toastText = 'Возвращаемся на главный экран';
          }
          const screen = await issueScreenAndTokens(target, stateVersionForRender);
          result = await runner.update({
            provider: VK_PROVIDER,
            connectionId: event.connectionId,
            chatAddress: event.chatAddress,
            endpointId: null,
            trigger: 'CALLBACK',
            screen,
            actionToken: event.actionToken ?? undefined,
            toast: { text: toastText },
            signal,
          });
        }
      } else {
        // message_new: Anchor-Down Reissue (REISSUE_WITH_CLEANUP при существующей карточке).
        const screen = await issueScreenAndTokens(
          inMaintenance ? 'MAINTENANCE_STUB' : 'D105_NOTICE',
          stateVersionForRender,
        );
        result = await runner.update({
          provider: VK_PROVIDER,
          connectionId: event.connectionId,
          chatAddress: event.chatAddress,
          endpointId: null,
          trigger: 'MESSAGE',
          screen,
          signal,
        });
      }

      if (result.outcome === 'FAILED' || !tx2State.committed) {
        await this.deps.inboxRepo.releaseLeaseEarly(this.deps.pool, lease.inboxId);
        this.deps.logger?.event('channel_inbox_failed');
        return {
          httpStatus: 500,
          body: 'INTERNAL_ERROR',
          accepted: false,
          screenKind: result.mode,
        };
      }

      return {
        httpStatus: 200,
        body: 'ok',
        accepted: true,
      };
    } catch {
      if (leasedInboxId !== null) {
        await this.deps.inboxRepo.releaseLeaseEarly(this.deps.pool, leasedInboxId);
      }
      this.deps.logger?.event('channel_inbox_failed');
      return { httpStatus: 500, body: 'INTERNAL_ERROR', accepted: false };
    } finally {
      this.coordinator.release(event.connectionId, dedupeKey);
    }
  }
}
