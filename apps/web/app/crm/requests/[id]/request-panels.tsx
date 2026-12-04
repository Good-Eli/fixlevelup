'use client';

import { useEffect, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import {
  addRequestComment, cancelPhoneLink, confirmPhoneCallback, issuePhoneLink,
  readRequestComments, readRequestContactDetails, readRequestMessages, readUndeliveredNotifications,
  RequestPanelHttpError, sendRequestMessage,
} from '../client';
import type {
  CommentProof, ContactAttestation, StaffCommandProof,
  StaffRequestMessage, StaffUndeliveredNotification,
} from '../client';
import { date } from '../format';

type Comments = Awaited<ReturnType<typeof readRequestComments>>;
type Contacts = Awaited<ReturnType<typeof readRequestContactDetails>>;
type Feedback = { role: 'status' | 'alert'; message: string };
type PanelView<T> = { data: T } | { error: string };
type CommentIntent = CommentProof & { text: string; key: string };

export type CommentDraft = { csrf: string; text: string };

function panelError(error: unknown, unavailable: string, fallback: string) {
  if (error instanceof RequestPanelHttpError) {
    if (error.status === 401) { return 'Войдите в CRM, чтобы открыть данные заявки.'; }
    if (error.status === 403 || error.status === 404 || error.status === 503) { return unavailable; }
  }
  return fallback;
}

export function RequestComments({ id, proof, draft, refreshCard }: {
  id: string; proof: CommentProof | null; draft: CommentDraft | null;
  refreshCard: (draft: CommentDraft) => void;
}) {
  const [view, setView] = useState<PanelView<Comments> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState(() => draft && proof?.csrf === draft.csrf ? draft.text : '');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [sending, setSending] = useState(false);
  const [stale, setStale] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const pending = useRef<CommentIntent | null>(null);
  const writeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const active = new AbortController();
    void readRequestComments(id, active.signal).then(data => {
      if (!active.signal.aborted) { setView({ data }); }
    }).catch((error: unknown) => {
      if (!active.signal.aborted) {
        setView({ error: panelError(error, 'Внутренние комментарии сейчас недоступны.', 'Не удалось загрузить комментарии.') });
      }
    });
    return () => { active.abort(); };
  }, [id, attempt]);

  useEffect(() => () => { writeRequest.current?.abort(); }, []);

  function refreshComments() {
    setView(null);
    setAttempt(value => value + 1);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proof || writeRequest.current || stale || blocked) { return; }
    const submittedText = text.replaceAll('\r\n', '\n').normalize('NFC').trim();
    const characters = Array.from(submittedText);
    if (!submittedText || !submittedText.isWellFormed() || characters.length > 2000) {
      setFeedback({ role: 'alert', message: 'Введите от 1 до 2000 символов.' });
      return;
    }
    if (characters.some(character => {
      const code = character.charCodeAt(0);
      return (code < 32 && code !== 9 && code !== 10) || code === 127;
    })) {
      setFeedback({ role: 'alert', message: 'Удалите из комментария недопустимые управляющие символы.' });
      return;
    }

    const active = new AbortController();
    writeRequest.current = active;
    setSending(true);
    setFeedback(null);
    try {
      const previous = pending.current;
      const key = previous?.text === submittedText && previous.etag === proof.etag && previous.csrf === proof.csrf
        ? previous.key : crypto.randomUUID();
      pending.current = { ...proof, text: submittedText, key };
      await addRequestComment(id, proof, key, submittedText, active.signal);
      if (active.signal.aborted) { return; }
      pending.current = null;
      setText('');
      setFeedback({ role: 'status', message: 'Комментарий добавлен.' });
      refreshComments();
    } catch (error: unknown) {
      if (active.signal.aborted) { return; }
      const status = error instanceof RequestPanelHttpError ? error.status : null;
      if (status === null || status === 408 || status === 429 || status >= 500) {
        setFeedback({ role: 'alert', message: 'Не удалось подтвердить добавление комментария. Повторите отправку с тем же текстом.' });
        return;
      }
      pending.current = null;
      if (status === 412 || status === 428) {
        setStale(true);
        setFeedback({ role: 'alert', message: 'Заявка изменилась. Обновите карточку перед отправкой комментария.' });
      } else if (status === 401 || status === 403 || status === 404) {
        setBlocked(true);
        setText('');
        setView({ error: panelError(error, 'Внутренние комментарии сейчас недоступны.', 'Не удалось загрузить комментарии.') });
      } else {
        setFeedback({ role: 'alert', message: status === 400 || status === 422
          ? 'Проверьте текст комментария и повторите отправку.' : 'Не удалось добавить комментарий.' });
      }
    } finally {
      writeRequest.current = null;
      if (!active.signal.aborted) { setSending(false); }
    }
  }

  const comments = view && 'data' in view ? view.data : null;
  return <section className="panel" aria-labelledby="request-comments">
    <h2 id="request-comments">Внутренние комментарии</h2>
    {view === null && <p role="status">Загрузка комментариев…</p>}
    {view && 'error' in view && <div role="alert"><p>{view.error}</p>
      {!blocked && <button type="button" onClick={refreshComments}>Повторить загрузку комментариев</button>}
    </div>}
    {comments?.length === 0 && <p>Комментариев пока нет.</p>}
    {comments && comments.length > 0 && <ul className="request-comments">
      {comments.map(comment => <li key={comment.id}>
        <small><time dateTime={comment.createdAt}>{date.format(new Date(comment.createdAt))}</time> UTC · Версия {comment.version}</small>
        <p>{comment.text}</p>
      </li>)}
    </ul>}
    {comments && proof && !blocked && <form onSubmit={event => { void submit(event); }}>
      <label>Текст комментария
        <textarea rows={4} value={text} required disabled={sending} onChange={event => { setText(event.target.value); }}/>
      </label>
      <button type="submit" disabled={sending || stale}>{sending ? 'Добавляем комментарий…' : 'Добавить комментарий'}</button>
      {stale && <button type="button" onClick={() => { refreshCard({ csrf: proof.csrf, text }); }}>Обновить карточку</button>}
    </form>}
    {feedback && <p role={feedback.role}>{feedback.message}</p>}
  </section>;
}

