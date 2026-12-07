'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  arrayBufferToBase64Url,
  createStaffClient,
  registerStaffServiceWorker,
  StaffApiError,
  staffErrorMessage,
  urlBase64ToUint8Array,
  type AlertChannelProvider,
  type StaffAlertChannelLinkTokenView,
  type StaffAlertChannelView,
  type StaffIdentityView,
  type StaffPushConfigView,
  type StaffPushSubscriptionItem,
  type StaffSessionItem,
} from '../../lib/staff-client';

export default function StaffNotificationsPage() {
  const [identity, setIdentity] = useState<StaffIdentityView | null>(null);
  const [pushConfig, setPushConfig] = useState<StaffPushConfigView | null>(null);
  const [subscriptions, setSubscriptions] = useState<StaffPushSubscriptionItem[]>([]);
  const [sessions, setSessions] = useState<StaffSessionItem[]>([]);
  const [alertChannels, setAlertChannels] = useState<StaffAlertChannelView[]>([
    { provider: 'MAX', available: false, linked: false, enabled: false, linkedAt: null, maskedSubject: null },
    { provider: 'VK', available: false, linked: false, enabled: false, linkedAt: null, maskedSubject: null },
  ]);
  const [linkToken, setLinkToken] = useState<{
    readonly provider: AlertChannelProvider;
    readonly data: StaffAlertChannelLinkTokenView;
  } | null>(null);
  const [deviceLabel, setDeviceLabel] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly role: 'status' | 'alert'; readonly message: string } | null>(null);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    const client = createStaffClient({ ...(signal ? { signal } : {}) });
    const me = await client.me(signal);
    if (me.mustChangePassword) {
      window.location.replace('/staff/password-change');
      return;
    }
    const [config, subs, sess, channels] = await Promise.all([
      client.getPushConfig(signal),
      client.listPushSubscriptions(signal),
      client.listSessions(signal),
      client.listAlertChannels(signal),
    ]);
    if (signal?.aborted) {
      return;
    }
    setIdentity(me);
    setPushConfig(config);
    setSubscriptions(subs);
    setSessions(sess);
    setAlertChannels(channels);
    setLoading(false);
  }, []);

  useEffect(() => {
    void registerStaffServiceWorker();
    const controller = new AbortController();
    void loadAll(controller.signal).catch((error: unknown) => {
      if (controller.signal.aborted) {
        return;
      }
      if (error instanceof StaffApiError && error.status === 401) {
        window.location.replace('/staff/login');
        return;
      }
      setFeedback({ role: 'alert', message: staffErrorMessage(error) });
      setLoading(false);
    });
    return () => {
      controller.abort();
    };
  }, [loadAll]);

  async function runAction(action: () => Promise<void>) {
    if (busy) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await action();
    } catch (error: unknown) {
      if (error instanceof StaffApiError && error.status === 401) {
        window.location.replace('/staff/login');
        return;
      }
      setFeedback({ role: 'alert', message: staffErrorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  function handleSubscribePush() {
    if (!identity || !pushConfig?.enabled || !pushConfig.vapidPublicKey) {
      setFeedback({ role: 'alert', message: 'Web Push временно недоступен на сервере.' });
      return;
    }
    const vapidPublicKey = pushConfig.vapidPublicKey;
    const csrf = identity.csrfToken;
    void runAction(async () => {
      if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        setFeedback({ role: 'alert', message: 'Браузер не поддерживает Web Push уведомления.' });
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setFeedback({ role: 'alert', message: 'Разрешение на уведомления не выдано в браузере.' });
        return;
      }
      const registration = await registerStaffServiceWorker();
      if (!registration) {
        setFeedback({ role: 'alert', message: 'Не удалось подготовить Web Push в этом браузере.' });
        return;
      }
      const activeRegistration = registration.active ? registration : await navigator.serviceWorker.ready;
      const sub = await activeRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
      const p256dhBuf = sub.getKey('p256dh');
      const authBuf = sub.getKey('auth');
      if (!p256dhBuf || !authBuf) {
        setFeedback({ role: 'alert', message: 'Браузер не вернул ключи шифрования Web Push.' });
        return;
      }
      const client = createStaffClient();
      const label = deviceLabel.trim();
      await client.registerPushSubscription(csrf, {
        endpoint: sub.endpoint,
        keys: {
          p256dh: arrayBufferToBase64Url(p256dhBuf),
          auth: arrayBufferToBase64Url(authBuf),
        },
        ...(label ? { deviceLabel: label } : {}),
      });
      setDeviceLabel('');
      await loadAll();
      setFeedback({ role: 'status', message: 'Push-уведомления для этого устройства включены.' });
    });
  }

  const maxChannel = alertChannels.find((c) => c.provider === 'MAX') ?? {
    provider: 'MAX' as const,
    available: false,
    linked: false,
    enabled: false,
    linkedAt: null,
    maskedSubject: null,
  };
  const vkChannel = alertChannels.find((c) => c.provider === 'VK') ?? {
    provider: 'VK' as const,
    available: false,
    linked: false,
    enabled: false,
    linkedAt: null,
    maskedSubject: null,
  };

  return (
    <main className="desk">
      <header>
        <p className="eyebrow">FixLevelUp · Профиль сотрудника</p>
        <h1>Уведомления и привязанные устройства</h1>
      </header>

      <nav className="actions" aria-label="Навигация профиля">
        <Link href="/staff" prefetch={false}>
          В рабочее место
        </Link>
        <Link href="/staff/password-change" prefetch={false}>
          Сменить пароль
        </Link>
      </nav>

      {feedback && (
        <p className="notice" role={feedback.role}>
          {feedback.message}
        </p>
      )}

      <section className="panel" aria-labelledby="web-push-section">
        <h2 id="web-push-section">Web Push уведомления (VAPID)</h2>
        <p>
          В push-уведомлениях передаются только тип события и номер/идентификатор без персональных данных клиента (152-ФЗ).
        </p>

        {loading ? (
          <p role="status">Загрузка параметров Web Push…</p>
        ) : (
          <div>
            <p>
              Статус сервера: <strong>{pushConfig?.enabled ? 'Включён' : 'Отключён на сервере'}</strong>
            </p>
            <label htmlFor="push-device-label">
              Подпись устройства (необязательно)
              <input
                id="push-device-label"
                type="text"
                maxLength={80}
                placeholder="Например, Телефон мастера"
                value={deviceLabel}
                onChange={(e) => {
                  setDeviceLabel(e.target.value);
                }}
              />
            </label>
            <button
              type="button"
              disabled={busy || !identity || !pushConfig?.enabled}
              onClick={handleSubscribePush}
            >
              Включить push на этом устройстве
            </button>
          </div>
        )}

        {subscriptions.length > 0 && (
          <ul>
            {subscriptions.map((sub) => (
              <li key={sub.id}>
                <span>
                  {sub.deviceLabel ?? 'Устройство'} {sub.isCurrentSession ? '(текущая сессия)' : ''} · добавлено {sub.createdAt}
                </span>{' '}
                <button
                  type="button"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().testPushSubscription(csrf, sub.id);
                      setFeedback({ role: 'status', message: 'Тестовое push-уведомление поставлено в очередь.' });
                    });
                  }}
                >
                  Тестовый push
                </button>{' '}
                <button
                  type="button"
                  className="danger"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().deletePushSubscription(csrf, sub.id);
                      await loadAll();
                      setFeedback({ role: 'status', message: 'Push-подписка отключена.' });
                    });
                  }}
                >
                  Отключить
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel" aria-labelledby="sessions-section">
        <h2 id="sessions-section">Активные устройства</h2>
        {identity?.channel === 'STAFF_PWA' && <button type="button" disabled={busy} onClick={() => {
          void runAction(async () => {
            const renewed = await createStaffClient().renew(identity.csrfToken);
            setIdentity(renewed);
            await loadAll();
            setFeedback({ role: 'status', message: 'Сессия на этом устройстве продлена.' });
          });
        }}>Продлить сессию на этом устройстве</button>}
        {sessions.length === 0 ? (
          <p>Активные устройства не загружены.</p>
        ) : (
          <ul>
            {sessions.map((sess) => (
              <li key={sess.id}>
                <span>
                  {sess.channel} · {sess.deviceLabel ?? 'Без названия'} {sess.isCurrent ? '(текущее устройство)' : ''} ·
                  последняя активность {sess.lastSeenAt}
                </span>{' '}
                {!sess.isCurrent && (
                  <button
                    type="button"
                    className="danger"
                    disabled={busy || !identity}
                    onClick={() => {
                      if (!identity) {
                        return;
                      }
                      const csrf = identity.csrfToken;
                      void runAction(async () => {
                        await createStaffClient().revokeSession(csrf, sess.id);
                        await loadAll();
                        setFeedback({ role: 'status', message: 'Сессия устройства отозвана.' });
                      });
                    }}
                  >
                    Отозвать
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel" aria-labelledby="mirror-channels-section">
        <h2 id="mirror-channels-section">Резервный дубль уведомлений в мессенджер</h2>
        <p>
          Личный мессенджер используется только как дополнительный канал срочных оповещений и никогда не даёт прав входа в CRM/PWA.
        </p>

        <div className="panel">
          <h3>MAX</h3>
          {!maxChannel.available ? (
            <p>Канал MAX не активен в текущей конфигурации.</p>
          ) : maxChannel.linked ? (
            <div>
              <p>
                Привязан: <strong>{maxChannel.maskedSubject ?? 'Подключён'}</strong> ·{' '}
                {maxChannel.enabled ? 'Дубль включён' : 'Приостановлен'}
              </p>
              <div className="actions">
                <button
                  type="button"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().setAlertChannelEnabled(csrf, 'MAX', !maxChannel.enabled);
                      await loadAll();
                      setFeedback({
                        role: 'status',
                        message: maxChannel.enabled ? 'Дубль в MAX приостановлен.' : 'Дубль в MAX включён.',
                      });
                    });
                  }}
                >
                  {maxChannel.enabled ? 'Приостановить дубль MAX' : 'Включить дубль MAX'}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().unlinkAlertChannel(csrf, 'MAX');
                      await loadAll();
                      setFeedback({ role: 'status', message: 'Привязка MAX удалена.' });
                    });
                  }}
                >
                  Отвязать MAX
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy || !identity}
              onClick={() => {
                if (!identity) {
                  return;
                }
                const csrf = identity.csrfToken;
                void runAction(async () => {
                  const token = await createStaffClient().createAlertChannelLinkToken(csrf, 'MAX');
                  setLinkToken({ provider: 'MAX', data: token });
                });
              }}
            >
              Привязать MAX
            </button>
          )}
        </div>

        <div className="panel">
          <h3>ВКонтакте (ВК)</h3>
          {!vkChannel.available ? (
            <div>
              <p>Доступно после подключения канала ВК.</p>
              <button type="button" disabled>
                Доступно после подключения канала ВК
              </button>
            </div>
          ) : vkChannel.linked ? (
            <div>
              <p>
                Привязан: <strong>{vkChannel.maskedSubject ?? 'Подключён'}</strong> ·{' '}
                {vkChannel.enabled ? 'Дубль включён' : 'Приостановлен'}
              </p>
              <div className="actions">
                <button
                  type="button"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().setAlertChannelEnabled(csrf, 'VK', !vkChannel.enabled);
                      await loadAll();
                    });
                  }}
                >
                  {vkChannel.enabled ? 'Приостановить дубль ВК' : 'Включить дубль ВК'}
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy || !identity}
                  onClick={() => {
                    if (!identity) {
                      return;
                    }
                    const csrf = identity.csrfToken;
                    void runAction(async () => {
                      await createStaffClient().unlinkAlertChannel(csrf, 'VK');
                      await loadAll();
                    });
                  }}
                >
                  Отвязать ВК
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy || !identity}
              onClick={() => {
                if (!identity) {
                  return;
                }
                const csrf = identity.csrfToken;
                void runAction(async () => {
                  const token = await createStaffClient().createAlertChannelLinkToken(csrf, 'VK');
                  setLinkToken({ provider: 'VK', data: token });
                });
              }}
            >
              Привязать ВК
            </button>
          )}
        </div>

        {linkToken && (
          <div className="notice" role="status" aria-label="Одноразовый код привязки">
            <p>
              Отправьте код <strong>{linkToken.data.code}</strong> в официальный бот {linkToken.provider} (действует до{' '}
              {linkToken.data.expiresAt}).
            </p>
            {linkToken.data.botDeepLink && (
              <p>
                <a href={linkToken.data.botDeepLink} target="_blank" rel="noopener noreferrer">
                  Открыть диалог с ботом {linkToken.provider}
                </a>
              </p>
            )}
          </div>
        )}
      </section>
    </main>
  );
}
