# P07-MAX — контракт реализации изолированного клиентского адаптера MAX

**Редакция 1.4 · 04.12.2026 (статус актуализирован `07.12.2026`: принят владельцем `04.12.2026`; Срез 1 принят владельцем `07.12.2026` в изолированной композиции `T` (изменения в рабочем дереве без коммита); `/max/app` по `D118` выделен в отдельный UI-срез [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) ([контракт](P07-MINIAPP-UI-CONTRACT.md)); автономная композиция `T` поверх `P07-ADAPTER-CORE`, под допущением `AS-MAX-01`).**
Основание — [P07-MAX-SPEC (ред. 1.4)](P07-MAX-SPEC.md), [общий контракт адаптеров (ред. 0.12)](P07-ADAPTER-CONTRACT.md), [P07-STORE-CONTRACT (ред. 1.4)](P07-STORE-CONTRACT.md), [факты платформ §4](P07-PLATFORM-FACTS.md#4-max), [ядро контракта §2.6–2.9](P07-CORE-CONTRACT.md#26-ограничение-max-на-использование-номера-решение-d19), [P07-06-CONTRACT](P07-06-CONTRACT.md), [DECISIONS D19, D24, D55, D60–D61, D68, D80, D104, D106–D108, D110–D114](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026).

---

## 0. Область действия, базовый срез `P07-ADAPTER-CORE` и допущение `AS-MAX-01`

1. **Опора на `P07-ADAPTER-CORE` и полная независимость от `P07-TG` и `P07-VK` (D108).** Адаптер `P07-MAX` строится поверх принятого среза **`P07-ADAPTER-CORE`**, который уже содержит:
   - миграцию **`044`** (`20261208000100_p07_channel_adapter_runtime`: 6 runtime-таблиц адаптеров, эволюцию `foundation.channel_binding_consent_changes.action` с поддержкой `'GIVEN' | 'REVOKED' | 'DECLINED'`, рекурсивную функцию `foundation.p07_is_isolated_binding_lineage` в `request_effect_guard()`, а также справочники вилки цены `minMinor..maxMinor` на симптом `fault_id` и `expressThresholdMinutes` по `D114`) и пины `p07-profile-catalog.ts`;
   - ядровые дельты в `apps/api/src/requests/identity/number-change.ts` (поддержка `'DECLINED'` / `forceLocalOnly` с записью `changeRow.id` в `identity_command_results.result_id`, допуск исходного свежего `proof` на `binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'` даже на `NEW_HISTORY`, запрет `replaceNumber` `Г3` для `MAX` возвратом `deny('IDENTITY_CONFLICT')` и обновление 6 запросов `isolated_binding_id`), `apps/api/src/notifications/number-prompts.ts` (перевод промпта `D80` в `'DISMISSED'` с `{ promptId, state: 'DISMISSED', replaced: false, replayed: boolean, maxNewProfileHint: true }` без вызова `replaceNumberWithPool`), резолверы одиночных токенов `resolveChannelLinkIdByToken` (`А1`) и `resolvePhoneLinkByToken` (`А3`), `packages/p03-contracts/src/p07.ts` (`decodeP07ChannelProof`, `AdapterCapabilities.contactProof.methods`), `apps/api/src/runtime/safe-logger.ts` (6 литералов `channel_*`), интеграцию `channel_endpoint_permissions` в `channel-link.ts` / `notifications/{routing,settings,handler}.ts`, а также отвязку **обоих** файлов `apps/api/src/channels/admin/ports.ts:3-4` и `apps/api/src/channels/admin/connection-commands.ts:3` для последующего cutover в `R`;
   - общий пакет `apps/api/src/channels/shared/` (`ChannelInlineCipher`, `ensureChannelEndpoint`, `typography.ts` с `renderMaxMarkdown` и `escapeMaxMarkdown`, общий движок/IR `Single Living Card`, `IntakeBuilderDraftState`, расчёт вилки цен и плашек конструктора `А2` по `D114`, окно коалесценции медиа);
   - публичную клиентскую страницу **`${webPublicOrigin}/channels`** (`apps/web/app/channels/page.tsx`, `D112`) и единую встроенную шторку `apps/miniapp` (`D113`: светлая/тёмная тема, зум галереи опубликованных фотографий `JPEG / PNG / WebP` по `037` DDL и `Q04c-5` и резервный экран `MAX_MINIAPP_CONTACT` с автозакрытием).
2. **Автономная композиция `T` без сетевого выхода и доверие НУЦ Минцифры РФ (D107, `AS-MAX-01`, `MAX-P2-4`).** Адаптер реализуется на встроенных модулях Node.js 24 (`fetch`, `node:https`, `node:dns/promises`, `AbortSignal.timeout`, `node:crypto`) без внешних бот-SDK. В среде `LIVE` процесс Node.js 24 обязан доверять корневому и промежуточному сертификатам **НУЦ Минцифры РФ (`Russian Trusted Root CA` / `Russian Trusted Sub CA`)** через `NODE_EXTRA_CA_CERTS` или `--use-system-ca`, поэтому ни `max.client.ts`, ни `max.cdn-downloader.ts` **никогда не переопределяют опцию `ca`** (сохраняя системный/процессный пул сертификатов). Все тесты `P07-MAX` работают в `environment: 'SYNTHETIC'` с подменяемым HTTP/DNS-транспортом и без реального токена.
3. **Публикация и изоляция в `R` закрыты (Режим А, `AC-P0-1`).** До релизного cutover на этапе [P07-MAX-LIVE (ред. 1.10)](P07-MAX-LIVE-SPEC.md) весь каталог `"src/channels"` целиком (включая `src/channels/admin` и `src/channels/live`) остаётся исключённым в `apps/api/tsconfig.build.json` и `apps/api/scripts/build-release.mjs` (`p05-release-composition.test.ts` сохраняется без изменений). Допущение `AS-MAX-01` (`OWNER_ASSUMPTION`) не удовлетворяет слою `D` (`source_type <> 'OWNER_ASSUMPTION'`), поэтому публикация MAX возможна только после живого прогона `Q21` и `D = VERIFIED` в `P07-MAX-LIVE`.

---

## 1. Архитектура модулей (`apps/api/src/channels/max/`)

| Модуль | Назначение |
|---|---|
| `apps/api/src/channels/max/max.types.ts` | Строгие DTO `Update`, `Message`, `Callback`, `InlineKeyboard` (`callback`, `request_contact`, `open_app`, `link`), `ContactAttachment`, `MediaAttachment`, `SendMessageResponse` (`success?: boolean`) |
| `apps/api/src/channels/max/max.int64-json.ts` | Строгий рекурсивно-спускной JSON-ридер без внешних зависимостей (`D107`), декодирующий `\uXXXX` в именах ключей и материализующий целевые ID-поля (`user_id`, `chat_id`, `sender_id`, `recipient_id`, `from_id`, `owner_id`, `id` в объектах субъектов/чатов) как точные десятичные строки |
| `apps/api/src/channels/max/max.codec.ts` | Декодер событий webhook (с точными мс `Update.timestamp`/`message.timestamp`), проверка `X-Max-Bot-Api-Secret` (`timingSafeEqual` → `401`) и извлечение массива вложений `message.body.attachments[]` |
| `apps/api/src/channels/max/max.proof.ts` | Криптографическая верификация `MAX_BOT_CONTACT` (строго мс `message.timestamp`) и `MAX_MINIAPP_CONTACT` (`WebAppData` + `authDate/phone/userId`, строго секунды Unix), `ProofAdmissionService.admitForEvent`, нормализация E.164 |
| `apps/api/src/channels/max/max.http.ts` | Контроллер `POST /channels/max/webhook/:connectionId` + endpoint приёма резервного Mini App контакта `POST /channels/max/miniapp/contact/:connectionId` |
| `apps/api/src/channels/max/max.miniapp-files.ts` | **5 маршрутов** `/api/v1/channels/max/miniapp/files/...` для чтения опубликованных фото `04c` (`JPEG / PNG / WebP` по `Q04c-5`) в шторке `apps/miniapp`: `POST .../bootstrap` (`{ actionToken }` из `#ui=<actionToken>&c=<connectionId>` → `{ requestHandle, files }` без `sourceKind`), `GET .../:fileId/metadata` (без `sourceKind`), `POST .../:fileId/claims`, `GET .../:fileId/claims/:claimId/content`, `POST .../:fileId/claims/:claimId/release` (`{ issueGeneration, reason }` с `keepalive: true`), `Cache-Control: no-store` |
| `apps/api/src/channels/max/max.inbox.ts` | Запись и дедупликация в `foundation.channel_inbox` (`044`), коалесценция пачек медиа `800–1000 мс`, шифрование и немедленная очистка ПД по D55/D60/D106 |
| `apps/api/src/channels/max/max.markdown.ts` | Реэкспорт `renderMaxMarkdown` и `escapeMaxMarkdown` из `apps/api/src/channels/shared/typography.ts` (`P3-1`), форматирование `format: "markdown"` и деградация кнопок `COPY_TEXT` в inline `` `code` `` в тексте карточки (`P3-2`) |
| `apps/api/src/channels/max/max.living-card.ts` | Движок всех 10 экранов `LivingCardScreenKind` (`POST /messages?chat_id=`, `Anchor-Down Reissue` по D110, онбординг `bot_started`, разведённые `А1` и `continueHistoryAs`, `CROSS_CHANNEL_CONSENT` с удержанием `P07ChannelProof` в `IntakeBuilderDraftState` для `А2`, 3-карточный `А2` + Превью по D114, `REQUEST_LIST`, `REQUEST_DETAIL`, 6 полей `Е4` `2×3`, `04a`/`А3`, `05b`, `NUMBER_PROMPT` `D80`, `MAINTENANCE_STUB` на `/channels`, самовосстановление) |
| `apps/api/src/channels/max/max.cdn-downloader.ts` | Безопасный загрузчик `attachments[]` на `node:https.request` + `node:dns/promises`: кастомный `lookup` с привязкой к проверенному IP (защита от SSRF / DNS rebinding), `servername: url.hostname`, `minVersion: 'TLSv1.2'`, запрет `Authorization`, **без переопределения `ca`** (НУЦ Минцифры РФ), `<= 1` HTTPS CDN-редирект, потоковый лимит `10 * 1024 * 1024` Б с `req.destroy()` |
| `apps/api/src/channels/max/max.adapter.ts` | Реализация `Adapter` (`OutboundChannelAdapter` в `apps/api/src/notifications/ports.ts`, `P07Provider = 'MAX'`): **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`** (`route.address = endpoint.subject = user_id`), декодирование `FormattedText` JSON (с plain UTF-8 fallback), двойная проверка `HTTP 2xx && body.success !== false`, раздельные лимиты `30 rps` и `2 msg/s` |
| `apps/api/src/channels/max/max.client.ts` | HTTPS-клиент к `https://platform-api2.max.ru` (`Authorization` header only, TLS 1.2+, без переопределения `ca` под НУЦ Минцифры РФ, `redirect: 'error'`, `POST /messages?chat_id=` для пульта, `POST /messages?user_id=` для outbox, `PUT /messages?message_id=`, `POST /answers?callback_id=`, проверка `res.ok && body.success !== false` на всех трёх методах) |

---

## 2. Строгий JSON-ридер `int64` (`max.int64-json.ts`) и точные единицы времени (`MAX-S1`)

### 2.1. Алгоритм `parseMaxJsonLossless`

Идентификаторы пользователей и чатов MAX — 64-битные целые (`int64`), передаваемые как JSON-числа и способные превышать `Number.MAX_SAFE_INTEGER` (`9007199254740991`). Функция `parseMaxJsonLossless(rawUtf8: string): unknown` реализует собственный рекурсивно-спускной парсер RFC 8259 без внешних зависимостей (`D107`):
1. Ключи JSON-объектов полностью декодируются (включая `\uXXXX` и суррогатные пары) **до** сопоставления с целевыми ID-ключами (исключая обход вида `"\u0075ser_id"`). Дублирующиеся ключи в одном объекте отклоняются ошибкой разбора.
2. Целевые ID-ключи (`user_id`, `chat_id`, `sender_id`, `recipient_id`, `from_id`, `owner_id`, а также `id` внутри объектов `sender`, `recipient`, `user`, `chat`, `from`, `author`) материализуются как точные десятичные строки `^-?(0|[1-9][0-9]*)$` (числа с дробной частью или экспонентой отклоняются как `MALFORMED_INT64_ID`).

### 2.2. Жёсткая фиксация единиц времени (запрет эвристики `> 1e12`)

Во всех модулях `P07-MAX` запрещено угадывать масштаб времени через порог `> 1e12`. Контракт фиксирует точные единицы каждого поля:
- **Bot API Webhook (`Update.timestamp`, `message.timestamp`):** **строго миллисекунды Unix** (`int64` целое в разумном диапазоне эпохи, например `1_577_836_800_000 .. 4_102_444_800_000`) → `new Date(timestampMs).toISOString()`.
- **Mini App (`WebAppData.auth_date`, `contact.authDate`):** **строго секунды Unix** (`/^[1-9][0-9]{9,10}$/`) → `new Date(Number(authDateSec) * 1000).toISOString()`. Передача миллисекунд во вход Mini App отклоняется валидатором `futureSkew` как некорректный формат (`401`/`422`).

---

## 3. Входящий Webhook, унифицированный `dedupe_key` (`044`) и D106 (`MAX-S2`)

### 3.1. HTTP-маршрут `POST /channels/max/webhook/:connectionId`

- **Лимит тела:** `256 KiB` (`262 144` байт; превышение → HTTP `413` до разбора JSON).
- **Аутентификация:** `connectionId` — валидный UUID, активная запись `channel_connections` (`provider = 'MAX'`, `state = 'ACTIVE'`, совпадение `environment`; при `SUSPENDED`/неизвестном подключении — не-повторяемый `403`/`404`, никогда `503`). Заголовок `X-Max-Bot-Api-Secret` сверяется со всеми ревизиями `material.activeWebhookSecrets` через `timingSafeEqualUtf8` (отсутствие/несовпадение → `401` без обращения к БД `channel_inbox`).
- **Ответ:** HTTP `200`, `{ "ok": true }` в пределах `5 с` (платформенный лимит MAX — `30 с`).

### 3.2. Единая таблица ключей дедупликации (`channel_inbox`, `044`)

Для сообщений во всех спецификациях и тестах закреплён **единый** формат `max:msg:${chatId}:${messageId}`:

| `update_type` | `event_kind` | `dedupe_key` (строго единый формат) | `external_event_id` |
|---|---|---|---|
| `message_created` | `CONTACT` (если есть вложение `contact`), иначе `MESSAGE` | `max:msg:${chatId}:${messageId}` | `${messageId}` (`message.body.mid`) |
| `message_callback` | `CALLBACK` | `max:cb:${callbackId}` | `${callbackId}` |
| `bot_started` | `LIFECYCLE` | `max:life:bot_started:${chatId}:${timestampMs}` | `max:life:bot_started:${chatId}:${timestampMs}` |
| `bot_stopped` | `PERMISSION` | `max:life:bot_stopped:${chatId}:${timestampMs}` | `max:life:bot_stopped:${chatId}:${timestampMs}` |
| `dialog_removed` | `PERMISSION` | `max:life:dialog_removed:${chatId}:${timestampMs}` | `max:life:dialog_removed:${chatId}:${timestampMs}` |
| `dialog_cleared` | `LIFECYCLE` (`state = 'IGNORED'`) | `max:life:dialog_cleared:${chatId}:${timestampMs}` | `max:life:dialog_cleared:${chatId}:${timestampMs}` |

*(Примечание по `bot_started`: событие одновременно переводит право связи в `'ALLOWED'` в `channel_endpoint_permissions` и рендерит приветственный онбординг пульта либо при наличии `update.payload` разрешает одиночный токен через `resolveChannelLinkIdByToken` / `resolvePhoneLinkByToken` из `P07-ADAPTER-CORE` и запускает сценарий `А1` / `А3`.)*

**Очистка ПД (D106):** в той же транзакции, где строка `foundation.channel_inbox` переходит в `PROCESSED` или `IGNORED`, выставляется `pii_scrubbed_at = pg_catalog.clock_timestamp()`, а все 11 колонок `proof_*`, 4 колонки `sender_link_*` и 6 колонок `text_*` обнуляются в `NULL` (`channel_inbox_terminal_scrub_check`).

---

## 4. Подтверждение номера, жизненный цикл `CROSS_CHANNEL_CONSENT` (`MAX-01`) и защита `Г3`/`D80` (`MAX-02`)

### 4.1. Иерархия способов подтверждения номера в MAX (`D113`)

1. **Основной способ по умолчанию (1 касание в чате — `MAX_BOT_CONTACT`):**
   - На экране подтверждения телефона (`NUMBER_PROMPT` / вход в `А1`/`А2`/`Б*`) главным действием клавиатуры рендерится нативная кнопка MAX:
     ```ts
     { type: 'request_contact', text: '📱 Подтвердить номер телефона' }
     ```
   - Обработчик `max.proof.ts` принимает вложение `type === 'contact'` в приватном чате (`recipient.chat_type === 'dialog'`), требует непустой `payload.vcf_info` и 64-символьный hex `payload.hash` (обычная пересылка без `hash` → `CHANNEL_PROOF_REQUIRED`), при наличии `payload.max_info` проверяет `payload.max_info.user_id === subject`, проверяет `HMAC-SHA256(accessToken, rawVcfInfo)` **без** модификации `\r\n`/`\n` через `timingSafeEqual`, разворачивает RFC 6350 line folding на копии строки (отклоняя множественные разные `TEL`), нормализует номер в E.164, вычисляет `issuedAt = new Date(message.timestamp).toISOString()` (строго из мс `message.timestamp`) и вызывает `ProofAdmissionService.admitForEvent(client, { connectionId, externalEventId: message.body.mid, issuedAt, receivedAt })`.
2. **Бесшовный резерв/альтернатива через шторку `apps/miniapp` (`MAX_MINIAPP_CONTACT`):**
   - Второй строкой под `request_contact` располагается нейтральная кнопка `open_app` (`«Открыть подтверждение в шторке»`), ведущая на экран подтверждения контакта в `apps/miniapp` *(в Срезе 1 передаётся `sheetUrl` в `web_app` — подлежит живой проверке в `Q21` `MAX-L2` по [`P07-MAX-LIVE-CONTRACT.md §3.3`](P07-MAX-LIVE-CONTRACT.md#L122); если живой MAX Bot API требует в `open_app.web_app` имя/ссылку бота по `dev.max.ru`, кнопка до закрытия `AS-MAX-01` переводится на `botUsername`/`botContactId` + `payload: 'req_c_<connectionId>'` → `initData.start_param` при зарегистрированном `${miniAppOrigin}/max/app`)*. Шторка вызывает `window.WebApp.requestContact()`, отправляет ответ на `POST /channels/max/miniapp/contact/:connectionId` и при успехе автоматически закрывается (`window.WebApp.close()`), а пульт в чате обновляется на следующий шаг.
   - `MiniAppContactIntakePort.verifyAndNormalizeContact` проверяет:
     - **Шаг 1 (`WebAppData`):** отсутствие дублирующихся ключей query-строки `initData`, `auth_date` строго в секундах Unix (`/^[1-9][0-9]{9,10}$/`, проверка `maxAge` и `futureSkew`), `secretKey = HMAC-SHA256("WebAppData", material.accessToken)`, `timingSafeEqual` по `hash`, извлечение `trustedUserId` из `user` через `parseMaxJsonLossless` и сверка `trustedUserId === expectedSubject` (если передан контекст сессии).
     - **Шаг 2 (`contact`):** при `error === 'user_refused_provide_phone_number'` возвращает `{ kind: 'REFUSED', subject }` (пульт мягко остаётся на экране меню без ошибки); при наличии `contact` проверяет `contact.authDate` строго в секундах Unix (`/^[1-9][0-9]{9,10}$/`, `maxAge`/`futureSkew`), `phoneDigits = contact.phone.replace(/^\+/, '')`, каноническую строку `authDate=<authDate>\nphone=<phoneDigits>\nuserId=<trustedUserId>`, `HMAC-SHA256(secretKey, checkString)` через `timingSafeEqual`, затем в контроллере вызывает `ProofAdmissionService.admitForEvent` с `issuedAt = new Date(Number(contact.authDate) * 1000).toISOString()` и `externalEventId = 'max-miniapp:' + connectionId + ':' + subject + ':' + contact.authDate + ':' + sha256Hex(rawBody).slice(0, 16)`.

### 4.2. Полный жизненный цикл `CROSS_CHANNEL_CONSENT`, разделение `А1` / `continueHistoryAs` и удержание `P07ChannelProof` для `А2` (`MAX-01`, `MAX-P0-2..3`, `MAX-P1-3`)

При наивной реализации возникали три ловушки:
1. **`D106`, `NEW_HISTORY` и потребность `А2` в `P07ChannelProof`:** `D106` затирает `proof_*` в `channel_inbox` сразу по окончании транзакции сообщения с контактом, тогда как `changeCrossChannelConsentAs({ action: 'GIVEN' })`, `openClientIntakeDraft` (`04c`) и финальный `applyChannelSubmit` (`А2`) требуют предъявить полный `P07ChannelProof` с E.164 `number`. Более того, при создании новой идентичности (`NEW_HISTORY`) как `binding.bound_at`, так и `period.valid_from` (`clock_timestamp()`) штампуются в PostgreSQL на несколько миллисекунд **позже** платформенного `proof.issuedAt`, поэтому наивная проверка `proof.issuedAt >= period.valid_from` давала ложный `409 CHANNEL_PROOF_STALE`.
2. **Порядок `04c` и `successorOf`:** если сначала открыть `openClientIntakeDraft` (`04c`) и загрузить фото, а затем пройти `CROSS_CHANNEL_CONSENT`, то `successorOf` (`number-change.ts:172`) вызовет `revokeOpenIntakeDrafts(client, binding.id)` и уничтожит черновик с фотографиями.
3. **Асинхронная природа `А1` (`claimChannelLink`):** `claimChannelLink` не создаёт `endpoint_bindings` сразу — он лишь сохраняет кандидат-доказательство для исходной веб `F`-сессии, а сама привязка создаётся позже в браузере вызовом `confirmChannelLink`, который **потребляет** этот `proof`.

Контракт `1.4` полностью устраняет все три проблемы следующим детерминированным протоколом:

1. **Строгое разделение потоков `А1` (`claimChannelLink`) и `continueHistoryAs` (`MAX-P1-3`):**
   - **Поток `А1` (`claimChannelLink`):** при получении одиночного токена в `bot_started.payload` (или текстовой команды связки) адаптер разрешает `{ linkId, token }` через `resolveChannelLinkIdByToken` из `P07-ADAPTER-CORE` (аналогично для телефонной заявки `А3` используется `resolvePhoneLinkByToken`) и после подтверждения контакта вызывает `claimChannelLink`. Поскольку `endpoint_bindings` ещё не создана, **`CROSS_CHANNEL_CONSENT` сразу после `claimChannelLink` НЕ вызывается** и `pendingProof` для него не сохраняется — пульт просит завершить подтверждение на открытой вкладке сайта (`F`-сессия). Когда `confirmChannelLink` в браузере создаст привязку MAX в режиме `'CONSENT_REQUIRED'` (потребив кандидат-`proof`), при **первом последующем обращении** клиента в MAX (если `!config.forceLocalOnly`) пульт предложит экран `CROSS_CHANNEL_CONSENT`: для `'DECLINED'` переход в `'LOCAL_ONLY'` выполняется сразу без контакта, а для `'GIVEN'` запрашивается свежий 1-тап `request_contact` (или `MAX_MINIAPP_CONTACT`).
   - **Поток `А2` / `Б*` (`continueHistoryAs`):** при приходе `MAX_BOT_CONTACT` или `MAX_MINIAPP_CONTACT` адаптер сразу выполняет `continueHistoryAs` и получает активную привязку `binding`.
2. **Немедленный scrub `channel_inbox` (`D106`) и зашифрованное состояние `channel_intake_builder_states`:**
   - В `foundation.channel_inbox` все `proof_*`, `sender_link_*`, `text_*` **немедленно затираются в `NULL`** в той же транзакции обработки события контакта (`D106` соблюдается без исключений).
   - Если `binding.cross_channel_mode === 'CONSENT_REQUIRED'` и `!config.forceLocalOnly`, адаптер сохраняет в `foundation.channel_intake_builder_states` (`step_code = 'AWAIT_CROSS_CONSENT'`, `expires_at = LEAST(now + 15m, proof.admission.validUntil)`) зашифрованный через `ChannelInlineCipher` (`aad_context = 'p07/channel-builder/v1:' + connectionId + ':' + subject`) объект `{ pendingProof, nextIntent }` и рендерит экран `CROSS_CHANNEL_CONSENT`.
   - Если `config.forceLocalOnly === true` и `binding.cross_channel_mode === 'CONSENT_REQUIRED'`, адаптер сразу в этом же шаге вызывает `changeCrossChannelConsentAs(..., { action: 'DECLINED', context, expectedBindingVersion: binding.version, evidenceRef, key })` (`CONSENT_REQUIRED -> LOCAL_ONLY`) без показа экрана `CROSS_CHANNEL_CONSENT` (при этом если `nextIntent` ведёт в `А2`, зашифрованный `P07ChannelProof` сохраняется в `IntakeBuilderDraftState` для `04c` и `applyChannelSubmit`).
   - Если `binding.cross_channel_mode` уже равен `'LOCAL_ONLY'` (включая `ISOLATED`-привязку из `createIsolation`) или `'ALLOWED'` (повторный вход `Б1`), экран `CROSS_CHANNEL_CONSENT` пропускается.
3. **Строгий барьер до `openClientIntakeDraft` (`04c`):** пока `binding.cross_channel_mode === 'CONSENT_REQUIRED'`, адаптер **никогда** не вызывает `openClientIntakeDraft` (`04c`) и не принимает фотографии `А2`. Переход `CONSENT_REQUIRED -> ALLOWED` или `CONSENT_REQUIRED -> LOCAL_ONLY` (`successorOf` `B1 -> B2`) гарантированно завершается **до** создания черновика `04c` на финальной `ACTIVE`-привязке `B2`.
4. **Обработка ответа на `CROSS_CHANNEL_CONSENT`, дельта `number-change.ts` (`MAX-P0-2`) и удержание/очистка `P07ChannelProof` (`MAX-P0-3`):**
   - При нажатии **«✅ Разрешить общую историю»** (`action: 'GIVEN'`): адаптер вызывает `changeCrossChannelConsentAs` (`{ action: 'GIVEN', claim: { context, proof }, documentVersionId, expectedBindingVersion, evidenceRef, key }`). Дельта `number-change.ts` (из `P07-ADAPTER-CORE`) при `binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'` (вместо некорректного на `NEW_HISTORY` сравнения `proof.issuedAt >= period.valid_from`) проверяет:
     1) активный допуск доказательства (`proof.admission.fresh === true` и `validUntil > now`);
     2) совпадение `(connection_id, endpoint_id, payload_sha256, number_digest)` с активным `period` / `isolation`;
     3) непотреблённый статус доказательства как в `foundation.number_action_proof_uses`, так и в `foundation.channel_proof_consumptions`;
     4) отсутствие более позднего закрытого периода (`NOT EXISTS (... valid_to IS NOT NULL AND valid_to > $proof_issued_at)`).
     Если доказательство отсутствует (например, первый вход после `А1`) или успело истечь (`CHANNEL_PROOF_STALE`), пульт спокойно запрашивает свежий номер в 1 касание (`request_contact`).
   - При нажатии **«Оставить только в MAX»** (`action: 'DECLINED'`): вызывается `changeCrossChannelConsentAs` (`{ action: 'DECLINED', context, expectedBindingVersion, evidenceRef, key }`), переводящий привязку в `'LOCAL_ONLY'` без требования `legal_documents` (`CROSS_CHANNEL_IDENTITY`) и без `consent_records`, записывающий **`changeRow.id` в `foundation.identity_command_results.result_id`** (для детерминированного идемпотентного повтора) и сохраняющий `p07_is_isolated_binding_lineage` + 6 запросов `isolated_binding_id`.
   - **Дифференцированный жизненный цикл `P07ChannelProof` после `CROSS_CHANNEL_CONSENT` (`MAX-P0-3`):**
     - если `nextIntent` **не** ведёт в конструктор `А2` (например, `MAIN_MENU` или `HISTORY` / `REQUEST_LIST`), строка `foundation.channel_intake_builder_states` **немедленно затирается** вызовом `foundation.channel_intake_builder_scrub_or_delete(..., 'SCRUB')`;
     - если `nextIntent` открывает конструктор **`А2`** (`INTAKE_BUILDER`), зашифрованный `P07ChannelProof` (включая E.164 `number`) **удерживается внутри `IntakeBuilderDraftState`** (под `ChannelInlineCipher` и `expires_at = LEAST(now + 15m, proof.admission.validUntil)`), так как и `openClientIntakeDraft` (`04c`), и финальный `applyChannelSubmit` требуют полный `P07ChannelProof`, после чего состояние **немедленно затирается** через `foundation.channel_intake_builder_scrub_or_delete(..., 'SCRUB')` при выполнении `applyChannelSubmit`, отмене конструктора или истечении TTL (при истечении `validUntil` до отправки пульт запрашивает обновление контакта в 1 тап).

