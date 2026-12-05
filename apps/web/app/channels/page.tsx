import type { Metadata } from 'next';
import { ChannelsPage } from './channels-client';
import './style.css';

export const metadata: Metadata = {
  title: 'Выберите удобный способ связи · FixLevelUp',
  description: 'Опубликованные мессенджеры, веб-форма ремонта и телефон диспетчерской в одном месте.',
  robots: { index: false, follow: false, nocache: true },
};

export default function ChannelsRoute() {
  return <ChannelsPage />;
}
