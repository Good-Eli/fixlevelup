import { useEffect, useRef, useState, useSyncExternalStore, type SubmitEvent } from 'react';
import type { Access, ChannelAdminCapability } from './api';
import {
  CHANNEL_CAPABILITIES,
  CHANNEL_CHECK_KINDS,
  CHANNEL_EVIDENCE_INPUT_STATUSES,
  CHANNEL_EVIDENCE_SOURCES,
  CHANNEL_ENVIRONMENTS,
  CHANNEL_PROVIDERS,
  LIVE_REVOKE_REASONS,
  REQUEST_CONFIRMATION_CAPABILITIES,
  channelAuthorizationRef,
  channelCredentialKeyVersion,
  channelDisplayLabel,
  channelDisplayOrder,
  channelExternalConnectionId,
  channelHex64,
  channelParticipantRef,
  channelProtocolRef,
  channelReason,
  channelSecretRef,
  channelUuid,
  customerChannelsMessage,
  formatReadinessBlockers,
  hasChannelAdmin,
  isCustomerChannelsConflict,
  validateCapabilityEvidenceInput,
  validatePolicyInput,
  type ChannelCapabilityEvidenceDTO,
  type ChannelCheckKind,
  type ChannelConnectionDetailDTO,
  type ChannelConnectionDetailSnapshot,
  type ChannelConnectionSummaryDTO,
  type ChannelConnectionsSnapshot,
  type ChannelOptionAdminDTO,
  type ChannelOptionsCatalogDTO,
  type ChannelOptionsCatalogSnapshot,
  type ChannelOptionsHistorySnapshot,
  type ChannelPolicySnapshot,
  type ChannelProvider,
  type ChannelReadinessCheckDTO,
  type CreateChannelConnectionBody,
  type CreateChannelOptionDraftBody,
  type CustomerChannelsIO,
  type RecordChannelCapabilityEvidenceBody,
  type ReviseChannelConnectionConfigurationBody,
  type StartChannelLiveAcceptanceBody,
  type UpdateChannelOptionDraftBody,
  type UpdateChannelPolicyBody,
  type ValidateChannelPublicationDTO,
} from './customer-channels-client';
import { FormError } from './p0305-client';

// CRM section «Настройки → Клиентские каналы» (P07-ADM-UI, docs/P07-ADM-UI-SPEC.md).

export const TG_FROZEN_BADGE = 'FROZEN / DEFERRED (D115 · 152-ФЗ)';
export const TG_FROZEN_REASON =
  'Блокировки платформы и риски трансграничной передачи ПДн; приоритетные каналы — ВК, MAX, Сайт и звонок по коду.';
export const TG_STAFF_POLICY_NOTE =
  'По политике D115 staff-вход POST /api/v1/auth/telegram-miniapp в целевой конфигурации отключается серверным env-флагом TELEGRAM_AUTH_ENABLED=0 (или неустановленным без TELEGRAM_BOT_TOKEN) и не управляется из браузера.';
export const LAYER_E_NOTE =
  'Публикация каталога открывает путь на витрине только при A ∧ B ∧ C-tech ∧ D ∧ C-live, тогда как фактическая привязка и отправка уведомлений конкретному клиенту всегда дополнительно проверяют индивидуальные согласия и разрешение переписки (слой E: consent_records и channel_endpoint_permissions) на сервере.';
export const AFFECTS_NEW_REQUESTS_NOTE =
  'affects: NEW_REQUESTS_ONLY — скрытие канала (offerEnabled = false) убирает его только из новых заявок и со страницы /channels, не отзывая уже начатые привязки и действующие согласия клиентов.';
export const MAINTENANCE_A_OFF_NOTICE =
  'Сначала снимите канал с публикации (A-off), затем включайте техобслуживание';
export const MAINTENANCE_MODE_NOTE =
  'При maintenance = ON исходящая очередь ставится на нетерминальную паузу DEFER (без потери попыток), бот отвечает заглушкой, а после maintenance = OFF канал не публикуется на сайт автоматически — требуется отдельная публикация каталога.';
export const SUSPEND_NOTE =
  'Перевод в SUSPENDED немедленно прекращает приём входящих вебхуков/колбэков (403/404) и выпуск новых привязок без удаления истории заявок, согласий и прав связи.';
export const REVISION_OBSOLETE_WARNING =
  'Внимание: смена ревизии конфигурации переводит все незавершённые (PENDING/RUNNING) запуски C-tech в OBSOLETE, а запуски C-live — в ABORTED.';
export const POLICY_FORWARD_ONLY_NOTE =
  'Изменения политики применяются только к новым решениям без пересчёта уже выданных сроков (forward-only).';
export const LIMIT_200_TRUNCATION_WARNING =
  'Окно снимка capabilityEvidence достигло лимита 200 записей (LIMIT 200): актуальная или замещающая запись BINDING могла оказаться за пределами окна. Укажите или подтвердите UUID capabilityEvidenceId вручную — сервер проверит его по полной БД.';

export function channelAdminRefusal(access: Access, capability: ChannelAdminCapability): string | null {
  return hasChannelAdmin(access, capability)
    ? null
    : `Действие доступно только при праве ${capability}.`;
}

/** Effective clock = max(snapshot asOf, now) so clocks only move forward from fetch time. */
export function effectiveSnapshotClock(asOf: number, now: number = Date.now()): number | null {
  if (!Number.isFinite(asOf)) {
    return null;
  }
  return Number.isFinite(now) ? Math.max(asOf, now) : asOf;
}

export type FreezeGuardResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly message: string };

/** D115 freeze gate: blocks setting or keeping `offerEnabled = true` for `TG` while allowing `A-off`. */
export function channelOptionFreezeGuard(provider: ChannelProvider, offerEnabled: boolean): FreezeGuardResult {
  if (provider === 'TG' && offerEnabled) {
    return Object.freeze({
      allowed: false,
      message: `${TG_FROZEN_BADGE}: публикация предложения TG (offerEnabled = true) заблокирована. Допустимо только снятие с витрины (offerEnabled = false / A-off).`,
    });
  }
  return Object.freeze({ allowed: true });
}

export function validateCatalogDraftFreeze(
  catalog: ChannelOptionsCatalogDTO,
  draftIds: readonly string[],
): FreezeGuardResult {
  for (const draftId of draftIds) {
    const option = catalog.options.find((item) => item.draft?.optionVersionId === draftId);
    if (option?.draft) {
      const guard = channelOptionFreezeGuard(option.provider, option.draft.offerEnabled);
      if (!guard.allowed) {
        return guard;
      }
    }
  }
  return Object.freeze({ allowed: true });
}

export interface MaintenanceEligibility {
  readonly allowed: boolean;
  readonly reason: string;
}

export function canEnableMaintenance(
  connection: ChannelConnectionSummaryDTO,
  catalog: ChannelOptionsCatalogDTO | null,
): MaintenanceEligibility {
  if (catalog === null) {
    return Object.freeze({
      allowed: false,
      reason: 'Каталог предложений не загружен: обновите состояние перед включением техобслуживания.',
    });
  }
  const publishedEnabled = catalog.options.some(
    (option) => option.published !== null
      && option.published.offerEnabled
      && option.published.connectionId === connection.id,
  );
  if (publishedEnabled) {
    return Object.freeze({
      allowed: false,
      reason: MAINTENANCE_A_OFF_NOTICE,
    });
  }
  return Object.freeze({
    allowed: true,
    reason: 'Перевести подключение в режим техобслуживания (ON).',
  });
}

export interface ReadinessValidityState {
  readonly status: 'NOT_READY_YET' | 'FRESH' | 'EXPIRED';
  readonly reason: string;
}

export function connectionReadinessStatus(
  connection: ChannelConnectionSummaryDTO,
  asOf: number,
  now: number = Date.now(),
): ReadinessValidityState {
  if (!connection.readiness.ready) {
    return Object.freeze({
      status: 'NOT_READY_YET',
      reason: 'Готовность ещё не достигнута (validUntil: null до прохождения C-live — штатное состояние).',
    });
  }
  const effective = effectiveSnapshotClock(asOf, now);
  const validUntil = connection.readiness.validUntil === null
    ? Number.NaN
    : Date.parse(connection.readiness.validUntil);
  if (effective === null || !Number.isFinite(validUntil) || validUntil <= effective) {
    return Object.freeze({
      status: 'EXPIRED',
      reason: 'Срок готовности в снимке истёк: обновите данные подключения.',
    });
  }
  return Object.freeze({
    status: 'FRESH',
    reason: `Готово и актуально до ${connection.readiness.validUntil ?? ''}.`,
  });
}

export type LiveBindingAnchorResolution =
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string }
  | { readonly kind: 'TRUNCATED_WINDOW'; readonly warning: string }
  | { readonly kind: 'MISSING'; readonly reason: string }
  | {
    readonly kind: 'INVALID_ANCHOR';
    readonly record: ChannelCapabilityEvidenceDTO;
    readonly reason: string;
  }
  | {
    readonly kind: 'FOUND';
    readonly capabilityEvidenceId: string;
    readonly record: ChannelCapabilityEvidenceDTO;
  };

function compareIsoDesc(leftIso: string, rightIso: string): number {
  const diff = Date.parse(rightIso) - Date.parse(leftIso);
  if (diff !== 0 && Number.isFinite(diff)) {
    return diff;
  }
  return rightIso > leftIso ? 1 : rightIso < leftIso ? -1 : 0;
}

function compareEvidenceOrder(a: ChannelCapabilityEvidenceDTO, b: ChannelCapabilityEvidenceDTO): number {
  const byEffective = compareIsoDesc(a.effectiveFrom, b.effectiveFrom);
  if (byEffective !== 0) {
    return byEffective;
  }
  const byCreated = compareIsoDesc(a.createdAt, b.createdAt);
  if (byCreated !== 0) {
    return byCreated;
  }
  return b.id > a.id ? 1 : b.id < a.id ? -1 : 0;
}

function compareReadinessCheckOrder(a: ChannelReadinessCheckDTO, b: ChannelReadinessCheckDTO): number {
  const byChecked = compareIsoDesc(a.checkedAt, b.checkedAt);
  if (byChecked !== 0) {
    return byChecked;
  }
  return b.id > a.id ? 1 : b.id < a.id ? -1 : 0;
}

function isSupersededEvidence(
  candidate: ChannelCapabilityEvidenceDTO,
  all: readonly ChannelCapabilityEvidenceDTO[],
): boolean {
  return all.some((other) => other.supersedesId === candidate.id);
}

/**
 * Selects the anchor `BINDING` capability evidence row for `StartChannelLiveAcceptance`
 * in exact `readiness.ts` order (`effectiveFrom DESC, createdAt DESC, id DESC`), handling
 * the `LIMIT 200` projection cap in `views.ts`.
 */
