'use client';

import { useEffect, useState } from 'react';
import type { SubmitEvent } from 'react';
import Link from 'next/link';
import {
  createStaffClient,
  StaffApiError,
  staffErrorMessage,
  type StaffIdentityView,
} from '../lib/staff-client';

export default function StaffPasswordChangePage() {
  const [identity, setIdentity] = useState<StaffIdentityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly role: 'status' | 'alert'; readonly message: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const client = createStaffClient({ signal: controller.signal });
    void client
      .me(controller.signal)
      .then((me) => {
        if (!controller.signal.aborted) {
          setIdentity(me);
          setLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof StaffApiError && error.status === 401) {
          window.location.replace('/staff/login');
          return;
        }
        setFeedback({ role: 'alert', message: staffErrorMessage(error) });
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, []);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !identity) {
      return;
    }
    if (newPassword !== confirmPassword) {
      setFeedback({ role: 'alert', message: 'Новый пароль и подтверждение не совпадают.' });
      return;
    }
    const authVersion = identity.authVersion;
    if (authVersion === undefined) {
      setFeedback({ role: 'alert', message: 'Не определена версия учётных данных. Обновите страницу.' });
      return;
    }

    setBusy(true);
    setFeedback(null);
    const client = createStaffClient();
    void client
      .changePassword(identity.csrfToken, authVersion, currentPassword, newPassword)
      .then(() => {
        setFeedback({ role: 'status', message: 'Пароль обновлён. Переход в рабочее место…' });
        window.location.assign('/staff');
      })
      .catch((error: unknown) => {
        if (error instanceof StaffApiError && error.status === 401) {
          window.location.replace('/staff/login');
          return;
        }
        setFeedback({ role: 'alert', message: staffErrorMessage(error) });
        setBusy(false);
      });
  }

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Безопасность</p>
        <h1>Смена пароля сотрудника</h1>
      </header>

      {loading && (
        <section className="panel" aria-busy="true">
          <p role="status">Загрузка профиля сессии…</p>
        </section>
      )}

      {identity?.mustChangePassword && (
        <p className="notice" role="status">
          Администратор выдал временный пароль. Задайте постоянный пароль для продолжения работы.
        </p>
      )}

      {feedback && (
        <p className="notice" role={feedback.role}>
          {feedback.message}
        </p>
      )}

      <section className="panel" aria-labelledby="password-change-heading">
        <h2 id="password-change-heading">Новый пароль</h2>
        <form onSubmit={handleSubmit}>
          <label htmlFor="current-password">
            Текущий пароль
            <input
              id="current-password"
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
              }}
            />
          </label>

          <label htmlFor="new-password">
            Новый пароль
            <input
              id="new-password"
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
              value={newPassword}
              onChange={(e) => {
                setNewPassword(e.target.value);
              }}
            />
          </label>

          <label htmlFor="confirm-password">
            Подтверждение нового пароля
            <input
              id="confirm-password"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
              }}
            />
          </label>

          <button type="submit" disabled={busy || loading || !identity}>
            {busy ? 'Сохранение…' : 'Сохранить новый пароль'}
          </button>
        </form>
      </section>

      <nav aria-label="Навигация">
        <Link href="/staff" prefetch={false}>
          Назад в рабочее место
        </Link>
      </nav>
    </main>
  );
}
