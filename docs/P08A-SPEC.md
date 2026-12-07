# P08A — публичный сайт, формы заявки и клиентский контур «Сервисной книжки»: спецификация инженерной готовности (`D114–D118`, `D120`, `D123`)

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код P08A / P08B не начат).** Реализация выполняется в изолированной композиции `T` на базе решений владельца `Q02`, `A-03`, `Q24`, `J-01`, `J-05`, `S3`, `m11`, `D69`, `D112`, `D114–D118`, `D120`, `D123` ([`DECISIONS.md`](DECISIONS.md), [`PRODUCT-PIVOT-2026-12.md`](PRODUCT-PIVOT-2026-12.md)), дорожной карты [`ROADMAP.md`](ROADMAP.md) и фундамента [`STAFF-PWA-CORE-SPEC.md`](STAFF-PWA-CORE-SPEC.md) (`045`) + [`P04-EXT-SPEC.md`](P04-EXT-SPEC.md) (`046`).

[Журнал аудита P08](P08-AUDIT.md) · [План P08](P08-PLAN.md) · [Серверный контракт P08A](P08A-CONTRACT.md) · [UI-контракт P08A](P08A-UI-CONTRACT.md) · [Спецификация P08B](P08B-SPEC.md) · [Контракт P08B](P08B-CONTRACT.md) · [STAFF-PWA-CORE-SPEC](STAFF-PWA-CORE-SPEC.md) · [P04-EXT-SPEC](P04-EXT-SPEC.md)

---

## 1. Цель и строгие границы этапа P08A

`P08A` (engineering-этап клиентского веб-контура в `apps/web` и изолированной композиции `T` в `apps/api`) переводит публичный сайт с технического стенда (`apps/web/app/page.tsx`) на рабочий mobile-first клиентский интерфейс без нарушения сохранности ядра `P01–P07`, `STAFF-PWA-CORE` (`045`), `P04-EXT` (`046`) и локализации РФ (`152-ФЗ`).

### 1.1. Что входит в P08A

1. **Mobile-first лендинг на 10 блоков §4.2 ТЗ (`/`):** SSR строго из опубликованных ревизий БД в режиме `SINGLE_CITY` (`BusinessSettingsVersion.primaryCityId`) без зашитых цен, SLA, телефонов и отзывов.
2. **Быстрая форма `CreateCallback`:** 1 экран (`POST /api/v1/public/callback-requests`, `F`-сессия, `phonePermission: true`, согласие `REQUEST_PROCESSING`, опциональный интервал звонка `CITY`-scope и опциональный промокод) с возвратом `{ publicNumber, status, version }`.
3. **Подробная 7-шаговая форма `CreateRepair` + ветка `А1.2` (`CreatePreliminary`):** техника и симптомы, локальный подбор фото, `coverage/check` до согласия (`A-03`), окна `P09A` (`J-01`) + вилка цен/плашки `D114`, выбор канала или голосового кода `А1.2` (`D69`, `D117`).
4. **Динамический клиент публичного каталога каналов (`0 / 1 / 2 / 3` синтетических опций в UI и тестах `P08A`; `1..2` активных `VK`/`MAX` в `M-LIVE` при `TG = A-off` и `0` в `Q24-CALLBACK-ONLY`):** чтение `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` без provider-specific правил на фронте и без секретов (`m11`), плюс HTTP-мост двухфазной привязки `channel-links*` (`issueChannelLink` → `readChannelLink` → `confirmChannelLink`) с использованием `ETag` / `If-Match`.
5. **Публичный HTTP-мост чтения и безопасной загрузки фото `F`-сессии:** чтение опубликованных данных сайта/каталога/районов/отзывов/документов и загрузка фото в карантин/`READY` строго после согласия `Q02` (без согласия — `409 CONSENT_REQUIRED`).
6. **Окна `P09A` (`J-01`) и вилка цен (`D114`):** подбор интервалов визита (`isGuaranteed: false` или честный `manualPreference`) с передачей `urgency` и `visitWindows` в `POST /api/v1/public/price-preview` для показа `PublicPriceEstimate` (с учётом `public_price_estimate_periods.closed_effective_until`, либо нейтрального текста при `available: false`) и тарифных плашек `ActiveTariffBadge` (`'EXPRESS' | 'EVENING' | 'NIGHT'` → `⚡ ЭКСПРЕСС / 🌆 ВЕЧЕР / 🌙 НОЧЬ`).
7. **Реферальный вход без сбора чужих телефонов (`D123`):** `?ref=<CODE>` или ввод `[A-HJ-NP-Z2-9]{6,12}`, обезличенное превью скидки друга, защита от самоприглашения и снимок обещания `buildReferralPolicySnapshot` (`046`).
8. **Стыковка с PWA «Сервисная книжка» (`D116`), голосовым кодом `А1.2` (`D117`) и `152-ФЗ` (`D115`):** запрет навязывания PWA на входе, локальные ассеты РФ и удержание `noindex` на всех маршрутах в `P08A`.

