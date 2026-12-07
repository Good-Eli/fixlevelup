# P08A-UI — инженерный контракт фронтенда `apps/web`, PWA-инвариантов, границы `R`/`T` и матрицы тестов

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P08A` не начат; реализация в изолированной композиции `T`).** Документ дополняет серверный контракт [`P08A-CONTRACT.md`](P08A-CONTRACT.md) и фиксирует структуру маршрутов `apps/web/app/(public)/*`, 10 блоков лендинга §4.2 ТЗ, клиентские машины состояний форм и двухфазной привязки каналов, политику индексации `FIXLEVELUP_PUBLIC_INDEXING_ENABLED`, совместимость с `production.test.ts` и `staff-pwa-152fz.test.ts`, полную границу сборок `R`/`T` и матрицу тестов `P08A`.

[Журнал аудита P08](P08-AUDIT.md) · [План P08](P08-PLAN.md) · [Спецификация P08A](P08A-SPEC.md) · [Серверный контракт P08A](P08A-CONTRACT.md) · [Спецификация P08B](P08B-SPEC.md) · [Контракт P08B](P08B-CONTRACT.md) · [STAFF-PWA-CORE-CONTRACT](STAFF-PWA-CORE-CONTRACT.md)

---

## 1. Маршруты `apps/web/app/(public)/*` и 10 блоков главной страницы (§4.2 ТЗ)

### 1.1. Структура файлов `(public)`, устранение коллизии `/` и политика `robots`

В Next.js App Router группа `(public)` не добавляет сегмент к URL, поэтому одновременное наличие `apps/web/app/page.tsx` и `apps/web/app/(public)/page.tsx` даёт конфликт маршрута `/`.

| Путь файла | Действие | Назначение и инварианты |
|---|---|---|
| `apps/web/app/page.tsx` | **Удалить** | Старый стенд удаляется при создании `apps/web/app/(public)/page.tsx` (исключение коллизии `/`) |
| `apps/web/app/layout.tsx` | **Обновить** | Перенос статического `metadata.robots` (`app/layout.tsx:6`) в дочерние layout'ы; корневой `<html lang="ru">` без `manifest` и без внешних скриптов/шрифтов |
| `apps/web/app/crm/layout.tsx` | **Обновить** | Добавление `robots: { index: false, follow: false, nocache: true }` к существующему `manifest: '/manifest.webmanifest'` (`crm/layout.tsx:5-7`) |
| `apps/web/app/(public)/layout.tsx` | **Создать** | `data-testid="public-site-root"`, без `metadata.manifest` (`D116`), без `<InstallBanner />`, `generateMetadata()` для `robots` |
| `apps/web/app/(public)/page.tsx` | **Создать** | `export const dynamic = 'force-dynamic'`; SSR-лендинг из 10 блоков §4.2 ТЗ строго из публичных `GET`-ручек без создания `F`-сессии на первом рендере + честный SSR degraded-shell при недоступном API |
| `apps/web/app/(public)/request/page.tsx` | **Создать** | `export const dynamic = 'force-dynamic'`; мастер заявки (`CreateCallback`, 7 шагов `CreateRepair`, `А1.2` `CreatePreliminary`); наследует `generateMetadata()` `robots` от `(public)/layout.tsx`, отдаёт `Cache-Control: no-store` |
| `apps/web/app/(public)/legal/[kind]/page.tsx` | **Создать** | `export const dynamic = 'force-dynamic'`; ровно два маршрута: `policy` → `/legal-documents/POLICY`, `consent` → `/legal-documents/CONSENT_FORM`; всё остальное → `notFound()` (`404`) |
| `apps/web/app/(public)/_components/*` | **Создать** | 10 секций лендинга, быстрый звонок, мастер `/request`, загрузчик фото, реферальное поле, проверка района, `ChannelLinkScreen` |

**Политика `robots` в layout'ах:**
- В `(public)/layout.tsx` `generateMetadata()` выставляет `{ index: true, follow: true }` **только** при `process.env.FIXLEVELUP_PUBLIC_INDEXING_ENABLED === '1'`, иначе — `{ index: false, follow: false, nocache: true }`. Маршрут `/request` наследует `robots` от `(public)/layout.tsx` (закрыт `noindex` при дефолтном `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` в `P08A`/staging и открыт для индексации при `=1` в prod `P08B`, при этом отдаёт `Cache-Control: no-store`).
- В layout'ах `/crm` (`apps/web/app/crm/layout.tsx`), `/staff`, `/client` жёстко закрепляется `{ index: false, follow: false, nocache: true }` (в `/channels` и `/offline` `robots` уже задан в [`channels/page.tsx:8`](../apps/web/app/channels/page.tsx#L8) и [`offline/page.tsx:6`](../apps/web/app/offline/page.tsx#L6)).

### 1.2. Десять компонентов главной страницы `/` в точном порядке ТЗ §4.2

Все 10 блоков `/` рендерятся динамически на сервере (`export const dynamic = 'force-dynamic'`, исключая падение static prerender при `next build --network=none`) из публичных анонимных `GET`-ручек (`P`-зона) **без `F`-сессии** и **без единого клиентского запроса к `/api/v1` на первом рендере**. `F`-сессия (`browser` → `form-sessions` → `csrf`) инициализируется **лениво** только при явном взаимодействии пользователя с формой вызова или при переходе на `/request`. При не заданном или недоступном внутреннем URL `apps/api` (например, в автономных проверках `next start` для `production.test.ts` и CI-джоба `browser-proof`) SSR `GET /` возвращает честный **degraded-shell**: `HTTP 200`, `data-testid="public-site-root"`, `lang="ru"`, нейтральное уведомление об обновлении справочника, `0` выдуманных цен/SLA/реквизитов и `0` ошибок консоли/сети.

| # | Компонент (`_components/landing/*`) | Раздел §4.2 ТЗ | SSR-источник (`GET /api/v1/public/*`) | Правила отображения и `152-ФЗ` |
|---|---|---|---|---|
| 1 | `HeroSection` | Первый экран | `/site` (`city`, `blocks[hero]`, `company`) | H1 с городом, 2 CTA (`Заказать ремонт` → `/request`, `Обратный звонок`), цели ≥ 44×44 px; без выдуманного SLA |
| 2 | `CategoriesSection` | Категории техники | `/appliance-categories` | Активные категории (`archived_at IS NULL`) со ссылками `/request?category=...` |
| 3 | `SymptomsPricesSection` | Поломки и цены | `/appliance-categories`, `/faults`, `/prices` | Вилка `minMinor..maxMinor` (из десятичных строк `Minor`), `currency`, `conditions`, `disclaimer`; переход `/request?category=...&fault=...` |
| 4 | `HowItWorksSection` | Как мы работаем | `/site` (`blocks[how_it_works]` + сводка гарантийного коридора города) | Нумерованный `<ol>`: заявка → канал/`0 ₽` звонок → диагностика и смета до работ → талон и гарантийный коридор города (`046`) |
| 5 | `WhyUsSection` | Преимущества и гарантия | `/site` (`blocks[why_us]`), опубликованная гарантия | Коридор гарантии только из опубликованных данных `046`, без захардкоженных чисел и `reviewedBy`/`sourceRef` |
| 6 | `AvitoReviewsSection` | Отзывы с Авито | `/reviews` | Только серверно-проверенные `https://` URL (`avito.ru` / `www.avito.ru`), `<article>`, без `permissionRef`/`reviewedBy` |
| 7 | `ServiceAreasSection` | Зоны и районы выезда | `/service-areas` | Список/аккордеон районов `primaryCity`; запрещены зарубежные карты/виджеты (`152-ФЗ`) |
| 8 | `FaqSection` | Частые вопросы | `/site` (`blocks[faq]`) | Нативные `<details>` / `<summary>` из БД |
| 9 | `ContactsChannelsSection` | Способы связи и контакты | `/site` (`publicContact`, `officeHours`, `addressDisplay`), `/customer-channels` | Каталог каналов `0 / 1 / 2` без `TG` (`D115`) и секретов (`m11`), ссылка `/request` и `tel:` |
| 10 | `BottomCtaSection` | Нижний CTA и футер | `/site` (`operatorName`, `operatorRegistrationId`, `operatorAddress`) | Финальный CTA, реквизиты оператора по `152-ФЗ`, ссылки `/legal/policy` и `/legal/consent` |

**Запрет навязчивого PWA (`D116`):** `<link rel="manifest">`, `<InstallBanner />` и строки `"Сохранить Сервисную книжку"` / `"Добавить на экран"` запрещены на `/`, шагах 1–7 `/request` и `/legal/*`; `<InstallBanner />` разрешён только post-submit после `200`/`201`, на `/client/verify-phone`, `/client` и `/client/warranty/[token]`.

---

## 2. Клиентский контракт форм, памяти (`useReducer`), каталога `0/1/2/3` и pairing

### 2.1. Клиентская машина состояний и гигиена памяти (`useReducer`)

```mermaid
flowchart TD
  Idle["Вход /request или звонок"] --> LazyF["Ленивый bootstrap F-сессии: browser -> form-sessions -> csrf"]
  LazyF --> Mode{"Режим"}
  Mode -->|"Звонок"| CB["1 экран: имя, телефон, интервал, ?ref, phonePermission=true"]
  CB --> CBC["POST consents -> POST /callback-requests + Idempotency-Key"]
  CBC --> Done["Экран успеха + InstallBanner (D116)"]
  Mode -->|"Подробная форма"| S1["Шаг 1: категория, бренд, модель (allowFreeModelText)"]
  S1 --> S2["Шаг 2: симптомы, локальные File[] (<= 16, без upload)"]
  S2 --> S3["Шаг 3: район -> POST /coverage/check (districtId) + адрес"]
  S3 --> S4["Шаг 4: /price-preview + /availability/search (P09A)"]
  S4 --> S5{"Шаг 5: GET /customer-channels (0 / 1 / 2 / 3)"}
  S5 -->|"Мессенджер (MAX / 047 VK)"| S6M["Шаг 6: контакты, ?ref -> consents -> upload READY -> CreateRepair"]
  S6M -->|"ETag"| S7["Шаг 7: issueChannelLink -> readChannelLink -> confirmChannelLink"]
  S7 --> Done
  S5 -->|"Голосовой код 0 руб (А1.2)"| S6V["Шаг 6: без контактов (D69) -> consents -> upload READY -> CreatePreliminary"]
  S6V --> Verify["Переход /client/verify-phone"]
```

- **Ноль ПДн в хранилищах браузера:** запрещена запись ПДн, адреса, `linkId` или секретных токенов в `localStorage`, `sessionStorage`, `IndexedDB`, URL (допустимы только `?mode=`, `?category=`, `?fault=`, `?ref=`). Этот запрет не затрагивает два обезличенных служебных ключа `window.sessionStorage`: уже существующий `fixlevelup_preliminary_verify_v1` (`{ preliminaryId, code, expiresAt, serviceNumber, formSessionId }` без ПДн, [`apps/web/app/client/verify-phone/client.ts`](../apps/web/app/client/verify-phone/client.ts)) и `fixlevelup_ref_code_v1` (нормализованный промокод `[A-HJ-NP-Z2-9]{6,12}`). В [`SubmitPreliminaryInput`](../apps/web/app/client/verify-phone/client.ts#L21-L29) добавляется опциональное поле `referralCode?: string`.
- **`Idempotency-Key` на шаг мутации:** для каждого шага (`consents`, `upload-intents` файла, `createCallback`, `createRepair`, `createPreliminary`, `issueChannelLink`, `confirmChannelLink`) в `useReducer` хранится свой UUIDv4 `Idempotency-Key` для безопасного сетевого retry. Успех показывается строго после `200`/`201` от API.

### 2.2. Шаги 1–7, файлы (`<= 16`), `ETag` и отработка `409`

1. **Шаги 1–2 (`catalog`, `File[]`):** по `categoryId` читаются `/brands` (при пустых моделях используется `allowFreeModelText: true` / `modelText`) и `/faults`. Локальные файлы (`jpeg`/`png`/`webp`, максимум **`16`**, сверка с `/upload-policy`) не отправляются до шага 6 (`Q02`).
2. **Шаг 3 (`A-03`):** выбор `districtId` вызывает `POST /api/v1/public/coverage/check` строго с `{ districtId }` (ноль ПДн); при `outcome: 'AREA_REVIEW_REQUIRED'` с `hints` показывается предупреждение.
3. **Шаг 4 (`D114`, `J-01`):** `POST /price-preview` показывает вилку (`Minor` → `₽`), бейджи и `disclaimer` (`isFinalQuote: false`). `POST /availability/search` (`P09A`) при `200` показывает окна (`isGuaranteed: false`, `manualPreferenceAllowed: true`), а при `503 NOT_READY` переключается на ручной выбор желаемого времени.
4. **Шаг 5 (каталог `0 / 1 / 2 / 3`):** `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` строится строго по `provider`, `label` (`PublicCustomerChannelsDTO.items[].label`), `supportedActions` (`m11`), без `TG` (`D115`). При `0` вариантов — честный выбор `А1.2` (`0 ₽`) или звонка; при `>= 1` — ровно один выбор (`N06`).
5. **Шаг 6 (`Q02`, `READY`, `D123`):** проверка промокода через `POST /referral-codes/preview` (только сумма `friendDiscountMinor`), чтение `CONSENT_FORM`, фиксация `consents`, загрузка файлов (`upload-intents` → `upload` → массив **`publicationId`**) и отправка `CreateRepair` (`attachments: publicationIds`) или `CreatePreliminary` (`{ draft, publicationIds, referralCode }`, без контактов `D69` → `/client/verify-phone`).
6. **Шаг 7 (`channel-links*` + `ETag`):** после `CreateRepair` (`sendWrite` не возвращает `ETag`) клиент вызывает `GET /api/v1/public/request-session` для получения актуального `ETag: "p05-r1-..."` → вызывает `issueChannelLink` (`If-Match`) → опрашивает `readChannelLink` → подтверждает `confirmChannelLink` (`If-Match`). При `replayed: true` и `tokenRedactedOnReplay: true` показывается кнопка перевыпуска ссылки с новым `Idempotency-Key`. Доступен откат на звонок (`M02`).

| Код ошибки API | Реакция клиентского UI (без потери полей) |
|---|---|
| `409 CONSENT_REQUIRED` | Остановить отправку/загрузку, подсветить чекбокс согласия и обновить `CONSENT_FORM` |
| `409 CHANNEL_OPTIONS_CHANGED` (`N07`) | **Не** переключать канал тихо; показать кнопку «Обновить способы связи» (`GET /customer-channels`) |
| `409 CHANNEL_NOT_READY` / `CHANNEL_OFFER_DISABLED` | Предложить выбрать другой доступный способ (`MAX`, `А1.2` или звонок) |
| `409 REFERRAL_CODE_INACTIVE` / `REFERRAL_SELF_INVITE_FORBIDDEN` | Показать причину и кнопку **«Отправить без промокода»** (сбрасывает `referralCode` и повторяет отправку) |
| `409 LINK_CANDIDATE_CHANGED` | Перечитать `readChannelLink` и показать новую `candidateMask` для подтверждения |

---

## 3. Обновление `/channels`, `next.config.mjs` и сохранение существующих тестов `apps/web`

1. **`apps/web/app/channels/channels.ts` (`D112`) и `apps/web/tests/p07-channels-page.test.tsx`:** константа `REPAIR_FORM` (`channels.ts:86-90`) обновляется на `href: '/request'`, `label: 'Оформить заявку на сайте'`, `hint: 'Заполните короткую форму и выберите удобный способ связи.'` с сохранением fallback и выдачи `/customer-channels`; синхронно обновляется ожидание текста `REPAIR_FORM` в [`apps/web/tests/p07-channels-page.test.tsx:168-174`](../apps/web/tests/p07-channels-page.test.tsx#L168-L174).
2. **`apps/web/next.config.mjs`:**
   - вечные `X-Robots-Tag: noindex, nofollow, noarchive` маршруты (вне зависимости от `FIXLEVELUP_PUBLIC_INDEXING_ENABLED`): `/crm/:path*`, `/staff/:path*`, `/client/:path*`, `/channels`, `/offline`, `/api/:path*` (`/client/warranty/:path*` также сохраняет `Referrer-Policy: no-referrer` и `Cache-Control: no-store`; `/request` наследует `generateMetadata()` из `(public)/layout.tsx` и отдаёт `Cache-Control: no-store`);
   - при `process.env['FIXLEVELUP_PUBLIC_INDEXING_ENABLED'] !== '1'` добавляется правило `X-Robots-Tag: noindex, nofollow, noarchive` на `/:path*`;
   - сохраняются `poweredByHeader: false` и правила `/sw.js` (`Service-Worker-Allowed: /`, `Cache-Control: no-cache, no-store, must-revalidate`).
3. **`apps/web/tests/production.test.ts`, `apps/web/tests/staff-pwa-ui.test.tsx` и `packages/browser-tooling/tests/technical.spec.ts` (`browser-proof` CI):**
   - в `production.test.ts` и кроссбраузерном Playwright-гейте Chromium/Firefox/WebKit на `:4170` ([`packages/browser-tooling/tests/technical.spec.ts:66-122`](../packages/browser-tooling/tests/technical.spec.ts#L66-L122)) проверка старого техстенда (`web-foundation-ok`, `title === 'Техническая проверка web'`, `0` кнопок) заменяется на проверку публичной оболочки (`data-testid="public-site-root"`, `HTTP 200` в автономном degraded-shell режиме без запущенного `apps/api`, `0` клиентских запросов к `/api/v1` на первом рендере `/` и `0` ошибок консоли); на 100% сохраняются `lang="ru"`, `x-powered-by === null`, `noindex` (при дефолтном `FIXLEVELUP_PUBLIC_INDEXING_ENABLED='0'`), отсутствие canary-секретов (`DATABASE_URL`, `BOT_TOKEN`) в HTML/JS/404/логах и `404` на `/crm`, `/api/v1/requests`, `/missing-technical-route`;
   - в [`apps/web/tests/staff-pwa-ui.test.tsx:4,56-61`](../apps/web/tests/staff-pwa-ui.test.tsx#L4) импорт `../app/page` обновляется на `../app/(public)/page` (вызов `await` асинхронного Server Component в автономном degraded-shell режиме перед `renderToStaticMarkup` с проверкой `data-testid="public-site-root"` и отсутствия строк `"Сохранить Сервисную книжку"` / `"Добавить на экран"`).
4. **`apps/web/tests/staff-pwa-152fz.test.ts`:** сохраняется на 100% (оба манифеста, 6 PNG-иконок, ноль запрещённых зарубежных доменов `fonts.googleapis.com` / `fonts.gstatic.com` / `googletagmanager.com` / `google-analytics.com` / `cdn.jsdelivr.net` / `unpkg.com` / `telegram.org`, неизменный `NetworkOnly` denylist в `apps/web/public/sw.js`).

---

## 4. Полная граница композиций `R` и `T` в `P08A`

Релизная сборка **`R`** (`apps/api/tsconfig.build.json` + `apps/api/scripts/build-release.mjs`) продолжает полностью блокировать весь контур `T` до отдельного приёмочного гейта `P08B`:

| Путь в `apps/api` | `tsconfig.build.json` (`exclude`) | `build-release.mjs` (`prohibited`) | Статус в `P08A` |
|---|---|---|---|
| `src/public-site` *(новый)* | `"src/public-site"` | `'public-site'` | **Только `T`** (`PublicSiteModule`) |
| `src/files/public-http` *(новый)* | `"src/files/public-http"` | `'files/public-http'` | **Только `T`** (HTTP-мост `F`-файлов и CRM-чтение вложений `M/A`) |
| `src/scheduling` *(из `P09A`)* и `src/dispatch`, `src/files/technician-access` *(при наличии `P09B` в дереве)* | В `exclude` | В `prohibited` | **Только `T`** (`src/scheduling` раскрывается в `R` в `P08B-03`; `dispatch`/`technician-access` — в релизе `P09B`/`P10`) |
| `src/form-session` | `"src/form-session"` | `'form-session'` | **Только `T`** |
| `src/requests` | `"src/requests"` | `'requests'` | **Только `T`** (`channel-links*`, `referralCode`, `redeemPreliminary`) |
| `src/channels` | `"src/channels"` | `'channels'` | **Только `T`** (`MAX`, `VK`, `estimate-preview`) |
| `src/history` | `"src/history"` | `'history'` | **Только `T`** |
| `src/notifications` | `"src/notifications"` | `'notifications'` | **Только `T`** |
| `src/contact-tasks` | `"src/contact-tasks"` | `'contact-tasks'` | **Только `T`** |
| `src/files/client-files` | `"src/files/client-files"` | `'files/client-files'` | **Только `T`** |
| `src/files/file-restore/p07-client-restore.ts` | `"src/files/file-restore/p07-client-restore.ts"` | `'files/file-restore/p07-client-restore.js'` | **Только `T`** |
| `src/files/file-access/ready-attachment.ts` | `"src/files/file-access/ready-attachment.ts"` | `'files/file-access/ready-attachment.js'` | **Только `T`** |
| `src/infrastructure/admission/{launcher,registry,control-contour}.ts` | Все 3 файла в `exclude` | Все 3 `.js` в `prohibited` | **Только `T`** |
| `src/infrastructure/cloud-witness` | `"src/infrastructure/cloud-witness"` | `'infrastructure/cloud-witness'` | **Только `T`** |
| `src/staff-notifications/alert-channels-bridge` | `"src/staff-notifications/alert-channels-bridge"` | `'staff-notifications/alert-channels-bridge'` | **Только `T`** |
| `src/bootstrap/{t-main,t-worker}.ts` | Оба файла в `exclude` | Оба `.js` в `prohibited` | **Только `T`** |
| `src/infrastructure/database/p07-profile-catalog.ts` | Включён в `R` | Разрешён в `R` | **Общий** (`P07_PINS` / `P07_PHYSICAL_CONTRACT_DIGEST`) |
| `packages/p03-contracts/src/p05.ts` | Включён в `R` | Разрешён в `R` | **Общий wire-пакет** |

В [`apps/api/tests/p05-release-composition.test.ts`](../apps/api/tests/p05-release-composition.test.ts) добавляется проверка исключения `src/public-site` и `src/files/public-http` из `R`.

---

## 5. Матрица тестов `P08A`

Фронтенд-тесты `apps/web` используют пакеты из [`P01-PREFLIGHT.md`](P01-PREFLIGHT.md#b3-известные-будущие-direct-deps-и-infra-images): `@testing-library/react@16.3.3`, `@testing-library/dom@10.4.2`, `@testing-library/jest-dom@8.0.0`, `@testing-library/user-event@14.6.13`, `jsdom@31.0.1` под `vitest@5.1.1` (подключаются в `pnpm-lock.yaml` по отдельному разрешению владельца `PF03` с обязательным прохождением лицензионного гейта `node infra/ci/dependencies.mjs --check` `F06`; для DOM-тестов используется файловая директива `// @vitest-environment jsdom` без изменения глобального `environment: 'node'` в корневом `vitest.config.mts`, запуск — `corepack pnpm exec vitest run apps/web/tests`). Приёмка засчитывается строго при `--skipped 0`.

| Набор тестов | Область | Проверяемые инварианты |
|---|---|---|
| `apps/api/tests/p08a-referral-migrations-db.test.ts` | API / PG 18.7 | Install/upgrade/dump-restore `p08a_referral_intake`; `same_address_policy` (`WALLET_FREE_CASHBACK_REVIEW`, `ALLOW_BOTH`, `FORCE_WALLET_ON_MATCH`); пара `(preliminary_id, intake_self_check)`; `SECURITY INVOKER SET search_path = pg_catalog`; `BEFORE TRUNCATE`; сверка 1:1 снимка при конвертации; `has_table_privilege = false` и без `created_at`/`recorded_at` в `GRANT INSERT`; пины 10 DB/wiring-тестов (вкл. `p07-store-t-entry.test.ts`) |
| `apps/api/tests/p08a-public-site-http.test.ts` | API / Supertest (`T`) | Все 10 эндпоинтов; `SINGLE_CITY` и `503 CONFIGURATION_INCOMPLETE`; запрет `Authorization` (`401`); `brands?categoryId=`; `public_price_estimate_periods` (`valid_from`, `closed_effective_until`, `scheduled_until`), `s.archived_at IS NULL`, `cde.archived_at IS NULL`, строки `Minor`; `reviews` (`https://` `avito.ru`/`www.avito.ru`); `callback-intervals` города; `referral-codes/preview` (`401` на чужой `F`, `form_throttle_buckets` с `HMAC-SHA256(throttleSecret, ...)` для `ANCHOR` `10/60s` и `SOURCE` `30/300s` → `429 QUOTA`, ноль ПДн) |
| `apps/api/tests/p08a-public-files-http.test.ts` | API / PG+Storage (`T`) | `GET /upload-policy` (`MAX_ATTACHMENTS = 16`, без `pdf`); **`409 CONSENT_REQUIRED`**; `PoolClient` + `rowVersion` + `ETag`; обход `16 KiB` JSON-парсера (`intakeBody`, `boundedJsonForFormSession`); `uploadReservedFile` → `processQuarantine` (EXIF strip, `422 UNSUPPORTED_FORMAT` / `FILE_REJECTED`) → `readReadyMetadata` (`publicationId`); отмена по `If-Match`; CRM-чтение `GET /api/v1/requests/:id/attachments` и `.../content` через `P05AuthorizationApi.withP05Read(..., ['requests.read'], ...)` (`401` без сессии, `403` на `TECHNICIAN`/без `requests.read`, `404` на чужой город/несуществующую заявку/чужой `fileId`; `F`-ветвь без `RevocationRuntimeGate` и fail-closed `C`-ветвь с `RevocationRuntimeGate`, сценарий `4`); ноль S3 URL |
| `apps/api/tests/p08a-channel-links-http.test.ts` | API / PG (`T`) | `CreateRepair` (`sendWrite` без `ETag`) → `GET /request-session` (`ETag`) → `issue` (`If-Match`) → `CLAIM` → `read` → `confirm` без `requestId` (`2`, `3`, `M02`); `tokenRedactedOnReplay`; запрет `VK` до `047`; `N05`, `N09`, чужая `F`-сессия → `404` |
| `apps/api/tests/p08a-referral-intake-db.test.ts` | API / PG (`T`) | `referralCode` в `CreateCallback`, `CreateRepair`, `CreatePreliminary`; `409 REFERRAL_CODE_INACTIVE`; `409 REFERRAL_SELF_INVITE_FORBIDDEN`; `buildReferralPolicySnapshot`; `redeemPreliminary` (1:1 перенос снимка / skip без падения с `REFERRAL_SKIPPED_SELF_INVITE`); `coverage/check` → `400 PII_REJECTED` (`5`, `A-03`) |
| `apps/api/tests/p05-release-composition.test.ts` | API / Build (`R`) | Исключение `src/public-site`, `src/files/public-http` и всех §4 `T`-путей из `R` |
| `apps/web/tests/p08a-landing-10blocks.test.tsx` | Web / `jsdom` | 10 блоков `/` без `F`-сессии, ленивая `F`-сессия на звонке, `avito.ru`, `/legal/policy` & `/legal/consent` (`404` на прочее), без `<InstallBanner />` на `/` |
| `apps/web/tests/p08a-request-wizard.test.tsx` | Web / `jsdom` | Мастер `/request` (`1..6`, `N04`, `N06`, `N07`, `G01–G07`), каталог `0/1/2/3`, `coverage/check` (`A-03`), `P09A` / `503` fallback, `409 CONSENT_REQUIRED` / `CHANNEL_OPTIONS_CHANGED` / «Отправить без промокода», `publicationId` (`<= 16`), `ETag`, `А1.2` → `/client/verify-phone`, 0 ПДн в Storage/URL, `Idempotency-Key` retry, `<InstallBanner />` post-submit, a11y + mobile (`360×800`, `390×844`) |
| `apps/web/tests/production.test.ts`, `staff-pwa-ui.test.tsx`, `p07-channels-page.test.tsx`, `staff-pwa-152fz.test.ts` & `packages/browser-tooling/tests/technical.spec.ts` | Web / Next prod & `browser-proof` | `data-testid="public-site-root"`, `HTTP 200` degraded-shell без `apps/api`, `0` запросов `/api/v1` на первом рендере `/`, `REPAIR_FORM.href = '/request'`, `lang="ru"`, `404` на `/crm` и `/api/v1/requests`, `noindex` при `FIXLEVELUP_PUBLIC_INDEXING_ENABLED='0'`, 0 canary/внешних доменов (`152-ФЗ`), без `manifest` в `(public)`, `/sw.js` denylist |
| `packages/browser-tooling/tests/p08a-public-intake.spec.ts` (`if (process.env['P08A_LIVE'] === '1')` + `packages/browser-tooling/playwright.p08a.config.ts` в `tsconfig.json` и Node `.mjs`-лаунчер `infra/p08a-browser-smoke/launch.mjs` — 1:1 по паттерну [`p0305-live.spec.ts:53`](../packages/browser-tooling/tests/p0305-live.spec.ts#L53) и [`playwright.p0404.config.ts`](../packages/browser-tooling/playwright.p0404.config.ts), не меняя `packages/browser-tooling/playwright.config.ts` с `p0404-catalog.spec.ts`, не создавая `.ts` в `infra/` под `eslint projectService` и не трогая замороженный `S0` в `infra/p0305-browser-smoke/`) | E2E (`T` + Next, Playwright `1.65.1`) | Сквозной E2E-путь: `/` → `/channels` → `/request`, район, согласие, фото, промокод, отправка и `channel-links*` (`MAX`) / `А1.2` |
