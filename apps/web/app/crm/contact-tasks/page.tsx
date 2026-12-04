import type { Metadata } from 'next';
import ContactTasksDesk from './contact-tasks';
import '../access/style.css';
import '../requests/style.css';

export const metadata: Metadata = { title: 'Очередь задач контакта · FixLevelUp' };

export default function ContactTasksPage() {
  return <ContactTasksDesk />;
}
