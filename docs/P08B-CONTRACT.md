# P08B — инженерный и приёмочный контракт live-проверки и допуска в релиз (`R`)

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код и живые прогоны P08B не начаты; 0 новых миграций БД).** Контракт фиксирует машинно-проверяемые префлайт-инварианты БД и каталога `P07-ADM`, протокол верификации профилей `M-LIVE` и `Q24-CALLBACK-ONLY`, трассировку матрицы из 69 сценариев, правила контролируемого переноса публичных модулей из композиции `T` в релизную сборку `R`, контракт SEO/`noindex` заголовков и формат доказательств приёмки.

[Журнал аудита P08](P08-AUDIT.md) · [План P08](P08-PLAN.md) · [Спецификация P08A](P08A-SPEC.md) · [Серверный контракт P08A](P08A-CONTRACT.md) · [UI-контракт P08A](P08A-UI-CONTRACT.md) · [Спецификация P08B](P08B-SPEC.md) · [P07-MAX-LIVE-CONTRACT](P07-MAX-LIVE-CONTRACT.md) · [P07-06-CONTRACT](P07-06-CONTRACT.md)

---

## 0. Решения владельца, отсутствие DDL и входные гейты

`P08B` не добавляет миграций БД (**`0` DDL**), работая строго поверх применённой цепочки миграций `P08A`: ядра `P01–P07`, `045` (`STAFF-PWA-CORE`), `046` (`P04-EXT`), `p08a_referral_intake`, миграции `P09A` и (при публикации `VK` в профиле `M-LIVE`) принятой к этому моменту `047` (`P07-VK-ACTIVE`).

| Решение | Правило в `P08B` | Раздел |
|---|---|---|
| **`D115`** | `P07-TG` в `FROZEN / A-off`; `TELEGRAM_AUTH_ENABLED=0` (`404`); `src/channels/telegram` навсегда вне `R`; `152-ФЗ` | §1.3, §3, §4 |
| **`D116`** | PWA «Сервисная книжка» без баннера на входе; 1-tap установка ярлыка после подачи заявки | §2 (`D116`) |
| **`D117`** | Подтверждение `0 ₽` (`VK`/`MAX`/`А1.2`); `/client/warranty/[token]` → `503 NOT_READY` без ПДн и с `noindex` | §2 (`D117`), §4 |
| **`D118`** | Единый визуальный UX-контур (Сайт/PWA, VK Mini App, MAX Mini App); лаконичные карточки в чате | §2 (`2`, `3`, `M02`) |
| **`D119`** | Единое рабочее PWA сотрудников (`/staff/manager/preliminary`, `/crm/*`), `Web Push` строго без ПДн | §2 (`А1.2`) |
| **`D120`** | Защищённый каркас гарантийного талона без выпуска реального талона до `P13` | §2 (`D117`) |
| **`D123`** | Неизменяемый снимок `foundation.request_referral_attributions` (`snapshot_sha256`) при `?ref=` / промокоде | §2 (`D123`) |
| **`Q24` / `m6`** | `Q24-CALLBACK-ONLY` — только по явному решению владельца; `last-off guard` в `no-call`; без авто-деградации | §1.4, §3 |
| **`S3`** | `MAX -> P08B` и `VK -> P08B` условны (только при публикации канала); `M-LIVE` требует `>= 1` мессенджер | §1.4, §3 |
| **`m11`** | Публичный каталог возвращает `supportedActions: []` (`CONFIRM_VISIT` и др. закрыты до `P09B`) | §1.4 |
| **`m12`** | Раздельные вердикты: `P08A` (`T`) ≠ `P08B` (`R`); отчёт строго по утверждённому профилю | §5 |

---

## 1. Машинно-проверяемый Preflight готовности (БД, контент, каталог A–E, D115)

На шаге **`P08B-01`** запускается read-only CLI **`apps/api/src/public-site/release-preflight.ts`** (работает через `fixlevelup_runtime` без мутаций БД и без вывода секретов/ПДн). При нарушении любого инварианта CLI завершается с кодом `!= 0` и списком блокеров.

### 1.1. Город и бизнес-настройки (`SINGLE_CITY`)

