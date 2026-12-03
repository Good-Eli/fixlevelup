# P07-03 — аудит готовности к написанию кода

**Итог: P07-03a и P07-03b приняты владельцем 03.12.2026** в изолированной композиции `T` после устранения замечаний двенадцатого прохода. Журнал ниже сохраняется как история проходов и не переписывается; датированные вердикты в нём относятся к своим ревизиям.

## Двенадцатый проход · устранение замечаний внешнего независимого аудита · 03.12.2026

**Решения владельца от 03.12.2026 (`/grill-me`):**
1. **`CancelPreliminary.reason` (замечание #2):** закрытый список кодов `('CLIENT_DECLINED','DUPLICATE','UNREACHABLE','OUT_OF_SCOPE','SPAM','OTHER')` на уровне приложения и БД (`035`); свободный текст запрещён полностью.
2. **`LINK_SESSION_MISMATCH` (замечание #5):** внутренний структурированный журнал через `ChannelLinkPorts.recordInternalAttempt` + безопасный `Logger.warn` без ПД/токенов и без записи в БД на чужих `READ`/`CONFIRM`.
3. **Условный риск T (`17737f8`):** обратная совместимость со снимками pre-acceptance `17737f8` не требуется; сохранён строгий `format_version = 1` по контракту.

**Устранённые замечания (3× P2, 2× P3):**
- **[P2] `retention.ts`:** в `PRELIMINARY_DUE` (`retentionCandidateSql` и под `lockDecision` в `decide()`) добавлена проверка `NOT EXISTS` открытых черновиков (`state='OPEN' AND purge_after > now.t`), ссылающихся на любую публикацию `intent_id`.
- **[P2] `035`, `preliminary.ts`, `service.ts`:** добавлены `PRELIMINARY_CANCEL_REASONS` / `isPreliminaryCancelReason` и `CHECK` в `035` на закрытый список `cancelled_reason`. Пересняты `P07_HISTORY_MANIFEST_DIGEST = d00b251939abafa928c733302a7c7a46d4f2ca25444d7c1244fecc81f0e1ed58` и `P07_PINS` (`metadata = 015061996793e2241425588beeb4c8cf3c64a21e5bce526f00aa42fa35a340d5`, `enforcement = 89940f0fef3a023a7261a83c1e09b751e60c5f43914902d96af4bc09710866cc`).
- **[P2] `channel-link.ts`:** добавлен `stageKeySlots` в `confirmChannelLink` — новые ключевые слоты публикуются во внешнее хранилище только после `SET CONSTRAINTS ALL IMMEDIATE` и финального `session.recheck()`, исключая сиротские слоты при отказе `CHANNEL_NOT_READY` и других откатах.
- **[P3] `channel-link.ts`:** в `candidateSnapshot` при отсутствии снимка выполняется перечитывание состояния ссылки (`LINK_EXPIRED` / `LINK_ALREADY_USED` / `LINK_CLAIM_REQUIRED`).
- **[P3] `channel-link.ts`, `service.ts`, `p05-intake-http.test.ts`:** добавлен обязательный в `ChannelLinkIntakeConfig` структурированный порт `recordInternalAttempt` (подключён в HTTPS-композиции T и к безопасному `Logger.warn` JSON-событию `LINK_SESSION_MISMATCH`) с fail-safe изоляцией ошибок приёмника — сбой журналирования сохраняет публичный `404 NOT_FOUND` и не превращает отказ в `503 NOT_READY`.
- **Тесты и CI:** добавлены 5 регрессий в `p07-preliminary-files-db.test.ts` (+1), `p07-preliminary-db.test.ts` (+1) и `p07-channel-link-db.test.ts` (+3); в `p05-intake-http.test.ts` исправлена оснастка теста `P07 03b` (изолированные `CUSTOM`-роли менеджеров, строгий порядок `staff → credentials → city` и проверки `code: 'FORBIDDEN'`); пин `p07-` в `ci.yml:387` обновлён до `403`.

## Одиннадцатый проход · устранение замечаний раунда 2 · 03.12.2026

**Устранённые замечания:**
- **035 и `request-phone-history.ts`:** в `request_effect_guard()` (`CompleteChannelLink` и `CreateRepair` by `C`) и `request-phone-history.ts` добавлен `o.created_event_id IS NULL`; `BindPhoneRequestEndpoint` в `035` требует `crev.mode = 'PHONE'`; `request-phone-history.ts` проверяет нетерминальный статус и предыдущий receipt для `BindPhoneRequestEndpoint` и `proof.number_digest = ch.candidate_digest` для `CompleteChannelLink`. Пересняты `P07_HISTORY_MANIFEST_DIGEST = 020c95d9c47a1ba830971967e1468f95f590a76d3689f362e23059f27cfe8148` и `P07_PINS` (`metadata = f7bea113da1fa67157f9fb7d83b63d457b8a5a7353721483d5409994fe4f1b37`, `enforcement = f596d2638407f8861d052129a25e081575a7dcb148e1277555e5963385df0241`).
- **03a (`channel-link.ts`):** исправлен unlocked `boundConsent` pre-check в `issueChannelLink` (`!previewConsent?.current || !previewConsent.granted`); добавлена проверка `UUID_RE.test(input.key)` в `spendClaimAttempt`.
- **03b (`authorization.service.ts`):** regex-нормализатор заменён на однопроходный лексический сканер `lexGuardSql` (запрет `E'...'`/`U&'...'`/`U&"..."`, всех `$tag$` включая не-ASCII, встроенных мутаторов/динамического SQL `lo_*`, `setval`, `nextval`, `query_to_xml*`, `pg_advisory_lock*` и чужих схем; `request-phone-history.ts` дополнен проверкой `crev.mode = 'PHONE'` для `BindPhoneRequestEndpoint`).
- **Тесты и документация:** исправлен `digestKeyId` и добавлены проверки `foundation.identity_continuations` (`ISOLATED`/`CONTINUED`) в `p07-preliminary-db.test.ts`; добавлены регрессии в `p05-role-bridge.test.ts` и `p07-channel-link-db.test.ts`; актуализированы `P07-PLAN.md`, `CHANGELOG.md`, `SUBTASKS-EVIDENCE.md`.

## Десятый проход · устранение замечаний повторного аудита (раунд 2) · 03.12.2026

**Устранённые замечания 4-поточного повторного аудита:**
- **SQL/БД и каталог (`034`, `035`, `p07-profile-catalog.ts`, `request-phone-history.ts`):** запрещена подделка `candidate_*`/`claimed_at` при переходе `ISSUED -> EXPIRED|REVOKED` (`CHECK` + `channel_link_challenges_guard`), добавлен `CHECK (length(aad_context) BETWEEN 1 AND 128)` для `channel_link_candidate_payloads`, `intake_call_codes_guard` на `INSERT` проверяет `OPEN` черновик, в `intake_preliminary_maintain` Pass 2 код обновляется до черновика под `FOR UPDATE OF p, c SKIP LOCKED`; усилен `P07_NON_C_EFFECT_COMPLETE` (полная проверка актора/статуса/цепочки `CompleteChannelLink` и актора/ревизии контакта `ConfirmPhoneCallback`); пересняты `P07_HISTORY_MANIFEST_DIGEST = d7a50e2b2971ba5f228e4442e36f3e44b8e5ddd76c95fb823e50c644c77e2a57` и `P07_PINS` (`metadata = d52a798705647e538fe17b4e7e93b39e1cc0ab9dd225ccffa129deff9508b0df`, `enforcement = 75427778f9dfe5a688bba5f0581376f7964f29dba9fe8959c695768c01411d4d`).
- **03a (`channel-link.ts`, `channel-link-envelope.ts`, `continuation.ts`, `service.ts`):** `spendClaimAttempt` проверяет `effectiveState` и сверяет полный payload/proof/intent HMAC до bypass счётчика; `decideContinuation` отвергает `AMBIGUOUS` при активном binding через `IDENTITY_CONFLICT`; `SYNTHETIC_TEST` в `claimChannelLink` переведён в fail-closed (`ports.syntheticChannel?.(...) !== true`); `issueChannelLink` переведён на порядок блокировок `connection SHARED -> legal_documents FOR UPDATE` + проверка `provider`; нормализация UUID/timestamps в snapshot, `aadOf <= 128` байт и проверка `this.hasChannelRequests` в `channelLinkConfig`.
- **03b (`authorization.service.ts`, `role-policy.ts`, `preliminary-envelope.ts`, `preliminary.ts`, `service.ts`):** `isP05ScopedWriteStatement` и `readOnlyClient` отвергают комментарии (`/*`, `--`), CTE (`WITH`), `SELECT ... INTO`, кавыченные/схемные обходы DML и вызовов процедур; `redeemPreliminary` маппит `FileLifecycleError` внутри `withP05Command` до 500; `checkReplacement` бросает `DerivedOnlyGrantError` и на `revokeP05`; `createPreliminary` валидирует `publicationIds` до `T_quota`; `bindPhoneEndpoint` проверяет `presentedProofMatches`/`request_channel_origins` до `ifMatch`; `confirmPhoneCallback` проверяет `requirePhoneWorkflow` до алиаса; строгая 2-ключевая проверка `consent` в `parseDraft`.
- **Тесты и CI:** добавлены регрессии в `p05-role-bridge.test.ts`, `p07-channel-link-db.test.ts`, `p07-effect-guard-db.test.ts`, `p07-preliminary-db.test.ts` (включая `EXISTING`/`CONTINUED`/`ISOLATED` и stale-revision), `syntheticChannel` в `p07-restore-db.test.ts`; пин `p07-` в `ci.yml:387` обновлён до `398`.

## Девятый проход · независимый аудит `main` (`17737f8`) и полный remediation · 03.12.2026

**База проверки:** `main` после merge PR #6 (`17737f8`).

**Решения владельца от 03.12.2026 (через `/grill-me`):**
1. **Gitleaks history-only исключения (`d087ebc1`, `30116ad2`):** одобрены владельцем для истории Git; зафиксировано в `infra/ci/secrets.mjs`.
2. **Миграции 034/035:** исправления внесены напрямую в файлы `034` и `035` без сдвига `036`/`037`; пересняты `P07_PINS` и `P07_HISTORY_MANIFEST_DIGEST` на PostgreSQL 18.7.
3. **Истечение кода А1.2:** черновик автоматически переводится в `EXPIRED` вместе с истечением кода в `intake_preliminary_maintain` и сразу скрывается из `listPreliminary` (обезличивание по `purge_after` через 7 дней сохранено).

**Устранённые дефекты `MUST` / `SHOULD`:**
- **034/035 и каталог P07:** `UNIQUE (event_id)` и проверка `e.resulting_version = target.version` + `target.revision` в `request_contact_attestations_guard`; проверка `current_contact_revision_id` в `request_phone_link_challenges_guard`; `REVOKE ALL FROM PUBLIC, fixlevelup_runtime` для всех новых trigger-функций (`channel_link_challenges_choice_guard`, `request_channel_origins_chain_guard`, `intake_preliminary_consumption_guard`, `intake_call_throttle_buckets_guard`); регистрация пропущенных функций в `P07_FUNCTIONS`; расширение `aad_context` до `varchar(256)`; триггер монотонности `intake_call_throttle_buckets_guard`, D66 `BEFORE TRUNCATE`/`UPDATE` триггеры на `intake_preliminary_contexts`/`payloads`, `CHECK` на `consumed_by_staff_id`, заморозка `candidate_mask`/`claimed_at` в `channel_link_challenges_guard`; синхронный `EXPIRE` кода в `quarantineUnreadableDrafts`; `CompleteChannelLink`/`ConfirmPhoneCallback` в `request-phone-history.ts`.
- **03a (`channel-link.ts`, `channel-link-envelope.ts`, `continuation.ts`, `service.ts`):** проверка актуальности `consentDocumentVersionId` и UUID на `CLAIM`; `syntheticChannel` на `CLAIM`; `readChannelLink(..., false)` без CSRF; `creatingRequest: true` в `confirmChannelLink` (обновление `identity_activity` для `EXISTING`); pre-checks (`candidateVersion`, `pairing`, non-locking `boundConsent`, `preview.status`) до `decideContinuation`; `REVOKED -> LINK_ALREADY_USED` на Confirm; `token_key_id` в `pairingChallenge`/`claimActorScope`; replay-bypass в `spendClaimAttempt`; `numberDigest` + `consentDocumentVersionId` в intent CLAIM; shared connection lock и проверка `ACTIVE`/`environment` в `issueChannelLink`; `decide('CompleteChannelLink')` и `SET CONSTRAINTS ALL IMMEDIATE` в `confirmChannelLink`; `readChannelLink` с проверкой `boundConsent`; исправление `confirmedOriginOwnership` для цепочек Б3.1.
- **03b (`preliminary-envelope.ts`, `authorization.service.ts`, `role-policy.ts`, `preliminary.ts`, `service.ts`):** `PRELIMINARY_KIND`, `PRELIMINARY_SCHEMA`, `PreliminaryEnvelopePort`, `schema`+`kind` в `aadOf`/`wrapAadOf` и строгий `parseDraft`; обязательный `receiptTarget: 'REQUEST' | 'AGGREGATE'` в `withP05Command` и усиление `isP05ScopedWriteStatement`/`readOnlyClient`; скрытие derived-only из `catalogEntry` и запрет в `revokeP05Permissions`; перевод А3-команд (`createPhoneIntake`, `issuePhoneLink`, `confirmPhoneCallback`, `cancelPhoneLink`) на `withP05` + `requests.read` + `historicalLive()`; `decide('BindPhoneRequestEndpoint')` до `ifMatch` (терминальные заявки дают `NOT_FOUND`); token+endpoint-scoped `isPhoneBindRecorded` (без оракула и обхода квоты); маппинг `FileLifecycleError` в `staffCall` (`redeemPreliminary`); `T_quota` для `CreatePreliminary` (`ISSUE_SOURCE`/`ISSUE_GLOBAL`); проверка `request_channel_origins` перед повторным `issuePhoneLink`/`bindPhoneEndpoint`; валидация `cancelPreliminary`; удаление фиктивного `CONFIRM_CALLBACK` из журнала А3.
- **Тесты и CI:** добавлены тесты populated upgrade `033 -> 034/035`, `035` SQL guards, квот `ISSUE_*`, D76 `EXISTING`/`ISOLATED`/terminal, `PRELIMINARY_KIND`/24-char env, `CLAIM` `consentDocumentVersionId`, `EXISTING` `identity_activity`, `pairing` до `decideContinuation`, `REVOKED` ссылки, динамики `requests.preliminary.read`, а также кейсы в `p05-intake-http.test.ts`; в `.github/workflows/ci.yml` добавлен `id: p07-verify` в зависимости и финальный gate, пин `p07-` обновлён до `396`.

## Восьмой проход · разбор реального CI run и исправление ошибок sharding · 03.12.2026

**Проверенный запуск:** [46941223801](https://github.com/Good-Eli/fixlevelup/actions/runs/46941223801), checkout SHA `5ac676e9d412ca759f08a00d090fc75499afc0fc`. На момент повторной проверки вершина ветки — `27f7c8b481fd7d3073fdd00d970029c62d4949f5`; между проверенным SHA и этой вершиной были только документационные коммиты. `main` не изменялся.

**Фактические причины FAIL:**

| Область | Наблюдение в run | Причина |
|---|---|---|
| P05 matrix — шесть state/CITY shards | Vitest собрал **49** assertions; state shard показывал 2 passed / 47 filtered, CITY shard — 3 passed / 46 filtered. Все эти shards затем отвергнуты checker | В проходе 7 inventory был ошибочно закреплён на 53. Это моя ошибка статического пересчёта: checker не соответствовал реальному collection |
| P05 normative-staff | Упали четыре role-phase теста: ADMIN GLOBAL, ADMIN CITY, MANAGER CITY, CUSTOM CITY | На первом run SHA `5ac676e` `phaseTag` был ограничен 12 символами; после расширения до 32 следующий run `47037201020` дошёл до `RequestOfferFixture.attach`, где `SCHEMA_NAME` всё ещё разрешал только 1–16 символов суффикса. `Invalid offer fixture schema name` возникал до RBAC assertions. Исправлен второй validator до 40 символов; максимальное полное имя остаётся 58 байт, ниже лимита PostgreSQL 63 |
| Linux proof, Linux integration, P06 quality gate | ESLint: `p05-http-matrix-proof.ts:398:9`, `no-unnecessary-condition` | После cast к `keyof typeof roleMatrix` проверка `role !== undefined` типами считается невозможной. Из-за общего lint шага остальные команды этих jobs не дошли до полноценного запуска |
| P05 migration/API wire | `exact runtime/OpenAPI problem code and status parity` | Runtime уже содержал пять публичных P07 `LINK_*` кодов, а OpenAPI `PROBLEM_STATUS` не был обновлён |
| Security scan | Run `47037124532` локализовал один `generic-api-key` в tree и history | Оба совпадения указывали на один и тот же синтетический UUID в `apps/api/tests/p07-channel-link-unit.test.ts:72`, исторический commit `d087ebc1`. Это тестовый UUID, не credential; текущий UUID заменён, старый blob закрыт точным history-only exception с SHA-256. Чистый scan ещё должен быть подтверждён на новом SHA |
| P05 acceptance и candidate freeze | Jobs завершились отказом после matrix failure | Это downstream-защиты; не самостоятельные assertions |

**Что прошло:** отдельные P05 full opt-in integration и Browser proof jobs завершились success. Это не компенсирует перечисленные FAIL и не является приёмкой P07-03.

**Исправления в этой редакции ветки:**

1. Matrix checker и его unit fixtures синхронизированы с фактическим inventory **49**, exact selected titles и прежними правилами отказа при пропусках/лишних passing tests сохранены.
2. Допуск `phaseTag` увеличен с 12 до 32 символов; после следующего run обнаружено и исправлено второе ограничение `SCHEMA_NAME` в `p05-offer-fixture.ts` (16 → 40 символов). Максимальное полное имя — 58 байт, ниже лимита PostgreSQL в 63 байта.
3. Для role map используется runtime guard `Object.hasOwn`, без невозможной для TypeScript проверки после type assertion.
4. В OpenAPI добавлены те же пять `LINK_*` кодов и HTTP statuses, что уже есть в runtime.
5. Secret scanner сохраняет только диагностические поля `file/line/rule` и commit для history scan. Найденный UUID — синтетический test input, заменён в текущем tree; добавлено строгое history-only исключение по точному commit/path/line/rule/blob SHA-256. Regression tests подтверждают, что `Secret` и `Match` не попадают в отчёт.
6. Два старых deep-equality теста `classifyScan` адаптированы к новому диагностическому полю `locations`; отдельно проверяется его безопасная форма.

**Gitleaks finding классифицирована:** repo/history report указывали на один и тот же источник — `apps/api/tests/p07-channel-link-unit.test.ts:72`, history commit `d087ebc1bdd9cc75bd38d777187500b4e2aa7a53`. Строка содержала синтетический UUID `ffffffff-6a1b-4c56-9f8e-3c2d1a4b5c6d`, не credential. В текущем tree он заменён на другой валидный UUID без длинной повторяющейся hex-последовательности. Для исторического blob добавлено отдельное history-only исключение, строго привязанное к commit/path/line/rule и SHA-256 `23f865f5467ec9b79aeb6feef75f1e79b149a21733c7f46b3c2c7c7befd6c38a`; оно не распространяется на working tree, другие commits или копии файла.

**Owner approval:** третье history-only исключение — предложение по точному историческому synthetic test UUID, а не уже полученное одобрение владельца. Оно не применяется к текущему дереву и другим commits. Требуется явное подтверждение владельца перед приёмкой security gate.

**Открытый блокер:** Gitleaks должен повторно пройти на новом exact SHA. Исключение уже классифицировано по содержимому как test-only false positive, но чистый результат сканера пока не доказан.

**Последующий run `47037201020` на предшествующем SHA `0aa57f7` подтвердил два дополнительных инфраструктурных дефекта: offer fixture schema suffix 16 символов и два старых deep-equality ожидания без `locations`. Оба исправлены на текущем candidate вместе с классификацией Gitleaks false positive.** Новый exact-SHA run для текущей вершины ещё не завершён; P07-03a/03b не приняты до полного Gate, чистого secret scan, миграций/restore, P07 DB, HTTPS matrix, lint/typecheck/build и browser proof.

## Седьмой проход · CI cancellation, stale matrix checker и safe sharding · 02.12.2026

**Срез:** CI implementation bf73fc2815260b389ff41d581f363a0201714003; прикладные A1/A3 token-order remediation остаются на a4a2f8e3. Ветка всё ещё требует exact-SHA Gate.

**Разбор run 46935453619 (HEAD e7b41b8).** Весь workflow завершился cancelled; все основные jobs имели результат cancelled. Задание P05 acceptance прочитало MATRIX_RESULT=cancelled и упало на защитном test ... = success. Freeze получил cancelled для обязательных dependencies и отказался создавать manifest; upload закономерно не нашёл файлов. Это не assertion failure. Run длился примерно 10 мин 56 с от старта до завершения. GitHub API не сообщил инициатора отмены. В workflow cancel-in-progress: false, поэтому автоматическое вытеснение выполняющимся запуском по concurrency-group не подтверждено.

**Новая находка CI-02.** После изменения нормативной матрицы p05-matrix-results.mjs и его unit fixture остались на старом контракте: три состояния, одна общая роль-фаза, полный inventory 42. Новый тестовый файл содержит шесть witness-фаз, четыре role-фазы, отдельные F-origin формы и inventory-проверку; всего 53 теста. Старый checker гарантированно отказал бы новому shard даже при успешных assertions. Исправлено: inventory 53 и точные наборы заголовков для трёх state-shard и одного staff-shard; unit fixture синхронизирован.

**Основание для распараллеливания.** Исторический успешный run [46692797016](https://github.com/Good-Eli/fixlevelup/actions/runs/46692797016), commit b9a422c6, выполнил шесть normative HTTPS-сценариев за **634,50 с** (42/42 inventory, 6 PASS, 36 filtered). Это доказывает, что нормативная HTTPS-проверка — реальный bottleneck.

**Изменение топологии CI.** Один нормативный job заменён четырьмя независимыми shard:
- normative-state-a/b/c: по две state-фазы, три свидетеля в каждой;
- normative-staff: inventory, четыре роли, четыре F-origin формы, denials и F-01;
- три прежних CITY-RBAC shard сохранены. Итого 7 matrix jobs, max-parallel: 7;
- каждый shard создаёт собственную PostgreSQL lab. F-01 и catalog measurement выполняются только в normative-staff, без повторного запуска в каждом shard;
- внутри одного lab оставлен --maxWorkers 1: shared Vitest hooks/DB fixtures не распараллеливаются, чтобы не создать гонки очистки и общих таблиц.

**Статический пересчёт:** 21 phase в test driver; нормативная часть покрыта 6 + 4 + 1 + 1 + inventory = 13 тестами; CITY-RBAC — 9 тестами / 432 oracle cells; полная матрица HTTPS содержит 53 теста, из которых на отдельный shard выбираются только закреплённые titles. Ожидаемые пороги workflow — 385/385 P07 DB и 51 passed / 53 total / 2 intentionally skipped для полного HTTPS suite. Это pins, а не фактические результаты нового запуска.

**Статус:** точные заголовки скрипта, regex-фильтры workflow, количество shard и inventory unit fixture сверены статически. Exact-SHA Actions run для bf73fc пока отсутствует; новые shards, checker и P07 код динамически не прошли. P07-03a/03b не приняты. Предыдущий run 469354 отменён, не завершился тестовым FAIL.

## Шестой проход · перепроверка полноты HTTPS-матрицы · 02.12.2026

**Срез кода и CI inventory:** `e178ea277df25b86673202efe23a45f6c741af0f`; ветка на этом снимке опережает `main` на 52 коммита, отставания нет.

При независимой повторной сверке первой версии remediation CI-01 обнаружена ошибка самого разбиения: четыре исходных F-origin create cases оказались пропущены, а создание для ролей MANAGER/CUSTOM запускалось под SYSTEM ADMIN. Это было бы ослаблением исходного набора, поэтому предыдущая редакция разбиения не считается достаточной.

**Исправлено:**
- MANAGER и CUSTOM создают свои пять форм под собственными principals; ADMIN GLOBAL и ADMIN CITY также используют свои principals.
- Ролевые фазы содержат 5 ячеек ADMIN GLOBAL и по 13 ячеек ADMIN CITY, MANAGER CITY и CUSTOM CITY.
- Четыре F-origin формы вынесены в отдельную фазу `forms-f` — 4 ячейки восстановлены.
- Инвентарный assertion доказывает `5 + 13×3 + 4 = 48` ролевых/F-origin ячеек. Восемнадцать state-свидетелей по-прежнему разбиты на шесть фаз по три; CITY-RBAC matrix остаётся 432 ячейки.
- Строгий CI pin синхронизирован с итоговым inventory: **51 passed / 53 total / 2 skipped**. P07 DB pin — **385/385**. Это ожидаемые пороги workflow, а не результаты нового запуска.

**Статус:** фазовая структура и суммы статически сверены; GitHub Actions для SHA `e178ea2` не создал run, commit statuses отсутствуют. Следовательно, тесты, PostgreSQL, lint, typecheck, builds и browser proof на этом SHA всё ещё не исполнены. P07-03a/03b остаются не приняты. Этот проход исправляет неполноту предыдущего remediation и заменяет его показатели 50/52 на итоговые 51/53.

## Пятый проход · аудит implementation candidate · 02.12.2026

**Срез кода:** `a4a2f8e3f4308904f1498cb1d6c53b9d0c0c174a` (ветка `p07/channel-identity-2026-12-01`). Исходный implementation candidate 03a/03b — `d087ebc1bdd9cc75bd38d777187500b4e2aa7a53`. Ветка опережает `main` на 44 коммита, отставания нет. `main` не изменялся.

**Вердикт: исправления внесены; P07-03 НЕ ПРИНЯТ.** Это статический аудит реализации и разбор старого CI failure. На срезе `a4a2f8e` нет нового GitHub Actions run и нет commit statuses; dynamic PASS не заявляется. Исторический четвёртый проход ниже относится только к принятию документов, не к коду.

### Находки и исправления

| ID | Находка | Исправление |
|---|---|---|
| **CI-01** | Старый run [46761603374](https://github.com/Good-Eli/fixlevelup/actions/runs/46761603374), job `143051358924`, commit `4fca2d7`: P05 HTTPS suite — 43 теста, 40 passed / 1 failed / 2 skipped. Упал `F normative HTTPS matrix: lawful states 2/3` с `P05 HTTPS matrix work deadline reached`. Фаза из 6 свидетелей потратила около 275,8 с при внутреннем пороге 275 с; тест завершился примерно на 0,8 с позже защитного deadline. В том же job P07 DB/restore прошёл отдельно: 26 файлов, 243/243 теста. | Матрица разделена на 6 фаз по 3 свидетеля вместо 3 фаз по 6; четыре ролевых группы теперь отдельные bounded-фазы. Состав и сумма проверяемых ячеек сохранены. CI inventory обновлён с 44/46/2 до 50/52/2 (passed/total/skipped). Это исправляет перегруженную фазу, а не ослабляет assertions или увеличивает deadline. |
| **A3-01** | `bindPhoneEndpoint` возвращал `LINK_CONFIRMATION_REQUIRED` / `CONSENT_REQUIRED` до проверки invitation token. Неверный токен позволял отличить отсутствие согласия от отсутствующей/чужой ссылки. | Перенесена проверка ID + token перед отказами по consent/terms. В DB-регрессии добавлены случаи неверного токена одновременно с отсутствием terms acceptance и версии согласия; оба обязаны вернуть `NOT_FOUND`. Валидный токен без terms по-прежнему получает `LINK_CONFIRMATION_REQUIRED`. |
| **A1-01** | В экспортируемом `claimChannelLink` проверка configured channel environment стояла до HMAC token, вопреки token-first инварианту контракта и комментарию функции. Сервис дополнительно проверял токен в отдельной quota-транзакции, поэтому это не было причиной старого CI failure, но внутренняя операция не соблюдала собственную границу. | Environment-проверка перенесена после проверки ссылки, токена и provider/connection. Регрессия доказывает: неверный токен при несовпадающем environment даёт `NOT_FOUND`; валидный токен с таким environment — `CHANNEL_NOT_READY`. |

### Объём статической проверки

Проверены A1 Issue/Read/Claim/Confirm, A1.2 Create/List/Match/Cancel/Redeem, A3 CreatePhoneIntake/ConfirmPhoneCallback/IssuePhoneLink/BindPhoneRequestEndpoint/CancelPhoneLink; composition/service authorization, городские и capability-проверки; миграции 034/035 и DB-тесты; P05 matrix proof, её test driver и CI result pin. Дополнительно сверены одноразовые токены, durable quota boundaries, idempotency/replay, ETag/revision checks, encrypted candidate/draft snapshots, consent/evidence chain, workflow actor/effect guards, city scope, rollback/restore test coverage.

### Что ещё не доказано

- На новом code SHA `a4a2f8e` GitHub Actions не создал run; `fetch_commit_workflow_runs` и commit-status list пусты. Workflow объявляет `push` для всех веток, но фактической проверки этого SHA нет.
- Не выполнены на этом SHA PostgreSQL migration/restore, P07 DB suites (пин 385), HTTPS matrix (50 passed / 52 total / 2 skipped), lint, typecheck, builds и browser proof. Существующий старый run не заменяет exact-SHA Gate.
- 03a/03b остаются unchecked в [P07-PLAN](P07-PLAN.md); P07 остаётся 5/16 принятых срезов. Нет owner acceptance, подключения реальных Telegram/VK/MAX адаптеров, live-доказательств, миграции рабочей БД или перехода в release composition R.

**Итог:** три подтверждённые находки исправлены в указанной ветке. До запуска полного Gate на конечном SHA и отдельной приёмки владельцем нельзя объявлять P07-03 или его 03a/03b завершёнными.

## Четвёртый проход · 02.12.2026 · независимый аудит gpt-6.2-sol

**Итог: PASS. Документация P07-03 принята владельцем 02.12.2026.**

Хронология прохода: аудитор вернул **FAIL** с 8 MUST и 3 SHOULD в редакциях контракта 0.4 / спецификации 0.5. Все MUST устранены; повторные проходы той же модели закрывали находки итеративно (последние — форма ветви `CompleteChannelLink` в `request_effect_guard`, транзакции `T_quota`/`T_match`, колонки `created_event_id`/`consumed_event_id`, allowlist акторов). Финальный проход дал **PASS** по O3–O8, U2 и U6 без новых MUST; два не блокирующих SHOULD (имя `consumed_event_id` в строке DDL 034 и пометка исторических ссылок на строки) также устранены. Итоговые редакции: [контракт 1.0](P07-03-CONTRACT.md), [спецификация 1.0](P07-03-SPEC.md).

Аудит выполнялся read-only: файлы не менялись, тесты и БД не запускались, доказательства статические. Приёмка документов **не разрешает** начинать код — нужен отдельный прямой указ владельца на срез 03a/03b.

**О ссылках на строки.** Номера строк в таблицах этого отчёта относятся к ревизиям документов и кода на момент соответствующего прохода; после правок контракта они не пересчитываются. Исторические записи ниже сохранены как есть, актуальные утверждения — только в текущих редакциях контракта и спецификации.

| ID | Находка аудитора | Как закрыто | Решение владельца |
|---|---|---|---|
| **O3** | `MatchPreliminary` одновременно «только чтение», пишет аудит до раскрытия и инкрементит счётчик; у неизвестного кода нет города для `MATCH_CITY` | Введён третий путь `withP05ScopedCommand` (точный набор кодов, без receipt, но с закрытым набором служебных записей) **только для Match**; отмена переведена в обычную `withP05Command`, потому что меняет состояние. Зафиксирован порядок: инкремент бакетов `intake_call_throttle_buckets` → аудит в `intake_preliminary_match_attempts` → commit → только затем раскрытие. Город попытки берётся из авторизованного CRM-селектора, город записи сверяется отдельно | D72 |
| **O4** | `p05GrantableScopes` разрешает **хранимый** CITY-грант; SQL-guard после правки трёх списков всё ещё пропускает INSERT для ADMIN/CUSTOM; тесты пинят семь кодов и сеют весь массив | Код объявлен derived-only: `p05GrantableScopes` → `[]`, запрет хранения CHECK/триггером, `effectiveP05Grants` не читает его строки, производная ветвь включается только активной записью каталога. Перечислены регрессии `p05-role-bridge`, `rbac-authz`, `p05-intake-http`, `p06-gap-{db,http}` и правило их правки | D71–D72 |
| **O5** | «Чужой/неизвестный не различаются», но таблица назначает `LINK_SESSION_MISMATCH` именно чужой ссылке; код входит в тело ответа; «сброс кандидата» не определён | Чужая и несуществующая ссылка дают одинаковые статус, `code` и тело — существующий `NOT_FOUND`. `LINK_SESSION_MISMATCH` остаётся внутренним маркером и в публичный словарь не входит. Ветвь «после сброса кандидата» удалена как недостижимая | — |
| **O6** | «`CompleteChannelLink` меняет только `decision`» оставляет `awaitDependency: DEP_CHANNEL` у исполнимой строки, что противоречит типу и регрессии | Задана точная замена формы: прежняя позиция, `decision: 'EXECUTABLE'`, `awaitDependency: null`, перенос имени из `LateCommandName`/`LATE_COMMANDS` в `CommandName`, `LATE_COMMANDS` = 48 | — |
| **O7** | Одновременно `wrapped_dek` в БД и managed-слот, который надо удалить; managed-порт не умеет удалять; AAD жёстко `p05/payload/v1`; `PAYLOAD_KINDS` закрыт дважды; нет purpose для HMAC кода | Конверт объявлен собственным неменеджируемым: `preliminary-envelope.ts`, собственный AAD `p05/preliminary/v1`, единственный источник обёртки — таблица, managed `PAYLOAD_KINDS` не расширяются, удаление слота не обещается. Добавлен `PRELIMINARY_CODE_HMAC`, описаны purge, ротация и restore | — |
| **U2/А3** | «Текущая идентичность заявки» не определена для первого присоединения; origin-guard требует открытый период, что противоречит `ISOLATED`; запрет `CREATED` исключает нового клиента | Владелец решил: неизвестный номер создаёт новую историю (D75), известный идёт по правилам P07-02 (D76). `ISOLATED` — законный исход. Исключение 032 для C `CreateRepair` явно перенесено в цепочку А1/А3 без второго открытого периода | D75–D76 |
| **O8** | Guard патчил 031, а действует тело 032; fallback 031 — про лишние `phone_permission_events`, а не про неизвестную команду; ветви не обеспечивают `same`, STAFF не запрещает terminal, C-проверка `consent_id IS NOT NULL` тавтологична; snippet ссылался на несуществующие колонки | База исправлена на 032. Ветви используют только фактические колонки (`details->>'status'`, `resulting_version`/`row_version`, `consent_records.source/action/supersedes_id`, `origin.proof_id/endpoint_id`), сами отвергают `phone_permission_events` до общего fallback, привязывают attestation к `NEW.id`, сверяют цепочку proof → invitation → attestation → origin → живое согласие. Добавлены обратные guard; fallback сохранён | — |
| **U6** | Сценарии требуют одноразового сопоставления, контракт разрешает повторный `Match`; `CANCELLED` предписан, но команды отмены нет; D12 допускает зону | Зафиксировано: сопоставление повторяемо и аудируется, конвертация одноразова. Добавлена `CancelPreliminary` с полномочием, ключом и If-Match; перечислены все легальные терминальные триггеры. D12 уточнён: очередь единая на город | — |

**SHOULD, тоже закрыты:**

- [спецификация](P07-03-SPEC.md) — ссылка `#L376` вела к `CancelRequest`; исправлена на [registry.ts:393-396](../apps/api/src/requests/workflow/registry.ts#L393). Исторические ссылки в этом отчёте относятся к прежним ревизиям и не пересчитываются.
- [ci.yml:376](../.github/workflows/ci.yml#L376) пинит число дважды (`243 --total 243`); [smoke-инвентарь](../infra/p0305-browser-smoke/launch.mjs#L60) использует длины цепи миграций, а не `--total 180`. Формулировка исправлена: обновляются оба аргумента теста и отдельно `EXCLUDED_P07_MIGRATIONS`/длины.
- Основание проверяется **до** декодирования ПД, а `Match`/`Redeem` перепроверяют живое согласие и fence — это закреплено в контракте и [операциях](P07-OPERATIONS.md#а12-и-а3-самостоятельный-звонок).

**Что аудитор подтвердил как сошедшееся:** D73 (отдельная `BindPhoneRequestEndpoint` с актором C, `BindAdditionalRequestEndpoint` остаётся поздней F+CLAIMANT), D74 (вызов `recordChannelConsent` присутствует в application-пути обеих редакций), U1 (`requests.review`/`requests.cancel` и городская проверка), D71 (минимальная проекция, независимость от `requests.read`, исключение waiting-link, `requests.create` для конвертации), `P05Context`, `MANUAL_INTAKE`/`PHONE_GIVE` и единственный writer provenance, составные цели FK receipt и контакта, конструктивная совместимость nullable generated selector с `MATCH SIMPLE` в 024, границы P07 (нет публичного HTTP, live-адаптеров и CRM).

**Дополнительно закрыто в ходе итераций (находки повторных проходов):** `T_quota`/`T_match` с явным разделением транзакций и сохранением квоты при отказе аудита; сбор проекции под fences до COMMIT (без окна между аудитом и раскрытием); `CancelPreliminary` через `withP05Command` с `receiptTarget: 'AGGREGATE'`; derived-only грант с запретом хранения и правилом правки seed-фикстур (`CITY` и `GLOBAL`); `CompleteChannelLink` как `ELSIF`-ветвь того же тела guard с полным `EXISTS` цепочки и предыдущей квитанцией `WAITING_*`; allowlist `CompleteChannelLink` с `actor_type='F'`; `created_event_id` только у А3; `ch.session_id` и `cmp.binding_id` в цепочке А1; `LATE_COMMANDS` = 48 имён с отдельным правилом для смешанных имён; `branch: null` в исполнимой форме строки.

## Третий проход · 02.12.2026 · после D71 (историческая запись)

**Вердикт этого прохода: технические замечания закрыты, остаётся только процедурный блокер.** Последующий независимый аудит (четвёртый проход выше) нашёл в редакциях 0.4/0.5 восемь новых MUST; они закрыты в редакциях 0.5/0.6. Записи ниже сохранены как история и не описывают текущее состояние документов. Восемь технических пробелов (O2–O8) и семь уточнений (U1–U7) закрыты в редакциях [контракта 0.4](P07-03-CONTRACT.md) и [спецификации 0.5](P07-03-SPEC.md) по решениям владельца D71–D74. Единственный открытый пункт — O1: владелец 02.12.2026 решил **пока не принимать** контракт и спецификацию, поэтому старт кода не разрешён. Это не технический пробел, а осознанная пауза.

Проверка выполнена на ветке `p07/channel-identity-2026-12-01`, HEAD `4fca2d7` (документальные коммиты по 03), поверх принятого baseline 02 `f3782d3`. Код, миграции и тесты не изменялись; изменён только этот отчёт. Запуски этого прохода: `p07-client-status-unit`, `p07-call-policy-unit` и `p07-workflow-compat` — **14/14 passed** (3 файла). DB-наборы не запускались, БД не поднималась; поведение PostgreSQL проверено отдельным read-only пробником на локальном PG 18.7 (см. §Проверка гипотезы о `request_files`).

### Открыто

| ID | Проблема | Состояние |
|---|---|---|
| **O1** | Контракт 0.4 и спецификация 0.5 «к приёмке»; приёмки и прямого разрешения начинать код нет | *(Историческая запись.)* Решение того прохода: пока не принимать. **Устарело:** документы приняты 02.12.2026 после PASS четвёртого прохода; старт кода по-прежнему требует отдельного указа ([P07-PLAN.md](P07-PLAN.md)) |

### Закрыто в редакциях контракта 0.4 и спецификации 0.5

| ID | Как закрыто | Решение владельца |
|---|---|---|
| **O2** | Привязка телефонной заявки вынесена в отдельную команду `BindPhoneRequestEndpoint` (актор `C`). `BindAdditionalRequestEndpoint` остаётся поздней строкой `F+CLAIMANT` без изменений; зафиксированная модель P05 не ломается | D73 |
| **O3** | Для очереди введены `withP05Read` (точный набор кодов, только чтение) и `withP05Command` (точный набор, запись). `requests.read` не требуется ни в списке, ни в конвертации; существующий `withP05` и его вызовы не меняются | D72 |
| **O4** | `requests.preliminary.read` добавлен в `P05_SCOPE_CONTRACT` со scope `['CITY']`; `P05_CAPABILITIES`/`PERMISSION_CODES` выводятся из словаря. Отдельно указано, что ADMIN автоматического гранта не получает | D71–D72 |
| **O5** | Добавлена таблица шести кодов `LINK_*` с HTTP-статусами и условиями; `RequestFailureCode`/`STATUS` расширяются этими парами, существующие коды не меняются | — |
| **O6** | План тестов включает `p05-x01-dependencies.test.ts` с явным правилом: `LATE_COMMANDS` = 48, `CompleteChannelLink` исполнимая, `REGISTRY.slice(0,16)` не меняется | — |
| **O7** | Назван точный конверт: `PayloadKind += 'PRELIMINARY'`, слот адресуется `preliminaryId`, новый файл `preliminary-envelope.ts` строит AAD `p05/preliminary/v1` с городом и версией формата; перечислены колонки `intake_preliminary_payloads` и очистка слота | — |
| **O8** | В контракт добавлены точные ветви `request_effect_guard` для `ConfirmPhoneCallback` и `BindPhoneRequestEndpoint`, включая расширение перечней акторов/команд и проверки attestation, приглашения и origin | D73–D74 |

### Закрыто из уточнений U1–U7

| ID | Решение |
|---|---|
| U1 | `IssuePhoneLink` требует `requests.review` и городской проверки; `CancelPhoneLink` — `requests.cancel`. Привязка А3 создаёт канальное согласие сама через `recordChannelConsent` (D74) |
| U2 | Привязка А3 вызывает `decideContinuation` в той же транзакции и принимает `EXISTING`/`CONTINUED` для текущей идентичности либо `ISOLATED` по правилам 02; `CREATED` недопустим |
| U3 | Уточнено: правятся scope-check и **три** перечня `request_role_grant_guard` (неизменяемость, ранний выход, ветвь отзыва) |
| U4 | Счётчики CI не переносятся: `--total` пересчитывается по фактическому числу пройденных проверок в том же коммите, что и новые тесты |
| U5 | Формулировка исправлена: `requireNoP05CityExpansion` менять не нужно, он читает только строки `role_permissions`, которых у производного кода нет |
| U6 | Точные переходы заданы таблицей по каждой сущности; терминальные состояния перечислены отдельно |
| U7 | Новые исполняемые строки добавляются в конец `REGISTRY`; 16 строк P05 сохраняют позиции. *(Уточнено четвёртым проходом: менять только `decision` недостаточно — форма строки должна стать исполнимой с `awaitDependency: null`.)* |

### Проверка гипотезы о `request_files` (закрыта)

Проект 035 заменяет FK подачи производным nullable F-селектором и вторым ребром к конвертации. Это проверено на локальном PostgreSQL 18.7 read-only пробником в `BEGIN … ROLLBACK` с временными таблицами:

- stored generated column допускается как **ссылающаяся** колонка внешнего ключа;
- при `MATCH SIMPLE` и `NULL` в селекторе FK не проверяется, при непустом — проверяется (`23503`).

Значит схема из §Файлы реализуема, и M7 первого прохода закрыт на уровне платформы. Остаётся реализационная работа: заменить FK, добавить CHECK «ровно одно ребро», ребро конвертации и обновить P05-профиль.

### Что закрыто раньше и не требует повторного обсуждения

- **M2/M3/M11** — А3 спроектирован: приглашение по разговору, STAFF-команда отметки, C-команда привязки, две таблицы и журналы.
- **M4/M5/M10** — А1: `prepareRequestProof` + `lock()`, `If-Match`, pairing и candidateVersion, `recordChannelConsent`, потребление proof, origin и completion в одной транзакции.
- **M6** — конвертация: `P05Context`, оба evidence, единственный writer provenance, внутренний результат с `contactRevisionId`.
- **M8/M9** — регистрация миграций, правила DDL, append-only и TRUNCATE-триггеры описаны.
- **S1–S16** — VK fail-closed, provider/option из сохранённого выбора, маска из проверенного номера, город из anchor, минимальная проекция, `code_hash`, лимиты, аудит раскрытия, нейтральный 404; устаревшие ссылки на строки обновлены и проверены.
- **§4 первого прохода** — расхождение с API снято: внутренние состояния проецируются в `PENDING/CLAIMED/…`, коды `LINK_*` закреплены.

### Условия разблокировки

1. Принять контракт 03 редакции 0.4 и спецификацию 03 редакции 0.5 (O1) — решение владельца.
2. Получить прямое поручение владельца на соответствующий срез.
3. Повторить Gate 0 на чистом SHA после правок и приёмки.

Технических условий больше нет: все проектные замечания закрыты документально и не требуют кода для проверки.

## Второй проход · 02.12.2026 (историческая запись)

**Вердикт второго прохода. Проектные исправления внесены, старт реализации ожидает приёмки.** [Контракт 0.3](P07-03-CONTRACT.md) и [спецификация 0.4](P07-03-SPEC.md) охватывают 03a и 03b, включая решение D71 по очереди А1.2. В текущем [плане](P07-PLAN.md) уже зафиксирована приёмка 02a/02b в T. В начале аудита реализация 02 оставалась в рабочем дереве. К завершению аудита её зафиксировал отдельный коммит `f3782d3ed3c19ff2107e7df8e10eab10ff9eb653`, включающий 032–033 и запись о приёмке владельцем. Состав baseline проверен по Git. Согласование действующего проекта 03 и разрешение начать код остаются отдельными входами.

| Находки первого прохода | Исправление или граница |
|---|---|
| M1, S17 · процесс и baseline | Приёмка 02 и миграции 032–033 подтверждены по baseline `f3782d3`. Изменения 02 сохранены. Для 03 закреплена проверка точного инвентаря миграций каждого поддержанного префикса. |
| M2, M3, M11, S15 · А3 | Спроектированы выдача приглашения по состоявшемуся разговору, STAFF-команда отметки и C-команда привязки для текущей ревизии. Определены scope, same-state workflow, receipts, FK и guards. |
| M4, M5, M10, S1–S3 · А1 | Указаны подготовленный F-proof, If-Match, pairing и версия кандидата, точные provider/option/connection, допустимые состояния 02, E и согласие канала. CLAIM ограничен кандидатом. Подтверждение гасит proof той же заявкой, меняет статус, записывает origin и completion одной транзакцией. VK закрыт до допустимого proof. |
| M6, S5–S6, S9, S11, S14 · А1.2 | Город из F anchor, очередь и конвертация авторизуются отдельно. Владелец транзакции — withP05. Указаны оба evidence, один writer provenance, внутренний результат создания, code_hash и правило одного кода на черновик. |
| M7, S4 · файлы и хранение | Проект 035 сохраняет request_files и добавляет альтернативное FK к ребру конвертации. Отдельно описаны шифрование черновика и очистка по D13. |
| M8, M9, S7–S8, S10, S12–S13, S16 · схема, этапы, тесты | Убраны устаревшие черновики SQL/TS из нормативной части. Их заменили требования к миграциям, переходам, ACL, cleanup, идемпотентности и проверкам. Дельты внесены в API, P05-WIRE, P05-04, план P06, ядро, DATABASE, план P07 и SUBTASKS. Реальные migration pins снимаются с будущей схемы. |
| §4 первого прохода · транспорт | Сопоставлены внутренние и внешние состояния, идентификаторы, ошибки и E. Общий T-порт определён отдельно от реализации HTTP и live. |

### Проверки этой редакции

- Независимая сверка 03a с API §11.2, P05 и рабочими портами 02 выполнена GPT‑6.2 Sol с низким уровнем рассуждения. В контракт внесены замечания по replay, scopes и порядку блокировок.
- Локальный Vitest на baseline `f3782d3` через установленный пакет с `--pool=threads` прошёл 14/14 тестов в 3 файлах (client status, call policy, workflow compatibility). Запуск через Corepack не смог разрешить registry.npmjs.org для загрузки pinned pnpm.
- Проверены 26 локальных ссылок в действующих разделах трёх документов P07-03 и пробельные ошибки через git diff --check.
- SQL 034/035, их установка с нуля, upgrade и restore, guards под runtime, тесты А1/А3 и сквозной файловый interlock относятся к реализации 03 и ожидают выполнения. В этой проверке код приложения и БД не менялись.

### Открытые решения

- Приёмка проекта 03 включает расширение `request_files` альтернативным FK, отдельную capability `requests.preliminary.read` с автоматической городской выдачей (D71) и закрытие повторного подключения телефонной заявки после смены ревизии до отдельной процедуры перевыдачи.
- До live нужны численные TTL/лимиты, политика телефонии для доверенного `callRef`, рабочий источник допусков E и запуск очистки. В T эти зависимости задаются явными портами и fixtures.
- Условия перед началом кода: принятые редакции 03 и прямое поручение владельца на исполнение соответствующего среза. Baseline 02 установлен, этот аудит не повторял его DB-приёмку.

### Уточнение 02.12.2026 · D71 (очередь А1.2)

Владелец зафиксировал пять уточнений по очереди А1.2. Они внесены в контракт 0.3, спецификацию 0.4, план, операции, RBAC, API, P05-WIRE, DATABASE, P06-PLAN и P07-06-SPEC.

- `requests.preliminary.read` остаётся отдельным городским кодом, но действует автоматически для всех менеджеров в назначенных городах; ручное делегирование не требуется. Это единственное документированное исключение из правила RBAC «каталог сам не назначает»; строка `role_permissions` для кода не создаётся, effective grant производный.
- Очередь — единая на город и полная для всех менеджеров города; waiting-link заявки в неё не входят.
- Список — минимальная проекция без кода и ПД; полные данные раскрываются только сопоставлением по действующему коду после городской проверки и аудита.
- Конвертация дополнительно требует `requests.create` и штатной проверки города.
- Реализация 035 обязана добавить каталожную запись и обновить `role_permissions_scope_check`/`request_role_grant_guard`, иначе runtime сможет вставить строку в обход проверки. Лимиты сопоставления (`MATCH_STAFF`/`MATCH_CITY`) входят в тестовый план.
- Автоматическая выдача требует дельты порта: `effectiveP05Grants` сейчас читает только `role_permissions`, а `requireNoP05CityExpansion` блокирует добавление города при живом CITY-гранте. Контракт фиксирует производную ветвь и исключение для этого кода; тест обязан проверить расширение на новый город и закрытие при смене роли или отзыве города.

Сценарий §А1.2 уточнён: ввод кода — сопоставление, а не фильтр списка; очередь остаётся единой для города.

Влияние на находки: S5 и S6 первого прохода закрыты формулировками контракта (город берётся из F anchor и записи, а не из тела; список и сопоставление проверяют городское назначение). Остальные пункты первого прохода остаются исторической записью. Вердикт не меняется: проект 03 ещё не принят, отдельное разрешение начать код не выдано.

## Первый проход · историческая запись

Ниже выводы исходного read-only аудита по контракту 0.1. Статус и ссылки отражают прежнюю редакцию. Текущий вывод приведён выше.

**Вердикт: НЕ ГОТОВО (BLOCKED).** Контракт среза не принят владельцем, зависимость
P07-02 не принята и не закоммичена. Всего одиннадцать блокирующих находок: одна
процедурная (M1) и десять в самом контракте (M2–M11). Четыре из них делают
заявленные критерии приёмки или сам путь записи невыполнимыми на текущей схеме
(M2, M4, M6, M7), остальные не дают написать код без догадок. Сверху — отдельное
блокирующее расхождение с уже принятым транспортным контрактом
[API §11.1–11.2](API.md) (§4 ниже).

Проверка выполнена 02.12.2026, режим — read-only (документы и исходники читались,
код, миграции и конфигурация не менялись; создан только этот отчёт). Исходное
состояние: ветка `p07/channel-identity-2026-12-01`, HEAD
`3910e50af61a3e116d94fce9845e57f0f8bfa8bd`
(`docs(p07): record acceptance of the P07-02 contract`, 01.12.2026 21:29 MSK).
Рабочее дерево **грязное**: 12 изменённых и 14 неотслеживаемых файлов — это
непринятая реализация P07-02a/02b, миграции 032–033 и семь наборов тестов.
Чистого SHA, от которого можно начинать 03, нет.

Объекты проверки: [контракт 03](P07-03-CONTRACT.md) (редакция 0.1, «к приёмке»),
[спецификация 03](P07-03-SPEC.md) (0.2, «к приёмке»), [ядро](P07-CORE-CONTRACT.md),
[контракт 02](P07-02-CONTRACT.md), [сценарии А1/А1.2/А3](P07-SCENARIOS.md),
[операции](P07-OPERATIONS.md), [план](P07-PLAN.md), [API §11.1–11.2](API.md),
[БД](DATABASE.md) и фактический код `apps/api/src/requests/**`, `prisma/migrations/**`.

## 1. Статус и основание

| Условие | Факт | Следствие |
|---|---|---|
| Контракт 03 принят владельцем | Нет: «Редакция 0.1 · 30.11.2026 · **к приёмке**» ([P07-03-CONTRACT.md:3](P07-03-CONTRACT.md#L3)) | Код по непринятому контракту писать нельзя (D23) |
| Спецификация 03 принята | Нет: «Редакция 0.2. Статус — **к приёмке**» ([P07-03-SPEC.md:3](P07-03-SPEC.md#L3)) | Критерии приёмки ещё не закреплены |
| Зависимость P07-02 принята | Нет: `[ ] P07-02a`, `[ ] P07-02b` ([P07-PLAN.md:38-39](P07-PLAN.md#L38)); принят только **контракт** 02 (`3910e50`) | 03a зависит от «02» ([P07-PLAN.md:40](P07-PLAN.md#L40)) |
| Реализация 02 закоммичена | Нет: `apps/api/src/requests/identity/*`, миграции `20261202000100`/`20261202000200`, тесты — untracked | База 03 не зафиксирована, аудит 03 опирается на рабочее дерево |
| Владелец разрешил начать 03 | Нет: разрешение не выдавалось | Старт кода заблокирован процедурно |

### 1.1. Что в контракте уже готово

Аудит не переписывает документ целиком: значительная часть 03 пригодна к работе.

- **03a (веб-привязка)** спроектирована последовательно: ребро `request_session_submits`,
  одноразовый challenge, фазы `F → CLAIMANT → F`, порядок шагов под внешние ключи,
  три независимых барьера против второго перехода
  ([P07-03-CONTRACT.md:39-86](P07-03-CONTRACT.md#L39)) — это можно реализовывать,
  устранив M4, M5, M10.
- **034** не противоречит принятой схеме: FK на `request_session_submits`,
  частичные уникальные индексы, ACL в стиле P05
  ([P07-03-CONTRACT.md:271-330](P07-03-CONTRACT.md#L271)).
- **035** закрывает решения D48/D49/D62 (заявка раньше кода, три состояния
  отметки, одно подтверждение на ревизию) и содержит проверяемые критерии
  ([P07-03-CONTRACT.md:179-265,440-460](P07-03-CONTRACT.md#L440)).
- **Коды отказа, тестовая матрица и команды прогона** заданы
  ([P07-03-CONTRACT.md:574-630](P07-03-CONTRACT.md#L574)); для 03a не хватает
  только регистрации миграций (M8).
- Инфраструктура, на которую опирается срез, существует и проверена: F-сессии и
  CSRF, `request_effect_guard`, `writeEffect`, реестр workflow, готовые
  примитивы 02 (`decideContinuation`, `continueHistory`).

### 1.2. Процессные расхождения

Отдельно: принятый контракт 02 отредактирован в рабочем дереве после приёмки —
изменён предикат guard Б3.1 ([P07-02-CONTRACT.md:411-412](P07-02-CONTRACT.md#L411),
`git diff`). Правка содержательная и, судя по всему, правильная, но принятая
редакция и рабочая версия теперь расходятся; это нужно либо перепринять, либо
зафиксировать отдельной записью.

## 2. Блокирующие находки (MUST)

### M1 · Процедурная блокировка

Основание: непринятый контракт, непринятая зависимость, грязное дерево (§1).
Писать код 03 сейчас нельзя ни по протоколу D23, ни технически: контракт 03
ссылается на `apps/api/src/requests/identity/**` и на решения 02, которые ещё не
приняты. **Требуется:** приёмка контракта 03 и срезов 02, коммит 02, затем
повторный аудит готовности на чистом SHA.

### M2 · A3: клиентская привязка бота к телефонной заявке не спроектирована

Спецификация требует полноценного пути: клиент открывает бот, предъявляет
платформенное доказательство, сервер сопоставляет его с телефонной заявкой и
снимает отметку ([P07-03-SPEC.md:30](P07-03-SPEC.md#L30),
[P07-SCENARIOS.md:183-188](P07-SCENARIOS.md#L183)). Контракт описывает только
менеджерскую сторону: `MANAGER_CONFIRMED_CALLBACK` и его идемпотентность
([P07-03-CONTRACT.md:213-249](P07-03-CONTRACT.md#L213)). Нет ни таблицы
одноразового подтверждения конкретной заявки, ни команды, ни актора, ни
guard-ветви. Исполняемый реестр для такого пути отсутствует: единственные строки
привязки — `F+CLAIMANT` ([registry.ts:393-400](../apps/api/src/requests/workflow/registry.ts#L393)),
а у телефонной заявки F-сессии нет по определению. Ветвь `C` в guard разрешает
только `CreateRepair` ([20261201000700/migration.sql:30-31](../prisma/migrations/20261201000700_p07_request_effect_actor_guard/migration.sql#L30)).
Критерий приёмки «А3, подключение конкретной заявки»
([P07-03-SPEC.md:50](P07-03-SPEC.md#L50)) сейчас недостижим. **Требуется
решение:** отдельная команда `CLAIMANT`-класса (или `C`) с одноразовым
подтверждением, выданным менеджером, и её guard/аудит.

### M3 · `BindAdditionalRequestEndpoint` объявлен, но не спроектирован

Контракт заявляет, что команда «вводится в исполняемый набор»
([P07-03-CONTRACT.md:18](P07-03-CONTRACT.md#L18)), но таблица совместимости §8
описывает только `CompleteChannelLink`
([P07-03-CONTRACT.md:596-607](P07-03-CONTRACT.md#L596)); ни строки реестра, ни
guard-ветви, ни семантики «non-terminal → same» для неё нет. Спецификация при
этом опирается на неё в А3. Противоречие внутри документа и незакрытый дизайн.

### M4 · 03a: нет шага создания канального согласия; E-фаза не проверяется

Шаг 8 предписывает вставить `request_channel_origins` с `consent_id` канала
([P07-03-CONTRACT.md:77](P07-03-CONTRACT.md#L77)), но ни один из девяти шагов
([P07-03-CONTRACT.md:68-78](P07-03-CONTRACT.md#L68)) не создаёт строку
`consent_records` с `source='CHANNEL'`, `purpose='REQUEST_PROCESSING'`,
`channel_endpoint_id`. Колонка `consent_id` — `NOT NULL` с FK
([20261201000300/migration.sql:18,32](../prisma/migrations/20261201000300_p07_request_origin/migration.sql#L18)),
значит вставка либо упадёт, либо сошлётся на чужое согласие. В P07-01 это делает
`recordChannelConsent` ([channel.ts:550](../apps/api/src/requests/intake/channel.ts#L550));
в 03 аналога нет. Дополнительно: принятый API требует перед переходом в
`MANAGER_REVIEW` ещё и technical platform permission + application opt-in
([API.md:341](API.md#L341)), а контракт проверяет только доказательство,
привязку и решение 02 ([P07-03-CONTRACT.md:71](P07-03-CONTRACT.md#L71)).

### M5 · 03a/03b: F-поверхность потеряла F-доказательство

Порт объявлен как `issueChallenge(actor: Actor, …)` и
`createPreliminary(actor: Actor, …)` ([P07-03-CONTRACT.md:560-571](P07-03-CONTRACT.md#L560)).
`Actor` — это `{kind,id}` ([effects.ts:16](../apps/api/src/requests/intake/effects.ts#L16)),
в нём нет ни CSRF-доказательства, ни anchor/recheck. Рабочий F-путь устроен иначе:
`prepareRequestProof` возвращает `anchor`+`recheck`, и только `lock()` внутри
транзакции даёт право ([form-session/service.ts:362-377](../apps/api/src/form-session/service.ts#L362),
[service.ts:58](../apps/api/src/requests/intake/service.ts#L58)). Контракт же
утверждает, что пересланный deep link даёт 401 через `selectFormCookie`
([P07-03-CONTRACT.md:92](P07-03-CONTRACT.md#L92)), но подпись метода не несёт
доказательства. Как написано — CSRF, Origin, срок и отзыв F-сессии не проверяются
вовсе.

### M6 · 03b: конвертация через `submitStaff` невыполнима как описана

Четыре независимых дефекта в §4.3 ([P07-03-CONTRACT.md:179-203](P07-03-CONTRACT.md#L179)):

1. **Нет доказательств сотрудника.** `RedeemCallCodeInput` содержит только
   `{name, phone}` ([P07-03-CONTRACT.md:533-540](P07-03-CONTRACT.md#L533)), а
   `submitStaff` требует `body.evidenceId` и, для телефонной ветви,
   `contact.phoneEvidenceId` ([p05.ts:403-409](../packages/p03-contracts/src/p05.ts#L403),
   [service.ts:373-377](../apps/api/src/requests/intake/service.ts#L373)). Guard
   требует ровно один `MANUAL_INTAKE` и ровно один `PHONE_GIVE` GIVEN
   ([20261201000700/migration.sql:108-115](../prisma/migrations/20261201000700_p07_request_effect_actor_guard/migration.sql#L108)).
2. **Двойная запись provenance.** Шаг 5 пишет `request_intake_provenance`
   ([P07-03-CONTRACT.md:187](P07-03-CONTRACT.md#L187)), но её уже пишет
   `create()` ([service.ts:390](../apps/api/src/requests/intake/service.ts#L390)), а
   `request_id` там первичный ключ
   ([20261125000100/migration.sql:345](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L345)) —
   повторная вставка даст `23505`.
3. **Потеря живой авторизации.** `submitStaffInTransaction(client, actor: Actor, …)`
   ([P07-03-CONTRACT.md:197](P07-03-CONTRACT.md#L197)) не принимает `P05Context`,
   поэтому внутри тела нельзя вызвать `authorizeCity`/`recheck`, на которых держится
   текущий `submitStaff` ([service.ts:302-347](../apps/api/src/requests/intake/service.ts#L302)).
   Кроме того, `submitStaff` не открывает транзакцию сам — её открывает `withP05`
   ([authorization.service.ts:546-610](../apps/api/src/authz/authorization.service.ts#L546)),
   так что «обёртка BEGIN → … → COMMIT» из контракта не соответствует коду.
4. **Типы не существуют.** `StaffSubmitInput` и `StaffSubmitResult` в репозитории
   отсутствуют (поиск по `apps/api/src` пуст). `WriteResult` возвращает
   `{receipt, replayed}` и не отдаёт `contact_revision_id`, без которого нельзя
   записать `request_contact_attestations` ([P07-03-CONTRACT.md:187](P07-03-CONTRACT.md#L187)).

### M7 · 03b: перенос READY-вложений невозможен на текущей схеме

`request_files` требует ребро подачи:
`FOREIGN KEY (request_id, owner_session_id) → request_session_submits(request_id, session_id)`
([20261125000100/migration.sql:261](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L261)).
У заявки, созданной сотрудником, ребра подачи нет и быть не может, поэтому ни одна
строка `request_files` для неё не вставляется — независимо от того, есть ли у
черновика F-сессия. Контракт диагностирует причину неверно («у недооформленного
обращения F-сессии может не быть», [P07-03-CONTRACT.md:609](P07-03-CONTRACT.md#L609)):
по D26 F-сессия как раз обязательна. Реальный блокер — отсутствие submit-ребра.
Критерий «переносит только `READY`» ([P07-PLAN.md:41](P07-PLAN.md#L41),
[P07-03-SPEC.md:48-49](P07-03-SPEC.md#L48)) без решения по владельцу вложений
недостижим.

### M8 · Миграции 034/035 не встроены в проектную обвязку

Контракт называет каталоги `prisma/migrations/034_p07_channel_link/` и
`035_p07_intake_call_codes/` ([P07-03-CONTRACT.md:27-28](P07-03-CONTRACT.md#L27)).
Конвенция репозитория — `YYYYMMDDHHMMSS_snake_case` (все 33 каталога), а каждый
новый шаг обязан быть зарегистрирован:

- `p07-profile-catalog.ts`: `P07_HEAD`, `P07_MIGRATIONS`, `P07_TABLES`,
  `P07_FUNCTIONS`, digest/pins
  ([p07-profile-catalog.ts:27-51,111-127](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L27));
- `apps/api/tests/auth-db-fixture.ts` — список миграций (в дереве уже дополнен
  под 032/033);
- `infra/p0305-browser-smoke/launch.mjs` — инвентарь цепи (в дереве уже
  переделан под промежуточные профили);
- профили readiness/ACL/restore/upgrade и `P07_EXPECTED_MIGRATION_COUNT`.

Без этого P07-профиль, ACL-, restore- и upgrade-проверки падают. В §2 и §5
контракта этих файлов нет — в отличие от контракта 02, который такое требование
фиксирует ([P07-02-CONTRACT.md:614](P07-02-CONTRACT.md#L614)).

### M9 · 035 без append-only/state guards; блок DDL сломан

034 создаёт `BEFORE DELETE OR TRUNCATE` триггеры на свои таблицы
([P07-03-CONTRACT.md:322-328](P07-03-CONTRACT.md#L322)), а 035 — ни одного
([P07-03-CONTRACT.md:462-473](P07-03-CONTRACT.md#L462)). Пять новых таблиц
(`intake_preliminary_requests`, `intake_preliminary_payloads`, `intake_call_codes`,
`intake_call_throttle_buckets`, `request_contact_attestations`) остаются без
запрета удаления/truncate и без guard переходов состояния, хотя ядро требует
append-only и «один переход» ([P07-CORE-CONTRACT.md:104-113](P07-CORE-CONTRACT.md#L104),
D66). Отдельно: SQL-блок 035 открыт на строке 332 и закрыт только на 474, поэтому
прозаический §5.1 и `REVOKE/GRANT` (462–473) попадают внутрь SQL-фенса — DDL
нельзя скопировать и применить как есть.

### M10 · 03a не потребляет доказательство кандидата

Подтверждение не переводит `channel_proofs` в `CONSUMED`
([P07-03-CONTRACT.md:68-78](P07-03-CONTRACT.md#L68)), хотя происхождение ссылается
на это доказательство. `recordProof` при повторе того же платформенного события
возвращает существующую строку `FRESH`
([channel.ts:340-360](../apps/api/src/requests/intake/channel.ts#L340)), поэтому
одно доказательство можно привязать к нескольким `request_channel_origins` разных
заявок. В P07-01 доказательство гасится этой же заявкой
([channel.ts:576-578](../apps/api/src/requests/intake/channel.ts#L576)). Требуется
явный шаг потребления (или документированная альтернатива) и проверка
`consumed_by_request_id` в приёмочном тесте.

### M11 · A3: отметка менеджера без исполняемой команды

§4.5 описывает транзакцию создания `MANAGER_CONFIRMED_CALLBACK`
([P07-03-CONTRACT.md:217-232](P07-03-CONTRACT.md#L217)), но не называет команду.
Закрытый перечень STAFF-команд в guard не содержит ничего подобного
([20261201000700/migration.sql:26-29](../prisma/migrations/20261201000700_p07_request_effect_actor_guard/migration.sql#L26)),
`CommandName` тоже ([registry.ts:57-66](../apps/api/src/requests/workflow/registry.ts#L57)).
Значит событие, receipt, аудит и outbox для этой отметки создать нечем, а критерий
«`MANAGER_CONFIRMED_CALLBACK` без `call_ref` отвергается»
([P07-03-CONTRACT.md:460](P07-03-CONTRACT.md#L460)) проверяет только CHECK
таблицы, не путь записи.

## 3. Не блокирующие, но обязательные до кода (SHOULD)

| ID | Находка | Где |
|---|---|---|
| S1 | VK-тупик: `provider` challenge допускает `VK`, но метод `VK_MINIAPP_CONTACT` отклоняется ([P07-CORE-CONTRACT.md:455-465](P07-CORE-CONTRACT.md#L455)); VK-заявка не может получить привязку. Нужен либо запрет VK в challenge, либо межканальный путь | [P07-03-CONTRACT.md:279](P07-03-CONTRACT.md#L279) |
| S2 | `challenge.provider`/`option_version_id` не сверяются с `request_channel_choices` заявки: в агрегате окажутся два разных провайдера (выбор и происхождение) | [P07-03-CONTRACT.md:58](P07-03-CONTRACT.md#L58) |
| S3 | `CandidateView.maskedNumber` не выводится из `candidate_number_digest`; маскирование требует расшифровки `phone_identity_numbers.number_cipher` — путь не задан | [P07-03-CONTRACT.md:499-502](P07-03-CONTRACT.md#L499) |
| S4 | Шифрование черновика: `PayloadKind` — закрытое объединение без вида для черновика, AAD управляемого слота привязан к `requestId`+revision, которых у черновика нет; колонки `aad_context`/`key_id` этого не решают | [payload-cipher.ts:57,89-112](../apps/api/src/requests/crypto/payload-cipher.ts#L57) |
| S5 | `CreatePreliminaryInput.cityId` приходит от клиента, хотя комментарий говорит «город берётся из F-сессии»: город нужно читать из anchor, иначе черновик можно положить в чужую городскую очередь | [P07-03-CONTRACT.md:515-521](P07-03-CONTRACT.md#L515) |
| S6 | `listPreliminary(actor, {cityId, state})` берёт город из запроса; проверка полномочия/городского scope не описана | [P07-03-CONTRACT.md:568](P07-03-CONTRACT.md#L568) |
| S7 | Жизненный цикл challenge (выдача, claim, отзыв, истечение) не пишет аудит: это не `request_events`, отдельных записей нет | [P07-03-CONTRACT.md:35-44](P07-03-CONTRACT.md#L35) |
| S8 | Нет исполнителей для `EXPIRED`/`REVOKED` challenge, истечения кода и обезличивания черновика через 7 дней (D13): состояния описаны, переходы — нет | [P07-03-CONTRACT.md:94-97](P07-03-CONTRACT.md#L94) |
| S9 | `code_sha256` в §4.3 не совпадает с колонкой `code_hash` в DDL 035 | [P07-03-CONTRACT.md:184](P07-03-CONTRACT.md#L184) |
| S10 | Не определён владелец транзакции и журнал идемпотентности 03: у `claimChallenge` нет ключа, у остальных ключ есть; аналог `LinkCommandExecutor` 02 не введён | [P07-03-CONTRACT.md:498,560-571](P07-03-CONTRACT.md#L560) |
| S11 | TS-блок не компилируется: импорты `'../requests/intake/effects.js'`, `'./identity.js'`, `'./p07.js'`, `'../../p03-contracts/src/p05.js'` не соответствуют расположению модуля и пакету `@fixlevelup/p03-contracts`; порт не содержит операций §4.5/§4.6/А3 | [P07-03-CONTRACT.md:480-572](P07-03-CONTRACT.md#L480) |
| S12 | Устаревшие ссылки на строки: `effects.ts:96-115` (фактически `writeEffect` на 173), `service.ts:280-327` (`submitStaff` на 300), `registry/store.ts:39-58` (функция на 44), `registry.ts:711-719` (`decide` на 714) — контракт писался по более старому дереву | §1 (13–19), §3.4 (74), §8 (606) |
| S13 | Перевод `CompleteChannelLink` в исполняемые меняет `REGISTRY` и `CommandName`; `p07-workflow-compat.test.ts` фиксирует форму реестра — файл не входит в §2 и в план проверок | [p07-workflow-compat.test.ts:80-100](../apps/api/tests/p07-workflow-compat.test.ts#L80) |
| S14 | `UNIQUE(preliminary_id)` в `intake_call_codes` запрещает перевыпуск кода после истечения; если перевыпуск не нужен — это надо сказать явно, иначе схема противоречит «клиент звонит снова» | [P07-03-CONTRACT.md:370](P07-03-CONTRACT.md#L370) |
| S15 | `request_contact_attestations.event_id` необязателен и не связан с receipt: отметка может существовать без durable-команды, в отличие от остальных эффектов | [P07-03-CONTRACT.md:409](P07-03-CONTRACT.md#L409) |
| S16 | Дельты `API.md`, `P05-WIRE.md`, `SUBTASKS.md` не входят в §2, хотя план требует их до кода ([P07-PLAN.md:22](P07-PLAN.md#L22)); `DATABASE.md` уже описывает 034/035 | [DATABASE.md:259](DATABASE.md#L259) |
| S17 | Процессные риски: правка принятого контракта 02 в дереве (§1) и ослабление инвентаря smoke до «префикс допустим» ([launch.mjs:66-112](../infra/p0305-browser-smoke/launch.mjs#L66)) — гейт «точная проверенная цепь» больше не точный | — |

## 4. Расхождения с принятым API

`API.md` уже содержит транспортный контракт привязки, и он расходится с
контрактом 03:

| Аспект | API.md | Контракт 03 |
|---|---|---|
| Модель идентификатора | `linkId` + `pairing challenge`, `GET`/`confirm` по `linkId` ([API.md:65-67](API.md#L65)) | только opaque-токен, `challengeId` |
| Словарь состояний | `PENDING/CLAIMED/CONFIRMED/EXPIRED/REVOKED` ([API.md:66](API.md#L66)) | `ISSUED/CANDIDATE/CONFIRMED/EXPIRED/REVOKED` ([P07-03-CONTRACT.md:286](P07-03-CONTRACT.md#L286)) |
| Коды отказа | `LINK_EXPIRED`, `LINK_ALREADY_USED`, `LINK_CLAIM_REQUIRED`, `LINK_SESSION_MISMATCH`, `LINK_CONFIRMATION_REQUIRED`, `LINK_CANDIDATE_CHANGED` ([API.md:23](API.md#L23)) | «новых кодов не вводит», `NOT_FOUND`/`CONFLICT` ([P07-03-CONTRACT.md:576](P07-03-CONTRACT.md#L576)) |
| Условия перехода | F confirm + platform permission + application opt-in ([API.md:341](API.md#L341)) | F confirm + доказательство + привязка + 02 (M4) |
| F-проверки | CSRF + `If-Match` заявки, ETag ([API.md:339](API.md#L339)) | упомянуты в тексте, но не в подписях (M5) |

Реализация по контракту 03 нарушит принятый API; реализация по API.md потребует
кодов, которых контракт запрещает. Это блокирующее расхождение спецификаций:
чинится только совместной редакцией обоих документов, поэтому вынесено в отдельный
раздел, а не в список MUST контракта.

## 5. Проверки, выполненные в этой сессии

| Проверка | Результат |
|---|---|
| `git status`, `git log -1`, `git diff --stat` | Ветка `p07/channel-identity-2026-12-01`, HEAD `3910e50`; дерево грязное (12 M, 15 ??) |
| `vitest run p07-client-status-unit p07-call-policy-unit --pool=threads` | **9/9 passed** |
| `vitest run p07-workflow-compat.test.ts --pool=threads` | **5/5 passed** |
| `vitest run p07-continuation-unit.test.ts --pool=threads` | 7 skipped — требуется изолированная PostgreSQL/opt-in |
| DB-наборы 02 (continuation/reissue/link-confirmation/number-change) | Не запускались: изолированная PostgreSQL в сессии не поднята, миграции 032/033 не применялись |
| `vitest` с пулом forks | `EPERM: spawn` — ограничение песочницы; использован `--pool=threads` |
| Миграции 034/035 | Не созданы и не применялись (в дереве только 032/033) |

Проверка исходников — чтение `apps/api/src/requests/**`, `apps/api/src/authz/**`,
`apps/api/src/form-session/**`, `apps/api/src/files/**`, `prisma/migrations/**`,
`packages/p03-contracts/src/**`. Ни одна строка кода, схемы или конфигурации не
изменена.

## 6. Условия разблокировки

1. **Владелец принимает контракт 03 редакции ≥ 0.2**, в которой закрыты M2–M11
   и расхождения §4. Если закрывать всё сразу слишком дорого, минимальный
   безопасный вариант — вынести из 03b в отдельный срез клиентскую привязку А3 и
   перенос вложений, а 03b оставить как «очередь + код + конвертация в заявку без
   вложений и без A3-привязки».
2. **P07-02a/02b приняты и закоммичены**; рабочее дерево чистое; зафиксирован SHA.
3. **Обновлены смежные документы и регистрации**: `API.md` (или явное решение
   отложить транспорт), `DATABASE.md`/Prisma, `P07-PLAN`, `SUBTASKS`,
   `p07-profile-catalog.ts`, `auth-db-fixture.ts`, smoke-инвентарь.
4. **Повторный аудит готовности** на чистом SHA (Gate 0) с проверкой M1–M11.
5. **Отдельное прямое разрешение владельца** начинать код (D23 и протокол
   подэтапов); приёмка контракта сама по себе старт не открывает.

## 7. Границы аудита

Проверены документы, исходники, миграции и тестовые утверждения; база данных и
Docker не поднимались, реальных ПД нет. Аудит не является приёмкой среза, не
подтверждает готовность P07-03 к production/live и не заменяет Astra/независимый
review. Тесты, помеченные как skipped, в результат не засчитаны. Коммит по
результатам аудита не создавался.