export function RequestContactDetails({ id }: { id: string }) {
  const [view, setView] = useState<PanelView<Contacts> | null>(null);
  const [loading, setLoading] = useState(false);
  const readRequest = useRef<AbortController | null>(null);

  useEffect(() => () => { readRequest.current?.abort(); }, []);

  async function showContacts() {
    if (readRequest.current) { return; }
    const active = new AbortController();
    readRequest.current = active;
    setView(null);
    setLoading(true);
    try {
      const data = await readRequestContactDetails(id, active.signal);
      if (!active.signal.aborted) { setView({ data }); }
    } catch (error: unknown) {
      if (!active.signal.aborted) {
        setView({ error: panelError(error, 'Контактные данные сейчас недоступны.', 'Не удалось загрузить контактные данные.') });
      }
    } finally {
      readRequest.current = null;
      if (!active.signal.aborted) { setLoading(false); }
    }
  }

  const contacts = view && 'data' in view ? view.data : null;
  return <section className="panel" aria-labelledby="request-contact-details">
    <h2 id="request-contact-details">Контактные данные</h2>
    <button type="button" aria-expanded={contacts !== null} aria-controls="request-contact-values" disabled={loading}
      onClick={() => { if (contacts) { setView(null); } else { void showContacts(); } }}>
      {contacts ? 'Скрыть контактные данные' : 'Показать контактные данные'}
    </button>
    {loading && <p role="status">Загрузка контактных данных…</p>}
    {view && 'error' in view && <p role="alert">{view.error}</p>}
    <div id="request-contact-values" hidden={!contacts}>
      {contacts && <dl>
        <dt>Имя</dt><dd>{contacts.name}</dd>
        <dt>Телефон</dt><dd>{contacts.phone ?? 'Звонок недоступен'}</dd>
      </dl>}
    </div>
  </section>;
}

