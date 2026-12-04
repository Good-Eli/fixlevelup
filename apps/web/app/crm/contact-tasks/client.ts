'use client';

import { P05_RESPONSE_BYTES } from '@fixlevelup/p03-contracts/p05';
import { boundedResponseText } from '../access/p0305-client';

export type ContactTaskKind = 'CALLBACK' | 'GENERAL_INQUIRY' | 'REQUEST_INQUIRY';
export type ContactTaskState = 'OPEN' | 'ASSIGNED' | 'CLOSED' | 'CANCELLED';
export type ContactTaskOutcome = 'REACHED' | 'NOT_REACHED' | 'ANSWERED' | 'DUPLICATE';

export type ContactTaskWireItem =
  | {
      id: string;
      kind: 'CALLBACK';
      cityId: string;
      citySource: string;
      requestId: string | null;
      state: ContactTaskState;
      assigneeStaffId: string | null;
      version: number;
      createdAt: string;
      closedAt: string | null;
      callPolicyOverride: boolean;
    }
  | {
      id: string;
      kind: 'GENERAL_INQUIRY';
      cityId: string;
      citySource: string;
      requestId: null;
      state: ContactTaskState;
      assigneeStaffId: string | null;
      version: number;
      createdAt: string;
      closedAt: string | null;
    }
  | {
      id: string;
      kind: 'REQUEST_INQUIRY';
      cityId: string;
      citySource: string;
      requestId: string;
      state: ContactTaskState;
      assigneeStaffId: string | null;
      version: number;
      createdAt: string;
      closedAt: string | null;
    };

export interface InquiryReplyWire {
  id: string;
  staffId: string;
  body: string;
  createdAt: string;
  deliveryState: 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN' | null;
  deliveryFailureCode: string | null;
}

export interface RequestInquiryMessageWire {
  id: string;
  linkKind: 'CREATED_TASK' | 'ATTACHED_TO_OPEN_TASK';
  body: string;
  createdAt: string;
}

export interface ContactTaskDetailWire {
  task: ContactTaskWireItem;
  body: string | null;
  replies: InquiryReplyWire[];
  messages: RequestInquiryMessageWire[];
}

export class ContactTasksHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CSRF_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const TIMEOUT_MS = 18_000;
const CONTACT_TASKS_RESPONSE_BYTES = 512 * 1024;
const CITY_SOURCES = new Set(['REQUEST', 'LAST_REQUEST', 'CLIENT_CHOICE']);
const REPLY_DELIVERY_STATES = new Set(['PENDING', 'SENT', 'FAILED', 'UNKNOWN']);

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContactTasksHttpError(500, null, 'Некорректный ответ CRM.');
  }
  return value as Record<string, unknown>;
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
  message = 'Некорректный ответ CRM.',
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new ContactTasksHttpError(500, null, message);
  }
  return value as Record<string, unknown>;
}

function asUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ContactTasksHttpError(500, null, 'Некорректный идентификатор в ответе CRM.');
  }
  return value;
}

function asIso(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new ContactTasksHttpError(500, null, 'Некорректная дата в ответе CRM.');
  }
  return value;
}

const BASE_TASK_KEYS = [
  'id', 'kind', 'cityId', 'citySource', 'requestId', 'state',
  'assigneeStaffId', 'version', 'createdAt', 'closedAt',
] as const;
const CALLBACK_TASK_KEYS = [...BASE_TASK_KEYS, 'callPolicyOverride'] as const;

