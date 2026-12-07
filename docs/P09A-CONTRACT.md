# P09A — инженерный контракт реализации (`20261212000100_p09a_scheduling_availability`, `apps/api/src/scheduling/*`)

**Редакция 1.6 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P09A` не начат; реализация в изолированной композиции `T`).** Контракт фиксирует аддитивную миграцию БД (11 таблиц), расширение RBAC и пинов готовности, алгоритмы глобальных блокировок и `sweep-line` интервалов, реализацию порта `PUBLIC_AVAILABILITY_PORT` для `P08A-03`, HTTP/DTO-контракты и границу композиций `R`/`T`.

**Связанные документы:** [План P09](P09-PLAN.md) · [Спецификация P09A](P09A-SPEC.md) · [Аудит P09](P09-AUDIT.md) · [Контракт P08A §3.5](P08A-CONTRACT.md#35-контракт-потребления-слотов-p09a-post-apiv1publicavailabilitysearch) · [Контракт P09B](P09B-CONTRACT.md) · [DECISIONS](DECISIONS.md)

---

## 0. Решения владельца и последовательность миграций

| ID / Источник | Инженерный инвариант | Раздел |
|---|---|---|
| **D124 / Q05** | `max_concurrent_appointments >= 1` (дефолт `1`), `sweep-line` на полуоткрытых UTC-интервалах `[)`, переключатель `public_availability_mode` (`LIVE_CAPACITY` \| `STANDARD_WINDOWS`), каскад `catalog_duration_estimates` (симптом → категория → дефолт города) | §1.1, §2.2, §2.3 |
| **D129 / Q10** | Расчёт `EVENING` / `NIGHT` по плановому началу в IANA `timezone` города (`NIGHT` исключает `EVENING`), `EXPRESS` по `express_threshold_minutes` (`044`) | §1.1, §2.4 |
| **D130** | Автономный старт вперёд `P07-VK-ACTIVE`; монотонный штамп миграции `20261212000100_p09a_scheduling_availability` (`> 046` и `< P08A-01 20261213000100`) | §1 |
| **J-01** | Точное соответствие DI-контракту `PUBLIC_AVAILABILITY_PORT` и маршруту `POST /api/v1/public/availability/search` (`P08A-CONTRACT.md §3.5`), ноль `staffId`/ПДн | §2.3, §3.1 |
| **012 (`membership-commands.ts:57`)** | Единое пространство глобальных блокировок мастера `fixlevelup:technician:<staffId>` в каноническом порядке `rbac_lock_write` → отсортированные `technicianId` → строковые блокировки | §2.1 |
| **009 / 021 / 024** | Расширение `role_permissions_scope_check` для `schedule.read`/`schedule.manage` (`CITY`/`GLOBAL`), запрет выдачи `schedule.*` роли `TECHNICIAN` (`p09_guard_role_grant`), синхронное обновление пинов `settingsManagementReady` и `catalogManagementReady` | §1.2, §1.4 |

**Цепочка миграций:** коммит — `044`; в рабочем дереве — `045` (`20261209000100_staff_pwa_core`), `046` (`20261210000100_p04_ext_warranty_markup_referral`); миграция `P09A` — **`20261212000100_p09a_scheduling_availability`** (физический слот `head + 1` поверх `046` по `D130`). Исторические миграции `001..046` не изменяются.

---

## 1. Аддитивная миграция `20261212000100_p09a_scheduling_availability`

Все внешние ключи используют **фактические физические таблицы и составные ключи `foundation.*`**:
- мастера — `foundation.staff(id)` (`004`; отдельной таблицы `technicians` в физической схеме нет);
- города и версии — `foundation.service_cities(id)` и `foundation.service_city_versions(city_id, id)` (`service_city_versions_city_id_key` в `010:134`);
- категории и симптомы — `foundation.catalog_directory_entries(id, kind)` (`catalog_directory_entries_id_kind_key` в `019:30`, где `kind = 'CATEGORY'` или `'FAULT'`).

### 1.1. DDL таблиц и триггеров целостности (`foundation.*`)

Важно: заголовки `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, `pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0))` и `LOCK TABLE foundation.permissions / role_permissions` выполняются **строго первыми операторами транзакции** (до любых `CREATE`/`ALTER`), исключая `SQLSTATE 25001`. Все условные `CHECK` явно содержат `IS NOT NULL` / `IS NULL` против трёхзначной логики (`3VL` `UNKNOWN`) PostgreSQL.

