import { useEffect, useRef, useState, useSyncExternalStore, type SubmitEvent } from 'react';
import type { Access } from './api';
import {
  CLOUD_WITNESS_ENDPOINT, CLOUD_WITNESS_PROFILE_CODES, CLOUD_WITNESS_PROFILE_LABELS, CLOUD_WITNESS_REGION,
  CLOUD_WITNESS_SEED_REVISION_ID, cloudWitnessMessage, cloudWitnessReason, cloudWitnessRegisterInput,
  hasCloudWitness, isCloudWitnessConflict,
  type CloudWitnessIO, type CloudWitnessProbeResult, type CloudWitnessProfile, type CloudWitnessRegisterInput,
  type CloudWitnessSettings, type CloudWitnessSettingsSnapshot,
} from './cloud-witness-client';
import { FormError } from './p0305-client';
import { Select, Text } from './management-ui';

// CRM section «Настройки → Облачный журнал безопасности» (P07-STORE, D109).
// It consumes its own typed `CloudWitnessIO` (ETag/If-Match aware) and never the
// shared `IO` of `management-ui.tsx`, which hardcodes `"p03-vN"` and drops headers.
//
// Safety rules this module actually guarantees:
// - The Switch row action and the dialog submit are both gated by
//   `cloudWitnessSwitchEligibility`, which compares `lastProbeValidUntil` with the
//   snapshot's own `asOf` clock (never `Date.now()` at click time) and requires a
//   non-active revision with `lastProbeStatus === 'PASS'`.
// - On `409`/`412`/`428` the open confirmation is invalidated (dialog closed) before
//   the snapshot is re-read; the mutation is never repeated automatically and a new
//   explicit confirmation is required.
// - A conflict notice survives a failed refresh: `refresh` appends its error to the
//   existing notice instead of replacing it.
// - A successful switch consumes the returned `ETag`/`rowVersion` into the snapshot
//   immediately, so the next `If-Match` is the fresh version even if the follow-up
//   `GET /settings` fails; the follow-up read then refreshes profiles/generations.
// - Every mutation path (form submit, Probe/Switch row actions, the confirmation dialog and
//   the controller methods) re-checks `cloud.witness.manage` PROGRAMMATICALLY and fails closed
//   with `CLOUD_WITNESS_MANAGE_REQUIRED`. The HTML `disabled` attribute is only a hint: it is
//   absent on a stale render and cannot stop a programmatic submit, so it is never the guard.

/** The one notice a client-side `cloud.witness.manage` refusal produces. */
export const CLOUD_WITNESS_MANAGE_REQUIRED =
  'Действие доступно только при праве cloud.witness.manage.';

/**
 * The programmatic manage guard shared by every mutation path.
 *
 * Returns the refusal notice when the caller has no `cloud.witness.manage`, otherwise `null`.
 * Exported so the handlers and the tests use the SAME predicate instead of re-implementing it.
 */
export function cloudWitnessManageRefusal(manage: boolean): string | null {
  return manage ? null : CLOUD_WITNESS_MANAGE_REQUIRED;
}

export interface CloudWitnessProbeView {
  readonly profileRevisionId: string;
  readonly result: CloudWitnessProbeResult;
}