```sql
-- 1. Активная настройка бизнеса (20261121000100 + 20261121000400)
SELECT b.version, b.launch_mode, b.primary_city_id,
       b.operator_name, b.operator_registration_id, b.operator_address, b.legal_review_ref
FROM foundation.business_settings_versions b ORDER BY b.version DESC LIMIT 1;
-- Инвариант: launch_mode = 'SINGLE_CITY', все 4 текстовых поля непустые и без TEST/SYNTHETIC.

-- 2. Ровно один ACTIVE город, равный primary_city_id
SELECT c.id, c.code, c.current_version_id, v.public_contact, v.office_hours, v.published_at
FROM foundation.service_cities c
JOIN foundation.service_city_versions v ON v.id = c.current_version_id AND v.city_id = c.id
WHERE c.lifecycle = 'ACTIVE';
-- Инвариант: 1 строка, c.id = primary_city_id, published_at IS NOT NULL, реальный public_contact.
```

### 1.2. Юридические документы и контент

1. **Юрдокументы:** в `foundation.legal_documents` + `legal_document_versions` (`current_version_id IS NOT NULL`) опубликованы `POLICY` и `CONSENT_FORM` для `purpose = 'REQUEST_PROCESSING'` с `reviewed_by IS NOT NULL`, валидным SHA-256 `checksum` и без `SYNTHETIC`/`TEST_ONLY` в `source_ref`; при Ветви B межканального согласия (`MAX`/`VK` в `M-LIVE`) также опубликован `CONSENT_FORM` с `purpose = 'CROSS_CHANNEL_IDENTITY'`.
2. **Контент и витрина:** все 10 секций лендинга имеют опубликованные неархивные блоки в `foundation.content_blocks` (`archived_at IS NULL AND current_revision_id IS NOT NULL`) с ревизиями в `content_block_revisions` без `Lorem ipsum`; для `primary_city_id` активны `foundation.service_areas` (`archived_at IS NULL AND current_version_id IS NOT NULL`), `foundation.public_price_estimates` (с `public_price_estimate_periods`) и подтверждённые отзывы Авито в `foundation.external_reviews` / `external_review_revisions` (`source_url`, `source_date`, `permission_ref`).

### 1.3. Жёсткий гейт заморозки Telegram (`D115`)

- **Runtime:** `process.env.TELEGRAM_AUTH_ENABLED !== '1'` (`0` или не задан → `loadTelegramAuthConfig` в `apps/api/src/auth/telegram-auth.config.ts` не монтирует `TelegramAuthController`, `POST /api/v1/auth/telegram-miniapp` даёт `404`), `TELEGRAM_BOT_TOKEN` не задан.
- **Каталог `P07-ADM`:** в `foundation.channel_offer_catalog_current` → `channel_offer_catalog_entries` → `customer_channel_option_versions` для `provider = 'TG'` **0** строк с `offer_enabled = true` (опция отсутствует или `offer_enabled = false`).

### 1.4. Гейт профиля выпуска (`M-LIVE` vs `Q24-CALLBACK-ONLY`)

Целевой профиль выпуска задаётся явной переменной окружения запуска **`FIXLEVELUP_RELEASE_PROFILE`** (`'M_LIVE'` | `'CALLBACK_ONLY_Q24'`, без неявного автопереключения; в `foundation.channel_policy_versions` по миграции `040` хранятся только числовые TTL-пороги, `callback_daily_limit` и `reason`, без колонки профиля `Q24`) и сверяется с `evaluateReadiness(client, optionVersion, environment, now)` (`apps/api/src/channels/admin/readiness.ts:72-73`):

1. **`M-LIVE` (`FIXLEVELUP_RELEASE_PROFILE=M_LIVE`):** в текущем каталоге `REQUEST_CONFIRMATION` минимум 1 запись (`provider IN ('VK', 'MAX')`, `lifecycle = 'FINALIZED'`, `offer_enabled = true`) с `connection_id IS NOT NULL`, `environment = 'LIVE'`, `state = 'ACTIVE'`, `maintenance = false` (`channel_connection_controls`) и `evaluateReadiness(client, optionVersion, environment, now).ready === true` (актуальные `channel_readiness_checks` `C-tech`, `PASS` в `channel_live_acceptances` `C-live`, 3 `VERIFIED` строки `channel_capability_evidence` `D` с `source_type <> 'OWNER_ASSUMPTION'`). При публикации `VK` дополнительно проверено снятие `D105` (`047` + `vkContactProofEnabled = true`).
2. **`Q24-CALLBACK-ONLY` (`FIXLEVELUP_RELEASE_PROFILE=CALLBACK_ONLY_Q24`):** preflight проверяет, что:
   - `foundation.channel_offer_catalog_current` пуст (`0` строк в `foundation.channel_offer_catalog_entries` для текущего каталога, `items: []`);
   - в активной записи `foundation.channel_policy_current` → `foundation.channel_policy_versions` задан `callback_daily_limit > 0`;
   - в `foundation.reference_entries` / `reference_entry_versions` опубликованы активные интервалы `type = 'CALLBACK_INTERVAL'` для города;
   - в `foundation.service_city_versions.public_contact` активен телефон диспетчерской (в т.ч. для `А1.2`).

