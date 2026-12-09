/**
 * P07-MAX · криптографическая верификация доказательств телефона
 * (`MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT`) и сборка `P07ChannelProof`
 * (docs/P07-MAX-CONTRACT.md §2.2, §4.1; D19, D20, D61, D113).
 */
import { createHash, createHmac } from 'node:crypto';
import {
  decodeP07ChannelProof,
  type P07ChannelProof,
  type P07ProofAdmission,
} from '@fixlevelup/p03-contracts/p07';
import type {
  ConnectionSecretMaterial,
  ExtractedProof,
  MiniAppContactIntakePort,
  VerifiedEvent,
} from '../shared/ports.js';
import { timingSafeEqualUtf8 } from './max.codec.js';
import {
  MaxJsonError,
  MaxTimestampError,
  parseMaxBotTimestampMs,
  parseMaxJsonLossless,
  parseMaxMiniAppTimestamp,
  parseMaxMiniAppUnixSeconds,
  type MaxMiniAppTimestamp,
} from './max.int64-json.js';
import { MAX_PROVIDER, type MaxContactAttachment } from './max.types.js';

export type MaxProofErrorCode =
  | 'CHANNEL_PROOF_REQUIRED'
  | 'MINIAPP_INIT_DATA_INVALID'
  | 'MINIAPP_INIT_DATA_EXPIRED'
  | 'ACCESS_TOKEN_MISSING';

export class MaxProofError extends Error {
  constructor(readonly code: MaxProofErrorCode) {
    super(`MAX proof error: ${code}`);
    this.name = 'MaxProofError';
  }
}

const HEX_SHA256 = /^[0-9a-f]{64}$/iu;
const E164_PATTERN = /^\+[1-9][0-9]{9,14}$/u;

/**
 * Нормализует телефонный номер из vCard / MiniApp в строгий E.164 (`+...`).
 * Преобразует локальный РФ-формат `8XXXXXXXXXX` в `+7XXXXXXXXXX`.
 * Отклоняет произвольные символы (буквы, `;ext=`, повторный `+` и т.п.) и неоднозначный 10-значный национальный номер.
 */
export function normalizeMaxPhoneToE164(rawPhone: string): string {
  if (typeof rawPhone !== 'string') {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  const withoutScheme = rawPhone.trim().replace(/^tel:/iu, '');
  const trimmed = withoutScheme.trim();
  if (trimmed.length === 0 || trimmed.length > 32) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  let digits = '';
  let plusCount = 0;
  for (const ch of trimmed) {
    if (ch === '+') {
      plusCount += 1;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      digits += ch;
      continue;
    }
    if (ch === ' ' || ch === '-' || ch === '.' || ch === '(' || ch === ')') {
      continue;
    }
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  if (plusCount > 1 || (plusCount === 1 && !trimmed.startsWith('+'))) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  if (digits.length < 10 || digits.length > 15) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  let candidate: string;
  if (plusCount === 1) {
    candidate = `+${digits}`;
  } else if (digits.length === 11 && digits.startsWith('8')) {
    candidate = `+7${digits.slice(1)}`;
  } else if (digits.length >= 11 && !digits.startsWith('0')) {
    candidate = `+${digits}`;
  } else {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  if (!E164_PATTERN.test(candidate)) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  return candidate;
}

function findVcfValueColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      return i;
    }
  }
  return -1;
}

/**
 * Разворачивает RFC 6350 line folding (`CRLF`/`LF` + `SP`/`HTAB`) на копии строки
 * и извлекает единственный уникальный телефон `TEL` (включая групповые свойства `item1.TEL`).
 * При отсутствии `TEL` или наличии нескольких различающихся `TEL` отклоняет как `CHANNEL_PROOF_REQUIRED`.
 */
