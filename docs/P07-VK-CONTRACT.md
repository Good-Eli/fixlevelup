# P07-VK — контракт реализации клиентского адаптера VK

**Редакция 1.4 · 04.12.2026 · принят владельцем 04.12.2026; готов к началу написания кода (автономная композиция `T` поверх `P07-ADAPTER-CORE`).**
Основание — [P07-VK-SPEC](P07-VK-SPEC.md) (ред. `1.4`), [общий контракт адаптеров](P07-ADAPTER-CONTRACT.md) (ред. `0.11`), [P07-STORE-SPEC](P07-STORE-SPEC.md) / [P07-STORE-CONTRACT](P07-STORE-CONTRACT.md) (ред. `1.4`), [факты платформ §3](P07-PLATFORM-FACTS.md#3-vk), [ядро контракта](P07-CORE-CONTRACT.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [DECISIONS D19–D24, D55, D60–D61, D68, D88–D92, D104–D108, D110–D114](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026).

---

## 0. Область действия, базовый срез `P07-ADAPTER-CORE` и ключевые решения

1. **Опора на `P07-ADAPTER-CORE` и независимость от других ботов (D108).** `P07-VK` разрабатывается поверх принятого среза **`P07-ADAPTER-CORE`** (следующего за [P07-STORE](P07-STORE-SPEC.md) ред. `1.4`, миграция `043`), который уже поставляет:
   - миграцию **`044`** (`20261208000100_p07_channel_adapter_runtime`: таблицы `channel_inbox`, `channel_permission_events`, `channel_endpoint_permissions`, `channel_living_cards`, `channel_ui_actions`, `channel_intake_builder_states`) и обновлённые пины `p07-profile-catalog.ts`;
   - общий пакет `apps/api/src/channels/shared/` (`ChannelInlineCipher`, `ensureChannelEndpoint(client, { connectionId, subject })`, `recordEndpointPermissionEvent(client, input)`, базовый движок и дизайн-токены `Single Living Card` с кнопкой `OPEN_LINK`, коалесценцию и типографику `renderVkFormattedText`);
   - ядровые дельты (`decodeP07ChannelProof`, `AdapterCapabilities.contactProof.methods`, 6 закрытых литералов `channel_*` в `SafeLogger`, интеграцию `channel_endpoint_permissions` в `channel-link.ts` и `notifications/{routing,settings,handler}.ts`); при этом весь каталог `"src/channels"` целиком остаётся исключённым из релизной композиции `R` (`"src/channels"` в `apps/api/tsconfig.build.json` `exclude` и `'channels'` в `apps/api/scripts/build-release.mjs` `prohibited`), а `p05-release-composition.test.ts` остаётся нетронутым и зелёным до финального переключения релиза (`P07-MAX-LIVE` Mode B);
   - публичную клиентскую мини-страницу выбора канала **`${webPublicOrigin}/channels`** (`apps/web/app/channels/page.tsx`, D112) и единую шторку `apps/miniapp` (D113).
   Благодаря этому `P07-VK`, `P07-MAX` и `P07-TG` полностью независимы друг от друга.
2. **Изоляция `T` без сторонних SDK (D107).** `P07-VK` реализуется исключительно поверх встроенных средств Node.js 24 (`fetch`, `AbortSignal.timeout`, `node:crypto`) без добавления сторонних VK-SDK в `package.json` / `pnpm-lock.yaml`. Инженерная приёмка проходит в композиции `T` с управляемым транспортным портом / локальным mock-сервером VK API без сетевого выхода.
3. **Строгий режим D105 (`VK_MINIAPP_CONTACT` отключён) и переход на `/channels` (D112).** Согласно `D21`, `D22`, `D105`, `packages/p03-contracts/src/p07.ts` (`P07_ACCEPTED_PROOF_METHODS.VK = []`), ограничению БД `channel_proofs_vk_disabled_check CHECK (method <> 'VK_MINIAPP_CONTACT')` и `apps/api/src/requests/intake/channel-link.ts:501-502` (`CHANNEL_NOT_READY` для `choice.provider === 'VK'`), в `P07-VK` **запрещены** любые доменные команды, требующие подтверждённого номера (`А1` по `ref`, `А2`, `Б2/Б3/Б3.1`, `Г3`, `А3`, групповые операции и обратный звонок с подтверждением номера). При попытке их вызова адаптер не создаёт `channel_proofs` или `endpoint_bindings` и рендерит в Living Card тёплый сервисный экран `D105_NOTICE` с кнопкой `open_link` (`OPEN_LINK` в `LivingCardButton`) на человекочитаемую посадочную страницу **`${webPublicOrigin}/channels`** (которая сама читает `/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION`), а не на сырой JSON-эндпоинт API.

---

## 1. Архитектура модулей и размещение в репозитории

Структура модулей `P07-VK` в `apps/api/src/channels/vk/` поверх общих примитивов `apps/api/src/channels/shared/`:

| Модуль | Назначение |
|---|---|
| `apps/api/src/channels/vk/vk.types.ts` | Строгие DTO событий Callback API `v = "5.199"`, `VkFormatData` (`version: 1`, UTF-16 `items`), клавиатур (`inline: true`), `messages.edit`, `messages.send`, `messages.sendMessageEventAnswer`, ошибок VK |
| `apps/api/src/channels/vk/vk.codec.ts` | Закрытый парсер/валидатор входящего JSON Callback API (включая декодированный JSON-объект `message_event.object.payload` и `message_allow`/`message_deny` без timestamp), constant-time проверка `secret`, строгий `verifyVkLaunchParams` (RFC 3986, запрет дублей, `vk_app_id`, `vk_ts`) |
| `apps/api/src/channels/vk/vk.format.ts` | Тонкий VK wire-адаптер поверх `channels/shared/typography.ts` (`renderVkFormattedText` с безопасной деградацией `'code'` без сырого Markdown) и сериализация `format_data` (`version: 1`, `bold`/`italic`/`url` в **UTF-16 code units**) |
| `apps/api/src/channels/vk/vk.http.ts` | HTTP-контроллер `POST /channels/vk/callback/:connectionId` (plaintext `"ok"` / `confirmationToken`, лимит тела `256 KiB`, таймауты) |
| `apps/api/src/channels/vk/vk.inbox.ts` | Запись и дедупликация в `foundation.channel_inbox` (`dedupe_key = 'vk:' \|\| event_id`, канонические непустые `subject` / `chat_address` и терминальная очистка ПД-полей по D106) |
| `apps/api/src/channels/vk/vk.living-card.ts` | Движок «Живого пульта» стандарта «Спокойный премиум-сервис» (`D110–D114`): `format_data`, `Anchor-Down Reissue` (`EDIT` на `message_event`, `REISSUE_WITH_CLEANUP` на `message_new`), 24ч окно + `909`, лимиты клавиатуры (`<= 6` рядов, `<= 10` кнопок, `row.some(isOpenLink) => row.length <= 2`, `maxCallbackDataBytes: 255`, 1 `primary`), экраны `D105_NOTICE` / `HELP` / `MAINTENANCE_STUB` |
| `apps/api/src/channels/vk/vk.permissions.ts` | Тонкая обвязка обработки `message_allow` / `message_deny` и реактивного `901`/`902`/`7` поверх общих `ensureChannelEndpoint(client, { connectionId, subject })` и `recordEndpointPermissionEvent(client, input)` из `channels/shared/endpoints.ts` (без дублирования SQL) |
| `apps/api/src/channels/vk/vk.adapter.ts` | Реализация `Adapter` (`apps/api/src/notifications/ports.ts`): `send` (разбор микро-AST `FormattedText` или жирный заголовок `FixLevelUp` для стабильного `format_data` + детерминированный `random_id`), `queryDelivery`, `capabilities`, классификация ошибок `901`/`902`/`7`/`6`/`9`/`1`/`10` |
| `apps/api/src/channels/vk/vk.client.ts` | Тонкий HTTPS-клиент поверх `fetch` + `AbortSignal.timeout` к `https://api.vk.com/method/` (`v = "5.199"`), `redirect: 'error'`, подменяемый транспортом в `T` |

*(Задел будущей эволюции после `Q22`: модуль `apps/api/src/channels/vk/vk.miniapp-files.ts` для отзываемых файловых потоков `04c` — очищенных фото `JPEG / PNG / WebP` по `Q04c-5` — в шторке `apps/miniapp` будет опираться напрямую на `verifyVkLaunchParams` из §8 без переделки криптографического слоя.)*

---

## 2. Входящий транспорт Callback API (`POST /channels/vk/callback/:connectionId`)

### 2.1. HTTP-контракт маршрута

- **Метод и путь:** `POST /channels/vk/callback/:connectionId`
- **Заголовки / ограничения:**
  - `Content-Type: application/json` (с опциональным `charset=utf-8`);
  - максимальный размер тела: `256 KiB` (`262 144` байт; превышение → HTTP `413` без разбора JSON);
  - таймаут чтения и синхронного ACK: `5 000 мс` (с запасом до платформенного порога VK).
- **Ответы:**
  - `confirmation` при валидных `connection` (`ACTIVE`), `group_id` и `secret`: HTTP `200`, `Content-Type: text/plain; charset=utf-8`, тело = точный `confirmationToken` подключения.
  - Рабочее событие (новое или дубликат с тем же `payload_sha256`, или конфликт с тем же `event_id`): HTTP `200`, `Content-Type: text/plain; charset=utf-8`, тело = точная строка `"ok"` (без кавычек, без `\n` или JSON-обёртки).
  - Невалидный `:connectionId` (не UUID), неизвестное подключение, `provider !== 'VK'`, несовпадение `environment`: не-повторяемый HTTP `404` (пустое тело / безопасный код без деталей).
  - Неверный `secret` Callback API (constant-time `timingSafeEqual` по UTF-8 буферам): немедленный HTTP `401` без обращения к `channel_inbox`.
  - Неверный `group_id` или `connection.state === 'SUSPENDED'`: не-повторяемый HTTP `403` (никогда `503`; для `confirmation` при `SUSPENDED` токен подтверждения **никогда не отдаётся**).
  - Некорректный JSON или неподдерживаемая структура события: HTTP `400` без отражения тела в ответе и без записи сырого тела в `SafeLogger`.

### 2.2. Проверка подлинности (`group_id`, `secret`, `v`) и конфигурация

```ts
export interface VkConnectionConfig {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly groupId?: string;                         // десятичная строка, идентификатор сообщества VK (ConnectionSecretMaterial.groupId)
  readonly activeWebhookSecrets: readonly string[];   // активная и ротируемая ревизии из хранилища секретов
  readonly confirmationToken: string;
  readonly apiVersion: '5.199';
  readonly accessToken: string;                      // только для исходящих вызовов / редактирования
  readonly webPublicOrigin: string;                  // базовый https:// origin сайта (для кнопки OPEN_LINK -> ${webPublicOrigin}/channels по D112)
  readonly expectedAppId?: string;                   // десятичная строка vk_app_id для verifyVkLaunchParams
  readonly appSecret?: string;                       // секрет Mini App для verifyVkLaunchParams (будущий vk.miniapp-files.ts / 04c)
}
```

Правила проверки:
1. `connectionId` валидируется строгим UUID-форматом до обращения к БД.
2. По `connectionId` читается строка `foundation.channel_connections` и `foundation.channel_connection_controls` (`maintenance`). Если `state !== 'ACTIVE'` (включая `SUSPENDED`), запрос отклоняется с не-повторяемым `403`/`404` (никогда `503`) до выдачи `confirmationToken` или записи в `channel_inbox`.
3. `event.group_id` обязан быть безопасным положительным целым числом (`Number.isSafeInteger(event.group_id) && event.group_id > 0 && config.groupId !== undefined && String(event.group_id) === config.groupId`; при несовпадении — `403`).
4. `event.secret` сравнивается со всеми элементами `config.activeWebhookSecrets` (при непустом списке) с помощью `timingSafeEqualUtf8(actual, expected)`:
   - оба значения кодируются в `Buffer.from(str, 'utf8')`;
   - при разной длине буферов выполняется константно-временное сравнение SHA-256 дайджестов + возвращается `false` (исключается утечка длины секрета по времени; HTTP-ответ `401`).
5. Поле `event.v` (если передано платформой): допускается `"5.199"` (при несовпадении мажорной/минорной версии возвращается `400` с техническим событием `SafeLogger`, без доменной обработки).

### 2.3. Поддерживаемые типы событий Callback API `5.199` (реальная схема `object`)

| `type` | `event_kind` в `channel_inbox` | Реальные поля `object` в VK `5.199` и канонические `subject` / `chat_address` | Действие |
|---|---|---|---|
| `confirmation` | *не пишется в `channel_inbox`* (`HANDSHAKE`) | — | Никогда не записывается в `foundation.channel_inbox`; возврат `confirmationToken` при `ACTIVE` + верных `group_id`/`secret` |
| `message_new` | `MESSAGE` | `message: { date: number, from_id: number, id: number, conversation_message_id: number, peer_id: number, text: string, payload?: string, ref?: string, attachments?: unknown[] }`, `client_info`; `subject = String(from_id)`, `chat_address = String(peer_id)` | Обработка в Living Card с **`Anchor-Down Reissue` (`REISSUE_WITH_CLEANUP`)** при `from_id > 0` и личном диалоге `peer_id === from_id` |
| `message_event` | `CALLBACK` | `user_id: number`, `peer_id: number`, `event_id: string`, `conversation_message_id?: number`, **`payload: Record<string, unknown> \| string`** *(VK `5.199` присылает уже декодированный JSON-объект!)*; `subject = String(user_id)`, `chat_address = String(peer_id)` | Мгновенное квитирование `messages.sendMessageEventAnswer` + обновление Living Card **на месте (`EDIT`)** |
| `message_allow` | `PERMISSION` | `user_id: number`, `key?: string` *(без timestamp!)*; `subject = String(user_id)`, **`chat_address = String(user_id)`** | Через `shared/endpoints.ts`: `ensureChannelEndpoint` + `recordEndpointPermissionEvent` (`ALLOWED` / `WEBHOOK_ALLOW`, `source_epoch` из `received_at`) |
| `message_deny` | `PERMISSION` | `user_id: number` *(без timestamp!)*; `subject = String(user_id)`, **`chat_address = String(user_id)`** | Через `shared/endpoints.ts`: `ensureChannelEndpoint` + `recordEndpointPermissionEvent` (`DENIED` / `WEBHOOK_DENY`, `source_epoch` из `received_at`, без `REVOKED` на `channel_endpoints`) |
| Любой иной `type` | `LIFECYCLE` (`state = 'IGNORED'`) | Системное/неизвестное событие: **`subject = 'system'`**, **`chat_address = 'group:' + config.groupId`** (или `'system'`) | Идемпотентный ACK `"ok"`, вставка `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'` с `processed_at = pg_catalog.clock_timestamp()` и `pii_scrubbed_at = pg_catalog.clock_timestamp()`, без побочных эффектов |

**Важная особенность `payload` в VK `5.199`:**
- В `message_new.object.message.payload` (при нажатии старых текстовых кнопок) платформа передаёт **JSON-строку**.
- Во входящем `message_event.object.payload` (при нажатии `callback`-кнопки inline-клавиатуры) VK Callback API `5.199` передаёт **уже декодированный JSON-объект** (например, `{ v: 1, a: "help", t: "..." }`), хотя при отправке клавиатуры в `messages.send`/`messages.edit` поле `button.action.payload` обязано быть **строкой** (`JSON.stringify(...)`). Парсер `vk.codec.ts` обязан принимать `object` напрямую (и поддерживать `string` как безопасный резерв).

**Групповые чаты, сообщества и системные события (`P2-4`):**
- Ограничения `channel_inbox_subject_check` и `channel_inbox_chat_address_check` требуют непустых непробельных строк длиной `1..160`, а `channel_inbox_processed_check` и `channel_inbox_terminal_scrub_check` требуют одновременного заполнения `processed_at` и `pii_scrubbed_at` (при `NULL` во всех колонках `proof_*`/`sender_link_*`/`text_*`), когда строка сразу вставляется со `state = 'IGNORED'`.
- Поэтому: на `message_allow`/`message_deny` всегда передаётся `chat_address = String(user_id)`; если в `message_new` `from_id <= 0` (сообщение от имени сообщества/бота) или `peer_id !== from_id` (групповая беседа, `peer_id >= 2000000000`), либо пришло неизвестное/системное событие без личного пользователя, запись вставляется с каноническими непустыми fallback-значениями `subject = 'system'`, `chat_address = 'group:' + config.groupId` (или `'system'`), `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'`, `processed_at = pg_catalog.clock_timestamp()`, `pii_scrubbed_at = pg_catalog.clock_timestamp()` (никогда `event_kind = 'IGNORED'`) и не запускает клиентский сценарий.

---

## 3. Дедупликация в `channel_inbox` (`044`) и очистка ПД (D106)

### 3.1. Ключ дедупликации и `payload_sha256`

Для каждого рабочего события VK Callback API `v = "5.199"` обязательно наличие `event_id` (непустая строка длиной `1..128`).
- `external_event_id = event.event_id`
- `dedupe_key = "vk:" + event.event_id` (длина `<= 131`, укладывается в `varchar(200)`)
- `payload_sha256 = sha256Hex(rawBodyBytes)` (64 lowercase hex-символа)

В транзакции приёма рабочих событий (`MESSAGE`, `CALLBACK`, `PERMISSION`):
```sql
INSERT INTO foundation.channel_inbox (
    id, connection_id, environment, subject, chat_address, external_event_id,
    event_kind, dedupe_key, payload_sha256, received_at, state
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, pg_catalog.clock_timestamp(), 'RECEIVED')
ON CONFLICT (connection_id, dedupe_key) DO NOTHING
RETURNING id, received_at;
```
*(Для системных/групповых/неизвестных событий с `event_kind = 'LIFECYCLE'` и немедленным терминальным `state = 'IGNORED'` в тот же `INSERT` передаются канонические непустые `subject = 'system'`, `chat_address = 'group:' || groupId` (или `'system'`) и штампы `processed_at = pg_catalog.clock_timestamp()`, `pii_scrubbed_at = pg_catalog.clock_timestamp()`).*
- Если `INSERT` вернул строку → событие новое (`received_at` сохраняется как серверная метка приёма), выполняется обработка и ответ `"ok"`.
- Если `INSERT` не вернул строку → читается существующая строка `(state, payload_sha256)`:
  - если `payload_sha256` совпадает → дубликат доставки, сразу возвращается `"ok"` без повторного вызова Living Card или `vk.permissions`;
  - если `payload_sha256` отличается → коллизия/подмена `event_id`: пишется безопасное событие `SafeLogger` (`channel_webhook_rejected`, без ПД), доменное действие **не** выполняется, возвращается `"ok"`.

### 3.2. Очистка персональных данных (D106)

1. При переходе строки `foundation.channel_inbox` в `PROCESSED` или `IGNORED` (в той же транзакции) выставляется `processed_at = pg_catalog.clock_timestamp()`, `pii_scrubbed_at = pg_catalog.clock_timestamp()`, а **все** колонки `proof_*` (11 колонок), **все** колонки `sender_link_*` (4 колонки) и **все** колонки `text_*` (6 колонок) принудительно устанавливаются в `NULL` (`channel_inbox_terminal_scrub_check`).
2. Для строк, застрявших в `RECEIVED` или `FAILED`, фоновая функция `foundation.channel_inbox_purge_retention` обнуляет ПД-ячейки не позднее `received_at + interval '7 days'` (`D13`, `D106`), а обезличенные записи дедупликации удаляет через `30 days`.

---

## 4. UX, типографика `format_data` и движок «Живого пульта» (`D104`, `D110–D114`)

### 4.1. Нативное форматирование `format_data` поверх `channels/shared/typography.ts` (`vk.format.ts`, `P2-2`)

В VK сообщения с сырыми звёздочками `**текст**` или обратными кавычками выглядят неряшливо, так как платформа рендерит стили только через JSON-структуру `format_data`. Чтобы исключить дублирование типографического компилятора, `vk.format.ts` реализуется как тонкий VK wire-адаптер поверх общей функции `renderVkFormattedText` из `channels/shared/typography.ts` (`P07-ADAPTER-CONTRACT §2.7`):

```ts
export type VkFormatItemType = 'bold' | 'italic' | 'underline' | 'url';

export interface VkFormatItem {
  readonly type: VkFormatItemType;
  readonly offset: number;   // индекс начала СТРОГО в UTF-16 code units (JS string.length)!
  readonly length: number;   // длина диапазона СТРОГО в UTF-16 code units (> 0)!
  readonly url?: string;     // обязательно только при type === 'url' (абсолютный https:// URL)
}

export interface VkFormatData {
  readonly version: 1;
  readonly items: readonly VkFormatItem[];
}
```

**Инварианты `vk.format.ts` и `renderVkFormattedText`:**
1. **`offset` и `length` считаются исключительно в UTF-16 code units** (то есть через стандартное свойство `str.length` в JavaScript, а **не** в байтах UTF-8 `Buffer.byteLength` и **не** в Unicode code points `[...str].length`!). Суррогатная пара эмодзи (например, `🛠` или `🟢`) занимает `2` UTF-16 code units — смещение следующего за ней жирного заголовка сдвигается ровно на `2`.
2. **Безопасная деградация `'code'`:** поскольку схема VK `format_data` `version: 1` не содержит отдельного типа моноширинного кода, узлы `{ kind: 'code', text }` из микро-AST `FormattedText` аккуратно деградируются в `renderVkFormattedText` без вставки сырых обратных кавычек `` ` `` (как чистый plain/выделенный сегмент с корректным сдвигом UTF-16 курсора).
3. Если `items.length > 0`, в параметры запроса VK API (`messages.send` / `messages.edit`) передаётся `format_data: JSON.stringify({ version: 1, items })`. Пустые (`length <= 0`) или выходящие за `text.length` диапазоны запрещены.
4. Пользовательский текст в сообщение не подставляется в виде разметки — любые динамические вставки добавляются как plain-сегменты, сдвигающие UTF-16 курсор без порождения `items`.

### 4.2. Клавиатура `inline: true`, жёсткие лимиты VK и цветовая дисциплина (`D111`)

```ts
export type VkButtonColor = 'primary' | 'positive' | 'negative' | 'secondary';

export interface VkInlineCallbackButton {
  readonly action: {
    readonly type: 'callback';
    readonly label: string;        // 1..40 символов (усечение с «…» на этапе сборки)
    readonly payload: string;      // JSON.stringify({ v: 1, a: actionKind, t: opaqueToken }) <= 255 байт UTF-8
  };
  readonly color: VkButtonColor;
}

export interface VkInlineLinkButton {
  readonly action: {
    readonly type: 'open_link';
    readonly label: string;        // 1..40 символов
    readonly link: string;         // абсолютный https:// URL (напр. ${webPublicOrigin}/channels)
  };
  // ВАЖНО: поле color для open_link в VK API 5.199 ЗАПРЕЩЕНО (иначе ошибка 100 Invalid keyboard)!
}

export interface VkInlineKeyboard {
  readonly inline: true;
  readonly buttons: ReadonlyArray<ReadonlyArray<VkInlineCallbackButton | VkInlineLinkButton>>;
}
```

**Жёсткие ограничения `LivingCardCapabilities` и валидатора клавиатуры VK (`P2-3`):**
- `maxRows = 6` (не более 6 рядов кнопок в `inline: true` сообщении);
- `maxTotalButtons = 10` (не более 10 кнопок суммарно на всё сообщение);
- `maxButtonsPerRow = 5` для обычных `callback`-кнопок и дополнительное ограничение VK для ссылочных кнопок: **`row.some(isOpenLink) => row.length <= 2`** (любой ряд, содержащий хотя бы одну кнопку `type: 'open_link'`, содержит не более 2 кнопок);
- `maxCallbackDataBytes = 255` (`Buffer.byteLength(payload, 'utf8') <= 255` байт), `label.length <= 40` символов;
- **Сетка будущих тумблеров `Е4` (после `Q22`):** 6 тумблеров видимости группового доступа раскладываются в компактную матрицу **`2 столбца × 3 ряда`** (6 кнопок) + 1 нижний ряд навигации («← К заявке» / «Готово») = 4 ряда и 7–8 кнопок, идеально укладываясь в лимит `6 рядов / 10 кнопок`;
- **Правило одного акцента (`D111`):** на одном экране допускается **не более одной кнопки `color: 'primary'`** (главное целевое действие). Все остальные `callback`-кнопки используют спокойный нейтральный `color: 'secondary'`; `color: 'negative'` разрешён исключительно на экране подтверждения отмены/удаления; для `OPEN_LINK` из `LivingCardButton` генерируется `type: 'open_link'` без поля `color`.

### 4.3. `Anchor-Down Reissue` (`D110`), `peer_ids` и 24-часовое окно VK

Состояние карточки диалога `(connection_id, chat_address)` (`chat_address = String(peer_id)`) хранится в `foundation.channel_living_cards` (`platform_msg_id`, `screen_kind`, `state_version`, `editable_until`, `last_rendered_at`) и обновляется строго по **out-of-tx протоколу** (`P07-ADAPTER-CONTRACT §2.3`, без удержания соединения БД на время `fetch`):

1. **Выбор режима обновления по источнику события (`D110`):**
   - **Клик кнопки (`message_event`) → `EDIT` на месте:** если карточка существует и `now < editable_until` (`last_rendered_at + 23h50m`), адаптер вызывает `messages.edit` (`peer_id`, `conversation_message_id` из `platform_msg_id`, `message`, `format_data`, `keyboard`). При успехе `state_version` увеличивается на `1`, а исходный `editable_until` сохраняется.
   - **Сообщение от самого клиента (`message_new`) → `REISSUE_WITH_CLEANUP` (`Anchor-Down Reissue`):** поскольку реплика клиента уже добавилась в конец чата ниже прежнего пульта, редактирование старой карточки наверху заставило бы клиента скроллить вверх. Поэтому адаптер:
     1) снимает клавиатуру с прежней карточки наверху вызовом `messages.edit` с тем же текстом/`format_data` и пустой клавиатурой `JSON.stringify({ inline: true, buttons: [] })` (ошибки `909` / `15` / `917` при очистке старой клавиатуры безопасно игнорируются);
     2) отправляет обновлённый пульт вниз под сообщением клиента через `messages.send` с `peer_ids: [String(peerId)]`, `message`, `format_data`, `keyboard` и новым `random_id`;
     3) сохраняет новую пару `cmid:message_id` в `platform_msg_id` и выставляет свежее окно `editable_until = now + interval '23 hours 50 minutes'`.
   - **Истечение 24ч окна (`now >= editable_until`) или коды `909` / `15` на `messages.edit`:** автоматически запускает тот же бесшовный `REISSUE_WITH_CLEANUP` со снятием старой клавиатуры и выпуском свежего пульта внизу.
   - *(При будущем включении `А2` после `Q22` для пачек фотографий используется общий коалесцер `800–1000 мс` из `channels/shared/`, чтобы перевыпустить карточку один раз под всей серией снимков).*
2. **Точный захват `conversation_message_id`:** `messages.send` **всегда** вызывается с `peer_ids: [String(peerId)]` (а не скалярным `peer_id`), чтобы VK `5.199` вернул массив `[{ peer_id, message_id, conversation_message_id }]`. Оба идентификатора кодируются в `platform_msg_id = "${conversation_message_id}:${message_id}"`.
3. **Квитирование `message_event` и мягкое самовосстановление (`D111`):**
   - Каждое нажатие `message_event` квитируется вызовом `messages.sendMessageEventAnswer` (`event_id`, `user_id`, `peer_id`, `event_data: JSON.stringify({ type: 'show_snackbar', text })`, `text <= 90` симв. UTF-16; целевой внутренний отклик `<= 400 мс`, HTTP-таймаут `5 000 мс`, лимит платформы `60 с`).
   - Если пользователь нажал кнопку на старом сообщении (`event.conversation_message_id !== activeCmid`) или токен `"t"` в `foundation.channel_ui_actions` истёк / уже использован, клиенту **никогда** не выводятся сухие ошибки `409`/`412`: адаптер показывает дружелюбный снэкбар `«Обновили пульт — актуальное меню внизу чата»` и при необходимости перевыпускает актуальный экран.

---

## 5. Эталонные экраны режима D105 и посадочная страница `/channels` (`D111`, `D112`)

До живой проверки `Q22` в боте VK задействованы три выверенных экрана стандарта «Спокойный премиум-сервис» (до 8–10 смысловых строк, жирные заголовки через `format_data`, переход на `${webPublicOrigin}/channels` вместо сырого JSON API):

### 5.1. Экран `D105_NOTICE` (старт диалога, переход по `ref` `А1`, попытка `А2`/`Б*`)

- **Текст и `format_data`:**
  - **Жирный заголовок (`bold`):** `FixLevelUp · Сервис бытовой техники`
  - Основной текст:
    `Здравствуйте! В сообществе ВКонтакте сейчас работают сервисные уведомления и справочная поддержка.`
    `Для безопасного оформления заявки и просмотра истории с защитой вашего номера выберите удобный способ связи на странице сервиса:`
  - *Курсивная подсказка (`italic`):* `Оформление в Telegram или на сайте займёт около минуты.`
- **Клавиатура (`inline: true`, 2 ряда, 2 кнопки):**
  - Ряд 1: `[ { type: 'open_link', label: '🌐 Выбрать способ связи', link: '${webPublicOrigin}/channels' } ]` *(из `LivingCardButton` `OPEN_LINK`, без `color`)*
  - Ряд 2: `[ { type: 'callback', label: 'ℹ️ Что доступно в ВК', payload: '{"v":1,"a":"HELP","t":"..."}', color: 'secondary' } ]`
- **Тост при переходе к справке / обновлении (`show_snackbar`):** `Открываем справку по каналу ВКонтакте`
- **Инвариант безопасности:** ни при `message_new` с `ref`, ни при нажатиях не вызываются `confirmChannelLink` / `submitChannel` / `decideContinuation`, в `endpoint_bindings` и `channel_proofs` не создаётся ни одной строки.

### 5.2. Экран `HELP` («Справка по каналу ВКонтакте»)

- **Текст и `format_data`:**
  - **Жирный заголовок (`bold`):** `FixLevelUp · Справка`
  - Основной текст:
    `• Подать новую заявку, прикрепить фото поломки и управлять деталями визита можно через сайт или Telegram-бот.`
    `• Управление разрешением на сообщения в ВК выполняется стандартной кнопкой меню сообщества в правом верхнем углу чата.`
    `• Чтобы вернуться на главный экран, нажмите кнопку ниже.`
- **Клавиатура (`inline: true`, 2 ряда, 2 кнопки):**
  - Ряд 1: `[ { type: 'open_link', label: '🌐 Перейти к оформлению заявки', link: '${webPublicOrigin}/channels' } ]`
  - Ряд 2: `[ { type: 'callback', label: '← На главный экран', payload: '{"v":1,"a":"MAIN","t":"..."}', color: 'primary' } ]` *(ровно одна `primary`-кнопка)*
- **Тост (`show_snackbar`):** `Возвращаемся на главный экран`

### 5.3. Экран `MAINTENANCE_STUB` (при `channel_connection_controls.maintenance = true`, `Ж2`)

- **Текст и `format_data`:**
  - **Жирный заголовок (`bold`):** `FixLevelUp · Техническое обслуживание`
  - Основной текст:
    `🟡 Канал ВКонтакте временно обновляется — мы скоро вернёмся в штатный режим.`
    `Если вопрос срочный, вы можете оставить заявку или выбрать другой открытый канал связи на сайте:`
- **Клавиатура (`inline: true`, 2 ряда, 2 кнопки):**
  - Ряд 1: `[ { type: 'open_link', label: '🌐 Открыть способы связи', link: '${webPublicOrigin}/channels' } ]`
  - Ряд 2: `[ { type: 'callback', label: '🔄 Проверить доступность', payload: '{"v":1,"a":"PING","t":"..."}', color: 'secondary' } ]`
- **Тост при `maintenance = true`:** `Обслуживание ещё продолжается — попробуйте чуть позже` (а после выключения `maintenance` нажатие `🔄 Проверить доступность` плавно переводит карточку на `D105_NOTICE` с тостом `Канал снова работает`).

---

## 6. Право связи (`message_allow` / `message_deny`), общие `endpoints.ts` и техобслуживание (`VK-02`, `VK-P1-1`, `P2-1`)

### 6.1. Использование общих `ensureChannelEndpoint` и `recordEndpointPermissionEvent` без дублирования SQL (`P2-1`)

В VK Callback API `5.199` события `message_allow` (`object = { user_id, key? }`) и `message_deny` (`object = { user_id }`) **не несут платформенного поля времени**, а триггер `foundation.channel_endpoint_permissions_guard()` (`044`) требует строгого возрастания `(NEW.source_epoch, NEW.occurred_at) > (OLD.source_epoch, OLD.occurred_at)` и `NEW.row_version = OLD.row_version + 1` (иначе ошибка `23514`).

Чтобы исключить дублирование SQL между адаптерами и расхождение сигнатур, модуль `vk.permissions.ts` делегирует работу каноническим функциям `channels/shared/endpoints.ts` (`P07-ADAPTER-CONTRACT §2.7`):
1. `const endpointId = await ensureChannelEndpoint(client, { connectionId, subject: String(userId) }): Promise<string>` — под транзакционной блокировкой `pg_advisory_xact_lock(foundation.p07_endpoint_lock_key(connectionId, subject))` идемпотентно создаёт/читает `foundation.channel_endpoints` (`state = 'ACTIVE'`, **без** создания `endpoint_bindings`);
2. `await recordEndpointPermissionEvent(client, input)` — в той же транзакции под `p07_endpoint_lock_key(connectionId, subject)`:
   - читает текущую строку `foundation.channel_endpoint_permissions` (`FOR UPDATE`, если существует) и вычисляет монотонную пару `(v_epoch, v_occurred_at)` от эталонной метки `v_ref_ts` (`inbox.received_at` для `WEBHOOK_ALLOW` / `WEBHOOK_DENY`, либо `pg_catalog.clock_timestamp()` для `SEND_BLOCKED_403`):
     `v_epoch = GREATEST(COALESCE(current_perm.source_epoch, 0) + 1, floor(extract(epoch FROM v_ref_ts) * 1000)::bigint)`, `v_occurred_at = v_ref_ts`;
   - вставляет запись в append-only журнал `foundation.channel_permission_events` (`permission_state`, `source_kind`, `source_epoch = v_epoch`, `occurred_at = v_occurred_at`, `inbox_id`);
   - выполняет защищённый upsert в `foundation.channel_endpoint_permissions` с `row_version = foundation.channel_endpoint_permissions.row_version + 1` и предикатом `WHERE (source_epoch, occurred_at) < (EXCLUDED.source_epoch, EXCLUDED.occurred_at)`, исключая `23514` при суб-миллисекундных переключениях и никогда не переводя `channel_endpoints.state` в `'REVOKED'`.

### 6.2. Режим технического обслуживания (`maintenance = true`, `VK-P1-1`)

Контроль `channel_connection_controls.maintenance` (`P07-06-CONTRACT §4.4`) строго разделён между входящим и исходящим контурами без дублирующей проверки внутри `VkAdapter.send`:
- **Входящий контур (`message_new` / `message_event`):** при `ChannelAvailability.read(client, connectionId) === 'MAINTENANCE'` (`maintenance = true`) `vk.living-card.ts` рендерит экран `'MAINTENANCE_STUB'` (§5.3) с кнопкой `OPEN_LINK` на `${webPublicOrigin}/channels` без вызова доменных команд;
- **Исходящий контур (`P07-05a/05b`):** нетерминальный `'DEFER'` обеспечивается **выше по потоку в Phase A** `notifications/handler.ts` при `checkPrimaryCommunicationRight === 'CHANNEL_MAINTENANCE'` — уведомление откладывается **до** вызова адаптера и **без инкремента `attempt_count`**. Сам `VkAdapter.send` повторно `maintenance` **не проверяет** (так как возврат `TEMPORARY` из `Adapter.send` привёл бы к обычному backoff через `OutboxStore` `RETRY_SQL` со сжиганием `attempt_count`, а не к нетерминальному `'DEFER'`).

---

## 7. Исходящая доставка (`Adapter` для P07-05), `format_data` и `random_id`

### 7.1. `AdapterCapabilities` для `P07Provider = 'VK'`

```ts
export const VK_ADAPTER_CAPABILITIES: AdapterCapabilities = Object.freeze({
  provider: 'VK' satisfies P07Provider,
  contactProof: {
    available: false,
    methods: [] as readonly ChannelProofMethod[], // дельта P07-ADAPTER-CORE
    requiresPrivateChat: true,
    requiresUserAction: true,
    requiresSignedLaunchParams: true,
  },
  dedupe: {
    key: ['connectionId', 'event_id'],
    monotonic: false,
    scope: 'CONNECTION',
  },
  answer: {
    supported: true,
    tokenTtlSeconds: 60,
  },
  send: {
    maxBytes: 4096,
    idempotency: 'PLATFORM_ID',
  },
  deliveryStatusQuery: false,
  reconciliationKeySupport: false,
  rateLimitHints: true,
});
```

### 7.2. Детерминированный ненулевой 32-битный `random_id` и стабильное заполнение `format_data` (`P2-2`)

VK `messages.send` (`v = "5.199"`) принимает `peer_ids: [String(peerId)]`, чистый текст `message`, `format_data` (UTF-16 `items` из `vk.format.ts` / `renderVkFormattedText`) и обязательный ненулевой знаковый `int32` `random_id`.

В `VkAdapter.send(route, message, signal)`:
1. Если тело уведомления несёт сериализованный микро-AST `FormattedText` JSON, адаптер разбирает его и передаёт в `renderVkFormattedText`; если передана обычная строка уведомления, адаптер формирует `FormattedText` с жирным заголовком `[bold('FixLevelUp'), plain('\n' + plainText)]`, благодаря чему параметр `format_data = JSON.stringify({ version: 1, items })` (UTF-16 `offset`/`length`) стабильно присутствует и во всех исходящих уведомлениях.
2. Значение `random_id` вычисляется детерминированно:

```ts
export function computeVkRandomId(connectionId: string, idempotencyRef: string): number {
  const digest = createHmac('sha256', connectionId).update(idempotencyRef, 'utf8').digest();
  const raw = digest.readInt32BE(0);
  return raw === 0 ? 1 : raw;
}
```

### 7.3. Матрица классификации ошибок `messages.send`

*(Примечание: возвращаемый адаптером `retryAfterMs` при `RATE_LIMIT` и `TEMPORARY` передаётся в `OutboxStore` `RETRY_SQL` для расчёта backoff следующей попытки.)*

| Ответ VK API / транспорта | Действие с `channel_permission_events` / `channel_endpoint_permissions` | `SendResult` |
|---|---|---|
| `{ response: [{ peer_id, message_id, conversation_message_id }] }` (`message_id > 0`) | — | `{ outcome: 'SENT', externalMessageId: String(message_id), retryAfterMs: null, failureKind: null }` |
| VK error `901` / `902` / `7` | Через `shared/endpoints.ts`: `ensureChannelEndpoint(client, { connectionId, subject })` + `recordEndpointPermissionEvent(client, input)` (`'DENIED'`, `SEND_BLOCKED_403`) по §6.1 | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'BLOCKED' }` |
| VK error `6` / `9` или HTTP `429` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: retryAfterMs ?? 2000, failureKind: 'RATE_LIMIT' }` |
| VK error `1` / `10` или HTTP `500..599` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: 5000, failureKind: 'TEMPORARY' }` |
| VK error `5` (auth) / `100` (bad params) / `917` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' }` |
| Сетевой таймаут (`AbortError`) / обрыв сокета | — | `{ outcome: 'UNKNOWN', externalMessageId: null, retryAfterMs: null, failureKind: 'UNKNOWN_OUTCOME' }` |