---

## 2. Трассировка матрицы из 69 сценариев и живых приёмочных прогонов (`P08B-02`)

Прогоны `P08B-02` сохраняют исходную нумерацию матрицы из 69 сценариев (`ROADMAP.md §4–§7`, `S4`). Сценарий **`3`** сохраняет ID: часть `TG` фиксируется как `FROZEN / A-off` (`D115`), а двухфазная привязка `WAITING_CHANNEL_LINK` без `Start`/согласия проходит на активных `VK`/`MAX` (совместно с `M02`).

| ID | Предусловие | Живое действие (`P08B-02`) | Проверяемое состояние (БД / API / CRM) | Критерий PASS |
|---|---|---|---|---|
| **1** | `ACTIVE` город, `CALLBACK_INTERVAL`, `CONSENT_FORM` | Отправка формы «Обратный звонок» с телефона | `requests.status = 'CALLBACK_REQUIRED'`, `phone_permission_events = 'GIVEN'`, `request_intake_provenance`, карточка в CRM | Заявка в CRM/дашборде `callbackRequired` |
| **2** | Профиль `M-LIVE`, активен `VK` и/или `MAX` | Полная `no-call` заявка → привязка в `VK`/`MAX` → `CONFIRM` | `requests.status = 'MANAGER_REVIEW'`, `bindingState = 'ACTIVE'`, `consentState = 'GIVEN'`, `callPolicy = 'DO_NOT_CALL'` | В CRM `callAllowed = false`, карточка в чате |
| **3** | `D115`: `TG` `A-off`; активный `VK`/`MAX` в `M-LIVE` | Проверить отказ `TG`; создать заявку в `VK`/`MAX` без привязки | `TG` нет в каталоге; заявка `VK`/`MAX` в `WAITING_CHANNEL_LINK`, `channel_endpoint_permissions` пуст | Ноль unsolicited-сообщений и `TG`-опций |
| **4** | `F`-сессия, S3 + `sharp` pipeline | Загрузка фото с телефона с EXIF GPS + чтение в CRM и чужой `F` | `files` = `READY`, EXIF удалён, CRM читает фото, чужой запрос → `403`/`404` | Фото в CRM без EXIF; IDOR блокирован |
| **5** | Опубликованы `service_areas` (`archived_at IS NULL AND current_version_id IS NOT NULL`) | Ввод района/адреса вне зон города | До согласия `POST /api/v1/public/coverage/check` по `districtId` → `outcome = 'AREA_REVIEW_REQUIRED'` с `hints`; после `CreateRepair` в `foundation.request_coverage_assessments` записаны `outcome IN ('OUTSIDE', 'REVIEW')` (из схемы `'IN_ZONE'`, `'OUTSIDE'`, `'REVIEW'`, `'EXCEPTION'`) и `reason IN ('OUTSIDE_REVIEW', 'OVERLAP_REVIEW', 'OPERATOR_REVIEW')` | Честное предупреждение, заявка сохранена с корректным assessment |
| **6** | Активный `P09A` | Выбор занятого окна / отсутствие слотов | Отказ брони занятого слота / переход к `manualPreference` | Нет ложного подтверждения окна |
| **M02** | Активен `VK` или `MAX` в `M-LIVE` | Вход без `Start`, либо `message_deny` / `bot_stopped` | `WAITING_CHANNEL_LINK`, `channel_permission_events = 'DENIED'` (при отказе), outbox пуст | Ноль ложных грантов `E`, доступен retry |
| **N04** | Смесь каналов (активный `VK`/`MAX`, замороженный `TG`) | `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` | Только `A ∧ B ∧ C-tech ∧ C-live ∧ D`, `supportedActions: []`, без секретов | Список совпадает с `evaluateReadiness` |
| **N05** | Открыта привязка `WAITING_CHANNEL_LINK` | Админ ставит `A-off` и публикует; клиент завершает `CLAIM` + `CONFIRM` | Новый `GET /public/customer-channels` скрывает канал; старая заявка → `MANAGER_REVIEW` | Изоляция новых заявок от выданной привязки |
| **N06** | Открыта форма `/request` | Подмена `optionVersionId`/`catalogVersionId` или двойной выбор | `400`/`409`, заявка не создаётся | Выбор фиксируется в `request_channel_choices` |
| **N07** | Форма открыта с каталогом `vN` | Админ публикует `vN+1` до submit клиента | `409 CHANNEL_OPTIONS_CHANGED`; повтор с тем же `Idempotency-Key` идемпотентен | Обновление списка без авто-звонка |
| **N08** | Роли `M`/`T` без `channels.options.manage` / `channels.options.publish` и два `A` (`P07-ADM`) | Попытка `M`/`T` изменить черновик `A` или вызвать `publish` + конкурентный `PublishChannelCatalog` двумя `A` с одним `If-Match: "vN"` | Для `M`/`T` → **`403 CHANNEL_EVIDENCE_FORBIDDEN`**; победивший `A` поднимает `row_version` до `N+1` и пишет `P07_ADM_PublishChannelCatalog` (`previousCatalogId`, `catalogId`, `revision`, `reason`, `entries`; `old`/`new`/`reason` — в `UpdateChannelOptionDraft`) без секретов, второй `A` со старым `If-Match` получает **`412 PRECONDITION_FAILED`** (`409 CHANNEL_EVIDENCE_CONFLICT` по уже `FINALIZED` черновику с `v(N+1)`) | RBAC и атомарность каталога подтверждены |
| **N09** | Канал `VK`/`MAX` в `M-LIVE` | Отзыв `D` или `Suspend` подключения | Канал убран из каталога; старые согласия не переписаны, звонок не включён | Исходящие остановлены, история цела |
| **G01–G07** | `SINGLE_CITY` (`primary_city_id`) | Проверка `intake_city_id`, `timezone`, районов и попытки подмены `cityId` с клиента | Инвариант `SINGLE_CITY`, неизменяемость `request.city_id`, отказ на подмену `cityId` с клиента, `CITY`-scope для `CALLBACK_INTERVAL` | Нулевая межгородская утечка |
| **D116** | Чистый профиль браузера | Визит на `/` → подача заявки → пост-экран | На входе баннера нет; после отправки доступен 1-tap ярлык «Сервисной книжки» | Нет попапа до заявки; ярлык ставится |
| **D117** | Очередь `А1.2` (`045`), `/staff/manager/preliminary` | `Preliminary` → звонок с кодом → конвертация (`redeemPreliminary`); отдельно `/client/warranty/[token]` | `preliminary` → `CONSUMED`, `Request` в `NEW` (`version = 1`, `request_contact_attestations = 'MANAGER_ENTERED_UNVERIFIED'`; далее `ConfirmPhoneCallback` → `MANAGER_CONFIRMED_CALLBACK`); `/api/v1/public/warranty-cards/:token` → `503 NOT_READY` | Цикл `0 ₽` без ПДн в пуше; на талоне `noindex` |
| **D123** | `pricing_policy_versions` с `referral_enabled = true` | Вход по `?ref=` / промокод → отправка; самоприглашение | Запись в `foundation.request_referral_attributions` (`snapshot_sha256`), отказ на self-ref | Снимок неизменяем; self-ref отклонён |

