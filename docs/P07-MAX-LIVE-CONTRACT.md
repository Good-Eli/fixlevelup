# P07-MAX-LIVE — эксплуатационный и интеграционный контракт подключения и live-приёмки (TG, VK, MAX)

**Редакция 1.10 · 06.12.2026 (статус актуализирован `07.12.2026`: документация принята владельцем `06.12.2026`; **реализация кода раннеров и портов `P07-MAX-LIVE` принята владельцем `07.12.2026` в композиции `T` после кодового аудита `PASS`** — [аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md); **живые staging-прогоны не начаты**; редакция `1.4` принята `04.12.2026`; редакции `1.5–1.10` актуализированы по `D115–D118` и 5 раундам сквозного кодового аудита, а `07.12.2026` дополнены `vkCrossChannelPolicyVerdict` в `VK-L5` и актуальным CI-базлайном `1497`: `new ChannelEvidenceServicePorts(pool)` вместо фантомного `createChannelEvidenceService` и `databaseNow(pool)` (`databaseNow(client)` только для standalone-функций), проводка `offerPorts?: ChannelOfferPorts` из `createChannelOfferPorts` в `MaxTCompositionInput`/`VkTCompositionInput`, обязательные `gate: RevocationRuntimeGate` и `payloadDecryptor: createPayloadDecryptor(ring, environment)` для `NotificationWorkerConfig`, инварианты `composeOutboxNotificationPorts` без коллизий `eventType` / с неуменьшаемым `leaseMs` и `notificationsSince` (`FIXLEVELUP_NOTIFICATIONS_SINCE`) в `t-worker.ts`/`factories.ts`, fail-closed `FIXLEVELUP_CHANNEL_ENVIRONMENT` и обязательный `offerPorts` в `LIVE` для `max.module.ts`, вынос `createSyntheticTemplates` в `synthetic-templates.ts` с `p07-05-test-helpers.ts:25`, синхронизация `LEGAL_PURPOSES` в `legal-contract.ts` и `legal-input.ts`, 6 литералов `channel_*` в `safe-logger.ts`, разведение Режима А (`checker-cli.ts` + `t-worker.ts` без правок `R`-файлов) и Режима Б (`bootstrap/{api,worker}.ts` + R-сборка `FileLedger`/`Keyring`/`PayloadKeySlots`), точные строки сужения `init.body` в `p07-max-adapter.test.ts:98`, `p07-max-living-card.test.ts:558, 1105` и `p07-max-proof-db.test.ts:483, 963, 1465` под `strictTypeChecked`, env `FIXLEVELUP_Q18_2_TEXTS_DIGEST`/`FIXLEVELUP_Q18_3_POLICY_DIGEST`, проба `VK-L4` через `AdapterRegistryPort`, разделение `412`/`409` и обновление CI-счётчика `p07-verify`, маркирован замороженный `TG` по `D115`).**
Основание — [P07-MAX-LIVE-SPEC (ред. 1.10)](P07-MAX-LIVE-SPEC.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [P07-ADM-UI-SPEC (ред. 1.5)](P07-ADM-UI-SPEC.md), [P07-ADAPTER-CONTRACT (ред. 0.12)](P07-ADAPTER-CONTRACT.md), [P07-STORE-CONTRACT (ред. 1.4)](P07-STORE-CONTRACT.md), [P07-TG-SPEC](P07-TG-SPEC.md), [P07-VK-CONTRACT (ред. 1.13)](P07-VK-CONTRACT.md), [P07-MAX-CONTRACT (ред. 1.4)](P07-MAX-CONTRACT.md), [DECISIONS D19–D24, D53–D54, D88–D92, D104–D108, D110–D118](DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026).

---

## 0. Область действия, базовый срез `P07-ADAPTER-CORE` и принцип единого живого контура (`D107`, `D108`)

1. **Опора на `P07-ADAPTER-CORE` и независимость каналов (`D108`, `D115`).** Этап `P07-MAX-LIVE` не вносит новых DDL-миграций БД и опирается на принятые срезы `P07-ADM` (`040–042` + `P07-ADM-UI`), `P07-STORE` (`043`, ред. `1.4`), **`P07-ADAPTER-CORE`** (`044` + `src/channels/shared/` + ядровые дельты + страница `/channels` по `D112` + шторка `apps/miniapp` по `D113`) и активные независимые адаптеры Среза 1 `P07-VK` и `P07-MAX` (в unit-тестах `p07-max-live-recorder-runner.test.ts` проба `VK-L4` допускает stub `AdapterRegistryPort` до слияния `P07-VK`, тогда как полноценный `T`-staging `VK-L1..L5` требует готовности `P07-ADM-UI` и `P07-VK` Среза 1). Живая приёмка и публикация каждого канала независимы: `P07-TG` заморожен решением `D115` (`FROZEN / A-off`) и **не является предусловием** старта или приёмки `P07-MAX-LIVE`, допуск `MAX` (`Q21`) не блокируется `Q22` (`VK`), и наоборот.
2. **Исполняемые поставки этапа (`LIVE-02`).** Помимо регламента staging-прогонов, `P07-MAX-LIVE` поставляет боевой код раннеров `SCHEDULED_CHECKER` и `RECORDER` поверх внутренних портов `new ChannelEvidenceServicePorts(pool)`, файловый/env провайдер строчных `secretRef`, верификатор сертификатов НУЦ Минцифры РФ `tls-trust.ts`, хранилище обезличенных отчётов `reportRef`, боевой `NotificationTemplatePort` (`FormattedText` JSON взамен `createSyntheticTemplates()`) и идемпотентный сидинг `CROSS_CHANNEL_IDENTITY` в `foundation.legal_documents`.
3. **Запрет ручной подмены, разграничение ролей и отсутствие HTTP-маршрутов для воркеров (`LIVE-P1-1`):** согласно `P07-06-CONTRACT §4.1–§4.3`, `D89` и `042:442-457`, администратор (`SYSTEM ADMIN` с человеческими RBAC-правами `channels.*`) вызывает административные команды CRM HTTP API, тогда как **для 4 служебных команд воркеров/раннеров (`claimChannelCheckRun`, `recordChannelReadinessCheck`, `beginChannelLiveAcceptanceRun`, `recordLiveAcceptance`) HTTP-маршрутов не существует** — воркер `SCHEDULED_CHECKER` и CLI `RECORDER` вызывают напрямую класс `new ChannelEvidenceServicePorts(pool)` (или 4 standalone-функции транзакционного уровня из [`evidence-ports.ts:171-199`](../apps/api/src/channels/admin/evidence-ports.ts#L171-L199)).

---

## 1. Архитектура исполняемых модулей `P07-MAX-LIVE` и конвейер `P07-ADM` (`06a`)

### 1.1. Модульная структура боевых раннеров и портов (`LIVE-02`, `LIVE-P1-1..3`, `LIVE-P2-1..2`)

| Модуль | Назначение |
|---|---|
| `apps/api/src/channels/live/secret-provider.ts` | Боевой `ConnectionSecretProviderPort`: строгая валидация строчного `secretRef` по формату `06a` **`^[a-z0-9][a-z0-9._:/-]{2,159}$`** (`LIVE-P2-1`, например `env:max_bot_live` → отображается через `.toUpperCase()` в `process.env.MAX_BOT_LIVE`, либо `file:/run/secrets/max_bot_live`), нулевое хранение секретов в БД, вычисление и сверка `configurationDigest` (64 hex) |
| `apps/api/src/channels/live/tls-trust.ts` | Программная верификация сертификатов **НУЦ Минцифры РФ (`Russian Trusted Root CA` / `Russian Trusted Sub CA`)** в процессе Node.js 24 через **`tls.getCACertificates('default')`** (и активные пулы `extra`/`system`) + разбор каждого PEM через **`new crypto.X509Certificate(pem)`** (`LIVE-P2-2`), запрет `NODE_TLS_REJECT_UNAUTHORIZED=0` и живые TLS 1.2+ пробы |
| `apps/api/src/channels/live/readiness-checker.ts` (+ `checker-cli.ts` в Режиме А; хук `WorkerModule` только в Режиме Б) | Исполняемый воркер **`SCHEDULED_CHECKER`** поверх прямого вызова `new ChannelEvidenceServicePorts(pool)` (без HTTP): `claimChannelCheckRun` → пробы `CONFIG`, `CREDENTIAL`, `WEBHOOK` (`GET/DELETE/POST /subscriptions` в MAX, с расширением `MaxBotApiClient` в `apps/api/src/channels/max/max.client.ts` и `max.types.ts` методами `'GET' \| 'POST' \| 'PUT' \| 'DELETE'` и опциональным `jsonBody`/`body` без передачи тела и `Content-Type` на `GET`/`DELETE` + сужением `init.body` в `p07-max-adapter.test.ts:98`, `p07-max-living-card.test.ts:558, 1105` и во всех 3 местах `p07-max-proof-db.test.ts:483, 963, 1465` — включая `` `${url}:${init.body ?? ''}` `` на `:483` под `@typescript-eslint/restrict-template-expressions` в `eslint.config.mjs` `strictTypeChecked` и `strict: true`, при уже суженном `p07-max-t-http-e2e.test.ts:189`), `TLS`, `ADAPTER` (**строго через `AdapterRegistryPort` без статических импортов закрытых каталогов каналов**, `AC-P0-1`) → `recordChannelReadinessCheck` (`evidenceRef: UUID`, обязательный `algorithmVersion <= 32`, запрет `reasonCode` на `PASS` и обязательный `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$` на `FAIL`/`UNKNOWN`); в Режиме А также обновляются `apps/api/src/channels/max/max.module.ts` (`MaxTCompositionInput` + `createMaxRCompositionModule` под `secret-provider.ts` с `activeWebhookSecrets: readonly string[]`, выводом/проверкой `expectedEnv` строго по `FIXLEVELUP_CHANNEL_ENVIRONMENT` вместо `NODE_ENV === 'production'` на `:1138` и fail-closed отказом при расхождении с `specs[].environment` на `:1168-1173`, и `offerPorts?: ChannelOfferPorts` для замены inline-заглушки `readiness` на `max.module.ts:593-601` с обязательным fail-closed требованием `offerPorts` в `LIVE`, аналогично `VkTCompositionInput`) и `apps/api/src/bootstrap/t-main.ts` (`FIXLEVELUP_CHANNEL_ENVIRONMENT`, `secret-provider.ts`, передача `createChannelOfferPorts({ environment })` в `MaxTCompositionInput`/`VkTCompositionInput` / монтирование `RequestIntake` при открытии публичного intake, fail-closed проверка `FIXLEVELUP_Q18_2_TEXTS_DIGEST` и `tls-trust.ts` в `LIVE`) |
| `apps/api/src/channels/live/report-store.ts` | Хранилище обезличенных отчётов `reportRef` (неизменяемая запись артефакта на диск/S3 с автоматическим scrubber-контролем отсутствия телефонов/секретов и расчётом SHA-256 `reportChecksum`; **остаётся исключённым из `R` `dist/`** вместе с `RECORDER`) |
| `apps/api/src/channels/live/live-acceptance-runner.ts` | Отдельный CLI служебного принципала **`RECORDER`** (**остаётся исключённым из `R` `dist/`**, разрешает адаптеры строго через `AdapterRegistryPort` без статических импортов закрытых каналов): прямой вызов `new ChannelEvidenceServicePorts(pool).beginChannelLiveAcceptanceRun` → прогон матрицы `VK-L1..L5` / `MAX-L1..L6` (`TG-L1..L5` `[FROZEN / D115]`) → запись отчёта в `report-store.ts` → `recordLiveAcceptance` (`outcome: 'PASS' \| 'FAIL'`, обязательный `reviewerStaffId: UUID` из `channel_live_acceptance_runs.requested_by`, `completedAt` строго через `databaseNow(pool)` — либо `databaseNow(client)` только при вызове standalone-функции `recordLiveAcceptance(client, ...)` внутри внешней транзакции) |
| `apps/api/src/notifications/production-templates.ts` + `synthetic-templates.ts` | Боевая реализация **`NotificationTemplatePort`** (`createProductionTemplates`), кодирующая нейтральный микро-AST **`FormattedText` JSON** в `RenderedNotificationTemplate.body: Uint8Array` (с plain UTF-8 fallback для синтетических шаблонов `T`) со сверкой `q18_2_texts_digest`; существующая тестовая `createSyntheticTemplates()` **выносится** из `apps/api/src/notifications/ports.ts:108-119` и реэкспорта `index.ts:11` в отдельный T-only модуль `apps/api/src/notifications/synthetic-templates.ts` с синхронным переключением единственного тестового импорта в `apps/api/tests/p07-05-test-helpers.ts:25` (исключается из `R` `dist/` при открытии `src/notifications` в Режиме Б, не нарушая `p05-release-composition.test.ts:129`) |
| `apps/api/src/channels/live/legal-documents-seed.ts` | Расширение `LEGAL_PURPOSES` в `apps/api/src/settings/legal/legal-contract.ts:35` литералом `'CROSS_CHANNEL_IDENTITY'` **и синхронная замена дублирующего массива `PURPOSES` в `apps/api/src/settings/legal/legal-input.ts:37` на импорт `LEGAL_PURPOSES`** (**при сохранении `P03_LEGAL_PURPOSES` в `packages/p03-contracts/src/wire.ts:11` и `apps/api/src/settings/management/catalog-reads.ts` без изменений**, `LIVE-P1-2`) + идемпотентный сидинг `REQUEST_PROCESSING` и **`CROSS_CHANNEL_IDENTITY`** в `foundation.legal_documents` / `foundation.legal_document_versions` с обязательным существующим `SYSTEM ADMIN` `reviewed_by` staff UUID (`NOT NULL`) и точным `sha256` hex `checksum` |

### 1.2. Пошаговый протокол команд `P07-ADM`, внутренние порты `06a` и TTL

| Шаг | Команда / Порт (`P07-06-CONTRACT`) | Исполнитель и транспорт | Условия, поля контракта `06a` и TTL (D90) |
|---|---|---|---|
| 1 | `CreateChannelConnection` (`types.ts:31`) / `ReviseChannelConnectionConfiguration` | `ADMIN` HTTP (`channels.connections.manage`) | Фиксация `protocolRef`, строчного `secretRef` (`^[a-z0-9][a-z0-9._:/-]{2,159}$`, напр. `env:max_bot_live`), `configurationDigest` (64 hex). Смена конфигурации переводит старые `check_runs` → `OBSOLETE`, `live_acceptance_runs` → `ABORTED` |
| 2 | `RequestChannelReadinessChecks` (`['CONFIG','CREDENTIAL','WEBHOOK','TLS','ADAPTER']`) | `ADMIN` HTTP (`channels.readiness.run`) | Создаёт `PENDING` запуски текущей тройки `(configuration_revision, credential_key_version, protocol_ref)` |
| 3 | `claimChannelCheckRun` → живые пробы → `recordChannelReadinessCheck` | Воркер `SCHEDULED_CHECKER` (прямой вызов `new ChannelEvidenceServicePorts(pool)`, **без HTTP**) | **`C-tech` TTL = 24 часа.** `evidenceRef` — строго **`UUID`**; `algorithmVersion` (`<= 32`) обязателен; на `PASS` поле `reasonCode` **запрещено**, на `FAIL`/`UNKNOWN` — **обязательно** (`^[A-Z][A-Z0-9_]{2,63}$`) |
| 4 | `RecordChannelCapabilityEvidence` (`SERVICE`, `INTERACTIVE`, `BINDING`) | `ADMIN` HTTP (`channels.evidence.attest`) | **`D` TTL = 365 дней.** Для всех трёх capabilities обязателен `status = 'VERIFIED'`, `sourceType <> 'OWNER_ASSUMPTION'`. Для MAX здесь закрывается `AS-MAX-01` (`Q21`) |
| 5 | `StartChannelLiveAcceptance` | `ADMIN` HTTP (`channels.live.acceptance.run`) | Проверяет `B` + `C-tech` + полный слой `D`, принимает якорную строку `capabilityEvidenceId` (`BINDING`), `participantRef`, `authorizationRef` (сохраняя `requested_by` staff UUID) |
| 6 | `beginChannelLiveAcceptanceRun` → прогон матрицы → `recordLiveAcceptance` | CLI `RECORDER` (прямой вызов `new ChannelEvidenceServicePorts(pool)`, **без HTTP**) | **`C-live` TTL = 90 дней.** Поле результата — строго **`outcome: 'PASS' \| 'FAIL'`** (не `status`); обязателен **`reviewerStaffId: UUID`** (берётся из `channel_live_acceptance_runs.requested_by`); **`completedAt` берётся строго через `databaseNow(pool)`** (`Pool` удовлетворяет `ReadinessQuery` в `readiness.ts:17, 60`; `databaseNow(client)` применяется только при вызове standalone-функции `recordLiveAcceptance(client, ...)` внутри внешней транзакции), чтобы микросекундный `started_at` PostgreSQL никогда не опережал `completedAt`; `reportRef` + `reportChecksum` (SHA-256) |
| 7 | `CreateChannelOptionDraft` / `UpdateChannelOptionDraft` → `ValidateChannelPublication` → `PublishChannelCatalog` (`dto.ts:207`) | `ADMIN` HTTP (`channels.options.manage` / `channels.options.publish`) | Подготовка черновика опции (`purposeBundle = 'REQUEST_CONFIRMATION'` в `Create`, без `purposeBundle` в `PATCH`); `POST /api/v1/settings/customer-channel-options/publications/validate` **запрещает** заголовки `If-Match` и `Idempotency-Key`, а `POST /api/v1/settings/customer-channel-options/publications` **требует оба** заголовка (`If-Match` + `Idempotency-Key`) и `expectedDraftVersions` в теле (`412 PRECONDITION_FAILED` при гонке `If-Match`/`expectedDraftVersions` по `journal.ts:76-78`, `option-commands.ts:123, 128, 149`; `409 CHANNEL_EVIDENCE_STALE` при устаревании/смене доказательств `C-tech`/`D`/`C-live` по `option-commands.ts:131, 140`, D92). Канал выходит в **`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`**. VK остаётся неопубликованным до отдельного решения владельца после `Q22`, а TG удерживается в `A-off` по `D115` |

### 1.3. Спецификация 5 боевых проб `C-tech` в `readiness-checker.ts` (`LIVE-01`, `LIVE-02`, `LIVE-P2-1..2`)

1. **`CONFIG`:** валидация строчного `secretRef` (`^[a-z0-9][a-z0-9._:/-]{2,159}$`) и разрешение материала через `secret-provider.ts` (например, `env:max_bot_live` → `process.env.MAX_BOT_LIVE`), проверка присутствия всех обязательных полей провайдера (`accessToken` + `activeWebhookSecrets` для MAX; `groupId` + `confirmationToken` + `accessToken` для VK; `botToken` для TG `[FROZEN / D115]`; `webPublicOrigin`), совпадение вычисленного `configurationDigest` с зафиксированным в `channel_connections`, проверка дайджестов `Q18-2` и `Q18-3`.
2. **`TLS` (включая программную верификацию НУЦ Минцифры РФ — `LIVE-01`, `LIVE-P2-2`):**
   - проверка старта процесса: `process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'` (при `'0'` — немедленный `FAIL` с `reasonCode = 'TLS_VERIFICATION_DISABLED'`), а для окружения `LIVE` модуль `tls-trust.ts` выгружает активный пул сертификатов Node.js 24 через **`tls.getCACertificates('default')`** (плюс активные пулы `extra`/`system` от `NODE_EXTRA_CA_CERTS` / `--use-system-ca`), разбирает сертификаты через **`new crypto.X509Certificate(pem)`** и проверяет наличие непросроченных корневого/промежуточного сертификатов **НУЦ Минцифры РФ (`Russian Trusted Root CA` / `Russian Trusted Sub CA`)** по `subject` / `fingerprint256`;
   - выполнение реального HTTPS/TLS 1.2+ рукопожатия (`tls.connect` / `fetch` с проверкой `authorized === true` и протокола `TLSv1.2` / `TLSv1.3`) к боевому API платформы: **`https://platform-api2.max.ru`** (для MAX), `https://api.vk.com` (для VK; `https://api.telegram.org` для TG `[FROZEN / D115]`), а также проверка валидности публичного TLS-сертификата собственного приёмника webhook на порту `443` (отсутствие self-signed сертификата, обязательное для MAX с 25.05.2026).
3. **`CREDENTIAL`:** вызов аутентифицированного read-only метода платформы:
   - MAX: `GET https://platform-api2.max.ru/me` с заголовком `Authorization: <accessToken>` через расширенный `MaxBotApiClient.getMe()` (`apps/api/src/channels/max/max.client.ts`, с проверкой `res.ok && body.success !== false` и без переопределения `ca`);
   - VK: `POST /method/groups.getById` (`v = "5.199"`, совпадение `group_id`);
   - TG `[FROZEN / D115]`: `POST /bot<token>/getMe` (`BotFullInfo`) и проверка настроек приватности.
4. **`WEBHOOK` (с обязательной очисткой старых подписок MAX — `LIVE-01`):**
   - **MAX (`GET /subscriptions` → `DELETE /subscriptions` → `POST /subscriptions` через расширенный `MaxBotApiClient`):** поскольку в MAX на одного бота могут оставаться прежние или тестовые подписки, мешающие чистой доставке и расходующие квоту повторов, воркер **обязательно**:
     1) запрашивает `GET https://platform-api2.max.ru/subscriptions`;
     2) для каждой обнаруженной подписки, чей `url` не совпадает с целевым `targetUrl = https://<publicHost>/channels/max/webhook/<connectionId>` (либо при принудительном переподключении ревизии секрета), выполняет `DELETE https://platform-api2.max.ru/subscriptions?url=<encodeURIComponent(oldUrl)>`;
     3) регистрирует целевую подписку `POST https://platform-api2.max.ru/subscriptions` (HTTPS порт `443`, `secret` для заголовка `X-Max-Bot-Api-Secret`, `update_types: ['message_created', 'message_callback', 'bot_started', 'bot_stopped', 'dialog_removed', 'dialog_cleared']`) и повторным `GET /subscriptions` убеждается, что активна ровно одна целевая подписка;
   - **VK:** `groups.getCallbackServers` / настройка Callback-сервера `v = "5.199"` на `https://<publicHost>/channels/vk/callback/<connectionId>` с прохождением `confirmation` и включением только целевых флагов (`message_new`, `message_event`, `message_allow`, `message_deny`);
   - **TG `[FROZEN / D115]`:** `getWebhookInfo` / идемпотентный `setWebhook` с `url = https://<publicHost>/channels/telegram/webhook/<connectionId>`, `secret_token`, `allowed_updates: ['message', 'callback_query']`.
