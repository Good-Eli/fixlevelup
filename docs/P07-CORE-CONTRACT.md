# P07 — ядро контракта реализации

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [сценарии v0.8](P07-SCENARIOS.md), [план](P07-PLAN.md), [аудит спецификации](P07-01-SPEC.md) и сверка исходного кода на `8ea0e02`.

Документ фиксирует сквозные сущности, которые используют все подэтапы P07: идентичность номера, доказательство платформы, согласие канала, актор `C`, идемпотентность, словарь клиентских статусов, видимость P06, активность и коды отказа. Контракты подэтапов — [01](P07-01-CONTRACT.md), [02](P07-02-CONTRACT.md), [03](P07-03-CONTRACT.md), [04](P07-04-CONTRACT.md), [05](P07-05-CONTRACT.md), [06](P07-06-CONTRACT.md), [адаптеры](P07-ADAPTER-CONTRACT.md).

**Граница документа.** Это проектный контракт, не реализация. Ни одна таблица, колонка, проверка или команда отсюда не создана. Миграции P01–P05 не переписываются: все изменения добавочные.

---

## 0. Решения владельца

Решения согласованы с владельцем 30.11.2026 и действуют как обязательные. Отклонённые варианты сохранены, чтобы к ним не возвращались повторно.

| ID | Статус | Решение |
|---|---|---|
| **D1** | **утверждено** | Новая третья форма создания `REPAIR` в БД: актор `C` + статус `NEW` + предпочтение `MESSENGER` + ровно одна запись происхождения канала, без телефонных строк и без `request_channel_choices`. Заявка из бота попадает в общую очередь `NEW` рядом с телефонными |
| **D2** | **утверждено** | Отдельная сущность запрета звонка `request_call_policies` с режимами `DO_NOT_CALL` / `UNSPECIFIED`; право на звонок по-прежнему требует `GIVEN` |
| **D3** | **утверждено** | Новый `actor_type='C'` + колонка `actor_channel_endpoint_id` + новая формула `principal`. Платформа создавшей заявки указывается явно (см. §4.6) |
| **D4** | **утверждено в изменённом виде** | Одна таблица `consent_records`, но привязка обязательна: у строки есть либо веб-сессия, либо аккаунт мессенджера, третьего не дано. Отдельная таблица `channel_consent_records` **отклонена**; вариант «согласие без привязки» **отклонён** как создающий непроверяемое согласие |
| **D5** | **отклонено** | Версионирование строк workflow не вводится: проект до релиза, заявок нет, а новая строка `C` не совпадает с прежними по актору. Взамен — защитный тест (§15) |
| **D6** | **утверждено** | Клиентский словарь: `ACCEPTED`/`UNDER_REVIEW`/`IN_PROGRESS`/`CLOSED`/`CANCELLED`/`UNKNOWN` |
| **D7** | **утверждено в изменённом виде** | Отдельная метка источника для каждого мессенджера: `CHANNEL_TG`, `CHANNEL_VK`, `CHANNEL_MAX` (COMPANY scope), а не одна общая `CHANNEL_BOT` |
| **D8** | **утверждено** | Номер хранится и как digest для поиска, и как шифротекст на уровне идентичности, новый `PayloadKind='IDENTITY_PHONE'` |
| **D9** | **утверждено** | Отказ в доступе к чужой истории всегда `404 NOT_FOUND`, никогда `403` |
| **D10** | **утверждено** | Срок свежести доказательства — 15 минут. Сейчас значение в конфиге; переезд в админку — P07-06 |
| **D11** | **утверждено** | Код обращения А1.2: одна буква + три цифры, случайный, уникален среди действующих черновиков. Лимита попыток нет: менеджер видит очередь своего города и фильтрует её сам, код — средство поиска, а не секрет |
| **D12** | **утверждено** | Очередь черновиков самозвонка не скрывается от менеджеров: видна в пределах города/зоны менеджера |
| **D13** | **утверждено** | Невостребованный черновик через 7 дней обезличивается: данные удаляются, факт остаётся |
| **D14** | **утверждено** | Один сквозной `public_number` для всех заявок; клиент видит его и в истории, и при создании |
| **D15** | **утверждено** | Несколько одновременных заявок у одного клиента разрешены без ограничений |
| **D16** | **утверждено** | P07-01 закрывается серверной логикой без HTTP-маршрутов; транспорт — в адаптерах |
| **D17** | **утверждено** | Имя контакта при отсутствии в профиле платформы — заглушка «Клиент канала» |
| **D18** | **утверждено** | Клиент получает только номер заявки, внутренний UUID не передаётся до P07-04 |
| **D19** | **утверждено: вариант B** | MAX ограничивает использование номера взаимодействием с текущим ботом. Владелец выбрал **отдельное согласие клиента**: при первом обращении из MAX клиент видит отдельный текст и явно разрешает использовать подтверждённый номер для доступа к истории во всех каналах. Без этого согласия привязка MAX работает в режиме `LOCAL_ONLY` — клиент видит только заявки, созданные из этого же аккаунта. Механика — §2.6 и §2.7 |
| **D20** | **утверждено фактом** | Telegram: доказательство принимается только при `contact.user_id === message.from.id`. Отсутствие `user_id` — отказ, не неявное подтверждение. Тест на Android/iOS/Desktop выполняется **перед запуском бота**, не перед началом кода |
| **D21** | **утверждено фактом** | VK: `VK_MINIAPP_CONTACT` зарезервирован схемой, но отклоняется ограничением БД |
| **D22** | **утверждено** | VK не участвует в оформлении заявки из бота в первой версии. Заявка от VK-пользователя создаётся только через сайт, как обычная веб-заявка с F-сессией. Оформление в VK-боте — отдельный подэтап после живого теста признака верификации |
| **D23** | **утверждено** | Порядок работ: сначала завершаются документы, код не начинается. P07-01a стартует только после отдельного разрешения владельца |

---

## 1. Модель идентичности

### 1.1. Инварианты

1. **Идентичность номера стабильна.** `phone_identities.id` не меняется при смене номера, группы или платформы.
2. **Номер не глобальный ключ.** Одно и то же значение номера может последовательно принадлежать разным идентичностям (повторная выдача, Б4). Уникальность контролируется не по номеру, а по *открытому периоду владения*.
3. **Разделены пять сущностей:** платформенный endpoint, доказательство номера, привязка endpoint↔идентичность, принадлежность заявки истории, право на сообщение. Ни одна не выводится из другой.
4. **Активная привязка одна на endpoint.** У идентичности может быть несколько активных привязок (несколько платформ).
5. **Происхождение заявки неизменно.** `request_channel_origins` пишется один раз при создании и не обновляется; отзыв доступа меняет состояние привязки, но не происхождение.

### 1.2. Таблицы

Схема `foundation`. Все таблицы append-only либо с ограниченным управляемым переходом состояния; `UPDATE`/`DELETE` запрещены триггерами, кроме явно названных колонок.

**Классы изменяемости.** Формулировка «append-only» ниже не означает, что состояние неизменно навсегда: часть таблиц имеет ровно один разрешённый переход, и это зафиксировано явно.

| Класс | Таблицы | Разрешено |
|---|---|---|
| Полностью неизменяемые | `channel_proofs` (кроме `state`/`consumed_by_request_id`), `request_channel_origins`, `request_call_policies`, `consent_records` (обе ветви) | Только `INSERT` |
| Один переход состояния | `channel_proofs`: `FRESH→CONSUMED`, `FRESH→EXPIRED`; `endpoint_bindings`: `ACTIVE→REVOKED` (проставляет `revoked_at`/`revoke_reason`); `phone_identity_numbers`: `valid_to` из `NULL` в значение ровно один раз | Только указанный переход; повторный запрещён триггером |
| Монотонная метрика | `identity_activity` | Только `GREATEST` |
| Монотонное «последнее появление» | `channel_endpoints.last_seen_at` | Только вперёд |

#### `foundation.channel_connections`

