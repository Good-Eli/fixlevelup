# P09B-MPWA — инженерный контракт мобильного кабинета менеджера `/staff/manager/*` и уведомлений (`zero-DDL`)

**Редакция 1.6 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P09B-MPWA` не начат; `zero-DDL` поверх `045`, `P09A` и `P09B`).** Контракт фиксирует синхронное расширение словаря `StaffPushPayloadV1` до 13 типов событий, селектор веерной рассылки менеджерам города, воркер `AckSlaMonitor`, дерево маршрутов и клиентских модулей `apps/web/app/staff/manager/*`, границы безопасности `STAFF_PWA` / `sw.js` / `IndexedDB`, изоляцию `R`/`T` и матрицу тестов.

**Связанные документы:** [План P09](P09-PLAN.md) · [Спецификация P09B-MPWA](P09B-MPWA-SPEC.md) · [Аудит P09](P09-AUDIT.md) · [Контракт P09A](P09A-CONTRACT.md) · [Контракт БД P09B](P09B-CONTRACT.md) · [Контракт API P09B](P09B-API-CONTRACT.md) · [STAFF-PWA-CORE-CONTRACT](STAFF-PWA-CORE-CONTRACT.md)

---

## 0. Область действия, `zero-DDL` и пререквизиты

1. **Zero-DDL:** подэтап `P09B-MPWA` **не создаёт новых миграций БД**. Полностью переиспользуются:
   - инфраструктура `045` (`STAFF-PWA-CORE`): `web_sessions` (`channel = 'STAFF_PWA'`, скользящие `30` сут / `365` сут), `staff_push_subscriptions`, `staff_channel_alert_links`, `staff_notification_deliveries`, `staff_notification_throttle_buckets`, `/manifest.webmanifest`, `/sw.js`, `createStaffClient` и `IndexedDB` `draft-store.ts`;
   - таблицы и HTTP-маршруты `P09A` (`20261212000100_p09a_scheduling_availability`) и `P09B` (`20261212000200_p09b_appointments_dispatch`, включая колонку `appointments.ack_overdue_alerted_at`).
2. **Никакого второго backend API под телефон:** мобильные экраны `/staff/manager/*` вызывают ровно те же серверные маршруты `P05`/`P06` (`/api/v1/requests*`, `/api/v1/crm/dashboard`, `/api/v1/crm/preliminary-intakes*`), `P09A` (`/api/v1/scheduling/*`, `/api/v1/technicians/:id/schedules*`, `/api/v1/technicians/:id/exceptions*`, `/api/v1/availability-requests*`) и `P09B` (`/api/v1/requests/:id/dispatch/candidates`, `/api/v1/requests/:id/appointments`, `/api/v1/appointments/:id/*`), используя cookie `__Host-fixlevelup_session` профиля `STAFF_PWA`.

---

## 1. Серверный контур уведомлений и монитор `AckSlaMonitor`

### 1.1. Синхронное расширение закрытого словаря `StaffNotificationEventType` (`152-ФЗ`)

В [`apps/api/src/staff-notifications/payload.ts:1-18`](../apps/api/src/staff-notifications/payload.ts#L1-L18) (как в union-типе `StaffNotificationEventType`, так и в множестве `STAFF_NOTIFICATION_EVENT_TYPES`), в exhaustive-словаре русских заголовков мессенджер-зеркала `EVENT_TITLES_RU` в [`apps/api/src/staff-notifications/alert-channels-bridge/max-alert-bridge.ts:39-47`](../apps/api/src/staff-notifications/alert-channels-bridge/max-alert-bridge.ts#L39-L47) и в зеркальной карте `EVENT_TITLES` в [`apps/web/public/sw.js:13-21`](../apps/web/public/sw.js#L13-L21) (используемой обработчиком `push` на `:201-226`) синхронно добавляются **6 оперативных кодов диспетчеризации** (расширяя словарь с `7` до **`13`** типов и сохраняя закрытую 5-ключевую структуру `StaffPushPayloadV1` и валидатор `assertZeroPiiPushPayload` на `:64-97`):

```ts
export type StaffNotificationEventType =
  | 'NEW_ASSIGNMENT'
  | 'ASSIGNMENT_REASSIGNED'
  | 'VISIT_CONFIRMED'
  | 'QUOTE_DECISION'
  | 'PRELIMINARY_CALL_QUEUE'
  | 'REFERRAL_PAYOUT_TASK'
  | 'DISPATCH_QUEUE_ALERT'
  | 'TECH_TIME_PROPOSAL'
  | 'VISIT_OVERRUN_CONFLICT'
  | 'STOP_REQUESTED'
  | 'ACK_OVERDUE'
  | 'MANAGER_CALL_REQUESTED'
  | 'SYSTEM_TEST';
```

| Новый код `eventType` | Заголовок уведомления в `sw.js` (`EVENT_TITLES`) | Формат `entityRef` (ноль ПДн) | `targetPath` |
|---|---|---|---|
| `DISPATCH_QUEUE_ALERT` | `'Заявка требует распределения'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` |
| `TECH_TIME_PROPOSAL` | `'Ответ мастера по назначению'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` |
| `VISIT_OVERRUN_CONFLICT` | `'Задержка мастера: риск накладки'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` |
| `STOP_REQUESTED` | `'Запрос остановки выезда'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` *(или `/staff/master`)* |
| `ACK_OVERDUE` | `'Мастер не подтвердил приём заказа'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` |
| `MANAGER_CALL_REQUESTED` | `'Мастер просит согласовать визит звонком'` | `req-<publicNumber>` | `/staff/manager/requests/<requestId>` |

*(Замечание: UUID `requestId` в `targetPath` соответствует регулярному выражению `TARGET_PATH_RE = /^\/(staff|crm)\/[a-zA-Z0-9/_-]{0,120}$/` из `payload.ts:57` и не раскрывает ПДн, так как чтение маршрута требует активной авторизованной сессии `STAFF_PWA` и проверки `CITY`-scope на сервере).*

### 1.2. Веерный селектор менеджеров города (`apps/api/src/dispatch/notifications/dispatch-alerts.ts`, только `T`)

По образцу [`preliminary-queue.ts:4-54`](../apps/api/src/staff-notifications/preliminary-queue.ts#L4-L54), внутри доменной транзакции `P09B` функция `enqueueCityDispatchAlerts(client, { cityId, eventType, entityRef, targetPath })` ставит по одной строке `STAFF_NOTIFICATION_DISPATCH` в `foundation.outbox_events` каждому активному получателю, удовлетворяющему SQL-селектору:
1. `s.employment_state = 'ACTIVE'` и активное назначение роли (`staff_role_assignments.revoked_at IS NULL`, `roles.status = 'ACTIVE'`);
2. Либо `SYSTEM ADMIN` с активным правом `dispatch.manage` (`scope_type = 'GLOBAL'`, либо `'CITY'` + активная строка `staff_admin_city_assignments` на `cityId`), либо `MANAGER` (`s.role = 'MANAGER'`, роль `SYSTEM MANAGER` или `CUSTOM`) с активным правом `dispatch.manage` (`enabled = true, scope_type = 'CITY'`) **и** активной строкой `foundation.staff_admin_city_assignments` (`city_id = $1 AND revoked_at IS NULL`).
3. **Повторная проверка перед отправкой (Phase A в `StaffNotificationHandler`):** в интерфейс `StaffNotificationHandlerOptions` ([`outbox-handler.ts:37-44`](../apps/api/src/staff-notifications/outbox-handler.ts#L37-L44)) добавляется опциональный колбэк `canDeliverEvent?: (client: PoolClient, payload: StaffNotificationDispatchPayload) => Promise<boolean>` (передаваемый исключительно из `bootstrap/t-worker.ts`, без изменения `bootstrap/factories.ts` в `R`), через который перед реальной отправкой Web Push и зеркала MAX/ВК перепроверяется активность сотрудника, наличие `dispatch.manage` / `city_id` и актуальность события заявки/визита.
4. **Зеркалирование в мессенджеры (`045`):** `MAX_MIRROR` работает сразу в `T`; если сотрудник привязал `VK_MIRROR`, до применения `P07-VK-ACTIVE` адаптер возвращает `503 NOT_READY` внутри `SAVEPOINT staff_mirror` (`outbox-handler.ts`), не отменяя доставку `WEB_PUSH`.

### 1.3. Фоновый монитор просрочки принятия `AckSlaMonitor` (`t-worker.ts`, `D129`)

В `apps/api/src/dispatch/notifications/ack-sla-monitor.ts` (запускается периодическим тиком в `bootstrap/t-worker.ts` каждые `60` с на основном пуле `pool` воркера с пачкой `LIMIT 50`, не нагружая `maintenancePool` `max: 1`) выполняется выборка с защитой от гонок воркеров `FOR UPDATE OF a SKIP LOCKED`:
- Ищутся визиты `a.lifecycle_state = 'SCHEDULED' AND a.ack_overdue_alerted_at IS NULL`, у которых текущая версия `v = a.current_plan_version_id` не имеет события `TECH_ACK` в `appointment_events`, а `clock_timestamp() >= v.created_at + make_interval(mins => policy.ack_sla_minutes)`.
- В одной транзакции выставляется `a.ack_overdue_alerted_at = statement_timestamp()` и вызывается `enqueueCityDispatchAlerts(..., { eventType: 'ACK_OVERDUE' })`.
- При `Reschedule` / `Reassign` (создании новой версии плана) поле `ack_overdue_alerted_at` сбрасывается в `NULL`, перезапуская отсчёт `ack_sla_minutes` для новой версии. **Автоматическое снятие мастера запрещено (`D129`).**

---

## 2. Архитектура маршрутов и экранов `apps/web/app/staff/manager/*`

Все страницы располагаются под существующим layout [`apps/web/app/staff/layout.tsx`](../apps/web/app/staff/layout.tsx) (`manifest: '/manifest.webmanifest'`, вечный `noindex, nofollow, noarchive`) и используют общий клиент [`apps/web/app/staff/lib/staff-client.ts`](../apps/web/app/staff/lib/staff-client.ts) (`createStaffClient` с авто-продлением скользящей сессии `STAFF_PWA`, редиректом `403 PASSWORD_CHANGE_REQUIRED → /staff/password-change` и очисткой `IndexedDB` при `401`). Роль `TECHNICIAN` при попытке открыть любой маршрут `/staff/manager/*` немедленно перенаправляется на `/staff/master`.

| Маршрут `apps/web` | Назначение и подключённые API | Ключевые элементы мобильного UX |
|---|---|---|
| `/staff/manager` (`page.tsx` — расширение каркаса `045`) | Оперативный центр внимания («В работу»): вкладки `Новые / Звонки`, `Коды А1.2`, `Ответы мастеров`, `Задержки и STOP`, `Созвоны / Переносы`, `Выплаты рефералов (P13)` | Счётчики очередей, фильтр по городу (при нескольких городах у менеджера), pull-to-refresh / кнопка обновления снимка, карточки быстрого перехода |
| `/staff/manager/requests` (`page.tsx`) | Полнофункциональный мобильный реестр и поиск заявок (`GET /api/v1/requests`, `POST /api/v1/requests/search`, фильтры статуса, срочности, района, мастера) | Компактные карточки с цветными бейджами `⚡ ЭКСПРЕСС / 🌆 ВЕЧЕР / 🌙 НОЧЬ`, курсорная подгрузка |
| `/staff/manager/requests/[id]` (`page.tsx`) | Полная мобильная карточка заявки: данные техники/адреса, `StartReview` / `ConvertCallback` / `ChangeDetails` / `RecordCoverageAssessment` / `ReadyForDispatch`, активный визит, история версий, карточка мастерской (`workshop_custody_records`), рабочий чат с клиентом и внутренние заметки | Вкладки внутри карточки (`Обзор`, `Визит`, `Чат`, `История`), плашки `TECH_TIME_PROPOSAL` (*«Одобрить перенос к 17:00 в 1 тап»*), `VISIT_OVERRUN_CONFLICT`, `STOP_REQUESTED`, `TECH_CALL_ASSIST` и кнопка звонка `tel:` (при разрешённом звонке) |
| `/staff/manager/dispatch/[requestId]` (`page.tsx`) | Экран быстрого подбора и назначения / переноса мастера (`POST /requests/:id/dispatch/candidates`, `POST /requests/:id/appointments`, `POST /appointments/:id/reschedule`) | Авто-подсказка длительности `suggestedDurationMinutes` + кнопки пресетов `1 ч / 1,5 ч / 2 ч / 3 ч / 4 ч` (`D124`), выбор коридора приезда, чекбокс *«Время уже согласовано по телефону»* + поле заметки (`D126`), список подходящих и свёрнутый список отсеянных мастеров с причинами |
| `/staff/manager/calendar` (`page.tsx`) | Мобильный календарь и лента загрузки мастеров (`GET /api/v1/scheduling/calendar` + активные визиты города) | Переключатель **Сегодня (лента по часам) / Неделя / Месяц**, индикатор «освободится в …», переход к назначению в свободное окно в 1 тап |
| `/staff/manager/schedules` (`page.tsx`) | **Полное управление месячными графиками смен и отпусками с телефона (`D129`):** `GET/POST/PATCH /technicians/:id/schedules*`, `GET/POST /technicians/:id/exceptions*`, `PUT /scheduling/cities/:cityId/duration-estimates` | Выбор мастера → интерактивная сетка месяца (тап по дню / массовый шаблон смен 2/2, 5/2, ночные смены), быстрое добавление отпуска/больничного с показом `affectedAppointments` |
| `/staff/manager/availability-requests` (`page.tsx`) | Рассмотрение запросов мастеров на отгул/отпуск (`GET /availability-requests`, `POST /availability-requests/:id/decision`) | Показ пересекающихся визитов мастера на запрошенные даты и кнопки `Одобрить` / `Отклонить` с комментарием |
| `/staff/manager/preliminary` *(уже есть в `045`)* | Встраивается в общую нижнюю навигацию мобильного кабинета менеджера (`А1.2` сверка АОН и конвертация черновика) | Единая шапка и навигация `/staff/manager/*` |

---

## 3. Правила хранения черновиков `IndexedDB`, `sw.js` и `152-ФЗ`

1. **Запрет кэширования ПДн клиента на устройстве менеджера:**
   - в `IndexedDB` (`fixlevelup_staff_drafts_v1` из `apps/web/app/staff/lib/draft-store.ts`) допускается временное хранение **только** обезличенных черновиков управляющих форм менеджера (выбранный пресет длительности, несохранённый шаблон смены мастера) по ключу `[staffId, kind, entityId]`; сохранение ФИО, телефонов и адресов клиентов в `IndexedDB`, `localStorage` или `sessionStorage` **строго запрещено**;
   - при `401`, нажатии «Выйти» или несовпадении `staffId` вызывается `purgeAllDrafts()`.
2. **Неизменность барьера Service Worker (`/sw.js`) и локальной статики РФ:**
   - правила `NetworkOnly` в `apps/web/public/sw.js` для `/api/`, `/crm/`, `/staff/`, `/client/warranty/` не ослабляются;
   - никаких внешних шрифтов (`fonts.googleapis.com`), карт или аналитических скриптов не подключается (`staff-pwa-152fz.test.ts`).

---

## 4. Граница композиций `R` и `T` и матрица тестов `P09B-MPWA`

### 4.1. Барьер композиции `R` (`AC-P0-1`)

| Путь / модуль | Статус в `R` | Статус в `T` |
|---|---|---|
| `apps/api/src/dispatch/notifications/{dispatch-alerts,ack-sla-monitor}.ts` | **Исключены** (внутри `"src/dispatch"` в `tsconfig.build.json` и `'dispatch'` в `build-release.mjs`) | **Подключены** в `t-main.ts` и `t-worker.ts` |
| `apps/api/src/staff-notifications/{payload,outbox-handler}.ts` | **Включены** (содержат только чистые перечисления типов событий и опциональный хук проверки без импорта `src/dispatch` или `src/requests`) | **Включены** |
| `apps/web/app/staff/manager/**` | Закрыты `noindex` и серверной сессией `STAFF_PWA` (API-вызовы диспетчеризации в `R` возвращают `404` до промоушена `R`) | Полностью активны в `T` |

### 4.2. Обязательная матрица тестов `P09B-MPWA` (`0 skipped`)

| Файл теста | Проверяемые инварианты |
|---|---|
| `apps/api/tests/p09b-mpwa-notifications-db.test.ts` | Веерный отбор менеджеров строго по `city_id` и активному `dispatch.manage` (исключение уволенных, `TECHNICIAN` и менеджеров чужих городов), отмена доставки в Phase A после отзыва права, `assertZeroPiiPushPayload` на всех 13 типах событий, изоляция ошибки `VK_MIRROR (503)` от `WEB_PUSH` |
| `apps/api/tests/p09b-mpwa-ack-sla-monitor.test.ts` | Срабатывание `ACK_OVERDUE` ровно после `ack_sla_minutes` без снятия назначения (`D129`), `FOR UPDATE SKIP LOCKED` идемпотентность двух параллельных воркеров, сброс `ack_overdue_alerted_at` при `Reschedule` |
| `apps/web/tests/p09b-mpwa-hub-and-dispatch.test.tsx` | Мобильный пульт очередей, карточка заявки с чатом, подбор кандидатов с пресетами длительности и галочкой телефонного подтверждения, отработка конфликта `409`/`412` гонки двух менеджеров, редирект `TECHNICIAN` и очистка `IndexedDB` при `401` |
| `apps/web/tests/p09b-mpwa-schedules-calendar.test.tsx` | Мобильный календарь (День/Неделя/Месяц), редактирование месячных смен `work_schedules`, добавление отпуска с предупреждением `affectedAppointments` и решение по запросу отгула мастера на экране смартфона (`D129`) |
| `apps/web/tests/p09b-mpwa-sw-push.test.ts` | Валидация новых `eventType` в `sw.js`, переход `notificationclick` на `targetPath`, сохранность `staff-pwa-152fz.test.ts` |
