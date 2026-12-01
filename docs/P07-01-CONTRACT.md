# P07-01 — контракт реализации: первая заявка из канала и своя история

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро P07](P07-CORE-CONTRACT.md), [спецификация P07-01](P07-01-SPEC.md), [сценарии А2/Б1/Е1 и §12](P07-SCENARIOS.md#L141), [план](P07-PLAN.md#L31) и сверка исходного кода на `8ea0e02`.

Ядро — источник истины по идентичности, доказательству, согласию, актору `C`, идемпотентности, статусам, видимости и кодам отказа. Этот документ **не переопределяет** ядро: он переводит его решения D1–D9 в конкретные файлы, сигнатуры, порядок операторов и проверки. Ссылки на разделы ядра даны как «ядро §N».

**Граница документа.** Проектный контракт, не реализация. Ни одна таблица, функция, маршрут или тест отсюда не созданы. Миграции P01–P05 не переписываются: все изменения добавочные.

---

## 1. Статус и область

### 1.1. Входит в P07-01

| Область | Содержание | Источник |
|---|---|---|
| Схема БД | Миграции 025–031, включая уточнение guard в 031. Системные метки источников в 029, отдельный физический профиль P07 | [Ядро §12](P07-CORE-CONTRACT.md#12-порядок-миграций) |
| Workflow | Строка `CreateRepair` для актора `C`, без версионирования (D5) | ядро §5.1, D5 |
| Создание заявки | Одна транзакция: доказательство → идентичность → согласие → заявка → эффекты | спека §17–19 |
| Идемпотентность | Ключ в пространстве `C:<endpoint_id>`, повтор, конфликт содержимого | ядро §7 |
| Своя история | Чтение по исходной принадлежности, проверка привязки при каждом чтении | спека §22–24, сценарий Б1 |
| CRM | Реестр, поиск, карточка, дашборд, `StartReview` | спека §37, ядро §9 |
| Словарь статусов | `CLIENT_STATUS_MAP`, `ClientStatus` | ядро §8 |

### 1.2. Не входит в P07-01

| Исключено | Подэтап |
|---|---|
| Группы, членство, приглашения, клиентская карточка и команды `C` кроме `CreateRequest` | P07-04 |
| Переписка, доставка, обратный звонок, шаблоны | P07-05 |
| Административный контур, публикация канала, `P07-ADM` | P07-06 |
| Продолжение истории по Б2/Б3, изоляция по Б4, порог неактивности, `Б3.1` | P07-02 |
| Привязка веб-заявки, самозвонок по коду, `CompleteChannelLink` | P07-03 |
| Транспорт webhook, подпись платформы, live-подключения | P07-TG / P07-VK / P07-MAX |
| Визиты, сметы, вложения заявки `C` | P09B, P11A, P07-04 |

**Транспорт.** В 01b канал вызывается через порт приложения, не через HTTP: в контроллере `RequestIntakeController` ([http.ts:139](../apps/api/src/requests/intake/http.ts#L139)) новых маршрутов нет, `P05_ROUTES` ([p05.ts:200](../packages/p03-contracts/src/p05.ts#L200)) не расширяется. Аутентификация платформенного события — обязанность адаптера (ядро §2.1), вне 01.

---

## 2. Срезы

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **01a** | Схема, строка workflow для `C`, словарь статусов, DTO-типы, провижининг меток источника `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX` | `prisma/migrations/…` (025–031), `apps/api/src/requests/workflow/registry.ts`, `apps/api/src/requests/history/status.ts`, `packages/p03-contracts/src/p07.ts` + подпуть `./p07` в `packages/p03-contracts/package.json`, `apps/api/src/requests/intake/errors.ts`, `apps/api/src/requests/crypto/payload-cipher.ts`, `apps/api/src/requests/crypto/payload-key-directory.ts` | P03, P05/P06 | БД допускает только допустимое сочетание доказательств; чистая установка и upgrade со снимка P05/P06 дают одинаковые инварианты; `p07-workflow-compat` подтверждает, что строка `C` не выбирается для F/S |
| **01b** | `submitChannel()` и `readChannelHistory()` в одном application service, синтетический порт доказательства | `apps/api/src/requests/intake/service.ts`, `apps/api/src/requests/intake/channel.ts` (новый), `apps/api/src/requests/intake/effects.ts`, `apps/api/src/requests/intake/store.ts`, `apps/api/src/requests/history/store.ts` (новый), `apps/api/tests/p05-composition.ts` | 01a | Повтор даёт одну заявку; сбой откатывает все эффекты; чужой или отозванный endpoint не видит ничего и получает `404` |
| **01c** | Заявка `C` видна сотруднику: реестр, поиск, карточка, дашборд, `StartReview` | `apps/api/src/requests/registry/store.ts`, `apps/api/src/requests/registry/basis.ts` (новый), `apps/api/src/requests/search/index.ts`, `apps/api/src/requests/card/store.ts`, `apps/api/src/requests/dashboard/store.ts`, `apps/api/src/requests/intake/service.ts` | 01b | Один snapshot: реестр, поиск, счётчик; `StartReview` из `NEW` в `MANAGER_REVIEW` в разрешённом городе; F/S проходят регрессии |

Последовательность жёсткая: 01b не начинается до прохождения тестов 01a, 01c — до 01b. Приёмка среза — по [протоколу AGENTS.md](../AGENTS.md), только на изолированных синтетических данных (спека §31, §52).

---

## 3. DTO

Типы 01a лежат в `packages/p03-contracts/src/p07.ts` (подпуть `@fixlevelup/p03-contracts/p07`) и повторяют дисциплину P05: закрытые объекты, никаких `unknown`-полей, отклонение лишнего члена — `MALFORMED/UNKNOWN_FIELD` ([p05.ts:562](../packages/p03-contracts/src/p05.ts#L562)).

### 3.1. Доверенная часть и тело

```ts
/** Платформенный контекст. Заполняется ТОЛЬКО адаптером после проверки события. */
export interface P07ChannelContext {
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly connectionId: string;      // uuid foundation.channel_connections
  readonly subject: string;           // неизменяемый ID аккаунта; TG — десятичная строка
  readonly displayName?: string;      // имя профиля платформы; только отображение
  readonly environment: 'SYNTHETIC' | 'LIVE';
}

/** Доказательство номера. Сырое сообщение не передаётся: только sha256. */
export interface P07ChannelProof {
  /**
   * Провайдер, подключение и аккаунт — ЧАСТЬ доказательства, а не соседнего контекста.
   * Ядро §2.2 объявляет их здесь, и адаптер обязан их заполнить. Без них сервис
   * не может проверить, что доказательство выпущено для переданного подключения
   * и аккаунта, и принимал бы доказательство чужого аккаунта.
   */
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly connectionId: string;      // uuid foundation.channel_connections
  readonly subject: string;           // неизменяемый ID аккаунта; TG — десятичная строка
  readonly method: ChannelProofMethod;   // см. ядро §2.2
  readonly number: string;            // E.164, нормализован адаптером
  readonly payloadSha256: string;     // 64 hex
  readonly issuedAt: string;          // ISO-8601 UTC с миллисекундами
  readonly admission: Readonly<{ receivedAt: string; validUntil: string; fresh: boolean }>; // доверенный вердикт D61
  /** Обязательно: доказывает, что номер принадлежит отправителю, а не переслан. */
  readonly senderLink: SenderLinkEvidence;
}
```

**Единый тип на границе.** `P07ChannelProof` — это дословно `ChannelProof` из ядра §2.2, а не отдельная структура: тип объявляется один раз и импортируется адаптером, сервисом и P07-01. Прежняя редакция держала `provider`/`connectionId`/`subject` только в соседнем `P07ChannelContext`, поэтому из самого доказательства нельзя было узнать, к какому подключению оно относится.

Проверка шага 6 §4.1 обязана включать сверку этих трёх полей:

```text
proof.provider      == context.provider       иначе INVALID_REQUEST
proof.connectionId  == context.connectionId   иначе INVALID_REQUEST
proof.subject       == context.subject        иначе INVALID_REQUEST
```

**Критерий приёмки 01a:** доказательство, выпущенное для другого подключения или другого аккаунта, отклоняется до любых записей — до `channel_proofs`, до `phone_identities`, до привязки. Проверяется тестом с подменой каждого из трёх полей по отдельности.

**Ограничения первого среза по методам.** `TG_CONTACT_REQUEST` разрешён. `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT` разрешены схемой, но **не используются**, пока владелец не решит вопрос ограничения MAX (D19, ядро §2.6). `VK_MINIAPP_CONTACT` отклоняется ограничением БД. В 01b работа идёт через `SYNTHETIC_TEST`.

```ts
export interface P07Consent {
  readonly documentVersionId: string; // uuid версии CONSENT_FORM
  readonly evidenceRef: string;       // uuid акта согласия; уникален в паре с endpoint
}

export interface P07VisitWindow { readonly from: string; readonly to: string } // ISO-8601 UTC

/** Единственная декодируемая часть запроса. */
export interface P07ChannelForm {
  readonly appliance: P05Appliance;   // тип техники: categoryId, brandId?, modelId?, modelText?, approximateAge?
  readonly fault: P05Fault;           // неисправность: faultIds, description?, errorCode?
  readonly address: P05Address;
  readonly preferredWindows?: readonly P07VisitWindow[]; // ≤ 7 интервалов, каждый ≤ 8 ч
  readonly noCall: boolean;           // галочка «Не звонить»
  readonly consent: P07Consent;
}

export interface P07ChannelSubmit {
  readonly channel: P07ChannelContext;   // НЕ из тела
  readonly proof: P07ChannelProof;       // НЕ из тела
  readonly idempotencyKey: string;       // uuid; по HTTP — из заголовка idempotency-key
  readonly form: P07ChannelForm;
}
```

Обязательные запреты DTO:

1. В `P07ChannelForm` **нет** `provider`, `connectionId`, `subject`, `displayName`, `phone`, `cityId`, `sourceEntryId`, `noCallReason`, `requestId`. Появление любого из них — `UNKNOWN_FIELD`, а не «игнорируется».
2. Телефон в DTO отсутствует полностью: он приходит только в `proof.number` и только от адаптера (ядро §2.1). Поле `P05ManualChannelContact.phone` ([p05.ts:410](../packages/p03-contracts/src/p05.ts#L410)) для канала не переиспользуется.
3. `subject` — строка, не число: числовой ID Telegram не проходит через `number` (ядро §1.2).
4. `evidenceRef` не равен `documentVersionId` и не может быть выведен из тела заявки.

### 3.2. Имя контакта

Имя контактной ревизии берётся из `channel.displayName` — платформенного профиля, переданного адаптером.

| Правило | Значение |
|---|---|
| Источник | `channel.displayName`; `form` не содержит поля имени |
| Санитайзинг | NFC, `trim`, запрет управляющих символов, длина 1…200 — те же правила, что `text()` в [p05.ts:585](../packages/p03-contracts/src/p05.ts#L585) |
| Отсутствие имени | безопасная заглушка `P07_CONTACT_NAME_FALLBACK = 'Клиент канала'` (константа 01a) |
| Доказательство личности | имя им **не является** и не участвует ни в разрешении идентичности, ни в авторизации, ни в поиске совпадений |
| Ввод пользователя | имя из формы канала не принимается ни в каком виде |
| Отображение | сотрудник видит имя как есть; признак «платформа не передала имя» в 01 не выводится |

### 3.3. Пожелание по визиту

| Свойство | Значение |
|---|---|
| Формат | `{ from, to }[]`, ISO-8601 UTC с миллисекундами (`2026-12-01T09:00:00.000Z`) |
| Максимум интервалов | **7** — предел БД `jsonb_array_length(preferred_windows) <= 7` ([migration.sql:363](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L363)) |
| Длина интервала | ≤ 8 часов; `to > from`; нарушение — `UNPROCESSABLE` |
| Пересечения | запрещены: интервалы нормализуются сортировкой и проверяются на пересечение — `UNPROCESSABLE` |
| Хранение | `request_preference_revisions.preferred_windows`, каждый элемент дополняется `timezone` города — как `writePreference` сегодня ([store.ts:143](../apps/api/src/requests/intake/store.ts#L143)) |
| Смысл | пожелание, **не** бронирование: ни визит, ни слот, ни `request_appointments` не создаются |

### 3.4. Результаты

```ts
export interface P07SubmitResult {
  readonly applied: true;
  readonly replayed: boolean;         // false — создано сейчас, true — исходный результат
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
  readonly version: number;           // = 1 для создания
}

export interface P07HistoryItem {
  readonly publicNumber: string;
  readonly clientStatus: ClientStatus;
}

export interface P07HistoryPage {
  readonly items: readonly P07HistoryItem[];
  readonly nextCursor: string | null; // непрозрачный; порядок внутри серверный
}
```

Строка истории содержит **только** публичный номер и клиентский статус (спека §24): ни даты, ни типа, ни адреса, ни города, ни исполнителя, ни причины, ни комментариев (ядро §8.2 п. 3). `P07SubmitResult` не содержит внутреннего `requestId`; см. вопрос Q2 в §11.

---

## 4. Применение сервиса

Метод `RequestIntake.submitChannel(submit: P07ChannelSubmit): Promise<P07SubmitResult>` в [service.ts](../apps/api/src/requests/intake/service.ts), рядом с `submitForm` ([service.ts:235](../apps/api/src/requests/intake/service.ts#L235)) и `submitStaff` ([service.ts:280](../apps/api/src/requests/intake/service.ts#L280)). Одна транзакция через `this.transaction()` ([service.ts:160](../apps/api/src/requests/intake/service.ts#L160)): `beginLegalTransaction`, `SET LOCAL synchronous_commit=on`, `COMMIT`, откат при любом отказе.

### 4.1. Порядок шагов

| № | Шаг | Вызов / SQL | Отказ |
|---|---|---|---|
| 1 | Проверить ключ идемпотентности | `UUID.test(key)` — как [service.ts:97](../apps/api/src/requests/intake/service.ts#L97) | `INVALID_REQUEST` |
| 2 | Fence поиска (shared) | `this.config.search?.lock(client)` — [search/index.ts:39](../apps/api/src/requests/search/index.ts#L39) | `NOT_READY` |
| 3 | Fence каталога (shared) | `fenceRead(client)` — [transaction.ts:73](../apps/api/src/catalog/transaction.ts#L73) | `NOT_READY` |
| 4 | Geo-fence (shared) | `geoFence(client)` — [basis.ts:14](../apps/api/src/requests/intake/basis.ts#L14) | `NOT_READY` |
| 5 | Проверить подключение и сериализовать команду | Взять разделяемую транзакционную advisory-блокировку подключения, прочитать `ACTIVE` и сверить доверенные `provider/environment`. Затем взять блокировку команды по `connectionId + subject + operation + key` и проверить повтор по §4.3. Endpoint на этом шаге только читается для поиска receipt | `CHANNEL_NOT_READY`, `CHANNEL_PROOF_REQUIRED` |
| 6 | Проверить доказательство новой команды | Нормализация E.164 → digest. Сверить `provider/connectionId/subject`, метод, связь с отправителем и окружение. Принять сохранённый серверный вердикт `admission.fresh=true` с датами `issuedAt <= receivedAt <= validUntil`. Текущие часы здесь не используются (D61) | `INVALID_REQUEST`, `CHANNEL_PROOF_REQUIRED`, `CHANNEL_PROOF_STALE` |
| 7 | Заблокировать номер, затем разрешить endpoint для записи | `SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($digest))`, затем блокировка endpoint и его чтение или создание (§5.4). Повторно проверить действующее подключение и принадлежность endpoint к нему | `CHANNEL_NOT_READY`, `CHANNEL_PROOF_REQUIRED` |
| 8 | Разрешить идентичность | §5 этого документа | `IDENTITY_CONFLICT` |
| 9 | Разрешить привязку endpoint→идентичность | §5 | `IDENTITY_CONFLICT` |
| 10 | Зафиксировать доказательство | `INSERT INTO foundation.channel_proofs(id,connection_id,endpoint_id,method,sender_link_kind,number_digest,payload_sha256,issued_at,received_at,valid_until,state) VALUES (…,'FRESH') ON CONFLICT (connection_id,endpoint_id,payload_sha256) DO NOTHING`, затем `SELECT … WHERE connection_id=$1 AND endpoint_id=$2 AND payload_sha256=$3`. `sender_link_kind` берётся из `senderLink.kind`. Даты приёма берутся из доверенного вердикта | `CHANNEL_PROOF_REQUIRED` |
| 11 | Зафиксировать согласие | `lockConsent(client)` ([basis.ts:40](../apps/api/src/requests/intake/basis.ts#L40)), затем найти неотозванное `GIVEN` этого endpoint для переданной текущей редакции. Если его нет, записать `CHANNEL / GIVEN` для текущей редакции с `ON CONFLICT (channel_endpoint_id, evidence_ref) WHERE channel_endpoint_id IS NOT NULL DO NOTHING RETURNING id` | `CONSENT_REQUIRED` |
| 12 | Город | `currentCity(client)` ([basis.ts:18](../apps/api/src/requests/intake/basis.ts#L18)) — город только серверный, в DTO его нет | `NOT_READY` |
| 13 | Источник | По доверенному провайдеру выбрать код `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX`, найти ID по `REQUEST_SOURCE + COMPANY + code` и проверить версию через [activeReference](../apps/api/src/requests/intake/basis.ts#L71). Метки создаёт миграция 029, фактические ID берутся из БД | `CONFLICT` (внутренняя причина `SOURCE_NOT_PROVISIONED`) |
| 14 | Версия workflow | `this.rules(client, this.config.channelPolicyId)` ([service.ts:197](../apps/api/src/requests/intake/service.ts#L197)); `decide({workflowVersion, command:'CreateRepair', actor:'C', status:null, type:null, branch:'MESSENGER'})` | `REQUEST_RULES_UNAVAILABLE`, `CONFLICT` |
| 15 | Строка заявки | `createRequestRow(client,{ id, customerId, cityId, cityVersionId, policyId: channelPolicyId, type:'REPAIR', status:'NEW', revisions })` ([store.ts:52](../apps/api/src/requests/intake/store.ts#L52)) | `NOT_READY` |
| 16 | Контакт | `writeContact(client, cfg, row.id, contactId, 1, 'MESSENGER', { name, phone })` — `phone` из проверенного доказательства ([store.ts:72](../apps/api/src/requests/intake/store.ts#L72)) | `NOT_READY` |
| 17 | Адрес | `writeAddress(client, cfg, row, addressId, 1, form.address)` ([store.ts:85](../apps/api/src/requests/intake/store.ts#L85)) | `NOT_FOUND`, `UNPROCESSABLE` |
| 18 | Техника и неисправность | `writeAppliance(client, cfg, row.id, applianceId, 1, form.appliance, form.fault)` ([store.ts:107](../apps/api/src/requests/intake/store.ts#L107)) | `UNPROCESSABLE`, `CONFLICT` |
| 19 | Предпочтение | `writePreference(…, 'MESSENGER', city.timezone, undefined, undefined, form.preferredWindows)` — расширенная сигнатура §7.1 | `NOT_READY` |
| 20 | Происхождение справочника | `INSERT INTO foundation.request_intake_provenance(request_id,source_entry_id,source_version_id)` — образец [service.ts:370](../apps/api/src/requests/intake/service.ts#L370) | `NOT_READY` |
| 21 | Эффект создания | `writeEffect(client, ring, row, cmd, eventId, correlationId)` с `actor = { kind:'C', id: endpointId }` ([effects.ts:96](../apps/api/src/requests/intake/effects.ts#L96)) — событие, аудит, outbox, receipt | `NOT_READY` |
| 22 | Политика звонка | `INSERT INTO foundation.request_call_policies(request_id,mode,source,event_id) VALUES ($1,$2,'CUSTOMER_CHANNEL',$3)`; `mode = form.noCall ? 'DO_NOT_CALL' : 'UNSPECIFIED'` | `NOT_READY` |
| 23 | Происхождение канала | `INSERT INTO foundation.request_channel_origins(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)` | `NOT_READY` |
| 24 | Расход доказательства | `UPDATE foundation.channel_proofs SET state='CONSUMED', consumed_by_request_id=$2 WHERE id=$1 AND state='FRESH'`; `rowCount = 1` обязателен | `CHANNEL_PROOF_REQUIRED` |
| 25 | Индекс поиска | `this.config.search?.setContact(client, row, { name, phone }, false)` — `phoneEnabled=false` (ядро §9.3) | `NOT_READY` |
| 26 | Активность | `INSERT INTO foundation.identity_activity(identity_id,last_qualified_at) VALUES ($1,$2) ON CONFLICT (identity_id) DO UPDATE SET last_qualified_at=GREATEST(foundation.identity_activity.last_qualified_at, EXCLUDED.last_qualified_at)` | `NOT_READY` |
| 27 | Немедленные ограничения | `SET CONSTRAINTS ALL IMMEDIATE` — как [service.ts:386](../apps/api/src/requests/intake/service.ts#L386) | `NOT_READY` |
| 28 | Финальная выборка часов | `dbClock(client)` один раз; `atDecision(deadlines, …)` ([service.ts:127](../apps/api/src/requests/intake/service.ts#L127)) с `[source.validUntil,'CONFLICT']`. Свежесть контакта зафиксирована при приёме и в этот список не входит | `CONFLICT` |

**Про шаг 10.** `ON CONFLICT` опирается на `channel_proofs_event_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)), а не на `state`: повторная доставка того же события не должна создавать вторую строку доказательства. После вставки строка **перечитывается** — если её `state='CONSUMED'`, доказательство уже израсходовано и ответ `CHANNEL_PROOF_REQUIRED` (R5), а не «создаём заявку второй раз». Если `state='EXPIRED'` — `CHANNEL_PROOF_STALE`.

**Про `ON CONFLICT`.** Уникальность канального согласия задана **частичным** индексом `consent_records_channel_evidence_key … WHERE channel_endpoint_id IS NOT NULL` ([ядро §3.1](P07-CORE-CONTRACT.md#31-одна-таблица-два-вида-привязки)). PostgreSQL требует, чтобы цель конфликта повторяла предикат индекса; без `WHERE` запрос падает с `42P10: there is no unique or exclusion constraint matching the ON CONFLICT specification`. Это не деталь оформления: без предиката срез 01b не запускается.

**Про повтор внутри шага 11.** Под блокировкой документа сервер проверяет, что `documentVersionId` указывает на текущую редакцию. Если у endpoint есть неотозванное согласие на эту редакцию, сервер использует его `id`. Иначе записывает новый акт. Историческое согласие остаётся в БД для существующей заявки и не разрешает новую отправку. Если `ON CONFLICT DO NOTHING` не вернул строку, сервер отказывает с `CONSENT_REQUIRED`.

Шаги 21–24 в этом порядке не случайны: `request_call_policies.event_id` и `request_channel_origins.proof_id` ссылаются на уже вставленные строки, а третья форма guard ([migration.sql:453](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L453)) проверяется отложенно, поэтому порядок внутри транзакции свободен, но состав — нет.

### 4.2. Чего в транзакции быть не должно

| Запрещено | Причина |
|---|---|
| `INSERT INTO foundation.request_session_submits` | Веб-сессии нет; guard F-ветви требует её только для `actor_type='F'` ([migration.sql:400](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L400)) |
| `INSERT INTO foundation.phone_permission_events` | Третья форма требует ноль телефонных строк по событию ([migration.sql:473](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L473)) |
| `INSERT INTO foundation.request_channel_choices` | Третья форма требует ноль записей ([migration.sql:474](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L474)); `GIVEN` не выражает запрет звонка (D2) |
| `INSERT INTO foundation.consent_records` | **Разрешён и обязателен** — шаг 11 §4.1. Одна таблица, ветвь `CHANNEL` (D4): `source='CHANNEL'`, `session_id=NULL`, `channel_endpoint_id=$endpoint`. Прежняя редакция ошибочно включала эту операцию в список запретов, и первая заявка не проходила бы штатный путь. Запрещена только **веб**-строка (`source='FORM'` с `session_id`) |
| `writePhone(...)` | Право на звонок не выдаётся (ядро §6.3) |
| Телефон, `payloadSha256`, `subject` в `audit_logs`/`outbox_events` | Ядро §19; в аудит попадает только `actorId = endpoint_id` ([effects.ts:107](../apps/api/src/requests/intake/effects.ts#L107)) |
| Любой сетевой вызов и любой `await` вне транзакции | Один доменный результат, один commit |

### 4.3. Повтор и конфликт содержимого

Сохранённый ключ идемпотентности живёт в пространстве аккаунта (`principal = 'C:' + endpoint_id`). Блокировка команды использует доверенную пару `connectionId + subject`, которая уже известна при первом обращении и остаётся той же после появления строки endpoint.

| Шаг | Действие |
|---|---|
| 1 | Fences шагов 2–4 §4.1 |
| 2 | Взять разделяемую advisory-блокировку подключения, проверить его состояние и доверенный контекст. `endpointId` из тела команды не используется |
| 3 | Взять `pg_advisory_xact_lock(705024, hashtext(canonicalJson(['C',connectionId,subject,'CreateRepair',key])))` |
| 4 | Найти endpoint по проверенным `connectionId + subject` без блокировки строки. Для найденного endpoint вызвать `findChannelEvent(client,{principal:'C:'+endpointId, operation:'CreateRepair', key})`. При отсутствии endpoint считать, что события ещё нет |
| 5 | Если события нет — идти по §4.1 с шага 6 (проверка доказательства) |
| 6 | Если событие есть, под разделяемой блокировкой endpoint и привязки проверить их действующее состояние и принадлежность заявки (ядро §7.4). Отозвана — `NOT_FOUND`, исход не раскрывается |
| 7 | `checkedReceipt(client,row,event.id)` ([effects.ts:67](../apps/api/src/requests/intake/effects.ts#L67)); неполный receipt — `NOT_READY` |
| 8 | `replayReceipt(ring,cmd,receipt)` ([effects.ts:85](../apps/api/src/requests/intake/effects.ts#L85)): равенство HMAC — `replayed:true`; расхождение — `IDEMPOTENCY_KEY_REUSED` |
| 9 | Свежесть доказательства на повторе **не** проверяется: повтор не создаёт заявку |

Порядок записи — ключ команды, номер, endpoint. Повтор завершившейся команды не берёт блокировку номера. Другие операции с номером и endpoint не берут ключ этой команды после блокировки номера или endpoint.

### 4.4. Отпечаток запроса: один состав

Ядро и этот документ обязаны считать HMAC по одному и тому же объекту, иначе законный повтор даёт ложный `IDEMPOTENCY_KEY_REUSED`. Состав зафиксирован в ядре §7.2 и повторяется здесь дословно, чтобы расхождение было видно при чтении:

```ts
canonicalJson({
  operation: 'CreateRepair',
  key,
  target: null,
  ifMatch: null,
  body: { appliance, fault, address, preferredWindows, noCall,
          consent: { documentVersionId } },
})
```

**Описания на верхнем уровне нет.** В DTO ([§3.2](#32-поля-формы)) описание неисправности живёт внутри `fault.description`. Отдельное поле `description` в отпечатке создавало бы второй, несуществующий состав — прежняя редакция примера именно это и делала. Содержимое `fault` хэшируется целиком, включая `description`.

**`evidenceRef` в отпечаток не входит.** Это идентификатор конкретного акта согласия, а не содержимого заявки: при повторной отправке формы клиент может подтвердить согласие заново, и `evidence_ref` станет другим. Включение `evidenceRef` давало бы ложный `IDEMPOTENCY_KEY_REUSED` на законном повторе — ровно тот дефект, который устраняло исключение полей доказательства.

`documentVersionId` остаётся в отпечатке намеренно: смена редакции юридического текста — это изменение основания, а не повтор той же отправки.

### 4.5. Таблица полей отпечатка

Единственный источник истины по составу — эта таблица. Любое расхождение с ядром §7.2 считается дефектом документа.

| Поле | В отпечатке | Почему |
|---|---|---|
| `operation`, `key`, `target`, `ifMatch` | да | каркас команды, как в P05 ([effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22)) |
| `appliance`, `fault`, `address`, `preferredWindows` | да | содержимое заявки; изменение меняет смысл отправки |
| `noCall` | да | входит в содержимое: запрет звонка — часть решения клиента |
| `consent.documentVersionId` | да | смена редакции текста меняет основание |
| `consent.evidenceRef` | **нет** | идентификатор акта, а не содержимого; меняется при повторном подтверждении |
| `provider`, `connectionId`, `subject`, `endpointId` | **нет** | входят в `principal`, то есть в пространство ключа |
| `issuedAt`, `payloadSha256`, `senderLink` | **нет** | принадлежат доказательству, а не заявке |

**`description` живёт внутри `fault`.** В DTO ([§3.2](#32-поля-формы)) нет поля `description` верхнего уровня: описание неисправности — часть `fault`. Прежняя редакция ядра объявляла его отдельно, что давало два разных отпечатка для одного и того же запроса. Отпечаток содержит `fault` целиком, включая его `description`.

Правило: любое новое поле формы обязано попасть в `body` отпечатка. Поле, которое меняется между повторами (время, идентификатор акта согласия, одноразовый токен), в отпечаток не входит.

Для P05 ничего не меняется: `intentOf` продолжает брать проводное тело ([effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22)). Отдельный стабильный интент нужен только актору `C`, потому что его DTO несёт доказательство, которое обновляется при повторной отправке. См. §12, R3.

---

## 5. Разрешение идентичности

Алгоритм «первое обращение по номеру» (ядро §1.1, §7.2). Все шаги — в транзакции §4.1, после advisory lock шага 7.

### 5.1. Алгоритм

```text
digest     = HMAC-SHA256(activeNumberKey.material, 'p07-number-v1' | environment | E.164)  // 32 байта
digest_key = activeNumberKey.id                                                            // varchar(64)

advisory_xact_lock(p07_number_lock_key(digest))   -- одна форма и одно пространство, §5.1.2

period = SELECT id, identity_id FROM foundation.phone_identity_numbers
         WHERE digest_key_id = $digest_key AND number_digest = $digest AND valid_to IS NULL
         FOR UPDATE

-- Три случая различаются явно, а не «есть номер / нет номера».
-- Порядок важен: перевыдача проверяется ДО открытого периода, потому что
-- при перевыдаче открытый период принадлежит уже другому человеку.
ЕСЛИ EXISTS (закрытый период этого номера с ended_reason='REISSUED'):   -- случай 3
    IDENTITY_CONFLICT        -- никаких записей, истории не раскрываем
ИНАЧЕ ЕСЛИ period НЕ найден:                                            -- случай 1
    identity = INSERT foundation.phone_identities(id) RETURNING id
    cell = INSERT foundation.phone_identity_numbers(
        id, identity_id, number_digest, digest_key_id, number_key_id, number_nonce,
        number_cipher, number_tag, aad_context)            -- ровно один открытый период
ИНАЧЕ:                                                                  -- случай 2
    identity = period.identity_id
```

### 5.1.1. Три случая и почему их именно три

Прежняя редакция знала два случая — «номер есть» и «номера нет». Из-за этого третий случай попадал во второй: новый аккаунт, подтвердивший уже известный номер, молча привязывался к чужой идентичности и получал её историю. Это и был дефект проекта.

| Случай | Условие | Что делаем | История |
|---|---|---|---|
| **1. Новый номер** | открытого периода нет и перевыдачи не было | новая идентичность, новый период | пустая |
| **2. Свой номер, новый аккаунт** | открытый период есть, перевыдачи не было | привязка к существующей идентичности | по режиму канала |
| **3. Номер перевыдан** | для этого номера есть **закрытый период с `ended_reason='REISSUED'`** | `IDENTITY_CONFLICT`, ни одной новой записи | не раскрывается |

**Почему случай 2 разрешён, а не запрещён.** Подтверждение номера средствами платформы — это доказательство контроля над номером, и другого доказательства у нас нет и не будет. Если человек подтвердил тот же номер с нового аккаунта, платформа утверждает то же самое, что утверждала раньше: этот номер под его контролем. Отказ означал бы, что клиент, переустановивший мессенджер, навсегда теряет доступ к своей истории без возможности исправить это из бота.

**Почему случай 3 отделён.** Единственная ситуация, где подтверждение номера не равно прежнему владельцу, — перевыдача номера оператором связи. Здесь контроль над номером перешёл к другому человеку, и прежняя история ему не принадлежит.

**Источник факта перевыдачи — сама таблица периодов владения (D57).** Прежняя редакция читала `number_reissue_events`, которая создаётся только миграцией 032 (P07-02a), да ещё и по колонкам, которых в её схеме нет (`digest_key_id`, `effective_at`). Первый срез на своей схеме такую проверку выполнить не мог.

Факт перевыдачи уже выражен в `phone_identity_numbers`: когда номер уходит к другому абоненту, прежний период закрывается с `ended_reason='REISSUED'` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы), инвариант Б4). Этого достаточно, и таблица доступна с миграции 025.

```sql
-- Случай 3: номер когда-либо закрывался как перевыданный.
EXISTS (SELECT FROM foundation.phone_identity_numbers n
        WHERE n.number_digest = $digest
          AND n.digest_key_id = $digest_key
          AND n.ended_reason = 'REISSUED')
```

| Что проверяется | Колонка | Доступна с |
|---|---|---|
| номер закрыт как перевыданный | `phone_identity_numbers.ended_reason` | 025 |
| ключ digest для поиска | `phone_identity_numbers.digest_key_id` | 025 |
| сам digest | `phone_identity_numbers.number_digest` | 025 |

`number_reissue_events` остаётся детальной записью P07-02 (основание, доказательство, сотрудник) и первым срезом **не читается**. Связь двух источников: P07-02 при перевыдаче обязан и закрыть период с `ended_reason='REISSUED'`, и записать строку события. Первое — то, что читает 01; второе — аудит.

**Что именно отвергается в случае 3.** Не только привязка: не создаётся ни идентичность, ни период владения, ни доказательство, ни согласие. Отказ отдаётся до шага 8 §4.1, поэтому в базе не остаётся следов попытки. Ответ нейтрален: `IDENTITY_CONFLICT`, без указания, что номер кому-то известен ([SPEC](P07-01-SPEC.md#отправить-заявку), ядро §11).

**Границы первого среза.** По уточнению владельца от 01.12.2026 в изолированном P07-01 случай 2 открывает историю в пределах режима канала даже после периода неактивности и при закрытых заявках. После P07-02 вход через оформление заявки использует Б2/Б3/Б4 наравне с другими входами. Изолированная БД приёмки 01 в этот контур не переносится. Случай 3 в 01 закрыт. В P07-02 новый владелец обслуживается с собственной открытой принадлежностью по правилам Б4.

### 5.1.2. Блокировка номера: одно пространство на все подэтапы

Ключ блокировки вычисляется **одной функцией** для P07-01, P07-02 и P07-03, иначе конкурентные оформление и смена номера не сериализуются.

```sql
-- Одна константа пространства и одна функция ключа на весь контур P07.
-- hashtextextended возвращает bigint, поэтому используется ОДНОАРГУМЕНТНАЯ форма:
-- двухаргументная pg_advisory_xact_lock(int4,int4) с bigint не существует (42883).
CREATE FUNCTION foundation.p07_number_lock_key(p_digest bytea) RETURNS bigint
    LANGUAGE sql IMMUTABLE AS
$$ SELECT hashtextextended(encode(p_digest,'hex'), 734307::bigint) $$;
```

| Где | Вызов |
|---|---|
| P07-01 шаг 7 | `SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($digest))` |
| P07-02 Б2/Б3/Б4 | то же самое выражение |
| P07-02 Г3 и P07-03 операции связывания | то же самое выражение |

Правила:

1. **Пространство одно:** `734307` внутри `hashtextextended`. Прежняя редакция использовала `734307` для 01 и `705025` для 02, то есть два независимых пространства — конкурентные операции не сериализовались вовсе.
2. **Форма одна:** одноаргументная, `bigint`. Двухаргументная форма принимает `(int4,int4)`, а `hashtextextended` даёт `bigint`, поэтому прежняя запись `pg_advisory_xact_lock(705025, hashtextextended(...))` падала с `42883: function does not exist`.
3. **Порядок захвата при двух ключах:** сначала номер, затем endpoint. Обратный порядок даёт взаимную блокировку двух транзакций, идущих в разных направлениях.
4. **Ключ команды** (§4.3) берётся до номера и использует отдельное пространство. Сохранённый ключ receipt остаётся в пространстве `C:<endpoint_id>`.

**Почему две формы сосуществуют.** Замок номера и замок команды — разные замки с разными типами ключа. Ошибка прежней редакции была не в наличии двух форм, а в том, что **замок номера** использовал `hashtextextended` (bigint) в двухаргументной форме, где нужны два `integer`. Для замка номера форма зафиксирована одна на все подэтапы; для замка команды действует прежняя, совместимая с `hashtext`.

**Критерий приёмки:** конкурентные «оформление заявки» и «смена номера» на одном номере дают ровно один допустимый результат и не создают лишней привязки.

`digest_key_id` **обязателен и в выборке, и во вставке**. Ядро объявляет колонку `NOT NULL` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)), поэтому вставка без неё падает на ограничении, а не «работает по умолчанию».

Сериализация двойная: частичный уникальный индекс `phone_identity_numbers_open_number_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) делает второй открытый период на то же значение невозможным, а advisory lock не даёт двум конкурентам дойти до вставки одновременно. `23505` по этому индексу после ожидания лока — `IDENTITY_CONFLICT` (не ретрай).

### 5.1.3. Ротация ключа digest

**Одновременно действует ровно один ключ digest.** Это не ограничение удобства, а условие корректности: индекс уникальности построен по `number_digest`, а digest зависит от ключа. При двух активных ключах одно и то же значение номера дало бы два разных digest и, следовательно, два открытых периода — ровно то, что индекс должен запрещать.

Поэтому ротация выполняется как отдельная контролируемая операция, а не как смена конфига:

1. Intake останавливается (или берётся эксклюзивный advisory-lock по всему пространству номеров).
2. В одной транзакции для **всех** строк `phone_identity_numbers` — открытых и закрытых — пересчитывается `number_digest` и проставляется новый `digest_key_id`.
3. Старый ключ остаётся в ring только для расшифровки `number_cipher`; для digest он больше не используется.
4. После commit частичные уникальные индексы перестраиваются; нарушение уникальности означает, что в базе уже были два периода на одно значение — миграция откатывается и требует разбора.

Ограничение первого среза: ротация не реализуется в P07-01. Ключ фиксируется один раз при провижининге, а в контракте остаётся процедура на случай, если она понадобится.

### 5.2. Привязка endpoint

```text
binding = SELECT id, identity_id, cross_channel_mode, cross_channel_basis, cross_channel_consent_id
          FROM foundation.endpoint_bindings
          WHERE endpoint_id = $endpoint AND state = 'ACTIVE' FOR UPDATE

ЕСЛИ binding найден И binding.identity_id = identity:  binding_id = binding.id
ЕСЛИ binding найден И binding.identity_id <> identity: IDENTITY_CONFLICT
ИНАЧЕ:
    INSERT foundation.endpoint_bindings(
        id, endpoint_id, identity_id, binding_version=1, state='ACTIVE',
        cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
    -- значения режима и основания берутся из таблицы ниже, НЕ из DEFAULT
```

Режим и основание при создании привязки задаются провайдером подключения, а не константой:

| Провайдер | `cross_channel_mode` | `cross_channel_basis` | `cross_channel_consent_id` |
|---|---|---|---|
| `TG` | `ALLOWED` | `PLATFORM_UNRESTRICTED` | `NULL` |
| `MAX` | `CONSENT_REQUIRED` | `NULL` | `NULL` |
| `VK` | `LOCAL_ONLY` | `NULL` | `NULL` |

`LOCAL_ONLY` для `VK` — не «настройка по умолчанию», а осознанное состояние: VK в первой версии не участвует в доказательстве номера (D22), поэтому межканальная история для него не строится.

**Почему нельзя полагаться на `DEFAULT`.** Прежняя редакция объявляла `cross_channel_mode NOT NULL DEFAULT 'LOCAL_ONLY'` и не передавала режим при вставке: Telegram-привязка создавалась локальной, и клиент не видел историю из других каналов, хотя контракт это обещал. Теперь колонки без `DEFAULT`, вставка обязана их указать, а `PLATFORM_UNRESTRICTED` вне Telegram отклоняется триггером ([ядро §2.7](P07-CORE-CONTRACT.md#27-режим-привязки-межканальный-локальный-требует-согласия)).

Уникальный индекс `endpoint_bindings_active_endpoint_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) гарантирует одну активную привязку на endpoint; `23505` — `IDENTITY_CONFLICT`.

### 5.3. Явные запреты

| Ситуация | Ответ | Раскрытие |
|---|---|---|
| Номер уже принадлежит другой идентичности, привязка этого endpoint указывает на неё | `IDENTITY_CONFLICT` | нет: ни номера, ни истории, ни признака существования заявок |
| Привязка существует и указывает на другую идентичность, чем открытый период | `IDENTITY_CONFLICT` | нет |
| Совпадение неоднозначно (два кандидата) | `IDENTITY_CONFLICT` | нет |
| Конкурентное создание первым обращением | проигравший получает `IDENTITY_CONFLICT` (ядро §7.2) | нет |

`IDENTITY_CONFLICT` не содержит ни идентификаторов, ни счётчиков, ни времени — иначе он становится оракулом существования чужой истории. Разрешение конфликта и спорной принадлежности — P07-02, не 01.

### 5.4. Кто создаёт endpoint при первом обращении

По D44 сервис приёма создаёт `channel_endpoints` лениво в той же транзакции. На шаге 7 §4.1 он уже проверил доказательство и заблокировал номер.

```sql
-- Шаг 7 §4.1: чтение с блокировкой, при отсутствии — создание.
-- first_seen_at/last_seen_at не передаются: у них DEFAULT clock_timestamp(),
-- а колоночный грант INSERT их не включает (ядро §12.1).
INSERT INTO foundation.channel_endpoints(id, connection_id, subject, state)
VALUES ($id, $connectionId, $subject, 'ACTIVE')
ON CONFLICT (connection_id, subject) DO UPDATE SET last_seen_at = clock_timestamp()
RETURNING id, state;
```

Правила:

1. **Лениво, а не при настройке подключения.** Настройка бота не знает, кто напишет первым; предварительное заведение аккаунтов означало бы ручную работу на каждого клиента.
2. **Создание идемпотентно.** `ON CONFLICT (connection_id, subject)` опирается на уникальный индекс пары; гонка двух первых событий даёт одну строку.
3. **`first_seen_at` не перезаписывается** при обновлении; меняется только `last_seen_at`.
4. **Создание фиксируется в аудите** без номера и без `payloadSha256`.
5. **`state='ACTIVE'` только при действующем подключении.** Если подключение не `ACTIVE`, шаг 5 уже отказывает до вставки — endpoint не появляется.
6. **Адаптер endpoint не создаёт.** Он владеет транспортом и не пишет в доменные таблицы (контракт адаптеров §1).

**Почему не адаптер и не провижининг.** Адаптер создавал бы доменную запись в обход проверок ядра §2.2 (метод, TTL, `senderLink`), то есть до валидации доказательства. Провижининг не может перечислить будущих клиентов. Сервис — единственная точка, где доказательство уже проверено, а транзакция открыта.

`number_key_id`/`number_nonce`/`number_cipher`/`number_tag`/`aad_context` заполняются существующей криптосхемой: `PayloadKind='IDENTITY_PHONE'`, `sealManagedPayload` ([payload-cipher.ts:182](../apps/api/src/requests/crypto/payload-cipher.ts#L182)), слот — `keySlots.create({ environment, cellId: <id строки phone_identity_numbers>, requestId: <identity_id>, kind: 'IDENTITY_PHONE', revision: 1 }, wrap)`.

Требуемые точечные правки (01a):

| Файл | Строка | Правка |
|---|---|---|
| [payload-cipher.ts:52](../apps/api/src/requests/crypto/payload-cipher.ts#L52) | `PayloadKind` | добавить `'IDENTITY_PHONE'` |
| [payload-cipher.ts:117](../apps/api/src/requests/crypto/payload-cipher.ts#L117) | `PAYLOAD_KINDS` | добавить `'IDENTITY_PHONE'` |
| [payload-key-directory.ts:54](../apps/api/src/requests/crypto/payload-key-directory.ts#L54) | `PAYLOAD_KINDS` | добавить `'IDENTITY_PHONE'` |

Слот-директория требует UUID в полях `cellId` и `requestId` ([payload-key-directory.ts:80](../apps/api/src/requests/crypto/payload-key-directory.ts#L80)), поэтому `requestId` получает `identity_id` (оба — UUID). Это осознанное переиспользование поля: формат слота на диске не меняется, миграция слотов не нужна. Директория доступна только на Linux ([payload-key-directory.ts:239](../apps/api/src/requests/crypto/payload-key-directory.ts#L239)) — интеграционные тесты 01b исполняются в лабораторном Linux-контуре, не на Windows-хосте.

---

## 6. Чтение истории

Метод `RequestIntake.readChannelHistory(channel: P07ChannelContext, cursor: string | null, limit: number): Promise<P07HistoryPage>`.

| № | Шаг | Деталь | Отказ |
|---|---|---|---|
| 1 | Разрешить endpoint | В той же транзакции `READ COMMITTED` взять разделяемую advisory-блокировку подключения. Прочитать и проверить `ACTIVE` у подключения обычным `SELECT`. Найти существующий `ACTIVE` endpoint по доверенным `connectionId + subject` и взять `FOR SHARE OF e` только на его строку. Чтение истории не создаёт endpoint | `NOT_FOUND` |
| 2 | **Заблокировать привязку и получить режим** | `SELECT id, identity_id, cross_channel_mode FROM foundation.endpoint_bindings WHERE endpoint_id=$1 AND state='ACTIVE' FOR SHARE` — блокировка обязательна: без неё отзыв между получением режима и выборкой оставит чтение со старым допуском | `NOT_FOUND` |
| 3 | Проверить привязку к исходной идентичности | сравнивать с `request_channel_origins.identity_id` в самой выборке, а не только с текущей привязкой | — |
| 4 | Разобрать курсор | формат `createdAt~publicNumber~scope` с `scope = sha256('p07-history-v1' \| identity_id \| binding_id \| cross_channel_mode \| limit)`, по образцу [registry/store.ts:148](../apps/api/src/requests/registry/store.ts#L148). Режим входит в scope: смена режима обязана ломать прежний курсор, иначе страница смешается из двух разных объёмов | `INVALID_REQUEST` |
| 5 | Выборка | в **той же транзакции** и под той же блокировкой: `SELECT request.public_number::text, request.status, request.created_at FROM foundation.request_channel_origins origin JOIN foundation.requests request ON request.id=origin.request_id WHERE origin.identity_id=$1 AND (origin.endpoint_id=$2 OR $3='ALLOWED') AND (request.created_at,request.public_number) < ($4,$5) ORDER BY request.created_at DESC, request.public_number DESC LIMIT $6`, где `$2` — читающий endpoint, `$3` — его `cross_channel_mode` | `NOT_READY` |
| 6 | Проекция | `publicNumber` + `CLIENT_STATUS_MAP[status] ?? 'UNKNOWN'`; внутреннее имя статуса не покидает сервер | — |
| 7 | Активность | upsert шага 26 §4.1, `GREATEST`, та же транзакция | `NOT_READY` |
| 8 | Курсор | `null`, если страница неполная; иначе строка последнего элемента | — |

Правила:

1. **`404`, никогда `403`** (D9). Отозванная привязка, чужой endpoint, неизвестный `subject`, неактивное подключение — один и тот же `NOT_FOUND`. Коды `BINDING_REVOKED` и `HISTORY_NOT_AVAILABLE` (ядро §11) остаются **внутренними причинами** для аудита и телеметрии; в ответе всегда `NOT_FOUND`.
2. Проверка привязки выполняется **при каждом** чтении, не кэшируется между вызовами.
3. Выборка идёт по `request_channel_origins.identity_id` — исходной принадлежности (ядро §1.2), а не по текущему контакту, `customer_id` или `endpoint_id`. **Но одного `identity_id` недостаточно:** у идентичности может быть несколько аккаунтов, и при `LOCAL_ONLY` клиент не должен видеть заявки, созданные другим аккаунтом. Поэтому режим привязки входит в то же условие `WHERE`, а не проверяется после выборки — иначе одна страница может вернуть лишние строки, а курсор посчитает неверный объём.
4. При `cross_channel_mode='ALLOWED'` клиент видит всю историю идентичности. При `LOCAL_ONLY` и `CONSENT_REQUIRED` — только заявки собственного endpoint (ядро §2.8). Третьего поведения нет.
5. Смена режима между страницами ломает курсор намеренно: `cross_channel_mode` входит в `scope` курсора, поэтому клиент получает `INVALID_REQUEST` и начинает чтение заново, вместо того чтобы получить смешанную страницу.
6. Срок неактивности в 01 не проверяется вообще: порог, Б3 и Б4 — P07-02. Возврат через прежний аккаунт с действующей привязкой не зависит от давности (сценарий Б1).
7. Группы не учитываются: заявки других участников группы не видны — это P07-04.
8. Чтение не пишет `identity_activity` при отказе: активность обновляется только успешным просмотром (ядро §10 п. 2). При `LOCAL_ONLY` успешный просмотр обновляет активность идентичности — это записанное поведение, а не утечка.

---

## 7. Видимость в CRM (01c)

### 7.1. Общий предикат основания

Ядро §9.2 требует один `requestBasis` с тремя ветвями вместо пары `formBasis`/`manualBasis` ([service.ts:201](../apps/api/src/requests/intake/service.ts#L201), [service.ts:212](../apps/api/src/requests/intake/service.ts#L212), [service.ts:440](../apps/api/src/requests/intake/service.ts#L440)).

Новый модуль `apps/api/src/requests/registry/basis.ts`:

```ts
export type RequestBasisKind = 'FORM' | 'MANUAL' | 'CHANNEL';
export function requestBasisSql(requireCurrentDocument: boolean): string;  // = текущий registryVisibilitySql + третья ветвь
export async function readRequestBasis(client, requestId, requireCurrentDocument): Promise<
  | { kind:'FORM'; sessionId: string; consentId: string; documentVersionId: string }
  | { kind:'MANUAL'; evidence: StaffEvidence }
  | { kind:'CHANNEL'; identityId: string; consentId: string; proofId: string }>;
```

`registryVisibilitySql` ([registry/store.ts:39](../apps/api/src/requests/registry/store.ts#L39)) становится обёрткой над `requestBasisSql`, чтобы не менять шесть существующих вызовов: [registry/store.ts:105](../apps/api/src/requests/registry/store.ts#L105), [registry/store.ts:192](../apps/api/src/requests/registry/store.ts#L192), [dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36), [dashboard/store.ts:49](../apps/api/src/requests/dashboard/store.ts#L49), [dashboard/store.ts:84](../apps/api/src/requests/dashboard/store.ts#L84), [search/index.ts:124](../apps/api/src/requests/search/index.ts#L124).

### 7.2. Точки изменения

| Файл | Функция / константа | Строки (текущие) | Изменение |
|---|---|---|---|
| `registry/store.ts` | `registryVisibilitySql` | 39–58 | третья ветвь дословно по ядру §9.1 |
| `registry/store.ts` | `scanRegistry` | 158–197; фильтры 163–173; join 189–190 | `LEFT JOIN foundation.request_channel_origins AS origin ON origin.request_id=request.id`; `provider` фильтр → `coalesce(channel.provider, origin.provider)` (иначе фильтр провайдера скрывает заявки `C`) |
| `registry/store.ts` | `registryBasisJoins` | 34–37 | без изменений: `submit`/`manual` остаются `LEFT JOIN`, третья ветвь живёт в `EXISTS` |
| `card/store.ts` | `readCard` | 11–46 | `provider`: `coalesce(choice.provider, origin.provider)`; добавить `channel: { provider } \| null` из origins |
| `card/store.ts` | `readTimeline` | 55–66, проверка 63 | Для события `CreateRepair` актора `C` добавить `actorChannel` (`TG`, `VK` или `MAX`) из подключения фактического endpoint. Для `F` и `STAFF` состав полей сохраняется. |
| `dashboard/store.ts` | `captureDashboard` | 41–74 | код не меняется; заявки `C` попадают в `newRequests` (`QUEUE_STATUSES.newRequests=['NEW']`, [contract.ts:17](../apps/api/src/requests/dashboard/contract.ts#L17)) |
| `dashboard/store.ts` | `activeCallback` | 36 | не меняется: требует `livePhonePermission`, у `C` его нет и быть не может |
| `search/index.ts` | `setContact` / `insertContact` | 51–65 | для `C` вызывать с `phoneEnabled=false`; `name_token` пишется всегда (`NOT NULL`, [search-v1.sql:16](../infra/p06-lab/search-v1.sql#L16)) |
| `search/index.ts` | `rebuild` | 111–150 | не меняется: `registryVisibilitySql(true)` включает `C` автоматически, `livePhonePermission` даёт `phoneEnabled=false` |
| `intake/service.ts` | `readStaffCard` | 488–505 | `canStartReview` уже допускает `status==='NEW'` (строка 492); правок не требуется |
| `intake/service.ts` | `manualBasis` / `formBasis` | 201–218, 440–449 | вынести в `intake/basis.ts` (`formBasisOf` / `manualBasisOf`, дословно) и диспетчеризовать вид в `resolveStaffBasis`: edge → FORM, origin → CHANNEL, `MANUAL_INTAKE` → MANUAL. **Не через `readRequestBasis`** — см. §12, R6 |
| `workflow/registry.ts` | `REGISTRY` | 290–312 | добавить C-строку §7.3 |

### 7.3. Workflow

```ts
{ command: 'CreateRepair', actors: ['C'], from: null, requiresType: 'REPAIR',
  to: ['NEW'], targetSelector: null, resultingType: 'REPAIR',
  decision: 'EXECUTABLE', awaitDependency: null, branch: 'MESSENGER' }
```

Решение владельца D5: **версионирование не вводится**. Проект до релиза, сохранённых заявок нет. Строка безопасна сама по себе: `actors:['C']` не совпадает с `['F']`/`['S']`, поэтому для F/S она не выбирается.

| Правка | Файл, строки | Требование |
|---|---|---|
| Строка `CreateRepair` для `C` | [registry.ts:290](../apps/api/src/requests/workflow/registry.ts#L290), `REGISTRY` | добавляется после строк S; прежние строки не меняются |
| `ActorClass` | [registry.ts:54](../apps/api/src/requests/workflow/registry.ts#L54) | уже содержит `'C'` — правка не требуется |
| `Actor` в effects | [effects.ts:11](../apps/api/src/requests/intake/effects.ts#L11) | расширить до `'F' \| 'STAFF' \| 'C'`; `principal` для `C` — `'C:' + endpointId` |
| `SUPPORTED_WORKFLOW_VERSIONS` | [registry.ts:207](../apps/api/src/requests/workflow/registry.ts#L207) | **не меняется**: `['wf-r2-p05-v1']` |
| `channelPolicyId` | `RequestIntakeConfig` ([service.ts:60](../apps/api/src/requests/intake/service.ts#L60)) | создание `C` использует `currentPolicyId` — отдельный пакет не нужен |

Защитный тест вместо версионирования: `p07-workflow-compat.test.ts` проверяет, что `decide()` с актором `F`/`S` не возвращает строку `C` ни при каком статусе и ветви, и падает, если кто-то расширит `actors` существующей строки.

`StartReview` уже допускает `from:['NEW','CALLBACK_REQUIRED']`, `branch:null` ([registry.ts:314](../apps/api/src/requests/workflow/registry.ts#L314)) и после 01b переводит заявку `C` из `NEW` в `MANAGER_REVIEW` без новых строк.

### 7.4. Границы видимости

| Правило | Следствие |
|---|---|
| Телефонный поиск не находит заявки `C` | `livePhonePermission` требует `contact_mode='PHONE'` и живой `GIVEN` ([registry/store.ts:89](../apps/api/src/requests/registry/store.ts#L89)) — осознанно, ядро §9.3 |
| Поиск по имени находит заявку `C` | `name_token` пишется из имени или заглушки; поиск по строке заглушки эквивалентен «заявки канала без имени» |
| После смены текущей версии документа заявка выпадает из поиска по имени/телефону | `requireCurrentDocument=true` в поиске — то же поведение, что у P05 |
| Сотрудник вне city scope не видит заявку | `staff.authorizeCity` ([service.ts:424](../apps/api/src/requests/intake/service.ts#L424)) и `city_id` в предикатах реестра |

---

## 8. Совместимость P05/P06

### 8.1. Что не меняется

| Инвариант | Подтверждение |
|---|---|
| Создание F и S, их доказательства | `submitForm` ([service.ts:235](../apps/api/src/requests/intake/service.ts#L235)), `submitStaff` ([service.ts:280](../apps/api/src/requests/intake/service.ts#L280)) не редактируются; `request_session_submits`/`request_staff_evidence` не трогаются |
| Две действующие формы `CreateRepair` в guard | [migration.sql:465](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L465)–482: ветви не переписываются, третья добавляется после них |
| Повтор команд F/S | `checkedReceipt`/`replayReceipt`/`findEvent` ([effects.ts:39](../apps/api/src/requests/intake/effects.ts#L39), 67, 85) без изменений; `intentOf` для F/S остаётся проводным телом |
| Проводной контракт P05 | `P05_ROUTES` ([p05.ts:200](../packages/p03-contracts/src/p05.ts#L200)), `P05_BODY_OPERATIONS`, `P05_PROBLEM_STATUS` не расширяются |
| Исторические миграции | 24 файла до `20261125000100_request_intake_effects` не редактируются |
| Release-композиция R | новые модули не попадают в R-точки входа |
| Коды отказа P05 | `RequestFailureCode` только расширяется; `STATUS` ([errors.ts:9](../apps/api/src/requests/intake/errors.ts#L9)) получает 6 новых строк |

### 8.2. Регрессии, доказывающие совместимость

| Команда | Что доказывает |
|---|---|
| `corepack pnpm exec vitest run apps/api/tests/p05-intake-http.test.ts` | F/S создание, доказательства, повтор, отказы — на новой схеме |
| `corepack pnpm exec vitest run apps/api/tests/p05-wire.test.ts` | Проводной контракт P05 не изменился |
| `corepack pnpm exec vitest run apps/api/tests/p05-compiled-intake.test.ts` | Компилируемый intake-путь F/S |
| `corepack pnpm exec vitest run apps/api/tests/p05-release-composition.test.ts` | Канальные модули не просочились в R |
| `corepack pnpm exec vitest run apps/api/tests/p05-migration-history-integrity.test.ts` | Цепочка миграций целостна; профили S0–S3 остаются **21/22/23/24** без изменений ([тест:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20)), добавляется отдельный профиль `P07` ([ядро §12](P07-CORE-CONTRACT.md#12-порядок-миграций)) |
| `corepack pnpm exec vitest run apps/api/tests/p06-registry.test.ts apps/api/tests/p06-gap-unit.test.ts apps/api/tests/p06-gap-db.test.ts apps/api/tests/p06-gap-http.test.ts` | Реестр, поиск, карточка, дашборд P06 не деградировали |
| `corepack pnpm run db:test-constraints` | Ограничения БД: чистая установка, upgrade, восстановление |

Отдельно проверяется, что upgrade со снимка P05/P06 проходит новые ограничения: `request_events_actor_exactly_one_check` ([ядро §4.3](P07-CORE-CONTRACT.md#4-актор-c)) добавляется к таблице с историческими строками и обязан приниматься на реальном снимке, а не только на чистой БД.

---

## 9. Коды отказа

Базовые коды — [errors.ts:3](../apps/api/src/requests/intake/errors.ts#L3); новые добавляются в `RequestFailureCode` и `STATUS`.

| Код | HTTP | Срез | Когда |
|---|---|---|---|
| `INVALID_REQUEST` | 400 | 01b | Ключ не UUID, номер не нормализуется в E.164, курсор испорчен |
| `UNPROCESSABLE` | 422 | 01b | Окно визита: `to<=from`, > 8 ч, > 7 интервалов, пересечение; несовместимая модель/категория |
| `NOT_FOUND` | 404 | 01b | Чужой/неизвестный endpoint, отозванная привязка, неактивное подключение (D9) |
| `NOT_READY` | 503 | 01b | Fences, город, справочник, неполный receipt, недоступная зависимость |
| `FORBIDDEN` | 403 | 01c | Сотрудник без capability/city scope — только собственный ресурс |
| `CONFLICT` | 409 | 01b/01c | Неисполнимая строка workflow, неактивная ссылка справочника |
| `CONSENT_REQUIRED` | 409 | 01b | Нет действующего `GIVEN`, версия документа не текущая, отзыв |
| `IDEMPOTENCY_KEY_REUSED` | 409 | 01b | Тот же ключ, другой стабильный интент |
| `CHANNEL_NOT_READY` | 409 | 01b | Подключение не `ACTIVE`, доказательство не может быть проверено |
| `CHANNEL_PROOF_REQUIRED` | **403** | 01b | Нет доказательства, недопустимый `method`, чужой endpoint, `SYNTHETIC_TEST` вне синтетики, доказательство уже израсходовано |
| `CHANNEL_PROOF_STALE` | **409** | 01b | доказательство было просрочено при первичном серверном приёме либо сохранённые даты приёма выходят за допустимое окно (D10/D61) |
| `CHANNEL_ORIGIN_REQUIRED` | **403** | 01c | Команда `C` без происхождения канала (резерв: команд `C` в 01 нет) |
| `IDENTITY_CONFLICT` | **409** | 01b | Номер занят, привязка указывает на другую идентичность, совпадение неоднозначно, конкурентное создание |
| `BINDING_REVOKED` | **404** | 01b | Внутренняя причина отказа; в ответе всегда `NOT_FOUND` |
| `HISTORY_NOT_AVAILABLE` | **404** | 01b | Внутренняя причина (Б3/Б4); в 01 не выдаётся, зарезервирован для P07-02 |
| `CITY_CONTEXT_STALE` | 409 | 01c | Команда сотрудника из другого города |
| `PRECONDITION_REQUIRED` / `PRECONDITION_FAILED` | 428 / 412 | 01c | `If-Match` в командах S |
| `QUOTA` | 429 | 01c | Бюджет поиска |
| `REQUEST_RULES_UNAVAILABLE` | 503 | 01a/01b | Пакет `wf-r2-p05-v1` не поддерживается или digest не совпал |
| `DEPENDENCY_UNAVAILABLE` | 503 | 01c | Порт покрытия/доставки отсутствует |
| `BODY_TOO_LARGE` | 413 | 01b | Тело больше лимита транспорта |

Правило ядра §11 сохраняется буквально: отсутствие доступа к чужой истории — всегда `404`. `403` означает «аутентифицирован и действует на своём ресурсе, но действие запрещено».

---

## 10. Тесты

| Файл | Срез | Что доказывает |
|---|---|---|
| `apps/api/tests/p07-identity-unit.test.ts` | 01a | Нормализация E.164, digest, различение пяти сущностей, запрет вывода права из принадлежности |
| `apps/api/tests/p07-identity-db.test.ts` | 01a | Частичные уникальные индексы: один открытый период на номер и на идентичность; отказ второго открытия; одна активная привязка на endpoint |
| `apps/api/tests/p07-proof-db.test.ts` | 01a | БД требует согласованных дат приёма, чужой endpoint и `SYNTHETIC_TEST` вне синтетики отклоняются, расход однократный |
| `apps/api/tests/p07-consent-db.test.ts` | 01a | `GIVEN` только на текущей версии документа в обеих ветвях; ветвь `FORM` не изменилась; ветвь `CHANNEL` требует активной привязки; согласие нельзя перенести между владельцами; уникальность в пространстве владельца |
| `apps/api/tests/p07-effect-guard-db.test.ts` | 01a | Третья форма `CreateRepair`: отсутствие происхождения, телефонной строки, `request_channel_choices`, лишней/недостающей политики звонка — каждая по отдельности отвергается |
| `apps/api/tests/p07-workflow-compat.test.ts` | 01a | Защитный тест вместо версионирования (D5): C-строка не выбирается для `F`/`S` ни при каком статусе и ветви; расширение `actors` существующей строки ломает тест |
| `apps/api/tests/p07-client-status-unit.test.ts` | 01a | Полнота `CLIENT_STATUS_MAP` против `ALL_STATUSES` ([registry.ts:190](../apps/api/src/requests/workflow/registry.ts#L190)); неизвестный статус → `UNKNOWN` |
| `apps/api/tests/p07-call-policy-unit.test.ts` | 01a | `DO_NOT_CALL` блокирует; `UNSPECIFIED` без `GIVEN` не разрешает; отсутствие строки не меняет P05 |
| `apps/api/tests/p07-source-provisioning-db.test.ts` | 01a | На чистой схеме все три метки имеют действующую версию. Upgrade с существующим кодом под другим UUID сохраняет фактический ID и опубликованный указатель. Повтор блока наполнения не дублирует версии. Роль runtime не вставляет системную запись и запись без проверяющего. Допуск P03/P05/P06 и `activeReference` работают на новой схеме |
| `apps/api/tests/p07-channel-submit-db.test.ts` | 01b | Создание, повторы, `IDEMPOTENCY_KEY_REUSED`, откат при сбое, `IDENTITY_CONFLICT`. Контакт, свежий при приёме, принимается после задержки обработки. Контакт, уже просроченный к приёму, отклоняется |
| `apps/api/tests/p07-history-db.test.ts` | 01b | Под runtime проверяются своя история, активность и пагинация. Чужой endpoint, отозванная привязка и зафиксированный до чтения suspend дают `404`. Конкурентный suspend и чтение сериализуются. D43 проверяет историю Telegram по тому же номеру и отказ при известной перевыдаче |
| `apps/api/tests/p07-crm-visibility-db.test.ts` | 01c | Реестр, поиск, карточка, дашборд на одном snapshot; `StartReview` из `NEW`; сотрудник вне scope не получает запись |

```powershell
corepack pnpm exec vitest run apps/api/tests/p07-identity-unit.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-identity-db.test.ts apps/api/tests/p07-proof-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-consent-db.test.ts apps/api/tests/p07-effect-guard-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-workflow-compat.test.ts apps/api/tests/p07-client-status-unit.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-call-policy-unit.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-channel-submit-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-history-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-crm-visibility-db.test.ts
```

Требования к изоляции:

1. Интеграционные файлы выполняются только на **отдельной** PostgreSQL (`127.0.0.1:55432`, отдельная БД, `fixlevelup_runtime`/`fixlevelup_migrator`) и только по явному opt-in — как [p06-gap-db.test.ts:47](../apps/api/tests/p06-gap-db.test.ts#L47): `FIXLEVELUP_SYNTHETIC_ORCHESTRATOR=1`, `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1` плюс флаг своего файла (`FIXLEVELUP_P07_IDENTITY_PROOF`, `FIXLEVELUP_P07_SUBMIT_PROOF`, `FIXLEVELUP_P07_HISTORY_PROOF`, `FIXLEVELUP_P07_CRM_PROOF`).
2. Композиция строится через `startIsolatedIntake` ([p05-composition.ts:25](../apps/api/tests/p05-composition.ts#L25)); в `RequestIntakeConfig` добавляется синтетический канал-порт, в `startIsolatedIntake` — его проводка. Порт существует только в T-композиции и не имеет реализации в R.
3. Синтетическое доказательство допускается только при `environment='SYNTHETIC'`; `LIVE` его отвергает.
4. Подключение к рабочей БД, реальный бот и данные клиентов в объём 01 не входят (спека §31).
5. Пропуск теста не считается прохождением; отчёт фиксирует число пройденных и пропущенных проверок.

---

## 11. Открытые вопросы к владельцу

Остались только те, что не закрыты решениями D1–D9 ядра.

| ID | Вопрос | Почему нельзя решить внутри контракта | Предложение |
|---|---|---|---|
| **Q2** | Нужен ли клиенту идентификатор заявки помимо `publicNumber` | Спека §24 ограничивает строку истории номером и статусом; командам `C` в P07-04 понадобится стабильная ссылка, а публичный номер не является ключом | Решено (D18): `P07SubmitResult`/`P07HistoryItem` без `requestId`; в P07-04 ввести отдельный непрозрачный handle |
| **Q3** | Текст заглушки имени контакта | Заглушка видна сотруднику в карточке и попадает в `name_token` поиска; формулировка — продуктовое решение | Решено (D17): `'Клиент канала'` |
| **Q4** | Расхождение `displayName` с прежним именем контакта | В 01 имя не сверяется и не обновляет прежние ревизии; при смене имени профиля карточка покажет новое имя | Оставить как есть в 01, сверку и обновление отнести к P07-04 вместе с клиентской карточкой |

**Закрыто.** Q1 (ключ digest) решён добавлением `digest_key_id` в `phone_identity_numbers` (миграция 025) и процедурой ротации в §5.1.1; остаётся только подтверждение, что ротация в P07-01 не выполняется.

---

## 12. Расхождения с ядром и уточнения

**Статус после правки от 30.11.2026.** R1–R10 разобраны; закрытые помечены, чтобы к ним не возвращались.

| ID | Где | Суть | Состояние |
|---|---|---|---|
| **R1** | [migration.sql:399–411](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L399) | Guard различал только `IF actor_type='F' … ELSE …`, из-за чего `C` попадал в ветвь `STAFF` и требовал `MANUAL_INTAKE` | **Закрыто.** Ядро §5.3 переписано на явные `IF / ELSIF (C) / ELSE (STAFF)`. Составлено так, что ветвь `C` отдельная, а не «дополнительный блок ниже» |
| **R2** | [migration.sql:375–379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375) | Перечень пар «актор — команда» не содержал `C` | **Закрыто.** Ядро §4.4 добавляет отдельную дизъюнкцию для `C` + `CreateRepair` |
| **R3** | [effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22), ядро §7.2 | HMAC покрывал проводное тело, из-за чего законный повтор после смены доказательства давал ложный конфликт | **Закрыто.** Ядро §7.2 и этот документ §4.4 фиксируют один стабильный состав отпечатка без полей доказательства |
| **R4** | Ядро §1.2 | Не было `digest_key_id`, ротация невыразима | **Закрыто.** Колонка добавлена в 025; процедура ротации описана в §5.1.1; вставка обязана её передавать |
| **R5** | Ядро §2.2, §11 | Не определено, что отвечать на израсходованное доказательство | **Закрыто.** Рассматривается как отсутствие доказательства: `CHANNEL_PROOF_REQUIRED`. Отдельный код не вводится |
| **R6** | [registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47) vs ядро §9.1 | В ветви F есть `r.version <= request.row_version`, в третьей ветви не было | **Закрыто.** Ядро §9.5 требует включить для паритета |
| **R7** | [p05.ts:765](../packages/p03-contracts/src/p05.ts#L765) | `decodeP05PreferredVisit` допускает окно до 14 суток, канал — до 7 окон по ≤ 8 ч | **Открыто по решению.** P05 не меняется; различие политик фиксируется в [P05-WIRE](P05-WIRE.md) при правке этого документа |
| **R8** | [p05-migration-history-integrity.test.ts:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20) | Профили S0–S3 зафиксированы как 21/22/23/24 | **Закрыто иначе, чем предлагалось.** Поднимать значения нельзя: это переписало бы историю P05. Вводится отдельный профиль `P07` (ядро §12) |
| **R9** | [registry/store.ts:190](../apps/api/src/requests/registry/store.ts#L190) | Фильтр провайдера опирался только на `request_channel_choices` | **Закрыто.** Ядро §9.4 требует `coalesce(channel.provider, origin.provider)` |
| **R10** | [card/store.ts:63](../apps/api/src/requests/card/store.ts#L63) | Лента событий карточки отвергает актора, кроме `F`/`STAFF` | **Закрыто.** Ядро §9.4 требует допустить `'C'` |
| **R11** | [intake/basis.ts](../apps/api/src/requests/intake/basis.ts) | §7.2 предписывал перевести `manualBasis`/`formBasis` на `readRequestBasis`, но тот отвечает «видно ли заявку» и отдаёт `NOT_FOUND`, когда основание протухло | **Закрыто.** Диспетчеризация по структуре (`resolveStaffBasis`): edge → FORM, origin → CHANNEL, `MANUAL_INTAKE` → MANUAL; каждый вид сам сообщает живость. Иначе протухшее основание давало 404 вместо RESTRICTED/`CONSENT_REQUIRED`, что ломало и P05, и закрывающие команды |
| **R12** | [registry/basis.ts:109](../apps/api/src/requests/registry/basis.ts#L109) | `current` для CHANNEL считается по `requestBasisSql(false)`, где нет условия `current_version_id` | **Открыто по решению.** После публикации новой редакции текста канальная заявка остаётся `current:true`, тогда как FORM-заявка становится `current:false` → `CONSENT_REQUIRED`. Нужно решение владельца о паритете; в 01 поведение безопасное (доступ не расширяется) |