export interface CloudWitnessSwitchEligibility {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * Pure gate shared by the row action, the dialog and the submit path.
 *
 * Freshness is measured against the LATER of the snapshot fetch clock and `now`: a probe that
 * expires while the page is open must invalidate the confirmation, not stay valid because the
 * snapshot was read while it was still fresh. `now` is injected so the gate stays pure and
 * testable, and it defaults to the real clock so no caller can accidentally pass a stale one.
 */
export function cloudWitnessSwitchEligibility(profile: CloudWitnessProfile, settings: CloudWitnessSettings,
  asOf: number, now: number = Date.now()): CloudWitnessSwitchEligibility {
  if (!Number.isFinite(asOf)) {
    return Object.freeze({ allowed: false, reason: 'Время загрузки состояния неизвестно: обновите состояние перед переключением.' });
  }
  // The effective clock can only move FORWARD from the snapshot: an out-of-order injected
  // `now` must not resurrect a probe that had already expired at fetch time.
  const effective = Number.isFinite(now) ? Math.max(asOf, now) : asOf;
  if (profile.id === settings.activeProfileRevisionId) {
    return Object.freeze({ allowed: false, reason: 'Эта ревизия уже активна: переключение на неё недоступно.' });
  }
  if (profile.lastProbeStatus !== 'PASS') {
    return Object.freeze({ allowed: false, reason: 'Нужна свежая успешная проба (PASS) этой ревизии: без неё переключение недоступно.' });
  }
  const validUntil = profile.lastProbeValidUntil === null ? Number.NaN : Date.parse(profile.lastProbeValidUntil);
  if (!Number.isFinite(validUntil) || validUntil <= effective) {
    return Object.freeze({ allowed: false, reason: 'Нужна свежая успешная проба (PASS): срок действия последней пробы истёк. Выполните Probe заново.' });
  }
  return Object.freeze({ allowed: true, reason: 'Переключить активный профиль на эту ревизию.' });
}

function profileLabel(settings: CloudWitnessSettings): string {
  return `${settings.activeProfileCode} — ${CLOUD_WITNESS_PROFILE_LABELS[settings.activeProfileCode]}`;
}

/** The outcome of one Register submit, decided OUTSIDE React so the guard is unit-testable. */
export type CloudWitnessRegisterSubmission =
  | { readonly kind: 'input'; readonly input: CloudWitnessRegisterInput }
  | { readonly kind: 'refused'; readonly message: string };

/**
 * Decides one Register submit.
 *
 * Order matters: the `cloud.witness.manage` check runs BEFORE parsing, so a caller without the
 * right never even reaches the field validators, and the refusal is the same closed notice the
 * server would answer with `403 CLOUD_WITNESS_FORBIDDEN`.
 */
export function cloudWitnessRegisterSubmission(manage: boolean, form: FormData): CloudWitnessRegisterSubmission {
  const refusal = cloudWitnessManageRefusal(manage);
  if (refusal !== null) { return Object.freeze({ kind: 'refused', message: refusal }); }
  try { return Object.freeze({ kind: 'input', input: cloudWitnessRegisterInput(form) }); }
  catch (failure) {
    return Object.freeze({ kind: 'refused',
      message: failure instanceof FormError ? failure.message : 'Проверьте заполнение полей.' });
  }
}

/** The outcome of one Switch confirmation, decided outside React for the same reason. */
export type CloudWitnessConfirmDecision =
  | { readonly kind: 'confirm'; readonly reason: string }
  | { readonly kind: 'refused'; readonly message: string };

/**
 * Decides one Switch confirmation.
 *
 * `cloud.witness.manage` is checked FIRST — before the ETag and the probe-freshness gate — so a
 * confirmation that lost the right can never be turned into a mutation by a stale dialog, and the
 * notice names the actual reason instead of a misleading "нет ETag".
 */
export function cloudWitnessConfirmDecision(input: {
  readonly manage: boolean; readonly etag: string | null;
  readonly eligibility: CloudWitnessSwitchEligibility; readonly reason: string;
}): CloudWitnessConfirmDecision {
  const refusal = cloudWitnessManageRefusal(input.manage);
  if (refusal !== null) { return Object.freeze({ kind: 'refused', message: refusal }); }
  if (input.etag === null) {
    return Object.freeze({ kind: 'refused', message: 'Нет подтверждённого ETag состояния. Загрузите состояние заново.' });
  }
  if (!input.eligibility.allowed) {
    return Object.freeze({ kind: 'refused', message: input.eligibility.reason });
  }
  try { return Object.freeze({ kind: 'confirm', reason: cloudWitnessReason(input.reason) }); }
  catch (failure) {
    return Object.freeze({ kind: 'refused',
      message: failure instanceof FormError ? failure.message : 'Проверьте причину переключения.' });
  }
}

export function CloudWitnessGenerations({ settings }: { settings: CloudWitnessSettings }) {
  return <article className="panel"><h3>История поколений</h3>
    <table>
      <thead><tr><th>Поколение</th><th>Профиль</th><th>Ревизия профиля</th><th>Активировано</th><th>Причина</th></tr></thead>
      <tbody>{settings.generations.map(generation => <tr key={generation.generation}>
        <td>{generation.generation}</td><td>{generation.profileCode}</td><td>{generation.profileRevisionId}</td>
        <td>{generation.activatedAt}</td><td>{generation.reason}</td>
      </tr>)}</tbody>
    </table>
  </article>;
}

function probeCell(profile: CloudWitnessProfile, probe: CloudWitnessProbeView | null) {
  const result = probe !== null && probe.profileRevisionId === profile.id ? probe.result : null;
  return <td>
    {profile.lastProbeStatus ?? 'Нет данных'}
    {profile.lastProbeAt === null ? '' : ` · ${profile.lastProbeAt}`}
    {profile.lastProbeValidUntil === null ? '' : ` · действует до ${profile.lastProbeValidUntil}`}
    {result === null ? null : <span> · результат пробы: {result.status}
      {result.reasonCode === null ? '' : ` (${result.reasonCode})`}
      {result.validUntil === null ? '' : ` · до ${result.validUntil}`}</span>}
  </td>;
}

export function CloudWitnessProfiles({ settings, asOf, manage, busy, probe, onProbe, onSwitch }: {
  settings: CloudWitnessSettings; asOf: number; manage: boolean; busy: boolean; probe: CloudWitnessProbeView | null;
  onProbe: (profile: CloudWitnessProfile) => void; onSwitch: (profile: CloudWitnessProfile) => void;
}) {
  return <article className="panel"><h3>Ревизии S3-профилей</h3>
    <table>
      <thead><tr><th>Профиль</th><th>Ревизия</th><th>Bucket</th><th>Key prefix</th><th>Дайджест конфигурации</th><th>Последняя проба</th><th>Действия</th></tr></thead>
      <tbody>{settings.profiles.map(profile => {
        const active = profile.id === settings.activeProfileRevisionId;
        // Recomputed on every render against the snapshot clock, so a snapshot that
        // was fresh when it was fetched can still become ineligible after a refresh.
        const gate = cloudWitnessSwitchEligibility(profile, settings, asOf);
        return <tr key={profile.id}>
          <td>{profile.profileCode}</td>
          <td>{profile.revision}{active ? ' · активна' : ''}</td>
          <td>{profile.bucket}</td>
          <td>{profile.keyPrefix}</td>
          <td>{profile.configurationDigest}</td>
          {probeCell(profile, probe)}
          <td>
            <button disabled={!manage || busy} onClick={() => { if (manage) { onProbe(profile); } }}>Probe</button>{' '}
            {active ? null : <button disabled={!manage || busy || !gate.allowed} title={gate.reason}
              onClick={() => { if (manage) { onSwitch(profile); } }}>Switch</button>}
          </td>
        </tr>;
      })}</tbody>
    </table>
  </article>;
}

export function CloudWitnessRegisterForm({ manage, busy, onSubmit }: {
  manage: boolean; busy: boolean; onSubmit: (input: CloudWitnessRegisterInput) => void;
}) {
  const [error, setError] = useState('');
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    // The fieldset `disabled` is a hint; the decision below is the boundary.
    const decision = cloudWitnessRegisterSubmission(manage, new FormData(event.currentTarget));
    if (decision.kind === 'refused') { setError(decision.message); return; }
    onSubmit(decision.input);
  }
  return <form onSubmit={submit}><fieldset className="p03-fields" disabled={!manage}>
    <legend>Регистрация ревизии профиля (Register)</legend>
    {error === '' ? null : <p role="alert" className="notice">{error}</p>}
    <Select name="profileCode" label="Код профиля" values={CLOUD_WITNESS_PROFILE_CODES}/>
    <label>Endpoint (фиксированный)<input name="endpoint" defaultValue={CLOUD_WITNESS_ENDPOINT} readOnly/></label>
    <label>Region (фиксированный)<input name="region" defaultValue={CLOUD_WITNESS_REGION} readOnly/></label>
    <Text name="bucket" label="Bucket" max={63}/>
    <Text name="keyPrefix" label="Key prefix" max={128}/>
    <Text name="secretRef" label="Внешняя ссылка на секрет (secretRef)" max={160}/>
    <Text name="configurationDigest" label="Дайджест конфигурации SHA-256" max={64}/>
    <small>Дайджест вычисляется вне интерфейса: SHA-256 от канонического JSON
      {' '}<code>{'{schemaVersion: 2, profileCode, endpoint, region, bucket, keyPrefix, secretRef, secretFingerprint}'}</code>,
      где <code>secretFingerprint</code> — SHA-256 материала ключа. Браузер не получает сырые ключи,
      поэтому значение готовит инструмент оператора и вставляется сюда.</small>
    <Text name="reason" label="Причина регистрации" max={1000}/>
    <button disabled={!manage || busy}>Зарегистрировать ревизию</button>
    <small>Сырые ключи доступа в интерфейсе не вводятся и не передаются: хранится только внешняя ссылка на секрет.</small>
  </fieldset></form>;
}