5. **`ADAPTER`:** разрешение адаптера **строго через `AdapterRegistryPort`** (без прямых статических импортов закрытых канальных каталогов), проверка соответствия `capabilities()` профилю подключения и готовности 5 маршрутов шторки `apps/miniapp` в автономном контроллере канала (`MaxMiniAppFilesController` `/api/v1/channels/max/miniapp/files/*` для MAX и `VkMiniAppFilesController` `/api/v1/channels/vk/miniapp/files/*` для VK без коллизии с `ClientFilesSheetController`; TG `[FROZEN / D115]`).

### 1.4. Режим обслуживания и отзыв

- Во время живого прогона `SetChannelMaintenance` (`mode: 'OFF'`) выключен; после публикации включение `maintenance` на опубликованном подключении блокируется (`CHANNEL_MAINTENANCE_CONFLICT`), а отзыв `D` (`RevokeChannelCapabilityEvidence`) или `C-live` (`RevokeLiveAcceptance`) немедленно исключает канал из **`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`** и со страницы `${webPublicOrigin}/channels`.
- Ротация токена (`ReviseChannelConnectionConfiguration`) автоматически инвалидирует прежние `C-tech` и `C-live` через `CHANNEL_EVIDENCE_STALE` (`D54`, `D92`).

---

## 2. Ворота `Q18-2` и `Q18-3`: боевые шаблоны `FormattedText`, сидинг `legal_documents` и дайджесты (`LIVE-02`, `LIVE-P1-2..3`)

