import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import '../crm/access/style.css';

export const metadata: Metadata = {
  manifest: '/client/manifest.webmanifest',
  robots: { index: false, follow: false, nocache: true },
};

export default function ClientLayout({ children }: { readonly children: ReactNode }) {
  return children;
}