### 1.2. Что уже реализовано ранее и переиспользуется без дублирования

- **`044` (`/channels`):** витрина способов связи (`apps/web/app/channels/*`); в `P08A` подключается ссылка `REPAIR_FORM.href = '/request'`.
- **`045` (`STAFF-PWA-CORE`):** `client/manifest.webmanifest`, `<InstallBanner />`, `/client`, `/client/verify-phone` (код `[A-HJ-NP-Z][0-9]{3}` + `tel:+7...`), `/client/warranty/[token]` (`503 NOT_READY`, `no-referrer`, `no-store`, `noindex`), `/offline`, `/sw.js`.
- **`P03` / `P05` / `P07-03`:** `FormSessionController` (`/public/form-session/*`, `/public/coverage/check`, `/public/legal-documents/:kind` для `POLICY` и `CONSENT_FORM`), `RequestIntakeController` (`/public/callback-requests`, `/public/repair-requests`, `/public/request-session*`, `/public/preliminary-intakes*`), а также доменные методы `RequestIntake.issueChannelLink / readChannelLink / confirmChannelLink` (монтируются в HTTP в `P08A`).
- **`046` (`P04-EXT`):** `buildReferralPolicySnapshot(policy)` для фиксации условий реферальной программы города.

### 1.3. Что строго НЕ входит в P08A

- Живое подключение и публикация ВК/MAX и live-приёмка клиентских путей (`P07-MAX-LIVE`, `P07-VK-ACTIVE` `047`, [`P08B`](P08B-SPEC.md)).
- Визуальный UI внутри мини-приложений `/vk/app` и `/max/app` (`P07-MINIAPP-UI`).
- Клиентский Telegram (`P07-TG` заморожен по `D115`, `offer_enabled = false`).
- Движок расписания `P09A` (жёсткий гейт перед `P08A-03` — `P08A` потребляет его контракт `POST /api/v1/public/availability/search`) и последующие этапы: `P09B`/`P09B-MPWA`, `P10`/`P10-PWA`, `P11A/B`, `P12`, `P13` (выпуск талонов и выплата/начисление реферальных бонусов).
- Раскрытие релизной композиции `R` (`tsconfig.build.json` и `build-release.mjs` продолжают изолировать `T`-контур).

---

## 2. Информационная архитектура публичного сайта и 10 блоков лендинга (§4.2 ТЗ)

### 2.1. Маршруты `apps/web` и границы доступа

| Маршрут | Назначение | Режим / Заголовки | PWA-манифест и `<InstallBanner />` |
|---|---|---|---|
| `/` | Лендинг (10 блоков §4.2 ТЗ: `hero` .. `bottom-cta`) в `SINGLE_CITY` | SSR; при `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` (`P08A`) — `X-Robots-Tag: noindex, nofollow, noarchive`; индексируется только при `=1` в `P08B` prod | **Запрещены** (`app/layout.tsx` без `manifest`, `D116`) |
| `/request` | Мастер заявки (`CreateCallback`, 7-шаговый `CreateRepair`, `А1.2` `CreatePreliminary`) с `?mode=`, `?category=`, `?fault=`, `?ref=` | CSR + SSR-каталог, `no-store`; при `=0` (`P08A`) — `noindex`; при `=1` в `P08B` prod входит в 4 индексируемых маршрута | На шагах **запрещены**; `<InstallBanner />` только на финальном экране принятой заявки |
| `/legal/policy` | Политика обработки персональных данных (`GET /api/v1/public/legal-documents/POLICY`) | SSR из `LegalDocumentVersion`; при `=0` (`P08A`) — `noindex`; индексируется при `=1` в `P08B` prod | **Запрещены** |
| `/legal/consent` | Согласие на обработку ПДн (`GET /api/v1/public/legal-documents/CONSENT_FORM`); иные `[kind]` возвращают `404` | SSR из `LegalDocumentVersion`; при `=0` (`P08A`) — `noindex`; индексируется при `=1` в `P08B` prod | **Запрещены** |
| `/channels` | Витрина каналов (`044`, `D112`) со ссылкой на `/request` | `no-store`, **навсегда** `X-Robots-Tag: noindex, nofollow, noarchive` | **Запрещены** |
| `/client`, `/client/verify-phone`, `/client/warranty/[token]`, `/offline` | Контур «Сервисная книжка» (`045`), голосовой код и каркас талона (`503 NOT_READY` до `P13`) | `client/layout.tsx`, `no-store`, `no-referrer` (на талоне), **навсегда** `X-Robots-Tag: noindex, nofollow, noarchive` | Подключён `/client/manifest.webmanifest` и `<InstallBanner />` |
| `/crm/*`, `/staff/*`, `/api/*` | Закрытые служебные и API-маршруты (`/crm` отдаёт `404` в публичном контуре `production.test.ts`; для `TECHNICIAN` — редирект и `403`) | **Навсегда** `X-Robots-Tag: noindex, nofollow, noarchive` | Отдельный `/manifest.webmanifest` только в `/staff/*` и `/crm/*` |

