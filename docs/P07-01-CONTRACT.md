# P07-01 — контракт реализации: первая заявка из канала и своя история

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро P07](P07-CORE-CONTRACT.md), [спецификация P07-01](P07-01-SPEC.md), [сценарии А2/Б1/Е1 и §12](P07-SCENARIOS.md#L141), [план](P07-PLAN.md#L31) и сверка исходного кода на `8ea0e02`.

Ядро — источник истины по идентичности, доказательству, согласию, актору `C`, идемпотентности, статусам, видимости и кодам отказа. Этот документ **не переопределяет** ядро: он переводит его решения D1–D9 в конкретные файлы, сигнатуры, порядок операторов и проверки. Ссылки на разделы ядра даны как «ядро §N».

**Граница документа.** Проектный контракт, не реализация. Ни одна таблица, функция, маршрут или тест отсюда не созданы. Миграции P01–P05 не переписываются: все изменения добавочные.

---

## 1. Статус и область

### 1.1. Входит в P07-01

| Область | Содержание | Источник |
|---|---|---|
| Схема БД | Миграции 025–028, 030 по [ядру §12](P07-CORE-CONTRACT.md#12-таблицы5); провижининг 029 | ядро §1–§6, §12 |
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
| **01a** | Схема, строка workflow для `C`, словарь статусов, DTO-типы, провижининг меток источника `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX` | `prisma/migrations/…` (025–030), `apps/api/src/requests/workflow/registry.ts`, `apps/api/src/requests/history/status.ts`, `packages/p03-contracts/src/p07.ts` + подпуть `./p07` в `packages/p03-contracts/package.json`, `apps/api/src/requests/intake/errors.ts`, `apps/api/src/requests/crypto/payload-cipher.ts`, `apps/api/src/requests/crypto/payload-key-directory.ts` | P03, P05/P06 | БД допускает только допустимое сочетание доказательств; чистая установка и upgrade со снимка P05/P06 дают одинаковые инварианты; `p07-workflow-compat` подтверждает, что строка `C` не выбирается для F/S |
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
  readonly method: ChannelProofMethod;   // см. ядро §2.2
  readonly number: string;            // E.164, нормализован адаптером
  readonly payloadSha256: string;     // 64 hex
  readonly issuedAt: string;          // ISO-8601 UTC с миллисекундами
  /** Обязательно: доказывает, что номер принадлежит отправителю, а не переслан. */
  readonly senderLink: SenderLinkEvidence;
}
```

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
| 5 | Разрешить подключение и endpoint | `SELECT … FROM foundation.channel_connections c JOIN foundation.channel_endpoints e ON e.connection_id=c.id WHERE e.connection_id=$1 AND e.subject=$2 FOR SHARE` | `CHANNEL_NOT_READY` (нет строки, `c.state<>'ACTIVE'`), `CHANNEL_PROOF_REQUIRED` (`e.state<>'ACTIVE'`) |
| 6 | Проверить доказательство | нормализация E.164 → digest; `method` допустим для `provider`; `SYNTHETIC_TEST` только при `environment='SYNTHETIC'`; `issuedAt >= dbClock() - proofTtl`; endpoint принадлежит подключению — ядро §2.2 | `INVALID_REQUEST`, `CHANNEL_PROOF_REQUIRED`, `CHANNEL_PROOF_STALE`, `CHANNEL_NOT_READY` |
| 7 | Advisory lock по номеру | `SELECT pg_catalog.pg_advisory_xact_lock(734307, hashtext($1))` с `$1 = encode(number_digest,'hex')` | — |
| 8 | Разрешить идентичность | §5 этого документа | `IDENTITY_CONFLICT` |
| 9 | Разрешить привязку endpoint→идентичность | §5 | `IDENTITY_CONFLICT` |
| 10 | Зафиксировать доказательство | `INSERT INTO foundation.channel_proofs(id,connection_id,endpoint_id,method,number_digest,payload_sha256,issued_at,valid_until,state) VALUES (…,'FRESH')` | `CHANNEL_PROOF_REQUIRED` |
| 11 | Зафиксировать согласие | `lockConsent(client)` ([basis.ts:40](../apps/api/src/requests/intake/basis.ts#L40)), затем `INSERT INTO foundation.consent_records(…, session_id=NULL, channel_endpoint_id=$endpoint, source='CHANNEL', action='GIVEN') ON CONFLICT (channel_endpoint_id,evidence_ref) DO NOTHING`, затем перечитать строку | `CONSENT_REQUIRED` |
| 12 | Город | `currentCity(client)` ([basis.ts:18](../apps/api/src/requests/intake/basis.ts#L18)) — город только серверный, в DTO его нет | `NOT_READY` |
| 13 | Источник | `activeReference(client,'REQUEST_SOURCE',this.config.channelSourceEntryIds[provider])` — без города, значит COMPANY-scope ([basis.ts:71](../apps/api/src/requests/intake/basis.ts#L71)); три метки `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX` (D7) | `CONFLICT` |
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
| 28 | Финальная выборка часов | `dbClock(client)` один раз; `atDecision(deadlines, …)` ([service.ts:127](../apps/api/src/requests/intake/service.ts#L127)) с `[proof.valid_until,'CHANNEL_PROOF_STALE']`, `[source.validUntil,'CONFLICT']` | `CHANNEL_PROOF_STALE`, `CONFLICT` |

Шаги 21–24 в этом порядке не случайны: `request_call_policies.event_id` и `request_channel_origins.proof_id` ссылаются на уже вставленные строки, а третья форма guard ([migration.sql:453](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L453)) проверяется отложенно, поэтому порядок внутри транзакции свободен, но состав — нет.

### 4.2. Чего в транзакции быть не должно

| Запрещено | Причина |
|---|---|
| `INSERT INTO foundation.request_session_submits` | Веб-сессии нет; guard F-ветви требует её только для `actor_type='F'` ([migration.sql:400](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L400)) |
| `INSERT INTO foundation.phone_permission_events` | Третья форма требует ноль телефонных строк по событию ([migration.sql:473](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L473)) |
| `INSERT INTO foundation.request_channel_choices` | Третья форма требует ноль записей ([migration.sql:474](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L474)); `GIVEN` не выражает запрет звонка (D2) |
| `INSERT INTO foundation.consent_records` | Отдельная таблица канала (D4) |
| `writePhone(...)` | Право на звонок не выдаётся (ядро §6.3) |
| Телефон, `payloadSha256`, `subject` в `audit_logs`/`outbox_events` | Ядро §19; в аудит попадает только `actorId = endpoint_id` ([effects.ts:107](../apps/api/src/requests/intake/effects.ts#L107)) |
| Любой сетевой вызов и любой `await` вне транзакции | Один доменный результат, один commit |

### 4.3. Повтор и конфликт содержимого

| Шаг | Действие |
|---|---|
| 1 | После шагов 2–4 (fences) выполнить `findChannelEvent(client,{principal:'C:'+endpointId, operation:'CreateRepair', key})` — по образцу `findManualEvent` ([effects.ts:31](../apps/api/src/requests/intake/effects.ts#L31)) |
| 2 | Если события нет — идти по §4.1 с шага 5 |
| 3 | Если событие есть — **сначала** проверить действующую привязку endpoint к исходной идентичности заявки (ядро §7.3). Отозвана — `NOT_FOUND`, исход не раскрывается |
| 4 | `checkedReceipt(client,row,event.id)` ([effects.ts:67](../apps/api/src/requests/intake/effects.ts#L67)); неполный receipt — `NOT_READY` |
| 5 | `replayReceipt(ring,cmd,receipt)` ([effects.ts:85](../apps/api/src/requests/intake/effects.ts#L85)): равенство HMAC — `replayed:true`; расхождение — `IDEMPOTENCY_KEY_REUSED` |
| 6 | Свежесть доказательства на повторе **не** проверяется: повтор не создаёт заявку |

**Канонический интент повтора.** `cmd.body` для актора `C` — не проводной DTO, а стабильный доменный объект:

```ts
{ numberDigestHex, appliance, fault, address, preferredWindows, noCall, documentVersionId }
```

`issuedAt`, `payloadSha256` и `evidenceRef` в интент **не входят**: они меняются при каждом повторном доказательстве, и их включение превратило бы законный повтор после истечения 10-минутного TTL в ложный `IDEMPOTENCY_KEY_REUSED`. Для P05 `intentOf` продолжает брать проводное тело ([effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22)) — поведение F/S не меняется. См. §12, R3.

---

## 5. Разрешение идентичности

Алгоритм «первое обращение по номеру» (ядро §1.1, §7.2). Все шаги — в транзакции §4.1, после advisory lock шага 7.

### 5.1. Алгоритм

```text
digest = HMAC-SHA256(key, 'p07-number-v1' | environment | E.164)   // 32 байта
advisory_xact_lock(734307, hashtext(hex(digest)))

period = SELECT id, identity_id FROM foundation.phone_identity_numbers
         WHERE number_digest = $digest AND valid_to IS NULL FOR UPDATE

ЕСЛИ period найден:
    identity = period.identity_id
ИНАЧЕ:
    identity = INSERT foundation.phone_identities(id) RETURNING id
    cell = INSERT foundation.phone_identity_numbers(
        id, identity_id, number_digest, number_key_id, number_nonce,
        number_cipher, number_tag, aad_context)            -- ровно один открытый период
```

Сериализация двойная: частичный уникальный индекс `phone_identity_numbers_open_number_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) делает второй открытый период на то же значение невозможным, а advisory lock не даёт двум конкурентам дойти до вставки одновременно. `23505` по этому индексу после ожидания лока — `IDENTITY_CONFLICT` (не ретрай).