`queryDelivery(route, query)` всегда возвращает `'UNKNOWN'` без сетевых запросов (`deliveryStatusQuery: false`).

---

## 8. Строгий верификатор `verifyVkLaunchParams` и контур будущего `vk.miniapp-files.ts` (`VK-03`)

Для будущего модуля `apps/api/src/channels/vk/vk.miniapp-files.ts` (чтение очищенных фото `04c` `JPEG / PNG / WebP` по `Q04c-5` в шторке `apps/miniapp` по аналогии с TG/MAX) в `vk.codec.ts` реализуется строгий верификатор `verifyVkLaunchParams`:

```ts
export interface VerifyVkLaunchParamsOptions {
  readonly rawQuery: string;          // сырая query-строка без ведущего '?' (или с '?', снимается один раз)
  readonly appSecret: string;         // ConnectionSecretMaterial.appSecret
  readonly expectedAppId: string;     // строго ожидаемый vk_app_id (десятичная строка)
  readonly now: Date;
  readonly maxAgeSeconds?: number;    // по умолчанию 3600 (1 час)
  readonly futureSkewSeconds?: number;// по умолчанию 60
}

export interface VerifiedVkLaunchParams {
  readonly vkUserId: string;          // десятичная строка > 0
  readonly vkAppId: string;           // равен expectedAppId
  readonly vkTs: number;              // секунды Unix
  readonly params: Readonly<Record<string, string>>;
}
```