### 2.2. Десять обязательных блоков лендинга §4.2 ТЗ (`/`, `info/ТЗ.md` `L188-197`)

| # | Блок | Источник в БД (строго опубликованные ревизии) | Правила честного отображения | Mobile-first UX и a11y |
|---|---|---|---|---|
| 1 | `hero` | `ServiceCityVersion` (`displayName`, `publicContact`), `BusinessSettingsVersion`, `ContentBlockRevision` (`COMPANY`/`CITY`) | Название, обещание, город, кликабельный `tel:`, кнопки «Заказать звонок» и «Оформить ремонт без звонка», плашка промокода при `?ref=`; без баннера PWA (`D116`) и без выдуманного SLA | H1, 2 равноценных CTA (`tel:` и `/request`), цели ≥ 44×44 px |
| 2 | `categories` | `CatalogDirectoryEntry` / `CatalogDirectoryVersion` (`kind = 'CATEGORY'`) | 4 активные категории техники; переход к `/request?category=...` и блоку неисправностей | Адаптивная сетка 2×2 на 360 px, семантические `<a>` |
| 3 | `symptoms-prices` | `PublicPriceEstimate` (+ `public_price_estimate_periods.closed_effective_until`), `CatalogDirectoryVersion` (`GET /api/v1/public/faults`, `/prices`) | Вилки цен по неисправностям (`minMinor..maxMinor`, `conditions`), дисклеймер диагностики и возможной стоимости запчастей; без `sourceRef`/`reviewedBy` (тарифные плашки `D114` `EXPRESS \| EVENING \| NIGHT` активируются на шаге 4 `/request` через `POST /api/v1/public/price-preview` с передачей `visitWindows`) | Фильтр категорий, ссылка `/request?fault=...` |
| 4 | `how-it-works` | `ContentBlock` / `ContentBlockRevision` (`how_it_works`) + сводка гарантийного коридора `PricingPolicyVersion` из `GET /api/v1/public/site` | Шаги из опубликованного блока: заявка → согласование времени/канала → выезд → диагностика → согласование сметы → ремонт → оплата и гарантийный талон (`D120`), без захардкоженных чисел | Нумерованный `<ol>`, контраст ≥ 4.5:1 |
| 5 | `why-us` | `ContentBlock` (`why_us`), `PricingPolicyVersion` | Подтверждаемые факты: гарантия `6–12 мес` (если задана в `PricingPolicyVersion`, без выдумок при `null`), запчасти, честная смета до работ (ЗоЗПП), реферальная программа `D123` при `referralProgram.enabled` | Краткий `<ul>` + ссылки `/legal/policy` и `/legal/consent` |
| 6 | `reviews-avito` | `ExternalReview` / `ExternalReviewRevision` | Выдержки отзывов Авито (`title`, `excerpt`, `rating`, `sourceDate`, `https://` `sourceUrl` домена `avito.ru`) + кнопки «Все отзывы на Авито» / «Оставить отзыв на Авито»; без собственной формы отзывов (§4.3 ТЗ) и без `permissionRef`/`reviewedBy` | `<article>`, `aria-label` рейтинга |
| 7 | `service-areas` | `ServiceAreaVersion` (`publishedAt != null`), `AdministrativeDistrict` (`archivedAt == null`), `ServiceAreaDistrictCoverage` | Опубликованные зоны и районы `primaryCity` с advisory связью `FULL`/`PARTIAL`, без зарубежных карт (`152-ФЗ`) | Компактный список/аккордеон районов |
| 8 | `faq` | `ContentBlock` (`faq`) | Опубликованные Q&A: диагностика, выезд, запчасти, гарантия, вечерние/ночные вызовы, порядок согласования цены | Нативные `<details>` / `<summary>` |
| 9 | `contacts` | `ServiceCityVersion` (`publicContact`, `officeHours`, `addressDisplay`), `BusinessSettingsVersion` (`operatorName`, `operatorRegistrationId`, `operatorAddress`), `GET /public/customer-channels` | Телефон `tel:`, активные способы связи `0 ₽` из `GET /public/customer-channels` (ВК/MAX без `TG` по `D115` + голосовой код `А1.2` `D117`; при `items: []` — честный `А1.2` и звонок), график из `ServiceCityVersion.office_hours`, реквизиты оператора, ссылки `/legal/policy` и `/legal/consent` | Семантические карточки, без автозвонка |
| 10 | `bottom-cta` | `ServiceCityVersion`, форма `CreateCallback` / ссылка `/request` | Повторный CTA: быстрая форма обратного звонка и переход к `/request` (подробная заявка без звонка) | `<footer>` с реквизитами/ссылками или якорной формой, цели ≥ 44×44 px |

