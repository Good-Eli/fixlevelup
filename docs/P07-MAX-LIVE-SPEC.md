# P07-MAX-LIVE — единый контур подключения и live-приёмки каналов (TG, VK, MAX)

**Редакция 1.4 · 04.12.2026. Статус — **принята владельцем 04.12.2026**; готов к началу написания кода (эксплуатационный и интеграционный этап, строка 76 `P07-PLAN.md`).** Учтены решения владельца D19–D24, D53–D54, D88–D92, D104–D108, D110–D114, `Q18-2`, `Q18-3`, `Q21`, `Q22` ([DECISIONS](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026), [контракт (ред. 1.4)](P07-MAX-LIVE-CONTRACT.md), [общий контракт адаптеров (ред. 0.11)](P07-ADAPTER-CONTRACT.md), [P07-STORE (ред. 1.4)](P07-STORE-SPEC.md), [P07-06-CONTRACT](P07-06-CONTRACT.md)).

[Карта P07](P07-capability-map.md) · [Общий контракт адаптеров (ред. 0.11)](P07-ADAPTER-CONTRACT.md) · [P07-STORE (ред. 1.4)](P07-STORE-SPEC.md) · [P07-TG](P07-TG-SPEC.md) · [P07-VK](P07-VK-SPEC.md) · [P07-MAX (ред. 1.4)](P07-MAX-SPEC.md) · [Дорожная карта](ROADMAP.md#p07-max-live--отложенные-регистрация-подключение-и-live-acceptance)

---

## Цель и граница

По решениям **D107–D108** этап `P07-MAX-LIVE` (строка 76 `P07-PLAN.md`) объединяет реализацию боевых эксплуатационных раннеров/портов и реальные staging-прогоны с допуском к публикации всех трёх клиентских каналов поверх базового среза **`P07-ADAPTER-CORE`** (`044` + `src/channels/shared/` + ядровые дельты + страница `/channels` по D112 + шторка `apps/miniapp` по D113):
1. **Live TG** — проверка реального Telegram-бота на iOS, Android и Desktop (включая обязательную проверку `contact.user_id === from.id` по `D20`, `Single Living Card` Bot API 10.5, 3-карточного конструктора `А2` по `D114` и шторки `apps/miniapp`).
2. **Live VK (`Q22`)** — проверка реального сообщества VK, прав Callback API `5.199`, типографики `format_data` (UTF-16), `Anchor-Down Reissue` (`D110`), перехода на посадочную страницу `${webPublicOrigin}/channels` (`D112`), прямой диагностической отправки `messages.send` (так как до `Q22` у VK нет `endpoint_bindings`) и диагностики `VKWebAppGetPhoneNumber` (`is_verified` против `isValid` на iOS/Android/Web/`m.vk.ru`). **VK остаётся неопубликованным в `R` для `REQUEST_CONFIRMATION` до отдельного решения владельца после `Q22`** (`D21`/`D105`).
3. **Live MAX (`Q21`, закрытие `AS-MAX-01`)** — регистрация, модерация, настройка доверия к сертификатам **НУЦ Минцифры РФ (`Russian Trusted Root CA`)** для Node.js 24, очистка прежних подписок (`GET/DELETE /subscriptions`) и регистрация целевого webhook, замена `OWNER_ASSUMPTION` на `VERIFIED` в слое `D` и полный staging-прогон реального бота и шторки `apps/miniapp` MAX.

**Условия старта (preconditions):**
- инженерная приёмка срезов `P07-ADM` (`P07-06a`), `P07-STORE` (`043`), `P07-ADAPTER-CORE` (`044`) и целевых независимых адаптеров (`P07-TG`, `P07-VK`, `P07-MAX`) в композиции `T`;
- настроенное в staging/production (`LIVE`) доверие процесса Node.js 24 к корневому и промежуточному сертификатам **НУЦ Минцифры РФ (`Russian Trusted Root CA`)** через `NODE_EXTRA_CA_CERTS` или `--use-system-ca` (без отключения TLS-проверки);
- отдельное прямое разрешение владельца на каждый целевой канал и среда `LIVE` с согласованными тестовыми аккаунтами (`participantRef`, `authorizationRef`);
- утверждение операционных ворот `Q18-2` (боевые клиентские шаблоны уведомлений в стиле «Спокойный премиум-сервис» `D111` и юридическая формулировка `CROSS_CHANNEL_IDENTITY` для MAX с сидингом в `foundation.legal_documents`) и `Q18-3` (боевые пороги повторов, сверки и rate-limit) с фиксацией их SHA-256 дайджестов.

**Явная граница `P09B`/`P11A`.** Пока операции визитов (`P09B`) и смет (`P11A`) не реализованы, соответствующие кнопки и команды в живом боте возвращают `not_ready` (`P07-04b`); это фиксируется в отчёте отдельно от приёмки транспорта и не блокирует публикацию базового сценария `REQUEST_CONFIRMATION`.

---

## Контракт операций

### 1. Исполняемые компоненты этапа и конвейер допуска через `P07-ADM` (`06a`)

В состав `P07-MAX-LIVE` входят **исполняемые боевые модули** (а не ручные скрипты или бумажный чеклист):
- воркер **`SCHEDULED_CHECKER`** (`readiness-checker.ts`, вызывающий напрямую внутренние сервисные порты `ChannelEvidenceServicePorts(pool)` без HTTP-эндпоинтов для 4 служебных команд `06a` и разрешающий адаптеры строго через `AdapterRegistryPort`);
- раннер/CLI **`RECORDER`** (`live-acceptance-runner.ts`, вызывающий напрямую `ChannelEvidenceServicePorts(pool)` под служебным принципалом `RECORDER` и остающийся исключённым из `R` `dist/`);
- файловый/env провайдер строчных **`secretRef`** (`^[a-z0-9][a-z0-9._:/-]{2,159}$`, например `env:max_bot_live` → `process.env.MAX_BOT_LIVE`), проверка сертификатов НУЦ Минцифры РФ в `tls-trust.ts` через `tls.getCACertificates('default')` + `crypto.X509Certificate`, хранилище обезличенных отчётов **`reportRef`**, боевой **`NotificationTemplatePort`** (`createProductionTemplates()`, кодирующий нейтральный микро-AST `FormattedText` JSON в `RenderedNotificationTemplate.body: Uint8Array` с plain UTF-8 fallback) и идемпотентный сидинг `REQUEST_PROCESSING` / **`CROSS_CHANNEL_IDENTITY`** в `foundation.legal_documents` (с расширением `LEGAL_PURPOSES` в `legal-contract.ts` без изменения `P03_LEGAL_PURPOSES` в `catalog-reads.ts`, обязательным `reviewed_by` staff UUID `SYSTEM ADMIN` и точным `sha256` hex `checksum`).

Каждый канал проходит строгую последовательность команд `P07-06-CONTRACT` в среде `LIVE`:
1. **Конфигурация подключения (`CreateChannelConnection` + `ReviseChannelConnectionConfiguration`).** Администратор (`SYSTEM ADMIN`, D89) задаёт `protocolRef`, строчный `secretRef` (`^[a-z0-9][a-z0-9._:/-]{2,159}$`) и `configurationDigest` (64 hex). Смена конфигурации переводит прежние незавершённые проверки в `OBSOLETE`/`ABORTED` и защищена `CHANNEL_EVIDENCE_STALE` (D92).
2. **Техническая готовность `C-tech` (TTL по умолчанию 24 ч, D90).** Администратор запускает `RequestChannelReadinessChecks`; воркер `SCHEDULED_CHECKER` напрямую через `ChannelEvidenceServicePorts(pool)` (`claimChannelCheckRun` → `recordChannelReadinessCheck` с обязательными `evidenceRef: UUID`, `algorithmVersion` `<= 32`, запретом `reasonCode` на `PASS` и обязательным `reasonCode` `^[A-Z][A-Z0-9_]{2,63}$` на `FAIL`/`UNKNOWN`) выполняет все 5 проб:
   - в пробе **`TLS`** через `tls.getCACertificates('default')` + `crypto.X509Certificate` и живое TLS 1.2+ рукопожатие проверяется доверие к сертификатам **НУЦ Минцифры РФ** и боевому хосту платформы (включая `https://platform-api2.max.ru`);
   - в пробе **`WEBHOOK`** для MAX обязательно выполняется ревизия и очистка старых подписок (`GET /subscriptions` → `DELETE /subscriptions`) перед идемпотентной регистрацией целевого URL вебхука (`POST /subscriptions`).
3. **Платформенная аттестация `D` (TTL по умолчанию 365 дн., D90).** Администратор регистрирует `RecordChannelCapabilityEvidence` по `SERVICE`, `INTERACTIVE`, `BINDING` со статусом `VERIFIED` и `sourceType <> 'OWNER_ASSUMPTION'`. Для MAX это официально закрывает `AS-MAX-01` (`Q21`).
4. **Live-прогон `C-live` (TTL по умолчанию 90 дн., D90).** Администратор вызывает `StartChannelLiveAcceptance` (`participantRef`, `authorizationRef`), после чего CLI `RECORDER` напрямую через `ChannelEvidenceServicePorts(pool)` вызывает `beginChannelLiveAcceptanceRun` (`PENDING → RUNNING`), исполняет матрицу сценариев канала и вызывает `recordLiveAcceptance` с точным полем **`outcome: 'PASS' | 'FAIL'`**, обязательным **`reviewerStaffId: UUID`** (взятым из `channel_live_acceptance_runs.requested_by`), **`completedAt` из `databaseNow(client)`** (чтобы микросекундный `started_at` PostgreSQL никогда не опережал `completedAt`), `reportRef` и `reportChecksum`.
5. **Черновик опции и публикация каталога (`CreateChannelOptionDraft` / `UpdateChannelOptionDraft` → `ValidateChannelPublication` → `PublishChannelCatalog`).** Администратор готовит черновик опции канала, выполняет `POST /api/v1/settings/customer-channel-options/publications/validate` (**без** `If-Match` и `Idempotency-Key` — заголовки на `/validate` запрещены) и публикует каталог через `POST /api/v1/settings/customer-channel-options/publications` (требует **оба** заголовка `If-Match` и `Idempotency-Key` + `expectedDraftVersions`), после чего канал появляется в **`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`** и на странице `${webPublicOrigin}/channels` (`D112`). VK остаётся неопубликованным для `REQUEST_CONFIRMATION` до отдельного решения владельца после `Q22`.

### 2. Канальные матрицы живой проверки

- **Live TG:** webhook `X-Telegram-Bot-Api-Secret-Token`, дедупликация `(bot_id, update_id)`, `contact.user_id === from.id` на Android, iOS и Desktop (`D20`), `Single Living Card` Bot API 10.5 + `Anchor-Down Reissue` (`D110`), `А1`, 3-карточный конструктор `А2` (`D114`), `А3`, просмотр опубликованных фотографий `04c` (`JPEG/PNG/WebP` + ожидаемый `REJECTED` на PDF по `Q04c-5`) в шторке `apps/miniapp` (`D113`) и боевая доставка `P07-05` с нативным рендером `FormattedText`.
- **Live VK (`Q22`):** Callback API `v = "5.199"` (`confirmation` + `secret`), Living Card с нативным `format_data` (UTF-16), `Anchor-Down Reissue` (`D110`), `show_snackbar` и 24ч окном, переход с экранов `D105_NOTICE`/`MAINTENANCE_STUB` на `${webPublicOrigin}/channels` (`D112`), `message_allow`/`message_deny` (без платформенного timestamp), **прямая диагностическая проверка `messages.send`** с детерминированным `random_id` на `participantRef` после `message_allow` (так как до включения `VK_MINIAPP_CONTACT` у VK нет `endpoint_bindings` и `request_channel_origins`) и диагностический захват `VKWebAppGetPhoneNumber` (`is_verified` против `isValid` на iOS, Android, Web и `m.vk.ru`) без авто-включения `VK_MINIAPP_CONTACT`.
- **Live MAX (`Q21`):** TLS-рукопожатие к `https://platform-api2.max.ru` с проверкой сертификатов **НУЦ Минцифры РФ** (`tls.getCACertificates('default')` + `crypto.X509Certificate`), очистка старых подписок `GET/DELETE /subscriptions` и webhook порт 443 (`X-Max-Bot-Api-Secret`), `int64` ID > `2^53 - 1`, нативный `MAX_BOT_CONTACT` (`request_contact` в 1 касание) и резерв `MAX_MINIAPP_CONTACT` в `apps/miniapp`, двухступенчатое согласие `D19`/`D24` (разделение `А1` и `continueHistoryAs`, удержание `P07ChannelProof` в `IntakeBuilderDraftState` для `А2`, переходы в `ALLOWED` на `NEW_HISTORY` без `409` и `LOCAL_ONLY`), 3-карточный `А2` + Превью (`D114`), скачивание `attachments[]` через `node:https.request` + `node:dns/promises` без `Authorization` и без переопределения `ca`, просмотр фото `JPEG/PNG/WebP` (+ `REJECTED` на PDF по `Q04c-5`) через 5 маршрутов `/api/v1/channels/max/miniapp/files/...` (включая `POST .../bootstrap`), `bot_stopped`/`dialog_removed` и исходящая доставка **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`** с боевыми шаблонами `Q18-2` (`FormattedText`).

### 3. Ворота `Q18-2`, `Q18-3` и два режима композиции `R` (`AC-P0-1`, `CS-3` / `BLOC-06`)

- **Ворота `Q18-2`:** боевой `NotificationTemplatePort` (`createProductionTemplates()` с кодированием микро-AST `FormattedText` JSON в `Uint8Array`) и засидированные в `foundation.legal_documents` тексты `REQUEST_PROCESSING` и `CROSS_CHANNEL_IDENTITY` (`LEGAL_PURPOSES` в `legal-contract.ts`, `reviewed_by` `SYSTEM ADMIN`, `sha256` `checksum`) проверяются при старте по неизменяемому `q18_2_texts_digest`.
- **Ворота `Q18-3`:** боевые `NotificationTimingConfig` (`ports.ts:148-153`), лимиты повторов outbox и канальные квоты rate-limit проверяются по `q18_3_policy_digest`.
- **Два чётко разведённых режима сборки `R` (`AC-P0-1`):**
  1. **Режим А — До релизного cutover каналов в `R` (этапы `T`):** весь каталог **`"src/channels"` целиком** (включая `src/channels/admin` и `src/channels/live`, наряду с `src/requests`, `src/history`, `src/notifications`) остаётся в `exclude` в `apps/api/tsconfig.build.json` и в `prohibited` в `apps/api/scripts/build-release.mjs`, сохраняя `p05-release-composition.test.ts` нетронутым (при этом `channels/admin/ports.ts:3-4` и `channels/admin/connection-commands.ts:3` развязаны в `P07-ADAPTER-CORE` для готовности к Режиму Б).
  2. **Режим Б — Релизный cutover допущенных каналов в `R` (`P07-MAX-LIVE`):** в `R` допускаются `src/channels/admin`, `src/channels/shared`, runtime-модули `src/channels/live` и **только утверждённые каналы** (например, `TG`/`MAX`, тогда как `src/channels/vk` остаётся закрытым в `exclude`/`prohibited` по `D105`/`Q22`): модули `src/channels/live` (`readiness-checker.ts` и CLI `live-acceptance-runner.ts`) разрешают адаптеры **строго через `AdapterRegistryPort` без статических импортов закрытых каталогов каналов** (`src/channels/vk`), а сам CLI `live-acceptance-runner.ts` (`RECORDER`), `tests`, mock/fixture-транспорты `T` и `createSyntheticTemplates` остаются исключёнными из `R` `dist/`.

---

## Совместимость с P05/P06

- `P07-MAX-LIVE` не вносит новых DDL-миграций БД: он использует таблицы `P07-ADM` (`040–042`), `P07-STORE` (`043`), `P07-ADAPTER-CORE` (`044`) и штатный сидинг `foundation.legal_documents` (при неизменном `P03_LEGAL_PURPOSES` в `catalog-reads.ts`).
- Совместимость с `P05` (веб-заявки `F`), страницей `/channels` (`D112`) и `P06` (реестр/видимость) сохраняется.
- Все отчёты live-прогона (`reportRef`) проходят автоматическую очистку от телефонов, токенов и ПД до записи и верифицируются по `reportChecksum` (SHA-256).

---

## Приёмка

| Проверка | Наблюдаемый результат |
|---|---|
| НУЦ Минцифры РФ и подписки MAX (`LIVE-01`) | `tls-trust.ts` проверяет сертификаты НУЦ Минцифры РФ через `tls.getCACertificates('default')` + `crypto.X509Certificate` (`NODE_EXTRA_CA_CERTS` / `--use-system-ca`); проба `TLS` подтверждает рукопожатие к `https://platform-api2.max.ru`; проба `WEBHOOK` очищает старые подписки `GET/DELETE /subscriptions` перед регистрацией целевого URL |
| Боевые порты `06a`, `secretRef`, `legal_documents` и шаблоны (`LIVE-02`) | `readiness-checker.ts` и `live-acceptance-runner.ts` вызывают `ChannelEvidenceServicePorts(pool)` напрямую (`evidenceRef: UUID`, `algorithmVersion <= 32`, правила `reasonCode`; `outcome: 'PASS' \| 'FAIL'`, `reviewerStaffId` из `requested_by`, `completedAt` из `databaseNow(client)`); строчный `secretRef` (`env:max_bot_live` → `MAX_BOT_LIVE`); `createProductionTemplates()` кодирует микро-AST `FormattedText` JSON (`q18_2_texts_digest`); `CROSS_CHANNEL_IDENTITY` добавлен в `LEGAL_PURPOSES` (`legal-contract.ts`, без `P03_LEGAL_PURPOSES`) и засидирован с `reviewed_by` `SYSTEM ADMIN` и `sha256` `checksum`; публикация проверяет `Create/UpdateChannelOptionDraft` → `/validate` (без `If-Match`/`Idempotency-Key`) → `/publications` (с обоими + `expectedDraftVersions`) → `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` |
| Live TG / Live VK (`Q22`) / Live MAX (`Q21`) | Подтверждены все сценарии матриц (`TG-L1..L5` и `MAX-L1..L6` с фото `JPEG/PNG/WebP` и `REJECTED` на PDF по `Q04c-5`, 5 маршрутами `max.miniapp-files.ts`, `POST /messages?user_id=` для outbox MAX и закрытием `AS-MAX-01`; `VK-L1..L5` с прямой диагностической пробой `messages.send` в `VK-L4` и без авто-включения `VK_MINIAPP_CONTACT`) |
| Два режима композиции `R` (`AC-P0-1`, `BLOC-06`) | В Режиме А весь `"src/channels"` целиком исключён из `R` (`p05-release-composition.test.ts` интактен); в Режиме Б `src/channels/live` разрешает адаптеры строго через `AdapterRegistryPort` без статических импортов закрытых каналов (`src/channels/vk`), а `live-acceptance-runner.ts` (`RECORDER` CLI), `tests` и `createSyntheticTemplates` исключены из `R` `dist/` |

---

## Проверки реализации

Проверка готовности раннеров, боевых шаблонов, административных ворот и релизной сборки:

```powershell
corepack pnpm run build
node apps/api/scripts/build-release.mjs
corepack pnpm exec vitest run apps/api/tests/p07-06-publish-guard.test.ts apps/api/tests/p07-06-maintenance-order.test.ts apps/api/tests/p07-max-live-*.test.ts
```

Фиксация live-результата в среде `LIVE` выполняется исключительно CLI-раннером под служебным принципалом `RECORDER` через внутренний порт `ChannelEvidenceServicePorts(pool).recordLiveAcceptance` (`outcome: 'PASS' | 'FAIL'`, `reviewerStaffId` из `requested_by`, `completedAt` через `databaseNow(client)`, `reportRef` и `reportChecksum` SHA-256).