---

## 3. Реальная транзитивная схема допуска модулей в релизную композицию `R` (`P08B-03`)

До завершения `P08B-02` и явного решения владельца о переводе в `R` файлы [`apps/api/tsconfig.build.json`](../apps/api/tsconfig.build.json) (`exclude`, строки `9–15`), [`apps/api/scripts/build-release.mjs`](../apps/api/scripts/build-release.mjs) (`prohibited`, строки `9–24`) и тест [`apps/api/tests/p05-release-composition.test.ts`](../apps/api/tests/p05-release-composition.test.ts) остаются закрытыми.

При проектировании допуска `P08B-03` учитываются точные пути кодовой базы и реальный транзитивный граф импортов компилятора TypeScript (`tsc -p tsconfig.build.json`):
- **Точные пути модулей:** файловый мост `P08A` — это **`apps/api/src/files/public-http`** (а не `src/files/client-files` из `P07-04c`); логика очереди `А1.2` находится внутри **`apps/api/src/requests/intake/{http,preliminary}.ts`** (а не в несуществующем `src/crm/preliminary`); `PublicCustomerChannelsController` находится в **`apps/api/src/channels/admin/http.ts`**.
- **Транзитивные импорты `tsc`:** `src/form-session/service.ts:33` импортирует `fenceClientFileGrantsForConsent` из `src/files/client-files/access.ts`; `src/requests/intake/service.ts` импортирует `src/files/file-access/ready-attachment.ts`, `src/history`, `src/contact-tasks` и соседние подпапки `src/requests/{registry,card,search,dashboard}`, а воркер уведомлений опирается на `src/notifications` (при этом `src/notifications/synthetic-templates.ts` не монтируется в prod runtime).