### 2.3. Единые правила индексации `FIXLEVELUP_PUBLIC_INDEXING_ENABLED` (`P08A` против `P08B`)

- Управляемый флаг `FIXLEVELUP_PUBLIC_INDEXING_ENABLED` по умолчанию равен `'0'` в dev/CI/staging и на всём протяжении `P08A` (отсутствие переменной трактуется fail-closed как `'0'`).
- **При `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0`:** **все** маршруты закрыты `X-Robots-Tag: noindex, nofollow, noarchive` и `<meta name="robots" content="noindex, nofollow, noarchive" />` (согласовано с [`production.test.ts`](../apps/web/tests/production.test.ts)), а `/robots.txt` отдаёт `Disallow: /`.
- **При `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=1` (включается только в `P08B` на production-домене):** индексируются **только** 4 публичных маршрута — **`/`**, **`/request`**, **`/legal/policy`**, **`/legal/consent`**; при этом **`/crm/*`**, **`/staff/*`**, **`/client/*`**, **`/channels`**, **`/offline`**, **`/api/*`** **навсегда** остаются с `X-Robots-Tag: noindex, nofollow, noarchive`.

---

## 3. Клиентские формы заявки, каталог каналов и двухфазная привязка

### 3.1. Общая схема трёх путей подачи заявки

```mermaid
flowchart TD
  Start["Посетитель на / или /request"] --> BootF["Bootstrap F-сессии: browser -> form-sessions -> csrf"]
  BootF --> PathChoice{"Выбор пути"}

  PathChoice -->|"1. Обратный звонок"| CBForm["1 экран: имя, телефон, интервал, ?ref, phonePermission=true"]
  CBForm --> CBConsent["CONSENT_FORM -> POST consents"]
  CBConsent --> CBSubmit["POST /api/v1/public/callback-requests -> publicNumber"]
  CBSubmit --> FinalSuccess["Экран успеха (publicNumber) + InstallBanner (D116)"]

  PathChoice -->|"2 и 3. Подробная форма (7 шагов)"| S1["Шаг 1: категория, бренд, модель"]
  S1 --> S2["Шаг 2: симптомы и фото в памяти"]
  S2 --> S3["Шаг 3: район (POST /coverage/check -> AREA_REVIEW_REQUIRED по A-03) и адрес"]
  S3 --> S4["Шаг 4: срочность, окна P09A (J-01), вилка и плашки D114"]
  S4 --> S5{"Шаг 5: GET /public/customer-channels"}

  S5 -->|"Мессенджер (VK / MAX)"| S6M["Шаг 6: контакты, ?ref -> согласие -> фото READY -> POST /public/repair-requests"]
  S6M -->|"WAITING_CHANNEL_LINK + ETag"| S7["Шаг 7: issueChannelLink -> readChannelLink (candidateMask) -> confirmChannelLink -> MANAGER_REVIEW"]
  S7 --> FinalSuccess

  S5 -->|"Голосовой код 0 руб (А1.2)"| S6V["Шаг 6: без имени и телефона (D69) -> согласие -> фото READY -> POST /public/preliminary-intakes"]
  S6V --> VerifyScreen["/client/verify-phone: код, tel:+7..., InstallBanner (D117)"]

  S5 -->|"Выбран звонок"| CBForm
```

### 3.2. Механика трёх сценариев