export function extractUniqueTelFromVcf(rawVcfInfo: string): string {
  // Работаем строго на копии: исходный rawVcfInfo используется в HMAC без изменений.
  const unfolded = rawVcfInfo.replace(/\r?\n[ \t]/gu, '');
  const lines = unfolded.split(/\r?\n/u);
  const phones = new Set<string>();

  for (const line of lines) {
    const colonIdx = findVcfValueColon(line);
    if (colonIdx <= 0) { continue; }
    const rawProp = line.slice(0, colonIdx).split(';')[0]?.trim().toUpperCase() ?? '';
    const dotIdx = rawProp.lastIndexOf('.');
    const propertyName = dotIdx >= 0 ? rawProp.slice(dotIdx + 1) : rawProp;
    if (propertyName !== 'TEL') { continue; }
    const rawValue = line.slice(colonIdx + 1).trim();
    if (rawValue.length === 0) { continue; }
    phones.add(normalizeMaxPhoneToE164(rawValue));
  }

  if (phones.size !== 1) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  const [onlyPhone] = phones;
  if (onlyPhone === undefined) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  return onlyPhone;
}

/**
 * Верифицирует `MAX_BOT_CONTACT` (§4.1 п.1):
 *   * приватный диалог (`chat_type === 'dialog'`);
 *   * `payload.vcf_info` непустой и НЕ модифицируется перед HMAC;
 *   * `payload.hash` — 64-символьный hex `HMAC-SHA256(accessToken, vcf_info)`;
 *   * при наличии `payload.max_info.user_id` — строго равен `subject`;
 *   * на копии `vcf_info` разворачивается RFC 6350 folding (разные `TEL` запрещены);
 *   * `issuedAt` вычисляется строго из миллисекунд `message.timestamp`.
 */
export function verifyMaxBotContact(input: {
  readonly accessToken: string;
  readonly subject: string;
  readonly chatType: string | undefined;
  readonly messageTimestampMs: number;
  readonly contact: MaxContactAttachment['payload'];
}): ExtractedProof {
  if (input.accessToken.length < 1) {
    throw new MaxProofError('ACCESS_TOKEN_MISSING');
  }
  if (input.chatType !== 'dialog') {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  const rawVcfInfo = input.contact.vcf_info;
  const hash = input.contact.hash;
  if (typeof rawVcfInfo !== 'string' || rawVcfInfo.length < 1
    || typeof hash !== 'string' || !HEX_SHA256.test(hash)) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }
  const rawMaxInfo: unknown = input.contact.max_info;
  if (rawMaxInfo !== undefined && rawMaxInfo !== null) {
    if (
      typeof rawMaxInfo !== 'object'
      || Array.isArray(rawMaxInfo)
      || (rawMaxInfo as { readonly user_id?: unknown }).user_id !== input.subject
    ) {
      throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
    }
  }

  // Точный HMAC по сырой строке `vcf_info` (без `.trim()` и без нормализации `\r\n`).
  const expectedHash = createHmac('sha256', input.accessToken)
    .update(rawVcfInfo, 'utf8')
    .digest('hex');
  if (!timingSafeEqualUtf8(expectedHash.toLowerCase(), hash.toLowerCase())) {
    throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
  }

  const numberE164 = extractUniqueTelFromVcf(rawVcfInfo);
  let timestampMs: number;
  try {
    timestampMs = parseMaxBotTimestampMs(input.messageTimestampMs);
  } catch (error) {
    if (error instanceof MaxTimestampError) {
      throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
    }
    throw error;
  }

  return {
    method: 'MAX_BOT_CONTACT',
    numberE164,
    issuedAt: new Date(timestampMs).toISOString(),
    senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
    platformExpiresAt: null,
  };
}

export interface VerifiedMaxMiniAppInitData {
  readonly userId: string;
  readonly chatId: string | null;
  readonly chatType: string | null;
  readonly authDateSec: number;
  readonly secretKey: Buffer;
  readonly displayName: string | null;
}