**Точный алгоритм проверки (без двусмысленности `URLSearchParams`):**
1. **Ручной разбор сырых пар и запрет дублей ключей:** `rawQuery` (после удаления единственного ведущего `'?'`, если есть) разбивается по `'&'`. Каждая пара `rawKey=rawVal` декодируется (`decodeURIComponent(part.replace(/\+/g, '%20'))` с перехватом `URIError`). Если **любой** ключ с префиксом `vk_` или ключ `sign` встречается более одного раза (попытка HTTP Parameter Pollution) → немедленный отказ `null`.
2. **Обязательные поля и проверка `vk_app_id` / `vk_ts`:**
   - `sign` обязан соответствовать `/^[A-Za-z0-9_-]{32,128}$/`;
   - `vk_user_id` и `vk_app_id` обязаны соответствовать `/^[1-9][0-9]{0,19}$/`;
   - **`vk_app_id === options.expectedAppId`** (иначе немедленный отказ — защита от переиспользования подписи другого Mini App);
   - **`vk_ts`** обязан соответствовать `/^[1-9][0-9]{9,10}$/`, переводится в секунды `tsSec = Number(vk_ts)` и проверяется окном свежести: `tsSec <= nowSec + futureSkewSeconds` и `nowSec - tsSec <= maxAgeSeconds` (иначе отказ).