```sql
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- 1. Городские политики расписания (версионируемые, immutable версии + указатель активной)
CREATE TABLE foundation.city_scheduling_policies (
  city_id uuid PRIMARY KEY REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  current_version_id uuid,
  row_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT city_scheduling_policies_row_version_check CHECK (row_version >= 1)
);

CREATE TABLE foundation.city_scheduling_policy_versions (
  id uuid PRIMARY KEY,
  city_id uuid NOT NULL REFERENCES foundation.city_scheduling_policies(city_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  version integer NOT NULL,
  public_availability_mode varchar(24) NOT NULL DEFAULT 'LIVE_CAPACITY',
  slot_grid_minutes integer NOT NULL,
  default_arrival_window_minutes integer NOT NULL,
  public_horizon_days integer NOT NULL,
  buffer_before_minutes integer NOT NULL,
  buffer_after_minutes integer NOT NULL,
  default_duration_minutes integer NOT NULL,
  min_duration_minutes integer NOT NULL,
  max_duration_minutes integer NOT NULL,
  default_max_concurrent_appointments integer NOT NULL DEFAULT 1,
  ack_sla_minutes integer NOT NULL DEFAULT 20,
  standard_windows jsonb NOT NULL,
  evening_start_local time(0) NOT NULL,
  night_start_local time(0) NOT NULL,
  night_end_local time(0) NOT NULL,
  created_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  reason varchar(500) NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT city_scheduling_policy_versions_city_version_key UNIQUE (city_id, version),
  CONSTRAINT city_scheduling_policy_versions_city_id_key UNIQUE (city_id, id),
  CONSTRAINT city_scheduling_policy_versions_version_check CHECK (version >= 1),
  CONSTRAINT city_scheduling_policy_versions_mode_check
    CHECK (public_availability_mode IN ('LIVE_CAPACITY', 'STANDARD_WINDOWS')),
  CONSTRAINT city_scheduling_policy_versions_grid_check
    CHECK (slot_grid_minutes IN (15, 30, 60, 120)),
  CONSTRAINT city_scheduling_policy_versions_window_check
    CHECK (default_arrival_window_minutes BETWEEN 30 AND 480
       AND default_arrival_window_minutes >= slot_grid_minutes),
  CONSTRAINT city_scheduling_policy_versions_horizon_check
    CHECK (public_horizon_days BETWEEN 1 AND 30),
  CONSTRAINT city_scheduling_policy_versions_buffers_check
    CHECK (buffer_before_minutes BETWEEN 0 AND 240 AND buffer_after_minutes BETWEEN 0 AND 240),
  CONSTRAINT city_scheduling_policy_versions_duration_bounds_check
    CHECK (min_duration_minutes >= 15
       AND default_duration_minutes >= min_duration_minutes
       AND max_duration_minutes >= default_duration_minutes
       AND max_duration_minutes <= 720),
  CONSTRAINT city_scheduling_policy_versions_capacity_check
    CHECK (default_max_concurrent_appointments BETWEEN 1 AND 10),
  CONSTRAINT city_scheduling_policy_versions_ack_sla_check
    CHECK (ack_sla_minutes BETWEEN 5 AND 240),
  CONSTRAINT city_scheduling_policy_versions_std_windows_check
    CHECK (foundation.p09a_standard_windows_valid(standard_windows)),
  CONSTRAINT city_scheduling_policy_versions_evening_night_check
    CHECK (evening_start_local >= '12:00:00'::time
       AND night_start_local > evening_start_local
       AND night_start_local < '24:00:00'::time
       AND night_end_local > '00:00:00'::time
       AND night_end_local <= '12:00:00'::time),
  CONSTRAINT city_scheduling_policy_versions_reason_check
    CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500)
);

ALTER TABLE foundation.city_scheduling_policies
  ADD CONSTRAINT city_scheduling_policies_current_version_fkey
  FOREIGN KEY (city_id, current_version_id)
  REFERENCES foundation.city_scheduling_policy_versions(city_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 2. Ориентиры длительности ремонта по категориям и симптомам (D124)
CREATE TABLE foundation.catalog_duration_estimates (
  id uuid PRIMARY KEY,
  city_id uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  entry_id uuid NOT NULL,
  entry_kind varchar(16) NOT NULL,
  estimated_duration_minutes integer NOT NULL,
  active boolean NOT NULL DEFAULT true,
  row_version integer NOT NULL DEFAULT 1,
  updated_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT catalog_duration_estimates_city_entry_key UNIQUE (city_id, entry_id),
  CONSTRAINT catalog_duration_estimates_kind_check CHECK (entry_kind IN ('CATEGORY', 'FAULT')),
  CONSTRAINT catalog_duration_estimates_duration_check CHECK (estimated_duration_minutes BETWEEN 15 AND 720),
  CONSTRAINT catalog_duration_estimates_row_version_check CHECK (row_version >= 1),
  CONSTRAINT catalog_duration_estimates_entry_fkey
    FOREIGN KEY (entry_id, entry_kind)
    REFERENCES foundation.catalog_directory_entries(id, kind) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- 3. Справочник специальных навыков и допуски мастеров к категориям/навыкам (+ опц. лимит ёмкости)
CREATE TABLE foundation.skills (
  id uuid PRIMARY KEY,
  code varchar(64) NOT NULL,
  title varchar(160) NOT NULL,
  description varchar(500),
  archived_at timestamptz(6),
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT skills_code_key UNIQUE (code),
  CONSTRAINT skills_code_check CHECK (code ~ '^[a-z][a-z0-9_]{1,63}$'),
  CONSTRAINT skills_title_check CHECK (title ~ '[^[:space:]]' AND char_length(title) <= 160),
  CONSTRAINT skills_row_version_check CHECK (row_version >= 1)
);

CREATE TABLE foundation.technician_skills (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  skill_id uuid NOT NULL REFERENCES foundation.skills(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  granted_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  granted_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  revoked_at timestamptz(6),
  revoked_by uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT technician_skills_revoked_pair_check
    CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE UNIQUE INDEX technician_skills_active_key
  ON foundation.technician_skills (technician_id, skill_id) WHERE revoked_at IS NULL;

CREATE TABLE foundation.technician_categories (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  category_id uuid NOT NULL,
  category_kind varchar(16) NOT NULL DEFAULT 'CATEGORY',
  max_concurrent_override integer,
  granted_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  granted_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  revoked_at timestamptz(6),
  revoked_by uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT technician_categories_kind_check CHECK (category_kind = 'CATEGORY'),
  CONSTRAINT technician_categories_capacity_override_check
    CHECK (max_concurrent_override IS NULL OR (max_concurrent_override BETWEEN 1 AND 10)),
  CONSTRAINT technician_categories_revoked_pair_check
    CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
  CONSTRAINT technician_categories_category_fkey
    FOREIGN KEY (category_id, category_kind)
    REFERENCES foundation.catalog_directory_entries(id, kind) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX technician_categories_active_key
  ON foundation.technician_categories (technician_id, category_id) WHERE revoked_at IS NULL;

-- 4. Городские смены мастеров (снимки city_version_id и IANA timezone, overnight day_offset)
CREATE TABLE foundation.work_schedules (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  city_id uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  city_version_id uuid NOT NULL,
  timezone varchar(64) NOT NULL,
  weekday smallint NOT NULL,
  start_local time(0) NOT NULL,
  end_local time(0) NOT NULL,
  end_day_offset smallint NOT NULL DEFAULT 0,
  effective_from date NOT NULL,
  effective_to date,
  archived_at timestamptz(6),
  archived_by uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  row_version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT work_schedules_city_version_fkey
    FOREIGN KEY (city_id, city_version_id)
    REFERENCES foundation.service_city_versions(city_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT work_schedules_weekday_check CHECK (weekday BETWEEN 1 AND 7),
  CONSTRAINT work_schedules_day_offset_check CHECK (end_day_offset IN (0, 1)),
  CONSTRAINT work_schedules_no_24h_time_literal_check
    CHECK (start_local < '24:00:00'::time AND end_local < '24:00:00'::time),
  CONSTRAINT work_schedules_time_order_check
    CHECK ((end_day_offset = 0 AND end_local > start_local)
        OR (end_day_offset = 1 AND end_local <= start_local)),
  CONSTRAINT work_schedules_effective_range_check
    CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CONSTRAINT work_schedules_archived_pair_check
    CHECK ((archived_at IS NULL AND archived_by IS NULL) OR (archived_at IS NOT NULL AND archived_by IS NOT NULL)),
  CONSTRAINT work_schedules_timezone_check CHECK (timezone ~ '[^[:space:]]' AND char_length(timezone) <= 64),
  CONSTRAINT work_schedules_row_version_check CHECK (row_version >= 1)
);
CREATE INDEX work_schedules_tech_city_active_idx
  ON foundation.work_schedules (technician_id, city_id, weekday) WHERE archived_at IS NULL;
CREATE INDEX work_schedules_city_active_idx
  ON foundation.work_schedules (city_id, weekday) WHERE archived_at IS NULL;

-- 5. Плановые исключения (отпуск, больничный, блок): явно GLOBAL(city_id IS NULL) или CITY(city_id IS NOT NULL)
CREATE TABLE foundation.availability_exceptions (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  scope_type varchar(16) NOT NULL,
  city_id uuid REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  kind varchar(24) NOT NULL,
  starts_at timestamptz(6) NOT NULL,
  ends_at timestamptz(6) NOT NULL,
  reason varchar(500) NOT NULL,
  source_request_id uuid,
  created_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  revoked_at timestamptz(6),
  revoked_by uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  row_version integer NOT NULL DEFAULT 1,
  CONSTRAINT availability_exceptions_scope_pair_check
    CHECK ((scope_type = 'GLOBAL' AND city_id IS NULL)
        OR (scope_type = 'CITY' AND city_id IS NOT NULL)),
  CONSTRAINT availability_exceptions_kind_check
    CHECK (kind IN ('VACATION', 'SICK_LEAVE', 'DAY_OFF', 'TRAINING', 'ADMIN_BLOCK')),
  CONSTRAINT availability_exceptions_interval_check CHECK (ends_at > starts_at),
  CONSTRAINT availability_exceptions_reason_check CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
  CONSTRAINT availability_exceptions_revoked_pair_check
    CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)),
  CONSTRAINT availability_exceptions_row_version_check CHECK (row_version >= 1)
);
CREATE INDEX availability_exceptions_tech_active_idx
  ON foundation.availability_exceptions (technician_id, starts_at, ends_at) WHERE revoked_at IS NULL;

-- 6. Запросы мастеров на отгул / отпуск / изменение доступности
CREATE TABLE foundation.availability_change_requests (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  scope_type varchar(16) NOT NULL,
  city_id uuid REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  requested_kind varchar(24) NOT NULL,
  starts_at timestamptz(6) NOT NULL,
  ends_at timestamptz(6) NOT NULL,
  reason varchar(500) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  decided_by uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  decided_at timestamptz(6),
  decision_note varchar(500),
  created_exception_id uuid REFERENCES foundation.availability_exceptions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT availability_change_requests_scope_pair_check
    CHECK ((scope_type = 'GLOBAL' AND city_id IS NULL)
        OR (scope_type = 'CITY' AND city_id IS NOT NULL)),
  CONSTRAINT availability_change_requests_kind_check
    CHECK (requested_kind IN ('VACATION', 'SICK_LEAVE', 'DAY_OFF', 'TRAINING')),
  CONSTRAINT availability_change_requests_interval_check CHECK (ends_at > starts_at),
  CONSTRAINT availability_change_requests_reason_check CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
  CONSTRAINT availability_change_requests_status_check
    CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  CONSTRAINT availability_change_requests_decision_check
    CHECK ((status = 'PENDING' AND decided_by IS NULL AND decided_at IS NULL AND created_exception_id IS NULL)
        OR (status = 'APPROVED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND created_exception_id IS NOT NULL)
        OR (status = 'REJECTED' AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND created_exception_id IS NULL)
        OR (status = 'CANCELLED' AND decided_by IS NULL AND decided_at IS NOT NULL AND created_exception_id IS NULL)),
  CONSTRAINT availability_change_requests_row_version_check CHECK (row_version >= 1)
);
CREATE INDEX availability_change_requests_status_city_idx
  ON foundation.availability_change_requests (status, city_id, created_at);

ALTER TABLE foundation.availability_exceptions
  ADD CONSTRAINT availability_exceptions_source_request_fkey
  FOREIGN KEY (source_request_id)
  REFERENCES foundation.availability_change_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 7. Фактическая глобальная недоступность мастера (append-only история событий + закрытие)
CREATE TABLE foundation.technician_presence_events (
  id uuid PRIMARY KEY,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  state varchar(16) NOT NULL,
  reason_code varchar(32),
  note varchar(500),
  effective_from timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  expected_until timestamptz(6),
  recorded_by uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT technician_presence_events_state_check CHECK (state IN ('AVAILABLE', 'UNAVAILABLE')),
  CONSTRAINT technician_presence_events_reason_pair_check
    CHECK ((state = 'AVAILABLE' AND reason_code IS NULL)
        OR (state = 'UNAVAILABLE' AND reason_code IS NOT NULL
            AND reason_code IN ('EMERGENCY', 'ILLNESS', 'VEHICLE_BREAKDOWN', 'EQUIPMENT_ISSUE', 'OTHER'))),
  CONSTRAINT technician_presence_events_until_check
    CHECK (expected_until IS NULL OR expected_until > effective_from)
);
CREATE INDEX technician_presence_events_tech_latest_idx
  ON foundation.technician_presence_events (technician_id, created_at DESC);

-- 8. Квитанции идемпотентности команд расписания
CREATE TABLE foundation.scheduling_command_receipts (
  id uuid PRIMARY KEY,
  principal varchar(160) NOT NULL,
  operation varchar(64) NOT NULL,
  idempotency_key uuid NOT NULL,
  payload_sha256 char(64) NOT NULL,
  response_status smallint NOT NULL,
  response_body jsonb NOT NULL,
  audit_id uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT scheduling_command_receipts_idem_key UNIQUE (principal, operation, idempotency_key),
  CONSTRAINT scheduling_command_receipts_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$')
);
```