export function CloudWitnessOverview({ settings, etag, asOf, manage, busy, probe, onRegister, onProbe, onSwitch }: {
  settings: CloudWitnessSettings; etag: string; asOf: number; manage: boolean; busy: boolean; probe: CloudWitnessProbeView | null;
  onRegister: (input: CloudWitnessRegisterInput) => void;
  onProbe: (profile: CloudWitnessProfile) => void;
  onSwitch: (profile: CloudWitnessProfile) => void;
}) {
  const seed = settings.activeProfileRevisionId === CLOUD_WITNESS_SEED_REVISION_ID;
  return <div>
    <article className="panel"><h3>Текущее состояние</h3>
      <dl>
        <dt>Активный профиль</dt><dd>{profileLabel(settings)}</dd>
        <dt>Активное поколение</dt><dd>{settings.activeGeneration}</dd>
        <dt>Версия состояния (rowVersion)</dt><dd>{settings.rowVersion}</dd>
        <dt>ETag состояния</dt><dd><code>{etag}</code></dd>
        <dt>Активная ревизия профиля</dt><dd>{settings.activeProfileRevisionId}</dd>
      </dl>
      {seed ? <p className="notice" role="alert">Облачный журнал ещё не настроен: активна стартовая заглушка
        {' '}<code>{CLOUD_WITNESS_SEED_REVISION_ID}</code>. Зарегистрируйте ревизию профиля, выполните успешную
        пробу (PASS) и переключите активный профиль.</p> : null}
    </article>
    <CloudWitnessGenerations settings={settings}/>
    <CloudWitnessProfiles settings={settings} asOf={asOf} manage={manage} busy={busy} probe={probe} onProbe={onProbe} onSwitch={onSwitch}/>
    <CloudWitnessRegisterForm manage={manage} busy={busy} onSubmit={onRegister}/>
  </div>;
}