Настроенное подключение бота/сообщества. Отличается от `channels.connections` P07-ADM: здесь только то, что нужно ядру для проверки происхождения.

```sql
CREATE TABLE foundation.channel_connections (
    id                    uuid PRIMARY KEY,
    provider              varchar(8)  NOT NULL,
    external_connection_id varchar(160) NOT NULL,
    environment           varchar(16) NOT NULL,
    state                 varchar(16) NOT NULL DEFAULT 'ACTIVE',
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connections_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT channel_connections_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_connections_state_check CHECK (state IN ('ACTIVE','SUSPENDED')),
    CONSTRAINT channel_connections_identity_key UNIQUE (provider, external_connection_id, environment)
);
```

#### `foundation.channel_endpoints`

Платформенный аккаунт: `provider + connection + subject`. Это identity платформы, не разрешение писать и не владение заявкой.

```sql
CREATE TABLE foundation.channel_endpoints (
    id             uuid PRIMARY KEY,
    connection_id  uuid NOT NULL,
    subject        varchar(160) NOT NULL,
    first_seen_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_seen_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    state          varchar(16) NOT NULL DEFAULT 'ACTIVE',
    CONSTRAINT channel_endpoints_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_endpoints_subject_key UNIQUE (connection_id, subject),
    CONSTRAINT channel_endpoints_state_check CHECK (state IN ('ACTIVE','REVOKED'))
);
```

`subject` — неизменяемый ID аккаунта платформы, приведённый адаптером к строке. Числовые ID (Telegram) передаются десятичной строкой, никогда не JavaScript `number`.

#### `foundation.phone_identities`

```sql
CREATE TABLE foundation.phone_identities (
    id         uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
```

#### `foundation.phone_identity_numbers`

Периоды владения номером. Именно здесь сериализуется «первое обращение по номеру».

```sql
CREATE TABLE foundation.phone_identity_numbers (
    id             uuid PRIMARY KEY,
    identity_id    uuid NOT NULL,
    number_digest  bytea NOT NULL,
    digest_key_id  varchar(64) NOT NULL,
    number_key_id  varchar(64) NOT NULL,
    number_nonce   bytea NOT NULL,
    number_cipher  bytea NOT NULL,
    number_tag     bytea NOT NULL,
    aad_context    varchar(128) NOT NULL,
    valid_from     timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_to       timestamptz,
    ended_reason   varchar(24),
    CONSTRAINT phone_identity_numbers_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT phone_identity_numbers_digest_check CHECK (octet_length(number_digest) = 32),
    CONSTRAINT phone_identity_numbers_ended_check CHECK (
        (valid_to IS NULL AND ended_reason IS NULL) OR (valid_to IS NOT NULL AND ended_reason IS NOT NULL)),
    CONSTRAINT phone_identity_numbers_ended_reason_check CHECK (
        ended_reason IS NULL OR ended_reason IN ('SUPERSEDED','REISSUED','ADMIN'))
);

-- Один открытый период на идентичность.
CREATE UNIQUE INDEX phone_identity_numbers_open_identity_key
    ON foundation.phone_identity_numbers(identity_id) WHERE valid_to IS NULL;
-- Один открытый период на значение номера: сериализует первое обращение.
CREATE UNIQUE INDEX phone_identity_numbers_open_number_key
    ON foundation.phone_identity_numbers(number_digest) WHERE valid_to IS NULL;
```

`number_digest` — HMAC-SHA256 по нормализованному E.164 в пространстве `p07-number-v1` + environment. Совпадение значения номера проверяется только по digest, открытый номер читается лишь при выданном праве.

`digest_key_id` обязателен: digest зависит от ключа, и без него ротация ключа сделала бы все прошлые номера ненаходимыми, а восстановление — невозможным. Поиск открытого периода выполняется по `(digest_key_id, number_digest)`, поэтому после ротации старые периоды остаются находимыми своим ключом; ключи хранятся в ring, а не в БД. Пространство имён digest — `IDEMPOTENCY_HMAC`-совместимый ключ назначения `PAYLOAD_KEK` не подходит: используется отдельный `KeyPurpose='NUMBER_DIGEST'`.

**Инвариант Б4.** Повторная выдача не изменяет старую строку: она закрывается (`valid_to`, `ended_reason='REISSUED'`), а для нового владельца создаётся новая идентичность и новый открытый период. Частичный уникальный индекс `phone_identity_numbers_open_number_key` делает одновременное открытие двух периодов на одно значение невозможным.

**Занятый номер при первом обращении.** Индекс разрешает только один открытый период на значение, поэтому новая идентичность не может открыть второй. Если номер уже занят другой идентичностью и это не Б2/Б3-продолжение, сервер **не создаёт** ни идентичность, ни период, ни привязку, и отвечает `IDENTITY_CONFLICT`. Новая изолированная история без периода владения не создаётся: это правило Б4 и предмет P07-02, а в P07-01 такой исход — отказ. Заявить номер повторно можно только после доказательного закрытия прежнего периода.

#### `foundation.endpoint_bindings`

Связь платформенного endpoint с идентичностью номера.

```sql
CREATE TABLE foundation.endpoint_bindings (
    id             uuid PRIMARY KEY,
    endpoint_id    uuid NOT NULL,
    identity_id    uuid NOT NULL,
    binding_version integer NOT NULL DEFAULT 1,
    state          varchar(16) NOT NULL DEFAULT 'ACTIVE',
    bound_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at     timestamptz,
    revoke_reason  varchar(24),
    CONSTRAINT endpoint_bindings_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_state_check CHECK (state IN ('ACTIVE','REVOKED')),
    CONSTRAINT endpoint_bindings_revoke_check CHECK (
        (state = 'ACTIVE' AND revoked_at IS NULL AND revoke_reason IS NULL)
        OR (state = 'REVOKED' AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL))
);

CREATE UNIQUE INDEX endpoint_bindings_active_endpoint_key
    ON foundation.endpoint_bindings(endpoint_id) WHERE state = 'ACTIVE';
```

Активная привязка одна на endpoint; на идентичность — сколько угодно.

#### `foundation.channel_proofs`

Доказательство подтверждения номера средствами платформы. Сырое платформенное сообщение не хранится: только digest и безопасные метаданные.

```sql
CREATE TABLE foundation.channel_proofs (
    id             uuid PRIMARY KEY,
    connection_id  uuid NOT NULL,
    endpoint_id    uuid NOT NULL,
    method         varchar(32) NOT NULL,
    number_digest  bytea NOT NULL,
    payload_sha256 varchar(64) NOT NULL,
    sender_link_kind varchar(24) NOT NULL,
    issued_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_until    timestamptz NOT NULL,
    state          varchar(16) NOT NULL DEFAULT 'FRESH',
    consumed_by_request_id uuid,
    CONSTRAINT channel_proofs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_method_check CHECK (method IN
        ('TG_CONTACT_REQUEST','MAX_BOT_CONTACT','MAX_MINIAPP_CONTACT','VK_MINIAPP_CONTACT','SYNTHETIC_TEST')),
    -- VK-метод зарезервирован схемой, но не принимается: см. §2.5.
    CONSTRAINT channel_proofs_vk_disabled_check CHECK (method <> 'VK_MINIAPP_CONTACT'),
    CONSTRAINT channel_proofs_digest_check CHECK (octet_length(number_digest) = 32),
    CONSTRAINT channel_proofs_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    -- Связь номера с отправителем обязательна: без неё доказательства нет (§2.4).
    CONSTRAINT channel_proofs_sender_link_check CHECK (
        (method='TG_CONTACT_REQUEST'  AND sender_link_kind='TG_USER_ID_MATCH')
     OR (method='MAX_BOT_CONTACT'     AND sender_link_kind='MAX_BOT_HMAC')
     OR (method='MAX_MINIAPP_CONTACT' AND sender_link_kind='MAX_MINIAPP_HMAC')
     OR (method='SYNTHETIC_TEST'      AND sender_link_kind='SYNTHETIC')),
    CONSTRAINT channel_proofs_state_check CHECK (state IN ('FRESH','CONSUMED','EXPIRED')),
    CONSTRAINT channel_proofs_consumed_check CHECK (
        (state = 'CONSUMED') = (consumed_by_request_id IS NOT NULL))
);
```

