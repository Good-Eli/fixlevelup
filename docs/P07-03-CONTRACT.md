# P07-03 — контракт реализации: привязка веб-заявки и телефонное оформление

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро контракта](P07-CORE-CONTRACT.md), [спецификация 03](P07-03-SPEC.md), [сценарии А1, А1.2, А3](P07-SCENARIOS.md), [операции P07](P07-OPERATIONS.md#а1-веб-форма-и-двусторонняя-привязка), [контракт 02](P07-02-CONTRACT.md), [план](P07-PLAN.md#L36).

Документ описывает срезы **03a** и **03b** и не переопределяет ядро: идентичность, доказательство, согласие, актор `C`, идемпотентность, статусы, видимость, коды отказа и порядок миграций берутся из [P07-CORE-CONTRACT](P07-CORE-CONTRACT.md) (§1–§12). Доказанная база P05 (`request_session_submits`, `request_effect_guard`, F-сессии, workflow-реестр) не переписывается.

**Граница документа.** Это проектный контракт, не реализация. Ни одна таблица, функция, маршрут или проверка отсюда не создана.

## 1. Статус и область

| Что | Источник | Роль 03 |
|---|---|---|
| F-сессия как единственный якорь F-доказательства, CSRF, срок, отзыв | [service.ts:362-379](../apps/api/src/form-session/service.ts#L362), [legal-sessions.ts:83-108](../apps/api/src/settings/legal/legal-sessions.ts#L83) | Используется как есть |
| `request_session_submits` — ребро подачи, одно на заявку и на сессию | [migration.sql:124-149](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L124) | Используется как есть |
| `request_effect_guard` — исчерпывающая классификация команд | [migration.sql:359-562](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L359) | Расширяется добавочно (§8) |
| `is_waiting_link` — генерируемая колонка от статуса | [migration.sql:75-76](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L75) | Используется как есть |
| Правила продолжения истории, Б3.1, перевыдача | [P07-02-CONTRACT](P07-02-CONTRACT.md) §3–§5 | Обязательный вход 03 |
| `CompleteChannelLink`, `BindAdditionalRequestEndpoint` | [registry.ts:382-389](../apps/api/src/requests/workflow/registry.ts#L382), [LATE_COMMANDS](../apps/api/src/requests/workflow/registry.ts#L105) | **Вводятся в исполняемый набор** (§8) |
| Обратный звонок А1.1, доставка, интерфейсы | ядро §13 | Не входят в 03 (P07-05, P07-06) |

Область 03 — **завершение двух незавершённых путей приёма**: поданная веб-заявка, ожидающая канала, и телефонное обращение, начатое вне веб-формы.

## 2. Срезы 03a и 03b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **03a** | `CompleteChannelLink` исполним для `F+CLAIMANT`: challenge из исходной F, кандидат от подтверждённого endpoint, подтверждение в исходной форме, атомарное потребление и grant, ровно один переход в `MANAGER_REVIEW` | `apps/api/src/requests/channel-link/` (новый модуль), `apps/api/src/requests/{intake,workflow}`, `prisma/migrations/033_p07_channel_link/`, `apps/api/tests/p07-channel-link-*.test.ts` | 02, P05 | Пересланный deep link, чужой F, истёкший и потреблённый токен не дают доступа; повтор не расширяет права; вторая попытка перехода отвергается |
| **03b** | Самозвонок по коду (А1.2) и телефонная заявка (А3): изолированная очередь недооформленных обращений, одноразовый код с TTL и лимитами, отметка «Не подтверждён клиентом», конвертация только из `READY` | `apps/api/src/{requests,files}`, `prisma/migrations/034_p07_intake_call_codes/`, `apps/api/tests/p07-call-code-*.test.ts`, `apps/api/tests/p07-phone-intake-*.test.ts` | 03a, P05 | Код расходуется один раз; номер отсутствует в записи до внесения менеджером; очередь видна только уполномоченным менеджерам; переносит только `READY`; служебный номер не создаёт клиентского доступа |

**03a не включает:** initial intake из бота (P07-01b), групповое чтение (P07-04), доставку уведомлений (P07-05), интерфейсы QR (P07-06).
**03b не включает:** обратный звонок А1.1 (P07-05), доказательное восстановление утраченной F-сессии, реальные адаптеры.

## 3. 03a — привязка поданной веб-заявки через исходную F-сессию

### 3.1. Две стороны и четыре фазы

`CompleteChannelLink` — команда класса `F+CLAIMANT`: форма даёт основание, платформенный endpoint даёт подтверждённый номер. Ни одна сторона не действует в одиночку.

| Фаза | Сторона | Что происходит | Запись |
|---|---|---|---|
| **F** | исходная F-сессия | создаёт защищённый challenge на конкретную поданную заявку; QR и прямая ссылка кодируют один и тот же токен | `channel_link_challenges`, `state='ISSUED'` |
| **CLAIMANT** | подтверждённый endpoint | открывает бота по токену, предъявляет доказательство номера; сервер применяет правила 02 и формирует кандидата | `state='CANDIDATE'`, `candidate_endpoint_id`, `candidate_proof_id` |
| **F-показ** | исходная F-сессия | видит только состояние своего оформления и минимальные признаки кандидата | ничего |
| **F+CLAIMANT** | исходная F-сессия | подтверждает кандидата в том же контексте; атомарное потребление и grant | `state='CONFIRMED'`, `endpoint_bindings`, `request_channel_origins`, `MANAGER_REVIEW` |

Предусловия F-фазы: действующая F-сессия (`request_sessions.revoked_at IS NULL`, `expires_at > dbClock`); заявка в `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK`; ребро `request_session_submits` этой же сессии существует ([migration.sql:124-149](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L124)). Номер, введённый на сайте, — подсказка: кандидатом он не становится ([03-SPEC:15](P07-03-SPEC.md#L15)).

### 3.2. Таблица `channel_link_challenges`

Колонки: `id`, `request_id`, `session_id`, `provider`, `option_version_id`, `token_hash`, `token_key_id`, `issued_at`, `expires_at`, `state`, `candidate_endpoint_id`, `candidate_binding_id`, `candidate_proof_id`, `candidate_number_digest`, `consumed_at`, `event_id`. `session_id` — публичный F-селектор (`request_sessions.id`); `token_hash` — keyed hash непредсказуемого токена, сам токен не хранится.

Ограничения: `state IN ('ISSUED','CANDIDATE','CONFIRMED','EXPIRED','REVOKED')`; `provider IN ('TG','VK','MAX')`; `octet_length(token_hash)=32`; `token_hash` уникален; `expires_at > issued_at`; `(state='CONFIRMED') = (consumed_at IS NOT NULL AND event_id IS NOT NULL)`; `(state IN ('CANDIDATE','CONFIRMED')) = (candidate_endpoint_id IS NOT NULL AND candidate_proof_id IS NOT NULL)`.

Частичные уникальные индексы: `channel_link_challenges_open_session_key (session_id) WHERE state IN ('ISSUED','CANDIDATE')` — у сессии один живой challenge; `channel_link_challenges_confirmed_request_key (request_id) WHERE state='CONFIRMED'` — заявка подтверждается один раз.

### 3.3. Фаза CLAIMANT: формирование кандидата

Endpoint предъявляет токен и доказательство. Проверки: `token_hash` найден и `state='ISSUED'`; `T0 < expires_at`; доказательство по таблице ядра §2.2; `provider` challenge совпадает с провайдером подключения; заявка всё ещё в waiting-статусе; решение 02 (`continueHistory`) даёт `CONTINUED` либо `ISOLATED` с привязкой.

Кандидат записывается только при успехе всех проверок; иначе challenge остаётся `ISSUED`, а клиент получает нейтральный ответ. Кандидат **не** читает форму и **не** раскрывает историю: проекция содержит провайдера, маскированный номер и запрошенный статус ([03-SPEC:16](P07-03-SPEC.md#L16), [операции §А1](P07-OPERATIONS.md#L22)).

### 3.4. Фаза F+CLAIMANT: подтверждение

Одна транзакция под `SELECT ... FOR UPDATE` на challenge, затем на заявке.

**Порядок диктуется внешними ключами, а не удобством чтения.** `channel_link_challenges.event_id` и `channel_link_completions.event_id` — обычные (не отложенные) внешние ключи на `request_events`. Поэтому событие создаётся **раньше**, чем на него ссылаются. Прежняя редакция записывала `event_id` шагом 3, а событие создавала шагом 6: вставка падала с `23503`.

| № | Шаг | Почему здесь |
|---|---|---|
| 1 | Повторно проверить F-доказательство (CSRF, срок, отзыв) — F не подтверждает чужой контекст | дешёвый отказ до записей |
| 2 | Повторно проверить кандидата: `state='CANDIDATE'`, `T0 < challenge.expires_at`, доказательство принято по D61 и пригодно для этой команды, привязка кандидата `ACTIVE`, основание 02 действует | то же |
| 3 | Обеспечить привязку кандидата: `endpoint_bindings` (если 02 ещё не создала) — нужна для `completions.binding_id` и `origins.binding_id` | FK |
| 4 | `UPDATE requests SET status='MANAGER_REVIEW' WHERE id=$id AND status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK')` — ровно одна строка, иначе `CONFLICT`; `is_waiting_link` сбрасывается автоматически ([migration.sql:75-76](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L75)) | до события: receipt фиксирует состояние после перехода |
| 5 | `writeEffect` ([effects.ts:96-115](../apps/api/src/requests/intake/effects.ts#L96)) с `principal='F:<session>'` — **создаёт строку `request_events`**, аудит, outbox и receipt | событие должно существовать до ссылок на него |
| 6 | `UPDATE channel_link_challenges SET state='CONFIRMED', consumed_at=$T0, event_id=$event` | FK на уже созданное событие |
| 7 | `INSERT channel_link_completions(request_id, challenge_id, event_id, binding_id)` | FK на событие и привязку |
| 8 | `INSERT request_channel_origins` с `proof_id`, `consent_id` канала, `binding_id` | последним: требует всё предыдущее |
| 9 | `COMMIT` — отложенный `request_effect_guard` проверяет, что `channel_link_completions` с этим `event_id` существует | единственная точка, где состав транзакции виден целиком |

**Почему `writeEffect` можно звать до `UPDATE requests`.** Нет: receipt пишет `resulting_status` и `version` из строки заявки, поэтому статус меняется шагом 4, а событие пишется шагом 5 — иначе receipt зафиксировал бы прежнее состояние. Обратный порядок (событие, потом статус) дал бы receipt с `WAITING_*` при фактическом `MANAGER_REVIEW`.

**Почему отложенный guard не спасает от перестановки.** `request_effect_guard` объявлен `DEFERRABLE INITIALLY DEFERRED` ([migration.sql:563-564](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L563)) и проверяет состав на `COMMIT`. Но внешние ключи `event_id` **не** отложены: они проверяются в момент оператора. Поэтому переставить шаги 5 и 6 нельзя, даже если guard это позволяет.

**Ровно один переход.** Гарантируется тремя независимыми барьерами: `channel_link_challenges_confirmed_request_key`; условие `WHERE status IN (...)` в п.4; версия заявки в receipt. Вторая попытка видит `MANAGER_REVIEW` и получает `CONFLICT` (409), а не второй эффект.

**Критерий приёмки 03a:** подтверждение проходит на чистой базе без `23503`; попытка выполнить шаги в прежнем порядке (событие последним) воспроизводит ошибку в тесте и документируется как регрессия.

### 3.5. Запреты, которые проверяются явно

| Сценарий | Поведение | Код |
|---|---|---|
| Пересланный deep link открыт в другом браузере | нет F-cookie этой сессии → `selectFormCookie` не находит proof | `UNAUTHENTICATED` (401) |
| Токен предъявлен без F-подтверждения | кандидат формируется, но доступа к заявке нет | — |
| Истёкший challenge | `state='EXPIRED'`, ответ не раскрывает существование заявки | `NOT_FOUND` (404) |
| Потреблённый challenge | повтор с тем же ключом → исходный результат; иначе | `IDEMPOTENCY_KEY_REUSED` (409) |
| Чужая F-сессия (другой черновик того же клиента) | challenge привязан к `session_id`; чужой селектор не подходит | `UNAUTHENTICATED` (401) |
| Истечение ссылки | действующая F-сессия выпускает новый challenge; прежний переходит в `REVOKED` | — |
| Утрата F-сессии | клиент начинает новое оформление или звонит менеджеру; восстановление записи не выполняется | `UNAUTHENTICATED` (401) |
| Повтор подтверждения | исходный результат, `replayed:true` (200), новых прав нет | 200 |

Совпадение телефона и переход по ссылке сами по себе доступа не дают ([сценарии А1](P07-SCENARIOS.md#L98)).

## 4. 03b — самозвонок по коду (А1.2) и телефонная заявка (А3)

### 4.1. Недооформленное обращение

Предварительная запись создаётся по явному выбору «Я сейчас позвоню сам» и **не является заявкой**: до сопоставления у неё нет `request_id`, нет статуса заявки и нет телефонного номера. Она не входит в реестр P06 и не выдаёт клиентских прав.

| Свойство | Требование | Источник |
|---|---|---|
| **Источник создания** | **только с сайта, в контексте действующей F-сессии** (решение D26). Создать черновик из бота, из вебхука или из адаптера нельзя: команда требует `request_sessions` и отвергается без неё | D26, ядро §0 |
| **Защита от автоматизации** | F-сессия уже ограничена выдачей с сайта и счётчиками `form_throttle_buckets`; дополнительная CAPTCHA в первом срезе **не** вводится. Бот черновиков не создаёт, поэтому единственный путь остаётся за браузером | D26 |
| Основание обработки | проверяется до сохранения записи и до выпуска кода; запись и код создаются атомарно | [операции §А1.2](P07-OPERATIONS.md#L28) |
| Номер и имя | в записи отсутствуют; тело формы не содержит `phone`/`name`/`contact`. Скан `PII_REJECTED` применяется к этим полям и **не** запрещает адрес — см. ниже | [contract.ts:98-128](../apps/api/src/form-session/contract.ts#L98) |
| Доступ | только менеджеры с отдельным полномочием и актуальным городским scope; межгородской поиск по коду запрещён | [03-SPEC:23](P07-03-SPEC.md#L23) |
| Очередь | все обращения А1.2 в городе менеджера, с пагинацией и фильтром по коду. Список содержит город, время, состояние и служебные идентификаторы. Фильтр и конвертация заново проверяют полномочие А1.2 и город | D11, [операции §А1.2](P07-OPERATIONS.md#L30) |
| Состояния | `OPEN`, `CONSUMED`, `EXPIRED`, `CANCELLED`; переходы только вперёд | [операции §А1.2](P07-OPERATIONS.md#L31) |
| Очистка | невостребованная запись и её временные материалы обезличиваются через 7 дней (решение D13): данные удаляются, факт остаётся | D13, [03-SPEC:25](P07-03-SPEC.md#L25) |

**Почему черновик только с сайта.** Черновик без номера и без регистрации — самая дешёвая цель для спама: создать тысячу записей можно скриптом. Привязка к F-сессии не делает спам невозможным, но требует выдачи сессии с ограничениями и счётчиками, а главное — не даёт плодить черновики из бота, где клиент уже аутентифицирован и намерение известно.

Ответ на заявленный в аудите вопрос «обязательность F-сессии»: **обязательна**, и это записано в `CreatePreliminaryInput` — команда принимает `sessionId` из доверенного контекста F-сессии, а не из тела запроса.

### 4.1.2. Что именно запрещает скан `PII_REJECTED`

Здесь было прямое противоречие: DTO черновика включает `address`, а прежняя формулировка запрещала в теле черновика `phone`/`name`/`address`. Одно исключало другое.

Решение владельца (D35): скан запрещает **только те поля, которые дают ложное доказательство личности или способ связаться**, а адрес — разрешает.

| Поле | В черновике | Почему |
|---|---|---|
| `phone` | **запрещено** | телефон в черновике без подтверждения платформой нельзя отличить от введённого вручную, а самостоятельный ввод номером не является (сценарий §1.2 п.3) |
| `name` | **запрещено** | имя в черновике выглядело бы как данные клиента, хотя менеджер всё равно вносит его при звонке |
| `contact` (любая форма) | **запрещено** | это и есть телефон+имя |
| `address` | разрешено | адрес нужен для заявки и всё равно попадёт в неё через минуту при звонке. Хранить его отдельно от черновика значило бы усложнять без выигрыша в приватности |
| `appliance`, `fault`, `preferredWindows`, `noCall` | разрешено | не персональные данные |

Перечень запрещённых ключей фиксируется списком и проверяется рекурсивно по всему телу: `['phone','phoneNumber','name','firstName','lastName','contact','contactPhone']`. Совпадение ключа на любом уровне — `PII_REJECTED`.

**Это отдельный сканер, а не правка существующего (D69).** Действующий `rejectPersonalFields` ([contract.ts:227-232](../apps/api/src/form-session/contract.ts#L227)) запрещает **шире**: в `PERSONAL_FIELDS` входят `address`, `street`, `building`, `apartment`, `comment`, `description`, `coordinates` и другие ([contract.ts:98-127](../apps/api/src/form-session/contract.ts#L98)). Он применяется к телам проверки покрытия и района в P05.

| Что делать | Чего делать нельзя |
|---|---|
| Ввести отдельную функцию `rejectContactFields(body)` с узким списком для черновика | Менять `PERSONAL_FIELDS`: это ослабит защиту P05 и сломает его регрессии |
| Оставить `rejectPersonalFields` как есть | Переиспользовать его для черновика: тогда адрес снова будет отвергаться |

Причина: у двух сканеров разные задачи. В P05 персональные данные в теле проверки покрытия не нужны вовсе, поэтому запрет широкий. В черновике А1.2 адрес — часть оформляемой заявки, и запрещать его значит требовать от клиента вводить данные, которые он уже ввёл.

Правило остаётся жёстким там, где это важно: черновик не может содержать ничего, что выглядело бы как подтверждённый контакт. И остаётся практичным там, где запрет ничего не защищал: адрес клиент ввёл сам и сам же подтвердил его при звонке.

Обезличивание через 7 дней (D13) удаляет и адрес: срок хранения относится ко всему содержимому черновика.

**Критерий приёмки 03b:** черновик с `address` принимается; черновик с `phone`, `name` или `contact` отвергается `PII_REJECTED`; регрессии P05 на `rejectPersonalFields` проходят без изменения ожиданий.

### 4.1.1. Защита при выдаче кода А1.2

По решению D33 в первой версии сервер требует действующую F-сессию, применяет лимиты и защищает операцию от повторов. Это правило также закреплено в [сценарии А1.2](P07-SCENARIOS.md#L137).

Обоснование, которое принимается вместе с отклонением:

1. Черновик создаётся только в контексте действующей F-сессии, а её выдача уже ограничена по источнику и частоте через `form_throttle_buckets` ([migration.sql](../prisma/migrations/20261124000100_form_session_foundation/migration.sql)).
2. Путь «черновик из бота» закрыт решением D26, поэтому исчезает самый дешёвый сценарий автоматизации: клиент в боте уже аутентифицирован, и защищаться там не от кого.
3. Два независимых лимита действуют при выдаче кода: по источнику и глобально. Менеджер использует фильтр очереди своего города по D11.


### 4.2. Код обращения

| Свойство | Требование |
|---|---|
| Одноразовость | потребление переводит `state='CONSUMED'`; частичный уникальный индекс `(preliminary_id) WHERE state='CONSUMED'` исключает второе сопоставление |
| TTL | `expires_at = issued_at + intakeCallCodeTtl`; сравнение по серверным часам, не по часам хоста ([basis.ts:8](../apps/api/src/requests/intake/basis.ts#L8)) |
| Хранение | keyed hash с ротацией ключей (`code_key_id`); сам код не хранится, не логируется, не попадает в аудит и URL |
| Лимиты выдачи | выпуск по источнику и глобально. При исчерпании — `QUOTA` (429) |
| Права | код не является паролем и не даёт клиентского доступа к содержимому записи |
| Сопоставление | только по коду; поиск по адресу, телефону или описанию закрыт |

Код предъявляется менеджером в разговоре; публичный lookup по коду запрещён.

### 4.3. Конвертация в заявку

Выполняется одной транзакцией; частичные эффекты недопустимы.

1. Проверить полномочие сотрудника, городской scope, `state='OPEN'`, `T0 < expires_at`, отсутствие `CONSUMED`.
2. **Заблокировать** код: `SELECT … FROM foundation.intake_call_codes WHERE code_sha256=$h FOR UPDATE`.
3. Создать заявку через `submitStaffInTransaction` (§4.3.2) — в уже открытой транзакции.
4. Погасить код: `state='CONSUMED'`, `consumed_at`, `staff_id`, `request_id = <id шага 3>`.
5. Записать `request_intake_provenance` ([migration.sql:344-357](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L344)) и `request_contact_attestations`.
6. Перенести только `READY`-вложения из разрешённого контекста с повторной проверкой прав ([ready-attachment.ts:439-441](../apps/api/src/files/file-access/ready-attachment.ts#L439)).
7. Записать аудит и outbox; повтор возвращает безопасный результат прежнего оформления после проверки прав.

**Почему заявка раньше кода (D48).** `intake_call_codes.request_id` — внешний ключ на существующую заявку. Прежняя редакция гасила код шагом 2, ссылаясь на заявку, которой ещё не было: вставка падала на `23503`. Теперь код **блокируется** до создания заявки (чтобы два менеджера не предъявили его одновременно), но **гасится** после, когда `request_id` уже есть.

**Одна транзакция, а не две.** Штатный `submitStaff` открывает собственную транзакцию ([service.ts:280-327](../apps/api/src/requests/intake/service.ts#L280)), поэтому его вызов из середины другой давал бы две независимые транзакции и частичный эффект при сбое второй. Нужен внутренний вариант:

```ts
/** Внутренний путь приёма: НЕ открывает транзакцию, работает в переданном клиенте. */
submitStaffInTransaction(client: PoolClient, actor: Actor, input: StaffSubmitInput):
  Promise<StaffSubmitResult>;
```

Правила: публичный `submitStaff` становится обёрткой `BEGIN` → `submitStaffInTransaction` → `COMMIT` с неизменным поведением; тело переносится дословно; вызов без открытой транзакции — ошибка программиста, а не тихий `BEGIN` внутри.

**Критерий приёмки 03b:** сбой на любом шаге не оставляет ни заявки, ни погашенного кода; успех даёт ровно одну заявку и один погашенный код со взаимными ссылками.

**Отметка «Не подтверждён клиентом».** Снимается только платформенным доказательством по правилам 02 и 03a; менеджерское внесение номера само по себе клиентской авторизации не создаёт ([сценарии §1.2](P07-SCENARIOS.md#L26), [03-SPEC:31](P07-03-SPEC.md#L31)).

**Служебный номер.** Телефон компании, показанный клиенту в А1.2, не создаёт строку `channel_endpoints`, не создаёт `endpoint_bindings` и не может быть предъявлен как доказательство. Иначе говоря, разговор по служебному номеру не порождает клиентского доступа.

### 4.4. А3 без кода

Без кода или после истечения менеджер оформляет новое обращение тем же `submitStaff`: заявка создаётся сразу с контактом и отметкой `MANAGER_ENTERED_UNVERIFIED`, обслуживается по телефону независимо от подключения бота ([сценарии А3](P07-SCENARIOS.md#L174)). Совпадения описания, адреса или телефона недостаточны для сопоставления с черновиком.

### 4.5. Одноразовое подтверждение менеджера (А3)

**Проблема.** D49 ввёл состояние `MANAGER_CONFIRMED_CALLBACK`, но не описал, как именно оно создаётся и почему его нельзя применить дважды к одной заявке. Без атомарного потребления менеджер мог бы подтвердить контакт повторно — уже после того, как ревизия контакта сменилась.

**Порядок в одной транзакции:**

```text
1. SELECT … FROM foundation.request_contact_attestations
     WHERE request_id=$R AND contact_revision_id=$V AND state='MANAGER_CONFIRMED_CALLBACK'
     FOR UPDATE                      -- блокировка на конкретную ревизию
2. ЕСЛИ строка уже есть:             -- повтор, а не новое подтверждение
     вернуть прежний результат, ничего не создавать
3. Проверить, что $V — ТЕКУЩАЯ ревизия контакта заявки:
     EXISTS (SELECT FROM foundation.request_contact_revisions
             WHERE request_id=$R AND id=$V AND superseded_at IS NULL)
   иначе PRECONDITION_FAILED
4. INSERT request_contact_attestations(..., state='MANAGER_CONFIRMED_CALLBACK', call_ref=$ref)
5. Аудит + outbox
COMMIT
```

Правила:

1. **Подтверждение привязано к ревизии контакта.** Смена контакта создаёт новую ревизию, и прежнее подтверждение к ней не относится — его нельзя «переиспользовать».
2. **Повтор идемпотентен.** Частичный уникальный индекс по `(request_id, contact_revision_id, state)` делает вторую строку невозможной; повтор возвращает прежний результат.
3. **Устаревшая ревизия отвергается** до вставки: `PRECONDITION_FAILED`, а не тихое подтверждение несуществующего контакта.
4. **`call_ref` обязателен** — ограничение D49 это уже держит.
5. **`CLIENT_CONFIRMED` этим путём недостижим:** ограничение требует `source='CHANNEL'` и `proof_id`, а команда менеджера их не передаёт.

```sql
-- D62: одно подтверждение на ревизию контакта.
CREATE UNIQUE INDEX request_contact_attestations_callback_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='MANAGER_CONFIRMED_CALLBACK';
```

**Критерий приёмки 03b:** два параллельных подтверждения одной ревизии дают ровно одну строку; подтверждение после смены контакта отвергается `PRECONDITION_FAILED`.

### 4.6. Второй запрос после ожидания блокировки кода (А1.2)

**Проблема.** Два менеджера одновременно предъявляют один код. Второй ждёт на `FOR UPDATE` шага 2 §4.3.1, первый погашает код и коммитит. Что видит второй после снятия блокировки — не было определено.

| Ситуация после снятия блокировки | Результат | Почему |
|---|---|---|
| Код погашен **тем же** сотрудником | безопасный результат прежнего оформления, `200` | это повтор его же команды |
| Код погашен **другим** сотрудником | `NOT_FOUND`, `404` | не раскрываем, кто и когда погасил |
| Код истёк, пока ждали | `INVITATION_INVALID`, `404` | код непригоден; поиск по коду закрыт |
| Код отменён владельцем | `NOT_FOUND`, `404` | отмена не афишируется |
| Код ещё `OPEN` | продолжить с шага 3 §4.3.1 | штатный путь |

Правило: после ожидания блокировки строка **перечитывается** и решение принимается по её новому состоянию, а не по снимку, прочитанному до ожидания. Снимок до блокировки используется только для быстрого отказа, но никогда — для создания заявки.

**Критерий приёмки 03b:** два параллельных запроса с одним кодом дают ровно одну заявку и один погашенный код; второй отвечает по таблице выше.

## 5. DDL

Полный SQL срезов 03: 033 (03a) и 034 (03b), продолжают 031–032 [контракта 02](P07-02-CONTRACT.md#6-ddl).

```sql
-- 033 · 03a: challenge привязки поданной заявки.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE TABLE foundation.channel_link_challenges (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES foundation.requests(id),
    session_id uuid NOT NULL REFERENCES foundation.request_sessions(id),
    provider varchar(8) NOT NULL CHECK (provider IN ('TG','VK','MAX')),
    option_version_id uuid NOT NULL,
    token_hash bytea NOT NULL CHECK (octet_length(token_hash)=32),
    token_key_id varchar(64) NOT NULL,
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CANDIDATE','CONFIRMED','EXPIRED','REVOKED')),
    candidate_endpoint_id uuid REFERENCES foundation.channel_endpoints(id),
    candidate_binding_id uuid REFERENCES foundation.endpoint_bindings(id),
    candidate_proof_id uuid REFERENCES foundation.channel_proofs(id),
    candidate_number_digest bytea CHECK (candidate_number_digest IS NULL
        OR octet_length(candidate_number_digest)=32),
    consumed_at timestamptz,
    event_id uuid REFERENCES foundation.request_events(id),
    CHECK (expires_at > issued_at),
    CHECK ((state='CONFIRMED') = (consumed_at IS NOT NULL AND event_id IS NOT NULL)),
    CHECK ((state IN ('CANDIDATE','CONFIRMED'))
        = (candidate_endpoint_id IS NOT NULL AND candidate_proof_id IS NOT NULL)),
    CONSTRAINT channel_link_challenges_token_key UNIQUE (token_hash),
    -- Ребро подачи: challenge существует только для поданной этой же сессией заявки.
    CONSTRAINT channel_link_challenges_submit_fkey FOREIGN KEY (request_id, session_id)
        REFERENCES foundation.request_session_submits(request_id, session_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX channel_link_challenges_open_session_key
    ON foundation.channel_link_challenges(session_id) WHERE state IN ('ISSUED','CANDIDATE');
CREATE UNIQUE INDEX channel_link_challenges_confirmed_request_key
    ON foundation.channel_link_challenges(request_id) WHERE state='CONFIRMED';

-- Один переход в MANAGER_REVIEW: строка подтверждения ровно одна на заявку.
CREATE TABLE foundation.channel_link_completions (
    request_id uuid PRIMARY KEY REFERENCES foundation.requests(id),
    challenge_id uuid NOT NULL UNIQUE REFERENCES foundation.channel_link_challenges(id),
    event_id uuid NOT NULL UNIQUE REFERENCES foundation.request_events(id),
    binding_id uuid NOT NULL REFERENCES foundation.endpoint_bindings(id),
    completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON foundation.channel_link_challenges, foundation.channel_link_completions
    FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, candidate_endpoint_id, candidate_binding_id,
    candidate_proof_id, candidate_number_digest, consumed_at, event_id)
    ON foundation.channel_link_challenges TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.channel_link_completions TO fixlevelup_runtime;
DO $$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ARRAY['channel_link_challenges','channel_link_completions'] LOOP
        EXECUTE format('CREATE TRIGGER %I BEFORE DELETE OR TRUNCATE ON foundation.%I
            FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change()',
            rel||'_immutable', rel);
    END LOOP;
END $$;
COMMIT;
```

```sql
-- 034 · 03b: недооформленное обращение, код и отметка контакта.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE TABLE foundation.intake_preliminary_requests (
    id uuid PRIMARY KEY,
    city_id uuid NOT NULL REFERENCES foundation.service_cities(id),
    city_version_id uuid NOT NULL,
    source_entry_id uuid NOT NULL,
    source_version_id uuid NOT NULL,
    session_id uuid REFERENCES foundation.request_sessions(id),
    consent_id uuid,
    state varchar(16) NOT NULL DEFAULT 'OPEN'
        CHECK (state IN ('OPEN','CONSUMED','EXPIRED','CANCELLED')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    purge_after timestamptz NOT NULL,
    request_id uuid REFERENCES foundation.requests(id),
    CHECK (purge_after > created_at),
    CHECK ((state='CONSUMED') = (request_id IS NOT NULL)),
    -- Тот же неизменяемый городской контекст, что у заявки (023:90-92).
    CONSTRAINT intake_preliminary_city_fkey FOREIGN KEY (city_id, city_version_id)
        REFERENCES foundation.service_city_versions(city_id, id)
);
-- Черновик шифруется отдельно от заявки: request_payload_cells требует
-- request_id NOT NULL (023:110-136) и для записи без заявки неприменим.
CREATE TABLE foundation.intake_preliminary_payloads (
    id uuid PRIMARY KEY,
    preliminary_id uuid NOT NULL UNIQUE REFERENCES foundation.intake_preliminary_requests(id),
    key_id varchar(64) NOT NULL,
    wrapped_dek bytea NOT NULL,
    nonce bytea NOT NULL CHECK (octet_length(nonce)=12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 16 AND 60000),
    auth_tag bytea NOT NULL CHECK (octet_length(auth_tag)=16),
    aad_context varchar(128) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE foundation.intake_call_codes (
    id uuid PRIMARY KEY,
    preliminary_id uuid NOT NULL UNIQUE REFERENCES foundation.intake_preliminary_requests(id),
    code_hash bytea NOT NULL CHECK (octet_length(code_hash)=32),
    code_key_id varchar(64) NOT NULL,
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','CANCELLED')),
    consumed_at timestamptz,
    consumed_by_staff_id uuid REFERENCES foundation.staff(id),
    request_id uuid REFERENCES foundation.requests(id),
    CHECK (expires_at > issued_at),
    CHECK ((state='CONSUMED') = (consumed_at IS NOT NULL AND consumed_by_staff_id IS NOT NULL
        AND request_id IS NOT NULL)),
    CONSTRAINT intake_call_codes_hash_key UNIQUE (code_hash)
);
-- Одно потребление на запись: второе сопоставление невозможно.
CREATE UNIQUE INDEX intake_call_codes_consumed_key
    ON foundation.intake_call_codes(preliminary_id) WHERE state='CONSUMED';
CREATE INDEX intake_call_codes_open_idx ON foundation.intake_call_codes(expires_at) WHERE state='ISSUED';

-- Лимиты выдачи кода.
CREATE TABLE foundation.intake_call_throttle_buckets (
    id uuid PRIMARY KEY,
    kind varchar(16) NOT NULL CHECK (kind IN ('ISSUE_SOURCE','ISSUE_GLOBAL')),
    key_hash varchar(64) NOT NULL CHECK (key_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
    window_started_at timestamptz NOT NULL,
    window_seconds integer NOT NULL CHECK (window_seconds BETWEEN 1 AND 86400),
    hit_count integer NOT NULL CHECK (hit_count BETWEEN 1 AND 1000000),
    CONSTRAINT intake_call_throttle_buckets_key UNIQUE (kind, key_hash, window_started_at)
);

-- Отметка контакта: менеджерский ввод не равен клиентскому подтверждению.
CREATE TABLE foundation.request_contact_attestations (
    id uuid PRIMARY KEY,
    request_id uuid NOT NULL REFERENCES foundation.requests(id),
    contact_revision_id uuid NOT NULL,
    state varchar(32) NOT NULL CHECK (state IN (
        'MANAGER_ENTERED_UNVERIFIED','MANAGER_CONFIRMED_CALLBACK','CLIENT_CONFIRMED')),
    source varchar(16) NOT NULL CHECK (source IN ('STAFF','CHANNEL')),
    event_id uuid REFERENCES foundation.request_events(id),
    proof_id uuid REFERENCES foundation.channel_proofs(id),
    staff_id uuid REFERENCES foundation.staff(id),
    -- D49: ссылка на разговор, в котором менеджер подтвердил контакт.
    call_ref varchar(128),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_contact_attestations_revision_fkey FOREIGN KEY (request_id, contact_revision_id)
        REFERENCES foundation.request_contact_revisions(request_id, id) ON DELETE RESTRICT,
    -- D49: три состояния различаются источником и наличием доказательства.
    CONSTRAINT request_contact_attestations_state_check CHECK (
        (state = 'CLIENT_CONFIRMED'
            AND source = 'CHANNEL' AND proof_id IS NOT NULL
            AND staff_id IS NULL AND call_ref IS NULL)
     OR (state = 'MANAGER_CONFIRMED_CALLBACK'
            AND source = 'STAFF' AND staff_id IS NOT NULL
            AND proof_id IS NULL AND call_ref IS NOT NULL)
     OR (state = 'MANAGER_ENTERED_UNVERIFIED'
            AND source = 'STAFF' AND staff_id IS NOT NULL
            AND proof_id IS NULL AND call_ref IS NULL))
);
CREATE UNIQUE INDEX request_contact_attestations_unverified_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='MANAGER_ENTERED_UNVERIFIED';
-- D62: одно подтверждение менеджера на ревизию контакта.
CREATE UNIQUE INDEX request_contact_attestations_callback_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='MANAGER_CONFIRMED_CALLBACK';
CREATE UNIQUE INDEX request_contact_attestations_confirmed_key
    ON foundation.request_contact_attestations(request_id, contact_revision_id)
    WHERE state='CLIENT_CONFIRMED';

### 5.1. Три состояния отметки контакта (D49)

**Проблема.** Прежняя схема разрешала `CLIENT_CONFIRMED` с `source='STAFF'`: менеджер мог сам поставить отметку «клиент подтвердил», не имея доказательства. Сценарий А3 требует для подтверждения свежего платформенного доказательства ([03-SPEC:30](P07-03-SPEC.md#L30)).

**Решение владельца.** Менеджер слышит клиента в разговоре и вводит номер, который видит на телефоне. Это реальное подтверждение разговора, но **не** платформенное доказательство. Поэтому вводится отдельное состояние, а не размывается существующее:

| Состояние | Кто ставит | Что означает | Доказательство |
|---|---|---|---|
| `MANAGER_ENTERED_UNVERIFIED` | менеджер | номер внесён, клиент его не подтверждал | нет |
| `MANAGER_CONFIRMED_CALLBACK` | менеджер | номер внесён и подтверждён в разговоре; есть ссылка на разговор | нет, но есть `call_ref` |
| `CLIENT_CONFIRMED` | только канал | номер подтверждён платформой за клиента | `proof_id` обязателен |

Правила:

1. **`CLIENT_CONFIRMED` недостижим для сотрудника.** Ограничение требует `source='CHANNEL'`, `proof_id IS NOT NULL`, `staff_id IS NULL`. Менеджерский путь физически не может создать это состояние — ни через API, ни прямым INSERT.
2. **`MANAGER_CONFIRMED_CALLBACK` требует `call_ref`** — идентификатор разговора в телефонии или записи звонка. Без него остаётся `MANAGER_ENTERED_UNVERIFIED`: «подтверждено» без ссылки на разговор ничем не отличается от «введено».
3. **Номер вводится вручную** — телефония в первом срезе номер не передаёт, поэтому `call_ref` фиксирует разговор, а не источник номера. Это ограничение честно отражено в состоянии.
4. **Снятие отметки.** `MANAGER_CONFIRMED_CALLBACK` заменяется на `CLIENT_CONFIRMED`, когда появляется платформенное доказательство: строка не обновляется, добавляется новая (append-only), прежняя остаётся историей.
5. **Отклонение от сценария А3.** Сценарий требует платформенного доказательства для «подтверждён клиентом». Это состояние по-прежнему требует доказательство — отклонение только в том, что менеджер получил отдельное, более слабое состояние вместо запрета отмечать. Расхождение фиксируется в [P07-03 §12](#12-расхождения-с-ядром-и-текущим-кодом).

**Критерий приёмки 03b:** попытка записать `CLIENT_CONFIRMED` от сотрудника отвергается ограничением БД; `MANAGER_CONFIRMED_CALLBACK` без `call_ref` отвергается.

REVOKE ALL ON foundation.intake_preliminary_requests, foundation.intake_preliminary_payloads,
    foundation.intake_call_codes, foundation.intake_call_throttle_buckets,
    foundation.request_contact_attestations FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, request_id) ON foundation.intake_preliminary_requests
    TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.intake_preliminary_payloads TO fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, consumed_at, consumed_by_staff_id, request_id)
    ON foundation.intake_call_codes TO fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(hit_count) ON foundation.intake_call_throttle_buckets
    TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.request_contact_attestations TO fixlevelup_runtime;
COMMIT;
```

## 6. TS-типы

**Источники типов, которые здесь не объявляются.** `P05Appliance`, `P05Fault`, `P05Address` — из [p05.ts](../packages/p03-contracts/src/p05.ts); `P07VisitWindow` — из [P07-01 §3.2](P07-01-CONTRACT.md#32-поля-формы); `ChannelProof`, `ChannelProofMethod`, `SenderLinkEvidence` — из [ядра §2.2](P07-CORE-CONTRACT.md#22-проверка). Ни один из них здесь не переопределяется: расхождение типов между документами было бы дефектом.

```ts
import type { Actor } from '../requests/intake/effects.js';
import type { ChannelClaim } from './identity.js';
import type { P05Address, P05Appliance, P05Fault } from '../../p03-contracts/src/p05.js';
import type { P07VisitWindow } from './p07.js';

export type ChallengeState = 'ISSUED' | 'CANDIDATE' | 'CONFIRMED' | 'EXPIRED' | 'REVOKED';
export type ChannelProvider = 'TG' | 'VK' | 'MAX';

export interface IssueChallengeInput {
  readonly requestId: string; readonly provider: ChannelProvider;
  readonly optionVersionId: string; readonly key: string;
}
export interface IssueChallengeResult {
  readonly challengeId: string; readonly token: string;   // единственный раз, далее только hash
  readonly expiresAt: string;
}
/** Кандидат от подтверждённого endpoint. Историю и форму не читает. */
export interface ClaimChallengeInput { readonly token: string; readonly claim: ChannelClaim }
export interface CandidateView {
  readonly provider: ChannelProvider; readonly maskedNumber: string;
  readonly requestedStatus: 'MANAGER_REVIEW';
}
export interface ConfirmChallengeInput { readonly challengeId: string; readonly key: string; readonly ifMatch: string }
export interface ConfirmChallengeResult {
  readonly requestId: string; readonly publicNumber: string; readonly status: 'MANAGER_REVIEW';
  readonly version: number; readonly bindingId: string; readonly replayed: boolean;
}

export type PreliminaryState = 'OPEN' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';

/** Содержимое черновика. Д26: только с сайта; D32: всё, кроме телефона и имени. */
export interface PreliminaryDraft {
  readonly appliance: P05Appliance;              // тип техники, бренд, модель
  readonly fault: P05Fault;                      // неисправность и описание
  readonly address: P05Address;                  // адрес, город берётся из F-сессии
  readonly preferredWindows: readonly P07VisitWindow[];
  readonly noCall: boolean;
}

export interface CreatePreliminaryInput {
  readonly cityId: string; readonly sourceEntryId: string;
  // F-сессия берётся из доверенного контекста (D26), не из тела запроса.
  // Создание из бота, вебхука или адаптера отклоняется.
  readonly consent: { readonly evidenceId: string; readonly documentVersionId: string };
  /** Заполненная форма без телефона и имени: их менеджер вносит при звонке (D32). */
  readonly draft: PreliminaryDraft;
  readonly key: string;
}
export interface CreatePreliminaryResult {
  readonly preliminaryId: string; readonly code: string;   // показывается клиенту один раз
  readonly codeExpiresAt: string; readonly companyPhone: string;
}
export interface RedeemCallCodeInput {
  readonly code: string; readonly key: string;
  /** Телефон и имя вносит менеджер; клиент их не передавал, поэтому не подтверждены. */
  readonly contact: { readonly name: string; readonly phone: string };
  /** Необязательные правки содержимого черновика менеджером по ходу разговора. */
  readonly draftOverrides?: Partial<PreliminaryDraft>;
  readonly attachments?: readonly string[];   // только READY
}
export interface RedeemCallCodeResult {
  readonly requestId: string; readonly publicNumber: string; readonly status: string;
  readonly contactAttestation: 'MANAGER_ENTERED_UNVERIFIED'; readonly replayed: boolean;
}
```

**Почему черновик не пустой.** Прежняя редакция объявляла `draft: Record<string, never>` — то есть клиент заполнял форму на сайте, а в черновике не сохранялось ничего. Менеджер при звонке спрашивал всё заново, что бессмысленно и раздражает клиента.

По решению D32 сохраняется всё содержимое формы, **кроме** телефона и имени: они остаются пустыми до звонка, потому что самостоятельный ввод номера не является доказательством (сценарий §1.2 п.3). При звонке менеджер вносит их сам, и заявка получает отметку «Не подтверждён клиентом» — так же, как при обычной телефонной заявке А3 (§1.2 п.4).

Ограничения, которые сохраняются:

1. `draft` не содержит `phone`, `name`, `contact` — скан `PII_REJECTED` остаётся ([contract.ts:98-128](../apps/api/src/form-session/contract.ts#L98)).
2. `draft` обязателен: черновик без содержимого не создаётся. Иначе «Я сейчас позвоню сам» давало бы пустую запись без пользы.
3. `draftOverrides` применяются до создания заявки и попадают в аудит как изменение менеджером.
4. Адрес и техника берутся из черновика, а не запрашиваются заново; менеджер подтверждает или правит.

```ts
/** Единственный порт 03: HTTP, адаптеры и CRM вызывают только его. */
export interface ChannelLinkApi {
  issueChallenge(actor: Actor, input: IssueChallengeInput): Promise<IssueChallengeResult>;
  claimChallenge(input: ClaimChallengeInput): Promise<CandidateView>;
  readCandidate(actor: Actor, challengeId: string): Promise<CandidateView | null>;
  confirmChallenge(actor: Actor, input: ConfirmChallengeInput): Promise<ConfirmChallengeResult>;
}
export interface CallIntakeApi {
  createPreliminary(actor: Actor, input: CreatePreliminaryInput): Promise<CreatePreliminaryResult>;
  listPreliminary(actor: Actor, query: { cityId: string; state: PreliminaryState }):
    Promise<readonly { preliminaryId: string; createdAt: string; state: PreliminaryState }[]>;
  redeemCode(actor: Actor, input: RedeemCallCodeInput): Promise<RedeemCallCodeResult>;
}
```

## 7. Коды отказа

Новых кодов 03 не вводит: используются коды ядра §11 и действующий словарь [errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3). Отказы F-поверхности дополнительно выражаются закрытым словарём [contract.ts:60-73](../apps/api/src/form-session/contract.ts#L60).

| Код | HTTP | Когда в 03 |
|---|---|---|
| `CHANNEL_PROOF_REQUIRED` | 403 | кандидат без доказательства номера или с недопустимым методом |
| `CHANNEL_PROOF_STALE` | 409 | доказательство кандидата просрочено при первичном серверном приёме (D61) |
| `IDENTITY_CONFLICT` | 409 | правила 02 не дают продолжения либо номер занят другой идентичностью |
| `BINDING_REVOKED` | 404 | привязка кандидата отозвана до подтверждения |
| `HISTORY_NOT_AVAILABLE` | 404 | продолжение прежней истории недоступно по 02 |
| `NOT_FOUND` | 404 | challenge истёк, отозван или неизвестен; запись по коду недоступна |
| `CONFLICT` | 409 | заявка уже не в waiting-статусе; код уже потреблён другой операцией |
| `IDEMPOTENCY_KEY_REUSED` | 409 | тот же ключ с другим содержимым |
| `PRECONDITION_FAILED` | 412 | устаревший `if-match` заявки при подтверждении |
| `QUOTA` | 429 | исчерпан лимит выдачи кода |
| `FORBIDDEN` | 403 | нет полномочия менеджера или городского scope |
| `PII_REJECTED` | 400 | персональные поля в теле предварительного обращения |
| `NOT_READY` | 503 | незавершённый исход транзакции |

## 8. Совместимость

`CompleteChannelLink` и `BindAdditionalRequestEndpoint` сейчас **не входят в исполняемый набор**: они объявлены только как `AWAIT_DEPENDENCY` ([registry.ts:382-389](../apps/api/src/requests/workflow/registry.ts#L382)), входят в `LATE_COMMANDS` ([registry.ts:104-119](../apps/api/src/requests/workflow/registry.ts#L104)) и отсутствуют в исполняемом `CommandName` ([registry.ts:56-60](../apps/api/src/requests/workflow/registry.ts#L56)). `decide()` для них всегда возвращает `target: null` ([registry.ts:711-719](../apps/api/src/requests/workflow/registry.ts#L711)).

| Что | Как вводится | Что не ломается |
|---|---|---|
| Исполняемый `CompleteChannelLink` | без версионирования (решение D5 ядра §0 отклонено): строка переносится из `AWAIT_DEPENDENCY` в исполняемые; безопасность обеспечивает обязательное доказательство challenge+completion, а не номер версии | `SUPPORTED_WORKFLOW_VERSIONS` ([registry.ts:207](../apps/api/src/requests/workflow/registry.ts#L207)) **не меняется**; `p07-workflow-compat` доказывает, что исполнение без строки `channel_link_completions` невозможно |
| Строка `CompleteChannelLink` | `actors:['F+CLAIMANT']`, `from:['WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK']`, `to:['MANAGER_REVIEW']`, поле `versions` не вводится | `decide()` берёт первую подходящую строку; прежние строки P05 не меняются |
| `CommandName` | расширяется значением `CompleteChannelLink`; исполнение дополнительно требует строку `channel_link_completions` (см. ниже) | `LATE_COMMANDS` сохраняет прочие поздние команды неисполнимыми; `isLateCommand` ([registry.ts:131-133](../apps/api/src/requests/workflow/registry.ts#L131)) остаётся верным для них |
| `request_effect_guard` | добавочная ветвь: `actor_type='F'` + `command='CompleteChannelLink'` требует строку `channel_link_completions` с этим `event_id` и `session_id` исходной подачи | действующие ветви F/STAFF ([migration.sql:375-379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375)) не изменяются |
| F-команды P05 | `WithdrawPhonePermission`, `CancelRequest`, `ChooseCallback` сохраняют свои проверки ([migration.sql:420-428](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L420)) | — |
| `is_waiting_link` | не меняется: переход в `MANAGER_REVIEW` сбрасывает его автоматически | — |
| Видимость P06 | третья ветвь `registryVisibilitySql` ([registry/store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39)) добавляется в 01/03a; карточка переходит на общий `requestBasis(row)` | телефонный поиск P06 ([registry/store.ts:89-96](../apps/api/src/requests/registry/store.ts#L89)) не меняется |
| `submitStaff` | А3 и конвертация кода используют существующий путь ([service.ts:280-327](../apps/api/src/requests/intake/service.ts#L280)) | новый путь приёма не вводится |

**Вложения.** `request_files` требует `owner_session_id` и ссылается на `file_upload_intents(id, owner_request_session_id)` ([migration.sql:254-262](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L254)); у недооформленного обращения F-сессии может не быть. Поэтому 03b допускает перенос только `READY`-публикаций, чей владелец — контекст самой записи, и отклоняет остальные; расширение владельца загрузки — предмет отдельного решения (§11).

## 9. Тесты

| Файл | Что доказывает |
|---|---|
| `apps/api/tests/p07-channel-link-unit.test.ts` | Допустимые переходы `state`, запрет второго `CONFIRMED` на заявку, запрет второго открытого challenge у сессии |
| `apps/api/tests/p07-channel-link-db.test.ts` | Успешное подтверждение даёт ровно один переход в `MANAGER_REVIEW`; кандидат без подтверждения F не открывает заявку; `endpoint_bindings` и `request_channel_origins` создаются один раз |
| `apps/api/tests/p07-channel-link-isolation.test.ts` | Пересланный deep link, чужой F-селектор, истёкший и потреблённый токен не завершают привязку; перевыпуск ссылки гасит прежнюю |
| `apps/api/tests/p07-call-code-db.test.ts` | Код одноразовый, TTL по серверным часам, лимиты выдачи дают `QUOTA`. Менеджер видит и фильтрует всю очередь своего города. Межгородское сопоставление отклоняется. Номер отсутствует до внесения менеджером |
| `apps/api/tests/p07-phone-intake-db.test.ts` | Конвертация только из `OPEN`, только `READY`-вложения, отметка `MANAGER_ENTERED_UNVERIFIED`, служебный номер не создаёт `channel_endpoints` и клиентского доступа, повтор не создаёт вторую заявку |

```powershell
corepack pnpm run build
corepack pnpm run db:test-migrations
corepack pnpm run db:test-constraints
corepack pnpm exec vitest run apps/api/tests/p07-channel-link-unit.test.ts apps/api/tests/p07-channel-link-db.test.ts apps/api/tests/p07-channel-link-isolation.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-call-code-db.test.ts apps/api/tests/p07-phone-intake-db.test.ts
corepack pnpm exec vitest run apps/api/tests/form-session-http.test.ts apps/api/tests/p05-intake-http.test.ts apps/api/tests/p06-registry.test.ts
```

Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in; пропуск не засчитывается.

## 10. Расхождения с ядром

| № | Наблюдение | Что предлагается |
|---|---|---|
| Р1 | Ядро §4.4 перечисляет для `C` только `CreateRepair`; класс `F+CLAIMANT` и команда `CompleteChannelLink` в ядре не описаны, а в коде объявлены лишь как поздние ([registry.ts:382-385](../apps/api/src/requests/workflow/registry.ts#L382)). Таблицы challenge и правил его потребления в ядре нет | Ввести `channel_link_challenges` и `channel_link_completions` (033) и описать класс `F+CLAIMANT` в §3; ядру это не противоречит, но ядро эту ветвь не покрывает |
| Р2 | Ядро §11 не содержит кода для истёкшего или потреблённого challenge | Использовать `NOT_FOUND` (404) без раскрытия существования заявки; словарь не расширять |
| Р3 | В P05 нет носителя отметки «Не подтверждён клиентом»: `request_contact_revisions` знает только `mode` (`PHONE`/`MESSENGER`) ([migration.sql:169-185](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L169)) | Ввести `request_contact_attestations` (034) как отдельную append-only сущность вместо изменения контактных ревизий |
| Р4 | `request_staff_evidence.purpose` закрыт четырьмя значениями ([migration.sql:96](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L96)); отдельного основания для телефонного приёма по коду нет | Использовать действующий `MANUAL_INTAKE`; при требовании раздельного основания — отдельное решение владельца, а не молчаливое расширение CHECK |
| Р5 | `request_files` требует F-сессию владельца ([migration.sql:262](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L262)), поэтому вложения недооформленного обращения без F перенести нельзя | Ограничить перенос контекстом записи и вынести расширение владельца в открытые вопросы (§11) |

## 11. Открытые вопросы к владельцу

1. **Численные параметры выдачи.** TTL кода, период и объём квот `ISSUE_SOURCE` и `ISSUE_GLOBAL` задаёт операционная политика. Изолированные тесты задают значения в fixtures.
2. **Городское полномочие А1.2.** Одна capability открывает очередь и фильтр в разрешённом городе. Конвертация дополнительно требует действующего права на менеджерское оформление заявки.
3. **Механизм очистки** невостребованных записей и временных материалов. Срок обезличивания закреплён D13 и составляет 7 дней.
4. **Восстановление утраченной F-сессии**, если оно войдёт в scope: сейчас его нет, и клиент начинает новое оформление ([IDENTITY §MUST Q03/Q17](P07-IDENTITY.md#L20)).
5. **Владелец загрузки для недооформленного обращения**: собственный upload-контекст записи или запрет вложений до конвертации.
