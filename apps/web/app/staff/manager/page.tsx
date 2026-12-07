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

export default function StaffManagerPage() {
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
        if (acc.role.code === 'TECHNICIAN') {
          window.location.replace('/staff/master');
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
        <p className="eyebrow">FixLevelUp · PWA Менеджера</p>
        <h1>Рабочее место менеджера</h1>
      </header>

      {errorMessage && (
        <p className="notice" role="alert">
          {errorMessage}
        </p>
      )}

      <section className="panel" aria-label="Очереди и приём заявок">
        <h2>Оперативная работа</h2>
        <nav className="actions">
          <Link href="/staff/manager/preliminary" prefetch={false}>
            Очередь голосовых кодов (А1.2)
          </Link>
          <Link href="/staff/profile/notifications" prefetch={false}>
            Уведомления и устройства
          </Link>
        </nav>
      </section>

      <section className="panel" aria-label="Разделы CRM">
        <h2>Переход в CRM</h2>
        <nav className="actions">
          <Link href="/crm/requests" prefetch={false}>
            Реестр заявок
          </Link>
          <Link href="/crm/dashboard" prefetch={false}>
            Дашборд CRM
          </Link>
          <Link href="/crm/preliminary" prefetch={false}>
            Полный экран предварительных обращений
          </Link>
          {access?.role.code === 'ADMIN' && (
            <Link href="/crm/access" prefetch={false}>
              Сотрудники и доступ (Администратор)
            </Link>
          )}
        </nav>
      </section>

      <section className="panel" aria-label="Безопасность">
        <h2>Учётная запись</h2>
        <nav className="actions">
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
