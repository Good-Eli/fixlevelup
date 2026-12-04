'use client';

import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import { decodeP07ChannelProof, type P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import {
  ackGroupNotice,
  cancelIntakeDraft,
  claimFileRead,
  ClientPortalHttpError,
  confirmNumberPrompt,
  createFileIntent,
  createGeneralInquiry,
  detachFile,
  dismissNumberPrompt,
  executeClientCommand,
  getMyGroup,
  getNotificationSettings,
  getVisibilitySettings,
  openIntakeDraft,
  readCallbackContext,
  readClientCard,
  readClientMessages,
  readCurrentNumberPrompt,
  readFileMetadata,
  readGroupHistory,
  readOpenContactTasks,
  requestCallback,
  setReserveNotifications,
  streamFileContent,
  updateVisibilitySettings,
  withdrawContactTask,
  type CallbackContextView,
  type ClientCardView,
  type ClientMessageView,
  type CurrentNumberPromptView,
  type FileIntentView,
  type FileMetadataView,
  type FileReadClaimView,
  type GroupHistoryItemView,
  type IntakeDraftResultView,
  type MyGroupView,
  type NotificationSettingsView,
  type OpenContactTaskView,
  type VisibilitySettingsView,
} from './client';

type TabId = 'new' | 'requests' | 'profile' | 'support' | 'settings';

const STATUS_LABELS: Record<string, string> = {
  ACCEPTED: 'Принята',
  UNDER_REVIEW: 'На рассмотрении',
  IN_PROGRESS: 'В работе',
  CLOSED: 'Закрыта',
  CANCELLED: 'Отменена',
  UNKNOWN: 'Статус уточняется',
};

const COMMAND_LABELS: Record<string, string> = {
  UploadRequestFile: 'Прикрепить файл',
  DetachRequestFile: 'Открепить файл',
  SendClientMessage: 'Отправить сообщение',
  CancelRequest: 'Отменить заявку',
};

function parseChannelProofJson(rawJson: string): P07ChannelProof {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    throw new ClientPortalHttpError(400, 'MALFORMED', 'Некорректный JSON для proof канала.');
  }
  try {
    return decodeP07ChannelProof(parsed);
  } catch (error: unknown) {
    if (error instanceof P05DecodeError) {
      throw new ClientPortalHttpError(400, error.code, `Некорректное подтверждение канала (proof): ${error.path}`);
    }
    throw error;
  }
}

