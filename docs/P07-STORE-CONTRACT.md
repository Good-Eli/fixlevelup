# P07-STORE — инженерный контракт облачного дублирования критических событий

**Редакция 1.4 · 04.12.2026 · 100% готовность к началу написания кода **Принят владельцем 04.12.2026.**** Документ определяет реализационный контракт подэтапа `P07-STORE`: строгое синхронное внеплощадочное дублирование критических событий безопасности и физического удаления данных в S3 Яндекс Облака для трёх контуров (`P07-04a`, `P03-04 D`, `P07-04c`), два переключаемых S3-профиля без серверных счётчиков квот, визуальную вкладку CRM «Настройки → Облачный журнал безопасности», автоматический кумулятивный облачный манифест поколений `generations[1..G]` и мультипрофильное восстановление после отката БД (включая снимки `S0..S3`), выделенный S3 witness-клиент, миграцию `043` (`20261207000100_p07_cloud_event_witness`) и интеграцию с профилем БД, RBAC и сборочными проверками.

**Граница документа и пререквизит старта кода (`D108`).** По этому контракту реализация выполнена: файлы `apps/api/src/infrastructure/cloud-witness/**`, миграция `043` (`20261207000100_p07_cloud_event_witness`), CRM-вкладка и тесты созданы 05.12.2026 в композиции `T` и **приняты владельцем 06.12.2026**. Код `P07-STORE` (`043`) стартовал **строго после** явной приёмки владельцем `P07-06` (`040–042`) и создания локальных коммитов за принятые подэтапы `04`/`05`/`06` по [COMMIT-PROTOCOL.md](COMMIT-PROTOCOL.md) (`618d1e3`) и предшествует выделенному базовому слою ботов `P07-ADAPTER-CORE` (`044`). Сверка символов выполнена 04.12.2026 по актуальному дереву репозитория (`P07_HEAD = '20261206000300_p07_channel_admin_acl'`, миграции `001`–`042` уже на диске; см. также [аудит](P07-STORE-AUDIT.md)).

---

## 0. Решения владельца (D89, D100–D103, D108–D109)

