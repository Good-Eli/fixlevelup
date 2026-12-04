'use client';

import type { P07ChannelProof, P07IntakeDraftResult } from '@fixlevelup/p03-contracts/p07';

export type ClientStatus = 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';

export interface GroupHistoryItemView {
  requestHandle: string;
  publicNumber: string;
  clientStatus: ClientStatus;
  createdAt: string;
  isOwnRequest: boolean;
}

export interface GroupHistoryPageView {
  items: GroupHistoryItemView[];
  nextCursor: string | null;
  hasMore: boolean;
}

export const CLIENT_CARD_KEYS = [
  'requestHandle',
  'publicNumber',
  'clientStatus',
  'createdAt',
  'updatedAt',
  'type',
  'facts',
  'equipment',
  'problemDescription',
  'desiredTime',
  'channel',
  'address',
  'contact',
  'files',
  'messages',
  'timeline',
  'allowedCommands',
  'compositionVersion',
  'visibilityVersion',
] as const;

export interface ClientCardView {
  requestHandle: string;
  publicNumber: string;
  clientStatus: ClientStatus;
  createdAt: string;
  updatedAt: string;
  type: string;
  facts: { urgency: string | null; coverage: string | null };
  equipment: { type: string | null; model: string | null };
  problemDescription: string | null;
  desiredTime: { windows: readonly unknown[]; urgency: string | null };
  channel: string;
  address: { city: string | null; district: string | null; line: string | null };
  contact: { name: string; phone: string } | null;
  files: { id: string; mime: string; bytes: number }[] | null;
  messages: { id: string; createdAt: string; body: string }[] | null;
  timeline: { version: number; command: string; actorKind: string; actorChannel: string | null; createdAt: string }[];
  allowedCommands: string[];
  compositionVersion: string;
  visibilityVersion: string;
  etag: string | null;
}

export interface CurrentNumberPromptView {
  prompt: {
    promptId: string;
    state: 'OPEN' | 'DISMISSED';
    isDue: boolean;
    maskedNumber: string;
  } | null;
}

export interface OpenContactTaskView {
  taskId: string;
  kind: 'CALLBACK' | 'GENERAL_INQUIRY' | 'REQUEST_INQUIRY';
  state: 'OPEN' | 'ASSIGNED';
  requestHandle: string | null;
  createdAt: string;
}

export interface CallbackContextView {
  numberPeriodId: string | null;
  maskedNumber: string | null;
  numberCurrent: boolean;
  citySelectionRequired: boolean;
  cities: { cityId: string; name: string }[];
}

export interface VisibilitySettingsView {
  settings: {
    addressVisible: boolean;
    contactsVisible: boolean;
    filesVisible: boolean;
    messagesVisible: boolean;
    manageAllowed: boolean;
    notifyOthers: boolean;
  };
  version: number;
  etag: string | null;
}

export interface NotificationSettingsView {
  enabled: boolean;
  version: number;
}

export interface ClientMessageView {
  id: string;
  authorKind: string;
  requestVersion: number;
  createdAt: string;
  body: string;
}

export interface IntakeDraftResultView extends P07IntakeDraftResult {
  replayed: boolean;
}

export interface FileIntentView {
  intentId: string;
  state: 'REGISTERED' | 'QUARANTINED' | 'SANITIZING' | 'READY' | 'REJECTED';
  expiresAt: string;
  fileId: string | null;
  replayed: boolean;
}

export interface FileMetadataView {
  id: string;
  mime: string;
  bytes: number;
}

export interface FileReadClaimView {
  claimId: string;
  claimSecret: string;
  issueGeneration: number;
  expiresAt: string;
  mime: string;
  bytes: number;
}

export interface FileContentView {
  mime: string;
  bytes: Uint8Array;
}

export interface DetachFileResultView {
  detached: true;
  fileId: string;
  replayed: boolean;
}

export interface GroupMemberView {
  targetIdentityId: string;
  maskedNumber: string;
  joinedAt: string;
}

export interface GroupInvitationView {
  invitationId: string;
  targetNumberMasked: string;
  createdAt: string;
  expiresAt: string;
  isInitiator: boolean;
}

export interface GroupNoticeView {
  noticeId: string;
  kind?: string;
  state?: string;
  createdAt?: string;
}

export interface MyGroupView {
  groupId: string | null;
  compositionVersion: string;
  stateVersion: number;
  members: GroupMemberView[];
  pendingInvitations: GroupInvitationView[];
  allowedCommands: string[];
  manageAllowed: boolean;
  notices: GroupNoticeView[];
}