`method='SYNTHETIC_TEST'` разрешён только в композиции `environment='SYNTHETIC'` и отклоняется триггером в `LIVE`.

#### `foundation.identity_activity`

```sql
CREATE TABLE foundation.identity_activity (
    identity_id          uuid PRIMARY KEY,
    last_qualified_at    timestamptz NOT NULL,
    CONSTRAINT identity_activity_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
```

Монотонная отметка; `UPDATE ... SET last_qualified_at = GREATEST(last_qualified_at, $2)` — единственная разрешённая операция.

#### `foundation.request_channel_origins`

Происхождение заявки, созданной клиентским каналом. Одна строка на заявку, неизменяемая.

```sql
CREATE TABLE foundation.request_channel_origins (
    request_id     uuid PRIMARY KEY,
    provider       varchar(8) NOT NULL,
    connection_id  uuid NOT NULL,
    endpoint_id    uuid NOT NULL,
    identity_id    uuid NOT NULL,
    proof_id       uuid NOT NULL,
    consent_id     uuid NOT NULL,
    binding_id     uuid NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_channel_origins_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT request_channel_origins_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_proof_fkey FOREIGN KEY (proof_id)
        REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_consent_fkey FOREIGN KEY (consent_id)
        REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_binding_fkey FOREIGN KEY (binding_id)
        REFERENCES foundation.endpoint_bindings(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
```

`identity_id` здесь — **исходная принадлежность заявки**. Она не пересчитывается при объединении групп и не меняется при отзыве доступа; именно по ней P06 и клиентская история выбирают заявки.

---

## 2. Доказательство номера

### 2.1. Доверенная граница

Единственный источник доказательства — адаптер, который:
1. аутентифицирует платформенное событие (подпись webhook, секрет сообщества, Mini App подпись);
2. нормализует вход в `provider + connection + subject`;
3. передаёт `payloadSha256` сырого события и `method`.

Пользовательский ввод, телефон из CRM, номер из тела HTTP и тестовое доказательство вне `environment='SYNTHETIC'` доказательством не являются и отклоняются с `CHANNEL_PROOF_REQUIRED`.

### 2.2. Проверка

```ts
export type ChannelProofMethod =
  | 'TG_CONTACT_REQUEST'   // разрешён
  | 'MAX_BOT_CONTACT'      // разрешён
  | 'MAX_MINIAPP_CONTACT'  // разрешён
  | 'VK_MINIAPP_CONTACT'   // ЗАРЕЗЕРВИРОВАН, не принимается (см. §2.5)
  | 'SYNTHETIC_TEST';      // только environment='SYNTHETIC'

export interface ChannelProof {
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly connectionId: string;
  readonly subject: string;
  readonly method: ChannelProofMethod;
  readonly number: string;          // E.164, нормализован адаптером
  readonly payloadSha256: string;   // 64 hex
  readonly issuedAt: string;        // ISO-8601 UTC
  /** Подтверждение связи номера с отправителем. Обязательно, см. §2.4. */
  readonly senderLink: SenderLinkEvidence;
}

/** Доказательство, что номер принадлежит именно отправителю, а не переслан третьим лицом. */
export type SenderLinkEvidence =
  | { readonly kind: 'TG_USER_ID_MATCH'; readonly contactUserId: string; readonly fromId: string }
  | { readonly kind: 'MAX_BOT_HMAC'; readonly hmacVerified: true }
  | { readonly kind: 'MAX_MINIAPP_HMAC'; readonly hmacVerified: true; readonly userId: string }
  | { readonly kind: 'SYNTHETIC'; readonly synthetic: true };
```

Проверка выполняется сервером, а не адаптером:

| Проверка | Отказ |
|---|---|
| `method` допустим для `provider` и не зарезервирован | `CHANNEL_PROOF_REQUIRED` |
| `senderLink.kind` соответствует `method` | `CHANNEL_PROOF_REQUIRED` |
| `environment='SYNTHETIC'` обязателен для `SYNTHETIC_TEST` | `CHANNEL_PROOF_REQUIRED` |
| Свежесть: `issued_at >= dbClock() - proofTtl` (15 минут, решение D10) | `CHANNEL_PROOF_STALE` |
| Подключение в состоянии `ACTIVE` | `CHANNEL_NOT_READY` |
| Endpoint принадлежит этому подключению | `CHANNEL_PROOF_REQUIRED` |
| `number` нормализуется в E.164 | `INVALID_REQUEST` |

Срок свежести — 15 минут (решение D10). Сейчас значение живёт в конфиге композиции (`P07_PROOF_TTL_SECONDS`, по умолчанию `900`); перенос в админку каналов — P07-06. Жёстко зашивать значение в код запрещено: срок меняется без релиза.

**Это наша политика, а не требование платформы.** Ни Telegram, ни VK, ни MAX не публикуют срок годности подтверждения контакта. 15 минут — решение владельца, принятое как компромисс между удобством заполнения формы и окном подмены.

### 2.3. Связь доказательства с аккаунтом

Доказательство без проверяемой связи с отправителем недостаточно. Поэтому `channel_proofs.endpoint_id` заполняется только из аутентифицированного контекста события; адаптер не может передать чужой `endpoint_id`.

Отдельно от этого проверяется `senderLink`: endpoint говорит, **кто** прислал событие, `senderLink` — что **номер принадлежит этому же человеку**. Одно без другого доказательством не является.

### 2.4. Требование связи номера с отправителем (проверено 30.11.2026)

Факты по платформам подтверждены по официальной документации. Ниже — что из этого следует для кода.

**Telegram.** `KeyboardButton.request_contact: true` доступен только в приватном чате. В ответ приходит объект `Contact` с `phone_number`, `first_name` и **опциональным** `user_id`. Документация не гарантирует наличие `user_id` в каждом клиенте.

Отсюда правило, которое нельзя ослаблять:

| `contact.user_id` | Относительно `message.from.id` | Решение |
|---|---|---|
| присутствует | равен | Доказательство. `senderLink.kind='TG_USER_ID_MATCH'` |
| присутствует | не равен | Отказ: переслан чужой контакт. `CHANNEL_PROOF_REQUIRED` |
| отсутствует | — | Отказ: происхождение не подтверждено. `CHANNEL_PROOF_REQUIRED` |

Нажатие кнопки запроса контакта само по себе не является доказательством. Отсутствие `user_id` **нельзя** трактовать как неявное подтверждение — именно эта трактовка и была бы дырой.

**MAX.** Оба пути дают проверяемую связь номера с профилем:

- контакт бота: сервер вычисляет `HMAC-SHA256(access_token, vcf_info)` и сравнивает с присланным `hash`. Хешируется **исходная** строка `vcf_info`, а не пересобранная из извлечённого номера; переводы строк обрабатываются ровно так, как в документации. Обычная пересылка контакта из телефонной книги `hash` не содержит и доказательством не является;
- Mini App: `window.WebApp.requestContact()` возвращает `phone`, `authDate`, `hash`. Строка для HMAC строится из `authDate`, `phone`, `userId` в алфавитном порядке, пары `key=value` через перевод строки, `phone` без ведущего `+`. `userId` берётся из проверенных launch/init data, а не из клиентского значения.

**VK.** Обычный бот сообщества номер не получает: `message_new` с `client_info` не содержит телефона, а переданный текстом номер доказательством не является. Mini App имеет `VKWebAppGetPhoneNumber` с подписью, но форма ответа расходится между источниками — см. §2.5.

### 2.5. VK Mini App: метод зарезервирован, но не принимается

