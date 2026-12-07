'use client';

import { useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>;
}

const DISMISS_KEY = 'fixlevelup_client_install_dismissed';

function isIosSafariBrowser(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/i.test(ua);
  const isStandalone = Boolean((navigator as { standalone?: boolean }).standalone);
  return isIos && !isStandalone;
}

export default function InstallBanner() {
  const [dismissed, setDismissed] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [iosHint, setIosHint] = useState(false);

  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(DISMISS_KEY) === '1') {
        setDismissed(true);
        return;
      }
    } catch {
      // Ignore storage access errors.
    }

    if (window.matchMedia('(display-mode: standalone)').matches) {
      setInstalled(true);
      return;
    }

    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
    }

    setIosHint(isIosSafariBrowser());

    function handleBeforeInstallPrompt(event: Event) {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    }

    function handleAppInstalled() {
      setInstalled(true);
      setDeferredPrompt(null);
    }

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, []);

  if (dismissed || installed) {
    return null;
  }

  function handleDismiss() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // Ignore storage errors.
    }
  }

  function handleInstallClick() {
    if (!deferredPrompt) {
      return;
    }
    const promptEvent = deferredPrompt;
    void promptEvent.prompt().then(() => promptEvent.userChoice).then((choice) => {
      if (choice.outcome === 'accepted') {
        setInstalled(true);
      }
      setDeferredPrompt(null);
    }).catch(() => undefined);
  }

  return (
    <aside className="panel" aria-label="Установка Сервисной книжки">
      <h2>Сохранить Сервисную книжку на экран</h2>
      <p>
        Добавьте ярлык «Сервисная книжка» на главный экран телефона, чтобы быстро отслеживать статус ремонта и гарантийные талоны.
      </p>
      {iosHint && (
        <p>
          Для iPhone/iPad (Safari): 1) нажмите «Поделиться» на панели браузера; 2) выберите «На экран „Домой“».
        </p>
      )}
      <div className="actions">
        {deferredPrompt && (
          <button type="button" onClick={handleInstallClick}>
            Добавить на экран
          </button>
        )}
        <button type="button" onClick={handleDismiss}>
          Скрыть
        </button>
      </div>
    </aside>
  );
}
