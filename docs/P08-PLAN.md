# P08 — план реализации сайта, клиентского PWA «Сервисная книжка» и live-приёмки (`P08A` / `P08B`)

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код P08A / P08B не начат).** План учитывает разворот от `06.12.2026` (`D115–D123`, [`PRODUCT-PIVOT-2026-12.md`](PRODUCT-PIVOT-2026-12.md)), решения `D124–D130` от `07.12.2026` ([`DECISIONS.md`](DECISIONS.md), [`P09-PLAN.md`](P09-PLAN.md)), заморозку Telegram (`P07-TG` в `A-off`, `TELEGRAM_AUTH_ENABLED=0`), принятые в рабочем дереве срезы `P07-ADM-UI`, Срез 1 `P07-VK`, Срез 1 `P07-MAX`, код раннеров `P07-MAX-LIVE`, `STAFF-PWA-CORE` (`045`) и `P04-EXT` (`046`), а также принятую документацию `P07-VK-ACTIVE` и пакет `P09`.

[Журнал аудита P08](P08-AUDIT.md) · [Спецификация P08A](P08A-SPEC.md) · [Серверный контракт P08A](P08A-CONTRACT.md) · [UI-контракт P08A](P08A-UI-CONTRACT.md) · [Спецификация P08B](P08B-SPEC.md) · [Контракт P08B](P08B-CONTRACT.md) · [План разворота 06.12.2026](PRODUCT-PIVOT-2026-12.md)

---

## 1. Назначение этапа и жёсткое разделение P08A и P08B (S3, m12)

Этап `P08` реализует мобильный сайт, клиентское PWA **«Сервисная книжка»** и сквозную приёмку клиентских обращений до CRM/`STAFF_PWA`. По требованиям `S3` и `m12` этап разделён на `P08A` (инженерная готовность в `T` без живых токенов ВК/MAX и без выдачи UI за рабочий *no-call*) и `P08B` (live/release-приёмка реальных путей до CRM/менеджера).

### Сравнительная граница P08A и P08B

| Критерий | `P08A` (Engineering) | `P08B` (Live и Release) |
|---|---|---|
| **Цель** | Сборка и проверка сайта, форм, HTTP-мостов и PWA в `T` | Подтверждение живых путей до CRM/менеджера и открытие `R` |
| **Композиция** | Изолированная `T` | Staging live-прогоны и релизная `R` (без `src/channels/telegram`) |
| **Каналы / фикстуры** | Синтетические фикстуры каталога (`0 / 1 / 2 / 3`, удержание `TG` вне выдачи по `D115`), реальный `P09A`; без токенов ВК/MAX | Реальный `P07-ADM`: `M-LIVE` (`1..2` активных российских мессенджера `VK`, `MAX` с `A-enabled ∧ B ∧ C-tech ∧ C-live ∧ D`) либо `Q24-CALLBACK-ONLY` (`0`, `items: []`); `TG` в `A-off` |
| **Миграции БД** | 1 аддитивная миграция (`20261213000100_p08a_referral_intake`, `head + 1`) | `0` DDL-миграций |
| **Критерий DoD** | `tsc` + `lint` + `build` + unit/contract/a11y/mobile/E2E в `T`, `152-ФЗ`, барьер `R` сохранён | Preflight контента/юристики/политик `046`, live-матрица до CRM, первичный HAR `152-ФЗ` и UX-одобрение владельца со скриншотами на staging (до `R`), контрольная верификация `R`/SEO и запись в `SUBTASKS-EVIDENCE.md` |
| **Что НЕ доказывает** | Не доказывает работу живого ВК/MAX, *no-call* выпуск и допуск к реальным ПДн | Не включает талоны `P13`, начисление/выплату рефбонусов `P13`, сметы `P11` и dispatch `P09B` |

### Переиспользуемая база предшественников

