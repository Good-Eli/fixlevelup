import { decodeP05StaffRequestData, parseP05Etag, P05_RESPONSE_BYTES } from '@fixlevelup/p03-contracts/p05';
import type { P05Address, P05Appliance, P05Fault, P05Urgency } from '@fixlevelup/p03-contracts/p05';
import { boundedResponseText } from '../access/p0305-client';

export class PreliminaryError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export const PRELIMINARY_CANCEL_REASONS = [
  'CLIENT_DECLINED', 'DUPLICATE', 'UNREACHABLE', 'OUT_OF_SCOPE', 'SPAM', 'OTHER',
] as const;

export type PreliminaryCancelReason = (typeof PRELIMINARY_CANCEL_REASONS)[number];

export const preliminaryCancelReasonLabels: Record<PreliminaryCancelReason, string> = {
  CLIENT_DECLINED: 'Клиент отказался',
  DUPLICATE: 'Дубликат обращения',
  UNREACHABLE: 'Не удалось связаться',
  OUT_OF_SCOPE: 'Вне зоны или профиля услуг',
  SPAM: 'Спам / ошибочное обращение',
  OTHER: 'Другая причина',
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const csrfToken = /^[A-Za-z0-9_-]{43}$/;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z$/;

function checkObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new PreliminaryError('Некорректный ответ CRM.');
  }
  return value as Record<string, unknown>;
}

function checkTimestamp(value: unknown): value is string {
  return typeof value === 'string' && isoTimestamp.test(value) && Number.isFinite(Date.parse(value));
}

function checkUuid(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

async function readJsonData(response: Response, fallbackMessage: string) {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401) { throw new PreliminaryError('Войдите в CRM для работы с очередью.', 401); }
    if (response.status === 403 || response.status === 404) {
      throw new PreliminaryError('Операция недоступна для этой учётной записи или города.', response.status);
    }
    if (response.status === 412 || response.status === 428) {
      throw new PreliminaryError('Запись изменилась. Обновите очередь и повторите действие.', response.status);
    }
    if (response.status === 429) { throw new PreliminaryError('Превышен лимит попыток. Повторите позже.', 429); }
    throw new PreliminaryError(fallbackMessage, response.status);
  }
  if (response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    void response.body?.cancel().catch(() => undefined);
    throw new PreliminaryError('Некорректный ответ CRM.');
  }
  const payload: unknown = JSON.parse(await boundedResponseText(response, P05_RESPONSE_BYTES.json, true));
  return checkObject(payload, ['data'])['data'];
}

export type PreliminaryQueueItem = {
  preliminaryId: string;
  cityId: string;
  createdAt: string;
  purgeAfter: string;
  state: 'OPEN';
  version: number;
};

export async function listPreliminary(
  input: { cityId: string; limit?: number; cursor?: string | undefined },
  signal: AbortSignal,
) {
  if (!checkUuid(input.cityId)) { throw new PreliminaryError('Укажите корректный идентификатор города.'); }
  const params = new URLSearchParams({ cityId: input.cityId });
  if (input.limit !== undefined) { params.set('limit', String(input.limit)); }
  if (input.cursor) { params.set('cursor', input.cursor); }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  const response = await fetch(`/api/v1/crm/preliminary-intakes?${params.toString()}`, {
    signal: lifetime, cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers: { Accept: 'application/json', 'X-Auth-Request': '1' },
  });
  const data = await readJsonData(response, 'Не удалось загрузить очередь предварительных обращений.');
  lifetime.throwIfAborted();
  const { items, nextCursor } = checkObject(data, ['items', 'nextCursor']);
  if (!Array.isArray(items) || (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== 'string')) {
    throw new PreliminaryError('Некорректный список предварительных обращений.');
  }
  const decoded = items.map((item): PreliminaryQueueItem => {
    const { preliminaryId, cityId, createdAt, purgeAfter, state, version } = checkObject(
      item, ['preliminaryId', 'cityId', 'createdAt', 'purgeAfter', 'state', 'version'],
    );
    if (!checkUuid(preliminaryId) || !checkUuid(cityId) || !checkTimestamp(createdAt) || !checkTimestamp(purgeAfter)
      || state !== 'OPEN' || typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new PreliminaryError('Некорректный элемент очереди предварительных обращений.');
    }
    return { preliminaryId, cityId, createdAt, purgeAfter, state, version };
  });
  const rawCsrf = response.headers.get('X-Staff-CSRF');
  const staffCsrf = rawCsrf !== null && csrfToken.test(rawCsrf) ? rawCsrf : null;
  return { items: decoded, nextCursor: nextCursor ?? null, staffCsrf };
}

export type PreliminaryMatch = {
  preliminaryId: string;
  cityId: string;
  version: number;
  serviceNumber: string;
  draft: Record<string, unknown>;
};

export async function matchPreliminary(
  input: { cityId: string; code: string; csrf: string },
  signal: AbortSignal,
): Promise<PreliminaryMatch> {
  if (!checkUuid(input.cityId) || !input.code.trim()) {
    throw new PreliminaryError('Укажите город и код обращения.');
  }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  const response = await fetch('/api/v1/crm/preliminary-intakes/matches', {
    method: 'POST',
    body: JSON.stringify({ cityId: input.cityId, code: input.code.trim() }),
    signal: lifetime, cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Auth-Request': '1', 'X-CSRF-Token': input.csrf,
    },
  });
  const data = await readJsonData(response, 'Не удалось сопоставить обращение по коду.');
  lifetime.throwIfAborted();
  const { preliminaryId, cityId, draft, version, serviceNumber } = checkObject(
    data, ['preliminaryId', 'cityId', 'draft', 'version', 'serviceNumber'],
  );
  if (!checkUuid(preliminaryId) || !checkUuid(cityId) || typeof version !== 'number' || !Number.isInteger(version)
    || version < 1 || typeof serviceNumber !== 'string' || !draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new PreliminaryError('Некорректный ответ сопоставления.');
  }
  return { preliminaryId, cityId, version, serviceNumber, draft: draft as Record<string, unknown> };
}

