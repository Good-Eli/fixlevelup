import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MiniAppShell } from './shell.js';
import './sheet.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Mini App root element is missing');
}
createRoot(container).render(<StrictMode><MiniAppShell /></StrictMode>);