export default function ClientPortalViews() {
  const [tab, setTab] = useState<TabId>('requests');
  const [maintenanceBanner, setMaintenanceBanner] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ role: 'status' | 'alert'; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // А2 + 04c
  const [draftProofJson, setDraftProofJson] = useState('');
  const [draftDocVersion, setDraftDocVersion] = useState('');
  const [draftEvidenceRef, setDraftEvidenceRef] = useState('');
  const [draftInfo, setDraftInfo] = useState<IntakeDraftResultView | null>(null);
  const [draftIntentMime, setDraftIntentMime] = useState('image/jpeg');
  const [draftIntentBytes, setDraftIntentBytes] = useState('1024');
  const [lastFileIntent, setLastFileIntent] = useState<FileIntentView | null>(null);

  // Е1: история, карточка, группа
  const [history, setHistory] = useState<GroupHistoryItemView[] | null>(null);
  const [selectedCard, setSelectedCard] = useState<ClientCardView | null>(null);
  const [activeCardCommand, setActiveCardCommand] = useState<'SendClientMessage' | 'UploadRequestFile' | 'DetachRequestFile' | null>(null);
  const [cardMessageText, setCardMessageText] = useState('');
  const [uploadMime, setUploadMime] = useState('image/jpeg');
  const [uploadBytes, setUploadBytes] = useState('1024');
  const [uploadConsentId, setUploadConsentId] = useState('');
  const [uploadDocVersion, setUploadDocVersion] = useState('');
  const [uploadEvidenceRef, setUploadEvidenceRef] = useState('');
  const [selectedFileId, setSelectedFileId] = useState('');
  const [fileMetadataView, setFileMetadataView] = useState<FileMetadataView | null>(null);
  const [fileClaimView, setFileClaimView] = useState<FileReadClaimView | null>(null);
  const [fileContentSummary, setFileContentSummary] = useState<{ fileId: string; mime: string; byteLength: number } | null>(null);
  const [groupInfo, setGroupInfo] = useState<MyGroupView | null>(null);
  const [ackNoticeId, setAckNoticeId] = useState('');

  // Профиль & D80
  const [numberPrompt, setNumberPrompt] = useState<CurrentNumberPromptView | null>(null);
  const [promptProofJson, setPromptProofJson] = useState('');

  // Е3: связь с менеджером
  const [openTasks, setOpenTasks] = useState<OpenContactTaskView[] | null>(null);
  const [callbackCtx, setCallbackCtx] = useState<CallbackContextView | null>(null);
  const [inquiryText, setInquiryText] = useState('');
  const [selectedCityId, setSelectedCityId] = useState('');
  const [confirmOwnCall, setConfirmOwnCall] = useState(false);
  const [messages, setMessages] = useState<ClientMessageView[] | null>(null);

  // Е4: настройки
  const [visibility, setVisibility] = useState<VisibilitySettingsView | null>(null);
  const [notifications, setNotifications] = useState<NotificationSettingsView | null>(null);

  async function runAction(fn: () => Promise<void>) {
    setBusy(true);
    setFeedback(null);
    setMaintenanceBanner(null);
    try {
      await fn();
    } catch (error: unknown) {
      if (error instanceof ClientPortalHttpError) {
        if (error.status === 503 || error.code === 'NOT_READY' || error.code === 'CHANNEL_NOT_READY') {
          setMaintenanceBanner('Канал временно на обслуживании. Повторите попытку позже или свяжитесь по телефону.');
        } else {
          setFeedback({ role: 'alert', message: error.message });
        }
      } else {
        setFeedback({ role: 'alert', message: 'Не удалось выполнить операцию.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="desk">
      <header>
        <h1>Личный кабинет клиента</h1>
        <nav aria-label="Разделы клиента">
          <button type="button" onClick={() => { setTab('new'); }}>Новая заявка</button>
          <button type="button" onClick={() => { setTab('requests'); }}>Мои заявки</button>
          <button type="button" onClick={() => { setTab('profile'); }}>Профиль и номер</button>
          <button type="button" onClick={() => { setTab('support'); }}>Связь с менеджером</button>
          <button type="button" onClick={() => { setTab('settings'); }}>Настройки</button>
        </nav>
      </header>

      {maintenanceBanner && (
        <section className="panel" role="alert" aria-label="Заглушка обслуживания">
          <h2>Обслуживание канала</h2>
          <p>{maintenanceBanner}</p>
        </section>
      )}

      {feedback && <p role={feedback.role}>{feedback.message}</p>}

      {tab === 'new' && (
        <section className="panel" aria-label="Новая заявка и черновик 04c">
          <h2>Новая заявка и черновик файлов</h2>
          <form
            onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
              e.preventDefault();
              void runAction(async () => {
                const proof = parseChannelProofJson(draftProofJson);
                const result = await openIntakeDraft(
                  { proof, documentVersionId: draftDocVersion.trim(), evidenceRef: draftEvidenceRef.trim() },
                  crypto.randomUUID(),
                );
                setDraftInfo(result);
                setFeedback({ role: 'status', message: 'Черновик заявки открыт.' });
              });
            }}
          >
            <label htmlFor="draft-proof">Подтверждение канала (P07ChannelProof JSON)</label>
            <textarea
              id="draft-proof"
              rows={4}
              value={draftProofJson}
              onChange={(e) => { setDraftProofJson(e.target.value); }}
            />
            <label htmlFor="draft-doc">Версия документа согласия</label>
            <input
              id="draft-doc"
              value={draftDocVersion}
              onChange={(e) => { setDraftDocVersion(e.target.value); }}
            />
            <label htmlFor="draft-evidence">Ссылка подтверждения</label>
            <input
              id="draft-evidence"
              value={draftEvidenceRef}
              onChange={(e) => { setDraftEvidenceRef(e.target.value); }}
            />
            <button type="submit" disabled={busy}>Открыть черновик</button>
          </form>
          {draftInfo && (
            <div className="panel">
              <dl>
                <dt>ID черновика</dt><dd>{draftInfo.draftId}</dd>
                <dt>Истекает</dt><dd>{draftInfo.expiresAt}</dd>
                <dt>Версия привязки</dt><dd>{draftInfo.bindingVersion}</dd>
              </dl>
              <form
                onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  const parsedBytes = Number(draftIntentBytes);
                  if (!Number.isSafeInteger(parsedBytes) || parsedBytes < 1) {
                    setFeedback({ role: 'alert', message: 'Укажите корректный размер файла в байтах.' });
                    return;
                  }
                  void runAction(async () => {
                    const intent = await createFileIntent(
                      {
                        draftId: draftInfo.draftId,
                        declaredMime: draftIntentMime.trim(),
                        declaredBytes: parsedBytes,
                      },
                      crypto.randomUUID(),
                    );
                    setLastFileIntent(intent);
                    setFeedback({ role: 'status', message: `Создан file intent ${intent.intentId}.` });
                  });
                }}
              >
                <label htmlFor="draft-intent-mime">MIME файла</label>
                <input
                  id="draft-intent-mime"
                  value={draftIntentMime}
                  onChange={(e) => { setDraftIntentMime(e.target.value); }}
                />
                <label htmlFor="draft-intent-bytes">Размер файла (байт)</label>
                <input
                  id="draft-intent-bytes"
                  type="number"
                  min={1}
                  value={draftIntentBytes}
                  onChange={(e) => { setDraftIntentBytes(e.target.value); }}
                />
                <button type="submit" disabled={busy}>Создать намерение загрузки</button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    void runAction(async () => {
                      await cancelIntakeDraft(draftInfo.draftId, crypto.randomUUID());
                      setDraftInfo(null);
                      setFeedback({ role: 'status', message: 'Черновик отменён.' });
                    });
                  }}
                >
                  Отменить черновик
                </button>
              </form>
            </div>
          )}
          {lastFileIntent && (
            <p role="status">
              File intent: {lastFileIntent.intentId} · состояние: {lastFileIntent.state} · истекает: {lastFileIntent.expiresAt}
            </p>
          )}
        </section>
      )}

      {tab === 'requests' && (
        <section className="panel" aria-label="Мои заявки и группа">
          <h2>Мои заявки</h2>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction(async () => {
                const page = await readGroupHistory(null);
                setHistory(page.items);
              });
            }}
          >
            Обновить список заявок
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction(async () => {
                setGroupInfo(await getMyGroup());
              });
            }}
          >
            Моя группа
          </button>

          {history && (
            <ul>
              {history.map((item) => (
                <li key={item.requestHandle}>
                  <strong>№ {item.publicNumber}</strong> · {STATUS_LABELS[item.clientStatus] ?? STATUS_LABELS['UNKNOWN']}{' '}
                  ({item.isOwnRequest ? 'Своя' : 'Группы'}){' '}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void runAction(async () => {
                        const card = await readClientCard(item.requestHandle);
                        setSelectedCard(card);
                        setActiveCardCommand(null);
                        setFileMetadataView(null);
                        setFileClaimView(null);
                        setFileContentSummary(null);
                        setSelectedFileId(card.files?.[0]?.id ?? '');
                      });
                    }}
                  >
                    Открыть карточку
                  </button>
                </li>
              ))}
            </ul>
          )}

          {selectedCard && (
            <div className="panel">
              <h3>Заявка № {selectedCard.publicNumber}</h3>
              <dl>
                <dt>Статус</dt><dd>{STATUS_LABELS[selectedCard.clientStatus] ?? STATUS_LABELS['UNKNOWN']}</dd>
                <dt>Тип</dt><dd>{selectedCard.type}</dd>
                <dt>Создана</dt><dd>{selectedCard.createdAt}</dd>
                {selectedCard.problemDescription && (
                  <>
                    <dt>Описание</dt><dd>{selectedCard.problemDescription}</dd>
                  </>
                )}
              </dl>

              {selectedCard.allowedCommands.length > 0 && (
                <div>
                  <h4>Доступные действия</h4>
                  {selectedCard.allowedCommands.map((cmd) => (
                    <button
                      key={cmd}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (cmd === 'SendClientMessage' || cmd === 'UploadRequestFile' || cmd === 'DetachRequestFile') {
                          setActiveCardCommand(cmd);
                          if (cmd === 'DetachRequestFile' && !selectedFileId && selectedCard.files?.[0]) {
                            setSelectedFileId(selectedCard.files[0].id);
                          }
                          return;
                        }
                        void runAction(async () => {
                          await executeClientCommand(
                            selectedCard.requestHandle,
                            cmd,
                            {},
                            selectedCard.etag,
                            crypto.randomUUID(),
                          );
                          setFeedback({ role: 'status', message: `Команда ${cmd} выполнена.` });
                          setSelectedCard(await readClientCard(selectedCard.requestHandle));
                        });
                      }}
                    >
                      {COMMAND_LABELS[cmd] ?? cmd}
                    </button>
                  ))}

                  {activeCardCommand === 'SendClientMessage' && (
                    <form
                      onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                        e.preventDefault();
                        const text = cardMessageText.trim();
                        if (!text) {
                          setFeedback({ role: 'alert', message: 'Введите текст сообщения.' });
                          return;
                        }
                        void runAction(async () => {
                          await executeClientCommand(
                            selectedCard.requestHandle,
                            'SendClientMessage',
                            { text },
                            selectedCard.etag,
                            crypto.randomUUID(),
                          );
                          setCardMessageText('');
                          setActiveCardCommand(null);
                          setFeedback({ role: 'status', message: 'Сообщение отправлено.' });
                          const [updatedCard, updatedMessages] = await Promise.all([
                            readClientCard(selectedCard.requestHandle),
                            readClientMessages(selectedCard.requestHandle),
                          ]);
                          setSelectedCard(updatedCard);
                          setMessages(updatedMessages);
                        });
                      }}
                    >
                      <label htmlFor="client-card-message-text">Текст сообщения</label>
                      <textarea
                        id="client-card-message-text"
                        value={cardMessageText}
                        onChange={(e) => { setCardMessageText(e.target.value); }}
                      />
                      <button type="submit" disabled={busy}>Отправить</button>
                    </form>
                  )}

                  {activeCardCommand === 'UploadRequestFile' && (
                    <form
                      onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                        e.preventDefault();
                        const declaredBytes = Number(uploadBytes);
                        if (!uploadMime.trim() || !Number.isSafeInteger(declaredBytes) || declaredBytes < 1) {
                          setFeedback({ role: 'alert', message: 'Укажите корректный MIME и размер файла.' });
                          return;
                        }
                        void runAction(async () => {
                          const intent = await createFileIntent(
                            {
                              targetRequestHandle: selectedCard.requestHandle,
                              declaredMime: uploadMime.trim(),
                              declaredBytes,
                              ...(uploadConsentId.trim() ? { consentId: uploadConsentId.trim() } : {}),
                              ...(uploadDocVersion.trim() ? { documentVersionId: uploadDocVersion.trim() } : {}),
                              ...(uploadEvidenceRef.trim() ? { evidenceRef: uploadEvidenceRef.trim() } : {}),
                            },
                            crypto.randomUUID(),
                          );
                          setLastFileIntent(intent);
                          setActiveCardCommand(null);
                          setFeedback({ role: 'status', message: `Создано намерение загрузки файла: ${intent.intentId}.` });
                          setSelectedCard(await readClientCard(selectedCard.requestHandle));
                        });
                      }}
                    >
                      <label htmlFor="card-upload-mime">MIME файла</label>
                      <input
                        id="card-upload-mime"
                        value={uploadMime}
                        onChange={(e) => { setUploadMime(e.target.value); }}
                      />
                      <label htmlFor="card-upload-bytes">Размер (байт)</label>
                      <input
                        id="card-upload-bytes"
                        type="number"
                        min={1}
                        value={uploadBytes}
                        onChange={(e) => { setUploadBytes(e.target.value); }}
                      />
                      <label htmlFor="card-upload-consent">ID согласия (consentId, необязательно)</label>
                      <input
                        id="card-upload-consent"
                        value={uploadConsentId}
                        onChange={(e) => { setUploadConsentId(e.target.value); }}
                      />
                      <label htmlFor="card-upload-doc">Версия документа (documentVersionId, необязательно)</label>
                      <input
                        id="card-upload-doc"
                        value={uploadDocVersion}
                        onChange={(e) => { setUploadDocVersion(e.target.value); }}
                      />
                      <label htmlFor="card-upload-evidence">Ссылка подтверждения (evidenceRef, необязательно)</label>
                      <input
                        id="card-upload-evidence"
                        value={uploadEvidenceRef}
                        onChange={(e) => { setUploadEvidenceRef(e.target.value); }}
                      />
                      <button type="submit" disabled={busy}>Создать намерение загрузки</button>
                    </form>
                  )}

                  {activeCardCommand === 'DetachRequestFile' && (
                    <form
                      onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                        e.preventDefault();
                        const targetFileId = selectedFileId.trim();
                        if (!targetFileId) {
                          setFeedback({ role: 'alert', message: 'Укажите ID файла для открепления.' });
                          return;
                        }
                        void runAction(async () => {
                          const detached = await detachFile(
                            selectedCard.requestHandle,
                            targetFileId,
                            selectedCard.etag,
                            crypto.randomUUID(),
                          );
                          setActiveCardCommand(null);
                          setFeedback({ role: 'status', message: `Файл ${detached.fileId} откреплён.` });
                          setSelectedCard(await readClientCard(selectedCard.requestHandle));
                        });
                      }}
                    >
                      <label htmlFor="card-detach-file-id">ID файла для открепления</label>
                      <input
                        id="card-detach-file-id"
                        value={selectedFileId}
                        onChange={(e) => { setSelectedFileId(e.target.value); }}
                      />
                      <button type="submit" disabled={busy}>Подтвердить открепление</button>
                    </form>
                  )}
                </div>
              )}

              {selectedCard.files && (
                <div>
                  <h4>Файлы заявки</h4>
                  {selectedCard.files.length === 0 ? (
                    <p>Файлов нет.</p>
                  ) : (
                    <ul>
                      {selectedCard.files.map((file) => (
                        <li key={file.id}>
                          <span>{file.id} · {file.mime} · {file.bytes} байт</span>{' '}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              void runAction(async () => {
                                setFileMetadataView(await readFileMetadata(selectedCard.requestHandle, file.id));
                              });
                            }}
                          >
                            Метаданные
                          </button>{' '}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              void runAction(async () => {
                                const claim = await claimFileRead(selectedCard.requestHandle, file.id);
                                setFileClaimView(claim);
                                const content = await streamFileContent(
                                  selectedCard.requestHandle,
                                  file.id,
                                  claim.claimId,
                                  claim.claimSecret,
                                );
                                setFileContentSummary({
                                  fileId: file.id,
                                  mime: content.mime,
                                  byteLength: content.bytes.byteLength,
                                });
                              });
                            }}
                          >
                            Скачать
                          </button>{' '}
                          {selectedCard.allowedCommands.includes('DetachRequestFile') && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                void runAction(async () => {
                                  const detached = await detachFile(
                                    selectedCard.requestHandle,
                                    file.id,
                                    selectedCard.etag,
                                    crypto.randomUUID(),
                                  );
                                  setFeedback({ role: 'status', message: `Файл ${detached.fileId} откреплён.` });
                                  setSelectedCard(await readClientCard(selectedCard.requestHandle));
                                });
                              }}
                            >
                              Открепить
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {fileMetadataView && (
                    <p role="status">
                      Метаданные файла {fileMetadataView.id}: {fileMetadataView.mime}, {fileMetadataView.bytes} байт
                    </p>
                  )}
                  {fileClaimView && (
                    <p role="status">
                      Допуск {fileClaimView.claimId} (поколение {fileClaimView.issueGeneration}) до {fileClaimView.expiresAt}
                    </p>
                  )}
                  {fileContentSummary && (
                    <p role="status">
                      Загружено содержимое файла {fileContentSummary.fileId}: {fileContentSummary.mime}, {fileContentSummary.byteLength} байт
                    </p>
                  )}
                </div>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void runAction(async () => {
                    setMessages(await readClientMessages(selectedCard.requestHandle));
                  });
                }}
              >
                Загрузить переписку
              </button>
              {messages && (
                <ul>
                  {messages.map((m) => (
                    <li key={m.id}>{m.authorKind} ({m.createdAt}): {m.body}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {groupInfo && (
            <div className="panel" aria-label="Моя группа">
              <h3>Моя группа</h3>
              <dl>
                <dt>ID группы</dt><dd>{groupInfo.groupId ?? 'Нет активной группы'}</dd>
                <dt>Версия состояния</dt><dd>{groupInfo.stateVersion}</dd>
                <dt>Версия состава</dt><dd>{groupInfo.compositionVersion}</dd>
                <dt>Управление заявками разрешено</dt><dd>{groupInfo.manageAllowed ? 'Да' : 'Нет'}</dd>
              </dl>

              <h4>Участники ({groupInfo.members.length})</h4>
              {groupInfo.members.length === 0 ? (
                <p>Участников нет.</p>
              ) : (
                <ul>
                  {groupInfo.members.map((member) => (
                    <li key={member.targetIdentityId}>
                      {member.maskedNumber} · в группе с {member.joinedAt}
                    </li>
                  ))}
                </ul>
              )}

              <h4>Ожидающие приглашения ({groupInfo.pendingInvitations.length})</h4>
              {groupInfo.pendingInvitations.length === 0 ? (
                <p>Открытых приглашений нет.</p>
              ) : (
                <ul>
                  {groupInfo.pendingInvitations.map((inv) => (
                    <li key={inv.invitationId}>
                      {inv.targetNumberMasked} · {inv.isInitiator ? 'Исходящее' : 'Входящее'} · до {inv.expiresAt}
                    </li>
                  ))}
                </ul>
              )}

              <h4>Уведомления о членстве</h4>
              {groupInfo.notices.length === 0 ? (
                <p>Непрочитанных уведомлений в ответе нет.</p>
              ) : (
                <ul>
                  {groupInfo.notices.map((notice) => (
                    <li key={notice.noticeId}>
                      <span>
                        {notice.noticeId}
                        {notice.kind ? ` · ${notice.kind}` : ''}
                        {notice.state ? ` · ${notice.state}` : ''}
                      </span>{' '}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          void runAction(async () => {
                            await ackGroupNotice(notice.noticeId);
                            setFeedback({ role: 'status', message: `Уведомление ${notice.noticeId} подтверждено.` });
                            setGroupInfo(await getMyGroup());
                          });
                        }}
                      >
                        Подтвердить уведомление
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <form
                onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  const noticeId = ackNoticeId.trim();
                  if (!noticeId) {
                    setFeedback({ role: 'alert', message: 'Укажите ID уведомления (noticeId).' });
                    return;
                  }
                  void runAction(async () => {
                    await ackGroupNotice(noticeId);
                    setAckNoticeId('');
                    setFeedback({ role: 'status', message: `Уведомление ${noticeId} подтверждено.` });
                    setGroupInfo(await getMyGroup());
                  });
                }}
              >
                <label htmlFor="group-ack-notice-id">Подтвердить уведомление по ID</label>
                <input
                  id="group-ack-notice-id"
                  value={ackNoticeId}
                  onChange={(e) => { setAckNoticeId(e.target.value); }}
                />
                <button type="submit" disabled={busy}>Подтвердить уведомление</button>
              </form>
            </div>
          )}
        </section>
      )}

      {tab === 'profile' && (
        <section className="panel" aria-label="Профиль и вопрос D80">
          <h2>Профиль и актуальность номера</h2>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction(async () => {
                setNumberPrompt(await readCurrentNumberPrompt());
              });
            }}
          >
            Проверить вопрос по номеру
          </button>
          {numberPrompt?.prompt && (
            <div>
              <p>
                Актуален ли номер <strong>{numberPrompt.prompt.maskedNumber}</strong>?{' '}
                (состояние: {numberPrompt.prompt.state})
              </p>
              {/* Available in both OPEN and DISMISSED states */}
              <div>
                <label htmlFor="prompt-proof">Подтверждение номера (P07ChannelProof JSON)</label>
                <textarea
                  id="prompt-proof"
                  rows={4}
                  value={promptProofJson}
                  onChange={(e) => { setPromptProofJson(e.target.value); }}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const promptId = numberPrompt.prompt?.promptId;
                    if (!promptId) { return; }
                    void runAction(async () => {
                      const proof = parseChannelProofJson(promptProofJson);
                      await confirmNumberPrompt(promptId, proof, crypto.randomUUID());
                      setFeedback({ role: 'status', message: 'Ответ по номеру отправлен.' });
                      setNumberPrompt(await readCurrentNumberPrompt());
                    });
                  }}
                >
                  Подтвердить номер
                </button>
              </div>
              {numberPrompt.prompt.state === 'OPEN' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    const promptId = numberPrompt.prompt?.promptId;
                    if (!promptId) { return; }
                    void runAction(async () => {
                      await dismissNumberPrompt(promptId);
                      setNumberPrompt(await readCurrentNumberPrompt());
                    });
                  }}
                >
                  Отложить
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {tab === 'support' && (
        <section className="panel" aria-label="Связь с менеджером">
          <h2>Связь с менеджером</h2>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction(async () => {
                const [tasksRes, ctxRes] = await Promise.all([
                  readOpenContactTasks(),
                  readCallbackContext(),
                ]);
                setOpenTasks(tasksRes.items);
                setCallbackCtx(ctxRes);
                if (ctxRes.cities[0] && !selectedCityId) {
                  setSelectedCityId(ctxRes.cities[0].cityId);
                }
              });
            }}
          >
            Загрузить контекст связи
          </button>

          {callbackCtx && (
            <div>
              <p>Номер: {callbackCtx.maskedNumber ?? 'Не привязан'} ({callbackCtx.numberCurrent ? 'Актуален' : 'Требует подтверждения'})</p>
              {callbackCtx.citySelectionRequired && (
                <div>
                  <label htmlFor="client-city-select">Город</label>
                  <select
                    id="client-city-select"
                    value={selectedCityId}
                    onChange={(e) => { setSelectedCityId(e.target.value); }}
                  >
                    {callbackCtx.cities.map((c) => (
                      <option key={c.cityId} value={c.cityId}>{c.name}</option>
                    ))}
                  </select>
                </div>
              )}

              <form
                onSubmit={(e: SubmitEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  void runAction(async () => {
                    await createGeneralInquiry(
                      {
                        text: inquiryText,
                        ...(callbackCtx.citySelectionRequired && selectedCityId ? { cityId: selectedCityId } : {}),
                      },
                      crypto.randomUUID(),
                    );
                    setInquiryText('');
                    setFeedback({ role: 'status', message: 'Обращение отправлено.' });
                    setOpenTasks((await readOpenContactTasks()).items);
                  });
                }}
              >
                <label htmlFor="client-inquiry-text">Текст обращения</label>
                <textarea
                  id="client-inquiry-text"
                  value={inquiryText}
                  onChange={(e) => { setInquiryText(e.target.value); }}
                />
                <button type="submit" disabled={busy}>Отправить обращение</button>
              </form>

              {callbackCtx.numberPeriodId && callbackCtx.numberCurrent && (
                <div>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmOwnCall}
                      onChange={(e) => { setConfirmOwnCall(e.target.checked); }}
                    />
                    Подтверждаю звонок на свой номер {callbackCtx.maskedNumber}
                  </label>
                  <button
                    type="button"
                    disabled={busy || !confirmOwnCall}
                    onClick={() => {
                      const periodId = callbackCtx.numberPeriodId;
                      if (!periodId) { return; }
                      void runAction(async () => {
                        await requestCallback(
                          {
                            numberPeriodId: periodId,
                            confirmCallToOwnNumber: confirmOwnCall,
                            ...(callbackCtx.citySelectionRequired && selectedCityId ? { cityId: selectedCityId } : {}),
                          },
                          crypto.randomUUID(),
                        );
                        setFeedback({ role: 'status', message: 'Запрос на обратный звонок создан.' });
                        setOpenTasks((await readOpenContactTasks()).items);
                      });
                    }}
                  >
                    Заказать звонок
                  </button>
                </div>
              )}
            </div>
          )}

          {openTasks && (
            <ul>
              {openTasks.map((t) => (
                <li key={t.taskId}>
                  {t.kind} · {t.state} · {t.createdAt}{' '}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void runAction(async () => {
                        await withdrawContactTask(t.taskId);
                        setOpenTasks((await readOpenContactTasks()).items);
                      });
                    }}
                  >
                    Отозвать
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {tab === 'settings' && (
        <section className="panel" aria-label="Настройки номера и группы">
          <h2>Настройки видимости и уведомлений</h2>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void runAction(async () => {
                const [vis, notif] = await Promise.all([
                  getVisibilitySettings(),
                  getNotificationSettings(),
                ]);
                setVisibility(vis);
                setNotifications(notif);
              });
            }}
          >
            Загрузить настройки
          </button>

          {visibility && (
            <div>
              <h3>Видимость в группе (v{visibility.version})</h3>
              {(
                [
                  ['addressVisible', 'Показывать адрес'],
                  ['contactsVisible', 'Показывать контакты'],
                  ['filesVisible', 'Показывать файлы'],
                  ['messagesVisible', 'Показывать переписку'],
                  ['manageAllowed', 'Разрешить управление моими заявками'],
                  ['notifyOthers', 'Уведомлять участников группы'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} style={{ display: 'block' }}>
                  <input
                    type="checkbox"
                    checked={visibility.settings[key]}
                    onChange={(e) => {
                      setVisibility({
                        ...visibility,
                        settings: { ...visibility.settings, [key]: e.target.checked },
                      });
                    }}
                  />
                  {label}
                </label>
              ))}
              <button
                type="button"
                disabled={busy || !visibility.etag}
                onClick={() => {
                  if (!visibility.etag) { return; }
                  const etag = visibility.etag;
                  void runAction(async () => {
                    setVisibility(await updateVisibilitySettings(visibility.settings, etag));
                    setFeedback({ role: 'status', message: 'Настройки видимости сохранены.' });
                  });
                }}
              >
                Сохранить видимость
              </button>
            </div>
          )}

          {notifications && (
            <div>
              <h3>Резервные уведомления (v{notifications.version})</h3>
              <label>
                <input
                  type="checkbox"
                  checked={notifications.enabled}
                  onChange={(e) => {
                    setNotifications({ ...notifications, enabled: e.target.checked });
                  }}
                />
                Включить резервные уведомления
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void runAction(async () => {
                    setNotifications(await setReserveNotifications(notifications.enabled, notifications.version));
                    setFeedback({ role: 'status', message: 'Настройки уведомлений сохранены.' });
                  });
                }}
              >
                Сохранить уведомления
              </button>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
