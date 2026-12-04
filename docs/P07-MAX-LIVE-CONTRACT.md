# P07-MAX-LIVE — эксплуатационный и интеграционный контракт подключения и live-приёмки (TG, VK, MAX)

**Редакция 1.4 · 04.12.2026 · принят владельцем 04.12.2026; готов к началу написания кода (эксплуатационный и интеграционный этап, строка 76 `P07-PLAN.md`).**
Основание — [P07-MAX-LIVE-SPEC (ред. 1.4)](P07-MAX-LIVE-SPEC.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [P07-ADAPTER-CONTRACT (ред. 0.11)](P07-ADAPTER-CONTRACT.md), [P07-STORE-CONTRACT (ред. 1.4)](P07-STORE-CONTRACT.md), [P07-TG-SPEC](P07-TG-SPEC.md), [P07-VK-CONTRACT](P07-VK-CONTRACT.md), [P07-MAX-CONTRACT (ред. 1.4)](P07-MAX-CONTRACT.md), [DECISIONS D19–D24, D53–D54, D88–D92, D104–D108, D110–D114](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026).

---

## 0. Область действия, базовый срез `P07-ADAPTER-CORE` и принцип единого живого контура (`D107`, `D108`)

1. **Опора на `P07-ADAPTER-CORE` и независимость каналов (`D108`).** Этап `P07-MAX-LIVE` не вносит новых DDL-миграций БД и опирается на принятые срезы `P07-ADM` (`040–042`), `P07-STORE` (`043`, ред. `1.4`), **`P07-ADAPTER-CORE`** (`044` + `src/channels/shared/` + ядровые дельты + страница `/channels` по `D112` + шторка `apps/miniapp` по `D113`) и независимые адаптеры `P07-TG`, `P07-VK`, `P07-MAX`. Живая приёмка и публикация каждого канала независимы: допуск `TG` не блокируется `Q21` (MAX) или `Q22` (VK), и наоборот.
2. **Исполняемые поставки этапа (`LIVE-02`).** Помимо регламента staging-прогонов, `P07-MAX-LIVE` поставляет боевой код раннеров `SCHEDULED_CHECKER` и `RECORDER` поверх внутренних портов `ChannelEvidenceServicePorts(pool)`, файловый/env провайдер строчных `secretRef`, верификатор сертификатов НУЦ Минцифры РФ `tls-trust.ts`, хранилище обезличенных отчётов `reportRef`, боевой `NotificationTemplatePort` (`FormattedText` JSON взамен `createSyntheticTemplates()`) и идемпотентный сидинг `CROSS_CHANNEL_IDENTITY` в `foundation.legal_documents`.
3. **Запрет ручной подмены, разграничение ролей и отсутствие HTTP-маршрутов для воркеров (`LIVE-P1-1`):** согласно `P07-06-CONTRACT §4.1–§4.3`, `D89` и `042:442-457`, администратор (`SYSTEM ADMIN` с человеческими RBAC-правами `channels.*`) вызывает административные команды CRM HTTP API, тогда как **для 4 служебных команд воркеров/раннеров (`claimChannelCheckRun`, `recordChannelReadinessCheck`, `beginChannelLiveAcceptanceRun`, `recordLiveAcceptance`) HTTP-маршрутов не существует** — воркер `SCHEDULED_CHECKER` и CLI `RECORDER` вызывают напрямую внутренние сервисные порты `createChannelEvidenceService(pool, ports)` (`ChannelEvidenceServicePorts(pool)`).

---

## 1. Архитектура исполняемых модулей `P07-MAX-LIVE` и конвейер `P07-ADM` (`06a`)

### 1.1. Модульная структура боевых раннеров и портов (`LIVE-02`, `LIVE-P1-1..3`, `LIVE-P2-1..2`)

| Модуль | Назначение |
|---|---|
| `apps/api/src/channels/live/secret-provider.ts` | Боевой `ConnectionSecretProviderPort`: строгая валидация строчного `secretRef` по формату `06a` **`^[a-z0-9][a-z0-9._:/-]{2,159}$`** (`LIVE-P2-1`, например `env:max_bot_live` → отображается через `.toUpperCase()` в `process.env.MAX_BOT_LIVE`, либо `file:/run/secrets/max_bot_live`), нулевое хранение секретов в БД, вычисление и сверка `configurationDigest` (64 hex) |
| `apps/api/src/channels/live/tls-trust.ts` | Программная верификация сертификатов **НУЦ Минцифры РФ (`Russian Trusted Root CA` / `Russian Trusted Sub CA`)** в процессе Node.js 24 через **`tls.getCACertificates('default')`** (и активные пулы `extra`/`system`) + разбор каждого PEM через **`new crypto.X509Certificate(pem)`** (`LIVE-P2-2`), запрет `NODE_TLS_REJECT_UNAUTHORIZED=0` и живые TLS 1.2+ пробы |
| `apps/api/src/channels/live/readiness-checker.ts` | Исполняемый воркер **`SCHEDULED_CHECKER`** поверх прямого вызова `ChannelEvidenceServicePorts(pool)` (без HTTP): `claimChannelCheckRun` → пробы `CONFIG`, `CREDENTIAL`, `WEBHOOK` (`GET/DELETE/POST /subscriptions` в MAX), `TLS`, `ADAPTER` (**строго через `AdapterRegistryPort` без статических импортов закрытых каталогов каналов**, `AC-P0-1`) → `recordChannelReadinessCheck` (`evidenceRef: UUID`, обязательный `algorithmVersion <= 32`, запрет `reasonCode` на `PASS` и обязательный `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$` на `FAIL`/`UNKNOWN`) |
| `apps/api/src/channels/live/report-store.ts` | Хранилище обезличенных отчётов `reportRef` (неизменяемая запись артефакта на диск/S3 с автоматическим scrubber-контролем отсутствия телефонов/секретов и расчётом SHA-256 `reportChecksum`) |
| `apps/api/src/channels/live/live-acceptance-runner.ts` | Отдельный CLI служебного принципала **`RECORDER`** (**остаётся исключённым из `R` `dist/`**, разрешает адаптеры строго через `AdapterRegistryPort` без статических импортов закрытых каналов): прямой вызов `ChannelEvidenceServicePorts(pool).beginChannelLiveAcceptanceRun` → прогон матрицы `TG-L1..L5` / `VK-L1..L5` / `MAX-L1..L6` → запись отчёта в `report-store.ts` → `recordLiveAcceptance` (`outcome: 'PASS' \| 'FAIL'`, обязательный `reviewerStaffId: UUID` из `channel_live_acceptance_runs.requested_by`, `completedAt` строго через `databaseNow(client)`) |
| `apps/api/src/notifications/production-templates.ts` | Боевая реализация **`NotificationTemplatePort`** (`createProductionTemplates`, заменяющая `createSyntheticTemplates()` из `ports.ts:108`, `LIVE-P1-3`): кодирует нейтральный микро-AST **`FormattedText` JSON** в `RenderedNotificationTemplate.body: Uint8Array` (с plain UTF-8 fallback для синтетических шаблонов `T`), чтобы каждый `OutboundChannelAdapter.send` рендерил нативные rich-блоки `TG` / `format_data` `VK` / экранированный markdown `MAX` без кросс-форматной порчи, со сверкой `q18_2_texts_digest` |
| `apps/api/src/channels/live/legal-documents-seed.ts` | Расширение `LEGAL_PURPOSES` в `apps/api/src/settings/legal/legal-contract.ts` литералом `'CROSS_CHANNEL_IDENTITY'` (**при сохранении `P03_LEGAL_PURPOSES` в `catalog-reads.ts` без изменений**, `LIVE-P1-2`) и идемпотентный сидинг `REQUEST_PROCESSING` и **`CROSS_CHANNEL_IDENTITY`** в `foundation.legal_documents` / `foundation.legal_document_versions` с обязательным существующим `SYSTEM ADMIN` `reviewed_by` staff UUID (`NOT NULL`) и точным `sha256` hex `checksum` |

### 1.2. Пошаговый протокол команд `P07-ADM`, внутренние порты `06a` и TTL

| Шаг | Команда / Порт (`P07-06-CONTRACT`) | Исполнитель и транспорт | Условия, поля контракта `06a` и TTL (D90) |
|---|---|---|---|
| 1 | `CreateChannelConnection` (`types.ts:31`) / `ReviseChannelConnectionConfiguration` | `ADMIN` HTTP (`channels.connections.manage`) | Фиксация `protocolRef`, строчного `secretRef` (`^[a-z0-9][a-z0-9._:/-]{2,159}$`, напр. `env:max_bot_live`), `configurationDigest` (64 hex). Смена конфигурации переводит старые `check_runs` → `OBSOLETE`, `live_acceptance_runs` → `ABORTED` |
| 2 | `RequestChannelReadinessChecks` (`['CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER']`) | `ADMIN` HTTP (`channels.readiness.run`) | Создаёт `PENDING` запуски текущей тройки `(configuration_revision, credential_key_version, protocol_ref)` |
| 3 | `claimChannelCheckRun` → живые пробы → `recordChannelReadinessCheck` | Воркер `SCHEDULED_CHECKER` (прямой вызов `ChannelEvidenceServicePorts(pool)`, **без HTTP**) | **`C-tech` TTL = 24 часа.** `evidenceRef` — строго **`UUID`**; `algorithmVersion` (`<= 32`) обязателен; на `PASS` поле `reasonCode` **запрещено**, на `FAIL`/`UNKNOWN` — **обязательно** (`^[A-Z][A-Z0-9_]{2,63}$`) |
| 4 | `RecordChannelCapabilityEvidence` (`SERVICE`, `INTERACTIVE`, `BINDING`) | `ADMIN` HTTP (`channels.evidence.attest`) | **`D` TTL = 365 дней.** Для всех трёх capabilities обязателен `status = 'VERIFIED'`, `sourceType <> 'OWNER_ASSUMPTION'`. Для MAX здесь закрывается `AS-MAX-01` (`Q21`) |
| 5 | `StartChannelLiveAcceptance` | `ADMIN` HTTP (`channels.live.acceptance.run`) | Проверяет `B` + `C-tech` + полный слой `D`, принимает якорную строку `capabilityEvidenceId` (`BINDING`), `participantRef`, `authorizationRef` (сохраняя `requested_by` staff UUID) |
| 6 | `beginChannelLiveAcceptanceRun` → прогон матрицы → `recordLiveAcceptance` | CLI `RECORDER` (прямой вызов `ChannelEvidenceServicePorts(pool)`, **без HTTP**) | **`C-live` TTL = 90 дней.** Поле результата — строго **`outcome: 'PASS' \| 'FAIL'`** (не `status`); обязателен **`reviewerStaffId: UUID`** (берётся из `channel_live_acceptance_runs.requested_by`); **`completedAt` берётся строго через `databaseNow(client)`**, чтобы микросекундный `started_at` PostgreSQL никогда не опережал `completedAt`; `reportRef` + `reportChecksum` (SHA-256) |
| 7 | `CreateChannelOptionDraft` / `UpdateChannelOptionDraft` → `ValidateChannelPublication` → `PublishChannelCatalog` (`dto.ts:207`) | `ADMIN` HTTP (`channels.options.manage` / `channels.options.publish`) | Подготовка черновика опции для `purpose = 'REQUEST_CONFIRMATION'`; `POST /api/v1/settings/customer-channel-options/publications/validate` **запрещает** заголовки `If-Match` и `Idempotency-Key`, а `POST /api/v1/settings/customer-channel-options/publications` **требует оба** заголовка (`If-Match` + `Idempotency-Key`) и `expectedDraftVersions` в теле (`409 CHANNEL_EVIDENCE_STALE` при гонке, D92). Канал выходит в **`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`**. VK остаётся неопубликованным до отдельного решения владельца после `Q22` |

### 1.3. Спецификация 5 боевых проб `C-tech` в `readiness-checker.ts` (`LIVE-01`, `LIVE-02`, `LIVE-P2-1..2`)

1. **`CONFIG`:** валидация строчного `secretRef` (`^[a-z0-9][a-z0-9._:/-]{2,159}$`) и разрешение материала через `secret-provider.ts` (например, `env:max_bot_live` → `process.env.MAX_BOT_LIVE`), проверка присутствия всех обязательных полей провайдера (`botToken` для TG; `groupId` + `confirmationToken` + `accessToken` для VK; `accessToken` + `activeWebhookSecrets` для MAX; `webPublicOrigin`), совпадение вычисленного `configurationDigest` с зафиксированным в `channel_connections`, проверка дайджестов `Q18-2` и `Q18-3`.
2. **`TLS` (включая программную верификацию НУЦ Минцифры РФ — `LIVE-01`, `LIVE-P2-2`):**
   - проверка старта процесса: `process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'` (при `'0'` — немедленный `FAIL` с `reasonCode = 'TLS_VERIFICATION_DISABLED'`), а для окружения `LIVE` модуль `tls-trust.ts` выгружает активный пул сертификатов Node.js 24 через **`tls.getCACertificates('default')`** (плюс активные пулы `extra`/`system` от `NODE_EXTRA_CA_CERTS` / `--use-system-ca`), разбирает сертификаты через **`new crypto.X509Certificate(pem)`** и проверяет наличие непросроченных корневого/промежуточного сертификатов **НУЦ Минцифры РФ (`Russian Trusted Root CA` / `Russian Trusted Sub CA`)** по `subject` / `fingerprint256`;
   - выполнение реального HTTPS/TLS 1.2+ рукопожатия (`tls.connect` / `fetch` с проверкой `authorized === true` и протокола `TLSv1.2` / `TLSv1.3`) к боевому API платформы: **`https://platform-api2.max.ru`** (для MAX), `https://api.vk.com` (для VK), `https://api.telegram.org` (для TG), а также проверка валидности публичного TLS-сертификата собственного приёмника webhook на порту `443` (отсутствие self-signed сертификата, обязательное для MAX с 25.05.2026).
3. **`CREDENTIAL`:** вызов аутентифицированного read-only метода платформы:
   - TG: `POST /bot<token>/getMe` (`BotFullInfo`) и проверка настроек приватности;
   - VK: `POST /method/groups.getById` (`v = "5.199"`, совпадение `group_id`);
   - MAX: `GET https://platform-api2.max.ru/me` с заголовком `Authorization: <accessToken>`.
4. **`WEBHOOK` (с обязательной очисткой старых подписок MAX — `LIVE-01`):**
   - **TG:** `getWebhookInfo` / идемпотентный `setWebhook` с `url = https://<publicHost>/channels/telegram/webhook/<connectionId>`, `secret_token`, `allowed_updates: ['message', 'callback_query']`;
   - **VK:** `groups.getCallbackServers` / настройка Callback-сервера `v = "5.199"` на `https://<publicHost>/channels/vk/callback/<connectionId>` с прохождением `confirmation` и включением только целевых флагов (`message_new`, `message_event`, `message_allow`, `message_deny`);
   - **MAX (`GET /subscriptions` → `DELETE /subscriptions` → `POST /subscriptions`):** поскольку в MAX на одного бота могут оставаться прежние или тестовые подписки, мешающие чистой доставке и расходующие квоту повторов, воркер **обязательно**:
     1) запрашивает `GET https://platform-api2.max.ru/subscriptions`;
     2) для каждой обнаруженной подписки, чей `url` не совпадает с целевым `targetUrl = https://<publicHost>/channels/max/webhook/<connectionId>` (либо при принудительном переподключении ревизии секрета), выполняет `DELETE https://platform-api2.max.ru/subscriptions?url=<encodeURIComponent(oldUrl)>`;
     3) регистрирует целевую подписку `POST https://platform-api2.max.ru/subscriptions` (HTTPS порт `443`, `secret` для заголовка `X-Max-Bot-Api-Secret`, `update_types: ['message_created', 'message_callback', 'bot_started', 'bot_stopped', 'dialog_removed', 'dialog_cleared']`) и повторным `GET /subscriptions` убеждается, что активна ровно одна целевая подписка.
