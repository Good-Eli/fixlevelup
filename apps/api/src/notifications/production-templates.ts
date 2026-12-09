/**
 * P07-MAX-LIVE · Боевой `NotificationTemplatePort` (`FormattedText` JSON, D111)
 * и вычисление/проверка дайджестов операционных ворот `Q18-2` / `Q18-3`
 * (docs/P07-MAX-LIVE-CONTRACT.md §2.1–§2.2, LIVE-02, LIVE-P1-3).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { ClientStatus } from '@fixlevelup/p03-contracts/p07';
import {
  MAX_RENDERED_TEXT_LENGTH,
  assertFormattedText,
  bold,
  italic,
  plain,
  textOf,
  userText,
  type TextSpan,
} from '../channels/shared/typography.js';
import { OUTBOX_MAX_ATTEMPTS } from '../infrastructure/outbox/outbox-store.js';
import {
  DEFAULT_NOTIFICATION_TIMING,
  type NotificationTemplateInput,
  type NotificationTemplatePort,
  type NotificationTimingConfig,
  type RenderedNotificationTemplate,
} from './ports.js';

const textEncoder = new TextEncoder();
const HEX64 = /^[0-9a-f]{64}$/;

export type Q18GateErrorCode =
  | 'Q18_2_DIGEST_MISSING'
  | 'Q18_2_DIGEST_INVALID'
  | 'Q18_2_DIGEST_MISMATCH'
  | 'Q18_2_LEGAL_DOCUMENTS_INCOMPLETE'
  | 'Q18_3_DIGEST_MISSING'
  | 'Q18_3_DIGEST_INVALID'
  | 'Q18_3_DIGEST_MISMATCH';

export class Q18GateError extends Error {
  constructor(readonly code: Q18GateErrorCode) {
    super(`Q18 operational gate failed: ${code}`);
    this.name = 'Q18GateError';
  }
}

const CLIENT_STATUS_LABELS: Readonly<Record<ClientStatus, string>> = Object.freeze({
  ACCEPTED: 'принята в обработку',
  UNDER_REVIEW: 'ожидает вашего уточнения',
  IN_PROGRESS: 'в работе у мастера',
  CLOSED: 'выполнена и закрыта',
  CANCELLED: 'отменена',
  UNKNOWN: 'уточняется',
});

/** Преобразует статус заявки в человекочитаемую подпись без сырых enum-кодов (`D111`). */
export function humanReadableClientStatus(status: ClientStatus): string {
  return CLIENT_STATUS_LABELS[status];
}

function stripForbiddenControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      continue;
    }
    out += value.charAt(i);
  }
  return out.trim();
}

