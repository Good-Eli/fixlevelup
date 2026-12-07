# P07-VK — контракт реализации клиентского адаптера VK и VK Mini App

**Редакция 1.13 · 07.12.2026 · документация `P07-VK-ACTIVE` принята владельцем `07.12.2026` (`PASS` по итогам 4 раундов аудита); реализация Среза 1 `P07-VK` (`apps/api/src/channels/vk/*`, 4 тестовых файла `p07-vk-*.test.ts` и `/vk/files` в `apps/miniapp`) принята владельцем `07.12.2026` в композиции `T` после кодового аудита `PASS` ([аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)); миграции `045` `STAFF-PWA-CORE` и `046` `P04-EXT` приняты `07.12.2026` в рабочем дереве; код Среза 2 `P07-VK-ACTIVE` и миграция `047` не начаты; редакция `1.11` принята `06.12.2026`; в редакциях `1.12–1.13` закрыты все замечания Раундов 1–2 сквозного кодового аудита готовности `P07-VK-ACTIVE`: порядок `channel_inbox` до `admitForEvent` + `received_at = admission.receivedAt` + `409 CHANNEL_PROOF_STALE` со скрабом в `IGNORED`, проводка `vkContactProofEnabled` через `ChannelOfferPorts`/`ChannelLinkIntakeConfig`, сохранение `Г3` для VK в Ветви B, `main.tsx`/`shell.tsx`/`webapp.ts` и строгий UUID-regex `OPEN_APP.hash`, точная сигнатура `consumeStaffAlertLinkCode` + `t-worker.ts` (`vkPhoneVerifiedPolicy`), полный список миграционных тестов `047` и актуальный CI-базлайн `1497`.**
Основание — [P07-VK-SPEC](P07-VK-SPEC.md) (ред. `1.13`), [общий контракт адаптеров](P07-ADAPTER-CONTRACT.md) (ред. `0.12`), [P07-STORE-SPEC](P07-STORE-SPEC.md) / [P07-STORE-CONTRACT](P07-STORE-CONTRACT.md) (ред. `1.4`), [STAFF-PWA-CORE-CONTRACT](STAFF-PWA-CORE-CONTRACT.md) (ред. `1.6`), [факты платформ §3](P07-PLATFORM-FACTS.md#3-vk), [ядро контракта](P07-CORE-CONTRACT.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [DECISIONS D19–D24, D55, D60–D61, D68, D88–D92, D104–D108, D110–D119](DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026) и [план разворота](PRODUCT-PIVOT-2026-12.md).

---

## 0. Область действия, базовый срез `P07-ADAPTER-CORE` и ключевые решения

1. **Опора на `P07-ADAPTER-CORE` и независимость от других ботов (D108).** `P07-VK` разрабатывается поверх принятого среза **`P07-ADAPTER-CORE`** (следующего за [P07-STORE](P07-STORE-SPEC.md) ред. `1.4`, миграция `043`), который уже поставляет:
   - миграцию **`044`** (`20261208000100_p07_channel_adapter_runtime`: таблицы `channel_inbox`, `channel_permission_events`, `channel_endpoint_permissions`, `channel_living_cards`, `channel_ui_actions`, `channel_intake_builder_states`) и обновлённые пины `p07-profile-catalog.ts`;
   - общий пакет `apps/api/src/channels/shared/` (`ChannelInlineCipher`, `ensureChannelEndpoint(client, { connectionId, subject })`, `recordEndpointPermissionEvent(client, input)`, базовый движок и дизайн-токены `Single Living Card` с кнопкой `OPEN_LINK`, коалесценцию и типографику `renderVkFormattedText`);
   - ядровые дельты (`decodeP07ChannelProof`, `AdapterCapabilities.contactProof.methods`, 6 закрытых литералов `channel_*` в `SafeLogger`, интеграцию `channel_endpoint_permissions` в `channel-link.ts` и `notifications/{routing,settings,handler}.ts`); при этом весь каталог `"src/channels"` целиком остаётся исключённым из релизной композиции `R` (`"src/channels"` в `apps/api/tsconfig.build.json` `exclude` и `'channels'` в `apps/api/scripts/build-release.mjs` `prohibited`), а `p05-release-composition.test.ts` остаётся нетронутым и зелёным до финального переключения релиза (`P07-MAX-LIVE` Mode B);
   - публичную клиентскую мини-страницу выбора канала **`${webPublicOrigin}/channels`** (`apps/web/app/channels/page.tsx`, D112) и единую шторку `apps/miniapp` (D113).
   Благодаря этому `P07-VK`, `P07-MAX` и `P07-TG` полностью независимы друг от друга.
2. **Изоляция `T` без сторонних SDK (D107).** `P07-VK` реализуется исключительно поверх встроенных средств Node.js 24 (`fetch`, `AbortSignal.timeout`, `node:crypto`) без добавления сторонних VK-SDK в `package.json` / `pnpm-lock.yaml`. Инженерная приёмка проходит в композиции `T` с управляемым транспортным портом / локальным mock-сервером VK API без сетевого выхода.
3. **Три контрольные точки (`P07-VK` Срез 1 → `VK-L5 / Q22` → `P07-VK-ACTIVE` Срез 2) и разделение UI (`D117`, `D118`).**
   - **Контрольная точка 1 — Срез 1 `P07-VK` (`vkContactProofEnabled = false`, режим `D105` + `04c` `/vk/files` в `T` поверх `044`, без новых миграций и без ожидания `Q22`):** согласно `D21`, `D22`, `D105`, `packages/p03-contracts/src/p07.ts` (`P07_ACCEPTED_PROOF_METHODS.VK = []`), ограничению БД `channel_proofs_vk_disabled_check CHECK (method <> 'VK_MINIAPP_CONTACT')` и `apps/api/src/requests/intake/channel-link.ts:718` (`CHANNEL_NOT_READY` для `choice.provider === 'VK'`), в Срезе 1 **запрещены** любые доменные команды, требующие подтверждённого номера (`А1` по `ref`, `А2`, `Б2/Б3/Б3.1`, `Г3`, `А3`, групповые операции и обратный звонок с подтверждением номера). При попытке их вызова адаптер не создаёт `channel_proofs` или `endpoint_bindings` и рендерит в Living Card тёплый сервисный экран `D105_NOTICE` с кнопкой `open_link` на посадочную страницу **`${webPublicOrigin}/channels`** (`D112`), не показывая клиенту сырой JSON API. Одновременно Срез 1 уже поставляет строгий `verifyVkLaunchParams` (§8.1) и просмотр фото `04c` (`vk.miniapp-files.ts`, `/vk/files`, §8.4).
   - **Контрольная точка 2 — живая диагностика `VK-L5 / Q22` (в `P07-MAX-LIVE`):** на реальных клиентах iOS, Android, Web и `m.vk.ru` подтверждается серверно проверяемый источник верификации номера (выдаёт ли VK подпись `sign` исключительно для подтверждённого в VK ID номера) и имена полей ответа `VKWebAppGetPhoneNumber`, после чего принимается отдельное решение владельца.
   - **Контрольная точка 3 — Срез 2 `P07-VK-ACTIVE` (`vkContactProofEnabled = true`, после `Q22` и решения владельца):** аддитивная миграция разблокировки **`047`** (`20261211000100_p07_vk_active_unblock`, строго после уже созданных в рабочем дереве `045` `20261209000100_staff_pwa_core` и `046` `20261210000100_p04_ext_warranty_markup_referral`) и кодовая дельта (§8.2) открывают бесплатный proof-метод `VK_MINIAPP_CONTACT` (`VKWebAppGetPhoneNumber` + `verifyVkLaunchParams` + `VKWebAppAllowMessagesFromGroup`/`API_SYNC`, §8.3), активные экраны `LivingCard` чата (`MAIN_MENU`, `INTAKE_BUILDER` `D114`, `REQUEST_LIST`, `REQUEST_DETAIL`, `Е4`, `INQUIRY_FORM`, `NUMBER_PROMPT` `D80`, `OPEN_APP`, §5.4), SSRF-безопасное скачивание фото из чата (`vk.cdn-downloader.ts`), маршруты `apps/miniapp` `/vk/request` и единый хаб `/vk/app` с `#hash`-диспетчеризацией для `open_app` (§8.4), а также дубль уведомлений сотрудников `VK_MIRROR` поверх `045` (§8.5). Полноформатный визуальный Mini App UI «Сервисной книжки» (`/vk/app` + `/max/app` с собственным BFF-контрактом для визуальной анкеты `А2`, сметы `P11`, гарантийного талона `P13` и бонусов `D123`) выделен в отдельный последующий UI-срез **[P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md)** ([контракт](P07-MINIAPP-UI-CONTRACT.md), `D118`, по аналогии с `/max/app` в [`P07-PLAN.md`](P07-PLAN.md)).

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
| `apps/api/src/channels/vk/vk.living-card.ts` | Движок «Живого пульта» стандарта «Спокойный премиум-сервис» (`D110–D114`): `format_data`, `Anchor-Down Reissue` (`EDIT` на `message_event`, `REISSUE_WITH_CLEANUP` на `message_new`), 24ч окно + `909`, лимиты клавиатуры (`<= 6` рядов, `<= 10` кнопок, `row.some(isOpenLinkOrApp) => row.length <= 2` с активацией `OPEN_APP` → `open_app` в Срезе 2, `maxCallbackDataBytes: 255`, 1 `primary`); Срез 1: экраны `D105_NOTICE` / `HELP` / `MAINTENANCE_STUB`; Срез 2: `handleVerifiedContact`, полный набор активных экранов (`MAIN_MENU`, `REQUEST_CONTACT`, `CROSS_CHANNEL_CONSENT`, `INTAKE_BUILDER`, `REQUEST_LIST`, `REQUEST_DETAIL`, `Е4`, `INQUIRY_FORM`, `NUMBER_PROMPT`), коалесценция медиа `800–1000 мс` и перехват кода `FLS-XXXX-XXXX` для `VK_MIRROR` (§8.5) |
| `apps/api/src/channels/vk/vk.permissions.ts` | Тонкая обвязка обработки `message_allow` / `message_deny` (`applyVkPermissionEvent`), реактивного `901`/`902`/`7` (`recordVkSendBlocked`) и **(Срез 2)** `syncVkPermissionFromApi` (`sourceKind: 'API_SYNC'`) поверх общих `ensureChannelEndpoint(client, { connectionId, subject })` и `recordEndpointPermissionEvent(client, input)` из `channels/shared/endpoints.ts` (без дублирования SQL) |
| `apps/api/src/channels/vk/vk.adapter.ts` | Реализация `Adapter` (`apps/api/src/notifications/ports.ts`, класс `VkChannelAdapter`): `send` (разбор микро-AST `FormattedText` или жирный заголовок `FixLevelUp` для стабильного `format_data` + детерминированный `random_id`), `queryDelivery`, `capabilities` (`createVkAdapterCapabilities`), классификация ошибок `901`/`902`/`7`/`6`/`9`/`1`/`10`; в Срезе 2 — делегирование `downloadAttachment` в `vk.cdn-downloader.ts` |
| `apps/api/src/channels/vk/vk.client.ts` | Тонкий HTTPS-клиент поверх `fetch` + `AbortSignal.timeout` к `https://api.vk.com/method/` (`v = "5.199"`), `redirect: 'error'`, подменяемый транспортом в `T` (включая `messagesIsMessagesFromGroupAllowed`) |
| `apps/api/src/channels/vk/vk.cdn-downloader.ts` | **(Срез 2 `P07-VK-ACTIVE`)** SSRF-безопасный загрузчик входящих фотографий чата (`type === 'photo'`, выбор наибольшего `sizes[].url`) по образцу `max.cdn-downloader.ts`: `node:https.request` + `node:dns/promises` с pinned public IPv4/IPv6 проверкой, HTTPS allowlist (`*.userapi.com`, `*.vkuserphoto.ru`, `*.vk-cdn.net`, `*.vk.com`), `redirect: 'error'`, без заголовка `Authorization`/`access_token`, лимит `10 * 1024 * 1024` байт, строго `JPEG / PNG / WebP` (`Q04c-5`) |
| `apps/api/src/channels/vk/vk.contact-proof.ts` | **(Срез 2 `P07-VK-ACTIVE`)** Серверный контроллер `VkMiniAppContactController` (`POST /api/v1/channels/vk/miniapp/contact/:connectionId`, `rawBody: true`, §8.3): проверка `verifyVkLaunchParams` (`maxAgeSeconds = 900`) → `verifyVkPhoneSignature` (`VKWebAppGetPhoneNumber`) → `VkPhoneVerifiedPolicy` → нормализация `E.164` → `ProofAdmissionService.admitForEvent` + `channel_inbox` (AEAD/scrub `D106`) → best-effort `syncVkPermissionFromApi` (`API_SYNC`) → `VkLivingCardService.handleVerifiedContact` |
| `apps/api/src/channels/vk/vk.miniapp-files.ts` | Самостоятельный `VkMiniAppFilesController` + `dispatchVkMiniAppFilesRequest` для всех 5 маршрутов отзываемых файловых потоков `04c` `/api/v1/channels/vk/miniapp/files/{bootstrap, :fileId/metadata, :fileId/claims, :fileId/claims/:claimId/content, :fileId/claims/:claimId/release}` с проверкой `X-Vk-Launch-Params` через `verifyVkLaunchParams` (по образцу [`max.miniapp-files.ts`](../apps/api/src/channels/max/max.miniapp-files.ts#L214), без конфликта с 1-маршрутным `ClientFilesSheetController` в `files-sheet.ts:38`, §8.4) |
| `apps/api/src/channels/vk/vk.module.ts` | NestJS-модуль `VkChannelModule` (`register` / `unregister`) и фабрика `createVkTCompositionModule` (по образцу [`createMaxJsonRoutePolicy` / `MAX_ROUTE_FAMILY_POLICIES` / `MaxChannelModule`](../apps/api/src/channels/max/max.module.ts#L110-L195) и [`createMaxTCompositionModule`](../apps/api/src/channels/max/max.module.ts#L1445-L1814)): регистрация **трёх** `RouteFamilyPolicy` в `VK_ROUTE_FAMILY_POLICIES` под `boundedJson`: (1) callback policy (`rawBody: true, bodyLimit: 262_144`, `problem`: `text/plain; charset=utf-8`, `Cache-Control: no-store`, `400`/`408`/`413`/`415`) на `/channels/vk/callback`; (2) miniapp files JSON policy (`rawBody: false, bodyLimit: 16_384`, `Cache-Control: no-store, no-cache, max-age=0, must-revalidate` + `Pragma: no-cache`, `problem`: `application/json; charset=utf-8`) на `/api/v1/channels/vk/miniapp/files`; (3) **(Срез 2)** miniapp contact JSON policy (`rawBody: true, bodyLimit: 16_384`, те же `no-store`/`application/json` заголовки, сохранение `req.rawBody` для детерминированного `payloadSha256 = sha256Hex(rawBodyBytes)`) на `/api/v1/channels/vk/miniapp/contact`; инстанцирование `VkChannelAdapter` на каждое подключение (`pool`, `logger`) и экспорт DI-токенов **`VK_CHANNEL_ADAPTERS` / `VK_CHANNEL_ADAPTER`** для `AdapterRegistryPort`; чтение env `FIXLEVELUP_VK_CONNECTIONS_JSON` / `FIXLEVELUP_VK_KEYRING_JSON` / `FIXLEVELUP_VK_API_BASE_URL` / `FIXLEVELUP_WEB_ORIGIN` / `FIXLEVELUP_MINIAPP_ORIGIN` (по умолчанию `'https://app.fixlevelup.ru'`), fail-closed проверка при `specMap.size === 0` и fail-closed ошибка конфигурации при старте, если `vkContactProofEnabled === true`, но не заданы валидные `expectedAppId`, `appSecret` или `groupId`; в Срезе 2 замена `offerPorts?: VkOfferPorts` на `offerPorts?: ChannelOfferPorts` (`channels/admin/ports.ts`, обязателен в `LIVE` — сохраняя совместимость с `p07-vk-webhook-db.test.ts:763-781` `.toThrow(/offerPorts/)`) с выносом **опциональных** `revocationGate?`, `revocationJournal?`, `clientFileLedger?` на верхний уровень `VkTCompositionInput` (с прежними fallback-значениями для `SYNTHETIC`-тестов, сохраняя совместимость со всеми вызовами в `p07-vk-webhook-db.test.ts` и `p07-vk-adapter.test.ts`, и обновлением `p07-vk-files-04c.test.ts:505`), расширение `VkTCompositionInput` (`keySlots`, `proofAdmission`, `overrides.onStaffAlertLinkCode`), замена `vkPhoneVerifiedField` → `vkPhoneVerifiedPolicy` в парсере конфига (`vk.types`/`vk.module`/`vk.adapter` и `bootstrap/t-worker.ts:301-321`), расширение `toMiniAppResolvedConnection` (`vkContactProofEnabled`, `vkPhoneVerifiedPolicy`, `groupId`) и подключение в `extraModules` в [`apps/api/src/bootstrap/t-main.ts`](../apps/api/src/bootstrap/t-main.ts#L344-L363) (при сохранении зелёным [`p07-max-living-card.test.ts:1007`](../apps/api/tests/p07-max-living-card.test.ts#L1007)) |
| `apps/api/src/channels/shared/{endpoints,living-card-runner,ports}.ts` | Срез 1: `supportsCopyButton: false` в `VK_CAPABILITIES` (`ports.ts:323-333`) и допуск `'/vk/files'` в `livingCardLayoutViolations` (`living-card-runner.ts:864`). Срез 2: `'API_SYNC'` в `endpoints.ts` (`:29-36, 179-184, 222-227`), `expectedProofMethods('VK') → ['VK_MINIAPP_CONTACT']` и вариант `OPEN_APP` в `LivingCardButton` (`ports.ts:223-238, 411-412`) + валидация `OPEN_APP_INVALID` в `livingCardLayoutViolations` (`living-card-runner.ts:847-890`) |
| `apps/miniapp/src/{main,sheet-protocol,webapp,shell,vk-request-sheet,vk-app-hub}.ts(x)` | Срез 1: провайдер `'vk'`, маршрут `/vk/files`, заголовок `'X-Vk-Launch-Params'`, чтение launch params из `window.location.search` (без `'?'`) и lightweight `VKWebAppInit` через `postMessage` без добавления npm-пакетов в `apps/miniapp/package.json` (`foundation.test.tsx:265-278`); Срез 2: сохранение 2-аргументной сигнатуры `loadSheetBridge(pathname, install?)` без `hash` и 1-аргументного `resolveSheetRoute(pathname)` (`/vk/request` → `REQUEST`, `/vk/app` → `APP` без поломки `foundation.test.tsx:42-44, 79`), сохранение `closePlatformSheet('vk') === false` с отдельной функцией `closeVkMiniApp()`, передача опционального `location` в `<MiniAppShell pathname={pathname} location={location} />`, маршруты `/vk/request` (`<VkRequestSheet />`: `VKWebAppGetPhoneNumber` + опциональный `VKWebAppAllowMessagesFromGroup` через lightweight bridge) и `/vk/app` (единая точка входа VK Mini App `<VkAppHub />` с `#hash`-диспетчеризацией `ui=` → `FILES`, `s=request` → `REQUEST`, `s=app`/только `c=` → `APP`, в дальнейшем заменяемая на `<ServiceBookApp />` в `P07-MINIAPP-UI`) при неизменном стенде P01 на `/` |
| `apps/api/src/staff-notifications/alert-channels-bridge/vk-alert-bridge.ts` | **(Срез 2 `P07-VK-ACTIVE`, поверх `045`)** Подключение `VK_MIRROR` из [`STAFF-PWA-CORE-CONTRACT.md` §4](STAFF-PWA-CORE-CONTRACT.md): перехват кода `FLS-XXXX-XXXX`, расширение `AlertChannelBindingPort` в `bootstrap/t-main.ts` (`isProviderAvailable('VK')`, `https://vk.com/im?sel=-<groupId>`) и `StaffMirrorSenderPort` в `bootstrap/t-worker.ts` (через `VkChannelAdapter` без клиентского `pool` + синхронизация `vkPhoneVerifiedPolicy` на `:301-321`, §8.5) |

---

## 2. Входящий транспорт Callback API (`POST /channels/vk/callback/:connectionId`)

### 2.1. HTTP-контракт маршрута

- **Метод и путь:** `POST /channels/vk/callback/:connectionId`
- **Заголовки / ограничения (`RouteFamilyPolicy` в `vk.module.ts`):**
  - префикс `/channels/vk/callback` обязательно регистрируется в [`registerRouteFamilyPolicy`](../apps/api/src/runtime/route-family.ts#L49) с **`bodyLimit: 262_144` и `rawBody: true`**, чтобы глобальный middleware [`boundedJson`](../apps/api/src/settings/management/body-parser.ts#L108-L121) не отсекал тела крупнее дефолтных `4 KiB` (`P03_BODY_BYTES.default`) и сохранял неразобранные байты в `req.rawBody` / `req.body` для вычисления `sha256Hex(rawBodyBytes)` и строгого парсинга в `vk.codec.ts`;
  - `Content-Type: application/json` (с опциональным `charset=utf-8`);
  - максимальный размер тела: `256 KiB` (`262 144` байт; превышение → HTTP `413` без разбора JSON);
  - бюджет синхронного ACK маршрута Callback API: **`4 500 мс`** (потолок сетевых вызовов `vk.living-card.ts` — `3 200 мс` с запасом под `Tx 1`/`Tx 2` до платформенного лимита `5 000 мс`);
- **Ответы:**
  - `confirmation` при валидных `connection` (`ACTIVE`), `group_id` и `secret`: HTTP `200`, `Content-Type: text/plain; charset=utf-8`, тело = точный `confirmationToken` подключения.
  - Рабочее событие (строго после завершения `Tx 2` и фиксации `PROCESSED` / `IGNORED` в `channel_inbox`, или повтор терминальной записи с тем же `payload_sha256`, или конфликт с другим `payload_sha256`): HTTP `200`, `Content-Type: text/plain; charset=utf-8`, тело = точная строка `"ok"` (без кавычек, без `\n` или JSON-обёртки).
  - Параллельная обработка незавершённой строки (активный внутрипроцессный координатор или 10с лизинг в `channel_inbox`) либо сбой до фиксации `Tx 2` в `PROCESSED`/`IGNORED`: повторяемый HTTP `503` (при активном лизинге) / `500` (при сбое) — **никогда** `"ok"` до подтверждённого результата (§3.1).
  - Невалидный `:connectionId` (не UUID), неизвестное подключение, `provider !== 'VK'`, несовпадение `environment`: не-повторяемый HTTP `404` (пустое тело / безопасный код без деталей).
  - Неверный `secret` Callback API (constant-time `timingSafeEqual` по UTF-8 буферам): немедленный HTTP `401` без обращения к `channel_inbox`.
  - Неверный `group_id` или `connection.state === 'SUSPENDED'`: не-повторяемый HTTP `403` (никогда `503`; для `confirmation` при `SUSPENDED` токен подтверждения **никогда не отдаётся**).
  - Некорректный JSON или неподдерживаемая структура события: HTTP `400` без отражения тела в ответе и без записи сырого тела в `SafeLogger`.

### 2.2. Проверка подлинности (`group_id`, `secret`, `v`) и конфигурация

```ts
export interface VkPhoneVerifiedPolicy {
  /** Карта ожидаемого булева поля по `vk_platform` (по результатам `VK-L5 / Q22`), например `{ mobile_iphone: 'is_verified', mobile_android: 'is_verified', desktop_web: 'isValid', mobile_web: 'isValid' }`. */
  readonly requiredFieldByPlatform?: Readonly<Record<string, 'is_verified' | 'isValid'>>;
  /** Если `true`, неизвестная `vk_platform` вне `requiredFieldByPlatform` отклоняется fail-closed (по умолчанию `false` при подтверждённом в `Q22` инварианте `SIGN_ONLY_FOR_VERIFIED`). */
  readonly strictPlatformMatch?: boolean;
}

export interface VkConnectionConfig {
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly groupId?: string;                         // десятичная строка, идентификатор сообщества VK (ConnectionSecretMaterial.groupId); обязательна при vkContactProofEnabled === true
  readonly activeWebhookSecrets: readonly string[];   // активная и ротируемая ревизии из хранилища секретов
  readonly confirmationToken: string;
  readonly apiVersion: '5.199';
  readonly accessToken: string;                      // только для исходящих вызовов / редактирования
  readonly webPublicOrigin: string;                  // базовый https:// origin сайта (для кнопки OPEN_LINK -> ${webPublicOrigin}/channels по D112)
  readonly miniappOrigin: string;                    // базовый https:// origin шторки apps/miniapp (для /vk/files в Срезе 1 и /vk/request, /vk/app в Срезе 2; env FIXLEVELUP_MINIAPP_ORIGIN ?? 'https://app.fixlevelup.ru')
  readonly expectedAppId?: string;                   // десятичная строка vk_app_id в конфиге адаптера (вне ConnectionSecretMaterial в ports.ts:62-77) для verifyVkLaunchParams; обязательна при vkContactProofEnabled === true
  readonly appSecret?: string;                       // секрет Mini App для verifyVkLaunchParams и verifyVkPhoneSignature; обязателен при vkContactProofEnabled === true
  readonly vkContactProofEnabled?: boolean;          // false (по умолчанию) = режим D105 до Q22; true = разблокированный режим (§8.2–§8.3)
  readonly vkPhoneVerifiedPolicy?: VkPhoneVerifiedPolicy; // платформо-зависимый доп. фильтр флага верификации по результатам Q22 (заменяет скалярный vkPhoneVerifiedField для одновременной поддержки iOS/Android и Web/m.vk.ru на одном connectionId)
}
```

**Fail-closed проверка конфигурации при старте (`vk.module.ts`, Срез 2):** при `vkContactProofEnabled === true` парсер конфигурации обязан проверять наличие валидных `expectedAppId` (`/^[1-9][0-9]{0,19}$/`), непустого `appSecret` и `groupId` (`/^[1-9][0-9]*$/`); отсутствие любого из них прерывает инициализацию подключения (`ConfigurationError`), исключая запуск активного VK-адаптера с неполной конфигурацией `open_app` / `verifyVkPhoneSignature` / `messages.isMessagesFromGroupAllowed`.

Правила проверки:
1. `connectionId` валидируется строгим UUID-форматом до обращения к БД.
2. По `connectionId` читается строка `foundation.channel_connections` и `foundation.channel_connection_controls` (`maintenance`). Если `state !== 'ACTIVE'` (включая `SUSPENDED`), запрос отклоняется с не-повторяемым `403`/`404` (никогда `503`) до выдачи `confirmationToken` или записи в `channel_inbox`.
3. `config.groupId` валидируется строгим десятичным форматом `/^[1-9][0-9]*$/` (без пробелов, что гарантирует соответствие `'group:' + config.groupId` и `endpoints.ts:70` `/\s/u`, и `044:65-66` `~ '[^[:space:]]'`), а `event.group_id` обязан быть безопасным положительным целым числом (`Number.isSafeInteger(event.group_id) && event.group_id > 0 && config.groupId !== undefined && String(event.group_id) === config.groupId`; при несовпадении — `403`).
4. `event.secret` сравнивается со всеми элементами `config.activeWebhookSecrets` (при непустом списке) с помощью `timingSafeEqualUtf8(actual, expected)`:
   - оба значения кодируются в `Buffer.from(str, 'utf8')`;
   - при разной длине буферов выполняется константно-временное сравнение SHA-256 дайджестов + возвращается `false` (исключается утечка длины секрета по времени; HTTP-ответ `401`).
5. Поле `event.v` (если передано платформой): допускается `"5.199"` (при несовпадении мажорной/минорной версии возвращается `400` с техническим событием `SafeLogger`, без доменной обработки).

### 2.3. Поддерживаемые типы событий Callback API `5.199` (реальная схема `object`)

| `type` | `event_kind` в `channel_inbox` | Реальные поля `object` в VK `5.199` и канонические `subject` / `chat_address` | Действие |
|---|---|---|---|
| `confirmation` | *не пишется в `channel_inbox`* (`HANDSHAKE`) | — | Никогда не записывается в `foundation.channel_inbox`; возврат `confirmationToken` при `ACTIVE` + верных `group_id`/`secret` |
| `message_new` | `MESSAGE` | `message: { date: number, from_id: number, id: number, conversation_message_id: number, peer_id: number, text: string, payload?: string, ref?: string, attachments?: unknown[] }`, `client_info`; `subject = String(from_id)`, `chat_address = String(peer_id)` | Обработка в Living Card с **`Anchor-Down Reissue` (`REISSUE_WITH_CLEANUP`)** при `from_id > 0` и личном диалоге `peer_id === from_id` |
| `message_event` | `CALLBACK` | `user_id: number`, `peer_id: number`, `event_id: string`, `conversation_message_id?: number`, **`payload: Record<string, unknown> \| string`** *(VK `5.199` присылает уже декодированный JSON-объект!)*; `subject = String(user_id)`, `chat_address = String(peer_id)` | При `user_id > 0 && peer_id === user_id`: мгновенное квитирование `messages.sendMessageEventAnswer` + обновление Living Card **на месте (`EDIT`)**; иначе — `LIFECYCLE` (`state = 'IGNORED'`) |
| `message_allow` | `PERMISSION` | `user_id: number`, `key?: string` *(без timestamp!)*; `subject = String(user_id)`, **`chat_address = String(user_id)`** | Через `shared/endpoints.ts`: `ensureChannelEndpoint` + `recordEndpointPermissionEvent` (`ALLOWED` / `WEBHOOK_ALLOW`, `source_epoch` из `received_at`) |
| `message_deny` | `PERMISSION` | `user_id: number` *(без timestamp!)*; `subject = String(user_id)`, **`chat_address = String(user_id)`** | Через `shared/endpoints.ts`: `ensureChannelEndpoint` + `recordEndpointPermissionEvent` (`DENIED` / `WEBHOOK_DENY`, `source_epoch` из `received_at`, без `REVOKED` на `channel_endpoints`) |
| Любой иной `type` | `LIFECYCLE` (`state = 'IGNORED'`) | Системное/неизвестное событие: **`subject = 'system'`**, **`chat_address = 'group:' + config.groupId`** (или `'system'`) | Идемпотентный ACK `"ok"`, вставка `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'` с `processed_at = pg_catalog.clock_timestamp()` и `pii_scrubbed_at = pg_catalog.clock_timestamp()`, без побочных эффектов |

**Важная особенность `payload` в VK `5.199`:**
- В `message_new.object.message.payload` (при нажатии старых текстовых кнопок) платформа передаёт **JSON-строку**.
- Во входящем `message_event.object.payload` (при нажатии `callback`-кнопки inline-клавиатуры) VK Callback API `5.199` передаёт **уже декодированный JSON-объект** (например, `{ v: 1, a: "help", t: "..." }`), хотя при отправке клавиатуры в `messages.send`/`messages.edit` поле `button.action.payload` обязано быть **строкой** (`JSON.stringify(...)`). Парсер `vk.codec.ts` обязан принимать `object` напрямую (и поддерживать `string` как безопасный резерв).

**Групповые чаты, сообщества и системные события (`P2-4`):**
- Ограничения `channel_inbox_subject_check` и `channel_inbox_chat_address_check` (`044:65-66`) требуют строк длиной `1..160` с непробельным содержимым (`~ '[^[:space:]]'`, а `endpoints.ts:70` дополнительно запрещает любые пробельные символы), тогда как `channel_inbox_processed_check` и `channel_inbox_terminal_scrub_check` требуют одновременного заполнения `processed_at` и `pii_scrubbed_at` (при `NULL` во всех колонках `proof_*`/`sender_link_*`/`text_*`), когда строка сразу вставляется со `state = 'IGNORED'`.
- Поэтому: на `message_allow`/`message_deny` всегда передаётся `chat_address = String(user_id)`; если в `message_new` `from_id <= 0` (сообщение от имени сообщества/бота) или `peer_id !== from_id` (групповая беседа, `peer_id >= 2000000000`), либо в `message_event` `user_id <= 0` или `peer_id !== user_id`, либо пришло неизвестное/системное событие без личного пользователя, запись вставляется с каноническими непустыми fallback-значениями `subject = 'system'`, `chat_address = 'group:' + config.groupId` (или `'system'`), `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'`, `processed_at = pg_catalog.clock_timestamp()`, `pii_scrubbed_at = pg_catalog.clock_timestamp()` (никогда `event_kind = 'IGNORED'`) и не запускает клиентский сценарий.

---

## 3. Дедупликация в `channel_inbox` (`044`) и очистка ПД (D106)

### 3.1. Ключ дедупликации и `payload_sha256`

Для каждого рабочего события VK Callback API `v = "5.199"` обязательно наличие `event_id` (непустая строка длиной `1..128` с обязательным непробельным символом `/\S/u` и без управляющих ASCII-символов `[\u0000-\u001F\u007F]`, чтобы пробельные/пустые значения отклонялись с HTTP `400` в `vk.codec.ts` до `INSERT` и не роняли `044:67-68` `~ '[^[:space:]]'` с `500`).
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
- Если `INSERT` не вернул строку → читается существующая строка `(id, state, payload_sha256, received_at, processed_at)`:
  - если `payload_sha256` отличается → коллизия/подмена `event_id`: пишется безопасное событие `SafeLogger` (`channel_webhook_rejected`, без ПД), доменное действие **не** выполняется, возвращается `"ok"` (`200`);
  - если `payload_sha256` совпадает и **`state IN ('PROCESSED', 'IGNORED')`** → терминальный дубликат доставки: сразу возвращается `"ok"` (`200`) без повторного вызова Living Card или `vk.permissions`.
- **Единый протокол эксклюзивного захвата и доведения `RECEIVED` / `FAILED` (без удержания транзакции на внешнем VK HTTP):**
  1. **Внутрипроцессный барьер (`InFlightInboxCoordinator`):** в одном процессе Node.js `vk.inbox.ts` удерживает активный `Set`/`Map` по ключу `(connectionId, dedupeKey)` (`finally` очищает запись); повторный callback на активный в этом же процессе `event_id` сразу получает HTTP `503`.
  2. **Быстрый однотранзакционный путь для `PERMISSION` (`message_allow` / `message_deny`):** поскольку `vk.permissions.ts` не делает внешних HTTP-вызовов, захват новой строки (или протухшей строки из шага 3 ниже), обновление `channel_endpoint_permissions` (§6.1), перевод `channel_inbox` в `state = 'PROCESSED'` и затирание ПД (§3.2) выполняются в **одной транзакции**; `"ok"` (`200`) отдаётся только после `COMMIT` (при сбое транзакция откатывается и контроллер отвечает `500`).
  3. **Трёхшаговый протокол вне транзакции для `LivingCard` (`MESSAGE` / `CALLBACK`) с 10-секундным лизингом в `channel_inbox` (строго совместимо с `044:74` и `044:181`):**
     - *Захват лизинга (`Tx 1`):*
       - если `INSERT` вернул новую строку `RECEIVED`, в этой же короткой `Tx 1` она переводится в `state = 'FAILED', processed_at = pg_catalog.clock_timestamp() + interval '10 seconds'` (удовлетворяет `channel_inbox_processed_check` `044:74` и допускается триггером `channel_inbox_guard` `044:171-185`, не требуя DDL-правок), читается снимок `channel_living_cards` (`readCard`), после чего **`Tx 1` немедленно коммитится и отпускает соединение БД**;
       - если `INSERT` вернул `0` строк и существующая запись в `state IN ('RECEIVED', 'FAILED')`, право единственного обработчика захватывается атомарным условным `UPDATE` (безопасным в `READ COMMITTED` под `EvalPlanQual`):
         ```sql
         UPDATE foundation.channel_inbox
         SET state = 'FAILED',
             processed_at = pg_catalog.clock_timestamp() + interval '10 seconds'
         WHERE id = $1::uuid
           AND (
             (state = 'FAILED' AND processed_at <= pg_catalog.clock_timestamp())
             OR (state = 'RECEIVED' AND received_at <= pg_catalog.clock_timestamp() - interval '10 seconds')
           )
         RETURNING id, received_at;
         ```
         При `0` затронутых строк обработчик перечитывает `state`: если уже `'PROCESSED'`/`'IGNORED'` → `"ok"` (`200`), иначе активен лизинг другого воркера → повторяемый HTTP **`503`** (никогда `"ok"`!).
     - *Стыковка с [`living-card-runner.ts`](../apps/api/src/channels/shared/living-card-runner.ts#L358-L794) без разрыва атомарности `Tx 2`:* поскольку стандартный `createPgLivingCardStateStore(pool)` открывает собственные транзакции на `readCard` и `commitCard`, а `runLivingCardUpdate` при ошибке `commitCard` возвращает `{ outcome: 'FAILED' }` вместо исключения, модуль `vk.living-card.ts` передаёт в `new LivingCardRunner(deps)` / `runLivingCardUpdate(deps, request)` **per-request адаптер `LivingCardStateStore` и per-request `LivingCardTransportPort`** (с замкнутым `inboxId` для вычисления `random_id = computeVkRandomId(connectionId, 'vk:card:' + inboxId)`):
       - `readCard` отдаёт прочитанный внутри `Tx 1` снимок `channel_living_cards` **только на первый вызов**, а при повторном вызове из ветки мягкого восстановления `resolveStaleActionGracefully` (`living-card-runner.ts:432-434, 459` после `CONFLICT`) перечитывает актуальную строку из БД, чтобы получить свежие `stateVersion` и `platformMsgId`;
       - внешний вызов VK API исполняется вне транзакции с общим таймаутом **`AbortSignal.timeout(3_200)`** (`LivingCardUpdateRequest.signal` поверх `LIVING_CARD_TRANSPORT_TIMEOUT_MS`, укладываясь в ACK-бюджет `4 500 мс`);
       - `commitCard` в `LivingCardStateStore` **непосредственно исполняет `Tx 2`**: открывает транзакцию, берёт advisory lock `foundation.p07_living_card_lock_key(connectionId, chatAddress)`, проверяет актуальный `expectedStateVersion` (при несовпадении откатывает транзакцию и возвращает `'CONFLICT'`, чтобы `runLivingCardUpdate` в `living-card-runner.ts:432` гарантированно вызывал `resolveStaleActionGracefully`), и при совпадении **в этой же `Tx 2`** обновляет `foundation.channel_living_cards` и переводит `channel_inbox` в `state = 'PROCESSED'` с затиранием ПД (§3.2); если же `runLivingCardUpdate` вернул `result.outcome === 'FAILED'` или бросил ошибку до коммита `Tx 2`, обработчик явно переходит в ветку сброса лизинга и ответа `500` (исключая рассинхронизацию, когда `channel_living_cards` уже обновился на новый `cmid`, а повтор `channel_inbox` снял бы клавиатуру со свежей карточки).
     - *Фиксация результата (`Tx 2`) или раннее освобождение лизинга:*
       - поскольку `Tx 2` выполняется внутри `commitCard`, после успешного завершения `runLivingCardUpdate` (`result.outcome !== 'FAILED'`) контроллер возвращает `"ok"` (`200`). *(Повтор `Tx 2` безопасен при реплее, если другой воркер успел довести строку до `PROCESSED`: проверка `UPDATE ... WHERE id = $1 AND state IN ('RECEIVED', 'FAILED')` идемпотентно завершает обработку.)*
       - при `result.outcome === 'FAILED'` или любом сбое внешнего вызова VK / БД до коммита `Tx 2` лизинг досрочно освобождается коротким `UPDATE foundation.channel_inbox SET state = 'FAILED', processed_at = pg_catalog.clock_timestamp() WHERE id = $1::uuid AND state = 'FAILED'` (если этот `UPDATE` также недоступен, лизинг истекает автоматически через 10 с), а контроллер возвращает HTTP **`500`** (**не** `"ok"`), сохраняя право VK на повтор. При повторной доставке после сбоя **после** успешного `messages.send`, но до `Tx 2`, тот же `inboxId` даст идентичный `random_id`, предотвращая дубль карточки в чате, а у `messages.edit` очистки старой клавиатуры коды `909`/`15`/`917` безопасно игнорируются.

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

export interface VkInlineOpenAppButton {
  readonly action: {
    readonly type: 'open_app';
    readonly app_id: number;       // идентификатор VK Mini App (из expectedAppId)
    readonly owner_id?: number;    // -Number(groupId) сообщества-владельца
    readonly label: string;        // 1..40 символов
    readonly hash?: string;        // компактный fragment без ПД (< 80 симв., напр. ui=...&c=...)
  };
  // ВАЖНО: поле color для open_app в VK API 5.199 ЗАПРЕЩЕНО (иначе ошибка 100 Invalid keyboard)!
}

export interface VkInlineKeyboard {
  readonly inline: true;
  readonly buttons: ReadonlyArray<ReadonlyArray<VkInlineCallbackButton | VkInlineLinkButton | VkInlineOpenAppButton>>;
}
```

**Жёсткие ограничения `VK_CAPABILITIES` ([`ports.ts:323-333`](../apps/api/src/channels/shared/ports.ts#L323-L333)) и собственного VK-валидатора клавиатуры в `vk.living-card.ts` (`P2-3`):**
- в `VK_CAPABILITIES` (`ports.ts:323-333`) явно задаётся `supportsCopyButton: false` (так как VK `inline: true` клавиатура не имеет `copy_text`, в отличие от унаследованного `TELEGRAM_CAPABILITIES`); в `livingCardLayoutViolations` (`living-card-runner.ts:863`) для кнопки `kind: 'MINI_APP_FILES'` разрешается `pathname === '/vk/files'` наряду с `'/tg/files'` и `'/max/files'`;
- `maxRows = 6` (не более 6 рядов кнопок в `inline: true` сообщении);
- `maxTotalButtons = 10` (не более 10 кнопок суммарно на всё сообщение);
- `maxButtonsPerRow = 5` для обычных `callback`-кнопок и дополнительное ограничение в VK-валидаторе `vk.living-card.ts` для ссылочных и miniapp-кнопок: **`row.some(isOpenLinkOrApp) => row.length <= 2`** (любой ряд, содержащий хотя бы одну кнопку `type: 'open_link'` или `type: 'open_app'`, содержит не более 2 кнопок);
- `maxCallbackDataBytes = 255` (`Buffer.byteLength(payload, 'utf8') <= 255` байт на полный сериализованный JSON `{ v: 1, a, t }`), `label.length <= 40` символов UTF-16;
- **Сетка будущих тумблеров `Е4` (после `Q22`):** 6 тумблеров видимости группового доступа раскладываются в компактную матрицу **`2 столбца × 3 ряда`** (6 кнопок) + 1 нижний ряд навигации («← К заявке» / «Готово») = 4 ряда и 7–8 кнопок, идеально укладываясь в лимит `6 рядов / 10 кнопок` (как дополнение к визуальному экрану в VK Mini App по `D118`);
- **Правило одного акцента (`D111`) и схема `LivingCardButton` `OPEN_APP` (Срез 2):** на одном экране допускается **не более одной кнопки `color: 'primary'`** (главное целевое действие). Все остальные `callback`-кнопки используют спокойный нейтральный `color: 'secondary'`; `color: 'negative'` разрешён исключительно на экране подтверждения отмены/удаления; для `OPEN_LINK`, `MINI_APP_FILES` и нового варианта `OPEN_APP` из `LivingCardButton` (`ports.ts:223-238`) поле `color` не передаётся:
  ```ts
  // Расширение LivingCardButton в apps/api/src/channels/shared/ports.ts (Срез 2):
  | {
      readonly kind: 'OPEN_APP';
      readonly label: string;
      readonly appId: number;       // > 0 safe integer (Number(expectedAppId))
      readonly ownerId?: number;    // опционально -Number(groupId)
      readonly hash?: string;       // без ведущего '#', длина 1..78, без ПД и FORBIDDEN_LINK_QUERY_KEYS:
                                    // /^(?:s=(?:request|app)&)?c=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^ui=[A-Za-z0-9_-]{16,36}&c=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    }
  ```
  В `livingCardLayoutViolations` (`living-card-runner.ts:847-890`) добавляется проверка `OPEN_APP_INVALID`: `Number.isSafeInteger(appId) && appId > 0`, `ownerId === undefined || (Number.isSafeInteger(ownerId) && ownerId !== 0)`, `hash` без `'#'`, `< 79` симв. (`< SHEET_FRAGMENT_MAX_CHARS - 1`), без `FORBIDDEN_LINK_QUERY_KEYS` и по закрытому regex выше; `VkLivingCardRenderer.mapButton` маппит `OPEN_APP` в `VkInlineOpenAppButton` (`type: 'open_app'`, без `color`), а VK-валидатор клавиатуры проверяет `row.some(isOpenLinkOrApp) => row.length <= 2`.

### 4.3. `Anchor-Down Reissue` (`D110`), `peer_ids` и 24-часовое окно VK

Состояние карточки диалога `(connection_id, chat_address)` (`chat_address = String(peer_id)`) хранится в `foundation.channel_living_cards` (`platform_msg_id`, `screen_kind`, `state_version`, `editable_until`, `last_rendered_at`) и обновляется строго по **out-of-tx протоколу с 10с лизингом `channel_inbox`** (§3.1 и `P07-ADAPTER-CONTRACT §2.3`, без удержания соединения БД на время `fetch`; в `LivingCardUpdateRequest.signal` передаётся `AbortSignal.timeout(3_200)`, ограничивающий суммарное время внешних вызовов VK в пределах ACK-бюджета `4 500 мс`):

1. **Выбор режима обновления по источнику события (`D110`):**
   - **Клик кнопки (`message_event`) → `EDIT` на месте:** если карточка существует и `now < editable_until` (`last_rendered_at + 23h50m`), адаптер вызывает `messages.edit` (`peer_id`, `conversation_message_id` из `platform_msg_id`, `message`, `format_data`, `keyboard`). При успехе `state_version` увеличивается на `1`, а исходный `editable_until` сохраняется.
   - **Сообщение от самого клиента (`message_new`) → `REISSUE_WITH_CLEANUP` (`Anchor-Down Reissue`):** поскольку реплика клиента уже добавилась в конец чата ниже прежнего пульта, редактирование старой карточки наверху заставило бы клиента скроллить вверх. Поэтому адаптер:
     1) снимает клавиатуру с прежней карточки наверху вызовом `messages.edit` с тем же текстом/`format_data` (кэш `lastTextByMsgId` / `lastFormatDataByMsgId` хранится в долгоживущем `VkLivingCardService`, а не в per-request транспорте, так как `LivingCardTransportPort.clearInlineKeyboard` принимает только `{ platformMsgId, signal }`; при отсутствии записи в кэше используется нейтральный текст-заглушка) и пустой клавиатурой `JSON.stringify({ inline: true, buttons: [] })` (ошибки `909` / `15` / `917` при очистке старой клавиатуры безопасно игнорируются);
     2) отправляет обновлённый пульт вниз под сообщением клиента через `messages.send` с `peer_ids: [String(peerId)]`, `message`, `format_data`, `keyboard` и **детерминированным `random_id = computeVkRandomId(connectionId, 'vk:card:' + inboxId)`** (идемпотентность при сбое после успешной отправки до `Tx 2`, §3.1);
     3) сохраняет в `Tx 2` новую пару `cmid:message_id` в `platform_msg_id` и выставляет свежее окно `editable_until = now + interval '23 hours 50 minutes'`.
   - **Истечение 24ч окна (`now >= editable_until`) или коды `909` / `15` на `messages.edit`:** автоматически запускает тот же бесшовный `REISSUE_WITH_CLEANUP` со снятием старой клавиатуры и выпуском свежего пульта внизу.
   - *(При будущем включении `А2` после `Q22` для пачек фотографий используется общий коалесцер `800–1000 мс` из `channels/shared/`, чтобы перевыпустить карточку один раз под всей серией снимков).*
2. **Точный захват `conversation_message_id`:** `messages.send` **всегда** вызывается с `peer_ids: [String(peerId)]` (а не скалярным `peer_id`), чтобы VK `5.199` вернул массив `[{ peer_id, message_id, conversation_message_id }]`. Оба идентификатора кодируются в `platform_msg_id = "${conversation_message_id}:${message_id}"`.
3. **Квитирование `message_event` и мягкое самовосстановление (`D111`):**
   - Каждое нажатие `message_event` квитируется вызовом `messages.sendMessageEventAnswer` (`event_id`, `user_id`, `peer_id`, `event_data: JSON.stringify({ type: 'show_snackbar', text })`, `text <= 90` симв. UTF-16; внутри `LivingCardRunner` `transport.answer` ограничен `MICRO_TOAST_MAX_LATENCY_MS = 400` мс по `living-card-runner.ts:42, 267`, а при прямом вызове вне раннера потолок клиента — до `3 200 мс`, лимит платформы `60 с`).
   - Если пользователь нажал кнопку на старом сообщении (`event.conversation_message_id !== activeCmid`) или токен `"t"` в `foundation.channel_ui_actions` истёк / уже использован, клиенту **никогда** не выводятся сухие ошибки `409`/`412`: адаптер возвращает тост `STALE_ACTION_TOAST` (`«Экран обновлён»` из [`living-card-runner.ts:46, 456`](../apps/api/src/channels/shared/living-card-runner.ts#L46)) и при необходимости перевыпускает актуальный экран.

---

## 5. Эталонные экраны режима D105 и посадочная страница `/channels` (`D111`, `D112`)

До живой проверки `Q22` в боте VK задействованы три выверенных экрана стандарта «Спокойный премиум-сервис» (до 8–10 смысловых строк, жирные заголовки через `format_data`, переход на `${webPublicOrigin}/channels` вместо сырого JSON API):

### 5.1. Экран `D105_NOTICE` (старт диалога, переход по `ref` `А1`, попытка `А2`/`Б*`)

- **Текст и `format_data`:**
  - **Жирный заголовок (`bold`):** `FixLevelUp · Сервис бытовой техники`
  - Основной текст:
    `Здравствуйте! В сообществе ВКонтакте сейчас работают сервисные уведомления и справочная поддержка.`
    `Для безопасного оформления заявки и просмотра истории с защитой вашего номера выберите удобный способ связи на странице сервиса:`
  - *Курсивная подсказка (`italic`):* `Оформление на сайте или по звонку менеджеру займёт около минуты.`
- **Клавиатура (`inline: true`, 2 ряда, 2 кнопки):**
  - Ряд 1: `[ { type: 'open_link', label: '🌐 Выбрать способ связи', link: '${webPublicOrigin}/channels' } ]` *(из `LivingCardButton` `OPEN_LINK`, без `color`)*
  - Ряд 2: `[ { type: 'callback', label: 'ℹ️ Что доступно в ВК', payload: '{"v":1,"a":"HELP","t":"..."}', color: 'secondary' } ]`
- **Тост при переходе к справке / обновлении (`show_snackbar`):** `Открываем справку по каналу ВКонтакте`
- **Инвариант безопасности:** ни при `message_new` с `ref`, ни при нажатиях не вызываются `confirmChannelLink` / `submitChannel` / `decideContinuation`, в `endpoint_bindings` и `channel_proofs` не создаётся ни одной строки.

### 5.2. Экран `HELP` («Справка по каналу ВКонтакте»)

- **Текст и `format_data`:**
  - **Жирный заголовок (`bold`):** `FixLevelUp · Справка`
  - Основной текст:
    `• Подать новую заявку, прикрепить фото поломки и уточнить детали визита можно на сайте сервиса или по телефону диспетчерской.`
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
- **Тост при `maintenance = true`:** `Обслуживание ещё продолжается — попробуйте чуть позже` (а после выключения `maintenance` нажатие `🔄 Проверить доступность` плавно переводит карточку на рабочий экран — `D105_NOTICE` при `vkContactProofEnabled = false` либо `MAIN_MENU` / активную сервисную карточку при `vkContactProofEnabled = true` — с тостом `Канал снова работает`).

### 5.4. Активный режим чата, маршрутизация `open_app` / VK Mini App и вложения (`P07-VK-ACTIVE`, `D118`)

По решению владельца `D118` (уточняющему `D104` и `D113`, [план разворота](PRODUCT-PIVOT-2026-12.md)) после снятия запрета `D105` (`vkContactProofEnabled = true`) работа VK разделяется на **две чётко очерченные ступени** (без неконтрактных HTTP-маршрутов):

1. **Объём Среза 2 `P07-VK-ACTIVE` (миграция `047`, полный активный канал поверх `044` + `045` + `046`):**
   - **Единая точка входа VK Mini App (`/vk/app`) и `#hash`-диспетчеризация для `open_app`:** поскольку кнопка VK `open_app` открывает **один** зарегистрированный URL Mini App (настраивается на `${miniappOrigin}/vk/app`, оставляя корень `/` нетронутым техническим стендом P01!) и передаёт контекст только через `hash`, роутер `resolveSheetRoute(pathname, hash?)` в `apps/miniapp/src/sheet-protocol.ts` поддерживает как прямые пути (`/vk/files`, `/vk/request`, `/vk/app`), так и `#hash`-маршрутизацию на `/vk/app` (длина фрагмента `< 80` симв., без `requestId`, `requestHandle`, `claimSecret`, телефона или `sign`):
     - `ui=<actionToken>&c=<connectionId>` (или путь `/vk/files`) → `{ kind: 'FILES', provider: 'vk' }` (`<FilesSheet provider="vk" />`, 5 маршрутов `vk.miniapp-files.ts`, §8.4);
     - `s=request&c=<connectionId>` (или путь `/vk/request`) → `{ kind: 'REQUEST', provider: 'vk' }` (`<VkRequestSheet />`: вызов `VKWebAppGetPhoneNumber` + опционального `VKWebAppAllowMessagesFromGroup` через lightweight bridge без новых npm-зависимостей, отправка на `POST /api/v1/channels/vk/miniapp/contact/:connectionId` §8.3 и возврат в чат, где Living Card автоматически обновляется);
     - `s=app&c=<connectionId>` или только `c=<connectionId>` (или путь `/vk/app` без `ui=`/`s=request`) → `{ kind: 'APP', provider: 'vk' }` (`<VkAppHub />`: лёгкий хаб-оболочка «Сервисной книжки» с кнопкой подтверждения номера `/vk/request` и переходом на `${webPublicOrigin}/client`, не вводящий неконтрактных BFF-маршрутов).
   - **Активные экраны Living Card в чате сообщества (`vk.living-card.ts`, при `vkContactProofEnabled = true`, паритет с `max.living-card.ts` поверх `channels/shared/intake-wizard.ts` и `LivingCardRunner`):**
     - `MAIN_MENU` — главное меню с `OPEN_APP` (`hash: 's=request&c=' + connectionId` до подтверждения номера или `'s=app&c=' + connectionId` после) + `CALLBACK`-кнопки («Оформить заявку» / «Мои заявки» / «Справка», соблюдая `<= 1 primary` и `row.some(isOpenLinkOrApp) => row.length <= 2`);
     - `REQUEST_CONTACT` — карточка запроса подтверждения телефона (так как в чате VK нет нативной клавиатурной кнопки `request_contact`, карточка содержит кнопку `OPEN_APP` с `hash: 's=request&c=' + connectionId`);
     - `CROSS_CHANNEL_CONSENT` — экран отдельного согласия `CROSS_CHANNEL_IDENTITY` (`AWAIT_CROSS_CONSENT` в `channel_intake_builder_states`, по образцу `max.living-card.ts:3584-3628`; используется, если вердикт `Q22` закрепит режим `CUSTOMER_CONSENT`);
     - `INTAKE_BUILDER` — 3-карточный конструктор `А2` + Превью (`D114`: вилка «от … до … ₽» и плашки `⚡ ЭКСПРЕСС / 🌆 ВЕЧЕР / 🌙 НОЧЬ` поверх общего `intake-wizard.ts`);
     - `REQUEST_LIST`, `REQUEST_DETAIL` (с кнопкой просмотра фото `04c` `MINI_APP_FILES` / `OPEN_APP` `hash: 'ui=' + token + '&c=' + connectionId`), `Е4` (`buildVkE4VisibilityGridKeyboard`, сетка `2 × 3` + навигация), `INQUIRY_FORM`, `NUMBER_PROMPT` (`D80`), `HELP`, `MAINTENANCE_STUB`;
     - `D105_NOTICE` сохраняется как fail-closed fallback при `vkContactProofEnabled === false` (аварийный kill-switch без единого вызова доменных команд).
     - На `message_new` в активном режиме выполняется (1) проверка кода привязки сотрудника `^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$` (§8.5), (2) обработка deep-link `ref` (`А1` `claimLink` / `А3` `bindPhoneLink`), (3) маршрутизация текста/фото в активный `INTAKE_BUILDER` / `INQUIRY_FORM` (с коалесценцией альбомов фото `800–1000 мс` из `channels/shared/` и `Anchor-Down Reissue` `D110`) либо показ `MAIN_MENU` / `REQUEST_CONTACT`.
   - **Обработка входящих фото-вложений чата (`vk.cdn-downloader.ts` + `VkChannelAdapter.downloadAttachment`):** в Срезе 2 `vk.codec.ts` разбирает массив `message_new.object.message.attachments`, отбирая строго элементы `type === 'photo'` (наибольший `sizes[].url` по `width * height`; документы/PDF/аудио/стикеры не скачиваются и мягко отклоняются по `Q04c-5`). `VkChannelAdapter.downloadAttachment` делегирует скачивание в `vk.cdn-downloader.ts` (по образцу `max.cdn-downloader.ts`): только `https://`, хост из закрытого allowlist VK CDN (`*.userapi.com`, `*.vkuserphoto.ru`, `*.vk-cdn.net`, `*.vk.com`), `node:dns/promises` + `node:https.request` с pinned public IP (запрет loopback/RFC1918/link-local/CGNAT/ULA IPv6), `redirect: 'error'`, без заголовков `Authorization` и без `access_token`, жёсткий лимит `10 * 1024 * 1024` байт, проверка magic bytes `JPEG / PNG / WebP` и таймаут `AbortSignal.timeout(8_000)`.
2. **Отдельный UI-срез `D118` ([P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md), [контракт](P07-MINIAPP-UI-CONTRACT.md), после `P07-VK-ACTIVE`, синхронно с `/max/app` из [`P07-PLAN.md`](P07-PLAN.md)):**
   - переносит расширенные визуальные экраны «Сервисной книжки» (визуальный мастер заявки `А2`, `ReadClientCard`, `Е4`, `05b`, а по мере готовности `P11`/`P13` — смету со скидкой `D121–D122`, гарантийный талон `6–12 мес` `D120` и копилку бонусов / реферальную ссылку `D123`) в общую SPA-оболочку `/vk/app` и `/max/app` с отдельным документированным Mini App BFF-контрактом HTTP-маршрутов и `RouteFamilyPolicy`, сохраняя в чате сообщества лаконичные сервисные карточки `D111` с `open_app` и 1–2 быстрыми `callback`-кнопками подтверждения (визита `P09B`, `D80`, обновления статуса). Пока смежные этапы не подключены, соответствующие команды домена честно отдают `not_ready`.

---

## 6. Право связи (`message_allow` / `message_deny`), общие `endpoints.ts` и техобслуживание (`VK-02`, `VK-P1-1`, `P2-1`)

### 6.1. Использование общих `ensureChannelEndpoint` и `recordEndpointPermissionEvent` без дублирования SQL (`P2-1`)

В VK Callback API `5.199` события `message_allow` (`object = { user_id, key? }`) и `message_deny` (`object = { user_id }`) **не несут платформенного поля времени**, а триггер `foundation.channel_endpoint_permissions_guard()` (`044`) требует строгого возрастания `(NEW.source_epoch, NEW.occurred_at) > (OLD.source_epoch, OLD.occurred_at)` и `NEW.row_version = OLD.row_version + 1` (иначе ошибка `23514`).

Чтобы исключить дублирование SQL между адаптерами и расхождение сигнатур, модуль `vk.permissions.ts` делегирует работу каноническим функциям `channels/shared/endpoints.ts` (`P07-ADAPTER-CONTRACT §2.7`), учитывая **реальный код расчёта `source_epoch` в [`endpoints.ts:222-235`](../apps/api/src/channels/shared/endpoints.ts#L222-L235)**:
- внутри `recordEndpointPermissionEvent` формула `sendBlockedSourceEpoch` применяется автоматически **только** для `sourceKind === 'SEND_BLOCKED_403'`, а для `WEBHOOK_ALLOW` / `WEBHOOK_DENY` переданные `(sourceEpochMs, occurredAt)` сравниваются с текущей строкой строго по `>`; при совпадении миллисекунды (`allow → deny` или `deny → allow` в ту же мс) `recordEndpointPermissionEvent` выбросит `ChannelEndpointError('STALE_OR_DUPLICATE_EVENT')`.

Поэтому `vk.permissions.ts` (строго после захвата строки `channel_inbox` по `vk:<event_id>` и в **той же** транзакции завершения `'PROCESSED'` с затиранием ПД) выполняет следующие шаги под `p07_endpoint_lock_key`:
1. `const { endpointId } = await ensureChannelEndpoint(client, { connectionId, subject: String(userId) })` (`Promise<ChannelEndpointRef>`) — под транзакционной блокировкой `pg_advisory_xact_lock(foundation.p07_endpoint_lock_key(connectionId, subject))` идемпотентно создаёт/читает `foundation.channel_endpoints` (`state = 'ACTIVE'`, **без** создания `endpoint_bindings`);
2. **идемпотентная проверка по `inbox_id`:** `SELECT 1 FROM foundation.channel_permission_events WHERE inbox_id = $1::uuid LIMIT 1` — если событие от этого `inboxId` уже записано (частичный retry), шаг обновления прав пропускается без ошибки и строка `channel_inbox` переводится в `'PROCESSED'`;
3. **блокировка текущей проекции и полноразрядная микросекундная защита от устаревшего повтора (`allow(t1) → deny(t2 >= t1) → allow(t1) retry`):** поскольку `recordEndpointPermissionEvent` (`endpoints.ts:245, 255`) записывает в `cep.occurred_at` строку `occurredAt.toISOString()`, усечённую до миллисекунд (`.sss000Z`), тогда как `foundation.channel_inbox.received_at` хранит полные 6 разрядов микросекунд PostgreSQL, прямое сравнение `i.received_at <= cep.occurred_at` внутри одной миллисекунды ложно давало бы `false`. Поэтому запрос под `FOR UPDATE OF cep` сверяет `i.received_at` с полноразрядным `prev_i.received_at` предыдущего применённого inbox-события через `cep.last_event_id` (и переходит к `date_trunc('milliseconds', i.received_at)` против `cep.occurred_at` только когда предыдущее событие было реактивным `SEND_BLOCKED_403` / `API_SYNC` без `inbox_id`):
   где `$1 = endpointId`, `$2 = inboxId`, `$3 = isRetry` (`boolean`: `true` при повторной доставке уже существовавшей строки `channel_inbox`, чтобы при совпадении метки по `<=` повтор не перетирал запись, и `false` для свежего только что вставленного события):
   ```sql
   SELECT cep.source_epoch::text AS source_epoch,
          CASE
            WHEN prev_i.received_at IS NOT NULL THEN
              (i.received_at < prev_i.received_at OR ($3::boolean AND i.received_at <= prev_i.received_at))
            ELSE
              (date_trunc('milliseconds', i.received_at) < cep.occurred_at
               OR ($3::boolean AND date_trunc('milliseconds', i.received_at) <= cep.occurred_at))
          END AS is_stale
   FROM foundation.channel_endpoint_permissions cep
   JOIN foundation.channel_inbox i ON i.id = $2::uuid
   LEFT JOIN foundation.channel_permission_events last_ev ON last_ev.id = cep.last_event_id
   LEFT JOIN foundation.channel_inbox prev_i ON prev_i.id = last_ev.inbox_id
   WHERE cep.endpoint_id = $1::uuid
   FOR UPDATE OF cep;
   ```
   - если строка найдена и `is_stale === true`, событие является устаревшим относительно уже применённого более нового изменения прав (`DENIED` / `ALLOWED`): **`vk.permissions.ts` не вызывает `sendBlockedSourceEpoch` и не перезаписывает `channel_endpoint_permissions`**, а транзакция лишь завершает строку `channel_inbox` в `'PROCESSED'` с очисткой ПД (`D106`);
   - иначе (`current === null` или `is_stale === false`) вычисляется строго монотонная метка через экспортируемую функцию из [`endpoints.ts:77`](../apps/api/src/channels/shared/endpoints.ts#L77):
     `const sourceEpochMs = sendBlockedSourceEpoch(current ? BigInt(current.source_epoch) : null, BigInt(inboxReceivedAt.getTime()));`
4. `await recordEndpointPermissionEvent(client, { connectionId, endpointId, subject: String(userId), permissionState, sourceKind, sourceEpochMs, occurredAt: inboxReceivedAt, inboxId })` — вставляет событие в `foundation.channel_permission_events` и выполняет безопасный upsert в `foundation.channel_endpoint_permissions` (`row_version + 1`), гарантируя прохождение `allow → deny` / `deny → allow` новых событий даже в одну миллисекунду без `23514`/`STALE_OR_DUPLICATE_EVENT`, защищая от поздних повторов старых событий и никогда не переводя `channel_endpoints.state` в `'REVOKED'`.

### 6.2. Режим технического обслуживания (`maintenance = true`, `VK-P1-1`)

Контроль `channel_connection_controls.maintenance` (`P07-06-CONTRACT §4.4`) строго разделён между входящим и исходящим контурами без дублирующей проверки внутри `VkChannelAdapter.send`:
- **Входящий контур (`message_new` / `message_event`):** при `ChannelAvailability.read(client, connectionId) === 'MAINTENANCE'` (`maintenance = true`) `vk.living-card.ts` рендерит экран `'MAINTENANCE_STUB'` (§5.3) с кнопкой `OPEN_LINK` на `${webPublicOrigin}/channels` без вызова доменных команд;
- **Исходящий контур (`P07-05a/05b`):** нетерминальный `'DEFER'` обеспечивается **выше по потоку в Phase A** `notifications/handler.ts` при `checkPrimaryCommunicationRight === 'CHANNEL_MAINTENANCE'` — уведомление откладывается **до** вызова адаптера и **без инкремента `attempt_count`**. Сам `VkChannelAdapter.send` повторно `maintenance` **не проверяет** (так как возврат `TEMPORARY` из `Adapter.send` привёл бы к обычному backoff через `OutboxStore` `RETRY_SQL` со сжиганием `attempt_count`, а не к нетерминальному `'DEFER'`).

---

## 7. Исходящая доставка (`Adapter` для P07-05), `format_data` и `random_id`

### 7.1. `AdapterCapabilities` для `P07Provider = 'VK'`

```ts
export function createVkAdapterCapabilities(
  config: Pick<VkConnectionConfig, 'vkContactProofEnabled'>,
): AdapterCapabilities {
  const proofEnabled = config.vkContactProofEnabled === true;
  return Object.freeze({
    provider: 'VK' satisfies P07Provider,
    contactProof: {
      available: proofEnabled,
      methods: (proofEnabled ? ['VK_MINIAPP_CONTACT'] : []) as readonly ChannelProofMethod[],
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
}

export const VK_D105_ADAPTER_CAPABILITIES: AdapterCapabilities = createVkAdapterCapabilities({
  vkContactProofEnabled: false,
});

export const VK_ACTIVE_ADAPTER_CAPABILITIES: AdapterCapabilities = createVkAdapterCapabilities({
  vkContactProofEnabled: true,
});
```
*(В экземпляре `VkChannelAdapter` метод `capabilities()` возвращает `createVkAdapterCapabilities(this.config)`.)*

### 7.2. Детерминированный ненулевой 32-битный `random_id` и стабильное заполнение `format_data` (`P2-2`)

VK `messages.send` (`v = "5.199"`) принимает `peer_ids: [String(peerId)]`, чистый текст `message`, `format_data` (UTF-16 `items` из `vk.format.ts` / `renderVkFormattedText`) и обязательный ненулевой знаковый `int32` `random_id`.

В `VkChannelAdapter.send(route, message, signal)`:
1. Если тело уведомления несёт сериализованный микро-AST `FormattedText` JSON, адаптер разбирает его и передаёт в `renderVkFormattedText`; если передана обычная строка уведомления, пустая строка отклоняется как `PERMANENT` (по образцу `max.adapter.ts:206-210, 272-274`), а непустой текст усекается до `MAX_RENDERED_TEXT_LENGTH - 'FixLevelUp\n'.length` (`4085` UTF-16 символов включая `'…'`, т. е. `slice(0, 4084) + '…'`) и передаётся как `[bold('FixLevelUp'), userText('\n' + boundedPlainText)]` (`userText` из `typography.ts:107-111` не вызывает `assertNoRawMarkdown`, исключая ложный отказ `RAW_MARKDOWN` на тексте сотрудников/клиентов в `STAFF_MESSAGE`/`INQUIRY_REPLY`), благодаря чему параметр `format_data = JSON.stringify({ version: 1, items })` (UTF-16 `offset`/`length`) стабильно присутствует и во всех исходящих уведомлениях.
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
| VK error `901` / `902` / `7` | Через `shared/endpoints.ts`: `ensureChannelEndpoint(client, { connectionId, subject })` + прямой вызов `recordEndpointPermissionEvent(client, { ..., sourceKind: 'SEND_BLOCKED_403' })` (без `inboxId`, с БД `clock_timestamp()` и `sendBlockedSourceEpoch`; ошибка записи в БД перехватывается best-effort по образцу `max.adapter.ts:385-400`, вызов `:297`, чтобы классификация `'BLOCKED'` никогда не терялась) | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'BLOCKED' }` |
| VK error `6` / `9` или HTTP `429` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: retryAfterMs ?? 2000, failureKind: 'RATE_LIMIT' }` |
| VK error `1` / `10` или HTTP `500..599` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: 5000, failureKind: 'TEMPORARY' }` |
| VK error `5` (auth) / `100` (bad params) / `917` | — | `{ outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' }` |
| Сетевой таймаут (`AbortError`) / обрыв сокета | — | `{ outcome: 'UNKNOWN', externalMessageId: null, retryAfterMs: null, failureKind: 'UNKNOWN_OUTCOME' }` |

`queryDelivery(route, query)` всегда возвращает `'UNKNOWN'` без сетевых запросов (`deliveryStatusQuery: false`).

---

## 8. Верификация Mini App, снятие запрета `D105` (`Q22`) и маршруты `04c` (`VK-03`, `D117`, `D118`)

### 8.1. Строгий верификатор `verifyVkLaunchParams`

Для всех серверных вызовов VK Mini App (чтения файлов `04c` и подтверждения контакта после `Q22`) в `vk.codec.ts` используется строгий верификатор `verifyVkLaunchParams`:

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
   - `sign` обязан соответствовать `/^[A-Za-z0-9_-]{32,128}$/` *(диапазон 32..128 допускает совместимость с форматом query-подписи запуска VK, тогда как `verifyVkPhoneSignature` в §8.3 требует строго 43-символьный `SHA-256` `base64url` без `'='`)*;
   - `vk_user_id` и `vk_app_id` обязаны соответствовать `/^[1-9][0-9]{0,19}$/`;
   - **`vk_app_id === options.expectedAppId`** (иначе немедленный отказ — защита от переиспользования подписи другого Mini App);
   - **`vk_ts`** обязан соответствовать `/^[1-9][0-9]{9,10}$/`, переводится в секунды `tsSec = Number(vk_ts)` и проверяется окном свежести: `tsSec <= nowSec + futureSkewSeconds` и `nowSec - tsSec <= maxAgeSeconds` (иначе отказ).
3. **Точное RFC 3986 кодирование (совместимое с VK `rawurlencode`):**
   Все пары с ключами `key.startsWith('vk_')` обязаны соответствовать строгому нижнему регистру `LAUNCH_VK_KEY_PATTERN = /^vk_[a-z0-9_]+$/u` (`vk.codec.ts:37`; иначе отказ `null`), сортируются лексикографически по кодам символов UTF-16 (`a < b ? -1 : a > b ? 1 : 0`) и сериализуются функцией:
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
5. **Граница применения (подпись запуска не заменяет подпись телефона):** `verifyVkLaunchParams` подтверждает подлинность `vkAppId`, `vkUserId` и свежесть `vkTs` в сессии Mini App. При `vkContactProofEnabled = false` (`D105`) `VK_MINIAPP_CONTACT` остаётся заблокированным; при `vkContactProofEnabled = true` доказательство номера требует **дополнительной** проверки подписи `VKWebAppGetPhoneNumber` (§8.3).

### 8.2. Контракт снятия временного запрета `D105` после живой проверки `Q22` (Срез 2 `P07-VK-ACTIVE`)

Переход из режима `D105` в активный режим выполняется **только** после закрытия Контрольной точки 2 `VK-L5` (`Q22`, [контракт `P07-MAX-LIVE` §3.2](P07-MAX-LIVE-CONTRACT.md#32-матрица-live-vk-q22-прямая-проба-доставки-vk-l4-и-диагностика-vkwebappgetphonenumber)) на реальных клиентах iOS, Android, Web и `m.vk.ru` (включая вердикты `vkPhoneServerVerificationBasis === 'SIGN_ONLY_FOR_VERIFIED'` и `vkCrossChannelPolicyVerdict: 'PLATFORM_UNRESTRICTED' | 'CUSTOMER_CONSENT'`) и явного решения владельца. Разблокировка затрагивает строго следующие 7 узлов и реализуется отдельной аддитивной миграцией **`047` `20261211000100_p07_vk_active_unblock`** строго после уже существующих в репозитории `045` (`20261209000100_staff_pwa_core`) и `046` (`20261210000100_p04_ext_warranty_markup_referral`) без изменения прошлых миграций `025`/`026`/`044`:

1. **БД `foundation.channel_proofs` (аддитивная миграция `047`):**
   - снимается блокирующее ограничение `DROP CONSTRAINT channel_proofs_vk_disabled_check`;
   - ограничение `channel_proofs_sender_link_check` дополняется допустимой парой `(method = 'VK_MINIAPP_CONTACT' AND sender_link_kind = 'VK_MINIAPP_SIGN')`.
2. **БД `foundation.channel_inbox`, `foundation.channel_permission_events` и триггер `foundation.endpoint_bindings_guard()` (аддитивная миграция `047`):**
   - `channel_inbox_proof_method_check` допускает `'VK_MINIAPP_CONTACT'`;
   - `channel_inbox_sender_link_check` допускает `sender_link_kind = 'VK_MINIAPP_SIGN'` строго при непустом `sender_link_user_id` (`~ '[^[:space:]]'`) и `NULL` в `sender_link_contact_user_id` / `sender_link_from_id`;
   - `channel_inbox_proof_sender_pair_check` дополняется парой `(proof_method = 'VK_MINIAPP_CONTACT' AND sender_link_kind = 'VK_MINIAPP_SIGN')`;
   - `channel_perm_events_source_check` (`044:292`) расширяется значением **`'API_SYNC'`** для синхронизации разрешений по `messages.isMessagesFromGroupAllowed === 1` (§8.3);
   - **триггер `foundation.endpoint_bindings_guard()` (`026:219-263`) — закрытая спецификация обеих ветвей `vkCrossChannelPolicyVerdict` из `VK-L5 / Q22`:**
     - *Ветвь A (`vkCrossChannelPolicyVerdict = 'PLATFORM_UNRESTRICTED'`, правила VK не ограничивают межканальное использование подтверждённого номера):* миграция `047` выполняет `CREATE OR REPLACE FUNCTION foundation.endpoint_bindings_guard()`, заменяя в ветке `NEW.cross_channel_basis = 'PLATFORM_UNRESTRICTED'` (`026:231`) фильтр `c.provider = 'TG'` на **`c.provider IN ('TG', 'VK')`** (с обновлением текста исключения `'Platform-unrestricted basis only for Telegram or VK'`);
     - *Ветвь B (`vkCrossChannelPolicyVerdict = 'CUSTOMER_CONSENT'`, консервативный режим 152-ФЗ / ограничение правил VK по образцу MAX `D19`):* в `026:236-244` ветка `NEW.cross_channel_basis = 'CUSTOMER_CONSENT'` **уже** не имеет фильтра по `c.provider` и допускает `VK` при наличии действующего согласия `CROSS_CHANNEL_IDENTITY` в `foundation.consent_records`, поэтому миграция `047` **не изменяет** `foundation.endpoint_bindings_guard()` (оставляя `PLATFORM_UNRESTRICTED` только для `'TG'`).
   - Новых таблиц, RLS-политик (`relrowsecurity = false`) и новых ACL-грантов `047` не вводит (переиспользуются поколоночные гранты `025`/`026`/`044` для `fixlevelup_runtime`).
3. **Общие контракты (`packages/p03-contracts/src/p07.ts`):**
   - `P07_ACCEPTED_PROOF_METHODS.VK` меняется с `[]` на `['VK_MINIAPP_CONTACT']`;
   - в `P07_SENDER_LINK_KINDS`, `METHOD_SENDER_LINK`, `SenderLinkEvidence` и `decodeSenderLink` (`p07.ts:303-331`) добавляется вариант `{ readonly kind: 'VK_MINIAPP_SIGN'; readonly signVerified: true; readonly userId: string }`;
   - в `decodeP07ChannelProof` (**[`packages/p03-contracts/src/p07.ts:354`](../packages/p03-contracts/src/p07.ts#L354)**) **удаляется** отдельный безусловный запрет `if (method === 'VK_MINIAPP_CONTACT') { return fail('SEMANTIC', 'BAD_VALUE', ...); }` **и обязательно добавляется проверка привязки субъекта** (наряду с `MAX_MINIAPP_HMAC` на `:398-400`):
     `if (senderLink.kind === 'VK_MINIAPP_SIGN' && senderLink.userId !== subject) { return fail('SEMANTIC', 'BAD_VALUE', `${path}.senderLink.userId`); }`;
   - в `proofMethodAdmitted` (`packages/p03-contracts/src/p07.ts:431-441`) добавляется симметричная проверка `if (proof.method === 'VK_MINIAPP_CONTACT' && (proof.senderLink.kind !== 'VK_MINIAPP_SIGN' || proof.senderLink.userId !== proof.subject || proof.subject !== context.subject)) { return false; }`, а ветка `SYNTHETIC_TEST` (`:437-439`) **сохраняется только для `TG`** (`context.environment === 'SYNTHETIC' && context.provider === 'TG'`), поскольку у VK появляется реальный метод `VK_MINIAPP_CONTACT` (аналогично MAX).
4. **Общие примитивы `apps/api/src/channels/shared/{endpoints,ports,living-card-runner}.ts` и согласованность с `readiness-checker.ts`:**
   - в `ChannelPermissionSourceKind` и `CHANNEL_PERMISSION_SOURCE_KINDS` (`endpoints.ts:29-36, 179-184`) добавляется **`'API_SYNC'`** с проверкой инварианта `input.sourceKind === 'API_SYNC' => input.permissionState === 'ALLOWED'` (при `inboxId: null`), а в расчёте эпохи (`endpoints.ts:222-227`) для `sendBlocked || input.sourceKind === 'API_SYNC'` применяется `sendBlockedSourceEpoch(currentRow ? BigInt(currentRow.source_epoch) : null, nowMs)` и `occurredAt = nowRow.occurred_at` (исключая `STALE_OR_DUPLICATE_EVENT` в ту же миллисекунду); в `vk.permissions.ts` добавляется функция `syncVkPermissionFromApi(client, { connectionId, subject })`, которая под `p07_endpoint_lock_key` проверяет текущую проекцию `channel_endpoint_permissions` и при уже `'ALLOWED'` завершается no-op, иначе вызывает `recordEndpointPermissionEvent(..., { sourceKind: 'API_SYNC', permissionState: 'ALLOWED', inboxId: null })`;
   - в `expectedProofMethods` (`ports.ts:411-412`) ветка `case 'VK':` меняется на `return ['VK_MINIAPP_CONTACT'];`, в `vk.adapter.ts` рядом с `VK_D105_ADAPTER_CAPABILITIES` добавляется `VK_ACTIVE_ADAPTER_CAPABILITIES`. **Инвариант `readiness-checker.ts:548-555` (`ADAPTER` probe):** в `P07-VK-ACTIVE` активные VK-подключения обязаны иметь `vkContactProofEnabled: true` (проходят `ADAPTER` probe с `['VK_MINIAPP_CONTACT']`), тогда как откат `vkContactProofEnabled: false` намеренно возвращает `[]` и fail-closed проваливает `ADAPTER` probe с `ADAPTER_CAPABILITIES_MISMATCH`, блокируя ошибочный `C-tech PASS` и публикацию отключённого канала; в `live-acceptance-runner.ts:564` флаг `vkProofAutoEnable: false` сохраняется без изменений (диагностический `VK-L5` никогда не включает `VK_MINIAPP_CONTACT` автоматически);
   - в `LivingCardButton` (`ports.ts:223-238`) и `livingCardLayoutViolations` (`living-card-runner.ts:847-890`) добавляется вариант `OPEN_APP` (§4.2) и код нарушения `'OPEN_APP_INVALID'`.
5. **Доменные службы, авторизация чтения истории и вложений `04c` (`apps/api/src/requests/`, `apps/api/src/history/`, `apps/api/src/files/client-files/`, `apps/api/src/notifications/`):**
   - **изоляция `R` (`AC-P0-1`) в `requests/intake/channel-link.ts:718`:** `requests/intake/channel-link.ts` **не** импортирует `apps/api/src/channels/vk/`. Опциональный kill-switch флаг `readonly vkContactProofEnabled?: boolean` (по умолчанию `true` после `047`, читается из env `FIXLEVELUP_VK_CONTACT_PROOF_ENABLED`) добавляется по всей цепочке портов: `ChannelOfferPorts` (`apps/api/src/channels/admin/ports.ts:27-31`), `ChannelLinkIntakeConfig` (`apps/api/src/requests/intake/service.ts:160-166`), сборка `RequestIntake.channelLinkPorts` (`service.ts:748-783`), `ChannelLinkPorts` (`channel-link.ts:311-360`) и проводка в `bootstrap/t-main.ts`. На строке `channel-link.ts:718` безусловный запрет `if (choice.provider === 'VK')` заменяется на `if (choice.provider === 'VK' && ports.vkContactProofEnabled === false) { return deny('CHANNEL_NOT_READY'); }`, после чего VK проходит штатную проверку `ports.readiness` / `peekChoiceConnection` (наравне с MAX и TG);
   - **режим межканальной привязки (`cross_basis`) для `VK` в строгом соответствии с `vkCrossChannelPolicyVerdict` из `Q22`:**
     - *Ветвь A (`PLATFORM_UNRESTRICTED`):* в `requests/intake/channel.ts:65-72` (`BINDING_MODE.VK = { mode: 'ALLOWED', basis: 'PLATFORM_UNRESTRICTED' }`), `requests/identity/continuation.ts:1511`, `requests/identity/number-change.ts:321`, `requests/history/store.ts:157`, во всех четырёх проверках `history/access/authorize.ts:62, 104, 518-519, 568-570` (`ACTIVE_BINDING_CROSS_BASIS_SQL`, `ACTIVE_BINDING_CROSS_BASIS_IGNORE_MAINTENANCE_SQL` и `evaluateOwnerGroupBasis`) и в `files/client-files/lifecycle.ts:850-852` (`attachClientFileToExistingRequest` `uploader_cross_ok`) провайдер `'VK'` переводится в `mode: 'ALLOWED', basis: 'PLATFORM_UNRESTRICTED'`;
     - *Ветвь B (`CUSTOMER_CONSENT`):* в `requests/intake/channel.ts:65-72` (`BINDING_MODE.VK = { mode: 'CONSENT_REQUIRED', basis: null }`) + расширение consent-веток в `requests/identity/continuation.ts:1511`, `requests/identity/number-change.ts:321, 503`, `requests/history/store.ts:157-158, 163`, `history/access/authorize.ts:62-63, 77, 104-105, 119, 518-519, 568-570` и `files/client-files/lifecycle.ts:850-852` + активация экрана `CROSS_CHANNEL_CONSENT` (`AWAIT_CROSS_CONSENT`) в `vk.living-card.ts` (§5.4). **Важно (`Г3` и `D80`):** запрет смены номера `Г3` (`requests/identity/number-change.ts:366`) и ветка `MAX_LOCAL_ONLY` (`notifications/number-prompts.ts:915-922`) остаются **только для `'MAX'`** и на `'VK'` не распространяются, поскольку в VK ID смена номера внутри профиля поддерживается ([`P07-PLATFORMS.md:14`](P07-PLATFORMS.md#L14)).
6. **Конфигурация адаптера, `t-worker.ts`, `VK_MIRROR` и каталог `P07-ADM`:**
   - в `VkConnectionConfig` включается `vkContactProofEnabled: true` с заменой скалярного `vkPhoneVerifiedField` на платформо-зависимую политику `vkPhoneVerifiedPolicy` по результату `VK-L5` (синхронно обновляются `apps/api/src/channels/vk/{vk.types,vk.module,vk.adapter}.ts` и `apps/api/src/bootstrap/t-worker.ts:301-321`) и обязательными `expectedAppId`, `appSecret`, `groupId`; подключается `VK_MIRROR` (§8.5);
   - в [`P07-ADM-UI`](P07-ADM-UI-SPEC.md) публикация `VK` в публичном каталоге по-прежнему открывается только после прохождения `B + C-tech + D + C-live` (проверки не обходятся).
7. **Обязательный перечень обновляемых пинов миграции `047`, схемы, smoke-скриптов и существующих тестов:**
   - **Схема и профили БД:** `prisma/schema.prisma` (если затронуты аннотации), `apps/api/src/infrastructure/database/p07-profile-catalog.ts` (`P07_HEAD = '20261211000100_p07_vk_active_unblock'`, `P07_MIGRATIONS` — 47 записей, `P07_HISTORY_MANIFEST_DIGEST`, `P07_PROFILE_PINS`); `legacy-readiness.ts` (`P07_CATALOG_PIN`) **не** переснимается, так как `047` не меняет `permissions` и каталог P04;
   - **Smoke-скрипты и фикстуры цепочки миграций:** `infra/p0305-browser-smoke/launch.mjs:61-105` (`EXCLUDED_P07_MIGRATIONS`, `P07_CHAIN_LENGTH`), `infra/p0305-browser-smoke/inventory-check.mjs:35, 39, 72, 77` (длина `47` и последняя миграция `047`), `apps/api/tests/auth-db-fixture.ts:37-87` (`expectedP07Steps`);
   - **DB-тесты с пинами на `P07_HEAD` / число миграций `46` / `continueChain()`:** `apps/api/tests/p04-ext-migrations-db.test.ts:247, 631-632`, `apps/api/tests/p04-ext-columns-db.test.ts:325-326`, `apps/api/tests/staff-pwa-migrations-db.test.ts:884-885`, `apps/api/tests/p07-044-migrations-db.test.ts:156, 997`, `apps/api/tests/p07-06-migrations-db.test.ts:272, 314`, `apps/api/tests/p07-profile-db.test.ts:73, 219`, `apps/api/tests/p07-upgrade-db.test.ts:275`, `apps/api/tests/p07-store-migrations-db.test.ts:57-59` (`indexOf(MIGRATION_043) + 4`), `apps/api/tests/p07-store-upgrade-db.test.ts:438, 459-460`;
   - **Существующие тесты с прежними негативными ожиданиями по `D21`/`D105` и сигнатуре `VkTCompositionInput`:** `apps/api/tests/p07-vk-files-04c.test.ts:505` (перенос `revocationGate`/`revocationJournal`/`clientFileLedger` на верхний уровень аргумента `createVkTCompositionModule` при замене `offerPorts` на `ChannelOfferPorts`), `apps/api/tests/p07-proof-dto-unit.test.ts:102`, `apps/api/tests/p07-04-test-helpers.ts`, `apps/api/tests/p07-proof-db.test.ts:72-84` (ранее ждал `23514` на `VK_MINIAPP_CONTACT`), `apps/api/tests/p07-identity-db.test.ts:72-86` (обновляется в Ветви A под допуск `PLATFORM_UNRESTRICTED` для `VK`, в Ветви B сохраняет `23514`), `apps/api/tests/p07-channel-link-db.test.ts:403-407` (ранее ждал `CHANNEL_NOT_READY` для `VK`), `apps/api/tests/p07-channel-submit-db.test.ts:466-468` (ранее ждал `modes.vk === 'LOCAL_ONLY'`), `apps/api/tests/p07-fixture.ts:370-371` (`bindEndpoint` для `VK`), `apps/api/tests/p07-adapter-permissions-db.test.ts:47, 72, 169` (добавить `'API_SYNC'`), `apps/api/tests/p07-vk-adapter.test.ts:108-118`, `apps/api/tests/p07-adapter-contract.test.ts:429`, `apps/api/tests/p07-max-live-readiness-checker.test.ts`, `apps/miniapp/tests/foundation.test.tsx:142, 195, 265-278` *(в `apps/api/tests/p07-notify-number-change.test.ts:819-823` отказ `422` проверяет чужой `VK_MINIAPP_CONTACT` в `MAX`-контексте `maxEp.context`, поэтому тест сохраняется зелёным без поломки, а `:62-80` обслуживают `'TG' | 'MAX'`; по желанию можно добавить отдельный положительный `VK`-кейс)*.

### 8.3. Серверный источник истины о верификации номера, `VKWebAppGetPhoneNumber` (`phone_number` + `sign`) и `VKWebAppAllowMessagesFromGroup`

**Криптографическая граница `sign` и обязательный вердикт `Q22`:**
Подпись `sign` в ответе `VKWebAppGetPhoneNumber` (`SHA-256` в `base64url` от `${vkAppId}${appSecret}${vkUserId}phone_number${phone_number}`) гарантирует неизменность `vkAppId`, `vkUserId` и `phone_number`, но **не покрывает** булево поле `is_verified` / `isValid`, передаваемое браузером. Поэтому:
- прогон `VK-L5 / Q22` обязан документально и негативным тестом (аккаунт без привязанного/подтверждённого номера на iOS, Android, Web и `m.vk.ru`) доказать, **выдаёт ли VK подписанную пару `(phone_number, sign)` исключительно для подтверждённого в VK ID номера** (либо указать другой серверно проверяемый метод VK API для проверки статуса);
- если `Q22` подтвердит, что VK подписывает только верифицированный номер (`vkPhoneServerVerificationBasis === 'SIGN_ONLY_FOR_VERIFIED'`) — **серверным доказательством верификации выступает сама подпись `sign`** (а неподписанный клиентский флаг `is_verified` / `isValid` используется лишь как дополнительный fail-closed фильтр через `VkPhoneVerifiedPolicy` после проверки `sign`, никогда не являясь самостоятельным источником доверия);
- если `Q22` выявит, что VK способен выдать `sign` для неподтверждённого номера и альтернативной серверной проверки VK API нет — **разблокировка `VK_MINIAPP_CONTACT` запрещается** (доверять неподписанному флагу из браузера запрещено; клиенты используют веб-форму / голосовой код `А1.2` по `D117`).

В активном режиме (`vkContactProofEnabled = true`, после положительного решения по `Q22`) клиент VK Mini App запрашивает номер через `VKWebAppGetPhoneNumber`, опционально запрашивает `VKWebAppAllowMessagesFromGroup` (`{ group_id }`) и отправляет результат на сервер (`vk.contact-proof.ts`):

- **HTTP-маршрут и `RouteFamilyPolicy`:** `POST /api/v1/channels/vk/miniapp/contact/:connectionId`
  - **Политика тела (`vk.module.ts` `VK_ROUTE_FAMILY_POLICIES`):** префикс `/api/v1/channels/vk/miniapp/contact` регистрируется с **`rawBody: true, bodyLimit: 16_384`** (`Cache-Control: no-store, no-cache, max-age=0, must-revalidate`, `Pragma: no-cache`, `problem`: `application/json; charset=utf-8`), чтобы `payloadSha256 = sha256Hex(rawBodyBytes)` вычислялся детерминированно от точных UTF-8 байт запроса без зависимости от порядка ключей JSON (по образцу `max.http.ts:119-148`).
  - **Заголовки и ограничения:**
    - query-строка строго запрещена (`?` → `400 INVALID_REQUEST`);
    - `Content-Type: application/json` (с опциональным `charset=utf-8`), тело `<= 16_384` байт (`413 PAYLOAD_TOO_LARGE`);
    - `X-Vk-Launch-Params` — обязательный **одиночный** заголовок (`16..8192` байт; дубль/отсутствие → `401 MINIAPP_LAUNCH_PARAMS_INVALID`);
    - `X-Channel-Connection-Id` — обязательный **одиночный** заголовок, строгий UUID, совпадающий с `:connectionId` (невалидный `:connectionId` → `404 CONNECTION_UNKNOWN`; несовпадение/дубль заголовка → `400 INVALID_REQUEST`).
  - **Тело запроса (закрытый JSON-объект без лишних ключей; лишние ключи / битый JSON → `400 INVALID_REQUEST`):**
    1) *Успешный ответ bridge:*
       `{ bridgePayload: { phone_number: string, sign: string, is_verified?: boolean, isValid?: boolean }, idempotencyKey: string }`
       (`phone_number` `1..32` симв., `sign` строго `/^[A-Za-z0-9_-]{43}$/`, `idempotencyKey` строго `/^[A-Za-z0-9:_-]{8,128}$/`).
    2) *Явный отказ пользователя в bridge:*
       `{ error: 'user_refused_provide_phone_number', idempotencyKey: string }` (после успешного `verifyVkLaunchParams` возвращает `409 { ok: false, code: 'CONTACT_REFUSED' }` без записи в `channel_proofs` и `channel_inbox`).
  - **Предусловия подключения (fail-closed до криптографии и БД):**
    - неизвестный `:connectionId` / `provider !== 'VK'` / несовпадение `environment` → `404 { ok: false, code: 'CONNECTION_UNKNOWN' }`;
    - `state !== 'ACTIVE'` (`SUSPENDED`) → `403 { ok: false, code: 'CONNECTION_SUSPENDED' }`;
    - `maintenance === true` → `503 { ok: false, code: 'CHANNEL_NOT_READY' }`;
    - `config.vkContactProofEnabled !== true` → `409 { ok: false, code: 'CHANNEL_NOT_READY' }`;
    - неполный конфиг (`!expectedAppId || !appSecret || !groupId`) → `503 { ok: false, code: 'CHANNEL_NOT_READY' }`.
- **Алгоритм серверной проверки и доменного эффекта (5 шагов — криптоподпись `sign` строго ДО неподписанного флага):**
  1. **Проверка `verifyVkLaunchParams` (§8.1):** декодирует `X-Vk-Launch-Params` с окном свежести **`maxAgeSeconds = 900`** (15 минут, согласовано с `proofTtlMinutes` и `max.proof.ts`) и `futureSkewSeconds = 60`, подтверждает `vkAppId === config.expectedAppId` и `HMAC-SHA256` по `config.appSecret`, извлекая доверенные `subject = verifiedLaunch.vkUserId` и `platform = verifiedLaunch.params['vk_platform']`. При просрочке `vk_ts` → `401 MINIAPP_LAUNCH_PARAMS_EXPIRED`, иначе при ошибке → `401 MINIAPP_LAUNCH_PARAMS_INVALID`. Если в теле передан `{ error: 'user_refused_provide_phone_number' }` → немедленный `409 CONTACT_REFUSED`.
  2. **Криптографическая проверка подписи телефона `verifyVkPhoneSignature` (ДО проверки неподписанного флага, исключая оракул на невалидной подписи):**
     ```ts
     const expectedSign = createHash('sha256')
       .update(`${verifiedLaunch.vkAppId}${config.appSecret}${verifiedLaunch.vkUserId}phone_number${rawPhoneNumber}`, 'utf8')
       .digest('base64url'); // строго 43 символа без trailing '='
     ```
     где `rawPhoneNumber = body.bridgePayload.phone_number` (точная ненормализованная строка до приведения к `E.164`). Сравнение с `body.bridgePayload.sign` выполняется строго через `timingSafeEqual` по UTF-8 буферам одинаковой длины (при несовпадении формата `/^[A-Za-z0-9_-]{43}$/`, длины или содержимого → `422 CHANNEL_PROOF_REQUIRED`).
  3. **Дополнительная платформо-зависимая фильтрация клиентского признака (`VkPhoneVerifiedPolicy`, `Q22`):**
     - если в `bridgePayload` присутствует `is_verified` и `is_verified !== true` → `422 CHANNEL_PROOF_REQUIRED`;
     - если в `bridgePayload` присутствует `isValid` и `isValid !== true` → `422 CHANNEL_PROOF_REQUIRED`;
     - если `config.vkPhoneVerifiedPolicy?.requiredFieldByPlatform?.[platform]` задаёт ожидаемое поле `F`, то `bridgePayload[F] === true` обязательно (отсутствие или `!== true` → `422 CHANNEL_PROOF_REQUIRED`);
     - если `config.vkPhoneVerifiedPolicy?.strictPlatformMatch === true` и `platform` отсутствует в `requiredFieldByPlatform` → `422 CHANNEL_PROOF_REQUIRED`.
     *(Такая политика корректно обслуживает iOS/Android и Web/`m.vk.ru` одновременно на одном `connectionId`.)*
  4. **Нормализация, идемпотентность в `channel_inbox` ДО `admitForEvent`, `ProofAdmissionService` (`issuedAt: string`) и `received_at = admission.receivedAt` (`044` + `047`):**
     - `rawPhoneNumber` нормализуется в `E.164` (`normalizePhoneToE164`; невалидный номер → `422 CHANNEL_PROOF_REQUIRED`);
     - `payloadSha256 = sha256Hex(rawBodyBytes)` (64 lowercase hex);
     - `idempotencyDigest = sha256Hex(body.idempotencyKey)`;
     - `externalEventId = 'vk-miniapp:' + connectionId + ':' + verifiedLaunch.vkUserId + ':' + idempotencyDigest.slice(0, 24)` (длина `<= 93 <= 128`, без пробелов);
     - `dedupeKey = 'vk:miniapp:contact:' + idempotencyDigest` (длина `83 <= 200`);
     - **Фаза 1 (строгий порядок в `Tx 1` — проверка `channel_inbox` ДО `admitForEvent`, чтобы повтор с `futureSkew` или конфликт тела не роняли `channel-policy.ts:226` с `CHANNEL_PROOF_REQUIRED`):**
       1) сначала выполняется поиск существующей строки `foundation.channel_inbox` по `(connection_id, dedupe_key)` (`SELECT id, state, payload_sha256 FROM foundation.channel_inbox WHERE connection_id = $1 AND dedupe_key = $2`):
          - если строка найдена и `payload_sha256 !== payloadSha256` → немедленный `409 { ok: false, code: 'IDEMPOTENCY_CONFLICT' }`;
          - если строка найдена с тем же `payload_sha256` и `state === 'PROCESSED'` → читается текущее состояние `channel_living_cards.screen_kind` (fallback `'MAIN_MENU'`) и `channel_endpoint_permissions.permission_state === 'ALLOWED'` и возвращается идемпотентный `200 { ok: true, replayed: true, nextScreen, permissionSynced }` (без повторного вызова `admitForEvent`!);
          - если строка найдена с тем же `payload_sha256` и `state === 'IGNORED'` (ранее отклонена как протухшая) → `409 { ok: false, code: 'CHANNEL_PROOF_STALE' }`;
          - если строка найдена с тем же `payload_sha256` и `state IN ('RECEIVED', 'FAILED')` → активная параллельная обработка, возвращается `503 { ok: false, code: 'INBOX_UNAVAILABLE' }`;
       2) только для **новой** записи вычисляется `issuedAt = new Date(Math.min(verifiedLaunch.vkTs * 1000, receivedAt.getTime())).toISOString()` — **ISO-8601 `string`** (сигнатура `ProofAdmissionInput.issuedAt` в `apps/api/src/requests/intake/channel-policy.ts:122`, с защитой от `+60с` future-skew, гарантирующей `issuedAt <= receivedAt` и `receivedAt - issuedAt <= 900с`) и вызывается `ProofAdmissionService.admitForEvent(client, { connectionId, externalEventId, issuedAt, receivedAt: receivedAt.toISOString() })`;
       3) собирается `P07ChannelProof` через `decodeP07ChannelProof` (`method: 'VK_MINIAPP_CONTACT'`, `senderLink: { kind: 'VK_MINIAPP_SIGN', signVerified: true, userId: verifiedLaunch.vkUserId }`) и выполняется `INSERT INTO foundation.channel_inbox` с обязательной передачей **`received_at = admission.receivedAt`** (по образцу `max.inbox.ts:238`, исключая рассинхрон `clock_timestamp()` с `valid_until` и ошибку `23514` в `channel_inbox_proof_check` `044:94`), `event_kind = 'CONTACT'`, `subject = verifiedLaunch.vkUserId`, `chat_address = verifiedLaunch.vkUserId`, `external_event_id`, `dedupe_key`, `payload_sha256`, `state = 'RECEIVED'`, `proof_admission_id = admission.id`, `proof_method = 'VK_MINIAPP_CONTACT'`, `proof_number_*` (AEAD `ChannelInlineCipher.seal('p07/channel-inbox/proof/v1', inboxProofAadContext(connectionId, subject), ...)`), `sender_link_kind = 'VK_MINIAPP_SIGN'`, `sender_link_user_id = verifiedLaunch.vkUserId`, `sender_link_contact_user_id = NULL`, `sender_link_from_id = NULL`, `text_* = NULL`, `ON CONFLICT (connection_id, dedupe_key) DO NOTHING` (при гонке `0` строк — повтор шага 1);
       4) если `admissionResult.admission.fresh !== true` → в той же транзакции захваченная строка `channel_inbox` немедленно переводится в `state = 'IGNORED'` со скрабом всех `proof_*`/`sender_link_*`/`text_*` в `NULL` и заполнением `processed_at`, `pii_scrubbed_at` (`D106`, по образцу `p07-max-t-http-e2e.test.ts:1351-1352`), транзакция коммитится и контроллер возвращает **`409 { ok: false, code: 'CHANNEL_PROOF_STALE' }`** (в точном соответствии с `RequestFailure('CHANNEL_PROOF_STALE')` в `common/request-failure.ts:43`).
  5. **Синхронизация права связи (`API_SYNC`), доменное продолжение (`handleVerifiedContact`) и затирание ПД (`D106`):**
     - *Best-effort синхронизация `VKWebAppAllowMessagesFromGroup`:* клиентский результат `VKWebAppAllowMessagesFromGroup` в теле запроса **не принимается как серверное доказательство** и никогда напрямую не переводит `channel_endpoint_permissions` в `'ALLOWED'`. Вместо этого сервер (вне транзакции БД, с таймаутом `AbortSignal.timeout(3_200)` и перехватом сетевой ошибки) вызывает `messages.isMessagesFromGroupAllowed({ group_id: config.groupId, user_id: verifiedLaunch.vkUserId, access_token })`: при `response.is_allowed === 1` вызывается `syncVkPermissionFromApi(client, { connectionId, subject: verifiedLaunch.vkUserId })` (`sourceKind = 'API_SYNC'`, §8.2 п.4); отказ пользователя разрешить сообщения от группы не блокирует подтверждение номера, сохраняя право отправки уведомлений в чат невыданным (`notifications/routing.ts:380`).
     - *Доменное продолжение (Фаза 2):* вызывается `VkLivingCardService.handleVerifiedContact(client, { context, proof, inboxId })` — идентично конвейеру `max.living-card.ts:3277-3628`: (1) отложенный `A1_CLAIM` (`claimLink`), (2) отложенный `A3_BIND` (`bindPhoneLink`), (3) отложенное `POST_A1_CONSENT`, (4) активный промпт `D80` (`NumberPrompt`), (5) иначе `identity.continueHistory(client, { context, proof })` (при `CONSENT_REQUIRED` → сохраняет `AWAIT_CROSS_CONSENT` и экран `CROSS_CHANNEL_CONSENT`, иначе → открывает `INTAKE_BUILDER` / `MAIN_MENU` и обновляет Living Card в чате, если право связи `'ALLOWED'`).
     - *Завершение и очистка ПД (Фаза 3, `D106`):* `markVkInboxProcessedAndScrub(client, inboxId, 'PROCESSED')` в той же транзакции обнуляет все колонки `proof_*`, `sender_link_*` и `text_*` в `NULL` и фиксирует `processed_at`, `pii_scrubbed_at`.
- **Контракт HTTP-ответов `POST /api/v1/channels/vk/miniapp/contact/:connectionId` (`application/json; charset=utf-8`, `Cache-Control: no-store`, без ПД/телефонов/`proofId`/`requestId`):**
  - `200 OK`: `{ ok: true, replayed: boolean, nextScreen: LivingCardScreenKind, permissionSynced: boolean }`
  - `400`: `{ ok: false, code: 'INVALID_REQUEST' }`
  - `401`: `{ ok: false, code: 'MINIAPP_LAUNCH_PARAMS_INVALID' | 'MINIAPP_LAUNCH_PARAMS_EXPIRED' }`
  - `403`: `{ ok: false, code: 'CONNECTION_SUSPENDED' }`
  - `404`: `{ ok: false, code: 'CONNECTION_UNKNOWN' }`
  - `409`: `{ ok: false, code: 'CHANNEL_NOT_READY' | 'CONTACT_REFUSED' | 'IDEMPOTENCY_CONFLICT' | 'CHANNEL_PROOF_STALE' }`
  - `413`: `{ ok: false, code: 'PAYLOAD_TOO_LARGE' }`
  - `422`: `{ ok: false, code: 'CHANNEL_PROOF_REQUIRED' }`
  - `500`: `{ ok: false, code: 'INTERNAL_ERROR' }`
  - `503`: `{ ok: false, code: 'CHANNEL_NOT_READY' | 'INBOX_UNAVAILABLE' }`

### 8.4. Маршруты `vk.miniapp-files.ts` (`04c`) и интеграция с `apps/miniapp` (`D113`, `D118`)

- **Серверный контроллер (`vk.miniapp-files.ts`, Срез 1):** по образцу [`MaxMiniAppFilesController` (`max.miniapp-files.ts:214-491`)](../apps/api/src/channels/max/max.miniapp-files.ts#L214) реализует самостоятельный `VkMiniAppFilesController` + `dispatchVkMiniAppFilesRequest` для всех 5 маршрутов `/api/v1/channels/vk/miniapp/files/{bootstrap, :fileId/metadata, :fileId/claims, :fileId/claims/:claimId/content, :fileId/claims/:claimId/release}` с проверкой заголовка `X-Vk-Launch-Params` через `verifyVkLaunchParams` (`provider = 'VK'`), запретом query-параметров (`400`), `Cache-Control: no-store` (включая `RouteFamilyPolicy` в `vk.module.ts` с `bodyLimit: 16_384, rawBody: false`), фото `JPEG / PNG / WebP` по `Q04c-5`, снятием `sourceKind` и `keepalive: true` на `release` (не задействуя 1-маршрутный `ClientFilesSheetController` из `files-sheet.ts:38`, который обслуживает только `'telegram' | 'max'`).
- **Синтетический SQL-сидинг в `p07-vk-files-04c.test.ts` (Срез 1):** поскольку в Срезе 1 `proofMethodAdmitted` (`p07.ts:437-439`) разрешает `SYNTHETIC_TEST` только для `'TG'`, тест `p07-vk-files-04c.test.ts` засевает согласованную цепочку таблиц (`SYNTHETIC_TEST` в `channel_proofs` по `025:345`, `endpoint_bindings`, `consent_records`, `requests`, `client_file_*`, `OPEN_FILES_SHEET`) напрямую через SQL-фикстуры в изолированной БД `T`, проверяя все 5 маршрутов и `authorizeClientRead` без ослабления runtime-барьера `D105`.
- **Дельта `apps/miniapp` в Срезе 1 и Срезе 2 (без новых npm-зависимостей):**
  - *Срез 1 (уже реализован в рабочем дереве):* в [`apps/miniapp/src/sheet-protocol.ts`](../apps/miniapp/src/sheet-protocol.ts#L10-L112) добавлены провайдер `'vk'`, маршрут `/vk/files`, заголовок `'X-Vk-Launch-Params'` и раздельная фильтрация фрагмента в `parseFragmentParams` (`:83-88`, без сопоставления `'vk'` с regex MAX); в [`apps/miniapp/src/webapp.ts`](../apps/miniapp/src/webapp.ts#L12-L189) `BRIDGE_SCRIPT` пропускает загрузку внешнего скрипта для `'vk'`, `readInitData('vk')` читает `window.location.search.replace(/^\?/, '')` (`16..8192` байт), а `readyPlatformSheet('vk')` шлёт lightweight `VKWebAppInit` через `AndroidBridge` / `webkit.messageHandlers` / `window.parent.postMessage` без добавления `@vkontakte/vk-bridge` в `apps/miniapp/package.json` (`foundation.test.tsx:265-278`).
  - *Срез 2 (`P07-VK-ACTIVE`):*
    1. В `apps/miniapp/src/main.tsx` (`:12-14`): `loadSheetBridge(pathname)` сохраняет вызов по одному `pathname` (без аргумента `hash`, сохраняя `foundation.test.tsx:42-44`); при необходимости `location` (`{ hash, search }`) передаётся в `<MiniAppShell pathname={pathname} location={location} />`.
    2. В `apps/miniapp/src/sheet-protocol.ts`: расширение `SheetRoute` типом `{ readonly kind: 'APP'; readonly provider: 'vk' }`; `resolveSheetRoute(pathname)` сохраняет 1-аргументную сигнатуру так, чтобы `/` **всегда** возвращал `{ kind: 'FOUNDATION' }` (неизменность стенда P01!), `/vk/request` → `{ kind: 'REQUEST', provider: 'vk' }`, а `/vk/app` → `{ kind: 'APP', provider: 'vk' }` (дальнейшая `#hash`-диспетчеризация `ui=` → `<FilesSheet />`, `s=request` → `<VkRequestSheet />`, `s=app` или только `c=` → хаб выполняется внутри `<VkAppHub />`, а в `P07-MINIAPP-UI` — внутри `<ServiceBookApp />`); добавление `parseVkContactFragment(fragment, search)` (принимает `#c=<uuid>` и `#s=request&c=<uuid>`, запрещает `FORBIDDEN_QUERY_KEYS`, длина `< 80`) и `vkContactUrl(connectionId) = '/api/v1/channels/vk/miniapp/contact/' + encodeURIComponent(connectionId)`.
    3. В `apps/miniapp/src/webapp.ts`: сигнатура `loadSheetBridge(pathname: string, install?: (url: string) => Promise<void>)` **сохраняется без аргумента `hash`** (`foundation.test.tsx:42-44`), внутри расширяется только проверка до `FILES | REQUEST | APP`; сохраняются `platformBridge('vk') === null`, `readPlatformTheme('vk') === null`, `closePlatformSheet('vk') === false`, `requestPlatformContact('vk') === { kind: 'UNSUPPORTED' }` (`foundation.test.tsx:77-80`), а для VK добавляются отдельные lightweight-вызовы `requestVkPhoneNumber()` (`VKWebAppGetPhoneNumber` через `postMessage` / WebView bridge с `request_id` и прослушиванием `VKWebAppGetPhoneNumberResult` / `VKWebAppGetPhoneNumberFailed`), `requestVkAllowMessages(groupId)` (`VKWebAppAllowMessagesFromGroup`) и `closeVkMiniApp()` (`VKWebAppClose`), строго без новых зависимостей в `apps/miniapp/package.json`.
    4. В `apps/miniapp/src/shell.tsx`: актуализация комментария маршрутов (`:9-12`), добавление опционального пропа `location?: { readonly hash: string; readonly search: string }`, включение `route.kind === 'APP'` в `routeProvider` (чтобы вызывались `readyPlatformSheet('vk')` и `applyPlatformTheme('vk')`), диспетчеризация `route.kind === 'REQUEST'` по `route.provider` (`'max' ? <RequestSheet /> : <VkRequestSheet />`, с сохранением буквальных подстрок `foundation.test.tsx:243-245, 257` и синхронным обновлением [`foundation.test.tsx:195`](../apps/miniapp/tests/foundation.test.tsx#L195)) и рендер `<VkAppHub location={place} />` для `route.kind === 'APP'`.

### 8.5. Интеграция VK-дубля уведомлений сотрудников (`VK_MIRROR`, `STAFF-PWA-CORE` §4)

Поскольку миграция `045` (`20261209000100_staff_pwa_core`) уже присутствует в репозитории, а [`STAFF-PWA-CORE-SPEC.md`](STAFF-PWA-CORE-SPEC.md) и [`STAFF-PWA-CORE-CONTRACT.md` §4](STAFF-PWA-CORE-CONTRACT.md) закрепляют подключение провайдера `VK` к общим портам уведомлений сотрудников без изменения таблиц `045`, в объём `P07-VK-ACTIVE` входит:
1. **Перехват одноразового кода `FLS-XXXX-XXXX` в `vk.living-card.ts`:** в `VkTCompositionInput.overrides` (`vk.module.ts`) добавляется опциональный обработчик `onStaffAlertLinkCode?: (input: { connectionId: string; subject: string; peerId: string; code: string }) => Promise<{ handled: boolean; replyText?: string }>` (по образцу `MaxTCompositionInput` в `bootstrap/t-main.ts:335-342`). В `VkLivingCardService.processVerifiedEvent` на `message_new` в личном диалоге (`from_id > 0 && peer_id === from_id`) **до** маршрутизации клиентской `LivingCard` (`D105_NOTICE` / `MAIN_MENU`) обрезанный `message.text.trim()` проверяется регистронезависимо на `/^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$/iu` с нормализацией `normalizedCode = trimmed.toUpperCase()` (по образцу `max.living-card.ts:4915` и `max-alert-bridge.ts:148`). При совпадении вызывается `onStaffAlertLinkCode` → `consumeStaffAlertLinkCode(client, { provider: 'VK', connectionId, externalSubject: subject, code: normalizedCode })` (`alert-channels.service.ts:87-94`), отправляется короткий ответный текст через `messages.send` (без создания `endpoint_bindings` или `channel_proofs`), строка `channel_inbox` переводится в `'PROCESSED'` с затиранием ПД (`D106`).
2. **Порты привязки и отправки (`apps/api/src/staff-notifications/alert-channels-bridge/vk-alert-bridge.ts`, `t-main.ts`, `t-worker.ts`):**
   - в `bootstrap/t-main.ts` `AlertChannelBindingPort` объединяет активные подключения MAX и VK: `isProviderAvailable('VK')` возвращает `true` при наличии активного VK-подключения с `groupId` (снимая `503 NOT_READY` на `POST /api/v1/staff/alert-channels/VK/link-tokens`), а `getBotDeepLink('VK')` возвращает `'https://vk.com/im?sel=-' + groupId`;
   - в `bootstrap/t-worker.ts` `StaffMirrorSenderPort` обрабатывает `provider === 'VK'` (`VK_MIRROR`), отправляя короткое служебное уведомление без ПДн клиента (`D119`) через экземпляр `VkChannelAdapter` / `VkBotApiClient` **без клиентского `pool`**, чтобы возможная ошибка доставки сотруднику (`901`/`902`/`7`) **никогда** не создавала и не мутировала записи клиентской таблицы `foundation.channel_endpoints`; синхронно на `:301-321` в `buildTWorkerAdapterRegistry` чтение `vkPhoneVerifiedField` переводится на `vkPhoneVerifiedPolicy`.

---

## 9. Безопасность, логирование (`SafeLogger`) и граница релизной сборки `R` (`AC-P0-1`)

- **Запрет ПД в логах:** `SafeLogger` (`apps/api/src/runtime/safe-logger.ts`) использует только 6 закрытых литералов `channel_*` из `P07-ADAPTER-CORE` и никогда не пишет `secret`, `accessToken`, `confirmationToken`, `appSecret`, телефоны, текст `message_new` или `rawBody`. В тестах используются только Gitleaks-безопасные синтетические секреты.
- **Сетевая гигиена и бюджеты таймаутов:** `fetch` вызывается с `redirect: 'error'`, URL зафиксирован на `https://api.vk.com/method/` (без возможности SSRF); загрузка входящих фото в Срезе 2 (`vk.cdn-downloader.ts`) изолирована на `node:https.request` + `node:dns/promises` с pinned public IP и закрытым allowlist VK CDN без передачи `access_token`. В синхронном входящем Callback API (`4 500 мс` ACK) для вызовов `vk.living-card.ts` передаётся `LivingCardUpdateRequest.signal = AbortSignal.timeout(3_200)` (перекрывая 8с потолок `living-card-runner.ts` через `AbortSignal.any`, тогда как тост `transport.answer` внутри `LivingCardRunner` ограничен `MICRO_TOAST_MAX_LATENCY_MS = 400` мс по `living-card-runner.ts:42, 267`), а для асинхронного фонового исходящего контура `VkChannelAdapter.send` (Outbox `P07-05`) сохраняется `AbortSignal.timeout(8_000)`.
- **Изоляция в сборке `R` (`AC-P0-1`):** в ходе `P07-ADAPTER-CORE` и `P07-VK` сужение `"src/channels"` до `"src/channels/{telegram,vk,max,shared}"` в `apps/api/tsconfig.build.json` и `apps/api/scripts/build-release.mjs` **не производится** — весь каталог `"src/channels"` целиком остаётся исключённым из `R` (`"src/channels"` в `exclude` и `'channels'` в `prohibited` в `assertReleaseTree`), а статический тест границы `apps/api/tests/p05-release-composition.test.ts` остаётся без изменений и проходит вплоть до финального переключения релиза (`P07-MAX-LIVE` Mode B).

---

## 10. Обязательный тестовый набор приёмки `P07-VK` (разделённый по контрольным точкам в `T`)

**Контрольная точка 1 — Срез 1 `P07-VK` (режим `D105` + `04c` `/vk/files` в композиции `T`, без ожидания `Q22`):**

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-vk-webhook-db.test.ts` | `confirmation` при `ACTIVE` + верных `group_id`/`secret`; отказ `401` при неверном `secret` (timing-safe), `413` при теле > `256 KiB`, не-повторяемый `403`/`404` при `SUSPENDED` или чужом `group_id`; декодирование объектного `message_event.object.payload`; дедупликация `channel_inbox` (`044`) по `vk:<event_id>`; повторная доставка строки в `state IN ('RECEIVED', 'FAILED')` после сбоя (захват эксклюзивного 10с лизинга без удержания транзакции на `fetch`, возврат `503` при активном лизинге / внутрипроцессной гонке, возврат `500` и досрочный сброс лизинга при сбое до `Tx 2`, сбой *после* успешного `messages.send` до `Tx 2` с повтором и идентичным `random_id` без дубля карточки в чате и доведением до `PROCESSED` + no-op `"ok"` на следующей доставке; укладывание в `4 500 мс` ACK при таймауте VK `3 200 мс`); канонические непустые fallback-поля (`chat_address = String(user_id)` на `message_allow`/`message_deny`; `subject = 'system'`, `chat_address = 'group:' + groupId` / `'system'`, `event_kind = 'LIFECYCLE'`, `state = 'IGNORED'` с заполненными `processed_at` и `pii_scrubbed_at`); затирание ПД по D106 |
| `p07-vk-living-card.test.ts` | Тонкий адаптер `vk.format.ts` поверх `renderVkFormattedText` (`version: 1`, точные UTF-16 `offset`/`length` с суррогатными парами эмодзи и чистая деградация `'code'`); `Anchor-Down Reissue` (`D110`: `messages.edit` на месте для `message_event`, снятие старой клавиатуры + `messages.send` внизу для `message_new` и при >23h50m / коде `909` с детерминированным `random_id` от `inboxId`); лимиты клавиатуры (`<= 6` рядов, `<= 10` кнопок, `<= 5` в ряду, `row.some(isOpenLinkOrApp) => row.length <= 2`, `label <= 40`, `maxCallbackDataBytes: 255`, ровно одна `primary`, сетка `2 × 3` + навигация, отсутствие `color` на `open_link`/`open_app`); эталонные экраны `D105_NOTICE`, `HELP`, `MAINTENANCE_STUB` со ссылкой `${webPublicOrigin}/channels` (`D112`, без направления в замороженный Telegram); мягкое самовосстановление на устаревшей кнопке |
| `p07-vk-adapter.test.ts` | `message_allow` / `message_deny` (без timestamp в payload VK `5.199`, включая сценарий `allow → deny` и `deny → allow` в **одну и ту же миллисекунду** `received_at` через `sendBlockedSourceEpoch` без `STALE_OR_DUPLICATE_EVENT` и сценарий позднего повтора **`allow(t1)` прервался до фиксации → `deny(t2 >= t1)` зафиксирован → повтор `allow(t1)` не перетирает `DENIED`**, а закрывает `channel_inbox` в `PROCESSED`) и реактивные `901`/`902`/`7` через общие `ensureChannelEndpoint` и `recordEndpointPermissionEvent` без ошибок `23514` и без `REVOKED` на `channel_endpoints`; нетерминальный `'DEFER'` в Phase A `notifications/handler.ts` (`CHANNEL_MAINTENANCE`) без сжигания `attempt_count` и без повторной проверки `maintenance` в `VkChannelAdapter.send`; `6`/`9`/`429` → `RATE_LIMIT` и `1`/`10`/`5xx` → `TEMPORARY` (`retryAfterMs` в `OutboxStore` `RETRY_SQL`); таймаут → `UNKNOWN`; детерминированный ненулевой `int32` `random_id` + стабильный `format_data` (разбор микро-AST `FormattedText` или жирный заголовок `FixLevelUp`) в `messages.send`; `verifyVkLaunchParams` (RFC 3986 `! ' ( ) *` и `%20`, отказ при дубле `vk_*`/`sign`, проверка `vk_app_id === expectedAppId`, протухший/будущий `vk_ts`, подменённый `vk_user_id`) |
| `p07-vk-files-04c.test.ts` (+ `apps/miniapp/tests/*`) | Прямой SQL-сидинг в изолированной БД `T` (`SYNTHETIC_TEST` в `channel_proofs` по `025:345`, привязка, согласие `REQUEST_PROCESSING`, фото `04c` и `OPEN_FILES_SHEET` в `channel_ui_actions` при сохранённом runtime-запрете `D105` в `p07.ts:437`) + 5 маршрутов `VkMiniAppFilesController` (`/api/v1/channels/vk/miniapp/files/*`, `RouteFamilyPolicy` `no-store`) с `X-Vk-Launch-Params` (`verifyVkLaunchParams`), чтение `window.location.search` в `/vk/files` (`apps/miniapp` без новых npm-зависимостей), просмотр фото `04c` (`JPEG/PNG/WebP`) со снятием `sourceKind`, запретом секретов в query string и мгновенным отказом после отзыва согласия; сохранность стенда P01 на `/` в `apps/miniapp` |

**Контрольная точка 3 — Срез 2 `P07-VK-ACTIVE` (после закрытия `VK-L5 / Q22`, решения владельца и аддитивной миграции разблокировки `047`):**

| Тест-файл (`apps/api/tests/`) | Проверяемые инварианты |
|---|---|
| `p07-vk-miniapp-contact.test.ts` (+ `apps/miniapp/tests/*`) | **Положительные тесты `VKWebAppGetPhoneNumber` + `verifyVkLaunchParams` (`rawBody: true`):** валидная `SHA-256` `base64url` подпись `${vkAppId}${appSecret}${vkUserId}phone_number${rawPhone}` с валидными RFC 3986 launch params (`maxAgeSeconds = 900`, `bridgePayload.phone_number` + `sign` + `idempotencyKey`), выпуск `VK_MINIAPP_CONTACT` (`VK_MINIAPP_SIGN`, сквозная проверка снятия запрета `decodeP07ChannelProof:354`, сверки `senderLink.userId === subject` в `decodeP07ChannelProof` и `proofMethodAdmitted`, миграции `047`), нормализация в `E.164`, `ProofAdmissionService.admitForEvent` (`issuedAt: string` с клампингом `<= receivedAt`), идемпотентный replay (`replayed: true`) и `409 IDEMPOTENCY_CONFLICT` при подмене тела под тем же `idempotencyKey`, очистка ПД в `channel_inbox` (`D106`), фиксация `'ALLOWED'` через `messages.isMessagesFromGroupAllowed === 1` (`syncVkPermissionFromApi` / `'API_SYNC'` в БД `047` и `endpoints.ts`) или `message_allow`, работа `VkPhoneVerifiedPolicy` одновременно для iOS/Android (`is_verified`) и Web/`m.vk.ru` (`isValid`) на одном `connectionId`, явный отказ пользователя (`409 CONTACT_REFUSED`), `handleVerifiedContact` (`А1`/`А2`/`А3`/`D80`/`CROSS_CHANNEL_CONSENT`), SSRF-проверки `vk.cdn-downloader.ts`, перехват `FLS-XXXX-XXXX` и отправка `VK_MIRROR` (§8.5). **Отрицательные тесты:** подмена цифры в `phone_number`, передача нормализованного `+7...` вместо подписанного сырого `7...`, пересылка валидной пары `(phone_number, sign)` от другого `vk_user_id` под своими launch params, чужой `vk_app_id`, неверный `appSecret`, подпись от другого имени поля, паддинг `'='` или hex вместо `base64url`, протухший (`> 900 с`) / будущий `vk_ts`, дубли ключей `vk_*`/`sign`, дубль заголовков, `false`/не-boolean признак `Q22` (с проверкой порядка `sign` до флага), лишние поля в JSON-теле, неполный конфиг старта при `vkContactProofEnabled = true`, а также доказательство, что клиентский ответ `VKWebAppAllowMessagesFromGroup` без `message_allow` / `isMessagesFromGroupAllowed === 1` **не** даёт `'ALLOWED'`. **Переход `D105 → active`, `readiness-checker` и `apps/miniapp`:** проверка `vkContactProofEnabled = false` (`409 CHANNEL_NOT_READY`, `D105_NOTICE`, 0 записей в `channel_proofs`, `ADAPTER_CAPABILITIES_MISMATCH` в `readiness-checker.ts`) против `vkContactProofEnabled = true` (`ADAPTER` PASS, `/vk/request` и `#hash`-диспетчеризация `/vk/app` в `apps/miniapp`, `OPEN_APP` без `color` и `<= 2` в ряду в чате, неизменность стенда P01 на `/`) |
| Обновляемые регрессионные и миграционные тесты (§8.2 п.7) | `p07-vk-files-04c.test.ts`, `p07-044-migrations-db.test.ts`, `p07-06-migrations-db.test.ts`, `p07-profile-db.test.ts`, `p07-upgrade-db.test.ts`, `p07-store-migrations-db.test.ts`, `p07-store-upgrade-db.test.ts`, `p04-ext-migrations-db.test.ts`, `p04-ext-columns-db.test.ts`, `staff-pwa-migrations-db.test.ts`, `p07-proof-db.test.ts`, `p07-proof-dto-unit.test.ts`, `p07-identity-db.test.ts`, `p07-channel-link-db.test.ts`, `p07-channel-submit-db.test.ts`, `p07-notify-number-change.test.ts`, `p07-adapter-permissions-db.test.ts`, `p07-adapter-contract.test.ts`, `p07-max-live-readiness-checker.test.ts`, `apps/miniapp/tests/foundation.test.tsx`, `infra/p0305-browser-smoke/inventory-check.mjs` |

Дополнительно на обеих контрольных точках обязательно прогоняются `apps/api/tests/p05-release-composition.test.ts` и `node apps/api/scripts/build-release.mjs`, а в `.github/workflows/ci.yml` (шаг `p07-verify`, скрипт `node infra/ci/p06-results.mjs ...`) обязательно пересчитывается и синхронно обновляется точный порог и `--total` с учётом добавленных тестовых файлов Среза 2 (`p07-vk-miniapp-contact.test.ts` и миграционных тестов `047`) — в текущем рабочем дереве `.github/workflows/ci.yml:387-389` уже зафиксирован базовый порог **`1497`** (`P07-MAX (55)`, `P07-VK (27)`, `P07-MAX-LIVE (34)`, `P07-ADM-UI (31)`).