Перед выполнением `StartChannelLiveAcceptance` в среде `LIVE` обязаны быть развёрнуты и проверены кодом два операционных пакета:

### 2.1. `Q18-2` — боевой `NotificationTemplatePort` (`FormattedText`) и сидинг `CROSS_CHANNEL_IDENTITY`

1. **Вынос `createSyntheticTemplates()` и внедрение `createProductionTemplates()` (`apps/api/src/notifications/{production-templates,synthetic-templates}.ts`, `LIVE-P1-3`):**
   - тестовая заглушка `createSyntheticTemplates()` **выносится** из `apps/api/src/notifications/ports.ts:108-119` (где иначе она попадала бы в `R` вместе с `ports.js` / `index.js`) в отдельный T-only файл `apps/api/src/notifications/synthetic-templates.ts`, исключаемый из `R` в `tsconfig.build.json` и `build-release.mjs`;
   - `createProductionTemplates()` реализует интерфейс `NotificationTemplatePort` (`apps/api/src/notifications/ports.ts:82-85`) для всех 5 типов уведомлений (`REQUEST_ACCEPTED`, `STATUS_CHANGED`, `STAFF_MESSAGE`, `INQUIRY_REPLY`, `REMOVED_FROM_GROUP`) в единой стилистике «Спокойный премиум-сервис» (`D111`: уважительное обращение на «вы», человекочитаемые статусы вместо сырых enum-кодов, отсутствие внутренних UUID и неразрешённых ПД);
   - сериализует нейтральный микро-AST **`FormattedText` JSON** (из `channels/shared/typography.ts`) в `RenderedNotificationTemplate.body: Uint8Array` (при чтении в `Adapter.send` действует обратная совместимость: если буфер не является конвертом `FormattedText` JSON, он трактуется как plain UTF-8 строка для синтетических шаблонов в `T`), благодаря чему каждый адаптер/рендерер формирует нативный формат платформы (**`MAX`** `renderMaxMarkdown` с `escapeMaxMarkdown`, **`VK`** `renderVkFormattedText` `format_data` UTF-16, **`TG`** shared `renderTgRichBlocks` из `typography.ts:313`) без взаимной порчи разметки;
   - в боевом профиле воркера (`WorkerModule.register` / `bootstrap/worker.ts`) использование тестовой заглушки `createSyntheticTemplates()` запрещено на уровне композиции и `build-release.mjs`.
