/**
 * P07-MAX · рендер карточек MAX (`format: "markdown"`, реэкспорт `typography.ts`,
 * деградация `COPY_TEXT` в моноширинный `` `code` `` и строгая дисциплина `intent`)
 * (docs/P07-MAX-CONTRACT.md §5.1; D111, P3-1, P3-2).
 */
import {
  escapeMaxMarkdown,
  renderMaxMarkdown,
  TypographyError,
} from '../shared/typography.js';
import {
  MAX_CAPABILITIES,
  type LivingButtonStyle,
  type LivingCardButton,
  type LivingCardCapabilities,
  type LivingCardScreen,
} from '../shared/ports.js';
import type {
  MaxButtonIntent,
  MaxInlineButton,
  MaxInlineKeyboardAttachment,
  MaxSendMessagePayload,
} from './max.types.js';

// P3-1: единый реэкспорт без дублирования реализации.
export { escapeMaxMarkdown, renderMaxMarkdown };

function mapButtonIntent(style: LivingButtonStyle, positiveBudget: { used: boolean }): MaxButtonIntent {
  if (style === 'danger') {
    return 'negative';
  }
  if (style === 'success') {
    if (!positiveBudget.used) {
      positiveBudget.used = true;
      return 'positive';
    }
    return 'default';
  }
  return 'default';
}

/** Лимит длины сообщения MAX Bot API (§7.2: `send.maxBytes = 4000`). */
export const MAX_BOT_MESSAGE_MAX_LENGTH = 4000;

function stripControlCharsToSpaces(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    out += (code <= 0x1f || code === 0x7f) ? ' ' : ch;
  }
  return out.replace(/ {2,}/gu, ' ').trim();
}

