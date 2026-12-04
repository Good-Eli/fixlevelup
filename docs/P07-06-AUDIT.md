# P07-06 — журнал аудита готовности документации к коду

## 1. Раунд 1 — внешний независимый аудит, 03.12.2026

Вердикт: **FAIL (не готов)**. Замечания и их закрытие (ред. 0.2 контракта / 0.3 спецификации):

| № | Замечание | Закрытие |
|---|---|---|
| 1 | В миграциях нет схемы публикации: версий конфигурации, опций, каталога, указателя, maintenance; нет связи с `RequestOffers` | Контракт 06 §5.0 (040: версии конфигурации, строки управления, опции, каталог, указатель, настройки, журнал идемпотентности), §4.6 (рабочий `RequestOffers`), ядро §12 синхронизировано |
| 2 | C-live не привязан к протоколу и D своего прогона; DTO D допускает `REVOKED` без `supersedes_id`; два кода для устаревшего evidence | §5.3: составной FK по тройке версий и `capability_evidence_id`, FK запусков на `channel_connection_revisions`; §4.2/§6: отдельные `RevokeChannelCapabilityEvidence`/`RevokeLiveAcceptance`, `REVOKED` убран из записи; D92 — единый `CHANNEL_EVIDENCE_STALE` |
| 3 | Нет полного контракта maintenance: capability, версия, гонки | §4.1 `channels.maintenance.manage`, §4.2 `SetChannelMaintenance` с `If-Match`, §4.4 единый порядок блокировок, тест гонки §8 |
| 4 | CRM не учитывает А1.2 и Е4 | §2.5 маршруты очереди А1.2 по D71–D72; §3 Е4 на шести настройках P07-04 с `If-Match` и `manage_allowed` |
| 5 | Перечень CRM-доработок отстал от кода, `CHANNEL_BOT` | §2.1–§2.4 сверены с кодом: реализованное помечено, остаток — колонка «Источник» с версией DTO, блок происхождения, метка `BindPhoneRequestEndpoint`, `callAllowed` с `p07-v1`; `CHANNEL_TG/VK/MAX` |
| Р | Первый срез, Б3, TTL доказательства, роли, TTL evidence | Решения владельца D88–D91 ([DECISIONS](DECISIONS.md#p07-06--решения-владельца-d88d92-от-03122026)) |

## 2. Раунд 2 — независимый zero-trust аудит, 03.12.2026

Вердикт: **FAIL (8 MUST, 2 SHOULD)**. Все 10 находок устранены в контракте ред. 0.3 и спецификации ред. 0.4 (плюс добавлена настройка D95 `callback_daily_limit` из параллельного аудита P07-05):

| № | Уровень | Находка | Закрытие в ред. 0.3 |
|---|---|---|---|
| 1 | MUST | Табличный `GRANT SELECT` ломает физический профиль P07 (`has_table_privilege = false`) | §5.3: поколоночный `GRANT SELECT(...)` на все 15 таблиц + DO-проверка `has_table_privilege = false` |
| 2 | MUST | Риск 3-стороннего дедлока `40P01` в `RequestOffers` и `ChannelLinkPorts.readiness` с `legal_documents` и `Suspend` | §4.4, §4.6: строгий DAG `(1) catalog_current → (2) p07_connection_lock_key → (3) legal_documents → (4) requests → (5) channel_connections → (6) channel_connection_controls → (7) policy_current`; `validateNewOffer`/`readiness` берут только `FOR SHARE` на (5)+(6) |
| 3 | MUST | `channel_live_acceptance_runs_done_check` отвергал `FAILED` с `completed_at`; отсутствовали переходы `PENDING → RUNNING` и `ABORTED` | §5.3: 4 точных CHECK для всех 5 состояний; §4.2/§6: `BeginChannelLiveAcceptanceRun`, `AbortChannelLiveAcceptanceRun`, `ClaimChannelCheckRun`; `Revise` переводит `live_runs` в `ABORTED` |
| 4 | MUST | SQL 3VL NULL-ловушки в `channel_connection_controls_reason_check` и `channel_readiness_reason_check` | §5.0, §5.2: явные `IS NOT NULL` (и `(NOT maintenance AND maintenance_reason IS NULL)`) |
| 5 | MUST | Отзыв истёкшей D-строки нарушал `valid_until > effective_from`; в `RevokeLiveAcceptance` не были заданы `NOT NULL` колонки и replay/conflict | §4.2, §5.2, §5.3: копирование `effective_from`/`valid_until` (D) и `report_ref`/`checksum`/`completed_at`/`valid_until` (C-live); момент отзыва в `created_at` и аудите; replay/conflict описаны |
| 6 | MUST | Противоречивое описание прав 042 vs 035; отсутствовал SQL `permissions`/`role_permissions`/guard, `AuthorizationService`, `P07_CATALOG_PIN`, `auth-db-fixture.ts` | §4.1, §5.3: полный SQL 10 прав в `permissions`, сидирование `SYSTEM ADMIN GLOBAL`, `channel_role_permissions_admin_only_guard`, `withChannelAdmin`, обновление `P07_CATALOG_PIN` и `expectedP07Steps` |
| 7 | MUST | Неполные DTO/команды §6, ETag/428, неоднозначность права чтения policy, несовпадение `checker_kind`, неполное покрытие `maintenance=false` | §4.2, §4.4 п.6, §6, §7: все входные и выходные DTO, ETag `"v<row_version>"` + 428, `options.read` для policy, `SCHEDULED_CHECKER\|SERVICE`, покрытие всех гейтов P07-01/03/04 |
| 8 | MUST | Слой D не учитывал перекрытие `VERIFIED` более новой `DENIED`; неясная привязка `capability_evidence_id` к 3 capabilities | §4.3, §5.3: оценка D по последней неотозванной строке (перекрытие `DENIED`/`PENDING`), `validUntil` = минимум 5+3+1 строк; `capability_evidence_id` привязан к якорной `BINDING` + усиленный 042 guard |
| 9 | SHOULD | Синхронизация порядка миграций `040–042` vs `038–039`, `API.md` (D89 `A+`, `I,V`), `DATABASE.md` (`TG/VK/MAX`, append-only отзыв) | `P07-CORE-CONTRACT.md`, `P07-05-CONTRACT.md`, `API.md`, `DATABASE.md` синхронизированы; в §4.2 добавлен `If-Match` для запуска проверок/аттестации/live |
| 10 | SHOULD | Синхронный `ContinuationPorts.activityPolicy` у 6 вызывающих; `ChannelLinkPorts.readiness`; 06b DTO-версия, `proofAt`, параметры А1.2 | §4.5, §4.6, §2.1–§2.5: async `activityPolicy` с fallback, контракт `ChannelLinkPorts.readiness`, `X-CRM-Contract-Version`, `proofAt = issued_at`, `cityId`/`If-Match`/`code`/`callRef` |

## 3. Раунд 3 — повторный независимый zero-trust аудит, 03.12.2026

Все 10 находок раунда 2 подтверждены закрытыми без регрессий. Выявлены 2 MUST, 3 SHOULD и 1 NIT; все устранены в контракте ред. 0.4:

| № | Уровень | Находка | Закрытие в ред. 0.4 |
|---|---|---|---|
| 1 | MUST | Инверсия `(5)+(6) → (2)` в `issueChannelLink` (`channel-link.ts:570` вызывал `ports.readiness` до `p07_connection_lock_key_shared`) — риск дедлока `40P01` с `Suspend`/`Maintenance` | §4.4, §8: обязательная правка `channel-link.ts:570` в 06a — неблокирующее чтение `(connection_id, provider)` до узла 2, единственный вызов `ports.readiness` остаётся на `:596` после узлов 2–4 |
| 2 | MUST | `AuthorizationService.policy()` отбрасывает не-`PERMISSION_CONTRACT` коды и не проверяет `SessionProof`; `RolesService.replacePermissions` падал бы с `409`/`403` на сидированных `channels.*` у `ADMIN` | §4.1 п.2, §8: `withChannelAdmin` через `withProof('read', ...)` + `effectiveChannelAdminGrants`; явные обновления `catalogEntry`/`grantableScopes`/`checkReplacement` в `role-policy.ts` и `projected`/`replacePermissions` в `roles.service.ts` |
| 3 | SHOULD | Неполные GET-DTO (отсутствовали `checkRuns`/`readinessChecks`/`capabilityEvidence`/`liveAcceptance*`, конверт каталога опций и история) и смешение path params с JSON body | §4.2, §6, §7: чётко разделены path params и `*Body` DTO; добавлены `ChannelConnectionListDTO`, `ChannelConnectionDetailDTO`, `ChannelOptionsCatalogDTO`, `ChannelOptionsHistoryDTO` |
| 4 | SHOULD | Оценка C-live по `EXISTS` игнорировала более новый `FAIL` на той же тройке; `completedAt < run.started_at` давал бы сырой `23514` | §4.2, §4.3, §7, §8: выбор последней неотозванной строки C-live; проверка `completedAt >= run.started_at` → `400 CHANNEL_EVIDENCE_INVALID` |
| 5 | SHOULD | Неполный перечень пинов (`P07_HISTORY_MANIFEST_DIGEST`, `P07_CATALOG_CODES`) и типов wiring `activityPolicy` | §4.1 п.5, §4.5, §5.3: списки дополнены точными ссылками |
| 6 | NIT | `customer_channel_options` в append-only, `INSERT` guard `option_versions`, 5 non-whitespace CHECKs, приоритет `ChannelAvailability.read`, маршруты `confirmPhoneCallback`/`cancelPhoneLink` | §2.5, §4.4 п.6, §5.0–§5.3: все 5 пунктов внесены |

## 4. Раунд 4 — контрольный независимый zero-trust аудит, 03.12.2026

Вердикт: **PASS** (0 MUST, 0 SHOULD, 0 регрессий).

- Подтверждено закрытие всех 6 находок раунда 3 (правка `channel-link.ts:570` и ацикличность DAG, `withProof('read', ...)` + `effectiveChannelAdminGrants` + `role-policy.ts`/`roles.service.ts`, разделение path params и `*Body` DTO + все GET-конверты, выбор последней неотозванной строки C-live + проверка `completedAt >= run.started_at`, полные списки пинов и wiring `activityPolicy`, append-only `customer_channel_options`, `INSERT`-guard `option_versions`, non-whitespace CHECKs, приоритет `ChannelAvailability.read`, 8 маршрутов А1.2/А3).
- Проверены DDL §5.0–5.3 (15 новых таблиц + `channel_connections`, поколоночные GRANT, `has_table_privilege = false`, `REVOKE ALL` на функциях), соответствие 10 кодов §7 и `ChannelEvidenceFailure` §6, согласованность `P07-06-CONTRACT.md` (ред. 0.4), `P07-06-SPEC.md` (ред. 0.4), `P07-PLAN.md`, `P07-CORE-CONTRACT.md`, `P07-05-CONTRACT.md`, `API.md`, `DATABASE.md` и `DECISIONS.md` (D88–D92, D95).
- Примечание для реализации 06a: в `role-policy.ts` проверку `isChannelAdminCapability` для не-`ADMIN` (`403`) ставить до общей проверки `grantableScopes` (`400`, `role-policy.ts:197`).

**Итог раунда 4 (пересмотрен после внешнего аудита §5):** внешний аудит ред. 0.4 выявил 8 дополнительных пробелов (см. §5 ниже).

## 5. Раунд 5 — внешний независимый аудит ред. 0.4, 03.12.2026

Вердикт внешнего аудитора: **FAIL (8 замечаний: 5 по 06a, 2 по 06b, 1 по 06c)**. Все 8 замечаний подтверждены сверкой с кодом и закрыты в контракте ред. 0.5:

| № | Срез | Замечание | Закрытие в ред. 0.5 |
|---|---|---|---|
| 1 | 06a | Не учтены неявные блокировки FK (`FOR KEY SHARE` на `channel_connections`) в `Publish`/`Revise`; `SetChannelMaintenance` и клиентские гейты брали совместимый `SHARED` ключ, допуская гонку с обычным `SELECT` | §4.4, §8: явный `FOR KEY SHARE` на `(5) channel_connections` до `(6) controls` в `Publish`/`SetChannelMaintenance`/`Revise`; `SetChannelMaintenance` переведён на **исключительный** `(2) p07_connection_lock_key`; единый барьер на всех гейтах + тесты обеих гонок |
| 2 | 06a | Неопределённость проверок начатой привязки на всех шагах: `ports.readiness` был только в `issue`, а `claim` при `SUSPENDED` отдаёт `404 NOT_FOUND` | §4.6, §8: полная матрица `issue → claim → confirm` (A-off, evidence, maintenance, SUSPENDED, E, idempotent replay); `ports.readiness` добавляется в `claim` и `confirm`; `claim` сохраняет `404 NOT_FOUND` при `SUSPENDED`/`maintenance` |
| 3 | 06a | Опубликованный каталог можно было дополнять `INSERT` в `channel_offer_catalog_entries` | §5.0, §5.3, §8: `BEFORE INSERT` guard `channel_offer_catalog_entries_insert_guard()` запечатывает текущую и все исторические версии (`23514`) |
| 4 | 06a | Идемпотентность без цели `{id}` из пути и без порядка относительно `If-Match` после смены `row_version` | §4.2, §5.0, §5.3, §8: `target_ref` + `request_digest` по `{ targetRef, ifMatch, body }`; проверка журнала **до** сверки `If-Match` с текущей `row_version` |
| 5 | 06a | Отсутствовала точка применения `proof_ttl_minutes`, место хранения ревизии политики и поведение replay в T | §4.5, §5.0, §5.3, §8: `ProofAdmissionService` + append-only `channel_proof_admission_records` с `policy_version_id`/`policy_revision` и детерминированным replay по `(connection_id, external_event_id)` |
| 6 | 06b | 8 маршрутов А1.2/А3 не указывали источники `MANUAL_INTAKE`/`PHONE_GIVE`/`contactRevisionId`/`callRef` и сквозной критерий приёмки | §2.2, §2.5, §8: `contactRevisionId`/`phoneLink` в карточке `p07-v1` и ответах `redeem`/`phone-intakes`; явная граница `StaffEvidencePort`/`verifyCall` (fail-closed в R, тестовые порты в T) и сквозной критерий приёмки |
| 7 | 06b | `callPolicy` и 304 на `/card` (реальный маршрут отвергает `If-None-Match` и отдаёт `X-Command-ETag`); не описано обновление веб-декодера дашборда `p06-v1` → `p07-v1` | §2.2, §2.3, §8: `callPolicy` и новые поля карточки только при `p07-v1`, 304 запрещён, `X-Command-ETag` сохранён; дашборд: `DashboardSnapshots.find` проверяет `definitionsVersion`, веб-декодер `dashboard/client.ts` обновляется на `'p07-v1'` |
| 8 | 06c | Отсутствовал проводной HTTP-контракт очереди 05b в CRM; `ReadGroupHistory` не указан источником списка; противоречие зависимости 06c от живых адаптеров | §1.1, §1.4, §2.6, §3, §8: полный HTTP-контракт 8 маршрутов очереди 05b и переписки (§2.6); `ReadGroupHistory`/`ReadClientCard`/`GetMyGroup` в §3; 06c явно проверяется в T без ожидания живых адаптеров |

## 6. Раунд 6 — строгий независимый zero-trust аудит ред. 0.5, 03.12.2026

Вердикт: **FAIL (2 MUST, 4 SHOULD, 1 NIT)**. Все 7 находок закрыты в контракте ред. 0.6:

| № | Уровень | Находка | Закрытие в ред. 0.6 |
|---|---|---|---|
| 1 | MUST | В `claimChannelLink` `lockClaimConnection` и `ports.readiness` шли до `findLinkOperation`, ломая idempotent replay при `SUSPENDED`/`maintenance`/истёкшем evidence; в `channel_link_challenges` нет `readiness_basis_id` | §4.6: в `claimChannelLink` `findLinkOperation` (`:1021-1027`) выполняется до проверок `ACTIVE`/`maintenance` (`404`) и `ports.readiness`; `readiness_basis_id` загружается через `savedChoice` из `request_channel_choices` по `row.request_id` с проверкой `resolved.connectionId === row.connection_id` |
| 2 | MUST | `FOR SHARE` на `LEFT JOIN` даёт PostgreSQL `0A000`; пост-`lockReaderContext` `(2) SHARED` создаёт инверсию `(3)/bindings → (2)`; пропущены сканы `authorize.ts:415,655,750` | §4.4 п.6: `authorize.ts:78,415,655,750`, `history/store.ts:165` и `groups/service.ts:235,443` сериализуются двумя последовательными операторами `(5) FOR SHARE → (6) FOR SHARE` (с `INNER JOIN controls` без `LEFT JOIN`); обновлены ссылки строк `authorize.ts` |
| 3 | SHOULD | `Suspend`/`Resume` делал `UPDATE (5)` до проверки идемпотентности и `If-Match`; `JOIN ... FOR SHARE` в `validateNewOffer`/`readiness` зависел от плана планировщика | §4.4 п.4 и §4.6: `FOR NO KEY UPDATE (5) → FOR UPDATE (6) → idempotency (early replay) → If-Match → UPDATE (5) & (6)`; два последовательных `FOR SHARE` на `(5)` и `(6)` |
| 4 | SHOULD | `redeemPreliminary`/`createPhoneIntake` не возвращали `contactRevisionId`/`commandEtag`; синтаксис `If-Match` черновика не был зафиксирован | §2.5: 06b расширяет `redeemPreliminary`/`createPhoneIntake` на возврат `contactRevisionId` и `commandEtag` в транзакции (включая replay); `If-Match: "v<version>"` |
| 5 | SHOULD | Не описан replay-до-`If-Match` для `POST requests/{id}/messages` (P05 ETag) и `POST crm/contact-tasks/{taskId}/replies` | §2.6: отпечаток с сырым `If-Match` проверяется до `412` |
| 6 | SHOULD | Advisory lock для `Create*`, запрет неожиданного `If-Match` (`400`), `ON CONFLICT` + `issuedAt` в `ProofAdmissionService`, отдельный 6-ключевой декодер `dashboardPage` | §2.3, §4.2, §4.5: все 4 уточнения внесены |
| 7 | NIT | `DATABASE.md:487` (`037 зарезервирован`); `{provider}/{draftId}` vs `{provider}/{id}` | `DATABASE.md:487` и `P07-06-CONTRACT.md:239` исправлены |

## 7. Раунд 7 — контрольный независимый zero-trust аудит ред. 0.6, 03.12.2026

Пункты #1, #3, #4, #6 раунда 6 подтверждены как PASS; выявлены 3 MUST и 1 NIT. Все 4 находки закрыты в контракте ред. 0.7:

| № | Уровень | Находка | Закрытие в ред. 0.7 |
|---|---|---|---|
| 1 | MUST | Сдвинутые ссылки строк и пропущенные прямые запросы `channel_connections` в `groups/service.ts` (`:284,294,525-534`, `countGroupVisibleRequestsForIdentities`), `continuation.ts` (`:140-144,939,1219,1474`), `detach.ts` (`:65-70`), `invitations/service.ts` (`:996`) | §4.4 п.6, §8: все ссылки исправлены, прямые запросы `:294` и `:529` переведены на `INNER JOIN controls` + `(5)→(6) FOR SHARE` |
| 2 | MUST | Пропущены гейты `history/projection/history.ts:189` (`readGroupHistory`) и `files/client-files/lifecycle.ts:666,674,750` (`processAndPublishClientFile` под `FOR UPDATE OF r` `:736`) | §4.4 п.6, §8: оба гейта включены с `INNER JOIN controls` и 2-шаговым `(5)→(6) FOR SHARE` (в `lifecycle.ts` строго после `:736` по DAG `(4)→(5)→(6)`) |
| 3 | MUST | Противоречие §2.6 контракту `P07-05-CONTRACT.md:474-488` (`take`/`return`/`close` не принимают `Idempotency-Key` и проверяют состояние/исполнителя до `412`; `ReplyToInquiry` не принимает `If-Match`; `SendStaffMessage` принимает целое `expectedVersion`) | §2.6, §8: приведено в точное соответствие с `P07-05-CONTRACT.md §5.1, §5.4`, без нового DDL в 06c |
| 4 | NIT | `{draftId}` оставался в `P07-06-CONTRACT.md:1185` | заменено на `{id}` (`{provider}/{id}` единообразно) |

## 8. Раунд 8 — финальная контрольная верификация ред. 0.7, 03.12.2026

Вердикт: **PASS** (0 MUST, 0 blocking SHOULD, 0 регрессий).

- Полный скан всех вхождений `channel_connections` по `apps/api/src/` подтвердил 1:1 соответствие `P07-06-CONTRACT.md §4.4 п.6` (все `(2) SHARED` гейты, все внутритранзакционные сканы с `INNER JOIN controls` и 2-шаговым `(5)→(6) FOR SHARE` без `0A000`, pre-tx peeks и исторические чтения) и строгую ацикличность DAG `(1)→(2)→(3)→(4)→(5)→(6)→(7)`.
- Подтверждено 1:1 соответствие `P07-06-CONTRACT.md §2.6` и `§8` принятому `P07-05-CONTRACT.md §5.1, §5.4` (заголовки, порядок проверок, отсутствие нового DDL в 06c).
- Подтверждено отсутствие регрессий в `P07-06-SPEC.md` (ред. 0.4), `P07-PLAN.md`, `P07-CORE-CONTRACT.md`, `DATABASE.md` и `P07-06-AUDIT.md`.

**Итог раунда 8 (пересмотрен после аудита §9):** повторный комплексный аудит выявил 11 MUST, 5 SHOULD и 4 NIT против актуального кода P03–P06 и P07-01…05 (см. §9).

## 9. Раунд 9 — комплексный аудит ред. 0.7 против кода P03–P06 и P07-01…05, 03.12.2026

Вердикт: **FAIL (11 MUST, 5 SHOULD, 4 NIT)**. Все 20 находок закрыты в контракте ред. `0.8` и спецификации ред. `0.5`:

| № | Находка | Закрытие в ред. 0.8 |
|---|---|---|
| M1 | Коллизия префиксов `040–042` (`20261204000300–500`) с уже созданными `038–039` (`20261205000100–200`) | §1.4, §5, §10.8, `P07-CORE-CONTRACT.md`, `P07-05-CONTRACT.md`, `P07-PLAN.md`: префиксы `040–042` переведены на `20261206000100–300` строго после `039` |
| M2 | Пропущены гейты `maintenance` в P07-05 (`settings.ts`, `number-prompts.ts`, `tasks.ts`, `routing.ts`, `handler.ts`), `peekReaderIdentity`, нет нетерминальной паузы outbox, синхронный `ContactTaskPolicyPort` | §4.4 п.6–7, §4.5, §8: покрыты все гейты P07-05 и `peekReaderIdentity`; добавлен `'DEFER'` в `OutboxStore.withLease` без сжигания `attempt_count`; `ContactTaskPolicyPort` переведён в async внутри `runTx` |
| M3 | Невыполнимый без разбиения SQL `lifecycle.ts:621-732`, пропущены FK `041`, MVCC `ChannelPolicy.current`, поломка 5 сьютов на `channel-link.ts:572` | §4.4, §4.5, §4.6: разбиение запроса `lifecycle.ts` на 3 шага; перечислены все FK `041` и порядок команд `041`; MVCC `SELECT` для `ChannelPolicy`; опциональный `peekChoiceConnection` с fallback на `ports.readiness` |
| M4 | Множественные `DRAFT` в `option_versions`, `Create*` lock с `idempotency_key` (`23505`), несидированные `customer_channel_options` | §4.2, §5.0: `single_draft_key`, ресурсные advisory locks без `idempotency_key`, сидирование `TG`/`VK`/`MAX` в `040` |
| M5 | Регрессия RBAC UI (`inspectAccess`, `workspace.ts`, `role-policy.ts` `403` до `400`), `rbac_grant_write` в 042, неполные контракты `validate`, `/public/customer-channels` и `EvidenceOutcome` | §4.1, §4.2, §5.3, §6: `channelPermissions` в `AccessView`, ветки в `workspace.ts`, `READ COMMITTED + admin-invariant` lock в 042, `ValidateChannelPublicationDTO`, `PublicCustomerChannelsDTO`, `runIds` и откат `4xx` |
| M6 | Падение на профиле `S3` (`42P01`), пропущены `ConfirmPhoneCallback`/`CompleteChannelLink` в `eventLabels`, `searchRegistry` и `<RequestTable>` | §2.1–§2.3: гейт `hasChannelRequests === true`, все 3 метки в `eventLabels`, `readCompactRequestItem`, `<RequestTable showSource?>` |
| M7 | Ложный `'INACTIVE'` в `bindingState` после смены согласия/номера; триада D49 `contactAttestation` и фильтр `activeInvitationId` | §2.2: `EXISTS` по `(endpoint_id, identity_id)`, `contactAttestation` из `request_contact_attestations` и фильтр `ISSUED` + `contact_revision_id` + `expires_at` |
| M8 | Потеря нового `commandEtag` в `confirmPhoneCallback` (`412` на `issuePhoneLink`), `replayed` в `createPhoneIntake`, конфликт `cityId` с `decodeP05ManualRequest` | §2.5: новый `commandEtag` в `confirmPhoneCallback`, `requestRow` на replay в `createPhoneIntake`, тело `{ cityId, request }` |
| M9 | Пропущены `GET requests/{id}/messages` (`listStaffMessages`), `unavailable.messages = 'available'` и `GET requests/{id}/undelivered-notifications` (без `recipientIdentityId`) | §2.2, §2.6, §8: оба маршрута и открытие секции `messages` внесены |
| M10 | Расхождения DTO 5 из 8 маршрутов §2.6 с `apps/api/src/contact-tasks/` (`tasks.ts`, `messages.ts`) | §2.6, §8: поля, типы и фильтрация `listContactTasks` приведены 1:1 к реальному коду |
| M11 | В §3 пропущены файлы 04c, вопрос номера D80 (`evaluateNumberPrompt`) и 2 read-входа экрана Е3 | §3, §8: добавлены операции 04c/D80 и ровно 3 новых read-маршрута в `client-routes.ts` |
| S1–S5, N1–N4 | Права `withP05`/`assertStaffTaskVisible`, свой `pool.connect()`, сериализация `IntakeProblemFilter`, `X-CRM-Contract-Version` на GET CRM, 9 интерфейсов `activityPolicy`, `timestamptz` сравнение в `ProofAdmissionService`, `now = clock_timestamp()`, pre-checks, якоря `API.md`/`CORE`, номера строк, `finalized_at` в `INSERT`, `MAINTAIN` в `has_table_privilege`, пагинация `history`, 19 ключей `ClientProjection`, `expectedVersion` в теле `SetReserveNotification` | §2.1–§2.6, §3, §4.2–§4.5, §5.3, §6, §8, `API.md`, `P07-CORE-CONTRACT.md`: все 5 SHOULD и 4 NIT закрыты |

## 10. Раунд 10 — контрольный независимый zero-trust аудит ред. 0.8 (FAIL → закрыто в ред. 0.9)

- **Результат раунда 10 (`pro`, 03.12.2026):** `FAIL` (4 точечных MUST, 1 SHOULD, 1 NIT). Все остальные пункты (`M1`, `M3`, `M4`, `M6`, `M8`, `M9`, `M11`, `S1–S4`, `N2–N4`, а также `M5`/`M7` вне указанных мест) подтверждены как `PASS`.
- **Закрыто в редакции `0.9` `docs/P07-06-CONTRACT.md`:**
  1. **M2 (Outbox `'DEFER'`, `SetChannelMaintenance(OFF)`, `routing.ts`/`handler.ts`):** `handler.ts:881,894` (`excludedProvider` упавшего primary/origin) перенесены в исторические чтения (`§4.4 п.7`); `routing.ts:296,318,373` не отфильтровывают `maintenance` в SQL, а пробрасывают `connectionMaintenance` в `checkPrimaryCommunicationRight` (`'CHANNEL_MAINTENANCE'`), `selectReserveCandidate` (`{ ok: false, reason: 'CHANNEL_MAINTENANCE' }` → `'DEFER'`) и `handleGroupCopyPhaseA` (`!best && messengers.length > 0` → `'DEFER'`); `OutboxStore` `'DEFER'` откатывает `attempt_count = GREATEST(0, attempt_count - 1)` не трогая `last_error_code`; `SetChannelMaintenance(OFF)` ускоряет только `lease_owner IS NULL` отложенные `PENDING`-строки 9 notification-типов через `FOR UPDATE SKIP LOCKED` без обращения к несуществующей колонке `connection_id` и без инверсии с `withLease`.
  2. **M5 (RBAC UI и `role-policy.ts`):** добавлены декодирование `channelPermissions` в `apps/web/app/crm/access/api.ts:110-140`, ветка `isChannelAdminCapability(code)` в `workspace.ts:84-99` (`canEditGrant` до `has(a, code)`) и расширение `RoleGrant`/`permissionReplacement` в `role-policy.ts:14,89-107` на `isPermissionCode(code) || isChannelAdminCapability(code)` с лимитом `PERMISSION_CODES.length + CHANNEL_ADMIN_CAPABILITIES.length` (без изменения `PERMISSION_CODES`).
  3. **M10 (`GET requests/{id}/messages`):** `StaffRequestMessageDTO` (`§2.6`) приведён к `RequestMessage` (`packages/p03-contracts/src/p07.ts:931-939`: `id`, `requestId`, `authorKind`, `visibility`, `body`, `createdAt`, `requestVersion`) без `authorStaffId`.
  4. **M7 (`contactAttestation`):** в `§2.2` задан детерминированный `LEFT JOIN LATERAL` с приоритетом `CLIENT_CONFIRMED > MANAGER_CONFIRMED_CALLBACK > MANAGER_ENTERED_UNVERIFIED`, `created_at DESC LIMIT 1`.
  5. **S5 и N1:** исправлены якорные ссылки на `P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86` и `P07-ADAPTER-CONTRACT.md#51-восстановление-после-ack-d55`, а также ссылки `authorize.ts:418`, `history/projection/history.ts:296`, `ChannelSubmitPorts` (`channel.ts:546,552`), `preliminary.ts:134`, `invitations/service.ts:55`.

## 11. Раунд 11 — контрольный независимый zero-trust аудит ред. 0.9 (FAIL → закрыто в ред. 0.10)

- **Результат раунда 11 (`pro`, 03.12.2026):** `FAIL` (2 точечных MUST, 0 blocking SHOULD, 1 minor NIT). Все остальные пункты раунда 10 (`SetChannelMaintenance(OFF)` с `FOR UPDATE SKIP LOCKED`, `OutboxStore` `'DEFER'` с `GREATEST(0, attempt_count - 1)`, `handler.ts:881,894`, `routing.ts`, `M5` RBAC UI/`role-policy.ts`, `M10` `StaffRequestMessageDTO`, `S5` якоря, `N1` номера строк) подтверждены как `PASS`.
- **Закрыто в редакции `0.10` `docs/P07-06-CONTRACT.md` и `docs/P07-PLAN.md`:**
  1. **M2 (`handler.ts:920-929`):** в `handleReservePhaseA` добавлен явный возврат `{ finish: 'DEFER', value: undefined }` при `!reserveAttempt && !candidateRes.ok && candidateRes.reason === 'CHANNEL_MAINTENANCE'` **до** `:928 return { finish: 'COMPLETE' }` (первый проход, пока строка `RESERVE` ещё не создана в `notification_attempts`), а не только в ветке `:988-1000`.
  2. **M7 (`request_contact_attestations` `LATERAL`):** в `§2.2` несуществующая колонка `created_at` заменена на фактическую колонку `occurred_at DESC` (`20261203000200_p07_preliminary_phone_intake/migration.sql:550-563, 1426-1427`).
  3. **NIT (`docs/P07-PLAN.md:25`):** актуализирована ссылка на редакцию `0.10` контракта.

## 12. Раунд 12 — контрольный независимый zero-trust аудит ред. 0.10 (**PASS**)

- **Итоговый вердикт (`pro`, 03.12.2026):** **PASS** (`0 MUST`, `0 blocking SHOULD`; зафиксированы только неблокирующие NIT по минорному сдвигу номеров строк в существующих ссылках кода).
- **Подтверждено в ред. `0.10` `docs/P07-06-CONTRACT.md`, ред. `0.5` `docs/P07-06-SPEC.md` и `docs/P07-PLAN.md:25`:**
  - **M2:** обе ветки `handleReservePhaseA` (`handler.ts:920-929` на первом проходе `!reserveAttempt` до `:928 COMPLETE` и `:988-1000`), `OutboxStore` `'DEFER'` (`attempt_count = GREATEST(0, attempt_count - 1)` без нарушения `outbox_events_last_error_code_check`), `SetChannelMaintenance(OFF)` (`lease_owner IS NULL` + `FOR UPDATE SKIP LOCKED` по 9 типам), `routing.ts` (`connectionMaintenance`), `handler.ts:881,894` в исторических чтениях; полный скан `channel_connections` по `apps/api/src/` подтвердил покрытие всех активных гейтов и отсутствие инверсий блокировок.
  - **M7:** `LEFT JOIN LATERAL` по `foundation.request_contact_attestations` использует `occurred_at DESC LIMIT 1` (соответствует `20261203000200:550-564`).
  - **M5 / M10 / S5 / N1 / §2.5 / §2.6 / §5:** все правки раундов 9–11 (включая `access/api.ts`, `workspace.ts`, `role-policy.ts`, `StaffRequestMessageDTO` = `RequestMessage`, `P07-PLAN.md:25`, DDL 040–042 и ACL) подтверждены по живому коду.
  - **Готовность к коду:** документация **P07-06 готова к приёмке владельцем**; старт кода `06a` — после приёмки документов, принятой цепочки миграций до `039` (`20261205000200`) и отдельного указания владельца.

## 13. Раунд 13 — повторный независимый zero-trust аудит ред. 0.10 (FAIL → закрыто в ред. 0.11)

- **Результат раунда 13 (03–04.12.2026):** `FAIL` (`6 MUST`, `6 SHOULD`, `5 NIT`). Все 17 находок закрыты в редакции `0.11` [`docs/P07-06-CONTRACT.md`](P07-06-CONTRACT.md), [`docs/API.md`](API.md#L424) и [`docs/P07-PLAN.md`](P07-PLAN.md#L25):
  1. **M1 (`SetChannelMaintenance(OFF)` + `P07_NOTIFICATION_RECONCILE`):** из списка ускоряемых `event_type` исключён `'P07_NOTIFICATION_RECONCILE'` (оставлены строго 8 типов отправки), чтобы не обнулять защитный интервал `reconcileDelayMs >= leaseMs + sendTimeoutMs` (`P07-05-CONTRACT.md §4.4`).
  2. **M2 (RBAC `channels.*` end-to-end):** добавлены `channelPermissions` в `AuthorizationService.execute()` (`StaffWriteContext`), ветка `isChannelAdminCapability` в `StaffService.requireDelegable()` (`staff.service.ts:60-102`), расширение `!isPermissionCode(g.code)` в `RolesService.projected()` (`roles.service.ts:62`), запрет самовыдачи снятого `channels.*` в `checkReplacement` и уточнение локальных констант в `apps/web/app/crm/access/` без кросс-импорта `apps/api/src`.
  3. **M3 (`042` SQLSTATE `25001`):** `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, `fixlevelup:admin-invariant` advisory lock и `LOCK TABLE` вынесены в самый верх `042/migration.sql` сразу после `BEGIN;` до `ALTER TABLE … ADD FOREIGN KEY`.
  4. **M4 (`GET /api/v1/client/number-prompts/current`):** отделён от `evaluateNumberPrompt` (который мутирует `last_shown_at` и скрывает `DISMISSED` и `is_due=false` на 24 ч); введена read-only функция `readCurrentNumberPrompt` под `gate.assertRuntimeReady` + `(2) SHARED` + `ctl.maintenance = false` + `gate.assertScopeResolved('BINDING')` (и добавлена `gate.assertScopeResolved('BINDING')` в `lockPromptActorContext` `number-prompts.ts:360-366`).
  5. **M5 (`GET requests/{id}/undelivered-notifications`):** маршрут переведён на `service.readStaffUndeliveredNotifications` через `readCrmTarget` (`scopedStaffRequest`/`authorizeCity`, при истёкшем `MANUAL_INTAKE` возвращает ограниченный `{ items: [] }`, исключая `500` в `withP05` и утечку данных).
  6. **M6 (CSRF и декодер карточки CRM):** добавлен заголовок `X-Staff-CSRF` на карточке `p07-v1` (при `X-Auth-Request: 1`) и списках `preliminary-intakes`/`contact-tasks`, добавлены `'x-crm-contract-version'` в `RAW_HEADERS` и новые POST-маршруты в `intakeBody()`, а также расширение закрытого декодера `requests/client.ts:145,184-209` (в 06b — поля `p07-v1`, в 06c — `unavailable.messages='available'`).
  7. **S1–S6 и N1–N5:** закрыты `invitations/service.ts:978,1298,1676` (`preBound`) и исправлены ссылки `notifications/settings.ts:60,85,144`; добавлены ресурсные advisory locks для `Revoke*` (без `FOR UPDATE` на append-only таблицы) и `FOR NO KEY UPDATE` на черновиках в `PublishChannelCatalog`; добавлены пины `launch.mjs`, `inventory-check.mjs`, `p07-profile-db.test.ts`, `p07-upgrade-db.test.ts`; добавлены `citySelectionRequired` и nullable-период в `callback-context`, `gate` + безопасный `requestHandle` в `contact-tasks/open`, `registryBasisJoins` + `StaffEvidencePort.openRegistry` + валидация `state` в `listContactTasks`, RFC 4122/9562 нибблы seed-UUID 040, `CHANNEL_EVIDENCE_MISSING` в `API.md:424`, алиас `choice.provider`, `phoneLink=null` при `branch!=='PHONE'`, DTO `cancelPreliminary`, номера строк `channel-link.ts`/`continuation.ts`/`invitations/service.ts` и синхронизация `§9`.


## 14. Раунды 14–15 — повторный и контрольный независимые zero-trust аудиты ред. 0.11–0.12 (**PASS**)

- **Раунд 14 (проверка ред. `0.11`, 04.12.2026):**
  - Ветка `06b`/`06c` (CRM, предварительный intake, контактные задачи, клиентский контур): **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)**.
  - Ветка `06a` (DAG блокировок, outbox `DEFER`/ускорение, DDL `040–042` и ACL, RBAC): **`0 MUST`, `1 SHOULD`, `2 NIT`** — все 17 находок раунда 13 (`M1–M6`, `S1–S6`, `N1–N5`) подтверждены закрытыми; зафиксированы 3 остаточных уточнения совместимости тестов:
    1. **SHOULD-1 (`§4.4 п.6`):** замена `INNER JOIN foundation.channel_connection_controls` на `LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = c.id` + `AND coalesce(ctl.maintenance, false) = false` во внутритранзакционных выборках (т.к. `(5) FOR SHARE` и `(6) FOR SHARE` идут отдельными последовательными запросами без `FOR SHARE` на join, без ошибки `0A000`) и условный сидинг `controls` (`to_regclass('foundation.channel_connection_controls') IS NOT NULL`) в `p07-fixture.ts:311`, `p07-04-test-helpers.ts:268`, `p07-05-test-helpers.ts:225`.
    2. **NIT-1 (`§4.1 п.2, п.5`, `§5.3`, `§8`):** добавление маркера `p07_admin_present` (`to_regclass('foundation.channel_admin_command_results') IS NOT NULL`) в `AuthorizationService.policy()` (`authorization.service.ts:474-477,507`) для совместимости со схемами S0/S3 и строгими SQL-моками (`p03-authorization-unit.test.ts:52-59,97,110`), а также расширение ссылки `p07-profile-db.test.ts:43,176-183`.
    3. **NIT-2 (`§4.5`, `§4.6`):** уточнение номеров строк `channel-link.ts:302` (`activityPolicy`) и `channel-link.ts:335` (`readiness`).
- **Раунд 15 (контрольный аудит ред. `0.12`, 04.12.2026):**
  - Все 3 пункта (`SHOULD-1`, `NIT-1`, `NIT-2`) закрыты в редакции `0.12` [`docs/P07-06-CONTRACT.md`](P07-06-CONTRACT.md) и синхронизированы в [`docs/P07-PLAN.md`](P07-PLAN.md#L25); повторная проверка подтвердила **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)**.
  - Автоматическая проверка ссылок, `#L<n>` диапазонов, `#anchor` заголовков и строгого 1:1 соответствия колонок `CREATE TABLE` ↔ `GRANT SELECT(...)` (16 таблиц) пройдена без ошибок (`0` битых ссылок, `0` расхождений ACL).
  - **Итоговый вердикт (документация):** **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)** — документация `P07-06` ([`P07-06-CONTRACT.md`](P07-06-CONTRACT.md) ред. `0.12`, [`P07-06-SPEC.md`](P07-06-SPEC.md) ред. `0.5`, [`API.md`](API.md), [`P07-PLAN.md`](P07-PLAN.md)) готова к приёмке владельцем (статус — к приёмке).


## 15. Раунд 16 — независимый zero-trust аудит реализации кода P07-06 (06a, 06b, 06c) и приёмочные проверки (04.12.2026)

После реализации всех трёх срезов `P07-06` (`06a` — DDL `040–042`, пины, RBAC `channels.*`, P07-ADM, гейты доступности, outbox `DEFER`, настройки и `ProofAdmissionService`; `06b` — реестр `p07-v1`, карточка, таймлайн, дашборд `p07-v1` + `callAllowedSql`, 8 маршрутов А1.2/А3 и экран `/crm/preliminary`; `06c` — 10 маршрутов очереди `05b`/переписки/недоставки и экран `/crm/contact-tasks`, 3 клиентских read-маршрута и экраны `/client`) выполнен независимый zero-trust аудит кода и полный цикл исправлений:

1. **Выявленные и исправленные замечания аудита кода:**
   - **`MUST-01` (`apps/api/src/files/client-files/lifecycle.ts`):** добавлен `SAVEPOINT`-повтор с пересбором `(2) p07_connection_lock_key_shared` и шага 5 при появлении `origin_connection_id`/`origin_identity_id` до блокировок `(5) FOR SHARE` и `(6) FOR SHARE` в `processAndPublishClientFile`, а также сужение `sanitizedResult?.kind === 'SANITIZED'`.
   - **`MUST-02` (`apps/api/src/channels/admin/http.ts`):** проверка синтаксиса `Idempotency-Key` (`400`) и `If-Match` (`428 PRECONDITION_REQUIRED` / `400`) в `runMutation` вынесена строго до `parseBody(req.body)` (§4.2).
   - **`MUST-03` (`apps/api/src/contact-tasks/tasks.ts`, `apps/api/src/requests/intake/service.ts`):** для `MANUAL_INTAKE`-строк в `listContactTasks` добавлено явное fail-closed отклонение при отсутствии `StaffEvidencePort` в `RequestIntake`.
   - **`MUST-04` (`apps/api/src/requests/intake/service.ts`, `apps/api/tests/p07-06-contact-tasks-http.test.ts`):** `RequestIntake.listStaffMessages` переведён на `this.readCrmTarget(...)` (возвращает `{ items: [] }` при истёкшем `MANUAL_INTAKE`), а `this.staffActorId(proof)` обёрнут в `this.staffCall(...)`.
   - **`MUST-05` (`apps/api/tests/p07-06-availability.test.ts` и тест-сьюты `06a`/`06c`):** устранены ошибки TypeScript/ESLint в 5 тестовых файлах и реализована полная сквозная DB-проверка матрицы `issue → claim → confirm` (§4.6: A-off, отказ evidence, `maintenance`/`SUSPENDED` `409`/`404`, отсутствие фазы `E`, идемпотентные повторы).
   - **`SHOULD-01` (`apps/api/src/requests/intake/http.ts`):** на все новые POST-маршруты `06b`/`06c` добавлена строгая проверка закрытого набора JSON-ключей (`assertAllowedKeys` → `400 MALFORMED` на лишние поля).
   - **Синхронизация DDL/контракта:** `channel_readiness_checks.checker_kind` в [`P07-06-CONTRACT.md §5.2`](P07-06-CONTRACT.md#52-channel_readiness_checks-и-channel_capability_evidence-041) синхронизирован с миграцией `041` (`varchar(24)` под `'SCHEDULED_CHECKER'`, 17 символов).

2. **Результаты проверок (изолированная композиция `T`, PostgreSQL 18.7, `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`):**
   - `corepack pnpm run lint` (`--max-warnings 0`): **PASS** (`0` errors, `0` warnings).
   - `corepack pnpm run typecheck` (все пакеты workspace): **PASS**.
   - Контрактные верификаторы `p03`/`p04`/`p05` (`verify.mjs`, `p04-verify.mjs`, `p05-verify.mjs`) и `infra/p0305-browser-smoke/inventory-check.mjs` (`34/34`): **PASS**.
   - Сборки `web build`, `miniapp build` и release-компиляция API (`tsc -p tsconfig.build.json` без T-модулей): **PASS**.
   - Database-free P06 unit/client gate (`p06-registry`, `p06-gap-unit`, `p06-client`): **154 passed, 0 skipped**.
   - `apps/web/tests/p07-06-authz.test.ts` (11), `production.test.ts` (1), `miniapp/foundation.test.tsx` (4), `tooling.test.ts` (10): **26 passed, 0 skipped**.
   - Все `20` DB/HTTP сьютов `apps/api/tests/p07-06-*.test.ts` (`11` в `06a`, `7` в `06b`, `2` в `06c`): **91 passed, 0 failed, 0 skipped** (плюс `11` в `apps/web/tests/p07-06-authz.test.ts`, итого **21/21 сьют, 102/102 теста**).
   - Регрессии профиля БД: `p07-profile-db.test.ts` (**11 passed, 1 skipped** `syntheticLabMode`) и `p07-upgrade-db.test.ts` (**2 passed**).
   - **Итоговый вердикт кода `P07-06` (`06a` + `06b` + `06c`):** **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)** в изолированной композиции `T` (изменения в рабочем дереве, коммит ожидает явной приёмки владельца).

## 16. Раунд 17 — разбор и устранение замечаний внешнего аудита (04.12.2026, `PASS`)

По итогам внешнего аудита проверены и устранены все **8 `MUST`**, **9 `SHOULD`** и **6 `NIT`** (часть `EXCLUDED` из `SHOULD-05` уже присутствовала и дополнительно расширена на запрещённые контроллеры, маршруты и outbox-маркеры `P07` в `R`):

1. **Устранённые `MUST-01`..`MUST-08`:**
   - **`MUST-01` (`apps/web/app/crm/requests/[id]/request-card.tsx`):** в `<RequestMessages>` передаётся `{ etag: \`"v\${String(card.version)}"\`, csrf: card.staffCsrf }` (вместо `card.commandEtag`), работает и при `commandEtag === null`.
   - **`MUST-02` (`apps/web/app/crm/preliminary/{preliminary.tsx,client.ts}`):** удалены литералы `'MANUAL_INTAKE'`/`'PHONE_GIVE'`, добавлены операторские RFC UUID поля `evidenceId` и `phoneEvidenceId`, `phonePermission: true` в `contact` для `redeemPreliminary` и `createPhoneIntake`, а `address`/`appliance`/`fault` в `createPhoneIntake` переведены на закрытые структуры `P05Address`/`P05Appliance`/`P05Fault`.
   - **`MUST-03` (`apps/web/app/client/{client.ts,client-views.tsx}`):** `readClientMessages` ожидает и валидирует `ClientMessageView[]` вместо `{ items }`, в `client-views.tsx` вызов исправлен на `setMessages(await readClientMessages(...))`.
   - **`MUST-04` (`apps/web/app/client/{client.ts,client-views.tsx}`):** в `openIntakeDraft` добавлен обязательный `proof` (`P07ChannelProof`); подключены операции `04c` (`createFileIntent`, `readFileMetadata`, `claimFileRead`, `streamFileContent`, `detachFile`); кнопки `selectedCard.allowedCommands` диспетчеризуются по команде (`SendClientMessage`, `UploadRequestFile`, `DetachRequestFile`, команды без payload); добавлено подтверждение `confirmNumberPrompt` в D80 для **обоих** состояний `OPEN` и `DISMISSED`; заглушка обслуживания проверяет `CHANNEL_NOT_READY` (`409`), `NOT_READY` и `503` (вместо несуществующего `'MAINTENANCE'`).
   - **`MUST-05` (`p07-06-preliminary-http.test.ts`, `p07-06-contact-tasks-http.test.ts`, `p07-06-card-origin.test.ts`, `p07-06-client-views.test.ts`, `apps/web/tests/p07-06-views.test.ts`):** убраны неполные/лишние моковые поля (`branch`, неполный `contact`), подключена реальная валидация `decodeP05ManualRequest`/UUID и `clientFiles` (`04c`), проверена HTTP-фильтрация истёкшего `MANUAL_INTAKE` на `GET /api/v1/crm/contact-tasks`, `bindingState` после `CONSENT_CHANGED`/`NUMBER_CHANGED`, `readRequestCard` контракт, `requestHandle !== null` vs `null` в `contact-tasks/open`, `citySelectionRequired === true` + nullable период в `callback-context`, а также функции Web-клиентов и `<RequestTable showSource>` (`11` тестов в `apps/web/tests/p07-06-views.test.ts`, без изменения `p06-client.test.ts` `42/42`).
   - **`MUST-06` (`apps/api/tests/p07-06-maintenance-order.test.ts`):** исправлен порядок аргументов `applyChannelSubmit(client, ports, submit)` и свойство `channel: acc.context`, проверена реальная сериализация через `(2) p07_connection_lock_key` с `SetChannelMaintenance(ON)` без `TypeError` и `40P01`.
   - **`MUST-07` (`apps/api/tests/p07-06-maintenance-order.test.ts`):** заглушка заменена сквозным выполнением `createNotificationHandlers` (`'DEFER'` без терминального `FAILED`/`CHANNEL_NOT_READY`, обход обслуживаемого резерва на здоровый, `'DEFER'` на `!reserveAttempt` и `handleGroupCopyPhaseA`), а гонка DAG расширена до 5 сторон (`Revise`, `Suspend`, `RequestReadinessChecks`, `PublishChannelCatalog`, `SetChannelMaintenance`).
   - **`MUST-08` (`apps/api/tests/p07-06-migrations-db.test.ts`):** добавлена реальная проверка `pg_dump --format=custom` / `pg_restore` для таблиц `040`–`042` в одноразовую БД с проверкой сохранности данных/указателей, триггеров `23514`, составных FK `23503`, `has_table_privilege = false` по всем 17 таблицам и совпадения `readP07Metadata` / `probeP07Family`.

2. **Устранённые `SHOULD-01`..`SHOULD-09` и `NIT-01`..`NIT-06`:**
   - **`SHOULD-01` (`journal.ts`, `connection-commands.ts`):** `tryLockConnectionAggregate` выполняет проверку `replayed()` до `404 CHANNEL_EVIDENCE_NOT_FOUND` (повтор `Idempotency-Key` с несуществующим `{id}` отдаёт `409 CHANNEL_EVIDENCE_CONFLICT`).
   - **`SHOULD-02` & `NIT-05` (`prisma/schema.prisma`, `legacy-readiness.ts`):** добавлен `@unique(map: "channel_readiness_run_key")` на `ChannelReadinessCheck.runId`, явные имена `map:` на FK `040`–`041` без изменения SQL миграций, обновлён комментарий `P07_CATALOG_PIN`.
   - **`SHOULD-03` (`card/store.ts`, `card/notifications.ts`):** в схеме `S3` (`isP07 && !hasChannelRequests`) `readCard` отдаёт `contactRevisionId: null`, а `readStaffUndeliveredNotifications` возвращает `{ items: [] }` до обращения к отсутствующим таблицам `05`.
   - **`SHOULD-04` (`contact-tasks/client.ts`, `client/{client.ts,client-views.tsx}`):** внедрены `boundedResponseText` / `boundedResponseBytes` и закрытые декодеры ключей; `<pre>{JSON.stringify(groupInfo)}</pre>` заменён структурированным рендером группы и уведомлений.
   - **`SHOULD-05` (`p05-release-composition.test.ts`):** расширена проверка запрещённых маршрутов, контроллеров (`ChannelAdminController`, `PublicCustomerChannelsController`, `ClientHistoryController`) и outbox-маркеров `P07` в release-сборке `R`.
   - **`SHOULD-06` / `SHOULD-07` / `SHOULD-08` (тесты `06a`/`06b`):** добавлены SQL-проверки 4 CHECK-состояний `channel_live_acceptance_runs`, повторного отзыва `REVOKED` (`23514`), несовпадения окон копий, отзыва D/C-live, `FAIL` после `PASS` в C-live, `Revise` → `ABORTED`, `/abort`, конкурентных `CreateOptionDraft`/`RevokeLive`, `preBound`, `processAndPublishClientFile` под maintenance, полной гонки `submitForm` + `issue/claim/confirm`, неизменности 6-мес. окна Б3.1 (`issueLinkConfirmation`), `CHANNEL_VK`, `<RequestTable showSource>` и порядка «аудит строго до расшифровки».
   - **`SHOULD-09` (`INDEX.md`, `README.md`, `ROADMAP.md`, `SUBTASKS.md`, `P07-PLAN.md`, `API.md`, `DATABASE.md`):** статусные описания и статус приёмки документов `P07-06` синхронизированы по `docs/INDEX.md`.
   - **`NIT-01`..`NIT-06`:** `CHANNEL_LAST_OFFER_GUARD` в dry-run `validateChannelPublication` (`option-commands.ts`), отказ на дубли query-ключей (`channels/admin/http.ts`), переиспользование `accelerateDeferredNotifications` (`connection-commands.ts`), удаление исходящего `X-Staff-CSRF` и отклонение неожиданных `If-Match`/`Idempotency-Key` (`requests/intake/http.ts`), regex-проверка `savepoint` в `notifications/locks.ts`.

3. **Результаты проверок (после финальных правок):**
   - `corepack pnpm run lint` (`--max-warnings 0`): **PASS** (`0` ошибок, `0` предупреждений).
   - `corepack pnpm run typecheck`: **PASS** по всем workspace-пакетам (0 ошибок).
   - `verify.mjs`, `p04-verify.mjs`, `p05-verify.mjs`, `inventory-check.mjs` (`34/34`), `web build`, `miniapp build` и release-компиляция API (`tsc -p tsconfig.build.json`): **PASS**.
   - P06 database-free gate (`p06-registry`, `p06-gap-unit`, `p06-client`): **154 passed, 0 skipped**.
   - `p05-release-composition`, `p07-06-authz` (web), `p07-06-views` (web), `production.test.ts`, `foundation.test.tsx`, `tooling.test.ts`: **6/6 файлов, 43 passed, 0 skipped**.
   - Все `22` сьюта `p07-06-` (`20` в API + `2` в Web, `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`): **121 passed, 0 failed, 0 skipped**; `p07-profile-db` + `p07-upgrade-db`: **15 passed, 1 skipped** (`syntheticLabMode`).
   - Полный прогон `vitest run p07-` (`--maxWorkers 1`, CI-флаги): **101/102 файлов passed, 1 skipped (`p07-restore-db`), 737 passed, 2 skipped (`739` всего)**; пин в [`.github/workflows/ci.yml`](../.github/workflows/ci.yml#L387) обновлён до **`739`**.
   - **Итоговый вердикт:** **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)**.

## 17. Раунд 18 — устранение замечаний повторного внешнего аудита (04.12.2026, `PASS`)

Проверены и закрыты все **3 `MUST`**, **5 `SHOULD`** и **6 `NIT`** повторного отчёта:

1. **Устранённые `MUST-01`..`MUST-03`:**
   - **`MUST-01` (Gitleaks 8.30.1, `node infra/ci/secrets.mjs`):** высокоэнтропийные тестовые литералы `CSRF_SECRET` и `'wrong-claim-secret-0123456789'` в `p07-06-evidence-commands.test.ts`, `p07-client-projection-http.test.ts` (строка 1796), `p07-06-card-origin.test.ts`, `p07-06-preliminary-http.test.ts`, `p07-06-registry-source.test.ts`, `p07-06-contact-tasks-http.test.ts` и `p07-06-views.test.ts` заменены на выражения нулевой энтропии (`'c'.repeat(32)` / `'w'.repeat(32)` / `'s'.repeat(32)`). Подтверждён чистый прогон `gitleaks 8.30.1` через `infra/ci/secrets.mjs` (`status: "passed"`, `0` находок по `967` файлам репозитория).
   - **`MUST-02` (`p07-06-preliminary-http.test.ts`, `p07-06-contact-tasks-http.test.ts`, `p07-06-client-views.test.ts`):**
     - В `p07-06-preliminary-http.test.ts` и `p07-06-contact-tasks-http.test.ts` самописные стабы `service` и `phoneReplayStore` заменены на реальный экземпляр `RequestIntake` с PostgreSQL `GuardedPool`, `FormSessionService`, `AuthorizationService`, `PayloadKeySlots`, реальным `StaffEvidencePort` (`confirmEvidence`, `403`, `503`), `DO_NOT_CALL`, `bindPhoneRequestEndpoint`, реальной идемпотентностью в БД и проверкой S3 (`hasChannelRequests = false` → `{ items: [] }`).
     - В `p07-06-client-views.test.ts` подключены реальные `confirmNumberPrompt` (`POST .../number-prompts/:id/confirm` на `OPEN` и `DISMISSED`) и `clientMessages` (`GET .../requests/:handle/messages`).
   - **`MUST-03` (`p07-fixture.ts`, `p07-06-maintenance-order.test.ts`, `p07-06-request-offers.test.ts`):** добавлен `runtimePoolMax` в `startP07Database` (`8` для 5-сторонней гонки в `p07-06-maintenance-order.test.ts`, `10` для 7-сторонней гонки в `p07-06-request-offers.test.ts`, по умолчанию `4`), исключив голодание пула до `BEGIN`; на отклонённых промисах проверяются доменные ошибки `ChannelAdminFailure` / `RequestFailure` без `TypeError` и `40P01`.

2. **Устранённые `SHOULD-01`..`SHOULD-05` и `NIT-01`..`NIT-06`:**
   - **`SHOULD-01` & `NIT-01` (`apps/web/app/client/client.ts`, `apps/web/tests/p07-06-views.test.ts`):** удалён неиспользуемый экспорт `sendClientMessage`; `readCurrentNumberPrompt`, `readOpenContactTasks`, `readCallbackContext`, `readGroupHistory`, `getVisibilitySettings`, `updateVisibilitySettings`, `getNotificationSettings`, `setReserveNotifications` переведены на строгие закрытые декодеры `exactRecord` с отклонением лишних ключей и `FORBIDDEN_INTERNAL_FIELDS` (+ негативные тесты).
   - **`SHOULD-02` (`apps/api/tests/p07-06-maintenance-order.test.ts`):** добавлен end-to-end тест второй ветки `'DEFER'` в `handleReservePhaseA` при уже существующей строке `RESERVE` (`state = 'PENDING'`, `in_flight = false`) и переводе резерва в `maintenance`.
   - **`SHOULD-03`, `SHOULD-04` & `NIT-05` (`apps/api/tests/p07-06-migrations-db.test.ts`, `docs/P07-06-AUDIT.md`):** в `runPgArchive` добавлена проверка версии `18.x` перед выбором локального клиента `PATH`, убран `-e PGPASSWORD=...` из аргументов `docker exec` (использование socket trust + `PGUSER`) и санитизированы сообщения об ошибках; перед `pg_dump` дополнительно засеяны активный `'DRAFT'`, отозванная `D` (`supersedes_id`) и отозванная `C-live` (`revokes_id`) с проверкой их сохранности и ограничений `23505`/`23514`/`23503` после `pg_restore`; исправлена опечатка порядка аргументов `applyChannelSubmit(client, ports, submit)` в §16.
   - **`SHOULD-05` & `NIT-06` (`docs/API.md`, `docs/P07-06-CONTRACT.md`, `docs/P07-06-SPEC.md`, `docs/DECISIONS.md`):** статус `P07-05`/`P07-06` в `docs/API.md:475` и шапки `P07-06-CONTRACT.md` / `P07-06-SPEC.md` приведены к `docs/INDEX.md`; уточнены перекрёстные ссылки `API.md` (`§11.7`, `§11.9`); добавлен завершающий `\n` в `docs/DECISIONS.md`.
   - **`NIT-02` (`apps/api/src/requests/intake/service.ts`):** `readStaffUndeliveredNotifications` унифицирован с `listStaffMessages` через `this.readCrmTarget(...)` (возвращает `404 NOT_FOUND` на не-UUID `requestId`).
   - **`NIT-03` (`apps/web/app/crm/contact-tasks/client.ts`):** добавлена проверка `/^[A-Za-z0-9_-]{43}$/` для заголовка `X-Staff-CSRF` (+ тест).
   - **`NIT-04` (`apps/api/tests/p07-06-evidence-commands.test.ts`):** добавлены HTTP-проверки отказа `400 CHANNEL_EVIDENCE_INVALID` при дублировании query-параметра `?purpose=...&purpose=...`.

3. **Финальная верификация (04.12.2026):**
   - `node infra/ci/secrets.mjs`: **PASS** (`gitleaks 8.30.1`, `status: "passed"`, `0` findings across `967` source files).
   - `corepack pnpm run lint` (`--max-warnings 0`): **PASS** (`0` ошибок, `0` предупреждений).
   - `corepack pnpm run typecheck`: **PASS** по всем workspace-пакетам.
   - `apps/api/tests/p06-registry.test.ts` + `p06-gap-unit.test.ts` + `apps/web/tests/p06-client.test.ts`: **3/3 файла, 154 passed, 0 skipped**.
   - `p07-06-` + `p07-client-projection-http.test.ts` (`FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`): **23/23 файла, 135 passed, 0 failed, 0 skipped** (`125` тестов в 22 сьютах `p07-06-` и `10` в `p07-client-projection-http`); пин `p07-` в [`.github/workflows/ci.yml`](../.github/workflows/ci.yml#L387) обновлён до **`743`** (`739 + 4`).
   - **Итоговый вердикт:** **`PASS` (`0 MUST`, `0 SHOULD`, `0 NIT`)**.

## 18. Раунд 19 — закрытие финальных SHOULD/NIT, исправление EPQ-блокировок и приёмка P07-06 (04.12.2026, `PASS`)

Устранены финальные **4 `SHOULD`** и **3 `NIT`**, а также обнаруженная тестом `NIT-02` гонка PostgreSQL `READ COMMITTED` EvalPlanQual (EPQ) в `journal.ts`:

1. **Исправление EPQ-блокировок (`apps/api/src/channels/admin/journal.ts`):**
   - `lockCatalogPointer` и блокирующий путь `currentPolicy(client, true)` разделены на два последовательных запроса: сначала блокируется только singleton-указатель (`channel_offer_catalog_current` / `channel_policy_current`), затем по `id` выбирается неизменяемая строка версии из свежего post-lock snapshot `READ COMMITTED`. Исключён ложный отказ `500 pointer is missing` при одновременных `PublishChannelCatalog`/`UpdateChannelPolicy` и `SetChannelMaintenance`.

2. **Закрытие `SHOULD-01`..`SHOULD-04` и `NIT-01`..`NIT-03`:**
   - **`SHOULD-01` (`apps/api/src/contact-tasks/tasks.ts`, `p07-06-contact-tasks-http.test.ts`):** `listContactTasks` безусловно скрывает `MANUAL_INTAKE`-строки при отсутствии/непередаче `ports.staffEvidence` (`else { continue; }`); добавлен HTTP-тест с `RequestIntake` без `staffEvidence`.
   - **`SHOULD-02` (`p07-06-preliminary-http.test.ts`):** `prelimStaffId` переведён на отдельную `CUSTOM`-роль без `role_permissions` (доказывает derived-only `requests.preliminary.read` по D72 без `requests.read` напрямую через HTTP, включая негативный `403 FORBIDDEN` на `redeem` и `readStaffCard`).
   - **`SHOULD-03` (`p07-06-card-origin.test.ts`, `p07-06-registry-source.test.ts`):** локальные обёртки `readCard`/`scanRegistry` заменены на реальный `RequestIntake` через `createP07GuardedPool`, `FormSessionService`, `AuthorizationService`, `createMemoryKeySlots('SYNTHETIC')`, `StaffEvidencePort` и `DashboardSnapshots`.
   - **`SHOULD-04` (`apps/web/app/client/client.ts`, `apps/web/tests/p07-06-views.test.ts`):** `decodeClientCardProjection` дополнен рекурсивной закрытой проверкой ключей (`exactRecord`) и типов во вложенных объектах и массивах (`facts`, `equipment`, `desiredTime.windows[]`, `address`, `contact`, `files[]`, `messages[]`, `timeline[]`) с отклонением лишних и `FORBIDDEN_INTERNAL_FIELDS` на каждом уровне (+ негативные юнит-тесты).
   - **`NIT-01` (`p07-06-client-views.test.ts`):** добавлена проверка UI-алиаса `POST /api/v1/client/requests/:handle/commands/SendClientMessage`.
   - **`NIT-02` (`p07-06-request-offers.test.ts`, `p07-06-maintenance-order.test.ts`):** добавлены проверки `instanceof ChannelAdminFailure` / `RequestFailure` и во вспомогательных 2-/3-сторонних гонках.
   - **`NIT-03` и приёмка `P07-06` (`P07-06-CONTRACT.md`, `P07-06-SPEC.md`, `INDEX.md`, `README.md`, `ROADMAP.md`, `SUBTASKS.md`, `P07-PLAN.md`, `API.md`, `DATABASE.md`, `CHANGELOG.md`):** обновлены ячейки `Состояние` в §1.1 `P07-06-CONTRACT.md` и статус во всех верхнеуровневых документах — этап **`P07-06` (`06a`, `06b`, `06c`, миграции `040`–`042`) принят владельцем 04.12.2026 в изолированной композиции `T`** (15/16 срезов ядра P07, `94%`; локальные коммиты ожидают отдельного указания владельца; release `R` не затронут).

3. **Верификация и приёмка:**
   - `corepack pnpm run lint` (`--max-warnings 0`): **PASS**.
   - `corepack pnpm run typecheck`: **PASS** по всем workspace-пакетам.
   - `node infra/ci/secrets.mjs` (пинованный `gitleaks 8.30.1`): **PASS** (`status: "passed"`, `0` находок).
   - P06 database-free gate (`p06-registry`, `p06-gap-unit`, `p06-client`): **3/3 файла, 154 passed, 0 skipped**.
   - Release/Web/Miniapp/Tooling (`p05-release-composition`, `production`, `foundation`, `tooling`): **4/4 файла, 21 passed, 0 skipped**.
   - Контрактные верификаторы `verify.mjs` / `p04-verify.mjs` / `p05-verify.mjs` и `inventory-check.mjs` (`34/34`): **PASS**.
   - Все `22` сьюта `p07-06-` + `p07-contact-tasks.test.ts` (`FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`): **23/23 файла, 131 passed, 0 failed, 0 skipped** (`127` тестов в `p07-06-` и `4` в `p07-contact-tasks`); пин в [`.github/workflows/ci.yml`](../.github/workflows/ci.yml#L387) обновлён до **`745`** (`743 + 2`).
   - **Статус этапа `P07-06` (`06a` + `06b` + `06c`):** **принят владельцем 04.12.2026 в изолированной композиции `T`** (без коммита до отдельного указания).