Ниже зафиксирована **двухконтурная матрица `R` в `P08B-03`**:

### 3.1. Общее доменное ядро (раскрывается в `R` в обоих профилях: `Q24-CALLBACK-ONLY` и `M-LIVE`)

| Модуль / Путь `apps/api/src/` | До `P08B-03` (`T`) | В `R` (`Q24-CALLBACK-ONLY` и `M-LIVE`) | Причина и граница допуска |
|---|---|---|---|
| `src/public-site` | Исключён / не в `R` | **Включён** | Публичное API лендинга, прайс-вилок, юрдоков и рефвхода |
| `src/scheduling` (`SchedulingModule` из `P09A`) | В `exclude` / `prohibited` | **Включён** | Реализует `PUBLIC_AVAILABILITY_PORT` (`POST /api/v1/public/availability/search`, `J-01`, `D124` — оба режима `LIVE_CAPACITY` и `STANDARD_WINDOWS`) |
| `src/files/public-http` | Не в `R` | **Включён** | HTTP-мост загрузки файлов `F`-сессии и CRM-чтение вложений `M/A` (`GET /api/v1/requests/:id/attachments*`, сценарий `4`) |
| `src/files/file-access/ready-attachment.ts`, `src/files/client-files` | В `exclude` / `prohibited` | **Включён** | Целостность графа согласий `form-session` (`src/form-session/service.ts:33` → `src/files/client-files/access.ts`) и приём `READY`-вложений в `requests/intake/service.ts` |
| `src/form-session` | В `exclude` / `prohibited` | **Включён** | `F`-сессия, CSRF, согласия и district-only `coverage/check` |
| `src/requests` (`intake`, `preliminary`, `registry`, `card`, `search`, `dashboard`) | В `exclude` / `prohibited` | **Включён** | `CreateCallback`, `CreatePreliminary` (`intake/preliminary.ts`), `CreateRepair`, `channel-link`, CRM-очередь и карточка (`P06` под `P05AuthorizationApi` / `sessionToken`) |
| `src/history`, `src/contact-tasks` | В `exclude` / `prohibited` | **Включён** | Прямые импорты `src/requests/intake/service.ts` |
| `src/notifications` (строго с `production-templates.ts`) | В `exclude` / `prohibited` | **Включён (без `synthetic-templates.ts`)** | Опора воркера уведомлений на `production-templates.ts`; тестовый `src/notifications/synthetic-templates.ts` выносится в тестовый хелпер или блокируется в `prohibited` |
| `src/infrastructure/admission/{launcher,registry,control-contour}.ts` | В `exclude` / `prohibited` | **Включён** | Инфраструктурный контур допуска и проверок пулов |
| **`src/channels/admin`** | В `exclude` (`src/channels`) | **Включён** | Поставляет `PublicCustomerChannelsController` (`src/channels/admin/http.ts`) и управление политикой `P07-ADM`, отвязан от конкретных адаптеров |
| **`src/channels/shared`** | В `exclude` (`src/channels`) | **Включён** | Обязательно раскрывается в обоих профилях (`Q24-CALLBACK-ONLY` и `M-LIVE`), т.к. `apps/api/src/notifications/production-templates.ts:9-17` статически импортирует `../channels/shared/typography.js`, а `src/public-site` — `src/channels/shared/estimate-preview.ts` (без `src/channels/shared` `tsc` эмитит файлы в `dist/channels/shared/` и валит `build-release.mjs`); содержит только чистые контракты без секретов и без `telegram` |

### 3.2. Канальные адаптеры, мосты и постоянный запрет `Telegram` (`D115`)

В `apps/api/tsconfig.build.json` (`exclude`) и `apps/api/scripts/build-release.mjs` (`prohibited`) грубое исключение всего поддерева `src/channels` заменяется точечными путями адаптеров и раннеров:

