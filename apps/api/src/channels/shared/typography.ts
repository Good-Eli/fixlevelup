/**
 * P07-ADAPTER-CORE · единая типографика клиентских ботов
 * (docs/P07-ADAPTER-CONTRACT.md §2.3, §2.7, §2.8.2; docs/P07-VK-CONTRACT.md §4.1;
 * docs/P07-MAX-CONTRACT.md §5.1; docs/P07-TG-CONTRACT.md §4.1; D111).
 *
 * Карточки и сервисные строки НИКОГДА не собираются склейкой платформенной
 * разметки: текст описывается структурным микро-AST `FormattedText`, а каждый
 * платформенный рендерер компилирует его в собственный wire-формат:
 *
 *   * VK — `format_data: { version: 1, items }` с `offset`/`length` строго в
 *     UTF-16 code units (суррогатная пара эмодзи занимает ровно 2);
 *   * MAX — `format: 'markdown'` с обязательным экранированием любого
 *     пользовательского/каталожного текста (`escapeMaxMarkdown`);
 *   * Telegram (Bot API 10.5) — блоки и сущности `InputRichMessage`.
 *
 * Сырые Markdown-маркеры в общих строках запрещены API: `plain()` (доверенный
 * текст, который пишем мы) отказывает на парных `**`/`__`, на обратных кавычках,
 * на `[текст](url)` и на одиночных `*bold*`/`_italic_`, а `userText()`
 * (непроверенный пользовательский ввод) никогда не интерпретируется как
 * разметка — Markdown-рендерер его экранирует.
 */

/** Один сегмент структурированного текста. */
export type TextSpan =
  | { readonly kind: 'plain'; readonly text: string }
  | { readonly kind: 'bold'; readonly text: string }
  | { readonly kind: 'italic'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string; readonly url: string };

/** Структурированный текст без сырых платформенных маркеров форматирования. */
export type FormattedText = string | readonly TextSpan[];

export type TypographyErrorCode = 'MALFORMED' | 'RAW_MARKDOWN' | 'UNSAFE_LINK' | 'TOO_LONG';

export class TypographyError extends Error {
  constructor(readonly code: TypographyErrorCode) {
    // Никакого текста полезной нагрузки в сообщении: только код.
    super(`Typography error: ${code}`);
    this.name = 'TypographyError';
  }
}

/** Предел одного сообщения всех трёх платформ (Telegram/VK: 4096 символов). */
export const MAX_RENDERED_TEXT_LENGTH = 4096;

/**
 * Маркеры разметки, которые запрещено протаскивать в общие строки: именно они
 * превращают «текст» в платформенную разметку (или в ссылку) на чужой стороне.
 *
 * Одиночные `*`/`_` тоже маркеры (`*bold*`, `_italic_`), а не только парные
 * `**`/`__`. Их нельзя ловить простым `[*_]`, иначе законные идентификаторы
 * (`snake_case_name`, `max_rows`) отвергались бы как разметка. Поэтому:
 *  - `*`/`_` считаются маркером, когда образуют ПАРУ;
 *  - для `_` пара должна стоять на границе слова: Markdown не открывает курсив
 *    внутри слова, и именно это отличает `_italic_` от `snake_case_name`.
 * Отказ здесь fail-closed: лишняя строка с «математической» звёздочкой
 * отвергается, а не протаскивается как разметка.
 */