export function resolveLiveBindingAnchor(
  detail: ChannelConnectionDetailDTO,
  asOf: number,
  now: number = Date.now(),
): LiveBindingAnchorResolution {
  if (detail.currentRevision === null) {
    return Object.freeze({
      kind: 'UNAVAILABLE',
      reason: 'У подключения отсутствует текущая ревизия конфигурации.',
    });
  }
  const effective = effectiveSnapshotClock(asOf, now);
  if (effective === null) {
    return Object.freeze({
      kind: 'UNAVAILABLE',
      reason: 'Время загрузки снимка неизвестно: обновите карточку подключения.',
    });
  }
  if (detail.capabilityEvidence.length >= 200) {
    return Object.freeze({
      kind: 'TRUNCATED_WINDOW',
      warning: LIMIT_200_TRUNCATION_WARNING,
    });
  }
  const protocolRef = detail.currentRevision.protocolRef;
  const candidates = detail.capabilityEvidence
    .filter((entry) => entry.capability === 'BINDING'
      && entry.protocolRef === protocolRef
      && entry.status !== 'REVOKED'
      && !isSupersededEvidence(entry, detail.capabilityEvidence)
      && Date.parse(entry.effectiveFrom) <= effective)
    .sort(compareEvidenceOrder);
  const latest = candidates[0];
  if (latest === undefined) {
    return Object.freeze({
      kind: 'MISSING',
      reason: `Актуальная запись D для capability BINDING (protocolRef: ${protocolRef}) не найдена.`,
    });
  }
  if (latest.sourceType === 'OWNER_ASSUMPTION') {
    return Object.freeze({
      kind: 'INVALID_ANCHOR',
      record: latest,
      reason: 'Последняя запись BINDING имеет тип OWNER_ASSUMPTION и не может быть якорем C-live.',
    });
  }
  if (latest.status !== 'VERIFIED') {
    return Object.freeze({
      kind: 'INVALID_ANCHOR',
      record: latest,
      reason: `Последняя запись BINDING имеет статус ${latest.status} (перекрывает более ранние записи; нужен VERIFIED).`,
    });
  }
  const validUntil = Date.parse(latest.validUntil);
  if (!Number.isFinite(validUntil) || validUntil <= effective) {
    return Object.freeze({
      kind: 'INVALID_ANCHOR',
      record: latest,
      reason: 'Срок действия последней записи BINDING истёк: запишите свежее доказательство D и обновите карточку.',
    });
  }
  return Object.freeze({
    kind: 'FOUND',
    capabilityEvidenceId: latest.id,
    record: latest,
  });
}

export interface LiveAcceptanceStartEligibility {
  readonly allowed: boolean;
  readonly reason: string;
  readonly anchor: LiveBindingAnchorResolution;
}

export function liveAcceptanceStartEligibility(
  detail: ChannelConnectionDetailDTO,
  asOf: number,
  now: number = Date.now(),
): LiveAcceptanceStartEligibility {
  const anchor = resolveLiveBindingAnchor(detail, asOf, now);
  if (detail.currentRevision === null) {
    return Object.freeze({
      allowed: false,
      reason: 'У подключения отсутствует текущая ревизия конфигурации.',
      anchor,
    });
  }
  const nonLiveBlockers = detail.readiness.blockers.filter((b) => b.layer !== 'C-live');
  if (nonLiveBlockers.length > 0) {
    return Object.freeze({
      allowed: false,
      reason: `Запуск C-live заблокирован слоями B / C-tech / D: ${formatReadinessBlockers(nonLiveBlockers)}.`,
      anchor,
    });
  }
  const effective = effectiveSnapshotClock(asOf, now);
  if (effective === null) {
    return Object.freeze({
      allowed: false,
      reason: 'Время снимка неизвестно: обновите карточку подключения (GET /channel-connections/:id).',
      anchor,
    });
  }
  const cur = detail.currentRevision;
  const sortedChecks = [...detail.readinessChecks].sort(compareReadinessCheckOrder);
  const seenKinds = new Set<ChannelCheckKind>();
  for (const check of sortedChecks) {
    if (
      check.configurationRevision !== cur.revision
      || check.credentialKeyVersion !== cur.credentialKeyVersion
      || check.protocolRef !== cur.protocolRef
      || seenKinds.has(check.checkKind)
    ) {
      continue;
    }
    seenKinds.add(check.checkKind);
    const validUntil = Date.parse(check.validUntil);
    if (check.result !== 'PASS' || !Number.isFinite(validUntil) || validUntil <= effective) {
      return Object.freeze({
        allowed: false,
        reason: `Проверка C-tech (${check.checkKind}) в снимке неактуальна или просрочена: обновите карточку подключения (GET /channel-connections/:id).`,
        anchor,
      });
    }
  }
  const sortedEvidence = [...detail.capabilityEvidence]
    .filter((entry) => entry.protocolRef === cur.protocolRef
      && entry.status !== 'REVOKED'
      && !isSupersededEvidence(entry, detail.capabilityEvidence)
      && Date.parse(entry.effectiveFrom) <= effective)
    .sort(compareEvidenceOrder);
  for (const capability of REQUEST_CONFIRMATION_CAPABILITIES) {
    const latest = sortedEvidence.find((entry) => entry.capability === capability);
    if (latest === undefined) {
      continue;
    }
    const validUntil = Date.parse(latest.validUntil);
    if (
      latest.status !== 'VERIFIED'
      || latest.sourceType === 'OWNER_ASSUMPTION'
      || !Number.isFinite(validUntil)
      || validUntil <= effective
    ) {
      return Object.freeze({
        allowed: false,
        reason: `Доказательство D (${capability}) в снимке просрочено или не подтверждено: обновите карточку подключения (GET /channel-connections/:id).`,
        anchor,
      });
    }
  }
  if (anchor.kind === 'UNAVAILABLE' || anchor.kind === 'MISSING' || anchor.kind === 'INVALID_ANCHOR') {
    return Object.freeze({
      allowed: false,
      reason: anchor.reason,
      anchor,
    });
  }
  if (anchor.kind === 'TRUNCATED_WINDOW') {
    return Object.freeze({
      allowed: true,
      reason: anchor.warning,
      anchor,
    });
  }
  return Object.freeze({
    allowed: true,
    reason: `Готово к запуску C-live (якорь BINDING: ${anchor.capabilityEvidenceId}).`,
    anchor,
  });
}

export type CustomerChannelsModal =
  | {
    readonly kind: 'publish';
    readonly draftIds: readonly string[];
    readonly expectedDraftVersions: Readonly<Record<string, number>>;
  }
  | {
    readonly kind: 'maintenance';
    readonly connectionId: string;
    readonly mode: 'ON' | 'OFF';
  }
  | {
    readonly kind: 'connectionState';
    readonly connectionId: string;
    readonly mode: 'SUSPEND' | 'RESUME';
  }
  | {
    readonly kind: 'revokeEvidence';
    readonly evidenceId: string;
  }
  | {
    readonly kind: 'abortLiveRun';
    readonly runId: string;
  }
  | {
    readonly kind: 'revokeLiveAcceptance';
    readonly acceptanceId: string;
  };

export interface CustomerChannelsViewState {
  readonly catalog: ChannelOptionsCatalogSnapshot | null;
  readonly connections: ChannelConnectionsSnapshot | null;
  readonly selectedConnectionId: string | null;
  readonly connectionDetail: ChannelConnectionDetailSnapshot | null;
  readonly policy: ChannelPolicySnapshot | null;
  readonly history: ChannelOptionsHistorySnapshot | null;
  readonly historyOpen: boolean;
  readonly lastValidation: ValidateChannelPublicationDTO | null;
  readonly modal: CustomerChannelsModal | null;
  readonly modalError: string;
  readonly note: string;
  readonly busy: boolean;
}

const INITIAL_STATE: CustomerChannelsViewState = Object.freeze({
  catalog: null,
  connections: null,
  selectedConnectionId: null,
  connectionDetail: null,
  policy: null,
  history: null,
  historyOpen: false,
  lastValidation: null,
  modal: null,
  modalError: '',
  note: '',
  busy: false,
});

export interface DraftFormValues {
  readonly offerEnabled: boolean;
  readonly connectionId: string | null;
  readonly displayLabel: string;
  readonly displayOrder: number;
  readonly reason: string;
}

export interface CustomerChannelsController {
  readonly getState: () => CustomerChannelsViewState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly load: () => Promise<void>;
  readonly toggleHistory: () => Promise<void>;
  readonly loadMoreHistory: () => Promise<void>;
  readonly selectConnection: (connectionId: string) => Promise<void>;
  readonly createOptionDraft: (provider: ChannelProvider, input: DraftFormValues) => Promise<void>;
  readonly updateOptionDraft: (
    provider: ChannelProvider,
    draftId: string,
    input: Partial<Omit<DraftFormValues, 'reason'>> & { readonly reason: string },
  ) => Promise<void>;
  readonly validatePublication: (draftIds?: readonly string[]) => Promise<void>;
  readonly openPublishModal: (draftIds?: readonly string[]) => boolean;
  readonly createConnection: (input: CreateChannelConnectionBody) => Promise<boolean>;
  readonly reviseConfiguration: (
    connectionId: string,
    input: ReviseChannelConnectionConfigurationBody,
  ) => Promise<boolean>;
  readonly requestCheckRuns: (connectionId: string, kinds: readonly ChannelCheckKind[]) => Promise<void>;
  readonly recordCapabilityEvidence: (
    connectionId: string,
    input: RecordChannelCapabilityEvidenceBody,
  ) => Promise<boolean>;
  readonly openRevokeEvidenceModal: (evidenceId: string) => boolean;
  readonly startLiveAcceptance: (
    connectionId: string,
    input: StartChannelLiveAcceptanceBody,
  ) => Promise<boolean>;
  readonly openAbortLiveRunModal: (runId: string) => boolean;
  readonly openRevokeLiveAcceptanceModal: (acceptanceId: string) => boolean;
  readonly openMaintenanceModal: (connectionId: string, mode: 'ON' | 'OFF') => boolean;
  readonly openConnectionStateModal: (connectionId: string, mode: 'SUSPEND' | 'RESUME') => boolean;
  readonly confirmModal: (payload: { readonly reason: string }) => Promise<void>;
  readonly closeModal: () => void;
  readonly updatePolicy: (input: UpdateChannelPolicyBody) => Promise<void>;
  readonly mount: () => void;
  readonly dispose: () => void;
}

function conflictNotice(failure: unknown): string {
  return `Конфликт состояния: операция не выполнена, повторная отправка не выполнялась. ${customerChannelsMessage(failure)}`;
}