`VKWebAppGetPhoneNumber` существует и возвращает номер с подписью для серверной проверки: подпись строится из App ID, секрета API приложения, User ID, имени поля `phone_number` и значения номера, проверяется на сервере.

Проблема в признаке верификации: типы `vk-bridge` объявляют `is_verified`, а в открытом изменении официального репозитория отмечено, что на Web и `m.vk.ru` возвращается `isValid`. Типы, тестовый snapshot и фактический ответ целевых клиентов нельзя считать взаимозаменяемыми.

Поэтому:

1. `VK_MINIAPP_CONTACT` **не входит** в разрешённые методы. Доказательство с этим методом отклоняется с `CHANNEL_PROOF_REQUIRED`.
2. VK в P07-01 не участвует в доказательстве номера. Заявка из VK создаётся только по пути А1 — через исходную F-сессию сайта, как веб-заявка.
3. Метод включается отдельным решением после воспроизводимого теста: собственный номер и чужой номер, на целевых клиентах, с записью версии клиента и разбором фактического ответа. Отсутствующий или неизвестный признак верификации **не** трактуется как `true`.

### 2.6. Ограничение MAX на использование номера (решение D19)

MAX прямо устанавливает: полученные номер и контакт можно использовать **только** для взаимодействия с текущим ботом или текущим Mini App.

Это не техническая деталь адаптера, а ограничение правомерности использования данных. Оно затрагивает саму конструкцию P07: идентичность номера задумана как межканальная — один номер объединяет Telegram, VK и MAX, а история доступна с любого подтверждённого аккаунта.

**Решение владельца (D19): вариант B — отдельное согласие клиента.** Клиент в MAX при первом обращении видит отдельный текст и явно разрешает использовать подтверждённый номер для доступа к истории во всех каналах. Без разрешения привязка остаётся локальной.

### 2.7. Режим привязки: межканальный, локальный, требует согласия

Привязка описывает, насколько широко номер связывает историю. Это свойство **привязки**, а не идентичности: один номер может быть межканальным в Telegram и локальным в MAX одновременно.

```sql
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_mode varchar(24) NOT NULL DEFAULT 'LOCAL_ONLY';
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_channel_check
    CHECK (cross_channel_mode IN ('ALLOWED','CONSENT_REQUIRED','LOCAL_ONLY'));
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_consent_id uuid;
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_consent_fkey
    FOREIGN KEY (cross_channel_consent_id)
    REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
-- Согласие обязательно ровно тогда, когда режим ALLOWED пришёл через согласие.
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_consent_pair_check CHECK (
    (cross_channel_mode = 'LOCAL_ONLY'      AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'CONSENT_REQUIRED' AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED'         AND cross_channel_consent_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM foundation.consent_records c
                 WHERE c.id = cross_channel_consent_id
                   AND c.purpose = 'CROSS_CHANNEL_IDENTITY' AND c.action = 'GIVEN')));
```

| Канал | Режим по умолчанию | Как становится `ALLOWED` |
|---|---|---|
| Telegram | `ALLOWED` (без согласия) | Изначально: платформа не ограничивает использование |
| MAX | `CONSENT_REQUIRED` | Только после действующего `CROSS_CHANNEL_IDENTITY` |
| VK | не участвует в первой версии | — |

Ограничение `endpoint_bindings_consent_pair_check` с подзапросом PostgreSQL не принимает в CHECK. Поэтому проверка выполняется в триггере `endpoint_bindings_guard`, а в схеме остаётся только парное условие «режим ↔ наличие ссылки»:

```sql
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_consent_pair_check CHECK (
    (cross_channel_mode IN ('LOCAL_ONLY','CONSENT_REQUIRED') AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED' AND cross_channel_consent_id IS NOT NULL));
```

Триггер дополнительно требует, чтобы `cross_channel_consent_id` указывал на `GIVEN` с `purpose='CROSS_CHANNEL_IDENTITY'`, не отозванный и принадлежащий тому же endpoint.

### 2.8. Что видит клиент при локальной привязке

История выбирается по `request_channel_origins.identity_id`, но результат фильтруется режимом привязки:

```sql
-- Видимость заявки для клиентского чтения.
origin.identity_id = $identity
AND (
      binding.cross_channel_mode = 'ALLOWED'
   OR origin.endpoint_id = $endpoint       -- собственная заявка этого аккаунта
)
```

Правила:

1. При `ALLOWED` клиент видит всю историю идентичности — включая заявки из других каналов.
2. При `LOCAL_ONLY` и `CONSENT_REQUIRED` клиент видит только заявки, созданные его собственным аккаунтом. Чужие заявки той же идентичности не раскрываются.
3. Переход `CONSENT_REQUIRED → ALLOWED` происходит отдельной командой при получении согласия; обратный переход — при отзыве согласия. Оба перехода версионируются, потому что меняют объём доступа.
4. Отзыв согласия не удаляет заявки и не закрывает уже прочитанное; он прекращает новые чтения чужой истории.
5. Клиенту не сообщается, что у идентичности есть заявки в других каналах. При локальном режиме ответ выглядит как «история из этого канала», без намёка на остальное.

### 2.9. Порядок запроса согласия в MAX

1. Клиент запускает бота и выбирает «Новая заявка».
2. Бот показывает согласие на обработку (`REQUEST_PROCESSING`) — как в любом канале.
3. После подтверждения номера, если режим привязки `CONSENT_REQUIRED`, бот показывает **второй, отдельный** экран: «Разрешить использовать этот номер для доступа к вашим заявкам в других каналах FixLevelUp?».
4. Ответ «да» создаёт согласие `CROSS_CHANNEL_IDENTITY` и переводит привязку в `ALLOWED`.
5. Ответ «нет» оставляет привязку в `LOCAL_ONLY`. Заявка создаётся нормально, клиент продолжает работу в MAX.
6. Отказ не блокирует оформление и не требует повторного запроса при следующей заявке. Повторное предложение — только по явному действию клиента в профиле.

Текст обоих согласий — отдельные документы `CONSENT_FORM` с разными `purpose`. Требуется провижининг: новая запись в `legal_documents` и её первая версия.

---

## 3. Согласие (решение D4)

### 3.0. Два разных согласия

Различаются два согласия, и их нельзя путать:

| Согласие | На что | Когда запрашивается |
|---|---|---|
| `REQUEST_PROCESSING` | Обработка данных для конкретной заявки | Всегда, до передачи адреса и описания |
| `CROSS_CHANNEL_IDENTITY` | Использование номера для доступа к истории **во всех каналах** | Только если канал ограничивает использование номера (сейчас — MAX), и только один раз на привязку |

Второе нужно из-за ограничения MAX (D19). Оно **не** требуется для Telegram: там платформа не ограничивает использование подтверждённого номера.

Согласие на обработку заявки не заменяет согласие на межканальную идентичность и наоборот. Клиент может оформить заявку в MAX, не разрешая межканальный доступ: заявка создастся, но история останется в пределах MAX-аккаунта.

### 3.1. Одна таблица, два вида привязки

`consent_records` расширяется, а не дублируется. Инвариант «у согласия всегда есть владелец» сохраняется: строка обязана иметь **либо** веб-сессию, **либо** аккаунт мессенджера. Третьего состояния нет.

```sql
-- Миграция 026
ALTER TABLE foundation.consent_records ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE foundation.consent_records ADD COLUMN channel_endpoint_id uuid;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_channel_endpoint_fkey
    FOREIGN KEY (channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_source_check;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_source_check
    CHECK (source IN ('FORM','CHANNEL'));

ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_owner_exactly_one_check CHECK (
    (source = 'FORM'    AND session_id IS NOT NULL AND channel_endpoint_id IS NULL)
 OR (source = 'CHANNEL' AND channel_endpoint_id IS NOT NULL AND session_id IS NULL));

-- Уникальность доказательства остаётся в пространстве своего владельца.
DROP INDEX foundation.consent_records_session_evidence_key;
CREATE UNIQUE INDEX consent_records_session_evidence_key
    ON foundation.consent_records(session_id, evidence_ref) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX consent_records_channel_evidence_key
    ON foundation.consent_records(channel_endpoint_id, evidence_ref) WHERE channel_endpoint_id IS NOT NULL;
```