См. [DECISIONS (D100–D107)](DECISIONS.md#p07-store-и-канальные-адаптеры--решения-владельца-d100d107-от-04122026) и [DECISIONS (D108–D114)](DECISIONS.md#аудит-готовности-и-ux-стандарт-ботов--решения-владельца-d108d114-от-04122026).

| ID | Решение | Где применено |
|---|---|---|
| **D100** | `P07-STORE` — независимое внеплощадочное дублирование критических событий в S3 Яндекс Облака, а не перенос рабочих хранилищ. Рабочие файлы (`B1/B2/C/P05` F-ветви и `04c` C-ветви), основная БД PostgreSQL, `storage-tooling` и `PayloadKeySlots` остаются локально; `local-synthetic` Garage сохраняется для offline CI | §1, §3 |
| **D101** | Три дублируемых контура: (1) `P07-04a` `RevocationJournalPort` (`prepare`/`commit`/`abort` + `highWatermark`), (2) `P03-04 D` `FileLedger` + `DurableFloorStore`, (3) `P07-04c` `ClientFileLedgerPort`. Строгая синхронная запись (dual-write fail-closed): при недоступности облака — `DEPENDENCY_UNAVAILABLE` | §2, §3 |
| **D102** | Два S3-профиля на стандартном S3 API Яндекс Облака (`https://storage.yandexcloud.net`, `ru-central1`, TLS 1.2+, `PutObject` с `If-None-Match: *`) без серверных счётчиков квот: `YANDEX_CLOUD` (по умолчанию) и `YANDEX_OBJECT_STORAGE`. Переключение выполняет `SYSTEM ADMIN` (D89) в CRM «Настройки → Облачный журнал безопасности» с `reason`, `If-Match`, replay-before-`412`, предварительной проверкой `PASS` и аудитом. Секреты в БД не хранятся (`secret_ref` + `configuration_digest`) | §4, §6 |
| **D103** | При переключении профиля старые события не перекачиваются в фоне; новые пишутся в активный бакет. Восстановление (`RevocationReconciler`, `verifyAndRestore037Cutover`, `rescrubFileRestore`) вычитывает и объединяет цепочки по всем задействованным поколениям профилей | §5 |
| **D108** | Код `P07-STORE` (`043`) стартует строго после приёмки владельцем `P07-06` (`040–042`) и чистых локальных коммитов `04`/`05`/`06` по `COMMIT-PROTOCOL.md`, и выполняется до `P07-ADAPTER-CORE` (`044`) | Шапка, §1.1 |
| **D109** | (1) В состав `P07-STORE` напрямую включена визуальная вкладка CRM «Настройки → Облачный журнал безопасности» (`apps/web/app/crm/access/`, для `SYSTEM ADMIN` с `cloud.witness.read`/`cloud.witness.manage`); (2) подписанный `Ed25519` манифест хранит полный кумулятивный массив `generations[1..G]` и автоматически зеркалируется append-only объектами (`witness-manifests/gen-<G_padded_6>-<PENDING\|ACTIVE>.json`) в сами бакеты Яндекс Облака из `CLOUD_WITNESS_BOOTSTRAP_TARGETS`; в runtime `G_manifest > G_db` блокирует старт (`DEPENDENCY_UNAVAILABLE`), а в операторских процедурах восстановления (включая `S0..S3` в `rescrubFileRestore`) `multi-profile-reader` вычитывает полную цепочку `1..MAX(G_db, G_manifest)` | §2.3, §3, §4.3, §4.5, §5, §7 |
| **D89** | Все административные полномочия выдаются только роли `SYSTEM ADMIN` (`GLOBAL`), защищаются триггером на `foundation.role_permissions` и пишутся в аудит с причиной | §4, §6 |

---

## 1. Статус, область и границы

### 1.1. Что входит в P07-STORE

- Выделенный S3 witness-клиент в `apps/api/src/infrastructure/cloud-witness/` (TLS 1.2+, `https://storage.yandexcloud.net`, `ru-central1`, `PutObject` с `If-None-Match: *`, идемпотентная обработка `412 PreconditionFailed` с обязательной сверкой байтов и SHA-256).
- Композиционные dual-write адаптеры для трёх критических контуров:
  - `P07-04a`: обёртка/реализация `RevocationJournalPort` ([port.ts](../apps/api/src/history/revocation/port.ts)) поверх локального журнала + облачного S3 witness;
  - `P03-04 D`: witness-адаптер для `FileLedger` и `DurableFloorStore` ([contract.ts](../apps/api/src/files/file-ledger/contract.ts), [pg-ledger.ts](../apps/api/src/files/file-ledger/pg-ledger.ts), [pg-floor.ts](../apps/api/src/files/file-ledger/pg-floor.ts));
  - `P07-04c`: witness-адаптер для `ClientFileLedgerPort` ([types.ts](../apps/api/src/files/client-files/types.ts)).
- Автоматический кумулятивный Ed25519-подписанный облачный манифест поколений `CloudWitnessManifestPort` (`manifest-store.ts`, `D109` п. 2), зеркалируемый append-only в сконфигурированные бакеты из `CLOUD_WITNESS_BOOTSTRAP_TARGETS` (`1..2` уникальных `profileCode`), и мультипрофильное чтение/склейка цепочек `1..MAX(G_db, G_manifest)` при восстановлении: `RevocationReconciler` ([reconciler.ts](../apps/api/src/history/revocation/reconciler.ts)), `verifyAndRestore037Cutover` ([p07-client-restore.ts](../apps/api/src/files/file-restore/p07-client-restore.ts)), `rescrubFileRestore` ([rescrub.ts](../apps/api/src/files/file-restore/rescrub.ts), включая восстановление снимков `S0..S3` без таблиц `043`) через witness-aware `FileLedgerVerifier.verifyLineage` и `DurableFloorStore`.
- Административный контур и визуальная вкладка CRM управления S3-профилями («Настройки → Облачный журнал безопасности», `D109` п. 1): чтение состояния, регистрация ревизии, проверка доступности (`Probe`), переключение активного профиля (`Switch`), аудит, RBAC (`CLOUD_WITNESS_CAPABILITIES`), CRM HTTP-маршруты (`http.ts`) и фронтенд-реализация в `apps/web/app/crm/access/` (`cloud-witness.tsx`, `cloud-witness-client.ts`, подключение в `desk.tsx`/`management.tsx`).
- Миграция `043` (`20261207000100_p07_cloud_event_witness`) после приёмки `P07-06` (`040–042`) и локальных коммитов `04`/`05`/`06` по `COMMIT-PROTOCOL.md` (`D108`), обновления `prisma/schema.prisma`, `p07-profile-catalog.ts`, `legacy-readiness.ts`, `auth-db-fixture.ts`, `infra/p0305-browser-smoke/*`, `vitest.config.mts`, `.github/workflows/ci.yml`, `safe-logger.ts`, `tsconfig.build.json`, `build-release.mjs`, `p05-release-composition.test.ts` и набор тестов API + Web UI.

### 1.2. Что строго не входит (D100)

- Перенос рабочих файлов (`B1/B2/C/P05` и `04c`), основной БД PostgreSQL, резервных копий `storage-tooling` или `PayloadKeySlots` в облако.
- Изменение `apps/api/src/files/storage/config.ts` (`LOOPBACK_ENDPOINT`) или расширение экспортов `apps/api/src/files/storage/index.ts` (запрет экспорта `validateConfig` и `createS3Client` сохраняется, см. [file-storage-unit.test.ts:648-677](../apps/api/tests/file-storage-unit.test.ts#L648)).
- Изменение SQL-миграций `014–017` (P03-04) или `036–037` (P07-04).
- Программные счётчики квот, лимитов запросов или биллинга в БД или памяти сервера (D102).
- Автоматическая фоновая миграция событий из старого бакета в новый при переключении профиля (D103).

---

## 2. Три контура и протокол синхронного dual-write (D101)

### 2.1. Общий принцип fail-closed

Режим облачного свидетеля задаётся отдельным параметром `witnessMode: 'yandex-cloud' | 'local-synthetic-witness'`, полностью независимым от `mode: 'local-synthetic'` контура `P03-04` (чтобы локальный `P03-04` Garage/restore не смешивался с выбором облачного свидетеля). В боевом режиме (`witnessMode === 'yandex-cloud'`) любое критическое событие обязано быть зафиксировано в персистентном локальном источнике истины и в активном облачном бакете **до** возврата успешного результата вызывающей стороне. Пока `cloud_witness_state.active_profile_revision_id = '00000000-0000-4000-8000-000000000431'` (начальная seed-заглушка `generation = 1`), все живые писатели немедленно отказывают в записи с `DEPENDENCY_UNAVAILABLE` (в `FileLedger`/`DurableFloorStore` — `FileLedgerError('LEDGER_UNAVAILABLE')`) до выполнения `RegisterCloudWitnessProfile` + `ProbeCloudWitnessProfile` (`PASS`) + `SwitchCloudWitnessProfile`. В режиме `witnessMode === 'local-synthetic-witness'` (только тесты `T`) вместо реального Яндекс Облака используется собственный легковесный **in-process Node HTTP/HTTPS S3-стенд на `127.0.0.1:0`** (так как CI-гейт `p07-verify` в `.github/workflows/ci.yml:372-395` выполняется внутри контейнера `p05-lab` без запущенного Garage с требованием `--skipped 0`): строки профилей в БД сохраняют строгий `endpoint = 'https://storage.yandexcloud.net'` (без ослабления `CHECK`-ограничений миграции `043`), а их маршрутизация на loopback `127.0.0.1:<port>` выполняется через `T`-only `WitnessEndpointOverride` в тестовой композиции `T`.

Единое правило отказа при записи в облако (с закрытым санитизированным набором кодов ошибок без проброса сырых сообщений и метаданных S3 SDK):
- сетевой сбой, таймаут соединения/запроса/операции, ошибка TLS, неверные учётные данные, `403`/`404`/`5xx`, превышение `maxResponseBodyBytes` → закрытый отказ `DEPENDENCY_UNAVAILABLE` (в административном HTTP-контуре `CLOUD_WITNESS_UNAVAILABLE` через `CloudWitnessFailure`/`CLOUD_WITNESS_STATUS`; в `FileLedger`/`DurableFloorStore` — `FileLedgerError('LEDGER_UNAVAILABLE')`, который на этапе `'RESTORE_LEDGER'` внутри `rescrubFileRestore` маппится в `FileRestoreError('RESTORE_LEDGER')`, а на P05/P07 HTTP-маршрутах `IntakeProblemFilter` в `apps/api/src/requests/intake/http.ts:713-742` (`CLOSED_CODES` на `:713-715` с `503: 'NOT_READY'` на `:715`; `IntakeProblemFilter` на `:718-742`, маппинг на `:733-736` поверх `RequestFailure` `STATUS` из `intake/errors.ts:27`) и `sendClientProblem` в `apps/api/src/history/http/client-routes.ts:416-457` (`case 'DEPENDENCY_UNAVAILABLE'` → `'NOT_READY'` на `:434-437`, `P05_PROBLEM_STATUS[code]` на `:452`) возвращают HTTP `503` согласованно с `P07-06-CONTRACT.md:126`, без изменения `P05_PROBLEM_STATUS`);
- `412 PreconditionFailed` на `PutObject(..., If-None-Match: '*')` → обязательный `GetObject` по тому же ключу и побайтовое/SHA-256 сравнение с канонической сериализацией записываемого объекта:
  - точное совпадение байтов и SHA-256 → идемпотентный успех;
  - любое расхождение байтов, дайджеста или ошибка `GetObject` → немедленный fail-closed отказ с фиксацией `cloud_witness_integrity_violation` в `SafeLogger` и закрытой ошибкой `DEPENDENCY_UNAVAILABLE` / `LEDGER_CONFLICT` (`CLOUD_WITNESS_INTEGRITY_VIOLATION` в witness-слое, без сырых SDK-деталей; повтор не перетирает объект).

### 2.2. Контур 1: `P07-04a` — `RevocationJournalPort`

Интерфейс из [port.ts:57-63](../apps/api/src/history/revocation/port.ts#L57):
- `prepare(input: RevocationPrepareInput): Promise<RevocationPrepareReceipt>`
- `commit(correlationId: string, localTxid: string): Promise<void>`
- `abort(correlationId: string): Promise<void>`
- `readAll(upToLsn: number): Promise<readonly RevocationJournalEntry[]>`
- `confirmedHighWatermark(): Promise<RevocationWatermark>`

Правила dual-write для `RevocationJournalPort`:
1. **Персистентный локальный журнал и idempotent local-ahead S3 catch-up:** в боевом режиме вместо in-memory тестового класса `LocalDurableRevocationJournal` используется персистентное локальное хранилище `RevocationJournalPort` вне снимка основной БД с собственным монотонным счётчиком `prepareLsn` (`fsync`-защищённый локальный файл/журнал или выделенная внешняя БД), переживающее рестарт процесса и откат основного снимка PostgreSQL. Для каждой записи локальное хранилище фиксирует состояние синхронизации с S3 (`s3_prepare_synced: boolean`, `s3_decision_synced: boolean`) и `prepare`-time привязку `(generation, profileRevisionId)`. Перед выделением следующего `prepareLsn = N + 1` или продвижением `confirmedHighWatermark()` методы `prepare()`, `commit()`, `abort()` и `confirmedHighWatermark()` обязаны выполнить idempotent local-ahead S3 catch-up в порядке возрастания `prepareLsn`, дозаписав все неподтверждённые объекты `PREPARE`/`COMMIT`/`ABORT` (`PutObject` с `If-None-Match: *` и проверкой `412`) строго в их `prepare`-time `(generation, profileRevisionId)`. При любом сбое catch-up операция завершается fail-closed с `DEPENDENCY_UNAVAILABLE`, чтобы `prepareLsn` никогда не оставлял разрывов в S3.
2. **`prepare(input)`**:
   - Локальный источник назначает монотонный `prepareLsn` для `correlationId`, привязывает к нему текущие `(generation, profileRevisionId)` на момент `prepare` и вычисляет раздельный `previousHash` / `entrySha256`: записи `PREPARE` образуют линейную цепь по `prepareLsn` (`PREPARE(lsn).previousHash = PREPARE(lsn - 1).entrySha256`), тогда как терминальные записи `COMMIT`/`ABORT` связываются со своей исходной записью `PREPARE` (`COMMIT/ABORT.previousHash = PREPARE(lsn).entrySha256`), чтобы параллельные конкурирующие транзакции с разными `prepareLsn` никогда не ломали порядок воспроизведения при interleaved-коммитах.
   - Формируется неизменяемая запись состояния `'PREPARED'` (`prepareLsn`, `correlationId`, `scopeKind`, `scopeId`, `auxRequestId`, `fenceKind`, `fenceValue`, `generation`, `profileRevisionId`, `previousHash`, `entrySha256`).
   - Выполняется синхронный `PutObject(If-None-Match: '*')` в активный профиль под уникальным ключом `revocation/<lsn_padded_12>-PREPARE.json` (**без** `<correlationId>` в слоте уникальности ключа, чтобы два писателя не могли занять один `prepareLsn`).
   - Только после подтверждённого `200`/`412-match` возвращается `RevocationPrepareReceipt`.
3. **`commit(correlationId, localTxid)`**:
   - После фиксации локальной транзакции (и до возврата успеха из `runWithRevocationFence`) записывается терминальный объект `'COMMITTED'` (`prepareLsn`, `correlationId`, `localTxid`, `generation`, `profileRevisionId`, `previousHash`, `entrySha256`, где `previousHash = prepareEntrySha256`) с `If-None-Match: *` строго в профиль/поколение, зафиксированные на шаге `prepare` (даже если между `prepare` и `commit` произошло переключение профиля).
   - **Запрет пост-коммитного `abort()`:** в `runWithRevocationFence` ([port.ts:165-191](../apps/api/src/history/revocation/port.ts#L165), включая `journal.commit` на `:187-191`), в `inTransaction` и `runWithPreparedFences` ([apps/api/src/requests/identity/api.ts:322-358, 473-545](../apps/api/src/requests/identity/api.ts#L322), где циклы после `COMMIT` на `:344-357` и `:528-545`, `abort` на `:538-540`), в [apps/api/src/files/client-files/detach.ts:341-361](../apps/api/src/files/client-files/detach.ts#L341), в `revokeClientProcessingConsent` ([apps/api/src/files/client-files/access.ts:1154-1174](../apps/api/src/files/client-files/access.ts#L1154), включая `ports.journal.commit` на `:1169`), а также в прямых вызовах `groups/service.ts` (`:794-806`, `:803-805`), `invitations/service.ts` (`:776-788, 1074-1086`; `:785-787, 1083-1085`), `access/settings.ts` (`:445-457`, `:454-456`) предкоммитный `try/catch` вокруг БД (`work()` + `COMMIT`) строго отделяется от посткоммитного вызова `journal.commit(...)`. После успешного `work()` / PG `COMMIT` вызов `journal.abort()` строго **запрещён**. Если публикация `journal.commit(...)` в S3 завершилась отказом, локальная запись сохраняет `'COMMITTED'` с `s3_decision_synced = false`. В S3 остаётся `PREPARE` до подтверждения терминальной записи повтором `commit` или при `RevocationReconciler.reconcile`. При этом `journal.abort()` для *неприменённых* спекулятивных fence-записей при идемпотентном replay-lookup (например, `access.ts:1018-1041`, `abort` на `:1038`; `detach.ts:198-225`, `ports.journal.abort` на `:217`) или при ветке «изменение не применилось» после `COMMIT` без применённого fence (`identity/api.ts:528-545` / `:538-540`, `groups/service.ts:794-806` / `:803-805`, `invitations/service.ts:776-788, 1074-1086` / `:785-787, 1083-1085`, `access/settings.ts:445-457` / `:454-456`) допустим до мутации БД (либо `prepare()` переносится после replay-проверки); строго запрещён только `abort()` после PG `COMMIT` для применённого fence.
   - В полном соответствии с 8 посткоммитными вызовами `recordCommittedFence` + `commit` в коде (`detach.ts:354-356` в `:341-361`, `access.ts:1167-1169`, два вызова в `requests/identity/api.ts:347-349, 532-534`, `groups/service.ts:796`, `invitations/service.ts:778, 1076`, `access/settings.ts:447`) вызов `gate.recordCommittedFence(correlationId)` остаётся **до** `journal.commit(...)` сразу после `PG COMMIT`, чтобы `RevocationRuntimeGate.assertRuntimeReady()` немедленно защищал локальный runtime от чтения отозванного ресурса. Если последующий облачный `journal.commit(...)` завершается ошибкой, вызывающей стороне возвращается отказ `DEPENDENCY_UNAVAILABLE` (успех операции клиенту не подтверждается), а запись в персистентном локальном журнале остаётся с `s3_decision_synced = false` до завершения idempotent local-ahead S3 catch-up при следующем обращении или сверке.
4. **`abort(correlationId)`**:
   - Вызывается только при откате `work()` до фиксации PG-транзакции; записывает терминальный объект `'ABORTED'` (`prepareLsn`, `correlationId`, `generation`, `profileRevisionId`, `previousHash`, `entrySha256`) с `If-None-Match: *` в `prepare`-поколение.
   - Ошибка облачного `abort` не скрывается молча при восстановлении: незакрытый `PREPARED` без `COMMITTED`/`ABORTED` при следующем `RevocationReconciler.reconcile` переводит соответствующий `scope` в `foundation.restore_unresolved_scopes` (fail-closed, [reconciler.ts:315-321](../apps/api/src/history/revocation/reconciler.ts#L315)).

### 2.3. Контур 2: `P03-04 D` — `FileLedger`, `FileLedgerVerifier` и `DurableFloorStore`

Интерфейсы из [contract.ts:39-66](../apps/api/src/files/file-ledger/contract.ts#L39):
- `FileLedger.append(graph: LedgerGraph): Promise<LedgerPosition>`
- `FileLedger.fenceLedgerWriter(scope: LedgerScope, nextEpoch: bigint, nextWriterRole: string): Promise<LedgerHead>`
- `FileLedgerVerifier.verifyLineage(scope: LedgerScope, base: LedgerHead): Promise<{ readonly head: LedgerHead; readonly events: readonly LedgerEvent[] }>`
- `DurableFloorStore.compareAndPin(expected: LedgerFloor, next: LedgerFloor): Promise<boolean>`

Правила dual-write и local-ahead S3 catch-up:
1. **Idempotent local-ahead catch-up и метаданные целевого поколения:** для каждой локально зафиксированной операции (`append`, `fence_writer`, `pin`) персистентный локальный адаптер сохраняет привязку `(seq / writerEpoch / floor) -> (targetGeneration, targetProfileRevisionId)`. Если в предыдущей попытке локальная PG-операция зафиксировалась, но процесс упал до облачного `PutObject`, адаптер перед выдачей следующего `seq`, `writerEpoch` или `floor` (включая ветку `compareAndPin(...) === false`, когда локальный `floor` уже продвинут) обязан идемпотентно дозаписать в S3 (с `If-None-Match: *` и проверкой `412`) недостающие локально зафиксированные записи в их зафиксированное `targetGeneration`.
2. **`FileLedger.append(graph)`**:
   - Сначала (после catch-up при наличии расхождения) выполняется `file_ledger.append(...)` в PostgreSQL ([pg-ledger.ts:51-55](../apps/api/src/files/file-ledger/pg-ledger.ts#L51)), получая `{ seq, hash }`. Поскольку `pg-ledger.ts` `append()` не возвращает `prev_sha256`, witness-адаптер дочитывает каноническое событие с `previousHash` через `pgLedger.getEvents(scopeOf(graph), pos.seq - 1n, pos.seq)` ([pg-ledger.ts:67-89](../apps/api/src/files/file-ledger/pg-ledger.ts#L67)).
   - Немедленно до возврата `LedgerPosition` записывается объект события удаления в активный облачный бакет (`PutObject` с `If-None-Match: *`), содержащий `namespace`, `incarnation`, `writerEpoch`, `seq`, `hash`, `previousHash`, `eventId`, `intentId`, `accessEpoch`, `items` и `generation`.
   - При ошибке облака выбрасывается `FileLedgerError('LEDGER_UNAVAILABLE')`; локальный прогресс без облачного подтверждения не признаётся завершённым.
3. **`FileLedger.fenceLedgerWriter(...)`**:
   - После `file_ledger.fence_writer(...)` ([pg-ledger.ts:94-97](../apps/api/src/files/file-ledger/pg-ledger.ts#L94)) в облако синхронно записывается событие смены эпохи (`EPOCH_FENCE`) с `If-None-Match: *`.
4. **`DurableFloorStore.compareAndPin(expected, next)`**:
   - После успешного `file_floor.pin(...) === true` ([pg-floor.ts:23-29](../apps/api/src/files/file-ledger/pg-floor.ts#L23)) — а также при `false`-ветке catch-up для уже закреплённого, но не подтверждённого в S3 локального `floor` — в облако синхронно записывается снимок закреплённого `LedgerFloor` (`namespace`, `incarnation`, `writerEpoch`, `seq`, `hash`, `keySha256`, `generation`) с `If-None-Match: *`.
5. **`FileLedgerVerifier` (`verifyMembership` / `verifyLineage`) и совместимость со снимками `S0..S3` в `rescrubFileRestore`:**
   - Поскольку `readLedgerMembership` проверяет квитанции по приватному модульному `WeakMap` `MEMBERSHIPS` внутри [verifier.ts:7-11, 81-95](../apps/api/src/files/file-ledger/verifier.ts#L7), witness-aware `FileLedgerVerifier` делегирует `verifyMembership(input, rawSeq, currentScope)` внутреннему экземпляру штатного `createFileLedgerVerifier({ ledger: witnessAwareReadPort, signerPublicKey, floor: witnessAwareFloor, limits })`.
   - Стандартный `createFileLedgerVerifier.verifyLineage` ([verifier.ts:96-102](../apps/api/src/files/file-ledger/verifier.ts#L96)) оборачивает любые ошибки в `FileLedgerError('LEDGER_DENIED')`; поэтому для `verifyLineage` witness-aware верификатор сохраняет собственную обёртку (пробрасывающую `FileLedgerError('LEDGER_UNAVAILABLE')` и синтезирующую Ed25519 head-challenge поверх объединённого потока `1..G`), которая на этапе `'RESTORE_LEDGER'` внутри `rescrubFileRestore` маппится в `FileRestoreError('RESTORE_LEDGER')`.
   - **Совместимость `rescrubFileRestore` ([rescrub.ts:225](../apps/api/src/files/file-restore/rescrub.ts#L225)) со снимками `S0..S3` (`021..024`):** так как восстанавливаемые снимки `S0..S3` не содержат таблиц миграции `043` (`foundation.cloud_witness_*`), witness-aware `FileLedgerVerifier` и `DurableFloorStore` **не обращаются** к восстанавливаемой целевой БД `S0..S3` за таблицами `043`, а получают полный список поколений `1..G` напрямую из подписанного кумулятивного облачного манифеста `CloudWitnessManifestPort` (поверх `CLOUD_WITNESS_BOOTSTRAP_TARGETS` и опционального внешнего управляющего пула `043`).

### 2.4. Контур 3: `P07-04c` — `ClientFileLedgerPort`

Интерфейс из [types.ts:39-60](../apps/api/src/files/client-files/types.ts#L39):
- `currentHead(): Promise<ClientFileLedgerHead>` (включает `attestedAfterRestore: boolean`)
- `appendDeletionEvent(input): Promise<{ readonly seq: number; readonly hash: string }>`
- `verifyLineage(): Promise<{ readonly continuous: boolean; readonly headSeq: number; readonly headHash: string }>`
- `readDeletionEvents(upToSeq: number)`

Правила dual-write:
1. **Персистентное локальное хранилище:** `ClientFileLedgerPort` использует собственное персистентное локальное хранилище (вне снимка основной БД), которое внутренне ведёт `confirmedGeneration`, глобально монотонный `headSeq` (единая непрерывная нумерация `seq = 1, 2, ...` через все `confirmedGeneration` и `profileGeneration`), `previousHash`, `attestedAfterRestore` и привязку `seq -> (confirmedGeneration, profileGeneration)` для catch-up, поэтому сигнатура `appendDeletionEvent({ eventId, intentId, items })` из [types.ts:48-52](../apps/api/src/files/client-files/types.ts#L48) сохраняется без изменений.
2. **Idempotent local-ahead catch-up и `appendDeletionEvent(input)`**:
   - Перед выдачей нового `seq` адаптер идемпотентно дозаписывает в S3 все локально зафиксированные, но ещё не подтверждённые в S3 события.
   - После локальной фиксации `seq` и `hash` выполняется синхронный `PutObject(If-None-Match: '*')` в активный бакет с `eventId`, `intentId`, `items`, `seq`, `hash`, `previousHash`, `confirmedGeneration`, `profileGeneration`.
   - При сбое облака операция завершается `DEPENDENCY_UNAVAILABLE`, а `client_file_privacy_controls` не переходит в `LEDGERED` / `CONFIRMED_ABSENT` до подтверждённой записи.

---

## 3. Выделенный S3 witness-клиент (`apps/api/src/infrastructure/cloud-witness/`)

### 3.1. Строгая изоляция от `files/storage/`

- Модуль `apps/api/src/files/storage/config.ts` сохраняет `LOOPBACK_ENDPOINT = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/` ([config.ts:83](../apps/api/src/files/storage/config.ts#L83)) и отказ `PRODUCTION_DISABLED` ([config.ts:192-194](../apps/api/src/files/storage/config.ts#L192)) без каких-либо изменений.
- Модуль `apps/api/src/files/storage/index.ts` сохраняет закрытую поверхность экспорта ([index.ts:17-35](../apps/api/src/files/storage/index.ts#L17)): `validateConfig` и `createS3Client` не экспортируются.
- Весь серверный код облачного S3 witness-клиента и CRM-контроллера размещается исключительно в `apps/api/src/infrastructure/cloud-witness/`:
  - `config.ts` — закрытый валидатор конфигурации облачных профилей, ключей манифеста и `CLOUD_WITNESS_BOOTSTRAP_TARGETS` (`CloudWitnessConfig`, `validateCloudWitnessConfig` — не экспортируется за пределы пакета, аналогично MUST3);
  - `s3-client.ts` — фабрика `S3Client` с принудительным TLS 1.2+, `forcePathStyle: true`, `maxAttempts: 1`, `SILENT_LOGGER`, передачей plain-object `requestHandler: { httpsAgent: new https.Agent({ minVersion: 'TLSv1.2' }), connectionTimeout, requestTimeout, socketTimeout, throwOnRequestTimeout: true }` напрямую в `new S3Client(...)` по образцу [apps/api/src/files/storage/config.ts:254-261](../apps/api/src/files/storage/config.ts#L254) (без прямого импорта `NodeHttpHandler` из `@smithy/node-http-handler`, отсутствующего в прямых зависимостях `apps/api` при строгой изоляции `pnpm`) и ограничителем тела ответа (аналогично `installResponseBodyCap`);
  - `codec.ts` — детерминированная каноническая JSON-сериализация (сортированные ключи, без `undefined`, явный `schemaVersion: 1`) и вычисление `SHA-256`;
  - `witness-store.ts` — примитивы `putImmutableWitnessObject`, `readWitnessObject`, `listWitnessPrefix`, `probeWitnessBucket`;
  - `manifest-store.ts` — `CloudWitnessManifestPort`: 2-фазная append-only запись (`PENDING` / `ACTIVE` / `ABORTED` через `PutObject` с `If-None-Match: *`), автоматическое зеркалирование по всем бакетам `CLOUD_WITNESS_BOOTSTRAP_TARGETS` и Ed25519-верификация кумулятивного манифеста `generations[1..G]` (`D109` п. 2);
  - `multi-profile-reader.ts` — вычитка и объединение цепочек по всем поколениям профилей (`1..MAX(G_db, G_manifest)` в режиме restore);
  - `admin-service.ts` — сервис CRM-команд управления профилями и пробами;
  - `http.ts` — `CloudWitnessController` (`/api/v1/admin/cloud-witness/*`) и `CloudWitnessExceptionFilter`;
  - `index.ts` — минимальный публичный фасад без утечки секретов и валидаторов.
- Фронтенд-реализация вкладки CRM «Настройки → Облачный журнал безопасности» (`D109` п. 1, см. §4.5) размещается в `apps/web/app/crm/access/`: `cloud-witness.tsx`, `cloud-witness-client.ts` и подключение в `desk.tsx` / `management.tsx` (наряду с проводкой прав в `api.ts` и `workspace.ts`); соответствующий UI-тест `apps/web/tests/p07-store-crm-ui.test.tsx` подключается через добавление `'apps/web/tests/**/*.test.tsx'` в `test.include` в [vitest.config.mts:12](../vitest.config.mts#L12) и выполняется в штатном `environment: 'node'` через `react-dom/server` (`renderToStaticMarkup`) без добавления `jsdom` и `@testing-library/react`.

### 3.2. Валидация сетевых параметров, переменных окружения манифеста и безопасности S3-клиента

Для боевого режима (`witnessMode: 'yandex-cloud'`):
- `endpoint`: строго `https://storage.yandexcloud.net` (без произвольных хостов и без HTTP);
- `region`: строго `'ru-central1'`;
- `bucket`: `^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`, длина `3..63`;
- `keyPrefix`: `^[a-z0-9](?:[a-z0-9/_-]{0,126}[a-z0-9_-])?$` (без `..`, `//`, ведущего и завершающего `/`);
- `minTlsVersion`: `'TLSv1.2'` (запрет TLS 1.0/1.1 и plain HTTP);
- `maxResponseBodyBytes`: явная положительная граница (верхний предел `16_777_216` байт для метаданных/событий);
- `connectionTimeoutMs`, `requestTimeoutMs`, `socketTimeoutMs`, `operationTimeoutMs`: положительные целые числа `1..60_000`;
- **Переменные окружения кумулятивного манифеста (`D109` п. 2):**
  - `CLOUD_WITNESS_MANIFEST_PRIVATE_KEY` — приватный ключ `Ed25519` (PEM/base64 PKCS#8, обязателен для `SwitchCloudWitnessProfile` и финализации манифеста; никогда не логируется и не попадает в БД или ответы);
  - `CLOUD_WITNESS_MANIFEST_PUBLIC_KEY` — публичный ключ `Ed25519` (PEM/base64 SPKI, обязателен для runtime-старта, `multi-profile-reader` и всех процедур сверки/восстановления);
  - `CLOUD_WITNESS_BOOTSTRAP_TARGETS` — статический bootstrap-реестр облачных корней (`validateCloudWitnessConfig` принимает непустой строгий JSON-массив из **`1..2` уникальных записей `profileCode`** для `'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE'`: `{ profileCode, endpoint, region, bucket, keyPrefix, secretRef }[]`), позволяющий выполнить первичную активацию `YANDEX_CLOUD` до создания второго коммерческого бакета `YANDEX_OBJECT_STORAGE` (при обязательном наличии записи целевого профиля в `CLOUD_WITNESS_BOOTSTRAP_TARGETS` до вызова `SwitchCloudWitnessProfile` на этот профиль) и зеркалировать/находить подписанный кумулятивный манифест прямо в бакетах Яндекс Облака без ручных файлов у администратора и при откате БД;
- Режим `local-synthetic-witness` допускается только в тестовом окружении (`127.0.0.1:0` in-process Node HTTP/HTTPS S3-стенд для unit/integration-проверок).

### 3.3. Формат ключей S3 и каноническая структура объекта

Детерминированная append-only схема ключей исключает коллизии между контурами, поколениями, пробами и манифестами:

```text
<keyPrefix>/witness-manifests/gen-<generation_padded_6>-<PENDING|ACTIVE>.json
<keyPrefix>/witness-manifests/gen-<generation_padded_6>-ABORTED.json
<keyPrefix>/gen-<generation_padded_6>/revocation/<lsn_padded_12>-PREPARE.json
<keyPrefix>/gen-<generation_padded_6>/revocation/<lsn_padded_12>-<correlationId>-<COMMIT|ABORT>.json
<keyPrefix>/gen-<generation_padded_6>/file-ledger/<namespace>/<incarnation>/ep-<epoch_padded_12>-seq-<seq_padded_12>-<kind>.json
<keyPrefix>/gen-<generation_padded_6>/file-floor/<namespace>/ep-<epoch_padded_12>-seq-<seq_padded_12>.json
<keyPrefix>/gen-<generation_padded_6>/client-files/<confirmedGen_padded_6>-seq-<seq_padded_12>.json
```

где `<kind>` для `file-ledger` — `EVENT | EPOCH_FENCE` (при повторном запуске `Switch` для того же слота `K` после подтверждённого 0-объектного отката `ABORTED` попытка `A >= 2` использует append-only суффикс `gen-<generation_padded_6>-PENDING-att-<A_padded_4>.json` / `ABORTED-att-<A_padded_4>.json`, тогда как финальный `gen-<generation_padded_6>-ACTIVE.json` всегда единственен на поколение).
- Ключи кумулятивного манифеста `<keyPrefix>/witness-manifests/gen-<generation_padded_6>-<PENDING|ACTIVE>.json` (и `ABORTED`) записываются строго через `PutObject` с `If-None-Match: *` и синхронно зеркалируются во все сконфигурированные в `CLOUD_WITNESS_BOOTSTRAP_TARGETS` бакеты без удаления/перезаписи каких-либо S3-объектов и без ручных файлов у администратора (`D109` п. 2).
- Ключ фазы `PREPARE` не содержит `<correlationId>` в слоте уникальности (`revocation/<lsn_padded_12>-PREPARE.json`), поэтому повторное занятие того же `prepareLsn` другим `correlationId` гарантированно получает `412 PreconditionFailed` с несовпадением содержимого (fail-closed).
- `multi-profile-reader` выполняет листинг событий строго по контурным префиксам `<keyPrefix>/gen-<generation_padded_6>/<contour>/` (`revocation`, `file-ledger`, `file-floor`, `client-files`), поэтому и префикс манифестов `<keyPrefix>/witness-manifests/`, и префикс проб `<keyPrefix>/probes/<probeId>.json` гарантированно исключены из выборки событий контура.
- Каждый контурный объект содержит поля `{ v: 1, contour, profileCode, generation, sequence, previousHash, payload, sha256 }` (где `sha256` вычисляется от канонического JSON поля `payload` + заголовков конверта, а при `412 PreconditionFailed` сравниваются и полные байты объекта, и `sha256`).

---

## 4. Профили S3 и административное управление (D89, D102)

### 4.1. Два профиля без счётчиков квот

| Код профиля (`profile_code`) | Назначение | Endpoint / Region | Счётчики квот на сервере |
|---|---|---|---|
| `YANDEX_CLOUD` | Профиль по умолчанию («Яндекс Облако на бесплатном тарифе по умолчанию») | `https://storage.yandexcloud.net`, `ru-central1` | Отсутствуют (D102) |
| `YANDEX_OBJECT_STORAGE` | Профиль выделенного коммерческого бакета Yandex Object Storage | `https://storage.yandexcloud.net`, `ru-central1` | Отсутствуют (D102) |

### 4.2. Хранение конфигурации и поколений без секретов

В PostgreSQL (`foundation.cloud_witness_profile_revisions`) никогда не хранятся `accessKeyId` и `secretAccessKey`. Хранятся только:
- `profile_code` (`'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE'`);
- `revision` (`bigint > 0`, монотонно возрастает внутри профиля);
- `endpoint`, `region`, `bucket`, `key_prefix`;
- `secret_ref` (`^[a-z0-9][a-z0-9._:/-]{2,159}$` — ссылка на внешний секрет в нижнем регистре, например `env:cw_yc_main` или `vault:cloud-witness/yc`);
- `configuration_digest` (`^[0-9a-f]{64}$` — SHA-256 от канонического описания профиля + отпечатка внешнего секрета без включения самого секрета);
- `reason` (непустая причина, `1..500` символов, `reason ~ '[^[:space:]]'`), `created_by` (`foundation.staff(id)`, `NULL` допускается **только** для конкретной начальной seed-строки `id = '00000000-0000-4000-8000-000000000431'::uuid AND profile_code = 'YANDEX_CLOUD' AND revision = 1`, `CHECK (created_by IS NOT NULL OR (id = '00000000-0000-4000-8000-000000000431'::uuid AND profile_code = 'YANDEX_CLOUD' AND revision = 1))`), `created_at`.

Активация поколений вынесена из `cloud_witness_profile_revisions` в отдельный append-only журнал `foundation.cloud_witness_generations` (`generation bigint PRIMARY KEY`, `profile_revision_id`, `activated_by`, `activated_at`, `reason`), чтобы одна и та же ревизия могла быть активирована повторно при возврате профиля (например, `YANDEX_CLOUD` rev 1 → `YANDEX_OBJECT_STORAGE` rev 1 → `YANDEX_CLOUD` rev 1 с новым `generation = 3`). При начальном bootstrap в миграции `043` (Option (a), симметрично `040`) регистрируется стартовая заглушка `YANDEX_CLOUD` (`revision = 1`, `created_by = NULL`), `generation = 1` (`activated_by = NULL`) в `cloud_witness_generations` и начальная строка `cloud_witness_state` (`singleton = true`, `active_generation = 1`, `row_version = 1`, `updated_by = NULL`). Права `INSERT` на `cloud_witness_state` у `fixlevelup_runtime` **удаляются**, а триггер `cloud_witness_state_guard` блокирует любой runtime-`INSERT`. Стартовая заглушка `YANDEX_CLOUD` требует выполнения `RegisterCloudWitnessProfile` + `ProbeCloudWitnessProfile` (`PASS`) (или переключения на проверенную ревизию) до включения живых записей `yandex-cloud`.

### 4.3. Права, RBAC-проводка и команды CRM («Настройки → Облачный журнал безопасности»)

По аналогии с D89 и §4.1 `P07-06-CONTRACT.md` права `cloud.witness.*` выдаются исключительно роли `SYSTEM ADMIN` со scope `'GLOBAL'` (и защищаются триггером на `foundation.role_permissions`):
- `cloud.witness.read` — просмотр активного профиля, истории поколений и результатов проб;
- `cloud.witness.manage` — регистрация ревизии профиля (`RegisterCloudWitnessProfile`), запуск пробы доступности (`ProbeCloudWitnessProfile`), переключение активного профиля (`SwitchCloudWitnessProfile`).

**Полная TS RBAC-проводка (симметрично `CHANNEL_ADMIN_CAPABILITIES`):**
- [capability.ts](../apps/api/src/authz/capability.ts): добавить `CLOUD_WITNESS_CAPABILITIES = Object.freeze(['cloud.witness.read', 'cloud.witness.manage'] as const)`, `CloudWitnessCapability`, `CLOUD_WITNESS_MODULE = 'cloud_witness' as const`, `isCloudWitnessCapability`;
- [role-policy.ts](../apps/api/src/roles/role-policy.ts): расширить `RoleGrant`, `grantableScopes`, `catalogEntry` ([role-policy.ts:131-136](../apps/api/src/roles/role-policy.ts#L131)), ограничение длины входного массива в `permissionReplacement` (`+ CLOUD_WITNESS_CAPABILITIES.length`, [role-policy.ts:99](../apps/api/src/roles/role-policy.ts#L99)) и проверку удержания/делегирования для `isCloudWitnessCapability` (строго `SYSTEM ADMIN` + `GLOBAL`, `protected === false`, `module === CLOUD_WITNESS_MODULE`, запрет самовыдачи и делегирования не-администраторам);
- [roles.service.ts](../apps/api/src/roles/roles.service.ts): учитывать `isCloudWitnessCapability` при чтении/обновлении прав роли с проверкой `g.protected === false && g.module === CLOUD_WITNESS_MODULE`;
- [staff.service.ts](../apps/api/src/staff/staff.service.ts): добавить `...CLOUD_WITNESS_CAPABILITIES` в массив `$2` SQL-запроса на [staff.service.ts:73](../apps/api/src/staff/staff.service.ts#L73) (наряду с `isCloudWitnessCapability(row.code)` внутри `requireDelegable` — симметрично [staff.service.ts:98-106](../apps/api/src/staff/staff.service.ts#L98) и согласованно с `p07-06-authz.test.ts:497-505`, чтобы неактивные каталожные строки `cloud.witness.*` не обходили `403`: разрешено только при `row.active === true && row.protected === false && row.module === CLOUD_WITNESS_MODULE && row.scope === 'GLOBAL'` на роли `SYSTEM ADMIN` (`row.role_type === 'SYSTEM' && row.role_code === 'ADMIN'`) и наличии `!(ctx.cloudWitnessPermissions ?? []).includes(row.code)` → `ForbiddenException`);
- [authorization.service.ts](../apps/api/src/authz/authorization.service.ts#L523): добавить зонд `p07_store_present` (`to_regclass('foundation.cloud_witness_command_results') IS NOT NULL`), параметр `includeCloudWitness` в `policy()` / `inspectAccess()` / `execute()` (включая `roleWrite` для `roles.permissions.manage` и `staff.role.assign`), `effectiveCloudWitnessGrants`, метод `withCloudWitness(proof, requiredCapabilities, fn)` (с возвратом `CloudWitnessContext` и выбросом `CloudWitnessForbidden` `403` / сохранением `401` при протухшей сессии) и экспозицию `cloudWitnessPermissions` в `AccessView` (`inspectAccess(proof)`).
- **Web Role Editor (`apps/web/app/crm/access/`):**
  - [api.ts](../apps/web/app/crm/access/api.ts): добавить `CLOUD_WITNESS_CAPABILITIES`, `isCloudWitnessCapability`, проверку каталожных прав в `permission()` (`protected === false`, `module === 'cloud_witness'`, `scope === 'GLOBAL'`, `scopes = ['GLOBAL']`), декодер `cloudWitnessPermissions` в `access()`;
  - [workspace.ts](../apps/web/app/crm/access/workspace.ts): поддержать `isCloudWitnessCapability` в `allowedScopes()` (только `SYSTEM ADMIN` + `['GLOBAL']`), `delegable()` (`scope === 'GLOBAL' && a.cloudWitnessPermissions?.includes(g.code)`), `canEditGrant()` (`isSystemAdminRole(r) && (a.cloudWitnessPermissions?.includes(code) || retained)`), а также обновить тесты [apps/web/tests/p07-06-authz.test.ts](../apps/web/tests/p07-06-authz.test.ts) и [apps/api/tests/rbac-authz.test.ts:347-362](../apps/api/tests/rbac-authz.test.ts#L347).

**HTTP-контроллер, заголовки и общие правила команд (`/api/v1/admin/cloud-witness/*`):**
- Отдельный `CloudWitnessController` (`src/infrastructure/cloud-witness/http.ts`) с `@UseFilters(CloudWitnessExceptionFilter)` (выровнен напрямую с `ChannelAdminProblemFilter` из [apps/api/src/channels/admin/http.ts:86-131](../apps/api/src/channels/admin/http.ts#L86) и перехватывает исключения до глобального `ProblemFilter` из [factories.ts:30](../apps/api/src/bootstrap/factories.ts#L30): `CloudWitnessFailure` (`CLOUD_WITNESS_STATUS`), `CloudWitnessForbidden` (выбрасывается `withCloudWitness`) → статус `403` с wire-кодом `'CLOUD_WITNESS_FORBIDDEN'` и `AuthorizationError` (`'UNAUTHORIZED'` → `401` `'UNAUTHORIZED'`, `'FORBIDDEN'` → `403` `'CLOUD_WITNESS_FORBIDDEN'`) — оба строго **до** общего fallback `HttpException` (как `ChannelEvidenceForbidden` / `AuthorizationError` в [apps/api/src/channels/admin/http.ts:98-108](../apps/api/src/channels/admin/http.ts#L98)), затем `HttpException` (`ConflictException` `409` → `REQUEST_REJECTED` / `409` и др.), а неизвестные ошибки → санитизированный `500 INTERNAL_ERROR` без сырых сообщений PostgreSQL-драйвера, S3 SDK или NestJS), `Cache-Control: no-store` на всех ответах, обязательной проверкой `expectExactOrigin(req, this.webConfig.origin)` на `GET /settings` (симметрично `ChannelAdminController.runRead` в [apps/api/src/channels/admin/http.ts:149-151](../apps/api/src/channels/admin/http.ts#L149)) и `Origin` + `X-CSRF-Token` (`requireMutation` из [auth/http.ts:85-89](../apps/api/src/auth/http.ts#L85)) на всех `POST`-маршрутах.
- Поскольку в [factories.ts:28](../apps/api/src/bootstrap/factories.ts#L28) глобально смонтирован middleware `boundedJson` ([body-parser.ts:97-103](../apps/api/src/settings/management/body-parser.ts#L97)), который вычитывает поток запроса в `req.body` до входа в NestJS-контроллер (и точно так же монтируется в HTTP-тестах на базе `Test.createTestingModule`), `CloudWitnessController` **не** вызывает потоковый `readBoundedJson` повторно: для `GET` контроллер вызывает полный `assertNoGetBody(req)` (`req.body !== undefined || (contentLength !== undefined && contentLength !== '0') || transferEncoding !== undefined` → `400 CLOUD_WITNESS_INVALID`, симметрично [apps/api/src/channels/admin/http.ts:48-54](../apps/api/src/channels/admin/http.ts#L48)), а для `POST /profiles/:id/probe` (с учётом `requireMutation`, требующего `Content-Type: application/json`) ожидает пустое JSON-тело `{}` аналогично `roles/roles.controller.ts:61-63` (`emptyBody(req.body)` — любые поля или не-пустой объект отклоняются с `400 CLOUD_WITNESS_INVALID`).
- Заголовок `Idempotency-Key` (строгий UUID) обязателен на всех 3 мутациях (`Register`, `Probe`, `Switch`). Заголовок `If-Match` строго формата `"v<N>"` (положительное целое `N`, соответствующее `row_version`) обязателен на `Switch` (`428 PRECONDITION_REQUIRED` при отсутствии, `400 CLOUD_WITNESS_INVALID` при неверном формате) и **запрещён** на `Register` и `Probe` (`400 CLOUD_WITNESS_INVALID` при передаче). Заголовок `ETag: "v<rowVersion>"` возвращается на `GET /settings` и `POST /switch` (двух маршрутах, читающих или продвигающих `cloud_witness_state.row_version`), и не возвращается на `POST /profiles` и `POST /profiles/:id/probe`.
- Каноническая формула дайджеста (по полям `CloudWitnessContext` из [authorization.service.ts:113-119](../apps/api/src/authz/authorization.service.ts#L113) и `requestDigest` из [dto.ts:242-243](../apps/api/src/channels/admin/dto.ts#L242)): `request_digest = sha256(canonicalJson({ actorStaffId: ctx.staffId, roleId: ctx.role.id, targetRef, ifMatch: rawIfMatch ?? null, body: canonicalBody }))`.
- Любой `4xx`-отказ (`400`, `403`, `404`, `409`, `412`, `428`) откатывает транзакцию и **никогда** не сохраняется в `cloud_witness_command_results`.

**Единый порядок шагов и lock DAG для всех 3 мутаций (каждый HTTP-ответ контроллера оборачивается в стандартный конверт `{ data, meta: { requestId } }` через `envelope(data)`):**
1. **`GetCloudWitnessSettings`** (`GET /api/v1/admin/cloud-witness/settings`, `cloud.witness.read`, `queryParams(req, [])`, `assertNoGetBody(req)`, `expectExactOrigin(req, this.webConfig.origin)`): возвращает `{ data: { activeGeneration, activeProfileRevisionId, activeProfileCode, rowVersion, generations, profiles }, meta: { requestId } }` и заголовок `ETag: "v<rowVersion>"`. **Поле `secret_ref` безусловно исключается** из DTO ответа.
2. **`RegisterCloudWitnessProfile`** (`POST /api/v1/admin/cloud-witness/profiles`, `cloud.witness.manage`, `Idempotency-Key`, запрет `If-Match`, `target_ref = <profileCode>`):
   - Шаг 1: `withCloudWitness` + `Origin`/`X-CSRF-Token` (`requireMutation`).
   - Шаг 2: инспекция `req.body` + строгая валидация DTO (`profileCode`, `endpoint`, `region`, `bucket`, `keyPrefix`, `secretRef`, `configurationDigest`, `reason` 1..500 симв. непустой, без неизвестных полей) и `Idempotency-Key` (`400` при ошибке или наличии `If-Match`).
   - Шаг 3: `pg_advisory_xact_lock(hashtextextended('cloud-witness:profile:' || profileCode, 0))` → `pg_advisory_xact_lock(idem)` → `replayed()` (если `request_digest` не совпал → `409 CLOUD_WITNESS_IDEMPOTENCY_CONFLICT`).
   - Шаг 4: вставка неизменяемой ревизии (следующий `revision = MAX + 1` гарантируется триггером), запись `cloud_witness_command_results` и аудита; ответ `201` (или `200` при replay) с телом `{ data: { applied: true, replayed: boolean, entityId: uuid, profileCode, revision: number }, meta: { requestId } }`.
3. **`ProbeCloudWitnessProfile`** (`POST /api/v1/admin/cloud-witness/profiles/:id/probe`, `cloud.witness.manage`, `Idempotency-Key`, запрет `If-Match`, тело `{}` + `emptyBody(req.body)`, `target_ref = <profileRevisionId>`):
   - **Разделение DB-транзакции и S3 I/O (без отката `FAIL`-записи):**
     - Фаза A (`withCloudWitness` короткая read-tx): проверка RBAC, валидация `:id` / `Idempotency-Key` / отсутствия `If-Match` / `emptyBody(req.body)`, `SELECT ... FROM foundation.cloud_witness_profile_revisions WHERE id = $id FOR KEY SHARE` (`404 CLOUD_WITNESS_NOT_FOUND` если отсутствует), `pg_advisory_xact_lock(idem)` → `replayed()` (при совпадении возвращает сохранённый `200`-исход, при конфликте `request_digest` → `409 CLOUD_WITNESS_IDEMPOTENCY_CONFLICT`), чтение параметров профиля для пробы, завершение read-tx.
     - Фаза B (вне транзакции БД): выполнение S3-пробы (`HeadBucket`/`ListObjectsV2(MaxKeys=1)` + `PutObject(If-None-Match: '*')` в `<keyPrefix>/probes/<probeId>.json` + `GetObject` SHA-256) с переводом любого сбоя в закрытый `reasonCode` (`^[A-Z0-9_]{2,64}$`).
     - Фаза C (`withCloudWitness` короткая write-tx): повторная блокировка ревизии `FOR KEY SHARE` + `pg_advisory_xact_lock(idem)` + повторный `replayed()`-чек на случай гонки, затем вставка в `foundation.cloud_witness_probes` с единой базой `v_probed_at := pg_catalog.clock_timestamp()` в SQL (`WITH ts AS (SELECT pg_catalog.clock_timestamp() AS t) INSERT ... VALUES (..., ts.t, CASE WHEN $status = 'PASS' THEN ts.t + interval '24 hours' ELSE NULL END) RETURNING probed_at, valid_until` — чтобы `probed_at` и `valid_until` разделяли точную микросекундную базу, а перекос часов Node и PostgreSQL никогда не вызывал ошибку `23514`), плюс запись квитанции в `cloud_witness_command_results` + аудит. Возвращает HTTP `200 { data: { applied: true, replayed: boolean, probeId: uuid, status: 'PASS' | 'FAIL', reasonCode: string | null, validUntil: string | null }, meta: { requestId } }` — **никогда** не бросает исключение внутри write-tx, чтобы `'FAIL'`-проба фиксировалась надёжно и идемпотентно.
4. **`SwitchCloudWitnessProfile`** (`POST /api/v1/admin/cloud-witness/switch`, `cloud.witness.manage`, `Idempotency-Key`, обязательный `If-Match: "v<N>"`, `target_ref = <targetProfileRevisionId>`), единый однотранзакционный жизненный цикл без взаимных блокировок (lock-order safe):
   - Шаг 1 (без транзакции БД): `Origin`/`X-CSRF-Token` (`requireMutation`), инспекция `req.body` + строгая stateless-валидация DTO (`targetProfileRevisionId` UUID, `reason` 1..500 симв. непустой, без неизвестных полей), `Idempotency-Key` (`400 CLOUD_WITNESS_INVALID`), наличие `If-Match` (`428 PRECONDITION_REQUIRED` при отсутствии, `400 CLOUD_WITNESS_INVALID` при неверном формате `"v<N>"`).
   - Шаг 2 (захват off-DB блокировки/очереди `CloudWitnessManifestPort` **до** входа в `AuthorizationService.withCloudWitness(...)` и append-only сверка незавершённого `PENDING` манифеста слота `K = G_pending` во всех бакетах `CLOUD_WITNESS_BOOTSTRAP_TARGETS` без удаления S3-объектов):
     - если для слота `K` уже существует валидно подписанный `gen-<K_padded_6>-ACTIVE.json`, он терминально перекрывает `PENDING`;
     - если для слота `K` существует только `PENDING` без `ACTIVE` и без `ABORTED`:
       - если `K` присутствует в `foundation.cloud_witness_generations` с совпадающим `(profileRevisionId, configurationDigest)` → записать перекрывающий `gen-<K_padded_6>-ACTIVE.json` (`PutObject` с `If-None-Match: *`) во все bootstrap-бакеты до продолжения (чтобы последующий `Switch` никогда не перешагнул `K`);
       - если `K` отсутствует в `cloud_witness_generations` **и** по всем контурным префиксам `<keyPrefix>/gen-<K_padded_6>/<contour>/` в целевом бакете 0 объектов → записать подписанный `gen-<K_padded_6>-ABORTED.json` (`If-None-Match: *`, без `DeleteObject`) во все bootstrap-бакеты, чтобы следующий `Switch` безопасно перезапустил слот `K` с новой попыткой `attempt`;
       - если `K` отсутствует в БД **и** в S3 `gen-<K_padded_6>/<contour>/` уже есть объекты → fail-closed `503` (`CloudWitnessFailure('CLOUD_WITNESS_UNAVAILABLE')`).
   - Шаг 3 (строго **одна** транзакция `AuthorizationService.withCloudWitness(proof, ['cloud.witness.manage'], fn)` с `SET LOCAL synchronous_commit = on`):
     - строгий lock DAG: `SELECT ... FROM foundation.cloud_witness_state WHERE singleton FOR UPDATE` → `SELECT ... FROM foundation.cloud_witness_profile_revisions WHERE id = $targetId FOR KEY SHARE` → `pg_advisory_xact_lock(hashtextextended('cloud-witness:cmd:' || $actorStaffId || ':' || $command || ':' || $idempotencyKey::text, 0))`;
     - `replayed()` в `foundation.cloud_witness_command_results` по `(actor_staff_id, command, idempotency_key)` с `request_digest` (replay-before-`412`, даже если `row_version` изменился; при несовпадении `request_digest` → `409 CLOUD_WITNESS_IDEMPOTENCY_CONFLICT`);
     - `404 CLOUD_WITNESS_NOT_FOUND` (если целевая ревизия отсутствует);
     - доменные `409`: `targetProfileRevisionId <> active_profile_revision_id` (иначе `409 CLOUD_WITNESS_PROFILE_CONFLICT`), наличие **последней** по `(probed_at DESC, id DESC)` пробы в `foundation.cloud_witness_probes` для `(target_profile_revision_id, configuration_digest)` со статусом `'PASS'` и `valid_until > clock_timestamp()` (иначе `409 CLOUD_WITNESS_PROBE_REQUIRED` / `CLOUD_WITNESS_PROBE_EXPIRED`);
     - `412 If-Match`: сверка `"v<N>"` против `cloud_witness_state.row_version` (при расхождении → `412 CLOUD_WITNESS_VERSION_CONFLICT`);
     - запись через `CloudWitnessManifestPort` Ed25519-подписанного **кумулятивного** манифеста `phase = 'PENDING'` с `headGeneration = G + 1` и полным массивом `generations[1..G+1]` (`<keyPrefix>/witness-manifests/gen-<G+1_padded_6>-PENDING.json` с `If-None-Match: *` во все сконфигурированные бакеты `CLOUD_WITNESS_BOOTSTRAP_TARGETS`, с обязательной проверкой присутствия целевого `profileCode` в `CLOUD_WITNESS_BOOTSTRAP_TARGETS` до записи — иначе fail-closed `503 CLOUD_WITNESS_UNAVAILABLE`), затем мутации БД (`foundation.cloud_witness_generations` с `active_generation + 1`, `foundation.cloud_witness_state`, `foundation.cloud_witness_command_results`, `audit_logs` с `reason`) и возврат управления из `fn`, чтобы `AuthorizationService` выполнил `PG COMMIT`.
   - Шаг 4 (строго **после** завершения `withCloudWitness(...)` под той же off-DB блокировкой с освобождением в `finally`):
     - при успешном возврате из `withCloudWitness(...)` (`PG COMMIT` выполнен) → записать перекрывающий кумулятивный манифест `phase = 'ACTIVE'` (`<keyPrefix>/witness-manifests/gen-<G+1_padded_6>-ACTIVE.json` с `If-None-Match: *`) во все бакеты `CLOUD_WITNESS_BOOTSTRAP_TARGETS`;
     - при ошибке/исключении до записи `ACTIVE` → записать `ABORTED` **только** после проверки, что `G+1` **не** закоммичен в `foundation.cloud_witness_generations` (учёт неоднозначного `COMMIT`) и в S3 `gen-(G+1)/<contour>/` ноль объектов (если `G+1` уже зафиксирован в БД с совпадающим `(profileRevisionId, configurationDigest)` — записать `ACTIVE`; если `G+1` отсутствует в БД, но S3 `gen-(G+1)/<contour>/` не пуст — оставить `PENDING` без `ABORTED` как fail-closed маркер).
     - Ответ `200` + `ETag: "v<newRowVersion>"` с телом `{ data: { applied: true, replayed: boolean, activeGeneration: number, activeProfileRevisionId: uuid, rowVersion: number }, meta: { requestId } }`.

### 4.4. Изолированный HTTP-словарь `CLOUD_WITNESS_STATUS` и `CloudWitnessFailure`

По аналогии с [errors.ts](../apps/api/src/channels/admin/errors.ts#L11) административный контур облачного журнала использует собственный `CloudWitnessFailure extends HttpException` и закрытую карту `CLOUD_WITNESS_STATUS` (без смешивания с `RequestFailureCode`, без изменения `P05_PROBLEM_STATUS` и без возврата сырых сообщений S3 SDK/драйвера):
- `400`: `CLOUD_WITNESS_INVALID`
- `403`: `CLOUD_WITNESS_FORBIDDEN`
- `404`: `CLOUD_WITNESS_NOT_FOUND`
- `409`: `CLOUD_WITNESS_PROBE_REQUIRED`, `CLOUD_WITNESS_PROBE_EXPIRED`, `CLOUD_WITNESS_IDEMPOTENCY_CONFLICT`, `CLOUD_WITNESS_PROFILE_CONFLICT`
- `412`: `CLOUD_WITNESS_VERSION_CONFLICT`
- `428`: `PRECONDITION_REQUIRED`
- `503`: `CLOUD_WITNESS_UNAVAILABLE` (на P05/P07 HTTP-маршрутах `IntakeProblemFilter` и `sendClientProblem` маппят `RequestFailure('DEPENDENCY_UNAVAILABLE')` в `503` с wire-кодом `'NOT_READY'` через `P05_PROBLEM_STATUS`).

### 4.5. Визуальная вкладка CRM «Настройки → Облачный журнал безопасности» (`D109` п. 1)

Фронтенд-реализация экрана управления облачным свидетелем входит непосредственно в состав `P07-STORE`:
1. **Размещение и маршрутизация в `apps/web/app/crm/access/`:**
   - `apps/web/app/crm/access/cloud-witness-client.ts` — строгий typed HTTP-клиент и runtime-декодеры ответов `/api/v1/admin/cloud-witness/*` (относительные URL, проверка конверта `{ data, meta: { requestId } }`, чтение `ETag: "v<rowVersion>"`, передача `X-CSRF-Token`, `Idempotency-Key` UUID и `If-Match: "v<rowVersion>"`, проверка сессии `proveSession`/`guardedRead` по образцу `p0305-client.ts`);
   - `apps/web/app/crm/access/cloud-witness.tsx` — React-секция вкладки «Облачный журнал безопасности», принимающая собственный типизированный IO-проп поверх `cloud-witness-client.ts` (формат `If-Match: "v<rowVersion>"` и чтение заголовка `ETag` на `GET /settings` и `POST /switch`), а **не** общий `IO` (`read`/`write`) из `p0305-client.ts` (который жёстко формирует `"p03-vN"` и не возвращает `ETag`);
   - подключение в [apps/web/app/crm/access/management.tsx](../apps/web/app/crm/access/management.tsx) и `apps/web/app/crm/access/desk.tsx`: условие видимости вкладки `'settings'` в `p03Tabs(a)` ([management.tsx:40](../apps/web/app/crm/access/management.tsx#L40)) и fallback активной подвкладки по умолчанию в `Settings` ([management.tsx:62](../apps/web/app/crm/access/management.tsx#L62)) расширяются проверкой `|| hasCloudWitness(a, 'cloud.witness.read')` (выбирая подвкладку `'cloud-witness'`, когда `company` и `available` отсутствуют), чтобы `SYSTEM ADMIN` без личных bootstrap-прав `P03` гарантированно видел раздел «Настройки и справочники → Облачный журнал безопасности», при сохранении `p03Tabs(adminWithoutCloudWitness) === []` на базах без миграции `043` (где `p07_store_present = false` и `cloudWitnessPermissions` отсутствует, благодаря чему `p0305-browser-smoke` и `p06-browser` остаются полностью неизменными); кнопки `Register` / `Probe` / `Switch` активны и доступны только при наличии `cloud.witness.manage`.
2. **Состав экрана и UX-правила безопасности:**
   - карточка текущего состояния: активный профиль (`YANDEX_CLOUD` — «Яндекс Облако на бесплатном тарифе по умолчанию» или `YANDEX_OBJECT_STORAGE`), `activeGeneration`, `rowVersion`, явный предупреждающий статус при активной стартовой seed-заглушке `'00000000-0000-4000-8000-000000000431'`, история поколений `generations[]` и таблица ревизий `profiles[]` с отображением `lastProbeStatus` (`PASS`/`FAIL`/`null`), `lastProbeAt` и `lastProbeValidUntil`;
   - кнопка запуска проверки связи **`Probe`** для выбранной ревизии (`POST /api/v1/admin/cloud-witness/profiles/:id/probe` с телом `{}`) и отображение полученного результата (`PASS`/`FAIL`, `reasonCode`, `validUntil`);
   - форма регистрации ревизии **`Register`** (`POST /api/v1/admin/cloud-witness/profiles`): выбор `profileCode`, фиксированные `endpoint = 'https://storage.yandexcloud.net'` и `region = 'ru-central1'`, поля `bucket`, `keyPrefix`, **только внешняя ссылка `secretRef`** (`^[a-z0-9][a-z0-9._:/-]{2,159}$` — поля для ввода сырых `accessKeyId`/`secretAccessKey` в UI строго запрещены!), `configurationDigest` и `reason` (`1..500` символов);
   - модальное подтверждение переключения бакета **`Switch`** (`POST /api/v1/admin/cloud-witness/switch`): доступно для неактивной ревизии со свежей `PASS`-пробой, требует явного ввода непустого `reason` (`1..500` символов без whitespace-only) и отправляет `If-Match: "v<rowVersion>"`, прочитанный из `ETag` последнего `GET /settings` / `POST /switch`. При ответе `409` / `412` / `428` клиент **никогда не выполняет слепой автоповтор мутации**, а перезагружает актуальный снимок через `refresh` и показывает понятное сообщение о конфликте состояния (согласованно с `desk.tsx:79-83`).
3. **Тестовое покрытие UI:** `apps/web/tests/p07-store-crm-ui.test.tsx` (рендеринг компонентов через `react-dom/server` `renderToStaticMarkup` и модульная проверка `cloud-witness-client.ts` в штатном Vitest `environment: 'node'` без добавления `jsdom` и `@testing-library/react`, с включением `'apps/web/tests/**/*.test.tsx'` в `vitest.config.mts:12`).

---

## 5. Мультипрофильное восстановление и сверка (`D103`, `D109`)

1. **Отсутствие фоновой миграции:** при переключении с `YANDEX_CLOUD` на `YANDEX_OBJECT_STORAGE` (или обратно) исторические объекты остаются в прежнем бакете под своим `gen-<N>`.
2. **Автоматический кумулятивный Ed25519-подписанный облачный манифест поколений (`CloudWitnessManifestPort`, `D109` п. 2):**
   - Манифест поколений хранится непосредственно в самих облачных бакетах из статического bootstrap-реестра `CLOUD_WITNESS_BOOTSTRAP_TARGETS` (`1..2` уникальных `profileCode` для `YANDEX_CLOUD` и/или `YANDEX_OBJECT_STORAGE`, с обязательным присутствием целевого профиля в реестре до `SwitchCloudWitnessProfile`) по append-only ключам `<keyPrefix>/witness-manifests/gen-<G_padded_6>-<PENDING|ACTIVE>.json` (и `ABORTED.json`), записываемым через `PutObject` с `If-None-Match: *` и автоматически зеркалируемым во все сконфигурированные bootstrap-бакеты без удаления/перезаписи объектов и без ручного хранения файлов у администратора.
   - **Кумулятивная каноническая схема JSON и Ed25519-подпись** (единая для `PENDING`, `ACTIVE` и `ABORTED`):
     - полезная нагрузка: `{ schemaVersion: 1, phase: 'PENDING' | 'ACTIVE' | 'ABORTED', headGeneration: G, attempt?: number, createdAt: string, generations: ReadonlyArray<{ generation: number, profileRevisionId: string, profileCode: 'YANDEX_CLOUD' | 'YANDEX_OBJECT_STORAGE', endpoint: 'https://storage.yandexcloud.net', region: 'ru-central1', bucket: string, keyPrefix: string, secretRef: string, configurationDigest: string, activatedAt: string }> }` (детерминированный канонический JSON без `undefined`, сортированные ключи, непрерывный массив `generations[1..G]` по возрастанию `generation = 1..G`);
     - подпись: `signatureHex` — `Ed25519` (`CLOUD_WITNESS_MANIFEST_PRIVATE_KEY` / `CLOUD_WITNESS_MANIFEST_PUBLIC_KEY`) над каноническим JSON полезной нагрузки с доменом `'fixlevelup:cloud-witness-manifest:v1'`.
     Хранение полного кумулятивного массива `generations[1..G]` гарантирует, что при нескольких переключениях (например, `G=2 -> G=3 -> G=4`) и последующем откате БД на старый снимок `G_db = 2` манифест `gen-000004-ACTIVE.json` сохраняет полные параметры всех промежуточных поколений (включая `G = 3` и `G = 4`), не теряя `G = 3`.
   - **2-фазное append-only разрешение без удаления S3-объектов:**
     - наличие валидно подписанного `gen-<K_padded_6>-ACTIVE.json` терминально перекрывает `gen-<K_padded_6>-PENDING.json` для слота `K`;
     - если для максимального слота `K` существует только `PENDING` без `ACTIVE` и без `ABORTED`:
       - при наличии `K` в `foundation.cloud_witness_generations` с совпадающим `(profileRevisionId, configurationDigest)` — дозаписывается `gen-<K_padded_6>-ACTIVE.json`;
       - при отсутствии `K` в БД **и** нуле объектов по всем контурным префиксам `<keyPrefix>/gen-<K_padded_6>/<contour>/` в целевом бакете — при запуске `Switch` записывается подписанный `gen-<K_padded_6>-ABORTED.json` (а в read-only сверке такой пустой незакоммиченный хвост игнорируется; следующий `Switch` перезапускает слот `K` с проверкой 0 объектов и увеличенным `attempt`);
       - если `K` отсутствует в БД, но в `gen-<K_padded_6>/<contour>/` уже есть объекты — фиксируется неразрешённый рассинхрон (fail-closed).
   - **Строгое разведение штатного runtime и операторских процедур восстановления (`D109` п. 2):**
     - **Штатный runtime (старт сервера и живая запись):** при `G_manifest > G_db`, неверной подписи манифеста, неразрешённом непустом `PENDING` или нарушении паритета `(profileRevisionId, configurationDigest)` на `1..G_manifest` старт и живая запись немедленно блокируются fail-closed (`DEPENDENCY_UNAVAILABLE` / `FileLedgerError('LEDGER_UNAVAILABLE')`), исключая split-brain запись поверх откатанной БД.
     - **Операторские процедуры сверки и восстановления после отката/снимка (`RevocationReconciler.reconcile`, `verifyAndRestore037Cutover`, `rescrubFileRestore`):** обнаружение `G_manifest > G_db` является целевым сценарием восстановления после отката БД (`D103`, `D109`). `multi-profile-reader` проверяет Ed25519-подпись кумулятивного манифеста из `CLOUD_WITNESS_BOOTSTRAP_TARGETS`, проверяет непротиворечивость общего префикса с БД `043` (если таблицы `043` присутствуют) и **обязан вычитать полную цепочку поколений `1..MAX(G_db, G_manifest)`** из `manifest.generations`, применяя все post-snapshot отзывы и физические удаления! При чтении контурных событий S3-листинг для `generation = 1` пропускается **тогда и только тогда**, когда запись `generation = 1` ссылается на seed-заглушку `'00000000-0000-4000-8000-000000000431'`. Отказом fail-closed в режиме restore служат невалидная подпись манифеста, конфликт на префиксе `1..G_db`, недоступность любого бакета из `1..MAX(G_db, G_manifest)`, незакрытый непустой `PENDING` без `ACTIVE` или разрыв цепочки событий.
   - **Межпоколенческое ограждение писателей (generation writer fencing):** при активации поколения `G+1` в старое поколение `G` не допускаются новые `PREPARE`/`append`/`pin` (разрешено только завершение уже начатого `prepare`-time `COMMIT`/`ABORT`), а сквозная цепочка `previousHash` / `entrySha256` продолжается непрерывно через границу `gen-G -> gen-(G+1)`.
3. **Алгоритм склейки цепочек (строго по контурным префиксам `<keyPrefix>/gen-<generation_padded_6>/<contour>/`, исключая `probes/` и `witness-manifests/`):**
   - **Для `RevocationReconciler.reconcile`:** для каждого поколения `1..MAX(G_db, G_manifest)` вычитываются все объекты `PREPARE`/`COMMIT`/`ABORT`, сводятся по `(prepareLsn, correlationId)` (приоритет терминального `COMMIT`/`ABORT` над `PREPARED`), проверяются отсутствие разрывов `prepareLsn = 1..highWatermark`, раздельная целостность цепочек (`PREPARE(lsn).previousHash = PREPARE(lsn-1).entrySha256`, а `COMMIT/ABORT.previousHash = PREPARE(lsn).entrySha256`) и отсутствие конфликтующих дубликатов `correlationId` или `prepareLsn`. Объединённый поток передаётся в цикл `applyCommittedFence` / `restore_unresolved_scopes` ([reconciler.ts:310-325](../apps/api/src/history/revocation/reconciler.ts#L310)).
   - **Для `verifyAndRestore037Cutover`:** `ClientFileLedgerPort.verifyLineage()` и `readDeletionEvents()` вычитывают события удаления по всем поколениям `1..MAX(G_db, G_manifest)`, проверяют непрерывность `seq = 1..headSeq` и `previousHash` по всей объединённой цепочке, а также обязательное предусловие `attestedAfterRestore === true` (в `ClientFileLedgerHead`) до передачи в `collectPostSnapshotDeletionTargets` ([p07-client-restore.ts:241-265](../apps/api/src/files/file-restore/p07-client-restore.ts#L241)).
   - **Для `rescrubFileRestore` (включая снимки `S0..S3` на [rescrub.ts:225](../apps/api/src/files/file-restore/rescrub.ts#L225)):** на этапе `'RESTORE_LEDGER'` ([rescrub.ts:298-300](../apps/api/src/files/file-restore/rescrub.ts#L298)) вызывается witness-aware `FileLedgerVerifier.verifyLineage(nextScope, manifest.base)` (опирающийся на `LedgerReadPort` и `DurableFloorStore.read` по всем поколениям `1..G` из кумулятивного облачного манифеста `CloudWitnessManifestPort` и опционального внешнего управляющего пула `043` **без обращения к целевой восстанавливаемой БД `S0..S3`**, где нет таблиц `043`), сверяя объединённую цепочку `FileLedger` и наивысший зафиксированный `LedgerFloor`. При отставании авторитета снимка возвращается `FileRestoreError('RESTORE_AUTHORITY')`; при недоступности любого поколения или выбросе `FileLedgerError('LEDGER_UNAVAILABLE')` на этапе `'RESTORE_LEDGER'` ошибка маппится в `FileRestoreError('RESTORE_LEDGER')`.

---

## 6. DDL миграции `043` (`20261207000100_p07_cloud_event_witness`)

Физическая миграция `043` следует строго после `040–042` (`P07-06a`). Все 5 таблиц создаются в схеме `foundation`, защищаются 3VL-safe `CHECK`-ограничениями, триггерами неизменяемости, отзывом прав у `PUBLIC` и `fixlevelup_runtime`, строго поколоночными `GRANT` и обязательным `DO $$`-блоком проверки отсутствия табличных привилегий. Миграция оборачивается в явную транзакцию с блокировками инварианта `admin` (`fixlevelup:admin-invariant`, `permissions`, `role_permissions`).

### 6.1. Таблицы, 3VL-safe CHECK и триггеры

```sql
-- 043: 20261207000100_p07_cloud_event_witness
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;
SELECT pg_advisory_xact_lock(hashtextextended('fixlevelup:admin-invariant', 0));
LOCK TABLE foundation.permissions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE foundation.role_permissions IN ACCESS EXCLUSIVE MODE NOWAIT;

-- Иммутабельные ревизии S3-профилей облачного журнала (секретов и поколений в этой таблице нет).
CREATE TABLE foundation.cloud_witness_profile_revisions (
    id                   uuid PRIMARY KEY,
    profile_code         varchar(32) NOT NULL,
    revision             bigint NOT NULL,
    endpoint             varchar(256) NOT NULL,
    region               varchar(64) NOT NULL,
    bucket               varchar(63) NOT NULL,
    key_prefix           varchar(128) NOT NULL,
    secret_ref           varchar(160) NOT NULL,
    configuration_digest varchar(64) NOT NULL,
    reason               text NOT NULL,
    created_by           uuid,
    created_at           timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT cloud_witness_profile_revisions_author_fkey FOREIGN KEY (created_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_profile_revisions_author_check
        CHECK (created_by IS NOT NULL OR (id = '00000000-0000-4000-8000-000000000431'::uuid AND profile_code = 'YANDEX_CLOUD' AND revision = 1)),
    CONSTRAINT cloud_witness_profile_revisions_profile_check
        CHECK (profile_code IN ('YANDEX_CLOUD', 'YANDEX_OBJECT_STORAGE')),
    CONSTRAINT cloud_witness_profile_revisions_revision_check CHECK (revision > 0),
    CONSTRAINT cloud_witness_profile_revisions_endpoint_check
        CHECK (endpoint = 'https://storage.yandexcloud.net'),
    CONSTRAINT cloud_witness_profile_revisions_region_check CHECK (region = 'ru-central1'),
    CONSTRAINT cloud_witness_profile_revisions_bucket_check
        CHECK (bucket ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'),
    CONSTRAINT cloud_witness_profile_revisions_prefix_check
        CHECK (key_prefix ~ '^[a-z0-9](?:[a-z0-9/_-]{0,126}[a-z0-9_-])?$' AND key_prefix !~ '(\.\.|//)'),
    CONSTRAINT cloud_witness_profile_revisions_secret_check
        CHECK (secret_ref ~ '^[a-z0-9][a-z0-9._:/-]{2,159}$'),
    CONSTRAINT cloud_witness_profile_revisions_digest_check
        CHECK (configuration_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT cloud_witness_profile_revisions_reason_check
        CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
    CONSTRAINT cloud_witness_profile_revisions_profile_rev_key UNIQUE (profile_code, revision),
    CONSTRAINT cloud_witness_profile_revisions_id_digest_key UNIQUE (id, configuration_digest)
);

-- Append-only журнал активации поколений (одна и та же ревизия может быть активирована повторно с новым generation).
CREATE TABLE foundation.cloud_witness_generations (
    generation          bigint PRIMARY KEY,
    profile_revision_id uuid NOT NULL,
    activated_by        uuid,
    activated_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason              text NOT NULL,
    CONSTRAINT cloud_witness_generations_revision_fkey FOREIGN KEY (profile_revision_id)
        REFERENCES foundation.cloud_witness_profile_revisions(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_generations_actor_fkey FOREIGN KEY (activated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_generations_actor_check
        CHECK (activated_by IS NOT NULL OR generation = 1),
    CONSTRAINT cloud_witness_generations_generation_check CHECK (generation > 0),
    CONSTRAINT cloud_witness_generations_reason_check
        CHECK (reason ~ '[^[:space:]]' AND char_length(reason) <= 500),
    CONSTRAINT cloud_witness_generations_gen_rev_key UNIQUE (generation, profile_revision_id)
);

-- 043: результаты предварительных проверок доступности (probe) для конкретной ревизии и дайджеста.
CREATE TABLE foundation.cloud_witness_probes (
    id                   uuid PRIMARY KEY,
    profile_revision_id  uuid NOT NULL,
    configuration_digest varchar(64) NOT NULL,
    status               varchar(16) NOT NULL,
    reason_code          varchar(64),
    probed_by            uuid NOT NULL,
    probed_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_until          timestamptz,
    CONSTRAINT cloud_witness_probes_revision_fkey FOREIGN KEY (profile_revision_id, configuration_digest)
        REFERENCES foundation.cloud_witness_profile_revisions(id, configuration_digest)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_probes_actor_fkey FOREIGN KEY (probed_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_probes_status_check CHECK (status IN ('PASS', 'FAIL')),
    CONSTRAINT cloud_witness_probes_valid_until_check CHECK (
        isfinite(probed_at)
        AND (
            (status = 'FAIL' AND valid_until IS NULL)
            OR (
                status = 'PASS'
                AND valid_until IS NOT NULL
                AND isfinite(valid_until)
                AND valid_until > probed_at
                AND valid_until <= probed_at + interval '30 days'
            )
        )
    ),
    -- 3VL-safe CHECK: закрытый код ошибки для FAIL и NULL для PASS.
    CONSTRAINT cloud_witness_probes_reason_check CHECK (
        (status = 'PASS' AND reason_code IS NULL)
        OR (status = 'FAIL' AND reason_code IS NOT NULL AND reason_code ~ '^[A-Z0-9_]{2,64}$')
    )
);

CREATE INDEX cloud_witness_probes_latest_idx
    ON foundation.cloud_witness_probes (profile_revision_id, configuration_digest, probed_at DESC, id DESC);

-- 043: синглтон текущего активного состояния облачного журнала.
CREATE TABLE foundation.cloud_witness_state (
    singleton                  boolean PRIMARY KEY DEFAULT true,
    active_profile_revision_id uuid NOT NULL,
    active_generation          bigint NOT NULL,
    row_version                bigint NOT NULL DEFAULT 1,
    updated_by                 uuid,
    updated_at                 timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT cloud_witness_state_singleton_check CHECK (singleton IS TRUE),
    CONSTRAINT cloud_witness_state_actor_check
        CHECK (updated_by IS NOT NULL OR row_version = 1),
    CONSTRAINT cloud_witness_state_revision_fkey FOREIGN KEY (active_profile_revision_id)
        REFERENCES foundation.cloud_witness_profile_revisions(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_generation_fkey FOREIGN KEY (active_generation)
        REFERENCES foundation.cloud_witness_generations(generation)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_gen_rev_fkey FOREIGN KEY (active_generation, active_profile_revision_id)
        REFERENCES foundation.cloud_witness_generations(generation, profile_revision_id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_actor_fkey FOREIGN KEY (updated_by)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_state_generation_check CHECK (active_generation > 0),
    CONSTRAINT cloud_witness_state_version_check CHECK (row_version > 0)
);

-- 043: журнал идемпотентности административных команд (replay-before-412; 4xx не сохраняются).
CREATE TABLE foundation.cloud_witness_command_results (
    actor_staff_id  uuid NOT NULL,
    command         varchar(64) NOT NULL,
    idempotency_key uuid NOT NULL,
    target_ref      varchar(128) NOT NULL,
    request_digest  varchar(64) NOT NULL,
    outcome         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (actor_staff_id, command, idempotency_key),
    CONSTRAINT cloud_witness_cmd_actor_fkey FOREIGN KEY (actor_staff_id)
        REFERENCES foundation.staff(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT cloud_witness_cmd_command_check
        CHECK (command IN ('REGISTER_CLOUD_WITNESS_PROFILE', 'PROBE_CLOUD_WITNESS_PROFILE', 'SWITCH_CLOUD_WITNESS_PROFILE')),
    CONSTRAINT cloud_witness_cmd_target_check CHECK (target_ref ~ '[^[:space:]]' AND btrim(target_ref) = target_ref),
    CONSTRAINT cloud_witness_cmd_digest_check CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    CONSTRAINT cloud_witness_cmd_outcome_check CHECK (jsonb_typeof(outcome) = 'object')
);
```

### 6.2. Функции, триггеры, права и поколоночный ACL

```sql
CREATE FUNCTION foundation.cloud_witness_immutable() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'Cloud witness table % is append-only', TG_TABLE_NAME
        USING ERRCODE = '23514';
END $$;

CREATE FUNCTION foundation.cloud_witness_no_truncate() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    RAISE EXCEPTION 'TRUNCATE is forbidden on cloud witness table %', TG_TABLE_NAME
        USING ERRCODE = '23514';
END $$;

CREATE FUNCTION foundation.cloud_witness_profile_revisions_seq_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    expected_rev bigint;
BEGIN
    SELECT COALESCE(MAX(revision), 0) + 1
      INTO expected_rev
      FROM foundation.cloud_witness_profile_revisions
     WHERE profile_code = NEW.profile_code;
    IF NEW.revision IS DISTINCT FROM expected_rev THEN
        RAISE EXCEPTION 'cloud_witness_profile_revisions.revision must be gapless (% expected)', expected_rev
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.cloud_witness_generations_seq_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    expected_gen bigint;
BEGIN
    SELECT COALESCE(MAX(generation), 0) + 1
      INTO expected_gen
      FROM foundation.cloud_witness_generations;
    IF NEW.generation IS DISTINCT FROM expected_gen THEN
        RAISE EXCEPTION 'cloud_witness_generations.generation must be gapless (% expected)', expected_gen
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.cloud_witness_state_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    latest_status varchar(16);
    latest_valid_until timestamptz;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'DELETE is forbidden on cloud_witness_state' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF current_user = 'fixlevelup_runtime' THEN
            RAISE EXCEPTION 'INSERT is forbidden for fixlevelup_runtime on cloud_witness_state'
                USING ERRCODE = '42501';
        END IF;
        IF NEW.singleton IS NOT TRUE OR NEW.row_version IS DISTINCT FROM 1 OR NEW.active_generation IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'cloud_witness_state initial row must have singleton=true, row_version=1, active_generation=1'
                USING ERRCODE = '23514';
        END IF;
        NEW.updated_at := clock_timestamp();
        RETURN NEW;
    END IF;
    IF NEW.singleton IS DISTINCT FROM OLD.singleton THEN
        RAISE EXCEPTION 'cloud_witness_state.singleton is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.row_version IS DISTINCT FROM OLD.row_version + 1 THEN
        RAISE EXCEPTION 'cloud_witness_state.row_version must increment by 1' USING ERRCODE = '23514';
    END IF;
    IF NEW.active_generation IS DISTINCT FROM OLD.active_generation + 1 THEN
        RAISE EXCEPTION 'cloud_witness_state.active_generation must increment by 1' USING ERRCODE = '23514';
    END IF;
    IF NEW.active_profile_revision_id IS NOT DISTINCT FROM OLD.active_profile_revision_id THEN
        RAISE EXCEPTION 'cloud_witness_state.active_profile_revision_id must change on switch'
            USING ERRCODE = '23514';
    END IF;
    SELECT p.status, p.valid_until
      INTO latest_status, latest_valid_until
      FROM foundation.cloud_witness_profile_revisions r
      JOIN foundation.cloud_witness_probes p
        ON p.profile_revision_id = r.id
       AND p.configuration_digest = r.configuration_digest
     WHERE r.id = NEW.active_profile_revision_id
     ORDER BY p.probed_at DESC, p.id DESC
     LIMIT 1;
    IF latest_status IS DISTINCT FROM 'PASS' OR latest_valid_until IS NULL OR latest_valid_until <= clock_timestamp() THEN
        RAISE EXCEPTION 'Target cloud witness profile revision requires fresh latest PASS probe'
            USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END $$;

CREATE TRIGGER cloud_witness_profile_revisions_seq_guard
    BEFORE INSERT ON foundation.cloud_witness_profile_revisions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_profile_revisions_seq_guard();
CREATE TRIGGER cloud_witness_profile_revisions_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_profile_revisions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_profile_revisions_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_profile_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_generations_seq_guard
    BEFORE INSERT ON foundation.cloud_witness_generations
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_generations_seq_guard();

CREATE TRIGGER cloud_witness_generations_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_generations
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_generations_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_generations
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_probes_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_probes
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_probes_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_probes
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_command_results_immutable
    BEFORE UPDATE OR DELETE ON foundation.cloud_witness_command_results
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_immutable();
CREATE TRIGGER cloud_witness_command_results_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_command_results
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

CREATE TRIGGER cloud_witness_state_guard
    BEFORE INSERT OR UPDATE OR DELETE ON foundation.cloud_witness_state
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_state_guard();
CREATE TRIGGER cloud_witness_state_no_truncate
    BEFORE TRUNCATE ON foundation.cloud_witness_state
    FOR EACH STATEMENT EXECUTE FUNCTION foundation.cloud_witness_no_truncate();

-- Каталожные права cloud.witness.* (D89: только SYSTEM ADMIN GLOBAL).
INSERT INTO foundation.permissions(code, module, description, protected, active) VALUES
    ('cloud.witness.read',   'cloud_witness', 'Read cloud security witness profiles and probes', false, true),
    ('cloud.witness.manage', 'cloud_witness', 'Probe and switch active cloud security witness profile', false, true)
ON CONFLICT (code) DO NOTHING;

INSERT INTO foundation.role_permissions(role_id, permission_code, scope_type, enabled)
    SELECT r.id, p.code, 'GLOBAL', true
    FROM foundation.roles r
    CROSS JOIN foundation.permissions p
    WHERE r.role_type = 'SYSTEM' AND r.code = 'ADMIN' AND p.module = 'cloud_witness'
ON CONFLICT (role_id, permission_code) DO NOTHING;

CREATE FUNCTION foundation.cloud_witness_role_permissions_admin_only_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.permission_code IN ('cloud.witness.read', 'cloud.witness.manage') THEN
        IF NEW.permission_code IS DISTINCT FROM OLD.permission_code
           OR NEW.role_id IS DISTINCT FROM OLD.role_id THEN
            RAISE EXCEPTION 'Cloud witness role_permissions key fields are immutable'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    IF NEW.permission_code IN ('cloud.witness.read', 'cloud.witness.manage') THEN
        IF NEW.scope_type IS DISTINCT FROM 'GLOBAL' OR NOT EXISTS (
            SELECT 1 FROM foundation.roles r
            WHERE r.id = NEW.role_id AND r.role_type = 'SYSTEM' AND r.code = 'ADMIN'
        ) THEN
            RAISE EXCEPTION 'Cloud witness permissions are restricted to SYSTEM ADMIN GLOBAL'
                USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER cloud_witness_role_permissions_admin_only_guard
    BEFORE INSERT OR UPDATE ON foundation.role_permissions
    FOR EACH ROW EXECUTE FUNCTION foundation.cloud_witness_role_permissions_admin_only_guard();

-- Начальный bootstrap generation = 1 (Option (a), симметрично 040):
-- стартовая заглушка YANDEX_CLOUD (требует Register + Probe PASS + Switch до live-записи).
-- Используем INSERT ... SELECT ... WHERE NOT EXISTS вместо ON CONFLICT DO NOTHING,
-- так как BEFORE INSERT *_seq_guard-триггеры срабатывают до ON CONFLICT.
INSERT INTO foundation.cloud_witness_profile_revisions (
    id, profile_code, revision, endpoint, region, bucket, key_prefix,
    secret_ref, configuration_digest, reason, created_by
)
SELECT
    '00000000-0000-4000-8000-000000000431'::uuid,
    'YANDEX_CLOUD',
    1,
    'https://storage.yandexcloud.net',
    'ru-central1',
    'unconfigured-bootstrap-placeholder',
    'bootstrap-placeholder',
    'env:cw_bootstrap_unconfigured',
    repeat('0', 64),
    'Initial P07-STORE bootstrap seed (generation 1)',
    NULL
WHERE NOT EXISTS (
    SELECT 1 FROM foundation.cloud_witness_profile_revisions
    WHERE profile_code = 'YANDEX_CLOUD' AND revision = 1
);

INSERT INTO foundation.cloud_witness_generations (
    generation, profile_revision_id, activated_by, reason
)
SELECT
    1,
    '00000000-0000-4000-8000-000000000431'::uuid,
    NULL,
    'Initial P07-STORE bootstrap generation 1'
WHERE NOT EXISTS (
    SELECT 1 FROM foundation.cloud_witness_generations WHERE generation = 1
);

INSERT INTO foundation.cloud_witness_state (
    singleton, active_profile_revision_id, active_generation, row_version, updated_by
) VALUES (
    true,
    '00000000-0000-4000-8000-000000000431',
    1,
    1,
    NULL
) ON CONFLICT (singleton) DO NOTHING;

-- Отзыв всех прав на таблицы и функции.
REVOKE ALL ON foundation.cloud_witness_profile_revisions,
    foundation.cloud_witness_generations,
    foundation.cloud_witness_probes,
    foundation.cloud_witness_state,
    foundation.cloud_witness_command_results FROM PUBLIC, fixlevelup_runtime;

REVOKE ALL ON FUNCTION foundation.cloud_witness_immutable(),
    foundation.cloud_witness_no_truncate(),
    foundation.cloud_witness_profile_revisions_seq_guard(),
    foundation.cloud_witness_generations_seq_guard(),
    foundation.cloud_witness_state_guard(),
    foundation.cloud_witness_role_permissions_admin_only_guard()
    FROM PUBLIC, fixlevelup_runtime;

-- Строго поколоночные гранты для fixlevelup_runtime (табличных GRANT нет; INSERT на cloud_witness_state запрещён).
-- UPDATE(id) на cloud_witness_profile_revisions необходим для SELECT ... FOR KEY SHARE в Probe/Switch (SQLSTATE 42501);
-- реальный UPDATE заблокирован BEFORE UPDATE триггером cloud_witness_profile_revisions_immutable (SQLSTATE 23514), а has_table_privilege остаётся false.
GRANT SELECT(id, profile_code, revision, endpoint, region, bucket, key_prefix,
        secret_ref, configuration_digest, reason, created_by, created_at),
      INSERT(id, profile_code, revision, endpoint, region, bucket, key_prefix,
        secret_ref, configuration_digest, reason, created_by),
      UPDATE(id)
    ON foundation.cloud_witness_profile_revisions TO fixlevelup_runtime;

GRANT SELECT(generation, profile_revision_id, activated_by, activated_at, reason),
      INSERT(generation, profile_revision_id, activated_by, reason)
    ON foundation.cloud_witness_generations TO fixlevelup_runtime;

GRANT SELECT(id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until),
      INSERT(id, profile_revision_id, configuration_digest, status, reason_code, probed_by, probed_at, valid_until)
    ON foundation.cloud_witness_probes TO fixlevelup_runtime;

GRANT SELECT(singleton, active_profile_revision_id, active_generation, row_version, updated_by, updated_at),
      UPDATE(active_profile_revision_id, active_generation, row_version, updated_by, updated_at)
    ON foundation.cloud_witness_state TO fixlevelup_runtime;

GRANT SELECT(actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome, created_at),
      INSERT(actor_staff_id, command, idempotency_key, target_ref, request_digest, outcome)
    ON foundation.cloud_witness_command_results TO fixlevelup_runtime;

-- Обязательная проверка отсутствия табличных прав (включая MAINTAIN).
DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY[
        'cloud_witness_profile_revisions',
        'cloud_witness_generations',
        'cloud_witness_probes',
        'cloud_witness_state',
        'cloud_witness_command_results'
    ] LOOP
        IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
            'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
            RAISE EXCEPTION 'Table-level privilege forbidden on foundation.%', rel;
        END IF;
    END LOOP;
END $$;

COMMIT;
```

---

## 7. Интеграция в профиль БД, сборку, логирование и тесты

### 7.1. Обновление каталога профиля P07, фикстур и CI-инвентаря

При реализации `P07-STORE` (после `040–042`) обновляются все связанные реестры миграций и пины:
- [p07-profile-catalog.ts](../apps/api/src/infrastructure/database/p07-profile-catalog.ts):
  - `P07_HEAD = '20261207000100_p07_cloud_event_witness'`;
  - `P07_MIGRATIONS`: добавляется `P07_HEAD` (производный `P07_EXPECTED_MIGRATION_COUNT = 24 + P07_MIGRATIONS.length` увеличивается с `42` до `43`);
  - `P07_CLOUD_WITNESS_CATALOG_CODES = ['cloud.witness.read', 'cloud.witness.manage'] as const`, композируется в `P07_CATALOG_CODES` (симметрично `P07_CHANNEL_CATALOG_CODES` и `P07_CATALOG_CODES` в [p07-profile-catalog.ts:173-181](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L173)), а массив `$3` в `probeP07Catalog` ([p07-profile-catalog.ts:725-734](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L725), `:730`) расширяется до `[...P07_CHANNEL_CATALOG_CODES, ...P07_CLOUD_WITNESS_CATALOG_CODES]`;
  - `P07_POST_04_TABLES` ([p07-profile-catalog.ts:65-85](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L65), который питает `P07_TABLES`): добавляются 5 таблиц `043` (`'cloud_witness_profile_revisions'`, `'cloud_witness_generations'`, `'cloud_witness_probes'`, `'cloud_witness_state'`, `'cloud_witness_command_results'`);
  - `P07_POST_04_FUNCTIONS` ([p07-profile-catalog.ts:136-159](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L136), который питает `P07_FUNCTIONS`): добавляются 6 функций `043` (`'cloud_witness_immutable'`, `'cloud_witness_no_truncate'`, `'cloud_witness_profile_revisions_seq_guard'`, `'cloud_witness_generations_seq_guard'`, `'cloud_witness_state_guard'`, `'cloud_witness_role_permissions_admin_only_guard'`);
  - пересчитываются `P07_PINS` (`metadata`, `enforcement`) и `P07_HISTORY_MANIFEST_DIGEST`;
- [prisma/schema.prisma](../prisma/schema.prisma): синхронизация 5 моделей миграции `043` (`cloud_witness_profile_revisions`, `cloud_witness_generations`, `cloud_witness_probes`, `cloud_witness_state`, `cloud_witness_command_results`) с типами и индексами SQL, включая добавление **5 обратных коллекций связей на `model Staff`** (`created_by`, `activated_by`, `probed_by`, `updated_by`, `actor_staff_id`) для прохождения `prisma validate` / `prisma generate`;
- [legacy-readiness.ts](../apps/api/src/infrastructure/database/legacy-readiness.ts): обновляется `P07_CATALOG_PIN` (триггер на `foundation.role_permissions`), а в SQL-проверку `p07_04_only` на [legacy-readiness.ts:672-676](../apps/api/src/infrastructure/database/legacy-readiness.ts#L672) добавляются условия отсутствия артефактов `043` (`to_regprocedure('foundation.cloud_witness_role_permissions_admin_only_guard()') IS NULL`, `NOT EXISTS (SELECT 1 FROM foundation.permissions WHERE code LIKE 'cloud.witness.%')`, `to_regclass('foundation.cloud_witness_state') IS NULL`), чтобы частично применённый `043` не мог пройти по ветке `P07_035_CATALOG_PIN`;
- [auth-db-fixture.ts:37-74](../apps/api/tests/auth-db-fixture.ts#L37): в `expectedP07Steps` добавляется `'20261207000100_p07_cloud_event_witness'` (после `040–042`);
- [infra/p0305-browser-smoke/launch.mjs](../infra/p0305-browser-smoke/launch.mjs): в `EXCLUDED_P07_MIGRATIONS` добавляется `'20261207000100_p07_cloud_event_witness'`;
- [infra/p0305-browser-smoke/inventory-check.mjs](../infra/p0305-browser-smoke/inventory-check.mjs): обновляются ожидаемая длина цепочки (`42 -> 43`), `slice`-сдвиг и хвостовая проверка;
- [apps/api/tests/p07-profile-db.test.ts](../apps/api/tests/p07-profile-db.test.ts) (`P07_HEAD` на `:73` и `capped.continueChain()` на `:206-216`), [apps/api/tests/p07-upgrade-db.test.ts](../apps/api/tests/p07-upgrade-db.test.ts) (массив `applied` на `:262-272`) и [apps/api/tests/p07-06-migrations-db.test.ts](../apps/api/tests/p07-06-migrations-db.test.ts) (обновление `P07_HEAD` на `:271` и ожидания `upgraded.continueChain()` на `:305-310` с учётом `043`): актуализация проверок профиля `043` и upgrade-пути;
- [apps/api/tests/p03-authorization-unit.test.ts:118-124](../apps/api/tests/p03-authorization-unit.test.ts#L118), [apps/api/tests/rbac-authz.test.ts:347-362](../apps/api/tests/rbac-authz.test.ts#L347) и [apps/web/tests/p07-06-authz.test.ts](../apps/web/tests/p07-06-authz.test.ts): актуализация unit/DB-тестов policy-SQL (`to_regclass('foundation.cloud_witness_command_results') IS NOT NULL AS p07_store_present`, отсутствие `cloudWitnessPermissions` без `043`) и Web Role Editor для `cloud.witness.*`;
- CRM Web UI (`apps/web/app/crm/access/`): создание `cloud-witness-client.ts`, `cloud-witness.tsx` (с собственным IO-пропом поверх `cloud-witness-client.ts`, а не `p0305-client.ts`), подключение вкладки «Облачный журнал безопасности» в `desk.tsx` и `management.tsx` (`:40` и `:62` с `|| hasCloudWitness(a, 'cloud.witness.read')`, наряду с `api.ts` и `workspace.ts`) и тест `apps/web/tests/p07-store-crm-ui.test.tsx` (SSR-рендеринг через `react-dom/server` `renderToStaticMarkup` + проверка `cloud-witness-client.ts` в Vitest `environment: 'node'` без добавления `jsdom` / `@testing-library/react`);
- [vitest.config.mts:12](../vitest.config.mts#L12) и [.github/workflows/ci.yml:394](../.github/workflows/ci.yml#L394): добавление `'apps/web/tests/**/*.test.tsx'` в `test.include` в `vitest.config.mts:12`, синхронное обновление счётчика тестовых утверждений `p06-results.mjs` в `.github/workflows/ci.yml:394` (после добавления новых unit/DB/UI-тестов `P07-STORE`) и соблюдение opt-in правила `FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1` для новых изолированных DB-тестов.

### 7.2. Сборка и release-барьер до приёмки

До прохождения отдельного release gate:
- В [apps/api/tsconfig.build.json](../apps/api/tsconfig.build.json) в массив `"exclude"` добавляется `"src/infrastructure/cloud-witness"`;
- В [apps/api/scripts/build-release.mjs](../apps/api/scripts/build-release.mjs) в массив `prohibited` добавляется `'infrastructure/cloud-witness'`, чтобы `assertReleaseTree` гарантировал отсутствие несертифицированного кода в `dist/`;
- В статическом тесте чистого release-билда [apps/api/tests/p05-release-composition.test.ts](../apps/api/tests/p05-release-composition.test.ts) добавляются `'infrastructure/cloud-witness'` в `EXCLUDED` (`:32-45`) и `EXCLUDED_DIRECTORIES` (`:46-54`), запрещённый маршрутный литерал `'/api/v1/admin/cloud-witness'` (`:132-141`) и запрещённый маркер контроллера `'CloudWitnessController'` (`:155-159`).
- **Нулевые импорты из R-компилируемых модулей:** до прохождения release gate ни один R-компилируемый модуль (`app.module.ts`, `files/file-ledger/*`, `files/file-restore/rescrub.ts`, `authz/*`, `roles/*`, `staff/*`) не имеет права импортировать `src/infrastructure/cloud-witness/**` (иначе `tsconfig.build.json` потянет исключённый модуль в `dist/`).

### 7.3. `SafeLogger` (`TechnicalEvent`)

В [apps/api/src/runtime/safe-logger.ts:5-9](../apps/api/src/runtime/safe-logger.ts#L5) тип `TechnicalEvent` расширяется закрытым перечнем технических событий без ПД, ключей и URL:
- `'cloud_witness_unavailable'`
- `'cloud_witness_integrity_violation'`
- `'cloud_witness_profile_switched'`
- `'cloud_witness_probe_failed'`

### 7.4. Обязательный набор тестов (без `skip`)

Все серверные тесты `apps/api/tests/p07-store-*.test.ts` используют собственный **in-process Node HTTP/HTTPS S3-стенд на `127.0.0.1:0`** (а не внешний демон Garage), так как шаг `p07-verify` в `.github/workflows/ci.yml:372-395` запускает `vitest run p07-` внутри контейнера `p05-lab` без Garage с жёстким гейтом `p06-results.mjs ... --skipped 0`.

| Тестовый файл | Проверяемые инварианты |
|---|---|
| `apps/api/tests/p07-store-client-unit.test.ts` | Валидация конфигурации (`https://storage.yandexcloud.net`, `ru-central1`, TLS 1.2+ через plain-object `requestHandler` с `https.Agent({ minVersion: 'TLSv1.2' })` без `@smithy/node-http-handler`, запрет HTTP/неизвестных хостов, `CLOUD_WITNESS_BOOTSTRAP_TARGETS` с `1..2` уникальными `profileCode`), `PutObject` с `If-None-Match: *`, `412` match (idempotent) vs `412` mismatch (fail-closed), кумулятивный манифест `CloudWitnessManifestPort` (`PENDING`/`ACTIVE`/`ABORTED`, Ed25519, зеркалирование по `CLOUD_WITNESS_BOOTSTRAP_TARGETS`), таймауты, ограничение размера ответа, отсутствие утечки секретов и сырых SDK-ошибок |
| `apps/api/tests/p07-store-dualwrite.test.ts` | Все 3 контура (`RevocationJournalPort` с `recordCommittedFence` до `journal.commit`, `FileLedger` с дочитыванием `previousHash` через `getEvents` и делегированием `verifyMembership` штатному `createFileLedgerVerifier` + `DurableFloorStore`, `ClientFileLedgerPort`) в синхронном dual-write: успех при подтверждении обоих контуров, `DEPENDENCY_UNAVAILABLE` / `LEDGER_UNAVAILABLE` при отказе S3, запрет пост-коммитного `abort()`, idempotent local-ahead S3 catch-up |
| `apps/api/tests/p07-store-profiles-db.test.ts` | Регистрация, проба и переключение `YANDEX_CLOUD` ↔ `YANDEX_OBJECT_STORAGE` (полный `assertNoGetBody(req)` + `boundedJson` в `Test.createTestingModule` и `expectExactOrigin` на `GET /settings`, `reason`, `If-Match`, replay-before-`412`, `idempotency_key uuid`, lock DAG, запрет записи `4xx` в `cloud_witness_command_results`, отказ без свежей `PASS`-пробы или при отсутствии целевого профиля в `CLOUD_WITNESS_BOOTSTRAP_TARGETS`, триггеры append-only/state guard/role_permissions guard, поколоночный ACL и `has_table_privilege = false`) |
| `apps/api/tests/p07-store-authz.test.ts` | Полная проверка RBAC (`cloud.witness.read`, `cloud.witness.manage`): допуск только `SYSTEM ADMIN` (`GLOBAL`), отказ для других ролей, не-CRM principal и попыток делегирования (`staff.service.ts` `row.scope === 'GLOBAL'`) |
| `apps/api/tests/p07-store-recovery.test.ts` | Разведение runtime (`G_manifest > G_db` → fail-closed `DEPENDENCY_UNAVAILABLE`) и операторского восстановления (`D103`, `D109`): цепочка переключений `G=2 -> G=3 -> G=4` → откат БД на `G_db=2` (сохранение `G=3` из кумулятивного манифеста!) и восстановление снимков `S0..S3` без таблиц `043` в `rescrubFileRestore` → `RevocationReconciler`, `verifyAndRestore037Cutover` (`attestedAfterRestore = true`) и `rescrubFileRestore` (`FileLedgerVerifier.verifyLineage` -> `FileRestoreError('RESTORE_LEDGER')`) вычитывают `1..MAX(G_db, G_manifest)` и применяют все post-snapshot отзывы и удаления |
| `apps/api/tests/p07-store-migrations-db.test.ts` | Чистая установка, upgrade `042 -> 043` с сохранением данных и полный цикл `pg_dump --format=custom` → `pg_restore` в чистую БД (корректное восстановление post-data триггеров), проверка `P07_PROFILE_PINS`, `probeP07Family`, `P07_EXPECTED_MIGRATION_COUNT`, `legacy-readiness.ts` `p07_04_only` guard |
| `apps/web/tests/p07-store-crm-ui.test.tsx` | Вкладка CRM «Настройки → Облачный журнал безопасности» (`cloud-witness.tsx` с собственным IO-пропом поверх `cloud-witness-client.ts`, подключение в `management.tsx:40, 62` с `hasCloudWitness(a, 'cloud.witness.read')` и `p03Tabs(adminWithoutCloudWitness) === []`; рендер через `react-dom/server` `renderToStaticMarkup` в Vitest `environment: 'node'` без `jsdom`/`@testing-library/react`, `'apps/web/tests/**/*.test.tsx'` в `vitest.config.mts:12`): видимость при `cloud.witness.read`, активность `Register`/`Probe`/`Switch` при `cloud.witness.manage`, форма `Register` только с `secretRef` (без сырых ключей), запуск `Probe`, модальное подтверждение `Switch` с `reason` (`1..500`) и `If-Match: "v<rowVersion>"` из `ETag`, отсутствие автоповтора мутации при `409`/`412` |
| `apps/api/tests/p05-release-composition.test.ts` | Статическое доказательство release-барьера чистой сборки `tsconfig.build.json`: `'infrastructure/cloud-witness'` в `EXCLUDED` + `EXCLUDED_DIRECTORIES`, отсутствие маршрутного литерала `'/api/v1/admin/cloud-witness'` и контроллера `'CloudWitnessController'` в артефактах `R` |
| `apps/api/tests/p07-06-migrations-db.test.ts` | Обновлённый `P07_HEAD` (`:271`) и `continueChain()` (`:305-310`) с включением `043` |
| `apps/api/tests/p03-authorization-unit.test.ts` | Проверка зонда `p07_store_present` в едином policy-lookup (`:118-124`) |
| `apps/api/tests/p07-profile-db.test.ts` | Проверка профиля БД `P07` с миграцией `043` (таблицы, функции, пины, поколоночный ACL) |
| `apps/api/tests/p07-upgrade-db.test.ts` | Проверка сквозного upgrade-пути БД с включением `043` |
| `infra/p0305-browser-smoke/inventory-check.mjs` | Проверка обновлённой цепочки из 43 миграций |
| `apps/api/tests/p07-client-files-restore-db.test.ts` | Регрессия контура `P07-04c` на локальном синтетическом контуре |
| `apps/api/tests/file-storage-unit.test.ts` | Регрессия изоляции `files/storage/config.ts` (`LOOPBACK_ENDPOINT`) и закрытой поверхности `files/storage/index.ts` |
