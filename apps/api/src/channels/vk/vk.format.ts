/**
 * P07-VK · тонкий wire-адаптер форматирования VK `format_data` (`version: 1`,
 * `offset`/`length` строго в UTF-16 code units) поверх общего `renderVkFormattedText`
 * из `channels/shared/typography.ts`
 * (docs/P07-VK-CONTRACT.md §4.1, §7.2; D111).
 */
import {
  MAX_RENDERED_TEXT_LENGTH,
  TypographyError,
  assertFormattedText,
  bold,
  renderVkFormattedText,
  userText,
  type FormattedText,
  type RenderedVkText,
  type VkFormatData,
  type VkFormatItem,
  type VkFormatItemType,
} from '../shared/typography.js';

export { renderVkFormattedText };
export type { RenderedVkText, VkFormatData, VkFormatItem, VkFormatItemType };

export interface VkFormattedWireMessage {
  readonly message: string;
  readonly formatData?: string | undefined;
}

const OUTBOUND_HEADER = 'FixLevelUp';
const OUTBOUND_PREFIX_LEN = `${OUTBOUND_HEADER}\n`.length;
/** 4096 - 'FixLevelUp\n'.length (11) = 4085 UTF-16 code units. */
export const VK_OUTBOUND_PLAIN_MAX_LENGTH = MAX_RENDERED_TEXT_LENGTH - OUTBOUND_PREFIX_LEN;

/** Компиляция `FormattedText` в wire-поля VK `message` + опциональный `format_data` JSON. */
export function formatVkMessage(value: FormattedText): VkFormattedWireMessage {
  const rendered = renderVkFormattedText(value);
  if (rendered.formatData.items.length === 0) {
    return { message: rendered.text };
  }
  return {
    message: rendered.text,
    formatData: JSON.stringify(rendered.formatData),
  };
}

/**
 * Безопасное усечение строки в UTF-16 code units без разрыва суррогатной пары.
 * При превышении `maxUtf16` оставляет место под `'…'`.
 */
export function truncateUtf16Safe(text: string, maxUtf16: number): string {
  if (text.length <= maxUtf16) {
    return text;
  }
  if (maxUtf16 <= 0) {
    return '';
  }
  if (maxUtf16 === 1) {
    return '…';
  }
  let end = maxUtf16 - 1;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

const VALID_SPAN_KINDS = new Set(['plain', 'bold', 'italic', 'code', 'link']);

type ParsedFormattedTextJson =
  | { readonly kind: 'AST'; readonly value: FormattedText }
  | { readonly kind: 'TOO_LONG' }
  | { readonly kind: 'UNSAFE_LINK' }
  | { readonly kind: 'NOT_AST' };

function parseFormattedTextJson(utf8: string): ParsedFormattedTextJson {
  const trimmed = utf8.trim();
  if (!trimmed.startsWith('[')) {
    return { kind: 'NOT_AST' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'NOT_AST' };
  }
  if (!Array.isArray(parsed) || parsed.length < 1) {
    return { kind: 'NOT_AST' };
  }
  for (const item of parsed) {
    if (
      item === null
      || typeof item !== 'object'
      || Array.isArray(item)
      || !VALID_SPAN_KINDS.has(String((item as Record<string, unknown>)['kind']))
    ) {
      return { kind: 'NOT_AST' };
    }
  }
  try {
    assertFormattedText(parsed as FormattedText);
    return { kind: 'AST', value: parsed as FormattedText };
  } catch (error) {
    if (error instanceof TypographyError && (error.code === 'TOO_LONG' || error.code === 'UNSAFE_LINK')) {
      return { kind: error.code };
    }
    return { kind: 'NOT_AST' };
  }
}

/**
 * Декодирует тело исходящего уведомления `OutboundMessage.body`:
 *   - микро-AST `FormattedText` JSON передаётся напрямую в `renderVkFormattedText`;
 *   - валидный микро-AST длиной > 4096 UTF-16 code units (`TOO_LONG`) возвращает `null`
 *     (отказ `PERMANENT` без утечки сырого JSON в plain text);
 *   - plain UTF-8 обёртывается в `[bold('FixLevelUp'), userText('\n' + boundedPlainText)]`
 *     с усечением до 4085 UTF-16 code units, чтобы `format_data` стабильно присутствовал;
 *   - пустое тело возвращает `null` (отказ `PERMANENT`).
 */
export function formatVkOutboundBody(body: Uint8Array): VkFormattedWireMessage | null {
  let utf8: string;
  try {
    utf8 = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return null;
  }
  if (utf8.trim().length < 1) {
    return null;
  }
  const ast = parseFormattedTextJson(utf8);
  if (ast.kind === 'TOO_LONG' || ast.kind === 'UNSAFE_LINK') {
    return null;
  }
  if (ast.kind === 'AST') {
    try {
      return formatVkMessage(ast.value);
    } catch (error) {
      if (error instanceof TypographyError && (error.code === 'TOO_LONG' || error.code === 'UNSAFE_LINK')) {
        return null;
      }
      throw error;
    }
  }
  const boundedPlainText = truncateUtf16Safe(utf8, VK_OUTBOUND_PLAIN_MAX_LENGTH);
  if (boundedPlainText.length < 1) {
    return null;
  }
  return formatVkMessage([bold(OUTBOUND_HEADER), userText(`\n${boundedPlainText}`)]);
}
