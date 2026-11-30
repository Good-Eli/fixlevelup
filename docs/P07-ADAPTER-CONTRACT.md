# P07 — контракт адаптеров Telegram, VK и MAX

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [P07-TG-SPEC](P07-TG-SPEC.md), [P07-VK-SPEC](P07-VK-SPEC.md), [P07-MAX-SPEC](P07-MAX-SPEC.md), [возможности платформ](P07-PLATFORMS.md), [ядро контракта](P07-CORE-CONTRACT.md), [API §11.1–11.6](API.md#111-общая-модель-и-endpoints), [DECISIONS ADR19/AS-MAX-01/Q21/Q22](DECISIONS.md#20-решения-владельца-r32).

**Граница документа.** Это проект, не реализация. Адаптеров в коде нет: в `apps/api/src` не найдено ни одного маршрута приёма webhook, а перечень действующих маршрутов приёма ограничен публичной формой, сессией формы, CRM и дашбордом ([http.ts:142-144](../apps/api/src/requests/intake/http.ts#L142)). Очередь исходящих событий существует, но обработчиков доставки нет: карта обработчиков пуста ([worker.module.ts:34-35](../apps/api/src/worker.module.ts#L34)), и это заявлено прямо ([outbox-worker.ts:14](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L14)).

---

## 1. Статус и область

### 1.1. Роль адаптера

Адаптер — **единственная доверенная граница** между платформой и доменом (ядро §2.1). Он делает ровно три вещи:

1. аутентифицирует платформенное событие;
2. нормализует вход в `provider + connection + subject`;
3. вызывает общие application-команды ядра.

### 1.2. Что адаптер не делает

| Запрет | Почему |
|---|---|
| не решает правила заявок: статусы, переходы, приоритеты, очереди | правила живут в реестре workflow и в ядре; адаптер не знает `RequestStatus` |
| не считает цены, сметы, скидки, сроки | это P11A/P04; адаптер передаёт только факт действия |
| не хранит состояние домена: заявки, согласия, привязки, историю | состояние принадлежит `foundation`; адаптер владеет только транспортом и inbox |
| не проверяет доказательство номера вместо сервера | проверка метода, свежести, принадлежности endpoint и подключения выполняется сервером (ядро §2.2) |
| не выдаёт грант, согласие или доступ к истории | грант создаётся доменной командой после подтверждения исходной F-сессии (API §11.2) |
| не выбирает получателя уведомления | маршрут выбирает P07-05 по предпочтению заявки и праву связи |
| не пишет `PASS`, `VERIFIED`, `ready` | это P07-ADM через evidence-команды ([контракт 06](P07-06-CONTRACT.md)) |

### 1.3. Общая схема

```
platform ──webhook──▶ adapter.verifyInbound ──▶ inbox(dedupe) ──▶ worker
                                                                  │
                                       ┌──────────────────────────┴───────────────┐
                                       ▼                                          ▼
                            application-команда ядра                    outbox (доставка)
                            (CreateRepair, CancelRequest, …)           adapter.send → SENT/FAILED/UNKNOWN
```

Транспортный ACK платформе выдаётся после durable приёма, но **до** результата доменной команды (API §11.4). Домен и outbox пишутся одной транзакцией: событие, аудит, outbox и receipt создаются вместе ([effects.ts:96-115](../apps/api/src/requests/intake/effects.ts#L96)).

---

## 2. Общий интерфейс адаптера

```ts
export type ChannelProvider = 'TG' | 'VK' | 'MAX';
export type ChannelProofMethod = 'TG_CONTACT_REQUEST' | 'MAX_BOT_CONTACT' | 'MAX_MINIAPP_CONTACT' | 'VK_MINIAPP_CONTACT' | 'SYNTHETIC_TEST';
export type SendOutcome = 'SENT' | 'FAILED' | 'UNKNOWN';
export type InboundKind = 'MESSAGE' | 'CALLBACK' | 'CONTACT' | 'PERMISSION' | 'LIFECYCLE' | 'HANDSHAKE';

/** Нормализованное проверенное событие. Поля заполняются только из аутентифицированного контекста. */
export interface VerifiedEvent {
  readonly provider: ChannelProvider;
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly subject: string;            // неизменяемый ID аккаунта платформы, decimal string для int64
  readonly externalEventId: string;    // ID события платформы в пространстве подключения
  readonly kind: InboundKind;
  readonly receivedAt: string;         // ISO-8601 UTC, серверное время приёма
  readonly payloadSha256: string;      // 64 hex по сырому событию, без сохранения сырого тела
  /**
   * D55: разобранное доказательство, если событие его несёт. Извлекается ДО записи в inbox
   * и сохраняется вместе с событием — сырое тело после ACK недоступно.
   */
  readonly proof: ExtractedProof | null;
  /** D61: конец окна и вердикт зафиксированы при приёме, вместе с receivedAt. */
  readonly proofAdmission: Readonly<{ validUntil: string; fresh: boolean }> | null;
  readonly raw: unknown;               // доступно только внутри процесса приёма, не логируется
}

/**
 * D55: минимальный набор, достаточный для обработки после перезапуска.
 * Номер хранится в зашифрованном виде существующей схемой, не открытым текстом.
 */
export interface ExtractedProof {
  readonly method: ChannelProofMethod;
  readonly numberE164: string;         // нормализован адаптером; в inbox шифруется
  readonly issuedAt: string;
  readonly senderLink: SenderLinkEvidence;
  /** Платформенный срок жизни доказательства, если платформа его сообщает. */
  readonly platformExpiresAt: string | null;
}
/** Сырой вход до проверки. Тело ограничено по размеру до чтения. */
export interface InboundRequest {
  readonly connectionId: string;      // из пути маршрута, не из тела
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
  readonly sourceAddress: string;     // только для лимитов и аудита, не для решения о доверии
}

/** Маршрут доставки выбирает домен; адаптер его не пересчитывает. */
export interface SendRoute {
  readonly provider: ChannelProvider;
  readonly connectionId: string;
  readonly endpointId: string;
  readonly address: string;           // peer/chat id как десятичная строка
  readonly purpose: 'SERVICE' | 'AUTH' | 'INTERACTIVE';
  readonly routingGeneration: number;
  readonly idempotencyRef: string;    // стабильная ссылка операции для платформенного ID
}

/** Сообщение строится из утверждённого шаблона; произвольный текст не передаётся. */
export interface OutboundMessage {
  readonly templateCode: string;
  readonly templateVersion: number;
  readonly body: Uint8Array;          // уже отрендеренный безопасный текст
  readonly actionTokens: readonly string[];
  /** Детерминированный ключ попытки: известен ДО отправки (D39). */
  readonly reconciliationKey: string;
}

export interface AdapterCapabilities {
  readonly provider: ChannelProvider;
  /** Может ли платформа дать подтверждённый контакт и каким именно методом. */
  readonly contactProof: {
    readonly available: boolean;
    readonly method: ChannelProofMethod | null;
    readonly requiresPrivateChat: boolean;
    readonly requiresUserAction: boolean;
    readonly requiresSignedLaunchParams: boolean;
  };
  /** Состав транспортного ключа дедупликации и его гарантии. */
  readonly dedupe: { readonly key: readonly string[]; readonly monotonic: false; readonly scope: 'CONNECTION' };
  /** Ответ на нажатие кнопки: поддержка и срок жизни токена действия. */
  readonly answer: { readonly supported: boolean; readonly tokenTtlSeconds: number | null };
  /** Исходящая отправка: предел и вид платформенной идемпотентности. */
  readonly send: { readonly maxBytes: number; readonly idempotency: 'PLATFORM_ID' | 'NONE' };
  /** Поддерживает ли платформа уточнение статуса после отправки (D34). */
  readonly deliveryStatusQuery: boolean;
  /** Принимает ли платформа наш ключ сверки при отправке и поиске (D39). */
  readonly reconciliationKeySupport: boolean;
  /** Поддерживает ли платформа подсказку лимита повтора (`retry_after`, `retryAfterMs`). */
  readonly rateLimitHints: boolean;
}

export interface Adapter {
  /** Подпись/секрет/схема. Отказ при любом несовпадении, до любых побочных эффектов. */
  verifyInbound(raw: InboundRequest): Promise<VerifiedEvent>;
  /** Доказательство номера из проверенного события либо null, если применимого нет. */
  extractProof(event: VerifiedEvent): ChannelProof | null;
  /** Исходящая доставка по выбранному доменом маршруту. */
  send(route: SendRoute, message: OutboundMessage): Promise<SendResult>;
  /** Уточнение статуса ранее отправленного сообщения. Возможен не на всех платформах. */
  queryDelivery(route: SendRoute, query: DeliveryQuery): Promise<DeliveryStatus>;
  /** Транспортная дедупликация ДО бизнес-обработки. */
  dedupeKey(event: VerifiedEvent): string;
  /** Статические возможности конкретного подключения. */
  capabilities(): AdapterCapabilities;
}
```

**`queryDelivery` нужен для отложенного уточнения.** Когда `send` вернул `UNKNOWN`, у обработчика P07-05 есть два пути: оставить попытку неизвестной или перепроверить статус. Второй требует отдельного метода, потому что `send` уже завершился и повторять его нельзя.

```ts
/** Запрос уточнения: ключ сверки известен ДО отправки, внешний id — обычно нет. */
export interface DeliveryQuery {
  readonly reconciliationKey: string;
  /** Заполняется, только если платформа вернула его несмотря на UNKNOWN. */
  readonly externalMessageId: string | null;
}

export type DeliveryStatus =
  | 'DELIVERED'     // платформа подтверждает доставку
  | 'NOT_DELIVERED' // платформа подтверждает недоставку
  | 'UNKNOWN';      // платформа не знает или не умеет отвечать
```

**Почему запрос не сводится к внешнему идентификатору.** Прежняя подпись `queryDelivery(route, externalMessageId)` была невыполнима ровно в том случае, ради которого метод вводился: при `UNKNOWN` платформа не вернула идентификатор — иначе исход был бы известен. Ключ сверки детерминирован для попытки и сохраняется до отправки, поэтому он есть всегда.

Поля `deliveryStatusQuery` и `rateLimitHints` объявлены в `AdapterCapabilities` выше, отдельной копией интерфейса не дублируются.

Правило: если `deliveryStatusQuery === false`, обработчик не вызывает метод и не делает вид, что уточнил. `UNKNOWN` остаётся `UNKNOWN` — это честный результат, а не сбой.

**Возврат `send` — не строка, а результат.** Прежняя редакция возвращала только `SendOutcome`, но P07-05 требует внешний идентификатор для `SENT` и признаки для обработки временного отказа. Одного статуса для этого недостаточно: без `externalMessageId` нельзя сопоставить отправку с событием платформы, а без `retryAfterMs` нельзя отличить «повторить через минуту» от «повторять бессмысленно».

```ts
export interface SendResult {
  readonly outcome: SendOutcome;   // объявлен выше
  /** Возвращается платформой при SENT; основание для notification_attempts.external_message_id. */
  readonly externalMessageId: string | null;
  /** Временный лимит платформы: повтор возможен после паузы. */
  readonly retryAfterMs: number | null;
  /** Классификация отказа платформы; в лог и аудит попадает только код, не текст ответа. */
  readonly failureKind: SendFailureKind | null;
}

export type SendFailureKind =
  | 'RATE_LIMIT'          // платформа просит подождать, повтор осмыслен
  | 'TEMPORARY'           // сетевой сбой, таймаут, 5xx — повтор осмыслен
  | 'PERMANENT'           // 4xx по существу запроса — повтор бессмысленен
  | 'BLOCKED'             // пользователь заблокировал бота или удалил диалог
  | 'UNKNOWN_OUTCOME';    // отправлено, но подтверждения нет — повтор только после сверки
```

Обязательные соотношения, проверяемые тестом интерфейса:

| `outcome` | `externalMessageId` | `failureKind` |
|---|---|---|
| `SENT` | обязан быть | `null` |
| `FAILED` | `null` | обязан быть, не `UNKNOWN_OUTCOME` |
| `UNKNOWN` | `null` | только `UNKNOWN_OUTCOME` |

Правила интерфейса:

| Метод | Обязательство | Нарушение |
|---|---|---|
| `verifyInbound` | чистая проверка: подпись, секрет, подключение, схема, версия протокола; при отказе — исключение без записи в inbox | приём неподписанного события |
| `extractProof` | возвращает `null`, если применимого штатного подтверждения в событии нет; не конструирует доказательство из номера в тексте, из формы, из CRM или из ссылки | `CHANNEL_PROOF_REQUIRED` от сервера |
| `send` | классифицирует ответ платформы в три исхода и заполняет `externalMessageId`/`failureKind`; не повторяет отправку самостоятельно | двойная внешняя доставка |
| `dedupeKey` | строится только из проверенных полей (`connectionId`, внешний ID события, при необходимости `group_id`) | подавление чужого события или пропуск дубля |
| `capabilities` | статичны для подключения; не зависят от текущего запроса и не выдаются за доказательство | подмена readiness |

**Кто решает про повтор.** Адаптер только сообщает факты: исход, лимит, природу отказа. Решение о повторе принимает обработчик P07-05 по `failureKind` и `retryAfterMs` ([P07-05 §4.2](P07-05-CONTRACT.md#42-требования-к-обработчику)). Адаптер, который сам решает повторить, нарушает правило одной внешней доставки на операцию.

`ChannelProof` — тип ядра (ядро §2.2): `provider`, `connectionId`, `subject`, `method`, `number` (E.164), `payloadSha256`, `issuedAt` и **обязательное** `senderLink`. Адаптер не добавляет в него полей и не расширяет набор методов.

`senderLink` заполняется адаптером из проверенного контекста и обязан соответствовать методу:

| Метод | `senderLink.kind` | Откуда берётся |
|---|---|---|
| `TG_CONTACT_REQUEST` | `TG_USER_ID_MATCH` | `contact.user_id` и `message.from.id` из одного события; равенство проверяет адаптер, повторно — сервер |
| `MAX_BOT_CONTACT` | `MAX_BOT_HMAC` | результат проверки `HMAC-SHA256(access_token, vcf_info) === hash` |
| `MAX_MINIAPP_CONTACT` | `MAX_MINIAPP_HMAC` | результат проверки HMAC по `authDate`/`phone`/`userId` |
| `SYNTHETIC_TEST` | `SYNTHETIC` | только в синтетической композиции |

Адаптер не может вернуть `senderLink` с неподходящим `kind`: сервер отклоняет такое доказательство как `CHANNEL_PROOF_REQUIRED`, а БД дополнительно не примет строку из-за `channel_proofs_sender_link_check`.

### 2.1. Нормализация входа

Адаптер приводит платформенное событие к тройке `provider + connection + subject`. Разделение полей обязательно: ядро §1.1 запрещает выводить одну сущность из другой.

| Поле | Источник в Telegram | Источник в VK | Источник в MAX |
|---|---|---|---|
| `provider` | константа адаптера | константа адаптера | константа адаптера |
| `connectionId` | путь маршрута, сверенный с секретом webhook | путь маршрута, сверенный с `group_id` | путь маршрута, сверенный с секретом |
| `subject` | `message.from.id` / `callback_query.from.id`, десятичная строка | `user_id` события либо `vk_user_id` из проверенных launch params | `user_id` из Update либо `userId` из проверенного `WebAppData` |
| адрес доставки | `chat.id` приватного чата | `peer_id` | `chat_id` |
| `externalEventId` | `update_id` | внешний `event_id` Callback API | составной ID по типу события |
| токен действия | `callback_query.id` | `object.event_id` нажатия | `callback_id` |

Правила нормализации:

1. `subject` и адрес доставки никогда не смешиваются: один и тот же человек может писать из разных чатов, а `peer_id` не является идентичностью (API §11.1, «endpoint не создаётся из произвольного peer ID»).
2. `subject` — неизменяемый ID аккаунта платформы. Он не пересчитывается при смене номера, при объединении групп и при повторной выдаче номера (ядро §1.1).
3. Отсутствие обязательного поля — отказ нормализации (`400`), а не подстановка значения из другого поля.
4. `payloadSha256` считается по сырому телу до нормализации; он входит в доказательство и позволяет доказать, что домен получил именно это событие, не сохраняя тело.
5. `kind='HANDSHAKE'` (подтверждение подключения VK) не порождает доменного эффекта и не попадает в inbox как бизнес-событие.

---

## 3. Общие инварианты для всех трёх каналов

1. **Durable приём и dedupe предшествуют обработке.** Событие сохраняется в inbox атомарно с проверкой ключа; при недоступной БД платформа получает retryable отказ, а не ложный успех (API §11.4). Обратное — обработка без записи — запрещено.
2. **ACK отделён от результата доменной команды.** Ответ платформе подтверждает только приём. Он не означает создания заявки, выдачи гранта, согласия или успешной доставки. Для кнопок это снимает ожидание интерфейса и не более (API §11.4).
3. **Результат команды и результат доставки учитываются раздельно.** Доменный эффект фиксируется receipt’ом и outbox-событием ([effects.ts:96-115](../apps/api/src/requests/intake/effects.ts#L96)); доставка имеет собственный исход. `UNKNOWN` не считается недоставкой и не запускает параллельную отправку в другой канал (API §11.1).
4. **Одинаковый набор команд и тестов на всех каналах.** Различаются только способ аутентификации endpoint, передача контакта, транспортные события, элементы интерфейса и особенности доставки ([сценарии §10](P07-SCENARIOS.md#10-организация-последующей-реализации)). Доменных «веток под Telegram» не существует.
5. **Никаких платформенных секретов в логах.** Не логируются: сырое обновление, `peer_id`, текст сообщения, `initData`, action-токены, токен бота, VCF, сырые launch params (API §11.4). Логирует только `SafeLogger` безопасными событиями.
6. **Повтор и переупорядочивание ожидаемы.** Общего порядка провайдеров нет; порядок не выводится из времени HTTP-доставки (API §11.4). Ресурсные версии и optimistic-проверки защищают домен.
7. **Попытки ограничены и завершаются.** Транспортный обработчик после исчерпания попыток ставит `FAILED` с безопасным кодом ([outbox-store.ts:20](../apps/api/src/infrastructure/outbox/outbox-store.ts#L20), [outbox-store.ts:52-57](../apps/api/src/infrastructure/outbox/outbox-store.ts#L52)); «вечный» outbox запрещён.
8. **Повтор с новым доказательством — тот же результат.** Канонический интент актора `C` строится из стабильного доменного объекта, а не из проводного тела: `provider`, `connectionId`, `subject`, `issuedAt` и `payloadSha256` в него не входят (ядро §7.2). Адаптер обязан передавать содержимое заявки без транспортных полей, иначе законный повтор после истечения срока доказательства получит ложный `IDEMPOTENCY_KEY_REUSED`.

---

## 4. Различия платформ

### 4.1. Матрица

Проверено по официальной документации 30.11.2026. «Неизвестно» означает, что документация не даёт достаточной гарантии, а не что функциональности нет.

| Аспект | Telegram | VK | MAX |
|---|---|---|---|
| Версия API | Bot API 10.5 | схема 5.199; версия сервера — из настроек сообщества | в `Update` не указана; API host `platform-api2.max.ru` |
| Аутентификация входа | `X-Telegram-Bot-Api-Secret-Token` нужного подключения ([TG §17](P07-TG-SPEC.md#L17)) | confirmation отдельно от обычных событий; затем `secret` + `group_id` + `v` ([VK §17](P07-VK-SPEC.md#L17)) | `X-Max-Bot-Api-Secret`; HMAC-подпись тела **не документирована** ([MAX §17](P07-MAX-SPEC.md#L17)) |
| Ключ дедупликации | `(bot_id, update_id)` | `(group_id, event_id)` | единого `update_id` нет; составной ключ по типу события |
| Подтверждение контакта | `TG_CONTACT_REQUEST`: только при `contact.user_id === from.id` | `VK_MINIAPP_CONTACT` — **зарезервирован, не принимается** | `MAX_BOT_CONTACT` (VCF + HMAC) либо `MAX_MINIAPP_CONTACT` (HMAC по параметрам) |
| Что доказывает | номер принадлежит отправителю в текущем запросе | — | номер связан с профилем при проверенном HMAC |
| Формат номера | `String`; E.164 **не гарантирован** | `String`; E.164 не гарантирован | VCF либо `String`; нормализуется отдельно |
| Ограничение | `contact.user_id` опционален; отсутствие = нет доказательства | обычный бот номер не получает вообще | другой номер требует нового профиля; использование ограничено текущим ботом |
| Ответ на действие | `answerCallbackQuery` | `messages.sendMessageEventAnswer` по `object.event_id`, ~1 минута | provider-specific ответ |
| Исходящее | `sendMessage`, учёт `retry_after` | `messages.send` + ненулевой `random_id` | `POST /messages`; 30 rps API, 2 сообщения/с в диалог |
| Повторы доставки | количество и интервалы **не опубликованы** | точные интервалы **не подтверждены** | до 10, экспоненциально: 60 → 150 → 375 с; отписка после 8 ч без успеха |
| Таймаут ответа | не опубликован | не опубликован | 200 в течение 30 с |
| Хранение необработанных | не более 24 часов | не опубликовано | не опубликовано |
| Отзыв права связи | блокировка бота пользователем | `message_deny`/`message_allow`, `isMessagesFromGroupAllowed` | `bot_stopped`, `dialog_removed` |

### 4.2. Telegram — `TG_CONTACT_REQUEST`

1. Доказательство формируется только из контактного события в **приватном** чате, где `contact.user_id` совпадает с идентификатором отправителя. Контакт другого пользователя и пересланный контакт доказательством не являются.
2. **`contact.user_id` опционален по схеме Bot API.** Поэтому три исхода различаются строго:
   - `user_id` есть и равен `from.id` → доказательство;
   - `user_id` есть и не равен → отказ, переслан чужой контакт;
   - `user_id` отсутствует → отказ, происхождение не подтверждено.

   Отсутствие поля **нельзя** трактовать как подтверждение. Нажатие кнопки запроса контакта само по себе доказательством не является.
3. Значение без проверяемой связи с отправителем (текст, номер из формы, номер из CRM) отклоняется сервером как `CHANNEL_PROOF_REQUIRED`.
4. `update_id` — ключ дедупликации, а не монотонные часы. Telegram не обещает его глобальную уникальность между разными ботами, поэтому ключ включает `bot_id`.
5. `phone_number` имеет тип `String`; E.164 не гарантирован. Нормализация — обязанность адаптера, исходная строка канонической записью не считается.
6. Идентификаторы передаются десятичными строками; JavaScript `number` для ID платформы запрещён — тот же принцип, что для `telegramUserId` staff-сессии ([principal.ts:20-26](../apps/api/src/authz/principal.ts#L20)).
7. Срок действия кнопки запроса контакта в Bot API не описан; отдельного TTL у запроса нет. Наш срок 15 минут относится к доказательству, а не к кнопке.

**Открытый риск.** Официальная схема не гарантирует наличие `user_id` именно для собственного контакта во всех клиентах. Код пишется сразу по строгому правилу (без `user_id` — отказ), но перед публикацией нужен воспроизводимый тест: собственный контакт и чужой контакт на актуальных Android, iOS и Desktop. Если на каком-то клиенте собственный контакт приходит без `user_id`, этот клиент не сможет создать заявку через бота — это видимый дефект, а не скрытая дыра.

### 4.3. VK — `VK_MINIAPP_CONTACT` зарезервирован, но не принимается

1. Подтверждение подключения обрабатывается отдельным путём и не является обычным событием.
2. Обычное событие принимается только после проверки подключения, сообщества, секрета и согласованной версии формата.
3. **Обычный бот сообщества номер не получает.** `message_new` с `client_info` не содержит телефона; номер, переданный текстом или вложением, доказательством не является.
4. `VKWebAppGetPhoneNumber` существует и возвращает номер с подписью: подпись строится из App ID, секрета API приложения, User ID, имени поля `phone_number` и значения номера, проверяется на сервере.
5. **Но форма ответа расходится.** Типы `vk-bridge` объявляют `is_verified`; в открытом изменении официального репозитория отмечено, что на Web и `m.vk.ru` возвращается `isValid`. Типы, тестовый snapshot и фактический ответ целевых клиентов нельзя считать взаимозаменяемыми.
6. Поэтому `VK_MINIAPP_CONTACT` отклоняется ограничением БД ([ядро §2.5](P07-CORE-CONTRACT.md#25-vk-mini-app-метод-зарезервирован-но-не-принимается)).
7. **Решение владельца (D22): VK не участвует в оформлении заявки из бота в первой версии.** Заявка от VK-пользователя создаётся только через сайт, как обычная веб-заявка с F-сессией. Оформление в VK-боте — отдельный подэтап после живого теста признака верификации.
8. Включение метода — отдельное решение после живого теста на целевых клиентах с записью версии и разбором фактического ответа. Отсутствующий или неизвестный признак верификации **не** трактуется как `true`.
9. Проверка launch params — отдельная операция: подпись параметров запуска не заменяет проверку подписи телефона. Для запуска проверяется подпись и устанавливается достоверный `vk_user_id`; для телефона — отдельный `sign` с секретом приложения.
10. Субъект и адрес доставки учитываются раздельно: `user_id` и `peer_id` не взаимозаменяемы.
11. Для повторной попытки отправки используется один ненулевой `random_id` на элемент outbox; `0` отключает проверку уникальности и запрещён (API §11.4).

**Не подтверждено.** Точные интервалы повторов Callback API (10 с → 3 мин → 10 мин → 30 мин → 1 час) и применение `Retry-After` не подтверждены актуальным официальным источником. Не закладывать их как контракт платформы; количество и интервалы считаются неизвестными до capture-теста.

### 4.4. MAX — `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT`

1. Два разных метода, а не один: `MAX_BOT_CONTACT` (VCF-вложение с проверкой `hash`) и `MAX_MINIAPP_CONTACT` (`phone`, `authDate`, `hash`). Разделены, потому что источники доверия разные и отрицательные варианты проверяются по-разному. Смешивать их в одном доказательстве запрещено.
2. **Контакт бота.** Сервер вычисляет `HMAC-SHA256(access_token, vcf_info)` и сравнивает с присланным `hash`. Хешируется **исходная** строка `vcf_info`, а не пересобранная из извлечённого номера; переводы строк обрабатываются ровно так, как в документации. Обычная пересылка контакта из телефонной книги `hash` не содержит и доказательством не является.
3. **Mini App.** `window.WebApp.requestContact()` возвращает `phone`, `authDate`, `hash`. Строка для HMAC строится из `authDate`, `phone`, `userId` в алфавитном порядке, пары `key=value` через перевод строки, `phone` без ведущего `+`. `userId` берётся из проверенных launch/init data, а не из клиентского значения. При отказе пользователя платформа возвращает `user_refused_provide_phone_number`.
4. `int64` сохраняются без потери точности при разборе и приводятся к десятичной строке до доменного входа. Разные значения вне диапазона безопасных JS-чисел обязаны остаться разными.
5. **Дедупликация.** Единого `update_id` в документированной модели нет. Ключ собирается из идентификатора конкретного события: `message.body.mid`, `callback.callback_id`, `message_removed.message_id` — вместе с `chat_id` и типом события, где требуется. Для событий без устойчивого ID — отдельная политика fingerprint и ограниченное окно. Один `timestamp` как ключ запрещён.
6. **Вебхук.** Только HTTPS и порт 443; самоподписанные сертификаты не поддерживаются с 25.05.2026. Ответ 200 в течение 30 с. Секрет задаётся при создании подписки и приходит в `X-Max-Bot-Api-Secret` — это проверка общего секрета, а не криптографическая подпись тела каждого события.
7. **Повторы.** До 10 попыток, экспоненциальный интервал, первые — 60, 150, 375 секунд. Если за 8 часов нет успешного ответа, подписка отписывается автоматически. Это ограничение доставки, а не повод дублировать доменную команду.
8. `bot_stopped` и `dialog_removed` закрывают дальнейшие отправки; возобновление требует актуального допуска.
9. При смене номера MAX используется новый профиль и проверяется новый endpoint. Смена профиля сама по себе не доказывает перевыдачу. При том же номере действуют Б2/Б3/Б3.1 по правилам P07-02 и режима канала. При разных номерах и доступе к прежнему аккаунту применим Г1. Б4 требует подтверждённой перевыдачи номера другому абоненту ([MAX SPEC](P07-MAX-SPEC.md#L21), [сценарии](P07-SCENARIOS.md#L259)).
10. Лимиты: 30 запросов/с к API и не более 2 сообщений/с в один диалог. Это лимит исходящих вызовов, а не опубликованный лимит входящих событий.
11. Изолированные тесты выполняются на fixtures без регистрации, токена и сети (AS-MAX-01).

**Ограничение использования данных.** MAX прямо устанавливает: полученные номер и контакт можно использовать только для взаимодействия с текущим ботом или текущим Mini App. Техническая проверка `hash` подтверждает принадлежность номера профилю, но **не** даёт права на межканальную идентичность.

Решение владельца (D19, затем D24): межканальное использование включается по **отдельному согласию клиента** `CROSS_CHANNEL_IDENTITY`. Без действующего согласия привязка MAX остаётся `LOCAL_ONLY` ([ядро §2.6–2.8](P07-CORE-CONTRACT.md#26-ограничение-max-на-использование-номера-решение-d19)).

**Честно о правовом статусе.** Официальная документация MAX не подтверждает, что согласие клиента снимает ограничение платформы. Владелец принял этот риск осознанно (D24). Что из этого следует для кода:

1. Технически механизм не зависит от того, признаёт ли MAX такое согласие: `cross_channel_mode` и `CROSS_CHANNEL_IDENTITY` работают одинаково.
2. Если MAX займёт иную позицию, переключение делается конфигурацией: все MAX-привязки переводятся в `LOCAL_ONLY` без миграции данных и без изменения кода.
3. До появления первого реального MAX-пользователя откат стоит ноль. Поэтому реализация не откладывается, но и не объявляется юридически подтверждённой.
4. Ограничение фиксируется в аудите: каждая привязка MAX хранит, на каком основании получен режим `ALLOWED`.

---

## 5. Порядок обработки входящего события

| № | Шаг | Точка отказа | Ответ платформе |
|---|---|---|---|
| 1 | приём HTTP: TLS, метод, размер тела, content-type | нарушен контракт запроса | `400`, тело не читается |
| 2 | выбор подключения по `connectionId` из пути | подключение неизвестно или `SUSPENDED` | `404`/`503`, без деталей |
| 3 | `verifyInbound`: подпись/секрет, `group_id`, версия протокола, схема | подпись неверна, схема не поддержана | `401`/`403`; схема — `400` |
| 4 | нормализация в `VerifiedEvent`; `payloadSha256`; **извлечение `proof`** | ID не приводится к строке, обязательное поле отсутствует, доказательство не разбирается | `400` |
| 5 | `dedupeKey` и запись в inbox атомарно — **вместе с разобранным доказательством** | БД недоступна | retryable `5xx`, не ложный успех |
| 6 | ACK платформе (durable приём) | — | `2xx` (VK — `ok`, TG — `200`, MAX — по протоколу) |
| 7 | передача сохранённого доказательства домену (из inbox, не из `raw`) | доказательства нет | ACK уже выдан; отказ уходит в доменный ответ |
| 8 | вызов application-команды ядра с actor `C` и `principal='C:<endpoint>'` | правило/версия/идемпотентность | доменный код (ядро §11) |
| 9 | запись receipt + аудит + outbox в одной транзакции | сбой транзакции | эффекта нет; повтор события безопасен |
| 10 | исходящая доставка worker’ом через `send` | отказ, лимит, таймаут | `SENT`/`FAILED`/`UNKNOWN` в P07-05 |
| 11 | ответ на действие (кнопку), если предусмотрен | истёк токен действия | безопасное «получено/обрабатывается» |

Правила: шаги 1–4 не имеют побочных эффектов; шаг 5 — единственная точка записи входа; шаг 6 никогда не ждёт шаг 8; шаг 11 не является подтверждением доменного результата.

### 5.0. Таблица `channel_inbox` (D68)

**Проблема.** Контракт адаптеров ссылается на `foundation.channel_inbox` в шагах 5–7 и добавляет в неё полтора десятка колонок, но самой таблицы нет ни в одной миграции P05 и ни в одном P07-контракте. Без неё шаг 5 писать некуда, а все `ALTER TABLE` из §5.1–5.2 падают на «relation does not exist».

Миграция **042** создаёт базовую таблицу; колонки доказательства и текста добавляются в ней же, а не отдельными `ALTER` в других документах.

```sql
-- 042 · durable inbox: единственная точка записи входящего события.
CREATE TABLE foundation.channel_inbox (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    environment       varchar(16) NOT NULL,
    subject           varchar(160) NOT NULL,
    external_event_id varchar(160) NOT NULL,
    event_kind        varchar(16) NOT NULL,
    dedupe_key        varchar(200) NOT NULL,
    payload_sha256    varchar(64) NOT NULL,
    received_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    state             varchar(16) NOT NULL DEFAULT 'RECEIVED',
    processed_at      timestamptz,
    CONSTRAINT channel_inbox_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_inbox_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_inbox_kind_check CHECK (
        event_kind IN ('MESSAGE','CALLBACK','CONTACT','PERMISSION','LIFECYCLE','HANDSHAKE')),
    CONSTRAINT channel_inbox_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_inbox_state_check CHECK (
        state IN ('RECEIVED','PROCESSED','FAILED','IGNORED')),
    CONSTRAINT channel_inbox_processed_check CHECK (
        (state IN ('PROCESSED','FAILED','IGNORED')) = (processed_at IS NOT NULL))
);
-- D68: транспортная дедупликация. Одно событие платформы — одна строка.
CREATE UNIQUE INDEX channel_inbox_dedupe_key
    ON foundation.channel_inbox(connection_id, dedupe_key);
CREATE INDEX channel_inbox_pending_idx
    ON foundation.channel_inbox(connection_id, received_at) WHERE state = 'RECEIVED';

REVOKE ALL ON foundation.channel_inbox FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.channel_inbox TO fixlevelup_runtime;
GRANT UPDATE(state,processed_at) ON foundation.channel_inbox TO fixlevelup_runtime;
```

Правила:

1. **`dedupe_key` — транспортный ключ**, а не доменный: `(connectionId, update_id)` для Telegram, `(connectionId, event_id)` для VK/MAX. Уникальность в пространстве подключения.
2. **`payload_sha256` хранится, сырое тело — нет.** Достаточно для доказательства и для повторной доставки.
3. **`state='RECEIVED'` до обработки.** Переход в `PROCESSED` — в той же транзакции, что доменный эффект (шаг 9 §5).
4. **`IGNORED`** — событие принято, но доменного смысла не несёт (например, `LIFECYCLE`). Не ошибка.
5. **`UPDATE` ограничен `state` и `processed_at`**: тело события после записи не переписывается.

Колонки доказательства (§5.1) и текста (§5.2) добавляются в той же миграции 042 — порядок в одном файле, чтобы таблица и её поля не разъезжались по документам.

### 5.1. Восстановление после ACK (D55)

**Проблема.** Платформе отвечаем «принято» на шаге 6, а доказательство извлекали на шаге 7 из `raw`. Но `raw` доступен только внутри процесса приёма и не сохраняется. Значит после ACK и падения процесса обработать событие нечем: событие в inbox есть, а доказательства в нём нет.

**Решение:** доказательство извлекается **до** записи в inbox (шаг 4) и сохраняется вместе с событием. `raw` остаётся только для разбора в пределах запроса.

```sql
-- inbox: разобранное доказательство рядом с событием.
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_method varchar(32);
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_key_id varchar(64);
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_number_nonce bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_number_cipher bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_number_tag bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_aad_context varchar(128);
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_issued_at timestamptz;
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_expires_at timestamptz;
-- D60: для Telegram тип ядра §2.4 требует оба идентификатора, иначе после
-- перезапуска нельзя проверить, что номер принадлежит отправителю.
ALTER TABLE foundation.channel_inbox ADD COLUMN sender_link_kind varchar(32);
ALTER TABLE foundation.channel_inbox ADD COLUMN sender_link_contact_user_id varchar(64);
ALTER TABLE foundation.channel_inbox ADD COLUMN sender_link_from_id varchar(64);
ALTER TABLE foundation.channel_inbox ADD COLUMN sender_link_user_id varchar(64);
-- D61: вердикт свежести, принятый при приёме. При обработке не пересчитывается.
ALTER TABLE foundation.channel_inbox ADD COLUMN proof_fresh boolean;
ALTER TABLE foundation.channel_inbox ADD CONSTRAINT channel_inbox_proof_check CHECK (
    (proof_method IS NULL AND proof_key_id IS NULL AND proof_number_cipher IS NULL
        AND proof_issued_at IS NULL AND proof_expires_at IS NULL AND proof_fresh IS NULL)
 OR (proof_method IS NOT NULL AND proof_key_id IS NOT NULL AND proof_number_cipher IS NOT NULL
     AND sender_link_kind IS NOT NULL AND proof_issued_at IS NOT NULL
      AND proof_expires_at IS NOT NULL AND proof_fresh IS NOT NULL
      AND proof_issued_at < proof_expires_at
      AND proof_fresh = (proof_issued_at <= received_at AND received_at <= proof_expires_at)));
-- D60: каждый вид связи требует ровно своих полей.
ALTER TABLE foundation.channel_inbox ADD CONSTRAINT channel_inbox_sender_link_check CHECK (
    (sender_link_kind IS NULL
        AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL
        AND sender_link_user_id IS NULL)
 OR (sender_link_kind = 'TG_USER_ID_MATCH'
        AND sender_link_contact_user_id IS NOT NULL AND sender_link_from_id IS NOT NULL
        AND sender_link_user_id IS NULL)
 OR (sender_link_kind = 'MAX_MINIAPP_HMAC' AND sender_link_user_id IS NOT NULL)
 OR (sender_link_kind IN ('MAX_BOT_HMAC','SYNTHETIC')));
```

| Что сохраняется | Зачем |
|---|---|
| `proof_method`, `sender_link_kind` | проверить допустимость метода и вид связи номера с отправителем |
| `sender_link_contact_user_id`, `sender_link_from_id` | **Telegram:** доказать `contact.user_id = from.id` после перезапуска (ядро §2.4, D20) |
| `sender_link_user_id` | MAX Mini App: сверить пользователя HMAC-подписи |
| номер в зашифрованном виде (`key_id`, `nonce`, `cipher`, `tag`, `aad`) | вычислить digest после перезапуска, не храня номер открытым |
| `received_at`, `proof_issued_at`, `proof_expires_at`, `proof_fresh` | сохранить серверное время приёма, окно и вердикт |
| `payload_sha256` (уже был) | ключ доказательства и признак повторной доставки |

Правила:

1. **Доказательство извлекается на шаге 4**, до записи: после ACK сырого тела нет.
2. **Номер шифруется** существующей схемой (`PayloadKind='IDENTITY_PHONE'`), открытым текстом не хранится.
3. **`raw` не сохраняется** — ни в inbox, ни в логах, ни в аудите.
4. **Событие без доказательства** пишется с `proof_method IS NULL`; ограничение это разрешает.
5. **Свежесть проверяется один раз — при приёме (D61).** Прежняя редакция требовала и проверять TTL при обработке, и допускать обработку после истечения TTL из-за очереди: два взаимоисключающих правила. Теперь вердикт принимается на шаге 4, когда событие пришло, и записывается результатом.

**Свежесть доказательства: один момент проверки (D61).**

| Момент | Что проверяется | Что записывается |
|---|---|---|
| Шаг 4, приём | `validUntil = issuedAt + proofTtl`, затем `issuedAt <= receivedAt <= validUntil` | Даты и `proof_fresh` фиксируются до ACK |
| Шаг 7, обработка | Обработчик восстанавливает `ChannelProof.admission` из записи inbox. Домен проверяет доверенный вердикт и действующие права | Повторного сравнения с текущими часами нет |

Правила:

1. **Просроченное при приёме доказательство отвергается сразу** и в inbox не пишется как пригодное: `CHANNEL_PROOF_STALE` в доменном ответе.
2. **Свежее при приёме доказательство обрабатывается даже с задержкой.** Клиент не виноват, что процесс упал: он нажал кнопку вовремя.
3. **Вердикт хранится, а не пересчитывается** — иначе после перезапуска тот же вопрос решался бы по другим часам.
4. **Повторная доставка того же события** использует сохранённый вердикт: повтор не «омолаживает» доказательство и не делает его просроченным задним числом.

**Критерий приёмки:** остановить процесс сразу после ACK и возобновить — событие обрабатывается и даёт ровно один доменный результат. Отдельный тест: событие с просроченным при приёме доказательством отвергается; событие со свежим при приёме доказательством, обработанное через час, **принимается**.

### 5.2. Текст обращения: сохраняется до ACK, только подтверждённый (D65)

**Проблема.** Текстовое обращение клиента тоже приходит входящим событием. Если сохранять текст после ACK, то при падении процесса он теряется: клиент написал, платформа получила «принято», а домен ничего не узнал. Если сохранять до ACK — текст персональных данных ложится в базу до проверки, что обращение вообще допустимо.

Решение владельца разделяет два случая:

| Случай | Что происходит до ACK | Почему |
|---|---|---|
| **Подтверждённая связь** (endpoint → identity активна, согласие `GIVEN`) | текст шифруется и сохраняется в inbox вместе с событием | иначе падение процесса теряет обращение |
| **Неподтверждённая связь** | текст **не сохраняется**; в inbox пишется только событие без текста | бот сначала предлагает подтвердить номер; до подтверждения хранить нечего |

```sql
-- D65: текст обращения, сохранённый до ACK. Только для подтверждённой связи.
ALTER TABLE foundation.channel_inbox ADD COLUMN text_key_id varchar(64);
ALTER TABLE foundation.channel_inbox ADD COLUMN text_nonce bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN text_cipher bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN text_tag bytea;
ALTER TABLE foundation.channel_inbox ADD COLUMN text_aad_context varchar(128);
ALTER TABLE foundation.channel_inbox ADD CONSTRAINT channel_inbox_text_check CHECK (
    (text_key_id IS NULL AND text_nonce IS NULL AND text_cipher IS NULL
        AND text_tag IS NULL AND text_aad_context IS NULL)
 OR (text_key_id IS NOT NULL AND text_nonce IS NOT NULL AND text_cipher IS NOT NULL
     AND text_tag IS NOT NULL AND text_aad_context IS NOT NULL));
```

Правила:

1. **Проверка связи выполняется на шаге 4**, до записи: активная привязка endpoint и действующее согласие. Это чтение, а не доменная команда — побочных эффектов нет.
2. **Шифрование — существующей схемой** (`PayloadKind='DETAILS'`), как ячейки заявки. Открытым текстом не хранится нигде: ни в inbox, ни в логах.
3. **После обработки текст переносится** в `request_payload_cells` (для сообщения по заявке) или в `inquiry_payloads` (для общего обращения), а поля `text_*` в inbox **очищаются** в той же транзакции.
4. **Неподтверждённая связь** пишет событие с `text_key_id IS NULL`; ограничение это разрешает. Текст появится позже, когда клиент подтвердит номер и отправит обращение повторно — это новое событие, а не восстановление прежнего.
5. **Срок хранения остатка.** Если обработка не состоялась и текст остался в inbox, он обезличивается по общему сроку (D13); фонового «вечного» хранения нет.

**Критерий приёмки:** остановить процесс сразу после ACK для подтверждённого обращения — после возобновления создаётся задача с текстом, ровно одна. Для неподтверждённого обращения: в inbox нет текста, после возобновления создаётся только приглашение подтвердить номер.

---

## 6. Синтетический транспорт

1. Синтетический транспорт доступен **только** в тестовой композиции: `environment='SYNTHETIC'` в подключении (ядро §1.2) и метод доказательства `SYNTHETIC_TEST` (ядро §1.2, `channel_proofs_method_check`).
2. `SYNTHETIC_TEST` отклоняется триггером в `LIVE` (ядро §1.2): доказательство тестовой композиции не может стать доказательством реального канала.
3. Синтетический транспорт **не может** создать доказательство в `LIVE` и не может изменить readiness/evidence на `VERIFIED`: фикстуры не доступны публично и не меняют evidence (API §11.2).
4. Композиция включается явным флагом и изолированной БД, как в действующих проверках: `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1` и `FIXLEVELUP_SYNTHETIC_ORCHESTRATOR=1` ([telegram-auth-integration.test.ts:11](../apps/api/tests/telegram-auth-integration.test.ts#L11), [p05-offer-fixture.test.ts:31-32](../apps/api/tests/p05-offer-fixture.test.ts#L31)).
5. Синтетические события подписываются тем же алгоритмом, что реальные, но синтетическим секретом тестовой композиции ([telegram-auth-integration.test.ts:31-40](../apps/api/tests/telegram-auth-integration.test.ts#L31)); это позволяет проверять `verifyInbound`, не ослабляя проверку подписи.
6. Синтетический транспорт не объявляет live-готовность: `DEFERRED` не считается `PASS` ([сценарии §10](P07-SCENARIOS.md#10-организация-последующей-реализации)).

---

## 7. Коды отказа и безопасные ответы

Транспортные отказы адаптера отделены от доменных кодов ядра §11. Адаптер возвращает платформе только безопасный ответ и никогда не транслирует доменный текст.

```ts
export type TransportRejection =
  | 'SIGNATURE_INVALID'      // подпись/секрет не совпали
  | 'CONNECTION_UNKNOWN'     // нет подключения или оно приостановлено
  | 'SCHEMA_UNSUPPORTED'     // формат/версия протокола не поддержаны
  | 'INBOX_UNAVAILABLE'      // durable приём невозможен: retryable
  | 'DUPLICATE';             // событие уже принято: успешный ответ без эффекта
```

| Отказ | HTTP платформе | Тело | Что видит клиент |
|---|---|---|---|
| `SIGNATURE_INVALID` | 401/403 | пусто или минимальный код | ничего: событие не принято |
| `CONNECTION_UNKNOWN` | 404/503 | пусто | ничего |
| `SCHEMA_UNSUPPORTED` | 400 | безопасный код | ничего; инцидент в CRM |
| `INBOX_UNAVAILABLE` | 5xx (retryable) | пусто | ничего; платформа повторит |
| `DUPLICATE` | 2xx | `ok` | прежний результат, если он был |

Доменные отказы остаются кодами ядра §11 (`CHANNEL_PROOF_REQUIRED` 403, `CHANNEL_PROOF_STALE` 409, `CHANNEL_ORIGIN_REQUIRED` 403, `IDENTITY_CONFLICT` 409, `BINDING_REVOKED` 404, `HISTORY_NOT_AVAILABLE` 404) и кодами приёма ([errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3)). Адаптер не переводит `403` в `404` и наоборот: правило «чужая история — всегда 404» действует на сервере.

В обслуживании (Ж2) адаптер не вызывает домен: он выдаёт заглушку с альтернативными способами связи, если платформа технически позволяет ответить; при аварийной остановке подключения заглушка может быть закрыта.

---

## 8. Тесты

Набор одинаков для всех трёх адаптеров; различия только в fixtures и подписи.

| Проверка | Telegram | VK | MAX |
|---|---|---|---|
| подпись/секрет: верный, неверный, отсутствующий | secret-token header | confirmation + secret + `group_id` | `X-Max-Bot-Api-Secret` |
| повтор того же события: один эффект | `(connectionId, update_id)` | `(connectionId, group_id, event_id)` | составной ключ |
| событие с меньшим/повторным ID после перерыва | принимается, если ключ новый | внешний `event_id` уникален | по составному ключу |
| чужое подключение | отказ | отказ | отказ |
| просроченное доказательство | `CHANNEL_PROOF_STALE` | `CHANNEL_PROOF_STALE` | `CHANNEL_PROOF_STALE` |
| доказательство без связи с отправителем | `CHANNEL_PROOF_REQUIRED` | `CHANNEL_PROOF_REQUIRED` | `CHANNEL_PROOF_REQUIRED` |
| `UNKNOWN` доставка | не `FAILED`, без параллельной отправки | то же | то же |
| отсутствие секретов в логах | нет токена, `initData`, текста, `peer_id` | нет secret, `sign`, launch params | нет токена, VCF, `hash` |
| обслуживание канала | домен не вызывается, заглушка | то же | то же |
| отзыв права связи | отправка блокируется | `message_deny` блокирует | `bot_stopped` блокирует |

Отдельные обязательные тесты:

| Тест | Что доказывает |
|---|---|
| `p07-adapter-contract.test.ts` | один набор сценариев прогоняется через три адаптера без платформенных ветвей в домене |
| `p07-adapter-signature.test.ts` | неверная подпись не создаёт строку inbox и не вызывает домен |
| `p07-adapter-dedupe.test.ts` | повтор не создаёт второй эффект и возвращает прежний результат |
| `p07-adapter-proof-negative.test.ts` | контакт другого пользователя, пересланный контакт, номер из текста и из формы отвергаются |
| `p07-adapter-unknown-send.test.ts` | таймаут классифицируется как `UNKNOWN`, повторов нет, создаётся attention |
| `p07-adapter-logs.test.ts` | перехваченный лог не содержит секретов, сырых тел, ID платформы в открытом виде и ПД |
| `p07-max-fixtures-isolated.test.ts` | MAX проходит контракт без сети, токена и регистрации; `int64` вне безопасного диапазона различаются |
| `p07-adapter-synthetic-live-guard-db.test.ts` | `SYNTHETIC_TEST` невозможен в `LIVE`; синтетический транспорт не создаёт `VERIFIED` |

Пропуск теста не считается прохождением; интеграционные проверки требуют отдельной PostgreSQL и явного opt-in.

---

## 9. Live-приёмка

| Что требует отдельного разрешения | Почему |
|---|---|
| регистрация бота/сообщества, профиль организации, модерация | внешние условия платформы, не engineering-задача (Q21, Q22) |
| реальные секреты и токены подключения | секрет вне репозитория; ротация и хранение — операционная процедура |
| реальные отправки и приём на живом канале | необратимое внешнее действие; требует согласованного тестового участника и фазы E |
| запись C-live (`RecordLiveAcceptance`) | создаёт публикуемое доказательство; только доверенный recorder после фактического прогона |
| публикация A-enabled версии канала | следствие live-доказательства, отдельное право `channels.options.publish` |

Что **не** блокирует разработку адаптера:

1. AS-MAX-01 принят для архитектуры и разработки: MAX проектируется и тестируется изолированно без регистрации и токена ([DECISIONS:33](DECISIONS.md#L33)).
2. ADR19: три равноправных адаптера, MAX — изолированные тесты; live-подключение MAX позднее и не является engineering-зависимостью ([DECISIONS:58](DECISIONS.md#L58)).
3. Q21: регистрация, верификация, модерация и токен отложены; это операционная задача позднего этапа, не незакрытый бизнес-выбор ([DECISIONS:105](DECISIONS.md#L105)).
4. VK: доступ к сообществу и актуальные условия — Q22; до подтверждения метода доказательства VK закрыт только для публикации сценариев, которым нужен этот метод, а не для разработки транспорта.
5. Синтетический транспорт покрывает переходы А1/А2/Б1–Б4/Г1/Г3, самозвонок, отсутствие телефонного обхода, повторное вступление, настройки Е4, идемпотентность, отзыв старых кнопок и карантин ([платформы §39-41](P07-PLATFORMS.md#L39)).

Live-результат фиксируется отдельно: тестовый канал, версия клиента, один корреляционный ID и наблюдаемый итог без номера, токена, VCF и сырых launch params ([платформы §41](P07-PLATFORMS.md#L41)).

---

## 10. Открытые вопросы

Обновлено после сбора фактов 30.11.2026. Закрытые вопросы сохранены с пометкой, чтобы к ним не возвращались.

| ID | Вопрос | Состояние |
|---|---|---|
| **TG user_id** | обязателен ли `contact.user_id` для собственного контакта на всех клиентах | **Открыт, но не блокирует код.** Правило строгое: без `user_id` — отказ. Нужен воспроизводимый тест на Android, iOS и Desktop до публикации |
| **VK contact proof** | какой признак верификации фактически возвращается: `is_verified` или `isValid` | **Открыт, блокирует VK.** Метод зарезервирован и отклоняется БД. Нужен живой тест с записью версии клиента |
| **Q22** (VK) | доступ к сообществу и правам `messages`/Callback, квоты, тарифные и verification-условия | **Открыт.** До ответа VK не публикуется; транспорт разрабатывается |
| **VK retry** | фактические интервалы повторов и `Retry-After` | **Не подтверждено официальным источником.** Интервалы 10 с → 3 мин → 10 мин → 30 мин → 1 час **не** закладываются как контракт платформы |
| **MAX data use** | ограничение «только для текущего бота/Mini App» против межканальной идентичности | **Решено (D19):** отдельное согласие `CROSS_CHANNEL_IDENTITY`; без него привязка `LOCAL_ONLY` ([ядро §2.7](P07-CORE-CONTRACT.md#27-режим-привязки-межканальный-локальный-требует-согласия)) |
| **MAX version** | версия API сопоставима с TG 10.5 / VK 5.199 | **Не применимо:** в `Update` версии нет, документация ведётся через историю изменений |
| **MAX protocol** | составной ключ дедупликации для событий без устойчивого ID, срок жизни токена ответа на кнопку | **Частично закрыт:** ключ строится из `mid`/`callback_id`/`message_id` + `chat_id` + типа; fingerprint-политика для остальных — параметр подключения |
| **Telegram ordering** | поведение `update_id` после длительного перерыва | **Не применимо как контракт:** Telegram не обещает глобальную уникальность между ботами; ключ включает `bot_id`, нижняя граница ID не вводится |
| **Inbox retention** | срок хранения нормализованного входящего события и `payloadSha256` | **Открыт.** Влияет на объём и приватность, не на интерфейс адаптера |
| **MAX sub-method** | ~~как различать контакт бота и Mini App в рамках одного метода~~ | **Закрыто:** это два разных метода, `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT` (§4.4 п.1) |
| **TG contact TTL** | срок действия кнопки запроса контакта | **Закрыто отрицательно:** в Bot API не описан. Наши 15 минут относятся к доказательству, а не к кнопке |

### 10.1. Что даёт факт «отдельного TTL у платформ нет»

Ни одна из трёх платформ не публикует срок годности подтверждения контакта. Значит, 15 минут — **наше** решение, а не воспроизведение чужого правила. Последствия:

1. Значение живёт в конфиге и меняется без релиза (D10).
2. Уменьшение срока не делает доказательство «более правильным»: оно лишь сужает окно подмены.
3. Увеличение срока не нарушает ничего со стороны платформ, но расширяет окно. Решение остаётся за владельцем.
4. Окно приёма ограничивает возраст контакта. Дедупликация и атомарный расход доказательства ограничивают повторное использование.

---

## 11. Расхождения с ядром

| № | Расхождение | Где | Решение |
|---|---|---|---|
| 11.1 | Ядро описывает `channel_connections` минимально (`provider`, `external_connection_id`, `environment`, `state`), а API §11.1 требует ещё `accessStatus`/`evidence`/`apiVersion`/секретную ссылку | [P07-CORE-CONTRACT.md:43-59](P07-CORE-CONTRACT.md#1-модель-идентичности), [API.md:292](API.md#L292) | транспортные поля конфигурации остаются в P07-ADM; адаптер читает их через порт и не хранит секрет сам |
| 11.2 | ~~Ядро определяет один метод `MAX_CONTACT`~~ | **Закрыто 30.11.2026:** ядро §2.2 вводит `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT` как отдельные методы | разделение входит в `ChannelProof.method` и `senderLink.kind`; выбор пути фиксируется адаптером и попадает в `payloadSha256` |
| 11.3 | ~~API §11.1 называет `channel_accounts` и `customer_channel_links`~~ | **Закрыто 30.11.2026:** API §11.1 переписан под ядро, добавлена таблица соответствия | источник истины — ядро |
| 11.4 | Ядро требует `environment='SYNTHETIC'` для `SYNTHETIC_TEST`, но не описывает, как тестовая композиция попадает в worker | [P07-CORE-CONTRACT.md:193](P07-CORE-CONTRACT.md#12-таблицы) | композиция задаётся флагом и изолированной БД (§6); worker получает только `SYNTHETIC`-подключения |
| 11.5 | Очередь готова, но обработчиков доставки нет; контракт адаптера описывает `send`, которого пока некому вызвать | [worker.module.ts:34-35](../apps/api/src/worker.module.ts#L34) | `send` реализуется вместе с первым адаптером; до этого исходящая доставка не заявляется |
| 11.6 | Спецификация TG требует учёта `retry_after`, ядро не описывает лимиты платформы | [P07-TG-SPEC.md:21](P07-TG-SPEC.md#L21), [P07-CORE-CONTRACT.md:676-681](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06) | лимиты — свойство адаптера и P07-05, не коды ядра |