function formatDegradedCodeSpan(rawCopyText: string): string {
  const sanitized = stripControlCharsToSpaces(rawCopyText);
  if (sanitized.length === 0) {
    throw new TypographyError('MALFORMED');
  }
  // Используем CommonMark-совместимый забор из N+1 обратных кавычек без backslash-экранирования
  // внутри code span, чтобы пользователь копировал точное значение кода без лишних `\`.
  let maxBackticks = 0;
  let current = 0;
  for (const ch of sanitized) {
    if (ch === '`') {
      current += 1;
      if (current > maxBackticks) { maxBackticks = current; }
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(maxBackticks + 1);
  const pad = sanitized.startsWith('`') || sanitized.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${sanitized}${pad}${fence}`;
}

function assertValidButtonLabel(label: string): string {
  if (typeof label !== 'string' || label.trim().length === 0) {
    throw new TypographyError('MALFORMED');
  }
  for (const ch of label) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      throw new TypographyError('MALFORMED');
    }
  }
  return label;
}

function assertValidHttpsButtonUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl !== rawUrl.trim()) {
    throw new TypographyError('UNSAFE_LINK');
  }
  for (const ch of rawUrl) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      throw new TypographyError('UNSAFE_LINK');
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypographyError('UNSAFE_LINK');
  }
  if (parsed.protocol !== 'https:' || parsed.username.length > 0 || parsed.password.length > 0) {
    throw new TypographyError('UNSAFE_LINK');
  }
  return rawUrl;
}

/**
 * `open_app.payload` для MAX — строгий формат платформы, а не произвольная строка.
 *
 * Живая проверка 08.12.2026 (`Q21`): MAX принимает `payload` только из
 * `[A-Za-z0-9_-]` и отвергает `ui=…&c=…` с `400 proto.payload`
 * («Field 'payload' does not match required pattern»). Рабочий формат —
 * `ui_<token>_c_<uuid>` либо `c_<uuid>`; платформа отдаёт его шторке как
 * `initData.start_param`.
 */
function sheetPayloadOf(sheetUrl: string): string {
  const parsed = new URL(assertValidHttpsButtonUrl(sheetUrl));
  const params = new URLSearchParams(parsed.hash.replace(/^#/u, ''));
  const connectionId = params.get('c');
  if (connectionId === null || connectionId.length === 0) { throw new TypographyError('UNSAFE_LINK'); }
  const actionToken = params.get('ui');
  const payload = actionToken === null ? `c_${connectionId}` : `ui_${actionToken}_c_${connectionId}`;
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(payload)) { throw new TypographyError('UNSAFE_LINK'); }
  return payload;
}

function mapMaxButton(
  button: LivingCardButton,
  positiveBudget: { used: boolean },
  degradedCopyLines: string[],
  maxCallbackDataBytes: number,
  botUsername?: string,
): MaxInlineButton | null {
  const label = assertValidButtonLabel(button.label);
  switch (button.kind) {
    case 'CALLBACK': {
      if (Buffer.byteLength(button.actionToken, 'utf8') > maxCallbackDataBytes) {
        throw new TypographyError('MALFORMED');
      }
      return {
        type: 'callback',
        text: label,
        payload: button.actionToken,
        intent: mapButtonIntent(button.style, positiveBudget),
      };
    }
    case 'REQUEST_CONTACT':
      return {
        type: 'request_contact',
        text: label,
      };
    case 'MINI_APP_FILES':
      // Q21 (проверено на живом MAX Bot API 08.12.2026): `web_app` принимает
      // ТОЛЬКО username бота. URL шторки отвергается с `404 not.found`
      // (`Link not found ... space=TAMTAM`), числовой `contact_id` — тоже.
      //
      // Уточнение Q21 (09.12.2026): `payload` кнопки `open_app` до мини-приложения
      // НЕ доходит. По документации `start_param` — это «значение, переданное в
      // мини-приложение через query-параметр `https://max.ru/?startapp=…`»
      // (https://dev.max.ru/docs/webapps/bridge), то есть единственный
      // документированный канал — диплинк. Живой прогон подтвердил: WebView
      // открывал `/max/app` без `WebAppStartParam` и без `start_param` в
      // `initData`, поэтому шторка не знала `connectionId`.
      //
      // Поэтому при заданном `botUsername` уходит ССЫЛКА на диплинк
      // `https://max.ru/<bot>?startapp=<payload>`. Клиент MAX открывает такие
      // ссылки внутри себя, и параметры приезжают штатно.
      if (botUsername !== undefined) {
        const payload = sheetPayloadOf(button.sheetUrl);
        return {
          type: 'link',
          text: label,
          url: `https://max.ru/${encodeURIComponent(botUsername)}?startapp=${payload}`,
        };
      }
      return {
        type: 'open_app',
        text: label,
        web_app: assertValidHttpsButtonUrl(button.sheetUrl),
      };
    case 'OPEN_LINK':
      return {
        type: 'link',
        text: label,
        url: assertValidHttpsButtonUrl(button.url),
      };
    case 'COPY_TEXT': {
      // P3-2: в MAX нет нативной кнопки копирования — деградируем в inline `code`.
      degradedCopyLines.push(`${escapeMaxMarkdown(label)}: ${formatDegradedCodeSpan(button.copyText)}`);
      return null;
    }
  }
}

export interface RenderedMaxLivingCard {
  readonly text: string;
  readonly format: 'markdown';
  readonly buttons: readonly (readonly MaxInlineButton[])[];
  readonly payload: MaxSendMessagePayload;
}

/**
 * Компилирует `LivingCardScreen` в payload MAX Bot API (`format: 'markdown'` +
 * 2D `inline_keyboard` с соблюдением лимитов `MAX_CAPABILITIES`).
 */
export function renderMaxLivingCardPayload(
  screen: LivingCardScreen,
  caps: LivingCardCapabilities = MAX_CAPABILITIES,
  options?: {
    readonly notify?: boolean | undefined;
    /** Username бота для `open_app`; при заданном значении см. `MaxAdapterConfig.botUsername`. */
    readonly botUsername?: string | undefined;
  },
): RenderedMaxLivingCard {
  const lines: string[] = [];
  lines.push(renderMaxTitle(screen.title));
  if (screen.subtitle !== undefined) {
    lines.push(renderMaxMarkdown(screen.subtitle));
  }

  if (screen.summaryRows.length > 0) {
    lines.push('');
    for (const row of screen.summaryRows) {
      lines.push(`${renderMaxMarkdown(row.label)}: ${renderMaxMarkdown(row.value)}`);
    }
  }

  for (const section of screen.sections) {
    const renderedSectionTitle = renderMaxTitle(section.title);
    lines.push('');
    lines.push(renderedSectionTitle);
    for (const row of section.rows) {
      lines.push(`• ${renderMaxMarkdown(row.label)}: ${renderMaxMarkdown(row.value)}`);
    }
    if (section.bodyLines !== undefined) {
      for (const bodyLine of section.bodyLines) {
        lines.push(renderMaxMarkdown(bodyLine));
      }
    }
  }

  const maxButtonsPerRow = Math.max(1, caps.maxButtonsPerRow);
  const positiveBudget = { used: false };
  const degradedCopyLines: string[] = [];
  const keyboardRows: MaxInlineButton[][] = [];
  let totalButtons = 0;

  for (const row of screen.buttons) {
    const mappedRow: MaxInlineButton[] = [];
    for (const button of row) {
      if (button.kind !== 'COPY_TEXT' && caps.maxTotalButtons !== null && totalButtons >= caps.maxTotalButtons) {
        throw new TypographyError('TOO_LONG');
      }
      const mapped = mapMaxButton(button, positiveBudget, degradedCopyLines, caps.maxCallbackDataBytes,
        options?.botUsername);
      if (mapped !== null) {
        mappedRow.push(mapped);
        totalButtons += 1;
      }
    }
    if (mappedRow.length === 0) { continue; }
    // Нарезка на строки согласно `caps.maxButtonsPerRow` (для MAX = 7).
    for (let offset = 0; offset < mappedRow.length; offset += maxButtonsPerRow) {
      if (caps.maxRows !== null && keyboardRows.length >= caps.maxRows) {
        throw new TypographyError('TOO_LONG');
      }
      keyboardRows.push(mappedRow.slice(offset, offset + maxButtonsPerRow));
    }
  }

  if (degradedCopyLines.length > 0) {
    lines.push('');
    for (const copyLine of degradedCopyLines) {
      lines.push(copyLine);
    }
  }

  const text = lines.join('\n');
  if (Buffer.byteLength(text, 'utf8') > MAX_BOT_MESSAGE_MAX_LENGTH) {
    throw new TypographyError('TOO_LONG');
  }

  const attachments: MaxInlineKeyboardAttachment[] = keyboardRows.length > 0
    ? [{ type: 'inline_keyboard', payload: { buttons: keyboardRows } }]
    : [];

  const payload: MaxSendMessagePayload = {
    text,
    format: 'markdown',
    ...(options?.notify === undefined ? {} : { notify: options.notify }),
    ...(attachments.length === 0 ? {} : { attachments }),
  };

  return {
    text,
    format: 'markdown',
    buttons: keyboardRows,
    payload,
  };
}

function renderMaxTitle(value: LivingCardScreen['title']): string {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      throw new TypographyError('MALFORMED');
    }
    return `**${escapeMaxMarkdown(value)}**`;
  }
  const plainText = value.map((span) => span.text).join('');
  if (plainText.trim().length === 0) {
    throw new TypographyError('MALFORMED');
  }
  // Валидируем все спаны (включая URL ссылок и управляющие символы) через канонический renderMaxMarkdown.
  const rendered = renderMaxMarkdown(value);
  if (value.some((span) => span.kind === 'bold')) {
    return rendered;
  }
  return `**${rendered}**`;
}