1. **Быстрый обратный звонок (`CreateCallback`):** 1 экран (имя, телефон, опциональный интервал звонка `CITY`-scope, комментарий, `?ref=`), обязательный чекбокс `phonePermission: true` и запись `consents` (`REQUEST_PROCESSING`) до `POST /api/v1/public/callback-requests`. Успешный ответ возвращает `{ publicNumber, status, version }` (без `requestId`).
2. **Подробная заявка через мессенджер (`CreateRepair` → `WAITING_CHANNEL_LINK` → `channel-links*`):**
   - **Шаги 1–2:** категория, бренд/модель (`CatalogDirectoryVersion`), симптомы (`CatalogFaultServiceMapping`) и локальные фото `File[]` строго в памяти React (запрет загрузки байтов до согласия `Q02`).
   - **Шаг 3:** выбор `AdministrativeDistrict` вызывает `POST /api/v1/public/coverage/check` с телом `{ districtId }` строго без ПДн (`A-03`); сервер возвращает `outcome: 'AREA_REVIEW_REQUIRED'` с подсказками `hints` (`FULL`/`PARTIAL` или пустой список при отсутствии покрытия района), не возвращая `OUTSIDE`. Затем пользователь вводит точный адрес (итоговая оценка `IN_ZONE | OUTSIDE | REVIEW | EXCEPTION` формируется в `request_coverage_assessments` только внутри транзакции `CreateRepair` после фиксации согласия).
   - **Шаг 4:** запрос окон `POST /api/v1/public/availability/search` (`P09A`, `J-01`, `isGuaranteed: false`, при отсутствии слотов — честный `manualPreference`) и расчёт вилки через `POST /api/v1/public/price-preview` с передачей `categoryId`, `faultIds`, `urgency` и `visitWindows`: возвращаются `PublicPriceEstimate` (`available: true` с учётом `public_price_estimate_periods.closed_effective_until` либо `available: false` с `ESTIMATE_NEUTRAL_TEXT`) и плашки `ActiveTariffBadge` (`'EXPRESS' | 'EVENING' | 'NIGHT'` → `⚡ ЭКСПРЕСС / 🌆 ВЕЧЕР / 🌙 НОЧЬ`) из `PricingPolicyVersion` + `PriceRuleVersion` (`D114`).
   - **Шаг 5:** выбор **ровно одного** канала (`N06`) из `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` (без `TG` `D115`, без секретов `m11`), либо `А1.2`, либо звонка.
   - **Шаг 6:** имя, телефон, опциональный промокод (`D123`), чтение `/legal/consent` (`CONSENT_FORM`) и `/legal/policy` (`POLICY`), запись `consents` → загрузка фото через `files/public-http` в карантин/`READY` (`Q02`; при попытке загрузки без активного согласия сервер возвращает `409 CONSENT_REQUIRED`) → `POST /api/v1/public/repair-requests` (возвращает `{ publicNumber, status, version }`; `sendWrite` остаётся без `ETag` для совместимости с `p05-verify.mjs:389`).
   - **Шаг 7:** после `CreateRepair` клиент считывает `ETag` (`"p05-r1-..."`) через `GET /api/v1/public/request-session` перед вызовом `POST /api/v1/public/request-session/channel-links` (`issueChannelLink` с `If-Match`) → переход клиента в ВК/MAX → polling `readChannelLink` до `CLAIMED` с `candidateMask` и `pairing` → явное подтверждение маски `confirmChannelLink` (`If-Match`) → перевод заявки в `MANAGER_REVIEW` с ответом `{ linkId, state: 'CONFIRMED', publicNumber, status, version, replayed }` (без `requestId`).
3. **Голосовой код `А1.2` (`CreatePreliminary` → `/client/verify-phone`):** шаги 1–5 те же; на шаге 6 поля имени и телефона **скрыты и запрещены** (`D69` / `rejectContactFields`), прикладываются только согласие, фото `READY` и опциональный промокод. После `POST /api/v1/public/preliminary-intakes` клиент переходит на `/client/verify-phone`, видит `preliminaryId`/код `[A-HJ-NP-Z][0-9]{3}`, таймер TTL и кнопку `tel:+7...` (`D117`).

### 3.3. Каталог `0 / 1 / 2 / 3` (тесты `P08A`) против `1..2` / `0` (live `P08B`) и конфликт версий (`409`)