**Функция структуры `standard_windows` и триггеры целостности (`SECURITY INVOKER SET search_path = pg_catalog`):**
- `foundation.p09a_standard_windows_valid(p jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE` (создаётся до `city_scheduling_policy_versions`) — проверяет, что `p` является JSON-массивом длины `1..8`, каждый элемент которого — JSON-объект ровно с 5 ключами: `code` из закрытого словаря `('MORNING', 'DAY', 'EVENING', 'NIGHT', 'CUSTOM_1', 'CUSTOM_2', 'CUSTOM_3', 'CUSTOM_4')` (без дублей `code` внутри массива), `label` (строка `~ '[^[:space:]]'` длины `1..80`), `startLocal` и `endLocal` (строки `^(?:[01][0-9]|2[0-3]):[0-5][0-9]$`) и `endDayOffset` (`0` при `endLocal > startLocal` либо `1` при `endLocal <= startLocal`).
- `foundation.p09a_no_delete_or_truncate_guard()` — навешивается `BEFORE DELETE` и `BEFORE TRUNCATE` на **все 11 таблиц** `P09A` (`ERRCODE = '42501'`), а также `BEFORE UPDATE` на неизменяемые append-only таблицы `city_scheduling_policy_versions`, `technician_presence_events` и `scheduling_command_receipts`.
- `foundation.p09a_mutable_row_guard()` — `BEFORE UPDATE` на 8 изменяемых таблицах с **явным ветвлением `CASE TG_TABLE_NAME`** (исключая обращение к несуществующим полям записи `NEW`/`OLD` и `SQLSTATE 42703`):
  - `city_scheduling_policies`: неизменяема `city_id`; выставляется `NEW.updated_at := statement_timestamp()`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `catalog_duration_estimates`: неизменяемы `id`, `city_id`, `entry_id`, `entry_kind`; выставляется `NEW.updated_at := statement_timestamp()`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `skills`: неизменяемы `id`, `code`, `created_at`; запрет снятия `archived_at`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `technician_skills`: неизменяемы `id`, `technician_id`, `skill_id`, `granted_by`, `granted_at`; запрет сброса `OLD.revoked_at IS NOT NULL` в `NULL` (нет `row_version` и `updated_at`);
  - `technician_categories`: неизменяемы `id`, `technician_id`, `category_id`, `category_kind`, `granted_by`, `granted_at`; запрет сброса `OLD.revoked_at IS NOT NULL` в `NULL` (нет `row_version` и `updated_at`);
  - `work_schedules`: неизменяемы `id`, `technician_id`, `city_id`, `city_version_id`, `timezone`, `created_by`, `created_at`; запрет сброса `OLD.archived_at IS NOT NULL` в `NULL`; выставляется `NEW.updated_at := statement_timestamp()`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `availability_exceptions`: неизменяемы все колонки, кроме `revoked_at`, `revoked_by`, `row_version`; запрет сброса `OLD.revoked_at IS NOT NULL` в `NULL`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `availability_change_requests`: неизменяемы `id`, `technician_id`, `scope_type`, `city_id`, `requested_kind`, `starts_at`, `ends_at`, `reason`, `created_at`; переходы `status` разрешены только из `OLD.status = 'PENDING'`; проверяется `NEW.row_version = OLD.row_version + 1`.
