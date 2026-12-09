/**
 * P07-MAX · строгий рекурсивно-спускной JSON-ридер RFC 8259 с сохранением `int64`
 * идентификаторов в виде точных десятичных строк и жёсткой проверкой единиц времени
 * (docs/P07-MAX-CONTRACT.md §2; D107, MAX-S1).
 *
 * Никаких внешних SDK и никакой эвристики `> 1e12` для угадывания единиц времени:
 *   * `Update.timestamp` и `message.timestamp` — строго миллисекунды Unix (`int64`).
 *   * `WebAppData.auth_date` и `contact.authDate` — строго секунды Unix.
 */

export type MaxJsonErrorCode =
  | 'SYNTAX_ERROR'
  | 'DUPLICATE_KEY'
  | 'MALFORMED_INT64_ID'
  | 'MAX_DEPTH_EXCEEDED';

export class MaxJsonError extends Error {
  constructor(readonly code: MaxJsonErrorCode) {
    super(`MAX JSON error: ${code}`);
    this.name = 'MaxJsonError';
  }
}

export type MaxTimestampErrorCode = 'INVALID_BOT_TIMESTAMP_MS' | 'INVALID_MINIAPP_UNIX_SECONDS';

export class MaxTimestampError extends Error {
  constructor(readonly code: MaxTimestampErrorCode) {
    super(`MAX timestamp error: ${code}`);
    this.name = 'MaxTimestampError';
  }
}

/** Имена полей, содержащих `int64` идентификаторы в любом объекте. */
const INT64_ID_KEYS = new Set([
  'user_id',
  'chat_id',
  'sender_id',
  'recipient_id',
  'from_id',
  'owner_id',
]);

/** Объекты-субъекты/чаты, в которых поле `id` также является `int64`. */
const SUBJECT_CONTAINER_KEYS = new Set([
  'sender',
  'recipient',
  'user',
  'chat',
  'from',
  'author',
]);

const INT64_DECIMAL_PATTERN = /^(0|-?[1-9][0-9]*)$/u;
const MIN_INT64 = -9223372036854775808n;
const MAX_INT64 = 9223372036854775807n;

function validateInt64Decimal(raw: string): string {
  if (!INT64_DECIMAL_PATTERN.test(raw)) {
    throw new MaxJsonError('MALFORMED_INT64_ID');
  }
  const value = BigInt(raw);
  if (value < MIN_INT64 || value > MAX_INT64) {
    throw new MaxJsonError('MALFORMED_INT64_ID');
  }
  return raw;
}
const MAX_JSON_DEPTH = 64;

/** 2020-01-01T00:00:00.000Z .. 2100-01-01T00:00:00.000Z в миллисекундах. */
const MIN_BOT_TIMESTAMP_MS = 1_577_836_800_000;
const MAX_BOT_TIMESTAMP_MS = 4_102_444_800_000;

/** 2020-01-01T00:00:00Z .. 2100-01-01T00:00:00Z в секундах. */
const MINIAPP_UNIX_SEC_PATTERN = /^[1-9][0-9]{9,10}$/u;
const MIN_MINIAPP_UNIX_SEC = 1_577_836_800;
const MAX_MINIAPP_UNIX_SEC = 4_102_444_800;

function isInt64Context(parentKey: string | null, key: string): boolean {
  if (INT64_ID_KEYS.has(key)) { return true; }
  return key === 'id' && parentKey !== null && SUBJECT_CONTAINER_KEYS.has(parentKey);
}

class LosslessJsonParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(rootParentKey: string | null = null): unknown {
    this.skipWhitespace();
    const value = this.parseValue(rootParentKey, false, 0);
    this.skipWhitespace();
    if (this.pos !== this.input.length) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    return value;
  }

  private skipWhitespace(): void {
    while (this.pos < this.input.length) {
      const ch = this.input.charCodeAt(this.pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        this.pos += 1;
      } else {
        break;
      }
    }
  }

  private peek(): string | undefined {
    return this.input[this.pos];
  }

  private expect(char: string): void {
    if (this.input[this.pos] !== char) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    this.pos += 1;
  }

  private parseValue(parentKey: string | null, asInt64String: boolean, depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) {
      throw new MaxJsonError('MAX_DEPTH_EXCEEDED');
    }
    this.skipWhitespace();
    const ch = this.peek();
    if (ch === undefined) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    if (ch === '{') {
      if (asInt64String) { throw new MaxJsonError('MALFORMED_INT64_ID'); }
      return this.parseObject(parentKey, depth + 1);
    }
    if (ch === '[') {
      if (asInt64String) { throw new MaxJsonError('MALFORMED_INT64_ID'); }
      return this.parseArray(parentKey, depth + 1);
    }
    if (ch === '"') {
      const str = this.parseString();
      return asInt64String ? validateInt64Decimal(str) : str;
    }
    if (ch === 't') { return this.parseLiteral('true', true, asInt64String); }
    if (ch === 'f') { return this.parseLiteral('false', false, asInt64String); }
    if (ch === 'n') { return this.parseNull(); }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      return this.parseNumber(asInt64String);
    }
    throw new MaxJsonError('SYNTAX_ERROR');
  }

  private parseObject(parentKey: string | null, depth: number): Record<string, unknown> {
    if (depth > MAX_JSON_DEPTH) {
      throw new MaxJsonError('MAX_DEPTH_EXCEEDED');
    }
    this.expect('{');
    this.skipWhitespace();
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const seenKeys = new Set<string>();

    if (this.peek() === '}') {
      this.pos += 1;
      return result;
    }

    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== '"') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      // Полное декодирование `\uXXXX` и суррогатов выполняется ДО проверки имени ключа.
      const key = this.parseString();
      if (seenKeys.has(key)) {
        throw new MaxJsonError('DUPLICATE_KEY');
      }
      seenKeys.add(key);

      this.skipWhitespace();
      this.expect(':');
      const int64Field = isInt64Context(parentKey, key);
      const value = this.parseValue(key, int64Field, depth);
      Object.defineProperty(result, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });

      this.skipWhitespace();
      const sep = this.peek();
      if (sep === '}') {
        this.pos += 1;
        return result;
      }
      if (sep !== ',') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      this.pos += 1;
    }
  }

  private parseArray(parentKey: string | null, depth: number): unknown[] {
    if (depth > MAX_JSON_DEPTH) {
      throw new MaxJsonError('MAX_DEPTH_EXCEEDED');
    }
    this.expect('[');
    this.skipWhitespace();
    const result: unknown[] = [];
    if (this.peek() === ']') {
      this.pos += 1;
      return result;
    }
    for (;;) {
      result.push(this.parseValue(parentKey, false, depth));
      this.skipWhitespace();
      const sep = this.peek();
      if (sep === ']') {
        this.pos += 1;
        return result;
      }
      if (sep !== ',') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      this.pos += 1;
    }
  }

  private parseString(): string {
    this.expect('"');
    let out = '';
    while (this.pos < this.input.length) {
      const code = this.input.charCodeAt(this.pos);
      if (code === 0x22) {
        this.pos += 1;
        return out;
      }
      if (code < 0x20) {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      if (code === 0x5c) {
        this.pos += 1;
        const esc = this.input[this.pos];
        if (esc === undefined) { throw new MaxJsonError('SYNTAX_ERROR'); }
        this.pos += 1;
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = this.input.slice(this.pos, this.pos + 4);
            if (!/^[0-9a-fA-F]{4}$/u.test(hex)) {
              throw new MaxJsonError('SYNTAX_ERROR');
            }
            this.pos += 4;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            break;
          }
          default:
            throw new MaxJsonError('SYNTAX_ERROR');
        }
      } else {
        out += this.input[this.pos] ?? '';
        this.pos += 1;
      }
    }
    throw new MaxJsonError('SYNTAX_ERROR');
  }

  private parseLiteral<T>(literal: string, value: T, asInt64String: boolean): T {
    if (!this.input.startsWith(literal, this.pos)) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    if (asInt64String) {
      throw new MaxJsonError('MALFORMED_INT64_ID');
    }
    this.pos += literal.length;
    return value;
  }

  private parseNull(): null {
    if (!this.input.startsWith('null', this.pos)) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    this.pos += 4;
    return null;
  }

  private parseNumber(asInt64String: boolean): number | string {
    const start = this.pos;
    if (this.input[this.pos] === '-') {
      this.pos += 1;
    }
    const firstDigit = this.input[this.pos];
    if (firstDigit === undefined || firstDigit < '0' || firstDigit > '9') {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    if (firstDigit === '0') {
      this.pos += 1;
      const next = this.input[this.pos];
      if (next !== undefined && next >= '0' && next <= '9') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
    } else {
      while (this.pos < this.input.length) {
        const ch = this.input[this.pos];
        if (ch !== undefined && ch >= '0' && ch <= '9') {
          this.pos += 1;
        } else {
          break;
        }
      }
    }

    let hasFractionOrExponent = false;
    if (this.input[this.pos] === '.') {
      hasFractionOrExponent = true;
      this.pos += 1;
      const fracDigit = this.input[this.pos];
      if (fracDigit === undefined || fracDigit < '0' || fracDigit > '9') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      while (this.pos < this.input.length) {
        const ch = this.input[this.pos];
        if (ch !== undefined && ch >= '0' && ch <= '9') {
          this.pos += 1;
        } else {
          break;
        }
      }
    }

    if (this.input[this.pos] === 'e' || this.input[this.pos] === 'E') {
      hasFractionOrExponent = true;
      this.pos += 1;
      if (this.input[this.pos] === '+' || this.input[this.pos] === '-') {
        this.pos += 1;
      }
      const expDigit = this.input[this.pos];
      if (expDigit === undefined || expDigit < '0' || expDigit > '9') {
        throw new MaxJsonError('SYNTAX_ERROR');
      }
      while (this.pos < this.input.length) {
        const ch = this.input[this.pos];
        if (ch !== undefined && ch >= '0' && ch <= '9') {
          this.pos += 1;
        } else {
          break;
        }
      }
    }

    const raw = this.input.slice(start, this.pos);
    if (asInt64String) {
      if (hasFractionOrExponent) {
        throw new MaxJsonError('MALFORMED_INT64_ID');
      }
      return validateInt64Decimal(raw);
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new MaxJsonError('SYNTAX_ERROR');
    }
    return parsed;
  }
}