* **`P07-ADAPTER-CORE` (`044`):** посадочная `/channels` (`D112`), `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`, вилки цен по симптомам и порог `express_threshold_minutes` (`D114`).
* **`STAFF-PWA-CORE` (`045`):** `/client/manifest.webmanifest`, локальный `/sw.js`, `/offline`, `/client`, `<InstallBanner />` (`D116`), экран `/client/verify-phone` + `POST /api/v1/public/preliminary-intakes` и `GET .../status` (`D117` / `А1.2`), каркас `/client/warranty/[token]` + `GET /api/v1/public/warranty-cards/:token` (`503 NOT_READY` до `P13`), проверка [`staff-pwa-152fz.test.ts`](../apps/web/tests/staff-pwa-152fz.test.ts).
* **`P04-EXT` (`046`):** реферальные политики в `foundation.pricing_policy_versions` и `buildReferralPolicySnapshot` ([`referral.ts`](../apps/api/src/pricing/engine/referral.ts), `D123`).

### Вне scope P08A и P08B

`P07-MINIAPP-UI` (`/vk/app`, `/max/app` — отдельный UI-срез), `P09B`/`P09B-MPWA` (dispatch и кабинет менеджера), `P10` (`/staff/master/*`, наценка `D121`), `P11A/B` (сметы и округление), `P12` (отчёты, показательные скидки `D122`, оплаты), `P13` (выпуск талонов `D120`, выдача рефкодов и выплаты/бонусы `D123`), `P13P`/`P14`/`P15`.

---

## 2. Граф зависимостей, гейты готовности и место в цепочке миграций

### Граф зависимостей P08A и P08B

```mermaid
flowchart TB
  P03["P03: Приватные файлы F-ветви (T)"]
  P04["P04 + P04-EXT 046: Вилки цен и рефполитика (T)"]
  P05["P05: Заявки, F-сессия, coverage, intake (T)"]
  P07["P07 core + 044: Каналы и /channels (T)"]
  PWA["STAFF-PWA-CORE 045: /client, /sw.js, А1.2 (T)"]
  UX["P00-UX: Макеты и mobile flows (принят J-05)"]
  P09A["P09A: Смены и поиск окон (НЕ НАЧАТ, гейт J-01)"]

  S1["P08A-01: БД рефвхода, public-site API, F-мост"]
  S2["P08A-02: Лендинг /, /legal, callback, ?ref=, А1.2"]
  S3["P08A-03: 7-шаговый /request, pairing, P09A, фото"]
  S4["P08A-04: Контрактные, a11y, mobile и E2E тесты в T"]

  ADM["P07-ADM + контент: Каталог, город, юрдоки, Авито"]
  MLIVE["Профиль M-LIVE: VK 047 и/или MAX + P07-MAX-LIVE"]
  Q24["Профиль Q24-CALLBACK-ONLY: Явное решение"]
  CRM["P06 CRM + STAFF_PWA: Очереди заявок и А1.2"]
  TG["P07-TG FROZEN: A-off и TELEGRAM_AUTH_ENABLED=0 (D115)"]

  P08B["P08B-01..03: Preflight, live-прогоны, релиз R и SEO"]

  P03 --> S1
  P04 --> S1
  P05 --> S1
  P07 --> S1
  PWA --> S2
  UX --> S2
  S1 --> S2
  S2 --> S3
  P09A --> S3
  S3 --> S4

  S4 --> P08B
  ADM --> P08B
  MLIVE -. "живой канал" .-> P08B
  Q24 -. "callback-only" .-> P08B
  CRM --> P08B
  TG -. "A-off D115" .-> P08B
```

### Гейты зависимостей (на 07.12.2026)

| Зависимость | Фактический статус (`07.12.2026`) | Влияние на `P08A` / `P08B` |
|---|---|---|
| **`P00-UX`** | `✅ принят` (`SUBTASKS.md`, `J-05`) | Разблокирует UX-вёрстку `P08A-02`/`03` |
| **`P03`, `P04`+`046`, `P05`, `P06`, `P07`+`044`+`P07-ADM-UI`, `045`** | `✅ приняты в T` (`045`, `046`, `P07-ADM-UI`, Срез 1 `VK`/`MAX`, раннеры `MAX-LIVE` в рабочем дереве без коммита) | Обеспечивают автономный старт `P08A-01` и `P08A-02` |
| **`P09A`** (окна/смены/доступность) | `⬜ не начат` | **Жёсткий гейт** для `P08A-03` и закрытия `P08A` (`ADR12`, `J-01`: запрещены фиктивные слоты в prod; `P08A-01`/`02` не блокирует) |
| **`P07-VK-ACTIVE` (`047`)** | `📄 документация принята 07.12.2026`, код не начат | **Не** блокирует `P08A`; обязателен для `M-LIVE` в `P08B` при публикации ВК |
| **`P07-MAX-LIVE`** | `🔧 раннеры в T`, живые прогоны `Q22`/`Q21` не начаты | **Не** блокирует `P08A`; обязателен для `M-LIVE` в `P08B` при публикации MAX |

