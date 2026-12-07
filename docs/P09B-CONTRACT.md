# P09B — инженерный контракт БД, блокировок и доменной машины состояний (`20261212000200_p09b_appointments_dispatch`)

**Редакция 1.6 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P09B` не начат; реализация в изолированной композиции `T`).** Контракт фиксирует аддитивную миграцию 9 таблиц визитов, мастерской, staff-фото и квитанций идемпотентности (плюс расширение `notification_attempts`), расширение RBAC и триггера `foundation.request_effect_guard()`, протокол транзакционных блокировок и правила in-place продвижения команд `WF-R2` в реестре `apps/api/src/requests/workflow/registry.ts`. HTTP-контракты, канальные карточки `P07`, 4-ступенчатый фильтр ПДн `D128`, гидратация `P06` и матрица тестов вынесены в [`P09B-API-CONTRACT.md`](P09B-API-CONTRACT.md).

**Связанные документы:** [План P09](P09-PLAN.md) · [Спецификация P09B](P09B-SPEC.md) · [API/Каналы/Доступ P09B](P09B-API-CONTRACT.md) · [Аудит P09](P09-AUDIT.md) · [Контракт P09A](P09A-CONTRACT.md) · [Контракт P09B-MPWA](P09B-MPWA-CONTRACT.md) · [DATABASE.md §7](DATABASE.md#7-state-machine-заявки)

---

## 0. Решения владельца и последовательность миграций

| ID / Источник | Инженерный инвариант | Раздел |
|---|---|---|
| **D124 / Q05** | Частичный уникальный индекс `<= 1` активного нетерминального визита на `request_id`; проверка глобальной ёмкости через `OccupiedIntervalsReader` (`appointment_reservations` с `released_at IS NULL`) | §1.1, §2.2 |
| **D125** | 3 реакции мастера (`TECH_ACK`, `TECH_TIME_PROPOSAL` в `appointment_change_requests`, `DECLINE` с обязательным `reason_code`), усечение `occupied_until` при раннем `FINISH`, событие `TECH_DELAY_EXTEND` с детекцией `VISIT_OVERRUN_CONFLICT` | §1.1, §2.3, §2.4 |
| **D126 / Q19** | Раздельные поля `arrival_window_start..end` и `planned_start..end` в `appointment_versions`; жёсткий инвариант `Depart` (`TECH_ACK` + `CONFIRM` текущей `plan_version_id`) | §1.1, §2.5 |
| **D127 / Q04, Q19** | Таблица `workshop_custody_records` + `request_staff_files` (`NONE \| PART_IN_WORKSHOP \| APPLIANCE_IN_WORKSHOP`, фото из `request_staff_files`/`request_files`/`request_client_files`), `PlanPartsReturn` с акторами `('S', 'T')` (прямое назначение мастером), `PlanPausedReturn` с актором `('S')` и `TECH_CALL_ASSIST` в `appointment_change_requests` | §1.1, §1.3, §3.1 |
| **D129 / Q10** | Неизменяемый снимок `tariff_context jsonb` в `appointment_versions` по плановому началу в `visit_timezone` | §1.1 |
| **D130** | Монотонный штамп миграции `20261212000200_p09b_appointments_dispatch` строго после `P09A` (`20261212000100`) и до `P08A-01` (`20261213000100`) | §1 |

---

## 1. Аддитивная миграция `20261212000200_p09b_appointments_dispatch`

Все составные внешние ключи опираются исключительно на подтверждённые уникальные индексы физических миграций `001..046` и `P09A`:
- `foundation.requests(id, city_id)` — индекс `requests_id_city_key` (`024:86`);
- `foundation.request_address_revisions(request_id, id)` — `request_address_revisions_request_id_id_key` (`022:212`);
- `foundation.request_command_receipts(event_id, request_id)` — `UNIQUE (event_id, request_id)` (`024:121`);
- `foundation.service_city_versions(city_id, id)` — `service_city_versions_city_id_key` (`010:134`);
- `foundation.service_area_versions(area_id, city_id, id)` — `service_area_versions_area_city_id_key` (`011:91`);
- `foundation.city_scheduling_policy_versions(city_id, id)` — `city_scheduling_policy_versions_city_id_key` (`P09A §1.1`).

### 1.1. DDL девяти таблиц диспетчеризации, визитов, мастерской и staff-фото + расширение `notification_attempts` (`foundation.*`)

```sql
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- 1. Стабильный агрегат визита (city-scoped, <= 1 активного визита на заявку)
CREATE TABLE foundation.appointments (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  city_id uuid NOT NULL,
  sequence_no integer NOT NULL,
  purpose varchar(24) NOT NULL,
  predecessor_appointment_id uuid,
  current_plan_version_id uuid,
  lifecycle_state varchar(24) NOT NULL DEFAULT 'SCHEDULED',
  finish_outcome varchar(24),
  has_overrun_conflict boolean NOT NULL DEFAULT false,
  ack_overdue_alerted_at timestamptz(6),
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointments_request_city_fkey
    FOREIGN KEY (request_id, city_id)
    REFERENCES foundation.requests(id, city_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointments_request_id_key UNIQUE (id, request_id),
  CONSTRAINT appointments_request_city_id_key UNIQUE (id, request_id, city_id),
  CONSTRAINT appointments_request_seq_key UNIQUE (request_id, sequence_no),
  CONSTRAINT appointments_sequence_check CHECK (sequence_no >= 1),
  CONSTRAINT appointments_purpose_check
    CHECK (purpose IN ('INITIAL', 'PARTS_RETURN', 'WORKSHOP_RETURN', 'PAUSED_RETURN', 'CONTINUATION')),
  CONSTRAINT appointments_predecessor_pair_check
    CHECK ((purpose = 'INITIAL' AND sequence_no = 1 AND predecessor_appointment_id IS NULL)
        OR (purpose <> 'INITIAL' AND sequence_no > 1 AND predecessor_appointment_id IS NOT NULL
            AND predecessor_appointment_id <> id)),
  CONSTRAINT appointments_predecessor_same_request_fkey
    FOREIGN KEY (predecessor_appointment_id, request_id)
    REFERENCES foundation.appointments(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointments_lifecycle_check
    CHECK (lifecycle_state IN (
      'SCHEDULED', 'EN_ROUTE', 'ARRIVED', 'STOP_REQUESTED', 'FINISHED', 'CANCELLED', 'DECLINED'
    )),
  CONSTRAINT appointments_finish_outcome_pair_check
    CHECK ((lifecycle_state = 'FINISHED' AND finish_outcome IS NOT NULL
            AND finish_outcome IN ('COMPLETED', 'WAITING_PARTS', 'WORKSHOP_PICKUP', 'PAUSED', 'STOPPED', 'NO_REPAIR'))
        OR (lifecycle_state <> 'FINISHED' AND finish_outcome IS NULL)),
  CONSTRAINT appointments_row_version_check CHECK (row_version >= 1)
);

-- Строго не более 1 активного нетерминального визита на заявку (Q05, D124)
CREATE UNIQUE INDEX appointments_one_active_per_request_key
  ON foundation.appointments (request_id)
  WHERE lifecycle_state IN ('SCHEDULED', 'EN_ROUTE', 'ARRIVED', 'STOP_REQUESTED');

-- 2. Неизменяемые версии плана визита (immutable snapshots)
CREATE TABLE foundation.appointment_versions (
  id uuid PRIMARY KEY,
  appointment_id uuid NOT NULL,
  request_id uuid NOT NULL,
  city_id uuid NOT NULL,
  version integer NOT NULL,
  supersedes_version_id uuid,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  address_revision_id uuid NOT NULL,
  city_version_id uuid NOT NULL,
  visit_timezone varchar(64) NOT NULL,
  service_area_id uuid,
  service_area_version_id uuid,
  scheduling_policy_version_id uuid NOT NULL,
  arrival_window_start timestamptz(6) NOT NULL,
  arrival_window_end timestamptz(6) NOT NULL,
  planned_start timestamptz(6) NOT NULL,
  planned_end timestamptz(6) NOT NULL,
  buffer_before_minutes integer NOT NULL,
  buffer_after_minutes integer NOT NULL,
  suggested_duration_minutes integer NOT NULL,
  tariff_context jsonb NOT NULL,
  created_event_id uuid NOT NULL,
  created_by_staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  reason varchar(500),
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointment_versions_appt_req_city_fkey
    FOREIGN KEY (appointment_id, request_id, city_id)
    REFERENCES foundation.appointments(id, request_id, city_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_appt_version_key UNIQUE (appointment_id, version),
  CONSTRAINT appointment_versions_appt_id_key UNIQUE (appointment_id, id),
  CONSTRAINT appointment_versions_id_req_key UNIQUE (id, request_id),
  CONSTRAINT appointment_versions_supersedes_fkey
    FOREIGN KEY (appointment_id, supersedes_version_id)
    REFERENCES foundation.appointment_versions(appointment_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_supersedes_pair_check
    CHECK ((version = 1 AND supersedes_version_id IS NULL)
        OR (version > 1 AND supersedes_version_id IS NOT NULL AND supersedes_version_id <> id)),
  CONSTRAINT appointment_versions_address_fkey
    FOREIGN KEY (request_id, address_revision_id)
    REFERENCES foundation.request_address_revisions(request_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_city_version_fkey
    FOREIGN KEY (city_id, city_version_id)
    REFERENCES foundation.service_city_versions(city_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_area_pair_check
    CHECK ((service_area_id IS NULL AND service_area_version_id IS NULL)
        OR (service_area_id IS NOT NULL AND service_area_version_id IS NOT NULL)),
  CONSTRAINT appointment_versions_area_version_fkey
    FOREIGN KEY (service_area_id, city_id, service_area_version_id)
    REFERENCES foundation.service_area_versions(area_id, city_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_policy_version_fkey
    FOREIGN KEY (city_id, scheduling_policy_version_id)
    REFERENCES foundation.city_scheduling_policy_versions(city_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_event_fkey
    FOREIGN KEY (created_event_id, request_id)
    REFERENCES foundation.request_command_receipts(event_id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_versions_window_check CHECK (arrival_window_end > arrival_window_start),
  CONSTRAINT appointment_versions_planned_check CHECK (planned_end > planned_start),
  CONSTRAINT appointment_versions_buffers_check
    CHECK (buffer_before_minutes BETWEEN 0 AND 240 AND buffer_after_minutes BETWEEN 0 AND 240),
  CONSTRAINT appointment_versions_suggested_dur_check
    CHECK (suggested_duration_minutes BETWEEN 15 AND 720),
  CONSTRAINT appointment_versions_tariff_json_check CHECK (jsonb_typeof(tariff_context) = 'object')
);

ALTER TABLE foundation.appointments
  ADD CONSTRAINT appointments_current_plan_version_fkey
  FOREIGN KEY (id, current_plan_version_id)
  REFERENCES foundation.appointment_versions(appointment_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- 3. Резервации времени мастера в UTC ([occupied_from, occupied_until) с поддержкой раннего освобождения и продления D125)
CREATE TABLE foundation.appointment_reservations (
  id uuid PRIMARY KEY,
  appointment_version_id uuid NOT NULL UNIQUE
    REFERENCES foundation.appointment_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  initial_occupied_from timestamptz(6) NOT NULL,
  initial_occupied_until timestamptz(6) NOT NULL,
  occupied_from timestamptz(6) NOT NULL,
  occupied_until timestamptz(6) NOT NULL,
  extension_minutes_total integer NOT NULL DEFAULT 0,
  released_at timestamptz(6),
  release_reason varchar(24),
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointment_reservations_initial_check CHECK (initial_occupied_until > initial_occupied_from),
  CONSTRAINT appointment_reservations_occupied_check CHECK (occupied_until > occupied_from),
  CONSTRAINT appointment_reservations_ext_check CHECK (extension_minutes_total BETWEEN 0 AND 480),
  CONSTRAINT appointment_reservations_release_pair_check
    CHECK ((released_at IS NULL AND release_reason IS NULL)
        OR (released_at IS NOT NULL AND release_reason IS NOT NULL
            AND release_reason IN ('SUPERSEDED', 'FINISHED_EARLY_OR_ON_TIME', 'CANCELLED', 'DECLINED', 'REVOKED', 'STOPPED')))
);
CREATE INDEX appointment_reservations_tech_active_idx
  ON foundation.appointment_reservations (technician_id, occupied_from, occupied_until)
  WHERE released_at IS NULL;

-- 4. Подтверждения времени со стороны клиента (привязаны строго к plan_version_id, D126)
CREATE TABLE foundation.appointment_confirmations (
  id uuid PRIMARY KEY,
  plan_version_id uuid NOT NULL,
  request_id uuid NOT NULL,
  decision varchar(16) NOT NULL,
  source_kind varchar(24) NOT NULL,
  channel_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  form_session_id uuid REFERENCES foundation.request_sessions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  recorded_by_staff_id uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  inbound_client_call boolean NOT NULL DEFAULT false,
  phone_call_note varchar(500),
  event_id uuid NOT NULL,
  occurred_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointment_confirmations_plan_req_fkey
    FOREIGN KEY (plan_version_id, request_id)
    REFERENCES foundation.appointment_versions(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_confirmations_event_fkey
    FOREIGN KEY (event_id, request_id)
    REFERENCES foundation.request_command_receipts(event_id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_confirmations_decision_check CHECK (decision IN ('CONFIRM')),
  CONSTRAINT appointment_confirmations_source_actor_check
    CHECK ((source_kind = 'CUSTOMER_CHANNEL' AND channel_endpoint_id IS NOT NULL AND form_session_id IS NULL
            AND recorded_by_staff_id IS NULL AND phone_call_note IS NULL AND inbound_client_call = false)
        OR (source_kind = 'CUSTOMER_WEB' AND form_session_id IS NOT NULL AND channel_endpoint_id IS NULL
            AND recorded_by_staff_id IS NULL AND phone_call_note IS NULL AND inbound_client_call = false)
        OR (source_kind = 'PHONE_MANAGER' AND recorded_by_staff_id IS NOT NULL AND channel_endpoint_id IS NULL
            AND form_session_id IS NULL AND phone_call_note IS NOT NULL
            AND phone_call_note ~ '[^[:space:]]' AND char_length(phone_call_note) <= 500)),
  CONSTRAINT appointment_confirmations_one_per_version_key UNIQUE (plan_version_id)
);

-- 5. Фактические события визита (TECH_ACK, DECLINE, DEPART, ARRIVE, START_DIAGNOSTICS, TECH_DELAY_EXTEND, STOP_ACK, FINISH)
CREATE TABLE foundation.appointment_events (
  id uuid PRIMARY KEY,
  appointment_id uuid NOT NULL,
  plan_version_id uuid NOT NULL,
  request_id uuid NOT NULL,
  event_kind varchar(32) NOT NULL,
  actor_staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  reason_code varchar(32),
  note varchar(500),
  delta_minutes integer,
  request_event_id uuid,
  occurred_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointment_events_appt_req_fkey
    FOREIGN KEY (appointment_id, request_id)
    REFERENCES foundation.appointments(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_events_plan_req_fkey
    FOREIGN KEY (plan_version_id, request_id)
    REFERENCES foundation.appointment_versions(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_events_req_event_fkey
    FOREIGN KEY (request_event_id, request_id)
    REFERENCES foundation.request_command_receipts(event_id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_events_kind_check
    CHECK (event_kind IN (
      'TECH_ACK', 'DECLINE', 'DEPART', 'ARRIVE', 'START_DIAGNOSTICS', 'TECH_DELAY_EXTEND', 'STOP_ACK', 'FINISH'
    )),
  CONSTRAINT appointment_events_delay_pair_check
    CHECK ((event_kind = 'TECH_DELAY_EXTEND' AND delta_minutes IS NOT NULL
            AND delta_minutes IN (30, 60, 120) AND reason_code IS NOT NULL)
        OR (event_kind <> 'TECH_DELAY_EXTEND' AND delta_minutes IS NULL)),
  CONSTRAINT appointment_events_decline_reason_check
    CHECK (event_kind <> 'DECLINE' OR (reason_code IS NOT NULL AND reason_code IN (
      'SCHEDULE_OVERLOAD', 'MISSING_PARTS_OR_TOOLS', 'OUT_OF_SKILL_SCOPE', 'PERSONAL_EMERGENCY', 'OTHER'
    )))
);
CREATE UNIQUE INDEX appointment_events_tech_ack_per_version_key
  ON foundation.appointment_events (plan_version_id) WHERE event_kind = 'TECH_ACK';

-- 6. Запросы изменения визита (клиентский перенос с обязательной датой/окном, STOP, предложение времени мастером D125 и просьба звонка D127)
CREATE TABLE foundation.appointment_change_requests (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  appointment_id uuid NOT NULL,
  plan_version_id uuid NOT NULL,
  initiator_kind varchar(16) NOT NULL,
  kind varchar(32) NOT NULL,
  preferred_window_start timestamptz(6),
  preferred_window_end timestamptz(6),
  prefer_pause boolean NOT NULL DEFAULT false,
  reason_code varchar(32),
  note varchar(500),
  actor_channel_endpoint_id uuid REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  actor_form_session_id uuid REFERENCES foundation.request_sessions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  actor_staff_id uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  resolved_by_staff_id uuid REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  resolved_at timestamptz(6),
  resolution_note varchar(500),
  row_version integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT appointment_change_requests_appt_req_fkey
    FOREIGN KEY (appointment_id, request_id)
    REFERENCES foundation.appointments(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_change_requests_plan_req_fkey
    FOREIGN KEY (plan_version_id, request_id)
    REFERENCES foundation.appointment_versions(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT appointment_change_requests_kind_initiator_check
    CHECK ((initiator_kind = 'CUSTOMER' AND kind IN ('RESCHEDULE', 'STOP') AND actor_staff_id IS NULL
            AND (actor_channel_endpoint_id IS NOT NULL) <> (actor_form_session_id IS NOT NULL))
        OR (initiator_kind = 'MANAGER' AND kind = 'STOP' AND actor_staff_id IS NOT NULL
            AND actor_channel_endpoint_id IS NULL AND actor_form_session_id IS NULL)
        OR (initiator_kind = 'TECHNICIAN' AND kind IN ('TECH_TIME_PROPOSAL', 'TECH_CALL_ASSIST')
            AND actor_staff_id IS NOT NULL AND actor_channel_endpoint_id IS NULL AND actor_form_session_id IS NULL)),
  -- Клиент при RESCHEDULE и мастер при TECH_TIME_PROPOSAL обязаны указать новое окно (либо явную паузу для клиента, D125/D127)
  CONSTRAINT appointment_change_requests_window_requirement_check
    CHECK ((kind = 'RESCHEDULE' AND (
              (prefer_pause = false AND preferred_window_start IS NOT NULL AND preferred_window_end IS NOT NULL
               AND preferred_window_end > preferred_window_start)
           OR (prefer_pause = true AND preferred_window_start IS NULL AND preferred_window_end IS NULL)))
        OR (kind = 'TECH_TIME_PROPOSAL' AND prefer_pause = false
            AND preferred_window_start IS NOT NULL AND preferred_window_end IS NOT NULL
            AND preferred_window_end > preferred_window_start AND reason_code IS NOT NULL)
        OR (kind = 'TECH_CALL_ASSIST' AND prefer_pause = false
            AND ((preferred_window_start IS NULL AND preferred_window_end IS NULL)
              OR (preferred_window_start IS NOT NULL AND preferred_window_end IS NOT NULL
                  AND preferred_window_end > preferred_window_start)))
        OR (kind = 'STOP' AND prefer_pause = false AND preferred_window_start IS NULL AND preferred_window_end IS NULL)),
  CONSTRAINT appointment_change_requests_status_check
    CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'RESOLVED', 'SUPERSEDED')),
  CONSTRAINT appointment_change_requests_resolution_pair_check
    CHECK ((status IN ('PENDING', 'SUPERSEDED') AND resolved_by_staff_id IS NULL AND resolved_at IS NULL)
        OR (status IN ('ACCEPTED', 'REJECTED', 'RESOLVED') AND resolved_by_staff_id IS NOT NULL AND resolved_at IS NOT NULL)),
  CONSTRAINT appointment_change_requests_row_version_check CHECK (row_version >= 1)
);
CREATE INDEX appointment_change_requests_pending_idx
  ON foundation.appointment_change_requests (status, kind, created_at) WHERE status = 'PENDING';

-- 7. Электронные сохранные записи ожидания детали / забора узла или техники в мастерскую (D127)
CREATE TABLE foundation.workshop_custody_records (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  event_id uuid NOT NULL,
  custody_mode varchar(32) NOT NULL,
  responsible_technician_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  item_description varchar(1000) NOT NULL,
  estimated_ready_date date,
  photo_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  state varchar(24) NOT NULL DEFAULT 'IN_CUSTODY',
  ready_marked_at timestamptz(6),
  returned_appointment_id uuid,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT workshop_custody_records_appt_req_fkey
    FOREIGN KEY (appointment_id, request_id)
    REFERENCES foundation.appointments(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT workshop_custody_records_event_fkey
    FOREIGN KEY (event_id, request_id)
    REFERENCES foundation.request_command_receipts(event_id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT workshop_custody_records_return_appt_fkey
    FOREIGN KEY (returned_appointment_id, request_id)
    REFERENCES foundation.appointments(id, request_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT workshop_custody_records_mode_check
    CHECK (custody_mode IN ('NONE', 'PART_IN_WORKSHOP', 'APPLIANCE_IN_WORKSHOP')),
  CONSTRAINT workshop_custody_records_workshop_fields_check
    CHECK ((custody_mode = 'NONE' AND item_description ~ '[^[:space:]]' AND jsonb_typeof(photo_refs) = 'array')
        OR (custody_mode IN ('PART_IN_WORKSHOP', 'APPLIANCE_IN_WORKSHOP')
            AND estimated_ready_date IS NOT NULL
            AND item_description ~ '[^[:space:]]' AND char_length(item_description) BETWEEN 3 AND 1000
            AND jsonb_typeof(photo_refs) = 'array' AND jsonb_array_length(photo_refs) BETWEEN 1 AND 16)),
  CONSTRAINT workshop_custody_records_state_check
    CHECK (state IN ('IN_CUSTODY', 'READY_FOR_RETURN', 'RETURN_SCHEDULED', 'RETURNED', 'CANCELLED')),
  CONSTRAINT workshop_custody_records_state_pair_check
    CHECK ((state IN ('IN_CUSTODY', 'CANCELLED') AND returned_appointment_id IS NULL)
        OR (state = 'READY_FOR_RETURN' AND ready_marked_at IS NOT NULL AND returned_appointment_id IS NULL)
        OR (state IN ('RETURN_SCHEDULED', 'RETURNED') AND returned_appointment_id IS NOT NULL))
);

-- 8. Квитанции идемпотентности локальных мутаций визита (extend, propose-time, request-manager-call)
CREATE TABLE foundation.dispatch_command_receipts (
  id uuid PRIMARY KEY,
  principal varchar(160) NOT NULL,
  operation varchar(64) NOT NULL,
  idempotency_key uuid NOT NULL,
  payload_sha256 char(64) NOT NULL,
  response_status smallint NOT NULL,
  response_body jsonb NOT NULL,
  audit_id uuid NOT NULL UNIQUE REFERENCES foundation.audit_logs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT dispatch_command_receipts_idem_key UNIQUE (principal, operation, idempotency_key),
  CONSTRAINT dispatch_command_receipts_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$')
);

-- 9. Очищенные от EXIF вложения сотрудников/мастеров по заявке (фото узлов при заборе в мастерскую D127 без привязки к F-сессии 014/024)
CREATE TABLE foundation.request_staff_files (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  city_id uuid NOT NULL,
  uploaded_by_staff_id uuid NOT NULL REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  purpose varchar(24) NOT NULL,
  storage_object_key varchar(256) NOT NULL UNIQUE,
  mime_type varchar(32) NOT NULL,
  byte_length integer NOT NULL,
  sha256_hex char(64) NOT NULL,
  width_px integer NOT NULL,
  height_px integer NOT NULL,
  delete_state varchar(16) NOT NULL DEFAULT 'OPEN',
  access_epoch integer NOT NULL DEFAULT 1,
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  deleted_at timestamptz(6),
  CONSTRAINT request_staff_files_req_city_fkey
    FOREIGN KEY (request_id, city_id)
    REFERENCES foundation.requests(id, city_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT request_staff_files_purpose_check CHECK (purpose IN ('WORKSHOP_CUSTODY', 'DIAGNOSTICS')),
  CONSTRAINT request_staff_files_mime_check CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT request_staff_files_bytes_check CHECK (byte_length BETWEEN 1 AND 10485760),
  CONSTRAINT request_staff_files_dims_check CHECK (width_px BETWEEN 1 AND 16384 AND height_px BETWEEN 1 AND 16384),
  CONSTRAINT request_staff_files_sha_check CHECK (sha256_hex ~ '^[0-9a-f]{64}$'),
  CONSTRAINT request_staff_files_key_check CHECK (storage_object_key ~ '^[a-z0-9/_.-]{8,256}$'),
  CONSTRAINT request_staff_files_delete_pair_check
    CHECK ((delete_state = 'OPEN' AND deleted_at IS NULL AND access_epoch = 1)
        OR (delete_state = 'DELETED' AND deleted_at IS NOT NULL AND access_epoch >= 2))
);
CREATE INDEX request_staff_files_request_open_idx
  ON foundation.request_staff_files (request_id, created_at) WHERE delete_state = 'OPEN';

-- Расширение допустимых кодов purpose (<= 24 симв.) в foundation.notification_attempts (038:69-92) и триггере notification_attempts_guard (038:190)
ALTER TABLE foundation.notification_attempts
  DROP CONSTRAINT notification_attempts_purpose_check,
  DROP CONSTRAINT notification_attempts_request_check;

ALTER TABLE foundation.notification_attempts
  ADD CONSTRAINT notification_attempts_purpose_check CHECK (purpose IN (
    'REQUEST_ACCEPTED', 'STATUS_CHANGED', 'STAFF_MESSAGE', 'INQUIRY_REPLY', 'REMOVED_FROM_GROUP',
    'APPT_SCHEDULED', 'APPT_RESCHEDULED', 'APPT_CANCELLED', 'APPT_STOP_REQUESTED', 'WORKSHOP_RECEIPT'
  )),
  ADD CONSTRAINT notification_attempts_request_check CHECK (
    (purpose IN (
      'REQUEST_ACCEPTED', 'STATUS_CHANGED',
      'APPT_SCHEDULED', 'APPT_RESCHEDULED', 'APPT_CANCELLED', 'APPT_STOP_REQUESTED', 'WORKSHOP_RECEIPT'
    ) AND request_id IS NOT NULL AND request_version IS NOT NULL AND client_status IS NOT NULL)
    OR (purpose = 'STAFF_MESSAGE' AND request_id IS NOT NULL AND request_version IS NULL AND client_status IS NULL)
    OR (purpose IN ('INQUIRY_REPLY', 'REMOVED_FROM_GROUP')
        AND request_id IS NULL AND request_version IS NULL AND client_status IS NULL)
  );
```

### 1.2. Права RBAC (`dispatch.manage`, `staff.self.appointments.act`) и триггеры защиты

- Добавляются записи в `foundation.permissions`:
  - `('dispatch.manage', 'dispatch', 'Подбор кандидатов, назначение, перенос, снятие и координация визитов', false, true)`
  - `('staff.self.appointments.act', 'staff', 'Действия мастера по собственным назначенным визитам', false, true)`
- Ограничение `role_permissions_scope_check` и функция `foundation.p09_guard_role_grant()` (`CREATE OR REPLACE FUNCTION`, где модуль проверяется через `p.module = split_part(p.code, '.', 1)`) расширяются кодом `'dispatch.manage'` (`scope_type IN ('CITY', 'GLOBAL')` для `SYSTEM ADMIN`, `'CITY'` для `MANAGER` и `CUSTOM`, строгий отказ `23514` для `TECHNICIAN`). В миграции `'dispatch.manage'` выдаётся `SYSTEM ADMIN` (`'GLOBAL'`) и `SYSTEM MANAGER` (`'CITY'`), а `staff.self.appointments.act` выдаётся с `scope_type = 'SELF'` системным ролям `'TECHNICIAN'`, `'MANAGER'`, `'ADMIN'`.
- Синхронно обновляются [`apps/api/src/authz/capability.ts`](../apps/api/src/authz/capability.ts) (`P09_DISPATCH_SCOPE_CONTRACT` + `staff.self.appointments.act` в `PERMISSION_CONTRACT`), [`apps/api/src/authz/authorization.service.ts`](../apps/api/src/authz/authorization.service.ts) (`withDispatch(...)`), [`apps/api/src/roles/role-policy.ts`](../apps/api/src/roles/role-policy.ts), [`apps/api/src/roles/roles.service.ts`](../apps/api/src/roles/roles.service.ts) и [`apps/web/app/crm/access/{api,workspace}.ts`](../apps/web/app/crm/access/workspace.ts) (включая массив `SELF` на `workspace.ts:84`).
- Триггеры `BEFORE DELETE` и `BEFORE TRUNCATE` (`p09b_no_delete_or_truncate_guard`) запрещают удаление во всех **9 таблицах**, а `BEFORE UPDATE` запрещает мутацию append-only таблиц `appointment_versions`, `appointment_confirmations`, `appointment_events`, `dispatch_command_receipts`.
- Триггер `foundation.notification_attempts_guard()` (`038:190`, `CREATE OR REPLACE FUNCTION`) расширяет ветку `NEW.attempt_kind = 'RESERVE'` кодами `'APPT_SCHEDULED'`, `'APPT_RESCHEDULED'`, `'APPT_CANCELLED'`, `'APPT_STOP_REQUESTED'`, `'WORKSHOP_RECEIPT'`, сохраняя штатный failover резервного канала уведомлений.
- Триггер `foundation.p09b_mutable_row_guard()` (`BEFORE UPDATE` на 5 изменяемых таблицах) выполняет **явное ветвление `CASE TG_TABLE_NAME`** (без обращения к несуществующим колонкам `NEW`/`OLD`):
  - `appointments`: неизменяемы `id`, `request_id`, `city_id`, `sequence_no`, `purpose`, `predecessor_appointment_id`, `created_at`; запрещён выход из терминальных `'FINISHED'`, `'CANCELLED'`, `'DECLINED'`; выставляется `NEW.updated_at := statement_timestamp()`; проверяется `NEW.row_version = OLD.row_version + 1`;
  - `appointment_reservations`: неизменяемы `id`, `appointment_version_id`, `technician_id`, `initial_occupied_from`, `initial_occupied_until`, `occupied_from`; запрещён сброс `OLD.released_at IS NOT NULL` в `NULL`; выставляется `NEW.updated_at := statement_timestamp()` (нет `row_version`);
  - `appointment_change_requests`: неизменяемы все колонки, кроме `status`, `resolved_by_staff_id`, `resolved_at`, `resolution_note`, `row_version`; переходы разрешены только из `OLD.status = 'PENDING'`; проверяется `NEW.row_version = OLD.row_version + 1` (нет `updated_at`);
  - `workshop_custody_records`: неизменяемы `id`, `request_id`, `appointment_id`, `event_id`, `custody_mode`, `responsible_technician_id`, `item_description`, `estimated_ready_date`, `photo_refs`, `created_at`; запрещён выход из `'RETURNED'` / `'CANCELLED'`; выставляется `NEW.updated_at := statement_timestamp()` (нет `row_version`);
  - `request_staff_files`: неизменяемы все колонки, кроме `delete_state`, `access_epoch`, `deleted_at`; разрешён только односторонний переход `'OPEN' -> 'DELETED'` с `NEW.access_epoch = OLD.access_epoch + 1`.
- Отложенный `CONSTRAINT TRIGGER appointments_plan_present_guard AFTER INSERT OR UPDATE ON foundation.appointments DEFERRABLE INITIALLY DEFERRED` на `COMMIT` выполняет **актуальное перечтение строки таблицы** (`IF NOT EXISTS (SELECT 1 FROM foundation.appointments a WHERE a.id = NEW.id AND a.current_plan_version_id IS NOT NULL) THEN RAISE EXCEPTION ...`, по образцу `024:569` `request_aggregate_guard`, так как аргумент `NEW` триггера `AFTER INSERT` хранит до-`UPDATE` снимок с `NULL`).
- Триггер `foundation.workshop_custody_records_guard()` (`BEFORE INSERT` — так как `photo_refs` неизменяем на `UPDATE`, поэтому последующее удаление/открепление вложения клиентом никогда не блокирует переходы `READY_FOR_RETURN` / `RETURNED`) проверяет для каждого элемента `elem` в `NEW.photo_refs`: `jsonb_typeof(elem) = 'string'` и соответствие UUID-формату до приведения `(elem #>> '{}')::uuid`, а также принадлежность к открытому вложению этой же заявки `NEW.request_id` в одной из трёх таблиц: `foundation.request_staff_files` (`delete_state = 'OPEN' AND access_epoch = 1`), `foundation.request_files` (не в `request_file_client_detachments`, `file_privacy_controls.delete_state = 'OPEN' AND access_epoch = 1`) либо `foundation.request_client_files` (`state = 'LIVE'`, `client_file_privacy_controls.delete_state = 'OPEN' AND access_epoch = 1`).
- Триггер `foundation.appointment_confirmations_phone_guard()` для `source_kind = 'PHONE_MANAGER'` проверяет отсутствие у заявки запрета `foundation.request_call_policies.mode = 'DO_NOT_CALL'` при `NEW.inbound_client_call = false` (разрешая запись только при входящем звонке самого клиента `inbound_client_call = true`).

### 1.3. Эволюция `foundation.request_effect_guard()` без регрессии `035` и `044`

Деферред-триггер `foundation.request_effect_guard()` на `foundation.request_events` (`035:885-1263` + `044:740-761`) обновляется через `CREATE OR REPLACE FUNCTION` с соблюдением пяти жёстких правил:
1. **100% сохранение `foundation.p07_is_isolated_binding_lineage(...)` (`044:708-758`)** во всех трёх ветках `ISOLATED` (`CreateRepair`, `CompleteChannelLink`, `BindPhoneRequestEndpoint`).
2. **Расширение допустимых списков `(actor_type, command)`:**
   - для `'STAFF'` добавляются команды `P09B`: `'Assign'`, `'Acknowledge'`, `'ConfirmAppointment'`, `'Reschedule'`, `'Reassign'`, `'Revoke'`, `'Decline'`, `'Depart'`, `'Arrive'`, `'StartDiagnostics'`, `'WaitParts'`, `'PlanPartsReturn'`, `'ReturnVisitAcknowledge'`, `'ReturnVisitConfirm'`, `'ReturnVisitDepart'`, `'ReturnVisitArrive'`, `'ReturnVisitReschedule'`, `'ReturnVisitReassign'`, `'ReturnVisitRevoke'`, `'ReturnVisitDecline'`, `'CancelAppointment'`, `'RequestStop'`, `'ConfirmStop'`, `'PauseForReschedule'`, `'PlanPausedReturn'`;
   - для `'C'` и `'F'` добавляются клиентские команды визита: `'ConfirmAppointment'`, `'ReturnVisitConfirm'`, `'RequestReschedule'`, `'CancelAppointment'`, `'RequestStop'` (плюс `'CancelRequest'` — уже есть у `'F'` в `035:905` и добавляется к `'C'` для довыездной отмены заявки).
3. **Проверка владения `'F'`-сессии (`035:958-966`):** блок `IF NEW.actor_type = 'F' AND NEW.command IN (...)` расширяется на `'ConfirmAppointment'`, `'ReturnVisitConfirm'`, `'RequestReschedule'`, `'CancelAppointment'`, `'RequestStop'` (наряду с `'WithdrawPhonePermission'` и `'CancelRequest'`), требуя совпадения с исходной `foundation.request_session_submits`.
4. **Точное SQL-правило авторизации `'C'` на follow-up командах (`035:967-975`, `036:23,158`):** проверка прямого совпадения `request_channel_origins.endpoint_id = NEW.actor_channel_endpoint_id AND o.provider = c.provider` ограничивается `NEW.command IN ('CreateRepair', 'BindPhoneRequestEndpoint')`. Для последующих команд визита (`ConfirmAppointment`, `ReturnVisitConfirm`, `RequestReschedule`, `CancelAppointment`, `RequestStop`, `CancelRequest`) проверяется по `o` из `foundation.request_channel_origins` (`o.request_id = NEW.request_id`):
   - `channel_endpoints.state = 'ACTIVE'` и `channel_connections.state = 'ACTIVE'` для `NEW.actor_channel_endpoint_id`;
   - действующее согласие `c.id = o.consent_id AND c.purpose = 'REQUEST_PROCESSING' AND c.action = 'GIVEN'` без `supersedes_id` и без записи `'CONSENT'` в `foundation.restore_unresolved_scopes`;
   - активная привязка `eb` в `foundation.endpoint_bindings` (`eb.endpoint_id = NEW.actor_channel_endpoint_id AND eb.state = 'ACTIVE'`, без записи `'BINDING'` в `restore_unresolved_scopes`), где: (1) при `eb.endpoint_id <> o.endpoint_id` обязательно `eb.cross_channel_mode = 'ALLOWED'`; (2) при совпадении `eb.endpoint_id = o.endpoint_id` выполняется **`(eb.identity_id = o.identity_id OR eb.id = o.binding_id OR foundation.p07_is_isolated_binding_lineage(o.binding_id, eb.id, o.endpoint_id, o.identity_id))`** (по [`authorize.ts:716-721`](../apps/api/src/history/access/authorize.ts#L716-L721), чтобы владелец, выполнивший смену номера Г3 через `foundation.identity_number_changes` `033:128-137` с новой активной привязкой `eb.id` той же `o.identity_id` на том же endpoint, не терял доступ к командам своего визита); (3) при различных endpoints `eb.identity_id` либо равна `o.identity_id`, либо обе `identity_id` состоят в одной активной группе **`foundation.history_group_memberships`** (`left_at IS NULL`, без `'MEMBERSHIP'`/`'SETTINGS'` в `restore_unresolved_scopes`) при `LEFT JOIN foundation.identity_visibility_settings ivs ON ivs.identity_id = o.identity_id` с **`COALESCE(ivs.manage_allowed, true) = true`** (по [`authorize.ts:315-329`](../apps/api/src/history/access/authorize.ts#L315-L329), без требования `o.provider = c.provider` для сценариев `X01`, `X02`, `X08`).
5. **Совместимость `outbox_events` (`035:918-921`) и уникальность `outbox_events.event_id` (`001:28`):** основная квитанция `receipt.outbox_id` продолжает ссылаться на событие `'REQUEST_EFFECT_RECORDED'` с `event_id = NEW.id`, а дополнительные строки `STAFF_NOTIFICATION_DISPATCH` и клиентских уведомлений вставляются в `outbox_events` со **своими независимыми `event_id = gen_random_uuid()`** (исключая коллизию `23505` по уникальному индексу `outbox_events_event_id_key`).

### 1.4. Поколоночные `GRANT` на все 9 таблиц и обновление пинов

- `REVOKE ALL ON TABLE <9 таблиц P09B> FROM PUBLIC, fixlevelup_runtime;` и `REVOKE ALL ON FUNCTION ... FROM PUBLIC, fixlevelup_runtime;`. Выдаются **строго поколоночные** привилегии (`has_table_privilege = false`, без серверных `created_at`/`updated_at`/`occurred_at` в `GRANT INSERT`/`UPDATE`):
  - `appointments`: `SELECT` все колонки; `INSERT (id, request_id, city_id, sequence_no, purpose, predecessor_appointment_id, current_plan_version_id, lifecycle_state, finish_outcome, has_overrun_conflict, ack_overdue_alerted_at, row_version)`; `UPDATE (current_plan_version_id, lifecycle_state, finish_outcome, has_overrun_conflict, ack_overdue_alerted_at, row_version)`;
  - `appointment_versions`, `appointment_confirmations`, `appointment_events`, `dispatch_command_receipts`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at` / `occurred_at` (без `UPDATE`);
  - `appointment_reservations`: `SELECT` все колонки; `INSERT` все колонки, кроме `updated_at`; `UPDATE (occupied_until, extension_minutes_total, released_at, release_reason)`;
  - `appointment_change_requests`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at`; `UPDATE (status, resolved_by_staff_id, resolved_at, resolution_note, row_version)`;
  - `workshop_custody_records`: `SELECT` все колонки; `INSERT` все колонки, кроме `created_at`, `updated_at`; `UPDATE (state, ready_marked_at, returned_appointment_id)`;
  - `request_staff_files`: `SELECT` все колонки; `INSERT (id, request_id, city_id, uploaded_by_staff_id, purpose, storage_object_key, mime_type, byte_length, sha256_hex, width_px, height_px, delete_state, access_epoch)`; `UPDATE (delete_state, access_epoch, deleted_at)`.
- В [`prisma/schema.prisma`](../prisma/schema.prisma) добавляются **9 новых моделей** (`Appointment`, `AppointmentVersion`, `AppointmentReservation`, `AppointmentConfirmation`, `AppointmentEvent`, `AppointmentChangeRequest`, `WorkshopCustodyRecord`, `DispatchCommandReceipt`, `RequestStaffFile`) и обратные relation-поля на `Staff`, `Request`, `AuditLog`, `ServiceCity`, `ServiceCityVersion`, `ServiceAreaVersion`, `RequestAddressRevision`, `RequestCommandReceipt`, `RequestSession`, `ChannelEndpoint` и `CitySchedulingPolicyVersion`.
- В [`p07-profile-catalog.ts`](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) добавляются `P09B_TABLES` (**9 таблиц**), `P09B_FUNCTIONS`, `P09B_CATALOG_CODES`, продвигаются `P07_HEAD`, `P07_MIGRATIONS`, `P07_HISTORY_MANIFEST_DIGEST` и `P07_PINS` (`metadata` и `enforcement`, учитывая пересчёт `request_effect_guard`, `notification_attempts` / `notification_attempts_guard` и входящие FK на `fk_tables`), а `probeP07Catalog()` расширяется веткой поколения `P09A` (`absentP09bArtifactsSql()`) → голова `P09B`.
- В [`legacy-readiness.ts`](../apps/api/src/infrastructure/database/legacy-readiness.ts) добавляется `absentP09bArtifactsSql()` (включаемый в `absentArtifactsSql()` и во все исторические ветки `043..046` и `P09A`), в `settingsManagementReady()` добавляется `P07_P09B_SETTINGS_PIN` с сохранением допуска `P07_P09A_SETTINGS_PIN` при `absentP09bArtifactsSql()` (и `S3_SETTINGS_PIN` при `absentP09aArtifactsSql() && absentP09bArtifactsSql()`), а в `catalogManagementReady()` обновляются `P07_CATALOG_PIN` и `P07_P09A_CATALOG_PIN`.
- Синхронно обновляются контуры авторизации и редактора ролей ([`capability.ts`](../apps/api/src/authz/capability.ts): `staff.self.appointments.act` в `PERMISSION_CONTRACT` `'SELF'` и `dispatch.manage` в `P09_DISPATCH_SCOPE_CONTRACT` `['CITY', 'GLOBAL']`; [`authorization.service.ts`](../apps/api/src/authz/authorization.service.ts): `withDispatch(...)`; [`role-policy.ts`](../apps/api/src/roles/role-policy.ts), [`roles.service.ts`](../apps/api/src/roles/roles.service.ts) и [`apps/web/app/crm/access/{api,workspace}.ts`](../apps/web/app/crm/access/workspace.ts)), а также [`infra/p0305-browser-smoke/{launch,inventory-check}.mjs`](../infra/p0305-browser-smoke/inventory-check.mjs), [`apps/api/tests/auth-db-fixture.ts`](../apps/api/tests/auth-db-fixture.ts) и все DB-тесты с пинами на `P07_HEAD` / `P07_MIGRATIONS` / `P07_CATALOG_PIN` / `continueChain()` (`p04-ext-columns-db.test.ts`, `p04-ext-migrations-db.test.ts`, `p07-044-migrations-db.test.ts`, `p07-06-migrations-db.test.ts`, `p07-profile-db.test.ts`, `p07-store-migrations-db.test.ts`, `p07-store-t-entry.test.ts`, `p07-store-upgrade-db.test.ts`, `p07-upgrade-db.test.ts`, `staff-pwa-migrations-db.test.ts`, `p09a-migrations-db.test.ts`).

---

## 2. Доменные алгоритмы блокировок, конкурентности и проверок

### 2.1. Единый порядок блокировок при назначении и переносе (`Lock DAG`)

Каждая доменная транзакция `P09B` захватывает ресурсы строго в следующем порядке:
1. `lockAccessPolicy(client, 'read')` (`fixlevelup:admin-invariant` shared lock) и проверка активного `principal`;
2. Глобальные транзакционные блокировки мастеров `pg_advisory_xact_lock(hashtextextended('fixlevelup:technician:' || tech_id::text, 0))` в **лексикографическом порядке UUID**:
   - при `Assign` — выбранного `technicianId`;
   - при `Reassign` — отсортированной пары `[oldTechnicianId, newTechnicianId]` (исключая дедлок при встречном обмене мастерами между двумя менеджерами!);
3. Блокировка строки `SELECT ... FROM foundation.requests WHERE id = $1 FOR UPDATE` (проверка `If-Match` / `row_version` и допустимости перехода `WF-R2`) и активной строки `foundation.appointments WHERE request_id = $1 ... FOR UPDATE`;
4. Повторная проверка всех 8 факторов `P09A` (включая `OccupiedIntervalsReader` по `foundation.appointment_reservations WHERE technician_id = $1 AND released_at IS NULL` с исключением заменяемой резервации текущего визита при `Reschedule`);
5. Запись версий/резерваций, инкремент `requests.row_version`, запись `request_events` + `request_command_receipts` + `audit_logs` + `outbox_events`, финальная перепроверка `assertProofCurrent` перед `COMMIT` (`SET LOCAL synchronous_commit = on`).

### 2.2. Идемпотентность, сброс подтверждений и `APPOINTMENT_VERSION_STALE`

- При `Reschedule` / `Reassign` до `Depart` (`lifecycle_state = 'SCHEDULED'`):
  - создаётся `appointment_versions` с `version = prev.version + 1` и `supersedes_version_id = prev.id`;
  - старая `appointment_reservations` получает `released_at = statement_timestamp(), release_reason = 'SUPERSEDED'`, создаётся новая активная резервация (если проверка 8 факторов не прошла — вся транзакция откатывается и **прежняя бронь остаётся нетронутой**);
  - любые открытые `PENDING`-строки `appointment_change_requests` прошлой версии помечаются `SUPERSEDED`;
  - прежние записи `TECH_ACK` и `CONFIRM` остаются привязанными к старому `plan_version_id`, поэтому для нового `current_plan_version_id` оба флага снова равны `PENDING`, а нажатие старой кнопки в мессенджере/PWA возвращает `409 APPOINTMENT_VERSION_STALE`.

### 2.3. Усечение резервации при раннем завершении и `ExtendActiveVisit` (`D125`)

- При переходе визита в `FINISHED` (`WaitParts`, `PauseForReschedule`, `ConfirmStop`, а в `P12` — `SubmitReport`):
  - активная `appointment_reservations` обновляется: `occupied_until = GREATEST(occupied_from + interval '1 minute', LEAST(occupied_until, statement_timestamp() + make_interval(mins => actual_buffer_after_mins)))`, `released_at = statement_timestamp()`, `release_reason = 'FINISHED_EARLY_OR_ON_TIME'` (либо `'STOPPED'`). Мастер мгновенно свободен для `sweep-line` с текущего момента!
- При `ExtendActiveVisit` (`deltaMinutes IN (30, 60, 120)`):
  - под `fixlevelup:technician:<selfId>` обновляется `occupied_until = occupied_until + make_interval(mins => deltaMinutes)` и `extension_minutes_total`;
  - проверяется наличие других активных `appointment_reservations` этого мастера, где `other.occupied_from < new_occupied_until` (или `other_plan.arrival_window_end < new_occupied_until + travel_buffer`); при обнаружении выставляется `has_overrun_conflict = true` и в `outbox_events` пишется веерное уведомление менеджерам города (`VISIT_OVERRUN_CONFLICT`).

### 2.4. Инвариант `Depart` (`D126`)

Перед выполнением `Depart` / `ReturnVisitDepart` сервер внутри транзакции под блокировкой визита проверяет:
1. `appointments.lifecycle_state === 'SCHEDULED'`;
2. `EXISTS (SELECT 1 FROM foundation.appointment_events WHERE plan_version_id = current_plan_version_id AND event_kind = 'TECH_ACK' AND actor_staff_id = principal.staffId)`;
3. `EXISTS (SELECT 1 FROM foundation.appointment_confirmations WHERE plan_version_id = current_plan_version_id AND decision = 'CONFIRM')`.
При невыполнении шага 2 возвращается `409 TECH_ACK_REQUIRED`, при невыполнении шага 3 — **`409 CUSTOMER_CONFIRMATION_REQUIRED`**.

---

## 3. Продвижение команд in-place в `apps/api/src/requests/workflow/registry.ts`

### 3.1. Замена `lateRow` на месте (`in-place`) и явные дельты акторов `WF-R2`

Поскольку `REGISTRY.find(...)` ([`registry.ts:751`](../apps/api/src/requests/workflow/registry.ts#L751)) работает по правилу **first-match-wins**, новые исполняемые строки **НЕ добавляются в конец массива поверх старых `lateRow`**, а **заменяют соответствующие `lateRow`-записи на месте (`in-place`)** на индексах `>= 20` (по прецеденту `CompleteChannelLink` на `:400-410`), оставляя `WORKFLOW_VERSION = 'wf-r2-p05-v1'` (`D5`) и первые 16 строк `REGISTRY.slice(0, 16)` ([`p07-workflow-compat.test.ts:94`](../apps/api/tests/p07-workflow-compat.test.ts#L94)) 100% неизменными:

1. **26 продвигаемых команд из `LATE_COMMANDS` → `CommandName` (`EXECUTABLE`):**
   `Assign` (`S`), `Acknowledge` (`T`), `ConfirmAppointment` (`C`, `F`, `S`), `RequestReschedule` (`C`, `F`), `Reschedule` (`S`), `Reassign` (`S`), `Revoke` (`S`), `Decline` (`T`), `Depart` (`T`), `Arrive` (`T`), `StartDiagnostics` (`T`), `WaitParts` (`T`, `S`), `PlanPartsReturn` (`S`, `T`), `ReturnVisitAcknowledge` (`T`), `ReturnVisitConfirm` (`C`, `F`, `S`), `ReturnVisitDepart` (`T`), `ReturnVisitArrive` (`T`), `ReturnVisitReschedule` (`S`), `ReturnVisitReassign` (`S`), `ReturnVisitRevoke` (`S`), `ReturnVisitDecline` (`T`), `CancelAppointment` (`C`, `F`, `S`), `RequestStop` (`C`, `F`, `S`), `ConfirmStop` (`T`, `S`), `PauseForReschedule` (`S`), `PlanPausedReturn` (`S`).
2. **Раскрытие довыездных ячеек `CancelRequest`:** на строке `REGISTRY[15]` (`CancelRequest` для `S` — без изменения `actors: ['S']`) снимается `planDependent` на `WAITING_ASSIGNMENT`, а `lateRow`-ячейки `CancelRequest` (`registry.ts:580-592`) заменяются исполняемыми строками для `'S'` (`ASSIGNED`, `TECHNICIAN_ACCEPTED`) и для `'F'` / `'C'` (`WAITING_ASSIGNMENT`, `ASSIGNED`, `TECHNICIAN_ACCEPTED`; плюс ранние статусы для `'C'`), атомарно освобождая активную бронь визита при отмене всей заявки.
3. **Нормативные дельты акторов относительно `LATE_ORACLE` (`D125–D127`):**
   - добавление актора `'F'` к `ConfirmAppointment`, `ReturnVisitConfirm`, `RequestReschedule`, `CancelAppointment`, `RequestStop` (для клиентского веб-экрана «Сервисной книжки» без мессенджеров по `D116`/`D118`);
   - добавление актора `'T'` к `PlanPartsReturn` (для прямого назначения выезда на установку детали/техники мастером по `D127`, тогда как организационный `PlanPausedReturn` остаётся за `'S'`);
   - чёткое разведение ролей между `Revoke` / `ReturnVisitRevoke` (`'S'` — снятие менеджером) и `Decline` / `ReturnVisitDecline` (`'T'` — отказ мастера с причиной по `D125`).
4. **Оставшиеся `22` команды в `LATE_COMMANDS` (`AWAIT_DEPENDENCY` до `P11A`–`P13P`):**
   `SendQuote`, `ReplacePendingQuote`, `Requote`, `PublishPausedQuote`, `QuoteDecision`, `StartRepair`, `ResumeParts`, `ResumePaused`, `SubmitReport`, `SubmitNoRepairReport`, `ReturnReport`, `ResubmitReconciledReport`, `MarkRevisit`, `ResolveRevisit`, `Close`, `CreateFollowup`, `TerminalCorrections`, `CancelPaused`, `CancelWaitingParts`, `BindAdditionalRequestEndpoint`, `RequireChannelLink`, `ExpireWaitingLink`. Оракулы и негативные проверки (включая прежний запрет `'F'` на `CancelAppointment` на `:543-547`) в [`p05-x01-dependencies.test.ts`](../apps/api/tests/p05-x01-dependencies.test.ts) и [`requests-workflow.test.ts`](../apps/api/tests/requests-workflow.test.ts) обновляются синхронно.
