# P07-05 — контракт реализации: уведомления, переписка, обратный звонок

**Редакция 0.7 · 03.12.2026 · документация принята 03.12.2026; реализация `05a`/`05b` принята владельцем 04.12.2026 в изолированной композиции `T` (без локального коммита из-за общих файлов с непринятым `06`).** Основание: [ядро контракта](P07-CORE-CONTRACT.md), [требования 05](P07-05-SPEC.md), [сценарии Е2–Е3](P07-SCENARIOS.md#е2-уведомления-клиенту), [модель идентичности](P07-IDENTITY.md#L67), [решение Q-P07-01](DECISIONS.md#p07--уточнение-q03q17-и-решение-q-p07-01-от-28112026), [решения D77–D87](DECISIONS.md#p07-05--решения-владельца-d77d87-от-03122026), [D93–D97](DECISIONS.md#p07-05--дополнительные-решения-владельца-d93d97-от-03122026) и [D98–D99](DECISIONS.md#уточнения-d98d99-от-03122026) от 03.12.2026, [контракт P07-04](P07-04-CONTRACT.md) (порядок блокировок, группы, `membership_notices`), [план](P07-PLAN.md). Журнал аудита готовности: [P07-05-AUDIT.md](P07-05-AUDIT.md). Сверка кода выполнена на рабочей ревизии репозитория 03–04.12.2026.

**Граница документа.** Это контракт реализации на изолированную композицию `T` (синтетический транспорт и шаблоны). Реализация `05a`/`05b` (миграции `038`/`039`, обработчики outbox, модули `notifications/*`, `contact-tasks/*`, проекция CRM) принята владельцем `04.12.2026` в композиции `T` без локального коммита (удерживается до разделения с непринятым `06`); в композиции `R` маршруты `05` не регистрируются. Реальная отправка в платформы не входит в `05`.

---

## 0. Решения владельца от 03.12.2026 (D77–D87, D93–D99)

| ID | Решение | Где применяется |
|---|---|---|
| D77 | Основной канал заявки — **мессенджер (подключение бота)**, а не конкретный аккаунт. Уведомление уходит на исходный аккаунт, пока он привязан к номеру заявки. Иначе оно уходит на действующий аккаунт того же человека в том же боте. Ключ доставки не содержит аккаунт, поэтому смена аккаунта не создаёт вторую доставку | §3.3, §6 |
| D78 | Галочка «Попытаться связаться по другому каналу» хранится **одна на профиль номера**. Все заявки человека читают её в момент решения о резерве. Выключение действует сразу и везде | §3.5 |
| D79 | После смены номера (Г3) галочка сохраняется. Резерв идёт только в мессенджеры, где **новый номер уже подтверждён**. Пока таких мессенджеров меньше двух, галочка не действует, но и не стирается | §3.4, §3.5 |
| D80 | После смены номера в одном боте человек при входе в другой бот, где подтверждён старый номер, получает вопрос об актуальности номера. Это входит в 05a | §3.6 |
| D81 | «Перезвоните мне» в боте доступно **и без заявки** | §5.3 |
| D82 | Задача (звонок или письменное обращение) попадает менеджерам города. Для задачи по заявке это город заявки. Без заявки берётся город последней собственной заявки номера, а если заявок нет — город, выбранный клиентом в боте из списка обслуживаемых. Очереди «без города» нет | §5.4 |
| D83 | Разрешение на звонок даёт сама кнопка с явным подтверждением «Разрешаю позвонить на мой номер …». Оно действует только для этой задачи, пока задача открыта, аккаунт привязан и номер не менялся. Клиент может отозвать задачу | §5.3 |
| D84 | Явная просьба перезвонить сильнее галочки «Не звонить» заявки. Сама галочка при этом не снимается. Это относится и к владельцу заявки, и к участнику группы, который просит звонок на свой номер | §5.3 |
| D85 | Пока задача обратного звонка не обработана, новый запрос невозможен. После закрытия запрос снова доступен. Всего не больше **3 запросов звонка на номер за скользящие 24 часа** (уточнено D95) | §5.3 |
| D86 | Любой менеджер города берёт задачу себе. Закрывает её только тот, кто взял, с итогом: для звонка — «дозвонились», «не дозвонились» или «дубль», для обращения — «ответили клиенту» или «дубль». Взявший может вернуть задачу в очередь. Клиент может отозвать свою открытую задачу | §5.4 |
| D87 | На общее письменное обращение менеджер отвечает письменно в тот же бот и аккаунт, откуда пришло обращение. Ответ хранится зашифрованным, доставка и её исход подчиняются правилам уведомлений. Ответ по заявке уходит в основной канал заявки | §5.5 |
| D93 | Код 05a начинается после приёмки кода P07-04 (036/037 закоммичены). Используется единый порядок блокировок P07-04 §3.4 и `p07_identity_lock_key` | §2, §4.6 |
| D94 | Отправка уведомления «вас удалили из группы» (`membership_notices`) входит в 05b. Правила доставки общие, резерва нет | §5.5 |
| D95 | Лимит D85 считается на идентичность: при смене номера счётчик не обнуляется, новая история на перевыданном номере считается отдельно. Максимум за 24 часа задаёт администратор, по умолчанию 3 | §5.3 |
| D96 | Копия сообщения менеджера участнику с `notify_others` отправляется только при `messages_visible` владельца. Для любой копии нужна действующая привязка получателя с режимом `ALLOWED` | §5.5 |
| D97 | Писать клиенту в переписку заявки может любой сотрудник с `requests.read` в городе заявки; каждое сообщение пишет аудит | §5.1 |
| D98 | Порог «не меньше двух мессенджеров с правом связи» действует только для включения галочки резерва в профиле. При отправке резерва достаточно `reserve_opt_in = true` и хотя бы одного другого активного мессенджера с правом связи (подтверждённого для текущего номера) | §3.5, §4.5 |
| D99 | В 05b нет отдельной команды переоткрытия задачи из прежнего сообщения: после закрытия клиент пишет новое сообщение, которое создаёт новую задачу. Структура `request_message_tasks` (D64) сохраняется на будущее | §5.1.1, §6.2 |

Технические правила, принятые без продуктового выбора: согласие проверяется только по отсутствию `REVOKED` (как в P07-04 §3.4, п. 3), поэтому смена редакции документа не останавливает уведомления по прежним заявкам. Подтверждение номера по D80 доказательство не расходует.

---

## 1. Статус и связь с ядром

| Вопрос | Источник истины | Что берётся дословно |
|---|---|---|
| Получатель уведомления | [IDENTITY.md:67-69](P07-IDENTITY.md#L67) | Исходная идентичность заявки (`request_channel_origins.identity_id`); группа получателем не становится |
| Канал | [ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы) | `channel_endpoints` — платформенный аккаунт, не разрешение писать |
| Право связи | [ядро §2.7](P07-CORE-CONTRACT.md#27-режим-привязки-межканальный-локальный-требует-согласия), [§3](P07-CORE-CONTRACT.md#3-согласие-решение-d4) | Активная привязка, активные endpoint и подключение, отсутствие `REVOKED` для согласия `REQUEST_PROCESSING` заявки; для другого мессенджера и копий — режим `ALLOWED` текущей версии привязки (§3.4) |
| Запрет звонка | [ядро §6](P07-CORE-CONTRACT.md#6-запрет-звонка-решение-d2) | `DO_NOT_CALL` закрывает звонки по заявке, кроме явной просьбы D84; отсутствие строки права не даёт |
| Идемпотентность | [ядро §7](P07-CORE-CONTRACT.md#7-идемпотентность) | `principal = 'C:<endpoint_id>'` + HMAC-отпечаток |
| Видимость | [ядро §9](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06) | Переписка — отдельная категория, не «управление» |
| Коды отказа | [ядро §11](P07-CORE-CONTRACT.md#11-коды-отказа) | Чужое — всегда `404` |
| Клиентский статус | [ядро §8](P07-CORE-CONTRACT.md#8-словарь-клиентских-статусов-решение-d6) | `CLIENT_STATUS_MAP`; неизвестное значение → `UNKNOWN` |

Доставка не меняет состояние заявки. Результат команды и строка outbox уже пишутся одной транзакцией ([effects.ts:173-195](../apps/api/src/requests/intake/effects.ts#L173)). Обработка доставки идёт отдельно и никогда не повторяет создание заявки или изменение статуса.

---

## 2. Срезы 05a и 05b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **05a** | Доставка владельцу заявки по её маршруту для трёх источников: бот А2, веб А1 через 03a, телефон А3 через 03b. События: приём заявки и изменение видимого клиенту статуса. Исходы `SENT`/`FAILED`/`UNKNOWN`, сверка неизвестного исхода, восстановление без дубля, резерв по галочке профиля D78/D79, вопрос об актуальности номера D80, видимость недоставки менеджеру | `apps/api/src/infrastructure/outbox/`, `apps/api/src/worker.module.ts`, `apps/api/src/notifications/` (новый модуль), `apps/api/src/requests/intake/channel*.ts` (D80 и настройка D78), `apps/api/src/requests/card/` (поле недоставки §3.9), `apps/api/src/requests/intake/errors.ts`, `apps/api/src/infrastructure/database/p07-profile-catalog.ts`, `prisma/migrations/20261205000100_p07_notifications/` (документальный номер 038) | 01–03 приняты; код P07-04 принят (D93) | Тесты §10 для 05a проходят на изолированной PostgreSQL. Обновлённый профиль P07 допускает схему 038 и отклоняет её дрейф |
| **05b** | Переписка `CLIENT`/`INTERNAL`, письменные обращения, обратный звонок, маршрутизация и обработка задач по D82/D86, доставка ответов менеджера по D87, групповые копии по D42/D96, уведомление об удалении из группы по D94 | `apps/api/src/requests/{intake,card}`, `apps/api/src/contact-tasks/` (новый модуль), `apps/api/src/notifications/`, `prisma/migrations/20261205000200_p07_messages_callback/` (документальный номер 039) | 05a принят | Тесты §10 для 05b проходят. Интерфейс очереди CRM относится к 06c |

**Граница срезов.** Шаблоны синтетические, транспорт синтетический, используется только композиция `T`, и это касается обоих срезов. Реальная отправка требует отдельного решения по Q18-2 (тексты и разрешённые поля) и Q18-3 (пороги повторов), см. §11. Эти вопросы не мешают писать код в `T`. В composition `R` карта обработчиков остаётся пустой: обработчики регистрируются только при заданных `notificationsSince` и порте адаптеров, а в `R` порта нет. Маршруты клиентских и сотрудничьих команд 05 в `R` не регистрируются, как и остальные маршруты P07. Поэтому строки outbox 05 в `R` не появляются.

**Текущее состояние кода, важное для реализации.**

- Обработчиков нет: worker создаётся с пустой картой ([worker.module.ts:36-37](../apps/api/src/worker.module.ts#L36)), класс прямо это фиксирует ([outbox-worker.ts:17](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L17)). Захватываются только типы из карты ([outbox-worker.ts:81](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L81)).
- Worker сам вызывает `complete` после возврата обработчика ([outbox-worker.ts:88-94](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L88)). `complete` и `retry` открывают собственную транзакцию ([outbox-store.ts:82-99](../apps/api/src/infrastructure/outbox/outbox-store.ts#L82)). Поэтому обработчик не может записать исход в одной транзакции с завершением строки. Решение — §4.2.
- При `attempt_count >= 3` захват переводит строку в `FAILED`/`ATTEMPTS_EXHAUSTED` **без вызова обработчика** ([outbox-store.ts:52-57](../apps/api/src/infrastructure/outbox/outbox-store.ts#L52)). Попытка доставки в такой строке без отдельного механизма навсегда осталась бы `PENDING`. Решение — §4.3.
- Outbox-событие создаётся в транзакции команды с payload ровно `{requestId, version}` ([effects.ts:190-191](../apps/api/src/requests/intake/effects.ts#L190)). Квитанция `request_command_receipts` в той же транзакции хранит `version`, `resulting_status` и `outbox_id` ([effects.ts:192-194](../apps/api/src/requests/intake/effects.ts#L192)). Источник статуса для уведомления — эта квитанция (§3.7).
- Статус заявки меняется только через `updateRequestRow` ([store.ts:64-70](../apps/api/src/requests/intake/store.ts#L64)) с последующим `writeEffect`. Каждая смена статуса оставляет квитанцию.
- Каждый из трёх источников пишет ровно одну строку `request_channel_origins` (PK `request_id`): А2 при создании, А1 в `CompleteChannelLink` ([034](../prisma/migrations/20261203000100_p07_channel_link/migration.sql)) и А3 в `BindPhoneRequestEndpoint` (`created_event_id`, [035](../prisma/migrations/20261203000200_p07_preliminary_phone_intake/migration.sql)). Эта строка и есть закреплённый маршрут (§3.1).
- Статусы outbox закрыты: `PENDING`, `EXPANDED`, `FAILED`; `event_id` уникален ([migration 20261120000100:25-28](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L25)). У runtime есть `INSERT` на `outbox_events` ([там же:32](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L32)). Новые типы событий DDL не требуют.
- На момент проектирования `05` шли работы по `P07-04` (`20261204000100_p07_history_groups` и `20261204000200_p07_client_files`). В текущем рабочем дереве на 04.12.2026 оба этапа `P07-04` и `P07-05` приняты владельцем (`04.12.2026`, миграции `036–039`), при этом в дереве одновременно присутствуют незакоммиченные миграции `036–042` (`04a–06c`), а профиль P07 использует `P07_04_PINS` (`001..037`) и общий `P07_PINS` (`001..042`). По D93 коммит `05` выполняется после раздельного коммита `04`.
- Runtime по правилу проекта не получает табличных прав, только колоночные ([ядро §12.1](P07-CORE-CONTRACT.md#121-права-runtime-на-таблицы-миграций-025030)). DDL §6 следует этому правилу.

---

## 3. Маршрут, получатель и события (05a)

### 3.1. Источник маршрута

Отдельной таблицы маршрута нет. Маршрут заявки — её строка `foundation.request_channel_origins`: `provider`, `connection_id`, `endpoint_id`, `identity_id`, `binding_id`, `consent_id`. Строка неизменяема и единственна на заявку. Она пишется в той же транзакции, что и событие, установившее маршрут. Этим выполняется правило SPEC: «маршрут закрепляется один раз и не переезжает» ([SPEC 05, п. 1](P07-05-SPEC.md#определить-маршрут-и-отправить-уведомление)).

- **Нет строки — нет маршрута.** Телефонная заявка до привязки А3 и веб-заявка до привязки А1 обслуживаются в CRM. Событие завершается без попытки.
- **Получатель** — `origin.identity_id`. Принадлежность заявки не переписывается ни в 02, ни в 05.
- **Просмотр из другого бота** маршрут не меняет: строка неизменяема.

### 3.2. Событие, установившее маршрут

Версия `v_route` определяется по фактам БД:

```sql
SELECT o.request_id, o.provider, o.connection_id, o.endpoint_id, o.identity_id, o.binding_id, o.consent_id,
       coalesce(
         (SELECT r.version FROM foundation.request_command_receipts r WHERE r.event_id = o.created_event_id),   -- А3
         (SELECT r.version FROM foundation.channel_link_completions l
            JOIN foundation.request_command_receipts r ON r.event_id = l.event_id
           WHERE l.request_id = o.request_id),                                                                  -- А1
         (SELECT min(r.version) FROM foundation.request_command_receipts r WHERE r.request_id = o.request_id)  -- А2
       ) AS v_route
FROM foundation.request_channel_origins o WHERE o.request_id = $1;
```

События с `version < v_route` уведомлений не создают: они произошли до появления маршрута. Это закрывает случай backlog, обработанного уже после привязки.

### 3.3. Выбор аккаунта основной попытки (D77)

Аккаунт определяется в фазе A каждой попытки и записывается в неё неизменяемо (`endpoint_id`, `binding_id`):

1. `origin.endpoint_id`, если у него есть привязка `ACTIVE` к `origin.identity_id`.
2. Иначе — endpoint того же `origin.connection_id` с привязкой `ACTIVE` к той же идентичности и режимом `cross_channel_mode='ALLOWED'`, с наибольшим `channel_endpoints.last_seen_at` (при равенстве — меньший `id`). Режим `ALLOWED` обязателен: локальная привязка нового аккаунта не видит заявок исходного аккаунта ([ядро §2.8](P07-CORE-CONTRACT.md#28-что-видит-клиент-при-локальной-привязке)).
3. Иначе подходящего аккаунта нет: попытка сразу записывается `FAILED` с `failure_code='NO_ENDPOINT'` (§3.8).

Ключ доставки (§6, `notification_attempts_delivery_key`) — `(source_id, recipient_identity_id, purpose, attempt_kind)`. В нём нет `endpoint_id`. Если аккаунт сменился между двумя захватами одного события, существующая строка переиспользуется, и вторая основная попытка невозможна. Пока попытка `PENDING` и `in_flight=false` (внешней отправки ещё не было), фаза A заново выбирает аккаунт по пунктам 1–3 и обновляет `endpoint_id`, `connection_id` и `binding_id`. После `in_flight=true` аккаунт неизменяем (guard §6).

**Параметры `SendRoute`** ([контракт адаптеров §2](P07-ADAPTER-CONTRACT.md#2-разделённые-интерфейсы-адаптера)): `provider` и `connectionId` — подключения попытки; `endpointId` — `endpoint_id` попытки; `address` — `channel_endpoints.subject`, который адаптер отображает в адрес личного чата; `purpose='SERVICE'`; `routingGeneration` — `binding_version` привязки попытки; `idempotencyRef` — `reconciliation_key`. Адаптер выбирается портом по `connection_id`: `adapters.forConnection(connectionId)`.

### 3.4. Право связи

**Основная попытка** допустима, когда в транзакции фазы A под блокировками §4.6 выполнены все условия:

| Условие | Проверка |
|---|---|
| Привязка | Выбранная по §3.3 привязка `ACTIVE`, её `identity_id` = получатель |
| Endpoint и подключение | `channel_endpoints.state='ACTIVE'`, `channel_connections.state='ACTIVE'` |
| Согласие | Для `origin.consent_id` нет записи `REVOKED` в `consent_records` — та же проверка, что в P07-04 §3.4, п. 3. Смена редакции юридического документа уведомления не останавливает |
| Пользовательское взаимодействие | Endpoint создан входящим событием пользователя; блокировку бота платформа сообщает только при отправке (`BLOCKED`) |

**Текущий режим привязки.** Где правило требует режим `ALLOWED`, читается **текущая версия** привязки пары «endpoint — идентичность»: строка с наибольшим `binding_version` для этой пары, в том числе отозванная, если активной нет. Историческая строка `origin.binding_id` для этого не используется: при смене согласия создаётся новая версия привязки (ядро §2.7, `channel_binding_consent_changes` 033), и последнее решение клиента отражает только она.

**«Мессенджер с правом связи»** нужен для доступности галочки, выбора резерва и групповых копий. Это endpoint `E` идентичности `I`, у которого выполнены все условия:

- привязка `E→I` `ACTIVE` с режимом `cross_channel_mode='ALLOWED'`;
- `E` и его подключение `ACTIVE`;
- `E` **подтверждён для текущего номера** `I` (D79);
- мессенджеры считаются по различным `provider`.

`E` подтверждён для текущего номера, если у `I` есть открытый период `P` (`phone_identity_numbers.valid_to IS NULL`) и среди доказательств самого `E` есть доказательство этого номера:

```sql
EXISTS (SELECT FROM foundation.channel_proofs pr
        WHERE pr.endpoint_id = E.id AND pr.number_digest = P.number_digest)
```

Предикат не зависит от `bound_at`, поэтому новые версии привязки при смене согласия его не меняют. Доказательство, принятое при создании привязки, при смене номера тем же endpoint по Г3 и при ответе на вопрос D80, — одна и та же запись `channel_proofs`. Состояние доказательства (`FRESH`, `CONSUMED`, `EXPIRED`) не важно: предикат проверяет факт, что платформа подтвердила этот номер для аккаунта, а не право на новое действие. `channel_proofs.number_digest` и `phone_identity_numbers.number_digest` сравниваются в рамках действующего `digest_key_id` (как в `channel.ts` и `number-change.ts`); ротация digest-ключа требует отдельной переиндексации периодов и не входит в 05.

Если у `I` нет открытого периода (изолированная привязка без периода, P07-02 §5.1), предикат даёт `false`. Тогда резерв, общее обращение и обратный звонок недоступны (`CHANNEL_PROOF_REQUIRED`), а вопрос D80 не показывается.

Предикат реализуется SQL-функцией `foundation.p07_endpoint_number_current(endpoint_id, identity_id)` (`STABLE`, `SECURITY INVOKER`, `search_path=pg_catalog`). Его используют резерв, доступность галочки, групповые копии, вопрос D80, общее обращение и обратный звонок (§5.2, §5.3).

### 3.5. Галочка резерва в профиле номера (D78, D79)

Носитель — строка `foundation.identity_notification_settings(identity_id)`. Отсутствие строки означает «выключено, версия 0». Копий в заявках нет, поэтому новая заявка ничего не наследует: в момент решения о резерве читается текущая строка профиля.

| Величина | Правило |
|---|---|
| `available` | Не меньше двух мессенджеров с правом связи (§3.4). Используется как порог **включения** настройки (`SetReserveNotifications{ enabled: true } → 409 RESERVE_UNAVAILABLE`) и индикатор доступности в профиле |
| `effective` | `reserve_opt_in AND available` — индикатор профиля, что резерв обеспечен двумя живыми каналами. Решение об отправке резерва в фазе A (§4.5) проверяет **не** `available`, а `reserve_opt_in = true` и наличие хотя бы одного кандидата в другом `provider` с правом связи (D98) |
| Команда | `SetReserveNotifications{ enabled, expectedVersion }` от аутентифицированного endpoint с активной привязкой к `I`. При первом изменении `expectedVersion = 0` |
| Порядок | Блокировки §4.6 → чтение строки (её нет — версия 0) → при несовпадении `expectedVersion` ответ `412 PRECONDITION_FAILED` → если значение не меняется, возвращается текущее состояние без записи → при `enabled=true` и `available=false` ответ `409 RESERVE_UNAVAILABLE` → аудит → `INSERT` новой строки (`setting_version=1`) или `UPDATE` с `setting_version + 1` |
| Выключение без строки | Строка не создаётся, ответ `{ reserveOptIn: false, version: 0 }` |
| После Г3 | Строка не меняется. `available` пересчитывается по новому номеру, поэтому до подтверждения номера во втором мессенджере резерв не действует |
| Аудит | `audit_logs` с `operation='P07_SET_RESERVE_NOTIFICATIONS'` в той же транзакции |

Чтение профиля `GetNotificationSettings` возвращает `{ reserveOptIn, available, effective, version }`.

### 3.6. Вопрос об актуальности номера в другом боте (D80)

**Точка вызова.** Канальный сервис после проверки входящего события и квалификации действия пользователя (место, где растёт `last_seen_at`, [channel.ts:143-164](../apps/api/src/requests/intake/channel.ts#L143)) вызывает `evaluateNumberPrompt(endpointId)`. В композиции `T` его вызывает синтетический порт входящих событий тем же путём. Таблица входящих событий 043 для этого не нужна.

**Когда показывается.** Endpoint `E` с активной привязкой `B` к идентичности `I` получает вопрос, если одновременно верно:

- у `I` есть открытый период `P`, и его открыла смена номера `c` (`identity_number_changes.new_number_id = P.id`);
- `p07_endpoint_number_current(E, I) = false`.

`evaluateNumberPrompt` под блокировками §4.6 сначала проверяет устаревание строк этого endpoint в `state IN ('OPEN','DISMISSED')`: если `number_period_id` уже закрыт (`phone_identity_numbers.valid_to IS NOT NULL`) **или** у пары `(endpoint_id, identity_id)` нет **ни одной** `ACTIVE`-привязки, строка переходит в `STALE` с аудитом `P07_NUMBER_PROMPT_STALE` (поэтому смена режима согласия MAX `CONSENT_CHANGED`, заменяющая `binding_id`, не ломает вопрос). Устаревание проверяется лениво, при оценке и при ответе; транзакции Г3 и отзыва в P07-02 не меняются. Затем при соблюдении обоих условий выше функция вставляет строку `endpoint_number_prompts(id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id)` с `last_shown_at = NULL` и `ON CONFLICT DO NOTHING` (частичный индекс `WHERE state <> 'STALE'`). Если итоговая строка в `OPEN` и `(last_shown_at IS NULL OR last_shown_at <= clock_timestamp() - interval '24 hours')`, функция ставит `last_shown_at = clock_timestamp()` и возвращает `{ promptId, maskedNumber }` (номер читается через `foundation.p07_read_identity_phone_cell(I)` из миграции `036` с обязательной сверкой `row.id === P.id` до расшифровки + `PayloadKeySlots` `IDENTITY_PHONE`), и бот показывает вопрос. Иначе возвращается `null`.

**Команды.**

| Команда | Вход | Действие | Ответ и коды |
|---|---|---|---|
| `ConfirmNumberPrompt` | `promptId`, `proof: P07ChannelProof` | Сначала под блокировками §4.6 проверяется устаревание (`OPEN`/`DISMISSED` с закрытым периодом или без `ACTIVE`-привязки `(E, I)` → перевод в `STALE`, аудит `P07_NUMBER_PROMPT_STALE`, коммит, `409 CONFLICT`). Проверяется связь отправителя и свежесть доказательства по D61 до `recordProof` (несвежее → `409 CHANNEL_PROOF_STALE`), затем выполняется `recordProof`. Если вопрос уже `CONFIRMED` и повтор пришёл с тем же доказательством `(connection_id, endpoint_id, payload_sha256)`, возвращается исходный результат. Если digest равен `P.number_digest`, строка переходит `OPEN \| DISMISSED → CONFIRMED` с `proof_id`, аудит `P07_NUMBER_PROMPT_CONFIRMED`. Если digest **другой**: в первой транзакции при `state = 'OPEN'` строка переводится в `DISMISSED` (аудит `P07_NUMBER_PROMPT_DISMISSED`, коммит; если уже `DISMISSED` — `UPDATE` не выполняется), затем **во второй отдельной транзакции** доказательство передаётся в путь P07-02 (`replaceNumber` / Г3 для этого endpoint либо нейтральный `IDENTITY_CONFLICT`) — разделение транзакций исключает взятие шагов `2a`/`2b` после шага `5` (P07-04 §3.4) | Чужой вопрос → `404`. `STALE` → `409 CONFLICT`. Несвежее доказательство → `409 CHANNEL_PROOF_STALE` |
| `DismissNumberPrompt` | `promptId` | Ленивая проверка устаревания (как выше); при актуальности `OPEN → DISMISSED`, аудит `P07_NUMBER_PROMPT_DISMISSED` | Повтор над `DISMISSED` возвращает то же. Чужой вопрос → `404`. `STALE` → `409 CONFLICT` |

Подтвердить номер позже можно из профиля: это та же `ConfirmNumberPrompt` по последнему вопросу этого endpoint, в том числе в состоянии `DISMISSED` (переход `DISMISSED → CONFIRMED` разрешён). Подтверждение не расходует доказательство и не меняет привязку: `channel_proof_consumptions` (036) не затрагивается, и одно доказательство не может подтвердить два вопроса (`UNIQUE(proof_id)`). Тексты синтетические до Q18-2. В вопросе номер маскируется до двух последних цифр.

### 3.7. Какие события уведомляют и откуда берётся статус

Минимум, утверждённый по Q18-1: приём заявки и изменение статуса, который видит клиент. Источник статуса — квитанции, а **не** текущая карточка заявки:

```sql
SELECT cur.event_id, cur.request_id, cur.version, cur.resulting_status AS status,
       (SELECT p.resulting_status FROM foundation.request_command_receipts p
         WHERE p.request_id = cur.request_id AND p.version < cur.version
         ORDER BY p.version DESC LIMIT 1) AS previous_status
FROM foundation.request_command_receipts cur
WHERE cur.event_id = $1            -- lease.eventId
  AND cur.outbox_id = $2;          -- lease.id: строка outbox принадлежит этой квитанции
```

| Случай | Назначение (`purpose`) | Текст |
|---|---|---|
| `version < v_route` | — | Событие пропускается |
| `version = v_route` | `REQUEST_ACCEPTED`, `source_id = event_id` | Публичный номер и клиентский статус на этой версии |
| `version > v_route` и `map(previous_status) <> map(status)` | `STATUS_CHANGED`, `source_id = event_id` | Клиентский статус на этой версии |
| `version > v_route` и проекции равны | — | Смена только внутреннего статуса уведомления не создаёт |
| `map(status) = 'UNKNOWN'` | — | Не отправляется; закрывается тестом-оракулом ядра §8.2 |
| Попытки этого ключа ещё нет, а у того же получателя по той же заявке уже есть попытка `STATUS_CHANGED` (в любом состоянии) с большей `request_version` | — | Устаревшее изменение не создаётся. Правило применяется только до `INSERT`. Уже созданная попытка, в том числе вернувшаяся в `PENDING` после `RETRY`, доводится до конечного исхода по обычным правилам |

`map` — `CLIENT_STATUS_MAP` ядра. Два перехода подряд, записанные до запуска worker, дают две попытки, и в каждой свой статус версии, если они обработаны по порядку. Если более поздний переход обработан раньше, более ранний не создаётся. Текущий статус карточки не читается.

**Обработанные типы событий.** `REQUEST_EFFECT_RECORDED`, `REQUEST_READY_FOR_ASSIGNMENT`, `REQUEST_CALLBACK_INTENT` ([effects.ts:32-33](../apps/api/src/requests/intake/effects.ts#L32)): любой из них может изменить статус. Без маршрута обработчик завершает строку без попытки. Обработчик 05 — единственный потребитель этих типов. Если появится второй потребитель, ему понадобится отдельная схема разветвления: карта worker допускает один обработчик на тип.

**Исторический backlog.** Строки outbox этих трёх исходных типов с `created_at < notificationsSince` завершаются без попытки. Служебные типы 05 (§4.4, §4.5, §5.5) отсечке не подчиняются. Без заданной `notificationsSince` обработчики не регистрируются.

### 3.8. Исходы попытки

| Ситуация | Состояние | `failure_code` | Резерв допустим |
|---|---|---|---|
| Платформа приняла сообщение | `SENT`, `external_message_id`, `settled_by='SEND'` | — | — |
| `FAILED` + `PERMANENT` | `FAILED` | `PERMANENT` | да |
| `FAILED` + `BLOCKED` | `FAILED` | `BLOCKED` | да |
| `FAILED` + `RATE_LIMIT`/`TEMPORARY`, лимит очереди не исчерпан | остаётся `PENDING`, `in_flight=false`, строка outbox → `retry` | — | — |
| То же на последнем захвате (`lease.attemptCount >= OUTBOX_MAX_ATTEMPTS`) | `FAILED` | `RETRY_EXHAUSTED` | да |
| `UNKNOWN` или исключение адаптера | `UNKNOWN`, `settled_by='SEND'` | — | только после сверки `NOT_DELIVERED` |
| Нет подходящего аккаунта по §3.3 | `FAILED`, `settled_by='PRECHECK'`, `endpoint_id IS NULL` | `NO_ENDPOINT` | да |
| Привязка отозвана между выбором и отправкой | `FAILED`, `settled_by='PRECHECK'` | `REVOKED` | да |
| Подключение или endpoint не `ACTIVE` | `FAILED`, `settled_by='PRECHECK'` | `CHANNEL_NOT_READY` | да |
| Согласие заявки отозвано | `FAILED`, `settled_by='PRECHECK'` | `CONSENT_REVOKED` | **нет** |
| Захваты исчерпаны до отправки | `FAILED`, `settled_by='SWEEPER'` | `QUEUE_EXHAUSTED` | да |
| Захваты исчерпаны до создания попытки | Уборка создаёт попытку `FAILED`, `settled_by='SWEEPER'`, `endpoint_id IS NULL` (§4.3) | `QUEUE_EXHAUSTED` | нет: аккаунт не выбирался, доказанной недоставки по каналу нет |
| Захваты исчерпаны после начала отправки | `UNKNOWN`, `settled_by='SWEEPER'` | — | только после сверки |
| Уведомление `membership_notices` уже закрыто до отправки (`PENDING`, `in_flight=false`) | `FAILED`, `settled_by='PRECHECK'` | `NOTICE_EXPIRED` | **нет** |
| Сверка: `DELIVERED` | `SENT`, `settled_by='RECONCILE'` | — | — |
| Сверка: `NOT_DELIVERED` | `FAILED`, `settled_by='RECONCILE'` | `NOT_DELIVERED` | да |

Резерв в любом случае применяется только к назначениям `REQUEST_ACCEPTED`, `STATUS_CHANGED`, `STAFF_MESSAGE` и `INQUIRY_REPLY` владельца. Для групповых копий и `REMOVED_FROM_GROUP` резерва нет.

Адаптер обязан возвращать `FAILED` только при доказанном непринятии ([контракт адаптеров §2](P07-ADAPTER-CONTRACT.md#2-разделённые-интерфейсы-адаптера)). Неоднозначность, в том числе таймаут, — всегда `UNKNOWN`. **`UNKNOWN` автоматически не переотправляется.** Ручное уточнение сотрудником в 05 не входит. Шаблон рендерится в фазе A **до** записи `in_flight=true`. Локальная ошибка рендера — это сбой фазы A (повтор очереди), а не `UNKNOWN`.

### 3.9. Недоставка видна менеджеру

Серверная проекция `listUndeliveredNotifications(requestId)` определяет итоговый исход каждой тройки `(source_id, recipient_identity_id, purpose)` в два шага: **сначала** выбирает последнюю попытку среди **всех** состояний (резерв перекрывает основную), и **только затем** оставляет строки со `state IN ('FAILED','UNKNOWN')`:

```sql
WITH latest AS (
  SELECT DISTINCT ON (source_id, recipient_identity_id, purpose) *
    FROM foundation.notification_attempts
   WHERE request_id = $1
   ORDER BY source_id, recipient_identity_id, purpose,
            (attempt_kind = 'RESERVE') DESC, created_at DESC
)
SELECT * FROM latest WHERE state IN ('FAILED','UNKNOWN')
 ORDER BY created_at DESC;
```

При `PRIMARY = FAILED` и `RESERVE = SENT` проекция недоставку не показывает. Проверки прав те же, что у чтения карточки. Метрики дашборда закрыты ([dashboard/contract.ts:7-13](../apps/api/src/requests/dashboard/contract.ts#L7)), поэтому это поле карточки (`apps/api/src/requests/card/`) и очередь P07-06, а не новая метрика.

---

## 4. Outbox и worker (05a)

### 4.1. Точка встраивания

Второй очереди нет. Обработчики работают внутри действующего контракта очереди:

| Механизм | Действующее поведение | Использование в 05a |
|---|---|---|
| Захват | `FOR UPDATE SKIP LOCKED`, `PENDING`, `next_attempt_at <= now`, истёкший lease переиспользуется ([outbox-store.ts:43-58](../apps/api/src/infrastructure/outbox/outbox-store.ts#L43)) | Один worker на строку |
| Fencing | `lease_owner` + `lease_generation` + `lease_expires_at > clock_timestamp()` после блокировки ([outbox-store.ts:82-99](../apps/api/src/infrastructure/outbox/outbox-store.ts#L82)) | Потерявший lease обработчик не может записать исход |
| Повтор очереди | экспоненциальная задержка, `attempt_count` до 3 ([outbox-store.ts:20](../apps/api/src/infrastructure/outbox/outbox-store.ts#L20), [:72-80](../apps/api/src/infrastructure/outbox/outbox-store.ts#L72)) | Используется только для доказанного непринятия `RATE_LIMIT`/`TEMPORARY` (§3.8) и сбоев до отправки |
| Исчерпание | захват ставит `FAILED` без вызова обработчика ([outbox-store.ts:52-57](../apps/api/src/infrastructure/outbox/outbox-store.ts#L52)) | Закрывается уборкой §4.3 |

### 4.2. Требования к обработчику

**Владелец транзакции — `OutboxStore`.** Код очереди меняется в трёх точках:

```ts
// outbox-store.ts
export const OUTBOX_MAX_ATTEMPTS = 3;                // заменяет локальную константу maxAttempts
export type LeaseFinish = 'KEEP' | 'COMPLETE' | 'RETRY';

/**
 * Одна транзакция под тем же fencing, что и complete/retry:
 * BEGIN → SELECT … FOR UPDATE по (id, PENDING, owner, generation) → отдельный
 * SELECT lease_expires_at > clock_timestamp() → work(client) → финальная проверка:
 *   - при finish = 'COMPLETE' | 'RETRY': fenced UPDATE … AND lease_expires_at > clock_timestamp()
 *     (тот же SQL, что complete()/retry()); при rowCount !== 1 → ROLLBACK и { owned: false };
 *   - при finish = 'KEEP': фиксируется локальный монотонный момент measuredAtMs = performance.now()
 *     ДО финального SELECT GREATEST(0, floor(extract(epoch FROM (lease_expires_at - clock_timestamp())) * 1000))::int AS remaining_ms
 *     FROM foundation.outbox_events
 *     WHERE id = $1 AND status = 'PENDING' AND lease_owner = $2 AND lease_generation = $3
 *       AND lease_expires_at > clock_timestamp() + ($4::int * interval '1 millisecond')
 *     (где $4 = options?.minRemainingMs ?? 0); при отсутствии строки → ROLLBACK и { owned: false };
 * → COMMIT. Не владеет lease на входе → ROLLBACK и { owned: false }; исключение → ROLLBACK и проброс.
 */
withLease<T>(lease: OutboxLease,
  work: (client: PoolClient) => Promise<{ finish: LeaseFinish; value: T }>,
  options?: { readonly minRemainingMs?: number }
): Promise<{ owned: boolean; value?: T; leaseRemainingMs?: number; measuredAtMs?: number }>;

// outbox-worker.ts
export type OutboxHandler = (lease: OutboxLease, signal: AbortSignal) => Promise<void | 'SETTLED'>;
// 'SETTLED': обработчик сам завершил или вернул строку через withLease; worker не вызывает complete().
// void: прежнее поведение (complete после возврата, retry при исключении).
```

Обработчики без результата продолжают работать как прежде. Существующие тесты очереди не меняются, добавляются тесты `withLease` (§10).

**Протокол — три фазы, две транзакции.** Сетевой вызов внутри транзакции держал бы блокировку и не пережил бы сбой процесса.

| Фаза | Транзакция | Что происходит |
|---|---|---|
| A. Подготовка | `withLease(lease, work, { minRemainingMs: sendGuardMarginMs })` (`KEEP` или `COMPLETE`) | Блокировки §4.6. Чтение квитанции и маршрута (§3.2, §3.7). Если уведомлять нечего — `COMPLETE`. `INSERT … ON CONFLICT (delivery key) DO NOTHING`, затем `SELECT … FOR UPDATE` попытки. Для исходного события в той же транзакции ставятся строки групповых копий (§5.5). Существующая попытка `SENT`/`FAILED`/`UNKNOWN` → `COMPLETE`. `PENDING` с `in_flight=true` → `UNKNOWN` (`settled_by='RECOVERY'`), при `canReconcile` ставится сверка (§4.4), затем `COMPLETE`. `PENDING` с `in_flight=false` → повторный выбор аккаунта (§3.3). Право связи (§3.4) не выполнено → `FAILED` по §3.8, при допустимости ставится резерв (§4.5), затем `COMPLETE`. Иначе рендер шаблона, `in_flight=true`, `KEEP` (при оставшемся времени lease `<= sendGuardMarginMs` откатывается) |
| B. Отправка | нет | Перед вызовом вычисляются `rawBudgetMs = sendDeadlineMs - performance.now()` и целый тайм-аут `timeoutMs = Math.floor(Math.min(rawBudgetMs, sendTimeoutMs))` (округление вниз до целых миллисекунд: `AbortSignal.timeout()` в Node.js бросает `ERR_OUT_OF_RANGE` на дробных значениях). Если `signal.aborted` или `timeoutMs < 1`, worker **теряет право вызывать `adapter.send`**: не вызывает `send` и пытается в отдельной `withLease(lease, …, { minRemainingMs: 0 })` с `KEEP` сбросить `in_flight=false`. Иначе вызывается `adapter.send(route, message, sendSignal)`, где `route.idempotencyRef = message.reconciliationKey = attempt.reconciliation_key` и `sendSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])` (`timeoutMs >= 1`, `sendTimeoutMs <= leaseMs - sendGuardMarginMs`) |
| C. Запись | `withLease`, `finish='COMPLETE'` или `'RETRY'` | `SELECT … FOR UPDATE` попытки (`PENDING`, `in_flight=true`). Исход по §3.8, `in_flight=false`. В той же транзакции ставятся сверка (§4.4) или резерв (§4.5) и завершается строка |

Временны́е инварианты очереди (по умолчанию `leaseMs = 30_000`, `sendGuardMarginMs = 5_000`, `sendTimeoutMs = 20_000`, `reconcileDelayMs = 60_000`; в `T` параметры конфигурируемы для быстрых тестов с сохранением неравенств): `sendGuardMarginMs > 0`, `sendTimeoutMs <= leaseMs - sendGuardMarginMs`, `reconcileDelayMs >= leaseMs + sendTimeoutMs`.

Обработчик всегда возвращает `'SETTLED'`. Если `withLease` вернул `owned=false`, ничего не записано: следующий захват увидит `in_flight=true` и переведёт попытку в `UNKNOWN` (или при `in_flight=false` повторит фазу A).

| Сбой | Состояние после | Следующий захват |
|---|---|---|
| До или внутри A, либо `withLease(KEEP)` вернул `owned=false` | Попытки нет либо `in_flight=false`; outbox `PENDING` | Повторяет A и отправку: внешней доставки не было |
| Пауза между A и B (`timeoutMs < 1`) или остановка worker до B | `send` не вызывается; сброс `in_flight=false` в `withLease(KEEP)` либо `in_flight=true` при потере lease | Повторная отправка после сброса либо консервативный `UNKNOWN` + сверка после окна `reconcileDelayMs` |
| Между B и C, внутри C, потеря lease в C | `in_flight=true`, outbox `PENDING` | `UNKNOWN` (`RECOVERY`), без слепого повтора |
| Исчерпание захватов в любой точке | outbox `FAILED`, попытка `PENDING` | Уборка §4.3 |
| После C | Попытка терминальна, outbox `EXPANDED` или вернулась в `retry` | Ничего, либо повтор отправки после доказанного непринятия |

**Ключ сверки.** `reconciliation_key = hex(sha256('p07-reconcile-v3' | source_id | recipient_identity_id | purpose | attempt_kind))`. Состав совпадает с ключом доставки и не зависит от аккаунта (D77). Ключ известен до отправки и сохраняется в фазе A вместе со строкой. Тест: два получателя одного события дают разные ключи, смена аккаунта ключ не меняет.

**Payload outbox не расширяется.** Всё читается из БД в транзакции фазы A. Строка outbox не может принадлежать чужой квитанции: проверка `cur.outbox_id = lease.id` (§3.7).

**Регистрация.** `WorkerModule.register` принимает необязательный порт уведомлений `{ adapters, templates, notificationsSince, payloadDecryptor? }`, где `adapters.forConnection(connectionId)` возвращает адаптер подключения, а `payloadDecryptor` (для 05b) расшифровывает конверты `wrapped_dek` из `request_message_payloads` и `inquiry_replies` (по образцу `preliminary-envelope.ts`, не `PayloadKeySlots`). Порт есть только в композиции `T`, где он синтетический. Без порта карта пуста, как сейчас. Одна строка outbox всегда обслуживает ровно одну попытку: владельцу, резерв, сверку, одну групповую копию или одно уведомление об удалении.

### 4.3. Уборка после исчерпания захватов

Уборка живёт в модуле уведомлений (`apps/api/src/notifications/sweeper.ts`, функция `settleExhaustedNotifications(pool, ports, limit = 50)`), а не в `OutboxStore` (технический стор остаётся без доменных портов и продолжает работать на `S3`). `OutboxWorker` вызывает её на `maintenancePool` раз в 60 секунд (так же, как обслуживание А1.2, [outbox-worker.ts:75-79](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L75)) **только** при переданном порте уведомлений (в композиции `T` на профиле `P07`). Оба шага сначала читают батч `id` (`LIMIT 50`), затем обрабатывают **по одной строке в отдельной транзакции** по порядку §4.6 (исключает инверсию блокировок внутри батча).

**Шаг 1 — попытки, оставшиеся `PENDING`:** выборка `id` из `notification_attempts a JOIN outbox_events o ON o.id = a.outbox_event_id WHERE a.state = 'PENDING' AND o.status = 'FAILED' ORDER BY a.created_at LIMIT $1`. В транзакции одной строки (`FOR UPDATE OF a SKIP LOCKED`):

- `in_flight=true` → `UNKNOWN`, `settled_by='SWEEPER'`; при `canReconcile` ставится сверка;
- `in_flight=false` → `FAILED`, `failure_code='QUEUE_EXHAUSTED'`, `settled_by='SWEEPER'`; при допустимости ставится резерв;
- для `P07_MEMBERSHIP_REMOVED_NOTICE` в той же транзакции условно закрывается `membership_notices` (`UPDATE … WHERE id = $1 AND state = 'PENDING'`) по таблице §5.5 (не дожидаясь 72 ч `membership_notices_expire`); если запись уже закрыта, обновление пропускается и в аудит пишется `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`.

**Шаг 2 — строки, исчерпанные до создания попытки.** Выборка `id` из `outbox_events o` со `status = 'FAILED'` типов 05 (исходные типы §3.7, а также `P07_NOTIFICATION_COPY`, `P07_CLIENT_MESSAGE`, `P07_INQUIRY_REPLY`), у которых нет записи в `notification_attempts` по `outbox_event_id` **и** нет записи в `foundation.notification_outbox_skips` (`ORDER BY o.created_at LIMIT $1`). `P07_NOTIFICATION_RESERVE` исключён (основная `FAILED` уже видна менеджеру в §3.9), `P07_NOTIFICATION_RECONCILE` исключён (попытка уже `UNKNOWN`), `P07_MEMBERSHIP_REMOVED_NOTICE` исключён (закрывается `membership_notices_expire`). В транзакции одной строки по §4.6 уборка вычисляет назначение и получателя тем же кодом, что и фаза A:

- если уведомлять нечего (`NO_ROUTE`, `BEFORE_ROUTE`, `BACKLOG`, `NO_STATUS_CHANGE`, `SUPERSEDED`, `COPY_INELIGIBLE` и т. п.) — вставляется маркер `INSERT INTO foundation.notification_outbox_skips(outbox_event_id, reason) ... ON CONFLICT DO NOTHING`, чтобы строка больше не попадала в `LIMIT 50` и не вызывала зацикливания;
- иначе вставляется попытка `FAILED`/`QUEUE_EXHAUSTED` с `settled_by='SWEEPER'` и `endpoint_id IS NULL` (резерв не ставится: аккаунт не выбирался, доказанной недоставки по каналу нет).

Строка outbox `FAILED` не имеет lease и терминальна, поэтому уборка не конкурирует с живым обработчиком. В результате ни одна попытка не остаётся `PENDING` навсегда, потерянное уведомление видно менеджеру (§3.9), а отложенные строки не блокируют очередь. Каждый захват, прерванный остановкой worker, расходует попытку очереди — исход всё равно фиксируется уборкой.

### 4.4. Сверка неизвестного исхода

`canReconcile = capabilities.deliveryStatusQuery && capabilities.reconciliationKeySupport` ([контракт адаптеров §2](P07-ADAPTER-CONTRACT.md#2-разделённые-интерфейсы-адаптера)).

- Сверка ставится строкой outbox типа `P07_NOTIFICATION_RECONCILE` с `event_id = md5('p07-reconcile|' || attempt.id)::uuid`, payload `{attemptId}` и **отложенным стартом** `next_attempt_at = clock_timestamp() + ($reconcileDelayMs::int * interval '1 millisecond')` (`INSERT … ON CONFLICT (event_id) DO NOTHING`), где `reconcileDelayMs >= leaseMs + sendTimeoutMs`. Строка пишется в транзакции, записавшей `UNKNOWN`.
- Отрицательный ответ `NOT_DELIVERED` разрешает постановку резерва только по истечении этого окна, когда прежний worker уже гарантированно потерял право стартовать `send`, а его `sendSignal` истёк.
- Фаза A сверки повторно проверяет, что попытка ещё `UNKNOWN` и оба флага адаптера на месте. Фаза B вызывает `queryDelivery(route, { reconciliationKey, externalMessageId })` вне транзакции. Фаза C пишет исход: `DELIVERED` → `SENT` (`settled_by='RECONCILE'`, `external_message_id`, если он известен); `NOT_DELIVERED` → `FAILED`/`NOT_DELIVERED` и, при допустимости, резерв; `UNKNOWN` → без изменений. Сверка никогда не вызывает `send`.
- Сбой сверки повторяется очередью. После исчерпания попытка остаётся `UNKNOWN`: это честный конечный исход.

Внешний идентификатор при `UNKNOWN` разрешён (DDL §6, `notification_attempts_external_check`): его можно сохранить, если платформа его вернула, и передать в `DeliveryQuery.externalMessageId`. `SENT` без внешнего идентификатора допустим только при `settled_by='RECONCILE'`, потому что `DeliveryStatus` идентификатора не содержит.

### 4.5. Резерв

- Резерв ставится строкой outbox `P07_NOTIFICATION_RESERVE` с `event_id = <id основной попытки>` и payload `{attemptId}`. Строка пишется в той же транзакции, что и `FAILED` основной попытки с допустимым кодом (§3.8). Уникальность `event_id` даёт не больше одного резерва на основную попытку.
- **Фаза A резерва.** Основная попытка должна быть `FAILED` с допустимым кодом. Под блокировками §4.6 (включая шаг 5 `p07_identity_lock_key`) **повторно проверяется право на обработку**: для назначений заявки (`REQUEST_ACCEPTED`, `STATUS_CHANGED`, `STAFF_MESSAGE`) для `origin.consent_id` не должно быть записи `REVOKED` в `consent_records`. Если согласие отозвано после постановки строки `P07_NOTIFICATION_RESERVE`, резерв не создаётся и не отправляется: строка outbox завершается `COMPLETE`, пишется аудит `P07_NOTIFICATION_RESERVE_CANCELLED` (`reason = 'CONSENT_REVOKED'`), а основная попытка остаётся `FAILED` и видна менеджеру. Далее проверяется, что в профиле получателя включена галочка (`identity_notification_settings.reserve_opt_in = true`); порог `available >= 2` при отправке резерва не требуется (D98). **Текущий режим** привязки (§3.4) пары «аккаунт основной попытки — получатель» должен быть `ALLOWED`. Если аккаунта у основной попытки нет (`NO_ENDPOINT`), берётся пара `origin.endpoint_id`, для ответа на обращение — `callback_requests.endpoint_id`. Иначе заявка не раскрывается в другом мессенджере: после отзыва межканального согласия резерва нет, после его выдачи резерв снова возможен. Кандидаты — мессенджеры с правом связи (§3.4), чей `provider` отличается от `provider` основной попытки (или маршрута). Выбирается кандидат с наибольшим `last_seen_at` (при равенстве — меньший `id`). Нет галочки или кандидата → строка завершается без попытки. Основная попытка остаётся `FAILED` и видна менеджеру.
- Дальше всё идёт по фазам A–C (§4.2) с `attempt_kind='RESERVE'`. Исход резерва окончательный: второго резерва нет.
- Guard `notification_attempts_guard` дополнительно запрещает вставку `RESERVE`, если основной попытки того же ключа нет в состоянии `FAILED` с допустимым кодом. Так правило «резерв только после доказанной недоставки» держится и в БД.

### 4.6. Блокировки

Все пути 05 соблюдают единый порядок P07-04 §3.4 (D93): шаги, которые не нужны, пропускаются, но оставшиеся никогда не переставляются. Внутри `withLease` блокировка строки `outbox_events FOR UPDATE` всегда берётся до шага 1; другие пути P07 существующие строки `outbox_events` не блокируют (делают только `INSERT`), поэтому циклов нет.

| Путь | Шаги P07-04 §3.4 | Затем |
|---|---|---|
| Фаза A и уборка (владелец, резерв, сверка, ответы) | 1 (shared-блокировка подключений маршрута и кандидатов, по возрастанию `connectionId`) → 3 `channel_endpoints FOR SHARE` → 4 `endpoint_bindings`, `phone_identity_numbers FOR SHARE` → 5 `p07_identity_lock_key(recipientIdentityId)` | Строка `notification_attempts FOR UPDATE`; `identity_notification_settings` читается без блокировки |
| Постановка и фаза A `P07_NOTIFICATION_COPY` | 1 → 3 → 4 → 5 `p07_identity_lock_key` (владелец и получатели по возрастанию `id`) → 7 `requests FOR SHARE` → 8 `history_groups`, `history_group_memberships`, `identity_visibility_settings FOR SHARE` | `notification_attempts FOR UPDATE` |
| `P07_MEMBERSHIP_REMOVED_NOTICE` (фаза A/C и шаг 1 уборки) | 1 → 3 → 4 → 5 | `membership_notices FOR UPDATE` → `notification_attempts FOR UPDATE` |
| Фаза C (основная/резерв/ответы) | Блокировки подключений не нужны: право связи уже проверено в фазе A | `notification_attempts FOR UPDATE` |
| `SetReserveNotifications`, `evaluateNumberPrompt`, `ConfirmNumberPrompt`, `DismissNumberPrompt` | 1 → 3 → 4 → 5 `p07_identity_lock_key(I)` | `identity_notification_settings` / `endpoint_number_prompts FOR UPDATE` |
| Клиентские команды 05b | 1 → 3 → 4 → 5 → 7 `requests FOR SHARE` (если есть заявка) → 8 группа и настройки `FOR SHARE` (групповая заявка) | `callback_requests FOR UPDATE`, вставки |
| Команды сотрудника по задаче | 1 (подключение задачи) → 3 → 4 → 5 (идентичность задачи) → 7 (если есть заявка) | `callback_requests FOR UPDATE` |
| `SendStaffMessage` | — | 7 `requests FOR SHARE` → вставки `request_messages`, `request_message_payloads`, `outbox_events` |

Если набор подключений изменился после ожидания, транзакция откатывается и повторяется целиком (P07-04 §3.4, п. 4). Отзыв привязки, приостановка подключения и Г3 берут те же ключи, поэтому проверки 05 сериализованы с ними. Отзыв, произошедший после фазы A, но до отправки, — это «отзыв между попытками»: он действует на следующую попытку.

---

## 5. Переписка, обращения и обратный звонок (05b)

### 5.1. Переписка по заявке

| Правило | Реализация |
|---|---|
| Клиентское и внутреннее разделены | `request_messages.visibility` = `CLIENT` \| `INTERNAL`; клиентская проекция читает только `CLIENT` |
| Внутренние комментарии CRM | `p06_crm.comments` остаётся staff-only ([comments.ts:55-65](../apps/api/src/requests/card/comments.ts#L55)) и в `request_messages` не копируется |
| Тело шифруется | Отдельная таблица `request_message_payloads` (одна строка на сообщение, `message_id UNIQUE`) в формате `inquiry_payloads`: ключ, обёрнутый DEK, nonce, шифртекст, тег и `aad_context` со строгими доменами AAD `p07/msg/v1/<env>/<requestId>/<messageId>` (и отдельным `p07/msg-wrap/v1/...` для DEK). Таблица `request_payload_cells` не используется: у неё `UNIQUE(request_id, kind, revision)` и собственные ревизии `DETAILS` заявки |
| Повтор | `principal` + `idempotency_key` + HMAC-отпечаток, как в P05 ([effects.ts:144-155](../apps/api/src/requests/intake/effects.ts#L144), [:177](../apps/api/src/requests/intake/effects.ts#L177)); в отпечаток входят операция, ключ, заявка, `ifMatch`/`expectedVersion` и текст. Поиск по `(request_id, principal, idempotency_key)` и сверка отпечатка выполняются **до** сравнения `If-Match`/`expectedVersion` с текущей версией заявки ([service.ts:1393-1406](../apps/api/src/requests/intake/service.ts#L1393)); другое содержимое → `409 IDEMPOTENCY_KEY_REUSED` |
| Версия | Для новой записи `request_version` фиксирует `requests.row_version` после проверки композитного `If-Match: "p07-…"` для клиента (P07-04 §6.3) или `expectedVersion` для `SendStaffMessage`; устаревшая или несовпадающая версия на **новой** команде → `412 PRECONDITION_FAILED` |
| Аудит | `audit_id` обязателен и пишется до раскрытия тела |
| Чтение клиентом (`ListClientMessages{ requestHandle }`) | Через `authorizeClientRead` (`requestLock: 'SHARE'`): собственная заявка — всегда; чужая групповая — после проверки актуальности `requestHandle` (`endpointId`, `identityId`, `ownerIdentityId`, `accessEpoch` по [card.ts:446-453](../apps/api/src/history/projection/card.ts#L446)) и при `auth.settings.messagesVisible = true` ([P07-04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа), [§6.1](P07-04-CONTRACT.md#61-явный-список-полей)); недоступная заявка, чужой/устаревший `requestHandle` или `messages_visible = false` → `404 NOT_FOUND` (в карточке — `messages = null`). Заголовок `If-Match` не требуется; отдаёт только `visibility = 'CLIENT'` |
| Запись клиентом (`SendClientMessage{ requestHandle, ifMatch, text, idempotencyKey }`) | Вызывает `authorizeClientRead` (`requestLock: 'SHARE'`), а **не** `authorizeClientCommand`, т. к. [authorize.ts:706-711](../apps/api/src/history/access/authorize.ts#L706) проверяет `manage_allowed` до `requestHandle`/`accessEpoch` и `messages_visible`. Порядок проверок строгий (по образцу P05 [service.ts:1393-1406](../apps/api/src/requests/intake/service.ts#L1393)): (1) базовый доступ `authorizeClientRead` → иначе `404 NOT_FOUND`; (2) актуальность `requestHandle` (`endpointId`, `identityId`, `ownerIdentityId`, `accessEpoch` по [card.ts:446-453](../apps/api/src/history/projection/card.ts#L446)) → иначе `404 NOT_FOUND`; (3) для чужой заявки (`accessBasisKind !== 'OWN'`): `auth.settings.messagesVisible` → при `false` всегда `404 NOT_FOUND` (в том числе при `manage_allowed = false`); (4) для чужой заявки: `accessBasisKind === 'GROUP' && auth.settings.manageAllowed` → иначе `403 FORBIDDEN`; (5) `ifMatch === undefined` → `428 PRECONDITION_REQUIRED` ([card.ts:455-457](../apps/api/src/history/projection/card.ts#L455)); (6) **повтор до проверки текущей версии:** поиск в `request_messages` по `(request_id, principal, idempotency_key)` — при совпадении HMAC-отпечатка возвращаются исходные `messageId` и `taskId` (из `request_message_tasks`), даже если версия заявки или `cardETag` уже изменились (и даже если исходная задача закрыта), при несовпадении → `409 IDEMPOTENCY_KEY_REUSED`; (7) **только для новой записи:** `ifMatch !== auth.cardETag` → `412 PRECONDITION_FAILED` |
| Права сотрудника | Чтение и запись — `requests.read` в городе заявки (D97). Для `SendStaffMessage` после проверки прав города (`404`) повтор по `(request_id, principal, idempotency_key)` также проверяется **до** `expectedVersion === requests.row_version` (`412`). Каждое сообщение пишет аудит |
| Сообщение менеджера клиенту | `author_kind='STAFF'`, `visibility='CLIENT'`. В той же транзакции пишется строка outbox `P07_CLIENT_MESSAGE` (`event_id = message.id`, payload `{messageId}`), доставка `purpose='STAFF_MESSAGE'` идёт по маршруту заявки (§5.5) |
| Внутреннее сообщение | `author_kind='STAFF'`, `visibility='INTERNAL'`; outbox не пишется. Клиент (`author_kind='C'`) писать `INTERNAL` не может (CHECK §6.2) |

### 5.1.1. Связь сообщения с задачей (D64, уточнено D99)

Решение владельца — отдельная таблица связей `request_message_tasks` (D64): задача может собирать несколько сообщений одного обращения, а структура «многие-ко-многим» (`UNIQUE (message_id, callback_request_id)`) сохраняется на будущее. По D99 в 05b отдельной команды повторного открытия задачи из прежнего сообщения не вводится: после закрытия задачи клиент отправляет новое сообщение, которое создаёт новую задачу, а повтор исходного сообщения возвращает исходную закрытую задачу. (Если в последующих срезах появится явная команда переоткрытия, её задача получит собственный ключ идемпотентности операции, а не `request_messages.id`.)

1. **Создание задачи и связи — одна транзакция с сообщением.** Задача `REQUEST_INQUIRY`, созданная сообщением, берёт `fingerprint_key_id` и `fingerprint` этого сообщения, `endpoint_id`/`binding_id` его автора, а в `callback_requests.idempotency_key` записывает `request_messages.id` (исключает межзаявочную коллизию `23505` в `callback_requests_idempotency_key`; повтор сообщения разрешается через `request_messages` + `request_message_tasks`). Для неё пишется отдельная запись аудита `P07_CREATE_CONTACT_TASK` (`audit_id` уникален). Город — город заявки.
2. **`CREATED_TASK`** обозначает исходное сообщение задачи. **`ATTACHED_TO_OPEN_TASK`** связывает новое сообщение с открытой задачей той же идентичности и заявки. Составные FK проверяют обе стороны. Открытая задача `REQUEST_INQUIRY` одна на пару `(identity_id, request_id)`.
3. **Повтор** возвращает исходные идентификаторы. Конкурент, проигравший вставку открытой задачи, перечитывает её под блокировкой и присоединяет сообщение, пока задача открыта. Порядок блокировок — §4.6.
4. **После закрытия** новое сообщение создаёт новую задачу. Повтор исходной операции возвращает исходную закрытую задачу.
5. **Удаление запрещено** (`ON DELETE RESTRICT`, без `UPDATE`/`DELETE` для runtime).

### 5.2. Общее письменное обращение

1. `kind='GENERAL_INQUIRY'`, `request_id IS NULL`.
2. Нужна действующая связь endpoint из проверенного события с идентичностью, и `p07_endpoint_number_current(E, I)` должен быть истинным. Иначе — `403 CHANNEL_PROOF_REQUIRED`: бот предлагает подтвердить номер, а текст и задача не сохраняются. После подтверждения клиент отправляет обращение явно.
3. Город — по D82 (§5.4).
4. Текст шифруется в `inquiry_payloads` (формат ячейки со строгим доменом AAD `p07/inq/v1/<env>/<taskId>` и wrap-AAD `p07/inq-wrap/v1/...`; для `inquiry_replies` — `p07/rep/v1/<env>/<taskId>/<replyId>` и `p07/rep-wrap/v1/...`). `request_payload_cells.request_id` обязателен ([migration.sql:110-136](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L110)), поэтому нужна отдельная таблица.
5. Разрешение на звонок не создаётся: это отдельный факт (D83).
6. Повтор проверяется по `(endpoint_id, kind, idempotency_key)` и отпечатку даже после закрытия задачи, с повторной проверкой доступа. Открытое общее обращение одно на идентичность → `409 INQUIRY_ALREADY_OPEN`.
7. Ответ менеджера — по D87 (§5.5). Если менеджер решает оформить заявку, он делает это отдельно по правилам А3 (03b). Автоматического переноса текста обращения в заявку и связи задачи с заявкой в 05b нет.
8. **Срок хранения.** Обезличивание `inquiry_payloads`, `inquiry_replies` и `request_message_payloads` по общему сроку D13 в 05b не реализуется. Таблицы append-only, а в композиции `T` хранятся только синтетические данные. Процедура обезличивания (`SECURITY DEFINER`, по образцу `intake_preliminary_purge`) — обязательное условие допуска 05b к реальным данным. Её владелец — срез хранения и удаления ПД P07, это фиксируется в плане.

### 5.3. Обратный звонок

| Правило | Реализация |
|---|---|
| Кто может | Endpoint с активной привязкой, у которого `p07_endpoint_number_current(E, I)` истинно. Иначе — `403 CHANNEL_PROOF_REQUIRED` |
| Заявка | Необязательна (D81). Если указана, она должна быть доступна клиенту по правилам чтения карточки (своя или групповая по P07-04). Иначе `404` |
| Разрешение на звонок (D83) | Команда `RequestCallback{ requestHandle?, cityId?, numberPeriodId, confirmCallToOwnNumber: true, idempotencyKey }`. На клиентской границе заявка адресуется только непрозрачным `requestHandle` (P07-04b §6.1–6.2), который сервер разворачивает в `request_id` через `CLIENT_HANDLE_AEAD`. Бот показывает маскированный номер текущего периода. `numberPeriodId` обязан совпасть с открытым периодом, иначе `409 CONFLICT`, и бот показывает новый номер. В задаче сохраняются `call_number_period_id`, `binding_id` и `call_permission_at`. Других источников разрешения нет: `phone_permission_events` P05 не используются |
| Срок действия разрешения | Пока задача `OPEN`/`ASSIGNED`, привязка `binding_id` `ACTIVE` и период `call_number_period_id` открыт. Это проверяется при взятии задачи и при раскрытии номера. Нарушение → задача `CANCELLED`/`ACCESS_LOST` в той же транзакции и `409 CALLBACK_PERMISSION_LOST` |
| «Не звонить» (D84) | `DO_NOT_CALL` заявки **не** блокирует явную просьбу. В задаче ставится `call_policy_override=true`, менеджер видит отметку. Политика заявки и предикат `callAllowed` ([ядро §6.3](P07-CORE-CONTRACT.md#63-предикат-права-на-звонок)) не меняются |
| Номер звонка | Всегда номер инициатора из `call_number_period_id`, даже по групповой заявке. Номер из контакта заявки не используется |
| Одна открытая задача | Частичный уникальный индекс `(identity_id, kind)` для `CALLBACK` при `state IN ('OPEN','ASSIGNED')` → `409 CALLBACK_ALREADY_OPEN` |
| Лимит (D85, D95) | Не больше `L` строк `kind='CALLBACK'` на `identity_id` с `created_at > clock_timestamp() - interval '24 hours'`. Сверх лимита → `429 QUOTA`. Отозванные и закрытые задачи считаются. Счёт идёт по идентичности, поэтому смена номера по Г3 его не обнуляет, а новая история на перевыданном номере (Б4) — это другая идентичность со своим счётом. `L` читается из порта политики `contactTaskPolicy(): { callbackDailyLimit: number; revision: string }`, по умолчанию `{ 3, 'default' }`. Значение задаёт администратор в «Настройки → Клиентские каналы» (P07-06, 06a): целое от 1 до 20, с причиной, версией и аудитом, действует только вперёд. До появления этой настройки порт возвращает значение по умолчанию |
| Сериализация | Порядок §4.6 (шаг 5 — `p07_identity_lock_key(I)`) до проверки лимита и вставки |
| Отзыв клиентом | `WithdrawContactTask{ taskId }` от любого endpoint с активной привязкой к той же идентичности → `CANCELLED`/`WITHDRAWN`. Повтор над уже отозванной задачей возвращает тот же результат, поэтому отдельный журнал повтора не нужен |
| Веб и совместимость | В обычном режиме новые веб-вызовы `CreateCallback`/`ChooseCallback` закрыты. Профиль callback-only допускает `CreateCallback` в composition `R` после release-проверки P07-06. Composition `T` сохраняет oracle и replay. `CALLBACK_REQUIRED` остаётся метрикой P05, задачи 05b учитываются отдельно ([dashboard/store.ts:36-37](../apps/api/src/requests/dashboard/store.ts#L36)) |

Строки workflow `CreateCallback` для `F`/`S` ([registry.ts:298-302](../apps/api/src/requests/workflow/registry.ts#L298)) и `ChooseCallback` для `C` ([registry.ts:415-418](../apps/api/src/requests/workflow/registry.ts#L415)) не переписываются. Бот-команда — не команда workflow заявки: она не меняет статус и версию заявки.

### 5.4. Маршрутизация и обработка задач (D82, D86)

**Город задачи** (`callback_requests.city_id`, `city_source`):

| Случай | Город | `city_source` |
|---|---|---|
| Задача по заявке | `requests.city_id` | `REQUEST` |
| Без заявки, у идентичности есть собственные заявки | `city_id` собственной заявки (`request_channel_origins.identity_id = I`) с наибольшим `requests.created_at` | `LAST_REQUEST` |
| Без заявки, собственных заявок нет | `cityId` из команды. Бот показывает активные обслуживаемые города. Неактивный или отсутствующий город → `400 INVALID_REQUEST` | `CLIENT_CHOICE` |

Если у клиента есть собственные заявки, `cityId` в команде запрещён (`400 INVALID_REQUEST`): город определяет сервер.

**Права сотрудника.** Все операции с задачей требуют `requests.read` в городе задачи — те же правила города, что у реестра. Новых кодов каталога разрешений нет, поэтому `P07_CATALOG_CODES` не меняется. Для задачи по заявке дополнительно действуют правила видимости заявки в P06 ([ядро §9](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06)). Чужой город → `404`.

**Состояния.**

```mermaid
stateDiagram-v2
    [*] --> OPEN
    OPEN --> ASSIGNED: TakeContactTask
    ASSIGNED --> OPEN: ReturnContactTask (только взявший)
    ASSIGNED --> CLOSED: CloseContactTask (только взявший, с итогом)
    OPEN --> CANCELLED: WithdrawContactTask / ACCESS_LOST
    ASSIGNED --> CANCELLED: WithdrawContactTask / ACCESS_LOST
```

| Команда | Кто | Проверки | Результат |
|---|---|---|---|
| `ListContactTasks{ cityId, state? }` | сотрудник | `requests.read` в городе | Список без тел и номеров |
| `TakeContactTask{ taskId, expectedVersion }` | сотрудник | `OPEN`, версия совпадает; для `CALLBACK` — срок действия разрешения | `ASSIGNED`, `assignee_staff_id`; при конкуренции побеждает один, второй получает `409 CONFLICT` |
| `ReturnContactTask{ taskId, expectedVersion }` | взявший | `ASSIGNED` на себя | `OPEN`, исполнитель очищен |
| `CloseContactTask{ taskId, expectedVersion, outcome }` | взявший | `CALLBACK`: `REACHED`, `NOT_REACHED`, `DUPLICATE`; обращения: `ANSWERED`, `DUPLICATE` | `CLOSED`, `closed_by_staff_id` = исполнитель |
| `ReadContactTask{ taskId }` | сотрудник города | — | Контекст, тело обращения и для `GENERAL_INQUIRY` список `inquiry_replies` с итоговым исходом доставки из `notification_attempts` по `source_id = reply.id` (сначала выбирается последняя попытка среди всех состояний по `(attempt_kind = 'RESERVE') DESC, created_at DESC`, затем читается её `state`, поэтому `PRIMARY = FAILED` + `RESERVE = SENT` показывается как `SENT`); аудит `P07_READ_CONTACT_TASK` до расшифровки |
| `ReadCallbackNumber{ taskId }` | взявший | `CALLBACK`, срок действия разрешения | Под блокировками §4.6 (включая шаг 5 `p07_identity_lock_key(task.identity_id)`) вызывается `foundation.p07_read_identity_phone_cell(task.identity_id)` (`036`); до расшифровки проверяется наличие строки и `row.id === task.call_number_period_id` (при отсутствии или несовпадении — закрыть задачу `CANCELLED`/`ACCESS_LOST` и вернуть `409 CALLBACK_PERMISSION_LOST`). Затем аудит `P07_READ_CALLBACK_NUMBER` до расшифровки и расшифровка ячейки |
| `WithdrawContactTask{ taskId }` | клиент той же идентичности | Своя задача `OPEN`/`ASSIGNED` | `CANCELLED`/`WITHDRAWN` |
| `ReplyToInquiry{ taskId, text, idempotencyKey }` | взявший | `GENERAL_INQUIRY` в `ASSIGNED` на себя | `inquiry_replies` + outbox `P07_INQUIRY_REPLY` (§5.5) |
| `SendStaffMessage{ requestId, text, visibility, expectedVersion, idempotencyKey }` | сотрудник города | `requests.read` в городе заявки (D97) | `request_messages`; для `CLIENT` — outbox `P07_CLIENT_MESSAGE` |

`ANSWERED` — отметка менеджера. Сервер не требует отправленного ответа, поскольку ответ мог быть дан по телефону.

**Порядок блокировок** — §4.6. Все команды задач меняют `task_version` ровно на 1. Guard `callback_requests_guard` проверяет допустимые переходы, неизменяемость идентифицирующих колонок и совпадение `closed_by_staff_id` с исполнителем. После `SELECT … FOR UPDATE` строки задачи в `TakeContactTask`, `ReturnContactTask` и `CloseContactTask` проверки идут строго в порядке:
1. права города → чужой город `404 NOT_FOUND`;
2. состояние и исполнитель **до** `expectedVersion`: для `TakeContactTask` при `state <> 'OPEN'` (в т. ч. при проигрыше гонки с той же `expectedVersion`) → **`409 CONFLICT`**; для `ReturnContactTask` и `CloseContactTask` при `state = 'ASSIGNED'` на другого сотрудника → `403 FORBIDDEN`, при `state <> 'ASSIGNED'` → `409 CONFLICT`;
3. `task_version === expectedVersion` → иначе **`412 PRECONDITION_FAILED`** (например, `TakeContactTask` с `expectedVersion=1` по задаче, прошедшей `OPEN(v1) → ASSIGNED(v2) → OPEN(v3)`).

### 5.5. Доставка ответов менеджера, групповые копии и уведомление об удалении

Каждая доставка обслуживается **своей** строкой outbox: одна строка — одна попытка.

| Что | Строка outbox | `purpose` | Получатель и аккаунт | Условия права связи | Резерв |
|---|---|---|---|---|---|
| Сообщение менеджера по заявке | `P07_CLIENT_MESSAGE`, `event_id = request_messages.id`, payload `{messageId}` | `STAFF_MESSAGE` | Владелец заявки; аккаунт — по §3.3 | Как у основной попытки (§3.4) | По §4.5 |
| Ответ на общее обращение (D87) | `P07_INQUIRY_REPLY`, `event_id = inquiry_replies.id`, payload `{replyId}` | `INQUIRY_REPLY` | `callback_requests.identity_id`, ровно `callback_requests.endpoint_id` | Привязка задачи `binding_id` `ACTIVE`, endpoint и подключение `ACTIVE`. Согласия на обработку заявки нет, основание — обращение клиента. Привязка отозвана → `FAILED`/`REVOKED` | По §4.5 при текущем режиме `ALLOWED` пары «endpoint задачи — идентичность» |
| Групповая копия (D42, D96) | `P07_NOTIFICATION_COPY`, `event_id = md5('p07-copy|' || source_id || '|' || purpose || '|' || recipient_identity_id)::uuid`, payload `{sourceId, purpose, recipientIdentityId, requestId}` | тот же, что у владельца (`REQUEST_ACCEPTED`, `STATUS_CHANGED`, `STAFF_MESSAGE`) | Участник группы; аккаунт — его мессенджер с правом связи (§3.4) и наибольшим `last_seen_at` | Согласие владельца `origin.consent_id` без `REVOKED`; действующее членство обеих идентичностей в одной группе; `notify_others` получателя; для `STAFF_MESSAGE` — `messages_visible` владельца; содержимое ограничено видимостью полей (P07-04 §5.2, §7.2); аккаунт получателя — мессенджер с правом связи | Нет |
| Удаление из группы (D94) | `P07_MEMBERSHIP_REMOVED_NOTICE` строки P07-04 (`event_id = membership_notices.id`, payload `{membershipId, noticeId, targetEndpointId}`) | `REMOVED_FROM_GROUP` | Идентичность удалённого периода членства; ровно `target_endpoint_id` | Привязка `target_endpoint_id` к этой идентичности `ACTIVE`, endpoint и подключение `ACTIVE` | Нет |

**Групповые копии.** Строки копий ставит фаза A исходной строки (событие заявки или `P07_CLIENT_MESSAGE`) в той же транзакции, где создаётся попытка владельца (`INSERT … ON CONFLICT (event_id) DO NOTHING`). Состав получателей фиксируется на первом успешном прохождении фазы A: это участники, у которых в этот момент выполнены условия таблицы. Фаза A строки копии проверяет условия заново. Если они больше не выполнены, строка завершается без попытки, поэтому выключение галочки, выход из группы или закрытие переписки прекращают ещё не отправленные копии. У каждой копии свой ключ доставки (`recipient_identity_id` участника) и свои фазы A–C.

**Уведомление об удалении.** Обработчик типа `P07_MEMBERSHIP_REMOVED_NOTICE` в фазе A под блокировками §4.6 (`membership_notices FOR UPDATE` → `notification_attempts FOR UPDATE`) **всегда сначала проверяет и восстанавливает существующую попытку** по ключу `(notice.id, recipient_identity_id, 'REMOVED_FROM_GROUP', 'PRIMARY')`, и **только затем** проверяет `membership_notices.state <> 'PENDING'`:
1. Если попытка уже терминальна (`SENT`/`FAILED`/`UNKNOWN`) → условный `UPDATE foundation.membership_notices SET state = $2, close_reason = $3 WHERE id = $1 AND state = 'PENDING'` (при уже закрытой — аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`) и `COMPLETE`.
2. Если попытка `PENDING` с `in_flight = true` (повторный захват после потери lease, в т. ч. если `membership_notices_expire` успела закрыть запись!) → перевод попытки в `UNKNOWN` (`settled_by = 'RECOVERY'`), постановка сверки при `canReconcile`, условный `UPDATE membership_notices … WHERE id = $1 AND state = 'PENDING'` (если уже закрыта — пропуск `UPDATE` и аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`), затем `COMPLETE`.
3. Если попытка `PENDING` с `in_flight = false` (после `RETRY`) и `membership_notices.state <> 'PENDING'` → попытка закрывается как `FAILED`/`NOTICE_EXPIRED` (`settled_by = 'PRECHECK'`), пишется аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`, затем `COMPLETE` без отправки.
4. И **только если попытки ещё нет** и `membership_notices.state <> 'PENDING'` → строка outbox завершается `COMPLETE` без создания попытки и без отправки.

В фазе C (и в пп. 1–2 фазы A) обновление `membership_notices` выполняется условно (`WHERE id = $1 AND state = 'PENDING'`, права `UPDATE(state, closed_at, close_reason)` выданы в 036):

| Исход попытки | `membership_notices` (если `state = 'PENDING'`) | Если `membership_notices` уже закрыта (`membership_notices_expire` между фазами A и C) |
|---|---|---|
| `SENT` | `SENT` | `UPDATE` не выполняется (`membership_notices_terminal_guard` не вызывается); фактический исход остаётся в `notification_attempts`, outbox завершается `COMPLETE`, пишется аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED` |
| `FAILED` с `REVOKED` или `NO_ENDPOINT` | `UNDELIVERABLE`, `close_reason='CHANNEL_REVOKED'` | То же: `UPDATE` не выполняется, исход в `notification_attempts`, outbox `COMPLETE`, аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED` |
| Прочие `FAILED`, `UNKNOWN` | `FAILED`: запись 04 терминальна; истинный исход и дальнейшая сверка остаются в `notification_attempts` | То же: `UPDATE` не выполняется, исход и сверка в `notification_attempts`, outbox `COMPLETE`, аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED` |

Ответ на обращение может писать только взявший задачу, пока она `ASSIGNED`. Текст шифруется в `inquiry_replies` в формате `inquiry_payloads`. Сообщение менеджера передаётся в шаблон `STAFF_MESSAGE` как единственное поле подстановки. Ответственность за содержание несёт сотрудник, разрешённые поля утверждаются по Q18-2.

---

## 6. DDL

Обе миграции, как и существующие ([033](../prisma/migrations/20261202000200_p07_link_confirmations_number_change/migration.sql)), обёрнуты в `BEGIN; SET LOCAL search_path = pg_catalog; … COMMIT;` и только добавляют объекты. Имена каталогов: `20261205000100_p07_notifications` (038) и `20261205000200_p07_messages_callback` (039). Их префиксы больше `20261204000100`/`20261204000200` среза 04, поэтому физический порядок совпадает с документальным ([ядро §12](P07-CORE-CONTRACT.md#12-порядок-миграций)). Код 05a начинается после приёмки кода 04 (D93), так что 038 всегда накатывается поверх закоммиченных 036/037. DDL 038 на объекты 036/037 не ссылается; код 05 использует из миграции 036 функции `p07_identity_lock_key(uuid)` и `p07_read_identity_phone_cell(uuid)`.

```sql
-- 038 · 20261205000100_p07_notifications
BEGIN;
SET LOCAL search_path = pg_catalog;

-- D78: одна настройка на профиль номера. Нет строки = выключено.
CREATE TABLE foundation.identity_notification_settings (
    identity_id            uuid PRIMARY KEY REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    reserve_opt_in         boolean NOT NULL,
    setting_version        integer NOT NULL DEFAULT 1,
    changed_by_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    audit_id               uuid NOT NULL REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    updated_at             timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_notification_settings_version_check CHECK (setting_version >= 1)
);

-- D80: вопрос об актуальности номера.
CREATE TABLE foundation.endpoint_number_prompts (
    id               uuid PRIMARY KEY,
    endpoint_id      uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id       uuid NOT NULL,
    identity_id      uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    number_change_id uuid NOT NULL REFERENCES foundation.identity_number_changes(id) ON DELETE RESTRICT,
    number_period_id uuid NOT NULL REFERENCES foundation.phone_identity_numbers(id) ON DELETE RESTRICT,
    state            varchar(12) NOT NULL DEFAULT 'OPEN',
    last_shown_at    timestamptz,
    proof_id         uuid UNIQUE,
    answered_at      timestamptz,
    audit_id         uuid REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT endpoint_number_prompts_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT endpoint_number_prompts_proof_fkey FOREIGN KEY (proof_id, endpoint_id)
        REFERENCES foundation.channel_proofs(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT endpoint_number_prompts_state_check CHECK (state IN ('OPEN','CONFIRMED','DISMISSED','STALE')),
    CONSTRAINT endpoint_number_prompts_proof_check CHECK ((state = 'CONFIRMED') = (proof_id IS NOT NULL)),
    -- answered_at и audit_id заполняются при любом выходе из OPEN, в том числе в STALE.
    CONSTRAINT endpoint_number_prompts_answer_check CHECK (
        (state = 'OPEN') = (answered_at IS NULL) AND (state = 'OPEN') = (audit_id IS NULL))
);
CREATE UNIQUE INDEX endpoint_number_prompts_change_key
    ON foundation.endpoint_number_prompts(endpoint_id, number_change_id) WHERE state <> 'STALE';

CREATE TABLE foundation.notification_attempts (
    id                    uuid PRIMARY KEY,
    request_id            uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    -- request_events.id | request_messages.id | inquiry_replies.id | membership_notices.id — по purpose.
    source_id             uuid NOT NULL,
    recipient_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    purpose               varchar(24) NOT NULL,
    attempt_kind          varchar(8) NOT NULL,
    connection_id         uuid REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT,
    endpoint_id           uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id            uuid,
    outbox_event_id       uuid NOT NULL REFERENCES foundation.outbox_events(id) ON DELETE RESTRICT,
    request_version       integer,
    client_status         varchar(16),
    template_code         varchar(64) NOT NULL,
    template_version      integer NOT NULL,
    state                 varchar(8) NOT NULL DEFAULT 'PENDING',
    in_flight             boolean NOT NULL DEFAULT false,
    reconciliation_key    varchar(64) NOT NULL UNIQUE,
    external_message_id   varchar(160),
    failure_code          varchar(24),
    settled_by            varchar(12),
    correlation_id        uuid NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    settled_at            timestamptz,
    CONSTRAINT notification_attempts_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT notification_attempts_kind_check CHECK (attempt_kind IN ('PRIMARY','RESERVE')),
    CONSTRAINT notification_attempts_purpose_check CHECK (purpose IN
        ('REQUEST_ACCEPTED','STATUS_CHANGED','STAFF_MESSAGE','INQUIRY_REPLY','REMOVED_FROM_GROUP')),
    CONSTRAINT notification_attempts_state_check CHECK (state IN ('PENDING','SENT','FAILED','UNKNOWN')),
    CONSTRAINT notification_attempts_settled_by_check CHECK (settled_by IS NULL OR settled_by IN
        ('SEND','RECONCILE','PRECHECK','RECOVERY','SWEEPER')),
    CONSTRAINT notification_attempts_failure_code_check CHECK (failure_code IS NULL OR failure_code IN
        ('PERMANENT','BLOCKED','RETRY_EXHAUSTED','NO_ENDPOINT','REVOKED','CHANNEL_NOT_READY',
         'CONSENT_REVOKED','QUEUE_EXHAUSTED','NOT_DELIVERED','NOTICE_EXPIRED')),
    -- D77: ключ доставки без аккаунта.
    CONSTRAINT notification_attempts_delivery_key
        UNIQUE (source_id, recipient_identity_id, purpose, attempt_kind),
    CONSTRAINT notification_attempts_reconcile_check CHECK (reconciliation_key ~ '^[0-9a-f]{64}$'),
    CONSTRAINT notification_attempts_route_check CHECK (
        (endpoint_id IS NOT NULL AND connection_id IS NOT NULL AND binding_id IS NOT NULL)
        OR (endpoint_id IS NULL AND connection_id IS NULL AND binding_id IS NULL
            AND attempt_kind = 'PRIMARY' AND state = 'FAILED'
            AND (failure_code = 'NO_ENDPOINT'
                 OR (failure_code = 'QUEUE_EXHAUSTED' AND settled_by = 'SWEEPER')))),
    CONSTRAINT notification_attempts_request_check CHECK (
        (purpose IN ('REQUEST_ACCEPTED','STATUS_CHANGED')
            AND request_id IS NOT NULL AND request_version IS NOT NULL AND client_status IS NOT NULL)
        OR (purpose = 'STAFF_MESSAGE' AND request_id IS NOT NULL AND request_version IS NULL AND client_status IS NULL)
        OR (purpose IN ('INQUIRY_REPLY','REMOVED_FROM_GROUP')
            AND request_id IS NULL AND request_version IS NULL AND client_status IS NULL)),
    CONSTRAINT notification_attempts_client_status_check CHECK (client_status IS NULL OR client_status IN
        ('ACCEPTED','UNDER_REVIEW','IN_PROGRESS','CLOSED','CANCELLED')),
    CONSTRAINT notification_attempts_settled_check CHECK (
        (state = 'PENDING') = (settled_at IS NULL) AND (state = 'PENDING') = (settled_by IS NULL)),
    CONSTRAINT notification_attempts_flight_check CHECK (state = 'PENDING' OR in_flight = false),
    -- Внешний ID: обязателен для SENT от отправки, допустим при UNKNOWN/FAILED, запрещён в PENDING.
    CONSTRAINT notification_attempts_external_check CHECK (
        (state <> 'PENDING' OR external_message_id IS NULL)
        AND (state <> 'SENT' OR external_message_id IS NOT NULL OR settled_by = 'RECONCILE')),
    CONSTRAINT notification_attempts_failure_check CHECK ((state = 'FAILED') = (failure_code IS NOT NULL)),
    CONSTRAINT notification_attempts_template_check CHECK (template_version >= 1)
);

CREATE INDEX notification_attempts_request_idx
    ON foundation.notification_attempts(request_id, created_at DESC);
CREATE INDEX notification_attempts_undelivered_idx
    ON foundation.notification_attempts(request_id) WHERE state IN ('FAILED','UNKNOWN');
CREATE INDEX notification_attempts_outbox_idx
    ON foundation.notification_attempts(outbox_event_id);

-- Маркеры строк outbox, исчерпанных до создания попытки, по которым уведомлять нечего.
CREATE TABLE foundation.notification_outbox_skips (
    outbox_event_id uuid PRIMARY KEY REFERENCES foundation.outbox_events(id) ON DELETE RESTRICT,
    reason          varchar(32) NOT NULL,
    recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT notification_outbox_skips_reason_check CHECK (reason IN (
        'NO_ROUTE','BEFORE_ROUTE','BACKLOG','NO_STATUS_CHANGE','SUPERSEDED',
        'RESERVE_DISABLED','NO_RESERVE_CANDIDATE','COPY_INELIGIBLE','NOTICE_CLOSED'))
);
```

**Guard-функции 038** (`SECURITY INVOKER`, `SET search_path=pg_catalog`, триггеры `BEFORE INSERT OR UPDATE OR DELETE` и statement-триггер `TRUNCATE`):

| Функция | Правила |
|---|---|
| `notification_attempts_guard` | Без `DELETE`/`TRUNCATE`. На `INSERT`: допустимы только `state='PENDING' AND in_flight=false`, либо `state='FAILED' AND attempt_kind='PRIMARY'` со строго `(failure_code='NO_ENDPOINT' AND settled_by='PRECHECK' AND endpoint_id IS NULL)` или `(failure_code='QUEUE_EXHAUSTED' AND settled_by='SWEEPER' AND endpoint_id IS NULL)` (с установкой `settled_at := clock_timestamp()`). При `NEW.endpoint_id IS NOT NULL`: `NEW.connection_id = channel_endpoints.connection_id` и `binding.identity_id = NEW.recipient_identity_id`. На `INSERT` с `RESERVE`: `purpose IN ('REQUEST_ACCEPTED','STATUS_CHANGED','STAFF_MESSAGE','INQUIRY_REPLY')`; при `request_id IS NOT NULL` `NEW.recipient_identity_id = origin.identity_id` (запрет резерва для групповой копии); существует `PRIMARY`-попытка того же ключа `(source_id, recipient_identity_id, purpose)` в `FAILED` с допустимым кодом §3.8 (не `CONSENT_REVOKED`, не `QUEUE_EXHAUSTED` без аккаунта); `provider` подключения `NEW.connection_id` отличается от `coalesce(primary_conn.provider, origin.provider)`. На `UPDATE`: `endpoint_id`, `connection_id`, `binding_id` меняются только при `OLD.state='PENDING' AND OLD.in_flight=false` (повторный выбор аккаунта, в том числе вместе с установкой `in_flight=true`), с повторной проверкой `connection_id` и `binding.identity_id`. Переходы: `PENDING → SENT/FAILED/UNKNOWN`; `UNKNOWN → SENT/FAILED` только с `settled_by='RECONCILE'`; `SENT` и `FAILED` терминальны. `settled_at := clock_timestamp()` при выходе из `PENDING` и при `UNKNOWN → SENT/FAILED` |
| `identity_notification_settings_guard` | Без `DELETE`/`TRUNCATE`. `identity_id` неизменяем; при `INSERT` `setting_version = 1`, при `UPDATE` `setting_version = OLD + 1`; `updated_at := clock_timestamp()` |
| `endpoint_number_prompts_guard` | Без `DELETE`/`TRUNCATE`. На `INSERT`: `state='OPEN'`, `last_shown_at IS NULL`, `proof_id IS NULL`, `answered_at IS NULL`, `audit_id IS NULL`, `number_period_id = change.new_number_id`, `identity_id = change.identity_id` (по `number_change_id`) и `binding.identity_id = NEW.identity_id`. Неизменяемы все колонки, кроме `state`, `last_shown_at`, `proof_id`, `answered_at`, `audit_id`. На `UPDATE`: переходы `OPEN → OPEN` (меняется только `last_shown_at`), `OPEN → CONFIRMED/DISMISSED/STALE`, `DISMISSED → CONFIRMED/STALE`; `CONFIRMED` и `STALE` терминальны. Переход в `CONFIRMED` требует: период `number_period_id` открыт (`valid_to IS NULL`), существует `ACTIVE`-привязка `(NEW.endpoint_id, NEW.identity_id)`, доказательство `proof_id` принадлежит `NEW.endpoint_id` с `number_digest = period.number_digest` и `received_at >= period.valid_from`. При любом выходе из `OPEN` и при `DISMISSED → CONFIRMED/STALE` — `answered_at := clock_timestamp()` |
| `notification_outbox_skips_guard` | Append-only: запрет `UPDATE`/`DELETE`/`TRUNCATE` |
| `p07_endpoint_number_current(uuid, uuid)` | Предикат §3.4 (`STABLE`): открытый период, активная привязка, доказательство этого endpoint с digest периода |

```sql
-- 038 · ACL (колоночные права, как в ядре §12.1)
REVOKE ALL ON foundation.identity_notification_settings, foundation.endpoint_number_prompts,
    foundation.notification_attempts, foundation.notification_outbox_skips FROM PUBLIC;

GRANT SELECT (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id, updated_at),
      INSERT (identity_id, reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id),
      UPDATE (reserve_opt_in, setting_version, changed_by_endpoint_id, audit_id, updated_at)
    ON foundation.identity_notification_settings TO fixlevelup_runtime;

GRANT SELECT (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id, state,
              last_shown_at, proof_id, answered_at, audit_id, created_at),
      INSERT (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id),
      UPDATE (state, last_shown_at, proof_id, answered_at, audit_id)
    ON foundation.endpoint_number_prompts TO fixlevelup_runtime;

GRANT SELECT (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind, connection_id, endpoint_id,
              binding_id, outbox_event_id, request_version, client_status, template_code, template_version, state,
              in_flight, reconciliation_key, external_message_id, failure_code, settled_by, correlation_id,
              created_at, settled_at),
      INSERT (id, request_id, source_id, recipient_identity_id, purpose, attempt_kind, connection_id, endpoint_id,
              binding_id, outbox_event_id, request_version, client_status, template_code, template_version, state,
              failure_code, settled_by, settled_at, reconciliation_key, correlation_id),
      UPDATE (state, in_flight, external_message_id, failure_code, settled_by, settled_at,
              endpoint_id, connection_id, binding_id)
    ON foundation.notification_attempts TO fixlevelup_runtime;

GRANT SELECT (outbox_event_id, reason, recorded_at),
      INSERT (outbox_event_id, reason)
    ON foundation.notification_outbox_skips TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.notification_attempts_guard(), foundation.identity_notification_settings_guard(),
    foundation.endpoint_number_prompts_guard(), foundation.notification_outbox_skips_guard(),
    foundation.p07_endpoint_number_current(uuid, uuid) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_endpoint_number_current(uuid, uuid) TO fixlevelup_runtime;
COMMIT;
```

Права runtime на чтение `request_channel_origins`, `endpoint_bindings`, `channel_endpoints`, `channel_connections`, `phone_identity_numbers`, `identity_number_changes`, `channel_proofs`, `channel_link_completions` и `request_command_receipts` уже выданы миграциями 025–035, а права на `membership_notices` и таблицы групп — миграцией 036. Реализация сверяет их по каталогу. Если какой-либо нужной колонки не хватает, 038 выдаёт колоночный `SELECT` именно на неё. Блок DDL 038 выше показан частями: таблицы, затем guard-функции и триггеры, затем ACL. В файле миграции это одна транзакция от `BEGIN` до `COMMIT`.

### 6.1. Ключ доставки (D51, уточнён D77)

| Компонент | Что различает |
|---|---|
| `source_id` | Источник: событие заявки, сообщение менеджера, ответ на обращение или уведомление об удалении |
| `recipient_identity_id` | Получателя: владелец или участник группы |
| `purpose` | Назначение |
| `attempt_kind` | Основной или резервный ход |

Аккаунт (`endpoint_id`) — атрибут попытки, а не ключа. Повтор ищется по полному ключу, а `correlation_id` группирует доставки одного события для аудита. Состав `reconciliation_key` совпадает с ключом (§4.2).

### 6.2. Миграция 039

```sql
-- 039 · 20261205000200_p07_messages_callback
BEGIN;
SET LOCAL search_path = pg_catalog;

CREATE TABLE foundation.request_messages (
    id                 uuid PRIMARY KEY,
    request_id         uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    visibility         varchar(8) NOT NULL,
    author_kind        varchar(8) NOT NULL,
    principal          varchar(80) NOT NULL,
    author_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    author_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    author_staff_id    uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    request_version    integer NOT NULL,
    correlation_id     uuid NOT NULL,
    idempotency_key    uuid NOT NULL,
    key_id             varchar(64) NOT NULL,
    fingerprint        bytea NOT NULL,
    audit_id           uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_messages_visibility_check CHECK (visibility IN ('CLIENT','INTERNAL')),
    CONSTRAINT request_messages_author_kind_check CHECK (author_kind IN ('C','STAFF')),
    CONSTRAINT request_messages_author_exactly_one_check CHECK (
        (author_kind = 'C' AND author_endpoint_id IS NOT NULL AND author_identity_id IS NOT NULL
            AND author_staff_id IS NULL AND visibility = 'CLIENT')
        OR (author_kind = 'STAFF' AND author_staff_id IS NOT NULL AND author_endpoint_id IS NULL
            AND author_identity_id IS NULL)),
    CONSTRAINT request_messages_principal_check CHECK (principal = CASE author_kind
        WHEN 'C' THEN 'C:' || author_endpoint_id::text
        WHEN 'STAFF' THEN 'STAFF:' || author_staff_id::text END),
    CONSTRAINT request_messages_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT request_messages_version_check CHECK (request_version >= 1),
    CONSTRAINT request_messages_idempotency_key UNIQUE (request_id, principal, idempotency_key),
    CONSTRAINT request_messages_task_scope_key UNIQUE (id, request_id, author_identity_id)
);
CREATE INDEX request_messages_client_idx
    ON foundation.request_messages(request_id, created_at DESC) WHERE visibility = 'CLIENT';

-- Тело сообщения: одна зашифрованная строка на сообщение (формат inquiry_payloads).
CREATE TABLE foundation.request_message_payloads (
    id           uuid PRIMARY KEY,
    message_id   uuid NOT NULL UNIQUE REFERENCES foundation.request_messages(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    key_id       varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek  bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce        bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext   bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag     bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context  varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE foundation.callback_requests (
    id                    uuid PRIMARY KEY,
    kind                  varchar(24) NOT NULL,
    identity_id           uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    request_id            uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    endpoint_id           uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    binding_id            uuid NOT NULL,
    city_id               uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT,
    city_source           varchar(16) NOT NULL,
    call_number_period_id uuid REFERENCES foundation.phone_identity_numbers(id) ON DELETE RESTRICT,
    call_permission_at    timestamptz,
    call_policy_override  boolean NOT NULL DEFAULT false,
    state                 varchar(12) NOT NULL DEFAULT 'OPEN',
    assignee_staff_id     uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    assigned_at           timestamptz,
    closed_at             timestamptz,
    close_reason          varchar(16),
    closed_by_staff_id    uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    task_version          integer NOT NULL DEFAULT 1,
    source                varchar(16) NOT NULL DEFAULT 'CHANNEL',
    correlation_id        uuid NOT NULL,
    audit_id              uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    idempotency_key       uuid NOT NULL,
    fingerprint_key_id    varchar(64) NOT NULL,
    fingerprint           bytea NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT callback_requests_binding_fkey FOREIGN KEY (binding_id, endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT,
    CONSTRAINT callback_requests_kind_check CHECK (kind IN ('CALLBACK','GENERAL_INQUIRY','REQUEST_INQUIRY')),
    CONSTRAINT callback_requests_state_check CHECK (state IN ('OPEN','ASSIGNED','CLOSED','CANCELLED')),
    CONSTRAINT callback_requests_source_check CHECK (source IN ('CHANNEL')),
    -- D81: звонок без заявки допустим; обращение по заявке — только с заявкой.
    CONSTRAINT callback_requests_kind_request_check CHECK (
        (kind = 'REQUEST_INQUIRY' AND request_id IS NOT NULL)
     OR (kind = 'GENERAL_INQUIRY' AND request_id IS NULL)
     OR kind = 'CALLBACK'),
    -- D82
    CONSTRAINT callback_requests_city_source_check CHECK (
        city_source IN ('REQUEST','LAST_REQUEST','CLIENT_CHOICE')
        AND (request_id IS NOT NULL) = (city_source = 'REQUEST')),
    -- D83: разрешение на звонок есть только у CALLBACK и только вместе с номером.
    CONSTRAINT callback_requests_call_permission_check CHECK (
        (kind = 'CALLBACK' AND call_number_period_id IS NOT NULL AND call_permission_at IS NOT NULL)
     OR (kind <> 'CALLBACK' AND call_number_period_id IS NULL AND call_permission_at IS NULL)),
    -- D84
    CONSTRAINT callback_requests_override_check CHECK (
        NOT call_policy_override OR (kind = 'CALLBACK' AND request_id IS NOT NULL)),
    CONSTRAINT callback_requests_assignee_check CHECK (
        (assignee_staff_id IS NULL) = (assigned_at IS NULL)
        AND (state <> 'OPEN' OR assignee_staff_id IS NULL)
        AND (state NOT IN ('ASSIGNED','CLOSED') OR assignee_staff_id IS NOT NULL)),
    CONSTRAINT callback_requests_close_check CHECK (
        (state IN ('CLOSED','CANCELLED') AND closed_at IS NOT NULL AND close_reason IS NOT NULL)
     OR (state IN ('OPEN','ASSIGNED') AND closed_at IS NULL AND close_reason IS NULL)),
    CONSTRAINT callback_requests_closed_by_check CHECK (
        (state = 'CLOSED') = (closed_by_staff_id IS NOT NULL)),
    -- D86
    CONSTRAINT callback_requests_reason_check CHECK (
        close_reason IS NULL
        OR (state = 'CLOSED' AND kind = 'CALLBACK' AND close_reason IN ('REACHED','NOT_REACHED','DUPLICATE'))
        OR (state = 'CLOSED' AND kind <> 'CALLBACK' AND close_reason IN ('ANSWERED','DUPLICATE'))
        OR (state = 'CANCELLED' AND close_reason IN ('WITHDRAWN','ACCESS_LOST'))),
    CONSTRAINT callback_requests_version_check CHECK (task_version >= 1),
    CONSTRAINT callback_requests_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    -- Для REQUEST_INQUIRY, созданной сообщением, idempotency_key = request_messages.id (§5.1.1).
    CONSTRAINT callback_requests_idempotency_key UNIQUE (endpoint_id, kind, idempotency_key),
    CONSTRAINT callback_requests_message_scope_key UNIQUE (id, request_id, identity_id, kind)
);
-- D52/D85: одна открытая задача звонка и одно общее обращение на идентичность.
CREATE UNIQUE INDEX callback_requests_open_identity_key
    ON foundation.callback_requests(identity_id, kind)
    WHERE kind IN ('CALLBACK','GENERAL_INQUIRY') AND state IN ('OPEN','ASSIGNED');
CREATE UNIQUE INDEX callback_requests_open_request_inquiry_key
    ON foundation.callback_requests(identity_id, request_id)
    WHERE kind = 'REQUEST_INQUIRY' AND state IN ('OPEN','ASSIGNED');
CREATE INDEX callback_requests_rate_idx
    ON foundation.callback_requests(identity_id, kind, created_at DESC);
CREATE INDEX callback_requests_city_queue_idx
    ON foundation.callback_requests(city_id, created_at) WHERE state IN ('OPEN','ASSIGNED');

CREATE TABLE foundation.request_message_tasks (
    id                  uuid PRIMARY KEY,
    message_id          uuid NOT NULL,
    callback_request_id uuid NOT NULL,
    request_id          uuid NOT NULL,
    identity_id         uuid NOT NULL,
    task_kind           varchar(24) NOT NULL DEFAULT 'REQUEST_INQUIRY',
    link_kind           varchar(24) NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_message_tasks_task_kind_check CHECK (task_kind = 'REQUEST_INQUIRY'),
    CONSTRAINT request_message_tasks_message_scope_fkey
        FOREIGN KEY (message_id, request_id, identity_id)
        REFERENCES foundation.request_messages(id, request_id, author_identity_id) ON DELETE RESTRICT,
    CONSTRAINT request_message_tasks_task_scope_fkey
        FOREIGN KEY (callback_request_id, request_id, identity_id, task_kind)
        REFERENCES foundation.callback_requests(id, request_id, identity_id, kind) ON DELETE RESTRICT,
    CONSTRAINT request_message_tasks_kind_check CHECK (link_kind IN ('CREATED_TASK','ATTACHED_TO_OPEN_TASK')),
    -- D64/D99: структура многие-ко-многим сохранена на будущее (в 05b переоткрытие прежнего сообщения не вводится).
    CONSTRAINT request_message_tasks_pair_key UNIQUE (message_id, callback_request_id)
);
CREATE INDEX request_message_tasks_task_idx
    ON foundation.request_message_tasks(callback_request_id, created_at DESC);
CREATE UNIQUE INDEX request_message_tasks_one_origin_key
    ON foundation.request_message_tasks(callback_request_id) WHERE link_kind = 'CREATED_TASK';

-- D38: текст общего обращения.
CREATE TABLE foundation.inquiry_payloads (
    id                  uuid PRIMARY KEY,
    callback_request_id uuid NOT NULL UNIQUE
        REFERENCES foundation.callback_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    key_id              varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek         bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce               bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext          bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag            bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context         varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- D87: письменный ответ на общее обращение.
CREATE TABLE foundation.inquiry_replies (
    id                  uuid PRIMARY KEY,
    callback_request_id uuid NOT NULL REFERENCES foundation.callback_requests(id) ON DELETE RESTRICT,
    staff_id            uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT,
    key_id              varchar(64) NOT NULL CHECK (key_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
    wrapped_dek         bytea NOT NULL CHECK (octet_length(wrapped_dek) > 0),
    nonce               bytea NOT NULL CHECK (octet_length(nonce) = 12),
    ciphertext          bytea NOT NULL CHECK (octet_length(ciphertext) > 0),
    auth_tag            bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
    aad_context         varchar(128) NOT NULL CHECK (length(aad_context) BETWEEN 1 AND 128),
    idempotency_key     uuid NOT NULL,
    fingerprint_key_id  varchar(64) NOT NULL,
    fingerprint         bytea NOT NULL,
    correlation_id      uuid NOT NULL,
    audit_id            uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT inquiry_replies_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT inquiry_replies_idempotency_key UNIQUE (staff_id, idempotency_key)
);
```

**Guard-функции 039** (`SECURITY INVOKER`, `SET search_path=pg_catalog`):
- `callback_requests_guard`: на `INSERT` — `state='OPEN'`, `task_version=1`, `binding.identity_id = NEW.identity_id`; при `kind='CALLBACK'` — `period.identity_id = NEW.identity_id AND period.valid_to IS NULL`; при `request_id IS NOT NULL` — `NEW.city_id = requests.city_id`. На `UPDATE` — `task_version = OLD + 1`, неизменяемы все идентифицирующие колонки (`kind`, `identity_id`, `request_id`, `endpoint_id`, `binding_id`, `city_id`, `city_source`, `call_*`, `call_policy_override`, `source`, `correlation_id`, `audit_id`, `idempotency_key`, `fingerprint_*`, `created_at`). Переходы: `OPEN → ASSIGNED` (`assigned_at := clock_timestamp()`), `ASSIGNED → OPEN` (`assignee_staff_id` и `assigned_at` очищаются), `ASSIGNED → CLOSED` (`NEW.assignee_staff_id = OLD.assignee_staff_id`, `NEW.assigned_at = OLD.assigned_at`, `NEW.closed_by_staff_id = OLD.assignee_staff_id`, `closed_at := clock_timestamp()`), `OPEN|ASSIGNED → CANCELLED` (`assignee_staff_id` и `assigned_at` сохраняются, `closed_at := clock_timestamp()`). `CLOSED` и `CANCELLED` терминальны.
- `request_messages_append_only_guard`, `request_message_payloads_append_only_guard`, `request_message_tasks_append_only_guard` — запрет `UPDATE`/`DELETE`/`TRUNCATE`.
- `inquiry_payloads_guard`: append-only (запрет `UPDATE`/`DELETE`/`TRUNCATE`) и при `INSERT` требует `callback_requests.kind = 'GENERAL_INQUIRY'`.
- `inquiry_replies_guard`: append-only (запрет `UPDATE`/`DELETE`/`TRUNCATE`) и при `INSERT` требует `callback_requests.kind = 'GENERAL_INQUIRY'`, `state = 'ASSIGNED'` на того же `staff_id`.
- `request_messages_payload_deferred_guard` (`DEFERRABLE INITIALLY DEFERRED` на `request_messages`): к `COMMIT` требует ровно одну строку `request_message_payloads`.
- `callback_requests_inquiry_payload_deferred_guard` (`DEFERRABLE INITIALLY DEFERRED` на `callback_requests`): при `kind = 'GENERAL_INQUIRY'` к `COMMIT` требует ровно одну строку `inquiry_payloads`.

```sql
-- 039 · ACL (колоночные права)
REVOKE ALL ON foundation.request_messages, foundation.request_message_payloads, foundation.callback_requests,
    foundation.request_message_tasks, foundation.inquiry_payloads, foundation.inquiry_replies FROM PUBLIC;

GRANT SELECT (id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, created_at),
      INSERT (id, message_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
    ON foundation.request_message_payloads TO fixlevelup_runtime;

GRANT SELECT (id, request_id, visibility, author_kind, principal, author_identity_id, author_endpoint_id,
              author_staff_id, request_version, correlation_id, idempotency_key, key_id, fingerprint,
              audit_id, created_at),
      INSERT (id, request_id, visibility, author_kind, principal, author_identity_id, author_endpoint_id,
              author_staff_id, request_version, correlation_id, idempotency_key, key_id, fingerprint,
              audit_id)
    ON foundation.request_messages TO fixlevelup_runtime;

GRANT SELECT (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
              call_number_period_id, call_permission_at, call_policy_override, state, assignee_staff_id,
              assigned_at, closed_at, close_reason, closed_by_staff_id, task_version, source, correlation_id,
              audit_id, idempotency_key, fingerprint_key_id, fingerprint, created_at),
      INSERT (id, kind, identity_id, request_id, endpoint_id, binding_id, city_id, city_source,
              call_number_period_id, call_permission_at, call_policy_override, correlation_id, audit_id,
              idempotency_key, fingerprint_key_id, fingerprint),
      UPDATE (state, assignee_staff_id, assigned_at, closed_at, close_reason, closed_by_staff_id, task_version)
    ON foundation.callback_requests TO fixlevelup_runtime;

GRANT SELECT (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind, created_at),
      INSERT (id, message_id, callback_request_id, request_id, identity_id, task_kind, link_kind)
    ON foundation.request_message_tasks TO fixlevelup_runtime;

GRANT SELECT (id, callback_request_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, created_at),
      INSERT (id, callback_request_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context)
    ON foundation.inquiry_payloads TO fixlevelup_runtime;

GRANT SELECT (id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
              idempotency_key, fingerprint_key_id, fingerprint, correlation_id, audit_id, created_at),
      INSERT (id, callback_request_id, staff_id, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context,
              idempotency_key, fingerprint_key_id, fingerprint, correlation_id, audit_id)
    ON foundation.inquiry_replies TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.callback_requests_guard(), foundation.request_messages_append_only_guard(),
    foundation.request_message_payloads_append_only_guard(), foundation.request_message_tasks_append_only_guard(),
    foundation.inquiry_payloads_guard(), foundation.inquiry_replies_guard(),
    foundation.request_messages_payload_deferred_guard(),
    foundation.callback_requests_inquiry_payload_deferred_guard() FROM PUBLIC, fixlevelup_runtime;
COMMIT;
```

`DELETE` не выдан ни на одной таблице: исход доставки, переписка и задачи неизменяемы как история, а отмена выражается состоянием.

### 6.3. Физический профиль P07

Каждая миграция обновляет каталог проб [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) в том же изменении:

| Объект каталога | 038 | 039 |
|---|---|---|
| `P07_HEAD` и `P07_MIGRATIONS` | `20261205000100_p07_notifications` | `20261205000200_p07_messages_callback` |
| `P07_TABLES` | `identity_notification_settings`, `endpoint_number_prompts`, `notification_attempts`, `notification_outbox_skips` | `request_messages`, `request_message_payloads`, `callback_requests`, `request_message_tasks`, `inquiry_payloads`, `inquiry_replies` |
| `P07_FUNCTIONS` | `notification_attempts_guard`, `identity_notification_settings_guard`, `endpoint_number_prompts_guard`, `notification_outbox_skips_guard`, `p07_endpoint_number_current` | `callback_requests_guard`, `request_messages_append_only_guard`, `request_message_payloads_append_only_guard`, `request_message_tasks_append_only_guard`, `inquiry_payloads_guard`, `inquiry_replies_guard`, `request_messages_payload_deferred_guard`, `callback_requests_inquiry_payload_deferred_guard` |
| `P07_HISTORY_MANIFEST_DIGEST`, `P07_PINS` (`metadata`, `enforcement`) | Переснимаются | Переснимаются |
| `P07_EXPECTED_MIGRATION_COUNT`, `P07_POLICY_TABLES` | Выводятся автоматически | Выводятся автоматически |
| `P07_CATALOG_CODES`, `P07_P05_DELTA` | Без изменений: P05-таблицы и `outbox_events` не меняются | Без изменений |

Проверка допуска: профиль P07 на схеме с 038 — `READY`; удаление guard, ослабление CHECK или выдача табличного права — `DRIFTED`; схема без 038 при обновлённом каталоге — не готова. Аналогично для 039: профиль P07 на схеме с 039 — `READY`; удаление любого guard или deferred-триггера 039, ослабление CHECK или выдача табличного права — `DRIFTED`; схема без 039 при обновлённом каталоге — не готова. По D93 `038–039` (`20261205000100–200`) добавляются после `036/037` (`20261204000200_p07_client_files`), а `040–042` (P07-06a) получают префиксы `20261206000100–300` строго после `039`.

---

## 7. TS-типы

Типы `SendRoute`, `OutboundMessage`, `SendResult`, `DeliveryQuery`, `DeliveryStatus`, `AdapterCapabilities` берутся из [контракта адаптеров §2](P07-ADAPTER-CONTRACT.md#2-разделённые-интерфейсы-адаптера), `ClientStatus` — из [ядра §8](P07-CORE-CONTRACT.md#8-словарь-клиентских-статусов-решение-d6). Здесь они не переопределяются.

```ts
export type AttemptKind = 'PRIMARY' | 'RESERVE';
export type AttemptState = 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';
export type NotificationPurpose = 'REQUEST_ACCEPTED' | 'STATUS_CHANGED' | 'STAFF_MESSAGE' | 'INQUIRY_REPLY'
  | 'REMOVED_FROM_GROUP';
export type AttemptFailureCode = 'PERMANENT' | 'BLOCKED' | 'RETRY_EXHAUSTED' | 'NO_ENDPOINT' | 'REVOKED'
  | 'CHANNEL_NOT_READY' | 'CONSENT_REVOKED' | 'QUEUE_EXHAUSTED' | 'NOT_DELIVERED' | 'NOTICE_EXPIRED';
export type SettledBy = 'SEND' | 'RECONCILE' | 'PRECHECK' | 'RECOVERY' | 'SWEEPER';

export interface DeliveryKey {
  readonly sourceId: string; readonly recipientIdentityId: string;
  readonly purpose: NotificationPurpose; readonly attemptKind: AttemptKind;
}

export interface NotificationAttempt extends DeliveryKey {
  readonly id: string; readonly requestId: string | null;
  readonly endpointId: string | null; readonly connectionId: string | null;
  readonly state: AttemptState; readonly inFlight: boolean;
  readonly externalMessageId: string | null; readonly failureCode: AttemptFailureCode | null;
  readonly settledBy: SettledBy | null; readonly correlationId: string;
  readonly createdAt: string; readonly settledAt: string | null;
}

/** Три исхода, не два: адаптер не вправе свести UNKNOWN к FAILED. */
export type DeliveryOutcome =
  | { readonly kind: 'SENT'; readonly externalMessageId: string }
  | { readonly kind: 'FAILED'; readonly failureCode: AttemptFailureCode }
  | { readonly kind: 'RETRY' }                 // доказанное непринятие RATE_LIMIT/TEMPORARY до исчерпания
  | { readonly kind: 'UNKNOWN'; readonly externalMessageId: string | null };

export interface NotificationSettings {
  readonly reserveOptIn: boolean; readonly available: boolean; readonly effective: boolean; readonly version: number;
}

export type MessageVisibility = 'CLIENT' | 'INTERNAL';
export type MessageAuthorKind = 'C' | 'STAFF';
export interface RequestMessage {
  readonly id: string; readonly requestId: string; readonly visibility: MessageVisibility;
  readonly authorKind: MessageAuthorKind; readonly requestVersion: number;
  readonly createdAt: string; readonly body: string;
}

export type ContactTaskState = 'OPEN' | 'ASSIGNED' | 'CLOSED' | 'CANCELLED';
export type CityRoutingSource = 'REQUEST' | 'LAST_REQUEST' | 'CLIENT_CHOICE';
export type CallbackOutcome = 'REACHED' | 'NOT_REACHED' | 'DUPLICATE';
export type InquiryOutcome = 'ANSWERED' | 'DUPLICATE';

interface ContactTaskFields {
  readonly id: string; readonly identityId: string; readonly endpointId: string;
  readonly cityId: string; readonly citySource: CityRoutingSource;
  readonly state: ContactTaskState; readonly assigneeStaffId: string | null;
  readonly version: number; readonly createdAt: string; readonly closedAt: string | null;
}
export type ContactTask = ContactTaskFields & (
  | { readonly kind: 'CALLBACK'; readonly requestId: string | null; readonly callPolicyOverride: boolean }
  | { readonly kind: 'GENERAL_INQUIRY'; readonly requestId: null }
  | { readonly kind: 'REQUEST_INQUIRY'; readonly requestId: string }
);
```

---

## 8. Коды отказа

| Код | HTTP | Когда | Источник |
|---|---|---|---|
| `NOT_FOUND` | 404 | Чужая заявка, чужая задача, чужой город | ядро §11 |
| `FORBIDDEN` | 403 | Нет права управления чужой групповой заявкой (`manage_allowed = false` при `messages_visible = true`, P07-04 §5.2); нет права на действие по своей заявке; команда задачи не от исполнителя | ядро §11 |
| `INVALID_REQUEST` | 400 | Нет `cityId` у клиента без заявок, `cityId` при наличии заявок, неактивный город, итог не того вида задачи | существующий |
| `CHANNEL_PROOF_REQUIRED` | 403 | Обращение или звонок без подтверждённого текущего номера | ядро §11 |
| `CHANNEL_NOT_READY` | 409 | Подключение не `ACTIVE` | ядро §11 |
| `CONFLICT` | 409 | Номер изменился (`numberPeriodId`), задача уже взята или не в нужном состоянии | существующий |
| `CALLBACK_ALREADY_OPEN` | 409 | Есть необработанная задача звонка этой идентичности | новый |
| `INQUIRY_ALREADY_OPEN` | 409 | Есть открытое общее обращение. Повтор с исходным ключом возвращает сохранённый результат | новый |
| `CALLBACK_PERMISSION_LOST` | 409 | Разрешение D83 утратило силу: привязка отозвана или номер сменился. Задача уже переведена в `CANCELLED`/`ACCESS_LOST` | новый |
| `RESERVE_UNAVAILABLE` | 409 | Включение резерва при меньше чем двух мессенджерах с правом связи | новый |
| `PRECONDITION_REQUIRED` | 428 | Отсутствует обязательный заголовок `If-Match` при записи `SendClientMessage` | существующий |
| `PRECONDITION_FAILED` | 412 | Устаревшая версия заявки, задачи или настройки | существующий |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Тот же ключ, другое содержимое | существующий |
| `QUOTA` | 429 | Превышен лимит `L` запросов звонка на идентичность за 24 часа (по умолчанию 3, D85/D95) | существующий |
| `NOT_READY` | 503 | Транспорт или шифрование недоступны | существующий |
| `DEPENDENCY_UNAVAILABLE` | 503 | Не записан обязательный аудит | существующий |

Код `CALLBACK_NOT_ALLOWED` прежней редакции исключён: запрет звонка больше не закрывает явную просьбу (D84), а отсутствие подтверждённого номера даёт `CHANNEL_PROOF_REQUIRED`. Код `NOTIFICATION_ROUTE_UNAVAILABLE` исключён: отсутствие маршрута — не ошибка API (§3.1). Четыре новых кода добавляются в `RequestFailureCode` ([errors.ts:3-19](../apps/api/src/requests/intake/errors.ts#L3)) вместе с HTTP-статусами.

---

## 9. Совместимость

1. **Outbox P05.** Строка outbox остаётся одна на событие заявки, payload не меняется ([migration.sql:382-389](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L382)). Новые строки 05 имеют собственные типы и `event_id`, которые не совпадают с `request_events.id`.
2. **Типы событий P05** не переименовываются ([effects.ts:32-33](../apps/api/src/requests/intake/effects.ts#L32)). 05a только регистрирует обработчики.
3. **Worker.** Обработчики без результата работают как прежде, `'SETTLED'` — добавочное поведение. В composition `R` карта пуста.
4. **Исходы P05.** Коды, разрешения и результаты ранее выполненных команд сохраняются; повтор возвращает прежний receipt ([effects.ts:144-155](../apps/api/src/requests/intake/effects.ts#L144)).
5. **Метрики P06.** `callbackRequired` считает заявки P05 в `CALLBACK_REQUIRED` с действующим правом звонка. Задачи 05b учитываются отдельно ([dashboard/contract.ts:23](../apps/api/src/requests/dashboard/contract.ts#L23)). Предикат `callAllowed` не меняется (D84 действует только внутри задачи).
6. **Права.** Только колоночные `GRANT` на новые таблицы. Права `outbox_events` не расширяются. Каталог разрешений сотрудников не меняется.
7. **P07-02.** Г3, Б3.1 и Б4 не меняются. 05 читает `identity_number_changes` и `endpoint_bindings`, но не пишет в них. Вопрос D80 только направляет клиента в существующие правила.
8. **P07-04.** DDL 038 не ссылается на 036/037, но код 05a начинается после приёмки кода 04 (D93) и использует его порядок блокировок. Групповые копии, групповой доступ к переписке и доставка `membership_notices` (D94) появляются в 05b. Контракт 04 не меняется: 05b только реализует обработчик `P07_MEMBERSHIP_REMOVED_NOTICE`, который 04 уже ожидает (P07-04 §11.2).
9. **P07-06.** Настройка максимума запросов звонка (D95) добавляется в «Настройки → Клиентские каналы» среза 06a. До этого 05b читает значение по умолчанию через порт `contactTaskPolicy`.

---

## 10. Тесты

| Тест | Что доказывает |
|---|---|
| `p07-outbox-lease.test.ts` | `withLease`: `KEEP` сохраняет lease; `COMPLETE`/`RETRY` атомарны с работой; чужой или истёкший на входе или внутри `work` lease даёт `owned=false` и откатывает все записи `work`; `withLease(KEEP, { minRemainingMs })` при задержке внутри `work` дольше `leaseMs - minRemainingMs` откатывает `in_flight=true` и возвращает `{ owned: false }`; исключение откатывает всё. Обработчик с `'SETTLED'` не вызывает `complete`, без результата — прежнее поведение |
| `p07-notify-route.test.ts` | Маршрут из `request_channel_origins` для А2, А1 (03a) и А3 (03b). До привязки попыток нет. События с `version < v_route` пропускаются |
| `p07-notify-endpoint.test.ts` | D77: исходный аккаунт отвязан → новый аккаунт того же бота с `ALLOWED`. Локальная привязка не годится. Смена аккаунта между захватами не создаёт второй основной попытки, `reconciliation_key` не меняется. После `RETRY` попытка уходит на новый аккаунт; после `in_flight=true` аккаунт не меняется. `SendRoute` собирается по §3.3 |
| `p07-notify-status.test.ts` | Два перехода подряд до запуска worker дают две попытки, в каждой статус своей версии. Внутренний переход с той же проекцией пропускается. Текущий статус карточки не читается (подмена `requests.status` не влияет). Устаревший `STATUS_CHANGED` не создаётся, а уже созданная `PENDING`-попытка после `RETRY` доводится до исхода |
| `p07-attempt-db.test.ts` | Уникальность ключа доставки; CHECK внешнего ID (запрет в `PENDING`, допуск при `UNKNOWN`, `SENT` без ID только через `RECONCILE`); переходы guard; `RESERVE` без `FAILED` основной отклоняется; перевыбор аккаунта только при `PENDING` и `in_flight=false`; несовпадение `connection_id` и endpoint отклоняется |
| `p07-outbox-handler.test.ts` | Сбой в каждой фазе (до A, между A и B, между B и C, внутри C, потеря lease в C) даёт исход по таблице §4.2 без дубля отправки. Сценарий с двумя worker и задержкой между фазами A и B дольше `leaseRemainingMs - sendGuardMarginMs`: первый worker теряет право вызвать `send`, второй переводит в `UNKNOWN` и планирует сверку на `next_attempt_at >= clock_timestamp() + reconcileDelayMs`, после окна сверка получает `NOT_DELIVERED` и запускает единственный резерв без дубля. Положительный дробный `rawBudgetMs` ниже `sendTimeoutMs` (`12.7` мс → `AbortSignal.timeout(12)` без `ERR_OUT_OF_RANGE`; `0.4` мс → `timeoutMs = 0 < 1` → отмена до отправки без вызова `adapter.send`). `RATE_LIMIT` до исчерпания повторяется, на последнем захвате даёт `RETRY_EXHAUSTED`. Ошибка рендера шаблона до `in_flight` не даёт `UNKNOWN` |
| `p07-outbox-sweeper.test.ts` | Исчерпание захватов при `in_flight=true` → `UNKNOWN` (+ сверка при обоих флагах); при `false` → `QUEUE_EXHAUSTED` (+ резерв). Ни одна попытка не остаётся `PENDING` у строки outbox `FAILED`. Строка, исчерпанная до создания попытки, получает попытку `QUEUE_EXHAUSTED` без аккаунта, видимую в §3.9, ровно один раз; строки без уведомления получают маркер в `notification_outbox_skips` и не вызывают зацикливания на `LIMIT 50`. Для `P07_MEMBERSHIP_REMOVED_NOTICE` шаг 1 закрывает `membership_notices` в той же транзакции |
| `p07-delivery-reconcile.test.ts` | Сверка ставится один раз и только при обоих флагах. `DELIVERED` → `SENT`, `NOT_DELIVERED` → `FAILED` + резерв, `UNKNOWN` остаётся. Сверка не вызывает `send` |
| `p07-delivery-reserve.test.ts` | Резерв только после доказанной недоставки, один на основную попытку, в другой `provider` с самым недавним действием. D98: при двух мессенджерах (TG+MAX) и включённой галочке приостановка TG (`CHANNEL_NOT_READY`) или отвязка TG (`REVOKED`/`NO_ENDPOINT`) запускает резерв в MAX. Выключение галочки до фазы A резерва отменяет его. Текущая версия привязки решает: после отзыва межканального согласия (новая версия `LOCAL_ONLY`) резерва нет, после выдачи — есть. Проекция `listUndeliveredNotifications`: при `PRIMARY=FAILED` и `RESERVE=SENT` недоставка в CRM не показывается; при `PRIMARY=FAILED` и `RESERVE=FAILED` показывается только `RESERVE` |
| `p07-delivery-revoke.test.ts` | Отзыв привязки или подключения между попытками → `FAILED` по §3.8. Отзыв согласия → `CONSENT_REVOKED` без резерва; отзыв `origin.consent_id` между `PRIMARY=FAILED` (`BLOCKED`) и фазой A `P07_NOTIFICATION_RESERVE` отменяет резерв (`P07_NOTIFICATION_RESERVE_CANCELLED`, адаптер не вызывается). Смена редакции документа доставку не останавливает. `UNKNOWN` не повторяется автоматически |
| `p07-notify-settings.test.ts` | D78: одна настройка на идентичность, действует на старые и новые заявки сразу. Включение при одном мессенджере → `RESERVE_UNAVAILABLE`. Первое изменение с `expectedVersion=0`; выключение без строки строку не создаёт; конкурентные изменения с версией |
| `p07-notify-number-change.test.ts` | D79/D80: после Г3 мессенджер со старым номером не считается, галочка сохраняется, `effective=false`. Первый показ вопроса срабатывает сразу (`last_shown_at IS NULL`), повторно — не чаще раза в 24 часа. Подтверждение нового номера возвращает мессенджер в резерв. «Не сейчас» больше не спрашивает. Смена режима согласия `CONSENT_CHANGED` не ломает открытый вопрос. Повторная смена номера или отзыв последней активной привязки переводит `OPEN` и `DISMISSED` в `STALE` и блокирует подтверждение из профиля. Новая версия привязки при смене согласия не делает старый номер «подтверждённым». Доказательство другого номера на `OPEN` переводит в `DISMISSED` и уходит в Г3 отдельной транзакцией, на `DISMISSED` — не делает лишнего `UPDATE`. Повтор `ConfirmNumberPrompt` с тем же доказательством идемпотентен. Идентичность без открытого периода: вопрос не показывается, резерв недоступен |
| `p07-outbox-backlog.test.ts` | Строки до `notificationsSince` завершаются без попытки. Без настройки обработчики не регистрируются |
| `p07-profile-038.test.ts` | Профиль P07 `READY` на схеме с 038; удаление guard, ослабление CHECK, табличный `GRANT` → `DRIFTED` |
| `p07-profile-039.test.ts` | Профиль P07 `READY` на схеме с 039; удаление guard/deferred-триггера 039, ослабление CHECK, табличный `GRANT` → `DRIFTED` |
| `p07-messages-db.test.ts` | `INTERNAL` не попадает в клиентскую проекцию; `C` не может писать `INTERNAL`; автор различим |
| `p07-messages-replay.test.ts` | Повтор с тем же ключом возвращает исходный результат; другой ключ с тем же содержимым создаёт второе сообщение. Сценарий смены версии: `SendClientMessage` принято, версия заявки и `cardETag` изменились, повтор с исходными `idempotencyKey`, `If-Match` и текстом (при сохранившемся актуальном доступе) возвращает исходные `messageId` и `taskId` (не `412`); повтор с тем же ключом, но другим текстом или другим `If-Match` → `409 IDEMPOTENCY_KEY_REUSED`; новая команда с новым ключом и старым `If-Match` → `412 PRECONDITION_FAILED` (аналогично для `SendStaffMessage` с `expectedVersion`) |
| `p07-message-tasks.test.ts` | Атомарность; конкурентные сообщения сходятся в одну открытую задачу; составные FK отклоняют чужую заявку, идентичность и вид; повтор после закрытия возвращает исходную связь |
| `p07-callback-db.test.ts` | Звонок без заявки и по заявке (`requestHandle`); одна открытая задача при конкуренции из двух ботов; запрос сверх лимита порта `contactTaskPolicy` за 24 часа → `QUOTA`, счёт сохраняется после Г3; после закрытия запрос снова доступен; `DO_NOT_CALL` даёт `call_policy_override=true`, а не отказ; номер — всегда номер инициатора, в том числе по групповой заявке; межзаявочный повтор ключа `K` для `REQUEST_INQUIRY` не вызывает коллизию `23505`; guard отклоняет перехват `ASSIGNED → CLOSED` другим сотрудником и вставку без `inquiry_payloads` |
| `p07-callback-permission.test.ts` | Смена номера или отзыв привязки → `CALLBACK_PERMISSION_LOST` при взятии и при раскрытии, задача `ACCESS_LOST`. Неверный `numberPeriodId` → `CONFLICT`. Вызов `p07_read_identity_phone_cell(identity_id)` с несовпадением `row.id !== call_number_period_id` закрывает задачу `ACCESS_LOST` и возвращает `CALLBACK_PERMISSION_LOST` без расшифровки. Раскрытие только исполнителю, аудит до расшифровки |
| `p07-contact-tasks.test.ts` | D82: город заявки, последней заявки, выбор клиента; ошибки `cityId`. D86 и приоритет `409`/`412`: взятие одним из двух конкурентов с одной версией (`409 CONFLICT` проигравшему), возврат, `TakeContactTask` с `expectedVersion=1` после возврата `OPEN(v1)→ASSIGNED(v2)→OPEN(v3)` (`412 PRECONDITION_FAILED`), закрытие только исполнителем с допустимым итогом, отзыв клиентом. Чужой город → `404` |
| `p07-general-inquiry.test.ts` | Без подтверждённого текущего номера текст и задача не сохраняются. Повтор после закрытия, конкуренция двух endpoint, отзыв связи |
| `p07-staff-replies.test.ts` | D87: ответ на обращение уходит ровно на endpoint обращения; ответ по заявке — по маршруту заявки; исходы доставки как у уведомлений; отозванная привязка → `REVOKED` и резерв по правилам |
| `p07-group-copies.test.ts` | D42/D96: отдельная строка outbox и ключ доставки у каждой копии; копия только при `notify_others`, членстве, видимости и праве связи получателя; копия `STAFF_MESSAGE` только при `messages_visible`; выключение или выход из группы до фазы A копии прекращает её |
| `p07-membership-notice.test.ts` | D94: `P07_MEMBERSHIP_REMOVED_NOTICE` доставляется ровно на `target_endpoint_id`; `SENT`/`FAILED`/`UNDELIVERABLE` в `membership_notices` по таблице §5.5; запись, закрытая `membership_notices_expire` до создания попытки, не отправляется; если `membership_notices_expire` закрывает запись между фазами A и C (после `send`), фаза C не падает на `membership_notices_terminal_guard`, сохраняет `SENT` в `notification_attempts`, завершает outbox и пишет `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`; «потеря lease после `in_flight=true` → `membership_notices_expire` → повторный захват» переводит попытку в `UNKNOWN` (`RECOVERY`) и пишет `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED`; `PENDING` (`in_flight=false`) после `RETRY` + `membership_notices_expire` закрывает попытку `FAILED`/`NOTICE_EXPIRED` без отправки |
| `p07-messages-rights.test.ts` | Клиентская граница `requestHandle` + `If-Match: "p07-…"`: чужая заявка, `messages_visible=false` (в т. ч. при `manage_allowed=false`) или устаревший `requestHandle` (в т. ч. при `manage_allowed=false`) → `404 NOT_FOUND`; `messages_visible=true` и `manage_allowed=false` → `403 FORBIDDEN`; отсутствие `If-Match` при `SendClientMessage` → `428 PRECONDITION_REQUIRED`; устаревший `If-Match` → `412 PRECONDITION_FAILED`; `ListClientMessages` работает по одному `requestHandle` без `If-Match`; при `manage_allowed` и `messages_visible` запись разрешена; сотрудник с `requests.read` города пишет клиенту (D97), чужой город → `404` |

Пропуск теста не считается прохождением. Транспорт — синтетический порт с управляемыми исходами, включая задержанный ответ, исключение, `UNKNOWN` и `NOT_DELIVERED` при сверке. Команды проверки: `corepack pnpm run build`, `corepack pnpm run db:test-migrations`, `corepack pnpm run db:test-constraints`, `corepack pnpm exec vitest run apps/api/tests/p07-*.test.ts` плюс регрессии `p05-intake-http`, `p06-registry` и тесты очереди.

---

## 11. Решения и открытые вопросы Q18/Q20

| ID | Решение или вопрос | Влияние |
|---|---|---|
| **Q18-1** | Утверждён минимум уведомлений: приём заявки и изменение видимого клиенту статуса | §3.7 |
| **Q18-2** | **Открыт.** Утверждённые тексты шаблонов и перечень полей подстановки | Нужен для реальной отправки. Код в `T` использует синтетические шаблоны |
| **Q18-3** | **Открыт.** Пороги повторов и пауз сверки для реальных платформ | Нужен для реальной отправки. В `T` действуют `OUTBOX_MAX_ATTEMPTS = 3` и backoff очереди |
| **Q20-1** | **Закрыт D85/D95**: одна открытая задача, не больше 3 запросов звонка на идентичность за 24 часа (максимум настраивает администратор) | §5.3 |
| **Q20-2** | **Закрыт D86**: взятие, возврат, закрытие исполнителем с итогом, отзыв клиентом | §5.4 |
| **Q20-3** | **Закрыт D82**: очередь города, без очереди «без города» | §5.4 |

Открытые Q18-2/3 и подключение реальных адаптеров — шлюзы реальной отправки и live-приёмки, а не готовности к коду в `T`.

---

## 12. Расхождения с ядром и текущим кодом

| № | Наблюдение | Следствие |
|---|---|---|
| 1 | Ядро не описывает доставку | 05 вводит собственные таблицы; ядро не переопределяется |
| 2 | Payload outbox содержит только `requestId` и `version` | Статус читается из квитанций (§3.7), а не из карточки |
| 3 | Статусы outbox закрыты | Исход доставки хранится только в `notification_attempts` |
| 4 | `complete`/`retry` открывают собственную транзакцию, worker вызывает `complete` сам | Добавлены `withLease` и `'SETTLED'` (§4.2) |
| 5 | Исчерпание захватов минует обработчик | Уборка §4.3 |
| 6 | `outbox_events.event_id` уникален | Резерв, сверка и ответы используют собственные `event_id` |
| 7 | Прежняя редакция хранила маршрут и галочку в `request_notification_routes` | Таблица исключена: маршрут — `request_channel_origins`, галочка — профиль номера (D78) |
| 8 | Прежняя редакция выдавала табличные `GRANT` | Заменены колоночными (ядро §12.1) |
| 9 | Метрика `callbackRequired` привязана к статусу P05 | 05b создаёт отдельную серверную проекцию задач, 06 подключает очередь CRM |
| 10 | Ядро §4.5 говорит о расширении `ActorClass` значением `'C'`, но `'C'` уже есть ([registry.ts:54](../apps/api/src/requests/workflow/registry.ts#L54)) | Формулировка ядра устарела; нужна версия политики, а не расширение класса |