5. **`ADAPTER`:** разрешение адаптера **строго через `AdapterRegistryPort`** (без прямых статических импортов закрытых канальных каталогов `src/channels/vk`), проверка соответствия `capabilities()` профилю подключения и готовности 5 маршрутов шторки `apps/miniapp` (`/api/v1/channels/{telegram,max}/miniapp/files/bootstrap` и др.).

### 1.4. Режим обслуживания и отзыв

- Во время живого прогона `SetChannelMaintenance` (`mode: 'OFF'`) выключен; после публикации включение `maintenance` на опубликованном подключении блокируется (`CHANNEL_MAINTENANCE_CONFLICT`), а отзыв `D` (`RevokeChannelCapabilityEvidence`) или `C-live` (`RevokeLiveAcceptance`) немедленно исключает канал из **`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`** и со страницы `${webPublicOrigin}/channels`.
- Ротация токена (`ReviseChannelConnectionConfiguration`) автоматически инвалидирует прежние `C-tech` и `C-live` через `CHANNEL_EVIDENCE_STALE` (`D54`, `D92`).

---

## 2. Ворота `Q18-2` и `Q18-3`: боевые шаблоны `FormattedText`, сидинг `legal_documents` и дайджесты (`LIVE-02`, `LIVE-P1-2..3`)

