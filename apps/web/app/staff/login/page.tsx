'use client';

import { useEffect, useState } from 'react';
import type { SubmitEvent } from 'react';
import Link from 'next/link';
import {
  createStaffClient,
  registerStaffServiceWorker,
  staffErrorMessage,
} from '../lib/staff-client';

export default function StaffLoginPage() {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [deviceLabel, setDeviceLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    void registerStaffServiceWorker();
  }, []);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) {
      return;
    }
    const trimmedLogin = login.trim();
    if (!trimmedLogin || !password) {
      setErrorMessage('Введите логин и пароль.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    const client = createStaffClient();
    const label = deviceLabel.trim();
    void client
      .login({
        login: trimmedLogin,
        password,
        ...(label ? { deviceLabel: label } : {}),
      })
      .then((identity) => {
        if (identity.mustChangePassword) {
          window.location.assign('/staff/password-change');
          return;
        }
        if (identity.role === 'TECHNICIAN') {
          window.location.assign('/staff/master');
          return;
        }
        if (identity.role === 'MANAGER') {
          window.location.assign('/staff/manager');
          return;
        }
        window.location.assign('/staff');
      })
      .catch((error: unknown) => {
        setErrorMessage(staffErrorMessage(error));
        setBusy(false);
      });
  }

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Рабочее место</p>
        <h1>Вход сотрудника в PWA</h1>
      </header>

      <section className="panel" aria-labelledby="staff-login-heading">
        <h2 id="staff-login-heading">Авторизация устройства</h2>
        <p>
          Учётные данные выдаются администратором. После входа устройство остаётся привязанным до отзыва сессии.
        </p>

        {errorMessage && (
          <p className="notice" role="alert">
            {errorMessage}
          </p>
        )}

        <form onSubmit={handleSubmit}>
          <label htmlFor="staff-login-input">
            Логин
            <input
              id="staff-login-input"
              name="login"
              type="text"
              autoComplete="username"
              required
              value={login}
              onChange={(e) => {
                setLogin(e.target.value);
              }}
            />
          </label>

          <label htmlFor="staff-password-input">
            Пароль
            <input
              id="staff-password-input"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
              }}
            />
          </label>

          <label htmlFor="staff-device-label">
            Название устройства (необязательно, без ПДн)
            <input
              id="staff-device-label"
              name="deviceLabel"
              type="text"
              maxLength={80}
              placeholder="Например, Рабочий Android"
              value={deviceLabel}
              onChange={(e) => {
                setDeviceLabel(e.target.value);
              }}
            />
          </label>

          <button type="submit" disabled={busy}>
            {busy ? 'Вход…' : 'Войти в рабочее место'}
          </button>
        </form>
      </section>

      <nav aria-label="Дополнительно">
        <Link href="/staff" prefetch={false}>
          Проверить активную сессию
        </Link>
      </nav>
    </main>
  );
}