- `foundation.work_schedules_membership_guard()` — `BEFORE INSERT OR UPDATE` на `work_schedules`: всегда проверяет совпадение `NEW.timezone` с `service_city_versions.timezone` выбранного `city_version_id`; наличие активной `foundation.technician_city_memberships` (`revoked_at IS NULL`) проверяется всегда на `INSERT`, а на `UPDATE` пропускается при архивации смены (`NEW.archived_at IS NOT NULL`) или сокращении `effective_to` (`NEW.effective_to IS NOT NULL AND (OLD.effective_to IS NULL OR NEW.effective_to <= OLD.effective_to)`), позволяя чисто закрывать старые смены после отзыва допуска к городу.

### 1.2. Права RBAC (`009`-совместимые) и расширение `role_permissions_scope_check`

```sql
INSERT INTO foundation.permissions (code, module, description, protected, active) VALUES
  ('schedule.read', 'schedule', 'Просмотр расписания, смен, исключений и занятости мастеров', false, true),
  ('schedule.manage', 'schedule', 'Управление политиками расписания, сменами, исключениями и запросами мастеров', false, true),
  ('staff.self.schedule.read', 'staff', 'Просмотр собственных смен, исключений и запросов доступности', false, true),
  ('staff.self.availability.request', 'staff', 'Подача собственных запросов на отгул/отпуск', false, true),
  ('staff.self.presence.manage', 'staff', 'Фиксация собственной фактической доступности/недоступности', false, true)
ON CONFLICT (code) DO NOTHING;

ALTER TABLE foundation.role_permissions DROP CONSTRAINT role_permissions_scope_check;
ALTER TABLE foundation.role_permissions ADD CONSTRAINT role_permissions_scope_check CHECK (
  CASE
    WHEN permission_code LIKE 'staff.self.%' THEN scope_type = 'SELF'
    WHEN permission_code IN (
      'geography.read','geography.manage','geography.publish',
      'staff.geography.read','staff.geography.manage',
      'references.callbackinterval.read','references.callbackinterval.manage',
      'content.read','content.manage','content.publish',
      'pricing.read','pricing.manage',
      'requests.read','requests.create','requests.review',
      'requests.coverage.assess','requests.contact.manage','requests.ready','requests.cancel',
      'schedule.read','schedule.manage'
    ) THEN scope_type IN ('CITY','GLOBAL')
    ELSE scope_type = 'GLOBAL'
  END
);

CREATE FUNCTION foundation.p09_guard_role_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  target_admin boolean;
  target_delegated boolean;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (OLD.permission_code IN ('schedule.read', 'schedule.manage')
          OR NEW.permission_code IN ('schedule.read', 'schedule.manage'))
     AND ROW(OLD.role_id, OLD.permission_code) IS DISTINCT FROM ROW(NEW.role_id, NEW.permission_code) THEN
    RAISE EXCEPTION 'Immutable P09 grant identity' USING ERRCODE = '23514';
  END IF;
  IF NOT NEW.enabled OR NEW.permission_code NOT IN ('schedule.read', 'schedule.manage') THEN
    RETURN NEW;
  END IF;
  SELECT r.status = 'ACTIVE' AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN',
         r.status = 'ACTIVE' AND (r.role_type = 'CUSTOM' OR (r.role_type = 'SYSTEM' AND r.code = 'MANAGER'))
    INTO target_admin, target_delegated
    FROM foundation.roles r WHERE r.id = NEW.role_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P09 grant needs an existing role' USING ERRCODE = '23503';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM foundation.permissions p
    WHERE p.code = NEW.permission_code AND p.active AND NOT p.protected
      AND p.module = split_part(p.code, '.', 1)
  ) THEN
    RAISE EXCEPTION 'P09 grant needs active catalog permission' USING ERRCODE = '23514';
  END IF;
  IF (target_admin AND NEW.scope_type IN ('CITY', 'GLOBAL'))
     OR (target_delegated AND NEW.scope_type = 'CITY') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'P09 grant is forbidden for TECHNICIAN or GLOBAL non-admin' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER p09_guard_role_grant
  BEFORE INSERT OR UPDATE ON foundation.role_permissions
  FOR EACH ROW EXECUTE FUNCTION foundation.p09_guard_role_grant();

INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
  SELECT r.id, p.code, 'GLOBAL', true
  FROM foundation.roles r CROSS JOIN foundation.permissions p
  WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN' AND p.code IN ('schedule.read', 'schedule.manage')
ON CONFLICT (role_id, permission_code) DO NOTHING;

INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
  SELECT r.id, p.code, 'CITY', true
  FROM foundation.roles r CROSS JOIN foundation.permissions p
  WHERE r.role_type = 'SYSTEM' AND r.code = 'MANAGER' AND p.code IN ('schedule.read', 'schedule.manage')
ON CONFLICT (role_id, permission_code) DO NOTHING;

INSERT INTO foundation.role_permissions (role_id, permission_code, scope_type, enabled)
  SELECT r.id, p.code, 'SELF', true
  FROM foundation.roles r CROSS JOIN foundation.permissions p
  WHERE r.role_type = 'SYSTEM' AND r.code IN ('TECHNICIAN', 'MANAGER', 'ADMIN')
    AND p.code IN ('staff.self.schedule.read', 'staff.self.availability.request', 'staff.self.presence.manage')
ON CONFLICT (role_id, permission_code) DO NOTHING;
```

### 1.3. Поколоночные привилегии `fixlevelup_runtime` на все 11 таблиц

