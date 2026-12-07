# P07 — контракт адаптеров Telegram, VK и MAX

**Редакция 0.12 · 07.12.2026 · принята владельцем 07.12.2026 (документация; актуализирована под `P07-VK-ACTIVE` `047`/`D118` поверх принятой ред. `0.11` от `04.12.2026`).** Основание — [P07-TG-SPEC](P07-TG-SPEC.md), [P07-VK-SPEC](P07-VK-SPEC.md) (ред. `1.13`), [P07-MAX-SPEC](P07-MAX-SPEC.md), [возможности платформ](P07-PLATFORMS.md), [ядро контракта](P07-CORE-CONTRACT.md), [P07-06-CONTRACT](P07-06-CONTRACT.md), [API §11.1–11.8](API.md#111-общая-модель-и-endpoints), [DECISIONS D19–D22, D60–D68, D77–D99, D104–D108, D110–D119](DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026).

**Изменения редакции 0.12 (`07.12.2026`):** в `LivingCardButton` (`§2.3`) добавлен вариант `OPEN_APP` для Среза 2 `P07-VK-ACTIVE` (`047`), обновлены `§2.1`, `§2.8.4` и `§4` с учётом маршрутов `apps/miniapp` (`/vk/files`, `/vk/request`, `/vk/app` с `#hash`-диспетчеризацией и выноса полноформатного UI «Сервисной книжки» `/vk/app` + `/max/app` в отдельный UI-срез [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) ([контракт](P07-MINIAPP-UI-CONTRACT.md)) по `D118`) и разблокировки `VK_MINIAPP_CONTACT` после `Q22`.

**Изменения редакции 0.11:**
1. **`AC-P0-1` (граница релизной композиции `R` и общий `RequestFailure`):** зафиксировано, что в `P07-ADAPTER-CORE` подкаталог `src/channels/admin/` **не** открывается в `R` — весь каталог `"src/channels"` в [tsconfig.build.json](../apps/api/tsconfig.build.json) (`exclude`) и `'channels'` в [build-release.mjs](../apps/api/scripts/build-release.mjs) (`prohibited`) сохраняются целиком вплоть до финального релизного переключения (`P07-MAX-LIVE` Mode B), оставляя [p05-release-composition.test.ts:35,49,101,122,135,140,157](../apps/api/tests/p05-release-composition.test.ts#L35) без изменений в части каталога `src/channels` (сам файл расширен правкой `P07-STORE` §7.2 — барьер `infrastructure/cloud-witness` и `bootstrap/t-main`). Для подготовительной отвязки `channels/admin/{ports,connection-commands}.ts` от `requests/intake/errors.ts` и `notifications/handler.ts` базовый класс `RequestFailure` выносится в `R`-безопасный модуль (`packages/p03-contracts` или `apps/api/src/common/request-failure.ts`) с реэкспортом в [requests/intake/errors.ts](../apps/api/src/requests/intake/errors.ts) и `channels/admin` (сохраняя работоспособность `error instanceof RequestFailure` в [requests/intake/http.ts:735](../apps/api/src/requests/intake/http.ts#L735), [requests/intake/service.ts:279](../apps/api/src/requests/intake/service.ts#L279) и [p07-06-request-offers.test.ts](../apps/api/tests/p07-06-request-offers.test.ts)).
2. **`AC-P0-2` & `AC-P2-2` (`D114`: конвейер генерации P04, fallback `S0..S3`, городской маршрут поломок и `GRANT` в `044`):** несуществующий путь `packages/p03-contracts/src/p04.ts` заменён реальным генератором [p04-openapi.mjs](../packages/p03-contracts/p04-openapi.mjs) → [generate-p04.mjs](../packages/p03-contracts/generate-p04.mjs) (`dist/p04.*`) + [p04-verify.mjs](../packages/p03-contracts/p04-verify.mjs) + [p0404/mock.ts](../packages/browser-tooling/fixtures/p0404/mock.ts) (обратно-совместимые `faultId?: string | null`, `faultLabel?: string | null` в DTO оценок и `expressThresholdMinutes?: number` со значением по умолчанию `120` в DTO политики); добавлено кэшируемое на пул определение наличия колонок `044` (`information_schema.columns` / `pg_attribute`) в [pricing/repository/reads.ts](../apps/api/src/pricing/repository/reads.ts), [pricing/repository/mutations.ts](../apps/api/src/pricing/repository/mutations.ts) и [catalog-management/reads.ts](../apps/api/src/catalog-management/reads.ts) с fallback к `fault_id = NULL` и `express_threshold_minutes = 120` на БД `S0` (`001..021`) и `S3` (`001..024`); закрыт RBAC-разрыв роли `CITY` в `EstimateCreateForm` ([city-forms.tsx](../apps/web/app/crm/access/p04/city-forms.tsx)) городским маршрутом **`GET /api/v1/pricing/cities/{cityId}/faults`** под `pricing.read` на `{cityId}`; из `044` DDL удалены избыточные поколоночные `GRANT SELECT` на таблицах P04 (оставлены только `GRANT INSERT (fault_id)` и `GRANT INSERT (express_threshold_minutes)`).
3. **`AC-P0-3`, `AC-P1-4`, `MAX-P1-4` (`apps/miniapp` по `D113`, гейты P01, 5-й bootstrap-маршрут и photo-only `04c` по `Q04c-5`):** на корневом маршруте `/` в `apps/miniapp` явно сохранён технический стенд P01 (`'Техническая проверка Mini App'`, `<main>`, `data-testid="miniapp-foundation"` `'miniapp-foundation-ok'`, ноль интерактивных тегов `<form, input, textarea, select, button, a>`) для [technical.spec.ts](../packages/browser-tooling/tests/technical.spec.ts) и [preview.test.ts](../apps/miniapp/tests/preview.test.ts); шторки каналов монтируются только на `/tg/files` и `/max/files` (и `/max/request`), а обновление [foundation.test.tsx:36](../apps/miniapp/tests/foundation.test.tsx#L36) включено в контур `§5.1`; определены канонический транспорт `OPEN_MINIAPP_SHEET` (`LivingCardButton.sheetUrl` передаёт только `#ui=<actionToken>&c=<connectionId>` в `#fragment` `< 80` символов, `action_kind = 'OPEN_FILES_SHEET'` в `channel_ui_actions`, тогда как query-параметры `requestHandle`/`requestId` остаются `400`), 5-й маршрут **`POST /api/v1/channels/<provider>/miniapp/files/bootstrap`** и возврат lease на `pagehide`/`visibilitychange` через `fetch(..., { keepalive: true })`; опубликованные клиентские файлы выровнены с `037` DDL и `Q04c-5` — строго санитизированные фото `JPEG / PNG / WebP` (без обещания просмотра PDF в `А2` и `apps/miniapp`).
4. **`AC-P1-1`, `AC-P1-2`, `AC-P1-3`, `AC-P1-4 (schema.prisma)` и общие примитивы:** исправлена проверка свежести первичного `proof` при `CROSS_CHANNEL_CONSENT` (`binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'`) с учётом того, что `continueHistory` (`NEW_HISTORY`) штампует `period.valid_from = clock_timestamp()` *после* `proof.issuedAt` и `proof.admission.receivedAt`; при `action === 'DECLINED'` в `identity_command_results.result_id` (`uuid NOT NULL`) записывается `changeRow.id` (или `binding.id` при идемпотентном `LOCAL_ONLY` no-op) с поддержкой replay; в ответе `confirmNumberPrompt` (`D80`) для `MAX` закреплён обязательный `replayed: boolean`; добавлены single-token резолверы `resolveChannelLinkIdByToken` (`А1`) и `resolvePhoneLinkByToken` (`А3`), хранение ожидающего контекста `A1_CLAIM`/`G1_INVITE`/`A3_BIND` и зашифрованного `P07ChannelProof` в `channel_intake_builder_states`, точный маппинг конструктора `А2` в `P07ChannelForm`/`P07ChannelContext` (без `cityId`/`name` в `P05Address`, город из `SINGLE_CITY`, имя в `displayName`, окна `<= 8h` `.000Z`), проброс `sendResult.retryAfterMs` в `OutboxStore` `RETRY_SQL`, inline `WITH RECURSIVE` и `to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL` для pre-`044` БД-тестов (`stopBefore: 037 / 040`), обновление `prisma/schema.prisma` + `db:generate`, лимиты `maxCallbackDataBytes` (`64`/`255`/`1024`), режим `REISSUE_WITH_CLEANUP` для `REQUEST_CONTACT` в Telegram, системные fallback-значения `channel_inbox` и клиентский `fetch` с нейтральным fallback на `/channels`.

**Изменения редакции 0.10:**
1. **`D108` (выделение среза `P07-ADAPTER-CORE` и независимость адаптеров):** владение миграцией `044`, пинами [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) и [legacy-readiness.ts](../apps/api/src/infrastructure/database/legacy-readiness.ts) (`P07_CATALOG_PIN`), всеми ядровыми и доменными дельтами (включая полную дельту `number-change.ts` с `'GIVEN' | 'REVOKED' | 'DECLINED'`, 6 TS-запросов `isolated_binding_id`, допуск первичного свежего контакта при первом переходе `CONSENT_REQUIRED -> ALLOWED` на `binding.version === 1` до `openClientIntakeDraft` и блокировку `Г3` для `provider === 'MAX'` в `number-change.ts` / `number-prompts.ts`), подготовительной отвязкой `channels/admin/` от запрещённых модулей (`CS-3`: **оба** импорта [channels/admin/ports.ts:3-4](../apps/api/src/channels/admin/ports.ts#L3-L4) и [channels/admin/connection-commands.ts:3](../apps/api/src/channels/admin/connection-commands.ts#L3); при этом весь каталог `src/channels` остаётся исключённым из `R` до `P07-MAX-LIVE` Mode B — см. ред. `0.11`), формализованным пакетом `apps/api/src/channels/shared/` (`§1.4`, `§2.7`), посадочной страницей `apps/web/app/channels/page.tsx` (`D112`) и единой шторкой `apps/miniapp` (`D113`) перенесено из `P07-TG` в самостоятельный технический срез **`P07-ADAPTER-CORE`** (сразу после `P07-STORE` `043`), после которого `P07-VK`, `P07-MAX` и `P07-TG` полностью независимы.
2. **Обновление портов `InboundChannelAdapter` и `LivingCardRendererPort` (`§2.2–§2.3`):** в `VerifiedEvent` одиночный `attachmentRef` заменён на `readonly attachments: readonly PlatformAttachmentRef[]`; в `LivingCardButton` добавлен вариант `OPEN_LINK` (для `/channels` по `D112`); в `LivingCardCapabilities` добавлены `maxRows` и `maxTotalButtons`; текстовые поля переведены на структурированный микро-AST `FormattedText` (`typography.ts`) с запретом сырых Markdown-звёздочек в общих строках.
3. **Единый UX и дизайн-стандарт ботов (`§2.8`, `D110–D114`) и дельта `044` (`§5.1`):** закреплены `Anchor-Down Reissue` и коалесценция медиа `800–1000 мс` (`D110`), визуальный стандарт «Спокойный премиум-сервис» (`D111`), публичная страница `/channels` (`D112`), шторка `apps/miniapp` (`D113`), 3-шаговый конструктор `А2` + Превью с живым поиском и расчётом ориентира цены (`D114`), а также аддитивная дельта БД в миграции `044` (`public_price_estimate_series.fault_id` + `pricing_policy_versions.express_threshold_minutes`, триггеры, поколоночные `GRANT` и обновление `P07_PINS` / `P07_CATALOG_PIN`).
4. **Синхронизация ссылок:** сдвинувшиеся номера строк в [p07-06-migrations-db.test.ts:271,305-310](../apps/api/tests/p07-06-migrations-db.test.ts#L271) исправлены с `:52,86-91` на `:271,305-310`.

**Изменения редакции 0.9:**
1. **`MUST-1` (`channel_intake_builder_states` & `'SCRUB'` vs `D15`):** в `044` DDL заменено полнотабличное ограничение `CONSTRAINT channel_builder_actor_key UNIQUE (connection_id, subject)` на частичный уникальный индекс `CREATE UNIQUE INDEX channel_builder_actor_key ON foundation.channel_intake_builder_states(connection_id, subject) WHERE submitted_at IS NULL;` (и добавлен `AND submitted_at IS NULL` в `DELETE`-ветку `channel_intake_builder_scrub_or_delete`), чтобы отправка `А2`-заявки с `p_mode = 'SCRUB'` не блокировала повторный запуск `А2` в том же чате в течение 7 дней по `D15`, сохраняя уникальность активного черновика и запрет повторного использования scrubbed-строк.
2. **`SHOULD-3` (`MiniAppContactIntakePort.verifyAndNormalizeContact`):** в `input` добавлены опциональные `contact?: { readonly phone: string; readonly authDate: string | number; readonly hash: string }` и `expectedSubject?: string` с уточнением, что `subject` выводится из верифицированных `initData` и сверяется с `expectedSubject` при переданном контексте сессии.
3. **`SHOULD-5` (`SafeLogger` `TechnicalEvent`):** в `§5.1` добавление 6 закрытых `channel_*` литералов в `TechnicalEvent` ([safe-logger.ts:5-10](../apps/api/src/runtime/safe-logger.ts#L5-L10)) явно закреплено за `P07-TG` (первый адаптерный срез).
4. **`NIT-2` (`handler.ts`):** диапазон `handleMembershipNoticePhaseA` уточнён с `2025-2320` до `2087-2392` ([handler.ts:2087-2392](../apps/api/src/notifications/handler.ts#L2087-L2392)).

**Изменения редакции 0.8:**
1. **`MUST-2` (`MiniAppContactIntakePort`):** `verifyAndNormalizeContact` выровнен как чистый верификатор без вызова `ProofAdmissionService` внутри адаптера — возвращает размеченное объединение `{ kind: 'PROOF', extracted, subject, chatAddress?, payloadSha256 } | { kind: 'REFUSED', subject }` по входу `{ initData, error?, rawBody, receivedAt }` (поддержка `error: 'user_refused_provide_phone_number'` и опционального `chatAddress` вне чата; `ProofAdmissionService.admitForEvent` вызывается контроллером/сервисом аналогично webhook-потоку).
2. **`SHOULD-2` (`p07_is_isolated_binding_lineage`):** в рекурсивном шаге добавлен `JOIN foundation.endpoint_bindings prev` с проверкой `prev.id = cbcc.old_binding_id`, совпадения `endpoint_id`/`identity_id`, `prev.state = 'REVOKED'` и `prev.revoke_reason = 'CONSENT_CHANGED'`.
3. **`SHOULD-1` & `NIT-1` (чек-лист `044`):** в чек-лист обновления пинов `044` добавлены [p07-profile-db.test.ts:73,206-216](../apps/api/tests/p07-profile-db.test.ts#L73) и [p07-upgrade-db.test.ts:261-272](../apps/api/tests/p07-upgrade-db.test.ts#L261); из скобок `P07_FUNCTIONS` удалена `request_effect_guard` (она относится к `P07_P05_DELTA.coreFunctions` в `p07-profile-catalog.ts:187, 203` и пинам триггера `request_events`).
4. **`NIT-3` (`channels/admin/ports.ts:3-4`):** уточнена ссылка на оба импорта из `src/requests/*` (`../../requests/intake/basis.js` и `../../requests/intake/errors.js`) в предпосылке развязки этапа `06a`.

**Изменения редакции 0.7:**
1. **`MUST-1` (`ISOLATED` MAX `B1 -> B2`):** в миграцию `044` (`§5.1`) добавлено обновление `foundation.request_effect_guard()` (`CREATE OR REPLACE FUNCTION`, расширяющее три `ISOLATED`-ветки `035:1044-1050, 1174-1177, 1253-1256`): `decision.isolated_binding_id` допускает как `o.binding_id` напрямую, так и `ACTIVE` преемника `o.binding_id`, связанного с `decision.isolated_binding_id` через цепочку `foundation.channel_binding_consent_changes` (`WITH RECURSIVE` по `old_binding_id -> new_binding_id`); `request_effect_guard` отмечена в чек-листе `P07_PROFILE_PINS`.
2. **`MUST-2` (`ConnectionSecretMaterial` & `MiniAppContactIntakePort`):** унифицированы поля секретов (`botToken` — только Telegram Bot API token; `accessToken` — VK community `access_token` / MAX bot `access_token` для `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT` `WebAppData`; `appSecret` — VK Mini App secret для `vk_*` launch params) и правила верификации в `MiniAppContactIntakePort` (`HMAC-SHA256("WebAppData", material.accessToken)` для MAX, `material.appSecret` для VK).
3. **`SHOULD-1`:** в чек-лист обновления пинов `044` добавлен тест [p07-06-migrations-db.test.ts:271,305-310](../apps/api/tests/p07-06-migrations-db.test.ts#L271) (`P07_HEAD` и `continueChain()`).

**Изменения редакции 0.6:**
1. В контур `P07-TG` (при вводе миграции `044`) явно добавлено обновление [number-change.ts:410-412](../apps/api/src/requests/identity/number-change.ts#L410-L412) (`INSERT INTO foundation.channel_binding_consent_changes (..., action) VALUES (..., $7)` с передачей `input.action` `'GIVEN' | 'REVOKED'`), чтобы существующие тесты `number-change` и `05` проходили сразу после `044` (поток `'DECLINED'` остаётся в `P07-MAX`).
2. Шаг 8 (`§5`, `D106`) выровнен с `§5.1` и `P07-TG-CONTRACT`: терминальный переход `channel_inbox.state` в `'PROCESSED'` или `'IGNORED'` выставляет `pii_scrubbed_at = pg_catalog.clock_timestamp()` и затирает в `NULL` все `proof_*` (11 колонок), все `sender_link_*` (4 колонки) и все `text_*` (6 колонок).
3. Удалены ссылки на несуществующий `P07_P07_02_DELTA`; зафиксировано, что `P07_TABLES` ([p07-profile-catalog.ts:39](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L39)) уже содержит `'channel_binding_consent_changes'`, поэтому `P07_PINS` / `P07_PROFILE_PINS` (`metadata` и `enforcement`) автоматически отражают дельту `044` (`action`, nullable `consent_id` и `CHECK`-ограничения).
4. Уточнены ссылки: [effects.ts:173-196](../apps/api/src/requests/intake/effects.ts#L173-L196) для транзакционной `writeEffect` (`REQUEST_RECEIPT_*` на [:94-104](../apps/api/src/requests/intake/effects.ts#L94-L104)) и полные диапазоны `handleInquiryReplyPhaseA` ([handler.ts:1605-1787](../apps/api/src/notifications/handler.ts#L1605-L1787)) и `handleMembershipNoticePhaseA` ([handler.ts:2087-2392](../apps/api/src/notifications/handler.ts#L2087-L2392)).

**Изменения редакции 0.5:**
1. Исправлены замечания Round 3 в миграции `044` (`§5.1`): удалён дубликат `p07_endpoint_lock_key` (переиспользуется функция из `032` с seed `734309` и разделителем `'|'`), снят `ON DELETE RESTRICT` FK `channel_perm_events_inbox_fkey` с заменой на `BEFORE INSERT` проверку в `channel_permission_events_guard()` для разблокировки retention `channel_inbox`, устранена 3VL `UNKNOWN`-дыра в `channel_inbox_proof_sender_pair_check` и `channel_inbox_sender_link_check`, а `channel_inbox_purge_retention` ограничивает отсечку через `LEAST(p_now, pg_catalog.clock_timestamp())`.
2. В `044` (`§5.1`) добавлена аддитивная эволюция `foundation.channel_binding_consent_changes` (`action` `'GIVEN' | 'REVOKED' | 'DECLINED'`, nullable `consent_id` при `'DECLINED'`, backfill из `consent_records`, `GRANT SELECT(action), INSERT(action)`) и отметка об обновлении `P07_PINS` / `P07_PROFILE_PINS` (`metadata` и `enforcement`, так как `'channel_binding_consent_changes'` уже входит в `P07_TABLES`).
3. Уточнены ссылки на `draft.ts:23-32`, `routing.ts:487-560` / `565-612` / `695-816`, `notifications/settings.ts:46-120`, а также команда проверки релизной сборки `corepack pnpm --filter @fixlevelup/api run build` / `node apps/api/scripts/build-release.mjs`.

**Изменения редакции 0.4:**
1. Удалены табличные `GRANT DELETE` на `channel_ui_actions` и `channel_intake_builder_states` (`044`); добавлена `SECURITY DEFINER` функция `channel_intake_builder_scrub_or_delete(...)`, ужесточена валидация и батчинг (`ORDER BY ... LIMIT 500`) в `channel_inbox_purge_retention` (включая non-PII `RECEIVED`/`FAILED` строки и `channel_inbox_guard`), а также `REVOKE ALL ON FUNCTION ... FROM PUBLIC, fixlevelup_runtime` для всех 6 триггерных функций и helper-функций.
2. Унифицирован `source_epoch` в миллисекундах (`bigint`, `GREATEST(COALESCE(current.source_epoch, 0) + 1, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)` для `SEND_BLOCKED_403`), добавлен `p07_endpoint_lock_key(connectionId, subject)` перед `ensureChannelEndpoint` / upsert прав.
3. Выровнена интеграция `channel_endpoint_permissions` в `§5.2` (`selectPrimaryEndpoint` Query 1 vs Query 2, `listMessengersWithCommunicationRight` в `routing.ts:487` и `settings.ts:46`, `selectReserveCandidate`, `selectGroupCopyRecipients`, явные `'BLOCKED'` `PRECHECK`-ветки в `handleInquiryReplyPhaseA` и `handleMembershipNoticePhaseA`), зафиксирована явная дельта `AdapterCapabilities.contactProof.methods` (`p07.ts:849`, `p07-05-test-helpers.ts:175`) и предпосылка развязки `channels/admin/ports.ts:4` для `build-release.mjs`.

**Изменения редакции 0.3:**
1. Выровнены канонические типы и контракты: `P07Provider` ([p07.ts:28](../packages/p03-contracts/src/p07.ts#L28)), `OutboundChannelAdapter = Adapter` ([ports.ts:18-22](../apps/api/src/notifications/ports.ts#L18)), `AdapterCapabilities.contactProof.methods: readonly ChannelProofMethod[]`, расширенный `ConnectionSecretMaterial`, порт приёма Mini App контакта, 10 экранов `LivingCardScreenKind`, `renderCard(screen, caps, existingCard, now)` и out-of-tx HTTP-протокол с оптимистичной версией (`RuntimeDatabase` `max: 2`, `1000ms` timeout).
2. Выровнены HTTP-коды webhook (`401` при неверном секрете, `413` при превышении размера тела, `403`/`404` non-retryable при `SUSPENDED`/неизвестном подключении вместо `503`), `channel_inbox` (`event_kind = 'LIFECYCLE'` + `state = 'IGNORED'`), `decodeP07ChannelProof` ([p07.ts:365-367](../packages/p03-contracts/src/p07.ts#L365), [channel.ts:205-206](../apps/api/src/requests/intake/channel.ts#L205), [p07-proof-dto-unit.test.ts:134-137](../apps/api/tests/p07-proof-dto-unit.test.ts#L134)), а также исключение `src/channels` в [tsconfig.build.json](../apps/api/tsconfig.build.json) и [build-release.mjs](../apps/api/scripts/build-release.mjs) (скорректировано в ред. `0.11`: весь каталог `"src/channels"` / `'channels'` остаётся исключённым из `R` целиком до `P07-MAX-LIVE` Mode B).
3. Усилена миграция `044`: `SET LOCAL search_path = pg_catalog;`, выделенный inline-AEAD домен для `channel_inbox`/`channel_intake_builder_states` (включая `< 16` байт JSON и nullable scrub `CHECK`), выровненный `channel_inbox_proof_check` (допускающий 1s clock skew с `proof_fresh = false`), `BEFORE INSERT OR UPDATE OR DELETE` + `BEFORE TRUNCATE` на всех 6 таблицах, строгий `(source_epoch, occurred_at)` (`<=`) с каноническим `source_epoch` и составным FK в `channel_endpoint_permissions`, единый `foundation.p07_living_card_lock_key` (seed `734316`), `single_use` UI-токены, валидация TTL и bounded cleanup в `channel_inbox_purge_retention`, `ensureChannelEndpoint`, интеграция с `routing.ts` / `settings.ts` / `handler.ts`, и полный чек-лист `p07-profile-catalog.ts` + CI.

**Граница документа.** Это проект контракта адаптеров, не код реализации. По решению `D108` вся общая инфраструктура мессенджеров — миграция `044`, обновление `prisma/schema.prisma` (`db:generate`), пинов [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) и [legacy-readiness.ts:18](../apps/api/src/infrastructure/database/legacy-readiness.ts#L18) (`P07_CATALOG_PIN`) до `044`, ядровые и доменные дельты (включая полную дельту [number-change.ts](../apps/api/src/requests/identity/number-change.ts) с `'GIVEN' | 'REVOKED' | 'DECLINED'`, inline `WITH RECURSIVE` в 6 запросах `isolated_binding_id`, допуск первичного свежего контакта при переходе `CONSENT_REQUIRED -> ALLOWED` на `binding.version === 1`, запрет `Г3` для `MAX` в `number-change.ts` / [number-prompts.ts](../apps/api/src/notifications/number-prompts.ts) и single-token резолверы `А1`/`А3`), общий пакет `apps/api/src/channels/shared/`, посадочная страница `apps/web/app/channels/page.tsx` (`D112`) и единая шторка `apps/miniapp` (`D113`) — выделена в отдельный компактный технический срез **`P07-ADAPTER-CORE`** (выполняется строго после `P07-06` `040–042` и `P07-STORE` `043`). После приёмки `P07-ADAPTER-CORE` платформенные срезы **`P07-VK`**, **`P07-MAX`** и **`P07-TG`** полностью независимы друг от друга и могут выполняться в любом порядке или параллельно, подключаясь только в тестовой композиции `T`. **Граница релизной сборки `R` (`AC-P0-1`):** в `P07-ADAPTER-CORE` подкаталог `src/channels/admin/` **не** открывается в `R` — весь каталог `"src/channels"` в [tsconfig.build.json](../apps/api/tsconfig.build.json) (`exclude`) и `'channels'` в [build-release.mjs](../apps/api/scripts/build-release.mjs) (`prohibited`) сохраняются как единое исключённое поддерево вплоть до финального релизного переключения (`P07-MAX-LIVE` Mode B), благодаря чему [p05-release-composition.test.ts:35,49,101,122,135,140,157](../apps/api/tests/p05-release-composition.test.ts#L35) остаётся на 100 % без изменений. При этом в `P07-ADAPTER-CORE` выполняется подготовительная развязка `src/channels/admin/` от запрещённых в `R` модулей `requests` и `notifications` (`CS-3`): в [channels/admin/ports.ts:3-4](../apps/api/src/channels/admin/ports.ts#L3-L4) типы `basis` выносятся в контрактный/локальный слой, базовый класс ошибки `RequestFailure` выделяется в `R`-безопасный общий модуль (`packages/p03-contracts` или `apps/api/src/common/request-failure.ts`) с реэкспортом как в [requests/intake/errors.ts](../apps/api/src/requests/intake/errors.ts), так и в `channels/admin` (чтобы `error instanceof RequestFailure` продолжал штатно работать в [requests/intake/http.ts:735](../apps/api/src/requests/intake/http.ts#L735), [requests/intake/service.ts:279](../apps/api/src/requests/intake/service.ts#L279) и [p07-06-request-offers.test.ts](../apps/api/tests/p07-06-request-offers.test.ts)), а в [channels/admin/connection-commands.ts:3](../apps/api/src/channels/admin/connection-commands.ts#L3) прямой импорт `accelerateDeferredNotifications` из `../../notifications/handler.js` заменяется опциональным инжектируемым портом `DeferredNotificationWakeupPort`.

---

## 1. Статус и область

### 1.1. Роль адаптера

Адаптер — **единственная доверенная граница** между внешней платформой и доменом P07. Он выполняет три задачи:

1. аутентифицирует платформенное событие (`verifyWebhook`) и нормализует вход в `provider + connection + subject` (`parseEnvelope`, `extractProof`);
2. принимает durable-событие в `foundation.channel_inbox`, рендерит интерфейс «живого пульта» (`LivingCardRendererPort`) и отвечает на действия пользователя (`answerCallback`);
3. вызывает общие application-команды ядра и выполняет исходящую доставку (`OutboundChannelAdapter`).

### 1.2. Что адаптер не делает

| Запрет | Почему |
|---|---|
| не решает правила заявок: статусы, переходы, приоритеты, очереди | правила живут в реестре workflow и в ядре; адаптер не знает `RequestStatus` |
| не считает цены, сметы, скидки, сроки | договорные сметы (`quotes`) считает P11A/P04; адаптер передаёт только факт действия, а некоммерческий ориентир вилки «от … до … ₽» на шаге Превью `А2` (`D114`) читается строго read-only модулем `channels/shared/estimate-preview.ts` по опубликованным таблицам P04 с обязательным дисклеймером |
| не хранит состояние домена: заявки, согласия, привязки, историю | состояние принадлежит `foundation`; адаптер владеет только транспортом, `channel_inbox`, `channel_living_cards`, `channel_ui_actions` и `channel_intake_builder_states` |
| не проверяет доказательство номера вместо сервера | проверка метода, свежести, принадлежности endpoint и подключения выполняется сервером (`ProofAdmissionService`, `requireProof`) |
| не выдаёт грант, согласие или доступ к истории | грант создаётся доменной командой после подтверждения исходной F-сессии (API §11.2) |
| не выбирает получателя уведомления | маршрут выбирает P07-05 по предпочтению заявки и праву связи (`notifications/routing.ts`) |
| не пишет `PASS`, `VERIFIED`, `ready` | это P07-ADM через evidence-команды ([P07-06-CONTRACT](P07-06-CONTRACT.md)) |
| не переводит `channel_endpoints.state` в `'REVOKED'` при блокировке бота | `channel_endpoints_guard` ([025](../prisma/migrations/20261201000100_p07_channel_identity/migration.sql#L126)) делает `'REVOKED'` необратимым; обратимый запрет живёт в `channel_endpoint_permissions` |

### 1.3. Общая схема

```
platform ──webhook──▶ InboundChannelAdapter.verifyWebhook/parseEnvelope/extractProof
                           │
                           ▼ (ProofAdmissionService + channel_inbox INSERT, до ACK)
                      2xx ACK платформе
                           │
                           ▼ (worker / handler в транзакции)
         ┌─────────────────┴──────────────────┐
         ▼                                    ▼
application-команда ядра              outbox (P07-05)
(CreateRepair, OpenDraft, …)          OutboundChannelAdapter.send → SENT/FAILED/UNKNOWN
         │
         ▼
LivingCardRendererPort → Single Living Card (edit на месте / send)
```

Транспортный ACK платформе выдаётся после durable приёма в `channel_inbox`, но **до** результата доменной команды. Домен и outbox пишутся одной транзакцией через `writeEffect` ([effects.ts:173-196](../apps/api/src/requests/intake/effects.ts#L173-L196); предикаты полноты `REQUEST_RECEIPT_*` — на [:94-104](../apps/api/src/requests/intake/effects.ts#L94-L104)).

### 1.4. Срез `P07-ADAPTER-CORE` (`D108`): состав, границы и независимость адаптеров

Срез **`P07-ADAPTER-CORE`** выполняется строго после приёмки `P07-06` (`040–042`) и `P07-STORE` (`043`) и концентрирует в себе всю общую инфраструктуру клиентских мессенджеров:

1. **Миграция `044` (`20261208000100_p07_channel_adapter_runtime`, `§5.1`), `prisma/schema.prisma` и синхронизация пинов:**
   - 6 таблиц runtime адаптеров (`channel_inbox`, `channel_permission_events`, `channel_endpoint_permissions`, `channel_living_cards`, `channel_ui_actions`, `channel_intake_builder_states`), их триггеры, `SECURITY DEFINER` процедуры и поколоночные ACL;
   - эволюция `foundation.channel_binding_consent_changes` (`action` `'GIVEN' | 'REVOKED' | 'DECLINED'`, nullable `consent_id`), `foundation.p07_is_isolated_binding_lineage` и обновление `foundation.request_effect_guard()`;
   - аддитивная дельта каталога оценок и политики цен города по `D114` (`public_price_estimate_series.fault_id` + `fault_kind`, `pricing_policy_versions.express_threshold_minutes`, обновление `pricing_guard_identity()` / `pricing_guard_publish_basis()`, поколоночные `GRANT INSERT (fault_id)` и `GRANT INSERT (express_threshold_minutes)` без избыточных `GRANT SELECT`, т.к. табличный `SELECT` выдан в `020`), расширение конвейера контрактов P04 ([p04-openapi.mjs](../packages/p03-contracts/p04-openapi.mjs) → [generate-p04.mjs](../packages/p03-contracts/generate-p04.mjs) (`dist/p04.*`) + [p04-verify.mjs](../packages/p03-contracts/p04-verify.mjs) + [p0404/mock.ts](../packages/browser-tooling/fixtures/p0404/mock.ts): обратно-совместимые `faultId?: string | null`, `faultLabel?: string | null` в DTO оценок и `expressThresholdMinutes?: number` со значением по умолчанию `120` в DTO политики), кэшируемая на пул проверка наличия колонок `044` (`information_schema.columns` / `pg_attribute`) в [pricing/repository/reads.ts](../apps/api/src/pricing/repository/reads.ts), [pricing/repository/mutations.ts](../apps/api/src/pricing/repository/mutations.ts) и [catalog-management/reads.ts](../apps/api/src/catalog-management/reads.ts) с fallback к `fault_id = NULL` и `express_threshold_minutes = 120` на БД `S0` (`001..021`) и `S3` (`001..024`), а также городской маршрут **`GET /api/v1/pricing/cities/{cityId}/faults`** под `pricing.read` на `{cityId}` (`{ id, code, name, categoryId }`, закрывающий RBAC-разрыв роли `CITY` в `EstimateCreateForm` в [city-forms.tsx](../apps/web/app/crm/access/p04/city-forms.tsx), с регистрацией в [p04-openapi.mjs](../packages/p03-contracts/p04-openapi.mjs), [p04-verify.mjs](../packages/p03-contracts/p04-verify.mjs), [crm/access/api.ts](../apps/web/app/crm/access/api.ts) и [p0404/mock.ts](../packages/browser-tooling/fixtures/p0404/mock.ts));
   - обновление [prisma/schema.prisma](../prisma/schema.prisma) + `db:generate`, пинов в [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts), [legacy-readiness.ts:18](../apps/api/src/infrastructure/database/legacy-readiness.ts#L18) (`P07_CATALOG_PIN`), [auth-db-fixture.ts](../apps/api/tests/auth-db-fixture.ts), `launch.mjs`, `inventory-check.mjs`, `.github/workflows/ci.yml` (`p06-results.mjs`), а также тестов [p07-profile-db.test.ts:73,206-216](../apps/api/tests/p07-profile-db.test.ts#L73), [p07-upgrade-db.test.ts:261-272](../apps/api/tests/p07-upgrade-db.test.ts#L261), [p07-06-migrations-db.test.ts:271,305-310](../apps/api/tests/p07-06-migrations-db.test.ts#L271) и [apps/miniapp/tests/foundation.test.tsx:36](../apps/miniapp/tests/foundation.test.tsx#L36).
2. **Общие ядровые и доменные дельты:**
   - исправление `decodeP07ChannelProof` (`§2.4`: [p07.ts:365-367](../packages/p03-contracts/src/p07.ts#L365), [channel.ts:205-206](../apps/api/src/requests/intake/channel.ts#L205), [p07-proof-dto-unit.test.ts:134-137](../apps/api/tests/p07-proof-dto-unit.test.ts#L134));
   - расширение `AdapterCapabilities.contactProof.methods` (`§2.1`: [p07.ts:849](../packages/p03-contracts/src/p07.ts#L849), [p07-05-test-helpers.ts:175](../apps/api/tests/p07-05-test-helpers.ts#L175));
   - добавление 6 закрытых `channel_*` литералов в `TechnicalEvent` ([safe-logger.ts:5-10](../apps/api/src/runtime/safe-logger.ts#L5-L10));
   - **полная дельта `number-change.ts` и `identity` (`D19/D24`, `D108`, `D113`, `AC-P1-1`):**
     - поддержка `action: 'GIVEN' | 'REVOKED' | 'DECLINED'` в [number-change.ts](../apps/api/src/requests/identity/number-change.ts) и [identity/api.ts](../apps/api/src/requests/identity/api.ts) (`INSERT INTO foundation.channel_binding_consent_changes (..., action)` с `consent_id = NULL` при `'DECLINED'`);
     - при `input.action === 'DECLINED'`: пропуск `crossChannelDocument(client, true)` ([number-change.ts:351-352](../apps/api/src/requests/identity/number-change.ts#L351-L352)) и `revocationGate.assertScopeResolved(client, 'CONSENT', stored.resultId, ...)` ([number-change.ts:336-338](../apps/api/src/requests/identity/number-change.ts#L336-L338)), запись `changeRow.id` (`foundation.channel_binding_consent_changes.id`, либо `binding.id` при идемпотентном `LOCAL_ONLY` no-op) в `foundation.identity_command_results.result_id` (`uuid NOT NULL`) и поддержка этого `result_id` при command replay (`channel_binding_consent_changes` / `LEFT JOIN consent_records`);
     - обновление всех 6 TypeScript-запросов `isolated_binding_id` через **inline `WITH RECURSIVE`** по `foundation.channel_binding_consent_changes` + `foundation.endpoint_bindings` (`prev.state = 'REVOKED' AND prev.revoke_reason = 'CONSENT_CHANGED'`, `depth < 32`) — **без** вызова из TS SQL-функции `044` `foundation.p07_is_isolated_binding_lineage`, чтобы pre-`044` БД-тесты (`stopBefore: 037 / 040`) оставались зелёными: [number-change.ts:71](../apps/api/src/requests/identity/number-change.ts#L71) (`prospectiveNumber`), [number-change.ts:113](../apps/api/src/requests/identity/number-change.ts#L113) (`numberAnchorOf`), [continuation.ts:938](../apps/api/src/requests/identity/continuation.ts#L938) (`bindingNumberDigest`), [continuation.ts:1821](../apps/api/src/requests/identity/continuation.ts#L1821) (`reissueParticipants`), [continuation.ts:1897](../apps/api/src/requests/identity/continuation.ts#L1897) (`isolatedHistoryOf`), [api.ts:672,679](../apps/api/src/requests/identity/api.ts#L672) (`recordReissueWithPool`);
     - **исправление ложного `409 CHANNEL_PROOF_STALE` при первичном `CROSS_CHANNEL_CONSENT` (`binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'`) до `openClientIntakeDraft`:** поскольку `continueHistory` (`NEW_HISTORY`) штампует `period.valid_from = clock_timestamp()` *после* `proof.issuedAt` и `proof.admission.receivedAt`, в `numberAnchorOf` / `acceptProof` ([number-change.ts:105-122,137-143](../apps/api/src/requests/identity/number-change.ts#L105)) для первичной привязки `binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'` вместо сравнения с `greatest(binding.bound_at, period.valid_from)` проверяется, что доказательство имеет активный допуск (`validUntil > now`, `proof.admission.fresh === true`), совпадает по `(connection_id, endpoint_id, payload_sha256, number_digest)` с активным `period` / `isolation`, ещё не погашено в `number_action_proof_uses` и `channel_proof_consumptions` и не имеет более позднего закрытого периода (`NOT EXISTS (... valid_to IS NOT NULL AND valid_to > $proof_issued_at)`);
     - **защита от вызова `replaceNumber` / `replaceNumberWithPool` (`Г3`) для `provider === 'MAX'`:** в [number-change.ts:241](../apps/api/src/requests/identity/number-change.ts#L241) `replaceNumber` отклоняет `connection.provider === 'MAX'` (`deny('IDENTITY_CONFLICT')`), а в [number-prompts.ts:881-946](../apps/api/src/notifications/number-prompts.ts#L881-L946) (`confirmNumberPrompt`) при предъявлении другого номера (`DIFFERENT_NUMBER`) на `MAX`-endpoint транзакция Tx 1 переводит промпт `D80` в `'DISMISSED'` с аудитом `reason: 'DIFFERENT_NUMBER'` и возвращает обязательное поле `replayed: boolean`: `{ promptId, state: 'DISMISSED', replaced: false, replayed: boolean, maxNewProfileHint: true }` **без** запуска Шага B (`replaceNumberWithPool`);
   - **single-token резолверы deep-link/приглашений (`AC-P1-2`) и сохранение контекста в `channel_intake_builder_states`:** добавление `resolveChannelLinkIdByToken(client, ring, token)` в [requests/intake/channel-link.ts](../apps/api/src/requests/intake/channel-link.ts) для `А1` и `resolvePhoneLinkByToken(client, ring, token)` (`{ invitationId, ifMatch }`) в [requests/intake/preliminary.ts](../apps/api/src/requests/intake/preliminary.ts) для `А3` через перебор `ringKeys(ring, 'IDEMPOTENCY_HMAC')` (`NOT_FOUND` при промахе), а также хранение ожидающего контекста `A1_CLAIM` / `G1_INVITE` / `A3_BIND` и зашифрованного `P07ChannelProof` (необходимого до `applyChannelSubmit` или завершения привязки/согласия) в `foundation.channel_intake_builder_states`;
   - подключение `channel_endpoint_permissions` в `ChannelLinkPorts.permits`, `notifications/routing.ts`, `notifications/settings.ts` и `notifications/handler.ts` с защитой `to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL` для совместимости с pre-`044` тестами (`stopBefore: 037 / 040`), а также проброс `sendResult.retryAfterMs` из [notifications/handler.ts](../apps/api/src/notifications/handler.ts) в `OutboxStore` `RETRY_SQL` ([outbox-store.ts](../apps/api/src/infrastructure/outbox/outbox-store.ts): `Math.max(defaultBackoffMs, Math.min(retryAfterMs ?? 0, 300_000))`, `§5.2`);
   - **граница релизной композиции `R` и подготовительная развязка `src/channels/admin/` (`AC-P0-1`, `CS-3`):** подкаталог `src/channels/admin/` **не** открывается в `R` в `P07-ADAPTER-CORE` — в [tsconfig.build.json](../apps/api/tsconfig.build.json) (`exclude`) сохраняется `"src/channels"` целиком, а в [build-release.mjs](../apps/api/scripts/build-release.mjs) (`prohibited`) — `'channels'` вплоть до финального переключения `P07-MAX-LIVE` (Mode B), оставляя [p05-release-composition.test.ts:35,49,101,122,135,140,157](../apps/api/tests/p05-release-composition.test.ts#L35) на 100 % нетронутым; для подготовительной отвязки [channels/admin/ports.ts:3-4](../apps/api/src/channels/admin/ports.ts#L3-L4) и [channels/admin/connection-commands.ts:3](../apps/api/src/channels/admin/connection-commands.ts#L3) выделяется общий `R`-безопасный базовый класс `RequestFailure` (`packages/p03-contracts` или `apps/api/src/common/request-failure.ts`), реэкспортируемый и в [requests/intake/errors.ts](../apps/api/src/requests/intake/errors.ts), и в `channels/admin` (сохраняя `error instanceof RequestFailure` в [requests/intake/http.ts:735](../apps/api/src/requests/intake/http.ts#L735), [requests/intake/service.ts:279](../apps/api/src/requests/intake/service.ts#L279) и [p07-06-request-offers.test.ts](../apps/api/tests/p07-06-request-offers.test.ts)), типы `basis` переносятся в контрактный/локальный слой, а `accelerateDeferredNotifications` закрывается опциональным портом `DeferredNotificationWakeupPort`.
3. **Общий пакет `apps/api/src/channels/shared/` (`§2.7`):** `inline-cipher.ts`, `endpoints.ts`, `living-card-runner.ts`, `typography.ts`, `intake-wizard.ts`, `estimate-preview.ts`.
4. **Клиентские веб-поверхности (`§2.8.3–§2.8.4`):** посадочная страница выбора канала `apps/web/app/channels/page.tsx` (`D112`, клиентский `fetch` с нейтральным fallback) и единая стильная шторка `apps/miniapp` (`D113`, с сохранением P01 технического стенда на `/`, монтированием шторок на `/tg/files` и `/max/files` / `/max/request`, 5-м bootstrap-маршрутом и просмотром только санитизированных фото `JPEG / PNG / WebP` по `Q04c-5`).

После завершения `P07-ADAPTER-CORE`:
- **`P07-VK`** владеет только `apps/api/src/channels/vk/*` и `apps/api/tests/p07-vk-*.test.ts`;
- **`P07-MAX`** владеет только `apps/api/src/channels/max/*` и `apps/api/tests/p07-max-*.test.ts`;
- **`P07-TG`** владеет только `apps/api/src/channels/telegram/*` (плюс lossless `int64` правка в [telegram-initdata.ts:122-128](../apps/api/src/auth/telegram-initdata.ts#L122)) и `apps/api/tests/p07-tg-*.test.ts`.
Все три среза полностью независимы и могут разрабатываться в любом порядке или параллельно.

---

## 2. Разделённые интерфейсы адаптера

Все адаптеры реализуются поверх встроенных средств Node.js 24 (`fetch`, `AbortSignal.timeout`, `node:crypto`, собственные строгие декодеры без сторонних бот-SDK, `D107`). В одном процессе с доменом адаптер разделён на три независимых порта.

### 2.1. Базовые типы и `OutboundChannelAdapter`

`OutboundChannelAdapter` является прямым алиасом существующего интерфейса `Adapter` в [ports.ts:18-22](../apps/api/src/notifications/ports.ts#L18) (`export type OutboundChannelAdapter = Adapter;`), а провайдеры и методы доказательств импортируются из [p07.ts:28,38-48](../packages/p03-contracts/src/p07.ts#L28) без дублирования:

```ts
import type {
  AdapterCapabilities,
  ChannelProofMethod,
  DeliveryQuery,
  DeliveryStatus,
  OutboundMessage,
  P07Provider,
  SendFailureKind,
  SendOutcome,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import type { Adapter } from '../notifications/ports.js';

/** Исходящий порт адаптера: канонический Adapter из ports.ts:18-22. */
export type OutboundChannelAdapter = Adapter;

export type InboundKind = 'MESSAGE' | 'CALLBACK' | 'CONTACT' | 'PERMISSION' | 'LIFECYCLE' | 'HANDSHAKE';

/**
 * Контрактная дельта AdapterCapabilities.contactProof (заменяет одиночное `method: ChannelProofMethod | null`
 * в packages/p03-contracts/src/p07.ts:849 и apps/api/tests/p07-05-test-helpers.ts:175):
 *   contactProof: {
 *     readonly available: boolean;
 *     readonly methods: readonly ChannelProofMethod[];
 *     readonly requiresPrivateChat: boolean;
 *     readonly requiresUserAction: boolean;
 *     readonly requiresSignedLaunchParams: boolean;
 *   }
 * (TG -> ['TG_CONTACT_REQUEST'], VK -> [] в Срезе 1 D105 и ['VK_MINIAPP_CONTACT'] в Срезе 2 P07-VK-ACTIVE после 047/Q22, MAX -> ['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT']).
 */
```

Обязательные соотношения `SendResult`:
- `outcome === 'SENT'` → `externalMessageId !== null`, `failureKind === null`;
- `outcome === 'FAILED'` → `externalMessageId === null`, `failureKind !== null && failureKind !== 'UNKNOWN_OUTCOME'`;
- `outcome === 'UNKNOWN'` → `failureKind === 'UNKNOWN_OUTCOME'`, `externalMessageId` равен `null` или идентификатору, если платформа вернула его без подтверждения доставки.
- При `BLOCKED` (например, HTTP 403 `Forbidden: bot was blocked by the user` в Telegram, `901`/`902` в VK, `bot_stopped` в MAX) адаптер возвращает `FAILED` + `failureKind: 'BLOCKED'` и фиксирует обратимое событие `DENIED` в `channel_permission_events` / `channel_endpoint_permissions`, **никогда** не переводя `channel_endpoints.state` в `'REVOKED'`.
- При `RATE_LIMIT` (например, HTTP 429 с `retry_after`) адаптер заполняет `retryAfterMs`, а `notifications/handler.ts` передаёт `sendResult.retryAfterMs` в `OutboxStore` (`RETRY_SQL` в [outbox-store.ts](../apps/api/src/infrastructure/outbox/outbox-store.ts)), планируя следующую попытку через `Math.max(defaultBackoffMs, Math.min(retryAfterMs ?? 0, 300_000))`.

### 2.2. `InboundChannelAdapter`

```ts
export interface InboundRequest {
  readonly connectionId: string;      // из пути маршрута, не из тела
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: Uint8Array;
  readonly sourceAddress: string;     // только для лимитов, не для решения о доверии
}

export interface ConnectionSecretMaterial {
  readonly connectionId: string;
  readonly provider: P07Provider;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly activeWebhookSecrets: readonly string[]; // активная и ротируемая ревизии
  readonly botToken?: string;                       // Telegram Bot API token (только в памяти, не логируется)
  readonly groupId?: string;                        // VK group_id (десятичная строка)
  readonly confirmationToken?: string;              // VK Callback API confirmation
  readonly accessToken?: string;                    // VK community access_token / MAX bot access_token (используется и для MAX_BOT_CONTACT, и для MAX_MINIAPP_CONTACT WebAppData)
  readonly appSecret?: string;                      // VK Mini App secret (для vk_* launch params)
  readonly forceLocalOnly?: boolean;                // D105/fail-closed флаг принудительного LOCAL_ONLY
}

export interface ExtractedProof {
  readonly method: ChannelProofMethod;
  readonly numberE164: string;
  readonly issuedAt: string;                        // ISO-8601 UTC
  readonly senderLink: SenderLinkEvidence;
  readonly platformExpiresAt: string | null;
}

export interface VerifiedEvent {
  readonly provider: P07Provider;
  readonly connectionId: string;
  readonly environment: 'SYNTHETIC' | 'LIVE';
  readonly subject: string;                         // неизменяемый ID аккаунта, decimal string для int64
  readonly chatAddress: string;                     // адрес чата доставки (chat.id / peer_id / chat_id)
  readonly externalEventId: string;
  readonly kind: InboundKind;
  readonly receivedAt: string;                      // ISO-8601 UTC
  readonly payloadSha256: string;                   // 64 lowercase hex по сырому телу
  readonly proof: ExtractedProof | null;
  readonly textBody: string | null;                 // шифруется inline-AEAD и очищается в inbox после обработки (D106)
  readonly actionToken: string | null;              // callback_query.id / event_id / callback_id
  readonly callbackData: string | null;             // короткий opaque токен для channel_ui_actions
  readonly permissionChange: 'ALLOWED' | 'DENIED' | null;
  readonly attachments: readonly PlatformAttachmentRef[]; // пустой массив [], если вложений нет; поддерживает пакет фото для D110
}

export interface PlatformAttachmentRef {
  readonly fileId: string;
  readonly declaredMime: string | null;
  readonly declaredSizeBytes: number | null;
}

export interface DownloadedAttachment {
  readonly bytes: Buffer;
  readonly declaredMime: string | null;
  readonly byteSize: number;
}

/** Входящий порт адаптера: аутентификация, разбор, извлечение доказательства, файлы и ответы на кнопки. */
export interface InboundChannelAdapter {
  verifyWebhook(raw: InboundRequest, material: ConnectionSecretMaterial): Promise<void>;
  parseEnvelope(raw: InboundRequest, material: ConnectionSecretMaterial, receivedAt: string): Promise<VerifiedEvent>;
  extractProof(event: VerifiedEvent, admission: P07ProofAdmission): P07ChannelProof | null;
  dedupeKey(event: VerifiedEvent): string;
  downloadAttachment(
    material: ConnectionSecretMaterial,
    ref: PlatformAttachmentRef,
    limits: { readonly maxBytes: number; readonly timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<DownloadedAttachment>;
  answerCallback(
    material: ConnectionSecretMaterial,
    actionToken: string,
    toast?: { readonly text: string; readonly showAlert?: boolean },
    signal?: AbortSignal,
  ): Promise<void>;
}

/**
 * Порт приёма подтверждённого контакта из Mini App (`MAX_MINIAPP_CONTACT` и др.):
 * чистый верификатор без вызова `ProofAdmissionService` внутри адаптера — проверяет
 * подписанные параметры запуска (в MAX `WebAppData` через
 * `HMAC-SHA256("WebAppData", material.accessToken)`, в VK `vk_*` launch params
 * через `material.appSecret`) и нормализует либо контакт (`PROOF` с `ExtractedProof`
 * и опциональным `chatAddress`, если Mini App открыт вне чата), либо отказ
 * (`REFUSED` при `error: 'user_refused_provide_phone_number'`). `subject` всегда
 * выводится из верифицированных `initData` и сверяется с `expectedSubject`,
 * если передан контекст сессии. Контроллер/сервис вызывает
 * `ProofAdmissionService.admitForEvent` аналогично webhook-потоку.
 */
export interface MiniAppContactIntakePort {
  verifyAndNormalizeContact(
    material: ConnectionSecretMaterial,
    input: {
      readonly initData: string;
      readonly contact?: {
        readonly phone: string;
        readonly authDate: string | number;
        readonly hash: string;
      };
      readonly error?: 'user_refused_provide_phone_number' | string;
      readonly expectedSubject?: string;
      readonly rawBody: Uint8Array;
      readonly receivedAt: string;
    },
  ): Promise<
    | {
        readonly kind: 'PROOF';
        readonly extracted: ExtractedProof;
        readonly subject: string;
        readonly chatAddress?: string;
        readonly payloadSha256: string;
      }
    | {
        readonly kind: 'REFUSED';
        readonly subject: string;
      }
  >;
}
```

### 2.3. `LivingCardRendererPort` (`Single Living Card` IR по `D104`, `D110–D114`)

Взаимодействие с клиентом во всех трёх мессенджерах строится вокруг одного обновляемого сообщения-пульта (`Single Living Card`) с умным переносом вниз при сообщениях клиента (`Anchor-Down Reissue`, `D110`) и единым дизайн-стандартом «Спокойный премиум-сервис» (`D111`). Встроенная шторка `apps/miniapp` (`D113`, уточнено `D118`) открывается для защищённого просмотра опубликованных санитизированных фото заявки (`JPEG / PNG / WebP` по `037` DDL и `Q04c-5`; PDF отклоняется на этапе санитизации и не публикуется для просмотра) поверх потоков чтения `04c` (`/tg/files`, `/max/files`, `/vk/files`), для подтверждения номера (`MAX_MINIAPP_CONTACT` на `/max/request` и `VK_MINIAPP_CONTACT` на `/vk/request` / `/vk/app#s=request&c=...` в `P07-VK-ACTIVE`) и для оболочки «Сервисной книжки» (`/vk/app` в `P07-VK-ACTIVE`; полноформатный UI `/vk/app` + `/max/app` выделен в отдельный UI-срез [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) ([контракт](P07-MINIAPP-UI-CONTRACT.md))), а внешняя ссылка `OPEN_LINK` ведёт на посадочную страницу выбора канала `/channels` (`D112`).

**Запрет сырого Markdown в общих строках:** все текстовые поля карточек формируются через структурированный микро-AST `FormattedText` из `channels/shared/typography.ts` (`§2.7`); передавать сырые символы разметки (`*bold*`, `_italic_`, `` `code` ``) в общих строках запрещено.

```ts
export type TextSpan =
  | { readonly kind: 'plain'; readonly text: string }
  | { readonly kind: 'bold'; readonly text: string }
  | { readonly kind: 'italic'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string; readonly url: string };

/** Структурированный текст без сырых платформенных маркеров форматирования. */
export type FormattedText = string | readonly TextSpan[];

export type LivingCardScreenKind =
  | 'MAIN_MENU'
  | 'REQUEST_LIST'
  | 'REQUEST_DETAIL'
  | 'INTAKE_BUILDER'      // А2: 3-шаговый конструктор заявки + Превью (D114)
  | 'INQUIRY_FORM'
  | 'NUMBER_PROMPT'
  | 'MAINTENANCE_STUB'
  | 'CROSS_CHANNEL_CONSENT'
  | 'D105_NOTICE'
  | 'HELP';

export type LivingButtonStyle = 'primary' | 'success' | 'danger' | 'secondary';

export type LivingCardButton =
  | { readonly kind: 'CALLBACK'; readonly label: string; readonly actionToken: string; readonly style: LivingButtonStyle }
  | { readonly kind: 'COPY_TEXT'; readonly label: string; readonly copyText: string }
  | { readonly kind: 'REQUEST_CONTACT'; readonly label: string }
  | { readonly kind: 'MINI_APP_FILES'; readonly label: string; readonly sheetUrl: string } // OPEN_MINIAPP_SHEET (04c / D113): #ui=<actionToken>&c=<connectionId> (< 80 симв., action_kind = 'OPEN_FILES_SHEET')
  | { readonly kind: 'OPEN_LINK'; readonly label: string; readonly url: string }           // для /channels (D112: D105_NOTICE, MAINTENANCE_STUB)
  | { readonly kind: 'OPEN_APP'; readonly label: string; readonly appId: number; readonly ownerId?: number; readonly hash?: string }; // Срез 2 P07-VK-ACTIVE (VK open_app без color, hash без '#' < 79 симв.)

export interface LivingCardSection {
  readonly title: FormattedText;
  readonly expandable: boolean;
  readonly rows: readonly { readonly label: FormattedText; readonly value: FormattedText }[];
  readonly bodyLines?: readonly FormattedText[];
}

export interface LivingCardScreen {
  readonly kind: LivingCardScreenKind;
  readonly title: FormattedText;
  readonly subtitle?: FormattedText;
  readonly activeTab?: 'OVERVIEW' | 'DETAILS'; // вкладки «Обзор / Подробности» (D111)
  readonly summaryRows: readonly { readonly label: FormattedText; readonly value: FormattedText }[];
  readonly sections: readonly LivingCardSection[];
  readonly buttons: readonly (readonly LivingCardButton[])[];
  readonly stateVersion: number;
}

export interface ExistingLivingCardRef {
  readonly platformMsgId: string;
  readonly stateVersion: number;
  readonly editableUntil: string | null; // ISO-8601 UTC (напр. 24ч окно VK)
}

export interface LivingCardCapabilities {
  readonly supportsRichBlocks: boolean;
  readonly supportsCompactTable: boolean;
  readonly supportsExpandableBlocks: boolean;
  readonly supportsCopyButton: boolean;
  readonly supportsButtonStyles: boolean;
  readonly supportsInPlaceEdit: boolean;
  readonly editWindowSeconds: number | null; // 86400 для VK; null для TG/MAX
  readonly maxButtonsPerRow: number;         // VK: 5, MAX: 7, TG: 8
  readonly maxRows: number | null;           // VK: 6, MAX: 30, TG: null
  readonly maxTotalButtons: number | null;   // VK: 10, MAX: null, TG: null
  readonly maxCallbackDataBytes: number;     // TG: 64, VK: 255, MAX: 1024
}

export interface RenderedLivingCard {
  readonly mode: 'SEND' | 'EDIT' | 'REISSUE_WITH_CLEANUP';
  readonly payload: unknown; // платформенный JSON (InputRichMessage / VK format_data + keyboard / MAX markdown + inline_keyboard)
}

export interface LivingCardRendererPort {
  renderCard(
    screen: LivingCardScreen,
    caps: LivingCardCapabilities,
    existingCard: ExistingLivingCardRef | null,
    now: Date,
    options?: { readonly forceAnchorDown?: boolean },
  ): RenderedLivingCard;
  livingCapabilities(): LivingCardCapabilities;
}
```

**Канонические лимиты `LivingCardCapabilities` по платформам:**
- **VK (`inline: true`):** `maxRows: 6`, `maxTotalButtons: 10`, `maxButtonsPerRow: 5`, `editWindowSeconds: 86400`, `maxCallbackDataBytes: 255`;
- **MAX (`inline_keyboard`):** `maxRows: 30`, `maxTotalButtons: null`, `maxButtonsPerRow: 7`, `editWindowSeconds: null`, `maxCallbackDataBytes: 1024`;
- **Telegram (Bot API 10.5):** `maxRows: null`, `maxTotalButtons: null`, `maxButtonsPerRow: 8`, `editWindowSeconds: null`, `maxCallbackDataBytes: 64` (для экрана с кнопкой `REQUEST_CONTACT` в Telegram принудительно выбирается `mode = 'REISSUE_WITH_CLEANUP'`, т.к. `request_contact` доступен только в `ReplyKeyboardMarkup`, а следующее обновление отправляет `ReplyKeyboardRemove` `{ remove_keyboard: true }` перед возвратом к inline-пульту).

**Out-of-tx протокол отправки/редактирования `Single Living Card` (`living-card-runner.ts`, `D110`):**
- Внешний HTTP-вызов (`fetch`: `sendRichMessage` / `editMessageText` / `messages.edit` / `PUT /messages` / `POST /messages`) **никогда** не выполняется внутри открытой транзакции PostgreSQL (с учётом пула [RuntimeDatabase](../apps/api/src/infrastructure/database/runtime-database.ts#L49) `max: 2`, `connectionTimeoutMillis: 1000`, `statement_timeout: 1000`).
- Последовательность обновления: (1) короткая транзакция читает текущую карточку и ожидаемую `state_version`, выбирает режим (`EDIT` при нажатии inline-кнопки в пределах `editable_until` либо `REISSUE_WITH_CLEANUP` при входящем сообщении клиента ниже карточки по `D110`, истечении 24ч окна VK или переходе через `ReplyKeyboardMarkup` `REQUEST_CONTACT` в Telegram), готовит `RenderedLivingCard` и освобождает соединение; (2) вне транзакции при `REISSUE_WITH_CLEANUP` сначала снимается inline-клавиатура со старого `platform_msg_id` наверху (best-effort; а после шага `REQUEST_CONTACT` в Telegram также снимается нижняя reply-клавиатура через `remove_keyboard: true`), затем отправляется новая карточка внизу под сообщением клиента (в MAX с `notify: false`), а при `EDIT` редактируется текущее сообщение с `AbortSignal.timeout`; (3) короткая транзакция под `foundation.p07_living_card_lock_key(connection_id, chat_address)` выполняет оптимистичный `UPDATE foundation.channel_living_cards SET platform_msg_id = ..., screen_kind = ..., state_version = state_version + 1, editable_until = ..., last_rendered_at = clock_timestamp() WHERE connection_id = $1 AND chat_address = $2 AND state_version = $expected` (или `INSERT ... ON CONFLICT DO NOTHING` при первичной отправке).

### 2.4. Исправление `decodeP07ChannelProof` (`packages/p03-contracts/src/p07.ts:365-367`)

В [p07.ts:365-367](../packages/p03-contracts/src/p07.ts#L365) проверка:
```ts
if (!(issued <= received && received <= until && issued < until)) {
  return fail('SEMANTIC', 'BAD_VALUE', `${path}.admission`);
}
```
ошибочно отклоняет просроченные при приёме доказательства (`received > until`, `fresh: false`) и минимальный clock skew (`received < issued`, `fresh: false`) с ошибкой декодера `422 P05DecodeError('SEMANTIC', 'BAD_VALUE', '$.proof.admission')` **до** вызова `requireProof` ([channel.ts:205-206](../apps/api/src/requests/intake/channel.ts#L205)), из-за чего домен не возвращает `409 CHANNEL_PROOF_STALE`.

**Контракт исправления (`p07.ts:365-367`, `channel.ts:205-206`, `p07-proof-dto-unit.test.ts:134-137`):**
- `decodeP07ChannelProof` ([p07.ts:365-367](../packages/p03-contracts/src/p07.ts#L365)) проверяет только структурную корректность окна и согласованность флага `fresh` с формулой `040:239`:
  1. `issued < until` (нарушение → `SEMANTIC` `BAD_VALUE`);
  2. `fresh === (issued <= received && received <= until)` (противоречивый вердикт `fresh` → `SEMANTIC` `BAD_VALUE`).
- При `received > until` (или clock skew `received < issued`) и `fresh: false` декодер **успешно возвращает** `P07ChannelProof`, передавая его в `requireProof` ([channel.ts:205-206](../apps/api/src/requests/intake/channel.ts#L205)), где строка `:205` (`if (!proof.admission.fresh) { return deny('CHANNEL_PROOF_STALE'); }`) возвращает `409 CHANNEL_PROOF_STALE` (строка `:206` становится избыточной после обработки `!proof.admission.fresh` на `:205`). Соответствующий unit-тест в [p07-proof-dto-unit.test.ts:134-137](../apps/api/tests/p07-proof-dto-unit.test.ts#L134) обновляется под этот контракт.

### 2.5. Выделенный inline-AEAD домен для `channel_inbox` и `channel_intake_builder_states`

Штатный `sealManagedPayload` ([payload-cipher.ts](../apps/api/src/requests/crypto/payload-cipher.ts)) требует `PayloadKeySlots` (`CELL_ID` UUID-привязку к ячейкам заявок) и `MIN_PLAINTEXT_BYTES = 16`, что неприменимо к коротким JSON-полезным нагрузкам (например, E.164 или короткому тексту `< 16` байт) и временным строкам `channel_inbox` / `channel_intake_builder_states` с inline-колонкой `wrapped_dek`.
- Вводится отдельный модуль шифрования каналов (например, `ChannelInlineCipher`: `sealChannelInlinePayload` / `openChannelInlinePayload`), использующий `AES-256-GCM` со случайным 32-байтным DEK, обёрнутым под `PAYLOAD_KEK` (12-байтный `nonce`, 16-байтный `tag`), с доменно-разделённой строкой `aad_context` (`p07/channel-inbox/proof/v1:...`, `p07/channel-inbox/text/v1:...`, `p07/channel-builder/v1:...`) и **без** ограничения `MIN_PLAINTEXT_BYTES = 16` (поддерживает канонический JSON любого размера ≥ 1 байта).
- Помимо шагов конструктора `А2`, зашифрованное состояние `foundation.channel_intake_builder_states` (`draft_id` nullable) хранит промежуточный контекст ожидающих потоков `A1_CLAIM` / `G1_INVITE` / `A3_BIND` (после резолвинга токена через `resolveChannelLinkIdByToken` / `resolvePhoneLinkByToken`) и зашифрованный `P07ChannelProof`, необходимый на промежуточных шагах вплоть до `applyChannelSubmit` (или завершения шага согласия/привязки), при этом сам `channel_inbox` очищается немедленно в транзакции события (`D106`).
- В конвейере `04c` вызов `openClientIntakeDraft` ([draft.ts:23-32](../apps/api/src/files/client-files/draft.ts#L23-L32)) требует обязательной передачи `{ documentVersionId, evidenceRef }` вместе с `context`, `proof` и `idempotencyKey`.

### 2.6. Нормализация входа

| Поле | Источник в Telegram | Источник в VK | Источник в MAX |
|---|---|---|---|
| `provider` | `'TG'` | `'VK'` | `'MAX'` |
| `connectionId` | путь маршрута, сверенный с секретом webhook | путь маршрута, сверенный с `group_id` и секретом | путь маршрута, сверенный с секретом |
| `subject` | `message.from.id` / `callback_query.from.id` (decimal string) | `user_id` события либо `vk_user_id` из проверенных launch params | `user_id` из Update либо `userId` из проверенного `WebAppData` |
| `chatAddress` | `chat.id` приватного чата (`chat.type === 'private'`) | `peer_id` | `chat_id` |
| `externalEventId` | `update_id` (decimal string) | внешний `event_id` Callback API | составной ID (`mid`/`callback_id`/`message_id` + тип) |
| `actionToken` | `callback_query.id` | `object.event_id` | `callback_id` |

Правила нормализации:
1. `subject` и `chatAddress` не смешиваются; JavaScript `number` для `int64` идентификаторов запрещён — только десятичные строки ([principal.ts:20-26](../apps/api/src/authz/principal.ts#L20)).
2. Отсутствие обязательного поля пользовательского события → `400 SCHEMA_UNSUPPORTED`. Для платформенных системных/`LIFECYCLE`-обновлений без приватного отправителя или чата используются канонические непустые fallback-значения `subject = 'system'` (или `String(user_id)` при наличии `user_id`) и `chat_address = 'system'` (или `String(user_id)`), а при немедленной записи со `state = 'IGNORED'` сразу выставляются `processed_at = received_at` (или `clock_timestamp()`) и `pii_scrubbed_at = clock_timestamp()` при всех `proof_*`, `sender_link_*`, `text_* = NULL`.
3. `payloadSha256` считается по сырому `Uint8Array` до разбора JSON.
4. `kind = 'HANDSHAKE'` (confirmation VK) **никогда** не пишется в `channel_inbox` (`channel_inbox` требует непустые `subject`, `chat_address`, `external_event_id`).

### 2.7. Состав и экспорты пакета `apps/api/src/channels/shared/` (`P07-ADAPTER-CORE`, `D108`)

Все общие модули адаптеров размещаются в `apps/api/src/channels/shared/` (в составе всего каталога `"src/channels"` исключён из `tsconfig.build.json` и внесён как `'channels'` в `prohibited` в `build-release.mjs` вплоть до `P07-MAX-LIVE` Mode B) и переиспользуются `P07-VK`, `P07-MAX` и `P07-TG` без дублирования:

| Модуль | Обязательные экспорты и ответственность |
|---|---|
| `inline-cipher.ts` | `ChannelInlineCipher`, `sealChannelInlinePayload`, `openChannelInlinePayload`, `ChannelInlineEnvelope`, `ChannelInlineAadDomain` (`'p07/channel-inbox/proof/v1' \| 'p07/channel-inbox/text/v1' \| 'p07/channel-builder/v1'`). Шифрование `AES-256-GCM` со случайным 32-байтным DEK под `PAYLOAD_KEK` (12B `nonce`, 16B `tag`) без порога `MIN_PLAINTEXT_BYTES = 16` (для коротких E.164 и JSON ≥ 1 байта в `channel_inbox` и `channel_intake_builder_states`). |
| `endpoints.ts` | `ensureChannelEndpoint(client, { connectionId, subject })`, `recordEndpointPermissionEvent(client, input)`. Берёт `pg_advisory_xact_lock(foundation.p07_endpoint_lock_key(connectionId, subject))` (seed `734309`), идемпотентно создаёт/читает `foundation.channel_endpoints` **без** создания `endpoint_bindings` и атомарно записывает монотонное событие `(source_epoch, occurred_at)` в мс в `channel_permission_events` + `channel_endpoint_permissions`. |
| `living-card-runner.ts` | `LivingCardRunner`, `runLivingCardUpdate`, `MediaCoalescer` (`800–1000 мс`), `resolveStaleActionGracefully`. Исполняет 3-шаговый out-of-tx протокол под `foundation.p07_living_card_lock_key(connection_id, chat_address)` (seed `734316`), переключает `EDIT` (нажатие inline-кнопки) vs `REISSUE_WITH_CLEANUP` (`Anchor-Down Reissue` по `D110` при сообщении клиента ниже пульта, истечении окна `editable_until` или переходе через `ReplyKeyboardMarkup` `REQUEST_CONTACT` в Telegram с последующим `remove_keyboard: true`; в MAX с `notify: false`), коалесцирует серию входящих фото в окне `800–1000 мс`, отправляет микро-тосты `≤ 400 мс` и при устаревшем токене/конфликте `409`/`412` мягко перерисовывает актуальный экран вместо показа ошибки (`D111`). |
| `typography.ts` | `TextSpan`, `FormattedText`, `plain`, `bold`, `italic`, `code`, `link`, `renderVkFormattedText`, `renderMaxMarkdown`, `escapeMaxMarkdown`, `renderTgRichBlocks`. Единый микро-AST типографики без сырых `*`/`_` в общих строках: для **VK** компилирует `text` + `format_data: { version: 1, items }` с точным подсчётом `offset`/`length` в **UTF-16 code units** (корректная работа с суррогатными парами эмодзи `🟢`, `⚡`, `🌙`); для **MAX** компилирует `format: 'markdown'` с обязательным `escapeMaxMarkdown` на любом пользовательском и каталожном тексте; для **Telegram** компилирует блоки и сущности `InputRichMessage` Bot API 10.5. |
| `intake-wizard.ts` | `IntakeWizardEngine`, `IntakeBuilderDraftState`, `IntakeStepCode` (`'CARD_1_APPLIANCE' \| 'CARD_2_FAULT' \| 'CARD_3_VISIT' \| 'CARD_4_PREVIEW'`), `advanceIntakeWizard`, `matchCatalogLiveSearch`. Реализует 3-карточный конструктор заявки `А2` + Карточку 4 Превью (`D114`), а также хранение промежуточного контекста `A1_CLAIM` / `G1_INVITE` / `A3_BIND` и зашифрованного `P07ChannelProof` до `applyChannelSubmit`: свёрнутые необязательные блоки `➕ Добавить детали (по желанию)`, живой поиск брендов и симптомов по вводу 2–3 букв в чат, выбор дня/слота визита (`<= 8h`, UTC `.000Z`) с показом доплаты, строгий маппинг в `P07ChannelForm` / `P07ChannelContext` (без `cityId` и `name` в `P05Address` — город из `SINGLE_CITY`, имя клиента в `P07ChannelContext.displayName`, при выборе «Другой бренд» `brandId` опускается с записью в `appliance.modelText` / `fault.description`), ленивое открытие `openClientIntakeDraft` (`04c`) для санитизированных фото `JPEG / PNG / WebP` (`Q04c-5`) и атомарную очистку через `channel_intake_builder_scrub_or_delete`. |
| `estimate-preview.ts` | `calculateIntakeEstimatePreview`, `EstimatePreviewResult`, `ActiveTariffBadge` (`'EXPRESS' \| 'EVENING' \| 'NIGHT'`). Read-only расчёт некоммерческого ориентира стоимости «от … до … ₽» и активных тарифных плашек (`⚡ ЭКСПРЕСС`, `🌆 ВЕЧЕР`, `🌙 НОЧЬ`) по опубликованным оценочным диапазонам города (`public_price_estimate_series` / `public_price_estimates` с `fault_id`), порогу `pricing_policy_versions.express_threshold_minutes` и городским правилам `price_rule_versions` в часовом поясе города (`D114`). |
| `files-sheet.ts` | `ClientFilesSheetController`, `CLIENT_FILES_SHEET`, `ClientFilesSheetDeps`. Общий 5-й маршрут чтения опубликованных клиентских фотографий `04c` (`JPEG / PNG / WebP` по `Q04c-5`) для шторки `apps/miniapp`: `POST /api/v1/channels/:platform/miniapp/files/bootstrap` (`Cache-Control: no-store`, отказ на query-строку `400`, проверка `X-Telegram-Init-Data` / `X-Max-Init-Data` + `X-Channel-Connection-Id`, многоразовый токен `OPEN_FILES_SHEET` в `channel_ui_actions`, аттестация `ledger.currentHead().attestedAfterRestore`, `authorizeClientRead`, аудит `P07_READ_CLIENT_FILE` и выпуск `CARD_READ` `requestHandle` без внутреннего поля `sourceKind`). |

### 2.8. Единый UX и дизайн-стандарт клиентских ботов (`D110–D114`)

#### 2.8.1. Умный перенос пульта вниз (`Anchor-Down Reissue`) и дебаунс медиа (`D110`)
1. **Нажатие inline-кнопок (`CALLBACK`):** карточка `Single Living Card` обновляется строго на месте (`mode = 'EDIT'`), не создавая новых сообщений в чате (исключения: истечение 24-часового окна редактирования `editable_until` в VK и шаг с кнопкой `REQUEST_CONTACT` в Telegram, где `ReplyKeyboardMarkup` и последующий `remove_keyboard: true` требуют `REISSUE_WITH_CLEANUP`).
2. **Входящее сообщение клиента в чат (`MESSAGE` / `CONTACT`):** когда клиент отправляет текст (включая поисковый запрос бренда/симптома из 2–3 букв, модель, адрес, комментарий), карточку контакта, фото (`JPEG / PNG / WebP`) или неподдерживаемое вложение (например, PDF, который отвергается санитизацией `04c` по `Q04c-5` с вежливой подсказкой прислать фото), это сообщение оказывается в ленте ниже пульта. Раннер автоматически выбирает `mode = 'REISSUE_WITH_CLEANUP'`: снимает inline-клавиатуру со старого сообщения пульта наверху и выпускает обновлённый пульт строго внизу под сообщением клиента (в MAX — с флагом `notify: false` без лишнего звукового уведомления).
3. **Коалесценция серии медиа (`800–1000 мс`):** при отправке клиентом альбома или серии из нескольких фотографий подряд каждое вложение из `VerifiedEvent.attachments` скачивается и проходит карантинный конвейер `04c`, но перевыпуск нижней карточки `REISSUE_WITH_CLEANUP` откладывается и коалесцируется окном тишины `800–1000 мс`, чтобы бот обновил пульт один раз под всей серией фото с актуальным счётчиком `📎 Фото: N`.

#### 2.8.2. Визуальный стандарт «Спокойный премиум-сервис» (`D111`)
1. **Тон и отклик:** уважительное обращение на «вы» без технических кодов и канцелярита; мгновенное снятие спиннера кнопки осмысленным микро-тостом (`≤ 400 мс`); при нажатии на устаревшую кнопку (`409`/`412`, смена `state_version` или погашенный токен) вместо экрана ошибки выполняется мягкое автообновление пульта на актуальное состояние с нейтральным тостом «Экран обновлён».
2. **Компактность и навигация:** не более **8–10 смысловых строк** на один экран, сдержанные статусные маркеры (`🟢`, `🟡`, `📎`, `⚡`, `🌆`, `🌙`) без визуального шума; в карточке заявки (`REQUEST_DETAIL`) работают переключение вкладок **«Обзор / Подробности»** и сворачиваемые секции; список заявок (`REQUEST_LIST`) пагинируется по **3–4 заявки** на страницу.
3. **Клавиатурная сетка и лимиты платформ:** раскладка всех экранов укладывается в строжайший лимит `inline: true` клавиатуры VK (`maxRows: 6`, `maxTotalButtons: 10`, `maxButtonsPerRow: 5`). Экран 6 тумблеров видимости `Е4` рендерится компактной сеткой **`2 × 3` + 1 ряд навигации** (4 ряда, ≤ 8 кнопок суммарно).
4. **Цветовая дисциплина:** на любом экране допускается **ровно одна (не более одной)** яркая акцентная кнопка главного целевого действия (`primary` в VK / `positive` в MAX / `primary` или `success` в TG); все остальные кнопки навигации, выбора и фильтров — спокойные нейтральные (`secondary` в VK / `default` в MAX / стандартные в TG); красный цвет (`negative` в VK/MAX, `danger` в TG) разрешён **только** на финальном шаге подтверждения отмены, отзыва согласия или удаления.

#### 2.8.3. Посадочная страница выбора канала `/channels` (`D112`)
В `P07-ADAPTER-CORE` создаётся публичная клиентская страница `apps/web/app/channels/page.tsx` (маршрут `/channels`), выполняющая на клиенте `fetch('/api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION')` (`cache: 'no-store'`, относительный URL через reverse proxy) и отображающая человекочитаемые карточки опубликованных мессенджеров, переход к веб-форме ремонта и ориентир телефонного обращения. Если мессенджеры ещё не опубликованы или endpoint недоступен (например, в композиции `R` до Mode B), страница показывает спокойный нейтральный fallback с переходом к веб-форме и телефонному каналу без технических кодов ошибок. Кнопка `{ kind: 'OPEN_LINK', label, url: '<publicOrigin>/channels' }` на экране ограничения `D105_NOTICE` в боте VK и на экране техобслуживания `MAINTENANCE_STUB` (`Ж2`) во всех трёх ботах ведёт именно на `/channels`, а не на сырой JSON API.

#### 2.8.4. Встроенная шторка `apps/miniapp`, P01-гейты, 5-й bootstrap-маршрут и подтверждение номера в MAX (`D113`, `AC-P0-3`, `AC-P1-4`, `MAX-P1-4`)
1. **Сохранение технического стенда P01 на `/` и изоляция сборки:** на корневом маршруте `/` в `apps/miniapp` в неизменном виде сохраняется технический стенд P01 (`'Техническая проверка Mini App'`, `<main>`, `data-testid="miniapp-foundation"` с текстом `'miniapp-foundation-ok'`, **ноль** интерактивных элементов `<form, input, textarea, select, button, a>` на `/`), чтобы [packages/browser-tooling/tests/technical.spec.ts](../packages/browser-tooling/tests/technical.spec.ts) и [apps/miniapp/tests/preview.test.ts](../apps/miniapp/tests/preview.test.ts) оставались полностью зелёными. Клиентские шторки каналов монтируются на путях `/tg/files`, `/max/files`, `/max/request`, `/vk/files` (Срез 1 `P07-VK`), а в Срезе 2 `P07-VK-ACTIVE` добавляются `/vk/request` и единая точка входа `/vk/app` с `#hash`-диспетчеризацией (`ui=` → `FILES`, `s=request` → `REQUEST`, `s=app`/`c=` → `APP`, см. [P07-VK-CONTRACT §5.4 и §8.4](P07-VK-CONTRACT.md#84-маршруты-vkminiapp-filests-04c-и-интеграция-с-appsminiapp-d113-d118)); полноформатный визуальный UI «Сервисной книжки» (`/vk/app` + `/max/app`) выделен в отдельный UI-срез [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) ([контракт](P07-MINIAPP-UI-CONTRACT.md), `D118`). В `§5.1` входит обновление [apps/miniapp/tests/foundation.test.tsx:36](../apps/miniapp/tests/foundation.test.tsx#L36) (снятие проверки `not.toContain('Telegram.WebApp')` для клиентских маршрутов шторок при полном сохранении запретов на `@prisma/client`, `@nestjs/core`, серверные секреты, source maps `.map`, импорты `**/api/**` и при неизменном замороженном `pnpm-lock.yaml`).
2. **Канонический транспорт `OPEN_MINIAPP_SHEET` и 5-й bootstrap-маршрут чтения фото `04c` (`Q04c-5`):**
   - Кнопка `LivingCardButton` (`MINI_APP_FILES` / `OPEN_MINIAPP_SHEET`) передаёт в `sheetUrl` (`<miniappOrigin>/<tg|max>/files#ui=<actionToken>&c=<connectionId>`) **только** `#ui=<actionToken>&c=<connectionId>` в URL `#fragment` (никогда не попадает в HTTP-запрос, `Referer` и access-логи; общая длина `< 80` символов; в `foundation.channel_ui_actions` создаётся запись с `action_kind = 'OPEN_FILES_SHEET'` и `target_ref = requestId`), тогда как передача `requestHandle` или `requestId` в query-строке по-прежнему отклоняется с `400`.
   - При открытии шторки `apps/miniapp` вызывает **5-й маршрут** (в дополнение к 4 маршрутам claim/stream/ack/release из `04c`): **`POST /api/v1/channels/<provider>/miniapp/files/bootstrap`** с заголовками `X-<Provider>-Init-Data` (`X-Telegram-Init-Data` или `X-Max-Init-Data`), `X-Channel-Connection-Id` и телом `{ actionToken }` (`Cache-Control: no-store`). Сервер проверяет HMAC `initData` (`verifyInitData` для TG / `HMAC-SHA256("WebAppData", material.accessToken)` для MAX), соответствие `(connection_id, subject)` и токен `action_kind = 'OPEN_FILES_SHEET'`, выполняет `authorizeClientRead` + `sealClientHandle(..., { purpose: 'CARD_READ' })` + `listVisibleClientFilesForCard` и возвращает `{ requestHandle, files: [{ id, mime, bytes }] }` (без внутреннего поля `sourceKind`, как и на `/metadata`).
   - При закрытии или сворачивании шторки (`pagehide` / `visibilitychange`) `apps/miniapp` освобождает активный claim вызовом `POST /api/v1/channels/<provider>/miniapp/files/:fileId/claims/:claimId/release` с телом `{ issueGeneration, reason: 'CLOSED' | 'FENCED_ACK' }` через `fetch(..., { keepalive: true })`.
   - **Строго photo-only (`037` DDL & `Q04c-5`):** опубликованные просматриваемые клиентские файлы — исключительно санитизированные изображения **`JPEG / PNG / WebP`** (PDF отклоняется на этапе санитизации по `Q04c-5`, поэтому ни UI конструктора `А2`, ни галерея `apps/miniapp` не обещают просмотр опубликованных PDF).
3. **Резервный экран подтверждения номера в MAX (`MAX_MINIAPP_CONTACT`):** на маршруте `/max/request` в `apps/miniapp` работает резервный экран подтверждения телефона (`POST /api/v1/channels/max/miniapp/contact/:connectionId` с заголовками `X-Max-Init-Data`, `X-Channel-Connection-Id` и телом `{ authDate, phone, hash }`) с автоматическим закрытием шторки после успешной отправки контакта. В самом чате MAX основным путём по умолчанию выступает нативная кнопка `request_contact` в 1 касание (`MAX_BOT_CONTACT`); шаг согласия `CROSS_CHANNEL_CONSENT` (`D19/D24`) выполняется до `openClientIntakeDraft` (`§1.4`), а при другом номере на вопросе `D80` `confirmNumberPrompt` возвращает `{ promptId, state: 'DISMISSED', replaced: false, replayed: boolean, maxNewProfileHint: true }` без вызова `replaceNumberWithPool`.

#### 2.8.5. Трёхшаговый конструктор заявки `А2` + Превью и расчёт ориентира цены (`D114`)
1. **Структура 3 шагов + Превью и точный маппинг DTO (`intake-wizard.ts`, `AC-P1-3`):** на каждом из трёх шагов ввода видны только 2 обязательных вопроса, а все дополнительные поля свёрнуты под нейтральной кнопкой **`➕ Добавить детали (по желанию)`**:
   - **Карточка 1 — Техника (`CARD_1_APPLIANCE`):**
     - *обязательно:* категория техники (`categoryId`) и производитель (`brandId`: кнопки популярных брендов + **живой поиск** при вводе 2–3 и более букв названия в чат + кнопка «Другой бренд»; при выборе «Другой бренд» поле `brandId` в `P07ChannelForm.appliance` опускается, а введённый клиентом бренд/модель записывается в `appliance.modelText` / `fault.description`);
     - *под `➕ Добавить детали (по желанию)`:* модель (`modelText`) и примерный возраст техники (`approximateAge`).
   - **Карточка 2 — Поломка (`CARD_2_FAULT`):**
     - *обязательно:* что случилось — множественный выбор топ-кнопок симптомов `faultIds` выбранной категории + **живой поиск** по вводу 2–3 букв в чат + вариант «Описать словами» (`otherDescription`);
     - *под `➕ Добавить детали (по желанию)`:* фото поломки (`04c`, только санитизируемые форматы `JPEG / PNG / WebP` по `Q04c-5`, с дебаунсом `800–1000 мс` по `D110`), код ошибки на дисплее (`errorCode`) и комментарий (`description`).
   - **Карточка 3 — Адрес и визит (`CARD_3_VISIT`):**
     - *обязательно:* улица и дом (`street`, `building`) и желаемое время визита (`preferredWindows` — интервалы длительностью **`<= 8` часов** в UTC ISO-8601 с суффиксом `.000Z`) через быстрые кнопки дня (`⚡ Как можно скорее`, `Сегодня`, `Завтра`, `Другая дата`) и городские интервалы (`Утро`, `День`, `🌆 Вечер`, `🌙 Ночь`) с мгновенным показом размера доплаты прямо при выборе экспресс-, вечернего или ночного слота;
     - *под `➕ Добавить детали (по желанию)`:* район (`districtId`), квартира/подъезд/этаж/домофон/ориентир (`apartment`, `entrance`, `floor`, `intercom`, `accessNotes`), имя клиента и тумблер «Не звонить» (`noCall`). В `P07ChannelForm` / `P05Address` **нет** полей `cityId` и `name`: город определяется активным городом инсталляции `SINGLE_CITY`, а введённое имя клиента передаётся в `P07ChannelContext.displayName`.
   - **Карточка 4 — Превью и отправка (`CARD_4_PREVIEW`):** компактная сводка заявки с переходом к правке любого из шагов 1–3 в 1 касание, расчётный ориентир стоимости **«от … до … ₽»** (с обязательным `disclaimer` из P04), активные тарифные плашки (`⚡ ЭКСПРЕСС`, `🌆 ВЕЧЕР`, `🌙 НОЧЬ`) и единственная яркая акцентная кнопка «Отправить заявку» (`applyChannelSubmit`).
2. **Правило расчёта ориентира и плашек (`estimate-preview.ts`):**
   - Расчёт ведётся строго в часовом поясе выбранного города (`service_city_versions.timezone`) относительно текущего момента `now` по опубликованным и действующим на `now` записям P04:
   - **Базовая вилка (`baseMinMinor..baseMaxMinor`):** среди всех отмеченных клиентом симптомов `faultIds` выбираются действующие серии `public_price_estimate_series` + версии `public_price_estimates` города с совпадающим `fault_id`. За базу берётся **одна самая дорогая** вилка (максимум по `(max_minor DESC, min_minor DESC)`), чтобы сопутствующие признаки одного узла не суммировались и не завышали оценку. Если ни у одного выбранного симптома нет собственной вилки или клиент описал поломку только словами (`otherDescription`), берётся базовая вилка категории (`fault_id IS NULL` для `(city_id, category_id)`). Если для категории в городе вилка не опубликована, числовой диапазон не выдумывается (показывается нейтральная строка «Ориентир уточнит менеджер после проверки»).
   - **Начисление надбавок и плашек (`⚡ ЭКСПРЕСС` / `🌆 ВЕЧЕР` / `🌙 НОЧЬ`):** из действующей версии городской политики `pricing_policy_versions` читается `express_threshold_minutes` (по умолчанию `120`) и округление `rounding_mode`, а из `price_rule_versions` — активные правила города видов `'EXPRESS'`, `'EVENING'`, `'NIGHT'` (с фильтром по `price_rule_scopes`: без ограничения категории либо включающие `categoryId`). Плашка `⚡ ЭКСПРЕСС` включается при выборе `⚡ Как можно скорее` либо если начало выбранного слота визита в часовом поясе города наступает не позднее `now + express_threshold_minutes`; плашки `🌆 ВЕЧЕР` и `🌙 НОЧЬ` включаются при пересечении выбранного интервала визита с `[start_minute, end_minute)` соответствующего правила (с учётом `wraps_midnight` и матрицы `price_rule_priorities` / `price_rule_compatibilities` политики города). Каждая активная совместимая надбавка (`FIXED` либо `RATE` в б.п. с ограничениями `min_base..max_base` и `min_delta..max_delta`) начисляется отдельно на нижнюю («от») и верхнюю («до») границы базовой вилки.

---

## 3. Общие инварианты для всех трёх каналов

1. **Durable приём и dedupe предшествуют обработке.** Событие сохраняется в `channel_inbox` атомарно с проверкой `(connection_id, dedupe_key)`; при сбое БД платформа получает retryable `5xx`.
2. **ACK отделён от результата доменной команды.** HTTP `2xx` подтверждает только durable приём в `channel_inbox`.
3. **Результат команды и результат доставки учитываются раздельно.** `UNKNOWN` не считается недоставкой и не запускает резервную отправку.
4. **Одинаковый набор команд и тестов на всех каналах.** Доменных «веток под Telegram» не существует.
5. **Никаких секретов и ПД в логах и тестах.** Запрещены сырые обновления, `botToken`, `secretToken`, `file_path`, `initData`, `actionToken`, VCF, номера и тексты сообщений. Логирует только `SafeLogger` ([safe-logger.ts](../apps/api/src/runtime/safe-logger.ts)) с закрытым перечнем `channel_*` литералов в `TechnicalEvent` (`'channel_webhook_rejected' | 'channel_inbox_accepted' | 'channel_inbox_failed' | 'channel_outbound_blocked' | 'channel_living_card_failed' | 'channel_file_download_failed'`). В тестах и фикстурах используются исключительно Gitleaks-безопасные синтетические секреты (без префиксов реальных токенов провайдеров).
6. **Повтор и переупорядочивание ожидаемы.** Оптимистичные версии и блокировки ядра защищают домен.
7. **Попытки ограничены и завершаются.** После исчерпания попыток outbox ставит `FAILED`.
8. **Повтор с новым доказательством сохраняет канонический интент.** `provider`, `connectionId`, `subject`, `issuedAt` и `payloadSha256` не входят в канонический интент актора `C`.
9. **Нулевые сторонние бот-SDK (`D107`).** Используются только встроенные модули Node.js 24 (`fetch`, `AbortSignal.timeout`, `node:crypto`).

---

## 4. Различия платформ

| Аспект | Telegram (Bot API 10.5) | VK (Callback API 5.199) | MAX (`platform-api2.max.ru`) |
|---|---|---|---|
| Аутентификация входа | `X-Telegram-Bot-Api-Secret-Token` (constant-time) | `confirmation` + `secret` + `group_id` + `v` | `X-Max-Bot-Api-Secret` |
| Ключ дедупликации | `(connectionId, 'tg:' \|\| update_id)` | `(connection_id, 'vk:' \|\| event_id)` | `(connectionId, 'max:' \|\| composite_event_id)` |
| Подтверждение контакта | `TG_CONTACT_REQUEST` (`contact.user_id === from.id`) | `VK_MINIAPP_CONTACT` — запрещён в Срезе 1 (`D105`) до `Q22`; разблокируется миграцией `047` в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#82-контракт-снятия-временного-запрета-d105-после-живой-проверки-q22-срез-2-p07-vk-active) (`VK_MINIAPP_SIGN`) | `MAX_BOT_CONTACT` (VCF+HMAC) / `MAX_MINIAPP_CONTACT` |
| `LivingCard` редактирование | `sendRichMessage` / `editMessageText` (`rich_message`) + `Anchor-Down Reissue` (`D110`; при `REQUEST_CONTACT` — `ReplyKeyboardMarkup` + последующий `remove_keyboard: true`) | `messages.edit` (окно 24 ч) + `Anchor-Down Reissue` со снятием старой клавиатуры (`D110`) | `PUT /messages` на месте + `Anchor-Down Reissue` с `notify: false` (`D110`) |
| Типографика (`typography.ts`, `D111`) | `InputRichMessage` Bot API 10.5 | `format_data` (`{"version":1,"items":[...]}`), `offset`/`length` в UTF-16 code units | `format: "markdown"` + обязательный `escapeMaxMarkdown` |
| Кнопки, лимиты и цвета (`D111`) | `InputRichBlockButtons`, `callback_data ≤ 64 B`, `style` (`primary`/`success`/`danger`), `CopyTextButton`, `OPEN_LINK` | `inline: true` (`≤ 6` рядов, `≤ 10` кнопок, `≤ 5` в ряду, `payload ≤ 255 B`), `primary`/`positive`/`negative`/`secondary`, `open_link` | 2D `inline_keyboard` (`≤ 30` рядов, `≤ 7` в ряду, `payload ≤ 1024 B`), `intent`: `positive`/`negative`/`default`, `link` |
| Ответ на кнопку | `answerCallbackQuery` | `messages.sendMessageEventAnswer` (`show_snackbar`) | `POST /answers` |
| Отзыв права связи | HTTP 403 при отправке → `BLOCKED` + `DENIED` | `message_deny` / `message_allow` | `bot_stopped` / `dialog_removed` |

**Режим `P07-VK` (`D105`, `D112`, `D117`):** в Срезе 1 (до живой проверки `VKWebAppGetPhoneNumber` `Q22` и миграции `047`) любые команды, требующие подтверждённого номера (включая `А1` с сайта и `А2`), в `P07-VK` закрыты fail-closed; при попытке привязки или оформления бот показывает экран `D105_NOTICE` с вежливым пояснением и кнопкой `OPEN_LINK` на посадочную страницу выбора канала `/channels` (`D112`). После закрытия `Q22` и отдельного решения владельца Срез 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#82-контракт-снятия-временного-запрета-d105-после-живой-проверки-q22-срез-2-p07-vk-active) (миграция `047`) снимает `D105` и включает `VK_MINIAPP_CONTACT` + `OPEN_APP`.

---

## 5. Порядок обработки входящего события и миграция `044`

| № | Шаг | Точка отказа | Ответ платформе |
|---|---|---|---|
| 1 | приём HTTP: TLS, метод, размер тела, `content-type` | нарушен контракт запроса / превышен лимит тела | `400` / `413`, тело не читается |
| 2 | выбор подключения по `connectionId` из пути | подключение неизвестно или `SUSPENDED` | `403`/`404` (non-retryable, никогда не `503`), без деталей |
| 3 | `verifyWebhook`: постоянное время сравнения секрета (активная/ротируемая ревизии) | секрет неверен | `401` |
| 4 | `parseEnvelope` + `ProofAdmissionService.admitForEvent` + inline-AEAD шифрование ПД | схема не поддержана | `400` |
| 5 | `INSERT INTO foundation.channel_inbox (..., received_at, ...) ... ON CONFLICT (connection_id, dedupe_key) DO NOTHING` (с явным `admission.receivedAt`; для системных `LIFECYCLE`-событий без отправителя — `subject = 'system'`/`String(user_id)`, `chat_address = 'system'`/`String(user_id)` и при немедленном `state = 'IGNORED'` сразу `processed_at` + `pii_scrubbed_at` при `NULL`-полях ПД) | БД недоступна | retryable `5xx` |
| 6 | ACK платформе (durable приём) | — | `2xx` |
| 7 | чтение из `channel_inbox` и вызов команды ядра / `LivingCard` | отказ домена | доменный ответ клиенту |
| 8 | в той же транзакции: `state = 'PROCESSED'\|'IGNORED'`, `pii_scrubbed_at = pg_catalog.clock_timestamp()`, затирание в `NULL` всех `proof_*` (11 колонок), всех `sender_link_*` (4 колонки) и всех `text_*` (6 колонок) (`D106`) | сбой транзакции | откат; событие остаётся `RECEIVED` |
| 9 | ответ на кнопку (`answerCallback`), если был callback | токен истёк | безопасный toast |

### 5.1. Миграция `044` (`20261208000100_p07_channel_adapter_runtime`)

Миграция `044` следует после `040–042` (`P07-06`) и `043` (`P07-STORE`). Все таблицы создаются в схеме `foundation` под `SET LOCAL search_path = pg_catalog;` с 3VL-безопасными ограничениями `CHECK`, триггерной защитой `BEFORE INSERT OR UPDATE OR DELETE` + `BEFORE TRUNCATE` на всех 6 таблицах и строгими поколоночными ACL для роли `fixlevelup_runtime`.

```sql
BEGIN;

SET LOCAL search_path = pg_catalog;

-- ===========================================================================
-- 044 · P07 Channel Adapter Runtime (P07-ADAPTER-CORE)
-- (docs/P07-ADAPTER-CONTRACT.md §5.1; D55, D60, D61, D65, D104, D106, D108, D114)
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Durable inbox входящих событий вебхуков (D55, D60, D61, D65, D106).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_inbox (
    id                          uuid PRIMARY KEY,
    connection_id               uuid NOT NULL,
    environment                 varchar(16) NOT NULL,
    subject                     varchar(160) NOT NULL,
    chat_address                varchar(160) NOT NULL,
    external_event_id           varchar(160) NOT NULL,
    event_kind                  varchar(16) NOT NULL,
    dedupe_key                  varchar(200) NOT NULL,
    payload_sha256              varchar(64) NOT NULL,
    received_at                 timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    state                       varchar(16) NOT NULL DEFAULT 'RECEIVED',
    processed_at                timestamptz,
    pii_scrubbed_at             timestamptz,
    -- D55/D61: разобранное доказательство номера (очищается в NULL при PROCESSED/IGNORED).
    proof_method                varchar(32),
    proof_key_id                varchar(64),
    proof_wrapped_dek           bytea,
    proof_number_nonce          bytea,
    proof_number_cipher         bytea,
    proof_number_tag            bytea,
    proof_aad_context           varchar(128),
    proof_issued_at             timestamptz,
    proof_expires_at            timestamptz,
    proof_fresh                 boolean,
    proof_admission_id          uuid,
    -- D60: привязка отправителя к контакту.
    sender_link_kind            varchar(32),
    sender_link_contact_user_id varchar(64),
    sender_link_from_id         varchar(64),
    sender_link_user_id         varchar(64),
    -- D65: зашифрованный текст обращения (очищается в NULL при PROCESSED/IGNORED).
    text_key_id                 varchar(64),
    text_wrapped_dek            bytea,
    text_nonce                  bytea,
    text_cipher                 bytea,
    text_tag                    bytea,
    text_aad_context            varchar(128),
    CONSTRAINT channel_inbox_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_inbox_proof_admission_fkey FOREIGN KEY (proof_admission_id)
        REFERENCES foundation.channel_proof_admission_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_inbox_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_inbox_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_chat_address_check CHECK (length(chat_address) BETWEEN 1 AND 160 AND chat_address ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_external_event_check CHECK (length(external_event_id) BETWEEN 1 AND 160 AND external_event_id ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_dedupe_key_check CHECK (length(dedupe_key) BETWEEN 1 AND 200 AND dedupe_key ~ '[^[:space:]]'),
    CONSTRAINT channel_inbox_kind_check CHECK (
        event_kind IN ('MESSAGE','CALLBACK','CONTACT','PERMISSION','LIFECYCLE','HANDSHAKE')),
    CONSTRAINT channel_inbox_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_inbox_state_check CHECK (state IN ('RECEIVED','PROCESSED','FAILED','IGNORED')),
    CONSTRAINT channel_inbox_processed_check CHECK (
        (state IN ('PROCESSED','FAILED','IGNORED')) = (processed_at IS NOT NULL)),
    CONSTRAINT channel_inbox_proof_method_check CHECK (
        proof_method IS NULL OR proof_method IN ('TG_CONTACT_REQUEST','MAX_BOT_CONTACT','MAX_MINIAPP_CONTACT','SYNTHETIC_TEST')),
    -- 3VL-safe, выровнено с 040:239: clock skew (proof_issued_at > received_at) даёт proof_fresh = false без 23514.
    CONSTRAINT channel_inbox_proof_check CHECK (
        (proof_method IS NULL AND proof_key_id IS NULL AND proof_wrapped_dek IS NULL
            AND proof_number_nonce IS NULL AND proof_number_cipher IS NULL AND proof_number_tag IS NULL
            AND proof_aad_context IS NULL AND proof_issued_at IS NULL AND proof_expires_at IS NULL
            AND proof_fresh IS NULL AND proof_admission_id IS NULL)
     OR (proof_method IS NOT NULL AND proof_key_id IS NOT NULL AND proof_wrapped_dek IS NOT NULL
            AND proof_number_nonce IS NOT NULL AND proof_number_cipher IS NOT NULL AND proof_number_tag IS NOT NULL
            AND proof_aad_context IS NOT NULL AND proof_issued_at IS NOT NULL AND proof_expires_at IS NOT NULL
            AND proof_fresh IS NOT NULL AND proof_admission_id IS NOT NULL
            AND length(proof_key_id) BETWEEN 1 AND 64 AND proof_key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(proof_wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(proof_number_nonce) = 12
            AND pg_catalog.octet_length(proof_number_cipher) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(proof_number_tag) = 16
            AND length(proof_aad_context) BETWEEN 8 AND 128 AND proof_aad_context ~ '[^[:space:]]'
            AND proof_issued_at < proof_expires_at
            AND proof_fresh = (proof_issued_at <= received_at AND received_at <= proof_expires_at AND proof_issued_at < proof_expires_at))),
    -- 3VL-safe sender_link check + строгое соответствие proof_method <-> sender_link_kind (без UNKNOWN).
    CONSTRAINT channel_inbox_sender_link_check CHECK (
        (sender_link_kind IS NULL
            AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL
            AND sender_link_user_id IS NULL)
     OR (sender_link_kind IS NOT NULL AND (
            (sender_link_kind = 'TG_USER_ID_MATCH'
                AND sender_link_contact_user_id IS NOT NULL AND sender_link_contact_user_id ~ '[^[:space:]]'
                AND sender_link_from_id IS NOT NULL AND sender_link_from_id ~ '[^[:space:]]'
                AND sender_link_user_id IS NULL)
         OR (sender_link_kind = 'MAX_MINIAPP_HMAC'
                AND sender_link_user_id IS NOT NULL AND sender_link_user_id ~ '[^[:space:]]'
                AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL)
         OR (sender_link_kind IN ('MAX_BOT_HMAC','SYNTHETIC')
                AND sender_link_contact_user_id IS NULL AND sender_link_from_id IS NULL
                AND sender_link_user_id IS NULL)
     ))),
    CONSTRAINT channel_inbox_proof_sender_pair_check CHECK (
        (proof_method IS NULL AND sender_link_kind IS NULL)
     OR (proof_method IS NOT NULL AND sender_link_kind IS NOT NULL AND (
            (proof_method = 'TG_CONTACT_REQUEST'  AND sender_link_kind = 'TG_USER_ID_MATCH')
         OR (proof_method = 'MAX_BOT_CONTACT'     AND sender_link_kind = 'MAX_BOT_HMAC')
         OR (proof_method = 'MAX_MINIAPP_CONTACT' AND sender_link_kind = 'MAX_MINIAPP_HMAC')
         OR (proof_method = 'SYNTHETIC_TEST'      AND sender_link_kind = 'SYNTHETIC')
     ))),
    -- 3VL-safe: либо все поля текста заполнены, либо все NULL.
    CONSTRAINT channel_inbox_text_check CHECK (
        (text_key_id IS NULL AND text_wrapped_dek IS NULL AND text_nonce IS NULL
            AND text_cipher IS NULL AND text_tag IS NULL AND text_aad_context IS NULL)
     OR (text_key_id IS NOT NULL AND text_wrapped_dek IS NOT NULL AND text_nonce IS NOT NULL
            AND text_cipher IS NOT NULL AND text_tag IS NOT NULL AND text_aad_context IS NOT NULL
            AND length(text_key_id) BETWEEN 1 AND 64 AND text_key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(text_wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(text_nonce) = 12
            AND pg_catalog.octet_length(text_cipher) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(text_tag) = 16
            AND length(text_aad_context) BETWEEN 8 AND 128 AND text_aad_context ~ '[^[:space:]]')),
    CONSTRAINT channel_inbox_scrub_consistency_check CHECK (
        (pii_scrubbed_at IS NULL) OR (proof_method IS NULL AND sender_link_kind IS NULL AND text_key_id IS NULL)),
    -- D106: при переходе в PROCESSED/IGNORED все поля доказательства и текста обязаны быть NULL.
    CONSTRAINT channel_inbox_terminal_scrub_check CHECK (
        state NOT IN ('PROCESSED','IGNORED')
        OR (proof_method IS NULL AND text_key_id IS NULL AND pii_scrubbed_at IS NOT NULL))
);

CREATE UNIQUE INDEX channel_inbox_dedupe_key
    ON foundation.channel_inbox(connection_id, dedupe_key);
CREATE INDEX channel_inbox_pending_idx
    ON foundation.channel_inbox(connection_id, received_at) WHERE state = 'RECEIVED';
CREATE INDEX channel_inbox_retention_pii_idx
    ON foundation.channel_inbox(received_at)
    WHERE pii_scrubbed_at IS NULL;
CREATE INDEX channel_inbox_retention_delete_idx
    ON foundation.channel_inbox(received_at);

CREATE FUNCTION foundation.channel_inbox_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF (OLD.pii_scrubbed_at IS NULL
            AND NOT (OLD.proof_method IS NULL AND OLD.sender_link_kind IS NULL AND OLD.text_key_id IS NULL))
           OR OLD.received_at > pg_catalog.clock_timestamp() - interval '30 days' THEN
            RAISE EXCEPTION 'channel_inbox premature or unscrubbed delete forbidden' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;
    IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') AND NEW.proof_admission_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proof_admission_records r
             WHERE r.id = NEW.proof_admission_id
               AND r.connection_id = NEW.connection_id
               AND r.external_event_id = NEW.external_event_id
        ) THEN
            RAISE EXCEPTION 'channel_inbox proof_admission_id ownership mismatch' USING ERRCODE = '23514';
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.environment IS DISTINCT FROM OLD.environment OR NEW.subject IS DISTINCT FROM OLD.subject
            OR NEW.chat_address IS DISTINCT FROM OLD.chat_address
            OR NEW.external_event_id IS DISTINCT FROM OLD.external_event_id
            OR NEW.event_kind IS DISTINCT FROM OLD.event_kind OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
            OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
            OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
            RAISE EXCEPTION 'channel_inbox immutable identity/dedupe fields' USING ERRCODE = '23514';
        END IF;
        IF OLD.state IN ('PROCESSED','IGNORED') AND NEW.state IS DISTINCT FROM OLD.state THEN
            RAISE EXCEPTION 'channel_inbox terminal state is immutable' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_inbox_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_inbox
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_inbox_guard();
CREATE TRIGGER channel_inbox_reject_truncate BEFORE TRUNCATE ON foundation.channel_inbox
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- D106/D13: затирание застрявших ПД (<= 7 сут), удаление метаданных дедупликации (30 сут)
-- и bounded cleanup истёкших токенов/черновиков конструктора А2.
CREATE FUNCTION foundation.channel_inbox_purge_retention(
    p_now timestamptz DEFAULT pg_catalog.clock_timestamp(),
    p_pii_ttl interval DEFAULT interval '7 days',
    p_dedupe_ttl interval DEFAULT interval '30 days'
) RETURNS TABLE(scrubbed_count bigint, deleted_count bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_clock    timestamptz := pg_catalog.clock_timestamp();
    v_cutoff   timestamptz;
    v_scrubbed bigint := 0;
    v_deleted  bigint := 0;
BEGIN
    IF p_now IS NULL OR p_pii_ttl IS NULL OR p_dedupe_ttl IS NULL
       OR p_pii_ttl < interval '7 days' OR p_pii_ttl > interval '30 days'
       OR p_dedupe_ttl < interval '30 days' OR p_dedupe_ttl > interval '365 days'
       OR p_now > v_clock + interval '1 minute' THEN
        RAISE EXCEPTION 'Invalid retention parameters' USING ERRCODE = '22023';
    END IF;

    -- Защита от 23514 в channel_inbox_guard при допуске +1 мин для p_now.
    v_cutoff := LEAST(p_now, v_clock);

    -- Затирание ПД и фиксация pii_scrubbed_at (включая non-PII RECEIVED/FAILED строки) батчами по 500 строк.
    UPDATE foundation.channel_inbox
       SET proof_method = NULL, proof_key_id = NULL, proof_wrapped_dek = NULL,
           proof_number_nonce = NULL, proof_number_cipher = NULL, proof_number_tag = NULL,
           proof_aad_context = NULL, proof_issued_at = NULL, proof_expires_at = NULL,
           proof_fresh = NULL, proof_admission_id = NULL,
           sender_link_kind = NULL, sender_link_contact_user_id = NULL,
           sender_link_from_id = NULL, sender_link_user_id = NULL,
           text_key_id = NULL, text_wrapped_dek = NULL, text_nonce = NULL,
           text_cipher = NULL, text_tag = NULL, text_aad_context = NULL,
           pii_scrubbed_at = v_cutoff
     WHERE id IN (
         SELECT id FROM foundation.channel_inbox
          WHERE pii_scrubbed_at IS NULL
            AND received_at <= v_cutoff - p_pii_ttl
          ORDER BY received_at ASC
          LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS v_scrubbed = ROW_COUNT;

    DELETE FROM foundation.channel_inbox
     WHERE id IN (
         SELECT id FROM foundation.channel_inbox
          WHERE received_at <= v_cutoff - p_dedupe_ttl
            AND (pii_scrubbed_at IS NOT NULL
                 OR (proof_method IS NULL AND sender_link_kind IS NULL AND text_key_id IS NULL))
          ORDER BY received_at ASC
          LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    -- Bounded cleanup истёкших UI-токенов и просроченных/закрытых состояний конструктора А2.
    DELETE FROM foundation.channel_ui_actions
     WHERE token IN (
         SELECT token FROM foundation.channel_ui_actions
          WHERE expires_at <= v_cutoff - interval '1 day'
          ORDER BY expires_at ASC LIMIT 500
          FOR UPDATE SKIP LOCKED
     );
    DELETE FROM foundation.channel_intake_builder_states
     WHERE id IN (
         SELECT id FROM foundation.channel_intake_builder_states
          WHERE expires_at <= v_cutoff
             OR (submitted_at IS NOT NULL AND submitted_at <= v_cutoff - interval '7 days')
          ORDER BY updated_at ASC LIMIT 500
          FOR UPDATE SKIP LOCKED
     );

    RETURN QUERY SELECT v_scrubbed, v_deleted;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Обратимые разрешения на сообщения (ALLOWED | DENIED).
--    ВАЖНО: блокировка бота пользователем НИКОГДА не меняет channel_endpoints.state = 'REVOKED'.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_permission_events (
    id               uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    endpoint_id      uuid NOT NULL,
    permission_state varchar(16) NOT NULL,
    source_kind      varchar(24) NOT NULL,
    source_epoch     bigint NOT NULL,
    occurred_at      timestamptz NOT NULL,
    inbox_id         uuid,
    recorded_at      timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_perm_events_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_perm_events_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- inbox_id — nullable correlation uuid без FK ON DELETE RESTRICT, чтобы не блокировать retention channel_inbox.
    CONSTRAINT channel_perm_events_composite_key UNIQUE (
        id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at),
    CONSTRAINT channel_perm_events_state_check CHECK (permission_state IN ('ALLOWED','DENIED')),
    CONSTRAINT channel_perm_events_source_check CHECK (
        source_kind IN ('WEBHOOK_ALLOW','WEBHOOK_DENY','SEND_BLOCKED_403','LIVE_PROBE')),
    CONSTRAINT channel_perm_events_epoch_check CHECK (source_epoch >= 0)
);
CREATE INDEX channel_perm_events_endpoint_idx
    ON foundation.channel_permission_events(endpoint_id, source_epoch DESC, occurred_at DESC);

CREATE FUNCTION foundation.channel_permission_events_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_permission_events endpoint/connection mismatch' USING ERRCODE = '23514';
        END IF;
        IF NEW.inbox_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM foundation.channel_inbox i
             WHERE i.id = NEW.inbox_id AND i.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_permission_events inbox_id/connection mismatch' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'channel_permission_events is append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER channel_permission_events_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_permission_events
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_permission_events_guard();
CREATE TRIGGER channel_permission_events_immutable
    BEFORE TRUNCATE ON foundation.channel_permission_events
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

CREATE TABLE foundation.channel_endpoint_permissions (
    endpoint_id      uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    permission_state varchar(16) NOT NULL,
    source_epoch     bigint NOT NULL,
    occurred_at      timestamptz NOT NULL,
    row_version      bigint NOT NULL DEFAULT 1,
    last_event_id    uuid NOT NULL,
    updated_at       timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_ep_perm_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_event_fkey FOREIGN KEY (
        last_event_id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at)
        REFERENCES foundation.channel_permission_events(
            id, endpoint_id, connection_id, permission_state, source_epoch, occurred_at)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ep_perm_state_check CHECK (permission_state IN ('ALLOWED','DENIED')),
    CONSTRAINT channel_ep_perm_epoch_check CHECK (source_epoch >= 0),
    CONSTRAINT channel_ep_perm_version_check CHECK (row_version >= 1)
);

CREATE FUNCTION foundation.channel_endpoint_permissions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'channel_endpoint_permissions cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_endpoints ce
             WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
        ) THEN
            RAISE EXCEPTION 'channel_endpoint_permissions endpoint/connection mismatch' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.endpoint_id IS DISTINCT FROM OLD.endpoint_id
            OR NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
            RAISE EXCEPTION 'channel_endpoint_permissions identity is immutable' USING ERRCODE = '23514';
        END IF;
        -- Строгая монотонность (source_epoch, occurred_at): дубликат или более старое событие отклоняются.
        IF (NEW.source_epoch, NEW.occurred_at) <= (OLD.source_epoch, OLD.occurred_at) THEN
            RAISE EXCEPTION 'Stale or duplicate permission event rejected by monotonicity guard' USING ERRCODE = '23514';
        END IF;
        IF NEW.row_version <> OLD.row_version + 1 THEN
            RAISE EXCEPTION 'row_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_endpoint_permissions_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_endpoint_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_endpoint_permissions_guard();
CREATE TRIGGER channel_endpoint_permissions_reject_truncate BEFORE TRUNCATE ON foundation.channel_endpoint_permissions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 3. Single Living Card (D104): один живой пульт на (connection_id, chat_address).
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.p07_living_card_lock_key(p_connection_id uuid, p_chat_address text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
    SELECT pg_catalog.hashtextextended(p_connection_id::text || ':' || p_chat_address, 734316::bigint);
$$;

CREATE TABLE foundation.channel_living_cards (
    id                uuid PRIMARY KEY,
    connection_id     uuid NOT NULL,
    chat_address      varchar(160) NOT NULL,
    endpoint_id       uuid,
    platform_msg_id   varchar(160) NOT NULL,
    screen_kind       varchar(32) NOT NULL,
    state_version     bigint NOT NULL DEFAULT 1,
    editable_until    timestamptz,
    last_rendered_at  timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_living_cards_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_living_cards_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_living_cards_chat_key UNIQUE (connection_id, chat_address),
    CONSTRAINT channel_living_cards_chat_check CHECK (length(chat_address) BETWEEN 1 AND 160 AND chat_address ~ '[^[:space:]]'),
    CONSTRAINT channel_living_cards_msg_check CHECK (length(platform_msg_id) BETWEEN 1 AND 160 AND platform_msg_id ~ '[^[:space:]]'),
    CONSTRAINT channel_living_cards_screen_check CHECK (
        screen_kind IN ('MAIN_MENU','REQUEST_LIST','REQUEST_DETAIL','INTAKE_BUILDER',
                        'INQUIRY_FORM','NUMBER_PROMPT','MAINTENANCE_STUB',
                        'CROSS_CHANNEL_CONSENT','D105_NOTICE','HELP')),
    CONSTRAINT channel_living_cards_version_check CHECK (state_version >= 1)
);

CREATE FUNCTION foundation.channel_living_cards_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'channel_living_cards cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF NEW.endpoint_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM foundation.channel_endpoints ce
         WHERE ce.id = NEW.endpoint_id AND ce.connection_id = NEW.connection_id
    ) THEN
        RAISE EXCEPTION 'channel_living_cards endpoint/connection mismatch' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.chat_address IS DISTINCT FROM OLD.chat_address THEN
            RAISE EXCEPTION 'channel_living_cards identity is immutable' USING ERRCODE = '23514';
        END IF;
        IF NEW.state_version <> OLD.state_version + 1 THEN
            RAISE EXCEPTION 'channel_living_cards state_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_living_cards_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_living_cards
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_living_cards_guard();
CREATE TRIGGER channel_living_cards_reject_truncate BEFORE TRUNCATE ON foundation.channel_living_cards
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 4. Короткие opaque токены кнопок (<= 64 байт для Telegram callback_data).
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_ui_actions (
    token         varchar(64) PRIMARY KEY,
    connection_id uuid NOT NULL,
    subject       varchar(160) NOT NULL,
    action_kind   varchar(32) NOT NULL,
    target_ref    varchar(160) NOT NULL,
    single_use    boolean NOT NULL DEFAULT false,
    expires_at    timestamptz NOT NULL,
    consumed_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_ui_actions_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_ui_actions_token_check CHECK (token ~ '^[A-Za-z0-9_-]{16,64}$'),
    CONSTRAINT channel_ui_actions_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_kind_check CHECK (length(action_kind) BETWEEN 1 AND 32 AND action_kind ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_target_check CHECK (length(target_ref) BETWEEN 1 AND 160 AND target_ref ~ '[^[:space:]]'),
    CONSTRAINT channel_ui_actions_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT channel_ui_actions_consume_check CHECK (consumed_at IS NULL OR single_use = true)
);
CREATE INDEX channel_ui_actions_expiry_idx ON foundation.channel_ui_actions(expires_at);

CREATE FUNCTION foundation.channel_ui_actions_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.token IS DISTINCT FROM OLD.token OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.action_kind IS DISTINCT FROM OLD.action_kind
            OR NEW.target_ref IS DISTINCT FROM OLD.target_ref OR NEW.single_use IS DISTINCT FROM OLD.single_use
            OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
            RAISE EXCEPTION 'channel_ui_actions immutable fields' USING ERRCODE = '23514';
        END IF;
        IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
            RAISE EXCEPTION 'channel_ui_actions already consumed' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_ui_actions_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_ui_actions
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_ui_actions_guard();
CREATE TRIGGER channel_ui_actions_reject_truncate BEFORE TRUNCATE ON foundation.channel_ui_actions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- ---------------------------------------------------------------------------
-- 5. Состояние интерактивного конструктора А2 (D104), шифруется inline-AEAD под PAYLOAD_KEK,
--    связывается с 04c client_intake_draft.id, затирается при submit (или удаляется) <= 7 сут.
-- ---------------------------------------------------------------------------
CREATE TABLE foundation.channel_intake_builder_states (
    id               uuid PRIMARY KEY,
    connection_id    uuid NOT NULL,
    subject          varchar(160) NOT NULL,
    draft_id         uuid,
    step_code        varchar(32) NOT NULL,
    key_id           varchar(64),
    wrapped_dek      bytea,
    nonce            bytea,
    ciphertext       bytea,
    auth_tag         bytea,
    aad_context      varchar(128),
    state_version    bigint NOT NULL DEFAULT 1,
    expires_at       timestamptz NOT NULL,
    submitted_at     timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
    CONSTRAINT channel_builder_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_builder_draft_fkey FOREIGN KEY (draft_id)
        REFERENCES foundation.client_intake_draft(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_builder_subject_check CHECK (length(subject) BETWEEN 1 AND 160 AND subject ~ '[^[:space:]]'),
    CONSTRAINT channel_builder_step_check CHECK (length(step_code) BETWEEN 1 AND 32 AND step_code ~ '[^[:space:]]'),
    CONSTRAINT channel_builder_crypto_check CHECK (
        (key_id IS NULL AND wrapped_dek IS NULL AND nonce IS NULL
            AND ciphertext IS NULL AND auth_tag IS NULL AND aad_context IS NULL)
     OR (key_id IS NOT NULL AND wrapped_dek IS NOT NULL AND nonce IS NOT NULL
            AND ciphertext IS NOT NULL AND auth_tag IS NOT NULL AND aad_context IS NOT NULL
            AND length(key_id) BETWEEN 1 AND 64 AND key_id ~ '[^[:space:]]'
            AND pg_catalog.octet_length(wrapped_dek) BETWEEN 32 AND 128
            AND pg_catalog.octet_length(nonce) = 12
            AND pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 65536
            AND pg_catalog.octet_length(auth_tag) = 16
            AND length(aad_context) BETWEEN 8 AND 128 AND aad_context ~ '[^[:space:]]')),
    CONSTRAINT channel_builder_scrub_check CHECK ((submitted_at IS NOT NULL) = (key_id IS NULL)),
    CONSTRAINT channel_builder_version_check CHECK (state_version >= 1)
);
CREATE UNIQUE INDEX channel_builder_actor_key
    ON foundation.channel_intake_builder_states(connection_id, subject)
    WHERE submitted_at IS NULL;

CREATE FUNCTION foundation.channel_intake_builder_states_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
            OR NEW.subject IS DISTINCT FROM OLD.subject THEN
            RAISE EXCEPTION 'channel_intake_builder_states identity is immutable' USING ERRCODE = '23514';
        END IF;
        IF NEW.state_version <> OLD.state_version + 1 THEN
            RAISE EXCEPTION 'channel_intake_builder_states state_version must increment by 1' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_intake_builder_states_guard BEFORE INSERT OR UPDATE OR DELETE ON foundation.channel_intake_builder_states
    FOR EACH ROW EXECUTE FUNCTION foundation.channel_intake_builder_states_guard();
CREATE TRIGGER channel_intake_builder_states_reject_truncate BEFORE TRUNCATE ON foundation.channel_intake_builder_states
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change();

-- Немедленная очистка или удаление активного черновика А2 при cancel/submit без табличного GRANT DELETE
-- (scrubbed-строки не переиспользуются и хранятся до retention-удаления; новый черновик А2 допустим по partial unique index).
CREATE FUNCTION foundation.channel_intake_builder_scrub_or_delete(
    p_connection_id uuid,
    p_subject varchar(160),
    p_expected_version bigint,
    p_mode varchar(16) DEFAULT 'SCRUB'
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    v_count bigint := 0;
BEGIN
    IF p_mode = 'DELETE' THEN
        DELETE FROM foundation.channel_intake_builder_states
         WHERE connection_id = p_connection_id
           AND subject = p_subject
           AND state_version = p_expected_version
           AND submitted_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        RETURN v_count = 1;
    ELSIF p_mode = 'SCRUB' THEN
        UPDATE foundation.channel_intake_builder_states
           SET key_id = NULL, wrapped_dek = NULL, nonce = NULL,
               ciphertext = NULL, auth_tag = NULL, aad_context = NULL,
               submitted_at = pg_catalog.clock_timestamp(),
               state_version = state_version + 1,
               updated_at = pg_catalog.clock_timestamp()
         WHERE connection_id = p_connection_id
           AND subject = p_subject
           AND state_version = p_expected_version
           AND submitted_at IS NULL;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        RETURN v_count = 1;
    ELSE
        RAISE EXCEPTION 'Invalid builder cleanup mode: %', p_mode USING ERRCODE = '22023';
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Строгие поколоночные ACL для fixlevelup_runtime (нулевой GRANT DELETE на таблицах,
--    включая проверку MAINTAIN на всех 6 таблицах).
-- ---------------------------------------------------------------------------
REVOKE ALL ON
    foundation.channel_inbox,
    foundation.channel_permission_events,
    foundation.channel_endpoint_permissions,
    foundation.channel_living_cards,
    foundation.channel_ui_actions,
    foundation.channel_intake_builder_states
FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (
    id, connection_id, environment, subject, chat_address, external_event_id, event_kind,
    dedupe_key, payload_sha256, received_at, state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
), INSERT (
    id, connection_id, environment, subject, chat_address, external_event_id, event_kind,
    dedupe_key, payload_sha256, received_at, state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
), UPDATE (
    state, processed_at, pii_scrubbed_at,
    proof_method, proof_key_id, proof_wrapped_dek, proof_number_nonce, proof_number_cipher,
    proof_number_tag, proof_aad_context, proof_issued_at, proof_expires_at, proof_fresh,
    proof_admission_id, sender_link_kind, sender_link_contact_user_id, sender_link_from_id,
    sender_link_user_id, text_key_id, text_wrapped_dek, text_nonce, text_cipher, text_tag,
    text_aad_context
) ON foundation.channel_inbox TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, endpoint_id, permission_state, source_kind, source_epoch, occurred_at, inbox_id, recorded_at),
      INSERT (id, connection_id, endpoint_id, permission_state, source_kind, source_epoch, occurred_at, inbox_id, recorded_at)
    ON foundation.channel_permission_events TO fixlevelup_runtime;

GRANT SELECT (endpoint_id, connection_id, permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at),
      INSERT (endpoint_id, connection_id, permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at),
      UPDATE (permission_state, source_epoch, occurred_at, row_version, last_event_id, updated_at)
    ON foundation.channel_endpoint_permissions TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at),
      INSERT (id, connection_id, chat_address, endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at),
      UPDATE (endpoint_id, platform_msg_id, screen_kind, state_version, editable_until, last_rendered_at)
    ON foundation.channel_living_cards TO fixlevelup_runtime;

GRANT SELECT (token, connection_id, subject, action_kind, target_ref, single_use, expires_at, consumed_at, created_at),
      INSERT (token, connection_id, subject, action_kind, target_ref, single_use, expires_at, consumed_at, created_at),
      UPDATE (consumed_at)
    ON foundation.channel_ui_actions TO fixlevelup_runtime;

GRANT SELECT (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at),
      INSERT (id, connection_id, subject, draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at),
      UPDATE (draft_id, step_code, key_id, wrapped_dek, nonce, ciphertext, auth_tag, aad_context, state_version, expires_at, submitted_at, updated_at)
    ON foundation.channel_intake_builder_states TO fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_inbox_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_permission_events_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_endpoint_permissions_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_living_cards_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_ui_actions_guard() FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_intake_builder_states_guard() FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.channel_inbox_purge_retention(timestamptz, interval, interval) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_inbox_purge_retention(timestamptz, interval, interval) TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.p07_living_card_lock_key(uuid, text) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_living_card_lock_key(uuid, text) TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_intake_builder_scrub_or_delete(uuid, varchar, bigint, varchar) FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.channel_intake_builder_scrub_or_delete(uuid, varchar, bigint, varchar) TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 7. Аддитивная эволюция foundation.channel_binding_consent_changes (MAX action = 'DECLINED').
--    Переиспользуется существующая функция 032 foundation.p07_endpoint_lock_key(uuid, text).
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.channel_binding_consent_changes
    ADD COLUMN action varchar(16);

ALTER TABLE foundation.channel_binding_consent_changes
    DISABLE TRIGGER channel_binding_consent_changes_immutable;

UPDATE foundation.channel_binding_consent_changes cbcc
   SET action = cr.action
  FROM foundation.consent_records cr
 WHERE cr.id = cbcc.consent_id;

ALTER TABLE foundation.channel_binding_consent_changes
    ENABLE TRIGGER channel_binding_consent_changes_immutable;

ALTER TABLE foundation.channel_binding_consent_changes
    ALTER COLUMN action SET NOT NULL,
    ALTER COLUMN consent_id DROP NOT NULL,
    ADD CONSTRAINT channel_binding_consent_changes_action_check
        CHECK (action IN ('GIVEN', 'REVOKED', 'DECLINED')),
    ADD CONSTRAINT channel_binding_consent_changes_consent_pair_check
        CHECK ((action = 'DECLINED' AND consent_id IS NULL)
            OR (action IN ('GIVEN', 'REVOKED') AND consent_id IS NOT NULL));

GRANT SELECT (action), INSERT (action)
    ON foundation.channel_binding_consent_changes TO fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 8. Обновление foundation.request_effect_guard() для ISOLATED-цепочки B1 -> B2
--    (MAX action = 'DECLINED' / forceLocalOnly): расширяет три ISOLATED-ветки
--    035:1044-1050 (CreateRepair), 035:1174-1177 (CompleteChannelLink) и
--    035:1253-1256 (BindPhoneRequestEndpoint), чтобы decision.isolated_binding_id
--    допускал как o.binding_id напрямую, так и ACTIVE преемника o.binding_id,
--    связанного с decision.isolated_binding_id через channel_binding_consent_changes.
-- ---------------------------------------------------------------------------
CREATE FUNCTION foundation.p07_is_isolated_binding_lineage(
    p_root_binding uuid,
    p_current_binding uuid,
    p_endpoint uuid,
    p_identity uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
    WITH RECURSIVE binding_chain(binding_id, depth) AS (
        SELECT p_current_binding, 0
        UNION ALL
        SELECT cbcc.old_binding_id, bc.depth + 1
          FROM foundation.channel_binding_consent_changes cbcc
          JOIN binding_chain bc ON bc.binding_id = cbcc.new_binding_id
          JOIN foundation.endpoint_bindings prev
            ON prev.id = cbcc.old_binding_id
           AND prev.endpoint_id = cbcc.endpoint_id
           AND prev.identity_id = cbcc.identity_id
           AND prev.state = 'REVOKED'
           AND prev.revoke_reason = 'CONSENT_CHANGED'
         WHERE bc.depth < 32
           AND cbcc.endpoint_id = p_endpoint
           AND cbcc.identity_id = p_identity
    )
    SELECT EXISTS (
        SELECT 1
          FROM binding_chain bc
         WHERE bc.binding_id = p_root_binding
    );
$$;
REVOKE ALL ON FUNCTION foundation.p07_is_isolated_binding_lineage(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION foundation.p07_is_isolated_binding_lineage(uuid, uuid, uuid, uuid) TO fixlevelup_runtime;

DO $$
DECLARE
    v_def text;
    v_matches integer;
BEGIN
    v_def := pg_catalog.pg_get_functiondef('foundation.request_effect_guard()'::regprocedure);
    v_matches := pg_catalog.regexp_count(
        v_def,
        '\m(decision|d)\.isolated_binding_id\s*=\s*o\.binding_id'
    );
    IF v_matches IS DISTINCT FROM 3 THEN
        RAISE EXCEPTION 'Expected 3 isolated_binding_id checks in request_effect_guard, got %', v_matches;
    END IF;
    v_def := pg_catalog.regexp_replace(
        v_def,
        '\m(decision|d)\.isolated_binding_id\s*=\s*o\.binding_id',
        'foundation.p07_is_isolated_binding_lineage(\1.isolated_binding_id, o.binding_id, o.endpoint_id, o.identity_id)',
        'g'
    );
    EXECUTE v_def;
END $$;
REVOKE ALL ON FUNCTION foundation.request_effect_guard() FROM PUBLIC, fixlevelup_runtime;

-- ---------------------------------------------------------------------------
-- 9. Аддитивная эволюция каталога оценочных диапазонов и политики цен города
--    под 3-шаговый конструктор А2 и расчёт вилки / плашки ЭКСПРЕСС (D114).
--    Таблицы P04 не входят в S0..S3 (отпечатки S0..S3 не меняются); обновляются
--    пины P07_CATALOG_PIN (legacy-readiness.ts) и P07_PINS (p07-profile-catalog.ts).
-- ---------------------------------------------------------------------------
ALTER TABLE foundation.public_price_estimate_series
    ADD COLUMN fault_id uuid,
    ADD COLUMN fault_kind varchar(16) NOT NULL DEFAULT 'FAULT',
    ADD CONSTRAINT public_price_estimate_series_fault_kind_check
        CHECK (fault_kind = 'FAULT'),
    ADD CONSTRAINT public_price_estimate_series_fault_fkey
        FOREIGN KEY (fault_id, fault_kind, category_id)
        REFERENCES foundation.catalog_directory_entries(id, kind, category_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE UNIQUE INDEX public_price_estimate_series_city_fault_active_key
    ON foundation.public_price_estimate_series(city_id, fault_id)
    WHERE fault_id IS NOT NULL AND archived_at IS NULL;

ALTER TABLE foundation.pricing_policy_versions
    ADD COLUMN express_threshold_minutes integer NOT NULL DEFAULT 120,
    ADD CONSTRAINT pricing_policy_versions_express_threshold_check
        CHECK (express_threshold_minutes BETWEEN 15 AND 1440);

CREATE OR REPLACE FUNCTION foundation.pricing_guard_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.row_version IS DISTINCT FROM 1 OR NEW.archived_at IS NOT NULL THEN
            RAISE EXCEPTION 'Pricing identity starts unarchived at row version 1'
                USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
        END IF;
        IF TG_TABLE_NAME = 'public_price_estimate_series' THEN
            IF EXISTS (SELECT FROM foundation.catalog_directory_entries
                WHERE (id,kind) = (NEW.category_id,NEW.category_kind)
                    AND (archived_at IS NOT NULL OR current_version_id IS NULL)) THEN
                RAISE EXCEPTION 'Estimate identity requires a live published category'
                    USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_category_basis_guard';
            END IF;
            IF NEW.fault_id IS NOT NULL AND EXISTS (SELECT FROM foundation.catalog_directory_entries
                WHERE (id,kind,category_id) = (NEW.fault_id,NEW.fault_kind,NEW.category_id)
                    AND (archived_at IS NOT NULL OR current_version_id IS NULL)) THEN
                RAISE EXCEPTION 'Estimate identity requires a live published fault of the same category'
                    USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_fault_basis_guard';
            END IF;
        END IF;
        RETURN NEW;
    END IF;

    IF OLD.archived_at IS NOT NULL OR ROW(NEW.id,NEW.code) IS DISTINCT FROM ROW(OLD.id,OLD.code) THEN
        RAISE EXCEPTION 'Archived pricing identities and stable fields cannot change'
            USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
    END IF;
    IF TG_TABLE_NAME = 'price_rules' THEN
        IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.archived_at IS NULL THEN
            RAISE EXCEPTION 'Only terminal archive is allowed for a price rule'
                USING ERRCODE = '23514', CONSTRAINT = 'price_rules_identity_guard';
        END IF;
    ELSIF ROW(NEW.city_id,NEW.category_id,NEW.category_kind,NEW.fault_id,NEW.fault_kind)
        IS DISTINCT FROM ROW(OLD.city_id,OLD.category_id,OLD.category_kind,OLD.fault_id,OLD.fault_kind) THEN
        RAISE EXCEPTION 'Estimate city, category and fault are immutable'
            USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimate_series_identity_guard';
    END IF;

    IF NEW.archived_at IS NOT NULL THEN
        IF NEW.row_version IS DISTINCT FROM OLD.row_version THEN
            RAISE EXCEPTION 'Archive advances the pricing identity row version automatically'
                USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
        END IF;
        NEW.row_version := OLD.row_version + 1;
    ELSIF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'Only a single row version advance is allowed'
            USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_identity_guard';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION foundation.pricing_guard_publish_basis() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM foundation.service_cities
        WHERE id = NEW.city_id AND current_version_id = NEW.city_version_id FOR SHARE) THEN
        RAISE EXCEPTION 'Pricing publication requires the current city version'
            USING ERRCODE = '23503', CONSTRAINT = TG_TABLE_NAME || '_city_basis_guard';
    END IF;
    IF TG_TABLE_NAME = 'price_rule_versions' THEN
        IF EXISTS (SELECT FROM foundation.price_rules WHERE id = NEW.rule_id AND archived_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Archived rules cannot publish a new version'
                USING ERRCODE = '23514', CONSTRAINT = 'price_rule_versions_rule_basis_guard';
        END IF;
    ELSIF TG_TABLE_NAME = 'public_price_estimates' THEN
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series
            WHERE (id,city_id) = (NEW.series_id,NEW.city_id) AND archived_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Archived estimate series cannot publish a new version'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_series_basis_guard';
        END IF;
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series s
            JOIN foundation.catalog_directory_entries c ON (c.id,c.kind) = (s.category_id,s.category_kind)
            WHERE (s.id,s.city_id) = (NEW.series_id,NEW.city_id)
                AND (c.archived_at IS NOT NULL OR c.current_version_id IS NULL)) THEN
            RAISE EXCEPTION 'Estimate publication requires a live published category'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_category_basis_guard';
        END IF;
        IF EXISTS (SELECT FROM foundation.public_price_estimate_series s
            JOIN foundation.catalog_directory_entries f ON (f.id,f.kind,f.category_id) = (s.fault_id,s.fault_kind,s.category_id)
            WHERE (s.id,s.city_id) = (NEW.series_id,NEW.city_id)
                AND s.fault_id IS NOT NULL
                AND (f.archived_at IS NOT NULL OR f.current_version_id IS NULL)) THEN
            RAISE EXCEPTION 'Estimate publication requires a live published fault'
                USING ERRCODE = '23514', CONSTRAINT = 'public_price_estimates_fault_basis_guard';
        END IF;
    END IF;
    RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION foundation.pricing_guard_identity(), foundation.pricing_guard_publish_basis()
    FROM PUBLIC, fixlevelup_runtime;

-- Табличный SELECT на таблицах P04 уже выдан fixlevelup_runtime в миграции 020; выдаём только поколоночный INSERT.
GRANT INSERT (fault_id)
    ON foundation.public_price_estimate_series TO fixlevelup_runtime;
GRANT INSERT (express_threshold_minutes)
    ON foundation.pricing_policy_versions TO fixlevelup_runtime;

DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'channel_inbox',
        'channel_permission_events',
        'channel_endpoint_permissions',
        'channel_living_cards',
        'channel_ui_actions',
        'channel_intake_builder_states'
    ] LOOP
        IF pg_catalog.has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
```

**Чек-лист обновления каталога профиля, схемы Prisma, доменных дельт и CI в срезе `P07-ADAPTER-CORE` (`D108`, миграция `044`):**
1. [prisma/schema.prisma](../prisma/schema.prisma) (`db:generate`), [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts) и [legacy-readiness.ts:18](../apps/api/src/infrastructure/database/legacy-readiness.ts#L18): синхронизировать модели и поля `044` в `prisma/schema.prisma` и выполнить `db:generate`; обновить `P07_HEAD`, `P07_POST_04_TABLES` (входит в `P07_TABLES`, +6 таблиц `044`), `P07_POST_04_FUNCTIONS` (входит в `P07_FUNCTIONS`, +`channel_inbox_guard`, `channel_inbox_purge_retention`, `channel_permission_events_guard`, `channel_endpoint_permissions_guard`, `p07_living_card_lock_key`, `channel_living_cards_guard`, `channel_ui_actions_guard`, `channel_intake_builder_states_guard`, `channel_intake_builder_scrub_or_delete`, `p07_is_isolated_binding_lineage`; `p07_endpoint_lock_key` уже присутствует из `032`), `P07_MIGRATIONS`, `P07_HISTORY_MANIFEST_DIGEST`, `P07_PINS` / `P07_PROFILE_PINS` (`'channel_binding_consent_changes'` уже присутствует в `P07_TABLES` на `:39`, а `request_effect_guard()` входит в `P07_P05_DELTA.coreFunctions` на `p07-profile-catalog.ts:187, 203`), а также пересчитать `P07_CATALOG_PIN` в [legacy-readiness.ts:18](../apps/api/src/infrastructure/database/legacy-readiness.ts#L18) (покрывающий `public_price_estimate_series`, `public_price_estimates`, `pricing_policy_versions`, `pricing_guard_identity()` и `pricing_guard_publish_basis()` по `D114`, при неизменных отпечатках `S0–S3`).
2. [auth-db-fixture.ts](../apps/api/tests/auth-db-fixture.ts): добавить `'20261208000100_p07_channel_adapter_runtime'` (после `'20261207000100_p07_cloud_event_witness'` из `P07-STORE`) в `expectedP07Steps`, а также обновить тест-пины в [p07-profile-db.test.ts:73,206-216](../apps/api/tests/p07-profile-db.test.ts#L73), [p07-upgrade-db.test.ts:261-272](../apps/api/tests/p07-upgrade-db.test.ts#L261) и [p07-06-migrations-db.test.ts:271,305-310](../apps/api/tests/p07-06-migrations-db.test.ts#L271) (`P07_HEAD` и `continueChain()`).
3. [number-change.ts](../apps/api/src/requests/identity/number-change.ts), [continuation.ts](../apps/api/src/requests/identity/continuation.ts), [identity/api.ts](../apps/api/src/requests/identity/api.ts), [number-prompts.ts](../apps/api/src/notifications/number-prompts.ts), [channel-link.ts](../apps/api/src/requests/intake/channel-link.ts) и [preliminary.ts](../apps/api/src/requests/intake/preliminary.ts): реализовать в `P07-ADAPTER-CORE` полную доменную дельту (`§1.4`) — поддержку `'GIVEN' | 'REVOKED' | 'DECLINED'` (при `'DECLINED'` с `consent_id = NULL` пропускаются `crossChannelDocument` и `assertScopeResolved('CONSENT')`, а в `foundation.identity_command_results.result_id` записывается `changeRow.id` из `channel_binding_consent_changes` либо `binding.id` при идемпотентном `LOCAL_ONLY` no-op с поддержкой command replay), inline `WITH RECURSIVE` по `foundation.channel_binding_consent_changes` во всех 6 TS-запросах `isolated_binding_id` (без вызова `044` SQL-функции из TS для зелёных pre-`044` тестов `stopBefore: 037 / 040`), проверку первичного `CROSS_CHANNEL_CONSENT` на `binding.version === 1 && binding.mode === 'CONSENT_REQUIRED'` до `openClientIntakeDraft` (активный допуск `validUntil > now`, совпадение `(connection_id, endpoint_id, payload_sha256, number_digest)` с активным `period`/`isolation`, отсутствие погашения в `number_action_proof_uses` и `channel_proof_consumptions` и `NOT EXISTS (... valid_to IS NOT NULL AND valid_to > $proof_issued_at)` с учётом более позднего штампа `period.valid_from = clock_timestamp()` в `continueHistory`), защиту от `Г3` для `provider === 'MAX'` (`deny('IDENTITY_CONFLICT')` в `replaceNumber` и возврат `{ promptId, state: 'DISMISSED', replaced: false, replayed: boolean, maxNewProfileHint: true }` в `confirmNumberPrompt`), а также single-token резолверы `resolveChannelLinkIdByToken(client, ring, token)` (`А1`) и `resolvePhoneLinkByToken(client, ring, token)` (`{ invitationId, ifMatch }` для `А3`) через `ringKeys(ring, 'IDEMPOTENCY_HMAC')` (`NOT_FOUND` при промахе).
4. **Конвейер P04 (`AC-P0-2`, `AC-P2-2`), `SafeLogger` и граница релизной сборки `R` (`AC-P0-1`, `CS-3`):**
   - расширить единый источник контрактов P04 [p04-openapi.mjs](../packages/p03-contracts/p04-openapi.mjs) → перегенерировать [generate-p04.mjs](../packages/p03-contracts/generate-p04.mjs) (`dist/p04.*`) + обновить [p04-verify.mjs](../packages/p03-contracts/p04-verify.mjs) и [p0404/mock.ts](../packages/browser-tooling/fixtures/p0404/mock.ts) (обратно-совместимые `faultId?: string | null`, `faultLabel?: string | null` на DTO оценок и `expressThresholdMinutes?: number` со значением по умолчанию `120` на DTO политики); добавить кэшируемую на пул проверку наличия колонок `044` (`information_schema.columns` / `pg_attribute`) в [pricing/repository/reads.ts](../apps/api/src/pricing/repository/reads.ts), [pricing/repository/mutations.ts](../apps/api/src/pricing/repository/mutations.ts) и [catalog-management/reads.ts](../apps/api/src/catalog-management/reads.ts) с fallback к `fault_id = NULL` и `express_threshold_minutes = 120` на базах `S0` (`001..021`) и `S3` (`001..024`); добавить городской маршрут **`GET /api/v1/pricing/cities/{cityId}/faults`** под `pricing.read` на `{cityId}` (активные `FAULT` `{ id, code, name, categoryId }`), зарегистрировав его в [p04-openapi.mjs](../packages/p03-contracts/p04-openapi.mjs), [p04-verify.mjs](../packages/p03-contracts/p04-verify.mjs), [crm/access/api.ts](../apps/web/app/crm/access/api.ts) и [p0404/mock.ts](../packages/browser-tooling/fixtures/p0404/mock.ts), и обновить `EstimateCreateForm` / `PolicyForm` в [city-forms.tsx](../apps/web/app/crm/access/p04/city-forms.tsx);
   - добавить 6 закрытых `channel_*` литералов (`'channel_webhook_rejected' | 'channel_inbox_accepted' | 'channel_inbox_failed' | 'channel_outbound_blocked' | 'channel_living_card_failed' | 'channel_file_download_failed'`) в `TechnicalEvent` ([safe-logger.ts:5-10](../apps/api/src/runtime/safe-logger.ts#L5-L10));
   - **не** открывать `src/channels/admin/` в `R` в `P07-ADAPTER-CORE`: сохранить `"src/channels"` целиком в [tsconfig.build.json](../apps/api/tsconfig.build.json) (`exclude`) и `'channels'` в [build-release.mjs](../apps/api/scripts/build-release.mjs) (`prohibited`) до `P07-MAX-LIVE` Mode B, оставив [p05-release-composition.test.ts:35,49,101,122,135,140,157](../apps/api/tests/p05-release-composition.test.ts#L35) на 100 % без изменений; при этом выполнить подготовительную развязку [channels/admin/ports.ts:3-4](../apps/api/src/channels/admin/ports.ts#L3-L4) и [channels/admin/connection-commands.ts:3](../apps/api/src/channels/admin/connection-commands.ts#L3) через вынесение общего `RequestFailure` в `R`-безопасный модуль (`packages/p03-contracts` или `apps/api/src/common/request-failure.ts`) с реэкспортом в [requests/intake/errors.ts](../apps/api/src/requests/intake/errors.ts) и `channels/admin` (сохраняя `error instanceof RequestFailure` в [requests/intake/http.ts:735](../apps/api/src/requests/intake/http.ts#L735), [requests/intake/service.ts:279](../apps/api/src/requests/intake/service.ts#L279) и [p07-06-request-offers.test.ts](../apps/api/tests/p07-06-request-offers.test.ts)) и через `DeferredNotificationWakeupPort`.
5. **Гейты `apps/miniapp` (`AC-P0-3`), инфраструктура и CI:** сохранить на `/` технический стенд P01 для [technical.spec.ts](../packages/browser-tooling/tests/technical.spec.ts) и [preview.test.ts](../apps/miniapp/tests/preview.test.ts), смонтировать шторки только на `/tg/files` и `/max/files` (`/max/request`), обновить [apps/miniapp/tests/foundation.test.tsx:36](../apps/miniapp/tests/foundation.test.tsx#L36) (сохранив запрет `@prisma/client`, `@nestjs/core`, секретов, `.map`, импортов `**/api/**` и заморозку `pnpm-lock.yaml`), а также синхронизировать `launch.mjs`, `inventory-check.mjs` и `.github/workflows/ci.yml` (`p06-results.mjs`).

**Канонический расчёт `source_epoch` для `channel_permission_events` (в миллисекундах, `bigint`):**
- Чтобы события от webhook (`WEBHOOK_ALLOW`/`WEBHOOK_DENY`) и исходящей доставки (`SEND_BLOCKED_403`) были сравнимы по одной шкале `(source_epoch, occurred_at)`, `source_epoch` всегда вычисляется в **миллисекундах** (`bigint`):
  - Для webhook-событий: платформенная временная метка события в миллисекундах (или `floor(extract(epoch from received_at) * 1000)::bigint` при отсутствии метки платформы).
  - Для `SEND_BLOCKED_403` / реактивной блокировки (строго возрастающая причинная последовательность): `GREATEST(COALESCE(current.source_epoch, 0) + 1, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)`, где `occurred_at = clock_timestamp()` транзакции фиксации `403`, что гарантирует строгое монотонное вытеснение более старого `WEBHOOK_ALLOW` и обратное восстановление при последующем `WEBHOOK_ALLOW`.
- **`(2b) p07_endpoint_lock_key(connectionId, subject)` и `ensureChannelEndpoint(connectionId, subject)`:** перед `ensureChannelEndpoint` и upsert в `channel_endpoint_permissions` адаптер берёт транзакционную блокировку `pg_advisory_xact_lock(foundation.p07_endpoint_lock_key(connectionId, subject))` (переиспользуется существующая функция из `032` с seed `734309` и разделителем `'|'`). При записи `channel_permission_events` до существования `endpoint_bindings` `ensureChannelEndpoint` создаёт/читает строку `foundation.channel_endpoints` (`INSERT ... ON CONFLICT (connection_id, subject) DO NOTHING` + `SELECT`), **не** создавая `endpoint_bindings`.

### 5.2. Подключение `channel_endpoint_permissions`, pre-`044` совместимость и `OutboxStore` `retryAfterMs`

1. **Совместимость с pre-`044` БД-тестами (`stopBefore: 037 / 040`):** во всех чтениях `foundation.channel_endpoint_permissions` в `ChannelLinkPorts.permits` и `notifications/{routing,settings,handler}.ts` проверяется наличие таблицы через `to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL` (кэшируемо на пул или inline в SQL); если таблица ещё не создана (на ступенях миграций до `044`), применяется pre-`044` поведение (`optIn = true`, право связи `'ALLOWED'`).
2. **`ChannelLinkPorts.permits`** ([channel-link.ts:328-331](../apps/api/src/requests/intake/channel-link.ts#L328)):
   - `platform`: `true`, только если `channel_connections.state = 'ACTIVE'` и `coalesce(ctl.maintenance, false) = false`.
   - `optIn`: при наличии таблицы `foundation.channel_endpoint_permissions` читает её по `endpointId`:
     - для TG/MAX: если `permission_state = 'DENIED'`, возвращает `false`; отсутствие строки трактуется как `true` (диалог инициирован клиентом);
     - для VK: `true` **только** при наличии строки с `permission_state = 'ALLOWED'`; при отсутствии строки или при `permission_state = 'DENIED'` возвращает `false`.
3. **`notifications/routing.ts`, `notifications/settings.ts`, `notifications/handler.ts` и `OutboxStore`** ([routing.ts:81-86,368-560](../apps/api/src/notifications/routing.ts#L81), [settings.ts:46-120](../apps/api/src/notifications/settings.ts#L46), [handler.ts:1605-1787,2087-2392](../apps/api/src/notifications/handler.ts#L1605), [outbox-store.ts](../apps/api/src/infrastructure/outbox/outbox-store.ts)):
   - В `PrimaryCommunicationRightResult` ([routing.ts:81-86](../apps/api/src/notifications/routing.ts#L81)) добавляется `'BLOCKED'`, а `checkPrimaryCommunicationRight` ([routing.ts:459-481](../apps/api/src/notifications/routing.ts#L459)) проверяет `permission_state` из `channel_endpoint_permissions`: при `'DENIED'` (или отсутствии `'ALLOWED'` для VK) возвращает `'BLOCKED'` (не трогая `channel_endpoints.state`).
   - В `selectPrimaryEndpoint`:
     - **Query 1** (прямой `origin.endpointId` в [routing.ts:368-397](../apps/api/src/notifications/routing.ts#L368)) **обязан возвращать endpoint** с присоединённым `permission_state` (`LEFT JOIN foundation.channel_endpoint_permissions`), чтобы `checkPrimaryCommunicationRight` ([routing.ts:459](../apps/api/src/notifications/routing.ts#L459)) вернул `'BLOCKED'`, а `handler.ts` зафиксировал `FAILED`/`BLOCKED` и запустил reserve failover;
     - **Query 2** (fallback в [routing.ts:399-454](../apps/api/src/notifications/routing.ts#L399)), оба списка `listMessengersWithCommunicationRight` — в [routing.ts:487-560](../apps/api/src/notifications/routing.ts#L487-L560) и в [settings.ts:46-120](../apps/api/src/notifications/settings.ts#L46-L120) — а также `selectReserveCandidate` ([routing.ts:565-612](../apps/api/src/notifications/routing.ts#L565-L612)) и `selectGroupCopyRecipients` ([routing.ts:695-816](../apps/api/src/notifications/routing.ts#L695-L816)) фильтруют по каналу: для `TG`/`MAX` — `NOT EXISTS (SELECT 1 FROM foundation.channel_endpoint_permissions cep WHERE cep.endpoint_id = ce.id AND cep.permission_state = 'DENIED')` (или `COALESCE(cep.permission_state, 'ALLOWED') <> 'DENIED'`), для `VK` — `EXISTS (SELECT 1 FROM foundation.channel_endpoint_permissions cep WHERE cep.endpoint_id = ce.id AND cep.permission_state = 'ALLOWED')`.
   - В `handleInquiryReplyPhaseA` ([handler.ts:1605-1787](../apps/api/src/notifications/handler.ts#L1605-L1787)) и `handleMembershipNoticePhaseA` ([handler.ts:2087-2392](../apps/api/src/notifications/handler.ts#L2087-L2392)) вместо фильтрации в `WHERE` (которая молча отбрасывала бы уведомления) добавляются явные `PRECHECK`-ветки `'BLOCKED'` (включая проверку `permission_state = 'ALLOWED'` для `VK`).
   - **Проброс `retryAfterMs` (`429 retry_after`):** `notifications/handler.ts` передаёт `sendResult.retryAfterMs` в `OutboxStore` (`RETRY_SQL` в [outbox-store.ts](../apps/api/src/infrastructure/outbox/outbox-store.ts)), вычисляя задержку повтора как `Math.max(defaultBackoffMs, Math.min(retryAfterMs ?? 0, 300_000))`.
4. **`channel_living_cards` блокировка и UI-токены:**
   - Обновление карточки на `(connection_id, chat_address)` берёт транзакционную блокировку по единому ключу `foundation.p07_living_card_lock_key(connection_id, chat_address)` (seed `734316`) до записи в БД.
   - В `channel_ui_actions` различаются одноразовые (`single_use = true`, атомарный `UPDATE ... WHERE ... AND consumed_at IS NULL RETURNING ...`) и многоразовые навигационные токены (`single_use = false`, `consumed_at IS NULL`), включая токен открытия шторки фото `action_kind = 'OPEN_FILES_SHEET'` (`#ui=<actionToken>&c=<connectionId>`).

---

## 6. Синтетический транспорт

1. Синтетический транспорт работает только в композиции `T` (`environment = 'SYNTHETIC'`, `SYNTHETIC_TEST`).
2. `SYNTHETIC_TEST` отвергается в `LIVE`; синтетические тесты не меняют `channel_readiness_checks` и `channel_live_acceptances`.
3. Входящие fixtures в тестах подписываются тем же алгоритмом (`X-Telegram-Bot-Api-Secret-Token`, и т.д.), что и боевые события.

---

## 7. Коды отказа и безопасные ответы

```ts
export type TransportRejection =
  | 'SIGNATURE_INVALID'
  | 'PAYLOAD_TOO_LARGE'
  | 'CONNECTION_UNKNOWN'
  | 'SCHEMA_UNSUPPORTED'
  | 'INBOX_UNAVAILABLE'
  | 'DUPLICATE';
```

| Отказ | HTTP платформе | Тело | Поведение |
|---|---|---|---|
| `SIGNATURE_INVALID` | `401` | пусто | событие не пишется в `channel_inbox` |
| `PAYLOAD_TOO_LARGE` | `413` | пусто | превышен лимит размера тела, `JSON.parse` не вызывается |
| `CONNECTION_UNKNOWN` | `403`/`404` | пусто | неизвестное или `SUSPENDED` подключение (non-retryable, никогда не `503`) |
| `SCHEMA_UNSUPPORTED` | `400` | безопасный код | неверная схема/тип поля |
| `INBOX_UNAVAILABLE` | `503` | пусто | retryable отказ для платформы |
| `DUPLICATE` | `200` | `ok` | повтор `dedupe_key` без нового эффекта |

При `ChannelAvailability.read(client, connectionId) === 'MAINTENANCE'` (`Ж2`) адаптер **не вызывает** доменные команды и отображает `MAINTENANCE_STUB` с кнопкой `OPEN_LINK` на посадочную страницу выбора канала `/channels` (`D112`).

---

## 8. Обязательные тесты `P07-ADAPTER-CORE` (композиция `T`, без пропусков)

1. `p07-adapter-contract.test.ts` — проверка `OutboundChannelAdapter`, `InboundChannelAdapter` (`VerifiedEvent.attachments`), `LivingCardRendererPort` (`OPEN_LINK`, `MINI_APP_FILES` `#ui=<actionToken>&c=<connectionId>`, `maxRows`, `maxTotalButtons`, `maxCallbackDataBytes` `64`/`255`/`1024`, `FormattedText`) и инвариантов `SendResult`.
2. `p07-adapter-proof-stale.test.ts` — проверка исправления `decodeP07ChannelProof` (`fresh: false` даёт `409 CHANNEL_PROOF_STALE` в `requireProof`); проверка первичного перехода `CONSENT_REQUIRED -> ALLOWED` на `binding.version === 1` после штампа `period.valid_from = clock_timestamp()` в `continueHistory` без ложного `409 CHANNEL_PROOF_STALE`; проверка `'DECLINED'` (`result_id = changeRow.id` / `binding.id` и command replay), inline `WITH RECURSIVE` в 6 запросах `isolated_binding_id`, блокировки `Г3` для `provider === 'MAX'` (`replayed: boolean` в `confirmNumberPrompt`) и single-token резолверов `resolveChannelLinkIdByToken` (`А1`) / `resolvePhoneLinkByToken` (`А3`).
3. `p07-044-migrations-db.test.ts` — чистая установка, upgrade после `043`, проверка всех `CHECK`, триггеров (включая `public_price_estimate_series.fault_id` и `pricing_policy_versions.express_threshold_minutes`), поколоночных `GRANT INSERT` без избыточных `GRANT SELECT`, pre-`044` fallback на базах `S0` (`001..021`) и `S3` (`001..024`), маршрута `GET /api/v1/pricing/cities/{cityId}/faults` под `pricing.read`, `channel_inbox_purge_retention` (7/30 сут), `P07_PINS` / `P07_CATALOG_PIN` и `has_table_privilege = false` (включая `MAINTAIN`).
4. `p07-adapter-permissions-db.test.ts` — обратимость `ALLOWED ↔ DENIED`, монотонность `(source_epoch, occurred_at)`, запрет `channel_endpoints.state = 'REVOKED'` при блоке бота, pre-`044` совместимость через `to_regclass('foundation.channel_endpoint_permissions') IS NOT NULL`, интеграция с `ChannelLinkPorts.permits` и `notifications/{routing,settings,handler}.ts` и проброс `sendResult.retryAfterMs` в `OutboxStore` `RETRY_SQL`.
5. `p07-adapter-inbox-scrub-db.test.ts` — немедленное затирание `proof_*`, `sender_link_*` и `text_*` в `PROCESSED`/`IGNORED` (включая системные `LIFECYCLE`-события с fallback `'system'`), crash-recovery между ACK и обработкой, `ChannelInlineCipher` на полезных нагрузках `< 16` байт и хранение промежуточного контекста `A1_CLAIM`/`G1_INVITE`/`A3_BIND` + `P07ChannelProof` в `channel_intake_builder_states`.
6. `p07-adapter-shared-ux.test.ts` — `living-card-runner.ts` (`EDIT` vs `REISSUE_WITH_CLEANUP` по `D110`, включая `REQUEST_CONTACT` в TG с `ReplyKeyboardMarkup` и `remove_keyboard: true`, коалесценция медиа `800–1000 мс`, мягкое автообновление на устаревшем токене по `D111`), `typography.ts` (UTF-16 `format_data` VK на суррогатных парах, `escapeMaxMarkdown`), `intake-wizard.ts` и `estimate-preview.ts` (3 карточки + Превью, живой поиск 2–3 букв, маппинг DTO без `cityId`/`name` в `P05Address` с городом из `SINGLE_CITY`, `displayName` и окнами `<= 8h` `.000Z`, выбор самой дорогой поломки + плашки `⚡ ЭКСПРЕСС` / `🌆 ВЕЧЕР` / `🌙 НОЧЬ` по `D114`), посадочная страница `/channels` (`D112`, клиентский `fetch` + нейтральный fallback) и шторка `apps/miniapp` (`D113`, P01-стенд на `/`, `/tg/files` и `/max/files`, 5-й bootstrap-маршрут, `keepalive` release и только фото `JPEG / PNG / WebP` по `Q04c-5`).
7. `p07-adapter-logs.test.ts` — перехваченный вывод `SafeLogger` содержит только закрытые `channel_*` литералы `TechnicalEvent` и не содержит секретов, токенов, `file_path`, `initData`, `peer_id` и ПД; синтетические секреты в тестах Gitleaks-безопасны. Проверка релизной границы `R` (`AC-P0-1`, `CS-3`: каталог `"src/channels"` / `'channels'` остаётся исключённым целиком, [p05-release-composition.test.ts](../apps/api/tests/p05-release-composition.test.ts) полностью зелёный, `channels/admin/{ports,connection-commands}.ts` развязаны через общий `RequestFailure` и `DeferredNotificationWakeupPort`): `corepack pnpm --filter @fixlevelup/api run build` / `node apps/api/scripts/build-release.mjs`.

---

## 9. Live-приёмка (`P07-MAX-LIVE`)

Все реальные staging-прогоны с живыми ботами (`Live TG`, `Live VK` по `Q22`, `Live MAX` по `Q21`/закрытию `AS-MAX-01`), утверждение финальных текстов (`Q18-2`) и боевых порогов повторов (`Q18-3`), а также финальное открытие релизной композиции `R` (переключение Mode B для `src/channels/*`) вынесены в этап `P07-MAX-LIVE` (`D107`) через контур `P07-ADM` (`06a`). Инженерные срезы `P07-ADAPTER-CORE`, `P07-TG`, `P07-VK` и `P07-MAX` принимаются автономно в композиции `T` без реальных токенов и сети при полностью неизменном исключении `"src/channels"` / `'channels'` в `R`.