export function createCustomerChannelsController(
  io: CustomerChannelsIO,
  accessSource: Access | (() => Access),
): CustomerChannelsController {
  const currentAccess = typeof accessSource === 'function' ? accessSource : (): Access => accessSource;
  let state = INITIAL_STATE;
  let disposed = false;
  const isDisposed = (): boolean => disposed;
  const listeners = new Set<() => void>();

  function update(patch: Partial<CustomerChannelsViewState>): void {
    if (isDisposed()) {
      return;
    }
    state = Object.freeze({ ...state, ...patch });
    for (const listener of listeners) {
      listener();
    }
  }

  function denyCapability(capability: ChannelAdminCapability): boolean {
    if (isDisposed()) {
      return true;
    }
    const refusal = channelAdminRefusal(currentAccess(), capability);
    if (refusal === null) {
      return false;
    }
    update({ note: refusal });
    return true;
  }

  async function refreshAll(prefix: string, targetConnectionId?: string | null): Promise<boolean> {
    if (isDisposed()) {
      return false;
    }
    const access = currentAccess();
    const canReadOptions = hasChannelAdmin(access, 'channels.options.read');
    const canReadConnections = hasChannelAdmin(access, 'channels.connections.read');
    const connId = targetConnectionId === undefined ? state.selectedConnectionId : targetConnectionId;
    try {
      const [catalog, policy, connections, connectionDetail] = await Promise.all([
        canReadOptions ? io.catalog() : Promise.resolve(null),
        canReadOptions ? io.policy() : Promise.resolve(null),
        canReadConnections ? io.connections() : Promise.resolve(null),
        canReadConnections && connId !== null ? io.connection(connId) : Promise.resolve(null),
      ]);
      update({
        ...(canReadOptions ? { catalog, policy } : {}),
        ...(canReadConnections ? { connections } : {}),
        ...(canReadConnections && connId !== null ? { selectedConnectionId: connId, connectionDetail } : {}),
      });
      return !isDisposed();
    } catch (failure) {
      const message = `${prefix} ${customerChannelsMessage(failure)}`;
      update({ note: state.note === '' ? message : `${state.note} ${message}` });
      return false;
    }
  }

  async function perform(action: () => Promise<void>, targetConnectionId?: string | null): Promise<boolean> {
    if (isDisposed() || state.busy) {
      return false;
    }
    update({ busy: true, note: '', modalError: '' });
    try {
      await action();
      return !isDisposed();
    } catch (failure) {
      if (isDisposed()) {
        return false;
      }
      const message = customerChannelsMessage(failure);
      if (!isCustomerChannelsConflict(failure)) {
        update({
          note: message,
          ...(state.modal === null ? {} : { modalError: message }),
        });
        return false;
      }
      // Close any open modal immediately on 409/412/428, never auto-retry, and refresh snapshots.
      update({ modal: null, modalError: '', note: conflictNotice(failure) });
      await refreshAll('Не удалось перечитать состояние после конфликта.', targetConnectionId);
      return false;
    } finally {
      update({ busy: false });
    }
  }

  async function load(): Promise<void> {
    if (disposed) {
      return;
    }
    const access = currentAccess();
    if (!hasChannelAdmin(access, 'channels.options.read') && !hasChannelAdmin(access, 'channels.connections.read')) {
      update({ note: 'Недостаточно прав для чтения клиентских каналов.' });
      return;
    }
    await perform(async () => {
      const ok = await refreshAll('Не удалось загрузить состояние.');
      if (ok) {
        update({ note: '' });
      }
    });
  }

  async function toggleHistory(): Promise<void> {
    if (denyCapability('channels.options.read')) {
      return;
    }
    if (state.historyOpen) {
      update({ historyOpen: false });
      return;
    }
    await perform(async () => {
      const history = await io.history({ limit: 20 });
      update({ history, historyOpen: true });
    });
  }

  async function loadMoreHistory(): Promise<void> {
    if (denyCapability('channels.options.read')) {
      return;
    }
    const cursor = state.history?.history.nextCursor;
    if (cursor === undefined) {
      return;
    }
    await perform(async () => {
      const next = await io.history({ limit: 20, cursor });
      const prevItems = state.history?.history.items ?? [];
      update({
        history: Object.freeze({
          asOf: next.asOf,
          history: Object.freeze({
            items: Object.freeze([...prevItems, ...next.history.items]),
            ...(next.history.nextCursor === undefined ? {} : { nextCursor: next.history.nextCursor }),
          }),
        }),
      });
    });
  }

  async function selectConnection(connectionId: string): Promise<void> {
    if (denyCapability('channels.connections.read')) {
      return;
    }
    await perform(async () => {
      const id = channelUuid(connectionId, 'connectionId');
      const connectionDetail = await io.connection(id);
      update({ selectedConnectionId: id, connectionDetail });
    }, connectionId);
  }

  async function createOptionDraft(provider: ChannelProvider, input: DraftFormValues): Promise<void> {
    if (denyCapability('channels.options.manage')) {
      return;
    }
    const guard = channelOptionFreezeGuard(provider, input.offerEnabled);
    if (!guard.allowed) {
      update({ note: guard.message });
      return;
    }
    await perform(async () => {
      const body: CreateChannelOptionDraftBody = {
        offerEnabled: input.offerEnabled,
        connectionId: input.connectionId === null ? null : channelUuid(input.connectionId, 'connectionId'),
        purposeBundle: 'REQUEST_CONFIRMATION',
        displayLabel: channelDisplayLabel(input.displayLabel),
        displayOrder: channelDisplayOrder(input.displayOrder),
        reason: channelReason(input.reason),
      };
      const created = await io.createOptionDraft(provider, body);
      update({
        lastValidation: null,
        note: `Черновик ${provider} (версия ${String(created.outcome.rowVersion ?? 1)}) создан.`,
      });
      await refreshAll('Черновик создан, но каталог не перечитан.');
    });
  }

  async function updateOptionDraft(
    provider: ChannelProvider,
    draftId: string,
    input: Partial<Omit<DraftFormValues, 'reason'>> & { readonly reason: string },
  ): Promise<void> {
    if (denyCapability('channels.options.manage')) {
      return;
    }
    const option = state.catalog?.catalog.options.find((item) => item.provider === provider && item.draft?.optionVersionId === draftId);
    const draft = option?.draft ?? null;
    if (draft === null) {
      update({ note: 'Активный черновик не найден в загруженном каталоге. Обновите данные.' });
      return;
    }
    const effectiveOfferEnabled = input.offerEnabled ?? draft.offerEnabled;
    const guard = channelOptionFreezeGuard(provider, effectiveOfferEnabled);
    if (!guard.allowed) {
      update({ note: guard.message });
      return;
    }
    await perform(async () => {
      const body: UpdateChannelOptionDraftBody = {
        ...(input.offerEnabled === undefined ? {} : { offerEnabled: input.offerEnabled }),
        ...(input.connectionId === undefined
          ? {}
          : { connectionId: input.connectionId === null ? null : channelUuid(input.connectionId, 'connectionId') }),
        ...(input.displayLabel === undefined ? {} : { displayLabel: channelDisplayLabel(input.displayLabel) }),
        ...(input.displayOrder === undefined ? {} : { displayOrder: channelDisplayOrder(input.displayOrder) }),
        reason: channelReason(input.reason),
      };
      const updated = await io.updateOptionDraft(provider, draftId, body, `"v${String(draft.rowVersion)}"`);
      update({
        lastValidation: null,
        note: `Черновик ${provider} обновлён до версии ${String(updated.outcome.rowVersion ?? draft.rowVersion)}.`,
      });
      await refreshAll('Черновик обновлён, но каталог не перечитан.');
    });
  }

  function resolveDraftIds(explicit?: readonly string[]): string[] | null {
    const catalog = state.catalog?.catalog;
    if (!catalog) {
      update({ note: 'Каталог не загружен. Загрузите состояние.' });
      return null;
    }
    const ids = explicit ?? catalog.options
      .map((option) => option.draft?.optionVersionId)
      .filter((id): id is string => id !== undefined);
    return [...ids];
  }

  async function validatePublication(draftIds?: readonly string[]): Promise<void> {
    if (denyCapability('channels.options.read')) {
      return;
    }
    const catalogSnapshot = state.catalog;
    if (catalogSnapshot === null) {
      update({ note: 'Каталог не загружен. Загрузите состояние.' });
      return;
    }
    const resolved = resolveDraftIds(draftIds);
    if (resolved === null) {
      return;
    }
    const freezeCheck = validateCatalogDraftFreeze(catalogSnapshot.catalog, resolved);
    if (!freezeCheck.allowed) {
      update({ note: freezeCheck.message });
      return;
    }
    await perform(async () => {
      const lastValidation = await io.validatePublication({
        expectedCatalogVersion: catalogSnapshot.catalog.rowVersion,
        draftIds: resolved,
      });
      update({
        lastValidation,
        note: lastValidation.valid
          ? 'Предпроверка публикации пройдена (valid: true).'
          : 'Предпроверка выявила блокеры или изменение версии каталога.',
      });
    });
  }

  function openPublishModal(draftIds?: readonly string[]): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.options.publish')) {
      return false;
    }
    const catalogSnapshot = state.catalog;
    if (catalogSnapshot === null) {
      update({ note: 'Каталог не загружен. Загрузите состояние.' });
      return false;
    }
    const resolved = resolveDraftIds(draftIds);
    if (resolved === null) {
      return false;
    }
    const freezeCheck = validateCatalogDraftFreeze(catalogSnapshot.catalog, resolved);
    if (!freezeCheck.allowed) {
      update({ note: freezeCheck.message });
      return false;
    }
    const expectedDraftVersions: Record<string, number> = {};
    for (const id of resolved) {
      const draft = catalogSnapshot.catalog.options.find((opt) => opt.draft?.optionVersionId === id)?.draft;
      if (!draft) {
        update({ note: 'Один из черновиков отсутствует в текущем снимке каталога. Обновите состояние.' });
        return false;
      }
      expectedDraftVersions[id] = draft.rowVersion;
    }
    update({
      modal: Object.freeze({
        kind: 'publish',
        draftIds: Object.freeze(resolved),
        expectedDraftVersions: Object.freeze(expectedDraftVersions),
      }),
      modalError: '',
      note: '',
    });
    return true;
  }

  function createConnection(input: CreateChannelConnectionBody): Promise<boolean> {
    if (denyCapability('channels.connections.manage')) {
      return Promise.resolve(false);
    }
    return perform(async () => {
      const created = await io.createConnection({
        provider: input.provider,
        externalConnectionId: channelExternalConnectionId(input.externalConnectionId),
        environment: input.environment,
        reason: channelReason(input.reason),
      });
      update({
        selectedConnectionId: created.outcome.entityId,
        lastValidation: null,
        note: `Подключение ${input.provider} (${input.environment}) создано.`,
      });
      await refreshAll('Подключение создано, но список не перечитан.', created.outcome.entityId);
    });
  }

  function reviseConfiguration(
    connectionId: string,
    input: ReviseChannelConnectionConfigurationBody,
  ): Promise<boolean> {
    if (denyCapability('channels.connections.manage')) {
      return Promise.resolve(false);
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения перед созданием ревизии.' });
      return Promise.resolve(false);
    }
    return perform(async () => {
      const res = await io.reviseConfiguration(
        connectionId,
        {
          credentialKeyVersion: channelCredentialKeyVersion(input.credentialKeyVersion),
          protocolRef: channelProtocolRef(input.protocolRef),
          secretRef: channelSecretRef(input.secretRef),
          configurationDigest: channelHex64(input.configurationDigest, 'configurationDigest'),
          reason: channelReason(input.reason),
        },
        detailSnapshot.etag,
      );
      update({
        lastValidation: null,
        connectionDetail: Object.freeze({
          ...detailSnapshot,
          detail: Object.freeze({
            ...detailSnapshot.detail,
            rowVersion: res.outcome.rowVersion ?? detailSnapshot.detail.rowVersion,
          }),
          etag: res.etag,
          asOf: Date.now(),
        }),
        note: `Новая ревизия конфигурации сохранена (rowVersion ${String(res.outcome.rowVersion ?? '')}).`,
      });
      await refreshAll('Ревизия сохранена, но карточка не перечитана.', connectionId);
    }, connectionId);
  }

  async function requestCheckRuns(connectionId: string, kinds: readonly ChannelCheckKind[]): Promise<void> {
    if (denyCapability('channels.readiness.run')) {
      return;
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения перед запуском проверок C-tech.' });
      return;
    }
    if (kinds.length === 0) {
      update({ note: 'Выберите хотя бы один тип проверки C-tech.' });
      return;
    }
    await perform(async () => {
      const res = await io.requestCheckRuns(connectionId, { kinds }, detailSnapshot.etag);
      update({
        note: `Запущены проверки C-tech (${String(res.outcome.runIds?.length ?? kinds.length)}).`,
      });
      await refreshAll('Проверки C-tech запущены, но карточка не перечитана.', connectionId);
    }, connectionId);
  }

  function recordCapabilityEvidence(
    connectionId: string,
    input: RecordChannelCapabilityEvidenceBody,
  ): Promise<boolean> {
    if (denyCapability('channels.evidence.attest')) {
      return Promise.resolve(false);
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения перед записью аттестации D.' });
      return Promise.resolve(false);
    }
    let validated: RecordChannelCapabilityEvidenceBody;
    try {
      validated = validateCapabilityEvidenceInput(input);
    } catch (failure) {
      update({ note: customerChannelsMessage(failure) });
      return Promise.resolve(false);
    }
    return perform(async () => {
      await io.recordCapabilityEvidence(connectionId, validated, detailSnapshot.etag);
      update({
        lastValidation: null,
        note: `Свидетельство D (${validated.capability}, ${validated.status}) сохранено.`,
      });
      await refreshAll('Свидетельство D сохранено, но карточка не перечитана.', connectionId);
    }, connectionId);
  }

  function openRevokeEvidenceModal(evidenceId: string): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.evidence.attest')) {
      return false;
    }
    update({ modal: Object.freeze({ kind: 'revokeEvidence', evidenceId }), modalError: '', note: '' });
    return true;
  }

  function startLiveAcceptance(
    connectionId: string,
    input: StartChannelLiveAcceptanceBody,
  ): Promise<boolean> {
    if (denyCapability('channels.live.acceptance.run')) {
      return Promise.resolve(false);
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения перед запуском C-live.' });
      return Promise.resolve(false);
    }
    const gate = liveAcceptanceStartEligibility(detailSnapshot.detail, detailSnapshot.asOf);
    if (!gate.allowed) {
      update({ note: gate.reason });
      return Promise.resolve(false);
    }
    return perform(async () => {
      const payload: StartChannelLiveAcceptanceBody = {
        capabilityEvidenceId: channelUuid(input.capabilityEvidenceId, 'capabilityEvidenceId'),
        participantRef: channelParticipantRef(input.participantRef),
        authorizationRef: channelAuthorizationRef(input.authorizationRef),
      };
      const res = await io.startLiveAcceptance(connectionId, payload, detailSnapshot.etag);
      update({
        note: `Запуск live-приёмки C-live создан (${res.outcome.entityId}).`,
      });
      await refreshAll('Запуск C-live создан, но карточка не перечитана.', connectionId);
    }, connectionId);
  }

  function openAbortLiveRunModal(runId: string): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.live.acceptance.run')) {
      return false;
    }
    update({ modal: Object.freeze({ kind: 'abortLiveRun', runId }), modalError: '', note: '' });
    return true;
  }

  function openRevokeLiveAcceptanceModal(acceptanceId: string): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.live.acceptance.run')) {
      return false;
    }
    update({ modal: Object.freeze({ kind: 'revokeLiveAcceptance', acceptanceId }), modalError: '', note: '' });
    return true;
  }

  function openMaintenanceModal(connectionId: string, mode: 'ON' | 'OFF'): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.maintenance.manage')) {
      return false;
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения перед изменением техобслуживания.' });
      return false;
    }
    if (mode === 'ON') {
      const check = canEnableMaintenance(detailSnapshot.detail, state.catalog?.catalog ?? null);
      if (!check.allowed) {
        update({ note: check.reason });
        return false;
      }
    }
    update({ modal: Object.freeze({ kind: 'maintenance', connectionId, mode }), modalError: '', note: '' });
    return true;
  }

  function openConnectionStateModal(connectionId: string, mode: 'SUSPEND' | 'RESUME'): boolean {
    if (disposed || state.busy) {
      return false;
    }
    if (denyCapability('channels.connections.manage')) {
      return false;
    }
    const detailSnapshot = state.connectionDetail;
    if (detailSnapshot === null || detailSnapshot.detail.id !== connectionId) {
      update({ note: 'Загрузите карточку подключения.' });
      return false;
    }
    update({ modal: Object.freeze({ kind: 'connectionState', connectionId, mode }), modalError: '', note: '' });
    return true;
  }

  async function confirmModal(payload: { readonly reason: string }): Promise<void> {
    if (disposed) {
      return;
    }
    const modal = state.modal;
    if (modal === null) {
      return;
    }
    switch (modal.kind) {
      case 'publish': {
        if (denyCapability('channels.options.publish')) {
          update({ modal: null });
          return;
        }
        const catalogSnapshot = state.catalog;
        if (catalogSnapshot === null) {
          update({ modal: null, note: 'Нет актуального снимка каталога.' });
          return;
        }
        const freezeCheck = validateCatalogDraftFreeze(catalogSnapshot.catalog, modal.draftIds);
        if (!freezeCheck.allowed) {
          update({ modal: null, note: freezeCheck.message });
          return;
        }
        await perform(async () => {
          const reason = channelReason(payload.reason);
          const published = await io.publishCatalog(
            {
              draftIds: modal.draftIds,
              expectedDraftVersions: modal.expectedDraftVersions,
              reason,
            },
            catalogSnapshot.etag,
          );
          const publishedDraftIds = new Set(modal.draftIds);
          update({
            modal: null,
            lastValidation: null,
            catalog: Object.freeze({
              ...catalogSnapshot,
              catalog: Object.freeze({
                ...catalogSnapshot.catalog,
                rowVersion: published.outcome.rowVersion ?? catalogSnapshot.catalog.rowVersion,
                options: Object.freeze(
                  catalogSnapshot.catalog.options.map((opt) => (
                    opt.draft !== null && publishedDraftIds.has(opt.draft.optionVersionId)
                      ? Object.freeze({ ...opt, draft: null })
                      : opt
                  )),
                ),
              }),
              etag: published.etag,
              asOf: Date.now(),
            }),
            note: `Каталог опубликован (rowVersion ${String(published.outcome.rowVersion ?? '')}).`,
          });
          await refreshAll('Каталог опубликован, но состояние не перечитано.');
        });
        return;
      }
      case 'maintenance': {
        if (denyCapability('channels.maintenance.manage')) {
          update({ modal: null });
          return;
        }
        const detailSnapshot = state.connectionDetail;
        if (detailSnapshot === null || detailSnapshot.detail.id !== modal.connectionId) {
          update({ modal: null, note: 'Нет актуального снимка подключения.' });
          return;
        }
        if (modal.mode === 'ON') {
          const check = canEnableMaintenance(detailSnapshot.detail, state.catalog?.catalog ?? null);
          if (!check.allowed) {
            update({ modal: null, note: check.reason });
            return;
          }
        }
        await perform(async () => {
          const reason = channelReason(payload.reason);
          const res = await io.setMaintenance(modal.connectionId, { mode: modal.mode, reason }, detailSnapshot.etag);
          update({
            modal: null,
            lastValidation: null,
            connectionDetail: Object.freeze({
              ...detailSnapshot,
              detail: Object.freeze({
                ...detailSnapshot.detail,
                maintenance: modal.mode === 'ON',
                maintenanceReason: modal.mode === 'ON' ? reason : null,
                rowVersion: res.outcome.rowVersion ?? detailSnapshot.detail.rowVersion,
              }),
              etag: res.etag,
              asOf: Date.now(),
            }),
            note: `Режим техобслуживания переключён в ${modal.mode}.`,
          });
          await refreshAll('Техобслуживание переключено, но состояние не перечитано.', modal.connectionId);
        }, modal.connectionId);
        return;
      }
      case 'connectionState': {
        if (denyCapability('channels.connections.manage')) {
          update({ modal: null });
          return;
        }
        const detailSnapshot = state.connectionDetail;
        if (detailSnapshot === null || detailSnapshot.detail.id !== modal.connectionId) {
          update({ modal: null, note: 'Нет актуального снимка подключения.' });
          return;
        }
        await perform(async () => {
          const reason = channelReason(payload.reason);
          const res = modal.mode === 'SUSPEND'
            ? await io.suspendConnection(modal.connectionId, { reason }, detailSnapshot.etag)
            : await io.resumeConnection(modal.connectionId, { reason }, detailSnapshot.etag);
          update({
            modal: null,
            lastValidation: null,
            connectionDetail: Object.freeze({
              ...detailSnapshot,
              detail: Object.freeze({
                ...detailSnapshot.detail,
                state: modal.mode === 'SUSPEND' ? 'SUSPENDED' : 'ACTIVE',
                rowVersion: res.outcome.rowVersion ?? detailSnapshot.detail.rowVersion,
              }),
              etag: res.etag,
              asOf: Date.now(),
            }),
            note: modal.mode === 'SUSPEND' ? 'Подключение аварийно остановлено (SUSPENDED).' : 'Работа подключения возобновлена (ACTIVE).',
          });
          await refreshAll('Состояние подключения обновлено, но данные не перечитаны.', modal.connectionId);
        }, modal.connectionId);
        return;
      }
      case 'revokeEvidence': {
        if (denyCapability('channels.evidence.attest')) {
          update({ modal: null });
          return;
        }
        await perform(async () => {
          const reason = channelReason(payload.reason);
          await io.revokeCapabilityEvidence(modal.evidenceId, { reason });
          update({ modal: null, lastValidation: null, note: 'Свидетельство D отозвано.' });
          await refreshAll('Свидетельство D отозвано, но карточка не перечитана.');
        });
        return;
      }
      case 'abortLiveRun': {
        if (denyCapability('channels.live.acceptance.run')) {
          update({ modal: null });
          return;
        }
        await perform(async () => {
          const reason = channelReason(payload.reason);
          await io.abortLiveAcceptanceRun(modal.runId, { reason });
          update({ modal: null, note: 'Запуск C-live прерван (ABORTED).' });
          await refreshAll('Запуск C-live прерван, но карточка не перечитана.');
        });
        return;
      }
      case 'revokeLiveAcceptance': {
        if (denyCapability('channels.live.acceptance.run')) {
          update({ modal: null });
          return;
        }
        const reason = LIVE_REVOKE_REASONS.find((item) => item === payload.reason);
        if (reason === undefined) {
          const message = 'Выберите причину отзыва live-приёмки.';
          update({ note: message, modalError: message });
          return;
        }
        await perform(async () => {
          await io.revokeLiveAcceptance(modal.acceptanceId, { reason });
          update({ modal: null, modalError: '', lastValidation: null, note: 'Результат C-live отозван (REVOKED).' });
          await refreshAll('Результат C-live отозван, но карточка не перечитана.');
        });
      }
    }
  }

  function closeModal(): void {
    update({ modal: null, modalError: '' });
  }

  async function updatePolicy(input: UpdateChannelPolicyBody): Promise<void> {
    if (denyCapability('channels.settings.manage')) {
      return;
    }
    const policySnapshot = state.policy;
    if (policySnapshot === null) {
      update({ note: 'Политика каналов не загружена. Загрузите состояние.' });
      return;
    }
    let validated: UpdateChannelPolicyBody;
    try {
      validated = validatePolicyInput(input);
    } catch (failure) {
      update({ note: customerChannelsMessage(failure) });
      return;
    }
    await perform(async () => {
      const res = await io.updatePolicy(validated, policySnapshot.etag);
      update({
        policy: Object.freeze({
          ...policySnapshot,
          policy: Object.freeze({
            ...policySnapshot.policy,
            ...validated,
            versionId: res.outcome.entityId,
            rowVersion: res.outcome.rowVersion ?? policySnapshot.policy.rowVersion,
          }),
          etag: res.etag,
          asOf: Date.now(),
        }),
        note: `Политика каналов обновлена (rowVersion ${String(res.outcome.rowVersion ?? '')}).`,
      });
      await refreshAll('Политика каналов обновлена, но состояние не перечитано.');
    });
  }

  function mount(): void {
    disposed = false;
  }

  function dispose(): void {
    disposed = true;
    listeners.clear();
  }

  return Object.freeze({
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    toggleHistory,
    loadMoreHistory,
    selectConnection,
    createOptionDraft,
    updateOptionDraft,
    validatePublication,
    openPublishModal,
    createConnection,
    reviseConfiguration,
    requestCheckRuns,
    recordCapabilityEvidence,
    openRevokeEvidenceModal,
    startLiveAcceptance,
    openAbortLiveRunModal,
    openRevokeLiveAcceptanceModal,
    openMaintenanceModal,
    openConnectionStateModal,
    confirmModal,
    closeModal,
    updatePolicy,
    mount,
    dispose,
  });
}