### 5.2. Привязка endpoint

```text
binding = SELECT id, identity_id FROM foundation.endpoint_bindings
          WHERE endpoint_id = $endpoint AND state = 'ACTIVE' FOR UPDATE

ЕСЛИ binding найден И binding.identity_id = identity:  binding_id = binding.id
ЕСЛИ binding найден И binding.identity_id <> identity: IDENTITY_CONFLICT
ИНАЧЕ:  INSERT foundation.endpoint_bindings(id, endpoint_id, identity_id, 1, 'ACTIVE')
```

Уникальный индекс `endpoint_bindings_active_endpoint_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) гарантирует одну активную привязку на endpoint; `23505` — `IDENTITY_CONFLICT`.

### 5.3. Явные запреты

| Ситуация | Ответ | Раскрытие |
|---|---|---|
| Номер уже принадлежит другой идентичности, привязка этого endpoint указывает на неё | `IDENTITY_CONFLICT` | нет: ни номера, ни истории, ни признака существования заявок |
| Привязка существует и указывает на другую идентичность, чем открытый период | `IDENTITY_CONFLICT` | нет |
| Совпадение неоднозначно (два кандидата) | `IDENTITY_CONFLICT` | нет |
| Конкурентное создание первым обращением | проигравший получает `IDENTITY_CONFLICT` (ядро §7.2) | нет |

`IDENTITY_CONFLICT` не содержит ни идентификаторов, ни счётчиков, ни времени — иначе он становится оракулом существования чужой истории. Разрешение конфликта и спорной принадлежности — P07-02, не 01.

### 5.4. Ключ digest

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
| 1 | Разрешить endpoint | как §4.1 шаг 5, `FOR SHARE`; endpoint `ACTIVE`, подключение `ACTIVE` | `NOT_FOUND` |
| 2 | Действующая привязка | `SELECT identity_id FROM foundation.endpoint_bindings WHERE endpoint_id=$1 AND state='ACTIVE'` | `NOT_FOUND` |
| 3 | Проверить привязку к исходной идентичности | сравнивать с `request_channel_origins.identity_id` в самой выборке, а не только с текущей привязкой | — |
| 4 | Разобрать курсор | формат `createdAt~publicNumber~scope` с `scope = sha256('p07-history-v1' \| identity_id \| limit)`, по образцу [registry/store.ts:148](../apps/api/src/requests/registry/store.ts#L148) | `INVALID_REQUEST` |
| 5 | Выборка | `SELECT request.public_number::text, request.status, request.created_at FROM foundation.request_channel_origins origin JOIN foundation.requests request ON request.id=origin.request_id WHERE origin.identity_id=$1 AND (request.created_at,request.public_number) < ($2,$3) ORDER BY request.created_at DESC, request.public_number DESC LIMIT $4` | `NOT_READY` |
| 6 | Проекция | `publicNumber` + `CLIENT_STATUS_MAP[status] ?? 'UNKNOWN'`; внутреннее имя статуса не покидает сервер | — |
| 7 | Активность | upsert шага 26 §4.1, `GREATEST`, та же транзакция | `NOT_READY` |
| 8 | Курсор | `null`, если страница неполная; иначе строка последнего элемента | — |

Правила:

1. **`404`, никогда `403`** (D9). Отозванная привязка, чужой endpoint, неизвестный `subject`, неактивное подключение — один и тот же `NOT_FOUND`. Коды `BINDING_REVOKED` и `HISTORY_NOT_AVAILABLE` (ядро §11) остаются **внутренними причинами** для аудита и телеметрии; в ответе всегда `NOT_FOUND`.
2. Проверка привязки выполняется **при каждом** чтении, не кэшируется между вызовами.
3. Выборка идёт по `request_channel_origins.identity_id` — исходной принадлежности (ядро §1.2), а не по текущему контакту, `customer_id` или `endpoint_id`.
4. Срок неактивности в 01 не проверяется вообще: порог, Б3 и Б4 — P07-02. Возврат через прежний аккаунт с действующей привязкой не зависит от давности (сценарий Б1).
5. Группы не учитываются: заявки других участников группы не видны — это P07-04.
6. Чтение не пишет `identity_activity` при отказе: активность обновляется только успешным просмотром (ядро §10 п. 2).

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
| `card/store.ts` | `readTimeline` | 55–66, проверка 63 | допустить `actor_type='C'` в множестве актор-классов (сейчас `'F'`/`'STAFF'` жёстко) |
| `dashboard/store.ts` | `captureDashboard` | 41–74 | код не меняется; заявки `C` попадают в `newRequests` (`QUEUE_STATUSES.newRequests=['NEW']`, [contract.ts:17](../apps/api/src/requests/dashboard/contract.ts#L17)) |
| `dashboard/store.ts` | `activeCallback` | 36 | не меняется: требует `livePhonePermission`, у `C` его нет и быть не может |
| `search/index.ts` | `setContact` / `insertContact` | 51–65 | для `C` вызывать с `phoneEnabled=false`; `name_token` пишется всегда (`NOT NULL`, [search-v1.sql:16](../infra/p06-lab/search-v1.sql#L16)) |
| `search/index.ts` | `rebuild` | 111–150 | не меняется: `registryVisibilitySql(true)` включает `C` автоматически, `livePhonePermission` даёт `phoneEnabled=false` |
| `intake/service.ts` | `readStaffCard` | 488–505 | `canStartReview` уже допускает `status==='NEW'` (строка 492); правок не требуется |
| `intake/service.ts` | `manualBasis` / `formBasis` | 201–218, 440–449 | перевести на `readRequestBasis`; поведение F/S не меняется |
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
| `corepack pnpm exec vitest run apps/api/tests/p05-migration-history-integrity.test.ts` | Цепочка миграций целостна; ожидаемые счётчики профилей (21/22/23/24, [тест:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20)) поднимаются до 27/28/29/30 |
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
| `CHANNEL_PROOF_STALE` | **409** | 01b | `issuedAt` старше TTL (15 минут, D10) |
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
| `apps/api/tests/p07-proof-db.test.ts` | 01a | Свежесть, чужой endpoint, `SYNTHETIC_TEST` вне синтетики, однократный расход доказательства |
| `apps/api/tests/p07-consent-db.test.ts` | 01a | `GIVEN` только на текущей версии документа в обеих ветвях; ветвь `FORM` не изменилась; ветвь `CHANNEL` требует активной привязки; согласие нельзя перенести между владельцами; уникальность в пространстве владельца |
| `apps/api/tests/p07-effect-guard-db.test.ts` | 01a | Третья форма `CreateRepair`: отсутствие происхождения, телефонной строки, `request_channel_choices`, лишней/недостающей политики звонка — каждая по отдельности отвергается |
| `apps/api/tests/p07-workflow-compat.test.ts` | 01a | Защитный тест вместо версионирования (D5): C-строка не выбирается для `F`/`S` ни при каком статусе и ветви; расширение `actors` существующей строки ломает тест |
| `apps/api/tests/p07-client-status-unit.test.ts` | 01a | Полнота `CLIENT_STATUS_MAP` против `ALL_STATUSES` ([registry.ts:190](../apps/api/src/requests/workflow/registry.ts#L190)); неизвестный статус → `UNKNOWN` |
| `apps/api/tests/p07-call-policy-unit.test.ts` | 01a | `DO_NOT_CALL` блокирует; `UNSPECIFIED` без `GIVEN` не разрешает; отсутствие строки не меняет P05 |
| `apps/api/tests/p07-channel-submit-db.test.ts` | 01b | Создание, последовательный и конкурентный повтор, `IDEMPOTENCY_KEY_REUSED`, откат при сбое после каждого шага §4.1, `IDENTITY_CONFLICT` |
| `apps/api/tests/p07-history-db.test.ts` | 01b | Своя история; чужой endpoint и отозванная привязка → `404` без раскрытия; активность растёт только у своей идентичности; пагинация |
| `apps/api/tests/p07-crm-visibility-db.test.ts` | 01c | Реестр, поиск, карточка, дашборд на одном snapshot; `StartReview` из `NEW`; сотрудник вне scope не получает запись |

```powershell
corepack pnpm exec vitest run apps/api/tests/p07-identity-unit.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-identity-db.test.ts apps/api/tests/p07-proof-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-consent-db.test.ts apps/api/tests/p07-effect-guard-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-workflow-unit.test.ts apps/api/tests/p07-client-status-unit.test.ts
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
| **Q1** | Хранение и ротация HMAC-ключа digest номера | Ядро §1.2 задаёт пространство `p07-number-v1`, но в `phone_identity_numbers` нет `digest_key_id`; смена ключа сделала бы все прошлые номера ненаходимыми, а восстановление — невозможным | Постоянный ключ без ротации **или** добавить `digest_key_id varchar(64) NOT NULL` в миграцию 025 (правка ядра §1.2) |
| **Q2** | Нужен ли клиенту идентификатор заявки помимо `publicNumber` | Спека §24 ограничивает строку истории номером и статусом; командам `C` в P07-04 понадобится стабильная ссылка, а публичный номер не является ключом | `P07SubmitResult`/`P07HistoryItem` без `requestId`; в P07-04 ввести отдельный непрозрачный handle. Подтвердить, что до P07-04 ссылки нет |
| **Q3** | Текст заглушки имени контакта | Заглушка видна сотруднику в карточке и попадает в `name_token` поиска; формулировка — продуктовое решение | `'Клиент канала'`; альтернатива — отдельное поле «имя не передано платформой» (дороже, требует изменения карточки) |
| **Q4** | Расхождение `displayName` с прежним именем контакта | В 01 имя не сверяется и не обновляет прежние ревизии; при смене имени профиля карточка покажет новое имя | Оставить как есть в 01, сверку и обновление отнести к P07-04 вместе с клиентской карточкой |