- **Правило `0 / 1 / 2 / 3` против боевого контура:** UI и тесты в `P08A` проверяют `0 / 1 / 2 / 3` синтетических опций каталога (включая удержание `TG` вне выдачи по `D115`), тогда как в боевом `M-LIVE` `P08B` число активных российских мессенджеров составляет `1..2` (`VK`, `MAX`), а в `Q24-CALLBACK-ONLY` — `0` (`items: []`).
- **`items: []` (`0` мессенджеров):** форма не ломается, показывает нейтральное уведомление и предлагает `А1.2` (`0 ₽`) и быстрый звонок.
- **`1`, `2` или `3` синтетических опций (и `1..2` `VK`/`MAX` в live):** карточки строятся динамически из `provider`, `label`, `supportedActions` без условной логики под конкретного провайдера в React.
- **`409` при устаревании `optionVersionId`/`catalogVersionId` (`N06`/`N07`):** клиент **никогда** не переключает канал тихо на звонок или другой мессенджер — выводит сообщение об обновлении каталога и кнопку «Обновить способы связи».

### 3.4. Сетевая устойчивость и память формы

- Состояние шагов хранится **только в памяти React (`useReducer`)**: ноль ПДн в `localStorage`, `sessionStorage`, `IndexedDB` или URL.
- На каждое намерение мутации (`consents`, `createCallback`, `createRepair`, `createPreliminary`, `issueChannelLink`, `confirmChannelLink`) генерируется UUIDv4 `Idempotency-Key`, который переиспользуется при сетевом повторе после обрыва.
- Экран успеха и `<InstallBanner />` открываются строго после подтверждённого ответа `200`/`201` с реальным `{ publicNumber, status, version }` (для `CreateCallback`/`CreateRepair`) или `{ preliminaryId }` (для `А1.2`); внутренний `requestId` на `F`-контур не отдаётся.

---

## 4. Клиентское PWA «Сервисная книжка», талон и реферальный вход (`D116–D118`, `D120`, `D123`)

### 4.1. Политика ненавязчивости `D116`

На `/`, на шагах 1–7 `/request`, на `/legal/policy`, `/legal/consent` и `/channels` запрещены баннеры установки PWA и `<link rel="manifest">`. Компонент `<InstallBanner />` (`beforeinstallprompt` + iOS Safari) отображается **только** на финальном экране принятой заявки, `/client/verify-phone`, `/client` и `/client/warranty/[token]`.

### 4.2. Реферальный вход на сайте (`D123`, `152-ФЗ`)

1. **Вход по `?ref=<CODE>` или ручной ввод:** формат `[A-HJ-NP-Z2-9]{6,12}`; чужие номера телефонов для приглашения не собираются.
2. **Обезличенное превью (`POST /api/v1/public/referral-codes/preview`):** в активной `F`-сессии возвращает только `{ valid, normalizedCode, friendDiscountMinor, currency, rewardMode }` (при активной программе в городе) — **никогда** ФИО, телефон, маску номера или ID пригласившего.
3. **Защита от самоприглашения:** в `CreateCallback` / `CreateRepair` сверяется HMAC телефона подающего с владельцем кода (при совпадении — `409 REFERRAL_SELF_INVITE_FORBIDDEN` и кнопка **«Продолжить без промокода»** без блокировки заказа); для `А1.2` проверка самоприглашения отложена до конвертации `redeemPreliminary`.
4. **Снимок обещания (`046`) и расчёт в `P13`:** при фиксации заявки сохраняется `buildReferralPolicySnapshot(policy)`; само начисление в `BONUS_WALLET`, задача менеджеру `CASHBACK_PAYOUT` и правило «семейного лайфхака» (`referralSameAddressPolicy`) срабатывают в `P13` после закрытия и оплаты ремонта.

### 4.3. Связка с гарантийным талоном (`D117`, `D120`)

Маршрут `/client/warranty/[token]` сохраняет заголовки `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow, noarchive` и честный ответ `503 NOT_READY` от `GET /api/v1/public/warranty-cards/:token` до реализации выпуска талонов в `P13`.

---

## 5. Локализация 152-ФЗ, безопасность ПДн и изоляция R / T

1. **Статика строго в РФ (`D115`):** системный стек или локальные шрифты (`apps/web/public/fonts`), локальные иконки (`apps/web/public/icons`), запрет зарубежных CDN, карт, трекеров и `telegram.org`. Тест `apps/web/tests/staff-pwa-152fz.test.ts` расширяется на все маршруты `P08A` (`/`, `/request`, `/legal/policy`, `/legal/consent`) и собранный бандл `.next/`.
2. **Гигиена ПДн:** ноль ПДн в URL, `SafeLogger` и `Problem+JSON` без эха введённых контактов, `Cache-Control: no-store` на ответах `F`-сессии, отсутствие `requestId` на `F`-ответах, сохранение zero-PII инварианта `Web Push`.
3. **Изоляция композиции `R`:** все новые публичные мосты `P08A` в `apps/api` монтируются строго в `bootstrap/t-main.ts` и исключены из `apps/api/tsconfig.build.json` + проверены `apps/api/scripts/build-release.mjs` и `p05-release-composition.test.ts`.