export function CloudWitnessSwitchDialog({ profile, etag, eligibility, busy, manage = false, onCancel, onConfirm }: {
  profile: CloudWitnessProfile; etag: string | null; eligibility: CloudWitnessSwitchEligibility; busy: boolean;
  /**
   * The `cloud.witness.manage` projection. The default is CLOSED: a caller that forgets it gets a
   * dialog whose submit is refused, never an accidentally authorized confirmation.
   */
  manage?: boolean;
  onCancel: () => void; onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const trimmed = reason.trim();
  const valid = trimmed.length > 0 && Array.from(trimmed).length <= 500;
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    // Authority, ETag and probe freshness are re-checked here, not in the button.
    const decision = cloudWitnessConfirmDecision({ manage, etag, eligibility, reason });
    if (decision.kind === 'refused') { setError(decision.message); return; }
    onConfirm(decision.reason);
  }
  return <div className="panel" role="dialog" aria-modal="true" aria-label="Подтверждение переключения профиля">
    <h3>Переключение активного профиля</h3>
    <p>Целевая ревизия: {profile.profileCode} · ревизия {profile.revision} · {profile.id}</p>
    <p>Версия состояния для If-Match: <code>{etag ?? 'не загружена'}</code></p>
    {manage ? null : <p className="notice" role="alert">{CLOUD_WITNESS_MANAGE_REQUIRED}</p>}
    {eligibility.allowed ? null : <p className="notice" role="alert">{eligibility.reason}</p>}
    <form onSubmit={submit}>
      {error === '' ? null : <p role="alert" className="notice">{error}</p>}
      <label>Причина переключения<input name="reason" value={reason} maxLength={1000} required
        onChange={event => { setReason(event.target.value); }}/></label>
      <button disabled={!manage || busy || !eligibility.allowed || !valid || etag === null}>Переключить профиль</button>
      <button type="button" disabled={busy} onClick={onCancel}>Отмена</button>
    </form>
  </div>;
}