export type IntakeReceipt = {
  requestId: string;
  publicNumber: string;
  status: string;
  version: number;
  commandEtag: string;
  contactRevisionId: string;
  replayed: boolean;
};

function decodeIntakeReceipt(data: unknown): IntakeReceipt {
  const { requestId, publicNumber, status, version, commandEtag, contactRevisionId, replayed } = checkObject(
    data, ['requestId', 'publicNumber', 'status', 'version', 'commandEtag', 'contactRevisionId', 'replayed'],
  );
  const parsed = decodeP05StaffRequestData({ id: requestId, publicNumber, type: 'REPAIR', status, version });
  if (!('id' in parsed) || typeof commandEtag !== 'string' || parseP05Etag(commandEtag) === null
    || !checkUuid(contactRevisionId) || typeof replayed !== 'boolean') {
    throw new PreliminaryError('Некорректная квитанция создания заявки.');
  }
  return {
    requestId: parsed.id, publicNumber: parsed.publicNumber, status: parsed.status,
    version: parsed.version, commandEtag, contactRevisionId, replayed,
  };
}

export async function redeemPreliminary(
  preliminaryId: string,
  proof: { version: number; csrf: string; key: string },
  body: {
    cityId: string;
    code: string;
    evidenceId: string;
    contact: { mode: 'PHONE'; name: string; phone: string; phonePermission: true; phoneEvidenceId: string };
  },
  signal: AbortSignal,
) {
  if (!checkUuid(preliminaryId) || !checkUuid(body.cityId)
    || !checkUuid(body.evidenceId) || !checkUuid(body.contact.phoneEvidenceId)) {
    throw new PreliminaryError('Укажите корректные UUID обращения, города и подтверждений.');
  }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  const response = await fetch(`/api/v1/crm/preliminary-intakes/${preliminaryId}/redeem`, {
    method: 'POST', body: JSON.stringify(body), signal: lifetime,
    cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Auth-Request': '1', 'X-CSRF-Token': proof.csrf,
      'If-Match': `"v${String(proof.version)}"`, 'Idempotency-Key': proof.key,
    },
  });
  const data = await readJsonData(response, 'Не удалось конвертировать обращение в заявку.');
  lifetime.throwIfAborted();
  return decodeIntakeReceipt(data);
}

export async function cancelPreliminary(
  preliminaryId: string,
  proof: { version: number; csrf: string; key: string },
  reason: PreliminaryCancelReason,
  signal: AbortSignal,
) {
  if (!checkUuid(preliminaryId)) { throw new PreliminaryError('Некорректный идентификатор обращения.'); }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  const response = await fetch(`/api/v1/crm/preliminary-intakes/${preliminaryId}/cancel`, {
    method: 'POST', body: JSON.stringify({ reason }), signal: lifetime,
    cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Auth-Request': '1', 'X-CSRF-Token': proof.csrf,
      'If-Match': `"v${String(proof.version)}"`, 'Idempotency-Key': proof.key,
    },
  });
  const data = await readJsonData(response, 'Не удалось отменить предварительное обращение.');
  lifetime.throwIfAborted();
  const { preliminaryId: returnedId, state, version, replayed } = checkObject(
    data, ['preliminaryId', 'state', 'version', 'replayed'],
  );
  if (returnedId !== preliminaryId || state !== 'CANCELLED' || typeof version !== 'number'
    || !Number.isInteger(version) || typeof replayed !== 'boolean') {
    throw new PreliminaryError('Некорректный ответ отмены обращения.');
  }
  return { preliminaryId: returnedId, state, version, replayed };
}

export async function createPhoneIntake(
  proof: { csrf: string; key: string },
  body: {
    cityId: string;
    request: {
      type: 'REPAIR';
      sourceEntryId: string;
      evidenceId: string;
      contact: { mode: 'PHONE'; name: string; phone: string; phonePermission: true; phoneEvidenceId: string };
      address: P05Address;
      appliance: P05Appliance;
      fault: P05Fault;
      urgency?: P05Urgency;
    };
  },
  signal: AbortSignal,
) {
  const { request } = body;
  if (!checkUuid(body.cityId)
    || !checkUuid(request.sourceEntryId)
    || !checkUuid(request.evidenceId)
    || !checkUuid(request.contact.phoneEvidenceId)
    || !checkUuid(request.appliance.categoryId)
    || (request.address.districtId !== undefined && !checkUuid(request.address.districtId))
    || request.fault.faultIds.some(id => !checkUuid(id))) {
    throw new PreliminaryError('Проверьте корректность UUID в форме телефонного приёма.');
  }
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(18_000)]);
  const response = await fetch('/api/v1/crm/phone-intakes', {
    method: 'POST', body: JSON.stringify(body), signal: lifetime,
    cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json',
      'X-Auth-Request': '1', 'X-CSRF-Token': proof.csrf, 'Idempotency-Key': proof.key,
    },
  });
  const data = await readJsonData(response, 'Не удалось создать телефонную заявку.');
  lifetime.throwIfAborted();
  return decodeIntakeReceipt(data);
}