export class ClientPortalHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 18_000;
const CLIENT_JSON_BYTES = 512 * 1024;
const CLIENT_PROBLEM_BYTES = 4 * 1024;
const CLIENT_FILE_BYTES = 10 * 1024 * 1024;
const CLIENT_STATUSES = new Set<ClientStatus>(['ACCEPTED', 'UNDER_REVIEW', 'IN_PROGRESS', 'CLOSED', 'CANCELLED', 'UNKNOWN']);
const CLIENT_CHANNELS = new Set(['SITE', 'PHONE', 'TG', 'VK', 'MAX']);
const TIMELINE_ACTOR_KINDS = new Set(['F', 'STAFF', 'C']);
const CONTACT_TASK_KINDS = new Set<OpenContactTaskView['kind']>(['CALLBACK', 'GENERAL_INQUIRY', 'REQUEST_INQUIRY']);
const OPEN_CONTACT_TASK_STATES = new Set<OpenContactTaskView['state']>(['OPEN', 'ASSIGNED']);
const VISIBILITY_SETTINGS_KEYS = [
  'addressVisible',
  'contactsVisible',
  'filesVisible',
  'messagesVisible',
  'manageAllowed',
  'notifyOthers',
  'version',
] as const;
const NOTIFICATION_SETTINGS_KEYS = ['reserveOptIn', 'available', 'effective', 'version'] as const;
const FILE_INTENT_STATES = new Set(['REGISTERED', 'QUARANTINED', 'SANITIZING', 'READY', 'REJECTED']);
const FORBIDDEN_INTERNAL_FIELDS = new Set([
  'internalStatus',
  'assigneeStaffId',
  'identityId',
  'endpointId',
  'requestId',
  'digest',
  'subject',
  'connection_id',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ клиентского шлюза.');
  }
  return value as Record<string, unknown>;
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
  message = 'Некорректный ответ клиентского шлюза.',
): Record<string, unknown> {
  const rec = asRecord(value);
  const actualKeys = Object.keys(rec);
  if (actualKeys.length !== keys.length || keys.some((k) => !Object.hasOwn(rec, k))
    || actualKeys.some((k) => FORBIDDEN_INTERNAL_FIELDS.has(k))) {
    throw new ClientPortalHttpError(500, null, message);
  }
  return rec;
}

function closedRecord(
  value: unknown,
  requiredKeys: readonly string[],
  allowedKeys: readonly string[],
  message = 'Некорректный ответ клиентского шлюза.',
): Record<string, unknown> {
  const rec = asRecord(value);
  const allowedSet = new Set(allowedKeys);
  for (const key of Object.keys(rec)) {
    if (!allowedSet.has(key) || FORBIDDEN_INTERNAL_FIELDS.has(key)) {
      throw new ClientPortalHttpError(500, null, message);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(rec, key)) {
      throw new ClientPortalHttpError(500, null, message);
    }
  }
  return rec;
}

