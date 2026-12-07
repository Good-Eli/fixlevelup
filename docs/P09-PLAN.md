# P09 — план реализации расписания, визитов и полнофункционального мобильного PWA менеджера (`P09A` / `P09B` / `P09B-MPWA`)

**Редакция 1.6 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P09A` / `P09B` / `P09B-MPWA` не начат; реализация в изолированной композиции `T`).** План учитывает разворот от `06.12.2026` (`D115–D123`, [`PRODUCT-PIVOT-2026-12.md`](PRODUCT-PIVOT-2026-12.md)), заморозку Telegram (`P09B-MTG` переведён в `FROZEN / DEFERRED` и полностью заменён на `P09B-MPWA` по `D115`/`D119`), принятые в рабочем дереве реализации `STAFF-PWA-CORE` (`045`) и `P04-EXT` (`046`), пакет документации `P08` ([`P08-PLAN.md`](P08-PLAN.md)) и целевые решения владельца от `07.12.2026` (`D124–D130`, закрывающие гейты `Q05`, `Q10`, `Q12`, `Q19` и контур расписания/визитов в `Q04`, `Q18`).

[Журнал аудита P09](P09-AUDIT.md) · [Спецификация P09A](P09A-SPEC.md) · [Контракт P09A](P09A-CONTRACT.md) · [Спецификация P09B](P09B-SPEC.md) · [Серверный контракт БД/домена P09B](P09B-CONTRACT.md) · [API/Каналы/Доступ P09B](P09B-API-CONTRACT.md) · [Спецификация P09B-MPWA](P09B-MPWA-SPEC.md) · [Контракт P09B-MPWA](P09B-MPWA-CONTRACT.md)

---

## 1. Назначение этапа и декомпозиция на три подэтапа (`P09A`, `P09B`, `P09B-MPWA`)

Этап `P09` (`4.9` балла в [`SUBTASKS.md`](SUBTASKS.md)) создаёт ядро планирования времени мастеров, версионных визитов и мобильного рабочего места менеджера на смартфоне:

| Критерий | `P09A` (Окна, смены и доступность) | `P09B` (Назначения, версии визитов и мастерская) | `P09B-MPWA` (Мобильное PWA менеджера и алерты) |
|---|---|---|---|
| **Этап дорожной карты** | Stage 1 (разблокирует `P08A-03` по гейту `J-01` и метрику `freeTechnicians` в `P06`) | Stage 2 (разблокирует `P09B-MPWA`, `P10-PWA`, `P11A`, `P12`, `P13`) | Stage 2 (заменяет замороженный `P09B-MTG` по `D115`, `D119`, `D129`) |
| **Композиция** | Изолированная `T` (`src/scheduling`, монтируется в `t-main.ts` / `t-worker.ts`) | Изолированная `T` (`src/dispatch` + расширение `src/requests`, `src/notifications`, `src/files`) | `apps/web` (`/staff/manager/*`) + `T`-расширение `src/staff-notifications` / `t-worker.ts` |
| **Миграции БД** | 1 аддитивная миграция `20261212000100_p09a_scheduling_availability` | 1 аддитивная миграция `20261212000200_p09b_appointments_dispatch` | `0` DDL-миграций (`zero-DDL` поверх `045`, `P09A`, `P09B`) |
| **Новые права RBAC** | `schedule.read`, `schedule.manage` (`CITY`/`GLOBAL`); `staff.self.schedule.read`, `staff.self.availability.request`, `staff.self.presence.manage` (`SELF`) | `dispatch.manage` (`CITY`/`GLOBAL`); `staff.self.appointments.act` (`SELF`) | Переиспользует `requests.*`, `schedule.*`, `dispatch.manage`, `staff.self.push.manage`, `staff.self.alertchannels.manage` |
| **Ключевые решения владельца** | `D124`, `D129`, `D130` (`Q05`, `Q10`, `J-01`) | `D124–D130` (`Q04`, `Q05`, `Q10`, `Q12`, `Q19`) | `D115`, `D117`, `D119`, `D125`, `D127`, `D129`, `D130` (`Q18`) |
| **Что строго НЕ входит** | Назначение визитов (`P09B`), автоназначение, геокодер/GPS-трекинг, фиктивные seed-смены (`Q15`) | Сметы и `%` наценки мастера (`P10-PWA`/`P11A`), акты и оплаты (`P12`), выпуск гарантийных талонов и выплаты рефбонусов (`P13`) | Telegram-бот менеджера (`FROZEN P09B-MTG`), рабочие экраны самого мастера `/staff/master/*` (`P10-PWA`) |

---

## 2. Граф зависимостей, закрытие Q-гейтов и монотонная цепочка миграций (`D130`)

### 2.1. Граф зависимостей этапа `P09` и смежных этапов

```mermaid
flowchart TB
  GEO["P03 (010-012): Города, зоны, tech_city_memberships, fixlevelup:technician lock"]
  CAT["P04 + P04-EXT (019-021, 046): Категории, симптомы, политики цен и вилки D114"]
  REQ["P05 + P06 (022-024): Заявки, WF-R2 реестр, карточка и дашборд CRM"]
  CH["P07 core + 044: Каналы, LivingCard, outbox, клиентские файлы 04c"]
  PWA["STAFF-PWA-CORE (045): STAFF_PWA сессии, Web Push без ПДн, А1.2, /sw.js"]

  P09A["P09A (20261212000100): Политики расписания, ориентиры длительности, смены, исключения, sweep-доступность"]
  P08A["P08A-03: Поиск слотов на сайте через PUBLIC_AVAILABILITY_PORT (J-01)"]
  P09B["P09B (20261212000200): Визиты, версии, 3 кнопки мастера, мастерская/платы, выезд на установку, Q12 защита ПДн"]
  MPWA["P09B-MPWA (zero-DDL): Полнофункциональный мобильный кабинет /staff/manager/* и алерты"]

  P10["P10-PWA: Кабинет мастера /staff/master/* и предвизитный % наценки D121"]
  P11["P11A/B -> P12 -> P13: Сметы, скидки D122, отчёты, оплаты, талоны D120 и рефералы D123"]

  GEO --> P09A
  CAT --> P09A
  P09A --> P08A
  P09A --> P09B
  REQ --> P09B
  CH --> P09B
  PWA --> MPWA
  P09A --> MPWA
  P09B --> MPWA
  P09B --> P10
  P09B --> P11
```

### 2.2. Сводка закрытых гейтов владельца (`07.12.2026`)

| Гейт / Решение | Статус для `P09` | Зафиксированное правило и трассировка |
|---|---|---|
| **`Q05` (`D124`)** | `✅ ЗАКРЫТ` | 1 активный визит на заявку; глобальная UTC-ёмкость мастера `max_concurrent_appointments` (по умолчанию `1`, sweep-line `[)`); переключатель сайта `public_availability_mode` (`LIVE_CAPACITY` \| `STANDARD_WINDOWS`); подсказка длительности по симптому/категории + ручные пресеты менеджера |
| **`Q04` + `Q19` (`D125–D127`)** | `✅ ЗАКРЫТ` (для `P09`) | 3 кнопки реакции мастера (`Acknowledge`, `TECH_TIME_PROPOSAL`, `Decline`), `ExtendActiveVisit` (`+30/+60/+120 мин`) с алертом `VISIT_OVERRUN_CONFLICT`, авто-освобождение остатка времени при раннем завершении; обязательный `TECH_ACK + CONFIRM` (клиент или телефон менеджера) перед `Depart`; `CancelAppointment` → `WAITING_ASSIGNMENT`; после `Depart` только `STOP_REQUESTED` → `ConfirmStop`; при переносе клиент указывает новую дату/окно; электронная памятка при заборе платы/техники в мастерскую; прямой выезд на установку от мастера (`PlanPartsReturn` с `actor = 'T'`) + кнопка просьбы созвониться (`TECH_CALL_ASSIST`) |
| **`Q12` (`D128`)** | `✅ ЗАКРЫТ` | До `Acknowledge` — только район, улица, дом, техника и фото; после `Acknowledge` — квартира, подъезд, этаж, домофон, ФИО; после `Depart` — телефон **строго если `mode <> 'DO_NOT_CALL'`** (при `DO_NOT_CALL` телефон скрыт всегда, связь только через чат); после завершения/снятия — мгновенный отзыв ПДн и потока чтения вложений (`F`, `C` и `S` ветвей) |
| **`Q10` (`D129`)** | `✅ ЗАКРЫТ` | Надбавки `EVENING`/`NIGHT` считаются по согласованному плановому началу окна в `visit_timezone`; опоздание мастера не удорожает заказ; перенос клиентом на вечер/ночь требует согласия; `NIGHT` заменяет `EVENING`, `EXPRESS` суммируется отдельно |
| **`Q18` (`D129`)** | `✅ ЗАКРЫТ` (для `P09B-MPWA`) | Веерная доставка `Web Push` (ноль ПДн, `152-ФЗ`) + зеркало MAX/ВК активным менеджерам города с `dispatch.manage`; при просрочке `ack_sla_minutes` сигнал `ACK_OVERDUE` менеджеру без авто-снятия роботом |
| **`D130`** | `✅ ПРИНЯТО` | Разработка `P09A` → `P09B` → `P09B-MPWA` идёт автономно в `T` вперёд живой проверки ВК (`VK-L5 / Q22` и `P07-VK-ACTIVE`) |

### 2.3. Место в цепочке миграций БД и совместимость с `P08A` и `P07-VK-ACTIVE` (`D130`)

* Закоммиченная голова: **`044`** (`20261208000100_p07_channel_adapter_runtime`). В рабочем дереве: **`045`** (`20261209000100_staff_pwa_core`) и **`046`** (`20261210000100_p04_ext_warranty_markup_referral`).
* По решению **`D130`** для всех ещё не начатых срезов действует правило **строго монотонных лексикографических штампов `> P07_HEAD` (`head + 1`)** в момент старта реализации:
  1. **`P09A`:** `20261212000100_p09a_scheduling_availability` (`047` при старте сразу после `046`);
  2. **`P09B`:** `20261212000200_p09b_appointments_dispatch` (`048` следом за `P09A`);
  3. **`P09B-MPWA`:** `0` миграций БД (`zero-DDL`);
  4. **`P08A-01`:** `20261213000100_p08a_referral_intake` (согласовано с [`P08-PLAN.md`](P08-PLAN.md) и [`P08A-CONTRACT.md`](P08A-CONTRACT.md));
  5. **`P07-VK-ACTIVE`:** при старте после закрытия живой проверки `VK-L5 / Q22` получает следующий свободный монотонный штамп `> P07_HEAD` (например `20261214000100_p07_vk_active_unblock`; а если `Q22` закроется до `P09A`, исходный штамп `20261211000100_p07_vk_active_unblock` остаётся строго `< 20261212000100` без конфликта сортировки Prisma). Ни один DDL-объект `P09A`/`P09B` не пересекается с таблицами `P07-VK-ACTIVE` или `P08A-01`.

---

## 3. Пошаговая декомпозиция по срезам реализации

### 3.1. Подэтап `P09A` — Окна, смены и доступность (3 среза в `T`)

| Срез | Зависимости | Состав работ и привязка контрактов | Обязательные проверки |
|---|---|---|---|
| **`P09A-01`** | `045`, `046` | **Контракт:** [`P09A-CONTRACT.md`](P09A-CONTRACT.md) §1.<br>Аддитивная миграция `20261212000100_p09a_scheduling_availability` (11 таблиц: политики расписания города и их версии, ориентиры длительности по категориям/симптомам, навыки и квалификации, смены `work_schedules`, исключения `availability_exceptions`, запросы мастеров `availability_change_requests`, фактическая недоступность `technician_presence_events` и квитанции идемпотентности `scheduling_command_receipts`), права RBAC `schedule.*` и `staff.self.*`, поколоночные `GRANT` (`fixlevelup_runtime`) и многоуровневое обновление пинов `p07-profile-catalog.ts` (`probeP07Catalog`) + `legacy-readiness.ts` (`settingsManagementReady` и `catalogManagementReady`). | Fresh install + upgrade с `046` + `pg_dump`/restore; `has_table_privilege = false`; матрица 3VL `CHECK` и RBAC-триггеров (`TECHNICIAN` не получает `schedule.*`) |
| **`P09A-02`** | `P09A-01` | **Контракт:** [`P09A-CONTRACT.md`](P09A-CONTRACT.md) §2.<br>Чистый движок интервалов UTC и часовых поясов IANA (переход через полночь `day_offset`, весенний/осенний DST, дорожные буферы `[)`, `sweep-line` для `max_concurrent_appointments >= 1`), расчёт тарифных зон `Q10` (`D129`), 8-факторный расчёт слотов и реализация `PUBLIC_AVAILABILITY_PORT` (`LIVE_CAPACITY` vs `STANDARD_WINDOWS` по `D124`, ноль ПДн/ФИО). | Property/unit-тесты overnight, DST, касающихся границ `[t1, t2)` и `[t2, t3)`, `max_concurrent_appointments = 1 / 2`, кросс-городской UTC-занятости мастера (`G01–G07`) и обоих режимов `public_availability_mode` |
| **`P09A-03`** | `P09A-02` | **Контракт:** [`P09A-CONTRACT.md`](P09A-CONTRACT.md) §3–§4.<br>HTTP-контур `apps/api/src/scheduling/*` (`T`-композиция с `AuthorizationService.withScheduling` и `RouteFamilyPolicy` `rawBody: true`, `32 KiB`): защищённые маршруты политик, ориентиров длительности, навыков, смен, исключений, запросов мастеров, `presence` и `GET /api/v1/scheduling/calendar` (плюс экспорт `PUBLIC_AVAILABILITY_PORT` в `src/common/public-availability.ts` для `PublicSiteController` `P08A-03`); прямое SQL-оживление метрики `freeTechnicians` на дашборде `P06`; вкладка управления расписанием в веб-CRM `/crm/*`. | Контрактные/HTTP/RBAC-тесты (`401` до валидации тела, `403 PASSWORD_CHANGE_REQUIRED`, `If-Match`/`Idempotency-Key`, изоляция `CITY`-scope), тест барьера `R` (`p05-release-composition.test.ts`) |

### 3.2. Подэтап `P09B` — Назначения, версии визитов, мастерская и защита ПДн (4 среза в `T`)

| Срез | Зависимости | Состав работ и привязка контрактов | Обязательные проверки |
|---|---|---|---|
| **`P09B-01`** | `P09A-03` | **Контракт:** [`P09B-CONTRACT.md`](P09B-CONTRACT.md) §1.<br>Аддитивная миграция `20261212000200_p09b_appointments_dispatch` (9 таблиц: `appointments`, `appointment_versions`, `appointment_reservations`, `appointment_confirmations`, `appointment_events`, `appointment_change_requests`, `workshop_custody_records`, `dispatch_command_receipts`, `request_staff_files` + расширение `notification_attempts` и `notification_attempts_guard` на 5 кодов `<= 24` симв.), права `dispatch.manage` и `staff.self.appointments.act`, эволюция `foundation.request_effect_guard()` с сохранением `p07_is_isolated_binding_lineage` (`044`), поколоночные `GRANT` и обновление пинов. | Fresh/upgrade БД, негативные проверки составных same-city FK, частичного уникального индекса `<= 1` активного визита на заявку и всех ветвей `request_effect_guard()` |
| **`P09B-02`** | `P09B-01` | **Контракт:** [`P09B-CONTRACT.md`](P09B-CONTRACT.md) §2–§3.<br>Перевод команд `P09B` из `LateCommandName` в исполняемые команды `WF-R2` (`apps/api/src/requests/workflow/registry.ts`); подбор кандидатов `dispatch/candidates` (с подсказкой длительности `D124`); атомарное назначение, перенос/смена мастера до выезда (со сбросом `TECH_ACK` и `CONFIRM`), отказ, предложение времени мастером и `ExtendActiveVisit` (`D125`), проверка `Depart` (`D126`), `CancelAppointment` vs `STOP_REQUESTED`/`ConfirmStop`, забор платы/техники в мастерскую и прямой выезд на установку от мастера + запрос звонка менеджера (`D127`). | Конкурентные гонки 2 менеджеров (`409`), гонка смены/отпуска против назначения, неудачный перенос сохраняет старую бронь, `APPOINTMENT_VERSION_STALE`, авто-освобождение при раннем закрытии и алерт `VISIT_OVERRUN_CONFLICT` |
| **`P09B-03`** | `P09B-02` | **Контракт:** [`P09B-API-CONTRACT.md`](P09B-API-CONTRACT.md) §1–§3.<br>Разделённые по акторам HTTP-маршруты: `M/A` (`/requests/:id/dispatch/candidates`, `/requests/:id/appointments`, `/appointments/:id/*`), `T` (`/technician/requests*`, `/technician/appointments/:id/*`, `/technician/file-uploads`), `F` (`/public/request-session/appointment*`) и `C` (`LivingCard` + `/client/requests/:handle/commands/:commandName` / Mini App BFF); поэтапный фильтр ПДн `D128` (`Q12` + учёт `DO_NOT_CALL`) и трёхветочный серверный поток чтения/загрузки вложений мастером (`F`, `C` и `S` `request_staff_files` с мгновенным отзывом); интеграция карточек `LivingCard` и `channel_ui_actions` в ВК / MAX / «Сервисной книжке» (подтверждение визита, перенос с обязательным выбором новой даты/окна, отмена/остановка, электронная памятка мастерской). | Полная матрица `D128` (до `Acknowledge` → после `Acknowledge` → после `Depart` с `UNSPECIFIED` vs `DO_NOT_CALL` → мгновенный отзыв после смены мастера/закрытия), кросс-канальные гонки `M05–M10`, `X01`, `X02`, `X08` |
| **`P09B-04`** | `P09B-03` | **Контракт:** [`P09B-API-CONTRACT.md`](P09B-API-CONTRACT.md) §4–§5.<br>Оживление заглушек `P06` (`card.unavailable.appointments -> 'available'`, фильтр `technicianId` в реестре заявок, метрики дашборда `unassigned`, `unconfirmedAssignments`, `visitsToday`, `overdueOrProblem`); экраны диспетчеризации и drag-and-drop календаря в веб-CRM `/crm/*`; контрактные и E2E-тесты при сохранении барьера `R`. | Снимок дашборда `asOf` без дрейфа, drag-and-drop в `/crm` через серверную команду `reschedule` с guards, зелёный прогон с `0 skipped` в выводе и `build-release.mjs` |

### 3.3. Подэтап `P09B-MPWA` — Полнофункциональное мобильное PWA менеджера (3 среза, `zero-DDL`)

| Срез | Зависимости | Состав работ и привязка контрактов | Обязательные проверки |
|---|---|---|---|
| **`P09B-MPWA-01`** | `045`, `P09B-03` | **Контракт:** [`P09B-MPWA-CONTRACT.md`](P09B-MPWA-CONTRACT.md) §1.<br>Веерная маршрутизация обезличенных уведомлений `STAFF_NOTIFICATION_DISPATCH` активным менеджерам города с `dispatch.manage` (`Web Push` без ПДн + зеркало `MAX_MIRROR` / `VK_MIRROR`), синхронное расширение словаря на 6 новых кодов (до 13 суммарно) в `payload.ts`, `max-alert-bridge.ts` и `sw.js` (`DISPATCH_QUEUE_ALERT`, `TECH_TIME_PROPOSAL`, `VISIT_OVERRUN_CONFLICT`, `STOP_REQUESTED`, `ACK_OVERDUE`, `MANAGER_CALL_REQUESTED`), фоновый монитор `AckSlaMonitor` в `t-worker.ts` (подсветка `ACK_OVERDUE` без авто-снятия заказа роботом, `D129`). | `assertZeroPiiPushPayload` на всех 13 типах событий, фильтр получателей строго по городу и активному `dispatch.manage`, идемпотентность `AckSlaMonitor`, деградация `VK_MIRROR -> 503 NOT_READY` до `P07-VK-ACTIVE` без потери `WEB_PUSH` |
| **`P09B-MPWA-02`** | `P09B-MPWA-01` | **Контракт:** [`P09B-MPWA-CONTRACT.md`](P09B-MPWA-CONTRACT.md) §2.<br>Оперативный мобильный контур `/staff/manager/*` в `apps/web`: главный центр внимания (вкладки очередей, `А1.2`, отказы/предложения времени, задержки, `STOP_REQUESTED`, просьбы мастеров созвониться, contract-ready слот задач выплат кешбэка `D123`), мобильная карточка заявки с рабочим чатом, подбор и назначение/перенос/снятие мастера в 2 касания (с пресетами времени и галочкой телефонного согласования). | SSR/CSR-тесты, переход по push deep-link в скользящую сессию `STAFF_PWA`, мгновенный сброс на `/staff/login` и очистка `IndexedDB` при `401`/отзыве `auth_version`, гонка двух менеджеров с телефонов |
| **`P09B-MPWA-03`** | `P09B-MPWA-02`, `P09A-03` | **Контракт:** [`P09B-MPWA-CONTRACT.md`](P09B-MPWA-CONTRACT.md) §3–§4.<br>Полнофункциональное управление расписанием со смартфона (`D129`): мобильный календарь и шкала занятости мастеров (день / неделя / месяц), полное редактирование месячных графиков смен (`work_schedules`), разовых выходных/отпусков (`availability_exceptions`) и одобрение/отклонение заявок мастеров на отгул (`availability_change_requests`); mobile E2E (`360×800`, `390×844`) и проверка `152-ФЗ`. | Playwright mobile E2E (от пуша новой заявки до назначения и от редактирования месячной смены до пересчёта доступности), цели нажатия `>= 44×44 px`, `staff-pwa-152fz.test.ts` (`0` внешних доменов, строгий `NetworkOnly` в `/sw.js`) |

---

## 4. Трассировка сценариев из матрицы 69 ID и географических проверок `G01–G07`

| ID | Сценарий дорожной карты | Покрытие в `P09A` / `P09B` / `P09B-MPWA` |
|---|---|---|
| **`6`** | Занятое окно не бронируется повторно | `P09A`: неблокирующий `availability/search` (`isGuaranteed: false`); `P09B`: атомарная блокировка `fixlevelup:technician` + `sweep-line` резерваций (`409 SLOT_UNAVAILABLE` при гонке) |
| **`7`** | Ручной подбор кандидатов и назначение без автоназначения | `P09B` + `P09B-MPWA`: `POST /requests/:id/dispatch/candidates` (подсказка длительности `D124` + честные причины отсева) → `POST /requests/:id/appointments` |
| **`8`** | Гонка двух менеджеров на одного мастера / одну заявку | `P09B` + `P09B-MPWA`: сериализация через `fixlevelup:technician` + `requests FOR UPDATE` + `If-Match` → ровно один `201`, второй получает `409`/`412` |
| **`9`** | Перенос/смена мастера до выезда сбрасывает подтверждения | `P09B`: сохраняется `appointments.id`, создаётся новая `appointment_versions`, старая резервация освобождается, старые `TECH_ACK`/`CONFIRM` и токены кнопок отвечают `APPOINTMENT_VERSION_STALE` |
| **`10`** | Выезд невозможен без подтверждения мастера и клиента | `P09B` (`D126`): `Depart` требует `TECH_ACK` + `CONFIRM` текущей версии (кнопкой клиента или телефонной отметкой менеджера при отсутствии `DO_NOT_CALL`) |
| **`11`** | Отмена будущего визита против остановки после выезда | `P09B` (`D127`): до `Depart` → `WAITING_ASSIGNMENT` (заказ жив); после `Depart` → `STOP_REQUESTED` → `ConfirmStop` |
| **`12`** | Ожидание запчасти / ремонт платы в мастерской и повторный выезд | `P09B` (`D127`): `WaitParts` (`NONE \| PART_IN_WORKSHOP \| APPLIANCE_IN_WORKSHOP` + фото + памятка клиенту) → прямой запуск выезда на установку мастером (`PlanPartsReturn` с `actor = 'T'`) или запрос звонка менеджера (`TECH_CALL_ASSIST`) |
| **`M05–M10`** | Карточки визита, подтверждение, перенос (с датой/окном) и отмена в ВК и MAX | `P09B-03`: адаптерно-независимые экраны `LivingCard` и `channel_ui_actions` для активных каналов (`VK`, `MAX`), устойчивость к сбоям доставки |
| **`X01, X02, X08`** | Межканальная идемпотентность и гонка подтверждения против отмены/переноса | `P09B-02/03`: проверка `planVersionId` и `row_version` под транзакционной блокировкой заявки; повтор/устаревшая кнопка другого канала не откатывает состояние |
| **`G01–G07`** | Изоляция городов, смена в таймзоне города и глобальная UTC-занятость мастера | `P09A` + `P09B`: composite FK `(request_id, city_id)`, снимок `city_version_id`/`visit_timezone`, глобальный lock мастера между городами, ноль ПДн и состава штата в публичных слотах |

---

## 5. Правила приёмки, коммитов и ведения доказательств

1. **Пошаговая реализация и коммиты ([`AGENTS.md`](../AGENTS.md), [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)):** создание данной документации не изменяет процент выполнения кода в `SUBTASKS.md`. Каждый срез реализации стартует только по явному разрешению владельца; локальный коммит создаётся строго после приёмки среза владельцем и прохождения всех проверок (`tsc`, `lint`, `build`, все тесты из корня репозитория с `0 skipped`, проверка барьера `R` и отсутствия секретов).
2. **SSOT доказательств ([`INDEX.md`](INDEX.md#3-правила-ведения-документации-для-этапов-p08p15)):** журнал многораундового zero-trust аудита документации ведётся в [`P09-AUDIT.md`](P09-AUDIT.md), а доказательства будущей кодовой приёмки фиксируются в [`SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md).