### 3.2. Изменение `consent_records_guard`

Guard перестаёт быть формовым и становится двухветвевым. Ветвь `FORM` остаётся дословно прежней — это и есть сохранение инварианта P05.

```sql
IF NEW.action = 'GIVEN' THEN
    IF NEW.source = 'FORM' THEN
        -- Прежняя проверка без изменений: живой неистёкший anchor,
        -- текущая версия CONSENT_FORM, документ с purpose REQUEST_PROCESSING.
    ELSIF NEW.source = 'CHANNEL' THEN
        IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
            WHERE b.endpoint_id = NEW.channel_endpoint_id AND b.state = 'ACTIVE')
            OR NOT EXISTS (SELECT FROM foundation.channel_endpoints e
                JOIN foundation.channel_connections c ON c.id = e.connection_id
                WHERE e.id = NEW.channel_endpoint_id AND e.state = 'ACTIVE' AND c.state = 'ACTIVE')
            OR NOT EXISTS (SELECT FROM foundation.legal_documents d
                WHERE d.id = NEW.document_id AND d.current_version_id = NEW.document_version_id
                  AND d.purpose = 'REQUEST_PROCESSING' AND d.kind = 'CONSENT_FORM') THEN
            RAISE EXCEPTION 'Incomplete channel consent' USING ERRCODE='23514';
        END IF;
    END IF;
END IF;
```

### 3.3. Правила

1. `GIVEN` требует текущей версии `CONSENT_FORM` для `purpose='REQUEST_PROCESSING'` — в обеих ветвях. Устаревший текст отвергается, а не принимается молча.
2. `GIVEN` из канала требует действующей привязки аккаунта и активного подключения: доказательство номера и согласие относятся к одному аккаунту.
3. `REVOKED` обязан назвать точный `GIVEN` того же владельца, документа и версии; один `GIVEN` имеет не более одного `REVOKED`.
4. Строки не обновляются и не удаляются; исправление — новая запись.
5. Действующее согласие = `GIVEN`, не отозванное, с текущей версией документа на момент проверки.
6. **Согласие нельзя перенести.** Ветви не пересекаются: согласие с `source='CHANNEL'` не может быть привязано к веб-заявке, и наоборот — это гарантировано ограничением `consent_records_owner_exactly_one_check` и раздельными уникальными индексами.

### 3.4. Последствия для P05

| Что | Изменение |
|---|---|
| Существующие строки | `session_id NOT NULL` → nullable, но все исторические строки имеют `source='FORM'` и заполненную сессию: новые ограничения они проходят без правок |
| `request_session_submits` | FK на `(id, session_id, ...)` остаётся; ветвь `CHANNEL` его не использует |
| `file_upload_intents` | Опирается на `(consent_record_id, owner_request_session_id, ...)`: для канальных согласий вложения недоступны, и это правильно — вложения относятся к P07-04 |
| Проверки P05 | Регрессии `p05-intake-http` и `p05-fence-profiles` обязаны пройти без изменения ожиданий |

---

## 4. Актор `C`

### 4.1. Изменения `request_events`

```sql
ALTER TABLE foundation.request_events ADD COLUMN actor_channel_endpoint_id uuid;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_channel_endpoint_fkey
    FOREIGN KEY (actor_channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.request_events DROP CONSTRAINT request_events_actor_type_check;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_type_check
    CHECK (actor_type COLLATE "C" IN ('F','STAFF','SYSTEM','C'));
```

### 4.2. Формула `principal`

```sql
NEW.principal IS DISTINCT FROM (CASE NEW.actor_type
    WHEN 'F'     THEN 'F:'     || NEW.actor_session_id::text
    WHEN 'C'     THEN 'C:'     || NEW.actor_channel_endpoint_id::text
    WHEN 'STAFF' THEN 'STAFF:' || NEW.actor_staff_id::text
END)
```

Формула остаётся тотальной: `SYSTEM` в `request_events` не используется ни одним путём P05, и новая ветвь его не добавляет.

### 4.3. Проверка ровно одного актора

```sql
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_exactly_one_check CHECK (
    (actor_type = 'F'     AND actor_session_id IS NOT NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'STAFF' AND actor_staff_id IS NOT NULL AND actor_session_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'C'     AND actor_channel_endpoint_id IS NOT NULL AND actor_session_id IS NULL AND actor_staff_id IS NULL)
 OR (actor_type = 'SYSTEM' AND actor_session_id IS NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL));
```

### 4.4. Перечень команд для `C`

Первая версия: только `CreateRepair`. Остальные клиентские команды (`CancelRequest`, `WithdrawPhonePermission`) подключаются в P07-04/05 отдельной версией workflow.

Перечень допустимых пар «актор — команда» в блоке `Incomplete request effect` ([migration.sql:375-379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375)) расширяется **отдельной дизъюнкцией**, а не правкой существующих:

```sql
OR (NEW.actor_type='C' AND NEW.actor_channel_endpoint_id IS NOT NULL
    AND NEW.actor_session_id IS NULL AND NEW.actor_staff_id IS NULL
    AND NEW.command IN ('CreateRepair'))
```

Без этого `CreateRepair` от `C` отвергается этим блоком раньше, чем проверяется форма заявки: блок классифицирует актора и команду до проверки доказательств создания.

### 4.5. Классификатор акторов в workflow