const RAW_MARKDOWN = /(\*\*|__|`|\[[^\]\n]*\]\([^)\n]*\)|\*[^*\n]+\*|(?<![\p{L}\p{N}])_[^_\n]+_(?![\p{L}\p{N}]))/u;
const UTC_MILLIS_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/** Управляющие символы (кроме `\t`, `\n`, `\r`) запрещены в любом тексте карточки. */
function hasControlChars(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) { return true; }
    if (code === 0x7f) { return true; }
  }
  return false;
}

function assertText(text: string): void {
  if (typeof text !== 'string' || text.length < 1) { throw new TypographyError('MALFORMED'); }
  if (hasControlChars(text)) { throw new TypographyError('MALFORMED'); }
}

function assertNoRawMarkdown(text: string): void {
  if (RAW_MARKDOWN.test(text)) { throw new TypographyError('RAW_MARKDOWN'); }
}

/** Абсолютный `https://` URL без учётных данных и управляющих символов. */
function assertSafeUrl(url: string): void {
  if (typeof url !== 'string' || url.length < 9 || url.length > 2048 || hasControlChars(url)) {
    throw new TypographyError('UNSAFE_LINK');
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new TypographyError('UNSAFE_LINK'); }
  if (parsed.protocol !== 'https:' || parsed.hostname.length < 1 || parsed.username.length > 0
    || parsed.password.length > 0) {
    throw new TypographyError('UNSAFE_LINK');
  }
}

/** Доверенный текст карточки. Сырые маркеры разметки запрещены API. */
export function plain(text: string): TextSpan {
  assertText(text);
  assertNoRawMarkdown(text);
  return { kind: 'plain', text };
}

/**
 * Непроверенный текст (клиент, сотрудник, каталожные метаданные). Может
 * содержать любые символы, но НИКОГДА не становится разметкой: рендереры
 * трактуют его как литерал (MAX дополнительно экранирует).
 */
export function userText(text: string): TextSpan {
  if (typeof text !== 'string' || text.length < 1) { throw new TypographyError('MALFORMED'); }
  if (hasControlChars(text)) { throw new TypographyError('MALFORMED'); }
  return { kind: 'plain', text };
}

export function bold(text: string): TextSpan {
  assertText(text);
  return { kind: 'bold', text };
}

export function italic(text: string): TextSpan {
  assertText(text);
  return { kind: 'italic', text };
}

export function code(text: string): TextSpan {
  assertText(text);
  return { kind: 'code', text };
}

export function link(text: string, url: string): TextSpan {
  assertText(text);
  assertSafeUrl(url);
  return { kind: 'link', text, url };
}

/** Нормализует строку в массив сегментов (`string` → единственный plain-сегмент). */
export function spans(value: FormattedText): readonly TextSpan[] {
  if (typeof value === 'string') {
    assertText(value);
    return [{ kind: 'plain', text: value }];
  }
  const raw: unknown = value;
  if (!Array.isArray(raw) || raw.length < 1) { throw new TypographyError('MALFORMED'); }
  const result: TextSpan[] = [];
  for (const span of raw) {
    if (span === null || typeof span !== 'object' || Array.isArray(span)) {
      throw new TypographyError('MALFORMED');
    }
    const candidate = span as Partial<TextSpan> & { readonly url?: unknown };
    if (
      candidate.kind !== 'plain'
      && candidate.kind !== 'bold'
      && candidate.kind !== 'italic'
      && candidate.kind !== 'code'
      && candidate.kind !== 'link'
    ) {
      throw new TypographyError('MALFORMED');
    }
    assertText(candidate.text as string);
    if (candidate.kind === 'link') {
      assertSafeUrl(candidate.url as string);
      result.push({ kind: 'link', text: candidate.text as string, url: candidate.url as string });
    } else {
      result.push({ kind: candidate.kind, text: candidate.text as string });
    }
  }
  return result;
}

/** Плоская строка без какой-либо разметки (для логов, счётчиков, поиска). */
export function textOf(value: FormattedText): string {
  if (typeof value === 'string') { return value; }
  return spans(value).map((span) => span.text).join('');
}

/** Проверка структуры и длины: единая точка валидации для всех рендереров. */
export function assertFormattedText(value: FormattedText): void {
  const total = textOf(value);
  if (total.length > MAX_RENDERED_TEXT_LENGTH) { throw new TypographyError('TOO_LONG'); }
}

// ---------------------------------------------------------------------------
// VK: format_data v1, offset/length строго в UTF-16 code units.
// ---------------------------------------------------------------------------

export type VkFormatItemType = 'bold' | 'italic' | 'underline' | 'url';

export interface VkFormatItem {
  readonly type: VkFormatItemType;
  /** Индекс начала СТРОГО в UTF-16 code units (`String.prototype.length`). */
  readonly offset: number;
  /** Длина диапазона СТРОГО в UTF-16 code units (> 0). */
  readonly length: number;
  /** Обязателен только при `type === 'url'`. */
  readonly url?: string;
}

export interface VkFormatData {
  readonly version: 1;
  readonly items: readonly VkFormatItem[];
}

export interface RenderedVkText {
  readonly text: string;
  readonly formatData: VkFormatData;
}

/**
 * Компиляция микро-AST в `text` + `format_data` VK.
 *
 * `code` безопасно деградирует в обычный сегмент: в схеме `version: 1` нет
 * моноширинного типа, поэтому обратные кавычки не вставляются, а UTF-16 курсор
 * сдвигается на реальную длину сегмента.
 */
export function renderVkFormattedText(value: FormattedText): RenderedVkText {
  assertFormattedText(value);
  let text = '';
  const items: VkFormatItem[] = [];
  for (const span of spans(value)) {
    const offset = text.length;
    const length = span.text.length;
    text += span.text;
    if (length < 1) { continue; }
    switch (span.kind) {
      case 'plain':
      case 'code':
        break;
      case 'bold':
        items.push({ type: 'bold', offset, length });
        break;
      case 'italic':
        items.push({ type: 'italic', offset, length });
        break;
      case 'link':
        items.push({ type: 'url', offset, length, url: span.url });
        break;
    }
  }
  return { text, formatData: { version: 1, items } };
}

// ---------------------------------------------------------------------------
// MAX: format "markdown" + обязательное экранирование.
// ---------------------------------------------------------------------------

const MAX_MARKDOWN_SPECIALS = new Set(['\\', '*', '_', '`', '~', '[', ']', '(', ')', '>']);

/**
 * Экранирует спецсимволы Markdown обратным слэшем (docs/P07-MAX-CONTRACT.md §5.1):
 * `\ * _ ` ~ [ ] ( ) >`. Применяется к любому пользовательскому и каталожному
 * тексту, чтобы `[текст](url)` не стал ссылкой, а `*` не сломал разметку.
 */
export function escapeMaxMarkdown(text: string): string {
  if (typeof text !== 'string') { throw new TypographyError('MALFORMED'); }
  if (hasControlChars(text)) { throw new TypographyError('MALFORMED'); }
  let escaped = '';
  for (const char of text) {
    escaped += MAX_MARKDOWN_SPECIALS.has(char) ? `\\${char}` : char;
  }
  return escaped;
}

/** Компиляция микро-AST в MAX Markdown; содержимое сегментов всегда экранируется. */
export function renderMaxMarkdown(value: FormattedText): string {
  assertFormattedText(value);
  let rendered = '';
  for (const span of spans(value)) {
    const escaped = escapeMaxMarkdown(span.text);
    switch (span.kind) {
      case 'plain':
        rendered += escaped;
        break;
      case 'bold':
        rendered += `**${escaped}**`;
        break;
      case 'italic':
        rendered += `*${escaped}*`;
        break;
      case 'code':
        rendered += `\`${escaped}\``;
        break;
      case 'link': {
        const safeUrl = span.url.replaceAll('(', '%28').replaceAll(')', '%29');
        rendered += `[${escaped}](${safeUrl})`;
        break;
      }
    }
  }
  if (rendered.length > MAX_RENDERED_TEXT_LENGTH) { throw new TypographyError('TOO_LONG'); }
  return rendered;
}

// ---------------------------------------------------------------------------
// Telegram Bot API 10.5: блоки и сущности InputRichMessage.
// ---------------------------------------------------------------------------

export type TgRichEntityType = 'bold' | 'italic' | 'code' | 'text_link';

export interface TgRichEntity {
  readonly type: TgRichEntityType;
  /** Смещение в UTF-16 code units (так же, как у Bot API). */
  readonly offset: number;
  readonly length: number;
  readonly url?: string;
}

export interface TgRichParagraph {
  readonly type: 'paragraph';
  readonly text: string;
  readonly entities: readonly TgRichEntity[];
}

export interface TgRichExpandableBlock {
  readonly type: 'expandable_block_quotation';
  readonly blocks: readonly TgRichParagraph[];
}

export interface TgRichCompactTable {
  readonly type: 'table';
  readonly is_compact: true;
  readonly rows: readonly (readonly string[])[];
}

/** Структурные блоки `InputRichMessage` без сети и без платформенных SDK. */
export type TgInputRichBlock = TgRichParagraph | TgRichExpandableBlock | TgRichCompactTable;

export interface TgInputRichMessage {
  readonly blocks: readonly TgInputRichBlock[];
}

/** Абзацы (по одной строке текста) с сущностями форматирования. */
export function renderTgRichBlocks(value: FormattedText): readonly TgInputRichBlock[] {
  assertFormattedText(value);
  const paragraphs: TgRichParagraph[] = [];
  let currentText = '';
  let currentEntities: TgRichEntity[] = [];
  const flush = (): void => {
    if (currentText.length > 0) {
      paragraphs.push({ type: 'paragraph', text: currentText, entities: currentEntities });
    }
    currentText = '';
    currentEntities = [];
  };
  for (const span of spans(value)) {
    const segments = span.text.split('\n');
    for (let index = 0; index < segments.length; index += 1) {
      if (index > 0) { flush(); }
      const segment = segments[index] ?? '';
      if (segment.length < 1) { continue; }
      const offset = currentText.length;
      currentText += segment;
      switch (span.kind) {
        case 'plain':
          break;
        case 'bold':
          currentEntities.push({ type: 'bold', offset, length: segment.length });
          break;
        case 'italic':
          currentEntities.push({ type: 'italic', offset, length: segment.length });
          break;
        case 'code':
          currentEntities.push({ type: 'code', offset, length: segment.length });
          break;
        case 'link':
          currentEntities.push({ type: 'text_link', offset, length: segment.length, url: span.url });
          break;
      }
    }
  }
  flush();
  return paragraphs;
}

/** Полное `InputRichMessage` (все блоки — абзацы; таблицы/цитаты добавляет адаптер). */
export function renderTgRichMessage(value: FormattedText): TgInputRichMessage {
  return { blocks: renderTgRichBlocks(value) };
}

/** Строгий ISO-8601 UTC с миллисекундами и суффиксом `.000Z`. */
export function isUtcMillisIso(value: string): boolean {
  return UTC_MILLIS_ISO.test(value);
}