const attestationLabels: Record<ContactAttestation, string> = {
  MANAGER_ENTERED_UNVERIFIED: 'Введён менеджером (не подтверждён)',
  MANAGER_CONFIRMED_CALLBACK: 'Подтверждён обратным звонком',
  CLIENT_CONFIRMED: 'Подтверждён клиентом',
};

export function RequestPhoneLink({ id, contactRevisionId, phoneLink, proof, refreshCard }: {
  id: string;
  contactRevisionId: string;
  phoneLink: { activeInvitationId: string | null; contactAttestation: ContactAttestation | null };
  proof: StaffCommandProof | null;
  refreshCard: () => void;
}) {
  const [callRef, setCallRef] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ token: string; expiresAt: string } | null>(null);
  const pendingRequest = useRef<AbortController | null>(null);

  useEffect(() => () => { pendingRequest.current?.abort(); }, []);

  async function runAction(action: (active: AbortSignal, key: string) => Promise<void>) {
    if (!proof || pendingRequest.current) { return; }
    const active = new AbortController();
    pendingRequest.current = active;
    setSending(true);
    setFeedback(null);
    try {
      await action(active.signal, crypto.randomUUID());
    } catch (error: unknown) {
      if (active.signal.aborted) { return; }
      const status = error instanceof RequestPanelHttpError ? error.status : null;
      if (status === 412 || status === 428) {
        setFeedback({ role: 'alert', message: 'Заявка изменилась. Обновляем карточку.' });
        refreshCard();
      } else if (status === 401 || status === 403 || status === 404) {
        setFeedback({ role: 'alert', message: 'Операция недоступна для этой учётной записи.' });
      } else {
        setFeedback({ role: 'alert', message: 'Не удалось выполнить операцию с привязкой телефона.' });
      }
    } finally {
      pendingRequest.current = null;
      if (!active.signal.aborted) { setSending(false); }
    }
  }

  return <section className="panel" aria-labelledby="request-phone-link">
    <h2 id="request-phone-link">Телефонный контакт и привязка мессенджера</h2>
    <dl>
      <dt>Подтверждение контакта</dt>
      <dd>{phoneLink.contactAttestation ? attestationLabels[phoneLink.contactAttestation] : 'Не указано'}</dd>
      <dt>Активное приглашение</dt>
      <dd>{phoneLink.activeInvitationId ?? 'Нет'}</dd>
    </dl>
    {issuedToken && <p role="status">
      {issuedToken.token ? `Код приглашения: ${issuedToken.token}. ` : 'Приглашение уже было выпущено ранее. '}
      Действует до <time dateTime={issuedToken.expiresAt}>{date.format(new Date(issuedToken.expiresAt))}</time> UTC.
    </p>}
    {proof && <div className="actions">
      <label>Идентификатор звонка (callRef)
        <input value={callRef} maxLength={160} disabled={sending} onChange={event => { setCallRef(event.target.value); }}/>
      </label>
      <button type="button" disabled={sending || !callRef.trim()} onClick={() => {
        const ref = callRef.trim();
        void runAction(async (active, key) => {
          await confirmPhoneCallback(id, proof, key, { contactRevisionId, callRef: ref }, active);
          if (!active.aborted) {
            setFeedback({ role: 'status', message: 'Телефонный контакт подтверждён.' });
            refreshCard();
          }
        });
      }}>Подтвердить телефонный контакт</button>
      <button type="button" disabled={sending || !callRef.trim()} onClick={() => {
        const ref = callRef.trim();
        void runAction(async (active, key) => {
          const result = await issuePhoneLink(id, proof, key, { contactRevisionId, callRef: ref }, active);
          if (!active.aborted) {
            setIssuedToken({ token: result.token, expiresAt: result.expiresAt });
            setFeedback({ role: 'status', message: 'Приглашение на привязку выпущено.' });
            refreshCard();
          }
        });
      }}>Выпустить ссылку привязки</button>
      {phoneLink.activeInvitationId && <button type="button" disabled={sending} onClick={() => {
        const invitationId = phoneLink.activeInvitationId;
        if (!invitationId) { return; }
        void runAction(async (active, key) => {
          await cancelPhoneLink(id, invitationId, proof, key, { contactRevisionId }, active);
          if (!active.aborted) {
            setIssuedToken(null);
            setFeedback({ role: 'status', message: 'Приглашение отозвано.' });
            refreshCard();
          }
        });
      }}>Отменить приглашение</button>}
    </div>}
    {feedback && <p role={feedback.role}>{feedback.message}</p>}
  </section>;
}