2. **Расширение `LEGAL_PURPOSES` в двух модулях `settings/legal` и идемпотентный сидинг `foundation.legal_documents` (`legal-documents-seed.ts`, `LIVE-P1-2`):**
   - расширяет кортеж `LEGAL_PURPOSES` в `apps/api/src/settings/legal/legal-contract.ts:35` значением **`'CROSS_CHANNEL_IDENTITY'`** **и одновременно заменяет дублирующий закрытый массив `PURPOSES` в `apps/api/src/settings/legal/legal-input.ts:37` на импорт `LEGAL_PURPOSES` из `./legal-contract.js`** (чтобы `purposeValue('CROSS_CHANNEL_IDENTITY')` в `legal-documents.ts` и `legal-consent.ts` не бросал `LegalPortError('INVALID_INPUT')`), оставляя `P03_LEGAL_PURPOSES` в `packages/p03-contracts/src/wire.ts:11` и `apps/api/src/settings/management/catalog-reads.ts` **неизменным** (публичный веб-каталог P03/P05 сохраняет закрытый набор целей сайта);
   - идемпотентно регистрирует/актуализирует в `foundation.legal_documents` и `foundation.legal_document_versions` утверждённые юридические документы (`purpose = 'REQUEST_PROCESSING'` и `purpose = 'CROSS_CHANNEL_IDENTITY'`, `kind = 'CONSENT_FORM'`), передавая обязательный существующий UUID сотрудника с ролью `SYSTEM ADMIN` в колонку **`reviewed_by` (`NOT NULL`)** и точный 64-символьный hex **`sha256` `checksum`** канонического текста версии.
3. **Проверка `q18_2_texts_digest`:** канонический JSON всех 5 шаблонов `production-templates.ts` и активных версий `legal_document_versions` хешируется по SHA-256 и сверяется с закреплённым дайджестом `q18_2_texts_digest` из env **`FIXLEVELUP_Q18_2_TEXTS_DIGEST`** при старте `AppModule` / `WorkerModule` (в Режиме Б) и `bootstrap/t-main.ts` / `bootstrap/t-worker.ts` (в Режиме А при `FIXLEVELUP_CHANNEL_ENVIRONMENT=LIVE`), а также перед запуском `RECORDER`; отсутствие или расхождение дайджеста блокирует `LIVE`-старт (`startup_failed`).

### 2.2. `Q18-3` — боевые пороги повторов, таймаутов и rate-limit

1. Боевые значения `NotificationTimingConfig` (`ports.ts:148-170`: `leaseMs`, `sendGuardMarginMs`, `sendTimeoutMs`, `reconcileDelayMs`), `OUTBOX_MAX_ATTEMPTS` и канальных ограничителей (`TG` `retry_after`; `VK` backoff кодов `6`/`9`/`429` и окно `23h50m`; `MAX` раздельные лимиты `30 rps` глобально и `2 msg/s` на диалог, окно коалесценции альбомов `800–1000 мс`).
2. Канонический SHA-256 конфигурации сверяется с закреплённым дайджестом `q18_3_policy_digest` из env **`FIXLEVELUP_Q18_3_POLICY_DIGEST`** при старте воркера (`bootstrap/t-worker.ts` в Режиме А / `WorkerModule` в Режиме Б) и `RECORDER`, и записывается в отчёт `reportRef`.

---

## 3. Канальные матрицы live-приёмки (`RECORDER`)

Каждый сценарий исполняется на согласованных тестовых аккаунтах (`participantRef`) под управлением `live-acceptance-runner.ts` (`RECORDER`) с записью обезличенного вердикта (`PASS`/`FAIL`/`NOT_READY`), `gitSha`, `protocol_ref` и точных версий клиентских приложений.