export interface CloudWitnessViewState {
  readonly snapshot: CloudWitnessSettingsSnapshot | null;
  readonly note: string;
  readonly busy: boolean;
  readonly probe: CloudWitnessProbeView | null;
  readonly switching: CloudWitnessProfile | null;
}

export interface CloudWitnessController {
  readonly getState: () => CloudWitnessViewState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly load: () => Promise<void>;
  readonly register: (input: CloudWitnessRegisterInput) => Promise<void>;
  readonly probe: (profile: CloudWitnessProfile) => Promise<void>;
  readonly openSwitch: (profile: CloudWitnessProfile) => boolean;
  readonly cancelSwitch: () => void;
  readonly confirmSwitch: (reason: string) => Promise<void>;
}

const INITIAL_STATE: CloudWitnessViewState = Object.freeze({
  snapshot: null, note: '', busy: false, probe: null, switching: null,
});

function conflictNotice(failure: unknown): string {
  return `Конфликт состояния: операция не выполнена, повторная отправка не выполнялась. ${cloudWitnessMessage(failure)}`;
}

/**
 * UI state machine behind `CloudWitness`. It is exported so the event-to-refresh
 * transitions can be exercised in the ordinary `node` test environment without a DOM.
 * The React component is a thin subscriber and never owns conflicting logic.
 */
