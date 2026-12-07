[![P01 technical CI](https://github.com/Good-Eli/fixlevelup/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Good-Eli/fixlevelup/actions/workflows/ci.yml)
# FixLevelUp

**P07, ядро закрыто (16/16) и приняты `P07-ADM-UI`, Срез 1 `P07-VK`, Срез 1 `P07-MAX` и код раннеров `P07-MAX-LIVE` в композиции T.** [Пользовательские сценарии](docs/P07-SCENARIOS.md), [аудит совместимости](docs/P07-AUDIT.md), [план](docs/P07-PLAN.md) и [план разворота `D115–D123`](docs/PRODUCT-PIVOT-2026-12.md) определяют правила для общего backend, CRM, PWA и российских клиентских каналов. **P07-01a/b/c–P07-06a/b/c** (`025`–`042`, коммит `618d1e3`), **`P07-STORE`** (`043`) и **`P07-ADAPTER-CORE`** (`044`, коммит `6034f05`) приняты владельцем в изолированной композиции `T`; **07.12.2026 владелец принял в `T` реализацию `P07-ADM-UI`, Среза 1 `P07-VK`, кода раннеров `P07-MAX-LIVE` ([аудит каналов §21](docs/P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low)) и Среза 1 `P07-MAX` ([аудит](docs/SUBTASKS-EVIDENCE.md#acceptance-p07-max))** — изменения находятся в рабочем дереве без коммита; живые staging-прогоны `P07-MAX-LIVE`, код Среза 2 `P07-VK-ACTIVE` (`047`) и `P07-MINIAPP-UI` не начаты, `P07-TG` заморожен (`D115`); маршруты P05/P06/P07 изолированы в composition T (release composition R их не регистрирует); рабочая БД не мигрировалась, реальных ПД нет.

**Владелец принял реализацию `STAFF-PWA-CORE` (`045`) и `P04-EXT` (`046`) 07.12.2026 в изолированном контуре. Изменения находятся в рабочем дереве.** [Аудит и приёмка](docs/SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

FixLevelUp — платформа для организации заявок на ремонт бытовой техники: клиентский приём заявок, рабочее место менеджера, инструменты мастеров и коммуникация через подключаемые каналы. Проект рассчитан на одну компанию с возможностью последовательно запускать новые города; это не multi-tenant SaaS.

> **Текущее состояние:** приняты в synthetic / isolated `T` scope — **P01** (технический closeout с ограничениями), **P02** (6/6), **P03** (5/5), **P04** (4/4; [FULL ASTRA P04 — PASS](docs/P04-AUDIT.md)), **P05** (4/4; 27.11.2026, [evidence](docs/P05-EVIDENCE.md)), **P06** (4/4; [план и evidence](docs/P06-PLAN.md), follow-up remediation подтверждён technical Gate, T-only; до переноса в R обязателен полный DB dump + managed comment-slot restore). Навигатор по всем документам: [docs/INDEX.md](docs/INDEX.md).

## Статус этапов и приёмки

- **P01 — принят владельцем как технический closeout с ограничениями.** F01–F05 и F07 — PASS, F06 — PARTIAL; открытые F06 gates — в [Preflight P01](docs/P01-PREFLIGHT.md).
- **P02 — принят в согласованных границах (6/6).** Staff-auth/RBAC готовы на synthetic данных; первичная привязка сотрудника, выпуск web credential новому сотруднику и live Telegram E2E ещё не закрыты.
- **P03 — принят полностью (5/5, 22.11.2026 в synthetic scope).** Города, зоны, версии настроек/согласий, файловый карантин/READY (внутренний) и закрытые staff-формы CRM ([контракт P03-05](docs/P03-05-CONTRACT.md)); публичных файлов, intake и реальных ПД нет.
- **P04 — принят полностью (4/4, [FULL ASTRA P04 — PASS](docs/P04-AUDIT.md) 22.11.2026).** Типизированный каталог, правила/диапазоны, `BigInt`-расчёт, staff API и CRM-раздел каталога и цен на synthetic данных; реальный прайс не импортируется, Q06/Q09/Q10 открыты.
- **P05 — принят полностью (4/4, 27.11.2026 в synthetic scope).** F-сессии, intake, callback/repair/manual, READY attachments и typed wire в composition T ([P05 evidence](docs/P05-EVIDENCE.md)); release R маршруты не регистрирует.
- **P06 — закрыт (4/4 в composition T).** Реестр, карточка/комментарии, HMAC-поиск и дашборд ([план и evidence](docs/P06-PLAN.md)); follow-up DB-boundary, bounded scan и decrypt recheck проверены technical Gate, release R маршруты не регистрирует.
- **P07 — ядро закрыто (16/16 срезов принято: P07-01..06, `P07-STORE` `043`, `P07-ADAPTER-CORE` `044`) + приняты `P07-ADM-UI`, Срез 1 `P07-VK`, Срез 1 `P07-MAX` и код раннеров `P07-MAX-LIVE` (`07.12.2026` в `T`).** Коммиты `618d1e3` (`04`–`06`) и `6034f05` (`043`/`044`); реализации `P07-ADM-UI`, Среза 1 `P07-VK`, Среза 1 `P07-MAX` и кода раннеров `P07-MAX-LIVE` приняты `07.12.2026` после аудитов `PASS` (в рабочем дереве без коммита по [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md)); живые прогоны `P07-MAX-LIVE`, код Среза 2 `P07-VK-ACTIVE` (`047`) и перенос в `R` не выполнялись; `P07-TG` заморожен по `D115` ([план](docs/P07-PLAN.md)).
- **Production/live gates не закрыты:** TTY-проверка bootstrap/recovery, живой Telegram E2E и первичная привязка, доверенная HTTPS proxy-конфигурация, миграция 009 (необратима без остановки старых writers и backup) и согласование обработки реальных ПД.

Статусы и границы этапов ведутся в [Roadmap](docs/ROADMAP.md); подробный журнал подэтапов и доказательств — в [SUBTASKS](docs/SUBTASKS.md) и [SUBTASKS-EVIDENCE](docs/SUBTASKS-EVIDENCE.md). Успешный CI подтверждает только проверенный commit и не заменяет приёмку владельца или production gates.

## Технологический стек

Базовые версии ниже сверены с манифестами и lockfile на `8f0b204` (21.11.2026). В P03-04 добавлены прямые API runtime edges: `@aws-sdk/client-s3@3.1172.0` (принятый B) и `sharp@0.35.5` (принятый C/D/E); обе package identities уже присутствовали в lock graph.

| Область | Технологии |
|---|---|
| Runtime / package manager | Node.js 24.22.3, Corepack, pnpm 12.21.0 |
| Язык и качество | TypeScript 6.0.3, ESLint 10.15.0, typescript-eslint 8.73.0, Vitest 5.1.1 |
| Web | Next.js 16.4.6, React / React DOM 19.3.1 |
| API / worker | NestJS 12.5.1, Prisma 7.10.1, `pg` 8.23.1 |
| Mini App foundation | React 19.3.1, Vite 8.3.8, `@vitejs/plugin-react` 6.3.0 |
| Database | PostgreSQL 18.7 для локальной разработки и proofs |
| Object storage | Garage S3-compatible для локальной разработки и proofs |
| Browser proof | Playwright 1.65.1, Chromium / Firefox / WebKit |

Точные версии и весь граф зависимостей задаёт `pnpm-lock.yaml`. Не обновляйте отдельные пакеты вручную в обход lockfile и review.

## Структура репозитория

```text
apps/
  api/          NestJS API и worker; auth, RBAC, staff-операции, география, настройки/согласия, файловый lifecycle, каталог и расчёт цен, каталог-API, заявки P05, CRM P06 (реестр, карточка, поиск, дашборд) — только composition T
  web/          Next.js: техническая страница, закрытый раздел CRM (/crm/access и в T — /crm/requests, /crm/dashboard, /crm/preliminary, /crm/contact-tasks) и клиентские представления (/client, T)
  miniapp/      React/Vite клиентская шторка мессенджеров (/tg/files, /max/files, /max/request, /vk/files; план P07-VK-ACTIVE: /vk/request, /vk/app) при неизменном техническом стенде P01 на /
packages/
  tooling/             общие TypeScript/tooling настройки
  database-tooling/    Prisma CLI и проверки истории миграций
  storage-tooling/     S3-compatible dev tooling и backup/restore drill
  browser-tooling/     Playwright browser proof и RBAC-сценарий CRM
infra/
  dev-postgres/        изолированная локальная PostgreSQL
  dev-s3/              локальный Garage S3-compatible
  backup/              синтетический backup/restore drill
  linux-proof/         Linux runtime/reproducibility proof
  linux-integration/   Linux PostgreSQL/Garage integration proof
  browser-proof/       browser smoke proof
  ci/                  CI helper scripts и dependency/license/secret gates
  file-processing/     воркер обработки файлов: Dockerfile, ClamAV-сборки, launcher
  file-ledger/         отдельная PG-база ledger удалений и роли
  file-restore/        ресурсы restore-прогона
docs/                  индекс документации, архитектура, БД, API, решения, RBAC, roadmap, подэтапы, контракты P03–P07
info/                  исходные материалы проекта и отчёты
```

Навигатор по всем документам — [`docs/INDEX.md`](docs/INDEX.md); базовые контракты: `docs/ARCHITECTURE.md`, `docs/DATABASE.md`, `docs/API.md`, `docs/DECISIONS.md`, `docs/RBAC.md`.

## Требования

- Windows 11 или Linux для локальной разработки; CI использует `ubuntu-24.04`.
- Node.js **24.22.3** и Corepack.
- pnpm **12.21.0** — версия закреплена в `package.json`.
- Docker Engine / Docker Desktop с Compose для PostgreSQL, Garage и отдельных integration proofs.
- Для интеграционных DB/S3 проверок нужны отдельно созданные локальные credentials. Они не должны попадать в Git.

## Установка и базовые проверки

Пример для PowerShell из корня репозитория:

```powershell
$env:COREPACK_HOME = Join-Path $env:LOCALAPPDATA 'fixlevelup-tooling/corepack'
$env:COREPACK_ENABLE_AUTO_PIN = '0'
$env:COREPACK_DEFAULT_TO_LATEST = '0'
corepack pnpm --version
corepack pnpm install --frozen-lockfile --ignore-scripts --strict-peer-dependencies
```

Установка использует frozen lockfile и не запускает lifecycle scripts зависимостей. Не удаляйте `--ignore-scripts` и `--strict-peer-dependencies` без отдельного review.

Основные root scripts:

```powershell
corepack pnpm run lint
corepack pnpm run typecheck
corepack pnpm run build
corepack pnpm run test
corepack pnpm run check
```

`check` — полный quality gate: lint, typecheck и test (включая build). Часть DB/S3 tests требует подготовленных локальных PostgreSQL/Garage и credentials; сначала прочитайте соответствующие инструкции. Не запускайте destructive cleanup, `docker compose down -v`, `git clean` или сброс баз ради «починки» тестового окружения.

## Локальная инфраструктура

### PostgreSQL

Инструкция: [`infra/dev-postgres/README.md`](infra/dev-postgres/README.md).

Compose-файл: `infra/dev-postgres/compose.yaml`. Для нового окружения скопируйте `infra/dev-postgres/.env.example` в локальный `.env` рядом с compose-файлом и задайте новый случайный пароль. Dev endpoint опубликован только на loopback `127.0.0.1:55432`; база `fixlevelup_dev`. `.env` не коммитить.

### S3-compatible storage

Инструкция: [`infra/dev-s3/README.md`](infra/dev-s3/README.md).

Compose-файл: `infra/dev-s3/compose.yaml`. Секреты создаются локальными storage tooling scripts; шаблон переменных — `infra/dev-s3/.env.example`. Не копируйте реальные ключи в документацию, issues или CI logs.

### Backup / restore proof

[`infra/backup/README.md`](infra/backup/README.md) описывает synthetic logical backup/restore PostgreSQL и объектов. Это локальный тест на синтетических данных, а не production backup, off-host durability, PITR, encryption policy или измерение RPO/RTO.

## Приложения

- **API / worker:** [`apps/api/README.md`](apps/api/README.md). Health/readiness, технический outbox, web-аутентификация, серверная авторизация, staff- и roles-операции, административная география (`/api/v1/settings/service-cities/*`, `staff.geography.*` и [staff management P03-05](docs/P03-05-CONTRACT.md)) и read-only `/territory` для мастера. Бизнес-маршрутов заявок, каталога и расписания нет; реестр обработчиков outbox по-прежнему пуст. Auth-маршруты существуют только при `WEB_AUTH_ENABLED=1` с полной валидной конфигурацией, иначе `/auth/*` отсутствуют. Entrypoints не загружают `.env` автоматически; нужные переменные передаются окружением явно. Первый администратор создаётся консольной командой `staff:bootstrap`, пароль восстанавливается через `staff:recover`.
- **Web:** [руководство Web](apps/web/README.md). Техническая страница и закрытый раздел CRM `/crm/access` — «Сотрудники и доступ». Закрытые разделы P03-05 описаны в [руководстве Web](apps/web/README.md#p03-05-закрытые-формы-crm-synthetic). Серверный HTML — только оболочка: данные приходят после проверки CRM-сессии. Для UI и `/api/v1` нужен один HTTPS origin; браузер не подключается к БД, а Next не заменяет серверную авторизацию Nest.
- **Mini App:** [`apps/miniapp/README.md`](apps/miniapp/README.md). Технический React/Vite target. Серверная проверка `initData` и обмен на сессию мастера реализованы в API (P02-05), но сам интерфейс Mini App их пока не вызывает: Telegram SDK и рабочий экран мастера не подключены.

## CI и evidence

Workflow: [`.github/workflows/ci.yml`](.github/workflows/ci.yml). Он запускает Linux proof, Linux PostgreSQL/Garage integration, browser proof и dependency/license/lockfile/secret gates. Актуальные номера CI runs, exact-SHA и результаты прогонов фиксируются в [`docs/SUBTASKS-EVIDENCE.md`](docs/SUBTASKS-EVIDENCE.md) и профильных файлах `P0*-EVIDENCE.md` / `P0*-AUDIT.md`.

Политика и ограничения dependency/license gate: [`infra/ci/DEPENDENCIES.md`](infra/ci/DEPENDENCIES.md). В частности, technical license inventory не является legal approval; отдельный review текущих исключений находится в [`docs/THIRD_PARTY_LICENSE_REVIEW.md`](docs/THIRD_PARTY_LICENSE_REVIEW.md). F06 остаётся PARTIAL до фактического deployment SBOM, notices и legal distribution review.

## Документация и план

- [Навигатор документации (точка входа)](docs/INDEX.md)
- [Протокол локальных коммитов](docs/COMMIT-PROTOCOL.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Database model](docs/DATABASE.md)
- [API contracts](docs/API.md)
- [Decisions](docs/DECISIONS.md)
- [RBAC сотрудников](docs/RBAC.md)
- [Roadmap](docs/ROADMAP.md)
- [Подэтапы: прогресс и трудоёмкость](docs/SUBTASKS.md)
- [Доказательства приёмок](docs/SUBTASKS-EVIDENCE.md)
- [P01 Preflight](docs/P01-PREFLIGHT.md)
- [План P07](docs/P07-PLAN.md)
- [Changelog](CHANGELOG.md)
- [Third-party license review](docs/THIRD_PARTY_LICENSE_REVIEW.md)

## Security / secrets

Не коммитьте `.env`, credentials, database dumps, Garage keys, backups, real customer data или raw CI artifacts. Используйте `.env.example` как список имён переменных, а не как источник credentials. Публичный репозиторий не означает разрешение публиковать дополнительные сведения об операционной среде.

## Roadmap boundary

Открытие каждого этапа или подэтапа требует отдельного поручения владельца; автоматического перехода между этапами нет. Приёмка в synthetic scope или в изолированной композиции `T` не равна переносу в release composition `R` и не означает готовность к production. Детальная хронология приёмок ведётся в [`docs/SUBTASKS-EVIDENCE.md`](docs/SUBTASKS-EVIDENCE.md).