3. **Точное RFC 3986 кодирование (совместимое с VK `rawurlencode`):**
   Все пары с ключами `key.startsWith('vk_')` сортируются лексикографически по кодам символов UTF-16 (`a < b ? -1 : a > b ? 1 : 0`) и сериализуются функцией:
   ```ts
   function encodeRfc3986(value: string): string {
     return encodeURIComponent(value).replace(
       /[!'()*]/g,
       (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
     );
   }
   ```
   Каноническая строка имеет вид `vk_k1=encodeRfc3986(v1)&vk_k2=encodeRfc3986(v2)...` (пробелы кодируются строго в `%20`, никогда не в `+`, а символы `! ' ( ) *` экранируются в верхнем регистре hex).
4. **Проверка HMAC-SHA256:** вычисляется `expectedSign = createHmac('sha256', appSecret).update(canonical, 'utf8').digest('base64url')` (без `'='`) и сравнивается с `sign` через `timingSafeEqual` по буферам равной длины.
5. **Граница применения:** `verifyVkLaunchParams` предназначен исключительно для аутентификации контекста чтения файлов `04c` и **никогда** не используется как доказательство номера телефона (`VK_MINIAPP_CONTACT` остаётся заблокированным до `Q22` и отдельного решения владельца).

---

## 9. Безопасность, логирование (`SafeLogger`) и граница релизной сборки `R` (`AC-P0-1`)