### 4.3. Доменная защита от `Г3` и закрытие лазейки через вопрос `D80` (`MAX-02`, `MAX-P1-2`)

В MAX пользователь физически не может сменить телефон внутри существующего аккаунта. Чтобы исключить как прямой вызов смены номера, так и обратную перезапись нового номера старым через вопрос актуальности `D80` (`apps/api/src/notifications/number-prompts.ts`), действуют два согласованных с `P07-ADAPTER-CONTRACT` барьера:
1. В `apps/api/src/requests/identity/number-change.ts` функция `replaceNumber` при `connection.provider === 'MAX'` немедленно возвращает отказ **`deny('IDENTITY_CONFLICT')`** (`409`).
2. В `apps/api/src/notifications/number-prompts.ts` функция `confirmNumberPrompt` при совпадении номера с текущим открытым периодом штатно переводит промпт в `'CONFIRMED'`. Если же при `input.context.provider === 'MAX'` присланный контакт содержит **другой** (старый) номер (`DIFFERENT_NUMBER`), `confirmNumberPrompt` переводит `endpoint_number_prompts.state` в `'DISMISSED'` с аудитом `P07_NUMBER_PROMPT_DISMISSED` (`reason: 'DIFFERENT_NUMBER'`) и возвращает **`{ promptId, state: 'DISMISSED', replaced: false, replayed: boolean, maxNewProfileHint: true }`** **без вызова `replaceNumberWithPool`**!
3. Получив `replaced: false` и `maxNewProfileHint: true` на `NUMBER_PROMPT`, `max.living-card.ts` показывает вежливую карточку-разъяснение:
   *«В этом профиле MAX закреплён прежний номер телефона. Чтобы работать с заявками по новому номеру, просто напишите нашему боту со своего нового аккаунта MAX — история подключится безопасно.»*