`ActorClass` уже содержит `'C'`: `export type ActorClass = 'F' | 'S' | 'T' | 'C' | 'System' | 'F+CLAIMANT'` ([registry.ts:54](../apps/api/src/requests/workflow/registry.ts#L54)). Менять тип не нужно.

При этом `decide()` получает `actor:'C'`, а строки P05 объявляют `actors:['F','S']` и на `C` не совпадают — это и есть требуемое «действующие инварианты F/S сохраняются». Отдельно проверить: `Actor` в `effects.ts` (`'F' | 'STAFF'`) и `ActorClass` в workflow — **разные** перечисления с разными значениями; расширяется только `Actor` в `effects.ts` (§7.1), потому что `principal` строится из него.

### 4.6. Платформа создавшей заявки (решение D3, уточнено владельцем)

Одного `actor_type='C'` недостаточно: при разборе нужно видеть, из какого именно мессенджера пришла заявка. Поэтому платформа фиксируется дважды и оба раза неизменно:

1. **В событии** — через `actor_channel_endpoint_id` → `channel_endpoints.connection_id` → `channel_connections.provider`. Отдельной колонки не нужно: цепочка уже есть и защищена FK.
2. **В происхождении** — `request_channel_origins.provider` (см. §1.2), денормализованно, чтобы фильтр реестра и карточка не делали лишний join.

Согласованность обязательна и проверяется в guard:

```sql
IF NEW.actor_type='C' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
        JOIN foundation.channel_endpoints e ON e.id = o.endpoint_id
        JOIN foundation.channel_connections c ON c.id = e.connection_id
        WHERE o.request_id = NEW.request_id AND o.endpoint_id = NEW.actor_channel_endpoint_id
          AND o.provider = c.provider) THEN
        RAISE EXCEPTION 'Channel origin platform mismatch' USING ERRCODE='23514';
    END IF;
END IF;
```

Правило: `request_channel_origins.provider` никогда не выводится из запроса клиента — только из `channel_connections.provider`, прочитанного по аутентифицированному подключению. Адаптер не может подменить платформу.

---

## 5. Создание заявки актором `C` (решение D1)

### 5.1. Новая строка workflow

```ts
{
  command: 'CreateRepair', actors: ['C'], from: null, requiresType: 'REPAIR',
  to: ['NEW'], targetSelector: null, resultingType: 'REPAIR',
  decision: 'EXECUTABLE', awaitDependency: null, branch: 'MESSENGER',
}
```

Поле `versions` **не вводится** (решение D5): проект до релиза, сохранённых заявок нет. Безопасность обеспечивается тем, что строка не совпадает с прежними по актору: `actors:['C']` против `['F']`/`['S']`, поэтому `decide()` для F/S её не выберет. Защита от будущих правок — тест `p07-workflow-compat.test.ts` (§15), а не механизм версий.

### 5.2. Третья форма в `request_effect_guard`

Ветвь `CreateRepair` становится дизъюнкцией из трёх форм. Первые две — действующие, без изменений:

```sql
IF NEW.actor_type='STAFF' AND state.status='NEW' AND preference_mode='PHONE' THEN
    -- форма 1, без изменений
ELSIF state.status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK') AND preference_mode='MESSENGER' THEN
    -- форма 2, без изменений
ELSIF NEW.actor_type='C' AND state.status='NEW' AND preference_mode='MESSENGER' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
            WHERE o.request_id=NEW.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id)
        OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
        OR EXISTS (SELECT FROM foundation.request_channel_choices c WHERE c.request_id=NEW.request_id)
        OR (SELECT count(*) FROM foundation.request_call_policies p
            WHERE p.request_id=NEW.request_id) <> 1 THEN
        RAISE EXCEPTION 'Incomplete channel intake for a customer repair' USING ERRCODE='23514';
    END IF;
ELSE
    RAISE EXCEPTION 'Repair intake matches no reviewed form' USING ERRCODE='23514';
END IF;
```

Форма требует: происхождение канала от того же endpoint, который указан актором; ноль телефонных строк; ноль записей `request_channel_choices`; ровно одну запись политики звонка.

### 5.3. Доказательство создания для `C`

Существующий блок проверки формы ([migration.sql:399-411](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L399)) построен как `IF NEW.actor_type='F' THEN … ELSE …`, где `ELSE` означает `STAFF`. Добавление отдельного блока ниже **не сработает**: `C` попадёт в `ELSE` и потребует `MANUAL_INTAKE` сотрудника. Поэтому ветвь перестраивается на явные `ELSIF`:

```sql
IF NEW.actor_type='F' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.event_id=NEW.id
        AND s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id)
        OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
        RAISE EXCEPTION 'Incomplete form submit' USING ERRCODE='23514';
    END IF;
ELSIF NEW.actor_type='C' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
            JOIN foundation.consent_records c ON c.id=o.consent_id
        WHERE o.request_id=NEW.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id
          AND c.source='CHANNEL' AND c.channel_endpoint_id=NEW.actor_channel_endpoint_id
          AND c.action='GIVEN' AND NOT EXISTS (
              SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id))
        OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id)
        OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
        RAISE EXCEPTION 'Incomplete channel submit' USING ERRCODE='23514';
    END IF;
ELSE
    IF NOT EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id
        AND e.purpose='MANUAL_INTAKE' AND e.staff_id=NEW.actor_staff_id)
        OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id) THEN
        RAISE EXCEPTION 'Incomplete manual submit' USING ERRCODE='23514';
    END IF;
END IF;
```

Ветвь `C` дополнительно запрещает одновременное присутствие формы и ручного доказательства: происхождение заявки должно быть единственным, иначе она получит два основания видимости.

### 5.4. Совместимость стартового состояния

`NEW` не входит в `is_waiting_link` (генерируемая колонка зависит от статуса), поэтому заявка `C` не считается ожидающей привязки. `StartReview` уже допускает `from:['NEW','CALLBACK_REQUIRED']` и `branch:null`, то есть подходит и для `MESSENGER`.

---

## 6. Запрет звонка (решение D2)

### 6.1. Таблица

```sql
CREATE TABLE foundation.request_call_policies (
    request_id uuid PRIMARY KEY,
    mode       varchar(16) NOT NULL,
    source     varchar(16) NOT NULL,
    event_id   uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_call_policies_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_event_fkey FOREIGN KEY (event_id)
        REFERENCES foundation.request_events(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_mode_check CHECK (mode IN ('DO_NOT_CALL','UNSPECIFIED')),
    CONSTRAINT request_call_policies_source_check CHECK (source IN ('CUSTOMER_CHANNEL','STAFF_MANUAL','LEGACY'))
);
```

### 6.2. Семантика

| Состояние | Значение |
|---|---|
| `DO_NOT_CALL` | Клиент явно запретил звонок по этой заявке. Запрет сохраняется и виден сотруднику |
| `UNSPECIFIED` | Клиент не ставил галочку. Это **не** согласие на звонок |
| Строка отсутствует | Заявка P05 (F или S), действуют прежние правила `GIVEN` |

### 6.3. Предикат права на звонок

```sql
-- callAllowed(request)
coalesce((SELECT p.mode FROM foundation.request_call_policies p
          WHERE p.request_id=request.id), 'UNSPECIFIED') = 'UNSPECIFIED'
AND <livePhonePermission>
```

Отсутствие запрета не создаёт права: второй конъюнкт требует действующего `GIVEN`. Это дословно выполняет правило «Снятая галочка сама по себе не даёт согласия на звонок».

### 6.4. Эффект на P06

`callbackRequired` и `livePhonePermission` получают дополнительный конъюнкт `callAllowed`. Для заявок P05 поведение не меняется: строки политики нет, `coalesce` даёт `UNSPECIFIED`.

---

## 7. Идемпотентность

### 7.1. Ключ и пространство имён

Ключ отправки действует в контексте проверенного аккаунта: `principal = 'C:<endpoint_id>'`. Это уже обеспечено механикой P05: HMAC namespace и advisory-lock берут `principal` ([effects.ts:18](../apps/api/src/requests/intake/effects.ts#L18), [:26-29](../apps/api/src/requests/intake/effects.ts#L26), [:100](../apps/api/src/requests/intake/effects.ts#L100)). Отдельного поля не требуется — нужно лишь расширить `Actor` значением `'C'`.

```ts
export interface Actor { readonly kind: 'F' | 'STAFF' | 'C'; readonly id: string }
```

### 7.2. Канонический интент для актора `C`

`intentOf` хэширует проводное тело ([effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22)). Для `C` проводной DTO содержит `issuedAt` и `payloadSha256` доказательства, которые меняются при каждом новом подтверждении номера. Если хэшировать их, законный повтор после истечения срока доказательства вернул бы ложный `IDEMPOTENCY_KEY_REUSED`.

Поэтому для актора `C` канонический интент строится из **стабильного доменного объекта**, а не из тела запроса:

```ts
interface ChannelIntentBody {
  readonly appliance: P07ApplianceInput;
  readonly fault: P07FaultInput;
  readonly address: P07AddressInput;
  readonly description: string;
  readonly preferredWindows: readonly { readonly from: string; readonly to: string }[];
  readonly noCall: boolean;
  readonly consent: { readonly documentVersionId: string; readonly evidenceRef: string };
}
```

`provider`, `connectionId`, `subject`, `issuedAt`, `payloadSha256` в интент не входят: они принадлежат доказательству, а не содержимому заявки. Изменение содержимого по-прежнему даёт `IDEMPOTENCY_KEY_REUSED`; повтор с новым доказательством того же содержимого — исходный receipt.

### 7.3. Исходы

| Ситуация | Результат | HTTP |
|---|---|---|
| Новый ключ, запись успешна | `applied:true`, `201` | 201 |
| Тот же ключ, то же содержимое, заявка существует | Исходный receipt, `replayed:true` | 200 |
| Тот же ключ, другое содержимое | `IDEMPOTENCY_KEY_REUSED` | 409 |
| Тот же ключ, но привязка аккаунта отозвана | `NOT_FOUND` — исход не раскрывается | 404 |
| Конкурентный повтор того же ключа | advisory-lock сериализует; второй получает replay | 200 |
| Конкурентное создание первым обращением для того же номера | сериализуется на `phone_identity_numbers_open_number_key`; проигравший получает `IDENTITY_CONFLICT` | 409 |
| Тот же ключ, другая заявка (другой endpoint) | независимые ключи, конфликта нет | — |

### 7.4. Проверка действующей связи при повторе

Повтор **сначала** проверяет действующую привязку (`endpoint_bindings.state='ACTIVE'` для этого endpoint и исходной идентичности заявки). При отозванной привязке исход не возвращается: `404 NOT_FOUND`. Это требование спеки [§20](P07-01-SPEC.md#L20) «возвращает исходный результат после проверки действующей связи».

---

## 8. Словарь клиентских статусов (решение D6)

### 8.1. Отображение

```ts
export const CLIENT_STATUS_MAP = Object.freeze({
  NEW: 'ACCEPTED',
  CALLBACK_REQUIRED: 'ACCEPTED',
  WAITING_TELEGRAM_LINK: 'ACCEPTED',
  WAITING_CHANNEL_LINK: 'ACCEPTED',
  MANAGER_REVIEW: 'UNDER_REVIEW',
  WAITING_ASSIGNMENT: 'IN_PROGRESS',
  ASSIGNED: 'IN_PROGRESS',
  TECHNICIAN_ACCEPTED: 'IN_PROGRESS',
  ON_THE_WAY: 'IN_PROGRESS',
  ARRIVED: 'IN_PROGRESS',
  DIAGNOSTICS: 'IN_PROGRESS',
  WAITING_ESTIMATE_APPROVAL: 'IN_PROGRESS',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING_PARTS: 'IN_PROGRESS',
  PAUSED: 'IN_PROGRESS',
  TECHNICIAN_COMPLETED: 'IN_PROGRESS',
  REVISIT_REQUIRED: 'IN_PROGRESS',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
} as const);

export type ClientStatus = 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';
```

### 8.2. Правила

1. Неизвестное внутреннее значение → `UNKNOWN`. Внутреннее имя статуса клиенту не передаётся никогда.
2. Добавление статуса в `ALL_STATUSES` без записи в `CLIENT_STATUS_MAP` — ошибка сборки: тест-оракул сверяет множества.
3. Отображение не содержит служебных полей: ни причины, ни исполнителя, ни города, ни комментариев.

---

## 9. Видимость заявки в P06

### 9.1. Третий дизъюнкт

`registryVisibilitySql` ([registry/store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39)) получает третью ветвь:

```sql
OR EXISTS (
  SELECT FROM foundation.request_channel_origins origin
  JOIN foundation.consent_records consent ON consent.id = origin.consent_id
  JOIN foundation.legal_documents document ON document.id = consent.document_id
  JOIN foundation.request_events e ON e.request_id = origin.request_id AND e.actor_type='C'
    AND e.actor_channel_endpoint_id = origin.endpoint_id AND e.command='CreateRepair' AND e.resulting_version=1
  JOIN foundation.request_command_receipts r ON r.event_id = e.id AND r.request_id = e.request_id
    AND r.version = e.resulting_version AND r.correlation_id = e.correlation_id AND r.command = e.command
    AND r.resulting_status = e.details->>'status' AND octet_length(r.fingerprint) = 32
  WHERE origin.request_id = request.id
    AND consent.source='CHANNEL' AND consent.channel_endpoint_id = origin.endpoint_id
    AND consent.purpose='REQUEST_PROCESSING' AND consent.action='GIVEN'
    AND document.purpose='REQUEST_PROCESSING' AND document.kind='CONSENT_FORM'
    ${requireCurrentDocument ? 'AND document.current_version_id = consent.document_version_id' : ''}
    AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id = consent.id)
    AND ${REQUEST_RECEIPT_COMPLETE_SQL}
)
```

### 9.2. Требование к карточке

Карточка сейчас не использует `registryVisibilitySql` и опирается на `formBasis`/`manualBasis` ([service.ts:440-449](../apps/api/src/requests/intake/service.ts#L440)). Контракт требует ввести общий `requestBasis(row)` с тремя ветвями и перевести карточку, команды и поиск на него. Это изменение поведения карточки, а не только добавление ветви.

### 9.3. Поиск по телефону

Телефонный поиск требует `contact_mode='PHONE'` и действующего `GIVEN` ([store.ts:89-96](../apps/api/src/requests/registry/store.ts#L89)). У заявки `C` этого нет и быть не может. Поэтому:

- телефонный токен для заявок `C` не индексируется (`phoneEnabled=false`);
- поиск по номеру заявку `C` не находит — это осознанное поведение первого среза, а не дефект;
- поиск по имени и публичному номеру работает.

Полнота поиска по историческим номерам — предмет P07-02, не 01.

### 9.4. Фильтр провайдера и лента событий

Две точки P06 скрывают заявку `C`, если их не изменить:

1. **Фильтр провайдера в реестре** опирается только на `request_channel_choices` ([registry/store.ts:190](../apps/api/src/requests/registry/store.ts#L190)), которых у `C` нет по форме §5.2. Заменяется на `coalesce(channel.provider, origin.provider)`.
2. **Лента событий карточки** допускает только `F`/`STAFF` и вернёт `NOT_READY` на заявке `C` ([card/store.ts:63](../apps/api/src/requests/card/store.ts#L63)). Допускается `'C'`.

### 9.5. Паритет с ветвью F

В ветви формы присутствует условие `r.version <= request.row_version` ([registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47)); в третьей ветви оно избыточно, потому что происхождение создаётся только событием версии 1. Условие всё равно включается для паритета: расхождение предикатов между ветвями — источник будущих ошибок при добавлении версий.

### 9.6. Метка источника (решение D7, уточнено владельцем)

Владелец выбрал **отдельную метку на каждый мессенджер**, а не общую «Бот». Поэтому в справочник `REQUEST_SOURCE` (COMPANY scope) добавляются три записи:

| Код | Отображаемое название | Когда пишется |
|---|---|---|
| `CHANNEL_TG` | Telegram | `provider='TG'` |
| `CHANNEL_VK` | VK | `provider='VK'` |
| `CHANNEL_MAX` | MAX | `provider='MAX'` |

Правила:

1. Метка выбирается сервером по `request_channel_origins.provider`, а не приходит от клиента или адаптера.
2. `request_intake_provenance.source_entry_id`/`source_version_id` указывают на конкретную версию записи справочника — как для F/S. Это сохраняет обязательность provenance ([migration.sql:392](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L392)).
3. Добавление нового канала требует новой записи справочника и новой миграции провижининга; код не меняется.
4. В карточке источник показывается названием записи; в реестре — фильтром `sourceId` ([filters.ts:31](../apps/api/src/requests/registry/filters.ts#L31)).

### 9.7. Счётчик дашборда

`newRequests` строится по статусу `NEW` ([dashboard/contract.ts:17](../apps/api/src/requests/dashboard/contract.ts#L17)) и после добавления третьей ветви видимости включает заявки `C` автоматически — отдельной правки не требуется. `callbackRequired` требует конъюнкта `callAllowed` (§6.3): заявка с `DO_NOT_CALL` не должна считаться требующей звонка ([dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36)).

---

## 10. Активность

1. Активность ведётся **по идентичности**, не по endpoint и не по заявке.
2. Учитываются только действия самого клиента: успешное чтение истории, создание заявки, явный запуск бота по аутентифицированному событию.
3. Не учитываются: доставка уведомления, повтор webhook, фоновая проверка, действия сотрудника.
4. Отметка монотонна: `GREATEST(last_qualified_at, dbClock())` в одной транзакции с действием.
5. Порог неактивности — серверная отметка + настроенное число календарных месяцев (по умолчанию 6), расчёт в UTC с ограничением дня последним днём целевого месяца.
6. Первый запуск новым аккаунтом не продлевает срок прежней идентичности: сравнение выполняется **до** учёта нового входа.

---

## 11. Коды отказа

Дополнение к `RequestFailureCode` ([errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3)):

| Код | HTTP | Когда |
|---|---|---|
| `CHANNEL_PROOF_REQUIRED` | 403 | Нет доказательства номера, метод недопустим, endpoint чужой |
| `CHANNEL_PROOF_STALE` | 409 | Доказательство просрочено |
| `CHANNEL_PROOF_REQUIRED` | 403 | Доказательство уже израсходовано другим запросом |

Расход доказательства не вводит отдельного кода: израсходованное доказательство — это отсутствие доказательства, поэтому ответ `CHANNEL_PROOF_REQUIRED`. Отдельный код стал бы оракулом «этим номером уже создавали заявку».

### 11.1. Правило раскрытия
| `CHANNEL_ORIGIN_REQUIRED` | 403 | Нет происхождения канала для команды `C` |
| `IDENTITY_CONFLICT` | 409 | Номер занят другой идентичностью, совпадение неоднозначно |
| `BINDING_REVOKED` | 404 | Привязка отозвана; исход не раскрывается |
| `HISTORY_NOT_AVAILABLE` | 404 | История недоступна по правилам Б3/Б4 |

Правило: отсутствие доступа к чужой истории всегда `404`, никогда `403`. `403` означает «аутентифицирован, но действие запрещено для собственного ресурса».

---

## 12. Порядок миграций

Миграции добавочные, в этом порядке; каждая оставляет БД работоспособной для P05/P06.

| № | Содержание | Совместимость |
|---|---|---|
| 025 | `channel_connections`, `channel_endpoints`, `channel_proofs`, `phone_identities`, `phone_identity_numbers`, `endpoint_bindings`, `identity_activity` + гранты | Только новые таблицы; P05 не затронут |
| 026 | `consent_records`: `session_id` nullable, `channel_endpoint_id`, `source` + `CHANNEL`, `owner_exactly_one`, раздельные уникальные индексы, двухветвевой guard | Исторические строки `FORM` проходят прежнюю ветвь без изменений |
| 027 | `request_channel_origins`, `request_call_policies` | Только новые таблицы |
| 028 | `request_events`: колонка `actor_channel_endpoint_id`, `actor_type` + `C`, `exactly_one`, новая формула `principal` в `request_effect_guard`, третья форма `CreateRepair` | Исторические строки F/STAFF проходят прежние ветви без изменений |
| 029 | `REQUEST_SOURCE` entries `CHANNEL_TG`, `CHANNEL_VK`, `CHANNEL_MAX` (провижининг, не DDL бизнес-данных) | Новые версии справочника |
| 030 | Индексы и ACL для новых таблиц | — |
| 031 | Календарная арифметика `foundation.p07_add_calendar_months` + `identity_continuations`, `number_reissue_events` (P07-02a) | Только новая функция и таблицы |
| 032 | `channel_link_confirmations`, `identity_number_changes` (P07-02b) | Только новые таблицы |
| 033 | `channel_link_challenges`, `channel_link_completions` (P07-03) | Только новые таблицы |
| 034 | `intake_preliminary_requests`, `intake_preliminary_payloads`, `intake_call_codes`, `intake_call_throttle_buckets`, `request_contact_attestations` (P07-03) | Только новые таблицы |
| 035 | `history_groups`, `history_group_memberships`, `history_group_invitations`, `identity_visibility_settings`, `identity_visibility_setting_events` (P07-04) | Только новые таблицы |
| 037 | `request_notification_routes`, `notification_attempts` (P07-05) | Только новые таблицы |
| 038 | `request_messages`, `callback_requests` (P07-05) | Только новые таблицы |
| 039 | `channel_capability_evidence` (P07-06) | Только новая таблица |
| 040 | `channel_check_runs`, `channel_readiness_checks`, `channel_live_acceptance_runs`, `channel_live_acceptances` (P07-06) | Только новые таблицы |
| 041 | Append-only триггеры и ACL контура P07-ADM (P07-06) | — |

Номер **036** зарезервирован и не используется: он остаётся свободным для среза, который потребует изменения между 04 и 05 (например, контур вложений P07-04b при выделении его в отдельную миграцию). Нумерация внутри контрактов подэтапов согласована с этой таблицей; при изменении порядка обязательна синхронная правка всех документов.

**Проверки до приёмки миграций:** чистая установка, upgrade со снимка P05/P06, восстановление с сохранением доказательств, версий и отзывов. Все три пути обязаны дать одинаковые инварианты. Команды: `corepack pnpm run db:test-migrations`, `corepack pnpm run db:test-constraints`, `corepack pnpm run db:deploy`.

**Счётчики миграций.** Тест истории миграций фиксирует число миграций по профилям ([p05-migration-history-integrity.test.ts:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20)). Добавление 025–030 требует поднять ожидаемые значения в том же срезе 01a; иначе регрессия P05 упадёт на ровном месте.

---

## 13. Расхождения, требующие правки затронутых контрактов

Ядро не переписывает чужие документы, но фиксирует расхождения, которые обязаны быть закрыты вместе со срезом.

| Где | Суть | Что делать |
|---|---|---|
| [p05.ts:765](../packages/p03-contracts/src/p05.ts#L765) | `decodeP05PreferredVisit` допускает одно окно длиной до 14 суток, а канал — до 7 окон по ≤ 8 часов. Это разные политики одного поля `preferred_windows` | P05 не менять. Ограничения канала проверяются в `p07.ts` и в сервисе; различие фиксируется в [P05-WIRE](P05-WIRE.md) |
| [registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47) | В ветви F есть `r.version <= request.row_version`; в третьей ветви он избыточен, но нужен для паритета | Включить в третью ветвь, см. §9.5 |
| [effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22) | Канонический интент строится из проводного тела, что ломает законный повтор `C` после смены доказательства | Отдельный стабильный интент для `C`, см. §7.2 |
| `consent_records` | Платформенное согласие невыразимо в P05-таблице | Отдельная таблица, см. §3.3; `consent_records` не меняется |

---

## 14. Границы ядра

Не входит в ядро и остаётся в подэтапах: группы и членство (P07-04), приглашения (P07-04), переписка и обратный звонок (P07-05), административный контур и публикация канала (P07-06), правила платформ (адаптеры).

Не входит в P07 вообще: визиты (P09B), сметы (P11A), live-подключение MAX (P07-MAX-LIVE), производственные данные.

---

## 15. Тесты ядра

| Тест | Что доказывает |
|---|---|
| `p07-identity-unit.test.ts` | Нормализация номера, digest, различение пяти сущностей, запрет вывода права из принадлежности |
| `p07-identity-db.test.ts` | Частичные уникальные индексы: один открытый период на номер и на идентичность; отказ второго открытия |
| `p07-proof-db.test.ts` | Свежесть, чужой endpoint, `SYNTHETIC_TEST` вне синтетики, расход доказательства |
| `p07-consent-db.test.ts` | `GIVEN` только на текущей версии документа; ветвь `FORM` ведёт себя как прежде; ветвь `CHANNEL` требует активной привязки; согласие нельзя перенести между владельцами (`owner_exactly_one`); отзыв и отсутствие двойного отзыва |
| `p07-effect-guard-db.test.ts` | Третья форма `CreateRepair`: отсутствие происхождения, телефонной строки, лишней политики звонка, несовпадение платформы — каждая по отдельности отвергается |
| `p07-workflow-compat.test.ts` | Защитный тест вместо версионирования (решение D5): `decide()` не выдаёт строку `C` для актора `F`/`S` ни при каком статусе; добавление строки `C` не меняет классификацию существующих ячеек. Тест падает, если кто-то расширит `actors` строки P05 |
| `p07-client-status-unit.test.ts` | Полнота `CLIENT_STATUS_MAP` против `ALL_STATUSES`; неизвестный статус → `UNKNOWN` |
| `p07-call-policy-unit.test.ts` | `DO_NOT_CALL` блокирует; `UNSPECIFIED` без `GIVEN` не разрешает; отсутствие строки не меняет P05 |

Пропуск теста не считается прохождением. Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in.