Перед выполнением `StartChannelLiveAcceptance` в среде `LIVE` обязаны быть развёрнуты и проверены кодом два операционных пакета:

### 2.1. `Q18-2` — боевой `NotificationTemplatePort` (`FormattedText`) и сидинг `CROSS_CHANNEL_IDENTITY`

1. **Замена `createSyntheticTemplates()` на `createProductionTemplates()` (`apps/api/src/notifications/production-templates.ts`, `LIVE-P1-3`):**
   - реализует интерфейс `NotificationTemplatePort` (`apps/api/src/notifications/ports.ts:82-85`) для всех 5 типов уведомлений (`REQUEST_ACCEPTED`, `STATUS_CHANGED`, `STAFF_MESSAGE`, `INQUIRY_REPLY`, `REMOVED_FROM_GROUP`) в единой стилистике «Спокойный премиум-сервис» (`D111`: уважительное обращение на «вы», человекочитаемые статусы вместо сырых enum-кодов, отсутствие внутренних UUID и неразрешённых ПД);
   - сериализует нейтральный микро-AST **`FormattedText` JSON** (из `channels/shared/typography.ts`) в `RenderedNotificationTemplate.body: Uint8Array` (при чтении в `OutboundChannelAdapter.send` действует обратная совместимость: если буфер не является конвертом `FormattedText` JSON, он трактуется как plain UTF-8 строка для синтетических шаблонов в `T`), благодаря чему каждый адаптер рендерит нативный формат своей платформы (**`TG`** `renderTgRichBlocks` / **`VK`** `renderVkFormattedText` `format_data` UTF-16 / **`MAX`** `renderMaxMarkdown` с `escapeMaxMarkdown`) без взаимной порчи разметки;
   - в боевом профиле `R` использование тестовой заглушки `createSyntheticTemplates()` запрещено на уровне композиции `AppModule` и `build-release.mjs`.
