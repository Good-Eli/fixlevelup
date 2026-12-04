'use client';

import { useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import Link from 'next/link';
import {
  closeContactTask,
  ContactTasksHttpError,
  listContactTasks,
  readContactTask,
  replyToInquiry,
  returnContactTask,
  revealCallbackNumber,
  takeContactTask,
  type ContactTaskDetailWire,
  type ContactTaskOutcome,
  type ContactTaskState,
  type ContactTaskWireItem,
} from './client';

const KIND_LABELS: Record<ContactTaskWireItem['kind'], string> = {
  CALLBACK: 'Обратный звонок',
  GENERAL_INQUIRY: 'Общее обращение',
  REQUEST_INQUIRY: 'Обращение по заявке',
};

const STATE_LABELS: Record<ContactTaskState, string> = {
  OPEN: 'Открыта',
  ASSIGNED: 'В работе',
  CLOSED: 'Закрыта',
  CANCELLED: 'Отменена',
};

export default function ContactTasksDesk() {
  const [cityId, setCityId] = useState('');
  const [stateFilter, setStateFilter] = useState<ContactTaskState | ''>('OPEN');
  const [items, setItems] = useState<ContactTaskWireItem[] | null>(null);
  const [csrf, setCsrf] = useState<string | null>(null);
  const [selected, setSelected] = useState<ContactTaskDetailWire | null>(null);
  const [revealedPhone, setRevealedPhone] = useState<{ number: string; callPolicyOverride: boolean } | null>(null);
  const [replyText, setReplyText] = useState('');
  const [outcome, setOutcome] = useState<ContactTaskOutcome>('REACHED');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ role: 'status' | 'alert'; message: string } | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const replyIntent = useRef<{ taskId: string; text: string; key: string } | null>(null);

  async function loadList(targetCity = cityId, targetState = stateFilter) {
    const trimmedCity = targetCity.trim();
    if (!trimmedCity) {
      setFeedback({ role: 'alert', message: 'Укажите UUID города.' });
      return;
    }
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await listContactTasks(trimmedCity, targetState, controller.signal);
      if (controller.signal.aborted) { return; }
      setItems(result.items);
      if (result.csrf) { setCsrf(result.csrf); }
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        const msg = error instanceof ContactTasksHttpError ? error.message : 'Не удалось загрузить очередь задач.';
        setFeedback({ role: 'alert', message: msg });
      }
    } finally {
      if (!controller.signal.aborted) { setBusy(false); }
    }
  }

  async function openTask(taskId: string) {
    const controller = new AbortController();
    setBusy(true);
    setRevealedPhone(null);
    setFeedback(null);
    try {
      const detail = await readContactTask(taskId, controller.signal);
      if (controller.signal.aborted) { return; }
      setSelected(detail);
      setOutcome(detail.task.kind === 'CALLBACK' ? 'REACHED' : 'ANSWERED');
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        const msg = error instanceof ContactTasksHttpError ? error.message : 'Не удалось открыть задачу.';
        setFeedback({ role: 'alert', message: msg });
      }
    } finally {
      if (!controller.signal.aborted) { setBusy(false); }
    }
  }

  async function runMutation(fn: (signal: AbortSignal, token: string) => Promise<void>) {
    if (!csrf) {
      setFeedback({ role: 'alert', message: 'Отсутствует X-Staff-CSRF. Обновите список задач.' });
      return;
    }
    const controller = new AbortController();
    setBusy(true);
    setFeedback(null);
    try {
      await fn(controller.signal, csrf);
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        const msg = error instanceof ContactTasksHttpError ? error.message : 'Не удалось выполнить действие.';
        setFeedback({ role: 'alert', message: msg });
        if (error instanceof ContactTasksHttpError && (error.status === 409 || error.status === 412)) {
          await loadList();
          if (selected) { await openTask(selected.task.id); }
        }
      }
    } finally {
      if (!controller.signal.aborted) { setBusy(false); }
    }
  }

  async function submitReply(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) { return; }
    const text = replyText.trim();
    if (!text) {
      setFeedback({ role: 'alert', message: 'Введите текст ответа.' });
      return;
    }
    const taskId = selected.task.id;
    const prev = replyIntent.current;
    const key = prev && prev.taskId === taskId && prev.text === text ? prev.key : crypto.randomUUID();
    replyIntent.current = { taskId, text, key };
    await runMutation(async (signal, token) => {
      await replyToInquiry(taskId, text, token, key, signal);
      replyIntent.current = null;
      setReplyText('');
      setFeedback({ role: 'status', message: 'Ответ поставлен в очередь отправки.' });
      await openTask(taskId);
    });
  }

  return (
    <main className="desk">
      <nav aria-label="Навигация CRM">
        <Link href="/crm/requests">Реестр заявок</Link>
      </nav>
      <header>
        <h1>Очередь задач контакта</h1>
      </header>

      <section className="panel" aria-label="Фильтры очереди">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void loadList();
          }}
        >
          <label htmlFor="ct-city-id">Город (UUID)</label>
          <input
            id="ct-city-id"
            type="text"
            value={cityId}
            onChange={(e) => { setCityId(e.target.value); }}
            placeholder="00000000-0000-0000-0000-000000000000"
          />
          <label htmlFor="ct-state">Состояние</label>
          <select
            id="ct-state"
            value={stateFilter}
            onChange={(e) => { setStateFilter(e.target.value as ContactTaskState | ''); }}
          >
            <option value="">Все</option>
            <option value="OPEN">Открытые</option>
            <option value="ASSIGNED">В работе</option>
            <option value="CLOSED">Закрытые</option>
            <option value="CANCELLED">Отменённые</option>
          </select>
          <button type="submit" disabled={busy}>Загрузить очередь</button>
        </form>
      </section>

      {feedback && <p role={feedback.role}>{feedback.message}</p>}

      {items && (
        <section className="panel" aria-label="Список задач">
          <h2>Задачи ({items.length})</h2>
          {items.length === 0 ? (
            <p>Задач нет.</p>
          ) : (
            <div className="registry-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Тип</th>
                    <th scope="col">Состояние</th>
                    <th scope="col">Версия</th>
                    <th scope="col">Создана</th>
                    <th scope="col">Действие</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>{KIND_LABELS[item.kind]}</td>
                      <td>{STATE_LABELS[item.state]}</td>
                      <td>v{item.version}</td>
                      <td>{item.createdAt}</td>
                      <td>
                        <button type="button" disabled={busy} onClick={() => { void openTask(item.id); }}>
                          Открыть
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {selected && (
        <section className="panel" aria-label="Карточка задачи">
          <h2>{KIND_LABELS[selected.task.kind]} · v{selected.task.version}</h2>
          <dl>
            <dt>Состояние</dt><dd>{STATE_LABELS[selected.task.state]}</dd>
            <dt>Источник города</dt><dd>{selected.task.citySource}</dd>
            {selected.task.requestId && (
              <>
                <dt>Заявка</dt>
                <dd><Link href={`/crm/requests/${selected.task.requestId}`}>{selected.task.requestId}</Link></dd>
              </>
            )}
            {selected.task.kind === 'CALLBACK' && (
              <>
                <dt>Исключение запрета звонка</dt>
                <dd>{selected.task.callPolicyOverride ? 'Да' : 'Нет'}</dd>
              </>
            )}
          </dl>

          {selected.body !== null && (
            <div>
              <h3>Текст обращения</h3>
              <p>{selected.body}</p>
            </div>
          )}

          {selected.messages.length > 0 && (
            <div>
              <h3>Сообщения по заявке</h3>
              <ul>
                {selected.messages.map((m) => (
                  <li key={m.id}>{m.createdAt} ({m.linkKind}): {m.body}</li>
                ))}
              </ul>
            </div>
          )}

          {selected.replies.length > 0 && (
            <div>
              <h3>Ответы менеджера</h3>
              <ul>
                {selected.replies.map((r) => (
                  <li key={r.id}>
                    {r.createdAt} [{r.deliveryState ?? '—'}{r.deliveryFailureCode ? `: ${r.deliveryFailureCode}` : ''}]: {r.body}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {selected.task.state === 'OPEN' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const taskId = selected.task.id;
                const version = selected.task.version;
                void runMutation(async (signal, token) => {
                  await takeContactTask(taskId, version, token, signal);
                  setFeedback({ role: 'status', message: 'Задача взята в работу.' });
                  await Promise.all([loadList(), openTask(taskId)]);
                });
              }}
            >
              Взять в работу
            </button>
          )}

          {selected.task.state === 'ASSIGNED' && (
            <div>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const taskId = selected.task.id;
                  const version = selected.task.version;
                  void runMutation(async (signal, token) => {
                    await returnContactTask(taskId, version, token, signal);
                    setFeedback({ role: 'status', message: 'Задача возвращена в очередь.' });
                    await Promise.all([loadList(), openTask(taskId)]);
                  });
                }}
              >
                Вернуть в очередь
              </button>

              {selected.task.kind === 'CALLBACK' && (
                <div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      const taskId = selected.task.id;
                      const controller = new AbortController();
                      setBusy(true);
                      void revealCallbackNumber(taskId, controller.signal)
                        .then((res) => {
                          setRevealedPhone(res);
                          setFeedback({ role: 'status', message: 'Номер телефона раскрыт.' });
                        })
                        .catch((err: unknown) => {
                          const msg = err instanceof ContactTasksHttpError ? err.message : 'Не удалось раскрыть номер.';
                          setFeedback({ role: 'alert', message: msg });
                        })
                        .finally(() => { setBusy(false); });
                    }}
                  >
                    Показать номер телефона
                  </button>
                  {revealedPhone && (
                    <p>
                      Номер: <strong>{revealedPhone.number}</strong>
                      {revealedPhone.callPolicyOverride ? ' (разрешено клиентом в запросе звонка)' : ''}
                    </p>
                  )}
                </div>
              )}

              {selected.task.kind === 'GENERAL_INQUIRY' && (
                <form onSubmit={(e) => { void submitReply(e); }}>
                  <label htmlFor="ct-reply-text">Ответ клиенту</label>
                  <textarea
                    id="ct-reply-text"
                    value={replyText}
                    disabled={busy}
                    onChange={(e) => { setReplyText(e.target.value); }}
                  />
                  <button type="submit" disabled={busy}>Отправить ответ</button>
                </form>
              )}

              <div>
                <label htmlFor="ct-close-outcome">Итог закрытия</label>
                <select
                  id="ct-close-outcome"
                  value={outcome}
                  onChange={(e) => { setOutcome(e.target.value as ContactTaskOutcome); }}
                >
                  {selected.task.kind === 'CALLBACK' ? (
                    <>
                      <option value="REACHED">Дозвонились</option>
                      <option value="NOT_REACHED">Не дозвонились</option>
                      <option value="DUPLICATE">Дубликат</option>
                    </>
                  ) : (
                    <>
                      <option value="ANSWERED">Ответ дан</option>
                      <option value="DUPLICATE">Дубликат</option>
                    </>
                  )}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const taskId = selected.task.id;
                    const version = selected.task.version;
                    void runMutation(async (signal, token) => {
                      await closeContactTask(taskId, version, outcome, token, signal);
                      setFeedback({ role: 'status', message: 'Задача закрыта.' });
                      await Promise.all([loadList(), openTask(taskId)]);
                    });
                  }}
                >
                  Закрыть задачу
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