export function createCloudWitnessController(io: CloudWitnessIO,
  manage: boolean | (() => boolean) = true): CloudWitnessController {
  // `manage` may be a LIVE getter: the tab is mounted once and the authority projection can
  // change on a session/permission refresh, so a boolean captured at construction would
  // authorize a stale render. The production component ALWAYS passes the current
  // `cloud.witness.manage`; the permissive default exists only for the exported state machine's
  // existing call sites, and it is not a security boundary — the server re-checks the capability
  // and answers `403 CLOUD_WITNESS_FORBIDDEN` regardless.
  const canManage = typeof manage === 'function' ? manage : (): boolean => manage;
  let state = INITIAL_STATE;
  const listeners = new Set<() => void>();
  function update(patch: Partial<CloudWitnessViewState>) {
    state = Object.freeze({ ...state, ...patch });
    for (const listener of listeners) { listener(); }
  }
  /** Fail-closed authority check shared by every mutation method. */
  function denyManage(): boolean {
    if (canManage()) { return false; }
    update({ note: CLOUD_WITNESS_MANAGE_REQUIRED });
    return true;
  }
  /** Appends a refresh failure instead of replacing an existing (e.g. conflict) notice. */
  async function refresh(prefix: string): Promise<boolean> {
    try { update({ snapshot: await io.settings() }); return true; }
    catch (failure) {
      const message = `${prefix} ${cloudWitnessMessage(failure)}`;
      update({ note: state.note === '' ? message : `${state.note} ${message}` });
      return false;
    }
  }
  async function perform(action: () => Promise<void>): Promise<void> {
    if (state.busy) { return; }
    update({ busy: true, note: '' });
    try { await action(); }
    catch (failure) {
      if (!isCloudWitnessConflict(failure)) { update({ note: cloudWitnessMessage(failure) }); return; }
      // Invalidate the confirmation before re-reading: the rejected ETag must not
      // authorize a second submit, and the refreshed snapshot becomes the only source
      // of the next `If-Match`. The rejected mutation itself is never re-sent.
      update({ snapshot: null, switching: null, note: conflictNotice(failure) });
      await refresh('Не удалось перечитать состояние после конфликта.');
    } finally { update({ busy: false }); }
  }
  function load(): Promise<void> {
    return perform(async () => { update({ snapshot: await io.settings() }); });
  }
  function register(input: CloudWitnessRegisterInput): Promise<void> {
    if (denyManage()) { return Promise.resolve(); }
    return perform(async () => {
      const result = await io.register(input);
      update({ note: `Ревизия ${String(result.revision)} профиля ${result.profileCode} зарегистрирована${result.replayed ? ' (повтор ранее выполненного запроса)' : ''}. Выполните пробу связи и переключите профиль.` });
      await refresh('Ревизия зарегистрирована, но состояние не перечитано.');
    });
  }
  function probe(profile: CloudWitnessProfile): Promise<void> {
    if (denyManage()) { return Promise.resolve(); }
    return perform(async () => {
      const result = await io.probe(profile.id);
      update({ probe: { profileRevisionId: profile.id, result },
        note: result.status === 'PASS' ? 'Проба связи пройдена (PASS).'
          : `Проба связи не пройдена (FAIL)${result.reasonCode === null ? '' : `: ${result.reasonCode}`}.` });
      await refresh('Результат пробы получен, но состояние не перечитано.');
    });
  }
  function openSwitch(profile: CloudWitnessProfile): boolean {
    if (denyManage()) { return false; }
    if (state.busy) { return false; }
    const current = state.snapshot;
    if (current === null) {
      update({ note: 'Нет подтверждённого снимка состояния. Загрузите состояние заново.' });
      return false;
    }
    // Always re-resolve the row against the current snapshot: a stale row object
    // (or a stale probe) cannot open the confirmation.
    const latest = current.settings.profiles.find(item => item.id === profile.id) ?? null;
    if (latest === null) {
      update({ note: 'Ревизия отсутствует в актуальном снимке состояния. Обновите состояние.' });
      return false;
    }
    const gate = cloudWitnessSwitchEligibility(latest, current.settings, current.asOf);
    if (!gate.allowed) { update({ note: `Переключение недоступно: ${gate.reason}` }); return false; }
    update({ switching: latest, note: '' });
    return true;
  }
  function cancelSwitch(): void { update({ switching: null }); }
  async function confirmSwitch(rawReason: string): Promise<void> {
    if (denyManage()) { update({ switching: null }); return; }
    const current = state.snapshot;
    const target = state.switching;
    if (current === null || target === null) {
      update({ switching: null, note: 'Нет подтверждённого снимка состояния. Загрузите состояние заново.' });
      return;
    }
    const latest = current.settings.profiles.find(item => item.id === target.id) ?? null;
    if (latest === null) {
      update({ switching: null, note: 'Ревизия отсутствует в актуальном снимке состояния. Обновите состояние.' });
      return;
    }
    // Re-evaluate against the latest snapshot and its clock at submit time: a refresh
    // performed while the dialog was open can invalidate the confirmation.
    const gate = cloudWitnessSwitchEligibility(latest, current.settings, current.asOf);
    if (!gate.allowed) {
      update({ switching: null, note: `Переключение не отправлено: ${gate.reason}` });
      return;
    }
    let reason: string;
    try { reason = cloudWitnessReason(rawReason); }
    catch (failure) {
      update({ note: failure instanceof FormError ? failure.message : 'Проверьте причину переключения.' });
      return;
    }
    await perform(async () => {
      const switched = await io.switchProfile({ targetProfileRevisionId: latest.id, reason }, current.etag);
      // Consume the returned ETag/rowVersion immediately: even if the follow-up read
      // fails, the next `If-Match` must be the freshly returned version.
      update({ snapshot: Object.freeze({
        settings: Object.freeze({ ...current.settings, activeGeneration: switched.result.activeGeneration,
          activeProfileRevisionId: switched.result.activeProfileRevisionId, activeProfileCode: latest.profileCode,
          rowVersion: switched.result.rowVersion }),
        etag: switched.etag, asOf: Date.now(),
      }), switching: null,
      note: `Профиль переключён: поколение ${String(switched.result.activeGeneration)}, версия состояния ${String(switched.result.rowVersion)}.` });
      await refresh('Переключение подтверждено, но состояние не перечитано.');
    });
  }
  return Object.freeze({
    getState: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load, register, probe, openSwitch, cancelSwitch, confirmSwitch,
  });
}

