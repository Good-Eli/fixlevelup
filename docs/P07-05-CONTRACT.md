# P07-05 — контракт реализации: уведомления, переписка, обратный звонок

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро контракта](P07-CORE-CONTRACT.md), [требования 05](P07-05-SPEC.md), [сценарии Е2–Е3](P07-SCENARIOS.md#L424), [модель идентичности](P07-IDENTITY.md#L67), [решение Q-P07-01](DECISIONS.md#L601), [план](P07-PLAN.md#L40). Сверка кода — на рабочей ревизии репозитория.

**Граница документа.** Проектный контракт, не реализация. В [schema.prisma](../prisma/schema.prisma) нет моделей `RequestNotificationRoute`, `NotificationAttempt`, `RequestMessage`, `CallbackRequest`; в [apps/api/src](../apps/api/src) нет ни одного транспортного вызова и ни одного обработчика outbox. Изменения добавочные.

---

## 1. Статус и связь с ядром

| Вопрос | Источник истины | Что берётся дословно |
|---|---|---|
| Получатель уведомления | [IDENTITY.md:67-69](P07-IDENTITY.md#L67) | Исходная идентичность заявки; группа получателем не становится |
| Канал | [ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы) | `channel_endpoints` — платформенный аккаунт, не разрешение писать |
| Согласие | [ядро §3](P07-CORE-CONTRACT.md#3-согласие-решение-d4) | `GIVEN` + живая привязка перед каждой попыткой |
| Запрет звонка | [ядро §6](P07-CORE-CONTRACT.md#6-запрет-звонка-решение-d2) | `DO_NOT_CALL` блокирует; отсутствие строки не разрешает |
| Идемпотентность | [ядро §7](P07-CORE-CONTRACT.md#7-идемпотентность) | `principal = 'C:<endpoint_id>'` + advisory-lock |
| Видимость | [ядро §9](P07-CORE-CONTRACT.md#9-видимость-заявки-в-p06) | Переписка — отдельная категория, не «управление» |
| Коды отказа | [ядро §11](P07-CORE-CONTRACT.md#11-коды-отказа) | Чужое — всегда `404` |
| Границы | [ядро §13](P07-CORE-CONTRACT.md#14-границы-ядра) | Доставка и переписка — предмет 05, не ядра |

Доставка не меняет состояние заявки. Запись результата команды и постановка доставки согласуются в одной транзакции, но повтор доставки не повторяет создание заявки или изменение статуса ([SPEC 05](P07-05-SPEC.md#L36)).

---

## 2. Срезы 05a и 05b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **05a** | Основной маршрут, резерв, неоднозначный исход, видимость недоставки менеджеру | `apps/api/src/infrastructure/outbox/`, `apps/api/src/worker.module.ts`, `apps/api/src/notifications/` (новый модуль), `prisma/migrations/037_p07_notifications/` | 01; полная матрица — после 02/03 | Один intent на событие и цель; одна допустимая резервная попытка; отзыв права между попытками проверяется; `UNKNOWN` не повторяется автоматически |
| **05b** | Переписка CLIENT/INTERNAL, задача менеджеру, обратный звонок | `apps/api/src/requests/{intake,card,dashboard}`, `prisma/migrations/038_p07_messages_callback/` | 05a, 04 для групп | Одно открытое задание на подтверждённую идентичность; внутренние комментарии клиенту не видны; повтор P05 совместим |

**Текущее состояние кода, важное для планирования.**

- Обработчиков нет: worker создаётся с пустой картой ([worker.module.ts:34-35](../apps/api/src/worker.module.ts#L34)), класс прямо это фиксирует ([outbox-worker.ts:14](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L14)). Поэтому ни одно событие сейчас не обрабатывается, а worker забирает только типы из карты обработчиков ([outbox-worker.ts:62](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L62)).
- Worker с БД существует только за допуском процесса: без `ProcessAuthorization` конструктор бросает `ConfigurationError` ([outbox-worker.ts:33-34](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L33)), фабрика требует того же ([factories.ts:41-46](../apps/api/src/bootstrap/factories.ts#L41)).
- Outbox-событие создаётся в транзакции команды с полезной нагрузкой ровно `{requestId, version}` ([effects.ts:109-110](../apps/api/src/requests/intake/effects.ts#L109)); тип события выбирается по команде ([effects.ts:19-20](../apps/api/src/requests/intake/effects.ts#L19)).
- Приёмка эффекта требует ровно одну строку outbox с точным типом и точными ключами payload ([migration.sql:382-389](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L382)).
- Статусы outbox закрыты: `PENDING`, `EXPANDED`, `FAILED` ([migration 20261120000100:25](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L25)); исхода доставки в них нет.
- `event_id` уникален ([migration 20261120000100:28](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L28)) — одна строка outbox на одно событие заявки.
- Права runtime на `outbox_events` колоночные: `status` ([migration 20261120000100:33](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L33)), `attempt_count` ([20261120000200:8](../prisma/migrations/20261120000200_technical_outbox_attempts/migration.sql#L8)), lease-колонки ([20261120000300:15-16](../prisma/migrations/20261120000300_technical_outbox_leases/migration.sql#L15)).

---

## 3. Маршрут уведомлений (05a)

### 3.1. Таблицы

| Таблица | Роль |
|---|---|
| `request_notification_routes` | Закреплённый за заявкой основной канал, получатель и личный opt-in резерва; версия маршрута |
| `notification_attempts` | Одна попытка доставки на событие и вид; исход, внешний идентификатор, корреляция |

### 3.2. Правила маршрута

1. **Маршрут закрепляется один раз и не переезжает.** Для заявки из бота — мессенджер создания; для веб-заявки — канал, подтверждённый из исходной F-сессии; для телефонной — первый явно привязанный к этой заявке мессенджер ([SPEC 05, п. 1](P07-05-SPEC.md#L15)). До привязки телефонной заявки строки маршрута нет, и попытки не создаются: заявка обслуживается в CRM. Просмотр из другого бота маршрут не меняет.
2. **Получатель — исходная идентичность.** `primary_endpoint_id` принадлежит `primary_connection_id` и активной привязке исходной идентичности. Членство в группе не создаёт подписку и не позволяет выбрать адресата из чужого номера ([IDENTITY.md:69](P07-IDENTITY.md#L69)).
3. **Перед каждой попыткой** заново читаются: активная привязка endpoint, действующее согласие `GIVEN` без отзыва, состояние подключения, наличие пользовательского взаимодействия и `route_version`. Отзыв между попытками отменяет отправку и фиксируется как `FAILED` с `failure_code='REVOKED'`.
4. **Opt-in резерва** — единственный носитель настройки в этом срезе: `reserve_opt_in` в строке маршрута. Изменение настройки в профиле номера обновляет все маршруты этой идентичности и повышает `route_version` в одной транзакции. Opt-in недоступен, если у идентичности меньше двух привязанных мессенджеров с правом связи ([Е2, п. 4](P07-SCENARIOS.md#L429)); по умолчанию `false`.
5. **Выбор резервного канала.** Только при подтверждённой недоступности основного и включённом opt-in; среди подходящих — канал с самым недавним действием клиента ([Е2, п. 5](P07-SCENARIOS.md#L430)). Резерв не может быть тем же endpoint, что основной.
6. **Версия маршрута** повышается при смене канала, endpoint или opt-in. Попытка, чья `route_version` устарела, не отправляется.

### 3.3. Правила попытки

| Ситуация | Поведение | Запись |
|---|---|---|
| Событие впервые, маршрут есть | Создать `PRIMARY` в состоянии `PENDING`, затем отправить | `notification_attempts(correlation_id, 'PRIMARY')` |
| Платформа приняла сообщение | Автоматическая отправка завершена; прочтение не учитывается | `state='SENT'`, `external_message_id` |
| Определённый отказ платформы | Попытка провалена; резерв возможен, если opt-in и все основные провалены | `state='FAILED'`, `failure_code` |
| Неоднозначный результат (таймаут, потеря ответа) | Сначала безопасное уточнение в пределах гарантий платформы; при отсутствии такой возможности — терминально | `state='UNKNOWN'`, автоматических повторов нет |
| Резерв | Не более одной попытки на событие, только после доказанной недоставки всех основных | `attempt_kind='RESERVE'` |
| Повтор того же события | Существующая попытка переиспользуется; новая не создаётся | Уникальность `(correlation_id, attempt_kind)` |

**Один intent на событие и цель** обеспечивается уникальностью `(correlation_id, attempt_kind)`, а не проверкой в коде: вставка выполняется до отправки, в отдельной транзакции, и её провал отменяет отправку. Конкурентный запуск двух worker'ов оставляет ровно одну попытку.

**`UNKNOWN` не повторяется автоматически** ([SPEC 05, п. 4](P07-05-SPEC.md#L18)). Это правило сильнее любого желания «дожать» доставку: повтор при неизвестном исходе создаёт дубль у клиента, что запрещено. Ручное уточнение сотрудником — отдельная операция, не входящая в 05a.

**Недоставка видна менеджеру**: проекция строится по `notification_attempts` со `state IN ('FAILED','UNKNOWN')` для заявки. Существующие метрики дашборда закрыты ([dashboard/contract.ts:7-13](../apps/api/src/requests/dashboard/contract.ts#L7)), поэтому это поле карточки и очередь P07-06, а не новая метрика 05a.

---

## 4. Outbox и worker (05a)

### 4.1. Точка встраивания

Доставка не вводит второй очереди. Обработчик подписывается на существующие типы событий заявки и работает внутри действующего контракта очереди:

| Механизм | Действующее поведение | Использование в 05a |
|---|---|---|
| Захват строки | `FOR UPDATE SKIP LOCKED`, только `PENDING` и `next_attempt_at <= now`, истечённый lease переиспользуется ([outbox-store.ts:43-58](../apps/api/src/infrastructure/outbox/outbox-store.ts#L43)) | Один worker на строку; параллельные worker'ы не дублируют |
| Fencing | `lease_owner` + `lease_generation` + `lease_expires_at > clock_timestamp()` ([outbox-store.ts:65-99](../apps/api/src/infrastructure/outbox/outbox-store.ts#L65)) | Потерявший lease обработчик не может записать успех |
| Завершение | `status='EXPANDED'`, lease снят ([outbox-store.ts:66-69](../apps/api/src/infrastructure/outbox/outbox-store.ts#L66)) | Успешная доставка завершает строку; исход хранится в `notification_attempts` |
| Повтор | экспоненциальная задержка, `attempt_count` до 3, затем `FAILED`/`ATTEMPTS_EXHAUSTED` ([outbox-store.ts:20](../apps/api/src/infrastructure/outbox/outbox-store.ts#L20), [:72-80](../apps/api/src/infrastructure/outbox/outbox-store.ts#L72)) | Это retry **очереди**, а не доставки: смешивать нельзя |
| Регистрация | карта обработчиков передаётся в конструктор, в production пуста ([worker.module.ts:34-35](../apps/api/src/worker.module.ts#L34)) | 05a заполняет карту; это изменение поведения, а не добавление файла |

### 4.2. Требования к обработчику

1. **Идемпотентность по данным, не по памяти.** Обработчик перед отправкой читает попытку по `(correlation_id, attempt_kind)`. Если строка уже `SENT`, отправки нет, строка outbox завершается. Это единственная защита от дубля при истечении lease и повторном захвате.
2. **Fencing соблюдается.** Запись результата выполняется только после подтверждённого `complete(lease)`; при `false` обработчик не считает доставку успешной и не пишет второй исход.
3. **Payload недостаточен — читать состояние.** В payload только `requestId` и `version` ([effects.ts:110](../apps/api/src/requests/intake/effects.ts#L110)). Статус, маршрут и получатель читаются из БД в транзакции обработчика.
4. **Восстановление после перезапуска.** Незавершённая строка остаётся `PENDING` с lease, который истечёт; после перезапуска она захватывается снова. Прерванная отправка даёт `PENDING`-попытку без `external_message_id`; повторная отправка допускается только если адаптер доказывает, что первая не принята, иначе попытка переводится в `UNKNOWN`.
5. **Отсутствие маршрута** — не ошибка доставки: строка завершается без попытки (телефонная заявка до привязки, заявка без подтверждённого канала).
6. **Исторический backlog.** Включение обработчика для `REQUEST_EFFECT_RECORDED` захватит и старые `PENDING`-строки P05. Обработчик обязан ограничить выборку моментом включения (настройка `notificationsSince`) и завершать старые строки без отправки.
7. **Новые типы событий.** Для резерва, отложенного до подтверждения недоставки, вводится отдельный тип `P07_NOTIFICATION_RETRY` с `event_id = notification_attempts.id`; `outbox_events.event_id` уникален ([migration 20261120000100:28](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L28)), поэтому переиспользовать исходный `event_id` нельзя. Ограничение типа события — только длина ([migration 20261120000100:26](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L26)), DDL не требуется.

---

## 5. Переписка и обратный звонок (05b)

### 5.1. Переписка

| Правило | Реализация |
|---|---|
| Клиентское и внутреннее разделены | `request_messages.visibility` = `CLIENT` \| `INTERNAL`; клиентская проекция читает только `CLIENT` |
| Внутренние комментарии клиенту не видны | `p06_crm.comments` остаётся staff-only за отдельным грантом ([comments.ts:55-65](../apps/api/src/requests/card/comments.ts#L55)); в `request_messages` не копируется |
| Тело шифруется | Ячейка `foundation.request_payload_cells` с `kind='DETAILS'`, как у комментариев ([comments.ts:31-33](../apps/api/src/requests/card/comments.ts#L31), [:115-120](../apps/api/src/requests/card/comments.ts#L115)) |
| Повтор сохраняет исходный результат | `principal` + `idempotency_key` + HMAC-отпечаток, как в P05 ([effects.ts:96-115](../apps/api/src/requests/intake/effects.ts#L96)); конфликт содержимого → `IDEMPOTENCY_KEY_REUSED` |
| Версия | `request_version` фиксирует состояние заявки на момент сообщения; устаревшая команда отклоняется `PRECONDITION_FAILED` |
| Аудит | `audit_id` обязателен, запись до раскрытия тела |
| Контекст | Сообщение по заявке требует действующего права; групповое — правил видимости переписки P07-04 |

**P05 replay совместим:** отправка сообщения проходит тем же путём, что команда P05 — событие, аудит, строка outbox и `request_command_receipts` в одной транзакции ([effects.ts:102-113](../apps/api/src/requests/intake/effects.ts#L102)), а повтор проверяется `replayReceipt` ([effects.ts:85-94](../apps/api/src/requests/intake/effects.ts#L85)). Существующие коды и результаты ранее выполненных команд не меняются.

### 5.2. Обратный звонок

| Правило | Реализация |
|---|---|
| Только подтверждённый номер из бота | Платформенное доказательство + активная привязка; веб-форма операцию не предоставляет |
| Одно открытое задание на идентичность | Частичный уникальный индекс по `identity_id` при `state IN ('OPEN','ASSIGNED')` |
| Лимиты частоты | Считаются по `callback_requests` для идентичности в окне; исчерпание → `QUOTA` (429) |
| Запрет звонка | `request_call_policies.mode='DO_NOT_CALL'` блокирует ([ядро §6](P07-CORE-CONTRACT.md#6-запрет-звонка-решение-d2)); отсутствие строки права не даёт |
| Право на контекст | Выбранная заявка проверяется теми же правилами, что чтение карточки |
| Legacy | Новые анонимные `CreateCallback`/`ChooseCallback` закрываются версией политики; `CALLBACK_REQUIRED` остаётся метрикой legacy-заявок ([dashboard/contract.ts:18](../apps/api/src/requests/dashboard/contract.ts#L18), [dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36)) |

Существующие строки workflow `CreateCallback` для `F`/`S` ([registry.ts:293](../apps/api/src/requests/workflow/registry.ts#L293)) и поздняя ячейка `ChooseCallback` для `C` ([registry.ts:390-393](../apps/api/src/requests/workflow/registry.ts#L390)) не переписываются: новая версия политики добавляет собственные строки, действующие только на новые заявки ([ядро §5.1](P07-CORE-CONTRACT.md#51-новая-строка-workflow)).

---

## 6. DDL

```sql
-- 037_p07_notifications

CREATE TABLE foundation.request_notification_routes (
    request_id            uuid PRIMARY KEY REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    primary_channel       varchar(8) NOT NULL,
    primary_connection_id uuid NOT NULL REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT,
    primary_endpoint_id   uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    reserve_opt_in        boolean NOT NULL DEFAULT false,
    route_version         integer NOT NULL DEFAULT 1,
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_notification_routes_channel_check CHECK (primary_channel IN ('TG','VK','MAX')),
    CONSTRAINT request_notification_routes_version_check CHECK (route_version >= 1)
);

CREATE TABLE foundation.notification_attempts (
    id                  uuid PRIMARY KEY,
    request_id          uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    route_version       integer NOT NULL,
    attempt_kind        varchar(8) NOT NULL,
    endpoint_id         uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    state               varchar(8) NOT NULL DEFAULT 'PENDING',
    external_message_id varchar(160),
    correlation_id      uuid NOT NULL,
    failure_code        varchar(24),
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    settled_at          timestamptz,
    CONSTRAINT notification_attempts_kind_check CHECK (attempt_kind IN ('PRIMARY','RESERVE')),
    CONSTRAINT notification_attempts_state_check CHECK (state IN ('PENDING','SENT','FAILED','UNKNOWN')),
    CONSTRAINT notification_attempts_intent_key UNIQUE (correlation_id, attempt_kind),
    CONSTRAINT notification_attempts_sent_check CHECK ((state = 'SENT') = (external_message_id IS NOT NULL)),
    CONSTRAINT notification_attempts_settled_check CHECK ((state = 'PENDING') = (settled_at IS NULL)),
    CONSTRAINT notification_attempts_failure_check CHECK (state <> 'FAILED' OR failure_code IS NOT NULL)
);

CREATE INDEX notification_attempts_request_idx
    ON foundation.notification_attempts(request_id, created_at DESC);
CREATE INDEX notification_attempts_undelivered_idx
    ON foundation.notification_attempts(request_id) WHERE state IN ('FAILED','UNKNOWN');

-- 038_p07_messages_callback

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
    payload_cell_id    uuid NOT NULL,
    audit_id           uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_messages_visibility_check CHECK (visibility IN ('CLIENT','INTERNAL')),
    CONSTRAINT request_messages_author_kind_check CHECK (author_kind IN ('C','STAFF')),
    CONSTRAINT request_messages_author_exactly_one_check CHECK (
        (author_kind = 'C' AND author_endpoint_id IS NOT NULL AND author_identity_id IS NOT NULL AND author_staff_id IS NULL)
        OR (author_kind = 'STAFF' AND author_staff_id IS NOT NULL AND author_endpoint_id IS NULL
            AND author_identity_id IS NULL)),
    CONSTRAINT request_messages_principal_check CHECK (principal = CASE author_kind
        WHEN 'C' THEN 'C:' || author_endpoint_id::text
        WHEN 'STAFF' THEN 'STAFF:' || author_staff_id::text END),
    CONSTRAINT request_messages_fingerprint_check CHECK (octet_length(fingerprint) = 32),
    CONSTRAINT request_messages_version_check CHECK (request_version >= 1),
    CONSTRAINT request_messages_idempotency_key UNIQUE (request_id, principal, idempotency_key)
);

CREATE INDEX request_messages_client_idx
    ON foundation.request_messages(request_id, created_at DESC) WHERE visibility = 'CLIENT';

CREATE TABLE foundation.callback_requests (
    id             uuid PRIMARY KEY,
    identity_id    uuid NOT NULL REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT,
    request_id     uuid REFERENCES foundation.requests(id) ON DELETE RESTRICT,
    endpoint_id    uuid NOT NULL REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT,
    state          varchar(12) NOT NULL DEFAULT 'OPEN',
    source         varchar(16) NOT NULL DEFAULT 'CHANNEL',
    correlation_id uuid NOT NULL,
    audit_id       uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    closed_at      timestamptz,
    close_reason   varchar(24),
    CONSTRAINT callback_requests_state_check CHECK (state IN ('OPEN','ASSIGNED','CLOSED','CANCELLED')),
    CONSTRAINT callback_requests_source_check CHECK (source IN ('CHANNEL')),
    CONSTRAINT callback_requests_close_check CHECK ((state IN ('CLOSED','CANCELLED')) = (closed_at IS NOT NULL)),
    CONSTRAINT callback_requests_reason_check CHECK (
        close_reason IS NULL OR close_reason IN ('HANDLED','DUPLICATE','WITHDRAWN','FORBIDDEN'))
);

-- Одно необработанное задание на подтверждённую идентичность.
CREATE UNIQUE INDEX callback_requests_open_identity_key
    ON foundation.callback_requests(identity_id) WHERE state IN ('OPEN','ASSIGNED');
CREATE INDEX callback_requests_rate_idx
    ON foundation.callback_requests(identity_id, created_at DESC);

REVOKE ALL ON foundation.request_notification_routes, foundation.notification_attempts,
    foundation.request_messages, foundation.callback_requests FROM PUBLIC;
GRANT SELECT, INSERT ON foundation.request_notification_routes, foundation.request_messages,
    foundation.callback_requests TO fixlevelup_runtime;
GRANT UPDATE (reserve_opt_in, route_version, updated_at) ON foundation.request_notification_routes TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.notification_attempts TO fixlevelup_runtime;
GRANT UPDATE (state, external_message_id, failure_code, settled_at) ON foundation.notification_attempts TO fixlevelup_runtime;
GRANT UPDATE (state, closed_at, close_reason) ON foundation.callback_requests TO fixlevelup_runtime;
```

`DELETE` не выдан ни на одной таблице: исход доставки и переписка неизменяемы, отмена — состояние, а не удаление.

---

## 7. TS-типы

```ts
export type NotificationChannel = 'TG' | 'VK' | 'MAX';
export type AttemptKind = 'PRIMARY' | 'RESERVE';
export type AttemptState = 'PENDING' | 'SENT' | 'FAILED' | 'UNKNOWN';

export interface NotificationRoute {
  readonly requestId: string; readonly primaryChannel: NotificationChannel;
  readonly primaryConnectionId: string; readonly primaryEndpointId: string;
  readonly reserveOptIn: boolean; readonly routeVersion: number;
}

export interface NotificationAttempt {
  readonly id: string; readonly requestId: string; readonly routeVersion: number;
  readonly attemptKind: AttemptKind; readonly endpointId: string; readonly state: AttemptState;
  readonly externalMessageId: string | null; readonly correlationId: string;
  readonly failureCode: string | null; readonly createdAt: string; readonly settledAt: string | null;
}

/** Результат отправки глазами обработчика: три исхода, не два. */
export type DeliveryOutcome =
  | { readonly kind: 'SENT'; readonly externalMessageId: string }
  | { readonly kind: 'FAILED'; readonly failureCode: string }
  | { readonly kind: 'UNKNOWN' };

export type MessageVisibility = 'CLIENT' | 'INTERNAL';
export type MessageAuthorKind = 'C' | 'STAFF';

export interface RequestMessage {
  readonly id: string; readonly requestId: string; readonly visibility: MessageVisibility;
  readonly authorKind: MessageAuthorKind; readonly requestVersion: number;
  readonly createdAt: string; readonly body: string;
}

export type CallbackState = 'OPEN' | 'ASSIGNED' | 'CLOSED' | 'CANCELLED';

export interface CallbackRequest {
  readonly id: string; readonly identityId: string; readonly requestId: string | null;
  readonly endpointId: string; readonly state: CallbackState;
  readonly createdAt: string; readonly closedAt: string | null;
}
```

`DeliveryOutcome` намеренно трёхзначен: адаптер не имеет права свести `UNKNOWN` к `FAILED`, иначе появится автоматический повтор при неизвестном исходе.

---

## 8. Коды отказа

| Код | HTTP | Когда | Источник |
|---|---|---|---|
| `NOT_FOUND` | 404 | Чужая заявка или чужое задание | ядро §11 |
| `FORBIDDEN` | 403 | Нет права на действие по собственной заявке | ядро §11 |
| `CHANNEL_PROOF_REQUIRED` | 403 | Обратный звонок без подтверждённого номера | ядро §11 |
| `CHANNEL_NOT_READY` | 409 | Подключение не в состоянии `ACTIVE` | ядро §11 |
| `CALLBACK_ALREADY_OPEN` | 409 | Есть необработанное задание этой идентичности | новый |
| `CALLBACK_NOT_ALLOWED` | 403 | Запрет звонка или отсутствие действующего разрешения | новый |
| `NOTIFICATION_ROUTE_UNAVAILABLE` | 409 | Нет закреплённого маршрута (телефонная заявка без привязки) | новый |
| `PRECONDITION_FAILED` | 412 | Устаревшая версия заявки | существующий |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Тот же ключ, другое содержимое | существующий |
| `QUOTA` | 429 | Превышен лимит частоты обратного звонка | существующий |
| `NOT_READY` | 503 | Транспорт или шифрование недоступны | существующий |
| `DEPENDENCY_UNAVAILABLE` | 503 | Не записан обязательный аудит | существующий |

---

## 9. Совместимость

1. **Outbox P05.** Строка outbox остаётся одна на событие заявки: приёмка эффекта требует точного соответствия `o.event_id=e.id`, типа события и ключей payload ([migration.sql:382-389](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L382)). Доставка не вставляет вторую строку с тем же `event_id` и не меняет payload.
2. **`REQUEST_EFFECT_RECORDED`.** Тип вычисляется из команды и не переименовывается ([effects.ts:19-20](../apps/api/src/requests/intake/effects.ts#L19)). 05a только добавляет обработчик этого типа; существующие события читаются без изменений.
3. **Worker без обработчиков.** Пока карта пуста, ни одна строка не захватывается ([outbox-worker.ts:62](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L62)). Заполнение карты — отдельное ревьюируемое изменение: оно включает обработку накопленного backlog, поэтому подпункт 4.2.6 обязателен.
4. **Исходы P05.** Коды, разрешения и результаты ранее выполненных команд сохраняются; повтор команды возвращает прежний receipt ([effects.ts:85-94](../apps/api/src/requests/intake/effects.ts#L85)).
5. **Метрики P06.** `callbackRequired` продолжает означать legacy-заявки в `CALLBACK_REQUIRED` с действующим правом звонка ([dashboard/contract.ts:23-25](../apps/api/src/requests/dashboard/contract.ts#L23)); новые задания обратного звонка в эту метрику не попадают.
6. **Права.** Новые таблицы требуют собственных `GRANT`; колоночные права `outbox_events` не расширяются, кроме случая нового типа события, где DDL не нужен.

---

## 10. Тесты

| Тест | Что доказывает |
|---|---|
| `p07-route-db.test.ts` | Один маршрут на заявку; смена канала повышает `route_version`; получатель — исходная идентичность |
| `p07-attempt-db.test.ts` | Уникальность `(correlation_id, attempt_kind)`; повтор события не создаёт вторую попытку; `SENT` требует внешнего идентификатора |
| `p07-delivery-reserve.test.ts` | Резерв только после доказанной недоставки всех основных; один резерв; выбор канала с самым недавним действием |
| `p07-delivery-revoke.test.ts` | Отзыв права между попытками отменяет отправку; `UNKNOWN` не повторяется автоматически |
| `p07-outbox-handler.test.ts` | Идемпотентность при истечении lease; fencing; отсутствие дубля после перезапуска; строка без маршрута завершается без отправки |
| `p07-outbox-backlog.test.ts` | Исторические `PENDING`-строки до `notificationsSince` завершаются без отправки |
| `p07-messages-db.test.ts` | `INTERNAL` не попадает в клиентскую проекцию; `CLIENT` виден; автор и исходный номер различимы |
| `p07-messages-replay.test.ts` | Повтор с тем же ключом возвращает исходный результат; другой ключ с тем же содержимым создаёт второе сообщение |
| `p07-callback-db.test.ts` | Одно открытое задание на идентичность при конкурентных запросах; лимит частоты; `DO_NOT_CALL` блокирует |

Пропуск теста не считается прохождением. Транспорт в тестах — синтетический порт с управляемыми исходами, включая задержанный ответ и неизвестный результат ([SPEC 05](P07-05-SPEC.md#L51)).

---

## 11. Открытые вопросы к владельцу (Q18/Q20)

| ID | Вопрос | Почему блокирует |
|---|---|---|
| **Q18-1** | Перечень значимых клиентских статусов, при которых отправляется уведомление | Без перечня нельзя определить, какие события порождают попытку ([PLAN:61](P07-PLAN.md#L61)) |
| **Q18-2** | Утверждённые версии шаблонов и точный перечень полей подстановки | Шаблон без утверждённых полей раскрывает лишнее |
| **Q18-3** | Пороги повторов очереди и доставки: сколько попыток очереди допустимо до фиксации `FAILED` | Сейчас `attempt_count` ограничен 3 ([outbox-store.ts:20](../apps/api/src/infrastructure/outbox/outbox-store.ts#L20)); это значение не согласовано для доставки |
| **Q20-1** | Окно и порог лимита частоты обратного звонка (число заданий на номер за период) | Без чисел `QUOTA` не проверяется |
| **Q20-2** | Кто и как закрывает задание обратного звонка и что считается «обработанным» | Определяет переходы `OPEN → ASSIGNED → CLOSED` |
| **Q20-3** | Маршрутизация менеджерских задач: город, роль, очередь | Задача без адресата неотличима от недоставки |

---

## 12. Расхождения с ядром и с текущим кодом

| № | Наблюдение | Следствие |
|---|---|---|
| 1 | Ядро не описывает доставку; §7 говорит только об идемпотентности команд | 05a вводит собственные таблицы; ядро не переопределяется |
| 2 | Payload outbox содержит только `requestId` и `version` ([effects.ts:110](../apps/api/src/requests/intake/effects.ts#L110)) | Обработчик обязан читать состояние заявки, статус из payload недоступен |
| 3 | Статусы outbox закрыты `PENDING`/`EXPANDED`/`FAILED` ([migration 20261120000100:25](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L25)) | `SENT` в outbox невыразим; исход доставки хранится только в `notification_attempts` |
| 4 | `attempt_count` и `ATTEMPTS_EXHAUSTED` относятся к очереди ([outbox-store.ts:20,57](../apps/api/src/infrastructure/outbox/outbox-store.ts#L20)) | Смешение с повторами доставки молча теряло бы уведомления; счётчики разделены |
| 5 | `outbox_events.event_id` уникален ([migration 20261120000100:28](../prisma/migrations/20261120000100_technical_audit_outbox/migration.sql#L28)) | Отложенный резерв требует отдельного типа события с `event_id` = id попытки |
| 6 | Ядро §4.5 говорит, что `ActorClass` расширяется значением `'C'`, но в коде `'C'` уже присутствует ([registry.ts:54](../apps/api/src/requests/workflow/registry.ts#L54)) | Формулировка ядра устарела; расширение класса не требуется, требуется версия политики |
| 7 | Метрика `callbackRequired` привязана к legacy-статусу и `livePhonePermission` ([dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36)) | Новые задания обратного звонка не видны в дашборде до P07-06; 05b даёт проекцию карточки, не метрику |
| 8 | Спека 05 требует «менеджеру создаётся задача», но домена задач в коде нет | 05b создаёт `callback_requests` и сообщения; полноценная задача CRM — P07-06 |
