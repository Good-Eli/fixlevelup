import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Техническая проверка web',
  robots: { index: false, follow: false, nocache: true },
  // Фирменный набор бренда (`info/vk-icons/`), скопированный в `apps/web/public/`:
  // Next отдаёт его как обычные статические файлы, без сборки и без новых зависимостей.
  icons: {
    icon: [{ url: '/favicon-32x32.png', sizes: '32x32', type: 'image/png' }],
    shortcut: [{ url: '/favicon-32x32.png', sizes: '32x32', type: 'image/png' }],
    apple: [{ url: '/apple-touch-icon.png', sizes: '150x150', type: 'image/png' }],
  },
};

/**
 * Viewport объявлен явно, а не оставлен на умолчания Next: S0-контракт
 * (`packages/browser-tooling/tests/technical.spec.ts:66-79`) проверяет наличие
 * `width=device-width` в `meta[name=viewport]`, а `themeColor` в Next 15+
 * обязан жить именно здесь, а не в `metadata`.
 */
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0b0b0d',
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
