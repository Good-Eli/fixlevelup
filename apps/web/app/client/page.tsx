import type { Metadata } from 'next';
import ClientPortalViews from './client-views';
import '../crm/access/style.css';

export const metadata: Metadata = { title: 'Кабинет клиента · FixLevelUp' };

export default function ClientPortalPage() {
  return <ClientPortalViews />;
}