---

## 6. Срезы реализации, матрица приёмки и команды верификации

### 6.1. Срезы реализации `P08A` (синхронизировано с `P08-PLAN.md`)

| Срез | Зависимости | Содержание работ | Контракт / Контур |
|---|---|---|---|
| **`P08A-01`** | `P03`, `P04`+`046`, `P05`, `P07`+`044` (без `P09A`) | Аддитивная миграция `20261213000100_p08a_referral_intake` (`customer_referral_codes`, `preliminary_referral_attributions`, `request_referral_attributions`); модуль публичного чтения `apps/api/src/public-site/*`; публичный файловый HTTP-мост `apps/api/src/files/public-http/*`; монтирование `channel-links*` и опционального `referralCode` в `RequestIntakeController` | [`P08A-CONTRACT.md`](P08A-CONTRACT.md) (`T`-композиция API) |
| **`P08A-02`** | `P08A-01`, `045`, `P00-UX` (без `P09A`) | Мобильно-ориентированный лендинг `/` (10 блоков ТЗ §4.2, удаление старого стенда `apps/web/app/page.tsx`), юридические страницы `/legal/policy` и `/legal/consent`, быстрая форма `CreateCallback`, реферальный вход `?ref=` / промокод (`D123`), переход на голосовой код `А1.2` (`/client/verify-phone`), `REPAIR_FORM.href = '/request'` в `/channels`, эволюция `production.test.ts` и `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` по умолчанию | [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md) (`apps/web`) |
| **`P08A-03`** | `P08A-02`, **`P09A`** (жёсткий гейт `J-01`) | Подробная 7-шаговая форма `/request` (`CreateRepair` + `CreatePreliminary`), динамический клиент каталога каналов (`0/1/2/3` в тестах, `1..2` для `VK`/`MAX` при `TG=A-off`, ровно 1 выбор `N06`, `409` при устаревании `N07`), двухфазный pairing `channel-links*` (с чтением `ETag: "p05-r1-..."` через `GET /api/v1/public/request-session` перед `issueChannelLink` / `confirmChannelLink`; `sendWrite` остаётся без `ETag` для совместимости с `p05-verify.mjs:389`), загрузка фото после согласия (`Q02`, `409 CONSENT_REQUIRED` без согласия), advisory проверка района `coverage/check` (`A-03`), реальный поиск слотов `POST /api/v1/public/availability/search` (`P09A`), расчёт вилки и плашек `EXPRESS \| EVENING \| NIGHT` через `POST /api/v1/public/price-preview` (`visitWindows`, `D114`), показ `<InstallBanner />` только после успешной отправки (`D116`) | [`P08A-CONTRACT.md`](P08A-CONTRACT.md) (порт `P09A`, `channel-links*`) + [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md) (`apps/web`) |
| **`P08A-04`** | `P08A-03` | Полный набор компонентных, контрактных API/OpenAPI, a11y, mobile viewport (`360×800`, `390×844`) и Playwright E2E-тестов в `T`; проверка `152-ФЗ` и неизменности барьера `R` | [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md) + [`P08A-CONTRACT.md`](P08A-CONTRACT.md) (`apps/web` + `T`) |

### 6.2. Матрица приёмки