---

## 5. UX-стандарт «Спокойный премиум-сервис» (`D110–D114`) и все 10 экранов в MAX

### 5.1. Форматирование `format: "markdown"`, реэкспорт `typography.ts`, `COPY_TEXT` и цветовая дисциплина (`D111`, `P3-1..2`)

1. Все сообщения `Single Living Card` и сервисные карточки отправляются/редактируются с `format: 'markdown'` и `disable_link_preview: true`.
2. **Единый реэкспорт `escapeMaxMarkdown` и `renderMaxMarkdown` (`max.markdown.ts`, `P3-1`):** модуль `max.markdown.ts` реэкспортирует канонические функции `renderMaxMarkdown` и `escapeMaxMarkdown` из `apps/api/src/channels/shared/typography.ts` (без дублирования реализации). Любая строка от клиента, сотрудника или из внешних метаданных (улица, дом, комментарий, модель, имя, текст сообщения `05b`, название файла) проходит через `escapeMaxMarkdown`, экранирующую спецсимволы Markdown (`\`, `*`, `_`, `` ` ``, `~`, `[`, `]`, `(`, `)`, `>`) обратным слэшем, исключая поломку разметки и инъекцию ссылок `[текст](url)`.
3. **Компактность и тон:** уважительное обращение на «вы», не более `8–10` смысловых строк на один экран, чистая структура с умеренными маркерами (`🟢`, `🟡`, `📎`, `⚡`, `🌆`, `🌙`).
4. **Строгая дисциплина `intent` в 2D `inline_keyboard`:**
   - **не более одной яркой акцентной кнопки `intent: 'positive'`** на весь экран (главное действие шага);
   - все навигационные, переключающие и второстепенные кнопки используют спокойный `intent: 'default'`;
   - красный `intent: 'negative'` разрешён **только** на шаге финального подтверждения отмены/отзыва/удаления (на экране `CROSS_CHANNEL_CONSENT` кнопка «Оставить только в MAX» оформляется спокойным `intent: 'default'`, чтобы не давить на клиента и не путать с ошибкой).