function formString(form: FormData, key: string): string {
  const raw = form.get(key);
  return typeof raw === 'string' ? raw : '';
}

function renderBlockerList(blockers: readonly { readonly layer: string; readonly code: string; readonly detail?: string }[]) {
  if (blockers.length === 0) {
    return <span>Блокеров нет</span>;
  }
  return <ul>
    {blockers.map((blocker, idx) => (
      <li key={`${blocker.layer}:${blocker.code}:${String(idx)}`}>
        {blocker.layer}: <code>{blocker.code}</code>
        {blocker.detail === undefined ? '' : ` (${blocker.detail})`}
      </li>
    ))}
  </ul>;
}

export function ChannelOptionCard({
  option,
  connections,
  asOf,
  canManageOptions,
  busy,
  onSaveDraft,
}: {
  option: ChannelOptionAdminDTO;
  connections: readonly ChannelConnectionSummaryDTO[];
  asOf: number;
  canManageOptions: boolean;
  busy: boolean;
  onSaveDraft: (input: DraftFormValues, existingDraftId: string | null) => void;
}) {
  const active = option.draft ?? option.published;
  const providerConnections = connections.filter((conn) => conn.provider === option.provider);
  const boundConnectionId = active?.connectionId ?? null;
  const boundConnection = boundConnectionId === null
    ? null
    : connections.find((conn) => conn.id === boundConnectionId) ?? null;
  const readiness = boundConnection === null ? null : connectionReadinessStatus(boundConnection, asOf, Date.now());
  const isTg = option.provider === 'TG';
  const [offerEnabled, setOfferEnabled] = useState(active?.offerEnabled ?? false);
  const [error, setError] = useState('');

  const hasDiffFromPublished = option.draft !== null && (
    option.published === null
    || option.draft.offerEnabled !== option.published.offerEnabled
    || option.draft.connectionId !== option.published.connectionId
    || option.draft.displayLabel !== option.published.displayLabel
    || option.draft.displayOrder !== option.published.displayOrder
  );

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!canManageOptions) {
      setError('Действие доступно только при праве channels.options.manage.');
      return;
    }
    const form = new FormData(event.currentTarget);
    const nextOfferEnabled = form.get('offerEnabled') === 'on';
    const freeze = channelOptionFreezeGuard(option.provider, nextOfferEnabled);
    if (!freeze.allowed) {
      setError(freeze.message);
      return;
    }
    try {
      const rawConn = form.get('connectionId');
      const connectionId = typeof rawConn === 'string' && rawConn.trim() !== ''
        ? channelUuid(rawConn, 'connectionId')
        : null;
      const displayLabel = channelDisplayLabel(form.get('displayLabel'));
      const displayOrder = channelDisplayOrder(form.get('displayOrder'));
      const reason = channelReason(form.get('reason'));
      onSaveDraft(
        {
          offerEnabled: nextOfferEnabled,
          connectionId,
          displayLabel,
          displayOrder,
          reason,
        },
        option.draft?.optionVersionId ?? null,
      );
    } catch (failure) {
      setError(failure instanceof FormError ? failure.message : 'Проверьте параметры черновика.');
    }
  }

  return (
    <article className="panel" data-provider={option.provider}>
      <h4>Канал {option.provider}</h4>
      {isTg ? (
        <div className="notice" role="status">
          <strong>{TG_FROZEN_BADGE}</strong>
          <p>{TG_FROZEN_REASON}</p>
          <p>{TG_STAFF_POLICY_NOTE}</p>
        </div>
      ) : null}

      <section>
        <h5>Слой A (каталог предложений · published vs draft)</h5>
        <dl>
          <dt>effectiveOfferable</dt>
          <dd>{option.effectiveOfferable ? 'true (показывается на витрине)' : 'false'}</dd>
          <dt>Область действия</dt>
          <dd><code>{option.affects}</code> — {AFFECTS_NEW_REQUESTS_NOTE}</dd>
          <dt>Опубликованная версия (published)</dt>
          <dd>
            {option.published === null
              ? 'Нет опубликованной версии'
              : `rev ${String(option.published.revision)} · offerEnabled=${String(option.published.offerEnabled)} · label=${option.published.displayLabel} · order=${String(option.published.displayOrder)} · connectionId=${option.published.connectionId ?? 'null'}`}
          </dd>
          <dt>Активный черновик (draft)</dt>
          <dd>
            {option.draft === null
              ? 'Нет открытого черновика'
              : `rev ${String(option.draft.revision)} · rowVersion=${String(option.draft.rowVersion)} · offerEnabled=${String(option.draft.offerEnabled)} · label=${option.draft.displayLabel} · order=${String(option.draft.displayOrder)} · connectionId=${option.draft.connectionId ?? 'null'}${hasDiffFromPublished ? ' · отличается от published' : ''}`}
          </dd>
        </dl>
      </section>

      <section>
        <h5>Слой B (привязанное подключение)</h5>
        {boundConnectionId === null ? (
          <p>Подключение не выбрано (<code>connectionId: null</code>).</p>
        ) : boundConnection === null ? (
          <p>Привязано подключение {boundConnectionId} (данные списка подключений недоступны).</p>
        ) : (
          <dl>
            <dt>ID / внешнее имя</dt>
            <dd>{boundConnection.id} · {boundConnection.externalConnectionId}</dd>
            <dt>Среда и состояние</dt>
            <dd>{boundConnection.environment} · {boundConnection.state} · maintenance={String(boundConnection.maintenance)}</dd>
            <dt>Текущая ревизия</dt>
            <dd>
              {boundConnection.currentRevision === null
                ? 'Нет ревизии'
                : `rev ${String(boundConnection.currentRevision.revision)} · digest=${boundConnection.currentRevision.configurationDigest}`}
            </dd>
          </dl>
        )}
      </section>

      <section>
        <h5>Слои C-tech / D / C-live (готовность и блокеры)</h5>
        <p>Блокеры опции:</p>
        {renderBlockerList(option.blockers)}
        {boundConnection === null || readiness === null ? null : (
          <div>
            <p>
              <code>connection.readiness.ready</code>: {String(boundConnection.readiness.ready)} ·{' '}
              <code>validUntil</code>: {boundConnection.readiness.validUntil ?? 'null'} ({readiness.reason})
            </p>
            {renderBlockerList(boundConnection.readiness.blockers)}
          </div>
        )}
      </section>

      <section>
        <h5>Слой E (согласия и права отправки клиента)</h5>
        <p>{LAYER_E_NOTE}</p>
      </section>

      <form onSubmit={submit}>
        <fieldset className="p03-fields" disabled={!canManageOptions}>
          <legend>{option.draft === null ? `Создать черновик ${option.provider}` : `Редактировать черновик ${option.provider} (v${String(option.draft.rowVersion)})`}</legend>
          {error === '' ? null : <p className="notice" role="alert">{error}</p>}
          <label>
            <input
              type="checkbox"
              name="offerEnabled"
              checked={offerEnabled}
              disabled={isTg && !offerEnabled}
              onChange={(event) => {
                if (!isTg || !event.target.checked) {
                  setOfferEnabled(event.target.checked);
                }
              }}
            />
            {' '}Показывать в новых заявках (<code>offerEnabled</code>)
            {isTg ? ' — заблокировано D115 (разрешён только A-off: offerEnabled = false)' : ''}
          </label>
          <label>
            Подключение (<code>connectionId</code>)
            <select name="connectionId" defaultValue={active?.connectionId ?? ''}>
              <option value="">Подключение не выбрано (null)</option>
              {boundConnectionId !== null && !providerConnections.some((conn) => conn.id === boundConnectionId) ? (
                <option value={boundConnectionId}>
                  {boundConnectionId} (текущее подключение)
                </option>
              ) : null}
              {providerConnections.map((conn) => (
                <option key={conn.id} value={conn.id}>
                  {conn.externalConnectionId} ({conn.environment}, {conn.state})
                </option>
              ))}
            </select>
          </label>
          <label>
            Отображаемое название (<code>displayLabel</code>)
            <input name="displayLabel" defaultValue={active?.displayLabel ?? option.provider} maxLength={80} required />
          </label>
          <label>
            Порядок отображения (<code>displayOrder</code>, 0..99)
            <input name="displayOrder" type="number" min={0} max={99} defaultValue={active?.displayOrder ?? 10} required />
          </label>
          <label>
            Причина изменения (<code>reason</code>)
            <input name="reason" maxLength={1000} required />
          </label>
          <button disabled={!canManageOptions || busy || (isTg && offerEnabled)}>
            {option.draft === null ? 'Создать черновик' : 'Сохранить черновик'}
          </button>
        </fieldset>
      </form>
    </article>
  );
}

