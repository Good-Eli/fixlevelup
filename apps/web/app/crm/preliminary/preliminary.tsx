'use client';

import { useEffect, useRef, useState } from 'react';
import type { SubmitEvent } from 'react';
import Link from 'next/link';
import { date } from '../requests/format';
import {
  cancelPreliminary, createPhoneIntake, listPreliminary, matchPreliminary,
  PRELIMINARY_CANCEL_REASONS, preliminaryCancelReasonLabels, PreliminaryError, redeemPreliminary,
} from './client';
import type { IntakeReceipt, PreliminaryCancelReason, PreliminaryMatch, PreliminaryQueueItem } from './client';

type QueueView = { items: PreliminaryQueueItem[]; nextCursor: string | null; staffCsrf: string | null } | { error: string } | null;
type Feedback = { role: 'status' | 'alert'; message: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeUuid(value: string): string | null {
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export default function PreliminaryQueue() {
  const [cityId, setCityId] = useState('');
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [queueView, setQueueView] = useState<QueueView>(null);

  const [matchCode, setMatchCode] = useState('');
  const [matchResult, setMatchResult] = useState<PreliminaryMatch | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [sending, setSending] = useState(false);

  const [redeemName, setRedeemName] = useState('');
  const [redeemPhone, setRedeemPhone] = useState('');
  const [redeemEvidenceId, setRedeemEvidenceId] = useState('');
  const [redeemPhoneEvidenceId, setRedeemPhoneEvidenceId] = useState('');
  const [cancelReason, setCancelReason] = useState<PreliminaryCancelReason>('CLIENT_DECLINED');
  const [receipt, setReceipt] = useState<IntakeReceipt | null>(null);

  const [phoneSourceId, setPhoneSourceId] = useState('');
  const [phoneEvidenceId, setPhoneEvidenceId] = useState('');
  const [phoneName, setPhoneName] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [phoneContactEvidenceId, setPhoneContactEvidenceId] = useState('');
  const [phoneStreet, setPhoneStreet] = useState('');
  const [phoneBuilding, setPhoneBuilding] = useState('');
  const [phoneDistrictId, setPhoneDistrictId] = useState('');
  const [phoneApartment, setPhoneApartment] = useState('');
  const [phoneCategoryId, setPhoneCategoryId] = useState('');
  const [phoneModelText, setPhoneModelText] = useState('');
  const [phoneFaultIds, setPhoneFaultIds] = useState('');
  const [phoneFaultOther, setPhoneFaultOther] = useState('');
  const [phoneFaultErrorCode, setPhoneFaultErrorCode] = useState('');
  const [phoneUrgency, setPhoneUrgency] = useState<'FLEXIBLE' | 'WITHIN_DAY' | 'URGENT'>('WITHIN_DAY');

  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!cityId.trim()) {
      setQueueView(null);
      return;
    }
    const controller = new AbortController();
    setQueueView(null);
    void listPreliminary({ cityId: cityId.trim(), limit: 20, cursor }, controller.signal).then(result => {
      if (!controller.signal.aborted) { setQueueView(result); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setQueueView({ error: error instanceof PreliminaryError ? error.message : 'Не удалось загрузить очередь.' });
      }
    });
    return () => { controller.abort(); };
  }, [cityId, cursor, attempt]);

  useEffect(() => () => { activeRequest.current?.abort(); }, []);

  const staffCsrf = queueView && 'staffCsrf' in queueView ? queueView.staffCsrf : null;

  async function runCommand(fn: (signal: AbortSignal) => Promise<void>) {
    if (activeRequest.current) { return; }
    const controller = new AbortController();
    activeRequest.current = controller;
    setSending(true);
    setFeedback(null);
    try {
      await fn(controller.signal);
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        setFeedback({ role: 'alert', message: error instanceof PreliminaryError ? error.message : 'Операция не выполнена.' });
      }
    } finally {
      activeRequest.current = null;
      if (!controller.signal.aborted) { setSending(false); }
    }
  }

  function handleLoadCity(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const nextCity = formData.get('cityId');
    if (typeof nextCity === 'string') {
      setCursor(undefined);
      setCityId(nextCity.trim());
      setAttempt(value => value + 1);
    }
  }

  function handleMatch(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staffCsrf) {
      setFeedback({ role: 'alert', message: 'Сначала загрузите очередь города для получения токена сессии.' });
      return;
    }
    void runCommand(async signal => {
      const matched = await matchPreliminary({ cityId, code: matchCode, csrf: staffCsrf }, signal);
      if (!signal.aborted) {
        setMatchResult(matched);
        setFeedback({ role: 'status', message: `Обращение ${matched.preliminaryId} сопоставлено.` });
      }
    });
  }

  function handleRedeem(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staffCsrf || !matchResult) { return; }
    const evidenceId = normalizeUuid(redeemEvidenceId);
    const phoneEvidenceId = normalizeUuid(redeemPhoneEvidenceId);
    if (!evidenceId || !phoneEvidenceId) {
      setFeedback({ role: 'alert', message: 'Укажите корректные UUID для evidenceId и phoneEvidenceId.' });
      return;
    }
    void runCommand(async signal => {
      const created = await redeemPreliminary(
        matchResult.preliminaryId,
        { version: matchResult.version, csrf: staffCsrf, key: crypto.randomUUID() },
        {
          cityId: matchResult.cityId,
          code: matchCode.trim(),
          evidenceId,
          contact: {
            mode: 'PHONE',
            name: redeemName.trim(),
            phone: redeemPhone.trim(),
            phonePermission: true,
            phoneEvidenceId,
          },
        },
        signal,
      );
      if (!signal.aborted) {
        setReceipt(created);
        setMatchResult(null);
        setAttempt(value => value + 1);
        setFeedback({ role: 'status', message: `Создана заявка № ${created.publicNumber}.` });
      }
    });
  }

  function handleCancel(item: PreliminaryQueueItem) {
    if (!staffCsrf) { return; }
    void runCommand(async signal => {
      await cancelPreliminary(
        item.preliminaryId,
        { version: item.version, csrf: staffCsrf, key: crypto.randomUUID() },
        cancelReason,
        signal,
      );
      if (!signal.aborted) {
        setAttempt(value => value + 1);
        setFeedback({ role: 'status', message: `Обращение ${item.preliminaryId} отменено.` });
      }
    });
  }

  function handlePhoneIntake(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!staffCsrf || !cityId) {
      setFeedback({ role: 'alert', message: 'Сначала загрузите очередь города.' });
      return;
    }
    const sourceEntryId = normalizeUuid(phoneSourceId);
    const evidenceId = normalizeUuid(phoneEvidenceId);
    const contactPhoneEvidenceId = normalizeUuid(phoneContactEvidenceId);
    const categoryId = normalizeUuid(phoneCategoryId);
    if (!sourceEntryId || !evidenceId || !contactPhoneEvidenceId || !categoryId) {
      setFeedback({ role: 'alert', message: 'Укажите корректные UUID для sourceEntryId, evidenceId, phoneEvidenceId и categoryId.' });
      return;
    }
    const rawDistrict = phoneDistrictId.trim();
    const districtId = rawDistrict ? normalizeUuid(rawDistrict) : undefined;
    if (rawDistrict && !districtId) {
      setFeedback({ role: 'alert', message: 'Укажите корректный UUID района (districtId).' });
      return;
    }
    const rawFaultTokens = phoneFaultIds.split(/[\s,]+/u).map(token => token.trim()).filter(Boolean);
    const faultIds: string[] = [];
    for (const token of rawFaultTokens) {
      const normalized = normalizeUuid(token);
      if (!normalized) {
        setFeedback({ role: 'alert', message: 'Каждый идентификатор неисправности (faultIds) должен быть корректным UUID.' });
        return;
      }
      faultIds.push(normalized);
    }
    const otherDescription = phoneFaultOther.trim();
    if (faultIds.length === 0 && !otherDescription) {
      setFeedback({ role: 'alert', message: 'Укажите хотя бы один ID неисправности или описание (otherDescription).' });
      return;
    }
    const street = phoneStreet.trim();
    const building = phoneBuilding.trim();
    if (!street || !building) {
      setFeedback({ role: 'alert', message: 'Укажите улицу и номер дома.' });
      return;
    }
    const apartment = phoneApartment.trim();
    const modelText = phoneModelText.trim();
    const errorCode = phoneFaultErrorCode.trim();
    void runCommand(async signal => {
      const created = await createPhoneIntake(
        { csrf: staffCsrf, key: crypto.randomUUID() },
        {
          cityId,
          request: {
            type: 'REPAIR',
            sourceEntryId,
            evidenceId,
            contact: {
              mode: 'PHONE',
              name: phoneName.trim(),
              phone: phoneNumber.trim(),
              phonePermission: true,
              phoneEvidenceId: contactPhoneEvidenceId,
            },
            address: {
              street,
              building,
              ...(districtId ? { districtId } : {}),
              ...(apartment ? { apartment } : {}),
            },
            appliance: {
              categoryId,
              ...(modelText ? { modelText } : {}),
            },
            fault: {
              faultIds,
              ...(otherDescription ? { otherDescription } : {}),
              ...(errorCode ? { errorCode } : {}),
            },
            urgency: phoneUrgency,
          },
        },
        signal,
      );
      if (!signal.aborted) {
        setReceipt(created);
        setFeedback({ role: 'status', message: `Создана телефонная заявка № ${created.publicNumber}.` });
      }
    });
  }

  const items = queueView && 'items' in queueView ? queueView.items : null;
  const nextCursor = queueView && 'nextCursor' in queueView ? queueView.nextCursor : null;

  return <main className="desk">
    <header><h1>Предварительные обращения и телефонный приём</h1></header>
    <nav aria-label="Навигация CRM">
      <Link href="/crm/dashboard" prefetch={false}>Дашборд CRM</Link>
      <Link href="/crm/requests" prefetch={false}>Реестр заявок</Link>
    </nav>

    {feedback && <p role={feedback.role}>{feedback.message}</p>}
    {receipt && <section className="panel" aria-label="Созданная заявка">
      <p>Заявка № <Link href={`/crm/requests/${receipt.requestId}`}>{receipt.publicNumber}</Link> создана (версия {receipt.version}).</p>
    </section>}

    <form className="panel" onSubmit={handleLoadCity}>
      <label>Идентификатор города (UUID)<input name="cityId" required defaultValue={cityId}/></label>
      <button type="submit">Загрузить очередь</button>
    </form>

    {queueView && 'error' in queueView && <p role="alert">{queueView.error}</p>}

    {items && <section className="panel" aria-labelledby="preliminary-queue-title">
      <h2 id="preliminary-queue-title">Открытые обращения (А1.2)</h2>
      <label>Причина отмены
        <select value={cancelReason} onChange={event => { setCancelReason(event.target.value as PreliminaryCancelReason); }}>
          {PRELIMINARY_CANCEL_REASONS.map(reason => <option key={reason} value={reason}>{preliminaryCancelReasonLabels[reason]}</option>)}
        </select>
      </label>
      {items.length === 0 ? <p>Открытых обращений нет.</p> : <div className="registry-table"><table>
        <thead><tr><th scope="col">ID</th><th scope="col">Создано (UTC)</th><th scope="col">Хранение до (UTC)</th><th scope="col">Версия</th><th scope="col">Действия</th></tr></thead>
        <tbody>{items.map(item => <tr key={item.preliminaryId}>
          <td>{item.preliminaryId}</td>
          <td><time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time></td>
          <td><time dateTime={item.purgeAfter}>{date.format(new Date(item.purgeAfter))}</time></td>
          <td>{item.version}</td>
          <td><button type="button" disabled={sending || !staffCsrf} onClick={() => { handleCancel(item); }}>Отменить</button></td>
        </tr>)}</tbody>
      </table></div>}
      {nextCursor && <button type="button" onClick={() => { setCursor(nextCursor); }}>Следующая страница</button>}
    </section>}

    <section className="panel" aria-labelledby="preliminary-match-title">
      <h2 id="preliminary-match-title">Сопоставление и конвертация по коду</h2>
      <form onSubmit={handleMatch}>
        <label>Код обращения<input value={matchCode} required onChange={event => { setMatchCode(event.target.value); }}/></label>
        <button type="submit" disabled={sending || !staffCsrf}>Сопоставить</button>
      </form>
      {matchResult && <form onSubmit={handleRedeem}>
        <p>Сервисный номер: {matchResult.serviceNumber} · Версия: {matchResult.version}</p>
        <label>Имя клиента<input value={redeemName} required onChange={event => { setRedeemName(event.target.value); }}/></label>
        <label>Телефон<input value={redeemPhone} required onChange={event => { setRedeemPhone(event.target.value); }}/></label>
        <label>ID подтверждения приёма (evidenceId, UUID)<input value={redeemEvidenceId} required onChange={event => { setRedeemEvidenceId(event.target.value); }}/></label>
        <label>ID подтверждения согласия на звонок (phoneEvidenceId, UUID)<input value={redeemPhoneEvidenceId} required onChange={event => { setRedeemPhoneEvidenceId(event.target.value); }}/></label>
        <button type="submit" disabled={sending}>Конвертировать в заявку</button>
      </form>}
    </section>

    <section className="panel" aria-labelledby="phone-intake-title">
      <h2 id="phone-intake-title">Новая телефонная заявка (А3)</h2>
      <form onSubmit={handlePhoneIntake}>
        <label>ID источника (sourceEntryId, UUID)<input value={phoneSourceId} required onChange={event => { setPhoneSourceId(event.target.value); }}/></label>
        <label>ID подтверждения приёма (evidenceId, UUID)<input value={phoneEvidenceId} required onChange={event => { setPhoneEvidenceId(event.target.value); }}/></label>
        <label>Имя клиента<input value={phoneName} required onChange={event => { setPhoneName(event.target.value); }}/></label>
        <label>Телефон<input value={phoneNumber} required onChange={event => { setPhoneNumber(event.target.value); }}/></label>
        <label>ID подтверждения согласия на звонок (phoneEvidenceId, UUID)<input value={phoneContactEvidenceId} required onChange={event => { setPhoneContactEvidenceId(event.target.value); }}/></label>
        <label>Улица<input value={phoneStreet} required onChange={event => { setPhoneStreet(event.target.value); }}/></label>
        <label>Дом / строение<input value={phoneBuilding} required onChange={event => { setPhoneBuilding(event.target.value); }}/></label>
        <label>ID района (districtId, UUID, необязательно)<input value={phoneDistrictId} onChange={event => { setPhoneDistrictId(event.target.value); }}/></label>
        <label>Квартира (необязательно)<input value={phoneApartment} onChange={event => { setPhoneApartment(event.target.value); }}/></label>
        <label>ID категории техники (categoryId, UUID)<input value={phoneCategoryId} required onChange={event => { setPhoneCategoryId(event.target.value); }}/></label>
        <label>Модель (необязательно)<input value={phoneModelText} onChange={event => { setPhoneModelText(event.target.value); }}/></label>
        <label>ID неисправностей (faultIds, UUID через запятую)<input value={phoneFaultIds} onChange={event => { setPhoneFaultIds(event.target.value); }}/></label>
        <label>Описание неисправности (otherDescription)<input value={phoneFaultOther} onChange={event => { setPhoneFaultOther(event.target.value); }}/></label>
        <label>Код ошибки (errorCode, необязательно)<input value={phoneFaultErrorCode} onChange={event => { setPhoneFaultErrorCode(event.target.value); }}/></label>
        <label>Срочность
          <select value={phoneUrgency} onChange={event => { setPhoneUrgency(event.target.value as 'FLEXIBLE' | 'WITHIN_DAY' | 'URGENT'); }}>
            <option value="FLEXIBLE">Гибкая</option>
            <option value="WITHIN_DAY">В течение дня</option>
            <option value="URGENT">Срочно</option>
          </select>
        </label>
        <button type="submit" disabled={sending || !staffCsrf}>Создать телефонную заявку</button>
      </form>
    </section>
  </main>;
}
