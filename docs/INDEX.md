# Навигатор документации FixLevelUp

Точка входа для быстрого ориентирования в проекте без чтения крупных файлов целиком.

## 1. Текущее состояние (коротко)

- **Принято в synthetic / isolated `T` scope:** `P01` (technical closeout, `F06` partial), `P02` (6/6), `P03` (5/5), `P04` (4/4), `P05` (4/4), `P06` (4/4; follow-up remediation подтверждён technical Gate, T-only).
- **`P07` закрыт по MAX (`09.12.2026`): 16/16 срезов ядра + приняты `P07-ADM-UI`, Срез 1 `P07-VK`, Срез 1 `P07-MAX`, код раннеров `P07-MAX-LIVE` и живые приёмки `MAX`/`VK` в `T`:** приняты `P07-01a/b/c` (01.12.2026), `P07-02a/b` (02.12.2026), `P07-03a/b` (03.12.2026, PR #6 `17737f8` + remediation), **`P07-04a/b/c`** (04.12.2026, миграции `036`–`037`), **`P07-05a/b`** (04.12.2026, миграции `038`–`039`) и **`P07-06a/b/c`** (04.12.2026, миграции `040`–`042`) в изолированной композиции `T`; реализация `04`/`05`/`06` закоммичена (`618d1e3`). **`P07-STORE` (`043`) и `P07-ADAPTER-CORE` (`044`) приняты владельцем 06.12.2026** (`6034f05` + регрессии аудита `a925339`). **07.12.2026 владелец принял в изолированной композиции `T` реализацию `P07-ADM-UI`, Среза 1 `P07-VK` (`apps/api/src/channels/vk/*`, `/vk/files`), кода раннеров `P07-MAX-LIVE` (`apps/api/src/channels/live/*`, `t-worker.ts`; [аудит и приёмка](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), CI-порог `1497`) и Среза 1 `P07-MAX` ([аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-p07-max))** — изменения находятся в рабочем дереве до `09.12.2026`. **`09.12.2026` живые прогоны `P07-MAX-LIVE` выполнены на реальном staging-стенде: `MAX` и `VK` — `PASS`** (`MAX-L1..L5 = PASS`, `MAX-L6 = NOT_READY`; `VK-L1..L5 = PASS`), оба канала `ready: true`, приёмки действительны до `09.03.2027`; **`MAX` опубликован в каталоге**, `VK` намеренно оставлен в режиме `D105` и **не опубликован**. **Не начаты:** код Среза 2 `P07-VK-ACTIVE` (миграция `047`) и отдельного UI-среза `P07-MINIAPP-UI` ([спецификация](P07-MINIAPP-UI-SPEC.md), [контракт](P07-MINIAPP-UI-CONTRACT.md) ред. `1.10`); `P07-TG` заморожен решением `D115`.
- **Владелец принял реализацию `STAFF-PWA-CORE` (`045`) и `P04-EXT` (`046`) 07.12.2026 в изолированном контуре. Изменения находятся в рабочем дереве.** [Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).
- **Поворот 06.12.2026 (`D115–D123`, [`PRODUCT-PIVOT-2026-12.md`](PRODUCT-PIVOT-2026-12.md)):** по решениям владельца **`P07-TG`, `P09B-MTG` и `P10` (TG Mini App) переведены в `FROZEN / DEFERRED`** (блокировки и `152-ФЗ`; Telegram удерживается в `A-off`). Целевой контур: Сайт + необязательное клиентское PWA «Сервисная книжка», ВК (группа + VK Mini App + чат), MAX (шторка/мини-приложение + чат), телефон с голосовым кодом (`0 ₽`), единое рабочее PWA сотрудников (`STAFF_PWA`: мастер/менеджер/админ), гарантийные талоны `6–12 мес`, предвизитная наценка мастера с авто-округлением + показательные скидки и двухрежимная реферальная программа.
- **Границы:** клиентские адаптеры и live-приёмка каналов не подключены; `release composition R` не регистрирует маршруты `P05`/`P06`/`P07`; рабочая БД не мигрировалась, реальных ПД нет, production deployment не выполнен.

## 2. Карта документации

### Операционные и статусные файлы
- [`AGENTS.md`](../AGENTS.md) — постоянные правила работы агентов, запреты и формат блока «Прогресс по этапам».
- [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md) — обязательный пошаговый протокол проверок до и после локального коммита.
- [`ROADMAP.md`](ROADMAP.md) — дорожная карта этапов `P00–P15`, оговорки приёмки, DoD и критерии.
- [`PRODUCT-PIVOT-2026-12.md`](PRODUCT-PIVOT-2026-12.md) — сводная спецификация и план внедрения от `06.12.2026` (`D115–D123`: российские каналы, PWA сотрудников, «Сервисная книжка», гарантии, наценка/скидки, реферальная программа).
- [`SUBTASKS.md`](SUBTASKS.md) — журнал подэтапов, прогресс и трудоёмкость.
- [`SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md) — детальные доказательства приёмок, SHA и прогоны.
- [`README.md`](../README.md) — стек, структура репозитория, команды установки/проверок и локальная инфраструктура.
- [`CHANGELOG.md`](../CHANGELOG.md) — хронология изменений.

### Ядро системы (читать точечно по заголовкам и диапазонам строк)
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — архитектура сервисов и границы `R`/`T`.
- [`DATABASE.md`](DATABASE.md) — модель данных и миграции.
- [`API.md`](API.md) — HTTP-контракты и OpenAPI.
- [`DECISIONS.md`](DECISIONS.md) — принятые архитектурные и продуктовые решения (`§20–§21` и др.).
- [`RBAC.md`](RBAC.md) — роли, права и матрица доступа сотрудников.
- [`THIRD_PARTY_LICENSE_REVIEW.md`](THIRD_PARTY_LICENSE_REVIEW.md) — review лицензий и исключений (`F06`).
- [`F07-LOCAL-GIT-IDENTITY.md`](F07-LOCAL-GIT-IDENTITY.md) — локальная политика Git identity (`F07`).

### Активный этап `P07` (Channels core, identity, routing, adapters)
- **Базовые:** [`P07-PLAN.md`](P07-PLAN.md) (порядок срезов), [`P07-capability-map.md`](P07-capability-map.md), [`P07-SCENARIOS.md`](P07-SCENARIOS.md), [`P07-AUDIT.md`](P07-AUDIT.md), [`P07-IDENTITY.md`](P07-IDENTITY.md), [`P07-OPERATIONS.md`](P07-OPERATIONS.md).
- **Контракты ядра и платформ:** [`P07-CORE-CONTRACT.md`](P07-CORE-CONTRACT.md), [`P07-ADAPTER-CONTRACT.md`](P07-ADAPTER-CONTRACT.md) (ред. `0.12`), [`P07-PLATFORMS.md`](P07-PLATFORMS.md), [`P07-PLATFORM-FACTS.md`](P07-PLATFORM-FACTS.md), [`P07-PLATFORM-QUESTIONS.md`](P07-PLATFORM-QUESTIONS.md).
- **Канальные спецификации и контракты:** [`P07-TG-SPEC.md`](P07-TG-SPEC.md), [`P07-TG-CONTRACT.md`](P07-TG-CONTRACT.md), [`P07-VK-SPEC.md`](P07-VK-SPEC.md) (ред. `1.13`, принята владельцем `07.12.2026` — документация `P07-VK-ACTIVE`), [`P07-VK-CONTRACT.md`](P07-VK-CONTRACT.md) (ред. `1.13`, принят владельцем `07.12.2026`, Срез 2 `P07-VK-ACTIVE` — миграция `047`), [`P07-MAX-SPEC.md`](P07-MAX-SPEC.md), [`P07-MAX-CONTRACT.md`](P07-MAX-CONTRACT.md) (ред. `1.4`), [`P07-MAX-LIVE-SPEC.md`](P07-MAX-LIVE-SPEC.md) (ред. `1.10`, принята `06.12.2026`), [`P07-MAX-LIVE-CONTRACT.md`](P07-MAX-LIVE-CONTRACT.md) (ред. `1.10`, актуализирован `07.12.2026` под `VK-L5` `vkCrossChannelPolicyVerdict`), [`P07-MINIAPP-UI-SPEC.md`](P07-MINIAPP-UI-SPEC.md) и [`P07-MINIAPP-UI-CONTRACT.md`](P07-MINIAPP-UI-CONTRACT.md) (документация ред. `1.10` подготовлена к приёмке `07.12.2026`, код не начат — визуальный Mini App UI «Сервисной книжки» `/vk/app` + `/max/app` и Mini App BFF), [`P07-CHANNELS-AUDIT.md`](P07-CHANNELS-AUDIT.md).
- **Облачное дублирование (`P07-STORE`):** [`P07-STORE-SPEC.md`](P07-STORE-SPEC.md), [`P07-STORE-CONTRACT.md`](P07-STORE-CONTRACT.md), [`P07-STORE-AUDIT.md`](P07-STORE-AUDIT.md).
- **Срезы и аудиты:** `P07-01..06-SPEC.md` ([`01`](P07-01-SPEC.md), [`02`](P07-02-SPEC.md), [`03`](P07-03-SPEC.md), [`04`](P07-04-SPEC.md), [`05`](P07-05-SPEC.md), [`06`](P07-06-SPEC.md)), [`P07-ADM-UI-SPEC.md`](P07-ADM-UI-SPEC.md) (ред. `1.5`, принята `06.12.2026`, вкладка CRM «Настройки → Клиентские каналы»), `P07-01..06-CONTRACT.md` ([`01`](P07-01-CONTRACT.md), [`02`](P07-02-CONTRACT.md), [`03`](P07-03-CONTRACT.md), [`04`](P07-04-CONTRACT.md), [`04C`](P07-04C-CONTRACT.md), [`05`](P07-05-CONTRACT.md), [`06`](P07-06-CONTRACT.md)), аудиты [`P07-03-AUDIT.md`](P07-03-AUDIT.md), [`P07-04-AUDIT.md`](P07-04-AUDIT.md), [`P07-05-AUDIT.md`](P07-05-AUDIT.md) и [`P07-06-AUDIT.md`](P07-06-AUDIT.md).

### Документация этапов разворота `D115–D123` (реализации `045–046` приняты 07.12.2026)
- **`STAFF-PWA-CORE` (миграция `045`, расширение `P02` + `P08A`):** [`STAFF-PWA-CORE-SPEC.md`](STAFF-PWA-CORE-SPEC.md) (ред. `1.6`, принята `06.12.2026`, `STAFF_PWA`, `Web Push` без ПДн, «Сервисная книжка», голосовой код `А1.2`), [`STAFF-PWA-CORE-CONTRACT.md`](STAFF-PWA-CORE-CONTRACT.md) (ред. `1.6`, принят `06.12.2026`, DDL `045`, HTTP/RBAC/SW/тесты).
- **`P04-EXT` (миграция `046`, расширение каталога и политик `P04`):** [`P04-EXT-SPEC.md`](P04-EXT-SPEC.md) (ред. `1.4`, принята `06.12.2026`, гарантия `6–12 мес`, наценка мастера и авто-округление позиций, показательные кнопки скидок, двухрежимная реферальная программа), [`P04-EXT-CONTRACT.md`](P04-EXT-CONTRACT.md) (ред. `1.4`, принят `06.12.2026`, DDL `046`, `p046Columns`, pure-движок `v2`, OpenAPI, CRM UI).

### Документация этапа `P08` (сайт, «Сервисная книжка», формы и live-приёмка; код не начат)
- **План и аудит:** [`P08-PLAN.md`](P08-PLAN.md) (ред. `1.9`, декомпозиция `P08A-01..04` и `P08B-01..03`, гейты `P09A`, `M-LIVE` и `Q24-CALLBACK-ONLY`), [`P08-AUDIT.md`](P08-AUDIT.md) (журнал независимого zero-trust аудита документации).
- **Инженерная готовность (`P08A`, композиция `T`):** [`P08A-SPEC.md`](P08A-SPEC.md) (ред. `1.9`, 10 блоков §4.2, быстрая и 7-шаговая формы, каталог каналов, «Сервисная книжка» `D116`, голосовой код `А1.2`, реферальный вход `D123`, `152-ФЗ`), [`P08A-CONTRACT.md`](P08A-CONTRACT.md) (ред. `1.9`, миграция `p08a_referral_intake`, `public-site`, файловый мост `F`-сессии и CRM-чтение фото, `channel-links*`, порт `P09A`), [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md) (ред. `1.9`, маршруты `apps/web`, SEO/`noindex`, граница `R`/`T` и матрица тестов `P08A`).
- **Live и release-приёмка (`P08B`, допуск в `R`):** [`P08B-SPEC.md`](P08B-SPEC.md) (ред. `1.9`, профили `M-LIVE` и `Q24-CALLBACK-ONLY`, живые пути Сайт/ВК/MAX/`А1.2`, удержание `TG` в `A-off` `D115`), [`P08B-CONTRACT.md`](P08B-CONTRACT.md) (ред. `1.9`, preflight БД/контента/`A–E`, матрица 69 сценариев, допуск в `R`, SEO/`noindex`, HAR-аудит `152-ФЗ`).

### Документация этапа `P09` (расписание, визиты, мастерская и мобильное PWA менеджера; код не начат)
- **План и аудит (`D124–D130`):** [`P09-PLAN.md`](P09-PLAN.md) (ред. `1.6`, декомпозиция `P09A-01..03`, `P09B-01..04`, `P09B-MPWA-01..03`, закрытие `Q04/Q05/Q10/Q12/Q18/Q19`, монотонная очередь миграций вперёд `P07-VK-ACTIVE`), [`P09-AUDIT.md`](P09-AUDIT.md) (журнал независимого zero-trust аудита документации).
- **Окна, смены и доступность (`P09A`, композиция `T`):** [`P09A-SPEC.md`](P09A-SPEC.md) (ред. `1.6`, переключатель сайта `LIVE_CAPACITY` / `STANDARD_WINDOWS` `D124`, ориентиры длительности по симптому/категории, 8 факторов, `sweep-line` `[)`, тарифные зоны `Q10`/`D129`), [`P09A-CONTRACT.md`](P09A-CONTRACT.md) (ред. `1.6`, миграция `20261212000100_p09a_scheduling_availability`, 11 таблиц, RBAC `schedule.*` + `withScheduling`, пины `legacy-readiness.ts`, `PUBLIC_AVAILABILITY_PORT` `J-01`).
- **Назначения, версии визитов и мастерская (`P09B`, композиция `T`):** [`P09B-SPEC.md`](P09B-SPEC.md) (ред. `1.6`, 3 кнопки мастера и `ExtendActiveVisit` `D125`, защита перед `Depart` `D126`, электронная памятка при заборе платы/техники в мастерскую и прямой выезд на установку от мастера `D127`, 4 ступени ПДн и `DO_NOT_CALL` `D128`), [`P09B-CONTRACT.md`](P09B-CONTRACT.md) (ред. `1.6`, миграция `20261212000200_p09b_appointments_dispatch`, 9 таблиц вкл. `request_staff_files`, `request_effect_guard`, `WF-R2`), [`P09B-API-CONTRACT.md`](P09B-API-CONTRACT.md) (ред. `1.6`, разделённые по акторам HTTP API, `R`-safe `RouteFamilyPolicy` `skipBodyParser`/`matches`, upload/стрим файлов `Q12`, карточки `LivingCard` ВК/MAX, оживление `P06`).
- **Мобильное рабочее место менеджера (`P09B-MPWA`, `zero-DDL`, взамен `FROZEN P09B-MTG`):** [`P09B-MPWA-SPEC.md`](P09B-MPWA-SPEC.md) (ред. `1.6`, полнофункциональный мобильный пульт `/staff/manager/*`, включая редактирование месячных смен и отпусков `D129`, веерные `Web Push` без ПДн и сигнал `ACK_OVERDUE`), [`P09B-MPWA-CONTRACT.md`](P09B-MPWA-CONTRACT.md) (ред. `1.6`, 13 типов `StaffNotificationEventType` + `max-alert-bridge.ts` + `sw.js`, `AckSlaMonitor`, маршруты `apps/web` и тесты).

### Архив принятых этапов (открывать только при регрессии или сверке)
- `P01`: [`P01-PREFLIGHT.md`](P01-PREFLIGHT.md).
- `P03`: [`P03-02-ACCESS.md`](P03-02-ACCESS.md), [`P03-03-CONTRACT.md`](P03-03-CONTRACT.md), `P03-04-*` ([`PLAN`](P03-04-PLAN.md), [`CONTRACT`](P03-04-CONTRACT.md), [`B2`](P03-04B2-CONTRACT.md), [`CDE`](P03-04CDE-CONTRACT.md)), [`P03-05-PLAN.md`](P03-05-PLAN.md), [`P03-05-CONTRACT.md`](P03-05-CONTRACT.md), [`P03-AUDIT.md`](P03-AUDIT.md).
- `P04`: [`P04-PLAN.md`](P04-PLAN.md), `P04-01..04-CONTRACT.md`, [`P04-AUDIT.md`](P04-AUDIT.md).
- `P05`: [`P05-PLAN.md`](P05-PLAN.md), `P05-01..04-CONTRACT.md`, [`P05-WIRE.md`](P05-WIRE.md), [`P05-EVIDENCE.md`](P05-EVIDENCE.md).
- `P06`: [`P06-PLAN.md`](P06-PLAN.md).

## 3. Правила ведения документации для этапов `P08–P15`

1. **SSOT для evidence:** подробные SHA коммитов, номера CI runs, списки тестов и логи прогонов фиксировать в одном профильном месте (`docs/SUBTASKS-EVIDENCE.md` или `docs/P0X-EVIDENCE.md` / `docs/P0X-AUDIT.md`). Не дублировать их простынями в `README.md` и шапке `docs/ROADMAP.md`.
2. **Краткость верхнего уровня:** в `README.md` и шапке `docs/ROADMAP.md` держать 1–2 строки статуса на закрытый этап плюс компактный блок текущего активного этапа со ссылками.
3. **Модульность контрактов:** новые спецификации и контракты разбивать по подэтапам/срезам (ориентир ~15–30 KB на файл, по образцу `P07-01..06-SPEC.md`), избегая монолитов >100 KB.
4. **Актуальность индекса:** при переходе на новый этап или добавлении верхнеуровневых документов обновлять [`docs/INDEX.md`](INDEX.md).
