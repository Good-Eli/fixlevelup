import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Нет подключения к сети · FixLevelUp',
  robots: { index: false, follow: false, nocache: true },
};

export default function OfflinePage() {
  return (
    <main
      style={{
        color: '#142b37',
        maxWidth: '40rem',
        margin: '2rem auto',
        padding: '0 1rem 3rem',
        fontFamily: 'system-ui, sans-serif',
        lineHeight: 1.5,
      }}
    >
      <header style={{ borderBottom: '0.2rem solid #20675f', marginBottom: '1rem', paddingBottom: '0.5rem' }}>
        <h1>Нет подключения к интернету</h1>
      </header>
      <section aria-label="Статус сети">
        <p>
          Страница сейчас недоступна в офлайн-режиме. Проверьте мобильную сеть или Wi-Fi и повторите попытку.
        </p>
        <p>
          Для защиты персональных данных и заявок конфиденциальные разделы не сохраняются в кэше Service Worker.
        </p>
      </section>
      <nav aria-label="Переходы" style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginTop: '1rem' }}>
        <Link href="/staff" prefetch={false}>
          Рабочее место сотрудника
        </Link>
        <Link href="/client" prefetch={false}>
          Сервисная книжка клиента
        </Link>
      </nav>
    </main>
  );
}