- `REVOKE ALL ON TABLE foundation.city_scheduling_policies, foundation.city_scheduling_policy_versions, foundation.catalog_duration_estimates, foundation.skills, foundation.technician_skills, foundation.technician_categories, foundation.work_schedules, foundation.availability_exceptions, foundation.availability_change_requests, foundation.technician_presence_events, foundation.scheduling_command_receipts FROM PUBLIC, fixlevelup_runtime;`
- `REVOKE ALL ON FUNCTION foundation.p09a_standard_windows_valid(jsonb), foundation.p09a_no_delete_or_truncate_guard(), foundation.p09a_mutable_row_guard(), foundation.work_schedules_membership_guard(), foundation.p09_guard_role_grant() FROM PUBLIC, fixlevelup_runtime;` (с выдачей `GRANT EXECUTE ON FUNCTION foundation.p09a_standard_windows_valid(jsonb) TO fixlevelup_runtime` для проверки `CHECK` при вставке).
- Выдаются **строго поколоночные** привилегии (серверные колонки `created_at`, `updated_at`, `granted_at` выставляются БД/триггером и исключены из `GRANT INSERT` и `GRANT UPDATE`; ни одного `GRANT DELETE` или табличного `GRANT`):
  - `city_scheduling_policies`: `SELECT` все колонки; `INSERT (city_id, current_version_id, row_version)`; `UPDATE (current_version_id, row_version)`;
  - `city_scheduling_policy_versions`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at` (без `UPDATE`);
  - `catalog_duration_estimates`: `SELECT` все колонки; `INSERT (id, city_id, entry_id, entry_kind, estimated_duration_minutes, active, row_version, updated_by)`; `UPDATE (estimated_duration_minutes, active, row_version, updated_by)`;
  - `skills`: `SELECT` все колонки; `INSERT (id, code, title, description, archived_at, row_version)`; `UPDATE (title, description, archived_at, row_version)`;
  - `technician_skills`: `SELECT` все колонки; `INSERT (id, technician_id, skill_id, granted_by)`; `UPDATE (revoked_at, revoked_by)`;
  - `technician_categories`: `SELECT` все колонки; `INSERT (id, technician_id, category_id, category_kind, max_concurrent_override, granted_by)`; `UPDATE (max_concurrent_override, revoked_at, revoked_by)`;
  - `work_schedules`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at`, `updated_at`; `UPDATE (weekday, start_local, end_local, end_day_offset, effective_from, effective_to, archived_at, archived_by, row_version)`;
  - `availability_exceptions`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at`; `UPDATE (revoked_at, revoked_by, row_version)`;
  - `availability_change_requests`: `SELECT` все колонки; `INSERT (id, technician_id, scope_type, city_id, requested_kind, starts_at, ends_at, reason, status, row_version)`; `UPDATE (status, decided_by, decided_at, decision_note, created_exception_id, row_version)`;
  - `technician_presence_events`: `SELECT` все колонки; `INSERT (id, technician_id, state, reason_code, note, effective_from, expected_until, recorded_by)` (без `UPDATE`);
  - `scheduling_command_receipts`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at` (без `UPDATE`).
- Завершающий `DO $$`-блок транзакции проверяет `NOT has_table_privilege('fixlevelup_runtime', 'foundation.' || rel, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')` для **всех 11 таблиц** перед `COMMIT`.

### 1.4. Обязательный реестр синхронных обновлений схемы, RBAC-политик и пинов

1. [`prisma/schema.prisma`](../prisma/schema.prisma) — **11 новых моделей** с обратными связями на `Staff`, `ServiceCity`, `ServiceCityVersion`, `CatalogDirectoryEntry`, `AuditLog`.
2. [`apps/api/src/infrastructure/database/p07-profile-catalog.ts`](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) — добавление реестров `P09A_TABLES` (11 таблиц), `P09A_FUNCTIONS`, `P09A_CATALOG_CODES`, продвижение `P07_HEAD`, `P07_MIGRATIONS`, `P07_HISTORY_MANIFEST_DIGEST`, `P07_PINS`, а также расширение **`probeP07Catalog()`** (`:829-856`) многоуровневым ветвлением поколений (`037` `P07_04_PINS` → `046` `P07_046_PINS` при `absentP09aArtifactsSql()` → голова `P09A` `P07_PINS`), поскольку `P07_SQL:708` сверяет точное количество таблиц `(SELECT count(*) FROM tables) = array_length($1)`.
3. [`apps/api/src/infrastructure/database/legacy-readiness.ts`](../apps/api/src/infrastructure/database/legacy-readiness.ts) (**критично из-за изменения `role_permissions_scope_check` и триггера `p09_guard_role_grant`**):
   - добавляется предикат `absentP09aArtifactsSql()` (проверяющий отсутствие всех 11 таблиц, 5 функций и 5 `permissions` кодов `P09A`) и включается в `absentArtifactsSql()`;
   - в **`settingsManagementReady()`** (`legacy-readiness.ts:695-702`, где `measureSettingsManagement` на `:735` включает `role_permissions_scope_check`) добавляется допуск `P07_P09A_SETTINGS_PIN` строго при `this.schemaProfile === 'P07'`, а `S3_SETTINGS_PIN` на профиле `'P07'` допускается только при `absentP09aArtifactsSql() === true` (на профилях `S0..S3` `S3_SETTINGS_PIN` остаётся единственным финальным пином);
   - в **`catalogManagementReady()`** (`legacy-readiness.ts:784-822`, где `measureCatalogManagement` на `:839,862,867` измеряет `role_permissions` и её триггеры) `P07_CATALOG_PIN` обновляется под голову `P09A`, прежний пин `046` сохраняется в `P07_046_CATALOG_PIN` под условием `absentP09aArtifactsSql()`, а предикат `AND (${absentP09aArtifactsSql()})` обязательно добавляется во **все** более ранние исторические ветки (`P07_045_CATALOG_PIN`, `P07_044_CATALOG_PIN`, `P07_043_CATALOG_PIN` на `:793-811`).
4. **Авторизация и редактор ролей (`capability.ts`, `authorization.service.ts`, `role-policy.ts`, `roles.service.ts`, `apps/web/app/crm/access`):**
   - в [`apps/api/src/authz/capability.ts`](../apps/api/src/authz/capability.ts) в `PERMISSION_CONTRACT` (`'SELF'`) добавляются **только** 3 `SELF`-кода (`staff.self.schedule.read`, `staff.self.availability.request`, `staff.self.presence.manage`), тогда как `schedule.read` и `schedule.manage` выделяются в отдельный `P09_SCHEDULE_SCOPE_CONTRACT` (`['CITY', 'GLOBAL']`, по образцу `GEO_SCOPE_CONTRACT` / `P04_SCOPE_CONTRACT`), поскольку `StaffWebAuthGuard` поддерживает только `'SELF'` и `'GLOBAL'`;
   - в [`apps/api/src/authz/authorization.service.ts`](../apps/api/src/authz/authorization.service.ts) реализуется транзакционный метод `withScheduling(...)` (`lockedPrincipal` → проверка `mustChangePassword` → вычисление `activeAdminCityIds` для `'CITY'` либо `null` для `'GLOBAL'` → отказ `403` для `TECHNICIAN` → `assertProofCurrent` перед `COMMIT`);
   - синхронно обновляются [`apps/api/src/roles/role-policy.ts`](../apps/api/src/roles/role-policy.ts) (`catalogEntry`, `grantableScopes`, `checkReplacement`), [`apps/api/src/roles/roles.service.ts`](../apps/api/src/roles/roles.service.ts) (`projected`) и [`apps/web/app/crm/access/{api,workspace}.ts`](../apps/web/app/crm/access/workspace.ts) (включая список `SELF`-прав на `workspace.ts:84` и правила делегирования `CITY`/`GLOBAL`).