function decodeTask(raw: unknown): ContactTaskWireItem {
  const rec = asRecord(raw);
  if ('identityId' in rec || 'endpointId' in rec) {
    throw new ContactTasksHttpError(500, null, 'Ответ CRM содержит запрещённые внутренние идентификаторы.');
  }
  const kind = rec['kind'];
  const row = kind === 'CALLBACK'
    ? exactRecord(rec, CALLBACK_TASK_KEYS, 'Некорректные поля задачи обратного звонка.')
    : exactRecord(rec, BASE_TASK_KEYS, 'Некорректные поля задачи контакта.');
  const id = asUuid(row['id']);
  const cityId = asUuid(row['cityId']);
  const citySource = typeof row['citySource'] === 'string' && CITY_SOURCES.has(row['citySource'])
    ? row['citySource']
    : '';
  const state = row['state'];
  const assigneeStaffId = row['assigneeStaffId'] === null ? null : asUuid(row['assigneeStaffId']);
  const version = row['version'];
  const createdAt = asIso(row['createdAt']);
  const closedAt = row['closedAt'] === null ? null : asIso(row['closedAt']);

  if (
    !citySource
    || (state !== 'OPEN' && state !== 'ASSIGNED' && state !== 'CLOSED' && state !== 'CANCELLED')
    || typeof version !== 'number'
    || !Number.isInteger(version)
    || version < 1
  ) {
    throw new ContactTasksHttpError(500, null, 'Некорректные поля задачи контакта.');
  }

  if (kind === 'CALLBACK') {
    if (typeof row['callPolicyOverride'] !== 'boolean') {
      throw new ContactTasksHttpError(500, null, 'Отсутствует callPolicyOverride для задачи звонка.');
    }
    const requestId = row['requestId'] === null ? null : asUuid(row['requestId']);
    return {
      id,
      kind,
      cityId,
      citySource,
      requestId,
      state,
      assigneeStaffId,
      version,
      createdAt,
      closedAt,
      callPolicyOverride: row['callPolicyOverride'],
    };
  }
  if (kind === 'GENERAL_INQUIRY') {
    if (row['requestId'] !== null) {
      throw new ContactTasksHttpError(500, null, 'Для общего обращения requestId должен быть null.');
    }
    return {
      id,
      kind,
      cityId,
      citySource,
      requestId: null,
      state,
      assigneeStaffId,
      version,
      createdAt,
      closedAt,
    };
  }
  if (kind === 'REQUEST_INQUIRY') {
    return {
      id,
      kind,
      cityId,
      citySource,
      requestId: asUuid(row['requestId']),
      state,
      assigneeStaffId,
      version,
      createdAt,
      closedAt,
    };
  }
  throw new ContactTasksHttpError(500, null, 'Неизвестный тип задачи контакта.');
}

async function parseJsonOrThrow(response: Response): Promise<unknown> {
  if (!response.ok) {
    let parsed: unknown = null;
    if (response.body) {
      try {
        const text = await boundedResponseText(response, P05_RESPONSE_BYTES.problem, true);
        if (text.length > 0) {
          parsed = JSON.parse(text) as unknown;
        }
      } catch {
        parsed = null;
      }
    }
    const rec = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    const code = rec && typeof rec['code'] === 'string' ? rec['code'] : null;
    const detail = rec && typeof rec['detail'] === 'string'
      ? rec['detail']
      : `Ошибка CRM (${String(response.status)}).`;
    throw new ContactTasksHttpError(response.status, code, detail);
  }
  if (response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    void response.body?.cancel().catch(() => undefined);
    throw new ContactTasksHttpError(500, null, 'Некорректный ответ CRM.');
  }
  const text = await boundedResponseText(response, CONTACT_TASKS_RESPONSE_BYTES, true);
  const parsed = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  return exactRecord(parsed, ['data'])['data'];
}

export async function listContactTasks(
  cityId: string,
  state: ContactTaskState | '',
  signal: AbortSignal,
): Promise<{ items: ContactTaskWireItem[]; csrf: string | null }> {
  const params = new URLSearchParams({ cityId });
  if (state) {
    params.set('state', state);
  }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks?${params.toString()}`, {
    method: 'GET',
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: { Accept: 'application/json', 'X-Auth-Request': '1' },
  });
  const data = exactRecord(await parseJsonOrThrow(response), ['items'], 'Некорректный список задач контакта.');
  const rawItems = data['items'];
  if (!Array.isArray(rawItems)) {
    throw new ContactTasksHttpError(500, null, 'Некорректный список задач контакта.');
  }
  const rawCsrf = response.headers.get('X-Staff-CSRF');
  const csrf = rawCsrf !== null && CSRF_TOKEN_RE.test(rawCsrf) ? rawCsrf : null;
  return {
    items: rawItems.map(decodeTask),
    csrf,
  };
}

export async function readContactTask(taskId: string, signal: AbortSignal): Promise<ContactTaskDetailWire> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: { Accept: 'application/json', 'X-Auth-Request': '1' },
  });
  const data = exactRecord(
    await parseJsonOrThrow(response),
    ['task', 'body', 'replies', 'messages'],
    'Некорректная карточка задачи контакта.',
  );
  const task = decodeTask(data['task']);
  const rawBody = data['body'];
  if (rawBody !== null && typeof rawBody !== 'string') {
    throw new ContactTasksHttpError(500, null, 'Некорректный текст задачи контакта.');
  }
  const rawReplies = data['replies'];
  const rawMessages = data['messages'];
  if (!Array.isArray(rawReplies) || !Array.isArray(rawMessages)) {
    throw new ContactTasksHttpError(500, null, 'Некорректная переписка задачи контакта.');
  }
  return {
    task,
    body: rawBody,
    replies: rawReplies.map((r) => {
      const rec = exactRecord(
        r,
        ['id', 'staffId', 'body', 'createdAt', 'deliveryState', 'deliveryFailureCode'],
        'Некорректный ответ менеджера в задаче контакта.',
      );
      const deliveryState = rec['deliveryState'];
      const deliveryFailureCode = rec['deliveryFailureCode'];
      if (
        typeof rec['body'] !== 'string'
        || (deliveryState !== null && (typeof deliveryState !== 'string' || !REPLY_DELIVERY_STATES.has(deliveryState)))
        || (deliveryFailureCode !== null && typeof deliveryFailureCode !== 'string')
      ) {
        throw new ContactTasksHttpError(500, null, 'Некорректные поля ответа менеджера.');
      }
      return {
        id: asUuid(rec['id']),
        staffId: asUuid(rec['staffId']),
        body: rec['body'],
        createdAt: asIso(rec['createdAt']),
        deliveryState: deliveryState as InquiryReplyWire['deliveryState'],
        deliveryFailureCode,
      };
    }),
    messages: rawMessages.map((m) => {
      const rec = exactRecord(
        m,
        ['id', 'linkKind', 'body', 'createdAt'],
        'Некорректное сообщение задачи контакта.',
      );
      const linkKind = rec['linkKind'];
      if (
        (linkKind !== 'CREATED_TASK' && linkKind !== 'ATTACHED_TO_OPEN_TASK')
        || typeof rec['body'] !== 'string'
      ) {
        throw new ContactTasksHttpError(500, null, 'Некорректные поля сообщения задачи контакта.');
      }
      return {
        id: asUuid(rec['id']),
        linkKind,
        body: rec['body'],
        createdAt: asIso(rec['createdAt']),
      };
    }),
  };
}

function staffMutationHeaders(csrf: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Auth-Request': '1',
    'X-CSRF-Token': csrf,
    ...extra,
  };
}

export async function takeContactTask(
  taskId: string,
  version: number,
  csrf: string,
  signal: AbortSignal,
): Promise<ContactTaskWireItem> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}/take`, {
    method: 'POST',
    body: '{}',
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: staffMutationHeaders(csrf, { 'If-Match': `"v${String(version)}"` }),
  });
  return decodeTask(await parseJsonOrThrow(response));
}

