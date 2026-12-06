import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MiniAppShell } from './shell.js';
import { captureInitialLocation, loadSheetBridge } from './webapp.js';
import './sheet.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Mini App root element is missing');
}
const root = createRoot(container);
const { pathname } = captureInitialLocation();
const mount = (): void => { root.render(<StrictMode><MiniAppShell pathname={pathname} /></StrictMode>); };
void loadSheetBridge(pathname).then(mount, mount);
