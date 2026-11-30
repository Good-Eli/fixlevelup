# P07-04 — контракт реализации: общая история, управление, вложения

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро контракта](P07-CORE-CONTRACT.md), [требования 04](P07-04-SPEC.md), [сценарии Г1–Г2, Д1–Д4, Е1, Е4–Е5](P07-SCENARIOS.md), [модель идентичности](P07-IDENTITY.md), [решение Q-P07-01](DECISIONS.md#p07--уточнение-q03q17-и-решение-q-p07-01-от-28112026), [план](P07-PLAN.md#L38). Сверка кода — на рабочей ревизии репозитория.

**Граница документа.** Проектный контракт, не реализация. Ни одной таблицы, колонки, проверки или команды отсюда не создано: в [schema.prisma](../prisma/schema.prisma) отсутствуют модели `HistoryGroup`, `HistoryGroupMembership`, `HistoryGroupInvitation`, `IdentityVisibilitySettings`. Изменения добавочные; миграции P01–P05 не переписываются ([ядро §12](P07-CORE-CONTRACT.md#12-порядок-миграций)).

---

## 1. Статус и связь с ядром

Документ не переопределяет ядро. Ниже — только то, что ядро оставляет подэтапу ([§13](P07-CORE-CONTRACT.md#14-границы-ядра)): группы и членство, приглашения, настройки видимости и управления, клиентская проекция и файловая выдача.

| Вопрос | Источник истины | Что берётся дословно |
|---|---|---|
| Идентичность номера, пять раздельных сущностей | [ядро §1](P07-CORE-CONTRACT.md#1-модель-идентичности) | `phone_identities.id` стабилен; номер — не глобальный ключ; членство не выводится из привязки |
| Отсутствие доступа к чужой истории | [ядро §11](P07-CORE-CONTRACT.md#11-коды-отказа) | всегда `404`, никогда `403` |
| Видимость заявки в P06 | [ядро §9](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06) | третья ветвь `registryVisibilitySql`; карточка переводится на общий `requestBasis` |
| Активность | [ядро §10](P07-CORE-CONTRACT.md#10-активность) | по идентичности, монотонно, только действия клиента |
| Идемпотентность | [ядро §7](P07-CORE-CONTRACT.md#7-идемпотентность) | `principal = 'C:<endpoint_id>'`, advisory-lock, исходы повтора |
| Статусы клиенту | [ядро §8](P07-CORE-CONTRACT.md#8-словарь-клиентских-статусов-решение-d6) | `CLIENT_STATUS_MAP`, неизвестное → `UNKNOWN` |
| Согласие и доказательство | [ядро §2–§3](P07-CORE-CONTRACT.md#2-доказательство-номера) | действующее `GIVEN` + живая привязка endpoint |

Три сущности, которые нельзя смешивать и в этом срезе: **членство** (`history_group_memberships`), **настройка видимости** (`identity_visibility_settings`), **право на файл** (проверка в файловом порту). Членство не даёт права на файл; настройка не даёт членства; файловая выдача не кэширует ни то, ни другое.

---

## 2. Срезы 04a и 04b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **04a** | Приглашение, вступление, удаление, повторное вступление; одно действующее членство; полная история текущего состава | `prisma/migrations/035_p07_history_groups/`, `prisma/schema.prisma`, `apps/api/src/history/` (новый модуль: `groups/`, `invitations/`, `projection/`), `apps/api/tests` | 02 (идентичность и активность), 03 (действующая привязка веб-заявки) | Одно действующее членство на идентичность; принятие идемпотентно; конкурентные операции дают единственный результат; отозванный токен доступа не открывает |
| **04b** | Клиентская карточка, доступные команды, приём и выдача файлов | `apps/api/src/requests/card/`, `apps/api/src/requests/intake/service.ts`, `apps/api/src/files/file-access/`, `apps/api/src/files/file-lifecycle/`, `apps/api/tests` | 04a | Четыре независимых переключателя по умолчанию скрыты; управление по умолчанию включено; старая кнопка и старая ссылка отклоняются; команды без доменной операции возвращают `not_ready` |

**Порядок.** 04a создаёт носители состояния. 04b только читает их и не вводит собственных правил видимости: любая проверка 04b обязана вызывать функцию 04a, а не повторять её условие в SQL.

**Текущее состояние кода, важное для планирования.**

- Карточка CRM собирается из `readCard` и возвращает фиксированный набор фактов, включая `district` (адрес) без каких-либо переключателей: [card/store.ts:11-46](../apps/api/src/requests/card/store.ts#L11). Клиентской проекции в коде нет.
- Заглушки будущих разделов карточки статичны: `appointments`, `quotes`, `reports`, `payments`, `messages`, `attachments`, `comments`, `contactDetails` = `not_ready` ([card/store.ts:8-9](../apps/api/src/requests/card/store.ts#L8)). Это единственный существующий механизм «операция не готова»; 04b расширяет его, а не заменяет.
- Таймлайн P06 отвергает событие, если его команда не исполняемая или актор не `F`/`STAFF` ([card/store.ts:63-65](../apps/api/src/requests/card/store.ts#L63)) — после появления актора `C` этот фильтр обязан быть расширен, иначе таймлайн вернёт `NOT_READY` на заявке `C`.
- Файловая авторизация привязана к `owner_request_session_id` F-сессии: [authorization.ts:137-146](../apps/api/src/files/file-lifecycle/authorization.ts#L137), [:191-192](../apps/api/src/files/file-lifecycle/authorization.ts#L191). Клиентского (C) якоря в порту нет.
- Внутренние комментарии живут в `p06_crm.comments` и доступны только по отдельному staff-гранту ([comments.ts:55-65](../apps/api/src/requests/card/comments.ts#L55), [crm-v1.sql:23-40](../infra/p06-lab/crm-v1.sql#L23)). Клиентская проекция их не содержит by construction.

---

## 3. Группы и членство (04a)

### 3.1. Семантика колонок

| Колонка | Смысл | Инвариант |
|---|---|---|
| `history_groups.id` | Технический идентификатор группы | Не равен идентичности; не является владельцем |
| `history_groups.origin_identity_id` | Идентичность, с которой началась группа | Первый подтверждённый номер; при оставшемся одном участнике не меняется ([IDENTITY.md:50](P07-IDENTITY.md#L50)) |
| `history_groups.state_version` | Версия состава | Растёт на 1 при каждом открытии и закрытии периода; к ней привязано приглашение |
| `history_group_memberships.joined_at` / `left_at` | Период членства | `left_at IS NULL` = действующее; `left_at > joined_at` |
| `history_group_memberships.membership_version` | Номер периода пары «группа + идентичность», с 1 | Уникален в паре; растёт при повторном вступлении |

`state_version` — добавление к перечню ядра, обоснованное требованием «привязка приглашения к актуальному состоянию группы» ([SCENARIOS.md:306](P07-SCENARIOS.md#L306)) и «изменение состава закрывает приглашение» ([SCENARIOS.md:308](P07-SCENARIOS.md#L308)).

### 3.2. Правила

1. **Группа техническая.** В `history_groups` нет владельца, роли, названия и прав. Нет таблицы ролей группы. Полномочия участника выводятся только из действующего периода членства и настроек исходной идентичности ([§5](#5-настройки-видимости-и-управления-04b)).
2. **Первый подтверждённый номер формирует группу.** Группа создаётся в транзакции принятия приглашения, когда оба номера свободны ([SCENARIOS.md:283](P07-SCENARIOS.md#L283)); `origin_identity_id` = идентичность инициатора. Отдельной команды «создать группу» нет.
3. **Приглашение не объединяет две группы.** Если у приглашённой идентичности есть действующее членство, принятие отклоняется, состав её группы не меняется ([SCENARIOS.md:294](P07-SCENARIOS.md#L294), [IDENTITY.md:50](P07-IDENTITY.md#L50)). Инициатору причина не раскрывается; получателю после платформенного доказательства — раскрывается ([SCENARIOS.md:282](P07-SCENARIOS.md#L282)).
4. **Одно действующее членство на идентичность.** Обеспечено частичным уникальным индексом, а не проверкой в коде. Второе открытие периода в конкурентной транзакции даёт нарушение уникальности и отказ `GROUP_CONFLICT`.
5. **Удаление без согласия удаляемого.** Достаточно подтверждения инициатора и актуальной версии состава ([SCENARIOS.md:362](P07-SCENARIOS.md#L362)). Удаление закрывает период (`left_at`, `state_version+1`) и не удаляет строку.
6. **Повторное вступление не ограничено.** Новое приглашение, новый период, `membership_version+1`. Старые периоды сохраняются для аудита ([SCENARIOS.md:389-391](P07-SCENARIOS.md#L389)).
7. **Полного роспуска нет.** При одном оставшемся участнике действующее членство сохраняется, общей чужой истории у него нет ([SCENARIOS.md:375](P07-SCENARIOS.md#L375)).
8. **Членство не переносит принадлежность.** `request_channel_origins.identity_id` неизменна ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)); видимость вычисляется по действующему составу.
9. **Только исходная идентичность меняет свои настройки.** Другой участник получает `FORBIDDEN` только на собственный ресурс; на чужой — `404` ([ядро §11](P07-CORE-CONTRACT.md#11-коды-отказа)).

### 3.3. Транзакционная последовательность операций членства

Единый порядок для вступления, удаления и повторного вступления:

1. `SELECT ... FROM foundation.phone_identities WHERE id = ANY($ids) ORDER BY id FOR UPDATE` — идентичности в детерминированном порядке.
2. `SELECT ... FROM foundation.history_groups WHERE id=$1 FOR UPDATE` — строка группы (при вступлении в существующую).
3. `SELECT ... FROM foundation.history_group_memberships WHERE group_id=$1 ORDER BY identity_id FOR UPDATE` — фиксация состава.
4. Сверка `state_version` с ожидаемой версией из запроса; расхождение → `PRECONDITION_FAILED` без побочных эффектов.
5. Проверка настроек и текущего членства; вставка/закрытие периода; `state_version+1`; аудит; коммит.

Порядок блокировок одинаков для всех путей, поэтому взаимная блокировка невозможна: идентичности → группа → членства.

---

## 4. Приглашения (04a)

### 4.1. Семантика

| Колонка | Смысл |
|---|---|
| `token_sha256` | HMAC-SHA256 токена; сам токен не хранится ([SCENARIOS.md:299](P07-SCENARIOS.md#L299)) |
| `token_key_id` | Ключ хеширования; позволяет сменить ключ без переписывания строк |
| `expires_at` | Срок; проверяется серверными часами БД, не часами процесса |
| `destination_kind` | `EXISTING_GROUP` или `NEW_GROUP` |
| `destination_version` | Версия назначения: `state_version` группы на момент выдачи либо `0` для новой группы |
| `target_number_digest` | Digest целевого номера; открытый номер не хранится ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) |
| `expected_identity_id` | Ожидаемая идентичность получателя, если номер уже разрешён; иначе `NULL` |
| `expected_endpoint_id` | Endpoint, с которого ожидается подтверждение; иначе `NULL` |
| `state`, `close_reason` | Состояние и причина закрытия |
| `consumed_at` | Момент атомарного принятия |

### 4.2. Правила

1. **Одноразовое атомарное потребление.** Принятие — один `UPDATE` с предикатами `state='PENDING' AND expires_at > clock_timestamp() AND destination_version = $ожидаемая`. `rowCount = 1` — единственное доказательство права продолжить; `0` — отказ. Повторная доставка того же события находит `state='ACCEPTED'` и возвращает сохранённый результат, не создавая период.
2. **Подтверждение номера обязательно.** Токен без платформенного доказательства целевого номера не даёт чтения ([IDENTITY.md:53](P07-IDENTITY.md#L53)). Сверка: `number_digest` доказательства = `target_number_digest`; endpoint доказательства принадлежит `connection_id` из доказательства ([ядро §2](P07-CORE-CONTRACT.md#2-доказательство-номера)).
3. **Отзыв.** `PENDING → REVOKED` доступен инициатору, пока он действующий участник группы назначения. Отзыв не удаляет строку.
4. **Истечение.** `expires_at <= clock_timestamp()` делает приглашение непригодным без отдельного обновления: предикат потребления уже это гарантирует. Переход в `EXPIRED` выполняется лениво в той же транзакции, что и попытка использования, и не требует планировщика — worker в текущей композиции не имеет обработчиков ([worker.module.ts:35](../apps/api/src/worker.module.ts#L35)).
5. **Гонка с выходом.** Если между выдачей и принятием состав изменился (`state_version` не совпал), принятие закрывает приглашение `SUPERSEDED` и не открывает период. Повторная отправка подтверждения не восстанавливает отозванные права ([SPEC 04, п. 4](P07-04-SPEC.md#L18)).
6. **Квоты.** Число выданных приглашений на идентичность ограничено окном и считается по `history_group_invitations` (индекс `issue_window_idx`), а не отдельным счётчиком: счётчик разошёлся бы с фактическими строками при откате. Исчерпание даёт `QUOTA` (429) — существующий код ([errors.ts:7,14](../apps/api/src/requests/intake/errors.ts#L7)).
7. **Нейтральные ответы.** Ответ инициатору идентичен для зарегистрированного, неизвестного и уже состоящего в группе номера: тот же код, тот же текст, то же время ответа в пределах политики. Различие допустимо только после платформенного доказательства получателя и только получателю.
8. **Предпросмотр не расходует токен.** Выбор платформы, копирование ссылки и открытие QR не меняют `state` ([SCENARIOS.md:308](P07-SCENARIOS.md#L308)).

---

## 5. Настройки видимости и управления (04b)

### 5.1. Значения по умолчанию

| Настройка | По умолчанию | Источник решения |
|---|---|---|
| `address_visible` | `false` | [Е4](P07-SCENARIOS.md#L459) |
| `contacts_visible` | `false` | [Е4](P07-SCENARIOS.md#L459) |
| `files_visible` | `false` | [Е4](P07-SCENARIOS.md#L459) |
| `messages_visible` | `false` | [Е4](P07-SCENARIOS.md#L459) |
| `manage_allowed` | `true` | [Q-P07-01](DECISIONS.md#L599) |

Профиль без сохранённых настроек получает ровно эти значения при возникновении действующего членства; явные настройки сохраняются при повторном вступлении ([IDENTITY.md:73](P07-IDENTITY.md#L73)). Строка создаётся в транзакции первого вступления, а не лениво при первом чтении: иначе два конкурентных чтения создали бы две версии.

### 5.2. Проверка при каждом чтении и каждой команде

Проверка выполняется в одной транзакции с чтением и с записью, до раскрытия данных:

1. действующее членство читающего с группой исходной идентичности заявки;
2. действующее членство исходной идентичности (настройки применяются только к её заявкам);
3. `identity_visibility_settings` исходной идентичности по категории запрашиваемого поля;
4. `manage_allowed` — только для команд, не для чтения;
5. состояние и версия целевого объекта (`requests.row_version`, версия визита/сметы).

Настройка управления не расширяет видимость полей ([Е4](P07-SCENARIOS.md#L459)). Право чтения собственных данных исходной идентичности не зависит от настроек.

### 5.3. Инвалидация версии

Версия полномочий (`visibility_version`, отдаваемая клиенту) обязана устареть при:

| Событие | Действие |
|---|---|
| Изменение любой из пяти настроек | `identity_visibility_settings.version + 1`; строка события в `identity_visibility_setting_events` |
| Закрытие периода членства (удаление, выход) | `state_version + 1` группы |
| Смена номера или endpoint (Г3) | `state_version + 1`; настройки остаются за идентичностью |
| Отзыв привязки endpoint | версия привязки; членство не меняется, но чтение отклоняется на шаге 3 |

Клиент получает `visibilityVersion` и `compositionVersion` в карточке и обязан передавать их в командах; расхождение → `PRECONDITION_FAILED` с предложением обновить данные ([Е4](P07-SCENARIOS.md#L465)).

---

## 6. Клиентская проекция и файлы (04b)

### 6.1. Явный список полей

Клиенту (исходной идентичности и действующему участнику в пределах настроек) отдаётся только перечисленное:

| Поле | Условие |
|---|---|
| `publicNumber` | всегда |
| `clientStatus` (`ACCEPTED`…`UNKNOWN`) | всегда; внутреннее имя статуса не передаётся ([ядро §8](P07-CORE-CONTRACT.md#8-словарь-клиентских-статусов-решение-d6)) |
| `createdAt`, `type` | всегда |
| `category`, `urgency`, `coverage` | всегда (не PII) |
| `district`, адрес | `address_visible = true` |
| `contactName`, `contactPhone` | `contacts_visible = true`; собственные данные — всегда |
| `files[]` (id, имя, mime, размер) | `files_visible = true` |
| `messages[]` | `messages_visible = true` |
| `timeline[]` (только клиентские события) | всегда; состав событий фильтруется |
| `allowedCommands[]` | всегда; маскируется по состоянию и `manage_allowed` |

Не передаются никогда: `customer_id`, `current_contact_revision_id`, `intake_policy_revision_id`, `workflow_package_id`, staff-идентификаторы, `evidenceId`, ключи объектов, сырой payload, внутренние комментарии, причины эскалации, внутренние статусы. Это согласуется с тем, что карточка P06 отдаёт staff-поля ([card/store.ts:39-45](../apps/api/src/requests/card/store.ts#L39)).

### 6.2. Аудит чтения PII

Перед раскрытием контакта, адреса, переписки или файла пишется запись в `foundation.audit_logs` с `operation` из закрытого перечня (`P07_READ_CLIENT_CONTACT`, `P07_READ_CLIENT_ADDRESS`, `P07_READ_CLIENT_FILE`, `P07_READ_CLIENT_MESSAGE`) и `details` = `{requestId, ownerIdentityId, readerIdentityId, endpointId, category, basis}`.

Порядок повторяет действующий контактный аудит: отдельное соединение, `synchronous_commit=on`, отказ `DEPENDENCY_UNAVAILABLE` при любой ошибке записи, и только затем выборка шифртекста ([contacts.ts:21-41](../apps/api/src/requests/card/contacts.ts#L21), вызов аудита до чтения — [:53-54](../apps/api/src/requests/card/contacts.ts#L53)). Ошибка обязательного аудита — отказ, а не деградация.

### 6.3. Выдача файлов

- Каждое открытие метаданных и каждый фрагмент потока заново проверяют право: `authorizeMetadata` ([registry.ts:96-104](../apps/api/src/files/file-access/registry.ts#L96)), `claimRead` ([registry.ts:150-175](../apps/api/src/files/file-access/registry.ts#L150)), `admitRead` на каждый chunk ([registry.ts:187-202](../apps/api/src/files/file-access/registry.ts#L187), вызов — [read.ts:215-244](../apps/api/src/files/file-access/read.ts#L215)).
- Постоянного внешнего адреса нет: GET-грант выпускается на конкретную публикацию и claim ([read.ts:84-91](../apps/api/src/files/file-access/read.ts#L84)). Прямая ссылка на объект не даёт байтов.
- Отзыв между выдачей тикета и чтением отклоняется как `STALE_CLAIM`; билет не переживает смену claim ([registry.ts:194-200](../apps/api/src/files/file-access/registry.ts#L194)).
- Новое требование 04b: в проверку добавляется C-контур — действующее членство, `files_visible` исходной идентичности и область заявки. Текущий порт знает только F-сессию ([authorization.ts:137-146](../apps/api/src/files/file-lifecycle/authorization.ts#L137)), поэтому порт расширяется, а не дублируется.
- Приём материалов при подаче сохраняет действующий interlock `request_files` и доказательство окна публикации ([ready-attachment.ts:439-479](../apps/api/src/files/file-access/ready-attachment.ts#L439)).

### 6.4. Команды

| Команда | Готовность | Ответ при отсутствии доменной операции |
|---|---|---|
| Просмотр списка, статуса, карточки | 04b | — |
| Отмена заявки | доменная операция P05 `CancelRequest` | `not_ready`, если версия политики не допускает |
| Подтверждение, перенос, отмена визита | P09B | `not_ready` |
| Просмотр и согласование сметы | P11A | `not_ready` |
| Передача материалов | 04b (файловый порт) | `not_ready` при недоступном lifecycle |
| Письменное обращение | P07-05 | `not_ready` |

`not_ready` возвращается без изменения состояния и без частичных эффектов ([SPEC 04](P07-04-SPEC.md#L40), [PLAN:39](P07-PLAN.md#L39)). Форма ответа повторяет существующий маркер ([card/store.ts:8-9](../apps/api/src/requests/card/store.ts#L8)).

---

## 7. DDL

Схема `foundation`. Все таблицы append-only либо с ограниченным переходом состояния; `UPDATE`/`DELETE` для клиентского runtime не выдаются, кроме названных колонок.

```sql
-- 035_p07_history_groups

CREATE TABLE foundation.history_groups (
    id                 uuid PRIMARY KEY,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    origin_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    state_version      integer NOT NULL DEFAULT 1,
    CONSTRAINT history_groups_state_version_check CHECK (state_version >= 1)
);

CREATE TABLE foundation.history_group_memberships (
    id                 uuid PRIMARY KEY,
    group_id           uuid NOT NULL REFERENCES foundation.history_groups(id) ON DELETE RESTRICT,
    identity_id        uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    joined_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    left_at            timestamptz,
    membership_version integer NOT NULL DEFAULT 1,
    CONSTRAINT history_group_memberships_period_check CHECK (left_at IS NULL OR left_at > joined_at),
    CONSTRAINT history_group_memberships_version_check CHECK (membership_version >= 1),
    CONSTRAINT history_group_memberships_period_key UNIQUE (group_id, identity_id, membership_version)
);

-- Одно действующее членство на идентичность: номер одновременно в одной группе.
CREATE UNIQUE INDEX history_group_memberships_active_identity_key
    ON foundation.history_group_memberships(identity_id) WHERE left_at IS NULL;
-- Одно действующее членство на пару: следует из предыдущего, оставлено явным
-- инвариантом и для поиска по группе.
CREATE UNIQUE INDEX history_group_memberships_active_pair_key
    ON foundation.history_group_memberships(group_id, identity_id) WHERE left_at IS NULL;

CREATE TABLE foundation.history_group_invitations (
    id                   uuid PRIMARY KEY,
    group_id             uuid REFERENCES foundation.history_groups(id) ON DELETE RESTRICT,
    destination_kind     varchar(16) NOT NULL,
    destination_version  integer NOT NULL,
    inviter_identity_id  uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    inviter_endpoint_id  uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    target_number_digest bytea NOT NULL,
    expected_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    expected_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    token_sha256         bytea NOT NULL,
    token_key_id         varchar(64) NOT NULL,
    state                varchar(16) NOT NULL DEFAULT 'PENDING',
    close_reason         varchar(24),
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at           timestamptz NOT NULL,
    consumed_at          timestamptz,
    closed_at            timestamptz,
    CONSTRAINT history_group_invitations_digest_check CHECK (octet_length(target_number_digest) = 32),
    CONSTRAINT history_group_invitations_token_check CHECK (octet_length(token_sha256) = 32),
    CONSTRAINT history_group_invitations_kind_check CHECK (destination_kind IN ('EXISTING_GROUP','NEW_GROUP')),
    CONSTRAINT history_group_invitations_kind_group_check CHECK (
        (destination_kind = 'EXISTING_GROUP' AND group_id IS NOT NULL AND destination_version >= 1)
        OR (destination_kind = 'NEW_GROUP' AND group_id IS NULL AND destination_version = 0)),
    CONSTRAINT history_group_invitations_state_check CHECK (
        state IN ('PENDING','ACCEPTED','DECLINED','REVOKED','EXPIRED','SUPERSEDED')),
    CONSTRAINT history_group_invitations_reason_check CHECK (
        close_reason IS NULL OR close_reason IN ('ACCEPTED','DECLINED','REVOKED','EXPIRED','COMPOSITION_CHANGED')),
    CONSTRAINT history_group_invitations_consumed_check CHECK ((state = 'ACCEPTED') = (consumed_at IS NOT NULL)),
    CONSTRAINT history_group_invitations_closed_check CHECK ((state = 'PENDING') = (closed_at IS NULL)),
    CONSTRAINT history_group_invitations_window_check CHECK (expires_at > created_at)
);

-- Квота выдачи вычисляется по этому индексу: число приглашений инициатора в окне.
CREATE INDEX history_group_invitations_issue_window_idx
    ON foundation.history_group_invitations(inviter_identity_id, created_at DESC);
CREATE UNIQUE INDEX history_group_invitations_token_key
    ON foundation.history_group_invitations(token_sha256);

CREATE TABLE foundation.identity_visibility_settings (
    identity_id      uuid PRIMARY KEY REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    address_visible  boolean NOT NULL DEFAULT false,
    contacts_visible boolean NOT NULL DEFAULT false,
    files_visible    boolean NOT NULL DEFAULT false,
    messages_visible boolean NOT NULL DEFAULT false,
    manage_allowed   boolean NOT NULL DEFAULT true,
    version          integer NOT NULL DEFAULT 1,
    updated_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_visibility_settings_version_check CHECK (version >= 1)
);

CREATE TABLE foundation.identity_visibility_setting_events (
    id            uuid PRIMARY KEY,
    identity_id   uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    version       integer NOT NULL,
    address_visible  boolean NOT NULL,
    contacts_visible boolean NOT NULL,
    files_visible    boolean NOT NULL,
    messages_visible boolean NOT NULL,
    manage_allowed   boolean NOT NULL,
    actor_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    actor_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    audit_id      uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    occurred_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT identity_visibility_setting_events_version_key UNIQUE (identity_id, version)
);

REVOKE ALL ON foundation.history_groups, foundation.history_group_memberships,
    foundation.history_group_invitations, foundation.identity_visibility_settings,
    foundation.identity_visibility_setting_events FROM PUBLIC;
GRANT SELECT, INSERT ON foundation.history_groups, foundation.history_group_memberships,
    foundation.history_group_invitations, foundation.identity_visibility_setting_events,
    foundation.identity_visibility_settings TO fixlevelup_runtime;
GRANT UPDATE (left_at, membership_version) ON foundation.history_group_memberships TO fixlevelup_runtime;
GRANT UPDATE (state_version) ON foundation.history_groups TO fixlevelup_runtime;
GRANT UPDATE (state, close_reason, consumed_at, closed_at) ON foundation.history_group_invitations TO fixlevelup_runtime;
GRANT UPDATE (address_visible, contacts_visible, files_visible, messages_visible,
    manage_allowed, version, updated_at) ON foundation.identity_visibility_settings TO fixlevelup_runtime;
```

`GRANT` не покрывает `DELETE` ни на одной таблице; отзыв права — закрытие периода, а не удаление строки. Это то же правило, что для `p06_crm.comments` ([crm-v1.sql:301](../infra/p06-lab/crm-v1.sql#L301)).

---

## 8. TS-типы

```ts
export type MembershipState = 'ACTIVE' | 'LEFT';
export type InvitationState = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'REVOKED' | 'EXPIRED' | 'SUPERSEDED';

export interface HistoryGroup {
  readonly id: string; readonly createdAt: string;   // ISO-8601 UTC
  readonly originIdentityId: string; readonly stateVersion: number;
}

export interface GroupMembership {
  readonly id: string; readonly groupId: string; readonly identityId: string;
  readonly joinedAt: string; readonly leftAt: string | null;
  readonly membershipVersion: number; readonly state: MembershipState;
}

export interface GroupInvitation {
  readonly id: string; readonly destinationKind: 'EXISTING_GROUP' | 'NEW_GROUP';
  readonly destinationVersion: number; readonly inviterIdentityId: string;
  readonly inviterEndpointId: string;
  readonly targetNumberDigest: Uint8Array;           // 32 байта, наружу не отдаётся
  readonly expectedIdentityId: string | null; readonly state: InvitationState;
  readonly expiresAt: string; readonly consumedAt: string | null;
}

/** Нейтральный ответ инициатору: одинаков для известного и неизвестного номера. */
export interface InvitationIssued {
  readonly invitationId: string; readonly expiresAt: string;
  readonly linkToken: string;                        // единственный раз, в ответе на выдачу
}

export interface VisibilitySettings {
  readonly identityId: string; readonly addressVisible: boolean; readonly contactsVisible: boolean;
  readonly filesVisible: boolean; readonly messagesVisible: boolean;
  readonly manageAllowed: boolean; readonly version: number;
}

export interface ClientProjection {
  readonly publicNumber: string; readonly clientStatus: ClientStatus;   // ядро §8
  readonly createdAt: string; readonly type: string;
  readonly facts: { readonly category: string | null; readonly urgency: string | null;
    readonly coverage: string | null };
  readonly address: { readonly district: string | null } | null;                  // addressVisible
  readonly contact: { readonly name: string; readonly phone: string } | null;     // contactsVisible
  readonly files: readonly { readonly id: string; readonly name: string;
    readonly mime: string; readonly bytes: number }[] | null;                     // filesVisible
  readonly messages: readonly { readonly id: string; readonly createdAt: string;
    readonly body: string }[] | null;                                             // messagesVisible
  readonly timeline: readonly { readonly version: number; readonly createdAt: string }[];
  readonly allowedCommands: readonly string[];
  readonly compositionVersion: number; readonly visibilityVersion: number;
}
```

`ClientStatus` берётся из ядра, не переопределяется. `linkToken` присутствует только в ответе на выдачу и никогда не сохраняется в БД в открытом виде.

---

## 9. Коды отказа

Дополнение к `RequestFailureCode` ([errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3)); новые коды добавляются рядом, существующие значения не меняются.

| Код | HTTP | Когда | Источник |
|---|---|---|---|
| `NOT_FOUND` | 404 | Чужая история, чужая заявка, чужой файл, отозванная привязка | ядро §11 |
| `GROUP_CONFLICT` | 409 | Приглашённая идентичность уже в другой группе | новый |
| `INVITATION_INVALID` | 404 | Токен неизвестен, просрочен, отозван или уже принят | новый |
| `INVITATION_SUPERSEDED` | 409 | Состав группы изменился между выдачей и принятием | новый |
| `PRECONDITION_FAILED` | 412 | Устаревшая версия состава, настроек или заявки | существующий |
| `PRECONDITION_REQUIRED` | 428 | Команда без обязательного подтверждения | существующий |
| `QUOTA` | 429 | Исчерпан лимит приглашений в окне | существующий |
| `NOT_READY` | 503 | Доменная операция (P09B, P11A) отсутствует | существующий |
| `DEPENDENCY_UNAVAILABLE` | 503 | Не записан обязательный аудит, недоступен ключ или файловый порт | существующий |
| `FORBIDDEN` | 403 | Только собственный ресурс: попытка изменить чужие настройки | ядро §11 |

`FORBIDDEN` не используется для сокрытия существования чужой истории: там всегда `NOT_FOUND` ([ядро §11](P07-CORE-CONTRACT.md#11-коды-отказа)).

---

## 10. Тесты

| Тест | Что доказывает |
|---|---|
| `p07-groups-db.test.ts` | Частичные уникальные индексы: второе действующее членство на идентичность и на пару отвергается; закрытый период не мешает новому |
| `p07-membership-race.test.ts` | Конкурентные вступление/удаление/повторное вступление дают единственный результат; `state_version` монотонен; взаимной блокировки нет |
| `p07-invitation-db.test.ts` | Потребление ровно один раз; просроченный, отозванный, чужой и уже принятый токен не открывают доступ; частичного доступа при сбое записи нет |
| `p07-invitation-neutral.test.ts` | Ответ инициатору идентичен для известного, неизвестного и занятого номера; квота срабатывает на пороге |
| `p07-visibility-db.test.ts` | Значения по умолчанию: четыре `false`, управление `true`; независимость переключателей; рост версии при каждом изменении |
| `p07-client-projection-http.test.ts` | Перечень полей; отсутствие внутренних полей и комментариев; маскировка после выключения настройки |
| `p07-client-access-audit.test.ts` | Отказ при ошибке записи аудита; аудит до раскрытия; различение исполнителя и исходного номера |
| `p07-file-access-revoke.test.ts` | Старая ссылка и старый тикет после отзыва дают отказ; выдача по прямой ссылке невозможна |
| `p07-not-ready-http.test.ts` | Команды визита и сметы возвращают `not_ready` без изменения состояния и без outbox-события |

Пропуск теста не считается прохождением. Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in ([ядро §14](P07-CORE-CONTRACT.md#15-тесты-ядра)).

---

## 11. Открытые вопросы к владельцу

| ID | Вопрос | Почему без ответа срез не закрывается |
|---|---|---|
| **Q04-1** | Срок жизни приглашения и число приглашений в окне квоты | Без чисел нельзя проверить ни истечение, ни `QUOTA` |
| **Q04-2** | Отзыв приглашения: только инициатор или любой действующий участник группы | Определяет проверку права на `REVOKED` |
| **Q04-3** | Виден ли инициатору факт «номер уже в группе» когда-либо (например, после отказа получателя) | Требование нейтральности ([Г1](P07-SCENARIOS.md#L282)) не задаёт исключений |
| **Q04-4** | Точный перечень полей клиентской карточки сверх §6.1 | Спека называет категории, не поля |
| **Q04-5** | Нужен ли признак «участник видел предупреждение о последствиях» в аудите | [Е4](P07-SCENARIOS.md#L461) требует показа последствий, но не фиксации |
| **Q04-6** | Допустимо ли удаление участника без его уведомления | [Д1](P07-SCENARIOS.md#L362) требует только подтверждения инициатора; уведомление не описано |

---

## 12. Расхождения с ядром и с текущим кодом

| № | Наблюдение | Следствие |
|---|---|---|
| 1 | Ядро не описывает `history_groups.state_version`, но требует привязки приглашения к состоянию группы ([SCENARIOS.md:306](P07-SCENARIOS.md#L306)) | Колонка добавлена контрактом 04; ядро не переопределяется |
| 2 | Файловый порт знает только F-сессию ([authorization.ts:137-146](../apps/api/src/files/file-lifecycle/authorization.ts#L137)), а 04b требует C-контур | Порт расширяется отдельным якорем; правка `file-lifecycle` входит в 04b |
| 3 | Таймлайн отвергает актора, отличного от `F`/`STAFF` ([card/store.ts:63](../apps/api/src/requests/card/store.ts#L63)) | После появления `C` фильтр обязан быть расширен, иначе регрессия P06 |
| 4 | `foundation.requests` не содержит идентичности; связь только через `request_channel_origins` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) | Заявки P05 без происхождения клиентски недоступны до привязки ([IDENTITY.md:73](P07-IDENTITY.md#L73)); 04a это не обходит |
| 5 | Спека 04 говорит «просмотр списка и статусов доступен текущему составу» ([SPEC 04](P07-04-SPEC.md#L28)), ядро §9.3 исключает телефонный поиск для заявок `C` | Список и поиск — разные пути; расхождение снимается только для списка |
| 6 | `unavailable` в карточке статичен ([card/store.ts:8-9](../apps/api/src/requests/card/store.ts#L8)) | 04b заменяет статический объект вычисляемым; это изменение поведения карточки, а не добавление поля |