export function ChannelCatalogSection({
  access,
  catalogSnapshot,
  connections,
  historySnapshot,
  historyOpen,
  lastValidation,
  busy,
  onSaveDraft,
  onValidate,
  onOpenPublish,
  onToggleHistory,
  onLoadMoreHistory,
}: {
  access: Access;
  catalogSnapshot: ChannelOptionsCatalogSnapshot;
  connections: readonly ChannelConnectionSummaryDTO[];
  historySnapshot: ChannelOptionsHistorySnapshot | null;
  historyOpen: boolean;
  lastValidation: ValidateChannelPublicationDTO | null;
  busy: boolean;
  onSaveDraft: (provider: ChannelProvider, input: DraftFormValues, existingDraftId: string | null) => void;
  onValidate: () => void;
  onOpenPublish: () => void;
  onToggleHistory: () => void;
  onLoadMoreHistory: () => void;
}) {
  const canReadOptions = hasChannelAdmin(access, 'channels.options.read');
  const canManageOptions = hasChannelAdmin(access, 'channels.options.manage');
  const canPublishOptions = hasChannelAdmin(access, 'channels.options.publish');
  const catalog = catalogSnapshot.catalog;
  const draftIds = catalog.options
    .map((option) => option.draft?.optionVersionId)
    .filter((id): id is string => id !== undefined);
  const freezeBlocked = !validateCatalogDraftFreeze(catalog, draftIds).allowed;

  return (
    <section className="panel">
      <h3>Витрина клиентских каналов (слои A–E)</h3>
      <p>
        Каталог <code>{catalog.catalogVersionId}</code> · ревизия {catalog.catalogRevision} · rowVersion {catalog.rowVersion} ·{' '}
        ETag <code>{catalogSnapshot.etag}</code> · назначение <code>{catalog.purpose}</code>
      </p>

      <div className="actions">
        <button disabled={!canReadOptions || busy} onClick={() => { if (canReadOptions) { onValidate(); } }}>
          Проверить перед публикацией
        </button>
        <button
          disabled={!canPublishOptions || busy || draftIds.length === 0 || freezeBlocked}
          onClick={() => { if (canPublishOptions) { onOpenPublish(); } }}
        >
          Опубликовать каталог
        </button>
        <button disabled={!canReadOptions || busy} onClick={() => { if (canReadOptions) { onToggleHistory(); } }}>
          {historyOpen ? 'Скрыть историю публикаций' : 'История публикаций'}
        </button>
      </div>

      {lastValidation === null ? null : (
        <article className="panel">
          <h4>Результат предпроверки публикации</h4>
          <p>
            valid: <strong>{String(lastValidation.valid)}</strong> · currentCatalogVersion:{' '}
            {lastValidation.currentCatalogVersion}
          </p>
          <ul>
            {lastValidation.items.map((item) => (
              <li key={item.optionVersionId}>
                <strong>{item.provider}</strong> ({item.optionVersionId}): publishable={String(item.publishable)}
                {renderBlockerList(item.blockers)}
              </li>
            ))}
          </ul>
        </article>
      )}

      <div>
        {catalog.options.map((option) => (
          <ChannelOptionCard
            key={`${option.optionId}:${option.published?.optionVersionId ?? 'none'}:${option.draft?.optionVersionId ?? 'none'}:${String(option.draft?.rowVersion ?? 0)}`}
            option={option}
            connections={connections}
            asOf={catalogSnapshot.asOf}
            canManageOptions={canManageOptions}
            busy={busy}
            onSaveDraft={(input, existingDraftId) => { onSaveDraft(option.provider, input, existingDraftId); }}
          />
        ))}
      </div>

      {!historyOpen || historySnapshot === null ? null : (
        <article className="panel">
          <h4>История публикаций каталога</h4>
          <table>
            <thead>
              <tr>
                <th>Ревизия</th>
                <th>Версия каталога</th>
                <th>Причина</th>
                <th>Дата</th>
                <th>Записи</th>
              </tr>
            </thead>
            <tbody>
              {historySnapshot.history.items.map((item) => (
                <tr key={item.catalogVersionId}>
                  <td>{item.catalogRevision}</td>
                  <td><code>{item.catalogVersionId}</code></td>
                  <td>{item.reason}</td>
                  <td>{item.createdAt}</td>
                  <td>
                    {item.entries.map((e) => `${e.provider}:${String(e.offerEnabled)}`).join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {historySnapshot.history.nextCursor === undefined ? null : (
            <button disabled={busy} onClick={onLoadMoreHistory}>Загрузить ещё</button>
          )}
        </article>
      )}
    </section>
  );
}

type FormSubmitCallback<T> = ((input: T) => void) | ((input: T) => Promise<void>) | ((input: T) => Promise<boolean>);

export function ChannelConnectionCreateForm({
  manage,
  busy,
  onSubmit,
}: {
  manage: boolean;
  busy: boolean;
  onSubmit: FormSubmitCallback<CreateChannelConnectionBody>;
}) {
  const [error, setError] = useState('');
  const [formResetKey, setFormResetKey] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!manage) {
      setError('Действие доступно только при праве channels.connections.manage.');
      return;
    }
    const form = new FormData(event.currentTarget);
    const provider = CHANNEL_PROVIDERS.find((p) => p === form.get('provider'));
    const environment = CHANNEL_ENVIRONMENTS.find((e) => e === form.get('environment'));
    if (provider === undefined || environment === undefined) {
      setError('Выберите корректного провайдера и среду.');
      return;
    }
    let payload: CreateChannelConnectionBody;
    try {
      payload = {
        provider,
        externalConnectionId: channelExternalConnectionId(form.get('externalConnectionId')),
        environment,
        reason: channelReason(form.get('reason')),
      };
    } catch (failure) {
      setError(failure instanceof FormError ? failure.message : 'Проверьте поля создания подключения.');
      return;
    }
    void (async () => {
      try {
        const ok: unknown = await onSubmit(payload);
        if (ok === true && mountedRef.current) {
          setFormResetKey((k) => k + 1);
        }
      } catch (failure) {
        if (mountedRef.current) {
          setError(customerChannelsMessage(failure));
        }
      }
    })();
  }
  return (
    <form key={formResetKey} onSubmit={submit}>
      <fieldset className="p03-fields" disabled={!manage}>
        <legend>Создать подключение канала</legend>
        {error === '' ? null : <p className="notice" role="alert">{error}</p>}
        <label>
          Провайдер (<code>provider</code>)
          <select name="provider" defaultValue="VK">
            {CHANNEL_PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label>
          Внешний идентификатор подключения (<code>externalConnectionId</code>)
          <input name="externalConnectionId" maxLength={160} required />
        </label>
        <label>
          Среда (<code>environment</code>)
          <select name="environment" defaultValue="SYNTHETIC">
            {CHANNEL_ENVIRONMENTS.map((env) => <option key={env} value={env}>{env}</option>)}
          </select>
        </label>
        <small>
          Выберите среду, совпадающую с серверным <code>FIXLEVELUP_CHANNEL_ENVIRONMENT</code>, иначе слой готовности B не пройдёт проверку.
        </small>
        <label>
          Причина (<code>reason</code>)
          <input name="reason" maxLength={1000} required />
        </label>
        <button disabled={!manage || busy}>Создать подключение</button>
      </fieldset>
    </form>
  );
}

export function ChannelConnectionDetailPanel({
  access,
  detailSnapshot,
  catalog,
  busy,
  onRevise,
  onRequestChecks,
  onRecordEvidence,
  onOpenRevokeEvidence,
  onStartLive,
  onOpenAbortLiveRun,
  onOpenRevokeLiveAcceptance,
  onOpenMaintenance,
  onOpenConnectionState,
}: {
  access: Access;
  detailSnapshot: ChannelConnectionDetailSnapshot;
  catalog: ChannelOptionsCatalogDTO | null;
  busy: boolean;
  onRevise: FormSubmitCallback<ReviseChannelConnectionConfigurationBody>;
  onRequestChecks: (kinds: readonly ChannelCheckKind[]) => void;
  onRecordEvidence: FormSubmitCallback<RecordChannelCapabilityEvidenceBody>;
  onOpenRevokeEvidence: (evidenceId: string) => void;
  onStartLive: FormSubmitCallback<StartChannelLiveAcceptanceBody>;
  onOpenAbortLiveRun: (runId: string) => void;
  onOpenRevokeLiveAcceptance: (acceptanceId: string) => void;
  onOpenMaintenance: (mode: 'ON' | 'OFF') => void;
  onOpenConnectionState: (mode: 'SUSPEND' | 'RESUME') => void;
}) {
  const detail = detailSnapshot.detail;
  const canManageConn = hasChannelAdmin(access, 'channels.connections.manage');
  const canRunReadiness = hasChannelAdmin(access, 'channels.readiness.run');
  const canAttest = hasChannelAdmin(access, 'channels.evidence.attest');
  const canRunLive = hasChannelAdmin(access, 'channels.live.acceptance.run');
  const canMaintain = hasChannelAdmin(access, 'channels.maintenance.manage');

  const maintenanceCheck = canEnableMaintenance(detail, catalog);
  const liveEligibility = liveAcceptanceStartEligibility(detail, detailSnapshot.asOf, Date.now());
  const defaultAnchorId = liveEligibility.anchor.kind === 'FOUND' ? liveEligibility.anchor.capabilityEvidenceId : '';
  const revokedEvidenceIds = new Set(
    detail.capabilityEvidence.map((r) => r.supersedesId).filter((id): id is string => id !== null),
  );
  const revokedAcceptanceIds = new Set(
    detail.liveAcceptances.map((r) => r.revokesId).filter((id): id is string => id !== null),
  );

  const [reviseError, setReviseError] = useState('');
  const [checksError, setChecksError] = useState('');
  const [evidenceError, setEvidenceError] = useState('');
  const [liveError, setLiveError] = useState('');
  const [reviseResetKey, setReviseResetKey] = useState(0);
  const [evidenceResetKey, setEvidenceResetKey] = useState(0);
  const [liveResetKey, setLiveResetKey] = useState(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  function submitRevise(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setReviseError('');
    if (!canManageConn) {
      setReviseError('Действие доступно только при праве channels.connections.manage.');
      return;
    }
    const form = new FormData(event.currentTarget);
    let payload: ReviseChannelConnectionConfigurationBody;
    try {
      payload = {
        credentialKeyVersion: channelCredentialKeyVersion(form.get('credentialKeyVersion')),
        protocolRef: channelProtocolRef(form.get('protocolRef')),
        secretRef: channelSecretRef(form.get('secretRef')),
        configurationDigest: channelHex64(form.get('configurationDigest'), 'configurationDigest'),
        reason: channelReason(form.get('reason')),
      };
    } catch (failure) {
      setReviseError(failure instanceof FormError ? failure.message : 'Проверьте параметры ревизии.');
      return;
    }
    void (async () => {
      try {
        const ok: unknown = await onRevise(payload);
        if (ok === true && mountedRef.current) {
          setReviseResetKey((k) => k + 1);
        }
      } catch (failure) {
        if (mountedRef.current) {
          setReviseError(customerChannelsMessage(failure));
        }
      }
    })();
  }

  function submitChecks(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setChecksError('');
    if (!canRunReadiness) {
      setChecksError('Действие доступно только при праве channels.readiness.run.');
      return;
    }
    const form = new FormData(event.currentTarget);
    const kinds = CHANNEL_CHECK_KINDS.filter((kind) => form.get(`kind:${kind}`) === 'on');
    if (kinds.length === 0) {
      setChecksError('Выберите хотя бы один тип проверки C-tech.');
      return;
    }
    onRequestChecks(kinds);
  }

  function submitEvidence(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setEvidenceError('');
    if (!canAttest) {
      setEvidenceError('Действие доступно только при праве channels.evidence.attest.');
      return;
    }
    const form = new FormData(event.currentTarget);
    const capability = CHANNEL_CAPABILITIES.find((c) => c === form.get('capability'));
    const sourceType = CHANNEL_EVIDENCE_SOURCES.find((s) => s === form.get('sourceType'));
    const status = CHANNEL_EVIDENCE_INPUT_STATUSES.find((s) => s === form.get('status'));
    if (capability === undefined || sourceType === undefined || status === undefined) {
      setEvidenceError('Выберите корректные значения capability, sourceType и status.');
      return;
    }
    let validated: RecordChannelCapabilityEvidenceBody;
    try {
      validated = validateCapabilityEvidenceInput({
        environment: detail.environment,
        platform: detail.provider,
        purpose: 'REQUEST_CONFIRMATION',
        capability,
        protocolRef: formString(form, 'protocolRef'),
        sourceType,
        sourceRef: formString(form, 'sourceRef'),
        sourceChecksum: formString(form, 'sourceChecksum'),
        status,
        effectiveFrom: formString(form, 'effectiveFrom'),
        reason: formString(form, 'reason'),
      });
    } catch (failure) {
      setEvidenceError(failure instanceof FormError ? failure.message : 'Проверьте параметры аттестации D.');
      return;
    }
    void (async () => {
      try {
        const ok: unknown = await onRecordEvidence(validated);
        if (ok === true && mountedRef.current) {
          setEvidenceResetKey((k) => k + 1);
        }
      } catch (failure) {
        if (mountedRef.current) {
          setEvidenceError(customerChannelsMessage(failure));
        }
      }
    })();
  }

  function submitLive(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setLiveError('');
    if (!canRunLive) {
      setLiveError('Действие доступно только при праве channels.live.acceptance.run.');
      return;
    }
    if (!liveEligibility.allowed) {
      setLiveError(liveEligibility.reason);
      return;
    }
    const form = new FormData(event.currentTarget);
    let payload: StartChannelLiveAcceptanceBody;
    try {
      payload = {
        capabilityEvidenceId: channelUuid(form.get('capabilityEvidenceId'), 'capabilityEvidenceId'),
        participantRef: channelParticipantRef(form.get('participantRef')),
        authorizationRef: channelAuthorizationRef(form.get('authorizationRef')),
      };
    } catch (failure) {
      setLiveError(failure instanceof FormError ? failure.message : 'Проверьте параметры запуска C-live.');
      return;
    }
    void (async () => {
      try {
        const ok: unknown = await onStartLive(payload);
        if (ok === true && mountedRef.current) {
          setLiveResetKey((k) => k + 1);
        }
      } catch (failure) {
        if (mountedRef.current) {
          setLiveError(customerChannelsMessage(failure));
        }
      }
    })();
  }

  return (
    <article className="panel">
      <h4>Подключение {detail.provider} · {detail.externalConnectionId}</h4>
      <dl>
        <dt>ID</dt><dd><code>{detail.id}</code></dd>
        <dt>Среда</dt><dd>{detail.environment}</dd>
        <dt>Состояние</dt><dd>{detail.state}</dd>
        <dt>Техобслуживание</dt><dd>{detail.maintenance ? `ON (${detail.maintenanceReason ?? ''})` : 'OFF'}</dd>
        <dt>ETag / rowVersion</dt><dd><code>{detailSnapshot.etag}</code> (rowVersion={detail.rowVersion})</dd>
        <dt>Готовность (readiness)</dt>
        <dd>
          ready={String(detail.readiness.ready)} · validUntil={detail.readiness.validUntil ?? 'null'}
          {renderBlockerList(detail.readiness.blockers)}
        </dd>
      </dl>

      <section className="panel">
        <h5>Техобслуживание и аварийная остановка (Секция C)</h5>
        <p>{MAINTENANCE_MODE_NOTE}</p>
        {detail.maintenance ? (
          <button disabled={!canMaintain || busy}
            onClick={() => { if (canMaintain) { onOpenMaintenance('OFF'); } }}>
            Выключить техобслуживание (OFF)
          </button>
        ) : (
          <div>
            {!maintenanceCheck.allowed ? <p className="notice" role="status">{maintenanceCheck.reason}</p> : null}
            <button
              disabled={!canMaintain || busy || !maintenanceCheck.allowed}
              title={maintenanceCheck.reason}
              onClick={() => { if (canMaintain) { onOpenMaintenance('ON'); } }}
            >
              Включить техобслуживание (ON)
            </button>
          </div>
        )}

        <div className="panel">
          <h6>Опасная зона (Emergency Suspend / Resume)</h6>
          <p>{SUSPEND_NOTE}</p>
          {detail.state === 'ACTIVE' ? (
            <button
              className="danger"
              disabled={!canManageConn || busy}
              onClick={() => { if (canManageConn) { onOpenConnectionState('SUSPEND'); } }}
            >
              Аварийно остановить (Suspend)
            </button>
          ) : (
            <button
              className="danger"
              disabled={!canManageConn || busy}
              onClick={() => { if (canManageConn) { onOpenConnectionState('RESUME'); } }}
            >
              Возобновить подключение (Resume)
            </button>
          )}
        </div>
      </section>

      <section className="panel">
        <h5>Ревизии конфигурации (без секретов)</h5>
        <p className="notice">{REVISION_OBSOLETE_WARNING}</p>
        <table>
          <thead>
            <tr>
              <th>Ревизия</th>
              <th>credentialKeyVersion</th>
              <th>protocolRef</th>
              <th>secretRef</th>
              <th>configurationDigest</th>
              <th>Причина</th>
              <th>Создана</th>
            </tr>
          </thead>
          <tbody>
            {detail.revisions.map((rev) => (
              <tr key={rev.id}>
                <td>{rev.revision}{detail.currentRevision?.id === rev.id ? ' · текущая' : ''}</td>
                <td>{rev.credentialKeyVersion}</td>
                <td>{rev.protocolRef}</td>
                <td><code>{rev.secretRef}</code></td>
                <td><code>{rev.configurationDigest}</code></td>
                <td>{rev.reason}</td>
                <td>{rev.createdAt}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <form key={reviseResetKey} onSubmit={submitRevise}>
          <fieldset className="p03-fields" disabled={!canManageConn}>
            <legend>Новая ревизия конфигурации</legend>
            {reviseError === '' ? null : <p className="notice" role="alert">{reviseError}</p>}
            <label>credentialKeyVersion<input name="credentialKeyVersion" maxLength={64} required /></label>
            <label>protocolRef<input name="protocolRef" maxLength={64} required /></label>
            <label>Внешняя ссылка на секрет (secretRef)<input name="secretRef" maxLength={160} required /></label>
            <label>Дайджест конфигурации SHA-256 (configurationDigest)<input name="configurationDigest" maxLength={64} required /></label>
            <label>Причина (reason)<input name="reason" maxLength={1000} required /></label>
            <small>Сырые токены ботов, пароли и webhook-секреты в интерфейсе не вводятся и не хранятся.</small>
            <button disabled={!canManageConn || busy}>Создать ревизию конфигурации</button>
          </fieldset>
        </form>
      </section>

      <section className="panel">
        <h5>Технические проверки (C-tech)</h5>
        <form onSubmit={submitChecks}>
          <fieldset className="p03-fields" disabled={!canRunReadiness}>
            <legend>Запрос технических проверок</legend>
            {checksError === '' ? null : <p className="notice" role="alert">{checksError}</p>}
            {CHANNEL_CHECK_KINDS.map((kind) => (
              <label key={kind}>
                <input type="checkbox" name={`kind:${kind}`} defaultChecked /> {kind}
              </label>
            ))}
            <button disabled={!canRunReadiness || busy}>Запустить проверки C-tech</button>
          </fieldset>
        </form>

        <h6>Запуски проверок (checkRuns)</h6>
        <table>
          <thead><tr><th>ID</th><th>Тип</th><th>Ревизия</th><th>Состояние</th><th>Попыток</th><th>Создан</th></tr></thead>
          <tbody>
            {detail.checkRuns.map((run) => (
              <tr key={run.id}>
                <td><code>{run.id}</code></td><td>{run.checkKind}</td><td>{run.configurationRevision}</td>
                <td>{run.state}</td><td>{run.attemptCount}</td><td>{run.createdAt}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h6>Результаты проверок (readinessChecks)</h6>
        <table>
          <thead><tr><th>Тип</th><th>Результат</th><th>checkedAt</th><th>validUntil</th><th>reasonCode</th><th>evidenceRef</th></tr></thead>
          <tbody>
            {detail.readinessChecks.map((check) => (
              <tr key={check.id}>
                <td>{check.checkKind}</td><td>{check.result}</td><td>{check.checkedAt}</td>
                <td>{check.validUntil}</td><td>{check.reasonCode ?? '—'}</td><td><code>{check.evidenceRef}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h5>Аттестация платформы (слой D)</h5>
        <form key={evidenceResetKey} onSubmit={submitEvidence}>
          <fieldset className="p03-fields" disabled={!canAttest}>
            <legend>Записать свидетельство D</legend>
            {evidenceError === '' ? null : <p className="notice" role="alert">{evidenceError}</p>}
            <p>environment: <code>{detail.environment}</code> · platform: <code>{detail.provider}</code> · purpose: <code>REQUEST_CONFIRMATION</code></p>
            <label>
              capability
              <select name="capability" defaultValue="BINDING">
                <option value="SERVICE">SERVICE</option>
                <option value="INTERACTIVE">INTERACTIVE</option>
                <option value="BINDING">BINDING</option>
                <option value="AUTH">AUTH</option>
              </select>
            </label>
            <label>protocolRef<input key={detail.currentRevision?.protocolRef ?? ''} name="protocolRef" defaultValue={detail.currentRevision?.protocolRef ?? ''} maxLength={64} required /></label>
            <label>
              sourceType
              <select name="sourceType" defaultValue="PLATFORM_CONFIG">
                {CHANNEL_EVIDENCE_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>sourceRef<input name="sourceRef" maxLength={200} required /></label>
            <label>sourceChecksum (SHA-256 hex)<input name="sourceChecksum" maxLength={64} required /></label>
            <label>
              status
              <select name="status" defaultValue="VERIFIED">
                {CHANNEL_EVIDENCE_INPUT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <label>effectiveFrom (UTC ISO с суффиксом Z)<input name="effectiveFrom" maxLength={40} required /></label>
            <label>reason<input name="reason" maxLength={1000} required /></label>
            <small>Комбинация OWNER_ASSUMPTION + VERIFIED запрещена (AS-MAX-01).</small>
            <button disabled={!canAttest || busy}>Записать свидетельство D</button>
          </fieldset>
        </form>

        <table>
          <thead>
            <tr>
              <th>ID</th><th>capability</th><th>protocolRef</th><th>sourceType</th><th>status</th>
              <th>effectiveFrom</th><th>validUntil</th><th>Действия</th>
            </tr>
          </thead>
          <tbody>
            {detail.capabilityEvidence.map((ev) => (
              <tr key={ev.id}>
                <td><code>{ev.id}</code></td><td>{ev.capability}</td><td>{ev.protocolRef}</td>
                <td>{ev.sourceType}</td><td>{ev.status}</td><td>{ev.effectiveFrom}</td><td>{ev.validUntil}</td>
                <td>
                  {ev.status === 'REVOKED' || revokedEvidenceIds.has(ev.id) ? 'Отозвано' : (
                    <button disabled={!canAttest || busy} onClick={() => { if (canAttest) { onOpenRevokeEvidence(ev.id); } }}>
                      Отозвать
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel">
        <h5>Live-приёмка (слой C-live)</h5>
        {!liveEligibility.allowed ? (
          <p className="notice" role="status">{liveEligibility.reason}</p>
        ) : liveEligibility.anchor.kind === 'TRUNCATED_WINDOW' ? (
          <p className="notice" role="alert">{liveEligibility.anchor.warning}</p>
        ) : (
          <p>{liveEligibility.reason}</p>
        )}

        <form key={liveResetKey} onSubmit={submitLive}>
          <fieldset className="p03-fields" disabled={!canRunLive || !liveEligibility.allowed}>
            <legend>Запустить live-приёмку C-live</legend>
            {liveError === '' ? null : <p className="notice" role="alert">{liveError}</p>}
            <label>
              capabilityEvidenceId (UUID якоря BINDING)
              <input key={defaultAnchorId} name="capabilityEvidenceId" defaultValue={defaultAnchorId} maxLength={36} required />
            </label>
            <label>
              participantRef
              <input name="participantRef" maxLength={160} required />
            </label>
            <label>
              authorizationRef
              <input name="authorizationRef" maxLength={160} required />
            </label>
            <button disabled={!canRunLive || busy || !liveEligibility.allowed}>Запустить live-приёмку C-live</button>
          </fieldset>
        </form>

        <h6>Запуски C-live (liveAcceptanceRuns)</h6>
        <table>
          <thead><tr><th>ID</th><th>Состояние</th><th>Якорь</th><th>Создан</th><th>Действия</th></tr></thead>
          <tbody>
            {detail.liveAcceptanceRuns.map((run) => (
              <tr key={run.id}>
                <td><code>{run.id}</code></td><td>{run.state}</td><td><code>{run.capabilityEvidenceId}</code></td>
                <td>{run.createdAt}</td>
                <td>
                  {run.state === 'PENDING' || run.state === 'RUNNING' ? (
                    <button disabled={!canRunLive || busy} onClick={() => { if (canRunLive) { onOpenAbortLiveRun(run.id); } }}>
                      Прервать
                    </button>
                  ) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h6>Результаты C-live (liveAcceptances)</h6>
        <table>
          <thead><tr><th>ID</th><th>Статус</th><th>completedAt</th><th>validUntil</th><th>Действия</th></tr></thead>
          <tbody>
            {detail.liveAcceptances.map((acc) => (
              <tr key={acc.id}>
                <td><code>{acc.id}</code></td><td>{acc.status}</td><td>{acc.completedAt}</td><td>{acc.validUntil}</td>
                <td>
                  {acc.status === 'REVOKED' || revokedAcceptanceIds.has(acc.id) ? 'Отозвано' : acc.status === 'PASS' ? (
                    <button disabled={!canRunLive || busy} onClick={() => { if (canRunLive) { onOpenRevokeLiveAcceptance(acc.id); } }}>
                      Отозвать
                    </button>
                  ) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </article>
  );
}

export function ChannelPolicySection({
  access,
  policySnapshot,
  busy,
  onSubmit,
}: {
  access: Access;
  policySnapshot: ChannelPolicySnapshot;
  busy: boolean;
  onSubmit: (input: UpdateChannelPolicyBody) => void;
}) {
  const canManage = hasChannelAdmin(access, 'channels.settings.manage');
  const policy = policySnapshot.policy;
  const [error, setError] = useState('');

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    if (!canManage) {
      setError('Действие доступно только при праве channels.settings.manage.');
      return;
    }
    const form = new FormData(event.currentTarget);
    try {
      onSubmit(validatePolicyInput({
        inactivityMonths: Number(form.get('inactivityMonths')),
        proofTtlMinutes: Number(form.get('proofTtlMinutes')),
        callbackDailyLimit: Number(form.get('callbackDailyLimit')),
        ctechTtlHours: Number(form.get('ctechTtlHours')),
        cliveTtlDays: Number(form.get('cliveTtlDays')),
        dTtlDays: Number(form.get('dTtlDays')),
        reason: formString(form, 'reason'),
      }));
    } catch (failure) {
      setError(failure instanceof FormError ? failure.message : 'Проверьте параметры политики каналов.');
    }
  }

  return (
    <section className="panel">
      <h3>Политика клиентских каналов</h3>
      <p>
        Версия политики {policy.revision} · rowVersion {policy.rowVersion} · ETag <code>{policySnapshot.etag}</code>
      </p>
      <p className="notice">{POLICY_FORWARD_ONLY_NOTE}</p>
      <form key={policy.versionId} onSubmit={submit}>
        <fieldset className="p03-fields" disabled={!canManage}>
          <legend>Обновить политику каналов</legend>
          {error === '' ? null : <p className="notice" role="alert">{error}</p>}
          <label>Срок неактивности Б3 (мес., 1..60)<input name="inactivityMonths" type="number" min={1} max={60} defaultValue={policy.inactivityMonths} required /></label>
          <label>Окно свежести доказательства номера (мин., 5..60)<input name="proofTtlMinutes" type="number" min={5} max={60} defaultValue={policy.proofTtlMinutes} required /></label>
          <label>Суточный лимит обратных звонков (1..20 за 24 ч)<input name="callbackDailyLimit" type="number" min={1} max={20} defaultValue={policy.callbackDailyLimit} required /></label>
          <label>TTL технической проверки C-tech (ч., 1..168)<input name="ctechTtlHours" type="number" min={1} max={168} defaultValue={policy.ctechTtlHours} required /></label>
          <label>TTL live-приёмки C-live (дн., 1..365)<input name="cliveTtlDays" type="number" min={1} max={365} defaultValue={policy.cliveTtlDays} required /></label>
          <label>TTL аттестации D (дн., 1..730)<input name="dTtlDays" type="number" min={1} max={730} defaultValue={policy.dTtlDays} required /></label>
          <label>Причина изменения (reason)<input name="reason" maxLength={1000} required /></label>
          <button disabled={!canManage || busy}>Сохранить политику</button>
        </fieldset>
      </form>
    </section>
  );
}

export function CustomerChannelsModalDialog({
  modal,
  busy,
  serverError = '',
  onCancel,
  onConfirm,
}: {
  modal: CustomerChannelsModal;
  busy: boolean;
  serverError?: string;
  onCancel: () => void;
  onConfirm: (payload: { readonly reason: string }) => void;
}) {
  const [reason, setReason] = useState(modal.kind === 'revokeLiveAcceptance' ? 'MANUAL' : '');
  const [error, setError] = useState('');
  const visibleError = error !== '' ? error : serverError;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    try {
      if (modal.kind === 'revokeLiveAcceptance') {
        const picked = LIVE_REVOKE_REASONS.find((item) => item === reason);
        if (picked === undefined) {
          throw new FormError('Выберите причину отзыва.');
        }
        onConfirm({ reason: picked });
      } else {
        onConfirm({ reason: channelReason(reason) });
      }
    } catch (failure) {
      setError(failure instanceof FormError ? failure.message : 'Укажите причину.');
    }
  }

  return (
    <div className="panel" role="dialog" aria-modal="true" aria-label="Подтверждение операции клиентских каналов">
      <h4>Подтверждение операции</h4>
      {modal.kind === 'maintenance' ? <p>{MAINTENANCE_MODE_NOTE}</p> : null}
      {modal.kind === 'connectionState' ? <p>{SUSPEND_NOTE}</p> : null}
      <form onSubmit={submit}>
        {visibleError === '' ? null : <p className="notice" role="alert">{visibleError}</p>}
        {modal.kind === 'revokeLiveAcceptance' ? (
          <label>
            Причина отзыва C-live
            <select name="reason" value={reason} onChange={(event) => { setReason(event.target.value); }}>
              {LIVE_REVOKE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
        ) : (
          <label>
            Причина (reason)
            <input name="reason" value={reason} maxLength={1000} required
              onChange={(event) => { setReason(event.target.value); }} />
          </label>
        )}
        <button disabled={busy}>Подтвердить</button>
        <button type="button" disabled={busy} onClick={onCancel}>Отмена</button>
      </form>
    </div>
  );
}

export function modalKey(modal: CustomerChannelsModal): string {
  switch (modal.kind) {
    case 'publish':
      return `publish:${modal.draftIds.join(',')}`;
    case 'maintenance':
      return `maintenance:${modal.connectionId}:${modal.mode}`;
    case 'connectionState':
      return `connectionState:${modal.connectionId}:${modal.mode}`;
    case 'revokeEvidence':
      return `revokeEvidence:${modal.evidenceId}`;
    case 'abortLiveRun':
      return `abortLiveRun:${modal.runId}`;
    case 'revokeLiveAcceptance':
      return `revokeLiveAcceptance:${modal.acceptanceId}`;
  }
}

export function CustomerChannels({ access, io }: { access: Access; io: CustomerChannelsIO }) {
  const canReadOptions = hasChannelAdmin(access, 'channels.options.read');
  const canReadConnections = hasChannelAdmin(access, 'channels.connections.read');
  const canManageConnections = hasChannelAdmin(access, 'channels.connections.manage');
  const accessRef = useRef(access);
  useEffect(() => { accessRef.current = access; }, [access]);
  const [controller] = useState(() => createCustomerChannelsController(io, () => accessRef.current));
  useEffect(() => {
    controller.mount();
    return () => { controller.dispose(); };
  }, [controller]);
  const view = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  if (!canReadOptions && !canReadConnections) {
    return null;
  }
  const selectedDetail = view.connectionDetail;

  return (
    <section className="panel">
      <h2>Клиентские каналы</h2>
      <p>Управление витриной клиентских каналов (A–E), подключениями, проверками C-tech, аттестацией D, C-live, обслуживанием и политикой.</p>
      {view.note === '' ? null : <p className="notice" role="status">{view.note}</p>}
      <div className="actions">
        <button disabled={view.busy} onClick={() => { void controller.load(); }}>
          {view.catalog === null && view.connections === null ? 'Загрузить состояние' : 'Обновить состояние'}
        </button>
      </div>

      {canReadOptions && view.catalog !== null ? (
        <ChannelCatalogSection
          access={access}
          catalogSnapshot={view.catalog}
          connections={view.connections?.list.items ?? []}
          historySnapshot={view.history}
          historyOpen={view.historyOpen}
          lastValidation={view.lastValidation}
          busy={view.busy}
          onSaveDraft={(provider, input, existingDraftId) => {
            if (existingDraftId === null) {
              void controller.createOptionDraft(provider, input);
            } else {
              void controller.updateOptionDraft(provider, existingDraftId, input);
            }
          }}
          onValidate={() => { void controller.validatePublication(); }}
          onOpenPublish={() => { controller.openPublishModal(); }}
          onToggleHistory={() => { void controller.toggleHistory(); }}
          onLoadMoreHistory={() => { void controller.loadMoreHistory(); }}
        />
      ) : null}

      {canReadConnections && view.connections !== null ? (
        <section className="panel">
          <h3>Подключения каналов (B, C-tech, D, C-live)</h3>
          <ChannelConnectionCreateForm
            manage={canManageConnections}
            busy={view.busy}
            onSubmit={(input) => controller.createConnection(input)}
          />
          <ul>
            {view.connections.list.items.map((conn) => (
              <li key={conn.id}>
                <button disabled={view.busy} onClick={() => { void controller.selectConnection(conn.id); }}>
                  {conn.provider} · {conn.externalConnectionId} ({conn.environment}, {conn.state})
                </button>
              </li>
            ))}
          </ul>
          {selectedDetail === null ? null : (
            <ChannelConnectionDetailPanel
              key={selectedDetail.detail.id}
              access={access}
              detailSnapshot={selectedDetail}
              catalog={view.catalog?.catalog ?? null}
              busy={view.busy}
              onRevise={(input) => controller.reviseConfiguration(selectedDetail.detail.id, input)}
              onRequestChecks={(kinds) => { void controller.requestCheckRuns(selectedDetail.detail.id, kinds); }}
              onRecordEvidence={(input) => controller.recordCapabilityEvidence(selectedDetail.detail.id, input)}
              onOpenRevokeEvidence={(evidenceId) => { controller.openRevokeEvidenceModal(evidenceId); }}
              onStartLive={(input) => controller.startLiveAcceptance(selectedDetail.detail.id, input)}
              onOpenAbortLiveRun={(runId) => { controller.openAbortLiveRunModal(runId); }}
              onOpenRevokeLiveAcceptance={(acceptanceId) => { controller.openRevokeLiveAcceptanceModal(acceptanceId); }}
              onOpenMaintenance={(mode) => { controller.openMaintenanceModal(selectedDetail.detail.id, mode); }}
              onOpenConnectionState={(mode) => { controller.openConnectionStateModal(selectedDetail.detail.id, mode); }}
            />
          )}
        </section>
      ) : null}

      {canReadOptions && view.policy !== null ? (
        <ChannelPolicySection
          access={access}
          policySnapshot={view.policy}
          busy={view.busy}
          onSubmit={(input) => { void controller.updatePolicy(input); }}
        />
      ) : null}

      {view.modal === null ? null : (
        <CustomerChannelsModalDialog
          key={modalKey(view.modal)}
          modal={view.modal}
          busy={view.busy}
          serverError={view.modalError}
          onCancel={() => { controller.closeModal(); }}
          onConfirm={(payload) => { void controller.confirmModal(payload); }}
        />
      )}
    </section>
  );
}