export interface MiniAppVerifyOptions {
  readonly maxAgeSec?: number | undefined;
  readonly futureSkewSec?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_MINIAPP_MAX_AGE_SEC = 900;
const DEFAULT_MINIAPP_FUTURE_SKEW_SEC = 60;

/**
 * Разбирает `initData` строго без дублирующихся ключей query-строки.
 * Возвращает декодированные пары `[key, value]` для `data_check_string`.
 */
function parseStrictInitDataPairs(initData: string): Map<string, string> {
  if (typeof initData !== 'string' || initData.length < 1 || initData.length > 8192) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }
  const normalized = initData.startsWith('?') ? initData.slice(1) : initData;
  if (normalized.length < 1) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }
  const pairs = new Map<string, string>();
  for (const part of normalized.split('&')) {
    if (part.length === 0) {
      throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
    }
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
    }
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(part.slice(0, eq).replaceAll('+', ' '));
      value = decodeURIComponent(part.slice(eq + 1).replaceAll('+', ' '));
    } catch {
      throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
    }
    if (key.length < 1 || pairs.has(key)) {
      throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
    }
    pairs.set(key, value);
  }
  return pairs;
}

function assertUnixSecondsWindow(
  authDateSec: number,
  nowMs: number,
  maxAgeSec: number,
  futureSkewSec: number,
): void {
  const nowSec = Math.floor(nowMs / 1000);
  if (authDateSec > nowSec + futureSkewSec) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }
  if (nowSec - authDateSec > maxAgeSec) {
    throw new MaxProofError('MINIAPP_INIT_DATA_EXPIRED');
  }
}

/**
 * Верификация `WebAppData` MAX Mini App (§4.1 п.2, §6.2):
 *   * запрет дублей ключей query-строки;
 *   * `auth_date` строго в секундах Unix (миллисекунды отклоняются);
 *   * `secretKey = HMAC-SHA256("WebAppData", accessToken)`;
 *   * `hash = HMAC-SHA256(secretKey, data_check_string)` через `timingSafeEqual`;
 *   * `user` разбирается через `parseMaxJsonLossless` для точного `int64` `user.id` / `user.user_id`.
 */