| Поддерево / Файл `apps/api/src/` | До `P08B-03` (`T`) | `R` в `Q24-CALLBACK-ONLY` | `R` в `M-LIVE` (после `P07-MAX-LIVE` Mode B) |
|---|---|---|---|
| `src/channels/vk`, `src/channels/max` | В `exclude` (`src/channels`) | **Исключён (`exclude` / `prohibited`)** | **Включаются только фактически принятые живые адаптеры** (`vk` при `Q22`+`047` и/или `max` при `Q21`) |
| `src/staff-notifications/alert-channels-bridge` | В `exclude` / `prohibited` | **Исключён (`exclude` / `prohibited`)** | **Включён только соответствующий мост** принятых живых каналов (`VK`/`MAX`) |
| `src/channels/live` | В `exclude` (`src/channels`) | **Исключён целиком (`exclude` / `prohibited`)** | **Разделён по [`P07-MAX-LIVE-CONTRACT.md:150-152`](P07-MAX-LIVE-CONTRACT.md#L150-L152):** runtime-файлы `src/channels/live/{secret-provider,tls-trust,readiness-checker,legal-documents-seed}.ts` (статически импортируемые `vk.module.ts:21`, `max.module.ts:75`, `max-alert-bridge.ts:7`) **включаются в `R`** (причём для `VK`-only `M-LIVE` `readiness-checker.ts:28-33` отвязывается от прямого статического импорта `../max/{max.client,max.types}.js` через инъектируемый `MaxReadinessProbePort` по аналогии с `VkReadinessProbePort` на `:72-84`, чтобы `tsc` не эмитил `dist/channels/max/*`), а CLI/стендовые раннеры `src/channels/live/{live-acceptance-runner,report-store,checker-cli,index}.ts` **остаются в `exclude` / `prohibited`** |
| `src/infrastructure/cloud-witness` и `src/files/file-restore/p07-client-restore.ts` (`D101`, `P07-STORE`) | В `exclude` / `prohibited` | **Исключены целиком (`exclude` / `prohibited`)** | **Разделены по [`P07-MAX-LIVE-CONTRACT.md:150,152`](P07-MAX-LIVE-CONTRACT.md#L150-L152):** runtime/restore-модули `src/infrastructure/cloud-witness/{adapters,durable-store,composition,restore-composition,...}.ts` и `src/files/file-restore/p07-client-restore.ts` **включаются в `R`** (для боевых dual-write портов `ClientFileLedgerPort`, `RevocationJournalPort`, `RevocationRuntimeGate` в `VkChannelModule`/`MaxChannelModule`), тогда как T-only CRM-файлы `src/infrastructure/cloud-witness/{http,cloud-witness.module,admin-service,t-composition,index}.ts` **остаются в `exclude` / `prohibited`** (до отдельного релизного гейта админки `P07-STORE`) |
| `src/bootstrap/{t-main,t-worker}.ts` (а также `src/dispatch`, `src/files/technician-access` при наличии `P09B` в дереве) | В `exclude` / `prohibited` | **Исключены (`exclude` / `prohibited`)** | **Исключены (`exclude` / `prohibited`)** (`t-main`/`t-worker` в `R` никогда не входят; `dispatch` и `technician-access` раскрываются только на релизном гейте `P09B`/`P10`) |
| **`src/channels/telegram`** (`'channels/telegram'`, `D115`) | В `exclude` (`src/channels`) | **НАВСЕГДА В `exclude` и `prohibited`** | **НАВСЕГДА В `exclude` и `prohibited`** (на весь период действия `D115`; `TELEGRAM_AUTH_ENABLED=0` в сборке и runtime) |

### 3.3. Точки входа релизной композиции `R` (`app.module.ts`, `worker.module.ts`, `bootstrap/*`)

На шаге **`P08B-03`** помимо обновления `tsconfig.build.json` и `build-release.mjs` обновляются точки входа релизной композиции **`apps/api/src/app.module.ts`**, **`apps/api/src/worker.module.ts`** и **`apps/api/src/bootstrap/{api,worker,factories}.ts`**:
1. **HTTP-конвейер `R` (`createApi` в `apps/api/src/bootstrap/factories.ts` и `apps/api/src/bootstrap/api.ts`):** вместо голого `boundedJson` подключается `intakeBody` (с исключением бинарного `POST /api/v1/public/files/upload-intents/:intentId/upload` и делегированием листовых `RouteFamilyPolicy` `public-site` / `public-files` в `boundedJson` без широкого префикса `/api/v1/public`), так как `RequestIntakeController` требует сырой `Buffer` в `req.body`.
2. **`AppModule.register` (`apps/api/src/app.module.ts`):** монтирует модули выбранного профиля выпуска — `PublicSiteModule`, `SchedulingModule` (`PUBLIC_AVAILABILITY_PORT`), `PublicFilesHttpModule`, `FormSessionModule`, `RequestIntakeModule`, `ChannelAdminModule` с конфигурацией `{ environment: 'LIVE', composition: 'R', callbackOnlyProfileAccepted: releaseProfile === 'CALLBACK_ONLY_Q24' }` (по [`apps/api/src/channels/admin/journal.ts:18-25`](../apps/api/src/channels/admin/journal.ts#L18-L25)), плюс фактически принятые живые адаптеры `VkChannelModule` / `MaxChannelModule` в `M-LIVE` *(с fail-closed флагом `miniAppHubEnabled: false`, пока `T`-only Mini App BFF `MaxMiniAppAppModule`/`VkMiniAppAppModule` не допущен в `R`, чтобы чат в `R` не рендерил кнопки «Сервисная книжка» и не выпускал токены `MINIAPP_BOOTSTRAP`)*. `TelegramAuthController` и `src/channels/telegram` не монтируются (`TELEGRAM_AUTH_ENABLED=0`).
3. **`WorkerModule.register` (`apps/api/src/worker.module.ts`, `apps/api/src/bootstrap/worker.ts` и `createWorker`):** монтирует обработчики outbox уведомлений (включая `production-templates.ts` и порты принятых живых каналов в `M-LIVE`) без `telegram`.

### 3.4. Контрактные тесты релиза (`p05-release-composition.test.ts`, `p07-adapter-logs.test.ts`, `p07-not-ready-http.test.ts`, `p07-max-live-q18-gates.test.ts`)

На шаге **`P08B-03`** синхронно обновляются все четыре теста, пинящие границу композиции `R` (согласованно с [`P07-MAX-LIVE-CONTRACT.md:150`](P07-MAX-LIVE-CONTRACT.md#L150)):
- [`apps/api/tests/p05-release-composition.test.ts`](../apps/api/tests/p05-release-composition.test.ts) **обновляется на месте с сохранением имени файла** (так как [`apps/api/tests/p07-adapter-logs.test.ts:150`](../apps/api/tests/p07-adapter-logs.test.ts#L150) читает этот путь через `readFileSync`), проверяя на чистом `tsc -p tsconfig.build.json --outDir <fresh temp>`:
  1. Точный allowlist маршрутов выбранного профиля (`Q24-CALLBACK-ONLY` или `M-LIVE` по `FIXLEVELUP_RELEASE_PROFILE`) и отсутствие запрещённых поддеревьев из `prohibited` (`build-release.mjs`).
  2. Полное отсутствие `channels/telegram` в артефактах `dist/` и запрет в `tsconfig.build.json` (`exclude`) и `build-release.mjs` (`prohibited`).
  3. Сборочный и runtime-гейт `TELEGRAM_AUTH_ENABLED=0` с ответом **`404`** на `POST /api/v1/auth/telegram-miniapp`.
  4. Реальную проводку `R`-точек входа: использование `intakeBody` в `createApi`, монтирование `PublicSiteModule` / `SchedulingModule` / `PublicFilesHttpModule` / `FormSessionModule` / `RequestIntakeModule` / `ChannelAdminModule` (`environment: 'LIVE', composition: 'R'`) в `AppModule.register` и outbox-портов без `telegram` в `WorkerModule.register`.
- [`apps/api/tests/p07-adapter-logs.test.ts:134-155`](../apps/api/tests/p07-adapter-logs.test.ts#L134-L155), [`apps/api/tests/p07-not-ready-http.test.ts:423-434`](../apps/api/tests/p07-not-ready-http.test.ts#L423-L434) и [`apps/api/tests/p07-max-live-q18-gates.test.ts:752-769`](../apps/api/tests/p07-max-live-q18-gates.test.ts#L752-L769) обновляются с прежних широких проверок (`'src/channels'`, `'src/requests'`, `'src/notifications'`, `'src/history'`, `'src/files/client-files'`) на проверку точечного запрета `'src/channels/telegram'` (`'channels/telegram'`), `src/bootstrap/{t-main,t-worker}.ts` и неопубликованных поддеревьев выбранного профиля (при сохранении проверки 6 литералов `channel_*` в `safe-logger.ts`).

---

## 4. Контракт HTTP-заголовков, SEO, индексации и `152-ФЗ` сетевой чистоты

| Маршрут (`apps/web` / `apps/api`) | `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` | `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=1` | `Cache-Control` / `Referrer-Policy` / `CSP` |
|---|---|---|---|
| `/`, `/legal/policy`, `/legal/consent` | `X-Robots-Tag: noindex, nofollow, noarchive` | **Индексируемы** (`canonical` + `LocalBusiness` JSON-LD на `/`, входят в `sitemap.xml`) | `Cache-Control: public, max-age=60, stale-while-revalidate=300`; `CSP: default-src 'self'` |
| `/request` | `X-Robots-Tag: noindex, nofollow, noarchive` | **Индексируема** (входит в `sitemap.xml`, `canonical`) | `Cache-Control: no-store` (динамическая страница мастера заявки); `Referrer-Policy: no-referrer`; `CSP: default-src 'self'` |
| `/crm/*`, `/staff/*` | `X-Robots-Tag: noindex, nofollow, noarchive` | `X-Robots-Tag: noindex, nofollow, noarchive` **(всегда)** | `no-store`; `Referrer-Policy: same-origin` |
| `/client/*`, `/client/warranty/:token`, `/channels`, `/offline`, `/api/*` | `X-Robots-Tag: noindex, nofollow, noarchive` | `X-Robots-Tag: noindex, nofollow, noarchive` **(всегда)** | `no-store`; `Referrer-Policy: no-referrer` |

- **`GET /robots.txt` и `GET /sitemap.xml`:** при `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0` `robots.txt` отдаёт `User-agent: *` + `Disallow: /`, а `sitemap.xml` пуст / `404`. При `1` `robots.txt` разрешает `/`, `/request`, `/legal/` и явно закрывает `/crm/`, `/staff/`, `/client/`, `/channels`, `/offline`, `/api/`, а `sitemap.xml` включает только канонические публичные URL.
- **Playwright HAR-аудит `152-ФЗ` (`P08B-02`):** все сетевые запросы при прохождении сайта/форм проверяются в автоматическом тесте:

```ts
const allowedOrigin = new URL(webPublicOrigin).origin;
for (const entry of har.log.entries) {
  const u = new URL(entry.request.url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') continue; // игнорируем blob:/data: превью фото в памяти
  expect(u.origin).toBe(allowedOrigin); // ноль внешних CDN, шрифтов и трекеров
  expect(u.search).not.toMatch(/(phone|tel|name|address|token|session)=/i); // ноль ПДн в URL
}
```

Переход на внешний ресурс (`vk.com`/`vk.ru` или `max.ru`) допустим только как явная навигация по клику клиента на шаге привязки мессенджера.

---

## 5. Формат артефактов приёмки P08B в `docs/SUBTASKS-EVIDENCE.md`

Пакет сдачи `P08B` в [`docs/SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md) обязан содержать:
1. **Привязка к `P08A`:** SHA коммита `P08A` и подтверждение **`0` новых DDL-миграций** в `P08B`.
2. **Протокол preflight (`P08B-01`):** профиль (`M-LIVE` / `Q24-CALLBACK-ONLY`), результат проверки `SINGLE_CITY`, юрдокументов, Авито-отзывов и заморозки `TG` (`D115`, без секретов и ПДн).
3. **Таблица матрицы (`P08B-02`):** итоги `PASS` по `1, 2, 3` (`TG = FROZEN/A-off`), `4, 5, 6, M02, N04, N05, N06, N07, N08` (права RBAC и конкурентная публикация каталога в `P07-ADM` по `ROADMAP.md:590`), `N09`, правилу `m6` (`last-off guard` / `CHANNEL_LAST_OFFER_GUARD` для `Q24` по `ROADMAP.md:372`), `G01–G07`, `D116`, `D117`, `D123` с обезличенными ID квитанций (`request_id`/`public_number`).
4. **Скриншоты и UX-одобрение владельца:** комплекты mobile (`360px`, `390px`) и desktop (`1440px`) для лендинга, формы с вилкой `D114`, экрана `/client/verify-phone`, ярлыка «Сервисной книжки», талона `/client/warranty/[token]`, карточки CRM и `/staff/manager/preliminary` с явным одобрением владельца.
5. **HAR-сводка `152-ФЗ` и SEO:** подтверждение `100%` запросов к `webPublicOrigin`, `0` утечек ПДн, `noindex` на staging/служебных маршрутах и `/robots.txt` / `/sitemap.xml`.
6. **Сборка `R` и тесты (`P08B-03`):** `node apps/api/scripts/build-release.mjs` (`PASS`) и точное количество зелёных тестов (включая обновлённые `p05-release-composition.test.ts`, `p07-adapter-logs.test.ts`, `p07-not-ready-http.test.ts`, `p07-max-live-q18-gates.test.ts` и исключение `src/channels/telegram`) при **`0 failed, 0 skipped`** (`--skipped 0`).
