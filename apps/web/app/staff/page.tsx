'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  createStaffClient,
  registerStaffServiceWorker,
  resolveStaffEntryRoute,
  StaffApiError,
  staffErrorMessage,
} from './lib/staff-client';

type EntryState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'redirecting'; readonly target: string }
  | { readonly kind: 'error'; readonly message: string };

export default function StaffEntryPage() {
  const [state, setState] = useState<EntryState>({ kind: 'checking' });

  useEffect(() => {
    void registerStaffServiceWorker();
    const controller = new AbortController();
    const client = createStaffClient({ signal: controller.signal });

    void client
      .access(controller.signal)
      .then(async (access) => {
        if (controller.signal.aborted) {
          return;
        }
        const target = resolveStaffEntryRoute(access);
        if (target === '/crm/access') {
          const identity = await client.me(controller.signal);
          controller.signal.throwIfAborted();
          if (identity.mustChangePassword) {
            window.location.replace('/staff/password-change');
            return;
          }
        }
        setState({ kind: 'redirecting', target });
        window.location.replace(target);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        if (error instanceof StaffApiError && error.status === 401) {
          setState({ kind: 'redirecting', target: '/staff/login' });
          window.location.replace('/staff/login');
          return;
        }
        setState({ kind: 'error', message: staffErrorMessage(error) });
      });

    return () => {
      controller.abort();
    };
  }, []);

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Рабочее место</p>
        <h1>Вход в рабочее место сотрудника</h1>
      </header>

      {state.kind === 'checking' && (
        <section className="panel" aria-busy="true">
          <p role="status">Проверка текущей сессии…</p>
        </section>
      )}

      {state.kind === 'redirecting' && (
        <section className="panel">
          <p role="status">Переход в рабочий раздел…</p>
          <p>
            <Link href={state.target} prefetch={false}>
              Открыть раздел вручную
            </Link>
          </p>
        </section>
      )}

      {state.kind === 'error' && (
        <section className="panel" role="alert">
          <p>{state.message}</p>
          <p>
            <Link href="/staff/login" prefetch={false}>
              Перейти на страницу входа
            </Link>
          </p>
        </section>
      )}
    </main>
  );
}