async function boundedResponseBytes(response: Response, limit: number): Promise<Uint8Array> {
  const reported = response.headers.get('content-length');
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ClientPortalHttpError(500, null, 'Пустой ответ клиентского шлюза.');
  }
  try {
    if (reported !== null && Number(reported) > limit) {
      throw new ClientPortalHttpError(500, null, 'Превышен допустимый размер ответа клиентского шлюза.');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) { break; }
      size += part.value.length;
      if (size > limit) {
        throw new ClientPortalHttpError(500, null, 'Превышен допустимый размер ответа клиентского шлюза.');
      }
      chunks.push(part.value);
    }
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return merged;
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function boundedResponseText(response: Response, limit: number, keepBom = true): Promise<string> {
  const reported = response.headers.get('content-length');
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ClientPortalHttpError(500, null, 'Пустой ответ клиентского шлюза.');
  }
  try {
    if (reported !== null && Number(reported) > limit) {
      throw new ClientPortalHttpError(500, null, 'Превышен допустимый размер ответа клиентского шлюза.');
    }
    let size = 0;
    let text = '';
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: keepBom });
    for (;;) {
      const part = await reader.read();
      if (part.done) { break; }
      size += part.value.length;
      if (size > limit) {
        throw new ClientPortalHttpError(500, null, 'Превышен допустимый размер ответа клиентского шлюза.');
      }
      text += utf8.decode(part.value, { stream: true });
    }
    return text + utf8.decode();
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function readErrorAndThrow(response: Response): Promise<never> {
  let parsed: unknown = null;
  if (response.body) {
    try {
      const text = await boundedResponseText(response, CLIENT_PROBLEM_BYTES, true);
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
    : `Ошибка (${String(response.status)}).`;
  throw new ClientPortalHttpError(response.status, code, detail);
}

async function clientFetch(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<{ data: unknown; headers: Headers; status: number }> {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...options.headers,
  };

  const response = await fetch(path, {
    method: options.method ?? 'GET',
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal,
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers,
  });

  if (!response.ok) {
    return readErrorAndThrow(response);
  }

  if (response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    void response.body?.cancel().catch(() => undefined);
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ клиентского шлюза.');
  }

  const text = await boundedResponseText(response, CLIENT_JSON_BYTES, true);
  signal.throwIfAborted();
  const parsed = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  const unwrapped = exactRecord(parsed, ['data'])['data'];

  return { data: unwrapped, headers: response.headers, status: response.status };
}

export function decodeClientCardProjection(raw: unknown, etag: string | null): ClientCardView {
  const cardMsg = 'Проекция карточки нарушает контракт 19 ключей.';
  const rec = exactRecord(raw, CLIENT_CARD_KEYS, cardMsg);

  const requestHandle = rec['requestHandle'];
  const publicNumber = rec['publicNumber'];
  const clientStatus = rec['clientStatus'];
  const createdAt = rec['createdAt'];
  const updatedAt = rec['updatedAt'];
  const type = rec['type'];
  const problemDescription = rec['problemDescription'];
  const channel = rec['channel'];
  const compositionVersion = rec['compositionVersion'];
  const visibilityVersion = rec['visibilityVersion'];
  if (
    !isNonEmptyString(requestHandle)
    || !isNonEmptyString(publicNumber)
    || typeof clientStatus !== 'string'
    || !CLIENT_STATUSES.has(clientStatus as ClientStatus)
    || !isIsoTimestamp(createdAt)
    || !isIsoTimestamp(updatedAt)
    || !isNonEmptyString(type)
    || !isNullableString(problemDescription)
    || typeof channel !== 'string'
    || !CLIENT_CHANNELS.has(channel)
    || !isNonEmptyString(compositionVersion)
    || !isNonEmptyString(visibilityVersion)
  ) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }

  const rawFacts = exactRecord(rec['facts'], ['urgency', 'coverage'], cardMsg);
  const factUrgency = rawFacts['urgency'];
  const factCoverage = rawFacts['coverage'];
  if (!isNullableString(factUrgency) || !isNullableString(factCoverage)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const facts: ClientCardView['facts'] = { urgency: factUrgency, coverage: factCoverage };

  const rawEquipment = exactRecord(rec['equipment'], ['type', 'model'], cardMsg);
  const equipmentType = rawEquipment['type'];
  const equipmentModel = rawEquipment['model'];
  if (!isNullableString(equipmentType) || !isNullableString(equipmentModel)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const equipment: ClientCardView['equipment'] = { type: equipmentType, model: equipmentModel };

  const rawDesiredTime = exactRecord(rec['desiredTime'], ['windows', 'urgency'], cardMsg);
  const rawWindows = rawDesiredTime['windows'];
  const desiredUrgency = rawDesiredTime['urgency'];
  if (!Array.isArray(rawWindows) || !isNullableString(desiredUrgency)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const windows = rawWindows.map((entry) => {
    const win = exactRecord(entry, ['from', 'to'], cardMsg);
    const from = win['from'];
    const to = win['to'];
    if (!isIsoTimestamp(from) || !isIsoTimestamp(to)) {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    return { from, to };
  });
  const desiredTime: ClientCardView['desiredTime'] = { windows, urgency: desiredUrgency };

  const rawAddress = exactRecord(rec['address'], ['city', 'district', 'line'], cardMsg);
  const addressCity = rawAddress['city'];
  const addressDistrict = rawAddress['district'];
  const addressLine = rawAddress['line'];
  if (!isNullableString(addressCity) || !isNullableString(addressDistrict) || !isNullableString(addressLine)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const address: ClientCardView['address'] = { city: addressCity, district: addressDistrict, line: addressLine };

  let contact: ClientCardView['contact'] = null;
  if (rec['contact'] !== null) {
    const rawContact = exactRecord(rec['contact'], ['name', 'phone'], cardMsg);
    const name = rawContact['name'];
    const phone = rawContact['phone'];
    if (typeof name !== 'string' || typeof phone !== 'string') {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    contact = { name, phone };
  }

  let files: ClientCardView['files'] = null;
  if (rec['files'] !== null) {
    const rawFiles = rec['files'];
    if (!Array.isArray(rawFiles)) {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    files = rawFiles.map((entry) => {
      const file = exactRecord(entry, ['id', 'mime', 'bytes'], cardMsg);
      const id = file['id'];
      const mime = file['mime'];
      const bytes = file['bytes'];
      if (!isNonEmptyString(id) || !isNonEmptyString(mime) || !isNonNegativeSafeInt(bytes)) {
        throw new ClientPortalHttpError(500, null, cardMsg);
      }
      return { id, mime, bytes };
    });
  }

  let messages: ClientCardView['messages'] = null;
  if (rec['messages'] !== null) {
    const rawMessages = rec['messages'];
    if (!Array.isArray(rawMessages)) {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    messages = rawMessages.map((entry) => {
      const msg = exactRecord(entry, ['id', 'createdAt', 'body'], cardMsg);
      const id = msg['id'];
      const msgCreatedAt = msg['createdAt'];
      const body = msg['body'];
      if (!isNonEmptyString(id) || !isIsoTimestamp(msgCreatedAt) || typeof body !== 'string') {
        throw new ClientPortalHttpError(500, null, cardMsg);
      }
      return { id, createdAt: msgCreatedAt, body };
    });
  }

  const rawTimeline = rec['timeline'];
  if (!Array.isArray(rawTimeline)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const timeline: ClientCardView['timeline'] = rawTimeline.map((entry) => {
    const item = exactRecord(entry, ['version', 'command', 'actorKind', 'actorChannel', 'createdAt'], cardMsg);
    const version = item['version'];
    const command = item['command'];
    const actorKind = item['actorKind'];
    const actorChannel = item['actorChannel'];
    const itemCreatedAt = item['createdAt'];
    if (
      !isNonNegativeSafeInt(version)
      || version < 1
      || !isNonEmptyString(command)
      || typeof actorKind !== 'string'
      || !TIMELINE_ACTOR_KINDS.has(actorKind)
      || (actorChannel !== null && !isNonEmptyString(actorChannel))
      || !isIsoTimestamp(itemCreatedAt)
    ) {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    return { version, command, actorKind, actorChannel, createdAt: itemCreatedAt };
  });

  const rawAllowedCommands = rec['allowedCommands'];
  if (!Array.isArray(rawAllowedCommands)) {
    throw new ClientPortalHttpError(500, null, cardMsg);
  }
  const allowedCommands = rawAllowedCommands.map((cmd) => {
    if (!isNonEmptyString(cmd)) {
      throw new ClientPortalHttpError(500, null, cardMsg);
    }
    return cmd;
  });

  return {
    requestHandle,
    publicNumber,
    clientStatus: clientStatus as ClientStatus,
    createdAt,
    updatedAt,
    type,
    facts,
    equipment,
    problemDescription,
    desiredTime,
    channel,
    address,
    contact,
    files,
    messages,
    timeline,
    allowedCommands,
    compositionVersion,
    visibilityVersion,
    etag,
  };
}

export async function readGroupHistory(cursor: string | null, signal?: AbortSignal): Promise<GroupHistoryPageView> {
  const params = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  const { data } = await clientFetch(`/api/v1/client/history${params}`, signal ? { signal } : {});
  const rec = exactRecord(data, ['items', 'nextCursor'], 'Некорректный ответ истории заявок.');
  const rawItems = rec['items'];
  const nextCursor = rec['nextCursor'];
  if (!Array.isArray(rawItems) || (nextCursor !== null && !isNonEmptyString(nextCursor))) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ истории заявок.');
  }
  const items: GroupHistoryItemView[] = rawItems.map((entry) => {
    const item = exactRecord(
      entry,
      ['requestHandle', 'publicNumber', 'clientStatus', 'createdAt', 'isOwnRequest'],
      'Некорректный элемент истории заявок.',
    );
    const requestHandle = item['requestHandle'];
    const publicNumber = item['publicNumber'];
    const clientStatus = item['clientStatus'];
    const createdAt = item['createdAt'];
    const isOwnRequest = item['isOwnRequest'];
    if (
      !isNonEmptyString(requestHandle)
      || !isNonEmptyString(publicNumber)
      || typeof clientStatus !== 'string'
      || !CLIENT_STATUSES.has(clientStatus as ClientStatus)
      || !isIsoTimestamp(createdAt)
      || typeof isOwnRequest !== 'boolean'
    ) {
      throw new ClientPortalHttpError(500, null, 'Некорректный элемент истории заявок.');
    }
    return {
      requestHandle,
      publicNumber,
      clientStatus: clientStatus as ClientStatus,
      createdAt,
      isOwnRequest,
    };
  });
  return {
    items,
    nextCursor,
    hasMore: nextCursor !== null,
  };
}

export async function readClientCard(handle: string, signal?: AbortSignal): Promise<ClientCardView> {
  const { data, headers } = await clientFetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}`,
    signal ? { signal } : {},
  );
  return decodeClientCardProjection(data, headers.get('ETag'));
}

export async function executeClientCommand(
  handle: string,
  command: string,
  body: Record<string, unknown>,
  etag: string | null,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const headers: Record<string, string> = { 'Idempotency-Key': idempotencyKey };
  if (etag) {
    headers['If-Match'] = etag;
  }
  const { data } = await clientFetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}/commands/${encodeURIComponent(command)}`,
    { method: 'POST', body, headers, ...(signal ? { signal } : {}) },
  );
  return data;
}

export async function openIntakeDraft(
  input: { proof: P07ChannelProof; documentVersionId: string; evidenceRef: string },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<IntakeDraftResultView> {
  const { data } = await clientFetch('/api/v1/client/intake-drafts', {
    method: 'POST',
    body: input,
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  const rec = exactRecord(data, ['draftId', 'expiresAt', 'bindingVersion', 'replayed'], 'Некорректный ответ открытия черновика.');
  if (
    typeof rec['draftId'] !== 'string'
    || typeof rec['expiresAt'] !== 'string'
    || typeof rec['bindingVersion'] !== 'number'
    || !Number.isInteger(rec['bindingVersion'])
    || typeof rec['replayed'] !== 'boolean'
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ открытия черновика.');
  }
  return {
    draftId: rec['draftId'],
    expiresAt: rec['expiresAt'],
    bindingVersion: rec['bindingVersion'],
    replayed: rec['replayed'],
  };
}

export async function cancelIntakeDraft(draftId: string, idempotencyKey: string, signal?: AbortSignal): Promise<unknown> {
  const { data } = await clientFetch(`/api/v1/client/intake-drafts/${encodeURIComponent(draftId)}/cancel`, {
    method: 'POST',
    body: {},
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function createFileIntent(
  input: {
    draftId?: string;
    targetRequestHandle?: string;
    declaredMime: string;
    declaredBytes: number;
    consentId?: string;
    documentVersionId?: string;
    evidenceRef?: string;
  },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<FileIntentView> {
  const { data } = await clientFetch('/api/v1/client/file-intents', {
    method: 'POST',
    body: input,
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  const rec = exactRecord(
    data,
    ['intentId', 'state', 'expiresAt', 'fileId', 'replayed'],
    'Некорректный ответ регистрации файла.',
  );
  const state = rec['state'];
  const fileId = rec['fileId'];
  if (
    typeof rec['intentId'] !== 'string'
    || typeof state !== 'string'
    || !FILE_INTENT_STATES.has(state)
    || typeof rec['expiresAt'] !== 'string'
    || (fileId !== null && typeof fileId !== 'string')
    || typeof rec['replayed'] !== 'boolean'
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ регистрации файла.');
  }
  return {
    intentId: rec['intentId'],
    state: state as FileIntentView['state'],
    expiresAt: rec['expiresAt'],
    fileId,
    replayed: rec['replayed'],
  };
}

export async function readFileMetadata(
  handle: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileMetadataView> {
  const { data } = await clientFetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}/files/${encodeURIComponent(fileId)}/metadata`,
    signal ? { signal } : {},
  );
  const rec = exactRecord(data, ['id', 'mime', 'bytes'], 'Некорректные метаданные файла.');
  if (
    typeof rec['id'] !== 'string'
    || typeof rec['mime'] !== 'string'
    || typeof rec['bytes'] !== 'number'
    || !Number.isFinite(rec['bytes'])
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректные метаданные файла.');
  }
  return {
    id: rec['id'],
    mime: rec['mime'],
    bytes: rec['bytes'],
  };
}

export async function claimFileRead(
  handle: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<FileReadClaimView> {
  const { data } = await clientFetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}/files/${encodeURIComponent(fileId)}/claim`,
    {
      method: 'POST',
      body: {},
      ...(signal ? { signal } : {}),
    },
  );
  const rec = exactRecord(
    data,
    ['claimId', 'claimSecret', 'issueGeneration', 'expiresAt', 'mime', 'bytes'],
    'Некорректный ответ выдачи допуска к файлу.',
  );
  if (
    typeof rec['claimId'] !== 'string'
    || typeof rec['claimSecret'] !== 'string'
    || typeof rec['issueGeneration'] !== 'number'
    || !Number.isSafeInteger(rec['issueGeneration'])
    || typeof rec['expiresAt'] !== 'string'
    || typeof rec['mime'] !== 'string'
    || typeof rec['bytes'] !== 'number'
    || !Number.isFinite(rec['bytes'])
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ выдачи допуска к файлу.');
  }
  return {
    claimId: rec['claimId'],
    claimSecret: rec['claimSecret'],
    issueGeneration: rec['issueGeneration'],
    expiresAt: rec['expiresAt'],
    mime: rec['mime'],
    bytes: rec['bytes'],
  };
}

export async function streamFileContent(
  handle: string,
  fileId: string,
  claimId: string,
  claimSecret: string,
  signal?: AbortSignal,
): Promise<FileContentView> {
  const lifetime = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
    : AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}/files/${encodeURIComponent(fileId)}/content?claimId=${encodeURIComponent(claimId)}`,
    {
      method: 'GET',
      signal: lifetime,
      cache: 'no-store',
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      headers: {
        Accept: '*/*',
        'X-File-Claim-Secret': claimSecret,
      },
    },
  );
  if (!response.ok) {
    return readErrorAndThrow(response);
  }
  const bytes = await boundedResponseBytes(response, CLIENT_FILE_BYTES);
  lifetime.throwIfAborted();
  const mime = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim() || 'application/octet-stream';
  return { mime, bytes };
}

export async function detachFile(
  handle: string,
  fileId: string,
  etag: string | null,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<DetachFileResultView> {
  const headers: Record<string, string> = { 'Idempotency-Key': idempotencyKey };
  if (etag) {
    headers['If-Match'] = etag;
  }
  const { data } = await clientFetch(
    `/api/v1/client/requests/${encodeURIComponent(handle)}/files/${encodeURIComponent(fileId)}/detach`,
    {
      method: 'POST',
      body: { confirm: true },
      headers,
      ...(signal ? { signal } : {}),
    },
  );
  const rec = exactRecord(data, ['detached', 'fileId', 'replayed'], 'Некорректный ответ открепления файла.');
  if (rec['detached'] !== true || typeof rec['fileId'] !== 'string' || typeof rec['replayed'] !== 'boolean') {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ открепления файла.');
  }
  return {
    detached: true,
    fileId: rec['fileId'],
    replayed: rec['replayed'],
  };
}

export async function getMyGroup(signal?: AbortSignal): Promise<MyGroupView> {
  const { data } = await clientFetch('/api/v1/client/group', signal ? { signal } : {});
  const rec = closedRecord(
    data,
    ['groupId', 'compositionVersion', 'stateVersion', 'members', 'pendingInvitations', 'allowedCommands', 'manageAllowed'],
    ['groupId', 'compositionVersion', 'stateVersion', 'members', 'pendingInvitations', 'allowedCommands', 'manageAllowed', 'notices'],
    'Некорректный ответ данных группы.',
  );
  const groupId = rec['groupId'];
  const compositionVersion = rec['compositionVersion'];
  const stateVersion = rec['stateVersion'];
  const manageAllowed = rec['manageAllowed'];
  const rawMembers = rec['members'];
  const rawInvitations = rec['pendingInvitations'];
  const rawCommands = rec['allowedCommands'];
  const rawNotices = rec['notices'];
  if (
    (groupId !== null && typeof groupId !== 'string')
    || typeof compositionVersion !== 'string'
    || typeof stateVersion !== 'number'
    || !Number.isInteger(stateVersion)
    || typeof manageAllowed !== 'boolean'
    || !Array.isArray(rawMembers)
    || !Array.isArray(rawInvitations)
    || !Array.isArray(rawCommands)
    || (rawNotices !== undefined && !Array.isArray(rawNotices))
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ данных группы.');
  }
  const members: GroupMemberView[] = rawMembers.map((entry) => {
    const member = exactRecord(entry, ['targetIdentityId', 'maskedNumber', 'joinedAt'], 'Некорректный участник группы.');
    if (
      typeof member['targetIdentityId'] !== 'string'
      || typeof member['maskedNumber'] !== 'string'
      || typeof member['joinedAt'] !== 'string'
    ) {
      throw new ClientPortalHttpError(500, null, 'Некорректный участник группы.');
    }
    return {
      targetIdentityId: member['targetIdentityId'],
      maskedNumber: member['maskedNumber'],
      joinedAt: member['joinedAt'],
    };
  });
  const pendingInvitations: GroupInvitationView[] = rawInvitations.map((entry) => {
    const inv = exactRecord(
      entry,
      ['invitationId', 'targetNumberMasked', 'createdAt', 'expiresAt', 'isInitiator'],
      'Некорректное приглашение группы.',
    );
    if (
      typeof inv['invitationId'] !== 'string'
      || typeof inv['targetNumberMasked'] !== 'string'
      || typeof inv['createdAt'] !== 'string'
      || typeof inv['expiresAt'] !== 'string'
      || typeof inv['isInitiator'] !== 'boolean'
    ) {
      throw new ClientPortalHttpError(500, null, 'Некорректное приглашение группы.');
    }
    return {
      invitationId: inv['invitationId'],
      targetNumberMasked: inv['targetNumberMasked'],
      createdAt: inv['createdAt'],
      expiresAt: inv['expiresAt'],
      isInitiator: inv['isInitiator'],
    };
  });
  const allowedCommands: string[] = rawCommands.map((cmd) => {
    if (typeof cmd !== 'string') {
      throw new ClientPortalHttpError(500, null, 'Некорректный список команд группы.');
    }
    return cmd;
  });
  const notices: GroupNoticeView[] = (rawNotices ?? []).map((entry) => {
    const notice = closedRecord(
      entry,
      [],
      ['noticeId', 'id', 'kind', 'state', 'createdAt'],
      'Некорректное уведомление группы.',
    );
    const noticeId = typeof notice['noticeId'] === 'string'
      ? notice['noticeId']
      : (typeof notice['id'] === 'string' ? notice['id'] : '');
    if (!noticeId) {
      throw new ClientPortalHttpError(500, null, 'Некорректное уведомление группы.');
    }
    return {
      noticeId,
      ...(typeof notice['kind'] === 'string' ? { kind: notice['kind'] } : {}),
      ...(typeof notice['state'] === 'string' ? { state: notice['state'] } : {}),
      ...(typeof notice['createdAt'] === 'string' ? { createdAt: notice['createdAt'] } : {}),
    };
  });
  return {
    groupId,
    compositionVersion,
    stateVersion,
    members,
    pendingInvitations,
    allowedCommands,
    manageAllowed,
    notices,
  };
}

export async function ackGroupNotice(noticeId: string, signal?: AbortSignal): Promise<{ acknowledged: true }> {
  const { data } = await clientFetch(`/api/v1/client/group/notices/${encodeURIComponent(noticeId)}/ack`, {
    method: 'POST',
    body: {},
    ...(signal ? { signal } : {}),
  });
  const rec = exactRecord(data, ['acknowledged'], 'Некорректный ответ подтверждения уведомления.');
  if (rec['acknowledged'] !== true) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ подтверждения уведомления.');
  }
  return { acknowledged: true };
}

export async function readCurrentNumberPrompt(signal?: AbortSignal): Promise<CurrentNumberPromptView> {
  const { data } = await clientFetch('/api/v1/client/number-prompts/current', signal ? { signal } : {});
  const rec = exactRecord(data, ['prompt'], 'Некорректный ответ вопроса о номере.');
  const rawPrompt = rec['prompt'];
  if (rawPrompt === null) {
    return { prompt: null };
  }
  const prompt = exactRecord(
    rawPrompt,
    ['promptId', 'state', 'isDue', 'maskedNumber'],
    'Некорректный ответ вопроса о номере.',
  );
  const promptId = prompt['promptId'];
  const state = prompt['state'];
  const isDue = prompt['isDue'];
  const maskedNumber = prompt['maskedNumber'];
  if (
    !isNonEmptyString(promptId)
    || (state !== 'OPEN' && state !== 'DISMISSED')
    || typeof isDue !== 'boolean'
    || !isNonEmptyString(maskedNumber)
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный ответ вопроса о номере.');
  }
  return {
    prompt: {
      promptId,
      state,
      isDue,
      maskedNumber,
    },
  };
}

export async function confirmNumberPrompt(
  promptId: string,
  proof: P07ChannelProof,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const { data } = await clientFetch(`/api/v1/client/number-prompts/${encodeURIComponent(promptId)}/confirm`, {
    method: 'POST',
    body: { proof },
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function dismissNumberPrompt(promptId: string, signal?: AbortSignal): Promise<unknown> {
  const { data } = await clientFetch(`/api/v1/client/number-prompts/${encodeURIComponent(promptId)}/dismiss`, {
    method: 'POST',
    body: {},
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function readOpenContactTasks(signal?: AbortSignal): Promise<{ items: OpenContactTaskView[] }> {
  const { data } = await clientFetch('/api/v1/client/contact-tasks/open', signal ? { signal } : {});
  const rec = exactRecord(data, ['items'], 'Некорректный список открытых обращений.');
  const rawItems = rec['items'];
  if (!Array.isArray(rawItems)) {
    throw new ClientPortalHttpError(500, null, 'Некорректный список открытых обращений.');
  }
  const items: OpenContactTaskView[] = rawItems.map((entry) => {
    const task = exactRecord(
      entry,
      ['taskId', 'kind', 'state', 'requestHandle', 'createdAt'],
      'Некорректное обращение в списке.',
    );
    const taskId = task['taskId'];
    const kind = task['kind'];
    const state = task['state'];
    const requestHandle = task['requestHandle'];
    const createdAt = task['createdAt'];
    if (
      !isNonEmptyString(taskId)
      || typeof kind !== 'string'
      || !CONTACT_TASK_KINDS.has(kind as OpenContactTaskView['kind'])
      || typeof state !== 'string'
      || !OPEN_CONTACT_TASK_STATES.has(state as OpenContactTaskView['state'])
      || (requestHandle !== null && !isNonEmptyString(requestHandle))
      || !isIsoTimestamp(createdAt)
    ) {
      throw new ClientPortalHttpError(500, null, 'Некорректное обращение в списке.');
    }
    return {
      taskId,
      kind: kind as OpenContactTaskView['kind'],
      state: state as OpenContactTaskView['state'],
      requestHandle,
      createdAt,
    };
  });
  return { items };
}

export async function readCallbackContext(signal?: AbortSignal): Promise<CallbackContextView> {
  const { data } = await clientFetch('/api/v1/client/callback-context', signal ? { signal } : {});
  const rec = exactRecord(
    data,
    ['numberPeriodId', 'maskedNumber', 'numberCurrent', 'citySelectionRequired', 'cities'],
    'Некорректный контекст обратного звонка.',
  );
  const numberPeriodId = rec['numberPeriodId'];
  const maskedNumber = rec['maskedNumber'];
  const numberCurrent = rec['numberCurrent'];
  const citySelectionRequired = rec['citySelectionRequired'];
  const rawCities = rec['cities'];
  if (
    (numberPeriodId !== null && !isNonEmptyString(numberPeriodId))
    || (maskedNumber !== null && !isNonEmptyString(maskedNumber))
    || typeof numberCurrent !== 'boolean'
    || typeof citySelectionRequired !== 'boolean'
    || !Array.isArray(rawCities)
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректный контекст обратного звонка.');
  }
  const cities = rawCities.map((entry) => {
    const city = exactRecord(entry, ['cityId', 'name'], 'Некорректный город в контексте обратного звонка.');
    const cityId = city['cityId'];
    const name = city['name'];
    if (!isNonEmptyString(cityId) || !isNonEmptyString(name)) {
      throw new ClientPortalHttpError(500, null, 'Некорректный город в контексте обратного звонка.');
    }
    return { cityId, name };
  });
  return {
    numberPeriodId,
    maskedNumber,
    numberCurrent,
    citySelectionRequired,
    cities,
  };
}

export async function createGeneralInquiry(
  input: { text: string; cityId?: string },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const { data } = await clientFetch('/api/v1/client/inquiries', {
    method: 'POST',
    body: input,
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function requestCallback(
  input: { requestHandle?: string; cityId?: string; numberPeriodId: string; confirmCallToOwnNumber: boolean },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const { data } = await clientFetch('/api/v1/client/callbacks', {
    method: 'POST',
    body: input,
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function withdrawContactTask(taskId: string, signal?: AbortSignal): Promise<unknown> {
  const { data } = await clientFetch(`/api/v1/client/contact-tasks/${encodeURIComponent(taskId)}/withdraw`, {
    method: 'POST',
    body: {},
    ...(signal ? { signal } : {}),
  });
  return data;
}

export async function readClientMessages(handle: string, signal?: AbortSignal): Promise<ClientMessageView[]> {
  const { data } = await clientFetch(`/api/v1/client/requests/${encodeURIComponent(handle)}/messages`, signal ? { signal } : {});
  if (!Array.isArray(data)) {
    throw new ClientPortalHttpError(500, null, 'Некорректный список сообщений по заявке.');
  }
  return data.map((item) => {
    const rec = exactRecord(
      item,
      ['id', 'authorKind', 'requestVersion', 'createdAt', 'body'],
      'Некорректное сообщение по заявке.',
    );
    if (
      typeof rec['id'] !== 'string'
      || !rec['id']
      || typeof rec['authorKind'] !== 'string'
      || !rec['authorKind']
      || typeof rec['requestVersion'] !== 'number'
      || !Number.isSafeInteger(rec['requestVersion'])
      || rec['requestVersion'] < 1
      || typeof rec['createdAt'] !== 'string'
      || Number.isNaN(Date.parse(rec['createdAt']))
      || typeof rec['body'] !== 'string'
    ) {
      throw new ClientPortalHttpError(500, null, 'Некорректное сообщение по заявке.');
    }
    return {
      id: rec['id'],
      authorKind: rec['authorKind'],
      requestVersion: rec['requestVersion'],
      createdAt: rec['createdAt'],
      body: rec['body'],
    };
  });
}

function decodeVisibilitySettings(data: unknown, etag: string | null): VisibilitySettingsView {
  const rec = exactRecord(data, VISIBILITY_SETTINGS_KEYS, 'Некорректные настройки видимости.');
  const addressVisible = rec['addressVisible'];
  const contactsVisible = rec['contactsVisible'];
  const filesVisible = rec['filesVisible'];
  const messagesVisible = rec['messagesVisible'];
  const manageAllowed = rec['manageAllowed'];
  const notifyOthers = rec['notifyOthers'];
  const version = rec['version'];
  if (
    typeof addressVisible !== 'boolean'
    || typeof contactsVisible !== 'boolean'
    || typeof filesVisible !== 'boolean'
    || typeof messagesVisible !== 'boolean'
    || typeof manageAllowed !== 'boolean'
    || typeof notifyOthers !== 'boolean'
    || !isNonNegativeSafeInt(version)
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректные настройки видимости.');
  }
  return {
    settings: {
      addressVisible,
      contactsVisible,
      filesVisible,
      messagesVisible,
      manageAllowed,
      notifyOthers,
    },
    version,
    etag,
  };
}

export async function getVisibilitySettings(signal?: AbortSignal): Promise<VisibilitySettingsView> {
  const { data, headers } = await clientFetch('/api/v1/client/visibility-settings', signal ? { signal } : {});
  return decodeVisibilitySettings(data, headers.get('ETag'));
}

export async function updateVisibilitySettings(
  settings: VisibilitySettingsView['settings'],
  etag: string,
  signal?: AbortSignal,
): Promise<VisibilitySettingsView> {
  const { data, headers } = await clientFetch('/api/v1/client/visibility-settings', {
    method: 'PUT',
    body: settings,
    headers: { 'If-Match': etag, 'Idempotency-Key': crypto.randomUUID() },
    ...(signal ? { signal } : {}),
  });
  return decodeVisibilitySettings(data, headers.get('ETag'));
}

function decodeNotificationSettings(data: unknown): NotificationSettingsView {
  const rec = exactRecord(data, NOTIFICATION_SETTINGS_KEYS, 'Некорректные настройки уведомлений.');
  const reserveOptIn = rec['reserveOptIn'];
  const available = rec['available'];
  const effective = rec['effective'];
  const version = rec['version'];
  if (
    typeof reserveOptIn !== 'boolean'
    || typeof available !== 'boolean'
    || typeof effective !== 'boolean'
    || !isNonNegativeSafeInt(version)
  ) {
    throw new ClientPortalHttpError(500, null, 'Некорректные настройки уведомлений.');
  }
  return {
    enabled: reserveOptIn,
    version,
  };
}

export async function getNotificationSettings(signal?: AbortSignal): Promise<NotificationSettingsView> {
  const { data } = await clientFetch('/api/v1/client/notification-settings', signal ? { signal } : {});
  return decodeNotificationSettings(data);
}

export async function setReserveNotifications(
  enabled: boolean,
  expectedVersion: number,
  signal?: AbortSignal,
): Promise<NotificationSettingsView> {
  const { data } = await clientFetch('/api/v1/client/notification-settings', {
    method: 'PUT',
    body: { enabled, expectedVersion },
    ...(signal ? { signal } : {}),
  });
  return decodeNotificationSettings(data);
}