/**
 * Разбирает UTF-8 JSON без потери точности 64-битных идентификаторов MAX.
 * `\uXXXX` в ключах декодируется до проверки, а дубликаты ключей отклоняются.
 */
export function parseMaxJsonLossless(
  rawUtf8: string,
  options?: { readonly rootParentKey?: string | undefined },
): unknown {
  if (typeof rawUtf8 !== 'string') {
    throw new MaxJsonError('SYNTAX_ERROR');
  }
  return new LosslessJsonParser(rawUtf8).parse(options?.rootParentKey ?? null);
}

/**
 * Строгий парсер `Update.timestamp` / `message.timestamp` Bot API MAX:
 * строго миллисекунды Unix (никакой эвристики `> 1e12`).
 */
export function parseMaxBotTimestampMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)
    || value < MIN_BOT_TIMESTAMP_MS || value > MAX_BOT_TIMESTAMP_MS) {
    throw new MaxTimestampError('INVALID_BOT_TIMESTAMP_MS');
  }
  return value;
}

/**
 * Разбор `contact.authDate` Mini App MAX с сохранением ИСХОДНОГО значения.
 *
 * Живая проверка 09.12.2026 (веб-клиент и Android): `WebApp.requestContact()`
 * возвращает `authDate` строкой из **13 цифр** — миллисекунды Unix, а не
 * секунды. Документация MAX описания единиц не даёт, поэтому принимаются оба
 * варианта, а единицы определяются по длине:
 *
 *   * 10 цифр — секунды (как в `WebAppData.auth_date`);
 *   * 13 цифр — миллисекунды.
 *
 * `raw` нужен для HMAC: подпись клиента считается над тем значением, которое он
 * отправил, и подменять его нормализованным нельзя. `seconds` — только для окна
 * времени и `issuedAt`.
 */
export interface MaxMiniAppTimestamp {
  readonly raw: string;
  readonly seconds: number;
}

const MINIAPP_UNIX_MS_PATTERN = /^[1-9][0-9]{12}$/u;

export function parseMaxMiniAppTimestamp(value: unknown): MaxMiniAppTimestamp {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new MaxTimestampError('INVALID_MINIAPP_UNIX_SECONDS');
  }
  const raw = typeof value === 'number'
    ? (Number.isSafeInteger(value) ? String(value) : '')
    : value;
  let seconds: number;
  if (MINIAPP_UNIX_MS_PATTERN.test(raw)) {
    // Миллисекунды: делим вниз, чтобы не завысить время и не пройти окно свежести
    // за счёт округления вверх.
    seconds = Math.floor(Number(raw) / 1000);
  } else if (MINIAPP_UNIX_SEC_PATTERN.test(raw)) {
    seconds = Number(raw);
  } else {
    throw new MaxTimestampError('INVALID_MINIAPP_UNIX_SECONDS');
  }
  if (!Number.isSafeInteger(seconds) || seconds < MIN_MINIAPP_UNIX_SEC || seconds > MAX_MINIAPP_UNIX_SEC) {
    throw new MaxTimestampError('INVALID_MINIAPP_UNIX_SECONDS');
  }
  return { raw, seconds };
}

/**
 * Строгий парсер `WebAppData.auth_date` / `contact.authDate` Mini App MAX:
 * секунды Unix; 13-значные миллисекунды нормализуются к секундам
 * (см. `parseMaxMiniAppTimestamp`).
 */
export function parseMaxMiniAppUnixSeconds(value: unknown): number {
  return parseMaxMiniAppTimestamp(value).seconds;
}