export function verifyMaxMiniAppInitData(
  accessToken: string,
  initData: string,
  options?: MiniAppVerifyOptions,
): VerifiedMaxMiniAppInitData {
  if (accessToken.length < 1) {
    throw new MaxProofError('ACCESS_TOKEN_MISSING');
  }
  const pairs = parseStrictInitDataPairs(initData);
  const hash = pairs.get('hash');
  const authDateRaw = pairs.get('auth_date');
  const userRaw = pairs.get('user');
  if (hash === undefined || !HEX_SHA256.test(hash) || authDateRaw === undefined || userRaw === undefined) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }

  const checkEntries = [...pairs.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`);
  const dataCheckString = checkEntries.join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const expectedHash = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  if (!timingSafeEqualUtf8(expectedHash.toLowerCase(), hash.toLowerCase())) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }

  let authDateSec: number;
  try {
    authDateSec = parseMaxMiniAppUnixSeconds(authDateRaw);
  } catch {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }

  const nowMs = (options?.now ?? (() => new Date()))().getTime();
  const maxAgeSec = options?.maxAgeSec ?? DEFAULT_MINIAPP_MAX_AGE_SEC;
  const futureSkewSec = options?.futureSkewSec ?? DEFAULT_MINIAPP_FUTURE_SKEW_SEC;
  assertUnixSecondsWindow(authDateSec, nowMs, maxAgeSec, futureSkewSec);

  let userParsed: unknown;
  try {
    userParsed = parseMaxJsonLossless(userRaw, { rootParentKey: 'user' });
  } catch (error) {
    if (error instanceof MaxJsonError) {
      throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
    }
    throw error;
  }

  if (userParsed === null || typeof userParsed !== 'object' || Array.isArray(userParsed)) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }
  const userObj = userParsed as Record<string, unknown>;
  const userId = userObj['id'] ?? userObj['user_id'];
  if (typeof userId !== 'string' || !/^(0|-?[1-9][0-9]*)$/u.test(userId)) {
    throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
  }

  const rawName = userObj['first_name'] ?? userObj['name'];
  const lastName = typeof userObj['last_name'] === 'string' ? userObj['last_name'].trim() : '';
  let displayName: string | null = null;
  if (typeof rawName === 'string' && rawName.trim().length > 0) {
    const combined = (lastName.length > 0 ? `${rawName.trim()} ${lastName}` : rawName.trim()).normalize('NFC');
    let cleaned = '';
    for (const ch of combined) {
      const code = ch.charCodeAt(0);
      cleaned += (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) ? ' ' : ch;
    }
    const trimmedName = cleaned.replace(/\s+/gu, ' ').slice(0, 200).trim();
    displayName = trimmedName.length > 0 ? trimmedName : null;
  }

  let chatId: string | null = null;
  let chatType: string | null = null;
  const chatRaw = pairs.get('chat');
  if (chatRaw !== undefined) {
    let chatParsed: unknown;
    try {
      chatParsed = parseMaxJsonLossless(chatRaw, { rootParentKey: 'chat' });
    } catch (error) {
      if (error instanceof MaxJsonError) {
        throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
      }
      throw error;
    }
    if (chatParsed !== null && typeof chatParsed === 'object' && !Array.isArray(chatParsed)) {
      const chatObj = chatParsed as Record<string, unknown>;
      if (typeof chatObj['type'] === 'string' && chatObj['type'].length > 0) {
        chatType = chatObj['type'];
      }
      const rawChatId = chatObj['id'] ?? chatObj['chat_id'];
      if (typeof rawChatId === 'string' && /^(0|-?[1-9][0-9]*)$/u.test(rawChatId)) {
        chatId = rawChatId;
      }
    }
  }

  return { userId, chatId, chatType, authDateSec, secretKey, displayName };
}

/**
 * Реализация `MiniAppContactIntakePort` для резервного подтверждения телефона
 * в шторке `apps/miniapp` (`MAX_MINIAPP_CONTACT`, D113).
 */
export function createMaxMiniAppContactVerifier(
  options?: MiniAppVerifyOptions,
): MiniAppContactIntakePort {
  return {
    verifyAndNormalizeContact(material: ConnectionSecretMaterial, input) {
      try {
        if (material.provider !== MAX_PROVIDER || !material.accessToken) {
          throw new MaxProofError('ACCESS_TOKEN_MISSING');
        }
        const receivedAtMs = Date.parse(input.receivedAt);
        const effectiveNow = Number.isFinite(receivedAtMs) ? () => new Date(receivedAtMs) : options?.now;
        const verifiedInit = verifyMaxMiniAppInitData(material.accessToken, input.initData, {
          ...options,
          now: effectiveNow,
        });

        if (input.expectedSubject !== undefined && verifiedInit.userId !== input.expectedSubject) {
          throw new MaxProofError('MINIAPP_INIT_DATA_INVALID');
        }

        if (input.error === 'user_refused_provide_phone_number') {
          return Promise.resolve({ kind: 'REFUSED', subject: verifiedInit.userId });
        }
        if (input.error !== undefined || input.contact === undefined) {
          throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
        }

        const maxAgeSec = options?.maxAgeSec ?? DEFAULT_MINIAPP_MAX_AGE_SEC;
        const futureSkewSec = options?.futureSkewSec ?? DEFAULT_MINIAPP_FUTURE_SKEW_SEC;
        const nowMs = effectiveNow ? effectiveNow().getTime() : Date.now();

        // Локальная привязка: сужение `input.contact` не переживает замыкание ниже.
        const contact = input.contact;
        let contactAuthDate: MaxMiniAppTimestamp;
        try {
          contactAuthDate = parseMaxMiniAppTimestamp(contact.authDate);
        } catch {
          throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
        }
        const contactAuthDateSec = contactAuthDate.seconds;

        if (!HEX_SHA256.test(contact.hash)) {
          throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
        }
        // Сначала проверяем криптоподпись контакта до проверки окна времени и нормализации телефона,
        // чтобы поддельный контакт всегда отклонялся как CHANNEL_PROOF_REQUIRED (422), а не 401.
        //
        // `authDate` подписывается КЛИЕНТОМ, и подпись считается над тем значением,
        // которое он отправил. Живой прогон 09.12.2026 показал, что клиент MAX
        // присылает миллисекунды (13 цифр), тогда как в `WebAppData` то же поле —
        // секунды. Поэтому проверяются оба представления ОДНОГО И ТОГО ЖЕ момента
        // времени: это не ослабление проверки — секрет бота по-прежнему нужен, —
        // а допуск двух канонических записей одного значения.
        //
        // КЛЮЧ ПОДПИСИ ДРУГОЙ, ЧЕМ У `initData`. Документация MAX
        // (https://dev.max.ru/docs/webapps/bridge, «Проверка номера телефона»)
        // задаёт `HMAC_SHA256(authDate + phone + userId, botToken)`, то есть
        // токен бота как ключ НАПРЯМУЮ. Для `initData` ключ производный:
        // `HMAC_SHA256("WebAppData", accessToken)`. Перепутать их — значит
        // отклонять любой честный контакт с `422 CHANNEL_PROOF_REQUIRED`, что и
        // наблюдалось в живом прогоне.
        const phoneDigits = contact.phone.trim().replace(/^\+/, '');
        const authDateCandidates = [contactAuthDate.raw, String(contactAuthDateSec)]
          .filter((value, index, all) => all.indexOf(value) === index);
        // Первым идёт документированный ключ; производный оставлен вторым, чтобы
        // не сломать уже выпущенные доказательства, если клиент считал иначе.
        const hmacKeys = [Buffer.from(material.accessToken, 'utf8'), verifiedInit.secretKey];
        const hmacVerified = authDateCandidates.some((authDateText) => {
          const checkString = `authDate=${authDateText}\nphone=${phoneDigits}\nuserId=${verifiedInit.userId}`;
          return hmacKeys.some((key) => {
            const expectedContactHash = createHmac('sha256', key)
              .update(checkString, 'utf8')
              .digest('hex');
            return timingSafeEqualUtf8(expectedContactHash.toLowerCase(), contact.hash.toLowerCase());
          });
        });
        if (!hmacVerified) {
          throw new MaxProofError('CHANNEL_PROOF_REQUIRED');
        }

        assertUnixSecondsWindow(contactAuthDateSec, nowMs, maxAgeSec, futureSkewSec);
        const numberE164 = normalizeMaxPhoneToE164(input.contact.phone);

        // Приватный чат обязателен для MAX_MINIAPP_CONTACT: если Mini App открыт из группового чата,
        // не направляем личную карточку в групповой chatId.
        const privateChatId = verifiedInit.chatType === null || verifiedInit.chatType === 'dialog'
          ? verifiedInit.chatId
          : null;

        const payloadSha256 = createHash('sha256').update(input.rawBody).digest('hex');
        return Promise.resolve({
          kind: 'PROOF',
          subject: verifiedInit.userId,
          ...(privateChatId !== null ? { chatAddress: privateChatId } : {}),
          payloadSha256,
          extracted: {
            method: 'MAX_MINIAPP_CONTACT',
            numberE164,
            issuedAt: new Date(contactAuthDateSec * 1000).toISOString(),
            senderLink: {
              kind: 'MAX_MINIAPP_HMAC',
              hmacVerified: true,
              userId: verifiedInit.userId,
            },
            platformExpiresAt: null,
          },
        });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** Собирает строгий `P07ChannelProof` из `VerifiedEvent` и серверного допуска `ProofAdmissionService`. */
export function buildMaxChannelProof(
  event: Pick<VerifiedEvent, 'provider' | 'connectionId' | 'subject' | 'payloadSha256' | 'proof'>,
  admission: P07ProofAdmission,
): P07ChannelProof | null {
  if (event.proof === null) { return null; }
  return decodeP07ChannelProof({
    provider: event.provider,
    connectionId: event.connectionId,
    subject: event.subject,
    method: event.proof.method,
    number: event.proof.numberE164,
    payloadSha256: event.payloadSha256,
    issuedAt: event.proof.issuedAt,
    admission,
    senderLink: event.proof.senderLink,
  });
}