export async function returnContactTask(
  taskId: string,
  version: number,
  csrf: string,
  signal: AbortSignal,
): Promise<ContactTaskWireItem> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}/return`, {
    method: 'POST',
    body: '{}',
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: staffMutationHeaders(csrf, { 'If-Match': `"v${String(version)}"` }),
  });
  return decodeTask(await parseJsonOrThrow(response));
}

export async function closeContactTask(
  taskId: string,
  version: number,
  outcome: ContactTaskOutcome,
  csrf: string,
  signal: AbortSignal,
): Promise<ContactTaskWireItem> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}/close`, {
    method: 'POST',
    body: JSON.stringify({ outcome }),
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: staffMutationHeaders(csrf, { 'If-Match': `"v${String(version)}"` }),
  });
  return decodeTask(await parseJsonOrThrow(response));
}

export async function revealCallbackNumber(
  taskId: string,
  signal: AbortSignal,
): Promise<{ number: string; callPolicyOverride: boolean }> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}/reveal-phone`, {
    method: 'POST',
    body: '{}',
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Auth-Request': '1',
    },
  });
  const data = exactRecord(
    await parseJsonOrThrow(response),
    ['number', 'callPolicyOverride'],
    'Некорректный ответ раскрытия номера.',
  );
  if (typeof data['number'] !== 'string' || typeof data['callPolicyOverride'] !== 'boolean') {
    throw new ContactTasksHttpError(500, null, 'Некорректный ответ раскрытия номера.');
  }
  return { number: data['number'], callPolicyOverride: data['callPolicyOverride'] };
}

export async function replyToInquiry(
  taskId: string,
  text: string,
  csrf: string,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<{ replyId: string; taskId: string; createdAt: string; replayed: boolean }> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const response = await fetch(`/api/v1/crm/contact-tasks/${encodeURIComponent(taskId)}/replies`, {
    method: 'POST',
    body: JSON.stringify({ text }),
    signal: lifetime,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: staffMutationHeaders(csrf, { 'Idempotency-Key': idempotencyKey }),
  });
  const data = exactRecord(
    await parseJsonOrThrow(response),
    ['replyId', 'taskId', 'createdAt', 'replayed'],
    'Некорректный ответ отправки сообщения.',
  );
  if (typeof data['replayed'] !== 'boolean') {
    throw new ContactTasksHttpError(500, null, 'Некорректный ответ отправки сообщения.');
  }
  return {
    replyId: asUuid(data['replyId']),
    taskId: asUuid(data['taskId']),
    createdAt: asIso(data['createdAt']),
    replayed: data['replayed'],
  };
}