5. **Кнопки клавиатуры MAX (`max.types.ts`) и деградация `COPY_TEXT` (`P3-2`):**
   ```ts
   export type MaxButtonIntent = 'positive' | 'negative' | 'default';

   export type MaxInlineButton =
     | { readonly type: 'callback'; readonly text: string; readonly payload: string; readonly intent?: MaxButtonIntent }
     | { readonly type: 'request_contact'; readonly text: string }
     | { readonly type: 'open_app'; readonly text: string; readonly web_app?: string; readonly contact_id?: number; readonly payload?: string }
     | { readonly type: 'link'; readonly text: string; readonly url: string };
   ```
   *(Примечание: `LivingCardButton` `OPEN_LINK` маппится в `{ type: 'link', text: label, url }`; `MINI_APP_FILES` в Срезе 1 рендерится как `{ type: 'open_app', text: label, web_app: sheetUrl }` с **обязательным живым подтверждением в `Q21` `MAX-L2`/`MAX-L4`** ([`P07-MAX-LIVE-CONTRACT.md §3.3`](P07-MAX-LIVE-CONTRACT.md#L122)): поскольку официальный MAX Bot API (`dev.max.ru/docs-api/methods/POST/messages/`) документирует `open_app.web_app` как имя/ссылку бота, при отказе URL в `web_app` на живом стенде все 4 точки `MINI_APP_FILES` (`max.markdown.ts:135-140`, `max.living-card.ts:333,367,1110,1172`) до закрытия `AS-MAX-01` переводятся на `botUsername`/`botContactId` + `payload` (`req_c_<uuid>` / `ui_<token>_c_<uuid>`) при зарегистрированном `${miniAppOrigin}/max/app`; полноформатный хаб `MINI_APP_HUB` в [`P07-MINIAPP-UI-CONTRACT.md §1`](P07-MINIAPP-UI-CONTRACT.md#1-расширение-livingcardbutton-стартовые-параметры-вк-hash--max-open_apppayload--start_param-и-чаты) изначально использует `web_app`/`contact_id` бота + `payload` (`[A-Za-z0-9_-]`, `<= 78` симв.) и лимит **`<= 3` кнопок в ряду со спецкнопками** (`open_app`/`link`/`request_contact`/`request_geo_location`). Так как в MAX нет нативной кнопки копирования в буфер (`supportsCopyButton: false`), кнопка `COPY_TEXT` деградирует в моноширинный фрагмент `` `copyText` `` в тексте самой карточки для копирования в 1 касание без генерации неподдерживаемой кнопки в `inline_keyboard`.)*

### 5.2. Точная адресация HTTP-вызовов, `Anchor-Down Reissue` (`D110`) и самовосстановление

1. **Точные маршруты MAX Bot API (`max.client.ts`, `MAX-P0-1`, `P3-3`):**
   - Отправка карточки пульта в диалог при ответе на webhook (`max.living-card.ts`): **`POST /messages?chat_id=${encodeURIComponent(chatAddress)}&disable_link_preview=true`** (тело `{ text, format: 'markdown', notify?: boolean, attachments?: [{ type: 'inline_keyboard', payload: { buttons } }] }`). Ответ возвращает `message.body.mid`, сохраняемый в `channel_living_cards.platform_msg_id`.
   - Исходящая отправка уведомлений outbox (`max.adapter.ts`, `OutboundChannelAdapter.send`): **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`**, поскольку `notifications/handler.ts:386` передаёт `route.address = endpoint.subject = user_id` (который в MAX отличается от `chat_id` приватного диалога).
   - Редактирование активного пульта на месте: **`PUT /messages?message_id=${encodeURIComponent(mid)}`** (тело `{ text, format: 'markdown', attachments: [{ type: 'inline_keyboard', payload: { buttons } }] }`). Если API вернул HTTP `404` или код удалённого/недоступного сообщения (`message.not.found` / `attachment.not.ready`), адаптер автоматически перевыпускает карточку вызовом `POST /messages?chat_id=${encodeURIComponent(chatAddress)}&disable_link_preview=true` и обновляет `platform_msg_id`.
   - Ответ на нажатие кнопки: **`POST /answers?callback_id=${encodeURIComponent(callbackId)}`** с `{ notification: toastText }` (целевой отклик `<= 400 мс`).
   - На **всех трёх** методах (`POST /messages`, `PUT /messages`, `POST /answers`) обязательно проверяется условие **`res.ok && body.success !== false`** (`P3-3`).
2. **`Anchor-Down Reissue` и коалесценция альбомов (`D110`):**
   - На `message_callback` (клик кнопки) карточка обновляется строго на месте (`EDIT` через `PUT /messages?message_id=<mid>`).
   - На `message_created` от клиента (ввод улицы/модели/поиска текстом, отправка `request_contact` или прикрепление вложений) сообщение клиента оказывается внизу чата под старой карточкой. Адаптер выполняет `REISSUE_WITH_CLEANUP`: снимает клавиатуру со старого сообщения (`PUT /messages?message_id=<oldMid>` с тем же текстом и `attachments: []`, игнорируя `404`) и выпускает обновлённый пульт внизу через `POST /messages?chat_id=<chatId>` с **`notify: false`** (без повторного звукового сигнала).
   - При отправке клиентом серии фотографий (альбома) `max.inbox.ts` использует окно коалесценции **`800–1000 мс`** (по `(connection_id, chat_address)`), скачивая и прикрепляя все фото серии в `04c` и выполняя перевыпуск пульта внизу **один раз** с общим тостом/статусом `«📎 Добавлено фото: N»`.
3. **Самовосстановление на устаревших кнопках (`D111`):** при клике по старой карточке, истёкшему токену `channel_ui_actions` или расхождению `expectedVersion` клиенту никогда не показываются коды `409`/`412` — возвращается мягкий тост `POST /answers` (`«Экран обновлён до актуального состояния»`) и рендерится текущее состояние пульта.

### 5.3. Спецификация всех 10 экранов `LivingCardScreenKind` в MAX

1. **`MAIN_MENU` (включая онбординг `bot_started` и входы `А1` / `А3` из `bot_started.payload`):**
   - При `bot_started` без `payload` (или по команде `/start`): тёплое приветствие FixLevelUp (4–5 строк) с главной кнопкой `positive` `«🛠 Оформить заявку»`, кнопками `default` `«📋 Мои заявки»`, `«📞 Заказать звонок»`, `«ℹ️ Помощь»`.
   - При `bot_started` с `payload = "link_<token>"` (сценарий `А1` привязки заявки с сайта, разрешение `{ linkId, token }` через `resolveChannelLinkIdByToken`): экран объясняет привязку заявки и предлагает в 1 касание нажать `📱 Подтвердить номер телефона` (`request_contact`) + резерв `open_app`, после чего вызывает `claimChannelLink`. Завершение привязки подтверждается в исходной веб `F`-сессии (`confirmChannelLink`, потребляющей кандидат-`proof`), а экран `CROSS_CHANNEL_CONSENT` предлагается уже после веб-подтверждения при первом обращении в MAX со свежим 1-тап `request_contact` (§4.2). При `payload = "phone_<token>"` (сценарий `А3`) токен разрешается через `resolvePhoneLinkByToken`.
2. **`CROSS_CHANNEL_CONSENT` (`D19`/`D24`):**
   - Заголовок: `**Общая история заявок FixLevelUp**`.
   - Спокойное пояснение текста `CROSS_CHANNEL_IDENTITY`: разрешить ли связать этот профиль MAX с вашими заявками на сайте и в других мессенджерах по подтверждённому номеру телефона, либо оставить историю локальной только внутри MAX (отказ не мешает оформить заявку).
   - Кнопки: `[positive] «✅ Разрешить общую историю»`, `[default] «Оставить только в MAX»`.
3. **`INTAKE_BUILDER` — 3-карточный конструктор заявки `А2` + Превью (`D114`, `TG-P1-4`):**
   Конструктор работает в контуре одного города (**`SINGLE_CITY`**): в `P07ChannelForm` **нет** полей `cityId` и `name`, а отображаемое имя клиента передаётся строго через **`P07ChannelContext.displayName`**. На каждом из 3 шагов дополнительные поля спрятаны под кнопкой `default` **`«➕ Добавить детали (по желанию)»`**:
   - **Карточка 1 — Техника (`Шаг 1 из 3`):**
     - *Обязательно:* выбор категории техники (`categoryId` топ-кнопками) и бренда (`brandId`: популярные бренды кнопками + **живой поиск** — клиент может написать первые буквы бренда в чат, например `Bos`, и пульт перевыпустится внизу с найденными кнопками + кнопка `«Другой бренд»`).
     - *Свёрнуто по желанию:* модель (`modelText`) и примерный возраст техники (`approximateAge`).
   - **Карточка 2 — Поломка (`Шаг 2 из 3`):**
     - *Обязательно:* множественный выбор частых симптомов (`faultIds` с отметкой `☑️` на выбранных кнопках + **живой поиск** симптомов по вводу слов в чат + кнопка `«✍️ Описать своими словами»` `otherDescription`) и одна кнопка `positive` `«Далее → Адрес и время»`.
     - *Свёрнуто по желанию:* прикрепление **фотографий** поломки `JPEG / PNG / WebP` до `10 МБ` (`04c` `openClientIntakeDraft` открывается лениво строго после прохождения `CROSS_CHANNEL_CONSENT` с использованием зашифрованного `P07ChannelProof` из `IntakeBuilderDraftState`; по `037` DDL и `Q04c-5` PDF при санитизации отклоняется в `REJECTED`, поэтому UI приглашает прикреплять только фото), код ошибки на дисплее (`errorCode`) и комментарий (`description`).
   - **Карточка 3 — Адрес и визит (`Шаг 3 из 3`):**
     - *Обязательно:* ввод улицы и дома (`street`, `building`) и выбор удобного времени (`preferredWindows` — интервалы ISO-8601 UTC `.000Z` длительностью **`<= 8 ч`**): ряд кнопок дня (`⚡ Как можно скорее`, `Сегодня`, `Завтра`, `📅 Другая дата`) + ряд городских интервалов (`Утро`, `День`, `🌆 Вечер`, `🌙 Ночь`) с **мгновенной подписью размера доплаты** прямо на карточке при выборе экспресс-, вечернего или ночного слота; кнопка `positive` `«Проверить заявку →»`.
     - *Свёрнуто по желанию:* опциональный район внутри `SINGLE_CITY` (`districtId`), `apartment`, `entrance`, `floor`, `intercom`, `accessNotes`, отображаемое имя для `P07ChannelContext.displayName` (вне `P07ChannelForm`) и тумблер `🔕 Не звонить (связь в чате)` (`noCall`).
   - **Карточка 4 — Превью и отправка (`Проверка заявки`):**
     - Чистая сводка 3 шагов (с экранированием через `escapeMaxMarkdown`), активные тарифные плашки (**`⚡ ЭКСПРЕСС`**, **`🌆 ВЕЧЕР`**, **`🌙 НОЧЬ`**, где `ЭКСПРЕСС` определяется также по порогу `expressThresholdMinutes` города) и расчётный ориентир стоимости **«Ориентир по прайсу: от … до … ₽»** (за базу берётся вилка `minMinor..maxMinor` **самой дорогой** из выбранных поломок `fault_id` в каталоге города по `D114`, либо базовый диапазон категории при текстовом описании, с начислением надбавки слота на обе границы).
     - Быстрые кнопки `default` редактирования в 1 тап (`«✏️ Техника»`, `«✏️ Поломка»`, `«✏️ Адрес/время»`), согласие `REQUEST_PROCESSING` и единственная кнопка `positive` **`«✅ Отправить заявку»`** (`applyChannelSubmit` передаёт удерживаемый `P07ChannelProof` из `IntakeBuilderDraftState`, после чего состояние немедленно очищается через `channel_intake_builder_scrub_or_delete(..., 'SCRUB')` — как и при отмене или истечении TTL — и открывается карточка созданной заявки с публичным номером).
4. **`REQUEST_LIST` («Мои заявки»):**
   - Компактный список с пагинацией по **3–4 заявки на экран** (`🟢 В работе`, `🟡 Ожидает согласования`, публичный номер, техника, краткая дата), кнопки выбора заявки и ряд пагинации `«← Назад» / «Вперёд →»` + `«← В меню»`.
5. **`REQUEST_DETAIL` («Карточка заявки»):**
   - Переключение вкладок внутри одного сообщения: **`[Обзор]` / `[Подробности]`** (чтобы экран никогда не превышал 8–10 строк).
   - На вкладке «Обзор»: номер заявки, человекочитаемый клиентский статус, техника и ближайшее окно визита; если у заявки есть опубликованные фотографии (`F` или `C` ветви), рендерится кнопка `open_app` **`«📎 Фотографии заявки (N)»`** (открывающая шторку `apps/miniapp` через `#ui=<actionToken>&c=<connectionId>` либо `payload: 'ui_<actionToken>_c_<connectionId>'` → `initData.start_param` по итогам `Q21` `MAX-L4` поверх `max.miniapp-files.ts`); кнопки `«💬 Написать по заявке»` (`05b`), `«👥 Доступ и группа»` (`04a`/`Е4`).
   - В подразделе **видимости `Е4`** (для владельца заявки): ровно 6 канонических полей `VisibilitySettings` раскладываются в сетку **`2 столбца × 3 ряда`**: **`addressVisible` (`☑️ Адрес`), `contactsVisible` (`☑️ Контакты`), `filesVisible` (`☑️ Фото и файлы`), `messagesVisible` (`☑️ Переписка`), `manageAllowed` (`☑️ Управление заявкой`), `notifyOthers` (`☑️ Уведомления участникам`)** + нижний ряд возврата `«← К заявке»`.
   - В подразделе **группы `04a`**: выпуск/отзыв приглашения (код приглашения рендерится моноширинным `` `code` `` по правилу деградации `COPY_TEXT`), просмотр участников и исключение участника (с отдельным экраном подтверждения, где и только где появляется красная кнопка `intent: 'negative'` `«Удалить из группы»`) или выход из группы для гостя, плюс привязка телефонной заявки `А3` (`resolvePhoneLinkByToken`).
6. **`INQUIRY_FORM` (переписка `05b` и обратный звонок):**
   - Режим ответа/вопроса по заявке (`P07-05b` клиентское сообщение мастеру/диспетчеру) и режим быстрого заказа обратного звонка / общего обращения (с вводом комментария текстом в чат и перевыпуском пульта внизу через `Anchor-Down Reissue`).
7. **`NUMBER_PROMPT` (проверка актуальности номера `D80`):**
   - Вежливый вопрос по маскированному номеру `****67` с нативной кнопкой `📱 Подтвердить номер телефона` (`request_contact`), резервом `open_app` и кнопкой `default` `«Напомнить позже»` (`dismissNumberPrompt`), а при ответе старым номером профиля MAX после `Г3` (`maxNewProfileHint: true`) — дружелюбное пояснение без вызова `replaceNumberWithPool` (§4.3).
8. **`MAINTENANCE_STUB` (`Ж2` — режим технического обслуживания):**
   - Заголовок `**FixLevelUp · Техническое обслуживание**`, спокойное уведомление, что бот в MAX временно обновляется, и кнопка типа `link` (`OPEN_LINK` в `LivingCardButton`) **`«🌐 Выбрать удобный способ связи»`** на человекочитаемую страницу сайта **`${webPublicOrigin}/channels`** (`D112`, никогда не на сырой JSON API!) + кнопка `default` `«🔄 Проверить доступность»`.
9. **`HELP` («Помощь и частые вопросы»):**
   - Краткая памятка (как оформить заявку за минуту, как безопасно смотреть фотографии заявки в шторке, как управлять доступом близких к заявке), ссылка `link` на `${webPublicOrigin}/channels` и кнопка возврата `positive` `«← В главное меню»`.
10. **`D105_NOTICE`:**
    - Входит в общий `LivingCardScreenKind` (`P07-ADAPTER-CORE`) для полноты типизации рендерера, в MAX не активируется (так как `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT` штатно поддерживаются).

---

## 6. Защищённые фотографии `04c` (`Q04c-5`), безопасный CDN-загрузчик (`MAX-04`) и 5 маршрутов `max.miniapp-files.ts` (`MAX-03`)

### 6.1. Безопасное скачивание массива вложений `attachments[]` с CDN MAX (`max.cdn-downloader.ts`, `MAX-04`, `MAX-P1-1`, `MAX-P2-4`)

В MAX пользователь может прикрепить к одному сообщению несколько вложений (`message.body.attachments[]`, элементы с `type === 'image' | 'file'` и `payload.url`). Поскольку стандартный `fetch` не позволяет безопасно зафиксировать результат DNS-разрешения без внутренних API `undici`, загрузчик `max.cdn-downloader.ts` реализуется строго на встроенных модулях Node.js 24 **`node:https.request` + `node:dns/promises`** и соблюдает пять правил:

1. **Категорический запрет передачи `Authorization`:** при обращении к `payload.url` (и при редиректе) заголовок `Authorization` (токен бота `accessToken`) и любые `Cookie` **никогда не передаются** — иначе токен бота утечёт на внешний CDN/прокси.
2. **Строгий HTTPS + Allowlist CDN-доменов + Pinned DNS `lookup` против SSRF и сохранение НУЦ Минцифры РФ:**
   - допускается исключительно схема `https:` на стандартном порту `443` (`minVersion: 'TLSv1.2'`), без `username`/`password` в URL;
   - `url.hostname` обязан входить в явный allowlist официальных CDN-доменов MAX (`allowedCdnHostSuffixes` в конфиге адаптера; произвольные внешние домены немедленно отвергаются до DNS-запроса);
   - выполняется разрешение через `node:dns/promises` (`lookup(url.hostname, { all: true, verbatim: true })`) с проверкой **всех** полученных IPv4/IPv6 адресов: немедленно блокируются loopback (`127.0.0.0/8`, `::1`), приватные сети (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`), link-local и облачные metadata-адреса (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), multicast/unspecified (`0.0.0.0/8`, `224.0.0.0/4`, `::`);
   - вызов `node:https.request` выполняется с **кастомным `lookup`, жёстко возвращающим уже проверенный IP** (исключая TOCTOU DNS rebinding), явным `servername: url.hostname` для SNI/проверки сертификата и `minVersion: 'TLSv1.2'`;
   - **опция `ca` в `https.request` категорически НЕ переопределяется (`MAX-P2-4`)**, чтобы гарантированно сохранялось системное/процессное доверие Node.js 24 к сертификатам **НУЦ Минцифры РФ** (`NODE_EXTRA_CA_CERTS` / `--use-system-ca`).
3. **Не более 1 контролируемого HTTPS CDN-редиректа:**
   - при получении статуса `301 | 302 | 303 | 307 | 308` с заголовком `Location` сокет текущего ответа закрывается, загрузчик разбирает целевой URL, **повторно прогоняет полную проверку п. 2** (`https:`, порт `443`, allowlist CDN-доменов MAX, повторное `dns/promises` разрешение и pinned `lookup`) и выполняет не более одного перехода без `Authorization`; второй редирект или выход за пределы allowlist немедленно прерывает скачивание (`channel_file_download_failed` в `SafeLogger` без логирования URL с подписью).
4. **Потоковый обрыв `> 10 * 1024 * 1024` байт через `req.destroy()`:**
   - предварительно проверяется `Content-Length` (если `> 10 * 1024 * 1024` байт — немедленный `req.destroy()` до чтения тела);
   - чанки ответа читаются потоково с таймером `timeoutMs` и счётчиком байт; при превышении **`10 * 1024 * 1024` байт (10 МиБ)** запрос немедленно уничтожается вызовом **`req.destroy()`**, буфер отбрасывается, а клиент получает подсказку `«Файл превышает 10 МБ — пожалуйста, отправьте фотографию меньшего размера»`.
5. **Правило `037` DDL и `Q04c-5` (публикуются только фото `JPEG / PNG / WebP`, `MAX-P1-4`):**
   - прошедшие лимит байты передаются в карантин и санитизацию `04c` (`createClientFileIntent` → `uploadClientFileAttempt` → `processAndPublishClientFile` в `apps/api/src/files/client-files/lifecycle.ts`);
   - по `037` DDL и `Q04c-5` статус `PUBLISHED` и доступ на чтение получают **только** санитизированные фотографии `JPEG / PNG / WebP` (`image/jpeg`, `image/png`, `image/webp`); присланный PDF (`application/pdf`) штатно переводится санитизатором в `REJECTED` с вежливым уведомлением на карточке.

### 6.2. Серверный модуль `max.miniapp-files.ts` (5 маршрутов) и интеграция с `apps/miniapp` (`MAX-03`, `MAX-P1-5`, `MAX-P2-2`, `D113`)

Просмотр опубликованных фотографий заявки (`JPEG / PNG / WebP` по `Q04c-5`) выполняется **только** через встроенную веб-шторку `apps/miniapp` по кнопке `open_app` (`#ui=<actionToken>&c=<connectionId>` во фрагменте URL либо `payload: 'ui_<actionToken>_c_<connectionId>'` → `initData.start_param` при зарегистрированном `${miniAppOrigin}/max/app` по итогам живой проверки `Q21` `MAX-L4`, без передачи в query string и `Referer`), чтобы при отзыве согласия или удалении участника из группы в чате MAX не оставались неудаляемые копии файлов (`D104`, `D113`).

Модуль `apps/api/src/channels/max/max.miniapp-files.ts` размещается в границе MAX-адаптера (отдельно от `ClientHistoryController`) и реализует **5 маршрутов** с префиксом `/api/v1/channels/max/miniapp/files` поверх `apps/api/src/files/client-files/access.ts`:

| Метод и маршрут | Делегирование / действие | Назначение |
|---|---|---|
| `POST /api/v1/channels/max/miniapp/files/bootstrap` | Валидация `actionToken` (`action_kind = 'OPEN_FILES_SHEET'`, `target_ref = requestId` из `channel_ui_actions`) + `authorizeClientRead` + `sealClientHandle(..., { purpose: 'CARD_READ' })` + `listVisibleClientFilesForCard` | Первичная инициализация шторки по `{ actionToken }` → возврат **`{ requestHandle, files: readonly { id, mime, bytes }[] }`** (**поле `sourceKind` не отдаётся**) |
| `GET /api/v1/channels/max/miniapp/files/:fileId/metadata` | `authorizeClientFileMetadata(pool, ports, { context, requestHandle, fileId })` | Проверка прав и возврат **`{ id, mime, bytes }`** (**поле `sourceKind` удаляется**) |
| `POST /api/v1/channels/max/miniapp/files/:fileId/claims` | `claimClientFileRead(pool, ports, { context, requestHandle, fileId })` | Выдача краткоживущего гранта чтения (`claimId`, `claimSecret`, `issueGeneration`, `expiresAt`) с квотой конкурентных потоков |
| `GET /api/v1/channels/max/miniapp/files/:fileId/claims/:claimId/content` | `admitClientFileRead(pool, ports, { context, requestHandle, fileId, claimId, claimSecret })` | Повторная проверка эпох/согласий/членства и отдача расшифрованных санитизированных байтов фото (`Content-Type: image/jpeg \| image/png \| image/webp`, `X-Content-Type-Options: nosniff`) |
| `POST /api/v1/channels/max/miniapp/files/:fileId/claims/:claimId/release` | `releaseClientFileReadClaimForClient(pool, ports, { context, requestHandle, fileId, claimId, claimSecret, issueGeneration, reason })` | Освобождение слота потока по явному телу **`{ issueGeneration: number, reason: 'CLOSED' \| 'FENCED_ACK' }`** (вызывается из `apps/miniapp` через `fetch(..., { keepalive: true })`) |

**Обязательные инварианты безопасности и UX `max.miniapp-files.ts`:**
1. **Никаких секретов и ID заявки в query string:** передача `initData`, `requestId`, `requestHandle` или `claimSecret` в query string строго запрещена и на всех 5 маршрутах отклоняется с **`400`**. В пути присутствуют только непрозрачные UUID `:fileId` и `:claimId`, а стартовый `actionToken` передаётся клиенту во фрагменте `#ui=<actionToken>&c=<connectionId>` и отправляется в JSON-теле `POST .../bootstrap`.
2. **Аутентификация заголовками:**
   - `X-Max-Init-Data`: сырая строка `window.WebApp.initData` (на всех 5 маршрутах; проверяется через `HMAC-SHA256("WebAppData", material.accessToken)` с запретом дублей ключей, проверкой `auth_date` в секундах Unix и извлечением `trustedUserId` через `parseMaxJsonLossless` → `P07ChannelContext { provider: 'MAX', connectionId, environment, subject: trustedUserId }`);
   - `X-Channel-Connection-Id`: UUID активного подключения MAX (`state = 'ACTIVE'`, `maintenance = false`, на всех 5 маршрутах);
   - `X-Request-Handle`: дескриптор карточки заявки, полученный из `/bootstrap` (на `/metadata`, `/claims`, `/content`, `/release`);
   - `X-File-Claim-Secret`: секрет гранта (на `/content` и `/release`).
3. **Запрет кеширования и снятие `sourceKind`:** на **все** ответы (`200` и ошибки) принудительно выставляются `Cache-Control: no-store, no-cache, max-age=0, must-revalidate` и `Pragma: no-cache`; внутреннее поле `sourceKind` никогда не отдаётся наружу в `/bootstrap` и `/metadata`. При отзыве согласия или исключении из группы повторное обращение немедленно получает `403`/`404`/`409 STALE_CLAIM`.
4. **Бесшовная работа со шторкой `apps/miniapp` (`D113`):** фронтенд `apps/miniapp` подхватывает светлую/тёмную палитру MAX (`WebApp.themeParams` / `prefers-color-scheme`), отображает плавную галерею фотографий `JPEG / PNG / WebP` с жестами зума, вызывает `POST .../release` с `{ issueGeneration, reason: 'CLOSED' | 'FENCED_ACK' }` через **`fetch(..., { keepalive: true })`** при закрытии (`visibilitychange` / `pagehide`), а в режиме подтверждения контакта вызывает `WebApp.requestContact()` и закрывает шторку после `200 OK`.

---

## 7. Жизненный цикл и исходящая доставка (`Adapter` для P07-05, `MAX-S3`)

### 7.1. События права связи (`channel_permission_events` / `channel_endpoint_permissions`)

- Под транзакционной блокировкой `foundation.p07_endpoint_lock_key(connectionId, subject)` обработчик вызывает `ensureChannelEndpoint(connectionId, subject)` (без создания `endpoint_bindings`; `channel_endpoints.state` никогда не переводится в `'REVOKED'`).
- `bot_stopped` и `dialog_removed` записывают `'DENIED'` (`WEBHOOK_DENY`), `bot_started` — `'ALLOWED'` (`WEBHOOK_ALLOW`), реактивный отказ отправки `blocked`/`forbidden` — `'DENIED'` (`SEND_BLOCKED_403`).
- Монотонная `source_epoch` вычисляется в миллисекундах под `p07_endpoint_lock_key` как `GREATEST(COALESCE(current.source_epoch, 0) + 1, eventTimestampMs)` (где `eventTimestampMs` — `Update.timestamp` в мс, либо `floor(extract(epoch from clock_timestamp()) * 1000)::bigint` для `SEND_BLOCKED_403`), а upsert в `foundation.channel_endpoint_permissions` явно обновляет `occurred_at`, `row_version = channel_endpoint_permissions.row_version + 1` и проверяет `WHERE (channel_endpoint_permissions.source_epoch, channel_endpoint_permissions.occurred_at) < (EXCLUDED.source_epoch, EXCLUDED.occurred_at)`.

### 7.2. Транспорт (`?user_id=` против `?chat_id=`), раздельные лимиты `30 rps` / `2 msg/s`, НУЦ Минцифры и проверка ответа

- **Хост, адресация получателя (`MAX-P0-1`) и доверие НУЦ Минцифры РФ (`MAX-P2-4`):**
  - базовый хост: `https://platform-api2.max.ru` (`Authorization: <accessToken>` строго в заголовке, передача токена в query запрещена; TLS 1.2+, `redirect: 'error'`, `AbortSignal.timeout(sendTimeoutMs)`, **опция `ca` не переопределяется**, чтобы сохранялось доверие процесса к сертификатам **НУЦ Минцифры РФ** через `NODE_EXTRA_CA_CERTS` / `--use-system-ca`);
  - в `max.adapter.ts` (`OutboundChannelAdapter.send`) вызов выполняется строго на **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`**, так как `notifications/handler.ts:386` формирует `route.address = endpoint.subject = user_id` (который в MAX не равен `chat_id` диалога), а тело `RenderedNotificationTemplate.body` декодируется из нейтрального микро-AST `FormattedText` JSON (с plain UTF-8 fallback для синтетических шаблонов `T`) и рендерится через `renderMaxMarkdown` (`LIVE-P1-3`);
  - в `max.living-card.ts` при ответе на входящие события диалога используется `POST /messages?chat_id=${encodeURIComponent(chatAddress)}&disable_link_preview=true`.
- **Двухуровневый ограничитель скорости (`max.client.ts`):**
  1. **Глобальный лимит подключения (`connectionId`):** token-bucket на **`30 req/s`** суммарно на все вызовы Bot API (`POST /messages`, `PUT /messages`, `POST /answers`);
  2. **Лимит диалога/получателя (`connectionId + userId` в `Adapter.send` / `connectionId + chatId` в `max.living-card.ts`):** отдельный bucket на **`2 msg/s`**. При локальном исчерпании квоты `Adapter.send` возвращает `{ outcome: 'FAILED', failureKind: 'RATE_LIMIT', externalMessageId: null, retryAfterMs }` без сетевого спама.
- **Двойная проверка успеха на всех методах (`P3-3`):** ответ `POST /messages`, `PUT /messages` и `POST /answers` считается успешным только при `res.ok` (HTTP `200..299`) **и** `body.success !== false` (для `Adapter.send` извлекается `externalMessageId = body.message.body.mid`). Если HTTP `200`, но `body.success === false`, ошибка классифицируется по `body.code` / `body.message` (`chat.denied` / `bot.blocked` / `forbidden` → `'DENIED'` + `BLOCKED`; `too.many.requests` → `RATE_LIMIT`; иначе `TEMPORARY`/`PERMANENT`).
- **`AdapterCapabilities` (`P07Provider = 'MAX'`):** `provider: 'MAX'`, `contactProof: { available: true, methods: ['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT'], requiresPrivateChat: true, requiresUserAction: true, requiresSignedLaunchParams: false }`, `dedupe: { key: ['connectionId', 'chat_id', 'mid'], monotonic: false, scope: 'CONNECTION' }`, `deliveryStatusQuery: false`, `reconciliationKeySupport: false`, `send: { maxBytes: 4000, idempotency: 'NONE' }`, `answer: { supported: true, tokenTtlSeconds: 60 }`, `rateLimitHints: true`.
- **Логирование (`SafeLogger`) и Режим А изоляции в сборке `R` (`AC-P0-1`):** `SafeLogger` использует только 6 закрытых литералов `channel_*` (без секретов, телефонов, `initData` и сырых тел); в тестах применяются Gitleaks-безопасные синтетические секреты. До релизного cutover на этапе `P07-MAX-LIVE` весь каталог `"src/channels"` целиком (включая `src/channels/admin` и `src/channels/live`) остаётся в `exclude` в `apps/api/tsconfig.build.json` и в `prohibited` в `apps/api/scripts/build-release.mjs` (`p05-release-composition.test.ts` остаётся неизменным).

---

## 8. Обязательный тестовый набор приёмки `P07-MAX` (композиция `T`)

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-max-int64-codec.test.ts` | Два `int64` `> 2^53 - 1`, различающиеся младшим битом, и ключ `"\u0075ser_id"` сохраняются как точные строки; точные мс в `Update.timestamp`/`message.timestamp` и секунды в `auth_date`/`authDate` (отклонение мс в Mini App без эвристики `> 1e12`); неверный `X-Max-Bot-Api-Secret` → `401`, тело > `256 KiB` → `413`, `SUSPENDED` → `403`/`404`; единый `dedupe_key = max:msg:${chatId}:${messageId}` и затирание ПД по D106 |
| `p07-max-proof-db.test.ts` | `MAX_BOT_CONTACT` (`HMAC-SHA256` с точным `\r\n`, `max_info.user_id === subject`, strict `TEL` folding, отказ без `hash`) и `MAX_MINIAPP_CONTACT` (`WebAppData` без дублей ключей + секунды `authDate` + `userId === subject`); разделение `А1` (`claimChannelLink` через `resolveChannelLinkIdByToken` без немедленного `CROSS_CHANNEL_CONSENT`, предложение согласия на первом входе в MAX после `confirmChannelLink`) и `continueHistoryAs`; `MAX-01`: `NULL` в `channel_inbox`, немедленный scrub вне `А2` и удержание зашифрованного `P07ChannelProof` в `IntakeBuilderDraftState` для `04c` и `applyChannelSubmit` в `А2` со scrub при отправке/отмене/TTL; успешный `GIVEN` на `binding.version === 1` при `NEW_HISTORY` без `409 CHANNEL_PROOF_STALE`, `DECLINED` с `changeRow.id` в `identity_command_results.result_id`; `MAX-02`: `replaceNumber` → `deny('IDENTITY_CONFLICT')`, `confirmNumberPrompt` на старом номере → `{ promptId, state: 'DISMISSED', replaced: false, replayed, maxNewProfileHint: true }` без `replaceNumberWithPool` |
| `p07-max-living-card.test.ts` | Все 10 экранов `LivingCardScreenKind` (`D110–D114`): реэкспорт `renderMaxMarkdown`/`escapeMaxMarkdown` из `typography.ts`, деградация `COPY_TEXT` в `` `code` ``; `Anchor-Down Reissue` (`PUT /messages?message_id=` на клики с проверкой `body.success !== false` и перевыпуском при `404`, `POST /messages?chat_id=` с `notify: false` + снятие старых кнопок после текста/фото, коалесценция альбомов `800–1000 мс`); онбординг `bot_started`, `А1`/`А3`; 3 карточки `А2` (`SINGLE_CITY`, отсутствие `cityId`/`name` в `P07ChannelForm`, `P07ChannelContext.displayName`, окна `<= 8 ч` `.000Z`) + Превью («от … до … ₽» и плашки `⚡ ЭКСПРЕСС`/`🌆 ВЕЧЕР`/`🌙 НОЧЬ`); `REQUEST_LIST`, вкладки `REQUEST_DETAIL`, точные 6 полей `VisibilitySettings` в `Е4` (`addressVisible`, `contactsVisible`, `filesVisible`, `messagesVisible`, `manageAllowed`, `notifyOthers`), `MAINTENANCE_STUB` на `${webPublicOrigin}/channels` (`D112`) |
| `p07-max-files-04c.test.ts` | `max.cdn-downloader.ts` (`MAX-04`): `node:https.request` + `node:dns/promises` с pinned `lookup`, `servername`, `minVersion: 'TLSv1.2'`, без `Authorization` и без переопределения `ca`, отказ на приватные/loopback/link-local/CGNAT IP (SSRF), `<= 1` HTTPS CDN-редирект, потоковый обрыв `> 10 * 1024 * 1024` Б через `req.destroy()`; правило `Q04c-5`: публикация `JPEG / PNG / WebP` и ожидаемый `REJECTED` при загрузке PDF; `max.miniapp-files.ts` (`MAX-03`): все 5 маршрутов `/api/v1/channels/max/miniapp/files/...` включая `POST .../bootstrap` (`{ actionToken }` → `{ requestHandle, files }` без `sourceKind`), `/metadata` (без `sourceKind`), `/claims`, `/content`, `/release` (`{ issueGeneration, reason }` с `keepalive: true`), `400` на `requestHandle`/`requestId`/`initData` в query, `Cache-Control: no-store`, мгновенный `STALE_CLAIM`/`404` при отзыве согласия |
| `p07-max-adapter.test.ts` | Хост `platform-api2.max.ru`, **`POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`** для `OutboundChannelAdapter.send` (декодирование `FormattedText` JSON и plain UTF-8 fallback), `Authorization` header only, без переопределения `ca`, `redirect: 'error'`, HTTP `200` + `success: false`, раздельные лимиты `30 rps` (глобально) и `2 msg/s` (на `user_id`/`chat_id`), `bot_stopped`/`dialog_removed` → `DENIED` и `bot_started` → `ALLOWED` с `row_version + 1` под `p07_endpoint_lock_key`, `maintenance = true` → `TEMPORARY`/`DEFER`, нулевой сетевой выход (`AS-MAX-01`) |