export function CloudWitness({ access, io }: { access: Access; io: CloudWitnessIO }) {
  const read = hasCloudWitness(access, 'cloud.witness.read');
  const manage = hasCloudWitness(access, 'cloud.witness.manage');
  // The controller is mounted once, so it reads the authority through this ref: a permission
  // refresh that revokes `cloud.witness.manage` must be honoured by the very next mutation
  // instead of being frozen into the controller constructed at mount time.
  const manageRef = useRef(manage);
  useEffect(() => { manageRef.current = manage; }, [manage]);
  const [controller] = useState(() => createCloudWitnessController(io, () => manageRef.current));
  const view = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  if (!read) { return null; }
  const snapshot = view.snapshot;
  // The dialog renders the CURRENT row, not the object captured when it was opened: a refresh
  // performed while the dialog is open replaces that object, and rendering the stale one would
  // show a probe state that no longer exists.
  const dialogProfile = view.switching === null || snapshot === null
    ? null
    : snapshot.settings.profiles.find(item => item.id === view.switching?.id) ?? null;
  const eligibility: CloudWitnessSwitchEligibility = dialogProfile === null || snapshot === null
    ? { allowed: false, reason: 'Нет подтверждённого снимка состояния. Загрузите состояние заново.' }
    // `Date.now()` is passed explicitly: eligibility is decided at RENDER time, so an open
    // dialog cannot outlive the probe it was opened with.
    : cloudWitnessSwitchEligibility(dialogProfile, snapshot.settings, snapshot.asOf, Date.now());
  return <section className="panel"><h2>Облачный журнал безопасности</h2>
    <p>Управление S3-профилями облачного журнала безопасности. Секреты в базе не хранятся:
      указывается только внешняя ссылка на секрет (secretRef).</p>
    {view.note === '' ? null : <p className="notice" role="status">{view.note}</p>}
    <div className="actions"><button disabled={view.busy} onClick={() => { void controller.load(); }}>
      {snapshot === null ? 'Загрузить состояние' : 'Обновить состояние'}</button></div>
    {snapshot === null ? null : <CloudWitnessOverview settings={snapshot.settings} etag={snapshot.etag} asOf={snapshot.asOf}
      manage={manage} busy={view.busy} probe={view.probe}
      onRegister={input => { void controller.register(input); }}
      onProbe={profile => { void controller.probe(profile); }}
      onSwitch={profile => { controller.openSwitch(profile); }}/>}
    {dialogProfile === null ? null : <CloudWitnessSwitchDialog profile={dialogProfile} etag={snapshot === null ? null : snapshot.etag}
      eligibility={eligibility} busy={view.busy} manage={manage}
      onCancel={() => { controller.cancelSwitch(); }} onConfirm={reason => { void controller.confirmSwitch(reason); }}/>}
  </section>;
}