- **Запрет ПД в логах:** `SafeLogger` (`apps/api/src/runtime/safe-logger.ts`) использует только 6 закрытых литералов `channel_*` из `P07-ADAPTER-CORE` и никогда не пишет `secret`, `accessToken`, `confirmationToken`, `appSecret`, телефоны, текст `message_new` или `rawBody`. В тестах используются только Gitleaks-безопасные синтетические секреты.
- **Сетевая гигиена:** `fetch` вызывается с `redirect: 'error'` и `AbortSignal.timeout(8000)` (для `sendMessageEventAnswer` — `5000`); URL зафиксирован на `https://api.vk.com/method/` (без возможности SSRF).
- **Изоляция в сборке `R` (`AC-P0-1`):** в ходе `P07-ADAPTER-CORE` и `P07-VK` сужение `"src/channels"` до `"src/channels/{telegram,vk,max,shared}"` в `apps/api/tsconfig.build.json` и `apps/api/scripts/build-release.mjs` **не производится** — весь каталог `"src/channels"` целиком остаётся исключённым из `R` (`"src/channels"` в `exclude` и `'channels'` в `prohibited` в `assertReleaseTree`), а статический тест границы `apps/api/tests/p05-release-composition.test.ts` остаётся без изменений и проходит вплоть до финального переключения релиза (`P07-MAX-LIVE` Mode B).