2. **Расширение `LEGAL_PURPOSES` и идемпотентный сидинг `foundation.legal_documents` (`legal-documents-seed.ts`, `LIVE-P1-2`):**
   - расширяет кортеж `LEGAL_PURPOSES` в `apps/api/src/settings/legal/legal-contract.ts` значением **`'CROSS_CHANNEL_IDENTITY'`**, оставляя `P03_LEGAL_PURPOSES` в `apps/api/src/settings/legal/catalog-reads.ts` **неизменным** (чтобы публичный веб-каталог P03/P05 сохранял закрытый набор целей сайта);
   - идемпотентно регистрирует/актуализирует в `foundation.legal_documents` и `foundation.legal_document_versions` утверждённые юридические документы (`purpose = 'REQUEST_PROCESSING'` и `purpose = 'CROSS_CHANNEL_IDENTITY'`, `kind = 'CONSENT_FORM'`), передавая обязательный существующий UUID сотрудника с ролью `SYSTEM ADMIN` в колонку **`reviewed_by` (`NOT NULL`)** и точный 64-символьный hex **`sha256` `checksum`** канонического текста версии.
3. **Проверка `q18_2_texts_digest`:** канонический JSON всех 5 шаблонов `production-templates.ts` и активных версий `legal_document_versions` хешируется по SHA-256 и сверяется с закреплённым `q18_2_texts_digest` при старте `AppModule` в `R` и перед запуском `RECORDER`; расхождение блокирует live-допуск.

