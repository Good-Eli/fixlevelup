# STAFF-PWA-CORE — инженерный контракт реализации (`045`, `web-auth`, `Web Push`, PWA)

**Редакция 1.6 · 06.12.2026 (статус актуализирован `07.12.2026`: документация принята владельцем `06.12.2026`; реализация и миграция `045` приняты владельцем в изолированном контуре 07.12.2026 и находятся в рабочем дереве; прошёл все раунды кодового zero-trust и adversarial-аудита с итоговым `VERDICT: PASS`; финальная сверка: исправлено `r.role_type = 'SYSTEM'` в DDL `staff_credentials_role_permissions_admin_only_guard`, поля `sessionId?`/`channel?`/`mustChangePassword?` на `StaffWebPrincipal` сделаны опциональными для `typecheck` и `staff-authz-http.test.ts`, уточнено инстанцирование `MaxChannelAdapter` без `pool` в `t-worker.ts`).** Документ фиксирует точный инженерный контракт этапа `STAFF-PWA-CORE`: миграцию `045` (`20261209000100_staff_pwa_core`), расширение `WebAuthService`/`AuthorizationService` на `TECHNICIAN` и профиль сессии `STAFF_PWA`, административную выдачу учётных данных, серверный контур `Web Push` (VAPID) с запретом ПДн, опциональный дубль уведомлений в MAX/ВК, HTTP-мост клиентского голосового кода `А1.2` и PWA-оболочку `apps/web`.

[Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

**Связанные документы:** [Спецификация STAFF-PWA-CORE](STAFF-PWA-CORE-SPEC.md) · [План разворота 06.12.2026](PRODUCT-PIVOT-2026-12.md) · [RBAC](RBAC.md) · [P07-03-CONTRACT](P07-03-CONTRACT.md) · [P04-EXT-CONTRACT](P04-EXT-CONTRACT.md)

---

## 0. Решения владельца и последовательность миграций

| ID | Решение | Где применено в контракте |
|---|---|---|
| **D115** | Заморозка Telegram (`TELEGRAM_AUTH_ENABLED=0` по умолчанию), строгая локализация статики и данных в РФ (`152-ФЗ`) | §2.1, §6.1, §7 |
| **D116** | Сайт без принудительной установки приложения; необязательное клиентское PWA «Сервисная книжка» с ярлыком после заявки/ремонта | §6.1, §6.3 |
| **D117** | Бесплатное подтверждение номера (`0 ₽`), голосовой код менеджеру (`А1.2` поверх `P07-03b`), защищённая ссылка талона без ПДн | §5 |
| **D118** | Единая клиентская оболочка «Сервисной книжки» (без привязки к TG) | §6.3 |
| **D119** | Единое рабочее PWA сотрудников (`apps/web`): `TECHNICIAN` в `web-auth`, профиль `STAFF_PWA` (постоянная скользящая сессия с мгновенным отзывом через `auth_version`), жёсткая изоляция от `/crm/*`, `Web Push` (VAPID) строго без ПДн + опциональный дубль в MAX/ВК | §1–§4, §6 |

**Цепочка физических миграций:**
- Закоммиченная база: `044` (`20261208000100_p07_channel_adapter_runtime`).
- Настоящий этап (в рабочем дереве без коммита): **`045`** (`20261209000100_staff_pwa_core`).
- Следующий этап (`P04-EXT`, в рабочем дереве без коммита): **`046`** (`20261210000100_p04_ext_warranty_markup_referral`).
- Следующая плановая миграция (`P07-VK-ACTIVE`, код не начат): **`047`** (`20261211000100_p07_vk_active_unblock`).
- Миграции `001–044` не изменяются; исторические профили БД `S0..S3` сохраняют свои пины без изменений.

---

## 1. Миграция `045` (`20261209000100_staff_pwa_core`)

### 1.1. Заголовок транзакции и расширение `foundation.web_sessions` / `foundation.staff_web_credentials`

В начале файла миграции `045` (строго по образцу `042:11-15` и `043:13-17`; вызывать триггерную функцию `foundation.rbac_lock_write()` напрямую через `PERFORM` нельзя — PostgreSQL вернёт `0A000`; при `INSERT INTO foundation.role_permissions` триггер `rbac_grant_write` сработает автоматически под установленной изоляцией и блокировками):
```sql
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;
```

```sql
-- 1. Расширение канала сессий и метаданных привязанного устройства
ALTER TABLE foundation.web_sessions
    ADD COLUMN device_label varchar(80),
    ADD COLUMN last_seen_at timestamptz(6) NOT NULL DEFAULT statement_timestamp();

ALTER TABLE foundation.web_sessions
    DROP CONSTRAINT web_sessions_channel_check,
    ADD CONSTRAINT web_sessions_channel_check
        CHECK (channel IN ('CRM', 'STAFF_TELEGRAM', 'STAFF_PWA'));

ALTER TABLE foundation.web_sessions
    DROP CONSTRAINT web_sessions_channel_pair_check,
    ADD CONSTRAINT web_sessions_channel_pair_check
        CHECK (
            (channel IN ('CRM', 'STAFF_PWA')
                AND initdata_digest IS NULL
                AND initdata_exchanged_at IS NULL
                AND telegram_link_id IS NULL)
            OR
            (channel = 'STAFF_TELEGRAM'
                AND initdata_digest IS NOT NULL
                AND initdata_exchanged_at IS NOT NULL
                AND telegram_link_id IS NOT NULL)
        );

ALTER TABLE foundation.web_sessions
    ADD CONSTRAINT web_sessions_device_label_check
        CHECK (device_label IS NULL OR (length(btrim(device_label)) BETWEEN 1 AND 80));

CREATE INDEX web_sessions_staff_active_idx
    ON foundation.web_sessions(staff_id, channel, idle_expires_at DESC)
    WHERE revoked_at IS NULL;

-- 2. Флаг обязательной смены временно выданного пароля
ALTER TABLE foundation.staff_web_credentials
    ADD COLUMN must_change_password boolean NOT NULL DEFAULT false,
    ADD COLUMN updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp();
```

**Обновление `foundation.cleanup_web_sessions()`:**
Сохраняет точные атрибуты безопасности, проверяемые в [`legacy-readiness.ts:1014-1019`](../apps/api/src/infrastructure/database/legacy-readiness.ts#L1014): `pronargs = 0`, `SECURITY DEFINER`, `SET search_path = pg_catalog`, `REVOKE ALL ON FUNCTION foundation.cleanup_web_sessions() FROM PUBLIC`, `GRANT EXECUTE ON FUNCTION foundation.cleanup_web_sessions() TO fixlevelup_runtime`.
Алгоритм очистки (предотвращает `SQLSTATE 23503` из-за `staff_push_subscriptions.session_id ON DELETE RESTRICT` в 10-секундном цикле `WebAuthResources` [`web-auth.resources.ts:39`](../apps/api/src/auth/web-auth.resources.ts#L39)):
1. Отбирает `candidates` из `foundation.web_sessions` (`FOR UPDATE SKIP LOCKED`, `LIMIT ...`), где `absolute_expires_at <= statement_timestamp() - INTERVAL '30 days'` **или** `(revoked_at IS NOT NULL AND revoked_at <= statement_timestamp() - INTERVAL '30 days')`.
2. Сначала удаляет дочерние строки `DELETE FROM foundation.staff_push_subscriptions WHERE session_id IN (SELECT id FROM candidates);` (при сохранении `ON DELETE RESTRICT` от случайного удаления сессий извне).
3. Затем выполняет `DELETE FROM foundation.web_sessions WHERE id IN (SELECT id FROM candidates);`.

### 1.2. Новые таблицы уведомлений сотрудников

Все временные столбцы новых таблиц используют `timestamptz(6)` в соответствии с `prisma/schema.prisma`.

1. **`foundation.staff_push_subscriptions`** (подписки Web Push VAPID):
   - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
   - `staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT`
   - `session_id uuid NOT NULL REFERENCES foundation.web_sessions(id) ON DELETE RESTRICT`
   - `endpoint text NOT NULL` (`CHECK (endpoint ~ '^https://[^[:space:]]{8,2000}$')`)
   - `endpoint_sha256 char(64) NOT NULL` (`CHECK (endpoint_sha256 ~ '^[0-9a-f]{64}$')`)
   - `p256dh text NOT NULL` (`CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$')` — строго непаддированный base64url ровно 65-байтового несжатого P-256 ключа, всегда 87 символов)
   - `auth_secret text NOT NULL` (`CHECK (auth_secret ~ '^[A-Za-z0-9_-]{22}$')` — строго непаддированный base64url 16-байтового auth-секрета)
   - `device_label varchar(80)` (`CHECK (device_label IS NULL OR (length(btrim(device_label)) BETWEEN 1 AND 80))`)
   - `state varchar(16) NOT NULL DEFAULT 'ACTIVE'` (`CHECK (state IN ('ACTIVE', 'REVOKED'))`)
   - `revoked_at timestamptz(6)`, `revoked_reason varchar(32)` (`CHECK ((state = 'ACTIVE' AND revoked_at IS NULL AND revoked_reason IS NULL) OR (state = 'REVOKED' AND revoked_at IS NOT NULL AND revoked_reason IS NOT NULL AND revoked_reason IN ('USER_UNSUBSCRIBED', 'SESSION_REVOKED', 'ENDPOINT_GONE', 'ADMIN_REVOKED', 'REPLACED')))`)
   - `created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp()`
   - `last_delivered_at timestamptz(6)`
   - Частичный уникальный индекс: `UNIQUE (staff_id, endpoint_sha256) WHERE state = 'ACTIVE'`.
   - Защитный триггер (`BEFORE INSERT OR UPDATE`, **не** блокирующий `DELETE` из `cleanup_web_sessions()`): гарантирует принадлежность `session_id` тому же `staff_id` и допустимость канала (`web_sessions.channel IN ('CRM', 'STAFF_PWA')`, отвергая `'STAFF_TELEGRAM'`), запрещает смену `staff_id`/`endpoint`/`endpoint_sha256`/`p256dh`/`auth_secret` и переход из `'REVOKED'` обратно в `'ACTIVE'`.

2. **`foundation.staff_channel_alert_link_tokens`** (одноразовые коды привязки личного MAX/ВК):
   - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
   - `staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT`
   - `provider varchar(8) NOT NULL CHECK (provider IN ('VK', 'MAX'))`
   - `code_hash char(64) NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$')`
   - `state varchar(16) NOT NULL DEFAULT 'ISSUED' CHECK (state IN ('ISSUED', 'CONSUMED', 'EXPIRED', 'REVOKED'))`
   - `created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp()`
   - `expires_at timestamptz(6) NOT NULL` (`CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '30 minutes')`)
   - `consumed_at timestamptz(6)` (`CHECK ((state = 'CONSUMED' AND consumed_at IS NOT NULL) OR (state <> 'CONSUMED' AND consumed_at IS NULL))`)

3. **`foundation.staff_channel_alert_links`** (привязанный личный MAX/ВК для дубля оповещений — строго отдельно от клиентских `phone_identities`):
   - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
   - `staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT`
   - `provider varchar(8) NOT NULL CHECK (provider IN ('VK', 'MAX'))`
   - `connection_id uuid NOT NULL REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT`
   - `external_subject varchar(160) NOT NULL CHECK (length(btrim(external_subject)) BETWEEN 1 AND 160)`
   - `enabled boolean NOT NULL DEFAULT true`
   - `state varchar(16) NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'REVOKED'))`
   - `linked_at timestamptz(6) NOT NULL DEFAULT statement_timestamp()`
   - `revoked_at timestamptz(6)` (`CHECK ((state = 'ACTIVE' AND revoked_at IS NULL) OR (state = 'REVOKED' AND revoked_at IS NOT NULL))`)
   - Частичные уникальные индексы:
     - `UNIQUE (staff_id, provider) WHERE state = 'ACTIVE'`;
     - `UNIQUE (connection_id, external_subject) WHERE state = 'ACTIVE'`.
   - Защитный триггер `foundation.staff_channel_alert_links_guard()` (`BEFORE INSERT OR UPDATE`): проверяет `EXISTS (SELECT 1 FROM foundation.channel_connections c WHERE c.id = NEW.connection_id AND c.provider = NEW.provider AND (TG_OP = 'UPDATE' OR c.state = 'ACTIVE'))` (исключает подмену `provider` или привязку к `TG`/`SUSPENDED`), запрещает изменение `staff_id`/`provider`/`connection_id`/`external_subject`/`linked_at` и запрещает возврат из `'REVOKED'` обратно в `'ACTIVE'`.

4. **`foundation.staff_notification_deliveries`** (append-only журнал попыток доставки сотрудникам):
   - `id uuid PRIMARY KEY DEFAULT gen_random_uuid()`
   - `event_id uuid NOT NULL` (корреляция с `foundation.outbox_events.event_id`)
   - `staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT`
   - `transport varchar(16) NOT NULL CHECK (transport IN ('WEB_PUSH', 'VK_MIRROR', 'MAX_MIRROR'))`
   - `target_id uuid NOT NULL` (`staff_push_subscriptions.id` или `staff_channel_alert_links.id`)
   - `event_type varchar(40) NOT NULL`
   - `status varchar(16) NOT NULL CHECK (status IN ('SENT', 'RETRYABLE_FAIL', 'PERMANENT_FAIL', 'SKIPPED_INACTIVE'))`
   - `http_status integer`
   - `error_code varchar(64)`
   - `created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp()`
   - `UNIQUE (event_id, transport, target_id)` (идемпотентность доставки при повторе `OutboxWorker`).

5. **`foundation.staff_notification_throttle_buckets`** (транзакционные квоты для `/push-subscriptions/:id/test` [`3/5m`] и `/alert-channels/:provider/link-tokens` [`5/15m`], по образцу [`035:265-296`](../prisma/migrations/20261203000200_p07_preliminary_phone_intake/migration.sql#L265)):
   - `bucket_type varchar(24) NOT NULL CHECK (bucket_type IN ('PUSH_TEST', 'ALERT_LINK_TOKEN'))`
   - `bucket_key char(64) NOT NULL CHECK (bucket_key ~ '^[0-9a-f]{64}$')` (SHA-256 от `(staff_id, target/provider)`)
   - `window_start timestamptz(6) NOT NULL`
   - `window_seconds integer NOT NULL CHECK ((bucket_type = 'PUSH_TEST' AND window_seconds = 300) OR (bucket_type = 'ALERT_LINK_TOKEN' AND window_seconds = 900))`
   - `counter integer NOT NULL DEFAULT 1 CHECK (counter >= 1)`
   - `PRIMARY KEY (bucket_type, bucket_key, window_start)`
   - Защитный триггер: гарантирует монотонное увеличение `counter` (`NEW.counter = OLD.counter + 1`) и неизменяемость ключа и `window_seconds`.

### 1.3. Права RBAC (совместимость с `009`) и поколоночные гранты `fixlevelup_runtime`

По ограничениям [`009_rbac`](../prisma/migrations/20261120000900_rbac/migration.sql#L37) (`permissions_metadata_check`: только `^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$`, **без подчёркиваний `_`**; `role_permissions_scope_check`: `scope_type = 'SELF'` разрешён **тогда и только тогда**, когда `permission_code LIKE 'staff.self.%'`) вводятся ровно 3 новых кода прав:

| Код права | `scope_type` | Роли по умолчанию | Назначение |
|---|---|---|---|
| `staff.credentials.manage` | `GLOBAL` | `SYSTEM ADMIN` (защищено триггером `role_permissions` от выдачи не-`ADMIN` по `D89`) | Первичная выдача и сброс логина/пароля сотрудника, массовый отзыв сессий |
| `staff.self.push.manage` | `SELF` | `TECHNICIAN`, `MANAGER`, `ADMIN` | Управление собственными подписками `Web Push` и тестовый пуш |
| `staff.self.alertchannels.manage` | `SELF` | `TECHNICIAN`, `MANAGER`, `ADMIN` | Привязка/включение/отвязка личного MAX/ВК для дубля оповещений |

В [`apps/api/src/staff/staff.service.ts:72-74`](../apps/api/src/staff/staff.service.ts#L72) и [`apps/web/app/crm/access/workspace.ts:82`](../apps/web/app/crm/access/workspace.ts#L82) список `SELF`-исключений в `requireDelegable` / `delegable()` расширяется на `('staff.self.read', 'staff.self.update', 'staff.self.deactivate', 'staff.self.push.manage', 'staff.self.alertchannels.manage')`, чтобы создание нового `TECHNICIAN`/`MANAGER` не блокировалось при делегировании.

**Выделенный `D89`-триггер в `045` на `foundation.role_permissions` (по образцу [`043:337-361`](../prisma/migrations/20261207000100_p07_cloud_event_witness/migration.sql#L337)):**
```sql
CREATE FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF (TG_OP = 'UPDATE' AND OLD.permission_code = 'staff.credentials.manage'
        AND (NEW.permission_code IS DISTINCT FROM OLD.permission_code OR NEW.role_id IS DISTINCT FROM OLD.role_id))
       OR (NEW.permission_code = 'staff.credentials.manage' AND (
            NEW.scope_type IS DISTINCT FROM 'GLOBAL'
            OR NOT EXISTS (
                SELECT 1 FROM foundation.roles r
                WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
            ))) THEN
        RAISE EXCEPTION 'staff.credentials.manage may only be granted to SYSTEM ADMIN with GLOBAL scope'
            USING ERRCODE = '23514', CONSTRAINT = 'staff_credentials_role_permissions_admin_only';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard() FROM PUBLIC, fixlevelup_runtime;
CREATE TRIGGER staff_credentials_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.staff_credentials_role_permissions_admin_only_guard();
```
Для `staff.credentials.manage` (не `protected`, чтобы не менять `PROTECTED_CAPABILITIES.toHaveLength(5)` в `rbac-authz.test.ts:46`) дополнительно добавляется явный гейт в [`apps/api/src/roles/role-policy.ts:83,258-261`](../apps/api/src/roles/role-policy.ts#L83) (`grantableScopes` + `checkReplacement`) и [`apps/web/app/crm/access/workspace.ts:70,107`](../apps/web/app/crm/access/workspace.ts#L70) (`allowedScopes` + `canEditGrant`, отключающий чекбокс в редакторе ролей для не-`ADMIN`), запрещающий назначать это право ролям `MANAGER`/`CUSTOM`/`TECHNICIAN` до обращения к БД (возврат `400`/`403` вместо `23514` → `500`).

**Поколоночные гранты `fixlevelup_runtime` (без табличных привилегий `ALL` / `TRUNCATE` / `TRIGGER` / `MAINTAIN`):**
- `foundation.web_sessions`: добавить `SELECT (device_label, last_seen_at)`, `INSERT (device_label, last_seen_at)`, `UPDATE (token_hash, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at)`.
- `foundation.staff_web_credentials`: добавить `SELECT (must_change_password, updated_at)`, `INSERT (staff_id, login, password_hash, must_change_password, updated_at)`, `UPDATE (password_hash, must_change_password, updated_at)`.
- Новые 5 таблиц: строго поколоночные `SELECT`/`INSERT`/`UPDATE` по минимально необходимым столбцам (`staff_notification_deliveries` — только `SELECT` + `INSERT`; `staff_notification_throttle_buckets` — `SELECT (bucket_type, bucket_key, window_start, window_seconds, counter)`, `INSERT (bucket_type, bucket_key, window_start, window_seconds, counter)`, `UPDATE (counter)`).

### 1.4. Полный реестр синхронных обновлений при миграции `045`

1. **Профили БД, `authReady()` и `measureCatalogManagement()` (`apps/api/src/infrastructure/database/legacy-readiness.ts`):**
   - `authReady()` (`:853-965`) получает профильное ветвление через предикат `absent045ArtifactsSql()`:
     - на базах `S0..S3` и `044` (`absent045 = true`) сохраняется прежний точный набор колонок и `required_privileges` на `web_sessions` и `staff_web_credentials`, поэтому `web-auth-readiness.test.ts` остаётся 100% зелёным;
     - на базах `>= 045` (`absent045 = false`) проверяются расширенные колонки (`device_label`, `last_seen_at`, `must_change_password`, `updated_at`), обновлённые `required_privileges` (включая `UPDATE(token_hash, ...)` и `INSERT/UPDATE` на `staff_web_credentials`), триггер `staff_credentials_role_permissions_admin_only_guard` (и отзыв `EXECUTE` у `PUBLIC`/`fixlevelup_runtime`) и наличие 5 новых таблиц с `has_table_privilege = false`; частичные/`DESC`-индексы (`web_sessions_staff_active_idx` и частичные `UNIQUE`-индексы на `staff_push_subscriptions`/`staff_channel_alert_links`) проверяются через явные блоки `pg_get_indexdef(...)` (по образцу `:999-1013`), а не через `expected_indexes` (`:970-972`).
   - `absentArtifactsSql()` (`P07_035_CATALOG_PIN`, `:44-63`) включает `absent045ArtifactsSql()` (проверка отсутствия 5 новых таблиц, триггера `staff_credentials_role_permissions_admin_only_guard` и 3 новых кодов прав в `foundation.permissions`), чтобы частично применённая `045` не могла пройти `P07_035_CATALOG_PIN`.
   - `measureCatalogManagement()` (`:733-778`) хэширует в том числе `role_permissions`, `staff_web_credentials` и `web_sessions` (`:777`), изменяемые миграцией `045`: текущий `P07_CATALOG_PIN` (`'5682cbec...'`, соответствующий `044`) переносится в **`P07_044_CATALOG_PIN`** с предикатом `absent045ArtifactsSql()`, а `P07_CATALOG_PIN` обновляется на новый SHA-256 отпечаток схемы `045` (синхронно обновляется `apps/api/tests/p07-store-t-entry.test.ts:374` и `fakeReadinessClient` на `:392` под ветку `p07_044_only`).
2. **Обновляемые файлы-потребители схемы, пинов, SQL-моков и счётчиков:**
   - `prisma/schema.prisma` (модели `WebSession`, `StaffWebCredential`, `Staff` и 5 новых моделей);
   - `apps/api/src/infrastructure/database/p07-profile-catalog.ts` (`P07_HEAD` / `P07_MIGRATIONS` / пин `045`);
   - `apps/api/tests/auth-db-fixture.ts` (`expectedP07Steps` до `045`);
   - `apps/api/tests/p07-profile-db.test.ts`, `p07-upgrade-db.test.ts`, `p07-06-migrations-db.test.ts`, `p07-store-migrations-db.test.ts` (обновить `P07_EXPECTED_MIGRATION_COUNT` `:57` и проверку позиции `MIGRATION_043` `:60`), `p07-044-migrations-db.test.ts` (закрепить `MIGRATION_044 = '20261208000100_p07_channel_adapter_runtime'` вместо `P07_HEAD` на `:202, 883` и обновить `expected` на `:992`), `p07-adapter-permissions-db.test.ts`, `p07-store-t-entry.test.ts` (`:374, 392`), `p07-store-upgrade-db.test.ts` (`:436, 456-457, 521-530` с учётом `045` в `continueChain()`);
   - `infra/p0305-browser-smoke/launch.mjs` (`EXCLUDED_P07_MIGRATIONS`, `P07_CHAIN_LENGTH`) и `infra/p0305-browser-smoke/inventory-check.mjs`;
   - `apps/api/src/authz/capability.ts` (`STAFF_CAPABILITIES` `13 → 16`, `PERMISSION_CONTRACT` `53 → 56`), `apps/api/tests/p03-authorization-unit.test.ts` (включая SQL-мок `lockedPrincipal` на `:38-47`), `apps/api/tests/p05-role-bridge.test.ts` (SQL-мок `lockedPrincipal` на `:122-123`), `apps/api/tests/rbac-authz.test.ts` (`STAFF_CAPABILITIES` `:16` + SQL-мок `:120-124`), `apps/api/tests/p07-06-authz.test.ts` (`PERMISSION_CODES` `56` `:50` + SQL-мок `:85-89`);
   - `.github/workflows/ci.yml` (обновление счётчика `p06-results.mjs`).

---

## 2. Контракт `web-auth`, сессий `STAFF_PWA`, RBAC и `ProblemFilter`

### 2.1. Типы, политика TTL и изменения в `apps/api/src/auth/`

```ts
export type WebRole = 'ADMIN' | 'MANAGER' | 'TECHNICIAN';
export type WebSessionChannel = 'CRM' | 'STAFF_PWA';

export interface SessionIdentity {
  readonly sessionId: string;
  readonly staffId: string;
  readonly role: WebRole;
  readonly channel: WebSessionChannel;
  readonly authVersion: number;
  readonly mustChangePassword: boolean;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}
```

**Точная политика TTL по каналу (`web-auth.service.ts`):**
- `channel === 'CRM'`:
  - допустимые роли: `'ADMIN' | 'MANAGER'` (попытка входа `TECHNICIAN` с `channel: 'CRM'` → `401 INVALID_CREDENTIALS`, без раскрытия роли);
  - `idleTtl = 30 minutes`, `absoluteTtl = 12 hours` (фиксированный, не сдвигается);
  - cookie `__Host-fixlevelup_session`: session cookie без `Max-Age`.
- `channel === 'STAFF_PWA'`:
  - допустимые роли: `'TECHNICIAN' | 'MANAGER' | 'ADMIN'`;
  - при создании (`POST /auth/login`): `idle_expires_at = clock_timestamp() + INTERVAL '30 days'`, `absolute_expires_at = clock_timestamp() + INTERVAL '365 days'`;
  - при пассивной проверке (`GET /auth/me` или `authenticate`): если `idle_expires_at - clock_timestamp() < INTERVAL '15 days'`, сдвигается только `idle_expires_at = LEAST(clock_timestamp() + INTERVAL '30 days', absolute_expires_at)` и обновляется `last_seen_at` (не чаще раза в `5 мин`);
  - при явном продлении (`POST /auth/session/renew`): генерируется новый 32-байтовый `token`, обновляется `token_hash` (с **сохранением `session.id`**, чтобы не ломались привязанные `staff_push_subscriptions`), сдвигаются **оба** порога — `idle_expires_at = clock_timestamp() + INTERVAL '30 days'` и `absolute_expires_at = clock_timestamp() + INTERVAL '365 days'` (всегда удовлетворяя `created_at < idle_expires_at <= absolute_expires_at` из `web_sessions_expiry_check`), и перевыставляется `Set-Cookie: __Host-fixlevelup_session=<newToken>; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`.

**Точечные правки в `apps/api/src/auth/web-auth.controller.ts` и `web-auth.service.ts`:**
- `web-auth.controller.ts:140`: расширить `bodyFields(req.body, ...)` для `/login`, разрешив опциональные `channel` (`'CRM' | 'STAFF_PWA'`, default `'CRM'`) и `deviceLabel` (`1..80` симв. после `.trim()`); когда оба поля не переданы, вызывать `service.login(login, password, source)` строго с 3 аргументами (сохраняя `apps/api/tests/web-auth-http.test.ts:100` зелёным!);
- `web-auth.controller.ts:134`: `setCookie(res, token, channel ?? 'CRM')` добавляет `; Max-Age=2592000` при `channel === 'STAFF_PWA'`;
- `web-auth.controller.ts:91`: `identityResult` защитно обрабатывает опциональные поля `sessionId?`, `channel ?? 'CRM'`, `mustChangePassword ?? false` (сохраняя 100% совместимость с легаси-моками `WebAuthServiceApi` в `apps/api/tests/web-auth-http.test.ts:18, 27-29, 96, 102`!);
- `web-auth.service.ts:14` и `web-auth.controller.ts:93-102`: добавить `'PASSWORD_CHANGE_REQUIRED'` в `WebAuthErrorCode` и транслировать его в `WebAuthController.mapError()` в HTTP `403` с `problemCode: 'PASSWORD_CHANGE_REQUIRED'` (иначе отказ `renew()` упадёт в `500`);
- `web-auth.service.ts:125,148,151,156,158,178-190,229`:
  - **Критично для сохранности `S3`-тестов (`web-auth-integration.test.ts`, `web-auth-e2e.test.ts` на `authFixtureMigrations` `001..024` без `045`):** `WebAuthService` и `AuthorizationService.lockedPrincipal()` проверяют наличие схемы `045` через кэшируемый детектор `to_regclass('foundation.staff_push_subscriptions') IS NOT NULL` (по образцу `AuthorizationService.policy()` [`authorization.service.ts:588-596`](../apps/api/src/authz/authorization.service.ts#L588)):
    - на до-`045` БД (`S3`, `044`): запросы используют только колонки `005`/`007` (без `swc.must_change_password`, `ws.device_label`, `ws.last_seen_at`, `UPDATE(absolute_expires_at)` и без `staff_push_subscriptions`), `mustChangePassword` трактуется как `false`, а попытка входа с `channel === 'STAFF_PWA'` отказывает fail-closed;
    - на БД `>= 045`: выборки сессий (включая `lockedSession()` для `renew()`) принимают `ws.channel IN ('CRM', 'STAFF_PWA')` с предикатом `((ws.channel = 'CRM' AND s.role IN ('ADMIN', 'MANAGER')) OR (ws.channel = 'STAFF_PWA' AND s.role IN ('ADMIN', 'MANAGER', 'TECHNICIAN')))`, читают `COALESCE(swc.must_change_password, false)` и в `changePassword` (`:229`) выставляют `idle_expires_at` **с учётом канала** (`INTERVAL '30 days'` для `STAFF_PWA` и `INTERVAL '30 minutes'` для `CRM`, чтобы обязательная смена пароля при первом входе не урезала сессию `STAFF_PWA` до 30 минут!).

**Заморозка `TELEGRAM_AUTH_ENABLED` (`D115`):** по умолчанию `'0'`; `AppModule.register()` не регистрирует `TelegramAuthController` и `POST /api/v1/auth/telegram-miniapp` возвращает `404`.

### 2.2. HTTP-маршруты аутентификации, учётных данных и `ProblemFilter` (`/api/v1/...`)

Все мутации требуют `Origin` (`WEB_AUTH_ORIGIN`), `Content-Type: application/json`, `X-CSRF-Token`, ответы несут `Cache-Control: no-store`.

| Метод и путь | Доступ | Запрос / Заголовки | Ответ / Коды отказов |
|---|---|---|---|
| `POST /api/v1/auth/login` | Public + throttle (`5/15m` id, `50/15m` src) | `X-CSRF-Token: login`; `{ login, password, channel?: 'CRM' \| 'STAFF_PWA', deviceLabel?: string }` | `200 { sessionId, staffId, role, channel, authVersion, mustChangePassword, idleExpiresAt, absoluteExpiresAt, csrfToken }` + `Set-Cookie`; `401 INVALID_CREDENTIALS`, `429 RATE_LIMITED` |
| `GET /api/v1/auth/me` | `CRM` или `STAFF_PWA` | `X-Auth-Request: 1` | `200 { sessionId, staffId, role, channel, authVersion, mustChangePassword, idleExpiresAt, absoluteExpiresAt, csrfToken }`; `401` |
| `POST /api/v1/auth/session/renew` | `CRM` или `STAFF_PWA` (`mustChangePassword === false`) | `X-CSRF-Token` | `200` (ротация `token_hash` с сохранением `session.id`, новые сроки + `csrfToken`) + `Set-Cookie`; `401`, `403 PASSWORD_CHANGE_REQUIRED` |
| `POST /api/v1/auth/logout` | `CRM` или `STAFF_PWA` | `X-CSRF-Token` | `204` (`revoked_at = now()`, автодеактивация push-подписок этой сессии, очистка cookie) |
| `POST /api/v1/auth/password/change` | `CRM` или `STAFF_PWA` | `X-CSRF-Token`, `If-Match: "auth-v<N>"`; `{ currentPassword, newPassword }` | `200 { ok: true, authVersion }` (сохраняет существующий формат и текущую `token_hash`/cookie без разрыва `web-auth-http/integration/e2e.test.ts`: сбрасывает `must_change_password = false`, инкрементирует `auth_version`, обновляет `ws.auth_version` текущей сессии и отзывает все **прочие** сессии и их push-подписки); `400`, `401`, `412` |
| `GET /api/v1/auth/sessions` | `CRM` или `STAFF_PWA` (`self`) | `X-Auth-Request: 1` | `200 { items: [{ id, channel, deviceLabel, createdAt, lastSeenAt, idleExpiresAt, isCurrent }] }` |
| `DELETE /api/v1/auth/sessions/:sessionId` | `CRM` или `STAFF_PWA` (`self`) | `X-CSRF-Token` | `204` (отзыв своего устройства + связанных push-подписок); `404` если чужая сессия |
| `POST /api/v1/staff/:id/web-credentials` *(только `StaffController`, не `StaffHttpAdapter`)* | `SYSTEM ADMIN` + `staff.credentials.manage` (`GLOBAL`) | `X-CSRF-Token`, `If-Match: "staff-v<version>"` (`version = auth_version + profile_version`, без `Idempotency-Key` — повтор с устаревшей версией даёт `412`, а одноразовый пароль никогда не хранится для replay); `{ mode: 'PROVISION' \| 'RESET_PASSWORD', login?, password?, generatePassword?: boolean, mustChangePassword?: boolean, reason }` | `201`/`200 { staffId, login, generatedPassword?: string, mustChangePassword, authVersion, version }` + `ETag: "staff-v<version>"` (`Cache-Control: no-store`); запрещает цель `self` и другого `ADMIN`; `400`, `403`, `404`, `409 LOGIN_TAKEN \| TARGET_INACTIVE \| ADMIN_TARGET_FORBIDDEN`, `412` |
| `POST /api/v1/staff/:id/sessions/revoke` *(только `StaffController`, не `StaffHttpAdapter`)* | `SYSTEM ADMIN` + `staff.credentials.manage` (`GLOBAL`) | `X-CSRF-Token`, `If-Match: "staff-v<version>"` (без `Idempotency-Key`); `{ reason }` | `200 { staffId, authVersion, version, revokedCount }` + `ETag: "staff-v<version>"` (запрещает цель `self` по `staff-policy.ts` и другого `ADMIN`; инкремент `auth_version`, отзыв всех активных `web_sessions` и `staff_push_subscriptions` + аудит); `403`, `404`, `409 ADMIN_TARGET_FORBIDDEN`, `412` |

**Расширение `apps/api/src/runtime/problem.filter.ts` (закрытый allowlist кодов):**
Чтобы перечисленные `4xx` коды доходили до клиента без утечки внутренних сообщений исключений, `ProblemFilter` принимает опциональный безопасный `problemCode` (передаётся через закрытый фабричный хелпер, не через `err.message`) строго из закрытого перечня `['INVALID_CREDENTIALS', 'RATE_LIMITED', 'PASSWORD_CHANGE_REQUIRED', 'PUSH_SUBSCRIPTION_LIMIT', 'LOGIN_TAKEN', 'TARGET_INACTIVE', 'ADMIN_TARGET_FORBIDDEN', 'INVALID_INPUT']`; для всех остальных `4xx` сохраняется прежний дефолт `'REQUEST_REJECTED'`. В `WebAuthController.mapError` (`web-auth.controller.ts:93-102`) ошибки `INVALID_CREDENTIALS` (`401`) и `RATE_LIMITED` (`429`) пробрасываются с соответствующим `problemCode` (при проверке/синхронизации `web-auth-http.test.ts` и `web-auth-e2e.test.ts`).

### 2.3. Изменения `AuthorizationService`, `p03-grants.ts` и `AccessController`

1. `StaffWebPrincipal` (`apps/api/src/authz/principal.ts`): добавляются **опциональные** поля `readonly sessionId?: string`, `readonly channel?: WebSessionChannel`, `readonly mustChangePassword?: boolean` (чтобы сохранить `corepack pnpm run typecheck` во всех существующих тестовых литералах `{ kind: 'staff-web', staffId, role, authVersion }` и строгое `toHaveBeenLastCalledWith(principal, ...)` в [`staff-authz-http.test.ts:59`](../apps/api/tests/staff-authz-http.test.ts#L59) — `StaffWebAuthGuard` пробрасывает их только при наличии на `identity`), а `role` расширяется до `WebRole`.
2. `LockedProof` (`apps/api/src/authz/authorization.service.ts:498,680,690`): `SessionProof` (`{ kind: 'staff-web', token }`) ищет сессию по `ws.channel IN ('CRM', 'STAFF_PWA')`, проверяет соответствие роли каналу (`CRM` → `ADMIN | MANAGER`, `STAFF_PWA` → `ADMIN | MANAGER | TECHNICIAN`), `ws.auth_version = s.auth_version`, `s.employment_state = 'ACTIVE'`, `ws.revoked_at IS NULL`, `ws.idle_expires_at > now()`, `ws.absolute_expires_at > now()`, а также читает `COALESCE(swc.must_change_password, false)` через `LEFT JOIN foundation.staff_web_credentials swc`.
3. **Сквозной гейт `mustChangePassword` (все пути авторизации):**
   - в `AuthorizationErrorCode` добавляется выделенный код `'PASSWORD_CHANGE_REQUIRED'`;
   - проверка `mustChangePassword === false` выполняется **в обоих путях**:
     1. внутри `AuthorizationService.lockedPrincipal()` (по умолчанию `allowPasswordChangePending = false`; только `inspectAccess()` передаёт `true`) — закрывает `GeographyController`, `ManagementController`, `CatalogManagementController`, `RequestIntakeController`, `ChannelAdminController`, `CloudWitnessController`;
     2. внутри `AuthorizationService.authorize()` / `policy()` (и в `StaffWebAuthGuard.canActivate()` на основе `mustChangePassword` из `WebAuthService.authenticate()`) — закрывает все `@UseGuards(StaffWebAuthGuard)` контроллеры (`StaffController`, `RolesController`, `PermissionsController`, `StaffPushController`, `StaffAlertChannelsController`);
     3. в `WebAuthService.renew()` — запрещает продление сессии до смены временного пароля;
   - проброс кода ошибки без затирания: `authFailure()` ([`rbac-http.ts:34-39`](../apps/api/src/authz/rbac-http.ts#L34)), `mapAuthError()` ([`authorization.guard.ts:41-47`](../apps/api/src/authz/authorization.guard.ts#L41)), `WebAuthController.mapError()` и `IntakeProblemFilter` ([`requests/intake/http.ts:729,735-736`](../apps/api/src/requests/intake/http.ts#L729) — **обязательно обновить ветку `status` на `:729`**, иначе `'PASSWORD_CHANGE_REQUIRED'` провалится в `: 503 NOT_READY`, а затем пропустить `CLOSED_CODES[403]` на `:735-736`!) явно транслируют `AuthorizationError('PASSWORD_CHANGE_REQUIRED')` в HTTP `403` с `code: 'PASSWORD_CHANGE_REQUIRED'`. Доступными остаются только `GET /auth/me`, `POST /auth/password/change`, `POST /auth/logout` и `GET /access`.
4. **Защита CRM-границы от `TECHNICIAN`:**
   - в [`apps/api/src/authz/p03-grants.ts:37`](../apps/api/src/authz/p03-grants.ts#L37) (`effectiveP03Grants`) добавляется явный барьер `if (principal.role === 'TECHNICIAN') return EMPTY_P03_GRANTS;` (аналогично проверкам в `p04-grants.ts` и `p05-grants.ts`);
   - все шлюзы `withP03`, `withP04`, `withP05`, `withChannelAdmin`, `withCloudWitness` и административные маршруты `/roles`, `/permissions`, `/staff` отклоняют `TECHNICIAN` с `403`;
   - в `AuthorizationService.inspectAccess` (`authorization.service.ts:753-757`) для **`staff-web` `TECHNICIAN`** поля `p03Permissions`, `p04Permissions`, `p05Permissions`, `channelPermissions`, `cloudWitnessPermissions` опускаются (`undefined`), возвращается `surface: 'STAFF_MASTER'` и `mustChangePassword: boolean` (при сохранении прежнего `p03Permissions: []` для `staff-telegram` `TECHNICIAN`, проверяемого в [`p03-authorization-unit.test.ts:101-102`](../apps/api/tests/p03-authorization-unit.test.ts#L101)); для `MANAGER`/`ADMIN` возвращается `surface: 'STAFF_MANAGER' | 'CRM_ADMIN'` и `mustChangePassword: boolean`.
5. **Обратная совместимость веб-декодера (`apps/web/app/crm/access/api.ts:143-186`):** поля `sessionId?`, `channel?`, `surface?`, `mustChangePassword?` декодируются как **опциональные**, чтобы существующие тесты (`apps/web/tests/access-client.test.ts`, `apps/web/tests/p07-06-authz.test.ts`) проходили без изменений.

---

## 3. Контракт `Web Push` (VAPID) и Staff Outbox (`apps/api/src/staff-notifications/`)

### 3.1. Переменные окружения (fail-closed)

| Переменная | Обязательность | Валидация |
|---|---|---|
| `STAFF_WEB_PUSH_ENABLED` | Опционально (`'0'` по умолчанию) | Строго `'0'` или `'1'`. При `'0'` запрещено задавать `STAFF_WEB_PUSH_VAPID_PRIVATE_KEY` (fail-closed при старте) |
| `STAFF_WEB_PUSH_VAPID_PUBLIC_KEY` | Обязательно при `ENABLED=1` | Непаддированный base64url P-256 uncompressed public key (ровно `87` симв. после снятия `=`, декодируется в `65` байт с префиксом `0x04`) |
| `STAFF_WEB_PUSH_VAPID_PRIVATE_KEY` | Обязательно при `ENABLED=1` | Base64url P-256 private key (43 симв., 32 байта, никогда не логируется и не попадает в БД/UI) |
| `STAFF_WEB_PUSH_SUBJECT` | Обязательно при `ENABLED=1` | `mailto:` или `https://` origin компании |

### 3.2. HTTP-маршруты подписок `Web Push` и порядок контроллеров

> [!IMPORTANT]
> **Защита от перехвата маршрута `StaffController.@Get(':id')` и совместимость с `R`:** контроллеры `StaffPushController` (`@Controller('api/v1/staff/push-subscriptions')`) и `StaffAlertChannelsController` (`@Controller('api/v1/staff/alert-channels')`) размещаются **в R-безопасном каталоге `apps/api/src/staff-notifications/`** (без импорта `src/channels/**`: `StaffAlertChannelsController` работает с таблицами `045` и опциональным `AlertChannelBindingPort`, возвращая `503 NOT_READY` в `R`, когда порт не подключён) и **обязательно регистрируются в `apps/api/src/app.module.ts` до `StaffController`** (`@Controller('api/v1/staff')`), чтобы `GET /api/v1/staff/push-subscriptions` и `GET /api/v1/staff/alert-channels` никогда не перехватывались `StaffController.@Get(':id')`. T-only адаптерный мост к `src/channels/max/**` выносится отдельно в `apps/api/src/staff-notifications/alert-channels-bridge/*` (§7).

| Метод и путь | Доступ | Детали |
|---|---|---|
| `GET /api/v1/staff/push-subscriptions/config` | `staff.self.push.manage` (`SELF`) | Возвращает `{ enabled: boolean, vapidPublicKey: string \| null }` (`Cache-Control: no-store`) |
| `GET /api/v1/staff/push-subscriptions` | `staff.self.push.manage` (`SELF`) | Список активных подписок текущего сотрудника (`id`, `sessionId`, `deviceLabel`, `createdAt`, `lastDeliveredAt`, `isCurrentSession`; `endpoint`, `p256dh`, `auth_secret` **не возвращаются**) |
| `POST /api/v1/staff/push-subscriptions` | `staff.self.push.manage` (`SELF`), `X-CSRF-Token` | `{ endpoint, keys: { p256dh, auth }, deviceLabel? }`. Нормализует `p256dh`/`auth` (снимает `=` padding, проверяет декодированную длину `65` байт с `0x04` → 87 симв. base64url для `p256dh` и `16` байт → 22 симв. для `auth`), валидирует HTTPS URL, отвергает private/loopback IP (кроме `T`-only test override), лимит `<= 10` активных подписок (`409 PUSH_SUBSCRIPTION_LIMIT`). Если `ACTIVE`-подписка для `(staffId, endpointSha256)` уже существует: при полном совпадении `(sessionId, p256dh, auth_secret)` возвращается существующая строка (no-op); при смене `sessionId`, `p256dh` или `auth_secret` в одной транзакции старая строка помечается `state = 'REVOKED', revoked_at = now(), revoked_reason = 'REPLACED'` и вставляется новая `ACTIVE`-строка (без `UPDATE` неизменяемых ключей, соблюдая триггер §1.2) |
| `DELETE /api/v1/staff/push-subscriptions/:id` | `staff.self.push.manage` (`SELF`), `X-CSRF-Token` | Помечает свою подписку `state = 'REVOKED'`, `revoked_reason = 'USER_UNSUBSCRIBED'` |
| `POST /api/v1/staff/push-subscriptions/:id/test` | `staff.self.push.manage` (`SELF`), `X-CSRF-Token`, rate limit `3/5m` (`staff_notification_throttle_buckets`, `PUSH_TEST`) | Ставит в `foundation.outbox_events` событие `STAFF_NOTIFICATION_DISPATCH` (`eventType: 'SYSTEM_TEST'`, `targetPath: '/staff/profile/notifications'`) |

### 3.3. Закрытая схема Zero-PII Payload (`152-ФЗ`)

```ts
export type StaffNotificationEventType =
  | 'NEW_ASSIGNMENT'
  | 'ASSIGNMENT_REASSIGNED'
  | 'VISIT_CONFIRMED'
  | 'QUOTE_DECISION'
  | 'PRELIMINARY_CALL_QUEUE'
  | 'REFERRAL_PAYOUT_TASK'
  | 'SYSTEM_TEST';

export interface StaffPushPayloadV1 {
  readonly schemaVersion: 1;
  readonly eventType: StaffNotificationEventType;
  /** Обезличенный короткий номер или UUID сущности, без ПДн */
  readonly entityRef: string; // /^[A-Za-z0-9_-]{1,40}$/
  /** Строго относительный путь внутри PWA */
  readonly targetPath: string; // /^\/(staff|crm)\/[a-zA-Z0-9/_-]{0,120}$/
  /** UTC ISO-8601 */
  readonly issuedAt: string;
}
```

`assertZeroPiiPushPayload(payload)` проверяет закрытый набор ровно 5 ключей (отвергая любые лишние поля ошибкой `PUSH_PAYLOAD_POLICY_VIOLATION`) и регулярные выражения `entityRef`/`targetPath`. Человекочитаемые русские заголовки рендерятся **локально в `/sw.js`** по статической таблице `eventType → шаблон`.

### 3.4. Обработка в `OutboxWorker` (`STAFF_NOTIFICATION_DISPATCH`)

1. Доменный сервис (или `/test`) в своей транзакции вставляет в `foundation.outbox_events` запись `event_type = 'STAFF_NOTIFICATION_DISPATCH'` с payload `{ recipientStaffId, eventType, entityRef, targetPath, mirrorToMessenger: boolean }`.
2. **Подключение `StaffNotificationHandler` в `WorkerModule` и `createWorker()` (без конфликта с клиентским `OutboxNotificationPort` и с работой `MAX_MIRROR` при `STAFF_WEB_PUSH_ENABLED=0`):**
   - `WorkerModule.register` ([`apps/api/src/worker.module.ts:35-38`](../apps/api/src/worker.module.ts#L35)) и `OutboxWorker` ([`outbox-worker.ts:41,51-55`](../apps/api/src/infrastructure/outbox/outbox-worker.ts#L41)) обобщаются с одиночного `notifications?: OutboxNotificationPort` на массив **`notificationPorts: readonly OutboxNotificationPort[] = []`** (при пустом массиве `WorkerModule.register()` сохраняет `new Map()` для [`p05-release-composition.test.ts:172`](../apps/api/tests/p05-release-composition.test.ts#L172)), а `createWorker()` ([`bootstrap/factories.ts:51-58`](../apps/api/src/bootstrap/factories.ts#L51)) принимает опциональный `extraPorts: readonly OutboxNotificationPort[] = []` (либо совместимую композицию `composeOutboxNotificationPorts(...ports)` с клиентским `P07-MAX-LIVE`, исключающую перезапись `StaffNotificationHandler`).
   - `StaffNotificationHandler` регистрируется в `createWorker()` **всегда** при включённой auth/DB конфигурации — даже когда `STAFF_WEB_PUSH_ENABLED='0'` (в этом случае транспорт `WEB_PUSH` пропускается, но дубль `MAX_MIRROR` / `VK_MIRROR` продолжает доставляться!).
   - Для отдельного процесса воркера в композиции `T` добавляется T-only точка входа **`apps/api/src/bootstrap/t-worker.ts`** (в `tsconfig.build.json` `exclude`), которая внедряет T-only `MAX_MIRROR`-отправитель (`src/staff-notifications/alert-channels-bridge/*`) и клиентский P07 `OutboxNotificationPort` в `createWorker(..., extraPorts)`.
   - Обработка события `STAFF_NOTIFICATION_DISPATCH`:
     - проверяет `staff.employment_state = 'ACTIVE'`; если уволен — завершает без отправки;
     - если `STAFF_WEB_PUSH_ENABLED='1'`, выбирает все активные `staff_push_subscriptions` сотрудника с активной `web_sessions` (`revoked_at IS NULL AND auth_version = staff.auth_version AND idle_expires_at > now()`), прогоняет payload через `assertZeroPiiPushPayload`, отправляет `Web Push` (RFC 8291 `aes128gcm` + VAPID JWT ES256, таймаут `5000 мс`, `TTL: 3600`; в `T`-тестах loopback mock работает по `https://` или через in-process fetch-перехватчик, чтобы соблюдать `CHECK (endpoint ~ '^https://...')`) и фиксирует результат в `staff_notification_deliveries`:
       - `200/201/202` → `'SENT'`, обновляет `last_delivered_at`;
       - `404/410` → `'PERMANENT_FAIL'` + немедленно `UPDATE staff_push_subscriptions SET state = 'REVOKED', revoked_at = now(), revoked_reason = 'ENDPOINT_GONE'`;
       - `429/5xx`/сетевой таймаут → `'RETRYABLE_FAIL'` (экспоненциальный retry в `OutboxWorker`, максимум **`OUTBOX_MAX_ATTEMPTS = 3`** попытки по [`outbox-store.ts:32`](../apps/api/src/infrastructure/outbox/outbox-store.ts#L32)).

---

## 4. Контракт опционального дублирования в личный MAX (и ВК в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4))

### 4.1. HTTP-маршруты (`/api/v1/staff/alert-channels/*`)

| Метод и путь | Доступ | Назначение |
|---|---|---|
| `GET /api/v1/staff/alert-channels` | `staff.self.alertchannels.manage` (`SELF`) | Возвращает состояние дубля по `MAX` и `VK`: `{ provider, available, linked, enabled, linkedAt, maskedSubject }` (`available: false` для `VK` до подключения в Срезе 2 `P07-VK-ACTIVE`) |
| `POST /api/v1/staff/alert-channels/:provider/link-tokens` | `staff.self.alertchannels.manage` (`SELF`), `X-CSRF-Token`, rate limit `5/15m` (`staff_notification_throttle_buckets`, `ALERT_LINK_TOKEN`) | `provider ∈ ('MAX','VK')`. Если адаптер провайдера не зарегистрирован (`VK` до подключения Среза 2 `P07-VK-ACTIVE`) — возвращает `503 NOT_READY`. Иначе отзывает прежние неиспользованные токены, создаёт одноразовый код `FLS-XXXX-XXXX` (TTL 10 мин, в БД `code_hash = sha256`), возвращает `{ code, expiresAt, botDeepLink }` (`Cache-Control: no-store`; `botDeepLink` ведёт в диалог бота **без** `?start=...`, чтобы `handleBotStarted` не создавал клиентскую `MAIN_MENU` LivingCard) |
| `PATCH /api/v1/staff/alert-channels/:provider` | `staff.self.alertchannels.manage` (`SELF`), `X-CSRF-Token` | `{ enabled: boolean }` — включает/приостанавливает дублирование без отвязки |
| `DELETE /api/v1/staff/alert-channels/:provider` | `staff.self.alertchannels.manage` (`SELF`), `X-CSRF-Token` | Помечает `staff_channel_alert_links.state = 'REVOKED'`, `revoked_at = now()` |

### 4.2. Привязка и отправка без смешения с клиентским контуром

- **Входящий перехват `FLS-XXXX-XXXX` в MAX (`apps/api/src/channels/max/max.living-card.ts:1903,3947-4282`):**
  - перехват кода `^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$` через `AlertChannelBindingPort` выполняется **в самом начале `MaxConversationService.handleTextMessageInner`** — строго **до** `pendingGroupInviteBySubject`, `activeInquiryBySubject`, `builderStore`, `continueHistory` и `updateCard` (чтобы не создавать клиентскую `Single Living Card`, `endpoint_bindings` или `phone_identities`);
  - при валидном токене (`state = 'ISSUED' AND expires_at > now()`, `staff.employment_state = 'ACTIVE'`) атомарно гасит токен (`CONSUMED`), записывает `staff_channel_alert_links` и отвечает напрямую через `MaxBotApiClient.sendUserMessage`, после чего штатный Phase 3 `markProcessedAndScrub` (`:1920`) затирает ПД в `channel_inbox`.
- **Исходящий дубль в `t-worker.ts`:**
  - вместо подключения тяжёлого HTTP+S3+sharp `MaxChannelModule` в `t-worker.ts` используется легковесная фабрика outbound `AdapterRegistryPort` напрямую поверх `MaxChannelAdapter` (конструируется **без** `pool`, чтобы `recordSendBlocked` не обращался к `channel_endpoints` с `FK 23503`) + `MaxBotApiClient` (конфигурируется из `FIXLEVELUP_MAX_CONNECTIONS_JSON`);
  - перед отправкой проверяет `channel_connections.state = 'ACTIVE'` и `channel_connection_controls.maintenance = false` (при `maintenance = true` пишет `'SKIPPED_INACTIVE'`); при ответе `BLOCKED` от MAX фиксирует `'PERMANENT_FAIL'` в `staff_notification_deliveries` и отключает дубль на `staff_channel_alert_links` (`enabled = false`).
- **Провайдер `VK`:** подключается к тем же портам в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4) (`047`) без изменения таблиц `045`.
- **Инвариант безопасности:** `staff_channel_alert_links` никогда не создаёт `phone_identities`, `endpoint_bindings` или `web_sessions` и не даёт прав входа в CRM/PWA. Сбой дубля (`MAX_MIRROR` / `VK_MIRROR`) **никогда не откатывает** доставку `Web Push`.

---

## 5. Контракт клиентского маршрута голосового кода `А1.2` и каркаса талона (`D117`)

### 5.1. Публичный HTTP-мост `POST /api/v1/public/preliminary-intakes` (композиция `T`)

Мост добавляется в существующий **`RequestIntakeController`** ([`apps/api/src/requests/intake/http.ts:360`](../apps/api/src/requests/intake/http.ts#L360), расширением `@All([...])`) поверх уже принятого метода **`RequestIntake.createPreliminary(proof, input)`** ([`apps/api/src/requests/intake/service.ts:247,671`](../apps/api/src/requests/intake/service.ts#L671)):

- **Пути, парсер тела и readiness (критическая стыковка с `intakeBody` и `boundedJsonForFormSession`):**
  - `POST /api/v1/public/preliminary-intakes`
  - `GET /api/v1/public/preliminary-intakes/:id/status`
  - В [`apps/api/src/requests/intake/http.ts`](../apps/api/src/requests/intake/http.ts) добавляется явный матчер `publicPreliminaryRoute(method, target)`, обрабатываемый и в `intakeBody` (до делегирования в `boundedJsonForFormSession`: проверяет `requestEffectsReady() && formSessionReady()`, ставит `limit: P05_F_BODY_LIMIT_BYTES` = **`16 KiB`** и `decode: null`, чтобы `req.body` оставался `Buffer` для штатных `parseJsonObject(req)` / `writeInput(req)`!), и в `RequestIntakeController.handle` (проверяя `formSessionReady()` и `requestEffectsReady()`). При монтировании через общий `boundedJson` в `T` регистрируется `RouteFamilyPolicy` ([`route-family.ts:23`](../apps/api/src/runtime/route-family.ts#L23)) с **`rawBody: true`**, `bodyLimit: P05_F_BODY_LIMIT_BYTES` (`16 KiB`, перекрывая дефолт `4 KiB` из `p03BodyLimit`) и `problem()`, возвращающей канонический `application/problem+json` (`{ type: 'about:blank', title, status, code, requestId }`, согласованно с `IntakeProblemFilter`).
  - В [`apps/api/src/form-session/body-parser.ts:19`](../apps/api/src/form-session/body-parser.ts#L19) префикс `/api/v1/public/warranty-cards` явно исключается из `withinNamespace`, чтобы `GET /api/v1/public/warranty-cards/:token` не перехватывался form-session парсером.
- **Протокол `FProof` и защита:**
  - cookie с префиксом `__Host-fixlevelup_f_<uuid>` ([`form-session/contract.ts:19`](../apps/api/src/form-session/contract.ts#L19));
  - **обязательный** заголовок `X-Form-Session-Id` ([`form-session/cookies.ts:139-146`](../apps/api/src/form-session/cookies.ts#L139));
  - на `POST`: `Origin`, `X-CSRF-Token`, `Idempotency-Key` (UUID), `Content-Type: application/json`, лимит тела **`16 KiB`** (`P05_F_BODY_LIMIT_BYTES`), rate-limit через `foundation.intake_call_throttle_buckets` (`ISSUE_SOURCE` / `ISSUE_GLOBAL`).
- **Тело запроса `POST` (строго соответствует `CreatePreliminaryInput` + `PreliminaryDraft` в [`preliminary.ts:442-505`](../apps/api/src/requests/intake/preliminary.ts#L442), `decodeP07ChannelForm` в [`p07.ts:452,482-501`](../packages/p03-contracts/src/p07.ts#L452) и `optionalText` / `approximateAge` в [`p05.ts:617-629,748-750`](../packages/p03-contracts/src/p05.ts#L617)):**
  ```json
  {
    "publicationIds": ["uuid"],
    "draft": {
      "consent": { "evidenceId": "uuid", "documentVersionId": "uuid" },
      "appliance": { "categoryId": "uuid", "brandId": "uuid", "modelText": "Bosch WLG20060", "approximateAge": 5 },
      "fault": { "faultIds": ["uuid"], "description": "Не сливает воду" },
      "address": { "street": "ул. Ленина", "building": "10", "districtId": "uuid" },
      "preferredWindows": [{ "from": "2026-12-07T09:00:00.000Z", "to": "2026-12-07T12:00:00.000Z" }],
      "noCall": false
    }
  }
  ```
  - **Критические инварианты `P07-03b`:**
    - опциональные текстовые поля (`otherDescription`, `errorCode`, `apartment`, `entrance`, `floor`, `intercom`, `accessNotes`) при отсутствии **опускаются** (передача `null` отклоняется `optionalText` с `400 BAD_TYPE`), `approximateAge` — целое число `0..100`, окна визита используют ключи `{ "from", "to" }`;
    - город берётся автоматически из `anchor.intake_city_id` сессии `FProof` (поля `cityId` и `sourceEntryId` запрещены → `400 UNKNOWN_FIELD`);
    - любые контактные ключи из `CONTACT_FIELD_KEYS` (`clientName`, `name`, `phone`, `email`, `contact` и др.) в дереве `draft` отвергаются `rejectContactFields` (`RequestFailure('UNPROCESSABLE')`, HTTP `422`), который `IntakeProblemFilter` ([`http.ts:714,735-736`](../apps/api/src/requests/intake/http.ts#L714)) транслирует в **`422 SEMANTIC`** (`D69`).
- **Ответ `POST` (`201 Created` при первом создании / `200 OK` при идемпотентном повторе, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`):**
  ```json
  {
    "preliminaryId": "uuid",
    "code": "A123",
    "version": 1,
    "replayed": false,
    "expiresAt": "2026-12-06T16:45:00.000Z",
    "serviceNumber": "+79000000000"
  }
  ```
  - Точно совпадает с возвращаемым объектом `RequestIntake.createPreliminary` ([`service.ts:693-700`](../apps/api/src/requests/intake/service.ts#L693), без поля `state` на `POST` — жизненный статус читается через `GET .../status`); формат кода `[A-HJ-NP-Z][0-9]{3}` ([`preliminary-envelope.ts:34,50-58`](../apps/api/src/requests/crypto/preliminary-envelope.ts#L34)); при идемпотентном повторе `replayed: true` и `code: ""` (клиент удерживает выданный код в state экрана); `serviceNumber` отдаётся в E.164 для `tel:<serviceNumber>`.
- **Ответ `GET .../status` (`200 OK`, `Cache-Control: no-store`):** по той же `FProof`-сессии возвращает исключительно `{ preliminaryId, state: 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED', expiresAt }` (без ПДн и без повторной выдачи кода).
- **Сопряжение с менеджером:** `/staff/manager/preliminary` использует без изменений существующие маршруты `/api/v1/crm/preliminary-intakes*`.

### 5.2. Каркас защищённого гарантийного талона (`GET /api/v1/public/warranty-cards/:token`)

- **Размещение контроллера:** монтируется отдельным контроллером `PublicWarrantyCardController` в `AppModule.register()` (`R` + `T`) под глобальным `ProblemFilter` (**не** внутри `RequestIntakeController`, использующего `IntakeProblemFilter` с `CLOSED_CODES[400] = 'MALFORMED'`).
- **Валидация токена:** строго `^[A-Za-z0-9_-]{43,64}$`; при нарушении формата — `400 INVALID_INPUT` (через `ProblemFilter` allowlist).
- **Заголовки ответа:** `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow, noarchive`.
- **Поведение до `P13`:** возвращает `503 Service Unavailable` (`application/problem+json`, `code: 'NOT_READY'`), не раскрывая существование/отсутствие талона и без создания заглушечных таблиц БД.

---

## 6. Контракт `apps/web` PWA, Service Worker и маршрутов

### 6.1. Манифесты и локальные ресурсы (`152-ФЗ`)

- `apps/web/public/manifest.webmanifest` — подключается **исключительно** через `export const metadata = { manifest: '/manifest.webmanifest' }` в **`apps/web/app/staff/layout.tsx`** и **`apps/web/app/crm/layout.tsx`** (при этом `apps/web/app/crm/page.tsx` **не создаётся**, сохраняя `/crm` → `404` для `apps/web/tests/production.test.ts:47-49`, а корневой `apps/web/app/layout.tsx` остаётся без `manifest`, чтобы не прикреплять staff-манифест к `/` и `/channels/*`): `id: "/staff"`, `name: "FixLevelUp — Рабочее место"`, `short_name: "FixLevelUp Staff"`, `start_url: "/staff"`, `scope: "/"`, `display: "standalone"`, `lang: "ru"`, локальные иконки `/icons/staff-192.png`, `/icons/staff-512.png`, `/icons/staff-maskable-512.png`.
- `apps/web/public/client/manifest.webmanifest` (подключается **только** на `/client` и вложенных маршрутах в `apps/web/app/client/layout.tsx`): `id: "/client"`, `name: "FixLevelUp — Сервисная книжка"`, `short_name: "Сервисная книжка"`, `start_url: "/client"`, `scope: "/client"`, `display: "standalone"`, `lang: "ru"`, локальные иконки `/icons/client-192.png`, `/icons/client-512.png`, `/icons/client-maskable-512.png`.
- В `apps/web/next.config.mjs`: заголовок `Service-Worker-Allowed: /` и `Cache-Control: no-cache, no-store, must-revalidate` на `/sw.js`, сохранение `poweredByHeader: false`, `X-Robots-Tag: noindex, nofollow, noarchive` и инварианта `apps/web/tests/production.test.ts` (маршрут `/crm` остаётся `404`!).

### 6.2. Service Worker (`apps/web/public/sw.js`) — строгие инварианты безопасности

1. **Кэш (`Cache Storage` `fixlevelup-static-v1`):**
   - **Разрешено кэшировать:** исключительно `/_next/static/*`, `/icons/*`, `/fonts/*`, `/offline`.
   - **Строгий denylist (всегда `NetworkOnly`, никогда `cache.put`):** `/api/*`, `/crm/*`, `/staff/*`, `/client/warranty/*`, любые ответы с `Cache-Control: no-store` или `private`, любые запросы `POST`/`PUT`/`PATCH`/`DELETE`.
   - При сетевом отказе на навигации (`request.mode === 'navigate'`) возвращается локальная статическая страница `/offline` без ПДн.
2. **Обработка `push` и `notificationclick`:**
   - декодирует JSON `StaffPushPayloadV1`; если `schemaVersion !== 1` или `targetPath` не проходит `/^\/(staff|crm)\/[a-zA-Z0-9/_-]{0,120}$/`, событие отбрасывается;
   - рендерит заголовок/текст из встроенного словаря `EVENT_TITLES[eventType]` + `entityRef`;
   - по клику фокусирует вкладку same-origin или вызывает `clients.openWindow(self.location.origin + targetPath)`.

### 6.3. Маршруты `apps/web/app/` и контракт офлайн-черновиков

- `/staff` — входной роутер по `GET /api/v1/access`: `401` → `/staff/login`; `mustChangePassword` → `/staff/password-change`; `TECHNICIAN` → `/staff/master`; `MANAGER` → `/staff/manager`; `ADMIN` → `/crm/access` (с переключателем на `/staff/manager`).
- `/staff/login`, `/staff/password-change`, `/staff/master`, `/staff/manager`, `/staff/manager/preliminary`, `/staff/profile/notifications`.
- `/client/verify-phone` (код `[A-HJ-NP-Z][0-9]{3}`, `tel:+7...`, таймер TTL, ненавязчивый баннер «Сервисная книжка`) и `/client/warranty/[token]` (`503 NOT_READY` до `P13`).
- **Контракт локального хранилища офлайн-черновиков (`apps/web/app/staff/lib/draft-store.ts`):** обёртка над `IndexedDB` (`fixlevelup_staff_drafts_v1`, ключ `[staffId, kind, entityId]`) с методом `purgeAllDrafts()`, который **обязательно** вызывается при `logout`, получении `401` или смене `staffId`.

---

## 7. Граница композиций `R` и `T`

| Модуль / путь | Релиз `R` (`tsconfig.build.json`) | Изолированная `T` (`t-main.ts`) |
|---|---|---|
| `apps/api/src/auth/*`, `authz/*`, `staff/*` (`STAFF_PWA`, `TECHNICIAN`, `web-credentials`, `sessions/revoke`) | **Включён** | **Включён** |
| `apps/api/src/staff-notifications/*` (кроме `alert-channels-bridge/*`: `StaffPushController`, R-безопасный `StaffAlertChannelsController` с опциональным `AlertChannelBindingPort`, `assertZeroPiiPushPayload`, `OutboxWorker` `StaffNotificationHandler`) | **Включён** (оба контроллера до `StaffController`; `WorkerModule.register` сохраняет `new Map()` дефолт при `notificationPorts = []`; в `R` без `AlertChannelBindingPort` привязка `MAX`/`VK` отдаёт `503 NOT_READY`) | **Включён** (с `T`-only `https://` loopback push mock или fetch-перехватчиком) |
| `apps/api/src/staff-notifications/alert-channels-bridge/*` и `apps/api/src/bootstrap/t-worker.ts` (мост к `src/channels/max/**`, добавлены в `tsconfig.build.json` `exclude`) | **Исключён** до выхода `channels/` в `R` | **Включён** (`t-main.ts` внедряет `AlertChannelBindingPort`, `t-worker.ts` внедряет `MAX_MIRROR` в `createWorker(..., extraPorts)`: `MAX` активен даже при `STAFF_WEB_PUSH_ENABLED=0`, `VK` → `503 NOT_READY` до `P07-VK-ACTIVE`) |
| `POST /api/v1/public/preliminary-intakes` и `GET .../status` (внутри `src/requests/intake/`) | **Исключён** (часть `src/requests`) | **Включён** |
| `GET /api/v1/public/warranty-cards/:token` | **Включён** (`503 NOT_READY` stub) | **Включён** |
| `TelegramAuthController` (`TELEGRAM_AUTH_ENABLED=0`) | **Не монтируется** по умолчанию | **Не монтируется** по умолчанию |

---

## 8. Матрица тестов и проверки

| Набор тестов | Проверяемые инварианты |
|---|---|
| `apps/api/tests/staff-pwa-migrations-db.test.ts` | Чистая установка `001..045`, upgrade `044 → 045`, `pg_dump --format=custom` → `pg_restore`, `web_sessions_channel_pair_check`, `cleanup_web_sessions()` атрибуты безопасности и удаление 30d+ сессий с дочерними `staff_push_subscriptions` без `23503`, триггеры и `CHECK` новых таблиц, `has_table_privilege = false` для `fixlevelup_runtime`, профильное ветвление `legacy-readiness.ts` (`authReady()` `S0..S3` vs `045` и `measureCatalogManagement()` `P07_044_CATALOG_PIN` vs `P07_CATALOG_PIN`) |
| `apps/api/tests/staff-pwa-auth-db.test.ts` | Вход `TECHNICIAN`/`MANAGER` в `STAFF_PWA`, отказ `TECHNICIAN` в `CRM`, `Max-Age=2592000`, ротация `token_hash` с сохранением `session.id` и сдвигом `idle`/`absolute` на `/session/renew`, сброс `mustChangePassword` и сохранение формата `{ ok: true, authVersion }` на `/password/change`, мгновенный `401` после деактивации / `auth_version++` / `sessions/revoke`, `If-Match: "staff-v<version>"` (`auth_version + profile_version`, без `Idempotency-Key`), `ADMIN_TARGET_FORBIDDEN` и запрет `self` на `web-credentials` и `sessions/revoke`, сквозной гейт `403 PASSWORD_CHANGE_REQUIRED` в `lockedPrincipal()`, `StaffWebAuthGuard`, `IntakeProblemFilter` и `/session/renew` |
| `apps/api/tests/staff-pwa-rbac.test.ts` | Изоляция `TECHNICIAN` (`403` на `P03`, `P04`, `P05`, `P07-ADM`, `P07-STORE`, `/staff`, `/roles`, `/crm/preliminary-intakes*`), отсутствие перехвата `GET /staff/push-subscriptions` и `GET /staff/alert-channels` маршрутом `StaffController.@Get(':id')`, прохождение `staff.create` с `requireDelegable`, запрет выдачи `staff.credentials.manage` не-`ADMIN` в `role-policy.ts` и `workspace.ts` (`allowedScopes` + `canEditGrant`), обновление SQL-моков `lockedPrincipal` в `rbac-authz.test.ts` / `p03-authorization-unit.test.ts` / `p05-role-bridge.test.ts` / `p07-06-authz.test.ts`, сохранение `p03Permissions: []` для `staff-telegram` |
| `apps/api/tests/staff-pwa-push.test.ts` | `assertZeroPiiPushPayload`, нормализация и проверка длин `p256dh` (`65B`, `0x04`, 87 симв.) / `auth` (`16B`, 22 симв.), CRUD подписок и replace-on-rotate (`REVOKED`/`REPLACED` + новая строка), лимит `10`, доставка через `OutboxWorker` (`OUTBOX_MAX_ATTEMPTS = 3`) на in-process loopback mock, авто-отзыв при `404`/`410`, остановка доставки после отзыва сессии |
| `apps/api/tests/staff-pwa-alert-channels.test.ts` | Одноразовый код `FLS-XXXX-XXXX` (TTL, single-use, `sha256`), привязка `MAX` без создания `phone_identities`, невозможность входа в CRM/PWA через `MAX`, независимость `Web Push` от сбоя `MAX_MIRROR`, честный `503 NOT_READY` для `VK` до `P07-VK-ACTIVE` |
| `apps/api/tests/staff-pwa-preliminary-http.test.ts` | `POST /api/v1/public/preliminary-intakes` (`publicPreliminaryRoute` в `intakeBody` с `Buffer` + `formSessionReady()`, `FProof` `__Host-fixlevelup_f_` + `X-Form-Session-Id`, лимит `16 KiB`, отказ `422 SEMANTIC` при контактных полях `D69`, код `[A-HJ-NP-Z][0-9]{3}`, `replayed: true` с `code: ""`) + `GET .../status` + `matches` + `redeem` менеджером, `GET /api/v1/public/warranty-cards/:token` (исключён из `withinNamespace`) → `503 NOT_READY` / `400 INVALID_INPUT` |
| `apps/api/tests/p05-release-composition.test.ts` | `R`-сборка не тянет `src/requests`, `src/channels`, `src/staff-notifications/alert-channels-bridge`, `src/bootstrap/t-worker.ts`; сохраняется `new Map()` в `worker.module.js`; при `TELEGRAM_AUTH_ENABLED=0` маршрут `/api/v1/auth/telegram-miniapp` отсутствует |
| `apps/web/tests/staff-pwa-152fz.test.ts` & `apps/web/tests/production.test.ts` | Валидность обоих `manifest.webmanifest`, отсутствие зарубежных CDN/шрифтов/трекеров, denylist в `public/sw.js`, очистка `draft-store.ts` при `401`/`logout`, сохранение `/crm` `404` в production build |
| `apps/web/tests/staff-pwa-ui.test.tsx` & `apps/web/tests/access-client.test.ts` | SSR-тесты (`renderToStaticMarkup` в Vitest Node): `/staff/login`, `/staff/profile/notifications`, `/client/verify-phone`, `/client/warranty/[token]`, отсутствие навязчивого install-баннера на `/`, обратная совместимость `access-client.test.ts` и `p07-06-authz.test.ts` |