export function RequestMessages({ id, proof, refreshCard }: {
  id: string;
  proof: StaffCommandProof | null;
  refreshCard: () => void;
}) {
  const [view, setView] = useState<PanelView<StaffRequestMessage[]> | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [text, setText] = useState('');
  const [visibility, setVisibility] = useState<'CLIENT' | 'INTERNAL'>('CLIENT');
  const [sending, setSending] = useState(false);
  const [stale, setStale] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const writeRequest = useRef<AbortController | null>(null);
  const pending = useRef<{ etag: string; csrf: string; text: string; visibility: 'CLIENT' | 'INTERNAL'; key: string } | null>(null);

  useEffect(() => {
    const active = new AbortController();
    void readRequestMessages(id, active.signal).then(data => {
      if (!active.signal.aborted) { setView({ data }); }
    }).catch((error: unknown) => {
      if (!active.signal.aborted) {
        setView({ error: panelError(error, 'Переписка сейчас недоступна.', 'Не удалось загрузить переписку.') });
      }
    });
    return () => { active.abort(); };
  }, [id, attempt]);

  useEffect(() => () => { writeRequest.current?.abort(); }, []);

  function refreshMessages() {
    setView(null);
    setAttempt(value => value + 1);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!proof || writeRequest.current || stale) { return; }
    const submittedText = text.replaceAll('\r\n', '\n').normalize('NFC').trim();
    if (!submittedText || submittedText.length > 2000) {
      setFeedback({ role: 'alert', message: 'Введите от 1 до 2000 символов.' });
      return;
    }
    const active = new AbortController();
    writeRequest.current = active;
    setSending(true);
    setFeedback(null);
    try {
      const prev = pending.current;
      const key = prev && prev.text === submittedText && prev.visibility === visibility && prev.etag === proof.etag && prev.csrf === proof.csrf
        ? prev.key
        : crypto.randomUUID();
      pending.current = { ...proof, text: submittedText, visibility, key };
      await sendRequestMessage(id, proof, key, { text: submittedText, visibility }, active.signal);
      if (active.signal.aborted) { return; }
      pending.current = null;
      setText('');
      setFeedback({ role: 'status', message: 'Сообщение отправлено.' });
      refreshMessages();
    } catch (error: unknown) {
      if (active.signal.aborted) { return; }
      const status = error instanceof RequestPanelHttpError ? error.status : null;
      if (status === null || status === 408 || status === 429 || status >= 500) {
        setFeedback({ role: 'alert', message: 'Не удалось подтвердить отправку сообщения. Повторите с тем же текстом.' });
        return;
      }
      pending.current = null;
      if (status === 412 || status === 428) {
        setStale(true);
        setFeedback({ role: 'alert', message: 'Заявка изменилась. Обновите карточку.' });
      } else {
        setFeedback({ role: 'alert', message: panelError(error, 'Отправка сообщений недоступна.', 'Не удалось отправить сообщение.') });
      }
    } finally {
      writeRequest.current = null;
      if (!active.signal.aborted) { setSending(false); }
    }
  }

  const messages = view && 'data' in view ? view.data : null;
  return <section className="panel" aria-labelledby="request-messages" aria-busy={view === null}>
    <h2 id="request-messages">Переписка по заявке</h2>
    {view === null && <p role="status">Загрузка переписки…</p>}
    {view && 'error' in view && <div role="alert"><p>{view.error}</p>
      <button type="button" onClick={refreshMessages}>Повторить загрузку переписки</button>
    </div>}
    {messages?.length === 0 && <p>Сообщений пока нет.</p>}
    {messages && messages.length > 0 && <ul>
      {messages.map(m => <li key={m.id}>
        <div>
          <strong>{m.authorKind}</strong> · <span>{m.visibility === 'CLIENT' ? 'Клиенту' : 'Внутреннее'}</span> ·{' '}
          <time dateTime={m.createdAt}>{date.format(new Date(m.createdAt))}</time> (v{m.requestVersion})
        </div>
        <p>{m.body}</p>
      </li>)}
    </ul>}
    {proof && !stale && <form onSubmit={e => { void submit(e); }}>
      <label htmlFor="request-message-visibility">Видимость</label>
      <select
        id="request-message-visibility"
        value={visibility}
        disabled={sending}
        onChange={e => { setVisibility(e.target.value === 'INTERNAL' ? 'INTERNAL' : 'CLIENT'); }}
      >
        <option value="CLIENT">Клиенту</option>
        <option value="INTERNAL">Внутреннее</option>
      </select>
      <label htmlFor="request-message-text">Сообщение</label>
      <textarea
        id="request-message-text"
        value={text}
        disabled={sending}
        onChange={e => { setText(e.target.value); }}
      />
      <button type="submit" disabled={sending}>{sending ? 'Отправка…' : 'Отправить сообщение'}</button>
    </form>}
    {stale && <button type="button" onClick={refreshCard}>Обновить карточку</button>}
    {feedback && <p role={feedback.role}>{feedback.message}</p>}
  </section>;
}