| Проверка | Наблюдаемый результат |
|---|---|
| 1. 10 блоков лендинга `/` | Все 10 блоков §4.2 (`hero`, `categories`, `symptoms-prices`, `how-it-works`, `why-us`, `reviews-avito`, `service-areas`, `faq`, `contacts`, `bottom-cta`) рендерятся из опубликованных ревизий БД в `SINGLE_CITY`; в SSR/DTO нет `reviewedBy`, `sourceRef`, `permissionRef` и зашитых цен/SLA |
| 2. Юрдокументы и индексация `P08A` | Доступны строго `/legal/policy` (`POLICY`) и `/legal/consent` (`CONSENT_FORM`), прочие `[kind]` → `404`; при `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` на всех маршрутах `X-Robots-Tag: noindex, nofollow, noarchive`; `/crm` и `/api/v1/requests` недоступны анониму |
| 3. `CreateCallback` | Явные `phonePermission: true` и `CONSENT_FORM`, `F`-сессия, `POST /public/callback-requests` с `Idempotency-Key`, экран успеха строго после `201`/`200` с `{ publicNumber, status, version }` (без `requestId`) |
| 4. `coverage/check` (`A-03`) | Вызов на шаге 3 передаёт только `{ districtId }` без ПДн и возвращает `outcome: 'AREA_REVIEW_REQUIRED'` с `hints` (`FULL`/`PARTIAL`), не возвращая `OUTSIDE`; итоговая оценка `IN_ZONE \| OUTSIDE \| REVIEW \| EXCEPTION` пишется в `request_coverage_assessments` при `CreateRepair` после согласия |
| 5. Окна `P09A` и плашки `D114` | Слоты из `POST /api/v1/public/availability/search` помечены `isGuaranteed: false`, при пустоте — `manualPreference`; `POST /api/v1/public/price-preview` (с передачей `urgency` и `visitWindows`) возвращает `PublicPriceEstimate` (с учётом `closed_effective_until`, либо `available: false` с `ESTIMATE_NEUTRAL_TEXT`) и плашки `ActiveTariffBadge` (`EXPRESS \| EVENING \| NIGHT` → `⚡ ЭКСПРЕСС / 🌆 ВЕЧЕР / 🌙 НОЧЬ`) |
| 6. Фотопоток (`Q02`) | Локальные файлы не покидают браузер на шаге 2; загрузка в карантин/`READY` стартует строго после записи согласия на шаге 6 (без согласия — `409 CONSENT_REQUIRED`) |
| 7. Каталог каналов `0 / 1 / 2 / 3` | Матрица `0 / 1 / 2 / 3` синтетических опций в UI/тестах (`items: []` ведёт в `А1.2`/звонок, `TG` скрыт по `D115`, секреты скрыты по `m11`), ровно 1 выбор (`N06`), при `409` нет тихого переключения (`N07`); в live `M-LIVE` `1..2` канала (`VK`, `MAX`) |
| 8. Привязка `channel-links*` | `WAITING_CHANNEL_LINK` → чтение `ETag` (`"p05-r1-..."`) через `GET /api/v1/public/request-session` (`sendWrite` без `ETag`) → `issueChannelLink` (`If-Match`) → `readChannelLink` (`CLAIMED` + `candidateMask` + `pairing`) → `confirmChannelLink` (`If-Match`) → `MANAGER_REVIEW` с `publicNumber` (без `requestId`) |
| 9. Голосовой код `А1.2` (`D69`, `D117`) | Поля имени/телефона скрыты и запрещены при `CreatePreliminary`; переход на `/client/verify-phone` с кодом `[A-HJ-NP-Z][0-9]{3}` и `tel:+7...` |
| 10. Ненавязчивость PWA (`D116`) | На `/`, `/request` (до отправки), `/legal/policy`, `/legal/consent` нет `<link rel="manifest">` и `<InstallBanner />`; баннер есть только на финале заявки и `/client/*` |
| 11. Реферальный вход (`D123`) | `?ref=` и ручной ввод показывают обезличенное превью (без ФИО/телефона); самоприглашение (`409 REFERRAL_SELF_INVITE_FORBIDDEN`) снимается кнопкой «Продолжить без промокода»; пишется снимок `046` |
| 12. Память и retry | ПДн не пишутся в `localStorage`/`sessionStorage`/`IndexedDB`/URL; повтор шлёт тот же `Idempotency-Key`; при сбое сети нет ложного успеха |
| 13. Аудит `152-ФЗ` (`D115`) | Расширенный `staff-pwa-152fz.test.ts` подтверждает ноль зарубежных CDN, шрифтов, карт, трекеров и `telegram.org` |
| 14. Изоляция `R` и верификация | `build-release.mjs`, `p05-release-composition.test.ts`, `pnpm typecheck`, тесты `api`/`web` и `web build` зелёные с `--skipped 0` |

### 6.3. Команды верификации

```powershell
corepack pnpm typecheck
corepack pnpm --filter @fixlevelup/web build
node apps/api/scripts/build-release.mjs
$env:FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS='1'; $env:FIXLEVELUP_SYNTHETIC_ORCHESTRATOR='1'; corepack pnpm exec vitest run apps/api/tests
corepack pnpm exec vitest run apps/web/tests
```

Приёмка `P08A` засчитывается строго при `--skipped 0`, зелёном релизном барьере `R` (`build-release.mjs`) и зелёной production-сборке `@fixlevelup/web`.