---

## 10. Обязательный тестовый набор приёмки `P07-VK` (композиция `T`)

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-vk-webhook-db.test.ts` | `confirmation` при `ACTIVE` + верных `group_id`/`secret`; отказ `401` при неверном `secret` (timing-safe), `413` при теле > `256 KiB`, не-повторяемый `403`/`404` при `SUSPENDED` или чужом `group_id`; декодирование объектного `message_event.object.payload`; дедупликация `channel_inbox` (`044`) по `vk:<event_id>`; канонические непустые fallback-поля (`chat_address = String(user_id)` на `message_allow`/`message_deny`; `subject = 'system'`, `chat_address = 'group:' + groupId` / `'system'`, `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'` с заполненными `processed_at` и `pii_scrubbed_at`); затирание ПД по D106 |
| `p07-vk-living-card.test.ts` | Тонкий адаптер `vk.format.ts` поверх `renderVkFormattedText` (`version: 1`, точные UTF-16 `offset`/`length` с суррогатными парами эмодзи и чистая деградация `'code'`); `Anchor-Down Reissue` (`D110`: `messages.edit` на месте для `message_event`, снятие старой клавиатуры + `messages.send` внизу для `message_new` и при >23h50m / коде `909`); лимиты клавиатуры (`<= 6` рядов, `<= 10` кнопок, `<= 5` в ряду, `row.some(isOpenLink) => row.length <= 2`, `label <= 40`, `maxCallbackDataBytes: 255`, ровно одна `primary`, сетка `2 × 3` + навигация, отсутствие `color` на `open_link`); эталонные экраны `D105_NOTICE`, `HELP`, `MAINTENANCE_STUB` со ссылкой `${webPublicOrigin}/channels` (`D112`); мягкое самовосстановление на устаревшей кнопке |
| `p07-vk-adapter.test.ts` | `message_allow` / `message_deny` (без timestamp в payload VK `5.199`) и реактивные `901`/`902`/`7` через общие `ensureChannelEndpoint(client, { connectionId, subject })` и `recordEndpointPermissionEvent(client, input)` без ошибок `23514` и без `REVOKED` на `channel_endpoints`; нетерминальный `'DEFER'` в Phase A `notifications/handler.ts` (`CHANNEL_MAINTENANCE`) без сжигания `attempt_count` и без повторной проверки `maintenance` в `VkAdapter.send`; `6`/`9`/`429` → `RATE_LIMIT` и `1`/`10`/`5xx` → `TEMPORARY` (`retryAfterMs` в `OutboxStore` `RETRY_SQL`); таймаут → `UNKNOWN`; детерминированный ненулевой `int32` `random_id` + стабильный `format_data` (разбор микро-AST `FormattedText` или жирный заголовок `FixLevelUp`) в `messages.send`; `verifyVkLaunchParams` (RFC 3986 `! ' ( ) *` и `%20`, отказ при дубле `vk_*`/`sign`, проверка `vk_app_id === expectedAppId`, протухший/будущий `vk_ts`, подменённый `vk_user_id`) |

Дополнительно обязательно прогоняются `apps/api/tests/p05-release-composition.test.ts` и `node apps/api/scripts/build-release.mjs`.