function safeUserSpan(raw: string, maxCodeUnits: number): TextSpan {
  const cleaned = stripForbiddenControlChars(raw);
  let bounded = cleaned;
  if (cleaned.length > maxCodeUnits) {
    let end = Math.max(0, maxCodeUnits - 1);
    if (end > 0) {
      const code = cleaned.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    bounded = `${cleaned.slice(0, end)}…`;
  }
  return userText(bounded.length > 0 ? bounded : '—');
}

function buildProductionSpans(input: NotificationTemplateInput): readonly TextSpan[] {
  const spans: TextSpan[] = [];
  switch (input.purpose) {
    case 'REQUEST_ACCEPTED': {
      spans.push(bold(`Заявка № ${input.publicNumber}`));
      spans.push(plain(` принята. Текущий статус: ${humanReadableClientStatus(input.clientStatus)}.`));
      if (input.isGroupCopy) {
        spans.push(plain('\n'));
        spans.push(italic('Уведомление направлено вам как участнику совместной истории заявок.'));
        const address = input.visibleFields?.address ? stripForbiddenControlChars(input.visibleFields.address) : '';
        const contacts = input.visibleFields?.contacts ? stripForbiddenControlChars(input.visibleFields.contacts) : '';
        if (address.length > 0) {
          spans.push(plain('\nАдрес: '));
          spans.push(safeUserSpan(address, 500));
        }
        if (contacts.length > 0) {
          spans.push(plain('\nКонтакт: '));
          spans.push(safeUserSpan(contacts, 300));
        }
      }
      break;
    }
    case 'STATUS_CHANGED': {
      spans.push(bold(`Заявка № ${input.publicNumber}`));
      spans.push(plain(`: статус обновлён — ${humanReadableClientStatus(input.clientStatus)}.`));
      if (input.isGroupCopy) {
        spans.push(plain('\n'));
        spans.push(italic('Копия уведомления для участника вашей группы истории.'));
      }
      break;
    }
    case 'STAFF_MESSAGE': {
      spans.push(bold(`Сообщение по заявке № ${input.publicNumber}`));
      if (input.isGroupCopy) {
        spans.push(plain(' '));
        spans.push(italic('(копия для участника группы)'));
      }
      spans.push(plain('\n'));
      const prefixLen = textOf(spans).length;
      const remaining = Math.max(1, MAX_RENDERED_TEXT_LENGTH - prefixLen);
      spans.push(safeUserSpan(input.body, remaining));
      break;
    }
    case 'INQUIRY_REPLY': {
      spans.push(bold('Ответ специалиста по вашему обращению'));
      spans.push(plain('\n'));
      const prefixLen = textOf(spans).length;
      const remaining = Math.max(1, MAX_RENDERED_TEXT_LENGTH - prefixLen);
      spans.push(safeUserSpan(input.body, remaining));
      break;
    }
    case 'REMOVED_FROM_GROUP': {
      spans.push(bold('Совместная история заявок'));
      // P07-SCENARIOS.md:521: «Участники группы имеют одинаковое положение,
      // отдельного владельца группы нет» — уведомление не может ссылаться на
      // владельца. Уведомление отправляется только при удалении ДРУГИМ
      // участником (`isSelfLeave` в history/groups/service.ts:693), поэтому
      // формулировка говорит именно об удалении участником.
      spans.push(
        plain(
          '\nУчастник группы удалил ваш номер из её состава. '
            + 'Доступ к совместной истории заявок закрыт. '
            + 'Ваши личные заявки остаются доступными вам в обычном режиме.',
        ),
      );
      break;
    }
  }
  assertFormattedText(spans);
  return spans;
}

/**
 * Боевой `NotificationTemplatePort` (`Q18-2`, `D111`):
 * сериализует нейтральный микро-AST `FormattedText` JSON в `Uint8Array`.
 */
export function createProductionTemplates(): NotificationTemplatePort {
  return {
    render(input: NotificationTemplateInput): RenderedNotificationTemplate {
      const spans = buildProductionSpans(input);
      return {
        templateCode: input.purpose,
        templateVersion: 1,
        body: textEncoder.encode(JSON.stringify(spans)),
        actionTokens: [],
      };
    },
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function timingSafeHexEqual(left: string, right: string): boolean {
  if (!HEX64.test(left) || !HEX64.test(right)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

export interface Q182LegalDocumentDigestInput {
  readonly purpose: string;
  readonly kind: string;
  readonly checksum: string;
}

const CANONICAL_Q18_2_FIXTURES: readonly NotificationTemplateInput[] = Object.freeze([
  {
    purpose: 'REQUEST_ACCEPTED',
    publicNumber: '000000',
    clientStatus: 'ACCEPTED',
    requestId: '00000000-0000-4000-8000-000000000001',
    requestVersion: 1,
    isGroupCopy: false,
  },
  {
    purpose: 'REQUEST_ACCEPTED',
    publicNumber: '000000',
    clientStatus: 'ACCEPTED',
    requestId: '00000000-0000-4000-8000-000000000001',
    requestVersion: 1,
    isGroupCopy: true,
    visibleFields: { address: 'SAMPLE_ADDRESS', contacts: 'SAMPLE_CONTACT' },
  },
  {
    purpose: 'STATUS_CHANGED',
    publicNumber: '000000',
    clientStatus: 'IN_PROGRESS',
    requestId: '00000000-0000-4000-8000-000000000001',
    requestVersion: 2,
    isGroupCopy: false,
  },
  {
    purpose: 'STAFF_MESSAGE',
    publicNumber: '000000',
    requestId: '00000000-0000-4000-8000-000000000001',
    messageId: '00000000-0000-4000-8000-000000000002',
    body: 'SAMPLE_MESSAGE',
    isGroupCopy: false,
  },
  {
    purpose: 'INQUIRY_REPLY',
    taskId: '00000000-0000-4000-8000-000000000003',
    replyId: '00000000-0000-4000-8000-000000000004',
    body: 'SAMPLE_REPLY',
  },
  {
    purpose: 'REMOVED_FROM_GROUP',
    membershipId: '00000000-0000-4000-8000-000000000005',
    noticeId: '00000000-0000-4000-8000-000000000006',
  },
]);

/** Вычисляет SHA-256 дайджест операционных ворот `Q18-2` по шаблонам и активным `legal_documents`. */
export function computeQ182TextsDigest(legalDocuments: readonly Q182LegalDocumentDigestInput[]): string {
  const templates = createProductionTemplates();
  const renderedTemplates = CANONICAL_Q18_2_FIXTURES.map((fixture) => {
    const rendered = templates.render(fixture);
    return {
      templateCode: rendered.templateCode,
      templateVersion: rendered.templateVersion,
      bodyUtf8: Buffer.from(rendered.body).toString('utf8'),
    };
  });
  const normalizedLegal = [...legalDocuments]
    .map((doc) => ({ purpose: doc.purpose, kind: doc.kind, checksum: doc.checksum.toLowerCase() }))
    .sort((a, b) => `${a.purpose}:${a.kind}`.localeCompare(`${b.purpose}:${b.kind}`));

  return sha256Hex(canonicalJson({
    schemaVersion: 1,
    statusLabels: CLIENT_STATUS_LABELS,
    templates: renderedTemplates,
    legalDocuments: normalizedLegal,
  }));
}

/** Fail-closed проверка `FIXLEVELUP_Q18_2_TEXTS_DIGEST`. */
export function assertQ182TextsDigest(
  expectedDigest: string | undefined,
  legalDocuments: readonly Q182LegalDocumentDigestInput[],
): string {
  if (expectedDigest === undefined || expectedDigest.trim().length === 0) {
    throw new Q18GateError('Q18_2_DIGEST_MISSING');
  }
  const normalized = expectedDigest.trim().toLowerCase();
  if (!HEX64.test(normalized)) {
    throw new Q18GateError('Q18_2_DIGEST_INVALID');
  }
  const hasRequestProcessing = legalDocuments.some(
    (doc) => doc.purpose === 'REQUEST_PROCESSING' && doc.kind === 'CONSENT_FORM' && HEX64.test(doc.checksum.trim().toLowerCase()),
  );
  const hasCrossChannel = legalDocuments.some(
    (doc) => doc.purpose === 'CROSS_CHANNEL_IDENTITY' && doc.kind === 'CONSENT_FORM' && HEX64.test(doc.checksum.trim().toLowerCase()),
  );
  if (!hasRequestProcessing || !hasCrossChannel) {
    throw new Q18GateError('Q18_2_LEGAL_DOCUMENTS_INCOMPLETE');
  }
  const actual = computeQ182TextsDigest(legalDocuments);
  if (!timingSafeHexEqual(actual, normalized)) {
    throw new Q18GateError('Q18_2_DIGEST_MISMATCH');
  }
  return actual;
}

export interface Q183PolicyConfig {
  readonly schemaVersion: 1;
  readonly timing: NotificationTimingConfig;
  readonly outboxMaxAttempts: number;
  readonly channels: {
    readonly MAX: {
      readonly globalRps: number;
      readonly perDialogMsgPerSec: number;
      readonly albumCoalesceMs: number;
    };
    readonly VK: {
      readonly apiVersion: string;
      readonly editWindowSeconds: number;
      readonly backoffCodes: readonly number[];
    };
    readonly TG: {
      readonly status: 'FROZEN_D115';
      readonly respectRetryAfter: boolean;
    };
  };
}

export const Q18_3_PRODUCTION_POLICY: Q183PolicyConfig = Object.freeze({
  schemaVersion: 1,
  timing: DEFAULT_NOTIFICATION_TIMING,
  outboxMaxAttempts: OUTBOX_MAX_ATTEMPTS,
  channels: Object.freeze({
    MAX: Object.freeze({
      globalRps: 30,
      perDialogMsgPerSec: 2,
      albumCoalesceMs: 900,
    }),
    VK: Object.freeze({
      apiVersion: '5.199',
      editWindowSeconds: 86_400,
      backoffCodes: Object.freeze([6, 9, 429]),
    }),
    TG: Object.freeze({
      status: 'FROZEN_D115',
      respectRetryAfter: true,
    }),
  }),
});

/** Вычисляет SHA-256 дайджест операционных ворот `Q18-3`. */
export function computeQ183PolicyDigest(policy: Q183PolicyConfig = Q18_3_PRODUCTION_POLICY): string {
  return sha256Hex(canonicalJson(policy));
}

/** Fail-closed проверка `FIXLEVELUP_Q18_3_POLICY_DIGEST`. */
export function assertQ183PolicyDigest(
  expectedDigest: string | undefined,
  policy: Q183PolicyConfig = Q18_3_PRODUCTION_POLICY,
): string {
  if (expectedDigest === undefined || expectedDigest.trim().length === 0) {
    throw new Q18GateError('Q18_3_DIGEST_MISSING');
  }
  const normalized = expectedDigest.trim().toLowerCase();
  if (!HEX64.test(normalized)) {
    throw new Q18GateError('Q18_3_DIGEST_INVALID');
  }
  const actual = computeQ183PolicyDigest(policy);
  if (!timingSafeHexEqual(actual, normalized)) {
    throw new Q18GateError('Q18_3_DIGEST_MISMATCH');
  }
  return actual;
}
