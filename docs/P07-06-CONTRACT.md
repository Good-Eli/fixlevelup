# P07-06 — контракт CRM-представлений и административного контура P07-ADM

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [P07-06-SPEC](P07-06-SPEC.md), [ядро контракта](P07-CORE-CONTRACT.md), [API §11.7–11.8](API.md#117-управление-способами-подтверждения), [DB §3.6–3.7](DATABASE.md#36-каталог-способов-подтверждения-ae), [сценарии §1.4, Ж1–Ж2, §11](P07-SCENARIOS.md#14-каналы-связи), [политика доступности](P07-OPERATIONS.md#ж1-и-ж2-политика-доступности), [DECISIONS Q21/ADR19/AS-MAX-01](DECISIONS.md#20-решения-владельца-r32), [ROADMAP N01–N12](ROADMAP.md#7-сценарии-административного-управления-n01n12).

**Граница документа.** Это проект, не реализация. Ни один endpoint, экран, DDL, флаг и проверка отсюда не созданы. Сверка кода выполнена на текущем рабочем дереве `C:\LocalAI\fixlevelup`; номера строк — текущие.

---

## 1. Статус и область

### 1.1. Что входит

| Область | Содержание | Состояние |
|---|---|---|
| CRM-реестр | колонка и фильтр источника, поведение фильтра мессенджера для заявок `C` | проект изменения |
| CRM-карточка | происхождение канала, запрет звонка, история с актором `C`, общий базис | проект изменения |
| CRM-очередь | защищённое представление серверных задач 05b и вызов операций обработки | проект, зависит от готовой проекции и scope 05b |
| CRM-дашборд и поиск | счётчики и их базисы после появления канала; поведение поиска по номеру, имени и телефону | проект; телефонное поведение следует из ядра §9.3 |
| Клиентские представления | экраны и поля клиентской проекции | проект |
| P07-ADM | evidence-команды, права, публикация, maintenance, DDL | проект |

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

---

## 2. Что меняется в CRM

### 2.1. Реестр

| Элемент | Текущее состояние | Требование |
|---|---|---|
| Колонки таблицы | ровно четыре: номер, дата, тип, статус ([table.tsx:7](../apps/web/app/crm/requests/table.tsx#L7)) | добавить «Источник»; ячейки не расширяются ([table.tsx:8-10](../apps/web/app/crm/requests/table.tsx#L8)) |
| Проводной DTO записи | закрытый набор из шести ключей; лишний ключ — ошибка ([client.ts:18-26](../apps/web/app/crm/requests/client.ts#L18)) | новое поле требует новой версии проводного контракта, иначе текущий клиент отвергнет страницу |
| Поля выборки | `id, publicNumber, createdAt, type, status, version` + служебные evidence-поля ([store.ts:29-32](../apps/api/src/requests/registry/store.ts#L29)) | добавить источник как производное от происхождения, не как новую колонку `requests` |
| Фильтр источника | уже существует как `sourceId` по `REQUEST_SOURCE` ([filters.ts:14](../apps/api/src/requests/registry/filters.ts#L14), [store.ts:171](../apps/api/src/requests/registry/store.ts#L171)) | для `C` нужен entry `CHANNEL_BOT` (решение D7 ядра); без него фильтр не находит заявки канала |
| Фильтр мессенджера | `provider` только по `request_channel_choices.provider` ([filters.ts:12](../apps/api/src/requests/registry/filters.ts#L12), [store.ts:172](../apps/api/src/requests/registry/store.ts#L172), join [store.ts:190](../apps/api/src/requests/registry/store.ts#L190)) | ядро §9.4 п.1 требует `coalesce(channel.provider, origin.provider)`; иначе заявка `C` не находится фильтром |
| Видимость | два дизъюнкта ([store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39)) | третий дизъюнкт ядра §9.1; сигнатура `requireCurrentDocument` сохраняется |

Требование к реализации: третий дизъюнкт добавляется **внутрь** `registryVisibilitySql`, а не в вызывающий SQL, иначе `dashboardRowsCurrent` ([dashboard/store.ts:77-87](../apps/api/src/requests/dashboard/store.ts#L77)) и `rebuild` поиска ([search/index.ts:111-150](../apps/api/src/requests/search/index.ts#L111)) разойдутся с реестром.

### 2.2. Карточка

| Элемент | Текущее состояние | Требование |
|---|---|---|
| Базис | `formBasis` либо `manualBasis` ([service.ts:446](../apps/api/src/requests/intake/service.ts#L446); сами функции [service.ts:201-218](../apps/api/src/requests/intake/service.ts#L201)) | общий `requestBasis(row)` с тремя ветвями (ядро §9.2) |
| Ограниченный ответ | при отсутствии базиса отдаётся только версия ([service.ts:470](../apps/api/src/requests/intake/service.ts#L470), [service.ts:504](../apps/api/src/requests/intake/service.ts#L504)) | сохранить: происхождение канала не расширяет ограниченный ответ |
| Поля карточки | `facts.source/category/district/urgency/coverage`, `contactMode`, `provider` ([card/store.ts:39-45](../apps/api/src/requests/card/store.ts#L39)) | добавить блок происхождения; поля не удаляются |
| `provider` | выводится только при `branch='MESSENGER'` из `request_channel_choices` ([card/store.ts:42](../apps/api/src/requests/card/store.ts#L42), join [card/store.ts:23](../apps/api/src/requests/card/store.ts#L23)) | для `C` брать `provider` из `request_channel_origins`; иначе карточка покажет «Мессенджер» без значения |
| Происхождение канала | отсутствует | провайдер, метод доказательства (`channel_proofs.method`), состояние привязки и согласия; сырое платформенное сообщение не отдаётся (ядро §1, `channel_proofs` хранит только digest) |
| Запрет звонка | отсутствует; контактный блок показывает телефон либо «Звонок недоступен» ([request-panels.tsx:178](../apps/web/app/crm/requests/[id]/request-panels.tsx#L178)) | показывать режим `DO_NOT_CALL`/`UNSPECIFIED` из ядра §6.2; `UNSPECIFIED` не рисовать как согласие |
| История | SQL отвергает любой актор, кроме `F`/`STAFF` ([card/store.ts:63](../apps/api/src/requests/card/store.ts#L63)), клиент — тоже ([client.ts:300](../apps/web/app/crm/requests/client.ts#L300)) | ядро §9.4 п.2 допускает `'C'`; без правки обеих точек карточка заявки канала отдаёт `NOT_READY` или `RequestCardError` |
| Метки истории | закрытый словарь команд ([client.ts:115-127](../apps/web/app/crm/requests/client.ts#L115)) | добавить метку для `CreateRepair` от `C`; набор команд не расширяется |

Правило: карточка не показывает ни digest доказательства, ни `subject`, ни `external_connection_id`, ни сырой `payload_sha256`. Допустимы провайдер, метод, время, состояние и публичный номер.

### 2.3. Дашборд

| Элемент | Текущее состояние | Требование |
|---|---|---|
| Набор счётчиков | пять готовых, семь недоступных ([contract.ts:7-28](../apps/api/src/requests/dashboard/contract.ts#L7), [metrics.ts:1-17](../apps/web/app/crm/dashboard/metrics.ts#L1)) | без изменения набора; при появлении канала — отдельное решение о новом счётчике |
| `awaitingChannel` | статусы `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK` ([contract.ts:19](../apps/api/src/requests/dashboard/contract.ts#L19)) | заявка `C` создаётся в `NEW` (ядро §5.4), поэтому попадает в `newRequests`; это ожидаемое поведение, а не дефект |
| `callbackRequired` | `CALLBACK_REQUIRED` + `livePhonePermission` + видимость ([dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36)); базис объявлен как `phone_authority` ([contract.ts:23-25](../apps/api/src/requests/dashboard/contract.ts#L23), [snapshots.ts:60-64](../apps/api/src/requests/dashboard/snapshots.ts#L60)) | добавить конъюнкт `callAllowed` (ядро §6.4). **Текущий код считает заявку с `DO_NOT_CALL` требующей звонка** — расхождение §10.1 |
| Снимок | версия `p06-v1`, ёмкость 2000 ([contract.ts:3-5](../apps/api/src/requests/dashboard/contract.ts#L3)) | изменение базиса счётчика требует новой версии `definitionsVersion`, иначе старые снимки получат новую семантику |

Задачи 05b показываются в отдельной защищённой очереди CRM. Список и карточка используют серверный scope 05b при каждом чтении и действии. Подтверждённый контакт и доступ к заявке проверяются перед обработкой запроса обратного звонка. Общее письменное обращение поступает в очередь после подтверждения номера и отправки клиентом. Метрика `callbackRequired` сохраняет семантику заявок P05, включая совместимый веб-путь в профиле callback-only. Задачи бот-команды 05b учитываются отдельно.

### 2.4. Поиск

| Режим | Текущее состояние | Требование |
|---|---|---|
| Публичный номер | точное равенство `public_number` ([store.ts:80](../apps/api/src/requests/registry/store.ts#L80)) | работает для `C` без изменений |
| Имя | токен `name_token` ([store.ts:81](../apps/api/src/requests/registry/store.ts#L81)); индекс пишется при `setContact` ([search/index.ts:51-65](../apps/api/src/requests/search/index.ts#L51)) | заявка `C` должна получить `name_token` при создании, иначе имя не находится |
| Телефон | требует `livePhonePermission` ([store.ts:105](../apps/api/src/requests/registry/store.ts#L105), [store.ts:89-96](../apps/api/src/requests/registry/store.ts#L89)) | для `C` не индексируется (`phoneEnabled=false`, [search/index.ts:59](../apps/api/src/requests/search/index.ts#L59)); поиск по номеру заявку `C` не находит — ядро §9.3 |
| Право на нечисловой поиск | требуется `requests.contact.manage`-грант ([service.ts:596](../apps/api/src/requests/intake/service.ts#L596)) | не меняется; менеджер без гранта не ищет по имени и по `C` |

---

## 3. Клиентские представления

Клиентские экраны строятся только по клиентской проекции ядра §8: **публичный номер и клиентский статус** в первом срезе. Внутреннее имя статуса, причина, исполнитель, город, комментарии и служебные поля не передаются никогда (ядро §8.2). Неизвестное внутреннее значение отображается как `UNKNOWN`.

```ts
/** Первый срез: единственная клиентская проекция. Ни одного служебного поля. */
export interface ClientRequestView {
  readonly publicNumber: string;
  readonly clientStatus: 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';
}
```

| Экран | Команда-источник (проект) | Поля первого среза | Запрещено |
|---|---|---|---|
| Новая заявка (А2) | `CreateRepair` от `C` (ядро §5) | результат: `publicNumber`, `clientStatus` | телефон, адрес, смета, номер исполнителя |
| Мои заявки (Е1) | `ListClientRequests` | список `ClientRequestView` | внутренний статус, фильтры CRM, источник |
| Профиль | `GetClientProfile` | публичный номер, состояние подтверждения | digest, `subject`, `connection_id` |
| Связь с менеджером (Е3) | `SendClientMessage`/`ListClientMessages` | внешняя переписка своей заявки | внутренние комментарии CRM |
| Настройки номера и группы (Е4) | `ChangeChannelPreference`, `RevokeRequestChannelGrant` | четыре независимых флага | данные других номеров группы |
| Заглушка обслуживания (Ж2) | нет команды: отказ до домена | текст недоступности и альтернативные способы связи | любые данные заявки |

Требования:

1. Проекция вычисляется на сервере; клиент не получает внутренний статус даже в отладочном поле.
2. Заглушка обслуживания не является клиентской операцией: она выдаётся до вызова домена и не читает заявку.
3. Скрытый канал не появляется в публичном каталоге, но прямой вход в бот продолжает работать (сценарии §1.4 п.3–4).
4. Клиентские endpoints в текущем коде отсутствуют: маршруты ограничены публичной формой, сессией формы, CRM и дашбордом ([http.ts:142-144](../apps/api/src/requests/intake/http.ts#L142)). Экраны §3 — проект.

---

## 4. Административный контур P07-ADM

### 4.1. Разделение прав

| Право | Субъект | Разрешает | Запрещает |
|---|---|---|---|
| `channels.connections.read` | менеджер, администратор | чтение конфигурации подключения и вычисленных сводок | изменение конфигурации |
| `channels.options.read` | менеджер, администратор | каталог, черновики, история, validate | запись любого результата готовности |
| `channels.readiness.record` | только доверенный checker (service identity) | вставку строки `channel_readiness_checks` | запуск проверки, аттестацию D, публикацию |
| `channels.evidence.attest` | администратор-аттестующий | вставку `channel_capability_evidence` | запись C-tech/C-live |
| `channels.options.publish` | администратор | публикацию каталога, A-off | запись PASS/VERIFIED, выдачу согласия |
| `channels.connections.manage`, `channels.options.manage` | администратор | конфигурацию, секретные ссылки, черновики и метаданные | готовность, PASS и публикацию |
| `channels.readiness.run`, `channels.live.acceptance.run`, `channels.live.acceptance.record` | администратор (run), доверенный recorder (record) | запуск проверки и приёмки, запись результата | публикацию |

Закрытый словарь прав пока не содержит `channels.*` ([capability.ts:103-105](../apps/api/src/authz/capability.ts#L103)). Для доступа нужны каталожный грант и действующая роль. Права чтения, записи evidence и публикации проверяются независимо. C-tech записывает checker с `channels.readiness.record`, C-live — доверенный recorder с `channels.live.acceptance.record`, D — уполномоченный аттестующий с `channels.evidence.attest`.

### 4.2. Evidence-команды

| Команда | Транспорт | Обязательные входы | Результат |
|---|---|---|---|
| `RecordChannelReadinessCheck` | внутренняя команда checker | `runId`, `kind`, `result`, `configurationRevision`, `credentialKeyVersion`, `checkedAt`, `validUntil`, `evidenceRef` | одна append-only строка; повтор того же run идемпотентен |
| `RecordLiveAcceptance` | внутренняя команда recorder | `runId`, `reportRef`, `reportChecksum`, `outcome`, `configurationRevision`, `credentialKeyVersion`, `protocolVersion`, `capabilityEvidenceId`, `completedAt`, `validUntil`, `reviewerStaffId` | одна append-only строка; offline fixture не создаёт PASS |
| `RecordChannelCapabilityEvidence` | `POST /channel-connections/{id}/capability-evidence` | purpose/protocol/platform scope, `sourceRef`+`sourceChecksum`, `status`, `validUntil`, `reviewer`, `reason` | одна append-only строка D-аттестации |

Общие инварианты всех трёх:

1. **Append-only.** `UPDATE`/`DELETE`/`TRUNCATE` запрещены триггером; исправление — новая строка или отзыв с причиной.
2. **Current-version guard.** C-tech и C-live сохраняют пару (`configuration_revision`, `credential_key_version`) проверенного запуска. Публикация сравнивает её с текущей конфигурацией. Для C-live также сверяются версия протокола и действующая D-аттестация. D проверяется по platform, purpose, capability, протоколу и сроку действия. Запись об устаревшем запуске остаётся исторической.
3. **Idempotency.** Ключ — `run_id` (проверки и live) либо (`connection_id`, `environment`, `purpose`, `capability`, `protocol_ref`, `effective_from`) для D. Повтор возвращает прежний результат, второй эффект не создаётся.
4. **Audit и безопасный исход.** Каждая запись порождает строку аудита с актором, временем UTC, идентификаторами версий и причиной; в ответ и в аудит не попадают секреты, токены и сырые платформенные данные.
5. **Неизменяемость результата.** `PASS` нельзя переписать в `FAIL` и наоборот; отзыв — отдельная строка.

### 4.3. Запреты

| Запрет | Проверка | Отказ |
|---|---|---|
| `PATCH` опций не пишет `PASS`/`VERIFIED`/`ready` | неизвестное поле в теле — отказ; серверные поля результата не принимаются ни в одном DTO | `INVALID_REQUEST` (400) |
| Общий `PATCH` подключения не пишет готовность | те же поля отклоняются на уровне DTO и SQL-грантов колонок | `INVALID_REQUEST` (400) |
| Публикация без действующего evidence | вычисление B–D на момент публикации. Требуемый применимый результат отсутствует, истёк, отозван либо не подтверждает готовность | `CHANNEL_EVIDENCE_MISSING` (409) |
| Публикация при наличии подходящего результата только для прежней конфигурации, версии credentials или протокола | проверка действующих версий; такой результат остаётся в истории | `CHANNEL_EVIDENCE_STALE` (409) |
| Браузерное утверждение live-результата | нет endpoint `{liveAccepted:true}`; запись только от recorder | `FORBIDDEN` (403) |
| Публикация обслуживаемого канала | проверка под тем же барьером, что и публикация | `CHANNEL_MAINTENANCE_CONFLICT` (409) |

### 4.4. Публикация A-off и maintenance

1. **Порядок.** A-off (снятие канала с публичного выбора) выполняется до включения maintenance. Публикация обслуживаемого канала отклоняется; включение обслуживания для опубликованного канала отклоняется, в том числе при конкурентных изменениях — обе команды берут один барьер по указателю текущего каталога.
2. **Продолжение waiting bind.** A-off действует только на новые заявки. Заявка в `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK` продолжает привязку по сохранённому снимку выбора при актуальных остальных допусках B–D и праве E. A-off не отзывает гранты, не меняет основной маршрут и не переписывает согласия.
3. **Guard последнего выключения.** Q24 разрешает намеренный выпуск без мессенджеров при работающем обратном звонке. Последний мессенджер можно скрыть в production, когда отдельно включён release-профиль callback-only и выполнена его сквозная проверка. В обычном режиме production guard блокирует намеренное снятие последнего доступного варианта. В среде без клиентов guard не применяется.
4. **Аварийное приостановление.** Остановка подключения из-за компрометации credentials — отдельная операция, которая не блокируется guard’ом последнего канала и может закрыть даже заглушку. Она не переписывает снимки и согласия и создаёт attention. Любая запись `channel_connections.state`, включая остановку и возобновление, берёт исключительную транзакционную advisory-блокировку того же ключа подключения, который P07-01 использует при чтении допуска. Барьер каталога для A-off и maintenance сохраняется.
5. **Выход и аудит.** После выхода из maintenance прямой вход восстанавливается, канал остаётся скрытым до отдельной публикации; очередь перепроверяет сроки и права, истёкшие попытки закрываются. Каждая команда пишет актора, причину, время UTC, старые и новые идентификаторы версий и затронутую область; credentials и ПД исключены.

**Release-профиль callback-only.** Профиль выбирается явно. В нём отдельный серверный допуск включает совместимый путь P05 `CreateCallback` (`POST /public/callback-requests`) в composition R. Интерфейс требует явного выбора и телефонного согласия клиента. Приёмка до выпуска подтверждает путь от веб-запроса через реальные правила доступа и защиты до обработки в уполномоченной очереди менеджера. Проверяется отказ без согласия и запрет публичного вызова при выключенном допуске. Тестовая composition T сохраняет oracle и replay прежних заявок. Пустой каталог при сбое не меняет профиль и не включает callback. Условия B, C-tech, C-live, D и применимых фаз E для мессенджеров действуют при их последующем подключении и публикации.

---

## 5. DDL

Миграции добавочные: **040** — D-аттестация (`channel_capability_evidence`), **041** — запуски и результаты проверок и live-приёмки (порядок внутри: `channel_check_runs` → `channel_readiness_checks` → `channel_live_acceptance_runs` → `channel_live_acceptances`), **042** — append-only триггеры и ACL. Имена и стиль согласованы с ядром §1–§3 и с действующими миграциями.

### 5.1. `channel_check_runs` (состав)

Таблица запусков создаётся в 041 первой, потому что на неё ссылается результат проверки. Строка запуска не является результатом: `PASS` появляется только в `channel_readiness_checks`.

```sql
-- 041: запуск проверки. Не результат: PASS живёт только в channel_readiness_checks.
CREATE TABLE foundation.channel_check_runs (
    id                     uuid PRIMARY KEY,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL,
    requested_by           uuid,
    correlation_id         uuid NOT NULL,
    state                  varchar(16) NOT NULL DEFAULT 'PENDING',
    due_at                 timestamptz NOT NULL,
    attempt_count          integer NOT NULL DEFAULT 0,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_check_runs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_check_runs_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_check_runs_kind_check CHECK (
        check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_check_runs_revision_check CHECK (configuration_revision > 0),
    CONSTRAINT channel_check_runs_credential_check CHECK (btrim(credential_key_version) <> ''),
    CONSTRAINT channel_check_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','OBSOLETE')),
    CONSTRAINT channel_check_runs_attempt_check CHECK (attempt_count >= 0)
);
CREATE INDEX channel_check_runs_due_idx
    ON foundation.channel_check_runs(state, due_at) WHERE state = 'PENDING';
```

`requested_by IS NULL` означает плановый запуск; ограничение `NOT NULL` на нём нет намеренно.

### 5.2. `channel_readiness_checks`

```sql
-- 041: результат проверки. Append-only, current-version guarded.
CREATE TABLE foundation.channel_readiness_checks (
    id                     uuid PRIMARY KEY,
    run_id                 uuid NOT NULL,
    connection_id          uuid NOT NULL,
    environment            varchar(16) NOT NULL,
    check_kind             varchar(16) NOT NULL,
    result                 varchar(8)  NOT NULL,
    configuration_revision bigint NOT NULL,
    credential_key_version varchar(64) NOT NULL CHECK (btrim(credential_key_version) <> ''),
    checked_at             timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reason_code            varchar(64),
    evidence_ref           uuid NOT NULL,
    checker_kind           varchar(16) NOT NULL,
    checker_identity       varchar(160) NOT NULL,
    algorithm_version      varchar(32) NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_readiness_run_fkey FOREIGN KEY (run_id)
        REFERENCES foundation.channel_check_runs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_readiness_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_readiness_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_readiness_kind_check CHECK (check_kind IN ('CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER')),
    CONSTRAINT channel_readiness_result_check CHECK (result IN ('PASS','FAIL','UNKNOWN')),
    CONSTRAINT channel_readiness_window_check CHECK (valid_until > checked_at),
    CONSTRAINT channel_readiness_checker_check CHECK (checker_kind IN ('SCHEDULED_CHECKER','SERVICE')),
    CONSTRAINT channel_readiness_identity_check CHECK (checker_identity ~ '[^[:space:]]'),
    CONSTRAINT channel_readiness_reason_check CHECK (
        (result = 'PASS' AND reason_code IS NULL) OR (result <> 'PASS' AND reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'))
);

-- Один результат на запуск: повтор команды идемпотентен.
CREATE UNIQUE INDEX channel_readiness_run_key
    ON foundation.channel_readiness_checks(run_id);
-- Один результат на точку версии и вид проверки.
CREATE UNIQUE INDEX channel_readiness_version_key
    ON foundation.channel_readiness_checks(
        connection_id, environment, check_kind, configuration_revision, credential_key_version, checked_at);
```

```sql
-- 040: D-аттестация операционной допустимости
CREATE TABLE foundation.channel_capability_evidence (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    environment       varchar(16) NOT NULL,
    platform          varchar(8)  NOT NULL,
    purpose           varchar(32) NOT NULL,
    capability        varchar(16) NOT NULL,
    protocol_ref      varchar(200) NOT NULL,
    source_type       varchar(24) NOT NULL,
    source_ref        varchar(200) NOT NULL,
    source_checksum   varchar(64) NOT NULL,
    status            varchar(16) NOT NULL,
    effective_from    timestamptz NOT NULL,
    valid_until       timestamptz,
    reviewer_staff_id uuid NOT NULL,
    reason            text NOT NULL,
    supersedes_id     uuid,
    created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_capability_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_supersedes_fkey FOREIGN KEY (supersedes_id)
        REFERENCES foundation.channel_capability_evidence(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_capability_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_capability_platform_check CHECK (platform IN ('TG','VK','MAX')),
    CONSTRAINT channel_capability_purpose_check CHECK (purpose IN ('REQUEST_CONFIRMATION')),
    CONSTRAINT channel_capability_capability_check CHECK (capability IN ('SERVICE','INTERACTIVE','BINDING','AUTH')),
    CONSTRAINT channel_capability_source_check CHECK (source_type IN
        ('PLATFORM_CONFIG','REVIEWED_SOURCE','OWNER_ASSUMPTION')),
    -- Принятое допущение не выдаётся за подтверждённую платформой возможность.
    CONSTRAINT channel_capability_assumption_check CHECK (
        source_type <> 'OWNER_ASSUMPTION' OR status <> 'VERIFIED'),
    CONSTRAINT channel_capability_status_check CHECK (status IN ('PENDING','VERIFIED','DENIED','REVOKED')),
    CONSTRAINT channel_capability_checksum_check CHECK (source_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_capability_reason_check CHECK (reason ~ '[^[:space:]]'),
    CONSTRAINT channel_capability_window_check CHECK (valid_until IS NULL OR valid_until > effective_from),
    CONSTRAINT channel_capability_supersedes_check CHECK (
        (status = 'REVOKED') = (supersedes_id IS NOT NULL))
);

CREATE UNIQUE INDEX channel_capability_evidence_key
    ON foundation.channel_capability_evidence(
        connection_id, environment, purpose, capability, protocol_ref, effective_from);
CREATE UNIQUE INDEX channel_capability_supersedes_key
    ON foundation.channel_capability_evidence(supersedes_id) WHERE supersedes_id IS NOT NULL;
```

### 5.3. Live-приёмка, append-only и ACL

`channel_live_acceptance_runs` и `channel_live_acceptances` создаются в той же миграции 041 после D-таблицы. Полный DDL — ниже; инварианты в прозе прежней редакции заменены ограничениями, которые можно применить.

```sql
-- 041: запуск live-приёмки. Версия ключа обязательна (D54).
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
    CONSTRAINT channel_live_acceptance_runs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_evidence_fkey FOREIGN KEY (capability_evidence_id)
        REFERENCES foundation.channel_capability_evidence(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptance_runs_environment_check CHECK (environment = 'LIVE'),
    CONSTRAINT channel_live_acceptance_runs_purpose_check CHECK (purpose = 'REQUEST_CONFIRMATION'),
    CONSTRAINT channel_live_acceptance_runs_state_check CHECK (
        state IN ('PENDING','RUNNING','DONE','FAILED','ABORTED')),
    CONSTRAINT channel_live_acceptance_runs_revision_check CHECK (configuration_revision > 0),
    CONSTRAINT channel_live_acceptance_runs_credential_check CHECK (btrim(credential_key_version) <> ''),
    CONSTRAINT channel_live_acceptance_runs_done_check CHECK (
        (state = 'DONE') = (completed_at IS NOT NULL)),
    CONSTRAINT channel_live_acceptance_runs_started_check CHECK (
        started_at IS NULL OR completed_at IS NULL OR started_at <= completed_at)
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
    protocol_version       varchar(64) NOT NULL,
    capability_evidence_id uuid NOT NULL,
    report_ref             varchar(200) NOT NULL,
    report_checksum        varchar(64) NOT NULL,
    completed_at           timestamptz NOT NULL,
    valid_until            timestamptz NOT NULL,
    reviewer_staff_id      uuid NOT NULL,
    revokes_id             uuid,
    revoke_reason          varchar(32),
    created_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_live_acceptances_run_fkey FOREIGN KEY (run_id)
        REFERENCES foundation.channel_live_acceptance_runs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_evidence_fkey FOREIGN KEY (capability_evidence_id)
        REFERENCES foundation.channel_capability_evidence(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_revokes_fkey FOREIGN KEY (revokes_id)
        REFERENCES foundation.channel_live_acceptances(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_reviewer_fkey FOREIGN KEY (reviewer_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_live_acceptances_environment_check CHECK (environment = 'LIVE'),
    CONSTRAINT channel_live_acceptances_status_check CHECK (status IN ('PASS','FAIL','REVOKED')),
    CONSTRAINT channel_live_acceptances_checksum_check CHECK (report_checksum ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_live_acceptances_window_check CHECK (valid_until > completed_at),
    CONSTRAINT channel_live_acceptances_revoke_check CHECK (
        (status = 'REVOKED') = (revokes_id IS NOT NULL)
    AND (revokes_id IS NULL OR revoke_reason IS NOT NULL)),
    CONSTRAINT channel_live_acceptances_revision_check CHECK (configuration_revision > 0),
    CONSTRAINT channel_live_acceptances_credential_check CHECK (btrim(credential_key_version) <> '')
);

-- D53: один обычный результат на запуск; отзыв — отдельная строка.
CREATE UNIQUE INDEX channel_live_acceptances_result_key
    ON foundation.channel_live_acceptances(run_id) WHERE status IN ('PASS','FAIL');
-- Один отзыв на строку.
CREATE UNIQUE INDEX channel_live_acceptances_revokes_key
    ON foundation.channel_live_acceptances(revokes_id) WHERE revokes_id IS NOT NULL;
-- D54: поиск действующего свидетельства по версии ключа.
CREATE INDEX channel_live_acceptances_credential_idx
    ON foundation.channel_live_acceptances(connection_id, credential_key_version, status);
```

**Версия учётных данных (D54).** Прежняя схема фиксировала версию конфигурации и протокола, но не версию учётных данных, хотя live-проверка ими пользуется. Свидетельство «проверено на версии ключа 3» и «проверено на версии ключа 7» — разные утверждения; без версии ключа нельзя понять, какое из них действует после ротации.

**Какое свидетельство разрешает публикацию.** Публикация требует результата `PASS`, у которого одновременно: `configuration_revision` равен текущей ревизии конфигурации; `credential_key_version` равен текущей версии учётных данных; `protocol_version` равен действующей версии протокола; `capability_evidence_id` указывает на действующую D-аттестацию; `valid_until > clock_timestamp()` и нет отзыва. Любое расхождение по версиям означает, что свидетельство получено на другой конфигурации, и публикация отклоняется с `CONFIGURATION_CHANGED`. После ротации ключа требуется новый live-прогон; старый `PASS` остаётся историей, но не основанием.

Для C-tech и C-live версия учётных данных хранится как одинаковый непустой идентификатор `varchar(64)`, в DTO — строка. Если применимый `PASS` существует только для прежней версии конфигурации, учётных данных или протокола, публикация возвращает `CHANNEL_EVIDENCE_STALE` по §4.3. После ротации ключа нужен новый live-прогон, прежний результат остаётся в истории.

`RecordLiveAcceptance` пишет только `channel_live_acceptances`; offline fixture и синтетический транспорт не создают строк в этих таблицах ни при каком статусе.

```sql
-- Append-only: изменение результата запрещено на уровне строки и таблицы.
CREATE FUNCTION foundation.channel_evidence_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (%)', TG_OP USING ERRCODE='23514';
END $$;

CREATE TRIGGER channel_readiness_checks_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_readiness_checks
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_live_acceptances_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_live_acceptances
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
CREATE TRIGGER channel_capability_evidence_immutable BEFORE UPDATE OR DELETE
    ON foundation.channel_capability_evidence
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_evidence_immutable();
```

**`TRUNCATE` строковым триггером не ловится (D66).** `FOR EACH ROW` не срабатывает на `TRUNCATE`: у этой операции нет строк. Поэтому запрет `TRUNCATE` — отдельные statement-триггеры. Без них обещанный запрет существовал только в тексте, а `TRUNCATE` стирал бы всю историю свидетельств одним оператором.

```sql
-- D66: TRUNCATE запрещён statement-триггером; ROW-триггеры его не видят.
CREATE FUNCTION foundation.channel_evidence_no_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Channel evidence is append-only (TRUNCATE)' USING ERRCODE='23514';
END $$;

CREATE TRIGGER channel_readiness_checks_no_truncate BEFORE TRUNCATE
    ON foundation.channel_readiness_checks
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_live_acceptances_no_truncate BEFORE TRUNCATE
    ON foundation.channel_live_acceptances
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
CREATE TRIGGER channel_capability_evidence_no_truncate BEFORE TRUNCATE
    ON foundation.channel_capability_evidence
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.channel_evidence_no_truncate();
REVOKE ALL ON FUNCTION foundation.channel_evidence_no_truncate() FROM PUBLIC, fixlevelup_runtime;
```

**Результат принадлежит своему прогону (D67).** Отдельный внешний ключ на `run_id` не мешает записать результат, у которого `connection_id`, `environment` или версии не совпадают с прогоном. Тогда свидетельство выглядело бы выданным для одного подключения, а полученным на другом.

```sql
-- D67: составной FK заставляет результат наследовать принадлежность прогона.
ALTER TABLE foundation.channel_live_acceptance_runs
    ADD CONSTRAINT channel_live_acceptance_runs_belong_key
    UNIQUE (id, connection_id, environment, configuration_revision, credential_key_version);
ALTER TABLE foundation.channel_live_acceptances
    ADD CONSTRAINT channel_live_acceptances_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, configuration_revision, credential_key_version)
    REFERENCES foundation.channel_live_acceptance_runs(id, connection_id, environment,
        configuration_revision, credential_key_version)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
```

Та же проверка для результата обычной проверки:

```sql
ALTER TABLE foundation.channel_check_runs
    ADD CONSTRAINT channel_check_runs_belong_key
    UNIQUE (id, connection_id, environment, check_kind, configuration_revision, credential_key_version);
ALTER TABLE foundation.channel_readiness_checks
    ADD CONSTRAINT channel_readiness_belong_fkey
    FOREIGN KEY (run_id, connection_id, environment, check_kind, configuration_revision, credential_key_version)
    REFERENCES foundation.channel_check_runs(id, connection_id, environment, check_kind,
        configuration_revision, credential_key_version)
    ON DELETE RESTRICT ON UPDATE RESTRICT;
```

**Критерий приёмки 06a:** попытка записать результат с чужим `connection_id`, `environment`, `configuration_revision` или `credential_key_version` отвергается внешним ключом `23503`; `TRUNCATE` любой evidence-таблицы отвергается `23514`.

```sql
-- 042: append-only триггеры и ACL. Runtime пишет только разрешённые колонки.
REVOKE ALL ON foundation.channel_check_runs, foundation.channel_readiness_checks,
    foundation.channel_live_acceptance_runs, foundation.channel_live_acceptances,
    foundation.channel_capability_evidence FROM PUBLIC,fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_evidence_immutable() FROM PUBLIC,fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_evidence_no_truncate() FROM PUBLIC,fixlevelup_runtime;

GRANT SELECT ON foundation.channel_check_runs, foundation.channel_readiness_checks,
    foundation.channel_capability_evidence, foundation.channel_live_acceptance_runs,
    foundation.channel_live_acceptances TO fixlevelup_runtime;

GRANT INSERT(id,connection_id,environment,check_kind,configuration_revision,credential_key_version,
        requested_by,correlation_id,state,due_at) ON foundation.channel_check_runs TO fixlevelup_runtime;
-- Переходы состояния запуска: PENDING→RUNNING→DONE/FAILED и PENDING→OBSOLETE.
-- Без этого права строка запуска создаётся и навсегда остаётся PENDING.
GRANT UPDATE(state,attempt_count,due_at) ON foundation.channel_check_runs TO fixlevelup_runtime;

-- Создание live-запуска (StartChannelLiveAcceptance). Прежняя редакция не давала права INSERT,
-- поэтому объявленная команда не могла создать строку.
-- Колонки — ровно из DDL §5.5, включая credential_key_version (D54).
GRANT INSERT(id,connection_id,environment,configuration_revision,credential_key_version,
        protocol_ref,capability_evidence_id,purpose,participant_ref,authorization_ref,
        requested_by,state)
    ON foundation.channel_live_acceptance_runs TO fixlevelup_runtime;
-- Переходы состояния запуска live-приёмки.
GRANT UPDATE(state,started_at,completed_at) ON foundation.channel_live_acceptance_runs TO fixlevelup_runtime;

-- Запись результата live-приёмки (RecordLiveAcceptance). Прежняя редакция не давала
-- права INSERT на эту таблицу вовсе, а список колонок не покрывал новую схему:
-- без credential_key_version, configuration_revision и protocol_version исполнитель
-- не мог записать предусмотренное контрактом свидетельство.
GRANT INSERT(id,run_id,connection_id,environment,status,configuration_revision,
        credential_key_version,protocol_version,capability_evidence_id,
        report_ref,report_checksum,completed_at,valid_until,reviewer_staff_id,
        revokes_id,revoke_reason)
    ON foundation.channel_live_acceptances TO fixlevelup_runtime;

GRANT INSERT(id,run_id,connection_id,environment,check_kind,result,configuration_revision,
        credential_key_version,checked_at,valid_until,reason_code,evidence_ref,checker_kind,checker_identity,algorithm_version)
    ON foundation.channel_readiness_checks TO fixlevelup_runtime;
GRANT INSERT(id,connection_id,environment,platform,purpose,capability,protocol_ref,source_type,source_ref,
        source_checksum,status,effective_from,valid_until,reviewer_staff_id,reason,supersedes_id)
    ON foundation.channel_capability_evidence TO fixlevelup_runtime;
```

Проверки до приёмки миграций: чистая установка, upgrade со снимка P06, восстановление с сохранением evidence. Все три пути обязаны дать одинаковые инварианты: `corepack pnpm run db:test-migrations`, `corepack pnpm run db:test-constraints`.

---

## 6. TS-типы DTO административных команд

```ts
export type ChannelCheckKind = 'CONFIG' | 'CREDENTIAL' | 'WEBHOOK' | 'TLS' | 'ADAPTER';
export type ChannelEnvironment = 'SYNTHETIC' | 'LIVE';
export type ChannelCapability = 'SERVICE' | 'INTERACTIVE' | 'BINDING' | 'AUTH';
export type ChannelEvidenceSource = 'PLATFORM_CONFIG' | 'REVIEWED_SOURCE' | 'OWNER_ASSUMPTION';
export type ChannelEvidenceFailure =
  | 'CHANNEL_EVIDENCE_MISSING' | 'CHANNEL_EVIDENCE_STALE' | 'CHANNEL_EVIDENCE_CONFLICT'
  | 'CHANNEL_MAINTENANCE_CONFLICT' | 'CHANNEL_LAST_OFFER_GUARD' | 'CHANNEL_EVIDENCE_FORBIDDEN'
  | 'CHANNEL_EVIDENCE_NOT_FOUND' | 'CHANNEL_EVIDENCE_INVALID';

/** Только внутренний checker. Браузер этот DTO не отправляет. */
export interface RecordChannelReadinessCheck {
  readonly runId: string; readonly kind: ChannelCheckKind;
  readonly result: 'PASS' | 'FAIL' | 'UNKNOWN';
  readonly configurationRevision: number; readonly credentialKeyVersion: string;
  readonly checkedAt: string; readonly validUntil: string;   // ISO-8601 UTC, validUntil > checkedAt
  readonly evidenceRef: string; readonly algorithmVersion: string;
  readonly reasonCode?: string;                              // только для result <> 'PASS'
}

/** Только доверенный recorder. Offline fixture PASS не создаёт. */
export interface RecordLiveAcceptance {
  readonly runId: string; readonly reportRef: string;
  readonly reportChecksum: string;                           // 64 hex
  readonly outcome: 'PASS' | 'FAIL';
  /** D54: все три версии обязательны и должны совпадать с текущими при публикации. */
  readonly configurationRevision: number;
  readonly credentialKeyVersion: string;
  readonly protocolVersion: string;
  readonly capabilityEvidenceId: string;
  readonly completedAt: string; readonly validUntil: string; readonly reviewerStaffId: string;
}

/** Аттестация D. sourceType=OWNER_ASSUMPTION не может дать status=VERIFIED. */
export interface RecordChannelCapabilityEvidence {
  readonly connectionId: string; readonly environment: ChannelEnvironment;
  readonly platform: 'TG' | 'VK' | 'MAX'; readonly purpose: 'REQUEST_CONFIRMATION';
  readonly capability: ChannelCapability; readonly protocolRef: string;
  readonly sourceType: ChannelEvidenceSource; readonly sourceRef: string; readonly sourceChecksum: string;
  readonly status: 'PENDING' | 'VERIFIED' | 'DENIED' | 'REVOKED';
  readonly effectiveFrom: string; readonly validUntil?: string;
  readonly reviewerStaffId: string; readonly reason: string;
}

/** Безопасный итог: без секретов и сырых платформенных данных. */
export type EvidenceOutcome =
  | { readonly applied: true; readonly evidenceId: string; readonly replayed: boolean }
  | { readonly applied: false; readonly code: ChannelEvidenceFailure };
```

Правила DTO: ни один из трёх типов не содержит полей `ready`, `verified`, `liveAccepted`, `offerEnabled`, `consent`, `grant`; попытка передать их — отказ разбора тела, а не игнорирование.

---

## 7. Коды отказа

Дополнение к [RequestFailureCode](../apps/api/src/requests/intake/errors.ts#L3) и к ядру §11; коды P07-ADM не смешиваются с кодами домена заявок. Тип `ChannelEvidenceFailure` объявлен в §6. Правило ядра §11 сохраняется: отсутствие доступа к чужому ресурсу — `404`, никогда `403`.

| Код | HTTP | Когда |
|---|---|---|
| `CHANNEL_EVIDENCE_MISSING` | 409 | отсутствует требуемый применимый результат, включая истечение срока или отзыв |
| `CHANNEL_EVIDENCE_STALE` | 409 | требуемый результат есть только для прежней конфигурации, версии credentials или протокола |
| `CHANNEL_EVIDENCE_CONFLICT` | 409 | конкурентная публикация, повтор с другим содержимым по тому же ключу |
| `CHANNEL_MAINTENANCE_CONFLICT` | 409 | нарушен порядок «A-off до maintenance» |
| `CHANNEL_LAST_OFFER_GUARD` | 409 | намеренное снятие последнего варианта в production без включённого и сквозным тестом принятого профиля callback-only |
| `CHANNEL_EVIDENCE_FORBIDDEN` | 403 | `channels.options.publish` без `channels.readiness.record` и т. п. |
| `CHANNEL_EVIDENCE_NOT_FOUND` | 404 | нет подключения/запуска; существование чужих ресурсов не раскрывается |
| `CHANNEL_EVIDENCE_INVALID` | 400 | нарушен DTO, `validUntil <= checkedAt`, недопустимый `sourceType` для `VERIFIED` |

---

## 8. Тесты

| Тест | Что доказывает |
|---|---|
| `p07-06-registry-source.test.ts` | колонка источника и три метки `CHANNEL_TG`/`CHANNEL_VK`/`CHANNEL_MAX`; заявка `C` находится фильтром источника и провайдера после второй ветви |
| `p07-06-card-origin.test.ts` | карточка показывает провайдера, метод и состояние из происхождения; digest, `subject`, `external_connection_id` не отдаются |
| `p07-06-card-timeline-actor.test.ts` | история принимает `'C'` в SQL и в клиенте; неизвестный актор по-прежнему `NOT_READY` |
| `p07-06-card-call-policy.test.ts` | `DO_NOT_CALL` виден и не выдаётся за согласие; `UNSPECIFIED` не разрешает звонок |
| `p07-06-dashboard-call-allowed.test.ts` | `callbackRequired` не считает заявку с `DO_NOT_CALL`; версия определений изменена вместе с базисом |
| Очередь 05b | Задачи доступны только сотруднику с применимым scope. До подтверждения номера общее обращение не попадает в очередь. Письменные обращения и бот-запросы обратного звонка 05b не меняют счётчик P05 `callbackRequired` |
| Release-профиль callback-only | При включённом допуске composition R явный веб-запрос с телефонным согласием доходит до уполномоченной очереди менеджера. В обычном профиле публичный вызов закрыт и пустой каталог при сбое его не открывает. Публикация мессенджера проходит собственные проверки готовности |
| `p07-06-search-channel.test.ts` | поиск по публичному номеру и имени находит заявку `C`; телефонный поиск не находит и не раскрывает связь |
| `p07-06-client-projection.test.ts` | проекция содержит ровно два поля; внутреннее имя статуса не покидает сервер; неизвестный статус → `UNKNOWN` |
| `p07-06-evidence-append-only-db.test.ts` | `UPDATE`/`DELETE`/`TRUNCATE` отвергаются триггером на всех таблицах evidence |
| `p07-06-evidence-version-guard-db.test.ts` | PASS для прежней credential version не становится текущим; повтор run идемпотентен |
| `p07-06-publish-guard.test.ts` | publish без evidence → 409 `CHANNEL_EVIDENCE_MISSING`; PASS только для прежних версий → 409 `CHANNEL_EVIDENCE_STALE`; каталог неизменен. A-off проверяет отдельный guard последнего канала |
| `p07-06-maintenance-order.test.ts` | пауза опубликованного канала → 409; публикация обслуживаемого → 409; конкурентные команды оставляют допустимое состояние |

Пропуск теста не считается прохождением. Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in, как в действующих проверках ([p05-offer-fixture.test.ts:31-32](../apps/api/tests/p05-offer-fixture.test.ts#L31)).

---

## 9. Открытые вопросы к владельцу

| ID | Вопрос | Почему без ответа нельзя | Что делается до ответа |
|---|---|---|---|
| **Роли** | Кто именно владеет `channels.evidence.attest` и `channels.live.acceptance.record`; допустимо ли совмещение с `channels.options.publish` у одного сотрудника | Разделение прав объявлено, но персональное назначение не определено | Права независимы; совмещение технически возможно, но не по умолчанию |
| **Срок неактивности** | Диапазон от 1 до 60 целых календарных месяцев, по умолчанию 6. Механика изменения порога остаётся к приёмке | Порог влияет на Б3 | Версионированное и аудируемое изменение записано в SPEC 06 как предложенная механика |
| **TTL evidence** | Для C-tech, C-live и D требуется утвердить сроки действия и операционный порядок обновления | До этого нельзя принять эксплуатационный допуск к публикации | Проверки истечения, отзыва и смены версий выполняются с явно заданными синтетическими сроками |

Разделение прав и отрицательные проверки выполняются на синтетических ролях. Для live-аттестации и допуска к публикации нужно назначить исполнителей и согласовать TTL evidence. Q24 закрыт как решение о допустимости профиля callback-only. Фактический выпуск требует включённых допусков и принятой сквозной проверки обратного звонка. Аварийный пустой каталог проверяется отдельно.

---

## 10. Расхождения с ядром

| № | Расхождение | Где | Решение |
|---|---|---|---|
| 10.1 | `callbackRequired` не учитывает запрет звонка: конъюнкт `callAllowed` из ядра §6.4 отсутствует, счётчик считает заявку с `DO_NOT_CALL` требующей звонка | [dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36), [contract.ts:23-25](../apps/api/src/requests/dashboard/contract.ts#L23) | добавить конъюнкт и новую версию `definitionsVersion` |
| 10.2 | `provider` карточки берётся только из `request_channel_choices`, которых у заявки `C` по ядру §5.2 быть не должно: карточка показывает «Мессенджер» без значения | [card/store.ts:42](../apps/api/src/requests/card/store.ts#L42) | читать `request_channel_origins`; ядро §9.4 предписывает `coalesce` только для фильтра реестра |
| 10.3 | Клиентская проекция: [API §11.3](API.md#113-одни-действия-клиента-через-все-каналы) перечисляет категорию, визит, смету, оплату и `allowedActions`, тогда как ядро §8.2 запрещает служебные поля в отображении | [API.md:338](API.md#L338) | в первом срезе действует ядро §8.2: два поля; расширение — отдельным решением владельца |
| 10.4 | Ядро ссылается на контракты подэтапов 01–06; на момент написания этого раздела `P07-03-CONTRACT.md` ещё не существовал | [P07-CORE-CONTRACT.md:5](P07-CORE-CONTRACT.md) | закрыто: контракт 03 создан, ссылка рабочая |
| 10.5 | Ядро не определяет слои A–E, а спека 06 требует их различать в CRM | [P07-CORE-CONTRACT.md:728](P07-CORE-CONTRACT.md#14-границы-ядра), [P07-06-SPEC.md:26](P07-06-SPEC.md#L26) | слои берутся из API §11.7 и DB §3.6 без переопределения |
| 10.6 | Права `channels.*` отсутствуют в закрытом словаре прав, при этом API §11.7–11.8 на них опирается | [capability.ts:103-105](../apps/api/src/authz/capability.ts#L103) | добавить коды отдельной миграцией прав; до неё ни один административный endpoint не открывается |
