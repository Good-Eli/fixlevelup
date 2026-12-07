'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  createStaffClient,
  registerStaffServiceWorker,
  StaffApiError,
  staffErrorMessage,
  type StaffAccessView,
  type StaffIdentityView,
} from '../lib/staff-client';

export default function StaffMasterPage() {
  const [identity, setIdentity] = useState<StaffIdentityView | null>(null);
  const [access, setAccess] = useState<StaffAccessView | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    void registerStaffServiceWorker();
    const controller = new AbortController();
    const client = createStaffClient({ signal: controller.signal });

    void client.me(controller.signal)
      .then(async (me) => {
        const acc = await client.access(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        if (me.mustChangePassword || acc.mustChangePassword) {
          window.location.replace('/staff/password-change');
          return;
        }
        setIdentity(me);
        setAccess(acc);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof StaffApiError && error.status === 401) {
          window.location.replace('/staff/login');
          return;
        }
        setErrorMessage(staffErrorMessage(error));
      });

    return () => {
      controller.abort();
    };
  }, []);

  function handleLogout() {
    if (!identity || busy) {
      return;
    }
    setBusy(true);
    const client = createStaffClient();
    void client.logout(identity.csrfToken).finally(() => {
      window.location.assign('/staff/login');
    });
  }

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · PWA Мастера</p>
        <h1>Рабочее место мастера</h1>
      </header>

      {errorMessage && (
        <p className="notice" role="alert">
          {errorMessage}
        </p>
      )}

      <section className="panel" aria-label="Статус рабочего места">
        <h2>Текущая смена и устройство</h2>
        <p>
          Роль: <strong>{access?.role.code === 'TECHNICIAN' ? 'Мастер (TECHNICIAN)' : (access?.role.code ?? 'Проверка…')}</strong>
        </p>
        <p>
          Экран выполнения выездных заказов (выезд, прибытие, смета, фотоотчёт) подключается на этапе P10-PWA.
        </p>
      </section>

      <section className="panel" aria-label="Разделы мастера">
        <h2>Настройки и безопасность</h2>
        <nav className="actions">
          <Link href="/staff/profile/notifications" prefetch={false}>
            Уведомления и устройства
          </Link>
          <Link href="/staff/password-change" prefetch={false}>
            Сменить пароль
          </Link>
          <button type="button" disabled={busy || !identity} onClick={handleLogout}>
            {busy ? 'Выход…' : 'Выйти и очистить черновики'}
          </button>
        </nav>
      </section>
    </main>
  );
}
