# P07-03 — контракт реализации: привязка веб-заявки и телефонное оформление

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро контракта](P07-CORE-CONTRACT.md), [спецификация 03](P07-03-SPEC.md), [сценарии А1, А1.2, А3](P07-SCENARIOS.md), [операции P07](P07-OPERATIONS.md#а1-веб-форма-и-двусторонняя-привязка), [контракт 02](P07-02-CONTRACT.md), [план](P07-PLAN.md#L36).

Документ описывает срезы **03a** и **03b** и не переопределяет ядро: идентичность, доказательство, согласие, актор `C`, идемпотентность, статусы, видимость, коды отказа и порядок миграций берутся из [P07-CORE-CONTRACT](P07-CORE-CONTRACT.md) (§1–§12). Доказанная база P05 (`request_session_submits`, `request_effect_guard`, F-сессии, workflow-реестр) не переписывается.

**Граница документа.** Это проектный контракт, не реализация. Ни одна таблица, функция, маршрут или проверка отсюда не создана.

## 1. Статус и область

| Что | Источник | Роль 03 |
|---|---|---|
| F-сессия как единственный якорь F-доказательства, CSRF, срок, отзыв | [service.ts:362-379](../apps/api/src/form-session/service.ts#L362), [legal-sessions.ts:83-108](../apps/api/src/settings/legal/legal-sessions.ts#L83) | Используется как есть |
| `request_session_submits` — ребро подачи, одно на заявку и на сессию | [migration.sql:124-149](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L124) | Используется как есть |
| `request_effect_guard` — исчерпывающая классификация команд | [migration.sql:359-562](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L359) | Расширяется добавочно (§8) |
| `is_waiting_link` — генерируемая колонка от статуса | [migration.sql:75-76](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L75) | Используется как есть |
| Правила продолжения истории, Б3.1, перевыдача | [P07-02-CONTRACT](P07-02-CONTRACT.md) §3–§5 | Обязательный вход 03 |
| `CompleteChannelLink`, `BindAdditionalRequestEndpoint` | [registry.ts:382-389](../apps/api/src/requests/workflow/registry.ts#L382), [LATE_COMMANDS](../apps/api/src/requests/workflow/registry.ts#L105) | **Вводятся в исполняемый набор** (§8) |
| Обратный звонок А1.1, доставка, интерфейсы | ядро §13 | Не входят в 03 (P07-05, P07-06) |

Область 03 — **завершение двух незавершённых путей приёма**: поданная веб-заявка, ожидающая канала, и телефонное обращение, начатое вне веб-формы.

## 2. Срезы 03a и 03b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **03a** | `CompleteChannelLink` исполним для `F+CLAIMANT`: challenge из исходной F, кандидат от подтверждённого endpoint, подтверждение в исходной форме, атомарное потребление и grant, ровно один переход в `MANAGER_REVIEW` | `apps/api/src/requests/channel-link/` (новый модуль), `apps/api/src/requests/{intake,workflow}`, `prisma/migrations/033_p07_channel_link/`, `apps/api/tests/p07-channel-link-*.test.ts` | 02, P05 | Пересланный deep link, чужой F, истёкший и потреблённый токен не дают доступа; повтор не расширяет права; вторая попытка перехода отвергается |
| **03b** | Самозвонок по коду (А1.2) и телефонная заявка (А3): изолированная очередь недооформленных обращений, одноразовый код с TTL и лимитами, отметка «Не подтверждён клиентом», конвертация только из `READY` | `apps/api/src/{requests,files}`, `prisma/migrations/034_p07_intake_call_codes/`, `apps/api/tests/p07-call-code-*.test.ts`, `apps/api/tests/p07-phone-intake-*.test.ts` | 03a, P05 | Код расходуется один раз; номер отсутствует в записи до внесения менеджером; очередь видна только уполномоченным менеджерам; переносит только `READY`; служебный номер не создаёт клиентского доступа |

**03a не включает:** initial intake из бота (P07-01b), групповое чтение (P07-04), доставку уведомлений (P07-05), интерфейсы QR (P07-06).
**03b не включает:** обратный звонок А1.1 (P07-05), доказательное восстановление утраченной F-сессии, реальные адаптеры.

## 3. 03a — привязка поданной веб-заявки через исходную F-сессию

### 3.1. Две стороны и четыре фазы

`CompleteChannelLink` — команда класса `F+CLAIMANT`: форма даёт основание, платформенный endpoint даёт подтверждённый номер. Ни одна сторона не действует в одиночку.

| Фаза | Сторона | Что происходит | Запись |
|---|---|---|---|
| **F** | исходная F-сессия | создаёт защищённый challenge на конкретную поданную заявку; QR и прямая ссылка кодируют один и тот же токен | `channel_link_challenges`, `state='ISSUED'` |
| **CLAIMANT** | подтверждённый endpoint | открывает бота по токену, предъявляет доказательство номера; сервер применяет правила 02 и формирует кандидата | `state='CANDIDATE'`, `candidate_endpoint_id`, `candidate_proof_id` |
| **F-показ** | исходная F-сессия | видит только состояние своего оформления и минимальные признаки кандидата | ничего |
| **F+CLAIMANT** | исходная F-сессия | подтверждает кандидата в том же контексте; атомарное потребление и grant | `state='CONFIRMED'`, `endpoint_bindings`, `request_channel_origins`, `MANAGER_REVIEW` |

Предусловия F-фазы: действующая F-сессия (`request_sessions.revoked_at IS NULL`, `expires_at > dbClock`); заявка в `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK`; ребро `request_session_submits` этой же сессии существует ([migration.sql:124-149](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L124)). Номер, введённый на сайте, — подсказка: кандидатом он не становится ([03-SPEC:15](P07-03-SPEC.md#L15)).

### 3.2. Таблица `channel_link_challenges`

Колонки: `id`, `request_id`, `session_id`, `provider`, `option_version_id`, `token_hash`, `token_key_id`, `issued_at`, `expires_at`, `state`, `candidate_endpoint_id`, `candidate_binding_id`, `candidate_proof_id`, `candidate_number_digest`, `consumed_at`, `event_id`. `session_id` — публичный F-селектор (`request_sessions.id`); `token_hash` — keyed hash непредсказуемого токена, сам токен не хранится.

Ограничения: `state IN ('ISSUED','CANDIDATE','CONFIRMED','EXPIRED','REVOKED')`; `provider IN ('TG','VK','MAX')`; `octet_length(token_hash)=32`; `token_hash` уникален; `expires_at > issued_at`; `(state='CONFIRMED') = (consumed_at IS NOT NULL AND event_id IS NOT NULL)`; `(state IN ('CANDIDATE','CONFIRMED')) = (candidate_endpoint_id IS NOT NULL AND candidate_proof_id IS NOT NULL)`.

Частичные уникальные индексы: `channel_link_challenges_open_session_key (session_id) WHERE state IN ('ISSUED','CANDIDATE')` — у сессии один живой challenge; `channel_link_challenges_confirmed_request_key (request_id) WHERE state='CONFIRMED'` — заявка подтверждается один раз.

### 3.3. Фаза CLAIMANT: формирование кандидата

Endpoint предъявляет токен и доказательство. Проверки: `token_hash` найден и `state='ISSUED'`; `T0 < expires_at`; доказательство по таблице ядра §2.2; `provider` challenge совпадает с провайдером подключения; заявка всё ещё в waiting-статусе; решение 02 (`continueHistory`) даёт `CONTINUED` либо `ISOLATED` с привязкой.

Кандидат записывается только при успехе всех проверок; иначе challenge остаётся `ISSUED`, а клиент получает нейтральный ответ. Кандидат **не** читает форму и **не** раскрывает историю: проекция содержит провайдера, маскированный номер и запрошенный статус ([03-SPEC:16](P07-03-SPEC.md#L16), [операции §А1](P07-OPERATIONS.md#L22)).

### 3.4. Фаза F+CLAIMANT: подтверждение

Одна транзакция под `SELECT ... FOR UPDATE` на challenge, затем на заявке:

1. Повторно проверить F-доказательство (CSRF, срок, отзыв) — F не подтверждает чужой контекст.
2. Повторно проверить кандидата: `state='CANDIDATE'`, доказательство не просрочено, привязка кандидата `ACTIVE`, основание 02 всё ещё действует.
3. `UPDATE channel_link_challenges SET state='CONFIRMED', consumed_at=$T0, event_id=$event`.
4. Вставить `endpoint_bindings` для кандидата (если 02 ещё не создала) и `request_channel_origins` с `proof_id`, `consent_id` канала, `binding_id`.
5. `UPDATE requests SET status='MANAGER_REVIEW' WHERE id=$id AND status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK')` — ровно одна строка, иначе `CONFLICT`; `is_waiting_link` сбрасывается автоматически ([migration.sql:75-76](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L75)).
6. Записать событие и receipt через `writeEffect` ([effects.ts:96-115](../apps/api/src/requests/intake/effects.ts#L96)) с `principal='F:<session>'`, аудит и outbox.

**Ровно один переход.** Гарантируется тремя независимыми барьерами: `channel_link_challenges_confirmed_request_key`; условие `WHERE status IN (...)` в п.5; версия заявки в receipt. Вторая попытка видит `MANAGER_REVIEW` и получает `CONFLICT` (409), а не второй эффект.

### 3.5. Запреты, которые проверяются явно

| Сценарий | Поведение | Код |
|---|---|---|
| Пересланный deep link открыт в другом браузере | нет F-cookie этой сессии → `selectFormCookie` не находит proof | `UNAUTHENTICATED` (401) |
| Токен предъявлен без F-подтверждения | кандидат формируется, но доступа к заявке нет | — |
| Истёкший challenge | `state='EXPIRED'`, ответ не раскрывает существование заявки | `NOT_FOUND` (404) |
| Потреблённый challenge | повтор с тем же ключом → исходный результат; иначе | `IDEMPOTENCY_KEY_REUSED` (409) |
| Чужая F-сессия (другой черновик того же клиента) | challenge привязан к `session_id`; чужой селектор не подходит | `UNAUTHENTICATED` (401) |
| Истечение ссылки | действующая F-сессия выпускает новый challenge; прежний переходит в `REVOKED` | — |
| Утрата F-сессии | клиент начинает новое оформление или звонит менеджеру; восстановление записи не выполняется | `UNAUTHENTICATED` (401) |
| Повтор подтверждения | исходный результат, `replayed:true` (200), новых прав нет | 200 |

Совпадение телефона и переход по ссылке сами по себе доступа не дают ([сценарии А1](P07-SCENARIOS.md#L98)).

## 4. 03b — самозвонок по коду (А1.2) и телефонная заявка (А3)

### 4.1. Недооформленное обращение

Предварительная запись создаётся по явному выбору «Я сейчас позвоню сам» и **не является заявкой**: до сопоставления у неё нет `request_id`, нет статуса заявки и нет телефонного номера. Она не входит в реестр P06 и не выдаёт клиентских прав.

| Свойство | Требование | Источник |
|---|---|---|
| Основание обработки | проверяется до сохранения записи и до выпуска кода; запись и код создаются атомарно | [операции §А1.2](P07-OPERATIONS.md#L28) |
| Номер | в записи отсутствует; тело формы проходит `PII_REJECTED`-скан и не содержит `phone`/`name`/`address` | [contract.ts:98-128](../apps/api/src/form-session/contract.ts#L98), [contract.ts:230-254](../apps/api/src/form-session/contract.ts#L230) |
| Доступ | только менеджеры с отдельным полномочием и актуальным городским scope; межгородской поиск по коду запрещён | [03-SPEC:23](P07-03-SPEC.md#L23) |
| Очередь | минимальные сведения: город, время, состояние, служебные идентификаторы | [операции §А1.2](P07-OPERATIONS.md#L30) |
| Состояния | `OPEN`, `CONSUMED`, `EXPIRED`, `CANCELLED`; переходы только вперёд | [операции §А1.2](P07-OPERATIONS.md#L31) |
| Очистка | невостребованная запись и её временные материалы удаляются по сроку хранения; срок — решение владельца (§11) | [03-SPEC:25](P07-03-SPEC.md#L25) |

### 4.2. Код обращения

| Свойство | Требование |
|---|---|
| Одноразовость | потребление переводит `state='CONSUMED'`; частичный уникальный индекс `(preliminary_id) WHERE state='CONSUMED'` исключает второе сопоставление |
| TTL | `expires_at = issued_at + intakeCallCodeTtl`; сравнение по серверным часам, не по часам хоста ([basis.ts:8](../apps/api/src/requests/intake/basis.ts#L8)) |
| Хранение | keyed hash с ротацией ключей (`code_key_id`); сам код не хранится, не логируется, не попадает в аудит и URL |
| Лимиты перебора | три независимых ведра: выпуск по источнику, выпуск глобально, потребление сотрудником; при исчерпании — `QUOTA` (429) |
| Права | код не является паролем и не даёт клиентского доступа к содержимому записи |
| Сопоставление | только по коду; поиск по адресу, телефону или описанию закрыт |

Код предъявляется менеджером в разговоре; публичный lookup по коду запрещён.

### 4.3. Конвертация в заявку

Выполняется одной транзакцией; частичные эффекты недопустимы.

1. Проверить полномочие сотрудника, городской scope, `state='OPEN'`, `T0 < expires_at`, отсутствие `CONSUMED`.
2. Погасить код: `state='CONSUMED'`, `consumed_at`, `staff_id`, `request_id`.
3. Создать заявку штатным путём `submitStaff` ([service.ts:280-327](../apps/api/src/requests/intake/service.ts#L280)) — новый путь приёма не вводится.
4. Записать `request_intake_provenance` ([migration.sql:344-357](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L344)) и `request_contact_attestations` с `state='MANAGER_ENTERED_UNVERIFIED'`.
5. Перенести только `READY`-вложения из разрешённого контекста с повторной проверкой прав ([ready-attachment.ts:439-441](../apps/api/src/files/file-access/ready-attachment.ts#L439)).
6. Записать аудит и outbox; повтор возвращает безопасный результат прежнего оформления после проверки прав.

**Отметка «Не подтверждён клиентом».** Снимается только платформенным доказательством по правилам 02 и 03a; менеджерское внесение номера само по себе клиентской авторизации не создаёт ([сценарии §1.2](P07-SCENARIOS.md#L26), [03-SPEC:31](P07-03-SPEC.md#L31)).

**Служебный номер.** Телефон компании, показанный клиенту в А1.2, не создаёт строку `channel_endpoints`, не создаёт `endpoint_bindings` и не может быть предъявлен как доказательство. Иначе говоря, разговор по служебному номеру не порождает клиентского доступа.

### 4.4. А3 без кода

Без кода или после истечения менеджер оформляет новое обращение тем же `submitStaff`: заявка создаётся сразу с контактом и отметкой `MANAGER_ENTERED_UNVERIFIED`, обслуживается по телефону независимо от подключения бота ([сценарии А3](P07-SCENARIOS.md#L174)). Совпадения описания, адреса или телефона недостаточны для сопоставления с черновиком.

## 5. DDL

Полный SQL срезов 03: 033 (03a) и 034 (03b), продолжают 031–032 [контракта 02](P07-02-CONTRACT.md#6-ddl).

```sql
-- 033 · 03a: challenge привязки поданной заявки.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE TABLE foundation.channel_link_challenges (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES foundation.requests(id),
    session_id uuid NOT NULL REFERENCES foundation.request_sessions(id),
    provider varchar(8) NOT NULL CHECK (provider IN ('TG','VK','MAX')),
    option_version_id uuid NOT NULL,
    token_hash bytea NOT NULL CHECK (octet_length(token_hash)=32),
    token_key_id varchar(64) NOT NULL,
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CANDIDATE','CONFIRMED','EXPIRED','REVOKED')),
    candidate_endpoint_id uuid REFERENCES foundation.channel_endpoints(id),
    candidate_binding_id uuid REFERENCES foundation.endpoint_bindings(id),
    candidate_proof_id uuid REFERENCES foundation.channel_proofs(id),
    candidate_number_digest bytea CHECK (candidate_number_digest IS NULL
        OR octet_length(candidate_number_digest)=32),
    consumed_at timestamptz,
    event_id uuid REFERENCES foundation.request_events(id),
    CHECK (expires_at > issued_at),
    CHECK ((state='CONFIRMED') = (consumed_at IS NOT NULL AND event_id IS NOT NULL)),
    CHECK ((state IN ('CANDIDATE','CONFIRMED'))
        = (candidate_endpoint_id IS NOT NULL AND candidate_proof_id IS NOT NULL)),
    CONSTRAINT channel_link_challenges_token_key UNIQUE (token_hash),
    -- Ребро подачи: challenge существует только для поданной этой же сессией заявки.
    CONSTRAINT channel_link_challenges_submit_fkey FOREIGN KEY (request_id, session_id)
        REFERENCES foundation.request_session_submits(request_id, session_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX channel_link_challenges_open_session_key
    ON foundation.channel_link_challenges(session_id) WHERE state IN ('ISSUED','CANDIDATE');
CREATE UNIQUE INDEX channel_link_challenges_confirmed_request_key
    ON foundation.channel_link_challenges(request_id) WHERE state='CONFIRMED';

-- Один переход в MANAGER_REVIEW: строка подтверждения ровно одна на заявку.
CREATE TABLE foundation.channel_link_completions (
    request_id uuid PRIMARY KEY REFERENCES foundation.requests(id),
    challenge_id uuid NOT NULL UNIQUE REFERENCES foundation.channel_link_challenges(id),
    event_id uuid NOT NULL UNIQUE REFERENCES foundation.request_events(id),
    binding_id uuid NOT NULL REFERENCES foundation.endpoint_bindings(id),
    completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON foundation.channel_link_challenges, foundation.channel_link_completions
    FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, candidate_endpoint_id, candidate_binding_id,
    candidate_proof_id, candidate_number_digest, consumed_at, event_id)
    ON foundation.channel_link_challenges TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.channel_link_completions TO fixlevelup_runtime;
DO $$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ARRAY['channel_link_challenges','channel_link_completions'] LOOP
        EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON foundation.%I
            FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change()',
            rel||'_immutable', rel);
    END LOOP;
END $$;
COMMIT;
```

```sql
-- 034 · 03b: недооформленное обращение, код и отметка контакта.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE TABLE foundation.intake_preliminary_requests (
    id uuid PRIMARY KEY,
    city_id uuid NOT NULL REFERENCES foundation.service_cities(id),
    city_version_id uuid NOT NULL,
    source_entry_id uuid NOT NULL,
    source_version_id uuid NOT NULL,
    session_id uuid REFERENCES foundation.request_sessions(id),
    consent_id uuid,
    state varchar(16) NOT NULL DEFAULT 'OPEN'
        CHECK (state IN ('OPEN','CONSUMED','EXPIRED','CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    purge_after timestamptz NOT NULL,
    request_id uuid REFERENCES foundation.requests(id),
    CHECK (purge_after > created_at),
    CHECK ((state='CONSUMED') = (request_id IS NOT NULL)),
    -- Тот же неизменяемый городской контекст, что у заявки (023:90-92).
    CONSTRAINT intake_preliminary_city_fkey FOREIGN KEY (city_id, city_version_id)
        REFERENCES foundation.service_city_versions(city_id, id)
);
-- Черновик шифруется отдельно от заявки: request_payload_cells требует
-- request_id NOT NULL (023:110-136) и для записи без заявки неприменим.
CREATE TABLE foundation.intake_preliminary_payloads (
    id uuid PRIMARY KEY,
    preliminary_id uuid NOT NULL UNIQUE REFERENCES foundation.intake_preliminary_requests(id),
    key_id varchar(64) NOT NULL,
    wrapped_dek bytea NOT NULL,
    nonce bytea NOT NULL CHECK (octet_length(nonce)=12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 16 AND 60000),
    auth_tag bytea NOT NULL CHECK (octet_length(auth_tag)=16),
    aad_context varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE foundation.intake_call_codes (
    id uuid PRIMARY KEY,
    preliminary_id uuid NOT NULL UNIQUE REFERENCES foundation.intake_preliminary_requests(id),
    code_hash bytea NOT NULL CHECK (octet_length(code_hash)=32),
    code_key_id varchar(64) NOT NULL,
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','CANCELLED')),
    consumed_at timestamptz,
    consumed_by_staff_id uuid REFERENCES foundation.staff(id),
    request_id uuid REFERENCES foundation.requests(id),
    CHECK (expires_at > issued_at),
    CHECK ((state='CONSUMED') = (consumed_at IS NOT NULL AND consumed_by_staff_id IS NOT NULL
        AND request_id IS NOT NULL)),
    CONSTRAINT intake_call_codes_hash_key UNIQUE (code_hash)
);
-- Одно потребление на запись: второе сопоставление невозможно.
CREATE UNIQUE INDEX intake_call_codes_consumed_key
    ON foundation.intake_call_codes(preliminary_id) WHERE state='CONSUMED';
CREATE INDEX intake_call_codes_open_idx ON foundation.intake_call_codes(expires_at) WHERE state='ISSUED';

-- Лимиты выпуска и перебора: отдельные ведра, форма 024 без её изменения.
CREATE TABLE foundation.intake_call_throttle_buckets (
    id uuid PRIMARY KEY,
    kind varchar(16) NOT NULL CHECK (kind IN ('ISSUE_SOURCE','ISSUE_GLOBAL','REDEEM_STAFF')),
    key_hash varchar(64) NOT NULL CHECK (key_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
    window_started_at timestamptz NOT NULL,
    window_seconds integer NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400),
    hit_count integer NOT NULL CHECK (hit_count BETWEEN 1 AND 1000000),
    CONSTRAINT intake_call_throttle_buckets_key UNIQUE (kind, key_hash, window_started_at)
);

-- Отметка контакта: менеджерский ввод не равен клиентскому подтверждению.
CREATE TABLE foundation.request_contact_attestations (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES foundation.requests(id),
    contact_revision_id uuid NOT NULL,
    state varchar(32) NOT NULL CHECK (state IN ('MANAGER_ENTERED_UNVERIFIED','CLIENT_CONFIRMED')),
    source varchar(16) NOT NULL CHECK (source IN ('STAFF','CHANNEL')),
    event_id uuid REFERENCES foundation.request_events(id),
    proof_id uuid REFERENCES foundation.channel_proofs(id),
    staff_id uuid REFERENCES foundation.staff(id),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_contact_attestations_revision_fkey FOREIGN KEY (request_id, contact_revision_id)
        REFERENCES foundation.request_contact_revisions(request_id, id) ON DELETE RESTRICT,
    CHECK ((source='STAFF') = (staff_id IS NOT NULL)),
    CHECK ((source='CHANNEL') = (proof_id IS NOT NULL))
);
CREATE UNIQUE INDEX request_contact_attestations_unverified_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='MANAGER_ENTERED_UNVERIFIED';
CREATE UNIQUE INDEX request_contact_attestations_confirmed_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='CLIENT_CONFIRMED';

REVOKE ALL ON foundation.intake_preliminary_requests, foundation.intake_preliminary_payloads,
    foundation.intake_call_codes, foundation.intake_call_throttle_buckets,
    foundation.request_contact_attestations FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, request_id) ON foundation.intake_preliminary_requests
    TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.intake_preliminary_payloads TO fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, consumed_at, consumed_by_staff_id, request_id)
    ON foundation.intake_call_codes TO fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(hit_count) ON foundation.intake_call_throttle_buckets
    TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.request_contact_attestations TO fixlevelup_runtime;
COMMIT;
```

## 6. TS-типы

```ts
import type { Actor } from '../requests/intake/effects.js';
import type { ChannelClaim } from './identity.js';

export type ChallengeState = 'ISSUED' | 'CANDIDATE' | 'CONFIRMED' | 'EXPIRED' | 'REVOKED';
export type ChannelProvider = 'TG' | 'VK' | 'MAX';

export interface IssueChallengeInput {
  readonly requestId: string; readonly provider: ChannelProvider;
  readonly optionVersionId: string; readonly key: string;
}
export interface IssueChallengeResult {
  readonly challengeId: string; readonly token: string;   // единственный раз, далее только hash
  readonly expiresAt: string;
}
/** Кандидат от подтверждённого endpoint. Историю и форму не читает. */
export interface ClaimChallengeInput { readonly token: string; readonly claim: ChannelClaim }
export interface CandidateView {
  readonly provider: ChannelProvider; readonly maskedNumber: string;
  readonly requestedStatus: 'MANAGER_REVIEW';
}
export interface ConfirmChallengeInput { readonly challengeId: string; readonly key: string; readonly ifMatch: string }
export interface ConfirmChallengeResult {
  readonly requestId: string; readonly publicNumber: string; readonly status: 'MANAGER_REVIEW';
  readonly version: number; readonly bindingId: string; readonly replayed: boolean;
}

export type PreliminaryState = 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';
export interface CreatePreliminaryInput {
  readonly cityId: string; readonly sourceEntryId: string;
  readonly consent: { readonly evidenceId: string; readonly documentVersionId: string };
  readonly draft: Readonly<Record<string, never>>;   // PII запрещены на этом шаге
  readonly key: string;
}
export interface CreatePreliminaryResult {
  readonly preliminaryId: string; readonly code: string;   // показывается клиенту один раз
  readonly codeExpiresAt: string; readonly companyPhone: string;
}
export interface RedeemCallCodeInput {
  readonly code: string; readonly key: string;
  readonly contact: { readonly name: string; readonly phone: string };
  readonly attachments?: readonly string[];   // только READY
}
export interface RedeemCallCodeResult {
  readonly requestId: string; readonly publicNumber: string; readonly status: string;
  readonly contactAttestation: 'MANAGER_ENTERED_UNVERIFIED'; readonly replayed: boolean;
}

/** Единственный порт 03: HTTP, адаптеры и CRM вызывают только его. */
export interface ChannelLinkApi {
  issueChallenge(actor: Actor, input: IssueChallengeInput): Promise<IssueChallengeResult>;
  claimChallenge(input: ClaimChallengeInput): Promise<CandidateView>;
  readCandidate(actor: Actor, challengeId: string): Promise<CandidateView | null>;
  confirmChallenge(actor: Actor, input: ConfirmChallengeInput): Promise<ConfirmChallengeResult>;
}
export interface CallIntakeApi {
  createPreliminary(actor: Actor, input: CreatePreliminaryInput): Promise<CreatePreliminaryResult>;
  listPreliminary(actor: Actor, query: { cityId: string; state: PreliminaryState }):
    Promise<readonly { preliminaryId: string; createdAt: string; state: PreliminaryState }[]>;
  redeemCode(actor: Actor, input: RedeemCallCodeInput): Promise<RedeemCallCodeResult>;
}
```

## 7. Коды отказа

Новых кодов 03 не вводит: используются коды ядра §11 и действующий словарь [errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3). Отказы F-поверхности дополнительно выражаются закрытым словарём [contract.ts:60-73](../apps/api/src/form-session/contract.ts#L60).

| Код | HTTP | Когда в 03 |
|---|---|---|
| `CHANNEL_PROOF_REQUIRED` | 403 | кандидат без доказательства номера или с недопустимым методом |
| `CHANNEL_PROOF_STALE` | 409 | доказательство кандидата просрочено к моменту подтверждения |
| `IDENTITY_CONFLICT` | 409 | правила 02 не дают продолжения либо номер занят другой идентичностью |
| `BINDING_REVOKED` | 404 | привязка кандидата отозвана до подтверждения |
| `HISTORY_NOT_AVAILABLE` | 404 | продолжение прежней истории недоступно по 02 |
| `NOT_FOUND` | 404 | challenge истёк, отозван или неизвестен; запись по коду недоступна |
| `CONFLICT` | 409 | заявка уже не в waiting-статусе; код уже потреблён другой операцией |
| `IDEMPOTENCY_KEY_REUSED` | 409 | тот же ключ с другим содержимым |
| `PRECONDITION_FAILED` | 412 | устаревший `if-match` заявки при подтверждении |
| `QUOTA` | 429 | исчерпан лимит выпуска или перебора кода |
| `FORBIDDEN` | 403 | нет полномочия менеджера или городского scope |
| `PII_REJECTED` | 400 | персональные поля в теле предварительного обращения |
| `NOT_READY` | 503 | незавершённый исход транзакции |

## 8. Совместимость

`CompleteChannelLink` и `BindAdditionalRequestEndpoint` сейчас **не входят в исполняемый набор**: они объявлены только как `AWAIT_DEPENDENCY` ([registry.ts:382-389](../apps/api/src/requests/workflow/registry.ts#L382)), входят в `LATE_COMMANDS` ([registry.ts:104-119](../apps/api/src/requests/workflow/registry.ts#L104)) и отсутствуют в исполняемом `CommandName` ([registry.ts:56-60](../apps/api/src/requests/workflow/registry.ts#L56)). `decide()` для них всегда возвращает `target: null` ([registry.ts:711-719](../apps/api/src/requests/workflow/registry.ts#L711)).

| Что | Как вводится | Что не ломается |
|---|---|---|
| Исполняемый `CompleteChannelLink` | без версионирования (решение D5 ядра §0 отклонено): строка переносится из `AWAIT_DEPENDENCY` в исполняемые; безопасность обеспечивает обязательное доказательство challenge+completion, а не номер версии | `SUPPORTED_WORKFLOW_VERSIONS` ([registry.ts:207](../apps/api/src/requests/workflow/registry.ts#L207)) **не меняется**; `p07-workflow-compat` доказывает, что исполнение без строки `channel_link_completions` невозможно |
| Строка `CompleteChannelLink` | `actors:['F+CLAIMANT']`, `from:['WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK']`, `to:['MANAGER_REVIEW']`, поле `versions` не вводится | `decide()` берёт первую подходящую строку; прежние строки P05 не меняются |
| `CommandName` | расширяется значением `CompleteChannelLink`; исполнение дополнительно требует строку `channel_link_completions` (см. ниже) | `LATE_COMMANDS` сохраняет прочие поздние команды неисполнимыми; `isLateCommand` ([registry.ts:131-133](../apps/api/src/requests/workflow/registry.ts#L131)) остаётся верным для них |
| `request_effect_guard` | добавочная ветвь: `actor_type='F'` + `command='CompleteChannelLink'` требует строку `channel_link_completions` с этим `event_id` и `session_id` исходной подачи | действующие ветви F/STAFF ([migration.sql:375-379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375)) не изменяются |
| F-команды P05 | `WithdrawPhonePermission`, `CancelRequest`, `ChooseCallback` сохраняют свои проверки ([migration.sql:420-428](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L420)) | — |
| `is_waiting_link` | не меняется: переход в `MANAGER_REVIEW` сбрасывает его автоматически | — |
| Видимость P06 | третья ветвь `registryVisibilitySql` ([registry/store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39)) добавляется в 01/03a; карточка переходит на общий `requestBasis(row)` | телефонный поиск P06 ([registry/store.ts:89-96](../apps/api/src/requests/registry/store.ts#L89)) не меняется |
| `submitStaff` | А3 и конвертация кода используют существующий путь ([service.ts:280-327](../apps/api/src/requests/intake/service.ts#L280)) | новый путь приёма не вводится |

**Вложения.** `request_files` требует `owner_session_id` и ссылается на `file_upload_intents(id, owner_request_session_id)` ([migration.sql:254-262](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L254)); у недооформленного обращения F-сессии может не быть. Поэтому 03b допускает перенос только `READY`-публикаций, чей владелец — контекст самой записи, и отклоняет остальные; расширение владельца загрузки — предмет отдельного решения (§11).

## 9. Тесты

| Файл | Что доказывает |
|---|---|
| `apps/api/tests/p07-channel-link-unit.test.ts` | Допустимые переходы `state`, запрет второго `CONFIRMED` на заявку, запрет второго открытого challenge у сессии |
| `apps/api/tests/p07-channel-link-db.test.ts` | Успешное подтверждение даёт ровно один переход в `MANAGER_REVIEW`; кандидат без подтверждения F не открывает заявку; `endpoint_bindings` и `request_channel_origins` создаются один раз |
| `apps/api/tests/p07-channel-link-isolation.test.ts` | Пересланный deep link, чужой F-селектор, истёкший и потреблённый токен не завершают привязку; перевыпуск ссылки гасит прежнюю |
| `apps/api/tests/p07-call-code-db.test.ts` | Код одноразовый, TTL по серверным часам, лимиты выпуска и перебора дают `QUOTA`, номер отсутствует в записи до внесения менеджером |
| `apps/api/tests/p07-phone-intake-db.test.ts` | Конвертация только из `OPEN`, только `READY`-вложения, отметка `MANAGER_ENTERED_UNVERIFIED`, служебный номер не создаёт `channel_endpoints` и клиентского доступа, повтор не создаёт вторую заявку |

```powershell
corepack pnpm run build
corepack pnpm run db:test-migrations
corepack pnpm run db:test-constraints
corepack pnpm exec vitest run apps/api/tests/p07-channel-link-unit.test.ts apps/api/tests/p07-channel-link-db.test.ts apps/api/tests/p07-channel-link-isolation.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-call-code-db.test.ts apps/api/tests/p07-phone-intake-db.test.ts
corepack pnpm exec vitest run apps/api/tests/form-session-http.test.ts apps/api/tests/p05-intake-http.test.ts apps/api/tests/p06-registry.test.ts
```

Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in; пропуск не засчитывается.

## 10. Расхождения с ядром

| № | Наблюдение | Что предлагается |
|---|---|---|
| Р1 | Ядро §4.4 перечисляет для `C` только `CreateRepair`; класс `F+CLAIMANT` и команда `CompleteChannelLink` в ядре не описаны, а в коде объявлены лишь как поздние ([registry.ts:382-385](../apps/api/src/requests/workflow/registry.ts#L382)). Таблицы challenge и правил его потребления в ядре нет | Ввести `channel_link_challenges` и `channel_link_completions` (033) и описать класс `F+CLAIMANT` в §3; ядру это не противоречит, но ядро эту ветвь не покрывает |
| Р2 | Ядро §11 не содержит кода для истёкшего или потреблённого challenge | Использовать `NOT_FOUND` (404) без раскрытия существования заявки; словарь не расширять |
| Р3 | В P05 нет носителя отметки «Не подтверждён клиентом»: `request_contact_revisions` знает только `mode` (`PHONE`/`MESSENGER`) ([migration.sql:169-185](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L169)) | Ввести `request_contact_attestations` (034) как отдельную append-only сущность вместо изменения контактных ревизий |
| Р4 | `request_staff_evidence.purpose` закрыт четырьмя значениями ([migration.sql:96](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L96)); отдельного основания для телефонного приёма по коду нет | Использовать действующий `MANUAL_INTAKE`; при требовании раздельного основания — отдельное решение владельца, а не молчаливое расширение CHECK |
| Р5 | `request_files` требует F-сессию владельца ([migration.sql:262](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L262)), поэтому вложения недооформленного обращения без F перенести нельзя | Ограничить перенос контекстом записи и вынести расширение владельца в открытые вопросы (§11) |

## 11. Открытые вопросы к владельцу

1. **TTL кода, квоты и обработка повтора** ([P07-PLAN:60](P07-PLAN.md#L60)): значения `intakeCallCodeTtl`, размеры вёдер `ISSUE_SOURCE`/`ISSUE_GLOBAL`/`REDEEM_STAFF`, окно и поведение при исчерпании.
2. **Источники полномочий сотрудника** для очереди недооформленных обращений и для сопоставления по коду: новая capability или действующие `requests.create`/`requests.read`.
3. **Срок хранения и механизм очистки** невостребованных записей и временных материалов ([03-SPEC:25](P07-03-SPEC.md#L25)).
4. **Восстановление утраченной F-сессии**, если оно войдёт в scope: сейчас его нет, и клиент начинает новое оформление ([IDENTITY §MUST Q03/Q17](P07-IDENTITY.md#L20)).
5. **Владелец загрузки для недооформленного обращения**: собственный upload-контекст записи или запрет вложений до конвертации.
6. **Судьба заявок, созданных новым аккаунтом до Б3.1**, и их проекция после подтверждения прежней истории ([02-SPEC:39](P07-02-SPEC.md#L39)).