5. [`infra/p0305-browser-smoke/{launch,inventory-check}.mjs`](../infra/p0305-browser-smoke/inventory-check.mjs), [`apps/api/tests/auth-db-fixture.ts`](../apps/api/tests/auth-db-fixture.ts) и все 10 существующих DB-тестов с пинами на `P07_HEAD` / `P07_MIGRATIONS` / `P07_CATALOG_PIN` / `continueChain()` (`p04-ext-columns-db.test.ts`, `p04-ext-migrations-db.test.ts`, `p07-044-migrations-db.test.ts`, `p07-06-migrations-db.test.ts`, `p07-profile-db.test.ts`, `p07-store-migrations-db.test.ts`, `p07-store-t-entry.test.ts`, `p07-store-upgrade-db.test.ts`, `p07-upgrade-db.test.ts`, `staff-pwa-migrations-db.test.ts`).

---

## 2. Блокировки, `sweep-line` интервалов и контракт `PUBLIC_AVAILABILITY_PORT`

### 2.1. Глобальный порядок блокировок без дедлоков (`Lock DAG`)

Любая запись в смены (`work_schedules`), исключения (`availability_exceptions`), решения по запросам (`availability_change_requests`), `presence` (`technician_presence_events`), территории (`012`) и назначения (`P09B`) обязана соблюдать единый канонический порядок блокировок в `READ COMMITTED`:
1. Shared policy lock `lockAccessPolicy(client, 'read')` (`pg_advisory_xact_lock_shared(hashtextextended('fixlevelup:admin-invariant', 0))` в [`rbac-lock.ts:6-10`](../apps/api/src/authz/rbac-lock.ts#L6-L10));
2. Глобальный транзакционный advisory lock мастера в пространстве [`membership-commands.ts:57`](../apps/api/src/settings/geography/membership-commands.ts#L57):
   ```sql
   SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:technician:' || $1::text, 0));
   ```
   *(При операции над несколькими мастерами их UUID сортируются лексикографически по возрастанию до взятия lock'ов, исключая взаимную инверсию).*
3. Строковые блокировки `FOR UPDATE` (`staff` → `technician_city_memberships` → доменные строки `work_schedules` / `availability_exceptions` / `requests`).

### 2.2. Алгоритм `sweep-line` глобальной UTC-занятости (`Q05`, `D124`)

Пусть мастер имеет эффективный лимит одновременных визитов `limit = categoryGrant.maxConcurrentOverride ?? cityPolicy.defaultMaxConcurrentAppointments` (`>= 1`), а `OccupiedIntervalsReader` возвращает все нерелизнутые глобальные интервалы бронирования мастера по **всем** городам `{ [occupiedFromMs, occupiedUntilMs) }` (`occupiedFromMs < occupiedUntilMs`):
1. Кандидатный слот работы `[workStartMs, workEndMs)` расширяется дорожными буферами города: `candFrom = workStartMs - bufferBeforeMs`, `candUntil = workEndMs + bufferAfterMs`.
2. Для всех существующих броней, пересекающих `[candFrom, candUntil)` (`r.occupiedFromMs < candUntil && r.occupiedUntilMs > candFrom`), строится список граничных точек внутри `[candFrom, candUntil)`:
   - `(max(r.occupiedFromMs, candFrom), +1)`
   - `(min(r.occupiedUntilMs, candUntil), -1)`
3. Точки сортируются по времени `t ASC`, а при равном `t` — **сначала `delta = -1`, затем `delta = +1`** (полуоткрытая семантика `[)`: освобождение в `14:00` происходит до старта следующей брони в `14:00`).
4. Если максимум кумулятивной суммы `peakLoad` на интервале `[candFrom, candUntil)` удовлетворяет `peakLoad + 1 <= limit` — слот свободен по фактору 8; иначе мастер занят.

### 2.3. Реализация DI-порта `PUBLIC_AVAILABILITY_PORT` и `OCCUPIED_INTERVALS_READER` (`J-01`, сцепка с `P08A-CONTRACT.md §3.5`)

Чтобы исключить статический импорт `src/scheduling/**` из `PublicSiteModule` (`P08A`), DI-токен `PUBLIC_AVAILABILITY_PORT` и его чистые DTO-интерфейсы размещаются в `R`-безопасном файле **`apps/api/src/common/public-availability.ts`** (по образцу `request-offers.ts`), а `SchedulingModule` (`apps/api/src/scheduling/`) поставляет реализацию этого токена. Для развязки `P09A` от ещё не созданных таблиц `P09B` внутри `apps/api/src/scheduling/` определяется порт `OCCUPIED_INTERVALS_READER` с дефолтной пустой реализацией `() => []` (переопределяемой модулем `DispatchModule` в `P09B`):

```ts
export type PublicSlotAvailability = 'AVAILABLE' | 'LIMITED';
export type PublicSlotBadge = 'EXPRESS' | 'EVENING' | 'NIGHT' | null;

export interface PublicAvailabilitySearchInput {
  readonly cityId: string;
  readonly categoryId: string;
  readonly faultIds: readonly string[];
  readonly districtId?: string;
  readonly dateFrom: string; // YYYY-MM-DD в локальной таймзоне города
  readonly days: number;     // 1..7 (ограничивается min(days, policy.publicHorizonDays))
}

export interface PublicAvailabilitySlotDto {
  readonly slotId: string;   // детерминированный идентификатор окна: `${date}:${startLocal}-${endLocal}`
  readonly from: string;     // ISO-8601 UTC (.000Z)
  readonly to: string;       // ISO-8601 UTC (.000Z)
  readonly availability: PublicSlotAvailability;
  readonly badge: PublicSlotBadge; // приоритет одиночного бейджа слота: 'EXPRESS' -> 'NIGHT' -> 'EVENING' -> null
}

export interface PublicAvailabilitySearchOutput {
  readonly cityId: string;
  readonly timezone: string;
  readonly isGuaranteed: false;
  readonly manualPreferenceAllowed: true;
  readonly slots: readonly PublicAvailabilitySlotDto[];
}
```

- Если у города ещё не создана активная `city_scheduling_policies.current_version_id` → возвращается `503 NOT_READY` (клиентская форма `P08A` штатно переключается на ручной ввод желаемого времени).
- В режиме `'STANDARD_WINDOWS'` (`D124`) слоты строятся из `policy.standard_windows` в таймзоне города (отсекая уже прошедшие в `nowUtc` интервалы) с `availability: 'AVAILABLE'`, без обращения к таблицам сотрудников.
- В режиме `'LIVE_CAPACITY'` сетка шагов `slot_grid_minutes` прогоняется через каскад длительности (`faultIds` → `categoryId` → `default_duration_minutes`) и 8 факторов (§3.1 `P09A-SPEC.md`).

### 2.4. Функция тарифного контекста `Q10` (`D129`)

```ts
export interface TariffTimingContext {
  readonly timeOfDaySurcharge: 'NIGHT' | 'EVENING' | null; // взаимно исключающие (NIGHT перекрывает EVENING)
  readonly isExpress: boolean;                             // независимый флаг срочности
  readonly badges: readonly ('EXPRESS' | 'EVENING' | 'NIGHT')[];
}
```

---

## 3. HTTP-маршруты, `RouteFamilyPolicy`, `SchedulingProblemFilter` и авторизация

1. **Единственный владелец публичного маршрута `POST /api/v1/public/availability/search`:** сам HTTP-контроллер монтируется один раз в `PublicSiteController` (`P08A-CONTRACT.md §2.2, §3.5`, резолвя `cityId` из `SINGLE_CITY`), а `SchedulingModule` поставляет только DI-провайдер `PUBLIC_AVAILABILITY_PORT` (без дублирующего контроллера).
2. **`RouteFamilyPolicy` (`rawBody: true`, `bodyLimit: 32_768`), строгие листовые префиксы `/api/v1/technician/*` и проверка `401` до парсинга тела:**
   Поскольку глобальный `boundedJson` ([`body-parser.ts:108-121`](../apps/api/src/settings/management/body-parser.ts#L108-L121)) по умолчанию ограничивает тело `4096` байтами и декодирует JSON до контроллеров, а `routeFamilyPolicyFor` ([`route-family.ts:67-71`](../apps/api/src/runtime/route-family.ts#L67-L71)) возвращает первое совпадение по префиксу, при старте `SchedulingModule` **запрещено** регистрировать широкий префикс `/api/v1/technician` (который перехватил бы маршруты `P09B` `/api/v1/technician/appointments*`, `/api/v1/technician/requests*` и бинарный `POST /api/v1/technician/file-uploads`). Вместо него регистрируются точные листовые префиксы `registerRouteFamilyPolicy`: `/api/v1/scheduling`, `/api/v1/technicians`, `/api/v1/availability-requests`, **`/api/v1/technician/schedule`**, **`/api/v1/technician/availability-requests`** и **`/api/v1/technician/presence`** с параметрами `rawBody: true`, `bodyLimit: 32_768` (`32 KiB`) и `SchedulingProblemFilter`. Внутри обработчиков сначала проверяется сессия (`401` на невалидной cookie, `assertNoGetBody(req)` на всех `GET`/`HEAD` ручках), и только после аутентификации и проверки `mustChangePassword !== true` (`403 PASSWORD_CHANGE_REQUIRED`) декодируется JSON.
3. **Разделение `SELF` и `CITY`/`GLOBAL` авторизации:**
   - маршруты мастера (`/api/v1/technician/*`) защищаются `@UseGuards(StaffWebAuthGuard)` + `@RequireCapability('staff.self.*')`;
   - маршруты `CITY`/`GLOBAL` (`/api/v1/scheduling/*`, `/api/v1/technicians/:id/*`, `/api/v1/availability-requests*`) **не** используют `StaffWebAuthGuard`, а извлекают `sessionToken(req)` и вызывают `AuthorizationService.withScheduling(...)` (по образцу `GeographyController`).
4. **Закрытый фильтр ошибок `SchedulingProblemFilter`:** маппит доменные отказы в `application/problem+json` с закрытым словарём кодов (`UNAUTHORIZED` `401`, `FORBIDDEN` `403`, `PASSWORD_CHANGE_REQUIRED` `403`, `NOT_FOUND` `404`, `INVALID_REQUEST` `400`, `PRECONDITION_REQUIRED` `428`, `PRECONDITION_FAILED` `412`, `IDEMPOTENCY_KEY_REUSED` `409`, `SCHEDULE_CONFLICT` `409`, `MEMBERSHIP_REQUIRED` `409`, `VALIDATION_FAILED` `422`, `NOT_READY` `503`), обходя схлопывание в общий `REQUEST_REJECTED` глобального `ProblemFilter`.
5. **Заголовки мутаций:** требуются `Origin` / `X-CSRF-Token`, UUIDv4 `Idempotency-Key` (`400`) и `If-Match: "sched-v<int>"` (`428`/`412`), а `GET` и мутации версионных ресурсов возвращают `ETag: "sched-v<rowVersion>"`. Статические пути (`/technician/schedule`, `/technician/availability-requests`, `/technician/presence`) регистрируются в отдельном `TechnicianSelfScheduleController`, исключая перехват `:id`.

| Метод и путь (`/api/v1/...`) | Контур авторизации | Назначение и ключевые правила |
|---|---|---|
| *(порт для `PublicSiteController` `P08A`)* `POST /public/availability/search` | `F`-сессия (`FormSession` в `public-site`) | Вызывает `PUBLIC_AVAILABILITY_PORT` (`P08A` `J-01`); rate-limit через `form_throttle_buckets` (`HMAC-SHA256`); `Cache-Control: no-store` |
| `GET /scheduling/cities/:cityId/policy`<br>`PUT /scheduling/cities/:cityId/policy` | `schedule.read` / `schedule.manage` (`CITY`/`GLOBAL`) | Чтение и публикация новой версии `city_scheduling_policy_versions` (`publicAvailabilityMode`, сетка, буферы, `defaultMaxConcurrentAppointments`, `ackSlaMinutes`, часы `EVENING`/`NIGHT`) |
| `GET /scheduling/cities/:cityId/duration-estimates`<br>`PUT /scheduling/cities/:cityId/duration-estimates` | `schedule.read` / `schedule.manage` (`CITY`/`GLOBAL`) | Пакетное чтение и настройка ориентиров `estimated_duration_minutes` по категориям и симптомам (`D124`) |
| `GET /scheduling/skills`<br>`POST /scheduling/skills`<br>`PATCH /scheduling/skills/:skillId` | `schedule.read` / `schedule.manage` (`GLOBAL` на справочник, чтение в `CITY`/`GLOBAL`) | Справочник специальных навыков (`skills`) без удаления исторических кодов (только архивация `archived_at`) |
| `GET /technicians/:id/qualifications`<br>`PUT /technicians/:id/qualifications` | `schedule.read` / `schedule.manage` (`CITY`/`GLOBAL`) | Допуски мастера к категориям (`technician_categories`, включая `maxConcurrentOverride`) и навыкам (`technician_skills`) под `fixlevelup:technician:<id>` |
| `GET /technicians/:id/schedules`<br>`POST /technicians/:id/schedules`<br>`PATCH /technicians/:id/schedules/:scheduleId` | `schedule.read` / `schedule.manage` (`CITY`/`GLOBAL`) | Городские смены `work_schedules` (проверка активного `technician_city_memberships`, снимок `cityVersionId`/`timezone`, `endDayOffset`); возвращает `affectedAppointments` (после `P09B`) |
| `GET /technicians/:id/exceptions`<br>`POST /technicians/:id/exceptions`<br>`POST /technicians/:id/exceptions/:exceptionId/revoke` | `schedule.read` / `schedule.manage` (`GLOBAL` для `GLOBAL`-исключений, `CITY`/`GLOBAL` для `CITY`) | Плановые отпуска/больничные/блокировки `availability_exceptions` под `fixlevelup:technician:<id>` |
| `GET /scheduling/calendar` | `schedule.read` (`CITY`/`GLOBAL`) | Проекция календаря города на интервал `from..to` (`<= 31` дня): смены, исключения, `presence`, занятые интервалы (и обезличенные `BUSY_OTHER_CITY` блоки из других городов) |
| `GET /technician/schedule` | `staff.self.schedule.read` (`SELF`) | Личное расписание мастера (собственные смены, исключения и статус своих заявок на отгул) |
| `POST /technician/availability-requests`<br>`POST /technician/availability-requests/:id/cancel` | `staff.self.availability.request` (`SELF`) | Подача и отзыв собственной `PENDING`-заявки на отгул/отпуск |
| `GET /availability-requests`<br>`POST /availability-requests/:id/decision` | `schedule.read` / `schedule.manage` (`CITY`/`GLOBAL`) | Очередь запросов мастеров и атомарное `APPROVE` (с созданием `availability_exceptions`) или `REJECT` |
| `POST /technician/presence` | `staff.self.presence.manage` (`SELF`) | Запись фактического статуса `AVAILABLE` / `UNAVAILABLE` с причиной под `fixlevelup:technician:<selfId>` |

**Оживление метрики `freeTechnicians` на дашборде `P06` (без статического импорта `src/scheduling`):**
В `apps/api/src/requests/dashboard/` при наличии таблицы `foundation.work_schedules` (`to_regclass('foundation.work_schedules') IS NOT NULL`) метрика `freeTechnicians` вычисляется прямым SQL-запросом внутри `requests/dashboard` (без импорта `src/scheduling/**`, чтобы не нарушать граф компиляции `R`) на момент снимка `asOf` для запрошенного `cityId` как количество активных мастеров с действующим `technician_city_memberships`, находящихся внутри активной смены города на `asOf`, без пересекающихся исключений/`UNAVAILABLE`-presence и со свободной ёмкостью (на базах `S0..S3` и pre-`P09A` `P07` сохраняется `{ state: 'not_ready' }` без поломки регрессионных тестов `P06`/`P07`).

---

## 4. Граница композиций `R` и `T` и матрица тестов

### 4.1. Барьер композиции `R` (`AC-P0-1`) и согласование с релизом `P08B-03`

| Путь / модуль | Статус в `R` до `P08B-03` (`tsconfig.build.json` / `build-release.mjs`) | Поведение на гейте `P08B-03` (`R`) и в `T` (`t-main.ts`) |
|---|---|---|
| `apps/api/src/common/public-availability.ts` *(новый)* | **Включён в `R`** (чистый DI-токен `PUBLIC_AVAILABILITY_PORT` и интерфейсы DTO без зависимостей) | Позволяет `PublicSiteModule` (`P08A`/`P08B`) компилироваться без прямого импорта `src/scheduling` |
| `apps/api/src/scheduling/**` *(новый)* | **Исключён** (`"src/scheduling"` в `exclude`, `'scheduling'` в `prohibited`, а в `p05-release-composition.test.ts` добавлен в `EXCLUDED`, `EXCLUDED_DIRECTORIES` и списки запрещённых строковых маршрутов `/api/v1/scheduling`, `/api/v1/availability-requests` и символов `SchedulingController`, `TechnicianSelfScheduleController` на `:138-172`) | **В `T`:** монтируется целиком в `t-main.ts`. **На гейте `P08B-03` (`R`):** read-ядро расчёта слотов (`src/scheduling/{engine,public-availability}*`) допускается в `R` вместе с `PublicSiteModule` для работы сценария `6`, а staff-контроллеры расписания остаются в `T` до релизного гейта `P09`/`P14` |
| `apps/api/src/authz/*`, `roles/*`, `legacy-readiness.ts`, `p07-profile-catalog.ts` | **Включены** (без импорта `src/scheduling`) | **Включены** |
| `apps/web/app/crm/scheduling/**` *(новый)* | Закрыт `X-Robots-Tag: noindex, nofollow, noarchive` и серверной проверкой сессии `CRM` (`ADMIN`/`MANAGER`) | Доступен `ADMIN`/`MANAGER` с `schedule.read`/`schedule.manage` |

### 4.2. Обязательная матрица тестов `P09A` (`0 skipped`)

| Файл теста | Проверяемые инварианты |
|---|---|
| `apps/api/tests/p09a-migrations-db.test.ts` | Fresh install, upgrade поверх `046`, `pg_dump`/restore, `has_table_privilege = false` на всех **11 таблицах**, 3VL `CHECK`, запрет `DELETE`/`TRUNCATE`, `p09a_mutable_row_guard`, `work_schedules_membership_guard`, `p09_guard_role_grant` (отказ `TECHNICIAN` и смена `GLOBAL <-> CITY` у `ADMIN`), зелёные `probeP07Catalog()`, `settingsManagementReady()` и `catalogManagementReady()` на `S3`, `046` и `P09A` |
| `apps/api/tests/p09a-availability-engine.test.ts` | 8 факторов ТЗ `§7.2`, ночные смены `end_day_offset = 1`, весенний/осенний переходы DST, касающиеся границы `[t1, t2)` и `[t2, t3)`, `sweep-line` при `limit = 1` и `limit = 2`, кросс-городской UTC-конфликт мастера (`G01–G07`), каскад длительности `D124` (симптомы → категория → город), тарифы `Q10` (`NIGHT` перекрывает `EVENING`, `EXPRESS` суммируется) |
| `apps/api/tests/p09a-http-rbac.test.ts` | Оба режима `public_availability_mode` (`LIVE_CAPACITY` и `STANDARD_WINDOWS`, `isGuaranteed: false`, ноль `staffId`/ПДн), `401` до парсинга тела, `403 PASSWORD_CHANGE_REQUIRED`, `403` для `TECHNICIAN` на `/scheduling/*`, `404` для менеджера чужого города, идемпотентность `Idempotency-Key` и `412` по `If-Match`, гонка параллельных записей под `fixlevelup:technician:<id>` |
| `apps/api/tests/p09a-dashboard-free-techs.test.ts` | Точный расчёт `freeTechnicians` на снимке `asOf` в `P09A` и сохранение `'not_ready'` на pre-`P09A` схемах |
| `apps/web/tests/p09a-crm-scheduling.test.tsx` | SSR/RTL рендер экрана `/crm/scheduling` (переключатель `publicAvailabilityMode`, настройка ориентиров длительности, смен и исключений) + прохождение `staff-pwa-152fz.test.ts` |
