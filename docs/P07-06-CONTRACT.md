# P07-06 — контракт CRM-представлений и административного контура P07-ADM

**Редакция 0.12 · 04.12.2026 · принят владельцем 04.12.2026 (в изолированной композиции `T`, без коммита).** Редакция 0.12 закрывает все замечания раундов 13 и 14 ([журнал §13–14](P07-06-AUDIT.md)): в `SetChannelMaintenance(OFF)` исключён `P07_NOTIFICATION_RECONCILE` из ускоряемых строк `outbox_events` (сохраняется барьер `reconcileDelayMs` P07-05); в RBAC 06a добавлены `p07_admin_present`-маркер в `AuthorizationService.policy()` (совместимость со строгим моком `p03-authorization-unit.test.ts` и схемами S0/S3), `AuthorizationService.execute()`, `StaffService.requireDelegable()`, `RolesService.projected()` (`isChannelAdminCapability`), запрет самовыдачи снятых `channels.*` в `checkReplacement` и пины `launch.mjs`/`inventory-check.mjs`/`p07-profile-db.test.ts:43,176-183`/`p07-upgrade-db.test.ts`; в начале `042` вынесен блок `SET TRANSACTION ISOLATION LEVEL READ COMMITTED` + `fixlevelup:admin-invariant` lock + `LOCK TABLE` до `ALTER TABLE ... ADD FOREIGN KEY` (`SQLSTATE 25001`); добавлены ресурсные advisory locks для `Revoke*`, блокировка черновиков `FOR NO KEY UPDATE` в `PublishChannelCatalog`, гейты `invitations/service.ts:978,1298,1676` и `notifications/settings.ts:60,144`, `LEFT JOIN foundation.channel_connection_controls ... coalesce(ctl.maintenance, false) = false` для всех внутритранзакционных выборок без `FOR SHARE` на join + условный сидинг `controls` в тестовых хелперах, уточнены ссылки `channel-link.ts:302,335` и RFC 4122/9562 нибблы seed-UUID 040; в 06b/06c — заголовок `X-Staff-CSRF` и декодер карточки `requests/client.ts` + `http.ts` (`RAW_HEADERS`, `intakeBody`), `readStaffUndeliveredNotifications` через `readCrmTarget`, read-only `readCurrentNumberPrompt` для `/profile` (OPEN/DISMISSED без мутации `last_shown_at`), `citySelectionRequired` и nullable-период в `callback-context`, `requestHandle` и `RevocationRuntimeGate` в `contact-tasks/open`, `registryBasisJoins` и валидация `state` в `listContactTasks`, алиас `choice.provider`, однозначный `phoneLink` и DTO `cancelPreliminary`. Решения владельца D88–D92 и D95 — §0. Основание — [P07-06-SPEC](P07-06-SPEC.md), [ядро контракта](P07-CORE-CONTRACT.md), [API §11.7–11.8](API.md#117-управление-способами-подтверждения), [DB §3.6–3.7](DATABASE.md#36-каталог-способов-подтверждения-ae), [сценарии §1.4, Ж1–Ж2, §11](P07-SCENARIOS.md#14-каналы-связи), [политика доступности](P07-OPERATIONS.md#ж1-и-ж2-политика-доступности), [DECISIONS Q21/ADR19/AS-MAX-01](DECISIONS.md#20-решения-владельца-r32), [ROADMAP N01–N12](ROADMAP.md#7-сценарии-административного-управления-n01n12).

**Граница документа.** Контракт и реализация `P07-06` (`06a`, `06b`, `06c`, миграции `040–042`, `P07_HEAD` = `20261206000300_p07_channel_admin_acl`) приняты владельцем 04.12.2026 в изолированной композиции `T` (вместе с ранее принятыми `P07-01`…`P07-05`, миграции `025–042`, прогресс `15/16 = 94%`). Локальные коммиты `04`, `05`, `06` не создавались и ожидают отдельного указания владельца; клиентские адаптеры, `P07-STORE`, live-приёмка и маршруты в release composition `R` отсутствуют.

---

## 0. Решения владельца от 03.12.2026 (D88–D92, D95)

| ID | Решение | Где применено |
|---|---|---|
| D88 | Три среза: **06a** P07-ADM → **06b** CRM на 01–03 → **06c** клиентские представления, Е4 и очередь 05b. 06a логически не требует кода P07-05, но физические миграции `040–042` идут после уже созданных `038–039` (`20261205000200`) | §1.4, §5, §8 |
| D89 | Один администратор, он же владелец; все человеческие `channels.*` — только у роли администратора, совмещение разрешено, всё в аудите. `PASS` для C-tech/C-live пишут только служебные checker и recorder | §4.1 |
| D90 | TTL по умолчанию: C-tech 24 ч (ежедневный повтор), C-live 90 дней, D 365 дней; хранятся в настройках каналов | §4.5, §5.0 |
| D91 | Неактивность Б3 1–60 мес. (6) и свежесть подтверждения номера 5–60 мин. (15) меняет администратор с причиной, версией и аудитом; действует только вперёд | §4.5 |
| D92 | Техническое уточнение: устаревший результат → `CHANNEL_EVIDENCE_STALE`; отзыв D и C-live — отдельные команды | §4.2, §4.3, §6, §7 |
| D95 | Максимум запросов обратного звонка на идентичность за 24 ч (по умолчанию 3, диапазон 1–20) задаёт администратор в настройках каналов (питает порт `ContactTaskPolicyPort` P07-05b) | §4.5, §5.0 |

[DECISIONS D88–D92, D95](DECISIONS.md#p07-06--решения-владельца-d88d92-от-03122026)

---

## 1. Статус и область

### 1.1. Что входит

| Область | Содержание | Срез | Состояние |
|---|---|---|---|
| P07-ADM | версии конфигурации подключений, опции и каталог, публикация, maintenance (включая паузу outbox `'DEFER'`), аварийная остановка, evidence-команды и отзывы, настройки каналов, рабочий `RequestOffers` и `GET /public/customer-channels`, права и RBAC UI, DDL 040–042 | 06a | реализован в T и принят владельцем 04.12.2026 (миграции 040–042; без коммита) |
| CRM-реестр | колонка «Источник» с `X-CRM-Contract-Version: p07-v1`, сохранение 6-ключевого декодера для поиска и снимков дашборда | 06b | реализован в T (§2.1) и принят владельцем 04.12.2026 (без коммита) |
| CRM-карточка | блок происхождения (`bindingState`, `consentState`, `proofMethod`, `proofAt`), режим запрета звонка, `contactRevisionId`, `phoneLink` (триада D49 `contactAttestation`), метки `BindPhoneRequestEndpoint`/`ConfirmPhoneCallback`/`CompleteChannelLink` в веб-клиенте | 06b | реализована в T (§2.2) и принята владельцем 04.12.2026 (без коммита) |
| CRM-дашборд и поиск | `callAllowed` в `callbackRequired` (под `hasChannelRequests`), `DASHBOARD_VERSION='p07-v1'`, обновление декодера `dashboard/client.ts` | 06b | реализованы в T (§2.3–§2.4) и приняты владельцем 04.12.2026 (без коммита) |
| CRM-очередь А1.2 и А3 | HTTP-транспорт (8 маршрутов) и экран списка, сопоставления, конвертации, отмены; телефонная заявка, подтверждение звонка и выдача/отмена ссылки | 06b | реализована в T (§2.5) и принята владельцем 04.12.2026 (без коммита) |
| CRM-очередь 05b, переписка и недоставка | проводной HTTP-контракт (10 маршрутов) и UI очереди задач 05b, переписки заявки (`GET/POST requests/{id}/messages`) и вывода недоставки (`undelivered-notifications`) (§2.6) | 06c | реализованы в T (§2.6) поверх P07-05b и приняты владельцем 04.12.2026 (без коммита) |
| Клиентские представления | экраны поверх клиентских операций P07-01…05 (включая файлы 04c, вопрос номера D80, настройки Е4 и read-входы Е3) на синтетическом транспорте T (§3) | 06c | реализованы в T (§3) поверх P07-04/P07-05 на синтетическом транспорте и приняты владельцем 04.12.2026 (без живых адаптеров и без коммита) |

### 1.2. Что не входит

- Адаптеры Telegram/VK/MAX, приём webhook, дедупликация транспорта — [контракт адаптеров](P07-ADAPTER-CONTRACT.md).
- Реальные подключения, регистрация ботов и live-приёмка — [P07-MAX-LIVE](P07-MAX-LIVE-SPEC.md) и разрешения владельца; визиты, сметы и оплата — P09B/P11A.
- Визиты, сметы, оплата — P09B/P11A.

### 1.3. Связь с ядром

Ядро остаётся источником истины. Этот документ его не переопределяет и ссылается на разделы:

| Тема | Раздел ядра | Что здесь добавляется |
|---|---|---|
| Идентичность, пять сущностей | [§1](P07-CORE-CONTRACT.md#1-модель-идентичности) | только отображение в карточке |
| Доказательство номера | [§2](P07-CORE-CONTRACT.md#2-доказательство-номера) | колонка метода в происхождении канала |
| Согласие канала | [§3](P07-CORE-CONTRACT.md#3-согласие-решение-d4) | отображение состояния согласия |
| Актор `C` | [§4](P07-CORE-CONTRACT.md#4-актор-c) | метка инициатора в истории |
| Запрет звонка | [§6](P07-CORE-CONTRACT.md#6-запрет-звонка-решение-d2) | отображение режима и влияние на счётчик |
| Клиентские статусы | [§8](P07-CORE-CONTRACT.md#8-словарь-клиентских-статусов-решение-d6) | клиентская проекция §3 |
| Видимость P06 | [§9](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06) | реестр, карточка, поиск, дашборд |
| Активность | [§10](P07-CORE-CONTRACT.md#10-активность) | настройка срока в CRM |
| Коды отказа | [§11](P07-CORE-CONTRACT.md#11-коды-отказа) | §7 этого документа |
| Миграции | [§12](P07-CORE-CONTRACT.md#12-порядок-миграций) | миграции 040–042 (§5) |

Слои A–E (A — административное предложение, B — фактическое подключение, C-tech — технические проверки, C-live — фактическая live-приёмка, D — операционная допустимость назначения, E — право коммуникации) определены в [API §11.7](API.md#117-управление-способами-подтверждения) и [DB §3.6](DATABASE.md#36-каталог-способов-подтверждения-ae). Ядро их не определяет; §4 этого документа их использует, но не переопределяет.

### 1.4. Срезы, порядок и условия старта (D88)

| Срез | Зависимости | Условие старта | Что даёт |
|---|---|---|---|
| **06a** | P07-01…05 (миграции до `039` = `20261205000200_p07_messages_callback` в `prisma/migrations/`) | приёмка этого контракта, принятая цепочка миграций до `039` и отдельное указание владельца | §4–§7: P07-ADM в композиции T на синтетических ролях, подключениях и сроках; `RequestOffers`, `GET /public/customer-channels`, пауза outbox `'DEFER'`, настройки §4.5, обновление RBAC UI |
| **06b** | P07-01…03 (с гейтом `hasChannelRequests` для профиля S3) | приёмка 06a и отдельное указание | §2.1–§2.5: CRM без зависимостей от 04/05 |
| **06c** | 06b, P07-04, P07-05 (живые адаптеры TG/VK/MAX не требуются: проверка на синтетическом клиентском транспорте композиции T) | приёмка 06b, P07-04 и P07-05 и отдельное указание | §2.6 (HTTP и UI очереди 05b, переписки и недоставки в CRM), §3 (клиентские экраны, файлы 04c, D80, Е4 и read-входы Е3 в T) |

**Порядок физических миграций:** в `prisma/migrations/` после `038` (`20261205000100_p07_notifications`) и `039` (`20261205000200_p07_messages_callback`) физические каталоги `040–042` носят хронологические префиксы строго **после `039`**: `20261206000100_p07_channel_admin_catalog`, `20261206000200_p07_channel_evidence`, `20261206000300_p07_channel_admin_acl`. Каталог проб профиля P07 (`p07-profile-catalog.ts`), отпечаток `P07_CATALOG_PIN` (`legacy-readiness.ts`) и `expectedP07Steps` (`auth-db-fixture.ts`) синхронизированы под `040–042` в `P07_PINS` (`001..042`) при сохранении `P07_04_PINS` (`001..037`).

Эксплуатационная публикация мессенджера (production) дополнительно требует реального подключения, live-приёмки своего адаптера и действующих evidence по D90; это ворота выпуска, а не условие начала кода 06a.

---

## 2. Что меняется в CRM

### 2.1. Реестр (06b)

| Элемент | Текущее состояние (сверено 03.12.2026) | Требование 06b |
|---|---|---|
| Колонки таблицы и `<RequestTable>` | ровно четыре: номер, дата, тип, статус ([table.tsx:7](../apps/web/app/crm/requests/table.tsx#L7)); компонент `<RequestTable>` переиспользуется в поиске (`registry.tsx:84`) и снимке дашборда (`snapshot.tsx:42`) | добавить опциональный флаг `showSource?: boolean` в `<RequestTable>`: на реестре с `p07-v1` показывается 5-я колонка «Источник»; в результатах поиска и на страницах снимка дашборда (где DTO 6-ключевой) сохраняются 4 колонки |
| Проводной DTO записи | закрытый набор из шести ключей `id, publicNumber, type, status, version, createdAt` ([requests/client.ts:19-27](../apps/web/app/crm/requests/client.ts#L19)); `readRegistryItem` переиспользуется в `searchRegistry` (`:59-89`) и `dashboard/client.ts:143` | согласование версии через заголовок `X-CRM-Contract-Version` (добавляется в `RAW_HEADERS`, [http.ts:35-36](../apps/api/src/requests/intake/http.ts#L35)): отсутствие заголовка или `'p06-v1'` — прежние 6 ключей; `'p07-v1'` — добавляет закрытое поле `source: { code: string; provider: 'TG'\|'VK'\|'MAX'\|null }` на `GET /api/v1/requests`; иное значение → `400` (на проводе `IntakeProblemFilter` сериализует `INVALID_REQUEST` как `MALFORMED`, `PRECONDITION_FAILED` как `VERSION_MISMATCH`, `DEPENDENCY_UNAVAILABLE` как `NOT_READY` — см. [p05.ts](../packages/p03-contracts/src/p05.ts)). Сервер допускает валидный `'p06-v1'\|'p07-v1'` на всех GET CRM без `400`, выставляя `Vary: X-CRM-Contract-Version` на версионируемых маршрутах (`/requests`, `/requests/{id}/card`), а веб-клиент выделяет 6-ключевой декодер `readCompactRequestItem` для `searchRegistry` и `dashboard/client.ts:143`, оставляя 7-ключевой декодер только для `GET /api/v1/requests` |
| Поля выборки | `id, publicNumber, createdAt, type, status, version` + служебные evidence-поля ([store.ts:29-32](../apps/api/src/requests/registry/store.ts#L29)) | `source.code` — код записи `REQUEST_SOURCE` заявки; `source.provider` — `coalesce(choice.provider, origin.provider)` (под `hasChannelRequests === true`, иначе `choice.provider`); новой колонки в `requests` нет |
| Фильтр источника | **реализован**: `sourceId` по `REQUEST_SOURCE`, для `C` используются системные записи `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX` миграции 029 ([channel_sources:52-54](../prisma/migrations/20261201000500_p07_channel_sources/migration.sql#L52)); общей записи `CHANNEL_BOT` нет и не будет (D7 ядра) | без изменений; регрессионный тест 06b |
| Фильтр мессенджера | **реализован**: `coalesce(choice.provider, origin.provider)` ([store.ts:174](../apps/api/src/requests/registry/store.ts#L174)) | без изменений; регрессионный тест 06b |
| Видимость | **реализован** третий дизъюнкт `channelBasisSql` внутри `registryVisibilitySql` → `requestBasisSql` ([store.ts:44-46](../apps/api/src/requests/registry/store.ts#L44), [basis.ts:72-110](../apps/api/src/requests/registry/basis.ts#L72)); дашборд и поиск используют тот же предикат | не менять; новая колонка читается только из строк, уже прошедших этот предикат |

### 2.2. Карточка (06b, секция переписки — 06c)

| Элемент | Текущее состояние (сверено 03.12.2026) | Требование 06b / 06c |
|---|---|---|
| Базис и профиль S3 | **реализован** с ветвью `channelBasisSql` под `hasChannelRequests === true` ([registry/basis.ts:72,151](../apps/api/src/requests/registry/basis.ts#L72)) | все новые JOIN и колонки `p07-v1` в `card/store.ts` (`request_call_policies`, `request_phone_link_challenges`, `request_contact_attestations`, `channel_proofs`, `endpoint_bindings`, `consent_records`) **строго гейтуются `hasChannelRequests === true`**, чтобы на 24-миграционной схеме S3 (`hasChannelRequests === false`) не возникало `42P01 undefined_table` |
| Ограниченный ответ | при отсутствии базиса отдаётся только версия | сохранить: ни одно новое поле `p07-v1` не расширяет ограниченный ответ |
| `provider` | **реализован**: `coalesce(choice.provider, origin.provider)` и поле `channel: { provider } \| null` ([card/store.ts:12](../apps/api/src/requests/card/store.ts#L12), [card/store.ts:47](../apps/api/src/requests/card/store.ts#L47)) | не менять для `p06-v1` |
| Происхождение канала и поля `p07-v1` | есть только `channel.provider`; `GET /requests/{id}/card` отклоняет `If-None-Match` (`400`), `304` не поддерживает и отдаёт `X-Command-ETag` ([http.ts:188-228](../apps/api/src/requests/intake/http.ts#L188)); `X-Command-CSRF`/`X-Comment-CSRF` выдаются только при `canStartReview`/`canAddComment`, а декодер [requests/client.ts:145,184-209](../apps/web/app/crm/requests/client.ts#L145) закрыт на `p06-v1` и разрешает только `comments`/`contactDetails` в `unavailable` | **Версионирование через `X-CRM-Contract-Version`** (механизм §2.1, `'x-crm-contract-version'` добавляется в `RAW_HEADERS` [http.ts:35-36](../apps/api/src/requests/intake/http.ts#L35), всегда `Vary: X-CRM-Contract-Version`, `Cache-Control: no-store, no-transform`, `X-Command-ETag` сохраняется, `If-None-Match` даёт `400`, `304` **не** вводится, т.к. `bindingState`/`consentState` меняются независимо от `requests.version`). При `X-CRM-Contract-Version: p07-v1`, полном ответе (`'id' in result.data`) и `X-Auth-Request: 1` `http.ts:203-208` дополнительно отдаёт сессионный **`X-Staff-CSRF: staffSessionCsrf(token, this.deps.staff.csrfSecret)`** (наряду с `X-Command-CSRF`/`X-Comment-CSRF`, чтобы команды `phone-callbacks/confirm`, `phone-links`, `cancel` в 06b и `POST requests/{id}/messages` по D97 в 06c всегда имели CSRF-токен даже при `canStartReview=false` и `canAddComment=false`). Без заголовка или при `'p06-v1'` — строго прежний закрытый DTO. При `'p07-v1'` (и `hasChannelRequests === true`; при `false` — `null`) добавляются: **(1)** `channel`: `{ provider, proofMethod, proofAt, bindingState: 'ACTIVE'\|'INACTIVE', consentState: 'GIVEN'\|'REVOKED' } \| null`, где `proofMethod = channel_proofs.method`, `proofAt = channel_proofs.issued_at` (ISO-8601 UTC), **`bindingState`** = `'ACTIVE'` при `EXISTS (SELECT 1 FROM foundation.endpoint_bindings b JOIN foundation.channel_endpoints e ON e.id = b.endpoint_id WHERE b.endpoint_id = origin.endpoint_id AND b.identity_id = origin.identity_id AND b.state = 'ACTIVE' AND e.state = 'ACTIVE')` иначе `'INACTIVE'` (учитывает пересоздание привязки после `CONSENT_CHANGED` и Г3 `NUMBER_CHANGED` вместо неизменяемого `origin.binding_id`), **`consentState`** = `'GIVEN'` при `NOT EXISTS (SELECT 1 FROM foundation.consent_records r WHERE r.supersedes_id = origin.consent_id)` иначе `'REVOKED'`; **(2)** `callPolicy: 'DO_NOT_CALL'\|'UNSPECIFIED'\|null` из `request_call_policies`; **(3)** `contactRevisionId: string \| null` (из `requests.current_contact_revision_id`, без ПД, для команд А3 §2.5); **(4)** `phoneLink`: `null` при `branch !== 'PHONE'` (или `current_contact_revision_id IS NULL`), иначе `{ activeInvitationId: string \| null; contactAttestation: 'MANAGER_ENTERED_UNVERIFIED' \| 'MANAGER_CONFIRMED_CALLBACK' \| 'CLIENT_CONFIRMED' \| null }`, где `contactAttestation` читается детерминированно через `LEFT JOIN LATERAL (SELECT state FROM foundation.request_contact_attestations WHERE request_id = q.id AND contact_revision_id = q.current_contact_revision_id ORDER BY CASE state WHEN 'CLIENT_CONFIRMED' THEN 1 WHEN 'MANAGER_CONFIRMED_CALLBACK' THEN 2 WHEN 'MANAGER_ENTERED_UNVERIFIED' THEN 3 ELSE 4 END ASC, occurred_at DESC LIMIT 1)` (таблица имеет `UNIQUE (request_id, contact_revision_id, state)` — до 3 строк на ревизию; `null` у обычных S-заявок), а `activeInvitationId` — из `foundation.request_phone_link_challenges` с обязательным фильтром `WHERE request_id = q.id AND contact_revision_id = q.current_contact_revision_id AND state = 'ISSUED' AND expires_at > clock_timestamp()`. В веб-клиенте `requests/client.ts:145,184-209`: в **06b** при `p07-v1` расширяются `readRequestCard` (`callPolicy`, `contactRevisionId`, `phoneLink`, чтение `X-Staff-CSRF`) и `readCardChannel` (`proofMethod`, `proofAt`, `bindingState`, `consentState`); в **06c** открывается `unavailable.messages = 'available'` ([card/store.ts:8-9](../apps/api/src/requests/card/store.ts#L8)) и разрешается `'messages'` в проверке `sections` (`requests/client.ts:194`) |
| Запрет звонка | отсутствует; контактный блок показывает телефон либо «Звонок недоступен» ([request-panels.tsx:178](../apps/web/app/crm/requests/[id]/request-panels.tsx#L178)) | поле `callPolicy: 'DO_NOT_CALL'\|'UNSPECIFIED'\|null` (ядро §6.2) отдаётся **только** при `X-CRM-Contract-Version: p07-v1`; `UNSPECIFIED` не рисуется как согласие, `null` — у заявок без политики (F/S) |
| История, сервер | **реализована**: `readTimeline` ([card/store.ts:61-89](../apps/api/src/requests/card/store.ts#L61)) отдаёт `EXECUTABLE` команды (`ConfirmPhoneCallback` от `STAFF`, `CompleteChannelLink` от `F`) и `actor_type='C'` для `CreateRepair` (v1) и `BindPhoneRequestEndpoint` (v > 1) | не менять |
| История, веб-клиент | `eventLabels` ([requests/client.ts:116-128](../apps/web/app/crm/requests/client.ts#L116)) не содержит `BindPhoneRequestEndpoint`, `ConfirmPhoneCallback`, `CompleteChannelLink`; приём `actorKind='C'` ограничен `CreateRepair` | 06b: добавить все три метки в `eventLabels` (`BindPhoneRequestEndpoint` от `C` — «Подключён мессенджер клиента», `ConfirmPhoneCallback` от `STAFF` — «Подтверждён телефонный контакт», `CompleteChannelLink` от `F` — «Подтверждена привязка мессенджера»); прочие команды от `C` по-прежнему отвергаются |

Правило: карточка не показывает ни digest доказательства, ни `subject`, ни `external_connection_id`, ни сырой `payload_sha256`. Допустимы провайдер, метод, время, состояние, `contactAttestation`, `contactRevisionId` и публичный номер.

### 2.3. Дашборд (06b)

| Элемент | Текущее состояние | Требование 06b |
|---|---|---|
| Набор счётчиков | пять готовых, семь недоступных ([contract.ts:7-28](../apps/api/src/requests/dashboard/contract.ts#L7), [metrics.ts:1-17](../apps/web/app/crm/dashboard/metrics.ts#L1)) | без изменения набора в 06b |
| `awaitingChannel` | статусы `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK` ([contract.ts:19](../apps/api/src/requests/dashboard/contract.ts#L19)) | заявка `C` создаётся в `NEW` (ядро §5.4), поэтому попадает в `newRequests`; это ожидаемое поведение |
| `callbackRequired` | `CALLBACK_REQUIRED` + `livePhonePermission` + видимость, без запрета звонка ([dashboard/store.ts:36-44,80-81](../apps/api/src/requests/dashboard/store.ts#L36)); готовый фрагмент `callAllowedSql` не включён ([registry/basis.ts:27](../apps/api/src/requests/registry/basis.ts#L27)) | 06b: добавить конъюнкт `callAllowedSql(request)` **только при `hasChannelRequests === true`** (на схеме S3 `hasChannelRequests === false` таблица `request_call_policies` отсутствует). Заявки F/S без политики считаются как прежде; заявка с `DO_NOT_CALL` не считается |
| Версия определений, снимки и декодер | `DASHBOARD_VERSION = 'p06-v1'` ([contract.ts:3](../apps/api/src/requests/dashboard/contract.ts#L3), [snapshots.ts:76](../apps/api/src/requests/dashboard/snapshots.ts#L76)); веб-декодер строго требует `'p06-v1'` ([dashboard/client.ts:71-78](../apps/web/app/crm/dashboard/client.ts#L71)) и вызывает `readRegistryItem` ([dashboard/client.ts:143](../apps/web/app/crm/dashboard/client.ts#L143)); `DashboardSnapshots.find` не сверяет `definitionsVersion` ([snapshots.ts:50-55](../apps/api/src/requests/dashboard/snapshots.ts#L50)) | 06b атомарно переводит сервер и веб-клиент на `DASHBOARD_VERSION = 'p07-v1'`: (1) `DashboardSnapshots` хранит `definitionsVersion` каждого in-memory снимка и при `find` отклоняет снимок с чужой версией (`snapshot.definitionsVersion !== DASHBOARD_VERSION`); (2) `readDashboardData` (`dashboard/client.ts:71-78`) обновляется на `definitionsVersion === 'p07-v1'` (отклоняя `'p06-v1'` и неизвестные версии); (3) для 6-ключевых строк `dashboardPage` ([snapshots.ts:80-86](../apps/api/src/requests/dashboard/snapshots.ts#L80)) в `dashboard/client.ts:143` используется отдельный 6-ключевой декодер `readCompactRequestItem` (общий с `searchRegistry`, §2.1) и `<RequestTable showSource={false}>`; (4) регрессии P06 на `'p06-v1'` обновляются на `'p07-v1'` в том же срезе 06b |

Метрика `callbackRequired` сохраняет семантику заявок P05, включая совместимый веб-путь в профиле callback-only; задачи 05b учитываются в отдельной очереди CRM (§2.6, срез 06c) и не меняют `callbackRequired`.

### 2.4. Поиск (регрессия в 06b)

| Режим | Текущее состояние | Требование |
|---|---|---|
| Публичный номер | точное равенство `public_number` ([store.ts:80](../apps/api/src/requests/registry/store.ts#L80)) | работает для `C` без изменений |
| Имя | **реализовано**: заявка `C` получает `name_token` при создании (`setContact(..., false)` в [channel.ts:650](../apps/api/src/requests/intake/channel.ts#L650) и [channel.ts:918](../apps/api/src/requests/intake/channel.ts#L918)) | регрессионный тест |
| Телефон | для `C` не индексируется (`phone_token=NULL`, [search/index.ts:53-67](../apps/api/src/requests/search/index.ts#L53)); поиск по номеру заявку `C` не находит — ядро §9.3 | регрессионный тест |
| Право на нечисловой поиск | требуется `requests.contact.manage`-грант | не меняется |

### 2.5. Очередь А1.2 и телефонная заявка в CRM (06b)

Серверные операции P07-03b существуют, но не имеют маршрутов и экрана ([service.ts:815-1023](../apps/api/src/requests/intake/service.ts#L815)); API §11.9 относит транспорт CRM к P07-06. 06b добавляет все 8 маршрутов в явный allowlist `RequestIntakeController` ([http.ts:142-144](../apps/api/src/requests/intake/http.ts#L142)) и `intakeBody()` ([http.ts:68-85](../apps/api/src/requests/intake/http.ts#L68), чтобы `boundedJsonForFormSession` разбирал JSON-тела новых `POST`-маршрутов) и экран `apps/web/app/crm/preliminary`. При `GET crm/preliminary-intakes` и `X-Auth-Request: 1` сервер отдаёт `X-Staff-CSRF: staffSessionCsrf(token, this.deps.staff.csrfSecret)` для мутаций очереди А1.2 (`matches`, `redeem`, `cancel`, `phone-intakes`). Публичных маршрутов нет. Отсутствие или неверный формат `If-Match` проверяется на HTTP-слое до вызова `service.*` (`428 PRECONDITION_REQUIRED`, т.к. `service.*` отдаёт `412`). На HTTP-границе `IntakeProblemFilter` сериализует `INVALID_REQUEST` → `MALFORMED` (400), `PRECONDITION_FAILED` → `VERSION_MISMATCH` (412), `DEPENDENCY_UNAVAILABLE` → `NOT_READY` (503).

| Маршрут (`/api/v1/…`) | Операция сервиса | Capability (факт `withP05*`) | Транспортные требования | Ответ |
|---|---|---|---|---|
| `GET crm/preliminary-intakes?cityId&limit&cursor` | `listPreliminary` | `requests.preliminary.read` (автоматическая городская), **без** `requests.read` | сессия staff-web, `no-store`; `cityId` обязателен (UUID), `limit` ≤ `PRELIMINARY_QUEUE_LIMIT`, `cursor` непрозрачный | минимальная проекция `PreliminaryQueueItem` ([preliminary.ts:840-866](../apps/api/src/requests/intake/preliminary.ts#L840)): `preliminaryId`, `cityId`, `createdAt`, `state='OPEN'`, `version`, `purgeAfter`, `nextCursor`; без кода, телефона, имени, адреса. Waiting-заявки и `EXPIRED` не входят |
| `POST crm/preliminary-intakes/matches` | `matchPreliminary` | `requests.preliminary.read` + проверка города на обеих фазах | точный `Origin`, `X-Auth-Request: 1`, JSON `{ cityId, code }`; квота сопоставлений фиксируется до поиска | полные данные обращения только при действующем коде; каждое сопоставление аудируется, повтор допустим |
| `POST crm/preliminary-intakes/{id}/redeem` | `redeemPreliminary` | `requests.preliminary.read` + `requests.create` | `Idempotency-Key`, `If-Match: "v<version>"` (целое `version` ≥ 1, HTTP-слой: 428, сервис: 412), `Origin`, CSRF; JSON `{ cityId, code, contact, evidenceId, changes? }` ([service.ts:857-915](../apps/api/src/requests/intake/service.ts#L857)): `evidenceId` — `MANUAL_INTAKE`, `contact.phoneEvidenceId` — `PHONE_GIVE` | `{ requestId, publicNumber, status, version, commandEtag, contactRevisionId, replayed }`; один расход кода; повтор возвращает прежний результат |
| `POST crm/preliminary-intakes/{id}/cancel` | `cancelPreliminary` | `requests.preliminary.read` | `Idempotency-Key`, `If-Match: "v<version>"` (428/412), `Origin`, CSRF; JSON `{ reason }` из `PRELIMINARY_CANCEL_REASONS` (`CLIENT_DECLINED\|DUPLICATE\|UNREACHABLE\|OUT_OF_SCOPE\|SPAM\|OTHER`) | `{ preliminaryId, state: 'CANCELLED', version, replayed }` ([preliminary.ts:1032-1114](../apps/api/src/requests/intake/preliminary.ts#L1032)) |
| `POST crm/phone-intakes` | `createPhoneIntake` | `requests.read` + `requests.create` (`withP05` всегда требует `requests.read`) | `Idempotency-Key`, `Origin`, CSRF; JSON **`{ cityId, request }`** — контроллер извлекает `cityId` и передаёт ровно `request` в `service.createPhoneIntake` (не смешивая `cityId` с закрытым `decodeP05ManualRequest` и `canonicalJson(body)` для `StaffEvidencePort`!) | `{ requestId, publicNumber, status, version, commandEtag, contactRevisionId, replayed }` |
| `POST requests/{id}/phone-callbacks/confirm` | `confirmPhoneCallback` | `requests.read` + `requests.review` + город (`withP05`) | `Idempotency-Key`, `If-Match` (P05 ETag заявки, HTTP-слой: 428), `Origin`, CSRF; JSON `{ contactRevisionId, callRef }` | `{ requestId, version, contactRevisionId, commandEtag, replayed }` (новый `commandEtag` после инкремента `row_version`!) |
| `POST requests/{id}/phone-links` | `issuePhoneLink` | `requests.read` + `requests.review` + город ([service.ts:978](../apps/api/src/requests/intake/service.ts#L978)) | `Idempotency-Key`, `If-Match` (P05 ETag заявки через `parseP05Etag`, HTTP-слой: 428), `Origin`, CSRF; JSON `{ contactRevisionId, callRef }` (`callRef` ≤ 160) | `{ invitationId, requestId, state: 'ISSUED', token, expiresAt }` (на replay `token: ''`, [preliminary.ts:1467](../apps/api/src/requests/intake/preliminary.ts#L1467)) |
| `POST requests/{id}/phone-links/{invitationId}/cancel` | `cancelPhoneLink` | `requests.read` + `requests.cancel` + город (`withP05`, [service.ts:1021](../apps/api/src/requests/intake/service.ts#L1021)) | `Idempotency-Key`, `If-Match` (P05 ETag заявки, HTTP-слой: 428), `Origin`, CSRF; JSON `{ contactRevisionId }` | `{ invitationId, state: 'REVOKED', expiresAt }` ([preliminary.ts:1964-1996](../apps/api/src/requests/intake/preliminary.ts#L1964)) |

**Откуда экран CRM получает входы сквозного сценария А1.2/А3:**

1. **`contactRevisionId`, `commandEtag` и `invitationId`:** в 06b `redeemPreliminary`, `createPhoneIntake` (включая ветку `replayed === true`, где подгружается `requestRow`!) и `confirmPhoneCallback` ([preliminary.ts:1226-1361,2003-2054](../apps/api/src/requests/intake/preliminary.ts#L1348)) расширяются так, чтобы внутри своей транзакции возвращать `contactRevisionId` (`requests.current_contact_revision_id`) и актуальный `commandEtag` (`requestRepresentation('STAFF', row, true).etag`); те же `contactRevisionId`, `X-Command-ETag` и `phoneLink` отдаёт `GET requests/{id}/card` при `X-CRM-Contract-Version: p07-v1` (§2.2).
2. **`evidenceId` (`MANUAL_INTAKE`), `contact.phoneEvidenceId` (`PHONE_GIVE`) и `callRef`:** проверяются серверными портами `StaffEvidencePort` ([basis.ts:130-151](../apps/api/src/requests/intake/basis.ts#L130), [service.ts:438-448](../apps/api/src/requests/intake/service.ts#L438)) и `config.verifyCall` ([service.ts:1028-1043](../apps/api/src/requests/intake/service.ts#L1028)). Браузер **не** выписывает их сам: в R поставщик — внешний контур телефонии/АТС (без порта — fail-closed `403`/`503`); в 06b (композиция T) маршруты и экран проверяются с `TestStaffEvidencePort` и `TestCallVerifierPort` (включая негатив без портов).
3. **Сквозной критерий приёмки 06b (`p07-06-preliminary-http.test.ts`):** (а) А1.2: `GET crm/preliminary-intakes` → `POST .../matches` → `POST .../redeem` (получены `requestId`, `contactRevisionId`, `commandEtag` v1) → `GET requests/{id}/card` (`p07-v1`) → `POST .../phone-callbacks/confirm` (получен новый `commandEtag` v2!) → `POST .../phone-links` с `If-Match` = `commandEtag` v2 → `BindPhoneRequestEndpoint` (или `POST .../phone-links/{invitationId}/cancel`) → карточка отображает в таймлайне `ConfirmPhoneCallback` и `BindPhoneRequestEndpoint` без `RequestCardError`; (б) А3: `POST crm/phone-intakes` (`{ cityId, request }`) → `confirmPhoneCallback` → `issuePhoneLink` (плюс replay `token: ''`) → `cancelPhoneLink`; (в) без подключённых портов — отказ fail-closed.

Коды отказа — существующий `RequestFailureCode`; отказ по чужому городу — `404`.

### 2.6. Проводной контракт очереди 05b, переписки и недоставки в CRM (06c)

[Контракт P07-05 §3.9, §5.1, §5.4](P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86) задаёт доменные операции `apps/api/src/contact-tasks/` и `apps/api/src/requests/card/notifications.ts`. Срез 06c открывает для экрана CRM 10 явных маршрутов под `/api/v1` (allowlist и `intakeBody()` [http.ts:68-85](../apps/api/src/requests/intake/http.ts#L68), сессия `staff-web`, `Cache-Control: no-store`, для всех `POST` — точный `Origin` и CSRF / `X-Auth-Request: 1` для раскрытия номера). На `GET crm/contact-tasks` при `X-Auth-Request: 1` сервер отдаёт `X-Staff-CSRF: staffSessionCsrf(token, this.deps.staff.csrfSecret)` для мутаций очереди задач (`take`/`return`/`close`/`replies`), а карточка `p07-v1` отдаёт тот же `X-Staff-CSRF` для `POST requests/{id}/messages` (§2.2). Внутренние `identityId`, `endpointId`, `authorIdentityId`, `authorEndpointId` и `recipientIdentityId` наружу **никогда не отдаются**. Все мутации `tasks.ts` и `sendStaffMessage` открывают собственный `pool.connect()` (включая `commitOnPermissionLost` при `CALLBACK_PERMISSION_LOST`), поэтому HTTP-слой 06c **не** оборачивает их во внешний `PoolClient`.

| Маршрут (`/api/v1/…`) | Операция P07-05b (факт) | Права и заголовки | Тело / параметры | Ответ (точные поля кода без внутренних ID) |
|---|---|---|---|---|
| `GET crm/contact-tasks?cityId&state?` | `listContactTasks` ([tasks.ts:880-916](../apps/api/src/contact-tasks/tasks.ts#L880); в 06c для строк с `request_id IS NOT NULL` добавляются `LEFT JOIN foundation.requests AS request ON request.id = cr.request_id` + `registryBasisJoins` ([store.ts:33-37](../apps/api/src/requests/registry/store.ts#L33)) с фильтром `(cr.request_id IS NULL OR ${requestBasisSql(false, hasChannelRequests)})` и проверкой `StaffEvidencePort.openRegistry(client)` для строк только с `MANUAL_INTAKE`, согласованно с `assertStaffTaskVisible:982-984`) | `requests.read` в городе `cityId`, `no-store`; при `X-Auth-Request: 1` — `X-Staff-CSRF` | `cityId` (UUID), `state?` (HTTP-слой валидирует `OPEN\|ASSIGNED\|CLOSED\|CANCELLED` → `400` до `tasks.ts:903`) | `{ items: ContactTaskListItemDTO[] }`: дискриминированное объединение (как `ContactTask`, без `identityId`/`endpointId`): общие `id`, `kind`, `cityId`, `citySource`, `requestId`, `state`, `assigneeStaffId`, `version`, `createdAt`, `closedAt`, плюс `callPolicyOverride: boolean` **только** при `kind === 'CALLBACK'`. Без текстов и телефонов |
| `GET crm/contact-tasks/{taskId}` | `readContactTask` ([tasks.ts:98-119,1353-1550](../apps/api/src/contact-tasks/tasks.ts#L1353)) | `requests.read` в городе задачи + `readRequestBasis` (чужой город → `404`), `no-store`; `If-None-Match` → `400` | — | `ContactTaskDetailDTO`: `{ task: ContactTaskListItemDTO, body: string \| null, replies: readonly { id, staffId, body, createdAt, deliveryState: 'PENDING'\|'SENT'\|'FAILED'\|'UNKNOWN'\|null, deliveryFailureCode: string \| null }[], messages: readonly { id, linkKind, body, createdAt }[] }` (для `REQUEST_INQUIRY`), без номера телефона. Аудит `P07_READ_CONTACT_TASK` до расшифровки |
| `POST crm/contact-tasks/{taskId}/take` | `takeContactTask` ([tasks.ts:1040-1105](../apps/api/src/contact-tasks/tasks.ts#L1040)) | `requests.read` в городе + `readRequestBasis`, `Origin`, CSRF, `If-Match: "v<version>"` (→ `expectedVersion`) | `{}` | обновлённый `ContactTaskListItemDTO` (`ASSIGNED`, `version+1`); при потере права на звонок — `409 CALLBACK_PERMISSION_LOST` |
| `POST crm/contact-tasks/{taskId}/return` | `returnContactTask` ([tasks.ts:1110-1163](../apps/api/src/contact-tasks/tasks.ts#L1110)) | `assertStaffTaskVisible` (`requests.read` в городе → `404`) + текущий исполнитель (`ASSIGNED` → `403`/`409`), `Origin`, CSRF, `If-Match: "v<version>"` | `{}` | обновлённый `ContactTaskListItemDTO` (`OPEN`, `version+1`) |
| `POST crm/contact-tasks/{taskId}/close` | `closeContactTask` ([tasks.ts:1175-1233](../apps/api/src/contact-tasks/tasks.ts#L1175)) | `assertStaffTaskVisible` + текущий исполнитель (`ASSIGNED`), `Origin`, CSRF, `If-Match: "v<version>"` | `{ outcome }`: `CALLBACK` — `'REACHED'\|'NOT_REACHED'\|'DUPLICATE'`; обращения — `'ANSWERED'\|'DUPLICATE'` | обновлённый `ContactTaskListItemDTO` (`CLOSED`, `version+1`) |
| `POST crm/contact-tasks/{taskId}/reveal-phone` | `readCallbackNumber` ([tasks.ts:121-124,1241-1346](../apps/api/src/contact-tasks/tasks.ts#L1241)) | `assertStaffTaskVisible` + текущий исполнитель (`ASSIGNED`), `kind='CALLBACK'`, `Origin`, `X-Auth-Request: 1`, `no-store` | `{}` | `{ number: string, callPolicyOverride: boolean }` либо `409 CALLBACK_PERMISSION_LOST`. Аудит `P07_READ_CALLBACK_NUMBER` до расшифровки |
| `POST crm/contact-tasks/{taskId}/replies` | `replyToInquiry` ([tasks.ts:126-131,1556-1690](../apps/api/src/contact-tasks/tasks.ts#L1556)) | `assertStaffTaskVisible` + текущий исполнитель (`ASSIGNED`), `kind='GENERAL_INQUIRY'`, `Origin`, CSRF, `Idempotency-Key` (без `If-Match`) | `{ text }` | `{ replyId, taskId, createdAt, replayed }` (пишет `inquiry_replies` + outbox `P07_INQUIRY_REPLY`; доставка асинхронна) |
| `GET requests/{id}/messages` | `listStaffMessages` ([messages.ts:627-644](../apps/api/src/contact-tasks/messages.ts#L627), `loadMessageRows` `:279-297`) | `requests.read` в городе заявки (D97), `no-store`, `If-None-Match` → `400`; обязательный `ports.audit` (`P07_READ_STAFF_MESSAGES` до расшифровки) | — | `{ items: StaffRequestMessageDTO[] }` (тип `RequestMessage` [p07.ts:931-939](../packages/p03-contracts/src/p07.ts#L931): `id`, `requestId`, `authorKind`, `visibility`, `body`, `createdAt`, `requestVersion`), **без** `authorStaffId`, `authorIdentityId` и `authorEndpointId` |
| `POST requests/{id}/messages` | `sendStaffMessage` ([messages.ts:650-789](../apps/api/src/contact-tasks/messages.ts#L650)) | `requests.read` в городе заявки (D97), `Origin`, CSRF, `If-Match: "v<version>"` (целое `requests.row_version` → `expectedVersion`), `Idempotency-Key` | `{ text, visibility: 'CLIENT'\|'INTERNAL' }` | `{ messageId, replayed, requestVersion }` (для `CLIENT` пишет outbox `P07_CLIENT_MESSAGE`; аудит обязателен) |
| `GET requests/{id}/undelivered-notifications` | `service.readStaffUndeliveredNotifications` через `this.readCrmTarget(proof, id, …)` ([service.ts:1122-1133](../apps/api/src/requests/intake/service.ts#L1122)) и `listUndeliveredNotifications` ([card/notifications.ts:33-86](../apps/api/src/requests/card/notifications.ts#L33)) — не прямой вызов `notifications.ts:92-100`, который не вызывает `authorizeCity` (что дало бы `500` в `withP05` [authorization.service.ts:835](../apps/api/src/authz/authorization.service.ts#L835)) | `requests.read` в городе заявки (`scopedStaffRequest` / `authorizeCity`), при истёкшем `MANUAL_INTAKE` возвращает ограниченный `{ items: [] }` (как `events`/`comments`); `no-store`, `If-None-Match` → `400`, гейтовано `hasChannelRequests === true` | — | `{ items: StaffUndeliveredNotificationDTO[] }` (`id`, `sourceId`, `purpose`, `attemptKind`, `state: 'FAILED'\|'UNKNOWN'`, `failureCode`, `settledBy`, `createdAt`, `settledAt`), **без** `recipientIdentityId` ([notifications.ts:17](../apps/api/src/requests/card/notifications.ts#L17)) |

**Правила версий, идемпотентности и ошибок §2.6 (строго по [P07-05-CONTRACT.md §5.1, §5.4](P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86), 06c не добавляет DDL):**
- **`TakeContactTask` / `ReturnContactTask` / `CloseContactTask`:** принимают только `If-Match: "v<version>"` (HTTP-слой: отсутствие/неверный формат → `428 PRECONDITION_REQUIRED`; `Idempotency-Key` не требуется, т.к. 039 не заводит журнала операций задач). Порядок проверок после `SELECT … FOR UPDATE` задачи — строго по `P07-05-CONTRACT.md:485-488`: (1) права города и `readRequestBasis` → чужой город `404 NOT_FOUND`; (2) состояние и исполнитель **до** `expectedVersion` (не `OPEN` в `take` → `409 CONFLICT`, чужой исполнитель в `return`/`close` → `403 FORBIDDEN`, не `ASSIGNED` → `409 CONFLICT`); (3) `task_version === expectedVersion` → иначе `412 PRECONDITION_FAILED`.
- **`ReplyToInquiry`:** принимает `Idempotency-Key` (без `If-Match`, `P07-05-CONTRACT.md:480`); повтор с тем же ключом и текстом по `inquiry_replies` возвращает `{ replyId, taskId, createdAt, replayed: true }`, с другим текстом → `409 IDEMPOTENCY_KEY_REUSED`.
- **`SendStaffMessage` (`POST requests/{id}/messages`):** принимает `If-Match: "v<version>"` (целое `expectedVersion` из карточки заявки, отсутствие/неверный формат → `428`) и `Idempotency-Key`. После проверки прав города (`404`) поиск повтора в `request_messages` по `(request_id, principal, idempotency_key)` с проверкой HMAC-отпечатка (`expectedVersion`, `text`, `visibility`) выполняется **до** сверки `expectedVersion === requests.row_version` (`412`), чтобы повтор после `StartReview` возвращал `{ messageId, replayed: true, requestVersion }`, а другой `expectedVersion`/текст → `409 IDEMPOTENCY_KEY_REUSED`.
- Словарь ошибок — [P07-05-CONTRACT.md §8](P07-05-CONTRACT.md) (с учётом сериализации `IntakeProblemFilter` §2.1): чужой город или несуществующая задача → `404 NOT_FOUND`, не исполнитель / нет права → `403 FORBIDDEN`, невалидное тело/исход → `400`, конфликт состояния/ключа → `409 CONFLICT` / `IDEMPOTENCY_KEY_REUSED`, потеря права на звонок → `409 CALLBACK_PERMISSION_LOST`, неготовность профиля → `503 NOT_READY`.

---

## 3. Клиентские представления (06c)

Клиентские экраны строятся по клиентским проекциям ядра §8 и принятых подэтапов `P07-01…05` ([client-routes.ts](../apps/api/src/history/http/client-routes.ts)). Результат А2 и строка собственной истории P07-01 содержат **публичный номер и клиентский статус**; групповая история и карточка расширены решением владельца в [контракте 04](P07-04-CONTRACT.md) (`ReadGroupHistory` / `GroupHistoryPage` с непрозрачным `requestHandle`, `ReadClientCard` / `ClientProjection` из 19 ключей верхнего уровня: 13 предметных полей + 6 служебных полей контракта 04, `allowedCommands[]`), что закрывает расхождение §10.3. Внутреннее имя статуса, причина, исполнитель, комментарии и служебные поля CRM не передаются никогда (ядро §8.2). Неизвестное внутреннее значение отображается как `UNKNOWN`.

```ts
/** Результат А2 и строка собственной истории P07-01. Ни одного служебного поля. */
export interface ClientRequestView {
  readonly publicNumber: string;
  readonly clientStatus: 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';
}
```

| Экран | Команды и маршруты `client-routes.ts` | Поля и правила | Запрещено |
|---|---|---|---|
| Новая заявка (А2) и черновик с файлами (04c) | `CreateRepair` от `C` (P07-01); `POST /api/v1/client/intake-drafts` (`openIntakeDraft`), `POST …/intake-drafts/:id/cancel` (`cancelIntakeDraft`), `POST /api/v1/client/file-intents` (`createFileIntent`) | результат А2: `publicNumber`, `clientStatus`; пред-сабмит загрузка файлов 04c | телефон, адрес, смета, номер исполнителя |
| Мои заявки (Е1), карточка и файлы (04a/04b/04c) | `GET /api/v1/client/history` (`ReadGroupHistory`), `GET /api/v1/client/requests/:handle` (`ReadClientCard`), `POST …/requests/:handle/commands/:command` (`UploadRequestFile`, `DetachRequestFile`, `CancelRequest`), `GET …/files/:fileId/metadata`, `POST …/files/:fileId/claim`, `GET …/files/:fileId/content`, `POST …/files/:fileId/detach`; группа: `GET /api/v1/client/group` (`GetMyGroup`), приглашения, удаление, `POST …/notices/:id/ack` | `ClientProjection` (19 ключей: 13 предметных полей + 6 служебных полей 04), `allowedCommands[]`; поток файлов с проверкой обоих согласий | внутренний статус, фильтры CRM, внутренний UUID заявки |
| Профиль и вопрос номера (Б3.1, Г3, D80) | собственная история P07-01b, подтверждение Б3.1/Г3 P07-02; вопрос актуальности номера D80 (P07-05a): **новый read-маршрут в 06c** `GET /api/v1/client/number-prompts/current` (выделенный read-only порт **`readCurrentNumberPrompt`**, без записи `last_shown_at`, не путать с `evaluateNumberPrompt` [number-prompts.ts:200-321](../apps/api/src/notifications/number-prompts.ts#L200), который мутирует `last_shown_at` и скрывает `DISMISSED` и `is_due=false` на 24 ч; обе функции и `lockPromptActorContext` `:360-366` проверяют `gate.assertRuntimeReady` + `(2) SHARED` + `ctl.maintenance = false` + `gate.assertScopeResolved('BINDING')`), `POST /api/v1/client/number-prompts/:id/confirm`, `POST /api/v1/client/number-prompts/:id/dismiss` | публичный номер, состояние подтверждения, `{ prompt: { promptId, state: 'OPEN'\|'DISMISSED', isDue, maskedNumber } \| null }` (сохраняется при перезагрузке страницы и позволяет подтвердить ранее `DISMISSED` вопрос по D80) | digest, `subject`, `connection_id` |
| Связь с менеджером (Е3) | переписка заявки: `GET/POST /api/v1/client/requests/:handle/messages`; обращения и звонок: `POST /api/v1/client/inquiries`, `POST /api/v1/client/callbacks`, `POST /api/v1/client/contact-tasks/:id/withdraw`; **новые read-маршруты 06c в `client-routes.ts`** (для перезагрузки экрана и входов D82/D83, под `gate.assertRuntimeReady` + `(2) SHARED` + `ctl.maintenance = false` + `gate.assertScopeResolved('BINDING')`): `GET /api/v1/client/contact-tasks/open` (`{ items: [{ taskId, kind, state, requestHandle: string \| null, createdAt }] }`, где `requestHandle` запечатывается через `computeAccessEpoch` + `sealClientHandle` только при действующем доступе читателя к заявке, иначе `null`) и `GET /api/v1/client/callback-context` (`{ numberPeriodId: string \| null, maskedNumber: string \| null, numberCurrent: boolean, citySelectionRequired: boolean, cities: [{ cityId, name }] }`, где `citySelectionRequired = NOT EXISTS (SELECT 1 FROM foundation.request_channel_origins WHERE identity_id = $1)` по D82, `numberPeriodId`/`maskedNumber` nullable для открытия Е3 под `CreateGeneralInquiry` при `!p07_endpoint_number_current` + `gate.assertScopeResolved('NUMBER', periodId)` при наличии периода, `cities.name = scv.display_name` из `service_cities` JOIN `service_city_versions` по `current_version_id`) | внешняя переписка своей заявки, статус открытой задачи для отзыва, текущий период номера (или `null`) и список городов для `CLIENT_CHOICE` (`citySelectionRequired`, D82/D83) | внутренние комментарии CRM, чужие задачи, внутренние UUID заявок |
| Настройки номера и группы (Е4, D78) | видимость: `GET/PUT /api/v1/client/visibility-settings` (`UpdateVisibilitySettings`, шесть флагов D42 с `If-Match` текущей версии, `manage_allowed` влияет только на команды по чужим заявкам, [контракт 04 §7.2](P07-04-CONTRACT.md#72-шесть-настроек-видимости-d42)); резервные уведомления: `GET/PUT /api/v1/client/notification-settings` (`SetReserveNotification`, D78, **`expectedVersion` передаётся в JSON-теле**, не в `If-Match`) | независимые флаги; при расхождении версии — `412 PRECONDITION_FAILED` | данные других номеров группы |
| Заглушка обслуживания (Ж2) | нет команды: отказ до домена по `ChannelAvailability` (§4.4) | текст недоступности и альтернативные способы связи | любые данные заявки |

Требования:

1. Проекции вычисляются на сервере; в 06c в `client-routes.ts` добавляются ровно 3 недостающих read-маршрута (`GET /api/v1/client/number-prompts/current`, `GET /api/v1/client/contact-tasks/open`, `GET /api/v1/client/callback-context`) без раскрытия внутренних статусов, UUID заявок и служебных полей CRM.
2. Заглушка обслуживания не является клиентской операцией: она выдаётся до вызова домена и не читает заявку.
3. Скрытый канал не появляется в публичном каталоге, но прямой вход в бот продолжает работать (сценарии §1.4 п.3–4).
4. Кнопки действий строятся только по `allowedCommands[]`; каждая команда перепроверяет `manage_allowed`, членство и свою фазу E на сервере. Устаревшее действие получает актуальный отказ.
5. **Граница транспорта 06c:** срез 06c **не** зависит от живых адаптеров P07-TG/VK/MAX и полностью реализуется и принимается в композиции T поверх синтетического клиентского транспорта `client-routes.ts` (проверяя все экраны §3 и очередь CRM §2.6). Платформенные webhook/bot endpoints подключаются отдельно в срезах адаптеров (API §11.9).

---

## 4. Административный контур P07-ADM (06a)

### 4.1. Права (D89)

Закрытый словарь прав пока не содержит `channels.*` ([capability.ts:141-143](../apps/api/src/authz/capability.ts#L141)). Миграция 042 (§5.3) вставляет 10 человеческих кодов `channels.*` в `foundation.permissions` (`module = 'channels'`, `protected = false`, `active = true`), идемпотентно выдаёт их системной роли `ADMIN` (`scope_type = 'GLOBAL'`, `enabled = true`) в `foundation.role_permissions` и защищает их триггером `channel_role_permissions_admin_only_guard()` на `foundation.role_permissions`.

| Право | Субъект | Разрешает | Запрещает |
|---|---|---|---|
| `channels.connections.read` | администратор | чтение подключений, текущей и прежних версий конфигурации без секретов, сводок A–E и истории | любую запись |
| `channels.connections.manage` | администратор | создание подключения, новую версию конфигурации, аварийную остановку и возобновление | готовность, PASS, публикацию |
| `channels.options.read` | администратор | каталог, черновики, история, `validate`, чтение настроек каналов | запись результата готовности |
| `channels.options.manage` | администратор | черновики опций и метаданные | публикацию, готовность |
| `channels.options.publish` | администратор | публикацию каталога, включая A-off | запись PASS/VERIFIED |
| `channels.maintenance.manage` | администратор | включение и выключение maintenance подключения | публикацию, остановку |
| `channels.evidence.attest` | администратор | запись и отзыв D-аттестации | запись C-tech/C-live |
| `channels.readiness.run` | администратор | создание запуска технической проверки | запись результата |
| `channels.live.acceptance.run` | администратор | запуск и прерывание live-приёмки, отзыв её результата | запись результата |
| `channels.settings.manage` | администратор | новую версию настроек каналов §4.5 | всё прочее |
| `channels.readiness.record` | только служебная идентичность checker | взятие и запись результата C-tech | всё прочее |
| `channels.live.acceptance.record` | только служебная идентичность recorder | старт и запись результата C-live | всё прочее |

Правила:

1. **Один администратор (D89).** Все 10 человеческих кодов хранятся в `role_permissions` только у системной роли `ADMIN` со `scope_type = 'GLOBAL'`. Менеджерам и `CUSTOM`-ролям выдача запрещена и на уровне приложения ([role-policy.ts:160-220](../apps/api/src/roles/role-policy.ts#L160)), и guard-триггером БД 042 (`23514`). Совмещение кодов у одного человека разрешено. Каждая команда пишет аудит с актором, причиной и версиями.
2. **Порт авторизации, RBAC UI и совместимость с `RolesService`.**
   - В [capability.ts](../apps/api/src/authz/capability.ts) добавляются `CHANNEL_ADMIN_CAPABILITIES` (10 кодов) и предикат `isChannelAdminCapability(code)`.
   - В `AuthorizationService` добавляется `withChannelAdmin(proof, requiredCapabilities, fn)`: использует `this.withProof('read', proof, ...)` ([authorization.service.ts:610-618](../apps/api/src/authz/authorization.service.ts#L610), проверяет `SessionProof`, сессию и берёт `lockAccessPolicy(client, 'SHARE')`), затем вызывает выделенный загрузчик `effectiveChannelAdminGrants(client, principal, role)` — запрос `foundation.role_permissions rp JOIN foundation.permissions p ON p.code = rp.permission_code` с условиями `principal.kind === 'staff-web'`, `isSystemAdmin(role)`, `p.module = 'channels'`, `NOT p.protected`, `p.active`, `rp.enabled`, `rp.scope_type = 'GLOBAL'` (`policy()` пропускает не-`PERMISSION_CONTRACT` коды и не используется для `channels.*`). Проверяет наличие всех `requiredCapabilities`; любой `FORBIDDEN` маппится в `CHANNEL_EVIDENCE_FORBIDDEN` (403).
   - **`inspectAccess`, `AuthorizationService.execute` и веб-редактор доступа (`P03-05`, M2/M5):** `AuthorizationService.policy()` ([authorization.service.ts:474-477,507](../apps/api/src/authz/authorization.service.ts#L474)) определяет наличие 042 по маркеру `, to_regclass('foundation.channel_admin_command_results') IS NOT NULL AS p07_admin_present` (зеркально `p04_present`), и `AccessView`/`inspectAccess(proof)` ([authorization.service.ts:49-57,623-641](../apps/api/src/authz/authorization.service.ts#L623)) вызывают `effectiveChannelAdminGrants` только при `first.p07_admin_present === true && isSystemAdmin(role)`, дополняя опциональное поле `channelPermissions?: readonly ChannelAdminCapability[]` (не добавляется при пустом наборе), чтобы на схемах S0/S3 и в строгих SQL-моках ([p03-authorization-unit.test.ts:52-59,97,110](../apps/api/tests/p03-authorization-unit.test.ts#L52)) не выполнялся лишний запрос; то же поле `channelPermissions` (при `first.p07_admin_present === true && isSystemAdmin(role)`) загружается в **`AuthorizationService.execute()`** ([authorization.service.ts:642-650](../apps/api/src/authz/authorization.service.ts#L642)) для `StaffWriteContext` при `mode === 'write' && (capability === 'roles.permissions.manage' || capability === 'staff.role.assign')`, чтобы `RolesService.replacePermissions` и `StaffService.assign` видели права актора (соответственно обновляются/гейтуются моки `ADMIN` в `rbac-authz.test.ts`). Декодер `access()` в [apps/web/app/crm/access/api.ts:110-140](../apps/web/app/crm/access/api.ts#L110) (с локальными константами/предикатом `CHANNEL_ADMIN_CAPABILITIES`/`isChannelAdminCapability` в `apps/web` или `@fixlevelup/p03-contracts` без кросс-импорта `apps/api/src`) декодирует и сохраняет `channelPermissions?: readonly ChannelAdminCapability[]` (проверка `isChannelAdminCapability`, не более `CHANNEL_ADMIN_CAPABILITIES.length` без дубликатов). В [workspace.ts:62-99](../apps/web/app/crm/access/workspace.ts#L62): в `allowedScopes(r, p)` **до** `if (p.scopes.length === 1)` (`:65`) добавляется ветка `if (isChannelAdminCapability(p.code)) { return isSystemAdmin(r) ? ['GLOBAL'] : []; }` (иначе `channels.*` показывались бы доступными к выдаче на `MANAGER`, `CUSTOM` и `TECHNICIAN`); в `delegable(a, r)` (`:70-78`) добавляется ветка `isChannelAdminCapability(g.code)` → `g.scope === 'GLOBAL' && Boolean(a.channelPermissions?.includes(g.code))` (иначе роль `ADMIN` скрывалась бы в `people.tsx:8`); в `canEditGrant(a, r, grant, mandatory)` (`:84-99`) **до** односкоупной проверки `has(a, code)` (`:96`) добавляется ветка `if (isChannelAdminCapability(code)) { return isSystemAdmin(r) && (Boolean(a.channelPermissions?.includes(code)) || retained); }` (иначе `has(a, code)` читает только `a.permissions` и не даёт `SYSTEM ADMIN` включить снятый чекбокс `channels.*`).
   - В [role-policy.ts:14,89-107,123-220](../apps/api/src/roles/role-policy.ts#L89), [roles.service.ts:51-73,162-208](../apps/api/src/roles/roles.service.ts#L162) и [staff.service.ts:60-102,189](../apps/api/src/staff/staff.service.ts#L60): `RoleGrant['code']` и `permissionReplacement()` (`:89-107`) расширяются до `PermissionCode | ChannelAdminCapability` (без добавления `channels.*` в `PERMISSION_CODES` / `isPermissionCode` в [capability.ts:140-150](../apps/api/src/authz/capability.ts#L140)), максимальная длина в `:92` увеличивается до `PERMISSION_CODES.length + CHANNEL_ADMIN_CAPABILITIES.length`, а проверка `:97` принимает `isPermissionCode(code) || isChannelAdminCapability(code)`; `catalogEntry()` включает `CHANNEL_ADMIN_CAPABILITIES` со `scopes: ['GLOBAL']`; `grantableScopes(code, target)` возвращает `['GLOBAL']` только при `isSystemAdmin(target)` и `[]` для `MANAGER`/`CUSTOM`; `checkReplacement()` получает явную ветку `isChannelAdminCapability(code)` **строго до строки `:197`** (`!grantableScopes(...)` → `400`), которая при `!isSystemAdmin(target)` выбрасывает `403 ForbiddenException`, а для `SYSTEM ADMIN` требует `actor.permissions.includes('roles.permissions.manage') && ((actor.channelPermissions ?? []).includes(grant.code) || mayRetain)` (исключая самовыдачу ранее снятого права `channels.*` прямым HTTP-запросом, согласованно с `workspace.ts:canEditGrant`); в `RolesService.projected()` (`roles.service.ts:62`) условие `!isPermissionCode(g.code)` расширяется до `!isPermissionCode(g.code) && !isChannelAdminCapability(g.code)` с проверкой `g.protected === false && g.module === 'channels'`, а `replacePermissions()` включает `channels.*` в `available`/`current` для `SYSTEM ADMIN` (без `409 ConflictException` на 10 сидированных строках 042); в **`StaffService.requireDelegable()`** (`staff.service.ts:60-102`) в массив `$2` (`:72`) добавляется `...CHANNEL_ADMIN_CAPABILITIES`, а перед `:97` (`isGeoCapability`) добавляется ветка `if (isChannelAdminCapability(row.code))`, проверяющая `row.active === true && row.protected === false && row.module === 'channels' && row.scope === 'GLOBAL' && row.role_type === 'SYSTEM' && row.role_code === 'ADMIN' && (ctx.channelPermissions ?? []).includes(row.code)` (иначе `403 ForbiddenException`, чтобы `PUT /api/v1/staff/:id/role` на роль `ADMIN` не падал на `:97`).
3. **Служебные коды не выдаются людям.** `channels.readiness.record` и `channels.live.acceptance.record` **не** добавляются в `foundation.permissions` и не участвуют в `role_permissions`. Команды `ClaimChannelCheckRun`, `RecordChannelReadinessCheck`, `BeginChannelLiveAcceptanceRun`, `RecordLiveAcceptance` — внутренние application-порты без HTTP. Композиция передаёт им служебный principal: `{ kind: 'SCHEDULED_CHECKER' | 'SERVICE', identity: string }` для checker и `{ kind: 'RECORDER', identity: string }` для recorder. Staff-сессия вызвать их не может; браузерного `{ liveAccepted: true }` нет.
4. Каждая команда проверяет своё право независимо; наличие `publish` не даёт `attest` и наоборот, даже если оба есть у одного человека.
5. **Обновление контрольных отпечатков в 06a.** Поскольку 042 добавляет триггер на `foundation.role_permissions`, новые таблицы и права, в том же срезе переснимаются `P07_CATALOG_PIN` ([legacy-readiness.ts:16](../apps/api/src/infrastructure/database/legacy-readiness.ts#L16)), `P07_TABLES`, `P07_FUNCTIONS`, `P07_MIGRATIONS`, `P07_HEAD`, `P07_HISTORY_MANIFEST_DIGEST`, `P07_CATALOG_CODES`, `P07_PINS` ([p07-profile-catalog.ts:27,134,208,607](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L27)), `expectedP07Steps` ([auth-db-fixture.ts:37-65](../apps/api/tests/auth-db-fixture.ts#L37)), пины длины/хвоста цепочки миграций в [launch.mjs:61-86](../infra/p0305-browser-smoke/launch.mjs#L61), [inventory-check.mjs:35-77](../infra/p0305-browser-smoke/inventory-check.mjs#L35), [p07-profile-db.test.ts:43,176-183](../apps/api/tests/p07-profile-db.test.ts#L43), [p07-upgrade-db.test.ts:169](../apps/api/tests/p07-upgrade-db.test.ts#L169), условный сидинг `foundation.channel_connection_controls` (когда `to_regclass('foundation.channel_connection_controls') IS NOT NULL`, чтобы не ломать `stopBefore`-апгрейды до `040`) в хелперах [p07-fixture.ts:311](../apps/api/tests/p07-fixture.ts#L311) (`createConnection`), [p07-04-test-helpers.ts:268](../apps/api/tests/p07-04-test-helpers.ts#L268) (`seedChannelConnection`) и [p07-05-test-helpers.ts:225](../apps/api/tests/p07-05-test-helpers.ts#L225) (`seedConnection`), а также регрессии словаря прав (`p03-authorization-unit.test.ts`, `p05-role-bridge.test.ts`, `rbac-authz.test.ts`).

### 4.2. Команды 06a

**Общие транспортные правила HTTP (`/api/v1/…`):**

- Сессия `staff-web`, `Cache-Control: no-store`, для всех `POST`/`PATCH` — точный `Origin` и CSRF (`X-CSRF-Token`).
- Все мутирующие HTTP-команды требуют `Idempotency-Key` (валидный UUID; отсутствие или не-UUID → `400 CHANNEL_EVIDENCE_INVALID`). В журнале `channel_admin_command_results` сохраняются `target_ref` (канонический идентификатор цели из URL-пути: `{id}`, `{provider}`, `{provider}/{id}` либо `'catalog'`/`'policy'`/`'new'`) и `request_digest` = SHA-256 от канонического JSON `{ targetRef, ifMatch: ifMatchHeader ?? null, body: canonicalBody }`. Любой доменный отказ `4xx` откатывает транзакцию целиком и **не** сохраняется в `channel_admin_command_results` (повтор с тем же ключом после устранения причины — например, после прохождения проверки готовности — выполняется заново, а не залипает на `409`).
- **Точный порядок проверок при выполнении HTTP-команды (идемпотентность до `If-Match`):**
  1. Авторизация (`withChannelAdmin`), проверка `Origin`/CSRF, синтаксическая валидация заголовков (`Idempotency-Key` → `400`; для команд с `If-Match` — обязательный формат `"v<целое ≥ 1>"`, отсутствие/неверный формат → `428 PRECONDITION_REQUIRED`; для команд без `If-Match` передача заголовка `If-Match` отклоняется → `400 CHANNEL_EVIDENCE_INVALID`) и строгий разбор JSON-тела (→ `400`).
  2. Захват блокировок целевого агрегата по DAG §4.4; для `CreateChannelConnection`, `CreateChannelOptionDraft`, `RevokeChannelCapabilityEvidence` и `RevokeLiveAcceptance` (где либо ещё нет строки, либо у `fixlevelup_runtime` нет `UPDATE`-гранта на append-only таблицу и `FOR UPDATE/SHARE` дал бы `42501`) **обязателен ресурсный** транзакционный advisory lock (без `idempotency_key`!) до проверки журнала и `INSERT`:
     - `CreateChannelConnection`: `pg_advisory_xact_lock(hashtextextended('p07-adm:conn:' || provider || ':' || environment || ':' || external_connection_id, 0))` — если подключение уже существует (и ключ идемпотентности новый), до `INSERT` возвращается `409 CHANNEL_EVIDENCE_CONFLICT` (не сырой `23505`);
     - `CreateChannelOptionDraft`: `pg_advisory_xact_lock(hashtextextended('p07-adm:opt-draft:' || provider, 0))` — если для провайдера уже есть строка в `lifecycle = 'DRAFT'` (и ключ новый), возвращается `409 CHANNEL_EVIDENCE_CONFLICT`;
     - `RevokeChannelCapabilityEvidence`: `pg_advisory_xact_lock(hashtextextended('p07-adm:revoke-d:' || id, 0))` — исключает гонку двух параллельных отзывов одной строки с разными ключами идемпотентности (`23505` по `channel_capability_supersedes_key`);
     - `RevokeLiveAcceptance`: `pg_advisory_xact_lock(hashtextextended('p07-adm:revoke-live:' || id, 0))` — исключает гонку двух параллельных отзывов одного результата с разными ключами (`23505` по `channel_live_acceptances_revokes_key`).
  3. **Проверка журнала `channel_admin_command_results` ДО сверки `If-Match` с текущей `row_version`:**
     - если запись по `(actor_staff_id, command, idempotency_key)` найдена и совпадают `target_ref` **и** `request_digest` → вернуть сохранённый безопасный `outcome` с `replayed: true` (даже если первая успешная команда уже увеличила `row_version` агрегата!);
     - если запись найдена, но `target_ref` (другой `{id}` в пути) или `request_digest` (другой `If-Match` или тело) отличаются → `409 CHANNEL_EVIDENCE_CONFLICT`;
     - если запись не найдена → сверка `If-Match` с текущей `row_version` агрегата (`412 PRECONDITION_FAILED` при расхождении без побочных эффектов), прикладные pre-checks до триггеров/FK (`PATCH` на `FINALIZED` → `409 CHANNEL_EVIDENCE_CONFLICT`; `kind !== run.check_kind` в `RecordChannelReadinessCheck` → `400 CHANNEL_EVIDENCE_INVALID`; несуществующий `reviewerStaffId` → `400 CHANNEL_EVIDENCE_INVALID`; повторный `Suspend` на `SUSPENDED` или `Resume` на `ACTIVE` с новым ключом → `409 CHANNEL_EVIDENCE_CONFLICT`), затем доменное выполнение, запись `channel_admin_command_results` и аудит в той же транзакции.
- **Формат ETag и цель `If-Match`.** Агрегаты 06a отдают строгий `ETag: "v<row_version>"` (например `"v1"`) в `GET` и число `rowVersion` в теле:
  - для операций над подключением цель `If-Match` — `channel_connection_controls.row_version`;
  - для `PATCH` черновика опции — `customer_channel_option_versions.row_version`;
  - для публикации каталога — `channel_offer_catalog_current.row_version` (`expectedCatalogVersion` в `ValidateChannelPublicationBody` сверяется также с `channel_offer_catalog_current.row_version`), плюс `expectedDraftVersions` в `PublishChannelCatalogBody` сверяется с `customer_channel_option_versions.row_version` каждого черновика из `draftIds`;
  - для `UpdateChannelPolicy` — `channel_policy_current.row_version`.

| Команда | Транспорт | Право и заголовки | Входы | Результат и эффекты |
|---|---|---|---|---|
| `CreateChannelConnection` | `POST channel-connections` | `connections.manage`, `Idempotency-Key` | §6 | строка `channel_connections` (`ACTIVE`) и `channel_connection_controls` (`maintenance=false`, `current_revision=NULL`, `row_version=1`) |
| `ReviseChannelConnectionConfiguration` | `POST channel-connections/{id}/configurations` | `connections.manage`, `Idempotency-Key`, `If-Match` (controls) | §6 | новая immutable строка `channel_connection_revisions` (`revision+1`), перенос `current_revision` (`row_version+1`); все незавершённые (`PENDING`/`RUNNING`) `channel_check_runs` прежней версии → `OBSOLETE`, незавершённые `channel_live_acceptance_runs` → `ABORTED` (`completed_at = clock_timestamp()`). Секретов в БД и ответе нет |
| `RequestChannelReadinessChecks` | `POST channel-connections/{id}/check-runs` | `readiness.run`, `Idempotency-Key`, `If-Match` (controls) | §6 (`kinds[]`) | создаёт `PENDING` запуски текущей версии конфигурации; не PASS. В 06a checker работает через синтетический транспорт; внешние пробы — отдельное эксплуатационное разрешение |
| `ClaimChannelCheckRun` | внутренний порт checker | `readiness.record` | §6 (`runId`) | `PENDING → RUNNING`, `attempt_count + 1`. Повтор на `RUNNING` → `replayed: true`; на `OBSOLETE` → `CHANNEL_EVIDENCE_STALE`; на `DONE`/`FAILED` → `CHANNEL_EVIDENCE_CONFLICT` |
| `RecordChannelReadinessCheck` | внутренний порт checker | `readiness.record` | §6 | требует запуск в состоянии `RUNNING`: вставляет append-only строку с `valid_until = checked_at + ctech_ttl_hours` и в той же транзакции переводит запуск (`PASS → DONE`, `FAIL\|UNKNOWN → FAILED`). Если запуск `OBSOLETE` → `CHANNEL_EVIDENCE_STALE`; `PENDING` → `CHANNEL_EVIDENCE_CONFLICT`; `DONE`/`FAILED` → сверка с существующей строкой: совпадение → `replayed: true`, расхождение → `CHANNEL_EVIDENCE_CONFLICT` |
| `RecordChannelCapabilityEvidence` | `POST channel-connections/{id}/capability-evidence` | `evidence.attest`, `Idempotency-Key`, `If-Match` (controls) | §6 (`PENDING`/`VERIFIED`/`DENIED`) | одна append-only строка D; `valid_until = effective_from + d_ttl_days` |
| `RevokeChannelCapabilityEvidence` | `POST channel-capability-evidence/{id}/revocations` | `evidence.attest`, `Idempotency-Key` | §6 (`reason`) | строка `status='REVOKED'`, `supersedes_id = {id}`, копирует `connection_id`, `environment`, `platform`, `purpose`, `capability`, `protocol_ref`, `source_type`, `source_ref`, `source_checksum`, **`effective_from` и `valid_until`** отзываемой строки (момент отзыва — `created_at` и аудит). Повтор с той же причиной → `replayed: true`, с другой → `CHANNEL_EVIDENCE_CONFLICT`; отзыв строки `REVOKED` → `CHANNEL_EVIDENCE_INVALID` |
| `StartChannelLiveAcceptance` | `POST channel-connections/{id}/live-acceptance-runs` | `live.acceptance.run`, `Idempotency-Key`, `If-Match` (controls) | §6 (`capabilityEvidenceId`, `participantRef`, `authorizationRef`) | проверяет B + C-tech + полный слой D (§4.3) и что `capabilityEvidenceId` — действующая последняя `VERIFIED` строка `BINDING` текущего `protocol_ref`; фиксирует текущие `configuration_revision`, `credential_key_version`, `protocol_ref`; создаёт запуск `PENDING`. C-live не требуется |
| `BeginChannelLiveAcceptanceRun` | внутренний порт recorder | `live.acceptance.record` | §6 (`runId`) | `PENDING → RUNNING`, `started_at = clock_timestamp()`. Повтор на `RUNNING` → `replayed: true`; на `ABORTED` → `CHANNEL_EVIDENCE_STALE`; на `DONE`/`FAILED` → `CHANNEL_EVIDENCE_CONFLICT` |
| `AbortChannelLiveAcceptanceRun` | `POST channel-live-acceptance-runs/{id}/abort` | `live.acceptance.run`, `Idempotency-Key` | §6 (`reason`) | `PENDING\|RUNNING → ABORTED`, `completed_at = clock_timestamp()`, аудит. Повтор на `ABORTED` → `replayed: true`; на `DONE`/`FAILED` → `CHANNEL_EVIDENCE_CONFLICT` |
| `RecordLiveAcceptance` | внутренний порт recorder | `live.acceptance.record` | §6 | требует запуск в состоянии `RUNNING`; до `INSERT`/`UPDATE` проверяет `completedAt >= run.started_at` (иначе `400 CHANNEL_EVIDENCE_INVALID`): вставляет append-only строку (версии и `capability_evidence_id` берутся из запуска, `valid_until = completed_at + clive_ttl_days`) и в той же транзакции переводит запуск (`PASS → DONE`, `FAIL → FAILED`, `completed_at`). Если запуск `ABORTED` → `CHANNEL_EVIDENCE_STALE`; `PENDING` → `CHANNEL_EVIDENCE_CONFLICT`; `DONE`/`FAILED` → сверка с существующей строкой (`replayed: true` или `CHANNEL_EVIDENCE_CONFLICT`) |
| `RevokeLiveAcceptance` | `POST channel-live-acceptances/{id}/revocations` | `live.acceptance.run`, `Idempotency-Key` | §6 (`reason`) | строка `status='REVOKED'`, `revokes_id = {id}`, `revoke_reason = reason`; копирует из отзываемой строки `run_id`, `connection_id`, `environment`, `configuration_revision`, `credential_key_version`, `protocol_ref`, `capability_evidence_id`, `report_ref`, `report_checksum`, `completed_at`, `valid_until`; `reviewer_staff_id` = ID администратора (момент отзыва — `created_at` и аудит). Повтор с той же причиной → `replayed: true`, с другой → `CHANNEL_EVIDENCE_CONFLICT`; отзыв строки `REVOKED` → `CHANNEL_EVIDENCE_INVALID` |
| Черновики и публикация опций | [API §11.7](API.md#117-управление-способами-подтверждения) | `options.manage` / `options.publish`, `Idempotency-Key`, `If-Match` (для `PATCH` и `publications`) | §6 (`CreateChannelOptionDraftBody`, `UpdateChannelOptionDraftBody`, `PublishChannelCatalogBody`) | §4.4; публикация пишет новую версию каталога и переносит указатель |
| `ValidateChannelPublication` | `POST settings/customer-channel-options/publications/validate` | `options.read`, `Origin`, CSRF (**без** `Idempotency-Key` и `If-Match`, в журнал не пишется) | §6 (`ValidateChannelPublicationBody`) | `ValidateChannelPublicationDTO` (§6): dry-run оценка `evaluateReadiness` для кандидатов без побочных эффектов и внешних проб |
| `SetChannelMaintenance` | `POST channel-connections/{id}/maintenance` | `maintenance.manage`, `Idempotency-Key`, `If-Match` (controls) | §6 (`mode`, `reason`) | §4.4 п.2 |
| `SuspendChannelConnection` / `ResumeChannelConnection` | `POST channel-connections/{id}/suspensions` / `…/resumptions` | `connections.manage`, `Idempotency-Key`, `If-Match` (controls) | §6 (`reason`) | `channel_connections.state` `ACTIVE`↔`SUSPENDED` под исключительной блокировкой §4.4 п.4 |
| `UpdateChannelPolicy` | `POST settings/customer-channels/policy-versions` | `settings.manage`, `Idempotency-Key`, `If-Match` (policy) | §6 (все 6 полей §4.5 + `reason`) | новая immutable версия настроек и перенос указателя |
| Чтение подключений | `GET channel-connections`, `GET channel-connections/{id}` | `connections.read` | — | `ChannelConnectionListDTO` / `ChannelConnectionDetailDTO` (§6, включая ревизии, `checkRuns`, `readinessChecks`, `capabilityEvidence`, `liveAcceptanceRuns`, `liveAcceptances` и ETag `"v<row_version>"`); без секретов |
| Чтение опций и настроек | `GET settings/customer-channel-options`, `…/history?limit&cursor`, `GET settings/customer-channels/policy` | `options.read` | — | `ChannelOptionsCatalogDTO` (ETag `"v<row_version>"`) / `ChannelOptionsHistoryDTO` / `ChannelPolicyDTO` (§6, ETag `"v<row_version>"`) |
| Публичный каталог каналов | `GET public/customer-channels?purpose=REQUEST_CONFIRMATION` | публичный (без staff-сессии), `Cache-Control: no-store` | `purpose=REQUEST_CONFIRMATION` | `PublicCustomerChannelsDTO` (§6): только включённые варианты с пройденным `evaluateReadiness` (`supportedActions: []` в 06a до P09B); пустой при отсутствии готовых |

**Отзыв C-tech** отдельной командой не делается: его заменяет новый результат checker (`FAIL`), новая версия конфигурации или истечение срока.

Общие инварианты evidence:

1. **Append-only.** `UPDATE`/`DELETE`/`TRUNCATE` запрещены триггерами; исправление — новая строка или отзыв с причиной.
2. **Привязка к версии.** C-tech и C-live хранят тройку (`configuration_revision`, `credential_key_version`, `protocol_ref`) запуска, и она обязана совпадать с версией конфигурации подключения (составной FK на `channel_connection_revisions`). C-live дополнительно наследует `capability_evidence_id` своего запуска.
3. **Idempotency.** Ключ — `run_id` (проверки и live), (`connection_id`, `environment`, `purpose`, `capability`, `protocol_ref`, `effective_from`) для D, `supersedes_id`/`revokes_id` для отзыва, `channel_admin_command_results` для HTTP-команд.
4. **Аудит и безопасный исход.** Каждая запись порождает строку аудита с актором, временем UTC, идентификаторами версий и причиной; секреты, токены и сырые платформенные данные исключены.
5. **Неизменяемость результата.** `PASS` нельзя переписать в `FAIL` и наоборот; отзыв — отдельная строка.
6. **Среды не смешиваются.** Результаты среды `SYNTHETIC` создаются только синтетическими checker/recorder композиции T и учитываются только каталогом T; композиция R учитывает только `LIVE`. Тестовая конфигурация не подтверждает готовность реального подключения.

### 4.3. Вычисление готовности и запреты

Готовность варианта для публикации, `ValidateChannelPublication`, `GET /public/customer-channels`, `RequestOffers`, `ChannelLinkPorts.readiness` (§4.6) и `StartChannelLiveAcceptance` вычисляется одной функцией `evaluateReadiness(client, optionVersion, environment, now)` (внутри транзакции всегда берётся `now = clock_timestamp()` БД, согласованно с `channel_live_acceptance_runs_guard`); среда — среда композиции.

| Слой | Условие PASS | Отказ, если нет |
|---|---|---|
| B | подключение версии опции в той же среде, `state='ACTIVE'`, `maintenance=false`, `current_revision IS NOT NULL` | `CHANNEL_NOT_READY` (публикация: `CHANNEL_EVIDENCE_MISSING`; при `maintenance=true`: `CHANNEL_MAINTENANCE_CONFLICT`) |
| C-tech | для каждого из пяти видов (`CONFIG`, `CREDENTIAL`, `WEBHOOK`, `TLS`, `ADAPTER`) последняя по `(checked_at DESC, created_at DESC, id DESC)` строка текущей тройки версий имеет `result='PASS'` и `valid_until > now` | нет строки или последняя `FAIL`/`UNKNOWN`/истекла → `CHANNEL_EVIDENCE_MISSING`; действующий последний `PASS` есть только для прежней тройки → `CHANNEL_EVIDENCE_STALE` |
| D | для каждой из трёх обязательных capabilities набора `REQUEST_CONFIRMATION` = `{'SERVICE','INTERACTIVE','BINDING'}` выбирается **последняя неотозванная** строка (`status <> 'REVOKED'` и нет строки с `supersedes_id = e.id`) по `(effective_from DESC, created_at DESC, id DESC)` для `(connection_id, environment, platform=connection.provider, purpose='REQUEST_CONFIRMATION', capability, protocol_ref=current_protocol_ref)` с `effective_from <= now`. PASS только если у всех трёх эта последняя строка имеет `status='VERIFIED'`, `source_type <> 'OWNER_ASSUMPTION'` и `valid_until > now`. Более новая `DENIED` или `PENDING` перекрывает старую `VERIFIED` | не пройдена хотя бы одна capability → `CHANNEL_EVIDENCE_MISSING`; если при этом все три пройдены только для прежнего `protocol_ref` этого подключения → `CHANNEL_EVIDENCE_STALE` |
| C-live | выбирается **последняя неотозванная** строка `channel_live_acceptances` (`status IN ('PASS','FAIL')` и нет строки с `revokes_id = a.id`) по `(completed_at DESC, created_at DESC, id DESC)` для текущей тройки версий; PASS только если у этой последней строки `status='PASS'`, `valid_until > now`, её `capability_evidence_id` равен текущей последней `VERIFIED` строке `BINDING` (из слоя D выше) и слой D полностью пройден. Более новый `FAIL` на той же тройке перекрывает прежний `PASS` | нет строки, последняя `FAIL`, истекла или отозвана → `CHANNEL_EVIDENCE_MISSING`; действующий последний неотозванный `PASS` есть только для прежней тройки → `CHANNEL_EVIDENCE_STALE` |

- Значение `AUTH` в справочнике `capability` зарезервировано под будущие сценарии аутентификации и в набор `REQUEST_CONFIRMATION` не входит.
- `OWNER_ASSUMPTION` (AS-MAX-01) не может быть `VERIFIED` и поэтому публикации MAX не открывает до P07-MAX-LIVE.
- При одновременных `MISSING` и `STALE` итоговый код ответа — `CHANNEL_EVIDENCE_STALE`, а в массиве `blockers` перечисляются все слои со своими кодами.
- **Срок годности оценки `validUntil`** (возвращается в `RequestOffers` §4.6) = минимум из `valid_until` пяти выбранных строк C-tech, трёх выбранных строк D (`SERVICE`, `INTERACTIVE`, `BINDING`) и выбранной строки C-live.

| Запрет | Проверка | Отказ |
|---|---|---|
| `PATCH` опций и подключения не пишет `PASS`/`VERIFIED`/`ready` | неизвестное поле в теле — отказ разбора; колонки результата не имеют грантов | `CHANNEL_EVIDENCE_INVALID` (400) |
| Публикация включённой новой или изменённой версии без готовности | `evaluateReadiness` под барьером §4.4 | `CHANNEL_EVIDENCE_MISSING` / `CHANNEL_EVIDENCE_STALE` (409), каталог неизменен |
| Браузерное утверждение live-результата | endpoint отсутствует, порт требует служебный principal | `CHANNEL_EVIDENCE_FORBIDDEN` (403) |
| Публикация обслуживаемого канала, maintenance опубликованного | §4.4 | `CHANNEL_MAINTENANCE_CONFLICT` (409) |
| Снятие последнего варианта в production без профиля callback-only | §4.4 п.3 | `CHANNEL_LAST_OFFER_GUARD` (409) |

### 4.4. Публикация, maintenance и остановка

**Единый бездедлочный порядок блокировок (DAG), включая неявные блокировки от FK PostgreSQL**, для всех команд 06a, `RequestOffers`, `ChannelLinkPorts.readiness` и операций P07-01…04:

```
(1) channel_offer_catalog_current
  → (2) p07_connection_lock_key (по возрастанию connection_id)
  → (3) legal_documents (P05/P07 intake)
  → (4) requests (P05/P07)
  → (5) channel_connections (по возрастанию id; явный FOR KEY SHARE до (6) для писателей FK)
  → (6) channel_connection_controls (по возрастанию connection_id)
  → (7) channel_policy_current
```

Ни одна операция не берёт узлы в обратном порядке (ненужные узлы пропускаются). Набор подключений вычисляется до захвата; при расширении транзакция откатывается и повторяется целиком.

**Учёт скрытых блокировок от FK и исключительный барьер `maintenance`:**
- В PostgreSQL `INSERT`/`UPDATE` дочерней таблицы с FK на `channel_connections(id)` (`channel_connection_revisions`, `customer_channel_option_versions`, `channel_check_runs`, `channel_capability_evidence`, `channel_live_acceptance_runs`, `channel_proof_admission_records`) автоматически берёт `FOR KEY SHARE` на строке `(5) channel_connections`. Чтобы порядок `(5) → (6)` соблюдался фактически, все команды 040–041, модифицирующие такие дочерние таблицы или `controls` (`Publish`, `SetChannelMaintenance`, `ReviseChannelConnectionConfiguration`, `RequestChannelReadinessChecks`, `RecordChannelCapabilityEvidence`, `StartChannelLiveAcceptance`), сначала берут `(2) SHARED` (или `EXCLUSIVE` для `SetChannelMaintenance`), затем явно захватывают `SELECT id FROM foundation.channel_connections WHERE id = ANY($1) ORDER BY id FOR KEY SHARE` **до** блокировки `(6) channel_connection_controls` (по возрастанию `connection_id`); `Suspend`/`Resume` выполняют `SELECT state ... FOR NO KEY UPDATE` на `(5)` до `FOR UPDATE` на `(6)`. Команды 041 (`RequestChannelReadinessChecks`, `RecordChannelCapabilityEvidence`, `StartChannelLiveAcceptance`) выполняют проверку журнала идемпотентности и `If-Match` после `(2) SHARED → (5) FOR KEY SHARE → (6) FOR SHARE` до `INSERT` (что исключает гонку с `ReviseChannelConnectionConfiguration`, оставляющую `PENDING` запуск на старой ревизии).
- `SetChannelMaintenance` берёт **исключительный** `(2) pg_advisory_xact_lock(p07_connection_lock_key(id))` (как `Suspend`/`Resume`), а не shared: это гарантирует строгую сериализацию перехода в `maintenance` со всеми клиентскими операциями допуска (которые берут `(2) pg_advisory_xact_lock_shared`), исключая гонку, при которой клиентский `SELECT` читает старый снимок `maintenance=false` и фиксирует запись после включения `maintenance=true`.
- `submitForm` ([service.ts:331-339,432](../apps/api/src/requests/intake/service.ts#L331)) вызывает `offers.lock` (`(1) FOR SHARE`) до `legal_documents FOR UPDATE` (узел 3), а `offers.validateNewOffer` — **после** узла 3.
- В текущем коде `issueChannelLink` ([channel-link.ts:572-598](../apps/api/src/requests/intake/channel-link.ts#L572)) вызывает `savedChoice` → `ports.readiness` **дважды**: первый раз на строке `572` **до** узла (2) `pg_advisory_xact_lock_shared(p07_connection_lock_key(id))` (`:573`), что при `FOR SHARE` на `(5)+(6)` внутри `ports.readiness` создало бы инверсию `(5)+(6) → (2)` и дедлок `40P01` с `Suspend`/`Resume` и `SetChannelMaintenance`. **Обязательная правка в 06a (совместимая с существующими тестами):** в `ChannelLinkPorts` добавляется опциональный метод `peekChoiceConnection(client, input) => Promise<{ readonly connectionId: string } | undefined>`; на `:572` `savedChoice` вызывает `ports.peekChoiceConnection ?? ports.readiness` — реальная реализация 06a неблокирующе читает `(connection_id, provider)` из неизменяемых `channel_offer_catalog_entries` + `customer_channel_option_versions` (без `FOR SHARE` и без вызова `readiness`), а 5 существующих тестовых сьютов (`p05-intake-http`, `p07-channel-link-db`, `p07-client-files-access-db`, `p07-notify-route`, `p07-restore-db`) со стабом `ports.readiness` и пустым каталогом 040 продолжают работать без изменений. Единственный блокирующий вызов `ports.readiness` остаётся на `channel-link.ts:598` строго **после** узлов (2) `p07_connection_lock_key` SHARED, (3) `legal_documents` и (4) `requests`.
- `RequestOffers.validateNewOffer` и `ChannelLinkPorts.readiness` **запрещено** захватывать узел (1) `channel_offer_catalog_current` или узел (2) `p07_connection_lock_key`: они захватывают узлы (5) и (6) **двумя последовательными запросами** (`SELECT id, provider, environment, state FROM foundation.channel_connections WHERE id = $1 FOR SHARE`, затем `SELECT current_revision, maintenance FROM foundation.channel_connection_controls WHERE connection_id = $1 FOR SHARE`), чтобы порядок `(5) → (6)` не зависел от плана джойна планировщика PostgreSQL. Ни один писатель (5)+(6) (`Publish`, `SetChannelMaintenance`, `Suspend`/`Resume`, `Revise`) никогда не берёт узлы (3) `legal_documents` и (4) `requests` — граф строго ацикличен.

1. **Публикация.** (1) `channel_offer_catalog_current FOR UPDATE` → блокировка черновиков `draftIds` в `customer_channel_option_versions` (`SELECT ... WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE`, проверка `lifecycle = 'DRAFT'` и `expectedDraftVersions[id] === row_version`, исключая TOCTOU-гонку с `UpdateChannelOptionDraft` под `READ COMMITTED`) → (2) `pg_advisory_xact_lock_shared(p07_connection_lock_key(id))` по возрастанию для всех подключений включённых записей нового каталога → (5) `channel_connections FOR KEY SHARE` по возрастанию → (6) `channel_connection_controls FOR SHARE` по возрастанию. Проверка журнала идемпотентности (§4.2) → сверка `If-Match` каталога → для каждой новой или изменённой включённой версии `evaluateReadiness`; для перенесённых без изменений включённых записей — проверка `maintenance=false` (готовность фильтруется во время выдачи) → финализация черновиков (`WHERE id = $1 AND row_version = $2 AND lifecycle = 'DRAFT'`), вставка новой версии каталога (`revision+1`) → вставка записей в `channel_offer_catalog_entries` (пока новая версия ещё не стала текущей) → перенос `channel_offer_catalog_current` (`row_version+1`, запечатывающий состав версии, §5.0) → аудит и outbox-инвалидация. Любой отказ оставляет прежний каталог.
2. **Maintenance ON / OFF.** (1) `channel_offer_catalog_current FOR UPDATE` → (2) **исключительный** `pg_advisory_xact_lock(p07_connection_lock_key(id))` → (5) `channel_connections FOR KEY SHARE` → (6) `channel_connection_controls FOR UPDATE`. Проверка журнала идемпотентности → сверка `If-Match`. Для `ON`: если в **текущем опубликованном** каталоге есть включённая запись с этим подключением — `CHANNEL_MAINTENANCE_CONFLICT`; черновик не учитывается. Иначе `maintenance=true`, `maintenance_reason=reason`, `row_version+1`, аудит. Для `OFF`: `maintenance=false`, `maintenance_reason=NULL`, `row_version+1`, канал остаётся скрытым до отдельной публикации; поскольку `foundation.outbox_events` (`20261120000100..300`) не имеет колонки `connection_id`, а `withLease` берёт `outbox_events FOR UPDATE → (2) SHARED`, `SetChannelMaintenance(OFF)` (под `(2) EXCLUSIVE`) ускоряет **только свободные от lease** отложенные `PENDING`-строки уведомлений (`WITH deferred AS (SELECT id FROM foundation.outbox_events WHERE status = 'PENDING' AND lease_owner IS NULL AND next_attempt_at > clock_timestamp() AND event_type = ANY($1::text[]) FOR UPDATE SKIP LOCKED) UPDATE foundation.outbox_events e SET next_attempt_at = clock_timestamp() FROM deferred d WHERE e.id = d.id`), где `$1` — **строго 8 типов отправки** (`REQUEST_EFFECT_RECORDED`, `REQUEST_READY_FOR_ASSIGNMENT`, `REQUEST_CALLBACK_INTENT`, `P07_NOTIFICATION_RESERVE`, `P07_CLIENT_MESSAGE`, `P07_INQUIRY_REPLY`, `P07_NOTIFICATION_COPY`, `P07_MEMBERSHIP_REMOVED_NOTICE` из `handler.ts:52-56,2401-2429`), **исключая `'P07_NOTIFICATION_RECONCILE'`** (`handler.ts:138-150,2395`, т.к. его `next_attempt_at = clock_timestamp() + reconcileDelayMs` хранит обязательный барьер защиты от двойной отправки `reconcileDelayMs >= leaseMs + sendTimeoutMs` по `P07-05-CONTRACT.md §4.4`), что исключает инверсию блокировок с `withLease`, а worker при следующей попытке перепроверяет сроки актуальности, права и `maintenance = false` (P07-05).
3. **Guard последнего варианта.** В production (композиция R) публикация, после которой нет ни одной включённой записи, допустима только при включённом и принятом профиле callback-only (Q24); иначе `CHANNEL_LAST_OFFER_GUARD`. В композиции T guard не применяется. Аварийная остановка guard не проверяет.
4. **Аварийная остановка и возобновление (`Suspend`/`Resume`).** (2) Исключительный `pg_advisory_xact_lock(p07_connection_lock_key(id))` → (5) `SELECT state FROM foundation.channel_connections WHERE id = $1 FOR NO KEY UPDATE` → (6) `SELECT row_version, maintenance FROM foundation.channel_connection_controls WHERE connection_id = $1 FOR UPDATE` → **проверка журнала идемпотентности** (ранний возврат `replayed: true` без изменения `state`, чтобы повтор `Suspend` после `Resume` не приостановил активное подключение!) → **сверка `If-Match`** (`412` без изменений) → `UPDATE channel_connections SET state` → `UPDATE channel_connection_controls SET row_version = row_version + 1, updated_by, updated_at` → запись в журнал, аудит и attention. Узлы (1), (3), (4) не берутся. Каталог не меняется, снимки и согласия не переписываются, заглушка может быть закрыта.
5. **Смена конфигурации (`ReviseChannelConnectionConfiguration`).** (2) `p07_connection_lock_key` SHARED → (5) `channel_connections FOR KEY SHARE` → (6) `channel_connection_controls FOR UPDATE` → проверка журнала идемпотентности → сверка `If-Match` → вставка `channel_connection_revisions` (FK на `(5)` уже покрыт `FOR KEY SHARE`) → перевод незавершённых `check_runs` (`OBSOLETE`) и `live_acceptance_runs` (`ABORTED`) → `UPDATE channel_connection_controls SET current_revision, row_version = row_version + 1` → аудит.
6. **Доступность для клиентских операций (единый барьер на всех гейтах, включая P07-04/P07-05).** Порт `ChannelAvailability.read(client, connectionId) → 'OPEN' | 'MAINTENANCE' | 'SUSPENDED'` читает `channel_connections` + `LEFT JOIN channel_connection_controls` под `(2) SHARED` (приоритет: неизвестный `connectionId` или `state='SUSPENDED'` → `'SUSPENDED'`, иначе при `coalesce(ctl.maintenance, false) = true` → `'MAINTENANCE'`, иначе `'OPEN'`; отсутствие строки управления трактуется как `maintenance=false` для старых fixtures). Поскольку `SetChannelMaintenance` и `Suspend`/`Resume` берут `(2) EXCLUSIVE`, все клиентские операции, удерживающие `(2) SHARED`, строго сериализуются с переходом в `maintenance` и остановкой. В 06a условие `ctl.maintenance = false` (или `coalesce(ctl.maintenance, false) = false` для `LEFT JOIN` без `FOR SHARE`) добавляется во **все** гейты допуска подключения:
   - P07-01 приём и чтение (под `(2) SHARED`): [channel.ts:88-96,108-117](../apps/api/src/requests/intake/channel.ts#L88) (`lockConnection` → `CHANNEL_NOT_READY`, `lockReadingConnection` → `NOT_FOUND`);
   - P07-02/03 привязка (под `(2) SHARED`, полная матрица кодов отказа — §4.6): [channel-link.ts:576,980,1100](../apps/api/src/requests/intake/channel-link.ts#L576), [continuation.ts:140-144,942,1224,1489](../apps/api/src/requests/identity/continuation.ts#L140);
   - P07-04 авторизация читателя/автора и приглашений (под `(2) SHARED`): [history/access/authorize.ts:91-109,111-143,514-517](../apps/api/src/history/access/authorize.ts#L91), включая `peekReaderIdentity` (`:101`, закрывает `admitClientFileRead` в [files/client-files/access.ts:433](../apps/api/src/files/client-files/access.ts#L433), чтобы при `maintenance = true` возвращался нейтральный `404 NOT_FOUND`, а не утекал `409 STALE_CLAIM`, и `getNotificationSettings` в [notifications/settings.ts:85-112](../apps/api/src/notifications/settings.ts#L85), куда добавляется `(2) SHARED` по `connectionId`), а также `preBound` ветвление в [history/invitations/service.ts:978,1298,1676](../apps/api/src/history/invitations/service.ts#L978) (`previewInvitation`, `acceptInvitation`, `declineInvitation`: `LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id` + `AND coalesce(ctl.maintenance, false) = false`, чтобы при `maintenance = true` не раскрывалось наличие привязки);
   - P07-05 входящие операции уведомлений и задач (под `(2) SHARED`): [notifications/number-prompts.ts:223,334](../apps/api/src/notifications/number-prompts.ts#L223) (`evaluateNumberPrompt`, `readCurrentNumberPrompt`, `confirmNumberPrompt`, `dismissNumberPrompt`; на `:334` уже держится `(2) SHARED` через `:406,603`, добавляется `ctl.maintenance = false` и `gate.assertScopeResolved('BINDING')`), [notifications/settings.ts:144](../apps/api/src/notifications/settings.ts#L144) (`setReserveNotifications`, под существующим `(2) SHARED` на `:133` добавляется `ctl.maintenance = false`, чтобы и `enabled: false` отклонялся во время `maintenance`), [contact-tasks/tasks.ts:369](../apps/api/src/contact-tasks/tasks.ts#L369) (`createGeneralInquiry`, `requestCallback`, `withdrawContactTask`, `GET contact-tasks/open`, `GET callback-context` — под `(2) SHARED` + `ctl.maintenance = false`);
   - Внутритранзакционные выборки активных привязок/получателей/файлов по произвольным подключениям — [history/access/authorize.ts:78,187,418,439,622,748](../apps/api/src/history/access/authorize.ts#L78) (`ACTIVE_BINDING_CROSS_BASIS_SQL`, `active_bindings` `:418`), [history/store.ts:165](../apps/api/src/requests/history/store.ts#L165) (`ACTIVE_BINDINGS_SQL`), [history/groups/service.ts:246,284,294,302,309,525-534](../apps/api/src/history/groups/service.ts#L284) (включая прямые `JOIN channel_connections` `:294` и `:529`), [history/projection/history.ts:296](../apps/api/src/history/projection/history.ts#L296) (`readGroupHistory`), [notifications/settings.ts:60](../apps/api/src/notifications/settings.ts#L60) (`listMessengersWithCommunicationRight` — подсчёт `available >= 2` для `getNotificationSettings`/`setReserveNotifications`), и [files/client-files/lifecycle.ts:621-732](../apps/api/src/files/client-files/lifecycle.ts#L621) (`processAndPublishClientFile`, 04c: единый запрос `:621-713` **разбивается** на 3 шага: `(4) requests FOR UPDATE OF r` (`:713`) + сбор отсортированных `connection_id` загрузившего и владельца → `(5) FOR SHARE` → `(6) FOR SHARE` → проверка `binding_ok` `:635-642` / `uploader_cross_ok` `:643-672` с `LEFT JOIN ... coalesce(ctl.maintenance, false) = false` и `evaluateOwnerGroupBasis` `:727-732`): все они **не** берут `(2) SHARED` после `lockReaderContext`/`lockReadingBinding`; поскольку блокировки `(5) SELECT id FROM foundation.channel_connections WHERE id = ANY($1) ORDER BY id FOR SHARE` и `(6) SELECT connection_id FROM foundation.channel_connection_controls WHERE connection_id = ANY($1) ORDER BY connection_id FOR SHARE` выполняются двумя отдельными последовательными запросами (без `FOR SHARE` на самом join), сами выборки CTE/запросов безопасно используют **`LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id` + `AND coalesce(ctl.maintenance, false) = false`** (без ошибки PostgreSQL `0A000` и в полном соответствии с правилом совместимости legacy-фикстур без строки `controls` выше);
   - Pre-tx предварительный отсев ([history/access/settings.ts:85-92](../apps/api/src/history/access/settings.ts#L85), [files/client-files/detach.ts:65-70](../apps/api/src/files/client-files/detach.ts#L65)): добавляет `coalesce(ctl.maintenance, false) = false`, а авторитативная сериализованная проверка выполняется внутри транзакции через `authorize.ts` под `(2) SHARED`.
7. **Нетерминальная пауза исходящей очереди P07-05 при `maintenance = true` (M2):**
   - В [outbox-store.ts:16,72,89-93](../apps/api/src/infrastructure/outbox/outbox-store.ts#L16) тип `LeaseFinish` расширяется до `'KEEP' | 'COMPLETE' | 'RETRY' | 'DEFER'` (опциональный `deferDelayMs`, по умолчанию `60_000` мс): поскольку `OutboxStore.claim()` (`:72`) уже увеличивает `attempt_count` на `1` до `withLease()`, исход `'DEFER'` выполняет fenced-запрос `DEFER_SQL` (`WHERE id=$1 AND status='PENDING' AND lease_owner=$2 AND lease_generation=$3 AND lease_expires_at > clock_timestamp()`), который устанавливает `status = 'PENDING'`, `attempt_count = GREATEST(0, attempt_count - 1)` (откатывая инкремент `claim()`, чтобы не тратить `OUTBOX_MAX_ATTEMPTS = 3`), `next_attempt_at = clock_timestamp() + ($4::int * interval '1 millisecond')`, `lease_owner = NULL`, `lease_expires_at = NULL`, не трогая `last_error_code` (`outbox_events_last_error_code_check` в `20261120000300`), без записи терминального `FAILED`/`PRECHECK` в `notification_attempts` и без запуска резерва.
   - В [notifications/routing.ts:296,318,335-350,373,420-427](../apps/api/src/notifications/routing.ts#L296) и [notifications/handler.ts:920-929,988-1000,1094,1434,1639-1643,1929](../apps/api/src/notifications/handler.ts#L920) (в фазе A под `(2) SHARED`): `selectPrimaryEndpoint` (`routing.ts:296,318`) и `listMessengersWithCommunicationRight` (`routing.ts:373`, **не** отфильтровывая `ctl.maintenance = true` в SQL) делают `LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id` и пробрасывают `connectionMaintenance: boolean` (`coalesce(ctl.maintenance, false)`) в `SelectedEndpoint` / `MessengerEndpoint`. `checkPrimaryCommunicationRight` (`routing.ts:335-350`) при `connectionState === 'ACTIVE' && connectionMaintenance === true` возвращает `'CHANNEL_MAINTENANCE'`, что переводит основной обработчик / `handleClientMessagePhaseA` в `{ finish: 'DEFER' }`; `selectReserveCandidate` (`routing.ts:420-427`) среди мессенджеров с `ep.provider !== input.excludedProvider` выбирает первого с `!ep.connectionMaintenance`, а если такие кандидаты есть, но все в `maintenance`, возвращает `{ ok: false, reason: 'CHANNEL_MAINTENANCE' }`, что в `handler.ts:921-929` (первый проход при `!reserveAttempt` **до** `:928 return COMPLETE`) и в `handler.ts:988-1000` возвращает `{ finish: 'DEFER' }` (вместо молчаливого `COMPLETE`/`EXPANDED` или терминального `FAILED / CHANNEL_NOT_READY`); `handleGroupCopyPhaseA` (`handler.ts:1639-1643`) выбирает `best = messengers.find((ep) => !ep.connectionMaintenance)` и при `!best && messengers.length > 0` возвращает `{ finish: 'DEFER' }` (а не `settleExistingOrSkip('CHANNEL_NOT_READY')`); `handleReconcilePhaseA` (`:1094`), `handleInquiryReplyPhaseA` (`:1434`) и `handleMembershipNoticePhaseA` (`:1929`) при `cc.state === 'ACTIVE' && coalesce(ctl.maintenance, false) === true` возвращают `{ finish: 'DEFER' }`. Если `channel_connections.state = 'SUSPENDED'`, поведение остаётся терминальным по контракту P07-05.
   - Исторические чтения метаданных провайдера (`history/invitations/service.ts:941,1046,1222,1623`, `link-confirmation.ts:179`, `card/store.ts:70`, `authorize.ts:425`, чтение `excludedProvider` уже упавшего primary/origin в `handler.ts:881,894` (`handleReservePhaseA`), прочие исторические чтения метаданных в `handler.ts` и триггер 038) не фильтруют по `state='ACTIVE'` / `maintenance = false` и не затрагиваются (Ж2: история сохраняется; резервный failover при `maintenance` на уже упавшем primary не ломается). Адаптер по значению `MAINTENANCE` выдаёт заглушку (P07-TG/VK/MAX), по `SUSPENDED` — по своей политике.
8. **Продолжение waiting bind и аудит.** A-off действует только на новые заявки; на всех шагах `issue → claim → confirm` действует матрица §4.6. Каждая команда пишет аудит с актором, причину, временем UTC, старыми и новыми идентификаторами версий и областью без секретов и ПД.

**Release-профиль callback-only.** Профиль выбирается явно. В нём отдельный серверный допуск включает совместимый путь P05 `CreateCallback` (`POST /public/callback-requests`) в composition R. Интерфейс требует явного выбора и телефонного согласия клиента. Приёмка до выпуска подтверждает путь от веб-запроса через реальные правила доступа и защиты до обработки в уполномоченной очереди менеджера. Проверяется отказ без согласия и запрет публичного вызова при выключенном допуске. Тестовая composition T сохраняет oracle и replay прежних заявок. Пустой каталог при сбое не меняет профиль и не включает callback. Это ворота выпуска (P08B), а не часть кода 06a.

### 4.5. Настройки каналов (D90, D91, D95)

Одна immutable версия настроек на изменение, текущая — по singleton-указателю (DDL §5.0). Миграция создаёт версию 1 со значениями по умолчанию.

| Поле | Диапазон | По умолчанию | Где применяется |
|---|---|---|---|
| `inactivity_months` | 1–60 целых | 6 | следующее автоматическое решение Б3 (`decideContinuation`): `ContinuationPorts.activityPolicy` ([continuation.ts:652](../apps/api/src/requests/identity/continuation.ts#L652)) и все связанные интерфейсы портов (`ContinuationApiPorts` [identity/api.ts:62](../apps/api/src/requests/identity/api.ts#L62), `ClientHistoryHttpDeps` [client-routes.ts:179](../apps/api/src/history/http/client-routes.ts#L179), `ClientFilesServicePorts` [files/client-files/types.ts:83](../apps/api/src/files/client-files/types.ts#L83), `ChannelSubmitPorts` [channel.ts:546,552](../apps/api/src/requests/intake/channel.ts#L546), `ChannelLinkPorts` [channel-link.ts:302](../apps/api/src/requests/intake/channel-link.ts#L302), `PreliminaryPorts` [preliminary.ts:134](../apps/api/src/requests/intake/preliminary.ts#L134), `InvitationServicePorts` [invitations/service.ts:55](../apps/api/src/history/invitations/service.ts#L55), `RequestIntakeConfig` [intake/service.ts:108](../apps/api/src/requests/intake/service.ts#L108)) расширяются до `(client: PoolClient) => ActivityPolicy \| Promise<ActivityPolicy>` с fallback на `DEFAULT_ACTIVITY_POLICY` до миграции 040; все шесть вызывающих модулей (`channel.ts`, `channel-link.ts`, `preliminary.ts`, `invitations/service.ts`, `files/client-files/draft.ts`, `intake/service.ts`) читают текущую версию в той же транзакции (`revision = 'policy:' + row.revision`). Окно Б3.1 «шесть месяцев от регистрации нового аккаунта» ([link-confirmation.ts:270](../apps/api/src/requests/identity/link-confirmation.ts#L270)) — отдельное правило владельца и этой настройкой **не** меняется |
| `proof_ttl_minutes` | 5–60 | 15 | **точка применения — `ProofAdmissionService.admitForEvent(client, { connectionId, externalEventId, issuedAt, receivedAt? })`** (порт `ProofAdmissionPort`, вводится в 06a): при отсутствии `receivedAt` берёт `clock_timestamp()` БД; читает `proof_ttl_minutes` и `version_id`/`revision` из `ChannelPolicy.current(client)` (fallback — `P07_PROOF_TTL_SECONDS`/15 мин. до 040), вычисляет `validUntil = issuedAt + proof_ttl_minutes`, `fresh = (issuedAt <= receivedAt && receivedAt <= validUntil)`, сохраняет строку через `INSERT INTO foundation.channel_proof_admission_records ... ON CONFLICT (connection_id, external_event_id) DO NOTHING` + последующий `SELECT`, и возвращает обёртку `{ admission: P07ProofAdmission, admissionRecordId: string, policyRevision, policyVersionId }` (не расширяя закрытый `P07ProofAdmission` в [p07.ts:115-119](../packages/p03-contracts/src/p07.ts#L115), который передаётся домену `channel.ts:197-208`). **Повтор (replay)** того же `(connection_id, external_event_id)` читает сохранённую строку, сверяет `row.proof_issued_at` и `issuedAt` как `timestamptz`-моменты (UTC epoch ms, а не сырые строки; при расхождении → `CHANNEL_PROOF_REQUIRED`) и возвращает прежний вердикт и `policyRevision` без пересчёта по новой политике и без сверки с текущими часами (согласовано с [P07-ADAPTER-CONTRACT.md §5.1](P07-ADAPTER-CONTRACT.md#51-миграция-044-20261208000100_p07_channel_adapter_runtime)). Синтетический клиентский HTTP-транспорт [client-routes.ts:570,572,596,614,758,1028,1037](../apps/api/src/history/http/client-routes.ts#L570) (через helper `admitProofIfEventPresent` на [:475-503](../apps/api/src/history/http/client-routes.ts#L475-L503), например вызов `admitProofIfEventPresent` на `:572` сразу после `decodeP07ChannelProof` на `:570`) в 06a/06c вызывает `ProofAdmissionService.admitForEvent` на входе после `decodeP07ChannelProof`; адаптеры после 043 вызывают тот же сервис на шаге 4 (приём в `channel_inbox` до ACK) |
| `callback_daily_limit` | 1–20 целых | 3 | лимит запросов обратного звонка на идентичность за скользящие 24 часа (D85/D95): `ContactTaskPolicyPort` ([tasks.ts:76](../apps/api/src/contact-tasks/tasks.ts#L76)) расширяется до `(client: PoolClient) => ContactTaskPolicy \| Promise<ContactTaskPolicy>` (с fallback на `DEFAULT_CONTACT_TASK_POLICY` до 040), а вызов на `tasks.ts:630` переносится внутрь `runTx` (`:230-283`) [P07-05b](P07-05-CONTRACT.md#5-переписка-обращения-и-обратный-звонок-05b) |
| `ctech_ttl_hours` | 1–168 | 24 | срок новой строки C-tech; планировщик создаёт новый запуск, когда до истечения последнего `PASS` остаётся меньше 2 часов или его нет |
| `clive_ttl_days` | 1–365 | 90 | срок новой строки C-live |
| `d_ttl_days` | 1–730 | 365 | срок новой строки D |

Правила: изменение — команда `UpdateChannelPolicy` с причиной, `If-Match` и аудитом (старые и новые значения); новое значение действует только для последующих решений и записей, ранее выданные права, вердикты и `valid_until` не пересчитываются; `ChannelPolicy.current(client)` читает `(7) channel_policy_current` + `channel_policy_versions` обычным MVCC `SELECT` без блокировки строк.

### 4.6. Рабочие `RequestOffers`, `ChannelLinkPorts.readiness` и матрица `issue → claim → confirm`

06a поставляет две реализации поверх каталога и `evaluateReadiness` (§4.3) и доводит проверки начатой привязки до всех трёх шагов:

1. **[`RequestOffers`](../apps/api/src/requests/intake/basis.ts#L105)** (сейчас только тестовый fixture; композиция закрывает выбор `CHANNEL_NOT_READY`):
   - `lock(client)` (вызывается в `submitForm` до `legal_documents FOR UPDATE`) — `SELECT … FROM foundation.channel_offer_catalog_current FOR SHARE` (узел 1 DAG).
   - `validateNewOffer(client, choice)` (вызывается после `legal_documents FOR UPDATE`) — **не** берёт узлы (1) и (2). Проверяет, что `choice.catalogVersionId` совпадает с текущим каталогом (иначе `CHANNEL_OPTIONS_CHANGED`), запись `(catalogVersionId, optionVersionId)` существует с тем же `provider` и `purpose`, `offer_enabled=true` (иначе `CHANNEL_OFFER_DISABLED`), блокирует `(5) channel_connections FOR SHARE` и затем `(6) channel_connection_controls FOR SHARE` двумя последовательными запросами и выполняет `evaluateReadiness` (иначе `CHANNEL_NOT_READY`). Возвращает `basisId` = `option_version_id` записи каталога и `validUntil` = минимальный `valid_until` по §4.3.
   - `request_channel_choices` (P05) не меняется, чтобы не менять отпечаток схемы P05; принадлежность доказывается проверкой порта под блокировкой указателя и неизменяемостью записей (запечатанных guard-триггером 042, §5.0).
2. **[`ChannelLinkPorts.readiness`](../apps/api/src/requests/intake/channel-link.ts#L335)** (проверка сохранённого выбора для `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK`):
   - **Не** берёт узлы (1) и (2) и **не** требует, чтобы `catalogVersionId` оставался текущим (A-off не ломает начатую привязку).
   - Проверяет существование неизменяемой пары `(catalogVersionId, optionVersionId)` с `provider` в `channel_offer_catalog_entries` + `customer_channel_option_versions` (`lifecycle='FINALIZED'`, `offer_enabled=true`, `option_version_id = readinessBasisId`), блокирует `(5) channel_connections FOR SHARE` и затем `(6) channel_connection_controls FOR SHARE` двумя последовательными запросами и выполняет `evaluateReadiness` (B, C-tech, C-live, D). Возвращает `{ connectionId }` либо `undefined`.
   - **Обязательное расширение 06a в `channel-link.ts`:**
     - в `claimChannelLink` ([channel-link.ts:980-1033](../apps/api/src/requests/intake/channel-link.ts#L980)): после захвата `(2) p07_connection_lock_key_shared`, проверки `provider`/`environment`, `lockNumber`, `lockClaimEndpoint`, `lockLink` и `effectiveState` сначала выполняется проверка повтора `findLinkOperation` (`:1025-1031`), и только для нового (не-replay) выполнения проверяются `state = 'ACTIVE' AND NOT maintenance` (при нарушении → `404 NOT_FOUND`) и вызывается `savedChoice` → `ports.readiness` (между `:1031` и `:1033`, с загрузкой `readiness_basis_id` из `request_channel_choices` по `row.request_id` и проверкой `resolved.connectionId === row.connection_id`, при нарушении → `409 CHANNEL_NOT_READY`);
     - в `confirmChannelLink` ([channel-link.ts:1414-1502](../apps/api/src/requests/intake/channel-link.ts#L1414)): для нового (не-replay) выполнения после `(4) requests FOR UPDATE` и `lockLink`, до записи эффектов на `:1500`, вызывается `savedChoice` → `ports.readiness` (загружая `readiness_basis_id` из `request_channel_choices` по `row.request_id` и сверяя `resolved.connectionId === row.connection_id`, при нарушении → `409 CHANNEL_NOT_READY`).

**Матрица проверок и кодов отказа начатой привязки (`issue → claim → confirm`):**

| Условие | `issueChannelLink` (F) | `claimChannelLink` (бот `C`) | `confirmChannelLink` (F) |
|---|---|---|---|
| **A-off** (канал скрыт в новом каталоге) | **разрешено** (проверяется сохранённый снимок, не текущий каталог) | **разрешено** | **разрешено** |
| **Истёк / отозван / `FAIL` C-tech, C-live или D** | `409 CHANNEL_NOT_READY` (`ports.readiness` на `:598`) | `409 CHANNEL_NOT_READY` (`savedChoice → ports.readiness` после `findLinkOperation`, `:1025-1033`) | `409 CHANNEL_NOT_READY` (`savedChoice → ports.readiness` до `:1500`) |
| **`maintenance = true`** | `409 CHANNEL_NOT_READY` (под `(2) SHARED` и в `readiness`) | **`404 NOT_FOUND`** (после `findLinkOperation`, сохраняет семантику `lockClaimConnection` [channel-link.ts:1094-1106](../apps/api/src/requests/intake/channel-link.ts#L1094), как при `SUSPENDED`) | `409 CHANNEL_NOT_READY` (`decideContinuation → lockConnection` под `(2) SHARED`) |
| **`channel_connections.state = 'SUSPENDED'`** | `409 CHANNEL_NOT_READY` | **`404 NOT_FOUND`** (после `findLinkOperation`) | `409 CHANNEL_NOT_READY` |
| **Не пройдена фаза E (`ports.permits`)** | не проверяется (E до контакта ещё нет) | не проверяется (проверяется свежесть `proof` и `number`) | `409 CHANNEL_NOT_READY` (`ports.permits` на `:1500` и `:1551`) |
| **Повтор уже закоммиченного шага (idempotent replay)** | возвращает сохранённый challenge после проверки F-базиса, независимо от A-off / evidence / maintenance | `findLinkOperation` (`:1025-1031`) до проверок `ACTIVE`/`maintenance`/`readiness` возвращает сохранённый результат claim, независимо от A-off / evidence / maintenance / SUSPENDED | возвращает сохранённый результат confirm после проверки F-базиса, независимо от A-off / evidence / maintenance |

3. **Регистрация в композиции:** T — с синтетической средой (`SYNTHETIC`); R — только при включённом допуске P07 и среде `LIVE`. Публичный `GET /public/customer-channels` (API §11.7) использует ту же `evaluateReadiness`; маршрут в R открывается вместе с первым принятым live-адаптером, в 06a проверяется в T.

---

## 5. DDL (06a)

Миграции добавочные, только новые таблицы, каталожные права `channels.*` и колоночные гранты на существующую `channel_connections`:

| № | Физический каталог (после 039) | Содержание |
|---|---|---|
| **040** | `20261206000100_p07_channel_admin_catalog` | Конфигурация, публикация и политика приёма (11 таблиц): `channel_connection_revisions`, `channel_connection_controls` (+ backfill), `customer_channel_options` (+ сидирование `TG`/`VK`/`MAX`), `customer_channel_option_versions` (+ `single_draft` уникальный индекс), `channel_offer_catalog_versions`, `channel_offer_catalog_entries`, `channel_offer_catalog_current` (+ начальный пустой каталог), `channel_policy_versions`, `channel_policy_current` (+ версия 1 по умолчанию D90/D91/D95), `channel_admin_command_results` (+ `target_ref`), `channel_proof_admission_records` |
| **041** | `20261206000200_p07_channel_evidence` | Evidence (5 таблиц): `channel_capability_evidence` → `channel_check_runs` → `channel_readiness_checks` → `channel_live_acceptance_runs` → `channel_live_acceptances` |
| **042** | `20261206000300_p07_channel_admin_acl` | Append-only и guard-триггеры (включая запрет вставки в опубликованный каталог `channel_offer_catalog_entries`), составные FK принадлежности, каталожные записи и сидирование прав `channels.*` для `SYSTEM ADMIN` (под `READ COMMITTED` + `fixlevelup:admin-invariant` lock) + `channel_role_permissions_admin_only_guard`, **поколоночный** ACL всех 16 таблиц 040–041, колоночные гранты `channel_connections` и DO-проверка `has_table_privilege = false` (17 таблиц, включая `MAINTAIN`) |

Имена и стиль согласованы с ядром §1–§3 и с действующими миграциями. `protocol_ref` во всех таблицах — `varchar(64)`, непустой.

### 5.0. Конфигурация, каталог, настройки (040)

```sql
-- 040: immutable версия конфигурации подключения. Секретов нет: только ссылка и digest.
CREATE TABLE foundation.channel_connection_revisions (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    revision               bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    secret_ref             varchar(160) NOT NULL,
    configuration_digest   varchar(64) NOT NULL,
    reason                 text NOT NULL,
    created_by             uuid NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connection_revisions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_revisions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_revisions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_connection_revisions_credential_check CHECK (btrim(credential_key_version) <> ''),
    CONSTRAINT channel_connection_revisions_protocol_check CHECK (btrim(protocol_ref) <> ''),
    CONSTRAINT channel_connection_revisions_secret_check CHECK (secret_ref ~ '^[a-z0-9][a-z0-9._:/-]{2,159}$'),
    CONSTRAINT channel_connection_revisions_digest_check CHECK (configuration_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_connection_revisions_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_connection_revisions_number_key UNIQUE (connection_id, revision),
    -- Цель составных FK запусков и результатов (§5.3): версия = конфигурация + ключ + протокол.
    CONSTRAINT channel_connection_revisions_version_key
        UNIQUE (connection_id, revision, credential_key_version, protocol_ref)
);

-- 040: управляемое состояние подключения: текущая версия и maintenance.
-- channel_connections (P07-01) не меняется; state ACTIVE/SUSPENDED остаётся там.
CREATE TABLE foundation.channel_connection_controls (
    connection_id          uuid PRIMARY KEY,
    current_revision       bigint,
    maintenance            boolean NOT NULL DEFAULT false,
    maintenance_reason     text,
    row_version            bigint NOT NULL DEFAULT 1,
    updated_by             uuid,
    updated_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connection_controls_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_revision_fkey FOREIGN KEY (connection_id, current_revision)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_actor_fkey FOREIGN KEY (updated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_connection_controls_reason_check CHECK (
        (NOT maintenance AND maintenance_reason IS NULL)
        OR (maintenance AND maintenance_reason IS NOT NULL AND maintenance_reason ~ '[^[:space:]]')),
    CONSTRAINT channel_connection_controls_row_version_check CHECK (row_version > 0)
);
-- Backfill: каждое существующее подключение получает строку без текущей версии.
INSERT INTO foundation.channel_connection_controls(connection_id)
    SELECT id FROM foundation.channel_connections ON CONFLICT DO NOTHING;

CREATE TABLE foundation.customer_channel_options (
    id         uuid PRIMARY KEY,
    provider   varchar(8) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT customer_channel_options_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT customer_channel_options_provider_key UNIQUE (provider),
    CONSTRAINT customer_channel_options_identity_key UNIQUE (id, provider)
);
-- Сидирование всех трёх провайдеров (детерминированные UUID в 040 обязаны соответствовать RFC 4122/9562: ниббл версии [1-8] и варианта [89ab], например ...-4000-8000-...; N01/API.md).
INSERT INTO foundation.customer_channel_options(id, provider) VALUES
    (:option_tg_id, 'TG'),
    (:option_vk_id, 'VK'),
    (:option_max_id, 'MAX')
ON CONFLICT (provider) DO NOTHING;

CREATE TABLE foundation.customer_channel_option_versions (
    id             uuid PRIMARY KEY,
    option_id      uuid NOT NULL,
    provider       varchar(8) NOT NULL,
    revision       bigint NOT NULL,
    lifecycle      varchar(16) NOT NULL DEFAULT 'DRAFT',
    offer_enabled  boolean NOT NULL,
    connection_id  uuid,
    purpose_bundle varchar(32) NOT NULL DEFAULT 'REQUEST_CONFIRMATION',
    display_label  varchar(80) NOT NULL,
    display_order  smallint NOT NULL,
    admin_reason   text NOT NULL,
    created_by     uuid NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    finalized_at   timestamptz,
    row_version    bigint NOT NULL DEFAULT 1,
    CONSTRAINT customer_channel_option_versions_option_fkey FOREIGN KEY (option_id, provider)
        REFERENCES foundation.customer_channel_options(id, provider) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT customer_channel_option_versions_revision_check CHECK (revision > 0),
    CONSTRAINT customer_channel_option_versions_lifecycle_check CHECK (lifecycle IN ('DRAFT','FINALIZED')),
    CONSTRAINT customer_channel_option_versions_purpose_check CHECK (purpose_bundle = 'REQUEST_CONFIRMATION'),
    CONSTRAINT customer_channel_option_versions_label_check CHECK (btrim(display_label) <> ''),
    CONSTRAINT customer_channel_option_versions_order_check CHECK (display_order BETWEEN 0 AND 99),
    CONSTRAINT customer_channel_option_versions_reason_check CHECK (admin_reason ~ '[^[:space:]]'),
    CONSTRAINT customer_channel_option_versions_finalized_check CHECK (
        (lifecycle = 'FINALIZED') = (finalized_at IS NOT NULL)),
    -- Включённая финальная версия обязана указывать подключение; черновик — нет.
    CONSTRAINT customer_channel_option_versions_enabled_check CHECK (
        lifecycle = 'DRAFT' OR NOT offer_enabled OR connection_id IS NOT NULL),
    CONSTRAINT customer_channel_option_versions_row_version_check CHECK (row_version > 0),
    CONSTRAINT customer_channel_option_versions_number_key UNIQUE (option_id, revision),
    CONSTRAINT customer_channel_option_versions_identity_key UNIQUE (id, option_id, provider)
);
-- Не более одного активного черновика на провайдера (предотвращает неудаляемые осиротевшие DRAFT).
CREATE UNIQUE INDEX customer_channel_option_versions_single_draft_key
    ON foundation.customer_channel_option_versions(option_id) WHERE lifecycle = 'DRAFT';

CREATE TABLE foundation.channel_offer_catalog_versions (
    id          uuid PRIMARY KEY,
    revision    bigint NOT NULL,
    previous_id uuid,
    reason      text NOT NULL,
    created_by  uuid,
    created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_offer_catalog_versions_previous_fkey FOREIGN KEY (previous_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_versions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_offer_catalog_versions_revision_key UNIQUE (revision),
    CONSTRAINT channel_offer_catalog_versions_previous_key UNIQUE (previous_id),
    CONSTRAINT channel_offer_catalog_versions_reason_check CHECK (reason ~ '[^[:space:]]'),
    -- Без автора только начальная системная версия миграции.
    CONSTRAINT channel_offer_catalog_versions_author_check CHECK (
        created_by IS NOT NULL OR (revision = 1 AND previous_id IS NULL))
);

CREATE TABLE foundation.channel_offer_catalog_entries (
    catalog_id        uuid NOT NULL,
    option_version_id uuid NOT NULL,
    option_id         uuid NOT NULL,
    provider          varchar(8) NOT NULL,
    CONSTRAINT channel_offer_catalog_entries_pkey PRIMARY KEY (catalog_id, option_version_id),
    CONSTRAINT channel_offer_catalog_entries_provider_key UNIQUE (catalog_id, provider),
    CONSTRAINT channel_offer_catalog_entries_catalog_fkey FOREIGN KEY (catalog_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_entries_version_fkey FOREIGN KEY (option_version_id, option_id, provider)
        REFERENCES foundation.customer_channel_option_versions(id, option_id, provider)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE foundation.channel_offer_catalog_current (
    singleton   boolean PRIMARY KEY DEFAULT true,
    catalog_id  uuid NOT NULL,
    row_version bigint NOT NULL DEFAULT 1,
    updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_offer_catalog_current_singleton_check CHECK (singleton),
    CONSTRAINT channel_offer_catalog_current_catalog_fkey FOREIGN KEY (catalog_id)
        REFERENCES foundation.channel_offer_catalog_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_offer_catalog_current_row_version_check CHECK (row_version > 0)
);

CREATE TABLE foundation.channel_policy_versions (
    id                   uuid PRIMARY KEY,
    revision             bigint NOT NULL,
    inactivity_months    smallint NOT NULL,
    proof_ttl_minutes    smallint NOT NULL,
    callback_daily_limit smallint NOT NULL,
    ctech_ttl_hours      smallint NOT NULL,
    clive_ttl_days       smallint NOT NULL,
    d_ttl_days           smallint NOT NULL,
    reason               text NOT NULL,
    created_by           uuid,
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_policy_versions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_policy_versions_revision_key UNIQUE (revision),
    CONSTRAINT channel_policy_versions_identity_key UNIQUE (id, revision),
    CONSTRAINT channel_policy_versions_revision_check CHECK (revision > 0),
    CONSTRAINT channel_policy_versions_inactivity_check CHECK (inactivity_months BETWEEN 1 AND 60),
    CONSTRAINT channel_policy_versions_proof_check CHECK (proof_ttl_minutes BETWEEN 5 AND 60),
    CONSTRAINT channel_policy_versions_callback_check CHECK (callback_daily_limit BETWEEN 1 AND 20),
    CONSTRAINT channel_policy_versions_ctech_check CHECK (ctech_ttl_hours BETWEEN 1 AND 168),
    CONSTRAINT channel_policy_versions_clive_check CHECK (clive_ttl_days BETWEEN 1 AND 365),
    CONSTRAINT channel_policy_versions_d_check CHECK (d_ttl_days BETWEEN 1 AND 730),
    CONSTRAINT channel_policy_versions_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_policy_versions_author_check CHECK (created_by IS NOT NULL OR revision = 1)
);

CREATE TABLE foundation.channel_policy_current (
    singleton   boolean PRIMARY KEY DEFAULT true,
    version_id  uuid NOT NULL,
    row_version bigint NOT NULL DEFAULT 1,
    updated_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_policy_current_singleton_check CHECK (singleton),
    CONSTRAINT channel_policy_current_version_fkey FOREIGN KEY (version_id)
        REFERENCES foundation.channel_policy_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_policy_current_row_version_check CHECK (row_version > 0)
);

-- Журнал идемпотентности административных команд: включает target_ref (цель пути) и request_digest ({ targetRef, ifMatch, body }).
CREATE TABLE foundation.channel_admin_command_results (
    actor_staff_id  uuid NOT NULL,
    command         varchar(48) NOT NULL,
    idempotency_key uuid NOT NULL,
    target_ref      varchar(160) NOT NULL,
    request_digest  varchar(64) NOT NULL,
    outcome         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_admin_command_results_pkey PRIMARY KEY (actor_staff_id, command, idempotency_key),
    CONSTRAINT channel_admin_command_results_actor_fkey FOREIGN KEY (actor_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_admin_command_results_target_check CHECK (btrim(target_ref) <> ''),
    CONSTRAINT channel_admin_command_results_digest_check CHECK (request_digest ~ '^[0-9a-f]{64}$')
);

-- 040: вердикт приёма доказательства номера в композиции T (ProofAdmissionService §4.5).
-- Фиксирует policy_version_id/policy_revision на первичном приёме; повтор возвращает прежний вердикт.
CREATE TABLE foundation.channel_proof_admission_records (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    external_event_id varchar(160) NOT NULL,
    policy_version_id uuid NOT NULL,
    policy_revision   bigint NOT NULL,
    proof_issued_at   timestamptz NOT NULL,
    received_at       timestamptz NOT NULL,
    valid_until       timestamptz NOT NULL,
    fresh             boolean NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_proof_admission_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proof_admission_policy_fkey FOREIGN KEY (policy_version_id, policy_revision)
        REFERENCES foundation.channel_policy_versions(id, revision) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proof_admission_event_check CHECK (external_event_id ~ '[^[:space:]]'),
    CONSTRAINT channel_proof_admission_fresh_check CHECK (
        fresh = (proof_issued_at <= received_at AND received_at <= valid_until AND proof_issued_at < valid_until)),
    CONSTRAINT channel_proof_admission_event_key UNIQUE (connection_id, external_event_id)
);

-- Начальные данные: пустой каталог (items:[] — как до 06a) и настройки по умолчанию.
-- Детерминированные UUID задаются в миграции константами (RFC 4122/9562: версия [1-8], вариант [89ab]); повтор блока идемпотентен.
INSERT INTO foundation.channel_offer_catalog_versions(id, revision, previous_id, reason, created_by)
    VALUES (:initial_catalog_id, 1, NULL, 'system:p07-06-initial-empty', NULL) ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_offer_catalog_current(singleton, catalog_id)
    VALUES (true, :initial_catalog_id) ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_policy_versions(id, revision, inactivity_months, proof_ttl_minutes,
        callback_daily_limit, ctech_ttl_hours, clive_ttl_days, d_ttl_days, reason, created_by)
    VALUES (:initial_policy_id, 1, 6, 15, 3, 24, 90, 365, 'system:p07-06-defaults-D90-D91-D95', NULL)
    ON CONFLICT DO NOTHING;
INSERT INTO foundation.channel_policy_current(singleton, version_id)
    VALUES (true, :initial_policy_id) ON CONFLICT DO NOTHING;
```

Guard-триггеры 042 для таблиц 040:

- `customer_channel_options`, `channel_connection_revisions`, `channel_offer_catalog_versions`, `channel_offer_catalog_entries`, `channel_policy_versions`, `channel_admin_command_results`, `channel_proof_admission_records` — append-only (row `UPDATE/DELETE` и statement `TRUNCATE`, функции §5.3).
- `customer_channel_option_versions` — `DELETE`/`TRUNCATE` запрещены; на `INSERT` требуется `NEW.lifecycle = 'DRAFT'` и при непустом `NEW.connection_id` провайдер подключения равен `NEW.provider`; `UPDATE` строки `FINALIZED` запрещён; переход только `DRAFT → FINALIZED`; при обновлении с непустым `NEW.connection_id` провайдер подключения равен `NEW.provider`; каждое обновление увеличивает `row_version` ровно на 1.
- `channel_offer_catalog_entries` — `BEFORE INSERT` guard `channel_offer_catalog_entries_insert_guard()` (§5.3) требует одновременно: (а) версия `NEW.option_version_id` имеет `lifecycle = 'FINALIZED'`; (б) `NEW.catalog_id` **не** является текущей версией в `channel_offer_catalog_current`, **не** имеет преемника (`previous_id = NEW.catalog_id`) и имеет `revision` строго больше `revision` текущей версии каталога. Тем самым состав текущего и любого исторического опубликованного каталога **запечатан навсегда** на уровне БД (`23514`).
- `channel_connection_controls` — `DELETE`/`TRUNCATE` запрещены; `current_revision` не убывает (и после установки не возвращается в `NULL`); каждое изменение увеличивает `row_version` ровно на 1.
- `channel_offer_catalog_current`, `channel_policy_current` — `DELETE`/`TRUNCATE` запрещены; новая цель указателя — версия с `revision` строго больше текущей (у каталога — с `previous_id` = прежней цели), `row_version` растёт ровно на 1.

### 5.1. `channel_check_runs` (041)

Таблица запусков создаётся в 041 после D-таблицы, потому что на неё ссылается результат проверки. Строка запуска не является результатом: `PASS` появляется только в `channel_readiness_checks`.

```sql
-- 041: запуск проверки. Не результат: PASS живёт только в channel_readiness_checks.
CREATE TABLE foundation.channel_check_runs (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    requested_by           uuid,
    correlation_id         uuid NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'PENDING',
    due_at                 timestamptz NOT NULL,
    attempt_count          integer NOT NULL DEFAULT 0,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_check_runs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Запуск существует только для реальной версии конфигурации этого подключения.
    CONSTRAINT channel_check_runs_version_fkey
        FOREIGN KEY (connection_id, configuration_revision, credential_key_version, protocol_ref)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision,
            credential_key_version, protocol_ref) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_check_runs_requester_fkey FOREIGN KEY (requested_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_check_runs_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_check_runs_kind_check CHECK (
        check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_check_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','OBSOLETE')),
    CONSTRAINT channel_check_runs_attempt_check CHECK (attempt_count >= 0)
);
CREATE INDEX channel_check_runs_due_idx
    ON foundation.channel_check_runs(state, due_at) WHERE state = 'PENDING';
```

`requested_by IS NULL` означает плановый запуск. Среда запуска равна среде подключения (guard 042).

### 5.2. `channel_readiness_checks` и `channel_capability_evidence` (041)

```sql
-- 041: результат проверки. Append-only, привязан к версии запуска.
CREATE TABLE foundation.channel_readiness_checks (
    id                     uuid PRIMARY KEY,
    run_id                 uuid NOT NULL,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    result                 varchar(8)  NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    checked_at             timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reason_code            varchar(64),
    evidence_ref           uuid NOT NULL,
    checker_kind           varchar(24) NOT NULL,
    checker_identity       varchar(160) NOT NULL,
    algorithm_version      varchar(32) NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_readiness_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_readiness_kind_check CHECK (check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_readiness_result_check CHECK (result IN ('PASS','FAIL','UNKNOWN')),
    CONSTRAINT channel_readiness_window_check CHECK (valid_until > checked_at),
    CONSTRAINT channel_readiness_checker_check CHECK (checker_kind IN ('SCHEDULED_CHECKER','SERVICE')),
    CONSTRAINT channel_readiness_identity_check CHECK (checker_identity ~ '[^[:space:]]'),
    CONSTRAINT channel_readiness_algorithm_check CHECK (algorithm_version ~ '[^[:space:]]'),
    CONSTRAINT channel_readiness_reason_check CHECK (
        (result = 'PASS' AND reason_code IS NULL)
        OR (result <> 'PASS' AND reason_code IS NOT NULL AND reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'))
);
-- Один результат на запуск: повтор команды идемпотентен.
CREATE UNIQUE INDEX channel_readiness_run_key ON foundation.channel_readiness_checks(run_id);
CREATE INDEX channel_readiness_lookup_idx ON foundation.channel_readiness_checks(
    connection_id, environment, check_kind, configuration_revision, credential_key_version, protocol_ref, checked_at DESC);
```

```sql
-- 041: D-аттестация операционной допустимости. Отзыв — отдельная строка REVOKED.
CREATE TABLE foundation.channel_capability_evidence (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    environment       varchar(16) NOT NULL,
    platform          varchar(8)  NOT NULL,
    purpose           varchar(32) NOT NULL,
    capability        varchar(16) NOT NULL,
    protocol_ref      varchar(64) NOT NULL,
    source_type       varchar(24) NOT NULL,
    source_ref        varchar(200) NOT NULL,
    source_checksum   varchar(64) NOT NULL,
    status            varchar(16) NOT NULL,
    effective_from    timestamptz NOT NULL,
    valid_until       timestamptz NOT NULL,
    reviewer_staff_id uuid NOT NULL,
    reason            text NOT NULL,
    supersedes_id     uuid,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_capability_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_reviewer_fkey FOREIGN KEY (reviewer_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_capability_platform_check CHECK (platform IN ('TG','VK','MAX')),
    CONSTRAINT channel_capability_purpose_check CHECK (purpose IN ('REQUEST_CONFIRMATION')),
    CONSTRAINT channel_capability_capability_check CHECK (capability IN ('SERVICE','INTERACTIVE','BINDING','AUTH')),
    CONSTRAINT channel_capability_protocol_check CHECK (btrim(protocol_ref) <> ''),
    CONSTRAINT channel_capability_source_check CHECK (source_type IN
        ('PLATFORM_CONFIG','REVIEWED_SOURCE','OWNER_ASSUMPTION')),
    -- Принятое допущение не выдаётся за подтверждённую платформой возможность.
    CONSTRAINT channel_capability_assumption_check CHECK (
        source_type <> 'OWNER_ASSUMPTION' OR status <> 'VERIFIED'),
    CONSTRAINT channel_capability_status_check CHECK (status IN ('PENDING','VERIFIED','DENIED','REVOKED')),
    CONSTRAINT channel_capability_checksum_check CHECK (source_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_capability_source_ref_check CHECK (source_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_capability_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_capability_window_check CHECK (valid_until > effective_from),
    CONSTRAINT channel_capability_supersedes_check CHECK (
        (status = 'REVOKED') = (supersedes_id IS NOT NULL)),
    CONSTRAINT channel_capability_scope_key UNIQUE (
        id, connection_id, environment, platform, purpose, capability, protocol_ref),
    -- Отзыв относится к строке той же области: подключение, среда, платформа, назначение, capability, протокол.
    CONSTRAINT channel_capability_supersedes_fkey
        FOREIGN KEY (supersedes_id, connection_id, environment, platform, purpose, capability, protocol_ref)
        REFERENCES foundation.channel_capability_evidence(
            id, connection_id, environment, platform, purpose, capability, protocol_ref)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX channel_capability_evidence_key
    ON foundation.channel_capability_evidence(
        connection_id, environment, purpose, capability, protocol_ref, effective_from)
    WHERE supersedes_id IS NULL;
-- Один отзыв на строку.
CREATE UNIQUE INDEX channel_capability_supersedes_key
    ON foundation.channel_capability_evidence(supersedes_id) WHERE supersedes_id IS NOT NULL;
```

Строка отзыва D копирует область, источник, `effective_from` и `valid_until` отзываемой строки (поэтому `valid_until > effective_from` сохраняется даже при отзыве истёкшей строки, а уникальный индекс `WHERE supersedes_id IS NULL` не затрагивается); момент отзыва фиксируется в `created_at` и аудите. Guard 042 запрещает отзыв строки со статусом `REVOKED` и требует `platform = conn.provider` и `environment = conn.environment`.

### 5.3. Live-приёмка, append-only, права и поколоночный ACL (041–042)

```sql
-- 041: запуск live-приёмки. Сервер фиксирует текущие версии подключения (D54).
CREATE TABLE foundation.channel_live_acceptance_runs (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    capability_evidence_id uuid NOT NULL,
    purpose                varchar(32) NOT NULL,
    participant_ref        varchar(160) NOT NULL,
    authorization_ref      varchar(160) NOT NULL,
    requested_by           uuid NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'PENDING',
    started_at             timestamptz,
    completed_at           timestamptz,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_live_acceptance_runs_version_fkey
        FOREIGN KEY (connection_id, configuration_revision, credential_key_version, protocol_ref)
        REFERENCES foundation.channel_connection_revisions(connection_id, revision,
            credential_key_version, protocol_ref) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_evidence_fkey FOREIGN KEY (capability_evidence_id)
        REFERENCES foundation.channel_capability_evidence(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_requester_fkey FOREIGN KEY (requested_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- SYNTHETIC — только композиция T и синтетический recorder; R учитывает только LIVE (§4.2 п.6).
    CONSTRAINT channel_live_acceptance_runs_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_live_acceptance_runs_purpose_check CHECK (purpose = 'REQUEST_CONFIRMATION'),
    CONSTRAINT channel_live_acceptance_runs_participant_check CHECK (participant_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptance_runs_authorization_check CHECK (authorization_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptance_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','ABORTED')),
    CONSTRAINT channel_live_acceptance_runs_pending_check CHECK (
        state <> 'PENDING' OR (started_at IS NULL AND completed_at IS NULL)),
    CONSTRAINT channel_live_acceptance_runs_started_req_check CHECK (
        state NOT IN ('RUNNING','DONE','FAILED') OR started_at IS NOT NULL),
    CONSTRAINT channel_live_acceptance_runs_completed_check CHECK (
        (state IN ('DONE','FAILED','ABORTED')) = (completed_at IS NOT NULL)),
    CONSTRAINT channel_live_acceptance_runs_order_check CHECK (
        started_at IS NULL OR completed_at IS NULL OR started_at <= completed_at),
    -- Цель составного FK результата: результат наследует всю принадлежность запуска.
    CONSTRAINT channel_live_acceptance_runs_belong_key UNIQUE (id, connection_id, environment,
        configuration_revision, credential_key_version, protocol_ref, capability_evidence_id)
);

-- 041: результат live-приёмки. Append-only; один обычный результат на запуск (D53).
CREATE TABLE foundation.channel_live_acceptances (
    id                     uuid PRIMARY KEY,
    run_id                 uuid NOT NULL,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    status                 varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    protocol_ref           varchar(64) NOT NULL,
    capability_evidence_id uuid NOT NULL,
    report_ref             varchar(200) NOT NULL,
    report_checksum        varchar(64) NOT NULL,
    completed_at           timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reviewer_staff_id      uuid NOT NULL,
    revokes_id             uuid,
    revoke_reason          varchar(32),
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_live_acceptances_reviewer_fkey FOREIGN KEY (reviewer_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_live_acceptances_status_check CHECK (status IN ('PASS','FAIL','REVOKED')),
    CONSTRAINT channel_live_acceptances_checksum_check CHECK (report_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_live_acceptances_report_ref_check CHECK (report_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_live_acceptances_window_check CHECK (valid_until > completed_at),
    CONSTRAINT channel_live_acceptances_revoke_check CHECK (
        (status = 'REVOKED') = (revokes_id IS NOT NULL)
        AND (status = 'REVOKED') = (revoke_reason IS NOT NULL)),
    CONSTRAINT channel_live_acceptances_revoke_reason_check CHECK (
        revoke_reason IS NULL OR revoke_reason IN ('CREDENTIAL_COMPROMISE','PROTOCOL_CHANGE','MANUAL')),
    CONSTRAINT channel_live_acceptances_run_key UNIQUE (id, run_id)
);

-- D53: один обычный результат на запуск; отзыв — отдельная строка.
CREATE UNIQUE INDEX channel_live_acceptances_result_key
    ON foundation.channel_live_acceptances(run_id) WHERE status IN ('PASS','FAIL');
-- Один отзыв на строку.
CREATE UNIQUE INDEX channel_live_acceptances_revokes_key
    ON foundation.channel_live_acceptances(revokes_id) WHERE revokes_id IS NOT NULL;
-- D54: поиск действующего свидетельства по версии.
CREATE INDEX channel_live_acceptances_version_idx ON foundation.channel_live_acceptances(
    connection_id, environment, configuration_revision, credential_key_version, protocol_ref, status);
```

**Версия учётных данных и протокола (D54).** Вся тройка версий входит в запуск, в результат и в составной FK на `channel_connection_revisions`; после ротации ключа или смены протокола нужен новый прогон, прежний `PASS` остаётся историей и даёт `CHANNEL_EVIDENCE_STALE` (§4.3, D92).

**Результат принадлежит своему прогону (D67).** Составные FK заставляют результат наследовать подключение, среду, тройку версий и — для C-live — `capability_evidence_id` запуска. Строка отзыва C-live ссылается на результат того же запуска и копирует `report_ref`, `report_checksum`, `completed_at`, `valid_until` отзываемой строки.

```sql
-- 042: заголовок транзакции (первыми операторами сразу после BEGIN;, ДО любого ALTER TABLE/DDL/DML,
-- чтобы PostgreSQL не отверг SET TRANSACTION ISOLATION LEVEL с SQLSTATE 25001 под триггер rbac_grant_write):
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- 042: D67 — составные FK принадлежности.
ALTER TABLE foundation.channel_check_runs
    ADD CONSTRAINT channel_check_runs_belong_key UNIQUE (id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref);
ALTER TABLE foundation.channel_readiness_checks
    ADD CONSTRAINT channel_readiness_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref)
    REFERENCES foundation.channel_check_runs(id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version, protocol_ref)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.channel_live_acceptances
    ADD CONSTRAINT channel_live_acceptances_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, configuration_revision,
        credential_key_version, protocol_ref, capability_evidence_id)
    REFERENCES foundation.channel_live_acceptance_runs(id, connection_id, environment,
        configuration_revision, credential_key_version, protocol_ref, capability_evidence_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE foundation.channel_live_acceptances
    ADD CONSTRAINT channel_live_acceptances_revokes_fkey
    FOREIGN KEY (revokes_id, run_id)
    REFERENCES foundation.channel_live_acceptances(id, run_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
```

**Guard-функции 042 для evidence и запусков:**

- `channel_check_runs_guard`: при `INSERT` `NEW.environment = conn.environment`; при `UPDATE` допустимы только переходы `PENDING → RUNNING|OBSOLETE`, `RUNNING → DONE|FAILED|OBSOLETE` (терминальные неизменяемы).
- `channel_readiness_checks_guard`: при `INSERT` запуск `run_id` находится в состоянии `RUNNING` (порядок в `RecordChannelReadinessCheck`: сначала `INSERT channel_readiness_checks`, затем в той же транзакции `UPDATE channel_check_runs SET state = 'DONE'|'FAILED'`).
- `channel_capability_evidence_guard`: при `INSERT` `NEW.environment = conn.environment`, `NEW.platform = conn.provider`; если `NEW.supersedes_id IS NOT NULL`, целевая строка имеет `status <> 'REVOKED'` и `NEW.effective_from = target.effective_from`, `NEW.valid_until = target.valid_until`.
- `channel_live_acceptance_runs_guard`:
  - при `INSERT`: `NEW.environment = conn.environment`; `NEW.capability_evidence_id` указывает на строку `channel_capability_evidence` с теми же `(connection_id, environment, protocol_ref)`, `purpose = 'REQUEST_CONFIRMATION'`, `capability = 'BINDING'`, `status = 'VERIFIED'`, `source_type <> 'OWNER_ASSUMPTION'`, не отозванную (`NOT EXISTS (... supersedes_id = e.id)`), действующую (`effective_from <= clock_timestamp() AND clock_timestamp() < valid_until`) и являющуюся **последней неотозванной** строкой для `(connection_id, environment, platform, purpose, 'BINDING', protocol_ref)` с `effective_from <= clock_timestamp()`;
  - при `UPDATE`: допустимы только переходы `PENDING → RUNNING|ABORTED`, `RUNNING → DONE|FAILED|ABORTED` (терминальные неизменяемы).
- `channel_live_acceptances_guard`: при `INSERT` с `status IN ('PASS','FAIL')` запуск `run_id` находится в состоянии `RUNNING` (порядок в `RecordLiveAcceptance`: сначала `INSERT channel_live_acceptances`, затем `UPDATE channel_live_acceptance_runs SET state = 'DONE'|'FAILED', completed_at = NEW.completed_at`); при `status = 'REVOKED'` целевая строка `revokes_id` имеет `status IN ('PASS','FAIL')` и `NEW.completed_at = target.completed_at`, `NEW.valid_until = target.valid_until`.

Offline fixture и синтетический транспорт не создают строк среды `LIVE`.

**Критерий приёмки 06a:** результат с чужим `connection_id`, `environment`, любой из трёх версий, `capability_evidence_id` или с версией, которой нет в `channel_connection_revisions`, отвергается внешним ключом `23503`; `UPDATE`/`DELETE`/`TRUNCATE` любой evidence-таблицы и таблиц версий отвергается `23514`; live-запуск с `AUTH`/не-`VERIFIED`/отозванной/перекрытой `DENIED` строкой D отвергается `23514`.

```sql
-- 042: append-only. Строковые триггеры не видят TRUNCATE (D66), поэтому есть и statement-триггеры.
CREATE FUNCTION foundation.channel_evidence_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (%)', TG_OP USING ERRCODE='23514';
END $$;
CREATE FUNCTION foundation.channel_evidence_no_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (TRUNCATE)' USING ERRCODE='23514';
END $$;

-- Для каждой append-only таблицы: customer_channel_options, channel_readiness_checks,
-- channel_live_acceptances, channel_capability_evidence, channel_connection_revisions,
-- channel_offer_catalog_versions, channel_offer_catalog_entries, channel_policy_versions,
-- channel_admin_command_results, channel_proof_admission_records.
CREATE TRIGGER <table>_immutable BEFORE UPDATE OR DELETE ON foundation.<table>
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER <table>_no_truncate BEFORE TRUNCATE ON foundation.<table>
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
-- Для channel_check_runs, channel_live_acceptance_runs, channel_connection_controls,
-- customer_channel_option_versions, channel_offer_catalog_current, channel_policy_current:
-- DELETE и TRUNCATE запрещены теми же функциями; допустимые UPDATE проверяют guard-функции 042.

-- 042: запечатывание состава опубликованных каталогов — вставка допустима только
-- в ещё не опубликованную версию (revision > current.revision) и только для FINALIZED опции.
CREATE FUNCTION foundation.channel_offer_catalog_entries_insert_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM foundation.customer_channel_option_versions ov
        WHERE ov.id = NEW.option_version_id AND ov.lifecycle = 'FINALIZED'
    ) THEN
        RAISE EXCEPTION 'Catalog entry requires FINALIZED option version' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM foundation.channel_offer_catalog_current cur WHERE cur.catalog_id = NEW.catalog_id)
       OR EXISTS (SELECT 1 FROM foundation.channel_offer_catalog_versions nxt WHERE nxt.previous_id = NEW.catalog_id)
       OR NOT EXISTS (
           SELECT 1
           FROM foundation.channel_offer_catalog_versions v
           CROSS JOIN foundation.channel_offer_catalog_current cur
           JOIN foundation.channel_offer_catalog_versions cur_v ON cur_v.id = cur.catalog_id
           WHERE v.id = NEW.catalog_id AND v.revision > cur_v.revision
       ) THEN
        RAISE EXCEPTION 'Published catalog version is sealed against new entries' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER channel_offer_catalog_entries_insert_guard
    BEFORE INSERT ON foundation.channel_offer_catalog_entries
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_offer_catalog_entries_insert_guard();
REVOKE ALL ON FUNCTION foundation.channel_offer_catalog_entries_insert_guard()
    FROM PUBLIC, fixlevelup_runtime;
```

```sql
-- 042: каталожные права channels.* (D89: только SYSTEM ADMIN с GLOBAL).
-- Служебные channels.readiness.record и channels.live.acceptance.record в permissions НЕ добавляются.
-- Изоляция READ COMMITTED и блокировки fixlevelup:admin-invariant/permissions/role_permissions
-- уже взяты в самом начале 042/migration.sql сразу после BEGIN; (до любых ALTER TABLE/DDL).

INSERT INTO foundation.permissions(code, module, description, protected, active) VALUES
    ('channels.connections.read',   'channels', 'Read customer channel connections and readiness summaries', false, true),
    ('channels.connections.manage', 'channels', 'Create connections, revise configs, suspend and resume',    false, true),
    ('channels.options.read',       'channels', 'Read channel options, catalog history and channel policy',  false, true),
    ('channels.options.manage',     'channels', 'Manage customer channel option drafts',                     false, true),
    ('channels.options.publish',    'channels', 'Publish customer channel offer catalog versions',           false, true),
    ('channels.maintenance.manage', 'channels', 'Enable or disable channel connection maintenance mode',     false, true),
    ('channels.evidence.attest',    'channels', 'Record and revoke D capability evidence attestations',      false, true),
    ('channels.readiness.run',      'channels', 'Request technical readiness check runs',                    false, true),
    ('channels.live.acceptance.run','channels', 'Start, abort live acceptance runs and revoke results',      false, true),
    ('channels.settings.manage',    'channels', 'Publish new customer channel policy versions',              false, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO foundation.role_permissions(role_id, permission_code, scope_type, enabled)
    SELECT r.id, p.code, 'GLOBAL', true
    FROM foundation.roles r
    CROSS JOIN foundation.permissions p
    WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN' AND p.module = 'channels'
ON CONFLICT (role_id, permission_code) DO NOTHING;

CREATE FUNCTION foundation.channel_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    IF NEW.permission_code LIKE 'channels.%' THEN
        IF NEW.scope_type <> 'GLOBAL' OR NOT EXISTS (
            SELECT 1 FROM foundation.roles r
            WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
        ) THEN
            RAISE EXCEPTION 'Channel permissions are restricted to SYSTEM ADMIN GLOBAL'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER channel_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_role_permissions_admin_only_guard();
REVOKE ALL ON FUNCTION foundation.channel_role_permissions_admin_only_guard()
    FROM PUBLIC, fixlevelup_runtime;
```

```sql
-- 042: строго поколоночный ACL (физический профиль P07 запрещает любые табличные GRANT).
REVOKE ALL ON foundation.channel_connection_revisions, foundation.channel_connection_controls,
    foundation.customer_channel_options, foundation.customer_channel_option_versions,
    foundation.channel_offer_catalog_versions, foundation.channel_offer_catalog_entries,
    foundation.channel_offer_catalog_current, foundation.channel_policy_versions,
    foundation.channel_policy_current, foundation.channel_admin_command_results,
    foundation.channel_proof_admission_records,
    foundation.channel_check_runs, foundation.channel_readiness_checks,
    foundation.channel_live_acceptance_runs, foundation.channel_live_acceptances,
    foundation.channel_capability_evidence FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_evidence_immutable(),
    foundation.channel_evidence_no_truncate() FROM PUBLIC, fixlevelup_runtime;
-- REVOKE ALL применяется также ко всем guard-функциям 042.

-- Существующая таблица P07-01: создание подключения и аварийная остановка (только колонки).
GRANT INSERT(id,provider,external_connection_id,environment,state),
      UPDATE(state) ON foundation.channel_connections TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,revision,credential_key_version,protocol_ref,secret_ref,
        configuration_digest,reason,created_by,created_at),
      INSERT(id,connection_id,revision,credential_key_version,protocol_ref,secret_ref,
        configuration_digest,reason,created_by)
    ON foundation.channel_connection_revisions TO fixlevelup_runtime;

GRANT SELECT(connection_id,current_revision,maintenance,maintenance_reason,row_version,
        updated_by,updated_at),
      INSERT(connection_id,current_revision,maintenance,maintenance_reason,row_version,updated_by),
      UPDATE(current_revision,maintenance,maintenance_reason,row_version,updated_by,updated_at)
    ON foundation.channel_connection_controls TO fixlevelup_runtime;

GRANT SELECT(id,provider,created_at),
      INSERT(id,provider)
    ON foundation.customer_channel_options TO fixlevelup_runtime;

GRANT SELECT(id,option_id,provider,revision,lifecycle,offer_enabled,connection_id,purpose_bundle,
        display_label,display_order,admin_reason,created_by,created_at,finalized_at,row_version),
      INSERT(id,option_id,provider,revision,lifecycle,offer_enabled,connection_id,purpose_bundle,
        display_label,display_order,admin_reason,created_by,row_version),
      UPDATE(lifecycle,offer_enabled,connection_id,display_label,display_order,admin_reason,
        finalized_at,row_version)
    ON foundation.customer_channel_option_versions TO fixlevelup_runtime;

GRANT SELECT(id,revision,previous_id,reason,created_by,created_at),
      INSERT(id,revision,previous_id,reason,created_by)
    ON foundation.channel_offer_catalog_versions TO fixlevelup_runtime;

GRANT SELECT(catalog_id,option_version_id,option_id,provider),
      INSERT(catalog_id,option_version_id,option_id,provider)
    ON foundation.channel_offer_catalog_entries TO fixlevelup_runtime;

GRANT SELECT(singleton,catalog_id,row_version,updated_at),
      UPDATE(catalog_id,row_version,updated_at)
    ON foundation.channel_offer_catalog_current TO fixlevelup_runtime;

GRANT SELECT(id,revision,inactivity_months,proof_ttl_minutes,callback_daily_limit,ctech_ttl_hours,
        clive_ttl_days,d_ttl_days,reason,created_by,created_at),
      INSERT(id,revision,inactivity_months,proof_ttl_minutes,callback_daily_limit,ctech_ttl_hours,
        clive_ttl_days,d_ttl_days,reason,created_by)
    ON foundation.channel_policy_versions TO fixlevelup_runtime;

GRANT SELECT(singleton,version_id,row_version,updated_at),
      UPDATE(version_id,row_version,updated_at)
    ON foundation.channel_policy_current TO fixlevelup_runtime;

GRANT SELECT(actor_staff_id,command,idempotency_key,target_ref,request_digest,outcome,created_at),
      INSERT(actor_staff_id,command,idempotency_key,target_ref,request_digest,outcome)
    ON foundation.channel_admin_command_results TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,external_event_id,policy_version_id,policy_revision,
        proof_issued_at,received_at,valid_until,fresh,created_at),
      INSERT(id,connection_id,external_event_id,policy_version_id,policy_revision,
        proof_issued_at,received_at,valid_until,fresh)
    ON foundation.channel_proof_admission_records TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,check_kind,configuration_revision,credential_key_version,
        protocol_ref,requested_by,correlation_id,state,due_at,attempt_count,created_at),
      INSERT(id,connection_id,environment,check_kind,configuration_revision,credential_key_version,
        protocol_ref,requested_by,correlation_id,state,due_at),
      UPDATE(state,attempt_count,due_at)
    ON foundation.channel_check_runs TO fixlevelup_runtime;

GRANT SELECT(id,run_id,connection_id,environment,check_kind,result,configuration_revision,
        credential_key_version,protocol_ref,checked_at,valid_until,reason_code,evidence_ref,
        checker_kind,checker_identity,algorithm_version,created_at),
      INSERT(id,run_id,connection_id,environment,check_kind,result,configuration_revision,
        credential_key_version,protocol_ref,checked_at,valid_until,reason_code,evidence_ref,
        checker_kind,checker_identity,algorithm_version)
    ON foundation.channel_readiness_checks TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,
        source_ref,source_checksum,status,effective_from,valid_until,reviewer_staff_id,reason,
        supersedes_id,created_at),
      INSERT(id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,
        source_ref,source_checksum,status,effective_from,valid_until,reviewer_staff_id,reason,
        supersedes_id)
    ON foundation.channel_capability_evidence TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,environment,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,purpose,participant_ref,authorization_ref,
        requested_by,state,started_at,completed_at,created_at),
      INSERT(id,connection_id,environment,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,purpose,participant_ref,authorization_ref,
        requested_by,state),
      UPDATE(state,started_at,completed_at)
    ON foundation.channel_live_acceptance_runs TO fixlevelup_runtime;

GRANT SELECT(id,run_id,connection_id,environment,status,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,report_ref,report_checksum,completed_at,valid_until,
        reviewer_staff_id,revokes_id,revoke_reason,created_at),
      INSERT(id,run_id,connection_id,environment,status,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,report_ref,report_checksum,completed_at,valid_until,
        reviewer_staff_id,revokes_id,revoke_reason)
    ON foundation.channel_live_acceptances TO fixlevelup_runtime;

-- Инвариант профиля P07: ни одного табличного права у fixlevelup_runtime.
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'channel_connections','channel_connection_revisions','channel_connection_controls',
        'customer_channel_options','customer_channel_option_versions',
        'channel_offer_catalog_versions','channel_offer_catalog_entries',
        'channel_offer_catalog_current','channel_policy_versions','channel_policy_current',
        'channel_admin_command_results','channel_proof_admission_records',
        'channel_check_runs','channel_readiness_checks',
        'channel_live_acceptance_runs','channel_live_acceptances','channel_capability_evidence'
    ] LOOP
        IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;
```

Обновления профиля и фикстур в 06a:

- `P07_TABLES`, `P07_FUNCTIONS`, `P07_MIGRATIONS`, `P07_HEAD`, `P07_HISTORY_MANIFEST_DIGEST`, `P07_CATALOG_CODES`, `P07_PINS` в [p07-profile-catalog.ts:27,134,208,607](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L27) (включая новые колоночные гранты `channel_connections`);
- `P07_CATALOG_PIN` в [legacy-readiness.ts:16](../apps/api/src/infrastructure/database/legacy-readiness.ts#L16) (триггер на `foundation.role_permissions`);
- `expectedP07Steps` в [auth-db-fixture.ts:37-65](../apps/api/tests/auth-db-fixture.ts#L37);
- пины длины/хвоста цепочки миграций в [launch.mjs:61-86](../infra/p0305-browser-smoke/launch.mjs#L61), [inventory-check.mjs:35-77](../infra/p0305-browser-smoke/inventory-check.mjs#L35), [p07-profile-db.test.ts:43,176-183](../apps/api/tests/p07-profile-db.test.ts#L43) и [p07-upgrade-db.test.ts:169](../apps/api/tests/p07-upgrade-db.test.ts#L169), а также условный сидинг `foundation.channel_connection_controls` (при `to_regclass('foundation.channel_connection_controls') IS NOT NULL`) в [p07-fixture.ts:311](../apps/api/tests/p07-fixture.ts#L311), [p07-04-test-helpers.ts:268](../apps/api/tests/p07-04-test-helpers.ts#L268) и [p07-05-test-helpers.ts:225](../apps/api/tests/p07-05-test-helpers.ts#L225).

Проверки до приёмки миграций: чистая установка, upgrade со снимка после 039 (`20261205000200_p07_messages_callback`), восстановление с сохранением evidence, версий и указателей. Все три пути обязаны дать одинаковые инварианты: `corepack pnpm run db:test-migrations`, `corepack pnpm run db:test-constraints`.

---

## 6. TS-типы DTO административных команд и представлений (06a)

**Разделение параметров пути и JSON-тела:** идентификаторы ресурсов из URL (`{id}`, `{provider}`) передаются **только** параметрами пути и **не** включаются в JSON-тело HTTP-запроса (ниже для HTTP-команд описаны именно JSON-тела `*Body`; в application-сервис они передаются вместе с path-параметрами). Внутренние порты (`ClaimChannelCheckRun`, `RecordChannelReadinessCheck`, `BeginChannelLiveAcceptanceRun`, `RecordLiveAcceptance`) не имеют HTTP-транспорта и принимают все поля аргументом порта.

```ts
export type ChannelProvider = 'TG' | 'VK' | 'MAX';
export type ChannelCheckKind = 'CONFIG' | 'CREDENTIAL' | 'WEBHOOK' | 'TLS' | 'ADAPTER';
export type ChannelEnvironment = 'SYNTHETIC' | 'LIVE';
export type ChannelCapability = 'SERVICE' | 'INTERACTIVE' | 'BINDING' | 'AUTH';
export type ChannelEvidenceSource = 'PLATFORM_CONFIG' | 'REVIEWED_SOURCE' | 'OWNER_ASSUMPTION';
export type ChannelEvidenceFailure =
  | 'CHANNEL_EVIDENCE_MISSING' | 'CHANNEL_EVIDENCE_STALE' | 'CHANNEL_EVIDENCE_CONFLICT'
  | 'CHANNEL_MAINTENANCE_CONFLICT' | 'CHANNEL_LAST_OFFER_GUARD' | 'CHANNEL_EVIDENCE_FORBIDDEN'
  | 'CHANNEL_EVIDENCE_NOT_FOUND' | 'CHANNEL_EVIDENCE_INVALID'
  | 'PRECONDITION_REQUIRED' | 'PRECONDITION_FAILED';

/** Служебные principals внутренних портов (не передаются по HTTP). */
export interface ChannelCheckerPrincipal {
  readonly kind: 'SCHEDULED_CHECKER' | 'SERVICE';
  readonly identity: string;
}
export interface ChannelRecorderPrincipal {
  readonly kind: 'RECORDER';
  readonly identity: string;
}

/** HTTP JSON-тела управления подключением (path: {id}; If-Match: "v<rowVersion>" кроме Create). */
export interface CreateChannelConnectionBody {
  readonly provider: ChannelProvider;
  readonly externalConnectionId: string;
  readonly environment: ChannelEnvironment;
  readonly reason: string;
}
export interface ReviseChannelConnectionConfigurationBody {
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;                                // ссылка в хранилище секретов, не значение
  readonly configurationDigest: string;                      // 64 hex
  readonly reason: string;
}
export interface SetChannelMaintenanceBody {
  readonly mode: 'ON' | 'OFF';
  readonly reason: string;
}
export interface ChannelReasonBody {                         // Suspend, Resume, AbortLiveRun, RevokeD
  readonly reason: string;
}

/** Технические проверки C-tech. */
export interface RequestChannelReadinessChecksBody {         // path: {id}
  readonly kinds: readonly ChannelCheckKind[];               // непустой список без дублей
}
export interface ClaimChannelCheckRun { readonly runId: string; }
/** Только внутренний checker. validUntil вычисляет сервер по настройкам §4.5. */
export interface RecordChannelReadinessCheck {
  readonly runId: string;
  readonly kind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly checkedAt: string;                                // ISO-8601 UTC
  readonly evidenceRef: string;
  readonly algorithmVersion: string;
  readonly reasonCode?: string;                              // обязателен для result <> 'PASS', запрещён для 'PASS'
}

/** Аттестация D (path: {id} = connectionId). REVOKED здесь недопустим — для отзыва Revoke. */
export interface RecordChannelCapabilityEvidenceBody {
  readonly environment: ChannelEnvironment;
  readonly platform: ChannelProvider;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly capability: ChannelCapability;
  readonly protocolRef: string;
  readonly sourceType: ChannelEvidenceSource;
  readonly sourceRef: string;
  readonly sourceChecksum: string;                           // 64 hex
  readonly status: 'PENDING' | 'VERIFIED' | 'DENIED';        // OWNER_ASSUMPTION ⇒ не VERIFIED
  readonly effectiveFrom: string;                            // ISO-8601 UTC
  readonly reason: string;
}
/** Отзыв D: POST channel-capability-evidence/{id}/revocations, тело — ChannelReasonBody. */

/** Live-приёмка C-live. */
export interface StartChannelLiveAcceptanceBody {            // path: {id} = connectionId
  readonly capabilityEvidenceId: string;                     // якорная D-строка capability='BINDING'
  readonly participantRef: string;
  readonly authorizationRef: string;
}
export interface BeginChannelLiveAcceptanceRun { readonly runId: string; }
/** Прерывание live-запуска: POST channel-live-acceptance-runs/{id}/abort, тело — ChannelReasonBody. */
/** Только доверенный recorder. Версии и capabilityEvidenceId берутся из запуска, не из тела. */
export interface RecordLiveAcceptance {
  readonly runId: string;
  readonly reportRef: string;
  readonly reportChecksum: string;                           // 64 hex
  readonly outcome: 'PASS' | 'FAIL';
  readonly completedAt: string;                              // ISO-8601 UTC, >= run.started_at
  readonly reviewerStaffId: string;
}
export interface RevokeLiveAcceptanceBody {                  // path: {id} = acceptanceId
  readonly reason: 'CREDENTIAL_COMPROMISE' | 'PROTOCOL_CHANGE' | 'MANUAL';
}

/** Опции и публикация каталога (согласовано с API §11.7). */
export interface CreateChannelOptionDraftBody {              // path: {provider}
  readonly offerEnabled: boolean;
  readonly connectionId: string | null;
  readonly purposeBundle: 'REQUEST_CONFIRMATION';
  readonly displayLabel: string;
  readonly displayOrder: number;                             // 0..99
  readonly reason: string;
}
export interface UpdateChannelOptionDraftBody {              // path: {provider}, {id}
  readonly offerEnabled?: boolean;
  readonly connectionId?: string | null;
  readonly displayLabel?: string;
  readonly displayOrder?: number;
  readonly reason: string;
}
export interface ValidateChannelPublicationBody {
  readonly expectedCatalogVersion: number;
  readonly draftIds: readonly string[];
}
export interface PublishChannelCatalogBody {
  readonly draftIds: readonly string[];
  readonly expectedDraftVersions: Readonly<Record<string, number>>;
  readonly reason: string;
}

/** Настройки клиентских каналов (D90, D91, D95). */
export interface UpdateChannelPolicyBody {
  readonly inactivityMonths: number;                         // 1..60
  readonly proofTtlMinutes: number;                          // 5..60
  readonly callbackDailyLimit: number;                       // 1..20
  readonly ctechTtlHours: number;                            // 1..168
  readonly cliveTtlDays: number;                             // 1..365
  readonly dTtlDays: number;                                 // 1..730
  readonly reason: string;
}

/** Выходные DTO (GET). Ни одного секрета или сырого платформенного токена. */
export interface ReadinessBlocker {
  readonly layer: 'B' | 'C-tech' | 'C-live' | 'D';
  readonly code: ChannelEvidenceFailure;
  readonly detail?: string;                                  // check_kind или capability
}
export interface ChannelConnectionRevisionDTO {
  readonly id: string;
  readonly revision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly secretRef: string;
  readonly configurationDigest: string;
  readonly reason: string;
  readonly createdBy: string;
  readonly createdAt: string;
}
export interface ChannelCheckRunDTO {
  readonly id: string;
  readonly checkKind: ChannelCheckKind;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'OBSOLETE';
  readonly attemptCount: number;
  readonly dueAt: string;
  readonly createdAt: string;
}
export interface ChannelReadinessCheckDTO {
  readonly id: string;
  readonly runId: string;
  readonly checkKind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly checkedAt: string;
  readonly validUntil: string;
  readonly reasonCode: string | null;
  readonly evidenceRef: string;
}
export interface ChannelCapabilityEvidenceDTO {
  readonly id: string;
  readonly capability: ChannelCapability;
  readonly protocolRef: string;
  readonly sourceType: ChannelEvidenceSource;
  readonly sourceRef: string;
  readonly sourceChecksum: string;
  readonly status: 'PENDING' | 'VERIFIED' | 'DENIED' | 'REVOKED';
  readonly effectiveFrom: string;
  readonly validUntil: string;
  readonly reviewerStaffId: string;
  readonly reason: string;
  readonly supersedesId: string | null;
  readonly createdAt: string;
}
export interface ChannelLiveAcceptanceRunDTO {
  readonly id: string;
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly capabilityEvidenceId: string;
  readonly state: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'ABORTED';
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
}
export interface ChannelLiveAcceptanceDTO {
  readonly id: string;
  readonly runId: string;
  readonly status: 'PASS' | 'FAIL' | 'REVOKED';
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolRef: string;
  readonly capabilityEvidenceId: string;
  readonly reportRef: string;
  readonly reportChecksum: string;
  readonly completedAt: string;
  readonly validUntil: string;
  readonly reviewerStaffId: string;
  readonly revokesId: string | null;
  readonly revokeReason: 'CREDENTIAL_COMPROMISE' | 'PROTOCOL_CHANGE' | 'MANUAL' | null;
  readonly createdAt: string;
}
export interface ChannelConnectionSummaryDTO {
  readonly id: string;
  readonly provider: ChannelProvider;
  readonly externalConnectionId: string;
  readonly environment: ChannelEnvironment;
  readonly state: 'ACTIVE' | 'SUSPENDED';
  readonly maintenance: boolean;
  readonly maintenanceReason: string | null;
  readonly rowVersion: number;
  readonly currentRevision: ChannelConnectionRevisionDTO | null;
  readonly readiness: {
    readonly ready: boolean;
    readonly validUntil: string | null;
    readonly blockers: readonly ReadinessBlocker[];
  };
}
/** GET channel-connections */
export interface ChannelConnectionListDTO {
  readonly items: readonly ChannelConnectionSummaryDTO[];
}
/** GET channel-connections/{id} (ETag: "v<rowVersion>") */
export interface ChannelConnectionDetailDTO extends ChannelConnectionSummaryDTO {
  readonly revisions: readonly ChannelConnectionRevisionDTO[];
  readonly checkRuns: readonly ChannelCheckRunDTO[];
  readonly readinessChecks: readonly ChannelReadinessCheckDTO[];
  readonly capabilityEvidence: readonly ChannelCapabilityEvidenceDTO[];
  readonly liveAcceptanceRuns: readonly ChannelLiveAcceptanceRunDTO[];
  readonly liveAcceptances: readonly ChannelLiveAcceptanceDTO[];
}
/** GET settings/customer-channels/policy (ETag: "v<rowVersion>") */
export interface ChannelPolicyDTO {
  readonly versionId: string;
  readonly revision: number;
  readonly rowVersion: number;
  readonly inactivityMonths: number;
  readonly proofTtlMinutes: number;
  readonly callbackDailyLimit: number;
  readonly ctechTtlHours: number;
  readonly cliveTtlDays: number;
  readonly dTtlDays: number;
  readonly reason: string;
  readonly createdAt: string;
}
export interface ChannelOptionAdminDTO {
  readonly optionId: string;
  readonly provider: ChannelProvider;
  readonly purposeBundle: 'REQUEST_CONFIRMATION';
  readonly published: {
    readonly optionVersionId: string;
    readonly revision: number;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
    readonly displayLabel: string;
    readonly displayOrder: number;
  } | null;
  readonly draft: {
    readonly optionVersionId: string;
    readonly revision: number;
    readonly rowVersion: number;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
    readonly displayLabel: string;
    readonly displayOrder: number;
  } | null;
  readonly effectiveOfferable: boolean;                        // вычисляется по published версии
  readonly blockers: readonly ReadinessBlocker[];            // вычисляется по draft ?? published
  readonly affects: 'NEW_REQUESTS_ONLY';
}
/** POST settings/customer-channel-options/publications/validate (без side effects) */
export interface ValidateChannelPublicationDTO {
  readonly valid: boolean;
  readonly currentCatalogVersion: number;
  readonly items: readonly {
    readonly provider: ChannelProvider;
    readonly optionVersionId: string;
    readonly publishable: boolean;
    readonly blockers: readonly ReadinessBlocker[];
  }[];
}
/** GET public/customer-channels?purpose=REQUEST_CONFIRMATION */
export interface PublicCustomerChannelsDTO {
  readonly catalogVersionId: string;
  readonly evaluatedAt: string;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly items: readonly {
    readonly optionVersionId: string;
    readonly provider: ChannelProvider;
    readonly label: string;
    readonly displayOrder: number;
    readonly supportedActions: readonly ('CONFIRM_VISIT' | 'REQUEST_RESCHEDULE' | 'CANCEL_VISIT')[]; // [] в 06a до P09B
  }[];
}
/** GET settings/customer-channel-options?purpose=REQUEST_CONFIRMATION (ETag: "v<rowVersion>") */
export interface ChannelOptionsCatalogDTO {
  readonly catalogVersionId: string;
  readonly catalogRevision: number;
  readonly rowVersion: number;
  readonly purpose: 'REQUEST_CONFIRMATION';
  readonly options: readonly ChannelOptionAdminDTO[];
}
/** GET settings/customer-channel-options/history */
export interface ChannelOptionsHistoryItemDTO {
  readonly catalogVersionId: string;
  readonly catalogRevision: number;
  readonly previousCatalogVersionId: string | null;
  readonly reason: string;
  readonly actorStaffId: string | null;
  readonly createdAt: string;
  readonly entries: readonly {
    readonly provider: ChannelProvider;
    readonly optionVersionId: string;
    readonly offerEnabled: boolean;
    readonly connectionId: string | null;
  }[];
}
export interface ChannelOptionsHistoryDTO {
  readonly items: readonly ChannelOptionsHistoryItemDTO[];
  readonly nextCursor?: string;
}

/** Безопасный итог мутирующих команд: без секретов и сырых платформенных данных. */
export type EvidenceOutcome =
  | { readonly applied: true; readonly entityId: string; readonly runIds?: readonly string[]; readonly rowVersion?: number; readonly replayed: boolean }
  | { readonly applied: false; readonly code: ChannelEvidenceFailure; readonly blockers?: readonly ReadinessBlocker[] };
```

Правила DTO: ни один входной тип не содержит полей `ready`, `verified`, `liveAccepted`, `consent`, `grant`, `validUntil`, а `offerEnabled` допустим только в `CreateChannelOptionDraftBody`/`UpdateChannelOptionDraftBody`; неизвестное поле (включая дублирование path-параметров в теле) — отказ разбора тела (`400 CHANNEL_EVIDENCE_INVALID`), а не игнорирование. `If-Match` и `Idempotency-Key` передаются заголовками (§4.2).

---

## 7. Коды отказа

Дополнение к [RequestFailureCode](../apps/api/src/requests/intake/errors.ts#L3) и к ядру §11; коды P07-ADM не смешиваются с кодами домена заявок. `RequestOffers` (§4.6) использует уже существующие `CHANNEL_OPTIONS_CHANGED`, `CHANNEL_OFFER_DISABLED`, `CHANNEL_NOT_READY`. Правило ядра §11 сохраняется: отсутствие доступа к чужому ресурсу — `404`, никогда `403`. `CONFIGURATION_CHANGED` в контуре P07-ADM не используется (D92).

| Код | HTTP | Когда |
|---|---|---|
| `CHANNEL_EVIDENCE_MISSING` | 409 | отсутствует требуемый применимый результат, включая истечение срока, отзыв, перекрытие `DENIED`/`PENDING`, `FAIL`/`UNKNOWN` последней проверки, неготовность B |
| `CHANNEL_EVIDENCE_STALE` | 409 | требуемый результат есть только для прежней конфигурации, версии credentials или протокола (единственный код этого случая); запись/взятие для запуска в состоянии `OBSOLETE`/`ABORTED` |
| `CHANNEL_EVIDENCE_CONFLICT` | 409 | повтор с другим содержимым по тому же ключу идемпотентности или `run_id`, повторный отзыв с другой причиной, недопустимый переход состояния запуска (`PENDING → Record`, `DONE/FAILED → Claim/Begin/Abort`) |
| `CHANNEL_MAINTENANCE_CONFLICT` | 409 | публикация включённой записи обслуживаемого подключения либо maintenance подключения из текущего опубликованного каталога |
| `CHANNEL_LAST_OFFER_GUARD` | 409 | намеренное снятие последнего варианта в production без включённого и принятого профиля callback-only |
| `PRECONDITION_REQUIRED` | 428 | отсутствует или имеет неверный формат обязательный заголовок `If-Match` |
| `PRECONDITION_FAILED` | 412 | `If-Match` не совпал с текущей версией агрегата (`row_version`) |
| `CHANNEL_EVIDENCE_FORBIDDEN` | 403 | нет требуемого права `channels.*`, не роль `SYSTEM ADMIN` либо вызов служебного порта без служебного principal |
| `CHANNEL_EVIDENCE_NOT_FOUND` | 404 | нет подключения, запуска, строки evidence; существование чужих ресурсов не раскрывается |
| `CHANNEL_EVIDENCE_INVALID` | 400 | нарушен DTO, лишнее поле (включая path-идентификатор в JSON-теле), невалидный `Idempotency-Key`, `completedAt < run.started_at`, диапазон настроек, `OWNER_ASSUMPTION` с `VERIFIED`, `REVOKED` в команде записи или попытка отозвать строку `REVOKED` |

---

## 8. Тесты

| Срез | Тест | Что доказывает |
|---|---|---|
| 06a | `p07-06-migrations-db.test.ts` | clean install, upgrade после 039 (`20261205000200_p07_messages_callback`), restore; backfill строк управления; 3 сидированные строки `customer_channel_options` (RFC 4122/9562 UUID), `single_draft_key`, начальный пустой каталог и настройки 6/15/3/24/90/365; заголовок `READ COMMITTED` + `fixlevelup:admin-invariant` lock + `LOCK TABLE` в самом начале 042 до `ALTER TABLE ... ADD FOREIGN KEY`; `has_table_privilege = false` (включая `MAINTAIN`) для всех 17 таблиц; обновлённые `p07-profile-catalog.ts`, `P07_CATALOG_PIN` (`legacy-readiness.ts`), `expectedP07Steps` (`auth-db-fixture.ts`), `launch.mjs`, `inventory-check.mjs`, `p07-profile-db.test.ts`, `p07-upgrade-db.test.ts` и условный сидинг `controls` в `p07-fixture.ts`, `p07-04-test-helpers.ts`, `p07-05-test-helpers.ts` |
| 06a | `p07-06-evidence-append-only-db.test.ts` | `UPDATE`/`DELETE`/`TRUNCATE` отвергаются (`23514`) на всех append-only таблицах 040–041 (включая `channel_proof_admission_records`); попытка `INSERT` в `channel_offer_catalog_entries` для текущего или исторического опубликованного каталога отвергается `channel_offer_catalog_entries_insert_guard` (`23514`); NULL-ловушки `maintenance_reason` и `reason_code` отвергаются `23514` |
| 06a | `p07-06-evidence-belong-db.test.ts` | результат с чужим подключением, средой, любой из трёх версий, `capability_evidence_id` или несуществующей версией конфигурации → `23503`; отзыв C-live другого запуска → `23503`; отзыв D чужой области → `23503`; live-запуск с `AUTH`/отозванной/перекрытой `DENIED` строкой D → `23514` |
| 06a | `p07-06-evidence-commands.test.ts` | полные циклы запусков (`PENDING→RUNNING→DONE/FAILED`, `OBSOLETE`/`ABORTED` при `Revise`); откат 4xx без записи в `channel_admin_command_results`; конкурентный `Create*` и `Revoke*` с разными ключами → `409 CHANNEL_EVIDENCE_CONFLICT` (без `23505` и `42501`); прикладные pre-checks (`PATCH FINALIZED`, `kind !== run.check_kind`, несуществующий `reviewerStaffId`, повторный `Suspend`/`Resume`); `ValidateChannelPublication` без `Idempotency-Key`/`If-Match`; `completedAt < run.started_at` → `400 CHANNEL_EVIDENCE_INVALID`; идемпотентный повтор HTTP-команды после смены `row_version` (с тем же `target_ref`, `If-Match` и телом) → `replayed: true`; тот же `Idempotency-Key` для другого `{id}` в пути → `409 CHANNEL_EVIDENCE_CONFLICT`; отзыв истёкших D и C-live без нарушения window CHECK; `REVOKED` в записи D и повторный отзыв `REVOKED` → 400; `OWNER_ASSUMPTION`+`VERIFIED` → 400; служебные порты недоступны staff-сессии; `valid_until` по настройкам |
| 06a | `p07-06-readiness.test.ts` | таблица §4.3: каждый слой отдельно, истечение, отзыв, `DENIED` перекрывает более старую `VERIFIED`, `FAIL` после `PASS` в C-tech и C-live перекрывает прежний `PASS`, `STALE` после смены ключа и протокола, приоритет `STALE` над `MISSING`, расчёт `validUntil`; `SYNTHETIC` не учитывается в R |
| 06a | `p07-06-publish-guard.test.ts` | без evidence → `CHANNEL_EVIDENCE_MISSING`; только прежние версии → `CHANNEL_EVIDENCE_STALE`; каталог неизменен; гонка `PublishChannelCatalog` и `UpdateChannelOptionDraft` под `READ COMMITTED` защищена блокировкой `FOR NO KEY UPDATE` на черновиках; A-off при упавшем подключении проходит; guard последнего варианта в R и его отсутствие в T; отсутствие `If-Match` → 428, неверная версия → 412 |
| 06a | `p07-06-maintenance-order.test.ts` | maintenance опубликованного → 409; публикация обслуживаемого → 409; гонка публикации и maintenance в двух соединениях оставляет допустимое состояние; **нетерминальная пауза outbox `'DEFER'`** (`attempt_count = GREATEST(0, attempt_count - 1)` выдерживает >3 отсрочек без `ATTEMPTS_EXHAUSTED`, без записи терминального `FAILED`/`CHANNEL_NOT_READY`, failover резерва при упавшем primary в обход обслуживаемого резерва и `DEFER` при `maintenance` на всех допустимых резервах (включая первый проход `!reserveAttempt` в `handler.ts:920-929`) / group-copy, бесблокировочное ускорение `lease_owner IS NULL` + `FOR UPDATE SKIP LOCKED` при `OFF` **строго 8 типов отправки без `'P07_NOTIFICATION_RECONCILE'`** с сохранением `reconcileDelayMs`); **гонка `SetChannelMaintenance(ON)` и клиентской записи/чтения** строго сериализуется через `(2) p07_connection_lock_key`; **гонка `Publish` + `Revise` + `Suspend` + `SetChannelMaintenance` + команды `041`** проходит без дедлока `40P01` с учётом всех FK `FOR KEY SHARE`; выход оставляет канал скрытым; `If-Match` → 412/428 |
| 06a | `p07-06-availability.test.ts` | maintenance закрывает допуск на **всех** гейтах §4.4 п.6 (P07-01 `channel.ts`, P07-03 `channel-link.ts`, P07-04 `authorize.ts` включая `peekReaderIdentity` без утечки `409 STALE_CLAIM`, `history/store.ts`, `groups/service.ts` включая `:294,529`, `invitations/service.ts:978,1298,1676` `preBound`, `history/projection/history.ts:296`, разбитый `files/client-files/lifecycle.ts:621-732`, `settings.ts`, `detach.ts`, P07-05 `notifications/settings.ts:60,85,144` включая `enabled: false`, `number-prompts.ts`, `contact-tasks/tasks.ts`, `routing.ts`, `handler.ts`); `peekChoiceConnection` fallback на 5 существующих сьютах; исторические чтения метаданных (включая `handler.ts:881,894` и `invitations/service.ts:941,1046,1222,1623`) сохраняются; **полная матрица `issue → claim → confirm` §4.6**: A-off разрешён на всех 3 шагах, истечение/отзыв/FAIL evidence → `409 CHANNEL_NOT_READY` на всех 3 шагах, `maintenance`/`SUSPENDED` → `409` в `issue`/`confirm` и `404 NOT_FOUND` в `claim`, отсутствие E → `409` в `confirm`, idempotent replay после коммита сохраняется при последующем истечении evidence/A-off/maintenance |
| 06a | `p07-06-request-offers.test.ts` | рабочие `RequestOffers`, `GET /public/customer-channels` в T и `ChannelLinkPorts.readiness`: смена каталога → `CHANNEL_OPTIONS_CHANGED`, выключенная запись → `CHANNEL_OFFER_DISABLED`, неготовность → `CHANNEL_NOT_READY`; отсутствие дедлока (`40P01`) в гонках `submitForm` + `issueChannelLink` + `claimChannelLink` + `confirmChannelLink` + `SuspendChannelConnection` + `SetChannelMaintenance`; replay прежнего submit |
| 06a | `p07-06-policy.test.ts` | диапазоны всех 6 полей (включая `callbackDailyLimit` D95) и `If-Match`; `ChannelPolicy.current` MVCC SELECT без блокировки строк; новая неактивность применяется к следующему решению Б3 во всех 6 вызывающих модулях `ContinuationPorts`, окно Б3.1 не меняется; `ContactTaskPolicyPort` внутри `runTx`; **`ProofAdmissionService`**: первичный приём фиксирует `validUntil` и `policy_version_id`/`policy_revision` в `channel_proof_admission_records`, повтор `(connection_id, external_event_id)` (сравнение `proof_issued_at` как `timestamptz`) после смены `proof_ttl_minutes` возвращает прежний вердикт без пересчёта |
| 06a | `p07-06-authz.test.ts` | все 10 `channels.*` выдаются только `SYSTEM ADMIN` (`GLOBAL`); `p07_admin_present` маркер в `AuthorizationService.policy()` (без лишних запросов на S0/S3 и в `p03-authorization-unit.test.ts`), `inspectAccess` и `AuthorizationService.execute()` (`channelPermissions`), `apps/web/app/crm/access/api.ts` (`access()` декодер), `workspace.ts` (`allowedScopes`/`delegable`/`canEditGrant` — роль `ADMIN` видна в `people.tsx`, снятое право `channels.*` нельзя самовыдать через `checkReplacement`), `role-policy.ts` (`permissionReplacement` принимает `channels.*` без `400`), `RolesService.projected` и `replacePermissions` на `SYSTEM ADMIN` сохраняют 10 прав без `409`/`403`, `StaffService.assign` (`requireDelegable`) назначает роль `ADMIN` при наличии `channels.*` у актора и отклоняет при дрейфе/отствии (`403`), а на `MANAGER`/`CUSTOM` отвергается и `role-policy.ts` (`403` до `400`), и триггером 042 (`23514`); каждое право проверяется независимо через `withChannelAdmin` (`withProof` + `effectiveChannelAdminGrants`); аудит без секретов; регрессии `p03-authorization-unit.test.ts`, `p05-role-bridge.test.ts`, `rbac-authz.test.ts` |
| 06b | `p07-06-registry-source.test.ts` | `X-CRM-Contract-Version: p07-v1` отдаёт колонку «Источник» в `<RequestTable showSource>`, без заголовка/`p06-v1` — прежние 6 ключей, `Vary` выставлен; `searchRegistry` и `<RequestTable showSource={false}>` сохраняют 6 ключей и 4 колонки; фильтры источника `CHANNEL_TG/VK/MAX` и провайдера (регрессия) |
| 06b | `p07-06-card-origin.test.ts` | профиль S3 (`hasChannelRequests=false`) без `42P01`; `X-CRM-Contract-Version: p07-v1` отдаёт блок происхождения (`proofMethod`, `proofAt=issued_at`, истинный `bindingState` после `CONSENT_CHANGED`/`NUMBER_CHANGED`, `consentState`), `callPolicy`, `contactRevisionId`, `phoneLink` (`null` при `branch !== 'PHONE'`, иначе триада D49 `contactAttestation` + активный `ISSUED` `activeInvitationId`), заголовок `X-Staff-CSRF` и декодер `requests/client.ts`; без заголовка/`p06-v1` — прежний закрытый DTO; `Vary` и `X-Command-ETag` сохранены, `If-None-Match` → `400` (`MALFORMED`, 304 не вводится); digest, `subject`, `external_connection_id` не отдаются; ограниченный ответ не расширяется |
| 06b | `p07-06-card-timeline-actor.test.ts` | веб-клиент принимает `BindPhoneRequestEndpoint` (`C`), `ConfirmPhoneCallback` (`STAFF`), `CompleteChannelLink` (`F`); неизвестный актор и прочие команды от `C` по-прежнему отвергаются |
| 06b | `p07-06-card-call-policy.test.ts` | `callPolicy` при `p07-v1`: `DO_NOT_CALL` виден и не выдаётся за согласие; `UNSPECIFIED` не разрешает звонок; при `p06-v1` ключ отсутствует |
| 06b | `p07-06-dashboard-call-allowed.test.ts` | профиль S3 (`hasChannelRequests=false`) без `42P01`; `callbackRequired` не считает `DO_NOT_CALL`; `DASHBOARD_VERSION='p07-v1'`; `DashboardSnapshots.find` отклоняет снимок чужой версии (`p06-v1`); веб-декодер `dashboard/client.ts` принимает `'p07-v1'`, отвергает `'p06-v1'` и декодирует `dashboardPage` 6-ключевым `readCompactRequestItem` |
| 06b | `p07-06-search-channel.test.ts` | поиск по номеру заявки и имени находит заявку `C`; телефонный не находит (регрессия) |
| 06b | `p07-06-preliminary-http.test.ts` | сквозные сценарии А1.2 и А3 (§2.5, все 8 маршрутов с `intakeBody()`, `X-Staff-CSRF`, тестовыми портами `StaffEvidencePort` и `verifyCall`, и негатив fail-closed без них): список без `requests.read` и без кода/ПД → аудит `matches` → `redeem` (`MANUAL_INTAKE`+`PHONE_GIVE`, `If-Match`, получены `contactRevisionId` и `commandEtag` v1) → `cancel` (`{ preliminaryId, state: 'CANCELLED', version, replayed }`) → карточка `p07-v1` → `phone-callbacks/confirm` (получен `commandEtag` v2) → `phone-links` с `If-Match` v2 (и replay `token: ''`) → `BindPhoneRequestEndpoint` / `phone-links/{invitationId}/cancel`; `phone-intakes` с `{ cityId, request }`; чужой город → 404; сериализация `IntakeProblemFilter` (`MALFORMED`/`VERSION_MISMATCH`/`NOT_READY`), `If-Match` → 428 |
| 06c | `p07-06-contact-tasks-http.test.ts` | все 10 маршрутов §2.6 с `intakeBody()`, `X-Staff-CSRF` и проверкой `state`: список (`registryBasisJoins` + `requestBasisSql` + `StaffEvidencePort.openRegistry` для `request_id IS NOT NULL`) без текстов/телефонов/`identityId`/`endpointId`; аудит `P07_READ_CONTACT_TASK`, `P07_READ_CALLBACK_NUMBER` и `P07_READ_STAFF_MESSAGES` до расшифровки; точные DTO (`number`/`body`/`deliveryState`/`messages`/`replyId`/`requestVersion`); `GET requests/{id}/messages` и `GET requests/{id}/undelivered-notifications` через `readCrmTarget` (городская авторизация, без `500` и без `recipientIdentityId`, при истёкшем `MANUAL_INTAKE` — `{ items: [] }`, `unavailable.messages='available'` в `requests/client.ts`); `take`/`return`/`close` (`If-Match: "v<version>"`, 428/409/403 до 412); `replies` с `Idempotency-Key` без `If-Match`; `messages` (D97) с `If-Match: "v<version>"` + `Idempotency-Key` и replay до 412; `409 CALLBACK_PERMISSION_LOST`; чужой город → 404 |
| 06c | `p07-06-client-views.test.ts` | на синтетическом транспорте `client-routes.ts` (без живых адаптеров): экраны показывают только проекции `ReadGroupHistory`/`ReadClientCard` (19 ключей)/`GetMyGroup`, файлы 04c, вопрос D80 (`GET /api/v1/client/number-prompts/current` через `readCurrentNumberPrompt` без изменения `last_shown_at`, сохраняется после перезагрузки и для `DISMISSED`), `SetReserveNotification` (`expectedVersion` в теле), read-входы Е3 (`contact-tasks/open` с `gate` и безопасным `requestHandle`, `callback-context` с `citySelectionRequired` и nullable-периодом) и P07-05b; Е4 пишет шесть настроек с `If-Match`; `manage_allowed=false` скрывает команды по чужим заявкам и отклоняет их на сервере |
| выпуск | Release-профиль callback-only | при включённом допуске composition R явный веб-запрос с телефонным согласием доходит до уполномоченной очереди менеджера; в обычном профиле публичный вызов закрыт; пустой каталог его не открывает |

Пропуск теста не считается прохождением. Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in, как в действующих проверках ([p05-offer-fixture.test.ts:31-32](../apps/api/tests/p05-offer-fixture.test.ts#L31)).

---

## 9. Открытые вопросы к владельцу

Для 06a открытых вопросов нет. Закрыто 03.12.2026:

| ID | Вопрос | Решение |
|---|---|---|
| Роли | кто владеет аттестацией и публикацией, допустимо ли совмещение | D89: один администратор, все 10 человеческих `channels.*`, совмещение разрешено |
| TTL evidence | сроки C-tech, C-live, D | D90: 24 ч / 90 дней / 365 дней, настраиваются |
| Настройки Б3, TTL доказательства, лимит звонков | механика изменения | D91, D95: админка, диапазоны (1–60 мес., 5–60 мин., 1–20 звонков/24 ч), причина, версия, аудит, только вперёд |
| Первый срез | с чего начинать код | D88: 06a после приёмки документов и принятой цепочки миграций до `039` (`20261205000200`) |

Остаются **воротами выпуска**, а не условием кода: реальное подключение и live-приёмка каждого адаптера, фактические D-аттестации (для MAX — по P07-MAX-LIVE), сквозная проверка профиля callback-only (Q24, P08B) и аварийного пустого каталога.

---

## 10. Расхождения с ядром и смежными документами

| № | Расхождение | Где | Решение |
|---|---|---|---|
| 10.1 | `callbackRequired` не учитывает запрет звонка | [dashboard/store.ts:36-38](../apps/api/src/requests/dashboard/store.ts#L36) | 06b: конъюнкт `callAllowedSql` и `definitionsVersion='p07-v1'` (§2.3) |
| 10.2 | `provider` карточки для `C` | [card/store.ts:12](../apps/api/src/requests/card/store.ts#L12) | закрыто в коде P07-01c: `coalesce(choice.provider, origin.provider)` |
| 10.3 | Клиентская проекция API §11.3 шире ядра §8.2 | [API.md §11.3](API.md#113-одни-действия-клиента-через-все-каналы) | закрыто решением владельца в контракте 04 (карточка и групповая история); 06c только отображает (§3) |
| 10.4 | Ссылка ядра на контракт 03 | [P07-CORE-CONTRACT.md:5](P07-CORE-CONTRACT.md) | закрыто |
| 10.5 | Ядро не определяет слои A–E | [ядро §14](P07-CORE-CONTRACT.md#14-границы-ядра) | слои берутся из API §11.7 и DB §3.6 без переопределения; готовность — §4.3 |
| 10.6 | Права `channels.*` отсутствуют в словаре | [capability.ts:141-143](../apps/api/src/authz/capability.ts#L141) | 06a, миграция 042 (§4.1, §5.3) |
| 10.7 | `CHANNEL_BOT` в прежней редакции §2.1 | ядро D7, [channel_sources:52-54](../prisma/migrations/20261201000500_p07_channel_sources/migration.sql#L52) | исправлено: три метки `CHANNEL_TG/VK/MAX` |
| 10.8 | Ядро §12 перечисляло в 040–041 только evidence | [ядро §12](P07-CORE-CONTRACT.md#12-порядок-миграций) | ядро синхронизировано с §5; префиксы 040–042 (`20261206000100–300`) идут строго после `038–039` (`20261205000100–200`) |
| 10.9 | Ядро §2.2 и API §11.9: TTL доказательства в конфиге композиции | [ядро §2.2](P07-CORE-CONTRACT.md#22-проверка), API §11.9 | синхронизировано: источник — настройки каналов §4.5 (D91) |
| 10.10 | `API.md` допускал роль `M` на `channels.*.read`, `DATABASE.md` упоминал `TELEGRAM` и `revoked_at` | [API.md §11.7](API.md#117-управление-способами-подтверждения), [DATABASE.md §3.6](DATABASE.md#36-каталог-способов-подтверждения-ae) | синхронизировано с D89 (только `A+`) и append-only схемой §5 |
