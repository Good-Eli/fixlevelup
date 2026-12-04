import type { Metadata } from 'next';
import PreliminaryQueue from './preliminary';
import '../access/style.css';
import '../requests/style.css';

export const metadata: Metadata = { title: 'Предварительные обращения · FixLevelUp' };

export default function PreliminaryPage() {
  return <PreliminaryQueue/>;
}
