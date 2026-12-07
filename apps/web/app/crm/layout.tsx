import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import CrmTechnicianGuard from './technician-guard';

export const metadata: Metadata = {
  manifest: '/manifest.webmanifest',
};

export default function CrmLayout({ children }: { readonly children: ReactNode }) {
  return <CrmTechnicianGuard>{children}</CrmTechnicianGuard>;
}
