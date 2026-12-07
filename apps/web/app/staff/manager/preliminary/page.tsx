'use client';

import { useEffect, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import Link from 'next/link';
import {
  cancelPreliminary,
  listPreliminary,
  matchPreliminary,
  PRELIMINARY_CANCEL_REASONS,
  preliminaryCancelReasonLabels,
  PreliminaryError,
  redeemPreliminary,
  type IntakeReceipt,
  type PreliminaryCancelReason,
  type PreliminaryMatch,
  type PreliminaryQueueItem,
} from '../../../crm/preliminary/client';
import { defaultDraftStore } from '../../lib/draft-store';
import { createStaffClient, StaffApiError } from '../../lib/staff-client';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VOICE_CODE_RE = /^[A-HJ-NP-Z][0-9]{3}$/;

type QueueState =
  | { readonly items: PreliminaryQueueItem[]; readonly nextCursor: string | null; readonly staffCsrf: string | null }
  | { readonly error: string }
  | null;

export default function StaffManagerPreliminaryPage() {
  const [cityId, setCityId] = useState('');
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [queueState, setQueueState] = useState<QueueState>(null);

  const [matchCode, setMatchCode] = useState('');
  const [matched, setMatched] = useState<PreliminaryMatch | null>(null);
  const [redeemName, setRedeemName] = useState('');
  const [redeemPhone, setRedeemPhone] = useState('');
  const [evidenceId, setEvidenceId] = useState('');
  const [phoneEvidenceId, setPhoneEvidenceId] = useState('');
  const [cancelReason, setCancelReason] = useState<PreliminaryCancelReason>('CLIENT_DECLINED');
  const [receipt, setReceipt] = useState<IntakeReceipt | null>(null);
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly role: 'status' | 'alert'; readonly message: string } | null>(null);

  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const client = createStaffClient({ signal: controller.signal });
    void client
      .access(controller.signal)
      .then((acc) => {
        if (controller.signal.aborted) {
          return;
        }
        if (acc.mustChangePassword) {
          window.location.replace('/staff/password-change');
          return;
        }
        if (acc.role.code === 'TECHNICIAN') {
          window.location.replace('/staff/master');
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof StaffApiError && error.status === 401) {
          window.location.replace('/staff/login');
        }
      });
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!cityId.trim()) {
      setQueueState(null);
      return;
    }
    const controller = new AbortController();
    setQueueState(null);
    void listPreliminary({ cityId: cityId.trim(), limit: 20, cursor }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setQueueState(result);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof PreliminaryError && error.status === 401) {
          void defaultDraftStore.purgeAllDrafts().finally(() => {
            window.location.replace('/staff/login');
          });
          return;
        }
        setQueueState({
          error: error instanceof PreliminaryError ? error.message : 'Не удалось загрузить очередь.',
        });
      });
    return () => {
      controller.abort();
    };
  }, [cityId, cursor, attempt]);

  useEffect(() => () => {
    activeRequest.current?.abort();
  }, []);

  const staffCsrf = queueState && 'staffCsrf' in queueState ? queueState.staffCsrf : null;
  const items = queueState && 'items' in queueState ? queueState.items : null;
  const nextCursor = queueState && 'nextCursor' in queueState ? queueState.nextCursor : null;

  async function runCommand(fn: (signal: AbortSignal) => Promise<void>) {
    if (activeRequest.current) {
      return;
    }
    const controller = new AbortController();
    activeRequest.current = controller;
    setSending(true);
    setFeedback(null);
    try {
      await fn(controller.signal);
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return;
      }
      if (error instanceof PreliminaryError && error.status === 401) {
        await defaultDraftStore.purgeAllDrafts();
        window.location.replace('/staff/login');
        return;
      }
      setFeedback({
        role: 'alert',
        message: error instanceof PreliminaryError ? error.message : 'Операция не выполнена.',
      });
    } finally {
      activeRequest.current = null;
      if (!controller.signal.aborted) {
        setSending(false);
      }
    }
  }

  function handleCitySubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const nextCity = formData.get('cityId');
    if (typeof nextCity === 'string') {
      const normalized = nextCity.trim();
      if (!UUID_RE.test(normalized)) {
        setFeedback({ role: 'alert', message: 'Укажите корректный UUID города.' });
        return;
      }
      setCursor(undefined);
      setCityId(normalized.toLowerCase());
      setAttempt((value) => value + 1);
    }
  }

  function handleMatchSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staffCsrf) {
      setFeedback({ role: 'alert', message: 'Сначала загрузите очередь города.' });
      return;
    }
    const normalizedCode = matchCode.trim().toUpperCase();
    if (!VOICE_CODE_RE.test(normalizedCode)) {
      setFeedback({ role: 'alert', message: 'Код должен соответствовать формату А1.2 (например, A123).' });
      return;
    }
    void runCommand(async (signal) => {
      const result = await matchPreliminary({ cityId, code: normalizedCode, csrf: staffCsrf }, signal);
      if (!signal.aborted) {
        setMatchCode(normalizedCode);
        setMatched(result);
        setFeedback({ role: 'status', message: `Обращение ${result.preliminaryId} найдено.` });
      }
    });
  }

  function handleRedeemSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staffCsrf || !matched) {
      return;
    }
    const evId = evidenceId.trim().toLowerCase();
    const phEvId = phoneEvidenceId.trim().toLowerCase();
    if (!UUID_RE.test(evId) || !UUID_RE.test(phEvId)) {
      setFeedback({ role: 'alert', message: 'Укажите корректные UUID подтверждений.' });
      return;
    }
    if (!redeemName.trim() || !redeemPhone.trim()) {
      setFeedback({ role: 'alert', message: 'Укажите имя и телефон клиента с АОН.' });
      return;
    }
    void runCommand(async (signal) => {
      const created = await redeemPreliminary(
        matched.preliminaryId,
        { version: matched.version, csrf: staffCsrf, key: crypto.randomUUID() },
        {
          cityId: matched.cityId,
          code: matchCode.trim().toUpperCase(),
          evidenceId: evId,
          contact: {
            mode: 'PHONE',
            name: redeemName.trim(),
            phone: redeemPhone.trim(),
            phonePermission: true,
            phoneEvidenceId: phEvId,
          },
        },
        signal,
      );
      if (!signal.aborted) {
        setReceipt(created);
        setMatched(null);
        setRedeemName('');
        setRedeemPhone('');
        setAttempt((value) => value + 1);
        setFeedback({ role: 'status', message: `Создана заявка № ${created.publicNumber}.` });
      }
    });
  }

  function handleCancel(item: PreliminaryQueueItem) {
    if (!staffCsrf) {
      return;
    }
    void runCommand(async (signal) => {
      await cancelPreliminary(
        item.preliminaryId,
        { version: item.version, csrf: staffCsrf, key: crypto.randomUUID() },
        cancelReason,
        signal,
      );
      if (!signal.aborted) {
        setAttempt((value) => value + 1);
        setFeedback({ role: 'status', message: `Обращение ${item.preliminaryId} отменено.` });
      }
    });
  }

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Очередь А1.2</p>
        <h1>Подтверждение голосовых кодов</h1>
      </header>

      <nav className="actions" aria-label="Навигация менеджера">
        <Link href="/staff/manager" prefetch={false}>
          Назад в PWA менеджера
        </Link>
        <Link href="/crm/preliminary" prefetch={false}>
          Полный экран в CRM
        </Link>
      </nav>

      {feedback && (
        <p className="notice" role={feedback.role}>
          {feedback.message}
        </p>
      )}

      {receipt && (
        <section className="panel" aria-label="Подтверждённая заявка">
          <p>
            Заявка № <Link href={`/crm/requests/${receipt.requestId}`} prefetch={false}>{receipt.publicNumber}</Link> создана.
          </p>
        </section>
      )}

      <section className="panel" aria-labelledby="pwa-city-select">
        <h2 id="pwa-city-select">Город очереди</h2>
        <form onSubmit={handleCitySubmit}>
          <label htmlFor="pwa-preliminary-city">
            ID города (UUID)
            <input
              id="pwa-preliminary-city"
              name="cityId"
              required
              defaultValue={cityId}
              placeholder="00000000-0000-4000-8000-000000000000"
            />
          </label>
          <button type="submit">Загрузить очередь</button>
        </form>
      </section>

      <section className="panel" aria-labelledby="pwa-match-heading">
        <h2 id="pwa-match-heading">Ввод голосового кода</h2>
        <form onSubmit={handleMatchSubmit}>
          <label htmlFor="pwa-voice-code-input">
            Код клиента (например, A123)
            <input
              id="pwa-voice-code-input"
              name="code"
              maxLength={4}
              required
              value={matchCode}
              onChange={(e) => {
                setMatchCode(e.target.value.toUpperCase());
              }}
            />
          </label>
          <button type="submit" disabled={sending || !staffCsrf}>
            Найти черновик
          </button>
        </form>

        {matched && (
          <form onSubmit={handleRedeemSubmit}>
            <p>
              Сервисный номер: <strong>{matched.serviceNumber}</strong> · Версия: {matched.version}
            </p>
            <label htmlFor="pwa-redeem-name">
              Имя клиента
              <input
                id="pwa-redeem-name"
                required
                value={redeemName}
                onChange={(e) => {
                  setRedeemName(e.target.value);
                }}
              />
            </label>
            <label htmlFor="pwa-redeem-phone">
              Телефон с АОН (+7…)
              <input
                id="pwa-redeem-phone"
                type="tel"
                required
                value={redeemPhone}
                onChange={(e) => {
                  setRedeemPhone(e.target.value);
                }}
              />
            </label>
            <label htmlFor="pwa-redeem-evidence">
              ID подтверждения приёма (evidenceId)
              <input
                id="pwa-redeem-evidence"
                required
                value={evidenceId}
                onChange={(e) => {
                  setEvidenceId(e.target.value);
                }}
              />
            </label>
            <label htmlFor="pwa-redeem-phone-evidence">
              ID согласия на звонок (phoneEvidenceId)
              <input
                id="pwa-redeem-phone-evidence"
                required
                value={phoneEvidenceId}
                onChange={(e) => {
                  setPhoneEvidenceId(e.target.value);
                }}
              />
            </label>
            <button type="submit" disabled={sending}>
              Подтвердить заявку
            </button>
          </form>
        )}
      </section>

      {queueState && 'error' in queueState && (
        <p className="notice" role="alert">
          {queueState.error}
        </p>
      )}

      {items && (
        <section className="panel" aria-labelledby="pwa-open-queue">
          <h2 id="pwa-open-queue">Открытые обращения ({items.length})</h2>
          <label htmlFor="pwa-cancel-reason">
            Причина отмены
            <select
              id="pwa-cancel-reason"
              value={cancelReason}
              onChange={(e) => {
                setCancelReason(e.target.value as PreliminaryCancelReason);
              }}
            >
              {PRELIMINARY_CANCEL_REASONS.map((reason) => (
                <option key={reason} value={reason}>
                  {preliminaryCancelReasonLabels[reason]}
                </option>
              ))}
            </select>
          </label>

          {items.length === 0 ? (
            <p>Открытых обращений нет.</p>
          ) : (
            <ul>
              {items.map((item) => (
                <li key={item.preliminaryId}>
                  <span>
                    {item.preliminaryId} · v{item.version}
                  </span>{' '}
                  <button
                    type="button"
                    disabled={sending || !staffCsrf}
                    onClick={() => {
                      handleCancel(item);
                    }}
                  >
                    Отменить
                  </button>
                </li>
              ))}
            </ul>
          )}

          {nextCursor && (
            <button
              type="button"
              onClick={() => {
                setCursor(nextCursor);
              }}
            >
              Следующая страница
            </button>
          )}
        </section>
      )}
    </main>
  );
}