export function RequestUndeliveredNotifications({ id }: { id: string }) {
  const [view, setView] = useState<PanelView<StaffUndeliveredNotification[]> | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const active = new AbortController();
    void readUndeliveredNotifications(id, active.signal).then(data => {
      if (!active.signal.aborted) { setView({ data }); }
    }).catch((error: unknown) => {
      if (!active.signal.aborted) {
        setView({ error: panelError(error, 'Сведения о недоставке недоступны.', 'Не удалось загрузить сведения о недоставке.') });
      }
    });
    return () => { active.abort(); };
  }, [id, attempt]);

  const items = view && 'data' in view ? view.data : null;
  return <section className="panel" aria-labelledby="request-undelivered" aria-busy={view === null}>
    <h2 id="request-undelivered">Недоставленные уведомления</h2>
    {view === null && <p role="status">Загрузка сведений о недоставке…</p>}
    {view && 'error' in view && <div role="alert"><p>{view.error}</p>
      <button type="button" onClick={() => { setView(null); setAttempt(v => v + 1); }}>Повторить загрузку</button>
    </div>}
    {items?.length === 0 && <p>Недоставленных уведомлений нет.</p>}
    {items && items.length > 0 && <div className="registry-table"><table>
      <thead>
        <tr>
          <th scope="col">Назначение</th>
          <th scope="col">Попытка</th>
          <th scope="col">Состояние</th>
          <th scope="col">Причина</th>
          <th scope="col">Создано (UTC)</th>
        </tr>
      </thead>
      <tbody>
        {items.map(item => <tr key={item.id}>
          <td>{item.purpose}</td>
          <td>{item.attemptKind}</td>
          <td>{item.state}</td>
          <td>{item.failureCode ?? '—'}</td>
          <td><time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time></td>
        </tr>)}
      </tbody>
    </table></div>}
  </section>;
}