### 2.2. `Q18-3` — боевые пороги повторов, таймаутов и rate-limit

1. Боевые значения `NotificationTimingConfig` (`ports.ts:148-170`: `leaseMs`, `sendGuardMarginMs`, `sendTimeoutMs`, `reconcileDelayMs`), `OUTBOX_MAX_ATTEMPTS` и канальных ограничителей (`TG` `retry_after`; `VK` backoff кодов `6`/`9`/`429` и окно `23h50m`; `MAX` раздельные лимиты `30 rps` глобально и `2 msg/s` на диалог, окно коалесценции альбомов `800–1000 мс`).
2. Канонический SHA-256 конфигурации сверяется с закреплённым `q18_3_policy_digest` и записывается в отчёт `reportRef`.

---

## 3. Канальные матрицы live-приёмки (`RECORDER`)

Каждый сценарий исполняется на согласованных тестовых аккаунтах (`participantRef`) под управлением `live-acceptance-runner.ts` (`RECORDER`) с записью обезличенного вердикта (`PASS`/`FAIL`/`NOT_READY`), `gitSha`, `protocol_ref` и точных версий клиентских приложений.

### 3.1. Матрица `Live TG`

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| `TG-L1` | Webhook + `secret_token` | Неверный `X-Telegram-Bot-Api-Secret-Token` → `401`, тело > `256 KiB` → `413`, `SUSPENDED` → `403`/`404`; валидный `update_id` дедуплицируется в `channel_inbox` (`044`), ПД затираются (D106) |
| `TG-L2` | Контакт на 3 платформах (`D20`) | На **Android**, **iOS** и **Desktop** собственный контакт приходит с `contact.user_id === message.from.id` (зафиксировать версии клиентов!); чужой пересланный контакт отклоняется (`CHANNEL_PROOF_REQUIRED`) |
| `TG-L3` | Living Card + `Anchor-Down` + `А1`/`А2`/`А3` | `sendRichMessage` / `editMessageText` / `answerCallbackQuery` и `Anchor-Down Reissue` (`D110`) работают штатно; `А1` с `ref` завершается только в исходной F-сессии; 3-карточный конструктор `А2` + Превью (`D114`) рассчитывает вилку «от … до … ₽» и плашки и создаёт заявку с `public_number` |
| `TG-L4` | Шторка `apps/miniapp` (`04c`, `Q04c-5`) + доставка `P07-05` | Просмотр опубликованных санитизированных фотографий `JPEG / PNG / WebP` с зумом и штатный статус `REJECTED` при отправке PDF (`Q04c-5`) в `apps/miniapp` (`D113`, светлая/тёмная тема, мгновенное закрытие доступа при отзыве согласия); боевые `FormattedText`-шаблоны `Q18-2` доставляются нативными блоками `InputRichMessage`; блокировка бота (`403`) даёт `BLOCKED` + обратимый `DENIED` |
| `TG-L5` | Граница `P09B`/`P11A` | Вызов команд визитов/смет возвращает `not_ready` и фиксируется в отчёте как ожидаемое ограничение этапа |

