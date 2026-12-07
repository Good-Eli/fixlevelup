import type { Metadata } from 'next';
import ClientPortalViews from './client-views';
import InstallBanner from './install-banner';
import '../crm/access/style.css';

export const metadata: Metadata = { title: 'Кабинет клиента · FixLevelUp' };

export default function ClientPortalPage() {
  return (
    <>
      <ClientPortalViews />
      <InstallBanner />
    </>
  );
}