### 3.1. Матрица `Live TG` `[FROZEN / D115 — резерв, не исполняется до снятия моратория]`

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
| `VK-L4` | **Право связи и прямая диагностическая проба `messages.send`** | `message_allow` и `message_deny` (без платформенного timestamp) обновляют `channel_endpoint_permissions` под `p07_endpoint_lock_key` без ошибок `23514` и без `REVOKED` на `channel_endpoints`. **Поскольку до включения `VK_MINIAPP_CONTACT` (`Q22`) у VK нет `endpoint_bindings` и `request_channel_origins`, живая отправка `messages.send` с детерминированным ненулевым `int32` `random_id` и `format_data` проверяется раннером `RECORDER` строго через `AdapterRegistryPort.forConnection(connectionId).send(...)` (реализуется `VkChannelAdapter` из `apps/api/src/channels/vk/vk.adapter.ts`, без статического импорта в `live-acceptance-runner.ts`) на диагностическом `SendRoute` со всеми 7 полями `packages/p03-contracts/src/p07.ts:829-837` (`provider: 'VK'`, `connectionId`, `endpointId` из `foundation.channel_endpoints` после `message_allow`, `address = String(vkUserId)`, `purpose: 'SERVICE'`, `routingGeneration: 0`, `idempotencyRef`)** — с проверкой идемпотентности повтора того же `idempotencyRef` и последующей проверкой `message_deny` → ошибка VK `901` → `BLOCKED` + `DENIED` |
| `VK-L5` | **Диагностический захват `Q22` (`VKWebAppGetPhoneNumber`) + негативный тест + ревизия правил межканального режима** | На тестовом Mini App отдельно для **iOS**, **Android**, **Web** и **`m.vk.ru`** с версиями клиентов: (1) фиксируется **обезличенный по номеру JSON ответа** (с точным сохранением имён всех полей и типов: `is_verified` против `isValid`, `phone_number`, `sign`) и проверяется серверная `SHA-256` подпись `app_secret` (`verifyVkPhoneSignature`); (2) проводится **негативный тест на тестовом VK-аккаунте без подтверждённого телефона**: проверяется, выдаёт ли VK подпись `sign` для неподтверждённого номера или блокирует/возвращает ответ без `sign` и с `is_verified`/`isValid !== true` (`P07-VK-CONTRACT §8.3`). Если `sign` возможен для неподтверждённого номера при отсутствии альтернативного серверного VK API, разблокировка `VK_MINIAPP_CONTACT` запрещается; (3) фиксируется **вердикт межканального использования подтверждённого номера VK (`vkCrossChannelPolicyVerdict`: `'PLATFORM_UNRESTRICTED'` или `'CUSTOMER_CONSENT'`)** на основании актуальных правил VK Mini Apps и требований `152-ФЗ`, определяющий выбор закрытой ветви A или B миграции `047` в [`P07-VK-CONTRACT` §8.2](P07-VK-CONTRACT.md#82-контракт-снятия-временного-запрета-d105-после-живой-проверки-q22-срез-2-p07-vk-active). **Не включает `VK_MINIAPP_CONTACT` автоматически** |

**Правило после `VK-L5`:** пока `VK_MINIAPP_CONTACT` отключён ограничением БД `channel_proofs_vk_disabled_check` и `P07_ACCEPTED_PROOF_METHODS.VK = []`, **VK остаётся неопубликованным в `R` для `REQUEST_CONFIRMATION` до отдельного решения владельца после `Q22`**.

### 3.3. Матрица `Live MAX` (`Q21`, закрытие `AS-MAX-01`)

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| `MAX-L1` | НУЦ Минцифры + подписки + Webhook + `int64` | TLS 1.2+ к `https://platform-api2.max.ru` через сертификаты **НУЦ Минцифры РФ**; очистка старых подписок `GET/DELETE /subscriptions` и активная целевая подписка порт 443; `X-Max-Bot-Api-Secret` (`401` на неверном, `413` > `256 KiB`, `403`/`404` при `SUSPENDED`); точный разбор реальных `int64` `user_id`/`chat_id` и дедупликация `max:msg:${chatId}:${mid}` в `channel_inbox` (`044`) |
| `MAX-L2` | `MAX_BOT_CONTACT` (1 тап) + резерв `MAX_MINIAPP_CONTACT` и формат `open_app` | Основная кнопка `request_contact` в чате проходит `HMAC-SHA256(accessToken, raw_vcf_info)` (пересланный контакт без `hash` отклоняется); резервный экран `apps/miniapp` открывается через кнопку `open_app`, проходит `WebAppData` + `authDate/phone/userId` (секунды Unix) и автоматически закрывает шторку после подтверждения (`D113`). **Проверка `Q21` выполнена 08.12.2026 — `PASS` в пользу имени бота:** см. [§3.3](#33-результат-проверки-q21-формат-open_app-живой-max-bot-api-08122026) |
| `MAX-L3` | Двухступенчатое согласие `D19`/`D24` (`MAX-01`) и защита `Г3`/`D80` (`MAX-02`) | Разделение `А1` (`claimChannelLink` через `resolveChannelLinkIdByToken`, согласие после `confirmChannelLink`) и `continueHistoryAs`; немедленный `NULL` в `channel_inbox`, немедленный scrub вне `А2` и удержание зашифрованного `P07ChannelProof` в `IntakeBuilderDraftState` для `04c` и `applyChannelSubmit` в `А2` (со scrub при отправке/отмене/TTL); прохождение `CROSS_CHANNEL_CONSENT` **до** `openClientIntakeDraft` (`04c`): `GIVEN` на `binding.version === 1` (`NEW_HISTORY`) → `ALLOWED` без `409 CHANNEL_PROOF_STALE`, `DECLINED` (`changeRow.id` в `result_id`) → `LOCAL_ONLY`; `replaceNumber` → `deny('IDENTITY_CONFLICT')`, при ответе старым номером на `D80` промпт уходит в `DISMISSED` (`maxNewProfileHint: true`) без `replaceNumberWithPool` |
| `MAX-L4` | UX пульта, 3-карточный `А2` (`D114`), CDN, `Q04c-5`, формат `open_app` и 5 маршрутов `max.miniapp-files.ts` | Реэкспорт `renderMaxMarkdown`/`escapeMaxMarkdown` из `typography.ts`, деградация `COPY_TEXT` в `` `code` ``, `Anchor-Down Reissue` (`PUT /messages?message_id=` на клики с `body.success !== false`, `POST /messages?chat_id=` с `notify: false` после текста/альбома фото `800–1000 мс`), 3 карточки `А2` (`SINGLE_CITY`, `displayName` в контексте, окна `<= 8 ч` `.000Z`) + Превью («от … до … ₽» и плашки), точные 6 полей `Е4`, скачивание `attachments[]` через `node:https.request` + `node:dns/promises` (pinned `lookup`, без `Authorization` и без переопределения `ca`, `<= 10 * 1024 * 1024` Б), открытие галереи через кнопку `open_app` (`<= 3` спецкнопок в ряду; **после `Q21`** — `web_app: <botUsername>` + `payload: 'ui_<token>_c_<uuid>'` → `start_param`, см. [§3.3](#33-результат-проверки-q21-формат-open_app-живой-max-bot-api-08122026)), просмотр фото `JPEG / PNG / WebP` с зумом и ожидаемый `REJECTED` на PDF (`Q04c-5`) через **5 маршрутов** `/api/v1/channels/max/miniapp/files/...` (включая `POST .../bootstrap` без `sourceKind` и `/release` с `keepalive: true`) |
| `MAX-L5` | Право связи и боевая доставка (`?user_id=`) | `bot_stopped` / `dialog_removed` → `'DENIED'`, `bot_started` → `'ALLOWED'` под `p07_endpoint_lock_key`; исходящий вызов `OutboundChannelAdapter.send` на **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`** (`route.address = endpoint.subject = user_id`, в отличие от `?chat_id=` в `max.living-card.ts`) с рендерингом `FormattedText` шаблонов `Q18-2`, заголовком `Authorization`, лимитами `30 rps`/`2 msg/s` и проверкой `HTTP 2xx && body.success !== false` |
| `MAX-L6` | Граница `P09B`/`P11A` | Команды визитов/смет возвращают `not_ready`, зафиксировано отдельно в отчёте |

### 3.3. Результат проверки `Q21` (формат `open_app`), живой MAX Bot API, 08.12.2026

Проверка выполнена на реальном боте `@se15281630_bot` (`user_id 635832478`), получатель — `user_id 17393729` (endpoint `11a5d206…`, `ALLOWED` после `bot_started`).

**`web_app` принимает только username бота.** Остальные варианты платформа отвергает:

| Значение `web_app` | Ответ `POST /messages` |
|---|---|
| `https://app.fixlevelup.ru/max/app` | `404` `{"code":"not.found","message":"… Link not found with pk = LinkPK{name='https://…', space=TAMTAM}"}` |
| `635832478` (числовой `contact_id`) | `404` `not.found` (тот же `LinkPK`) |
| `se15281630_bot` (username) | **`200`**, кнопка принята |

**`payload` ограничен `[A-Za-z0-9_-]`.** Прежний формат с `=`/`&` отвергается:

| `payload` | Ответ |
|---|---|
| `ui=<token>&c=<uuid>` | `400` `{"code":"proto.payload","message":"Field 'payload' does not match required pattern: '…'"}` |
| `ui_<token>_c_<uuid>` | **`200`** |
| `c_<uuid>` | **`200`** |

Платформа возвращает кнопку с подставленным `contact_id`:

```json
{"web_app":"se15281630_bot","payload":"ui_<token>_c_<uuid>","contact_id":635832478,"type":"open_app"}
```

**Итог и внесённые изменения.** `AS-MAX-01` закрывается в пользу имени бота, а не URL. Патч выполнен до `P07-MINIAPP-UI`:

| Файл | Изменение |
|---|---|
| `max.types.ts` | `MaxAdapterConfig.botUsername?: string` |
| `max.markdown.ts` | `MINI_APP_FILES` → `web_app: <botUsername>` + `payload: ui_<token>_c_<uuid>` / `c_<uuid>` |
| `max.living-card.ts` | `botUsername` прокинут в рендерер (конструктор, а не инициализатор поля) |
| `max.module.ts` | `FIXLEVELUP_MAX_BOT_USERNAME` с проверкой формата |
| `apps/miniapp/src/webapp.ts` | `readStartParam` + `startParamToFragment` (`ui_<t>_c_<u>` → `#ui=…&c=…`) |
| `request-sheet.tsx`, `files-sheet.tsx` | читают `start_param`, когда фрагмент адреса пуст |

Фрагмент адреса остаётся рабочим путём: если `botUsername` не задан, поведение прежнее (URL в `web_app`), поэтому `SYNTHETIC`-прогоны не затронуты. Проверено: `p07-max-living-card.test.ts` — 14/14, `p07-adapter-contract.test.ts` + `p07-adapter-shared-ux.test.ts` — 75/75, живой `POST /messages` через реальный рендерер — `200`.

### 3.4. Уточнение `Q21` по живому прогону шторки, 09.12.2026

Проверка `payload` в `open_app` оказалась недостаточной: платформа принимает кнопку (`200`), но **до мини-приложения `payload` не доходит**. Полный проход шторки потребовал трёх исправлений, каждое подтверждено живым запросом.

| № | Симптом | Причина | Исправление |
|---|---|---|---|
| 1 | Шторка открывалась без `connectionId`; в логах Caddy — голый `/max/app` без `WebAppStartParam` | Документация [MAX Bridge](https://dev.max.ru/docs/webapps/bridge) называет единственным каналом стартовых параметров диплинк `https://max.ru/<bot>?startapp=<payload>`; `payload` кнопки `open_app` в `start_param` не попадает | `MINI_APP_FILES` → `type: 'link'` с `https://max.ru/<bot>?startapp=<payload>`; шторка читает `WebAppStartParam` и `initData.start_param` |
| 2 | `POST /miniapp/contact` → `422 CHANNEL_PROOF_REQUIRED` | Клиент присылает `authDate` **13 цифр** (миллисекунды), а разбор требовал 10 (секунды) | `AUTH_DATE` клиента и `parseMaxMiniAppTimestamp` сервера принимают обе длины; HMAC проверяется над **исходным** значением, окно времени — по нормализованным секундам |
| 3 | `POST` доходил, но HMAC не сходился | Ключ контакта брался производным — `HMAC("WebAppData", token)`, как у `initData`. Документация задаёт `HMAC_SHA256(authDate + phone + userId, **botToken**)` — токен напрямую | `max.proof.ts` проверяет документированный ключ первым, производный — вторым (совместимость с ранее выпущенными доказательствами); подпись чужим токеном отвергается |

Живой результат 09.12.2026, веб-клиент MAX:

```
08:16:35 POST /api/v1/channels/max/miniapp/contact/d04079e5-…  status= 200
channel_proofs:  MAX_MINIAPP_CONTACT | FRESH | 08:16:31 | valid_until 08:31:31
channel_living_cards: INTAKE_BUILDER | state_version 73 | 08:16:34
```

То есть контакт принят, доказательство `MAX_MINIAPP_CONTACT` записано, пульт переведён в мастер заявки. Дополнительно: `REISSUE_WITH_CLEANUP` теперь удаляет устаревшую карточку бота (`DELETE /messages?message_id=`), а не оставляет её с текстом «Сообщение обновлено ниже»; сообщение клиента (пересланный контакт) платформа удалять не даёт — `403 access.denied`.

### 3.5. Вход в шторку из кнопки бота (`/miniapp/context`), 09.12.2026

`Q21` закрыл формат кнопки `open_app`, но не покрыл второй вход: у бота MAX есть
**собственная** кнопка запуска мини-приложения. Она открывает зарегистрированный
URL напрямую — `https://app.fixlevelup.ru/max/app` без `?startapp=`. Живой прогон
(09.12.2026, веб и Android):

```
GET /max/app                    ← query пуст
initData: есть, 624 симв.       ← подпись платформы на месте
start_param: нет                ← параметр никто не передавал
hash: 917 симв.                 ← это #WebAppData=…, не наш фрагмент
```

Без `connectionId` шторка не знает, к какому подключению обращаться, и просит
вернуться в чат. Это корректно, но бесполезно.

**Решение — `POST /api/v1/channels/max/miniapp/context`.** Определение подключения
опирается ТОЛЬКО на криптографию: `initData` подписан токеном бота, поэтому
перебор настроенных подключений даёт ровно одно совпадение. Клиентские значения
(`connectionId` в теле, заголовки) не принимаются.

| Файл | Изменение |
|---|---|
| `max.http.ts` | `MaxInitDataResolution`, `resolveConnectionByInitData` в deps, `handleMaxMiniAppContextHttpRequest`, 2 маршрута (`/channels/max/miniapp/context`, `/api/v1/…`) |
| `max.module.ts` | перебор `specs` с `verifyMaxMiniAppInitData`; `EXPIRED` отделён от `INVALID`; **route policy с `rawBody: true`** |
| `apps/miniapp/src/sheet-protocol.ts` | `maxContextUrl`, `decodeLaunchContext` (строгий UUID) |
| `apps/miniapp/src/sheet-client.ts` | `resolveMaxLaunchContext` |
| `apps/miniapp/src/request-sheet.tsx` | при отсутствии фрагмента и `start_param` — запрос контекста; кнопка disabled, пока подключение не определено |

**Ловушка, которую легко пропустить:** без записи в `MAX_ROUTE_FAMILY_POLICIES` с
`rawBody: true` маршрут отвечает `400 BAD_REQUEST`. HMAC считается по СЫРЫМ байтам,
а заранее распарсенный JSON без `rawBody` отклоняется fail-closed
(`max.http.ts:165`).

Коды ответа:

| Ситуация | Ответ |
|---|---|
| подпись сошлась | `200 { ok, connectionId, subject, chatAddress? }` |
| ни одно подключение не подошло | `404 CONNECTION_UNKNOWN` |
| `initData` отсутствует | `401 MINIAPP_INIT_DATA_INVALID` |
| подпись сошлась, окно истекло | `401 MINIAPP_INIT_DATA_EXPIRED` |
| тело не разобрано | `400 BAD_REQUEST` |

Проверено на стенде: без `initData` → `401`; с мусорной подписью →
`404 CONNECTION_UNKNOWN`. Тесты: `p07-max-living-card.test.ts` — 16/16,
`apps/miniapp/tests/foundation.test.tsx` — 24/24.



Проверка `payload` в `open_app` оказалась недостаточной: платформа принимает кнопку (`200`), но **до мини-приложения `payload` не доходит**. Полный проход шторки потребовал трёх исправлений, каждое подтверждено живым запросом.

| № | Симптом | Причина | Исправление |
|---|---|---|---|
| 1 | Шторка открывалась без `connectionId`; в логах Caddy — голый `/max/app` без `WebAppStartParam` | Документация [MAX Bridge](https://dev.max.ru/docs/webapps/bridge) называет единственным каналом стартовых параметров диплинк `https://max.ru/<bot>?startapp=<payload>`; `payload` кнопки `open_app` в `start_param` не попадает | `MINI_APP_FILES` → `type: 'link'` с `https://max.ru/<bot>?startapp=<payload>`; шторка читает `WebAppStartParam` и `initData.start_param` |
| 2 | `POST /miniapp/contact` → `422 CHANNEL_PROOF_REQUIRED` | Клиент присылает `authDate` **13 цифр** (миллисекунды), а разбор требовал 10 (секунды) | `AUTH_DATE` клиента и `parseMaxMiniAppTimestamp` сервера принимают обе длины; HMAC проверяется над **исходным** значением, окно времени — по нормализованным секундам |
| 3 | `POST` доходил, но HMAC не сходился | Ключ контакта брался производным — `HMAC("WebAppData", token)`, как у `initData`. Документация задаёт `HMAC_SHA256(authDate + phone + userId, **botToken**)` — токен напрямую | `max.proof.ts` проверяет документированный ключ первым, производный — вторым (совместимость с ранее выпущенными доказательствами); подпись чужим токеном отвергается |

Живой результат 09.12.2026, веб-клиент MAX:

```
08:16:35 POST /api/v1/channels/max/miniapp/contact/d04079e5-…  status= 200
channel_proofs:  MAX_MINIAPP_CONTACT | FRESH | 08:16:31 | valid_until 08:31:31
channel_living_cards: INTAKE_BUILDER | state_version 73 | 08:16:34
```

То есть контакт принят, доказательство `MAX_MINIAPP_CONTACT` записано, пульт переведён в мастер заявки. Дополнительно: `REISSUE_WITH_CLEANUP` теперь удаляет устаревшую карточку бота (`DELETE /messages?message_id=`), а не оставляет её с текстом «Сообщение обновлено ниже»; сообщение клиента (пересланный контакт) платформа удалять не даёт — `403 access.denied`.


---

## 4. Формат отчёта `reportRef` и разведение режимов композиции `R` (`CS-3` / `BLOC-06`)

### 4.1. Обязательная структура отчёта (`reportRef` + `reportChecksum`)

Отчёт live-приёмки (неизменяемый JSON-артефакт в `report-store.ts`, чей SHA-256 передаётся в `RecordLiveAcceptance.reportChecksum`) обязан содержать:
- `provider` (`TG` | `VK` | `MAX`), `connectionId`, `configurationRevision`, `credentialKeyVersion`, `protocolRef`;
- `gitSha`, `q18_2_texts_digest`, `q18_3_policy_digest`, `russianTrustedCaVerified: boolean`;
- `participantRef` и `authorizationRef` (автоматическая проверка отсутствия телефонов E.164, токенов и сырых ПД до записи);
- таблицу результатов матрицы (`TG-L1..L5` / `VK-L1..L5` / `MAX-L1..L6`) с версиями клиентских приложений (для MAX `Q21` дополнительно фиксируется подтверждённый на живом API формат `open_app`: `web_app` + `contact_id` + `payload -> start_param` vs URL в `web_app` для `MAX-L2`/`MAX-L4`);
- секцию `notReadyBoundaries: ['P09B', 'P11A']`;
- для VK (`Q22`) — результат прямой диагностической пробы `VK-L4`, таблицу диагностических полей `VKWebAppGetPhoneNumber` (`is_verified` vs `isValid` по 4 платформам), результат негативного теста на аккаунте без подтверждённого телефона, итог **`vkPhoneServerVerificationBasis: 'SIGN_ONLY_FOR_VERIFIED' | 'SERVER_API_REQUIRED' | 'UNVERIFIED_POSSIBLE_BLOCKED'`** и итог **`vkCrossChannelPolicyVerdict: 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT'`** с обязательной пометкой `vkProofAutoEnable: false` (выход в `P07-VK-ACTIVE` остаётся закрытым до отдельного решения владельца).

### 4.2. Чеклист релизной композиции `R`: разведение Режима А (до допуска) и Режима Б (релизный cutover) (`AC-P0-1`, `CS-3` / `BLOC-06`)

Чтобы полностью исключить противоречие между изоляцией кода разработки в `T`, сохранением `p05-release-composition.test.ts` и избирательным боевым включением каналов в `R` (например, когда `MAX` допущен в `R`, `VK` остаётся закрытым до разблокировки после `Q22`, а `TG` заморожен по `D115`), контракт фиксирует **два чётко разграниченных состояния** релизной сборки (`apps/api/tsconfig.build.json`, `apps/api/scripts/build-release.mjs`, `apps/api/src/app.module.ts`, `apps/api/src/worker.module.ts`):

1. **Режим А — В ходе разработки и staging-прогонов `P07-MAX-LIVE` (до отдельного решения владельца о релизном cutover в `R`):**
   - **весь каталог `"src/channels"` целиком** (`admin`, `live`, `shared`, `vk`, `max`), а также `src/form-session`, `src/requests`, `src/history`, `src/notifications`, `src/contact-tasks`, `src/files/client-files`, `src/files/file-restore/p07-client-restore.ts`, `src/files/file-access/ready-attachment.ts`, `src/infrastructure/cloud-witness` и `T`-точки входа `src/bootstrap/{t-main,t-worker}.ts` остаются в `exclude` в `apps/api/tsconfig.build.json` и в `prohibited` в `apps/api/scripts/build-release.mjs`, **без каких-либо правок `R`-файлов `worker.module.ts`, `bootstrap/factories.ts` и `bootstrap/worker.ts`**, благодаря чему **`p05-release-composition.test.ts` (включая `:155-181`), `p07-adapter-logs.test.ts` и `p07-not-ready-http.test.ts` остаются полностью нетронутыми и зелёными**;
   - staging-приёмка `VK-L1..L5` и `MAX-L1..L6` проходит строго на композиции `T`: HTTP-контур `'API'` запускает `bootstrap/t-main.ts` (`FIXLEVELUP_CHANNEL_ENVIRONMENT=LIVE`), где обновляется обвязка `max.module.ts` (`MaxTCompositionInput` поверх `secret-provider.ts` со строчными `secretRef`, `activeWebhookSecrets: readonly string[]` вместо только inline `FIXLEVELUP_MAX_CONNECTIONS_JSON`, выводом/проверкой `expectedEnv` строго по `FIXLEVELUP_CHANNEL_ENVIRONMENT` вместо `NODE_ENV === 'production'` и обязательным `offerPorts` в `LIVE` для замены inline-заглушки `readiness` на `:593-601`, с проверкой `FIXLEVELUP_Q18_2_TEXTS_DIGEST` и `tls-trust.ts`), подключаются `ChannelAdminModule` (`P07-ADM-UI`), `VkChannelModule` (с аналогичным `offerPorts?: ChannelOfferPorts`) и `createChannelOfferPorts({ environment })` (плюс монтирование `RequestIntake` при открытии публичного intake); воркер `SCHEDULED_CHECKER` работает через CLI `checker-cli.ts` (без регистрации в `WorkerModule`), а `OutboxWorker` для `MAX-L5` (`createProductionTemplates()`, `createNotificationHandlers`, `AdapterRegistryPort`, проверка `FIXLEVELUP_Q18_2_TEXTS_DIGEST` / `FIXLEVELUP_Q18_3_POLICY_DIGEST`, с обязательными `gate: RevocationRuntimeGate`, `payloadDecryptor: createPayloadDecryptor(ring, environment)` из `contact-tasks/envelope.ts:296` для `STAFF_MESSAGE`/`INQUIRY_REPLY` в `notifications/handler.ts:404-407, 440-443` и `notificationsSince` из `FIXLEVELUP_NOTIFICATIONS_SINCE`, чтобы `createWorkerNotificationPort` не возвращал `undefined` по `notifications/index.ts:49-52`) запускается через `T`-only `apps/api/src/bootstrap/t-worker.ts` (который передаёт `OutboxNotificationPort` напрямую в `WorkerModule.register(...)` без изменения `bootstrap/factories.ts` или `worker.module.ts`, а при совместной работе со `STAFF-PWA-CORE` объединяет порты через `notificationPorts: readonly OutboxNotificationPort[]` / `composeOutboxNotificationPorts(...)` с fail-closed ошибкой при коллизии `eventType` в `bind(store)`, делегированием `sweep(pool)` и неуменьшаемым `leaseMs = Math.max(...)` с сохранением `new Map()` в `worker.module.ts:38`), наряду с CLI `live-acceptance-runner.ts` (`RECORDER`).
2. **Режим Б — Финальный релизный cutover допущенных каналов в `R` (выполняется только после `C-tech = PASS`, `D = VERIFIED`, `C-live = PASS`, готовности `P05–P07`/`P07-STORE` к `R` и отдельного прямого разрешения владельца на cutover):**
   - в `tsconfig.build.json` / `build-release.mjs` одновременно открывается **полное замыкание статических импортов** (`src/form-session`, `src/requests`, `src/history`, `src/notifications` за вычетом исключённого `src/notifications/synthetic-templates.ts`, `src/contact-tasks`, `src/files/client-files`, `src/files/file-restore/p07-client-restore.ts` для `src/infrastructure/cloud-witness/restore-composition.ts:23-24`, `src/files/file-access/ready-attachment.ts`, runtime/restore-модули `src/infrastructure/cloud-witness` для `ClientFileLedgerPort` и `RevocationJournalPort` при сохранении T-only CRM-файлов `cloud-witness/{http,cloud-witness.module,admin-service,t-composition,index}.ts` в `exclude`/`prohibited` до отдельного допуска CRM `P07-STORE`, `src/channels/admin`, `src/channels/shared`, runtime-модули `src/channels/live` — `secret-provider.ts`, `tls-trust.ts`, `readiness-checker.ts`, `legal-documents-seed.ts` — и **только каталоги одобренных каналов**, например `src/channels/max` с боевой фабрикой `createMaxRCompositionModule` поверх `secretRef` и `activeWebhookSecrets`), тогда как закрытые каналы (`src/channels/vk` до разблокировки после `Q22`, замороженный `src/channels/telegram` по `D115`) остаются исключёнными в `exclude`/`prohibited`, а все 3 контрактных теста границ `R` (`p05-release-composition.test.ts`, `p07-adapter-logs.test.ts:135-155`, `p07-not-ready-http.test.ts:423-434`) синхронно обновляются под утверждённую поверхность `R`;
   - поэтому модули `src/channels/live` (`readiness-checker.ts` и CLI `live-acceptance-runner.ts`) разрешают канальные адаптеры **исключительно через `AdapterRegistryPort` без статических импортов закрытых каталогов каналов** (`src/channels/vk`, `src/channels/telegram`), а сам CLI `live-acceptance-runner.ts` (`RECORDER`), `report-store.ts`, `bootstrap/t-main.ts`, `bootstrap/t-worker.ts`, каталог `tests`, mock/fixture-транспорты `T` и `src/notifications/synthetic-templates.ts` **остаются исключёнными из `R` `dist/`**;
   - процессы строго разделены по ролям `ProcessAuthorization`: в `apps/api/src/bootstrap/api.ts` и `apps/api/src/app.module.ts` (`AppModule.register(...)`, consumer `'API'`) регистрируются только HTTP-контроллеры (`ChannelAdminModule`, `RequestIntake`, одобренные канальные контроллеры), `createChannelOfferPorts`, `R`-безопасный провижининг `ClientFileLedgerPort`, `RevocationJournalPort`, `RevocationRuntimeGate`, `KeyringConfig`, `PayloadKeySlots` и `ClientFileStoragePort` (без `cloud-witness/t-composition.ts`), а также проверки `tls-trust.ts`, `secretRef` и `FIXLEVELUP_Q18_2_TEXTS_DIGEST`, тогда как `OutboxWorker`, `createNotificationHandlers` (с обязательными `gate: RevocationRuntimeGate` из `notifications/ports.ts:204`, `payloadDecryptor: createPayloadDecryptor(ring, environment)` из `contact-tasks/envelope.ts:296`, `notificationsSince` / `FIXLEVELUP_NOTIFICATIONS_SINCE` и неконфликтной композицией со `StaffNotificationHandler` из `STAFF-PWA-CORE` через `notificationPorts: readonly OutboxNotificationPort[]` / `composeOutboxNotificationPorts(...)` с fail-closed проверкой коллизий `eventType` и неуменьшаемым `leaseMs`), `createProductionTemplates()`, `AdapterRegistryPort`, проверки `FIXLEVELUP_Q18_2_TEXTS_DIGEST`/`FIXLEVELUP_Q18_3_POLICY_DIGEST` и цикл `SCHEDULED_CHECKER` (`readiness-checker.ts`) регистрируются в **`apps/api/src/worker.module.ts` (`WorkerModule.register(...)` / `createWorker` в `bootstrap/factories.ts:51-59` и `bootstrap/worker.ts`, consumer `'WORKER'`)**;
   - ни один модуль не обходит `SafeLogger` (`apps/api/src/runtime/safe-logger.ts`), используя исключительно уже закреплённые в `TechnicalEvent` литералы (`startup_failed` для стартовых проверок `Q18` / `TLS` и ровно 6 существующих литералов `channel_*` без добавления новых `channel_*` имён, что сохраняет инвариант `apps/api/tests/p07-adapter-logs.test.ts:29-36, 54-59` нетронутым) без логирования сырых webhook-тел, телефонов, URL вложений и секретов.

---

## 5. Обязательный тестовый набор приёмки кода `P07-MAX-LIVE`

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-max-live-readiness-checker.test.ts` | Прямой вызов `new ChannelEvidenceServicePorts(pool)` воркером `SCHEDULED_CHECKER` (`evidenceRef: UUID`, обязательный `algorithmVersion <= 32`, запрет `reasonCode` на `PASS` и обязательный `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$` на `FAIL`/`UNKNOWN`); строчный `secretRef` (`env:max_bot_live` → `process.env.MAX_BOT_LIVE`); `tls-trust.ts` через `tls.getCACertificates('default')` + `crypto.X509Certificate` и отказ при `NODE_TLS_REJECT_UNAUTHORIZED === '0'`; очистка старых подписок MAX `GET /subscriptions` → `DELETE /subscriptions` перед `POST /subscriptions`; разрешение адаптеров только через `AdapterRegistryPort` без статического импорта закрытых каналов |
| `p07-max-live-recorder-runner.test.ts` | Прямой вызов `new ChannelEvidenceServicePorts(pool)` из CLI `RECORDER` (исключён из `R` `dist/`): `beginChannelLiveAcceptanceRun` → проба `VK-L4` через `AdapterRegistryPort.forConnection(connectionId).send(...)` (`VkChannelAdapter` в `T`-staging либо registry stub в изолированных unit-тестах на диагностическом `SendRoute` с `participantRef` без `endpoint_bindings`) и проверка `POST /messages?user_id=` для MAX `MAX-L5` → scrubber ПД/секретов в `report-store.ts` → `recordLiveAcceptance` с точным полем `outcome: 'PASS' \| 'FAIL'`, обязательным `reviewerStaffId` из `requested_by`, `completedAt` через `databaseNow(pool)` (и `databaseNow(client)` только в standalone-транзакции) и валидным SHA-256 `reportChecksum`; шаг 7 публикации (`CreateChannelOptionDraft` с `purposeBundle: 'REQUEST_CONFIRMATION'` / `UpdateChannelOptionDraft` без `purposeBundle` → `/validate` с запретом `If-Match`/`Idempotency-Key` → `/publications` с обоими заголовками и `expectedDraftVersions`, `412 PRECONDITION_FAILED` на гонке версий и `409 CHANNEL_EVIDENCE_STALE` на устаревших доказательствах → `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`) |
| `p07-max-live-q18-gates.test.ts` | Боевой `createProductionTemplates()` и вынос `createSyntheticTemplates()` в `notifications/synthetic-templates.ts` с переключением `p07-05-test-helpers.ts:25` (кодирование микро-AST `FormattedText` JSON в `Uint8Array`, plain UTF-8 fallback и нативный рендеринг `MAX` escaped markdown / `VK` `format_data` / shared `renderTgRichBlocks` из `channels/shared/typography.ts:313` без кросс-форматной порчи и без требования `src/channels/telegram`), расширение `LEGAL_PURPOSES` в `apps/api/src/settings/legal/legal-contract.ts` и `apps/api/src/settings/legal/legal-input.ts` литералом `'CROSS_CHANNEL_IDENTITY'` при неизменном `P03_LEGAL_PURPOSES` в `apps/api/src/settings/management/catalog-reads.ts`, сидинг `legal_documents` с `reviewed_by` `SYSTEM ADMIN` (`NOT NULL`) и `sha256` `checksum`, обязательные `gate: RevocationRuntimeGate` и `payloadDecryptor: createPayloadDecryptor(ring, environment)` для `NotificationWorkerConfig`, инварианты `composeOutboxNotificationPorts` (ошибка на дубле `eventType`, неуменьшаемый `leaseMs`), fail-closed проверка `FIXLEVELUP_CHANNEL_ENVIRONMENT` и обязательный `offerPorts` в `LIVE` для `max.module.ts`, отказ старта при расхождении `FIXLEVELUP_Q18_2_TEXTS_DIGEST` / `FIXLEVELUP_Q18_3_POLICY_DIGEST`, проверка неизменного Режима А (`p05-release-composition.test.ts` включая `:155-181`, `p07-adapter-logs.test.ts` и `build-release.mjs`) и обязательный пересчёт + синхронное обновление `--total` в `.github/workflows/ci.yml` (`p07-verify`; в текущем рабочем дереве `.github/workflows/ci.yml:387-389` зафиксирован базовый порог **`1476`** с учётом `P07-MAX (50)`, `P07-VK (24)`, `P07-MAX-LIVE (26)`, `P07-ADM-UI (26)`) |