### 3.2. Матрица `Live VK` (`Q22`), прямая проба доставки `VK-L4` и диагностика `VKWebAppGetPhoneNumber`

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| `VK-L1` | Callback `v = "5.199"` handshake + auth | `confirmation` возвращает токен только при совпадении `group_id`, `secret` и `state = 'ACTIVE'`; неверный `secret` → `401`, тело > `256 KiB` → `413`, `SUSPENDED` → `403`/`404` (никогда `503`); `event_id` дедуплицируется в `channel_inbox` (`044`) |
| `VK-L2` | Living Card, `format_data` и `Anchor-Down` | `messages.send`/`messages.edit` отображают жирные заголовки через `format_data` (UTF-16) без сырого Markdown; `message_event` (с декодированным объектом `payload`) редактирует пульт на месте и квитируется `show_snackbar`, а `message_new` переносит пульт вниз со снятием старой клавиатуры (`D110`, `D111`); проверено 24ч окно / `909` |
| `VK-L3` | Режим `D105` и переход на `/channels` (`D112`) | Попытки `А1` (`ref`) и `А2` не создают `endpoint_bindings` и `channel_proofs`, показывают тёплый экран `D105_NOTICE` с кнопкой `open_link` на человекочитаемую страницу `${webPublicOrigin}/channels` |
| `VK-L4` | **Право связи и прямая диагностическая проба `messages.send`** | `message_allow` и `message_deny` (без платформенного timestamp) обновляют `channel_endpoint_permissions` под `p07_endpoint_lock_key` без ошибок `23514` и без `REVOKED` на `channel_endpoints`. **Поскольку до включения `VK_MINIAPP_CONTACT` (`Q22`) у VK нет `endpoint_bindings` и `request_channel_origins`, живая отправка `messages.send` с детерминированным ненулевым `int32` `random_id` и `format_data` проверяется прямым диагностическим вызовом `VkOutboundAdapter.send` раннером `RECORDER` на согласованном `participantRef` сразу после `message_allow`** (с проверкой идемпотентности повтора того же `idempotencyRef` и последующей проверкой `message_deny` → ошибка VK `901` → `BLOCKED` + `DENIED`) |
| `VK-L5` | **Диагностический захват `Q22` (`VKWebAppGetPhoneNumber`)** | На тестовом Mini App фиксируется **обезличенный по номеру JSON ответа** (с точным сохранением имён всех полей и типов) отдельно для **iOS**, **Android**, **Web** и **`m.vk.ru`** с версиями клиентов: наличие/значение `is_verified` против `isValid`, проверка серверной подписи `app_secret`. **Не включает `VK_MINIAPP_CONTACT` автоматически** |

**Правило после `VK-L5`:** пока `VK_MINIAPP_CONTACT` отключён ограничением БД `channel_proofs_vk_disabled_check` и `P07_ACCEPTED_PROOF_METHODS.VK = []`, **VK остаётся неопубликованным в `R` для `REQUEST_CONFIRMATION` до отдельного решения владельца после `Q22`**.

