# Навигатор документации FixLevelUp

Точка входа для быстрого ориентирования в проекте без чтения крупных файлов целиком.

## 1. Текущее состояние (коротко)

- **Принято в synthetic / isolated `T` scope:** `P01` (technical closeout, `F06` partial), `P02` (6/6), `P03` (5/5), `P04` (4/4), `P05` (4/4), `P06` (4/4; follow-up remediation подтверждён technical Gate, T-only).
- **Активный этап — `P07` (16/16 срезов принято, ядро закрыто):** приняты `P07-01a/b/c` (01.12.2026), `P07-02a/b` (02.12.2026), `P07-03a/b` (03.12.2026, PR #6 `17737f8` + remediation), **`P07-04a/b/c`** (04.12.2026, миграции `036`–`037`), **`P07-05a/b`** (04.12.2026, миграции `038`–`039`) и **`P07-06a/b/c`** (04.12.2026, миграции `040`–`042`) в изолированной композиции `T`; реализация `04`/`05`/`06` закоммичена (`618d1e3`). **`P07-STORE` (`043`) и `P07-ADAPTER-CORE` (`044`) приняты владельцем 06.12.2026** (реализация закоммичена `6034f05`, регрессии аудита — отдельным коммитом). Код адаптеров `P07-VK`/`P07-MAX` и live-приёмка не начаты; `P07-TG` заморожен решением `D115`.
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
- **Контракты ядра и платформ:** [`P07-CORE-CONTRACT.md`](P07-CORE-CONTRACT.md), [`P07-ADAPTER-CONTRACT.md`](P07-ADAPTER-CONTRACT.md), [`P07-PLATFORMS.md`](P07-PLATFORMS.md), [`P07-PLATFORM-FACTS.md`](P07-PLATFORM-FACTS.md), [`P07-PLATFORM-QUESTIONS.md`](P07-PLATFORM-QUESTIONS.md).
- **Канальные спецификации и контракты:** [`P07-TG-SPEC.md`](P07-TG-SPEC.md), [`P07-TG-CONTRACT.md`](P07-TG-CONTRACT.md), [`P07-VK-SPEC.md`](P07-VK-SPEC.md), [`P07-VK-CONTRACT.md`](P07-VK-CONTRACT.md), [`P07-MAX-SPEC.md`](P07-MAX-SPEC.md), [`P07-MAX-CONTRACT.md`](P07-MAX-CONTRACT.md), [`P07-MAX-LIVE-SPEC.md`](P07-MAX-LIVE-SPEC.md), [`P07-MAX-LIVE-CONTRACT.md`](P07-MAX-LIVE-CONTRACT.md), [`P07-CHANNELS-AUDIT.md`](P07-CHANNELS-AUDIT.md).
- **Облачное дублирование (`P07-STORE`):** [`P07-STORE-SPEC.md`](P07-STORE-SPEC.md), [`P07-STORE-CONTRACT.md`](P07-STORE-CONTRACT.md), [`P07-STORE-AUDIT.md`](P07-STORE-AUDIT.md).
- **Срезы и аудиты:** `P07-01..06-SPEC.md` ([`01`](P07-01-SPEC.md), [`02`](P07-02-SPEC.md), [`03`](P07-03-SPEC.md), [`04`](P07-04-SPEC.md), [`05`](P07-05-SPEC.md), [`06`](P07-06-SPEC.md)), `P07-01..06-CONTRACT.md` ([`01`](P07-01-CONTRACT.md), [`02`](P07-02-CONTRACT.md), [`03`](P07-03-CONTRACT.md), [`04`](P07-04-CONTRACT.md), [`04C`](P07-04C-CONTRACT.md), [`05`](P07-05-CONTRACT.md), [`06`](P07-06-CONTRACT.md)), аудиты [`P07-03-AUDIT.md`](P07-03-AUDIT.md), [`P07-04-AUDIT.md`](P07-04-AUDIT.md), [`P07-05-AUDIT.md`](P07-05-AUDIT.md) и [`P07-06-AUDIT.md`](P07-06-AUDIT.md).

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
