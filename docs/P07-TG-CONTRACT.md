# P07-TG — технический контракт клиентского адаптера Telegram

**Редакция 1.4 · 04.12.2026 · принят владельцем 04.12.2026 (заморожен `06.12.2026`, `D115`).** Основание — [P07-TG-SPEC](P07-TG-SPEC.md) (ред. `1.4`), [P07-ADAPTER-CONTRACT](P07-ADAPTER-CONTRACT.md) (ред. `0.12`), [P07-STORE-SPEC](P07-STORE-SPEC.md) / [P07-STORE-CONTRACT](P07-STORE-CONTRACT.md) (ред. `1.4`), [ядро контракта](P07-CORE-CONTRACT.md), [P07-05-CONTRACT](P07-05-CONTRACT.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [DECISIONS D20, D55, D60–D68, D77–D99, D104–D108, D110–D114](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026).

---

## 1. Граница среза и владение

1. **Опора на `P07-ADAPTER-CORE` и полная независимость от `P07-VK`/`P07-MAX` (`D108`):**
   - Вся общая инфраструктура адаптеров поставляется в предварительном техническом срезе **`P07-ADAPTER-CORE`** (сразу после [P07-STORE](P07-STORE-SPEC.md) ред. `1.4`, миграция `043`; [P07-ADAPTER-CONTRACT §1.4](P07-ADAPTER-CONTRACT.md#14-срез-p07-adapter-core-d108-состав-границы-и-независимость-адаптеров)): миграция `044` (`20261208000100_p07_channel_adapter_runtime`), пины [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts), [legacy-readiness.ts:18](../apps/api/src/infrastructure/database/legacy-readiness.ts#L18) (`P07_CATALOG_PIN`) и тесты миграций (включая [p07-06-migrations-db.test.ts:271,305-310](../apps/api/tests/p07-06-migrations-db.test.ts#L271)), ядровые и доменные дельты (`decodeP07ChannelProof`, 6 литералов `channel_*` в `SafeLogger`, полная дельта `number-change.ts` / `number-prompts.ts`, `channel_endpoint_permissions`, однотокеновые резолверы `resolveChannelLinkIdByToken` и `resolvePhoneLinkByToken`), общий пакет `apps/api/src/channels/shared/*`, посадочная страница `apps/web/app/channels/page.tsx` (`D112`) и единая шторка `apps/miniapp` (`D113`).
   - **Граница релизной сборки `R` (`AC-P0-1`):** в ходе `P07-ADAPTER-CORE` и `P07-TG` сужение `"src/channels"` до подкаталогов в [tsconfig.build.json](../apps/api/tsconfig.build.json) и [build-release.mjs](../apps/api/scripts/build-release.mjs) **не выполняется** — весь каталог `"src/channels"` целиком остаётся исключённым из `R` (`"src/channels"` в `exclude` и `'channels'` в `prohibited`), а тест [p05-release-composition.test.ts](../apps/api/tests/p05-release-composition.test.ts) остаётся нетронутым и зелёным вплоть до финального переключения релиза (`P07-MAX-LIVE` Mode B).
   - В самом срезе **`P07-TG`** остаются **только**:
     - модули `apps/api/src/channels/telegram/*`, подключаемые исключительно в тестовой композиции `T`, плюс безопасная для `R`-поверхности (`TelegramAuthService`) правка строгого RFC 8259 `int64` JSON-сканера в [telegram-initdata.ts:119-131](../apps/api/src/auth/telegram-initdata.ts#L119) с проверкой регрессии [telegram-initdata.test.ts](../apps/api/tests/telegram-initdata.test.ts) и `telegram-auth-*.test.ts`;
     - тесты `apps/api/tests/p07-tg-*.test.ts`.
   - Срезы `P07-VK`, `P07-MAX` и `P07-TG` не имеют пересекающихся файлов и могут разрабатываться в любом порядке или параллельно.
2. **Нулевые сторонние бот-SDK (`D107`):** весь HTTP-клиент Bot API, проверка webhook, декодеры `Update` и рендерер `Single Living Card` пишутся на встроенных возможностях Node.js 24 (`fetch`, `AbortSignal.timeout`, `node:crypto`) без добавления пакетов в `package.json` / `pnpm-lock.yaml`.
3. **Запрет реального выхода в сеть в `T` и безопасность логов/тестов:** `TelegramTransport` принимает инжектируемый `fetchImpl` (по умолчанию `globalThis.fetch` только для `P07-MAX-LIVE`); все тесты `T` работают через детерминированные mock/fixture-транспорты с Gitleaks-безопасными синтетическими секретами. Логирование выполняется только через `SafeLogger` с закрытыми `channel_*` литералами `TechnicalEvent`.

---

## 2. Модульная структура `P07-TG` (композиция `T`)

Рекомендуемое размещение в `apps/api/src/channels/telegram/` (весь родительский каталог `"src/channels"` целиком остаётся исключённым в `tsconfig.build.json` и `prohibited` в `build-release.mjs` до `P07-MAX-LIVE` Mode B):

| Модуль | Ответственность |
|---|---|
| `types.ts` | Строгие типы Telegram Bot API 10.5 (`TgUpdate`, `TgMessage`, `TgContact`, `TgCallbackQuery`, `InputRichMessage`, `ReplyKeyboardMarkup`, `ReplyKeyboardRemove`, `BotFullInfo`), `TelegramConnectionConfig` |
| `decoder.ts` | Строгий разбор `Update` без сторонних библиотек; `int64` ID только как decimal string / `bigint` |
| `webhook.ts` | Обработчик `POST /channels/telegram/webhook/:connectionId`: проверка секрета `timingSafeEqual`, `ChannelAvailability`, `ProofAdmissionService`, шифрование через `shared/inline-cipher.ts`, запись в `channel_inbox` и выдача `200 OK` |
| `inbound.ts` | Реализация `InboundChannelAdapter`: `verifyWebhook`, `parseEnvelope` (`attachments: readonly PlatformAttachmentRef[]`), `extractProof` (`TG_CONTACT_REQUEST`), `dedupeKey`, `downloadAttachment` (`getFile`), `answerCallback` |
| `outbound.ts` | Реализация `OutboundChannelAdapter`: `send`, `queryDelivery` (`UNKNOWN`), `capabilities`, маппинг `403` → `BLOCKED` + обратимый `DENIED` через `shared/endpoints.ts` (`ensureChannelEndpoint` + `recordEndpointPermissionEvent`) |
| `living-card.ts` | Реализация `LivingCardRendererPort` для Bot API 10.5 (`sendRichMessage`, `editMessageText`, принудительный `REISSUE_WITH_CLEANUP` для `REQUEST_CONTACT` на `ReplyKeyboardMarkup` + `remove_keyboard: true`, `InputRichBlockTable`, `InputRichBlockExpandableBlockQuotation`, `InputRichBlockButtons`, `CopyTextButton`, `OPEN_LINK`, `sendRichMessageDraft` / `sendMessageDraft`) поверх `shared/typography.ts` (`renderTgRichBlocks`) и `shared/living-card-runner.ts` (`D110–D112`) |
| `bot-settings.ts` | Вызовы `getMe` (`BotFullInfo`) и `setMySettings` для программной настройки и проверки бота |
| `builder.ts` | Тонкая Telegram-обвязка 3-шагового конструктора заявки `А2` + Превью (`D114`) и персистентного контекста однотокеновых `/start link_<token>` (`А1`/`Г1`) и `/start phone_<token>` (`А3`) поверх `shared/intake-wizard.ts` и `shared/estimate-preview.ts` |
| `miniapp-files.ts` | 5 HTTP-маршрутов `/api/v1/channels/telegram/miniapp/files/*` просмотра защищённых фото (`JPEG / PNG / WebP`, `Q04c-5`) для единой шторки `apps/miniapp` (`D113`, отдельно от `ClientHistoryController` в [client-routes.ts:1384-1392](../apps/api/src/history/http/client-routes.ts#L1384-L1392)): валидация `X-Telegram-Init-Data` через строгий RFC 8259 `INT64_MAX` `verifyInitData` ([telegram-initdata.ts](../apps/api/src/auth/telegram-initdata.ts)) и проксирование отзываемых потоков `04c` ([access.ts](../apps/api/src/files/client-files/access.ts)) |
| `processor.ts` | Фоновый/транзакционный обработчик строк `channel_inbox`: диспетчеризация команд ядра (включая `resolveChannelLinkIdByToken`, `resolvePhoneLinkByToken`, `detachClientRequestFile` и 6 тумблеров `Е4`), запуск `LivingCardRunner` (`EDIT` vs `REISSUE_WITH_CLEANUP` + дебаунс фото `800–1000 мс`, `D110`) и немедленное затирание `proof_*`/`sender_link_*`/`text_*` (`D106`) |

---

## 3. Входящий контур: Webhook, аутентификация и `channel_inbox`

### 3.1. Маршрут и заголовки

- **Маршрут:** `POST /channels/telegram/webhook/:connectionId`
- **Ограничения HTTP до разбора JSON:**
  - `connectionId` должен быть валидным UUID RFC 4122/9562 (иначе `400`);
  - `Content-Type` начинается с `application/json` (иначе `400`);
  - размер тела ≤ `262144` байт (256 КиБ); чтение потока с жёстким лимитом до `JSON.parse`, при превышении → `413`;
  - неизвестное или `SUSPENDED` подключение → non-retryable `403`/`404` (никогда не `503`).
- **Аутентификация секрета:**
  - Заголовок `X-Telegram-Bot-Api-Secret-Token` (case-insensitive в HTTP-заголовках Node).
  - Сравнивается в постоянном времени (`timingSafeEqual` по SHA-256 дайджестам или выровненным буферам) с массивом `activeWebhookSecrets` для данного `connectionId` (поддержка плавной ротации: активная и ротируемая ревизии).
  - Отсутствующий или несовпадающий токен → немедленный `401` без обращения к `channel_inbox` и без записи в логи сырых заголовков.

### 3.2. Приватный чат и декодирование `Update`

1. Поддерживаются только обновления из приватного чата:
   - Для `message`: `message.chat.type === 'private'` и наличие `message.from.id` (`!message.from.is_bot`).
   - Для `callback_query`: `callback_query.message?.chat.type === 'private'` и наличие `callback_query.from.id`.
   - Обновления из групп, супергрупп, каналов (`group`, `supergroup`, `channel`) или сервисные обновления без приватного отправителя помечаются как `event_kind = 'LIFECYCLE'` и переходят в `state = 'IGNORED'` (никогда `event_kind = 'IGNORED'`, с немедленным `pii_scrubbed_at = pg_catalog.clock_timestamp()` и `NULL` в `proof_*`/`text_*`), не вызывая доменных команд.
2. **Защита `int64`:** `update_id`, `from.id`, `chat.id`, `contact.user_id`, `message_id` не должны терять точность за пределами `Number.MAX_SAFE_INTEGER`. Декодер извлекает целочисленные идентификаторы из JSON (через строковый/BigInt-разбор либо проверку безопасного диапазона / строкового представления) и нормализует их в каноническую десятичную строку (`/^-?[0-9]{1,20}$/`).
3. **`dedupeKey`:** `'tg:' || updateIdDecimal`. Уникальный индекс `channel_inbox_dedupe_key (connection_id, dedupe_key)` гарантирует однократный приём.

### 3.3. Доказательство номера `TG_CONTACT_REQUEST` (`D20`)

При наличии `message.contact`:
1. Проверяется наличие `contact.user_id` и строгое равенство `contactUserId === fromId` (где `fromId === subject`).
   - Если `contact.user_id` отсутствует или `contact.user_id !== from.id`, доказательство **не формируется** (`proof = null`); при попытке выполнить команду, требующую подтверждения номера, домен откажет с `403 CHANNEL_PROOF_REQUIRED`.
2. `phone_number` нормализуется к E.164 (`normalizeE164`). Некорректный формат → отказ домена (`INVALID_REQUEST` / `CHANNEL_PROOF_REQUIRED`).
3. `issuedAt`: `new Date(message.date * 1000).toISOString()` (UTC millisecond precision `...000Z`).
4. На шаге 4 (до записи в `channel_inbox` и до `200 OK`) вызывается `ProofAdmissionService.admitForEvent(client, { connectionId, externalEventId: updateId, issuedAt, receivedAt })`. Полученные `admission` (`receivedAt`, `validUntil`, `fresh`) и `admissionRecordId` явно сохраняются в `channel_inbox` (`received_at = admission.receivedAt`, `proof_admission_id = admissionRecordId`).
5. Номер телефона шифруется в `proof_number_*` (выделенным inline-AEAD доменом с `proof_wrapped_dek`, поддерживающим `< 16` байт JSON) до ACK.
6. **Совместимость с `decodeP07ChannelProof` ([p07.ts:365-367](../packages/p03-contracts/src/p07.ts#L365)):** при `proof_fresh === false` (`receivedAt > validUntil` или clock skew `receivedAt < issuedAt`) декодер пропускает объект к `requireProof` ([channel.ts:205-206](../apps/api/src/requests/intake/channel.ts#L205)), который возвращает `409 CHANNEL_PROOF_STALE` (синхронизировано с [p07-proof-dto-unit.test.ts:134-137](../apps/api/tests/p07-proof-dto-unit.test.ts#L134)).

### 3.4. Очистка ПД в `channel_inbox` (`D106`)

В той же транзакции, где обработчик переводит строку `channel_inbox` в `PROCESSED` или `IGNORED`:
- `state = $targetState`, `processed_at = clock_timestamp()`, `pii_scrubbed_at = clock_timestamp()`;
- все колонки `proof_*` (11 колонок: `proof_method`, `proof_key_id`, `proof_wrapped_dek`, `proof_number_nonce`, `proof_number_cipher`, `proof_number_tag`, `proof_aad_context`, `proof_issued_at`, `proof_expires_at`, `proof_fresh`, `proof_admission_id`), `sender_link_*` (4 колонки: `sender_link_kind`, `sender_link_contact_user_id`, `sender_link_from_id`, `sender_link_user_id`) и `text_*` (6 колонок: `text_key_id`, `text_wrapped_dek`, `text_nonce`, `text_cipher`, `text_tag`, `text_aad_context`) устанавливаются в `NULL`.
- Ограничение `channel_inbox_terminal_scrub_check` в PostgreSQL физически запрещает перевод в `PROCESSED`/`IGNORED` без одновременной очистки этих колонок.

---

## 4. Bot API 10.5 `Single Living Card` и конструктор `А2` (`D104`, `D110–D114`)

### 4.1. Используемые примитивы Bot API 10.5 и дизайн-стандарт `D110–D112`

| Возможность Bot API 10.5 | Применение в `P07-TG` |
|---|---|
| `sendRichMessage` (`InputRichMessage` + `reply_markup`) | Первичная отправка пульта, `Anchor-Down Reissue` (`REISSUE_WITH_CLEANUP` по `D110` при сообщении клиента ниже карточки) и **обязательный принудительный `REISSUE_WITH_CLEANUP`** на любом экране с `REQUEST_CONTACT` (`TG-P1-1`: inline-навигация в `InputRichBlockButtons` + `reply_markup: ReplyKeyboardMarkup`, а после получения `message.contact` — `reply_markup: { remove_keyboard: true }`) |
| `editMessageText` (`rich_message`, `reply_markup?: InlineKeyboardMarkup`) | Обновление активной карточки строго на месте (`EDIT`, `D110`) при нажатии inline-кнопок (`callback_query`) **только** для экранов без `REQUEST_CONTACT` (так как `editMessageText` не принимает `ReplyKeyboardMarkup`) и снятие старой inline-клавиатуры при перевыпуске |
| `shared/typography.ts` (`renderTgRichBlocks`) | Компиляция микро-AST `FormattedText` без сырых Markdown-звёздочек; компактный экран **≤ 8–10 смысловых строк**, вкладки **«Обзор / Подробности»** в карточке заявки, пагинация списка по **3–4 заявки** (`D111`) |
| `InputRichBlockTable` (`is_compact: true`) | Компактная таблица полей заявки (публичный номер, статус, техника, дата) и список заявок |
| `InputRichBlockExpandableBlockQuotation` (`blocks`) | Сворачиваемые блоки с подробностями адреса, неисправности, истории статусов и списка участников группы |
| `InputRichBlockButtons` + `InlineKeyboardButton.style` | Строгая цветовая дисциплина (`D111`): **ровно 1 (не более 1)** акцентная кнопка главного действия (`"primary"` или `"success"`) на экран; остальные кнопки нейтральные; `"danger"` разрешён только на шаге подтверждения отмены/отзыва/удаления (включая подтверждение открепления вложения `detachClientRequestFile` на `REQUEST_DETAIL`); для 6 тумблеров `Е4` — сетка **`2 × 3` + ряд навигации** |
| `CopyTextButton` (`copy_text: { text }`) и `url` (`OPEN_LINK`) | Копирование публичного номера заявки или кода в 1 клик; внешняя кнопка `OPEN_LINK` на посадочную страницу `/channels` (`D112`, напр. на экране `MAINTENANCE_STUB` `Ж2`) |
| `sendRichMessageDraft` / `sendMessageDraft` (`P3-2`) | Потоковый черновик отклика в Bot API 10.5 при длительной подготовке ответа (`sendRichMessageDraft` для богатого превью или `sendMessageDraft` для простого текстового индикатора) |
| `answerCallbackQuery` | Мгновенный микро-тост (`≤ 400 мс`) и мягкое автообновление пульта вместо показа ошибок `409`/`412` на устаревших кнопках (`D111`) |
| `getMe` → `BotFullInfo` и `setMySettings` | Проверка конфигурации бота и программная настройка приватности/режима работы при старте/проверке |

### 4.2. Opaque токены кнопок (`channel_ui_actions`), `REQUEST_CONTACT` (`TG-P1-1`) и раннер (`living-card-runner.ts`)

Telegram ограничивает `callback_data` до **64 байт**. `P07-TG` никогда не кодирует в `callback_data` UUID заявок, телефоны, ПД или произвольный JSON:
1. При рендере кнопки `CALLBACK` создаётся строка в `foundation.channel_ui_actions`:
   - `token`: 24 случайных байта → 32 символа `base64url` (32 байта ≤ 64 байт);
   - привязка к `(connection_id, subject)`;
   - `action_kind` (`NAV_MENU`, `NAV_LIST`, `OPEN_REQUEST`, `SWITCH_TAB`, `TOGGLE_E4`, `DETACH_FILE_CONFIRM`, `DETACH_FILE_EXEC`, `A2_STEP`, `A2_TOGGLE_OPTIONAL`, `A2_SUBMIT`, `REQ_CALLBACK`, `INQUIRY_OPEN`, `GROUP_ACTION`, `MINIAPP_BOOTSTRAP`, и др.);
   - `target_ref`: идентификатор ресурса/шага;
   - `single_use`: `true` для одноразовых подтверждений и bootstrap шторки (с атомарной фиксацией `consumed_at`), `false` для многоразовых навигационных кнопок;
   - `expires_at`: TTL токена (например, 24 часа; для одноразового `MINIAPP_BOOTSTRAP` — короткий TTL, например 15 минут).
2. При получении `callback_query` адаптер ищет токен по `(token, connection_id, subject)`. При истечении TTL, повторном нажатии погашенного токена или гонке `state_version` (`409`/`412`) `living-card-runner.ts` (`D111`) отвечает нейтральным микро-тостом «Экран обновлён» (`≤ 400 мс`) и мягко перерисовывает актуальное состояние карточки без показа технической ошибки. Чужой токен отклоняется без раскрытия данных.
3. **Правило `REQUEST_CONTACT` против `editMessageText` (`TG-P1-1`):** в Telegram Bot API 10.5 флаг `request_contact: true` существует **исключительно** на `KeyboardButton` внутри `ReplyKeyboardMarkup`, тогда как метод `editMessageText` принимает в `reply_markup` **только** `InlineKeyboardMarkup`. Следовательно:
   - любой переход на экран, содержащий кнопку `REQUEST_CONTACT` (`А1`, старт `А2`, `Б3.1`, `Г1`, `Г3`, `А3`, `NUMBER_PROMPT` по `D80` — в том числе инициированный нажатием `callback_query`), **обязан** принудительно выставлять `mode = 'REISSUE_WITH_CLEANUP'` (`options.forceAnchorDown = true`): со старой карточки снимается inline-клавиатура, а новый экран отправляется через `sendRichMessage`, где inline-кнопки отмены/навигации помещаются внутрь `InputRichBlockButtons`, а на верхнем уровне передаётся `reply_markup: { keyboard: [[{ text: label, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }`;
   - на следующем `Anchor-Down Reissue` сразу после получения `message.contact` вызов `sendRichMessage` передаёт `reply_markup: { remove_keyboard: true }` (сохраняя все inline-кнопки экрана в `InputRichBlockButtons`), гарантированно убирая нижнюю reply-клавиатуру у клиента.
4. **Out-of-tx протокол, `Anchor-Down Reissue` и коалесценция фото (`D110`):** внешний HTTP-вызов `sendRichMessage`/`editMessageText` выполняется **вне** транзакции БД (`RuntimeDatabase` `max: 2`, `1000ms` timeout), запись в `channel_living_cards` — под `foundation.p07_living_card_lock_key(connection_id, chat_address)` (seed `734316`) с оптимистичным `WHERE state_version = $expected`, а серия входящих фотографий (`media_group_id` или последовательные сообщения с фото) коалесцируется окном `800–1000 мс` перед одиночным `REISSUE_WITH_CLEANUP` под всей серией.

### 4.3. Трёхшаговый конструктор заявки `А2` + Превью (`D114`, `TG-P1-4`)

Модуль `channels/telegram/builder.ts` делегирует бизнес-переходы мастера общим модулям `channels/shared/intake-wizard.ts` и `channels/shared/estimate-preview.ts` ([P07-ADAPTER-CONTRACT §2.8.5](P07-ADAPTER-CONTRACT.md#285-трёхшаговый-конструктор-заявки-а2--превью-и-расчёт-ориентира-цены-d114)):
1. **Карточка 1 (`CARD_1_APPLIANCE` — Техника):** обязательно — категория (`categoryId`) и бренд (`brandId`: топ-кнопки + живой поиск при вводе 2–3 букв в чат с переносом пульта вниз по `D110` + «Другой бренд»); под кнопкой **`➕ Добавить детали (по желанию)`** — модель (`modelText`) и примерный возраст (`approximateAge`).
2. **Карточка 2 (`CARD_2_FAULT` — Поломка):** обязательно — множественный выбор топ-кнопок симптомов (`faultIds`) + живой поиск по вводу 2–3 букв в чат + «Описать словами» (`otherDescription`); под **`➕ Добавить детали (по желанию)`** — фото поломки (`04c`: ленивый вызов `openClientIntakeDraft` в [draft.ts:23-32](../apps/api/src/files/client-files/draft.ts#L23-L32) с `{ documentVersionId, evidenceRef }`, сохранение `draft_id` и дебаунс серии фото `800–1000 мс`), код ошибки (`errorCode`) и комментарий (`description`).
3. **Карточка 3 (`CARD_3_VISIT` — Адрес и визит):** обязательно — улица и дом (`street`, `building`) + выбор времени визита (`preferredWindows`) кнопками дня (`⚡ Как можно скорее`, `Сегодня`, `Завтра`, `Другая дата`) и городскими интервалами (`Утро`, `День`, `🌆 Вечер`, `🌙 Ночь`) с мгновенной подписью размера доплаты на экспресс-, вечернем и ночном слотах; под **`➕ Добавить детали (по желанию)`** — выбор района (`districtId`), квартира/подъезд/этаж/домофон/шлагбаум (`apartment`, `entrance`, `floor`, `intercom`, `accessNotes`), имя и галочка «Не звонить» (`noCall`).
4. **Карточка 4 (`CARD_4_PREVIEW` — Превью и отправка):** компактная сводка с возвратом к любому шагу 1–3 в 1 касание, расчётный ориентир стоимости **«от … до … ₽»** (база = вилка самой дорогой из отмеченных поломок `public_price_estimate_series.fault_id` либо базовая вилка категории + надбавка по правилам города и порогу `pricing_policy_versions.express_threshold_minutes` в часовом поясе города), активные плашки (`⚡ ЭКСПРЕСС`, `🌆 ВЕЧЕР`, `🌙 НОЧЬ`) и единственная акцентная кнопка «Отправить заявку» (`submitChannel` / `applyChannelSubmit`).
5. **Точное соответствие DTO `P07ChannelForm` и хранение `P07ChannelProof` (`TG-P1-4`):**
   - `P07ChannelForm` ([p07.ts:154-163](../packages/p03-contracts/src/p07.ts#L154)) **не содержит** полей `cityId` и `name`: город определяется режимом `SINGLE_CITY` на стороне домена, введённое имя клиента передаётся в `P07ChannelContext.displayName` (`1..200` NFC-символов без ведущих/хвостовых пробелов), при выборе «Другой бренд» поле `appliance.brandId` опускается (`undefined`), а уточнение записывается в `appliance.modelText` / `fault.description`, каждое окно `preferredWindows` соблюдает `to - from <= 8h` (`P07_MAX_WINDOW_MS`) и формат UTC `.000Z`.
   - Зашифрованный под `ChannelInlineCipher` (`PAYLOAD_KEK`) объект `P07ChannelProof` **обязан оставаться** в `foundation.channel_intake_builder_states` на всём протяжении конструктора вплоть до успешного вызова `submitChannel` — в том числе когда `draft_id` уже установлен после `openClientIntakeDraft` или когда фотографии вообще не прикреплялись — и немедленно затирается при отправке/отмене через `foundation.channel_intake_builder_scrub_or_delete(...)` (`'SCRUB'` при отправке, `'DELETE'` при отмене; незавершённые черновики удаляются через `channel_inbox_purge_retention` ≤ 7 сут).

### 4.4. Однотокеновые резолверы `/start` (`TG-P1-2`) и 6 тумблеров видимости `Е4` (`P3-1`)

1. **Однотокеновые deep links `/start` и персистентность между `/start` и `message.contact` (`TG-P1-2`):**
   - Параметр Telegram `?start=<payload>` ограничен **64 символами**, тогда как `mintLinkToken()` генерирует токен длиной **43 символа `base64url`**. Поэтому команды `/start link_<token>` (48 символов, `А1` / `Г1`) и `/start phone_<token>` (49 символов, `А3`) передают **только** `<token>` без UUID в строке старта.
   - Обработчик вызывает резолверы из `P07-ADAPTER-CORE`: `resolveChannelLinkIdByToken(client, ring, token)` для `А1` (`claimChannelLink`) и `resolvePhoneLinkByToken(client, ring, token)` (возвращающий `{ invitationId, ifMatch }`) для `А3` (`bindPhoneRequestEndpoint`).
   - Поскольку по `D106` все колонки `text_*` и `proof_*` в `foundation.channel_inbox` затираются в `NULL` немедленно в транзакции завершения события `/start`, ожидающий контекст привязки (`A1_CLAIM`, `G1_INVITE` или `A3_BIND` вместе с разрешённым идентификатором / токеном) шифруется через `ChannelInlineCipher` в `foundation.channel_intake_builder_states` до прихода следующего сообщения `message.contact`, после чего используется для вызова доменной команды и атомарно удаляется (`channel_intake_builder_scrub_or_delete(..., 'DELETE')`). В `А1` после `claimChannelLink` бот информирует клиента, что привязка завершается подтверждением в исходной браузерной F-сессии.
2. **Точный состав 6 тумблеров `VisibilitySettings` на экране `Е4` (`P3-1`):**
   - Сетка `2 × 3` + нижний ряд навигации на экране `Е4` отображает и переключает ровно 6 полей `VisibilitySettings`: `addressVisible`, `contactsVisible`, `filesVisible`, `messagesVisible`, `manageAllowed`, `notifyOthers`.
   - Каждое изменение выполняется с оптимистичным заголовком/условием `If-Match: "p07s-..."` и вызовом `RevocationJournalPort.prepare` при сужении прав видимости/доступа.

---

## 5. Загрузка вложений `04c` (`getFile`) и Mini App просмотр

### 5.1. Безопасное скачивание через `getFile` и открепление файлов (`Q04c-5`, `P3-3`)

При получении `message.photo` (выбирается наибольшее по размеру фото) или `message.document` в контексте активного шага прикрепления файлов:
1. Адаптер вызывает `POST https://api.telegram.org/bot<token>/getFile` с `{ file_id }`.
2. Полученный `result.file_path` валидируется (отсутствие `..`, управляющих символов, непустая строка).
3. Формируется URL `https://api.telegram.org/file/bot<token>/<file_path>` **исключительно в локальной переменной памяти**. Запрещено сохранять этот URL в БД, передавать в ошибки или логировать через `SafeLogger`.
4. HTTP-запрос скачивания обязан соблюдать все 5 инвариантов:
   - `url.protocol === 'https:'` и `url.hostname === 'api.telegram.org'` (строгий allowlist хоста);
   - TLS 1.2+;
   - `redirect: 'error'` (любой 3xx редирект немедленно обрывает запрос);
   - `signal: AbortSignal.timeout(timeoutMs)`;
   - потоковое чтение `response.body` с подсчётом байт и немедленным прерыванием (`reader.cancel()`), если суммарный объём превышает `DEFAULT_CLIENT_FILE_LIMITS.maxFileBytes` (`10 * 1024 * 1024` байт).
5. Скачанные байты передаются в конвейер `04c` (`createClientFileIntent` → `uploadClientFileAttempt` → `processAndPublishClientFile` в [lifecycle.ts](../apps/api/src/files/client-files/lifecycle.ts)). По правилу `Q04c-5` санитизатор публикует для просмотра только очищенные и перекодированные изображения **`JPEG / PNG / WebP`** (PDF отклоняется на этапе санитизации `04c`).
6. Открепление ранее приложенного файла клиентом (`detachClientRequestFile` с передачей `ifMatch = computeCardCommandETag(...)`) вызывается из inline-карточки заявки `REQUEST_DETAIL` в самом боте через обязательный шаг подтверждения с акцентной кнопкой `style: 'danger'` (`P3-3`).

### 5.2. Встроенная шторка `apps/miniapp`, 5 маршрутов `miniapp-files.ts` и строгий `verifyInitData` (`D104`, `D113`, `TG-P1-3`, `TG-P1-5`)

1. **Запуск шторки без секретов и `requestId` в URL:** единственная кнопка `web_app` (`MINI_APP_FILES`) в боте открывает общую шторку `apps/miniapp` (`P07-ADAPTER-CORE`: светлая/тёмная тема Telegram `themeParams`, галерея очищенных фото `JPEG / PNG / WebP` с зумом) по URL с клиентским hash-фрагментом `#ui=<actionToken>&c=<connectionId>` (фрагмент `#...` не отправляется браузером на сервер в HTTP-запросе). Любая передача `initData`, `requestHandle` или `requestId` в query-параметрах запрещена и отклоняется с HTTP `400`.
2. **Полный контракт 5 маршрутов `channels/telegram/miniapp-files.ts`** под префиксом `/api/v1/channels/telegram/miniapp/files` (отдельно от `ClientHistoryController` в [client-routes.ts:1384-1392](../apps/api/src/history/http/client-routes.ts#L1384-L1392), все ответы с `Cache-Control: no-store`):
   - `POST /api/v1/channels/telegram/miniapp/files/bootstrap` — заголовки `X-Telegram-Init-Data`, `X-Channel-Connection-Id`, тело `{ actionToken }` (извлечённый из `#ui=<actionToken>&c=<connectionId>`; наличие `requestHandle`/`requestId` в query → `400`) → проверяет токен `action_kind = 'OPEN_FILES_SHEET'` (`target_ref = requestId`) в `channel_ui_actions`, выполняет `authorizeClientRead` + `sealClientHandle(..., { purpose: 'CARD_READ' })` + `listVisibleClientFilesForCard` и возвращает **`{ requestHandle, files: [{ id, mime, bytes }] }`** (**внутреннее поле `sourceKind` не отдаётся**);
   - `GET /api/v1/channels/telegram/miniapp/files/:fileId/metadata` — заголовки `X-Telegram-Init-Data`, `X-Channel-Connection-Id`, `X-Request-Handle` → возвращает **`{ id, mime, bytes }`** (**внутреннее поле `sourceKind` удаляется**);
   - `POST /api/v1/channels/telegram/miniapp/files/:fileId/claims` — заголовки `X-Telegram-Init-Data`, `X-Channel-Connection-Id`, `X-Request-Handle` → выдаёт отзываемый claim чтения (`Q04-16`) `{ claimId, claimSecret, issueGeneration, expiresAt }`;
   - `GET /api/v1/channels/telegram/miniapp/files/:fileId/claims/:claimId/content` — заголовок `X-File-Claim-Secret` → потоковая отдача расшифрованных байт очищенного изображения (`JPEG / PNG / WebP`);
   - `POST /api/v1/channels/telegram/miniapp/files/:fileId/claims/:claimId/release` — заголовок `X-File-Claim-Secret`, тело `{ issueGeneration: number, reason: 'CLOSED' | 'FENCED_ACK' }`, вызывается шторкой через `fetch(..., { keepalive: true })` по событию `pagehide` / закрытию шторки.
   При отзыве согласия или исключении из группы повторное чтение/claim в [access.ts](../apps/api/src/files/client-files/access.ts) немедленно закрывается (`404`/`403`).
3. **Безопасность `verifyInitData` в `R`-поверхности (`TG-P1-3`, [telegram-initdata.ts:86-132](../apps/api/src/auth/telegram-initdata.ts#L86)):**
   - Модуль `telegram-initdata.ts` входит в релизную сборку `R` и используется `TelegramAuthService` (хранящим ID в PostgreSQL `bigint`). Поэтому **категорически запрещены** как подменяемый regex/лексический поиск подстроки до `JSON.parse` (уязвимый к `"first_name":"\"id\":123"` или вложенным объектам), так и регулярное выражение `/^[1-9]\d{0,18}$/` без точной верхней границы `INT64_MAX` (значения `9223372036854775808..9999999999999999999` вызывали бы ошибку PostgreSQL `22003` → необработанный `500` в `TelegramAuthService`).
   - Требуется **строгий RFC 8259 сканер JSON-токенов** (совместно с `JSON.parse(userText)` для проверки валидности корневого JSON-объекта): сканер обходит токены `userText` с учётом глубины вложенности и экранирования строк, извлекает **только** некавыченный целочисленный токен свойства `"id"` на верхнем уровне корневого объекта (отклоняя дублирующиеся ключи `"id"`, дробные/экспоненциальные числа и строки) и проверяет точный диапазон через `BigInt`: `1n <= id <= 9223372036854775807n` (`INT64_MAX`), возвращая каноническую десятичную строку `telegramUserId = id.toString()`. Любое нарушение завершается `TelegramInitDataError('INVALID_INPUT')` (`401`), с обязательным прогоном существующих тестов `apps/api/tests/telegram-initdata.test.ts` и `apps/api/tests/telegram-auth-*.test.ts`.

---

## 6. Исходящая доставка `P07-05a/05b` и учёт разрешений

### 6.1. `OutboundChannelAdapter.send`

Вызывает `sendMessage` (или `sendRichMessage` для интерактивных уведомлений со ссылкой на карточку заявки) с таймаутом из `AbortSignal` worker’а (`NotificationTimingConfig.sendTimeoutMs` из [ports.ts:148-198](../apps/api/src/notifications/ports.ts#L148)).

| Ответ Telegram Bot API | `SendOutcome` | `failureKind` | `externalMessageId` | Побочный эффект по правам |
|---|---|---|---|---|
| `200 OK`, `ok: true`, `result.message_id` | `'SENT'` | `null` | `String(result.message_id)` | — |
| `429`, `parameters.retry_after` | `'FAILED'` | `'RATE_LIMIT'` | `null` | `retryAfterMs = retry_after * 1000` |
| `403 Forbidden` (bot blocked / user deactivated / chat not found) | `'FAILED'` | `'BLOCKED'` | `null` | Через общий модуль `channels/shared/endpoints.ts`: под `p07_endpoint_lock_key(connectionId, subject)` вызывает `ensureChannelEndpoint(client, { connectionId, subject }): Promise<string>` (без `endpoint_bindings`) и `recordEndpointPermissionEvent(client, input)` (`permissionState: 'DENIED'`, `sourceKind: 'SEND_BLOCKED_403'`, монотонная `source_epoch` в мс `GREATEST(COALESCE(current.source_epoch, 0) + 1, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)`), атомарно обновляя `channel_permission_events` и `channel_endpoint_permissions`. **`channel_endpoints.state` НЕ меняется!** |
| `400 Bad Request` (невалидный payload/chat) | `'FAILED'` | `'PERMANENT'` | `null` | — |
| `5xx` (если гарантированно не доставлено до соединения) | `'FAILED'` | `'TEMPORARY'` | `null` | — |
| Таймаут `AbortError` / обрыв сокета после отправки | `'UNKNOWN'` | `'UNKNOWN_OUTCOME'` | `null` | — |

### 6.2. `queryDelivery` и `capabilities`

- `capabilities()` возвращает:
  - `contactProof`: `{ available: true, methods: ['TG_CONTACT_REQUEST'], requiresPrivateChat: true, requiresUserAction: true, requiresSignedLaunchParams: false }`;
  - `dedupe`: `{ key: ['connectionId', 'update_id'], monotonic: false, scope: 'CONNECTION' }`;
  - `answer`: `{ supported: true, tokenTtlSeconds: 10 }`;
  - `send`: `{ maxBytes: 4096, idempotency: 'NONE' }`;
  - `deliveryStatusQuery: false`, `reconciliationKeySupport: false`, `rateLimitHints: true`.
- `queryDelivery` всегда возвращает `'UNKNOWN'` (и не вызывается worker’ом, так как `canReconcileAdapter` в [handler.ts:159-165](../apps/api/src/notifications/handler.ts#L159-L165) проверяет `deliveryStatusQuery && reconciliationKeySupport`).

---

## 7. Обязательные тесты (композиция `T`, без пропусков)

Все тесты запускаются без `skip`/`todo`, без реальных токенов и без сети:

| Файл теста | Проверяемые инварианты и сценарии |
|---|---|
| `apps/api/tests/p07-tg-webhook.test.ts` | `POST /channels/telegram/webhook/:connectionId`: проверка `X-Telegram-Bot-Api-Secret-Token` (активная + ротируемая ревизии), `401` при неверном секрете, `413` при превышении размера тела, `403`/`404` (без `503`) для неизвестного/`SUSPENDED`, игнорирование не-приватных чатов (`event_kind = 'LIFECYCLE'` + `state = 'IGNORED'`), защита `int64` > `MAX_SAFE_INTEGER` |
| `apps/api/tests/p07-tg-inbox-db.test.ts` | Дедупликация `(connection_id, update_id)`, crash-recovery после `200 OK` webhook, немедленное затирание `proof_*`/`text_*` в `PROCESSED`/`IGNORED` (`D106`), отказ при попытке `PROCESSED` без очистки, `channel_inbox_purge_retention` (7 сут PII / 30 сут dedupe) |
| `apps/api/tests/p07-tg-contact-proof.test.ts` | `TG_CONTACT_REQUEST`: собственный контакт (`contact.user_id === from.id === subject`) принимается; чужой контакт, контакт без `user_id` и текст → `403 CHANNEL_PROOF_REQUIRED`; просроченный контакт (`fresh: false`) проходит `decodeP07ChannelProof` и возвращает `409 CHANNEL_PROOF_STALE` |
| `apps/api/tests/p07-tg-living-card.test.ts` | Рендер `Single Living Card` (Bot API 10.5, `D110–D111`, `TG-P1-1`): `EDIT` на кнопках без контакта vs принудительный `REISSUE_WITH_CLEANUP` на всех экранах с `REQUEST_CONTACT` (`ReplyKeyboardMarkup` + `InputRichBlockButtons`) и `reply_markup: { remove_keyboard: true }` после `message.contact`, `Anchor-Down Reissue` при сообщении клиента ниже карточки и дебаунс серии фото `800–1000 мс`, `InputRichBlockTable` (`is_compact`), `InputRichBlockExpandableBlockQuotation`, цветовая дисциплина `≤ 1` акцентная кнопка, 6 тумблеров `Е4` (`addressVisible`, `contactsVisible`, `filesVisible`, `messagesVisible`, `manageAllowed`, `notifyOthers` с `If-Match: "p07s-..."` и `RevocationJournalPort.prepare`), вкладки «Обзор / Подробности», `CopyTextButton`, `sendRichMessageDraft`/`sendMessageDraft`, `answerCallbackQuery` (`≤ 400 мс`), мягкое автообновление на устаревшем токене вместо `409`/`412`, `getMe`/`setMySettings`, `callback_data` ≤ 64 байт |
| `apps/api/tests/p07-tg-intake-a1-a2.test.ts` | Однотокеновые `/start link_<token>` (`resolveChannelLinkIdByToken` → `claimChannelLink` без завершения привязки в боте) и `/start phone_<token>` (`resolvePhoneLinkByToken` → `{ invitationId, ifMatch }` для `А3`) с хранением контекста `A1_CLAIM`/`G1_INVITE`/`A3_BIND` в `channel_intake_builder_states` между `/start` и `message.contact`; 3-шаговый конструктор `А2` + Превью (`D114`, `TG-P1-4`): `P07ChannelForm` без `cityId`/`name` (`SINGLE_CITY`, имя в `P07ChannelContext.displayName`, «Другой бренд» без `brandId` в `modelText`/`description`, окна визита `<= 8h` `.000Z`), свёрнутые поля `➕ Добавить детали (по желанию)`, живой поиск по 2–3 буквам, ориентир «от … до … ₽» + плашки `⚡ ЭКСПРЕСС` / `🌆 ВЕЧЕР` / `🌙 НОЧЬ`, сохранение зашифрованного `P07ChannelProof` в `channel_intake_builder_states` вплоть до `submitChannel` (с `draftId` и без фото) и немедленный scrub |
| `apps/api/tests/p07-tg-files-04c.test.ts` | `getFile` скачивание: allowlist `api.telegram.org`, `redirect: 'error'`, обрыв > 10 МБ, отсутствие `bot<token>`/`file_path` в `SafeLogger`; публикация очищенных `JPEG / PNG / WebP` (отклонение PDF по `Q04c-5`); открепление `detachClientRequestFile` (`computeCardCommandETag`, подтверждение `style: 'danger'`) из `REQUEST_DETAIL`; все 5 маршрутов `/api/v1/channels/telegram/miniapp/files/*` (`bootstrap` по `#ui=<actionToken>&c=<connectionId>`, `400` на `requestHandle`/`requestId` в query, удаление `sourceKind`, `metadata`, `claims`, `content`, `release` с `keepalive: true`), строгий RFC 8259 сканер `verifyInitData` с границей `1n <= id <= INT64_MAX` (защита от спуфинга подстрок и PostgreSQL `22003` в `TelegramAuthService`) и отказ после отзыва согласия |
| `apps/api/tests/p07-tg-outbound-permissions.test.ts` | `OutboundChannelAdapter.send`: `200` → `SENT`, `429` → `RATE_LIMIT`, таймаут → `UNKNOWN`, `403` → `BLOCKED` + обратимый `DENIED` через `ensureChannelEndpoint(client, { connectionId, subject })` и `recordEndpointPermissionEvent` (при этом `channel_endpoints.state` остаётся `'ACTIVE'`), последующий вход в чат → `ALLOWED`, интеграция с `ChannelLinkPorts.permits`, `notifications/routing.ts`, `notifications/settings.ts:46-120`, `handleInquiryReplyPhaseA` и `handleMembershipNoticePhaseA` |
| `apps/api/tests/p07-tg-maintenance.test.ts` | Режим `MAINTENANCE` (`Ж2`, `D112`): домен не вызывается, отправляется `MAINTENANCE_STUB` с кнопкой `OPEN_LINK` на посадочную страницу `/channels` |

Дополнительно обязательно прогоняются регрессионные тесты `R`-поверхности: `apps/api/tests/telegram-initdata.test.ts`, `apps/api/tests/telegram-auth-*.test.ts`, `apps/api/tests/p05-release-composition.test.ts` и `node apps/api/scripts/build-release.mjs`.