### Место в цепочке миграций БД (`D130`)

* Закоммиченная голова: **`044`** (`20261208000100_p07_channel_adapter_runtime`). В рабочем дереве: **`045`** (`20261209000100_staff_pwa_core`) и **`046`** (`20261210000100_p04_ext_warranty_markup_referral`).
* По решению владельца **`D130`** ([`DECISIONS.md:750`](DECISIONS.md#L750)) для всех ещё не начатых срезов действует правило **строго монотонных штампов каталогов миграций (`> текущего P07_HEAD`)**, сохраняющее лексикографическую сортировку `launch.mjs:135`: канонический порядок — `P09A` (`20261212000100_p09a_scheduling_availability`) → `P09B` (`20261212000200_p09b_appointments_dispatch`) → **`P08A-01`** (**`20261213000100_p08a_referral_intake`**), а `P07-VK-ACTIVE` при старте после закрытия живого `Q22` получает следующий свободный монотонный штамп `head + 1` (например `20261214000100_p07_vk_active_unblock`, либо `20261211000100` только при старте до `P09A`); аналогично, если `P08A-01` стартует автономно раньше `P09A`, последующие миграции получают штампы строго `> P07_HEAD` без нарушения `001..head`. **`P08B`:** `0` DDL-миграций.

---

## 3. Декомпозиция по срезам (P08A-01..04 и P08B-01..03)

> **Привязка контрактов `P08A`:** срез `P08A-01` и серверная часть `P08A-03` (`channel-links*`, порт `PUBLIC_AVAILABILITY_PORT` / `POST /api/v1/public/availability/search`) описаны в [`P08A-CONTRACT.md`](P08A-CONTRACT.md), а фронтенд, PWA-границы, изоляция `R`/`T` и тесты срезов `P08A-02..04` — в [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md).

### Инженерные срезы P08A (композиция T)

| Срез | Зависимости | Состав и привязка контрактов | Проверки |
|---|---|---|---|
| **`P08A-01`** | `P03`, `P04`+`046`, `P05`, `P07`+`044` (без `P09A`) | **Контракт:** [`P08A-CONTRACT.md`](P08A-CONTRACT.md).<br>1. Аддитивная DDL `20261213000100_p08a_referral_intake`: `customer_referral_codes`, `preliminary_referral_attributions`, `request_referral_attributions` (`buildReferralPolicySnapshot`).<br>2. Модуль публичного чтения `apps/api/src/public-site/*` (`SINGLE_CITY`, лендинг, вилки, юрдоки, превью рефкода и цены).<br>3. Публичный файловый HTTP-мост и CRM-чтение вложений `apps/api/src/files/public-http/*` (`upload-policy`, `upload-intents*` для `F`-сессии + `GET /api/v1/requests/:id/attachments*` для `M/A` с `requests.read` без изменения `P05_OPERATIONS`).<br>4. Монтирование `channel-links*` и опционального `referralCode` в `RequestIntakeController` (`T`-композиция). | Clean install + upgrade `046` + drift/replay; тесты `public-site`, `files/public-http` (`409 CONSENT_REQUIRED` без согласия), `referralCode` (`referralEnabled=false` → без снимка, `D123`), отказ на чужой `FProof`/MIME |
| **`P08A-02`** | `P08A-01`, `045`, `P00-UX` (без `P09A`) | **Контракт:** [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md).<br>1. Мобильно-ориентированный лендинг `/` (10 блоков ТЗ §4.2, `export const dynamic = 'force-dynamic'` и честный SSR degraded-shell `HTTP 200` без запущенного `apps/api` и без `0` клиентских запросов к `/api/v1` на первом рендере, удаление старого техстенда `apps/web/app/page.tsx`, локальная статика РФ) и строго два юридических маршрута `/legal/policy` и `/legal/consent`.<br>2. Быстрая форма `CreateCallback` (`CALLBACK_REQUIRED`, возврат `{ publicNumber, status, version }`).<br>3. Реферальный вход `?ref=` / промокод (`D123`) и переход на голосовой код `А1.2` (`/client/verify-phone` без ПДн, `D69`).<br>4. `REPAIR_FORM.href = '/request'` в `/channels` (+ синхронное обновление `p07-channels-page.test.tsx`).<br>5. Эволюция [`production.test.ts`](../apps/web/tests/production.test.ts), [`staff-pwa-ui.test.tsx`](../apps/web/tests/staff-pwa-ui.test.tsx), [`packages/browser-tooling/tests/technical.spec.ts`](../packages/browser-tooling/tests/technical.spec.ts) (`browser-proof` CI) и `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` по умолчанию (`noindex` на всех маршрутах). | SSR/CSR тесты 10 блоков (в т.ч. standalone degraded-shell без `apps/api`), `/legal/policy` и `/legal/consent` (`404` на иные `kind`); сохранность `?ref=`; `staff-pwa-152fz.test.ts`, `staff-pwa-ui.test.tsx`, `p07-channels-page.test.tsx`, `production.test.ts` и `technical.spec.ts` (`noindex` по умолчанию, изоляция `/crm` в `R`) |
| **`P08A-03`** | `P08A-02`, **`P09A`** (жёсткий гейт `J-01`) | **Контракты:** серверная часть — [`P08A-CONTRACT.md`](P08A-CONTRACT.md); фронтенд/PWA/тесты — [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md).<br>1. Подробная 7-шаговая форма `/request` (`CreateRepair` + `CreatePreliminary`, сохранение шагов в памяти React, честный retry с `Idempotency-Key`).<br>2. Динамический клиент каталога каналов (`0 / 1 / 2 / 3` синтетических опций в тестах, `1..2` для `VK`/`MAX` при `TG=A-off`, ровно 1 выбор `N06`, `409` при устаревании `N07`).<br>3. Двухфазный pairing `channel-links*` (с чтением `ETag: "p05-r1-..."` через `GET /api/v1/public/request-session` перед `issueChannelLink` / `confirmChannelLink` и передачей `If-Match`; `sendWrite` остаётся без `ETag` для совместимости с `p05-verify.mjs:389`) + fallback на звонок (`C03`).<br>4. Загрузка фото строго после согласия (`Q02`, `409 CONSENT_REQUIRED` без согласия, `Q16`).<br>5. Advisory проверка района `coverage/check` (`A-03`, `AREA_REVIEW_REQUIRED` + `hints` без `OUTSIDE`) и реальный поиск слотов `POST /api/v1/public/availability/search` (`P09A`), вилка цен и плашки `D114`.<br>6. Показ `<InstallBanner />` только после успешной отправки (`D116`). | Матрица `0/1/2/3`, запрет мультивыбора (`N06`), `409` guard (`N07`), whitelist `supportedActions` (`N04`, `m11`), тесты `A-03` и `Q02`/`409 CONSENT_REQUIRED`, E2E с `P09A`, `ETag` pairing, `<InstallBanner />` только post-submit |
| **`P08A-04`** | `P08A-03` | **Контракт:** [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md) (во взаимодействии с [`P08A-CONTRACT.md`](P08A-CONTRACT.md)).<br>Полный набор компонентных, контрактных API/OpenAPI, a11y, mobile viewport (`360×800`, `390×844`) и Playwright E2E-тестов в `T`; проверка `152-ФЗ` и неизменности барьера `R`. | Полный зелёный прогон (`--skipped 0`), `R` не открывает клиентские пути до `P08B` |

### Этапы live- и release-приёмки P08B

| Этап | Вход | Содержание работ | Критерий приёмки |
|---|---|---|---|
| **`P08B-01` (Preflight)** | `P08A-04` + `P07-ADM` | Проверка контента 10 блоков, `SINGLE_CITY`, юрдоков (`POLICY`, `CONSENT_FORM`), Авито, политик `046` и каталога `P07-ADM`. Выбор профиля: `M-LIVE` (`1..2` активных российских мессенджера `VK`/`MAX`) либо `Q24-CALLBACK-ONLY` (`0`, `items: []`). Проверка `TG` в `A-off` и `TELEGRAM_AUTH_ENABLED=0`. | Отсутствие заглушек, явный профиль, проверка `last-off guard` (`m6`) |
| **`P08B-02` (Live)** | `P08B-01` | Живые прогоны всех клиентских путей на pre-release/staging контуре до CRM/`STAFF_PWA`: сценарии `1, 2, 3, 4, 5, 6, M02, N04–N09` + `G01–G07`, код `А1.2` (АОН → менеджер), `?ref=` (`D123`), ярлык «Сервисной книжки» (`D116`), талон (`503 NOT_READY` без ПДн `D117`), `snapshot after admin-off` (`N05`, `N09`), а также **первичный Playwright HAR-аудит `152-ФЗ` и ручное UX-одобрение владельца со скриншотами (до открытия сборки `R`)**. | Все пути профиля дошли до CRM/`STAFF_PWA`; чистый staging HAR `152-ФЗ`, UX-одобрение владельца со скриншотами и артефакты прогонов сохранены |
| **`P08B-03` (Release `R`)** | `P08B-02` | Контролируемый перенос модулей в релизную сборку `R` (без `src/channels/telegram`); переключение `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=1` на production-домене только для публичных маршрутов (`/`, `/request`, `/legal/policy`, `/legal/consent`) при постоянном `X-Robots-Tag: noindex, nofollow, noarchive` для staging, `/crm/*`, `/staff/*`, `/client/*`, `/channels`, `/offline`, `/api/*`; **финальная контрольная верификация заголовков SEO/`noindex` и отсутствия внешних запросов на релизной сборке**; запись пакета доказательств в [`SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md). | Проверенный `R`-билд, подтверждённые заголовки SEO/`noindex`, отсутствие внешних запросов на релизной сборке и полный пакет доказательств в `SUBTASKS-EVIDENCE.md` |

---

## 4. Трассировка решений владельца и матрицы из 69 сценариев

### Трассировка решений владельца

| Решение | Закрытие в `P08A` (Engineering) | Закрытие в `P08B` (Live / Release) |
|---|---|---|
| **`Q02`** | Узкое согласие на адрес, `files/public-http` после `F`-согласия (`409 CONSENT_REQUIRED` без него), `channel-links*`, fallback | Живой прогон от согласия до привязанной заявки в CRM |
| **`A-03`** | District-only `coverage/check` до согласия (`AREA_REVIEW_REQUIRED` + `hints`, без `OUTSIDE`) + оценка `request_coverage_assessments` только в `CreateRepair` | Проверка реальной географии `SINGLE_CITY` (сценарий `5`) |
| **`Q16`** | 1 прибор на заказ, лимиты/MIME/опрос `READY` через `files/public-http` | Живая загрузка фото до карточки CRM (сценарий `4`) |
| **`Q24` / `m6`** | Честный fallback UI при `items: []` (звонок / `А1.2`) | Явный профиль `Q24-CALLBACK-ONLY` либо `M-LIVE`, тест `last-off guard` |
| **`J-01`** | Запрет фейковых окон; `POST /api/v1/public/availability/search` (`P09A`) | Конкурентная блокировка окна на живом `P09A` (сценарий `6`) |
| **`J-05`** | Вёрстка, mobile и error flows по принятому `P00-UX` | Ручная UX-приёмка владельцем на staging со скриншотами до открытия `R` |
| **`S3`** | Автономность `P08A` от токенов `VK`/`MAX` | Гейт `M-LIVE`: минимум 1 готовый опубликованный канал для *no-call* |
| **`m11`** | Whitelist `supportedActions` в клиенте каталога без raw-метаданных | Проверка реального ответа `/api/v1/public/customer-channels` |
| **`D69`** | `rejectContactFields` при передаче черновика на `/client/verify-phone` | Живой голосовой код `А1.2` до очереди менеджера |
| **`D104` / `D118`** | Единая визуальная база сайта и клиентского PWA «Сервисная книжка» | Согласованный переход в «Живой пульт» ВК/MAX |
| **`D105`** | `/channels` ведёт на `/request`, неподтверждённый ВК скрыт | Публикация ВК в `M-LIVE` только после закрытия `Q22` (`047`) |
| **`D112`** | Подключение `REPAIR_FORM.href = '/request'` в `/channels` | Проверка всех переходов с `/channels` на живом стенде |
| **`D114`** | Выдача вилок цен по симптомам (`public_price_estimate_periods.closed_effective_until`) и `express_threshold_minutes` в `/request` | Preflight прайса города и проверка плашек срочности |
| **`D115`** | TG скрыт, `staff-pwa-152fz.test.ts` (0 внешних доменов/шрифтов) | `TG` в `A-off`, нет `src/channels/telegram` в `R`, HAR-аудит `152-ФЗ` на staging + контроль на `R` |
| **`D116`** | `<InstallBanner />` скрыт на входе, показывается строго post-submit | Установка ярлыка PWA после живой подачи заявки |
| **`D117`** | Переиспользование `/client/verify-phone` и `/client/warranty/[token]` (`045`) | Живой код `А1.2` (АОН → менеджер) и `503 NOT_READY` талона без ПДн |
| **`D120`** | Интеграция маршрута `/client/warranty/[token]` в PWA-оболочку | Подтверждение отсутствия ПДн на каркасе талона в `R` до `P13` |
| **`D123`** | Таблицы `p08a_referral_intake`, UI `?ref=`/промокода, `buildReferralPolicySnapshot` | Preflight настроек `046` и живая атрибуция до БД/CRM |

### Трассировка сценариев 69-ID матрицы

> **Правило по сценарию `3`:** исторический ID `3` (`WAITING_TELEGRAM_LINK`) сохраняется в матрице из 69 сценариев без удаления. По `D115` для `TG` проверяются `A-off`, недоступность выбора в UI и сохранность legacy-состояния ядра, а сквозной двухфазный pairing верифицируется на **`WAITING_CHANNEL_LINK`** для активных российских каналов (**ВК** / **MAX**) совместно с `M02`.
>
> **Правило `0/1/2/3` для динамического каталога каналов:** UI и тесты в `P08A` проверяют **`0 / 1 / 2 / 3` синтетических опций каталога** (включая удержание `TG` вне выдачи по `D115`), тогда как в боевом **`M-LIVE`** `P08B` число активных российских мессенджеров составляет **`1..2`** (`VK`, `MAX`), а в **`Q24-CALLBACK-ONLY`** — **`0`** (`items: []`).

| ID | Сценарий | Проверка в `P08A` (`T`) | Проверка в `P08B` (`live` / `R`) |
|---|---|---|---|
| **`1`** | Быстрый обратный звонок (`CreateCallback` → `CALLBACK_REQUIRED` → очередь CRM) | `P08A-02`: 1 экран, `phonePermission: true`, `CONSENT_FORM`, `POST /public/callback-requests` → `{ publicNumber, status: 'CALLBACK_REQUIRED', version }` | `P08B-02`: живой `CreateCallback` до `CALLBACK_REQUIRED` и очереди `/crm/requests` (`callbackRequired`) |
| **`2`** | Заявка + мессенджер → очередь | E2E `/request` → `CompleteChannelLink` (`ETag`/`If-Match`) → `MANAGER_REVIEW` | `M-LIVE`: ВК/MAX pairing (`1..2` активных канала) до CRM; в `Q24`: `0` (`items: []`) + `А1.2` |
| **`3`** | Без Start → `WAITING_TELEGRAM_LINK` | `D115` (`TG` скрыт, `A-off`) + `WAITING_CHANNEL_LINK` (синтетика и `ВК`/`MAX`) | `A-off` TG в `R` + живой `WAITING_CHANNEL_LINK` активных каналов (`M02`) |
| **`4`** | Фото checked / private / authorized | `files/public-http` после согласия (`Q02`, `409 CONSENT_REQUIRED` без него), отказ на чужой `FProof`/MIME | Живая загрузка фото → просмотр только авторизованным сотрудником |
| **`5`** | Вне зоны → warning / manual review | `coverage/check` district-only (`A-03` → `AREA_REVIEW_REQUIRED` + `hints`, без `OUTSIDE`), полная оценка `IN_ZONE \| OUTSIDE \| REVIEW \| EXCEPTION` в `CreateRepair` | Проверка реальных границ `SINGLE_CITY` |
| **`6`** | Занятое окно не подтверждается | `/request` + `P09A` `availability/search`: отказ при захвате слота | Конкурентный выбор окна на живом `P09A` |
| **`M02`** | Нет allow/start → waiting, recovery | UI ожидания на `/request`, нет dispatch, fallback на звонок | Живой прерванный pairing в ВК/MAX и восстановление |
| **`N04`** | `REQUEST_CONFIRMATION` только `A∧B∧C∧D` | Контрактные тесты `0 / 1 / 2 / 3` синтетических опций (`TG` вне выдачи) и `supportedActions` (`m11`) | Живой ответ `/customer-channels` (`1..2` `VK`/`MAX` в `M-LIVE`, `0` в `Q24`) без `TG` и секретов |
| **`N05`** | `A-off` убирает канал из новых заявок | Изоляция новых обращений от активного `F`-связывания | `Snapshot after admin-off` на живом стенде |
| **`N06`** | Ровно 1 выбор `provider/option/catalog` | Запрет мультивыбора в UI и отказ API на двойной/чужой выбор | Живой submit с фиксированным выбором до pairing |
| **`N07`** | Устаревший каталог → `409` | Обновление списка без потери полей; replay идемпотентен | Live-проверка смены каталога между GET и submit |
| **`N08`** | RBAC `M`/`T` и конкурентный publish `A` (`P02`/`P07-ADM`) | Контрактные тесты `P07-ADM` (`403 CHANNEL_EVIDENCE_FORBIDDEN` для `M`/`T`, `412 PRECONDITION_FAILED` / `409 CHANNEL_EVIDENCE_CONFLICT` при гонке `publish` и аудит `UpdateChannelOptionDraft` / `PublishChannelCatalog` без секретов) | Live-проверка отказа `M`/`T` (`403 CHANNEL_EVIDENCE_FORBIDDEN`) и конкурентной публикации двумя `A` (`412`/`409`) на стенде |
| **`N09`** | Revoke/suspend блокирует offers/sends | Исключение отозванного канала из публичной выдачи | Живой `admin-off`/revoke с сохранностью старых согласий |
| **`G01–G07`** | Вложенная city-aware география | Проброс `cityId`/`cityVersion` в `public-site`, `coverage`, `P09A`, `intake` | Preflight `SINGLE_CITY` (таймзона, часы, зоны) без коллизий |

---

## 5. Правила приёмки, коммитов и ведения доказательств

1. **Пошаговая приёмка ([`AGENTS.md`](../AGENTS.md)):** каждый срез (`P08A-01..04`, `P08B-01..03`) стартует только по явному разрешению владельца после закрытия гейтов (`P09A` перед `P08A-03`). Локальный коммит создаётся строго после завершения и явной приёмки среза владельцем (запрещены `git add .`, `git add -A` и фиктивные коммиты).
2. **Протокол проверок ([`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)):** перед коммитом обязательны `tsc`, `lint`, `build`, полный прогон тестов с `--skipped 0`, проверка секретов и `git diff`; в статусных отчётах обязателен ASCII-блок «Прогресс по этапам».
3. **SSOT доказательств ([`INDEX.md`](INDEX.md#3-правила-ведения-документации-для-этапов-p08p15)):** SHA, логи прогонов, HAR `152-ФЗ` и скриншоты приёмки фиксируются в [`SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md) и [`P08-AUDIT.md`](P08-AUDIT.md) без раздувания [`README.md`](../README.md) и шапки [`ROADMAP.md`](ROADMAP.md).
