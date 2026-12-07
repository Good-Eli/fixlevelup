'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import InstallBanner from '../install-banner';
import {
  PreliminaryPhoneError,
  readPreliminaryStatus,
  readVerifySession,
  type PreliminaryStatusState,
  type VerifySessionSnapshot,
} from './client';

function formatRemainingTime(ms: number): string {
  if (ms <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function statusLabel(state: PreliminaryStatusState): string {
  switch (state) {
    case 'OPEN':
      return 'Ожидает звонка менеджеру';
    case 'CONSUMED':
      return 'Номер и заявка подтверждены менеджером';
    case 'EXPIRED':
      return 'Срок действия кода истёк';
    case 'CANCELLED':
      return 'Обращение отменено';
  }
}

export default function ClientVerifyPhonePage() {
  const [snapshot, setSnapshot] = useState<VerifySessionSnapshot | null>(null);
  const [status, setStatus] = useState<PreliminaryStatusState>('OPEN');
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    const loaded = readVerifySession();
    if (!loaded) {
      return;
    }
    setSnapshot(loaded);
    const expiresMs = Date.parse(loaded.expiresAt);
    setRemainingMs(Math.max(0, expiresMs - Date.now()));
  }, []);

  const pollStatus = useCallback(async (current: VerifySessionSnapshot, signal?: AbortSignal) => {
    if (pending.current) {
      return;
    }
    pending.current = true;
    setChecking(true);
    try {
      const result = await readPreliminaryStatus(current, signal);
      if (signal?.aborted) {
        return;
      }
      setErrorMessage(null);
      setSessionUnavailable(false);
      setStatus(result.state);
      if (result.expiresAt !== current.expiresAt) {
        setSnapshot({ ...current, expiresAt: result.expiresAt });
      }
    } catch (error) {
      if (!signal?.aborted) {
        const sessionExpired = error instanceof PreliminaryPhoneError && [401, 403, 404].includes(error.status);
        setSessionUnavailable(sessionExpired);
        setErrorMessage(sessionExpired
          ? 'Сессия подтверждения не найдена или устарела.'
          : 'Не удалось проверить статус. Повторите попытку, когда появится связь.');
      }
    } finally {
      pending.current = false;
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!snapshot) {
      return;
    }
    const expiresMs = Date.parse(snapshot.expiresAt);
    const tick = window.setInterval(() => {
      const left = Math.max(0, expiresMs - Date.now());
      setRemainingMs(left);
    }, 1000);
    return () => {
      window.clearInterval(tick);
    };
  }, [snapshot]);

  useEffect(() => {
    if (!snapshot || status !== 'OPEN' || sessionUnavailable) {
      return;
    }
    const controller = new AbortController();
    void pollStatus(snapshot, controller.signal);
    const poller = window.setInterval(() => {
      void pollStatus(snapshot, controller.signal);
    }, 5000);
    return () => {
      controller.abort();
      window.clearInterval(poller);
    };
  }, [snapshot, status, sessionUnavailable, pollStatus]);

  const codeActive = status === 'OPEN' && remainingMs !== 0 && !sessionUnavailable;

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Подтверждение номера (0 ₽)</p>
        <h1>Подтверждение звонком менеджеру</h1>
      </header>

      {errorMessage && (
        <p className="notice" role="alert">
          {errorMessage}
        </p>
      )}

      <section className="panel" aria-labelledby="voice-code-heading">
        <h2 id="voice-code-heading">Короткий голосовой код (А1.2)</h2>
        <p>
          Позвоните с номера, который указываете для связи, и назовите код менеджеру. Звонок подтверждает номер без платных SMS.
        </p>

        {snapshot ? (
          <div>
            {codeActive && <p>
              Ваш проверочный код:{' '}
              <strong data-testid="voice-code" style={{ fontSize: '1.6rem', letterSpacing: '0.12em' }}>
                {snapshot.code}
              </strong>
            </p>}
            <p data-testid="ttl-countdown">
              Осталось времени: <strong>{remainingMs === null ? '—' : formatRemainingTime(remainingMs)}</strong>
            </p>
            <p>
              Статус: <strong>{statusLabel(status === 'OPEN' && remainingMs === 0 ? 'EXPIRED' : status)}</strong>
            </p>
            <div className="actions">
              {codeActive && <a
                data-testid="call-manager-link"
                href={`tel:${snapshot.serviceNumber}`}
                style={{
                  display: 'inline-block',
                  padding: '0.45rem 0.85rem',
                  border: '1px solid #20675f',
                  borderRadius: '0.25rem',
                  background: '#155e56',
                  color: '#ffffff',
                  textDecoration: 'none',
                }}
              >
                Позвонить менеджеру ({snapshot.serviceNumber})
              </a>}
              <button
                type="button"
                disabled={checking}
                onClick={() => {
                  void pollStatus(snapshot);
                }}
              >
                {checking ? 'Проверка…' : 'Проверить статус'}
              </button>
            </div>
          </div>
        ) : (
          <div>
            <p>
              Проверочный код формата А1.2 (например, <code>A123</code>) появится здесь сразу после отправки черновика заявки без телефона.
            </p>
            <p data-testid="ttl-countdown">
              Срок действия кода отображается с обратным отсчётом.
            </p>
          </div>
        )}
      </section>

      <InstallBanner />

      <nav aria-label="Навигация клиента">
        <Link href="/client" prefetch={false}>
          Открыть Сервисную книжку
        </Link>
      </nav>
    </main>
  );
}