---

## 12. Расхождения с ядром и уточнения

| ID | Где | Суть | Предлагаемая правка |
|---|---|---|---|
| **R1** | [migration.sql:399–411](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L399) | Guard `request_effect_guard` различает только `IF NEW.actor_type='F' … ELSE …`, то есть `C` попадает в `ELSE` и требует `MANUAL_INTAKE`-доказательство сотрудника. Ядро §5.3 добавляет отдельный блок, но **не сужает** существующую ветвь, поэтому заявка `C` будет отвергнута даже при корректных доказательствах | В миграции 028 заменить `ELSE` на `ELSIF NEW.actor_type='C' THEN <блок ядра §5.3>` и оставить `ELSE` для `STAFF`. Правку внести в ядро §5.3 как обязательную |
| **R2** | [migration.sql:375–379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375) | Перечень допустимых пар «актор — команда» в блоке `Incomplete request effect` не содержит `C`, поэтому `CreateRepair` от `C` отвергается до проверки формы | В миграции 028 добавить ветвь `OR (NEW.actor_type='C' AND NEW.actor_channel_endpoint_id IS NOT NULL AND NEW.actor_session_id IS NULL AND NEW.actor_staff_id IS NULL AND NEW.command='CreateRepair')`. Дополнить ядро §4.1 |
| **R3** | [effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22), ядро §7.1 | Ядро предполагает, что HMAC идемпотентности покрывает проводное тело. Для `C` в теле есть `issuedAt`/`payloadSha256`, которые меняются при повторном доказательстве, поэтому законный повтор после истечения TTL вернул бы `IDEMPOTENCY_KEY_REUSED` | Зафиксировать в ядре §7.1: для актора `C` канонический интент — стабильный доменный объект (§4.3 этого документа), а не проводной DTO |
| **R4** | Ядро §1.2, `phone_identity_numbers` | Нет `digest_key_id`, хотя digest зависит от ключа; ротация и восстановление не выразимы схемой (см. Q1) | Добавить колонку в 025 либо явно запретить ротацию в ядре |
| **R5** | Ядро §2.2, §11 | Не определено, что отвечать, если доказательство уже израсходовано другим запросом. `CHANNEL_PROOF_STALE` говорит о времени, `CHANNEL_PROOF_REQUIRED` — о методе и владельце | Считать расход нарушением требования доказательства: `CHANNEL_PROOF_REQUIRED` (403). Новый код не вводить |
| **R6** | [registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47) vs ядро §9.1 | В ветви F присутствует `r.version <= request.row_version`, в третьей ветви ядра — нет. При `e.resulting_version=1` различие не наблюдаемо | Оставить как в ядре; отметить паритет в комментарии к SQL |
| **R7** | [p05.ts:765](../packages/p03-contracts/src/p05.ts#L765) | `decodeP05PreferredVisit` допускает одно окно длиной до 14 суток, а канал требует до 7 окон по ≤ 8 ч. Это разные политики одного поля `preferred_windows` | Не менять P05 (веб-путь); ограничения канала проверять в `p07.ts` и в сервисе. Зафиксировать различие в ядре §8 или в P05-WIRE |
| **R8** | [p05-migration-history-integrity.test.ts:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20) | Ожидаемые счётчики миграций по профилям (21/22/23/24) перестанут совпадать после 025–030 | Поднять значения до 27/28/29/30 в том же срезе 01a, где добавляются миграции |
| **R9** | [registry/store.ts:190](../apps/api/src/requests/registry/store.ts#L190) | Фильтр провайдера опирается только на `request_channel_choices`, которых у `C` нет, поэтому заявка `C` исчезает из реестра при выборе провайдера. Ядро §9 этот фильтр не упоминает | `coalesce(channel.provider, origin.provider)`; дополнить ядро §9.3 |
| **R10** | [card/store.ts:63](../apps/api/src/requests/card/store.ts#L63) | Лента событий карточки отвергает любой `actor_type`, кроме `F`/`STAFF`, и вернёт `NOT_READY` на заявке `C` | Допустить `'C'`; дополнить ядро §9.2 перечнем точек карточки |