### 3.3. Матрица `Live MAX` (`Q21`, закрытие `AS-MAX-01`)

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| `MAX-L1` | НУЦ Минцифры + подписки + Webhook + `int64` | TLS 1.2+ к `https://platform-api2.max.ru` через сертификаты **НУЦ Минцифры РФ**; очистка старых подписок `GET/DELETE /subscriptions` и активная целевая подписка порт 443; `X-Max-Bot-Api-Secret` (`401` на неверном, `413` > `256 KiB`, `403`/`404` при `SUSPENDED`); точный разбор реальных `int64` `user_id`/`chat_id` и дедупликация `max:msg:${chatId}:${mid}` в `channel_inbox` (`044`) |
| `MAX-L2` | `MAX_BOT_CONTACT` (1 тап) + резерв `MAX_MINIAPP_CONTACT` | Основная кнопка `request_contact` в чате проходит `HMAC-SHA256(accessToken, raw_vcf_info)` (пересланный контакт без `hash` отклоняется); резервный экран `apps/miniapp` проходит `WebAppData` + `authDate/phone/userId` (секунды Unix) и автоматически закрывает шторку после подтверждения (`D113`) |
| `MAX-L3` | Двухступенчатое согласие `D19`/`D24` (`MAX-01`) и защита `Г3`/`D80` (`MAX-02`) | Разделение `А1` (`claimChannelLink` через `resolveChannelLinkIdByToken`, согласие после `confirmChannelLink`) и `continueHistoryAs`; немедленный `NULL` в `channel_inbox`, немедленный scrub вне `А2` и удержание зашифрованного `P07ChannelProof` в `IntakeBuilderDraftState` для `04c` и `applyChannelSubmit` в `А2` (со scrub при отправке/отмене/TTL); прохождение `CROSS_CHANNEL_CONSENT` **до** `openClientIntakeDraft` (`04c`): `GIVEN` на `binding.version === 1` (`NEW_HISTORY`) → `ALLOWED` без `409 CHANNEL_PROOF_STALE`, `DECLINED` (`changeRow.id` в `result_id`) → `LOCAL_ONLY`; `replaceNumber` → `deny('IDENTITY_CONFLICT')`, при ответе старым номером на `D80` промпт уходит в `DISMISSED` (`maxNewProfileHint: true`) без `replaceNumberWithPool` |
| `MAX-L4` | UX пульта, 3-карточный `А2` (`D114`), CDN, `Q04c-5` и 5 маршрутов `max.miniapp-files.ts` | Реэкспорт `renderMaxMarkdown`/`escapeMaxMarkdown` из `typography.ts`, деградация `COPY_TEXT` в `` `code` ``, `Anchor-Down Reissue` (`PUT /messages?message_id=` на клики с `body.success !== false`, `POST /messages?chat_id=` с `notify: false` после текста/альбома фото `800–1000 мс`), 3 карточки `А2` (`SINGLE_CITY`, `displayName` в контексте, окна `<= 8 ч` `.000Z`) + Превью («от … до … ₽» и плашки), точные 6 полей `Е4`, скачивание `attachments[]` через `node:https.request` + `node:dns/promises` (pinned `lookup`, без `Authorization` и без переопределения `ca`, `<= 10 * 1024 * 1024` Б), просмотр фото `JPEG / PNG / WebP` с зумом и ожидаемый `REJECTED` на PDF (`Q04c-5`) через **5 маршрутов** `/api/v1/channels/max/miniapp/files/...` (включая `POST .../bootstrap` без `sourceKind` и `/release` с `keepalive: true`) |
| `MAX-L5` | Право связи и боевая доставка (`?user_id=`) | `bot_stopped` / `dialog_removed` → `'DENIED'`, `bot_started` → `'ALLOWED'` под `p07_endpoint_lock_key`; исходящий вызов `OutboundChannelAdapter.send` на **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`** (`route.address = endpoint.subject = user_id`, в отличие от `?chat_id=` в `max.living-card.ts`) с рендерингом `FormattedText` шаблонов `Q18-2`, заголовком `Authorization`, лимитами `30 rps`/`2 msg/s` и проверкой `HTTP 2xx && body.success !== false` |
| `MAX-L6` | Граница `P09B`/`P11A` | Команды визитов/смет возвращают `not_ready`, зафиксировано отдельно в отчёте |

---

## 4. Формат отчёта `reportRef` и разведение режимов композиции `R` (`CS-3` / `BLOC-06`)

### 4.1. Обязательная структура отчёта (`reportRef` + `reportChecksum`)

Отчёт live-приёмки (неизменяемый JSON-артефакт в `report-store.ts`, чей SHA-256 передаётся в `RecordLiveAcceptance.reportChecksum`) обязан содержать:
- `provider` (`TG` | `VK` | `MAX`), `connectionId`, `configurationRevision`, `credentialKeyVersion`, `protocolRef`;
- `gitSha`, `q18_2_texts_digest`, `q18_3_policy_digest`, `russianTrustedCaVerified: boolean`;
- `participantRef` и `authorizationRef` (автоматическая проверка отсутствия телефонов E.164, токенов и сырых ПД до записи);
- таблицу результатов матрицы (`TG-L1..L5` / `VK-L1..L5` / `MAX-L1..L6`) с версиями клиентских приложений;
- секцию `notReadyBoundaries: ['P09B', 'P11A']`;
- для VK (`Q22`) — результат прямой диагностической пробы `VK-L4` и таблицу диагностических полей `VKWebAppGetPhoneNumber` (`is_verified` vs `isValid` по 4 платформам) с пометкой `vkProofAutoEnable: false`.

### 4.2. Чеклист релизной композиции `R`: разведение Режима А (до допуска) и Режима Б (релизный cutover) (`AC-P0-1`, `CS-3` / `BLOC-06`)

Чтобы полностью исключить противоречие между изоляцией кода разработки в `T`, сохранением `p05-release-composition.test.ts` и избирательным боевым включением каналов в `R` (например, когда `TG` и `MAX` допущены в `R`, а `VK` остаётся закрытым по `D105`/`Q22`), контракт фиксирует **два чётко разграниченных состояния** релизной сборки (`apps/api/tsconfig.build.json`, `apps/api/scripts/build-release.mjs`, `apps/api/src/app.module.ts`):

1. **Режим А — До релизного cutover каналов в `R` (на этапах `P07-ADAPTER-CORE`, `P07-VK`, `P07-MAX`, `P07-TG` и во время разработки `P07-MAX-LIVE`):**
   - **весь каталог `"src/channels"` целиком** (включая `src/channels/admin`, `src/channels/live`, `src/channels/shared` и `src/channels/{telegram,vk,max}`), а также `src/requests`, `src/history`, `src/notifications` остаются в `exclude` в `apps/api/tsconfig.build.json` и в списке `prohibited` (`'channels'`) в `apps/api/scripts/build-release.mjs` (`assertReleaseTree`), благодаря чему `p05-release-composition.test.ts` остаётся полностью нетронутым;
   - выполненная в `P07-ADAPTER-CORE` отвязка `apps/api/src/channels/admin/ports.ts:3-4` и `apps/api/src/channels/admin/connection-commands.ts:3` гарантирует отсутствие циклических/нежелательных связей внутри `channels/admin` перед переходом к Режиму Б.
2. **Режим Б — Релизный cutover допущенных каналов в `R` (финальный шаг вывода одобренных каналов на этапе `P07-MAX-LIVE`):**
   - только после прохождения `C-tech = PASS`, `D = VERIFIED`, `C-live = PASS` и отдельного разрешения владельца в `R` вводятся `src/requests`, `src/history`, `src/notifications`, `src/channels/admin`, `src/channels/shared`, runtime-модули `src/channels/live` (`secret-provider.ts`, `tls-trust.ts`, `readiness-checker.ts`, `legal-documents-seed.ts`) и **только каталоги одобренных каналов** (например, `src/channels/telegram`, `src/channels/max`), тогда как закрытые каналы (например, `src/channels/vk` до закрытия `D105`/`Q22`) остаются исключёнными в `exclude`/`prohibited`;
   - поэтому модули `src/channels/live` (`readiness-checker.ts` и CLI `live-acceptance-runner.ts`) разрешают канальные адаптеры **исключительно через `AdapterRegistryPort` без статических импортов закрытых каталогов каналов** (`src/channels/vk`), а сам CLI `live-acceptance-runner.ts` (`RECORDER`, вместе с `report-store.ts`), каталог `tests`, синтетические mock/fixture-транспорты композиции `T` и `createSyntheticTemplates` **остаются исключёнными из `R` `dist/`**;
   - в `apps/api/src/app.module.ts` (`AppModule.register(...)`) боевые контроллеры, адаптеры одобренных каналов, воркеры `SCHEDULED_CHECKER` / outbox и `createProductionTemplates` регистрируются **строго за `requireAdmission(admission, database)`**, проверкой дайджестов `q18_2_texts_digest` / `q18_3_policy_digest`, проверкой сертификатов НУЦ Минцифры РФ (`tls-trust.ts`) и fail-closed проверкой строчных `secretRef`;
   - ни один модуль в `R` не обходит `SafeLogger` (`apps/api/src/runtime/safe-logger.ts`), используя исключительно закрытые литералы `channel_*` без логирования сырых webhook-тел, телефонов, URL вложений и секретов.

---

## 5. Обязательный тестовый набор приёмки кода `P07-MAX-LIVE`

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-max-live-readiness-checker.test.ts` | Прямой вызов `ChannelEvidenceServicePorts(pool)` воркером `SCHEDULED_CHECKER` (`evidenceRef: UUID`, обязательный `algorithmVersion <= 32`, запрет `reasonCode` на `PASS` и обязательный `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$` на `FAIL`/`UNKNOWN`); строчный `secretRef` (`env:max_bot_live` → `process.env.MAX_BOT_LIVE`); `tls-trust.ts` через `tls.getCACertificates('default')` + `crypto.X509Certificate` и отказ при `NODE_TLS_REJECT_UNAUTHORIZED === '0'`; очистка старых подписок MAX `GET /subscriptions` → `DELETE /subscriptions` перед `POST /subscriptions`; разрешение адаптеров только через `AdapterRegistryPort` без статического импорта закрытых каналов |
| `p07-max-live-recorder-runner.test.ts` | Прямой вызов `ChannelEvidenceServicePorts(pool)` из CLI `RECORDER` (исключён из `R` `dist/`): `beginChannelLiveAcceptanceRun` → проба `VK-L4` (`VkOutboundAdapter.send` на `participantRef` без `endpoint_bindings`) и проверка `POST /messages?user_id=` для MAX `MAX-L5` → scrubber ПД/секретов в `report-store.ts` → `recordLiveAcceptance` с точным полем `outcome: 'PASS' \| 'FAIL'`, обязательным `reviewerStaffId` из `requested_by`, `completedAt` через `databaseNow(client)` и валидным SHA-256 `reportChecksum`; шаг 7 публикации (`Create/UpdateChannelOptionDraft` → `/validate` с запретом `If-Match`/`Idempotency-Key` → `/publications` с обоими заголовками и `expectedDraftVersions` → `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`) |
| `p07-max-live-q18-gates.test.ts` | Боевой `createProductionTemplates()` (кодирование микро-AST `FormattedText` JSON в `Uint8Array`, plain UTF-8 fallback и нативный рендеринг `TG` rich blocks / `VK` `format_data` / `MAX` escaped markdown без кросс-форматной порчи), расширение `LEGAL_PURPOSES` в `legal-contract.ts` литералом `'CROSS_CHANNEL_IDENTITY'` при неизменном `P03_LEGAL_PURPOSES` в `catalog-reads.ts`, сидинг `legal_documents` с `reviewed_by` `SYSTEM ADMIN` (`NOT NULL`) и `sha256` `checksum`, отказ старта при расхождении `q18_2_texts_digest` / `q18_3_policy_digest`, проверка изоляции Режима А (`p05-release-composition.test.ts`) и Режима Б `build-release.mjs` |
