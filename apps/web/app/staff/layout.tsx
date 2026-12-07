import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '../crm/access/style.css';

export const metadata: Metadata = {
  title: 'FixLevelUp — Рабочее место',
  manifest: '/manifest.webmanifest',
  robots: { index: false, follow: false, nocache: true },
};

export default function StaffLayout({ children }: { readonly children: ReactNode }) {
  return children;
}
